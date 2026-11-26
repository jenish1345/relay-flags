/**
 * GET /healthz: proves every dependency of step 1 is reachable:
 * our Postgres (+ migrations), and Flagsmith with a working Admin API key.
 */
import type { Request, Response } from 'express';
import type pg from 'pg';
import type { Config } from '../config.js';

async function checkDb(pool: pg.Pool) {
  const { rows } = await pool.query<{ n: string }>('SELECT count(*)::text AS n FROM schema_migrations');
  return { ok: true, migrations: Number(rows[0]?.n ?? 0) };
}

async function checkFlagsmith(cfg: Config['flagsmith']) {
  // An authenticated read of our project proves URL + key + project id are right.
  const res = await fetch(`${cfg.apiUrl}/api/v1/projects/${cfg.projectId}/`, {
    headers: { Authorization: `Api-Key ${cfg.adminApiKey}` },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return { ok: false, status: res.status };
  const project = (await res.json()) as { name: string };
  return { ok: true, project: project.name, environmentKey: cfg.environmentKey };
}

const settle = async <T>(p: Promise<T>) => {
  try {
    return await p;
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
};

export function healthHandler(pool: pg.Pool, cfg: Config) {
  return async (_req: Request, res: Response) => {
    const [db, flagsmith] = await Promise.all([settle(checkDb(pool)), settle(checkFlagsmith(cfg.flagsmith))]);
    const ok = db.ok && flagsmith.ok;
    res.status(ok ? 200 : 503).json({ ok, db, flagsmith });
  };
}
