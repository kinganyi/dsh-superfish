/**
 * Structural host bridge for the project-intake flow.
 * Uses only live DSH host services: workspaceRegistry, sessionController,
 * sessionPersistence / sessionQuery, llm and agentDefaultModel. No raw
 * session storage reads and no model-provider fallback.
 */
import { safeService, type HostContextLike } from "../../../host/host-ctx.ts";
import type {
  DshAgentDefaultModelLike,
  DshLlmRuntimeLike,
} from "../../llm-runtime-helper.ts";
import { detectSubagentFromHostRecord, extractHostSessionId } from "../../host-session-identity.ts";

export const GUIDE_WORKSPACE_TITLE = "SuperFish 新手指引";
export const GUIDE_SESSION_TITLE = "SuperFish 新手指引";

export interface WorkspaceLike {
  readonly id?: unknown;
  readonly title?: unknown;
  readonly defaultEnvironmentId?: unknown;
  readonly sessionIds?: readonly unknown[];
  readonly path?: unknown;
  readonly cwd?: unknown;
}

export interface WorkspaceRegistryLike {
  list?(): Promise<readonly WorkspaceLike[]> | readonly WorkspaceLike[];
  get?(id: string): WorkspaceLike | undefined;
  resolveByPath?(path: string): Promise<WorkspaceLike | undefined | null> | WorkspaceLike | undefined | null;
  create?(path: string, title?: string): Promise<WorkspaceLike> | WorkspaceLike;
  environments?: {
    mainDirectory?(environmentId: unknown): string | undefined | null;
  };
  readonly archivedSessionIds?: readonly unknown[];
}

export interface SessionControllerLike {
  list?(
    filter?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ readonly items?: readonly Record<string, unknown>[] } | readonly Record<string, unknown>[]> | readonly Record<string, unknown>[];
  create?(
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> | unknown;
  rename?(request: { readonly sessionId: string; readonly title: string }, signal?: AbortSignal): Promise<unknown> | unknown;
}

/** Structural header shape shared by legacy records and real DSH 0.4.1 `SessionHeader`. */
export interface HostSessionHeaderLike {
  readonly id?: unknown;
  readonly cwd?: unknown;
  /** Legacy/compatibility only: real `SessionHeader` has no title field. */
  readonly title?: unknown;
  readonly parentSession?: unknown;
  readonly parentSessionId?: unknown;
  readonly delegationDepth?: unknown;
  readonly origin?: unknown;
  readonly createdAt?: unknown;
  readonly updatedAt?: unknown;
  readonly eventCount?: unknown;
  readonly persistedEventCount?: unknown;
}

/** One entry of `sessionPersistence.list()` / `sessionQuery.listSessions()` or a legacy shape. */
export interface HostSessionListEntryLike {
  readonly id?: unknown;
  readonly sessionId?: unknown;
  readonly header?: HostSessionHeaderLike | null;
  readonly revision?: unknown;
  readonly eventCount?: unknown;
  readonly persistedEventCount?: unknown;
  readonly live?: unknown;
  readonly persisted?: unknown;
  readonly formatStatus?: unknown;
  readonly sizeBytes?: unknown;
  readonly cursor?: unknown;
}

export interface HostSessionHandleLike extends HostSessionListEntryLike {
  readonly inheritedEventCount?: unknown;
  readonly access?: unknown;
  /** DSH 0.4.1 `SessionHandle.read(offset?, length?)` -> `{ eventState, events }`. */
  read?(offset?: number, length?: number, options?: unknown): Promise<unknown> | unknown;
  /** Legacy-only aliases kept for older hosts/fakes. */
  readEvents?(start?: number, end?: number): Promise<readonly unknown[]> | readonly unknown[];
  getEvents?(start?: number, end?: number): Promise<readonly unknown[]> | readonly unknown[];
  readonly events?: readonly unknown[];
  close?(): Promise<void> | void;
}

export interface HostObservedSessionDataLike {
  readonly header?: HostSessionHeaderLike | null;
  readonly inheritedEventCount?: unknown;
  readonly persistedEventCount?: unknown;
  readonly seq?: unknown;
  readonly isEmpty?: unknown;
  /** DSH `ReadonlySessionData.readEvents(fromSeq?, toSeqExclusive?)`. */
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly unknown[]> | readonly unknown[];
}

export interface HostObservedSessionLike extends HostSessionListEntryLike {
  readonly source?: unknown;
  readonly events?: readonly unknown[];
  readonly cursor?: unknown;
  readonly data?: HostObservedSessionDataLike | null;
  /** Legacy-only alias kept for older hosts/fakes. */
  readEvents?(start?: number, end?: number): Promise<readonly unknown[]> | readonly unknown[];
  retain?(): unknown;
}

export interface HostSessionPersistenceLike {
  list?(): Promise<readonly HostSessionListEntryLike[]> | readonly HostSessionListEntryLike[];
  open?(
    sessionId: string,
    mode?: "read" | "write" | string,
  ): Promise<HostSessionHandleLike | null | undefined> | HostSessionHandleLike | null | undefined;
  stat?(
    sessionId: string,
  ): Promise<HostSessionListEntryLike | null | undefined> | HostSessionListEntryLike | null | undefined;
}

export interface HostTitleObservationResultLike {
  readonly sessionId?: unknown;
  readonly status?: unknown;
  readonly value?: {
    readonly session?: HostSessionHeaderLike | null;
    readonly title?: { readonly title?: unknown } | null;
  } | null;
}

export interface HostSessionQueryLike {
  listSessions?(): Promise<readonly HostSessionListEntryLike[]> | readonly HostSessionListEntryLike[];
  observeSession?(
    sessionId: string,
    options?: { readonly projectionMode?: string },
  ): Promise<HostObservedSessionLike | null | undefined> | HostObservedSessionLike | null | undefined;
  /** Host title projection: latest folded `session/title` snapshot per session. */
  readTitleSnapshots?(
    sessionIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<readonly HostTitleObservationResultLike[]> | readonly HostTitleObservationResultLike[];
  readTitle?(sessionId: string, signal?: AbortSignal): Promise<{ readonly title?: unknown } | null | undefined>;
}

export interface HostServices {
  readonly workspaceRegistry: WorkspaceRegistryLike | null;
  readonly sessionController: SessionControllerLike | null;
  readonly sessionPersistence: HostSessionPersistenceLike | null;
  readonly sessionQuery: HostSessionQueryLike | null;
  readonly llm: DshLlmRuntimeLike | null;
  readonly agentDefaultModel: DshAgentDefaultModelLike | null;
}

export function resolveHostServices(ctx: HostContextLike | null | undefined, overrides?: Partial<HostServices>): HostServices {
  const base = ctx ?? {};
  return {
    workspaceRegistry: overrides?.workspaceRegistry ?? safeService<WorkspaceRegistryLike>(base, "workspaceRegistry"),
    sessionController: overrides?.sessionController ?? safeService<SessionControllerLike>(base, "sessionController"),
    sessionPersistence: overrides?.sessionPersistence ?? safeService<HostSessionPersistenceLike>(base, "sessionPersistence"),
    sessionQuery: overrides?.sessionQuery ?? safeService<HostSessionQueryLike>(base, "sessionQuery"),
    llm: overrides?.llm ?? safeService<DshLlmRuntimeLike>(base, "llm"),
    agentDefaultModel: overrides?.agentDefaultModel ?? safeService<DshAgentDefaultModelLike>(base, "agentDefaultModel"),
  };
}

export interface WorkspaceRecord {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly sessionIds: readonly string[];
  readonly raw: WorkspaceLike;
}

function nonEmpty(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

export function workspacePathOf(registry: WorkspaceRegistryLike | null, workspace: WorkspaceLike): string {
  try {
    const envId = workspace.defaultEnvironmentId;
    const viaEnv = registry?.environments?.mainDirectory?.(envId);
    if (nonEmpty(viaEnv)) return nonEmpty(viaEnv);
  } catch { /* fall through to direct path fields */ }
  return nonEmpty(workspace.path) || nonEmpty(workspace.cwd);
}

export async function listWorkspaces(registry: WorkspaceRegistryLike | null): Promise<WorkspaceRecord[]> {
  if (!registry || typeof registry.list !== "function") return [];
  let rawList: unknown;
  try {
    rawList = await registry.list();
  } catch {
    return [];
  }
  if (!Array.isArray(rawList)) return [];
  const out: WorkspaceRecord[] = [];
  const seen = new Set<string>();
  for (const raw of rawList as WorkspaceLike[]) {
    if (!raw || typeof raw !== "object") continue;
    const id = nonEmpty(raw.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const title = nonEmpty(raw.title) || "未命名工作区";
    const sessionIds = Array.isArray(raw.sessionIds)
      ? raw.sessionIds.map((x) => nonEmpty(x)).filter(Boolean)
      : [];
    out.push({ id, title, path: workspacePathOf(registry, raw), sessionIds, raw });
  }
  return out;
}

export interface HostSessionRecord {
  readonly id: string;
  readonly title: string;
  readonly cwd: string;
  readonly updatedAt: string | null;
  readonly eventCount: number;
  readonly workspaceId: string | null;
}

function toIsoText(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) {
    try { return new Date(value).toISOString(); } catch { return null; }
  }
  return null;
}

/** Exact non-negative count where 0 is meaningful; null means the backend did not supply one. */
function exactCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function firstExactCount(values: readonly unknown[]): number | null {
  for (const value of values) {
    const count = exactCount(value);
    if (count !== null) return count;
  }
  return null;
}

function entryEventCount(item: HostSessionListEntryLike | null | undefined): number | null {
  if (!item || typeof item !== "object") return null;
  return firstExactCount([item.eventCount, item.persistedEventCount, item.header?.eventCount, item.header?.persistedEventCount]);
}

/** Real DSH `SessionObservation`: cold leases carry `persistedEventCount`; live leases carry `cursor` (last seq, -1 when empty). */
function observationEventCount(observed: HostObservedSessionLike | null | undefined): number | null {
  if (!observed || typeof observed !== "object") return null;
  const data = observed.data ?? null;
  const direct = firstExactCount([
    observed.persistedEventCount,
    data?.persistedEventCount,
    observed.eventCount,
    observed.header?.eventCount,
    observed.header?.persistedEventCount,
  ]);
  if (direct !== null) return direct;
  if (typeof observed.cursor === "number" && Number.isFinite(observed.cursor)) {
    return observed.cursor < 0 ? 0 : Math.floor(observed.cursor) + 1;
  }
  return exactCount(data?.seq);
}

function inferEventCountFromEvents(events: readonly Record<string, unknown>[], fallback: number | null = null): number | null {
  const lastSeq = exactCount(events.at(-1)?.["seq"]);
  if (lastSeq !== null) return lastSeq + 1;
  return fallback;
}

/** Real DSH id lives in `header.id`; keep legacy top-level `id`/`sessionId` as fallbacks. */
export function hostSessionEntryId(item: HostSessionListEntryLike | null | undefined): string {
  if (!item || typeof item !== "object") return "";
  return nonEmpty(item.header?.id) || nonEmpty(item.id) || nonEmpty(item.sessionId);
}

export async function rawHostSessionList(services: HostServices): Promise<readonly HostSessionListEntryLike[]> {
  const out: HostSessionListEntryLike[] = [];
  const seen = new Set<string>();
  const add = (listed: unknown): void => {
    if (!Array.isArray(listed)) return;
    for (const raw of listed) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as HostSessionListEntryLike;
      const id = hostSessionEntryId(item);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(item);
    }
  };
  try {
    if (services.sessionPersistence && typeof services.sessionPersistence.list === "function") {
      add(await services.sessionPersistence.list());
    }
  } catch { /* try sessionQuery next */ }
  try {
    if (services.sessionQuery && typeof services.sessionQuery.listSessions === "function") {
      add(await services.sessionQuery.listSessions());
    }
  } catch { /* query listing unavailable */ }
  return out;
}

/** Best-effort host-native titles from the folded `session/title` projection. */
async function readHostTitles(services: HostServices, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const query = services.sessionQuery;
  if (!query || ids.length === 0) return out;
  if (typeof query.readTitleSnapshots === "function") {
    try {
      const results = await query.readTitleSnapshots(ids);
      if (Array.isArray(results)) {
        for (const raw of results) {
          if (!raw || typeof raw !== "object") continue;
          const rec = raw as HostTitleObservationResultLike;
          if (typeof rec.status === "string" && rec.status !== "fulfilled") continue;
          const id = nonEmpty(rec.sessionId) || nonEmpty(rec.value?.session?.id);
          const title = nonEmpty(rec.value?.title?.title);
          if (id && title) out.set(id, title);
        }
      }
    } catch { /* titles are best effort; never fail catalog */ }
  } else if (typeof query.readTitle === "function") {
    for (const id of ids) {
      try {
        const snapshot = await query.readTitle(id);
        const title = nonEmpty(snapshot?.title);
        if (title) out.set(id, title);
      } catch { /* ignore per-session title failure */ }
    }
  }
  return out;
}

function fallbackSessionTitle(id: string, cwd: string): string {
  const base = cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 60);
  return cleaned || `未命名会话（${id.slice(0, 8)}）`;
}

export interface HostSessionListOptions {
  /** SuperFish `sf_sessions` ledger title lookup, used only when the host has no title projection. */
  readonly ledgerTitleOf?: (hostSessionId: string) => string | null;
  readonly ledgerTitles?: ReadonlyMap<string, string>;
}

export async function listHostSessions(
  services: HostServices,
  workspaces: readonly WorkspaceRecord[],
  options: HostSessionListOptions = {},
): Promise<HostSessionRecord[]> {
  const listed = await rawHostSessionList(services);
  const workspaceBySession = new Map<string, string>();
  for (const ws of workspaces) {
    for (const sid of ws.sessionIds) {
      if (!workspaceBySession.has(sid)) workspaceBySession.set(sid, ws.id);
    }
  }
  const archived = new Set<string>(
    Array.isArray(services.workspaceRegistry?.archivedSessionIds)
      ? services.workspaceRegistry!.archivedSessionIds!.map((x) => nonEmpty(x)).filter(Boolean)
      : [],
  );
  const pending: Array<{
    readonly item: HostSessionListEntryLike;
    readonly id: string;
    readonly header: HostSessionHeaderLike | null;
    readonly cwd: string;
  }> = [];
  const seen = new Set<string>();
  for (const item of listed) {
    const id = hostSessionEntryId(item);
    if (!id || seen.has(id) || archived.has(id)) continue;
    // DSH `origin` (subagent | side) or `delegationDepth > 0` classifies delegated sessions;
    // `parentSession` alone also appears on ordinary `rewind` sessions and must stay listed.
    if (detectSubagentFromHostRecord(item).isSubagent) continue;
    seen.add(id);
    pending.push({
      item,
      id,
      header: item.header ?? null,
      cwd: nonEmpty(item.header?.cwd),
    });
  }
  const hostTitles = await readHostTitles(
    services,
    pending.filter((p) => !nonEmpty(p.header?.title)).map((p) => p.id),
  );
  const out: HostSessionRecord[] = [];
  for (const { item, id, header, cwd } of pending) {
    let title = nonEmpty(header?.title) || hostTitles.get(id) || "";
    if (!title) {
      title = nonEmpty(options.ledgerTitles?.get(id))
        || nonEmpty(options.ledgerTitleOf?.(id))
        || fallbackSessionTitle(id, cwd);
    }
    // Catalog listing is metadata-only: consume only the count the list snapshot already carries.
    // Never stat or observe session logs here (JSONL list/stat carry no eventCount, and observing
    // every cold session would open and materialize each full log on every /catalog).
    const eventCount = entryEventCount(item);
    out.push({
      id,
      title,
      cwd,
      updatedAt: toIsoText(header?.updatedAt ?? header?.createdAt),
      eventCount: eventCount ?? 0,
      workspaceId: workspaceBySession.get(id) ?? null,
    });
  }
  return out;
}

export function extractCreatedSessionId(raw: unknown): string {
  if (typeof raw === "string") return nonEmpty(raw);
  if (!raw || typeof raw !== "object") return "";
  const rec = raw as Record<string, unknown>;
  const direct = nonEmpty(rec.sessionId) || nonEmpty(rec.id);
  if (direct) return direct;
  const session = rec.session;
  if (session && typeof session === "object") {
    const s = session as Record<string, unknown>;
    return nonEmpty(s.id) || nonEmpty(s.sessionId);
  }
  return "";
}

export function workspaceHasSession(workspace: WorkspaceLike | null | undefined, hostSessionId: string): boolean {
  if (!workspace || !Array.isArray(workspace.sessionIds)) return false;
  return workspace.sessionIds.some((x) => nonEmpty(x) === hostSessionId);
}

function eventText(value: unknown, maxChars: number): string {
  let text = "";
  if (typeof value === "string") text = value;
  else if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const part of value) {
      if (typeof part === "string") { parts.push(part); continue; }
      if (part && typeof part === "object") {
        const rec = part as Record<string, unknown>;
        if (rec.type === "text" && typeof rec.text === "string") parts.push(rec.text);
      }
    }
    text = parts.join("\n");
  }
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function extractMessageText(event: Record<string, unknown>, maxChars: number): string {
  const type = nonEmpty(event.type);
  if (type !== "user/message" && type !== "assistant/message") return "";
  const data = event.data && typeof event.data === "object" && !Array.isArray(event.data)
    ? event.data as Record<string, unknown>
    : {};
  const message = data.message && typeof data.message === "object" && !Array.isArray(data.message)
    ? data.message as Record<string, unknown>
    : data;
  return eventText(message.content ?? data.content, maxChars);
}

const MAX_READ_EVENTS = 80;
const MAX_TEXT_EVENTS = 24;
const MAX_TEXT_CHARS = 3600;

const DISPOSE_SYMBOL: symbol = (Symbol as unknown as { readonly dispose?: symbol }).dispose
  ?? Symbol.for("Symbol.dispose");
const ASYNC_DISPOSE_SYMBOL: symbol = (Symbol as unknown as { readonly asyncDispose?: symbol }).asyncDispose
  ?? Symbol.for("Symbol.asyncDispose");

/** Release a `SessionObservation` lease exactly once: `[Symbol.dispose]()` if present, else legacy `dispose()`. */
function releaseObservedLease(target: unknown): void {
  if (!target || (typeof target !== "object" && typeof target !== "function")) return;
  try {
    const rec = target as Record<PropertyKey, unknown>;
    const viaSymbol = rec[DISPOSE_SYMBOL];
    if (typeof viaSymbol === "function") {
      (viaSymbol as (this: unknown) => unknown).call(target);
      return;
    }
    const legacy = (target as { dispose?: unknown }).dispose;
    if (typeof legacy === "function") (legacy as (this: unknown) => unknown).call(target);
  } catch { /* disposal failures never break the caller */ }
}

/** Close a `SessionHandle` exactly once: real `close()`, else `[Symbol.asyncDispose]()`. */
async function closeSessionHandle(handle: unknown): Promise<void> {
  if (!handle || (typeof handle !== "object" && typeof handle !== "function")) return;
  try {
    const rec = handle as Record<PropertyKey, unknown>;
    if (typeof rec.close === "function") {
      await (rec.close as (this: unknown) => unknown).call(handle);
      return;
    }
    const viaSymbol = rec[ASYNC_DISPOSE_SYMBOL];
    if (typeof viaSymbol === "function") await (viaSymbol as (this: unknown) => unknown).call(handle);
  } catch { /* close is best effort and must not mask read results */ }
}

/** `SessionHandle.read()` returns `{ eventState, events }`; legacy fakes may return the array itself. */
function eventsFromReadResult(value: unknown): readonly Record<string, unknown>[] | null {
  if (Array.isArray(value)) return value as readonly Record<string, unknown>[];
  if (value && typeof value === "object") {
    const inner = (value as { readonly events?: unknown }).events;
    if (Array.isArray(inner)) return inner as readonly Record<string, unknown>[];
  }
  return null;
}

/**
 * When neither snapshots, stat(), nor handle metadata know the log length, locate the end using
 * only bounded `read(offset, 1)` probes and read the final window with `read(start, MAX_READ_EVENTS)`.
 * Never falls back to zero-argument `read()` (which defaults to the entire log).
 */
async function readBoundedTailFromHandle(
  handle: HostSessionHandleLike & { read: NonNullable<HostSessionHandleLike["read"]> },
): Promise<{ readonly events: readonly Record<string, unknown>[]; readonly total: number | null } | null> {
  const initial = eventsFromReadResult(await handle.read(0, MAX_READ_EVENTS));
  if (!initial) return null;
  if (initial.length !== MAX_READ_EVENTS) {
    return {
      events: initial.slice(-MAX_READ_EVENTS),
      total: inferEventCountFromEvents(initial, initial.length),
    };
  }

  const maxIndex = Number.MAX_SAFE_INTEGER;
  let lastPresent = MAX_READ_EVENTS - 1;
  let probeIndex = MAX_READ_EVENTS * 2;
  let firstMissing: number | null = null;
  for (let expansion = 0; expansion < 56; expansion += 1) {
    const probed = eventsFromReadResult(await handle.read(probeIndex, 1));
    if (!probed) return null;
    if (probed.length === 0) { firstMissing = probeIndex; break; }
    lastPresent = probeIndex;
    if (probeIndex >= maxIndex) break;
    probeIndex = Math.min(probeIndex * 2, maxIndex);
  }

  if (firstMissing === null) {
    const start = Math.max(0, lastPresent - MAX_READ_EVENTS + 1);
    const tail = eventsFromReadResult(await handle.read(start, MAX_READ_EVENTS)) ?? initial;
    return { events: tail.slice(-MAX_READ_EVENTS), total: inferEventCountFromEvents(tail, null) };
  }

  let lo = lastPresent;
  let hi = firstMissing;
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const probed = eventsFromReadResult(await handle.read(mid, 1));
    if (!probed) return null;
    if (probed.length > 0) lo = mid; else hi = mid;
  }
  const total = lo + 1;
  const start = Math.max(0, total - MAX_READ_EVENTS);
  const tail = eventsFromReadResult(await handle.read(start, MAX_READ_EVENTS));
  return tail ? { events: tail, total } : null;
}

export interface ObserveSessionHints {
  /** Event count from the persisted snapshot listing, when the host provided one. */
  readonly eventCount?: number;
}

export interface ObserveSessionResult {
  readonly eventCount: number;
  readonly text: string;
  /** True only when a source was attempted and every attempted source failed. */
  readonly readFailed?: boolean;
}

export async function observeHostSessionText(
  services: HostServices,
  hostSessionId: string,
  hints?: ObserveSessionHints,
): Promise<ObserveSessionResult> {
  let events: readonly Record<string, unknown>[] = [];
  const hintCount = exactCount(hints?.eventCount);
  // 0 from a listing/snapshot is treated as unknown: bounded tail probing below discovers the true
  // length (including a genuinely empty log) without ever calling read(0, 0) or the whole log.
  let total: number | null = hintCount !== null && hintCount > 0 ? hintCount : null;
  let handle: HostSessionHandleLike | null = null;
  let observed: HostObservedSessionLike | null = null;
  let attempted = false;
  let readSucceeded = false;
  try {
    if (services.sessionPersistence && typeof services.sessionPersistence.open === "function") {
      attempted = true;
      // `open` and the handle read are isolated: an open failure must still fall through to sessionQuery.
      try {
        handle = (await services.sessionPersistence.open(hostSessionId, "read")) ?? null;
      } catch {
        handle = null;
      }
      if (handle) {
        try {
          total = firstExactCount([
            handle.persistedEventCount, handle.header?.persistedEventCount,
            handle.eventCount, handle.header?.eventCount,
          ]) ?? total;
          if (total === null && services.sessionPersistence && typeof services.sessionPersistence.stat === "function") {
            try {
              total = entryEventCount(await services.sessionPersistence.stat(hostSessionId));
            } catch { /* bounded read fallback below */ }
          }
          let readOk = false;
          if (typeof handle.read === "function") {
            if (total !== null) {
              const tailStart = total > MAX_READ_EVENTS ? total - MAX_READ_EVENTS : 0;
              const length = total > MAX_READ_EVENTS ? MAX_READ_EVENTS : total;
              const parsed = eventsFromReadResult(await handle.read(tailStart, length));
              if (parsed) { events = parsed; readOk = true; }
            } else {
              const bounded = await readBoundedTailFromHandle(
                handle as HostSessionHandleLike & { read: NonNullable<HostSessionHandleLike["read"]> },
              );
              if (bounded) { events = bounded.events; total = bounded.total; readOk = true; }
            }
          } else if (typeof handle.readEvents === "function") {
            const start = total !== null && total > MAX_READ_EVENTS ? total - MAX_READ_EVENTS : 0;
            const end = total !== null ? Math.min(start + MAX_READ_EVENTS, Math.max(start, total)) : start + MAX_READ_EVENTS;
            const read = await handle.readEvents(start, end);
            if (Array.isArray(read)) { events = read as readonly Record<string, unknown>[]; readOk = true; }
          } else if (typeof handle.getEvents === "function") {
            const end = total !== null ? Math.min(MAX_READ_EVENTS, total) : MAX_READ_EVENTS;
            const read = await handle.getEvents(0, end);
            if (Array.isArray(read)) { events = read as readonly Record<string, unknown>[]; readOk = true; }
          } else if (Array.isArray(handle.events)) {
            events = handle.events as readonly Record<string, unknown>[]; readOk = true;
          }
          const inferred = inferEventCountFromEvents(events);
          if (inferred !== null && inferred > (total ?? 0)) total = inferred;
          if (events.length > MAX_READ_EVENTS) events = events.slice(-MAX_READ_EVENTS);
          if (readOk) readSucceeded = true;
        } catch {
          events = [];
        }
      }
    }
    if (events.length === 0 && services.sessionQuery && typeof services.sessionQuery.observeSession === "function") {
      attempted = true;
      try {
        observed = (await services.sessionQuery.observeSession(hostSessionId, { projectionMode: "none" })) ?? null;
      } catch {
        observed = null;
      }
      if (observed) {
        try {
          const data = observed.data ?? null;
          total = observationEventCount(observed) ?? total;
          let readOk = false;
          if (data && typeof data.readEvents === "function") {
            const start = total !== null && total > MAX_READ_EVENTS ? total - MAX_READ_EVENTS : 0;
            const end = total !== null ? Math.min(start + MAX_READ_EVENTS, Math.max(start, total)) : start + MAX_READ_EVENTS;
            const read = await data.readEvents(start, end);
            if (Array.isArray(read)) { events = read as readonly Record<string, unknown>[]; readOk = true; }
          }
          if (!readOk && typeof observed.readEvents === "function") {
            const start = total !== null && total > MAX_READ_EVENTS ? total - MAX_READ_EVENTS : 0;
            const end = total !== null ? Math.min(start + MAX_READ_EVENTS, Math.max(start, total)) : start + MAX_READ_EVENTS;
            const read = await observed.readEvents(start, end);
            if (Array.isArray(read)) { events = read as readonly Record<string, unknown>[]; readOk = true; }
          }
          if (!readOk && Array.isArray(observed.events)) {
            events = (observed.events as readonly Record<string, unknown>[]).slice(-MAX_READ_EVENTS); readOk = true;
          }
          const inferred = inferEventCountFromEvents(events);
          if (inferred !== null && inferred > (total ?? 0)) total = inferred;
          if (events.length > MAX_READ_EVENTS) events = events.slice(-MAX_READ_EVENTS);
          if (readOk) readSucceeded = true;
        } catch {
          events = [];
        }
      }
    }
  } finally {
    releaseObservedLease(observed);
    observed = null;
    const closing = handle;
    handle = null;
    if (closing) await closeSessionHandle(closing);
  }
  const readFailed = attempted && !readSucceeded;
  if (events.length === 0) {
    return { eventCount: total ?? events.length, text: "", ...(readFailed ? { readFailed: true } : {}) };
  }
  const tail = events.slice(-MAX_TEXT_EVENTS);
  const lines: string[] = [];
  let used = 0;
  for (const event of tail) {
    const text = extractMessageText(event, 600);
    if (!text) continue;
    const remaining = MAX_TEXT_CHARS - used;
    if (remaining <= 0) break;
    const clipped = text.length > remaining ? `${text.slice(0, Math.max(0, remaining - 1))}…` : text;
    lines.push(clipped);
    used += clipped.length + 1;
  }
  return { eventCount: total ?? events.length, text: lines.join("\n") };
}

export interface DefaultModelResolution {
  readonly selection: { readonly provider: string; readonly model: string } | null;
  readonly reason: string;
  readonly usable: boolean;
}

/** Resolve only the host default model. Never falls back to the first provider/model in the catalog. */
export async function resolveDefaultModel(
  services: Pick<HostServices, "llm" | "agentDefaultModel">,
): Promise<DefaultModelResolution> {
  let selection: { provider: string; model: string } | null = null;
  try {
    const current = services.agentDefaultModel?.currentSelection?.();
    const provider = nonEmpty(current?.provider);
    const model = nonEmpty(current?.model);
    if (provider && model) selection = { provider, model };
  } catch {
    selection = null;
  }
  if (!selection) return { selection: null, reason: "宿主没有提供默认模型", usable: false };
  const llm = services.llm;
  if (!llm || typeof llm.stream !== "function") {
    return { selection, reason: "宿主模型服务暂不可用", usable: false };
  }
  try {
    if (typeof llm.isModelInCatalog === "function") {
      const inCatalog = await llm.isModelInCatalog(selection.provider, selection.model);
      if (inCatalog === false) {
        return { selection, reason: "默认模型不在宿主模型目录中", usable: false };
      }
    } else if (typeof llm.listModels === "function") {
      const models = await llm.listModels(selection.provider);
      if (Array.isArray(models)) {
        const found = models.some((m) => {
          if (typeof m === "string") return m.trim() === selection!.model;
          if (m && typeof m === "object") {
            const rec = m as Record<string, unknown>;
            return (nonEmpty(rec.id) || nonEmpty(rec.model)) === selection!.model;
          }
          return false;
        });
        if (!found) return { selection, reason: "默认模型不在宿主模型目录中", usable: false };
      }
    }
  } catch {
    return { selection, reason: "无法确认默认模型是否可用", usable: false };
  }
  return { selection, reason: "", usable: true };
}

/** Extract a host session id from a prompt assembly context (kept for tests). */
export function promptContextSessionId(context: unknown): string | null {
  return extractHostSessionId(context);
}
