/**
 * v3.1 Patrol Follow-up & Key Result Nudge Owner Routes
 * (`src/host/routes/projects-patrol-routes.ts`).
 *
 * Every write route is Owner-only (`requireOwner()` + four-slot panel attribution) and is NOT
 * exposed to the tool engine (`ENGINE_FOR_TOOLS_METHODS` excludes create/batch/urge/close/nudge).
 * Delivery results are re-read from the persisted room message after outbox flush; nothing here
 * ever claims "delivered" without a matching receipt.
 */
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";
import type { PatrolFollowupBatchItem, PatrolFollowupView } from "../../domain/patrol-followups.ts";
import type { RoomMessageView } from "../../domain/projects.ts";
import type { Effect } from "../../domain/types.ts";

function refreshedMessage(rctx: RouteContext, messageId: string | null): RoomMessageView | null {
  if (!messageId) return null;
  const res = rctx.engine.getRoomMessage(messageId);
  return res.ok ? res.data : null;
}

function refreshedFollowup(rctx: RouteContext, followupId: string): PatrolFollowupView | null {
  const res = rctx.engine.getPatrolFollowup(followupId);
  return res.ok ? res.data : null;
}

/**
 * If the outbox had no listener (standalone panel handler / fake outbox), fall back to the injected
 * steering dispatcher exactly like the owner steering route does. Only acts while still `pending`.
 */
async function dispatchIfStillPending(rctx: RouteContext, followup: PatrolFollowupView): Promise<void> {
  if (followup.lastDeliveryStatus !== "pending" || !followup.messageId || !followup.roomId) return;
  const dispatcher = rctx.steeringDispatcher;
  if (!dispatcher) return;
  try {
    await dispatcher.dispatchSteeringMessage({
      roomId: followup.roomId,
      messageId: followup.messageId,
      projectId: followup.projectId,
    });
  } catch {
    /* keep pending + last_error from the persisted message; never fake success */
  }
}

async function flushEffects(rctx: RouteContext, effects: readonly Effect[]): Promise<void> {
  if (effects.length === 0) return;
  await rctx.outbox.flush(effects);
}

function hydrateBatchItem(rctx: RouteContext, item: PatrolFollowupBatchItem): PatrolFollowupBatchItem {
  if (!item.ok || item.deduped || !item.followupId) return item;
  const fresh = refreshedFollowup(rctx, item.followupId);
  if (!fresh) return item;
  return { ...item, status: fresh.status, followup: fresh };
}

function messageDeliveryError(msg: RoomMessageView): string | null {
  const detail = (msg.deliveryDetail ?? {}) as Record<string, unknown>;
  const reason = typeof detail.reason === "string" && detail.reason.trim() ? detail.reason.trim() : null;
  const targets = Array.isArray(detail.targets) ? detail.targets : [];
  const parts: string[] = [];
  for (const raw of targets) {
    if (!raw || typeof raw !== "object") continue;
    const t = raw as Record<string, unknown>;
    const st = String(t.status ?? "");
    if (st === "queued" || st === "delivered") continue;
    const text = typeof t.reason === "string" && t.reason.trim() ? t.reason.trim() : typeof t.code === "string" && t.code.trim() ? t.code.trim() : "";
    if (text) parts.push(`${String(t.botName ?? "目标")}：${text}`);
  }
  if (reason) return reason;
  if (parts.length > 0) return [...new Set(parts)].join("；");
  if (msg.deliveryStatus === "pending") return "尚未收到投递回执（投递仍在等待 dispatcher 处理）";
  if (msg.deliveryStatus === "recorded") return "消息仅留痕，未匹配到可唤醒的负责人会话";
  return null;
}

export async function tryHandleProjectsPatrolRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, seg, sp, isOwner } = rctx;
  const engine = rctx.engine;

  // ── GET /projects/:key/patrol-followups?status=active|all ────────────────
  if (
    method === "GET"
    && seg.length === 3
    && seg[0] === "projects"
    && seg[2] === "patrol-followups"
  ) {
    const status = sp.get("status") === "all" ? "all" : "active";
    await rctx.respondDomain(engine.listPatrolFollowups(seg[1]!, { status }));
    return true;
  }

  // ── POST /projects/:key/patrol-followups {reminderKey} ───────────────────
  if (
    method === "POST"
    && seg.length === 3
    && seg[0] === "projects"
    && seg[2] === "patrol-followups"
  ) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, "human_gate:patrol.followup.create");
    const res = engine.createPatrolFollowup({
      projectKey: seg[1]!,
      reminderKey: String(b.reminderKey ?? ""),
      actorId: actor,
      actorKind: attr.actorKind,
      humanApprovalVerified: isOwner,
      attribution: attr.attribution,
    });
    if (!res.ok) {
      await rctx.respondDomain(res);
      return true;
    }
    await flushEffects(rctx, res.effects);
    let fresh = refreshedFollowup(rctx, res.data.followup.followupId);
    if (fresh) {
      await dispatchIfStillPending(rctx, fresh);
      fresh = refreshedFollowup(rctx, res.data.followup.followupId) ?? fresh;
    }
    const message = refreshedMessage(rctx, fresh?.messageId ?? res.data.message?.messageId ?? null);
    const followup = fresh ?? res.data.followup;
    rctx.sendJson(
      res.data.deduped ? 200 : 201,
      true,
      {
        followup,
        ...followup,
        reminder: res.data.reminder,
        deduped: res.data.deduped,
        message,
      },
      null,
    );
    return true;
  }

  // ── POST /projects/:key/patrol-followups/batch {reminderKeys?:[],all?:true} ──
  if (
    method === "POST"
    && seg.length === 4
    && seg[0] === "projects"
    && seg[2] === "patrol-followups"
    && seg[3] === "batch"
  ) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, "human_gate:patrol.followup.batch_create");
    const res = engine.createPatrolFollowupsBatch({
      projectKey: seg[1]!,
      reminderKeys: b.reminderKeys,
      all: b.all === true,
      actorId: actor,
      actorKind: attr.actorKind,
      humanApprovalVerified: isOwner,
      attribution: attr.attribution,
    });
    if (!res.ok) {
      await rctx.respondDomain(res);
      return true;
    }
    await flushEffects(rctx, res.effects);
    for (const item of res.data.items) {
      if (!item.ok || item.deduped || !item.followupId) continue;
      let fresh = refreshedFollowup(rctx, item.followupId);
      if (fresh) {
        await dispatchIfStillPending(rctx, fresh);
        fresh = refreshedFollowup(rctx, item.followupId) ?? fresh;
      }
    }
    const items = res.data.items.map((item) => hydrateBatchItem(rctx, item));
    rctx.sendJson(
      200,
      true,
      {
        ...res.data,
        items,
        createdCount: items.filter((x) => x.ok && !x.deduped).length,
        dedupedCount: items.filter((x) => x.ok && x.deduped).length,
        failedCount: items.filter((x) => !x.ok).length,
      },
      null,
    );
    return true;
  }

  // ── POST /projects/:key/patrol-followups/:id/urge ────────────────────────
  if (
    method === "POST"
    && seg.length === 5
    && seg[0] === "projects"
    && seg[2] === "patrol-followups"
    && seg[4] === "urge"
  ) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, "human_gate:patrol.followup.urge");
    const res = engine.urgePatrolFollowup({
      projectKey: seg[1]!,
      followupId: seg[3]!,
      actorId: actor,
      actorKind: attr.actorKind,
      humanApprovalVerified: isOwner,
      attribution: attr.attribution,
    });
    if (!res.ok) {
      await rctx.respondDomain(res);
      return true;
    }
    await flushEffects(rctx, res.effects);
    let fresh = refreshedFollowup(rctx, seg[3]!);
    if (fresh) {
      await dispatchIfStillPending(rctx, fresh);
      fresh = refreshedFollowup(rctx, seg[3]!) ?? fresh;
    }
    const followup = fresh ?? res.data.followup;
    const message = refreshedMessage(rctx, fresh?.messageId ?? res.data.message?.messageId ?? null);
    rctx.sendJson(
      200,
      true,
      { followup, ...followup, reminder: res.data.reminder, deduped: false, message },
      null,
    );
    return true;
  }

  // ── POST /projects/:key/patrol-followups/:id/close {reason,note?} ────────
  if (
    method === "POST"
    && seg.length === 5
    && seg[0] === "projects"
    && seg[2] === "patrol-followups"
    && seg[4] === "close"
  ) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, "human_gate:patrol.followup.close");
    const res = engine.closePatrolFollowup({
      projectKey: seg[1]!,
      followupId: seg[3]!,
      reason: b.reason,
      note: b.note,
      actorId: actor,
      actorKind: attr.actorKind,
      humanApprovalVerified: isOwner,
      attribution: attr.attribution,
    });
    if (!res.ok) {
      await rctx.respondDomain(res);
      return true;
    }
    await flushEffects(rctx, res.effects);
    const followup = refreshedFollowup(rctx, seg[3]!) ?? res.data;
    rctx.sendJson(200, true, { followup, ...followup }, null);
    return true;
  }

  // ── POST /projects/:key/key-results/:krId/nudge {note?} ──────────────────
  if (
    method === "POST"
    && seg.length === 5
    && seg[0] === "projects"
    && seg[2] === "key-results"
    && SAFE_ID_RE.test(seg[1]!)
    && SAFE_ID_RE.test(seg[3]!)
    && seg[4] === "nudge"
  ) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const actor = rctx.actorFromBody(b, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor, "human_gate:project.kr.nudge");
    const res = engine.nudgeKeyResult({
      projectKey: seg[1]!,
      krId: seg[3]!,
      note: b.note,
      actorId: actor,
      actorKind: attr.actorKind,
      humanApprovalVerified: isOwner,
      attribution: attr.attribution,
    });
    if (!res.ok) {
      await rctx.respondDomain(res);
      return true;
    }
    await flushEffects(rctx, res.effects);
    let data = res.data;
    if (data.mode === "steering" && data.messageId) {
      let msg = refreshedMessage(rctx, data.messageId);
      if (msg && msg.deliveryStatus === "pending" && rctx.steeringDispatcher && data.roomId) {
        try {
          await rctx.steeringDispatcher.dispatchSteeringMessage({
            roomId: data.roomId,
            messageId: data.messageId,
            projectId: data.projectId,
          });
        } catch {
          /* keep pending; handled below as honest failure */
        }
        msg = refreshedMessage(rctx, data.messageId);
      }
      if (msg) {
        const lastError = messageDeliveryError(msg);
        data = {
          ...data,
          message: msg,
          deliveryStatus: msg.deliveryStatus,
          deliveryDetail: msg.deliveryDetail,
          lastError,
        };
      }
      const okDelivery = ["queued", "delivered", "partial"].includes(data.deliveryStatus);
      if (!okDelivery) {
        rctx.sendJson(502, false, data, {
          code: "NUDGE_DELIVERY_FAILED",
          message: data.lastError ?? `关键成果催办未送达（${data.deliveryStatus}），不宣称已送达`,
        });
        return true;
      }
    }
    rctx.sendJson(200, true, data, null);
    return true;
  }

  return false;
}
