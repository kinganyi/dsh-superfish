/**
 * v3.1 — Pure roster row view model (`src/client/pages/projects/rosterView.ts`).
 *
 * Drives the fixed column order Bot 名 → 会话名 → 角色 from existing DTO fields only:
 *  - Bot column: `botName` (fallback botId)
 *  - Session column: `sessionTitle`; no native session => 「未拉起会话」; session without title =>
 *    「未命名会话」; status is a secondary small line (archived takes precedence).
 *  - Role column: canonical role label only (项目经理 / 工作线负责人 / 执行成员); stream name is
 *    secondary small text; Agent preset is demoted to a tooltip.
 */
import { shortHostSessionId } from "../../../domain/session-membership.ts";

export interface RosterMembershipLike {
  readonly membershipId: string;
  readonly botId: string;
  readonly botName: string;
  readonly role: "pm" | "leader" | "worker";
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly sessionUid: string | null;
  readonly hostSessionId: string | null;
  readonly sessionTitle: string | null;
  readonly sessionStatus: "opening" | "active" | "idle" | "closed" | "lost" | null;
  readonly presetId: string;
  readonly title: string;
  readonly status: "active" | "inactive";
  readonly archived?: boolean;
}

export type RosterSessionTone = "ok" | "accent" | "warn" | "danger" | "neutral";

export interface RosterRowView {
  readonly botLabel: string;
  /** Main session-column label: explicit sessionTitle / 未命名会话 / 未拉起会话. */
  readonly sessionLabel: string;
  /** Secondary small status line under the session label. */
  readonly sessionStatusLabel: string;
  readonly sessionTone: RosterSessionTone;
  readonly sessionBound: boolean;
  /** Short host-session code (`#f5a28e0e`) shown next to the session title to tell same-name sessions apart. */
  readonly sessionShortId: string;
  /** Canonical role name only (never stream-name-concatenated). */
  readonly roleLabel: string;
  readonly roleTone: "accent" | "ok" | "neutral";
  /** Secondary small text under the role (workstream name when present). */
  readonly streamLabel: string | null;
  readonly presetLabel: string;
  readonly needsSpawn: boolean;
  readonly primaryAction: "spawn" | "open";
  readonly canRebind: boolean;
  /** Tooltip: 岗位称谓 + 预设（预设不再占据主列宽）. */
  readonly tooltip: string;
}

const SESSION_STATUS: Readonly<Record<string, { readonly label: string; readonly tone: RosterSessionTone }>> = {
  active: { label: "运行中", tone: "ok" },
  opening: { label: "启动中", tone: "accent" },
  idle: { label: "空闲待命", tone: "neutral" },
  closed: { label: "已结束", tone: "neutral" },
  lost: { label: "连接中断", tone: "warn" },
};

const ROLE_META: Readonly<Record<string, { readonly label: string; readonly tone: "accent" | "ok" | "neutral" }>> = {
  pm: { label: "项目经理", tone: "accent" },
  leader: { label: "工作线负责人", tone: "ok" },
  worker: { label: "执行成员", tone: "neutral" },
};

const PRESET_LABEL: Readonly<Record<string, string>> = {
  "super-agent-pm": "项目统筹预设 super-agent-pm",
  standard: "一线执行预设 standard",
};

export function deriveRosterRowView(
  m: RosterMembershipLike,
  options?: { readonly hasRebindCandidates?: boolean },
): RosterRowView {
  const botLabel = (m.botName ?? "").trim() || m.botId;
  const roleMeta = ROLE_META[m.role] ?? { label: "执行成员", tone: "neutral" as const };
  const presetLabel = PRESET_LABEL[m.presetId] ?? m.presetId;
  const sessionBound = Boolean(m.sessionUid && m.hostSessionId);
  const needsSpawn = !sessionBound || Boolean(m.archived);

  let sessionLabel: string;
  let sessionStatusLabel: string;
  let sessionTone: RosterSessionTone;
  if (!sessionBound) {
    sessionLabel = "未拉起会话";
    sessionStatusLabel = "尚未绑定原生会话 · 需逐条补拉并填写会话名";
    sessionTone = "neutral";
  } else if (m.archived) {
    const title = m.sessionTitle?.trim();
    sessionLabel = title || "未命名会话";
    sessionStatusLabel = "会话已归档";
    sessionTone = "danger";
  } else {
    const title = m.sessionTitle?.trim();
    sessionLabel = title || "未命名会话";
    const meta = (m.sessionStatus ? SESSION_STATUS[m.sessionStatus] : undefined) ?? { label: "空闲待命", tone: "neutral" as const };
    sessionStatusLabel = meta.label;
    sessionTone = meta.tone;
  }

  const streamLabel = m.role === "pm" ? null : (m.streamName?.trim() || null);
  return {
    botLabel,
    sessionLabel,
    sessionStatusLabel,
    sessionTone,
    sessionBound,
    sessionShortId: shortHostSessionId(m.hostSessionId),
    roleLabel: roleMeta.label,
    roleTone: roleMeta.tone,
    streamLabel,
    presetLabel,
    needsSpawn,
    primaryAction: needsSpawn ? "spawn" : "open",
    canRebind: options?.hasRebindCandidates === true,
    tooltip: `岗位称谓：${m.title || roleMeta.label} · 预设：${presetLabel}`,
  };
}

/** Structural subset of `SessionDto` needed by the pure option-label / binding helpers. */
export interface SessionOptionSource {
  readonly sessionId: string;
  readonly sessionUid?: string | null;
  readonly title?: string | null;
  readonly status?: string | null;
  readonly botName?: string | null;
  readonly projectKey?: string | null;
}

export interface SessionBindingView {
  readonly bound: boolean;
  readonly membershipId: string | null;
  readonly role: RosterMembershipLike["role"] | null;
  readonly roleLabel: string | null;
  readonly streamName: string | null;
  /** `已绑定：工作线负责人 · 研发线` or `普通会话 · 未绑定岗位`. */
  readonly label: string;
}

/**
 * Binding state of one native session, from existing membership DTO fields only.
 * Session ownership (`project_id`/`stream_id`) alone is never treated as a seat.
 */
export function deriveSessionBinding(
  sessionUid: string | null | undefined,
  memberships: readonly RosterMembershipLike[],
): SessionBindingView {
  const uid = typeof sessionUid === "string" ? sessionUid.trim() : "";
  const seat = uid
    ? memberships.find((m) => m && m.status === "active" && m.sessionUid === uid)
    : undefined;
  if (!seat) {
    return {
      bound: false,
      membershipId: null,
      role: null,
      roleLabel: null,
      streamName: null,
      label: "普通会话 · 未绑定岗位",
    };
  }
  const roleLabel = ROLE_META[seat.role]?.label ?? "执行成员";
  const streamName = seat.role === "pm" ? null : (seat.streamName?.trim() || null);
  return {
    bound: true,
    membershipId: seat.membershipId,
    role: seat.role,
    roleLabel,
    streamName,
    label: `已绑定：${roleLabel}${streamName ? " · " + streamName : ""}`,
  };
}

/** Primary select option label: title + status + `#短码` (two same-name sessions stay distinguishable). */
export function sessionOptionLabel(s: SessionOptionSource): string {
  const title = s.title?.trim() || s.sessionId.slice(0, 18);
  const shortId = shortHostSessionId(s.sessionId);
  return `${title} · ${s.status ?? ""}${shortId ? ` · #${shortId}` : ""}`;
}

/** Secondary option line: binding state + BOT + project + full host session id. */
export function sessionOptionHint(
  s: SessionOptionSource,
  memberships?: readonly RosterMembershipLike[],
): string {
  const proj = s.projectKey ? `项目 ${s.projectKey}` : "未归属项目";
  const bindingLabel = memberships ? deriveSessionBinding(s.sessionUid, memberships).label : "";
  return `${bindingLabel ? bindingLabel + " · " : ""}${s.botName ?? ""} · ${proj} · ${s.sessionId}`;
}

/** Rebind-dropdown view of a candidate: the current seat stays selectable; other active seats are blocked. */
export function deriveRebindCandidateView(
  s: SessionOptionSource,
  current: RosterMembershipLike,
  memberships: readonly RosterMembershipLike[],
): { readonly isCurrent: boolean; readonly blocked: boolean; readonly disabled: boolean; readonly hint: string } {
  const uid = typeof s.sessionUid === "string" ? s.sessionUid.trim() : "";
  const isCurrent = Boolean(uid) && uid === current.sessionUid;
  const binding = deriveSessionBinding(uid, memberships);
  const otherSeat = !isCurrent && uid
    ? memberships.find((m) => m && m.status === "active" && m.sessionUid === uid && m.membershipId !== current.membershipId) ?? null
    : null;
  const blocked = Boolean(otherSeat);
  const base = sessionOptionHint(s);
  const prefix = isCurrent
    ? "当前绑定"
    : blocked
      ? `已绑定其他岗位（${binding.label.replace(/^已绑定：/, "")}），不可选`
      : binding.label;
  return { isCurrent, blocked, disabled: blocked, hint: `${prefix} · ${base}` };
}

export interface SeatSlotDraft {
  readonly role: RosterMembershipLike["role"] | "";
  readonly streamId?: string | null;
  readonly botId?: string | null;
}

/** Active seat occupying the same slot as the draft (PM unique / leader per stream / worker per BOT+stream). */
export function findOccupiedSeat(
  memberships: readonly RosterMembershipLike[],
  draft: SeatSlotDraft,
): RosterMembershipLike | null {
  if (!draft.role) return null;
  const streamId = (draft.streamId ?? "").trim();
  const botId = (draft.botId ?? "").trim();
  const seat = memberships.find((m) => {
    if (!m || m.status !== "active" || m.role !== draft.role) return false;
    if (draft.role === "pm") return true;
    if (draft.role === "leader") return Boolean(streamId) && m.streamId === streamId;
    return m.botId === botId && (m.streamId ?? "") === streamId;
  });
  return seat ?? null;
}

/** Exact replacement warning shown before assigning onto an already-occupied slot. */
export function describeSeatReplacement(occupant: RosterMembershipLike): string {
  const roleLabel = ROLE_META[occupant.role]?.label ?? "成员";
  const shortId = shortHostSessionId(occupant.hostSessionId);
  return `将替换当前${roleLabel}「${occupant.botName}」的席位（旧会话${shortId ? ` #${shortId}` : "尚未绑定会话"}）：旧会话将退役并归档；岗位的运行位置保留在该席位（若为远程驻点则新会话继承该运行位置）。`;
}
