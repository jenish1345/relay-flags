/**
 * Step 8: after approval the winner serves 100% from Flagsmith, but the code still has
 * the flag check and the losing path. The Coder (cleanup mode) removes both, the Reviewer
 * checks the flag is gone, and Relay opens a clean-up PR. Merging it deletes the flag.
 */
import type { Ctx } from './context.js';
import { snapshotRepo, runLogger, withStep } from './steps.js';
import { codeReviewLoop } from './ship.js';
import { comment, commitFiles, openPullRequest, splitRepo } from '../github/repo.js';
import type { Plan } from '../agents/types.js';
import type { Run } from '../db/runs.js';
import * as C from './comments.js';

export async function startCleanup(ctx: Ctx, run: Run): Promise<void> {
  const log = runLogger(run.id);
  const o = await ctx.github(Number(run.installation_id));
  const r = splitRepo(run.repo);
  try {
    if (!ctx.llm) throw new Error('no LLM key is set (LLM_API_KEY or ANTHROPIC_API_KEY)');
    const base = run.base_branch ?? 'main';
    const repo = await withStep(ctx, run.id, 'cleanup_snapshot', { base }, () => snapshotRepo(o, r, base));
    const flag = run.flag_name!;
    const literal = new RegExp(`['"\`]${flag}['"\`]`);
    const files = Object.entries(repo.contents).filter(([, text]) => literal.test(text)).map(([p]) => p);
    if (!files.length) throw new Error(`no file on ${base} references ${flag}`);

    const plan: Plan = { ...(run.plan as Plan), files_in_scope: files };
    const result = await codeReviewLoop(ctx, run.id, plan, repo, 'cleanup');
    if (!result.ok) throw new Error(`reviewer rejected the clean-up: ${result.issues.join('; ')}`);

    const branch = `relay/cleanup-${flag}-${run.id.slice(0, 6)}`;
    const pr = await withStep(ctx, run.id, 'open_cleanup_pr', { branch, files }, async () => {
      await commitFiles(o, r, base, branch, result.change.files, `Remove flag ${flag} (winner rolled out)\n\nRelay run ${run.id}`);
      const body = `${result.change.pr_body}\n\n---\n### 🧹 Relay clean-up\nFlag \`${flag}\` won its experiment and was approved for 100% (PR #${run.pr_number}). ` +
        `This PR keeps only the winning code path. **When merged, Relay redeploys and deletes the flag from Flagsmith.**\n\nReviewer: ✅ ${result.review.summary}`;
      const pr = await openPullRequest(o, r, { head: branch, base, title: `Clean up flag ${flag}`, body });
      return { number: pr.number };
    });
    await ctx.runs.update(run.id, { status: 'cleanup_pr_open', cleanup_pr_number: pr.number });
    await comment(o, r, run.pr_number!, C.cleanupOpened(pr.number));
  } catch (err) {
    const msg = (err as Error).message;
    log.error({ err: msg }, 'clean-up failed');
    await comment(o, r, run.pr_number!, C.cleanupFailed(msg.slice(0, 400))).catch(() => {});
  }
}
