/**
 * Steps 5–9 with in-memory fakes: merge → experiment, results → card / auto-revert,
 * approve / reject / permission checks, kill switch, clean-up PR, flag deletion.
 * (The same flow was also run end to end against a real Flagsmith + demo app; see README.)
 */
import { describe, it, expect, vi } from 'vitest';
import { onPrClosed } from '../src/pipeline/merge.js';
import { handleDecision } from '../src/pipeline/decide.js';
import { resultsTick } from '../src/workers/resultsPoller.js';
import { decideKill, killSwitchTick } from '../src/workers/killSwitch.js';
import { RunnerDeployer } from '../src/deploy/deployer.js';
import type { Ctx } from '../src/pipeline/context.js';
import type { LLM, StructuredRequest } from '../src/agents/llm.js';
import type { ExperimentResults } from '../src/flagsmith/types.js';

const FLAG = 'relay_signup_cta_copy';
const GATED = `import { isTreatment } from '../flags.js';\nexport const cta = async (req) => (await isTreatment(req, '${FLAG}')) ? 'Start free' : 'Sign up';\n`;
const CLEAN = `export const cta = async () => 'Start free';\n`;

function results(chance: number): ExperimentResults {
  return {
    as_of: '2026-11-26T10:00:00Z', last_error_at: null, refresh_requested_at: null, is_final: false,
    payload: { srm_p_value: 0.5, metrics: [{ metric_id: 11, variants: { control: { n: 900, sum: 90, sum_squares: 90 }, treatment: { n: 100, sum: 25, sum_squares: 25 } }, inference: { treatment: { lift: 1.5, ci_low: 0.5, ci_high: 2.5, chance_to_win: chance } } }] },
  };
}

function setup(opts: { status?: string; role?: string; deployOk?: boolean; chance?: number; counts?: Record<string, { requests: number; errors: number }> } = {}) {
  const comments: { issue: number; body: string }[] = [];
  const prs: Record<string, unknown>[] = [];
  const run: Record<string, unknown> = {
    id: 'run-1', repo: 'o/r', installation_id: '9', issue_number: 5, pr_number: 42, cleanup_pr_number: null,
    status: opts.status ?? 'pr_open', flag_name: FLAG, agent_id: 1, task_type: 'copy', base_branch: 'main',
    plan: { task_type: 'copy', summary: 's', approach: 'a', hypothesis: 'h', files_in_scope: ['src/views/signup.js'], flag_name: FLAG },
  };
  const exp: Record<string, unknown> = {
    run_id: 'run-1', fs_feature_id: 7, fs_variant_option_id: 8, fs_experiment_id: opts.status && opts.status !== 'pr_open' ? 99 : null,
    fs_primary_metric_id: 11, variant_key: 'treatment', variant_weight: '5', status: opts.status && opts.status !== 'pr_open' ? 'running' : 'flag_created',
    last_refresh_at: null, card_posted_at: null,
  };
  const trustEvents: string[] = [];
  const fs = {
    ensureMetric: vi.fn(async (name: string) => ({ id: name === 'relay_signup' ? 11 : 12 })),
    createExperiment: vi.fn(async () => ({ id: 99 })),
    startExperiment: vi.fn(async () => ({})),
    refreshResults: vi.fn(async () => ({ throttled: false })),
    getResults: vi.fn(async () => results(opts.chance ?? 0.5)),
    completeExperiment: vi.fn(async () => ({})),
    deleteFlag: vi.fn(async () => null),
  };
  const repoFiles: Record<string, string> = { 'RELAY.md': 'rules', 'src/views/signup.js': GATED };
  const request = vi.fn(async (route: string, p: Record<string, unknown> = {}) => {
    if (route.endsWith('/comments')) comments.push({ issue: p.issue_number as number, body: p.body as string });
    if (route.includes('/permission')) return { data: { permission: opts.role === 'write' ? 'write' : 'admin', role_name: opts.role ?? 'admin' } };
    if (route.includes('/git/trees/')) return { data: { tree: Object.keys(repoFiles).map((path) => ({ path, type: 'blob' })) } };
    if (route.includes('/contents/')) return { data: { type: 'file', content: Buffer.from(repoFiles[p.path as string]!).toString('base64') } };
    if (route.includes('/git/ref/')) return { data: { object: { sha: 'b' } } };
    if (route.includes('/git/commits/')) return { data: { tree: { sha: 't' } } };
    if (route.endsWith('/pulls')) { prs.push(p); return { data: { number: 43, html_url: 'u' } }; }
    return { data: { sha: 'x' } };
  });
  const llm: LLM = {
    model: 'fake',
    async structured<T>(req: StructuredRequest) {
      const tokens = { in: 1, out: 1 };
      if (req.agent === 'coder') return { output: { files: [{ path: 'src/views/signup.js', content: CLEAN }], pr_title: 't', pr_body: 'b' } as T, tokens };
      return { output: { approved: true, issues: [], summary: 'flag removed' } as T, tokens };
    },
  };
  const ctx = {
    config: { approverRoles: ['admin', 'maintain'], kill: { errorRate: 0.05, minRequests: 20, margin: 0.02, windowS: 120 }, flagsmith: { dashboardUrl: 'http://fs', projectId: 1, environmentKey: 'E' } },
    fs, llm,
    db: { query: vi.fn(async (sql: string) => ({ rows: sql.includes('error_counters') ? Object.entries(opts.counts ?? {}).map(([variant, c]) => ({ variant, requests: String(c.requests), errors: String(c.errors) })) : [] })) },
    github: async () => ({ request }),
    deployer: { enabled: true, deploy: vi.fn(async () => ({ ok: opts.deployOk ?? true, detail: 'live' })) },
    trust: {
      rolloutFor: async () => ({ score: 0.2, tier: { minTrust: 0, variantWeight: 5, label: 'new / untrusted' } }),
      record: vi.fn(async (a: { event: string }) => { trustEvents.push(a.event); return { oldScore: 0.2, newScore: 0.3 }; }),
    },
    runs: {
      byPr: async (_r: string, n: number) => (n === run.pr_number ? run : undefined),
      byCleanupPr: async (_r: string, n: number) => (n === run.cleanup_pr_number ? run : undefined),
      update: async (_id: string, p: object) => { Object.assign(run, p); },
    },
    experiments: {
      get: async () => exp,
      update: async (_id: string, p: object) => { Object.assign(exp, p); },
      live: async () => (['experiment_running', 'awaiting_approval'].includes(run.status as string) && exp.status === 'running' ? [{ ...exp, run }] : []),
    },
    steps: { start: async () => 's', finish: async () => {} },
    approvals: { record: vi.fn(async () => {}) },
    deployments: { start: async () => 'd', finish: async () => {} },
  } as unknown as Ctx;
  return { ctx, run, exp, fs, comments, prs, trustEvents };
}

const merged = { installationId: 9, repo: 'o/r', prNumber: 42, merged: true, mergeSha: 'abc1234' };

describe('step 5: merge → deploy → experiment', () => {
  it('deploys the merge sha, then starts an experiment with the trust weight frozen', async () => {
    const t = setup();
    await onPrClosed(t.ctx, merged);
    expect(t.ctx.deployer.deploy).toHaveBeenCalledWith('abc1234');
    expect(t.fs.createExperiment).toHaveBeenCalledWith(expect.objectContaining({ featureId: 7, variantOptionId: 8, variantWeight: 5 }));
    expect(t.fs.startExperiment).toHaveBeenCalledWith(99);
    expect(t.exp).toMatchObject({ status: 'running', variant_weight: 5, trust_at_start: 0.2, fs_experiment_id: 99 });
    expect(t.run.status).toBe('experiment_running');
    expect(t.comments.at(-1)!.body).toContain('**5%** of users');
  });
  it('never starts an experiment against old code when the deploy fails', async () => {
    const t = setup({ deployOk: false });
    await onPrClosed(t.ctx, merged);
    expect(t.fs.createExperiment).not.toHaveBeenCalled();
    expect(t.run.status).toBe('failed');
  });
  it('deletes the unused flag when the PR is closed without merging', async () => {
    const t = setup();
    await onPrClosed(t.ctx, { ...merged, merged: false, mergeSha: null });
    expect(t.fs.deleteFlag).toHaveBeenCalledWith(7);
    expect(t.run.status).toBe('failed');
  });
});

describe('step 7: results poller', () => {
  it('posts ONE result card on a win and waits for a human', async () => {
    const t = setup({ status: 'experiment_running', chance: 0.97 });
    await resultsTick(t.ctx);
    await resultsTick(t.ctx);
    expect(t.run.status).toBe('awaiting_approval');
    expect(t.comments.filter((c) => c.body.includes('A human decides'))).toHaveLength(1);
    expect(t.fs.completeExperiment).not.toHaveBeenCalled(); // never auto-rollout
    expect(t.fs.refreshResults).toHaveBeenCalledTimes(1); // respects Flagsmith's 5-minute refresh limit
  });
  it('reverts to control and lowers trust when control clearly wins', async () => {
    const t = setup({ status: 'experiment_running', chance: 0.02 });
    await resultsTick(t.ctx);
    expect(t.fs.completeExperiment).toHaveBeenCalledWith(99, 'control');
    expect(t.trustEvents).toEqual(['loss']);
    expect(t.run.status).toBe('lost');
  });
  it('does nothing while inconclusive', async () => {
    const t = setup({ status: 'experiment_running', chance: 0.6 });
    await resultsTick(t.ctx);
    expect(t.run.status).toBe('experiment_running');
    expect(t.comments).toHaveLength(0);
  });
});

describe('step 7–8: human decision', () => {
  const decide = (decision: 'approve' | 'reject') => ({ installationId: 9, repo: 'o/r', prNumber: 42, login: 'jen', commentId: 1, decision });

  it('approve → winner to 100%, trust win, clean-up PR that removes the flag', async () => {
    const t = setup({ status: 'awaiting_approval' });
    await handleDecision(t.ctx, decide('approve'));
    expect(t.fs.completeExperiment).toHaveBeenCalledWith(99, 'variant', 8);
    expect(t.trustEvents).toEqual(['win']);
    expect(t.prs[0]).toMatchObject({ title: `Clean up flag ${FLAG}`, base: 'main' });
    expect(t.run).toMatchObject({ status: 'cleanup_pr_open', cleanup_pr_number: 43 });
  });
  it('reject → back to control, trust lowered', async () => {
    const t = setup({ status: 'awaiting_approval' });
    await handleDecision(t.ctx, decide('reject'));
    expect(t.fs.completeExperiment).toHaveBeenCalledWith(99, 'control');
    expect(t.trustEvents).toEqual(['reject']);
    expect(t.run.status).toBe('rejected');
  });
  it('ignores users without a maintainer role', async () => {
    const t = setup({ status: 'awaiting_approval', role: 'write' });
    await handleDecision(t.ctx, decide('approve'));
    expect(t.fs.completeExperiment).not.toHaveBeenCalled();
    expect(t.comments.at(-1)!.body).toContain('only repository admin / maintain');
  });
  it('refuses to approve before the experiment has a winner', async () => {
    const t = setup({ status: 'experiment_running' });
    await handleDecision(t.ctx, decide('approve'));
    expect(t.fs.completeExperiment).not.toHaveBeenCalled();
    expect(t.comments.at(-1)!.body).toContain('Nothing to decide');
  });
  it('clean-up PR merged → redeploy, THEN delete the flag', async () => {
    const t = setup({ status: 'cleanup_pr_open' });
    t.run.cleanup_pr_number = 43;
    const order: string[] = [];
    (t.ctx.deployer.deploy as ReturnType<typeof vi.fn>).mockImplementation(async () => { order.push('deploy'); return { ok: true, detail: '' }; });
    t.fs.deleteFlag.mockImplementation(async () => { order.push('delete'); return null; });
    await onPrClosed(t.ctx, { ...merged, prNumber: 43, mergeSha: 'def5678' });
    expect(order).toEqual(['deploy', 'delete']);
    expect(t.run.status).toBe('done');
  });
});

describe('step 6: kill switch', () => {
  const cfg = { errorRate: 0.05, minRequests: 20, margin: 0.02 };
  it('decideKill needs enough data, a high rate, and to be worse than control', () => {
    expect(decideKill({ requests: 10, errors: 10 }, null, cfg).kill).toBe(false); // too little data
    expect(decideKill({ requests: 100, errors: 3 }, null, cfg).kill).toBe(false); // 3% < 5%
    expect(decideKill({ requests: 100, errors: 10 }, { requests: 900, errors: 85 }, cfg).kill).toBe(false); // control is as bad
    expect(decideKill({ requests: 100, errors: 10 }, { requests: 900, errors: 9 }, cfg).kill).toBe(true);
    expect(decideKill({ requests: 30, errors: 20 }, null, cfg).kill).toBe(true);
  });
  it('kills a live experiment: flag disabled, trust lowered, PR told', async () => {
    const t = setup({ status: 'experiment_running', counts: { treatment: { requests: 70, errors: 45 }, control: { requests: 630, errors: 0 } } });
    await killSwitchTick(t.ctx);
    expect(t.fs.completeExperiment).toHaveBeenCalledWith(99, 'disable');
    expect(t.trustEvents).toEqual(['kill']);
    expect(t.run.status).toBe('killed');
    expect(t.comments.at(-1)!.body).toContain('Kill switch fired');
  });
  it('leaves healthy experiments alone', async () => {
    const t = setup({ status: 'experiment_running', counts: { treatment: { requests: 70, errors: 0 }, control: { requests: 630, errors: 1 } } });
    await killSwitchTick(t.ctx);
    expect(t.fs.completeExperiment).not.toHaveBeenCalled();
  });
});

describe('deployer', () => {
  it('waits until the runner reports the requested sha as running', async () => {
    const replies = [
      new Response('{"accepted":"abc"}', { status: 202 }),
      new Response('{"sha":"old","status":"deploying"}'),
      new Response('{"sha":"abc","status":"running"}'),
    ];
    const fetchFn = vi.fn(async () => replies.shift()!) as unknown as typeof fetch;
    const d = new RunnerDeployer('http://runner', 'tok', 5, fetchFn, 1);
    expect((await d.deploy('abc')).ok).toBe(true);
  });
  it('reports failure and disabled state', async () => {
    const fetchFn = vi.fn(async () => new Response('nope', { status: 401 })) as unknown as typeof fetch;
    expect((await new RunnerDeployer('http://runner', 'bad', 5, fetchFn, 1).deploy('abc')).ok).toBe(false);
    expect(new RunnerDeployer(undefined, 't', 5).enabled).toBe(false);
  });
});
