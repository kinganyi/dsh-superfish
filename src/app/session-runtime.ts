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
import type { TimelineTaskInput } from "../domain/timeline.ts";
import type { EffectsOutbox } from "./effects-outbox.ts";

/** O(1) whitelist of DSH session event types we care about (all token streams skipped). */
export const SESSION_EVENT_WHITELIST: ReadonlySet<string> = new Set([
  "session/title",
  "session/cwd",
  "session/status",
  "turn/start",
  "turn/end",
  "timeline/tree",
  "timeline/checkpoint",
  "timeline/tasks",
]);

export interface DshSessionLike {
  readonly id?: string;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly title?: string;
  readonly parentSessionId?: string;
}

export interface DshSessionEventLike {
  readonly type?: string;
  readonly data?: Record<string, unknown>;
}

interface PendingSessionPatch {
  readonly hostSessionId: string;
  cwd?: string;
  title?: string;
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

function extractSessionId(session: unknown): string | null {
  if (typeof session === "string" && session.length > 0) return session;
  if (!session || typeof session !== "object") return null;
  const s = session as DshSessionLike;
  if (typeof s.id === "string" && s.id.length > 0) return s.id;
  if (typeof s.sessionId === "string" && s.sessionId.length > 0) return s.sessionId;
  return null;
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
    const status = typeof t.status === "string" ? t.status : "pending";
    const doneRaw = Array.isArray(t.done) && t.done.length === 2
      ? ([Number(t.done[0]), Number(t.done[1])] as const)
      : undefined;
    tasks.push({
      id: t.id,
      parent: typeof t.parent === "string" ? t.parent : null,
      title: t.title,
      status: status as TimelineTaskInput["status"],
      done: doneRaw,
      timeShare: typeof t.timeShare === "number" ? t.timeShare : 1,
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

    return () => this.dispose();
  }

  onSessionCreated(session: unknown): void {
    if (this.disposed) return;
    const id = extractSessionId(session);
    if (!id) return;
    const s = (session && typeof session === "object" ? session : {}) as DshSessionLike;
    this.enqueue({
      hostSessionId: id,
      cwd: typeof s.cwd === "string" ? s.cwd : undefined,
      title: typeof s.title === "string" ? s.title : undefined,
      status: "active",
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

    if (type === "session/title" && typeof data.title === "string") {
      patch.title = data.title;
    } else if (type === "session/cwd" && typeof data.cwd === "string") {
      patch.cwd = data.cwd;
    } else if (type === "turn/start") {
      patch.status = "active";
    } else if (type === "turn/end") {
      patch.status = "idle";
    } else if (type.startsWith("timeline/")) {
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
      status: "closed",
      closeReason: "session_disposed",
    });
    // Flush immediately on dispose so closed state is persisted without waiting for timer
    this.flushNow();
  }

  private enqueue(patch: PendingSessionPatch): void {
    const existing = this.pending.get(patch.hostSessionId);
    if (existing) {
      if (patch.cwd !== undefined) existing.cwd = patch.cwd;
      if (patch.title !== undefined) existing.title = patch.title;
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

    const allEffects = [];
    for (const item of batch) {
      const sessRes = this.engine.upsertSession({
        host: "dsh",
        sessionId: item.hostSessionId,
        cwd: item.cwd,
        title: item.title,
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
    }
    if (allEffects.length > 0) {
      void this.outbox.flush(allEffects);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.flushNow();
    for (const d of this.disposers) {
      try { d(); } catch { /* ignore */ }
    }
    this.disposers.length = 0;
  }
}
