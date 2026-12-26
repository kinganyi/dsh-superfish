-- Stage N1/W1-B: immutable artifact snapshot ledger and annotation review schema for control v94.
-- Promoted from the W1-B artifact ledger runtime DDL as static SQL; fresh control databases create both tables here.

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
  verdict TEXT NOT NULL DEFAULT 'pending' CHECK(verdict IN ('pending','confirmed','rejected','iterate','adopted')),
  verdict_note TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  attribution_json TEXT CHECK(attribution_json IS NULL OR json_type(attribution_json)='object'),
  adopted_in_delivery_id TEXT REFERENCES sf_outcome_deliveries(delivery_id),
  FOREIGN KEY(delivery_id,snapshot_sha256) REFERENCES sf_artifact_snapshots(delivery_id,snapshot_sha256) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sf_artifact_notes ON sf_artifact_annotations(delivery_id,created_at);
CREATE INDEX IF NOT EXISTS idx_sf_artifact_adoptions ON sf_artifact_annotations(adopted_in_delivery_id) WHERE adopted_in_delivery_id IS NOT NULL;
