-- SuperFish control v25 -> v26 — short-lived owner gesture capabilities for Companion actions.
--
-- Additive only. A capability lets the authenticated owner confirm ONE exact bounded action
-- against ONE target revision (and optional bubble). It is not a permission grant, tool scope,
-- model route, memory scope or operator identity. First-phase action and target-kind
-- whitelists are closed and deliberately exclude tools, grants, settings and generic admin.
--
-- Secrets: only the lowercase SHA-256 of a 256-bit random token is stored (token_hash, UNIQUE).
-- The plaintext token is returned once by issue and never appears in this schema or audit.
-- target_revision is a type-tagged canonical key ('n:<positive integer>' / 's:<string>') so a
-- numeric revision can never be confused with the string that prints the same.
--
-- Lifecycle: unconsumed -> consumed('allowed') | unconsumed -> revoked. Binding columns are
-- immutable, consumed/revoked rows are retained tombstones (no delete, single-use forever),
-- and audit events are append-only with no token/hash columns. Cleanup is intentionally not
-- automatic; do not drop tombstones to make a replayed token acceptable again.

CREATE TABLE sf_companion_action_capabilities (
  id                TEXT PRIMARY KEY
                      CHECK(length(trim(id)) > 0 AND length(id) <= 128 AND id = trim(id)),
  owner_id          TEXT NOT NULL
                      CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  action            TEXT NOT NULL
                      CHECK(action IN (
                        'self_revision.propose_approve',
                        'self_revision.reject',
                        'self_revision.activate',
                        'self_revision.rollback',
                        'proposal.confirm',
                        'proposal.dismiss'
                      )),
  target_kind       TEXT NOT NULL
                      CHECK(target_kind IN ('companion_message','self_revision','proposal')),
  target_id         TEXT NOT NULL
                      CHECK(length(trim(target_id)) > 0 AND length(target_id) <= 256 AND target_id = trim(target_id)),
  target_revision   TEXT NOT NULL
                      CHECK(length(target_revision) BETWEEN 3 AND 130
                            AND target_revision = trim(target_revision)
                            AND (target_revision GLOB 'n:[1-9]*' OR target_revision GLOB 's:?*')),
  bubble_id         TEXT
                      CHECK(bubble_id IS NULL OR (length(trim(bubble_id)) > 0 AND length(bubble_id) <= 256 AND bubble_id = trim(bubble_id))),
  issued_by_kind    TEXT NOT NULL CHECK(issued_by_kind = 'owner'),
  issued_by_id      TEXT NOT NULL
                      CHECK(length(trim(issued_by_id)) > 0 AND length(issued_by_id) <= 128 AND issued_by_id = trim(issued_by_id)),
  nonce             TEXT
                      CHECK(nonce IS NULL OR (length(trim(nonce)) > 0 AND length(nonce) <= 128 AND nonce = trim(nonce))),
  token_hash        TEXT NOT NULL UNIQUE
                      CHECK(length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  ttl_seconds       INTEGER NOT NULL CHECK(typeof(ttl_seconds) = 'integer' AND ttl_seconds BETWEEN 1 AND 300),
  created_at        TEXT NOT NULL
                      CHECK(length(created_at) = 24 AND created_at GLOB '????-??-??T??:??:??.???Z'
                            AND julianday(created_at) IS NOT NULL),
  expires_at        TEXT NOT NULL
                      CHECK(length(expires_at) = 24 AND expires_at GLOB '????-??-??T??:??:??.???Z'
                            AND julianday(expires_at) IS NOT NULL),
  consumed_at       TEXT
                      CHECK(consumed_at IS NULL OR (length(consumed_at) = 24
                            AND consumed_at GLOB '????-??-??T??:??:??.???Z'
                            AND julianday(consumed_at) IS NOT NULL)),
  consumed_outcome  TEXT CHECK(consumed_outcome IS NULL OR consumed_outcome = 'allowed'),
  revoked_at        TEXT
                      CHECK(revoked_at IS NULL OR (length(revoked_at) = 24
                            AND revoked_at GLOB '????-??-??T??:??:??.???Z'
                            AND julianday(revoked_at) IS NOT NULL)),
  revoke_reason     TEXT
                      CHECK(revoke_reason IS NULL OR (length(trim(revoke_reason)) > 0 AND length(revoke_reason) <= 200 AND revoke_reason = trim(revoke_reason))),
  version           INTEGER NOT NULL DEFAULT 1 CHECK(typeof(version) = 'integer' AND version >= 1),
  CHECK(issued_by_id = owner_id),
  CHECK(julianday(expires_at) > julianday(created_at)),
  CHECK((julianday(expires_at) - julianday(created_at)) * 86400.0 BETWEEN ttl_seconds - 0.01 AND ttl_seconds + 0.01),
  CHECK((consumed_at IS NULL AND consumed_outcome IS NULL)
        OR (consumed_at IS NOT NULL AND consumed_outcome = 'allowed')),
  CHECK((revoked_at IS NULL AND revoke_reason IS NULL)
        OR (revoked_at IS NOT NULL AND revoke_reason IS NOT NULL)),
  CHECK(consumed_at IS NULL OR revoked_at IS NULL),
  CHECK(consumed_at IS NULL OR julianday(consumed_at) >= julianday(created_at)),
  CHECK(revoked_at IS NULL OR julianday(revoked_at) >= julianday(created_at))
);

CREATE INDEX idx_sf_companion_action_capabilities_owner
  ON sf_companion_action_capabilities(owner_id, created_at DESC, id DESC);
CREATE INDEX idx_sf_companion_action_capabilities_live
  ON sf_companion_action_capabilities(owner_id, expires_at)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE sf_companion_action_capability_audit (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  capability_id  TEXT NOT NULL
                   REFERENCES sf_companion_action_capabilities(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  owner_id       TEXT NOT NULL
                   CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  action         TEXT NOT NULL
                   CHECK(action IN (
                     'self_revision.propose_approve',
                     'self_revision.reject',
                     'self_revision.activate',
                     'self_revision.rollback',
                     'proposal.confirm',
                     'proposal.dismiss'
                   )),
  event          TEXT NOT NULL CHECK(event IN ('issued','consumed','revoked')),
  at             TEXT NOT NULL
                   CHECK(length(at) = 24 AND at GLOB '????-??-??T??:??:??.???Z'
                         AND julianday(at) IS NOT NULL)
);

CREATE INDEX idx_sf_companion_action_capability_audit_cap
  ON sf_companion_action_capability_audit(capability_id, seq);

-- A row must be born unconsumed, unrevoked, at version 1, issued by its own bound owner.
CREATE TRIGGER trg_sf_companion_action_capabilities_insert_guard
BEFORE INSERT ON sf_companion_action_capabilities
WHEN NEW.issued_by_kind <> 'owner'
  OR NEW.issued_by_id <> NEW.owner_id
  OR NEW.consumed_at IS NOT NULL OR NEW.consumed_outcome IS NOT NULL
  OR NEW.revoked_at IS NOT NULL OR NEW.revoke_reason IS NOT NULL
  OR NEW.version <> 1
BEGIN
  SELECT RAISE(ABORT, 'invalid companion action capability issuance');
END;

-- Action/target/token-hash/lifetime bindings can never be rewritten after issue.
CREATE TRIGGER trg_sf_companion_action_capabilities_binding_immutable
BEFORE UPDATE OF id, owner_id, action, target_kind, target_id, target_revision, bubble_id,
  issued_by_kind, issued_by_id, nonce, token_hash, ttl_seconds, created_at, expires_at
ON sf_companion_action_capabilities
BEGIN
  SELECT RAISE(ABORT, 'companion action capability binding is immutable');
END;

-- Only two legal lifecycle edges exist, each bumping version by exactly one. Consumption must
-- happen strictly before expiry; nothing may be consumed twice or revoked after consumption.
CREATE TRIGGER trg_sf_companion_action_capabilities_transition
BEFORE UPDATE ON sf_companion_action_capabilities
WHEN NOT (
  (
    OLD.consumed_at IS NULL AND OLD.revoked_at IS NULL
    AND NEW.consumed_at IS NOT NULL AND NEW.consumed_outcome = 'allowed'
    AND NEW.revoked_at IS NULL AND NEW.revoke_reason IS NULL
    AND NEW.version = OLD.version + 1
    AND julianday(NEW.consumed_at) < julianday(OLD.expires_at)
  )
  OR (
    OLD.consumed_at IS NULL AND OLD.revoked_at IS NULL
    AND NEW.consumed_at IS NULL AND NEW.consumed_outcome IS NULL
    AND NEW.revoked_at IS NOT NULL AND NEW.revoke_reason IS NOT NULL
    AND NEW.version = OLD.version + 1
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion action capability transition');
END;

-- Tombstones are permanent so a replayed token can never become acceptable again.
CREATE TRIGGER trg_sf_companion_action_capabilities_no_delete
BEFORE DELETE ON sf_companion_action_capabilities
BEGIN
  SELECT RAISE(ABORT, 'companion action capabilities are retained and cannot be deleted');
END;

CREATE TRIGGER trg_sf_companion_action_capability_audit_no_update
BEFORE UPDATE ON sf_companion_action_capability_audit
BEGIN
  SELECT RAISE(ABORT, 'companion action capability audit is append-only');
END;

CREATE TRIGGER trg_sf_companion_action_capability_audit_no_delete
BEFORE DELETE ON sf_companion_action_capability_audit
BEGIN
  SELECT RAISE(ABORT, 'companion action capability audit is append-only');
END;

ANALYZE;
