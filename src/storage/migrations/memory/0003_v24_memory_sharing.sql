-- SuperFish v2.4 BOT Shared Memory Migration:
-- Enforce DB-level active uniqueness on (content_hash, scope_kind, scope_id)
-- so concurrent append-only writes across sessions of the same BOT deduplicate
-- atomically without requiring sf_bot_writers single-writer locks.

CREATE UNIQUE INDEX IF NOT EXISTS uq_mem_entries_dedup
  ON mem_entries (content_hash, scope_kind, scope_id)
  WHERE status = 'active';
