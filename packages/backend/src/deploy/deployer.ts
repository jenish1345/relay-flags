/**
 * Redeploy the demo app at a given commit and wait until it's actually serving
 * that commit, so the experiment never runs against stale code.
 *
 * Talks to packages/demo-runner:  POST {runner}/deploy {sha}  then polls  GET {runner}/version
 * until it reports the same sha. Works the same locally (docker compose) and hosted.
 */
import { componentLogger } from '../logger.js';

const log = componentLogger('deploy');

export interface Deployer {
  readonly enabled: boolean;
  deploy(sha: string): Promise<{ ok: boolean; detail: string }>;
}

export class RunnerDeployer implements Deployer {
  constructor(
    private readonly runnerUrl: string | undefined,
    private readonly token: string,
    private readonly timeoutS: number,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly pollMs = 2000,
  ) {}

  get enabled() {
    return Boolean(this.runnerUrl);
  }

  async deploy(sha: string) {
    if (!this.runnerUrl) return { ok: false, detail: 'DEMO_RUNNER_URL is not set' };
    const started = Date.now();
    const res = await this.fetchFn(`${this.runnerUrl}/deploy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ sha }),
    });
    if (!res.ok) return { ok: false, detail: `runner refused deploy: HTTP ${res.status} ${await res.text()}` };
    log.info({ sha }, 'deploy requested');

    while (Date.now() - started < this.timeoutS * 1000) {
      await new Promise((r) => setTimeout(r, this.pollMs));
      try {
        const v = (await (await this.fetchFn(`${this.runnerUrl}/version`)).json()) as { sha?: string; status?: string; error?: string };
        if (v.status === 'failed') return { ok: false, detail: `deploy failed: ${v.error ?? 'unknown'}` };
        if (v.sha === sha && v.status === 'running') {
          log.info({ sha, ms: Date.now() - started }, 'deploy live');
          return { ok: true, detail: `live in ${Math.round((Date.now() - started) / 1000)}s` };
        }
      } catch {
        // runner restarting the app: keep polling
      }
    }
    return { ok: false, detail: `timed out after ${this.timeoutS}s waiting for ${sha.slice(0, 7)}` };
  }
}
