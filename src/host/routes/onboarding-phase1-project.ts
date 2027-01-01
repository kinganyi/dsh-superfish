/**
 * Onboarding phase 1 — project intake routes: /onboarding-phase1-project/*
 *
 * Mounted in DOMAIN_ROUTES of `src/host/panel-routes.ts`.
 * Endpoints (all owner-only; raw path keys in query or body always rejected):
 *   GET  /onboarding-phase1-project/catalog           (read-only; no guide creation, no scan, no model)
 *   GET  /onboarding-phase1-project/latest            (read-only persisted draft/result/in-flight recovery)
 *   GET  /onboarding-phase1-project/progress          (read-only real progress by clientRequestId)
 *   GET  /onboarding-phase1-project/directory/status  (read-only opaque-handle preview; basename/counts only)
 *   POST /onboarding-phase1-project/directory/pick    (official native directory picker -> opaque handle)
 *   POST /onboarding-phase1-project/guide             (explicit click: ensure guide workspace + session)
 *   POST /onboarding-phase1-project/analyze           (single directory handle / single workspace / legacy selection)
 *   POST /onboarding-phase1-project/commit            (formal project creation + session binding, idempotent)
 */
import type { RouteContext } from "../route-helpers.ts";
import { resolveHostServices } from "../../app/onboarding/project-intake/host-bridge.ts";
import { FIRST_RUN_GATE_EXPLICIT_TRIGGERS } from "../../app/onboarding/first-run-gate/index.ts";
import { sanitizeFirstRunPublicMessage } from "../../app/onboarding/first-run-gate/public-message.ts";
import { OnboardingError } from "../../app/onboarding/scan-service.ts";
import {
  projectIntakeErrorFallback,
  PROJECT_INTAKE_FAILED_MESSAGE,
  ProjectIntakeError,
  ProjectIntakeService,
  type ProjectIntakeServiceOptions,
} from "../../app/onboarding/project-intake/intake-service.ts";
import {
  handleOnboardingDirectoryPick,
  hasRawPathField,
  hasRawPathQuery,
  resolveCanonicalDirectoryGrants,
} from "./onboarding-directory-pick.ts";

export const ONBOARDING_PHASE1_PROJECT_PREFIX = "/onboarding-phase1-project";

function sendError(rctx: RouteContext, status: number, code: string, message: string): true {
  rctx.sendJson(status, false, null, { code, message });
  return true;
}

export function createProjectIntakeService(rctx: RouteContext): ProjectIntakeService {
  const controlDb = rctx.deps.controlDb;
  const dataDir = rctx.deps.dataDir;
  if (!controlDb || !dataDir) {
    throw new ProjectIntakeError("CONTROL_UNAVAILABLE", "项目数据暂未就绪，请稍后重试。", 503);
  }
  const sharedGrants = resolveCanonicalDirectoryGrants(controlDb, dataDir, rctx.deps.directoryGrants ?? null);
  const options: ProjectIntakeServiceOptions = {
    engine: rctx.deps.engine,
    controlDb,
    dataDir,
    library: rctx.deps.library ?? null,
    outbox: rctx.outbox,
    host: resolveHostServices(rctx.deps.ctx),
    attribution: rctx.panelAttribution(rctx.isOwner, "owner"),
    hostContext: rctx.deps.ctx,
    directoryHandles: sharedGrants?.handles ?? null,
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
  if (hasRawPathQuery(rctx.sp)) {
    return sendError(rctx, 400, "RAW_PATH_NOT_ACCEPTED", "不接受直接提交本地路径，请先通过系统目录选择器授权。");
  }
  try {
    if (path === `${ONBOARDING_PHASE1_PROJECT_PREFIX}/directory/pick`) {
      return await handleOnboardingDirectoryPick(rctx, {
        directoryGrants: rctx.deps.directoryGrants ?? null,
        fallbackName: "工作区目录",
      });
    }
    const service = createProjectIntakeService(rctx);
    if (rctx.method === "GET") {
      if (path === `${ONBOARDING_PHASE1_PROJECT_PREFIX}/catalog` || path === ONBOARDING_PHASE1_PROJECT_PREFIX) {
        rctx.sendJson(200, true, await service.catalog(), null);
        return true;
      }
      if (path === `${ONBOARDING_PHASE1_PROJECT_PREFIX}/latest`) {
        rctx.sendJson(200, true, service.latest(), null);
        return true;
      }
      if (path === `${ONBOARDING_PHASE1_PROJECT_PREFIX}/progress`) {
        rctx.sendJson(200, true, service.getProgress(rctx.sp?.get("clientRequestId") ?? ""), null);
        return true;
      }
      if (path === `${ONBOARDING_PHASE1_PROJECT_PREFIX}/directory/status`) {
        const handle = rctx.sp?.get("handle") ?? rctx.sp?.get("directoryName") ?? "";
        rctx.sendJson(200, true, await service.directoryStatus(handle), null);
        return true;
      }
      return sendError(rctx, 405, "METHOD_NOT_ALLOWED", "该入口只支持读取目录或提交归纳步骤。");
    }
    if (rctx.method !== "POST") {
      return sendError(rctx, 405, "METHOD_NOT_ALLOWED", "该入口只支持读取目录或提交归纳步骤。");
    }
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    if (hasRawPathField(parsed.body) || hasRawPathField(parsed.body.draft)) {
      return sendError(rctx, 400, "RAW_PATH_NOT_ACCEPTED", "不接受直接提交本地路径，请通过系统目录选择器授权。");
    }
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
        return sendError(rctx, 404, "NOT_FOUND", "没有这个项目创建入口。");
    }
  } catch (error) {
    if (error instanceof ProjectIntakeError) return fail(rctx, error);
    if (error instanceof OnboardingError) {
      return sendError(
        rctx,
        error.status,
        error.code,
        sanitizeFirstRunPublicMessage(error.message, projectIntakeErrorFallback(error.code)),
      );
    }
    console.error("[onboarding-phase1-project-route-error]", rctx.method, path, error);
    rctx.sendJson(500, false, null, {
      code: "PROJECT_INTAKE_FAILED",
      message: sanitizeFirstRunPublicMessage(null, PROJECT_INTAKE_FAILED_MESSAGE),
    });
    return true;
  }
}
