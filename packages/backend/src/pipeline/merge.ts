/**
 * pull_request.closed webhooks.
 *
 *  Agent PR merged    → redeploy demo app at the merge sha → create + start the Flagsmith experiment
 *                       with the variant weight FROZEN from the agent's current trust tier.
 *  Agent PR closed    → (not merged) delete the unused flag, mark the run failed.
 *  Clean-up PR merged → redeploy (code no longer reads the flag) → delete the flag → run done.
 */
import type { Ctx } from './context.js';
import { dashboardLink } from './context.js';
import { withStep, runLogger } from './steps.js';
import { comment, splitRepo } from '../github/repo.js';
import { RELAY_METRICS } from '../flagsmith/index.js';
import type { Run } from '../db/runs.js';
import * as C from './comments.js';

export interface PrClosed {
  installationId: number;
  repo: string;
  prNumber: number;
  merged: boolean;
  mergeSha: string | null;
}

export async function onPrClosed(ctx: Ctx, e: PrClosed): Promise<void> {
  const run = await ctx.runs.byPr(e.repo, e.prNumber);
  if (run && run.status === 'pr_open') {
    return e.merged && e.mergeSha ? startExperiment(ctx, run, e.mergeSha) : abandon(ctx, run);
  }
  const cleanupRun = await ctx.runs.byCleanupPr(e.repo, e.prNumber);
  if (cleanupRun && cleanupRun.status === 'cleanup_pr_open' && e.merged && e.mergeSha) {
    return finishCleanup(ctx, cleanupRun, e.mergeSha);
  }
}

/** Deploy `sha`, recording it. Returns false if the deploy failed (skipped deploys return true + a warning comment). */
async function deploy(ctx: Ctx, run: Run, sha: string): Promise<boolean> {
  const o = await ctx.github(Number(run.installation_id));
  const r = splitRepo(run.repo);
  if (!ctx.deployer.enabled) {
    await comment(o, r, run.pr_number!, C.deploySkipped('DEMO_RUNNER_URL is not configured'));
    return true;
  }
  const depId = await ctx.deployments.start(run.id, run.repo, sha);
  const res = await withStep(ctx, run.id, 'deploy', { sha }, () => ctx.deployer.deploy(sha));
  await ctx.deployments.finish(depId, res.ok ? 'succeeded' : 'failed', res.detail);
  return res.ok;
}

export async function startExperiment(ctx: Ctx, run: Run, mergeSha: string): Promise<void> {
  const log = runLogger(run.id);
  const o = await ctx.github(Number(run.installation_id));
  const r = splitRepo(run.repo);
  await ctx.runs.update(run.id, { status: 'deploying', merge_sha: mergeSha });

  try {
    if (!(await deploy(ctx, run, mergeSha))) {
      await ctx.runs.update(run.id, { status: 'failed', error: 'deploy failed' });
      await comment(o, r, run.pr_number!, C.failed(run.id, 'deploy', 'The demo app did not come up at the merged commit, so no experiment was started (the flag stays off).'));
      return;
    }

    const exp = await ctx.experiments.get(run.id);
    if (!exp) throw new Error('no flag recorded for this run');
    const taskType = run.task_type ?? 'feature';

    // Freeze the weight NOW: a later trust change only affects the next experiment.
    const { score, tier } = await ctx.trust.rolloutFor(run.agent_id!, taskType);

    const started = await withStep(ctx, run.id, 'start_experiment', { trust: score, weight: tier.variantWeight, tier: tier.label }, async () => {
      const p = RELAY_METRICS.primary, g = RELAY_METRICS.guardrail;
      const primary = await ctx.fs.ensureMetric(p.name, p.event, p.aggregation, p.direction);
      const guard = await ctx.fs.ensureMetric(g.name, g.event, g.aggregation, g.direction);
      const plan = run.plan as { hypothesis?: string; summary?: string } | null;
      const x = await ctx.fs.createExperiment({
        featureId: exp.fs_feature_id,
        variantOptionId: exp.fs_variant_option_id,
        variantWeight: tier.variantWeight,
        name: `${run.flag_name} (PR #${run.pr_number})`,
        hypothesis: plan?.hypothesis ?? plan?.summary ?? 'The new code path improves signups.',
        metrics: [
          { metricId: primary.id, expected: 'increase' },
          { metricId: guard.id, expected: 'not_increase' },
        ],
      });
      await ctx.fs.startExperiment(x.id);
      return { experimentId: x.id, primaryMetricId: primary.id, guardrailMetricId: guard.id };
    });

    await ctx.experiments.update(run.id, {
      fs_experiment_id: started.experimentId,
      fs_primary_metric_id: started.primaryMetricId,
      fs_guardrail_metric_id: started.guardrailMetricId,
      trust_at_start: score,
      variant_weight: tier.variantWeight,
      status: 'running',
      started_at: new Date(),
    });
    await ctx.runs.update(run.id, { status: 'experiment_running' });
    await comment(o, r, run.pr_number!, C.experimentStarted({
      flag: run.flag_name!, weight: tier.variantWeight, trust: score, tier: tier.label, agent: 'relay-coder',
      taskType, dashboard: dashboardLink(ctx, started.experimentId), sha: mergeSha,
    }));
    log.info({ experiment: started.experimentId, weight: tier.variantWeight, trust: score }, 'experiment running');
  } catch (err) {
    const msg = (err as Error).message;
    log.error({ err: msg }, 'starting experiment failed');
    await ctx.runs.update(run.id, { status: 'failed', error: msg });
    await comment(o, r, run.pr_number!, C.failed(run.id, 'start_experiment', `\`${msg.slice(0, 400)}\``)).catch(() => {});
  }
}

/** Agent PR closed without merging: the flag was never used, remove it. */
async function abandon(ctx: Ctx, run: Run) {
  const exp = await ctx.experiments.get(run.id);
  if (exp) await ctx.fs.deleteFlag(exp.fs_feature_id).catch(() => {});
  await ctx.runs.update(run.id, { status: 'failed', error: 'PR closed without merging' });
  runLogger(run.id).info('PR closed unmerged: flag deleted, run closed');
}

export async function finishCleanup(ctx: Ctx, run: Run, mergeSha: string): Promise<void> {
  const o = await ctx.github(Number(run.installation_id));
  const r = splitRepo(run.repo);
  // Deploy first: until the new code is live, the running app still reads the flag.
  const deployed = await deploy(ctx, { ...run, pr_number: run.cleanup_pr_number }, mergeSha);
  if (!deployed) {
    await comment(o, r, run.cleanup_pr_number!, C.failed(run.id, 'deploy', 'Clean-up deploy failed; the flag was NOT deleted (it still serves the winner at 100%).'));
    return;
  }
  const exp = await ctx.experiments.get(run.id);
  if (exp) await withStep(ctx, run.id, 'delete_flag', { featureId: exp.fs_feature_id }, () => ctx.fs.deleteFlag(exp.fs_feature_id));
  await ctx.runs.update(run.id, { status: 'done' });
  await comment(o, r, run.cleanup_pr_number!, C.cleanupDone(run.flag_name!));
  await comment(o, r, run.pr_number!, C.cleanupDone(run.flag_name!));
}
