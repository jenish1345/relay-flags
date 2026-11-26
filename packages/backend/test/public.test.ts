import { describe, it, expect } from 'vitest';
import type pg from 'pg';
import { publicSummary } from '../src/http/public.js';

const fakeDb = (rows: Record<string, unknown[]>) =>
  ({
    query: async (sql: string) => ({
      rows: sql.includes('rollout_tiers') ? rows.tiers : sql.includes('trust_scores') ? rows.agents : rows.runs,
    }),
  }) as unknown as pg.Pool;

describe('GET /api/public/summary', () => {
  it('maps trust scores to their rollout tier and exposes only public run fields', async () => {
    const s = await publicSummary(fakeDb({
      tiers: [
        { min_trust: '0.000', variant_weight: '5.00', label: 'new / untrusted' },
        { min_trust: '0.300', variant_weight: '10.00', label: 'probation' },
        { min_trust: '0.500', variant_weight: '20.00', label: 'established' },
      ],
      agents: [{ name: 'relay-coder', task_type: 'copy', score: '0.320', wins: 1, losses: 0, rejections: 0, kills: 0 }],
      runs: [{ repo: 'o/r', issue_number: 5, pr_number: 12, flag_name: 'relay_x', status: 'awaiting_approval', variant_weight: '5.00', last_win_probability: '0.97200', updated_at: new Date('2026-11-26T10:00:00Z'), requested_by: 'secret-should-not-leak' }],
    }));
    expect(s.agents).toEqual([{ agent: 'relay-coder', taskType: 'copy', score: 0.32, weight: 10, tier: 'probation', wins: 1, losses: 0, rejections: 0, kills: 0 }]);
    expect(s.runs[0]).toEqual({ repo: 'o/r', issue: 5, pr: 12, flag: 'relay_x', status: 'awaiting_approval', weight: 5, winProbability: 0.972, updatedAt: '2026-11-26T10:00:00.000Z' });
    expect(JSON.stringify(s)).not.toContain('secret-should-not-leak');
  });

  it('handles an empty database', async () => {
    expect(await publicSummary(fakeDb({ tiers: [], agents: [], runs: [] }))).toEqual({ agents: [], runs: [] });
  });
});
