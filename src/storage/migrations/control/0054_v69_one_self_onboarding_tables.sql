-- Sample 3 One Self home / cold-start A / cold-start B schema draft
-- Apply after control migrations 0001..0051. Mirrors ensureSelfAndOnboardingSchema(db).
CREATE TABLE IF NOT EXISTS sf_os_home_inbox (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  summary_text TEXT NOT NULL,
  source_label TEXT NOT NULL,
  grant_detail_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  decision TEXT,
  audit_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_sf_os_home_inbox_kind ON sf_os_home_inbox(kind, status, sort_order);

CREATE TABLE IF NOT EXISTS sf_os_audit_log (
  audit_id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  category TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT,
  actor TEXT NOT NULL,
  on_behalf_of TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  delegation_ref TEXT NOT NULL,
  detail_json TEXT
);

CREATE TABLE IF NOT EXISTS sf_os_main_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE,
  turn_id TEXT,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  card_id TEXT,
  created_at TEXT NOT NULL,
  meta_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_sf_os_main_messages_turn ON sf_os_main_messages(turn_id);

CREATE TABLE IF NOT EXISTS sf_os_chat_turns (
  turn_id TEXT PRIMARY KEY,
  user_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  card_id TEXT,
  proposal_id TEXT,
  demo_mode_label TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_os_inline_cards (
  card_id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  title TEXT NOT NULL,
  action_human_text TEXT NOT NULL,
  reason_text TEXT NOT NULL,
  impact_text TEXT NOT NULL,
  target_name TEXT NOT NULL,
  target_desc TEXT NOT NULL,
  options_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS sf_os_self_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  keep_main_chat_clean INTEGER NOT NULL DEFAULT 1,
  record_to_memory INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_os_portable_messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source_json TEXT,
  merged_to_main INTEGER NOT NULL DEFAULT 0,
  merged_at TEXT
);

CREATE TABLE IF NOT EXISTS sf_os_portable_merge_log (
  merge_id TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  message_ids_json TEXT NOT NULL,
  main_message_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_os_proposals (
  proposal_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL DEFAULT 'proposed',
  habit_text TEXT NOT NULL,
  evidence_quote TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'proposed',
  created_at TEXT NOT NULL,
  decided_at TEXT,
  edited_text TEXT,
  decision_action TEXT
);

CREATE TABLE IF NOT EXISTS sf_os_counters (
  counter_key TEXT PRIMARY KEY,
  counter_value INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_os_pinned_projects (
  project_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  pending_count INTEGER NOT NULL,
  latest_artifact_name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_ob3_scan_runs (
  run_id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  state TEXT NOT NULL,
  total_main_count INTEGER NOT NULL DEFAULT 0,
  scanned_main_count INTEGER NOT NULL DEFAULT 0,
  skipped_subagent_count INTEGER NOT NULL DEFAULT 0,
  skipped_loop_count INTEGER NOT NULL DEFAULT 0,
  bubbles_json TEXT NOT NULL DEFAULT '[]',
  sessions_json TEXT NOT NULL DEFAULT '[]',
  redacted_count INTEGER NOT NULL DEFAULT 0,
  filtered_percent_text TEXT NOT NULL DEFAULT '0%',
  error_text TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS sf_ob3_drafts (
  draft_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  goal_text TEXT NOT NULL,
  selected INTEGER NOT NULL DEFAULT 1,
  worklines_json TEXT NOT NULL DEFAULT '[]',
  recommended_bots_json TEXT NOT NULL DEFAULT '[]',
  sessions_json TEXT NOT NULL DEFAULT '[]',
  overlap_hint TEXT,
  merged_from_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS sf_ob3_commit_batches (
  batch_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  actor TEXT NOT NULL,
  on_behalf_of TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  delegation_ref TEXT NOT NULL,
  proposed_by_kind TEXT NOT NULL DEFAULT 'bot',
  removed_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_ob3_commit_items (
  item_id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  label TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  snapshot_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  rolled_at TEXT
);

CREATE TABLE IF NOT EXISTS sf_ob3_created_projects (
  project_key TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  draft_id TEXT,
  title TEXT NOT NULL,
  goal_text TEXT NOT NULL,
  open_url TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_ob3_created_worklines (
  workline_id TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  name TEXT NOT NULL,
  ordinal INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_ob3_created_session_assignments (
  assignment_id TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  title TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_ob3_audit_log (
  audit_id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT,
  actor TEXT NOT NULL,
  on_behalf_of TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  delegation_ref TEXT NOT NULL,
  detail_json TEXT
);

CREATE TABLE IF NOT EXISTS sf_ingest_runs (
  run_id TEXT PRIMARY KEY,
  client_request_id TEXT UNIQUE,
  directory_name TEXT NOT NULL,
  directory_path TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  total_files INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  pending_files INTEGER NOT NULL DEFAULT 0,
  slices_json TEXT NOT NULL DEFAULT '[]',
  used_tokens INTEGER NOT NULL DEFAULT 0,
  max_tokens INTEGER NOT NULL DEFAULT 100000,
  notes_json TEXT NOT NULL DEFAULT '[]',
  memory_json TEXT NOT NULL DEFAULT '[]',
  privacy_json TEXT NOT NULL DEFAULT '{}',
  import_batch_id TEXT,
  imported_docs_count INTEGER NOT NULL DEFAULT 0,
  imported_memory_count INTEGER NOT NULL DEFAULT 0,
  stage_label TEXT NOT NULL DEFAULT '',
  processed_count INTEGER NOT NULL DEFAULT 0,
  progress_percent INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sf_ob3_ingested_docs (
  doc_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  import_batch TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  source_file TEXT NOT NULL,
  source_excerpt TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  folder TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  removed_at TEXT
);

CREATE TABLE IF NOT EXISTS sf_ob3_ingested_memories (
  memory_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  import_batch TEXT NOT NULL,
  text TEXT NOT NULL,
  scope_label TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  removed_at TEXT
);
