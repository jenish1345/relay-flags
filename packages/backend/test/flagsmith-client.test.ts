import { describe, it, expect, vi } from 'vitest';
import { FlagsmithClient, FlagsmithApiError, buildRollout } from '../src/flagsmith/client.js';
import { pino } from 'pino';

type Call = { url: string; method: string; body: unknown; auth: string | null };

/** A fake fetch that records calls and replies from a queue. */
function fakeFetch(replies: { status: number; body?: unknown }[]) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers.get('Authorization'),
    });
    const r = replies.shift() ?? { status: 200, body: {} };
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status });
  });
  return { fn: fn as unknown as typeof fetch, calls };
}

const make = (replies: { status: number; body?: unknown }[]) => {
  const f = fakeFetch(replies);
  const client = new FlagsmithClient({
    apiUrl: 'http://fs:8000', adminApiKey: 'KEY', projectId: 7, environmentKey: 'ENV',
    fetch: f.fn, logger: pino({ level: 'silent' }), retries: 1,
  });
  return { client, calls: f.calls };
};

describe('FlagsmithClient', () => {
  it('creates a disabled multivariate flag with an Api-Key header', async () => {
    const { client, calls } = make([{ status: 201, body: { id: 1, name: 'f' } }]);
    await client.createMultivariateFlag('relay_btn', 'desc');
    expect(calls[0]).toMatchObject({
      url: 'http://fs:8000/api/v1/projects/7/features/',
      method: 'POST',
      auth: 'Api-Key KEY',
      body: { name: 'relay_btn', type: 'MULTIVARIATE', initial_value: 'control', default_enabled: false },
    });
  });

  it('adds a keyed variant (keys are required for experiment exposures)', async () => {
    const { client, calls } = make([{ status: 201, body: { id: 3 } }]);
    await client.addVariant(1, 'treatment', 'treatment');
    expect(calls[0]?.url).toBe('http://fs:8000/api/v1/projects/7/features/1/mv-options/');
    expect(calls[0]?.body).toMatchObject({ feature: 1, key: 'treatment', string_value: 'treatment', type: 'unicode' });
  });

  it('creates an experiment with 100% enrolment and the trust weight on the variant', async () => {
    const { client, calls } = make([{ status: 201, body: { id: 9 } }]);
    await client.createExperiment({
      featureId: 1, variantOptionId: 3, variantWeight: 5, name: 'n', hypothesis: 'h',
      metrics: [{ metricId: 2, expected: 'increase' }],
    });
    expect(calls[0]?.url).toBe('http://fs:8000/api/v1/environments/ENV/experiments/');
    expect(calls[0]?.body).toEqual({
      feature: 1, name: 'n', hypothesis: 'h',
      metrics: [{ metric: 2, expected_direction: 'increase' }],
      experiment_rollout: {
        enabled: true, rollout_percentage: 100,
        feature_state_value: { type: 'string', value: 'control' },
        multivariate_feature_state_values: [{ multivariate_feature_option: 3, percentage_allocation: 5 }],
      },
    });
  });

  it('completes with variant only when a variant id is given; disable sends no variant', async () => {
    const { client, calls } = make([{ status: 200, body: {} }, { status: 200, body: {} }]);
    await client.completeExperiment(9, 'variant', 3);
    await client.completeExperiment(9, 'disable');
    expect(calls[0]?.body).toEqual({ rollout_decision: 'variant', rollout_variant: 3 });
    expect(calls[1]?.body).toEqual({ rollout_decision: 'disable' });
    expect(calls[1]?.url).toBe('http://fs:8000/api/v1/environments/ENV/experiments/9/complete/');
  });

  it('treats a throttled results refresh as non-fatal', async () => {
    const { client } = make([{ status: 429, body: { detail: 'A refresh was requested recently.' } }]);
    expect(await client.refreshResults(9)).toEqual({ throttled: true });
  });

  it('retries 503 then succeeds', async () => {
    const { client, calls } = make([{ status: 503 }, { status: 200, body: { id: 9, status: 'running' } }]);
    expect((await client.getExperiment(9)).status).toBe('running');
    expect(calls).toHaveLength(2);
  });

  it('throws FlagsmithApiError with status and body on 4xx', async () => {
    const { client } = make([{ status: 400, body: { feature: ['This field is required.'] } }]);
    await expect(client.addVariant(1, 'k', 'v')).rejects.toMatchObject({ status: 400, op: 'addVariant' });
    await expect(make([{ status: 404, body: {} }]).client.getFlag(1)).rejects.toBeInstanceOf(FlagsmithApiError);
  });

  it('ensureWarehouse keeps a Flagsmith-database connection', async () => {
    const conn = { id: 1, warehouse_type: 'postgres', config: { source: 'flagsmith_database' } };
    const { client, calls } = make([{ status: 200, body: [conn] }]);
    expect(await client.ensureWarehouse()).toEqual(conn);
    expect(calls).toHaveLength(1);
  });

  it('ensureWarehouse replaces a wrong connection with the Flagsmith database', async () => {
    const { client, calls } = make([
      { status: 200, body: [{ id: 4, warehouse_type: 'flagsmith', config: null }] },
      { status: 204 },
      { status: 201, body: { id: 5 } },
    ]);
    await client.ensureWarehouse();
    expect(calls.map((c) => `${c.method} ${c.url.replace('http://fs:8000', '')}`)).toEqual([
      'GET /api/v1/environments/ENV/warehouse-connections/',
      'DELETE /api/v1/environments/ENV/warehouse-connections/4/',
      'POST /api/v1/environments/ENV/warehouse-connections/',
    ]);
    expect(calls[2]?.body).toEqual({ warehouse_type: 'postgres', config: { source: 'flagsmith_database' } });
  });

  it('ensureMetric reuses an existing metric by name across pages', async () => {
    const { client, calls } = make([
      { status: 200, body: { count: 2, next: 'http://fs:8000/api/v1/environments/ENV/experiment-metrics/?page=2', results: [{ id: 1, name: 'x' }] } },
      { status: 200, body: { count: 2, next: null, results: [{ id: 2, name: 'relay_signup' }] } },
    ]);
    expect((await client.ensureMetric('relay_signup', 'signup', 'occurrence', 'up')).id).toBe(2);
    expect(calls).toHaveLength(2);
  });

  it('buildRollout rejects nonsense weights', () => {
    expect(() => buildRollout(1, 0)).toThrow();
    expect(() => buildRollout(1, 100)).toThrow();
  });
});
