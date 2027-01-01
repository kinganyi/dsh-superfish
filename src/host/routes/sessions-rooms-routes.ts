/**
 * Sessions, Presence & Persistent Broadcast Rooms HTTP Routes (`src/host/routes/sessions-rooms-routes.ts`).
 */
import {
  ROOM_MESSAGE_ATTACHMENT_MAX_BODY_BYTES,
  validateRoomMessageAttachments,
} from "../room-attachment-validation.ts";
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";
import { readArchivedSessionSet } from "../host-ctx.ts";
import { toAgentLinkForwardSummary } from "../../app/forward-service.ts";

export async function tryHandleSessionsRoomsRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath, seg, sp, isOwner, deps } = rctx;

  if (method === "GET" && subpath === "/sessions") {
    const unassignedOnly = sp.get("unassigned") === "1";
    const projectId = sp.get("projectId");
    const listed = deps.engine.listSessions({ projectId, unassignedOnly });
    // 可选绑定摘要只回给本人（owner）且端口存在时；逐 sessionUid 调可信 resolve，并只拷贝
    // app/mode/generation/title/deviceId 五个白名单字段（路径、原始账号、正文一律不出现）。
    const port = deps.agentLinkForward;
    if (listed.ok && isOwner === true && port && typeof port.resolve === "function") {
      const rows = listed.data.map((row) => {
        let summary = null;
        try {
          summary = toAgentLinkForwardSummary(port.resolve(row.sessionUid));
        } catch {
          summary = null;
        }
        return summary ? { ...row, agentLink: summary } : row;
      });
      await rctx.respondDomain({ ok: true, data: rows, effects: listed.effects });
      return true;
    }
    await rctx.respondDomain(listed);
    return true;
  }

  if (method === "POST" && subpath === "/sessions/sync") {
    if (!rctx.requireOwner()) return true;
    const stats = deps.syncHostSessions
      ? await deps.syncHostSessions()
      : { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0 };
    rctx.sendJson(200, true, stats, null);
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "sessions" && seg[2] === "claim" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.claimSessionToProject(
        seg[1]!,
        String(b.projectId ?? ""),
        typeof b.streamId === "string" ? b.streamId : null,
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "sessions" && seg[2] === "unclaim" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    await rctx.respondDomain(
      deps.engine.unclaimSessionFromProject(seg[1]!, actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "sessions" && seg[2] === "bot" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.switchSessionBot(seg[1]!, String(b.botId ?? ""), actor, rctx.panelAttribution(isOwner, actor)),
    );
    return true;
  }

  if (method === "GET" && subpath === "/presence") {
    await rctx.respondDomain(deps.engine.listPresence(sp.get("projectId")));
    return true;
  }

  if (method === "GET" && subpath === "/rooms") {
    await rctx.respondDomain(deps.engine.listRooms(sp.get("projectId")));
    return true;
  }

  if (method === "POST" && subpath === "/rooms") {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actor = rctx.actorFromBody(b, isOwner);
    await rctx.respondDomain(
      deps.engine.createRoom(
        typeof b.projectId === "string" && b.projectId.length > 0 ? b.projectId : null,
        String(b.name ?? ""),
        String(b.topic ?? ""),
        actor,
        rctx.panelAttribution(isOwner, actor),
      ),
      201,
    );
    return true;
  }

  if (method === "GET" && seg.length === 3 && seg[0] === "rooms" && seg[2] === "messages" && SAFE_ID_RE.test(seg[1]!)) {
    const limit = Number(sp.get("limit") ?? 60);
    const res = deps.engine.listRoomMessages(seg[1]!, Number.isFinite(limit) ? limit : 60);
    if (!res.ok) {
      await rctx.respondDomain(res);
      return true;
    }
    // v2.10: attach "go to conversation" links (one batch lookup; archived/missing marked unavailable).
    const archivedSet = readArchivedSessionSet(rctx.getWorkspaceRegistry?.());
    const linked = res.data.length > 0 ? deps.engine.attachRoomSessionLinks(res.data, archivedSet) : null;
    await rctx.respondDomain(linked?.ok ? linked : res);
    return true;
  }

  if (method === "POST" && seg.length === 3 && seg[0] === "rooms" && seg[2] === "messages" && SAFE_ID_RE.test(seg[1]!)) {
    if (!rctx.requireOwner()) return true;
    // Image data URLs may be up to 2,000,000 chars each (×4) — opt into the larger attachment cap.
    const parsedBody = await rctx.readJsonBodyOrReply(ROOM_MESSAGE_ATTACHMENT_MAX_BODY_BYTES);
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const attachmentCheck = validateRoomMessageAttachments(b.attachments);
    if (!attachmentCheck.ok) {
      rctx.sendJson(400, false, null, { code: "ATTACHMENT_REJECTED", message: attachmentCheck.message });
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
    const rawBody = String(b.body ?? "");
    // `sf_room_messages.body` is non-empty (CHECK); an image-only message gets a placeholder.
    const bodyText = rawBody.trim().length > 0 ? rawBody : attachments.length > 0 ? "（图片）" : "";
    const hopCount =
      typeof b.hopCount === "number" && Number.isFinite(b.hopCount) && b.hopCount >= 0
        ? Math.min(16, Math.floor(b.hopCount))
        : 0;
    const recordOnly = b.dispatch === false || mentions?.includes("none") === true;
    const sessionUid = typeof b.sessionUid === "string" ? b.sessionUid : null;
    const botId = typeof b.botId === "string" ? b.botId : null;
    const senderOrigin =
      isOwner && sessionUid === null && botId === null && hopCount === 0
        ? "human_owner"
        : sessionUid !== null || botId !== null || hopCount > 0
          ? "bot"
          : "system";
    await rctx.respondDomain(
      deps.engine.postRoomMessage({
        roomId: seg[1]!,
        sessionUid,
        botId,
        actor: rctx.actorFromBody(b, isOwner),
        kind: validKind,
        body: bodyText,
        refs: Array.isArray(b.refs) ? b.refs.map(String) : [],
        attachments,
        threadId,
        hopCount,
        mentions,
        deliveryStatus: recordOnly ? "recorded" : "pending",
        deliveryDetail: { senderOrigin },
        dispatch: !recordOnly,
      }),
      201,
    );
    return true;
  }

  return false;
}
