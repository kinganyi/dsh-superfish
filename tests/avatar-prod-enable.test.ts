/**
 * Remote Avatar production-enable tests.
 *
 * Covers: current-build asset resolution + ACL probe upload/hash verification, fail-closed SSH
 * user SID discovery, mcp-client entry discovery, and the owner-only
 * `POST /avatars/endpoints {provision:true}` flow (answer key -> SID -> mcp hash -> install ->
 * real probe -> bind -> public trust pin) plus `GET /avatars/bind-options`, flag-off,
 * non-owner and failure paths. No real SSH host, production DB or production profile is used.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { AvatarService } from "../src/app/avatar-service.ts";
import { AvatarRelay } from "../src/app/avatar-relay.ts";
import { AvatarAnswerKeyManager } from "../src/app/avatar-bridge-keys.ts";
import {
  AvatarStationProvisioner,
  AVATAR_ADMINISTRATORS_SID,
  AVATAR_SYSTEM_SID,
  discoverAllowedSids,
  discoverAvatarMcpClient,
  parseAvatarWhoamiUserOutput,
} from "../src/app/avatar-provisioner.ts";
import { resolveAvatarStationAssets, type AvatarStationAssets } from "../src/app/avatar-assets.ts";
import { sha256Tag } from "../src/domain/avatar.ts";
import type {
  AvatarStationTransport, AvatarTransportCall, AvatarTransportGetInput, AvatarTransportGetResult,
  AvatarTransportPutInput, AvatarTransportPutResult, AvatarTransportResult,
} from "../src/app/avatar-transport.ts";
import { tryHandleAvatarsRoutes } from "../src/host/routes/avatars-routes.ts";
import { actorFromBody, panelAttribution, type RouteContext } from "../src/host/route-helpers.ts";

const USER_SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const ALLOWED_SIDS = [AVATAR_SYSTEM_SID, AVATAR_ADMINISTRATORS_SID, USER_SID] as const;
const STATION_ASSET_ROOT = join(process.cwd(), "src", "host", "station");
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-avatar-pe-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }));
  return dir;
}

/** In-memory AvatarStationTransport: real provisioner bytes, deterministic probe/discovery. */
class MemoryAvatarTransport implements AvatarStationTransport {
  readonly events: string[] = [];
  readonly files = new Map<string, Buffer>();
  whoamiRaw = `"STATION-PC\\owner","${USER_SID}"`;
  whoamiUserProfile: string | undefined = "C:\\Users\\owner";
  whoamiFailure: { code: string; message: string } | null = null;
  mcpClient = { name: "@deepseek-ai/dsh-mcp-client", version: "0.3.0-rc.4", entrySha256: `sha256:${"c".repeat(64)}` };
  mcpFailure: { code: string; message: string } | null = null;
  probeMode: "ok" | "acl-unsafe" | "transport-failure" = "ok";
  failWriteRel: string | null = null;
  truncateWriteRel: string | null = null;
  failProvisionKey = false;
  lastTrust: unknown = null;
  onOp: ((op: string) => void) | null = null;

  private key(target: { nodeId: string }, rel: string): string {
    return `${target.nodeId}|${rel}`;
  }

  private emit(op: string, rel?: string): void {
    this.events.push(rel ? `op:${op}:${rel}` : `op:${op}`);
    this.onOp?.(op);
  }

  file(target: { nodeId: string }, rel: string): Buffer | undefined {
    return this.files.get(this.key(target, rel));
  }

  json(target: { nodeId: string }, rel: string): Record<string, unknown> | null {
    const buf = this.file(target, rel);
    return buf ? JSON.parse(buf.toString("utf8")) as Record<string, unknown> : null;
  }

  private probeSuccess(): Record<string, unknown> {
    return {
      ok: true, code: "OK", protocolVersion: 2, workerVersion: "2.1.0",
      capabilities: [
        "avatarJobs", "persistentSession", "sessionResume", "aclProbe", "preflightGate",
        "mcpBridge", "deferredOnly", "bridgeProfileR2", "answerSignatureVerify",
      ],
      mcpClientAvailable: true, bridgeTool: true, bridgeHook: "deferred-only",
      inlineBrokerEnabled: false, inlineBrokerUnsupported: true, deferredOnly: true,
      sessionResume: "session-id", approvalPolicy: "never", permissionMode: "workspace-write",
      checks: { acl: true, canary: true },
      acl: { ok: true, safe: true, allowedSids: [...ALLOWED_SIDS], roots: [{ label: "workDir", safe: true }] },
      workerAssetSha256: `sha256:${"1".repeat(64)}`,
      bridgeAssetSha256: `sha256:${"2".repeat(64)}`,
      mcpClientVersion: this.mcpClient.version,
      checkedAt: "2026-12-21T00:00:00.000Z", dshVersion: "0.3.0-rc.4",
    };
  }

  async call(call: AvatarTransportCall): Promise<AvatarTransportResult> {
    const op = call.op;
    const payload = call.payload ?? {};
    if (op === "whoami_sid") {
      this.emit(op);
      if (this.whoamiFailure) return { ok: false, code: this.whoamiFailure.code, message: this.whoamiFailure.message, retryable: true };
      return {
        ok: true, op,
        data: { raw: this.whoamiRaw, ...(this.whoamiUserProfile !== undefined ? { userProfile: this.whoamiUserProfile } : {}) },
      };
    }
    if (op === "mcp_client_info") {
      this.emit(op);
      if (this.mcpFailure) return { ok: false, code: this.mcpFailure.code, message: this.mcpFailure.message, retryable: false };
      return { ok: true, op, data: { ...this.mcpClient } };
    }
    if (op === "probe") {
      this.emit(op);
      if (this.probeMode === "transport-failure") {
        return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: "injected probe transport failure", retryable: true };
      }
      if (this.probeMode === "acl-unsafe") {
        return {
          ok: true, op: "probe",
          data: { ok: false, code: "STATION_ACL_UNSAFE", message: "ACL probe failed", checks: { acl: false, canary: false }, acl: { ok: false, safe: false, allowedSids: [], roots: [] } },
        };
      }
      return { ok: true, op: "probe", data: this.probeSuccess() };
    }
    if (op === "provision_key") {
      this.emit(op);
      this.lastTrust = payload.trust;
      if (this.failProvisionKey) return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: "injected trust pin failure", retryable: true };
      const trust = payload.trust as { keys?: unknown[] } | undefined;
      const cfg = this.json(call.target, "station/avatars/config.json");
      if (cfg) {
        cfg.answerTrust = payload.trust;
        this.files.set(this.key(call.target, "station/avatars/config.json"), Buffer.from(JSON.stringify(cfg, null, 2) + "\n", "utf8"));
      }
      return { ok: true, op, data: { provisioned: true, keyCount: trust?.keys?.length ?? 0 } };
    }
    const rel = typeof payload.relPath === "string" ? payload.relPath : "";
    if (op === "mkdir") {
      this.emit(op, rel);
      return { ok: true, op, data: { created: true } };
    }
    if (op === "list_dir") {
      this.emit(op, rel);
      return { ok: true, op, data: { entries: [], count: 0, truncated: false } };
    }
    if (op === "write_file") {
      this.emit(op, rel);
      if (rel === this.failWriteRel) return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: "injected write failure", retryable: true };
      let buf = Buffer.from(String(payload.contentBase64 ?? ""), "base64");
      if (rel === this.truncateWriteRel) buf = buf.subarray(0, Math.max(0, buf.length - 1));
      this.files.set(this.key(call.target, rel), buf);
      return { ok: true, op, data: { bytes: buf.length, sha256: sha256Hex(buf) } };
    }
    if (op === "read_file") {
      this.emit(op, rel);
      const buf = this.file(call.target, rel);
      if (!buf) return { ok: false, code: "REMOTE_FILE_NOT_FOUND", message: "not found", retryable: false };
      return { ok: true, op, data: { contentBase64: buf.toString("base64"), bytes: buf.length, sha256: sha256Hex(buf) } };
    }
    return { ok: false, code: "UNSUPPORTED", message: `unsupported op ${op}`, retryable: false };
  }

  async putFile(input: AvatarTransportPutInput): Promise<AvatarTransportPutResult> {
    this.events.push(`putFile:${input.relPath}`);
    const existing = this.file(input.target, input.relPath);
    if (existing && input.idempotentExisting !== false && existing.equals(input.content)) {
      return { ok: true, bytes: existing.length, sha256: `sha256:${sha256Hex(existing)}`, idempotent: true };
    }
    this.files.set(this.key(input.target, input.relPath), input.content);
    return { ok: true, bytes: input.content.length, sha256: `sha256:${sha256Hex(input.content)}`, idempotent: false };
  }

  async getFile(input: AvatarTransportGetInput): Promise<AvatarTransportGetResult> {
    const buf = this.file(input.target, input.relPath);
    if (!buf) return { ok: false, code: "REMOTE_FILE_NOT_FOUND", message: "not found", retryable: false };
    if (input.maxBytes !== undefined && buf.length > input.maxBytes) {
      return { ok: false, code: "REMOTE_FILE_TOO_LARGE", message: "too large", retryable: false };
    }
    return { ok: true, bytes: buf.length, sha256: `sha256:${sha256Hex(buf)}`, content: buf };
  }
}

function assetRoot(): string {
  return STATION_ASSET_ROOT;
}

function stationSources(): AvatarStationAssets {
  return resolveAvatarStationAssets({ assetRoot: assetRoot() });
}

describe("avatar product assets + provisioner upload", () => {
  it("resolves the four current-build assets from an injected root and hashes exact bytes (ACL probe keeps BOM)", () => {
    const assets = stationSources();
    expect(assets.assetRoot).toBe(assetRoot());
    expect(assets.workerV2Source).toContain("AVATAR_WORKER_PROTOCOL_VERSION");
    expect(assets.bridgeMcpSource).toContain("AVATAR_BRIDGE_MCP_VERSION");
    expect(assets.canaryAdapterSource).toContain("SF_AVATAR_CANARY_OK");
    const probeBytes = readFileSync(join(assetRoot(), "avatar-acl-probe.ps1"));
    expect(probeBytes[0]).toBe(0xef);
    expect(probeBytes[1]).toBe(0xbb);
    expect(probeBytes[2]).toBe(0xbf);
    expect(assets.aclProbeSource.charCodeAt(0)).toBe(0xfeff);
    expect(Buffer.from(assets.aclProbeSource, "utf8").equals(probeBytes)).toBe(true);
    expect(assets.sha256.aclProbeSource).toBe(sha256Tag(probeBytes));
    expect(assets.sha256.workerV2Source).toBe(sha256Tag(readFileSync(join(assetRoot(), "avatar-worker-v2.mjs"))));
    expect(assets.sha256.bridgeMcpSource).toBe(sha256Tag(readFileSync(join(assetRoot(), "avatar-bridge-mcp.mjs"))));
    expect(assets.sha256.canaryAdapterSource).toBe(sha256Tag(readFileSync(join(assetRoot(), "avatar-canary-adapter.mjs"))));
  });

  it("honours injected sources and fails loudly for missing/empty assets", () => {
    const override = resolveAvatarStationAssets({ assetRoot: join(tempDir("missing-root"), "nope"), sources: {
      workerV2Source: "worker", bridgeMcpSource: "bridge", canaryAdapterSource: "canary", aclProbeSource: "probe",
    } });
    expect(override.sha256.aclProbeSource).toBe(sha256Tag("probe"));
    expect(() => resolveAvatarStationAssets({ assetRoot: join(tempDir("missing"), "nope") })).toThrow(/Avatar 驻点资产缺失/);
    expect(() => resolveAvatarStationAssets({ assetRoot: assetRoot(), sources: { aclProbeSource: "" } })).toThrow(/Avatar 驻点资产为空/);
  });

  it("provisioner uploads ACL probe to station/tools/acl-probe.ps1 byte-exact, pins hash/path/config, and rejects a truncated read-back", async () => {
    const assets = stationSources();
    const transport = new MemoryAvatarTransport();
    const provisioner = new AvatarStationProvisioner({ transport, now: () => "2026-12-21T00:00:00.000Z" });
    const target = { nodeId: "node-direct", host: "127.0.0.1", sshUser: "owner", port: 22, workDir: "D:\\station-direct" };
    const trust = { keys: [{ keyId: "avk_direct", fingerprint: `sha256:${"a".repeat(64)}`, publicKeyPem: "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----", status: "active" }] };
    const input = {
      target, nodeExe: "D:\\tools\\node.exe", dshEntry: "D:\\app\\dsh\\apps\\cli\\lib\\bin.js",
      dshHome: "D:\\station-direct\\home", agentsHome: "D:\\station-direct\\agents",
      workspaceDir: "D:\\station-direct\\workspace", profile: "avatar1b",
      allowedSids: [...ALLOWED_SIDS], credentialsPath: "C:\\Users\\owner\\.dsh\\.credentials.yaml",
      bridgeMcpSource: assets.bridgeMcpSource, canaryAdapterSource: assets.canaryAdapterSource,
      workerV2Source: assets.workerV2Source, aclProbeSource: assets.aclProbeSource,
      answerTrust: trust, mcpClientVersion: "0.3.0-rc.4", mcpClientEntrySha256: `sha256:${"c".repeat(64)}`,
    };
    const res = await provisioner.provision(input);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.data.aclProbeSha256).toBe(assets.sha256.aclProbeSource);
    const uploaded = transport.file(target, "station/tools/acl-probe.ps1");
    expect(uploaded).toBeDefined();
    expect(uploaded!.equals(Buffer.from(assets.aclProbeSource, "utf8"))).toBe(true);
    expect(sha256Tag(uploaded!)).toBe(assets.sha256.aclProbeSource);
    expect(uploaded![0]).toBe(0xef);
    const cfg = transport.json(target, "station/avatars/config.json");
    expect(cfg).toMatchObject({
      allowedSids: [...ALLOWED_SIDS],
      aclProbePath: "D:\\station-direct\\station\\tools\\acl-probe.ps1",
      aclProbeSha256: assets.sha256.aclProbeSource,
      bridgeAssetSha256: assets.sha256.bridgeMcpSource,
      canaryAdapterSha256: assets.sha256.canaryAdapterSource,
      mcpClientEntrySha256: `sha256:${"c".repeat(64)}`,
      mcpClientVersion: "0.3.0-rc.4",
    });
    expect((cfg?.answerTrust as { keys: Array<{ keyId: string }> }).keys.map((k) => k.keyId)).toEqual(["avk_direct"]);
    expect(transport.events).toContain("op:write_file:station/tools/acl-probe.ps1");
    // Existing v1 stations lack `agents`; provisioning must ensure every preflight root exists
    // before writing assets (the production failure was: required path missing ... agents ...).
    for (const relDir of ["home", "workspace", "agents", "station", "station/bin", "station/tools", "station/avatars"]) {
      expect(transport.events).toContain(`op:mkdir:${relDir}`);
    }
    expect(transport.events.indexOf("op:mkdir:agents")).toBeLessThan(transport.events.indexOf("op:write_file:station/bin/avatar-worker-v2.mjs"));

    // A write that reads back different bytes must fail verification (never silently accepted).
    const badTransport = new MemoryAvatarTransport();
    badTransport.truncateWriteRel = "station/tools/acl-probe.ps1";
    const badProvisioner = new AvatarStationProvisioner({ transport: badTransport, now: () => "2026-12-21T00:00:00.000Z" });
    const bad = await badProvisioner.provision({ ...input, target: { ...target, nodeId: "node-bad" } });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.message).toMatch(/asset verification failed after write: station\/tools\/acl-probe\.ps1/);
    }
  });
});

describe("fail-closed SID discovery + mcp-client discovery", () => {
  const target = { nodeId: "node-sid", host: "127.0.0.1", sshUser: "owner", port: 22, workDir: "D:\\station-sid" };

  it("discovers the exact SSH user SID and returns SYSTEM + Administrators + that SID only", async () => {
    const transport = new MemoryAvatarTransport();
    const res = await discoverAllowedSids(transport, target);
    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error(res.message);
    expect(res.data.sshUserSid).toBe(USER_SID);
    expect(res.data.allowedSids).toEqual([AVATAR_SYSTEM_SID, AVATAR_ADMINISTRATORS_SID, USER_SID]);
    expect(new Set(res.data.allowedSids).size).toBe(3);
    expect(res.data.userProfile).toBe("C:\\Users\\owner");
  });

  it("fails closed on extra/mixed output, wrong user, broad SID, malformed CSV or transport failure", async () => {
    const badRaws: Array<{ raw: string; sshUser?: string; label: string }> = [
      { raw: `"STATION-PC\\owner","${USER_SID}"\r\n"extra","S-1-5-21-1-2-3-1002"`, label: "extra line" },
      { raw: `"STATION-PC\\someoneelse","${USER_SID}"`, label: "wrong account" },
      { raw: '"STATION-PC\\owner","S-1-5-32-545"', label: "broad Users SID" },
      { raw: '"STATION-PC\\owner","S-1-1-0"', label: "Everyone SID" },
      { raw: "not csv output", label: "malformed CSV" },
      { raw: `"STATION-PC\\owner","${USER_SID}"`, sshUser: "different", label: "sshUser mismatch" },
    ];
    for (const bad of badRaws) {
      const transport = new MemoryAvatarTransport();
      transport.whoamiRaw = bad.raw;
      const res = await discoverAllowedSids(transport, { ...target, sshUser: bad.sshUser ?? "owner" });
      expect(res.ok, bad.label).toBe(false);
      if (!res.ok) expect(res.code, bad.label).toBe("ACL_SID_DISCOVERY_FAILED");
    }
    const failed = new MemoryAvatarTransport();
    failed.whoamiFailure = { code: "SSH_TIMEOUT", message: "timeout" };
    const res = await discoverAllowedSids(failed, target);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("ACL_SID_DISCOVERY_FAILED");
      expect(res.message).toMatch(/SSH_TIMEOUT/);
    }
    expect(parseAvatarWhoamiUserOutput("", "owner").ok).toBe(false);
  });

  it("discovers mcp-client version + entry hash and rejects invalid responses", async () => {
    const transport = new MemoryAvatarTransport();
    const ok = await discoverAvatarMcpClient(transport, target, "D:\\app\\dsh\\apps\\cli\\lib\\bin.js");
    expect(ok).toMatchObject({ ok: true, data: transport.mcpClient });
    const bad = new MemoryAvatarTransport();
    bad.mcpClient.entrySha256 = "not-a-hash";
    const badRes = await discoverAvatarMcpClient(bad, target, "D:\\app\\dsh\\apps\\cli\\lib\\bin.js");
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.code).toBe("AVATAR_PROVISION_FAILED");
    const failTransport = new MemoryAvatarTransport();
    failTransport.mcpFailure = { code: "AVATAR_PROVISION_FAILED", message: "missing package" };
    expect((await discoverAvatarMcpClient(failTransport, target, "D:\\dsh\\apps\\cli\\lib\\bin.js")).ok).toBe(false);
    expect((await discoverAvatarMcpClient(transport, target, "relative/path")).ok).toBe(false);
  });
});

interface Rig {
  readonly dir: string;
  readonly dataDir: string;
  readonly remoteRoot: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
  readonly service: AvatarService;
  readonly transport: MemoryAvatarTransport;
  readonly relay: AvatarRelay;
  readonly provisioner: AvatarStationProvisioner;
  readonly assets: AvatarStationAssets;
  readonly membershipId: string;
  readonly nodeId: string;
  readonly botId: string;
  readonly projectId: string;
}

function makeRig(tag: string): Rig {
  const dir = tempDir(tag);
  const dataDir = join(dir, "local-data");
  const remoteRoot = join(dir, "remote-station");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(remoteRoot, { recursive: true });
  const storage = SqliteStorage.open({ dataDir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const projectRoot = join(dir, "project-root");
  mkdirSync(projectRoot, { recursive: true });
  const project = engine.createProject({ key: `avpe-${tag}`, name: "Avatar 生产启用测试项目", type: "code", rootPath: projectRoot }, "owner");
  if (!project.ok) throw new Error(project.message);
  const bot = engine.createBot({ name: `Avatar PE Bot ${tag}`, scopeKind: "org" }, "owner");
  if (!bot.ok) throw new Error(bot.message);
  const session = engine.upsertSession({
    host: "dsh", sessionId: `host-avatar-pe-${tag}`, botId: bot.data.botId,
    projectId: project.data.projectId, title: "Avatar PE Session",
  });
  if (!session.ok) throw new Error(session.message);
  const membership = engine.assignProjectRole({
    projectKey: project.data.key, botId: bot.data.botId, role: "worker",
    sessionTitle: session.data.title ?? "Avatar PE Session", sessionUid: session.data.sessionUid, assignedBy: "owner",
  });
  if (!membership.ok) throw new Error(membership.message);
  const node = engine.createRuntimeNode({
    name: `Avatar PE 驻点 ${tag}`, host: "127.0.0.1", sshUser: "owner", port: 22, workDir: remoteRoot,
    nodeExe: "C:\\tools\\node.exe", dshEntry: "D:\\app\\deepseek-harness\\apps\\cli\\lib\\bin.js",
    dshHome: join(remoteRoot, "home"), profile: "avatar1b",
  }, "owner");
  if (!node.ok) throw new Error(node.message);
  const service = new AvatarService({ storage, config: { enabled: true, avatarRoot: join(dataDir, "avatar") } });
  const transport = new MemoryAvatarTransport();
  const relay = new AvatarRelay({
    service, transport, avatarRoot: join(dataDir, "avatar"),
    resolveNode: (nodeId) => {
      const r = engine.getRuntimeNode(nodeId);
      if (!r.ok) return null;
      return {
        nodeId: r.data.nodeId, host: r.data.host, sshUser: r.data.sshUser,
        port: r.data.port, workDir: r.data.workDir, enabled: r.data.enabled,
      };
    },
  });
  service.setRelay(relay);
  const provisioner = new AvatarStationProvisioner({ transport });
  const assets = resolveAvatarStationAssets({ assetRoot: STATION_ASSET_ROOT });
  return {
    dir, dataDir, remoteRoot, storage, engine, service, transport, relay, provisioner, assets,
    membershipId: membership.data.membershipId, nodeId: node.data.nodeId,
    botId: bot.data.botId, projectId: project.data.projectId,
  };
}

interface CapturedResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly data: unknown;
  readonly error: { readonly code: string; readonly message: string } | null;
}

async function dispatchRoute(
  rig: Rig,
  method: string,
  path: string,
  body: Record<string, unknown> = {},
  opts: {
    readonly isOwner?: boolean;
    readonly service?: AvatarService;
    readonly includeProvisioner?: boolean;
    readonly assets?: AvatarStationAssets | (() => AvatarStationAssets);
    readonly onAssets?: () => void;
  } = {},
): Promise<{ responses: CapturedResponse[]; handled: boolean }> {
  const seg = path.split("/").filter(Boolean);
  const responses: CapturedResponse[] = [];
  const isOwner = opts.isOwner !== false;
  const deny = (): void => {
    responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED", message: "仅所有者可访问" } });
  };
  const deps: Record<string, unknown> = {
    engine: rig.engine,
    avatarService: opts.service ?? rig.service,
    avatarRelay: rig.relay,
  };
  if (opts.includeProvisioner !== false) deps.avatarProvisioner = rig.provisioner;
  if (opts.assets) {
    const assetsValue = opts.assets;
    deps.avatarAssets = () => {
      opts.onAssets?.();
      return typeof assetsValue === "function" ? assetsValue() : assetsValue;
    };
  }
  const rctx = {
    method, seg, subpath: `/${seg.join("/")}`, sp: new URLSearchParams(),
    isOwner, deps: deps as never, engine: rig.engine,
    req: {} as never, res: {} as never, peer: undefined, outbox: {} as never,
    readJsonBody: async () => ({ ok: true, body, rawText: JSON.stringify(body) }),
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    envelope: (ok: boolean, data: unknown, error: unknown) => ({ ok, data, error, meta: { ts: "", durationMs: 0 } }),
    sendJson: (status: number, ok: boolean, data: unknown, error: CapturedResponse["error"]) => {
      responses.push({ status, ok, data, error });
    },
    requireOwner: () => {
      if (!isOwner) { deny(); return false; }
      return true;
    },
    denyOwnerRequired: deny,
    respondDomain: async () => {},
    actorFromBody,
    panelAttribution,
  } as unknown as RouteContext;
  const handled = await tryHandleAvatarsRoutes(rctx);
  return { responses, handled };
}

describe("owner product routes", () => {
  it("POST /avatars/endpoints {provision:true}: SID -> mcp info -> install -> real probe -> bind -> trust pin, with four-slot audit", async () => {
    const rig = makeRig("full");
    let probeEndpointCount = -1;
    let pinEndpointCount = -1;
    let pinEndpointState: string | null = null;
    rig.transport.onOp = (op) => {
      if (op === "probe") probeEndpointCount = rig.service.listAllEndpoints().length;
      if (op === "provision_key") {
        const eps = rig.service.listAllEndpoints();
        pinEndpointCount = eps.length;
        pinEndpointState = eps[0]?.avatarState ?? null;
      }
    };
    const out = await dispatchRoute(rig, "POST", "/avatars/endpoints", {
      membershipId: rig.membershipId, nodeId: rig.nodeId, provision: true,
    }, { assets: rig.assets });
    expect(out.handled).toBe(true);
    expect(out.responses).toHaveLength(1);
    const response = out.responses[0]!;
    expect(response.status).toBe(201);
    expect(response.ok).toBe(true);
    const data = response.data as { endpoint: { endpointId: string; enabled: boolean; avatarState: string }; provision: Record<string, unknown> };
    expect(data.endpoint.enabled).toBe(true);
    expect(data.endpoint.avatarState).toBe("idle");
    expect(data.provision).toMatchObject({
      nodeId: rig.nodeId, membershipId: rig.membershipId, profile: "avatar1b",
      sshUserSid: USER_SID, allowedSids: [...ALLOWED_SIDS],
      aclProbeSha256: rig.assets.sha256.aclProbeSource,
      bridgeAssetSha256: rig.assets.sha256.bridgeMcpSource,
      canaryAdapterSha256: rig.assets.sha256.canaryAdapterSource,
      mcpClientVersion: "0.3.0-rc.4", mcpClientEntrySha256: rig.transport.mcpClient.entrySha256,
      answerTrustKeyCount: 1,
    });

    const idx = (predicate: (e: string) => boolean): number => rig.transport.events.findIndex(predicate);
    const iWho = idx((e) => e === "op:whoami_sid");
    const iMcp = idx((e) => e === "op:mcp_client_info");
    const iFirstWrite = idx((e) => e.startsWith("op:write_file:"));
    const iProbe = idx((e) => e === "op:probe");
    const iPin = idx((e) => e === "op:provision_key");
    expect(iWho).toBeGreaterThanOrEqual(0);
    expect(iMcp).toBeGreaterThan(iWho);
    expect(iFirstWrite).toBeGreaterThan(iMcp);
    expect(iProbe).toBeGreaterThan(iFirstWrite);
    expect(iPin).toBeGreaterThan(iProbe);
    expect(probeEndpointCount).toBe(0); // probe runs before bind
    expect(pinEndpointCount).toBe(1); // trust pin runs after bind
    expect(pinEndpointState).toBe("idle");

    const target = { nodeId: rig.nodeId, host: "127.0.0.1", sshUser: "owner", port: 22, workDir: rig.remoteRoot };
    const uploadedProbe = rig.transport.file(target, "station/tools/acl-probe.ps1");
    expect(uploadedProbe).toBeDefined();
    expect(sha256Tag(uploadedProbe!)).toBe(rig.assets.sha256.aclProbeSource);
    expect(uploadedProbe!.equals(Buffer.from(rig.assets.aclProbeSource, "utf8"))).toBe(true);
    expect(rig.transport.file(target, "station/bin/avatar-worker-v2.mjs")?.equals(Buffer.from(rig.assets.workerV2Source, "utf8"))).toBe(true);
    const cfg = rig.transport.json(target, "station/avatars/config.json");
    expect(cfg).toMatchObject({
      allowedSids: [...ALLOWED_SIDS],
      aclProbePath: `${rig.remoteRoot}\\station\\tools\\acl-probe.ps1`,
      aclProbeSha256: rig.assets.sha256.aclProbeSource,
      profile: "avatar1b",
      mcpClientVersion: "0.3.0-rc.4",
      mcpClientEntrySha256: rig.transport.mcpClient.entrySha256,
    });
    expect(rig.transport.lastTrust).toEqual(rig.service.getAnswerTrustStore());
    expect(rig.service.listAllEndpoints()).toHaveLength(1);

    const audits = rig.storage.controlDb.prepare(
      "SELECT * FROM sf_audit WHERE action = ? AND decision = 'allow' ORDER BY rowid ASC",
    ).all("avatar.endpoint.provision") as Array<Record<string, unknown>>;
    expect(audits.length).toBeGreaterThanOrEqual(2);
    for (const a of audits) {
      expect(a.actor_kind).toBe("human");
      expect(a.actor_id).toBe("owner");
      expect(String(a.on_behalf_of ?? "").length).toBeGreaterThan(0);
      expect(String(a.recorded_by ?? "").length).toBeGreaterThan(0);
      expect(String(a.delegation_ref ?? "").length).toBeGreaterThan(0);
      expect(String(a.delegation_ref ?? "")).toBe("human_gate:avatar.endpoint.provision");
    }
    const bindAudit = rig.storage.controlDb.prepare(
      "SELECT * FROM sf_audit WHERE action = ? AND decision = 'allow'",
    ).all("avatar.endpoint.bind") as Array<Record<string, unknown>>;
    expect(bindAudit).toHaveLength(1);
    expect(String(bindAudit[0]!.on_behalf_of ?? "")).toContain("owner");
    expect(String(bindAudit[0]!.delegation_ref ?? "")).toBe("human_gate:avatar.endpoint.bind");
    // Audit rows never leak private key material.
    const auditDump = JSON.stringify(audits);
    expect(auditDump).not.toContain("PRIVATE KEY");
  });

  it("POST {provision:false} keeps the legacy probe -> bind path (no provisioning ops, no trust pin)", async () => {
    const rig = makeRig("legacy");
    const out = await dispatchRoute(rig, "POST", "/avatars/endpoints", {
      membershipId: rig.membershipId, nodeId: rig.nodeId, provision: false,
    }, { assets: rig.assets });
    const response = out.responses[0]!;
    expect(response.status).toBe(201);
    expect(response.ok).toBe(true);
    expect(rig.transport.events).toEqual(["op:probe"]);
    expect(rig.service.listAllEndpoints()).toHaveLength(1);
    expect(rig.transport.lastTrust).toBeNull();
    expect((response.data as { provision?: unknown }).provision).toBeUndefined();
  });

  it("provision only pins the usable answer trust store (revoked keys are never written to the station)", async () => {
    const rig = makeRig("trust");
    const first = rig.service.ensureAnswerKey();
    expect(first.ok).toBe(true);
    const km = new AvatarAnswerKeyManager(rig.storage.controlDb, join(rig.dataDir, "avatar"));
    const second = km.generateNewKey("2026-12-21T00:00:01.000Z", true, null);
    expect(second.keyId).not.toBe(first.ok ? first.data.keyId : "");
    const trust = rig.service.getAnswerTrustStore();
    expect(trust.keys.map((k) => k.keyId)).toEqual([second.keyId]);
    const out = await dispatchRoute(rig, "POST", "/avatars/endpoints", {
      membershipId: rig.membershipId, nodeId: rig.nodeId, provision: true,
    }, { assets: rig.assets });
    expect(out.responses[0]!.status).toBe(201);
    expect(rig.transport.lastTrust).toEqual(trust);
    const target = { nodeId: rig.nodeId, host: "127.0.0.1", sshUser: "owner", port: 22, workDir: rig.remoteRoot };
    const cfg = rig.transport.json(target, "station/avatars/config.json");
    const pinned = (cfg?.answerTrust as { keys: Array<{ keyId: string; status: string }> }).keys;
    expect(pinned.map((k) => k.keyId)).toEqual([second.keyId]);
    expect(pinned.some((k) => k.status === "revoked")).toBe(false);
  });

  it("ACL-unsafe probe after provisioning does not create an endpoint or pin trust", async () => {
    const rig = makeRig("acl");
    rig.transport.probeMode = "acl-unsafe";
    const out = await dispatchRoute(rig, "POST", "/avatars/endpoints", {
      membershipId: rig.membershipId, nodeId: rig.nodeId, provision: true,
    }, { assets: rig.assets });
    const response = out.responses[0]!;
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("STATION_ACL_UNSAFE");
    expect(response.status).toBe(503);
    expect(rig.service.listAllEndpoints()).toHaveLength(0);
    expect(rig.transport.events).toContain("op:probe");
    expect(rig.transport.events).not.toContain("op:provision_key");
    const deny = rig.storage.controlDb.prepare(
      "SELECT * FROM sf_audit WHERE action = ? AND decision = 'deny'",
    ).all("avatar.endpoint.provision") as Array<Record<string, unknown>>;
    expect(deny.length).toBeGreaterThanOrEqual(1);
  });

  it("provision failure (asset write rejected) returns AVATAR_PROVISION_FAILED and creates no endpoint", async () => {
    const rig = makeRig("provfail");
    rig.transport.failWriteRel = "station/tools/acl-probe.ps1";
    const out = await dispatchRoute(rig, "POST", "/avatars/endpoints", {
      membershipId: rig.membershipId, nodeId: rig.nodeId, provision: true,
    }, { assets: rig.assets });
    const response = out.responses[0]!;
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("AVATAR_PROVISION_FAILED");
    expect(response.error?.message).toMatch(/驻点组件安装失败/);
    expect(rig.service.listAllEndpoints()).toHaveLength(0);
    expect(rig.transport.events).not.toContain("op:probe");
    expect(rig.transport.events).not.toContain("op:provision_key");
  });

  it("probe transport failure returns the probe error and creates no endpoint", async () => {
    const rig = makeRig("probefail");
    rig.transport.probeMode = "transport-failure";
    const out = await dispatchRoute(rig, "POST", "/avatars/endpoints", {
      membershipId: rig.membershipId, nodeId: rig.nodeId, provision: true,
    }, { assets: rig.assets });
    const response = out.responses[0]!;
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("TRANSPORT_UNAVAILABLE");
    expect(response.status).toBe(502);
    expect(rig.service.listAllEndpoints()).toHaveLength(0);
    expect(rig.transport.events).not.toContain("op:provision_key");
  });

  it("SID discovery failure fails closed before any provisioning or endpoint creation", async () => {
    const rig = makeRig("sidfail");
    rig.transport.whoamiRaw = `"STATION-PC\\owner","${USER_SID}"\r\nunexpected-extra-line`;
    const out = await dispatchRoute(rig, "POST", "/avatars/endpoints", {
      membershipId: rig.membershipId, nodeId: rig.nodeId, provision: true,
    }, { assets: rig.assets });
    const response = out.responses[0]!;
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("ACL_SID_DISCOVERY_FAILED");
    expect(rig.service.listAllEndpoints()).toHaveLength(0);
    expect(rig.transport.events).toEqual(["op:whoami_sid"]);
  });

  it("trust pin failure after bind returns a clear error and leaves the new endpoint paused/not ready", async () => {
    const rig = makeRig("pinfail");
    rig.transport.failProvisionKey = true;
    const out = await dispatchRoute(rig, "POST", "/avatars/endpoints", {
      membershipId: rig.membershipId, nodeId: rig.nodeId, provision: true,
    }, { assets: rig.assets });
    const response = out.responses[0]!;
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("AVATAR_PROVISION_FAILED");
    expect(response.error?.message).toMatch(/公钥信任写入失败/);
    expect(response.error?.message).toMatch(/已暂停/);
    const eps = rig.service.listAllEndpoints();
    expect(eps).toHaveLength(1);
    expect(eps[0]!.avatarState).toBe("paused");
    expect(eps[0]!.enabled).toBe(false);
    const pauseAudits = rig.storage.controlDb.prepare(
      "SELECT * FROM sf_audit WHERE action = ? AND decision = 'allow'",
    ).all("avatar.endpoint.pause") as Array<Record<string, unknown>>;
    expect(pauseAudits).toHaveLength(1);
  });

  it("non-owner is rejected for bind-options and endpoint provision without any transport call", async () => {
    const rig = makeRig("nonowner");
    const optionsOut = await dispatchRoute(rig, "GET", "/avatars/bind-options", {}, { isOwner: false });
    expect(optionsOut.handled).toBe(true);
    expect(optionsOut.responses[0]!.status).toBe(403);
    const provOut = await dispatchRoute(rig, "POST", "/avatars/endpoints", {
      membershipId: rig.membershipId, nodeId: rig.nodeId, provision: true,
    }, { isOwner: false, assets: rig.assets });
    expect(provOut.responses[0]!.status).toBe(403);
    expect(rig.transport.events).toEqual([]);
    expect(rig.service.listAllEndpoints()).toHaveLength(0);
  });

  it("flag off rejects provision:true with AVATAR_UNAVAILABLE and touches neither transport nor assets", async () => {
    const rig = makeRig("flagoff");
    const disabledService = new AvatarService({ storage: rig.storage, config: { enabled: false, avatarRoot: join(rig.dataDir, "avatar-off") } });
    let assetCalls = 0;
    const out = await dispatchRoute(rig, "POST", "/avatars/endpoints", {
      membershipId: rig.membershipId, nodeId: rig.nodeId, provision: true,
    }, { service: disabledService, assets: rig.assets, onAssets: () => { assetCalls += 1; } });
    const response = out.responses[0]!;
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("AVATAR_UNAVAILABLE");
    expect(response.status).toBe(503);
    expect(rig.transport.events).toEqual([]);
    expect(assetCalls).toBe(0);
    expect(rig.service.listAllEndpoints()).toHaveLength(0);
  });

  it("GET /avatars/bind-options summarizes active memberships + enabled nodes without sensitive fields", async () => {
    const rig = makeRig("options");
    const disabledNode = rig.engine.createRuntimeNode({
      name: "Avatar PE 停用驻点", host: "127.0.0.1", sshUser: "owner", port: 22, workDir: join(rig.remoteRoot, "off"),
      profile: "avatar-off",
    }, "owner");
    if (!disabledNode.ok) throw new Error(disabledNode.message);
    const offRes = rig.engine.updateRuntimeNode(disabledNode.data.nodeId, { enabled: false }, "owner");
    if (!offRes.ok) throw new Error(offRes.message);

    const out = await dispatchRoute(rig, "GET", "/avatars/bind-options");
    const response = out.responses[0]!;
    expect(response.status).toBe(200);
    expect(response.ok).toBe(true);
    const data = response.data as { enabled: boolean; memberships: Array<Record<string, unknown>>; nodes: Array<Record<string, unknown>> };
    expect(data.enabled).toBe(true);
    expect(data.memberships).toHaveLength(1);
    expect(data.memberships[0]).toMatchObject({
      membershipId: rig.membershipId, projectId: rig.projectId, botId: rig.botId,
      role: "worker", sessionUid: expect.any(String), runtimeNodeId: null,
      endpointId: null, endpointState: null,
    });
    expect(typeof data.memberships[0]!.projectName).toBe("string");
    expect(typeof data.memberships[0]!.title).toBe("string");
    expect(data.nodes).toHaveLength(1);
    expect(data.nodes[0]).toEqual({
      nodeId: rig.nodeId, name: expect.any(String), host: "127.0.0.1", sshUser: "owner",
      port: 22, workDir: rig.remoteRoot, profile: "avatar1b", enabled: true,
    });
    const serialized = JSON.stringify(response.data);
    for (const forbidden of ["workerState", "lastProbeDetail", "nodeExe", "dshEntry", "credentials", "publicKeyPem", "privateKey", "answerTrust", "token"]) {
      expect(serialized.includes(forbidden), `must not leak ${forbidden}`).toBe(false);
    }

    // Once bound, the membership is annotated with its endpoint (still no secrets).
    const bind = await dispatchRoute(rig, "POST", "/avatars/endpoints", {
      membershipId: rig.membershipId, nodeId: rig.nodeId, provision: true,
    }, { assets: rig.assets });
    expect(bind.responses[0]!.status).toBe(201);
    const after = await dispatchRoute(rig, "GET", "/avatars/bind-options");
    const afterData = after.responses[0]!.data as { memberships: Array<Record<string, unknown>> };
    expect(afterData.memberships[0]!.endpointId).toEqual(expect.any(String));
    expect(afterData.memberships[0]!.endpointState).toBe("idle");
  });
});
