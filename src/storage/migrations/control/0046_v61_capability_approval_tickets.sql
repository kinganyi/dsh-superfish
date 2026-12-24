CREATE TABLE sf_capability_approval_tickets (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  bot_id TEXT,
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  capability_id TEXT NOT NULL,
  action_digest TEXT NOT NULL,
  args_json TEXT NOT NULL,
  summary_zh TEXT NOT NULL,
  risk_class TEXT NOT NULL CHECK (risk_class IN ('read','write','egress','execute','destructive')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','consumed','denied','cancelled','expired')),
  decision TEXT CHECK (decision IS NULL OR decision IN ('allow','deny')),
  close_reason TEXT CHECK (close_reason IS NULL OR close_reason IN (
    'CONSUMED','OWNER_DENIED','OWNER_CANCELLED','REQUEST_ABORTED','APPROVAL_TIMEOUT')),
  closed_by_kind TEXT CHECK (closed_by_kind IS NULL OR closed_by_kind IN ('human','runtime')),
  human_actor_id TEXT,
  requested_at TEXT NOT NULL
    CHECK (length(requested_at) = 24 AND requested_at GLOB '????-??-??T??:??:??.???Z' AND julianday(requested_at) IS NOT NULL),
  expires_at TEXT NOT NULL
    CHECK (length(expires_at) = 24 AND expires_at GLOB '????-??-??T??:??:??.???Z' AND julianday(expires_at) IS NOT NULL),
  decided_at TEXT
    CHECK (decided_at IS NULL OR (length(decided_at) = 24 AND decided_at GLOB '????-??-??T??:??:??.???Z' AND julianday(decided_at) IS NOT NULL)),
  consumed_at TEXT
    CHECK (consumed_at IS NULL OR (length(consumed_at) = 24 AND consumed_at GLOB '????-??-??T??:??:??.???Z' AND julianday(consumed_at) IS NOT NULL)),
  execution_command_id TEXT,
  CHECK (length(args_json) <= 65536 AND julianday(expires_at) > julianday(requested_at)),
  CHECK (julianday(expires_at) <= julianday(requested_at, '+7 days')),
  UNIQUE (owner_id, session_id, call_id),
  CHECK (
    (status = 'pending' AND decision IS NULL AND close_reason IS NULL AND closed_by_kind IS NULL
      AND human_actor_id IS NULL AND decided_at IS NULL AND consumed_at IS NULL AND execution_command_id IS NULL)
    OR (status = 'consumed' AND decision = 'allow' AND close_reason = 'CONSUMED' AND closed_by_kind = 'human'
        AND human_actor_id IS NOT NULL AND decided_at IS NOT NULL AND consumed_at IS NOT NULL AND execution_command_id IS NOT NULL)
    OR (status = 'denied' AND decision = 'deny' AND close_reason = 'OWNER_DENIED' AND closed_by_kind = 'human'
        AND human_actor_id IS NOT NULL AND decided_at IS NOT NULL AND consumed_at IS NULL AND execution_command_id IS NULL)
    OR (status = 'cancelled' AND decision IS NULL AND close_reason IN ('OWNER_CANCELLED','REQUEST_ABORTED') AND decided_at IS NOT NULL AND consumed_at IS NULL
        AND execution_command_id IS NULL
        AND ((close_reason = 'OWNER_CANCELLED' AND closed_by_kind = 'human' AND human_actor_id IS NOT NULL)
          OR (close_reason = 'REQUEST_ABORTED' AND closed_by_kind = 'runtime' AND human_actor_id IS NULL)))
    OR (status = 'expired' AND decision IS NULL AND close_reason = 'APPROVAL_TIMEOUT' AND closed_by_kind = 'runtime'
        AND human_actor_id IS NULL AND decided_at IS NOT NULL AND consumed_at IS NULL AND execution_command_id IS NULL)
  )
);
CREATE UNIQUE INDEX uq_cap_approval_tickets_exec_cmd ON sf_capability_approval_tickets(execution_command_id) WHERE execution_command_id IS NOT NULL;
CREATE INDEX idx_cap_approval_tickets_pending ON sf_capability_approval_tickets(status, expires_at);

CREATE TABLE sf_capability_execution_commands (
  command_id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL UNIQUE REFERENCES sf_capability_approval_tickets(id),
  action_digest TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','succeeded','failed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  result_summary_json TEXT,
  error_code TEXT,
  created_at TEXT NOT NULL
    CHECK (length(created_at) = 24 AND created_at GLOB '????-??-??T??:??:??.???Z' AND julianday(created_at) IS NOT NULL),
  updated_at TEXT NOT NULL
    CHECK (length(updated_at) = 24 AND updated_at GLOB '????-??-??T??:??:??.???Z' AND julianday(updated_at) IS NOT NULL),
  CHECK ((state = 'queued' AND result_summary_json IS NULL AND error_code IS NULL)
      OR (state = 'running' AND result_summary_json IS NULL AND error_code IS NULL)
      OR (state = 'succeeded' AND error_code IS NULL)
      OR (state = 'failed' AND error_code IS NOT NULL))
);

-- 强制所有新票据只能以全空结算字段的 pending 初始态插入（与 0043 insert_guard 同级防线）
CREATE TRIGGER trg_cap_approval_tickets_insert_guard BEFORE INSERT ON sf_capability_approval_tickets
WHEN NEW.status <> 'pending' OR NEW.decision IS NOT NULL OR NEW.close_reason IS NOT NULL
  OR NEW.closed_by_kind IS NOT NULL OR NEW.human_actor_id IS NOT NULL
  OR NEW.decided_at IS NOT NULL OR NEW.consumed_at IS NOT NULL OR NEW.execution_command_id IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_TICKET_MUST_START_PENDING'); END;

-- 只允许 pending 单次迁移到 4 种合法终态之一，且全部身份、能力、参数与有效期字段不可变
CREATE TRIGGER trg_cap_approval_tickets_guard BEFORE UPDATE ON sf_capability_approval_tickets
WHEN NOT (
  OLD.status = 'pending' AND NEW.status IN ('consumed','denied','cancelled','expired')
  AND NEW.id IS OLD.id AND NEW.owner_id IS OLD.owner_id AND NEW.bot_id IS OLD.bot_id
  AND NEW.session_id IS OLD.session_id AND NEW.agent_id IS OLD.agent_id AND NEW.call_id IS OLD.call_id
  AND NEW.capability_id IS OLD.capability_id AND NEW.risk_class IS OLD.risk_class AND NEW.summary_zh IS OLD.summary_zh
  AND NEW.args_json IS OLD.args_json AND NEW.action_digest IS OLD.action_digest
  AND NEW.requested_at IS OLD.requested_at AND NEW.expires_at IS OLD.expires_at
)
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_TICKET_INVALID_TRANSITION'); END;

CREATE TRIGGER trg_cap_approval_tickets_no_delete BEFORE DELETE ON sf_capability_approval_tickets
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_TICKET_NO_DELETE'); END;

-- 执行命令表守卫：冻结 command_id/ticket_id/action_digest/created_at，只允许 queued->running->succeeded/failed 单次 CAS 推进
-- 强制新执行命令只能以 state='queued' 且 attempt_count=0 初始态插入
CREATE TRIGGER trg_cap_exec_commands_insert_guard BEFORE INSERT ON sf_capability_execution_commands
WHEN NEW.state <> 'queued' OR NEW.attempt_count <> 0 OR NEW.result_summary_json IS NOT NULL OR NEW.error_code IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_EXEC_COMMAND_MUST_START_QUEUED'); END;
CREATE TRIGGER trg_cap_exec_commands_guard BEFORE UPDATE ON sf_capability_execution_commands
WHEN NOT (
  NEW.command_id IS OLD.command_id AND NEW.ticket_id IS OLD.ticket_id
  AND NEW.action_digest IS OLD.action_digest AND NEW.created_at IS OLD.created_at
  AND (
    (OLD.state = 'queued' AND NEW.state = 'running' AND NEW.attempt_count = OLD.attempt_count + 1 AND NEW.result_summary_json IS NULL AND NEW.error_code IS NULL)
    OR (OLD.state = 'running' AND NEW.state IN ('succeeded','failed') AND NEW.attempt_count IS OLD.attempt_count)
  )
)
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_EXEC_COMMAND_INVALID_TRANSITION'); END;

CREATE TRIGGER trg_cap_exec_commands_no_delete BEFORE DELETE ON sf_capability_execution_commands
BEGIN SELECT RAISE(ABORT, 'CAPABILITY_EXEC_COMMAND_NO_DELETE'); END;

CREATE VIEW approval_history_v AS
SELECT id AS ticket_id, session_id, capability_id, status, close_reason, 1 AS label_verified,
       decided_at, consumed_at, requested_at, expires_at
FROM sf_capability_approval_tickets
UNION ALL
SELECT id AS ticket_id, session_id, capability_id, state AS status, close_reason, 0 AS label_verified,
       decided_at, consumed_at, requested_at, expires_at
FROM sf_companion_capability_grant_requests;
