/**
 * 宿主实时会话/归档快照的只读桥（用于「转到会话」目标列表交叉核对）。
 *
 * 宿主 DSH 客户端已把真实会话列表与工作区归档集合暴露为快照 store：
 *   ctx.get('sessions').list.getSnapshot()   -> { phase, ids, byId }
 *   ctx.get('workspaces').list.getSnapshot() -> { archivedSessionIds }
 * 仅当会话列表 `phase === 'ready'` 时才把该列表当作权威成员表；否则只应用归档集合，
 * 避免把尚未加载完成的空列表误判成「所有会话都无效」。未注册时返回空快照，
 * 过滤器继续依赖 /sessions 行自身字段。
 */
import type { ForwardLiveHostSnapshot } from "./sessionForwardModel.ts";

type ServiceGetter = (name: string) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function readSnapshot(store: unknown): unknown {
  if (typeof store === "function") {
    try {
      return (store as () => unknown)();
    } catch {
      return undefined;
    }
  }
  if (isRecord(store) && typeof store.getSnapshot === "function") {
    try {
      return (store.getSnapshot as () => unknown)();
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : value === null || value === undefined ? "" : String(value).trim();
}

export function readForwardLiveHostSnapshot(getService: ServiceGetter | null): ForwardLiveHostSnapshot {
  if (!getService) return { archivedIds: [], listed: null };

  let workspacesService: unknown;
  let sessionsService: unknown;
  try {
    workspacesService = getService("workspaces");
  } catch {
    workspacesService = undefined;
  }
  try {
    sessionsService = getService("sessions");
  } catch {
    sessionsService = undefined;
  }

  const archived = new Set<string>();
  const workspacesSnapshot = readSnapshot(isRecord(workspacesService) ? workspacesService.list : undefined);
  if (isRecord(workspacesSnapshot) && Array.isArray(workspacesSnapshot.archivedSessionIds)) {
    for (const raw of workspacesSnapshot.archivedSessionIds) {
      const id = str(raw);
      if (id) archived.add(id);
    }
  }

  let listed: ForwardLiveHostSnapshot["listed"] = null;
  const sessionsSnapshot = readSnapshot(isRecord(sessionsService) ? sessionsService.list : undefined);
  if (
    isRecord(sessionsSnapshot)
    && sessionsSnapshot.phase === "ready"
    && Array.isArray(sessionsSnapshot.ids)
    && isRecord(sessionsSnapshot.byId)
  ) {
    const byId = sessionsSnapshot.byId;
    const out: Array<{
      readonly id: string;
      readonly title: string;
      readonly blank: boolean;
      readonly origin: string;
      readonly parentId: string;
    }> = [];
    const seen = new Set<string>();
    for (const rawId of sessionsSnapshot.ids) {
      const id = str(rawId);
      if (!id || seen.has(id)) continue;
      const row = byId[id];
      if (!isRecord(row)) continue;
      seen.add(id);
      out.push({
        id,
        title: str(row.title),
        blank: row.blank === true,
        origin: str(row.origin),
        parentId: str(row.parentId ?? row.parentSessionId),
      });
    }
    listed = out;
  }

  return { archivedIds: [...archived], listed };
}

let activeGetter: ServiceGetter | null = null;
let activeToken: object | null = null;

/** 由 registerNativeSlots 在客户端插件注册时接入 ctx；返回只清自己这代的幂等 disposer。 */
export function setForwardHostSessionContext(ctx: unknown): () => void {
  const token = {};
  const rawGet = isRecord(ctx) ? ctx.get : undefined;
  activeToken = token;
  activeGetter = typeof rawGet === "function"
    ? (name: string) => (rawGet as (this: unknown, n: string) => unknown).call(ctx, name)
    : null;
  let cleared = false;
  return () => {
    if (cleared) return;
    cleared = true;
    if (activeToken === token) {
      activeToken = null;
      activeGetter = null;
    }
  };
}

export function getForwardLiveHostSnapshot(): ForwardLiveHostSnapshot {
  try {
    return readForwardLiveHostSnapshot(activeGetter);
  } catch {
    return { archivedIds: [], listed: null };
  }
}
