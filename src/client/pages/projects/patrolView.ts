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
}

export function patrolGoalRefDisplay(goalRef: PatrolGoalRefDto | null | undefined): PatrolGoalRefDisplay | null {
  if (!goalRef) return null;
  const title = (goalRef.title ?? "").trim();
  if (goalRef.refType === "kr_proposal") {
    const state = patrolGoalStatusLabel(goalRef.status);
    return {
      title: title || "（未命名目标草案）",
      badge: "目标草案",
      badgeTone: "accent",
      detail: `目标草案已提交，待你认可${state ? `（${state}）` : ""}。可前往「关键成果管理」查看并认可。`,
      isProposal: true,
    };
  }
  const lifecycle = goalRef.lifecycle ?? goalRef.status;
  const state = patrolGoalStatusLabel(lifecycle);
  const active = lifecycle === "active";
  return {
    title: title || "（未命名关键成果）",
    badge: active ? "关键成果 · 推进中" : "关键成果",
    badgeTone: active ? "ok" : "neutral",
    detail: `已关联关键成果${state ? `（${state}）` : ""}。`,
    isProposal: false,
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
  return view.reminders.map((reminder) => {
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
  const reminderKeys = new Set(view.reminders.map((r) => r.reminderKey));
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
  return {
    activeCount: view.activeCount,
    reminderCount: view.reminders.length,
    closedCount: view.followups.filter((f) => f.status === "closed").length,
    unfollowedCount: view.reminders.filter((r) => !r.activeFollowupId).length,
  };
}
