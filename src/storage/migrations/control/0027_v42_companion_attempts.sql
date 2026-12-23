-- SuperFish control v26 -> v27 — durable Companion request attempts and model-run ledger.
--
-- Additive only. Existing companion threads/messages/records are untouched. An attempt is the
-- owner-scoped idempotency + lifecycle record for one request; it stores only hash/metadata,
-- never prompt text, message bodies, responses, reasoning content, tool arguments or keys.
--
-- Legal state edges:
--   requested -> sent -> receiving -> final
--   requested | sent | receiving -> cancelled | interrupted
--   sent | receiving -> unknown
--   requested -> failed (stale-before-send recovery only)
-- Terminal attempts are immutable and rows cannot be deleted. Only `final` with both an
-- assistant message id and a turn id is a success; a model-run row is accounting only.
-- `input_digest` is a lowercase SHA-256 hex digest supplied by the trusted caller. Error/reason
-- codes are a closed safe-code whitelist. A parent can only reference an older `unknown` attempt
-- belonging to the same owner, and the retry must inherit its exact payload binding.

CREATE TABLE sf_companion_attempts (
  id                   TEXT PRIMARY KEY
                         CHECK(length(trim(id)) > 0 AND length(id) <= 128 AND id = trim(id)),
  owner_id             TEXT NOT NULL
                         CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  request_id           TEXT NOT NULL
                         CHECK(length(trim(request_id)) > 0 AND length(request_id) <= 128 AND request_id = trim(request_id)),
  thread_id            TEXT NOT NULL
                         CHECK(length(trim(thread_id)) > 0 AND length(thread_id) <= 128 AND thread_id = trim(thread_id)),
  previous_message_id  TEXT
                         CHECK(previous_message_id IS NULL OR (
                           length(trim(previous_message_id)) > 0 AND length(previous_message_id) <= 256
                           AND previous_message_id = trim(previous_message_id)
                         )),
  surface              TEXT NOT NULL CHECK(surface IN ('home','desktop-pet')),
  delivery             TEXT CHECK(delivery IS NULL OR delivery IN ('home','desktop-pet')),
  input_digest         TEXT NOT NULL
                         CHECK(length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*'),
  state                TEXT NOT NULL
                         CHECK(state IN ('requested','sent','receiving','final','cancelled','failed','interrupted','unknown')),
  created_at           TEXT NOT NULL
                         CHECK(length(created_at) = 24 AND created_at GLOB '????-??-??T??:??:??.???Z'
                               AND julianday(created_at) IS NOT NULL),
  updated_at           TEXT NOT NULL
                         CHECK(length(updated_at) = 24 AND updated_at GLOB '????-??-??T??:??:??.???Z'
                               AND julianday(updated_at) IS NOT NULL),
  sent_at              TEXT
                         CHECK(sent_at IS NULL OR (length(sent_at) = 24
                               AND sent_at GLOB '????-??-??T??:??:??.???Z' AND julianday(sent_at) IS NOT NULL)),
  finished_at          TEXT
                         CHECK(finished_at IS NULL OR (length(finished_at) = 24
                               AND finished_at GLOB '????-??-??T??:??:??.???Z' AND julianday(finished_at) IS NOT NULL)),
  lease_expires_at     TEXT
                         CHECK(lease_expires_at IS NULL OR (length(lease_expires_at) = 24
                               AND lease_expires_at GLOB '????-??-??T??:??:??.???Z'
                               AND julianday(lease_expires_at) IS NOT NULL)),
  assistant_message_id TEXT
                         CHECK(assistant_message_id IS NULL OR (
                           length(trim(assistant_message_id)) > 0 AND length(assistant_message_id) <= 256
                           AND assistant_message_id = trim(assistant_message_id)
                         )),
  turn_id              TEXT
                         CHECK(turn_id IS NULL OR (
                           length(trim(turn_id)) > 0 AND length(turn_id) <= 256 AND turn_id = trim(turn_id)
                         )),
  finish_kind          TEXT
                         CHECK(finish_kind IS NULL OR finish_kind IN ('stop','tool-calls','max-tokens','aborted','error')),
  error_code           TEXT
                         CHECK(error_code IS NULL OR error_code IN (
                           'owner_cancelled','owner_interrupted','session_closed','client_disconnected',
                           'send_outcome_unknown','lease_expired','requested_expired','result_missing',
                           'provider_error','provider_timeout','transport_error','provider_aborted'
                         )),
  parent_attempt_id    TEXT
                         REFERENCES sf_companion_attempts(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  route_engine         TEXT CHECK(route_engine IS NULL OR route_engine IN ('direct','native')),
  route_provider       TEXT
                         CHECK(route_provider IS NULL OR (
                           length(trim(route_provider)) > 0 AND length(route_provider) <= 512
                           AND route_provider = trim(route_provider)
                         )),
  route_model          TEXT
                         CHECK(route_model IS NULL OR (
                           length(trim(route_model)) > 0 AND length(route_model) <= 512
                           AND route_model = trim(route_model)
                         )),
  route_fallback_kind  TEXT CHECK(route_fallback_kind IS NULL OR route_fallback_kind IN ('none','local')),
  version              INTEGER NOT NULL DEFAULT 1 CHECK(typeof(version) = 'integer' AND version >= 1),
  UNIQUE(owner_id, request_id),
  CHECK(parent_attempt_id IS NULL OR parent_attempt_id <> id),
  CHECK(julianday(updated_at) >= julianday(created_at)),
  CHECK(sent_at IS NULL OR julianday(sent_at) >= julianday(created_at)),
  CHECK(finished_at IS NULL OR julianday(finished_at) >= julianday(created_at)),
  CHECK(finished_at IS NULL OR sent_at IS NULL OR julianday(finished_at) >= julianday(sent_at)),
  CHECK(lease_expires_at IS NULL OR (sent_at IS NOT NULL AND julianday(lease_expires_at) >= julianday(sent_at))),
  CHECK((route_engine IS NULL AND route_provider IS NULL AND route_model IS NULL AND route_fallback_kind IS NULL)
        OR (route_engine IS NOT NULL AND route_provider IS NOT NULL AND route_model IS NOT NULL)),
  CHECK(route_engine IS NOT NULL OR route_fallback_kind IS NULL),
  CHECK(
    (state = 'requested' AND sent_at IS NULL AND finished_at IS NULL AND lease_expires_at IS NULL
      AND assistant_message_id IS NULL AND turn_id IS NULL AND finish_kind IS NULL AND error_code IS NULL
      AND route_engine IS NULL AND route_provider IS NULL AND route_model IS NULL AND route_fallback_kind IS NULL)
    OR (state = 'sent' AND sent_at IS NOT NULL AND finished_at IS NULL AND lease_expires_at IS NOT NULL
      AND assistant_message_id IS NULL AND turn_id IS NULL AND finish_kind IS NULL AND error_code IS NULL)
    OR (state = 'receiving' AND sent_at IS NOT NULL AND finished_at IS NULL AND lease_expires_at IS NOT NULL
      AND assistant_message_id IS NULL AND turn_id IS NULL AND finish_kind IS NULL AND error_code IS NULL)
    OR (state = 'final' AND sent_at IS NOT NULL AND finished_at IS NOT NULL AND lease_expires_at IS NULL
      AND assistant_message_id IS NOT NULL AND turn_id IS NOT NULL AND finish_kind IS NOT NULL AND error_code IS NULL)
    OR (state = 'cancelled' AND finished_at IS NOT NULL AND lease_expires_at IS NULL
      AND assistant_message_id IS NULL AND turn_id IS NULL AND finish_kind IS NULL AND error_code IS NOT NULL)
    OR (state = 'interrupted' AND finished_at IS NOT NULL AND lease_expires_at IS NULL
      AND assistant_message_id IS NULL AND turn_id IS NULL AND finish_kind IS NULL AND error_code IS NOT NULL)
    OR (state = 'unknown' AND sent_at IS NOT NULL AND finished_at IS NOT NULL AND lease_expires_at IS NULL
      AND assistant_message_id IS NULL AND turn_id IS NULL AND finish_kind IS NULL AND error_code IS NOT NULL)
    OR (state = 'failed' AND sent_at IS NULL AND finished_at IS NOT NULL AND lease_expires_at IS NULL
      AND assistant_message_id IS NULL AND turn_id IS NULL AND finish_kind IS NULL
      AND error_code = 'requested_expired'
      AND route_engine IS NULL AND route_provider IS NULL AND route_model IS NULL AND route_fallback_kind IS NULL)
  ),
  CHECK(sent_at IS NOT NULL OR (
    route_engine IS NULL AND route_provider IS NULL AND route_model IS NULL AND route_fallback_kind IS NULL
  ))
);

CREATE INDEX idx_sf_companion_attempts_owner_state
  ON sf_companion_attempts(owner_id, state, updated_at DESC, id DESC);
CREATE INDEX idx_sf_companion_attempts_owner_thread
  ON sf_companion_attempts(owner_id, thread_id, created_at DESC, id DESC);
CREATE INDEX idx_sf_companion_attempts_recovery
  ON sf_companion_attempts(state, lease_expires_at, created_at)
  WHERE state IN ('requested','sent','receiving');
CREATE UNIQUE INDEX uq_sf_companion_attempts_assistant_message
  ON sf_companion_attempts(assistant_message_id)
  WHERE assistant_message_id IS NOT NULL;
CREATE UNIQUE INDEX uq_sf_companion_attempts_turn
  ON sf_companion_attempts(turn_id)
  WHERE turn_id IS NOT NULL;

-- Rows must be born as a fresh requested attempt at version 1. A parent link is accepted only
-- for a new explicit retry of an older unknown attempt with the same owner and payload binding.
CREATE TRIGGER trg_sf_companion_attempts_insert_guard
BEFORE INSERT ON sf_companion_attempts
WHEN NEW.state <> 'requested'
  OR NEW.version <> 1
  OR NEW.sent_at IS NOT NULL
  OR NEW.finished_at IS NOT NULL
  OR NEW.lease_expires_at IS NOT NULL
  OR NEW.assistant_message_id IS NOT NULL
  OR NEW.turn_id IS NOT NULL
  OR NEW.finish_kind IS NOT NULL
  OR NEW.error_code IS NOT NULL
  OR NEW.updated_at IS NOT NEW.created_at
  OR NEW.route_engine IS NOT NULL
  OR NEW.route_provider IS NOT NULL
  OR NEW.route_model IS NOT NULL
  OR NEW.route_fallback_kind IS NOT NULL
  OR (NEW.parent_attempt_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM sf_companion_attempts p
     WHERE p.id = NEW.parent_attempt_id
       AND p.owner_id = NEW.owner_id
       AND p.state = 'unknown'
       AND p.thread_id = NEW.thread_id
       AND p.previous_message_id IS NEW.previous_message_id
       AND p.surface = NEW.surface
       AND p.delivery IS NEW.delivery
       AND p.input_digest = NEW.input_digest
  ))
BEGIN
  SELECT RAISE(ABORT, 'invalid initial companion attempt');
END;

-- Identity and payload-binding columns can never be rewritten after insert.
CREATE TRIGGER trg_sf_companion_attempts_binding_immutable
BEFORE UPDATE OF id, owner_id, request_id, thread_id, previous_message_id, surface, delivery,
  input_digest, created_at, parent_attempt_id
ON sf_companion_attempts
BEGIN
  SELECT RAISE(ABORT, 'companion attempt binding is immutable');
END;

-- Only the documented lifecycle edges are accepted; each edge bumps version by exactly one,
-- preserves identity/route metadata, and cannot re-enter a terminal state.
CREATE TRIGGER trg_sf_companion_attempts_transition
BEFORE UPDATE ON sf_companion_attempts
WHEN NOT (
  julianday(NEW.updated_at) >= julianday(OLD.updated_at)
  AND (
    (
      OLD.state = 'requested' AND NEW.state = 'sent'
      AND NEW.version = OLD.version + 1
      AND NEW.sent_at IS NOT NULL
      AND NEW.finished_at IS NULL
      AND NEW.lease_expires_at IS NOT NULL
      AND NEW.assistant_message_id IS NULL AND NEW.turn_id IS NULL
      AND NEW.finish_kind IS NULL AND NEW.error_code IS NULL
    )
    OR (
      OLD.state = 'sent' AND NEW.state = 'receiving'
      AND NEW.version = OLD.version + 1
      AND NEW.sent_at IS OLD.sent_at
      AND NEW.finished_at IS NULL
      AND NEW.lease_expires_at IS OLD.lease_expires_at
      AND NEW.assistant_message_id IS NULL AND NEW.turn_id IS NULL
      AND NEW.finish_kind IS NULL AND NEW.error_code IS NULL
      AND NEW.route_engine IS OLD.route_engine AND NEW.route_provider IS OLD.route_provider
      AND NEW.route_model IS OLD.route_model AND NEW.route_fallback_kind IS OLD.route_fallback_kind
    )
    OR (
      OLD.state IN ('sent','receiving') AND NEW.state = 'final'
      AND NEW.version = OLD.version + 1
      AND NEW.sent_at IS OLD.sent_at
      AND NEW.finished_at IS NOT NULL
      AND NEW.lease_expires_at IS NULL
      AND NEW.assistant_message_id IS NOT NULL AND NEW.turn_id IS NOT NULL
      AND NEW.finish_kind IS NOT NULL AND NEW.error_code IS NULL
      AND NEW.route_engine IS OLD.route_engine AND NEW.route_provider IS OLD.route_provider
      AND NEW.route_model IS OLD.route_model AND NEW.route_fallback_kind IS OLD.route_fallback_kind
    )
    OR (
      OLD.state IN ('requested','sent','receiving') AND NEW.state IN ('cancelled','interrupted')
      AND NEW.version = OLD.version + 1
      AND NEW.sent_at IS OLD.sent_at
      AND NEW.finished_at IS NOT NULL
      AND NEW.lease_expires_at IS NULL
      AND NEW.assistant_message_id IS NULL AND NEW.turn_id IS NULL
      AND NEW.finish_kind IS NULL AND NEW.error_code IS NOT NULL
      AND NEW.route_engine IS OLD.route_engine AND NEW.route_provider IS OLD.route_provider
      AND NEW.route_model IS OLD.route_model AND NEW.route_fallback_kind IS OLD.route_fallback_kind
    )
    OR (
      OLD.state IN ('sent','receiving') AND NEW.state = 'unknown'
      AND NEW.version = OLD.version + 1
      AND NEW.sent_at IS OLD.sent_at
      AND NEW.finished_at IS NOT NULL
      AND NEW.lease_expires_at IS NULL
      AND NEW.assistant_message_id IS NULL AND NEW.turn_id IS NULL
      AND NEW.finish_kind IS NULL AND NEW.error_code IS NOT NULL
      AND NEW.route_engine IS OLD.route_engine AND NEW.route_provider IS OLD.route_provider
      AND NEW.route_model IS OLD.route_model AND NEW.route_fallback_kind IS OLD.route_fallback_kind
    )
    OR (
      OLD.state = 'requested' AND NEW.state = 'failed'
      AND NEW.version = OLD.version + 1
      AND NEW.sent_at IS NULL
      AND NEW.finished_at IS NOT NULL
      AND NEW.lease_expires_at IS NULL
      AND NEW.assistant_message_id IS NULL AND NEW.turn_id IS NULL
      AND NEW.finish_kind IS NULL AND NEW.error_code = 'requested_expired'
      AND NEW.route_engine IS OLD.route_engine AND NEW.route_provider IS OLD.route_provider
      AND NEW.route_model IS OLD.route_model AND NEW.route_fallback_kind IS OLD.route_fallback_kind
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion attempt transition');
END;

-- Explicit backstop: no UPDATE of any kind may touch a terminal attempt, so it cannot revive.
CREATE TRIGGER trg_sf_companion_attempts_terminal_immutable
BEFORE UPDATE ON sf_companion_attempts
WHEN OLD.state IN ('final','cancelled','failed','interrupted','unknown')
BEGIN
  SELECT RAISE(ABORT, 'terminal companion attempt is immutable');
END;

CREATE TRIGGER trg_sf_companion_attempts_no_delete
BEFORE DELETE ON sf_companion_attempts
BEGIN
  SELECT RAISE(ABORT, 'companion attempts are retained and cannot be deleted');
END;

-- One accounting row per attempt. `engine`/route fields are nullable only for a partial row
-- created atomically by finalize({usage}) when markSent had no routeMeta; recordModelRun can
-- enrich those null fields. Token counters are nullable integers >= 0, so unknown is NULL and a
-- real zero stays 0. No prompt/response/reasoning text or raw provider error is stored here.
CREATE TABLE sf_companion_model_runs (
  attempt_id          TEXT PRIMARY KEY
                        REFERENCES sf_companion_attempts(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  owner_id            TEXT NOT NULL
                        CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  engine              TEXT CHECK(engine IS NULL OR engine IN ('direct','native')),
  provider_route      TEXT
                        CHECK(provider_route IS NULL OR (
                          length(trim(provider_route)) > 0 AND length(provider_route) <= 512
                          AND provider_route = trim(provider_route)
                        )),
  model_ref           TEXT
                        CHECK(model_ref IS NULL OR (
                          length(trim(model_ref)) > 0 AND length(model_ref) <= 512 AND model_ref = trim(model_ref)
                        )),
  started_at          TEXT NOT NULL
                        CHECK(length(started_at) = 24 AND started_at GLOB '????-??-??T??:??:??.???Z'
                              AND julianday(started_at) IS NOT NULL),
  ended_at            TEXT NOT NULL
                        CHECK(length(ended_at) = 24 AND ended_at GLOB '????-??-??T??:??:??.???Z'
                              AND julianday(ended_at) IS NOT NULL),
  first_token_at      TEXT
                        CHECK(first_token_at IS NULL OR (length(first_token_at) = 24
                              AND first_token_at GLOB '????-??-??T??:??:??.???Z'
                              AND julianday(first_token_at) IS NOT NULL)),
  finish_kind         TEXT NOT NULL CHECK(finish_kind IN ('stop','tool-calls','max-tokens','aborted','error')),
  input_tokens        INTEGER CHECK(input_tokens IS NULL OR (typeof(input_tokens) = 'integer' AND input_tokens >= 0)),
  output_tokens       INTEGER CHECK(output_tokens IS NULL OR (typeof(output_tokens) = 'integer' AND output_tokens >= 0)),
  cache_read_tokens   INTEGER CHECK(cache_read_tokens IS NULL OR (typeof(cache_read_tokens) = 'integer' AND cache_read_tokens >= 0)),
  cache_write_tokens  INTEGER CHECK(cache_write_tokens IS NULL OR (typeof(cache_write_tokens) = 'integer' AND cache_write_tokens >= 0)),
  reasoning_tokens    INTEGER CHECK(reasoning_tokens IS NULL OR (typeof(reasoning_tokens) = 'integer' AND reasoning_tokens >= 0)),
  duration_ms         INTEGER CHECK(duration_ms IS NULL OR (typeof(duration_ms) = 'integer' AND duration_ms >= 0)),
  first_token_ms      INTEGER CHECK(first_token_ms IS NULL OR (typeof(first_token_ms) = 'integer' AND first_token_ms >= 0)),
  tool_call_count     INTEGER CHECK(tool_call_count IS NULL OR (typeof(tool_call_count) = 'integer' AND tool_call_count >= 0)),
  fallback_kind       TEXT CHECK(fallback_kind IS NULL OR fallback_kind IN ('none','local')),
  error_code          TEXT
                        CHECK(error_code IS NULL OR error_code IN (
                          'owner_cancelled','owner_interrupted','session_closed','client_disconnected',
                          'send_outcome_unknown','lease_expired','requested_expired','result_missing',
                          'provider_error','provider_timeout','transport_error','provider_aborted'
                        )),
  version             INTEGER NOT NULL DEFAULT 1 CHECK(typeof(version) = 'integer' AND version >= 1),
  CHECK((engine IS NULL AND provider_route IS NULL AND model_ref IS NULL)
        OR (engine IS NOT NULL AND provider_route IS NOT NULL AND model_ref IS NOT NULL)),
  CHECK(engine IS NOT NULL OR fallback_kind IS NULL),
  CHECK(julianday(ended_at) >= julianday(started_at)),
  CHECK(first_token_at IS NULL OR (
    julianday(first_token_at) >= julianday(started_at) AND julianday(first_token_at) <= julianday(ended_at)
  )),
  CHECK(first_token_at IS NOT NULL OR first_token_ms IS NULL)
);

CREATE INDEX idx_sf_companion_model_runs_owner
  ON sf_companion_model_runs(owner_id, started_at DESC, attempt_id);

CREATE TRIGGER trg_sf_companion_model_runs_insert_guard
BEFORE INSERT ON sf_companion_model_runs
WHEN NOT EXISTS (
  SELECT 1 FROM sf_companion_attempts a
   WHERE a.id = NEW.attempt_id AND a.owner_id = NEW.owner_id AND a.sent_at IS NOT NULL
)
BEGIN
  SELECT RAISE(ABORT, 'companion model run requires a sent attempt of the same owner');
END;

CREATE TRIGGER trg_sf_companion_model_runs_update_guard
BEFORE UPDATE ON sf_companion_model_runs
WHEN NEW.attempt_id IS NOT OLD.attempt_id
  OR NEW.owner_id IS NOT OLD.owner_id
  OR NEW.version <> OLD.version + 1
BEGIN
  SELECT RAISE(ABORT, 'companion model run identity is immutable; updates must bump version');
END;

CREATE TRIGGER trg_sf_companion_model_runs_no_delete
BEFORE DELETE ON sf_companion_model_runs
BEGIN
  SELECT RAISE(ABORT, 'companion model runs are append-only accounting evidence and cannot be deleted');
END;

