import type { RouteContext } from "../route-helpers.ts";
import { RailServiceError, sanitizeRailErrorText } from "../../app/sidebar-rail/rail-common.ts";
import { SidebarRailService, type RailSidebarEnginePort } from "../../app/sidebar-rail/sidebar-rail-service.ts";
import type { RailNotePatch } from "../../shared/sidebar-rail-contract.ts";

function partsOf(subpath: string): string[] {
  return subpath.split("/").filter(Boolean).map((part) => { try { return decodeURIComponent(part); } catch { return part; } });
}

function obj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function boolParam(v: string | null): boolean {
  return v === "1" || v === "true";
}

function pickPatch(source: Record<string, unknown>): RailNotePatch {
  const out: Record<string, unknown> = {};
  for (const key of ["title", "body", "color", "pinned", "done", "tags", "crossProject", "shareWithBot", "syncToLibrary"]) {
    if (Object.prototype.hasOwnProperty.call(source, key)) out[key] = source[key];
  }
  return out as RailNotePatch;
}

function respondFailure(rctx: RouteContext, error: unknown): true {
  if (error instanceof RailServiceError) {
    rctx.sendJson(error.status, false, null, { code: error.code, message: sanitizeRailErrorText(error.message) || "请求未能完成。" });
    return true;
  }
  rctx.sendJson(500, false, null, { code: "RAIL_INTERNAL_ERROR", message: "侧栏服务暂时不可用，请稍后重试" });
  return true;
}

/** 右侧栏「SuperFish 项目助手」R1 路由：全部 /n1/rail/*，全部先过 requireOwner()。 */
export async function handleSidebarRailRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath } = rctx;
  const seg = partsOf(subpath);
  if (seg.length < 2 || seg[0] !== "n1" || seg[1] !== "rail") return false;
  if (!rctx.requireOwner()) return true;
  const deps = rctx.deps;
  if (!deps.controlDb) {
    rctx.sendJson(503, false, null, { code: "RAIL_NOT_READY", message: "侧栏服务暂未就绪，请稍后重试" });
    return true;
  }
  try {
    const tables = deps.controlDb.prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('sf_rail_session_notes', 'sf_rail_delivery_receipts')",
    ).get();
    if (Number(tables?.n ?? 0) < 2) {
      rctx.sendJson(503, false, null, { code: "RAIL_NOT_READY", message: "侧栏数据表尚未就绪，请稍后重试" });
      return true;
    }
    const svc = new SidebarRailService({
      db: deps.controlDb, engine: deps.engine as unknown as RailSidebarEnginePort, library: deps.library,
      steeringDispatcher: rctx.steeringDispatcher ?? deps.steeringDispatcher, questionRouter: deps.questionRouter,
    });
    const q = (name: string): string => rctx.sp.get(name) ?? "";
    const body = async (): Promise<Record<string, unknown> | null> => {
      const parsed = await rctx.readJsonBodyOrReply();
      return parsed ? parsed.body : null;
    };

    if (method === "GET" && seg.length === 3 && seg[2] === "context") {
      rctx.sendJson(200, true, svc.getContext(q("sessionUid")), null); return true;
    }
    if (method === "GET" && ((seg.length === 4 && seg[2] === "context" && seg[3] === "receipt") || (seg.length === 3 && seg[2] === "context-receipt"))) {
      rctx.sendJson(200, true, svc.getContextReceipt(q("sessionUid")), null); return true;
    }
    if (method === "GET" && seg.length === 3 && seg[2] === "functions") {
      rctx.sendJson(200, true, svc.listAvailableFunctions(), null); return true;
    }
    if (method === "POST" && seg.length === 5 && seg[2] === "functions" && seg[4] === "mount") {
      const b = await body(); if (!b) return true;
      await rctx.respondDomain(await svc.mountFunctionResult({ sessionUid: String(b.sessionUid ?? ""), functionId: seg[3]!, note: typeof b.note === "string" ? b.note : undefined }, rctx.actorFromBody(b, rctx.isOwner)));
      return true;
    }
    if (method === "POST" && seg.length === 5 && seg[2] === "functions" && seg[4] === "unmount") {
      const b = await body(); if (!b) return true;
      await rctx.respondDomain(await svc.unmountFunctionResult({ sessionUid: String(b.sessionUid ?? ""), functionId: seg[3]! }, rctx.actorFromBody(b, rctx.isOwner)));
      return true;
    }
    if (method === "GET" && seg.length === 3 && seg[2] === "outcomes") {
      const filter = q("filter") || "review";
      rctx.sendJson(200, true, svc.listOutcomes({ sessionUid: q("sessionUid"), filter: filter as "review" | "active" | "done" }), null); return true;
    }

    if (method === "GET" && seg.length === 3 && seg[2] === "notes") {
      rctx.sendJson(200, true, svc.notes.listNotes({ sessionUid: q("sessionUid"), scope: q("scope") === "project" ? "project" : "session", includeDeleted: boolParam(rctx.sp.get("includeDeleted")), onlyDeleted: boolParam(rctx.sp.get("onlyDeleted")) }), null); return true;
    }
    if (method === "POST" && seg.length === 4 && seg[2] === "notes" && seg[3] === "sync") {
      const b = await body(); if (!b) return true;
      rctx.sendJson(200, true, await svc.notes.syncSessionNotes(String(b.sessionUid ?? "")), null); return true;
    }
    if (method === "POST" && seg.length === 3 && seg[2] === "notes") {
      const b = await body(); if (!b) return true;
      const note = await svc.notes.createNote({
        sessionUid: String(b.sessionUid ?? ""), body: String(b.body ?? ""), title: typeof b.title === "string" ? b.title : undefined,
        color: (b.color ?? null) as never, pinned: b.pinned as boolean | undefined, done: b.done as boolean | undefined,
        tags: b.tags as readonly string[] | undefined, crossProject: b.crossProject as boolean | undefined,
        shareWithBot: b.shareWithBot as boolean | undefined, syncToLibrary: b.syncToLibrary as boolean | undefined,
      });
      rctx.sendJson(200, true, { note }, null); return true;
    }
    if (method === "PATCH" && seg.length === 4 && seg[2] === "notes") {
      const b = await body(); if (!b) return true;
      const patch = b.patch !== undefined ? pickPatch(obj(b.patch)) : pickPatch(b);
      const revRaw: unknown = b.baseRevision;
      const baseRevision = typeof revRaw === "number" ? revRaw : typeof revRaw === "string" && revRaw.trim() !== "" ? Number(revRaw) : NaN;
      if (!Number.isInteger(baseRevision) || baseRevision < 1) throw new RailServiceError("BASE_REVISION_REQUIRED", "便签更新必须提供正整数 baseRevision。", 400);
      const note = await svc.notes.updateNote({ noteId: seg[3]!, baseRevision, patch });
      rctx.sendJson(200, true, { note }, null); return true;
    }
    if (method === "DELETE" && seg.length === 4 && seg[2] === "notes") {
      const qRaw: unknown = rctx.sp.get("baseRevision");
      let rawValue: unknown = qRaw;
      if (qRaw === null) { const b = await body(); if (!b) return true; rawValue = b.baseRevision; }
      const baseRevision = typeof rawValue === "number" ? rawValue : typeof rawValue === "string" && rawValue.trim() !== "" ? Number(rawValue) : NaN;
      if (!Number.isInteger(baseRevision) || baseRevision < 1) throw new RailServiceError("BASE_REVISION_REQUIRED", "删除便签必须提供正整数 baseRevision。", 400);
      const note = await svc.notes.deleteNote(seg[3]!, baseRevision);
      rctx.sendJson(200, true, { note }, null); return true;
    }
    if (method === "POST" && seg.length === 5 && seg[2] === "notes" && seg[4] === "restore") {
      const qRaw: unknown = rctx.sp.get("baseRevision");
      let rawValue: unknown = qRaw;
      if (qRaw === null) { const b = await body(); if (!b) return true; rawValue = b.baseRevision; }
      const baseRevision = typeof rawValue === "number" ? rawValue : typeof rawValue === "string" && rawValue.trim() !== "" ? Number(rawValue) : NaN;
      if (!Number.isInteger(baseRevision) || baseRevision < 1) throw new RailServiceError("BASE_REVISION_REQUIRED", "恢复便签必须提供正整数 baseRevision。", 400);
      rctx.sendJson(200, true, { note: await svc.notes.restoreNote(seg[3]!, baseRevision) }, null); return true;
    }
    if (method === "POST" && seg.length === 5 && seg[2] === "notes" && seg[4] === "send") {
      const b = await body(); if (!b) return true;
      rctx.sendJson(200, true, await svc.notes.sendNoteToSession({ noteId: seg[3]!, extraText: typeof b.extraText === "string" ? b.extraText : undefined, requestId: typeof b.requestId === "string" && b.requestId.trim() !== "" ? b.requestId.trim() : undefined, targetSessionUid: typeof b.targetSessionUid === "string" ? b.targetSessionUid : undefined }), null); return true;
    }

    if (method === "GET" && seg.length === 3 && seg[2] === "materials") {
      const limitRaw = Number(q("limit"));
      rctx.sendJson(200, true, svc.materials.searchMaterials({ sessionUid: q("sessionUid"), query: q("query") || undefined, kind: (q("kind") || "all") as never, limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined }), null); return true;
    }
    if (method === "GET" && seg.length === 4 && seg[2] === "materials") {
      rctx.sendJson(200, true, svc.materials.getMaterialDetail({ sessionUid: q("sessionUid"), materialId: seg[3]! }), null); return true;
    }
    if (method === "POST" && seg.length === 5 && seg[2] === "materials" && seg[4] === "authorize") {
      const b = await body(); if (!b) return true;
      rctx.sendJson(200, true, await svc.materials.authorizeMaterial({ sessionUid: String(b.sessionUid ?? ""), materialId: seg[3]!, scope: b.scope === "project" ? "project" : "session" }), null); return true;
    }
    if (method === "POST" && ((seg.length === 3 && seg[2] === "reference-basket") || (seg.length === 4 && seg[2] === "reference-basket" && seg[3] === "deliver"))) {
      const b = await body(); if (!b) return true;
      rctx.sendJson(200, true, await svc.materials.deliverReferenceBasket({
        fromSessionUid: String(b.fromSessionUid ?? ""), items: (Array.isArray(b.items) ? b.items : []) as never,
        target: (b.target === "seat" ? "seat" : "current"), targetSessionUid: typeof b.targetSessionUid === "string" ? b.targetSessionUid : undefined,
        instruction: typeof b.instruction === "string" ? b.instruction : undefined, requestId: String(b.requestId ?? ""),
      }), null); return true;
    }

    if (method === "GET" && seg.length === 3 && seg[2] === "inbox") {
      rctx.sendJson(200, true, svc.inbox.listInbox({ sessionUid: q("sessionUid"), scope: q("scope") === "project" ? "project" : "session" }), null); return true;
    }
    if (method === "POST" && seg.length === 6 && seg[2] === "inbox" && seg[3] === "questions" && seg[5] === "answer") {
      const b = await body(); if (!b) return true;
      const rawAnswers = Array.isArray(b.answers) ? b.answers : [];
      const answers = rawAnswers.filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object")).map((a) => ({
        id: typeof a.id === "string" ? a.id : "", selected: Array.isArray(a.selected) ? a.selected.map(String) : [],
        ...(typeof a.custom === "string" ? { custom: a.custom } : {}),
      }));
      rctx.sendJson(200, true, await svc.inbox.answerQuestion({ ticketId: seg[4]!, answers, requestId: typeof b.requestId === "string" ? b.requestId : undefined }), null); return true;
    }
    if (method === "POST" && seg.length === 6 && seg[2] === "inbox" && seg[3] === "approvals" && seg[5] === "decide") {
      const b = await body(); if (!b) return true;
      if (b.decision !== "approved" && b.decision !== "rejected") throw new RailServiceError("INVALID_DECISION", "审批结论必须为 approved 或 rejected。", 400);
      rctx.sendJson(200, true, await svc.inbox.decideApproval({ approvalId: seg[4]!, decision: b.decision, note: typeof b.note === "string" ? b.note : undefined, scope: b.scope === "session" ? "session" : "once" }), null); return true;
    }
    return false;
  } catch (error) {
    return respondFailure(rctx, error);
  }
}
