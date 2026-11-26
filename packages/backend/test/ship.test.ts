/**
 * The whole /relay ship pipeline with fakes for GitHub, Claude, Flagsmith and the DB.
 * Proves the orchestration: plan → code → review (with retry) → flag created OFF → PR opened.
 */
import { describe, it, expect, vi } from 'vitest';
import { shipIssue } from '../src/pipeline/ship.js';
import type { Ctx } from '../src/pipeline/context.js';
import type { LLM, StructuredRequest } from '../src/agents/llm.js';

const REPO_FILES: Record<string, string> = {
  'RELAY.md': "Use `await isTreatment(req, '<flag>')` from src/flags.js.",
  '.relay.json': JSON.stringify({ allowedPaths: ['src/'], flagHelper: 'isTreatment' }),
  'src/flags.js': 'export async function isTreatment(req, flag) { return false }',
  'src/views/signup.js': "export const cta = () => 'Sign up';\n",
};
const GATED = `import { isTreatment } from '../flags.js';
export const cta = async (req) => (await isTreatment(req, 'relay_signup_cta_copy')) ? 'Start your free trial' : 'Sign up';
`;

function fakeGitHub() {
  const calls: { route: string; params: Record<string, unknown> }[] = [];
  const request = vi.fn(async (route: string, params: Record<string, unknown> = {}) => {
    calls.push({ route, params });
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    switch (route) {
      case 'GET /repos/{owner}/{repo}': return { data: { default_branch: 'main' } };
      case 'GET /repos/{owner}/{repo}/git/trees/{tree_sha}':
        return { data: { tree: Object.keys(REPO_FILES).map((path) => ({ path, type: 'blob' })) } };
      case 'GET /repos/{owner}/{repo}/contents/{path}':
        return { data: { type: 'file', content: b64(REPO_FILES[params.path as string]!) } };
      case 'GET /repos/{owner}/{repo}/git/ref/{ref}': return { data: { object: { sha: 'base-sha' } } };
      case 'GET /repos/{owner}/{repo}/git/commits/{commit_sha}': return { data: { tree: { sha: 'base-tree' } } };
      case 'POST /repos/{owner}/{repo}/git/blobs': return { data: { sha: 'blob-sha' } };
      case 'POST /repos/{owner}/{repo}/git/trees': return { data: { sha: 'tree-sha' } };
      case 'POST /repos/{owner}/{repo}/git/commits': return { data: { sha: 'commit-sha' } };
      case 'POST /repos/{owner}/{repo}/pulls': return { data: { number: 42, html_url: 'https://github.com/o/r/pull/42' } };
      default: return { data: {} }; // comments, refs, reactions
    }
  });
  return { octokit: { request } as never, calls };
}

/** Scripted Claude: the reviewer rejects the first attempt, approves the second. */
function fakeLLM(opts: { reviewerAlwaysRejects?: boolean } = {}): LLM & { agents: string[] } {
  const agents: string[] = [];
  let reviews = 0;
  return {
    model: 'fake-model',
    agents,
    async structured<T>(req: StructuredRequest) {
      agents.push(req.agent);
      const tokens = { in: 10, out: 10 };
      if (req.agent === 'planner')
        return { output: { task_type: 'copy', summary: 'Change CTA', approach: 'new copy', files_in_scope: ['src/views/signup.js'], flag_name: 'relay_signup_cta_copy', hypothesis: 'more signups' } as T, tokens };
      if (req.agent === 'coder') return { output: { files: [{ path: 'src/views/signup.js', content: GATED }], pr_title: 'Try new CTA copy', pr_body: 'body' } as T, tokens };
      reviews++;
      const approved = !opts.reviewerAlwaysRejects && reviews >= 2;
      return { output: { approved, issues: approved ? [] : ['add a comment'], summary: approved ? 'scoped and gated' : 'needs work' } as T, tokens };
    },
  };
}

function fakeCtx(llm: LLM) {
  const gh = fakeGitHub();
  const runs = new Map<string, Record<string, unknown>>();
  const steps: string[] = [];
  const flags: { name: string; enabled: false }[] = [];
  const experiments: unknown[] = [];
  const ctx = {
    config: { flagsmith: { dashboardUrl: 'http://fs', projectId: 1, environmentKey: 'E' } },
    llm,
    github: async () => gh.octokit,
    trust: { ensureAgent: async () => 1 },
    fs: {
      findFlagByName: async () => undefined,
      createMultivariateFlag: vi.fn(async (name: string) => { flags.push({ name, enabled: false }); return { id: 7 }; }),
      addVariant: vi.fn(async () => ({ id: 8 })),
    },
    runs: {
      create: async (r: object) => { const run = { id: 'run-00000001', status: 'queued', ...r }; runs.set(run.id, run); return run; },
      activeForIssue: async () => undefined,
      update: async (id: string, p: object) => { Object.assign(runs.get(id)!, p); },
    },
    steps: { start: async (_r: string, s: string) => { steps.push(s); return s; }, finish: async () => {} },
    experiments: { insertFlag: async (...a: unknown[]) => { experiments.push(a); } },
  } as unknown as Ctx;
  return { ctx, gh, runs, steps, flags, experiments };
}

const req = { installationId: 1, repo: 'o/r', issueNumber: 5, issueTitle: 'Better signup button', issueBody: 'Make it convert', requestedBy: 'jen' };

describe('shipIssue', () => {
  it('plans, retries after review feedback, creates the flag OFF and opens a PR', async () => {
    const llm = fakeLLM();
    const { ctx, gh, runs, steps, flags, experiments } = fakeCtx(llm);
    await shipIssue(ctx, req);

    expect(llm.agents).toEqual(['planner', 'coder', 'reviewer', 'coder', 'reviewer']);
    expect(steps).toEqual(['snapshot', 'plan', 'code#1', 'review#1', 'code#2', 'review#2', 'create_flag', 'open_pr']);
    expect(flags).toEqual([{ name: 'relay_signup_cta_copy', enabled: false }]);
    expect(experiments).toEqual([['run-00000001', 7, 8, 'treatment']]);

    const run = runs.get('run-00000001')!;
    expect(run).toMatchObject({ status: 'pr_open', pr_number: 42, flag_name: 'relay_signup_cta_copy', files_changed: ['src/views/signup.js'] });

    const pr = gh.calls.find((c) => c.route === 'POST /repos/{owner}/{repo}/pulls')!;
    expect(pr.params).toMatchObject({ head: 'relay/relay_signup_cta_copy-run-00', base: 'main', title: 'Try new CTA copy' });
    expect(String(pr.params.body)).toContain('Closes #5');
    expect(String(pr.params.body)).toContain('/relay approve');
    const blob = gh.calls.find((c) => c.route === 'POST /repos/{owner}/{repo}/git/blobs')!;
    expect(blob.params.content).toBe(GATED);
  });

  it('opens no PR and creates no flag when the reviewer keeps rejecting', async () => {
    const { ctx, gh, runs, flags } = fakeCtx(fakeLLM({ reviewerAlwaysRejects: true }));
    await shipIssue(ctx, req);
    expect(flags).toEqual([]);
    expect(gh.calls.some((c) => c.route === 'POST /repos/{owner}/{repo}/pulls')).toBe(false);
    expect(runs.get('run-00000001')!.status).toBe('failed');
    const last = gh.calls.filter((c) => c.route.includes('/comments')).at(-1)!;
    expect(String(last.params.body)).toContain('Reviewer agent rejected');
  });

  it('replies with a setup error when no Claude key is configured', async () => {
    const { ctx, gh } = fakeCtx(fakeLLM());
    await shipIssue({ ...ctx, llm: undefined }, req);
    expect(String(gh.calls[0]!.params.body)).toContain('ANTHROPIC_API_KEY');
  });
});
