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
