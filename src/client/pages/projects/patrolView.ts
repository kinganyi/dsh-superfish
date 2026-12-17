/**
 * Patrol reminders & follow-up presentation helpers for `PatrolFollowupsPanel`.
 *
 * Pure display logic only (no React, no fetch): status vocabulary, assignee labels,
 * delivery/status copy, goalRef presentation and the reminder ↔ follow-up join.
 * All types are type-only aliases exported from `src/client/api.ts`.
 */
import type {
  PatrolAssigneeDto,
  PatrolAssigneeRoleDto,
  PatrolCloseReasonDto,
  PatrolFollowupDto,
  PatrolFollowupStatusDto,
  PatrolFollowupsViewDto,
  PatrolGoalRefDto,
  PatrolReminderDto,
} from "../../api.ts";

export type PatrolBadgeTone = "neutral" | "accent" | "ok" | "warn" | "danger";

export interface PatrolStatusMeta {
  readonly label: string;
  readonly tone: PatrolBadgeTone;
  readonly hint: string;
}

/** Mirrors `PatrolFollowupStatus`; `closed` rows only appear in the closed-history list. */
export const PATROL_STATUS_META: Readonly<Record<PatrolFollowupStatusDto, PatrolStatusMeta>> = {
  pending: {
    label: "待发送",
    tone: "warn",
    hint: "催办消息尚未确认送达负责人，可再次催办重试（注意冷却与次数上限）。",
  },
  urged: {
    label: "已催办",
    tone: "accent",
    hint: "已向负责人发出催办，等待其提交目标或说明。",
  },
  goal_formed: {
    label: "已形成目标·待你认可",
    tone: "ok",
    hint: "负责人已提交目标草案。请到「关键成果管理」审阅并认可，随后关闭本待办。",
  },
  explained: {
    label: "已说明·待你确认",
    tone: "warn",
    hint: "负责人已说明暂无目标的原因。请阅读说明后选择关闭原因并关闭待办。",
  },
  closed: { label: "已关闭", tone: "neutral", hint: "待办已关闭，不再催办。" },
};

export function patrolStatusMeta(status: string | null | undefined): PatrolStatusMeta {
  return (
    PATROL_STATUS_META[status as PatrolFollowupStatusDto] ?? {
      label: status || "未知状态",
      tone: "neutral",
      hint: "",
    }
  );
}

export const PATROL_KIND_META: Readonly<Record<string, { readonly label: string; readonly tone: PatrolBadgeTone }>> = {
  patrol_alert: { label: "巡检提醒", tone: "warn" },
  scope_overlap: { label: "范围重叠", tone: "danger" },
};

export function patrolKindMeta(kind: string | null | undefined): { readonly label: string; readonly tone: PatrolBadgeTone } {
  return PATROL_KIND_META[kind ?? ""] ?? { label: kind || "巡检提醒", tone: "warn" };
}

export const PATROL_CLOSE_REASON_LABELS: Readonly<Record<PatrolCloseReasonDto, string>> = {
  goal_formed: "目标已形成",
  explained_accepted: "接受说明",
  dismissed: "其他原因",
};

export const PATROL_CLOSE_REASON_OPTIONS: readonly {
  readonly value: PatrolCloseReasonDto;
  readonly label: string;
}[] = [
  { value: "goal_formed", label: PATROL_CLOSE_REASON_LABELS.goal_formed },
  { value: "explained_accepted", label: PATROL_CLOSE_REASON_LABELS.explained_accepted },
  { value: "dismissed", label: PATROL_CLOSE_REASON_LABELS.dismissed },
];

export function closeReasonLabel(reason: string | null | undefined): string {
  if (!reason) return "—";
  return PATROL_CLOSE_REASON_LABELS[reason as PatrolCloseReasonDto] ?? reason;
}

/** Preselect the reason matching what the leader already did. */
export function defaultCloseReason(status: PatrolFollowupStatusDto | null | undefined): PatrolCloseReasonDto {
  if (status === "goal_formed") return "goal_formed";
  if (status === "explained") return "explained_accepted";
  return "dismissed";
}

/** UI copy mirroring PATROL_URGE_COOLDOWN_MS / PATROL_URGE_WINDOW_MS / PATROL_URGE_MAX_PER_WINDOW. */
export const PATROL_URGE_POLICY_TEXT = "30 分钟内不可重复催办，24 小时内最多催办 3 次（含首次）";

const DELIVERY_STATUS_LABELS: Readonly<Record<string, string>> = {
  pending: "待投递（等待回执）",
  queued: "已入队待投递",
  delivered: "已送达",
  partial: "部分送达",
  recorded: "仅留痕（未唤醒负责人会话）",
  skipped: "已跳过",
  failed: "投递失败",
};

export function deliveryStatusLabel(status: string | null | undefined): string {
  if (!status) return "暂无投递回执";
  return DELIVERY_STATUS_LABELS[status] ?? status;
}

export function roleLabel(role: PatrolAssigneeRoleDto | null | undefined): string {
  if (role === "leader") return "负责人";
  if (role === "pm") return "项目级 PM";
  return "未指派";
}

export function assigneeLabel(
  assignee: Pick<PatrolAssigneeDto, "role" | "botName"> | null | undefined,
): string {
  if (!assignee) return "暂无负责人";
  const role = roleLabel(assignee.role);
  const name = (assignee.botName ?? "").trim();
  return name ? `${role} · ${name}` : role;
}

export function followupAssigneeLabel(followup: PatrolFollowupDto): string {
  return assigneeLabel(followup.assignee ?? { role: followup.assigneeRole, botName: followup.assigneeBotName });
}

export function formatPatrolTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function shortPatrolText(text: string | null | undefined, max = 48): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? `${clean.slice(0, Math.max(1, max - 1))}…` : clean;
}

const GOAL_STATUS_LABELS: Readonly<Record<string, string>> = {
  active: "推进中",
  achieved: "已达成",
  rework: "需返工",
  retired: "已退役",
  legacy_unreviewed: "历史待补审",
  pending_acceptance: "待验收",
  proposed: "草案待认可",
  approved: "已认可",
  rejected: "已驳回",
  superseded: "已被取代",
  withdrawn: "已撤回",
};

export function patrolGoalStatusLabel(status: string | null | undefined): string {
  if (!status) return "";
  return GOAL_STATUS_LABELS[status] ?? status;
}

export interface PatrolGoalRefDisplay {
  readonly title: string;
  readonly badge: string;
  readonly badgeTone: PatrolBadgeTone;
  readonly detail: string;
  readonly isProposal: boolean;
  /** Whether the referenced target is awaiting approval, effective, or void (rejected/superseded/withdrawn). */
  readonly phase: "pending" | "effective" | "void";
  /** Short Chinese state word used to compose the follow-up badge from the live goalRef. */
  readonly stateLabel: string;
}

export function patrolGoalRefDisplay(goalRef: PatrolGoalRefDto | null | undefined): PatrolGoalRefDisplay | null {
  if (!goalRef) return null;
  const title = (goalRef.title ?? "").trim();
  if (goalRef.refType === "kr_proposal") {
    const status = (goalRef.status ?? "").trim();
    // A proposal that already produced a formal KR reports its lifecycle (live backend view).
    if (goalRef.lifecycle) return krGoalRefDisplay(title, goalRef.lifecycle, true);
    switch (status) {
      case "proposed":
        return {
          title: title || "（未命名目标草案）",
          badge: "目标草案 · 待你认可",
          badgeTone: "accent",
          detail: "目标草案已提交，等待你认可。可前往「关键成果管理」查看并认可。",
          isProposal: true,
          phase: "pending",
          stateLabel: "待你认可",
        };
      case "approved":
        return {
          title: title || "（未命名目标草案）",
          badge: "目标草案 · 已认可",
          badgeTone: "ok",
          detail: "该目标草案已获你认可并形成正式关键成果，无需再次认可；可前往「关键成果管理」查看后续交付与验收。",
          isProposal: true,
          phase: "effective",
          stateLabel: "已认可",
        };
      case "rejected":
        return {
          title: title || "（未命名目标草案）",
          badge: "目标未生效 · 已驳回",
          badgeTone: "danger",
          detail: "该目标草案已被你驳回，未生效；如需继续推进，请让负责人重新提议。",
          isProposal: true,
          phase: "void",
          stateLabel: "已驳回",
        };
      case "superseded":
        return {
          title: title || "（未命名目标草案）",
          badge: "目标未生效 · 已被替代",
          badgeTone: "neutral",
          detail: "该目标草案已被更新的提案替代，未生效；请以最新提案为准。",
          isProposal: true,
          phase: "void",
          stateLabel: "已被替代",
        };
      case "withdrawn":
        return {
          title: title || "（未命名目标草案）",
          badge: "目标未生效 · 已撤回",
          badgeTone: "neutral",
          detail: "该目标草案已被撤回，未生效；如需继续推进，请让负责人重新提议。",
          isProposal: true,
          phase: "void",
          stateLabel: "已撤回",
        };
      default: {
        const state = patrolGoalStatusLabel(status);
        return {
          title: title || "（未命名目标草案）",
          badge: "目标草案 · 状态待确认",
          badgeTone: "neutral",
          detail: `目标草案当前状态：${state || "未知"}。请前往「关键成果管理」核对最新状态。`,
          isProposal: true,
          phase: "pending",
          stateLabel: state || "待确认",
        };
      }
    }
  }
  return krGoalRefDisplay(title, goalRef.lifecycle ?? goalRef.status ?? "", false);
}

function krGoalRefDisplay(title: string, lifecycle: string, isProposal: boolean): PatrolGoalRefDisplay {
  const state = patrolGoalStatusLabel(lifecycle);
  const effective = lifecycle === "active" || lifecycle === "pending_acceptance" || lifecycle === "achieved" || lifecycle === "rework";
  const meta: Readonly<Record<string, { readonly badge: string; readonly tone: PatrolBadgeTone; readonly hint: string }>> = {
    active: { badge: "关键成果 · 推进中", tone: "ok", hint: "已形成正式关键成果，等待负责人提交交付证据。" },
    pending_acceptance: { badge: "关键成果 · 待验收", tone: "warn", hint: "已形成正式关键成果，已有交付证据等待你验收。" },
    achieved: { badge: "关键成果 · 已达成", tone: "ok", hint: "已形成正式关键成果并经验收达成。" },
    rework: { badge: "关键成果 · 需返工", tone: "danger", hint: "已形成正式关键成果，交付证据被退回，等待返工后重新提交。" },
    retired: { badge: "关键成果 · 已退役", tone: "neutral", hint: "该关键成果已退役，不计正式达成；如需继续可由 Owner 重新开启。" },
    legacy_unreviewed: { badge: "关键成果 · 历史待补审", tone: "warn", hint: "旧版 KR 尚未经 Owner 补审，不计正式达成；请到关键成果管理补审。" },
  };
  const known = meta[lifecycle];
  const voided = lifecycle === "rejected" || lifecycle === "superseded" || lifecycle === "withdrawn";
  const awaiting = lifecycle === "proposed" || lifecycle === "" || lifecycle === "legacy_unreviewed";
  return {
    title: title || (isProposal ? "（未命名目标草案）" : "（未命名关键成果）"),
    badge: known?.badge ?? (isProposal ? `目标草案 · ${state || "状态待确认"}` : "关键成果"),
    badgeTone: known?.tone ?? (isProposal && lifecycle ? "ok" : "neutral"),
    detail: known?.hint ?? (isProposal ? `目标草案当前状态：${state || "未知"}。` : `已关联关键成果${state ? `（${state}）` : ""}。`),
    isProposal,
    phase: effective ? "effective" : voided ? "void" : awaiting ? "pending" : "effective",
    stateLabel: state || (isProposal ? "待确认" : "关键成果"),
  };
}

/**
 * Follow-up badge derived from BOTH the stored follow-up status and the live `goalRef`.
 * A `goal_formed` follow-up whose proposal was rejected/superseded/withdrawn (or whose KR
 * was approved/active/pending_acceptance/achieved) must never keep saying 「待你认可」.
 */
export function patrolFollowupStatusMeta(
  status: PatrolFollowupStatusDto | string | null | undefined,
  goalRef?: PatrolGoalRefDto | null,
): PatrolStatusMeta {
  const base = patrolStatusMeta(status);
  if (status !== "goal_formed" || !goalRef) return base;
  const goal = patrolGoalRefDisplay(goalRef);
  if (!goal) return base;
  if (goal.phase === "pending") {
    if (goal.stateLabel === "待你认可") return base;
    return {
      label: `${goal.isProposal ? "目标草案" : "关键成果"} · ${goal.stateLabel}`,
      tone: goal.badgeTone === "danger" ? "danger" : goal.badgeTone === "warn" ? "warn" : "neutral",
      hint: `${goal.detail} 确认处理结果后可关闭本待办。`,
    };
  }
  if (goal.phase === "effective") {
    return {
      label: `已形成目标 · ${goal.stateLabel}`,
      tone: goal.badgeTone === "danger" ? "danger" : goal.badgeTone === "warn" ? "warn" : "ok",
      hint: `${goal.detail} 确认处理结果后可关闭本待办。`,
    };
  }
  return {
    label: `目标未生效 · ${goal.stateLabel}`,
    tone: goal.badgeTone === "danger" ? "danger" : "neutral",
    hint: `${goal.detail} 本待办可由你关闭；如需推进请让负责人重新提议。`,
  };
}

export interface PatrolReminderRow {
  readonly reminder: PatrolReminderDto;
  /** Non-closed follow-up linked to this reminder when its detail row is present in the view. */
  readonly followup: PatrolFollowupDto | null;
  /** Active status even when the detail row is missing (fallback to the reminder projection). */
  readonly activeStatus: PatrolFollowupStatusDto | null;
  readonly activeFollowupId: string | null;
}

/** Reminder keys that already have a closed follow-up; those reminders must never render as actionable. */
export function closedPatrolReminderKeys(view: PatrolFollowupsViewDto): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const followup of view.followups) {
    if (followup.status === "closed") keys.add(followup.reminderKey);
  }
  return keys;
}

/**
 * Defensive filter for stale/cached payloads from older backends: a reminder whose key has any
 * closed follow-up is suppressed. The backend already omits these from `view.reminders`.
 */
export function visiblePatrolReminders(view: PatrolFollowupsViewDto): readonly PatrolReminderDto[] {
  const closedKeys = closedPatrolReminderKeys(view);
  return closedKeys.size === 0 ? view.reminders : view.reminders.filter((r) => !closedKeys.has(r.reminderKey));
}

/** Join derived reminders to their active follow-up (by `activeFollowupId`, falling back to `reminderKey`). */
export function buildPatrolRows(view: PatrolFollowupsViewDto): readonly PatrolReminderRow[] {
  const byId = new Map<string, PatrolFollowupDto>();
  const activeByKey = new Map<string, PatrolFollowupDto>();
  for (const followup of view.followups) {
    byId.set(followup.followupId, followup);
    if (followup.status !== "closed" && !activeByKey.has(followup.reminderKey)) {
      activeByKey.set(followup.reminderKey, followup);
    }
  }
  return visiblePatrolReminders(view).map((reminder) => {
    const linked = reminder.activeFollowupId ? byId.get(reminder.activeFollowupId) ?? null : null;
    const followup = (linked && linked.status !== "closed" ? linked : null) ?? activeByKey.get(reminder.reminderKey) ?? null;
    const projected = reminder.activeFollowupStatus ?? null;
    const status = followup?.status ?? (projected !== "closed" ? projected : null);
    const followupId = followup?.followupId ?? reminder.activeFollowupId ?? null;
    return {
      reminder,
      followup,
      activeStatus: status === "closed" ? null : status,
      activeFollowupId: status ? followupId : null,
    };
  });
}

/** Active follow-ups whose reminder is no longer derived (alert condition cleared) — still closable by the Owner. */
export function selectOrphanActiveFollowups(view: PatrolFollowupsViewDto): readonly PatrolFollowupDto[] {
  const reminderKeys = new Set(visiblePatrolReminders(view).map((r) => r.reminderKey));
  return view.followups.filter((f) => f.status !== "closed" && !reminderKeys.has(f.reminderKey));
}

/** Closed follow-ups, newest-first order kept from the server view. */
export function selectClosedFollowups(view: PatrolFollowupsViewDto): readonly PatrolFollowupDto[] {
  return view.followups.filter((f) => f.status === "closed");
}

export interface PatrolSummaryCounts {
  readonly activeCount: number;
  readonly reminderCount: number;
  readonly closedCount: number;
  readonly unfollowedCount: number;
}

export function summarizePatrolView(view: PatrolFollowupsViewDto): PatrolSummaryCounts {
  const reminders = visiblePatrolReminders(view);
  return {
    activeCount: view.activeCount,
    reminderCount: reminders.length,
    closedCount: view.followups.filter((f) => f.status === "closed").length,
    unfollowedCount: reminders.filter((r) => !r.activeFollowupId).length,
  };
}
