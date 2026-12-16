-- SuperFish v2.1 Unified Control Database Baseline
-- Clean v2.1 schema: binary BOT x Function ontology (zero parallel sf_roles / sf_procedures),
-- fixed triggers (irreversible avoid_frozen, single active writer with same-bot check,
-- append-only sf_events & sf_audit, strict UTC timestamps on sf_ai_tasks),
-- persistent rooms, external executors, ready-only decision hub fields.

CREATE TABLE sf_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  checksum   TEXT NOT NULL CHECK (length(checksum) = 64),
  applied_at TEXT NOT NULL
);

CREATE TABLE sf_meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sf_settings_kv (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(value_json)),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT 'system'
);

CREATE TABLE sf_principals (
  principal_id TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('human', 'org', 'system')),
  display_name TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  created_at   TEXT NOT NULL
);

-- =============================================================================
-- 1. Projects, Streams & Versioned Docs
-- =============================================================================

CREATE TABLE sf_projects (
  project_id         TEXT PRIMARY KEY,
  key                TEXT NOT NULL UNIQUE,
  name               TEXT NOT NULL,
  type               TEXT NOT NULL CHECK (type IN ('code', 'content', 'ops', 'mixed')),
  content_kind       TEXT CHECK (content_kind IS NULL OR content_kind IN ('video', 'article')),
  status             TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'paused', 'archived')),
  root_path          TEXT,
  default_bot_id     TEXT,
  memory_scope       TEXT,
  board_scope        TEXT,
  owner_principal_id TEXT REFERENCES sf_principals (principal_id),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  archived_at        TEXT
);

CREATE TABLE sf_streams (
  stream_id  TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES sf_projects (project_id),
  key        TEXT NOT NULL,
  name       TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_at TEXT NOT NULL,
  UNIQUE (project_id, key)
);

-- Strictly for display & progress reporting — NEVER read by schedulers or workers.
CREATE TABLE sf_stream_progress_weights (
  project_id      TEXT NOT NULL REFERENCES sf_projects (project_id),
  stream_id       TEXT NOT NULL REFERENCES sf_streams (stream_id),
  progress_weight REAL NOT NULL DEFAULT 1.0
                  CHECK (progress_weight >= 0 AND progress_weight <= 1000),
  updated_at      TEXT NOT NULL,
  updated_by      TEXT NOT NULL,
  PRIMARY KEY (project_id, stream_id)
);

CREATE TABLE sf_docs (
  doc_id     TEXT PRIMARY KEY,
  project_id TEXT REFERENCES sf_projects (project_id),
  scope_kind TEXT NOT NULL CHECK (scope_kind IN ('project', 'role', 'bot', 'function', 'system')),
  scope_id   TEXT NOT NULL,
  path       TEXT NOT NULL,
  title      TEXT NOT NULL,
  kind       TEXT NOT NULL
             CHECK (kind IN ('readme', 'design', 'prd', 'report', 'draft', 'skill',
                             'runbook', 'other', 'decision')),
  version    INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  sha256     TEXT NOT NULL CHECK (length(sha256) = 64),
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (scope_kind, scope_id, path)
);

CREATE TABLE sf_content_versions (
  version_id TEXT PRIMARY KEY,
  doc_id     TEXT NOT NULL REFERENCES sf_docs (doc_id) ON DELETE CASCADE,
  version    INTEGER NOT NULL CHECK (version >= 1),
  path       TEXT NOT NULL,
  sha256     TEXT NOT NULL CHECK (length(sha256) = 64),
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  author     TEXT NOT NULL DEFAULT 'system',
  note       TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE (doc_id, version)
);

-- =============================================================================
-- 2. Binary Ontology: BOT x Function
-- =============================================================================

CREATE TABLE sf_bots (
  bot_id            TEXT PRIMARY KEY,
  name              TEXT NOT NULL CHECK (length(trim(name)) > 0),
  role_key          TEXT,
  scope_kind        TEXT NOT NULL CHECK (scope_kind IN ('project', 'org')),
  scope_id          TEXT NOT NULL CHECK (length(trim(scope_id)) > 0),
  persona_ref       TEXT,
  model_policy_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(model_policy_json)),
  memory_scope      TEXT,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'retired')),
  is_flagship       INTEGER NOT NULL DEFAULT 0 CHECK (is_flagship IN (0, 1)),
  active_version    INTEGER NOT NULL DEFAULT 1 CHECK (active_version >= 1),
  avoid_frozen      INTEGER NOT NULL DEFAULT 0 CHECK (avoid_frozen IN (0, 1)),
  avoid_frozen_at   TEXT,
  avoid_frozen_by   TEXT,
  created_by        TEXT,
  created_at        TEXT NOT NULL,
  retired_at        TEXT,
  owner             TEXT,
  last_seen_at      TEXT,
  UNIQUE (name, scope_kind, scope_id),
  CHECK ((avoid_frozen = 0 AND avoid_frozen_at IS NULL)
      OR (avoid_frozen = 1 AND avoid_frozen_at IS NOT NULL))
);

CREATE UNIQUE INDEX uq_sf_bots_single_flagship
  ON sf_bots (is_flagship) WHERE is_flagship = 1;

CREATE TABLE sf_bot_versions (
  version_id    TEXT PRIMARY KEY,
  bot_id        TEXT NOT NULL REFERENCES sf_bots (bot_id) ON DELETE CASCADE,
  version       INTEGER NOT NULL CHECK (version >= 1),
  prompt_doc_id TEXT REFERENCES sf_docs (doc_id),
  spec_json     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(spec_json)),
  when_text     TEXT NOT NULL DEFAULT '',
  expected_text TEXT NOT NULL DEFAULT '',
  avoid_text    TEXT NOT NULL DEFAULT '',
  avoid_frozen  INTEGER NOT NULL DEFAULT 0 CHECK (avoid_frozen IN (0, 1)),
  created_by    TEXT NOT NULL DEFAULT 'system',
  created_at    TEXT NOT NULL,
  UNIQUE (bot_id, version)
);

-- Irreversible avoid_frozen triggers (DB-level guard, cannot be bypassed by application code)
CREATE TRIGGER trg_sf_bots_avoid_frozen_irreversible
BEFORE UPDATE ON sf_bots
WHEN OLD.avoid_frozen = 1 AND NEW.avoid_frozen = 0
BEGIN
  SELECT RAISE(ABORT, 'BOT_AVOID_FROZEN_IRREVERSIBLE: cannot unfreeze avoid_frozen once set');
END;

CREATE TRIGGER trg_sf_bot_versions_avoid_immutable
BEFORE UPDATE ON sf_bot_versions
WHEN OLD.avoid_frozen = 1 AND (NEW.avoid_frozen = 0 OR NEW.avoid_text <> OLD.avoid_text)
BEGIN
  SELECT RAISE(ABORT, 'BOT_AVOID_FROZEN_IMMUTABLE: frozen avoid_text cannot be edited or unfrozen');
END;

CREATE TRIGGER trg_sf_bot_versions_inherit_frozen_avoid
BEFORE INSERT ON sf_bot_versions
WHEN EXISTS (SELECT 1 FROM sf_bots b WHERE b.bot_id = NEW.bot_id AND b.avoid_frozen = 1)
  AND EXISTS (SELECT 1 FROM sf_bot_versions v0 WHERE v0.bot_id = NEW.bot_id)
  AND (
    NEW.avoid_frozen <> 1
    OR NEW.avoid_text <> COALESCE(
      (SELECT v.avoid_text FROM sf_bot_versions v
       JOIN sf_bots b ON b.bot_id = v.bot_id AND b.active_version = v.version
       WHERE b.bot_id = NEW.bot_id),
      ''
    )
  )
BEGIN
  SELECT RAISE(ABORT, 'BOT_AVOID_FROZEN_INHERIT: new version of frozen bot must preserve exact avoid_text and avoid_frozen=1');
END;

CREATE TABLE sf_functions (
  function_id         TEXT PRIMARY KEY,
  slug                TEXT NOT NULL UNIQUE CHECK (length(trim(slug)) > 0),
  name                TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  summary             TEXT NOT NULL CHECK (length(summary) > 0),
  level               TEXT NOT NULL CHECK (level IN ('L1', 'L2', 'L3')),
  status              TEXT NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft', 'review', 'published', 'blocked', 'deprecated', 'retired')),
  revision            INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  current_revision_id TEXT,
  covers_json         TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(covers_json)),
  does_not_cover_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(does_not_cover_json)),
  skill_ref           TEXT,
  origin_role_key     TEXT,
  owner_bot_id        TEXT REFERENCES sf_bots (bot_id),
  failure_streak      INTEGER NOT NULL DEFAULT 0 CHECK (failure_streak >= 0),
  blocked_reason      TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
);

CREATE TABLE sf_function_revisions (
  revision_id     TEXT PRIMARY KEY,
  function_id     TEXT NOT NULL REFERENCES sf_functions (function_id) ON DELETE CASCADE,
  revision        INTEGER NOT NULL CHECK (revision >= 1),
  body            TEXT NOT NULL DEFAULT '',
  body_hash       TEXT NOT NULL CHECK (length(body_hash) = 64),
  steps_hash      TEXT NOT NULL CHECK (length(steps_hash) = 64),
  status          TEXT NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft', 'proposed', 'admitted', 'published',
                                    'superseded', 'rolled_back', 'rejected', 'withdrawn')),
  gates_json      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(gates_json)),
  root_cause      TEXT NOT NULL DEFAULT '',
  why_change      TEXT NOT NULL DEFAULT '',
  prediction_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(prediction_json)),
  observed_json   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(observed_json)),
  context_json    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(context_json)),
  utility_json    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(utility_json)),
  admission_id    TEXT,
  approval_id     TEXT,
  mem_entry_id    TEXT,
  proposed_by     TEXT NOT NULL DEFAULT 'system',
  proposed_at     TEXT NOT NULL,
  decided_by      TEXT,
  decided_at      TEXT,
  published_at    TEXT,
  UNIQUE (function_id, revision)
);

CREATE TABLE sf_function_steps (
  step_id           TEXT PRIMARY KEY,
  revision_id       TEXT NOT NULL REFERENCES sf_function_revisions (revision_id) ON DELETE CASCADE,
  ordinal           INTEGER NOT NULL CHECK (ordinal >= 1),
  title             TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  instruction       TEXT NOT NULL CHECK (length(instruction) > 0),
  acceptance        TEXT NOT NULL CHECK (length(acceptance) > 0),
  evidence_required INTEGER NOT NULL DEFAULT 1 CHECK (evidence_required IN (0, 1)),
  UNIQUE (revision_id, ordinal)
);

CREATE TABLE sf_function_ops (
  op_id        TEXT PRIMARY KEY,
  function_id  TEXT NOT NULL REFERENCES sf_functions (function_id) ON DELETE CASCADE,
  op           TEXT NOT NULL
               CHECK (op IN ('create', 'update', 'relate', 'unrelate', 'status', 'import', 'export', 'circuit_break')),
  actor        TEXT NOT NULL CHECK (length(actor) > 0),
  revision     INTEGER NOT NULL CHECK (revision >= 1),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  at           TEXT NOT NULL
);

CREATE TABLE sf_function_relations (
  from_id    TEXT NOT NULL REFERENCES sf_functions (function_id) ON DELETE CASCADE,
  rel        TEXT NOT NULL CHECK (rel IN ('depends_on', 'superseded_by')),
  to_id      TEXT NOT NULL REFERENCES sf_functions (function_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  PRIMARY KEY (from_id, rel, to_id),
  CHECK (from_id <> to_id)
);

CREATE TABLE sf_function_cases (
  case_id           TEXT PRIMARY KEY,
  function_id       TEXT NOT NULL REFERENCES sf_functions (function_id) ON DELETE CASCADE,
  kind              TEXT NOT NULL CHECK (kind IN ('golden', 'negative', 'calibration', 'regression')),
  source_kind       TEXT NOT NULL CHECK (source_kind IN ('manual', 'human_tag', 'edit_diff', 'reject_reason', 'replay')),
  source_ref        TEXT NOT NULL DEFAULT '',
  title             TEXT NOT NULL CHECK (length(trim(title)) > 0),
  input_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(input_json)),
  expected_behavior TEXT NOT NULL DEFAULT '',
  avoid_behavior    TEXT NOT NULL DEFAULT '',
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by        TEXT NOT NULL DEFAULT 'system',
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE INDEX idx_sf_function_cases_fn ON sf_function_cases (function_id, status, kind);

CREATE TABLE sf_bot_functions (
  bot_id       TEXT NOT NULL REFERENCES sf_bots (bot_id) ON DELETE CASCADE,
  function_id  TEXT NOT NULL REFERENCES sf_functions (function_id) ON DELETE CASCADE,
  mounted_at   TEXT NOT NULL,
  mounted_by   TEXT NOT NULL,
  unmounted_at TEXT,
  unmounted_by TEXT,
  note         TEXT NOT NULL DEFAULT '',
  CHECK (unmounted_at IS NULL OR unmounted_at >= mounted_at),
  CHECK ((unmounted_at IS NULL) = (unmounted_by IS NULL)),
  PRIMARY KEY (bot_id, function_id, mounted_at)
);

CREATE INDEX idx_sf_bot_functions_active
  ON sf_bot_functions (bot_id, function_id) WHERE unmounted_at IS NULL;

-- =============================================================================
-- 3. Sessions, Presence, Single-Writer, Rooms & Timelines
-- =============================================================================

CREATE TABLE sf_sessions (
  session_uid           TEXT PRIMARY KEY,
  host                  TEXT NOT NULL,
  session_id            TEXT NOT NULL,
  session_key           TEXT,
  bot_id                TEXT NOT NULL REFERENCES sf_bots (bot_id) CHECK (length(trim(bot_id)) > 0),
  project_id            TEXT REFERENCES sf_projects (project_id),
  stream_id             TEXT REFERENCES sf_streams (stream_id),
  parent_session_uid    TEXT REFERENCES sf_sessions (session_uid),
  worktree_id           TEXT,
  cwd                   TEXT,
  title                 TEXT,
  status                TEXT NOT NULL DEFAULT 'opening'
                        CHECK (status IN ('opening', 'active', 'idle', 'closed', 'lost')),
  timeline_summary_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(timeline_summary_json)),
  opened_at             TEXT NOT NULL,
  last_seen_at          TEXT,
  closed_at             TEXT,
  close_reason          TEXT,
  UNIQUE (host, session_id)
);

CREATE INDEX idx_sf_sessions_project ON sf_sessions (project_id, status, last_seen_at DESC);
CREATE INDEX idx_sf_sessions_bot ON sf_sessions (bot_id, status);

CREATE TABLE sf_bot_writers (
  writer_id      TEXT PRIMARY KEY,
  bot_id         TEXT NOT NULL REFERENCES sf_bots (bot_id),
  session_uid    TEXT NOT NULL REFERENCES sf_sessions (session_uid),
  status         TEXT NOT NULL DEFAULT 'active'
                 CHECK (status IN ('active', 'transferred_out')),
  acquired_at    TEXT NOT NULL,
  heartbeat_at   TEXT,
  expires_at     TEXT,
  released_at    TEXT,
  release_reason TEXT,
  CHECK (length(trim(bot_id)) > 0),
  CHECK (length(trim(session_uid)) > 0),
  CHECK (status = 'active' OR released_at IS NOT NULL)
);

CREATE UNIQUE INDEX uq_sf_bot_writers_active
  ON sf_bot_writers (bot_id) WHERE status = 'active';

CREATE TRIGGER trg_sf_bot_writers_same_bot_insert
BEFORE INSERT ON sf_bot_writers
WHEN (SELECT bot_id FROM sf_sessions WHERE session_uid = NEW.session_uid) <> NEW.bot_id
BEGIN
  SELECT RAISE(ABORT, 'BOT_WRITER_SESSION_MISMATCH: session_uid does not belong to bot_id');
END;

CREATE TRIGGER trg_sf_bot_writers_same_bot_update
BEFORE UPDATE OF bot_id, session_uid ON sf_bot_writers
WHEN (SELECT bot_id FROM sf_sessions WHERE session_uid = NEW.session_uid) <> NEW.bot_id
BEGIN
  SELECT RAISE(ABORT, 'BOT_WRITER_SESSION_MISMATCH: session_uid does not belong to bot_id');
END;

CREATE TABLE sf_session_presence (
  session_uid       TEXT PRIMARY KEY REFERENCES sf_sessions (session_uid) ON DELETE CASCADE,
  project_id        TEXT REFERENCES sf_projects (project_id),
  bot_id            TEXT NOT NULL REFERENCES sf_bots (bot_id),
  write_scopes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(write_scopes_json)),
  active_files_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(active_files_json)),
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'idle', 'ended')),
  last_activity_at  TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE sf_rooms (
  room_id    TEXT PRIMARY KEY,
  project_id TEXT REFERENCES sf_projects (project_id),
  name       TEXT NOT NULL CHECK (length(trim(name)) > 0),
  topic      TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE sf_room_messages (
  message_id  TEXT PRIMARY KEY,
  room_id     TEXT NOT NULL REFERENCES sf_rooms (room_id) ON DELETE CASCADE,
  session_uid TEXT REFERENCES sf_sessions (session_uid),
  bot_id      TEXT REFERENCES sf_bots (bot_id),
  actor       TEXT NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'broadcast'
              CHECK (kind IN ('broadcast', 'handoff', 'status', 'decision')),
  body        TEXT NOT NULL CHECK (length(trim(body)) > 0),
  refs_json   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(refs_json)),
  created_at  TEXT NOT NULL
);

CREATE INDEX idx_sf_room_messages_room ON sf_room_messages (room_id, created_at DESC);

CREATE TABLE sf_timeline_links (
  link_id         TEXT PRIMARY KEY,
  dsh_session_id  TEXT NOT NULL,
  session_uid     TEXT REFERENCES sf_sessions (session_uid),
  dsh_tree_id     TEXT NOT NULL,
  tree_title      TEXT NOT NULL DEFAULT '',
  tree_created_at TEXT,
  tree_updated_at TEXT,
  metrics_json    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(metrics_json)),
  synced_at       TEXT NOT NULL,
  UNIQUE (dsh_session_id, dsh_tree_id)
);

-- =============================================================================
-- 4. External Command & Executors Layer
-- =============================================================================

CREATE TABLE sf_executors (
  executor_id       TEXT PRIMARY KEY,
  kind              TEXT NOT NULL
                    CHECK (kind IN ('cli_codex', 'cli_kimi', 'cli_claude', 'cli_custom', 'channel_webhook')),
  name              TEXT NOT NULL CHECK (length(trim(name)) > 0),
  command           TEXT NOT NULL DEFAULT '',
  args_json         TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(args_json)),
  cwd_policy        TEXT NOT NULL DEFAULT 'project_root'
                    CHECK (cwd_policy IN ('project_root', 'explicit', 'readonly')),
  capability_tier   TEXT NOT NULL DEFAULT 'local'
                    CHECK (capability_tier IN ('local', 'remote', 'restricted')),
  enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  last_probe_status TEXT NOT NULL DEFAULT 'unknown'
                    CHECK (last_probe_status IN ('unknown', 'ready', 'unavailable')),
  last_probe_at     TEXT,
  last_probe_detail TEXT NOT NULL DEFAULT '',
  config_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(config_json)),
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

-- =============================================================================
-- 5. Append-Only Hash-Chained Ledger, Audit & Policies
-- =============================================================================

CREATE TABLE sf_events (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id       TEXT NOT NULL UNIQUE,
  ts             TEXT NOT NULL,
  type           TEXT NOT NULL,
  payload        TEXT NOT NULL,
  cause_event_id TEXT,
  refs           TEXT NOT NULL,
  schema         TEXT NOT NULL,
  trace          TEXT NOT NULL,
  prev_hash      TEXT NOT NULL,
  hash           TEXT NOT NULL,
  actor          TEXT NOT NULL,
  subject        TEXT NOT NULL,
  actor_kind     TEXT GENERATED ALWAYS AS (json_extract(actor, '$.kind')) STORED,
  actor_id       TEXT GENERATED ALWAYS AS (json_extract(actor, '$.id')) STORED,
  subject_kind   TEXT GENERATED ALWAYS AS (json_extract(subject, '$.kind')) STORED,
  subject_id     TEXT GENERATED ALWAYS AS (json_extract(subject, '$.id')) STORED,
  trace_id       TEXT GENERATED ALWAYS AS (json_extract(trace, '$.trace_id')) STORED,
  CHECK (json_type(refs) = 'array' AND json_array_length(refs) >= 1),
  CHECK (json_type(payload) = 'object'),
  CHECK (json_type(actor) = 'object'),
  CHECK (json_type(subject) = 'object'),
  CHECK (json_type(trace) = 'object'),
  CHECK (schema = 'sfevt@1'),
  CHECK (length(coalesce(json_extract(trace, '$.trace_id'), '')) > 0),
  CHECK (length(coalesce(json_extract(subject, '$.kind'), '')) > 0),
  CHECK (length(coalesce(json_extract(subject, '$.id'), '')) > 0)
);

CREATE TRIGGER trg_sf_events_no_update
BEFORE UPDATE ON sf_events
BEGIN
  SELECT RAISE(ABORT, 'SF_EVENTS_IMMUTABLE: sf_events is append-only');
END;

CREATE TRIGGER trg_sf_events_no_delete
BEFORE DELETE ON sf_events
BEGIN
  SELECT RAISE(ABORT, 'SF_EVENTS_IMMUTABLE: sf_events cannot be deleted');
END;

CREATE TABLE sf_event_refs (
  event_seq INTEGER NOT NULL,
  ref_kind  TEXT NOT NULL,
  ref_id    TEXT NOT NULL,
  PRIMARY KEY (event_seq, ref_kind, ref_id),
  FOREIGN KEY (event_seq) REFERENCES sf_events (seq)
);

CREATE INDEX idx_sf_event_refs_lookup ON sf_event_refs (ref_kind, ref_id, event_seq DESC);

CREATE TABLE sf_audit (
  audit_id    TEXT PRIMARY KEY,
  ts          TEXT NOT NULL,
  actor_kind  TEXT NOT NULL,
  actor_id    TEXT NOT NULL,
  action      TEXT NOT NULL,
  target_kind TEXT NOT NULL DEFAULT '',
  target_id   TEXT NOT NULL DEFAULT '',
  decision    TEXT NOT NULL CHECK (decision IN ('allow', 'deny')),
  reason      TEXT NOT NULL DEFAULT '',
  trace_id    TEXT NOT NULL,
  event_id    TEXT
);

CREATE TRIGGER trg_sf_audit_no_update
BEFORE UPDATE ON sf_audit
BEGIN
  SELECT RAISE(ABORT, 'SF_AUDIT_IMMUTABLE: sf_audit is append-only');
END;

CREATE TRIGGER trg_sf_audit_no_delete
BEFORE DELETE ON sf_audit
BEGIN
  SELECT RAISE(ABORT, 'SF_AUDIT_IMMUTABLE: sf_audit cannot be deleted');
END;

CREATE INDEX idx_sf_audit_ts ON sf_audit (ts DESC);

CREATE TABLE sf_policies (
  policy_id        TEXT PRIMARY KEY,
  subject_kind     TEXT NOT NULL CHECK (subject_kind IN ('principal', 'citizen', 'bot', 'worker', 'plugin', 'panel')),
  subject_id       TEXT NOT NULL,
  capability       TEXT NOT NULL,
  scope_kind       TEXT NOT NULL
                   CHECK (scope_kind IN ('project', 'stream', 'repo', 'worktree', 'doc', 'session',
                                         'memory_scope', 'channel', 'host', 'global')),
  scope_id         TEXT NOT NULL DEFAULT '*',
  effect           TEXT NOT NULL CHECK (effect IN ('allow', 'deny')),
  constraints_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(constraints_json)),
  granted_by       TEXT,
  granted_at       TEXT NOT NULL,
  expires_at       TEXT,
  revoked_at       TEXT,
  reason           TEXT
);

-- =============================================================================
-- 6. Decision Hub Approvals, AI Worker Queue, Attention & Runtime Support
-- =============================================================================

CREATE TABLE sf_approvals (
  approval_id           TEXT PRIMARY KEY,
  subject_kind          TEXT NOT NULL
                        CHECK (subject_kind IN ('assignment', 'report', 'publish', 'send',
                                                'merge', 'ops', 'memory', 'module', 'function',
                                                'pr_review', 'worktree_create', 'executor_outbound')),
  subject_id            TEXT NOT NULL,
  project_id            TEXT REFERENCES sf_projects (project_id),
  requested_by          TEXT NOT NULL,
  requested_at          TEXT NOT NULL,
  status                TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'withdrawn')),
  ready_state           TEXT NOT NULL DEFAULT 'brewing'
                        CHECK (ready_state IN ('brewing', 'ready', 'decided', 'archived')),
  story_card_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(story_card_json)),
  preflight_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(preflight_json)),
  cold_start_disclosure TEXT NOT NULL DEFAULT '',
  decided_by            TEXT,
  decided_at            TEXT,
  note                  TEXT NOT NULL DEFAULT '',
  expires_at            TEXT,
  subject_version       INTEGER
);

CREATE INDEX idx_sf_approvals_ready ON sf_approvals (ready_state, status, requested_at DESC);

CREATE TABLE sf_ai_budget (
  scope       TEXT PRIMARY KEY,
  limit_units INTEGER NOT NULL,
  updated_at  TEXT NOT NULL,
  CHECK (length(trim(scope)) > 0),
  CHECK (limit_units >= 0),
  CHECK (updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);

CREATE TABLE sf_deciders (
  decider_id  TEXT PRIMARY KEY,
  kind        TEXT NOT NULL,
  tier_tag    TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  target_ref  TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  CHECK (length(trim(kind)) > 0),
  CHECK (length(trim(tier_tag)) > 0),
  CHECK (target_kind IN ('model', 'impl')),
  CHECK (target_ref LIKE (target_kind || ':%')),
  CHECK (length(trim(target_ref)) > 0),
  CHECK (enabled IN (0, 1)),
  CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  CHECK (updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  CHECK (updated_at >= created_at)
);

CREATE TABLE sf_decider_calls (
  call_id       TEXT PRIMARY KEY,
  decided_kind  TEXT NOT NULL CHECK (decided_kind IN ('human', 'decider')),
  decided_by    TEXT NOT NULL CHECK (length(trim(decided_by)) > 0),
  decider_id    TEXT,
  target_kind   TEXT NOT NULL CHECK (length(trim(target_kind)) > 0),
  target_ref    TEXT NOT NULL CHECK (length(trim(target_ref)) > 0),
  decision      TEXT NOT NULL CHECK (length(trim(decision)) > 0),
  basis_ref     TEXT NOT NULL CHECK (length(trim(basis_ref)) > 0),
  evidence_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(evidence_json)),
  decided_at    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  CHECK ((decided_kind = 'decider' AND decider_id IS NOT NULL)
      OR (decided_kind = 'human'   AND decider_id IS NULL))
);

CREATE TABLE sf_ai_tasks (
  task_id         TEXT PRIMARY KEY,
  kind            TEXT NOT NULL,
  scope           TEXT NOT NULL,
  payload_json    TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  status          TEXT NOT NULL DEFAULT 'queued'
                  CHECK (status IN ('queued', 'running', 'parked', 'done', 'failed', 'expired')),
  estimate_units  INTEGER NOT NULL,
  actual_units    INTEGER,
  decider_id      TEXT REFERENCES sf_deciders (decider_id),
  target_kind     TEXT,
  target_ref      TEXT,
  park_reason     TEXT,
  parked_at       TEXT,
  started_at      TEXT,
  finished_at     TEXT,
  resolved_by     TEXT,
  resolved_at     TEXT,
  resolution      TEXT,
  resolution_note TEXT,
  result_json     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(result_json)),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  CHECK (length(trim(kind)) > 0),
  CHECK (length(trim(scope)) > 0),
  CHECK (estimate_units >= 1),
  CHECK (actual_units IS NULL OR actual_units >= 0),
  CHECK (status <> 'running'
         OR (decider_id IS NOT NULL AND target_kind IS NOT NULL
             AND target_ref IS NOT NULL AND started_at IS NOT NULL)),
  CHECK (target_kind IS NULL OR target_kind IN ('model', 'impl')),
  CHECK (target_ref IS NULL OR target_ref LIKE (target_kind || ':%')),
  CHECK (status <> 'parked' OR (parked_at IS NOT NULL AND length(trim(park_reason)) > 0)),
  CHECK (status NOT IN ('done', 'failed', 'expired') OR finished_at IS NOT NULL),
  CHECK (actual_units IS NULL OR finished_at IS NOT NULL),
  CHECK ((resolved_at IS NULL) = (resolved_by IS NULL)),
  CHECK ((resolution IS NULL) = (resolved_at IS NULL)),
  CHECK (resolution IS NULL OR resolution IN ('unparked', 'retried', 'expired')),
  CHECK (resolution IS NULL OR resolution <> 'unparked'
         OR (resolution_note IS NOT NULL AND length(trim(resolution_note)) > 0)),
  CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  CHECK (updated_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  CHECK (started_at IS NULL OR started_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  CHECK (finished_at IS NULL OR finished_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  CHECK (parked_at IS NULL OR parked_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  CHECK (resolved_at IS NULL OR resolved_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  CHECK (updated_at >= created_at)
);

CREATE TABLE sf_ai_pending (
  pending_id  TEXT PRIMARY KEY,
  task_id     TEXT NOT NULL REFERENCES sf_ai_tasks (task_id),
  kind        TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json)),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dropped')),
  created_at  TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT,
  resolution  TEXT,
  CHECK (length(trim(kind)) > 0),
  CHECK (length(trim(reason_code)) > 0),
  CHECK (status = 'open' OR resolved_at IS NOT NULL),
  CHECK (status <> 'open' OR resolved_at IS NULL),
  CHECK (status <> 'open' OR resolved_by IS NULL),
  CHECK (created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'),
  CHECK (resolved_at IS NULL OR resolved_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z')
);

CREATE TABLE sf_attention (
  attention_id  TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('stuck', 'ready', 'done', 'review', 'approval', 'alert', 'digest')),
  target_kind   TEXT NOT NULL CHECK (target_kind IN ('human', 'bot', 'router', 'session', 'panel')),
  target_id     TEXT NOT NULL CHECK (length(target_id) > 0),
  source_kind   TEXT NOT NULL DEFAULT 'source',
  source_id     TEXT NOT NULL DEFAULT '',
  project_id    TEXT REFERENCES sf_projects (project_id),
  priority      INTEGER NOT NULL DEFAULT 100,
  status        TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open', 'delivered', 'acked', 'snoozed',
                                  'dismissed', 'escalated', 'expired', 'suppressed')),
  delivery_mode TEXT NOT NULL DEFAULT 'immediate'
                CHECK (delivery_mode IN ('immediate', 'digest', 'silent')),
  reason        TEXT NOT NULL DEFAULT '',
  dedup_key     TEXT NOT NULL,
  dedup_count   INTEGER NOT NULL DEFAULT 1 CHECK (dedup_count >= 1),
  topic_key     TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  due_at        TEXT,
  delivered_at  TEXT,
  acked_at      TEXT,
  expires_at    TEXT,
  digest_id     TEXT
);

CREATE TABLE sf_attention_states (
  target_kind            TEXT NOT NULL,
  target_id              TEXT NOT NULL,
  topic_key              TEXT NOT NULL,
  consecutive_dismissals INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_dismissals >= 0),
  last_dismissed_at      TEXT,
  downgrade_level        INTEGER NOT NULL DEFAULT 0 CHECK (downgrade_level BETWEEN 0 AND 2),
  updated_at             TEXT NOT NULL,
  PRIMARY KEY (target_kind, target_id, topic_key)
);

CREATE TABLE sf_destructive_intents (
  intent_id    TEXT PRIMARY KEY,
  action       TEXT NOT NULL CHECK (action IN ('memory.forget')),
  subject_kind TEXT NOT NULL CHECK (subject_kind IN ('memory')),
  subject_id   TEXT NOT NULL CHECK (length(subject_id) > 0),
  scope_kind   TEXT NOT NULL DEFAULT ''
               CHECK (scope_kind = '' OR scope_kind IN ('project', 'role', 'bot', 'session')),
  scope_id     TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT ''
               CHECK (content_hash = '' OR length(content_hash) = 64),
  token        TEXT NOT NULL CHECK (length(token) = 32),
  phase        TEXT NOT NULL DEFAULT 'pending' CHECK (phase IN ('pending', 'deleted', 'failed')),
  reason       TEXT NOT NULL DEFAULT '',
  requested_by TEXT NOT NULL CHECK (length(requested_by) > 0),
  approved_by  TEXT NOT NULL DEFAULT '',
  error_code   TEXT NOT NULL DEFAULT '',
  recorded_at  TEXT NOT NULL,
  settled_at   TEXT,
  CHECK ((phase = 'pending') = (settled_at IS NULL)),
  CHECK (phase <> 'failed' OR length(error_code) > 0),
  CHECK (phase <> 'pending' OR length(error_code) = 0)
);

CREATE TABLE sf_leases (
  lease_id        TEXT PRIMARY KEY,
  bot_id          TEXT NOT NULL REFERENCES sf_bots (bot_id),
  session_uid     TEXT NOT NULL REFERENCES sf_sessions (session_uid),
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'expired', 'revoked')),
  acquired_at     TEXT NOT NULL,
  renewed_at      TEXT,
  expires_at      TEXT NOT NULL,
  max_expires_at  TEXT NOT NULL,
  released_at     TEXT,
  release_reason  TEXT,
  holder_pid      INTEGER,
  terminate_state TEXT NOT NULL DEFAULT 'unknown' CHECK (terminate_state IN ('unknown', 'native', 'unsupported'))
);

CREATE TABLE sf_host_capabilities (
  host          TEXT NOT NULL,
  capability    TEXT NOT NULL,
  support       TEXT NOT NULL
                CHECK (support IN ('native', 'cooperative', 'observe', 'fallback', 'unsupported', 'unknown')),
  evidence_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(evidence_json)),
  probe_version TEXT NOT NULL,
  probed_at     TEXT NOT NULL,
  PRIMARY KEY (host, capability)
);

CREATE TABLE sf_idempotency (
  key             TEXT PRIMARY KEY,
  endpoint        TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  response_digest TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  expires_at      TEXT
);

CREATE TABLE sf_memory_refs (
  memory_id    TEXT PRIMARY KEY,
  scope_kind   TEXT NOT NULL CHECK (scope_kind IN ('project', 'role', 'bot', 'session')),
  scope_id     TEXT NOT NULL,
  kind         TEXT NOT NULL,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  status       TEXT NOT NULL DEFAULT 'active',
  created_at   TEXT NOT NULL
);

INSERT OR IGNORE INTO sf_meta (key, value, updated_at) VALUES
  ('schema_edition', 'v2.1-unified', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('ontology', 'bot-x-function', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
