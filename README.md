# Relay Flags: agents earn their rollout

> Built for **Toggle Wars** (WeMakeDevs × Flagsmith), Track 02: AI Agents and Feature Flags.

A GitHub App where AI coding agents turn an issue into a PR. Every change ships behind a
**Flagsmith** flag and runs as a **Flagsmith experiment**. The share of users who see the new
code is set by the agent's **trust score**, and a human maintainer approves before anything reaches 100%.

**Agent PR history (evidence):** [jenish1345/relay-flags-demo](https://github.com/jenish1345/relay-flags-demo)

## Status

| Step | What | State |
|---|---|---|
| 1 | `docker compose up`: self-hosted Flagsmith (experiments on) + Relay backend + Postgres | ✅ |
| 2 | Flagsmith client: flags, variants, metrics, experiments, results, win probability | ✅ verified against a live Flagsmith |
| 3 | GitHub App: `/relay ship` on an issue starts a run (smee or direct webhook) | ✅ |
| 4 | Planner → Coder → Reviewer (Claude), flag created **off**, PR opened | ✅ |
| 5–9 | Trust-sized experiment on merge, kill switch, human approval, clean-up PR, trust updates | ⏳ next (trust maths + rollout tiers already in place) |
| 10 | Sample signup app + traffic simulator | ⏳ |

## The problem

Coding agents can now open PRs faster than humans can judge them. "Merged" doesn't mean "safe in
production", and every agent change today gets the same blast radius. Relay treats agent changes
like a careful release engineer would:

- **Every change is behind a flag**, so merging is safe (the old code path stays the default).
- **Exposure is earned**: an untrusted agent's change reaches 5% of users, a proven agent's reaches 50%.
- **Evidence beats opinion**: a real A/B experiment decides, using Flagsmith's Bayesian engine.
- **A human holds the last switch**: nothing goes to 100% without a maintainer's `/relay approve`.

## Architecture (steps 1–4)

```
 GitHub issue ──"/relay ship"──► GitHub App webhook (signature-verified)
                                        │
                                        ▼
                           ┌──────── Relay backend ────────┐
                           │ snapshot repo                  │
                           │ Planner  (Claude) → plan + flag name
                           │ Coder    (Claude) → full files, flag-gated
                           │ checks   (code)   → scope, flag call, no deps   ◄─┐ feedback
                           │ Reviewer (Claude) → approve / issues ───────────────┘ (≤3 tries)
                           │ Flagsmith: create flag (OFF) + "treatment" variant
                           │ GitHub: branch + commit + PR (+ summary)
                           └──────────────┬─────────────────┘
                                          │ structured logs + run_steps rows
                                     Postgres (relay-db)
```

| Service | What it is | Port |
|---|---|---|
| `flagsmith` | Self-hosted Flagsmith API + dashboard, experimentation enabled | 8000 |
| `flagsmith-task-processor` | Flagsmith background worker (computes experiment results) | n/a |
| `flagsmith-db` | Flagsmith's Postgres (also stores experiment events) | n/a |
| `flagsmith-bootstrap` | One-shot: creates admin, org, project, env and an Admin API key | n/a |
| `relay-db` | Relay's Postgres: runs, steps, trust scores, audit log | 5433 |
| `backend` | Relay backend (Node 22 + TypeScript) | 3000 |

## Quick start

Requirements: Docker with Compose v2.24+.

```bash
cp .env.example .env        # set FLAGSMITH_ADMIN_PASSWORD; GitHub/Anthropic keys for step 3–4
docker compose up --build
```

- `curl localhost:3000/healthz` returns `{"ok":true,"db":{"ok":true,"migrations":2},"flagsmith":{"ok":true,...}}`
- Flagsmith dashboard: http://localhost:8000. Log in with `FLAGSMITH_ADMIN_EMAIL` / `FLAGSMITH_ADMIN_PASSWORD`.

### Create the GitHub App (step 3)

1. GitHub → Settings → Developer settings → **GitHub Apps → New GitHub App**.
2. **Webhook URL**:
   - *Local dev:* open https://smee.io → "Start a new channel", use that URL here **and** put it in `.env` as `WEBHOOK_PROXY_URL`.
   - *Hosted:* `https://<your-host>/api/github/webhooks` (leave `WEBHOOK_PROXY_URL` empty).
3. **Webhook secret**: any random string, which you also set as `GITHUB_WEBHOOK_SECRET`.
4. **Repository permissions**: Contents *Read & write*, Issues *Read & write*, Pull requests *Read & write*, Metadata *Read*.
5. **Subscribe to events**: *Issue comment*, *Pull request*.
6. Create it, note the **App ID** (`GITHUB_APP_ID`), generate a **private key** and either paste it into
   `GITHUB_PRIVATE_KEY` (newlines as `\n`) or mount it and set `GITHUB_PRIVATE_KEY_PATH`.
7. **Install** the app on the target repo (e.g. `relay-flags-demo`).
8. Set `ANTHROPIC_API_KEY` and restart: `docker compose up -d --build backend`.

### Try it (step 4)

Open an issue in the target repo, e.g. *"Signup button copy is vague: try 'Start your free trial'"*, and comment:

```
/relay ship
```

You should see: 👀 reaction → "Relay picked this up" comment → a PR titled by the Coder with a
Relay summary table (flag, task type, files, hypothesis, reviewer verdict) → a new **disabled**
multivariate flag `relay_…` with a `treatment` variant in the Flagsmith dashboard.

Follow along in the logs: `docker compose logs -f backend | jq -c 'select(.runId) | {step, msg, ms, tokens}'`

**Target repo conventions:** add a `RELAY.md` describing how to check a flag (e.g.
`await isTreatment(req, 'relay_x')`) and optionally `.relay.json`:
`{"allowedPaths": ["src/"], "flagHelper": "isTreatment"}`. The Reviewer enforces both.

## How Flagsmith is used

All calls go through `packages/backend/src/flagsmith/client.ts` with `Authorization: Api-Key <org key>`,
and each one is logged as `{component:"flagsmith", op, method, path, status, ms}`.

| When | Call | Endpoint |
|---|---|---|
| First boot | Bootstrap admin/org/project/env + Admin API key | `flagsmith shell` (Django), `flagsmith/bootstrap.py` |
| Backend start | Ensure experiment warehouse (self-hosted "Flagsmith database") | `GET/POST /api/v1/environments/{env}/warehouse-connections/` |
| Backend start | Ensure metrics `relay_signup` (↑) and `relay_signup_error` (↓) | `GET/POST …/experiment-metrics/` |
| PR opens | Create flag, **off**, value `control` | `POST /api/v1/projects/{p}/features/` |
| PR opens | Add keyed `treatment` variant | `POST …/features/{id}/mv-options/` |
| Merge *(step 5)* | Create experiment: 100% enrolled, variant weight from trust | `POST …/experiments/` |
| Merge *(step 5)* | Start experiment | `POST …/experiments/{id}/start/` |
| Polling *(step 7)* | Refresh + read results (`chance_to_win`, lift, CI, SRM) | `POST …/results/refresh/`, `GET …/results/` |
| Kill *(step 6)* | End with flag disabled | `POST …/experiments/{id}/complete/ {"rollout_decision":"disable"}` |
| Approve *(step 7)* | Winner to 100% | `POST …/complete/ {"rollout_decision":"variant","rollout_variant":id}` |
| Reject / loss | Back to control | `POST …/complete/ {"rollout_decision":"control"}` |
| Clean-up merged *(step 8)* | Delete flag | `DELETE /api/v1/projects/{p}/features/{id}/` |

Notes from building against a real instance (Flagsmith 2.295):
- On self-hosted Flagsmith the warehouse must be `warehouse_type:"postgres"` with `config:{"source":"flagsmith_database"}`,
  or the SDK events endpoint returns 404.
- A running experiment **locks** its flag, so the kill switch ends the experiment with `disable` rather than toggling the flag.
- Uneven splits (e.g. 5/95) work, and Flagsmith's SRM check uses the configured weights.

Run the full Flagsmith lifecycle against your instance (no GitHub or Claude needed):
```bash
docker compose exec backend node dist/scripts/smoke-flagsmith.js
```
It creates a flag and an experiment, sends real SDK traffic with conversions, and prints Flagsmith's
computed win probability. Example output:
`Version B lifted signups 155%, 99.7% win probability`.

## Where the agent stops for a human

- **Merging the PR** is a human action. The flag stays off until then.
- **Going to 100%** requires `/relay approve` from a repo `admin`/`maintain` user *(step 7)*.
- If the Reviewer rejects the change 3 times, **no PR is opened** and the issue gets the reasons.

## Development

```bash
npm install
npm test                 # vitest: Flagsmith client, results, trust/rollout mapping, checks, ship pipeline
npm run typecheck
```

## Repository layout

```
docker-compose.yml               full stack, one command
flagsmith/bootstrap.py           first-run Flagsmith setup (idempotent)
packages/backend/src/
  config.ts                      env + bootstrap-file config (zod)
  logger.ts                      structured JSON logs (pino)
  db/migrations/*.sql            schema incl. rollout_tiers config table
  flagsmith/                     Admin API client + results → verdict
  github/                        App + webhook handlers, command parsing, repo helpers
  agents/                        Claude wrapper, prompts, Planner/Coder/Reviewer, deterministic checks
  pipeline/                      /relay ship orchestration, step logging, PR comments
  trust/                         trust score maths + persistence with audit log
  deploy/                        demo-app redeploy client (step 5)
packages/backend/src/scripts/smoke-flagsmith.ts   live Flagsmith lifecycle check
packages/backend/test/           unit + pipeline tests
```

## License
MIT
