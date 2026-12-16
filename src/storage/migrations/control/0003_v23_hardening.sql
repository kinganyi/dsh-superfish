-- SuperFish v2.3 Control DB Hardening Migration:
-- 1. Retire empty legacy `sf_leases` table (single-writer lock fully unified in `sf_bot_writers`)
-- 2. Add 4-slot attribution columns to `sf_audit` (`on_behalf_of`, `recorded_by`, `delegation_ref`)
-- 3. Enforce unique active BOT x Function mount (`uq_sf_bot_functions_active` where `unmounted_at IS NULL`)
-- 4. Add composite index on `sf_events (type, seq DESC)` for fast type-filtered ledger queries
-- 5. Bump `sf_meta.schema_edition` to `v2.3-unified`

DROP TABLE IF EXISTS sf_leases;

ALTER TABLE sf_audit ADD COLUMN on_behalf_of TEXT;
ALTER TABLE sf_audit ADD COLUMN recorded_by TEXT NOT NULL DEFAULT 'dsh-superfish';
ALTER TABLE sf_audit ADD COLUMN delegation_ref TEXT;

DROP INDEX IF EXISTS idx_sf_bot_functions_active;
CREATE UNIQUE INDEX IF NOT EXISTS uq_sf_bot_functions_active
  ON sf_bot_functions (bot_id, function_id) WHERE unmounted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_sf_events_type_seq
  ON sf_events (type, seq DESC);

UPDATE sf_meta
SET value = 'v2.3-unified', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
WHERE key = 'schema_edition';
