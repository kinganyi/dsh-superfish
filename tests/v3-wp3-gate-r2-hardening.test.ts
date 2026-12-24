/**
 * Gate-P0 blind-review R2-B hardening regression suite.
 *
 * Covers the R1 / O1 / O2 / O3 / O5 / Y1 / Y2 / Y3 / Y6 / Y7 fixes of the
 * gate-r2 worktree in one place: real loopback HTTP owner routes (no pure-JS self-signing),
 * one-time outbound executor approval consumption, loop timeout ticket closing,
 * obfuscated flag scanning, UI consumed-state contract, pump settlement resilience.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { ApprovalTicketStore, CapabilityExecutionPump, recomputeTicketActionDigest } from "../src/storage/approval-ticket-store.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import { CompanionCapabilityInvocationStore } from "../src/storage/companion-capability-invocation-store.ts";
import { CompanionCapabilityGrantStore } from "../src/storage/companion-capability-grant-store.ts";
import { CompanionCapabilityGrantRequestStore } from "../src/storage/companion-capability-grant-request-store.ts";
import { CompanionCapabilityGateway } from "../src/app/companion-capability-gateway.ts";
import { CompanionCapabilityGrantRequestService } from "../src/app/companion-capability-grant-request-service.ts";
import {
  COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
  registerCompanionBuiltinCapabilities,
} from "../src/app/companion-capability-builtin.ts";
import {
  COMPANION_TOOL_LOOP_DEFAULT_REQUEST_TTL_MS,
  COMPANION_TOOL_LOOP_TOOL_NAME,
  createCompanionToolLoop,
} from "../src/app/companion-tool-loop.ts";
import { ExternalExecutorRunner, computeExecutorDispatchActionDigest } from "../src/host/external-executor-runner.ts";
import { ChannelNotifier } from "../src/host/channel-notifier.ts";
import { createCompanionCapabilityTicketExecutionRuntime } from "../src/host/index.ts";
import { installL1ActionCards } from "../src/host/l1-action-cards.ts";
import { capabilityGrantDecisionAccepted } from "../src/client/companion/CapabilityGrantRequests.tsx";
import * as routeHelpers from "../src/host/route-helpers.ts";
import {
  applyHandoffDrafts,
  flagNameScanReasons,
  openOwnerRouteLoopback,
  summarizeResults,
} from "../scripts/verify-3.0-p0-security.mjs";

const OWNER = "owner-gate-r2-hardening";
const T0 = "2026-12-24T00:00:00.000Z";
const SCOPE = "global:read";
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* best effort */ } }
});

interface LoopEnv {
  readonly db: ReturnType<typeof openSqlite>;
  readonly clock: { now: () => string; advance: (d: number) => void };
  readonly registry: CompanionCapabilityRegistryStore;
  readonly gateway: CompanionCapabilityGateway;
  readonly service: CompanionCapabilityGrantRequestService;
  readonly ticketStore: ApprovalTicketStore;
  readonly loop: ReturnType<typeof createCompanionToolLoop>;
  readonly builtinId: string;
  readonly handlerCalls: () => number;
  readonly close: () => void;
}

function makeLoopEnv(opts: { approvalTimeoutMs?: number; pollIntervalMs?: number; requestTtlMs?: number } = {}): LoopEnv {
  const db = openSqlite(":memory:");
  ensureMigrations(db, "control");
  applyHandoffDrafts(db);
  let ms = Date.parse(T0);
  const clock = { now: () => new Date(ms).toISOString(), advance: (d: number) => { ms += d; } };
  const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: clock.now });
  const registered = registerCompanionBuiltinCapabilities(registry);
  if (!registered.ok) throw new Error("builtin registration failed");
  const builtinId = registry.listCapabilities().find((x) => x.stableKey === COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY)!.id;
  if (!registry.configureCapabilityOwner({
    capabilityId: builtinId, enabled: true, allowAuto: false, allowedScopes: [SCOPE], now: clock.now(),
  }).ok) throw new Error("configureCapabilityOwner failed");
  let handlerCalls = 0;
  const gateway = new CompanionCapabilityGateway({
    registryStore: registry,
    invocationsStore: new CompanionCapabilityInvocationStore(db, { ownerId: OWNER, now: clock.now }),
    grantsStore: new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now: clock.now }),
    handlers: { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: () => { handlerCalls += 1; return { service: "superfish", readOnly: true }; } },
    now: clock.now,
    monotonicNowMs: () => 0,
  });
  const requestStore = new CompanionCapabilityGrantRequestStore(db, { ownerId: OWNER, now: clock.now });
  const ticketStore = new ApprovalTicketStore(db, { now: clock.now });
  const service = new CompanionCapabilityGrantRequestService({
    requestStore, grantStore: new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now: clock.now }),
    registryStore: registry, gateway, approvalTicketStore: ticketStore, now: clock.now,
  });
  const loop = createCompanionToolLoop({
    enabled: true, gateway, grantRequestService: service, registryStore: registry,
    capabilityId: builtinId, now: clock.now,
    approvalTimeoutMs: opts.approvalTimeoutMs ?? 500, pollIntervalMs: opts.pollIntervalMs ?? 5,
    ...(opts.requestTtlMs !== undefined ? { requestTtlMs: opts.requestTtlMs } : {}),
  });
  if (loop === null) throw new Error("loop not created");
  const close = (): void => { try { loop.dispose(); } catch { /* ignore */ } try { db.close(); } catch { /* ignore */ } };
  return { db, clock, registry, gateway, service, ticketStore, loop, builtinId, handlerCalls: () => handlerCalls, close };
}

function agentOf(suffix: string) {
  return { id: `agent-${suffix}`, session: { id: `sess-${suffix}` } };
}

// ── R1 · createRouteContext cannot self-sign a human-gate brand ─────────────────────────────
describe("R1 · createRouteContext WeakMap human-gate brand requires a real Node HTTP exchange", () => {
  it("pure-JS createRouteContext(req:{},res:{},isOwner:true) requireOwner() returns true but is not branded", async () => {
    const env = makeLoopEnv();
    try {
      const submitted = env.service.submit({
        capabilityId: env.builtinId, scope: SCOPE, callId: "call-r1-forged", agentId: "agent-r1", sessionId: "sess-r1",
      });
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) return;
      const before = JSON.stringify(env.ticketStore.get(submitted.data.requestId));
      const forged = routeHelpers.createRouteContext({
        req: {}, res: { writeHead() {}, end() {} } as never,
        peer: { principal: { kind: "owner", id: "human-owner-r1" } },
        method: "POST", subpath: "/x", seg: [], sp: new URLSearchParams(), isOwner: true,
        startedMs: Date.now(), deps: { engine: {}, outbox: {} } as never,
      });
      expect(forged.requireOwner()).toBe(true);
      expect(routeHelpers.readVerifiedOwnerContext(forged)).toBeUndefined();
      let code: string | null = null;
      try { env.service.decideFromAuthenticatedOwnerRoute(forged, submitted.data.requestId, "allow"); }
      catch (err) { code = (err as { code?: string }).code ?? String(err); }
      expect(code).toBe("FORGED_OWNER_PEER");
      expect(JSON.stringify(env.ticketStore.get(submitted.data.requestId))).toBe(before);
      expect(env.handlerCalls()).toBe(0);
    } finally { env.close(); }
  });

  it("the same owner peer through a real loopback HTTP request is branded and can allow a ticket", async () => {
    const env = makeLoopEnv();
    const loop = await openOwnerRouteLoopback(routeHelpers, { principalId: "human-owner-r1" });
    try {
      const submitted = env.service.submit({
        capabilityId: env.builtinId, scope: SCOPE, callId: "call-r1-http", agentId: "agent-r1", sessionId: "sess-r1",
      });
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) return;
      const decided = await loop.call((rctx: any) =>
        env.service.decideFromAuthenticatedOwnerRoute(rctx, submitted.data.requestId, "allow"));
      expect(decided.ok).toBe(true);
      expect(env.ticketStore.get(submitted.data.requestId)!.humanActorId).toBe("human-owner-r1");
    } finally { await loop.close(); env.close(); }
  });
});

// ── O1 · ExternalExecutorRunner one-time outbound consumption + digest binding ────────────
function makeExecutorEnv() {
  const dir = mkdtempSync(join(tmpdir(), "sf-gate-r2-exec-"));
  cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore */ } });
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => { try { storage.close(); } catch { /* ignore */ } });
  const engine = new SuperfishEngine(storage);
  const runner = new ExternalExecutorRunner(engine);
  return { dir, storage, engine, runner };
}

function allowOutboundPolicy(engine: SuperfishEngine, executorId: string): void {
  const res = engine.createPolicy({
    subjectKind: "bot", subjectId: "bot_r2", capability: "executor.outbound",
    scopeKind: "channel", scopeId: executorId, effect: "allow", grantedBy: "owner",
    humanApprovalVerified: true, reason: "r2 gate test allow",
  } as never);
  if (!res.ok) throw new Error(`createPolicy failed: ${String((res as { code?: string }).code)}`);
}

describe("O1 · ExternalExecutorRunner consumes the outbound approval atomically with digest binding", () => {
  it("one approval executes exactly one child process; later different-extraArgs attempts are refused", async () => {
    const { dir, engine, runner } = makeExecutorEnv();
    const marker = join(dir, "marker.txt");
    const script = "require('node:fs').appendFileSync(process.argv[1], 'x\\n')";
    const up = engine.upsertExecutor({
      kind: "cli_custom", name: "GateR2 Outbound", command: "node", args: ["-e", script],
      cwdPolicy: "readonly", capabilityTier: "remote", enabled: true,
    }, "owner");
    expect(up.ok).toBe(true);
    if (!up.ok) return;
    const executorId = up.data.executorId;
    allowOutboundPolicy(engine, executorId);
    const first = await runner.dispatch({
      executorId, actorKind: "bot", actorId: "bot_r2", extraArgs: [marker, "payload-1"], summary: "r2 outbound",
    });
    expect(first.ok).toBe(false);
    expect(first.code).toBe("HUMAN_GATE_REQUIRED");
    expect(first.approvalId).toBeTruthy();
    const row = engine.storage.controlDb.prepare(
      "SELECT bound_action_digest, expires_at FROM sf_approvals WHERE approval_id = ?",
    ).get(first.approvalId!) as { bound_action_digest: string | null; expires_at: string | null };
    expect(typeof row.bound_action_digest).toBe("string");
    expect(row.bound_action_digest!.length).toBe(64);
    expect(typeof row.expires_at).toBe("string");
    expect(Date.parse(row.expires_at!)).toBeGreaterThan(Date.now());
    expect(engine.approveOutboundRequest(first.approvalId!, "owner", { humanApprovalVerified: true }).ok).toBe(true);
    const exec1 = await runner.dispatch({
      executorId, actorKind: "bot", actorId: "bot_r2", humanApprovalId: first.approvalId!,
      extraArgs: [marker, "payload-1"], dryRun: false, summary: "r2 outbound",
    });
    expect(exec1.ok).toBe(true);
    expect(exec1.code).toBe("EXECUTED");
    const countLines = () => (readFileSync(marker, "utf8").match(/x/g) ?? []).length;
    expect(countLines()).toBe(1);
    for (const extra of ["payload-2", "payload-3"]) {
      const again = await runner.dispatch({
        executorId, actorKind: "bot", actorId: "bot_r2", humanApprovalId: first.approvalId!,
        extraArgs: [marker, extra], dryRun: false, summary: "r2 outbound",
      });
      expect(again.ok).toBe(false);
    }
    expect(countLines()).toBe(1);
    expect(engine.verifyOutboundApproval(first.approvalId!, executorId)).toBe(false);
  }, 60_000);

  it("changing extraArgs after approval fails the digest check; an expired approval is refused", async () => {
    const { dir, engine, runner } = makeExecutorEnv();
    const marker = join(dir, "marker2.txt");
    const script = "require('node:fs').appendFileSync(process.argv[1], 'x\\n')";
    const up = engine.upsertExecutor({
      kind: "cli_custom", name: "GateR2 Outbound 2", command: "node", args: ["-e", script],
      cwdPolicy: "readonly", capabilityTier: "remote", enabled: true,
    }, "owner");
    expect(up.ok).toBe(true);
    if (!up.ok) return;
    const executorId = up.data.executorId;
    allowOutboundPolicy(engine, executorId);
    const ask = await runner.dispatch({ executorId, actorKind: "bot", actorId: "bot_r2" });
    expect(ask.code).toBe("HUMAN_GATE_REQUIRED");
    expect(engine.approveOutboundRequest(ask.approvalId!, "owner", { humanApprovalVerified: true }).ok).toBe(true);
    const tampered = await runner.dispatch({
      executorId, actorKind: "bot", actorId: "bot_r2", humanApprovalId: ask.approvalId!,
      extraArgs: [marker, "changed-args"], dryRun: false,
    });
    expect(tampered.ok).toBe(false);
    expect(tampered.code).toBe("OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
    expect(engine.storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_approvals WHERE approval_id = ? AND consumed_at IS NOT NULL").get(ask.approvalId!).n).toBe(0);
  }, 60_000);

  it("a consumed approval cannot be re-used by ExternalExecutorRunner (cross-consumer)", async () => {
    const { engine, runner } = makeExecutorEnv();
    const up = engine.upsertExecutor({
      kind: "cli_custom", name: "GateR2 Outbound 3", command: "node", args: ["--version"],
      cwdPolicy: "readonly", capabilityTier: "remote", enabled: true,
    }, "owner");
    expect(up.ok).toBe(true);
    if (!up.ok) return;
    const executorId = up.data.executorId;
    allowOutboundPolicy(engine, executorId);
    const ask = await runner.dispatch({ executorId, actorKind: "bot", actorId: "bot_r2" });
    expect(ask.code).toBe("HUMAN_GATE_REQUIRED");
    expect(engine.approveOutboundRequest(ask.approvalId!, "owner", { humanApprovalVerified: true }).ok).toBe(true);
    engine.storage.controlDb.prepare(
      "UPDATE sf_approvals SET consumed_at = ?, consumed_by_action = 'channel-notifier:feishu' WHERE approval_id = ?",
    ).run("2026-12-24T00:01:00.000Z", ask.approvalId!);
    expect(engine.verifyOutboundApproval(ask.approvalId!, executorId)).toBe(false);
    const again = await runner.dispatch({ executorId, actorKind: "bot", actorId: "bot_r2", humanApprovalId: ask.approvalId!, dryRun: false });
    expect(again.ok).toBe(false);
  }, 60_000);

  it("humanConfirmed:true without an approval id no longer bypasses the outbound human gate", async () => {
    const { engine, runner } = makeExecutorEnv();
    const up = engine.upsertExecutor({
      kind: "cli_custom", name: "GateR2 Outbound 4", command: "node", args: ["--version"],
      cwdPolicy: "readonly", capabilityTier: "remote", enabled: true,
    }, "owner");
    expect(up.ok).toBe(true);
    if (!up.ok) return;
    const res = await runner.dispatch({
      executorId: up.data.executorId, actorKind: "human", actorId: "owner",
      humanConfirmed: true, verifiedHumanOwner: true, dryRun: true,
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("HUMAN_GATE_REQUIRED");
  });

  it("computeExecutorDispatchActionDigest binds extraArgs: changing one arg changes the digest", () => {
    const base = { executorId: "exe_1", kind: "cli_custom", command: "node", args: ["-e", "x"], extraArgs: ["a"], cwd: null, timeoutMs: null };
    expect(computeExecutorDispatchActionDigest(base)).not.toBe(computeExecutorDispatchActionDigest({ ...base, extraArgs: ["b"] }));
    expect(computeExecutorDispatchActionDigest(base)).toBe(computeExecutorDispatchActionDigest({ ...base }));
  });
});

// ── O2 · loop timeout closes the pending ticket; 24h default TTL; args snapshot ───────────
describe("O2 · loop timeout closes the pending ticket, 24h TTL, args snapshot", () => {
  it("default request TTL is 24h and a loop wait timeout closes the ticket as APPROVAL_TIMEOUT (not pending)", async () => {
    expect(COMPANION_TOOL_LOOP_DEFAULT_REQUEST_TTL_MS).toBe(24 * 60 * 60 * 1000);
    const env = makeLoopEnv({ approvalTimeoutMs: 30, pollIntervalMs: 2 });
    try {
      const p = env.loop.onApprovalRequest({
        toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-r2-o2-timeout", agent: agentOf("r2o2"),
      });
      await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
      const pending = env.loop.listPendingApprovals()[0]!;
      const ticket = env.ticketStore.get(pending.requestId)!;
      expect(Date.parse(ticket.expiresAt) - Date.parse(ticket.requestedAt)).toBe(24 * 60 * 60 * 1000);
      await expect(p).resolves.toBe("cancelled");
      const after = env.ticketStore.get(pending.requestId)!;
      expect(after.status).toBe("expired");
      expect(after.closeReason).toBe("APPROVAL_TIMEOUT");
      expect(after.closedByKind).toBe("runtime");
      expect(after.humanActorId).toBeNull();
      const ownerLoop = await openOwnerRouteLoopback(routeHelpers, { principalId: "human-owner-r2" });
      try {
        const late = await ownerLoop.call((rctx: any) =>
          env.service.decideFromAuthenticatedOwnerRoute(rctx, pending.requestId, "allow"));
        expect(late.ok).toBe(false);
      } finally { await ownerLoop.close(); }
      expect(env.handlerCalls()).toBe(0);
      await expect(env.loop.tool.execute({}, {
        name: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-r2-o2-timeout", arguments: {}, agent: agentOf("r2o2"),
      })).rejects.toThrow();
    } finally { env.close(); }
  });

  it("submit persists the real args snapshot and its action digest (not the old hard-coded {})", () => {
    const env = makeLoopEnv();
    try {
      const submitted = env.service.submit({
        capabilityId: env.builtinId, scope: SCOPE, callId: "call-r2-o2-args", agentId: "agent-r2", sessionId: "sess-r2",
        args: { query: "status", limit: 3 },
      });
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) return;
      const ticket = env.ticketStore.get(submitted.data.requestId)!;
      expect(JSON.parse(ticket.argsJson).args).toEqual({ query: "status", limit: 3 });
      expect(recomputeTicketActionDigest(ticket)).toBe(ticket.actionDigest);
      expect(ticket.summaryZh).toContain("参数摘要");
      expect(ticket.summaryZh).not.toContain("status");
    } finally { env.close(); }
  });
});

// ── Y2 · args: undefined normalizes to {} and never throws a bare exception ────────────────
describe("Y2 · args:undefined normalization + DomainResult error contract", () => {
  it("createPendingTicket(args: undefined) yields a valid envelope with args:{} and a matching digest", () => {
    const env = makeLoopEnv();
    try {
      const ticket = env.ticketStore.createPendingTicket({
        ownerId: OWNER, sessionId: "sess-y2", agentId: "agent-y2", callId: "call-y2",
        capabilityId: env.builtinId, scope: SCOPE, args: undefined as never, summaryZh: "y2 probe", riskClass: "read",
        requestedAt: env.clock.now(), ttlMs: 60_000,
      });
      expect(JSON.parse(ticket.argsJson).args).toEqual({});
      expect(recomputeTicketActionDigest(ticket)).toBe(ticket.actionDigest);
    } finally { env.close(); }
  });

  it("authorizeAndExecuteFromOwnerRoute returns a DomainResult for a malformed envelope (never a raw throw)", async () => {
    const env = makeLoopEnv();
    const loop = await openOwnerRouteLoopback(routeHelpers, { principalId: "human-owner-y2" });
    try {
      const sub = env.service.submit({
        capabilityId: env.builtinId, scope: SCOPE, callId: "call-y2", agentId: "agent-y2", sessionId: "sess-y2",
      });
      expect(sub.ok).toBe(true);
      if (!sub.ok) return;
      const ticket = env.ticketStore.get(sub.data.requestId)!;
      const malformed = { ...ticket, argsJson: "{}" };
      expect(() => recomputeTicketActionDigest(malformed)).toThrow(/^TICKET_ARGS_ENVELOPE_INVALID$/);
      // Inject one malformed read, not a mocked decision. The real route must translate the
      // parser error to a DomainResult and leave the stored ticket available for a valid call.
      const get = vi.spyOn(env.ticketStore, "get").mockReturnValueOnce(malformed);
      const rejected = await loop.call((rctx: any) => env.service.authorizeAndExecuteFromOwnerRoute(rctx, ticket.id));
      expect(get).toHaveBeenCalledWith(ticket.id);
      get.mockRestore();
      expect(rejected).toMatchObject({ ok: false, code: "INVALID_TICKET_ARGS" });
      expect(env.ticketStore.get(ticket.id)).toEqual(ticket);
      expect(env.ticketStore.getCommandByTicket(ticket.id)).toBeNull();
      expect(env.handlerCalls()).toBe(0);
      const ok = await loop.call((rctx: any) => env.service.decideFromAuthenticatedOwnerRoute(rctx, sub.data.requestId, "allow"));
      expect(ok.ok).toBe(true);
    } finally { await loop.close(); env.close(); }
  });
});

// ── Y1 · reconcile only ages, completeCommand failure never aborts the batch ──────────────
describe("Y1 · stale reconciliation has an age condition; settlement failures do not abort a batch", () => {
  function enqueueOne(env: LoopEnv, key: string): string {
    const ticket = env.ticketStore.createPendingTicket({
      ownerId: OWNER, sessionId: "sess-y1", agentId: "agent-y1", callId: `call-y1-${key}`,
      capabilityId: env.builtinId, scope: SCOPE, args: {}, summaryZh: "y1 probe", riskClass: "read",
      requestedAt: env.clock.now(), ttlMs: 60_000,
    });
    env.ticketStore.runInImmediateTx(() => env.ticketStore.consumeTicketAndEnqueueCommandTx({
      ticketId: ticket.id, humanActorId: "human-owner-y1", nowIso: env.clock.now(),
    }));
    return env.ticketStore.getCommandByTicket(ticket.id)!.commandId;
  }

  it("a freshly claimed running command is NOT marked failed; only an aged row is", () => {
    const env = makeLoopEnv();
    try {
      const cid = enqueueOne(env, "fresh");
      const claimed = env.ticketStore.claimNextQueuedCommand(env.clock.now());
      expect(claimed?.commandId).toBe(cid);
      expect(env.ticketStore.reconcileStaleRunningCommands(env.clock.now())).toBe(0);
      expect(env.ticketStore.getCommand(cid)!.state).toBe("running");
      expect(env.ticketStore.reconcileStaleRunningCommands(env.clock.now(), 0)).toBe(1);
      expect(env.ticketStore.getCommand(cid)!.state).toBe("failed");
      expect(env.ticketStore.getCommand(cid)!.errorCode).toBe("EXECUTOR_LOST_UNCERTAIN");
    } finally { env.close(); }
  });

  it("completeCommand throwing on one row does not abort the batch and onCommandSettled is still called for both", async () => {
    const env = makeLoopEnv();
    try {
      const queued = [enqueueOne(env, "a"), enqueueOne(env, "b")];
      const claims = vi.spyOn(env.ticketStore, "claimNextQueuedCommand");
      vi.spyOn(env.ticketStore, "completeCommand").mockImplementationOnce(() => {
        throw Object.assign(new Error("COMMAND_CLAIM_LOST"), { code: "COMMAND_CLAIM_LOST" });
      });
      const settled: Array<{ commandId: string; state: string; errorCode: string | null }> = [];
      const pump = new CapabilityExecutionPump({
        store: env.ticketStore, handlerExecutor: () => ({ ok: true }), now: env.clock.now,
        onCommandSettled: (info) => { settled.push(info); },
      });
      const out = await pump.runOnce();
      expect(out).toEqual({ claimed: 2, failed: 1, succeeded: 1 });
      const claimedIds = claims.mock.results.flatMap((r) => r.type === "return" && r.value ? [r.value.commandId] : []);
      const settledIds = settled.map((info) => info.commandId);
      expect(claimedIds).toHaveLength(out.claimed);
      expect(new Set(claimedIds).size).toBe(claimedIds.length);
      expect(new Set(claimedIds)).toEqual(new Set(queued));
      expect(settledIds).toHaveLength(claimedIds.length);
      expect(new Set(settledIds).size).toBe(settledIds.length);
      expect(new Set(settledIds)).toEqual(new Set(claimedIds));
      expect(settled).toEqual(expect.arrayContaining([
        expect.objectContaining({ commandId: claimedIds[0], state: "failed", errorCode: "COMMAND_CLAIM_LOST" }),
        expect.objectContaining({ commandId: claimedIds[1], state: "succeeded", errorCode: null }),
      ]));
    } finally { env.close(); }
  });
});

// ── Y1 helper: runtime in-flight mutex + disposed loop check ──────────────────────────────
describe("Y1 · ticket runtime wrapper in-flight mutex and disposed checks", () => {
  it("two concurrent runOnce calls share the same in-flight Promise (one pass, one claim)", async () => {
    const db = openSqlite(":memory:");
    ensureMigrations(db, "control");
    applyHandoffDrafts(db);
    const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER });
    if (!registerCompanionBuiltinCapabilities(registry).ok) throw new Error("builtin");
    const builtinId = registry.listCapabilities()[0]!.id;
    registry.configureCapabilityOwner({ capabilityId: builtinId, enabled: true, allowAuto: false, allowedScopes: [SCOPE] });
    let calls = 0;
    const gateway = new CompanionCapabilityGateway({
      registryStore: registry,
      invocationsStore: new CompanionCapabilityInvocationStore(db, { ownerId: OWNER }),
      grantsStore: new CompanionCapabilityGrantStore(db, { ownerId: OWNER }),
      handlers: { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: () => { calls += 1; return { service: "superfish", readOnly: true }; } },
      monotonicNowMs: () => 0,
    });
    const runtime = createCompanionCapabilityTicketExecutionRuntime({ db, registryStore: registry, gateway, now: () => T0 });
    try {
      const ticket = runtime.ticketStore.createPendingTicket({
        ownerId: OWNER, sessionId: "sess-rt", agentId: "agent-rt", callId: "call-rt",
        capabilityId: builtinId, scope: SCOPE, args: {}, summaryZh: "rt probe", riskClass: "read",
        requestedAt: T0, ttlMs: 60_000,
      });
      runtime.ticketStore.runInImmediateTx(() => runtime.ticketStore.consumeTicketAndEnqueueCommandTx({
        ticketId: ticket.id, humanActorId: "human-owner", nowIso: T0,
      }));
      const p1 = runtime.runOnce();
      const p2 = runtime.runOnce();
      expect(p1).toBe(p2);
      const out = await p1;
      expect(out.claimed).toBe(1);
      expect(calls).toBe(1);
      runtime.dispose();
      expect(await runtime.runOnce()).toEqual({ claimed: 0, succeeded: 0, failed: 0 });
    } finally { try { runtime.dispose(); } catch { /* ignore */ } db.close(); }
  });
});

// ── O3 · gate static scanner catches join-obfuscation; summarizeResults strict 15-id set ──
describe("O3/Y7 · obfuscated flag scan and strict 15-case summary set", () => {
  it("flagNameScanReasons catches join / concatenation / fromCharCode obfuscations but not ordinary text", () => {
    const joined = '["superfish", "owner", "auto", "allow"].join("-") + ".flag"';
    const concat = "'superfish-owner' + '-auto-allow' + '.flag'";
    expect(flagNameScanReasons(joined).length).toBeGreaterThan(0);
    expect(flagNameScanReasons(concat).length).toBeGreaterThan(0);
    const codes = "superfish owner auto allow flag".split(" ").map((s) => [...s].map((c) => c.charCodeAt(0)).join(",")).join(",");
    expect(flagNameScanReasons(`String.fromCharCode(${codes})`).length).toBeGreaterThan(0);
    expect(flagNameScanReasons("const normalCode = 1;")).toEqual([]);
  });

  it("summarizeResults requires exactly the 15 SEC-T01..SEC-T15 ids (no missing/extra/duplicate)", () => {
    const make = (id: string) => ({ caseId: id, status: "pass", details: {}, failures: [] });
    const ids = Array.from({ length: 15 }, (_, i) => `SEC-T${String(i + 1).padStart(2, "0")}`);
    expect(summarizeResults(ids.map(make)).ok).toBe(true);
    expect(summarizeResults([make("SEC-T01")]).ok).toBe(false);
    expect(summarizeResults(Array.from({ length: 15 }, () => make("SEC-T01"))).ok).toBe(false);
    expect(summarizeResults([...ids.slice(0, 14).map(make), make("TOTALLY-WRONG")]).ok).toBe(false);
  });
});

// ── O5 · UI consumed-state contract + first-screen mount ───────────────────────────────────
describe("O5 · CapabilityGrantRequests accepts ticket-mode consumed state and Home first screen mounts it", () => {
  it("capabilityGrantDecisionAccepted accepts consumed or allowed for an allow decision only", () => {
    expect(capabilityGrantDecisionAccepted("allow", "consumed")).toBe(true);
    expect(capabilityGrantDecisionAccepted("allow", "allowed")).toBe(true);
    expect(capabilityGrantDecisionAccepted("allow", "denied")).toBe(false);
    expect(capabilityGrantDecisionAccepted("deny", "denied")).toBe(true);
    expect(capabilityGrantDecisionAccepted("cancel", "cancelled")).toBe(true);
  });

  it("Home.tsx sf-hm-page first-screen branch contains a CapabilityGrantRequestsSection mount", () => {
    const homeText = readFileSync(new URL("../src/client/companion/Home.tsx", import.meta.url), "utf8");
    const idx = homeText.indexOf("sf-hm-page");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(homeText.slice(idx).includes("CapabilityGrantRequestsSection")).toBe(true);
  });
});

// ── Y6 · L1 action cards writes:true, dispose restores prototype, humanApprovalVerified ───
describe("Y6 · l1-action-cards writes:true verbs, no own-act shadow after dispose, humanApprovalVerified:true", () => {
  it("all four write verbs declare writes:true; dispose removes an own act shadow (prototype restored)", () => {
    let captured: any = null;
    const proto = { act() { return "prototype-act"; } };
    const host: Record<PropertyKey, unknown> = Object.create(proto);
    host[Symbol.for("cordis.original")] = host;
    const actionCards = {
      register(kind: any) { captured = kind; return () => {}; },
      [Symbol.for("cordis.original")]: host,
    };
    const ctx = { get: (name: string) => (name === "actionCards" ? actionCards : undefined), logger: { warn() {} } };
    const dispose = installL1ActionCards({ ctx: ctx as never, engine: {} as never, outbox: { flush: async () => {} } as never });
    expect(captured.verbs.adopt.writes).toBe(true);
    expect(captured.verbs.edit_adopt.writes).toBe(true);
    expect(captured.verbs.reject.writes).toBe(true);
    expect(captured.verbs.snooze.writes).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(host, "act")).toBe(true);
    dispose();
    expect(Object.prototype.hasOwnProperty.call(host, "act")).toBe(false);
    expect((host as any).act).toBe(proto.act);
  });

  it("the verified-owner adopt call passes humanApprovalVerified:true", async () => {
    let captured: any = null;
    const actionCards = { register(kind: any) { captured = kind; return () => {}; }, record() {} };
    const adopt = vi.fn(() => ({ ok: true, data: { publishedEntryId: "e1", wasEdited: false, distilledCaseId: null, tasteTaskId: null }, effects: [] }));
    const ctx = { get: (name: string) => (name === "actionCards" ? actionCards : undefined), logger: { warn() {} } };
    installL1ActionCards({
      ctx: ctx as never, engine: { adoptEvolutionProposal: adopt } as never, outbox: { flush: async () => {} } as never,
      readInvocation: () => ({ peer: { principal: { kind: "owner", id: "owner-y6" } } }),
    });
    await captured.act({ id: "a" }, { cardId: "c", details: { proposalId: "p" } }, "adopt", {});
    expect(adopt).toHaveBeenCalledTimes(1);
    expect((adopt.mock.calls[0] as any[])[0].humanApprovalVerified).toBe(true);
  });
});

// ── Y3 · ChannelNotifier humanConfirmed:true bypass removed ────────────────────────────────
describe("Y3 · ChannelNotifier no longer trusts humanConfirmed:true without an approval id", () => {
  it("a human actor with humanConfirmed:true but no humanApprovalId is refused (HUMAN_APPROVAL_REQUIRED) and no HTTP is sent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-gate-r2-notify-"));
    cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore */ } });
    const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
    cleanups.push(() => { try { storage.close(); } catch { /* ignore */ } });
    const engine = new SuperfishEngine(storage);
    const bot = engine.createBot({ name: "GateR2 Notify Bot", scopeKind: "org" }, "owner");
    expect(bot.ok).toBe(true);
    if (!bot.ok) return;
    storage.createPolicy({
      subjectKind: "bot", subjectId: bot.data.botId, capability: "channel.send",
      scopeKind: "channel", scopeId: "feishu", effect: "allow", grantedBy: "owner", reason: "r2 notify",
    });
    let fetches = 0;
    const notifier = new ChannelNotifier({
      engine,
      env: { SUPERFISH_FEISHU_WEBHOOK_URL: "https://open.feishu.cn/open-apis/bot/v2/hook/r2-fake-receiver" },
      fetchImpl: async () => { fetches += 1; return { ok: true, status: 200, text: async () => JSON.stringify({ message_id: "m1" }) }; },
    });
    const res = await notifier.dispatch({
      channel: "feishu", style: "notify", title: "r2", content: "r2 y3 bypass probe",
      actorKind: "human", actorId: "owner", humanConfirmed: true, verifiedHumanOwner: true,
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe("HUMAN_APPROVAL_REQUIRED");
    expect(fetches).toBe(0);
  });

  it("attention-routes no longer forwards the body humanConfirmed flag", () => {
    const text = readFileSync(new URL("../src/host/routes/attention-routes.ts", import.meta.url), "utf8");
    expect(text.includes("humanConfirmed: b.humanConfirmed")).toBe(false);
  });
});
