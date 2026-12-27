/**
 * Host session id -> SuperFish session uid resolution shared by the native-slot adapters.
 *
 * The host's slot props carry a host `sessionId`, while the sample-2 context-card API reads a
 * SuperFish session uid. `findRailSessionUidByHostSession` walks the real n1 project session
 * bindings; when no binding exists the caller shows a neutral "not bound" state and never
 * falls back to the sample defaults.
 */
import { findRailSessionUidByHostSession } from "../sidebar-rail/client.ts";
import { SAMPLE2_API_BASE, sample2ContextCardUrl, sample2FetchJson } from "../forward/sample2-client.ts";
import type { ContextCardData, ForwardDialogPeer } from "../surface-dsh/sample2-types.ts";

export interface NativeSessionLink {
  readonly sessionUid: string;
  readonly data: ContextCardData;
}

/** W4 M2 FE Y1: short TTL so a re-bind / workline switch cannot leave an old context forever. */
export const NATIVE_SESSION_LINK_CACHE_TTL_MS = 15_000;

interface TimedEntry<T> {
  readonly value: Promise<T>;
  readonly expiresAt: number;
}

let uidCache: Map<string, TimedEntry<string | null>> | null = null;
let contextCache: Map<string, TimedEntry<NativeSessionLink | null>> | null = null;

function freshEntry<T>(map: Map<string, TimedEntry<T>> | null, key: string): TimedEntry<T> | undefined {
  if (!map) return undefined;
  const entry = map.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    map.delete(key);
    return undefined;
  }
  return entry;
}

/** Resolve the host session id to a SuperFish session uid (cached, null when not bound). */
export async function resolveNativeSessionUid(hostSessionId: string): Promise<string | null> {
  if (!hostSessionId) return null;
  if (!uidCache) uidCache = new Map();
  const hit = freshEntry(uidCache, hostSessionId);
  if (hit) {
    try {
      return await hit.value;
    } catch {
      uidCache.delete(hostSessionId);
    }
  }
  const pending = findRailSessionUidByHostSession(hostSessionId).catch(() => null);
  uidCache.set(hostSessionId, { value: pending, expiresAt: Date.now() + NATIVE_SESSION_LINK_CACHE_TTL_MS });
  try {
    const value = await pending;
    if (!value) uidCache.delete(hostSessionId);
    return value;
  } catch {
    return null;
  }
}

/**
 * Load the real context card for a host session id. Returns null when the session is not
 * bound to a SuperFish project; throws when the bound session's context card could not load.
 */
export async function loadNativeContextCard(hostSessionId: string): Promise<NativeSessionLink | null> {
  const sessionUid = await resolveNativeSessionUid(hostSessionId);
  if (!sessionUid) return null;
  if (!contextCache) contextCache = new Map();
  const hit = freshEntry(contextCache, hostSessionId);
  if (hit) {
    try {
      return await hit.value;
    } catch (error) {
      contextCache.delete(hostSessionId);
      throw error;
    }
  }
  const pending = sample2FetchJson<ContextCardData>(sample2ContextCardUrl(SAMPLE2_API_BASE, sessionUid)).then((data) => {
    if (!data || typeof data !== "object") throw new Error("empty context card");
    // W4 M2 FE O2: a real host session with no project binding is an explicit unbound state, not a card.
    if ((data as unknown as { unbound?: unknown }).unbound === true) return null;
    return { sessionUid, data } as NativeSessionLink;
  });
  contextCache.set(hostSessionId, { value: pending, expiresAt: Date.now() + NATIVE_SESSION_LINK_CACHE_TTL_MS });
  try {
    return await pending;
  } catch (error) {
    contextCache.delete(hostSessionId);
    throw error;
  }
}

/** W4 M2 FE Y1: drop one host session's caches after a rebind / successful forward / workline switch. */
export function invalidateNativeSessionLinkCache(hostSessionId?: string): void {
  if (!hostSessionId) {
    uidCache = null;
    contextCache = null;
    return;
  }
  uidCache?.delete(hostSessionId);
  contextCache?.delete(hostSessionId);
}

/** Read the real sf_projects.project_id carried by the N1 context card (null when absent). */
export function contextCardProjectId(data: ContextCardData): string | null {
  const value = (data as unknown as { projectId?: unknown }).projectId;
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export type ForwardDialogPeerWithHost = ForwardDialogPeer & { readonly hostSessionId?: string };

/** Map the real context-card partner rows to the ForwardDialog peer shape. */
export function toForwardDialogPeers(data: ContextCardData): readonly ForwardDialogPeerWithHost[] {
  const rows = Array.isArray(data.peers) ? data.peers : [];
  return rows
    .filter((row) => row && typeof row.botId === "string" && typeof row.name === "string")
    .map((row) => {
      const hostSessionId = (row as unknown as { hostSessionId?: unknown }).hostSessionId;
      return {
        botId: row.botId,
        name: row.name,
        ...(typeof row.sessionUid === "string" && row.sessionUid ? { sessionUid: row.sessionUid } : {}),
        ...(typeof hostSessionId === "string" && hostSessionId ? { hostSessionId } : {}),
        deviceLabel: [row.deviceLabel, row.agentLabel].filter((part) => typeof part === "string" && part.length > 0).join(" · "),
      };
    });
}

/** Test-only cache reset (module-level caches survive between jsdom cases otherwise). */
export function resetNativeSessionLinkCache(): void {
  uidCache = null;
  contextCache = null;
}
