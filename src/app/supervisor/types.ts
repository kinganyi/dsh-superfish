export type RuntimeAdapterKind = "local_session" | "headless" | "external_cli" | "remote_transport";
export type UnitStatus = "registered" | "starting" | "running" | "idle" | "draining" | "restarting" | "stopped" | "failed" | "circuit_open";
export type DesiredState = "running" | "stopped" | "paused";

export interface RuntimeUnitSpec {
  unitId: string;
  kind: RuntimeAdapterKind;
  command?: string;
  args?: string[];
  prompt?: string;
  cwd?: string;
  envAllowlist?: Record<string, string>;
  timeoutMs?: number;
  maxRestarts?: number;
  backoffBaseMs?: number;
  labels?: Record<string, string>;
}

export interface AdapterHandle {
  handleId: string;
  unitId: string;
  pid?: number;
  sessionUid?: string;
  startedAt: string;
  meta?: Record<string, unknown>;
}

export interface TickSummary {
  processed: number;
  restarted: number;
  stopped: number;
  scheduled: number;
  circuitsOpened: number;
  unreachable: number;
  pending: number;
  skipped: boolean;
}

export type SupervisorError = "LEADERSHIP_HELD" | "STALE_SUPERVISOR_EPOCH" | "INVALID_ARGUMENT" |
  "UNIT_NOT_FOUND" | "UNIT_BUSY" | "CIRCUIT_OPEN" | "NOT_CIRCUIT_OPEN" | "HUMAN_REQUIRED" |
  "CWD_NOT_ALLOWED" | "START_FAILED" | "STOP_FAILED" | "STATE_CONFLICT" | "SHUTDOWN_PENDING" |
  "STORAGE_ERROR" | "SPEC_REQUIRED" | "NOT_ACCEPTING_WORK" | "SEND_FAILED";
export type SupervisorResult<T extends object = object> = ({ ok: true } & T) | { ok: false; code: SupervisorError };