/**
 * Onboarding phase 1 — project intake routes: /onboarding-phase1-project/*
 *
 * Mount by adding `handleOnboardingPhase1ProjectRoutes` to the host panel's
 * DOMAIN_ROUTES (shared registration is owned by the integrator).
 * Endpoints:
 *   GET  /onboarding-phase1-project/catalog   (read-only; no guide creation, no scan, no model)
 *   GET  /onboarding-phase1-project/latest    (read-only persisted draft/result recovery; no model, no session read)
 *   POST /onboarding-phase1-project/guide     (explicit click: ensure guide workspace + session)
 *   POST /onboarding-phase1-project/analyze   (read selected real content, draft via host default model or local rules)
 *   POST /onboarding-phase1-project/commit    (formal project creation + session binding, idempotent)
 */
import type { RouteContext } from "../route-helpers.ts";
import { resolveHostServices } from "../../app/onboarding/project-intake/host-bridge.ts";
import { FIRST_RUN_GATE_EXPLICIT_TRIGGERS } from "../../app/onboarding/first-run-gate/index.ts";
import { sanitizeFirstRunPublicMessage } from "../../app/onboarding/first-run-gate/public-message.ts";
import {
  projectIntakeErrorFallback,
  PROJECT_INTAKE_FAILED_MESSAGE,
  ProjectIntakeError,
  ProjectIntakeService,
  type ProjectIntakeServiceOptions,
} from "../../app/onboarding/project-intake/intake-service.ts";

export const ONBOARDING_PHASE1_PROJECT_PREFIX = "/onboarding-phase1-project";

export function createProjectIntakeService(rctx: RouteContext): ProjectIntakeService {
  const controlDb = rctx.deps.controlDb;
  const dataDir = rctx.deps.dataDir;
  if (!controlDb || !dataDir) {
    throw new ProjectIntakeError("CONTROL_UNAVAILABLE", "项目数据暂未就绪，请稍后重试。", 503);
  }
  const options: ProjectIntakeServiceOptions = {
    engine: rctx.deps.engine,
    controlDb,
    dataDir,
    library: rctx.deps.library ?? null,
    outbox: rctx.outbox,
    host: resolveHostServices(rctx.deps.ctx),
    attribution: rctx.panelAttribution(rctx.isOwner, "owner"),
    hostContext: rctx.deps.ctx,
  };
  return new ProjectIntakeService(options);
}

function fail(rctx: RouteContext, error: ProjectIntakeError): true {
  const message = error.code === "PROJECT_INTAKE_FAILED"
    ? PROJECT_INTAKE_FAILED_MESSAGE
    : sanitizeFirstRunPublicMessage(error.message, projectIntakeErrorFallback(error.code));
  rctx.sendJson(error.status, false, null, { code: error.code, message });
  return true;
}

const FIRST_RUN_GATE_RESUME_FAILED_MESSAGE = "首启后台恢复未完成，请稍后重试。";

/**
 * Explicit user actions (guide / analyze / commit only) release the pending first-run gate
 * before the domain service runs. A false reading (legacy / already released) never calls
 * `allowExplicit`; a failed or invalid outcome fails the action honestly instead of pretending
 * the task started.
 */
async function releaseFirstRunGateIfPending(rctx: RouteContext): Promise<void> {
  const gate = rctx.deps.firstRunGate;
  if (!gate || typeof gate.readPending !== "function" || typeof gate.allowExplicit !== "function") return;
  let pending: unknown;
  try {
    pending = gate.readPending();
  } catch {
    throw new ProjectIntakeError("FIRST_RUN_GATE_RESUME_FAILED", FIRST_RUN_GATE_RESUME_FAILED_MESSAGE, 500);
  }
  if (pending !== true) return;
  let outcome: unknown;
  try {
    outcome = await gate.allowExplicit(FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask);
  } catch {
    throw new ProjectIntakeError("FIRST_RUN_GATE_RESUME_FAILED", FIRST_RUN_GATE_RESUME_FAILED_MESSAGE, 500);
  }
  if (
    outcome === null
    || typeof outcome !== "object"
    || (outcome as { readonly pending?: unknown }).pending !== false
    || typeof (outcome as { readonly changed?: unknown }).changed !== "boolean"
  ) {
    throw new ProjectIntakeError("FIRST_RUN_GATE_RESUME_FAILED", FIRST_RUN_GATE_RESUME_FAILED_MESSAGE, 500);
  }
}

export async function handleOnboardingPhase1ProjectRoutes(rctx: RouteContext): Promise<boolean> {
  const path = rctx.subpath.replace(/\/+$/, "") || "/";
  if (!(path === ONBOARDING_PHASE1_PROJECT_PREFIX || path.startsWith(`${ONBOARDING_PHASE1_PROJECT_PREFIX}/`))) {
    return false;
  }
  if (!rctx.requireOwner()) return true;
  try {
    const service = createProjectIntakeService(rctx);
    if (rctx.method === "GET" && (path === `${ONBOARDING_PHASE1_PROJECT_PREFIX}/catalog` || path === ONBOARDING_PHASE1_PROJECT_PREFIX)) {
      rctx.sendJson(200, true, await service.catalog(), null);
      return true;
    }
    if (rctx.method === "GET" && path === `${ONBOARDING_PHASE1_PROJECT_PREFIX}/latest`) {
      rctx.sendJson(200, true, service.latest(), null);
      return true;
    }
    if (rctx.method !== "POST") {
      rctx.sendJson(405, false, null, { code: "METHOD_NOT_ALLOWED", message: "该入口只支持读取目录或提交归纳步骤。" });
      return true;
    }
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    switch (path) {
      case `${ONBOARDING_PHASE1_PROJECT_PREFIX}/guide`:
        await releaseFirstRunGateIfPending(rctx);
        rctx.sendJson(200, true, await service.prepareGuide(), null);
        return true;
      case `${ONBOARDING_PHASE1_PROJECT_PREFIX}/analyze`:
        await releaseFirstRunGateIfPending(rctx);
        rctx.sendJson(200, true, await service.analyze(parsed.body), null);
        return true;
      case `${ONBOARDING_PHASE1_PROJECT_PREFIX}/commit`:
        await releaseFirstRunGateIfPending(rctx);
        rctx.sendJson(200, true, await service.commit(parsed.body), null);
        return true;
      default:
        rctx.sendJson(404, false, null, { code: "NOT_FOUND", message: "没有这个项目创建入口。" });
        return true;
    }
  } catch (error) {
    if (error instanceof ProjectIntakeError) return fail(rctx, error);
    console.error("[onboarding-phase1-project-route-error]", rctx.method, path, error);
    rctx.sendJson(500, false, null, {
      code: "PROJECT_INTAKE_FAILED",
      message: sanitizeFirstRunPublicMessage(null, PROJECT_INTAKE_FAILED_MESSAGE),
    });
    return true;
  }
}
