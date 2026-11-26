/**
 * Demo runner: keeps the sample app running at exactly the commit Relay asks for.
 *
 *   POST /deploy  {sha}   (Bearer DEPLOY_TOKEN)  fetch + checkout sha, npm install if deps changed, restart app
 *   GET  /version                                {sha, status: running|deploying|failed, error?}
 *
 * Source: DEMO_REPO_URL (git clone, e.g. https://github.com/<you>/relay-flags-demo.git), or, if unset,
 * the bundled template in TEMPLATE_DIR (no git → deploys are refused, the app still runs).
 *
 * Runs with Node's built-in TypeScript type stripping (node --experimental-strip-types), so no build step.
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { promisify } from 'node:util';

const run = promisify(execFile);
const env = process.env;
const REPO_URL = env.DEMO_REPO_URL || '';
const TEMPLATE = env.TEMPLATE_DIR ?? '/app/template';
const DIR = env.WORK_DIR ?? '/work/app';
const APP_PORT = Number(env.APP_PORT ?? 4000);
const RUNNER_PORT = Number(env.RUNNER_PORT ?? 4100);
const TOKEN = env.DEPLOY_TOKEN ?? 'dev-deploy-token';
const BOOTSTRAP = env.FLAGSMITH_BOOTSTRAP_FILE ?? '/bootstrap/flagsmith.json';

type Status = 'starting' | 'deploying' | 'running' | 'failed';
const state: { sha: string; status: Status; error?: string; since: string } = { sha: 'none', status: 'starting', since: new Date().toISOString() };
let child: ChildProcess | undefined;
let lastDepsHash = '';

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ component: 'demo-runner', msg, ...extra, time: new Date().toISOString() }));

async function git(...args: string[]) {
  const { stdout } = await run('git', args, { cwd: DIR, timeout: 120_000 });
  return stdout.trim();
}

function environmentKey(): string {
  if (env.FLAGSMITH_ENVIRONMENT_KEY) return env.FLAGSMITH_ENVIRONMENT_KEY;
  if (existsSync(BOOTSTRAP)) return JSON.parse(readFileSync(BOOTSTRAP, 'utf8')).environmentKey;
  throw new Error(`no FLAGSMITH_ENVIRONMENT_KEY and no bootstrap file at ${BOOTSTRAP}`);
}

async function installIfNeeded() {
  const hash = createHash('sha1').update(readFileSync(`${DIR}/package.json`)).digest('hex');
  if (hash === lastDepsHash) return;
  log('npm install');
  await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: DIR, timeout: 300_000 });
  lastDepsHash = hash;
}

async function stopApp() {
  if (!child || child.exitCode !== null) return;
  const c = child;
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => { c.kill('SIGKILL'); resolve(); }, 5000);
    c.once('exit', () => { clearTimeout(t); resolve(); });
    c.kill('SIGTERM');
  });
}

async function startApp(sha: string) {
  child = spawn('node', ['src/server.js'], {
    cwd: DIR,
    stdio: 'inherit',
    env: { ...env, PORT: String(APP_PORT), GIT_SHA: sha, FLAGSMITH_ENVIRONMENT_KEY: environmentKey() },
  });
  child.on('exit', (code) => log('app exited', { code }));
  // Healthy = serving /healthz with the expected sha.
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const h = (await (await fetch(`http://127.0.0.1:${APP_PORT}/healthz`)).json()) as { sha?: string };
      if (h.sha === sha) return;
    } catch { /* not up yet */ }
  }
  throw new Error('app did not become healthy within 30s');
}

async function deploy(sha: string) {
  state.status = 'deploying';
  state.error = undefined;
  log('deploy started', { sha });
  try {
    await git('fetch', '--quiet', 'origin');
    await git('checkout', '--quiet', '--force', sha);
    await installIfNeeded();
    await stopApp();
    await startApp(sha);
    Object.assign(state, { sha, status: 'running' as Status, since: new Date().toISOString() });
    log('deploy live', { sha });
  } catch (err) {
    Object.assign(state, { status: 'failed' as Status, error: (err as Error).message });
    log('deploy failed', { sha, err: (err as Error).message });
  }
}

async function boot() {
  if (!existsSync(`${DIR}/package.json`)) {
    if (REPO_URL) {
      log('cloning', { repo: REPO_URL });
      await run('git', ['clone', '--quiet', REPO_URL, DIR], { timeout: 120_000 });
    } else {
      log('DEMO_REPO_URL not set: running bundled template (deploys disabled)');
      cpSync(TEMPLATE, DIR, { recursive: true });
    }
  }
  const sha = REPO_URL ? await git('rev-parse', 'HEAD') : 'template';
  await installIfNeeded();
  await startApp(sha);
  Object.assign(state, { sha, status: 'running' as Status, since: new Date().toISOString() });
  log('app running', { sha });
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage) {
  let s = '';
  for await (const chunk of req) s += chunk;
  return s ? JSON.parse(s) : {};
}

createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/version') return json(res, 200, state);
    if (req.method === 'POST' && req.url === '/deploy') {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return json(res, 401, { error: 'bad token' });
      if (!REPO_URL) return json(res, 409, { error: 'DEMO_REPO_URL not set; nothing to deploy from' });
      const { sha } = (await readBody(req)) as { sha?: string };
      if (!sha || !/^[0-9a-f]{7,40}$/.test(sha)) return json(res, 400, { error: 'sha required' });
      if (state.status === 'deploying') return json(res, 409, { error: 'deploy in progress' });
      void deploy(sha);
      return json(res, 202, { accepted: sha });
    }
    json(res, 404, { error: 'not found' });
  } catch (err) {
    json(res, 500, { error: (err as Error).message });
  }
}).listen(RUNNER_PORT, () => log('runner listening', { port: RUNNER_PORT, appPort: APP_PORT }));

boot().catch((err) => {
  Object.assign(state, { status: 'failed' as Status, error: (err as Error).message });
  log('boot failed', { err: (err as Error).message });
});

process.on('SIGTERM', () => void stopApp().then(() => process.exit(0)));
