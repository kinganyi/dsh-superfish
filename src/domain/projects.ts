/**
 * M1 Domain Core — Projects, Goals, Streams, Sessions, Rooms & Diffs.
 * Pure TypeScript (ZERO node:sqlite / @deepseek-ai/* imports).
 */
import type { TimelineMeasure } from "./timeline.ts";
import type { GoalProposalView, ProjectMembershipView } from "./project-governance.ts";
import type {
  KrDeliverableSpec,
  KrDeliveryKind,
  KrDeliveryView,
  KrLifecycle,
  KrProposalView,
} from "./kr-governance.ts";
import { isSameOrSubPathKey, normalizePathKey } from "./path-utils.ts";

export interface ProjectRootView {
  readonly rootId: string;
  readonly projectId: string;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly path: string;
  readonly label: string;
  readonly addedBy: string;
  readonly createdAt: string;
  /** v3.1: `workspace` (cwd binding) or `artifacts` (evidence root: Owner-configured extra dir or materialized session workspace). */
  readonly purpose: "workspace" | "artifacts";
}

export interface ProjectKeyResultView {
  readonly krId: string;
  readonly projectId: string;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly title: string;
  readonly acceptance: string;
  /** Legacy read-only compatibility status; never written by new APIs, never drives completion. */
  readonly status: "pending" | "in_progress" | "at_risk" | "achieved";
  readonly ownerBotId: string | null;
  readonly ownerBotName: string | null;
  /** Legacy read-only compatibility percentage; never written by new APIs. */
  readonly progressPct: number;
  readonly updatedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  // ── v3.1 KR governance (authoritative lifecycle & Owner-approved definition) ──
  readonly lifecycle: KrLifecycle;
  readonly version: number;
  readonly deliverable: string;
  readonly visibleOutcome: string;
  readonly deliverableSpec: KrDeliverableSpec;
  readonly requiredKinds: readonly KrDeliveryKind[];
  readonly minValidDeliveries: number;
  readonly approvedBy: string | null;
  readonly approvedAt: string | null;
  readonly achievedBy: string | null;
  readonly achievedAt: string | null;
  readonly dueAt: string | null;
  readonly sourceProposalId: string | null;
  readonly retiredBy: string | null;
  readonly retiredAt: string | null;
  readonly openProposalCount: number;
  readonly pendingDeliveryCount: number;
  readonly validDeliveryCount: number;
  readonly latestDeliveryAt: string | null;
}

export interface QuestionOptionSpec {
  readonly label: string;
  readonly description?: string;
}

export interface QuestionItemSpec {
  readonly id: string;
  readonly question: string;
  readonly header?: string;
  readonly options?: readonly QuestionOptionSpec[];
  readonly multiSelect?: boolean;
}

export interface QuestionAnswerItem {
  readonly id: string;
  readonly selected: readonly string[];
  readonly custom?: string;
}

export function validateAndNormalizeAnswers(
  questions: readonly QuestionItemSpec[],
  provided: readonly QuestionAnswerItem[],
):
  | { readonly ok: true; readonly answers: readonly QuestionAnswerItem[] }
  | { readonly ok: false; readonly code: "INCOMPLETE_ANSWERS"; readonly message: string } {
  if (!Array.isArray(questions) || questions.length === 0) {
    return {
      ok: false,
      code: "INCOMPLETE_ANSWERS",
      message: "必须完整回答全部问题（缺失或无效题号：工单无有效问题），系统严禁替人合成默认答复",
    };
  }
  if (!Array.isArray(provided) || provided.length === 0) {
    const missing = questions.map((q) => q.id).join("、");
    return {
      ok: false,
      code: "INCOMPLETE_ANSWERS",
      message: `必须完整回答全部问题（缺失或无效题号：${missing}），系统严禁替人合成默认答复`,
    };
  }

  const validIds = new Set(questions.map((q) => q.id));
  const byId = new Map<string, QuestionAnswerItem>();
  const invalidReasons: string[] = [];

  for (const ans of provided) {
    const id = typeof ans?.id === "string" ? ans.id.trim() : "";
    if (!id || !validIds.has(id)) {
      invalidReasons.push(`未知题号:${id || "<空>"}`);
      continue;
    }
    if (byId.has(id)) {
      invalidReasons.push(`重复题号:${id}`);
      continue;
    }
    byId.set(id, ans);
  }

  const normalized: QuestionAnswerItem[] = [];
  for (const q of questions) {
    const found = byId.get(q.id);
    if (!found) {
      invalidReasons.push(`缺失:${q.id}`);
      continue;
    }
    const selected = Array.isArray(found.selected)
      ? found.selected.map((s) => String(s).trim()).filter((s) => s.length > 0)
      : [];
    const custom = typeof found.custom === "string" ? found.custom.trim() : "";
    if (selected.length === 0 && custom.length === 0) {
      invalidReasons.push(`未作答:${q.id}`);
      continue;
    }
    normalized.push({
      id: q.id,
      selected,
      ...(custom.length > 0 ? { custom } : {}),
    });
  }

  if (invalidReasons.length > 0) {
    return {
      ok: false,
      code: "INCOMPLETE_ANSWERS",
      message: `必须完整回答全部问题（缺失或无效题号：${invalidReasons.join("、")}），系统严禁替人合成默认答复`,
    };
  }

  return { ok: true, answers: normalized };
}

export type QuestionTicketStatus =
  | "routed_to_leader"
  | "escalated_to_pm"
  | "awaiting_human"
  | "answered"
  | "aborted"
  | "timed_out";

export interface QuestionTicketView {
  readonly ticketId: string;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly sourceSessionUid: string | null;
  readonly sourceHostSessionId: string;
  readonly sourceBotId: string | null;
  readonly sourceBotName: string | null;
  readonly leaderBotId: string | null;
  readonly leaderBotName: string | null;
  readonly leaderSessionUid: string | null;
  readonly dshCallId: string | null;
  readonly questions: readonly QuestionItemSpec[];
  readonly status: QuestionTicketStatus;
  readonly handledByKind: string | null;
  readonly handledById: string | null;
  readonly leaderContext: string;
  readonly recommendation: string;
  readonly answers: readonly QuestionAnswerItem[] | null;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export interface ProjectPatrolReport {
  readonly projectId: string;
  readonly projectName: string;
  readonly overallProgress: HonestProgress;
  readonly streams: ReadonlyArray<{
    readonly streamId: string;
    readonly name: string;
    readonly leaderBotName: string | null;
    readonly weight: number | null;
    readonly progress: HonestProgress;
    readonly sessionCount: number;
    readonly openTickets: number;
    readonly alert: string | null;
  }>;
  readonly awaitingHumanTickets: number;
  readonly routedLeaderTickets: number;
  readonly keyResultsSummary: {
    readonly total: number;
    readonly achieved: number;
    readonly atRisk: number;
    readonly legacyUnreviewed?: number;
    readonly pendingAcceptance?: number;
  };
}

export interface StreamView {
  readonly streamId: string;
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly status: "active" | "archived";
  readonly leaderBotId: string | null;
  readonly leaderBotName: string | null;
  readonly leaderSessionUid: string | null;
  readonly progressWeight: number | null;
  readonly weightUpdatedAt: string | null;
  readonly weightUpdatedBy: string | null;
  readonly sessionCount: number;
  readonly progress: HonestProgress;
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
  /**
   * v3.1 P1-1: why a session was closed (`role_provision_failed`, `membership_rebound`, ...).
   * A closed row with a role-retirement reason is a local tombstone used by host sync / cwd
   * auto-match guards (see domain/role-retirement.ts).
   */
  readonly closeReason?: string | null;
  /**
   * v2.8 会话身份分级：宿主可见性镜像（DSH 侧栏已归档 / 空壳会话）。
   * 仅根会话会被 `syncExistingHostSessions` 写入；默认读路径已按此过滤，
   * 字段暴露用于同步逻辑与诊断，不要求 UI 消费。
   */
  readonly hostArchived?: boolean;
  readonly hostBlank?: boolean;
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
  readonly state?: "working" | "idle" | "ended";
  readonly lastActivityAt: string;
  readonly updatedAt: string;
  readonly sessionStatus?: SessionView["status"];
  readonly lastSeenAt?: string | null;
  readonly sessionTitle?: string | null;
  readonly cwd?: string | null;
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

export type RoomMessageDeliveryStatus =
  | "recorded"
  | "pending"
  /** Host accepted the prompt into the target Session inbox; turn outcome not confirmed yet. */
  | "queued"
  | "delivered"
  | "partial"
  | "skipped"
  | "failed"
  /** Target Session cannot respond (no model selected / model unavailable / run failed on model). */
  | "unavailable";

/** One image attached to a steering-room message (stored as a JSON array in `attachments_json`). */
export interface RoomMessageAttachment {
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  readonly size: number;
  readonly dataUrl: string;
}

/**
 * Where a steering message can be reopened in the DSH conversation view.
 * - `sender`: the original session that emitted a bot/system message (`sessionUid` → host id).
 * - `recipient`: an owner-message delivery target (`deliveryDetail.targets[].hostSessionId`).
 * `hostSessionId` is ALWAYS a DSH host session id — never the internal `sessionUid`.
 */
export interface RoomSessionLinkView {
  readonly relation: "sender" | "recipient";
  readonly hostSessionId: string | null;
  readonly sessionUid?: string | null;
  readonly label: string;
  readonly botId?: string | null;
  readonly archived?: boolean;
  readonly available: boolean;
  readonly unavailableReason?: "archived" | "missing" | "unavailable";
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
  /** Data-URL images attached to this message; always an array (`[]` when none). */
  readonly attachments: readonly RoomMessageAttachment[];
  readonly threadId: string | null;
  readonly hopCount: number;
  readonly mentions: readonly string[];
  readonly deliveryStatus: RoomMessageDeliveryStatus;
  readonly deliveryDetail: Record<string, unknown>;
  readonly createdAt: string;
  /** Optional (additive): resolved "go to conversation" links; old clients ignore this field. */
  readonly sessionLinks?: readonly RoomSessionLinkView[];
}

export interface HonestProgress {
  readonly state: "not_started" | "in_progress" | "done";
  readonly label: string;
  readonly fraction: number | null;
  readonly totalLeaves: number;
  readonly doneLeaves: number;
  readonly activeLeaves: number;
  readonly blockedLeaves: number;
  /** Additive (IN-2026-12-31-026): weight-normalized progress of started active streams only; null when none or on fallback. */
  readonly startedFraction?: number | null;
  /** Additive (IN-2026-12-31-026): active streams with state="not_started" or fraction===null (archived excluded). */
  readonly unstartedCount?: number;
}

export interface ProjectSummaryView {
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly type: "code" | "content" | "ops" | "mixed";
  readonly contentKind: "video" | "article" | null;
  readonly status: "active" | "paused" | "archived";
  readonly rootPath: string | null;
  readonly roots: readonly ProjectRootView[];
  readonly defaultBotId: string | null;
  readonly defaultBotName: string | null;
  readonly leaderQuestionIntercept: boolean;
  readonly streamCount: number;
  readonly activeSessionCount: number;
  readonly docCount: number;
  readonly keyResultCount: number;
  readonly openHumanQuestions: number;
  readonly progress: HonestProgress;
  readonly updatedAt: string;
}

export interface UpdateProjectInput {
  readonly name?: string;
  readonly type?: "code" | "content" | "ops" | "mixed";
  readonly contentKind?: "video" | "article" | null;
  readonly status?: "active" | "paused" | "archived";
}

export interface DeleteProjectImpact {
  readonly detachedSessions: number;
  readonly removedStreams: number;
  readonly detachedDocs: number;
  readonly removedRoots: number;
  readonly removedKeyResults: number;
  readonly removedKrDeliveries?: number;
  readonly removedKrProposals?: number;
  readonly removedStationTasks?: number;
  readonly archivedRooms: number;
  readonly detachedTickets: number;
}

export interface DeleteProjectResult extends DeleteProjectImpact {
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
}

export interface ProjectDetailView {
  readonly project: ProjectSummaryView;
  readonly goalDoc: (DocRecordView & {
    readonly content: string;
    readonly versions: readonly DocRecordView[];
  }) | null;
  readonly roots: readonly ProjectRootView[];
  readonly keyResults: readonly ProjectKeyResultView[];
  readonly streams: readonly StreamView[];
  readonly docs: readonly DocRecordView[];
  readonly sessions: readonly SessionView[];
  readonly timelines: readonly TimelineLinkView[];
  readonly presence: readonly PresenceView[];
  readonly scopeOverlaps: readonly ScopeOverlapWarning[];
  readonly rooms: readonly RoomView[];
  readonly steeringRoom: RoomView | null;
  readonly questionTickets: readonly QuestionTicketView[];
  readonly memberships?: readonly ProjectMembershipView[];
  readonly goalProposals?: readonly GoalProposalView[];
  /** v3.1: pending/decided KR definition proposals (newest first). */
  readonly krProposals?: readonly KrProposalView[];
  /** v3.1: all delivery evidence rows for the project (history preserved, newest first). */
  readonly krDeliveries?: readonly KrDeliveryView[];
  /** v3.1: roots with purpose='artifacts' — Owner-configured artifacts dirs plus materialized session workspaces. */
  readonly artifactRoots?: readonly ProjectRootView[];
}

export interface DiffLine {
  readonly kind: "same" | "add" | "remove";
  readonly text: string;
}

/**
 * Pure cross-platform path normalization (handles Windows drive case & slashes without `node:fs`).
 * Delegates to the single canonical implementation in `./path-utils.ts`.
 */
export function normalizePathString(raw: string): string {
  return normalizePathKey(raw);
}

/**
 * Matches a session `cwd` against project `root_path` bindings using longest-prefix win.
 * @deprecated Prefer `matchProjectRootByCwd` (multi-root + stream-level binding). Retained for backward compatibility.
 */
export function matchProjectByCwd(
  projects: ReadonlyArray<{ readonly projectId: string; readonly rootPath: string | null }>,
  cwd: string | null | undefined,
): string | null {
  const matched = matchProjectRootByCwd(
    projects.map((p) => ({ projectId: p.projectId, path: p.rootPath })),
    cwd,
  );
  return matched ? matched.projectId : null;
}

/**
 * Honest project progress aggregation:
 * - Zero timeline leaves → `not_started` (`"— 尚未启动"`), never a misleading `0%`.
 * - Leaves exist but none is done and none is active (e.g. an all-pending tree) → also
 *   `not_started` with `fraction: null`; those leaves stay in the secondary leaf counts but
 *   never enter the started-only main percentage denominator.
 */
export function computeHonestProgress(
  timelines: ReadonlyArray<{ readonly metrics: TimelineMeasure | null }>,
): HonestProgress {
  let totalLeaves = 0;
  let doneLeaves = 0;
  let activeLeaves = 0;
  let blockedLeaves = 0;
  let leafWeightedSum = 0;
  let treeMeanSum = 0;
  let treeCount = 0;

  for (const t of timelines) {
    if (!t.metrics || t.metrics.totalLeaves === 0) continue;
    const leaves = Number.isFinite(t.metrics.totalLeaves) && t.metrics.totalLeaves > 0 ? t.metrics.totalLeaves : 0;
    if (leaves === 0) continue;
    const prog = Number.isFinite(t.metrics.progress) ? Math.max(0, Math.min(1, t.metrics.progress)) : 0;
    totalLeaves += leaves;
    doneLeaves += t.metrics.parts.done.leaves;
    activeLeaves += t.metrics.parts.active.leaves;
    blockedLeaves += t.metrics.parts.blocked.leaves;
    leafWeightedSum += prog * leaves;
    treeMeanSum += prog;
    treeCount += 1;
  }

  if (totalLeaves === 0 || treeCount === 0 || (doneLeaves === 0 && activeLeaves === 0)) {
    return {
      state: "not_started",
      label: "— 尚未启动",
      fraction: null,
      totalLeaves,
      doneLeaves,
      activeLeaves,
      blockedLeaves,
    };
  }

  const rawFraction = totalLeaves > 0 ? leafWeightedSum / totalLeaves : treeMeanSum / treeCount;
  const fraction = Math.max(0, Math.min(1, rawFraction));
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
 * Auto-derives a clean internal key from any human-readable project/stream name
 * so humans NEVER have to invent English machine keys.
 */
export function deriveProjectKey(name: string, suffixSeed?: string): string {
  const trimmed = name.trim();
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  let hash = 2166136261;
  const src = `${trimmed}#${suffixSeed ?? ""}`;
  for (let i = 0; i < src.length; i += 1) {
    hash ^= src.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const shortHash = (hash >>> 0).toString(36).padStart(5, "0").slice(0, 7);
  const hasNonAscii = /[^\x20-\x7e]/.test(trimmed);
  if (ascii.length >= 2) {
    if (hasNonAscii || ascii.length < 4 || (suffixSeed && suffixSeed.trim().length > 0)) {
      return `${ascii.slice(0, 21)}-${shortHash.slice(0, 6)}`;
    }
    return ascii;
  }
  return `p-${shortHash}`;
}

/**
 * Matches a session `cwd` against multi-directory `sf_project_roots` using longest-prefix win.
 * Returns BOTH `projectId` AND optional `streamId` when a directory is bound directly to a stream!
 */
export function matchProjectRootByCwd(
  roots: ReadonlyArray<{ readonly projectId: string; readonly streamId?: string | null; readonly path: string | null }>,
  cwd: string | null | undefined,
): { readonly projectId: string; readonly streamId: string | null } | null {
  if (!cwd || cwd.trim().length === 0) return null;
  const normCwd = normalizePathString(cwd);
  if (!normCwd) return null;

  let best: { readonly projectId: string; readonly streamId: string | null } | null = null;
  let bestLen = -1;
  for (const r of roots) {
    if (!r.path) continue;
    const normRoot = normalizePathKey(r.path);
    if (!normRoot) continue;
    if (isSameOrSubPathKey(normCwd, normRoot) && normRoot.length > bestLen) {
      bestLen = normRoot.length;
      best = { projectId: r.projectId, streamId: r.streamId ?? null };
    }
  }
  return best;
}

/**
 * Two-level Stream -> Project weighted progress rollup (strictly display/reporting).
 * Each active stream rolls up its own sessions' timeline trees, then active streams combine
 * via display weights (`progressWeight ?? 1`). Falls back to direct project timelines if
 * streams have no assigned sessions yet; returns honest `— 尚未启动` if 0 active leaves.
 */
export function computeWeightedStreamProgress(
  streams: ReadonlyArray<{
    readonly status: "active" | "archived";
    readonly progressWeight: number | null;
    readonly progress: HonestProgress;
  }>,
  fallbackTimelines: ReadonlyArray<{ readonly metrics: TimelineMeasure | null }>,
): HonestProgress {
  const activeStreams = streams.filter((s) => s.status === "active");
  const startedStreams = activeStreams.filter((s) => s.progress.state !== "not_started" && s.progress.fraction !== null);
  const unstartedCount = activeStreams.filter(
    (s) => s.progress.state === "not_started" || s.progress.fraction === null,
  ).length;

  if (startedStreams.length === 0) {
    return { ...computeHonestProgress(fallbackTimelines), startedFraction: null, unstartedCount };
  }

  let totalWeight = 0;
  let weightedFraction = 0;
  let totalLeaves = 0;
  let doneLeaves = 0;
  let activeLeaves = 0;
  let blockedLeaves = 0;

  for (const s of activeStreams) {
    const w = s.progressWeight !== null && s.progressWeight > 0 ? s.progressWeight : 1;
    totalWeight += w;
    weightedFraction += w * (s.progress.fraction ?? 0);
    totalLeaves += s.progress.totalLeaves;
    doneLeaves += s.progress.doneLeaves;
    activeLeaves += s.progress.activeLeaves;
    blockedLeaves += s.progress.blockedLeaves;
  }

  let startedWeight = 0;
  let startedWeightedFraction = 0;
  for (const s of startedStreams) {
    const w = s.progressWeight !== null && s.progressWeight > 0 ? s.progressWeight : 1;
    startedWeight += w;
    startedWeightedFraction += w * (s.progress.fraction ?? 0);
  }

  if (totalLeaves === 0 || totalWeight <= 0) {
    return { ...computeHonestProgress(fallbackTimelines), startedFraction: null, unstartedCount };
  }

  const startedFraction =
    startedWeight > 0 ? Math.max(0, Math.min(1, startedWeightedFraction / startedWeight)) : null;
  const fraction = Math.max(0, Math.min(1, weightedFraction / totalWeight));
  const pct = Math.round(fraction * 100);
  if (doneLeaves === totalLeaves && activeStreams.every((s) => s.progress.state === "done")) {
    return {
      state: "done",
      label: `100%（${doneLeaves}/${totalLeaves}）`,
      fraction: 1,
      totalLeaves,
      doneLeaves,
      activeLeaves,
      blockedLeaves,
      startedFraction,
      unstartedCount,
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
    startedFraction,
    unstartedCount,
  };
}

/**
 * Pure LCS line diff for comparing document versions (e.g. Goal v6 vs v7).
 */
export function computeLineDiff(beforeText: string, afterText: string): readonly DiffLine[] {
  const a = beforeText.replace(/\r\n/g, "\n").split("\n");
  const b = afterText.replace(/\r\n/g, "\n").split("\n");

  // Strip common prefix and suffix first for O(N) fast-path and truthful large-doc diffs
  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen += 1;
  }
  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const prefixLines: DiffLine[] = a.slice(0, prefixLen).map((text) => ({ kind: "same", text }));
  const suffixLines: DiffLine[] =
    suffixLen > 0 ? a.slice(a.length - suffixLen).map((text) => ({ kind: "same", text })) : [];
  const midA = a.slice(prefixLen, a.length - suffixLen);
  const midB = b.slice(prefixLen, b.length - suffixLen);
  const m = midA.length;
  const n = midB.length;

  if (m === 0 && n === 0) return [...prefixLines, ...suffixLines];

  // Guard very large docs (> 1500 lines) with linear prefix/suffix fallback
  if (m * n > 2_000_000) {
    const out: DiffLine[] = [...prefixLines];
    for (const line of midA) out.push({ kind: "remove", text: line });
    for (const line of midB) out.push({ kind: "add", text: line });
    out.push(...suffixLines);
    return out;
  }

  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j -= 1) {
      row[j] = midA[i] === midB[j] ? nextRow[j + 1]! + 1 : Math.max(nextRow[j]!, row[j + 1]!);
    }
  }

  const out: DiffLine[] = [...prefixLines];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (midA[i] === midB[j]) {
      out.push({ kind: "same", text: midA[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: "remove", text: midA[i]! });
      i += 1;
    } else {
      out.push({ kind: "add", text: midB[j]! });
      j += 1;
    }
  }
  while (i < m) {
    out.push({ kind: "remove", text: midA[i]! });
    i += 1;
  }
  while (j < n) {
    out.push({ kind: "add", text: midB[j]! });
    j += 1;
  }
  out.push(...suffixLines);
  return out;
}
