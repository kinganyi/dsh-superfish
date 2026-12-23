-- SuperFish control v58 -> v59 — Companion physical-purge intent + receipt ledger (P2 S4).
--
-- Additive only: no existing table, row, trigger or migration ledger entry is modified.
-- This ledger is the gate for the irreversible companion purge path: a server-issued intent
-- binds one record id to a snapshot of the per-table ids/counts plan, expires (<= 5 minutes)
-- and is consumed once. Receipts are append-only ids/counts/codes only — no record text, no
-- summary text, no note, no error message, no stack. There is no FK to sf_companion_records:
-- the record it describes is gone after a purge.
--
-- Both tables deliberately accept only structural ids and numbers. They are not a data store
-- and hold no prose. A receipt is written only after the controlled copies were wiped.

CREATE TABLE sf_companion_purge_intents (
  intent_id   TEXT PRIMARY KEY
                CHECK (typeof(intent_id) = 'text' AND length(intent_id) BETWEEN 1 AND 128
                       AND intent_id = trim(intent_id)),
  record_id   TEXT NOT NULL
                CHECK (typeof(record_id) = 'text' AND length(record_id) BETWEEN 1 AND 128
                       AND record_id = trim(record_id) AND instr(record_id, char(0)) = 0),
  created_at  TEXT NOT NULL
                CHECK (typeof(created_at) = 'text' AND length(created_at) = 24
                       AND created_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                       AND strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  expires_at  TEXT NOT NULL
                CHECK (typeof(expires_at) = 'text' AND length(expires_at) = 24
                       AND expires_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                       AND strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at),
  state       TEXT NOT NULL CHECK (state IN ('open','consumed')),
  consumed_at TEXT
                CHECK (consumed_at IS NULL OR (typeof(consumed_at) = 'text' AND length(consumed_at) = 24
                       AND strftime('%Y-%m-%dT%H:%M:%fZ', consumed_at) IS consumed_at)),
  plan_digest TEXT NOT NULL
                CHECK (typeof(plan_digest) = 'text' AND length(plan_digest) = 64
                       AND plan_digest GLOB '[0-9a-f]*'),
  plan_json   TEXT NOT NULL
                CHECK (json_valid(plan_json) AND json_type(plan_json) = 'object'
                       AND length(plan_json) <= 65536),
  CHECK ((state = 'consumed' AND consumed_at IS NOT NULL) OR (state = 'open' AND consumed_at IS NULL)),
  CHECK (julianday(expires_at) > julianday(created_at)),
  CHECK (julianday(expires_at) <= julianday(created_at, '+6 minutes'))
);

CREATE INDEX idx_sf_companion_purge_intents_record
  ON sf_companion_purge_intents(record_id, created_at DESC);

CREATE TRIGGER trg_sf_companion_purge_intents_immutable
BEFORE UPDATE OF intent_id, record_id, created_at, expires_at, plan_digest, plan_json
ON sf_companion_purge_intents
BEGIN
  SELECT RAISE(ABORT, 'companion purge intent is immutable');
END;

CREATE TRIGGER trg_sf_companion_purge_intents_no_delete
BEFORE DELETE ON sf_companion_purge_intents
BEGIN
  SELECT RAISE(ABORT, 'companion purge intents cannot be deleted');
END;

CREATE TABLE sf_companion_purge_receipts (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_id    TEXT NOT NULL UNIQUE
                  CHECK (typeof(receipt_id) = 'text' AND length(receipt_id) BETWEEN 1 AND 128
                         AND receipt_id = trim(receipt_id)),
  intent_id     TEXT NOT NULL UNIQUE
                  CHECK (typeof(intent_id) = 'text' AND length(intent_id) BETWEEN 1 AND 128
                         AND intent_id = trim(intent_id)),
  record_id     TEXT NOT NULL
                  CHECK (typeof(record_id) = 'text' AND length(record_id) BETWEEN 1 AND 128
                         AND record_id = trim(record_id) AND instr(record_id, char(0)) = 0),
  at            TEXT NOT NULL
                  CHECK (typeof(at) = 'text' AND length(at) = 24
                         AND strftime('%Y-%m-%dT%H:%M:%fZ', at) IS at),
  outcome       TEXT NOT NULL CHECK (outcome IN ('ok','partial')),
  error_code    TEXT CHECK (error_code IS NULL OR (length(error_code) <= 64 AND error_code GLOB '[A-Z0-9_]*')),
  total_count   INTEGER NOT NULL DEFAULT 0 CHECK (typeof(total_count) = 'integer' AND total_count >= 0),
  tables_json   TEXT NOT NULL DEFAULT '[]'
                  CHECK (json_valid(tables_json) AND json_type(tables_json) = 'array' AND length(tables_json) <= 65536),
  backup_path   TEXT NOT NULL CHECK (length(backup_path) BETWEEN 1 AND 1024),
  backup_sha256 TEXT NOT NULL CHECK (length(backup_sha256) = 64 AND backup_sha256 GLOB '[0-9a-f]*'),
  backup_bytes  INTEGER NOT NULL CHECK (typeof(backup_bytes) = 'integer' AND backup_bytes >= 0)
);

CREATE INDEX idx_sf_companion_purge_receipts_record
  ON sf_companion_purge_receipts(record_id, seq DESC);

CREATE TRIGGER trg_sf_companion_purge_receipts_no_update
BEFORE UPDATE ON sf_companion_purge_receipts
BEGIN
  SELECT RAISE(ABORT, 'companion purge receipt is append-only');
END;

CREATE TRIGGER trg_sf_companion_purge_receipts_no_delete
BEFORE DELETE ON sf_companion_purge_receipts
BEGIN
  SELECT RAISE(ABORT, 'companion purge receipt is append-only');
END;

ANALYZE;
