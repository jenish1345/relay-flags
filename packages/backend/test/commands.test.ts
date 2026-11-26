import { describe, it, expect } from 'vitest';
import { parseCommand, canApprove } from '../src/github/commands.js';

describe('parseCommand', () => {
  it('parses commands case-insensitively', () => {
    expect(parseCommand('/relay ship')).toBe('ship');
    expect(parseCommand('  /Relay APPROVE  ')).toBe('approve');
    expect(parseCommand('thanks!\n/relay reject because X')).toBe('reject');
  });
  it('ignores unknown commands, quotes and plain text', () => {
    expect(parseCommand('/relay deploy')).toBeNull();
    expect(parseCommand('> /relay approve\nok')).toBeNull();
    expect(parseCommand('please relay ship this')).toBeNull();
    expect(parseCommand(null)).toBeNull();
  });
});

describe('canApprove', () => {
  it('allows admin/maintain by default and denies write', () => {
    const roles = ['admin', 'maintain'];
    expect(canApprove('admin', 'admin', roles)).toBe(true);
    expect(canApprove('maintain', 'write', roles)).toBe(true);
    expect(canApprove('write', 'write', roles)).toBe(false);
  });
});
