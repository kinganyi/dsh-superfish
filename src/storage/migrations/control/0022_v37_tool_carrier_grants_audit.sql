-- SuperFish v3.7 Control DB — tool carrier durable authority + permission audit ledger,
-- control v21 -> v22.
--
-- Purely additive. Three dedicated tables (never the generic sf_audit):
--   * sf_tool_carrier_grants — immutable/versioned grants. Each (grant_id, version) row is
--     write-once; the only permitted mutation is the one-way revocation transition
--     revoked_at NULL -> ISO time (with updated_at). No physical delete and no in-place edit
--     of scope/tool/expiry fields. Versions must strictly increase per grant_id.
--   * sf_tool_carrier_audit  — append-only permission decision ledger. It carries ids,
--     grant revision, tool/tool_kind, normalized scope, decision/code, args DIGEST and time;
--     it has no column for a token, raw arguments, raw output or a stack trace.
--   * sf_tool_carrier_spent  — append-only consumption ledger used for one-time grant and
--     request/token replay denial across restarts. Only SHA-256 digests are stored; raw
--     one-time tokens are never persisted and a restart never re-enables an old token.
--
-- ToolGrant has no companion_id (grants are owner/broker/tools/scopes scoped); the companion is
-- bound per call and is recorded on each audit event. No redundant companion column is added.

CREATE TABLE sf_tool_carrier_grants (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  grant_id      TEXT NOT NULL CHECK (length(trim(grant_id)) > 0 AND length(grant_id) <= 128),
  version       INTEGER NOT NULL CHECK (typeof(version) = 'integer' AND version >= 1),
  broker_bot_id TEXT NOT NULL CHECK (length(trim(broker_bot_id)) > 0 AND length(broker_bot_id) <= 128),
  owner_id      TEXT NOT NULL CHECK (length(trim(owner_id)) > 0 AND length(owner_id) <= 128),
  tools_json    TEXT NOT NULL CHECK (json_valid(tools_json) AND json_type(tools_json) = 'array'),
  scopes_json   TEXT NOT NULL CHECK (json_valid(scopes_json) AND json_type(scopes_json) = 'array'),
  expires_at    INTEGER NOT NULL CHECK (typeof(expires_at) = 'integer' AND expires_at >= 0),
  one_time      INTEGER NOT NULL DEFAULT 0 CHECK (one_time IN (0, 1)),
  revoked_at    TEXT CHECK (revoked_at IS NULL OR (
                  length(revoked_at) = 24 AND substr(revoked_at, 11, 1) = 'T' AND substr(revoked_at, -1) = 'Z'
                )),
  created_at    TEXT NOT NULL CHECK (
                  length(created_at) = 24 AND substr(created_at, 11, 1) = 'T' AND substr(created_at, -1) = 'Z'
                ),
  updated_at    TEXT NOT NULL CHECK (
                  length(updated_at) = 24 AND substr(updated_at, 11, 1) = 'T' AND substr(updated_at, -1) = 'Z'
                ),
  UNIQUE (grant_id, version),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CHECK (updated_at >= created_at)
);

CREATE INDEX idx_sf_tool_carrier_grants_owner
  ON sf_tool_carrier_grants (owner_id, grant_id, version);
CREATE INDEX idx_sf_tool_carrier_grants_broker
  ON sf_tool_carrier_grants (broker_bot_id, grant_id, version);

-- Strict monotonic revisions: duplicate, older or out-of-order versions are rejected even by
-- a direct SQL INSERT, not only by the store method.
CREATE TRIGGER trg_sf_tool_carrier_grants_version_guard
BEFORE INSERT ON sf_tool_carrier_grants
WHEN EXISTS (
  SELECT 1 FROM sf_tool_carrier_grants
  WHERE grant_id = NEW.grant_id AND version >= NEW.version
)
BEGIN
  SELECT RAISE(ABORT, 'TOOL_CARRIER_GRANT_VERSION_CONFLICT: grant version must strictly increase');
END;

CREATE TRIGGER trg_sf_tool_carrier_grants_no_delete
BEFORE DELETE ON sf_tool_carrier_grants
BEGIN
  SELECT RAISE(ABORT, 'TOOL_CARRIER_GRANT_IMMUTABLE: grants cannot be deleted');
END;

-- Only a first-time revocation may change a row: revoked_at NULL -> non-NULL and updated_at
-- (not earlier than before). Every other UPDATE, including clearing/rewriting revoked_at, is
-- rejected at the database boundary.
CREATE TRIGGER trg_sf_tool_carrier_grants_only_revoke_update
BEFORE UPDATE ON sf_tool_carrier_grants
WHEN
  NEW.id IS NOT OLD.id
  OR NEW.grant_id IS NOT OLD.grant_id
  OR NEW.version IS NOT OLD.version
  OR NEW.broker_bot_id IS NOT OLD.broker_bot_id
  OR NEW.owner_id IS NOT OLD.owner_id
  OR NEW.tools_json IS NOT OLD.tools_json
  OR NEW.scopes_json IS NOT OLD.scopes_json
  OR NEW.expires_at IS NOT OLD.expires_at
  OR NEW.one_time IS NOT OLD.one_time
  OR NEW.created_at IS NOT OLD.created_at
  OR NOT (
    OLD.revoked_at IS NULL
    AND NEW.revoked_at IS NOT NULL
    AND NEW.updated_at >= OLD.updated_at
  )
BEGIN
  SELECT RAISE(ABORT, 'TOOL_CARRIER_GRANT_IMMUTABLE: only the one-way revocation may change revoked_at/updated_at');
END;

CREATE TABLE sf_tool_carrier_audit (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  audit_id        TEXT NOT NULL UNIQUE CHECK (length(trim(audit_id)) > 0 AND length(audit_id) <= 128),
  grant_id        TEXT NOT NULL CHECK (length(trim(grant_id)) > 0 AND length(grant_id) <= 128),
  grant_version   INTEGER CHECK (grant_version IS NULL OR (typeof(grant_version) = 'integer' AND grant_version >= 1)),
  broker_bot_id   TEXT NOT NULL CHECK (length(trim(broker_bot_id)) > 0 AND length(broker_bot_id) <= 128),
  owner_id        TEXT NOT NULL CHECK (length(owner_id) <= 128),
  companion_id    TEXT NOT NULL CHECK (length(companion_id) <= 128),
  conversation_id TEXT NOT NULL CHECK (length(conversation_id) <= 128),
  turn_id         TEXT NOT NULL CHECK (length(turn_id) <= 128),
  request_id      TEXT NOT NULL CHECK (length(request_id) <= 128),
  tool            TEXT NOT NULL CHECK (length(trim(tool)) > 0 AND length(tool) <= 128),
  tool_kind       TEXT CHECK (tool_kind IS NULL OR tool_kind IN ('read', 'write', 'approval', 'publish', 'control')),
  scopes_json     TEXT NOT NULL CHECK (json_valid(scopes_json) AND json_type(scopes_json) = 'array'),
  decision        TEXT NOT NULL CHECK (decision IN ('success', 'denied', 'confirmation_required', 'error')),
  code            TEXT NOT NULL CHECK (length(trim(code)) > 0 AND length(code) <= 64),
  args_digest     TEXT CHECK (args_digest IS NULL OR (
                    length(args_digest) = 71 AND substr(args_digest, 1, 7) = 'sha256:'
                  )),
  occurred_at     TEXT NOT NULL CHECK (
                    length(occurred_at) = 24 AND substr(occurred_at, 11, 1) = 'T' AND substr(occurred_at, -1) = 'Z'
                  )
);

CREATE INDEX idx_sf_tool_carrier_audit_grant
  ON sf_tool_carrier_audit (grant_id, grant_version, seq);
CREATE INDEX idx_sf_tool_carrier_audit_owner_companion
  ON sf_tool_carrier_audit (owner_id, companion_id, seq);
CREATE INDEX idx_sf_tool_carrier_audit_request
  ON sf_tool_carrier_audit (request_id, seq);
CREATE INDEX idx_sf_tool_carrier_audit_occurred
  ON sf_tool_carrier_audit (occurred_at);

CREATE TRIGGER trg_sf_tool_carrier_audit_no_update
BEFORE UPDATE ON sf_tool_carrier_audit
BEGIN
  SELECT RAISE(ABORT, 'TOOL_CARRIER_AUDIT_APPEND_ONLY: audit rows cannot be updated');
END;

CREATE TRIGGER trg_sf_tool_carrier_audit_no_delete
BEFORE DELETE ON sf_tool_carrier_audit
BEGIN
  SELECT RAISE(ABORT, 'TOOL_CARRIER_AUDIT_APPEND_ONLY: audit rows cannot be deleted');
END;

CREATE TABLE sf_tool_carrier_spent (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  request_digest TEXT NOT NULL UNIQUE CHECK (
                   length(request_digest) = 71 AND substr(request_digest, 1, 7) = 'sha256:'
                 ),
  token_digest   TEXT NOT NULL UNIQUE CHECK (
                   length(token_digest) = 71 AND substr(token_digest, 1, 7) = 'sha256:'
                 ),
  grant_id       TEXT NOT NULL CHECK (length(trim(grant_id)) > 0 AND length(grant_id) <= 128),
  grant_version  INTEGER NOT NULL CHECK (typeof(grant_version) = 'integer' AND grant_version >= 1),
  one_time       INTEGER NOT NULL CHECK (one_time IN (0, 1)),
  spent_at       TEXT NOT NULL CHECK (
                   length(spent_at) = 24 AND substr(spent_at, 11, 1) = 'T' AND substr(spent_at, -1) = 'Z'
                 )
);

CREATE INDEX idx_sf_tool_carrier_spent_one_time_grant
  ON sf_tool_carrier_spent (grant_id, grant_version, one_time);

CREATE TRIGGER trg_sf_tool_carrier_spent_no_update
BEFORE UPDATE ON sf_tool_carrier_spent
BEGIN
  SELECT RAISE(ABORT, 'TOOL_CARRIER_SPENT_APPEND_ONLY: spent rows cannot be updated');
END;

CREATE TRIGGER trg_sf_tool_carrier_spent_no_delete
BEFORE DELETE ON sf_tool_carrier_spent
BEGIN
  SELECT RAISE(ABORT, 'TOOL_CARRIER_SPENT_APPEND_ONLY: spent rows cannot be deleted');
END;

ANALYZE;
