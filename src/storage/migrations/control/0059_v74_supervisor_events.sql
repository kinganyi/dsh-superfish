-- Leadership changes have a NULL unit_id; retain the audit trail independently of unit lifetime.
CREATE TABLE IF NOT EXISTS sf_sup_events (
  event_id TEXT PRIMARY KEY NOT NULL,
  unit_id TEXT,
  kind TEXT NOT NULL,
  detail_json TEXT CHECK (detail_json IS NULL OR json_valid(detail_json)),
  actor TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sf_sup_events_unit_time ON sf_sup_events(unit_id, created_at);
CREATE INDEX IF NOT EXISTS sf_sup_events_kind_time ON sf_sup_events(kind, created_at);