-- SuperFish v3.9 Control DB — Remote Avatar Phase1B deferred bridge (control v23 -> v24), additive.
--
-- The frozen Phase1A 0023 schema stays byte-for-byte untouched. This migration adds only the
-- Phase1B bridge wire/audit columns and tables required by docs/ARCHITECTURE-REMOTE-AVATAR.md
-- v0.9 (§18.2, §19.2-§19.3, §20.1-§20.2):
--   * bridge request ingest ACK persistence (bytes are deterministic and retried unchanged),
--   * signed local answer snapshot (Ed25519; private key never stored in SQLite),
--   * immutable finalizing manifest items,
--   * competing worker-final evidence for determinate conflict handling,
--   * server-authoritative hashed grant authorization versions,
--   * answer-key trust metadata (public material only) and immutable lifecycle timestamps,
--   * per-endpoint lane fairness/backoff telemetry and persistent cursor companion state.
--
-- No table or column from the deleted legacy schema is resurrected: sf_events remains the single
-- semantic ledger; sf_avatar_bridge_resumes stays the immutable unique child anchor; there are no
-- jobs.resume_from_bridge_id / consumed_answer_version columns.

ALTER TABLE sf_avatar_bridge_requests ADD COLUMN answer_signature_json TEXT
  CHECK (answer_signature_json IS NULL OR (json_valid(answer_signature_json) AND json_type(answer_signature_json) = 'object'));
ALTER TABLE sf_avatar_bridge_requests ADD COLUMN ack_json TEXT
  CHECK (ack_json IS NULL OR (json_valid(ack_json) AND json_type(ack_json) = 'object'));
ALTER TABLE sf_avatar_bridge_requests ADD COLUMN ack_sha256 TEXT
  CHECK (ack_sha256 IS NULL OR (length(ack_sha256) = 71 AND substr(ack_sha256, 1, 7) = 'sha256:'));
ALTER TABLE sf_avatar_bridge_requests ADD COLUMN ack_written_at TEXT;
ALTER TABLE sf_avatar_bridge_requests ADD COLUMN ack_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(ack_attempts) = 'integer' AND ack_attempts >= 0);
ALTER TABLE sf_avatar_bridge_requests ADD COLUMN orphan_reason TEXT NOT NULL DEFAULT '';

-- A retry confirmation can produce at most one new bridge request; this is a second backstop
-- behind canonical confirmationHash-derived request ids.
CREATE UNIQUE INDEX uq_sf_avatar_bridge_confirmation_ref
  ON sf_avatar_bridge_requests (confirmation_ref)
  WHERE confirmation_ref IS NOT NULL;

-- Immutable manifest collected by the worker after DSH exited. The canonical hash formula remains
-- domain/avatar.ts computeAvatarBridgeManifestHash; this table stores the same three item fields so
-- finalization never relies on mutable remote request files or model text.
CREATE TABLE sf_avatar_bridge_manifest_items (
  job_id          TEXT NOT NULL REFERENCES sf_avatar_jobs (job_id) ON DELETE RESTRICT,
  request_id      TEXT NOT NULL CHECK (length(trim(request_id)) > 0 AND length(request_id) <= 128),
  request_hash    TEXT NOT NULL CHECK (length(request_hash) = 71 AND substr(request_hash, 1, 7) = 'sha256:'),
  expires_at      TEXT NOT NULL CHECK (length(expires_at) > 0),
  PRIMARY KEY (job_id, request_id)
);
CREATE INDEX idx_sf_avatar_bridge_manifest_items_request
  ON sf_avatar_bridge_manifest_items (request_id);

-- One row per distinct valid worker final claim. Identical replays dedupe; conflicting valid claims
-- can be detected without letting the last writer pick the terminal state.
CREATE TABLE sf_avatar_bridge_final_evidence (
  evidence_id          TEXT PRIMARY KEY CHECK (length(trim(evidence_id)) > 0 AND length(evidence_id) <= 128),
  job_id               TEXT NOT NULL REFERENCES sf_avatar_jobs (job_id) ON DELETE RESTRICT,
  claim_hash           TEXT NOT NULL CHECK (length(claim_hash) = 71 AND substr(claim_hash, 1, 7) = 'sha256:'),
  status               TEXT NOT NULL CHECK (status IN ('completed', 'needs_local', 'failed', 'cancelled', 'interrupted', 'indeterminate')),
  fencing_token        INTEGER CHECK (fencing_token IS NULL OR (typeof(fencing_token) = 'integer' AND fencing_token >= 0)),
  manifest_hash        TEXT,
  deferred_ids_json    TEXT NOT NULL DEFAULT '[]'
                        CHECK (json_valid(deferred_ids_json) AND json_type(deferred_ids_json) = 'array'),
  remote_session_id    TEXT,
  evidence_json        TEXT NOT NULL DEFAULT '{}'
                        CHECK (json_valid(evidence_json) AND json_type(evidence_json) = 'object'),
  conflict             INTEGER NOT NULL DEFAULT 0 CHECK (conflict IN (0, 1)),
  observed_at          TEXT NOT NULL CHECK (length(observed_at) > 0),
  UNIQUE (job_id, claim_hash)
);
CREATE INDEX idx_sf_avatar_bridge_final_evidence_job
  ON sf_avatar_bridge_final_evidence (job_id, observed_at);

-- Server-authoritative structured grant snapshots. The caller never supplies grantId/version:
-- source_ref_hash is computed from the current relevant PolicyEngine rows, allowed kinds, subject
-- and expiry; any change produces a new monotonic grant_version for the endpoint.
CREATE TABLE sf_avatar_bridge_grants (
  grant_id           TEXT PRIMARY KEY CHECK (length(trim(grant_id)) > 0 AND length(grant_id) <= 160),
  endpoint_id        TEXT NOT NULL REFERENCES sf_avatar_endpoints (endpoint_id) ON DELETE RESTRICT,
  membership_id      TEXT NOT NULL REFERENCES sf_project_memberships (membership_id) ON DELETE RESTRICT,
  project_id         TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE RESTRICT,
  grant_version      INTEGER NOT NULL CHECK (typeof(grant_version) = 'integer' AND grant_version >= 1),
  allowed_kinds_json TEXT NOT NULL CHECK (json_valid(allowed_kinds_json) AND json_type(allowed_kinds_json) = 'array'),
  source_ref_hash    TEXT NOT NULL CHECK (length(source_ref_hash) = 71 AND substr(source_ref_hash, 1, 7) = 'sha256:'),
  expires_at         TEXT NOT NULL CHECK (length(expires_at) > 0),
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
  created_at         TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at         TEXT NOT NULL CHECK (length(updated_at) > 0),
  UNIQUE (endpoint_id, grant_version)
);
CREATE INDEX idx_sf_avatar_bridge_grants_endpoint_status
  ON sf_avatar_bridge_grants (endpoint_id, status, grant_version);

-- Local answer-signing keys. PRIVATE KEY MATERIAL IS NEVER IN THIS TABLE: private_key_file points
-- at an isolated file below <avatarRoot>/keys (directory 0700 / file 0600, never logged).
CREATE TABLE sf_avatar_answer_keys (
  key_id                TEXT PRIMARY KEY CHECK (length(trim(key_id)) > 0 AND length(key_id) <= 128),
  algorithm             TEXT NOT NULL DEFAULT 'ed25519' CHECK (algorithm = 'ed25519'),
  public_key_pem        TEXT NOT NULL CHECK (length(public_key_pem) > 0),
  fingerprint           TEXT NOT NULL UNIQUE CHECK (length(fingerprint) = 71 AND substr(fingerprint, 1, 7) = 'sha256:'),
  private_key_file      TEXT NOT NULL CHECK (length(private_key_file) > 0 AND length(private_key_file) <= 1024),
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'grace', 'revoked')),
  created_at            TEXT NOT NULL CHECK (length(created_at) > 0),
  activated_at          TEXT NOT NULL CHECK (length(activated_at) > 0),
  grace_until           TEXT,
  revoked_at            TEXT,
  provisioned_at        TEXT,
  provision_event_id    TEXT,
  CHECK (status <> 'active' OR revoked_at IS NULL)
);
CREATE INDEX idx_sf_avatar_answer_keys_status ON sf_avatar_answer_keys (status, created_at);

-- Persistent per-endpoint lane scheduling state (bridge_cursor on sf_avatar_endpoints remains the
-- monotonic committed-ingest counter). Slow endpoints back off independently; resets on success.
CREATE TABLE sf_avatar_bridge_lane_state (
  endpoint_id          TEXT PRIMARY KEY REFERENCES sf_avatar_endpoints (endpoint_id) ON DELETE CASCADE,
  last_poll_at         TEXT,
  next_eligible_at     TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0
                        CHECK (typeof(consecutive_failures) = 'integer' AND consecutive_failures >= 0),
  total_polls          INTEGER NOT NULL DEFAULT 0
                        CHECK (typeof(total_polls) = 'integer' AND total_polls >= 0),
  total_ingested       INTEGER NOT NULL DEFAULT 0
                        CHECK (typeof(total_ingested) = 'integer' AND total_ingested >= 0),
  total_acks           INTEGER NOT NULL DEFAULT 0
                        CHECK (typeof(total_acks) = 'integer' AND total_acks >= 0),
  last_error           TEXT NOT NULL DEFAULT '',
  updated_at           TEXT NOT NULL CHECK (length(updated_at) > 0)
);

ANALYZE;
