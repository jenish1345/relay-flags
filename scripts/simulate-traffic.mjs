#!/usr/bin/env node
/**
 * Traffic simulator for the demo app (backup for real visitors).
 *
 * Each simulated visitor: GET /  → reads which variant they were served (data-relay attribute)
 *                         → signs up with probability --cr-control or --cr-treatment.
 * Same visitor = same cookie = same Flagsmith identity, exactly like a browser.
 *
 *   node scripts/simulate-traffic.mjs --users 800                       # B converts better → win card
 *   node scripts/simulate-traffic.mjs --users 400 --cr-treatment 0.05   # B converts worse → auto-revert
 *   node scripts/simulate-traffic.mjs --users 300 --chaos 0.5           # B errors 50% → kill switch
 *
 * Options: --url (http://localhost:4000) --users (500) --concurrency (10)
 *          --cr-control (0.10) --cr-treatment (0.16) --chaos (0) --rate (visitors/sec, 0 = as fast as possible)
 * No dependencies: plain Node 22.
 */
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []),
);
const URL_ = (args.url ?? 'http://localhost:4000').replace(/\/+$/, '');
const USERS = Number(args.users ?? 500);
const CONC = Number(args.concurrency ?? 10);
const CR = { control: Number(args['cr-control'] ?? 0.1), treatment: Number(args['cr-treatment'] ?? 0.16) };
const CHAOS = Number(args.chaos ?? 0);
const RATE = Number(args.rate ?? 0);

const stats = { visitors: 0, control: 0, treatment: 0, signups: { control: 0, treatment: 0 }, errors: { control: 0, treatment: 0 }, failed: 0 };

async function visitor(i) {
  const headers = CHAOS ? { 'x-relay-chaos': String(CHAOS) } : {};
  const page = await fetch(`${URL_}/`, { headers });
  const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0];
  const html = await page.text();
  const seen = /data-relay="([^"]*)"/.exec(html)?.[1] ?? '';
  // On a 500 the error page still carries data-relay, so we know which path failed.
  const variant = seen.includes('=treatment') ? 'treatment' : 'control';
  stats.visitors++;
  stats[variant]++;
  if (page.status >= 500) {
    stats.errors[variant]++;
    return;
  }
  if (Math.random() < CR[variant]) {
    const r = await fetch(`${URL_}/signup`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: `email=sim${i}_${Date.now()}%40example.com`,
      redirect: 'manual',
    });
    if (r.status === 303) stats.signups[variant]++;
  }
}

const started = Date.now();
let next = 0;
async function worker() {
  while (next < USERS) {
    const i = next++;
    try {
      await visitor(i);
    } catch {
      stats.failed++;
    }
    if (RATE > 0) await new Promise((r) => setTimeout(r, (1000 * CONC) / RATE));
    if (stats.visitors % 100 === 0 && stats.visitors) process.stdout.write(`\r${stats.visitors}/${USERS} visitors…`);
  }
}
await Promise.all(Array.from({ length: CONC }, worker));

const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)}%` : 'n/a');
console.log(`\n\nDone in ${((Date.now() - started) / 1000).toFixed(1)}s against ${URL_}`);
console.table({
  'A: control': { visitors: stats.control, signups: stats.signups.control, conversion: pct(stats.signups.control, stats.control), errors: stats.errors.control },
  'B: treatment': { visitors: stats.treatment, signups: stats.signups.treatment, conversion: pct(stats.signups.treatment, stats.treatment), errors: stats.errors.treatment },
});
if (stats.failed) console.log(`${stats.failed} visitors failed to connect`);
console.log('Events reach Flagsmith within ~10s; Relay refreshes results every 5 min (Flagsmith limit).');
