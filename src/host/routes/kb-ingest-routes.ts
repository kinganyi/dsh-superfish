/**
 * Cold-start B routes: /superfish/api/v3/ingest/* (directory preview + durable ingest runs).
 */
import type { RouteContext } from "../route-helpers.ts";
import { readVerifiedOwnerContext } from "../route-helpers.ts";
import type { Sample3Runtime } from "../../app/one-self/runtime.ts";
import { OnboardingError } from "../../app/onboarding/scan-service.ts";

function attributionOf(rctx: RouteContext, suffix: string) {
  const verified = readVerifiedOwnerContext(rctx);
  return {
    actor: verified?.principalId && verified.principalId.trim().length > 0 ? verified.principalId : "owner",
    onBehalfOf: "human:owner",
    recordedBy: "panel:http",
    delegationRef: `owner_panel:${suffix}`,
  };
}

function sendOk(rctx: RouteContext, data: unknown): true {
  if (data && typeof data === "object" && "ok" in data && data.ok === false) {
    const code = "code" in data ? String(data.code) : "INGEST_INCOMPLETE";
    const missing = "missingPorts" in data && Array.isArray(data.missingPorts) && data.missingPorts.length;
    rctx.sendJson(missing ? 503 : 409, false, data, { code, message: missing ? "初建服务未完整配置，请核对未写入的项目。" : "有项目未完成，请核对回执。" });
    return true;
  }
  rctx.sendJson(200, true, data, null);
  return true;
}

function str(value: unknown): string { return typeof value === "string" ? value : ""; }

function selectionIds(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string")) {
    throw new OnboardingError("INVALID_SELECTION", "勾选列表格式不正确，请检查后重试", 400);
  }
  return value;
}

export async function tryHandleKbIngestRoute(runtime: Sample3Runtime, rctx: RouteContext): Promise<boolean> {
  const path = rctx.subpath.replace(/\/+$/, "") || "/";
  if (!(path === "/ingest" || path.startsWith("/ingest/"))) return false;
  if (!rctx.requireOwner()) return true;
  try {
    if (rctx.method === "GET") {
      if (path === "/ingest/runs/status") return sendOk(rctx, runtime.ingest.getStatus(str(rctx.sp.get("runId"))));
      return false;
    }
    if (rctx.method !== "POST") return false;
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const body = parsed.body;
    switch (path) {
      case "/ingest/preview-directory":
        return sendOk(rctx, runtime.ingest.previewDirectory({
          source: body.source === undefined ? undefined : str(body.source), directoryName: body.directoryName === undefined ? undefined : str(body.directoryName),
        }));
      case "/ingest/runs/start":
        return sendOk(rctx, runtime.ingest.startRun({
          source: body.source === undefined ? undefined : str(body.source),
          directoryName: str(body.directoryName) || undefined,
          clientRequestId: body.clientRequestId === undefined ? undefined : str(body.clientRequestId),
          maxTokens: body.maxTokens === undefined ? undefined : Number(body.maxTokens),
        }));
      case "/ingest/runs/pause":
        return sendOk(rctx, runtime.ingest.pause(str(body.runId)));
      case "/ingest/runs/resume":
        return sendOk(rctx, runtime.ingest.resume(str(body.runId)));
      case "/ingest/runs/confirm": {
        const noteIds = selectionIds(body.selectedNoteIds);
        const memIds = selectionIds(body.selectedMemoryIds);
        return sendOk(rctx, await runtime.ingest.confirm(str(body.runId), noteIds, memIds, attributionOf(rctx, "ingest_confirm")));
      }
      case "/ingest/runs/rollback":
        return sendOk(rctx, await runtime.ingest.rollback(str(body.runId), attributionOf(rctx, "ingest_rollback")));
      default:
        return false;
    }
  } catch (err) {
    if (err instanceof OnboardingError) {
      rctx.sendJson(err.status, false, null, { code: err.code, message: err.message });
      return true;
    }
    rctx.sendJson(500, false, null, { code: "INGEST_INTERNAL", message: "知识初建服务暂时没有完成这次操作。" });
    return true;
  }
}
