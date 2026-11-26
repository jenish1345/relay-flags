/**
 * All configuration in one place, validated at startup with zod.
 *
 * Flagsmith connection details come from either explicit env vars or the
 * bootstrap file written by the `flagsmith-bootstrap` container. Env vars win,
 * so you can point the backend at any Flagsmith instance.
 */
import { readFileSync, existsSync } from 'node:fs';
import { z } from 'zod';

const EnvSchema = z.object({
  NODE_ENV: z.string().default('development'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
  PORT: z.coerce.number().int().default(3000),
  DATABASE_URL: z.string().url(),

  FLAGSMITH_API_URL: z.string().url().default('http://localhost:8000'),
  FLAGSMITH_BOOTSTRAP_FILE: z.string().default('/bootstrap/flagsmith.json'),
  FLAGSMITH_ADMIN_API_KEY: z.string().optional(),
  FLAGSMITH_PROJECT_ID: z.coerce.number().int().optional(),
  FLAGSMITH_ENVIRONMENT_KEY: z.string().optional(),
});

const BootstrapSchema = z.object({
  projectId: z.number().int(),
  environmentKey: z.string(),
  adminApiKey: z.string(),
});

export interface Config {
  env: string;
  logLevel: z.infer<typeof EnvSchema>['LOG_LEVEL'];
  port: number;
  databaseUrl: string;
  flagsmith: {
    apiUrl: string; // base URL without /api/v1
    adminApiKey: string;
    projectId: number;
    environmentKey: string;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const e = EnvSchema.parse(env);

  let boot: Partial<z.infer<typeof BootstrapSchema>> = {};
  if (existsSync(e.FLAGSMITH_BOOTSTRAP_FILE)) {
    boot = BootstrapSchema.parse(JSON.parse(readFileSync(e.FLAGSMITH_BOOTSTRAP_FILE, 'utf8')));
  }

  const adminApiKey = e.FLAGSMITH_ADMIN_API_KEY ?? boot.adminApiKey;
  const projectId = e.FLAGSMITH_PROJECT_ID ?? boot.projectId;
  const environmentKey = e.FLAGSMITH_ENVIRONMENT_KEY ?? boot.environmentKey;
  if (!adminApiKey || !projectId || !environmentKey) {
    throw new Error(
      `Flagsmith is not configured: set FLAGSMITH_ADMIN_API_KEY/PROJECT_ID/ENVIRONMENT_KEY ` +
        `or provide the bootstrap file at ${e.FLAGSMITH_BOOTSTRAP_FILE}`,
    );
  }

  return {
    env: e.NODE_ENV,
    logLevel: e.LOG_LEVEL,
    port: e.PORT,
    databaseUrl: e.DATABASE_URL,
    flagsmith: {
      apiUrl: e.FLAGSMITH_API_URL.replace(/\/+$/, ''),
      adminApiKey,
      projectId,
      environmentKey,
    },
  };
}
