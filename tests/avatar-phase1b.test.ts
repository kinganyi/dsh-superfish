/**
 * Remote Avatar Phase1B tests — deferred-only thin MCP bridge, profile R2 preflight assets,
 * idempotent ingest/ACK, finalizing manifest + wall-clock deadline, read-only Broker,
 * answer -> unique child resume/signature, explicit owner retry revalidation, B1-B3 regressions
 * and real file-IPC Relay lane integration. Real timers, real child processes and temporary files;
 * no production DB/profile/station is touched.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { AvatarService, type AvatarServiceConfig } from "../src/app/avatar-service.ts";
import { AvatarRelay, type AvatarRelayNode } from "../src/app/avatar-relay.ts";
import { AvatarRuntimeRunner } from "../src/app/avatar-runtime-runner.ts";
import { buildRemoteAvatarTool } from "../src/host/avatar-tool.ts";
import * as worker from "../src/host/station/avatar-worker-v2.mjs";
import type {
  AvatarStationTransport, AvatarTransportCall, AvatarTransportGetInput, AvatarTransportGetResult,
  AvatarTransportPutInput, AvatarTransportPutResult, AvatarTransportResult, AvatarTransportTarget,
} from "../src/app/avatar-transport.ts";
import {
  computeAvatarBridgeManifestHash, computeAvatarBridgeRequestHash, sha256Tag, canonicalJson,
} from "../src/domain/avatar.ts";
import {
  buildAvatarBridgeManifest, buildAvatarIngestAck, computeBridgeAnswerHash, computePublicKeyFingerprint,
  computeRetryConfirmationHash, signAvatarAnswerPayload, signAvatarIngestAck, validateAvatarBridgeRequestFile,
  validateAvatarIngestAck, verifyStoredAvatarAnswerSignature,
  type AvatarAnswerSignedPayloadV1,
} from "../src/domain/avatar-bridge.ts";
import { buildAvatarProfileR2Patch } from "../src/app/avatar-provisioner.ts";
import { AvatarAnswerKeyManager } from "../src/app/avatar-bridge-keys.ts";

const OWNER = { actorId: "owner", humanApprovalVerified: true } as const;
const BRIDGE_SCRIPT = join(process.cwd(), "src", "host", "station", "avatar-bridge-mcp.mjs");
const V2_CAPS = {
  workerVersion: "2.1.0", protocolVersion: 2,
  capabilities: ["avatarJobs", "persistentSession", "sessionResume", "aclProbe", "preflightGate", "mcpBridge", "deferredOnly", "bridgeProfileR2", "answerSignatureVerify"],
  aclSafe: true, allowedSids: ["S-1-5-18", "S-1-5-32-544", "S-1-5-21-1-2-3-1001"],
  mcpClientAvailable: true, bridgeTool: true, bridgeHook: "deferred-only", deferredOnly: true,
  inlineBrokerEnabled: false, inlineBrokerUnsupported: true,
} as const;
const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* best effort */ } } });

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-avatar-p1b-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }));
  return dir;
}
function isoPlus(ms: number): string { return new Date(Date.now() + ms).toISOString(); }
function sleepReal(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }
function sha256FileHex(path: string): string { return createHash("sha256").update(readFileSync(path)).digest("hex"); }

interface Rig {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
  readonly service: AvatarService;
  readonly fx: {
    projectId: string; projectKey: string; botId: string; sessionUid: string; membershipId: string;
    hostSessionId: string; nodeId: string; callId: string; root: string;
    caller: { hostSessionId: string; callId: string };
  };
  readonly endpointId: string;
  readonly avatarRoot: string;
}

function grantAvatar(rig: { storage: SqliteStorage }, botId: string, projectId: string) {
  return rig.storage.createPolicy({
    subjectKind: "bot", subjectId: botId, capability: "avatar.use", scopeKind: "project",
    scopeId: projectId, effect: "allow", grantedBy: "owner", reason: "avatar phase1b test grant",
  });
}

function makeRig(tag: string, overrides: Partial<AvatarServiceConfig> = {}, opts: { grant?: boolean } = {}): Rig {
  const dir = tempDir(tag);
  const storage = SqliteStorage.open({ dataDir: join(dir, "data"), lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const root = join(dir, "workspace");
  mkdirSync(root, { recursive: true });
  const project = engine.createProject({ key: `p1b-${tag}`, name: `Phase1B 测试项目 ${tag}`, type: "code", rootPath: root }, "owner");
  if (!project.ok) throw new Error(project.message);
  const bot = engine.createBot({ name: `Phase1B BOT ${tag}`, scopeKind: "org" }, "owner");
  if (!bot.ok) throw new Error(bot.message);
  const hostSessionId = `host-p1b-${tag}`;
  const session = engine.upsertSession({ host: "dsh", sessionId: hostSessionId, botId: bot.data.botId, projectId: project.data.projectId, title: `Phase1B 会话 ${tag}` });
  if (!session.ok) throw new Error(session.message);
  const membership = engine.assignProjectRole({
    projectKey: project.data.key, botId: bot.data.botId, role: "worker",
    sessionTitle: session.data.title ?? `Phase1B 会话 ${tag}`, sessionUid: session.data.sessionUid, assignedBy: "owner",
  });
  if (!membership.ok) throw new Error(membership.message);
  const node = engine.createRuntimeNode({ name: `Phase1B 驻点 ${tag}`, host: "127.0.0.1", sshUser: "owner" }, "owner");
  if (!node.ok) throw new Error(node.message);
  const avatarRoot = join(dir, "data", "avatar");
  const service = new AvatarService({
    storage,
    config: {
      enabled: true, avatarRoot, bridgeFinalizingDeadlineMs: 5000, bridgeGrantTtlMs: 120_000,
      bridgeRequestTtlMs: 120_000, ...overrides,
    },
  });
  const bound = service.bindEndpoint(OWNER, {
    membershipId: membership.data.membershipId, nodeId: node.data.nodeId,
    protocolVersion: 2, enabled: true, capabilities: { ...V2_CAPS },
  });
  if (!bound.ok) throw new Error(`${bound.code}: ${bound.message}`);
  if (opts.grant !== false) grantAvatar({ storage }, bot.data.botId, project.data.projectId);
  return {
    dir, storage, engine, service, endpointId: bound.data.endpoint.endpointId, avatarRoot,
    fx: {
      projectId: project.data.projectId, projectKey: project.data.key, botId: bot.data.botId,
      sessionUid: session.data.sessionUid, membershipId: membership.data.membershipId,
      hostSessionId, nodeId: node.data.nodeId, callId: `call-${tag}-1`, root,
      caller: { hostSessionId, callId: `call-${tag}-1` },
    },
  };
}

async function startRunning(rig: Rig, objective: string, contextRefs?: unknown): Promise<{ jobId: string; token: number }> {
  const d = await rig.service.dispatch(
    { hostSessionId: rig.fx.caller.hostSessionId, callId: `call-auto-${randomUUID()}` },
    { objective, ...(contextRefs ? { contextRefs } : {}) },
  );
  if (!d.ok) throw new Error(`${d.code}: ${d.message}`);
  expect(d.ok).toBe(true);
  expect(rig.service.markJobSent(d.data.jobId).ok).toBe(true);
  const ep = rig.service.getEndpointById(rig.endpointId)!;
  const token = ep.fencingToken + 1;
  const c = rig.service.claimJob(d.data.jobId, { fencingToken: token, leaseOwner: "worker-test" });
  expect(c.ok).toBe(true);
  if (!c.ok) throw new Error(`${c.code}: ${c.message}`);
  return { jobId: d.data.jobId, token };
}

async function seedCompletedSession(rig: Rig, sessionId = `session-${randomUUID()}`): Promise<string> {
  const { jobId, token } = await startRunning(rig, "seed session for bridge tests");
  const done = rig.service.recordWorkerFinal(jobId, { fencingToken: token, status: "completed", resultPreview: "seed", remoteSessionId: sessionId });
  expect(done.ok).toBe(true);
  return sessionId;
}

function makeBridgeRequest(rig: Rig, jobId: string, sessionId: string, seq: number, kind: string, question: string, opts: { refs?: string[]; ttlMs?: number } = {}) {
  const requestId = `req-${jobId.replace(/[^A-Za-z0-9_-]/g, "").slice(-18)}-${seq}-${randomUUID().slice(0, 6)}`;
  const nonce = randomBytes(24).toString("hex");
  const expiresAt = isoPlus(opts.ttlMs ?? 60_000);
  const refs = opts.refs ?? [];
  const base = {
    endpointId: rig.endpointId, jobId, remoteSessionId: sessionId, requestId, nonce, seq,
    kind, question, refs, expiresAt, deferredJobId: jobId,
  };
  const requestHash = computeAvatarBridgeRequestHash(base);
  const provisional = computeAvatarBridgeManifestHash({
    endpointId: rig.endpointId, jobId, remoteSessionId: sessionId,
    items: [{ requestId, requestHash, expiresAt }],
  });
  return {
    v: "avatar-bridge-request-v1", ...base, request_remote_seq: seq, manifestHash: provisional,
    requestHash, bridgeInstanceId: "bridge-test-instance", mcpJsonRpcId: seq,
  };
}

async function jobNeedsLocal(rig: Rig, sessionId: string, requests: readonly ReturnType<typeof makeBridgeRequest>[], objective: string, contextRefs?: unknown) {
  const { jobId, token } = await startRunning(rig, objective, contextRefs);
  const { manifest, manifestHash } = buildAvatarBridgeManifest({
    endpointId: rig.endpointId, jobId, remoteSessionId: sessionId,
    requests: requests.map((r) => ({ requestId: r.requestId, requestHash: r.requestHash, expiresAt: r.expiresAt })),
  });
  const res = rig.service.recordWorkerFinal(jobId, {
    fencingToken: token, status: "needs_local", resultPreview: "needs local info",
    remoteSessionId: sessionId, deferredRequestIds: manifest.items.map((i) => i.requestId),
    expectedCount: manifest.expectedCount, manifestHash, bridgeManifest: manifest,
  });
  expect(res.ok).toBe(true);
  return { jobId, token, manifest, manifestHash, finalResult: res };
}

function newService(rig: Rig, overrides: Partial<AvatarServiceConfig>): AvatarService {
  return new AvatarService({ storage: rig.storage, config: { enabled: true, avatarRoot: rig.avatarRoot, ...overrides } });
}

// ── MCP thin bridge stdio (real child process) ────────────────────────────────────────────────

function runBridgeAsync(stationDir: string, lines: readonly unknown[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [BRIDGE_SCRIPT, "--station", stationDir], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = ""; let stderr = "";
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => { stdout += c; });
    child.stderr.on("data", (c: string) => { stderr += c; });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } reject(new Error("bridge process timeout")); }, 20_000);
    child.on("error", (err) => { clearTimeout(timer); reject(err); });
    child.on("close", (code) => { clearTimeout(timer); resolvePromise({ stdout, stderr, code }); });
    child.stdin.end(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  });
}

function bridgeFrames(n: number, args: Record<string, unknown> = { kind: "clarify", question: "need local info", refs: ["test"] }) {
  return [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ...Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: 10 + i, method: "tools/call", params: { name: "ask_local", arguments: args } })),
  ];
}

function prepareBridgeStation(tag: string, count = 3) {
  const station = tempDir(`bridge-${tag}`);
  const endpointId = "ep-bridge-test";
  const jobId = "job-bridge-test";
  const sessionId = `session-${randomUUID()}`;
  mkdirSync(join(station, "avatars"), { recursive: true });
  writeFileSync(join(station, "avatars", "bridge-context.json"), JSON.stringify({
    v: "avatar-bridge-context-v1", endpointId, jobId, remoteSessionId: sessionId,
    deferredOnly: true, inlineBrokerEnabled: false, createdAt: new Date().toISOString(),
  }), "utf8");
  return { station, endpointId, jobId, sessionId, bridgeDir: join(station, "avatars", endpointId, "state", jobId, "bridge"), count };
}

// ── Local file transport for Relay integration (real files, real timers) ──────────────────────

class FileAvatarTransport implements AvatarStationTransport {
  readonly targets = new Map<string, string>();
  puts: string[] = [];
  probeFailure: { code: string; message: string; retryable?: boolean } | null = null;
  listDelayMs = 0;
  listResolveDelayMs = 0;
  slowListPathPart = "";
  registerTarget(target: { nodeId: string; workDir: string }) { this.targets.set(target.nodeId, target.workDir); }
  rootFor(target: { nodeId: string; workDir: string }): string { return resolve(this.targets.get(target.nodeId) ?? target.workDir); }
  full(target: { nodeId: string; workDir: string }, rel: string): string {
    const root = this.rootFor(target);
    const full = resolve(root, ...rel.split("/"));
    if (!(full === root || full.startsWith(root + "\\"))) throw new Error("path escape");
    return full;
  }
  async call(call: AvatarTransportCall): Promise<AvatarTransportResult> {
    const root = this.rootFor(call.target);
    if (call.op === "probe") {
      if (this.probeFailure) return { ok: false, op: "probe", ...this.probeFailure };
      return {
        ok: true, op: "probe",
        data: {
          ok: true, code: "OK", protocolVersion: 2, workerVersion: "2.1.0",
          capabilities: V2_CAPS.capabilities, mcpClientAvailable: true, bridgeTool: true, bridgeHook: "deferred-only",
          inlineBrokerEnabled: false, inlineBrokerUnsupported: true, deferredOnly: true,
          mcpClientVersion: "0.3.0-rc.4", mcpToolCallTimeoutMs: 15000,
          bridgeAssetSha256: `sha256:${"b".repeat(64)}`, workerAssetSha256: `sha256:${"w".repeat(64)}`,
          sessionResume: "session-id", approvalPolicy: "never", permissionMode: "workspace-write",
          checks: { acl: true, canary: true }, acl: { ok: true, safe: true, allowedSids: V2_CAPS.allowedSids, roots: [{ label: "workDir", safe: true }] },
          checkedAt: new Date().toISOString(), dshVersion: "0.3.0-rc.4",
        },
      };
    }
    const rel = typeof call.payload?.relPath === "string" ? call.payload.relPath : "";
    const full = this.full(call.target, rel);
    if (call.op === "ping") return { ok: true, op: "ping", data: { pong: true } };
    if (call.op === "mkdir") { mkdirSync(full, { recursive: true }); return { ok: true, op: "mkdir", data: { created: true } }; }
    if (call.op === "list_dir") {
      if (this.listResolveDelayMs > 0) await sleepReal(this.listResolveDelayMs);
      if (this.listDelayMs > 0 && (!this.slowListPathPart || rel.includes(this.slowListPathPart))) {
        await new Promise((resolvePromise, reject) => {
          const timer = setTimeout(() => { reject(Object.assign(new Error("slow list timeout"), { code: "SLOW_LIST" })); }, this.listDelayMs);
          call.options?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(Object.assign(new Error("aborted"), { code: "ABORTED" })); }, { once: true });
        });
      }
      if (!existsSync(full) || !statSync(full).isDirectory()) return { ok: false, code: "REMOTE_FILE_NOT_FOUND", message: "dir not found", op: "list_dir" };
      const limit = Math.min(512, Math.max(1, Number(call.payload?.limit ?? 128)));
      const entries = readdirSafe(full).slice(0, limit).map((st) => ({
        name: st.name, type: st.isDirectory() ? "dir" : "file", size: st.isDirectory() ? 0 : st.size, mtimeMs: st.mtimeMs,
      }));
      return { ok: true, op: "list_dir", data: { entries, count: entries.length, truncated: false } };
    }
    if (call.op === "read_file") {
      if (!existsSync(full)) return { ok: false, code: "REMOTE_FILE_NOT_FOUND", message: "not found", retryable: false };
      const buf = readFileSync(full); return { ok: true, op: "read_file", data: { contentBase64: buf.toString("base64"), bytes: buf.length, sha256: sha256FileHex(full) } };
    }
    if (call.op === "write_file") {
      mkdirSync(dirname(full), { recursive: true });
      const buf = Buffer.from(String(call.payload?.contentBase64 ?? ""), "base64");
      if (!(call.payload?.replace === true) && existsSync(full)) return { ok: false, code: "REMOTE_FILE_CONFLICT", message: "exists", retryable: false };
      writeFileSync(full, buf); return { ok: true, op: "write_file", data: { bytes: buf.length, sha256: sha256Tag(buf).slice(7) } };
    }
    if (call.op === "remove_file") { if (existsSync(full)) rmSync(full, { force: true }); return { ok: true, op: "remove_file", data: { removed: true } }; }
    if (call.op === "provision_key") {
      const cfgPath = join(root, "station", "avatars", "config.json");
      const cfg = existsSync(cfgPath) ? JSON.parse(readFileSync(cfgPath, "utf8")) : {};
      cfg.answerTrust = call.payload?.trust;
      mkdirSync(dirname(cfgPath), { recursive: true });
      writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
      return { ok: true, op: "provision_key", data: { provisioned: true, keyCount: (call.payload?.trust as { keys?: unknown[] })?.keys?.length ?? 0 } };
    }
    return { ok: false, code: "UNSUPPORTED", message: "unsupported", retryable: false };
  }
  async putFile(input: AvatarTransportPutInput): Promise<AvatarTransportPutResult> {
    this.puts.push(input.relPath);
    const full = this.full(input.target, input.relPath);
    mkdirSync(dirname(full), { recursive: true });
    if (existsSync(full)) {
      const old = readFileSync(full);
      if (input.idempotentExisting !== false && old.equals(input.content)) return { ok: true, bytes: old.length, sha256: sha256Tag(old), idempotent: true };
      return { ok: false, code: "REMOTE_FILE_CONFLICT", message: "existing file differs", retryable: false };
    }
    writeFileSync(full, input.content);
    return { ok: true, bytes: input.content.length, sha256: sha256Tag(input.content), idempotent: false };
  }
  async getFile(input: AvatarTransportGetInput): Promise<AvatarTransportGetResult> {
    const full = this.full(input.target, input.relPath);
    if (!existsSync(full)) return { ok: false, code: "REMOTE_FILE_NOT_FOUND", message: "not found", retryable: false };
    const content = readFileSync(full);
    if (input.maxBytes !== undefined && content.length > input.maxBytes) return { ok: false, code: "REMOTE_FILE_TOO_LARGE", message: "too large", retryable: false };
    return { ok: true, bytes: content.length, sha256: sha256Tag(content), content };
  }
}

function readdirSafe(dir: string) {
  return readdirSync(dir, { withFileTypes: true }).map((e) => {
    const st = statSync(join(dir, e.name));
    return { name: e.name, isDirectory: () => e.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────

describe("thin MCP stdio bridge (real child process, deferred-only)", () => {
  it("implements JSON-RPC initialize/tools-list/ask_local, writes durable request files and returns deferred immediately", async () => {
    const st = prepareBridgeStation("ok", 3);
    const frames = bridgeFrames(3);
    frames.push({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "ask_local", arguments: { kind: "clarify", question: "need local info", refs: ["test"] } } });
    const run = await runBridgeAsync(st.station, frames);
    expect(run.code).toBe(0);
    const out = run.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(out).toHaveLength(6);
    expect(out.every((f) => f.jsonrpc === "2.0")).toBe(true);
    expect((out[0] as { result: { serverInfo: { name: string } } }).result.serverInfo.name).toBe("avatar-ask-local-bridge");
    const listed = (out[1] as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> } }).result.tools;
    expect(listed.map((t) => t.name)).toEqual(["ask_local"]);
    expect(Object.keys(listed[0]!.inputSchema.properties).sort()).toEqual(["expectedCount", "expiresAt", "kind", "question", "refs"]);
    const deferred = out.slice(2).map((f) => (f.result as { structuredContent: Record<string, unknown> }).structuredContent);
    expect(deferred.every((d) => d.status === "deferred")).toBe(true);
    expect(deferred[0]).toMatchObject({ bridgeRequestId: deferred[3]!.bridgeRequestId, requestHash: deferred[0]!.requestHash });
    expect(new Set(deferred.slice(0, 3).map((d) => d.bridgeRequestId)).size).toBe(3);
    for (const d of deferred.slice(0, 3)) expect(String(d.requestHash)).toMatch(/^sha256:[0-9a-f]{64}$/);
    const files = readdirSync(st.bridgeDir).filter((n) => n.endsWith(".req.json")).sort();
    expect(files).toHaveLength(3);
    const reqs = files.map((n) => JSON.parse(readFileSync(join(st.bridgeDir, n), "utf8")));
    expect(reqs.map((r) => r.seq).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    for (const r of reqs) expect(validateAvatarBridgeRequestFile(r, { endpointId: st.endpointId, jobId: st.jobId, remoteSessionId: st.sessionId, requestId: r.requestId }).requestHash).toBe(r.requestHash);
    // stdout is protocol-only
    for (const line of run.stdout.trim().split(/\r?\n/)) { const f = JSON.parse(line); expect(f.jsonrpc).toBe("2.0"); }
    expect(run.stderr).not.toMatch(/PRIVATE KEY|Bearer|sk-/);
  });

  it("rejects extra fields/bad kind with isError and never fakes deferred on a write failure", async () => {
    const st = prepareBridgeStation("bad");
    const bad = await runBridgeAsync(st.station, [
      ...bridgeFrames(1, { kind: "not-a-kind", question: "x" }).slice(0, 3),
      { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "ask_local", arguments: { kind: "clarify", question: "x", extra: true } } },
    ]);
    const lines = bad.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, unknown>);
    const extra = lines.find((f) => f.id === 20) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(extra.result.isError).toBe(true);
    expect(extra.result.content[0]!.text).toContain("INVALID_ARGUMENTS");
    // Create a file where the bridge directory must be: mkdir fails and the tool must not claim deferred.
    const st2 = prepareBridgeStation("writefail");
    mkdirSync(dirname(st2.bridgeDir), { recursive: true });
    writeFileSync(st2.bridgeDir, "blocker", "utf8");
    const failed = await runBridgeAsync(st2.station, bridgeFrames(1));
    const fLines = failed.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, unknown>);
    const callRes = fLines.find((f) => f.id === 10) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(callRes.result.isError).toBe(true);
    expect(callRes.result.content[0]!.text).toContain("BRIDGE_WRITE_FAILED");
    expect(callRes.result.content[0]!.text).not.toContain("status\":\"deferred");
  });

  it("serializes seq/request ids across concurrent bridge processes without losing or duplicating files", async () => {
    const st = prepareBridgeStation("concurrent");
    const runs = await Promise.all([0, 1, 2, 3].map(() => runBridgeAsync(st.station, bridgeFrames(1))));
    expect(runs.map((r) => r.code)).toEqual([0, 0, 0, 0]);
    const files = readdirSync(st.bridgeDir).filter((n) => n.endsWith(".req.json"));
    expect(files).toHaveLength(4);
    const reqs = files.map((n) => JSON.parse(readFileSync(join(st.bridgeDir, n), "utf8")));
    expect(reqs.map((r) => r.seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect(new Set(reqs.map((r) => r.nonce)).size).toBe(4);
    expect(new Set(reqs.map((r) => r.requestId)).size).toBe(4);
  });
});

describe("bridge ingestion, finalizing manifest and Broker", () => {
  it("final before requests -> finalizing no inbox; three requests ingest with signed ACK; replay/hash mismatch; converge needs_local", async () => {
    const rig = makeRig("ingest");
    const sessionId = await seedCompletedSession(rig);
    const reqs = [1, 2, 3].map((n) => makeBridgeRequest(rig, "pending", sessionId, n, "clarify", `问本地 ${n}`));
    // placeholder jobId is needed inside each signed request; rebuild with real job after start? start first then build.
    const start = await startRunning(rig, "parent asks three deferred questions");
    const realReqs = reqs.map((r, i) => makeBridgeRequest(rig, start.jobId, sessionId, i + 1, "clarify", `问本地 ${i + 1}`));
    const { manifest, manifestHash } = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: realReqs.map((r) => ({ requestId: r.requestId, requestHash: r.requestHash, expiresAt: r.expiresAt })),
    });
    const fin = rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", resultPreview: "needs local",
      remoteSessionId: sessionId, deferredRequestIds: manifest.items.map((i) => i.requestId),
      expectedCount: 3, manifestHash, bridgeManifest: manifest,
    });
    expect(fin.ok).toBe(true);
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("finalizing");
    const inboxCount = () => Number((rig.storage.controlDb.prepare(
      `SELECT count(*) AS n FROM sf_avatar_outbox o JOIN sf_events e ON e.event_id=o.ref_id
        WHERE o.topic='event_delivery' AND json_extract(e.payload,'$.jobId')=?`,
    ).get(start.jobId) as { n: number }).n);
    expect(inboxCount()).toBe(0);
    const trust = rig.service.getAnswerTrustStore().keys as never;
    for (const r of realReqs.slice(0, 2)) {
      const ing = rig.service.ingestBridgeRequest(rig.endpointId, r, { requestId: r.requestId });
      expect(ing.ok).toBe(true);
      if (!ing.ok) throw new Error(ing.message);
      expect(ing.data.duplicate).toBe(false);
      const ackCheck = validateAvatarIngestAck(ing.data.ack, r, trust);
      expect(ackCheck.signature).toMatch(/^[A-Za-z0-9+/=]+$/);
      for (const forbidden of ["answer", "answerJson", "answerHash", "answerVersion", "resolutionKind"]) expect(ing.data.ackJson).not.toHaveProperty(forbidden);
      const dup = rig.service.ingestBridgeRequest(rig.endpointId, r, { requestId: r.requestId });
      expect(dup.ok && dup.data.duplicate).toBe(true);
      if (dup.ok) expect(dup.data.ack).toEqual(ing.data.ack);
    }
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("finalizing");
    // same requestId with different question -> REPLAY_MISMATCH, no answer/state overwrite
    const tamperedBase = {
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requestId: realReqs[0]!.requestId, nonce: realReqs[0]!.nonce, seq: realReqs[0]!.seq,
      kind: realReqs[0]!.kind, question: "changed question", refs: realReqs[0]!.refs,
      expiresAt: realReqs[0]!.expiresAt, deferredJobId: start.jobId,
    };
    const tampered = { ...realReqs[0]!, ...tamperedBase, requestHash: computeAvatarBridgeRequestHash(tamperedBase) };
    const replay = rig.service.ingestBridgeRequest(rig.endpointId, tampered, { requestId: tampered.requestId });
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.code).toBe("REPLAY_MISMATCH");
    // new requestId reusing published seq/nonce -> REPLAY_MISMATCH
    const wrongKeyBase = {
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requestId: "req-different-id-same-seq", nonce: realReqs[0]!.nonce, seq: realReqs[0]!.seq,
      kind: realReqs[0]!.kind, question: realReqs[0]!.question, refs: realReqs[0]!.refs,
      expiresAt: realReqs[0]!.expiresAt, deferredJobId: start.jobId,
    };
    const wrongKey = { ...realReqs[0]!, ...wrongKeyBase, requestHash: computeAvatarBridgeRequestHash(wrongKeyBase) };
    const wrongKeyRes = rig.service.ingestBridgeRequest(rig.endpointId, wrongKey, { requestId: wrongKey.requestId });
    expect(wrongKeyRes.ok).toBe(false);
    if (!wrongKeyRes.ok) expect(wrongKeyRes.code).toBe("REPLAY_MISMATCH");
    const third = rig.service.ingestBridgeRequest(rig.endpointId, realReqs[2]!, { requestId: realReqs[2]!.requestId });
    expect(third.ok).toBe(true);
    const life = rig.service.applyBridgeLifecycle();
    expect(life.ok && life.data.needsLocal).toBe(1);
    const job = rig.service.getJobForRuntime(start.jobId)!;
    expect(job.status).toBe("needs_local");
    expect(inboxCount()).toBe(1);
    expect(job.bridgeManifestHash).toBe(manifestHash);
    expect(rig.service.getEndpointById(rig.endpointId)!.bridgeCursor).toBe(3);
    const status = rig.service.status(rig.fx.caller, { jobId: start.jobId });
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.data.bridgeRequests).toHaveLength(3);
      expect(status.data.pendingBridgeRequests).toHaveLength(3);
      expect(status.data.jobs[0]!.status).toBe("needs_local");
    }
  });

  it("real wall-clock deadline fails late manifests with BRIDGE_INGEST_DEADLINE; late requests stay expired and never revive", async () => {
    const rig = makeRig("deadline", { bridgeFinalizingDeadlineMs: 60 });
    const sessionId = await seedCompletedSession(rig);
    const start = await startRunning(rig, "deadline parent");
    const req = makeBridgeRequest(rig, start.jobId, sessionId, 1, "clarify", "late question", { ttlMs: 5000 });
    const { manifest, manifestHash } = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: [{ requestId: req.requestId, requestHash: req.requestHash, expiresAt: req.expiresAt }],
    });
    const fin = rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", resultPreview: "needs local",
      remoteSessionId: sessionId, deferredRequestIds: [req.requestId], expectedCount: 1,
      manifestHash, bridgeManifest: manifest,
    });
    expect(fin.ok).toBe(true);
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("finalizing");
    await sleepReal(110);
    const swept = rig.service.applyBridgeLifecycle();
    expect(swept.ok && swept.data.failed).toBe(1);
    const failed = rig.service.getJobForRuntime(start.jobId)!;
    expect(failed.status).toBe("failed");
    expect(failed.errorCode).toBe("BRIDGE_INGEST_DEADLINE");
    const late = rig.service.ingestBridgeRequest(rig.endpointId, req, { requestId: req.requestId });
    expect(late.ok).toBe(true);
    if (late.ok) {
      expect(late.data.request.status).toBe("expired");
      expect(late.data.request.orphanReason).toBe("JOB_FAILED");
    }
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("failed");
    const inbox = rig.storage.controlDb.prepare(
      `SELECT count(*) AS n FROM sf_avatar_outbox o JOIN sf_events e ON e.event_id=o.ref_id
        WHERE o.topic='event_delivery' AND json_extract(e.payload,'$.jobId')=? AND json_extract(e.payload,'$.status')='needs_local'`,
    ).get(start.jobId) as { n: number };
    expect(Number(inbox.n)).toBe(0);
  });

  it("manifest hash/count/list mismatch fails closed with BRIDGE_MANIFEST_MISMATCH and creates no child", async () => {
    const rig = makeRig("manifest-mismatch");
    const sessionId = await seedCompletedSession(rig);
    const start = await startRunning(rig, "manifest mismatch");
    const req = makeBridgeRequest(rig, start.jobId, sessionId, 1, "clarify", "q");
    const { manifest, manifestHash } = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: [{ requestId: req.requestId, requestHash: req.requestHash, expiresAt: req.expiresAt }],
    });
    rig.service.ingestBridgeRequest(rig.endpointId, req, { requestId: req.requestId });
    const bad = rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", remoteSessionId: sessionId,
      deferredRequestIds: [req.requestId], expectedCount: 1,
      manifestHash: `sha256:${"0".repeat(64)}`, bridgeManifest: manifest,
    });
    expect(bad.ok).toBe(true);
    const job = rig.service.getJobForRuntime(start.jobId)!;
    expect(job.status).toBe("failed");
    expect(job.errorCode).toBe("BRIDGE_MANIFEST_MISMATCH");
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes WHERE bridge_request_id=?").get(req.requestId) as { n: number }).n)).toBe(0);
    void manifestHash;
    // Valid manifest envelope but item requestHash conflicts with the ingested request -> fail closed too.
    const start2 = await startRunning(rig, "manifest item hash mismatch");
    const req2 = makeBridgeRequest(rig, start2.jobId, sessionId, 1, "clarify", "q2");
    const forged = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start2.jobId, remoteSessionId: sessionId,
      requests: [{ requestId: req2.requestId, requestHash: `sha256:${"a".repeat(64)}`, expiresAt: req2.expiresAt }],
    });
    expect(rig.service.ingestBridgeRequest(rig.endpointId, req2, { requestId: req2.requestId }).ok).toBe(true);
    const badItem = rig.service.recordWorkerFinal(start2.jobId, {
      fencingToken: start2.token, status: "needs_local", remoteSessionId: sessionId,
      deferredRequestIds: [req2.requestId], expectedCount: 1,
      manifestHash: forged.manifestHash, bridgeManifest: forged.manifest,
    });
    expect(badItem.ok).toBe(true);
    const job2 = rig.service.getJobForRuntime(start2.jobId)!;
    expect(job2.status).toBe("failed");
    expect(job2.errorCode).toBe("BRIDGE_MANIFEST_MISMATCH");
  });

  it("read-only Broker auto-answers only allowed kinds, denies local_action, keeps clarify pending and creates no child", async () => {
    const rig = makeRig("broker");
    mkdirSync(join(rig.fx.root, "notes"), { recursive: true });
    writeFileSync(join(rig.fx.root, "notes", "brief.txt"), "alpha beta LOCAL_FILE_OK no secrets", "utf8");
    const sessionId = await seedCompletedSession(rig);
    const start = await startRunning(rig, "broker read-only test", [{ kind: "workspace_file", path: "notes/brief.txt" }]);
    const specs: Array<[string, string, string[]]> = [
      ["project_context.read", "当前项目目标是什么？", []],
      ["role_memory.search", "nonexistent-token-xyz", []],
      ["status.read", "当前任务状态？", []],
      ["file.read", "读取已授权文件", ["file:notes/brief.txt"]],
      ["clarify", "需要你判断采用哪个方案？", []],
      ["local_action", "请直接删除本机文件", []],
    ];
    const reqs = specs.map(([kind, question, refs], i) => makeBridgeRequest(rig, start.jobId, sessionId, i + 1, kind, question, { refs }));
    for (const r of reqs) expect(rig.service.ingestBridgeRequest(rig.endpointId, r, { requestId: r.requestId }).ok).toBe(true);
    const { manifest, manifestHash } = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: reqs.map((r) => ({ requestId: r.requestId, requestHash: r.requestHash, expiresAt: r.expiresAt })),
    });
    const outs = rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", resultPreview: "mixed broker",
      remoteSessionId: sessionId, deferredRequestIds: manifest.items.map((i) => i.requestId),
      expectedCount: 6, manifestHash, bridgeManifest: manifest,
    });
    expect(outs.ok).toBe(true);
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("needs_local");
    const states = reqs.map((r) => rig.service.getBridgeRequestForRuntime(r.requestId)!);
    for (const i of [0, 1, 2, 3]) {
      expect(states[i]!.status).toBe("answered");
      expect(states[i]!.resolutionKind).toBe("broker_reply");
      expect(states[i]!.answerVersion).toBe(0);
      expect(states[i]!.resumeJobId).toBeNull();
    }
    expect(states[3]!.answerJson && JSON.stringify(states[3]!.answerJson)).toContain("LOCAL_FILE_OK");
    expect(states[4]!.status).toBe("pending");
    expect(states[5]!.status).toBe("denied");
    expect(states[5]!.resolutionKind).toBe("deny");
    const childJobs = rig.service.getOwnerOverview().endpoints.flatMap((e) => e.activeJob ? [e.activeJob] : []);
    void childJobs;
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes").get() as { n: number }).n)).toBe(0);
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get() as { n: number }).n)).toBe(2); // seed + parent
    // revoking avatar.use immediately expires the remaining pending clarify request
    const policy = rig.storage.listPolicies().find((p) => p.capability === "avatar.use" && p.subjectId === rig.fx.botId && p.effect === "allow");
    expect(policy).toBeTruthy();
    rig.storage.revokePolicy(policy!.policyId, "broker revoke test");
    rig.service.applyBridgeLifecycle();
    expect(rig.service.getBridgeRequestForRuntime(reqs[4]!.requestId)!.status).toBe("expired");
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("needs_local");
  });
});

describe("answer -> unique child resume, Ed25519 signature/trust, explicit owner retry", () => {
  it("respond_bridge creates exactly one child/anchor/outbox atomically, is idempotent on same answer, rejects mismatch, signs with pinned key", async () => {
    const rig = makeRig("answer");
    const sessionId = await seedCompletedSession(rig);
    const start = await startRunning(rig, "continue report after local answer");
    const reqs = [1, 2].map((n) => makeBridgeRequest(rig, start.jobId, sessionId, n, "clarify", `选择方案 ${n}？`));
    for (const r of reqs) expect(rig.service.ingestBridgeRequest(rig.endpointId, r, { requestId: r.requestId }).ok).toBe(true);
    const { manifest, manifestHash } = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: reqs.map((r) => ({ requestId: r.requestId, requestHash: r.requestHash, expiresAt: r.expiresAt })),
    });
    expect(rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", remoteSessionId: sessionId,
      deferredRequestIds: manifest.items.map((i) => i.requestId), expectedCount: 2,
      manifestHash, bridgeManifest: manifest,
    }).ok).toBe(true);
    const answer = "采用方案 A，继续完成报告；不要超出原任务权限。";
    const beforeJobs = Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get() as { n: number }).n);
    const res = rig.service.respondBridge(rig.fx.caller, { bridgeRequestId: reqs[0]!.requestId, answer });
    if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
    expect(res.ok).toBe(true);
    const data = res.data;
    expect(data.idempotent).toBe(false);
    expect(data.childJob.status).toBe("queued");
    expect(data.childJob.parentJobId).toBe(start.jobId);
    expect(data.childJob.triggerKind).toBe("resume_from_bridge");
    expect(data.childJob.remoteSessionId).toBe(sessionId);
    expect(data.childJob.endpointId).toBe(rig.endpointId);
    expect(data.childJob.objective).toContain("采用方案 A");
    expect(data.childJob.idempotencyKey).toBe(`avatar-resume-v1:${createHash("sha256").update(["avatar-resume-v1", start.jobId, reqs[0]!.requestId, "1", data.answerHash].join("\0")).digest("hex")}`);
    expect(data.answerVersion).toBe(1);
    expect(data.answerHash).toBe(computeBridgeAnswerHash(reqs[0]!.requestId, 1, { text: answer }));
    expect(rig.service.getJobForRuntime(data.childJobId)!.status).toBe("queued");
    const outbox = rig.storage.controlDb.prepare("SELECT topic, ref_id, state FROM sf_avatar_outbox WHERE topic='job_dispatch' AND ref_id=?").all(data.childJobId) as Array<{ topic: string; ref_id: string; state: string }>;
    expect(outbox).toHaveLength(1); expect(outbox[0]!.state).toBe("queued");
    const reqAfter = rig.service.getBridgeRequestForRuntime(reqs[0]!.requestId)!;
    expect(reqAfter).toMatchObject({ status: "answered", resolutionKind: "deferred_resume", answerVersion: 1, resumeState: "enqueued", resumeJobId: data.childJobId, resolvedBy: "local_bot" });
    expect(reqAfter.answerSignature).toBeTruthy();
    const anchor = rig.storage.controlDb.prepare("SELECT * FROM sf_avatar_bridge_resumes WHERE bridge_request_id=?").all(reqs[0]!.requestId) as Array<Record<string, unknown>>;
    expect(anchor).toHaveLength(1);
    expect(anchor[0]!.child_job_id).toBe(data.childJobId);
    expect(anchor[0]!.answer_version).toBe(1);
    const trust = rig.service.getAnswerTrustStore().keys as never;
    const sigOk = verifyStoredAvatarAnswerSignature(reqAfter.answerSignature, trust, Date.now(), {
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      bridgeRequestId: reqs[0]!.requestId, nonce: reqs[0]!.nonce, requestRemoteSeq: reqs[0]!.seq,
      requestHash: reqs[0]!.requestHash, answerVersion: 1, answerHash: data.answerHash, answerStatus: "answered",
    });
    expect(sigOk.ok).toBe(true);
    if (sigOk.ok) {
      const stored = JSON.parse(JSON.stringify(reqAfter.answerSignature)) as { payload: Record<string, unknown>; signature: string };
      stored.payload.answerHash = `sha256:${"1".repeat(64)}`;
      const tampered = verifyStoredAvatarAnswerSignature(stored, trust, Date.now());
      expect(tampered.ok).toBe(false);
      if (!tampered.ok) expect(tampered.code).toBe("ANSWER_SIGNATURE_INVALID");
      const unknown = verifyStoredAvatarAnswerSignature(reqAfter.answerSignature, [{ ...trust[0], keyId: "avk_unknown" }], Date.now());
      expect(unknown.ok).toBe(false);
      if (!unknown.ok) expect(unknown.code).toBe("UNTRUSTED_KEY");
      const wrongFp = verifyStoredAvatarAnswerSignature(reqAfter.answerSignature, [{ ...trust[0], fingerprint: `sha256:${"f".repeat(64)}` }], Date.now());
      expect(wrongFp.ok).toBe(false);
      if (!wrongFp.ok) expect(wrongFp.code).toBe("UNTRUSTED_KEY");
      const revoked = verifyStoredAvatarAnswerSignature(reqAfter.answerSignature, [{ ...trust[0], status: "revoked" }], Date.now());
      expect(revoked.ok).toBe(false);
      if (!revoked.ok) expect(revoked.code).toBe("UNTRUSTED_KEY");
      const graceExpired = verifyStoredAvatarAnswerSignature(reqAfter.answerSignature, [{ ...trust[0], status: "grace", graceUntil: new Date(Date.now() - 1000).toISOString() }], Date.now());
      expect(graceExpired.ok).toBe(false);
      if (!graceExpired.ok) expect(graceExpired.code).toBe("UNTRUSTED_KEY");
    }
    // same answer replay -> same child, no second row; different answer -> REPLAY_MISMATCH
    const dup = rig.service.respondBridge(rig.fx.caller, { bridgeRequestId: reqs[0]!.requestId, answer });
    expect(dup.ok && dup.data.idempotent && dup.data.childJobId === data.childJobId).toBe(true);
    const diff = rig.service.respondBridge(rig.fx.caller, { bridgeRequestId: reqs[0]!.requestId, answer: "改为方案 B" });
    expect(diff.ok).toBe(false);
    if (!diff.ok) expect(diff.code).toBe("REPLAY_MISMATCH");
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get() as { n: number }).n)).toBe(beforeJobs + 1);
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes").get() as { n: number }).n)).toBe(1);
    // tool adapter exposes respond_bridge and uses host exec identity, not caller-supplied membership
    const tool = buildRemoteAvatarTool(rig.service);
    const toolRes = await tool.execute(
      { action: "respond_bridge", bridgeRequestId: reqs[1]!.requestId, answer: "继续用方案 B 收尾" },
      { agent: { id: rig.fx.hostSessionId }, callId: "tool-call-p1b-1" } as never,
    );
    expect(toolRes.ok).toBe(true);
    const retryAttempt = await tool.execute(
      { action: "retry_from_bridge", bridgeRequestId: reqs[0]!.requestId },
      { agent: { id: rig.fx.hostSessionId }, callId: "tool-call-p1b-2" } as never,
    );
    expect(retryAttempt.ok).toBe(false);
    expect(retryAttempt.error).toBe("HUMAN_GATE_REQUIRED");
    // child terminal -> old anchor still immutable/not reusable for another child
    expect(rig.service.markJobSent(data.childJobId).ok).toBe(true);
    const ep = rig.service.getEndpointById(rig.endpointId)!;
    const childClaim = rig.service.claimJob(data.childJobId, { fencingToken: ep.fencingToken + 1, leaseOwner: "worker-child" });
    expect(childClaim.ok).toBe(true);
    const childDone = rig.service.recordWorkerFinal(data.childJobId, {
      fencingToken: ep.fencingToken + 1, status: "completed", resultPreview: "continued with local answer",
      remoteSessionId: sessionId,
    });
    expect(childDone.ok).toBe(true);
    expect(rig.service.getJobForRuntime(data.childJobId)!.status).toBe("completed");
    const replayAfterTerminal = rig.service.respondBridge(rig.fx.caller, { bridgeRequestId: reqs[0]!.requestId, answer });
    expect(replayAfterTerminal.ok && replayAfterTerminal.data.idempotent && replayAfterTerminal.data.childJobId === data.childJobId).toBe(true);
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes WHERE bridge_request_id=?").get(reqs[0]!.requestId) as { n: number }).n)).toBe(1);
    // cross-member session cannot answer
    const other = makeRig("other-member");
    const forbidden = rig.service.respondBridge({ hostSessionId: other.fx.hostSessionId, callId: "cross-1" }, { bridgeRequestId: reqs[1]!.requestId, answer: "越权回答" });
    expect(forbidden.ok).toBe(false);
  });

  it("owner-only explicit retry revalidates current grant/target, creates NEW request/version/child, is idempotent per confirmation and rejects stale/mismatch", async () => {
    const rig = makeRig("retry");
    const sessionId = await seedCompletedSession(rig);
    const start = await startRunning(rig, "retry original objective");
    const req = makeBridgeRequest(rig, start.jobId, sessionId, 1, "clarify", "需要确认方案", { refs: ["policy:q1", "section:2"] });
    expect(rig.service.ingestBridgeRequest(rig.endpointId, req, { requestId: req.requestId }).ok).toBe(true);
    const { manifest, manifestHash } = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: [{ requestId: req.requestId, requestHash: req.requestHash, expiresAt: req.expiresAt }],
    });
    expect(rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", remoteSessionId: sessionId,
      deferredRequestIds: [req.requestId], expectedCount: 1, manifestHash, bridgeManifest: manifest,
    }).ok).toBe(true);
    const answered = rig.service.respondBridgeAsOwner(OWNER, { bridgeRequestId: req.requestId, answer: "按方案 A 完成" });
    if (!answered.ok) throw new Error(`${answered.code}: ${answered.message}`);
    expect(answered.ok).toBe(true);
    const childId = answered.data.childJobId;
    // old child must be terminal before retry
    const earlyPreview = rig.service.getBridgeRetryPreview(OWNER, req.requestId);
    expect(earlyPreview.ok).toBe(false);
    if (!earlyPreview.ok) expect(earlyPreview.code).toBe("RETRY_OLD_ANCHOR_INVALID");
    expect(rig.service.markJobSent(childId).ok).toBe(true);
    let ep = rig.service.getEndpointById(rig.endpointId)!;
    expect(rig.service.claimJob(childId, { fencingToken: ep.fencingToken + 1, leaseOwner: "worker-child" }).ok).toBe(true);
    expect(rig.service.recordWorkerFinal(childId, { fencingToken: ep.fencingToken + 1, status: "failed", errorCode: "CHILD_FAILED", remoteSessionId: sessionId }).ok).toBe(true);
    // bot cannot retry even with humanApprovalVerified flag; owner gate rejects non-human actor
    const botRetry = rig.service.retryFromBridge({ actorId: "bot:evil", humanApprovalVerified: true }, { bridgeRequestId: req.requestId, confirmationHash: `sha256:${"a".repeat(64)}` });
    expect(botRetry.ok).toBe(false);
    if (!botRetry.ok) expect(botRetry.code).toBe("HUMAN_GATE_REQUIRED");
    const preview = rig.service.getBridgeRetryPreview(OWNER, req.requestId);
    expect(preview.ok).toBe(true);
    if (!preview.ok) throw new Error(`${preview.code}: ${preview.message}`);
    const expectedHash = computeRetryConfirmationHash({
      oldRequestId: req.requestId, oldAnswerVersion: 1, answerHash: answered.data.answerHash,
      targetId: start.jobId, targetVersion: preview.data.targetVersion, grantId: preview.data.grantId,
      grantVersion: preview.data.grantVersion, confirmedBy: "human:owner",
    });
    expect(preview.data.confirmationHash).toBe(expectedHash);
    const wrong = rig.service.retryFromBridge(OWNER, { bridgeRequestId: req.requestId, confirmationHash: `sha256:${"b".repeat(64)}` });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.code).toBe("RETRY_CONFIRMATION_MISMATCH");
    const retried = rig.service.retryFromBridge(OWNER, { bridgeRequestId: req.requestId, confirmationHash: expectedHash });
    expect(retried.ok).toBe(true);
    if (!retried.ok) throw new Error(`${retried.code}: ${retried.message}`);
    expect(retried.data.idempotent).toBe(false);
    expect(retried.data.request.bridgeRequestId).not.toBe(req.requestId);
    expect(retried.data.request.retryOfRequestId).toBe(req.requestId);
    expect(retried.data.request.retrySeq).toBe(1);
    expect(retried.data.request.confirmationRef).toBe(expectedHash);
    expect(retried.data.request.status).toBe("answered");
    expect(retried.data.request.answerVersion).toBe(1);
    expect(retried.data.request.resolutionKind).toBe("deferred_resume");
    expect(retried.data.childJob.parentJobId).toBe(childId);
    expect(retried.data.childJob.triggerKind).toBe("retry");
    expect(retried.data.childJob.remoteSessionId).toBe(sessionId);
    expect(retried.data.childJob.objective).toContain("按方案 A 完成");
    expect(rig.service.getBridgeRequestForRuntime(req.requestId)!.status).toBe("answered");
    // N6: the retried request persists the complete canonical request payload (question/refs/kind/
    // expiresAt preserved; only identity/nonce/seq/hash/retry bindings are new) and is re-validatable.
    const newRow = rig.service.getBridgeRequestForRuntime(retried.data.request.bridgeRequestId)!;
    expect(newRow.requestJson).toMatchObject({
      v: "avatar-bridge-request-v1", endpointId: rig.endpointId, jobId: childId, remoteSessionId: sessionId,
      requestId: newRow.bridgeRequestId, nonce: newRow.requestNonce, seq: newRow.requestRemoteSeq,
      request_remote_seq: newRow.requestRemoteSeq, kind: "clarify", question: "需要确认方案",
      refs: ["policy:q1", "section:2"], expiresAt: req.expiresAt, deferredJobId: childId,
      manifestHash: null, requestHash: newRow.requestHash,
    });
    expect(newRow.requestNonce).not.toBe(req.nonce);
    expect(newRow.requestId).not.toBe(req.requestId);
    expect(newRow.requestRemoteSeq).toBe(1);
    const revalidated = validateAvatarBridgeRequestFile(newRow.requestJson, {
      endpointId: rig.endpointId, jobId: childId, remoteSessionId: sessionId, requestId: newRow.bridgeRequestId,
    });
    expect(revalidated).toMatchObject({ question: "需要确认方案", refs: ["policy:q1", "section:2"], requestHash: newRow.requestHash });
    expect(revalidated.requestHash).toBe(computeAvatarBridgeRequestHash({
      endpointId: rig.endpointId, jobId: childId, remoteSessionId: sessionId,
      requestId: newRow.bridgeRequestId, nonce: newRow.requestNonce, seq: newRow.requestRemoteSeq,
      kind: "clarify", question: "需要确认方案", refs: ["policy:q1", "section:2"],
      expiresAt: req.expiresAt, deferredJobId: childId,
    }));
    expect(retried.data.request.questionPreview).toBe("需要确认方案");
    expect(retried.data.request.refs).toEqual(["policy:q1", "section:2"]);
    // The old request/anchor remains untouched and is not reused by the new retry request.
    expect(rig.service.getBridgeRequestForRuntime(req.requestId)!.requestJson.question).toBe("需要确认方案");
    expect(rig.service.getBridgeRequestForRuntime(req.requestId)!.answerVersion).toBe(1);
    const anchorsBefore = Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes").get() as { n: number }).n);
    expect(anchorsBefore).toBe(2);
    const replay = rig.service.retryFromBridge(OWNER, { bridgeRequestId: req.requestId, confirmationHash: expectedHash });
    expect(replay.ok && replay.data.idempotent && replay.data.childJobId === retried.data.childJobId).toBe(true);
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes").get() as { n: number }).n)).toBe(2);
    // Grant stale: revoke policy then preview must fail without creating anything.
    const policy = rig.storage.listPolicies().find((p) => p.capability === "avatar.use" && p.subjectId === rig.fx.botId && p.effect === "allow")!;
    rig.storage.revokePolicy(policy.policyId, "retry grant stale");
    const staleGrant = rig.service.getBridgeRetryPreview(OWNER, req.requestId);
    expect(staleGrant.ok).toBe(false);
    if (!staleGrant.ok) expect(["RETRY_GRANT_STALE", "POLICY_DENIED"]).toContain(staleGrant.code);
  });

  it("expired pending request rejects answer and stays expired; target/session change fails closed", async () => {
    const rig = makeRig("answer-expired");
    const sessionId = await seedCompletedSession(rig);
    const start = await startRunning(rig, "short-lived request");
    const req = makeBridgeRequest(rig, start.jobId, sessionId, 1, "clarify", "quick question", { ttlMs: 80 });
    expect(rig.service.ingestBridgeRequest(rig.endpointId, req, { requestId: req.requestId }).ok).toBe(true);
    const { manifest, manifestHash } = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: [{ requestId: req.requestId, requestHash: req.requestHash, expiresAt: req.expiresAt }],
    });
    expect(rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", remoteSessionId: sessionId,
      deferredRequestIds: [req.requestId], expectedCount: 1, manifestHash, bridgeManifest: manifest,
    }).ok).toBe(true);
    await sleepReal(120);
    const expired = rig.service.respondBridge(rig.fx.caller, { bridgeRequestId: req.requestId, answer: "too late" });
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.code).toBe("ANSWER_EXPIRED");
    expect(rig.service.getBridgeRequestForRuntime(req.requestId)!.status).toBe("expired");
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes").get() as { n: number }).n)).toBe(0);
  });
});

// ── Worker B1/B2/B3 regressions and real file-IPC Relay integration ───────────────────────────

function makeWorkerConfig(root: string, rig?: Rig) {
  const cfg: Record<string, unknown> = {
    ...worker.defaultConfig(root),
    allowedSids: [...V2_CAPS.allowedSids],
    repairWorkspaceAclOnKill: false,
    ...(rig ? { answerTrust: { keys: rig.service.getAnswerTrustStore().keys } } : {}),
  };
  for (const dir of [String(cfg.dshHome), String(cfg.agentsHome), String(cfg.workspaceDir), join(root, "station", "bin")]) mkdirSync(dir, { recursive: true });
  return cfg;
}

function makeWorkerEnvelope(jobId: string, endpointId: string, sessionId: string | null, objective = "worker test objective") {
  const contextBundle = {
    schemaVersion: 1, jobId, endpointId,
    identity: { botId: "bot-test", membershipId: "mem-test", projectId: "proj-test", streamId: null, role: "worker", localSessionUid: "sess-local", botDisplayName: "TestBot" },
    roleBrief: "test", remoteInstructions: { userFacing: false, workspace: "<station-workspace>", askLocalTool: "mcp__ask_local__ask_local", missingInfoRule: "ask", securityBoundary: "none" },
    task: { objective, acceptance: [], constraints: [], deadlineMs: 5000 }, projectContext: null, memoryRefs: [], libraryRefs: [], inputFiles: [],
    allowedLocalReads: { kinds: [], roots: [], scopes: [], maxResponseBytes: 0 }, createdAt: new Date().toISOString(),
  };
  const contextBundleSha256 = sha256Tag(canonicalJson(contextBundle));
  const manifestSha256 = sha256Tag(canonicalJson({ v: "avatar-input-manifest-v1", jobId, endpointId, files: [] }));
  const inputManifest = { v: "avatar-input-manifest-v1", jobId, endpointId, createdAt: new Date().toISOString(), files: [], manifestSha256 };
  const base = {
    protocolVersion: 2, kind: "avatar_run", jobId, endpointId, membershipId: "mem-test", projectId: "proj-test", botId: "bot-test",
    taskOrdinal: 1, objective, contextBundle, contextBundleSha256, inputManifest, timeoutMs: 5000,
    createdAt: new Date().toISOString(), idempotencyKey: `idem-${jobId}`, requestedSessionId: sessionId, artifactPaths: [],
    limits: { maxArtifacts: 64, maxArtifactBytes: 8 * 1024 * 1024, maxTotalArtifactBytes: 32 * 1024 * 1024 },
  };
  return { ...base, envelopeSha256: sha256Tag(canonicalJson(base)) };
}

function stageWorkerEnvelope(root: string, endpointId: string, env: Record<string, unknown>) {
  const L = worker.avatarLayout(root, endpointId);
  for (const d of [L.inbox, L.outbox, L.state, L.bridge, L.logs, join(L.endpoint, "state", String(env.jobId), "bridge")]) mkdirSync(d, { recursive: true });
  writeFileSync(L.inboxFile(String(env.jobId)), JSON.stringify(env, null, 2) + "\n", "utf8");
  return L;
}

function bridgeRunResult(extra: Record<string, unknown> = {}) {
  return {
    exitCode: 0, signal: null, cancelled: false, timedOut: false, killConfirmed: false, killRefused: false,
    spawnError: null, sessionId: null, sessionEventId: null, finalKind: null, finalSessionId: null,
    finalText: "", errorMessages: [], toolCalls: [], stdoutText: "", stderrText: "",
    stdoutBytes: 0, stderrBytes: 0, eventCount: 0, parseErrors: 0, durationMs: 1, ...extra,
  };
}

function writeFakeSessionStorage(cfg: Record<string, unknown>, sid: string) {
  const dir = join(String(cfg.dshHome), "sessions", "fake-workspace", sid);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "session.v4.jsonl"), JSON.stringify({ type: "session", sessionId: sid }) + "\n", "utf8");
}

function fakeAclProbeResult(cfg: Record<string, unknown>, workDir: string, unsafeLabels: readonly string[] = []) {
  const unsafe = new Set(unsafeLabels);
  const roots = [
    { label: "workDir", root: resolve(workDir) },
    { label: "home", root: resolve(String(cfg.dshHome)) },
    { label: "station", root: join(resolve(workDir), "station") },
    { label: "workspace", root: resolve(String(cfg.workspaceDir)) },
  ].map(({ label, root }) => {
    const safe = !unsafe.has(label);
    return {
      label, root, safe, exitCode: safe ? 0 : 2,
      areAccessRulesProtected: safe,
      reasonCodes: safe ? [] : ["NON_ALLOWLIST_ACE", "ACL_NOT_PROTECTED"],
      nonAllowlistAceCount: safe ? 0 : 1,
      inheritedAceCount: 0,
    };
  });
  const allSafe = roots.every((r) => r.safe);
  return {
    ok: allSafe, code: allSafe ? "OK" : "STATION_ACL_UNSAFE", safe: allSafe,
    allowedSids: [...(cfg.allowedSids as string[])], roots,
  };
}

interface BridgeRelayRig { readonly rig: Rig; readonly target: AvatarTransportTarget; readonly relay: AvatarRelay; readonly cfg: Record<string, unknown>; readonly remoteRoot: string; readonly transport: FileAvatarTransport; readonly node: AvatarRelayNode; }

function makeBridgeRelayRig(
  tag: string,
  overrides: Partial<AvatarServiceConfig> = {},
  relayOverrides: { readonly bridgeOpTimeoutMs?: number } = {},
): BridgeRelayRig {
  const rig = makeRig(tag, overrides);
  const remoteRoot = join(rig.dir, "remote-root");
  mkdirSync(remoteRoot, { recursive: true });
  const cfg = makeWorkerConfig(remoteRoot, rig);
  const transport = new FileAvatarTransport();
  const node: AvatarRelayNode = { nodeId: rig.fx.nodeId, host: "127.0.0.1", sshUser: "owner", port: 22, workDir: remoteRoot };
  transport.registerTarget(node);
  const relay = new AvatarRelay({
    service: rig.service, transport, avatarRoot: rig.avatarRoot,
    resolveNode: (id) => id === node.nodeId ? node : null,
    resultGraceMs: 500, bridgeOpTimeoutMs: relayOverrides.bridgeOpTimeoutMs ?? 300, bridgeMaxItemsPerPoll: 16,
  });
  rig.service.setRelay(relay);
  return { rig, target: { nodeId: node.nodeId, host: node.host, sshUser: node.sshUser, port: node.port, workDir: node.workDir }, relay, cfg, remoteRoot, transport, node };
}

describe("Phase1A review regressions B1-B3", () => {
  it("B1: claimed job without outbox, worker crash/restart recovery writes same generation token; Relay converges to indeterminate without rerun", async () => {
    const rr = makeBridgeRelayRig("b1");
    const { rig, remoteRoot, relay, cfg } = rr;
    const d = await rig.service.dispatch({ hostSessionId: rig.fx.caller.hostSessionId, callId: "call-b1-1" }, { objective: "B1 crash after claim" });
    expect(d.ok).toBe(true);
    if (!d.ok) throw new Error(d.message);
    expect((await rig.service.pumpDispatchOnce()).ok).toBe(true);
    const L = worker.avatarLayout(remoteRoot, rig.endpointId);
    const env = JSON.parse(readFileSync(L.inboxFile(d.data.jobId), "utf8"));
    const now = new Date().toISOString();
    mkdirSync(dirname(L.claimFile(d.data.jobId)), { recursive: true });
    writeFileSync(L.claimFile(d.data.jobId), JSON.stringify({
      protocolVersion: 2, kind: "avatar_claim", jobId: d.data.jobId, endpointId: rig.endpointId,
      workerId: "dead-worker", workerPid: 999999, pid: 999999, fencingToken: 1, leaseId: "dead-lease",
      processStartTime: now, envelopeSha256: env.envelopeSha256, idempotencyKey: env.idempotencyKey, claimedAt: now,
    }), "utf8");
    writeFileSync(L.lease, JSON.stringify({
      protocolVersion: 2, token: 1, fencingToken: 1, ownerWorkerId: "dead-worker", pid: 999999,
      processStartTime: now, processStartTimeMs: Date.parse(now), leaseId: "dead-lease", state: "active",
      jobId: d.data.jobId, heartbeatAt: new Date(Date.now() - 60_000).toISOString(), ttlMs: 30000, acquiredAt: now,
      childPid: null, childStartTimeMs: null, childCommandLine: null,
    }), "utf8");
    const firstPoll = await relay.pollJob({ job: rig.service.getJobForRuntime(d.data.jobId)!, endpoint: rig.service.getEndpointById(rig.endpointId)! });
    expect(firstPoll.ok).toBe(true);
    expect(["waiting", "claimed"]).toContain(firstPoll.action);
    expect(rig.service.getJobForRuntime(d.data.jobId)!.status).toBe("running");
    // Restart recovery path: no runner may be invoked; same generation token is preserved.
    let runnerCalled = false;
    const rec = await worker.runWorkerJob({
      workDir: remoteRoot, endpointId: rig.endpointId, jobId: d.data.jobId, config: cfg,
      skipPreflight: true, processInspector: () => null,
      runner: async () => { runnerCalled = true; throw new Error("must not rerun"); },
    });
    expect(runnerCalled).toBe(false);
    expect(rec.recovered).toBe(true);
    expect(rec.result.fencingToken).toBe(1);
    expect(rec.result.status).toBe("indeterminate");
    expect(rec.result.reason).toBe("ALREADY_CLAIMED_NO_RESULT");
    expect(rec.result.remoteSessionId).toBeNull();
    const leaseAfter = worker.readLease(L);
    expect(leaseAfter.state).toBe("released");
    expect(leaseAfter.token).toBe(1); // no token+1 consumed by recovery
    const secondPoll = await relay.pollJob({ job: rig.service.getJobForRuntime(d.data.jobId)!, endpoint: rig.service.getEndpointById(rig.endpointId)! });
    expect(secondPoll.ok).toBe(true);
    expect(secondPoll.action).toBe("indeterminate");
    const job = rig.service.getJobForRuntime(d.data.jobId)!;
    expect(job.status).toBe("indeterminate");
    expect(job.errorCode).toBe("INDETERMINATE");
    expect(rig.service.getEndpointById(rig.endpointId)!.avatarState).toBe("error");
    expect(runnerCalled).toBe(false);
  });

  it("B2: killRefused/DSH_KILL_UNVERIFIED keeps lease active with recorded child identity; next worker is REMOTE_SESSION_BUSY while child identity lives", async () => {
    const root = tempDir("b2");
    const ep = "ep-b2";
    const cfg = { ...makeWorkerConfig(root), repairWorkspaceAclOnKill: true };
    const env = makeWorkerEnvelope("job-b2", ep, null);
    const L = stageWorkerEnvelope(root, ep, env);
    const childIdentity = { pid: 424242, creationTimeMs: 1700000000000, commandLine: "node.exe avatar-worker-v2.mjs fake-child" };
    let aclCalls = 0;
    const forbiddenAcl = () => { aclCalls += 1; throw new Error("N9: ACL probe/repair must not run for an unconfirmed child"); };
    const res = await worker.runWorkerJob({
      workDir: root, endpointId: ep, jobId: "job-b2", config: cfg, skipPreflight: true,
      aclProbe: forbiddenAcl, aclRepair: forbiddenAcl,
      runner: async (ctx: { onChildIdentity?: (id: typeof childIdentity) => void }) => {
        ctx.onChildIdentity?.(childIdentity);
        return bridgeRunResult({ timedOut: true, cancelled: false, killRefused: true, killConfirmed: false, exitCode: null });
      },
    });
    expect(res.result.status).toBe("indeterminate");
    expect(res.result.errorCode).toBe("DSH_KILL_UNVERIFIED");
    expect(res.leaseHeld).toBe(true);
    expect(res.result.workspaceAclRepair).toBeUndefined();
    expect(aclCalls).toBe(0);
    const lease = JSON.parse(readFileSync(L.lease, "utf8"));
    expect(lease.state).toBe("active");
    expect(lease.token).toBe(1);
    expect(lease.childPid).toBe(childIdentity.pid);
    expect(lease.childStartTimeMs).toBe(childIdentity.creationTimeMs);
    expect(lease.childCommandLine).toBe(childIdentity.commandLine);
    lease.heartbeatAt = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(L.lease, JSON.stringify(lease), "utf8");
    const inspectorAlive = (pid: number) => pid === childIdentity.pid ? { pid: childIdentity.pid, creationTimeMs: childIdentity.creationTimeMs, commandLine: childIdentity.commandLine } : null;
    expect(() => worker.acquireEndpointLease(L, { workerId: "next-worker", jobId: "job-next", processInspector: inspectorAlive })).toThrow(/REMOTE_SESSION_BUSY/);
    // Only after positive proof both old owner and child are absent can token advance and proceed.
    const next = worker.acquireEndpointLease(L, { workerId: "next-worker", jobId: "job-next", processInspector: () => null });
    expect(next.token).toBe(2);
    worker.releaseEndpointLease(L, next);
  });

  it("N1: runner exception with an unknown spawned child keeps lease active, retains child identity and blocks the next worker", async () => {
    const root = tempDir("n1-runner-throw");
    const ep = "ep-n1";
    const cfg = { ...makeWorkerConfig(root), repairWorkspaceAclOnKill: true };
    const env = makeWorkerEnvelope("job-n1", ep, null);
    const L = stageWorkerEnvelope(root, ep, env);
    const childIdentity = { pid: 424243, creationTimeMs: 1700000000123, commandLine: "node.exe avatar-worker-v2.mjs fake-child-n1" };
    let aclCalls = 0;
    const forbiddenAcl = () => { aclCalls += 1; throw new Error("N9: ACL probe/repair must not run for an unknown runner child"); };
    const res = await worker.runWorkerJob({
      workDir: root, endpointId: ep, jobId: "job-n1", config: cfg, skipPreflight: true,
      aclProbe: forbiddenAcl, aclRepair: forbiddenAcl,
      runner: async (ctx: { onChildIdentity?: (id: typeof childIdentity) => void }) => {
        ctx.onChildIdentity?.(childIdentity);
        throw new Error("runner crashed after spawning an unverified child");
      },
    });
    expect(res.executed).toBe(true);
    expect(res.result.status).toBe("indeterminate");
    expect(res.result.errorCode).toBe("RUNNER_EXCEPTION");
    expect(res.result.dsh?.killConfirmed).toBe(false);
    expect(res.leaseHeld).toBe(true);
    expect(res.result.workspaceAclRepair).toBeUndefined();
    expect(aclCalls).toBe(0);
    const lease = JSON.parse(readFileSync(L.lease, "utf8"));
    expect(lease.state).toBe("active");
    expect(lease.token).toBe(1);
    expect(lease.childPid).toBe(childIdentity.pid);
    expect(lease.childStartTimeMs).toBe(childIdentity.creationTimeMs);
    expect(lease.childCommandLine).toBe(childIdentity.commandLine);
    lease.heartbeatAt = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(L.lease, JSON.stringify(lease), "utf8");
    // An unrelated/unknown still-live child identity must block takeover with REMOTE_SESSION_BUSY.
    const inspectorAlive = (pid: number) => pid === childIdentity.pid
      ? { pid: childIdentity.pid, creationTimeMs: childIdentity.creationTimeMs, commandLine: childIdentity.commandLine }
      : null;
    expect(() => worker.acquireEndpointLease(L, { workerId: "next-worker", jobId: "job-next-n1", processInspector: inspectorAlive }))
      .toThrow(/REMOTE_SESSION_BUSY/);
    expect(JSON.parse(readFileSync(L.lease, "utf8")).childPid).toBe(childIdentity.pid);
    // Only after positive absence proof can a fresh generation start.
    const next = worker.acquireEndpointLease(L, { workerId: "next-worker", jobId: "job-next-n1", processInspector: () => null });
    expect(next.token).toBe(2);
    worker.releaseEndpointLease(L, next);
  });

  it("B3: non-completed first turn never adopts its generated session id; next job starts/resumes correctly", async () => {
    const dir = tempDir("b3");
    const remoteRoot = join(dir, "remote");
    mkdirSync(remoteRoot, { recursive: true });
    const rig = makeRig("b3-svc");
    const cfg = makeWorkerConfig(remoteRoot, rig);
    const ep = "ep-b3";
    const sidNew = `session-${randomUUID()}`;
    const env1 = makeWorkerEnvelope("job-b3-1", ep, null);
    stageWorkerEnvelope(remoteRoot, ep, env1);
    let calls = 0;
    const res1 = await worker.runWorkerJob({
      workDir: remoteRoot, endpointId: ep, jobId: "job-b3-1", config: cfg, skipPreflight: true,
      runner: async () => {
        calls += 1;
        return bridgeRunResult({ exitCode: 1, cancelled: true, killConfirmed: true, sessionId: sidNew, sessionEventId: sidNew, finalKind: null, finalSessionId: null });
      },
    });
    expect(res1.result.status).toBe("cancelled");
    expect(res1.result.remoteSessionId).toBeNull();
    const L = worker.avatarLayout(remoteRoot, ep);
    expect(existsSync(L.session)).toBe(false);
    const env2 = makeWorkerEnvelope("job-b3-2", ep, null);
    writeFileSync(L.inboxFile("job-b3-2"), JSON.stringify(env2, null, 2) + "\n", "utf8");
    const sid2 = `session-${randomUUID()}`;
    let secondRequested: string | null = "unset";
    const res2 = await worker.runWorkerJob({
      workDir: remoteRoot, endpointId: ep, jobId: "job-b3-2", config: cfg, skipPreflight: true,
      runner: async (ctx: { requestedSessionId: string | null }) => {
        calls += 1;
        secondRequested = ctx.requestedSessionId;
        writeFakeSessionStorage(cfg, sid2);
        return bridgeRunResult({ finalKind: "completed", sessionId: sid2, sessionEventId: sid2, finalSessionId: sid2, exitCode: 0 });
      },
    });
    expect(calls).toBe(2);
    expect(secondRequested).toBeNull();
    expect(res2.result.status).toBe("completed");
    expect(res2.result.remoteSessionId).toBe(sid2);
    expect(JSON.parse(readFileSync(L.session, "utf8")).remoteSessionId).toBe(sid2);
    // Host-side defense in depth: a failed/cancelled receipt carrying a new session cannot poison endpoint.
    const job = await startRunning(rig, "host B3 defense");
    const badFinal = rig.service.recordWorkerFinal(job.jobId, {
      fencingToken: job.token, status: "cancelled", errorCode: "CANCELLED", errorDetail: "test cancel",
      remoteSessionId: `session-${randomUUID()}`,
    });
    expect(badFinal.ok).toBe(true);
    expect(rig.service.getEndpointById(rig.endpointId)!.remoteSessionId).toBeNull();
  });

  it("N9: completed DSH exit with leftover sandbox ACE is probed, auto-repaired once with exact allowlist SIDs, re-probed safe and recorded", async () => {
    const root = tempDir("n9-auto-repair");
    const ep = "ep-n9-repair";
    const cfg = { ...makeWorkerConfig(root), repairWorkspaceAclOnKill: true };
    const sid = `session-${randomUUID()}`;
    writeFakeSessionStorage(cfg, sid);
    const env = makeWorkerEnvelope("job-n9-repair", ep, null);
    const L = stageWorkerEnvelope(root, ep, env);
    let safe = false;
    let probeCalls = 0;
    const repairCalls: Array<{ labels: string[]; root: string; owner: string | undefined; config: Record<string, unknown> }> = [];
    const res = await worker.runWorkerJob({
      workDir: root, endpointId: ep, jobId: "job-n9-repair", config: cfg, skipPreflight: true,
      runner: async () => bridgeRunResult({
        exitCode: 0, finalKind: "completed", sessionId: sid, sessionEventId: sid, finalSessionId: sid, finalText: "N9_COMPLETED",
      }),
      aclProbe: (c: Record<string, unknown>, w: string) => {
        probeCalls += 1;
        return fakeAclProbeResult(c, w, safe ? [] : ["workspace"]);
      },
      aclRepair: (c: Record<string, unknown>, _w: string, roots: Array<{ label: string; root: string }>, extra: { commandRunner?: unknown }) => {
        expect(extra).toBeTruthy();
        repairCalls.push({
          labels: roots.map((r) => r.label), root: roots[0]?.root ?? "",
          owner: (c.allowedSids as string[]).find((sid) => !sid.startsWith("S-1-5-18") && !sid.startsWith("S-1-5-32-")), config: c,
        });
        safe = true;
        return {
          attempted: true, ok: true, commandsOk: true, repaired: true, allowedSidCount: 3,
          ownerSid: "S-1-5-21-1-2-3-1001", reason: "ACL_RESET_APPLIED", checkedAt: new Date().toISOString(),
          roots: [{ label: "workspace", root: String(cfg.workspaceDir), ok: true, commands: [
            { step: 1, ok: true, exitCode: 0 }, { step: 2, ok: true, exitCode: 0 }, { step: 3, ok: true, exitCode: 0 },
          ] }],
        };
      },
    });
    expect(res.result.status).toBe("completed");
    expect(res.result.remoteSessionId).toBe(sid);
    expect(probeCalls).toBe(2);
    expect(repairCalls).toHaveLength(1);
    expect(repairCalls[0]!.labels).toEqual(["workspace"]);
    expect(repairCalls[0]!.root.toLowerCase()).toBe(resolve(cfg.workspaceDir as string).toLowerCase());
    expect(repairCalls[0]!.config.allowedSids).toEqual(V2_CAPS.allowedSids);
    expect(res.result.workspaceAclRepair).toMatchObject({
      checked: true, verified: true, attempted: true, ok: true, repaired: true,
      safeBefore: false, safeAfter: true, allowedSidCount: 3, ownerSid: "S-1-5-21-1-2-3-1001", code: "OK", reason: "ACL_REPAIRED",
    });
    expect(Number.isFinite(Date.parse(res.result.workspaceAclRepair.checkedAt))).toBe(true);
    expect(res.result.workspaceAclRepair.rootsBefore.find((r: { label: string }) => r.label === "workspace")).toMatchObject({ safe: false });
    expect(res.result.workspaceAclRepair.rootsAfter.every((r: { safe: boolean }) => r.safe)).toBe(true);
    const outbox = JSON.parse(readFileSync(L.outboxFile("job-n9-repair"), "utf8"));
    expect(outbox.status).toBe("completed");
    expect(outbox.workspaceAclRepair).toMatchObject({ ok: true, repaired: true, safeAfter: true, verified: true });
  });

  it("N9: already-safe protected roots are not touched by any ACL repair command", async () => {
    const root = tempDir("n9-already-safe");
    const ep = "ep-n9-safe";
    const cfg = { ...makeWorkerConfig(root), repairWorkspaceAclOnKill: true };
    const sid = `session-${randomUUID()}`;
    writeFakeSessionStorage(cfg, sid);
    const env = makeWorkerEnvelope("job-n9-safe", ep, null);
    stageWorkerEnvelope(root, ep, env);
    let probeCalls = 0;
    let repairCalls = 0;
    const res = await worker.runWorkerJob({
      workDir: root, endpointId: ep, jobId: "job-n9-safe", config: cfg, skipPreflight: true,
      runner: async () => bridgeRunResult({
        exitCode: 0, finalKind: "completed", sessionId: sid, sessionEventId: sid, finalSessionId: sid,
      }),
      aclProbe: (c: Record<string, unknown>, w: string) => { probeCalls += 1; return fakeAclProbeResult(c, w, []); },
      aclRepair: () => { repairCalls += 1; throw new Error("N9: repair command path must not run when already safe"); },
    });
    expect(res.result.status).toBe("completed");
    expect(probeCalls).toBe(1);
    expect(repairCalls).toBe(0);
    expect(res.result.workspaceAclRepair).toMatchObject({
      checked: true, verified: true, attempted: false, ok: true, repaired: false,
      safeBefore: true, safeAfter: true, reason: "ACL_ALREADY_SAFE", code: "OK",
    });
  });

  it("N9: real ACL repair primitive stops on failing icacls step, reports failure, and rejects broad SIDs before spawning", () => {
    const root = tempDir("n9-icacls-fail");
    const cfg = makeWorkerConfig(root);
    const calls: Array<{ exe: string; args: string[] }> = [];
    const r = worker.repairProtectedRootAcl(cfg, root, [{ label: "workspace", root: cfg.workspaceDir }], {
      commandRunner: (exe: string, args: string[]) => {
        calls.push({ exe, args });
        return { status: calls.length === 2 ? 5 : 0 };
      },
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.exe).toBe("icacls.exe");
    expect(calls[0]!.args).toEqual([resolve(cfg.workspaceDir as string), "/reset", "/Q"]);
    expect(calls[1]!.args).toEqual([resolve(cfg.workspaceDir as string), "/setowner", "*S-1-5-21-1-2-3-1001"]);
    expect(r).toMatchObject({
      attempted: true, ok: false, commandsOk: false, repaired: false,
      reason: "icacls_step_2_exit_5", allowedSidCount: 3, ownerSid: "S-1-5-21-1-2-3-1001",
    });
    expect(r.roots[0]).toMatchObject({ label: "workspace", ok: false, reason: "icacls_step_2_exit_5" });
    expect(r.roots[0].commands).toEqual([
      { step: 1, exe: "icacls.exe", ok: true, exitCode: 0 },
      { step: 2, exe: "icacls.exe", ok: false, exitCode: 5 },
    ]);
    let broadCalls = 0;
    const broad = worker.repairProtectedRootAcl({ ...cfg, allowedSids: ["S-1-1-0"] }, root, [{ label: "workspace", root: cfg.workspaceDir }], {
      commandRunner: () => { broadCalls += 1; return { status: 0 }; },
    });
    expect(broadCalls).toBe(0);
    expect(broad).toMatchObject({ attempted: false, ok: false, reason: expect.stringContaining("BROAD_OR_INVALID_ALLOWED_SID") });
  });

  it("N9: failed repair leaves ACL unsafe -> job failed STATION_ACL_UNSAFE (no completion/session adoption), outbox honest, next preflight fail-closed", async () => {
    const root = tempDir("n9-repair-fail");
    const ep = "ep-n9-fail";
    const cfg = { ...makeWorkerConfig(root), repairWorkspaceAclOnKill: true };
    const sid = `session-${randomUUID()}`;
    writeFakeSessionStorage(cfg, sid);
    const env = makeWorkerEnvelope("job-n9-fail", ep, null);
    const L = stageWorkerEnvelope(root, ep, env);
    let probeCalls = 0;
    let repairCalls = 0;
    const res = await worker.runWorkerJob({
      workDir: root, endpointId: ep, jobId: "job-n9-fail", config: cfg, skipPreflight: true,
      runner: async () => bridgeRunResult({
        exitCode: 0, finalKind: "completed", sessionId: sid, sessionEventId: sid, finalSessionId: sid, finalText: "TURN_WAS_COMPLETED",
      }),
      aclProbe: (c: Record<string, unknown>, w: string) => { probeCalls += 1; return fakeAclProbeResult(c, w, ["workspace"]); },
      aclRepair: () => {
        repairCalls += 1;
        return {
          attempted: true, ok: false, commandsOk: false, repaired: false, allowedSidCount: 3,
          ownerSid: "S-1-5-21-1-2-3-1001", reason: "icacls_step_2_exit_5", checkedAt: new Date().toISOString(),
          roots: [{ label: "workspace", root: String(cfg.workspaceDir), ok: false, reason: "icacls_step_2_exit_5", commands: [
            { step: 1, ok: true, exitCode: 0 }, { step: 2, ok: false, exitCode: 5 },
          ] }],
        };
      },
    });
    expect(repairCalls).toBe(1);
    expect(probeCalls).toBe(2);
    expect(res.result.status).toBe("failed");
    expect(res.result.errorCode).toBe("STATION_ACL_UNSAFE");
    expect(res.result.reason).toBe("WORKSPACE_ACL_REPAIR_FAILED");
    expect(res.result.errorDetail).toContain("ACL remains unsafe");
    expect(res.result.workerTurnOutcomeBeforeAclFailure).toMatchObject({ status: "completed", errorCode: null, reason: "completed" });
    expect(res.result.workspaceAclRepair).toMatchObject({
      checked: true, verified: true, attempted: true, ok: false, repaired: false,
      safeBefore: false, safeAfter: false, reason: "icacls_step_2_exit_5", code: "STATION_ACL_UNSAFE",
    });
    expect(existsSync(L.session)).toBe(false);
    expect(existsSync(L.outboxFile("job-n9-fail"))).toBe(true);
    const outbox = JSON.parse(readFileSync(L.outboxFile("job-n9-fail"), "utf8"));
    expect(outbox.status).toBe("failed");
    expect(outbox.errorCode).toBe("STATION_ACL_UNSAFE");
    expect(outbox.workspaceAclRepair.ok).toBe(false);
    // Child exited confirmed, so the lease may be released; safety comes from the ACL fail-closed
    // gate. A following job must be rejected by its real preflight before claim/runner/outbox.
    expect(worker.readLease(L).state).toBe("released");
    const nextEnv = makeWorkerEnvelope("job-n9-next", ep, null);
    writeFileSync(L.inboxFile("job-n9-next"), JSON.stringify(nextEnv, null, 2) + "\n", "utf8");
    let nextRunnerCalls = 0;
    const next = await worker.runWorkerJob({
      workDir: root, endpointId: ep, jobId: "job-n9-next", config: cfg,
      preflightCheck: async () => ({ ok: false, code: "STATION_ACL_UNSAFE", message: "protected-root ACL still unsafe" }),
      runner: async () => { nextRunnerCalls += 1; throw new Error("N9: blocked job must never run"); },
    });
    expect(nextRunnerCalls).toBe(0);
    expect(next.rejected).toBe(true);
    expect(next.code).toBe("STATION_ACL_UNSAFE");
    expect(existsSync(L.claimFile("job-n9-next"))).toBe(false);
    expect(existsSync(L.outboxFile("job-n9-next"))).toBe(false);
  });

  it("N9: exitUnconfirmed/still-live child never triggers ACL probe/repair or lease release", async () => {
    const root = tempDir("n9-exit-unconfirmed");
    const ep = "ep-n9-live";
    const cfg = { ...makeWorkerConfig(root), repairWorkspaceAclOnKill: true };
    const sid = `session-${randomUUID()}`;
    writeFakeSessionStorage(cfg, sid);
    const env = makeWorkerEnvelope("job-n9-live", ep, null);
    const L = stageWorkerEnvelope(root, ep, env);
    const childIdentity = { pid: 424244, creationTimeMs: 1700000000555, commandLine: "node.exe avatar-worker-v2.mjs fake-live-n9" };
    let aclCalls = 0;
    const forbiddenAcl = () => { aclCalls += 1; throw new Error("N9: ACL probe/repair must not run while child exit is unconfirmed"); };
    const res = await worker.runWorkerJob({
      workDir: root, endpointId: ep, jobId: "job-n9-live", config: cfg, skipPreflight: true,
      aclProbe: forbiddenAcl, aclRepair: forbiddenAcl,
      runner: async (ctx: { onChildIdentity?: (id: typeof childIdentity) => void }) => {
        ctx.onChildIdentity?.(childIdentity);
        return bridgeRunResult({
          exitCode: 0, finalKind: "completed", sessionId: sid, sessionEventId: sid, finalSessionId: sid,
          exitUnconfirmed: true,
        });
      },
    });
    expect(res.result.status).toBe("indeterminate");
    expect(res.result.errorCode).toBe("DSH_EXIT_UNVERIFIED");
    expect(res.result.workspaceAclRepair).toBeUndefined();
    expect(res.leaseHeld).toBe(true);
    expect(aclCalls).toBe(0);
    const lease = JSON.parse(readFileSync(L.lease, "utf8"));
    expect(lease.state).toBe("active");
    expect(lease.token).toBe(1);
    expect(lease.childPid).toBe(childIdentity.pid);
    const inspectorAlive = (pid: number) => pid === childIdentity.pid
      ? { pid: childIdentity.pid, creationTimeMs: childIdentity.creationTimeMs, commandLine: childIdentity.commandLine }
      : null;
    expect(() => worker.acquireEndpointLease(L, { workerId: "next-worker", jobId: "job-next-n9-live", processInspector: inspectorAlive }))
      .toThrow(/REMOTE_SESSION_BUSY/);
  });
});

describe("Relay bridge lane full file-IPC integration (real timers/files, signed ACK, child resume)", () => {
  it("dispatch -> worker/real MCP bridge asks 3 -> needs_local -> lane ingest/ACK -> owner answer -> unique child completed with same session", async () => {
    const rr = makeBridgeRelayRig("relay-e2e");
    const { rig, remoteRoot, relay, cfg, transport } = rr;
    // 1) seed completed turn through real worker (synthetic runner) to persist/bind a remote session
    const seedDispatch = await rig.service.dispatch({ hostSessionId: rig.fx.caller.hostSessionId, callId: "call-relay-seed" }, { objective: "seed session via relay" });
    expect(seedDispatch.ok).toBe(true);
    if (!seedDispatch.ok) throw new Error(seedDispatch.message);
    expect((await rig.service.pumpDispatchOnce()).ok).toBe(true);
    const sid = `session-${randomUUID()}`;
    writeFakeSessionStorage(cfg, sid);
    const seedRun = await worker.runWorkerJob({
      workDir: remoteRoot, endpointId: rig.endpointId, jobId: seedDispatch.data.jobId, config: cfg,
      skipPreflight: true, runner: async () => bridgeRunResult({ finalKind: "completed", sessionId: sid, sessionEventId: sid, finalSessionId: sid, exitCode: 0, sessionStorage: null }),
    });
    expect(seedRun.result.status).toBe("completed");
    const seedPoll = await relay.pollJob({ job: rig.service.getJobForRuntime(seedDispatch.data.jobId)!, endpoint: rig.service.getEndpointById(rig.endpointId)! });
    expect(seedPoll.ok).toBe(true);
    expect(rig.service.getJobForRuntime(seedDispatch.data.jobId)!.status).toBe("completed");
    // 2) parent: fake DSH runner invokes the REAL thin MCP bridge child process 3 times
    const parentDispatch = await rig.service.dispatch({ hostSessionId: rig.fx.caller.hostSessionId, callId: "call-relay-parent" }, { objective: "parent needs three answers from local" });
    expect(parentDispatch.ok).toBe(true);
    if (!parentDispatch.ok) throw new Error(parentDispatch.message);
    expect((await rig.service.pumpDispatchOnce()).ok).toBe(true);
    const parentRun = await worker.runWorkerJob({
      workDir: remoteRoot, endpointId: rig.endpointId, jobId: parentDispatch.data.jobId, config: cfg, skipPreflight: true,
      runner: async (ctx: { requestedSessionId: string | null; prompt: string }) => {
        expect(ctx.requestedSessionId).toBe(sid);
        const frames = bridgeFrames(3, { kind: "clarify", question: "三个待确认问题", refs: ["relay-e2e"] });
        const r = spawnSync(process.execPath, [BRIDGE_SCRIPT, "--station", join(remoteRoot, "station")], { input: frames.map((f) => JSON.stringify(f)).join("\n") + "\n", encoding: "utf8", timeout: 20000 });
        expect(r.status).toBe(0);
        const deferred = r.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l) as Record<string, unknown>).filter((f) => f.id === 10 || f.id === 11 || f.id === 12)
          .map((f) => (f.result as { structuredContent: Record<string, unknown> }).structuredContent);
        expect(deferred).toHaveLength(3);
        return bridgeRunResult({ finalKind: "completed", sessionId: sid, sessionEventId: sid, finalSessionId: sid, exitCode: 0, finalText: "NEEDS_LOCAL three questions" });
      },
    });
    expect(parentRun.result.status).toBe("needs_local");
    expect(parentRun.result.expectedCount).toBe(3);
    expect(parentRun.result.deferredRequestIds).toHaveLength(3);
    expect(parentRun.result.bridgeManifestHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    const parentFinalPoll = await relay.pollJob({ job: rig.service.getJobForRuntime(parentDispatch.data.jobId)!, endpoint: rig.service.getEndpointById(rig.endpointId)! });
    expect(parentFinalPoll.ok).toBe(true);
    expect(["finalizing", "finalized"]).toContain(parentFinalPoll.action);
    // 3) bridge lane over FileAvatarTransport: list_dir + get + idempotent ingest + signed ACK put
    const lane = await relay.pollBridgeOnce();
    expect(lane.ok).toBe(true);
    expect(lane.ingested).toBe(3);
    expect(lane.acked).toBe(3);
    const parentJob = rig.service.getJobForRuntime(parentDispatch.data.jobId)!;
    expect(parentJob.status).toBe("needs_local");
    const reqRows = rig.storage.controlDb.prepare("SELECT * FROM sf_avatar_bridge_requests WHERE job_id=? ORDER BY request_remote_seq").all(parentDispatch.data.jobId) as Array<Record<string, unknown>>;
    expect(reqRows).toHaveLength(3);
    for (const row of reqRows) {
      const id = String(row.bridge_request_id);
      const remoteReq = JSON.parse(readFileSync(join(remoteRoot, "station", "avatars", rig.endpointId, "state", parentDispatch.data.jobId, "bridge", `${id}.req.json`), "utf8"));
      const remoteAck = JSON.parse(readFileSync(join(remoteRoot, "station", "avatars", rig.endpointId, "state", parentDispatch.data.jobId, "bridge", `${id}.ack.json`), "utf8"));
      expect(worker.verifyIngestAckFile(remoteAck, remoteReq, cfg).ok).toBe(true);
      expect(remoteAck).not.toHaveProperty("answer");
      expect(remoteAck).not.toHaveProperty("answerHash");
      expect(remoteAck).not.toHaveProperty("answerVersion");
      expect(row.ack_written_at).toBeTruthy();
    }
    expect(rig.service.getEndpointById(rig.endpointId)!.bridgeCursor).toBe(3);
    // ACK retry after simulated missing ackWrittenAt marker: same bytes written idempotently, no duplicate ingest
    rig.storage.controlDb.prepare("UPDATE sf_avatar_bridge_requests SET ack_written_at=NULL WHERE job_id=?").run(parentDispatch.data.jobId);
    const laneRetry = await relay.pollBridgeOnce();
    expect(laneRetry.ok).toBe(true);
    expect(laneRetry.ingested).toBe(0);
    expect(laneRetry.acked).toBe(3);
    // 4) owner answer -> unique child queued; deliver + run child on same remoteSessionId
    const first = reqRows[0]!;
    const answerText = "本地所有者确认：采用方案 ALPHA，按原目标收尾。";
    const ans = rig.service.respondBridgeAsOwner(OWNER, { bridgeRequestId: String(first.bridge_request_id), answer: answerText });
    if (!ans.ok) throw new Error(`${ans.code}: ${ans.message}`);
    expect(ans.ok).toBe(true);
    expect(ans.data.childJob.parentJobId).toBe(parentDispatch.data.jobId);
    expect(ans.data.childJob.remoteSessionId).toBe(sid);
    const childId = ans.data.childJobId;
    expect((await rig.service.pumpDispatchOnce()).ok).toBe(true);
    let childPrompt = "";
    const childRun = await worker.runWorkerJob({
      workDir: remoteRoot, endpointId: rig.endpointId, jobId: childId, config: cfg, skipPreflight: true,
      runner: async (ctx: { requestedSessionId: string | null; prompt: string }) => {
        expect(ctx.requestedSessionId).toBe(sid);
        childPrompt = ctx.prompt;
        return bridgeRunResult({ finalKind: "completed", sessionId: sid, sessionEventId: sid, finalSessionId: sid, exitCode: 0, finalText: "CHILD_DONE_WITH_LOCAL_ANSWER" });
      },
    });
    expect(childRun.result.status).toBe("completed");
    expect(childRun.result.remoteSessionId).toBe(sid);
    const childPoll = await relay.pollJob({ job: rig.service.getJobForRuntime(childId)!, endpoint: rig.service.getEndpointById(rig.endpointId)! });
    expect(childPoll.ok).toBe(true);
    expect(rig.service.getJobForRuntime(childId)!.status).toBe("completed");
    expect(childPrompt).toContain("ALPHA");
    expect(childPrompt).toContain(first.bridge_request_id);
    const childStatus = rig.service.status(rig.fx.caller, { jobId: childId });
    expect(childStatus.ok).toBe(true);
    if (childStatus.ok) {
      expect(childStatus.data.jobs[0]!.status).toBe("completed");
      expect(childStatus.data.inbox.length).toBeGreaterThanOrEqual(1);
    }
    void transport;
  });
});

describe("Phase1B independent-review fixes N2-N7", () => {
  it("N2: deadline CAS time is decisive even when all items are present; a post-deadline last item is expired and can never turn into needs_local", async () => {
    // (a) last item arrives after the deadline -> expired late receipt, lifecycle fails the job.
    const rig = makeRig("n2-lateitem", { bridgeFinalizingDeadlineMs: 160 });
    const sessionId = await seedCompletedSession(rig);
    const start = await startRunning(rig, "N2 late last item parent");
    const reqs = [1, 2].map((n) => makeBridgeRequest(rig, start.jobId, sessionId, n, "clarify", `N2 问题 ${n}`));
    const built = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: reqs.map((r) => ({ requestId: r.requestId, requestHash: r.requestHash, expiresAt: r.expiresAt })),
    });
    const fin = rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", remoteSessionId: sessionId,
      deferredRequestIds: built.manifest.items.map((i) => i.requestId), expectedCount: 2,
      manifestHash: built.manifestHash, bridgeManifest: built.manifest,
    });
    expect(fin.ok).toBe(true);
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("finalizing");
    const beforeDeadline = rig.service.ingestBridgeRequest(rig.endpointId, reqs[0]!, { requestId: reqs[0]!.requestId });
    expect(beforeDeadline.ok && beforeDeadline.data.request.status).toBe("pending");
    await sleepReal(230);
    const afterDeadline = rig.service.ingestBridgeRequest(rig.endpointId, reqs[1]!, { requestId: reqs[1]!.requestId });
    expect(afterDeadline.ok).toBe(true);
    if (afterDeadline.ok) {
      expect(afterDeadline.data.request.status).toBe("expired");
      expect(afterDeadline.data.request.orphanReason).toBe("BRIDGE_INGEST_DEADLINE");
    }
    const swept = rig.service.applyBridgeLifecycle();
    expect(swept.ok && swept.data.failed).toBe(1);
    const failed = rig.service.getJobForRuntime(start.jobId)!;
    expect(failed.status).toBe("failed");
    expect(failed.errorCode).toBe("BRIDGE_INGEST_DEADLINE");
    expect(rig.service.getBridgeRequestForRuntime(reqs[0]!.requestId)!.status).toBe("expired");
    expect(Number((rig.storage.controlDb.prepare(
      `SELECT count(*) AS n FROM sf_avatar_outbox o JOIN sf_events e ON e.event_id=o.ref_id
        WHERE o.topic='event_delivery' AND json_extract(e.payload,'$.jobId')=? AND json_extract(e.payload,'$.status')='needs_local'`,
    ).get(start.jobId) as { n: number }).n)).toBe(0);
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes").get() as { n: number }).n)).toBe(0);

    // (b) all items are present in the DB before the deadline but the job was never swept before
    // it elapsed: CAS time is now >= deadline, so the result must be failed, NOT needs_local.
    const rig2 = makeRig("n2-allpresent", { bridgeFinalizingDeadlineMs: 240 });
    const session2 = await seedCompletedSession(rig2);
    const start2 = await startRunning(rig2, "N2 all present parent");
    const req2 = makeBridgeRequest(rig2, start2.jobId, session2, 1, "clarify", "N2 all-present question");
    const built2 = buildAvatarBridgeManifest({
      endpointId: rig2.endpointId, jobId: start2.jobId, remoteSessionId: session2,
      requests: [{ requestId: req2.requestId, requestHash: req2.requestHash, expiresAt: req2.expiresAt }],
    });
    expect(rig2.service.recordWorkerFinal(start2.jobId, {
      fencingToken: start2.token, status: "needs_local", remoteSessionId: session2,
      deferredRequestIds: [req2.requestId], expectedCount: 1,
      manifestHash: built2.manifestHash, bridgeManifest: built2.manifest,
    }).ok).toBe(true);
    const ing2 = rig2.service.ingestBridgeRequest(rig2.endpointId, req2, { requestId: req2.requestId });
    expect(ing2.ok && ing2.data.request.status).toBe("pending");
    expect(rig2.service.getJobForRuntime(start2.jobId)!.status).toBe("finalizing");
    await sleepReal(310);
    const swept2 = rig2.service.applyBridgeLifecycle();
    expect(swept2.ok && swept2.data.failed).toBe(1);
    const failed2 = rig2.service.getJobForRuntime(start2.jobId)!;
    expect(failed2.status).toBe("failed");
    expect(failed2.errorCode).toBe("BRIDGE_INGEST_DEADLINE");
    expect(rig2.service.getBridgeRequestForRuntime(req2.requestId)!.status).toBe("expired");
    expect(Number((rig2.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes").get() as { n: number }).n)).toBe(0);
  });

  it("N2 same tick: a relay poll whose list crosses the deadline ingests the last item only as late/expired and fails the job", async () => {
    // Wall-clock-sensitive: 140ms was shorter than the setup between recordWorkerFinal and the
    // poll under full-suite load (the lifecycle would expire the job before list_dir ran).
    // Same semantics with a load-tolerant window: deadline 2000ms, delayed list 2600ms.
    const rr = makeBridgeRelayRig("n2-tick", { bridgeFinalizingDeadlineMs: 2000 }, { bridgeOpTimeoutMs: 5000 });
    const { rig, remoteRoot, relay } = rr;
    const sessionId = await seedCompletedSession(rig);
    const start = await startRunning(rig, "N2 tick crossing parent");
    const req = makeBridgeRequest(rig, start.jobId, sessionId, 1, "clarify", "N2 tick late question");
    const built = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: [{ requestId: req.requestId, requestHash: req.requestHash, expiresAt: req.expiresAt }],
    });
    expect(rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", remoteSessionId: sessionId,
      deferredRequestIds: [req.requestId], expectedCount: 1,
      manifestHash: built.manifestHash, bridgeManifest: built.manifest,
    }).ok).toBe(true);
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("finalizing");
    const dir = join(remoteRoot, "station", "avatars", rig.endpointId, "state", start.jobId, "bridge");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${req.requestId}.req.json`), JSON.stringify(req), "utf8");
    // list_dir resolves successfully after the wall-clock deadline (tick started before deadline).
    rr.transport.listResolveDelayMs = 2600;
    const started = Date.now();
    const lane = await relay.pollBridgeOnce();
    expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
    void lane;
    const job = rig.service.getJobForRuntime(start.jobId)!;
    expect(job.status).toBe("failed");
    expect(job.errorCode).toBe("BRIDGE_INGEST_DEADLINE");
    const late = rig.service.getBridgeRequestForRuntime(req.requestId)!;
    expect(late.status).toBe("expired");
    expect(late.orphanReason).toBe("BRIDGE_INGEST_DEADLINE");
    expect(Number((rig.storage.controlDb.prepare(
      `SELECT count(*) AS n FROM sf_avatar_outbox o JOIN sf_events e ON e.event_id=o.ref_id
        WHERE o.topic='event_delivery' AND json_extract(e.payload,'$.jobId')=? AND json_extract(e.payload,'$.status')='needs_local'`,
    ).get(start.jobId) as { n: number }).n)).toBe(0);
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes").get() as { n: number }).n)).toBe(0);
  });

  it("N3: cancelling a finalizing job with worker-exit confirmation converges cancelled (no child/needs_local, pending bridge expired, late answer/ingest never revive)", async () => {
    const rig = makeRig("n3-cancel", { bridgeFinalizingDeadlineMs: 60_000 });
    const sessionId = await seedCompletedSession(rig);
    const start = await startRunning(rig, "N3 cancel finalizing parent");
    const req = makeBridgeRequest(rig, start.jobId, sessionId, 1, "clarify", "N3 需要取消的问题", { refs: ["n3"] });
    const built = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: [{ requestId: req.requestId, requestHash: req.requestHash, expiresAt: req.expiresAt }],
    });
    expect(rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", remoteSessionId: sessionId,
      deferredRequestIds: [req.requestId], expectedCount: 1,
      manifestHash: built.manifestHash, bridgeManifest: built.manifest,
    }).ok).toBe(true);
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("finalizing");
    const ing = rig.service.ingestBridgeRequest(rig.endpointId, req, { requestId: req.requestId });
    expect(ing.ok && ing.data.request.status).toBe("pending");
    const jobsBefore = Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get() as { n: number }).n);
    const cancel = rig.service.cancelJob(rig.fx.caller, start.jobId);
    expect(cancel.ok).toBe(true);
    if (!cancel.ok) throw new Error(`${cancel.code}: ${cancel.message}`);
    expect(cancel.data.pendingCancellation).toBe(false);
    expect(cancel.data.cancelRequested).toBe(true);
    expect(cancel.data.job.status).toBe("cancelled");
    const jobAfter = rig.service.getJobForRuntime(start.jobId)!;
    expect(jobAfter.status).toBe("cancelled");
    expect(jobAfter.errorCode).toBe("CANCELLED");
    expect(jobAfter.cancelRequested).toBe(true);
    expect(jobAfter.finishedAt).toBeTruthy();
    const outbox = rig.storage.controlDb.prepare(
      "SELECT state, last_error FROM sf_avatar_outbox WHERE topic='job_dispatch' AND ref_id=?",
    ).get(start.jobId) as { state: string; last_error: string };
    expect(outbox.state).toBe("finalized");
    expect(outbox.last_error).toBe("CANCELLED");
    const reqAfter = rig.service.getBridgeRequestForRuntime(req.requestId)!;
    expect(reqAfter.status).toBe("expired");
    expect(reqAfter.orphanReason).toBe("JOB_CANCELLED");
    expect(reqAfter.answerVersion).toBe(0);
    // terminal cancelled inbox/event exists, but no needs_local event/inbox and no child/anchor.
    const events = rig.storage.controlDb.prepare(
      "SELECT type, payload FROM sf_events WHERE json_extract(payload,'$.jobId')=? ORDER BY seq ASC",
    ).all(start.jobId) as Array<{ type: string; payload: string }>;
    const types = events.map((e) => e.type);
    expect(types).toContain("avatar.job.cancel_requested");
    expect(types).toContain("avatar.job.cancelled");
    expect(types).not.toContain("avatar.job.needs_local");
    const cancelledEv = events.find((e) => e.type === "avatar.job.cancelled");
    const cancelledPayload = JSON.parse(cancelledEv!.payload) as Record<string, any>;
    expect(cancelledPayload.workerExitConfirmation).toMatchObject({
      workerExited: true, workerFinalReceived: true, noActiveLease: true, noActiveExecution: true,
      activeExecutionCount: 0,
    });
    expect("fencingToken" in cancelledPayload.workerExitConfirmation).toBe(true); // value is redacted by event storage
    expect(typeof cancelledPayload.workerExitConfirmation.finalEvidenceId).toBe("string");
    const needsLocalInbox = Number((rig.storage.controlDb.prepare(
      `SELECT count(*) AS n FROM sf_avatar_outbox o JOIN sf_events e ON e.event_id=o.ref_id
        WHERE o.topic='event_delivery' AND json_extract(e.payload,'$.jobId')=? AND json_extract(e.payload,'$.status')='needs_local'`,
    ).get(start.jobId) as { n: number }).n);
    const cancelledInbox = Number((rig.storage.controlDb.prepare(
      `SELECT count(*) AS n FROM sf_avatar_outbox o JOIN sf_events e ON e.event_id=o.ref_id
        WHERE o.topic='event_delivery' AND json_extract(e.payload,'$.jobId')=? AND json_extract(e.payload,'$.status')='cancelled'`,
    ).get(start.jobId) as { n: number }).n);
    expect(needsLocalInbox).toBe(0);
    expect(cancelledInbox).toBe(1);
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes").get() as { n: number }).n)).toBe(0);
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get() as { n: number }).n)).toBe(jobsBefore);
    const audits = rig.storage.controlDb.prepare(
      "SELECT reason FROM sf_audit WHERE action='avatar.job.cancel' AND target_id=? AND decision='allow' ORDER BY rowid DESC",
    ).all(start.jobId) as Array<{ reason: string }>;
    expect(audits[0]!.reason).toContain("cancelled_finalizing_worker_exit_confirmed");
    expect(audits[0]!.reason).toContain("noActiveLease=true");
    // late owner answer and a fresh ingest for the cancelled job are rejected/expired, never revive.
    const lateAnswer = rig.service.respondBridgeAsOwner(OWNER, { bridgeRequestId: req.requestId, answer: "too late to answer" });
    expect(lateAnswer.ok).toBe(false);
    if (!lateAnswer.ok) expect(lateAnswer.code).toBe("ANSWER_EXPIRED");
    const replay = rig.service.ingestBridgeRequest(rig.endpointId, req, { requestId: req.requestId });
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.data.request.status).toBe("expired");
      expect(replay.data.request.orphanReason).toBe("JOB_CANCELLED");
    }
    const lateReq = makeBridgeRequest(rig, start.jobId, sessionId, 2, "clarify", "N3 late fresh request");
    const lateIng = rig.service.ingestBridgeRequest(rig.endpointId, lateReq, { requestId: lateReq.requestId });
    expect(lateIng.ok).toBe(true);
    if (lateIng.ok) expect(lateIng.data.request.status).toBe("expired");
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("cancelled");
    expect(rig.service.getBridgeRequestForRuntime(req.requestId)!.status).toBe("expired");
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes").get() as { n: number }).n)).toBe(0);
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs").get() as { n: number }).n)).toBe(jobsBefore);
    void rig.service.applyBridgeLifecycle();
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("cancelled");
  });

  it("N3: finalizing cancel without worker-exit confirmation stays pendingCancellation and converges only after the active lease/execution clears", async () => {
    const rig = makeRig("n3-pending", { bridgeFinalizingDeadlineMs: 60_000 });
    const sessionId = await seedCompletedSession(rig);
    const start = await startRunning(rig, "N3 pending finalizing parent");
    const req = makeBridgeRequest(rig, start.jobId, sessionId, 1, "clarify", "N3 pending question");
    const built = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: [{ requestId: req.requestId, requestHash: req.requestHash, expiresAt: req.expiresAt }],
    });
    expect(rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", remoteSessionId: sessionId,
      deferredRequestIds: [req.requestId], expectedCount: 1,
      manifestHash: built.manifestHash, bridgeManifest: built.manifest,
    }).ok).toBe(true);
    expect(rig.service.ingestBridgeRequest(rig.endpointId, req, { requestId: req.requestId }).ok).toBe(true);
    // Another job claims the endpoint lease while the parent is finalizing (finalizing does not
    // hold the unique execution lock), so worker exit for the endpoint cannot be confirmed yet.
    const other = await rig.service.dispatch(
      { hostSessionId: rig.fx.caller.hostSessionId, callId: `n3-other-${randomUUID()}` },
      { objective: "N3 other active job" },
    );
    if (!other.ok) throw new Error(`${other.code}: ${other.message}`);
    expect(rig.service.markJobSent(other.data.jobId).ok).toBe(true);
    const ep0 = rig.service.getEndpointById(rig.endpointId)!;
    const otherToken = ep0.fencingToken + 1;
    expect(rig.service.claimJob(other.data.jobId, { fencingToken: otherToken, leaseOwner: "worker-n3-other" }).ok).toBe(true);
    const pendingCancel = rig.service.cancelJob(rig.fx.caller, start.jobId);
    expect(pendingCancel.ok).toBe(true);
    if (!pendingCancel.ok) throw new Error(`${pendingCancel.code}: ${pendingCancel.message}`);
    expect(pendingCancel.data.pendingCancellation).toBe(true);
    expect(pendingCancel.data.job.status).toBe("finalizing");
    let parent = rig.service.getJobForRuntime(start.jobId)!;
    expect(parent.status).toBe("finalizing");
    expect(parent.cancelRequested).toBe(true);
    const outMid = rig.storage.controlDb.prepare(
      "SELECT state FROM sf_avatar_outbox WHERE topic='job_dispatch' AND ref_id=?",
    ).get(start.jobId) as { state: string };
    expect(outMid.state).toBe("cancelling");
    expect(rig.service.getBridgeRequestForRuntime(req.requestId)!.status).toBe("pending");
    // Still unconfirmed: lifecycle sweep must not fake cancelled nor turn into needs_local.
    expect(rig.service.applyBridgeLifecycle().ok).toBe(true);
    parent = rig.service.getJobForRuntime(start.jobId)!;
    expect(parent.status).toBe("finalizing");
    expect(parent.cancelRequested).toBe(true);
    // The other job completes and clears the endpoint lease/execution; now cancellation confirms.
    expect(rig.service.recordWorkerFinal(other.data.jobId, {
      fencingToken: otherToken, status: "completed", resultPreview: "other job done", remoteSessionId: sessionId,
    }).ok).toBe(true);
    expect(rig.service.applyBridgeLifecycle().ok).toBe(true);
    parent = rig.service.getJobForRuntime(start.jobId)!;
    expect(parent.status).toBe("cancelled");
    expect(parent.errorCode).toBe("CANCELLED");
    expect(rig.service.getBridgeRequestForRuntime(req.requestId)!.status).toBe("expired");
    expect(rig.service.getBridgeRequestForRuntime(req.requestId)!.orphanReason).toBe("JOB_CANCELLED");
    const outFinal = rig.storage.controlDb.prepare(
      "SELECT state, last_error FROM sf_avatar_outbox WHERE topic='job_dispatch' AND ref_id=?",
    ).get(start.jobId) as { state: string; last_error: string };
    expect(outFinal.state).toBe("finalized");
    expect(outFinal.last_error).toBe("CANCELLED");
    expect(Number((rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_bridge_resumes").get() as { n: number }).n)).toBe(0);
    expect(rig.service.getJobForRuntime(other.data.jobId)!.status).toBe("completed");
  });

  it("N3 control: a normal finalizing job without cancel still converges needs_local and keeps its pending bridge request", async () => {
    const rig = makeRig("n3-control", { bridgeFinalizingDeadlineMs: 60_000 });
    const sessionId = await seedCompletedSession(rig);
    const start = await startRunning(rig, "N3 normal finalizing parent");
    const req = makeBridgeRequest(rig, start.jobId, sessionId, 1, "clarify", "N3 normal question");
    const built = buildAvatarBridgeManifest({
      endpointId: rig.endpointId, jobId: start.jobId, remoteSessionId: sessionId,
      requests: [{ requestId: req.requestId, requestHash: req.requestHash, expiresAt: req.expiresAt }],
    });
    expect(rig.service.recordWorkerFinal(start.jobId, {
      fencingToken: start.token, status: "needs_local", remoteSessionId: sessionId,
      deferredRequestIds: [req.requestId], expectedCount: 1,
      manifestHash: built.manifestHash, bridgeManifest: built.manifest,
    }).ok).toBe(true);
    expect(rig.service.getJobForRuntime(start.jobId)!.status).toBe("finalizing");
    expect(rig.service.ingestBridgeRequest(rig.endpointId, req, { requestId: req.requestId }).ok).toBe(true);
    const life = rig.service.applyBridgeLifecycle();
    expect(life.ok && life.data.needsLocal).toBe(1);
    const job = rig.service.getJobForRuntime(start.jobId)!;
    expect(job.status).toBe("needs_local");
    expect(job.cancelRequested).toBe(false);
    expect(rig.service.getBridgeRequestForRuntime(req.requestId)!.status).toBe("pending");
    expect(Number((rig.storage.controlDb.prepare(
      `SELECT count(*) AS n FROM sf_avatar_outbox o JOIN sf_events e ON e.event_id=o.ref_id
        WHERE o.topic='event_delivery' AND json_extract(e.payload,'$.jobId')=? AND json_extract(e.payload,'$.status')='needs_local'`,
    ).get(start.jobId) as { n: number }).n)).toBe(1);
  });

  it("N4/N7: worker runtime verifies pinned ACK trust/binding/signature and prunes only valid request+ACK pairs", async () => {
    const root = tempDir("n4-ack-runtime");
    const ep = "ep-n4-runtime";
    const cfg = makeWorkerConfig(root);
    const kp = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
    cfg.answerTrust = { keys: [{ keyId: "avk_runtime_n4", fingerprint: computePublicKeyFingerprint(kp.publicKey), publicKeyPem: kp.publicKey, status: "active" }] };
    const sessionId = `session-${randomUUID()}`;
    const req = makeBridgeRequest({ endpointId: ep } as Rig, "old-good-job", sessionId, 1, "clarify", "N4 runtime ack", { refs: ["n4"] });
    const ack = signAvatarIngestAck(buildAvatarIngestAck(req, new Date().toISOString()), "avk_runtime_n4", kp.privateKey);
    const goodDir = join(root, "station", "avatars", ep, "state", "old-good-job", "bridge");
    mkdirSync(goodDir, { recursive: true });
    writeFileSync(join(goodDir, `${req.requestId}.req.json`), JSON.stringify(req), "utf8");
    writeFileSync(join(goodDir, `${req.requestId}.ack.json`), JSON.stringify(ack), "utf8");
    const reqBad = makeBridgeRequest({ endpointId: ep } as Rig, "old-bad-job", sessionId, 1, "clarify", "N4 tampered ack", {});
    const ackBadBase = signAvatarIngestAck(buildAvatarIngestAck(reqBad, new Date().toISOString()), "avk_runtime_n4", kp.privateKey);
    const sigBuf = Buffer.from(ackBadBase.signature, "base64"); sigBuf[0] = (sigBuf[0] ?? 0) ^ 1;
    const ackBad = { ...ackBadBase, signature: sigBuf.toString("base64") };
    const badDir = join(root, "station", "avatars", ep, "state", "old-bad-job", "bridge");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, `${reqBad.requestId}.req.json`), JSON.stringify(reqBad), "utf8");
    writeFileSync(join(badDir, `${reqBad.requestId}.ack.json`), JSON.stringify(ackBad), "utf8");
    // Next real worker run: runtime maintenance sees the prior job ACKs before claiming this job.
    stageWorkerEnvelope(root, ep, makeWorkerEnvelope("job-n4-next", ep, null));
    const sidNext = `session-${randomUUID()}`;
    const res = await worker.runWorkerJob({
      workDir: root, endpointId: ep, jobId: "job-n4-next", config: cfg, skipPreflight: true,
      runner: async () => {
        writeFakeSessionStorage(cfg, sidNext);
        return bridgeRunResult({ finalKind: "completed", sessionId: sidNext, sessionEventId: sidNext, finalSessionId: sidNext, exitCode: 0 });
      },
    });
    expect(res.result.status).toBe("completed");
    const mnt = res.result.ackMaintenance as Record<string, any>;
    expect(mnt).toBeTruthy();
    expect(mnt.ok).toBe(false);
    expect(mnt.verifiedCount).toBe(1);
    expect(mnt.rejectedCount).toBe(1);
    expect(mnt.verified[0]).toMatchObject({ jobId: "old-good-job", requestId: req.requestId, signerKeyId: "avk_runtime_n4" });
    expect(mnt.rejected[0]).toMatchObject({ jobId: "old-bad-job", requestId: reqBad.requestId, code: "ANSWER_SIGNATURE_INVALID" });
    expect(existsSync(join(goodDir, `${req.requestId}.req.json`))).toBe(false);
    expect(existsSync(join(goodDir, `${req.requestId}.ack.json`))).toBe(false);
    expect(existsSync(join(badDir, `${reqBad.requestId}.req.json`))).toBe(true);
    expect(existsSync(join(badDir, `${reqBad.requestId}.ack.json`))).toBe(true);
  });

  it("N7: answer/ACK verification respects active/grace-until/revoked; trust store and preflight exclude unusable pins (no whole-set poisoning)", () => {
    const rig = makeRig("n7-trust");
    const k1 = rig.service.ensureAnswerKey();
    if (!k1.ok) throw new Error(`${k1.code}: ${k1.message}`);
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const km = new AvatarAnswerKeyManager(rig.storage.controlDb as never, rig.avatarRoot);
    const k2 = km.generateNewKey(now, true, new Date(nowMs + 60_000).toISOString()); // k1 -> grace (future)
    let store = rig.service.getAnswerTrustStore().keys;
    expect(store.map((k) => k.keyId).sort()).toEqual([k1.data.keyId, k2.keyId].sort());
    km.revokeKey(k1.data.keyId, now);
    store = rig.service.getAnswerTrustStore().keys;
    expect(store.map((k) => k.keyId)).toEqual([k2.keyId]); // revoked key not provisioned/pinned
    expect(worker.validateAnswerTrustConfig({ answerTrust: { keys: store } }, nowMs).ok).toBe(true);

    const mkPair = () => generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
    const activeKp = mkPair(); const revokedKp = mkPair(); const expiredKp = mkPair(); const graceKp = mkPair();
    const pin = (keyId: string, kp: typeof activeKp, status: string, graceUntil: string | null = null) => ({
      keyId, fingerprint: computePublicKeyFingerprint(kp.publicKey), publicKeyPem: kp.publicKey, status, graceUntil,
    });
    const activePin = pin("avk_active", activeKp, "active");
    const revokedPin = pin("avk_revoked", revokedKp, "revoked");
    const expiredPin = pin("avk_expired", expiredKp, "grace", new Date(nowMs - 1000).toISOString());
    const gracePin = pin("avk_grace", graceKp, "grace", new Date(nowMs + 60_000).toISOString());
    const mixed = worker.validateAnswerTrustConfig({ answerTrust: { keys: [activePin, revokedPin, expiredPin, gracePin] } }, nowMs);
    expect(mixed.ok).toBe(true);
    expect(mixed.keys.map((k: { keyId: string }) => k.keyId).sort()).toEqual(["avk_active", "avk_grace"]);
    expect(mixed.ignoredKeyCount).toBe(2);
    expect(worker.validateAnswerTrustConfig({ answerTrust: { keys: [revokedPin] } }, nowMs).ok).toBe(false);
    expect(worker.validateAnswerTrustConfig({ answerTrust: { keys: [expiredPin] } }, nowMs).ok).toBe(false);
    expect(worker.validateAnswerTrustConfig({ answerTrust: { keys: [activePin, revokedPin] } }, nowMs).ok).toBe(true);
    // ACK signed by a pinned key: valid only while active/unexpired grace; revoked/expired-grace/unknown/wrong pin fail.
    const ackReq = makeBridgeRequest({ endpointId: "ep-n7" } as Rig, "job-n7", `session-${randomUUID()}`, 1, "clarify", "N7 ack question");
    const ack = signAvatarIngestAck(buildAvatarIngestAck(ackReq, now), "avk_active", activeKp.privateKey);
    expect(worker.verifyIngestAckFile(ack, ackReq, { answerTrust: { keys: [activePin] } }, nowMs).ok).toBe(true);
    const revokedRes = worker.verifyIngestAckFile(ack, ackReq, { answerTrust: { keys: [{ ...activePin, status: "revoked" }] } }, nowMs);
    expect(revokedRes.ok).toBe(false);
    if (!revokedRes.ok) expect(revokedRes.code).toBe("UNTRUSTED_KEY");
    const expiredRes = worker.verifyIngestAckFile(ack, ackReq, { answerTrust: { keys: [{ ...activePin, status: "grace", graceUntil: new Date(nowMs - 1000).toISOString() }] } }, nowMs);
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) expect(expiredRes.code).toBe("UNTRUSTED_KEY");
    expect(worker.verifyIngestAckFile(ack, ackReq, { answerTrust: { keys: [{ ...activePin, status: "grace", graceUntil: new Date(nowMs + 60_000).toISOString() }] } }, nowMs).ok).toBe(true);
    const gracePinWithExpiry = { ...activePin, status: "grace", graceUntil: new Date(nowMs - 1000).toISOString() };
    expect(worker.verifyIngestAckFile(ack, ackReq, { answerTrust: { keys: [gracePinWithExpiry] } }, nowMs - 5000).ok).toBe(true);
    expect(worker.verifyIngestAckFile(ack, ackReq, { answerTrust: { keys: [gracePinWithExpiry] } }, nowMs + 2000).ok).toBe(false);
    expect(worker.verifyIngestAckFile(ack, ackReq, { answerTrust: { keys: [activePin, revokedPin] } }, nowMs).ok).toBe(true);
    expect(validateAvatarIngestAck(ack, ackReq, [activePin], nowMs).signature).toBe(ack.signature);
    expect(() => validateAvatarIngestAck(ack, ackReq, [{ ...activePin, status: "revoked" }], nowMs)).toThrow(/revoked/);
    expect(() => validateAvatarIngestAck(ack, ackReq, [gracePinWithExpiry], nowMs)).toThrow(/grace window expired/);
    const wrongFpRes = worker.verifyIngestAckFile(ack, ackReq, { answerTrust: { keys: [{ ...activePin, fingerprint: `sha256:${"f".repeat(64)}` }] } }, nowMs);
    expect(wrongFpRes.ok).toBe(false);
    if (!wrongFpRes.ok) expect(wrongFpRes.code).toBe("UNTRUSTED_KEY");
  });
});

describe("profile-only R2 validation, owner overview and fair bridge lane", () => {
  it("worker validateProfileR2 pins profile-only patch shape, exact command/env allowlist, installed mcp-client/bridge/canary hashes and answer trust", async () => {
    const root = tempDir("r2");
    const dshHome = join(root, "home");
    const profileDir = join(dshHome, "profiles", "avatar1b");
    const pkgDir = join(root, "apps", "cli", "node_modules", "@deepseek-ai", "dsh-mcp-client");
    for (const d of [profileDir, join(pkgDir, "lib"), join(root, "station", "bin"), join(root, "workspace"), join(root, "agents"), join(root, "apps", "cli", "lib")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh-mcp-client", version: "0.3.0-rc.4" }));
    writeFileSync(join(pkgDir, "lib", "index.js"), "export default {}\n");
    writeFileSync(join(root, "apps", "cli", "lib", "bin.js"), "// fake dsh entry\n");
    writeFileSync(join(profileDir, "package.json"), JSON.stringify({ name: "dsh-profile-avatar1b", private: true, dependencies: {}, dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"] } } }));
    const L = worker.avatarLayout(root, "ep-r2");
    mkdirSync(join(root, "station", "bin"), { recursive: true });
    writeFileSync(L.bridgeScript, "// bridge asset\n");
    writeFileSync(L.canaryAdapter, "// canary asset\n");
    const patch = buildAvatarProfileR2Patch({
      nodeExe: process.execPath, bridgeScript: L.bridgeScript, stationDir: L.station,
      credentialsPath: "C:\\Users\\chuanzhang\\.dsh\\.credentials.yaml",
    });
    writeFileSync(join(profileDir, "cordis.patch.yml"), patch);
    const { publicKey } = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
    const fp = computePublicKeyFingerprint(publicKey);
    const cfg: Record<string, unknown> = {
      ...worker.defaultConfig(root),
      dshEntry: join(root, "apps", "cli", "lib", "bin.js"), dshHome, profile: "avatar1b", nodeExe: process.execPath,
      bridgeAssetSha256: sha256Tag(readFileSync(L.bridgeScript)),
      canaryAdapterSha256: sha256Tag(readFileSync(L.canaryAdapter)),
      mcpClientEntrySha256: sha256Tag(readFileSync(join(pkgDir, "lib", "index.js"))),
      answerTrust: { keys: [{ keyId: "avk_test", fingerprint: fp, publicKeyPem: publicKey, status: "active" }] },
    };
    const ok = worker.validateProfileR2({ workDir: root, endpointId: "ep-r2", config: cfg, layout: L });
    expect(ok.ok).toBe(true);
    if (!ok.ok) throw new Error(ok.errors.join("; "));
    expect(ok.details.mcpClientVersion).toBe("0.3.0-rc.4");
    expect(ok.details.answerTrustKeys).toEqual([{ keyId: "avk_test", fingerprint: fp, status: "active" }]);
    // N7: an old revoked pin alongside the active pin must not poison preflight; only-revoked does.
    const revokedPair = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
    const revokedPin = { keyId: "avk_old_revoked", fingerprint: computePublicKeyFingerprint(revokedPair.publicKey), publicKeyPem: revokedPair.publicKey, status: "revoked" };
    const cfgKeys = (cfg.answerTrust as { keys: Array<Record<string, unknown>> }).keys;
    const withRevoked = worker.validateProfileR2({ workDir: root, endpointId: "ep-r2", config: { ...cfg, answerTrust: { keys: [...cfgKeys, revokedPin] } }, layout: L });
    expect(withRevoked.ok).toBe(true);
    if (!withRevoked.ok) throw new Error(withRevoked.errors.join("; "));
    expect(withRevoked.details.answerTrustKeys).toEqual([{ keyId: "avk_test", fingerprint: fp, status: "active" }]);
    const onlyRevoked = worker.validateProfileR2({ workDir: root, endpointId: "ep-r2", config: { ...cfg, answerTrust: { keys: [revokedPin] } }, layout: L });
    expect(onlyRevoked.ok).toBe(false);
    // non-empty env is outside the allowlist
    writeFileSync(join(profileDir, "cordis.patch.yml"), patch.replace("        env: {}", "        env:\n          DEEPSEEK_API_KEY: injected"));
    expect(worker.validateProfileR2({ workDir: root, endpointId: "ep-r2", config: cfg, layout: L }).ok).toBe(false);
    writeFileSync(join(profileDir, "cordis.patch.yml"), patch);
    // bad command / wrong asset hash / bad trust all fail closed
    writeFileSync(join(profileDir, "cordis.patch.yml"), patch.replace(process.execPath.replaceAll("\\", "\\\\"), "C:\\definitely-missing\\node.exe").replace(process.execPath, "C:\\definitely-missing\\node.exe"));
    const badCmd = worker.validateProfileR2({ workDir: root, endpointId: "ep-r2", config: cfg, layout: L });
    expect(badCmd.ok).toBe(false);
    expect(badCmd.errors.join(" ")).toMatch(/command must be the pinned absolute nodeExe/);
    writeFileSync(join(profileDir, "cordis.patch.yml"), patch);
    expect(worker.validateProfileR2({ workDir: root, endpointId: "ep-r2", config: { ...cfg, bridgeAssetSha256: `sha256:${"0".repeat(64)}` }, layout: L }).ok).toBe(false);
    expect(worker.validateProfileR2({ workDir: root, endpointId: "ep-r2", config: { ...cfg, answerTrust: { keys: [] } }, layout: L }).ok).toBe(false);
    expect(worker.validateProfileR2({ workDir: root, endpointId: "ep-r2", config: { ...cfg, answerTrust: { keys: [{ ...(cfg.answerTrust as { keys: Array<Record<string, unknown>> }).keys[0], fingerprint: `sha256:${"f".repeat(64)}` }] } }, layout: L }).ok).toBe(false);
    // Startup gate must fail closed on a bad/missing canary even when DSH version/ACL were skipped.
    const pf = await worker.runPreflight({
      workDir: root, endpointId: "ep-r2", config: cfg, skipAcl: true, skipDshVersion: true,
      canaryHook: async () => ({ ok: false, code: "STARTUP_GATE_MISSING_TOOL", message: "ask_local missing in real canary" }),
    });
    expect(pf.ok).toBe(false);
    expect(pf.code).toBe("PREFLIGHT_CANARY_FAILED");
    expect(pf.canaryCode).toBe("STARTUP_GATE_MISSING_TOOL");
  });

  it("owner overview exposes idle/waiting_local/paused/retired states without private material and existing lifecycle methods work", async () => {
    const rig = makeRig("overview");
    let ov = rig.service.getOwnerOverview();
    expect(ov.enabled).toBe(true);
    expect(ov.endpoints).toHaveLength(1);
    expect(ov.endpoints[0]!.displayState).toBe("idle");
    expect(JSON.stringify(ov)).not.toMatch(/PRIVATE KEY/);
    expect(() => rig.service.pauseEndpoint(OWNER, rig.endpointId)).not.toThrow();
    expect(rig.service.pauseEndpoint(OWNER, rig.endpointId).ok).toBe(true);
    expect(rig.service.getOwnerOverview().endpoints[0]!.displayState).toBe("paused");
    const resumed = rig.service.enableEndpoint(OWNER, rig.endpointId, { protocolVersion: 2, capabilities: { ...V2_CAPS } });
    expect(resumed.ok).toBe(true);
    expect(rig.service.getOwnerOverview().endpoints[0]!.displayState).toBe("idle");
    expect(rig.service.retireEndpoint(OWNER, rig.endpointId).ok).toBe(true);
    expect(rig.service.getOwnerOverview().endpoints[0]!.displayState).toBe("retired");
  });

  it("weighted bridge lane: slow endpoint times out into persisted backoff without starving a fast endpoint; fast request+ACK complete in same real-time tick", async () => {
    const rr = makeBridgeRelayRig("fair");
    const { rig, remoteRoot, relay, transport } = rr;
    const engine = rig.engine;
    mkdirSync(join(rig.dir, "workspace2"), { recursive: true });
    const project2 = engine.createProject({ key: "p1b-fair-2", name: "Fair second project", type: "code", rootPath: join(rig.dir, "workspace2") }, "owner");
    if (!project2.ok) throw new Error(project2.message);
    const bot2 = engine.createBot({ name: "Fair BOT 2", scopeKind: "org" }, "owner");
    if (!bot2.ok) throw new Error(bot2.message);
    const host2 = "host-p1b-fair-2";
    const sess2 = engine.upsertSession({ host: "dsh", sessionId: host2, botId: bot2.data.botId, projectId: project2.data.projectId, title: "Fair session 2" });
    if (!sess2.ok) throw new Error(sess2.message);
    const mem2 = engine.assignProjectRole({ projectKey: project2.data.key, botId: bot2.data.botId, role: "worker", sessionTitle: sess2.data.title ?? "Fair session 2", sessionUid: sess2.data.sessionUid, assignedBy: "owner" });
    if (!mem2.ok) throw new Error(mem2.message);
    grantAvatar(rig, bot2.data.botId, project2.data.projectId);
    const bound2 = rig.service.bindEndpoint(OWNER, { membershipId: mem2.data.membershipId, nodeId: rig.fx.nodeId, protocolVersion: 2, enabled: true, capabilities: { ...V2_CAPS } });
    if (!bound2.ok) throw new Error(`${bound2.code}: ${bound2.message}`);
    const ep2 = bound2.data.endpoint.endpointId;
    const caller2 = { hostSessionId: host2, callId: "fair-dispatch-2" };
    const d2 = await rig.service.dispatch(caller2, { objective: "fair endpoint 2" });
    if (!d2.ok) throw new Error(d2.message);
    expect(rig.service.markJobSent(d2.data.jobId).ok).toBe(true);
    expect(rig.service.claimJob(d2.data.jobId, { fencingToken: 1, leaseOwner: "fair-worker-2" }).ok).toBe(true);
    const sid2 = `session-${randomUUID()}`;
    const r2 = makeBridgeRequest({ endpointId: ep2 } as Rig, d2.data.jobId, sid2, 1, "clarify", "fast endpoint question");
    // endpoint 1 (slow) has an active job with a request file too
    const { jobId: job1, token: tok1 } = await startRunning(rig, "fair slow endpoint 1");
    const sid1 = `session-${randomUUID()}`;
    const r1 = makeBridgeRequest(rig, job1, sid1, 1, "clarify", "slow endpoint question");
    for (const [epId, jobId, req] of [[ep2, d2.data.jobId, r2], [rig.endpointId, job1, r1]] as const) {
      const dir = join(remoteRoot, "station", "avatars", epId, "state", jobId, "bridge");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${req.requestId}.req.json`), JSON.stringify(req), "utf8");
    }
    transport.listDelayMs = 1500;
    transport.slowListPathPart = rig.endpointId; // slow only the primary endpoint
    const started = Date.now();
    const lane1 = await relay.pollBridgeOnce();
    const elapsed = Date.now() - started;
    expect(lane1.endpointsPolled).toBe(2);
    expect(lane1.ingested).toBe(1);
    expect(lane1.acked).toBe(1);
    expect(lane1.errors).toBeGreaterThanOrEqual(1);
    expect(elapsed).toBeLessThan(1200);
    expect(rig.service.getBridgeRequestForRuntime(r2.requestId)?.status).toBe("pending");
    expect(rig.service.getBridgeRequestForRuntime(r1.requestId)).toBeNull();
    const slowState = rig.service.getBridgeLaneStateForRuntime(rig.endpointId)!;
    expect(slowState.consecutiveFailures).toBeGreaterThanOrEqual(1);
    expect(slowState.nextEligibleAt).toBeTruthy();
    expect(Date.parse(slowState.nextEligibleAt!)).toBeGreaterThan(Date.now() - 2000);
    // immediately next tick skips backed-off slow endpoint while fast stays eligible
    const lane2 = await relay.pollBridgeOnce();
    expect(lane2.skippedBackoff).toBeGreaterThanOrEqual(1);
    expect(rig.service.getBridgeRequestForRuntime(r1.requestId)).toBeNull();
    // after real backoff passes, slow endpoint gets polled again (not starved)
    transport.listDelayMs = 0;
    await sleepReal(320);
    const lane3 = await relay.pollBridgeOnce();
    expect(lane3.endpointsPolled).toBeGreaterThanOrEqual(2);
    expect(rig.service.getBridgeRequestForRuntime(r1.requestId)?.status).toBe("pending");
    void tok1;
  });
});
