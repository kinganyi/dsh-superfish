-- SuperFish v3.8 Control DB — Remote Avatar Phase1A core (control v22 -> v23), purely additive.
--
-- Final schema derived from docs/ARCHITECTURE-REMOTE-AVATAR.md v0.9 with the priority order
-- §20 > §19 > §18 > §17 > §16 > §15 > §14 > §13:
--   * sf_avatar_endpoints        — membership x remote node binding (one non-retired endpoint per membership)
--   * sf_avatar_jobs             — durable avatar jobs. NO resume_from_bridge_id / consumed_answer_version
--                                  columns and NO uq_avatar_job_resume index (§17.2 / §18.1 deleted them).
--   * sf_avatar_bridge_requests  — bridge request domain row (deferred-only, idempotent ingestion).
--   * sf_avatar_bridge_resumes   — immutable answer_version -> unique child job anchor (§16.1 / §18.1).
--   * sf_avatar_outbox           — per-topic delivery states (§17.1). Semantic events live ONLY in sf_events.
--   * sf_avatar_artifacts        — verified local artifact staging metadata (optional table in §6.1).
--
-- Superseded legacy definitions intentionally NOT created:
--   * no sf_avatar_events table (sf_events is the single hash-chained semantic event ledger);
--   * no waiting_local / waiting_user execution states;
--   * no outbox single state enum — CHECK is topic-specific and includes last_sent_at/claimed_at/finalized_at;
--   * no bridge_resumes.state / attempt / last_error (removed by §16.1);
--   * no jobs.resume_from_bridge_id / consumed_answer_version (§17.2 / §18.1);
--   * no HMAC answer path / no inline-only requirement in the schema.
--
-- Foreign keys stay ON (no @disable-foreign-keys directive). Additive only: 0001..0022 untouched.
-- Timestamps are UTC ISO strings written by the service; state string columns are CHECK-constrained.

CREATE TABLE sf_avatar_endpoints (
  endpoint_id                TEXT PRIMARY KEY CHECK (length(trim(endpoint_id)) > 0 AND length(endpoint_id) <= 128),
  membership_id              TEXT NOT NULL REFERENCES sf_project_memberships (membership_id) ON DELETE RESTRICT,
  project_id                 TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE RESTRICT,
  bot_id                     TEXT NOT NULL REFERENCES sf_bots (bot_id) ON DELETE RESTRICT,
  local_session_uid          TEXT NOT NULL REFERENCES sf_sessions (session_uid) ON DELETE RESTRICT,
  node_id                    TEXT NOT NULL REFERENCES sf_runtime_nodes (node_id) ON DELETE RESTRICT,
  node_name_snapshot         TEXT NOT NULL DEFAULT '',
  remote_dsh_home            TEXT NOT NULL CHECK (length(trim(remote_dsh_home)) > 0),
  remote_profile             TEXT NOT NULL CHECK (length(trim(remote_profile)) > 0),
  workspace_dir              TEXT NOT NULL CHECK (length(trim(workspace_dir)) > 0),
  remote_session_id          TEXT,
  avatar_state               TEXT NOT NULL DEFAULT 'provisioning'
                             CHECK (avatar_state IN ('provisioning', 'idle', 'queued', 'running', 'paused', 'offline', 'error', 'retired')),
  enabled                    INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  protocol_version           INTEGER NOT NULL DEFAULT 0 CHECK (typeof(protocol_version) = 'integer' AND protocol_version >= 0),
  capabilities_json          TEXT NOT NULL DEFAULT '{}'
                             CHECK (json_valid(capabilities_json) AND json_type(capabilities_json) = 'object'),
  last_error                 TEXT NOT NULL DEFAULT '',
  supersedes_endpoint_id     TEXT REFERENCES sf_avatar_endpoints (endpoint_id) ON DELETE SET NULL,
  fencing_token              INTEGER NOT NULL DEFAULT 0
                             CHECK (typeof(fencing_token) = 'integer' AND fencing_token >= 0),
  lease_owner                TEXT,
  lease_expires_at           TEXT,
  bridge_cursor              INTEGER NOT NULL DEFAULT 0 CHECK (typeof(bridge_cursor) = 'integer' AND bridge_cursor >= 0),
  next_task_ordinal          INTEGER NOT NULL DEFAULT 0 CHECK (typeof(next_task_ordinal) = 'integer' AND next_task_ordinal >= 0),
  -- §16.4 immutable local trust-store mirror for future answer-key provisioning (unused in Phase1A).
  answer_key_id              TEXT,
  answer_public_key_pem      TEXT,
  answer_key_fingerprint     TEXT,
  answer_key_provisioned_at  TEXT,
  answer_key_provision_event_id TEXT,
  row_version                INTEGER NOT NULL DEFAULT 1 CHECK (typeof(row_version) = 'integer' AND row_version >= 1),
  created_at                 TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at                 TEXT NOT NULL CHECK (length(updated_at) > 0),
  CHECK (updated_at >= created_at),
  CHECK (avatar_state <> 'provisioning' OR enabled IN (0, 1))
);

-- Only 'retired' releases the slot. paused/offline/error/provisioning/running all still occupy it (§13.1).
CREATE UNIQUE INDEX uq_sf_avatar_endpoints_active_membership
  ON sf_avatar_endpoints (membership_id)
  WHERE avatar_state <> 'retired';
CREATE INDEX idx_sf_avatar_endpoints_node ON sf_avatar_endpoints (node_id);
CREATE INDEX idx_sf_avatar_endpoints_project_membership ON sf_avatar_endpoints (project_id, membership_id);
CREATE INDEX idx_sf_avatar_endpoints_state ON sf_avatar_endpoints (avatar_state);
CREATE INDEX idx_sf_avatar_endpoints_remote_session
  ON sf_avatar_endpoints (node_id, remote_session_id)
  WHERE remote_session_id IS NOT NULL;

CREATE TABLE sf_avatar_jobs (
  job_id                     TEXT PRIMARY KEY CHECK (length(trim(job_id)) > 0 AND length(job_id) <= 128),
  endpoint_id                TEXT NOT NULL REFERENCES sf_avatar_endpoints (endpoint_id) ON DELETE RESTRICT,
  membership_id              TEXT NOT NULL REFERENCES sf_project_memberships (membership_id) ON DELETE RESTRICT,
  project_id                 TEXT NOT NULL REFERENCES sf_projects (project_id) ON DELETE RESTRICT,
  bot_id                     TEXT NOT NULL REFERENCES sf_bots (bot_id) ON DELETE RESTRICT,
  local_session_uid          TEXT NOT NULL REFERENCES sf_sessions (session_uid) ON DELETE RESTRICT,
  trigger_kind               TEXT NOT NULL DEFAULT 'direct_chat'
                             CHECK (trigger_kind IN ('direct_chat', 'steering_room', 'retry', 'owner_manual', 'resume_from_bridge')),
  source_message_id          TEXT,
  thread_id                  TEXT,
  parent_job_id              TEXT REFERENCES sf_avatar_jobs (job_id) ON DELETE SET NULL,
  delegation_id              TEXT,
  task_ordinal               INTEGER NOT NULL CHECK (typeof(task_ordinal) = 'integer' AND task_ordinal >= 1),
  objective                  TEXT NOT NULL CHECK (length(trim(objective)) > 0 AND length(objective) <= 8000),
  context_bundle_json        TEXT NOT NULL
                             CHECK (json_valid(context_bundle_json) AND json_type(context_bundle_json) = 'object'),
  context_bundle_sha256      TEXT NOT NULL CHECK (length(context_bundle_sha256) = 71 AND substr(context_bundle_sha256, 1, 7) = 'sha256:'),
  input_manifest_json        TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(input_manifest_json)),
  input_manifest_sha256      TEXT CHECK (input_manifest_sha256 IS NULL OR (
                               length(input_manifest_sha256) = 71 AND substr(input_manifest_sha256, 1, 7) = 'sha256:'
                             )),
  idempotency_key            TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) > 0 AND length(idempotency_key) <= 256),
  idempotency_hash           TEXT NOT NULL CHECK (length(idempotency_hash) = 71 AND substr(idempotency_hash, 1, 7) = 'sha256:'),
  status                     TEXT NOT NULL DEFAULT 'queued'
                             CHECK (status IN ('queued', 'dispatched', 'running', 'finalizing', 'completed', 'needs_local', 'failed', 'cancelled', 'interrupted', 'indeterminate')),
  attempts                   INTEGER NOT NULL DEFAULT 0 CHECK (typeof(attempts) = 'integer' AND attempts >= 0),
  remote_session_id          TEXT,
  workspace_snapshot_sha256  TEXT,
  result_ref                 TEXT,
  result_preview             TEXT NOT NULL DEFAULT '',
  result_json                TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(result_json) AND json_type(result_json) = 'object'),
  error_code                 TEXT NOT NULL DEFAULT '',
  error_detail               TEXT NOT NULL DEFAULT '',
  cancel_requested           INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  cancel_requested_at        TEXT,
  cancelled_by               TEXT,
  lease_owner                TEXT,
  lease_expires_at           TEXT,
  fencing_token              INTEGER CHECK (fencing_token IS NULL OR (typeof(fencing_token) = 'integer' AND fencing_token >= 0)),
  remote_execution_id        TEXT,
  outbox_seq                 INTEGER CHECK (outbox_seq IS NULL OR (typeof(outbox_seq) = 'integer' AND outbox_seq >= 0)),
  outbox_ack_at              TEXT,
  partial_result_ref         TEXT,
  resume_context_json        TEXT CHECK (resume_context_json IS NULL OR (
                               json_valid(resume_context_json) AND json_type(resume_context_json) = 'object'
                             )),
  bridge_manifest_hash       TEXT,
  deferred_request_ids_json  TEXT CHECK (deferred_request_ids_json IS NULL OR (
                               json_valid(deferred_request_ids_json) AND json_type(deferred_request_ids_json) = 'array'
                             )),
  expected_count             INTEGER CHECK (expected_count IS NULL OR (typeof(expected_count) = 'integer' AND expected_count >= 0)),
  finalizing_deadline_at     TEXT,
  started_at                 TEXT,
  finished_at                TEXT,
  last_event_id              TEXT,
  row_version                INTEGER NOT NULL DEFAULT 1 CHECK (typeof(row_version) = 'integer' AND row_version >= 1),
  created_at                 TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at                 TEXT NOT NULL CHECK (length(updated_at) > 0),
  CHECK (updated_at >= created_at),
  CHECK (cancel_requested = 1 OR (cancel_requested_at IS NULL AND cancelled_by IS NULL)),
  CHECK (status <> 'finalizing' OR (
    bridge_manifest_hash IS NOT NULL AND deferred_request_ids_json IS NOT NULL AND finalizing_deadline_at IS NOT NULL
  )),
  -- queued/dispatched/cancelled-before-claim/failed-before-claim legitimately have no token;
  -- execution states must carry the generation token recorded at claim time (§15.3).
  CHECK (status NOT IN ('running', 'finalizing') OR fencing_token IS NOT NULL)
);

-- One executing job per endpoint (§6.1 / §13.1). 'finalizing' is non-terminal and MUST NOT occupy the
-- execution lock (§19.2); 'queued' also does not occupy it, so multiple queued jobs are allowed.
CREATE UNIQUE INDEX uq_sf_avatar_jobs_active_execution
  ON sf_avatar_jobs (endpoint_id)
  WHERE status IN ('dispatched', 'running');
CREATE UNIQUE INDEX uq_sf_avatar_jobs_endpoint_ordinal ON sf_avatar_jobs (endpoint_id, task_ordinal);
CREATE INDEX idx_sf_avatar_jobs_membership_created ON sf_avatar_jobs (membership_id, created_at);
CREATE INDEX idx_sf_avatar_jobs_status_updated ON sf_avatar_jobs (status, updated_at);
CREATE INDEX idx_sf_avatar_jobs_source_message ON sf_avatar_jobs (source_message_id);
CREATE INDEX idx_sf_avatar_jobs_parent ON sf_avatar_jobs (parent_job_id);
CREATE INDEX idx_sf_avatar_jobs_session_created ON sf_avatar_jobs (local_session_uid, created_at);

CREATE TABLE sf_avatar_bridge_requests (
  bridge_request_id          TEXT PRIMARY KEY CHECK (length(trim(bridge_request_id)) > 0 AND length(bridge_request_id) <= 128),
  request_nonce              TEXT NOT NULL CHECK (length(request_nonce) >= 16 AND length(request_nonce) <= 256),
  request_remote_seq         INTEGER NOT NULL CHECK (typeof(request_remote_seq) = 'integer' AND request_remote_seq >= 1),
  job_id                     TEXT NOT NULL REFERENCES sf_avatar_jobs (job_id) ON DELETE RESTRICT,
  endpoint_id                TEXT NOT NULL REFERENCES sf_avatar_endpoints (endpoint_id) ON DELETE RESTRICT,
  remote_session_id          TEXT,
  membership_id              TEXT NOT NULL REFERENCES sf_project_memberships (membership_id) ON DELETE RESTRICT,
  request_kind               TEXT NOT NULL
                             CHECK (request_kind IN ('project_context.read', 'role_memory.search', 'file.read', 'status.read', 'clarify', 'local_action')),
  request_json               TEXT NOT NULL CHECK (json_valid(request_json) AND json_type(request_json) = 'object'),
  request_hash               TEXT NOT NULL CHECK (length(request_hash) = 71 AND substr(request_hash, 1, 7) = 'sha256:'),
  manifest_hash              TEXT,
  status                     TEXT NOT NULL DEFAULT 'pending'
                             CHECK (status IN ('pending', 'answered', 'denied', 'expired', 'cancelled', 'failed')),
  answer_json                TEXT CHECK (answer_json IS NULL OR (json_valid(answer_json) AND json_type(answer_json) = 'object')),
  answer_hash                TEXT CHECK (answer_hash IS NULL OR (length(answer_hash) = 71 AND substr(answer_hash, 1, 7) = 'sha256:')),
  answer_version             INTEGER NOT NULL DEFAULT 0 CHECK (typeof(answer_version) = 'integer' AND answer_version >= 0),
  resolution_kind            TEXT CHECK (resolution_kind IS NULL OR resolution_kind IN ('broker_reply', 'deferred_resume', 'deny')),
  resolved_by                TEXT CHECK (resolved_by IS NULL OR resolved_by IN ('context_broker', 'local_bot', 'owner', 'policy')),
  deferred_job_id            TEXT REFERENCES sf_avatar_jobs (job_id) ON DELETE RESTRICT,
  resume_job_id              TEXT REFERENCES sf_avatar_jobs (job_id) ON DELETE SET NULL,
  resume_state               TEXT NOT NULL DEFAULT 'none'
                             CHECK (resume_state IN ('none', 'pending', 'enqueued', 'consumed', 'failed')),
  retry_seq                  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(retry_seq) = 'integer' AND retry_seq >= 0),
  parent_bridge_request_id   TEXT REFERENCES sf_avatar_bridge_requests (bridge_request_id) ON DELETE RESTRICT,
  retry_of_request_id        TEXT REFERENCES sf_avatar_bridge_requests (bridge_request_id) ON DELETE RESTRICT,
  confirmation_ref           TEXT,
  grant_id                   TEXT,
  grant_version              INTEGER CHECK (grant_version IS NULL OR (typeof(grant_version) = 'integer' AND grant_version >= 0)),
  target_version             TEXT,
  target_hash                TEXT,
  created_at                 TEXT NOT NULL CHECK (length(created_at) > 0),
  answered_at                TEXT,
  expires_at                 TEXT NOT NULL CHECK (length(expires_at) > 0),
  consumed_at                TEXT,
  attempts                   INTEGER NOT NULL DEFAULT 0 CHECK (typeof(attempts) = 'integer' AND attempts >= 0),
  row_version                INTEGER NOT NULL DEFAULT 1 CHECK (typeof(row_version) = 'integer' AND row_version >= 1),
  CHECK (resolution_kind IS NULL OR status IN ('answered', 'denied')),
  CHECK (status <> 'answered' OR (
    answer_json IS NOT NULL AND answer_hash IS NOT NULL AND answered_at IS NOT NULL
    AND resolution_kind IS NOT NULL
    AND (resolution_kind = 'broker_reply' OR answer_version >= 1)
  )),
  CHECK (status <> 'answered' OR resolution_kind <> 'deferred_resume' OR (
    answer_version >= 1 AND resume_state IN ('enqueued', 'consumed', 'failed') AND resume_job_id IS NOT NULL
  )),
  CHECK (resume_state = 'none' OR (
    status = 'answered' AND resolution_kind = 'deferred_resume' AND resume_job_id IS NOT NULL
  )),
  CHECK (retry_of_request_id IS NULL OR (confirmation_ref IS NOT NULL AND status = 'answered')),
  CHECK (parent_bridge_request_id IS NULL OR retry_seq >= 1)
);

CREATE UNIQUE INDEX uq_sf_avatar_bridge_nonce ON sf_avatar_bridge_requests (endpoint_id, request_nonce);
CREATE UNIQUE INDEX uq_sf_avatar_bridge_seq ON sf_avatar_bridge_requests (job_id, request_remote_seq);
CREATE INDEX idx_sf_avatar_bridge_status_created ON sf_avatar_bridge_requests (status, created_at);
CREATE INDEX idx_sf_avatar_bridge_job ON sf_avatar_bridge_requests (job_id);
CREATE INDEX idx_sf_avatar_bridge_deferred_job ON sf_avatar_bridge_requests (deferred_job_id);
CREATE INDEX idx_sf_avatar_bridge_expires ON sf_avatar_bridge_requests (expires_at) WHERE status = 'pending';

-- §16.1 final: immutable reservation anchor only. No state/attempt/last_error here.
-- Job execution state lives in sf_avatar_jobs.status; transport state lives in sf_avatar_outbox.
CREATE TABLE sf_avatar_bridge_resumes (
  bridge_request_id          TEXT NOT NULL REFERENCES sf_avatar_bridge_requests (bridge_request_id) ON DELETE RESTRICT,
  answer_version             INTEGER NOT NULL CHECK (typeof(answer_version) = 'integer' AND answer_version >= 1),
  child_job_id               TEXT NOT NULL UNIQUE REFERENCES sf_avatar_jobs (job_id) ON DELETE RESTRICT,
  resume_idempotency_key     TEXT NOT NULL UNIQUE CHECK (length(resume_idempotency_key) > 0 AND length(resume_idempotency_key) <= 256),
  created_at                 TEXT NOT NULL CHECK (length(created_at) > 0),
  PRIMARY KEY (bridge_request_id, answer_version)
);
CREATE INDEX idx_sf_avatar_bridge_resumes_child ON sf_avatar_bridge_resumes (child_job_id);

CREATE TRIGGER trg_sf_avatar_bridge_resumes_no_update
BEFORE UPDATE ON sf_avatar_bridge_resumes
BEGIN
  SELECT RAISE(ABORT, 'AVATAR_BRIDGE_RESUME_IMMUTABLE: bridge resume anchors cannot be updated');
END;

CREATE TRIGGER trg_sf_avatar_bridge_resumes_no_delete
BEFORE DELETE ON sf_avatar_bridge_resumes
BEGIN
  SELECT RAISE(ABORT, 'AVATAR_BRIDGE_RESUME_IMMUTABLE: bridge resume anchors cannot be deleted');
END;

-- §17.1: outbox expresses transport only; states are disjoint per topic.
CREATE TABLE sf_avatar_outbox (
  delivery_id                TEXT PRIMARY KEY CHECK (length(trim(delivery_id)) > 0 AND length(delivery_id) <= 128),
  topic                      TEXT NOT NULL CHECK (topic IN ('event_delivery', 'job_dispatch', 'bridge_answer')),
  ref_id                     TEXT NOT NULL CHECK (length(trim(ref_id)) > 0),
  target_kind                TEXT NOT NULL CHECK (target_kind IN ('local_session', 'room_thread', 'owner_panel', 'station_inbox')),
  target_id                  TEXT NOT NULL CHECK (length(trim(target_id)) > 0),
  state                      TEXT NOT NULL,
  attempt                    INTEGER NOT NULL DEFAULT 0 CHECK (typeof(attempt) = 'integer' AND attempt >= 0),
  lease_owner                TEXT,
  lease_expires_at           TEXT,
  last_error                 TEXT NOT NULL DEFAULT '',
  last_sent_at               TEXT,
  claimed_at                 TEXT,
  finalized_at               TEXT,
  created_at                 TEXT NOT NULL CHECK (length(created_at) > 0),
  updated_at                 TEXT NOT NULL CHECK (length(updated_at) > 0),
  CHECK (updated_at >= created_at),
  UNIQUE (topic, ref_id, target_kind, target_id),
  CHECK (
    (topic = 'event_delivery' AND state IN ('recorded', 'queued', 'accepted', 'consumed', 'handled', 'failed'))
    OR (topic = 'job_dispatch' AND state IN ('queued', 'sent', 'claimed', 'finalized', 'failed', 'cancelled', 'cancelling'))
    OR (topic = 'bridge_answer' AND state IN ('queued', 'sent', 'claimed_by_bridge', 'failed', 'cancelled'))
  ),
  CHECK (
    (topic = 'event_delivery' AND target_kind IN ('local_session', 'room_thread', 'owner_panel'))
    OR (topic IN ('job_dispatch', 'bridge_answer') AND target_kind = 'station_inbox')
  )
);

CREATE INDEX idx_sf_avatar_outbox_topic_state ON sf_avatar_outbox (topic, state, updated_at);
CREATE INDEX idx_sf_avatar_outbox_target ON sf_avatar_outbox (target_kind, target_id, state);
CREATE INDEX idx_sf_avatar_outbox_ref ON sf_avatar_outbox (ref_id);

-- Optional §6.1 table: verified artifact staging metadata. Local files are always staged under
-- the configured avatar root; local project files are never overwritten.
CREATE TABLE sf_avatar_artifacts (
  artifact_id                TEXT PRIMARY KEY CHECK (length(trim(artifact_id)) > 0 AND length(artifact_id) <= 128),
  job_id                     TEXT NOT NULL REFERENCES sf_avatar_jobs (job_id) ON DELETE CASCADE,
  endpoint_id                TEXT NOT NULL REFERENCES sf_avatar_endpoints (endpoint_id) ON DELETE RESTRICT,
  rel_path                   TEXT NOT NULL CHECK (length(trim(rel_path)) > 0),
  sha256                     TEXT NOT NULL CHECK (length(sha256) = 71 AND substr(sha256, 1, 7) = 'sha256:'),
  bytes                      INTEGER NOT NULL CHECK (typeof(bytes) = 'integer' AND bytes >= 0),
  source                     TEXT NOT NULL CHECK (source IN ('remote_change', 'delivered', 'staged')),
  local_staging_path         TEXT NOT NULL CHECK (length(trim(local_staging_path)) > 0),
  mime                       TEXT NOT NULL DEFAULT 'application/octet-stream',
  state                      TEXT NOT NULL DEFAULT 'staged' CHECK (state IN ('staged', 'applied', 'rejected')),
  verified_at                TEXT NOT NULL CHECK (length(verified_at) > 0),
  applied_at                 TEXT,
  created_at                 TEXT NOT NULL CHECK (length(created_at) > 0),
  UNIQUE (job_id, rel_path),
  UNIQUE (local_staging_path)
);
CREATE INDEX idx_sf_avatar_artifacts_job ON sf_avatar_artifacts (job_id);
CREATE INDEX idx_sf_avatar_artifacts_sha256 ON sf_avatar_artifacts (sha256);

ANALYZE;
