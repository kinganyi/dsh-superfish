import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import type {
  LinkApp,
  LinkCapabilities,
  LinkMode,
  LinkScope,
  LinkTarget,
  LinkTier,
} from "../shared/agent-link.ts";

export type AgentLinkBindingStatus =
  | "pending"
  | "ready"
  | "deleted"
  | "archived"
  | "busy"
  | "auth"
  | "offline"
  | "mismatch"
  | "unknown"
  | "unsupported"
  | "setup"
  | "revoked"
  | "cleared"
  | "unbound";

export type AgentLinkRequestStatus =
  | "claimed"
  | "creating"
  | "dispatching"
  | "accepted"
  | "completed"
  | "uncertain"
  | "rejected";

export type AgentLinkTargetStatus = "active" | "deleted" | "superseded" | "cleared";

export type AgentLinkErrorCode =
  | "INVALID_INPUT"
  | "NOT_MIGRATED"
  | "ALREADY_BOUND"
  | "TARGET_CLAIMED"
  | "LOOPBACK"
  | "STALE_BINDING"
  | "DRIVER_UNAVAILABLE"
  | "DRIVER_INVALID"
  | "DRIVER_CONFLICT"
  | "DRIVER_SCOPE_MISMATCH"
  | "TIER_NOT_AVAILABLE"
  | "MODEL_UNAVAILABLE"
  | "CREATE_UNSUPPORTED"
  | "TARGET_DELETED"
  | "TARGET_ARCHIVED"
  | "TARGET_BUSY"
  | "TARGET_AUTH"
  | "TARGET_OFFLINE"
  | "TARGET_MISMATCH"
  | "TARGET_UNKNOWN"
  | "TARGET_UNSUPPORTED"
  | "UNAUTHORIZED"
  | "ABORTED"
  | "NOT_BOUND";

export class AgentLinkError extends Error {
  readonly code: AgentLinkErrorCode;
  constructor(code: AgentLinkErrorCode, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "AgentLinkError";
    this.code = code;
  }
}

export interface StoredBinding {
  sessionUid: string;
  app: LinkApp;
  deviceId: string;
  profileId: string;
  workspace: string;
  nativeId: string | null;
  title: string;
  generation: number;
  tier: LinkTier;
  mode: LinkMode;
  model: string | null;
  keepContext: boolean;
  createUnknown: boolean;
  status: AgentLinkBindingStatus;
  verificationJson: string | null;
  lastVerifiedAt: string | null;
  lastCheckedAt: string | null;
  lastCheckStatus: string | null;
  activeRequestId: string | null;
  revokedAt: string | null;
  clearedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredTarget {
  sessionUid: string;
  generation: number;
  app: LinkApp;
  deviceId: string;
  profileId: string;
  workspace: string;
  nativeId: string;
  title: string;
  status: AgentLinkTargetStatus;
  createdAt: string;
  retiredAt: string | null;
}

export interface StoredTurn {
  sessionUid: string;
  generation: number;
  seq: number;
  role: "user" | "assistant";
  text: string;
  eventId: string;
  requestId: string | null;
  createdAt: string;
}

export interface StoredRequest {
  requestId: string;
  sessionUid: string;
  generation: number;
  kind: "turn";
  payloadHash: string;
  status: AgentLinkRequestStatus;
  resultJson: string;
  createdAt: string;
  updatedAt: string;
}

/** Durable call-turn binding for command sends (only hashes/sequence numbers, never message text). */
export interface CommandCallIdentityInput {
  sessionUid: string;
  callHash: string;
  turnStartSeq: number;
  userMessageSeq: number;
  now: string;
}

/** `locked` is a hard lock (recovery/abort-after-dispatch); `uncertain` comes from the request ledger. */
export type CommandGenerationLock = "none" | "uncertain" | "locked";

const COMMAND_GATE_PREFIX = "agent_link_command_gate:";
const COMMAND_CALL_PREFIX = "agent_link_command_call:";

/** Internal identity pin stored alongside capabilities in `verification_json`.
 *  It is never projected through `AgentLinkBinding.verification`. */
export interface BindingIdentityPin {
  version: 1;
  fingerprint: string;
  generation: number;
  broken?: boolean;
}

const IDENTITY_KEY = "_bindingIdentity";

export function parseBindingIdentityPin(verificationJson: string | null): BindingIdentityPin | null {
  if (verificationJson === null || verificationJson.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(verificationJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const raw = (parsed as Record<string, unknown>)[IDENTITY_KEY];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const pin = raw as Record<string, unknown>;
    if (pin.version !== 1) return null;
    if (typeof pin.fingerprint !== "string" || pin.fingerprint.length === 0) return null;
    if (typeof pin.generation !== "number" || !Number.isSafeInteger(pin.generation) || pin.generation < 1) return null;
    if (pin.broken !== undefined && typeof pin.broken !== "boolean") return null;
    return {
      version: 1,
      fingerprint: pin.fingerprint,
      generation: pin.generation,
      ...(pin.broken === true ? { broken: true } : {}),
    };
  } catch {
    return null;
  }
}

function composeVerification(verification: LinkCapabilities, pin: BindingIdentityPin | null): string {
  const out: Record<string, unknown> = { ...verification };
  if (pin !== null) out[IDENTITY_KEY] = pin;
  return JSON.stringify(out);
}

/** Capability refreshes may replace the capability fields only; the identity pin is retained. */
function preserveIdentityPin(verificationJson: string | null, verification: LinkCapabilities): string {
  return composeVerification(verification, parseBindingIdentityPin(verificationJson));
}

function updateIdentityPin(
  verificationJson: string | null,
  update: (pin: BindingIdentityPin) => BindingIdentityPin,
): string | null {
  if (verificationJson === null) return null;
  const pin = parseBindingIdentityPin(verificationJson);
  if (pin === null) return verificationJson;
  let parsed: unknown;
  try {
    parsed = JSON.parse(verificationJson);
  } catch {
    return verificationJson;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return verificationJson;
  const out = parsed as Record<string, unknown>;
  out[IDENTITY_KEY] = update(pin);
  return JSON.stringify(out);
}

const BINDING_COLUMNS = `session_uid AS sessionUid, app, device_id AS deviceId, profile_id AS profileId, workspace,
  native_id AS nativeId, title, generation, tier, mode, model, keep_context AS keepContext,
  create_unknown AS createUnknown, status,
  verification_json AS verificationJson, last_verified_at AS lastVerifiedAt, last_checked_at AS lastCheckedAt,
  last_check_status AS lastCheckStatus, active_request_id AS activeRequestId, revoked_at AS revokedAt,
  cleared_at AS clearedAt, created_at AS createdAt, updated_at AS updatedAt`;

const TARGET_COLUMNS = `session_uid AS sessionUid, generation, app, device_id AS deviceId,
  profile_id AS profileId, workspace, native_id AS nativeId, title, status,
  created_at AS createdAt, retired_at AS retiredAt`;

const TURN_COLUMNS = `session_uid AS sessionUid, generation, seq, role, text, event_id AS eventId,
  request_id AS requestId, created_at AS createdAt`;

const REQUEST_COLUMNS = `request_id AS requestId, session_uid AS sessionUid, generation, kind,
  payload_hash AS payloadHash, status, result_json AS resultJson, created_at AS createdAt, updated_at AS updatedAt`;

function text(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function mapBinding(row: Record<string, unknown>): StoredBinding {
  return {
    sessionUid: text(row.sessionUid),
    app: text(row.app) as LinkApp,
    deviceId: text(row.deviceId),
    profileId: text(row.profileId),
    workspace: text(row.workspace),
    nativeId: nullableText(row.nativeId),
    title: text(row.title),
    generation: Number(row.generation),
    tier: text(row.tier) as LinkTier,
    mode: text(row.mode) as LinkMode,
    model: nullableText(row.model),
    keepContext: Number(row.keepContext) === 1,
    createUnknown: Number(row.createUnknown) === 1,
    status: text(row.status) as AgentLinkBindingStatus,
    verificationJson: nullableText(row.verificationJson),
    lastVerifiedAt: nullableText(row.lastVerifiedAt),
    lastCheckedAt: nullableText(row.lastCheckedAt),
    lastCheckStatus: nullableText(row.lastCheckStatus),
    activeRequestId: nullableText(row.activeRequestId),
    revokedAt: nullableText(row.revokedAt),
    clearedAt: nullableText(row.clearedAt),
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
  };
}

function mapTarget(row: Record<string, unknown>): StoredTarget {
  return {
    sessionUid: text(row.sessionUid),
    generation: Number(row.generation),
    app: text(row.app) as LinkApp,
    deviceId: text(row.deviceId),
    profileId: text(row.profileId),
    workspace: text(row.workspace),
    nativeId: text(row.nativeId),
    title: text(row.title),
    status: text(row.status) as AgentLinkTargetStatus,
    createdAt: text(row.createdAt),
    retiredAt: nullableText(row.retiredAt),
  };
}

function mapTurn(row: Record<string, unknown>): StoredTurn {
  return {
    sessionUid: text(row.sessionUid),
    generation: Number(row.generation),
    seq: Number(row.seq),
    role: text(row.role) as "user" | "assistant",
    text: text(row.text),
    eventId: text(row.eventId),
    requestId: nullableText(row.requestId),
    createdAt: text(row.createdAt),
  };
}

function mapRequest(row: Record<string, unknown>): StoredRequest {
  return {
    requestId: text(row.requestId),
    sessionUid: text(row.sessionUid),
    generation: Number(row.generation),
    kind: "turn",
    payloadHash: text(row.payloadHash),
    status: text(row.status) as AgentLinkRequestStatus,
    resultJson: text(row.resultJson),
    createdAt: text(row.createdAt),
    updatedAt: text(row.updatedAt),
  };
}

export function isInactiveBindingStatus(status: AgentLinkBindingStatus): boolean {
  return status === "unbound" || status === "cleared" || status === "revoked";
}

function sameScope(a: Pick<LinkScope, "app" | "deviceId" | "profileId" | "workspace">, b: LinkScope): boolean {
  return a.app === b.app && a.deviceId === b.deviceId && a.profileId === b.profileId && a.workspace === b.workspace;
}

/** Atomic-before-write precondition for binding. expectedGeneration=0 means "no active binding". */
export function assertBindPrecondition(existing: StoredBinding | null, expectedGeneration: number | undefined): void {
  if (expectedGeneration !== undefined) {
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
      throw new AgentLinkError("INVALID_INPUT", "expectedGeneration");
    }
    if (existing === null) {
      if (expectedGeneration !== 0) throw new AgentLinkError("STALE_BINDING");
    } else if (expectedGeneration === 0) {
      if (!isInactiveBindingStatus(existing.status)) throw new AgentLinkError("ALREADY_BOUND");
    } else if (existing.generation !== expectedGeneration) {
      throw new AgentLinkError("STALE_BINDING");
    }
  }
  if (existing && !isInactiveBindingStatus(existing.status)) throw new AgentLinkError("ALREADY_BOUND");
}

export interface SaveBindingInput {
  sessionUid: string;
  scope: LinkScope;
  nativeId: string;
  title: string;
  tier: LinkTier;
  mode: LinkMode;
  model: string | null;
  keepContext: boolean;
  verification: LinkCapabilities;
  /** Trusted server-side screen identity confirmed together with this binding lifecycle. */
  identityFingerprint?: string | null;
  now: string;
  expectedGeneration?: number;
}

export interface SavePendingBindingInput {
  sessionUid: string;
  scope: LinkScope;
  title: string;
  tier: LinkTier;
  mode: LinkMode;
  model: string | null;
  keepContext: boolean;
  verification: LinkCapabilities;
  identityFingerprint?: string | null;
  now: string;
  expectedGeneration?: number;
}

export interface ClaimRequestInput {
  requestId: string;
  sessionUid: string;
  generation: number;
  payloadHash: string;
  now: string;
}

export type ClaimRequestResult =
  | { kind: "claimed"; binding: StoredBinding; request: StoredRequest }
  | { kind: "existing"; request: StoredRequest }
  | { kind: "busy"; request: StoredRequest }
  | { kind: "unavailable"; binding: StoredBinding | null };

export interface RecordCheckInput {
  sessionUid: string;
  expectedGeneration: number;
  status: AgentLinkBindingStatus;
  lastCheckStatus: string;
  title?: string;
  verification?: LinkCapabilities;
  verified: boolean;
  checkedAt: string;
  markTargetDeleted?: boolean;
}

export interface SaveCreatedTargetInput {
  sessionUid: string;
  requestId: string;
  expectedGeneration: number;
  target: LinkTarget;
  verification: LinkCapabilities;
  now: string;
}

export interface FinalizeRequestInput {
  requestId: string;
  sessionUid: string;
  expectedGeneration: number;
  status: "accepted" | "completed" | "uncertain" | "rejected";
  resultJson: string;
  now: string;
  binding?: {
    status?: AgentLinkBindingStatus;
    title?: string;
    verification?: LinkCapabilities;
    lastCheckStatus?: string;
    verified?: boolean;
  };
  turns?: readonly { role: "user" | "assistant"; text: string; eventId: string }[];
}

export type FinalizeRequestResult =
  | { ok: true; request: StoredRequest; binding: StoredBinding }
  | { ok: false; request: StoredRequest | null };

export interface TerminateSessionInput {
  sessionUid: string;
  kind: "unbind" | "revoke";
  reason: string;
  now: string;
  expectedGeneration?: number;
}

export interface ClearContextInput {
  sessionUid: string;
  now: string;
  expectedGeneration?: number;
}

export class AgentLinkStore {
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  ready(): boolean {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name IN (
        'sf_agent_link_bindings','sf_agent_link_targets','sf_agent_link_turns','sf_agent_link_requests'
      )`,
    ).get();
    return Number(row?.n ?? 0) === 4;
  }

  getBinding(sessionUid: string): StoredBinding | null {
    const row = this.db.prepare(`SELECT ${BINDING_COLUMNS} FROM sf_agent_link_bindings WHERE session_uid = ?`).get(sessionUid);
    return row ? mapBinding(row) : null;
  }

  listBindings(): StoredBinding[] {
    return this.db.prepare(`SELECT ${BINDING_COLUMNS} FROM sf_agent_link_bindings ORDER BY session_uid`).all().map(mapBinding);
  }

  listTargets(sessionUid: string): StoredTarget[] {
    return this.db.prepare(
      `SELECT ${TARGET_COLUMNS} FROM sf_agent_link_targets WHERE session_uid = ? ORDER BY generation`,
    ).all(sessionUid).map(mapTarget);
  }

  getTarget(sessionUid: string, generation: number): StoredTarget | null {
    const row = this.db.prepare(
      `SELECT ${TARGET_COLUMNS} FROM sf_agent_link_targets WHERE session_uid = ? AND generation = ?`,
    ).get(sessionUid, generation);
    return row ? mapTarget(row) : null;
  }

  getRequest(requestId: string): StoredRequest | null {
    const row = this.db.prepare(`SELECT ${REQUEST_COLUMNS} FROM sf_agent_link_requests WHERE request_id = ?`).get(requestId);
    return row ? mapRequest(row) : null;
  }

  private commandGateKey(sessionUid: string, generation: number): string {
    return `${COMMAND_GATE_PREFIX}${encodeURIComponent(sessionUid)}:${String(generation)}`;
  }

  private commandCallKey(sessionUid: string, callHash: string): string {
    return `${COMMAND_CALL_PREFIX}${encodeURIComponent(sessionUid)}:${callHash}`;
  }

  /** Explicit lifecycle changes start a new authorization domain for command call identities. */
  private clearCommandState(sessionUid: string): void {
    try {
      const gated = `${COMMAND_GATE_PREFIX}${encodeURIComponent(sessionUid)}:`;
      this.db.prepare("DELETE FROM sf_settings_kv WHERE substr(key, 1, length(?)) = ?").run(gated, gated);
      const calls = `${COMMAND_CALL_PREFIX}${encodeURIComponent(sessionUid)}:`;
      this.db.prepare("DELETE FROM sf_settings_kv WHERE substr(key, 1, length(?)) = ?").run(calls, calls);
    } catch {
      /* optional settings storage; request-ledger redaction still protects old receipts */
    }
  }

  /** Persist the first authorized turn for a command call identity; a different later turn is stale
   *  and must neither replay an old reply nor silently send the old call in the new turn. */
  claimCommandCall(input: CommandCallIdentityInput): "ok" | "turn_changed" | "unavailable" {
    try {
      return inImmediateTx(this.db, (): "ok" | "turn_changed" | "unavailable" => {
        const key = this.commandCallKey(input.sessionUid, input.callHash);
        const row = this.db.prepare("SELECT value_json AS valueJson FROM sf_settings_kv WHERE key = ?").get(key);
        if (row) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(text(row.valueJson));
          } catch {
            return "turn_changed";
          }
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "turn_changed";
          const rec = parsed as Record<string, unknown>;
          if (rec.v !== 1 || rec.turnStartSeq !== input.turnStartSeq) return "turn_changed";
          if (typeof rec.userMessageSeq === "number" && rec.userMessageSeq !== input.userMessageSeq) {
            return "turn_changed";
          }
          return "ok";
        }
        this.db.prepare(
          `INSERT OR IGNORE INTO sf_settings_kv (key, value_json, updated_at, updated_by)
           VALUES (?, ?, ?, 'agent-link')`,
        ).run(
          key,
          JSON.stringify({
            v: 1,
            turnStartSeq: input.turnStartSeq,
            userMessageSeq: input.userMessageSeq,
            createdAt: input.now,
          }),
          input.now,
        );
        return "ok";
      });
    } catch {
      return "unavailable";
    }
  }

  /** True when this exact lifecycle already produced an uncertain receipt or a hard lock marker. */
  commandGenerationLock(sessionUid: string, generation: number): CommandGenerationLock {
    try {
      const marker = this.db.prepare(
        "SELECT 1 AS hit FROM sf_settings_kv WHERE key = ? LIMIT 1",
      ).get(this.commandGateKey(sessionUid, generation));
      if (marker !== undefined) return "locked";
    } catch {
      /* fall through to the request ledger */
    }
    try {
      const hit = this.db.prepare(
        `SELECT 1 AS hit FROM sf_agent_link_requests
         WHERE session_uid = ? AND generation = ? AND status = 'uncertain' LIMIT 1`,
      ).get(sessionUid, generation);
      if (hit !== undefined) return "uncertain";
    } catch {
      /* an unmigrated store is rejected by the service before dispatch */
    }
    return "none";
  }

  /** Hard-lock one generation: used for abort-after-dispatch and recovery bumps where a possibly
   *  delivered attempt must never be replayed or re-sent in that generation. */
  lockCommandGeneration(sessionUid: string, generation: number, now: string): void {
    try {
      this.db.prepare(
        `INSERT OR REPLACE INTO sf_settings_kv (key, value_json, updated_at, updated_by)
         VALUES (?, ?, ?, 'agent-link')`,
      ).run(
        this.commandGateKey(sessionUid, generation),
        JSON.stringify({ v: 1, lockedAt: now }),
        now,
      );
    } catch {
      /* best effort: the request ledger still prevents the same-request replay */
    }
  }

  listTurns(sessionUid: string): StoredTurn[] {
    return this.db.prepare(
      `SELECT ${TURN_COLUMNS} FROM sf_agent_link_turns WHERE session_uid = ? ORDER BY seq`,
    ).all(sessionUid).map(mapTurn);
  }

  /** Read-only loopback test over active DSH bindings. A list miss is never involved.
   *  Production keeps the business `session_uid` and the host `session_id` in separate columns, so
   *  every hop resolves both namespaces through `sf_sessions` (`host = 'dsh'`). Identifiers without
   *  a mapping keep the legacy same-string behavior used by direct store/service callers. */
  wouldLoop(sessionUid: string, target: Pick<LinkScope, "app"> & { nativeId: string }): boolean {
    if (target.app !== "dsh") return false;
    const sourceHostIds = this.dshHostSessionIds(sessionUid);
    if (target.nativeId === sessionUid || sourceHostIds.includes(target.nativeId)) return true;
    const targetOwnerUid = this.dshSessionUidForHostId(target.nativeId);
    if (targetOwnerUid !== null && targetOwnerUid === sessionUid) return true;
    const seen = new Set<string>([sessionUid, ...sourceHostIds]);
    const lookup = this.db.prepare(
      `SELECT app, native_id AS nativeId, status, cleared_at AS clearedAt, revoked_at AS revokedAt
       FROM sf_agent_link_bindings WHERE session_uid = ?`,
    );
    let cursor = target.nativeId;
    for (let depth = 0; depth < 64; depth += 1) {
      if (seen.has(cursor)) return true;
      const ownerUid = this.dshSessionUidForHostId(cursor) ?? cursor;
      if (seen.has(ownerUid) && ownerUid !== cursor) return true;
      seen.add(cursor);
      seen.add(ownerUid);
      const row = lookup.get(ownerUid);
      if (!row) return false;
      if (text(row.app) !== "dsh") return false;
      const status = text(row.status);
      if (status === "unbound" || status === "cleared" || status === "revoked"
          || (row.clearedAt !== null && row.clearedAt !== undefined)
          || (row.revokedAt !== null && row.revokedAt !== undefined)) return false;
      const next = nullableText(row.nativeId);
      if (next === null || next.length === 0) return false;
      cursor = next;
    }
    return true;
  }

  /** Host session ids mapped to one business session (`host = 'dsh'` only). */
  private dshHostSessionIds(sessionUid: string): string[] {
    return this.db.prepare(
      `SELECT session_id AS sessionId FROM sf_sessions WHERE host = 'dsh' AND session_uid = ?`,
    ).all(sessionUid)
      .map((row) => text(row.sessionId))
      .filter((sessionId) => sessionId.length > 0);
  }

  /** Business session owning one host session id, or null when no dsh mapping row exists. */
  private dshSessionUidForHostId(hostSessionId: string): string | null {
    const row = this.db.prepare(
      `SELECT session_uid AS sessionUid FROM sf_sessions WHERE host = 'dsh' AND session_id = ?`,
    ).get(hostSessionId);
    if (!row) return null;
    const sessionUid = nullableText(row.sessionUid);
    return sessionUid !== null && sessionUid.length > 0 ? sessionUid : null;
  }

  private redactRequests(sessionUid: string, reason: string, now: string, keepActiveUnknown = false): void {
    const rejected = JSON.stringify({ status: "rejected", reason });
    const uncertain = JSON.stringify({ status: "uncertain", reason });
    if (keepActiveUnknown) {
      this.db.prepare(
        `UPDATE sf_agent_link_requests SET
           status = CASE WHEN status IN ('claimed','creating','dispatching') THEN 'uncertain' ELSE 'rejected' END,
           result_json = CASE WHEN status IN ('claimed','creating','dispatching') THEN ? ELSE ? END,
           updated_at = ?
         WHERE session_uid = ?`,
      ).run(uncertain, rejected, now, sessionUid);
    } else {
      this.db.prepare(
        `UPDATE sf_agent_link_requests SET status = 'rejected', result_json = ?, updated_at = ? WHERE session_uid = ?`,
      ).run(rejected, now, sessionUid);
    }
  }

  /** A fresh bind lifecycle never revives an old receipt. Preserve uncertain/rejected truth
   *  while dropping every plaintext or result field; non-terminal or accepted results become safe
   *  terminal refusals. */
  private redactRequestsForRebind(sessionUid: string, now: string): void {
    const rows = this.db.prepare(
      `SELECT request_id AS requestId, status, result_json AS resultJson
       FROM sf_agent_link_requests WHERE session_uid = ?`,
    ).all(sessionUid);
    const upd = this.db.prepare(
      "UPDATE sf_agent_link_requests SET status = ?, result_json = ?, updated_at = ? WHERE request_id = ?",
    );
    for (const row of rows) {
      const oldStatus = text(row.status);
      let status: AgentLinkRequestStatus;
      let reason = "REBOUND";
      if (oldStatus === "uncertain" || oldStatus === "rejected") {
        status = oldStatus;
        try {
          const parsed = JSON.parse(text(row.resultJson)) as Record<string, unknown>;
          if (typeof parsed.reason === "string" && parsed.reason.length > 0) reason = parsed.reason;
        } catch { /* keep REBOUND */ }
      } else if (oldStatus === "claimed" || oldStatus === "creating" || oldStatus === "dispatching") {
        status = "uncertain";
      } else {
        status = "rejected";
      }
      upd.run(status, JSON.stringify({ status, reason }), now, text(row.requestId));
    }
  }

  /** Clearing retained context keeps the target binding: wipe turns and every receipt's
   *  conversation fields, mark in-flight requests uncertain, and preserve terminal status. */
  private redactRequestsForClear(sessionUid: string, now: string): void {
    const rows = this.db.prepare(
      `SELECT request_id AS requestId, status, result_json AS resultJson
       FROM sf_agent_link_requests WHERE session_uid = ?`,
    ).all(sessionUid);
    const upd = this.db.prepare(
      "UPDATE sf_agent_link_requests SET status = ?, result_json = ?, updated_at = ? WHERE request_id = ?",
    );
    for (const row of rows) {
      const oldStatus = text(row.status);
      let reason = "CLEARED";
      try {
        const parsed = JSON.parse(text(row.resultJson)) as Record<string, unknown>;
        if (typeof parsed.reason === "string" && parsed.reason.length > 0) reason = parsed.reason;
      } catch { /* keep CLEARED */ }
      let status: AgentLinkRequestStatus;
      if (oldStatus === "claimed" || oldStatus === "creating" || oldStatus === "dispatching") {
        status = "uncertain";
        reason = "CLEARED";
      } else if (oldStatus === "accepted" || oldStatus === "completed") {
        status = oldStatus;
        reason = "CLEARED";
      } else if (oldStatus === "uncertain" || oldStatus === "rejected") {
        status = oldStatus;
      } else {
        status = "rejected";
      }
      upd.run(status, JSON.stringify({ status, reason }), now, text(row.requestId));
    }
  }

  /** An observed account-identity change permanently retires retained content for this
   *  binding lifecycle. In-flight or previously accepted/completed turns become content-free
   *  uncertain receipts; explicit rejected/uncertain outcomes keep their safe reason only. */
  private redactRequestsForIdentityChange(sessionUid: string, reason: string, now: string): void {
    const rows = this.db.prepare(
      `SELECT request_id AS requestId, status, result_json AS resultJson
       FROM sf_agent_link_requests WHERE session_uid = ?`,
    ).all(sessionUid);
    const upd = this.db.prepare(
      "UPDATE sf_agent_link_requests SET status = ?, result_json = ?, updated_at = ? WHERE request_id = ?",
    );
    for (const row of rows) {
      const oldStatus = text(row.status);
      let status: AgentLinkRequestStatus;
      let outReason = reason;
      if (oldStatus === "rejected" || oldStatus === "uncertain") {
        status = oldStatus;
        try {
          const parsed = JSON.parse(text(row.resultJson)) as Record<string, unknown>;
          if (typeof parsed.reason === "string" && parsed.reason.length > 0) outReason = parsed.reason;
        } catch { /* keep the identity reason */ }
      } else {
        status = "uncertain";
      }
      upd.run(status, JSON.stringify({ status, reason: outReason }), now, text(row.requestId));
    }
  }

  saveBinding(input: SaveBindingInput): StoredBinding {
    return inImmediateTx(this.db, () => {
      const existing = this.getBinding(input.sessionUid);
      assertBindPrecondition(existing, input.expectedGeneration);
      const scope = input.scope;
      if (this.wouldLoop(input.sessionUid, { app: scope.app, nativeId: input.nativeId })) {
        throw new AgentLinkError("LOOPBACK");
      }
      const claimed = this.db.prepare(
        `SELECT session_uid AS sessionUid FROM sf_agent_link_targets
         WHERE app = ? AND device_id = ? AND profile_id = ? AND workspace = ? AND native_id = ? AND status = 'active'`,
      ).get(scope.app, scope.deviceId, scope.profileId, scope.workspace, input.nativeId);
      if (claimed && text(claimed.sessionUid) !== input.sessionUid) throw new AgentLinkError("TARGET_CLAIMED");

      const generation = existing ? existing.generation + 1 : 1;
      this.db.prepare("DELETE FROM sf_agent_link_turns WHERE session_uid = ?").run(input.sessionUid);
      this.db.prepare("DELETE FROM sf_agent_link_targets WHERE session_uid = ?").run(input.sessionUid);
      if (existing) this.redactRequestsForRebind(input.sessionUid, input.now);
      this.clearCommandState(input.sessionUid);
      const pin: BindingIdentityPin | null = typeof input.identityFingerprint === "string"
        && input.identityFingerprint.length > 0
        ? { version: 1, fingerprint: input.identityFingerprint, generation }
        : null;
      const verificationJson = composeVerification(input.verification, pin);
      this.db.prepare(
         `INSERT INTO sf_agent_link_bindings (
           session_uid, app, device_id, profile_id, workspace, native_id, title, generation,
           tier, mode, model, keep_context, create_unknown, status, verification_json, last_verified_at, last_checked_at,
           last_check_status, active_request_id, revoked_at, cleared_at, created_at, updated_at
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,NULL,NULL,NULL,?,?)
         ON CONFLICT(session_uid) DO UPDATE SET
           app = excluded.app, device_id = excluded.device_id, profile_id = excluded.profile_id,
           workspace = excluded.workspace, native_id = excluded.native_id, title = excluded.title,
           generation = excluded.generation, tier = excluded.tier,
           mode = excluded.mode, model = excluded.model, keep_context = excluded.keep_context,
           create_unknown = 0, status = excluded.status, verification_json = excluded.verification_json,
           last_verified_at = excluded.last_verified_at, last_checked_at = excluded.last_checked_at,
           last_check_status = excluded.last_check_status, active_request_id = NULL,
           revoked_at = NULL, cleared_at = NULL, created_at = excluded.created_at, updated_at = excluded.updated_at`,
      ).run(
        input.sessionUid, scope.app, scope.deviceId, scope.profileId, scope.workspace, input.nativeId,
        input.title, generation, input.tier, input.mode, input.model, input.keepContext ? 1 : 0, "ready",
        verificationJson, input.now, input.now, "ready", input.now, input.now,
      );
      this.db.prepare(
         `INSERT INTO sf_agent_link_targets (
           session_uid, generation, app, device_id, profile_id, workspace, native_id, title,
           status, created_at, retired_at
         ) VALUES (?,?,?,?,?,?,?,?,'active',?,NULL)`,
      ).run(
        input.sessionUid, generation, scope.app, scope.deviceId, scope.profileId, scope.workspace,
        input.nativeId, input.title, input.now,
      );
      return this.getBinding(input.sessionUid)!;
    });
  }

  savePendingBinding(input: SavePendingBindingInput): StoredBinding {
    return inImmediateTx(this.db, () => {
      const existing = this.getBinding(input.sessionUid);
      assertBindPrecondition(existing, input.expectedGeneration);
      const scope = input.scope;
      const generation = existing ? existing.generation + 1 : 1;
      this.db.prepare("DELETE FROM sf_agent_link_turns WHERE session_uid = ?").run(input.sessionUid);
      this.db.prepare("DELETE FROM sf_agent_link_targets WHERE session_uid = ?").run(input.sessionUid);
      if (existing) this.redactRequestsForRebind(input.sessionUid, input.now);
      this.clearCommandState(input.sessionUid);
      const pin: BindingIdentityPin | null = typeof input.identityFingerprint === "string"
        && input.identityFingerprint.length > 0
        ? { version: 1, fingerprint: input.identityFingerprint, generation }
        : null;
      const verificationJson = composeVerification(input.verification, pin);
      this.db.prepare(
        `INSERT INTO sf_agent_link_bindings (
           session_uid, app, device_id, profile_id, workspace, native_id, title, generation,
           tier, mode, model, keep_context, create_unknown, status, verification_json, last_verified_at, last_checked_at,
           last_check_status, active_request_id, revoked_at, cleared_at, created_at, updated_at
         ) VALUES (?,?,?,?,?,NULL,?,?,?,?,?,?,0,'pending',?,?,NULL,NULL,NULL,NULL,NULL,?,?)
         ON CONFLICT(session_uid) DO UPDATE SET
           app = excluded.app, device_id = excluded.device_id, profile_id = excluded.profile_id,
           workspace = excluded.workspace, native_id = NULL, title = excluded.title,
           generation = excluded.generation, tier = excluded.tier, mode = excluded.mode,
           model = excluded.model, keep_context = excluded.keep_context, create_unknown = 0, status = 'pending',
           verification_json = excluded.verification_json, last_verified_at = excluded.last_verified_at,
           last_checked_at = NULL, last_check_status = NULL, active_request_id = NULL,
           revoked_at = NULL, cleared_at = NULL, created_at = excluded.created_at, updated_at = excluded.updated_at`,
      ).run(
        input.sessionUid, scope.app, scope.deviceId, scope.profileId, scope.workspace, input.title,
        generation, input.tier, input.mode, input.model, input.keepContext ? 1 : 0,
        verificationJson, input.now, input.now, input.now,
      );
      return this.getBinding(input.sessionUid)!;
    });
  }

  claimRequest(input: ClaimRequestInput): ClaimRequestResult {
    return inImmediateTx(this.db, () => {
      const existing = this.getRequest(input.requestId);
      if (existing) return { kind: "existing", request: existing };
      const binding = this.getBinding(input.sessionUid);
      if (!binding || isInactiveBindingStatus(binding.status) || binding.clearedAt !== null || binding.revokedAt !== null
          || binding.generation !== input.generation) {
        return { kind: "unavailable", binding };
      }
      if (binding.activeRequestId !== null) {
        const resultJson = JSON.stringify({ status: "rejected", reason: "BUSY" });
        this.db.prepare(
          `INSERT INTO sf_agent_link_requests (
             request_id, session_uid, generation, kind, payload_hash, status, result_json, created_at, updated_at
           ) VALUES (?,?,?,'turn',?,'rejected',?,?,?)`,
        ).run(
          input.requestId, input.sessionUid, input.generation, input.payloadHash, resultJson, input.now, input.now,
        );
        return { kind: "busy", request: this.getRequest(input.requestId)! };
      }
      this.db.prepare(
        `INSERT INTO sf_agent_link_requests (
           request_id, session_uid, generation, kind, payload_hash, status, result_json, created_at, updated_at
         ) VALUES (?,?,?,'turn',?,'claimed','{}',?,?)`,
      ).run(input.requestId, input.sessionUid, input.generation, input.payloadHash, input.now, input.now);
      const upd = this.db.prepare(
        `UPDATE sf_agent_link_bindings SET active_request_id = ?, updated_at = ?
         WHERE session_uid = ? AND generation = ? AND active_request_id IS NULL
           AND cleared_at IS NULL AND revoked_at IS NULL AND status NOT IN ('unbound','cleared','revoked')`,
      ).run(input.requestId, input.now, input.sessionUid, input.generation);
      if (Number(upd.changes) !== 1) throw new AgentLinkError("STALE_BINDING");
      return { kind: "claimed", binding: this.getBinding(input.sessionUid)!, request: this.getRequest(input.requestId)! };
    });
  }

  markRequestProgress(
    requestId: string,
    sessionUid: string,
    expectedGeneration: number,
    next: "creating" | "dispatching",
    now: string,
  ): boolean {
    return inImmediateTx(this.db, () => {
      const binding = this.getBinding(sessionUid);
      if (!binding || isInactiveBindingStatus(binding.status) || binding.clearedAt !== null || binding.revokedAt !== null
          || binding.generation !== expectedGeneration || binding.activeRequestId !== requestId) return false;
      const upd = this.db.prepare(
        `UPDATE sf_agent_link_requests SET status = ?, updated_at = ?
         WHERE request_id = ? AND session_uid = ? AND generation = ?
           AND status IN ('claimed','creating','dispatching') AND status <> ?`,
      ).run(next, now, requestId, sessionUid, expectedGeneration, next);
      return Number(upd.changes) === 1;
    });
  }

  recordCheck(input: RecordCheckInput): StoredBinding | null {
    return inImmediateTx(this.db, () => {
      const binding = this.getBinding(input.sessionUid);
      if (!binding || isInactiveBindingStatus(binding.status) || binding.clearedAt !== null || binding.revokedAt !== null
          || binding.generation !== input.expectedGeneration) return null;
      const sets = ["status = ?", "last_checked_at = ?", "last_check_status = ?", "updated_at = ?"];
      const params: unknown[] = [input.status, input.checkedAt, input.lastCheckStatus, input.checkedAt];
      if (input.title !== undefined) { sets.push("title = ?"); params.push(input.title); }
      if (input.verification !== undefined) {
        sets.push("verification_json = ?");
        params.push(preserveIdentityPin(binding.verificationJson, input.verification));
      }
      if (input.verified) { sets.push("last_verified_at = ?"); params.push(input.checkedAt); }
      params.push(input.sessionUid, input.expectedGeneration);
      const upd = this.db.prepare(
        `UPDATE sf_agent_link_bindings SET ${sets.join(", ")}
         WHERE session_uid = ? AND generation = ? AND cleared_at IS NULL AND revoked_at IS NULL`,
      ).run(...params);
      if (Number(upd.changes) !== 1) return null;
      if (input.markTargetDeleted && binding.nativeId !== null) {
        this.db.prepare(
          `UPDATE sf_agent_link_targets SET status = 'deleted', retired_at = ?
           WHERE session_uid = ? AND generation = ? AND native_id = ? AND status = 'active'`,
        ).run(input.checkedAt, input.sessionUid, input.expectedGeneration, binding.nativeId);
      }
      return this.getBinding(input.sessionUid);
    });
  }

  /** Persist that a create call may have reached the external side but its target is unknown.
   *  Later turns with any requestId must not blindly create again until an explicit reset. */
  markCreateUnknown(input: {
    sessionUid: string;
    requestId: string;
    expectedGeneration: number;
    verification: LinkCapabilities;
    now: string;
  }): StoredBinding | null {
    return inImmediateTx(this.db, () => {
      const binding = this.getBinding(input.sessionUid);
      if (!binding || isInactiveBindingStatus(binding.status) || binding.clearedAt !== null || binding.revokedAt !== null
          || binding.generation !== input.expectedGeneration || binding.activeRequestId !== input.requestId) return null;
      const upd = this.db.prepare(
        `UPDATE sf_agent_link_bindings
         SET create_unknown = 1, status = 'unknown', last_check_status = 'create_unknown',
             last_checked_at = ?, verification_json = ?, updated_at = ?
         WHERE session_uid = ? AND generation = ? AND active_request_id = ?
           AND cleared_at IS NULL AND revoked_at IS NULL`,
      ).run(
        input.now, preserveIdentityPin(binding.verificationJson, input.verification), input.now,
        input.sessionUid, input.expectedGeneration, input.requestId,
      );
      return Number(upd.changes) === 1 ? this.getBinding(input.sessionUid) : null;
    });
  }

  /** Clear retained conversation only: stop retention, keep the target configuration and status.
   *  In-flight requests become uncertain; terminal receipts keep their status without content. */
  clearContext(input: ClearContextInput): boolean {
    return inImmediateTx(this.db, () => {
      const binding = this.getBinding(input.sessionUid);
      if (!binding) return false;
      if (input.expectedGeneration !== undefined) {
        if (!Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 0) {
          throw new AgentLinkError("INVALID_INPUT", "expectedGeneration");
        }
        if (binding.generation !== input.expectedGeneration) throw new AgentLinkError("STALE_BINDING");
      }
      const activeRequest = binding.activeRequestId === null ? null : this.getRequest(binding.activeRequestId);
      const createUncertain = activeRequest !== null && activeRequest.status === "creating" && binding.status !== "ready";
      const nextCreateUnknown = binding.createUnknown || createUncertain;
      const nextStatus: AgentLinkBindingStatus = createUncertain ? "unknown" : binding.status;
      const nextGeneration = binding.generation + 1;
      const nextVerificationJson = updateIdentityPin(
        binding.verificationJson,
        (pin) => ({ ...pin, generation: nextGeneration }),
      );
      const upd = this.db.prepare(
        `UPDATE sf_agent_link_bindings
         SET generation = ?, keep_context = 0, active_request_id = NULL, create_unknown = ?,
             status = ?, last_check_status = CASE WHEN ? = 1 THEN 'create_unknown' ELSE last_check_status END,
             verification_json = ?, updated_at = ?
         WHERE session_uid = ? AND generation = ?`,
      ).run(
        nextGeneration, nextCreateUnknown ? 1 : 0, nextStatus, createUncertain ? 1 : 0,
        nextVerificationJson ?? binding.verificationJson, input.now, input.sessionUid, binding.generation,
      );
      if (Number(upd.changes) !== 1) throw new AgentLinkError("STALE_BINDING");
      this.db.prepare("DELETE FROM sf_agent_link_turns WHERE session_uid = ?").run(input.sessionUid);
      this.redactRequestsForClear(input.sessionUid, input.now);
      this.clearCommandState(input.sessionUid);
      return true;
    });
  }

  saveCreatedTarget(input: SaveCreatedTargetInput): StoredBinding | null {
    return inImmediateTx(this.db, () => {
      const binding = this.getBinding(input.sessionUid);
      if (!binding || isInactiveBindingStatus(binding.status) || binding.clearedAt !== null || binding.revokedAt !== null
          || binding.generation !== input.expectedGeneration || binding.activeRequestId !== input.requestId) return null;
      const { target } = input;
      if (!sameScope(binding, target)) throw new AgentLinkError("TARGET_MISMATCH");
      if (this.wouldLoop(input.sessionUid, { app: target.app, nativeId: target.nativeId })) {
        throw new AgentLinkError("LOOPBACK");
      }
      const claimed = this.db.prepare(
        `SELECT session_uid AS sessionUid FROM sf_agent_link_targets
         WHERE app = ? AND device_id = ? AND profile_id = ? AND workspace = ? AND native_id = ? AND status = 'active'`,
      ).get(target.app, target.deviceId, target.profileId, target.workspace, target.nativeId);
      if (claimed && text(claimed.sessionUid) !== input.sessionUid) throw new AgentLinkError("TARGET_CLAIMED");
      const nextGeneration = input.expectedGeneration + 1;
      this.db.prepare(
        `UPDATE sf_agent_link_targets SET status = 'superseded', retired_at = ?
         WHERE session_uid = ? AND status = 'active'`,
      ).run(input.now, input.sessionUid);
      this.db.prepare(
        `INSERT INTO sf_agent_link_targets (
           session_uid, generation, app, device_id, profile_id, workspace, native_id, title,
           status, created_at, retired_at
         ) VALUES (?,?,?,?,?,?,?,?,'active',?,NULL)`,
      ).run(
        input.sessionUid, nextGeneration, target.app, target.deviceId, target.profileId,
        target.workspace, target.nativeId, target.title, input.now,
      );
      const updReq = this.db.prepare(
        `UPDATE sf_agent_link_requests SET generation = ?, updated_at = ?
         WHERE request_id = ? AND session_uid = ? AND generation = ?
           AND status IN ('claimed','creating','dispatching')`,
      ).run(nextGeneration, input.now, input.requestId, input.sessionUid, input.expectedGeneration);
      if (Number(updReq.changes) !== 1) throw new AgentLinkError("STALE_BINDING");
      const existingPin = parseBindingIdentityPin(binding.verificationJson);
      const verificationJson = composeVerification(
        input.verification,
        existingPin === null ? null : { ...existingPin, generation: nextGeneration },
      );
      const updBind = this.db.prepare(
        `UPDATE sf_agent_link_bindings
         SET native_id = ?, title = ?, generation = ?, status = 'ready', create_unknown = 0, verification_json = ?,
             last_verified_at = ?, last_checked_at = ?, last_check_status = 'ready', updated_at = ?
         WHERE session_uid = ? AND generation = ? AND active_request_id = ?
           AND cleared_at IS NULL AND revoked_at IS NULL`,
      ).run(
        target.nativeId, target.title, nextGeneration, verificationJson,
        input.now, input.now, input.now, input.sessionUid, input.expectedGeneration, input.requestId,
      );
      if (Number(updBind.changes) !== 1) throw new AgentLinkError("STALE_BINDING");
      return this.getBinding(input.sessionUid)!;
    });
  }

  finalizeRequest(input: FinalizeRequestInput): FinalizeRequestResult {
    return inImmediateTx(this.db, () => {
      const binding = this.getBinding(input.sessionUid);
      const request = this.getRequest(input.requestId);
      if (!request) return { ok: false, request: null };
      if (!binding || isInactiveBindingStatus(binding.status) || binding.clearedAt !== null || binding.revokedAt !== null
          || binding.generation !== input.expectedGeneration || binding.activeRequestId !== input.requestId) {
        return { ok: false, request };
      }
      if (request.sessionUid !== input.sessionUid || request.generation !== input.expectedGeneration) {
        return { ok: false, request };
      }
      if (request.status !== "claimed" && request.status !== "creating" && request.status !== "dispatching") {
        return { ok: false, request };
      }
      const updReq = this.db.prepare(
        `UPDATE sf_agent_link_requests SET status = ?, result_json = ?, updated_at = ?
         WHERE request_id = ? AND session_uid = ? AND generation = ?
           AND status IN ('claimed','creating','dispatching')`,
      ).run(input.status, input.resultJson, input.now, input.requestId, input.sessionUid, input.expectedGeneration);
      if (Number(updReq.changes) !== 1) return { ok: false, request: this.getRequest(input.requestId) };

      const sets = ["active_request_id = NULL", "updated_at = ?"];
      const params: unknown[] = [input.now];
      if (input.binding?.status !== undefined) { sets.push("status = ?"); params.push(input.binding.status); }
      if (input.binding?.title !== undefined) { sets.push("title = ?"); params.push(input.binding.title); }
      if (input.binding?.verification !== undefined) {
        sets.push("verification_json = ?");
        params.push(preserveIdentityPin(binding.verificationJson, input.binding.verification));
      }
      if (input.binding?.lastCheckStatus !== undefined) {
        sets.push("last_check_status = ?", "last_checked_at = ?");
        params.push(input.binding.lastCheckStatus, input.now);
      }
      if (input.binding?.verified) { sets.push("last_verified_at = ?"); params.push(input.now); }
      params.push(input.sessionUid, input.expectedGeneration, input.requestId);
      const updBind = this.db.prepare(
        `UPDATE sf_agent_link_bindings SET ${sets.join(", ")}
         WHERE session_uid = ? AND generation = ? AND active_request_id = ?
           AND cleared_at IS NULL AND revoked_at IS NULL`,
      ).run(...params);
      if (Number(updBind.changes) !== 1) throw new AgentLinkError("STALE_BINDING");

      if (input.turns && input.turns.length > 0) {
        let seq = Number(this.db.prepare(
          "SELECT COALESCE(MAX(seq), 0) AS n FROM sf_agent_link_turns WHERE session_uid = ?",
        ).get(input.sessionUid)?.n ?? 0);
        const ins = this.db.prepare(
          `INSERT INTO sf_agent_link_turns (
             session_uid, generation, seq, role, text, event_id, request_id, created_at
           ) VALUES (?,?,?,?,?,?,?,?)`,
        );
        for (const turn of input.turns) {
          seq += 1;
          ins.run(
            input.sessionUid, input.expectedGeneration, seq, turn.role, turn.text,
            turn.eventId, input.requestId, input.now,
          );
        }
      }
      return { ok: true, request: this.getRequest(input.requestId)!, binding: this.getBinding(input.sessionUid)! };
    });
  }

  private bumpBindingForRecovery(binding: StoredBinding, now: string): void {
    const nextVerificationJson = updateIdentityPin(
      binding.verificationJson,
      (pin) => ({ ...pin, generation: binding.generation + 1 }),
    );
    const upd = this.db.prepare(
      `UPDATE sf_agent_link_bindings SET active_request_id = NULL, generation = generation + 1,
         status = CASE WHEN create_unknown = 1 OR status IN ('ready','pending') THEN 'unknown' ELSE status END,
         last_check_status = CASE WHEN create_unknown = 1 OR status IN ('ready','pending') THEN 'unknown' ELSE last_check_status END,
         last_checked_at = CASE WHEN create_unknown = 1 OR status IN ('ready','pending') THEN ? ELSE last_checked_at END,
         verification_json = ?, updated_at = ?
       WHERE session_uid = ? AND generation = ? AND active_request_id = ?`,
    ).run(
      now, nextVerificationJson ?? binding.verificationJson, now,
      binding.sessionUid, binding.generation, binding.activeRequestId ?? "",
    );
    if (Number(upd.changes) === 1 && binding.mode === "command") {
      this.lockCommandGeneration(binding.sessionUid, binding.generation + 1, now);
    }
  }

  recoverInterrupted(now: string, skipRequestIds?: ReadonlySet<string>): void {
    inImmediateTx(this.db, () => {
      const rows = this.db.prepare(
        `SELECT request_id AS requestId, session_uid AS sessionUid, generation, status
         FROM sf_agent_link_requests WHERE status IN ('claimed','creating','dispatching')`,
      ).all();
      const resultJson = JSON.stringify({ status: "uncertain", reason: "RESULT_UNKNOWN" });
      const updReq = this.db.prepare(
        `UPDATE sf_agent_link_requests SET status = 'uncertain', result_json = ?, updated_at = ?
         WHERE request_id = ? AND status IN ('claimed','creating','dispatching')`,
      );
      for (const row of rows) {
        if (skipRequestIds?.has(text(row.requestId))) continue;
        updReq.run(resultJson, now, text(row.requestId));
        const binding = this.getBinding(text(row.sessionUid));
        if (binding && binding.activeRequestId === text(row.requestId) && binding.generation === Number(row.generation)
            && binding.clearedAt === null && binding.revokedAt === null) {
          if (text(row.status) === "creating" && binding.status !== "ready") {
            this.db.prepare(
              `UPDATE sf_agent_link_bindings
               SET create_unknown = 1, status = 'unknown', last_check_status = 'create_unknown',
                   last_checked_at = ?, updated_at = ?
               WHERE session_uid = ? AND generation = ? AND active_request_id = ?`,
            ).run(now, now, binding.sessionUid, binding.generation, text(row.requestId));
          }
          this.bumpBindingForRecovery(binding, now);
        }
      }
      const active = this.db.prepare(
        `SELECT ${BINDING_COLUMNS} FROM sf_agent_link_bindings WHERE active_request_id IS NOT NULL`,
      ).all().map(mapBinding);
      for (const binding of active) {
        if (binding.activeRequestId !== null && skipRequestIds?.has(binding.activeRequestId)) continue;
        const request = binding.activeRequestId === null ? null : this.getRequest(binding.activeRequestId);
        const stillRunning = request !== null
          && (request.status === "claimed" || request.status === "creating" || request.status === "dispatching")
          && request.sessionUid === binding.sessionUid && request.generation === binding.generation;
        if (!stillRunning) this.bumpBindingForRecovery(binding, now);
      }
    });
  }

  recoverRequest(requestId: string, now: string, reason = "RESULT_UNKNOWN"): StoredRequest | null {
    return inImmediateTx(this.db, () => {
      const request = this.getRequest(requestId);
      if (!request) return null;
      if (request.status !== "claimed" && request.status !== "creating" && request.status !== "dispatching") {
        return request;
      }
      const resultJson = JSON.stringify({ status: "uncertain", reason });
      this.db.prepare(
        `UPDATE sf_agent_link_requests SET status = 'uncertain', result_json = ?, updated_at = ?
         WHERE request_id = ? AND status IN ('claimed','creating','dispatching')`,
      ).run(resultJson, now, requestId);
      const binding = this.getBinding(request.sessionUid);
      if (binding && binding.activeRequestId === requestId && binding.generation === request.generation
          && binding.clearedAt === null && binding.revokedAt === null) {
        if (request.status === "creating" && binding.status !== "ready") {
          this.db.prepare(
            `UPDATE sf_agent_link_bindings
             SET create_unknown = 1, status = 'unknown', last_check_status = 'create_unknown',
                 last_checked_at = ?, updated_at = ?
             WHERE session_uid = ? AND generation = ? AND active_request_id = ?`,
          ).run(now, now, binding.sessionUid, binding.generation, requestId);
        }
        this.bumpBindingForRecovery(binding, now);
      }
      return this.getRequest(requestId);
    });
  }

  isClaimActive(sessionUid: string, requestId: string, expectedGeneration: number): StoredBinding | null {
    const binding = this.getBinding(sessionUid);
    if (!binding || isInactiveBindingStatus(binding.status) || binding.clearedAt !== null || binding.revokedAt !== null
        || binding.generation !== expectedGeneration || binding.activeRequestId !== requestId) return null;
    return binding;
  }

  /** Permanently retire the pinned authorization lifecycle after an observed identity
   *  change. The row stays visible (status `mismatch`) with its pin marked broken; only an
   *  explicit new bind lifecycle can replace it. Retained text and old replies are removed. */
  quarantineIdentity(input: {
    sessionUid: string;
    expectedGeneration?: number;
    reason: string;
    now: string;
    createUnknown?: boolean;
  }): StoredBinding | null {
    return inImmediateTx(this.db, () => {
      const binding = this.getBinding(input.sessionUid);
      if (!binding || isInactiveBindingStatus(binding.status)) return null;
      if (input.expectedGeneration !== undefined && binding.generation !== input.expectedGeneration) return null;
      const verificationJson = updateIdentityPin(
        binding.verificationJson,
        (pin) => ({ ...pin, broken: true }),
      );
      const createUnknown = input.createUnknown === true || binding.createUnknown;
      this.db.prepare(
        `UPDATE sf_agent_link_bindings
         SET status = 'mismatch', keep_context = 0, create_unknown = ?, active_request_id = NULL,
             verification_json = ?, last_check_status = 'identity_changed', last_checked_at = ?, updated_at = ?
         WHERE session_uid = ? AND generation = ?`,
      ).run(
        createUnknown ? 1 : 0, verificationJson ?? binding.verificationJson, input.now, input.now,
        input.sessionUid, binding.generation,
      );
      this.db.prepare("DELETE FROM sf_agent_link_turns WHERE session_uid = ?").run(input.sessionUid);
      this.redactRequestsForIdentityChange(input.sessionUid, input.reason, input.now);
      return this.getBinding(input.sessionUid);
    });
  }

  terminateSession(input: TerminateSessionInput): boolean {
    return inImmediateTx(this.db, () => {
      const binding = this.getBinding(input.sessionUid);
      if (!binding) return false;
      if (input.expectedGeneration !== undefined) {
        if (!Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 0) {
          throw new AgentLinkError("INVALID_INPUT", "expectedGeneration");
        }
        if (binding.generation !== input.expectedGeneration) throw new AgentLinkError("STALE_BINDING");
      }
      if (input.kind === "unbind" && isInactiveBindingStatus(binding.status)) return false;
      const nextGeneration = binding.generation + 1;
      const nextStatus: AgentLinkBindingStatus = input.kind === "unbind" ? "unbound" : "revoked";
      const revokedAt = input.kind === "unbind" ? null : input.now;
      const upd = this.db.prepare(
        `UPDATE sf_agent_link_bindings SET status = ?, generation = ?, native_id = NULL, title = '',
           model = NULL, keep_context = 0, create_unknown = 0, verification_json = NULL, last_verified_at = NULL,
           last_checked_at = NULL, last_check_status = NULL, active_request_id = NULL,
           revoked_at = ?, cleared_at = ?, updated_at = ?
         WHERE session_uid = ? AND generation = ?`,
      ).run(nextStatus, nextGeneration, revokedAt, input.now, input.now, input.sessionUid, binding.generation);
      if (Number(upd.changes) !== 1) throw new AgentLinkError("STALE_BINDING");
      this.db.prepare("DELETE FROM sf_agent_link_turns WHERE session_uid = ?").run(input.sessionUid);
      this.db.prepare("DELETE FROM sf_agent_link_targets WHERE session_uid = ?").run(input.sessionUid);
      this.redactRequests(input.sessionUid, input.reason, input.now, true);
      this.clearCommandState(input.sessionUid);
      return true;
    });
  }
}
