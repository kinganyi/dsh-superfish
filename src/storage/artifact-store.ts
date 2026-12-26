/**
 * SAMPLE-1 (WP5) artifact review sample tables.
 *
 * Table prefix `sf_art_v3_` is reserved for this sample slice only and does not collide
 * with the formal control migrations 0001..0051. `ensureArtifactSampleSchema(db)` is
 * idempotent (`CREATE TABLE IF NOT EXISTS`) and is called by sandbox tests / preview
 * after `ensureMigrations(db, "control")`.
 */
import type { GovernanceAuditEntry } from "../domain/governance-kernel.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export const ARTIFACT_SAMPLE_SCHEMA_VERSION = "sf-art-v3-sample-1";

export const ARTIFACT_SAMPLE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sf_art_v3_projects (
  project_key TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal_text TEXT NOT NULL,
  progress_text TEXT NOT NULL,
  progress_hint TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_art_v3_streams (
  stream_id TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  name TEXT NOT NULL,
  lead_name TEXT NOT NULL,
  progress_text TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_art_v3_streams_project
  ON sf_art_v3_streams (project_key, sort_order);

CREATE TABLE IF NOT EXISTS sf_art_v3_sessions (
  session_uid TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  stream_id TEXT NOT NULL,
  title TEXT NOT NULL,
  role_label TEXT NOT NULL,
  device_agent_label TEXT NOT NULL,
  last_active_text TEXT NOT NULL,
  doing_text TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_art_v3_sessions_stream
  ON sf_art_v3_sessions (stream_id, sort_order);

CREATE TABLE IF NOT EXISTS sf_art_v3_krs (
  kr_id TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('video','xlsx','markdown','image','zip_pdf','archive')),
  status TEXT NOT NULL CHECK (status IN ('pending_acceptance','accepted','rejected','delivered','removed')),
  stream_id TEXT NOT NULL,
  owner_agent_name TEXT NOT NULL,
  current_version_id TEXT NOT NULL,
  thumbnail_url TEXT,
  summary_text TEXT NOT NULL DEFAULT '',
  reject_reason TEXT,
  accepted_actor TEXT,
  accepted_at TEXT,
  accepted_comment TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  removed_at TEXT,
  edited_by_user INTEGER NOT NULL DEFAULT 0 CHECK (edited_by_user IN (0,1)),
  source_label TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_art_v3_krs_project
  ON sf_art_v3_krs (project_key, sort_order);
CREATE INDEX IF NOT EXISTS idx_sf_art_v3_krs_removed
  ON sf_art_v3_krs (project_key, removed_at);

CREATE TABLE IF NOT EXISTS sf_art_v3_versions (
  version_id TEXT PRIMARY KEY,
  kr_id TEXT NOT NULL,
  label TEXT NOT NULL,
  snapshot_url TEXT NOT NULL DEFAULT '',
  poster_url TEXT,
  created_at TEXT NOT NULL,
  change_note TEXT NOT NULL DEFAULT '',
  author_claim_resolved INTEGER,
  author_claim_total INTEGER,
  sort_order INTEGER NOT NULL DEFAULT 0,
  content_sha256 TEXT,
  markdown_text TEXT,
  sheets_json TEXT,
  zip_tree_json TEXT,
  extra_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_sf_art_v3_versions_kr
  ON sf_art_v3_versions (kr_id, sort_order);

CREATE TABLE IF NOT EXISTS sf_art_v3_annotations (
  annotation_id TEXT PRIMARY KEY,
  kr_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('time','range','point','text')),
  start_sec REAL,
  end_sec REAL,
  region_json TEXT,
  sheet TEXT,
  cell TEXT,
  author TEXT NOT NULL DEFAULT 'owner',
  body TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  verified_by_owner INTEGER NOT NULL DEFAULT 0 CHECK (verified_by_owner IN (0,1)),
  owner_verdict TEXT CHECK (owner_verdict IS NULL OR owner_verdict IN ('confirmed','rejected')),
  verdict_note TEXT,
  author_claim TEXT CHECK (author_claim IS NULL OR author_claim IN ('declared_done','open')),
  sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sf_art_v3_annotations_version
  ON sf_art_v3_annotations (kr_id, version_id, sort_order);

CREATE TABLE IF NOT EXISTS sf_art_v3_compares (
  compare_id TEXT PRIMARY KEY,
  kr_id TEXT NOT NULL,
  from_version_id TEXT NOT NULL,
  to_version_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sf_art_v3_compares_to
  ON sf_art_v3_compares (kr_id, to_version_id);

CREATE TABLE IF NOT EXISTS sf_art_v3_edits (
  edit_id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL,
  kr_id TEXT,
  previous_sha256 TEXT,
  new_sha256 TEXT NOT NULL,
  content TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'owner',
  source_label TEXT NOT NULL DEFAULT '由你手动编辑',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_art_v3_edits_entry
  ON sf_art_v3_edits (entry_id, created_at);

CREATE TABLE IF NOT EXISTS sf_art_v3_assets (
  entry_id TEXT PRIMARY KEY,
  project_key TEXT NOT NULL,
  file_name TEXT NOT NULL,
  relative_dir TEXT NOT NULL,
  workspace_label TEXT NOT NULL,
  size_text TEXT NOT NULL,
  edited_by_user INTEGER NOT NULL DEFAULT 0 CHECK (edited_by_user IN (0,1)),
  content_text TEXT,
  content_sha256 TEXT,
  kr_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_art_v3_assets_project
  ON sf_art_v3_assets (project_key, sort_order);

CREATE TABLE IF NOT EXISTS sf_art_v3_removed (
  removal_id INTEGER PRIMARY KEY AUTOINCREMENT,
  kr_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  removed_at TEXT NOT NULL,
  restored_at TEXT,
  actor TEXT NOT NULL DEFAULT 'owner'
);
CREATE INDEX IF NOT EXISTS idx_sf_art_v3_removed_kr
  ON sf_art_v3_removed (kr_id, removal_id);

CREATE TABLE IF NOT EXISTS sf_art_v3_delivery_receipts (
  receipt_id TEXT PRIMARY KEY,
  kr_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  decision TEXT NOT NULL,
  delivery_state TEXT NOT NULL CHECK (delivery_state IN ('host_queued','queued')),
  message TEXT NOT NULL,
  reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_art_v3_delivery_receipts_kr
  ON sf_art_v3_delivery_receipts (kr_id, created_at);

CREATE TABLE IF NOT EXISTS sf_art_v3_library_drafts (
  draft_id TEXT PRIMARY KEY,
  kr_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending')),
  message TEXT NOT NULL,
  open_library_url TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sf_art_v3_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export function ensureArtifactSampleSchema(db: SqlDatabase): void {
  db.exec(ARTIFACT_SAMPLE_SCHEMA_SQL);
}

export const ARTIFACT_SAMPLE_TABLES = [
  "sf_art_v3_projects",
  "sf_art_v3_streams",
  "sf_art_v3_sessions",
  "sf_art_v3_krs",
  "sf_art_v3_versions",
  "sf_art_v3_annotations",
  "sf_art_v3_compares",
  "sf_art_v3_edits",
  "sf_art_v3_assets",
  "sf_art_v3_removed",
  "sf_art_v3_delivery_receipts",
  "sf_art_v3_library_drafts",
  "sf_art_v3_meta",
] as const;

/** Truncate all sample tables (used by seedSample1Preview for a deterministic re-seed). */
export function clearArtifactSampleTables(db: SqlDatabase): void {
  for (const table of [...ARTIFACT_SAMPLE_TABLES].reverse()) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec("DELETE FROM sqlite_sequence WHERE name = 'sf_art_v3_removed'");
}

/** Migration candidate for the N1 spine. Install explicitly after control 0076;
 * never run DDL on a read request or while seeding the isolated sample. */
const annotationFields = {
  verdict: "TEXT NOT NULL DEFAULT 'pending' CHECK(verdict IN ('pending','confirmed','rejected','iterate','adopted'))",
  verdict_note: "TEXT", reviewed_by: "TEXT", reviewed_at: "TEXT",
  attribution_json: "TEXT CHECK(attribution_json IS NULL OR json_type(attribution_json)='object')",
  adopted_in_delivery_id: "TEXT REFERENCES sf_outcome_deliveries(delivery_id)",
};

export const ARTIFACT_LEDGER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sf_artifact_snapshots (
  delivery_id TEXT PRIMARY KEY NOT NULL REFERENCES sf_outcome_deliveries(delivery_id) ON DELETE CASCADE,
  blob_path TEXT NOT NULL,
  original_sha256 TEXT NOT NULL,
  snapshot_sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  mtime_ms REAL NOT NULL,
  summary_json TEXT NOT NULL CHECK (json_valid(summary_json)),
  CHECK (length(snapshot_sha256)=64 AND snapshot_sha256 NOT GLOB '*[^0-9a-f]*'
         AND original_sha256=snapshot_sha256),
  CHECK (blob_path='artifacts/blobs/' || substr(snapshot_sha256,1,2) || '/' || snapshot_sha256),
  UNIQUE(delivery_id,snapshot_sha256)
);
CREATE INDEX IF NOT EXISTS idx_sf_artifact_digest ON sf_artifact_snapshots(snapshot_sha256,delivery_id);
CREATE TRIGGER IF NOT EXISTS trg_sf_snapshot_immutable BEFORE UPDATE ON sf_artifact_snapshots
BEGIN SELECT RAISE(ABORT, 'Immutable artifact version'); END;
CREATE TRIGGER IF NOT EXISTS trg_sf_snapshot_no_replace BEFORE INSERT ON sf_artifact_snapshots
WHEN EXISTS(SELECT 1 FROM sf_artifact_snapshots WHERE delivery_id=NEW.delivery_id)
BEGIN SELECT RAISE(ABORT, 'Immutable artifact version'); END;
CREATE TRIGGER IF NOT EXISTS trg_sf_snapshot_no_delete BEFORE DELETE ON sf_artifact_snapshots
WHEN EXISTS(SELECT 1 FROM sf_outcome_deliveries WHERE delivery_id=OLD.delivery_id)
BEGIN SELECT RAISE(ABORT, 'Immutable artifact version'); END;
CREATE TABLE IF NOT EXISTS sf_artifact_annotations (
  annotation_id TEXT PRIMARY KEY NOT NULL,
  delivery_id TEXT NOT NULL,
  snapshot_sha256 TEXT NOT NULL,
  anchor_json TEXT NOT NULL CHECK (json_valid(anchor_json)),
  body TEXT NOT NULL,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  ${Object.entries(annotationFields).map(([name, definition]) => `${name} ${definition}`).join(",\n  ")},
  FOREIGN KEY(delivery_id,snapshot_sha256) REFERENCES sf_artifact_snapshots(delivery_id,snapshot_sha256) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sf_artifact_notes ON sf_artifact_annotations(delivery_id,created_at);
`;

export function ensureArtifactLedgerSchema(db: SqlDatabase): void {
  inImmediateTx(db, () => {
    db.exec(ARTIFACT_LEDGER_SCHEMA_SQL);
    const fields = new Set(db.prepare("PRAGMA table_info(sf_artifact_annotations)").all().map(row => row.name));
    for (const [name, definition] of Object.entries(annotationFields)) {
      if (!fields.has(name)) db.exec(`ALTER TABLE sf_artifact_annotations ADD COLUMN ${name} ${definition}`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_sf_artifact_adoptions ON sf_artifact_annotations(adopted_in_delivery_id)
      WHERE adopted_in_delivery_id IS NOT NULL`);
  });
}

/** Same control connection as the annotation write. Never copy review or artifact text into audit. */
export function appendAnnotationAudit(db: SqlDatabase, entry: GovernanceAuditEntry) {
  const auditId = nextId("audit");
  db.prepare(`INSERT INTO sf_audit(audit_id,ts,actor_kind,actor_id,action,target_kind,target_id,
    decision,reason,trace_id,on_behalf_of,recorded_by,delegation_ref) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(auditId, nowIso(), entry.actorKind, entry.actorId, entry.action, entry.targetKind, entry.targetId,
      entry.decision, entry.reason, entry.traceId, entry.onBehalfOf ?? null, entry.recordedBy, entry.delegationRef ?? null);
  return { auditId };
}
