# Relay Flags: agents earn their rollout

> Built for **Toggle Wars** (WeMakeDevs × Flagsmith), Track 02: AI Agents and Feature Flags.

A GitHub App where AI coding agents turn an issue into a PR. Every change ships behind a
**Flagsmith** flag, runs as a **Flagsmith experiment**, and the share of users who see the new
code is set by the agent's **trust score**. A human maintainer approves before anything reaches 100%.

**Agent PR history (evidence):** [relay-flags-demo](https://github.com/jenish1345/relay-flags-demo) *(link updated once the demo repo exists)*

> 🚧 Work in progress: sections marked *(step N)* are filled in as each step lands.

## The problem
*(step 4+)*

## Architecture
*(diagram lands with step 5)*

| Service | What it is | Port |
|---|---|---|
| `flagsmith` | Self-hosted Flagsmith API + dashboard, experimentation enabled | 8000 |
| `flagsmith-task-processor` | Flagsmith background worker (computes experiment results) | n/a |
| `flagsmith-db` | Flagsmith's Postgres (also stores experiment events) | n/a |
| `flagsmith-bootstrap` | One-shot: creates admin, org, project, env and an Admin API key | n/a |
| `relay-db` | Relay's Postgres: runs, trust scores, audit log | 5433 |
| `backend` | Relay backend (Node 22 + TypeScript) | 3000 |

## Quick start

Requirements: Docker with Compose v2.24+.

```bash
cp .env.example .env        # optional for step 1; set FLAGSMITH_ADMIN_PASSWORD to log in to the dashboard
docker compose up --build
```

Then:

- `curl localhost:3000/healthz` returns `{"ok":true, "db":{...}, "flagsmith":{"ok":true,"project":"relay-flags-demo",...}}`
- Flagsmith dashboard: http://localhost:8000. Log in with `FLAGSMITH_ADMIN_EMAIL` / `FLAGSMITH_ADMIN_PASSWORD`.

### Receiving GitHub webhooks *(step 3)*

- **Local dev:** create a channel at https://smee.io and set `WEBHOOK_PROXY_URL=https://smee.io/<channel>`.
  Use that same URL as the GitHub App's webhook URL. The backend forwards smee events to itself.
- **Hosted:** leave `WEBHOOK_PROXY_URL` empty and set the GitHub App's webhook URL to
  `https://<your-host>/api/github/webhooks`.

## How Flagsmith is used
*(full list of every flag / experiment / API call lands with step 2)*

- **Bootstrap** (`flagsmith/bootstrap.py`, Django shell inside the official image): the only
  non-REST step, needed because a fresh Flagsmith has no API key yet. It mints the first
  organisation Admin API key and writes it to a docker volume the backend reads.
- Everything else uses the **Flagsmith Admin REST API** with `Authorization: Api-Key <key>`.

## Where the agent stops for a human
*(step 7)*

## Repository layout

```
docker-compose.yml          full stack, one command
flagsmith/bootstrap.py      first-run Flagsmith setup (idempotent)
packages/backend/           Relay backend (TypeScript)
  src/config.ts             env + bootstrap-file config, validated with zod
  src/logger.ts             structured JSON logs (pino)
  src/db/migrations/*.sql   schema, including the rollout_tiers config table
  src/http/health.ts        /healthz
```

## License
MIT
