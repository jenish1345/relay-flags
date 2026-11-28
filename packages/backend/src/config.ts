/**
 * All configuration in one place, validated at startup with zod.
 *
 * Flagsmith connection details come from either explicit env vars or the
 * bootstrap file written by the `flagsmith-bootstrap` container. Env vars win,
 * so you can point the backend at any Flagsmith instance.
 *
 * GitHub and Anthropic settings are optional so `/healthz` works before you've
 * created the GitHub App; the pipeline refuses to start runs until they're set.
 */
import { readFileSync, existsSync } from 'node:fs';
import { z } from 'zod';

const csv = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean);

const EnvSchema = z.object({
  NODE_ENV: z.string().default('development'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
  PORT: z.coerce.number().int().default(3000),
  PUBLIC_URL: z.string().url().optional(), // used in links in PR comments
  DATABASE_URL: z.string().url(),

  FLAGSMITH_API_URL: z.string().url().default('http://localhost:8000'),
  FLAGSMITH_DASHBOARD_URL: z.string().url().default('http://localhost:8000'),
  FLAGSMITH_BOOTSTRAP_FILE: z.string().default('/bootstrap/flagsmith.json'),
  FLAGSMITH_ADMIN_API_KEY: z.string().optional(),
  FLAGSMITH_PROJECT_ID: z.coerce.number().int().optional(),
  FLAGSMITH_ENVIRONMENT_KEY: z.string().optional(),

  GITHUB_APP_ID: z.string().optional(),
  GITHUB_PRIVATE_KEY: z.string().optional(),
  GITHUB_PRIVATE_KEY_PATH: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),
  WEBHOOK_PROXY_URL: z.string().url().optional().or(z.literal('')),
  APPROVER_ROLES: z.string().default('admin,maintain'),

  // Agents' model. Either Claude (ANTHROPIC_API_KEY) or any OpenAI-compatible API (LLM_API_KEY),
  // e.g. Google Gemini's free tier (the default base URL, native API). If both are set, LLM_PROVIDER decides.
  LLM_PROVIDER: z.enum(['anthropic', 'openai', 'gemini']).optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default('claude-sonnet-5-5'),
  LLM_API_KEY: z.string().optional(),
  LLM_BASE_URL: z.string().url().default('https://generativelanguage.googleapis.com/v1beta'),
  LLM_MODEL: z.string().default('gemini-3.8-flash'),

  // Demo app redeploy (packages/demo-runner). Empty = skip deploy step (logged loudly).
  DEMO_RUNNER_URL: z.string().url().optional().or(z.literal('')),
  DEPLOY_TOKEN: z.string().default('dev-deploy-token'),
  DEPLOY_TIMEOUT_S: z.coerce.number().default(300),
  TELEMETRY_TOKEN: z.string().default('dev-telemetry-token'),

  // Kill switch
  KILL_ERROR_RATE: z.coerce.number().default(0.05), // variant error rate that triggers a kill
  KILL_MIN_REQUESTS: z.coerce.number().int().default(20), // ...once the variant served this many requests
  KILL_MARGIN: z.coerce.number().default(0.02), // ...and is this much worse than control
  KILL_WINDOW_S: z.coerce.number().int().default(120),
  KILL_POLL_S: z.coerce.number().int().default(10),
  RESULTS_POLL_S: z.coerce.number().int().default(60),

  TRUST_INITIAL_SCORE: z.coerce.number().min(0).max(1).default(0.2),
});

const BootstrapSchema = z.object({
  projectId: z.number().int(),
  environmentKey: z.string(),
  adminApiKey: z.string(),
});

export type Config = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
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

  let privateKey = e.GITHUB_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (!privateKey && e.GITHUB_PRIVATE_KEY_PATH && existsSync(e.GITHUB_PRIVATE_KEY_PATH)) {
    privateKey = readFileSync(e.GITHUB_PRIVATE_KEY_PATH, 'utf8');
  }
  const github =
    e.GITHUB_APP_ID && privateKey && e.GITHUB_WEBHOOK_SECRET
      ? { appId: e.GITHUB_APP_ID, privateKey, webhookSecret: e.GITHUB_WEBHOOK_SECRET, webhookProxyUrl: e.WEBHOOK_PROXY_URL || undefined }
      : undefined;

  return {
    env: e.NODE_ENV,
    logLevel: e.LOG_LEVEL,
    port: e.PORT,
    publicUrl: e.PUBLIC_URL,
    databaseUrl: e.DATABASE_URL,
    flagsmith: {
      apiUrl: e.FLAGSMITH_API_URL.replace(/\/+$/, ''),
      dashboardUrl: e.FLAGSMITH_DASHBOARD_URL.replace(/\/+$/, ''),
      adminApiKey,
      projectId,
      environmentKey,
    },
    github,
    approverRoles: csv(e.APPROVER_ROLES),
    llm: pickLlm(e),
    deploy: {
      runnerUrl: e.DEMO_RUNNER_URL ? e.DEMO_RUNNER_URL.replace(/\/+$/, '') : undefined,
      token: e.DEPLOY_TOKEN,
      timeoutS: e.DEPLOY_TIMEOUT_S,
    },
    telemetryToken: e.TELEMETRY_TOKEN,
    kill: {
      errorRate: e.KILL_ERROR_RATE,
      minRequests: e.KILL_MIN_REQUESTS,
      margin: e.KILL_MARGIN,
      windowS: e.KILL_WINDOW_S,
      pollS: e.KILL_POLL_S,
    },
    resultsPollS: e.RESULTS_POLL_S,
    trustInitialScore: e.TRUST_INITIAL_SCORE,
  };
}

type Env = z.infer<typeof EnvSchema>;
export type LlmConfig =
  | { provider: 'anthropic'; apiKey: string; model: string }
  | { provider: 'gemini'; apiKey: string; baseUrl: string; model: string }
  | { provider: 'openai'; apiKey: string | undefined; baseUrl: string; model: string };

/**
 * Which model the agents use. Local endpoints (Ollama) need no key.
 * A Google base URL (incl. its /openai path) uses Gemini's NATIVE API: new AI Studio
 * "AQ." keys are rejected by Google's OpenAI-compatible endpoint but work natively.
 */
export function pickLlm(e: Env): LlmConfig | undefined {
  const anthropic = e.ANTHROPIC_API_KEY ? { provider: 'anthropic' as const, apiKey: e.ANTHROPIC_API_KEY, model: e.ANTHROPIC_MODEL } : undefined;
  const isGoogle = /generativelanguage\.googleapis\.com/.test(e.LLM_BASE_URL);
  const isLocal = /\/\/(localhost|127\.0\.0\.1|host\.docker\.internal)[:/]/.test(e.LLM_BASE_URL);
  const gemini = isGoogle && e.LLM_API_KEY
    ? { provider: 'gemini' as const, apiKey: e.LLM_API_KEY, baseUrl: e.LLM_BASE_URL.replace(/\/openai\/?$/, '').replace(/\/+$/, ''), model: e.LLM_MODEL }
    : undefined;
  const openai = (e.LLM_API_KEY || isLocal) && !isGoogle ? { provider: 'openai' as const, apiKey: e.LLM_API_KEY, baseUrl: e.LLM_BASE_URL, model: e.LLM_MODEL } : undefined;
  if (e.LLM_PROVIDER === 'anthropic') return anthropic;
  if (e.LLM_PROVIDER === 'gemini') return gemini;
  if (e.LLM_PROVIDER === 'openai') return e.LLM_API_KEY || isLocal ? { provider: 'openai', apiKey: e.LLM_API_KEY, baseUrl: e.LLM_BASE_URL, model: e.LLM_MODEL } : undefined;
  return anthropic ?? gemini ?? openai;
}
