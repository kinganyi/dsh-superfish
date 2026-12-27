/**
 * W24 W2-A — single shared incremental sync channel (`SyncChannel`).
 *
 * One long-poll loop per browser tab drives `GET /superfish/api/sync/events`.
 * It keeps the server cursor, fans events out by `topic`, and bridges to the
 * existing N3 tag/prefix cache invalidation exports in `../cache.ts` so any
 * write anywhere invalidates stale views in the other containers.
 *
 * All dependencies are injectable so unit tests never share module state.
 */
import {
  CACHE_FALLBACK_INVALIDATION_PREFIXES,
  invalidateByPrefix,
  invalidateTags,
  superfishCacheKeys,
} from "../cache.ts";

export interface SyncEvent {
  readonly seq: number;
  readonly topic: string;
  readonly resourceKey?: string;
  readonly at: string;
}

export interface SyncEventsResponse {
  readonly cursor: number;
  readonly events: readonly SyncEvent[];
  readonly reset?: boolean;
}

export type SyncListener = (event: SyncEvent) => void;

export interface SyncTopicCacheRule {
  readonly tags: readonly string[];
  readonly prefixes: readonly string[];
}

/** Topic → existing cache invalidation surface (tag cache + path prefix cache). */
export const SYNC_TOPIC_CACHE_RULES: Readonly<Record<string, SyncTopicCacheRule>> = Object.freeze({
  // Note: backend w24-sync-hub topicForWritePath maps rail writes to the existing domain topics
  // (notes/context -> project.changed, inbox -> inbox.changed, functions -> bot.changed,
  // materials -> library.changed, reference-basket -> delivery.changed), so those five rules must
  // carry the rail path prefixes for cross-tab N3 cache invalidation to reach rail caches.
  "project.changed": { tags: ["projects"], prefixes: ["/projects", "/overview", "/sessions", "/key-results", "/rail", "/n1/rail"] },
  "delivery.changed": {
    tags: ["outcomes"],
    prefixes: ["/artifacts", "/artifact-versions", "/annotations", "/materials", "/delivery", "/deliveries", "/outcomes", "/key-results", "/projects", "/rail", "/n1/rail"],
  },
  "inbox.changed": { tags: [], prefixes: ["/inbox", "/attention", "/overview", "/rail", "/n1/rail"] },
  "ticket.changed": { tags: [], prefixes: ["/tickets", "/questions", "/overview"] },
  "policy.changed": { tags: [], prefixes: ["/policies", "/capabilities", "/approvals", "/settings"] },
  "steering.changed": { tags: [], prefixes: ["/steering", "/rooms", "/room-messages", "/forward"] },
  "knowledge.changed": {
    tags: [
      "knowledge:vault",
      "knowledge:tree",
      "knowledge:tags",
      "knowledge:graph",
      "knowledge:broken-links",
      "knowledge:trash",
      "knowledge:batches",
      "knowledge:corpus",
    ],
    prefixes: ["/vault", "/knowledge", "/memory", "/memories", "/graph", "/truth", "/search", "/library-study"],
  },
  "truth.changed": { tags: [], prefixes: ["/truth", "/provenance", "/graph"] },
  "onboarding.changed": { tags: [], prefixes: ["/onboarding", "/kb-ingest"] },
  "session.changed": { tags: ["projects"], prefixes: ["/sessions", "/projects"] },
  "turn.changed": { tags: [], prefixes: ["/one-self", "/companion"] },
  "library.changed": { tags: [], prefixes: ["/library", "/projects", "/rail", "/n1/rail"] },
  "bot.changed": { tags: ["bots"], prefixes: ["/bots", "/functions", "/avatars", "/rail", "/n1/rail"] },
  "settings.changed": { tags: ["executor-catalog"], prefixes: ["/settings", "/executors", "/storage", "/backups"] },
  "evolution.changed": { tags: [], prefixes: ["/evolution", "/analysis"] },
  "orchestration.changed": { tags: [], prefixes: ["/orchestration", "/placements"] },
  // Sidebar-rail writes: the rail store is local (no N3 path cache), but a cross-tab sync
  // topic must still invalidate any path caches and tag caches that read the same domain.
  "rail.changed": { tags: ["rail"], prefixes: ["/rail", "/notes", "/inbox", "/tickets", "/attention", "/functions", "/materials"] },
  "rail.notes.changed": { tags: ["rail"], prefixes: ["/rail", "/notes"] },
  "rail.note.changed": { tags: ["rail"], prefixes: ["/rail", "/notes"] },
  "note.changed": { tags: ["rail"], prefixes: ["/rail", "/notes"] },
  "rail.inbox.changed": { tags: ["rail"], prefixes: ["/rail", "/inbox", "/tickets", "/attention"] },
  "rail.functions.changed": { tags: ["rail"], prefixes: ["/rail", "/functions", "/bots"] },
  "rail.materials.changed": { tags: ["rail"], prefixes: ["/rail", "/materials", "/library"] },
});

export function cacheInvalidationForTopic(topic: string): SyncTopicCacheRule | null {
  const key = String(topic ?? "").trim();
  if (!key) return null;
  return SYNC_TOPIC_CACHE_RULES[key] ?? null;
}

/** Structural slice of `document` needed for the visibility-driven wait policy. */
export interface SyncDocumentLike {
  readonly visibilityState?: string;
  readonly hidden?: boolean;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface SyncChannelCacheBridge {
  invalidateTags(tags: string | readonly string[]): void;
  invalidateByPrefix(prefixes: string | readonly string[]): void;
  invalidateAll(): void;
}

function defaultInvalidateAll(): void {
  const keys = superfishCacheKeys();
  if (keys.length > 0) invalidateByPrefix(keys);
  invalidateTags("*");
  invalidateByPrefix(CACHE_FALLBACK_INVALIDATION_PREFIXES);
}

export function createDefaultSyncCacheBridge(): SyncChannelCacheBridge {
  return {
    invalidateTags: (tags) => {
      invalidateTags(tags);
    },
    invalidateByPrefix: (prefixes) => {
      invalidateByPrefix(prefixes);
    },
    invalidateAll: defaultInvalidateAll,
  };
}

/** Module-level inbox-change listeners (main-panel todo badge refresh hook). */
export const SYNC_INBOX_CHANGED_EVENT = "sf:sync-inbox-changed";
const inboxChangedListeners = new Set<() => void>();

export function subscribeSyncInboxChanged(listener: () => void): () => void {
  inboxChangedListeners.add(listener);
  return () => {
    inboxChangedListeners.delete(listener);
  };
}

function notifySyncInboxChanged(): void {
  for (const listener of [...inboxChangedListeners]) {
    try {
      listener();
    } catch {
      // A badge listener must never break the sync loop.
    }
  }
  try {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new Event(SYNC_INBOX_CHANGED_EVENT));
    }
  } catch {
    // Optional browser event fan-out.
  }
}

export interface SyncChannelDeps {
  readonly baseUrl?: string;
  readonly eventsPath?: string;
  readonly fetchImpl?: typeof fetch;
  readonly document?: SyncDocumentLike | null;
  readonly setTimeoutFn?: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeoutFn?: (handle: unknown) => void;
  readonly now?: () => number;
  readonly defaultWaitMs?: number;
  readonly hiddenWaitMs?: number;
  readonly requestTimeoutExtraMs?: number;
  readonly pollGapMs?: number;
  readonly pollGapThresholdMs?: number;
  readonly backoffMs?: readonly number[];
  readonly cacheBridge?: Partial<SyncChannelCacheBridge>;
  readonly onInboxChanged?: () => void;
  readonly onLog?: (message: string) => void;
}

interface ResolvedSyncChannelDeps {
  readonly baseUrl: string;
  readonly eventsPath: string;
  readonly fetchImpl: typeof fetch | null;
  readonly document: SyncDocumentLike | null;
  readonly setTimeoutFn: (callback: () => void, delayMs: number) => unknown;
  readonly clearTimeoutFn: (handle: unknown) => void;
  readonly now: () => number;
  readonly defaultWaitMs: number;
  readonly hiddenWaitMs: number;
  readonly requestTimeoutExtraMs: number;
  readonly pollGapMs: number;
  readonly pollGapThresholdMs: number;
  readonly backoffMs: readonly number[];
  readonly cacheBridge: SyncChannelCacheBridge;
  readonly onInboxChanged: (() => void) | null;
  readonly onLog: (message: string) => void;
}

const DEFAULT_BACKOFF_MS: readonly number[] = [1000, 2000, 5000, 15000];

function resolveDocument(dep: SyncDocumentLike | null | undefined): SyncDocumentLike | null {
  if (dep !== undefined) return dep;
  if (typeof document === "undefined") return null;
  return document as unknown as SyncDocumentLike;
}

export function normalizeSyncEventsResponse(raw: unknown): SyncEventsResponse {
  let body: unknown = raw;
  if (body && typeof body === "object" && (body as Record<string, unknown>).ok === true) {
    body = (body as Record<string, unknown>).data;
  }
  if (!body || typeof body !== "object") return { cursor: 0, events: [] };
  const record = body as Record<string, unknown>;
  const cursorNumber = Number(record.cursor);
  const cursor = Number.isFinite(cursorNumber) && cursorNumber >= 0 ? Math.trunc(cursorNumber) : 0;
  const events: SyncEvent[] = [];
  if (Array.isArray(record.events)) {
    for (const item of record.events) {
      if (!item || typeof item !== "object") continue;
      const candidate = item as Record<string, unknown>;
      const seq = Number(candidate.seq);
      if (!Number.isFinite(seq) || typeof candidate.topic !== "string" || candidate.topic.length === 0) continue;
      const event: SyncEvent = {
        seq: Math.trunc(seq),
        topic: candidate.topic,
        at: typeof candidate.at === "string" ? candidate.at : "",
        ...(typeof candidate.resourceKey === "string" ? { resourceKey: candidate.resourceKey } : {}),
      };
      events.push(event);
    }
  }
  return record.reset === true ? { cursor, events, reset: true } : { cursor, events };
}

/**
 * A single shared long-poll channel. Create with `createSyncChannel(deps)` in tests;
 * the app uses the process singleton exported from `./index.ts`.
 */
export class SyncChannel {
  readonly #deps: ResolvedSyncChannelDeps;
  readonly #listeners = new Map<string, Set<SyncListener>>();
  #cursor = 0;
  #running = false;
  #generation = 0;
  #activeController: AbortController | null = null;
  #cancelSleep: (() => void) | null = null;
  #wakeSeq = 0;
  #baselineDone = false;
  #visibilityHandler: (() => void) | null = null;

  constructor(deps: SyncChannelDeps = {}) {
    const defaultBridge = createDefaultSyncCacheBridge();
    const cacheBridge: SyncChannelCacheBridge = {
      invalidateTags: deps.cacheBridge?.invalidateTags ?? defaultBridge.invalidateTags,
      invalidateByPrefix: deps.cacheBridge?.invalidateByPrefix ?? defaultBridge.invalidateByPrefix,
      invalidateAll: deps.cacheBridge?.invalidateAll ?? defaultBridge.invalidateAll,
    };
    this.#deps = {
      baseUrl: deps.baseUrl ?? "",
      eventsPath: deps.eventsPath ?? "/superfish/api/sync/events",
      fetchImpl: deps.fetchImpl ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null),
      document: resolveDocument(deps.document),
      setTimeoutFn: deps.setTimeoutFn ?? ((callback, delayMs) => setTimeout(callback, delayMs)),
      clearTimeoutFn: deps.clearTimeoutFn ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)),
      now: deps.now ?? (() => Date.now()),
      defaultWaitMs: deps.defaultWaitMs ?? 15000,
      hiddenWaitMs: deps.hiddenWaitMs ?? 30000,
      requestTimeoutExtraMs: deps.requestTimeoutExtraMs ?? 5000,
      pollGapMs: deps.pollGapMs ?? 3000,
      pollGapThresholdMs: deps.pollGapThresholdMs ?? 1000,
      backoffMs: deps.backoffMs ?? DEFAULT_BACKOFF_MS,
      cacheBridge,
      onInboxChanged: deps.onInboxChanged ?? null,
      onLog: deps.onLog ?? ((message) => console.warn(message)),
    };
  }

  get cursor(): number {
    return this.#cursor;
  }

  getCursor(): number {
    return this.#cursor;
  }

  isRunning(): boolean {
    return this.#running;
  }

  subscribe(topic: string | "*", listener: SyncListener): () => void {
    let bucket = this.#listeners.get(topic);
    if (!bucket) {
      bucket = new Set<SyncListener>();
      this.#listeners.set(topic, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = this.#listeners.get(topic);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.#listeners.delete(topic);
    };
  }

  /** Idempotent: start the background loop (first round is a waitMs=0 baseline read). */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#generation += 1;
    this.#installVisibilityListener();
    void this.#loop(this.#generation);
  }

  /** Idempotent: stop the loop, abort any in-flight fetch and clear timers/listeners. */
  stop(): void {
    if (!this.#running) return;
    this.#running = false;
    this.#generation += 1;
    try {
      this.#activeController?.abort();
    } catch {
      // Abort is best-effort.
    }
    this.#activeController = null;
    const cancel = this.#cancelSleep;
    this.#cancelSleep = null;
    cancel?.();
    this.#uninstallVisibilityListener();
  }

  /** Wake the in-flight wait now (used on visibility restore and manual refresh). */
  poke(): void {
    this.#wake();
  }

  #wake(): void {
    this.#wakeSeq += 1;
    try {
      this.#activeController?.abort();
    } catch {
      // Abort is best-effort.
    }
    const cancel = this.#cancelSleep;
    cancel?.();
  }

  #isHidden(): boolean {
    const doc = this.#deps.document;
    if (!doc) return false;
    if (typeof doc.hidden === "boolean") return doc.hidden;
    return doc.visibilityState === "hidden";
  }

  #waitMsNow(): number {
    return this.#isHidden() ? this.#deps.hiddenWaitMs : this.#deps.defaultWaitMs;
  }

  #installVisibilityListener(): void {
    const doc = this.#deps.document;
    if (!doc || typeof doc.addEventListener !== "function") return;
    if (this.#visibilityHandler) return;
    this.#visibilityHandler = () => {
      if (!this.#running) return;
      if (!this.#isHidden()) this.#wake();
    };
    try {
      doc.addEventListener("visibilitychange", this.#visibilityHandler);
    } catch {
      this.#visibilityHandler = null;
    }
  }

  #uninstallVisibilityListener(): void {
    const handler = this.#visibilityHandler;
    this.#visibilityHandler = null;
    if (!handler || !this.#deps.document) return;
    try {
      this.#deps.document.removeEventListener("visibilitychange", handler);
    } catch {
      // Removing the listener is best-effort.
    }
  }

  #backoffDelay(failures: number): number {
    const schedule = this.#deps.backoffMs;
    if (schedule.length === 0) return 15000;
    const index = Math.min(Math.max(failures - 1, 0), schedule.length - 1);
    return schedule[index] ?? schedule[schedule.length - 1] ?? 15000;
  }

  #sleep(ms: number): Promise<void> {
    const delay = Math.max(0, Math.trunc(Number(ms) || 0));
    return new Promise<void>((resolve) => {
      let done = false;
      const handle = this.#deps.setTimeoutFn(() => {
        if (done) return;
        done = true;
        this.#cancelSleep = null;
        resolve();
      }, delay);
      this.#cancelSleep = () => {
        if (done) return;
        done = true;
        this.#deps.clearTimeoutFn(handle);
        this.#cancelSleep = null;
        resolve();
      };
    });
  }

  async #request(signal: AbortSignal, cursor: number, waitMs: number): Promise<SyncEventsResponse> {
    const fetchImpl = this.#deps.fetchImpl;
    if (!fetchImpl) throw new Error("sync fetch unavailable");
    const base = this.#deps.baseUrl.replace(/\/+$/, "");
    const url = `${base}${this.#deps.eventsPath}?cursor=${encodeURIComponent(String(cursor))}&waitMs=${encodeURIComponent(String(waitMs))}`;
    const response = await fetchImpl(url, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    } as RequestInit);
    if (!response || response.ok !== true) throw new Error(`sync http ${response?.status ?? 0}`);
    const raw: unknown = await response.json();
    return normalizeSyncEventsResponse(raw);
  }

  #callListener(listener: SyncListener, event: SyncEvent): void {
    try {
      listener(event);
    } catch {
      // One subscriber must never break the other subscribers.
    }
  }

  #dispatch(event: SyncEvent): void {
    const exact = this.#listeners.get(event.topic);
    if (exact) for (const listener of [...exact]) this.#callListener(listener, event);
    const wildcard = this.#listeners.get("*");
    if (wildcard) for (const listener of [...wildcard]) this.#callListener(listener, event);
  }

  #invalidateTopic(topic: string, resourceKeys: readonly string[] = []): void {
    const rule = cacheInvalidationForTopic(topic);
    if (!rule) return;
    const extraTags = new Set<string>();
    for (const resourceKey of resourceKeys) {
      for (const tag of this.#resourceTagCandidates(resourceKey)) extraTags.add(tag);
    }
    const tags = [...new Set([...rule.tags, ...extraTags])];
    if (tags.length > 0) this.#deps.cacheBridge.invalidateTags(tags);
    if (rule.prefixes.length > 0) this.#deps.cacheBridge.invalidateByPrefix(rule.prefixes);
  }

  #notifyInboxChanged(): void {
    try {
      this.#deps.onInboxChanged?.();
    } catch {
      // A badge callback must never break the sync loop.
    }
    notifySyncInboxChanged();
  }

  #accept(payload: SyncEventsResponse): void {
    if (payload.reset === true) this.#deps.cacheBridge.invalidateAll();
    const topics = new Map<string, Set<string>>();
    for (const event of payload.events) {
      this.#dispatch(event);
      const bucket = topics.get(event.topic) ?? new Set<string>();
      if (event.resourceKey) bucket.add(event.resourceKey);
      topics.set(event.topic, bucket);
    }
    for (const [topic, resources] of topics) this.#invalidateTopic(topic, [...resources]);
    if (topics.has("inbox.changed")) this.#notifyInboxChanged();
    if (Number.isFinite(payload.cursor)) this.#cursor = Math.max(this.#cursor, Math.trunc(payload.cursor));
  }

  /**
   * First-contact baseline: adopt the server cursor only. The events that come back with
   * `cursor=0&waitMs=0` are the server's whole retained ring buffer (up to 2000 historical
   * events); replaying them as "just happened" would fan out waves of cache invalidation and
   * in-flight re-fetches on every page open. The first screen reads fresh data on its own.
   */
  #adoptBaseline(payload: SyncEventsResponse): void {
    if (Number.isFinite(payload.cursor)) this.#cursor = Math.max(this.#cursor, Math.trunc(payload.cursor));
  }

  /** Resource-scoped tag candidates derived from a write path (never a global wildcard). */
  #resourceTagCandidates(resourceKey: string): string[] {
    const parts = String(resourceKey ?? "")
      .split(/[?#]/)[0]!
      .split("/")
      .filter(Boolean)
      .map((part) => {
        try {
          return decodeURIComponent(part);
        } catch {
          return part;
        }
      });
    const out = new Set<string>();
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!.toLowerCase();
      const id = parts[i + 1]!;
      if (seg === "projects") out.add(`project:${id}`);
      if (seg === "outcomes") out.add(`outcome:${id}`);
    }
    if (out.size === 0 && /^[^\s/]+$/.test(resourceKey)) out.add(`project:${resourceKey}`);
    return [...out];
  }

  async #loop(generation: number): Promise<void> {
    let failures = 0;
    while (this.#running && generation === this.#generation) {
      const baseline = !this.#baselineDone;
      const waitMs = baseline ? 0 : this.#waitMsNow();
      const startedAt = this.#deps.now();
      const wakeAt = this.#wakeSeq;
      const controller = new AbortController();
      this.#activeController = controller;
      const timeoutHandle = this.#deps.setTimeoutFn(() => {
        try {
          controller.abort();
        } catch {
          // Abort is best-effort.
        }
      }, waitMs + this.#deps.requestTimeoutExtraMs);

      try {
        const payload = await this.#request(controller.signal, this.#cursor, waitMs);
        this.#deps.clearTimeoutFn(timeoutHandle);
        if (!this.#running || generation !== this.#generation) return;
        if (!this.#baselineDone) {
          this.#baselineDone = true;
          failures = 0;
          this.#adoptBaseline(payload);
          continue;
        }
        this.#baselineDone = true;
        failures = 0;
        this.#accept(payload);
        if (payload.events.length === 0) {
          const elapsed = this.#deps.now() - startedAt;
          if (elapsed < this.#deps.pollGapThresholdMs) await this.#sleep(this.#deps.pollGapMs);
        }
      } catch {
        this.#deps.clearTimeoutFn(timeoutHandle);
        if (!this.#running || generation !== this.#generation) return;
        if (this.#wakeSeq !== wakeAt) continue;
        failures += 1;
        const delay = this.#backoffDelay(failures);
        this.#deps.onLog(`[SuperFish sync] 连接中断，第 ${failures} 次重试`);
        await this.#sleep(delay);
      } finally {
        if (this.#activeController === controller) this.#activeController = null;
      }
    }
  }
}

export function createSyncChannel(deps: SyncChannelDeps = {}): SyncChannel {
  return new SyncChannel(deps);
}
