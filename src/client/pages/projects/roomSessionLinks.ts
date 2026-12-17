/**
 * Client-side resolution of a steering message's "go to conversation" links.
 * New hosts send typed `sessionLinks`; older hosts fall back to the delivery targets of owner
 * messages only (never guessing a bot's original session from the current roster).
 */
import type { RoomMessageDto, RoomSessionLinkDto } from "../../api.ts";
import { PROJECT_ROLE_META } from "../../i18n-labels.ts";

export interface RoomSessionLinkState {
  /** Empty when the link can be opened. */
  readonly reason: string;
  /** Short suffix shown next to the action label (e.g. 已归档 / 不可用). */
  readonly stateLabel: string;
}

function isHumanOwner(m: RoomMessageDto): boolean {
  if (m.botId || m.sessionUid || m.hopCount) return false;
  const origin = m.deliveryDetail?.senderOrigin;
  if (origin === "bot" || origin === "system") return false;
  return origin === "human_owner" || m.actor === "owner" || /^human(?::|$)/i.test(m.actor);
}

function sanitizeLink(raw: unknown): RoomSessionLinkDto | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (rec.relation !== "sender" && rec.relation !== "recipient") return null;
  const hostSessionId = typeof rec.hostSessionId === "string" && rec.hostSessionId ? rec.hostSessionId : null;
  const archived = rec.archived === true;
  const reason = rec.unavailableReason === "archived" || rec.unavailableReason === "missing" || rec.unavailableReason === "unavailable"
    ? rec.unavailableReason
    : undefined;
  return {
    relation: rec.relation,
    hostSessionId,
    sessionUid: typeof rec.sessionUid === "string" ? rec.sessionUid : null,
    label: typeof rec.label === "string" && rec.label ? rec.label : "原会话",
    botId: typeof rec.botId === "string" ? rec.botId : null,
    archived,
    available: rec.available === true && hostSessionId !== null,
    ...(reason ? { unavailableReason: reason } : {}),
  };
}

/** Old-host fallback: owner delivery targets (`deliveryDetail.targets[].hostSessionId`). */
function fallbackRecipientLinks(m: RoomMessageDto): readonly RoomSessionLinkDto[] {
  if (!isHumanOwner(m)) return [];
  const rawTargets = m.deliveryDetail?.targets;
  if (!Array.isArray(rawTargets)) return [];
  const seen = new Set<string>();
  const links: RoomSessionLinkDto[] = [];
  for (const raw of rawTargets) {
    if (!raw || typeof raw !== "object") continue;
    const rec = raw as Record<string, unknown>;
    const hostSessionId = typeof rec.hostSessionId === "string" ? rec.hostSessionId.trim() : "";
    if (!hostSessionId || seen.has(hostSessionId)) continue;
    seen.add(hostSessionId);
    const role = typeof rec.role === "string" ? rec.role : "";
    const botName = typeof rec.botName === "string" ? rec.botName : "";
    const roleLabel = role === "pm" || role === "leader" || role === "worker"
      ? (PROJECT_ROLE_META[role]?.label ?? "")
      : "";
    links.push({
      relation: "recipient",
      hostSessionId,
      sessionUid: null,
      label: [roleLabel, botName].filter(Boolean).join(" · ") || "接收成员",
      botId: typeof rec.botId === "string" ? rec.botId : null,
      archived: false,
      available: true,
    });
  }
  return links;
}

/** Prefer server `sessionLinks` (including an explicit empty list); fall back only on old hosts. */
export function roomMessageLinks(m: RoomMessageDto): readonly RoomSessionLinkDto[] {
  if (Array.isArray(m.sessionLinks)) {
    return m.sessionLinks.map(sanitizeLink).filter((x): x is RoomSessionLinkDto => x !== null);
  }
  return fallbackRecipientLinks(m);
}

export function roomSessionLinkState(link: RoomSessionLinkDto): RoomSessionLinkState {
  if (link.available && link.hostSessionId) return { reason: "", stateLabel: "" };
  const archived = link.archived === true || link.unavailableReason === "archived";
  if (archived) return { reason: "会话已归档，请先在 DSH 取消归档", stateLabel: "已归档" };
  if (link.unavailableReason === "missing") return { reason: "原会话已不存在或不可用", stateLabel: "不可用" };
  return { reason: "原会话当前不可用，请稍后重试", stateLabel: "不可用" };
}
