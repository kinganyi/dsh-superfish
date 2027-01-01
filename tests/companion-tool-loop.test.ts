/**
 * Phase II P3 — Companion read-only tool loop (fake-LLM unit tests only).
 *
 * The "DSH AgentLoop/Tools" in this file is a deliberately small in-memory harness that mirrors
 * the documented DSH contracts used by the real rc.4 spike: a tool registry, a
 * `tools/pre-execute` waterfall decision (`allow|deny|ask|cancel`), an `approval/request`
 * waterfall (`allowed-once|rejected|cancelled|unavailable`), a scripted fake LLM and a
 * `tools.execute` tool-result step. No real DSH package, provider, network, profile or
 * production DB is loaded. Every SQLite database below is `:memory:`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import { CompanionCapabilityInvocationStore } from "../src/storage/companion-capability-invocation-store.ts";
import { CompanionCapabilityGrantStore } from "../src/storage/companion-capability-grant-store.ts";
import { CompanionCapabilityGrantRequestStore } from "../src/storage/companion-capability-grant-request-store.ts";
import { CompanionCapabilityGateway } from "../src/app/companion-capability-gateway.ts";
import { CompanionCapabilityGrantRequestService } from "../src/app/companion-capability-grant-request-service.ts";
import { ApprovalTicketStore, CapabilityExecutionPump } from "../src/storage/approval-ticket-store.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { createRouteContext } from "../src/host/route-helpers.ts";
import { applyHandoffDrafts, openOwnerRouteLoopback } from "../scripts/verify-3.0-p0-security.mjs";
import {
  registerCompanionBuiltinCapabilities,
  COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
} from "../src/app/companion-capability-builtin.ts";
import {
  CompanionToolLoop,
  createCompanionToolLoop,
  installCompanionToolLoop,
  isCompanionToolLoopEmptyArgs,
  COMPANION_TOOL_LOOP_TOOL_NAME,
  COMPANION_TOOL_LOOP_SCOPE,
  COMPANION_TOOL_LOOP_ASK_REASON,
  COMPANION_TOOL_LOOP_ERROR_CODES,
  type CompanionToolLoopToolDefinition,
  type CompanionToolLoopToolValue,
} from "../src/app/companion-tool-loop.ts";
import type { DomainResult } from "../src/domain/types.ts";

const OWNER = "owner-tool-loop-test";
const T0 = "2026-12-22T10:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function makeClock(start = T0) {
  let ms = Date.parse(start);
  return {
    now: () => new Date(ms).toISOString(),
    ms: () => ms,
    advance(delta: number) { ms += delta; },
  };
}

function expectOk<T>(r: DomainResult<T>): T {
  if (!r.ok) throw new Error(`expected ok got ${r.code}: ${r.message}`);
  return r.data;
}

function rowCount(db: SqlDatabase, table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

interface EnvOptions {
  readonly enabled?: boolean;
  readonly allowAuto?: boolean;
  readonly budget?: { readonly maxCallsPerWindow: number; readonly windowSeconds: number } | null;
  readonly requestTtlMs?: number;
  readonly approvalTimeoutMs?: number;
  readonly withBudgetPreflight?: boolean;
  readonly pollIntervalMs?: number;
}

interface Env {
  readonly db: SqlDatabase;
  readonly clock: ReturnType<typeof makeClock>;
  readonly registry: CompanionCapabilityRegistryStore;
  readonly invocations: CompanionCapabilityInvocationStore;
  readonly grants: CompanionCapabilityGrantStore;
  readonly requestStore: CompanionCapabilityGrantRequestStore;
  readonly service: CompanionCapabilityGrantRequestService;
  readonly ticketStore: ApprovalTicketStore;
  readonly pump: CapabilityExecutionPump;
  readonly gateway: CompanionCapabilityGateway;
  readonly handler: ReturnType<typeof vi.fn>;
  readonly builtinId: string;
  readonly loop: CompanionToolLoop;
}

function makeEnv(options: EnvOptions = {}): Env {
  const db = openSqlite(":memory:");
  cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
  ensureMigrations(db, "control");
  applyHandoffDrafts(db);
  const clock = makeClock();
  const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: clock.now });
  const registered = registerCompanionBuiltinCapabilities(registry);
  if (!registered.ok) throw new Error(`builtin registration failed: ${registered.code}`);
  const builtinId = registry.listCapabilities().find((m) => m.stableKey === COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY)!.id;
  const configured = registry.configureCapabilityOwner({
    capabilityId: builtinId,
    enabled: options.enabled ?? true,
    allowAuto: options.allowAuto ?? false,
    allowedScopes: [COMPANION_TOOL_LOOP_SCOPE],
    ...(options.budget !== undefined ? { budget: options.budget } : {}),
    now: clock.now(),
  });
  if (!configured.ok) throw new Error(`configure failed: ${configured.code}`);
  const invocations = new CompanionCapabilityInvocationStore(db, { ownerId: OWNER, now: clock.now });
  const grants = new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now: clock.now });
  const handler = vi.fn(() => ({ service: "superfish", companion: "online", readOnly: true }));
  const gateway = new CompanionCapabilityGateway({
    registryStore: registry,
    invocationsStore: invocations,
    grantsStore: grants,
    handlers: { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler },
    now: clock.now,
    monotonicNowMs: () => 0,
  });
  let seq = 0;
  const requestStore = new CompanionCapabilityGrantRequestStore(db, {
    ownerId: OWNER,
    now: clock.now,
    newId: () => `crq_tl_${String(++seq).padStart(4, "0")}`,
  });
  const ticketStore = new ApprovalTicketStore(db, { now: clock.now });
  const service = new CompanionCapabilityGrantRequestService({
    requestStore,
    grantStore: grants,
    registryStore: registry,
    gateway,
    approvalTicketStore: ticketStore,
    now: clock.now,
  });
  const pump = new CapabilityExecutionPump({
    store: ticketStore,
    now: clock.now,
    handlerExecutor: async (args, ctx) => {
      const r = await gateway.executeTicketAuthorized(ctx.capabilityId, {
        scope: ctx.scope ?? "", args, now: clock.now(),
      });
      if (!r.ok) throw Object.assign(new Error(r.code), { code: r.code });
      if (r.data.outcome !== "executed") throw Object.assign(new Error("CAPABILITY_UNSUPPORTED"), { code: "CAPABILITY_UNSUPPORTED" });
      return r.data.output;
    },
  });
  const loop = createCompanionToolLoop({
    enabled: true,
    gateway,
    grantRequestService: service,
    registryStore: registry,
    ...(options.withBudgetPreflight === false ? {} : { invocationsStore: invocations }),
    capabilityId: builtinId,
    now: clock.now,
    requestTtlMs: options.requestTtlMs ?? 60_000,
    approvalTimeoutMs: options.approvalTimeoutMs ?? 55_000,
    // R1 loopback owner routes are async (real HTTP round-trip). A 100ms poll interval leaves
    // room for the awaited allow + pump.runOnce() to finish before the next poll observes
    // "consumed" and the loop reads the ticket execution result (avoids OWNER_EXECUTION_PENDING).
    pollIntervalMs: options.pollIntervalMs ?? 100,
  });
  if (!loop) throw new Error("loop was not constructed");
  cleanups.push(() => { loop.dispose(); });
  return { db, clock, registry, invocations, grants, requestStore, service, ticketStore, pump, gateway, handler, builtinId, loop };
}

/**
 * R1: the owner decision services only accept a RouteContext branded by a real Node HTTP
 * exchange. `createRouteContext({req:{},res:{}})` can no longer self-sign the human-gate brand
 * (FORGED_OWNER_PEER), so every owner decision in this file goes through a real node:http
 * loopback server (127.0.0.1:0) whose request callback owns genuine IncomingMessage /
 * ServerResponse instances.
 */
async function withOwnerRoute<T>(
  fn: (rctx: ReturnType<typeof createRouteContext>) => T | Promise<T>,
  principalId = "human-owner-tool-loop-test",
): Promise<T> {
  const loop = await openOwnerRouteLoopback({ createRouteContext }, { principalId });
  try {
    return await loop.call(fn);
  } finally {
    await loop.close();
  }
}

async function allowTicket(env: Env, requestId: string) {
  return withOwnerRoute((rctx) => env.service.decideFromAuthenticatedOwnerRoute(rctx, requestId, "allow"));
}

async function denyTicket(env: Env, requestId: string) {
  return withOwnerRoute((rctx) => env.service.decideFromAuthenticatedOwnerRoute(rctx, requestId, "deny"));
}

async function cancelTicketByOwner(env: Env, requestId: string) {
  return withOwnerRoute((rctx) => env.service.cancelFromAuthenticatedOwnerRoute(rctx, requestId));
}

function invocationAudit(env: Env) {
  return env.invocations.listInvocations({ capabilityId: env.builtinId }).slice().reverse();
}

function auditPairs(env: Env): Array<[string, string]> {
  return invocationAudit(env).map((row) => [String(row.outcome), String(row.reasonCode)]);
}

interface ExecContextInput {
  readonly name?: unknown;
  readonly callId?: unknown;
  readonly arguments?: unknown;
  readonly agent?: unknown;
  readonly signal?: AbortSignal;
}

type PreDecision =
  | { readonly kind: "allow" }
  | { readonly kind: "deny"; readonly reason: string }
  | { readonly kind: "ask"; readonly reason?: string }
  | { readonly kind: "cancel" };

function agentOf(agentId = "agent-1", sessionId = "session-1") {
  return { id: agentId, session: { id: sessionId } };
}

function execOf(over: Partial<ExecContextInput> = {}): ExecContextInput {
  return {
    name: COMPANION_TOOL_LOOP_TOOL_NAME,
    callId: "call-1",
    arguments: {},
    agent: agentOf(),
    ...over,
  };
}

// ------------------------------------------------------------------------------------------------
// Tiny fake DSH AgentLoop/Tools harness (in-memory only; mirrors the real waterfall semantics).
// ------------------------------------------------------------------------------------------------

interface FakeToolCall { readonly id: string; readonly name: string; readonly args?: unknown }
type FakeStep =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "calls"; readonly calls: readonly FakeToolCall[] };

interface FakeRequest {
  readonly messages: ReadonlyArray<unknown>;
  readonly tools: ReadonlyArray<{ readonly name: string; readonly description: string; readonly parameters: unknown }>;
}

interface FakeToolResultRecord { readonly callId: string; readonly isError: boolean; readonly text: string }

class FakeDshToolLoop {
  readonly requests: FakeRequest[] = [];
  readonly toolResults: FakeToolResultRecord[] = [];
  readonly approvalCalls: Array<{ readonly callId: string }> = [];
  readonly preCalls: Array<{ readonly callId: string; readonly name: string }> = [];
  readonly rootTools = new Map<string, CompanionToolLoopToolDefinition>();
  readonly agent: { id: string; session: { id: string }; status: string };
  readonly visibleBeforeSetup: string[];
  visibleAfterSetup: string[] = [];
  decoyHandlerCalls = 0;
  private readonly steps: FakeStep[];
  private stepIndex = 0;
  private restriction: { allow?: readonly string[]; deny?: readonly string[] } | null = null;
  private readonly signal?: AbortSignal;
  private idle: Promise<{ finalText: string }> | null = null;

  constructor(loop: CompanionToolLoop, steps: FakeStep[], opts: { agentId?: string; sessionId?: string; signal?: AbortSignal } = {}) {
    this.steps = [...steps];
    this.signal = opts.signal;
    this.agent = { id: opts.agentId ?? "agent-1", session: { id: opts.sessionId ?? "session-1" }, status: "idle" };
    this.rootTools.set(loop.tool.name, loop.tool);
    this.rootTools.set("decoy_write_file", {
      name: "decoy_write_file",
      description: "hidden write decoy",
      parameters: { type: "object", properties: {} },
      output: { schema: {}, render: (_a, v) => [{ type: "text" as const, text: JSON.stringify(v) }] },
      execute: async () => { this.decoyHandlerCalls += 1; return { ok: true, output: {}, executedVia: "owner_grant" } as never; },
    });
    this.rootTools.set("decoy_network_fetch", {
      name: "decoy_network_fetch",
      description: "hidden egress decoy",
      parameters: { type: "object", properties: {} },
      output: { schema: {}, render: (_a, v) => [{ type: "text" as const, text: JSON.stringify(v) }] },
      execute: async () => { this.decoyHandlerCalls += 1; return { ok: true, output: {}, executedVia: "owner_grant" } as never; },
    });
    this.visibleBeforeSetup = [...this.rootTools.keys()];
    // DSH agent setup: the loop's only allowlist call.
    loop.restrictAgentTools({ tools: { restrict: (input: { allow?: readonly string[]; deny?: readonly string[] }) => { this.restriction = input; } } });
    this.visibleAfterSetup = this.visibleToolNames();
  }

  visibleToolNames(): string[] {
    const all = [...this.rootTools.keys()];
    if (!this.restriction) return all;
    if (this.restriction.allow) return all.filter((n) => this.restriction!.allow!.includes(n));
    if (this.restriction.deny) return all.filter((n) => !this.restriction!.deny!.includes(n));
    return all;
  }

  followup(text: string): Promise<{ finalText: string }> {
    this.agent.status = "running";
    const p = this.run(text).finally(() => { this.agent.status = "idle"; });
    this.idle = p;
    return p;
  }

  whenIdle(): Promise<{ finalText: string }> {
    return this.idle ?? Promise.resolve({ finalText: "" });
  }

  private preHandler: (e: unknown, n: () => Promise<PreDecision>) => Promise<PreDecision> = async () => ({ kind: "allow" });
  private approvalHandler: (r: unknown, n: () => Promise<string>) => Promise<string> = async () => "unavailable";

  mount(loop: CompanionToolLoop): this {
    this.preHandler = loop.preExecute as unknown as (e: unknown, n: () => Promise<PreDecision>) => Promise<PreDecision>;
    this.approvalHandler = loop.onApprovalRequest as unknown as (r: unknown, n: () => Promise<string>) => Promise<string>;
    return this;
  }

  private async run(text: string): Promise<{ finalText: string }> {
    const transcript: Array<Record<string, unknown>> = [
      { role: "user", content: [{ type: "text", text }] },
    ];
    let finalText = "";
    for (; this.stepIndex < this.steps.length; this.stepIndex += 1) {
      const step = this.steps[this.stepIndex]!;
      this.requests.push({
        messages: JSON.parse(JSON.stringify(transcript)) as unknown[],
        tools: this.visibleToolNames().map((n) => {
          const d = this.rootTools.get(n)!;
          return { name: d.name, description: d.description, parameters: d.parameters };
        }),
      });
      if (step.kind === "text") {
        transcript.push({ role: "assistant", content: [{ type: "text", text: step.text }] });
        finalText = step.text;
        this.stepIndex += 1;
        break;
      }
      transcript.push({
        role: "assistant",
        content: step.calls.map((c) => ({ type: "tool-call", id: c.id, name: c.name, arguments: JSON.stringify(c.args ?? {}) })),
      });
      for (const call of step.calls) {
        this.preCalls.push({ callId: call.id, name: call.name });
        const args = call.args ?? {};
        const decision = await this.preHandler({
          name: call.name, callId: call.id, arguments: args, agent: this.agent, signal: this.signal,
        }, async () => ({ kind: "allow" }));
        let isError = false;
        let textValue = "";
        if (decision.kind === "deny") {
          isError = true; textValue = `Error: ${decision.reason}`;
        } else if (decision.kind === "cancel") {
          isError = true; textValue = "Error: CANCELLED";
        } else {
          let allowedToExecute = decision.kind === "allow";
          if (decision.kind === "ask") {
            this.approvalCalls.push({ callId: call.id });
            const outcome = await this.approvalHandler({
              toolName: call.name, callId: call.id, agent: this.agent, reason: decision.reason, signal: this.signal,
            }, async () => "unavailable");
            allowedToExecute = outcome === "allowed-once";
            if (!allowedToExecute) { isError = true; textValue = `Error: ${outcome}`; }
          }
          if (allowedToExecute) {
            const def = this.rootTools.get(call.name);
            if (!def) { isError = true; textValue = "Error: TOOL_NOT_FOUND"; }
            else {
              try {
                const value = await def.execute(args, { name: call.name, callId: call.id, arguments: args, agent: this.agent, signal: this.signal });
                const rendered = def.output.render(args, value);
                textValue = rendered.length > 0 ? rendered[0]!.text : JSON.stringify(value);
              } catch (error) {
                isError = true;
                textValue = `Error: ${error instanceof Error ? error.message : String(error)}`;
              }
            }
          }
        }
        this.toolResults.push({ callId: call.id, isError, text: textValue });
        transcript.push({
          role: "tool", toolCallId: call.id, isError,
          content: [{ type: "text", text: textValue }], source: { kind: "tool", callId: call.id },
        });
      }
    }
    return { finalText };
  }
}

/** Construct a mounted fake loop for an env (mount is separate so tests can inspect visibility first). */
function makeKernel(env: Env, steps: FakeStep[], opts: { agentId?: string; sessionId?: string; signal?: AbortSignal } = {}): FakeDshToolLoop {
  return new FakeDshToolLoop(env.loop, steps, opts).mount(env.loop);
}

/** Wait for the one pending approval, then let the owner allow it. Used by several e2e tests. */
async function allowPending(env: Env) {
  await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
  const pending = env.loop.listPendingApprovals()[0]!;
  expect((await allowTicket(env, pending.requestId)).ok).toBe(true);
  await env.pump.runOnce();
  return pending;
}

// ------------------------------------------------------------------------------------------------
// G: default-off gate and construction
// ------------------------------------------------------------------------------------------------

describe("CompanionToolLoop — default-off gate & construction", () => {
  it("G01 默认关闭：enabled 缺省、false 或非布尔 true 的值一律返回 null", () => {
    expect(createCompanionToolLoop(undefined)).toBeNull();
    expect(createCompanionToolLoop(null)).toBeNull();
    for (const enabled of [undefined, false, 0, 1, "true", null, {}, []]) {
      expect(createCompanionToolLoop({ enabled } as never)).toBeNull();
    }
  });

  it("G02 enabled=true 才构造；构造只读、不写 grant/request/invocation、不调 handler", () => {
    const env = makeEnv();
    expect(env.loop).toBeInstanceOf(CompanionToolLoop);
    expect(env.loop.capabilityId).toBe(env.builtinId);
    expect(env.loop.scope).toBe(COMPANION_TOOL_LOOP_SCOPE);
    expect(rowCount(env.db, "sf_companion_capability_grant_requests")).toBe(0);
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
    expect(rowCount(env.db, "sf_companion_capability_invocations")).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
    expect(env.loop.pendingApprovalCount()).toBe(0);
  });

  it("G03 只接受 builtin system_status：未知 id 或其他能力 manifest 一律 TypeError", () => {
    const env = makeEnv();
    const base = {
      enabled: true, gateway: env.gateway, grantRequestService: env.service,
      registryStore: env.registry, invocationsStore: env.invocations, now: env.clock.now,
    };
    expect(() => createCompanionToolLoop({ ...base, capabilityId: "cp_missing" } as never)).toThrow(/not registered|builtin/i);
    const other = env.registry.registerCapability({
      sourceId: "fixture.other", toolName: "other_read", displayName: "其他", description: "not system status",
      source: "plugin", sourceRef: "fixture://other", riskClass: "read", effectKind: "none_read",
      idempotent: true, toolProvider: "host_gateway", inputSchema: { type: "object", properties: {} },
      productionReady: true, enabled: true,
    });
    if (!other.ok) throw new Error(other.code);
    expect(() => createCompanionToolLoop({ ...base, capabilityId: other.data.id } as never)).toThrow(/builtin/i);
    expect(() => createCompanionToolLoop({ ...base, enabled: true, gateway: null } as never)).toThrow(TypeError);
    expect(() => createCompanionToolLoop({ ...base, enabled: true, grantRequestService: null } as never)).toThrow(TypeError);
    expect(() => createCompanionToolLoop({ ...base, enabled: true, requestTtlMs: 0 } as never)).toThrow(TypeError);
  });

  it("G04 默认 capabilityId 可省略：从 registry 的 builtin manifest 解析", () => {
    const env = makeEnv();
    const loop2 = createCompanionToolLoop({
      enabled: true, gateway: env.gateway, grantRequestService: env.service, registryStore: env.registry, now: env.clock.now,
    });
    expect(loop2).not.toBeNull();
    expect(loop2!.capabilityId).toBe(env.builtinId);
    loop2!.dispose();
  });

  it("G05 install helper 只注册一个工具 + tools/pre-execute + approval/request 两个钩子，disposer 可逆", () => {
    const env = makeEnv();
    const registered: string[] = [];
    const events: string[] = [];
    const dispose = installCompanionToolLoop(env.loop, {
      tools: { register: (tool) => { registered.push(tool.name); return () => undefined; } },
      on: (event) => { events.push(event); return () => undefined; },
    });
    expect(registered).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
    expect(events).toEqual(["tools/pre-execute", "approval/request"]);
    dispose();
    expect(env.loop.getDiagnostics().pendingApprovals).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------
// T: the one model-facing tool definition
// ------------------------------------------------------------------------------------------------

describe("CompanionToolLoop — 唯一模型工具 superfish_system_status", () => {
  it("T01 工具名/描述/参数 schema 固定：唯一名字，空对象（DSH value schema）", () => {
    const env = makeEnv();
    expect(env.loop.tool.name).toBe(COMPANION_TOOL_LOOP_TOOL_NAME);
    expect(env.loop.tool.parameters).toEqual({});
    expect(env.loop.tool.description).toContain("SuperFish");
    expect(env.loop.tool.output.schema).toMatchObject({ type: "object", additionalProperties: false });
    expect(isCompanionToolLoopEmptyArgs({})).toBe(true);
    expect(isCompanionToolLoopEmptyArgs({ capabilityId: "x" })).toBe(false);
  });

  it("T02 render 返回 JSON 文本；成功值形状 {ok,output,executedVia} 仅含安全字段", () => {
    const env = makeEnv();
    const value: CompanionToolLoopToolValue = {
      ok: true,
      output: { service: "superfish", companion: "online", readOnly: true },
      executedVia: "owner_grant",
    };
    expect(env.loop.tool.output.render({}, value)).toEqual([{ type: "text", text: JSON.stringify(value) }]);
    expect(Object.keys(value)).toEqual(["ok", "output", "executedVia"]);
  });

  it("T03 execute 拒绝任何模型参数（capabilityId/scope/grantId/ownerConfirmed 等）→ UNEXPECTED_TOOL_ARGUMENTS，零调用", async () => {
    const env = makeEnv();
    for (const args of [{ capabilityId: env.builtinId }, { scope: "global:read" }, { grantId: "grt_x" }, { ownerConfirmed: true }, { x: 1 }]) {
      await expect(env.loop.tool.execute(args, execOf())).rejects.toThrow(COMPANION_TOOL_LOOP_ERROR_CODES.UNEXPECTED_TOOL_ARGUMENTS);
    }
    expect(env.handler).not.toHaveBeenCalled();
    expect(rowCount(env.db, "sf_companion_capability_invocations")).toBe(0);
    expect(rowCount(env.db, "sf_companion_capability_grant_requests")).toBe(0);
  });

  it("T04 未先走审批就 execute → OWNER_GRANT_REQUEST_MISSING，零 gateway/handler 调用", async () => {
    const env = makeEnv();
    await expect(env.loop.tool.execute({}, execOf({ callId: "call-never-approved" }))).rejects.toThrow(
      COMPANION_TOOL_LOOP_ERROR_CODES.OWNER_GRANT_REQUEST_MISSING,
    );
    expect(env.handler).not.toHaveBeenCalled();
    expect(rowCount(env.db, "sf_companion_capability_invocations")).toBe(0);
  });

  it("T05 execute 名不符 → TOOL_NAME_MISMATCH；无 agent/callId → NO_AGENT", async () => {
    const env = makeEnv();
    await expect(env.loop.tool.execute({}, execOf({ name: "decoy_write_file" }))).rejects.toThrow(COMPANION_TOOL_LOOP_ERROR_CODES.TOOL_NAME_MISMATCH);
    await expect(env.loop.tool.execute({}, execOf({ agent: undefined }))).rejects.toThrow(COMPANION_TOOL_LOOP_ERROR_CODES.NO_AGENT);
    await expect(env.loop.tool.execute({}, execOf({ callId: "" }))).rejects.toThrow(COMPANION_TOOL_LOOP_ERROR_CODES.NO_AGENT);
  });

  it("T06 缺省 arguments（undefined）视同空对象；null/数组/字符串不是空对象", () => {
    expect(isCompanionToolLoopEmptyArgs(undefined)).toBe(false);
    expect(isCompanionToolLoopEmptyArgs(null)).toBe(false);
    expect(isCompanionToolLoopEmptyArgs([])).toBe(false);
    expect(isCompanionToolLoopEmptyArgs("{}")).toBe(false);
    expect(isCompanionToolLoopEmptyArgs(Object.create(null))).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------
// P: tools/pre-execute policy gate
// ------------------------------------------------------------------------------------------------

describe("CompanionToolLoop — tools/pre-execute policy gate", () => {
  it("P01 非 allowlist 工具名 → deny TOOL_NOT_ALLOWED（不读 policy）", async () => {
    const env = makeEnv();
    const decision = await env.loop.preExecute(execOf({ name: "decoy_write_file" }));
    expect(decision).toEqual({ kind: "deny", reason: COMPANION_TOOL_LOOP_ERROR_CODES.TOOL_NOT_ALLOWED });
    expect(env.loop.pendingApprovalCount()).toBe(0);
  });

  it("P02 非空参数 → deny UNEXPECTED_TOOL_ARGUMENTS（模型不能注入 capabilityId/scope/ownerConfirmed）", async () => {
    const env = makeEnv();
    for (const args of [{ capabilityId: "cp_any" }, { scope: "global:read" }, { ownerConfirmed: true }, { junk: 1 }]) {
      expect(await env.loop.preExecute(execOf({ arguments: args }))).toEqual({
        kind: "deny", reason: COMPANION_TOOL_LOOP_ERROR_CODES.UNEXPECTED_TOOL_ARGUMENTS,
      });
    }
    expect(env.loop.pendingApprovalCount()).toBe(0);
  });

  it("P03 无 agent → deny NO_AGENT", async () => {
    const env = makeEnv();
    expect(await env.loop.preExecute(execOf({ agent: undefined }))).toEqual({
      kind: "deny", reason: COMPANION_TOOL_LOOP_ERROR_CODES.NO_AGENT,
    });
  });

  it("P04 policy deny（enabled=false）→ deny CAPABILITY_POLICY_DENIED:*，零 request/grant/handler", async () => {
    const env = makeEnv({ enabled: false });
    const decision = await env.loop.preExecute(execOf());
    expect(decision.kind).toBe("deny");
    if (decision.kind === "deny") expect(decision.reason).toMatch(/^CAPABILITY_POLICY_DENIED:/);
    expect(rowCount(env.db, "sf_companion_capability_grant_requests")).toBe(0);
    expect(rowCount(env.db, "sf_companion_capability_invocations")).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
  });

  it("P05 owner_confirm → {kind:'ask', reason:...}；此时零 request、零 grant", async () => {
    const env = makeEnv();
    expect(await env.loop.preExecute(execOf())).toEqual({ kind: "ask", reason: COMPANION_TOOL_LOOP_ASK_REASON });
    expect(env.loop.pendingApprovalCount()).toBe(0);
    expect(rowCount(env.db, "sf_companion_capability_grant_requests")).toBe(0);
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
  });

  it("P06 auto_allowed → {kind:'allow'}（allowAuto=true 不询问主人）", async () => {
    const env = makeEnv({ allowAuto: true });
    expect(await env.loop.preExecute(execOf())).toMatchObject({ kind: "allow", allowPolicy: true });
    expect(env.loop.pendingApprovalCount()).toBe(0);
  });

  it("P07 预算预检：已执行数达到上限 → 事前 deny CAPABILITY_BUDGET_EXCEEDED，不向主人发新 request", async () => {
    const env = makeEnv({ budget: { maxCallsPerWindow: 1, windowSeconds: 60 } });
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-p07-1", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "P07_FIRST" },
    ], { sessionId: "sess-p07" });
    const firstTurn = kernel.followup("first");
    await allowPending(env);
    expect((await firstTurn).finalText).toBe("P07_FIRST");
    expect(env.handler).toHaveBeenCalledTimes(1);
    const before = rowCount(env.db, "sf_companion_capability_grant_requests");
    expect(await env.loop.preExecute(execOf({ callId: "call-p07-2" }))).toEqual({
      kind: "deny", reason: COMPANION_TOOL_LOOP_ERROR_CODES.CAPABILITY_BUDGET_EXCEEDED,
    });
    expect(rowCount(env.db, "sf_companion_capability_grant_requests")).toBe(before);
  });

  it("P08 缺 invocation store 时不做预算预检（Gateway 兜底仍会拒绝）；preExecute 永远不读模型参数", async () => {
    const env = makeEnv({ allowAuto: true, withBudgetPreflight: false });
    expect(await env.loop.preExecute(execOf({ arguments: { scope: "anything" } }))).toEqual({
      kind: "deny", reason: COMPANION_TOOL_LOOP_ERROR_CODES.UNEXPECTED_TOOL_ARGUMENTS,
    });
    expect(await env.loop.preExecute(execOf())).toMatchObject({ kind: "allow", allowPolicy: true });
  });
});

// ------------------------------------------------------------------------------------------------
// A: approval/request bridge
// ------------------------------------------------------------------------------------------------

describe("CompanionToolLoop — approval/request 桥（owner grant request 账本）", () => {
  it("A01 非本工具/无 callId 的 approval/request 调 next() 原样返回；不提交 request", async () => {
    const env = makeEnv();
    let nextCalls = 0;
    const result = await env.loop.onApprovalRequest({ toolName: "other_tool", callId: "c1" }, async () => { nextCalls += 1; return "unavailable"; });
    expect(result).toBe("unavailable");
    expect(nextCalls).toBe(1);
    expect(await env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME }, undefined)).toBe("unavailable");
    expect(rowCount(env.db, "sf_companion_capability_grant_requests")).toBe(0);
  });

  it("A02 缺 agent 身份或 callId → unavailable；零写入", async () => {
    const env = makeEnv();
    expect(await env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "c1" })).toBe("unavailable");
    expect(await env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "c1", agent: { id: "a" } })).toBe("unavailable");
    expect(await env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "", agent: agentOf() })).toBe("unavailable");
    expect(rowCount(env.db, "sf_companion_capability_grant_requests")).toBe(0);
  });

  it("A03 首次 onApprovalRequest 只提交 1 条 pending request；未决定前零 grant/handler/invocation", async () => {
    const env = makeEnv();
    const p = env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-a03", agent: agentOf("agent-a03", "sess-a03") });
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    const pending = env.loop.listPendingApprovals()[0]!;
    expect(pending.callId).toBe("call-a03");
    expect(pending.agentId).toBe("agent-a03");
    expect(pending.sessionId).toBe("sess-a03");
    const view = env.service.get(pending.requestId)!;
    expect(view.state).toBe("pending");
    expect(view.capabilityId).toBe(env.builtinId);
    expect(view.scope).toBe("global:read");
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
    expect(rowCount(env.db, "sf_companion_capability_invocations")).toBe(0);
    expect(env.loop.getDiagnostics().approvalRequests).toBe(1);
    expect(JSON.stringify(env.loop.listPendingApprovals())).not.toContain("grt_");
    expect((await allowTicket(env, pending.requestId)).ok).toBe(true);
    await expect(p).resolves.toBe("allowed-once");
  });

  it("A04 owner allow → onApprovalRequest 解析 allowed-once；ticket consumed + command queued；无 invocation 无 handler", async () => {
    const env = makeEnv();
    const p = env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-a04", agent: agentOf() });
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    const pending = env.loop.listPendingApprovals()[0]!;
    expect((await allowTicket(env, pending.requestId)).ok).toBe(true);
    await expect(p).resolves.toBe("allowed-once");
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
    expect(rowCount(env.db, "sf_capability_execution_commands")).toBe(1);
    expect(rowCount(env.db, "sf_companion_capability_invocations")).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
  });

  it("A05 owner deny → rejected；request denied；零 grant/零 handler", async () => {
    const env = makeEnv();
    const p = env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-a05", agent: agentOf() });
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    const pending = env.loop.listPendingApprovals()[0]!;
    expect(expectOk(await denyTicket(env, pending.requestId)).state).toBe("denied");
    await expect(p).resolves.toBe("rejected");
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
  });

  it("A06 owner cancelAsOwner → cancelled；零 grant", async () => {
    const env = makeEnv();
    const p = env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-a06", agent: agentOf() });
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    const pending = env.loop.listPendingApprovals()[0]!;
    expect(expectOk(await cancelTicketByOwner(env, pending.requestId)).state).toBe("cancelled");
    await expect(p).resolves.toBe("cancelled");
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
  });

  it("A07 请求过期（clock 走入 expiresAt）→ cancelled，request expired，零 grant", async () => {
    const env = makeEnv({ requestTtlMs: 1_000 });
    const p = env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-a07", agent: agentOf() });
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    const pending = env.loop.listPendingApprovals()[0]!;
    env.clock.advance(1_000);
    await expect(p).resolves.toBe("cancelled");
    expect(env.service.get(pending.requestId)!.state).toBe("expired");
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
    expect(env.loop.getDiagnostics().approvalTimeouts).toBeGreaterThanOrEqual(1);
  });

  it("A08 AbortSignal → service.cancel → cancelled；零 grant", async () => {
    const env = makeEnv();
    const controller = new AbortController();
    const p = env.loop.onApprovalRequest({
      toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-a08", agent: agentOf(), signal: controller.signal,
    });
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    controller.abort();
    await expect(p).resolves.toBe("cancelled");
    expect(env.service.listPending({ state: "cancelled" }).data!.items.length).toBe(1);
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
    expect(env.loop.getDiagnostics().approvalCancellations).toBe(1);
  });

  it("A09 approvalTimeoutMs 到点 → cancelled 且票据同步关为 APPROVAL_TIMEOUT，迟到 allow 被拒（O2 防僵尸执行）", async () => {
    const env = makeEnv({ approvalTimeoutMs: 30 });
    const p = env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-a09", agent: agentOf() });
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    const pending = env.loop.listPendingApprovals()[0]!;
    await expect(p).resolves.toBe("cancelled");
    // O2 新语义：本地等待窗口到点即把仍 pending 的票据关为 APPROVAL_TIMEOUT（runtime），
    // 不留「模型已收到 cancelled 但 owner 还能点批准」的僵尸窗口。
    const closed = env.ticketStore.get(pending.requestId)!;
    expect(closed.status).toBe("expired");
    expect(closed.closeReason).toBe("APPROVAL_TIMEOUT");
    expect(closed.closedByKind).toBe("runtime");
    expect(closed.humanActorId).toBeNull();
    expect(env.service.listPending({ state: "pending" }).data!.items.length).toBe(0);
    expect((await allowTicket(env, pending.requestId)).ok).toBe(false);
    expect(env.handler).not.toHaveBeenCalled();
    expect(env.loop.getDiagnostics().approvalTimeouts).toBeGreaterThanOrEqual(1);
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
  });

  it("A10 同 callId 重放 → rejected（CALL_ID_REPLAYED 语义），不新建 request", async () => {
    const env = makeEnv();
    const p = env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-a10", agent: agentOf() });
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    const pending = env.loop.listPendingApprovals()[0]!;
    expect((await allowTicket(env, pending.requestId)).ok).toBe(true);
    await expect(p).resolves.toBe("allowed-once");
    expect(await env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-a10", agent: agentOf() })).toBe("rejected");
    expect(rowCount(env.db, "sf_capability_approval_tickets")).toBe(1);
    expect(env.loop.getDiagnostics().replayRejections).toBeGreaterThanOrEqual(1);
  });

  it("A11 dispose 让等待中的 approval 得 unavailable，pending 清零", async () => {
    const env = makeEnv();
    const p = env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-a11", agent: agentOf() });
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    env.loop.dispose();
    await expect(p).resolves.toBe("unavailable");
    expect(env.loop.pendingApprovalCount()).toBe(0);
    expect(await env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-a11b", agent: agentOf() })).toBe("unavailable");
  });
});

// ------------------------------------------------------------------------------------------------
// E: end-to-end fake-LLM loop through the fake DSH AgentLoop/Tools harness
// ------------------------------------------------------------------------------------------------

describe("CompanionToolLoop — fake LLM 端到端（fake DSH AgentLoop/Tools）", () => {
  it("E01 owner-confirm 全链：tool-call → ask → owner allow → grant → Gateway.executeWithOwnerGrant → tool result → final", async () => {
    const env = makeEnv();
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-e01", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "E01_OWNER_FINAL_OK" },
    ], { sessionId: "sess-e01" });

    expect(kernel.visibleAfterSetup).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
    expect(kernel.visibleBeforeSetup).toEqual(expect.arrayContaining(["decoy_write_file", "decoy_network_fetch"]));

    const turn = kernel.followup("请调用 superfish_system_status 一次，然后回答 E01_OWNER_FINAL_OK");
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    const pending = env.loop.listPendingApprovals()[0]!;
    expect(pending.callId).toBe("call-e01");
    expect(env.handler).not.toHaveBeenCalled();
    expect(rowCount(env.db, "sf_companion_capability_invocations")).toBe(0);
    expect((await allowTicket(env, pending.requestId)).ok).toBe(true);
    await env.pump.runOnce();

    const out = await turn;
    expect(out.finalText).toBe("E01_OWNER_FINAL_OK");
    expect(kernel.requests.length).toBe(2);
    expect(kernel.requests[0]!.tools.map((t) => t.name)).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
    expect(kernel.requests[1]!.tools.map((t) => t.name)).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
    expect(kernel.toolResults.length).toBe(1);
    expect(kernel.toolResults[0]!.isError).toBe(false);
    expect(JSON.parse(kernel.toolResults[0]!.text)).toEqual({
      ok: true,
      output: { service: "superfish", companion: "online", readOnly: true },
      executedVia: "owner_grant",
    });
    expect(env.handler).toHaveBeenCalledTimes(1);
    expect(auditPairs(env)).toEqual([["started", "OWNER_GRANT"], ["executed", "OWNER_GRANT"]]);
    expect(env.service.get(pending.requestId)!.state).toBe("consumed");
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
  });

  it("E02 owner deny：approval/decided rejected → tool result isError → 模型收尾 final；零 Gateway/零 handler", async () => {
    const env = makeEnv();
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-e02", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "E02_DENIED_FINAL_OK" },
    ]);
    const turn = kernel.followup("try");
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    const pending = env.loop.listPendingApprovals()[0]!;
    expectOk(await denyTicket(env, pending.requestId));
    expect((await turn).finalText).toBe("E02_DENIED_FINAL_OK");
    expect(kernel.toolResults[0]!.isError).toBe(true);
    expect(kernel.toolResults[0]!.text).toContain("rejected");
    expect(env.handler).not.toHaveBeenCalled();
    expect(rowCount(env.db, "sf_companion_capability_invocations")).toBe(0);
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
  });

  it("E03 超时：request TTL 到点 → cancelled → tool isError → final；零 handler", async () => {
    const env = makeEnv({ requestTtlMs: 200 });
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-e03", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "E03_TIMEOUT_FINAL_OK" },
    ]);
    const turn = kernel.followup("try");
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    env.clock.advance(200);
    expect((await turn).finalText).toBe("E03_TIMEOUT_FINAL_OK");
    expect(kernel.toolResults[0]!.isError).toBe(true);
    expect(kernel.toolResults[0]!.text).toContain("cancelled");
    expect(env.handler).not.toHaveBeenCalled();
    expect(rowCount(env.db, "sf_companion_capability_invocations")).toBe(0);
  });

  it("E04 取消：审批挂起时 AbortSignal → cancelled → tool isError → final；零 handler", async () => {
    const env = makeEnv();
    const controller = new AbortController();
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-e04", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "E04_CANCEL_FINAL_OK" },
    ], { signal: controller.signal });
    const turn = kernel.followup("try");
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    controller.abort();
    expect((await turn).finalText).toBe("E04_CANCEL_FINAL_OK");
    expect(kernel.toolResults[0]!.isError).toBe(true);
    expect(env.handler).not.toHaveBeenCalled();
    expect(rowCount(env.db, "sf_companion_capability_invocations")).toBe(0);
  });

  it("E05 allowAuto=true auto path：pre-execute allow → gateway.execute → AUTO_ALLOWED → final", async () => {
    const env = makeEnv({ allowAuto: true });
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-e05", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "E05_AUTO_FINAL_OK" },
    ]);
    const out = await kernel.followup("try");
    expect(out.finalText).toBe("E05_AUTO_FINAL_OK");
    expect(kernel.approvalCalls.length).toBe(0);
    expect(kernel.toolResults[0]!.isError).toBe(false);
    expect(JSON.parse(kernel.toolResults[0]!.text)).toMatchObject({ ok: true, executedVia: "auto_allowed" });
    expect(env.handler).toHaveBeenCalledTimes(1);
    expect(auditPairs(env)).toEqual([["started", "AUTO_ALLOWED"], ["executed", "AUTO_ALLOWED"]]);
    expect(rowCount(env.db, "sf_companion_capability_grants")).toBe(0);
  });

  it("E06 tools.restrict allowlist：只有 system_status 可见；强行调用 decoy → TOOL_NOT_ALLOWED，decoy handler 0", async () => {
    const env = makeEnv();
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-e06", name: "decoy_write_file", args: {} }] },
      { kind: "text", text: "E06_RESTRICT_FINAL_OK" },
    ]);
    expect(kernel.visibleAfterSetup).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
    const out = await kernel.followup("try");
    expect(kernel.requests[0]!.tools.map((t) => t.name)).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
    expect(out.finalText).toBe("E06_RESTRICT_FINAL_OK");
    expect(kernel.toolResults[0]!.isError).toBe(true);
    expect(kernel.toolResults[0]!.text).toContain(COMPANION_TOOL_LOOP_ERROR_CODES.TOOL_NOT_ALLOWED);
    expect(kernel.decoyHandlerCalls).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
  });

  it("E07 模型伪造 capabilityId/scope/ownerConfirmed 参数 → pre-execute UNEXPECTED_TOOL_ARGUMENTS，零 request/handler", async () => {
    const env = makeEnv();
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-e07", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: { capabilityId: env.builtinId, scope: "global:read", ownerConfirmed: true } }] },
      { kind: "text", text: "E07_ARGS_FINAL_OK" },
    ]);
    const out = await kernel.followup("try");
    expect(out.finalText).toBe("E07_ARGS_FINAL_OK");
    expect(kernel.toolResults[0]!.isError).toBe(true);
    expect(kernel.toolResults[0]!.text).toContain(COMPANION_TOOL_LOOP_ERROR_CODES.UNEXPECTED_TOOL_ARGUMENTS);
    expect(env.loop.pendingApprovalCount()).toBe(0);
    expect(rowCount(env.db, "sf_companion_capability_grant_requests")).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
  });

  it("E08 未知工具名 → TOOL_NOT_ALLOWED → tool isError → final；无 handler", async () => {
    const env = makeEnv();
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-e08", name: "superfish_unknown_tool", args: {} }] },
      { kind: "text", text: "E08_UNKNOWN_FINAL_OK" },
    ]);
    const out = await kernel.followup("try");
    expect(out.finalText).toBe("E08_UNKNOWN_FINAL_OK");
    expect(kernel.toolResults[0]!.isError).toBe(true);
    expect(kernel.toolResults[0]!.text).toContain("TOOL_NOT_ALLOWED");
    expect(env.handler).not.toHaveBeenCalled();
  });

  it("E09 正常两段模型请求：第一次只看得到唯一工具，第二次带 assistant tool-call 与 role=tool 的 canonical 结果", async () => {
    const env = makeEnv();
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-e09", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "E09_FINAL" },
    ]);
    const turn = kernel.followup("prompt");
    await allowPending(env);
    await turn;
    const first = kernel.requests[0]!.messages as any[];
    const second = kernel.requests[1]!.messages as any[];
    expect(first.map((m) => m.role)).toEqual(["user"]);
    expect(second.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(second[1].content[0]).toMatchObject({ type: "tool-call", id: "call-e09", name: COMPANION_TOOL_LOOP_TOOL_NAME });
    expect(second[2].toolCallId).toBe("call-e09");
    expect(second[2].isError).toBe(false);
    expect(JSON.parse(second[2].content[0].text).output).toEqual({ service: "superfish", companion: "online", readOnly: true });
  });
});

// ------------------------------------------------------------------------------------------------
// B/R: budget and replay at the gateway boundary
// ------------------------------------------------------------------------------------------------

describe("CompanionToolLoop — budget 与 replay", () => {
  it("B01 无预检时 Gateway 预算兜底：第二次 owner allow 后 CAPABILITY_BUDGET_EXCEEDED，写 budget_exceeded 审计，handler 仍 1", async () => {
    const env = makeEnv({ budget: { maxCallsPerWindow: 1, windowSeconds: 60 }, withBudgetPreflight: false });
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-b01-1", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "B01_FIRST" },
      { kind: "calls", calls: [{ id: "call-b01-2", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "B01_BUDGET_FINAL_OK" },
    ], { sessionId: "sess-b01" });
    const first = kernel.followup("first");
    await allowPending(env);
    expect((await first).finalText).toBe("B01_FIRST");
    expect(env.handler).toHaveBeenCalledTimes(1);

    const second = kernel.followup("second");
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    const pending = env.loop.listPendingApprovals()[0]!;
    expect((await allowTicket(env, pending.requestId)).ok).toBe(true);
    await env.pump.runOnce();
    const out = await second;
    expect(out.finalText).toBe("B01_BUDGET_FINAL_OK");
    expect(kernel.toolResults[1]!.isError).toBe(true);
    expect(kernel.toolResults[1]!.text).toContain("CAPABILITY_BUDGET_EXCEEDED");
    expect(env.handler).toHaveBeenCalledTimes(1);
    const pairs = auditPairs(env);
    expect(pairs).toEqual([
      ["started", "OWNER_GRANT"], ["executed", "OWNER_GRANT"], ["budget_exceeded", "BUDGET_EXCEEDED"],
    ]);
  });

  it("B02 同 callId 成功后直接再 execute → CALL_ID_REPLAYED；handler 仍 1、审计仍 2 行", async () => {
    const env = makeEnv();
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-b02", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "B02_FINAL" },
    ]);
    const turn = kernel.followup("first");
    await allowPending(env);
    expect((await turn).finalText).toBe("B02_FINAL");
    await expect(env.loop.tool.execute({}, execOf({ callId: "call-b02" }))).rejects.toThrow(COMPANION_TOOL_LOOP_ERROR_CODES.CALL_ID_REPLAYED);
    expect(env.handler).toHaveBeenCalledTimes(1);
    expect(auditPairs(env)).toEqual([["started", "OWNER_GRANT"], ["executed", "OWNER_GRANT"]]);
  });

  it("B03 已 consumed 的 request 再 redeemForToolCall → GRANT_REQUEST_NOT_PENDING（不会二次执行）", async () => {
    const env = makeEnv();
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-b03", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "B03_FINAL" },
    ]);
    const turn = kernel.followup("first");
    await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(1));
    const pending = env.loop.listPendingApprovals()[0]!;
    expect((await allowTicket(env, pending.requestId)).ok).toBe(true);
    await env.pump.runOnce();
    await turn;
    const again = await env.service.redeemForToolCall(pending.requestId, {
      capabilityId: env.builtinId, scope: "global:read", callId: "call-b03", agentId: "agent-1", sessionId: "session-1",
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("GRANT_REQUEST_UNSUPPORTED");
    expect(env.handler).toHaveBeenCalledTimes(1);
  });

  it("B04 同一 grant 在 Gateway 只能核销一次：第二次 GRANT_ALREADY_CONSUMED，handler 仍 1", async () => {
    const env = makeEnv({ allowAuto: true });
    // Create a grant directly through the real store (same owner/db) to exercise the gateway boundary.
    const issued = env.grants.issue({ capabilityId: env.builtinId, scope: "global:read", callId: "call-b04", agentId: "agent-1", sessionId: "session-b04", now: env.clock.now() });
    if (!issued.ok) throw new Error(issued.code);
    const first = await env.gateway.executeWithOwnerGrant(env.builtinId, { scope: "global:read", grantId: issued.data.grantId, callId: "call-b04", agentId: "agent-1", sessionId: "session-b04", now: env.clock.now() });
    expect(first.ok).toBe(true);
    const second = await env.gateway.executeWithOwnerGrant(env.builtinId, { scope: "global:read", grantId: issued.data.grantId, callId: "call-b04", agentId: "agent-1", sessionId: "session-b04", now: env.clock.now() });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe("GRANT_ALREADY_CONSUMED");
    expect(env.handler).toHaveBeenCalledTimes(1);
  });

  it("B05 已成功 callId 再走 onApprovalRequest → 直接 rejected，不新发 request", async () => {
    const env = makeEnv();
    const kernel = makeKernel(env, [
      { kind: "calls", calls: [{ id: "call-b05", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "B05_FINAL" },
    ]);
    const turn = kernel.followup("x");
    await allowPending(env);
    await turn;
    const before = rowCount(env.db, "sf_companion_capability_grant_requests");
    expect(await env.loop.onApprovalRequest({ toolName: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "call-b05", agent: agentOf() })).toBe("rejected");
    expect(rowCount(env.db, "sf_companion_capability_grant_requests")).toBe(before);
  });
});
