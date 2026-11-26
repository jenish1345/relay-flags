/**
 * Flagsmith Admin REST API client: the ONLY module that talks to Flagsmith.
 *
 * Auth: organisation Admin API key → `Authorization: Api-Key <key>`.
 * Every call is logged as one structured line:
 *   {component:"flagsmith", op:"createExperiment", method, path, status, ms}
 *
 * Endpoints (all verified against a live self-hosted Flagsmith):
 *   project-scoped      /api/v1/projects/{projectId}/features/...
 *   environment-scoped  /api/v1/environments/{envKey}/{featurestates|warehouse-connections|
 *                                                       experiment-metrics|experiments}/...
 */
import type {
  Experiment, ExperimentResults, ExperimentRollout, ExpectedDirection, Feature, FeatureState,
  Metric, MetricAggregation, MetricDirection, MultivariateOption, Paginated, RolloutDecision,
  WarehouseConnection,
} from './types.js';
import { componentLogger, type Logger } from '../logger.js';

export class FlagsmithApiError extends Error {
  constructor(
    readonly op: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(`Flagsmith ${op} failed with HTTP ${status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
}

export interface FlagsmithClientOptions {
  apiUrl: string; // e.g. http://flagsmith:8000 (no /api/v1)
  adminApiKey: string;
  projectId: number;
  environmentKey: string;
  fetch?: typeof fetch; // injectable for tests
  logger?: Logger;
  retries?: number; // retries for 502/503/504 and network errors
}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export class FlagsmithClient {
  private readonly fetch: typeof fetch;
  private readonly log: Logger;
  private readonly retries: number;

  constructor(private readonly opts: FlagsmithClientOptions) {
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.log = opts.logger ?? componentLogger('flagsmith');
    this.retries = opts.retries ?? 2;
  }

  get environmentKey() {
    return this.opts.environmentKey;
  }

  // ── low level ─────────────────────────────────────────────────────────

  private projectPath(p: string) {
    return `/api/v1/projects/${this.opts.projectId}/${p}`;
  }
  private envPath(p: string) {
    return `/api/v1/environments/${this.opts.environmentKey}/${p}`;
  }

  private async request<T>(op: string, method: Method, path: string, body?: unknown): Promise<T> {
    const url = `${this.opts.apiUrl}${path}`;
    for (let attempt = 0; ; attempt++) {
      const started = Date.now();
      let res: Response;
      try {
        res = await this.fetch(url, {
          method,
          headers: { Authorization: `Api-Key ${this.opts.adminApiKey}`, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        this.log.warn({ op, method, path, attempt, err: (err as Error).message }, 'flagsmith call network error');
        if (attempt < this.retries) {
          await sleep(300 * 2 ** attempt);
          continue;
        }
        throw err;
      }
      const ms = Date.now() - started;
      const text = await res.text();
      const parsed: unknown = text ? safeJson(text) : null;

      if (res.ok) {
        this.log.info({ op, method, path, status: res.status, ms }, 'flagsmith call');
        return parsed as T;
      }
      this.log.warn({ op, method, path, status: res.status, ms, body: parsed }, 'flagsmith call failed');
      if ([502, 503, 504].includes(res.status) && attempt < this.retries) {
        await sleep(300 * 2 ** attempt);
        continue;
      }
      throw new FlagsmithApiError(op, res.status, parsed);
    }
  }

  // ── flags ─────────────────────────────────────────────────────────────

  /** Create a multivariate flag. It starts DISABLED serving "control", so merged code runs the old path. */
  createMultivariateFlag(name: string, description: string, controlValue = 'control') {
    return this.request<Feature>('createFlag', 'POST', this.projectPath('features/'), {
      name,
      type: 'MULTIVARIATE',
      initial_value: controlValue,
      default_enabled: false,
      description,
    });
  }

  /** Add a variation. `key` is required for experiments (unkeyed variants record no exposures). */
  addVariant(featureId: number, key: string, value: string, weight = 0) {
    return this.request<MultivariateOption>('addVariant', 'POST', this.projectPath(`features/${featureId}/mv-options/`), {
      feature: featureId,
      type: 'unicode',
      string_value: value,
      key,
      default_percentage_allocation: weight,
    });
  }

  async findFlagByName(name: string): Promise<Feature | undefined> {
    const page = await this.request<Paginated<Feature>>(
      'findFlag', 'GET', this.projectPath(`features/?search=${encodeURIComponent(name)}`),
    );
    return page.results.find((f) => f.name === name);
  }

  getFlag(featureId: number) {
    return this.request<Feature>('getFlag', 'GET', this.projectPath(`features/${featureId}/`));
  }

  deleteFlag(featureId: number) {
    return this.request<null>('deleteFlag', 'DELETE', this.projectPath(`features/${featureId}/`));
  }

  /** The environment-default state of a flag (not identity/segment overrides). */
  async getFeatureState(featureId: number): Promise<FeatureState> {
    const page = await this.request<Paginated<FeatureState>>(
      'getFeatureState', 'GET', this.envPath(`featurestates/?feature=${featureId}`),
    );
    const fs = page.results[0];
    if (!fs) throw new FlagsmithApiError('getFeatureState', 404, { featureId });
    return fs;
  }

  /** Toggle a flag. Only for flags NOT in a running experiment (those are locked; use completeExperiment). */
  async setFlagEnabled(featureId: number, enabled: boolean) {
    const fs = await this.getFeatureState(featureId);
    return this.request<FeatureState>('setFlagEnabled', 'PATCH', this.envPath(`featurestates/${fs.id}/`), { enabled });
  }

  /** Set % splits on a flag outside an experiment (control gets 100 − sum). */
  async setVariantWeights(featureId: number, weights: Record<number, number>) {
    const fs = await this.getFeatureState(featureId);
    return this.request<FeatureState>('setVariantWeights', 'PATCH', this.envPath(`featurestates/${fs.id}/`), {
      multivariate_feature_state_values: fs.multivariate_feature_state_values.map((v) => ({
        id: v.id,
        multivariate_feature_option: v.multivariate_feature_option,
        percentage_allocation: weights[v.multivariate_feature_option] ?? v.percentage_allocation,
      })),
    });
  }

  // ── warehouse ─────────────────────────────────────────────────────────

  /**
   * Experiments need a warehouse. On self-hosted Flagsmith the zero-infra option is the
   * "Flagsmith database": warehouse_type "postgres" + config {source:"flagsmith_database"}
   * (exactly what the dashboard sends; the SDK events endpoint 404s without it).
   * A connection of any other kind is replaced. One connection per environment.
   */
  async ensureWarehouse(): Promise<WarehouseConnection> {
    const existing = await this.request<WarehouseConnection[]>('listWarehouses', 'GET', this.envPath('warehouse-connections/'));
    for (const c of existing) {
      if (isFlagsmithDatabase(c)) return c;
      await this.request<null>('deleteWarehouse', 'DELETE', this.envPath(`warehouse-connections/${c.id}/`));
    }
    return this.request<WarehouseConnection>('createWarehouse', 'POST', this.envPath('warehouse-connections/'), {
      warehouse_type: 'postgres',
      config: { source: 'flagsmith_database' },
    });
  }

  // ── metrics ───────────────────────────────────────────────────────────

  async findMetricByName(name: string): Promise<Metric | undefined> {
    let path: string | null = this.envPath('experiment-metrics/');
    while (path) {
      const page: Paginated<Metric> = await this.request<Paginated<Metric>>('listMetrics', 'GET', path);
      const hit = page.results.find((m) => m.name === name);
      if (hit) return hit;
      path = page.next ? new URL(page.next).pathname + new URL(page.next).search : null;
    }
    return undefined;
  }

  /** `event` must match the SDK's trackEvent name exactly (case-sensitive). */
  createMetric(name: string, event: string, aggregation: MetricAggregation, direction: MetricDirection, description = '') {
    return this.request<Metric>('createMetric', 'POST', this.envPath('experiment-metrics/'), {
      name,
      description,
      aggregation,
      direction,
      definition: { version: 1, event },
    });
  }

  async ensureMetric(name: string, event: string, aggregation: MetricAggregation, direction: MetricDirection, description = '') {
    return (await this.findMetricByName(name)) ?? this.createMetric(name, event, aggregation, direction, description);
  }

  // ── experiments ───────────────────────────────────────────────────────

  /**
   * Create (not start) an experiment. Relay always enrols 100% of identities and gives the
   * variant `variantWeight`% (the trust-derived weight); control gets the remainder.
   */
  createExperiment(args: {
    featureId: number;
    variantOptionId: number;
    variantWeight: number;
    name: string;
    hypothesis: string;
    metrics: { metricId: number; expected: ExpectedDirection }[];
    controlValue?: string;
  }) {
    return this.request<Experiment>('createExperiment', 'POST', this.envPath('experiments/'), {
      feature: args.featureId,
      name: args.name,
      hypothesis: args.hypothesis,
      metrics: args.metrics.map((m) => ({ metric: m.metricId, expected_direction: m.expected })),
      experiment_rollout: buildRollout(args.variantOptionId, args.variantWeight, args.controlValue),
    });
  }

  getExperiment(id: number) {
    return this.request<Experiment>('getExperiment', 'GET', this.envPath(`experiments/${id}/`));
  }

  /** Starting locks the flag and turns the rollout on (traffic starts flowing). */
  startExperiment(id: number) {
    return this.request<Experiment>('startExperiment', 'POST', this.envPath(`experiments/${id}/start/`));
  }

  /** Change enrolment/weights. Relay never calls this mid-test (weights are frozen); kept for completeness. */
  setExperimentRollout(id: number, rollout: ExperimentRollout) {
    return this.request<Experiment>('setExperimentRollout', 'PATCH', this.envPath(`experiments/${id}/rollout/`), rollout);
  }

  /**
   * Ask Flagsmith to recompute results (async, done by the task processor).
   * Allowed once per 5 minutes: a throttle returns {throttled:true} instead of throwing.
   */
  async refreshResults(id: number): Promise<{ throttled: boolean }> {
    try {
      await this.request<null>('refreshResults', 'POST', this.envPath(`experiments/${id}/results/refresh/`));
      return { throttled: false };
    } catch (err) {
      if (err instanceof FlagsmithApiError && (err.status === 429 || err.status === 400)) return { throttled: true };
      throw err;
    }
  }

  async getResults(id: number): Promise<ExperimentResults | null> {
    const r = await this.request<{ results: ExperimentResults | null }>('getResults', 'GET', this.envPath(`experiments/${id}/results/`));
    return r.results;
  }

  /**
   * End an experiment and decide what the flag serves afterwards:
   *  - 'variant' + variantOptionId → everyone gets the new code (only after human approval!)
   *  - 'control'                   → everyone back on the old code
   *  - 'disable'                   → flag off (kill switch)
   */
  completeExperiment(id: number, decision: RolloutDecision, variantOptionId?: number) {
    return this.request<Experiment>('completeExperiment', 'POST', this.envPath(`experiments/${id}/complete/`), {
      rollout_decision: decision,
      ...(decision === 'variant' ? { rollout_variant: variantOptionId } : {}),
    });
  }

  // ── read-only helpers ─────────────────────────────────────────────────

  async projectName(): Promise<string> {
    const p = await this.request<{ name: string }>('getProject', 'GET', `/api/v1/projects/${this.opts.projectId}/`);
    return p.name;
  }
}

export function buildRollout(variantOptionId: number, variantWeight: number, controlValue = 'control'): ExperimentRollout {
  if (!(variantWeight > 0 && variantWeight < 100)) throw new Error(`variant weight must be in (0,100), got ${variantWeight}`);
  return {
    enabled: true,
    rollout_percentage: 100,
    feature_state_value: { type: 'string', value: controlValue },
    multivariate_feature_state_values: [{ multivariate_feature_option: variantOptionId, percentage_allocation: variantWeight }],
  };
}

export const isFlagsmithDatabase = (c: WarehouseConnection) =>
  c.warehouse_type === 'postgres' && c.config?.source === 'flagsmith_database';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
