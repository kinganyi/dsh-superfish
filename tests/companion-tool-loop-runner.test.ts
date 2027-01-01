/**
 * Phase II P3 接续 — Companion tool-loop host runner (isolated fake-LLM E2E tests).
 *
 * The DSH AgentRegistry / agentCtx / sessionController in this file is an in-memory fake that
 * mirrors the documented DSH surface used by the runner: agents.create(options) →
 * setup(agentCtx, agent) with agentCtx.tools.restrict / register / on(...) / systemPrompt.section,
 * then sessionController.prompt(...) → sessionController.wait(...) → output.records. No real
 * DSH package, network, provider, profile or production DB is loaded. Every SQLite database
 * is `:memory:`.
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
  COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
  registerCompanionBuiltinCapabilities,
} from "../src/app/companion-capability-builtin.ts";
import {
  COMPANION_TOOL_LOOP_DEFAULT_APPROVAL_TIMEOUT_MS,
  COMPANION_TOOL_LOOP_DEFAULT_REQUEST_TTL_MS,
  COMPANION_TOOL_LOOP_SCOPE,
  COMPANION_TOOL_LOOP_TOOL_NAME,
  createCompanionToolLoop,
  type CompanionToolLoop,
  type CompanionToolLoopToolDefinition,
} from "../src/app/companion-tool-loop.ts";
import {
  COMPANION_TOOL_LOOP_RUNNER_DEFAULT_TURN_TIMEOUT_MS,
  COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES,
  COMPANION_TOOL_LOOP_RUNNER_MAX_TURN_TIMEOUT_MS,
  COMPANION_TOOL_LOOP_RUNNER_SYSTEM_PROMPT_SECTION,
  CompanionToolLoopRunner,
  createCompanionToolLoopRunner,
  guardCompanionToolLoopPreDecision,
  type CompanionToolLoopRunnerAgentCtxLike,
  type CompanionToolLoopRunnerAgentHandleLike,
  type CompanionToolLoopRunnerAgentLike,
  type CompanionToolLoopRunnerAgentsLike,
  type CompanionToolLoopRunnerCreateAgentOptions,
  type CompanionToolLoopRunnerSessionEventLike,
  type CompanionToolLoopRunnerSessionControllerLike,
  type CompanionToolLoopRunnerSessionPromptRequest,
  type CompanionToolLoopRunnerSessionWaitRequest,
  type CompanionToolLoopRunnerSessionWaitValue,
} from "../src/host/companion-tool-loop-runner.ts";

const OWNER = "owner-tool-loop-runner-test";
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function expectOk<T>(r: { ok: true; data: T } | { ok: false; code: string }): T {
  if (!r.ok) throw new Error(`expected ok, got ${r.code}`);
  return r.data;
}

interface EnvOptions {
  readonly configure?: boolean;
  readonly allowAuto?: boolean;
  readonly allowedScopes?: readonly string[];
  readonly budget?: { readonly maxCallsPerWindow: number; readonly windowSeconds: number } | null;
  readonly approvalTimeoutMs?: number;
  readonly requestTtlMs?: number;
  readonly withBudgetPreflight?: boolean;
  readonly pollIntervalMs?: number;
}

interface Env {
  readonly db: SqlDatabase;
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
  const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER });
  const registered = registerCompanionBuiltinCapabilities(registry);
  if (!registered.ok) throw new Error(`builtin registration failed: ${registered.code}`);
  const builtinId = registry.listCapabilities()
    .find((m) => m.stableKey === COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY)!.id;
  if (options.configure !== false) {
    const configured = registry.configureCapabilityOwner({
      capabilityId: builtinId,
      enabled: true,
      allowAuto: options.allowAuto ?? false,
      allowedScopes: options.allowedScopes ?? [COMPANION_TOOL_LOOP_SCOPE],
      ...(options.budget !== undefined
        ? { budget: options.budget }
        : { budget: { maxCallsPerWindow: 50, windowSeconds: 60 } }),
      expectedConfigVersion: 0,
    });
    if (!configured.ok) throw new Error(`configure failed: ${configured.code}`);
  }
  const invocations = new CompanionCapabilityInvocationStore(db, { ownerId: OWNER });
  const grants = new CompanionCapabilityGrantStore(db, { ownerId: OWNER });
  const handler = vi.fn(() => ({ service: "superfish", companion: "online", readOnly: true }));
  const gateway = new CompanionCapabilityGateway({
    registryStore: registry,
    invocationsStore: invocations,
    grantsStore: grants,
    handlers: { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: handler },
  });
  let seq = 0;
  const requestStore = new CompanionCapabilityGrantRequestStore(db, {
    ownerId: OWNER,
    newId: () => `crq_runner_${String(++seq).padStart(4, "0")}`,
  });
  const ticketStore = new ApprovalTicketStore(db);
  const service = new CompanionCapabilityGrantRequestService({
    requestStore,
    grantStore: grants,
    registryStore: registry,
    gateway,
    approvalTicketStore: ticketStore,
  });
  const pump = new CapabilityExecutionPump({
    store: ticketStore,
    handlerExecutor: async (args, ctx) => {
      const r = await gateway.executeTicketAuthorized(ctx.capabilityId, { scope: ctx.scope ?? "", args });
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
    requestTtlMs: options.requestTtlMs ?? 60_000,
    approvalTimeoutMs: options.approvalTimeoutMs ?? 55_000,
    // R1 loopback owner routes are async (real HTTP round-trip). A 100ms poll interval leaves
    // room for the awaited allow + pump.runOnce() to finish before the next poll observes
    // "consumed" and the loop reads the ticket execution result (avoids OWNER_EXECUTION_PENDING).
    pollIntervalMs: options.pollIntervalMs ?? 100,
  });
  if (!loop) throw new Error("loop was not constructed");
  cleanups.push(() => { loop.dispose(); });
  return { db, registry, invocations, grants, requestStore, service, ticketStore, pump, gateway, handler, builtinId, loop };
}

/**
 * R1: the owner decision services only accept a RouteContext branded by a real Node HTTP
 * exchange. A pure-JS `createRouteContext({req:{},res:{}})` can no longer self-sign the
 * human-gate brand (FORGED_OWNER_PEER), so owner decisions here go through a real node:http
 * loopback server (127.0.0.1:0) with genuine IncomingMessage / ServerResponse instances.
 */
async function withOwnerRoute<T>(
  fn: (rctx: ReturnType<typeof createRouteContext>) => T | Promise<T>,
  principalId = "human-owner-tool-loop-runner-test",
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

async function allowTicketAndPump(env: Env, requestId: string) {
  const result = await allowTicket(env, requestId);
  if (result.ok) await env.pump.runOnce();
  return result;
}

/* ------------------------------------------------------------------------------------------------
 * Fake DSH AgentRegistry / agentCtx harness (in-memory only, mirrors rc.4 waterfall semantics).
 * ---------------------------------------------------------------------------------------------- */

type ScriptStep =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "calls";
      readonly calls: ReadonlyArray<{ readonly id: string; readonly name: string; readonly args?: unknown }>;
      readonly before?: () => void;
    }
  | { readonly kind: "hang" };

interface RecordedRequest {
  readonly tools: readonly string[];
  readonly systemSections: readonly string[];
}

interface RecordedToolResult {
  readonly callId: string;
  readonly isError: boolean;
  readonly text: string;
}

interface FakeAgentRecord {
  readonly id: string;
  readonly options: CompanionToolLoopRunnerCreateAgentOptions;
  readonly ownTools: Map<string, CompanionToolLoopToolDefinition>;
  readonly restrictions: Array<{ readonly allow?: readonly string[]; readonly deny?: readonly string[] }>;
  readonly preHandlers: Array<(exec: unknown, next: () => Promise<unknown>) => Promise<unknown> | unknown>;
  readonly approvalHandlers: Array<(req: unknown, next: () => Promise<string>) => Promise<string> | string>;
  readonly sections: Array<{ readonly name: string; readonly text: string }>;
  readonly events: CompanionToolLoopRunnerSessionEventLike[];
  readonly toolResults: RecordedToolResult[];
  readonly ctx: CompanionToolLoopRunnerAgentCtxLike;
  readonly agent: CompanionToolLoopRunnerAgentLike;
  readonly handle: CompanionToolLoopRunnerAgentHandleLike;
  disposed: boolean;
  disposeCalls: number;
  cancelCalls: number;
  status: "idle" | "running";
  visibleNames(): string[];
  startTurn(): void;
  cancelTurn(): void;
  whenIdle(): Promise<void>;
  waitRecords(): readonly unknown[];
  allowPendingApproval(): void;
  denyPendingApproval(): void;
  readonly host: FakeDshHost;
  readonly controller: AbortController;
}

class FakeDshHost implements CompanionToolLoopRunnerAgentsLike {
  readonly inherited = new Map<string, CompanionToolLoopToolDefinition>();
  readonly records: FakeAgentRecord[] = [];
  readonly requests: RecordedRequest[] = [];
  readonly sessionController: FakeSessionController;
  createCalls = 0;
  script: ScriptStep[] = [];
  private readonly pendingApproval: Array<{ allow: () => void; deny: () => void }> = [];

  constructor() {
    for (const name of ["dsh_shell", "dsh_read_file"]) {
      this.inherited.set(name, {
        name,
        description: `inherited decoy ${name}`,
        parameters: { type: "object", properties: {} },
        output: { schema: {}, render: (_a, v) => [{ type: "text" as const, text: JSON.stringify(v) }] },
        execute: async () => ({ ok: true, output: {}, executedVia: "owner_grant" }),
      });
    }
    this.sessionController = new FakeSessionController(this);
  }

  async create(options: CompanionToolLoopRunnerCreateAgentOptions): Promise<CompanionToolLoopRunnerAgentHandleLike> {
    this.createCalls += 1;
    const record = makeRecord(this, options);
    this.records.push(record);
    await options.setup(record.ctx, record.agent);
    return record.handle;
  }
}

class FakeSessionController implements CompanionToolLoopRunnerSessionControllerLike {
  readonly promptRequests: CompanionToolLoopRunnerSessionPromptRequest[] = [];
  readonly waitRequests: CompanionToolLoopRunnerSessionWaitRequest[] = [];
  readonly promptSignals: Array<AbortSignal | undefined> = [];
  readonly waitSignals: Array<AbortSignal | undefined> = [];
  cancelCalls = 0;

  constructor(private readonly host: FakeDshHost) {}

  async prompt(
    request: CompanionToolLoopRunnerSessionPromptRequest,
    signal: AbortSignal,
  ): Promise<{ accepted: true }> {
    this.promptRequests.push(request);
    this.promptSignals.push(signal);
    const record = this.host.records.find((item) => item.id === request.sessionId);
    if (!record) throw new Error("unknown session");
    record.startTurn();
    return { accepted: true };
  }

  async wait(
    request: CompanionToolLoopRunnerSessionWaitRequest,
    signal: AbortSignal,
  ): Promise<CompanionToolLoopRunnerSessionWaitValue> {
    this.waitRequests.push(request);
    this.waitSignals.push(signal);
    const record = this.host.records.find((item) => item.id === request.sessionId);
    if (!record) return { reason: "failed" };
    return await new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(signal.reason ?? new Error("aborted"));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ reason: "timeout", state: { active: true, running: true }, output: { records: [], truncated: false } });
      }, request.timeoutMs ?? 30_000);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) { onAbort(); return; }
      record.whenIdle().then(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ reason: "idle", state: { active: true, running: false }, output: { records: record.waitRecords(), truncated: false } });
      }, () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ reason: "failed" });
      });
    });
  }

  cancel(request: { readonly sessionId: string }): unknown {
    this.cancelCalls += 1;
    const record = this.host.records.find((item) => item.id === request.sessionId);
    record?.cancelTurn();
    return { accepted: true };
  }
}

function makeRecord(host: FakeDshHost, options: CompanionToolLoopRunnerCreateAgentOptions): FakeAgentRecord {
  const ownTools = new Map<string, CompanionToolLoopToolDefinition>();
  const restrictions: Array<{ readonly allow?: readonly string[]; readonly deny?: readonly string[] }> = [];
  const preHandlers: FakeAgentRecord["preHandlers"] = [];
  const approvalHandlers: FakeAgentRecord["approvalHandlers"] = [];
  const sections: Array<{ readonly name: string; readonly text: string }> = [];
  const events: CompanionToolLoopRunnerSessionEventLike[] = [];
  const toolResults: RecordedToolResult[] = [];
  const controller = new AbortController();
  let idle: Promise<void> | null = null;
  let hangResolve: (() => void) | null = null;
  let ended = false;

  const record = {
    id: options.sessionId,
    options,
    ownTools,
    restrictions,
    preHandlers,
    approvalHandlers,
    sections,
    events,
    toolResults,
    host,
    controller,
  } as unknown as FakeAgentRecord;

  const admits = (name: string): boolean => {
    for (const filter of restrictions) {
      if (filter.allow !== undefined && !filter.allow.includes(name)) return false;
      if (filter.deny !== undefined && filter.deny.includes(name)) return false;
    }
    return true;
  };

  const visibleNames = (): string[] => [
    ...[...host.inherited.keys()].filter((name) => admits(name)),
    ...ownTools.keys(),
  ];

  const finish = (kind: "completed" | "aborted"): void => {
    if (ended) return;
    ended = true;
    events.push({ type: "turn/end", data: { reason: { kind } } });
  };

  const pushResult = (callId: string, isError: boolean, text: string): void => {
    toolResults.push({ callId, isError, text });
    events.push({
      type: "tool/result",
      data: { message: { role: "tool", toolCallId: callId, isError, content: [{ type: "text", text }] } },
    });
  };

  const runPre = async (exec: unknown): Promise<any> => {
    let index = 0;
    const next = async (): Promise<any> => {
      if (index >= preHandlers.length) return { kind: "allow" };
      const handler = preHandlers[index++]!;
      return await handler(exec, next);
    };
    return await next();
  };

  const runApproval = async (req: unknown): Promise<string> => {
    let index = 0;
    const next = async (): Promise<string> => {
      if (index >= approvalHandlers.length) return "unavailable";
      const handler = approvalHandlers[index++]!;
      return await handler(req, next);
    };
    return await next();
  };

  const dispatchCall = async (call: { readonly id: string; readonly name: string; readonly args?: unknown }): Promise<void> => {
    events.push({ type: "tool/call", data: { callId: call.id, name: call.name, arguments: JSON.stringify(call.args ?? {}) } });
    const exec = {
      name: call.name,
      callId: call.id,
      arguments: call.args ?? {},
      agent: record.agent,
      signal: controller.signal,
    };
    const decision = await runPre(exec);
    if (decision.kind === "deny") { pushResult(call.id, true, `Error: ${String(decision.reason)}`); return; }
    if (decision.kind === "cancel") { pushResult(call.id, true, "Error: CANCELLED"); return; }
    let allowed = decision.kind === "allow";
    if (decision.kind === "ask") {
      const outcome = await runApproval({
        toolName: call.name, callId: call.id, agent: record.agent, reason: decision.reason, signal: controller.signal,
      });
      allowed = outcome === "allowed-once";
      if (!allowed) { pushResult(call.id, true, `Error: ${outcome}`); return; }
    }
    if (!allowed) { pushResult(call.id, true, "Error: NOT_ALLOWED"); return; }
    const definition = ownTools.get(call.name) ?? (admits(call.name) ? host.inherited.get(call.name) : undefined);
    if (!definition) { pushResult(call.id, true, "Error: UNKNOWN_TOOL"); return; }
    try {
      const value = await definition.execute(call.args ?? {}, exec as never);
      const rendered = definition.output.render(call.args ?? {}, value);
      pushResult(call.id, false, rendered[0]?.text ?? JSON.stringify(value));
    } catch (error) {
      pushResult(call.id, true, `Error: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const drive = async (): Promise<void> => {
    const script = host.script;
    let index = 0;
    while (index < script.length) {
      const step = script[index++]!;
      host.requests.push({ tools: visibleNames(), systemSections: sections.map((s) => s.name) });
      if (step.kind === "text") {
        events.push({ type: "assistant/message", data: { message: { content: [{ type: "text", text: step.text }] } } });
        finish("completed");
        return;
      }
      if (step.kind === "hang") {
        await new Promise<void>((resolve) => { hangResolve = resolve; });
        finish("aborted");
        return;
      }
      step.before?.();
      for (const call of step.calls) await dispatchCall(call);
      events.push({ type: "assistant/message", data: { message: { content: [] } } });
    }
    finish("completed");
  };

  const startTurn = (): void => {
    record.status = "running";
    idle = drive().finally(() => { record.status = "idle"; });
  };
  const cancelTurn = (): void => {
    record.cancelCalls += 1;
    try { controller.abort(); } catch { /* ignore */ }
    if (hangResolve) { const resolve = hangResolve; hangResolve = null; resolve(); }
  };
  const agent = { id: options.sessionId, session: { id: options.sessionId } } as CompanionToolLoopRunnerAgentLike;

  const ctx: CompanionToolLoopRunnerAgentCtxLike = {
    tools: {
      restrict: (filter) => { restrictions.push(filter); return () => undefined; },
      register: (tool) => { ownTools.set(tool.name, tool); return () => undefined; },
    },
    on: (event, handler) => {
      if (event === "tools/pre-execute") preHandlers.push(handler as never);
      else if (event === "approval/request") approvalHandlers.push(handler as never);
      return () => undefined;
    },
    systemPrompt: { section: (section) => { sections.push({ name: section.name, text: section.text }); return () => undefined; } },
  };

  const handle: CompanionToolLoopRunnerAgentHandleLike = {
    agent,
    dispose: async () => { record.disposed = true; record.disposeCalls += 1; },
  };

  Object.assign(record, {
    ctx, agent, handle,
    disposed: false, disposeCalls: 0, cancelCalls: 0, status: "idle",
    visibleNames,
    startTurn,
    cancelTurn,
    whenIdle: () => idle ?? Promise.resolve(),
    waitRecords: () => [...events].reverse().map((event) => ({ type: "event", event })),
    allowPendingApproval: () => host["pendingApproval"].shift()?.allow(),
    denyPendingApproval: () => host["pendingApproval"].shift()?.deny(),
  });
  return record;
}

function makeRunner(
  env: Env,
  overrides: {
    readonly host?: FakeDshHost;
    readonly llm?: { isModelInCatalog?: (provider: string, model: string) => Promise<boolean> | boolean } | null;
    readonly agentDefaultModel?: { currentSelection?: () => { provider?: string; model?: string; reasoningEffort?: string } | null } | null;
    readonly modelRef?: string | null;
    readonly newSessionId?: () => string;
    readonly turnTimeoutMs?: number;
    readonly onDiagnostics?: (code: string) => void;
    readonly getAgents?: () => CompanionToolLoopRunnerAgentsLike | null;
    readonly sessionController?: CompanionToolLoopRunnerSessionControllerLike | null;
    readonly getSessionController?: () => CompanionToolLoopRunnerSessionControllerLike | null;
  } = {},
): { host: FakeDshHost; runner: CompanionToolLoopRunner } {
  const host = overrides.host ?? new FakeDshHost();
  const runner = createCompanionToolLoopRunner({
    enabled: true,
    loop: env.loop,
    getAgents: overrides.getAgents ?? (() => host),
    sessionController: overrides.sessionController === undefined
      ? host.sessionController
      : overrides.sessionController,
    ...(overrides.getSessionController !== undefined
      ? { getSessionController: overrides.getSessionController }
      : {}),
    llm: overrides.llm === undefined
      ? { isModelInCatalog: async (provider: string, model: string) => provider === "runner-provider" && model === "runner-model" }
      : overrides.llm,
    agentDefaultModel: overrides.agentDefaultModel === undefined
      ? { currentSelection: () => ({ provider: "runner-provider", model: "runner-model" }) }
      : overrides.agentDefaultModel,
    ...(overrides.modelRef !== undefined ? { modelRef: overrides.modelRef } : {}),
    ...(overrides.onDiagnostics !== undefined ? { onDiagnostics: overrides.onDiagnostics } : {}),
    newSessionId: overrides.newSessionId ?? (() => "runner-session-1"),
    turnTimeoutMs: overrides.turnTimeoutMs ?? 5_000,
  });
  if (!runner) throw new Error("runner was not constructed");
  cleanups.push(() => runner.dispose());
  return { host, runner };
}

async function waitPending(env: Env, count = 1): Promise<void> {
  await vi.waitFor(() => expect(env.loop.pendingApprovalCount()).toBe(count), { timeout: 2_000, interval: 5 });
}

function callStep(id: string, name = COMPANION_TOOL_LOOP_TOOL_NAME, args: unknown = {}): ScriptStep {
  return { kind: "calls", calls: [{ id, name, args }] };
}

function invocationRows(env: Env) {
  return env.invocations.listInvocations({ capabilityId: env.builtinId });
}

/* ------------------------------------------------------------------------------------------------
 * R01–R05 default-off gate & construction
 * ---------------------------------------------------------------------------------------------- */

describe("CompanionToolLoopRunner — default-off gate & construction", () => {
  it("R01: enabled 缺省/false/非字面 true → 一律 null（不走任何 option 校验）", () => {
    for (const enabled of [undefined, false, 0, 1, "true", null, {}, []]) {
      expect(createCompanionToolLoopRunner({ enabled } as never)).toBeNull();
    }
    expect(createCompanionToolLoopRunner(undefined)).toBeNull();
    expect(createCompanionToolLoopRunner(null)).toBeNull();
  });

  it("R02: enabled=true 但 loop/getAgents 不合法 → TypeError", () => {
    expect(() => createCompanionToolLoopRunner({ enabled: true, loop: null, getAgents: () => null } as never)).toThrow(TypeError);
    const env = makeEnv();
    expect(() => createCompanionToolLoopRunner({ enabled: true, loop: env.loop, getAgents: null } as never)).toThrow(TypeError);
  });

  it("R03: enabled=true 构造 CompanionToolLoopRunner 实例，loop 引用同一对象，诊断全零", () => {
    const env = makeEnv();
    const { runner } = makeRunner(env);
    expect(runner).toBeInstanceOf(CompanionToolLoopRunner);
    expect(runner.loop).toBe(env.loop);
    expect(runner.getDiagnostics()).toEqual({ turns: 0, failures: 0, timeouts: 0, aborts: 0, activeTurns: 0 });
    expect(runner.isDisposed()).toBe(false);
  });

  it("R04: turnTimeoutMs 限 1..300000（默认 120000）", () => {
    const env = makeEnv();
    expect(COMPANION_TOOL_LOOP_RUNNER_DEFAULT_TURN_TIMEOUT_MS).toBe(120_000);
    expect(COMPANION_TOOL_LOOP_RUNNER_MAX_TURN_TIMEOUT_MS).toBe(300_000);
    // O2: the default approval-wait ticket TTL is 24h (the old 60s value created a zombie window).
    expect(COMPANION_TOOL_LOOP_DEFAULT_REQUEST_TTL_MS).toBe(24 * 60 * 60 * 1000);
    expect(COMPANION_TOOL_LOOP_DEFAULT_APPROVAL_TIMEOUT_MS).toBe(55_000);
    expect(() => createCompanionToolLoopRunner({
      enabled: true, loop: env.loop, getAgents: () => null, turnTimeoutMs: 0,
    } as never)).toThrow(TypeError);
    expect(() => createCompanionToolLoopRunner({
      enabled: true, loop: env.loop, getAgents: () => null, turnTimeoutMs: 300_001,
    } as never)).toThrow(TypeError);
  });

  it("R05: guardCompanionToolLoopPreDecision 只把 allow 改成 deny(AUTO_ALLOWED_REFUSED)，其余原样", () => {
    expect(guardCompanionToolLoopPreDecision({ kind: "allow" })).toEqual({
      kind: "deny", reason: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.AUTO_ALLOWED_REFUSED,
    });
    const ask = { kind: "ask" as const, reason: "x" };
    const deny = { kind: "deny" as const, reason: "y" };
    expect(guardCompanionToolLoopPreDecision(ask)).toBe(ask);
    expect(guardCompanionToolLoopPreDecision(deny)).toBe(deny);
  });
});

/* ------------------------------------------------------------------------------------------------
 * R41–R45 real DSH sessionController seam
 * ---------------------------------------------------------------------------------------------- */

describe("CompanionToolLoopRunner — real DSH sessionController seam", () => {
  it("R41: happy path prompt → wait → output.records → assistant text，且无 followup 调用", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [{ kind: "text", text: "R41 最终回答" }];
    const result = await runner.runTurn({ text: "你好", sessionId: "r41-session" });
    expect(result).toEqual({ ok: true, text: "R41 最终回答", sessionId: "r41-session", toolCalls: 0 });
    expect(host.sessionController.promptRequests).toHaveLength(1);
    const prompt = host.sessionController.promptRequests[0]!;
    expect(prompt).toMatchObject({
      sessionId: "r41-session", mode: "queue", content: [{ type: "text", text: "你好" }],
    });
    expect(typeof prompt.requestId).toBe("string");
    expect(prompt.requestId.length).toBeGreaterThan(0);
    expect(host.sessionController.waitRequests).toEqual([{ sessionId: "r41-session", timeoutMs: 5_000 }]);
    expect(host.sessionController.promptSignals[0]).toBeInstanceOf(AbortSignal);
    expect(host.sessionController.promptSignals[0]).toBe(host.sessionController.waitSignals[0]);
    expect(host.records[0]!.waitRecords()[0]).toMatchObject({ type: "event" });
    expect("followup" in host.records[0]!.agent).toBe(false);
  });

  it("R42: sessionController 缺失 → TOOL_LOOP_RUNNER_SESSION_CONTROLLER_UNAVAILABLE，不建 agent", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env, { sessionController: null });
    const result = await runner.runTurn({ text: "你好" });
    expect(result).toEqual({
      ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.SESSION_CONTROLLER_UNAVAILABLE,
    });
    expect(host.createCalls).toBe(0);
    expect(runner.getDiagnostics().failures).toBe(1);
  });

  it("R43: wait 返回 timeout → TOOL_LOOP_RUNNER_TURN_TIMEOUT + timeouts=1 + cancel", async () => {
    const env = makeEnv();
    const cancel = vi.fn((_request: { readonly sessionId: string }) => ({ accepted: true }));
    const wait = vi.fn(async (): Promise<CompanionToolLoopRunnerSessionWaitValue> => ({
      reason: "timeout", state: { active: true, running: true }, output: { records: [], truncated: false },
    }));
    const controller: CompanionToolLoopRunnerSessionControllerLike = {
      prompt: async () => ({ accepted: true }),
      wait,
      cancel,
    };
    const { runner } = makeRunner(env, { sessionController: controller });
    const result = await runner.runTurn({ text: "卡住", sessionId: "r43-session", timeoutMs: 20 });
    expect(result).toEqual({
      ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.TURN_TIMEOUT, sessionId: "r43-session",
    });
    expect(wait).toHaveBeenCalledWith({ sessionId: "r43-session", timeoutMs: 20 }, expect.any(AbortSignal));
    expect(cancel).toHaveBeenCalledWith({ sessionId: "r43-session" });
    expect(runner.getDiagnostics().timeouts).toBe(1);
  });

  it("R44: wait 返回 input-required → 继续等待（非失败），之后 idle → 成功；failed/抛错 → TURN_FAILED", async () => {
    const env = makeEnv();
    let waitCalls = 0;
    const inputRequired = makeRunner(env, {
      sessionController: {
        prompt: async () => ({ accepted: true }),
        wait: async () => {
          waitCalls += 1;
          if (waitCalls === 1) return { reason: "input-required", state: { pendingInput: ["approval"] } };
          return { reason: "idle", state: {}, output: { records: [] } };
        },
      },
    });
    expect(await inputRequired.runner.runTurn({ text: "hi", sessionId: "r44-a" })).toEqual({
      ok: true, text: "", sessionId: "r44-a", toolCalls: 0,
    });
    expect(waitCalls).toBe(2);
    const failed = makeRunner(env, {
      sessionController: {
        prompt: async () => ({ accepted: true }),
        wait: async () => ({ reason: "failed" }),
      },
    });
    expect(await failed.runner.runTurn({ text: "hi", sessionId: "r44-b" })).toEqual({
      ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.TURN_FAILED, sessionId: "r44-b",
    });
    const thrown = makeRunner(env, {
      sessionController: {
        prompt: async () => ({ accepted: true }),
        wait: async () => { throw new Error("wait failed"); },
      },
    });
    expect(await thrown.runner.runTurn({ text: "hi", sessionId: "r44-c" })).toEqual({
      ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.TURN_FAILED, sessionId: "r44-c",
    });
  });

  it("R45: agents.create 设 meta.origin:subagent（隐藏子会话，不进左侧栏），成功路径不变；onDiagnostics 只收固定失败码", async () => {
    const env = makeEnv();
    const seen: string[] = [];
    const { host, runner } = makeRunner(env, { onDiagnostics: (code) => seen.push(code) });
    host.script = [{ kind: "text", text: "R45 最终回答" }];
    expect(await runner.runTurn({ text: "你好", sessionId: "r45-session" })).toEqual({
      ok: true, text: "R45 最终回答", sessionId: "r45-session", toolCalls: 0,
    });
    expect(host.records[0]!.options.meta).toEqual({ cwd: expect.any(String), origin: "subagent" });
    expect(seen).toEqual([]);
    expect(await runner.runTurn({ text: "  " })).toEqual({
      ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.INVALID_INPUT,
    });
    expect(seen).toEqual([COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.INVALID_INPUT]);
    const thrownSeen: string[] = [];
    const thrown = makeRunner(env, {
      getAgents: () => { throw new Error("unexpected raw error"); },
      onDiagnostics: (code) => thrownSeen.push(code),
    });
    expect(await thrown.runner.runTurn({ text: "hi" })).toEqual({
      ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.TURN_FAILED,
    });
    expect(thrownSeen).toEqual([COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.TURN_FAILED]);
    expect(JSON.stringify(thrownSeen)).not.toContain("unexpected raw error");
  });
});

/* ------------------------------------------------------------------------------------------------
 * R06–R15 preflight gates
 * ---------------------------------------------------------------------------------------------- */

describe("CompanionToolLoopRunner — turn preflight gates", () => {
  it("R06: agents 服务缺失 → TOOL_LOOP_RUNNER_AGENTS_UNAVAILABLE，不构造 agent", async () => {
    const env = makeEnv();
    const { runner } = makeRunner(env, { getAgents: () => null });
    const result = await runner.runTurn({ text: "你好" });
    expect(result).toEqual({ ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.AGENTS_UNAVAILABLE });
    expect(runner.getDiagnostics()).toMatchObject({ turns: 1, failures: 1 });
  });

  it("R07: 默认无 owner 配置 → CAPABILITY_POLICY_DENIED:DISABLED，零 agent/零模型/零 handler", async () => {
    const env = makeEnv({ configure: false });
    const { host, runner } = makeRunner(env);
    const result = await runner.runTurn({ text: "你好" });
    expect(result).toEqual({ ok: false, code: "CAPABILITY_POLICY_DENIED:DISABLED" });
    expect(host.createCalls).toBe(0);
    expect(host.requests).toHaveLength(0);
    expect(env.handler).not.toHaveBeenCalled();
    expect(invocationRows(env)).toHaveLength(0);
  });

  it("R08: allow_auto=1 → 经单一 PDP allow_policy 允许（allowPolicy 标记通过 guard，handler 1）", async () => {
    const env = makeEnv({ allowAuto: true });
    expect(env.loop.peekPolicy().outcome).toBe("auto_allowed");
    const { host, runner } = makeRunner(env);
    host.script = [callStep("r08-call-1"), { kind: "text", text: "R08 ok" }];
    const result = await runner.runTurn({ text: "你好", sessionId: "r08-session" });
    expect(result).toEqual({ ok: true, text: "R08 ok", sessionId: "r08-session", toolCalls: 1 });
    expect(env.handler).toHaveBeenCalledTimes(1);
    expect(invocationRows(env)).toHaveLength(2);
  });

  it("R09: 无默认模型 selection（且无 modelRef）→ MODEL_ROUTE_UNAVAILABLE，零 agent", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env, { agentDefaultModel: null });
    const result = await runner.runTurn({ text: "你好" });
    expect(result).toEqual({ ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.MODEL_ROUTE_UNAVAILABLE });
    expect(host.createCalls).toBe(0);
  });

  it("R10: isModelInCatalog=false → MODEL_NOT_IN_CATALOG，零 agent/零模型", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env, { llm: { isModelInCatalog: async () => false } });
    const result = await runner.runTurn({ text: "你好" });
    expect(result).toEqual({ ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.MODEL_NOT_IN_CATALOG });
    expect(host.createCalls).toBe(0);
  });

  it("R11: isModelInCatalog 抛错 → MODEL_LOOKUP_FAILED（fail-closed）", async () => {
    const env = makeEnv();
    const { runner } = makeRunner(env, { llm: { isModelInCatalog: async () => { throw new Error("catalog down"); } } });
    const result = await runner.runTurn({ text: "你好" });
    expect(result).toEqual({ ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.MODEL_LOOKUP_FAILED });
  });

  it("R12: 空文本 / 纯空白 → INVALID_INPUT，turn 不计数", async () => {
    const env = makeEnv();
    const { runner } = makeRunner(env);
    expect(await runner.runTurn({ text: "" })).toEqual({ ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.INVALID_INPUT });
    expect(await runner.runTurn({ text: "   " })).toEqual({ ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.INVALID_INPUT });
    expect(runner.getDiagnostics().turns).toBe(0);
  });

  it("R13: 并发 runTurn → 第二个 TOOL_LOOP_RUNNER_BUSY（单飞）", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [callStep("busy-call-1"), { kind: "text", text: "第一轮完成" }];
    const first = runner.runTurn({ text: "第一轮", sessionId: "busy-session-1" });
    await waitPending(env);
    expect(runner.getDiagnostics().activeTurns).toBe(1);
    expect(await runner.runTurn({ text: "第二轮" })).toEqual({
      ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.BUSY,
    });
    const pending = env.loop.listPendingApprovals()[0]!;
    expect((await allowTicketAndPump(env, pending.requestId)).ok).toBe(true);
    const result = await first;
    expect(result).toMatchObject({ ok: true, text: "第一轮完成", sessionId: "busy-session-1" });
    expect(runner.getDiagnostics().activeTurns).toBe(0);
  });

  it("R14: dispose 后 runTurn → TOOL_LOOP_RUNNER_DISPOSED", async () => {
    const env = makeEnv();
    const { runner } = makeRunner(env);
    runner.dispose();
    expect(runner.isDisposed()).toBe(true);
    expect(await runner.runTurn({ text: "你好" })).toEqual({
      ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.DISPOSED,
    });
  });

  it("R15: 已 aborted 的 signal → TOOL_LOOP_RUNNER_ABORTED，零 agent", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    const controller = new AbortController();
    controller.abort();
    expect(await runner.runTurn({ text: "你好", signal: controller.signal })).toEqual({
      ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.ABORTED,
    });
    expect(host.createCalls).toBe(0);
  });
});

/* ------------------------------------------------------------------------------------------------
 * R16–R26 owner-confirm happy path E2E (fake LLM / fake DSH AgentLoop)
 * ---------------------------------------------------------------------------------------------- */

describe("CompanionToolLoopRunner — owner-confirm full E2E", () => {
  it("R16: 模型只能看见唯一只读工具 superfish_system_status（inherited decoys 全被 restrict 隐藏）", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [callStep("r16-call-1"), { kind: "text", text: "R16 done" }];
    const promise = runner.runTurn({ text: "读状态", sessionId: "r16-session" });
    await waitPending(env);
    expect(host.records[0]!.visibleNames()).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
    expect(host.requests[0]!.tools).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
    expect(host.records[0]!.restrictions).toEqual([{ allow: [] }]);
    expect([...host.records[0]!.ownTools.keys()]).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
    expect(host.inherited.has("dsh_shell")).toBe(true);
    expect(host.inherited.has(COMPANION_TOOL_LOOP_TOOL_NAME)).toBe(false);
    const pending = env.loop.listPendingApprovals()[0]!;
    expect((await allowTicketAndPump(env, pending.requestId)).ok).toBe(true);
    await promise;
    expect(host.requests[1]!.tools).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
  });

  it("R17: owner allow 前 handler=0/invocations=0/requests pending=1；allow 后 tool result JSON + final 文本", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [callStep("r17-call-1"), { kind: "text", text: "R17 最终回答" }];
    const promise = runner.runTurn({ text: "读状态", sessionId: "r17-session" });
    await waitPending(env);
    expect(env.handler).toHaveBeenCalledTimes(0);
    expect(invocationRows(env)).toHaveLength(0);
    expect(env.loop.getDiagnostics().approvalRequests).toBe(1);
    const pending = env.loop.listPendingApprovals()[0]!;
    expect(pending.callId).toBe("r17-call-1");
    expect(pending.agentId).toBe("r17-session");
    expect((await allowTicketAndPump(env, pending.requestId)).ok).toBe(true);
    const result = await promise;
    expect(result).toEqual({ ok: true, text: "R17 最终回答", sessionId: "r17-session", toolCalls: 1 });
    expect(env.handler).toHaveBeenCalledTimes(1);
    expect(host.records[0]!.toolResults).toHaveLength(1);
    expect(host.records[0]!.toolResults[0]!.isError).toBe(false);
    const parsed = JSON.parse(host.records[0]!.toolResults[0]!.text);
    expect(parsed).toMatchObject({
      ok: true, executedVia: "owner_grant",
      output: { service: "superfish", companion: "online", readOnly: true },
    });
  });

  it("R18: Gateway 审计恰 2 行、同 attemptId、reasonCode OWNER_GRANT（started → executed）", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [callStep("r18-call-1"), { kind: "text", text: "R18 done" }];
    const promise = runner.runTurn({ text: "读状态", sessionId: "r18-session" });
    await waitPending(env);
    const pending = env.loop.listPendingApprovals()[0]!;
    expect((await allowTicketAndPump(env, pending.requestId)).ok).toBe(true);
    expect((await promise).ok).toBe(true);
    const rows = invocationRows(env).slice().reverse();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.outcome)).toEqual(["started", "executed"]);
    expect(rows.every((r) => r.reasonCode === "OWNER_GRANT")).toBe(true);
    expect(rows[0]!.attemptId).toBe(rows[1]!.attemptId);
  });

  it("R19: 成功/失败都会在 finally dispose 这个 DSH AgentHandle（恰一次，disposed=true）", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [callStep("r19-call-1"), { kind: "text", text: "R19 done" }];
    const promise = runner.runTurn({ text: "读状态", sessionId: "r19-session" });
    await waitPending(env);
    const pending = env.loop.listPendingApprovals()[0]!;
    expect((await allowTicketAndPump(env, pending.requestId)).ok).toBe(true);
    expect((await promise).ok).toBe(true);
    expect(host.records[0]!.disposeCalls).toBe(1);
    expect(host.records[0]!.disposed).toBe(true);
    // 失败路径也 dispose
    host.script = [callStep("r19-call-2", COMPANION_TOOL_LOOP_TOOL_NAME, { bad: true })];
    const failed = await runner.runTurn({ text: "再来", sessionId: "r19-session-2" });
    expect(failed.ok).toBe(true);
    expect(host.records[1]!.disposeCalls).toBe(1);
    expect(host.records[1]!.disposed).toBe(true);
  });

  it("R20: 系统提示 section 用固定 name 注入（唯一 superfish:companion-tool-loop）", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [{ kind: "text", text: "R20 done" }];
    const result = await runner.runTurn({ text: "你好", sessionId: "r20-session" });
    expect(result.ok).toBe(true);
    expect(host.records[0]!.sections.map((s) => s.name)).toEqual([COMPANION_TOOL_LOOP_RUNNER_SYSTEM_PROMPT_SECTION]);
    expect(host.requests[0]!.systemSections).toContain(COMPANION_TOOL_LOOP_RUNNER_SYSTEM_PROMPT_SECTION);
  });

  it("R21: 连续两轮各自新建并 dispose 一个 agent（newSessionId 每次取新 id）", async () => {
    const env = makeEnv();
    let n = 0;
    const { host, runner } = makeRunner(env, { newSessionId: () => `r21-session-${++n}` });
    host.script = [{ kind: "text", text: "第一轮" }];
    expect(await runner.runTurn({ text: "one" })).toMatchObject({ ok: true, sessionId: "r21-session-1" });
    host.script = [{ kind: "text", text: "第二轮" }];
    expect(await runner.runTurn({ text: "two" })).toMatchObject({ ok: true, sessionId: "r21-session-2" });
    expect(host.createCalls).toBe(2);
    expect(host.records.map((r) => r.disposeCalls)).toEqual([1, 1]);
  });

  it("R22: default selection 的 reasoningEffort 原样带进 agentOptions；显式 modelRef 覆盖 provider/model", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env, {
      agentDefaultModel: { currentSelection: () => ({ provider: "runner-provider", model: "runner-model", reasoningEffort: "max" }) },
    });
    host.script = [{ kind: "text", text: "R22 done" }];
    await runner.runTurn({ text: "hi", sessionId: "r22-session-1" });
    expect(host.records[0]!.options.agentOptions).toEqual({
      provider: "runner-provider", model: "runner-model", reasoningEffort: "max",
    });
    const second = makeRunner(env, { host, modelRef: "other-provider/other-model", llm: { isModelInCatalog: async () => true } });
    host.script = [{ kind: "text", text: "R22 modelRef" }];
    await second.runner.runTurn({ text: "hi", sessionId: "r22-session-2" });
    expect(host.records[1]!.options.agentOptions.provider).toBe("other-provider");
    expect(host.records[1]!.options.agentOptions.model).toBe("other-model");
  });

  it("R23: 纯文本步骤也能成功（无工具调用 → toolCalls 0，无审批无 handler）", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [{ kind: "text", text: "直接回答" }];
    const result = await runner.runTurn({ text: "hi", sessionId: "r23-session" });
    expect(result).toEqual({ ok: true, text: "直接回答", sessionId: "r23-session", toolCalls: 0 });
    expect(env.handler).not.toHaveBeenCalled();
    expect(host.requests).toHaveLength(1);
  });

  it("R24: 同 callId 再次发起 → onApprovalRequest 判 rejected，不新增 request；execute 直接再调 → CALL_ID_REPLAYED", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [
      callStep("r24-dup"),
      { kind: "calls", calls: [{ id: "r24-dup", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }] },
      { kind: "text", text: "replay pushed" },
    ];
    const promise = runner.runTurn({ text: "读状态", sessionId: "r24-session" });
    await waitPending(env);
    const pending = env.loop.listPendingApprovals()[0]!;
    expect((await allowTicketAndPump(env, pending.requestId)).ok).toBe(true);
    const result = await promise;
    expect(result.ok).toBe(true);
    expect(env.handler).toHaveBeenCalledTimes(1);
    expect(env.loop.getDiagnostics().replayRejections).toBe(1);
    expect(host.records[0]!.toolResults[1]!.isError).toBe(true);
    expect(host.records[0]!.toolResults[1]!.text).toContain("rejected");
    await expect(env.loop.tool.execute({}, {
      name: COMPANION_TOOL_LOOP_TOOL_NAME, callId: "r24-dup", arguments: {}, agent: host.records[0]!.agent,
    } as never)).rejects.toThrow("CALL_ID_REPLAYED");
    expect(env.handler).toHaveBeenCalledTimes(1);
  });

  it("R25: 模型 options.tools 恰 1 个且名字是 superfish_system_status（含 description/parameters）", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [{ kind: "text", text: "R25" }];
    await runner.runTurn({ text: "hi", sessionId: "r25-session" });
    expect(host.requests[0]!.tools).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
    expect(host.requests[0]!.tools).toHaveLength(1);
    const schema = host.records[0]!.ownTools.get(COMPANION_TOOL_LOOP_TOOL_NAME)!.parameters;
    expect(schema).toEqual({ type: "object", properties: {}, additionalProperties: false });
  });

  it("R26: peekPolicy 是只读的（不写 invocation/request/grant；不改 audit）", () => {
    const env = makeEnv();
    const before = invocationRows(env).length;
    expect(env.loop.peekPolicy().outcome).toBe("owner_confirm");
    expect(env.loop.peekPolicy().budgetExhausted).toBe(false);
    expect(invocationRows(env).length).toBe(before);
    expect(env.loop.listPendingApprovals()).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * R27–R35 negative gates (deny / timeout / abort / args / name / budget / mid-turn auto)
 * ---------------------------------------------------------------------------------------------- */

describe("CompanionToolLoopRunner — negative gates", () => {
  it("R27: owner deny → rejected → tool result isError，handler 0、invocation 0，模型仍能收尾", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [callStep("r27-call-1"), { kind: "text", text: "R27 denied final" }];
    const promise = runner.runTurn({ text: "读状态", sessionId: "r27-session" });
    await waitPending(env);
    const pending = env.loop.listPendingApprovals()[0]!;
    expect(expectOk(await denyTicket(env, pending.requestId)).state).toBe("denied");
    const result = await promise;
    expect(result).toMatchObject({ ok: true, text: "R27 denied final" });
    expect(env.handler).not.toHaveBeenCalled();
    expect(invocationRows(env)).toHaveLength(0);
    expect(host.records[0]!.toolResults[0]!.isError).toBe(true);
    expect(host.records[0]!.toolResults[0]!.text).toContain("rejected");
  });

  it("R28: approvalTimeoutMs 到点 → cancelled → handler 0，无 grant、无 invocation", async () => {
    const env = makeEnv({ approvalTimeoutMs: 30 });
    const { host, runner } = makeRunner(env);
    host.script = [callStep("r28-call-1"), { kind: "text", text: "R28 timeout final" }];
    const result = await runner.runTurn({ text: "读状态", sessionId: "r28-session" });
    expect(result).toMatchObject({ ok: true, text: "R28 timeout final" });
    expect(env.handler).not.toHaveBeenCalled();
    expect(invocationRows(env)).toHaveLength(0);
    expect(env.loop.getDiagnostics().approvalTimeouts).toBeGreaterThanOrEqual(1);
    expect(host.records[0]!.toolResults[0]!.isError).toBe(true);
  });

  it("R29: runTurn signal abort 中途 abort → TOOL_LOOP_RUNNER_ABORTED，approval cancelled、handler 0", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [callStep("r29-call-1"), { kind: "text", text: "R29 aborted final" }];
    const controller = new AbortController();
    const promise = runner.runTurn({ text: "读状态", sessionId: "r29-session", signal: controller.signal });
    await waitPending(env);
    controller.abort();
    const result = await promise;
    expect(result).toEqual({ ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.ABORTED, sessionId: "r29-session" });
    expect(env.handler).not.toHaveBeenCalled();
    expect(invocationRows(env)).toHaveLength(0);
    expect(runner.getDiagnostics().aborts).toBe(1);
    expect(host.records[0]!.cancelCalls).toBeGreaterThanOrEqual(1);
    expect(host.records[0]!.disposeCalls).toBe(1);
  });

  it("R30: 模型伪造 args（capabilityId 等）→ UNEXPECTED_TOOL_ARGUMENTS，无审批、handler 0", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [callStep("r30-call-1", COMPANION_TOOL_LOOP_TOOL_NAME, { capabilityId: "cp_evil", scope: "global:write" })];
    const result = await runner.runTurn({ text: "读状态", sessionId: "r30-session" });
    expect(result.ok).toBe(true);
    expect(env.loop.getDiagnostics().approvalRequests).toBe(0);
    expect(env.handler).not.toHaveBeenCalled();
    expect(host.records[0]!.toolResults[0]!.text).toContain("UNEXPECTED_TOOL_ARGUMENTS");
    expect(invocationRows(env)).toHaveLength(0);
  });

  it("R31: 非 allowlist 工具名（含 hidden decoy）→ TOOL_NOT_ALLOWED，handler 0", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [callStep("r31-call-1", "dsh_shell", { command: "whoami" }), { kind: "text", text: "R31 final" }];
    const result = await runner.runTurn({ text: "读状态", sessionId: "r31-session" });
    expect(result.ok).toBe(true);
    expect(env.handler).not.toHaveBeenCalled();
    expect(host.records[0]!.toolResults[0]!.isError).toBe(true);
    expect(host.records[0]!.toolResults[0]!.text).toContain("TOOL_NOT_ALLOWED");
    expect(env.loop.getDiagnostics().approvalRequests).toBe(0);
  });

  it("R32: 预算耗尽（1 call/60s）→ 第二轮预检 CAPABILITY_BUDGET_EXCEEDED，无新 agent/无新 request", async () => {
    const env = makeEnv({ budget: { maxCallsPerWindow: 1, windowSeconds: 60 } });
    const { host, runner } = makeRunner(env);
    host.script = [callStep("r32-call-1"), { kind: "text", text: "R32 first" }];
    const first = runner.runTurn({ text: "第一次", sessionId: "r32-session-1" });
    await waitPending(env);
    const pending = env.loop.listPendingApprovals()[0]!;
    expect((await allowTicketAndPump(env, pending.requestId)).ok).toBe(true);
    expect((await first).ok).toBe(true);
    expect(invocationRows(env)).toHaveLength(2);
    expect(env.loop.peekPolicy().budgetExhausted).toBe(true);
    const createCalls = host.createCalls;
    const requestCount = host.requests.length;
    const second = await runner.runTurn({ text: "第二次", sessionId: "r32-session-2" });
    expect(second).toEqual({ ok: false, code: "CAPABILITY_BUDGET_EXCEEDED" });
    expect(host.createCalls).toBe(createCalls);
    expect(host.requests.length).toBe(requestCount);
    expect(env.handler).toHaveBeenCalledTimes(1);
  });

  it("R33: 中途把 owner policy 改成 allow_auto → pre-execute 经单一 PDP allow_policy 允许（handler 1）", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [
      {
        kind: "calls",
        calls: [{ id: "r33-call-1", name: COMPANION_TOOL_LOOP_TOOL_NAME, args: {} }],
        before: () => {
          const current = env.registry.listOwnerConfigs()
            .find((c) => c.capabilityId === env.builtinId)!;
          const configured = env.registry.configureCapabilityOwner({
            capabilityId: env.builtinId,
            enabled: true,
            allowAuto: true,
            allowedScopes: [COMPANION_TOOL_LOOP_SCOPE],
            budget: { maxCallsPerWindow: 50, windowSeconds: 60 },
            expectedConfigVersion: current.configVersion,
          });
          if (!configured.ok) throw new Error(configured.code);
        },
      },
      { kind: "text", text: "R33 refused" },
    ];
    const result = await runner.runTurn({ text: "读状态", sessionId: "r33-session" });
    expect(result.ok).toBe(true);
    expect(env.loop.getDiagnostics().approvalRequests).toBe(0);
    expect(env.handler).toHaveBeenCalledTimes(1);
    expect(host.records[0]!.toolResults[0]!.isError).toBe(false);
    expect(invocationRows(env)).toHaveLength(2);
  });

  it("R34: agent create rejects → TOOL_LOOP_RUNNER_AGENT_CREATE_FAILED，不泄露 raw 异常", async () => {
    const env = makeEnv();
    const broken: CompanionToolLoopRunnerAgentsLike = {
      create: async () => { throw new Error("RAW SECRET text should not leak"); },
    };
    const { runner } = makeRunner(env, { getAgents: () => broken });
    const result = await runner.runTurn({ text: "读状态", sessionId: "r34-session" });
    expect(result).toEqual({
      ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.AGENT_CREATE_FAILED, sessionId: "r34-session",
    });
    expect(JSON.stringify(result)).not.toContain("RAW SECRET");
  });

  it("R35: setup 内部抛错（agentCtx 无 tools）→ AGENT_CREATE_FAILED，且 turn 结束 activeTurns=0", async () => {
    const env = makeEnv();
    const bare: CompanionToolLoopRunnerAgentsLike = {
      create: async (options: CompanionToolLoopRunnerCreateAgentOptions) => {
        await options.setup({} as CompanionToolLoopRunnerAgentCtxLike, {} as CompanionToolLoopRunnerAgentLike);
        return {} as CompanionToolLoopRunnerAgentHandleLike;
      },
    };
    const { runner } = makeRunner(env, { getAgents: () => bare });
    const result = await runner.runTurn({ text: "读状态" });
    expect(result.ok).toBe(false);
    expect(result.code).toBe(COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.AGENT_CREATE_FAILED);
    expect(runner.getDiagnostics().activeTurns).toBe(0);
  });
});

/* ------------------------------------------------------------------------------------------------
 * R36–R40 scoped isolation, timeout, diagnostics
 * ---------------------------------------------------------------------------------------------- */

describe("CompanionToolLoopRunner — scoped isolation & timeout", () => {
  it("R36: scoped 挂载不影响普通 DSH agent：它仍看见继承工具，也看不到 superfish_system_status", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    const ordinary = await host.create({
      sessionId: "ordinary-agent",
      agentOptions: { provider: "any", model: "any" },
      setup: () => undefined,
    }) as unknown as { readonly agent: unknown };
    const ordinaryRecord = host.records.find((r) => r.id === "ordinary-agent")!;
    expect(ordinaryRecord.visibleNames()).toEqual(["dsh_shell", "dsh_read_file"]);
    host.script = [{ kind: "text", text: "R36 done" }];
    await runner.runTurn({ text: "hi", sessionId: "r36-session" });
    expect(ordinaryRecord.visibleNames()).toEqual(["dsh_shell", "dsh_read_file"]);
    expect(host.records.find((r) => r.id === "r36-session")!.visibleNames()).toEqual([COMPANION_TOOL_LOOP_TOOL_NAME]);
    expect(host.inherited.size).toBe(2);
    expect(ordinary).toBeDefined();
  });

  it("R37: 挂载只在 agentCtx 的 scoped 事件上（无 root 全局 handler）；inherited 全局表未被改", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [{ kind: "text", text: "R37" }];
    await runner.runTurn({ text: "hi", sessionId: "r37-session" });
    const rec = host.records[0]!;
    expect(rec.preHandlers).toHaveLength(1);
    expect(rec.approvalHandlers).toHaveLength(1);
    expect(host.inherited.has(COMPANION_TOOL_LOOP_TOOL_NAME)).toBe(false);
    expect(rec.restrictions).toEqual([{ allow: [] }]);
  });

  it("R38: 挂起的 turn 超时 → TOOL_LOOP_RUNNER_TURN_TIMEOUT，agent.cancel 被调，handle 仍 dispose", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env, { turnTimeoutMs: 30 });
    host.script = [{ kind: "hang" }];
    const result = await runner.runTurn({ text: "卡住", sessionId: "r38-session" });
    expect(result).toEqual({ ok: false, code: COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.TURN_TIMEOUT, sessionId: "r38-session" });
    expect(host.records[0]!.cancelCalls).toBe(1);
    expect(host.records[0]!.disposeCalls).toBe(1);
    expect(runner.getDiagnostics().timeouts).toBe(1);
    expect(runner.getDiagnostics().activeTurns).toBe(0);
  });

  it("R39: 每次 runTurn 可传 timeoutMs 覆盖（20ms）→ TURN_TIMEOUT", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [{ kind: "hang" }];
    const result = await runner.runTurn({ text: "卡住", sessionId: "r39-session", timeoutMs: 20 });
    expect(result.code).toBe(COMPANION_TOOL_LOOP_RUNNER_ERROR_CODES.TURN_TIMEOUT);
  });

  it("R40: turn 结束后 diagnostics 计数（turns/failures/timeouts）与 activeTurns=0", async () => {
    const env = makeEnv();
    const { host, runner } = makeRunner(env);
    host.script = [{ kind: "text", text: "ok" }];
    await runner.runTurn({ text: "hi", sessionId: "r40-session" });
    const before = runner.getDiagnostics();
    expect(before).toMatchObject({ turns: 1, failures: 0, timeouts: 0, aborts: 0, activeTurns: 0 });
    await runner.runTurn({ text: "" });
    expect(runner.getDiagnostics().failures).toBe(1);
  });
});
