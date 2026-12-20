/**
 * Pure room-message speaker resolution for the chat UI.
 *
 * Display only: authorization never uses this module. It wraps the domain kernel
 * (`resolveRoomMessageMember`) so the UI cannot drift back to a same-BOT seat guess:
 *  - system messages never carry a member badge;
 *  - messages carrying a `sessionUid` match only that exact active seat (BOT checked);
 *  - legacy rows without `sessionUid` show a seat only when exactly one active same-BOT
 *    seat exists;
 *  - the stored `actor` is the primary display name (the seat/BOT name is secondary);
 *  - avatars may still use a `botId`, but roles come only from the resolved member.
 */
import {
  resolveRoomMessageMember,
  type RoomMessageMemberBasis,
} from "../../../domain/session-membership.ts";
import type { BotBriefDto, ProjectMembershipDto, RoomMessageDto } from "../../api.ts";

export const UNMATCHED_MEMBER_BADGE = "未匹配当前成员岗位";
export const LEGACY_UNKNOWN_BADGE = "历史消息 · 席位不明";
export const SYSTEM_SPEAKER_BADGE = "系统";

export interface RoomMessageSpeakerBadge {
  readonly label: string;
  readonly tone: "neutral";
  readonly title: string;
}

export interface RoomMessageSpeakerView {
  readonly member: ProjectMembershipDto | null;
  readonly basis: RoomMessageMemberBasis;
  readonly mine: boolean;
  /** Primary name: actor first, then seat/BOT names, never overwritten by the BOT display name. */
  readonly displayName: string;
  /** Secondary BOT name, present only when it differs from the display name. */
  readonly botLabel: string | null;
  /** Avatar/BOT lookup only; never used to pick a role badge. */
  readonly botId: string | null;
  readonly badge: RoomMessageSpeakerBadge | null;
}

export function isOwnRoomMessage(m: RoomMessageDto): boolean {
  if (m.botId || m.sessionUid || m.hopCount) return false;
  const origin = m.deliveryDetail?.senderOrigin;
  if (origin === "bot" || origin === "system") return false;
  return origin === "human_owner" || m.actor === "owner" || /^human(?::|$)/i.test(m.actor);
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function resolveRoomMessageSpeaker(
  m: RoomMessageDto,
  memberships: readonly ProjectMembershipDto[],
  options?: { readonly bots?: readonly BotBriefDto[]; readonly projectId?: string | null },
): RoomMessageSpeakerView {
  const mine = isOwnRoomMessage(m);
  const origin = clean(m.deliveryDetail?.senderOrigin).toLowerCase();
  const isSystem = origin === "system";
  const resolution = isSystem
    ? { member: null, basis: "system" as const }
    : resolveRoomMessageMember(m, memberships, { projectId: options?.projectId ?? null });
  const member = resolution.member as ProjectMembershipDto | null;
  const botId = clean(m.botId) || clean(member?.botId) || null;
  const bot = botId ? options?.bots?.find((item) => item.botId === botId) : undefined;
  const actor = clean(m.actor);
  const seatBotName = clean(member?.botName);
  const botLabelCandidate = clean(m.botName) || seatBotName || clean(bot?.name);
  const displayName = mine
    ? "我"
    : isSystem
      ? (actor || "系统")
      : (actor || seatBotName || clean(m.botName) || clean(bot?.name) || botId || "未知发送者");
  const botLabel = !mine && botLabelCandidate && botLabelCandidate !== displayName ? botLabelCandidate : null;

  let badge: RoomMessageSpeakerBadge | null = null;
  if (!mine) {
    if (isSystem) {
      badge = {
        label: SYSTEM_SPEAKER_BADGE,
        tone: "neutral",
        title: "系统消息：不关联项目成员岗位",
      };
    } else if (resolution.basis === "none") {
      if (clean(m.sessionUid)) {
        badge = {
          label: UNMATCHED_MEMBER_BADGE,
          tone: "neutral",
          title: "消息发出的会话当前没有对应的有效成员岗位（可能未绑定、已停用或已改绑）",
        };
      } else if (clean(m.botId) || clean(m.botName)) {
        badge = {
          label: LEGACY_UNKNOWN_BADGE,
          tone: "neutral",
          title: "旧消息没有会话标识，或同一 BOT 有多个在岗岗位，无法确定成员席位",
        };
      }
    }
  }

  return {
    member,
    basis: resolution.basis,
    mine,
    displayName,
    botLabel,
    botId,
    badge,
  };
}
