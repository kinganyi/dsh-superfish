/**
 * Phase 1 onboarding guide preferences routes (`src/host/routes/onboarding-phase1-preferences.ts`).
 *
 * Zero SQL migration: reads/writes only the existing `sf_settings_kv` settings port under the
 * dedicated key `onboarding_guide_preferences_v1` (no shared preferences object, no other module).
 *
 * Wiring (PM assembly): add `tryHandleOnboardingPhase1PreferencesRoutes` to `DOMAIN_ROUTES`
 * in `src/host/panel-routes.ts`. `rctx.subpath` is relative to `/superfish/api`, so the final
 * URLs are `/superfish/api/onboarding/guide-preferences*` (outside the `/v3` sample dispatcher).
 *
 * - GET  /onboarding/guide-preferences        → { preferences, currentVersion }
 * - POST /onboarding/guide-preferences/card   (owner) body { version, action: "dismiss"|"complete", actor? }
 * - POST /onboarding/guide-preferences/task   (owner) body { runId, module, status, title?, resultEntry?, active?, actor? }
 * - POST /onboarding/guide-preferences/reset  (owner) reset task pointers only; history and results stay
 */
import {
  GUIDE_PREFERENCE_CURRENT_VERSION,
  type GuideCardAction,
} from "../../app/onboarding/guide-preferences/contract.ts";
import { OnboardingGuidePreferencesService } from "../../app/onboarding/guide-preferences/service.ts";
import type { DomainResult } from "../../domain/types.ts";
import type { RouteContext } from "../route-helpers.ts";

const BASE = "/onboarding/guide-preferences";
const CARD_PATH = `${BASE}/card`;
const TASK_PATH = `${BASE}/task`;
const RESET_PATH = `${BASE}/reset`;

function sendFailure(rctx: RouteContext, result: Extract<DomainResult<unknown>, { ok: false }>): true {
  const status = result.code.startsWith("INVALID_") ? 400 : 503;
  rctx.sendJson(status, false, null, { code: result.code, message: result.message });
  return true;
}

async function sendSuccess(
  rctx: RouteContext,
  result: Extract<DomainResult<unknown>, { ok: true }>,
): Promise<true> {
  if (result.effects.length > 0) await rctx.outbox.flush(result.effects);
  rctx.sendJson(
    200,
    true,
    { preferences: result.data, currentVersion: GUIDE_PREFERENCE_CURRENT_VERSION },
    null,
  );
  return true;
}

export async function tryHandleOnboardingPhase1PreferencesRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, subpath } = rctx;
  if (!(subpath === BASE || subpath.startsWith(`${BASE}/`))) return false;
  const service = new OnboardingGuidePreferencesService(rctx.deps.engine);

  if (method === "GET" && subpath === BASE) {
    const result = service.read();
    if (!result.ok) return sendFailure(rctx, result);
    return sendSuccess(rctx, result);
  }

  if (method !== "POST") return false;

  if (subpath === CARD_PATH) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const body = parsed.body;
    const actor = rctx.actorFromBody(body, rctx.isOwner);
    const attr = rctx.panelAttribution(rctx.isOwner, actor);
    const result = service.markCardAction(
      { version: body.version as string, action: body.action as GuideCardAction },
      actor,
      attr,
    );
    if (!result.ok) return sendFailure(rctx, result);
    return sendSuccess(rctx, result);
  }

  if (subpath === TASK_PATH) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const body = parsed.body;
    const actor = rctx.actorFromBody(body, rctx.isOwner);
    const attr = rctx.panelAttribution(rctx.isOwner, actor);
    const result = service.updateTask(body, actor, attr);
    if (!result.ok) return sendFailure(rctx, result);
    return sendSuccess(rctx, result);
  }

  if (subpath === RESET_PATH) {
    if (!rctx.requireOwner()) return true;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const body = parsed.body;
    const actor = rctx.actorFromBody(body, rctx.isOwner);
    const attr = rctx.panelAttribution(rctx.isOwner, actor);
    const result = service.resetTaskPointers(actor, attr);
    if (!result.ok) return sendFailure(rctx, result);
    return sendSuccess(rctx, result);
  }

  return false;
}
