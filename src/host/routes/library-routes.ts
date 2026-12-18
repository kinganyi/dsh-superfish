import type { LibraryMutation } from "../../domain/library.ts";
import { LibraryError } from "../../app/library-service.ts";
import type { RouteContext } from "../route-helpers.ts";

/** Project and system administration share the owner boundary. BOTs use a separate, session-bound tool. */
export async function tryHandleLibraryRoutes(ctx: RouteContext): Promise<boolean> {
  const { seg, method, subpath, sp, deps } = ctx;
  if (seg[0] !== "library") return false;
  if (!ctx.requireOwner()) return true;
  const service = deps.library;
  const ok = (value: unknown) => {
    if (!ctx.res.destroyed) ctx.sendJson(200, true, value, null);
    return true;
  };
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
    const parsed = await ctx.readJsonBodyOrReply(160 * 1024);
    if (!parsed) return true;
    const b = parsed.body;
    switch (subpath) {
      case "/library": return ok(await service.mutate(b as unknown as LibraryMutation));
      case "/library/reveal": {
        if (typeof b.id !== "string" || typeof b.version !== "number") throw new LibraryError("请选择凭据版本。");
        return ok({ secret: await service.revealOwner(b.id, b.version) });
      }
      default: return false;
    }
  } catch (error) {
    if (!ctx.res.destroyed) {
      if (error instanceof LibraryError) ctx.sendJson(400, false, null, { code: "LIBRARY_INVALID", message: error.message });
      else ctx.sendJson(503, false, null, { code: "LIBRARY_UNAVAILABLE", message: "资料库暂不可用，请检查本机存储和凭据保护服务。" });
    }
    return true;
  }
}
