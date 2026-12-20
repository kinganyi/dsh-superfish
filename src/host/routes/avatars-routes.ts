/**
 * Owner-only Remote Avatar endpoint administration routes (minimal Phase1A runtime path).
 *
 *   GET  /avatars/endpoints
 *   POST /avatars/endpoints                 {membershipId,nodeId,remoteDshHome?,remoteProfile?,workspaceDir?,enabled?}
 *   POST /avatars/endpoints/:id/probe
 *   POST /avatars/endpoints/:id/enable      (resume too; always re-probes real ACL + worker capability)
 *   POST /avatars/endpoints/:id/pause
 *   POST /avatars/endpoints/:id/retire
 *   POST /avatars/endpoints/:id/switch      {nodeId,remoteDshHome?,remoteProfile?,workspaceDir?}
 *
 * Every mutation requires the verified human owner principal (`requireOwner`) and maps that to an
 * AvatarOwnerAction with a complete four-slot attribution envelope. Capabilities are never accepted
 * from the request body: they come exclusively from the real remote worker preflight/ACL probe.
 */
import type { AvatarEndpointRecord } from "../../domain/avatar.ts";
import type { AvatarOwnerAction } from "../../app/avatar-service.ts";
import type { AvatarProbeFailure, AvatarProbeSuccess } from "../../app/avatar-relay.ts";
import type { RouteContext } from "../route-helpers.ts";
import { SAFE_ID_RE } from "../route-helpers.ts";

function errorStatus(code: string): number {
  if (code === "HUMAN_GATE_REQUIRED" || code === "AVATAR_FORBIDDEN") return 403;
  if (code.endsWith("NOT_FOUND")) return 404;
  if (code === "AVATAR_UNAVAILABLE" || code === "STATION_ACL_UNSAFE" || code === "TRANSPORT_UNAVAILABLE") return 503;
  if (code.includes("CONFLICT") || code === "AVATAR_SWITCH_BUSY" || code === "ENDPOINT_ALREADY_BOUND" || code === "PROTOCOL_UNSUPPORTED") return 409;
  return 400;
}

function sendAvatarError(rctx: RouteContext, code: string, message: string, status = errorStatus(code)): void {
  rctx.sendJson(status, false, null, { code, message });
}

function ownerActor(rctx: RouteContext, actorId: string, action: string): AvatarOwnerAction {
  const attr = rctx.panelAttribution(rctx.isOwner, actorId, `human_gate:${action}`);
  return {
    actorId,
    humanApprovalVerified: rctx.isOwner === true,
    attribution: { ...attr.attribution, recordedBy: "panel:avatar", delegationRef: `human_gate:${action}` },
  };
}

function sendEndpoint(rctx: RouteContext, endpoint: AvatarEndpointRecord, status = 200): void {
  rctx.sendJson(status, true, { endpoint }, null);
}

async function runProbe(
  rctx: RouteContext,
  node: { readonly nodeId: string; readonly host: string; readonly sshUser: string; readonly port: number; readonly workDir: string },
  probeId: string,
): Promise<AvatarProbeSuccess | AvatarProbeFailure> {
  const relay = rctx.deps.avatarRelay;
  if (!relay) return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: "Avatar Relay 未装配", retryable: false };
  try {
    return await relay.probeEndpoint({
      nodeId: node.nodeId, host: node.host, sshUser: node.sshUser,
      port: Number(node.port), workDir: node.workDir,
    }, probeId);
  } catch (err) {
    return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: err instanceof Error ? err.message : String(err), retryable: true };
  }
}

function safeProbeId(prefix: string, id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 90);
  return `${prefix}-${cleaned || "node"}`.slice(0, 120);
}

export async function tryHandleAvatarsRoutes(rctx: RouteContext): Promise<boolean> {
  const { method, seg, deps } = rctx;
  if (seg.length === 0 || seg[0] !== "avatars") return false;
  if (!rctx.requireOwner()) return true;
  const svc = deps.avatarService;
  if (!svc) {
    sendAvatarError(rctx, "AVATAR_UNAVAILABLE", "AvatarService 未装配", 503);
    return true;
  }
  const engine = deps.engine;
  if (seg.length === 2 && seg[1] === "overview" && method === "GET") {
    rctx.sendJson(200, true, svc.getOwnerOverview(), null);
    return true;
  }
  if (seg.length === 2 && seg[1] === "bridges" && method === "GET") {
    const overview = svc.getOwnerOverview();
    rctx.sendJson(200, true, { bridges: overview.bridges, pendingBridges: overview.pendingBridges }, null);
    return true;
  }
  if (seg.length === 2 && seg[1] === "answer-key" && method === "POST") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const key = svc.ensureAnswerKey();
    if (!key.ok) { sendAvatarError(rctx, key.code, key.message); return true; }
    rctx.sendJson(200, true, { key: key.data, trust: svc.getAnswerTrustStore() }, null);
    return true;
  }
  if (seg.length === 3 && seg[1] === "bridges" && SAFE_ID_RE.test(seg[2]!) && method === "GET") {
    const request = svc.getBridgeRequestForRuntime(seg[2]!);
    if (!request) { sendAvatarError(rctx, "ANSWER_NOT_REQUESTED", "bridge request 不存在", 404); return true; }
    rctx.sendJson(200, true, { bridgeRequest: request, answerSignature: request.answerSignature }, null);
    return true;
  }
  if (seg.length === 4 && seg[1] === "bridges" && SAFE_ID_RE.test(seg[2]!) && seg[3] === "retry-preview" && method === "GET") {
    const actorId = rctx.actorFromBody({}, true);
    const res = svc.getBridgeRetryPreview(ownerActor(rctx, actorId, "avatar.bridge.retry_preview"), seg[2]!);
    if (!res.ok) { sendAvatarError(rctx, res.code, res.message); return true; }
    rctx.sendJson(200, true, { preview: res.data }, null);
    return true;
  }
  if (seg.length === 4 && seg[1] === "bridges" && SAFE_ID_RE.test(seg[2]!) && seg[3] === "respond" && method === "POST") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const actorId = rctx.actorFromBody(parsed.body, true);
    const res = svc.respondBridgeAsOwner(ownerActor(rctx, actorId, "avatar.bridge.respond"), {
      bridgeRequestId: seg[2]!, answer: parsed.body.answer,
    });
    if (!res.ok) { sendAvatarError(rctx, res.code, res.message); return true; }
    rctx.sendJson(200, true, res.data, null);
    return true;
  }
  if (seg.length === 4 && seg[1] === "bridges" && SAFE_ID_RE.test(seg[2]!) && seg[3] === "retry" && method === "POST") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const actorId = rctx.actorFromBody(parsed.body, true);
    const res = svc.retryFromBridge(ownerActor(rctx, actorId, "avatar.bridge.retry"), {
      bridgeRequestId: seg[2]!, confirmationHash: parsed.body.confirmationHash,
      reason: parsed.body.reason, answer: parsed.body.answer,
    });
    if (!res.ok) { sendAvatarError(rctx, res.code, res.message); return true; }
    rctx.sendJson(200, true, res.data, null);
    return true;
  }
  if (seg.length === 2 && seg[1] === "endpoints" && method === "GET") {
    rctx.sendJson(200, true, { endpoints: svc.listAllEndpoints() }, null);
    return true;
  }
  if (seg.length === 2 && seg[1] === "endpoints" && method === "POST") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const membershipId = typeof b.membershipId === "string" ? b.membershipId.trim() : "";
    const nodeId = typeof b.nodeId === "string" ? b.nodeId.trim() : "";
    if (!membershipId || !nodeId) { sendAvatarError(rctx, "INVALID_ARGUMENT", "membershipId 与 nodeId 必填"); return true; }
    const nodeRes = engine.getRuntimeNode(nodeId);
    if (!nodeRes.ok) { sendAvatarError(rctx, "NODE_NOT_FOUND", nodeRes.message); return true; }
    const node = nodeRes.data;
    const probe = await runProbe(rctx, node, safeProbeId("probe-bind", node.nodeId));
    if (!probe.ok) { sendAvatarError(rctx, probe.code, probe.message, probe.retryable ? 502 : errorStatus(probe.code)); return true; }
    const actorId = rctx.actorFromBody(b, rctx.isOwner);
    const res = svc.bindEndpoint(ownerActor(rctx, actorId, "avatar.endpoint.bind"), {
      membershipId, nodeId,
      ...(typeof b.remoteDshHome === "string" ? { remoteDshHome: b.remoteDshHome } : {}),
      ...(typeof b.remoteProfile === "string" ? { remoteProfile: b.remoteProfile } : {}),
      ...(typeof b.workspaceDir === "string" ? { workspaceDir: b.workspaceDir } : {}),
      protocolVersion: 2,
      enabled: b.enabled !== false,
      capabilities: probe.capabilities,
    });
    if (!res.ok) { sendAvatarError(rctx, res.code, res.message); return true; }
    sendEndpoint(rctx, res.data.endpoint, 201);
    return true;
  }
  if (seg.length < 3 || seg[1] !== "endpoints" || !SAFE_ID_RE.test(seg[2]!)) return false;
  const endpointId = seg[2]!;
  const ep = svc.getEndpointById(endpointId);
  if (!ep) { sendAvatarError(rctx, "ENDPOINT_NOT_FOUND", "endpoint 不存在"); return true; }
  if (seg.length === 4 && seg[3] === "provision-answer-trust" && method === "POST") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const relay = deps.avatarRelay;
    if (!relay) { sendAvatarError(rctx, "TRANSPORT_UNAVAILABLE", "Avatar Relay 未装配", 503); return true; }
    const trust = svc.getAnswerTrustStore();
    const installed = await relay.provisionAnswerTrust(ep, trust);
    if (!installed.ok) { sendAvatarError(rctx, installed.code, installed.message, 502); return true; }
    rctx.sendJson(200, true, { provisioned: true, keyCount: installed.keyCount, trust }, null);
    return true;
  }
  if (seg.length === 4 && seg[3] === "probe" && method === "POST") {
    const nodeRes = engine.getRuntimeNode(ep.nodeId);
    if (!nodeRes.ok) { sendAvatarError(rctx, "NODE_NOT_FOUND", nodeRes.message); return true; }
    const probe = await runProbe(rctx, nodeRes.data, endpointId);
    if (!probe.ok) { sendAvatarError(rctx, probe.code, probe.message, probe.retryable ? 502 : errorStatus(probe.code)); return true; }
    rctx.sendJson(200, true, { capabilities: probe.capabilities, preflight: probe.preflight }, null);
    return true;
  }
  if (seg.length === 4 && (seg[3] === "enable" || seg[3] === "resume") && method === "POST") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const nodeRes = engine.getRuntimeNode(ep.nodeId);
    if (!nodeRes.ok) { sendAvatarError(rctx, "NODE_NOT_FOUND", nodeRes.message); return true; }
    const probe = await runProbe(rctx, nodeRes.data, endpointId);
    if (!probe.ok) { sendAvatarError(rctx, probe.code, probe.message, probe.retryable ? 502 : errorStatus(probe.code)); return true; }
    const actorId = rctx.actorFromBody(b, rctx.isOwner);
    const res = svc.enableEndpoint(ownerActor(rctx, actorId, "avatar.endpoint.enable"), endpointId, {
      protocolVersion: 2, capabilities: probe.capabilities,
    });
    if (!res.ok) { sendAvatarError(rctx, res.code, res.message); return true; }
    sendEndpoint(rctx, res.data.endpoint);
    return true;
  }
  if (seg.length === 4 && seg[3] === "pause" && method === "POST") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const actorId = rctx.actorFromBody(parsed.body, rctx.isOwner);
    const res = svc.pauseEndpoint(ownerActor(rctx, actorId, "avatar.endpoint.pause"), endpointId);
    if (!res.ok) { sendAvatarError(rctx, res.code, res.message); return true; }
    sendEndpoint(rctx, res.data.endpoint);
    return true;
  }
  if (seg.length === 4 && seg[3] === "retire" && method === "POST") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const actorId = rctx.actorFromBody(parsed.body, rctx.isOwner);
    const res = svc.retireEndpoint(ownerActor(rctx, actorId, "avatar.endpoint.retire"), endpointId);
    if (!res.ok) { sendAvatarError(rctx, res.code, res.message); return true; }
    sendEndpoint(rctx, res.data.endpoint);
    return true;
  }
  if (seg.length === 4 && seg[3] === "switch" && method === "POST") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    const b = parsed.body;
    const nodeId = typeof b.nodeId === "string" ? b.nodeId.trim() : "";
    if (!nodeId) { sendAvatarError(rctx, "INVALID_ARGUMENT", "nodeId 必填"); return true; }
    const nodeRes = engine.getRuntimeNode(nodeId);
    if (!nodeRes.ok) { sendAvatarError(rctx, "NODE_NOT_FOUND", nodeRes.message); return true; }
    const probe = await runProbe(rctx, nodeRes.data, safeProbeId("probe-switch", nodeId));
    if (!probe.ok) { sendAvatarError(rctx, probe.code, probe.message, probe.retryable ? 502 : errorStatus(probe.code)); return true; }
    const actorId = rctx.actorFromBody(b, rctx.isOwner);
    const res = svc.switchEndpoint(ownerActor(rctx, actorId, "avatar.endpoint.switch"), {
      membershipId: ep.membershipId, nodeId,
      ...(typeof b.remoteDshHome === "string" ? { remoteDshHome: b.remoteDshHome } : {}),
      ...(typeof b.remoteProfile === "string" ? { remoteProfile: b.remoteProfile } : {}),
      ...(typeof b.workspaceDir === "string" ? { workspaceDir: b.workspaceDir } : {}),
      protocolVersion: 2, enabled: true, capabilities: probe.capabilities,
    });
    if (!res.ok) { sendAvatarError(rctx, res.code, res.message); return true; }
    sendEndpoint(rctx, res.data.endpoint, 201);
    return true;
  }
  return false;
}
