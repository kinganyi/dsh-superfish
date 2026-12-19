/**
 * SuperFish v2.4 Pure Domain — Project Role Governance, Bounded Steering Routing & Escalation Chain.
 * Zero side effects, zero external/node dependencies.
 */
import type { ProjectSummaryView, RoomMessageView, SessionView, StreamView } from "./projects.ts";

export type ProjectMemberRole = "pm" | "leader" | "worker";
export type ProjectMemberStatus = "active" | "inactive";
export type ProjectRolePreset = "super-agent-pm" | "standard";

export const MAX_STEERING_HOPS = 2;

export function defaultPresetForProjectRole(role: ProjectMemberRole): ProjectRolePreset {
  return role === "worker" ? "standard" : "super-agent-pm";
}

export interface ProjectMembershipView {
  readonly membershipId: string;
  readonly projectId: string;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly botId: string;
  readonly botName: string;
  /** v3.3: remote runtime node bound to this project member session (null = local runtime). */
  readonly runtimeNodeId: string | null;
  /** v3.3: display name of the bound node (LEFT JOIN; null when local / missing). */
  readonly runtimeNodeName: string | null;
  readonly role: ProjectMemberRole;
  readonly sessionUid: string | null;
  readonly hostSessionId: string | null;
  readonly sessionTitle: string | null;
  readonly sessionStatus: SessionView["status"] | null;
  readonly presetId: string;
  readonly title: string;
  readonly status: ProjectMemberStatus;
  readonly assignedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type GoalProposalStatus = "proposed" | "approved" | "rejected" | "superseded" | "withdrawn";

export interface GoalProposalView {
  readonly proposalId: string;
  readonly projectId: string;
  readonly baseDocId: string | null;
  readonly baseVersion: number;
  readonly title: string;
  readonly proposedContent: string;
  readonly rationale: string;
  readonly sourceMessageId: string | null;
  readonly proposedByKind: "bot" | "human" | "panel";
  readonly proposedById: string;
  readonly status: GoalProposalStatus;
  readonly appliedDocId: string | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionNote: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SteeringMentionSpec {
  readonly token: string;
  readonly kind: "all" | "none" | "role_pm" | "role_leader" | "bot" | "member" | "stream" | "raw";
  readonly targetId: string | null;
}

export interface SteeringDispatchTarget {
  readonly membershipId: string;
  readonly botId: string;
  readonly botName: string;
  readonly role: ProjectMemberRole;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly sessionUid: string | null;
  readonly hostSessionId: string | null;
  readonly presetId: string;
  readonly matchedBy: string;
}

export interface SteeringRecipientResolution {
  readonly blockedByHopLimit: boolean;
  readonly nextHop: number;
  readonly mentions: readonly string[];
  readonly targets: readonly SteeringDispatchTarget[];
  readonly reason: string | null;
}

export interface EffectiveBotHopResult {
  readonly effectiveHop: number;
  readonly threadHop: number;
  readonly roomHop: number;
  readonly blockedByHopLimit: boolean;
  readonly reason: string | null;
}

export interface RoomSteeringHopStats {
  readonly roomBotStreak: number;
  readonly roomMaxHop: number;
  readonly threadBotStreak: number;
  readonly threadMaxHop: number;
}

/**
 * Determines whether a steering room message represents a genuine human owner turn
 * that resets the bounded BOT->BOT relay streak.
 */
export function isHumanResetMessage(
  msg: Pick<RoomMessageView, "botId" | "sessionUid" | "hopCount" | "actor"> & {
    readonly deliveryDetail?: Record<string, unknown> | null;
  },
): boolean {
  const rawOrigin =
    msg.deliveryDetail && typeof msg.deliveryDetail.senderOrigin === "string"
      ? msg.deliveryDetail.senderOrigin.trim().toLowerCase()
      : undefined;
  if (rawOrigin === "system" || rawOrigin === "bot") return false;
  if (msg.botId !== null || msg.sessionUid !== null || msg.hopCount !== 0) return false;
  if (rawOrigin === "human_owner") return true;
  if (rawOrigin === undefined) {
    const actorTrimmed = msg.actor.trim();
    return actorTrimmed === "owner" || /^human:/i.test(actorTrimmed);
  }
  return false;
}

function countsTowardBotRelayStreak(msg: RoomMessageView): boolean {
  if (isHumanResetMessage(msg)) return false;
  const rawOrigin =
    msg.deliveryDetail && typeof msg.deliveryDetail.senderOrigin === "string"
      ? msg.deliveryDetail.senderOrigin.trim().toLowerCase()
      : undefined;
  if (rawOrigin === "system") return false;
  // Pure record-only audit/announcement logs (`mentions: ["none"]` + `deliveryStatus === "recorded"`)
  // never wake any BOT and do not consume the BOT->BOT relay budget.
  if (msg.deliveryStatus === "recorded" && msg.mentions.includes("none")) {
    return false;
  }
  if (msg.deliveryStatus === "recorded" && msg.mentions.length === 0 && msg.hopCount === 0) {
    return false;
  }
  return true;
}

/**
 * Pure hop calculation driven by full-room SQL aggregation (`getRoomSteeringHopStats`),
 * eliminating any `LIMIT 50` sliding-window flush bypass.
 * `explicitHop` is strictly upward-only clamped and can NEVER lower the computed hop.
 */
export function computeHopFromStats(
  stats: RoomSteeringHopStats,
  explicitHop?: number | null,
  maxHops: number = MAX_STEERING_HOPS,
): EffectiveBotHopResult {
  const safeMaxHops =
    typeof maxHops === "number" && Number.isFinite(maxHops) && maxHops >= 1
      ? Math.floor(maxHops)
      : MAX_STEERING_HOPS;
  const roomCandidate =
    stats.roomBotStreak <= 0
      ? 1
      : Math.min(16, Math.max(stats.roomBotStreak + 1, stats.roomMaxHop + 1));
  const threadCandidate =
    stats.threadBotStreak <= 0
      ? 1
      : Math.min(16, Math.max(stats.threadBotStreak + 1, stats.threadMaxHop + 1));
  const computedHop = Math.max(roomCandidate, threadCandidate);
  const clampedExplicit =
    typeof explicitHop === "number" && Number.isFinite(explicitHop) && explicitHop >= 0
      ? Math.min(16, Math.floor(explicitHop))
      : null;
  const effectiveHop = clampedExplicit !== null ? Math.max(computedHop, clampedExplicit) : computedHop;
  const blockedByHopLimit = effectiveHop >= safeMaxHops;

  return {
    effectiveHop,
    threadHop: threadCandidate,
    roomHop: roomCandidate,
    blockedByHopLimit,
    reason: blockedByHopLimit
      ? `已达自动流转上限（${safeMaxHops} 跳，当前房间/讨论串有效跳数 ${effectiveHop}），防止 BOT 互聊死循环，待人类介入`
      : null,
  };
}

/**
 * Single source of truth for resolving a tool caller's authoritative project role (`pm`/`leader`/`worker`).
 * Enforces:
 *  - Hard cross-project isolation (`callerSessionProjectId !== targetProjectId` -> denied).
 *  - Session-pinned PM/Leader protection (casual/unassigned sessions cannot inherit a pinned PM/Leader slot via shared `botId`).
 */
export function resolveCallerProjectRole(params: {
  readonly memberships: readonly ProjectMembershipView[];
  readonly defaultBotId: string | null;
  readonly targetProjectId: string;
  readonly callerSessionProjectId: string | null;
  readonly actorId: string;
  readonly sessionUid: string | null;
  readonly hostSessionId: string | null;
  readonly hasHostExec: boolean;
  readonly claimedCallerBotId: string;
  readonly allowUnverifiedDefaultPm?: boolean;
}): { readonly role: ProjectMemberRole | null; readonly streamId: string | null } {
  const actorId = typeof params.actorId === "string" ? params.actorId.trim() : "";
  const sessionUid = typeof params.sessionUid === "string" && params.sessionUid.trim().length > 0
    ? params.sessionUid.trim()
    : null;
  const hostSessionId = typeof params.hostSessionId === "string" && params.hostSessionId.trim().length > 0
    ? params.hostSessionId.trim()
    : null;
  const claimedCallerBotId = typeof params.claimedCallerBotId === "string" ? params.claimedCallerBotId.trim() : "";
  // When the caller is a REAL host session, its role must come from an active membership whose
  // session binding matches this session (or, for legacy records without any session binding, from
  // the botId fallback below). A membership pinned to another session is NEVER borrowed via botId,
  // even when the casual session happens to be "in the same project".
  const isPinnedToOtherSession = (m: ProjectMembershipView): boolean =>
    (m.sessionUid !== null && m.sessionUid !== sessionUid)
    || (m.hostSessionId !== null && m.hostSessionId !== hostSessionId);

  // 0. Cross-project session boundary: a host session belonging to ANOTHER project NEVER has rights here
  if (
    hostSessionId !== null
    && params.callerSessionProjectId !== null
    && params.callerSessionProjectId !== params.targetProjectId
  ) {
    return { role: null, streamId: null };
  }

  const active = params.memberships
    .filter((m) => m.status === "active")
    .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);

  // 1. Exact sessionUid match
  if (sessionUid) {
    const bySession = active.find((m) => m.sessionUid === sessionUid);
    if (bySession) {
      return { role: bySession.role, streamId: bySession.streamId };
    }
  }

  // 2. Exact hostSessionId match
  if (hostSessionId) {
    const byHost = active.find((m) => m.hostSessionId === hostSessionId);
    if (byHost) {
      return { role: byHost.role, streamId: byHost.streamId };
    }
  }

  // 3. Match by authoritative botId. A session-pinned membership (PM, Leader or any role) belongs
  // to that session only; another casual same-project session sharing the botId must not inherit it.
  // Offline calls without a host session (API/test harnesses that supply callerBotId only) keep the
  // legacy botId fallback for compatibility.
  const byBotMatches = active.filter((m) => m.botId === actorId);
  for (const byBot of byBotMatches) {
    if (hostSessionId !== null && isPinnedToOtherSession(byBot)) {
      continue;
    }
    return { role: byBot.role, streamId: byBot.streamId };
  }
  if (byBotMatches.length > 0) {
    return { role: null, streamId: null };
  }

  // 4. Legacy fallback: project defaultBotId counts as PM unless a pinned PM slot blocks casual inheritance
  if (params.defaultBotId && actorId === params.defaultBotId) {
    const pmMember = active.find((m) => m.role === "pm");
    if (
      hostSessionId !== null
      && pmMember !== undefined
      && isPinnedToOtherSession(pmMember)
    ) {
      return { role: null, streamId: null };
    }
    return { role: "pm", streamId: null };
  }

  // 5. Offline / root-control non-sensitive test calls without host exec & without explicit non-member
  // callerBotId. Explicit opt-in only: the default is fail-closed.
  if (params.allowUnverifiedDefaultPm === true && !params.hasHostExec && !claimedCallerBotId) {
    return { role: "pm", streamId: null };
  }

  return { role: null, streamId: null };
}

/**
 * Single source of truth for computing a non-human (BOT) steering message's authoritative hop count.
 * Enforces dual hard limits so omitting `threadId`, forging random `threadId`s, or passing `hopCount: 0`
 * can NEVER bypass `MAX_STEERING_HOPS`:
 *  1. Thread-level streak since the latest human message in that thread.
 *  2. Room-level streak since the latest human message anywhere in the steering room.
 *  3. Monotonic upward-only clamp for any caller-supplied `explicitHop`.
 *
 * @deprecated Prefer full-room SQL aggregation (`getRoomSteeringHopStats` + `computeHopFromStats`)
 * to avoid `LIMIT 50` window truncation. Retained for backward-compatible exports.
 */
export function computeEffectiveBotHop(params: {
  readonly roomMessages: readonly RoomMessageView[];
  readonly threadId: string | null;
  readonly explicitHop?: number | null;
  readonly maxHops?: number;
  readonly excludeMessageId?: string | null;
}): EffectiveBotHopResult {
  const maxHops =
    typeof params.maxHops === "number" && Number.isFinite(params.maxHops) && params.maxHops >= 1
      ? Math.floor(params.maxHops)
      : MAX_STEERING_HOPS;

  // Restrict to messages strictly prior to `excludeMessageId` (when verifying an already-persisted message)
  let priorMessages: readonly RoomMessageView[] = params.roomMessages;
  const excludeId = typeof params.excludeMessageId === "string" ? params.excludeMessageId.trim() : "";
  if (excludeId) {
    const idx = priorMessages.findIndex((m) => m.messageId === excludeId);
    if (idx >= 0) {
      priorMessages = priorMessages.slice(0, idx);
    } else {
      priorMessages = priorMessages.filter((m) => m.messageId !== excludeId);
    }
  }

  // 1. Room-level streak since the latest human owner message
  let lastRoomHumanIdx = -1;
  for (let i = priorMessages.length - 1; i >= 0; i -= 1) {
    if (isHumanResetMessage(priorMessages[i]!)) {
      lastRoomHumanIdx = i;
      break;
    }
  }
  const roomAfterHuman = priorMessages.slice(lastRoomHumanIdx + 1).filter(countsTowardBotRelayStreak);
  const roomStreak = roomAfterHuman.length;
  const maxRoomPriorHop = roomAfterHuman.reduce(
    (acc, m) => Math.max(acc, Number.isFinite(m.hopCount) ? Math.floor(m.hopCount) : 0),
    0,
  );
  const roomHop = Math.min(16, Math.max(roomStreak + 1, maxRoomPriorHop + 1));

  // 2. Thread-level streak since the latest human owner message in the same thread
  let threadHop = 1;
  const cleanThreadId = typeof params.threadId === "string" ? params.threadId.trim() : "";
  if (cleanThreadId) {
    const threadMessages = priorMessages.filter(
      (m) => m.threadId === cleanThreadId || m.messageId === cleanThreadId,
    );
    if (threadMessages.length > 0) {
      let lastThreadHumanIdx = -1;
      for (let i = threadMessages.length - 1; i >= 0; i -= 1) {
        if (isHumanResetMessage(threadMessages[i]!)) {
          lastThreadHumanIdx = i;
          break;
        }
      }
      const threadAfterHuman = threadMessages
        .slice(lastThreadHumanIdx + 1)
        .filter(countsTowardBotRelayStreak);
      const threadStreak = threadAfterHuman.length;
      const maxThreadPriorHop = threadAfterHuman.reduce(
        (acc, m) => Math.max(acc, Number.isFinite(m.hopCount) ? Math.floor(m.hopCount) : 0),
        0,
      );
      threadHop = Math.min(16, Math.max(threadStreak + 1, maxThreadPriorHop + 1));
    }
  }

  // 3. Upward-only clamp: caller may never lower the computed hop count
  const computedHop = Math.max(threadHop, roomHop);
  const clampedExplicit =
    typeof params.explicitHop === "number" && Number.isFinite(params.explicitHop) && params.explicitHop >= 0
      ? Math.min(16, Math.floor(params.explicitHop))
      : null;
  const effectiveHop = clampedExplicit !== null ? Math.max(computedHop, clampedExplicit) : computedHop;
  const blockedByHopLimit = effectiveHop >= maxHops;

  return {
    effectiveHop,
    threadHop,
    roomHop,
    blockedByHopLimit,
    reason: blockedByHopLimit
      ? `已达自动流转上限（${maxHops} 跳，当前房间/讨论串有效跳数 ${effectiveHop}），防止 BOT 互聊死循环，待人类介入`
      : null,
  };
}

export interface EscalationRouteResolution {
  readonly senderRole: ProjectMemberRole | "unassigned";
  readonly action: "passthrough_human" | "route_to_leader" | "escalate_to_pm";
  readonly targetStatus: "awaiting_human" | "routed_to_leader" | "escalated_to_pm";
  readonly targetBotId: string | null;
  readonly targetBotName: string | null;
  readonly targetSessionUid: string | null;
  readonly targetHostSessionId: string | null;
  readonly targetMembershipId: string | null;
  readonly reason: string;
}

export type GovernanceAction =
  | "manage_stream"
  | "assign_leader"
  | "spawn_leader"
  | "spawn_worker"
  | "propose_goal"
  | "manage_kr"
  | "bind_root";

export type GovernancePermissionResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: "ROLE_PERMISSION_DENIED"; readonly message: string };

const ROLE_ORDER: Readonly<Record<ProjectMemberRole, number>> = {
  pm: 0,
  leader: 1,
  worker: 2,
};

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeMentionToken(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (lower === "all" || lower === "@all" || trimmed === "@所有人" || trimmed === "所有人" || trimmed === "@全员" || trimmed === "全员") {
    return "all";
  }
  if (lower === "none" || lower === "@none") {
    return "none";
  }
  if (lower === "role:pm" || lower === "@pm" || lower === "pm" || trimmed === "@项目经理" || trimmed === "项目经理") {
    return "role:pm";
  }
  if (lower === "role:leader") {
    return "role:leader";
  }
  return trimmed;
}

/**
 * Parses `@所有人`/`@all`/`@PM`/`@项目经理`/`@<BOT名>`/`@<工作线名>` from message body
 * and merges/deduplicates with any explicitly provided mention tokens.
 */
export function parseSteeringMentions(
  body: string,
  memberships: readonly ProjectMembershipView[],
  streams: readonly StreamView[],
  explicitMentions?: readonly string[],
): readonly string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (token: string): void => {
    const clean = normalizeMentionToken(token);
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    result.push(clean);
  };

  for (const raw of explicitMentions ?? []) {
    if (typeof raw === "string") add(raw);
  }

  const text = typeof body === "string" ? body : "";
  if (text.length === 0 || !text.includes("@")) {
    return result;
  }

  if (/(?:^|[\s,，。；;（(【\[])@(?:所有人|全员|all)(?=$|[\s,，。；;：:！!？?）)】\]])/i.test(text)) {
    add("all");
  }
  if (/(?:^|[\s,，。；;（(【\[])@(?:PM|项目经理)(?=$|[\s,，。；;：:！!？?）)】\]])/i.test(text)) {
    add("role:pm");
  }

  // Match active memberships' BOT names (longest name first to avoid prefix collisions)
  const activeMembers = memberships.filter((m) => m.status === "active");
  const botEntries = new Map<string, string>();
  for (const m of activeMembers) {
    const name = m.botName.trim();
    if (name.length > 0 && !botEntries.has(name)) {
      botEntries.set(name, m.botId);
    }
  }
  const sortedBots = [...botEntries.entries()].sort((a, b) => b[0].length - a[0].length);
  for (const [botName, botId] of sortedBots) {
    const re = new RegExp(`(?:^|[\\s,，。；;（(【\\[])@${escapeRegExp(botName)}(?=$|[\\s,，。；;：:！!？?）)】\\]])`, "i");
    if (re.test(text)) {
      add(`bot:${botId}`);
    }
  }

  // Match active streams by name or key (longest first)
  const streamCandidates = streams
    .filter((s) => s.status === "active")
    .flatMap((s) => {
      const labels: Array<[string, string]> = [];
      if (s.name.trim().length > 0) labels.push([s.name.trim(), s.streamId]);
      if (s.key.trim().length > 0 && s.key.trim().toLowerCase() !== s.name.trim().toLowerCase()) {
        labels.push([s.key.trim(), s.streamId]);
      }
      return labels;
    })
    .sort((a, b) => b[0].length - a[0].length);

  for (const [label, streamId] of streamCandidates) {
    const re = new RegExp(`(?:^|[\\s,，。；;（(【\\[])@${escapeRegExp(label)}(?=$|[\\s,，。；;：:！!？?）)】\\]])`, "i");
    if (re.test(text)) {
      add(`stream:${streamId}`);
    }
  }

  return result;
}

export function classifySteeringMention(token: string): SteeringMentionSpec {
  const norm = normalizeMentionToken(token);
  if (norm === "all") return { token: norm, kind: "all", targetId: null };
  if (norm === "none") return { token: norm, kind: "none", targetId: null };
  if (norm === "role:pm") return { token: norm, kind: "role_pm", targetId: null };
  if (norm === "role:leader") return { token: norm, kind: "role_leader", targetId: null };
  if (norm.startsWith("bot:")) return { token: norm, kind: "bot", targetId: norm.slice(4).trim() || null };
  if (norm.startsWith("member:")) return { token: norm, kind: "member", targetId: norm.slice(7).trim() || null };
  if (norm.startsWith("stream:")) return { token: norm, kind: "stream", targetId: norm.slice(7).trim() || null };
  return { token: norm, kind: "raw", targetId: norm.replace(/^@/, "").trim() || null };
}

function toTarget(m: ProjectMembershipView, matchedBy: string): SteeringDispatchTarget {
  return {
    membershipId: m.membershipId,
    botId: m.botId,
    botName: m.botName,
    role: m.role,
    streamId: m.streamId,
    streamName: m.streamName,
    sessionUid: m.sessionUid,
    hostSessionId: m.hostSessionId,
    presetId: m.presetId,
    matchedBy,
  };
}

/**
 * Resolves bounded dispatch recipients for a Steering Room message.
 * Enforces:
 *  - Human message resets hop counter (`nextHop = 0`).
 *  - Non-human message increments hop counter (`nextHop = hopCount + 1`) and circuit-breaks at `hopCount >= maxHops` (default 2).
 *  - Self-wake prevention: sender's own session or BOT is excluded for non-human senders.
 *  - Explicit `["none"]` records without waking anyone.
 *  - Human message with zero mentions defaults to active PM (else all active Leaders).
 */
export function resolveSteeringRecipients(params: {
  readonly senderKind: "human" | "bot" | "system";
  readonly senderBotId?: string | null;
  readonly senderSessionUid?: string | null;
  readonly explicitMentions?: readonly string[];
  readonly body: string;
  readonly hopCount: number;
  readonly memberships: readonly ProjectMembershipView[];
  readonly streams: readonly StreamView[];
  readonly maxHops?: number;
}): SteeringRecipientResolution {
  const maxHops =
    typeof params.maxHops === "number" && Number.isFinite(params.maxHops) && params.maxHops >= 1
      ? Math.floor(params.maxHops)
      : MAX_STEERING_HOPS;
  const safeHop = Number.isFinite(params.hopCount) && params.hopCount >= 0 ? Math.floor(params.hopCount) : 0;
  const nextHop = params.senderKind === "human" ? 0 : safeHop + 1;

  const mentions = parseSteeringMentions(
    params.body,
    params.memberships,
    params.streams,
    params.explicitMentions,
  );

  if (params.senderKind !== "human" && safeHop >= maxHops) {
    return {
      blockedByHopLimit: true,
      nextHop,
      mentions,
      targets: [],
      reason: `已达自动流转上限（${maxHops} 跳），防止 BOT 互聊死循环，待人类介入`,
    };
  }

  if (mentions.includes("none")) {
    return {
      blockedByHopLimit: false,
      nextHop,
      mentions: ["none"],
      targets: [],
      reason: "消息标记为仅留痕（none），不触发自动唤醒",
    };
  }

  const active = params.memberships
    .filter((m) => m.status === "active")
    .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);

  const isSelf = (m: ProjectMembershipView): boolean => {
    if (params.senderKind === "human") return false;
    const senderSessionUid =
      typeof params.senderSessionUid === "string" && params.senderSessionUid.trim().length > 0
        ? params.senderSessionUid.trim()
        : null;
    if (senderSessionUid) {
      // One BOT may legitimately staff several role sessions (same botId, distinct
      // sessionUid). Only the sender's own session is "self"; sibling role sessions
      // are other agents and must remain wakeable via @role / @stream / @member.
      return Boolean(m.sessionUid && m.sessionUid === senderSessionUid);
    }
    if (params.senderBotId && m.botId === params.senderBotId) {
      return true;
    }
    return false;
  };

  const chosen = new Map<string, SteeringDispatchTarget>();
  const addMember = (m: ProjectMembershipView, matchedBy: string): void => {
    if (isSelf(m)) return;
    if (chosen.has(m.membershipId)) return;
    chosen.set(m.membershipId, toTarget(m, matchedBy));
  };

  if (mentions.includes("all")) {
    for (const m of active) {
      if (m.role === "pm" || m.role === "leader") {
        addMember(m, "all");
      }
    }
    return {
      blockedByHopLimit: false,
      nextHop,
      mentions,
      targets: [...chosen.values()],
      reason: chosen.size === 0 ? "无其他可唤醒的活跃 PM 或工作线负责人" : null,
    };
  }

  if (mentions.length > 0) {
    for (const token of mentions) {
      const spec = classifySteeringMention(token);
      if (spec.kind === "role_pm") {
        for (const m of active) {
          if (m.role === "pm") addMember(m, "role:pm");
        }
      } else if (spec.kind === "role_leader") {
        for (const m of active) {
          if (m.role === "leader") addMember(m, "role:leader");
        }
      } else if (spec.kind === "member" && spec.targetId) {
        const found = active.find((m) => m.membershipId === spec.targetId);
        if (found) addMember(found, token);
      } else if (spec.kind === "bot" && spec.targetId) {
        const matches = active.filter((m) => m.botId === spec.targetId);
        // Prefer highest-governance slot (pm -> leader -> worker) for that bot to avoid duplicate wakes
        if (matches.length > 0) {
          addMember(matches[0]!, token);
        }
      } else if (spec.kind === "stream" && spec.targetId) {
        const leaders = active.filter((m) => m.role === "leader" && m.streamId === spec.targetId);
        for (const l of leaders) addMember(l, token);
      } else if (spec.kind === "raw" && spec.targetId) {
        const lower = spec.targetId.toLowerCase();
        const byBotName = active.find((m) => m.botName.trim().toLowerCase() === lower);
        if (byBotName) {
          addMember(byBotName, `bot_name:${spec.targetId}`);
          continue;
        }
        const byStream = params.streams.find(
          (s) => s.status === "active" && (s.name.trim().toLowerCase() === lower || s.key.trim().toLowerCase() === lower),
        );
        if (byStream) {
          const leaders = active.filter((m) => m.role === "leader" && m.streamId === byStream.streamId);
          for (const l of leaders) addMember(l, `stream_name:${spec.targetId}`);
        }
      }
    }

    return {
      blockedByHopLimit: false,
      nextHop,
      mentions,
      targets: [...chosen.values()],
      reason: chosen.size === 0 ? "未命中可唤醒的定向成员（或命中发送者自身已防自唤醒）" : null,
    };
  }

  // Zero explicit mentions and zero `@` tokens
  if (params.senderKind === "human") {
    const activePm = active.find((m) => m.role === "pm");
    if (activePm) {
      addMember(activePm, "default_pm");
    } else {
      for (const m of active) {
        if (m.role === "leader") addMember(m, "default_leaders_no_pm");
      }
    }
    return {
      blockedByHopLimit: false,
      nextHop,
      mentions,
      targets: [...chosen.values()],
      reason: chosen.size === 0 ? "项目尚未指派活跃项目经理或工作线负责人" : null,
    };
  }

  return {
    blockedByHopLimit: false,
    nextHop,
    mentions,
    targets: [],
    reason: "非人类消息未指定唤醒对象，仅留痕不广播",
  };
}

/**
 * Resolves the 3-tier question interception & escalation chain (`worker -> leader -> pm -> human`).
 * Prefers first-class `memberships`, falling back smoothly to `stream.leaderBotId` and `project.defaultBotId`.
 */
export function resolveEscalationChain(params: {
  readonly project: ProjectSummaryView;
  readonly streams: readonly StreamView[];
  readonly memberships: readonly ProjectMembershipView[];
  readonly askingSession: SessionView;
}): EscalationRouteResolution {
  const activeMembers = params.memberships.filter((m) => m.status === "active");
  const asking = params.askingSession;

  // Locate active PM (memberships first, fallback to project.defaultBotId)
  const pmMember = activeMembers.find((m) => m.role === "pm") ?? null;
  const pmTarget = pmMember
    ? {
        botId: pmMember.botId,
        botName: pmMember.botName,
        sessionUid: pmMember.sessionUid,
        hostSessionId: pmMember.hostSessionId,
        membershipId: pmMember.membershipId,
      }
    : params.project.defaultBotId
      ? {
          botId: params.project.defaultBotId,
          botName: params.project.defaultBotName,
          sessionUid: null,
          hostSessionId: null,
          membershipId: null,
        }
      : null;

  // Locate active Stream Leader for askingSession.streamId (memberships first, fallback to stream.leaderBotId)
  const askingStream = asking.streamId
    ? (params.streams.find((s) => s.streamId === asking.streamId) ?? null)
    : null;
  const leaderMember = asking.streamId
    ? (activeMembers.find((m) => m.role === "leader" && m.streamId === asking.streamId) ?? null)
    : null;
  const leaderTarget = leaderMember
    ? {
        botId: leaderMember.botId,
        botName: leaderMember.botName,
        sessionUid: leaderMember.sessionUid,
        hostSessionId: leaderMember.hostSessionId,
        membershipId: leaderMember.membershipId,
      }
    : askingStream && askingStream.leaderBotId
      ? {
          botId: askingStream.leaderBotId,
          botName: askingStream.leaderBotName,
          sessionUid: askingStream.leaderSessionUid,
          hostSessionId: null,
          membershipId: null,
        }
      : null;

  // Classify asking session's role (strict sessionUid match first, then bot+stream match, then legacy fallback)
  let senderRole: ProjectMemberRole | "unassigned" = "unassigned";
  const bySessionUid = activeMembers
    .filter((m) => m.sessionUid !== null && m.sessionUid === asking.sessionUid)
    .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
  if (bySessionUid.length > 0) {
    senderRole = bySessionUid[0]!.role;
  } else if (asking.streamId === null && pmTarget && pmTarget.botId === asking.botId) {
    senderRole = "pm";
  } else if (asking.streamId !== null && leaderTarget && leaderTarget.botId === asking.botId) {
    senderRole = "leader";
  } else {
    const byBotAndStream = activeMembers
      .filter((m) => m.botId === asking.botId && m.streamId === asking.streamId)
      .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
    if (byBotAndStream.length > 0) {
      senderRole = byBotAndStream[0]!.role;
    } else if (asking.projectId === params.project.projectId) {
      senderRole = "worker";
    }
  }

  const isSameAsAsking = (target: { readonly botId: string; readonly sessionUid: string | null }): boolean => {
    if (target.sessionUid && target.sessionUid === asking.sessionUid) return true;
    if (target.botId === asking.botId) return true;
    return false;
  };

  if (senderRole === "pm") {
    return {
      senderRole: "pm",
      action: "passthrough_human",
      targetStatus: "awaiting_human",
      targetBotId: null,
      targetBotName: null,
      targetSessionUid: null,
      targetHostSessionId: null,
      targetMembershipId: null,
      reason: "提问者为项目经理（PM），直达人类所有者不拦截",
    };
  }

  if (senderRole === "leader") {
    if (pmTarget && !isSameAsAsking(pmTarget)) {
      return {
        senderRole: "leader",
        action: "escalate_to_pm",
        targetStatus: "escalated_to_pm",
        targetBotId: pmTarget.botId,
        targetBotName: pmTarget.botName,
        targetSessionUid: pmTarget.sessionUid,
        targetHostSessionId: pmTarget.hostSessionId,
        targetMembershipId: pmTarget.membershipId,
        reason: "工作线负责人提问自动升级至项目经理（PM）把关",
      };
    }
    return {
      senderRole: "leader",
      action: "passthrough_human",
      targetStatus: "awaiting_human",
      targetBotId: null,
      targetBotName: null,
      targetSessionUid: null,
      targetHostSessionId: null,
      targetMembershipId: null,
      reason: "项目暂无独立活跃 PM，工作线负责人提问直达人类所有者",
    };
  }

  // Worker (or unassigned project member): Leader -> PM -> Human
  if (leaderTarget && !isSameAsAsking(leaderTarget)) {
    return {
      senderRole,
      action: "route_to_leader",
      targetStatus: "routed_to_leader",
      targetBotId: leaderTarget.botId,
      targetBotName: leaderTarget.botName,
      targetSessionUid: leaderTarget.sessionUid,
      targetHostSessionId: leaderTarget.hostSessionId,
      targetMembershipId: leaderTarget.membershipId,
      reason: "一线执行者提问由本工作线负责人优先现场拦截处理",
    };
  }
  if (pmTarget && !isSameAsAsking(pmTarget)) {
    return {
      senderRole,
      action: "escalate_to_pm",
      targetStatus: "escalated_to_pm",
      targetBotId: pmTarget.botId,
      targetBotName: pmTarget.botName,
      targetSessionUid: pmTarget.sessionUid,
      targetHostSessionId: pmTarget.hostSessionId,
      targetMembershipId: pmTarget.membershipId,
      reason: "本工作线暂无独立负责人，提问自动上提至项目经理（PM）处理",
    };
  }
  return {
    senderRole,
    action: "passthrough_human",
    targetStatus: "awaiting_human",
    targetBotId: null,
    targetBotName: null,
    targetSessionUid: null,
    targetHostSessionId: null,
    targetMembershipId: null,
    reason: "未配置可承接的工作线负责人或 PM，提问直达人类所有者",
  };
}

const LEADER_SCOPED_ACTIONS: ReadonlySet<GovernanceAction> = new Set([
  "spawn_worker",
  "manage_kr",
  "bind_root",
]);

/**
 * Pure role-based governance authorization check.
 *  - `pm`: permitted all project governance actions across the project.
 *  - `leader`: permitted ONLY `spawn_worker`, `manage_kr`, `bind_root` within their own stream (`actorStreamId === targetStreamId`).
 *  - `worker` or `null`: denied with `ROLE_PERMISSION_DENIED`.
 */
export function assertRoleCanPerformGovernance(
  role: ProjectMemberRole | null,
  action: GovernanceAction,
  actorStreamId?: string | null,
  targetStreamId?: string | null,
): GovernancePermissionResult {
  if (role === "pm") {
    return { allowed: true };
  }
  if (role === "leader") {
    if (!LEADER_SCOPED_ACTIONS.has(action)) {
      return {
        allowed: false,
        code: "ROLE_PERMISSION_DENIED",
        message: `工作线负责人（leader）无权执行项目级治理操作 ${action}，请由项目经理（pm）或人类所有者操作`,
      };
    }
    const own = typeof actorStreamId === "string" ? actorStreamId.trim() : "";
    const target = typeof targetStreamId === "string" ? targetStreamId.trim() : "";
    if (!own || !target || own !== target) {
      return {
        allowed: false,
        code: "ROLE_PERMISSION_DENIED",
        message: `工作线负责人（leader）仅可在本工作线内执行 ${action}，禁止跨工作线操作`,
      };
    }
    return { allowed: true };
  }
  return {
    allowed: false,
    code: "ROLE_PERMISSION_DENIED",
    message: `当前岗位（${role ?? "无岗位"}）无权执行治理操作 ${action}`,
  };
}
