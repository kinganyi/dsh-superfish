/**
 * Loading tips settings routes (`src/host/routes/loading-tips-routes.ts`).
 *
 * Storage reuses the existing `sf_settings_kv` table through the engine's settings
 * port (key `loading_tips`, zero migration). Stored shape:
 *   { custom: boolean; tips: string[]; updatedAt: string }
 *
 * - GET  /loading-tips        (same as /settings/overview: no owner gate). Reads the
 *                              stored custom list tolerantly (`sanitizeStoredLoadingTips`)
 *                              so legacy >20 char rows are still returned for the settings
 *                              editor to slim; display code filters them out.
 * - POST /loading-tips        (owner only) strict validate (2–20 visible chars) + normalize
 *                              + persist custom list; invalid input never writes.
 * - POST /loading-tips/reset  (owner only) switch back to the built-in short list
 */
import {
  BUILTIN_LOADING_TIPS,
  normalizeLoadingTips,
  sanitizeStoredLoadingTips,
  type LoadingTipsPayload,
} from "../../shared/loading-tips.ts";
import type { RouteContext } from "../route-helpers.ts";

const SETTINGS_KEY = "loading_tips";

function defaultTips(): string[] {
  return [...BUILTIN_LOADING_TIPS];
}

export async function tryHandleLoadingTipsRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath, isOwner, deps } = rctx;

  if (method === "GET" && subpath === "/loading-tips") {
    const stored = deps.engine.getSetting(SETTINGS_KEY);
    // A failed read must never masquerade as "no custom tips saved": the settings
    // editor treats a successful GET as the saved list, so answering 200 + built-in
    // defaults here would let the next save overwrite the user's stored custom tips.
    // 503 keeps loading UIs on the built-in/existing list and shows the editor's
    // error + retry state instead.
    if (!stored.ok) {
      rctx.sendJson(503, false, null, {
        code: "LOADING_TIPS_READ_FAILED",
        message: "暂时无法读取加载提示文案，请稍后重试。",
      });
      return true;
    }
    let tips = defaultTips();
    let isCustom = false;
    let updatedAt: string | null = null;
    if (stored.data && typeof stored.data === "object") {
      const data = stored.data;
      if (typeof data.updatedAt === "string" && data.updatedAt.length > 0) {
        updatedAt = data.updatedAt;
      }
      if (data.custom === true) {
        // Tolerant read: a stored custom list that still contains legacy >20 char
        // sentences (or an old 1-char row) is returned as-is so the settings editor
        // can show and slim it instead of silently falling back to defaults and
        // overwriting the user's data on the next save. Over-long rows are never
        // displayed by loading UIs (the browser store and SfLoading filter them).
        const sanitized = sanitizeStoredLoadingTips(data.tips);
        if (sanitized.ok) {
          tips = sanitized.tips;
          isCustom = true;
        }
      }
    }
    const payload: LoadingTipsPayload = {
      tips,
      defaults: defaultTips(),
      isCustom,
      updatedAt,
    };
    rctx.sendJson(200, true, payload, null);
    return true;
  }

  if (method === "POST" && subpath === "/loading-tips") {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const body = parsed.body;
    const normalized = normalizeLoadingTips(body.tips);
    if (!normalized.ok) {
      rctx.sendJson(400, false, null, { code: normalized.code, message: normalized.message });
      return true;
    }
    const actor = rctx.actorFromBody(body, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    const updatedAt = new Date().toISOString();
    const result = deps.engine.updateSettings(
      SETTINGS_KEY,
      { custom: true, tips: normalized.tips, updatedAt },
      actor,
      attr,
    );
    if (!result.ok) {
      await rctx.respondDomain(result);
      return true;
    }
    if (result.effects.length > 0) await deps.outbox.flush(result.effects);
    rctx.sendJson(200, true, { saved: true, tips: normalized.tips, updatedAt }, null);
    return true;
  }

  if (method === "POST" && subpath === "/loading-tips/reset") {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const body = parsed.body;
    const actor = rctx.actorFromBody(body, isOwner);
    const attr = rctx.panelAttribution(isOwner, actor);
    const updatedAt = new Date().toISOString();
    const result = deps.engine.updateSettings(
      SETTINGS_KEY,
      { custom: false, tips: [], updatedAt },
      actor,
      attr,
    );
    if (!result.ok) {
      await rctx.respondDomain(result);
      return true;
    }
    if (result.effects.length > 0) await deps.outbox.flush(result.effects);
    rctx.sendJson(200, true, { saved: true, tips: defaultTips(), updatedAt }, null);
    return true;
  }

  return false;
}
