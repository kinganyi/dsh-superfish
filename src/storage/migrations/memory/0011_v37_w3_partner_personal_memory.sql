-- W3 伙伴 BOT 页深化 · 第 ③ 类「TA 在该项目中的个人项目记忆」桶归属（memory v10 -> v11）
-- 记忆本体仍存 mem_entries（scope_kind='bot' + scope_id=botId，经 engine.writeMemory 正式创建），
-- 本表只记录「某 BOT 在某项目中的个人项目记忆桶归属」，不改 mem_entries 表结构。

CREATE TABLE IF NOT EXISTS sf_bot_project_personal_memory (
  id         TEXT PRIMARY KEY CHECK (length(id) > 0),
  bot_id     TEXT NOT NULL CHECK (length(bot_id) > 0),
  project_id TEXT NOT NULL CHECK (length(project_id) > 0),
  memory_id  TEXT NOT NULL UNIQUE REFERENCES mem_entries (entry_id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  UNIQUE (bot_id, project_id, memory_id)
);

CREATE INDEX IF NOT EXISTS idx_sf_bot_project_personal_memory_bot_project
  ON sf_bot_project_personal_memory (bot_id, project_id);

CREATE INDEX IF NOT EXISTS idx_sf_bot_project_personal_memory_memory
  ON sf_bot_project_personal_memory (memory_id);
