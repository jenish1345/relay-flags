/**
 * Backtest: replays Relay's real decision code on simulated experiments where the
 * true answer is known. Run: npx tsx src/scripts/backtest.ts > backtest.json
 *
 *  A. Ship/revert accuracy  - WIN_THRESHOLD / LOSS_THRESHOLD from flagsmith/results.ts,
 *     checked every 5 minutes as traffic arrives (like the results poller).
 *     Win probability = Beta-Binomial Monte Carlo (the Bayesian method Flagsmith reports).
 *  B. Kill switch           - decideKill() from workers/killSwitch.ts, every 10 s.
 *  C. Trust ladder          - updateScore() + weightForTrust() from trust/score.ts with the
 *     default rollout tiers, for three agent personas, vs a fixed 50% rollout.
 * Everything is seeded, so the numbers are reproducible.
 */
import { WIN_THRESHOLD, LOSS_THRESHOLD } from '../flagsmith/results.js';
import { decideKill } from '../workers/killSwitch.js';
import { updateScore, weightForTrust, type RolloutTier } from '../trust/score.js';

// ── seeded RNG ───────────────────────────────────────────────────────────────
let seed = 20261129;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const uni = (a: number, b: number) => a + (b - a) * rnd();
const gauss = () => Math.sqrt(-2 * Math.log(rnd() || 1e-12)) * Math.cos(2 * Math.PI * rnd());
function gamma(k: number): number { // Marsaglia-Tsang, k >= 1
  const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
  for (;;) { let x, v; do { x = gauss(); v = 1 + c * x; } while (v <= 0); v = v ** 3;
    const u = rnd(); if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v; }
}
const beta = (a: number, b: number) => { const x = gamma(a); return x / (x + gamma(b)); };
const binom = (n: number, p: number) => { // normal approx for big n, exact for small
  if (n * p > 30 && n * (1 - p) > 30) return Math.max(0, Math.round(n * p + Math.sqrt(n * p * (1 - p)) * gauss()));
  let s = 0; for (let i = 0; i < n; i++) if (rnd() < p) s++; return s; };

function chanceToWin(cA: number, nA: number, cB: number, nB: number, draws = 3000) {
  let w = 0; for (let i = 0; i < draws; i++) if (beta(1 + cB, 1 + nB - cB) > beta(1 + cA, 1 + nA - cA)) w++;
  return w / draws;
}

const TIERS: RolloutTier[] = [
  { minTrust: 0, variantWeight: 5, label: 'new' }, { minTrust: 0.3, variantWeight: 10, label: 'probation' },
  { minTrust: 0.5, variantWeight: 20, label: 'established' }, { minTrust: 0.7, variantWeight: 35, label: 'trusted' },
  { minTrust: 0.85, variantWeight: 50, label: 'highly trusted' },
];
const KILL = { errorRate: 0.05, minRequests: 20, margin: 0.02 };

/** One experiment, polled every 5 min. Returns Relay's verdict and the visitors B saw. */
function runExperiment(p0: number, lift: number, weight: number, perPoll = 300, maxPolls = 16) {
  const pB = Math.min(0.95, p0 * (1 + lift));
  let nA = 0, cA = 0, nB = 0, cB = 0;
  for (let poll = 1; poll <= maxPolls; poll++) {
    const b = binom(perPoll, weight / 100); const a = perPoll - b;
    nA += a; cA += binom(a, p0); nB += b; cB += binom(b, pB);
    if (nA < 50 || nB < 50 || cA < 5 || cB < 5) continue; // Flagsmith withholds inference
    const p = chanceToWin(cA, nA, cB, nB);
    if (p >= WIN_THRESHOLD) return { verdict: 'win' as const, nB, p, polls: poll };
    if (p <= LOSS_THRESHOLD) return { verdict: 'loss' as const, nB, p, polls: poll };
  }
  return { verdict: 'inconclusive' as const, nB, p: null, polls: maxPolls };
}

// ── A. ship / revert accuracy ────────────────────────────────────────────────
function partA(N = 3000) {
  const r = { total: N, better: 0, worse: 0, neutral: 0, shippedBetter: 0, revertedWorse: 0,
    falseShip: 0, falseShipWorse: 0, falseRevert: 0, inconclusive: 0, decided: 0, correctDecided: 0, pollsToDecide: [] as number[] };
  for (let i = 0; i < N; i++) {
    const kind = rnd(); const p0 = uni(0.05, 0.15);
    const lift = kind < 0.35 ? uni(0.15, 0.8) : kind < 0.7 ? -uni(0.15, 0.6) : 0;
    const truth = lift > 0 ? 'better' : lift < 0 ? 'worse' : 'neutral';
    r[truth]++;
    const e = runExperiment(p0, lift, 20);
    if (e.verdict === 'inconclusive') { r.inconclusive++; continue; }
    r.decided++; r.pollsToDecide.push(e.polls);
    if (e.verdict === 'win') { if (truth === 'better') { r.shippedBetter++; r.correctDecided++; } else { r.falseShip++; if (truth === 'worse') r.falseShipWorse++; } }
    else { if (truth === 'worse') { r.revertedWorse++; r.correctDecided++; } else r.falseRevert++; }
  }
  const med = r.pollsToDecide.sort((a, b) => a - b)[Math.floor(r.pollsToDecide.length / 2)] ?? 0;
  return { ...r, pollsToDecide: undefined, medianMinutesToDecision: med * 5,
    accuracyWhenDecided: r.correctDecided / r.decided,
    falseShipRate: r.falseShip / (r.worse + r.neutral), harmfulShipRate: r.falseShipWorse / r.worse,
    betterShippedRate: r.shippedBetter / r.better, worseRevertedRate: r.revertedWorse / r.worse };
}

// ── B. kill switch ───────────────────────────────────────────────────────────
function partB(N = 2000) {
  const r = { deploys: N, buggy: 0, healthy: 0, caught: 0, falseKills: 0, secondsToKill: [] as number[], badRequestsBeforeKill: [] as number[] };
  for (let i = 0; i < N; i++) {
    const buggy = rnd() < 0.5; const base = uni(0.001, 0.01);
    const errB = buggy ? uni(0.08, 0.6) : base; buggy ? r.buggy++ : r.healthy++;
    const rps = uni(2, 20), weight = [5, 10, 20, 35, 50][Math.floor(rnd() * 5)]! / 100;
    const A = { requests: 0, errors: 0 }, B = { requests: 0, errors: 0 };
    let killedAt: number | null = null;
    for (let t = 10; t <= 600; t += 10) { // 10 minutes of ticks
      const n = Math.round(rps * 10); const b = binom(n, weight);
      A.requests += n - b; A.errors += binom(n - b, base); B.requests += b; B.errors += binom(b, errB);
      if (decideKill(B, A, KILL).kill) { killedAt = t; break; }
    }
    if (killedAt !== null) { if (buggy) { r.caught++; r.secondsToKill.push(killedAt); r.badRequestsBeforeKill.push(B.errors); } else r.falseKills++; }
  }
  const s = r.secondsToKill.sort((a, b) => a - b); const e = r.badRequestsBeforeKill.sort((a, b) => a - b);
  return { deploys: N, buggy: r.buggy, healthy: r.healthy, caught: r.caught, falseKills: r.falseKills,
    detectionRate: r.caught / r.buggy, falseKillRate: r.falseKills / r.healthy,
    medianSecondsToKill: s[Math.floor(s.length / 2)], p95SecondsToKill: s[Math.floor(s.length * 0.95)],
    medianErroredRequestsBeforeKill: e[Math.floor(e.length / 2)] };
}

// ── C. trust ladder with three agent personas ───────────────────────────────
function partC(changes = 40) {
  const personas = [
    { name: 'Strong agent', pBetter: 0.75, pBuggy: 0.03 },
    { name: 'Average agent', pBetter: 0.45, pBuggy: 0.08 },
    { name: 'Weak agent', pBetter: 0.2, pBuggy: 0.2 },
  ];
  return personas.map((ag) => {
    let trust = 0.2; const traj = [trust]; const weights: number[] = [];
    let relayBadExposure = 0, fixedBadExposure = 0, relayGoodExposure = 0, fixedGoodExposure = 0;
    for (let i = 0; i < changes; i++) {
      const w = weightForTrust(trust, TIERS).variantWeight; weights.push(w);
      const buggy = rnd() < ag.pBuggy; const better = !buggy && rnd() < ag.pBetter;
      const lift = buggy ? -0.5 : better ? uni(0.15, 0.6) : -uni(0.1, 0.4);
      const visitors = 300 * 16; // max experiment length
      if (buggy) { // kill switch fires within ~1 minute: only a sliver of traffic is exposed
        relayBadExposure += 600 * (w / 100); fixedBadExposure += 600 * 0.5; trust = updateScore(trust, 'kill');
      } else {
        const e = runExperiment(0.1, lift, w);
        const seenRelay = e.nB, seenFixed = visitors * 0.5 * (e.polls / 16);
        if (lift < 0) { relayBadExposure += seenRelay; fixedBadExposure += seenFixed; } else { relayGoodExposure += seenRelay; fixedGoodExposure += seenFixed; }
        if (e.verdict === 'win') trust = updateScore(trust, better ? 'win' : 'reject'); // human reviews every win
        else if (e.verdict === 'loss') trust = updateScore(trust, 'loss');
      }
      traj.push(trust);
    }
    return { ...ag, finalTrust: trust, finalWeight: weightForTrust(trust, TIERS).variantWeight, trajectory: traj, weights,
      badExposureRelay: Math.round(relayBadExposure), badExposureFixed50: Math.round(fixedBadExposure),
      badExposureReduction: 1 - relayBadExposure / fixedBadExposure };
  });
}

const A = partA(), B = partB(), C = partC();
console.log(JSON.stringify({ generatedAt: new Date().toISOString(), A, B, C }, null, 1));
