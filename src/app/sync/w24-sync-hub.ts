/**
 * W24 W2-A — single-channel incremental sync hub (in-process ring buffer).
 *
 * Writers call `publish(topic, resourceKey?)` after a successful write. Readers call
 * `waitForEvents(cursor, waitMs, signal)` through `GET /superfish/api/sync/events`
 * (see `src/host/routes/w24-sync-routes.ts`) and get back only events with `seq > cursor`.
 *
 * The ring buffer keeps the latest 2,000 notifications. When a cursor is older than the
 * oldest retained sequence, `readSince` returns `reset: true` so the client can perform a
 * full cache invalidation instead of silently losing events.
 */

export interface SyncEvent {
  readonly seq: number;
  readonly topic: string;
  readonly resourceKey?: string;
  readonly at: string;
}

export interface SyncReadResult {
  readonly cursor: number;
  readonly events: SyncEvent[];
  readonly reset?: boolean;
}

export interface W24SyncHubOptions {
  /** Ring buffer capacity (default 2000). */
  readonly capacity?: number;
  /** Default max events returned by one read (default 500). */
  readonly maxReadLimit?: number;
  /** Clock override for deterministic tests. */
  readonly now?: () => number;
}

export const W24_SYNC_DEFAULT_CAPACITY = 2000;
export const W24_SYNC_DEFAULT_READ_LIMIT = 500;
export const W24_SYNC_MAX_WAIT_MS = 30000;
export const W24_SYNC_TOPIC_MAX_LENGTH = 80;

interface SyncWaiter {
  readonly cursor: number;
  readonly finish: (result: SyncReadResult) => void;
}

function normalizeCursor(cursor: number): number {
  return Number.isFinite(cursor) && cursor > 0 ? Math.trunc(cursor) : 0;
}

export class W24SyncHub {
  readonly #capacity: number;
  readonly #maxReadLimit: number;
  readonly #now: () => number;
  #events: SyncEvent[] = [];
  #nextSeq = 1;
  #lastSeq = 0;
  readonly #waiters = new Set<SyncWaiter>();

  constructor(options: W24SyncHubOptions = {}) {
    const capacity = Math.floor(Number(options.capacity ?? W24_SYNC_DEFAULT_CAPACITY));
    this.#capacity = Number.isFinite(capacity) && capacity > 0 ? capacity : W24_SYNC_DEFAULT_CAPACITY;
    const readLimit = Math.floor(Number(options.maxReadLimit ?? W24_SYNC_DEFAULT_READ_LIMIT));
    this.#maxReadLimit = Number.isFinite(readLimit) && readLimit > 0 ? readLimit : W24_SYNC_DEFAULT_READ_LIMIT;
    this.#now = options.now ?? (() => Date.now());
  }

  get capacity(): number {
    return this.#capacity;
  }

  get size(): number {
    return this.#events.length;
  }

  get lastSeq(): number {
    return this.#lastSeq;
  }

  get waiterCount(): number {
    return this.#waiters.size;
  }

  /**
   * Append one change notification and wake every pending waiter synchronously.
   * `seq` is strictly increasing and never reused (even after ring-buffer eviction).
   */
  publish(topic: string, resourceKey?: string): SyncEvent {
    if (typeof topic !== "string") throw new TypeError("topic must be a string");
    const cleanTopic = topic.trim();
    if (cleanTopic.length === 0) throw new RangeError("topic must not be empty");
    if (cleanTopic.length > W24_SYNC_TOPIC_MAX_LENGTH) {
      throw new RangeError("topic must be at most 80 characters");
    }

    const seq = this.#nextSeq;
    this.#nextSeq += 1;
    this.#lastSeq = seq;
    const at = new Date(this.#now()).toISOString();
    const event: SyncEvent =
      resourceKey === undefined
        ? { seq, topic: cleanTopic, at }
        : { seq, topic: cleanTopic, resourceKey: String(resourceKey), at };

    this.#events.push(event);
    if (this.#events.length > this.#capacity) {
      this.#events.splice(0, this.#events.length - this.#capacity);
    }

    this.#wakeWaiters();
    return event;
  }

  /**
   * Return events with `seq > cursor` (at most `limit`, default 500).
   * If `cursor` is older than the oldest retained sequence (ring overflow gap), the
   * result carries `reset: true` and the latest window so callers can invalidate all.
   */
  readSince(cursor: number, limit?: number): SyncReadResult {
    const at = normalizeCursor(cursor);
    const rawLimit = limit === undefined ? this.#maxReadLimit : Math.floor(Number(limit));
    const cap = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, this.#capacity) : this.#maxReadLimit;
    const events = this.#events;
    const oldest = events.length > 0 ? events[0].seq : 0;

    if (events.length > 0 && at < oldest - 1) {
      const window = events.slice(Math.max(0, events.length - cap));
      return { cursor: this.#lastSeq, events: window, reset: true };
    }

    const matched: SyncEvent[] = [];
    for (const event of events) {
      if (event.seq > at) {
        matched.push(event);
        if (matched.length >= cap) break;
      }
    }
    if (matched.length === 0) return { cursor: this.#lastSeq, events: [] };
    return { cursor: matched[matched.length - 1].seq, events: matched };
  }

  /**
   * Long-poll: return immediately when events exist, otherwise hang up to
   * `min(max(waitMs, 0), 30000)` ms and resolve as soon as a publish wakes us.
   * Abort clears the timer and the waiter entry immediately and resolves the
   * current (possibly empty) snapshot.
   */
  waitForEvents(cursor: number, waitMs: number, signal?: AbortSignal): Promise<SyncReadResult> {
    const at = normalizeCursor(cursor);
    const initial = this.readSince(at);
    if (initial.events.length > 0 || initial.reset === true) return Promise.resolve(initial);

    const requested = Number(waitMs);
    const bounded = Number.isFinite(requested) ? Math.min(Math.max(requested, 0), W24_SYNC_MAX_WAIT_MS) : 0;
    if (bounded <= 0 || signal?.aborted) return Promise.resolve(initial);

    return new Promise<SyncReadResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter: SyncWaiter = {
        cursor: at,
        finish: (result: SyncReadResult): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          this.#waiters.delete(waiter);
          signal?.removeEventListener("abort", onAbort);
          resolve(result);
        },
      };
      const onAbort = (): void => {
        waiter.finish(this.readSince(at));
      };
      this.#waiters.add(waiter);
      timer = setTimeout(() => {
        waiter.finish(this.readSince(at));
      }, bounded);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  #wakeWaiters(): void {
    for (const waiter of [...this.#waiters]) {
      const result = this.readSince(waiter.cursor);
      if (result.events.length > 0 || result.reset === true) waiter.finish(result);
    }
  }
}

export function createW24SyncHub(options: W24SyncHubOptions = {}): W24SyncHub {
  return new W24SyncHub(options);
}

let sharedHub: W24SyncHub | null = null;

/** Process-wide singleton used by the /sync/events route and write-side publish calls. */
export function getW24SyncHub(): W24SyncHub {
  if (sharedHub === null) sharedHub = createW24SyncHub();
  return sharedHub;
}

/** Test-only: drop the module singleton so each suite can start from a fresh hub. */
export function resetW24SyncHubForTests(): void {
  sharedHub = null;
}

/** Canonical topic names (planning `03` §6.3 list plus the widened domains). */
export const W24_SYNC_TOPICS = Object.freeze([
  "inbox.changed",
  "delivery.changed",
  "ticket.changed",
  "policy.changed",
  "onboarding.changed",
  "turn.changed",
  "steering.changed",
  "truth.changed",
  "knowledge.changed",
  "project.changed",
  "session.changed",
  "library.changed",
  "bot.changed",
  "settings.changed",
  "evolution.changed",
  "orchestration.changed",
] as const);

function normalizedWritePath(path: string): string {
  let p = String(path ?? "").trim();
  if (!p) return "";
  p = p.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "");
  const cut = p.search(/[?#]/);
  if (cut >= 0) p = p.slice(0, cut);
  const apiAt = p.indexOf("/superfish/api");
  if (apiAt >= 0) p = p.slice(apiAt + "/superfish/api".length);
  if (p === "/v3") p = "/";
  else if (p.startsWith("/v3/")) p = p.slice(3);
  if (p === "/n1") p = "/";
  else if (p.startsWith("/n1/")) p = p.slice(3);
  // W24 write mounts: /n1/w24/{truth,paths,library-patrol} → /{truth,...} and the
  // /v3/w24-* /v3/provisioning families keep their own compound first segment.
  if (p === "/w24") p = "/";
  else if (p.startsWith("/w24/")) p = p.slice(4);
  if (!p.startsWith("/")) p = `/${p}`;
  return p.toLowerCase().replace(/\/+$/, "") || "/";
}

function hasSegment(p: string, names: readonly string[]): boolean {
  const first = p.split("/").filter(Boolean)[0] ?? "";
  return names.includes(first);
}

/**
 * Pure write-path → topic mapping for the panel-route write hooks.
 * Non-write methods return `null`; unknown write paths also return `null` (no signal).
 */
export function topicForWritePath(method: string, path: string): string | null {
  const m = String(method ?? "").trim().toUpperCase();
  if (!m || m === "GET" || m === "HEAD" || m === "OPTIONS") return null;

  const p = normalizedWritePath(path);
  if (!p || p === "/") return null;

  const firstSegment = p.split("/").filter(Boolean)[0] ?? "";
  // W24 W2-B/W2-C write namespaces + the sample-1 KR write surface (M2 blind-review O-6).
  if (firstSegment === "w24-capabilities") return "policy.changed";
  if (firstSegment === "w24-forward") return "steering.changed";
  if (firstSegment === "provisioning") return "project.changed";
  if (firstSegment.startsWith("kr-") || firstSegment === "asset-edit") return "delivery.changed";
  // Sidebar rail writes (/n1/rail/*): notes/todo/approval/material actions are high-frequency
  // web writes that must reach the other tabs (M2 blind-review supplement).
  if (firstSegment === "rail") {
    const railArea = p.split("/").filter(Boolean)[1] ?? "";
    if (railArea === "inbox") return "inbox.changed";
    if (railArea === "functions") return "bot.changed";
    if (railArea === "materials") return "library.changed";
    if (railArea === "reference-basket") return "delivery.changed";
    return "project.changed";
  }
  if (hasSegment(p, ["projects"])) {
    if (/(?:^|\/)(?:key-results|key-result-proposals|deliveries|delivery|outcomes|materials|artifacts)(?:\/|$)/.test(p)) {
      return "delivery.changed";
    }
    return "project.changed";
  }
  if (hasSegment(p, ["artifacts", "artifact-versions", "annotations", "materials", "deliveries", "outcomes"])) {
    return "delivery.changed";
  }
  if (hasSegment(p, ["inbox", "attention"])) return "inbox.changed";
  if (hasSegment(p, ["tickets", "ticket", "questions"])) return "ticket.changed";
  if (hasSegment(p, ["steering", "rooms", "room-messages", "forward", "handoff", "handoff-receipts"])) {
    return "steering.changed";
  }
  if (hasSegment(p, ["policies", "capabilities", "approvals", "capability-catalog"])) return "policy.changed";
  if (hasSegment(p, ["truth", "provenance"])) return "truth.changed";
  if (hasSegment(p, ["vault", "knowledge", "memories", "memory", "graph", "library-study"])) {
    return "knowledge.changed";
  }
  if (hasSegment(p, ["evolution", "analysis"])) return "evolution.changed";
  if (hasSegment(p, ["onboarding", "kb-ingest", "ingest-batch"])) return "onboarding.changed";
  if (hasSegment(p, ["library", "library-patrol"])) return "library.changed";
  if (hasSegment(p, ["sessions"])) return "session.changed";
  if (hasSegment(p, ["bots", "functions", "avatars", "bot-provisioning"])) return "bot.changed";
  if (hasSegment(p, ["settings", "executors", "storage", "backups", "runtime-options", "runtime-detect", "stations"])) {
    return "settings.changed";
  }
  if (hasSegment(p, ["one-self", "companion", "self-continuity", "self-suggestion", "summary-candidate", "thread-summary", "tool-capabilities", "tool-carrier", "session-alerts", "session-open", "changes", "autonomy", "core-memory"])) {
    return "turn.changed";
  }
  if (hasSegment(p, ["orchestration", "placements", "exec"])) return "orchestration.changed";
  return null;
}
