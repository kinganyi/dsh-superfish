-- P0-13 / SEC-T12 — Room message delivery claims (atomic claim + honest receipts).
-- Handoff draft (NOT under src/storage/migrations/**; PM integrates the final number).
--
-- Claim granularity: one row per (room message, TARGET SESSION):
--   claim_key          = 'room:<roomMessageId>:<targetSessionUid>'
--   host_request_id    = same deterministic string, passed to host promptSession as `requestId`
--                        so the host-side `hasPromptRequest` de-duplication participates as well.
-- The target session (not the membership seat) is the unit promptSession addresses and the unit
-- project-role-context filters on. A membership rebound to a new session gets a new claim key and
-- can receive the message once; retries for the same (message, target session) share one row.
--
-- Honest states:
--   claimed   : one caller won the atomic claim (in-flight); lease_expires_at bounds the attempt.
--   accepted  : host promptSession returned ok:true — the prompt sits in the host SESSION INBOX
--               (NOT proof the peer processed it). already_delivered_via_prompt = 1.
--   running   : the host reported real turn evidence for this request (user/message consumed).
--   delivered : the target turn finished (completed / max-tokens) or the host explicitly confirmed.
--   failed    : the prompt was not admitted to the host queue; lease_expires_at is the retry
--               backoff-until timestamp (a storm is suppressed until it passes).
-- Only `claimed` with an expired lease, or `failed` with an expired backoff, can be taken over.
-- `accepted` / `running` / `delivered` are already-delivered states and are NEVER re-claimed.
CREATE TABLE IF NOT EXISTS sf_delivery_claims (
  claim_key TEXT PRIMARY KEY,
  target_session_uid TEXT NOT NULL,
  host_request_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('claimed', 'running', 'accepted', 'delivered', 'failed')),
  lease_expires_at TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error TEXT,
  already_delivered_via_prompt INTEGER NOT NULL DEFAULT 0 CHECK (already_delivered_via_prompt IN (0, 1)),
  room_message_id TEXT,
  membership_id TEXT,
  accepted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sf_delivery_claims_target
  ON sf_delivery_claims (target_session_uid, state);

CREATE INDEX IF NOT EXISTS idx_sf_delivery_claims_message
  ON sf_delivery_claims (room_message_id, state);

CREATE INDEX IF NOT EXISTS idx_sf_delivery_claims_lease
  ON sf_delivery_claims (state, lease_expires_at);
