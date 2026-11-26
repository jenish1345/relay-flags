import { describe, it, expect } from 'vitest';
import { updateScore, weightForTrust, type RolloutTier } from '../src/trust/score.js';

// Same rows as the rollout_tiers seed in 001_init.sql
const tiers: RolloutTier[] = [
  { minTrust: 0, variantWeight: 5, label: 'new / untrusted' },
  { minTrust: 0.3, variantWeight: 10, label: 'probation' },
  { minTrust: 0.5, variantWeight: 20, label: 'established' },
  { minTrust: 0.7, variantWeight: 35, label: 'trusted' },
  { minTrust: 0.85, variantWeight: 50, label: 'highly trusted' },
];

describe('weightForTrust (rollout % mapping)', () => {
  it.each([
    [0, 5], [0.2, 5], [0.299, 5], [0.3, 10], [0.49, 10], [0.5, 20], [0.69, 20], [0.7, 35], [0.849, 35], [0.85, 50], [0.9, 50], [1, 50],
  ])('trust %s → %s%% on new code', (score, weight) => {
    expect(weightForTrust(score, tiers).variantWeight).toBe(weight);
  });
  it('works regardless of row order', () => {
    expect(weightForTrust(0.6, [...tiers].reverse()).variantWeight).toBe(20);
  });
  it('requires a 0 tier', () => {
    expect(() => weightForTrust(0.5, tiers.slice(1))).toThrow();
  });
});

describe('updateScore', () => {
  it('moves toward 1 on wins and toward 0 on bad outcomes', () => {
    expect(updateScore(0.2, 'win')).toBe(0.32);
    expect(updateScore(0.5, 'loss')).toBe(0.45);
    expect(updateScore(0.5, 'reject')).toBe(0.4);
    expect(updateScore(0.85, 'kill')).toBe(0.595);
  });
  it('stays within [0,1]', () => {
    expect(updateScore(1, 'win')).toBe(1);
    expect(updateScore(0, 'kill')).toBe(0);
  });
  it('a new agent needs 3 wins to reach the 20% tier', () => {
    let s = 0.2;
    for (let i = 0; i < 3; i++) s = updateScore(s, 'win');
    expect(weightForTrust(s, tiers).variantWeight).toBe(20);
  });
  it('one kill drops a top agent from 50% to 20%', () => {
    expect(weightForTrust(updateScore(0.85, 'kill'), tiers).variantWeight).toBe(20);
  });
});
