-- The flag is created when the PR opens, but the trust weight is only frozen when the
-- experiment is created at merge time, so these start out NULL.
ALTER TABLE experiments ALTER COLUMN trust_at_start DROP NOT NULL;
ALTER TABLE experiments ALTER COLUMN variant_weight DROP NOT NULL;

ALTER TABLE experiments ADD COLUMN variant_key TEXT NOT NULL DEFAULT 'treatment';
ALTER TABLE experiments ADD COLUMN card_posted_at TIMESTAMPTZ;
ALTER TABLE experiments ADD COLUMN last_refresh_at TIMESTAMPTZ;
ALTER TABLE experiments ADD COLUMN decision TEXT CHECK (decision IN ('variant','control','disable'));

-- Which files the agent changed (needed later by the clean-up PR).
ALTER TABLE runs ADD COLUMN files_changed JSONB;
ALTER TABLE runs ADD COLUMN issue_title TEXT;
ALTER TABLE runs ADD COLUMN base_branch TEXT;
