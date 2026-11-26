/**
 * POST /telemetry: the sample app reports request/error counts per (flag, variant)
 * every few seconds. Stored in per-minute buckets; the kill switch reads them.
 *
 *   Authorization: Bearer <TELEMETRY_TOKEN>
 *   { "counts": [ { "flag": "relay_x", "variant": "treatment", "requests": 12, "errors": 3 } ] }
 */
import type { Request, Response } from 'express';
import type pg from 'pg';
import { z } from 'zod';

const Body = z.object({
  counts: z.array(z.object({
    flag: z.string().regex(/^relay_[a-z0-9_]+$/),
    variant: z.string().min(1).max(40),
    requests: z.number().int().min(0).max(1_000_000),
    errors: z.number().int().min(0).max(1_000_000),
  })).max(200),
});

export function telemetryHandler(db: pg.Pool, token: string) {
  return async (req: Request, res: Response) => {
    if (req.get('authorization') !== `Bearer ${token}`) return void res.status(401).json({ error: 'bad token' });
    const parsed = Body.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: parsed.error.issues });
    for (const c of parsed.data.counts) {
      await db.query(
        `INSERT INTO error_counters (flag_name, variant, window_start, requests, errors)
         VALUES ($1,$2,date_trunc('minute', now()),$3,$4)
         ON CONFLICT (flag_name, variant, window_start)
         DO UPDATE SET requests=error_counters.requests+EXCLUDED.requests, errors=error_counters.errors+EXCLUDED.errors`,
        [c.flag, c.variant, c.requests, c.errors],
      );
    }
    res.json({ ok: true, stored: parsed.data.counts.length });
  };
}
