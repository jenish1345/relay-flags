import express from 'express';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { getPool, closePool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { healthHandler } from './http/health.js';
import { componentLogger } from './logger.js';
import { makeFlagsmithClient, RELAY_METRICS } from './flagsmith/index.js';
import { ClaudeLLM, GeminiLLM, OpenAICompatibleLLM } from './agents/llm.js';
import { TrustService } from './trust/service.js';
import { RunnerDeployer } from './deploy/deployer.js';
import { approvalsRepo, deploymentsRepo, experimentsRepo, runsRepo, stepsRepo } from './db/runs.js';
import { createGitHubApp, githubMiddleware, installationOctokit, registerHandlers, startSmee } from './github/app.js';
import type { Ctx } from './pipeline/context.js';
import { telemetryHandler } from './http/telemetry.js';
import { publicSummaryHandler } from './http/public.js';
import { startWorkers } from './workers/index.js';

const log = componentLogger('server');

async function main() {
  const config = loadConfig();
  const pool = getPool(config.databaseUrl);
  await migrate(pool);

  const fs = makeFlagsmithClient(config.flagsmith);
  // One-time Flagsmith setup for experiments: warehouse + the two metrics every Relay experiment uses.
  try {
    await fs.ensureWarehouse();
    for (const m of Object.values(RELAY_METRICS)) await fs.ensureMetric(m.name, m.event, m.aggregation, m.direction);
    log.info('flagsmith warehouse and metrics ready');
  } catch (err) {
    log.error({ err: (err as Error).message }, 'flagsmith setup failed (will retry on next start)');
  }

  const app = express();
  app.get('/healthz', healthHandler(pool, config));
  // Frontend (packages/web) at "/" plus its read-only data endpoint.
  const webDir = process.env.WEB_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../web');
  if (existsSync(webDir)) app.use(express.static(webDir));
  else log.warn({ webDir }, 'frontend folder not found: "/" will 404');
  app.get('/api/public/summary', publicSummaryHandler(pool));
  app.post('/telemetry', express.json({ limit: '100kb' }), telemetryHandler(pool, config.telemetryToken));

  const githubApp = config.github ? createGitHubApp(config.github) : undefined;
  const ctx: Ctx = {
    config,
    db: pool,
    fs,
    llm: !config.llm
      ? undefined
      : config.llm.provider === 'anthropic'
        ? new ClaudeLLM(config.llm.apiKey, config.llm.model)
        : config.llm.provider === 'gemini'
          ? new GeminiLLM(config.llm.apiKey, config.llm.model, config.llm.baseUrl)
          : new OpenAICompatibleLLM(config.llm.baseUrl, config.llm.apiKey, config.llm.model),
    trust: new TrustService(pool, config.trustInitialScore),
    deployer: new RunnerDeployer(config.deploy.runnerUrl, config.deploy.token, config.deploy.timeoutS),
    github: githubApp ? installationOctokit(githubApp) : () => Promise.reject(new Error('GitHub App not configured')),
    runs: runsRepo(pool),
    steps: stepsRepo(pool),
    experiments: experimentsRepo(pool),
    approvals: approvalsRepo(pool),
    deployments: deploymentsRepo(pool),
  };

  if (githubApp) {
    registerHandlers(githubApp, () => ctx);
    app.use(githubMiddleware(githubApp)); // POST /api/github/webhooks
    log.info({ appId: config.github!.appId }, 'github app enabled');
  } else {
    log.warn('GitHub App not configured (GITHUB_APP_ID / GITHUB_PRIVATE_KEY / GITHUB_WEBHOOK_SECRET): webhooks disabled');
  }
  const stopWorkers = startWorkers(ctx); // kill switch + results poller
  if (ctx.llm) log.info({ provider: config.llm!.provider, model: ctx.llm.model }, 'agents model ready');
  else log.warn('No LLM configured (LLM_API_KEY or ANTHROPIC_API_KEY): /relay ship will reply with a setup error');

  const server = app.listen(config.port, () => {
    log.info({ port: config.port, flagsmith: config.flagsmith.apiUrl }, 'relay backend listening');
    if (githubApp && config.github?.webhookProxyUrl) startSmee(config.github.webhookProxyUrl, config.port);
  });

  const shutdown = () => {
    log.info('shutting down');
    stopWorkers();
    server.close(() => void closePool().then(() => process.exit(0)));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  log.fatal({ err }, 'startup failed');
  process.exit(1);
});
