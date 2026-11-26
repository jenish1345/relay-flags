/** Data access for runs, steps, experiments, approvals and deployments. Plain SQL. */
import type pg from 'pg';

export type RunStatus =
  | 'queued' | 'planning' | 'coding' | 'reviewing' | 'pr_open' | 'deploying' | 'experiment_running'
  | 'awaiting_approval' | 'rolled_out' | 'cleanup_pr_open' | 'done' | 'killed' | 'rejected' | 'lost' | 'failed';

export interface Run {
  id: string;
  repo: string;
  installation_id: string; // BIGINT comes back as string from pg
  issue_number: number;
  issue_title: string | null;
  requested_by: string;
  agent_id: number | null;
  task_type: string | null;
  status: RunStatus;
  flag_name: string | null;
  plan: unknown;
  branch: string | null;
  base_branch: string | null;
  pr_number: number | null;
  merge_sha: string | null;
  cleanup_pr_number: number | null;
  files_changed: string[] | null;
  error: string | null;
}

export interface ExperimentRow {
  run_id: string;
  fs_feature_id: number;
  fs_variant_option_id: number;
  fs_primary_metric_id: number | null;
  fs_guardrail_metric_id: number | null;
  fs_experiment_id: number | null;
  trust_at_start: string | null;
  variant_weight: string | null;
  variant_key: string;
  status: 'flag_created' | 'created' | 'running' | 'killed' | 'completed';
  last_win_probability: string | null;
  last_refresh_at: Date | null;
  card_posted_at: Date | null;
}

export const runsRepo = (db: pg.Pool) => ({
  async create(r: { repo: string; installationId: number; issueNumber: number; issueTitle: string; requestedBy: string }) {
    const { rows } = await db.query<Run>(
      `INSERT INTO runs (repo, installation_id, issue_number, issue_title, requested_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [r.repo, r.installationId, r.issueNumber, r.issueTitle, r.requestedBy],
    );
    return rows[0]!;
  },
  async get(id: string) {
    const { rows } = await db.query<Run>('SELECT * FROM runs WHERE id=$1', [id]);
    return rows[0];
  },
  async byPr(repo: string, pr: number) {
    const { rows } = await db.query<Run>('SELECT * FROM runs WHERE repo=$1 AND pr_number=$2', [repo, pr]);
    return rows[0];
  },
  async byCleanupPr(repo: string, pr: number) {
    const { rows } = await db.query<Run>('SELECT * FROM runs WHERE repo=$1 AND cleanup_pr_number=$2', [repo, pr]);
    return rows[0];
  },
  async activeForIssue(repo: string, issue: number) {
    const { rows } = await db.query<Run>(
      `SELECT * FROM runs WHERE repo=$1 AND issue_number=$2
       AND status NOT IN ('done','killed','rejected','lost','failed') ORDER BY created_at DESC LIMIT 1`,
      [repo, issue],
    );
    return rows[0];
  },
  async update(id: string, patch: Partial<Omit<Run, 'id'>>) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    const sets = keys.map((k, i) => `${k}=$${i + 2}`).join(', ');
    const values = keys.map((k) => {
      const v = (patch as Record<string, unknown>)[k];
      return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
    });
    await db.query(`UPDATE runs SET ${sets}, updated_at=now() WHERE id=$1`, [id, ...values]);
  },
});

export const stepsRepo = (db: pg.Pool) => ({
  async start(runId: string, step: string, input?: unknown) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO run_steps (run_id, step, status, input) VALUES ($1,$2,'started',$3) RETURNING id`,
      [runId, step, input === undefined ? null : JSON.stringify(input)],
    );
    return rows[0]!.id;
  },
  async finish(id: string, status: 'succeeded' | 'failed', output?: unknown, tokens?: { in: number; out: number }) {
    await db.query(
      `UPDATE run_steps SET status=$2, output=$3, tokens_in=$4, tokens_out=$5, finished_at=now() WHERE id=$1`,
      [id, status, output === undefined ? null : JSON.stringify(output), tokens?.in ?? null, tokens?.out ?? null],
    );
  },
});

export const experimentsRepo = (db: pg.Pool) => ({
  async insertFlag(runId: string, featureId: number, variantOptionId: number, variantKey: string) {
    await db.query(
      `INSERT INTO experiments (run_id, fs_feature_id, fs_variant_option_id, variant_key) VALUES ($1,$2,$3,$4)`,
      [runId, featureId, variantOptionId, variantKey],
    );
  },
  async get(runId: string) {
    const { rows } = await db.query<ExperimentRow>('SELECT * FROM experiments WHERE run_id=$1', [runId]);
    return rows[0];
  },
  async update(runId: string, patch: Record<string, unknown>) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    const sets = keys.map((k, i) => `${k}=$${i + 2}`).join(', ');
    const values = keys.map((k) => {
      const v = patch[k];
      return v !== null && typeof v === 'object' && !(v instanceof Date) ? JSON.stringify(v) : v;
    });
    await db.query(`UPDATE experiments SET ${sets} WHERE run_id=$1`, [runId, ...values]);
  },
  /** Experiments currently serving traffic, joined with their run. */
  async live() {
    const { rows } = await db.query<ExperimentRow & { run: Run }>(
      `SELECT e.*, row_to_json(r.*) AS run FROM experiments e JOIN runs r ON r.id=e.run_id
       WHERE e.status='running' AND r.status IN ('experiment_running','awaiting_approval')`,
    );
    return rows;
  },
});

export const approvalsRepo = (db: pg.Pool) => ({
  async record(a: { runId: string; decision: 'approve' | 'reject'; login: string; permission: string; commentId: number }) {
    await db.query(
      `INSERT INTO approvals (run_id, decision, github_login, permission, comment_id) VALUES ($1,$2,$3,$4,$5)`,
      [a.runId, a.decision, a.login, a.permission, a.commentId],
    );
  },
});

export const deploymentsRepo = (db: pg.Pool) => ({
  async start(runId: string | null, repo: string, sha: string) {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO deployments (run_id, repo, sha, status) VALUES ($1,$2,$3,'started') RETURNING id`,
      [runId, repo, sha],
    );
    return rows[0]!.id;
  },
  async finish(id: string, status: 'succeeded' | 'failed', detail?: string) {
    await db.query(`UPDATE deployments SET status=$2, detail=$3, finished_at=now() WHERE id=$1`, [id, status, detail ?? null]);
  },
});
