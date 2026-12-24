/**
 * 样板 1 不可变状态转换纯函数：货架聚合、会话工作线迁移、批注局部合并、验收/退回同步。
 * 所有写后状态都从接口返回对象局部即时合并，杜绝陈旧缓存。
 */
import type {
  Annotation,
  CompareSummary,
  KrCard,
  ProjectOverview,
  SessionRef,
  WorkStream,
} from "../delivery/types.ts";

/** 聚合全部非移除 KR：优先读可选货架字段，再合并流内挂接与 pendingItems，按 krId 去重。 */
export function resolveShelfItems(overview: ProjectOverview): KrCard[] {
  const candidates: KrCard[] = [];
  const pushAll = (arr: readonly KrCard[] | undefined): void => {
    if (!Array.isArray(arr)) return;
    for (const kr of arr) {
      if (kr && typeof kr.krId === "string" && kr.status !== "removed") candidates.push(kr);
    }
  };
  pushAll(overview.shelfItems);
  pushAll(overview.allItems);
  pushAll(overview.krs);
  if (Array.isArray(overview.streams)) {
    for (const stream of overview.streams) {
      pushAll(stream.krs);
      pushAll(stream.items);
    }
  }
  pushAll(overview.pendingItems);

  const byId = new Map<string, KrCard>();
  for (const kr of candidates) {
    const prev = byId.get(kr.krId);
    // 合并同 krId 卡片信息：后出现的补充字段，状态以非 removed 的最新非空值为准
    if (!prev) {
      byId.set(kr.krId, kr);
    } else {
      byId.set(kr.krId, {
        ...prev,
        ...kr,
        versions: kr.versions?.length ? kr.versions : prev.versions,
        annotationCount: typeof kr.annotationCount === "number" ? kr.annotationCount : prev.annotationCount,
      });
    }
  }
  return [...byId.values()];
}

export function initialPendingIds(overview: ProjectOverview): string[] {
  if (!Array.isArray(overview.pendingItems)) return [];
  return overview.pendingItems
    .filter((k) => k && k.status !== "removed" && (k.status === "pending_acceptance" || !k.status))
    .map((k) => k.krId);
}

/** 按 id 合并单条批注：已存在则原位替换，否则追加；保证不重复。 */
export function mergeAnnotation(list: readonly Annotation[], next: Annotation): Annotation[] {
  const idx = list.findIndex((a) => a.annotationId === next.annotationId);
  if (idx === -1) return [...list, next];
  const copy = [...list];
  copy[idx] = next;
  return copy;
}

export function applyVerdictToCompare(
  compare: CompareSummary | null | undefined,
  updated: Annotation,
): CompareSummary | null | undefined {
  if (!compare) return compare;
  const verdict = updated.verifiedByOwner ? "confirmed" : updated.ownerVerdict ?? "rejected";
  const items = compare.items.map((item) =>
    item.annotationId === updated.annotationId
      ? {
          ...item,
          verifiedByOwner: updated.verifiedByOwner === true,
          ...(verdict === "confirmed" ? { ownerVerdict: "confirmed" as const } : { ownerVerdict: "rejected" as const }),
        }
      : item,
  );
  return { ...compare, items };
}

export function withUpdatedVersion(
  kr: KrCard,
  version: KrCard["versions"][number],
  makeCurrent: boolean,
): KrCard {
  const versions = kr.versions.some((v) => v.versionId === version.versionId)
    ? kr.versions.map((v) => (v.versionId === version.versionId ? version : v))
    : [...kr.versions, version];
  return {
    ...kr,
    versions,
    currentVersionId: makeCurrent ? version.versionId : kr.currentVersionId,
  };
}

/** 不可变地把会话迁移到目标工作线，仅修改 `streamId`，标题与角色等字段完全保留。 */
export function moveSessionToStream(
  streams: readonly WorkStream[],
  sessionId: string,
  targetStreamId: string,
): { streams: WorkStream[]; moved: SessionRef | null } {
  let foundSession: SessionRef | undefined;
  const without = streams.map((stream) => {
    const hit = stream.sessions.find((s) => s.sessionUid === sessionId);
    if (hit && !foundSession) foundSession = hit;
    const filtered = stream.sessions.filter((s) => s.sessionUid !== sessionId);
    return {
      ...stream,
      sessions: filtered,
      sessionCount: stream.sessionCount - (stream.sessions.length - filtered.length),
    };
  });
  const foundRef = foundSession as SessionRef | undefined;
  if (!foundRef) return { streams: [...streams], moved: null };
  const movedSession: SessionRef = { ...foundRef, streamId: targetStreamId };
  const next = without.map((stream) =>
    stream.streamId === targetStreamId
      ? {
          ...stream,
          sessions: [...stream.sessions, movedSession],
          sessionCount: stream.sessionCount + 1,
        }
      : stream,
  );
  return { streams: next, moved: movedSession };
}

export function isPendingCard(kr: KrCard): boolean {
  return kr.status === "pending_acceptance";
}

export function statusLabel(status: KrCard["status"]): string {
  switch (status) {
    case "pending_acceptance":
      return "待验收";
    case "accepted":
      return "已验收";
    case "rejected":
      return "退回修改";
    case "delivered":
      return "已交付";
    case "removed":
      return "已移除";
    default:
      return status;
  }
}

export function kindLabel(kind: KrCard["kind"]): string {
  switch (kind) {
    case "video":
      return "视频";
    case "xlsx":
      return "表格";
    case "markdown":
      return "文档";
    case "image":
      return "图片";
    case "zip_pdf":
      return "资料包 / PDF";
    case "archive":
      return "压缩包";
    default:
      return "成果";
  }
}
