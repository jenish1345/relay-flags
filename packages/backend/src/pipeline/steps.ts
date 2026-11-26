/**
 * `withStep` wraps every pipeline step: one run_steps row + structured
 * "step started/succeeded/failed" logs carrying runId and step name.
 */
import type { Octokit } from '@octokit/core';
import { logger } from '../logger.js';
import type { Ctx } from './context.js';
import { listFiles, readFile, type RepoRef } from '../github/repo.js';
import type { RepoSnapshot } from '../agents/types.js';

export const runLogger = (runId: string) => logger.child({ component: 'pipeline', runId });

export async function withStep<T>(ctx: Ctx, runId: string, step: string, input: unknown, fn: () => Promise<T>): Promise<T> {
  const log = runLogger(runId).child({ step });
  const id = await ctx.steps.start(runId, step, input);
  const started = Date.now();
  log.info({ input: summarize(input) }, 'step started');
  try {
    const out = await fn();
    const tokens = (out as { tokens?: { in: number; out: number } })?.tokens;
    await ctx.steps.finish(id, 'succeeded', out, tokens);
    log.info({ ms: Date.now() - started, tokens, output: summarize(out) }, 'step succeeded');
    return out;
  } catch (err) {
    await ctx.steps.finish(id, 'failed', { error: (err as Error).message });
    log.error({ ms: Date.now() - started, err: (err as Error).message }, 'step failed');
    throw err;
  }
}

/** Keep logs readable: truncate long strings (file contents) in log output (DB keeps everything). */
function summarize(x: unknown): unknown {
  return JSON.parse(JSON.stringify(x ?? null, (_k, v) => (typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}… (${v.length} chars)` : v)));
}

const TEXT_EXT = /\.(m?[jt]sx?|json|md|html?|css|ya?ml|txt|ejs|hbs|py|rb|go)$/i;
const SKIP = /(^|\/)(node_modules|dist|build|\.git)\/|package-lock\.json$|\.min\./;

/** Read the repo the agents work on. Small repos only (demo-sized): caps keep prompts bounded. */
export async function snapshotRepo(o: Octokit, r: RepoRef, ref: string, maxFiles = 40, maxBytes = 150_000): Promise<RepoSnapshot> {
  const files = await listFiles(o, r, ref);
  const contents: Record<string, string> = {};
  let bytes = 0;
  for (const p of files.filter((f) => TEXT_EXT.test(f) && !SKIP.test(f)).slice(0, maxFiles)) {
    const text = await readFile(o, r, p, ref);
    if (text === null || bytes + text.length > maxBytes) continue;
    contents[p] = text;
    bytes += text.length;
  }
  let allowedPaths: string[] = [];
  let flagHelper = 'isTreatment';
  if (contents['.relay.json']) {
    try {
      const cfg = JSON.parse(contents['.relay.json']) as { allowedPaths?: string[]; flagHelper?: string };
      allowedPaths = cfg.allowedPaths ?? [];
      flagHelper = cfg.flagHelper ?? flagHelper;
    } catch {
      /* ignore malformed config */
    }
  }
  return { files, contents, conventions: contents['RELAY.md'] ?? null, allowedPaths, flagHelper };
}
