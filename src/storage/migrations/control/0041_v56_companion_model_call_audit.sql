-- SuperFish control v55 -> v56 — Companion auxiliary model call audit ledger.
--
-- Additive only. No existing table, row, trigger or migration ledger entry is modified.
-- One row = one real Companion auxiliary model call that reached streamLlmText:
-- thread summary (manual/auto), summary candidate extraction, or self-suggestion extraction.
-- It is NOT an attempt and NOT a success record; success still only follows the existing
-- summary/record path. The table holds ids, fixed enums, timestamps and nullable token
-- counters only — never prompt, text, reasoning, error message, stack, path or key.
--
-- outcome is the call-layer classification (timeout > aborted > error > ok). error_code is a
-- closed fixed code (never raw provider text). The five token counters are nullable: unknown
-- is NULL and a real zero stays 0 (no estimation). duration_ms is monotonic stream time.
-- No foreign keys: the thread/summary may be deleted while the audit row stays.
-- Append-only: UPDATE is rejected. DELETE is rejected except the store-internal per-owner
-- retention cap, which may remove only rows older than the newest 10000 for that owner.

CREATE TABLE sf_companion_model_call_audit (
  seq                INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id            TEXT NOT NULL UNIQUE
                       CHECK (
                         typeof(call_id) = 'text'
                         AND length(call_id) BETWEEN 1 AND 128
                         AND call_id = trim(call_id)
                         AND instr(call_id, char(0)) = 0
                       ),
  owner_id           TEXT NOT NULL
                       CHECK (
                         typeof(owner_id) = 'text'
                         AND length(owner_id) BETWEEN 1 AND 128
                         AND owner_id = trim(owner_id)
                         AND instr(owner_id, char(0)) = 0
                       ),
  source_kind        TEXT NOT NULL
                       CHECK (source_kind IN ('summary_manual','summary_auto','candidate_extract','self_suggest')),
  source_id          TEXT
                       CHECK (source_id IS NULL OR (
                         typeof(source_id) = 'text'
                         AND length(source_id) BETWEEN 1 AND 128
                         AND source_id = trim(source_id)
                         AND instr(source_id, char(0)) = 0
                       )),
  thread_id          TEXT NOT NULL
                       CHECK (
                         typeof(thread_id) = 'text'
                         AND length(thread_id) BETWEEN 1 AND 128
                         AND thread_id = trim(thread_id)
                         AND instr(thread_id, char(0)) = 0
                       ),
  provider           TEXT NOT NULL
                       CHECK (
                         typeof(provider) = 'text'
                         AND length(trim(provider)) BETWEEN 1 AND 512
                         AND provider = trim(provider)
                         AND instr(provider, char(0)) = 0
                       ),
  model              TEXT NOT NULL
                       CHECK (
                         typeof(model) = 'text'
                         AND length(trim(model)) BETWEEN 1 AND 512
                         AND model = trim(model)
                         AND instr(model, char(0)) = 0
                       ),
  started_at         TEXT NOT NULL
                       CHECK (
                         typeof(started_at) = 'text'
                         AND length(started_at) = 24
                         AND started_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                         AND strftime('%Y-%m-%dT%H:%M:%fZ', started_at) IS started_at
                       ),
  finished_at        TEXT NOT NULL
                       CHECK (
                         typeof(finished_at) = 'text'
                         AND length(finished_at) = 24
                         AND finished_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                         AND strftime('%Y-%m-%dT%H:%M:%fZ', finished_at) IS finished_at
                       ),
  outcome            TEXT NOT NULL
                       CHECK (outcome IN ('ok','error','aborted','timeout')),
  finish_kind        TEXT
                       CHECK (finish_kind IS NULL OR finish_kind IN ('stop','tool-calls','max-tokens','aborted','error')),
  error_code         TEXT
                       CHECK (error_code IS NULL OR error_code IN (
                         'provider_error','provider_timeout','provider_aborted',
                         'transport_error','invalid_output','unknown_error'
                       )),
  input_tokens       INTEGER
                       CHECK (input_tokens IS NULL OR (typeof(input_tokens) = 'integer' AND input_tokens >= 0)),
  output_tokens      INTEGER
                       CHECK (output_tokens IS NULL OR (typeof(output_tokens) = 'integer' AND output_tokens >= 0)),
  cache_read_tokens  INTEGER
                       CHECK (cache_read_tokens IS NULL OR (typeof(cache_read_tokens) = 'integer' AND cache_read_tokens >= 0)),
  cache_write_tokens INTEGER
                       CHECK (cache_write_tokens IS NULL OR (typeof(cache_write_tokens) = 'integer' AND cache_write_tokens >= 0)),
  reasoning_tokens   INTEGER
                       CHECK (reasoning_tokens IS NULL OR (typeof(reasoning_tokens) = 'integer' AND reasoning_tokens >= 0)),
  duration_ms        INTEGER
                       CHECK (duration_ms IS NULL OR (typeof(duration_ms) = 'integer' AND duration_ms >= 0)),
  job_id             TEXT
                       CHECK (job_id IS NULL OR (
                         typeof(job_id) = 'text'
                         AND length(job_id) BETWEEN 1 AND 128
                         AND job_id = trim(job_id)
                         AND instr(job_id, char(0)) = 0
                       )),
  recorded_at        TEXT NOT NULL
                       CHECK (
                         typeof(recorded_at) = 'text'
                         AND length(recorded_at) = 24
                         AND recorded_at GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z'
                         AND strftime('%Y-%m-%dT%H:%M:%fZ', recorded_at) IS recorded_at
                       ),
  CHECK (julianday(finished_at) >= julianday(started_at)),
  CHECK (outcome <> 'ok' OR error_code IS NULL),
  CHECK (outcome = 'ok' OR error_code IS NOT NULL)
);

CREATE INDEX idx_sf_companion_model_call_audit_owner_started
  ON sf_companion_model_call_audit(owner_id, started_at DESC, seq DESC);
CREATE INDEX idx_sf_companion_model_call_audit_thread
  ON sf_companion_model_call_audit(owner_id, thread_id, started_at DESC);
CREATE INDEX idx_sf_companion_model_call_audit_source
  ON sf_companion_model_call_audit(owner_id, source_kind, source_id, started_at DESC);

CREATE TRIGGER trg_sf_companion_model_call_audit_no_update
BEFORE UPDATE ON sf_companion_model_call_audit
BEGIN
  SELECT RAISE(ABORT, 'companion model call audit is append-only');
END;

-- DELETE is blocked unless the row is older than the newest 10000 rows of the same owner.
-- This is the only path allowed for the store-internal retention cap; no delete API/route exists.
CREATE TRIGGER trg_sf_companion_model_call_audit_no_delete
BEFORE DELETE ON sf_companion_model_call_audit
WHEN (
  SELECT COUNT(*) FROM sf_companion_model_call_audit a
   WHERE a.owner_id = OLD.owner_id AND a.seq >= OLD.seq
) <= 10000
BEGIN
  SELECT RAISE(ABORT, 'companion model call audit is append-only');
END;

ANALYZE;
