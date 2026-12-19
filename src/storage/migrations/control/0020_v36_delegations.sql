-- SuperFish v3.6 Control DB — ADR-2 thin delegation ledger (`sf_delegations`), control v19 -> v20.
--
-- Purely additive; schema_edition intentionally stays 'v3.2-unified' (additive migration, no
-- edition break). Zero UI / zero user form: rows are maintained by the system (delegation
-- coordinator + future dispatcher auto-create). Nothing here bypasses KR human gates, the six
-- layer policy pipeline, the four-slot audit trail or the two-hop steering anti-storm breaker.
--
-- Tables:
--   * sf_delegation_budgets    — optional per-budget automatic-followup cap referenced by budget_ref.
--   * sf_delegations           — one row per cross-session assignment (the thin ledger).
--   * sf_delegation_wakeups    — one row per automatic follow-up attempt (idempotent cause key,
--                                durable pending -> delivering -> dispatched/failed/uncertain).
--   * sf_delegation_transitions— append-only causal chain (event_seq/event_id -> state change).
--   * sf_delegation_state      — singleton event-pump cursor; seeded at the current MAX(seq) so an
--                                upgrade never replays historical events.

CREATE TABLE sf_delegation_budgets (
  budget_ref     TEXT PRIMARY KEY CHECK (length(trim(budget_ref)) > 0),
  max_followups  INTEGER NOT NULL CHECK (max_followups >= 0),
  used_followups INTEGER NOT NULL DEFAULT 0 CHECK (used_followups >= 0),
  updated_at     TEXT NOT NULL
);

CREATE TABLE sf_delegations (
  delegation_id      TEXT PRIMARY KEY CHECK (length(trim(delegation_id)) > 0),
  project_id         TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE CASCADE,
  kr_id              TEXT REFERENCES sf_project_key_results (kr_id) ON DELETE SET NULL,
  kr_version         INTEGER CHECK (kr_version IS NULL OR kr_version >= 1),
  stream_id          TEXT REFERENCES sf_streams (stream_id) ON DELETE SET NULL,
  from_session_uid   TEXT REFERENCES sf_sessions (session_uid) ON DELETE SET NULL,
  from_membership_id TEXT REFERENCES sf_project_memberships (membership_id) ON DELETE SET NULL,
  to_membership_id   TEXT NOT NULL REFERENCES sf_project_memberships (membership_id) ON DELETE RESTRICT,
  to_session_uid     TEXT REFERENCES sf_sessions (session_uid) ON DELETE SET NULL,
  depends_on_json    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(depends_on_json)),
  status             TEXT NOT NULL DEFAULT 'queued'
                     CHECK (status IN ('queued', 'active', 'waiting_validation', 'needs_rework',
                                       'blocked', 'done', 'cancelled', 'failed')),
  write_scopes_json  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(write_scopes_json)),
  source_message_id  TEXT REFERENCES sf_room_messages (message_id) ON DELETE SET NULL,
  delivery_condition TEXT NOT NULL CHECK (length(trim(delivery_condition)) > 0),
  max_auto_followups INTEGER NOT NULL DEFAULT 3 CHECK (max_auto_followups BETWEEN 0 AND 50),
  budget_ref         TEXT REFERENCES sf_delegation_budgets (budget_ref) ON DELETE SET NULL,
  attempts           INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_event_id      TEXT,
  resume_state_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(resume_state_json)),
  evidence_ref       TEXT,
  blocked_reason     TEXT,
  idempotency_key    TEXT NOT NULL UNIQUE CHECK (length(trim(idempotency_key)) > 0),
  completed_at       TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  row_version        INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1),
  CHECK ((kr_id IS NULL) = (kr_version IS NULL)),
  CHECK (stream_id IS NULL OR kr_id IS NULL OR kr_version >= 1)
);

CREATE INDEX idx_sf_delegations_project_status
  ON sf_delegations (project_id, status, created_at ASC);
CREATE INDEX idx_sf_delegations_kr
  ON sf_delegations (kr_id, kr_version) WHERE kr_id IS NOT NULL;
CREATE INDEX idx_sf_delegations_to_membership
  ON sf_delegations (to_membership_id, status);
CREATE INDEX idx_sf_delegations_source_message
  ON sf_delegations (source_message_id) WHERE source_message_id IS NOT NULL;

CREATE TABLE sf_delegation_wakeups (
  wakeup_id        TEXT PRIMARY KEY CHECK (length(trim(wakeup_id)) > 0),
  delegation_id    TEXT NOT NULL REFERENCES sf_delegations (delegation_id) ON DELETE CASCADE,
  cause_kind       TEXT NOT NULL CHECK (length(trim(cause_kind)) > 0),
  cause_event_id   TEXT,
  cause_event_seq  INTEGER,
  event_key        TEXT NOT NULL CHECK (length(trim(event_key)) > 0),
  target_status    TEXT CHECK (target_status IS NULL OR target_status IN
                     ('queued', 'active', 'waiting_validation', 'needs_rework', 'blocked', 'done', 'cancelled', 'failed')),
  prompt_json      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(prompt_json)),
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending', 'delivering', 'dispatched', 'failed', 'uncertain', 'cancelled')),
  tries            INTEGER NOT NULL DEFAULT 0 CHECK (tries >= 0),
  next_attempt_at  TEXT,
  request_id       TEXT,
  reason           TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  UNIQUE (delegation_id, event_key)
);

CREATE INDEX idx_sf_delegation_wakeups_due
  ON sf_delegation_wakeups (status, next_attempt_at, created_at ASC);
-- At most ONE open (pending/delivering) automatic follow-up per delegation: duplicate or
-- replayed facts can never stack a second wake behind an undelivered one.
CREATE UNIQUE INDEX uq_sf_delegation_wakeup_open
  ON sf_delegation_wakeups (delegation_id) WHERE status IN ('pending', 'delivering');

CREATE TABLE sf_delegation_transitions (
  transition_id  TEXT PRIMARY KEY CHECK (length(trim(transition_id)) > 0),
  delegation_id  TEXT NOT NULL REFERENCES sf_delegations (delegation_id) ON DELETE CASCADE,
  transition_key TEXT NOT NULL UNIQUE CHECK (length(trim(transition_key)) > 0),
  cause          TEXT NOT NULL,
  event_id       TEXT,
  event_seq      INTEGER,
  from_status    TEXT,
  to_status      TEXT NOT NULL,
  detail_json    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
  created_at     TEXT NOT NULL
);

CREATE INDEX idx_sf_delegation_transitions_delegation
  ON sf_delegation_transitions (delegation_id, created_at ASC);

CREATE TABLE sf_delegation_state (
  singleton      INTEGER PRIMARY KEY CHECK (singleton = 1),
  last_event_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_event_seq >= 0),
  updated_at     TEXT NOT NULL
);

-- Upgrade cursor starts at the current head: historical events before this migration must never
-- drive new delegation wake-ups. Fresh databases start at 0.
INSERT INTO sf_delegation_state (singleton, last_event_seq, updated_at)
VALUES (1, COALESCE((SELECT MAX(seq) FROM sf_events), 0), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));

ANALYZE;
