# relay-flags-demo: Acme Notes signup page

The target app for **[Relay Flags](https://github.com/jenish1345/relay-flags)**, where AI coding agents
turn issues into PRs, every change ships behind a **Flagsmith** flag, and the agent's trust score decides
how many users see it.

**This repo's pull requests and issue comments are written by Relay's agents.** Each agent PR shows:
the plan, the flag it created, the reviewer's verdict, the experiment split chosen from the agent's trust
score, the live result card, and the maintainer's `/relay approve` or `/relay reject`.

## How to try it

1. Open an issue describing a change to the signup page, e.g. *"The button says 'Sign up'. Try 'Start your free trial'."*
2. Comment `/relay ship`.
3. Review and merge the PR Relay opens. The flag is **off**, so merging is safe.
4. Relay redeploys the app and starts a Flagsmith A/B experiment.
5. At ≥95% win probability Relay posts a result card. A maintainer comments `/relay approve` or `/relay reject`.

## The app

- `src/server.js`: Express server. `GET /` signup page, `POST /signup` conversion, `GET /healthz`.
- `src/flags.js`: `isTreatment(req, flag)`, the only way the app reads Relay flags (Flagsmith `getExperimentFlag`, fails closed to the old code).
- `src/views/`: **the only place agents may edit** (see [RELAY.md](RELAY.md) and `.relay.json`).
- `src/telemetry.js`: request/error counts per flag variant, for Relay's kill switch.

Run locally: `npm install && FLAGSMITH_ENVIRONMENT_KEY=<key> FLAGSMITH_API_URL=http://localhost:8000 npm start`, then open http://localhost:4000.
Normally it runs inside Relay's `docker compose` stack as the `demo-app` service.

MIT licensed.
