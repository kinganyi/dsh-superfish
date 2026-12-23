/**
 * Canonical Kernel #6 — SessionRuntime.
 *
 * Subscribes to DSH 0.3.0 root session lifecycle events:
 *   `'session/created'`, `'session/event'`, `'session/disposed'`, `'session/flush'`.
 *
 * Engineering disciplines:
 *  - O(1) event-type whitelist: high-frequency streaming chunks (`llm/delta`, `message/delta`, etc.)
 *    are dropped in O(1) before allocation or timer scheduling.
 *  - Structural updates are micro-batched (150ms) and flushed synchronously on `'session/flush'`,
 *    `'session/disposed'`, or plugin teardown — zero leaked timers, zero SQLite write storms.
 *  - Every newly observed DSH session silently binds to the flagship main-brain BOT (`超级肥鱼`)
 *    and automatically matches `project_id` from `cwd` via longest-prefix `root_path` matching.
 */
import type { EngineForRuntime } from "../domain/engine.ts";
import { redactMetaString } from "../domain/redact.ts";
import { isRoleRetirementCloseReason } from "../domain/role-retirement.ts";
import type { TimelineTaskInput, TimelineTaskStatus } from "../domain/timeline.ts";
import type { Effect } from "../domain/types.ts";
import type { DshEventLike, DshSessionMetaLike } from "./adapters/dsh-adapter.ts";
import type { EffectsOutbox } from "./effects-outbox.ts";
import {
  detectSubagentFromHostRecord,
  extractHostSessionId,
} from "./host-session-identity.ts";

/** O(1) whitelist of DSH session event types we care about (all token streams skipped). */
export const SESSION_EVENT_WHITELIST: ReadonlySet<string> = new Set([
  "session/title",
  "workspace-root/change",
  "session/cwd",
  "turn/start",
  "turn/end",
  "plugin:timeline/tree",
  "plugin:timeline/import",
  "plugin:timeline/import-ready",
  "plugin:timeline/remove",
  "timeline/tree",
  "timeline/checkpoint",
  "timeline/tasks",
]);

/** O(1) whitelist of terminal DSH events forwarded to real-time Corpus v3 capture. */
export const CORPUS_LIVE_EVENT_TYPES: ReadonlySet<string> = new Set([
  "user/message",
  "assistant/message",
  "tool/call",
  "tool/result",
  "compaction/prune",
  "compaction/summary",
  "model/selection",
  "agent-preset/selected",
]);

const ANALYST_PRESET_ID = "superfish-analyst";
const MAX_SESSION_META_CACHE = 2000;

const VALID_TIMELINE_STATUSES: ReadonlySet<TimelineTaskStatus> = new Set<TimelineTaskStatus>([
  "pending",
  "active",
  "done",
  "blocked",
  "paused",
  "retired",
]);

export interface DshSessionLike {
  readonly id?: string;
  readonly sessionId?: string;
  readonly host?: string;
  readonly cwd?: string;
  readonly title?: string;
  readonly parentSessionId?: string;
  readonly parentSession?: string;
  readonly origin?: string;
  readonly delegationDepth?: number;
  readonly inheritedEventCount?: number;
  readonly agentPreset?: string;
  readonly createdAt?: string;
  readonly header?: {
    readonly cwd?: string;
    readonly title?: string;
    readonly parentSession?: string;
    readonly parentSessionId?: string;
    readonly origin?: string;
    readonly delegationDepth?: number;
    readonly inheritedEventCount?: number;
    readonly agentPreset?: string;
    readonly createdAt?: string;
  };
}

export interface DshSessionEventLike {
  readonly seq?: number;
  readonly type?: string;
  readonly timestamp?: unknown;
  readonly createdAt?: unknown;
  readonly occurredAt?: unknown;
  readonly turn?: number | null;
  readonly step?: number | null;
  readonly id?: string | null;
  readonly msgId?: string | null;
  readonly surfaceOp?: DshEventLike["surfaceOp"];
  readonly data?: Record<string, unknown>;
}

export interface SessionRuntimeLoggerLike {
  warn?(...args: unknown[]): void;
}

interface MutableSessionMeta {
  readonly sessionId: string;
  cwd: string | null;
  title: string | null;
  parentSession: string | null;
  delegationDepth: number;
  inheritedEventCount: number;
  agentPreset: string | null;
  origin: string;
  createdAt: string | null;
}

interface PendingTimelinePatch {
  readonly treeId: string;
  readonly treeTitle: string;
  readonly tasks: readonly TimelineTaskInput[];
  readonly updatedAt?: string;
}

interface PendingSessionPatch {
  readonly hostSessionId: string;
  host?: string;
  cwd?: string;
  title?: string;
  parentHostSessionId?: string | null;
  status?: "opening" | "active" | "idle" | "closed" | "lost";
  closeReason?: string;
  /** O-05: every tree seen inside the 150ms micro-batch is kept (never one slot per session). */
  timelines?: Map<string, PendingTimelinePatch>;
  /** O-05: DSH `plugin:timeline/remove` payloads are queued and applied as real deletions. */
  removedTreeIds?: Set<string>;
}

export interface SessionBusHostLike {
  on?(event: string, listener: (...args: unknown[]) => unknown): () => void;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function readNonNegInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.trunc(value);
  }
  return undefined;
}

function detectSubagentSession(session: unknown): boolean {
  return detectSubagentFromHostRecord(session).isSubagent;
}

function parseTimelinePayload(data: Record<string, unknown>): PendingTimelinePatch | undefined {
  const tree = (data.tree && typeof data.tree === "object" ? data.tree : data) as Record<string, unknown>;
  const treeId = typeof tree.id === "string" ? tree.id : typeof data.treeId === "string" ? data.treeId : null;
  const rawTasks = Array.isArray(tree.tasks) ? tree.tasks : Array.isArray(data.tasks) ? data.tasks : null;
  if (!treeId || !rawTasks) return undefined;

  const tasks: TimelineTaskInput[] = [];
  for (const item of rawTasks) {
    if (!item || typeof item !== "object") continue;
    const t = item as Record<string, unknown>;
    if (typeof t.id !== "string" || typeof t.title !== "string") continue;
    const rawStatus = typeof t.status === "string" ? t.status : "pending";
    const status: TimelineTaskStatus = VALID_TIMELINE_STATUSES.has(rawStatus as TimelineTaskStatus)
      ? (rawStatus as TimelineTaskStatus)
      : "pending";
    let doneRaw: readonly [number, number] | undefined;
    if (Array.isArray(t.done) && t.done.length === 2) {
      const d0 = Number(t.done[0]);
      const d1 = Number(t.done[1]);
      if (Number.isFinite(d0) && Number.isFinite(d1)) {
        doneRaw = [Math.max(0, d0), Math.max(1, d1)] as const;
      }
    }
    const timeShare =
      typeof t.timeShare === "number" && Number.isFinite(t.timeShare) && t.timeShare > 0
        ? t.timeShare
        : 1;
    tasks.push({
      id: t.id,
      parent: typeof t.parent === "string" ? t.parent : null,
      title: t.title,
      status,
      done: doneRaw,
      timeShare,
    });
  }
  return {
    treeId,
    treeTitle: typeof tree.title === "string" ? tree.title : "",
    tasks,
    updatedAt: tree.updatedAt !== undefined ? String(tree.updatedAt) : undefined,
  };
}

export class SessionRuntime {
  private readonly engine: EngineForRuntime;
  private readonly outbox: EffectsOutbox;
  private readonly batchDelayMs: number;
  private readonly onCorpusLiveEvent?: (sessionMeta: DshSessionMetaLike, event: DshEventLike) => void;
  private readonly isAnalystSessionFn?: (hostSid: string, parentHostSid?: string | null) => boolean;
  private readonly logger?: SessionRuntimeLoggerLike;
  private readonly pending = new Map<string, PendingSessionPatch>();
  private readonly sessionMetaCache = new Map<string, MutableSessionMeta>();
  private readonly analystMemoryBlacklist = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly disposers: Array<() => void> = [];
  private disposed = false;

  /** Telemetry counters for verification & diagnostics. */
  public ignoredEvents = 0;
  public flushedBatches = 0;

  constructor(deps: {
    readonly engine: EngineForRuntime;
    readonly outbox: EffectsOutbox;
    readonly batchDelayMs?: number;
    readonly onCorpusLiveEvent?: (sessionMeta: DshSessionMetaLike, event: DshEventLike) => void;
    readonly isAnalystSession?: (hostSid: string, parentHostSid?: string | null) => boolean;
    readonly logger?: SessionRuntimeLoggerLike;
  }) {
    this.engine = deps.engine;
    this.outbox = deps.outbox;
    this.batchDelayMs = deps.batchDelayMs ?? 150;
    this.onCorpusLiveEvent = deps.onCorpusLiveEvent;
    this.isAnalystSessionFn = deps.isAnalystSession;
    this.logger = deps.logger;
  }

  /** Immediately stamps a session ID in the in-memory anti-recursion blacklist (zero DB lag). */
  markAnalystSessionInMemory(sessionIdOrUid: string): void {
    const clean = typeof sessionIdOrUid === "string" ? sessionIdOrUid.trim() : "";
    if (clean) {
      this.analystMemoryBlacklist.add(clean);
    }
  }

  private upsertCachedSessionMeta(hostSessionId: string, session: unknown): MutableSessionMeta {
    const raw = (session && typeof session === "object" ? session : {}) as DshSessionLike & {
      readonly session?: DshSessionLike;
    };
    const s = raw.session && typeof raw.session === "object" ? raw.session : raw;
    const existing = this.sessionMetaCache.get(hostSessionId);
    const cwd =
      readNonEmptyString(s.header?.cwd)
      ?? readNonEmptyString(s.cwd)
      ?? readNonEmptyString(raw.header?.cwd)
      ?? readNonEmptyString(raw.cwd);
    const rawTitle =
      readNonEmptyString(s.header?.title)
      ?? readNonEmptyString(s.title)
      ?? readNonEmptyString(raw.header?.title)
      ?? readNonEmptyString(raw.title);
    const title = rawTitle ? redactMetaString(rawTitle, 0) : rawTitle;
    const parentSession =
      readNonEmptyString(s.header?.parentSession)
      ?? readNonEmptyString(s.header?.parentSessionId)
      ?? readNonEmptyString(s.parentSession)
      ?? readNonEmptyString(s.parentSessionId)
      ?? readNonEmptyString(raw.header?.parentSession)
      ?? readNonEmptyString(raw.header?.parentSessionId)
      ?? readNonEmptyString(raw.parentSession)
      ?? readNonEmptyString(raw.parentSessionId);
    const rawOrigin =
      readNonEmptyString(s.header?.origin)
      ?? readNonEmptyString(s.origin)
      ?? readNonEmptyString(raw.header?.origin)
      ?? readNonEmptyString(raw.origin);
    const inheritedEventCount =
      readNonNegInt(s.header?.inheritedEventCount)
      ?? readNonNegInt(s.inheritedEventCount)
      ?? readNonNegInt(raw.header?.inheritedEventCount)
      ?? readNonNegInt(raw.inheritedEventCount);
    const rawDepth =
      readNonNegInt(s.header?.delegationDepth)
      ?? readNonNegInt(s.delegationDepth)
      ?? readNonNegInt(raw.header?.delegationDepth)
      ?? readNonNegInt(raw.delegationDepth);
    const agentPreset =
      readNonEmptyString(s.header?.agentPreset)
      ?? readNonEmptyString(s.agentPreset)
      ?? readNonEmptyString(raw.header?.agentPreset)
      ?? readNonEmptyString(raw.agentPreset);
    const createdAt =
      readNonEmptyString(s.header?.createdAt)
      ?? readNonEmptyString(s.createdAt)
      ?? readNonEmptyString(raw.header?.createdAt)
      ?? readNonEmptyString(raw.createdAt);

    if (existing) {
      if (cwd !== undefined) existing.cwd = cwd;
      if (title !== undefined) existing.title = title;
      if (parentSession !== undefined) existing.parentSession = parentSession;
      if (rawOrigin !== undefined) existing.origin = rawOrigin;
      if (inheritedEventCount !== undefined) existing.inheritedEventCount = inheritedEventCount;
      if (rawDepth !== undefined) existing.delegationDepth = rawDepth;
      if (rawOrigin === undefined && rawDepth === undefined) {
        const detected = detectSubagentFromHostRecord(session);
        if (detected.isSubagent) {
          existing.origin = detected.origin ?? "subagent";
          existing.delegationDepth = Math.max(existing.delegationDepth, 1);
        }
      }
      if (agentPreset !== undefined) existing.agentPreset = agentPreset;
      if (createdAt !== undefined) existing.createdAt = createdAt;
      if (existing.agentPreset === ANALYST_PRESET_ID) {
        this.analystMemoryBlacklist.add(hostSessionId);
      }
      return existing;
    }

    if (this.sessionMetaCache.size >= MAX_SESSION_META_CACHE) {
      const oldestKey = this.sessionMetaCache.keys().next().value;
      if (oldestKey !== undefined) this.sessionMetaCache.delete(oldestKey);
    }

    const resolvedParent = parentSession ?? null;
    // O-05: DSH 0.3.0 header docs — `parentSession` alone does NOT classify a session as a
    // subagent (ordinary forks and `rewind` children keep lineage only). Only an explicit
    // `origin: subagent|side` or `delegationDepth > 0` may downgrade a top-level root session.
    const detectedSubagent = detectSubagentFromHostRecord(session);
    const resolvedOrigin = rawOrigin
      ?? (detectedSubagent.isSubagent ? (detectedSubagent.origin ?? "subagent") : "main");
    const resolvedDepth = rawDepth ?? (detectedSubagent.isSubagent ? 1 : 0);
    const created: MutableSessionMeta = {
      sessionId: hostSessionId,
      cwd: cwd ?? null,
      title: title ?? null,
      parentSession: resolvedParent,
      delegationDepth: resolvedDepth,
      inheritedEventCount: inheritedEventCount ?? 0,
      agentPreset: agentPreset ?? null,
      origin: resolvedOrigin,
      createdAt: createdAt ?? null,
    };
    this.sessionMetaCache.set(hostSessionId, created);
    if (created.agentPreset === ANALYST_PRESET_ID) {
      this.analystMemoryBlacklist.add(hostSessionId);
    }
    return created;
  }

  private isAnalystOrDescendant(hostSessionId: string, meta: MutableSessionMeta): boolean {
    const visited = new Set<string>();
    let curId: string | null = hostSessionId;
    let curMeta: MutableSessionMeta | undefined = meta;
    let depth = 0;

    while (curId && depth < 16 && !visited.has(curId)) {
      visited.add(curId);
      const parentId = curMeta?.parentSession ?? null;
      if (
        curMeta?.agentPreset === ANALYST_PRESET_ID
        || this.analystMemoryBlacklist.has(curId)
        || this.isAnalystSessionFn?.(curId, parentId) === true
        || this.engine.isAnalystSessionId(curId)
      ) {
        this.analystMemoryBlacklist.add(hostSessionId);
        return true;
      }
      if (!parentId) break;
      curId = parentId;
      curMeta = this.sessionMetaCache.get(parentId);
      depth += 1;
    }
    return false;
  }

  attach(ctx: SessionBusHostLike): () => void {
    if (typeof ctx.on !== "function") return () => {};

    this.disposers.push(
      ctx.on("session/created", (session: unknown) => {
        this.onSessionCreated(session);
      }),
    );
    this.disposers.push(
      ctx.on("session/event", (session: unknown, event: unknown) => {
        this.onSessionEvent(session, event);
      }),
    );
    this.disposers.push(
      ctx.on("session/disposed", (session: unknown) => {
        this.onSessionDisposed(session);
      }),
    );
    this.disposers.push(
      ctx.on("session/flush", () => {
        this.flushNow();
      }),
    );
    this.disposers.push(
      ctx.on("agent/status", (payload: unknown, maybeStatus?: unknown) => {
        this.onAgentStatus(payload, maybeStatus);
      }),
    );

    return () => this.dispose();
  }

  onSessionCreated(session: unknown): void {
    if (this.disposed) return;
    const id = extractHostSessionId(session);
    if (!id) return;
    const raw = (session && typeof session === "object" ? session : {}) as DshSessionLike & {
      readonly session?: DshSessionLike;
    };
    const s = raw.session && typeof raw.session === "object" ? raw.session : raw;
    const explicitHost = readNonEmptyString(s.host) ?? readNonEmptyString(raw.host);
    const host = detectSubagentSession(session) ? "subagent" : (explicitHost ?? "dsh");
    const meta = this.upsertCachedSessionMeta(id, session);
    this.enqueue({
      hostSessionId: id,
      host,
      cwd: meta.cwd ?? undefined,
      title: meta.title ?? undefined,
      ...(meta.parentSession ? { parentHostSessionId: meta.parentSession } : {}),
      status: "active",
    });
  }

  onAgentStatus(payload: unknown, maybeStatus?: unknown): void {
    if (this.disposed) return;
    let hostSessionId: string | null = null;
    let rawStatus: unknown = maybeStatus;
    if (payload && typeof payload === "object") {
      const rec = payload as Record<string, unknown>;
      hostSessionId =
        extractHostSessionId(rec.agent)
        ?? extractHostSessionId(rec.session)
        ?? extractHostSessionId(rec.sessionId)
        ?? extractHostSessionId(payload);
      if (rawStatus === undefined) rawStatus = rec.status;
    } else if (typeof payload === "string") {
      hostSessionId = payload;
    }
    if (!hostSessionId) return;
    const statusStr = typeof rawStatus === "string" ? rawStatus.trim().toLowerCase() : "";
    if (statusStr !== "running" && statusStr !== "idle") return;
    this.enqueue({
      hostSessionId,
      status: statusStr === "running" ? "active" : "idle",
    });
  }

  onSessionEvent(session: unknown, event: unknown): void {
    if (this.disposed) return;
    if (!event || typeof event !== "object") {
      this.ignoredEvents += 1;
      return;
    }
    const ev = event as DshSessionEventLike;
    const type = typeof ev.type === "string" ? ev.type : "";
    const inStructural = SESSION_EVENT_WHITELIST.has(type);
    const inCorpusLive = CORPUS_LIVE_EVENT_TYPES.has(type);

    // O(1) whitelist check — immediately drop noisy stream/delta events (e.g. agent/assistant-stream)
    if (!inStructural && !inCorpusLive) {
      this.ignoredEvents += 1;
      return;
    }

    const id = extractHostSessionId(session);
    if (!id) return;
    const data = (ev.data && typeof ev.data === "object" ? ev.data : {}) as Record<string, unknown>;
    const meta = this.upsertCachedSessionMeta(id, session);

    if (type === "session/title" && typeof data.title === "string" && data.title.trim().length > 0) {
      meta.title = redactMetaString(data.title.trim(), 0);
    } else if (type === "workspace-root/change" || type === "session/cwd") {
      const nextCwd =
        readNonEmptyString(data.cwd)
        ?? readNonEmptyString(data.root)
        ?? readNonEmptyString(data.path);
      if (nextCwd) meta.cwd = nextCwd;
    } else if (type === "agent-preset/selected") {
      const preset =
        readNonEmptyString(data.presetId)
        ?? readNonEmptyString(data.agentPreset)
        ?? readNonEmptyString(data.preset)
        ?? readNonEmptyString(data.id);
      if (preset) {
        meta.agentPreset = preset;
        if (preset === ANALYST_PRESET_ID) {
          this.analystMemoryBlacklist.add(id);
        }
      }
    }

    // Real-time Corpus v3 live capture (strictly gated by anti-recursion blacklist BEFORE forwarding)
    if (
      this.onCorpusLiveEvent
      && (inCorpusLive || type === "session/title" || type === "workspace-root/change" || type === "session/cwd")
    ) {
      if (!this.isAnalystOrDescendant(id, meta)) {
        const snapshot: DshSessionMetaLike = {
          sessionId: meta.sessionId,
          cwd: meta.cwd,
          title: meta.title,
          parentSession: meta.parentSession,
          delegationDepth: meta.delegationDepth,
          inheritedEventCount: meta.inheritedEventCount,
          agentPreset: meta.agentPreset,
          origin: meta.origin,
          createdAt: meta.createdAt,
        };
        try {
          this.onCorpusLiveEvent(snapshot, ev);
        } catch (err) {
          this.logger?.warn?.(
            `[dsh-superfish] SessionRuntime onCorpusLiveEvent failed (${id}/${type}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    if (!inStructural) return;

    const patch: PendingSessionPatch = { hostSessionId: id };
    if (detectSubagentSession(session)) {
      patch.host = "subagent";
    }

    if (type === "session/title" && typeof data.title === "string") {
      patch.title = redactMetaString(data.title, 0);
    } else if (type === "workspace-root/change" || type === "session/cwd") {
      const nextCwd =
        readNonEmptyString(data.cwd)
        ?? readNonEmptyString(data.root)
        ?? readNonEmptyString(data.path);
      if (nextCwd) patch.cwd = nextCwd;
    } else if (type === "turn/start") {
      patch.status = "active";
    } else if (type === "turn/end") {
      patch.status = "idle";
    } else if (type === "plugin:timeline/remove") {
      // Real DSH record: `{ version: 1, sessionId, treeId }`. Queue it so a removed tree stops
      // appearing in project progress (previous code returned and left a ghost tree behind).
      const nestedTree = data.tree && typeof data.tree === "object" ? (data.tree as Record<string, unknown>) : null;
      const treeId =
        readNonEmptyString(data.treeId)
        ?? readNonEmptyString(nestedTree?.id)
        ?? readNonEmptyString(data.id);
      if (treeId) patch.removedTreeIds = new Set([treeId]);
    } else if (type.startsWith("plugin:timeline/") || type.startsWith("timeline/")) {
      const timeline = parseTimelinePayload(data);
      if (timeline) patch.timelines = new Map([[timeline.treeId, timeline]]);
    }

    this.enqueue(patch);
  }

  onSessionDisposed(session: unknown): void {
    if (this.disposed) return;
    const id = extractHostSessionId(session);
    if (!id) return;
    this.enqueue({
      hostSessionId: id,
      ...(detectSubagentSession(session) ? { host: "subagent" } : {}),
      status: "closed",
      closeReason: "session_disposed",
    });
    // Flush immediately on dispose so closed state is persisted without waiting for timer
    this.flushNow();
  }

  private enqueue(patch: PendingSessionPatch): void {
    const existing = this.pending.get(patch.hostSessionId);
    if (existing) {
      if (patch.host !== undefined && (existing.host !== "subagent" || patch.host === "subagent")) {
        existing.host = patch.host;
      }
      if (patch.cwd !== undefined) existing.cwd = patch.cwd;
      if (patch.title !== undefined) existing.title = patch.title;
      if (patch.parentHostSessionId !== undefined) existing.parentHostSessionId = patch.parentHostSessionId;
      if (patch.status !== undefined) existing.status = patch.status;
      if (patch.closeReason !== undefined) existing.closeReason = patch.closeReason;
      if (patch.timelines !== undefined) {
        const timelines = existing.timelines ?? new Map<string, PendingTimelinePatch>();
        for (const [treeId, timeline] of patch.timelines) {
          timelines.set(treeId, timeline);
          existing.removedTreeIds?.delete(treeId);
        }
        existing.timelines = timelines;
      }
      if (patch.removedTreeIds !== undefined) {
        const removedTreeIds = existing.removedTreeIds ?? new Set<string>();
        for (const treeId of patch.removedTreeIds) {
          removedTreeIds.add(treeId);
          existing.timelines?.delete(treeId);
        }
        existing.removedTreeIds = removedTreeIds;
      }
    } else {
      this.pending.set(patch.hostSessionId, {
        ...patch,
        ...(patch.timelines ? { timelines: new Map(patch.timelines) } : {}),
        ...(patch.removedTreeIds ? { removedTreeIds: new Set(patch.removedTreeIds) } : {}),
      });
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flushNow();
      }, this.batchDelayMs);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  flushNow(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending.size === 0) return;

    const batch = [...this.pending.values()];
    this.pending.clear();
    this.flushedBatches += 1;

    const allEffects: Effect[] = [];
    for (const item of batch) {
      try {
        let resolvedParentUid: string | undefined;
        if (item.parentHostSessionId) {
          const parentRes = this.engine.getSessionByHostId("dsh", item.parentHostSessionId);
          if (parentRes.ok && parentRes.data) {
            resolvedParentUid = parentRes.data.sessionUid;
          }
        }
        let targetHost = item.host;
        if (!targetHost) {
          const existingSub = this.engine.getSessionByHostId("subagent", item.hostSessionId);
          targetHost = existingSub.ok && existingSub.data ? "subagent" : "dsh";
        }
        // v3.1 P1-1: host lifecycle events (turn/start, agent idle, session/created) for a session
        // that was locally retired must not resurrect its closed tombstone. `retireRoleSessionIfUnbound`
        // stops the host session asynchronously; stop-induced idle/dispose events can arrive before
        // or without a successful host archive, so strip revival statuses here until the session is
        // explicitly re-bound to an active membership or explicitly reactivated by a caller.
        // v3.1 P1-1a: `session/disposed` arrives as status=closed + closeReason=session_disposed.
        // Letting that overwrite a role-retirement close reason breaks the very tombstone predicate
        // (closed + isRoleRetirementCloseReason) used by host sync and cwd auto-match, so on an
        // unbound retired tombstone revival/lost statuses and non-retirement close reasons are dropped.
        let effectiveStatus = item.status;
        let effectiveCloseReason = item.closeReason;
        if (item.status !== undefined || item.closeReason !== undefined) {
          try {
            const priorRes = this.engine.getSessionByHostId(targetHost, item.hostSessionId);
            const prior = priorRes.ok ? priorRes.data : null;
            if (prior && prior.status === "closed" && isRoleRetirementCloseReason(prior.closeReason)) {
              const boundRes = this.engine.findMembershipsBySessionUid(prior.sessionUid);
              const activelyBound = boundRes.ok && boundRes.data.length > 0;
              if (!activelyBound) {
                // A `closed` status is already the tombstone state (keep it so the presence
                // "ended" update below still runs); any revival-style / lost status is dropped.
                if (item.status !== undefined && item.status !== "closed") effectiveStatus = undefined;
                if (item.closeReason !== undefined && !isRoleRetirementCloseReason(item.closeReason)) {
                  effectiveCloseReason = undefined;
                }
              }
            }
          } catch {
            /* lookup is best effort; fall through to the normal persistence path */
          }
        }
        const sessRes = this.engine.upsertSession({
          host: targetHost,
          sessionId: item.hostSessionId,
          cwd: item.cwd,
          title: item.title,
          ...(resolvedParentUid ? { parentSessionUid: resolvedParentUid } : {}),
          status: effectiveStatus,
          closeReason: effectiveCloseReason,
        });
        if (sessRes.ok) {
          allEffects.push(...sessRes.effects);
          if (effectiveStatus === "closed") {
            this.engine.upsertPresence({
              sessionUid: sessRes.data.sessionUid,
              status: "ended",
            });
          }
        }
        if (item.removedTreeIds && item.removedTreeIds.size > 0) {
          for (const treeId of item.removedTreeIds) {
            const rmRes = this.engine.removeTimelineTree({
              dshSessionId: item.hostSessionId,
              dshTreeId: treeId,
            });
            if (rmRes.ok) allEffects.push(...rmRes.effects);
          }
        }
        if (item.timelines && item.timelines.size > 0) {
          for (const timeline of item.timelines.values()) {
            const tlRes = this.engine.syncTimelineTree({
              dshSessionId: item.hostSessionId,
              dshTreeId: timeline.treeId,
              treeTitle: timeline.treeTitle,
              treeUpdatedAt: timeline.updatedAt,
              tasks: timeline.tasks,
            });
            if (tlRes.ok) allEffects.push(...tlRes.effects);
          }
        }
      } catch (err) {
        // Isolate per-session errors so one bad patch never aborts the rest of the batch,
        // while keeping failures visible in host logs instead of silently swallowing.
        this.logger?.warn?.(
          `[dsh-superfish] SessionRuntime.flushNow failed for session ${item.hostSessionId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (allEffects.length > 0) {
      const deduped: Effect[] = [];
      const seenPanels = new Set<string>();
      for (const eff of allEffects) {
        if (eff.kind === "refresh_panel") {
          if (seenPanels.has(eff.scope)) continue;
          seenPanels.add(eff.scope);
        }
        deduped.push(eff);
      }
      void this.outbox.flush(deduped).catch(() => {});
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      this.flushNow();
    } catch {
      // Ensure all host listeners are still unsubscribed even if flushNow throws
    } finally {
      for (const d of this.disposers) {
        try { d(); } catch { /* ignore */ }
      }
      this.disposers.length = 0;
    }
  }
}
