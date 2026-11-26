import { describe, it, expect } from 'vitest';
import { summarizeResults, headline } from '../src/flagsmith/results.js';
import type { ExperimentResults } from '../src/flagsmith/types.js';

// Shape copied from a real results payload produced by self-hosted Flagsmith during the smoke test.
const real = (chance: number, lift = 1.55, srm: number | null = null): ExperimentResults => ({
  as_of: '2026-11-26T05:35:25Z', last_error_at: null, refresh_requested_at: null, is_final: false,
  payload: {
    srm_p_value: srm,
    metrics: [{
      metric_id: 2,
      variants: { control: { n: 544, sum: 41, sum_squares: 41 }, treatment: { n: 156, sum: 30, sum_squares: 30 } },
      inference: { treatment: { lift, ci_low: 0.43, ci_high: 2.66, chance_to_win: chance } },
    }],
  },
});

describe('summarizeResults', () => {
  it('is "collecting" before results exist', () => {
    expect(summarizeResults(null, 2, 'treatment').verdict).toBe('collecting');
  });
  it('is "collecting" while Flagsmith withholds inference (null)', () => {
    const r = real(0.5);
    r.payload!.metrics[0]!.inference.treatment = null;
    const s = summarizeResults(r, 2, 'treatment');
    expect(s.verdict).toBe('collecting');
    expect(s.variant).toEqual({ identities: 156, conversions: 30 });
  });
  it('declares a win at ≥95%', () => {
    expect(summarizeResults(real(0.9968), 2, 'treatment').verdict).toBe('win');
    expect(summarizeResults(real(0.95), 2, 'treatment').verdict).toBe('win');
  });
  it('declares a loss at ≤5% and inconclusive in between', () => {
    expect(summarizeResults(real(0.03, -0.2), 2, 'treatment').verdict).toBe('loss');
    expect(summarizeResults(real(0.7), 2, 'treatment').verdict).toBe('inconclusive');
  });
  it('refuses to decide on sample ratio mismatch', () => {
    expect(summarizeResults(real(0.99, 1, 0.0001), 2, 'treatment').verdict).toBe('srm');
  });
  it('ignores other metrics', () => {
    expect(summarizeResults(real(0.99), 999, 'treatment').verdict).toBe('collecting');
  });
});

describe('headline', () => {
  it('never prints a near-certain probability as 100%', () => {
    expect(headline(summarizeResults(real(0.99996, 2.82), 2, 'treatment'), 'signups')).toBe(
      'Version B lifted signups 282%, >99.9% win probability',
    );
  });
  it('renders the plain-English card line without rounding 99.7% to 100%', () => {
    expect(headline(summarizeResults(real(0.9968, 0.18), 2, 'treatment'), 'signups')).toBe(
      'Version B lifted signups 18%, 99.7% win probability',
    );
  });
});
