/**
 * Trust persistence: per-(agent, task type) scores in Postgres. Every change is
 * written to trust_audit_log in the same transaction, so the score and its
 * history can never disagree.
 */
import type pg from 'pg';
import { updateScore, weightForTrust, type RolloutTier, type TrustEvent } from './score.js';
import { componentLogger } from '../logger.js';

const log = componentLogger('trust');
const COUNTER: Record<TrustEvent, string> = { win: 'wins', loss: 'losses', reject: 'rejections', kill: 'kills' };

export class TrustService {
  constructor(private readonly db: pg.Pool, private readonly initialScore: number) {}

  async ensureAgent(name: string, model: string): Promise<number> {
    const { rows } = await this.db.query<{ id: number }>(
      `INSERT INTO agents (name, model) VALUES ($1,$2)
       ON CONFLICT (name) DO UPDATE SET model=EXCLUDED.model RETURNING id`,
      [name, model],
    );
    return rows[0]!.id;
  }

  async getScore(agentId: number, taskType: string): Promise<number> {
    const { rows } = await this.db.query<{ score: string }>(
      `INSERT INTO trust_scores (agent_id, task_type, score) VALUES ($1,$2,$3)
       ON CONFLICT (agent_id, task_type) DO UPDATE SET agent_id=EXCLUDED.agent_id RETURNING score`,
      [agentId, taskType, this.initialScore],
    );
    return Number(rows[0]!.score);
  }

  async tiers(): Promise<RolloutTier[]> {
    const { rows } = await this.db.query<{ min_trust: string; variant_weight: string; label: string }>(
      'SELECT min_trust, variant_weight, label FROM rollout_tiers ORDER BY min_trust',
    );
    return rows.map((r) => ({ minTrust: Number(r.min_trust), variantWeight: Number(r.variant_weight), label: r.label }));
  }

  /** Current score → traffic % for the next experiment. */
  async rolloutFor(agentId: number, taskType: string) {
    const score = await this.getScore(agentId, taskType);
    const tier = weightForTrust(score, await this.tiers());
    return { score, tier };
  }

  /** Apply an outcome, atomically with its audit-log row. */
  async record(args: { agentId: number; taskType: string; event: TrustEvent; runId: string; actor: string; detail?: unknown }) {
    const c = await this.db.connect();
    try {
      await c.query('BEGIN');
      await this.getScoreTx(c, args.agentId, args.taskType);
      const { rows } = await c.query<{ score: string }>(
        'SELECT score FROM trust_scores WHERE agent_id=$1 AND task_type=$2 FOR UPDATE',
        [args.agentId, args.taskType],
      );
      const oldScore = Number(rows[0]!.score);
      const newScore = updateScore(oldScore, args.event);
      await c.query(
        `UPDATE trust_scores SET score=$3, ${COUNTER[args.event]}=${COUNTER[args.event]}+1, updated_at=now()
         WHERE agent_id=$1 AND task_type=$2`,
        [args.agentId, args.taskType, newScore],
      );
      await c.query(
        `INSERT INTO trust_audit_log (agent_id, task_type, run_id, old_score, new_score, reason, actor, detail)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [args.agentId, args.taskType, args.runId, oldScore, newScore, args.event, args.actor, args.detail ? JSON.stringify(args.detail) : null],
      );
      await c.query('COMMIT');
      log.info({ agentId: args.agentId, taskType: args.taskType, event: args.event, oldScore, newScore, runId: args.runId, actor: args.actor }, 'trust updated');
      return { oldScore, newScore };
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    } finally {
      c.release();
    }
  }

  private async getScoreTx(c: pg.PoolClient, agentId: number, taskType: string) {
    await c.query(
      `INSERT INTO trust_scores (agent_id, task_type, score) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [agentId, taskType, this.initialScore],
    );
  }
}
