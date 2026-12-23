-- SuperFish control v29 -> v30 — Companion capability registry + owner policy (kernel only).
--
-- Additive only. Existing companion tables (profile / identity / threads / messages / records /
-- self-revision / action capabilities / attempts / core memory / thread summaries) are untouched.
--
-- Scope: this schema stores capability MANIFESTS declared by trusted host code and OWNER policy
-- versions for them. It grants nothing by itself, stores no tokens/secrets, registers no real
-- tools and implements no executor, route, UI or gateway. A future Host Gateway must resolve the
-- policy for an exact requested scope before any invocation. "auto_allowed_candidate" is a derived
-- risk floor, never an authorization.
--
-- Immutability model (chosen: append-only manifest + append-only policy versions, latest = active):
--   * sf_companion_capability_registry rows are immutable: no UPDATE and no DELETE. `riskFloor`
--     is derived by CHECK from riskClass + idempotent + effectKind, so it cannot be forged or
--     lowered by a caller. `stableKey` = sourceId || ':' || toolName and both id and stableKey are
--     unique. `toolProvider` is closed to 'host_gateway' (no direct/native executor marker).
--   * sf_companion_capability_owner_configs is append-only history. config_version starts at 1 and
--     is exactly previous max + 1 per capability (guarded by trigger). No UPDATE and no DELETE is
--     allowed. The row with the highest config_version is the effective policy.
--   * A singleton binding row fixes the store's bound owner. Every config row and every owner audit
--     row must carry that owner; re-opening the DB with another owner is rejected by the store.
--   * allow_auto = 1 is rejected by trigger unless the manifest's derived risk_floor is
--     'auto_allowed_candidate'. A write/egress/execute/destructive manifest can therefore never
--     be flipped to auto by direct SQL either.
--   * allowedScopes is a bounded JSON array of exact scope tokens (0..32 items, 1..128 chars,
--     whitelisted characters). It is never a glob: wildcard characters are rejected by both the
--     store and the insert guard. Empty array means no scope is allowed (never "allow all").
--   * budget is NULL or an object with EXACTLY { maxCallsPerWindow: 1..1000, windowSeconds:
--       1..86400 }. It is configuration only; this migration does not count calls.
--   * expires_at is NULL or a canonical UTC instant strictly after configured_at; the resolver
--     denies at now >= expires_at.
--   * sf_companion_capability_audit is append-only (no UPDATE / no DELETE) and is written in the
--     same transaction as the register/configure write. It stores only actor kind/id, action,
--     capability id, target version, optional owner note as reason, and timestamp.

CREATE TABLE sf_companion_capability_owner_binding (
  singleton  INTEGER PRIMARY KEY CHECK(singleton = 1),
  owner_id   TEXT NOT NULL UNIQUE
               CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  bound_at   TEXT NOT NULL
               CHECK(length(bound_at) = 24 AND bound_at GLOB '????-??-??T??:??:??.???Z'
                     AND julianday(bound_at) IS NOT NULL)
);

CREATE TRIGGER trg_sf_companion_capability_owner_binding_no_update
BEFORE UPDATE ON sf_companion_capability_owner_binding
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_capability_owner_binding is immutable');
END;

CREATE TRIGGER trg_sf_companion_capability_owner_binding_no_delete
BEFORE DELETE ON sf_companion_capability_owner_binding
BEGIN
  SELECT RAISE(ABORT, 'sf_companion_capability_owner_binding is immutable');
END;

CREATE TABLE sf_companion_capability_registry (
  id                    TEXT PRIMARY KEY
                          CHECK(length(id) BETWEEN 4 AND 128 AND id = trim(id) AND id GLOB 'cp_?*'),
  stable_key            TEXT NOT NULL UNIQUE
                          CHECK(length(stable_key) BETWEEN 3 AND 256
                            AND stable_key = trim(stable_key)
                            AND stable_key = source_id || ':' || tool_name),
  source_id             TEXT NOT NULL
                          CHECK(length(source_id) BETWEEN 1 AND 64
                            AND source_id = trim(source_id)
                            AND instr(source_id, ' ') = 0
                            AND instr(source_id, char(9)) = 0
                            AND instr(source_id, char(10)) = 0
                            AND instr(source_id, char(13)) = 0),
  tool_name             TEXT NOT NULL
                          CHECK(length(tool_name) BETWEEN 1 AND 128
                            AND tool_name = trim(tool_name)
                            AND instr(tool_name, ' ') = 0
                            AND instr(tool_name, char(9)) = 0
                            AND instr(tool_name, char(10)) = 0
                            AND instr(tool_name, char(13)) = 0),
  display_name          TEXT NOT NULL
                          CHECK(length(display_name) BETWEEN 1 AND 120 AND display_name = trim(display_name)),
  description           TEXT NOT NULL DEFAULT ''
                          CHECK(length(description) <= 500 AND description = trim(description)),
  source                TEXT NOT NULL
                          CHECK(source IN ('native','plugin','superfish','mcp','carrier')),
  source_ref            TEXT NOT NULL
                          CHECK(length(source_ref) BETWEEN 1 AND 256 AND source_ref = trim(source_ref)),
  risk_class            TEXT NOT NULL
                          CHECK(risk_class IN ('read','write','egress','execute','destructive')),
  effect_kind           TEXT NOT NULL
                          CHECK(effect_kind IN ('none_read','local_write','external_write','network','local_exec')),
  idempotent            INTEGER NOT NULL CHECK(idempotent IN (0, 1)),
  risk_floor            TEXT NOT NULL
                          CHECK(risk_floor IN ('owner_confirm','auto_allowed_candidate')),
  tool_provider         TEXT NOT NULL CHECK(tool_provider = 'host_gateway'),
  input_schema_json     TEXT NOT NULL
                          CHECK(json_valid(input_schema_json)
                            AND json_type(input_schema_json) = 'object'
                            AND length(input_schema_json) BETWEEN 2 AND 8192),
  input_schema_digest   TEXT NOT NULL
                          CHECK(length(input_schema_digest) = 64
                            AND input_schema_digest NOT GLOB '*[^0-9a-f]*'),
  args_digest_required  INTEGER NOT NULL DEFAULT 1 CHECK(args_digest_required IN (0, 1)),
  enabled               INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  production_ready      INTEGER NOT NULL DEFAULT 0 CHECK(production_ready IN (0, 1)),
  registered_at         TEXT NOT NULL
                          CHECK(length(registered_at) = 24 AND registered_at GLOB '????-??-??T??:??:??.???Z'
                                AND julianday(registered_at) IS NOT NULL),
  updated_at            TEXT NOT NULL
                          CHECK(length(updated_at) = 24 AND updated_at GLOB '????-??-??T??:??:??.???Z'
                                AND julianday(updated_at) IS NOT NULL),
  CHECK(updated_at = registered_at),
  CHECK(risk_floor = CASE
    WHEN risk_class = 'read' AND idempotent = 1 AND effect_kind = 'none_read' THEN 'auto_allowed_candidate'
    ELSE 'owner_confirm'
  END)
);

CREATE INDEX idx_sf_companion_capability_registry_source
  ON sf_companion_capability_registry(source, source_id);

-- Manifests are immutable. Re-registering the same stableKey with different content is a conflict;
-- a changed risk declaration needs a new stableKey and a fresh host registration, never a rewrite.
CREATE TRIGGER trg_sf_companion_capability_registry_no_update
BEFORE UPDATE ON sf_companion_capability_registry
BEGIN
  SELECT RAISE(ABORT, 'companion capability manifests are immutable');
END;

CREATE TRIGGER trg_sf_companion_capability_registry_no_delete
BEFORE DELETE ON sf_companion_capability_registry
BEGIN
  SELECT RAISE(ABORT, 'companion capability manifests are retained and cannot be deleted');
END;

CREATE TABLE sf_companion_capability_owner_configs (
  capability_id         TEXT NOT NULL
                          REFERENCES sf_companion_capability_registry(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  config_version        INTEGER NOT NULL CHECK(typeof(config_version) = 'integer' AND config_version >= 1),
  owner_id              TEXT NOT NULL
                          CHECK(length(trim(owner_id)) > 0 AND length(owner_id) <= 128 AND owner_id = trim(owner_id)),
  enabled               INTEGER NOT NULL CHECK(enabled IN (0, 1)),
  allow_auto            INTEGER NOT NULL DEFAULT 0 CHECK(allow_auto IN (0, 1)),
  allowed_scopes_json   TEXT NOT NULL DEFAULT '[]'
                          CHECK(json_valid(allowed_scopes_json)
                            AND json_type(allowed_scopes_json) = 'array'
                            AND json_array_length(allowed_scopes_json) BETWEEN 0 AND 32
                            AND length(allowed_scopes_json) <= 8192),
  budget_json           TEXT
                          CHECK(budget_json IS NULL OR (
                            json_valid(budget_json)
                            AND json_type(budget_json) = 'object'
                            AND COALESCE(json_type(budget_json, '$.maxCallsPerWindow'), '') = 'integer'
                            AND COALESCE(json_type(budget_json, '$.windowSeconds'), '') = 'integer'
                            AND COALESCE(json_extract(budget_json, '$.maxCallsPerWindow'), 0) BETWEEN 1 AND 1000
                            AND COALESCE(json_extract(budget_json, '$.windowSeconds'), 0) BETWEEN 1 AND 86400
                            AND length(budget_json) <= 256
                          )),
  expires_at            TEXT
                          CHECK(expires_at IS NULL OR (length(expires_at) = 24
                                AND expires_at GLOB '????-??-??T??:??:??.???Z'
                                AND julianday(expires_at) IS NOT NULL)),
  note                  TEXT
                          CHECK(note IS NULL OR (length(trim(note)) BETWEEN 1 AND 500 AND note = trim(note))),
  configured_at         TEXT NOT NULL
                          CHECK(length(configured_at) = 24 AND configured_at GLOB '????-??-??T??:??:??.???Z'
                                AND julianday(configured_at) IS NOT NULL),
  configured_by_kind    TEXT NOT NULL CHECK(configured_by_kind = 'owner'),
  configured_by_id      TEXT NOT NULL
                          CHECK(length(trim(configured_by_id)) > 0 AND length(configured_by_id) <= 128
                            AND configured_by_id = trim(configured_by_id)),
  PRIMARY KEY(capability_id, config_version),
  CHECK(configured_by_id = owner_id),
  CHECK(expires_at IS NULL OR julianday(expires_at) > julianday(configured_at))
);

CREATE INDEX idx_sf_companion_capability_owner_configs_owner
  ON sf_companion_capability_owner_configs(owner_id, capability_id, config_version DESC);
CREATE INDEX idx_sf_companion_capability_owner_configs_time
  ON sf_companion_capability_owner_configs(owner_id, configured_at DESC, capability_id);

-- Every config version must: belong to the bound owner, act as the owner, be exactly next version,
-- never grant auto on a non-candidate risk floor, carry a bounded exact budget object, carry a
-- canonical non-wildcard scope array, advance time monotonically, and reference a real manifest.
CREATE TRIGGER trg_sf_companion_capability_owner_configs_insert_guard
BEFORE INSERT ON sf_companion_capability_owner_configs
WHEN NEW.owner_id <> (SELECT owner_id FROM sf_companion_capability_owner_binding WHERE singleton = 1)
  OR NEW.configured_by_kind <> 'owner'
  OR NEW.configured_by_id <> NEW.owner_id
  OR NEW.config_version <> (SELECT COALESCE(MAX(config_version), 0) + 1
                              FROM sf_companion_capability_owner_configs
                             WHERE capability_id = NEW.capability_id)
  OR (NEW.allow_auto = 1 AND (SELECT risk_floor FROM sf_companion_capability_registry
                                WHERE id = NEW.capability_id) <> 'auto_allowed_candidate')
  OR (NEW.budget_json IS NOT NULL
      AND (SELECT COUNT(*) FROM json_each(NEW.budget_json)) <> 2)
  OR EXISTS (
    SELECT 1 FROM json_each(NEW.allowed_scopes_json) s
     WHERE s.type <> 'text'
        OR length(s.value) < 1
        OR length(s.value) > 128
        OR s.value NOT GLOB '[A-Za-z0-9]*'
        OR s.value GLOB '*[^A-Za-z0-9_.:@/-]*'
  )
  OR json_array_length(NEW.allowed_scopes_json)
     <> (SELECT COUNT(DISTINCT value) FROM json_each(NEW.allowed_scopes_json))
  OR NEW.configured_at < (SELECT COALESCE(MAX(configured_at), '')
                            FROM sf_companion_capability_owner_configs
                           WHERE capability_id = NEW.capability_id)
  OR NOT EXISTS (SELECT 1 FROM sf_companion_capability_registry WHERE id = NEW.capability_id)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion capability owner config');
END;

CREATE TRIGGER trg_sf_companion_capability_owner_configs_no_update
BEFORE UPDATE ON sf_companion_capability_owner_configs
BEGIN
  SELECT RAISE(ABORT, 'companion capability owner configs are append-only');
END;

CREATE TRIGGER trg_sf_companion_capability_owner_configs_no_delete
BEFORE DELETE ON sf_companion_capability_owner_configs
BEGIN
  SELECT RAISE(ABORT, 'companion capability owner configs are append-only');
END;

CREATE TABLE sf_companion_capability_audit (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_kind      TEXT NOT NULL CHECK(actor_kind IN ('owner','host')),
  actor_id        TEXT NOT NULL
                    CHECK(length(trim(actor_id)) > 0 AND length(actor_id) <= 128 AND actor_id = trim(actor_id)),
  action          TEXT NOT NULL CHECK(action IN ('register','configure')),
  capability_id   TEXT NOT NULL
                    REFERENCES sf_companion_capability_registry(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  target_version  INTEGER NOT NULL CHECK(typeof(target_version) = 'integer' AND target_version >= 1),
  reason          TEXT
                    CHECK(reason IS NULL OR (length(trim(reason)) BETWEEN 1 AND 500 AND reason = trim(reason))),
  at              TEXT NOT NULL
                    CHECK(length(at) = 24 AND at GLOB '????-??-??T??:??:??.???Z'
                          AND julianday(at) IS NOT NULL),
  CHECK((actor_kind = 'host' AND actor_id = 'registry') OR actor_kind = 'owner'),
  CHECK(action <> 'register' OR (actor_kind = 'host' AND actor_id = 'registry' AND target_version = 1))
);

CREATE INDEX idx_sf_companion_capability_audit_capability
  ON sf_companion_capability_audit(capability_id, seq);
CREATE INDEX idx_sf_companion_capability_audit_actor
  ON sf_companion_capability_audit(actor_kind, actor_id, seq);

-- Audit provenance is structurally fixed: registration is written by host:registry; a configure
-- event must name the bound owner and an existing config version owned by that same owner.
CREATE TRIGGER trg_sf_companion_capability_audit_insert_guard
BEFORE INSERT ON sf_companion_capability_audit
WHEN NOT (
  (NEW.action = 'register'
    AND NEW.actor_kind = 'host' AND NEW.actor_id = 'registry' AND NEW.target_version = 1)
  OR (
    NEW.action = 'configure'
    AND NEW.actor_kind = 'owner'
    AND EXISTS (SELECT 1 FROM sf_companion_capability_owner_binding b
                 WHERE b.singleton = 1 AND b.owner_id = NEW.actor_id)
    AND EXISTS (SELECT 1 FROM sf_companion_capability_owner_configs c
                 WHERE c.capability_id = NEW.capability_id
                   AND c.config_version = NEW.target_version
                   AND c.owner_id = NEW.actor_id)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid companion capability audit provenance');
END;

CREATE TRIGGER trg_sf_companion_capability_audit_no_update
BEFORE UPDATE ON sf_companion_capability_audit
BEGIN
  SELECT RAISE(ABORT, 'companion capability audit is append-only');
END;

CREATE TRIGGER trg_sf_companion_capability_audit_no_delete
BEFORE DELETE ON sf_companion_capability_audit
BEGIN
  SELECT RAISE(ABORT, 'companion capability audit is append-only');
END;

ANALYZE;
