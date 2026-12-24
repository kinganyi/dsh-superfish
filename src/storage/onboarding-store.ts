/**
 * Sample 3 (One Self home / cold-start A / cold-start B) persisted ledger schema.
 *
 * `ensureSelfAndOnboardingSchema(db)` is the single idempotent entry for every new
 * `sf_os_*` / `sf_ob3_*` / `sf_ingest_*` table. It only runs `CREATE ... IF NOT EXISTS`
 * statements and is safe to call after `ensureMigrations(db, "control")` on a fresh DB.
 * The matching formal migration draft lives in `migration-handoff/wp10/`.
 */
import type { SqlDatabase } from "./sqlite-engine.ts";

export const SELF_ONBOARDING_SCHEMA_SQL = `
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
`;

export function ensureSelfAndOnboardingSchema(db: SqlDatabase): void {
  db.exec(SELF_ONBOARDING_SCHEMA_SQL);
  db.exec("INSERT OR IGNORE INTO sf_os_self_settings (id, keep_main_chat_clean, record_to_memory, updated_at) VALUES (1, 1, 1, '1970-01-01T00:00:00.000Z')");
  db.exec("INSERT OR IGNORE INTO sf_os_counters (counter_key, counter_value) VALUES ('temp_session_created', 0)");
}

export interface CreatedProjectRow {
  readonly projectKey: string;
  readonly batchId: string;
  readonly draftId: string | null;
  readonly title: string;
  readonly goalText: string;
  readonly openUrl: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

export function listCreatedProjects(db: SqlDatabase, batchId?: string): CreatedProjectRow[] {
  const rows = batchId
    ? db.prepare("SELECT * FROM sf_ob3_created_projects WHERE batch_id = ? ORDER BY project_key").all(batchId)
    : db.prepare("SELECT * FROM sf_ob3_created_projects ORDER BY project_key").all();
  return rows.map((row) => ({
    projectKey: asString(row.project_key),
    batchId: asString(row.batch_id),
    draftId: row.draft_id === null || row.draft_id === undefined ? null : asString(row.draft_id),
    title: asString(row.title),
    goalText: asString(row.goal_text),
    openUrl: asString(row.open_url),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
  }));
}

export function getCreatedProject(db: SqlDatabase, projectKey: string): CreatedProjectRow | null {
  const rows = listCreatedProjects(db).filter((p) => p.projectKey === projectKey);
  return rows.length > 0 ? rows[0]! : null;
}

export function listCreatedWorklines(db: SqlDatabase, projectKey: string): Array<{ worklineId: string; name: string; ordinal: number }> {
  const rows = db.prepare("SELECT * FROM sf_ob3_created_worklines WHERE project_key = ? ORDER BY ordinal, workline_id").all(projectKey);
  return rows.map((row) => ({ worklineId: asString(row.workline_id), name: asString(row.name), ordinal: Number(row.ordinal ?? 0) }));
}

export function listCreatedSessionAssignments(db: SqlDatabase, projectKey: string): Array<{ assignmentId: string; sessionId: string; title: string }> {
  const rows = db.prepare("SELECT * FROM sf_ob3_created_session_assignments WHERE project_key = ? ORDER BY assignment_id").all(projectKey);
  return rows.map((row) => ({ assignmentId: asString(row.assignment_id), sessionId: asString(row.session_id), title: asString(row.title) }));
}

/**
 * Test helper: simulate the user manually editing a field of a committed preview project.
 * The rollback fingerprint compares content fields (title/goal_text), so such an edit must
 * cause the whole project subtree to be preserved instead of deleted.
 */
export function updateCreatedProjectField(
  db: SqlDatabase,
  projectKey: string,
  field: "title" | "goalText" | "goal_text" | "goal" | "name",
  value: string,
): boolean {
  const column = field === "title" || field === "name" ? "title" : "goal_text";
  const res = db.prepare(`UPDATE sf_ob3_created_projects SET ${column} = ?, updated_at = ? WHERE project_key = ?`)
    .run(value, new Date().toISOString(), projectKey);
  return Number(res.changes) > 0;
}

export function listIngestedDocs(db: SqlDatabase, importBatch?: string): Record<string, unknown>[] {
  return importBatch
    ? db.prepare("SELECT * FROM sf_ob3_ingested_docs WHERE import_batch = ? ORDER BY doc_id").all(importBatch)
    : db.prepare("SELECT * FROM sf_ob3_ingested_docs ORDER BY doc_id").all();
}

export function listIngestedMemories(db: SqlDatabase, importBatch?: string): Record<string, unknown>[] {
  return importBatch
    ? db.prepare("SELECT * FROM sf_ob3_ingested_memories WHERE import_batch = ? ORDER BY memory_id").all(importBatch)
    : db.prepare("SELECT * FROM sf_ob3_ingested_memories ORDER BY memory_id").all();
}

export function getOneSelfTempSessionCount(db: SqlDatabase): number {
  const row = db.prepare("SELECT counter_value FROM sf_os_counters WHERE counter_key = 'temp_session_created'").get();
  return Number(row?.counter_value ?? 0);
}
