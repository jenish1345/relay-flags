/**
 * Minimal migration runner: applies src/db/migrations/*.sql in filename order,
 * each in its own transaction, and records applied files in schema_migrations.
 * No ORM on purpose: the SQL is the documentation of the schema.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type pg from 'pg';
import { getPool, closePool } from './pool.js';
import { componentLogger } from '../logger.js';

const log = componentLogger('db');
const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function migrate(pool: pg.Pool): Promise<string[]> {
  await pool.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  const { rows } = await pool.query<{ name: string }>('SELECT name FROM schema_migrations');
  const done = new Set(rows.map((r) => r.name));

  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
      await client.query('COMMIT');
      log.info({ migration: file }, 'migration applied');
      applied.push(file);
    } catch (err) {
      await client.query('ROLLBACK');
      log.error({ migration: file, err }, 'migration failed');
      throw err;
    } finally {
      client.release();
    }
  }
  return applied;
}

// `npm run migrate` entrypoint
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  migrate(getPool())
    .then((a) => log.info({ applied: a.length }, 'migrations complete'))
    .finally(closePool);
}
