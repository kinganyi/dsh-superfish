/**
 * Attention Queue & Unified Outbound Notification HTTP Routes (`src/host/routes/attention-routes.ts`).
 */
import type { ActorKind } from "../../domain/executors-policy.ts";
import type { AttentionKind, AttentionStatus } from "../../domain/storage-port.ts";
import { VALID_ATTENTION_KINDS, type NotificationStyle } from "../channel-notifier.ts";
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";

const VALID_ATTENTION_STATUSES: ReadonlySet<string> = new Set([
  "open",
  "delivered",
  "acked",
  "snoozed",
  "dismissed",
  "escalated",
  "expired",
  "suppressed",
]);

export async function tryHandleAttentionRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath, seg, sp, isOwner, deps } = rctx;

  if (method === "GET" && subpath === "/attention") {
    const rawStatus = sp.get("status")?.trim() ?? "";
    const status = VALID_ATTENTION_STATUSES.has(rawStatus) ? (rawStatus as AttentionStatus) : undefined;
    const projectId = sp.get("projectId")?.trim() || undefined;
    const topicKey = sp.get("topicKey")?.trim() || undefined;
    const rawLimit = Number(sp.get("limit"));
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;
    await rctx.respondDomain(
      deps.engine.listAttentionItems({
        status,
        projectId,
        topicKey,
        limit,
      }),
    );
    return true;
  }

  if (
    method === "POST"
    && seg.length === 3
    && seg[0] === "attention"
    && (seg[2] === "ack" || seg[2] === "dismiss")
    && SAFE_ID_RE.test(seg[1]!)
  ) {
    if (!rctx.requireOwner()) return true;
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const actor = rctx.actorFromBody(parsedBody.body, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    const resDomain =
      seg[2] === "ack"
        ? deps.engine.ackAttentionItem(seg[1]!, actor, attr)
        : deps.engine.dismissAttentionItem(seg[1]!, actor, attr);
    await rctx.respondDomain(resDomain);
    return true;
  }

  if (method === "POST" && subpath === "/notify") {
    if (!rctx.requireOwner()) return true;
    if (!deps.channelNotifier) {
      rctx.sendJson(503, false, null, {
        code: "NOTIFIER_UNAVAILABLE",
        message: "ChannelNotifier not attached",
      });
      return true;
    }
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
    const actorKind = ["human", "principal", "citizen", "bot", "worker", "plugin", "panel"].includes(
      String(b.actorKind),
    )
      ? (String(b.actorKind) as ActorKind)
      : "human";
    const actor = rctx.actorFromBody(b, isOwner);
    const style: NotificationStyle = b.style === "direct" ? "direct" : "notify";
    const kind = VALID_ATTENTION_KINDS.has(String(b.kind)) ? (String(b.kind) as AttentionKind) : "alert";
    const out = await deps.channelNotifier.dispatch({
      channel: String(b.channel ?? "web"),
      style,
      title: String(b.title ?? ""),
      content: String(b.content ?? ""),
      topicKey: typeof b.topicKey === "string" ? b.topicKey : undefined,
      projectKey: typeof b.projectKey === "string" ? b.projectKey : undefined,
      projectId: typeof b.projectId === "string" ? b.projectId : undefined,
      kind,
      actorKind,
      actorId: actor,
      humanApprovalId: typeof b.humanApprovalId === "string" ? b.humanApprovalId : undefined,
      humanConfirmed: b.humanConfirmed === true,
      verifiedHumanOwner: isOwner,
      dryRun: b.dryRun === true,
      attribution: {
        actorKind,
        actorId: actor,
        onBehalfOf: isOwner ? "human:owner" : null,
        recordedBy: "panel:http",
        delegationRef: typeof b.humanApprovalId === "string" ? b.humanApprovalId : null,
      },
    });
    const statusCode = out.ok
      ? 200
      : out.code === "POLICY_DENIED" || out.code === "HUMAN_APPROVAL_REQUIRED" || out.code === "OWNER_REQUIRED"
        ? 403
        : 400;
    rctx.sendJson(statusCode, out.ok, out, out.ok ? null : { code: out.code, message: out.message });
    return true;
  }

  return false;
}
