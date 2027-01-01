/**
 * First-run privacy gate routes (`src/host/routes/onboarding-phase1-gate.ts`).
 *
 * - GET  /onboarding/phase1/first-run-gate        → live `{ pending: boolean }` read
 * - POST /onboarding/phase1/first-run-gate/allow  → explicit owner allow + runtime resume
 *
 * The gate state lives in `sf_settings_kv` and is reached only through the host-injected
 * `deps.firstRunGate` port (never a second DB connection). Only the two explicit user-action
 * triggers in `FIRST_RUN_GATE_EXPLICIT_TRIGGERS` are accepted; intro close / dismiss / skip
 * and every other value are rejected with 400 before any write.
 */
import {
  FIRST_RUN_GATE_EXPLICIT_TRIGGERS,
  sanitizeFirstRunPublicMessage,
} from "../../app/onboarding/first-run-gate/index.ts";
import type { RouteContext } from "../route-helpers.ts";

const GATE_PATH = "/onboarding/phase1/first-run-gate";
const ALLOW_PATH = "/onboarding/phase1/first-run-gate/allow";

const EXPLICIT_TRIGGERS: ReadonlySet<string> = new Set<string>([
  FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
  FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
]);

const TRIGGER_REJECTION_CODES: ReadonlySet<string> = new Set<string>([
  "FIRST_RUN_GATE_TRIGGER_NOT_ALLOWED",
  "FIRST_RUN_GATE_TRIGGER_REQUIRED",
  "FIRST_RUN_GATE_TRIGGER_NOT_EXPLICIT",
]);

function errorDetail(err: unknown): string {
  return err instanceof Error && err.message.trim().length > 0 ? err.message.trim() : "未知错误";
}

function errorCode(err: unknown): string | null {
  if (err === null || typeof err !== "object") return null;
  const code = (err as { readonly code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : null;
}

function sendMethodNotAllowed(rctx: RouteContext, allowed: "GET" | "POST"): void {
  rctx.sendJson(405, false, null, {
    code: "METHOD_NOT_ALLOWED",
    message: allowed === "GET" ? "该接口仅支持 GET 请求。" : "该接口仅支持 POST 请求。",
  });
}

function sendPortUnavailable(rctx: RouteContext, action: string): void {
  rctx.sendJson(500, false, null, {
    code: "FIRST_RUN_GATE_UNAVAILABLE",
    message: `首启后台开关服务暂不可用，无法${action}。`,
  });
}

export async function tryHandleOnboardingPhase1GateRoutes(rctx: RouteContext): Promise<boolean> {
  const path = rctx.subpath.replace(/\/+$/, "") || "/";
  if (path !== GATE_PATH && path !== ALLOW_PATH) return false;
  if (!rctx.requireOwner()) return true;
  const gate = rctx.deps.firstRunGate;

  if (path === GATE_PATH) {
    if (rctx.method !== "GET") {
      sendMethodNotAllowed(rctx, "GET");
      return true;
    }
    if (!gate || typeof gate.readPending !== "function") {
      sendPortUnavailable(rctx, "读取状态");
      return true;
    }
    try {
      const pending: unknown = gate.readPending();
      if (typeof pending !== "boolean") {
        rctx.sendJson(500, false, null, {
          code: "FIRST_RUN_GATE_READ_INVALID",
          message: "首启后台开关状态读取结果无效。",
        });
        return true;
      }
      rctx.sendJson(200, true, { pending }, null);
    } catch (err) {
      rctx.sendJson(500, false, null, {
        code: "FIRST_RUN_GATE_READ_FAILED",
        message: `读取首启后台开关状态失败：${sanitizeFirstRunPublicMessage(errorDetail(err))}`,
      });
    }
    return true;
  }

  // ALLOW_PATH
  if (rctx.method !== "POST") {
    sendMethodNotAllowed(rctx, "POST");
    return true;
  }
  if (!gate || typeof gate.allowExplicit !== "function") {
    sendPortUnavailable(rctx, "放行后台");
    return true;
  }
  const parsed = await rctx.readJsonBodyOrReply();
  if (!parsed) return true;
  const trigger = parsed.body.trigger;
  if (typeof trigger !== "string" || !EXPLICIT_TRIGGERS.has(trigger)) {
    rctx.sendJson(400, false, null, {
      code: "FIRST_RUN_GATE_TRIGGER_NOT_ALLOWED",
      message: "仅支持显式操作触发放行：开始任务或允许后台运行。",
    });
    return true;
  }
  try {
    const rawOutcome: unknown = await gate.allowExplicit(trigger);
    if (
      rawOutcome === null
      || typeof rawOutcome !== "object"
      || (rawOutcome as { readonly pending?: unknown }).pending !== false
      || typeof (rawOutcome as { readonly changed?: unknown }).changed !== "boolean"
    ) {
      rctx.sendJson(500, false, null, {
        code: "FIRST_RUN_GATE_RESUME_INVALID",
        message: "后台恢复端口返回了无效结果，无法确认首启后台已放行。",
      });
      return true;
    }
    const outcome = rawOutcome as { readonly changed: boolean } & Record<string, unknown>;
    rctx.sendJson(200, true, { ...outcome, pending: false, changed: outcome.changed }, null);
  } catch (err) {
    const code = errorCode(err);
    if (code !== null && TRIGGER_REJECTION_CODES.has(code)) {
      rctx.sendJson(400, false, null, { code, message: sanitizeFirstRunPublicMessage(errorDetail(err)) });
      return true;
    }
    rctx.sendJson(500, false, null, {
      code: code ?? "FIRST_RUN_GATE_ALLOW_FAILED",
      message: `放行首启后台开关失败：${sanitizeFirstRunPublicMessage(errorDetail(err))}`,
    });
  }
  return true;
}
