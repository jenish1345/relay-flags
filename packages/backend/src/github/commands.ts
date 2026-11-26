/**
 * Parse `/relay <command>` from a comment. Only the first line that starts with
 * `/relay` counts, so quoting an old command in a reply doesn't re-trigger it.
 */
export type RelayCommand = 'ship' | 'approve' | 'reject' | 'status';

export function parseCommand(body: string | null | undefined): RelayCommand | null {
  if (!body) return null;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('>')) continue; // quoted
    const m = /^\/relay\s+(\w+)\b/i.exec(line);
    if (m) {
      const cmd = m[1]!.toLowerCase();
      return cmd === 'ship' || cmd === 'approve' || cmd === 'reject' || cmd === 'status' ? cmd : null;
    }
  }
  return null;
}

/** Repo maintainers may approve/reject. GitHub reports `role_name` (admin|maintain|write|triage|read). */
export function canApprove(roleName: string | undefined, permission: string | undefined, approverRoles: string[]): boolean {
  return approverRoles.includes(roleName ?? '') || approverRoles.includes(permission ?? '');
}
