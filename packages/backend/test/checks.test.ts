import { describe, it, expect } from 'vitest';
import { deterministicChecks, unifiedDiff } from '../src/agents/checks.js';
import type { Plan } from '../src/agents/types.js';

const plan: Plan = {
  task_type: 'copy', summary: 's', approach: 'a', hypothesis: 'h',
  files_in_scope: ['src/views/signup.js'], flag_name: 'relay_signup_cta_copy',
};
const before = { 'src/views/signup.js': "export const cta = () => 'Sign up';\n" };
const gated = `import { isTreatment } from '../flags.js';
export const cta = async (req) => (await isTreatment(req, 'relay_signup_cta_copy')) ? 'Start free' : 'Sign up';
`;
const base = { plan, before, allowedPaths: ['src/'], flagHelper: 'isTreatment', mode: 'ship' as const };

describe('deterministicChecks (ship)', () => {
  it('passes a scoped, flag-gated change', () => {
    expect(deterministicChecks({ ...base, files: [{ path: 'src/views/signup.js', content: gated }] })).toEqual([]);
  });
  it('rejects changes without the flag check', () => {
    const issues = deterministicChecks({ ...base, files: [{ path: 'src/views/signup.js', content: "export const cta = () => 'Start';\n" }] });
    expect(issues.join()).toMatch(/no isTreatment/);
  });
  it('rejects out-of-scope, disallowed and dependency files', () => {
    const issues = deterministicChecks({
      ...base,
      files: [{ path: 'src/views/signup.js', content: gated }, { path: 'package.json', content: '{}' }, { path: 'scripts/x.js', content: 'x' }],
    });
    expect(issues.join('\n')).toMatch(/package.json is outside the planned scope/);
    expect(issues.join('\n')).toMatch(/dependency changes/);
    expect(issues.join('\n')).toMatch(/scripts\/x.js is outside the repo's allowed paths/);
  });
  it('rejects an empty change and a bad flag name', () => {
    const issues = deterministicChecks({
      ...base, plan: { ...plan, flag_name: 'Bad-Name' },
      files: [{ path: 'src/views/signup.js', content: before['src/views/signup.js'] }],
    });
    expect(issues.join('\n')).toMatch(/empty/);
    expect(issues.join('\n')).toMatch(/flag name/);
  });
});

describe('deterministicChecks (cleanup)', () => {
  it('fails while the flag is still referenced, passes once removed', () => {
    const cleanup = { ...base, mode: 'cleanup' as const, before: { 'src/views/signup.js': gated } };
    expect(deterministicChecks({ ...cleanup, files: [{ path: 'src/views/signup.js', content: gated + '\n' }] }).join()).toMatch(/still referenced/);
    expect(deterministicChecks({ ...cleanup, files: [{ path: 'src/views/signup.js', content: "export const cta = () => 'Start free';\n" }] })).toEqual([]);
  });
});

describe('unifiedDiff', () => {
  it('produces a reviewable patch', () => {
    const d = unifiedDiff(before, [{ path: 'src/views/signup.js', content: gated }]);
    expect(d).toContain('--- a/src/views/signup.js');
    expect(d).toContain("+export const cta = async (req)");
  });
});
