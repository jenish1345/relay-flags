-- Relay Flags schema v1.

-- ── Agents & trust ─────────────────────────────────────────────────────
CREATE TABLE agents (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,          -- e.g. 'relay-coder'
  model       TEXT NOT NULL,                 -- Claude model id used by this agent
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One score per (agent, task type). New pairs start at the configured initial score.
CREATE TABLE trust_scores (
  agent_id    INT  NOT NULL REFERENCES agents(id),
  task_type   TEXT NOT NULL,                 -- e.g. 'ui-copy', 'bugfix', 'feature'
  score       NUMERIC(4,3) NOT NULL CHECK (score >= 0 AND score <= 1),
  wins        INT NOT NULL DEFAULT 0,
  losses      INT NOT NULL DEFAULT 0,
  kills       INT NOT NULL DEFAULT 0,
  rejections  INT NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (agent_id, task_type)
);

-- Config table: trust score → share of traffic on the NEW code path.
-- The tier with the highest min_trust <= score applies.
CREATE TABLE rollout_tiers (
  min_trust       NUMERIC(4,3) PRIMARY KEY CHECK (min_trust >= 0 AND min_trust <= 1),
  variant_weight  NUMERIC(5,2) NOT NULL CHECK (variant_weight > 0 AND variant_weight <= 50),
  label           TEXT NOT NULL
);
INSERT INTO rollout_tiers (min_trust, variant_weight, label) VALUES
  (0.000,  5, 'new / untrusted'),
  (0.300, 10, 'probation'),
  (0.500, 20, 'established'),
  (0.700, 35, 'trusted'),
  (0.850, 50, 'highly trusted');

-- ── Pipeline runs ──────────────────────────────────────────────────────
CREATE TABLE runs (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  repo               TEXT NOT NULL,          -- 'owner/name'
  installation_id    BIGINT NOT NULL,
  issue_number       INT NOT NULL,
  requested_by       TEXT NOT NULL,          -- GitHub login who commented /relay ship
  agent_id           INT REFERENCES agents(id),
  task_type          TEXT,
  status             TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
                       'queued','planning','coding','reviewing','pr_open','deploying',
                       'experiment_running','awaiting_approval','rolled_out','cleanup_pr_open',
                       'done','killed','rejected','lost','failed')),
  flag_name          TEXT,
  plan               JSONB,
  branch             TEXT,
  pr_number          INT,
  merge_sha          TEXT,
  cleanup_pr_number  INT,
  error              TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX runs_repo_issue_idx ON runs (repo, issue_number);
CREATE UNIQUE INDEX runs_repo_pr_idx ON runs (repo, pr_number) WHERE pr_number IS NOT NULL;

-- One row per agent step; doubles as the structured history shown in the demo.
CREATE TABLE run_steps (
  id           BIGSERIAL PRIMARY KEY,
  run_id       UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step         TEXT NOT NULL,                -- plan | code | review | open_pr | deploy | ...
  status       TEXT NOT NULL CHECK (status IN ('started','succeeded','failed')),
  input        JSONB,
  output       JSONB,
  tokens_in    INT,
  tokens_out   INT,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);
CREATE INDEX run_steps_run_idx ON run_steps (run_id);

-- ── Flagsmith experiment per run ───────────────────────────────────────
-- variant_weight and trust_at_start are frozen when the experiment is created:
-- a trust change only affects the NEXT experiment.
CREATE TABLE experiments (
  run_id                 UUID PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  fs_feature_id          INT NOT NULL,
  fs_variant_option_id   INT NOT NULL,
  fs_primary_metric_id   INT,
  fs_guardrail_metric_id INT,
  fs_experiment_id       INT,
  trust_at_start         NUMERIC(4,3) NOT NULL,
  variant_weight         NUMERIC(5,2) NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'flag_created' CHECK (status IN (
                           'flag_created','created','running','killed','completed')),
  last_win_probability   NUMERIC(6,5),
  last_lift              NUMERIC,
  last_results           JSONB,
  last_checked_at        TIMESTAMPTZ,
  started_at             TIMESTAMPTZ,
  completed_at           TIMESTAMPTZ
);

-- ── Deploys of the demo app (experiment must run against merged code) ──
CREATE TABLE deployments (
  id           BIGSERIAL PRIMARY KEY,
  run_id       UUID REFERENCES runs(id) ON DELETE SET NULL,
  repo         TEXT NOT NULL,
  sha          TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('started','succeeded','failed')),
  detail       TEXT,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at  TIMESTAMPTZ
);

-- ── Human decisions ────────────────────────────────────────────────────
CREATE TABLE approvals (
  id            BIGSERIAL PRIMARY KEY,
  run_id        UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  decision      TEXT NOT NULL CHECK (decision IN ('approve','reject')),
  github_login  TEXT NOT NULL,
  permission    TEXT NOT NULL,               -- repo permission at decision time (admin/maintain/write)
  comment_id    BIGINT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Kill switch ────────────────────────────────────────────────────────
-- Request/error counters reported by the sample app, bucketed per minute.
CREATE TABLE error_counters (
  flag_name     TEXT NOT NULL,
  variant       TEXT NOT NULL,               -- 'control' or the variant key
  window_start  TIMESTAMPTZ NOT NULL,
  requests      INT NOT NULL DEFAULT 0,
  errors        INT NOT NULL DEFAULT 0,
  PRIMARY KEY (flag_name, variant, window_start)
);

CREATE TABLE kill_events (
  id          BIGSERIAL PRIMARY KEY,
  run_id      UUID NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  error_rate  NUMERIC NOT NULL,
  baseline    NUMERIC,
  threshold   NUMERIC NOT NULL,
  window_s    INT NOT NULL,
  requests    INT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ── Audit log (append-only) ────────────────────────────────────────────
CREATE TABLE trust_audit_log (
  id          BIGSERIAL PRIMARY KEY,
  agent_id    INT NOT NULL REFERENCES agents(id),
  task_type   TEXT NOT NULL,
  run_id      UUID REFERENCES runs(id) ON DELETE SET NULL,
  old_score   NUMERIC(4,3) NOT NULL,
  new_score   NUMERIC(4,3) NOT NULL,
  reason      TEXT NOT NULL CHECK (reason IN ('win','loss','kill','reject','manual')),
  actor       TEXT NOT NULL,                 -- 'system' or a GitHub login
  detail      JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX trust_audit_agent_idx ON trust_audit_log (agent_id, task_type, created_at);
