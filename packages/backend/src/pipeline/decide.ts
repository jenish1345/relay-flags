/**
 * Step 7: the human gate. `/relay approve` or `/relay reject` on the agent's PR.
 * Only repo roles in APPROVER_ROLES (default admin, maintain) count, and only once
 * the experiment reached ≥95% win probability (run status awaiting_approval).
 * `/relay status` is open to anyone and changes nothing.
 */
import type { Ctx } from './context.js';
import { runLogger } from './steps.js';
import { canApprove } from '../github/commands.js';
import { comment, getPermission, splitRepo } from '../github/repo.js';
import { pct } from '../flagsmith/results.js';
import { startCleanup } from './cleanup.js';
import * as C from './comments.js';

export interface DecisionRequest {
  installationId: number;
  repo: string;
  prNumber: number;
  login: string;
  commentId: number;
  decision: 'approve' | 'reject' | 'status';
}

export async function handleDecision(ctx: Ctx, d: DecisionRequest): Promise<void> {
  const o = await ctx.github(d.installationId);
  const r = splitRepo(d.repo);
  const run = await ctx.runs.byPr(d.repo, d.prNumber);
  if (!run) {
    await comment(o, r, d.prNumber, 'ℹ️ This pull request was not opened by Relay.');
    return;
  }
  const exp = await ctx.experiments.get(run.id);

  if (d.decision === 'status') {
    const wp = exp?.last_win_probability ? pct(Number(exp.last_win_probability)) : 'n/a';
    await comment(o, r, d.prNumber,
      `ℹ️ Run \`${run.id.slice(0, 8)}\`: **${run.status}** · flag \`${run.flag_name}\` · new code on ${exp?.variant_weight ?? 'n/a'}% · win probability ${wp}`);
    return;
  }

  const { permission, roleName } = await getPermission(o, r, d.login);
  if (!canApprove(roleName, permission, ctx.config.approverRoles)) {
    await comment(o, r, d.prNumber, C.notAllowed(d.login, ctx.config.approverRoles));
    return;
  }
  if (run.status !== 'awaiting_approval' || !exp?.fs_experiment_id) {
    await comment(o, r, d.prNumber, C.wrongState(run.status));
    return;
  }

  const log = runLogger(run.id);
  await ctx.approvals.record({ runId: run.id, decision: d.decision, login: d.login, permission: roleName ?? permission, commentId: d.commentId });

  if (d.decision === 'approve') {
    // The ONLY place Relay sends a variant to 100%.
    await ctx.fs.completeExperiment(exp.fs_experiment_id, 'variant', exp.fs_variant_option_id);
    await ctx.experiments.update(run.id, { status: 'completed', decision: 'variant', completed_at: new Date() });
    const t = await ctx.trust.record({ agentId: run.agent_id!, taskType: run.task_type!, event: 'win', runId: run.id, actor: d.login });
    await ctx.runs.update(run.id, { status: 'rolled_out' });
    await comment(o, r, d.prNumber, C.approved(d.login, t.oldScore, t.newScore));
    log.info({ by: d.login }, 'approved: winner at 100%');
    await startCleanup(ctx, { ...run, status: 'rolled_out' });
  } else {
    await ctx.fs.completeExperiment(exp.fs_experiment_id, 'control');
    await ctx.experiments.update(run.id, { status: 'completed', decision: 'control', completed_at: new Date() });
    const t = await ctx.trust.record({ agentId: run.agent_id!, taskType: run.task_type!, event: 'reject', runId: run.id, actor: d.login });
    await ctx.runs.update(run.id, { status: 'rejected' });
    await comment(o, r, d.prNumber, C.rejected(d.login, t.oldScore, t.newScore));
    log.info({ by: d.login }, 'rejected: back to control');
  }
}
