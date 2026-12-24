/**
 * Remote Avatar Phase1A runtime tests: Worker v2 file protocol/fencing/preflight/cancel/timeout/
 * recovery + Relay/Transport/Host wiring + capability matrix. Uses real temporary files and a
 * real child process for kill-tree paths; no real model or production database is touched.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as worker from "../src/host/station/avatar-worker-v2.mjs";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { AvatarService } from "../src/app/avatar-service.ts";
import { AvatarRelay, type AvatarRelayNode } from "../src/app/avatar-relay.ts";
import { AvatarRuntimeRunner } from "../src/app/avatar-runtime-runner.ts";
import { isValidAvatarRuntimeCapabilities } from "../src/domain/avatar.ts";
import type {
  AvatarStationTransport, AvatarTransportCall, AvatarTransportGetInput, AvatarTransportGetResult,
  AvatarTransportPutInput, AvatarTransportPutResult, AvatarTransportResult,
} from "../src/app/avatar-transport.ts";
import { applyForTest } from "../src/host/index.ts";

const OWNER = { actorId: "owner", humanApprovalVerified: true } as const;
const V2_CAPS = {
  workerVersion: "2.1.0",
  protocolVersion: 2,
  capabilities: ["avatarJobs", "persistentSession", "sessionResume", "aclProbe", "preflightGate", "mcpBridge", "deferredOnly", "bridgeProfileR2", "answerSignatureVerify"],
  aclSafe: true,
  allowedSids: ["S-1-5-18", "S-1-5-32-544", "S-1-5-21-1-2-3-1001"],
  mcpClientAvailable: true,
  bridgeTool: true,
  bridgeHook: "deferred-only",
  deferredOnly: true,
  inlineBrokerEnabled: false,
};
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-avatar-rt-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }));
  return dir;
}

function sha256Hex(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeConfig(root: string, overrides: Record<string, unknown> = {}) {
  // These protocol tests use synthetic runners/temp directories without a real station ACL probe;
  // N9 post-exit ACL verification has its own real-worker tests in avatar-phase1b.test.ts.
  const cfg = { ...worker.defaultConfig(root), repairWorkspaceAclOnKill: false, ...overrides };
  for (const dir of [cfg.dshHome, cfg.agentsHome, cfg.workspaceDir, join(root, "station", "bin")]) mkdirSync(dir, { recursive: true });
  return cfg;
}

function makeEnvelope(jobId: string, endpointId: string, opts: { requestedSessionId?: string | null; timeoutMs?: number } = {}) {
  const contextBundle = {
    schemaVersion: 1, jobId, endpointId,
    identity: { botId: "bot-test", membershipId: "mem-test", projectId: "proj-test", streamId: null, role: "worker", localSessionUid: "sess-local", botDisplayName: "TestBot" },
    roleBrief: "test", remoteInstructions: { userFacing: false, workspace: "<station-workspace>", askLocalTool: null, missingInfoRule: "none", securityBoundary: "none" },
    task: { objective: "test objective", acceptance: [], constraints: [], deadlineMs: opts.timeoutMs ?? 5000 },
    projectContext: null, memoryRefs: [], libraryRefs: [], inputFiles: [],
    allowedLocalReads: { kinds: [], roots: [], scopes: [], maxResponseBytes: 0 }, createdAt: new Date().toISOString(),
  };
  const contextBundleSha256 = worker.sha256Tag(worker.canonicalJson(contextBundle));
  const manifestSha256 = worker.sha256Tag(worker.canonicalJson({
    v: "avatar-input-manifest-v1", jobId, endpointId, files: [],
  }));
  const inputManifest = { v: "avatar-input-manifest-v1", jobId, endpointId, createdAt: new Date().toISOString(), files: [], manifestSha256 };
  const base = {
    protocolVersion: 2, kind: "avatar_run", jobId, endpointId, membershipId: "mem-test", projectId: "proj-test", botId: "bot-test",
    taskOrdinal: 1, objective: "Write evidence file and reply.", contextBundle, contextBundleSha256, inputManifest,
    timeoutMs: opts.timeoutMs ?? 5000, createdAt: new Date().toISOString(), idempotencyKey: `idem-${jobId}`,
    requestedSessionId: opts.requestedSessionId ?? null, artifactPaths: [],
    limits: { maxArtifacts: 64, maxArtifactBytes: 8 * 1024 * 1024, maxTotalArtifactBytes: 32 * 1024 * 1024 },
  };
  return { ...base, envelopeSha256: worker.sha256Tag(worker.canonicalJson(base)) };
}

function stageEnvelope(workDir: string, endpointId: string, envelope: Record<string, unknown>) {
  const L = worker.avatarLayout(workDir, endpointId);
  for (const d of [L.inbox, L.outbox, L.state, L.bridge, L.logs]) mkdirSync(d, { recursive: true });
  writeFileSync(L.inboxFile(String(envelope.jobId)), JSON.stringify(envelope, null, 2) + "\n", "utf8");
  return L;
}

function fakeRunner(sessionId: string, files: Record<string, string> = {}) {
  const calls: Array<{ jobId: string; requestedSessionId: string | null; prompt: string }> = [];
  const runner = async (ctx: { jobId: string; requestedSessionId: string | null; prompt: string; cfg: { workspaceDir: string; dshHome: string } }) => {
    calls.push({ jobId: ctx.jobId, requestedSessionId: ctx.requestedSessionId, prompt: ctx.prompt });
    for (const [rel, text] of Object.entries(files)) {
      const dest = join(ctx.cfg.workspaceDir, ...rel.split("/"));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, text, "utf8");
    }
    const sid = ctx.requestedSessionId ?? sessionId;
    if (!ctx.requestedSessionId) {
      const sessionDir = join(ctx.cfg.dshHome, "sessions", "fake-workspace", sid);
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, "session.v4.jsonl"), JSON.stringify({ type: "session", sessionId: sid }) + "\n", "utf8");
    }
    return {
      exitCode: 0, signal: null, cancelled: false, timedOut: false, killConfirmed: false,
      sessionId: sid, sessionEventId: sid, finalKind: "completed", finalSessionId: sid,
      finalText: `DONE ${ctx.jobId}`, errorMessages: [],
      toolCalls: [{ tool: "write", callId: "call-1" }], stdoutText: "", stderrText: "",
      stdoutBytes: 100, stderrBytes: 0, eventCount: 4, parseErrors: 0, durationMs: 12,
    };
  };
  return { runner, calls };
}

describe("Worker v2 protocol", () => {
  it("validates envelope hash/manifest, claims once, persists session, collects artifacts and writes immutable outbox", async () => {
    const root = tempDir("worker-ok");
    const ep = "ep_worker_ok";
    const cfg = makeConfig(root);
    const env = makeEnvelope("job_1", ep);
    const L = stageEnvelope(root, ep, env);
    const { runner, calls } = fakeRunner("session-11111111-1111-4111-8111-111111111111", { "evidence/result.txt": "OK-1" });
    const res = await worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_1", config: cfg, skipPreflight: true, runner });
    expect(res.executed).toBe(true);
    expect(res.result.status).toBe("completed");
    expect(res.result.artifactCount).toBe(1);
    expect(res.result.artifacts[0]).toMatchObject({ relPath: "evidence/result.txt", sizeBytes: 4 });
    expect(res.result.artifacts[0].sha256).toBe(worker.sha256Tag("OK-1"));
    expect(res.result.remoteSessionId).toBe("session-11111111-1111-4111-8111-111111111111");
    expect(res.result.finalText).toBe("DONE job_1");
    expect(res.result.exitCode).toBe(0);
    expect(res.result.fencingToken).toBe(1);
    expect(calls[0]?.requestedSessionId).toBeNull();
    expect(existsSync(L.claimFile("job_1"))).toBe(true);
    const session = JSON.parse(readFileSync(L.session, "utf8"));
    expect(session.remoteSessionId).toBe("session-11111111-1111-4111-8111-111111111111");
    expect(session.profile).toBe(cfg.profile);
    expect(session.cwd).toBe(resolve(cfg.workspaceDir));

    // Replay same job: no runner call, same outbox bytes.
    const replay = await worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_1", config: cfg, skipPreflight: true, runner });
    expect(replay.executed).toBe(false);
    expect(replay.alreadyFinal).toBe(true);
    expect(calls).toHaveLength(1);
    expect(replay.outboxSha256).toBe(res.outboxSha256);

    // Second job without requestedSessionId still resumes persisted session (never silently new).
    const env2 = makeEnvelope("job_2", ep);
    writeFileSync(L.inboxFile("job_2"), JSON.stringify(env2, null, 2) + "\n");
    const { runner: runner2, calls: calls2 } = fakeRunner("session-22222222-2222-4222-8222-222222222222", { "turn2.txt": "OK-2" });
    const res2 = await worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_2", config: cfg, skipPreflight: true, runner: runner2 });
    expect(res2.result.status).toBe("completed");
    expect(calls2[0]?.requestedSessionId).toBe("session-11111111-1111-4111-8111-111111111111");
    expect(res2.result.remoteSessionId).toBe("session-11111111-1111-4111-8111-111111111111");
    expect(res2.result.fencingToken).toBe(2);
    expect(res2.result.artifacts.map((a: { relPath: string }) => a.relPath)).toEqual(["evidence/result.txt", "turn2.txt"]);
  });

  it("rejects tampered envelope before claim and leaves no outbox", async () => {
    const root = tempDir("worker-bad-env");
    const ep = "ep_bad_env";
    const cfg = makeConfig(root);
    const env = makeEnvelope("job_bad", ep);
    (env as { objective: string }).objective = "tampered objective";
    const L = stageEnvelope(root, ep, env);
    const { runner, calls } = fakeRunner("session-33333333-3333-4333-8333-333333333333");
    const res = await worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_bad", config: cfg, skipPreflight: true, runner });
    expect(res.executed).toBe(false);
    expect(res.rejected).toBe(true);
    expect(res.code).toBe("ENVELOPE_HASH_MISMATCH");
    expect(calls).toHaveLength(0);
    expect(existsSync(L.outboxFile("job_bad"))).toBe(false);
    expect(existsSync(L.claimFile("job_bad"))).toBe(false);
    expect(existsSync(L.rejectedFile("job_bad"))).toBe(true);
  });

  it("preflight/ACL failure is fail-closed (STATION_ACL_UNSAFE) and never claims", async () => {
    const root = tempDir("worker-preflight");
    const ep = "ep_preflight";
    const cfg = makeConfig(root);
    const env = makeEnvelope("job_pf", ep);
    const L = stageEnvelope(root, ep, env);
    const broad = worker.runAclProbe({ ...cfg, allowedSids: ["S-1-1-0"] }, root);
    expect(broad.ok).toBe(false);
    expect(broad.code).toBe("STATION_ACL_UNSAFE");
    const missing = worker.runAclProbe({ ...cfg, allowedSids: ["S-1-5-18"], aclProbePath: join(root, "missing.ps1") }, root);
    expect(missing.code).toBe("STATION_ACL_UNSAFE");
    const { runner, calls } = fakeRunner("session-44444444-4444-4444-8444-444444444444");
    const res = await worker.runWorkerJob({
      workDir: root, endpointId: ep, jobId: "job_pf", config: cfg, runner,
      preflightCheck: async () => ({ ok: false, code: "STATION_ACL_UNSAFE", message: "loose acl" }),
    });
    expect(res.rejected).toBe(true);
    expect(res.code).toBe("STATION_ACL_UNSAFE");
    expect(calls).toHaveLength(0);
    expect(existsSync(L.claimFile("job_pf"))).toBe(false);
    expect(existsSync(L.outboxFile("job_pf"))).toBe(false);
  });

  it("lease fencing never preempts a live owner on TTL expiry, but takes over after identity-proven death; old tokens fail", async () => {
    const root = tempDir("worker-fence");
    const ep = "ep_fence";
    const cfg = makeConfig(root);
    const L = worker.avatarLayout(root, ep);
    mkdirSync(L.endpoint, { recursive: true });
    const liveLease = {
      protocolVersion: 2, token: 5, fencingToken: 5, ownerWorkerId: "old-worker", pid: 4242,
      processStartTime: new Date().toISOString(), processStartTimeMs: Date.now(), leaseId: "lease-old",
      state: "active", jobId: "job_x", heartbeatAt: new Date(Date.now() - 60_000).toISOString(), ttlMs: 1, acquiredAt: new Date().toISOString(),
      childPid: null, childStartTimeMs: null, childCommandLine: null,
    };
    writeFileSync(L.lease, JSON.stringify(liveLease), "utf8");
    const liveInspector = (pid: number) => pid === 4242 ? {
      pid: 4242, creationTimeMs: liveLease.processStartTimeMs, commandLine: "node.exe avatar-worker-v2.mjs serve --work-dir x",
    } : null;
    expect(() => worker.acquireEndpointLease(L, { workerId: "new-worker", jobId: "job_y", ttlMs: 1, processInspector: liveInspector })).toThrow(/REMOTE_SESSION_BUSY/);
    const deadInspector = () => null;
    const next = worker.acquireEndpointLease(L, { workerId: "new-worker", jobId: "job_y", ttlMs: 1, processInspector: deadInspector });
    expect(next.token).toBe(6);
    expect(() => worker.assertFence(L, { token: 5, jobId: "job_y", ownerWorkerId: "old-worker" })).toThrow(/STALE_FENCING/);
    expect(worker.assertFence(L, { token: 6, jobId: "job_y", ownerWorkerId: "new-worker" }).leaseId).toBe(next.leaseId);
    worker.releaseEndpointLease(L, next);
    expect(() => worker.assertFence(L, { token: 6, jobId: "job_y" })).toThrow(/STALE_FENCING/);
  });

  it("outbox is immutable: same content replays idempotently, different content is rejected", () => {
    const root = tempDir("worker-immutable");
    const file = join(root, "outbox.json");
    const a = worker.atomicWriteExclusiveJson(file, { jobId: "j1", status: "completed" });
    const b = worker.atomicWriteExclusiveJson(file, { jobId: "j1", status: "completed" });
    expect(a.wrote).toBe(true);
    expect(b.idempotent).toBe(true);
    expect(() => worker.atomicWriteExclusiveJson(file, { jobId: "j1", status: "failed" })).toThrow(/IMMUTABLE_FILE_CONFLICT/);
    expect(JSON.parse(readFileSync(file, "utf8")).status).toBe("completed");
  });

  it("cancel before claim yields cancelled + worker confirmation without launching DSH", async () => {
    const root = tempDir("worker-cancel-pre");
    const ep = "ep_cancel_pre";
    const cfg = makeConfig(root);
    const env = makeEnvelope("job_cpre", ep);
    const L = stageEnvelope(root, ep, env);
    worker.writeCancelMarker(L, "job_cpre");
    const { runner, calls } = fakeRunner("session-55555555-5555-4555-8555-555555555555");
    const res = await worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_cpre", config: cfg, skipPreflight: true, runner });
    expect(res.result.status).toBe("cancelled");
    expect(res.result.cancelRequested).toBe(true);
    expect(calls).toHaveLength(0);
    expect(existsSync(L.claimFile("job_cpre"))).toBe(true);
  });

  it("rejects resume when requested/persisted session is missing (never silently creates a new session)", async () => {
    const root = tempDir("worker-no-session");
    const ep = "ep_no_session";
    const cfg = makeConfig(root);
    const env = makeEnvelope("job_ns", ep, { requestedSessionId: "session-99999999-9999-4999-8999-999999999999" });
    const L = stageEnvelope(root, ep, env);
    const { runner, calls } = fakeRunner("session-other");
    const res = await worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_ns", config: cfg, skipPreflight: true, runner });
    expect(res.result.status).toBe("failed");
    expect(res.result.errorCode).toBe("REMOTE_SESSION_UNAVAILABLE");
    expect(calls).toHaveLength(0);
    expect(existsSync(L.session)).toBe(false);
  });

  it("artifact collection skips symlink/reparse entries and enforces explicit unsafe paths", async () => {
    const root = tempDir("worker-artifacts");
    const ep = "ep_artifacts";
    const cfg = makeConfig(root);
    mkdirSync(join(cfg.workspaceDir, "nested"), { recursive: true });
    writeFileSync(join(cfg.workspaceDir, "ok.txt"), "ok");
    let linked = false;
    try {
      worker.atomicWriteFile(join(root, "outside.txt"), "outside");
      // Node's junction/symlink creation may require privileges on some Windows hosts; skip only that assertion.
      await import("node:fs").then((fs) => fs.symlinkSync(join(root, "outside.txt"), join(cfg.workspaceDir, "link.txt"), "file"));
      linked = true;
    } catch { linked = false; }
    const env = makeEnvelope("job_art", ep);
    (env as { artifactPaths?: string[] }).artifactPaths = ["ok.txt", "../outside.txt", "missing.txt"];
    const base = { ...env } as Record<string, unknown>;
    delete base.envelopeSha256;
    (env as { envelopeSha256: string }).envelopeSha256 = worker.sha256Tag(worker.canonicalJson(base));
    stageEnvelope(root, ep, env);
    const { runner } = fakeRunner("session-66666666-6666-4666-8666-666666666666");
    const res = await worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_art", config: cfg, skipPreflight: true, runner });
    // explicit missing/unsafe path makes the job fail honestly, with skipped reasons recorded
    expect(res.result.status).toBe("failed");
    expect(res.result.errorCode).toBe("ARTIFACT_MISSING");
    expect(res.result.artifacts.map((a: { relPath: string }) => a.relPath)).toContain("ok.txt");
    expect(res.result.skippedArtifacts.some((s: { reason: string }) => s.reason === "TRAVERSAL")).toBe(true);
    expect(res.result.skippedArtifacts.some((s: { reason: string }) => s.reason === "MISSING")).toBe(true);
    if (linked) {
      // A full-collection job must never follow the unsafe link.
      const env2 = makeEnvelope("job_art2", ep);
      const L = worker.avatarLayout(root, ep);
      writeFileSync(L.inboxFile("job_art2"), JSON.stringify(env2, null, 2) + "\n");
      const r2 = await worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_art2", config: cfg, skipPreflight: true, runner });
      expect(r2.result.status).toBe("completed");
      expect(r2.result.artifacts.map((a: { relPath: string }) => a.relPath)).not.toContain("link.txt");
      expect(r2.result.skippedArtifacts.some((s: { relPath: string; reason: string }) => s.relPath === "link.txt" && s.reason === "REPARSE_POINT")).toBe(true);
    }
  });

  it("claimed job with missing outbox recovers as indeterminate and is never rerun", async () => {
    const root = tempDir("worker-recover");
    const ep = "ep_recover";
    const cfg = makeConfig(root);
    const env = makeEnvelope("job_rec", ep);
    const L = stageEnvelope(root, ep, env);
    const { runner, calls } = fakeRunner("session-77777777-7777-4777-8777-777777777777");
    const first = await worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_rec", config: cfg, skipPreflight: true, runner });
    expect(first.result.status).toBe("completed");
    rmSync(L.outboxFile("job_rec"));
    const rec = await worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_rec", config: cfg, skipPreflight: true, runner });
    expect(rec.executed).toBe(false);
    expect(rec.result.status).toBe("indeterminate");
    expect(rec.result.errorCode).toBe("ALREADY_CLAIMED_NO_RESULT");
    expect(calls).toHaveLength(1);
    // recoverEndpoint also emits indeterminate for a claimed job with no outbox, without a runner.
    rmSync(L.outboxFile("job_rec"));
    const rec2 = worker.recoverEndpoint({ workDir: root, endpointId: ep, config: cfg, processInspector: () => null });
    expect(rec2.ok).toBe(true);
    expect(existsSync(L.outboxFile("job_rec"))).toBe(true);
    expect(JSON.parse(readFileSync(L.outboxFile("job_rec"), "utf8")).status).toBe("indeterminate");
  });

  it("real child process: cancel is sent only after PID/start-time/command-line validation and terminates the tree", async () => {
    if (process.platform !== "win32") return;
    const root = tempDir("worker-live-cancel");
    const ep = "ep_live_cancel";
    const hangScript = join(root, "fake-dsh-hang.mjs");
    writeFileSync(hangScript, [
      "console.log(JSON.stringify({type:'session',sessionId:'session-88888888-8888-4888-8888-888888888888'}));",
      "console.log(JSON.stringify({type:'tool_call',callId:'c1',tool:'write',input:{}}));",
      "process.stdin.resume(); setInterval(()=>{},1000);",
    ].join("\n"), "utf8");
    // Leave enough wall-clock room for the real WMI identity queries under the slower Electron
    // Node full-suite run; the hang script would otherwise hit the task timeout before cancel is
    // observed on a heavily loaded host.
    const cfg = makeConfig(root, { dshEntry: hangScript, timeoutMs: 120_000 });
    const env = makeEnvelope("job_live_cancel", ep, { timeoutMs: 120_000 });
    const L = stageEnvelope(root, ep, env);
    const pending = worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_live_cancel", config: cfg, skipPreflight: true });
    let child = null;
    for (let i = 0; i < 100 && !child; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      try { child = JSON.parse(readFileSync(L.childFile("job_live_cancel"), "utf8")); } catch { child = null; }
    }
    expect(child).toBeTruthy();
    expect(existsSync(L.claimFile("job_live_cancel"))).toBe(true);
    worker.writeCancelMarker(L, "job_live_cancel");
    const res = await pending;
    // Deterministic contract: this test cancels a verified own child well before the 120s task
    // timeout. It must never be reported as a timeout or an unverified kill.
    expect(res.result.status).toBe("cancelled");
    expect(res.result.errorCode).toBe("CANCELLED");
    expect(res.result.workerConfirmation?.confirmed).toBe(true);
    expect(res.result.dsh.killConfirmed).toBe(true);
    expect(worker.isPidAlive(child.pid)).toBe(false);
  }, 180_000);

  it("real child process: wall-clock timeout kills the verified tree and returns indeterminate", async () => {
    if (process.platform !== "win32") return;
    const root = tempDir("worker-live-timeout");
    const ep = "ep_live_timeout";
    const hangScript = join(root, "fake-dsh-hang.mjs");
    writeFileSync(hangScript, [
      "console.log(JSON.stringify({type:'session',sessionId:'session-88888888-8888-4888-8888-888888888888'}));",
      "process.stdin.resume(); setInterval(()=>{},1000);",
    ].join("\n"), "utf8");
    const cfg = makeConfig(root, { dshEntry: hangScript, timeoutMs: 5000 });
    const env = makeEnvelope("job_live_timeout", ep, { timeoutMs: 5000 });
    const L = stageEnvelope(root, ep, env);
    const res = await worker.runWorkerJob({ workDir: root, endpointId: ep, jobId: "job_live_timeout", config: cfg, skipPreflight: true });
    expect(res.result.status).toBe("indeterminate");
    expect(res.result.errorCode).toBe("DSH_TIMEOUT");
    let child = null;
    try { child = JSON.parse(readFileSync(L.childFile("job_live_timeout"), "utf8")); } catch { child = null; }
    if (child?.pid) expect(worker.isPidAlive(child.pid)).toBe(false);
  }, 150_000);
});

/** Fake AvatarStationTransport backed by real temporary files; probe result is configurable. */
class LocalAvatarTransport implements AvatarStationTransport {
  public probeOverride: Record<string, unknown> | null = null;
  public probeFailure: { code: string; message: string; retryable?: boolean } | null = null;
  public failNextPut = false;
  public puts: string[] = [];
  private readonly targets = new Map<string, string>();
  registerTarget(target: { nodeId: string; workDir: string }) { this.targets.set(target.nodeId, target.workDir); }
  private rootFor(target: { nodeId: string; workDir: string }): string {
    const dir = this.targets.get(target.nodeId) ?? target.workDir;
    return resolve(dir);
  }
  private full(target: { nodeId: string; workDir: string }, rel: string): string {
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
        data: this.probeOverride ?? {
          ok: true, code: "OK", protocolVersion: 2, workerVersion: "2.1.0",
          capabilities: V2_CAPS.capabilities,
          mcpClientAvailable: true, bridgeTool: true, bridgeHook: "deferred-only",
          inlineBrokerEnabled: false, inlineBrokerUnsupported: true, deferredOnly: true,
          sessionResume: "session-id", approvalPolicy: "never", permissionMode: "workspace-write",
          checks: { acl: true, canary: true }, acl: { ok: true, safe: true, allowedSids: V2_CAPS.allowedSids, roots: [{ label: "workDir", safe: true }] },
          bridgeAssetSha256: `sha256:${sha256Hex("fake-bridge-asset")}`,
          workerAssetSha256: sha256Hex("fake-asset"), checkedAt: new Date().toISOString(), dshVersion: "0.3.0-rc.4",
        },
      };
    }
    const rel = typeof call.payload?.relPath === "string" ? call.payload.relPath : "";
    const full = this.full(call.target, rel);
    if (call.op === "ping") return { ok: true, op: "ping", data: { pong: true } };
    if (call.op === "mkdir") { mkdirSync(full, { recursive: true }); return { ok: true, op: "mkdir", data: { created: true } }; }
    if (call.op === "read_file") {
      if (!existsSync(full)) return { ok: false, code: "REMOTE_FILE_NOT_FOUND", message: "not found", retryable: false };
      const buf = readFileSync(full); return { ok: true, op: "read_file", data: { contentBase64: buf.toString("base64"), bytes: buf.length, sha256: sha256Hex(buf) } };
    }
    if (call.op === "write_file") {
      mkdirSync(dirname(full), { recursive: true });
      const buf = Buffer.from(String(call.payload?.contentBase64 ?? ""), "base64");
      if (!(call.payload?.replace === true) && existsSync(full)) return { ok: false, code: "REMOTE_FILE_CONFLICT", message: "exists", retryable: false };
      writeFileSync(full, buf); return { ok: true, op: "write_file", data: { bytes: buf.length, sha256: sha256Hex(buf) } };
    }
    if (call.op === "remove_file") { if (existsSync(full)) rmSync(full); return { ok: true, op: "remove_file", data: { removed: true } }; }
    void root;
    return { ok: false, code: "UNSUPPORTED", message: "unsupported", retryable: false };
  }
  async putFile(input: AvatarTransportPutInput): Promise<AvatarTransportPutResult> {
    this.puts.push(input.relPath);
    if (this.failNextPut) { this.failNextPut = false; return { ok: false, code: "TRANSPORT_UNAVAILABLE", message: "injected put failure", retryable: true }; }
    const full = this.full(input.target, input.relPath);
    mkdirSync(dirname(full), { recursive: true });
    if (existsSync(full)) {
      const old = readFileSync(full);
      if (input.idempotentExisting !== false && old.equals(input.content)) return { ok: true, bytes: old.length, sha256: `sha256:${sha256Hex(old)}`, idempotent: true };
      return { ok: false, code: "REMOTE_FILE_CONFLICT", message: "existing file differs", retryable: false };
    }
    writeFileSync(full, input.content);
    return { ok: true, bytes: input.content.length, sha256: `sha256:${sha256Hex(input.content)}`, idempotent: false };
  }
  async getFile(input: AvatarTransportGetInput): Promise<AvatarTransportGetResult> {
    const full = this.full(input.target, input.relPath);
    if (!existsSync(full)) return { ok: false, code: "REMOTE_FILE_NOT_FOUND", message: "not found", retryable: false };
    const content = readFileSync(full);
    if (input.maxBytes !== undefined && content.length > input.maxBytes) return { ok: false, code: "REMOTE_FILE_TOO_LARGE", message: "too large", retryable: false };
    return { ok: true, bytes: content.length, sha256: `sha256:${sha256Hex(content)}`, content };
  }
}

interface Rig {
  dir: string;
  dataDir: string;
  remoteRoot: string;
  endpointId: string;
  caller: { hostSessionId: string; callId: string };
  service: AvatarService;
  storage: SqliteStorage;
  transport: LocalAvatarTransport;
  relay: AvatarRelay;
  cfg: ReturnType<typeof makeConfig>;
}

function makeRig(): Rig {
  const dir = tempDir("relay");
  const dataDir = join(dir, "local-data");
  const remoteRoot = join(dir, "remote-root");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(remoteRoot, { recursive: true });
  const cfg = makeConfig(remoteRoot);
  const storage = SqliteStorage.open({ dataDir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const projectRoot = join(dir, "project-root");
  mkdirSync(projectRoot, { recursive: true });
  const project = engine.createProject({ key: "av-rt", name: "Avatar Runtime 测试项目", type: "code", rootPath: projectRoot }, "owner");
  if (!project.ok) throw new Error(project.message);
  const bot = engine.createBot({ name: "Avatar Runtime BOT", scopeKind: "org" }, "owner");
  if (!bot.ok) throw new Error(bot.message);
  const hostSessionId = "host-avatar-runtime";
  const session = engine.upsertSession({ host: "dsh", sessionId: hostSessionId, botId: bot.data.botId, projectId: project.data.projectId, title: "Avatar Runtime Session" });
  if (!session.ok) throw new Error(session.message);
  const membership = engine.assignProjectRole({ projectKey: project.data.key, botId: bot.data.botId, role: "worker", sessionTitle: session.data.title ?? "Avatar Runtime Session", sessionUid: session.data.sessionUid, assignedBy: "owner" });
  if (!membership.ok) throw new Error(membership.message);
  storage.createPolicy({ subjectKind: "bot", subjectId: bot.data.botId, capability: "avatar.use", scopeKind: "project", scopeId: project.data.projectId, effect: "allow", grantedBy: "owner", reason: "runtime test" });
  const node = engine.createRuntimeNode({ name: "Avatar Runtime 驻点", host: "127.0.0.1", sshUser: "owner" }, "owner");
  if (!node.ok) throw new Error(node.message);
  const service = new AvatarService({ storage, config: { enabled: true, avatarRoot: join(dataDir, "avatar") } });
  const bound = service.bindEndpoint(OWNER, { membershipId: membership.data.membershipId, nodeId: node.data.nodeId, protocolVersion: 2, enabled: true, capabilities: V2_CAPS });
  if (!bound.ok) throw new Error(`${bound.code}: ${bound.message}`);
  const transport = new LocalAvatarTransport();
  const relayNode: AvatarRelayNode = { nodeId: node.data.nodeId, host: "127.0.0.1", sshUser: "owner", port: 22, workDir: remoteRoot };
  transport.registerTarget(relayNode);
  const relay = new AvatarRelay({
    service, transport, avatarRoot: join(dataDir, "avatar"),
    resolveNode: (nodeId) => nodeId === node.data.nodeId ? relayNode : null,
    resultGraceMs: 500,
  });
  service.setRelay(relay);
  return { dir, dataDir, remoteRoot, endpointId: bound.data.endpoint.endpointId, caller: { hostSessionId, callId: "call-1" }, service, storage, transport, relay, cfg };
}

describe("Relay + Host wiring + capability matrix", () => {
  it("capability matrix accepts only worker v2 + persistentSession + ACL safe + exact non-broad SID allowlist", () => {
    expect(isValidAvatarRuntimeCapabilities(V2_CAPS)).toBe(true);
    expect(isValidAvatarRuntimeCapabilities({ ...V2_CAPS, workerVersion: "1.9.9" })).toBe(false);
    expect(isValidAvatarRuntimeCapabilities({ ...V2_CAPS, protocolVersion: 1 })).toBe(false);
    expect(isValidAvatarRuntimeCapabilities({ ...V2_CAPS, capabilities: ["avatarJobs"] })).toBe(false);
    expect(isValidAvatarRuntimeCapabilities({ ...V2_CAPS, aclSafe: false })).toBe(false);
    expect(isValidAvatarRuntimeCapabilities({ ...V2_CAPS, allowedSids: ["S-1-5-11"] })).toBe(false);
    expect(isValidAvatarRuntimeCapabilities({ ...V2_CAPS, allowedSids: ["Users"] })).toBe(false);
  });

  it("end-to-end file IPC: dispatch -> real worker -> claim -> outbox/artifact staging -> inbox report/accept", async () => {
    const rig = makeRig();
    const dispatched = await rig.service.dispatch(rig.caller, { objective: "Write evidence and remember token T-42." });
    expect(dispatched.ok).toBe(true);
    if (!dispatched.ok) throw new Error(dispatched.message);
    const jobId = dispatched.data.jobId;
    const pumped = await rig.service.pumpDispatchOnce(1);
    expect(pumped.ok).toBe(true);
    if (pumped.ok) expect(pumped.data.sent).toBe(1);
    const active = rig.service.listActiveJobsForRuntime();
    expect(active.ok).toBe(true);
    if (!active.ok) throw new Error(active.message);
    expect(active.data.items).toHaveLength(1);
    expect(active.data.items[0]!.job.status).toBe("dispatched");

    const { runner } = fakeRunner("session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", { "evidence.txt": "EVIDENCE-T-42\n" });
    const ran = await worker.runWorkerJob({
      workDir: rig.remoteRoot, endpointId: rig.endpointId, jobId, config: rig.cfg, skipPreflight: true, runner,
    });
    expect(ran.result.status).toBe("completed");

    const runnerTick = new AvatarRuntimeRunner({ service: rig.service, relay: rig.relay, intervalMs: 1000 });
    const tick = await runnerTick.tickOnce();
    expect(tick.errors).toBe(0);
    expect(tick.finalized).toBe(1);
    const status = rig.service.status(rig.caller, { jobId });
    expect(status.ok).toBe(true);
    if (!status.ok) throw new Error(status.message);
    expect(status.data.jobs[0]!.status).toBe("completed");
    expect(status.data.jobs[0]!.remoteSessionId).toBe("session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(rig.service.getEndpointById(rig.endpointId)?.remoteSessionId).toBe("session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    expect(status.data.artifacts).toHaveLength(1);
    expect(status.data.artifacts![0]).toMatchObject({ relPath: "evidence.txt", bytes: 14, state: "staged" });
    expect(status.data.pendingInboxCount).toBe(1);
    const staged = join(rig.dataDir, "avatar", "artifacts", rig.endpointId, jobId, "evidence.txt");
    expect(readFileSync(staged, "utf8")).toBe("EVIDENCE-T-42\n");
    expect(status.data.jobs[0]!.resultPreview).toBe(`DONE ${jobId}`);
    // report -> consumed, accept -> handled
    const reported = rig.service.reportInbox(rig.caller, { jobId, summary: "已向用户汇报证据文件结果" });
    expect(reported.ok).toBe(true);
    expect(reported.ok && reported.data.state).toBe("consumed");
    const accepted = rig.service.acceptInbox(rig.caller, { jobId, note: "验收通过" });
    expect(accepted.ok).toBe(true);
    expect(accepted.ok && accepted.data.state).toBe("handled");
  });

  it("ACL-unsafe probe prevents delivery (job failed, no v2 execution), and retryable transport failure keeps same outbox queued", async () => {
    const rig = makeRig();
    const d1 = await rig.service.dispatch(rig.caller, { objective: "ACL gate test" });
    if (!d1.ok) throw new Error(d1.message);
    rig.transport.probeFailure = { code: "STATION_ACL_UNSAFE", message: "loose directory", retryable: false };
    const p1 = await rig.service.pumpDispatchOnce(1);
    expect(p1.ok).toBe(true);
    if (p1.ok) expect(p1.data.failed).toBe(1);
    const s1 = rig.service.status(rig.caller, { jobId: d1.data.jobId });
    expect(s1.ok && s1.data.jobs[0]!.status).toBe("failed");
    expect(s1.ok && s1.data.jobs[0]!.errorCode).toBe("STATION_ACL_UNSAFE");
    expect(existsSync(join(rig.remoteRoot, "station", "avatars", rig.endpointId, "inbox", `${d1.data.jobId}.json`))).toBe(false);

    rig.transport.probeFailure = null;
    rig.transport.failNextPut = true;
    const d2 = await rig.service.dispatch({ ...rig.caller, callId: "call-2" }, { objective: "Retryable transport test" });
    if (!d2.ok) throw new Error(d2.message);
    const p2 = await rig.service.pumpDispatchOnce(1);
    expect(p2.ok && p2.data.failed).toBe(1);
    const row = rig.storage.controlDb.prepare("SELECT status FROM sf_avatar_jobs WHERE job_id=?").get(d2.data.jobId);
    expect(row?.status).toBe("queued");
    const outbox = rig.storage.controlDb.prepare("SELECT state, attempt, last_error FROM sf_avatar_outbox WHERE topic='job_dispatch' AND ref_id=?").get(d2.data.jobId);
    expect(outbox?.state).toBe("queued");
    expect(Number(outbox?.attempt)).toBeGreaterThanOrEqual(1);
    const p3 = await rig.service.pumpDispatchOnce(1);
    expect(p3.ok && p3.data.sent).toBe(1);
  });

  it("tampered remote artifact fails integrity check without staging; stale fencing token cannot finalize", async () => {
    const rig = makeRig();
    const d = await rig.service.dispatch(rig.caller, { objective: "Tamper artifact test" });
    if (!d.ok) throw new Error(d.message);
    await rig.service.pumpDispatchOnce(1);
    const { runner } = fakeRunner("session-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", { "doc.txt": "ORIGINAL" });
    await worker.runWorkerJob({ workDir: rig.remoteRoot, endpointId: rig.endpointId, jobId: d.data.jobId, config: rig.cfg, skipPreflight: true, runner });
    const artifact = join(rig.remoteRoot, "station", "avatars", rig.endpointId, "state", d.data.jobId, "artifacts", "doc.txt");
    chmodSync(artifact, 0o666);
    writeFileSync(artifact, "TAMPERED", "utf8");
    const active = rig.service.listActiveJobsForRuntime();
    if (!active.ok) throw new Error(active.message);
    const item = active.data.items[0]!;
    const poll = await rig.relay.pollJob(item);
    expect(poll.ok).toBe(true);
    expect(poll.status).toBe("failed");
    expect(poll.code).toBe("ARTIFACT_HASH_MISMATCH");
    const s = rig.service.status(rig.caller, { jobId: d.data.jobId });
    expect(s.ok && s.data.jobs[0]!.status).toBe("failed");
    expect(s.ok && s.data.jobs[0]!.errorCode).toBe("ARTIFACT_HASH_MISMATCH");
    expect(s.ok && (s.data.artifacts ?? []).length).toBe(0);
    // Old fencing token cannot overwrite terminal status.
    const fakeFinal = rig.service.recordWorkerFinal(d.data.jobId, { fencingToken: 1, status: "completed", resultPreview: "forged" });
    expect(fakeFinal.ok).toBe(false);
  });

  it("runner is single-flight and stops calling when disabled/stopped", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let pumpCalls = 0;
    const fakeService = {
      enabled: true,
      async pumpDispatchOnce() { pumpCalls += 1; await gate; return { ok: true, data: { processed: 0, sent: 0, failed: 0 } }; },
      listActiveJobsForRuntime() { return { ok: true, data: { items: [] } }; },
    };
    const fakeRelay = {};
    const runner = new AvatarRuntimeRunner({ service: fakeService as never, relay: fakeRelay as never, intervalMs: 100 });
    const p1 = runner.tickOnce();
    const p2 = runner.tickOnce();
    expect(p1).toBe(p2);
    release();
    const t = await p1;
    expect(t.errors).toBe(0);
    expect(pumpCalls).toBe(1);
  });

  it("Host applyForTest: default avatar flag OFF creates no relay/runner; ON accepts injected fake transport", () => {
    const dataDir = tempDir("host-wire");
    const fakeCtx = {
      on: () => () => {},
      get: () => undefined,
      webServer: { register: () => () => {} },
      logger: { info() {}, warn() {}, error() {} },
    };
    const off = applyForTest(fakeCtx as never, { dataDir: join(dataDir, "off"), aiWorkerEnabled: false });
    cleanups.push(() => off.dispose());
    expect(off.avatarRelay).toBeUndefined();
    expect(off.avatarRuntimeRunner).toBeUndefined();
    const transport = new LocalAvatarTransport();
    const on = applyForTest(fakeCtx as never, { dataDir: join(dataDir, "on"), aiWorkerEnabled: false, avatarEnabled: true, avatarTransport: transport });
    cleanups.push(() => on.dispose());
    expect(on.avatarRelay).toBeInstanceOf(AvatarRelay);
    expect(on.avatarRuntimeRunner).toBeInstanceOf(AvatarRuntimeRunner);
    expect(on.avatarRuntimeRunner?.running).toBe(false);
    on.avatarRuntimeRunner?.start();
    expect(on.avatarRuntimeRunner?.running).toBe(true);
    on.avatarRuntimeRunner?.stop();
    expect(on.avatarRuntimeRunner?.running).toBe(false);
  });
});
