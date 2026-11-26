/**
 * Trust score maths. Pure functions, unit-tested.
 *
 * score ∈ [0,1]. Updates move the score a fraction of the way toward 1 (good
 * outcome) or toward 0 (bad outcome), so scores never leave [0,1] and big swings
 * get smaller near the edges:
 *   win     s + 0.15·(1−s)   approved winner
 *   loss    s − 0.10·s       control won (agent's change was worse, auto-reverted)
 *   reject  s − 0.20·s       a maintainer rejected the change
 *   kill    s − 0.30·s       the kill switch fired (errors in production)
 *
 * New agent (0.2) → 5% traffic. It takes 3 clean wins to reach the 20% tier
 * (0.2→0.32→0.422→0.509) and 11 to reach 50%. A single kill knocks a 0.85 agent back to the 20% tier (0.595).
 */
export type TrustEvent = 'win' | 'loss' | 'reject' | 'kill';

export const TRUST_STEP: Record<TrustEvent, number> = { win: 0.15, loss: 0.1, reject: 0.2, kill: 0.3 };

export function updateScore(score: number, event: TrustEvent): number {
  const k = TRUST_STEP[event];
  const next = event === 'win' ? score + k * (1 - score) : score - k * score;
  return round3(Math.min(1, Math.max(0, next)));
}

export interface RolloutTier {
  minTrust: number;
  variantWeight: number;
  label: string;
}

/**
 * Pick the % of traffic for the NEW code path: the tier with the highest
 * minTrust ≤ score. Tiers come from the rollout_tiers config table.
 */
export function weightForTrust(score: number, tiers: RolloutTier[]): RolloutTier {
  const sorted = [...tiers].sort((a, b) => a.minTrust - b.minTrust);
  if (!sorted.length || sorted[0]!.minTrust > 0) throw new Error('rollout_tiers must contain a tier with min_trust 0');
  let pick = sorted[0]!;
  for (const t of sorted) if (score >= t.minTrust) pick = t;
  return pick;
}

const round3 = (x: number) => Math.round(x * 1000) / 1000;
