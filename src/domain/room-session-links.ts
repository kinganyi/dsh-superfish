/**
 * Pure resolution of steering-message "go to conversation" links.
 *
 * - Bot/system messages resolve their ORIGINAL sender session through `message.sessionUid`
 *   (never the current membership / roster binding, so later rebinding cannot misroute).
 * - Owner messages resolve each delivery target's `hostSessionId` (multi-target = multi-link).
 * - Missing / archived sessions stay listed with `available:false` plus a reason so the UI can
 *   disable the action and explain why. Internal `sessionUid` is never exposed as a host id.
 */
import type { RoomMessageView, RoomSessionLinkView, SessionView } from "./projects.ts";

export interface RoomSessionLinkQuery {
  readonly sessionUids: readonly string[];
  readonly hostSessionIds: readonly string[];
}

export interface RoomSessionLinkQueryInput {
  readonly sessionUids?: readonly string[];
  readonly hostSessionIds?: readonly string[];
}

interface DeliveryLinkTarget {
  readonly hostSessionId: string;
  readonly botId: string | null;
  readonly botName: string;
  readonly role: string;
}

function extractLinkTargets(detail: Record<string, unknown> | undefined): readonly DeliveryLinkTarget[] {
  if (!detail || !Array.isArray(detail.targets)) return [];
  const out: DeliveryLinkTarget[] = [];
  for (const item of detail.targets) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const hostSessionId = typeof rec.hostSessionId === "string" ? rec.hostSessionId.trim() : "";
    if (!hostSessionId) continue;
    out.push({
      hostSessionId,
      botId: typeof rec.botId === "string" && rec.botId ? rec.botId : null,
      botName: typeof rec.botName === "string" ? rec.botName : "",
      role: typeof rec.role === "string" ? rec.role : "",
    });
  }
  return out;
}

/** Mirrors the existing client-side owner heuristic; only used to choose sender vs recipient. */
export function isHumanOwnerMessage(
  m: Pick<RoomMessageView, "sessionUid" | "botId" | "hopCount" | "actor" | "deliveryDetail">,
): boolean {
  if (m.botId || m.sessionUid || m.hopCount) return false;
  const origin = m.deliveryDetail?.senderOrigin;
  if (origin === "bot" || origin === "system") return false;
  return origin === "human_owner" || m.actor === "owner" || /^human(?::|$)/i.test(m.actor);
}

export function collectRoomSessionLinkQuery(
  messages: readonly RoomMessageView[],
): RoomSessionLinkQuery {
  const uids = new Set<string>();
  const hostIds = new Set<string>();
  for (const m of messages) {
    if (isHumanOwnerMessage(m)) {
      for (const target of extractLinkTargets(m.deliveryDetail)) hostIds.add(target.hostSessionId);
    } else if (typeof m.sessionUid === "string" && m.sessionUid) {
      uids.add(m.sessionUid);
    }
  }
  return { sessionUids: [...uids], hostSessionIds: [...hostIds] };
}

function roleLabel(role: string): string {
  if (role === "pm") return "项目经理";
  if (role === "leader") return "工作线负责人";
  if (role === "worker") return "执行成员";
  return "";
}

function senderLabel(message: RoomMessageView, session: SessionView | undefined): string {
  const name = message.botName || session?.botName || "";
  const title = session?.title || "";
  if (name && title && title !== name) return `${name} · ${title}`;
  return title || name || message.actor || "原会话";
}

export function attachRoomSessionLinks(
  messages: readonly RoomMessageView[],
  sessions: readonly SessionView[],
  archivedHostIds: ReadonlySet<string> = new Set(),
): readonly RoomMessageView[] {
  const byUid = new Map<string, SessionView>();
  const byHostId = new Map<string, SessionView>();
  for (const session of sessions) {
    if (session.sessionUid) byUid.set(session.sessionUid, session);
    if (session.host === "dsh" && session.sessionId && !byHostId.has(session.sessionId)) {
      byHostId.set(session.sessionId, session);
    }
  }

  return messages.map((message) => {
    const links: RoomSessionLinkView[] = [];
    if (isHumanOwnerMessage(message)) {
      const seen = new Set<string>();
      for (const target of extractLinkTargets(message.deliveryDetail)) {
        if (seen.has(target.hostSessionId)) continue;
        seen.add(target.hostSessionId);
        const session = byHostId.get(target.hostSessionId);
        const archived = archivedHostIds.has(target.hostSessionId) || session?.hostArchived === true;
        let unavailableReason: RoomSessionLinkView["unavailableReason"];
        if (archived) unavailableReason = "archived";
        else if (!session) unavailableReason = "missing";
        else if (session.host !== "dsh") unavailableReason = "unavailable";
        const roleText = roleLabel(target.role);
        const label = [roleText, target.botName].filter(Boolean).join(" · ") || "接收成员";
        links.push({
          relation: "recipient",
          hostSessionId: target.hostSessionId,
          sessionUid: session?.sessionUid ?? null,
          label,
          botId: target.botId,
          archived,
          available: unavailableReason === undefined,
          ...(unavailableReason ? { unavailableReason } : {}),
        });
      }
    } else if (typeof message.sessionUid === "string" && message.sessionUid) {
      const session = byUid.get(message.sessionUid);
      if (!session) {
        links.push({
          relation: "sender",
          hostSessionId: null,
          sessionUid: message.sessionUid,
          label: senderLabel(message, undefined),
          botId: message.botId ?? null,
          archived: false,
          available: false,
          unavailableReason: "missing",
        });
      } else {
        const archived = archivedHostIds.has(session.sessionId) || session.hostArchived === true;
        const usableHost = session.host === "dsh" && Boolean(session.sessionId);
        const unavailableReason: RoomSessionLinkView["unavailableReason"] = archived
          ? "archived"
          : !usableHost
            ? "unavailable"
            : undefined;
        links.push({
          relation: "sender",
          hostSessionId: usableHost ? session.sessionId : null,
          sessionUid: message.sessionUid,
          label: senderLabel(message, session),
          botId: message.botId ?? null,
          archived,
          available: unavailableReason === undefined,
          ...(unavailableReason ? { unavailableReason } : {}),
        });
      }
    }
    return { ...message, sessionLinks: links };
  });
}
