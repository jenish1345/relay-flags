/**
 * Request/error counts per (flag, variant), sent to Relay every 5 s for the kill switch.
 * Relay's own infrastructure: agents must not edit this file (see RELAY.md).
 */
const URL_ = process.env.RELAY_TELEMETRY_URL; // e.g. http://backend:3000/telemetry
const TOKEN = process.env.RELAY_TELEMETRY_TOKEN ?? 'dev-telemetry-token';
let counts = new Map();

export function telemetryMiddleware(req, res, next) {
  res.on('finish', () => {
    for (const [flag, variant] of Object.entries(req.relayFlags ?? {})) {
      const key = `${flag}|${variant}`;
      const c = counts.get(key) ?? { flag, variant, requests: 0, errors: 0 };
      c.requests += 1;
      if (res.statusCode >= 500) c.errors += 1;
      counts.set(key, c);
    }
  });
  next();
}

async function flush() {
  if (!URL_ || counts.size === 0) return;
  const batch = [...counts.values()];
  counts = new Map();
  try {
    const r = await fetch(URL_, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ counts: batch }),
    });
    if (!r.ok) console.warn(JSON.stringify({ msg: 'telemetry rejected', status: r.status }));
  } catch (err) {
    console.warn(JSON.stringify({ msg: 'telemetry failed', err: String(err) }));
  }
}

setInterval(flush, 5000).unref();
export { flush };

/**
 * DEMO-ONLY fault injection, so the kill switch can be shown on stage without writing buggy
 * code on purpose: a request carrying `x-relay-chaos: 0.5` that was served the NEW code path
 * fails with probability 0.5. Control requests are never affected.
 */
export function injectChaos(req) {
  const rate = Number(req.get('x-relay-chaos') ?? 0);
  const onNewPath = Object.values(req.relayFlags ?? {}).includes('treatment');
  if (onNewPath && rate > 0 && Math.random() < rate) throw new Error('chaos: injected failure on new code path');
}
