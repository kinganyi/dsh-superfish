/**
 * Sample 2 Backend — Context card + steering panel routes (orchestration surface).
 *
 *   GET  /context-card?sessionUid=...
 *   POST /context-card/assign-stream   (requireOwner; changes stream only, never title/role)
 *   GET  /steering-panel?projectKey=...
 *   POST /steering-panel/simulate-hop-block
 *   POST /steering-panel/owner-resume  (requireOwner; clears hopBlocked)
 */
import { SAMPLE2_MAIN_SESSION_UID, SAMPLE2_PROJECT_KEY } from "../../domain/bot-provisioning.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import {
  assignStream,
  getContextCard,
  getSteeringPanel,
  resolveContextCardSessionUid,
  setSteeringHopBlocked,
} from "../../storage/placement-store.ts";
import {
  sample2Error,
  sample2FromOutcome,
  sample2Ok,
  sample2OwnerRequired,
  type Sample2ApiRequest,
  type Sample2ApiResult,
} from "./runtime-options-routes.ts";

function bodyString(body: Record<string, unknown> | null, key: string): string {
  if (!body) return "";
  const value = body[key];
  return typeof value === "string" ? value.trim() : "";
}

export function handleOrchestrationRoutes(req: Sample2ApiRequest, db: SqlDatabase): Sample2ApiResult | null {
  if (req.method === "GET" && req.path === "/context-card") {
    const fromUid = (req.search.get("sessionUid") ?? "").trim();
    const fromSessionId = (req.search.get("sessionId") ?? "").trim();
    let sessionUid = fromUid || fromSessionId || SAMPLE2_MAIN_SESSION_UID;
    if (!fromUid && fromSessionId) {
      // W4 M2 FE O2: accept both parameter names — a host sessionId resolves through sf_sessions.
      const mapped = resolveContextCardSessionUid(db, fromSessionId);
      if (mapped) sessionUid = mapped;
    }
    let card = getContextCard(db, sessionUid);
    if (!card && fromUid) {
      const mapped = resolveContextCardSessionUid(db, fromUid);
      if (mapped) card = getContextCard(db, mapped);
    }
    if (!card) return sample2Error(404, "SESSION_NOT_FOUND", "找不到这个会话的上下文卡");
    return sample2Ok(card);
  }

  if (req.method === "POST" && req.path === "/context-card/assign-stream") {
    if (!req.isOwner) return sample2OwnerRequired();
    const sessionUid = bodyString(req.body, "sessionUid") || SAMPLE2_MAIN_SESSION_UID;
    const streamId = bodyString(req.body, "streamId");
    if (streamId.length === 0) return sample2Error(400, "STREAM_REQUIRED", "请选择要切换的工作线");
    return sample2FromOutcome(assignStream(db, sessionUid, streamId, req.now()));
  }

  if (req.method === "GET" && req.path === "/steering-panel") {
    const projectKey = (req.search.get("projectKey") ?? "").trim() || SAMPLE2_PROJECT_KEY;
    const panel = getSteeringPanel(db, projectKey);
    if (!panel) return sample2Error(404, "STEERING_PANEL_NOT_FOUND", "找不到这个项目的推进组");
    return sample2Ok(panel);
  }

  if (req.method === "POST" && req.path === "/steering-panel/simulate-hop-block") {
    if (!req.isOwner) return sample2OwnerRequired();
    const projectKey = bodyString(req.body, "projectKey") || (req.search.get("projectKey") ?? "").trim() || SAMPLE2_PROJECT_KEY;
    if (!setSteeringHopBlocked(db, projectKey, true, req.now())) {
      return sample2Error(404, "STEERING_PANEL_NOT_FOUND", "找不到这个项目的推进组");
    }
    return sample2Ok({ hopBlocked: true });
  }

  if (req.method === "POST" && req.path === "/steering-panel/owner-resume") {
    if (!req.isOwner) return sample2OwnerRequired();
    const projectKey = bodyString(req.body, "projectKey") || (req.search.get("projectKey") ?? "").trim() || SAMPLE2_PROJECT_KEY;
    if (!setSteeringHopBlocked(db, projectKey, false, req.now())) {
      return sample2Error(404, "STEERING_PANEL_NOT_FOUND", "找不到这个项目的推进组");
    }
    return sample2Ok({ hopBlocked: false });
  }

  return null;
}
