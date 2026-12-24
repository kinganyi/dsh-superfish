-- P0-09 / SEC-T14 — global monotonic avatar lease fencing epoch + recoverable review state.
-- Status: DRAFT HANDOFF for WP4 migration numbering (NOT a shipped migration). Apply AFTER
-- control 0023_v38_avatar_phase1.sql (and the rest of the shipped control migrations), exactly once.
-- Additive only: no table rebuild, no trigger/CHECK rewrite of existing status columns.
--
-- Semantics:
--   * sf_avatar_endpoints.fencing_epoch — station-global strictly increasing generation allocated
--     atomically inside BEGIN IMMEDIATE from sf_avatar_fence_sequence ('global'). Backfilled from
--     the historical per-endpoint fencing_token, and the sequence is seeded at MAX(fencing_epoch)
--     so the first allocation is MAX(existing)+1 and can never go backwards.
--   * sf_avatar_fence_sequence — single row ('global', value). Allocation:
--       UPDATE sf_avatar_fence_sequence SET value = value + 1 WHERE name = 'global';
--       SELECT value FROM sf_avatar_fence_sequence WHERE name = 'global';
--   * sf_avatar_jobs.fencing_epoch — claim-time fence epoch bound to endpoint generation; final
--     receipts must equal the endpoint's current effective epoch (and endpoint not retired).
--   * sf_avatar_jobs.review_state — new column instead of widening the CHECK-constrained status
--     whitelist: 'indeterminate_review' | 'abandoned_quarantined'. Such rows keep status
--     'indeterminate' (terminal) so they are already excluded from active write-slot counts and
--     from listActiveJobsForRuntime, while review_entered_at drives the 72h quarantine sweep.

ALTER TABLE sf_avatar_endpoints ADD COLUMN fencing_epoch INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(fencing_epoch) = 'integer' AND fencing_epoch >= 0);
UPDATE sf_avatar_endpoints SET fencing_epoch = fencing_token WHERE fencing_token > fencing_epoch;

CREATE TABLE IF NOT EXISTS sf_avatar_fence_sequence (
  name       TEXT PRIMARY KEY CHECK (length(name) > 0),
  value      INTEGER NOT NULL CHECK (typeof(value) = 'integer' AND value >= 0),
  updated_at TEXT NOT NULL DEFAULT ''
);
INSERT OR IGNORE INTO sf_avatar_fence_sequence (name, value, updated_at)
  VALUES ('global', COALESCE((SELECT MAX(fencing_epoch) FROM sf_avatar_endpoints), 0), '');
UPDATE sf_avatar_fence_sequence
  SET value = (SELECT COALESCE(MAX(fencing_epoch), 0) FROM sf_avatar_endpoints)
  WHERE name = 'global'
    AND value < (SELECT COALESCE(MAX(fencing_epoch), 0) FROM sf_avatar_endpoints);

ALTER TABLE sf_avatar_jobs ADD COLUMN fencing_epoch INTEGER
  CHECK (fencing_epoch IS NULL OR (typeof(fencing_epoch) = 'integer' AND fencing_epoch >= 0));
UPDATE sf_avatar_jobs
  SET fencing_epoch = (
    SELECT e.fencing_epoch FROM sf_avatar_endpoints e WHERE e.endpoint_id = sf_avatar_jobs.endpoint_id
  )
  WHERE fencing_epoch IS NULL;

ALTER TABLE sf_avatar_jobs ADD COLUMN review_state TEXT
  CHECK (review_state IS NULL OR review_state IN ('indeterminate_review', 'abandoned_quarantined'));
ALTER TABLE sf_avatar_jobs ADD COLUMN review_entered_at TEXT;
