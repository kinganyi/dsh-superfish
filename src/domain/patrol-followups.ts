/**
 * SuperFish v3.1 Pure Domain — Patrol Reminders & Persistent Follow-ups.
 *
 * Patrol stays 100% derived on every read: this module only projects the existing
 * `ProjectDetailView` streams/questions/scope overlaps into stable `PatrolReminder` keys and
 * defines the persistent follow-up state/DTO contracts. Zero node:* / storage / host imports.
 */
import type { ProjectDetailView, ScopeOverlapWarning, StreamView } from "./projects.ts";
import type { ProjectMembershipView } from "./project-governance.ts";

export type PatrolFollowupStatus = "pending" | "urged" | "goal_formed" | "explained" | "closed";
export type PatrolFollowupActiveStatus = Exclude<PatrolFollowupStatus, "closed">;
export const PATROL_FOLLOWUP_ACTIVE_STATUSES: readonly PatrolFollowupActiveStatus[] = [
  "pending",
  "urged",
  "goal_formed",
  "explained",
];
export type PatrolReminderKind = "patrol_alert" | "scope_overlap";
export type PatrolAssigneeRole = "leader" | "pm";
export type PatrolCloseReason = "goal_formed" | "explained_accepted" | "dismissed";
export type PatrolResponseOutcome = "goal_formed" | "no_goal";
export const PATROL_CLOSE_REASONS: readonly PatrolCloseReason[] = [
  "goal_formed",
  "explained_accepted",
  "dismissed",
];

/** Owner-tunable constants (also exported for the UI copy that explains cooldown/limits). */
export const PATROL_URGE_COOLDOWN_MS = 30 * 60 * 1000;
export const PATROL_URGE_WINDOW_MS = 24 * 60 * 60 * 1000;
export const PATROL_URGE_MAX_PER_WINDOW = 3;
export const PATROL_MAX_EXPLANATION_CHARS = 8000;

export interface PatrolAssignee {
  readonly role: PatrolAssigneeRole;
  readonly membershipId: string | null;
  readonly botId: string;
  readonly botName: string;
  readonly sessionUid: string | null;
  readonly hostSessionId: string | null;
}

export interface PatrolReminder {
  readonly reminderKey: string;
  readonly projectId: string;
  readonly kind: PatrolReminderKind;
  /** Stable stream-alert discriminant: blocked_leaves | open_tickets | not_started; null for overlap. */
  readonly alertKind: string | null;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly summary: string;
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly assignee: PatrolAssignee | null;
  readonly activeFollowupId?: string | null;
  readonly activeFollowupStatus?: PatrolFollowupStatus | null;
}

export interface PatrolGoalRef {
  readonly kind: "key_result";
  /** Stored reference id: a KR id when it exists, otherwise the pending KR proposal id. */
  readonly id: string;
  readonly refType: "kr" | "kr_proposal";
  readonly title: string | null;
  readonly status: string | null;
  readonly lifecycle: string | null;
  readonly proposalId: string | null;
  readonly krId: string | null;
}

export interface PatrolUrgeView {
  readonly followupId: string;
  readonly urgeNo: number;
  readonly messageId: string | null;
  readonly actorId: string;
  readonly createdAt: string;
}

export interface PatrolFollowupView {
  readonly followupId: string;
  readonly projectId: string;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly reminderKey: string;
  readonly reminderKind: PatrolReminderKind;
  readonly kind: PatrolReminderKind;
  readonly summary: string;
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly assignee: PatrolAssignee;
  readonly assigneeRole: PatrolAssigneeRole;
  readonly assigneeMembershipId: string | null;
  readonly assigneeBotId: string;
  readonly assigneeBotName: string;
  readonly assigneeSessionUid: string | null;
  readonly roomId: string | null;
  readonly status: PatrolFollowupStatus;
  readonly goalRefKind: "key_result" | null;
  readonly goalRefId: string | null;
  readonly goalRef: PatrolGoalRef | null;
  readonly explanation: string;
  readonly responseByBotId: string | null;
  readonly responseAt: string | null;
  readonly responseMessageId: string | null;
  readonly messageId: string | null;
  readonly threadId: string | null;
  readonly urgeCount: number;
  readonly lastUrgedAt: string | null;
  readonly lastDeliveryStatus: string | null;
  readonly lastError: string | null;
  readonly closeReason: PatrolCloseReason | null;
  readonly closeNote: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedBy: string | null;
  readonly closedAt: string | null;
  readonly urges: readonly PatrolUrgeView[];
}

export interface PatrolFollowupsView {
  readonly projectId: string;
  readonly projectKey: string;
  readonly projectName: string;
  readonly statusFilter: "active" | "all";
  /**
   * Actionable (not closed) derived reminders. A reminder whose `reminderKey` already has a
   * closed follow-up is omitted; closed rows remain in `followups` (status=all) for audit only
   * and are not shown in the patrol panel.
   */
  readonly reminders: readonly PatrolReminder[];
  /** Follow-up rows: active rows for status=active; all rows including closed history for status=all. */
  readonly followups: readonly PatrolFollowupView[];
  /** Number of active (non-closed) follow-up rows; independent of the closed-key reminder filter. */
  readonly activeCount: number;
  readonly generatedAt: string;
}

export interface PatrolFollowupCreateResult {
  readonly followup: PatrolFollowupView;
  readonly reminder: PatrolReminder;
  readonly deduped: boolean;
  readonly message: import("./projects.ts").RoomMessageView | null;
}

export interface PatrolFollowupBatchItem {
  readonly reminderKey: string;
  readonly ok: boolean;
  readonly deduped: boolean;
  readonly followupId: string | null;
  readonly status: PatrolFollowupStatus | null;
  readonly followup: PatrolFollowupView | null;
  readonly streamId: string | null;
  readonly summary: string | null;
  readonly code: string | null;
  readonly message: string | null;
}

export interface PatrolFollowupBatchResult {
  readonly items: readonly PatrolFollowupBatchItem[];
  readonly createdCount: number;
  readonly dedupedCount: number;
  readonly failedCount: number;
}

export interface PatrolRespondResult {
  readonly followup: PatrolFollowupView;
  readonly message: import("./projects.ts").RoomMessageView | null;
  readonly outcome: PatrolResponseOutcome;
}

export interface KeyResultNudgeResult {
  readonly krId: string;
  readonly projectId: string;
  readonly mode: "steering" | "owner_attention";
  readonly recipient: PatrolAssignee & { readonly source: "owner_bot" | "stream_leader" | "pm" } | null;
  readonly messageId: string | null;
  readonly threadId: string | null;
  readonly roomId: string | null;
  readonly message: import("./projects.ts").RoomMessageView | null;
  readonly deliveryStatus: string;
  readonly deliveryDetail: Readonly<Record<string, unknown>>;
  readonly lastError: string | null;
  readonly attention: Readonly<Record<string, unknown>> | null;
}

export interface PatrolFollowupInsertInput {
  readonly followupId: string;
  readonly projectId: string;
  readonly streamId: string | null;
  readonly streamName: string;
  readonly reminderKey: string;
  readonly reminderKind: PatrolReminderKind;
  readonly conditionKey: string;
  readonly summary: string;
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly assigneeRole: PatrolAssigneeRole;
  readonly assigneeMembershipId: string | null;
  readonly assigneeBotId: string;
  readonly assigneeBotName: string;
  readonly assigneeSessionUid: string | null;
  readonly roomId: string | null;
  readonly status?: PatrolFollowupStatus;
  readonly goalRefKind?: "key_result" | null;
  readonly goalRefId?: string | null;
  readonly explanation?: string;
  readonly messageId: string | null;
  readonly threadId: string | null;
  readonly urgeCount: number;
  readonly lastUrgedAt: string | null;
  readonly lastDeliveryStatus?: string | null;
  readonly lastError?: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

// ── Stable reminder projection ────────────────────────────────────────────────

export function normalizeScopeKey(raw: string): string {
  let s = String(raw ?? "").trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  if (s.length > 1 && s.endsWith("/") && !/^[A-Za-z]:\/$/.test(s)) s = s.slice(0, -1);
  return s.toLowerCase();
}

export function buildStreamReminderKey(projectId: string, streamId: string, alertKind: string): string {
  return ["patrol", encodeURIComponent(projectId), encodeURIComponent(streamId), encodeURIComponent(alertKind)].join(":");
}

/**
 * Overlap keys are symmetric and canonical: sorted session pair + sorted normalized scope pair.
 * Copy, counts and array indexes are never part of the key.
 */
export function buildOverlapReminderKey(
  projectId: string,
  sessionA: string,
  sessionB: string,
  scopeA: string,
  scopeB: string,
): string {
  const sessions = [String(sessionA ?? "").trim(), String(sessionB ?? "").trim()].sort();
  const scopes = [normalizeScopeKey(scopeA), normalizeScopeKey(scopeB)].sort();
  return [
    "overlap",
    encodeURIComponent(projectId),
    ...sessions.map((s) => encodeURIComponent(s)),
    ...scopes.map((s) => encodeURIComponent(s)),
  ].join(":");
}

export type StreamAlertKind = "blocked_leaves" | "open_tickets" | "not_started";

export function deriveStreamAlert(
  stream: Pick<StreamView, "status" | "progress">,
  openTickets: number,
): { readonly alertKind: StreamAlertKind; readonly summary: string } | null {
  if (stream.progress.blockedLeaves > 0) {
    return {
      alertKind: "blocked_leaves",
      summary: `存在 ${stream.progress.blockedLeaves} 个阻塞任务节点，建议巡视纠偏`,
    };
  }
  if (openTickets > 0) {
    return { alertKind: "open_tickets", summary: `有 ${openTickets} 条执行提问待响应` };
  }
  if (stream.status === "active" && stream.progress.state === "not_started") {
    return { alertKind: "not_started", summary: "尚未同步时间线任务树" };
  }
  return null;
}

function membershipToAssignee(m: ProjectMembershipView): PatrolAssignee {
  return {
    role: m.role === "leader" ? "leader" : "pm",
    membershipId: m.membershipId,
    botId: m.botId,
    botName: m.botName,
    sessionUid: m.sessionUid,
    hostSessionId: m.hostSessionId,
  };
}

function sessionCount(p: ProjectMembershipView): number {
  return p.sessionUid && p.sessionStatus !== "closed" && p.sessionStatus !== "lost" ? 1 : 0;
}

function pickMembership(candidates: readonly ProjectMembershipView[]): ProjectMembershipView | null {
  if (candidates.length === 0) return null;
  return [...candidates].sort((a, b) => {
    const sess = sessionCount(b) - sessionCount(a);
    if (sess !== 0) return sess;
    return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0;
  })[0]!;
}

/** Active PM membership (session-bound preferred); falls back to the project's default PM bot. */
export function resolvePmAssignee(detail: ProjectDetailView): PatrolAssignee | null {
  const memberships = (detail.memberships ?? []).filter((m) => m.status === "active" && m.role === "pm");
  const picked = pickMembership(memberships);
  if (picked) return membershipToAssignee(picked);
  const defaultBotId = detail.project.defaultBotId;
  if (defaultBotId) {
    return {
      role: "pm",
      membershipId: null,
      botId: defaultBotId,
      botName: detail.project.defaultBotName ?? defaultBotId,
      sessionUid: null,
      hostSessionId: null,
    };
  }
  return null;
}

/** Only an ACTIVE leader membership for this exact stream counts (sf_streams mirror is not authority). */
export function resolveLeaderAssignee(detail: ProjectDetailView, streamId: string | null): PatrolAssignee | null {
  if (!streamId) return null;
  const memberships = (detail.memberships ?? []).filter(
    (m) => m.status === "active" && m.role === "leader" && m.streamId === streamId,
  );
  const picked = pickMembership(memberships);
  return picked ? membershipToAssignee(picked) : null;
}

function overlapsFor(detail: ProjectDetailView): readonly ScopeOverlapWarning[] {
  return Array.isArray(detail.scopeOverlaps) ? detail.scopeOverlaps : [];
}

/** Pure projection of a ProjectDetailView into stable reminders. Never mutates detail. */
export function buildPatrolReminders(detail: ProjectDetailView): PatrolReminder[] {
  const projectId = detail.project.projectId;
  const pm = resolvePmAssignee(detail);
  const out: PatrolReminder[] = [];
  for (const s of detail.streams) {
    const openTickets = detail.questionTickets.filter(
      (t) =>
        t.streamId === s.streamId
        && (t.status === "routed_to_leader" || t.status === "escalated_to_pm" || t.status === "awaiting_human"),
    ).length;
    const alert = deriveStreamAlert(s, openTickets);
    if (!alert) continue;
    const leader = resolveLeaderAssignee(detail, s.streamId);
    out.push({
      reminderKey: buildStreamReminderKey(projectId, s.streamId, alert.alertKind),
      projectId,
      kind: "patrol_alert",
      alertKind: alert.alertKind,
      streamId: s.streamId,
      streamName: s.name,
      summary: alert.summary,
      snapshot: {
        streamId: s.streamId,
        streamName: s.name,
        alertKind: alert.alertKind,
        alert: alert.summary,
        openTickets,
        blockedLeaves: s.progress.blockedLeaves,
        progressState: s.progress.state,
        totalLeaves: s.progress.totalLeaves,
        doneLeaves: s.progress.doneLeaves,
        activeLeaves: s.progress.activeLeaves,
        sessionCount: s.sessionCount,
        weight: s.progressWeight,
      },
      assignee: leader ?? pm,
      activeFollowupId: null,
      activeFollowupStatus: null,
    });
  }

  for (const ov of overlapsFor(detail)) {
    const reminderKey = buildOverlapReminderKey(projectId, ov.sessionA, ov.sessionB, ov.scopeA, ov.scopeB);
    const metaOf = (uid: string): Record<string, unknown> => {
      const sess = detail.sessions.find((s) => s.sessionUid === uid);
      const pres = detail.presence.find((p) => p.sessionUid === uid);
      return {
        sessionUid: uid,
        botId: sess?.botId ?? pres?.botId ?? null,
        botName: pres?.botName ?? null,
        streamId: sess?.streamId ?? null,
      };
    };
    out.push({
      reminderKey,
      projectId,
      kind: "scope_overlap",
      alertKind: null,
      streamId: null,
      streamName: null,
      summary: `写面冲突：${ov.reason || `会话 ${ov.sessionA} 与 ${ov.sessionB} 的写域重叠`}`,
      snapshot: {
        sessionA: ov.sessionA,
        sessionB: ov.sessionB,
        scopeA: ov.scopeA,
        scopeB: ov.scopeB,
        reason: ov.reason,
        sessionAInfo: metaOf(ov.sessionA),
        sessionBInfo: metaOf(ov.sessionB),
      },
      // Write-scope conflicts / missing-leader reminders are routed to PM (never pretend the leader was nudged).
      assignee: pm,
      activeFollowupId: null,
      activeFollowupStatus: null,
    });
  }
  return out;
}

// ── Close reason / explanation normalization ────────────────────────────────

export function normalizeCloseReason(
  rawReason: unknown,
  rawNote: unknown,
): { readonly ok: true; readonly reason: PatrolCloseReason; readonly note: string } | { readonly ok: false; readonly code: string; readonly message: string } {
  const reason = typeof rawReason === "string" ? rawReason.trim() : "";
  const note = typeof rawNote === "string" ? rawNote.trim() : "";
  if (!reason) return { ok: false, code: "CLOSE_REASON_REQUIRED", message: "关闭催办项必须填写理由（goal_formed | explained_accepted | dismissed 或文字理由）" };
  if ((PATROL_CLOSE_REASONS as readonly string[]).includes(reason)) {
    return { ok: true, reason: reason as PatrolCloseReason, note };
  }
  // Owner may close without a response by supplying a free-text reason: stored as dismissed + close note.
  return { ok: true, reason: "dismissed", note: note ? `${reason} — ${note}` : reason };
}

export function normalizeExplanation(raw: unknown): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly code: string; readonly message: string } {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { ok: false, code: "EXPLANATION_REQUIRED", message: "outcome=no_goal 必须填写非空 explanation，说明为何当前没有这方面目标" };
  if (text.length > PATROL_MAX_EXPLANATION_CHARS) {
    return { ok: false, code: "EXPLANATION_TOO_LONG", message: `explanation 超过 ${PATROL_MAX_EXPLANATION_CHARS} 字符上限` };
  }
  return { ok: true, text };
}

/** Extracts `goalRef` id from `{kind,id}`, a bare string, or top-level `krId`. */
export function extractGoalRefId(rawGoalRef: unknown, rawKrId?: unknown): string | null {
  if (typeof rawGoalRef === "string" && rawGoalRef.trim()) return rawGoalRef.trim();
  if (rawGoalRef && typeof rawGoalRef === "object" && !Array.isArray(rawGoalRef)) {
    const obj = rawGoalRef as Record<string, unknown>;
    for (const key of ["id", "krId", "proposalId", "ref"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
  }
  if (typeof rawKrId === "string" && rawKrId.trim()) return rawKrId.trim();
  return null;
}

export function cooldownRemainingMs(lastUrgedAt: string | null, nowMs: number, cooldownMs: number = PATROL_URGE_COOLDOWN_MS): number {
  if (!lastUrgedAt) return 0;
  const last = Date.parse(lastUrgedAt);
  if (!Number.isFinite(last)) return 0;
  return Math.max(0, last + cooldownMs - nowMs);
}

export function countUrgesInWindow(urgeTimes: readonly string[], nowMs: number, windowMs: number = PATROL_URGE_WINDOW_MS): number {
  const from = nowMs - windowMs;
  let n = 0;
  for (const ts of urgeTimes) {
    const t = Date.parse(ts);
    if (Number.isFinite(t) && t > from) n += 1;
  }
  return n;
}
