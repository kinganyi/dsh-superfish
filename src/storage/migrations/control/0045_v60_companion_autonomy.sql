-- SuperFish control v59 -> v60 — Companion autonomy shadow-proposal ledger (P5-A-0).
--
-- Additive only: no existing table, row, trigger or migration ledger entry is modified.
--
-- This is the P5-A-0 shadow-proposal slice only. It records a bounded candidate, a
-- PlanProposal and an owner-only ProposalInbox decision. There is NO execution table, no
-- grant, no model provider, and no path from a row here to a handler. `accept` records the
-- owner's intent only and is NOT a permission.
--
-- Tables are structural: ids, closed enums, numbers, canonical timestamps and bounded
-- title/summary fields only. No prompt, argument, secret, token hash or raw model text column.
-- A candidate has no authority. Only a host-created candidate can enter `planning`; only
-- planning can become proposed/discarded; terminal rows never revive; DELETE is always
-- rejected. Every state change is paired with one append-only sf_autonomy_audit row.

CREATE TABLE sf_autonomy_contracts (
  contract_id       TEXT PRIMARY KEY
                      CHECK (length(contract_id) BETWEEN 5 AND 128 AND contract_id = trim(contract_id)
                             AND contract_id GLOB 'auc_?*' AND contract_id NOT GLOB '*[^A-Za-z0-9_-]*'
                             AND instr(contract_id, char(0)) = 0),
  owner_id          TEXT NOT NULL
                      CHECK (length(owner_id) BETWEEN 1 AND 128 AND owner_id = trim(owner_id)
                             AND instr(owner_id, char(0)) = 0),
  project_id        TEXT NOT NULL
                      CHECK (length(project_id) BETWEEN 1 AND 128 AND project_id = trim(project_id)
                             AND instr(project_id, char(0)) = 0),
  stream_id         TEXT
                      CHECK (stream_id IS NULL OR (length(stream_id) BETWEEN 1 AND 128
                             AND stream_id = trim(stream_id) AND instr(stream_id, char(0)) = 0)),
  state             TEXT NOT NULL CHECK (state IN ('active','paused','revoked','expired')),
  contract_version  INTEGER NOT NULL CHECK (typeof(contract_version) = 'integer' AND contract_version >= 1),
  allowed_actions_json         TEXT NOT NULL DEFAULT '[]'
                      CHECK (json_valid(allowed_actions_json) AND json_type(allowed_actions_json) = 'array'
                             AND length(allowed_actions_json) <= 2048),
  allowed_capability_ids_json  TEXT NOT NULL DEFAULT '[]'
                      CHECK (json_valid(allowed_capability_ids_json) AND json_type(allowed_capability_ids_json) = 'array'
                             AND length(allowed_capability_ids_json) <= 4096),
  allowed_targets_json         TEXT NOT NULL DEFAULT '[]'
                      CHECK (json_valid(allowed_targets_json) AND json_type(allowed_targets_json) = 'array'
                             AND length(allowed_targets_json) <= 4096),
  allowed_events_json          TEXT NOT NULL DEFAULT '[]'
                      CHECK (json_valid(allowed_events_json) AND json_type(allowed_events_json) = 'array'
                             AND length(allowed_events_json) <= 4096),
  allow_in_scope_extra    INTEGER NOT NULL DEFAULT 0 CHECK (allow_in_scope_extra IN (0,1)),
  allow_original_continue INTEGER NOT NULL DEFAULT 0 CHECK (allow_original_continue IN (0,1)),
  budget_json       TEXT NOT NULL
                      CHECK (json_valid(budget_json) AND json_type(budget_json) = 'object'
                             AND length(budget_json) <= 2048),
  quiet_json        TEXT NOT NULL
                      CHECK (json_valid(quiet_json) AND json_type(quiet_json) = 'object'
                             AND length(quiet_json) <= 512),
  expires_at        TEXT NOT NULL
                      CHECK (length(expires_at) = 24 AND expires_at GLOB '????-??-??T??:??:??.???Z'
                             AND julianday(expires_at) IS NOT NULL),
  created_at        TEXT NOT NULL
                      CHECK (length(created_at) = 24 AND created_at GLOB '????-??-??T??:??:??.???Z'
                             AND julianday(created_at) IS NOT NULL),
  updated_at        TEXT NOT NULL
                      CHECK (length(updated_at) = 24 AND updated_at GLOB '????-??-??T??:??:??.???Z'
                             AND julianday(updated_at) IS NOT NULL),
  stopped_at        TEXT
                      CHECK (stopped_at IS NULL OR (length(stopped_at) = 24
                             AND stopped_at GLOB '????-??-??T??:??:??.???Z' AND julianday(stopped_at) IS NOT NULL)),
  stop_reason       TEXT
                      CHECK (stop_reason IS NULL OR (length(stop_reason) BETWEEN 1 AND 64
                             AND stop_reason GLOB '[A-Z0-9_]*')),
  CHECK (julianday(expires_at) > julianday(created_at)),
  CHECK (state <> 'active' OR (stopped_at IS NULL AND stop_reason IS NULL))
);

CREATE UNIQUE INDEX uq_sf_autonomy_contracts_active_owner_project
  ON sf_autonomy_contracts(owner_id, project_id) WHERE state = 'active';
CREATE INDEX idx_sf_autonomy_contracts_owner_state
  ON sf_autonomy_contracts(owner_id, state, expires_at);

CREATE TRIGGER trg_sf_autonomy_contracts_insert_guard
BEFORE INSERT ON sf_autonomy_contracts
WHEN NEW.state <> 'active' OR NEW.contract_version <> 1
  OR NEW.stopped_at IS NOT NULL OR NEW.stop_reason IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'autonomy contract must start active v1');
END;

-- The only allowed UPDATEs are the four legal contract transitions (all bump contract_version):
--   active -> paused | revoked | expired ; paused -> active | revoked | expired
-- Everything else (scope, budget, limits, ids) is immutable in this slice.
CREATE TRIGGER trg_sf_autonomy_contracts_update_guard
BEFORE UPDATE ON sf_autonomy_contracts
WHEN NOT (
  NEW.contract_id IS OLD.contract_id
  AND NEW.owner_id IS OLD.owner_id
  AND NEW.project_id IS OLD.project_id
  AND NEW.stream_id IS OLD.stream_id
  AND NEW.allowed_actions_json IS OLD.allowed_actions_json
  AND NEW.allowed_capability_ids_json IS OLD.allowed_capability_ids_json
  AND NEW.allowed_targets_json IS OLD.allowed_targets_json
  AND NEW.allowed_events_json IS OLD.allowed_events_json
  AND NEW.allow_in_scope_extra IS OLD.allow_in_scope_extra
  AND NEW.allow_original_continue IS OLD.allow_original_continue
  AND NEW.budget_json IS OLD.budget_json
  AND NEW.quiet_json IS OLD.quiet_json
  AND NEW.expires_at IS OLD.expires_at
  AND NEW.created_at IS OLD.created_at
  AND NEW.contract_version = OLD.contract_version + 1
  AND (
    (OLD.state = 'active' AND NEW.state = 'paused'
      AND NEW.stopped_at IS NOT NULL AND NEW.stop_reason IS NOT NULL)
    OR (OLD.state = 'active' AND NEW.state IN ('revoked','expired')
      AND NEW.stopped_at IS NOT NULL AND NEW.stop_reason IS NOT NULL)
    OR (OLD.state = 'paused' AND NEW.state = 'active'
      AND NEW.stopped_at IS NULL AND NEW.stop_reason IS NULL)
    OR (OLD.state = 'paused' AND NEW.state IN ('revoked','expired')
      AND NEW.stopped_at IS NOT NULL AND NEW.stop_reason IS NOT NULL)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid autonomy contract transition');
END;

CREATE TRIGGER trg_sf_autonomy_contracts_no_delete
BEFORE DELETE ON sf_autonomy_contracts
BEGIN
  SELECT RAISE(ABORT, 'autonomy contract cannot be deleted');
END;

CREATE TABLE sf_autonomy_state (
  contract_id          TEXT PRIMARY KEY
                        CHECK (length(contract_id) BETWEEN 5 AND 128 AND contract_id = trim(contract_id)),
  last_event_seq       INTEGER NOT NULL DEFAULT 0 CHECK (typeof(last_event_seq) = 'integer' AND last_event_seq >= 0),
  consecutive_failures INTEGER NOT NULL DEFAULT 0
                        CHECK (typeof(consecutive_failures) = 'integer' AND consecutive_failures >= 0),
  stop_epoch           INTEGER NOT NULL DEFAULT 0 CHECK (typeof(stop_epoch) = 'integer' AND stop_epoch >= 0),
  plans_day_key        TEXT CHECK (plans_day_key IS NULL OR length(plans_day_key) = 10),
  plans_used           INTEGER NOT NULL DEFAULT 0 CHECK (typeof(plans_used) = 'integer' AND plans_used >= 0),
  plans_hour_key       TEXT CHECK (plans_hour_key IS NULL OR length(plans_hour_key) = 13),
  plans_hour_used      INTEGER NOT NULL DEFAULT 0 CHECK (typeof(plans_hour_used) = 'integer' AND plans_hour_used >= 0),
  updated_at           TEXT NOT NULL
                        CHECK (length(updated_at) = 24 AND updated_at GLOB '????-??-??T??:??:??.???Z'
                               AND julianday(updated_at) IS NOT NULL)
);

CREATE TRIGGER trg_sf_autonomy_state_monotonic
BEFORE UPDATE ON sf_autonomy_state
WHEN NEW.contract_id IS NOT OLD.contract_id
  OR NEW.last_event_seq < OLD.last_event_seq
  OR NEW.stop_epoch < OLD.stop_epoch
BEGIN
  SELECT RAISE(ABORT, 'autonomy state cursor is monotonic and contract is immutable');
END;

CREATE TRIGGER trg_sf_autonomy_state_no_delete
BEFORE DELETE ON sf_autonomy_state
BEGIN
  SELECT RAISE(ABORT, 'autonomy state cannot be deleted');
END;

CREATE TABLE sf_autonomy_candidates (
  candidate_id     TEXT PRIMARY KEY
                    CHECK (length(candidate_id) BETWEEN 5 AND 128 AND candidate_id = trim(candidate_id)
                           AND candidate_id GLOB 'acc_?*' AND candidate_id NOT GLOB '*[^A-Za-z0-9_-]*'
                           AND instr(candidate_id, char(0)) = 0),
  contract_id      TEXT NOT NULL
                    CHECK (length(contract_id) BETWEEN 5 AND 128 AND contract_id = trim(contract_id)),
  contract_version INTEGER NOT NULL CHECK (typeof(contract_version) = 'integer' AND contract_version >= 1),
  candidate_key    TEXT NOT NULL UNIQUE
                    CHECK (length(candidate_key) = 64 AND candidate_key GLOB '[0-9a-f]*'
                           AND candidate_key NOT GLOB '*[^0-9a-f]*'),
  source_seq_from  INTEGER NOT NULL CHECK (typeof(source_seq_from) = 'integer' AND source_seq_from >= 0),
  source_seq_to    INTEGER NOT NULL CHECK (typeof(source_seq_to) = 'integer' AND source_seq_to >= source_seq_from),
  source_refs_json TEXT NOT NULL
                    CHECK (json_valid(source_refs_json) AND json_type(source_refs_json) = 'array'
                           AND length(source_refs_json) <= 8192),
  state            TEXT NOT NULL CHECK (state IN ('new','planning','proposed','discarded','expired')),
  created_at       TEXT NOT NULL
                    CHECK (length(created_at) = 24 AND created_at GLOB '????-??-??T??:??:??.???Z'
                           AND julianday(created_at) IS NOT NULL),
  expires_at       TEXT NOT NULL
                    CHECK (length(expires_at) = 24 AND expires_at GLOB '????-??-??T??:??:??.???Z'
                           AND julianday(expires_at) IS NOT NULL),
  proposal_id      TEXT
                    CHECK (proposal_id IS NULL OR (length(proposal_id) BETWEEN 5 AND 128
                           AND proposal_id GLOB 'app_?*' AND proposal_id NOT GLOB '*[^A-Za-z0-9_-]*')),
  CHECK (julianday(expires_at) > julianday(created_at)),
  CHECK ((state = 'proposed' AND proposal_id IS NOT NULL)
      OR (state <> 'proposed' AND proposal_id IS NULL))
);

CREATE INDEX idx_sf_autonomy_candidates_contract_created
  ON sf_autonomy_candidates(contract_id, created_at DESC);
CREATE INDEX idx_sf_autonomy_candidates_state
  ON sf_autonomy_candidates(state, expires_at);

CREATE TRIGGER trg_sf_autonomy_candidates_insert_guard
BEFORE INSERT ON sf_autonomy_candidates
WHEN NEW.state <> 'new' OR NEW.proposal_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'autonomy candidate must start new');
END;

-- A candidate has no authority. The only transitions are the shadow pipeline's state machine;
-- there is no candidate -> run edge because no run table exists in P5-A-0.
CREATE TRIGGER trg_sf_autonomy_candidates_update_guard
BEFORE UPDATE ON sf_autonomy_candidates
WHEN NOT (
  NEW.candidate_id IS OLD.candidate_id
  AND NEW.contract_id IS OLD.contract_id
  AND NEW.contract_version IS OLD.contract_version
  AND NEW.candidate_key IS OLD.candidate_key
  AND NEW.source_seq_from IS OLD.source_seq_from
  AND NEW.source_seq_to IS OLD.source_seq_to
  AND NEW.source_refs_json IS OLD.source_refs_json
  AND NEW.created_at IS OLD.created_at
  AND NEW.expires_at IS OLD.expires_at
  AND (
    (OLD.state = 'new' AND NEW.state = 'planning' AND NEW.proposal_id IS NULL)
    OR (OLD.state = 'new' AND NEW.state IN ('discarded','expired') AND NEW.proposal_id IS NULL)
    OR (OLD.state = 'planning' AND NEW.state = 'proposed' AND NEW.proposal_id IS NOT NULL)
    OR (OLD.state = 'planning' AND NEW.state IN ('discarded','expired') AND NEW.proposal_id IS NULL)
    OR (OLD.state = 'proposed' AND NEW.state = 'expired' AND NEW.proposal_id IS OLD.proposal_id)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid autonomy candidate transition');
END;

CREATE TRIGGER trg_sf_autonomy_candidates_no_delete
BEFORE DELETE ON sf_autonomy_candidates
BEGIN
  SELECT RAISE(ABORT, 'autonomy candidate cannot be deleted');
END;

CREATE TABLE sf_autonomy_proposals (
  proposal_id         TEXT PRIMARY KEY
                        CHECK (length(proposal_id) BETWEEN 5 AND 128 AND proposal_id = trim(proposal_id)
                               AND proposal_id GLOB 'app_?*' AND proposal_id NOT GLOB '*[^A-Za-z0-9_-]*'
                               AND instr(proposal_id, char(0)) = 0),
  contract_id         TEXT NOT NULL
                        CHECK (length(contract_id) BETWEEN 5 AND 128 AND contract_id = trim(contract_id)),
  candidate_id        TEXT NOT NULL UNIQUE
                        CHECK (length(candidate_id) BETWEEN 5 AND 128 AND candidate_id = trim(candidate_id)),
  contract_version    INTEGER NOT NULL CHECK (typeof(contract_version) = 'integer' AND contract_version >= 1),
  classification      TEXT NOT NULL CHECK (classification IN
                        ('continue_original','in_scope_extra','out_of_scope_improvement','needs_owner','no_action')),
  state               TEXT NOT NULL CHECK (state IN
                        ('pending_owner','auto_authorized','accepted','rejected','deferred','expired','withdrawn')),
  title               TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  summary             TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 240),
  evidence_refs_json  TEXT NOT NULL DEFAULT '[]'
                        CHECK (json_valid(evidence_refs_json) AND json_type(evidence_refs_json) = 'array'
                               AND length(evidence_refs_json) <= 8192),
  requested_action_json TEXT
                        CHECK (requested_action_json IS NULL OR (json_valid(requested_action_json)
                               AND json_type(requested_action_json) = 'object' AND length(requested_action_json) <= 1024)),
  estimated_cost_json TEXT
                        CHECK (estimated_cost_json IS NULL OR (json_valid(estimated_cost_json)
                               AND json_type(estimated_cost_json) = 'object' AND length(estimated_cost_json) <= 512)),
  plan_digest         TEXT NOT NULL
                        CHECK (length(plan_digest) = 64 AND plan_digest GLOB '[0-9a-f]*'
                               AND plan_digest NOT GLOB '*[^0-9a-f]*'),
  expires_at          TEXT NOT NULL
                        CHECK (length(expires_at) = 24 AND expires_at GLOB '????-??-??T??:??:??.???Z'
                               AND julianday(expires_at) IS NOT NULL),
  revision            INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision >= 1),
  created_at          TEXT NOT NULL
                        CHECK (length(created_at) = 24 AND created_at GLOB '????-??-??T??:??:??.???Z'
                               AND julianday(created_at) IS NOT NULL),
  decided_at          TEXT
                        CHECK (decided_at IS NULL OR (length(decided_at) = 24
                               AND decided_at GLOB '????-??-??T??:??:??.???Z' AND julianday(decided_at) IS NOT NULL)),
  decision_kind       TEXT CHECK (decision_kind IS NULL OR decision_kind IN ('accept','reject','defer')),
  decided_by          TEXT CHECK (decided_by IS NULL OR decided_by = 'owner'),
  CHECK (julianday(expires_at) > julianday(created_at)),
  CHECK (
    (state IN ('pending_owner','auto_authorized','withdrawn','expired')
      AND decided_at IS NULL AND decision_kind IS NULL AND decided_by IS NULL)
    OR (state = 'accepted' AND decided_at IS NOT NULL AND decision_kind = 'accept' AND decided_by = 'owner')
    OR (state = 'rejected' AND decided_at IS NOT NULL AND decision_kind = 'reject' AND decided_by = 'owner')
    OR (state = 'deferred' AND decided_at IS NOT NULL AND decision_kind = 'defer' AND decided_by = 'owner')
  )
);

CREATE INDEX idx_sf_autonomy_proposals_state_created
  ON sf_autonomy_proposals(state, created_at DESC, proposal_id DESC);
CREATE INDEX idx_sf_autonomy_proposals_contract
  ON sf_autonomy_proposals(contract_id, state);

CREATE TRIGGER trg_sf_autonomy_proposals_insert_guard
BEFORE INSERT ON sf_autonomy_proposals
WHEN NEW.state NOT IN ('pending_owner','auto_authorized') OR NEW.revision <> 1
  OR NEW.decided_at IS NOT NULL OR NEW.decision_kind IS NOT NULL OR NEW.decided_by IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'autonomy proposal must start pending_owner or auto_authorized v1');
END;

-- The only allowed UPDATEs are the owner triage / withdrawal edges; all evidence fields are
-- immutable after insert, revision always increments by one, and terminal states never revive.
CREATE TRIGGER trg_sf_autonomy_proposals_update_guard
BEFORE UPDATE ON sf_autonomy_proposals
WHEN NOT (
  NEW.proposal_id IS OLD.proposal_id
  AND NEW.contract_id IS OLD.contract_id
  AND NEW.candidate_id IS OLD.candidate_id
  AND NEW.contract_version IS OLD.contract_version
  AND NEW.classification IS OLD.classification
  AND NEW.title IS OLD.title
  AND NEW.summary IS OLD.summary
  AND NEW.evidence_refs_json IS OLD.evidence_refs_json
  AND NEW.requested_action_json IS OLD.requested_action_json
  AND NEW.estimated_cost_json IS OLD.estimated_cost_json
  AND NEW.plan_digest IS OLD.plan_digest
  AND NEW.expires_at IS OLD.expires_at
  AND NEW.created_at IS OLD.created_at
  AND NEW.revision = OLD.revision + 1
  AND (
    (OLD.state = 'pending_owner' AND NEW.state = 'accepted'
      AND NEW.decided_at IS NOT NULL AND NEW.decision_kind = 'accept' AND NEW.decided_by = 'owner')
    OR (OLD.state = 'pending_owner' AND NEW.state = 'rejected'
      AND NEW.decided_at IS NOT NULL AND NEW.decision_kind = 'reject' AND NEW.decided_by = 'owner')
    OR (OLD.state = 'pending_owner' AND NEW.state = 'deferred'
      AND NEW.decided_at IS NOT NULL AND NEW.decision_kind = 'defer' AND NEW.decided_by = 'owner')
    OR (OLD.state = 'pending_owner' AND NEW.state IN ('withdrawn','expired')
      AND NEW.decided_at IS NULL AND NEW.decision_kind IS NULL AND NEW.decided_by IS NULL)
    OR (OLD.state = 'auto_authorized' AND NEW.state IN ('withdrawn','expired')
      AND NEW.decided_at IS NULL AND NEW.decision_kind IS NULL AND NEW.decided_by IS NULL)
    OR (OLD.state = 'deferred' AND NEW.state = 'pending_owner'
      AND NEW.decided_at IS NULL AND NEW.decision_kind IS NULL AND NEW.decided_by IS NULL)
    OR (OLD.state = 'deferred' AND NEW.state IN ('withdrawn','expired')
      AND NEW.decided_at IS NULL AND NEW.decision_kind IS NULL AND NEW.decided_by IS NULL)
  )
)
BEGIN
  SELECT RAISE(ABORT, 'invalid autonomy proposal transition');
END;

CREATE TRIGGER trg_sf_autonomy_proposals_no_delete
BEFORE DELETE ON sf_autonomy_proposals
BEGIN
  SELECT RAISE(ABORT, 'autonomy proposal cannot be deleted');
END;

CREATE TABLE sf_autonomy_audit (
  seq                    INTEGER PRIMARY KEY AUTOINCREMENT,
  audit_id               TEXT NOT NULL UNIQUE
                           CHECK (length(audit_id) BETWEEN 5 AND 128 AND audit_id = trim(audit_id)
                                  AND audit_id GLOB 'aau_?*' AND audit_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  at                     TEXT NOT NULL
                           CHECK (length(at) = 24 AND at GLOB '????-??-??T??:??:??.???Z' AND julianday(at) IS NOT NULL),
  actor                  TEXT NOT NULL CHECK (actor IN ('owner','host:autonomy')),
  event_type             TEXT NOT NULL CHECK (event_type IN (
                           'contract.created','contract.paused','contract.revoked','contract.expired',
                           'tick.skipped','candidate.created','candidate.discarded','plan.rejected',
                           'proposal.created','proposal.accepted','proposal.rejected','proposal.deferred',
                           'proposal.withdrawn','proposal.expired')),
  contract_id            TEXT NOT NULL,
  candidate_id           TEXT,
  proposal_id            TEXT,
  contract_version       INTEGER NOT NULL CHECK (typeof(contract_version) = 'integer' AND contract_version >= 1),
  reason_code            TEXT NOT NULL
                           CHECK (length(reason_code) BETWEEN 1 AND 64 AND reason_code GLOB '[A-Z0-9_]*'),
  plan_digest            TEXT
                           CHECK (plan_digest IS NULL OR (length(plan_digest) = 64 AND plan_digest GLOB '[0-9a-f]*')),
  evidence_ref           TEXT,
  grant_ref              TEXT,
  invocation_audit_id    TEXT,
  event_key              TEXT NOT NULL UNIQUE CHECK (length(event_key) BETWEEN 1 AND 128),
  prev_hash              TEXT NOT NULL CHECK (length(prev_hash) = 64 AND prev_hash GLOB '[0-9a-f]*'),
  hash                   TEXT NOT NULL CHECK (length(hash) = 64 AND hash GLOB '[0-9a-f]*')
);

CREATE INDEX idx_sf_autonomy_audit_contract_seq ON sf_autonomy_audit(contract_id, seq);
CREATE INDEX idx_sf_autonomy_audit_event_type ON sf_autonomy_audit(event_type);

CREATE TRIGGER trg_sf_autonomy_audit_no_update
BEFORE UPDATE ON sf_autonomy_audit
BEGIN
  SELECT RAISE(ABORT, 'autonomy audit is append-only');
END;

CREATE TRIGGER trg_sf_autonomy_audit_no_delete
BEFORE DELETE ON sf_autonomy_audit
BEGIN
  SELECT RAISE(ABORT, 'autonomy audit is append-only');
END;

ANALYZE;
