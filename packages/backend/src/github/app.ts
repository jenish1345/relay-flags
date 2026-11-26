/**
 * GitHub App wiring (@octokit/app).
 *
 * Webhooks arrive at POST /api/github/webhooks, either directly (hosted) or via a
 * smee.io channel (local dev, WEBHOOK_PROXY_URL). Signatures are verified with
 * GITHUB_WEBHOOK_SECRET by @octokit/webhooks before any handler runs.
 *
 *   issue_comment.created  "/relay ship" on an issue           → ship pipeline (steps 3–4)
 *                          "/relay approve|reject|status" on PR → human decision (step 7)
 *   pull_request.closed    merged agent PR → deploy + experiment (step 5)
 *                          merged clean-up PR → deploy + delete flag (step 8)
 */
import { App } from '@octokit/app';
import { createNodeMiddleware } from '@octokit/webhooks';
import type { Octokit } from '@octokit/core';
import { SmeeClient } from 'smee-client';
import type { Config } from '../config.js';
import { componentLogger } from '../logger.js';
import { parseCommand } from './commands.js';
import { comment, react, splitRepo } from './repo.js';
import type { Ctx } from '../pipeline/context.js';
import { shipIssue } from '../pipeline/ship.js';
import { handleDecision } from '../pipeline/decide.js';
import { onPrClosed } from '../pipeline/merge.js';

const log = componentLogger('github');

export function createGitHubApp(cfg: NonNullable<Config['github']>) {
  return new App({ appId: cfg.appId, privateKey: cfg.privateKey, webhooks: { secret: cfg.webhookSecret } });
}

export const installationOctokit = (app: App) => (installationId: number) =>
  app.getInstallationOctokit(installationId) as Promise<Octokit>;

/** Run a pipeline in the background; webhooks must be answered within 10s. */
function background(name: string, p: Promise<unknown>) {
  p.catch((err) => log.error({ job: name, err: (err as Error).message }, 'background job crashed'));
}

export function registerHandlers(app: App, getCtx: () => Ctx) {
  app.webhooks.on('issue_comment.created', async ({ payload }) => {
    const cmd = parseCommand(payload.comment.body);
    if (!cmd) return;
    const repo = payload.repository.full_name;
    const installationId = payload.installation?.id;
    const isPr = Boolean(payload.issue.pull_request);
    log.info({ repo, issue: payload.issue.number, cmd, by: payload.comment.user?.login, isPr }, 'relay command received');
    if (!installationId) return;
    if (payload.comment.user?.type === 'Bot') return; // never react to our own (or other bots') comments

    const ctx = getCtx();
    const o = await ctx.github(installationId);
    const r = splitRepo(repo);
    await react(o, r, payload.comment.id, 'eyes');

    if (cmd === 'ship') {
      if (isPr) {
        await comment(o, r, payload.issue.number, '`/relay ship` works on issues, not pull requests.');
        return;
      }
      background('ship', shipIssue(ctx, {
        installationId, repo, issueNumber: payload.issue.number, issueTitle: payload.issue.title,
        issueBody: payload.issue.body ?? '', requestedBy: payload.comment.user?.login ?? 'unknown',
      }));
      return;
    }
    if (!isPr) {
      await comment(o, r, payload.issue.number, `\`/relay ${cmd}\` works on the pull request Relay opened, not on the issue.`);
      return;
    }
    background(cmd, handleDecision(ctx, {
      installationId, repo, prNumber: payload.issue.number, login: payload.comment.user?.login ?? 'unknown',
      commentId: payload.comment.id, decision: cmd,
    }));
  });

  app.webhooks.on('pull_request.closed', async ({ payload }) => {
    const installationId = payload.installation?.id;
    if (!installationId) return;
    const pr = payload.pull_request;
    log.info({ repo: payload.repository.full_name, pr: pr.number, merged: pr.merged }, 'pull request closed');
    background('pr_closed', onPrClosed(getCtx(), {
      installationId, repo: payload.repository.full_name, prNumber: pr.number, merged: Boolean(pr.merged), mergeSha: pr.merge_commit_sha,
    }));
  });

  app.webhooks.onError((err) => log.error({ err: err.message }, 'webhook handler error'));
}

// Webhooks-only middleware: verifies X-Hub-Signature-256, then dispatches to the handlers above.
// (@octokit/app's own middleware also wants OAuth credentials, which Relay doesn't use.)
export const githubMiddleware = (app: App) =>
  createNodeMiddleware(app.webhooks as never, { path: '/api/github/webhooks', log: { debug: () => {}, info: () => {}, warn: (m: string) => log.warn(m), error: (m: string) => log.error(m) } });

/** Local dev: forward a smee.io channel to our own webhook endpoint. */
export function startSmee(source: string, port: number) {
  const target = `http://localhost:${port}/api/github/webhooks`;
  const smee = new SmeeClient({ source, target, logger: { info: (m: string) => log.debug(m), error: (m: string) => log.error(m) } });
  void smee.start();
  log.info({ source, target }, 'smee forwarding started');
  return smee;
}
