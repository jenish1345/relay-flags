/**
 * Planner → Coder → Reviewer. Each function is one Claude call with a forced
 * JSON output. Orchestration (retries, PR opening) lives in pipeline/ship.ts.
 */
import type { LLM } from './llm.js';
import type { Logger } from '../logger.js';
import { TASK_TYPES, type CodeChange, type Plan, type RepoSnapshot, type Review } from './types.js';
import { CODER_CLEANUP_SYSTEM, CODER_SYSTEM, PLANNER_SYSTEM, REVIEWER_CLEANUP_SYSTEM, REVIEWER_SYSTEM } from './prompts.js';

const fence = (path: string, text: string) => `--- ${path} ---\n${text}\n--- end ${path} ---`;

function repoContext(repo: RepoSnapshot, only?: string[]) {
  const paths = only ?? Object.keys(repo.contents);
  return [
    `Repository files:\n${repo.files.join('\n')}`,
    repo.conventions ? `RELAY.md (repo conventions for flags):\n${repo.conventions}` : 'RELAY.md: (none)',
    repo.allowedPaths.length ? `Allowed paths: ${repo.allowedPaths.join(', ')}` : '',
    ...paths.filter((p) => repo.contents[p] !== undefined).map((p) => fence(p, repo.contents[p]!)),
  ].filter(Boolean).join('\n\n');
}

export async function plan(llm: LLM, issue: { title: string; body: string }, repo: RepoSnapshot, log: Logger) {
  return llm.structured<Plan>(
    {
      agent: 'planner',
      system: PLANNER_SYSTEM,
      user: `ISSUE: ${issue.title}\n\n${issue.body || '(no description)'}\n\n${repoContext(repo)}`,
      toolName: 'submit_plan',
      toolDescription: 'Submit the change plan.',
      schema: {
        type: 'object',
        required: ['task_type', 'summary', 'approach', 'files_in_scope', 'flag_name', 'hypothesis'],
        properties: {
          task_type: { type: 'string', enum: [...TASK_TYPES] },
          summary: { type: 'string', description: 'One sentence describing the change.' },
          approach: { type: 'string', description: 'What the new (treatment) code path does, concretely.' },
          files_in_scope: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 4 },
          flag_name: { type: 'string', pattern: '^relay_[a-z0-9_]+$', maxLength: 40 },
          hypothesis: { type: 'string' },
        },
      },
      maxTokens: 2000,
    },
    log,
  );
}

const codeSchema = {
  type: 'object',
  required: ['files', 'pr_title', 'pr_body'],
  properties: {
    files: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['path', 'content'],
        properties: { path: { type: 'string' }, content: { type: 'string', description: 'FULL new file content' } },
      },
    },
    pr_title: { type: 'string' },
    pr_body: { type: 'string' },
  },
};

export async function code(
  llm: LLM, p: Plan, repo: RepoSnapshot, mode: 'ship' | 'cleanup', feedback: string[], log: Logger,
) {
  const task =
    mode === 'ship'
      ? `PLAN:\n${JSON.stringify(p, null, 2)}`
      : `CLEAN-UP: experiment for flag "${p.flag_name}" was won by the TREATMENT path and approved by a maintainer. ` +
        `Remove the flag; keep only the treatment code. Files that reference the flag: ${p.files_in_scope.join(', ')}`;
  const fb = feedback.length ? `\n\nTHE REVIEWER REJECTED YOUR PREVIOUS ATTEMPT. Fix all of these:\n- ${feedback.join('\n- ')}` : '';
  return llm.structured<CodeChange>(
    {
      agent: 'coder',
      system: mode === 'ship' ? CODER_SYSTEM : CODER_CLEANUP_SYSTEM,
      user: `${task}${fb}\n\n${repoContext(repo, p.files_in_scope)}`,
      toolName: 'submit_change',
      toolDescription: 'Submit the full new content of every changed file plus PR text.',
      schema: codeSchema,
      maxTokens: 16000,
    },
    log,
  );
}

export async function review(
  llm: LLM, p: Plan, diff: string, conventions: string | null, mode: 'ship' | 'cleanup', log: Logger,
) {
  return llm.structured<Review>(
    {
      agent: 'reviewer',
      system: mode === 'ship' ? REVIEWER_SYSTEM : REVIEWER_CLEANUP_SYSTEM,
      user: `PLAN:\n${JSON.stringify(p, null, 2)}\n\nRELAY.md:\n${conventions ?? '(none)'}\n\nDIFF:\n${diff}`,
      toolName: 'submit_review',
      toolDescription: 'Approve or reject the diff.',
      schema: {
        type: 'object',
        required: ['approved', 'issues', 'summary'],
        properties: {
          approved: { type: 'boolean' },
          issues: { type: 'array', items: { type: 'string' } },
          summary: { type: 'string', description: 'One or two sentences for the PR comment.' },
        },
      },
      maxTokens: 2000,
    },
    log,
  );
}
