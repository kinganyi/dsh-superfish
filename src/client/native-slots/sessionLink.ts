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

let uidCache: Map<string, Promise<string | null>> | null = null;
let contextCache: Map<string, Promise<ContextCardData>> | null = null;

/** Resolve the host session id to a SuperFish session uid (cached, null when not bound). */
export async function resolveNativeSessionUid(hostSessionId: string): Promise<string | null> {
  if (!hostSessionId) return null;
  if (!uidCache) uidCache = new Map();
  let pending = uidCache.get(hostSessionId);
  if (!pending) {
    pending = findRailSessionUidByHostSession(hostSessionId).catch(() => null);
    uidCache.set(hostSessionId, pending);
  }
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
  let pending = contextCache.get(sessionUid);
  if (!pending) {
    pending = sample2FetchJson<ContextCardData>(sample2ContextCardUrl(SAMPLE2_API_BASE, sessionUid));
    contextCache.set(sessionUid, pending);
  }
  try {
    const data = await pending;
    if (!data || typeof data !== "object") throw new Error("empty context card");
    return { sessionUid, data };
  } catch (error) {
    contextCache.delete(sessionUid);
    throw error;
  }
}

/** Map the real context-card partner rows to the ForwardDialog peer shape. */
export function toForwardDialogPeers(data: ContextCardData): readonly ForwardDialogPeer[] {
  const rows = Array.isArray(data.peers) ? data.peers : [];
  return rows
    .filter((row) => row && typeof row.botId === "string" && typeof row.name === "string")
    .map((row) => ({
      botId: row.botId,
      name: row.name,
      ...(typeof row.sessionUid === "string" && row.sessionUid ? { sessionUid: row.sessionUid } : {}),
      deviceLabel: [row.deviceLabel, row.agentLabel].filter((part) => typeof part === "string" && part.length > 0).join(" · "),
    }));
}

/** Test-only cache reset (module-level caches survive between jsdom cases otherwise). */
export function resetNativeSessionLinkCache(): void {
  uidCache = null;
  contextCache = null;
}
