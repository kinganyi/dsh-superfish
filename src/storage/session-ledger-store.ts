import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export const PLACEMENT_RUNTIMES = {
  L0_local_root: "local_root", L1_local_headless: "local_headless", L2_local_cli: "local_cli",
  L3_lan_node: "lan_dsh", L4_remote_ssh: "remote_ssh", L5_cloud: "cloud_agent",
} as const;
export type PlacementTier = keyof typeof PLACEMENT_RUNTIMES;
export type RuntimeKind = (typeof PLACEMENT_RUNTIMES)[PlacementTier];
export type SessionStatus = "opening" | "active" | "idle" | "busy" | "blocked" | "closed" | "lost";
const NEXT: Record<SessionStatus, readonly SessionStatus[]> = {
  opening: ["active", "closed", "lost"],
  active: ["busy", "idle", "blocked", "closed", "lost"],
  idle: ["active", "busy", "closed", "lost"],
  busy: ["idle", "active", "blocked", "closed", "lost"],
  blocked: ["active", "idle", "closed", "lost"],
  lost: ["active", "closed"], closed: [],
};

export interface OpenSessionInput {
  sessionUid: string; botId: string; parentSessionUid?: string | null; projectKey?: string | null;
  streamId?: string | null; title?: string; runtimeKind?: RuntimeKind; placementTier?: PlacementTier;
  role?: string | null; actor: string; now?: string;
  onBehalfOf?: string; recordedBy?: string; delegationRef?: string;
}
export interface LedgerSession {
  sessionUid: string; botId: string; parentSessionUid: string | null; projectKey: string | null;
  streamId: string | null; title: string; runtimeKind: RuntimeKind; placementTier: PlacementTier;
  status: SessionStatus; role: string | null; lastHeartbeatAt: string | null; createdAt: string; updatedAt: string;
}
export interface SessionFilter {
  projectKey?: string; streamId?: string; botId?: string; status?: string;
  parentSessionUid?: string | null; limit?: number; offset?: number;
}
export class LedgerError extends Error {
  readonly code: "INVALID_SESSION_INPUT" | "SESSION_NOT_FOUND" | "SESSION_STATE_CONFLICT";
  constructor(code: LedgerError["code"]) { super(code); this.code = code; }
}
function invalid(): never { throw new LedgerError("INVALID_SESSION_INPUT"); }
function required(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) invalid();
  return v.trim();
}
function optional(v: unknown): string | null { return v == null ? null : required(v); }
function time(v: string = new Date().toISOString()): string {
  if (typeof v !== "string" || !Number.isFinite(Date.parse(v))) invalid();
  return new Date(v).toISOString();
}
function checkPair(tier: PlacementTier, runtime: RuntimeKind): void {
  if (!Object.hasOwn(PLACEMENT_RUNTIMES, tier) || PLACEMENT_RUNTIMES[tier] !== runtime) invalid();
}
const SELECT = `SELECT session_uid AS sessionUid, bot_id AS botId, parent_session_uid AS parentSessionUid,
  project_key AS projectKey, stream_id AS streamId, title, runtime_kind AS runtimeKind,
  placement_tier AS placementTier, status, role, last_heartbeat_at AS lastHeartbeatAt,
  created_at AS createdAt, updated_at AS updatedAt FROM sf_session_ledger`;

type TransitionResult = { ok: true; data: LedgerSession } | {
  ok: false; code: "SESSION_STATE_CONFLICT" | "INVALID_SESSION_TRANSITION" | "SESSION_NOT_FOUND";
};
export class SessionLedgerStore {
  private readonly db: SqlDatabase;
  constructor(db: SqlDatabase) { this.db = db; }

  getSession(sessionUid: string): LedgerSession | null {
    const row = this.db.prepare(`${SELECT} WHERE session_uid=?`).get(required(sessionUid));
    return row ? row as unknown as LedgerSession : null;
  }
  private find(uid: string): LedgerSession {
    const row = this.getSession(uid);
    if (!row) throw new LedgerError("SESSION_NOT_FOUND");
    return row;
  }
  private event(uid: string, from: SessionStatus | null, to: SessionStatus, reason: string | null, actor: string, now: string): void {
    this.db.prepare(`INSERT INTO sf_session_ledger_events(session_uid,from_status,to_status,reason,actor,created_at)
      VALUES(?,?,?,?,?,?)`).run(uid, from, to, reason, required(actor), now);
  }
  openSession(input: OpenSessionInput): LedgerSession {
    const uid = required(input.sessionUid);
    return inImmediateTx(this.db, () => {
      const existing = this.getSession(uid);
      if (existing) return existing;
      const now = time(input.now);
      const tier = input.placementTier ?? (input.runtimeKind === undefined ? "L0_local_root" :
        (Object.keys(PLACEMENT_RUNTIMES) as PlacementTier[]).find(k => PLACEMENT_RUNTIMES[k] === input.runtimeKind));
      if (!tier || (input.title !== undefined && typeof input.title !== "string")) invalid();
      const runtime = input.runtimeKind ?? PLACEMENT_RUNTIMES[tier];
      checkPair(tier, runtime);
      const actor = required(input.actor);
      // The frozen event schema provides a single reason field. Direct observations identify
      // themselves, not an invented human approval. Delegated observations require all three fields.
      const direct = input.onBehalfOf === undefined && input.recordedBy === undefined && input.delegationRef === undefined;
      const reason = JSON.stringify({ kind: "open", actor,
        on_behalf_of: direct ? actor : required(input.onBehalfOf),
        recorded_by: direct ? "session-ledger" : required(input.recordedBy),
        delegation_ref: direct ? `direct:${uid}` : required(input.delegationRef) });
      this.db.prepare(`INSERT INTO sf_session_ledger(session_uid,bot_id,parent_session_uid,project_key,
        stream_id,title,runtime_kind,placement_tier,role,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run(uid, required(input.botId), optional(input.parentSessionUid), optional(input.projectKey),
          optional(input.streamId), input.title ?? "", runtime, tier, optional(input.role), now, now);
      this.event(uid, null, "opening", reason, actor, now);
      return this.find(uid);
    });
  }
  transitionStatus(sessionUid: string, expectedStatus: string | null, nextStatus: string,
    reason: string | null, actor: string): TransitionResult {
    const uid = required(sessionUid);
    return inImmediateTx<TransitionResult>(this.db, () => {
      const row = this.getSession(uid);
      if (!row) return { ok: false, code: "SESSION_NOT_FOUND" };
      // null means use the status observed under this write lock; the UPDATE still uses CAS.
      if (expectedStatus !== null && row.status !== expectedStatus) return { ok: false, code: "SESSION_STATE_CONFLICT" };
      const next = NEXT[row.status].find(s => s === nextStatus);
      if (!next) return { ok: false, code: "INVALID_SESSION_TRANSITION" };
      const now = time();
      const result = this.db.prepare(`UPDATE sf_session_ledger SET status=?, updated_at=?
        WHERE session_uid=? AND status=?`).run(next, now, uid, row.status);
      if (Number(result.changes) !== 1) return { ok: false, code: "SESSION_STATE_CONFLICT" };
      this.event(uid, row.status, next, reason, actor, now);
      return { ok: true, data: this.find(uid) };
    });
  }
  heartbeat(sessionUid: string, nowIso: string): LedgerSession {
    const uid = required(sessionUid), now = time(nowIso);
    return inImmediateTx(this.db, () => {
      const row = this.find(uid);
      const result = this.db.prepare(`UPDATE sf_session_ledger SET last_heartbeat_at=?, updated_at=max(updated_at,?)
        WHERE session_uid=? AND status=? AND status<>'closed'
        AND (last_heartbeat_at IS NULL OR last_heartbeat_at<=?)`).run(now, now, uid, row.status, now);
      if (Number(result.changes) !== 1) throw new LedgerError("SESSION_STATE_CONFLICT");
      return this.find(uid);
    });
  }
  assignPlacement(sessionUid: string, tier: PlacementTier, runtimeKind: RuntimeKind,
    reason: string | null, actor: string): LedgerSession {
    const uid = required(sessionUid);
    checkPair(tier, runtimeKind);
    return inImmediateTx(this.db, () => {
      const prev = this.find(uid), now = time();
      const result = this.db.prepare(`UPDATE sf_session_ledger SET placement_tier=?,runtime_kind=?,updated_at=?
        WHERE session_uid=? AND status=? AND status<>'closed' AND placement_tier=? AND runtime_kind=?`)
        .run(tier, runtimeKind, now, uid, prev.status, prev.placementTier, prev.runtimeKind);
      if (Number(result.changes) !== 1) throw new LedgerError("SESSION_STATE_CONFLICT");
      this.db.prepare(`INSERT INTO sf_session_placement_history(session_uid,from_tier,to_tier,from_runtime,
        to_runtime,reason,actor,created_at) VALUES(?,?,?,?,?,?,?,?)`)
        .run(uid, prev.placementTier, tier, prev.runtimeKind, runtimeKind, reason, required(actor), now);
      return this.find(uid);
    });
  }
  listSessions(filter: SessionFilter = {}): LedgerSession[] {
    const clauses: string[] = [], args: (string | number)[] = [];
    const fields = { projectKey: "project_key", streamId: "stream_id", botId: "bot_id", status: "status", parentSessionUid: "parent_session_uid" };
    for (const [key, column] of Object.entries(fields)) {
      const value = filter[key as keyof typeof fields];
      if (value === undefined) continue;
      if (key === "parentSessionUid" && value === null) { clauses.push("parent_session_uid IS NULL"); continue; }
      if (key === "status" && !Object.hasOwn(NEXT, required(value))) invalid();
      clauses.push(`${column}=?`); args.push(required(value));
    }
    const { limit = 50, offset = 0 } = filter;
    if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(offset) || offset < 0) invalid();
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    return this.db.prepare(`${SELECT}${where} ORDER BY updated_at DESC,session_uid LIMIT ? OFFSET ?`)
      .all(...args, Math.min(limit, 200), offset) as unknown as LedgerSession[];
  }
  getLineage(sessionUid: string): { session: LedgerSession; ancestors: LedgerSession[]; descendants: LedgerSession[] } {
    const session = this.find(required(sessionUid));
    const ancestors: LedgerSession[] = [], descendants: LedgerSession[] = [];
    const visited = new Set([session.sessionUid]);
    let parent = session.parentSessionUid;
    while (parent && ancestors.length < 16 && !visited.has(parent)) {
      const row = this.getSession(parent);
      if (!row) break;
      visited.add(parent); ancestors.push(row); parent = row.parentSessionUid;
    }
    // Separate visited sets: in malformed cycles an ancestor may also have real child branches.
    visited.clear(); visited.add(session.sessionUid);
    let frontier = [session.sessionUid];
    const children = this.db.prepare(`${SELECT} WHERE parent_session_uid IN (SELECT value FROM json_each(?)) ORDER BY session_uid`);
    for (let depth = 0; depth < 16 && frontier.length; depth++) {
      const rows = children.all(JSON.stringify(frontier)) as unknown as LedgerSession[];
      frontier = [];
      for (const row of rows) {
        if (visited.has(row.sessionUid)) continue;
        visited.add(row.sessionUid); descendants.push(row); frontier.push(row.sessionUid);
      }
    }
    return { session, ancestors, descendants };
  }
}
