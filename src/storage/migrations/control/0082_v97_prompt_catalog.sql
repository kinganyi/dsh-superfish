-- Owner-facing prompt organization only. No new BOT, sync or send permissions.
ALTER TABLE sf_rail_session_notes ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE sf_rail_session_notes ADD COLUMN cross_project INTEGER NOT NULL DEFAULT 0 CHECK(cross_project IN (0,1));
CREATE INDEX idx_sf_rail_notes_catalog ON sf_rail_session_notes(cross_project, deleted_at) WHERE cross_project=1;
