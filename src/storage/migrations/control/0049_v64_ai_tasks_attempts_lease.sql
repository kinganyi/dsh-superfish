-- WP4 / P0-11 handoff migration draft (DO NOT place directly in src/storage/migrations/).
-- PM / WP0 integration: copy SQL statements below (excluding or keeping comments) into the next
-- official numbered control migration `src/storage/migrations/control/00XX_ai_tasks_attempts_lease.sql`,
-- and update `scripts/build-artifact-check.mjs` requiredMigrations + its four hardcoded count literals
-- plus migration-count test assertions (owned by PM / WP0 per P0-14).
--
-- Purpose (P0-11 / SEC-T10):
--   1. `attempts`: cumulative crash-lease reclaim counter, starts at 0 on existing & new rows.
--      AiTaskWorker increments `attempts` by 1 each time a `running` task whose lease expired is
--      recovered. When the incremented value reaches MAX_AI_TASK_ATTEMPTS (3, i.e. `attempts >= 3`),
--      the task is moved to `status='parked'` with `park_reason='attempts_exceeded'` (plus an open
--      `sf_ai_pending` diagnostic row) instead of being retried forever.
--   2. `lease_expires_at`: strict UTC millisecond ISO expiry timestamp of the current `running` lease.
--      AiTaskWorker stamps it immediately after leasing a row to
--      `now + max(leaseTtlMs, streamTimeoutMs + 15_000)` so a healthy in-flight LLM stream (bounded by
--      `streamTimeoutMs`) never loses its lease mid-flight. NULL means no active lease.
--
-- Choice on legacy unknown-kind data (`kind_unregistered`):
--   This draft intentionally ONLY adds columns + index and does NOT embed an `UPDATE sf_ai_tasks ...`
--   hardcoding the kind list in SQL. Rationale:
--   - Single source of truth for the whitelist is `REGISTERED_AI_TASK_KINDS` in
--     `src/app/ai-task-worker.ts` (["judge", "taste_distill", "admission_judge", "function_draft"]).
--     Duplicating that list inside SQL would silently drift when a future handler kind is added.
--   - AiTaskWorker runs an idempotent startup + pre-schedule backlog sweep (and a per-task
--     `resolveHandler` fail-closed guard) that moves any `queued` row whose kind is not registered to
--     `status='parked'` with `park_reason='kind_unregistered'` and writes the matching `sf_ai_pending`
--     row (idempotent: only `status='queued'` rows transition, so re-runs never duplicate diagnostics).
--   - Rows left `running` by a crash before this migration have `lease_expires_at IS NULL`; worker
--     recovery also reclaims stale `lease_expires_at IS NULL` rows older than its lease TTL using the
--     same attempts+1 / max-3 policy.
--
-- Idempotency: standard SQLite one-shot migration semantics (ALTER TABLE ADD COLUMN fails with
-- "duplicate column name" if applied twice to the same database; official migrator tracks versions).

ALTER TABLE sf_ai_tasks
  ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0);

ALTER TABLE sf_ai_tasks
  ADD COLUMN lease_expires_at TEXT
  CHECK (
    lease_expires_at IS NULL
    OR lease_expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
  );

CREATE INDEX IF NOT EXISTS idx_sf_ai_tasks_status_lease
  ON sf_ai_tasks (status, lease_expires_at);
