-- Unknown capabilities and historical rule IDs must remain auditable without a catalog FK.
CREATE TABLE sf_capability_decision_audit (
  audit_id TEXT PRIMARY KEY NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('intent','result','denied','approval_required','catalog_drift')),
  capability_id TEXT NOT NULL,
  actor_bot_id TEXT,
  on_behalf_of TEXT,
  session_uid TEXT,
  decision TEXT CHECK (decision IS NULL OR decision IN ('allow','deny','require_approval')),
  reason_code TEXT,
  matched_rule_id TEXT,
  ticket_id TEXT,
  args_sha256 TEXT CHECK (args_sha256 IS NULL OR (length(args_sha256) = 64 AND args_sha256 NOT GLOB '*[^0-9a-f]*')),
  arg_keys_json TEXT CHECK (arg_keys_json IS NULL OR (json_valid(arg_keys_json) AND json_type(arg_keys_json) = 'array' AND json_array_length(arg_keys_json) <= 20)),
  executed INTEGER NOT NULL DEFAULT 0 CHECK (executed IN (0,1)),
  exec_ok INTEGER CHECK (exec_ok IS NULL OR exec_ok IN (0,1)),
  duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
  recorded_by TEXT NOT NULL CHECK (length(trim(recorded_by)) > 0),
  delegation_ref TEXT NOT NULL CHECK (length(trim(delegation_ref)) > 0),
  created_at TEXT NOT NULL,
  CHECK ((phase = 'result' AND executed = 1 AND exec_ok IS NOT NULL AND duration_ms IS NOT NULL)
      OR (phase <> 'result' AND executed = 0 AND coalesce(exec_ok, 0) = 0))
);
CREATE INDEX idx_capability_audit_capability_time ON sf_capability_decision_audit(capability_id, created_at);
CREATE INDEX idx_capability_audit_decision_time ON sf_capability_decision_audit(decision, created_at);
