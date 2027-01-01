import type { LibraryMutation } from "../../domain/library.ts";
import { LibraryError, type LibraryErrorCode } from "../../app/library-service.ts";
import type { RouteContext } from "../route-helpers.ts";

/**
 * Intake-only anti-enumeration reply: cross-project restriction, missing/deleted item and unknown
 * project id all return the exact same status, code and message (no item/credential/project oracle).
 */
const INTAKE_NOT_FOUND = {
  status: 404,
  code: "LIBRARY_NOT_FOUND",
  message: "资料不存在或当前项目无权处理，请刷新资料列表。",
} as const;

const INTAKE_ERROR_STATUS: Partial<Record<LibraryErrorCode, number>> = {
  LIBRARY_INVALID: 400,
  LIBRARY_PROJECT_REQUIRED: 400,
  LIBRARY_STALE: 409,
  LIBRARY_STATE_CONFLICT: 409,
  LIBRARY_DUPLICATE: 409,
  LIBRARY_SOURCE_INVALID: 409,
};

const INTAKE_FALLBACK_MESSAGE: Partial<Record<LibraryErrorCode, string>> = {
  LIBRARY_INVALID: "资料操作参数无效，请刷新后重试。",
  LIBRARY_PROJECT_REQUIRED: "缺少当前项目，请刷新项目资料后重试。",
  LIBRARY_STALE: "资料已更新，请刷新后重试。",
  LIBRARY_STATE_CONFLICT: "资料当前状态不支持此操作，请刷新资料列表。",
  LIBRARY_DUPLICATE: "已有相同位置、账号和环境的资料，请编辑原记录或更换环境。",
  LIBRARY_SOURCE_INVALID: "资料来源已变更或不可用，请刷新资料后重试。",
};

function safeIntakeMessage(message: unknown, fallback: string): string {
  return typeof message === "string" && message.trim().length > 0 && message.length <= 120
    && !/[\x00-\x1f\x7f]/.test(message)
    ? message
    : fallback;
}

function intakeFailure(error: LibraryError): { status: number; code: string; message: string } {
  if (error.code === "LIBRARY_NOT_FOUND" || error.code === "LIBRARY_PROJECT_FORBIDDEN"
    || (error.code === "LIBRARY_INVALID" && error.message === "找不到该项目。")) {
    return INTAKE_NOT_FOUND;
  }
  const status = INTAKE_ERROR_STATUS[error.code];
  if (!status) {
    // Unknown/unexpected LibraryError codes never echo arbitrary codes, statuses or internal messages.
    return { status: 400, code: "LIBRARY_INVALID", message: "资料操作未完成，请刷新后重试。" };
  }
  return {
    status,
    code: error.code,
    message: safeIntakeMessage(error.message, INTAKE_FALLBACK_MESSAGE[error.code] ?? "资料操作未完成，请刷新后重试。"),
  };
}

/** Project and system administration share the owner boundary. BOTs use a separate, session-bound tool. */
export async function tryHandleLibraryRoutes(ctx: RouteContext): Promise<boolean> {
  const { seg, method, subpath, sp, deps } = ctx;
  if (seg[0] !== "library") return false;
  if (!ctx.requireOwner()) return true;
  const service = deps.library;
  const canReply = () => !ctx.res.destroyed && !ctx.res.writableEnded && !ctx.res.headersSent && !ctx.req?.aborted;
  const reply = (status: number, ok: boolean, data: unknown, error: { code: string; message: string } | null) => {
    if (canReply()) {
      try { ctx.sendJson(status, ok, data, error); } catch { /* peer disconnected while writing */ }
    }
    return true;
  };
  const ok = (value: unknown) => reply(200, true, value, null);
  let intakeMutation = false;
  try {
    if (!service) throw new Error("Library not available");
    if (method === "GET") {
      switch (subpath) {
        case "/library": return ok(service.snapshot(sp.get("projectId") ?? undefined));
        case "/library/reads": return ok(service.recentReads(sp.get("id") ?? ""));
        case "/library/source": return ok(service.sourceText(sp.get("id") ?? ""));
        case "/library/history": return ok(service.history(sp.get("id") ?? ""));
        case "/library/search": return ok(service.find(sp.get("q") ?? ""));
        default: return false;
      }
    }
    if (method !== "POST") return false;
    if (ctx.res.destroyed || ctx.req?.aborted) return true;
    const parsed = await ctx.readJsonBodyOrReply(160 * 1024);
    if (!parsed || !canReply()) return true;
    const b = parsed.body;
    intakeMutation = subpath === "/library" && (b.action === "accept" || b.action === "ignore");
    switch (subpath) {
      case "/library": return ok(await service.mutate(b as unknown as LibraryMutation));
      case "/library/warm": {
        await service.warmOwner();
        return ok({ warmed: true });
      }
      case "/library/reveal": {
        if (typeof b.id !== "string" || typeof b.version !== "number") throw new LibraryError("凭据信息不完整，请刷新后重试。");
        return ok({ secret: await service.revealOwner(b.id, b.version) });
      }
      default: return false;
    }
  } catch (error) {
    if (intakeMutation && error instanceof LibraryError) {
      const mapped = intakeFailure(error);
      return reply(mapped.status, false, null, { code: mapped.code, message: mapped.message });
    }
    if (error instanceof LibraryError) {
      return reply(400, false, null, { code: "LIBRARY_INVALID", message: error.message });
    }
    return reply(503, false, null, { code: "LIBRARY_UNAVAILABLE", message: "资料服务暂不可用，请稍后重试。" });
  }
}
