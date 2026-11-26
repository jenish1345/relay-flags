/**
 * Step 6: kill switch. Every KILL_POLL_S seconds, for each live experiment, compare the
 * new code path's error rate (from the sample app's telemetry, last KILL_WINDOW_S seconds)
 * with control's. If it's bad enough, end the experiment with the flag DISABLED:
 * everyone is back on the old code within one SDK refresh, no human needed.
 *
 * Why not Flagsmith's results? They refresh at most every 5 minutes, which is far too slow
 * for an incident. Flagsmith still tracks `signup_error` as a guardrail metric for the record.
 */
import type { Ctx } from '../pipeline/context.js';
import { runLogger } from '../pipeline/steps.js';
import { comment, splitRepo } from '../github/repo.js';
import * as C from '../pipeline/comments.js';

export interface Counts {
  requests: number;
  errors: number;
}

export interface KillConfig {
  errorRate: number;
  minRequests: number;
  margin: number;
}

/** Pure decision, unit-tested. */
export function decideKill(variant: Counts, control: Counts | null, cfg: KillConfig) {
  const rate = variant.requests ? variant.errors / variant.requests : 0;
  const controlRate = control && control.requests ? control.errors / control.requests : null;
  const enoughData = variant.requests >= cfg.minRequests;
  const overThreshold = rate >= cfg.errorRate;
  const worseThanControl = controlRate === null || rate - controlRate >= cfg.margin;
  return { kill: enoughData && overThreshold && worseThanControl, rate, controlRate };
}

export async function killSwitchTick(ctx: Ctx): Promise<void> {
  const { windowS } = ctx.config.kill;
  for (const exp of await ctx.experiments.live()) {
    const run = exp.run;
    const { rows } = await ctx.db.query<{ variant: string; requests: string; errors: string }>(
      `SELECT variant, sum(requests)::text AS requests, sum(errors)::text AS errors FROM error_counters
       WHERE flag_name=$1 AND window_start >= now() - make_interval(secs => $2) GROUP BY variant`,
      [run.flag_name, windowS],
    );
    const by = Object.fromEntries(rows.map((r) => [r.variant, { requests: Number(r.requests), errors: Number(r.errors) }]));
    const v = by[exp.variant_key];
    if (!v) continue;
    const d = decideKill(v, by.control ?? null, ctx.config.kill);
    if (!d.kill) continue;

    const log = runLogger(run.id);
    log.warn({ flag: run.flag_name, rate: d.rate, controlRate: d.controlRate, requests: v.requests }, 'KILL SWITCH: error spike on new code path');
    await ctx.fs.completeExperiment(exp.fs_experiment_id!, 'disable');
    await ctx.experiments.update(run.id, { status: 'killed', decision: 'disable', completed_at: new Date() });
    await ctx.db.query(
      `INSERT INTO kill_events (run_id, error_rate, baseline, threshold, window_s, requests) VALUES ($1,$2,$3,$4,$5,$6)`,
      [run.id, d.rate, d.controlRate, ctx.config.kill.errorRate, windowS, v.requests],
    );
    const t = await ctx.trust.record({
      agentId: run.agent_id!, taskType: run.task_type!, event: 'kill', runId: run.id, actor: 'system',
      detail: { rate: d.rate, controlRate: d.controlRate, requests: v.requests },
    });
    await ctx.runs.update(run.id, { status: 'killed' });
    const o = await ctx.github(Number(run.installation_id));
    await comment(o, splitRepo(run.repo), run.pr_number!, C.killed({
      rate: d.rate, controlRate: d.controlRate, requests: v.requests, windowS, threshold: ctx.config.kill.errorRate,
      before: t.oldScore, after: t.newScore,
    }));
  }
}
