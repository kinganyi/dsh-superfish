import { CompanionError, isCompanionRecordKind, type CompanionRecord, type CompanionRecordInput } from "../../domain/companion.ts";
import {
  CompanionAttemptRuntimeError,
  companionAttemptHttpStatus,
} from "../../app/companion-attempt-runtime.ts";
import { decideDesktopProposal, parseDesktopProposalRequest } from "../desktop-proposal.ts";
import { SAFE_ID_RE, type RouteContext } from "../route-helpers.ts";

function id(value: unknown): string {
  if (typeof value !== "string" || !SAFE_ID_RE.test(value)) throw new CompanionError("INVALID", "无效标识。");
  return value;
}

function kind(value: unknown): CompanionRecord["kind"] {
  if (isCompanionRecordKind(value)) return value;
  throw new CompanionError("INVALID", "未知记录类型。");
}

/** Even read access requires a verified owner. No tool, room or BOT inherits this identity. */
export async function tryHandleHomeRoutes(ctx: RouteContext): Promise<boolean> {
  const { method, subpath, sp, seg, res, deps } = ctx;
  if (seg[0] !== "companion") return false;
  if (!ctx.requireOwner()) return true;
  const home = deps.home;
  if (!home) {
    ctx.sendJson(503, false, null, { code: "UNAVAILABLE", message: "个人档案暂时无法打开，请检查控制库。" });
    return true;
  }
  const ok = (data: unknown) => {
    if (!res.destroyed) ctx.sendJson(200, true, data, null);
    return true;
  };
  const { store } = home;
  try {
    if (method === "GET") {
      const page = { offset: Number(sp.get("offset") || 0), limit: Number(sp.get("limit") || 40) };
      const q = sp.get("q")?.trim().slice(0, 160).toWellFormed();
      switch (subpath) {
        case "/companion": return ok(home.snapshot());
        case "/companion/threads": return ok(store.threads({ ...page, q }));
        case "/companion/messages": return ok(store.messages(id(sp.get("thread")), page));
        case "/companion/message": return ok(store.getMessage(id(sp.get("id"))));
        case "/companion/records": return ok(store.records({
          ...page, q, kind: sp.has("kind") ? kind(sp.get("kind")) : undefined, openOnly: sp.get("openOnly") === "1",
        }));
        case "/companion/history": return ok(store.history(id(sp.get("id"))));
        case "/companion/export": return ok(store.exportArchive());
        default: return false;
      }
    }
    if (method !== "POST") return false;
    // 32,000 control characters can expand to ~192 KiB once JSON-escaped; keep the
    // documented 32,000-unit origin limit reachable without a spurious 413.
    const parsed = await ctx.readJsonBodyOrReply(256 * 1024);
    if (!parsed) return true;
    const b = parsed.body;
    home.assertIdle();
    switch (subpath) {
      case "/companion/ask": {
        const abort = new AbortController();
        const close = () => abort.abort();
        res.once?.("close", close);
        try {
          if (res.destroyed) return true;
          const turn = await home.ask({
            requestId: id(b.requestId), includeLocalHistory: b.includeLocalHistory === true, text: typeof b.text === "string" ? b.text : "",
            threadId: b.threadId == null ? undefined : id(b.threadId),
            previousId: b.previousId == null ? undefined : id(b.previousId),
            originId: b.originId == null ? undefined : id(b.originId),
          }, abort.signal);
          return ok(turn);
        } finally { res.off?.("close", close); }
      }
      case "/companion/preferences": {
        if (typeof b.modelRef !== "string" || typeof b.quiet !== "boolean" || typeof b.allowContext !== "boolean") {
          throw new CompanionError("INVALID", "请检查模型与上下文选项。");
        }
        return ok(store.configure({ modelRef: b.modelRef, quiet: b.quiet, allowContext: b.allowContext }));
      }
      case "/companion/save": {
        if (b.validUntil !== undefined && b.validUntil !== null && typeof b.validUntil !== "string") {
          throw new CompanionError("INVALID", "保留期限无效。");
        }
        const item: CompanionRecordInput = {
          id: b.id == null ? undefined : id(b.id),
          messageId: b.messageId == null ? undefined : id(b.messageId),
          kind: kind(b.kind), text: typeof b.text === "string" ? b.text : "",
          dueAt: b.dueAt === null || typeof b.dueAt === "string" ? b.dueAt : undefined,
          validUntil: b.validUntil === null || typeof b.validUntil === "string" ? b.validUntil : undefined,
          done: typeof b.done === "boolean" ? b.done : undefined,
          version: typeof b.version === "number" ? b.version : undefined,
        };
        return ok(store.saveRecord(item));
      }
      case "/companion/proposal": {
        // Owner-auth page decision for an ordinary pending proposal. The body may only name the
        // stored assistant message and save/dismiss; text/kind/dueAt always come from the store.
        return ok(decideDesktopProposal(store, parseDesktopProposalRequest(b)));
      }
      case "/companion/forget": return ok(store.deleteRecord(id(b.id)));
      case "/companion/delete-thread": return ok(store.deleteThread(id(b.id)));
      default: return false;
    }
  } catch (err) {
    if (res.destroyed) return true;
    if (err instanceof CompanionAttemptRuntimeError) {
      ctx.sendJson(companionAttemptHttpStatus(err.code), false, null, { code: err.code, message: err.message });
      return true;
    }
    if (err instanceof CompanionError) {
      const status = err.code === "NOT_FOUND" ? 404 : err.code === "CONFLICT" ? 409 : 400;
      ctx.sendJson(status, false, null, { code: err.code, message: err.message });
    } else {
      ctx.sendJson(500, false, null, { code: "COMPANION_ERROR", message: "此次操作未完成，请检查模型或本地档案后重试。" });
    }
    return true;
  }
}
