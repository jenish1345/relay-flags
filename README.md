# Relay Flags: agents earn their rollout

> Built for **Toggle Wars** (WeMakeDevs × Flagsmith), Track 02: AI Agents and Feature Flags.

A GitHub App where AI coding agents turn an issue into a PR. Every change ships behind a
**Flagsmith** flag and runs as a **Flagsmith experiment**. The share of users who see the new
code is set by the agent's **trust score**. A kill switch turns bad changes off by itself, and a
human maintainer approves before anything reaches 100%.

**Agent PR history (evidence):** [jenish1345/relay-flags-demo](https://github.com/jenish1345/relay-flags-demo)

## The problem

Coding agents can open PRs faster than humans can judge them. "Merged" doesn't mean "safe in
production", and today every agent change gets the same blast radius. Relay treats agent changes
the way a careful release engineer would:

- **Every change is behind a flag**, so merging is safe. The old code path stays the default.
- **Exposure is earned**: an untrusted agent's change reaches 5% of users, a proven agent's reaches 50%.
- **Evidence beats opinion**: a real A/B experiment decides, using Flagsmith's Bayesian engine.
- **Bad changes switch themselves off**: an error spike on the new path disables the flag in seconds.
- **A human holds the last switch**: nothing goes to 100% without a maintainer's `/relay approve`.

## The loop

```
 issue ──/relay ship──► Planner ─► Coder ⇄ Reviewer ─► flag created (OFF) ─► PR opened
                                                                              │ human merges
                                                                              ▼
   trust score ──► weight (5–50%) ──► redeploy demo app at merge sha ─► Flagsmith experiment starts
                                                                              │
             ┌────────────────────────────── every 10 s ─────────────────────┤
             ▼                                                               │ every 60 s
   kill switch: new-path error rate ≥5%                       results: win probability (Flagsmith)
   → experiment ends with flag DISABLED                        ≥95% → result card, WAIT for human
   → trust −30%, PR comment                                    ≤5%  → back to control, trust −10%
                                                                              │
                                        maintainer: /relay approve ◄──────────┤──────► /relay reject
                                        winner → 100%, trust +15%                     control, trust −20%
                                        Coder opens clean-up PR
                                        merge → redeploy → flag deleted from Flagsmith
```

## Architecture

```
                 GitHub (issues, PRs, comments)
                    │ webhooks (smee or direct)        ▲ REST (Octokit)
                    ▼                                   │
 ┌─────────────────────── backend (Node 22 + TS, :3000) ───────────────────────┐
 │ github/    App + webhook handlers, /relay commands, permission checks      │
 │ agents/    LLM: Planner, Coder, Reviewer (forced JSON tool output)         │
 │            + deterministic checks (scope, flag call, no deps)              │
 │ pipeline/  ship → merge → decide → cleanup, every step logged + stored      │
 │ workers/   kill switch (10 s), results poller (60 s)                        │
 │ trust/     score maths + audit log      flagsmith/  Admin API client       │
 │ deploy/    asks the demo runner to deploy a sha, waits until it's live     │
 └───────┬───────────────────────┬───────────────────────────┬────────────────┘
         │ SQL                   │ Admin REST API            │ POST /deploy        ▲ POST /telemetry
         ▼                       ▼                           ▼                     │
   relay-db (Postgres)    flagsmith (:8000) + task       demo-app: runner (:4100) ─► sample app (:4000)
   runs, steps, trust,    processor + flagsmith-db       git clone of relay-flags-demo, Flagsmith SDK:
   audit log, kills       (experiments + events)         exposures + `signup` / `signup_error` events
```

| Service | What it is | Port |
|---|---|---|
| `flagsmith` | Self-hosted Flagsmith API + dashboard, experimentation enabled | 8000 |
| `flagsmith-task-processor` | Flagsmith background worker (computes experiment results) | n/a |
| `flagsmith-db` | Flagsmith's Postgres (also stores experiment events) | n/a |
| `flagsmith-bootstrap` | One-shot: creates admin, org, project, env and an Admin API key | n/a |
| `relay-db` | Relay's Postgres: runs, steps, experiments, trust, audit log (`docker compose exec relay-db psql -U relay relay`) | n/a |
| `backend` | Relay backend | 3000 |
| `demo-app` | Demo runner (4100) serving the sample signup app (4000) | 4000, 4100 |

## Quick start

Requirements: Docker with Compose v2.24+.

```bash
cp .env.example .env        # set FLAGSMITH_ADMIN_PASSWORD, GitHub App + a (free) LLM key (below)
docker compose up --build
```

- **Frontend: http://localhost:3000** (served by the backend, see below)
- `curl localhost:3000/healthz` returns `{"ok":true,"db":{"ok":true,"migrations":2},"flagsmith":{"ok":true,...}}`
- Sample app: http://localhost:4000 · Flagsmith dashboard: http://localhost:8000 (log in with `FLAGSMITH_ADMIN_EMAIL` / `FLAGSMITH_ADMIN_PASSWORD`)
- Demo runner: `curl localhost:4100/version` returns `{"sha":"…","status":"running"}`
- If Docker says **"port is already allocated"**, change `BACKEND_PORT`, `FLAGSMITH_PORT`, `DEMO_APP_PORT` or `DEMO_RUNNER_PORT` in `.env`.

### 1. Create the GitHub App

1. GitHub → Settings → Developer settings → **GitHub Apps → New GitHub App**.
2. **Webhook URL**:
   - *Local dev:* open https://smee.io → "Start a new channel". Use that URL here **and** set it as `WEBHOOK_PROXY_URL` in `.env`.
   - *Hosted:* `https://<your-host>/api/github/webhooks`, and leave `WEBHOOK_PROXY_URL` empty.
3. **Webhook secret**: any random string, also set as `GITHUB_WEBHOOK_SECRET`.
4. **Repository permissions**: Contents *Read & write*, Issues *Read & write*, Pull requests *Read & write*, Metadata *Read*.
5. **Subscribe to events**: *Issue comment*, *Pull request*.
6. Create it. Note the **App ID** (`GITHUB_APP_ID`), then generate a **private key** and paste it into
   `GITHUB_PRIVATE_KEY` (newlines as `\n`) or mount it and set `GITHUB_PRIVATE_KEY_PATH`.
7. **Install** the app on `relay-flags-demo`.
8. Set an LLM key (next section) and `DEMO_REPO_URL=https://github.com/<you>/relay-flags-demo.git`, then `docker compose up -d --build`.

### 2. Pick the agents' model (free is fine)

The agents need any model with tool calling. Relay speaks both the Claude API and the OpenAI-compatible API:

| Option | Cost | Set in `.env` |
|---|---|---|
| **Google Gemini** (default) | Free tier, key from https://aistudio.google.com/apikey | `LLM_API_KEY=<key>` (native API, works with new `AQ.` and old `AIza` keys) |
| Groq | Free plan, key from https://console.groq.com/keys | `LLM_API_KEY`, `LLM_BASE_URL=https://api.groq.com/openai/v1`, `LLM_MODEL=llama-3.3-70b-versatile` |
| Ollama (local) | Free, runs on your machine | `LLM_BASE_URL=http://host.docker.internal:11434/v1`, `LLM_MODEL=qwen2.5-coder:7b` |
| Claude | Paid API | `ANTHROPIC_API_KEY=<key>` |

Why native for Gemini: AI Studio now issues "Auth keys" (`AQ.` prefix) that Google's OpenAI-compatible endpoint rejects with *Invalid Auth key*, while the native `generateContent` API accepts them. Relay switches to the native API automatically for any `generativelanguage.googleapis.com` URL.

Free tiers have per-minute limits. Relay retries 429s with backoff, so a run may just take a bit longer.
Note that Google's free tier may use prompts to improve its products. The demo repo is public code, so that's fine here.

### 3. Run the demo

1. In `relay-flags-demo`, open an issue: *"The button says 'Sign up'. Try 'Start your free trial'."* Comment `/relay ship`.
2. Relay reacts 👀, comments, and a few minutes later opens a PR with a summary table. The flag `relay_…` appears in Flagsmith, **disabled**.
3. **Merge** the PR. Relay redeploys the demo app at the merge commit (`curl localhost:4100/version`) and comments
   "🧪 Experiment live" with the split chosen from the agent's trust (5% for a new agent).
4. Send traffic: real visitors to http://localhost:4000, or the simulator:
   ```bash
   node scripts/simulate-traffic.mjs --users 1600                       # B converts better → result card
   node scripts/simulate-traffic.mjs --users 600 --cr-treatment 0.03    # B converts worse → auto-revert
   node scripts/simulate-traffic.mjs --users 700 --chaos 0.6            # B errors → kill switch
   ```
5. Within ~1 minute (or 5 minutes, Flagsmith's refresh limit, if a refresh happened recently) Relay posts the
   **result card**. Comment `/relay approve` (repo admin/maintainer). The winner goes to 100% and Relay opens the **clean-up PR**.
6. Merge the clean-up PR. Relay redeploys, then deletes the flag from Flagsmith.

Watch the structured logs while you demo:
```bash
docker compose logs -f backend | jq -c 'select(.runId or .component=="flagsmith") | {component, step, op, msg, status, ms, tokens}'
```

`/relay status` on an agent PR prints the run state, split and latest win probability.

## Frontend

`packages/web/index.html` is a single self-contained page (no build step) served by the backend at `/`.

- **Explains the loop** with scroll animations: the loop, a live experiment chart, the trust ladder, the kill switch, the human gates and the Flagsmith calls.
- **Interactive:** a trust simulator (Win / Loss / Reject / Kill with the real formulas), a clickable `/relay approve` / `/relay reject`, and a "Break the new code" kill-switch demo.
- **Relay, the mascot:** an original robot that peeks over the hero, follows your cursor, and reacts to wins, kills and approvals. Click it, or type `ship` anywhere.
- **Live from this Relay:** when served by the backend, it reads `GET /api/public/summary` (read-only: agent trust scores, tiers and the latest runs with split, win probability and status) and refreshes every 15 s. Opened as a plain file, that section stays hidden.

The illustrative sections use demo numbers; the "Live" section is real data.

## How Flagsmith is used

Flagsmith isn't a side feature here. The flag *is* the safety mechanism and the experiment *is* the decision.
All calls go through `packages/backend/src/flagsmith/client.ts` with `Authorization: Api-Key <org key>`,
and each is logged as `{component:"flagsmith", op, method, path, status, ms}`.

### Flags and experiments Relay creates

| Object | Name | Purpose |
|---|---|---|
| Metric | `relay_signup` (event `signup`, occurrence, ↑) | Primary metric: signup conversion |
| Metric | `relay_signup_error` (event `signup_error`, occurrence, ↓) | Guardrail metric |
| Flag (per agent PR) | `relay_<what_changed>`, multivariate, default **off**, value `control` | Gates the agent's code |
| Variant (per flag) | key `treatment`, value `treatment` | The agent's new code path |
| Experiment (per merged PR) | `<flag> (PR #n)`, 100% enrolled, variant weight = trust tier | Decides the change |

### Every API call

| When | Call | Endpoint |
|---|---|---|
| First boot | Admin, org, project, env + Admin API key | `flagsmith shell` (Django) running `flagsmith/bootstrap.py` |
| Backend start | Ensure warehouse (self-hosted "Flagsmith database") | `GET/POST/DELETE /api/v1/environments/{env}/warehouse-connections/` |
| Backend start | Ensure both metrics | `GET/POST …/experiment-metrics/` |
| PR opens | Create flag, **off** | `POST /api/v1/projects/{p}/features/` |
| PR opens | Unique-name check | `GET /api/v1/projects/{p}/features/?search=` |
| PR opens | Add keyed `treatment` variant | `POST …/features/{id}/mv-options/` |
| PR merged | Create experiment (weight frozen from trust) | `POST …/experiments/` |
| PR merged | Start it | `POST …/experiments/{id}/start/` |
| Every 60 s | Refresh results (≤ once / 5 min) | `POST …/experiments/{id}/results/refresh/` |
| Every 60 s | Read `chance_to_win`, `lift`, CI, SRM | `GET …/experiments/{id}/results/` |
| Kill switch | End, flag **disabled** | `POST …/experiments/{id}/complete/ {"rollout_decision":"disable"}` |
| Control wins / reject | End, everyone on control | `POST …/complete/ {"rollout_decision":"control"}` |
| `/relay approve` | Winner to 100% | `POST …/complete/ {"rollout_decision":"variant","rollout_variant":<id>}` |
| Clean-up merged | Delete flag | `DELETE /api/v1/projects/{p}/features/{id}/` |
| PR closed unmerged | Delete unused flag | `DELETE /api/v1/projects/{p}/features/{id}/` |
| Sample app (SDK) | Variant + exposure per visitor | `getExperimentFlag(flag, identity)` (`@flagsmith/nodejs`) |
| Sample app (SDK) | Conversions + errors | `trackEvent('signup' \| 'signup_error')` → `POST /api/v1/events` |

The client also has `setFlagEnabled`, `setVariantWeights` and `setExperimentRollout` (toggle / % splits outside
experiments). Relay deliberately doesn't change weights mid-experiment.

### Things learned building against a real instance (Flagsmith 2.295)

- On self-hosted Flagsmith the warehouse must be `warehouse_type:"postgres"` with `config:{"source":"flagsmith_database"}`.
  Otherwise the SDK events endpoint returns 404 and every exposure is silently lost.
- A running experiment **locks** its flag, so the kill switch ends the experiment with `disable` instead of toggling the flag.
- Uneven splits (5/95) work, and Flagsmith's SRM check compares against the configured weights.
- Results compute asynchronously in the task processor, and a refresh is allowed once per 5 minutes.
- Flagsmith withholds inference until each variant has 50 identities (or 5 conversions). Until then Relay reports "collecting".
- The Flagsmith MCP server can't start experiments (per Flagsmith's own agent guide), so Relay uses the REST API for everything.

### Why trust sets the *variant weight* (not the enrolment %)

All visitors are enrolled, and the trust tier sets the share on the new code (`rollout_tiers` table: 5 / 10 / 20 / 35 / 50%).
With only days of traffic, 5/95 gives the new version twice the samples of a 2.5/2.5 split, and the large control
group shrinks the variance of the difference. The weight is **frozen** for the life of an experiment, so a trust
change only affects the next one.

## Trust scores

Per agent and per task type (`copy`, `ui`, `bugfix`, `feature`), stored in `trust_scores`. Every change is written
to `trust_audit_log` in the same transaction.

| Outcome | Update | Example |
|---|---|---|
| Approved winner | `s + 0.15·(1−s)` | 0.20 → 0.32 |
| Control won | `s − 0.10·s` | 0.50 → 0.45 |
| Rejected by a human | `s − 0.20·s` | 0.50 → 0.40 |
| Killed | `s − 0.30·s` | 0.85 → 0.595 (50% → 20% tier) |

A new agent starts at 0.2 (5%). It takes 3 approved wins to reach the 20% tier and 11 to reach 50%.

## Where the agent stops for a human

1. **Merging the agent's PR.** Until then the flag doesn't exist in production code, and even after merging it's off until the experiment starts.
2. **Going to 100%.** Only after ≥95% win probability, and only on `/relay approve` from a repo `admin` or `maintain` user
   (`APPROVER_ROLES`). Relay checks the commenter's role through the GitHub API and records the decision in `approvals`.
3. **Merging the clean-up PR.**

Relay acts **without** a human only in the safe direction: the kill switch (flag off) and auto-revert when
control clearly wins. Both move users back to the old code, never forward.

If the Reviewer rejects the change 3 times, no PR is opened and the issue gets the reasons.

## Verification

- `npm test`: 82 tests covering the Flagsmith client (request shapes), results parsing, trust maths + rollout mapping,
  command parsing, reviewer checks, both LLM providers, the full ship pipeline, and steps 5–9 (merge, results, approve/reject, permissions,
  kill switch, clean-up ordering, deploy failure).
- **Real runs on GitHub** (relay-flags-demo): issue #1 → PR #2 (+189% signups at 5% exposure) and issue #4 → PR #5
  (+118% at 10%, because the agent's trust had risen to 0.32), each approved, cleaned up (PRs #3 and #6) and the flag deleted.
- **Backtest** ([docs/BACKTEST.md](docs/BACKTEST.md)): Relay's real decision code replayed on simulated users where the truth is known.
  3,000 experiments: 94.4% of better changes shipped, 91.1% of worse ones auto-reverted,
  1.6% of harmful ones reached a win card (still human-gated). 2,000 deploys: kill switch caught
  100% of buggy ones (median 20 s). Trust ladder cut bad-change exposure by
  49%, 78%, 88% (strong / average / weak agent) vs a fixed 50% rollout.
  Run it: `cd packages/backend && npx tsx src/scripts/backtest.ts`.
- `docker compose exec backend node dist/scripts/smoke-flagsmith.js` runs the full Flagsmith lifecycle with real SDK
  traffic against your instance and prints the computed win probability.
- During development the whole loop was run end to end against a real self-hosted Flagsmith, Postgres, the demo runner
  and the sample app (GitHub and Claude stubbed): deploy live in 2 s → 5% experiment → 1,600 simulated visitors →
  result card at >99.9% → approve → Flagsmith `completed/variant`, trust 0.200 → 0.320 → the next experiment
  started at 10% → injected errors → kill switch in one tick (64% errors on the new path), flag disabled for new visitors, trust → 0.224.

## Configuration

See [`.env.example`](.env.example). The most important settings:

| Variable | Default | Meaning |
|---|---|---|
| `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET` | n/a | GitHub App |
| `WEBHOOK_PROXY_URL` | empty | smee.io channel for local dev |
| `LLM_API_KEY`, `LLM_BASE_URL`, `LLM_MODEL` | Gemini (native API), `gemini-3.8-flash` | Agents' model (free tier) |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | `claude-sonnet-5-5` | Agents' model (Claude, paid) |
| `DEMO_REPO_URL` | n/a | Public git URL the demo runner deploys |
| `APPROVER_ROLES` | `admin,maintain` | Who may approve or reject |
| `KILL_ERROR_RATE`, `KILL_MIN_REQUESTS`, `KILL_MARGIN`, `KILL_WINDOW_S` | 5%, 20, 2 pts, 120 s | Kill switch |
| `TRUST_INITIAL_SCORE` | 0.2 | New agent's trust |

Rollout tiers are rows in `rollout_tiers` (SQL), not code: `UPDATE rollout_tiers SET variant_weight=15 WHERE min_trust=0.5;`.

## Development

```bash
npm install
npm test
npm run typecheck
```

## Repository layout

```
docker-compose.yml                full stack, one command
flagsmith/bootstrap.py            first-run Flagsmith setup (idempotent)
scripts/simulate-traffic.mjs      traffic simulator (no dependencies)
packages/backend/src/
  config.ts, logger.ts            zod-validated config, structured JSON logs (pino)
  db/                             SQL migrations (incl. rollout_tiers) + data access
  flagsmith/                      Admin API client, results → verdict + headline
  github/                         App, webhook handlers, /relay command parsing, repo helpers
  agents/                         LLM wrappers (Claude + OpenAI-compatible), prompts, Planner/Coder/Reviewer, deterministic checks
  pipeline/                       ship (3–4), merge (5, 8), decide (7), cleanup (8), comments, step logging
  workers/                        kill switch (6), results poller (7)
  trust/                          trust maths + persistence with audit log (9)
  deploy/                         demo runner client
  http/                           /healthz, /telemetry, /api/public/summary
  scripts/smoke-flagsmith.ts      live Flagsmith lifecycle check
packages/backend/test/            unit + pipeline + lifecycle tests
packages/demo-runner/             clones relay-flags-demo, serves it, redeploys a sha on request
packages/web/                     frontend: landing page + live data (served at /)
packages/sample-app/              source of the relay-flags-demo repo (signup app, RELAY.md rules for agents)
```

## Limits (honest list)

- Demo-sized repos only: the agents see up to 40 text files / 150 KB.
- One sample app and one primary metric (signup conversion). Generalising means making the metric names per-repo config.
- The `x-relay-chaos` header in the sample app is a demo-only fault injector for showing the kill switch.
  It only affects requests already on the new code path.
- After a reject or loss, the flag stays in the code serving control. Relay doesn't open a clean-up PR for those yet.

## License
MIT
