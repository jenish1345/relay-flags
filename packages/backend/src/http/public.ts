/**
 * GET /api/public/summary: read-only data for the frontend's "Live from this Relay" section.
 * Exposes only what the agent PRs already show publicly (repo, PR, flag, split, win probability,
 * trust). No secrets, no issue text, no logins.
 */
import type { Request, Response } from 'express';
import type pg from 'pg';
import { weightForTrust, type RolloutTier } from '../trust/score.js';

export interface PublicSummary {
  agents: { agent: string; taskType: string; score: number; weight: number; tier: string; wins: number; losses: number; rejections: number; kills: number }[];
  runs: { repo: string; issue: number; pr: number | null; flag: string | null; status: string; weight: number | null; winProbability: number | null; updatedAt: string }[];
}

export async function publicSummary(db: pg.Pool): Promise<PublicSummary> {
  const [tiersQ, agentsQ, runsQ] = await Promise.all([
    db.query<{ min_trust: string; variant_weight: string; label: string }>('SELECT min_trust, variant_weight, label FROM rollout_tiers'),
    db.query<{ name: string; task_type: string; score: string; wins: number; losses: number; rejections: number; kills: number }>(
      `SELECT a.name, t.task_type, t.score, t.wins, t.losses, t.rejections, t.kills
       FROM trust_scores t JOIN agents a ON a.id = t.agent_id ORDER BY t.updated_at DESC LIMIT 12`),
    db.query<{ repo: string; issue_number: number; pr_number: number | null; flag_name: string | null; status: string; variant_weight: string | null; last_win_probability: string | null; updated_at: Date }>(
      `SELECT r.repo, r.issue_number, r.pr_number, r.flag_name, r.status, e.variant_weight, e.last_win_probability, r.updated_at
       FROM runs r LEFT JOIN experiments e ON e.run_id = r.id ORDER BY r.created_at DESC LIMIT 8`),
  ]);
  const tiers: RolloutTier[] = tiersQ.rows.map((r) => ({ minTrust: Number(r.min_trust), variantWeight: Number(r.variant_weight), label: r.label }));
  return {
    agents: agentsQ.rows.map((a) => {
      const score = Number(a.score);
      const tier = tiers.length ? weightForTrust(score, tiers) : { variantWeight: 0, label: 'n/a' };
      return { agent: a.name, taskType: a.task_type, score, weight: tier.variantWeight, tier: tier.label, wins: a.wins, losses: a.losses, rejections: a.rejections, kills: a.kills };
    }),
    runs: runsQ.rows.map((r) => ({
      repo: r.repo, issue: r.issue_number, pr: r.pr_number, flag: r.flag_name, status: r.status,
      weight: r.variant_weight === null ? null : Number(r.variant_weight),
      winProbability: r.last_win_probability === null ? null : Number(r.last_win_probability),
      updatedAt: new Date(r.updated_at).toISOString(),
    })),
  };
}

export function publicSummaryHandler(db: pg.Pool) {
  return async (_req: Request, res: Response) => {
    try {
      res.set('Cache-Control', 'no-store').json(await publicSummary(db));
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  };
}
