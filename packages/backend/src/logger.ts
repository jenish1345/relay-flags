/**
 * Structured JSON logging (pino). Every log line carries `component`, and
 * pipeline code adds `runId` / `step` via child loggers, so a demo can filter
 * e.g. `| jq 'select(.component=="flagsmith")'`.
 *
 * Set LOG_PRETTY=1 for human-readable output while developing.
 */
import { pino } from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  base: { service: 'relay-backend' },
  redact: {
    // Never log secrets, even by accident.
    paths: ['*.adminApiKey', '*.apiKey', '*.authorization', '*.Authorization', 'headers.authorization'],
    censor: '[redacted]',
  },
  ...(process.env.LOG_PRETTY ? { transport: { target: 'pino-pretty' } } : {}),
});

export type Logger = typeof logger;

export const componentLogger = (component: string) => logger.child({ component });
