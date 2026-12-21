/**
 * Owner-only Remote Avatar endpoint administration routes (minimal Phase1A runtime path).
 *
 *   GET  /avatars/endpoints
 *   GET  /avatars/bind-options              (owner read-only choices for the bind UI)
 *   POST /avatars/endpoints                 {membershipId,nodeId,remoteDshHome?,remoteProfile?,workspaceDir?,enabled?,provision?}
 *        provision:true = answer key/trust -> discover SID + mcp-client -> install/update station
 *        components (R2/MCP bridge/ACL probe/public trust) -> real probe -> bind -> pin trust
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
import { win32 as pathWin32 } from "node:path";
import type { AvatarEndpointRecord } from "../../domain/avatar.ts";
import type { AvatarOwnerAction } from "../../app/avatar-service.ts";
import type { AvatarProbeFailure, AvatarProbeSuccess } from "../../app/avatar-relay.ts";
import { resolveAvatarStationAssets } from "../../app/avatar-assets.ts";
import type { RouteContext } from "../route-helpers.ts";
import { SAFE_ID_RE } from "../route-helpers.ts";

function errorStatus(code: string): number {
  if (code === "HUMAN_GATE_REQUIRED" || code === "AVATAR_FORBIDDEN") return 403;
  if (code.endsWith("NOT_FOUND")) return 404;
  if (code === "AVATAR_UNAVAILABLE" || code === "STATION_ACL_UNSAFE" || code === "TRANSPORT_UNAVAILABLE") return 503;
  if (code === "AVATAR_PROVISION_FAILED" || code === "ACL_SID_DISCOVERY_FAILED") return 502;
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

export interface AvatarBindMembershipOption {
  readonly membershipId: string;
  readonly projectId: string;
  readonly projectKey: string;
  readonly projectName: string;
  readonly botId: string;
  readonly botName: string;
  readonly title: string;
  readonly role: string;
  readonly sessionUid: string;
  readonly sessionTitle: string;
  readonly runtimeNodeId: string | null;
  readonly runtimeNodeName: string | null;
  readonly endpointId: string | null;
  readonly endpointState: string | null;
}

export interface AvatarBindNodeOption {
  readonly nodeId: string;
  readonly name: string;
  readonly host: string;
  readonly sshUser: string;
  readonly port: number;
  readonly workDir: string;
  readonly profile: string;
  readonly enabled: boolean;
}

export interface AvatarBindOptionsPayload {
  readonly enabled: boolean;
  readonly memberships: readonly AvatarBindMembershipOption[];
  readonly nodes: readonly AvatarBindNodeOption[];
}

/**
 * Owner-only read model for the "准备驻点并绑定端点" form. Deliberately summarizes only
 * displayable identifiers: no credentials, keys, worker state, probe details or node secrets.
 */
/**
 * Human-readable names for the owner overview. Only display metadata (project / bot / role /
 * device name) is returned; ids, host, account, profile and workspace stay out of the payload.
 */
function buildAvatarDisplayLabels(engine: RouteContext["engine"]): {
  endpoint(ep: Pick<AvatarEndpointRecord, "membershipId" | "nodeId">): {
    readonly projectName: string;
    readonly botName: string;
    readonly membershipTitle: string;
    readonly membershipRole: string;
    readonly nodeName: string;
  };
} {
  const members = new Map<string, { projectName: string; botName: string; membershipTitle: string; membershipRole: string }>();
  const projectsRes = engine.listProjects();
  if (projectsRes.ok) {
    for (const project of projectsRes.data) {
      const memRes = engine.listProjectMemberships(project.projectId, { includeInactive: true });
      if (!memRes.ok) continue;
      for (const m of memRes.data) {
        members.set(m.membershipId, {
          projectName: project.name,
          botName: m.botName,
          membershipTitle: m.title ?? "",
          membershipRole: m.role ?? "",
        });
      }
    }
  }
  const nodeNames = new Map<string, string>();
  const nodesRes = engine.listRuntimeNodes();
  if (nodesRes.ok) for (const n of nodesRes.data) nodeNames.set(n.nodeId, n.name);
  return {
    endpoint(ep) {
      const m = members.get(ep.membershipId);
      return {
        projectName: m?.projectName ?? "",
        botName: m?.botName ?? "",
        membershipTitle: m?.membershipTitle ?? "",
        membershipRole: m?.membershipRole ?? "",
        nodeName: nodeNames.get(ep.nodeId) ?? "",
      };
    },
  };
}

export function buildAvatarBindOptions(
  engine: RouteContext["engine"],
  endpoints: readonly AvatarEndpointRecord[],
  enabled: boolean,
): AvatarBindOptionsPayload {
  const memberships: AvatarBindMembershipOption[] = [];
  const projectsRes = engine.listProjects();
  if (projectsRes.ok) {
    for (const project of projectsRes.data) {
      if (project.status !== "active") continue;
      const memRes = engine.listProjectMemberships(project.projectId, { includeInactive: false });
      if (!memRes.ok) continue;
      for (const m of memRes.data) {
        if (m.status !== "active" || !m.sessionUid) continue;
        const existing = endpoints.find((ep) => ep.membershipId === m.membershipId && ep.avatarState !== "retired") ?? null;
        memberships.push({
          membershipId: m.membershipId,
          projectId: m.projectId,
          projectKey: project.key,
          projectName: project.name,
          botId: m.botId,
          botName: m.botName,
          title: m.title,
          role: m.role,
          sessionUid: m.sessionUid,
          sessionTitle: m.sessionTitle ?? "",
          runtimeNodeId: m.runtimeNodeId ?? null,
          runtimeNodeName: m.runtimeNodeName ?? null,
          endpointId: existing ? existing.endpointId : null,
          endpointState: existing ? existing.avatarState : null,
        });
      }
    }
  }
  const nodesRes = engine.listRuntimeNodes();
  const nodes: AvatarBindNodeOption[] = nodesRes.ok
    ? nodesRes.data.filter((n) => n.enabled).map((n) => ({
        nodeId: n.nodeId, name: n.name, host: n.host, sshUser: n.sshUser,
        port: n.port, workDir: n.workDir, profile: n.profile, enabled: true,
      }))
    : [];
  return { enabled, memberships, nodes };
}

/**
 * One-click product path: prepare local answer public trust, discover the exact ACL allowlist and
 * mcp-client entry hash over the authenticated transport, install/update station components,
 * re-run the real ACL + worker v2 probe, bind, then pin the public trust store remotely.
 */
async function handleProvisionAndBind(
  rctx: RouteContext,
  svc: NonNullable<RouteContext["deps"]["avatarService"]>,
  membershipId: string,
  nodeId: string,
  b: Record<string, unknown>,
): Promise<boolean> {
  const { engine, deps } = rctx;
  if (!svc.enabled) {
    sendAvatarError(rctx, "AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false）", 503);
    return true;
  }
  const relay = deps.avatarRelay;
  if (!relay) { sendAvatarError(rctx, "TRANSPORT_UNAVAILABLE", "Avatar Relay 未装配", 503); return true; }
  const provisioner = deps.avatarProvisioner;
  if (!provisioner) { sendAvatarError(rctx, "TRANSPORT_UNAVAILABLE", "Avatar 驻点安装器未装配", 503); return true; }
  const nodeRes = engine.getRuntimeNode(nodeId);
  if (!nodeRes.ok) { sendAvatarError(rctx, "NODE_NOT_FOUND", nodeRes.message); return true; }
  const node = nodeRes.data;
  if (!node.enabled) { sendAvatarError(rctx, "NODE_DISABLED", "目标驻点已停用"); return true; }
  if (node.transport !== "ssh") {
    sendAvatarError(rctx, "AVATAR_PROVISION_FAILED", "目标驻点不是受支持的 SSH 驻点，拒绝安装 Avatar 组件", 502);
    return true;
  }
  const actorId = rctx.actorFromBody(b, rctx.isOwner);
  const actor = ownerActor(rctx, actorId, "avatar.endpoint.provision");
  const audit = (outcome: "allow" | "deny", reason: string): void => {
    svc.recordOwnerProvisionAudit(actor, { membershipId, nodeId, outcome, reason });
  };
  const begin = svc.recordOwnerProvisionAudit(actor, { membershipId, nodeId, outcome: "allow", reason: "begin" });
  if (!begin.ok) { sendAvatarError(rctx, begin.code, begin.message, errorStatus(begin.code)); return true; }
  const fail = (code: string, message: string, status = errorStatus(code), reason = code): true => {
    audit("deny", `${reason}: ${message}`.slice(0, 300));
    sendAvatarError(rctx, code, message, status);
    return true;
  };

  const workDir = String(node.workDir ?? "").trim();
  const nodeExe = String(node.nodeExe ?? "").trim();
  const dshEntry = String(node.dshEntry ?? "").trim();
  const remoteProfile = (typeof b.remoteProfile === "string" && b.remoteProfile.trim()
    ? b.remoteProfile.trim() : (node.profile || "superfish-station")).trim();
  const remoteDshHome = (typeof b.remoteDshHome === "string" && b.remoteDshHome.trim()
    ? b.remoteDshHome.trim()
    : ((node.dshHome ?? "").trim() || pathWin32.join(workDir, "home"))).trim();
  const workspaceDir = (typeof b.workspaceDir === "string" && b.workspaceDir.trim()
    ? b.workspaceDir.trim() : pathWin32.join(workDir, "workspace")).trim();
  if (!workDir || !nodeExe || !dshEntry || !remoteDshHome || !remoteProfile || !workspaceDir) {
    return fail(
      "AVATAR_PROVISION_FAILED",
      "驻点缺少 workDir / nodeExe / dshEntry / profile 等必要字段；请先在驻点设置中完成探测并保存",
      400, "node_fields_missing",
    );
  }
  const target = { nodeId: node.nodeId, host: node.host, sshUser: node.sshUser, port: Number(node.port), workDir };

  // 1) Local answer key (private key stays in avatarRoot/keys) + usable trust store only.
  const keyRes = svc.ensureAnswerKey();
  if (!keyRes.ok) return fail(keyRes.code, keyRes.message, errorStatus(keyRes.code), "answer_key");
  const trust = svc.getAnswerTrustStore();
  if (trust.keys.length === 0) {
    return fail("AVATAR_PROVISION_FAILED", "没有可用 answer 公钥（仅 active / 未过期 grace 公钥可写入驻点信任）", 502, "answer_trust_empty");
  }

  // 2) Current build assets (lib beside the running bundle; injectable for tests).
  let assets;
  try {
    assets = deps.avatarAssets ? deps.avatarAssets() : resolveAvatarStationAssets();
  } catch (err) {
    return fail(
      "AVATAR_PROVISION_FAILED",
      `无法读取 Avatar 驻点构建资产：${err instanceof Error ? err.message.slice(0, 200) : String(err)}`,
      502, "assets_missing",
    );
  }

  // 3) Exact SID allowlist from the authenticated SSH session — fail closed on any ambiguity.
  const sidRes = await provisioner.discoverAllowedSids(target);
  if (!sidRes.ok) return fail(sidRes.code, sidRes.message, 502, "sid_discovery");
  const userProfile = sidRes.data.userProfile?.trim() ?? "";
  if (!userProfile || !/^[A-Za-z]:\\[^\r\n"<>|?*]+$/.test(userProfile) || userProfile.includes("..")) {
    return fail(
      "AVATAR_PROVISION_FAILED",
      "无法确认驻点当前 SSH 用户的 USERPROFILE 目录，不能生成凭据路径指针（不读取凭据内容）",
      502, "user_profile_missing",
    );
  }
  const credentialsPath = `${userProfile.replace(/[\\/]+$/, "")}\\.dsh\\.credentials.yaml`;

  // 4) Exact mcp-client version + entry hash from the node (never accepted from request body).
  const mcpRes = await provisioner.discoverMcpClient(target, dshEntry);
  if (!mcpRes.ok) return fail(mcpRes.code, mcpRes.message, 502, "mcp_client_discovery");

  // 5) Install/update the standalone worker, thin bridge, canary adapter and ACL probe + R2 config.
  let provRes;
  try {
    provRes = await provisioner.provision({
      target, nodeExe, dshEntry, dshHome: remoteDshHome,
      agentsHome: pathWin32.join(workDir, "agents"), workspaceDir, profile: remoteProfile,
      allowedSids: sidRes.data.allowedSids, credentialsPath,
      bridgeMcpSource: assets.bridgeMcpSource, canaryAdapterSource: assets.canaryAdapterSource,
      workerV2Source: assets.workerV2Source, aclProbeSource: assets.aclProbeSource,
      answerTrust: { keys: trust.keys.map((k) => ({
        keyId: k.keyId, fingerprint: k.fingerprint, publicKeyPem: k.publicKeyPem,
        status: k.status, graceUntil: k.graceUntil,
      })) },
      mcpClientVersion: mcpRes.data.version, mcpClientEntrySha256: mcpRes.data.entrySha256,
    });
  } catch (err) {
    return fail("AVATAR_PROVISION_FAILED", `驻点组件安装异常：${err instanceof Error ? err.message.slice(0, 300) : String(err)}`, 502, "provision_exception");
  }
  if (!provRes.ok) {
    return fail("AVATAR_PROVISION_FAILED", `驻点组件安装失败：${provRes.code} ${provRes.message}`.slice(0, 500), 502, "provision_failed");
  }

  // 6) Real probe after provisioning: ACL safe + worker v2/persistentSession/MCP bridge matrix.
  const probe = await runProbe(rctx, node, safeProbeId("probe-bind", node.nodeId));
  if (!probe.ok) {
    return fail(probe.code, probe.message, probe.retryable ? 502 : errorStatus(probe.code), "probe_failed");
  }

  // 7) Bind only after the real probe passes (owner four-slot audit + Human Gate inside service).
  const res = svc.bindEndpoint(ownerActor(rctx, actorId, "avatar.endpoint.bind"), {
    membershipId, nodeId, remoteDshHome, remoteProfile, workspaceDir,
    protocolVersion: 2, enabled: b.enabled !== false, capabilities: probe.capabilities,
  });
  if (!res.ok) return fail(res.code, res.message, errorStatus(res.code), "bind_failed");
  const ep = res.data.endpoint;

  // 8) Pin the public trust store on the node; success is only returned after this succeeds.
  let installed: Awaited<ReturnType<typeof relay.provisionAnswerTrust>>;
  try {
    installed = await relay.provisionAnswerTrust(ep, trust);
  } catch (err) {
    installed = {
      ok: false, code: "TRANSPORT_UNAVAILABLE",
      message: err instanceof Error ? err.message.slice(0, 200) : String(err),
    };
  }
  if (!installed.ok) {
    const paused = svc.pauseEndpoint(ownerActor(rctx, actorId, "avatar.endpoint.pause"), ep.endpointId);
    const stateNote = paused.ok ? "endpoint 已暂停（未就绪）" : "endpoint 暂停失败，请立即人工处理";
    return fail(
      "AVATAR_PROVISION_FAILED",
      `公钥信任写入失败（${installed.code} ${installed.message}）；${stateNote}，endpoint=${ep.endpointId}`.slice(0, 500),
      502, "trust_pin_failed",
    );
  }
  audit("allow", `provisioned endpoint=${ep.endpointId}`);
  rctx.sendJson(201, true, {
    endpoint: ep,
    provision: {
      membershipId, nodeId: node.nodeId, profile: remoteProfile,
      sshUserSid: sidRes.data.sshUserSid, allowedSids: sidRes.data.allowedSids,
      aclProbeSha256: assets.sha256.aclProbeSource,
      workerAssetSha256: provRes.data.workerAssetSha256,
      bridgeAssetSha256: provRes.data.bridgeAssetSha256,
      canaryAdapterSha256: provRes.data.canaryAdapterSha256,
      mcpClientVersion: mcpRes.data.version, mcpClientEntrySha256: mcpRes.data.entrySha256,
      answerTrustKeyIds: trust.keys.map((k) => k.keyId), answerTrustKeyCount: installed.keyCount,
    },
  }, null);
  return true;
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
    const overview = svc.getOwnerOverview();
    const labels = buildAvatarDisplayLabels(engine);
    // Plain-language labels for the owner settings page: never expose internal endpoint/node ids as
    // the primary title. Missing/deleted project or membership falls back to neutral wording in UI.
    const endpoints = overview.endpoints.map((entry) => ({
      ...entry,
      display: labels.endpoint(entry.endpoint),
    }));
    rctx.sendJson(200, true, { ...overview, endpoints }, null);
    return true;
  }
  if (seg.length === 2 && seg[1] === "bind-options" && method === "GET") {
    rctx.sendJson(200, true, buildAvatarBindOptions(engine, svc.listAllEndpoints(), svc.enabled), null);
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
    if (b.provision !== undefined && typeof b.provision !== "boolean") {
      sendAvatarError(rctx, "INVALID_ARGUMENT", "provision 必须是布尔值"); return true;
    }
    if (b.provision === true) {
      return await handleProvisionAndBind(rctx, svc, membershipId, nodeId, b);
    }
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
