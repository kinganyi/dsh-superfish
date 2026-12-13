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
import type { TimelineTaskInput, TimelineTaskStatus } from "../domain/timeline.ts";
import type { Effect } from "../domain/types.ts";
import type { EffectsOutbox } from "./effects-outbox.ts";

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
  readonly origin?: string;
  readonly delegationDepth?: number;
  readonly cwd?: string;
  readonly title?: string;
  readonly parentSessionId?: string;
  readonly parentSession?: string;
  readonly header?: {
    readonly origin?: string;
    readonly delegationDepth?: number;
    readonly cwd?: string;
    readonly title?: string;
    readonly parentSession?: string;
    readonly parentSessionId?: string;
  };
}

export interface DshSessionEventLike {
  readonly type?: string;
  readonly data?: Record<string, unknown>;
}

interface PendingSessionPatch {
  readonly hostSessionId: string;
  host?: string;
  cwd?: string;
  title?: string;
  parentHostSessionId?: string | null;
  status?: "opening" | "active" | "idle" | "closed" | "lost";
  closeReason?: string;
  timeline?: {
    readonly treeId: string;
    readonly treeTitle: string;
    readonly tasks: readonly TimelineTaskInput[];
    readonly updatedAt?: string;
  };
}

export interface SessionBusHostLike {
  on?(event: string, listener: (...args: unknown[]) => unknown): () => void;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function extractSessionId(session: unknown): string | null {
  if (typeof session === "string" && session.length > 0) return session;
  if (!session || typeof session !== "object") return null;
  const s = session as DshSessionLike & { readonly session?: DshSessionLike | string };
  if (typeof s.id === "string" && s.id.length > 0) return s.id;
  if (typeof s.sessionId === "string" && s.sessionId.length > 0) return s.sessionId;
  if (s.session) return extractSessionId(s.session);
  return null;
}

function detectSubagentSession(session: unknown): boolean {
  if (!session || typeof session !== "object") return false;
  const raw = session as DshSessionLike & { readonly session?: DshSessionLike };
  const inner = raw.session && typeof raw.session === "object" ? raw.session : null;
  const originCandidates = [
    raw.header?.origin,
    raw.origin,
    inner?.header?.origin,
    inner?.origin,
  ];
  for (const cand of originCandidates) {
    const norm = readNonEmptyString(cand)?.toLowerCase();
    if (norm === "subagent" || norm === "side") return true;
  }
  const depthCandidates = [
    raw.header?.delegationDepth,
    raw.delegationDepth,
    inner?.header?.delegationDepth,
    inner?.delegationDepth,
  ];
  for (const depth of depthCandidates) {
    if (typeof depth === "number" && Number.isFinite(depth) && depth > 0) return true;
  }
  return false;
}

function parseTimelinePayload(data: Record<string, unknown>): PendingSessionPatch["timeline"] | undefined {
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
  private readonly pending = new Map<string, PendingSessionPatch>();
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
  }) {
    this.engine = deps.engine;
    this.outbox = deps.outbox;
    this.batchDelayMs = deps.batchDelayMs ?? 150;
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
    const id = extractSessionId(session);
    if (!id) return;
    const raw = (session && typeof session === "object" ? session : {}) as DshSessionLike & {
      readonly session?: DshSessionLike;
    };
    const s = raw.session && typeof raw.session === "object" ? raw.session : raw;
    const cwd =
      readNonEmptyString(s.header?.cwd)
      ?? readNonEmptyString(s.cwd)
      ?? readNonEmptyString(raw.header?.cwd)
      ?? readNonEmptyString(raw.cwd);
    const title =
      readNonEmptyString(s.header?.title)
      ?? readNonEmptyString(s.title)
      ?? readNonEmptyString(raw.header?.title)
      ?? readNonEmptyString(raw.title);
    const parentHostSessionId =
      readNonEmptyString(s.header?.parentSession)
      ?? readNonEmptyString(s.header?.parentSessionId)
      ?? readNonEmptyString(s.parentSession)
      ?? readNonEmptyString(s.parentSessionId)
      ?? readNonEmptyString(raw.header?.parentSession)
      ?? readNonEmptyString(raw.header?.parentSessionId)
      ?? readNonEmptyString(raw.parentSession)
      ?? readNonEmptyString(raw.parentSessionId);
    const explicitHost = readNonEmptyString(s.host) ?? readNonEmptyString(raw.host);
    const host = detectSubagentSession(session) ? "subagent" : (explicitHost ?? "dsh");
    this.enqueue({
      hostSessionId: id,
      host,
      cwd,
      title,
      ...(parentHostSessionId ? { parentHostSessionId } : {}),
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
        extractSessionId(rec.agent)
        ?? extractSessionId(rec.session)
        ?? extractSessionId(rec.sessionId)
        ?? extractSessionId(payload);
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
    // O(1) whitelist check — immediately drop noisy stream/delta events
    if (!SESSION_EVENT_WHITELIST.has(type)) {
      this.ignoredEvents += 1;
      return;
    }

    const id = extractSessionId(session);
    if (!id) return;
    const data = (ev.data && typeof ev.data === "object" ? ev.data : {}) as Record<string, unknown>;
    const patch: PendingSessionPatch = { hostSessionId: id };
    if (detectSubagentSession(session)) {
      patch.host = "subagent";
    }

    if (type === "session/title" && typeof data.title === "string") {
      patch.title = data.title;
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
      // Tree removal notification; no task sync payload required
      return;
    } else if (type.startsWith("plugin:timeline/") || type.startsWith("timeline/")) {
      patch.timeline = parseTimelinePayload(data);
    }

    this.enqueue(patch);
  }

  onSessionDisposed(session: unknown): void {
    if (this.disposed) return;
    const id = extractSessionId(session);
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
      if (patch.timeline !== undefined) existing.timeline = patch.timeline;
    } else {
      this.pending.set(patch.hostSessionId, { ...patch });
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
        const sessRes = this.engine.upsertSession({
          host: targetHost,
          sessionId: item.hostSessionId,
          cwd: item.cwd,
          title: item.title,
          ...(resolvedParentUid ? { parentSessionUid: resolvedParentUid } : {}),
          status: item.status,
          closeReason: item.closeReason,
        });
        if (sessRes.ok) {
          allEffects.push(...sessRes.effects);
          if (item.status === "closed") {
            this.engine.upsertPresence({
              sessionUid: sessRes.data.sessionUid,
              status: "ended",
            });
          }
        }
        if (item.timeline) {
          const tlRes = this.engine.syncTimelineTree({
            dshSessionId: item.hostSessionId,
            dshTreeId: item.timeline.treeId,
            treeTitle: item.timeline.treeTitle,
            treeUpdatedAt: item.timeline.updatedAt,
            tasks: item.timeline.tasks,
          });
          if (tlRes.ok) allEffects.push(...tlRes.effects);
        }
      } catch {
        // Isolate per-session errors so one bad patch never aborts the rest of the batch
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
