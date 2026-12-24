-- K7 交接事实回执链（SQL 草案，非正式迁移；PM 集成时统一转正）
-- 只做加法，不改旧表。三张表：回执主表、只增阶段事件表、新版本关联表。

CREATE TABLE IF NOT EXISTS sf_handoff_receipts (
  handoff_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  source_session_uid TEXT,
  source_label TEXT,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('session', 'peer', 'cross_tool', 'draft')),
  target_ref TEXT NOT NULL,
  excerpt_text TEXT NOT NULL,
  note TEXT,
  stage TEXT NOT NULL DEFAULT 'drafted' CHECK (stage IN ('drafted', 'delivered', 'acknowledged', 'settled')),
  origin_actor TEXT NOT NULL,
  on_behalf_of TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  delegation_ref TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  delivered_at TEXT,
  acknowledged_at TEXT,
  settled_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sf_handoff_receipts_target
  ON sf_handoff_receipts (target_kind, target_ref);
CREATE INDEX IF NOT EXISTS idx_sf_handoff_receipts_stage
  ON sf_handoff_receipts (stage, updated_at);
CREATE INDEX IF NOT EXISTS idx_sf_handoff_receipts_source
  ON sf_handoff_receipts (source_session_uid);

CREATE TABLE IF NOT EXISTS sf_handoff_receipt_events (
  event_id TEXT PRIMARY KEY,
  handoff_id TEXT NOT NULL REFERENCES sf_handoff_receipts (handoff_id),
  from_stage TEXT,
  to_stage TEXT NOT NULL,
  actor TEXT NOT NULL,
  evidence_ref TEXT,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sf_handoff_receipt_events_handoff
  ON sf_handoff_receipt_events (handoff_id, created_at);

CREATE TRIGGER IF NOT EXISTS trg_sf_handoff_receipt_events_no_update
BEFORE UPDATE ON sf_handoff_receipt_events
BEGIN
  SELECT RAISE(ABORT, 'HANDOFF_EVENT_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_sf_handoff_receipt_events_no_delete
BEFORE DELETE ON sf_handoff_receipt_events
BEGIN
  SELECT RAISE(ABORT, 'HANDOFF_EVENT_IMMUTABLE');
END;

CREATE TABLE IF NOT EXISTS sf_handoff_version_links (
  link_id TEXT PRIMARY KEY,
  handoff_id TEXT NOT NULL REFERENCES sf_handoff_receipts (handoff_id),
  version_id TEXT NOT NULL,
  artifact_id TEXT,
  evidence_ref TEXT,
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (handoff_id, version_id)
);

CREATE INDEX IF NOT EXISTS idx_sf_handoff_version_links_handoff
  ON sf_handoff_version_links (handoff_id, created_at);
