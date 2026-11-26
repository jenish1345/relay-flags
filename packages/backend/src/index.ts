import express from 'express';
import { loadConfig } from './config.js';
import { getPool, closePool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { healthHandler } from './http/health.js';
import { componentLogger } from './logger.js';

const log = componentLogger('server');

async function main() {
  const config = loadConfig();
  const pool = getPool(config.databaseUrl);
  await migrate(pool);

  const app = express();
  app.get('/healthz', healthHandler(pool, config));

  const server = app.listen(config.port, () => {
    log.info({ port: config.port, flagsmith: config.flagsmith.apiUrl }, 'relay backend listening');
  });

  const shutdown = () => {
    log.info('shutting down');
    server.close(() => void closePool().then(() => process.exit(0)));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => {
  log.fatal({ err }, 'startup failed');
  process.exit(1);
});
