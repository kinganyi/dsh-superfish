-- Sidebar rail (右侧栏「SuperFish 项目助手」) R1 migration handoff draft.
-- PM 集成窗口转正为正式迁移 0080_v95_sidebar_session_notes.sql。
-- Test fixtures execute this file after ensureMigrations(control); runtime never auto-creates tables.

CREATE TABLE IF NOT EXISTS sf_rail_session_notes (
  note_id            TEXT PRIMARY KEY,
  session_uid        TEXT NOT NULL,
  project_id         TEXT,
  title              TEXT NOT NULL,
  body               TEXT NOT NULL,
  color              TEXT,
  pinned             INTEGER NOT NULL DEFAULT 0,
  done               INTEGER NOT NULL DEFAULT 0,
  share_with_bot     INTEGER NOT NULL DEFAULT 0,
  library_item_id    TEXT,
  base_revision      INTEGER NOT NULL DEFAULT 1,
  deleted_at         TEXT,
  last_sent_at       TEXT,
  last_sent_status   TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sf_rail_notes_session
  ON sf_rail_session_notes (session_uid, deleted_at, pinned);

CREATE INDEX IF NOT EXISTS idx_sf_rail_notes_project
  ON sf_rail_session_notes (project_id, deleted_at);

-- 引用篮投递回执：request_id 主键 = 服务端原子占位/幂等去重（重启不重复发）。
-- result_status: delivering=已占位投递中 | queued=已投递到队列 | failed=投递失败 |
-- delivery_unknown=占位超时（进程中断），绝不自动重投，仅提示人工确认后换新 requestId。
CREATE TABLE IF NOT EXISTS sf_rail_delivery_receipts (
  request_id         TEXT PRIMARY KEY,
  from_session_uid   TEXT,
  target_session_uid TEXT NOT NULL,
  item_count         INTEGER NOT NULL DEFAULT 0,
  result_status      TEXT NOT NULL CHECK (result_status IN ('delivering', 'queued', 'failed', 'delivery_unknown')),
  message            TEXT NOT NULL DEFAULT '',
  result_json        TEXT NOT NULL DEFAULT '{}',
  claim_token        TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sf_rail_delivery_target
  ON sf_rail_delivery_receipts (target_session_uid, created_at DESC);
