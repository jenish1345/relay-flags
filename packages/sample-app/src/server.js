/**
 * Acme Notes: the demo target app for Relay Flags.
 *
 * GET  /         signup page (agents experiment on src/views/)
 * POST /signup   conversion → Flagsmith event "signup"
 * GET  /welcome  thank-you page
 * GET  /healthz  liveness + build sha (used by the demo runner after a deploy)
 *
 * Every visitor gets a random `rid` cookie: that is the Flagsmith identity, so a
 * visitor keeps seeing the same variant.
 */
import { randomUUID } from 'node:crypto';
import express from 'express';
import { flagsmith, track } from './flags.js';
import { telemetryMiddleware, injectChaos, flush } from './telemetry.js';
import { signupPage } from './views/signup.js';
import { layout } from './views/layout.js';

const app = express();
app.use(express.urlencoded({ extended: false }));

// Identity: reuse the rid cookie or mint one.
app.use((req, res, next) => {
  const m = /(?:^|;\s*)rid=([\w-]+)/.exec(req.headers.cookie ?? '');
  req.identity = m?.[1] ?? `v_${randomUUID()}`;
  if (!m) res.setHeader('Set-Cookie', `rid=${req.identity}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`);
  next();
});
app.use(telemetryMiddleware);

app.get('/healthz', (_req, res) => res.json({ ok: true, sha: process.env.GIT_SHA ?? 'local' }));

app.get('/', async (req, res, next) => {
  try {
    const body = await signupPage(req);
    injectChaos(req);
    res.send(layout(req, body));
  } catch (err) {
    next(err);
  }
});

const signups = new Set();
app.post('/signup', async (req, res, next) => {
  try {
    const email = String(req.body.email ?? '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return void res.status(400).send(layout(req, '<p>Please enter a valid email.</p><a href="/">Back</a>'));
    signups.add(email);
    track(req, 'signup');
    res.redirect(303, '/welcome');
  } catch (err) {
    next(err);
  }
});

app.get('/welcome', (req, res) => res.send(layout(req, '<h1>Welcome aboard 🎉</h1><p>Check your inbox to get started.</p>')));

// Errors: 500 page + "signup_error" guardrail event (the kill switch reads telemetry).
app.use((err, req, res, _next) => {
  console.error(JSON.stringify({ msg: 'request failed', path: req.path, err: String(err) }));
  track(req, 'signup_error');
  res.status(500).send(layout(req, '<h1>Something went wrong</h1><p>Please try again.</p>'));
});

const port = Number(process.env.PORT ?? 4000);
const server = app.listen(port, () => console.log(JSON.stringify({ msg: 'acme notes listening', port, sha: process.env.GIT_SHA ?? 'local' })));

const shutdown = async () => {
  server.close();
  await flush();
  await flagsmith.close().catch(() => {});
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
