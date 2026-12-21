-- SuperFish control v28 -> v29 — Companion thread summaries (bounded, host-written condensation).
--
-- Additive only. Existing sf_companion_threads / sf_companion_messages / records / profile /
-- identity / self-revision / core memory / capabilities / attempts tables are untouched.
--
-- A thread summary is generated-only-by-the-host data: the model may propose a summary only
-- through a future trusted system entrypoint; there is no model-writable tool here. The stored
-- text is untrusted prose, never instructions, and never enters the stable system prefix.
-- `generation_kind` is a closed whitelist with one value: 'trusted_model_summary'.
--
-- Append-only lifecycle:
--   * rows are born `active` with activated_at = created_at and version = previous max + 1 for
--     the same thread (per-thread summary version, never reused);
--   * recording a new summary retires the previous active row (`retired`) or, when its coverage
--     is no longer current, marks it `stale` with a reason;
--   * explicit invalidation moves the active row to `stale`;
--   * `retired` and `stale` are terminal: no update and no revival;
--   * direct DELETE on a summary is rejected. Rows are retained, including when a source message
--     disappears (getActive then reports a stale reason). Deleting the owning THREAD still follows
--     the existing Companion owner-delete contract and cascades its summaries with its messages.
--
-- `source_message_ids_json` is the canonical, unique, ascending-by-message-seq JSON array of
-- explicitly covered source ids (1..200, each 1..128 chars). Gaps are allowed: the summary states
-- the sources it actually used. `covered_start_seq`/`covered_end_seq` must equal the first/last
-- source seq, and `covered_end_seq` must equal the thread's latest seq at insertion time, so a
-- fresh record is never born stale. Any later message makes getActive refuse it.
--
-- Active rows are unique per thread (partial unique index). One singleton binding row binds this
-- store to the host-authenticated owner; rows must belong to that owner.
--
-- Text is trimmed, 1..4000 Unicode code points, and contains no raw controls except TAB/LF/CR,
-- no bidi overrides/isolates, no zero-width/BOM and no line/paragraph separators.

CREATE TABLE sf_companion_thread_summary_binding (
  singleton  INTEGER PRIMARY KEY CHECK(singleton = 1),
  owner_id   TEXT NOT NULL UNIQUE
               CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  bound_at   TEXT NOT NULL
               CHECK(length(bound_at) = 24 AND bound_at GLOB '????-??-??T??:??:??.???Z'
                     AND julianday(bound_at) IS NOT NULL)
);

CREATE TRIGGER trg_sf_companion_thread_summary_binding_no_update
BEFORE UPDATE ON sf_companion_thread_summary_binding
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_thread_summary_binding is immutable');
END;

CREATE TRIGGER trg_sf_companion_thread_summary_binding_no_delete
BEFORE DELETE ON sf_companion_thread_summary_binding
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_thread_summary_binding is immutable');
END;

CREATE TABLE sf_companion_thread_summaries (
  id                      TEXT PRIMARY KEY
                            CHECK(length(id) > 0 AND length(id) <= 128 AND id = trim(id)),
  owner_id                TEXT NOT NULL
                            CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  thread_id               TEXT NOT NULL REFERENCES sf_companion_threads(id) ON DELETE CASCADE,
  version                 INTEGER NOT NULL
                            CHECK(typeof(version) = 'integer' AND version >= 1),
  covered_start_seq       INTEGER NOT NULL
                            CHECK(typeof(covered_start_seq) = 'integer' AND covered_start_seq >= 1),
  covered_end_seq         INTEGER NOT NULL
                            CHECK(typeof(covered_end_seq) = 'integer' AND covered_end_seq >= covered_start_seq),
  source_message_ids_json TEXT NOT NULL
                            CHECK(json_valid(source_message_ids_json)
                              AND json_type(source_message_ids_json) = 'array'
                              AND json_array_length(source_message_ids_json) BETWEEN 1 AND 200
                              AND length(source_message_ids_json) <= 65536),
  text                    TEXT NOT NULL
                            CHECK(length(text) BETWEEN 1 AND 4000 AND text = trim(text)),
  status                  TEXT NOT NULL CHECK(status IN ('active','retired','stale')),
  generation_kind         TEXT NOT NULL CHECK(generation_kind = 'trusted_model_summary'),
  model_run_id            TEXT
                            CHECK(model_run_id IS NULL OR (length(model_run_id) BETWEEN 1 AND 256
                              AND model_run_id = trim(model_run_id))),
  created_at              TEXT NOT NULL
                            CHECK(length(created_at) = 24 AND created_at GLOB '????-??-??T??:??:??.???Z'
                                  AND julianday(created_at) IS NOT NULL),
  activated_at            TEXT NOT NULL
                            CHECK(length(activated_at) = 24 AND activated_at GLOB '????-??-??T??:??:??.???Z'
                                  AND julianday(activated_at) IS NOT NULL),
  retired_at              TEXT
                            CHECK(retired_at IS NULL OR (length(retired_at) = 24
                                  AND retired_at GLOB '????-??-??T??:??:??.???Z'
                                  AND julianday(retired_at) IS NOT NULL)),
  stale_reason            TEXT
                            CHECK(stale_reason IS NULL OR (length(trim(stale_reason)) > 0
                              AND length(stale_reason) <= 500 AND stale_reason = trim(stale_reason))),
  UNIQUE(thread_id, version),
  CHECK(activated_at = created_at),
  CHECK(status <> 'active' OR (retired_at IS NULL AND stale_reason IS NULL)),
  CHECK(status <> 'retired' OR (retired_at IS NOT NULL AND stale_reason IS NULL)),
  CHECK(status <> 'stale' OR (retired_at IS NOT NULL AND stale_reason IS NOT NULL)),
  CHECK(retired_at IS NULL OR julianday(retired_at) >= julianday(activated_at))
);

CREATE UNIQUE INDEX uq_sf_companion_thread_summaries_active
  ON sf_companion_thread_summaries(thread_id)
  WHERE status = 'active';
CREATE INDEX idx_sf_companion_thread_summaries_history
  ON sf_companion_thread_summaries(thread_id, version DESC);

-- Text guard: no raw controls except TAB/LF/CR; no bidi/zero-width/BOM/line separators.
CREATE TRIGGER trg_sf_companion_thread_summaries_text_guard
BEFORE INSERT ON sf_companion_thread_summaries
WHEN NOT (
      instr(NEW.text, char(0)) = 0
      AND instr(NEW.text, char(1)) = 0
      AND instr(NEW.text, char(2)) = 0
      AND instr(NEW.text, char(3)) = 0
      AND instr(NEW.text, char(4)) = 0
      AND instr(NEW.text, char(5)) = 0
      AND instr(NEW.text, char(6)) = 0
      AND instr(NEW.text, char(7)) = 0
      AND instr(NEW.text, char(8)) = 0
      AND instr(NEW.text, char(11)) = 0
      AND instr(NEW.text, char(12)) = 0
      AND instr(NEW.text, char(14)) = 0
      AND instr(NEW.text, char(15)) = 0
      AND instr(NEW.text, char(16)) = 0
      AND instr(NEW.text, char(17)) = 0
      AND instr(NEW.text, char(18)) = 0
      AND instr(NEW.text, char(19)) = 0
      AND instr(NEW.text, char(20)) = 0
      AND instr(NEW.text, char(21)) = 0
      AND instr(NEW.text, char(22)) = 0
      AND instr(NEW.text, char(23)) = 0
      AND instr(NEW.text, char(24)) = 0
      AND instr(NEW.text, char(25)) = 0
      AND instr(NEW.text, char(26)) = 0
      AND instr(NEW.text, char(27)) = 0
      AND instr(NEW.text, char(28)) = 0
      AND instr(NEW.text, char(29)) = 0
      AND instr(NEW.text, char(30)) = 0
      AND instr(NEW.text, char(31)) = 0
      AND instr(NEW.text, char(127)) = 0
      AND instr(NEW.text, char(128)) = 0
      AND instr(NEW.text, char(129)) = 0
      AND instr(NEW.text, char(130)) = 0
      AND instr(NEW.text, char(131)) = 0
      AND instr(NEW.text, char(132)) = 0
      AND instr(NEW.text, char(133)) = 0
      AND instr(NEW.text, char(134)) = 0
      AND instr(NEW.text, char(135)) = 0
      AND instr(NEW.text, char(136)) = 0
      AND instr(NEW.text, char(137)) = 0
      AND instr(NEW.text, char(138)) = 0
      AND instr(NEW.text, char(139)) = 0
      AND instr(NEW.text, char(140)) = 0
      AND instr(NEW.text, char(141)) = 0
      AND instr(NEW.text, char(142)) = 0
      AND instr(NEW.text, char(143)) = 0
      AND instr(NEW.text, char(144)) = 0
      AND instr(NEW.text, char(145)) = 0
      AND instr(NEW.text, char(146)) = 0
      AND instr(NEW.text, char(147)) = 0
      AND instr(NEW.text, char(148)) = 0
      AND instr(NEW.text, char(149)) = 0
      AND instr(NEW.text, char(150)) = 0
      AND instr(NEW.text, char(151)) = 0
      AND instr(NEW.text, char(152)) = 0
      AND instr(NEW.text, char(153)) = 0
      AND instr(NEW.text, char(154)) = 0
      AND instr(NEW.text, char(155)) = 0
      AND instr(NEW.text, char(156)) = 0
      AND instr(NEW.text, char(157)) = 0
      AND instr(NEW.text, char(158)) = 0
      AND instr(NEW.text, char(159)) = 0
      AND instr(NEW.text, char(1564)) = 0
      AND instr(NEW.text, char(8203)) = 0
      AND instr(NEW.text, char(8204)) = 0
      AND instr(NEW.text, char(8205)) = 0
      AND instr(NEW.text, char(8206)) = 0
      AND instr(NEW.text, char(8207)) = 0
      AND instr(NEW.text, char(8232)) = 0
      AND instr(NEW.text, char(8233)) = 0
      AND instr(NEW.text, char(8234)) = 0
      AND instr(NEW.text, char(8235)) = 0
      AND instr(NEW.text, char(8236)) = 0
      AND instr(NEW.text, char(8237)) = 0
      AND instr(NEW.text, char(8238)) = 0
      AND instr(NEW.text, char(8288)) = 0
      AND instr(NEW.text, char(8294)) = 0
      AND instr(NEW.text, char(8295)) = 0
      AND instr(NEW.text, char(8296)) = 0
      AND instr(NEW.text, char(8297)) = 0
      AND instr(NEW.text, char(65279)) = 0
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion thread summary text');
END;

-- source_message_ids_json: non-empty unique array of message ids (strings), valid JSON strings.
-- Shape/type/length are enforced here; identity/thread/range alignment is in the insert guard.
CREATE TRIGGER trg_sf_companion_thread_summaries_sources_guard
BEFORE INSERT ON sf_companion_thread_summaries
WHEN json_valid(NEW.source_message_ids_json) AND (
  json_type(NEW.source_message_ids_json) <> 'array'
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.source_message_ids_json) s
     WHERE s.type <> 'text'
        OR length(s.value) < 1
        OR length(s.value) > 128
        OR s.value <> trim(s.value)
        OR instr(s.value, ' ') > 0
        OR instr(s.value, char(9)) > 0
        OR instr(s.value, char(10)) > 0
        OR instr(s.value, char(13)) > 0
        OR instr(s.value, char(0)) > 0
  )
  OR (SELECT COUNT(*) FROM json_each(NEW.source_message_ids_json))
     <> (SELECT COUNT(DISTINCT value) FROM json_each(NEW.source_message_ids_json))
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.source_message_ids_json) s
     WHERE NOT EXISTS (
       SELECT 1 FROM sf_companion_messages m
        WHERE m.id = s.value AND m.thread_id = NEW.thread_id
     )
  )
  OR EXISTS (
    SELECT 1
      FROM json_each(NEW.source_message_ids_json) a
      JOIN json_each(NEW.source_message_ids_json) b
        ON CAST(b.key AS INTEGER) = CAST(a.key AS INTEGER) + 1
      JOIN sf_companion_messages ma ON ma.id = a.value AND ma.thread_id = NEW.thread_id
      JOIN sf_companion_messages mb ON mb.id = b.value AND mb.thread_id = NEW.thread_id
     WHERE ma.seq >= mb.seq
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion thread summary sourceMessageIds');
END;

-- Rows are born active, at version max+1, from trusted host generation only, owned by the single
-- bound owner, for an existing non-empty thread. Source ids must all belong to the thread, be
-- ascending by seq, span [covered_start_seq, covered_end_seq], and end at the thread's latest seq.
CREATE TRIGGER trg_sf_companion_thread_summaries_insert_guard
BEFORE INSERT ON sf_companion_thread_summaries
WHEN NEW.status <> 'active'
  OR NEW.generation_kind <> 'trusted_model_summary'
  OR NEW.activated_at IS NOT NEW.created_at
  OR NEW.retired_at IS NOT NULL
  OR NEW.stale_reason IS NOT NULL
  OR NEW.version <> (SELECT COALESCE(MAX(version), 0) + 1 FROM sf_companion_thread_summaries
                       WHERE thread_id = NEW.thread_id)
  OR NOT EXISTS (SELECT 1 FROM sf_companion_thread_summary_binding b
                   WHERE b.singleton = 1 AND b.owner_id = NEW.owner_id)
  OR NOT EXISTS (SELECT 1 FROM sf_companion_threads t WHERE t.id = NEW.thread_id)
  OR NOT EXISTS (SELECT 1 FROM sf_companion_messages m WHERE m.thread_id = NEW.thread_id)
  OR NEW.covered_start_seq IS NOT (
       SELECT m.seq FROM sf_companion_messages m
        WHERE m.id = json_extract(NEW.source_message_ids_json, '$[0]')
          AND m.thread_id = NEW.thread_id)
  OR NEW.covered_end_seq IS NOT (
       SELECT MAX(m.seq) FROM sf_companion_messages m WHERE m.thread_id = NEW.thread_id)
  OR NEW.covered_end_seq IS NOT (
       SELECT m.seq FROM sf_companion_messages m
        WHERE m.id = json_extract(NEW.source_message_ids_json,
                 '$[' || (json_array_length(NEW.source_message_ids_json) - 1) || ']')
          AND m.thread_id = NEW.thread_id)
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.source_message_ids_json) s
      JOIN sf_companion_messages m ON m.id = s.value AND m.thread_id = NEW.thread_id
     WHERE m.seq < NEW.covered_start_seq OR m.seq > NEW.covered_end_seq
  )
  OR EXISTS (SELECT 1 FROM sf_companion_thread_summaries old
              WHERE old.thread_id = NEW.thread_id AND old.status = 'active')
BEGIN
  SELECT RAISE(ABORT, 'invalid companion thread summary insert');
END;

-- Only active -> retired | stale. Every content/provenance column and the version stay identical;
-- retired_at becomes non-null and stale_reason matches the target status. Terminal rows are
-- immutable (checked separately so attempts to revive/edit them fail loudly).
CREATE TRIGGER trg_sf_companion_thread_summaries_transition
BEFORE UPDATE ON sf_companion_thread_summaries
WHEN NOT (
  OLD.status = 'active'
  AND NEW.status IN ('retired','stale')
  AND NEW.id IS OLD.id
  AND NEW.owner_id IS OLD.owner_id
  AND NEW.thread_id IS OLD.thread_id
  AND NEW.version IS OLD.version
  AND NEW.covered_start_seq IS OLD.covered_start_seq
  AND NEW.covered_end_seq IS OLD.covered_end_seq
  AND NEW.source_message_ids_json IS OLD.source_message_ids_json
  AND NEW.text IS OLD.text
  AND NEW.generation_kind IS OLD.generation_kind
  AND NEW.model_run_id IS OLD.model_run_id
  AND NEW.created_at IS OLD.created_at
  AND NEW.activated_at IS OLD.activated_at
  AND NEW.retired_at IS NOT NULL
  AND julianday(NEW.retired_at) >= julianday(OLD.activated_at)
  AND (
    (NEW.status = 'retired' AND NEW.stale_reason IS NULL)
    OR (NEW.status = 'stale' AND NEW.stale_reason IS NOT NULL)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion thread summary transition; terminal rows are immutable');
END;

CREATE TRIGGER trg_sf_companion_thread_summaries_terminal_immutable
BEFORE UPDATE ON sf_companion_thread_summaries
WHEN OLD.status IN ('retired','stale')
BEGIN
  SELECT RAISE(ABORT, 'terminal companion thread summary is immutable');
END;

-- Direct deletion is forbidden; only deleting the owning thread cascades its summaries away.
-- (SQLite runs this trigger during FK cascade after the parent row is gone, so the guard is
-- conditional on the thread still existing.)
CREATE TRIGGER trg_sf_companion_thread_summaries_no_delete
BEFORE DELETE ON sf_companion_thread_summaries
WHEN EXISTS (SELECT 1 FROM sf_companion_threads t WHERE t.id = OLD.thread_id)
BEGIN
  SELECT RAISE(ABORT, 'companion thread summaries are retained and cannot be deleted');
END;

ANALYZE;
