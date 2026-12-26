-- Stage N1/W1-C: execution follow-up links and deduplicated execution receipts for unified orchestration.
-- Promoted from migration-handoff/w1c/n1-execution-links.sql after W1-C verification and blind review.

-- Integrator: apply to control after K1 + N1, through the normal migrator only.
-- A dispatch owns one K1 step. This table is the follow-up cursor, not a second session ledger.
CREATE TABLE IF NOT EXISTS sf_n1_execution_links (
  execution_id TEXT PRIMARY KEY NOT NULL REFERENCES sf_orch_steps(step_id),
  attempt INTEGER NOT NULL CHECK(attempt > 0),
  event_id TEXT NOT NULL REFERENCES sf_outcome_events(event_id) ON DELETE CASCADE,
  session_uid TEXT NOT NULL,
  next_check_ms INTEGER,
  nudges INTEGER NOT NULL DEFAULT 0 CHECK(nudges >= 0),
  revision INTEGER NOT NULL DEFAULT 0,
  closed_reason TEXT,
  UNIQUE(event_id, session_uid),
  UNIQUE(execution_id, attempt)
);
CREATE INDEX IF NOT EXISTS idx_sf_n1_due_execution ON sf_n1_execution_links(next_check_ms,execution_id)
  WHERE closed_reason IS NULL;
CREATE TABLE IF NOT EXISTS sf_n1_execution_receipts (
  execution_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  source_event_id TEXT NOT NULL,
  received_at TEXT NOT NULL,
  disposition TEXT NOT NULL,
  outcome_event_id TEXT REFERENCES sf_outcome_events(event_id) ON DELETE CASCADE,
  PRIMARY KEY(execution_id, attempt, source_event_id),
  FOREIGN KEY(execution_id, attempt) REFERENCES sf_n1_execution_links(execution_id, attempt) ON DELETE CASCADE
);
