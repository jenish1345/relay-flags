/**
 * Turn Flagsmith's raw results payload into the one decision Relay needs.
 * Pure function: unit-tested without Flagsmith.
 */
import type { ExperimentResults } from './types.js';

export const WIN_THRESHOLD = 0.95; // matches Flagsmith's own "recommend rollout" banner
export const LOSS_THRESHOLD = 0.05; // control is ≥95% likely to be better
export const SRM_ALERT_P = 0.001; // conventional sample-ratio-mismatch cutoff

export type Verdict = 'collecting' | 'inconclusive' | 'win' | 'loss' | 'srm';

export interface Summary {
  verdict: Verdict;
  asOf: string | null;
  winProbability: number | null; // chance the variant beats control on the primary metric
  lift: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  control: { identities: number; conversions: number } | null;
  variant: { identities: number; conversions: number } | null;
  srmPValue: number | null;
}

export function summarizeResults(
  results: ExperimentResults | null,
  primaryMetricId: number,
  variantKey: string,
): Summary {
  const empty: Summary = {
    verdict: 'collecting', asOf: results?.as_of ?? null, winProbability: null, lift: null,
    ciLow: null, ciHigh: null, control: null, variant: null, srmPValue: null,
  };
  const payload = results?.payload;
  if (!payload) return empty;

  const metric = payload.metrics.find((m) => m.metric_id === primaryMetricId);
  if (!metric) return empty;

  const stats = (k: string) => {
    const s = metric.variants[k];
    return s ? { identities: s.n, conversions: s.sum } : null;
  };
  const inf = metric.inference[variantKey] ?? null;
  const base: Summary = {
    ...empty,
    srmPValue: payload.srm_p_value,
    control: stats('control'),
    variant: stats(variantKey),
  };
  // SRM: traffic didn't split as configured → don't trust (or act on) the numbers.
  if (payload.srm_p_value !== null && payload.srm_p_value < SRM_ALERT_P) return { ...base, verdict: 'srm' };
  if (!inf) return base; // Flagsmith withholds inference until 50 identities / 5 conversions per variant

  const withInf = { ...base, winProbability: inf.chance_to_win, lift: inf.lift, ciLow: inf.ci_low, ciHigh: inf.ci_high };
  if (inf.chance_to_win >= WIN_THRESHOLD) return { ...withInf, verdict: 'win' };
  if (inf.chance_to_win <= LOSS_THRESHOLD) return { ...withInf, verdict: 'loss' };
  return { ...withInf, verdict: 'inconclusive' };
}

/** "Version B lifted signups 18%, 97% win probability" */
export function headline(s: Summary, metricLabel: string): string {
  if (s.lift === null || s.winProbability === null) return 'Not enough data yet.';
  const dir = s.lift >= 0 ? 'lifted' : 'lowered';
  // Win probability keeps one decimal so 99.7% never displays as a (misleading) "100%".
  return `Version B ${dir} ${metricLabel} ${pct(Math.abs(s.lift), 0)}, ${probability(s.winProbability)} win probability`;
}

/** Probabilities never print as a (false) certainty: 0.99996 → ">99.9%", 0.00002 → "<0.1%". */
export const probability = (p: number) => (p >= 0.9995 ? '>99.9%' : p <= 0.0005 ? '<0.1%' : pct(p, 1));

export const pct = (x: number, digits = 1) => `${(x * 100).toFixed(digits)}%`;
