/**
 * Deterministic guard-rails that run BEFORE the LLM reviewer. If any fails,
 * the change is rejected without spending tokens. Pure functions, unit-tested.
 */
import { createTwoFilesPatch } from 'diff';
import type { FileChange, Plan } from './types.js';

export const FLAG_NAME_RE = /^relay_[a-z0-9]+(?:_[a-z0-9]+){0,6}$/;

export function unifiedDiff(before: Record<string, string | null>, files: FileChange[]): string {
  return files
    .map((f) => createTwoFilesPatch(`a/${f.path}`, `b/${f.path}`, before[f.path] ?? '', f.content, '', '', { context: 3 }))
    .join('\n');
}

export interface CheckInput {
  plan: Plan;
  files: FileChange[];
  before: Record<string, string | null>;
  allowedPaths: string[];
  flagHelper: string; // e.g. "isTreatment"
  mode: 'ship' | 'cleanup';
}

export function deterministicChecks(i: CheckInput): string[] {
  const issues: string[] = [];
  const changed = i.files.filter((f) => (i.before[f.path] ?? null) !== f.content);

  if (!FLAG_NAME_RE.test(i.plan.flag_name)) issues.push(`flag name "${i.plan.flag_name}" must match ${FLAG_NAME_RE}`);
  if (!changed.length) issues.push('the change is empty');

  for (const f of i.files) {
    if (!i.plan.files_in_scope.includes(f.path)) issues.push(`${f.path} is outside the planned scope`);
    if (i.allowedPaths.length && !i.allowedPaths.some((p) => f.path.startsWith(p)))
      issues.push(`${f.path} is outside the repo's allowed paths (${i.allowedPaths.join(', ')})`);
    if (f.path.includes('..') || f.path.startsWith('/')) issues.push(`${f.path} is not a safe relative path`);
    if (/package(-lock)?\.json$/.test(f.path)) issues.push(`${f.path}: dependency changes are not allowed`);
  }

  const flagLiteral = new RegExp(`['"\`]${i.plan.flag_name}['"\`]`);
  const helperCall = new RegExp(`${i.flagHelper}\\s*\\([^)]*['"\`]${i.plan.flag_name}['"\`]`);
  if (i.mode === 'ship') {
    if (!i.files.some((f) => helperCall.test(f.content)))
      issues.push(`no ${i.flagHelper}(…, '${i.plan.flag_name}') check found: the change must be gated by the flag`);
  } else {
    const left = i.files.filter((f) => flagLiteral.test(f.content)).map((f) => f.path);
    if (left.length) issues.push(`flag ${i.plan.flag_name} is still referenced in ${left.join(', ')}`);
  }
  return issues;
}
