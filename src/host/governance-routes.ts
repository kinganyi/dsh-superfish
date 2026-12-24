/**
 * SuperFish v2.4 Project Governance & Steering Console HTTP Routes (`src/host/governance-routes.ts`).
 *
 * Delegated from `src/host/panel-routes.ts` to keep routing modular and concise.
 * Endpoints:
 *  - GET    /projects/:key/roster
 *  - POST   /projects/:key/memberships
 *  - DELETE /projects/:key/memberships/:membershipId
 *  - PATCH  /projects/:key/memberships/:membershipId/runtime-node
 *  - POST   /projects/:key/memberships/:membershipId/spawn
 *  - POST   /projects/:key/memberships/:membershipId/wake
 *  - GET    /projects/:key/goal-proposals
 *  - POST   /projects/:key/goal-proposals
 *  - POST   /projects/:key/goal-proposals/:proposalId/approve   (STRICT human owner gate)
 *  - POST   /projects/:key/goal-proposals/:proposalId/reject    (STRICT human owner gate)
 *  - POST   /projects/:key/steering/post
 *  - POST   /projects/:key/steering/:messageId/retry
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import type {
  DshWorkspaceRegistryFullLike,
  SteeringDispatcher,
} from "../app/steering-dispatcher.ts";
import type { CallAttributionOptions, EngineForPanel } from "../domain/engine.ts";
import type {
  GoalProposalStatus,
  ProjectMemberRole,
} from "../domain/project-governance.ts";
import type { DomainResult } from "../domain/types.ts";
import { readArchivedSessionSet } from "./host-ctx.ts";
import {
  ROOM_MESSAGE_ATTACHMENT_MAX_BODY_BYTES,
  validateRoomMessageAttachments,
} from "./room-attachment-validation.ts";
import { SAFE_ID_RE } from "./route-helpers.ts";
import { normalizeSessionTitle } from "../domain/role-provisioning.ts";

function provisionErrorStatus(code: string): number {
  if (code === "SESSION_CONTROLLER_UNAVAILABLE" || code === "DISPATCHER_UNAVAILABLE") return 503;
  if (code === "SESSION_ALREADY_BOUND" || code === "ROLE_SLOT_CONFLICT") return 409;
  if (
    code === "BOT_NOT_FOUND" ||
    code === "SESSION_NOT_FOUND" ||
    code === "STREAM_NOT_FOUND" ||
    code === "MEMBERSHIP_NOT_FOUND" ||
    code === "PROJECT_NOT_FOUND"
  ) {
    return 404;
  }
  if (code === "SESSION_CREATE_FAILED" || code === "ROLE_ASSIGN_FAILED" || code === "BIND_FAILED") return 502;
  return 400;
}

export interface GovernanceRouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly seg: readonly string[];
  readonly sp: URLSearchParams;
  readonly isOwner: boolean;
  readonly engine: EngineForPanel;
  readonly outbox: EffectsOutbox;
  readonly steeringDispatcher?: SteeringDispatcher;
  readonly getWorkspaceRegistry?: () => DshWorkspaceRegistryFullLike | null;
  readonly readJsonBody: (
    req: IncomingMessage,
    maxBytes?: number,
  ) => Promise<
    | { readonly ok: true; readonly body: Record<string, unknown> }
    | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string }
  >;
  readonly sendJson: (statusCode: number, ok: boolean, data: unknown, error: { readonly code: string; readonly message: string } | null) => void;
  readonly denyOwnerRequired: () => void;
  readonly respondDomain: <T>(result: DomainResult<T>, okStatus?: number) => Promise<void>;
  readonly actorFromBody: (body: Record<string, unknown>, isOwner: boolean) => string;
  readonly panelAttribution: (
    isOwner: boolean,
    actorId: string,
    delegationRef?: string | null,
  ) => CallAttributionOptions;
}

const VALID_ROLES: ReadonlySet<string> = new Set(["pm", "leader", "worker"]);
const VALID_PROPOSAL_STATUSES: ReadonlySet<string> = new Set([
  "proposed",
  "approved",
  "rejected",
  "superseded",
  "withdrawn",
]);

export async function tryHandleGovernanceRoute(gctx: GovernanceRouteContext): Promise<boolean> {
  const { method, seg, sp, isOwner, engine, outbox, steeringDispatcher } = gctx;
  if (seg.length < 3 || seg[0] !== "projects" || !SAFE_ID_RE.test(seg[1]!)) {
    return false;
  }
  const projectKey = seg[1]!;

  // ── GET /projects/:key/roster ────────────────────────────────────────────
  if (method === "GET" && seg.length === 3 && seg[2] === "roster") {
    const detailRes = engine.getProjectDetail(projectKey);
    if (!detailRes.ok) {
      await gctx.respondDomain(detailRes);
      return true;
    }
    const detail = detailRes.data;
    const includeInactive = sp.get("includeInactive") === "1";
    const memRes = engine.listProjectMemberships(detail.project.projectId, { includeInactive });
    const propRes = engine.listGoalProposals(detail.project.projectId);
    const archivedSet = readArchivedSessionSet(gctx.getWorkspaceRegistry?.());
    const rawMemberships = memRes.ok ? memRes.data : (detail.memberships ?? []);
    const memberships = rawMemberships.map((m) => ({
      ...m,
      archived: Boolean(m.hostSessionId && archivedSet.has(m.hostSessionId)),
    }));
    const msgLimitRaw = Number(sp.get("limit") ?? 60);
    const msgLimit = Number.isFinite(msgLimitRaw) ? Math.max(1, Math.min(200, Math.floor(msgLimitRaw))) : 60;
    const threadFilter = sp.get("threadId");
    const rawSteeringMessages = detail.steeringRoom
      ? (() => {
          const r = engine.listRoomMessages(detail.steeringRoom.roomId, msgLimit, {
            threadId: threadFilter || null,
          });
          return r.ok ? r.data : [];
        })()
      : [];
    // v2.10: attach "go to conversation" links (one batch lookup; archived/missing marked unavailable).
    const linkedRes = rawSteeringMessages.length > 0
      ? engine.attachRoomSessionLinks(rawSteeringMessages, archivedSet)
      : null;
    const steeringMessages = linkedRes?.ok ? linkedRes.data : rawSteeringMessages;

    gctx.sendJson(200, true, {
      projectId: detail.project.projectId,
      projectKey: detail.project.key,
      projectName: detail.project.name,
      memberships,
      streams: detail.streams,
      goalProposals: propRes.ok ? propRes.data : (detail.goalProposals ?? []),
      steeringRoom: detail.steeringRoom,
      steeringMessages,
    }, null);
    return true;
  }

  // ── POST /projects/:key/memberships ──────────────────────────────────────
  if (method === "POST" && seg.length === 3 && seg[2] === "memberships") {
    if (!isOwner) {
      gctx.denyOwnerRequired();
      return true;
    }
    const bodyRes = await gctx.readJsonBody(gctx.req);
    if (!bodyRes.ok) {
      gctx.sendJson(bodyRes.status, false, null, { code: bodyRes.code, message: bodyRes.message });
      return true;
    }
    const b = bodyRes.body;
    const actor = gctx.actorFromBody(b, isOwner);
    const attr = gctx.panelAttribution(isOwner, actor);
    const roleRaw = String(b.role ?? "");
    if (!VALID_ROLES.has(roleRaw)) {
      gctx.sendJson(400, false, null, {
        code: roleRaw ? "INVALID_ROLE" : "ROLE_REQUIRED",
        message: roleRaw
          ? "不支持该岗位角色，请重新选择"
          : "请填写 BOT、会话名和岗位角色",
      });
      return true;
    }
    if (!steeringDispatcher) {
      gctx.sendJson(503, false, null, {
        code: "DISPATCHER_UNAVAILABLE",
        message: "会话服务暂未就绪，请稍后重试",
      });
      return true;
    }
    const prov = await steeringDispatcher.provisionProjectRole({
      projectKey,
      botId: typeof b.botId === "string" ? b.botId : "",
      role: roleRaw as ProjectMemberRole,
      streamId: typeof b.streamId === "string" && b.streamId.trim() ? b.streamId.trim() : null,
      sessionTitle: typeof b.sessionTitle === "string" ? b.sessionTitle : null,
      sessionUid:
        b.sessionUid === null
          ? null
          : typeof b.sessionUid === "string" && b.sessionUid.trim()
            ? b.sessionUid.trim()
            : null,
      presetId: typeof b.presetId === "string" && b.presetId.trim() ? b.presetId.trim() : undefined,
      title: typeof b.title === "string" ? b.title : undefined,
      cwd: typeof b.cwd === "string" ? b.cwd : undefined,
      initialPrompt: typeof b.initialPrompt === "string" ? b.initialPrompt : undefined,
      actorId: actor,
      actorKind: attr.actorKind,
      attribution: attr.attribution,
    });
    if (!prov.ok) {
      gctx.sendJson(provisionErrorStatus(prov.code), false, null, { code: prov.code, message: prov.message });
      return true;
    }
    const membership = prov.membership;
    const spawnPayload =
      prov.mode === "spawn"
        ? {
            ok: true,
            sessionUid: prov.sessionUid,
            hostSessionId: prov.hostSessionId,
            membershipId: membership.membershipId,
            presetId: prov.presetId,
            presetFallbackFrom: prov.presetFallbackFrom ?? null,
            title: prov.title,
            workspaceId: prov.workspaceId ?? null,
            cwd: prov.cwd ?? null,
            hostRenamed: prov.hostRenamed,
            ...(prov.initialPromptDelivery ? { initialPromptDelivery: prov.initialPromptDelivery } : {}),
          }
        : {
            ok: true,
            sessionUid: prov.sessionUid,
            hostSessionId: prov.hostSessionId,
            title: prov.title,
            hostRenamed: prov.hostRenamed,
          };
    gctx.sendJson(
      201,
      true,
      prov.mode === "spawn"
        ? { ...membership, membership, spawn: spawnPayload }
        : { ...membership, membership, bind: spawnPayload },
      null,
    );
    return true;
  }

  // ── PATCH /projects/:key/memberships/:membershipId/runtime-node ───────────
  // Owner-only membership-scoped runtime location. Body must explicitly contain nodeId
  // (remote node id string, or null to reset to local runtime).
  if (
    method === "PATCH"
    && seg.length === 5
    && seg[2] === "memberships"
    && seg[4] === "runtime-node"
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!isOwner) {
      gctx.denyOwnerRequired();
      return true;
    }
    const bodyRes = await gctx.readJsonBody(gctx.req);
    if (!bodyRes.ok) {
      gctx.sendJson(bodyRes.status, false, null, { code: bodyRes.code, message: bodyRes.message });
      return true;
    }
    const b = bodyRes.body;
    if (!Object.prototype.hasOwnProperty.call(b, "nodeId")) {
      gctx.sendJson(400, false, null, {
        code: "INVALID_RUNTIME_NODE_ID",
        message: "请求体必须包含 nodeId（远程驻点字符串，或 null 表示本机默认）",
      });
      return true;
    }
    const rawNodeId = b.nodeId;
    if (rawNodeId !== null && typeof rawNodeId !== "string") {
      gctx.sendJson(400, false, null, { code: "INVALID_RUNTIME_NODE_ID", message: "nodeId 必须是字符串或 null" });
      return true;
    }
    const detailRes = engine.getProjectDetail(projectKey);
    if (!detailRes.ok) {
      await gctx.respondDomain(detailRes);
      return true;
    }
    const memListRes = engine.listProjectMemberships(detailRes.data.project.projectId, { includeInactive: true });
    if (!memListRes.ok) {
      await gctx.respondDomain(memListRes);
      return true;
    }
    const member = memListRes.data.find((m) => m.membershipId === seg[3]!);
    if (!member) {
      gctx.sendJson(404, false, null, { code: "MEMBERSHIP_NOT_FOUND", message: "未找到该项目的岗位成员" });
      return true;
    }
    const actor = gctx.actorFromBody(b, isOwner);
    const res = engine.setMembershipRuntimeNode(
      seg[3]!,
      rawNodeId === null ? null : rawNodeId,
      actor,
      gctx.panelAttribution(isOwner, actor),
    );
    if (!res.ok) {
      const status = res.code.endsWith("NOT_FOUND")
        ? 404
        : res.code === "RUNTIME_NODE_DISABLED" || res.code === "MEMBERSHIP_INACTIVE" || res.code === "RUNTIME_NODE_IN_USE"
          ? 409
          : 400;
      gctx.sendJson(status, false, null, { code: res.code, message: res.message });
      return true;
    }
    if (res.effects.length > 0) await outbox.flush(res.effects);
    gctx.sendJson(200, true, {
      membership: res.data.membership,
      previousNodeId: res.data.previousNodeId,
      changed: res.data.changed,
    }, null);
    return true;
  }

  // ── DELETE /projects/:key/memberships/:membershipId ──────────────────────
  if (
    method === "DELETE"
    && seg.length === 4
    && seg[2] === "memberships"
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!isOwner) {
      gctx.denyOwnerRequired();
      return true;
    }
    const actor = "owner";
    const removed = engine.removeProjectMembership(projectKey, seg[3]!, actor, gctx.panelAttribution(isOwner, actor));
    // v3.1 P1-1: wait for the host archive attempt kicked off by the membership retirement.
    await engine.flushHostRetirements();
    await gctx.respondDomain(removed);
    return true;
  }

  // ── POST /projects/:key/memberships/:membershipId/spawn ──────────────────
  if (
    method === "POST"
    && seg.length === 5
    && seg[2] === "memberships"
    && seg[4] === "spawn"
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!isOwner) {
      gctx.denyOwnerRequired();
      return true;
    }
    if (!steeringDispatcher) {
      gctx.sendJson(503, false, null, {
        code: "DISPATCHER_UNAVAILABLE",
        message: "会话服务暂未就绪，请稍后重试",
      });
      return true;
    }
    const bodyRes = await gctx.readJsonBody(gctx.req);
    if (!bodyRes.ok) {
      gctx.sendJson(bodyRes.status, false, null, { code: bodyRes.code, message: bodyRes.message });
      return true;
    }
    const b = bodyRes.body;
    const memListRes = engine.listProjectMemberships(projectKey, { includeInactive: false });
    if (!memListRes.ok) {
      await gctx.respondDomain(memListRes);
      return true;
    }
    const member = memListRes.data.find((m) => m.membershipId === seg[3]!);
    if (!member) {
      gctx.sendJson(404, false, null, {
        code: "MEMBERSHIP_NOT_FOUND",
        message: "未找到该岗位成员",
      });
      return true;
    }

    const rawTitle =
      typeof b.sessionTitle === "string"
        ? b.sessionTitle
        : typeof b.title === "string"
          ? b.title
          : "";
    const titleCheck = normalizeSessionTitle(rawTitle);
    if (!titleCheck.ok) {
      gctx.sendJson(400, false, null, { code: titleCheck.code, message: titleCheck.message });
      return true;
    }
    const actor = gctx.actorFromBody(b, isOwner);
    const spawned = await steeringDispatcher.spawnRoleSession({
      projectId: member.projectId,
      projectKey,
      botId: member.botId,
      role: member.role,
      streamId: member.streamId,
      membershipId: member.membershipId,
      presetId: typeof b.presetId === "string" && b.presetId.trim() ? b.presetId.trim() : member.presetId,
      title: titleCheck.title,
      cwd: typeof b.cwd === "string" ? b.cwd : undefined,
      initialPrompt: typeof b.initialPrompt === "string" ? b.initialPrompt : undefined,
      actorId: actor,
    });
    if (!spawned.ok) {
      const st = provisionErrorStatus(spawned.code);
      gctx.sendJson(st, false, null, { code: spawned.code, message: spawned.message });
      return true;
    }
    const refreshed = engine.listProjectMemberships(member.projectId, { includeInactive: true });
    const freshMembership =
      refreshed.ok ? refreshed.data.find((m) => m.membershipId === member.membershipId) ?? null : null;
    gctx.sendJson(201, true, { ...spawned, membership: freshMembership ?? member }, null);
    return true;
  }

  // ── POST /projects/:key/memberships/:membershipId/wake ───────────────────
  if (
    method === "POST"
    && seg.length === 5
    && seg[2] === "memberships"
    && seg[4] === "wake"
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!isOwner) {
      gctx.denyOwnerRequired();
      return true;
    }
    if (!steeringDispatcher) {
      gctx.sendJson(503, false, null, {
        code: "DISPATCHER_UNAVAILABLE",
        message: "会话服务暂未就绪，请稍后重试",
      });
      return true;
    }
    const bodyRes = await gctx.readJsonBody(gctx.req);
    if (!bodyRes.ok) {
      gctx.sendJson(bodyRes.status, false, null, { code: bodyRes.code, message: bodyRes.message });
      return true;
    }
    const b = bodyRes.body;
    const text = String(b.prompt ?? b.text ?? b.message ?? "").trim();
    if (!text) {
      gctx.sendJson(400, false, null, { code: "EMPTY_PROMPT", message: "请输入要发送的内容" });
      return true;
    }

    const memListRes = engine.listProjectMemberships(projectKey, { includeInactive: false });
    if (!memListRes.ok) {
      await gctx.respondDomain(memListRes);
      return true;
    }
    const member = memListRes.data.find((m) => m.membershipId === seg[3]!);
    if (!member) {
      gctx.sendJson(404, false, null, {
        code: "MEMBERSHIP_NOT_FOUND",
        message: "未找到该岗位成员",
      });
      return true;
    }
    if (!member.hostSessionId) {
      gctx.sendJson(400, false, null, {
        code: "NO_BOUND_SESSION",
        message: "该岗位尚未创建会话，请先创建会话",
      });
      return true;
    }

    const mode = b.mode === "steer" ? "steer" : "queue";
    const delivered = await steeringDispatcher.promptSession({
      hostSessionId: member.hostSessionId,
      text,
      mode,
    });
    if (!delivered.ok) {
      const st = delivered.code === "SESSION_ARCHIVED" ? 409 : delivered.status === "skipped" ? 503 : 500;
      gctx.sendJson(st, false, delivered, { code: delivered.code, message: delivered.reason });
      return true;
    }
    gctx.sendJson(200, true, delivered, null);
    return true;
  }

  // ── GET /projects/:key/goal-proposals ────────────────────────────────────
  if (method === "GET" && seg.length === 3 && seg[2] === "goal-proposals") {
    const rawStatus = sp.get("status");
    const status =
      rawStatus && VALID_PROPOSAL_STATUSES.has(rawStatus)
        ? (rawStatus as GoalProposalStatus)
        : undefined;
    await gctx.respondDomain(engine.listGoalProposals(projectKey, status));
    return true;
  }

  // ── POST /projects/:key/goal-proposals ───────────────────────────────────
  if (method === "POST" && seg.length === 3 && seg[2] === "goal-proposals") {
    if (!isOwner) {
      gctx.denyOwnerRequired();
      return true;
    }
    const bodyRes = await gctx.readJsonBody(gctx.req);
    if (!bodyRes.ok) {
      gctx.sendJson(bodyRes.status, false, null, { code: bodyRes.code, message: bodyRes.message });
      return true;
    }
    const b = bodyRes.body;
    const actor = gctx.actorFromBody(b, isOwner);
    const attr = gctx.panelAttribution(isOwner, actor);
    await gctx.respondDomain(
      engine.proposeGoalChange({
        projectKey,
        title: String(b.title ?? ""),
        proposedContent: String(b.proposedContent ?? b.content ?? ""),
        rationale: typeof b.rationale === "string" ? b.rationale : undefined,
        sourceMessageId:
          typeof b.sourceMessageId === "string" && b.sourceMessageId.trim() ? b.sourceMessageId.trim() : null,
        proposedByKind: "human",
        proposedById: actor,
        actorKind: attr.actorKind,
        attribution: attr.attribution,
      }),
      201,
    );
    return true;
  }

  // ── POST /projects/:key/goal-proposals/:proposalId/approve (STRICT OWNER) ─
  if (
    method === "POST"
    && seg.length === 5
    && seg[2] === "goal-proposals"
    && seg[4] === "approve"
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!isOwner) {
      gctx.denyOwnerRequired();
      return true;
    }
    const bodyRes = await gctx.readJsonBody(gctx.req);
    if (!bodyRes.ok) {
      gctx.sendJson(bodyRes.status, false, null, { code: bodyRes.code, message: bodyRes.message });
      return true;
    }
    const b = bodyRes.body;
    const actor = gctx.actorFromBody(b, isOwner);
    const attr = gctx.panelAttribution(isOwner, actor, "human_gate:project.goal.approve");
    await gctx.respondDomain(
      engine.approveGoalProposal({
        proposalId: seg[3]!,
        actorId: actor,
        note: typeof b.note === "string" ? b.note : undefined,
        actorKind: attr.actorKind,
        humanApprovalVerified: isOwner,
        attribution: attr.attribution,
      }),
    );
    return true;
  }

  // ── POST /projects/:key/goal-proposals/:proposalId/reject (STRICT OWNER) ──
  if (
    method === "POST"
    && seg.length === 5
    && seg[2] === "goal-proposals"
    && seg[4] === "reject"
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!isOwner) {
      gctx.denyOwnerRequired();
      return true;
    }
    const bodyRes = await gctx.readJsonBody(gctx.req);
    if (!bodyRes.ok) {
      gctx.sendJson(bodyRes.status, false, null, { code: bodyRes.code, message: bodyRes.message });
      return true;
    }
    const b = bodyRes.body;
    const actor = gctx.actorFromBody(b, isOwner);
    const attr = gctx.panelAttribution(isOwner, actor, "human_gate:project.goal.reject");
    await gctx.respondDomain(
      engine.rejectGoalProposal({
        proposalId: seg[3]!,
        actorId: actor,
        note: typeof b.note === "string" ? b.note : undefined,
        actorKind: attr.actorKind,
        humanApprovalVerified: isOwner,
        attribution: attr.attribution,
      }),
    );
    return true;
  }

  // ── POST /projects/:key/steering/post ────────────────────────────────────
  if (method === "POST" && seg.length === 4 && seg[2] === "steering" && seg[3] === "post") {
    if (!isOwner) {
      gctx.denyOwnerRequired();
      return true;
    }
    // Image data URLs may be up to 2,000,000 chars each (×4) — opt into the larger attachment cap.
    const bodyRes = await gctx.readJsonBody(gctx.req, ROOM_MESSAGE_ATTACHMENT_MAX_BODY_BYTES);
    if (!bodyRes.ok) {
      gctx.sendJson(bodyRes.status, false, null, { code: bodyRes.code, message: bodyRes.message });
      return true;
    }
    const detailRes = engine.getProjectDetail(projectKey);
    if (!detailRes.ok) {
      await gctx.respondDomain(detailRes);
      return true;
    }
    const room = detailRes.data.steeringRoom;
    if (!room) {
      gctx.sendJson(404, false, null, {
        code: "STEERING_ROOM_NOT_FOUND",
        message: "项目推进组尚未创建",
      });
      return true;
    }

    const b = bodyRes.body;
    const attachmentCheck = validateRoomMessageAttachments(b.attachments);
    if (!attachmentCheck.ok) {
      gctx.sendJson(400, false, null, { code: "ATTACHMENT_REJECTED", message: attachmentCheck.message });
      return true;
    }
    const attachments = attachmentCheck.attachments;
    const kindVal = String(b.kind ?? "broadcast");
    const validKind = (["broadcast", "handoff", "status", "decision"].includes(kindVal)
      ? kindVal
      : "broadcast") as "broadcast" | "handoff" | "status" | "decision";
    const mentions = Array.isArray(b.mentions)
      ? b.mentions.map((m) => String(m).trim()).filter((m) => m.length > 0)
      : undefined;
    const threadId =
      typeof b.threadId === "string" && b.threadId.trim().length > 0 ? b.threadId.trim() : null;
    const recordOnly = b.deliveryMode === "record_only" || mentions?.includes("none") === true;
    const actor = gctx.actorFromBody(b, isOwner);
    const rawBody = String(b.body ?? "");
    // `sf_room_messages.body` is non-empty (CHECK); an image-only message gets a placeholder.
    const bodyText = rawBody.trim().length > 0 ? rawBody : attachments.length > 0 ? "（图片）" : "";

    // Human message ALWAYS resets hopCount = 0
    const posted = engine.postRoomMessage({
      roomId: room.roomId,
      sessionUid: null,
      botId: null,
      actor,
      kind: validKind,
      body: bodyText,
      refs: Array.isArray(b.refs) ? b.refs.map(String) : [],
      attachments,
      threadId,
      hopCount: 0,
      mentions: recordOnly ? ["none"] : mentions,
      deliveryStatus: recordOnly ? "recorded" : "pending",
      deliveryDetail: { senderOrigin: "human_owner" },
      dispatch: !recordOnly,
    });
    if (!posted.ok) {
      await gctx.respondDomain(posted);
      return true;
    }

    if (posted.effects.length > 0) {
      await outbox.flush(posted.effects);
    }

    // Re-read message after outbox dispatch so frontend immediately receives final deliveryStatus & detail
    let latestMsg = posted.data;
    const refreshed = engine.getRoomMessage(posted.data.messageId);
    if (refreshed.ok && refreshed.data) {
      latestMsg = refreshed.data;
    }
    // Fallback if panelHandler was mounted standalone without outbox listener.
    // P0-13: this path converges on SteeringDispatcher.claimAndDispatchRoomMessage (atomic
    // sf_delivery_claims claim); the returned dispatch carries the honest per-target stage
    // (queued -> host_queued -> processing -> acknowledged) and any wakeBlockReason.
    let fallbackDispatch: unknown = null;
    if (!recordOnly && latestMsg.deliveryStatus === "pending" && steeringDispatcher) {
      fallbackDispatch = await steeringDispatcher.dispatchSteeringMessage({
        roomId: room.roomId,
        messageId: latestMsg.messageId,
        projectId: detailRes.data.project.projectId,
      });
      const afterFallback = engine.getRoomMessage(latestMsg.messageId);
      if (afterFallback.ok && afterFallback.data) {
        latestMsg = afterFallback.data;
      }
    }

    gctx.sendJson(
      201,
      true,
      {
        message: latestMsg,
        ...latestMsg,
        ...(fallbackDispatch ? { dispatch: fallbackDispatch } : {}),
      },
      null,
    );
    return true;
  }

  // ── POST /projects/:key/steering/:messageId/retry ────────────────────────
  if (
    method === "POST"
    && seg.length === 5
    && seg[2] === "steering"
    && seg[4] === "retry"
    && SAFE_ID_RE.test(seg[3]!)
  ) {
    if (!isOwner) {
      gctx.denyOwnerRequired();
      return true;
    }
    if (!steeringDispatcher) {
      gctx.sendJson(503, false, null, {
        code: "DISPATCHER_UNAVAILABLE",
        message: "会话服务暂未就绪，请稍后重试",
      });
      return true;
    }
    const detailRes = engine.getProjectDetail(projectKey);
    if (!detailRes.ok) {
      await gctx.respondDomain(detailRes);
      return true;
    }
    const msgRes = engine.getRoomMessage(seg[3]!);
    if (!msgRes.ok || !msgRes.data) {
      gctx.sendJson(404, false, null, {
        code: "MESSAGE_NOT_FOUND",
        message: "未找到该消息",
      });
      return true;
    }

    // This route is owner-only (checked above): clicking "continue" on a hop-blocked
    // message releases that one message to its intended recipients without resetting the
    // room's bot relay streak (subsequent bot replies are still governed by the hop limit).
    const wasBlockedByHop =
      msgRes.data.deliveryStatus === "skipped"
      && msgRes.data.deliveryDetail?.blockedByHopLimit === true;
    const dispatch = await steeringDispatcher.dispatchSteeringMessage({
      roomId: msgRes.data.roomId,
      messageId: msgRes.data.messageId,
      projectId: detailRes.data.project.projectId,
      ownerResumeBlocked: wasBlockedByHop,
    });
    const refreshed = engine.getRoomMessage(msgRes.data.messageId);
    gctx.sendJson(
      200,
      true,
      {
        message: refreshed.ok && refreshed.data ? refreshed.data : msgRes.data,
        dispatch,
      },
      null,
    );
    return true;
  }

  return false;
}
