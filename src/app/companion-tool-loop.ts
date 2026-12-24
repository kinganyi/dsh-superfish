/**
 * Phase II P3 — Companion read-only tool loop (minimal module, default OFF).
 *
 * This is the smallest production-shaped seam for ONE bounded, read-only DSH tool loop:
 *
 *   fake LLM / DSH AgentLoop + Tools
 *     -> tools/pre-execute policy gate
 *     -> approval/request bridge
 *     -> CompanionCapabilityGrantRequestService.submit (pending ticket only)
 *     -> HTTP-only verified owner proof decision -> atomic consume + command enqueue
 *     -> controlled execution pump (or legacy single-use grant redeem on legacy-only DBs)
 *     -> tool result -> next model step -> final text
 *
 * Phase II P3 接续 (Host wiring): `src/host/index.ts` constructs this loop only when the optional
 * `companion-v2.json` `toolLoop.enabled` switch is the literal true inside an enabled Companion V2
 * document, and exposes it as the optional runtime handle `companionToolLoop`. That wiring only
 * constructs the object: it does not call `installCompanionToolLoop`, register a tool or hook,
 * modify an agent setup, add an HTTP route/UI, or call any model/provider. The default stays OFF.
 * No config field / env / HTTP route / UI is added here, no provider is called, and no real DSH
 * package is imported (structural DSH-shaped types only).
 * `createCompanionToolLoop()` returns null unless `enabled === true` is passed explicitly: the
 * whole module is default-off and safe to keep unconstructed. The unit tests are fake-LLM
 * in-memory tests (`tests/companion-tool-loop.test.ts`); the existing `streamLlmText` path is
 * untouched and never used here.
 *
 * Safety invariants enforced here (all fail-closed):
 *  - Exactly ONE model-visible tool: `superfish_system_status`. Its only capability is the
 *    registered built-in read-only system status manifest (`superfish:builtin.system_status.v1`);
 *    any other capability id/manifest is rejected at construction.
 *  - The tool accepts the empty object only. Any model-supplied argument (capabilityId, scope,
 *    grantId, ownerConfirmed, ...) is rejected with UNEXPECTED_TOOL_ARGUMENTS before any store
 *    or Gateway call; capability id and scope are host constants, never model inputs.
 *  - The host calls `restrictAgentTools(agentCtx)` inside the agent `setup`: the real public
 *    `agentCtx.tools.restrict({ allow: ["superfish_system_status"] })` filters inherited tools
 *    (decoys invisible). The pre-execute gate independently refuses every other name with
 *    TOOL_NOT_ALLOWED, so a forced/unknown tool call cannot reach a handler.
 *  - `preExecute` reads the live capability policy from the registry: deny -> deny (no request,
 *    no grant), owner_confirm -> `{kind:"ask"}`, auto_allowed -> `{kind:"allow"}`. It never
 *    reads the capability id or scope from model arguments. A budget preflight (when an
 *    invocation store is supplied) refuses exhausted calls before the owner is asked.
 *  - `onApprovalRequest` records EXACTLY ONCE pending request via the existing
 *    CompanionCapabilityGrantRequestService.submit() using the DSH agent id / session id /
 *    callId as the binding. It never issues a grant itself: only the verified HTTP owner route
 *    can authorize a ticket. Outcomes: allowed -> "allowed-once", denied -> "rejected",
 *    expired/aborted/timeout -> "cancelled"; no answerer -> "unavailable".
 *  - `tool.execute` only runs an already-authorized ticket/grant (command execution result on
 *    ticket-backed stores, `redeemForToolCall` on legacy-only stores). It never self-approves,
 *    never bridges a missed approval via submit, and delegates any policy auto execution to the
 *    gateway PDP entry `gateway.authorizeAndExecute`.
 *  - Gateway still enforces the shared sliding-window budget (same audit table). When its
 *    returns CAPABILITY_BUDGET_EXCEEDED the tool result is isError and no handler runs.
 */
import {
  evaluateToolPolicy,
  type CompanionCapabilityGateway,
  type CompanionCapabilityGatewayExecuted,
  type CompanionCapabilityGatewayOutput,
} from "./companion-capability-gateway.ts";
import type {
  CompanionCapabilityGrantRequestBinding,
  CompanionCapabilityGrantRequestService,
} from "./companion-capability-grant-request-service.ts";
import type { CompanionCapabilityRegistryStore } from "../storage/companion-capability-registry-store.ts";
import type { CompanionCapabilityInvocationStore } from "../storage/companion-capability-invocation-store.ts";
import { DEFAULT_APPROVAL_WAIT_TTL_MS, MAX_APPROVAL_WAIT_TTL_MS } from "../storage/approval-ticket-store.ts";
import { COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY } from "./companion-capability-builtin.ts";

/** The only model-facing tool name in this loop. Never derived from a manifest or model input. */
export const COMPANION_TOOL_LOOP_TOOL_NAME = "superfish_system_status" as const;

/** The only exact scope this loop ever passes to the policy resolver and the Gateway. */
export const COMPANION_TOOL_LOOP_SCOPE = "global:read" as const;

export const COMPANION_TOOL_LOOP_DEFAULT_REQUEST_TTL_MS = DEFAULT_APPROVAL_WAIT_TTL_MS;
export const COMPANION_TOOL_LOOP_DEFAULT_APPROVAL_TIMEOUT_MS = 55_000;
export const COMPANION_TOOL_LOOP_DEFAULT_POLL_INTERVAL_MS = 20;
export const COMPANION_TOOL_LOOP_TOOL_DESCRIPTION =
  "读取 SuperFish 本机只读运行状态摘要（只读、固定能力、不接受参数、不访问网络）";
export const COMPANION_TOOL_LOOP_ASK_REASON =
  "SuperFish 只读状态读取需要主人明确确认（仅本次调用，单次有效）";

/** Fixed, short error codes. Never include raw exception text, arguments or tokens. */
export const COMPANION_TOOL_LOOP_ERROR_CODES = Object.freeze({
  TOOL_NOT_ALLOWED: "TOOL_NOT_ALLOWED",
  UNEXPECTED_TOOL_ARGUMENTS: "UNEXPECTED_TOOL_ARGUMENTS",
  TOOL_NAME_MISMATCH: "TOOL_NAME_MISMATCH",
  NO_AGENT: "NO_AGENT",
  OWNER_GRANT_REQUEST_MISSING: "OWNER_GRANT_REQUEST_MISSING",
  CALL_ID_REPLAYED: "CALL_ID_REPLAYED",
  CAPABILITY_BUDGET_EXCEEDED: "CAPABILITY_BUDGET_EXCEEDED",
  CAPABILITY_POLICY_UNAVAILABLE: "CAPABILITY_POLICY_UNAVAILABLE",
  CAPABILITY_APPROVAL_REQUIRED: "CAPABILITY_APPROVAL_REQUIRED",
} as const);

/* ------------------------------------------------------------------------------------------------
 * Narrow structural DSH-shaped contracts (no @deepseek-ai/* import; fake-LLM unit-testable).
 * ---------------------------------------------------------------------------------------------- */

/** Subset of DSH `ToolRunContext` this module reads. */
export interface CompanionToolLoopToolExecContext {
  readonly name?: string;
  readonly callId?: string;
  readonly arguments?: unknown;
  readonly agent?: unknown;
  readonly signal?: AbortSignal;
}

export type CompanionToolLoopPreToolDecision =
  | {
    readonly kind: "allow";
    /** True only when the unified PDP `evaluateToolPolicy` returned allow_policy for a safe read-only manifest. */
    readonly allowPolicy?: true;
    readonly policyId?: string;
    readonly policyVersion?: number;
  }
  | { readonly kind: "deny"; readonly reason: string }
  | { readonly kind: "ask"; readonly reason?: string }
  | { readonly kind: "cancel" };

export type CompanionToolLoopApprovalOutcome =
  | "allowed-once"
  | "rejected"
  | "cancelled"
  | "unavailable";

export interface CompanionToolLoopApprovalRequest {
  readonly toolName?: string;
  readonly callId?: string;
  readonly agent?: unknown;
  readonly reason?: string;
  readonly displayReason?: string;
  readonly signal?: AbortSignal;
  /** Optional: the exact arguments of the tool call this approval request is about. */
  readonly arguments?: unknown;
}

/** Value returned by `tool.execute`; also the JSON text the model sees as the tool result. */
export interface CompanionToolLoopToolValue {
  readonly ok: true;
  readonly output: Readonly<Record<string, unknown>>;
  readonly executedVia: "owner_grant" | "auto_allowed" | "owner_confirmed";
}

export interface CompanionToolLoopToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly output: {
    readonly schema: Readonly<Record<string, unknown>>;
    readonly render: (
      args: unknown,
      value: CompanionToolLoopToolValue,
    ) => readonly { readonly type: "text"; readonly text: string }[];
  };
  readonly execute: (
    args: unknown,
    exec: CompanionToolLoopToolExecContext,
  ) => Promise<CompanionToolLoopToolValue>;
}

export interface CompanionToolLoopOptions {
  /** Default-off gate: only a literal `true` constructs a loop; everything else returns null. */
  readonly enabled?: boolean;
  readonly gateway: CompanionCapabilityGateway;
  readonly grantRequestService: CompanionCapabilityGrantRequestService;
  readonly registryStore: CompanionCapabilityRegistryStore;
  /** Optional read-only budget preflight source (the same invocation audit table as the Gateway). */
  readonly invocationsStore?: CompanionCapabilityInvocationStore;
  /** Optional; defaults to the built-in system_status manifest's id in the registry. */
  readonly capabilityId?: string;
  readonly now?: () => string;
  /** Request ledger TTL (the request store allows 1..120000 ms; default 60000). */
  readonly requestTtlMs?: number;
  /** Host-side wait cap before cancelling a pending request (default 55000). */
  readonly approvalTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export interface CompanionToolLoopPendingApproval {
  readonly requestId: string;
  readonly callId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly expiresAt: string;
}

export interface CompanionToolLoopDiagnostics {
  readonly approvalRequests: number;
  readonly replayRejections: number;
  readonly approvalTimeouts: number;
  readonly approvalCancellations: number;
  readonly pendingApprovals: number;
}

/**
 * Read-only live-policy view for the host runner's turn preflight. No side effect: it never
 * submits a request, issues a grant, writes an audit row or executes a handler.
 */
export interface CompanionToolLoopPolicySnapshot {
  readonly outcome: "auto_allowed" | "owner_confirm" | "deny" | "unavailable";
  readonly reasonCode: string;
  readonly autoAllowed: boolean;
  readonly budgetExhausted: boolean;
}

interface LoopIdentity {
  readonly agentId: string;
  readonly sessionId: string;
}

interface LoopCallRecord {
  readonly requestId: string;
  readonly binding: CompanionCapabilityGrantRequestBinding;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** True only for a plain empty object: DSH args for a no-arg tool must be `{}`. */
export function isCompanionToolLoopEmptyArgs(value: unknown): boolean {
  return isPlainRecord(value) && Object.keys(value).length === 0;
}

function readAgentIdentity(value: unknown): LoopIdentity | null {
  if (typeof value !== "object" || value === null) return null;
  const agent = value as { readonly id?: unknown; readonly session?: unknown };
  if (typeof agent.id !== "string" || agent.id.length === 0) return null;
  const session = agent.session;
  if (typeof session !== "object" || session === null) return null;
  const sid = (session as { readonly id?: unknown }).id;
  if (typeof sid !== "string" || sid.length === 0) return null;
  return { agentId: agent.id, sessionId: sid };
}

function callKeyOf(sessionId: string, callId: string): string {
  return `${sessionId}\u0000${callId}`;
}

function copyGatewayOutput(output: CompanionCapabilityGatewayOutput): Readonly<Record<string, unknown>> {
  const clean: Record<string, unknown> = { service: output.service, readOnly: output.readOnly };
  for (const key of ["companion", "status", "version"] as const) {
    const value = (output as unknown as Record<string, unknown>)[key];
    if (typeof value === "string") clean[key] = value;
  }
  return Object.freeze(clean);
}

function toToolValue(data: CompanionCapabilityGatewayExecuted): CompanionToolLoopToolValue {
  return Object.freeze({
    ok: true as const,
    output: copyGatewayOutput(data.output),
    executedVia: data.executedVia,
  });
}

function checkNonNegativeInteger(value: unknown, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`CompanionToolLoop ${label} is invalid`);
  }
  return value;
}

/**
 * Default-off factory. `enabled` must be the literal boolean true; missing/false/anything else
 * returns null before reading any other option (so an omitted switch can never construct a loop).
 */
export function createCompanionToolLoop(options: CompanionToolLoopOptions | null | undefined): CompanionToolLoop | null {
  if (!isPlainRecord(options) || options.enabled !== true) return null;
  return new CompanionToolLoop(options);
}

export class CompanionToolLoop {
  readonly tool: CompanionToolLoopToolDefinition;
  readonly capabilityId: string;
  readonly scope = COMPANION_TOOL_LOOP_SCOPE;

  private readonly gateway: CompanionCapabilityGateway;
  private readonly grantRequestService: CompanionCapabilityGrantRequestService;
  private readonly registryStore: CompanionCapabilityRegistryStore;
  private readonly invocationsStore: CompanionCapabilityInvocationStore | null;
  private readonly now: () => string;
  private readonly requestTtlMs: number;
  private readonly approvalTimeoutMs: number;
  private readonly pollIntervalMs: number;

  private readonly callRecords = new Map<string, LoopCallRecord>();
  /** callKeys whose preExecute already returned owner_confirm/ask (DSH runs execute only after an allow). */
  private readonly askedCallKeys = new Set<string>();
  private readonly askedCallArguments = new Map<string, unknown>();
  private readonly cancelledCallKeys = new Set<string>();
  private readonly executedCallKeys = new Set<string>();
  private readonly pendingApprovals = new Map<string, CompanionToolLoopPendingApproval>();
  private readonly pendingSettlers = new Map<string, (outcome: CompanionToolLoopApprovalOutcome) => void>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  private diagnostics = {
    approvalRequests: 0,
    replayRejections: 0,
    approvalTimeouts: 0,
    approvalCancellations: 0,
  };

  constructor(options: CompanionToolLoopOptions) {
    if (!isPlainRecord(options) || options.enabled !== true) {
      throw new TypeError("CompanionToolLoop requires enabled: true");
    }
    if (!options.gateway || typeof options.gateway.executeWithOwnerGrant !== "function"
      || typeof options.gateway.execute !== "function") {
      throw new TypeError("CompanionToolLoop requires a CompanionCapabilityGateway");
    }
    if (!options.grantRequestService || typeof options.grantRequestService.submit !== "function"
      || typeof options.grantRequestService.redeemForToolCall !== "function"
      || typeof options.grantRequestService.get !== "function") {
      throw new TypeError("CompanionToolLoop requires a CompanionCapabilityGrantRequestService");
    }
    if (!options.registryStore || typeof options.registryStore.resolveCapabilityPolicy !== "function"
      || typeof options.registryStore.getCapability !== "function") {
      throw new TypeError("CompanionToolLoop requires a CompanionCapabilityRegistryStore");
    }
    if (options.now !== undefined && typeof options.now !== "function") throw new TypeError("now must be a function");

    const registry = options.registryStore;
    let capabilityId = options.capabilityId;
    if (capabilityId === undefined) {
      const listed = typeof registry.listCapabilities === "function" ? registry.listCapabilities() : [];
      capabilityId = listed.find((m) => m.stableKey === COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY)?.id;
    }
    if (typeof capabilityId !== "string" || capabilityId.length === 0) {
      throw new TypeError("CompanionToolLoop requires the registered builtin system_status capability");
    }
    const manifest = registry.getCapability(capabilityId);
    if (!manifest) throw new TypeError("CompanionToolLoop capability is not registered");
    if (manifest.stableKey !== COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY) {
      throw new TypeError("CompanionToolLoop only accepts the builtin read-only system_status capability");
    }
    if (manifest.enabled !== true || manifest.productionReady !== true || manifest.riskClass !== "read"
      || manifest.idempotent !== true || manifest.effectKind !== "none_read"
      || manifest.toolProvider !== "host_gateway") {
      throw new TypeError("CompanionToolLoop capability manifest is not a safe read-only builtin");
    }

    this.gateway = options.gateway;
    this.grantRequestService = options.grantRequestService;
    this.registryStore = registry;
    this.invocationsStore = options.invocationsStore ?? null;
    this.capabilityId = capabilityId;
    this.now = options.now ?? (() => new Date().toISOString());
    this.requestTtlMs = checkNonNegativeInteger(
      options.requestTtlMs, COMPANION_TOOL_LOOP_DEFAULT_REQUEST_TTL_MS, 1, MAX_APPROVAL_WAIT_TTL_MS, "requestTtlMs",
    );
    this.approvalTimeoutMs = checkNonNegativeInteger(
      options.approvalTimeoutMs, COMPANION_TOOL_LOOP_DEFAULT_APPROVAL_TIMEOUT_MS, 1, 120_000, "approvalTimeoutMs",
    );
    this.pollIntervalMs = checkNonNegativeInteger(
      options.pollIntervalMs, COMPANION_TOOL_LOOP_DEFAULT_POLL_INTERVAL_MS, 1, 5_000, "pollIntervalMs",
    );

    const tool: CompanionToolLoopToolDefinition = {
      name: COMPANION_TOOL_LOOP_TOOL_NAME,
      description: COMPANION_TOOL_LOOP_TOOL_DESCRIPTION,
      parameters: Object.freeze({}),
      output: {
        schema: Object.freeze({
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean", const: true, required: true },
            output: { type: "object", additionalProperties: true, required: true },
            executedVia: { type: "string", enum: ["owner_grant", "auto_allowed"], required: true },
          },
        }),
        render: (_args, value) => [{ type: "text" as const, text: JSON.stringify(value) }],
      },
      execute: async (args, exec) => await this.executeTool(args, exec),
    };
    this.tool = Object.freeze(tool);
  }

  getDiagnostics(): CompanionToolLoopDiagnostics {
    return Object.freeze({
      ...this.diagnostics,
      pendingApprovals: this.pendingApprovals.size,
    });
  }

  pendingApprovalCount(): number {
    return this.pendingApprovals.size;
  }

  /**
   * Read-only preflight view of the same live policy `preExecute` reads. It is advisory only:
   * the authoritative gate is still the scoped `preExecute`/`onApprovalRequest` path during the
   * turn (a policy can change between this read and the actual call).
   */
  peekPolicy(): CompanionToolLoopPolicySnapshot {
    try {
      const decision = this.registryStore.resolveCapabilityPolicy(this.capabilityId, {
        scope: COMPANION_TOOL_LOOP_SCOPE,
        now: this.now(),
      });
      return Object.freeze({
        outcome: decision.outcome,
        reasonCode: decision.reasonCode,
        autoAllowed: decision.autoAllowed === true,
        budgetExhausted: this.budgetExhausted(decision.budget),
      });
    } catch {
      return Object.freeze({
        outcome: "unavailable" as const,
        reasonCode: "CAPABILITY_POLICY_UNAVAILABLE",
        autoAllowed: false,
        budgetExhausted: false,
      });
    }
  }

  listPendingApprovals(): readonly CompanionToolLoopPendingApproval[] {
    return [...this.pendingApprovals.values()].map((p) => Object.freeze({ ...p }));
  }

  /**
   * Call inside DSH agent `setup(agentCtx)`. Uses the public per-agent restrict API to filter
   * inherited tools down to the single allowlisted name (register the tool on the root/global
   * scope, not in the setup, because a scope's own registrations are not filtered by restrict).
   */
  restrictAgentTools(agentCtx: unknown): void {
    if (this.disposed) throw new Error("COMPANION_TOOL_LOOP_DISPOSED");
    const tools = (agentCtx as { readonly tools?: { readonly restrict?: (input: unknown) => unknown } } | null)?.tools;
    if (!tools || typeof tools.restrict !== "function") {
      throw new TypeError("CompanionToolLoop.restrictAgentTools requires agentCtx.tools.restrict");
    }
    tools.restrict({ allow: [COMPANION_TOOL_LOOP_TOOL_NAME] });
  }

  /**
   * DSH `tools/pre-execute` waterfall handler. Must be mounted on the Companion tool-loop agent
   * scope (the module does not wire the host). Never reads model arguments for capability id,
   * scope or grant evidence.
   */
  readonly preExecute = async (
    exec: CompanionToolLoopToolExecContext,
    next?: () => Promise<CompanionToolLoopPreToolDecision> | CompanionToolLoopPreToolDecision,
  ): Promise<CompanionToolLoopPreToolDecision> => {
    if (this.disposed) return { kind: "deny", reason: "COMPANION_TOOL_LOOP_DISPOSED" };
    if (!exec || exec.name !== COMPANION_TOOL_LOOP_TOOL_NAME) {
      return { kind: "deny", reason: COMPANION_TOOL_LOOP_ERROR_CODES.TOOL_NOT_ALLOWED };
    }
    const identity = readAgentIdentity(exec.agent);
    if (identity === null) {
      return { kind: "deny", reason: COMPANION_TOOL_LOOP_ERROR_CODES.NO_AGENT };
    }
    if (!isCompanionToolLoopEmptyArgs(exec.arguments === undefined ? {} : exec.arguments)) {
      return { kind: "deny", reason: COMPANION_TOOL_LOOP_ERROR_CODES.UNEXPECTED_TOOL_ARGUMENTS };
    }
    let decision: ReturnType<CompanionCapabilityRegistryStore["resolveCapabilityPolicy"]>;
    try {
      decision = this.registryStore.resolveCapabilityPolicy(this.capabilityId, {
        scope: COMPANION_TOOL_LOOP_SCOPE,
        now: this.now(),
      });
    } catch {
      return { kind: "deny", reason: COMPANION_TOOL_LOOP_ERROR_CODES.CAPABILITY_POLICY_UNAVAILABLE };
    }
    if (decision.outcome === "deny") {
      return { kind: "deny", reason: `CAPABILITY_POLICY_DENIED:${decision.reasonCode}` };
    }
    const manifest = this.registryStore.getCapability(this.capabilityId);
    const pdpDecision = evaluateToolPolicy(manifest ?? null, {
      policyDecision: decision,
      scope: COMPANION_TOOL_LOOP_SCOPE,
    });
    if (pdpDecision.kind === "deny") {
      return { kind: "deny", reason: `CAPABILITY_POLICY_DENIED:${pdpDecision.reasonCode}` };
    }
    if (pdpDecision.kind === "allow_policy") {
      return this.budgetExhausted(decision.budget)
        ? { kind: "deny", reason: COMPANION_TOOL_LOOP_ERROR_CODES.CAPABILITY_BUDGET_EXCEEDED }
        : {
          kind: "allow",
          allowPolicy: true,
          policyId: pdpDecision.policyId,
          policyVersion: pdpDecision.policyVersion,
        };
    }
    if (pdpDecision.kind === "ask_owner") {
      if (this.budgetExhausted(decision.budget)) {
        return { kind: "deny", reason: COMPANION_TOOL_LOOP_ERROR_CODES.CAPABILITY_BUDGET_EXCEEDED };
      }
      const callId = typeof exec.callId === "string" ? exec.callId : "";
      if (callId.length > 0) {
        const askKey = callKeyOf(identity.sessionId, callId);
        this.askedCallKeys.add(askKey);
        this.askedCallArguments.set(askKey, exec.arguments === undefined ? {} : exec.arguments);
      }
      return { kind: "ask", reason: COMPANION_TOOL_LOOP_ASK_REASON };
    }
    return { kind: "deny", reason: "CAPABILITY_POLICY_UNSUPPORTED" };
  };

  /** Read-only budget preflight. Absent invocation store = skip (Gateway still enforces). */
  private budgetExhausted(budget: { readonly maxCallsPerWindow: number; readonly windowSeconds: number } | null): boolean {
    if (this.invocationsStore === null || budget === null) return false;
    try {
      const nowIso = this.now();
      const windowStart = new Date(Date.parse(nowIso) - budget.windowSeconds * 1000).toISOString();
      const used = this.invocationsStore.countExecutedInWindow(this.capabilityId, windowStart, nowIso);
      return used >= budget.maxCallsPerWindow;
    } catch {
      return true;
    }
  }

  /**
   * DSH `approval/request` waterfall handler. This is the only bridge which asks the existing
   * CompanionCapabilityGrantRequestService for a pending owner decision. It never issues a grant.
   */
  readonly onApprovalRequest = async (
    req: CompanionToolLoopApprovalRequest,
    next?: () => Promise<CompanionToolLoopApprovalOutcome> | CompanionToolLoopApprovalOutcome,
  ): Promise<CompanionToolLoopApprovalOutcome> => {
    if (this.disposed) return "unavailable";
    if (!req || req.toolName !== COMPANION_TOOL_LOOP_TOOL_NAME) {
      if (typeof next === "function") return await next();
      return "unavailable";
    }
    const identity = readAgentIdentity(req.agent);
    const callId = typeof req.callId === "string" ? req.callId : "";
    if (identity === null || callId.length === 0) return "unavailable";
    const key = callKeyOf(identity.sessionId, callId);
    if (this.callRecords.has(key) || this.executedCallKeys.has(key)) {
      this.diagnostics.replayRejections += 1;
      return "rejected";
    }
    const binding: CompanionCapabilityGrantRequestBinding = {
      capabilityId: this.capabilityId,
      scope: COMPANION_TOOL_LOOP_SCOPE,
      callId,
      agentId: identity.agentId,
      sessionId: identity.sessionId,
    };
    let view;
    const argsSnapshot = this.askedCallArguments.get(key)
      ?? (isPlainRecord(req.arguments) ? req.arguments : {});
    try {
      const submitted = this.grantRequestService.submit({ ...binding, ttlMs: this.requestTtlMs, args: argsSnapshot });
      if (!submitted.ok) {
        if (submitted.code === "GRANT_REQUEST_POLICY_DENIED"
          || submitted.code === "GRANT_REQUEST_NOT_FOUND"
          || submitted.code === "GRANT_REQUEST_UNSUPPORTED") {
          return "rejected";
        }
        return "unavailable";
      }
      view = submitted.data;
    } catch {
      return "unavailable";
    }
    this.diagnostics.approvalRequests += 1;
    this.callRecords.set(key, { requestId: view.requestId, binding });
    this.pendingApprovals.set(view.requestId, Object.freeze({
      requestId: view.requestId,
      callId,
      agentId: identity.agentId,
      sessionId: identity.sessionId,
      expiresAt: view.expiresAt,
    }));
    try {
      const outcome = await this.waitForApproval(view.requestId, binding, req.signal);
      if (outcome === "cancelled") this.cancelledCallKeys.add(key);
      return outcome;
    } finally {
      this.pendingApprovals.delete(view.requestId);
      this.pendingSettlers.delete(view.requestId);
    }
  };

  private waitForApproval(
    requestId: string,
    binding: CompanionCapabilityGrantRequestBinding,
    signal?: AbortSignal,
  ): Promise<CompanionToolLoopApprovalOutcome> {
    return new Promise<CompanionToolLoopApprovalOutcome>((resolve) => {
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const startedEpochMs = Date.now();
      const finish = (outcome: CompanionToolLoopApprovalOutcome): void => {
        if (finished) return;
        finished = true;
        if (timer !== null) { clearTimeout(timer); this.timers.delete(timer); timer = null; }
        try { signal?.removeEventListener("abort", onAbort); } catch { /* ignore */ }
        this.pendingSettlers.delete(requestId);
        resolve(outcome);
      };
      const onAbort = (): void => {
        if (finished) return;
        try { this.grantRequestService.cancel(requestId, binding); } catch { /* fail closed */ }
        this.diagnostics.approvalCancellations += 1;
        finish("cancelled");
      };
      this.pendingSettlers.set(requestId, finish);

      const check = (): void => {
        if (finished) return;
        if (timer !== null) { this.timers.delete(timer); timer = null; }
        if (this.disposed) { finish("unavailable"); return; }
        if (signal?.aborted) { onAbort(); return; }
        let view: ReturnType<CompanionCapabilityGrantRequestService["get"]> = null;
        try { view = this.grantRequestService.get(requestId); } catch { finish("unavailable"); return; }
        if (view === null) { finish("unavailable"); return; }
        const ticketMode = typeof this.grantRequestService.usesApprovalTickets === "function"
          && this.grantRequestService.usesApprovalTickets();
        if (view.state === "allowed") { finish("allowed-once"); return; }
        if (view.state === "denied") { finish("rejected"); return; }
        if (view.state === "cancelled") { finish("cancelled"); return; }
        if (view.state === "expired") { this.diagnostics.approvalTimeouts += 1; finish("cancelled"); return; }
        if (view.state === "consumed") { finish(ticketMode ? "allowed-once" : "cancelled"); return; }
        // pending: read-time expiry is the authority; the service's expireDue is idempotent.
        const nowMs = Date.parse(this.now());
        const expiresMs = Date.parse(view.expiresAt);
        if (Number.isFinite(nowMs) && Number.isFinite(expiresMs) && nowMs >= expiresMs) {
          try { this.grantRequestService.expireDue(this.now()); } catch { /* next check re-reads */ }
        } else if (Date.now() - startedEpochMs >= this.approvalTimeoutMs) {
          // Local wait window ended: the model is told "cancelled" now, so the still-pending
          // ticket MUST be closed in the same place — no zombie pending window a late owner
          // click could still approve. Runtime close (APPROVAL_TIMEOUT), never owner-labelled.
          try { this.grantRequestService.expireDue(this.now()); } catch { /* fail closed */ }
          try {
            if (typeof this.grantRequestService.closePendingTicketOnWaitTimeout === "function") {
              this.grantRequestService.closePendingTicketOnWaitTimeout(requestId);
            } else {
              this.grantRequestService.cancel(requestId, binding);
            }
          } catch { /* fail closed */ }
          this.diagnostics.approvalTimeouts += 1;
          finish("cancelled");
          return;
        }
        timer = setTimeout(check, this.pollIntervalMs);
        this.timers.add(timer);
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      check();
    });
  }

  /**
   * DSH ToolDefinition.execute. Called only after the tools pipeline allowed the call (the
   * pre-execute `ask` path must have been answered allowed-once by the approval bridge).
   */
  private async executeTool(args: unknown, exec: CompanionToolLoopToolExecContext): Promise<CompanionToolLoopToolValue> {
    if (!isCompanionToolLoopEmptyArgs(args)) {
      throw new Error(COMPANION_TOOL_LOOP_ERROR_CODES.UNEXPECTED_TOOL_ARGUMENTS);
    }
    if (!exec || exec.name !== COMPANION_TOOL_LOOP_TOOL_NAME) {
      throw new Error(COMPANION_TOOL_LOOP_ERROR_CODES.TOOL_NAME_MISMATCH);
    }
    const identity = readAgentIdentity(exec.agent);
    const callId = typeof exec.callId === "string" ? exec.callId : "";
    if (identity === null || callId.length === 0) throw new Error(COMPANION_TOOL_LOOP_ERROR_CODES.NO_AGENT);
    const key = callKeyOf(identity.sessionId, callId);
    if (this.executedCallKeys.has(key)) throw new Error(COMPANION_TOOL_LOOP_ERROR_CODES.CALL_ID_REPLAYED);
    // O2: this call's approval wait was already reported to the model as `cancelled`/timeout.
    // A late execution result must never be returned as ok:true.
    if (this.cancelledCallKeys.has(key)) throw new Error(COMPANION_TOOL_LOOP_ERROR_CODES.CAPABILITY_APPROVAL_REQUIRED);

    let decision: ReturnType<CompanionCapabilityRegistryStore["resolveCapabilityPolicy"]>;
    try {
      decision = this.registryStore.resolveCapabilityPolicy(this.capabilityId, {
        scope: COMPANION_TOOL_LOOP_SCOPE,
        now: this.now(),
      });
    } catch {
      throw new Error(COMPANION_TOOL_LOOP_ERROR_CODES.CAPABILITY_POLICY_UNAVAILABLE);
    }
    if (decision.outcome === "deny") throw new Error(`CAPABILITY_POLICY_DENIED:${decision.reasonCode}`);

    const manifest = this.registryStore.getCapability(this.capabilityId);
    const pdpDecision = evaluateToolPolicy(manifest ?? null, {
      policyDecision: decision,
      scope: COMPANION_TOOL_LOOP_SCOPE,
    });
    if (pdpDecision.kind === "deny") {
      throw new Error(`CAPABILITY_POLICY_DENIED:${pdpDecision.reasonCode}`);
    }
    if (pdpDecision.kind === "allow_policy") {
      // Policy-approved execution goes through the single gateway PDP entry, never a private branch.
      this.executedCallKeys.add(key);
      const allowedResult = await this.gateway.authorizeAndExecute(this.capabilityId, { scope: COMPANION_TOOL_LOOP_SCOPE });
      if (!allowedResult.ok) throw new Error(allowedResult.code);
      if (allowedResult.data.outcome !== "executed") throw new Error(COMPANION_TOOL_LOOP_ERROR_CODES.CAPABILITY_APPROVAL_REQUIRED);
      return toToolValue(allowedResult.data);
    }

    const record = this.callRecords.get(key);
    if (!record && this.askedCallKeys.has(key)) {
      // Single approval ownership: a host approval result that missed our bridge is never
      // converted into a self-minted grant. Refuse safely; caller may start a fresh attempt.
      this.askedCallKeys.delete(key);
      throw new Error("APPROVAL_BRIDGE_MISS");
    }
    if (!record) throw new Error(COMPANION_TOOL_LOOP_ERROR_CODES.OWNER_GRANT_REQUEST_MISSING);
    if (typeof this.grantRequestService.usesApprovalTickets === "function"
      && this.grantRequestService.usesApprovalTickets()) {
      // Ticket-backed flow: execution was enqueued atomically with owner approval and performed
      // once by the execution pump. Read back the persisted result; never execute a second time.
      this.executedCallKeys.add(key);
      const execInfo = this.grantRequestService.getTicketExecutionResult(record.requestId);
      if (!execInfo || execInfo.ticketStatus !== "consumed") {
        throw new Error(COMPANION_TOOL_LOOP_ERROR_CODES.CAPABILITY_APPROVAL_REQUIRED);
      }
      if (execInfo.commandState === "failed") {
        throw new Error(execInfo.errorCode ?? "HANDLER_EXECUTION_FAILED");
      }
      if (execInfo.commandState !== "succeeded" || !isPlainRecord(execInfo.result)) {
        throw new Error("OWNER_EXECUTION_PENDING");
      }
      return toToolValue({
        outcome: "executed",
        output: execInfo.result as unknown as CompanionCapabilityGatewayOutput,
        auditId: record.requestId,
        durationMs: 0,
        executedVia: "owner_grant",
      });
    }
    this.executedCallKeys.add(key);
    const redeemed = await this.grantRequestService.redeemForToolCall(record.requestId, record.binding);
    if (!redeemed.ok) throw new Error(redeemed.code);
    if (redeemed.data.outcome !== "executed") throw new Error(COMPANION_TOOL_LOOP_ERROR_CODES.CAPABILITY_APPROVAL_REQUIRED);
    return toToolValue(redeemed.data);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const settle of [...this.pendingSettlers.values()]) settle("unavailable");
    this.pendingSettlers.clear();
    this.pendingApprovals.clear();
  }
}

/**
 * Minimal structural host seam for a future (NOT yet wired) Host integration: register the ONE
 * tool globally and attach the TWO waterfall handlers on the Companion agent scope. The host
 * must also call `loop.restrictAgentTools(agentCtx)` in that agent's `setup(agentCtx)`. This
 * helper does not import or modify any DSH/Host service; it only calls the shapes passed in.
 */
export interface CompanionToolLoopHostLike {
  readonly tools: { readonly register: (tool: CompanionToolLoopToolDefinition) => unknown };
  readonly on: (event: string, handler: unknown) => unknown;
}

export function installCompanionToolLoop(loop: CompanionToolLoop, host: CompanionToolLoopHostLike): () => void {
  if (!loop || typeof loop.tool?.name !== "string") throw new TypeError("installCompanionToolLoop requires a loop");
  if (!host || typeof host.on !== "function" || typeof host.tools?.register !== "function") {
    throw new TypeError("installCompanionToolLoop requires host.tools.register and host.on");
  }
  const disposers: Array<() => void> = [];
  const keep = (value: unknown): void => {
    if (typeof value === "function") disposers.push(value as () => void);
    else if (value && typeof (value as { dispose?: unknown }).dispose === "function") {
      disposers.push(() => (value as { dispose: () => void }).dispose());
    }
  };
  keep(host.tools.register(loop.tool));
  keep(host.on("tools/pre-execute", loop.preExecute));
  keep(host.on("approval/request", loop.onApprovalRequest));
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch { /* best effort */ }
    }
    loop.dispose();
  };
}
