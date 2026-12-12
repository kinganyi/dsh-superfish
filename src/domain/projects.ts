/**
 * M1 Domain Core — Projects, Goals, Streams, Sessions, Rooms & Diffs.
 * Pure TypeScript (ZERO node:sqlite / @deepseek-ai/* imports).
 */
import type { TimelineMeasure } from "./timeline.ts";

export interface StreamView {
  readonly streamId: string;
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly status: "active" | "archived";
  readonly progressWeight: number | null;
  readonly weightUpdatedAt: string | null;
  readonly weightUpdatedBy: string | null;
  readonly createdAt: string;
}

export interface DocRecordView {
  readonly docId: string;
  readonly projectId: string | null;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly path: string;
  readonly title: string;
  readonly kind: string;
  readonly version: number;
  readonly sha256: string;
  readonly status: "active" | "removed";
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DocVersionItem {
  readonly versionId: string;
  readonly docId: string;
  readonly version: number;
  readonly path: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly author: string;
  readonly note: string;
  readonly createdAt: string;
}

export interface TimelineLinkView {
  readonly linkId: string;
  readonly dshSessionId: string;
  readonly sessionUid: string | null;
  readonly dshTreeId: string;
  readonly treeTitle: string;
  readonly treeUpdatedAt: string | null;
  readonly metrics: TimelineMeasure | null;
  readonly syncedAt: string;
}

export interface SessionView {
  readonly sessionUid: string;
  readonly host: string;
  readonly sessionId: string;
  readonly botId: string;
  readonly botName: string;
  readonly projectId: string | null;
  readonly projectKey: string | null;
  readonly streamId: string | null;
  readonly parentSessionUid: string | null;
  readonly cwd: string | null;
  readonly title: string | null;
  readonly status: "opening" | "active" | "idle" | "closed" | "lost";
  readonly timelineSummary: TimelineMeasure | null;
  readonly openedAt: string;
  readonly lastSeenAt: string | null;
  readonly closedAt: string | null;
}

export interface PresenceView {
  readonly sessionUid: string;
  readonly hostSessionId: string;
  readonly projectId: string | null;
  readonly botId: string;
  readonly botName: string;
  readonly writeScopes: readonly string[];
  readonly activeFiles: readonly string[];
  readonly status: "active" | "idle" | "ended";
  readonly lastActivityAt: string;
  readonly updatedAt: string;
}

export interface ScopeOverlapWarning {
  readonly sessionA: string;
  readonly sessionB: string;
  readonly scopeA: string;
  readonly scopeB: string;
  readonly reason: string;
}

export interface RoomView {
  readonly roomId: string;
  readonly projectId: string | null;
  readonly name: string;
  readonly topic: string;
  readonly status: "active" | "archived";
  readonly messageCount: number;
  readonly lastMessageAt: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface RoomMessageView {
  readonly messageId: string;
  readonly roomId: string;
  readonly sessionUid: string | null;
  readonly botId: string | null;
  readonly botName: string | null;
  readonly actor: string;
  readonly kind: "broadcast" | "handoff" | "status" | "decision";
  readonly body: string;
  readonly refs: readonly string[];
  readonly createdAt: string;
}

export interface HonestProgress {
  readonly state: "not_started" | "in_progress" | "done";
  readonly label: string;
  readonly fraction: number | null;
  readonly totalLeaves: number;
  readonly doneLeaves: number;
  readonly activeLeaves: number;
  readonly blockedLeaves: number;
}

export interface ProjectSummaryView {
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly type: "code" | "content" | "ops" | "mixed";
  readonly contentKind: "video" | "article" | null;
  readonly status: "active" | "paused" | "archived";
  readonly rootPath: string | null;
  readonly defaultBotId: string | null;
  readonly streamCount: number;
  readonly activeSessionCount: number;
  readonly docCount: number;
  readonly progress: HonestProgress;
  readonly updatedAt: string;
}

export interface ProjectDetailView {
  readonly project: ProjectSummaryView;
  readonly goalDoc: (DocRecordView & {
    readonly content: string;
    readonly versions: readonly DocRecordView[];
  }) | null;
  readonly streams: readonly StreamView[];
  readonly docs: readonly DocRecordView[];
  readonly sessions: readonly SessionView[];
  readonly timelines: readonly TimelineLinkView[];
  readonly presence: readonly PresenceView[];
  readonly scopeOverlaps: readonly ScopeOverlapWarning[];
  readonly rooms: readonly RoomView[];
}

export interface DiffLine {
  readonly kind: "same" | "add" | "remove";
  readonly text: string;
}

/**
 * Pure cross-platform path normalization (handles Windows drive case & slashes without `node:fs`).
 */
export function normalizePathString(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (trimmed.length === 0) return "";
  // Collapse duplicate slashes except leading UNC `//`
  const collapsed = trimmed.startsWith("//")
    ? `//${trimmed.slice(2).replace(/\/+/g, "/")}`
    : trimmed.replace(/\/+/g, "/");
  // Drop trailing slash except root `/` or `c:/`
  const withoutTrailing =
    collapsed.length > 1 && !/^[A-Za-z]:\/$/.test(collapsed)
      ? collapsed.replace(/\/+$/, "")
      : collapsed;
  // Normalize Windows drive letter to lowercase for deterministic matching
  if (/^[A-Za-z]:/.test(withoutTrailing)) {
    return withoutTrailing.toLowerCase();
  }
  return withoutTrailing;
}

/**
 * Matches a session `cwd` against project `root_path` bindings using longest-prefix win.
 */
export function matchProjectByCwd(
  projects: ReadonlyArray<{ readonly projectId: string; readonly rootPath: string | null }>,
  cwd: string | null | undefined,
): string | null {
  if (!cwd || cwd.trim().length === 0) return null;
  const normCwd = normalizePathString(cwd);
  if (!normCwd) return null;

  let bestId: string | null = null;
  let bestLen = -1;
  for (const p of projects) {
    if (!p.rootPath) continue;
    const normRoot = normalizePathString(p.rootPath);
    if (!normRoot) continue;
    const exact = normCwd === normRoot;
    const child = normCwd.startsWith(normRoot.endsWith("/") ? normRoot : `${normRoot}/`);
    if ((exact || child) && normRoot.length > bestLen) {
      bestLen = normRoot.length;
      bestId = p.projectId;
    }
  }
  return bestId;
}

/**
 * Honest project progress aggregation:
 * When zero timeline leaves exist, returns `not_started` (`"— 尚未启动"`) — NEVER a misleading `0%`.
 */
export function computeHonestProgress(
  timelines: ReadonlyArray<{ readonly metrics: TimelineMeasure | null }>,
): HonestProgress {
  let totalLeaves = 0;
  let doneLeaves = 0;
  let activeLeaves = 0;
  let blockedLeaves = 0;
  let weightedSum = 0;
  let treeCount = 0;

  for (const t of timelines) {
    if (!t.metrics || t.metrics.totalLeaves === 0) continue;
    totalLeaves += t.metrics.totalLeaves;
    doneLeaves += t.metrics.parts.done.leaves;
    activeLeaves += t.metrics.parts.active.leaves;
    blockedLeaves += t.metrics.parts.blocked.leaves;
    weightedSum += t.metrics.progress;
    treeCount += 1;
  }

  if (totalLeaves === 0 || treeCount === 0) {
    return {
      state: "not_started",
      label: "— 尚未启动",
      fraction: null,
      totalLeaves: 0,
      doneLeaves: 0,
      activeLeaves: 0,
      blockedLeaves: 0,
    };
  }

  const fraction = Math.max(0, Math.min(1, weightedSum / treeCount));
  const pct = Math.round(fraction * 100);
  if (doneLeaves === totalLeaves) {
    return {
      state: "done",
      label: `100%（${doneLeaves}/${totalLeaves}）`,
      fraction: 1,
      totalLeaves,
      doneLeaves,
      activeLeaves,
      blockedLeaves,
    };
  }
  return {
    state: "in_progress",
    label: `${pct}%（${doneLeaves}/${totalLeaves}）`,
    fraction,
    totalLeaves,
    doneLeaves,
    activeLeaves,
    blockedLeaves,
  };
}

/**
 * Pure LCS line diff for comparing document versions (e.g. Goal v6 vs v7).
 */
export function computeLineDiff(beforeText: string, afterText: string): readonly DiffLine[] {
  const a = beforeText.replace(/\r\n/g, "\n").split("\n");
  const b = afterText.replace(/\r\n/g, "\n").split("\n");
  const m = a.length;
  const n = b.length;

  // Guard very large docs (> 1500 lines) with linear prefix/suffix fallback
  if (m * n > 2_000_000) {
    const out: DiffLine[] = [];
    for (const line of a) out.push({ kind: "remove", text: line });
    for (const line of b) out.push({ kind: "add", text: line });
    return out;
  }

  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j -= 1) {
      row[j] = a[i] === b[j] ? nextRow[j + 1]! + 1 : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "remove", text: a[i]! });
      i += 1;
    } else {
      out.push({ kind: "add", text: b[j]! });
      j += 1;
    }
  }
  while (i < m) {
    out.push({ kind: "remove", text: a[i]! });
    i += 1;
  }
  while (j < n) {
    out.push({ kind: "add", text: b[j]! });
    j += 1;
  }
  return out;
}
