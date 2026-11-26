/**
 * `/relay ship` on an issue → a PR whose change is gated by a NEW Flagsmith flag (off).
 *
 *   snapshot repo → Planner → [Coder → checks → Reviewer] ×≤3 → create flag in Flagsmith → branch + PR
 *
 * The flag is created when the PR opens (default OFF / control), so merging is safe.
 */
import type { Ctx } from './context.js';
import { CODER_AGENT } from './context.js';
import { withStep, snapshotRepo, runLogger } from './steps.js';
import { code, plan, review } from '../agents/agents.js';
import { deterministicChecks, unifiedDiff, FLAG_NAME_RE } from '../agents/checks.js';
import { comment, commitFiles, getDefaultBranch, openPullRequest, splitRepo } from '../github/repo.js';
import type { CodeChange, Plan, RepoSnapshot, Review } from '../agents/types.js';
import * as C from './comments.js';

export const MAX_ATTEMPTS = 3;

export interface ShipRequest {
  installationId: number;
  repo: string; // owner/name
  issueNumber: number;
  issueTitle: string;
  issueBody: string;
  requestedBy: string;
}

export async function shipIssue(ctx: Ctx, req: ShipRequest): Promise<void> {
  const o = await ctx.github(req.installationId);
  const r = splitRepo(req.repo);

  if (!ctx.llm) {
    await comment(o, r, req.issueNumber, C.failed('--------', 'setup', 'No LLM key is set on the Relay backend (LLM_API_KEY for Gemini/Groq, or ANTHROPIC_API_KEY).'));
    return;
  }
  const active = await ctx.runs.activeForIssue(req.repo, req.issueNumber);
  if (active) {
    await comment(o, r, req.issueNumber, `ℹ️ Relay is already working on this issue (run \`${active.id.slice(0, 8)}\`, state \`${active.status}\`).`);
    return;
  }

  const run = await ctx.runs.create({
    repo: req.repo, installationId: req.installationId, issueNumber: req.issueNumber,
    issueTitle: req.issueTitle, requestedBy: req.requestedBy,
  });
  const log = runLogger(run.id);
  log.info({ repo: req.repo, issue: req.issueNumber, by: req.requestedBy }, 'run created');
  await comment(o, r, req.issueNumber, C.ack(run.id));
  let current = 'snapshot';

  try {
    const agentId = await ctx.trust.ensureAgent(CODER_AGENT, ctx.llm.model);
    const base = await getDefaultBranch(o, r);
    await ctx.runs.update(run.id, { agent_id: agentId, base_branch: base, status: 'planning' });

    const repo = await withStep(ctx, run.id, 'snapshot', { base }, () => snapshotRepo(o, r, base));

    // ── Planner ──
    current = 'plan';
    const planned = await withStep(ctx, run.id, 'plan', { issue: req.issueTitle }, () =>
      plan(ctx.llm!, { title: req.issueTitle, body: req.issueBody }, repo, log.child({ step: 'plan' })),
    );
    const p = await finalizePlan(ctx, planned.output, repo);
    await ctx.runs.update(run.id, { plan: p, task_type: p.task_type, flag_name: p.flag_name, status: 'coding' });

    // ── Coder ⇄ Reviewer ──
    current = 'code';
    const result = await codeReviewLoop(ctx, run.id, p, repo, 'ship');
    if (!result.ok) {
      await ctx.runs.update(run.id, { status: 'failed', error: 'reviewer rejected' });
      await comment(o, r, req.issueNumber, C.reviewRejected(result.issues));
      return;
    }

    // ── Flag (off) in Flagsmith ──
    current = 'create_flag';
    const flag = await withStep(ctx, run.id, 'create_flag', { flag: p.flag_name }, async () => {
      const f = await ctx.fs.createMultivariateFlag(p.flag_name, `Relay: ${p.summary} (issue #${req.issueNumber})`);
      const v = await ctx.fs.addVariant(f.id, 'treatment', 'treatment', 0);
      return { featureId: f.id, variantOptionId: v.id };
    });
    await ctx.experiments.insertFlag(run.id, flag.featureId, flag.variantOptionId, 'treatment');

    // ── Branch + PR ──
    current = 'open_pr';
    const branch = `relay/${p.flag_name}-${run.id.slice(0, 6)}`;
    const pr = await withStep(ctx, run.id, 'open_pr', { branch, files: result.change.files.map((f) => f.path) }, async () => {
      await commitFiles(o, r, base, branch, result.change.files, `${result.change.pr_title}\n\nRelay run ${run.id}, flag ${p.flag_name}`);
      const body = C.prBody(p, result.change.pr_body, result.review, req.issueNumber, result.attempts);
      const pr = await openPullRequest(o, r, { head: branch, base, title: result.change.pr_title, body });
      return { number: pr.number, url: pr.html_url };
    });
    await ctx.runs.update(run.id, {
      status: 'pr_open', branch, pr_number: pr.number, files_changed: result.change.files.map((f) => f.path),
    });
    await comment(o, r, req.issueNumber, `🚀 Opened #${pr.number} behind flag \`${p.flag_name}\` (off until merged + experiment).`);
    log.info({ pr: pr.number, flag: p.flag_name }, 'run reached pr_open');
  } catch (err) {
    const msg = (err as Error).message;
    log.error({ err: msg, step: current }, 'run failed');
    await ctx.runs.update(run.id, { status: 'failed', error: msg });
    await comment(o, r, req.issueNumber, C.failed(run.id, current, `\`${msg.slice(0, 500)}\``)).catch(() => {});
  }
}

/** Validate the plan against the real repo and Flagsmith; make the flag name unique. */
async function finalizePlan(ctx: Ctx, p: Plan, repo: RepoSnapshot): Promise<Plan> {
  const missing = p.files_in_scope.filter((f) => !repo.files.includes(f));
  if (missing.length) throw new Error(`planner chose files that don't exist: ${missing.join(', ')}`);
  let name = p.flag_name.toLowerCase().slice(0, 34).replace(/_+$/, '');
  if (!FLAG_NAME_RE.test(name)) throw new Error(`planner produced an invalid flag name: ${p.flag_name}`);
  if (await ctx.fs.findFlagByName(name)) name = `${name}_${Date.now().toString(36).slice(-4)}`;
  return { ...p, flag_name: name };
}

export type LoopResult =
  | { ok: true; change: CodeChange; review: Review; attempts: number }
  | { ok: false; issues: string[] };

/** Coder writes, deterministic checks + Reviewer judge; feedback goes back to the Coder. */
export async function codeReviewLoop(ctx: Ctx, runId: string, p: Plan, repo: RepoSnapshot, mode: 'ship' | 'cleanup'): Promise<LoopResult> {
  const log = runLogger(runId);
  let feedback: string[] = [];
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const coded = await withStep(ctx, runId, `code#${attempt}`, { mode, feedback }, () =>
      code(ctx.llm!, p, repo, mode, feedback, log.child({ step: 'code', attempt })),
    );
    const change = coded.output;
    const before = Object.fromEntries(change.files.map((f) => [f.path, repo.contents[f.path] ?? null]));

    await ctx.runs.update(runId, { status: 'reviewing' });
    const verdict = await withStep(ctx, runId, `review#${attempt}`, { files: change.files.map((f) => f.path) }, async () => {
      const issues = deterministicChecks({ plan: p, files: change.files, before, allowedPaths: repo.allowedPaths, flagHelper: repo.flagHelper, mode });
      if (issues.length) return { output: { approved: false, issues, summary: 'failed deterministic checks' } as Review, tokens: { in: 0, out: 0 } };
      return review(ctx.llm!, p, unifiedDiff(before, change.files), repo.conventions, mode, log.child({ step: 'review', attempt }));
    });
    if (verdict.output.approved) return { ok: true, change, review: verdict.output, attempts: attempt };
    feedback = verdict.output.issues.length ? verdict.output.issues : ['Reviewer rejected without details; re-check the flag rules.'];
    await ctx.runs.update(runId, { status: 'coding' });
  }
  return { ok: false, issues: feedback };
}
