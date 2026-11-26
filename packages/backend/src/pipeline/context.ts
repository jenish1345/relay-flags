/**
 * Everything the pipeline needs, built once at startup and passed around
 * explicitly (no globals), so tests can build a context with fakes.
 */
import type pg from 'pg';
import type { Octokit } from '@octokit/core';
import type { Config } from '../config.js';
import type { FlagsmithClient } from '../flagsmith/client.js';
import type { LLM } from '../agents/llm.js';
import type { TrustService } from '../trust/service.js';
import type { Deployer } from '../deploy/deployer.js';
import { approvalsRepo, deploymentsRepo, experimentsRepo, runsRepo, stepsRepo } from '../db/runs.js';

export interface Ctx {
  config: Config;
  db: pg.Pool;
  fs: FlagsmithClient;
  llm?: LLM;
  trust: TrustService;
  deployer: Deployer;
  github: (installationId: number) => Promise<Octokit>;
  runs: ReturnType<typeof runsRepo>;
  steps: ReturnType<typeof stepsRepo>;
  experiments: ReturnType<typeof experimentsRepo>;
  approvals: ReturnType<typeof approvalsRepo>;
  deployments: ReturnType<typeof deploymentsRepo>;
}

export const CODER_AGENT = 'relay-coder';

export function dashboardLink(ctx: Ctx, fsExperimentId?: number | null) {
  const { dashboardUrl, projectId, environmentKey } = ctx.config.flagsmith;
  return fsExperimentId
    ? `${dashboardUrl}/project/${projectId}/environment/${environmentKey}/experiments/${fsExperimentId}`
    : `${dashboardUrl}/project/${projectId}/environment/${environmentKey}/features`;
}
