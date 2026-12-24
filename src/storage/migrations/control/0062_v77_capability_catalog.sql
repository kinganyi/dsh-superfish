CREATE TABLE sf_capability_catalog (
  capability_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(capability_id)) > 0),
  source TEXT NOT NULL CHECK (source IN ('builtin_tool','mcp','superfish_action','external_executor','automation')),
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  risk_level TEXT NOT NULL CHECK (risk_level IN ('L0','L1','L2')),
  side_effect TEXT NOT NULL CHECK (side_effect IN ('none','local_reversible','external_irreversible','privileged')),
  input_schema_json TEXT CHECK (input_schema_json IS NULL OR (json_valid(input_schema_json) AND json_type(input_schema_json) = 'object')),
  default_policy TEXT NOT NULL CHECK (default_policy IN ('allow','deny','require_approval')),
  required_scopes_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(required_scopes_json) AND json_type(required_scopes_json) = 'array'),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64 AND content_hash NOT GLOB '*[^0-9a-f]*'),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (side_effect NOT IN ('external_irreversible','privileged') OR risk_level = 'L2'),
  CHECK (side_effect <> 'local_reversible' OR risk_level <> 'L0')
);

CREATE TABLE sf_capability_policy_rules (
  rule_id TEXT PRIMARY KEY NOT NULL CHECK (length(trim(rule_id)) > 0),
  capability_pattern TEXT NOT NULL CHECK (length(trim(capability_pattern)) > 0),
  effect TEXT NOT NULL CHECK (effect IN ('allow','deny','require_approval')),
  scope_filter_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(scope_filter_json) AND json_type(scope_filter_json) = 'array'),
  require_ticket INTEGER NOT NULL DEFAULT 0 CHECK (require_ticket IN (0,1)),
  priority INTEGER NOT NULL DEFAULT 100 CHECK (typeof(priority) = 'integer'),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  actor TEXT NOT NULL CHECK (length(trim(actor)) > 0),
  on_behalf_of TEXT NOT NULL CHECK (length(trim(on_behalf_of)) > 0),
  recorded_by TEXT NOT NULL CHECK (length(trim(recorded_by)) > 0),
  delegation_ref TEXT NOT NULL CHECK (length(trim(delegation_ref)) > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
