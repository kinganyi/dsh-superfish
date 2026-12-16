-- SuperFish v2.8 Control DB — session identity tiering (v8 -> v9).
--
-- 会话身份分级治理（治本）：
--   `sf_sessions` 同时承载根会话与子代理会话（host='subagent'），下游若不区分，子代理会污染
--   项目名录 / 待归入 / 在场看板 / 概览统计 / 检索。v2.8 起：
--     1. 子代理记录保留（host='subagent'），但所有默认读路径按 `host <> 'subagent'` 排除；
--     2. 根会话中 DSH 侧栏已归档（host_archived=1）与空壳（host_blank=1）同样默认隐藏，
--        使「待归入会话」口径与 DSH 侧栏一致。
--   `src/host/index.ts` 的 `syncExistingHostSessions` 每轮把宿主真实状态镜像到这两列，
--   因此它们是「宿主可见性镜像」，不是一次性数据清洗；会话重新可见时标志会被清零。
--
-- IDEMPOTENT & NON-DESTRUCTIVE: 仅 ADD COLUMN（NOT NULL DEFAULT 0，历史行自动视为可见），
-- 不重建表、不改写任何既有行；部分索引让默认可见根会话查询保持索引命中。

ALTER TABLE sf_sessions ADD COLUMN host_archived INTEGER NOT NULL DEFAULT 0 CHECK (host_archived IN (0, 1));
ALTER TABLE sf_sessions ADD COLUMN host_blank INTEGER NOT NULL DEFAULT 0 CHECK (host_blank IN (0, 1));

CREATE INDEX IF NOT EXISTS idx_sf_sessions_visible
  ON sf_sessions (host, status, last_seen_at DESC)
  WHERE host_archived = 0 AND host_blank = 0;
