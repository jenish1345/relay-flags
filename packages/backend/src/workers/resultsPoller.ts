/**
 * Step 7 (part 1): watch experiment results. Every RESULTS_POLL_S seconds, for each live
 * experiment: ask Flagsmith to refresh (at most every 5 min, its own limit), read the
 * latest results, and act on the verdict:
 *   win  (≥95%)  → post the result card ONCE and wait for a human (never auto-rollout)
 *   loss (≤5%)   → control is clearly better: end with control, lower trust, tell the PR
 */
import type { Ctx } from '../pipeline/context.js';
import { dashboardLink } from '../pipeline/context.js';
import { runLogger } from '../pipeline/steps.js';
import { summarizeResults } from '../flagsmith/results.js';
import { comment, splitRepo } from '../github/repo.js';
import * as C from '../pipeline/comments.js';

const REFRESH_EVERY_MS = 5 * 60 * 1000 + 5_000;

export async function resultsTick(ctx: Ctx, now = Date.now()): Promise<void> {
  for (const exp of await ctx.experiments.live()) {
    const run = exp.run;
    const log = runLogger(run.id);
    const id = exp.fs_experiment_id!;

    if (!exp.last_refresh_at || now - new Date(exp.last_refresh_at).getTime() > REFRESH_EVERY_MS) {
      await ctx.fs.refreshResults(id);
      await ctx.experiments.update(run.id, { last_refresh_at: new Date(now) });
    }
    const results = await ctx.fs.getResults(id);
    const s = summarizeResults(results, exp.fs_primary_metric_id!, exp.variant_key);
    await ctx.experiments.update(run.id, {
      last_win_probability: s.winProbability, last_lift: s.lift, last_results: results, last_checked_at: new Date(now),
    });
    log.info({ verdict: s.verdict, winProbability: s.winProbability, lift: s.lift, control: s.control, variant: s.variant }, 'experiment results');

    const o = () => ctx.github(Number(run.installation_id));
    const r = splitRepo(run.repo);

    if (s.verdict === 'win' && run.status === 'experiment_running' && !exp.card_posted_at) {
      await ctx.runs.update(run.id, { status: 'awaiting_approval' });
      await ctx.experiments.update(run.id, { card_posted_at: new Date(now) });
      await comment(await o(), r, run.pr_number!, C.resultCard(s, Number(exp.variant_weight), dashboardLink(ctx, id)));
      log.info({ winProbability: s.winProbability }, 'win: result card posted, waiting for a human');
    } else if (s.verdict === 'loss') {
      await ctx.fs.completeExperiment(id, 'control');
      await ctx.experiments.update(run.id, { status: 'completed', decision: 'control', completed_at: new Date(now) });
      const t = await ctx.trust.record({ agentId: run.agent_id!, taskType: run.task_type!, event: 'loss', runId: run.id, actor: 'system', detail: { winProbability: s.winProbability, lift: s.lift } });
      await ctx.runs.update(run.id, { status: 'lost' });
      await comment(await o(), r, run.pr_number!, C.lost(s, t.oldScore, t.newScore));
      log.info({ winProbability: s.winProbability }, 'loss: reverted to control');
    }
  }
}
