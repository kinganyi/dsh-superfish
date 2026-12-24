/**
 * Phase 0 v1 frozen contract — One Self Turn Engine, `ownerMode` & Inline Tool PEP (WP6).
 *
 * Sources:
 * - `01` §5.7 (1): `ownerMode` three-value closed set (`owner_assigned`, `delegated_bot`,
 *   `autonomous_policy`) and explicit rejection of legacy aliases (`'auto'`, `'system'`, `'null'`).
 * - `01` §4.2: `sf_one_self_turns` DDL (`origin_surface` and `state` CHECK orders),
 *   `pending_action_json` shape, async start `{ turnId, userMessageId }` and inline human gate flow.
 * - HF-CAP-1 (`HF-后端契约核实报告.md` §1): verified on real DSH 0.4 compiled tools pipeline:
 *   - `ctx.tools.execute({ calls, signal })` runs WITHOUT `agent`/`session` and has NO `assertLiveRoot`
 *     check — Route A (unscoped in-memory batch) is recommended and gives 0 new left-sidebar sessions.
 *   - `log` without `agent` THROWS (`agent.session.append` on undefined); native `{kind:'ask'}` without
 *     `agent` yields `APPROVAL_UNAVAILABLE`, and even with `agent` host `user-approval` requires an open turn.
 *   - Pipeline does NOT validate whether an `agent` object is a genuine live `Agent` (HF-CAP-1 E4), so
 *     `agentContextRef` must be resolved server-side from a trusted session record, never trusted raw from client.
 *   - Therefore PEP for One Self runs via global `tools/pre-execute` returning ONLY `allow` or `deny`;
 *     owner approval is mediated by SuperFish's own durable ticket + turn `awaiting_owner` state.
 *
 * Purity: zero imports; pure types, `as const` sets and pure functions.
 */

export const CONTRACT_ONESELF_SCHEMA_VERSION = 1 as const;

/** `ownerMode` closed set (`01` §5.7 (1) order). */
export const OWNER_MODES = ["owner_assigned", "delegated_bot", "autonomous_policy"] as const;
export type OwnerMode = (typeof OWNER_MODES)[number];

/** `sf_one_self_turns.state` CHECK closed set (DDL order, `01` line 816–818). */
export const ONE_SELF_TURN_STATES = [
  "queued",
  "running_model",
  "awaiting_owner",
  "executing_tool",
  "completed",
  "failed",
  "cancelled",
] as const;
export type OneSelfTurnState = (typeof ONE_SELF_TURN_STATES)[number];

/** `sf_one_self_turns.origin_surface` CHECK closed set (DDL order, `01` line 815). */
export const ONE_SELF_ORIGIN_SURFACES = [
  "home",
  "overlay_pet",
  "side_tab",
  "quick_modal",
  "external",
] as const;
export type OneSelfOriginSurface = (typeof ONE_SELF_ORIGIN_SURFACES)[number];

/** Non-terminal turn states that reconnect/resume (`01` §4.2 line 840). */
export const ONE_SELF_ACTIVE_TURN_STATES = ["running_model", "awaiting_owner", "executing_tool"] as const;

/** Inline owner approval scope options offered in the conversation bubble (`01` §4.2 line 846). */
export const ONE_SELF_APPROVAL_SCOPES = ["once", "thread_readonly"] as const;
export type OneSelfApprovalScope = (typeof ONE_SELF_APPROVAL_SCOPES)[number];

/** Host `tools/pre-execute` verdict kinds permitted for One Self (never `'ask'`). */
export const ONE_SELF_HOST_PRE_EXECUTE_KINDS = ["allow", "deny"] as const;

export const ONE_SELF_API_PREFIX = "/one-self" as const;

/**
 * Pure reference describing how a One Self host tool call relates to a host `Agent`/session.
 * It is a serializable descriptor — NEVER a live `Agent` handle and NEVER a `WeakMap` key.
 * - `{ kind: "none" }` (HF-CAP-1 Route A, default): call `ctx.tools.execute` without `agent`, `log`
 *   or `toolStep`; zero session log events, zero left-sidebar sessions; only global PEP guards route.
 * - `{ kind: "bound_root_session" }`: server-resolved real root session context for tools that
 *   dereference `exec.agent` (e.g. `web_search`, `present`, `todo_write`); `hostSessionId` must be
 *   verified against the turn's own session binding before resolving any live handle.
 */
export type OneSelfAgentContextRef =
  | { readonly kind: "none" }
  | {
      readonly kind: "bound_root_session";
      readonly hostSessionId: string;
      readonly botId: string | null;
      /** Expected session workspace cwd (`session.header.cwd`) for explicit workdir pinning. */
      readonly sessionCwd: string | null;
    };

/** Full tool-batch context passed to the One Self host tool adapter (pure data, no live `Agent`). */
export type OneSelfToolExecutionContextDto =
  | {
      readonly mode: "unscoped_memory_batch";
      readonly agentContextRef: { readonly kind: "none" };
      /** Must stay `false` in unscoped mode: `log` without `agent` throws in `batch.ts`. */
      readonly sessionLog: { readonly enabled: false };
      /** Explicit cwd passed in tool args (e.g. `pwsh` `workdir`); never relies on per-agent cwd. */
      readonly explicitWorkdir?: string;
    }
  | {
      readonly mode: "bound_root_session";
      readonly agentContextRef: {
        readonly kind: "bound_root_session";
        readonly hostSessionId: string;
        readonly botId: string | null;
        readonly sessionCwd: string | null;
      };
      /** If `enabled`, `turn` and `step` must be supplied together with a real `agent`. */
      readonly sessionLog: { readonly enabled: boolean; readonly turn?: number; readonly step?: number };
      readonly explicitWorkdir?: string;
    };

export interface OneSelfToolCallBlockDto {
  readonly type: "tool-call";
  readonly id: string;
  readonly name: string;
  /** JSON string of tool arguments (host `ToolCallBlock.arguments` format per HF-CAP-1 §1.1). */
  readonly arguments: string;
}

/**
 * Host `ctx.tools.execute` batch plan description (what fields the adapter is allowed to pass).
 * In Route A (`unscoped_memory_batch`), `omitAgent`/`omitLog`/`omitToolStep` are ALL `true`.
 */
export interface OneSelfHostToolBatchPlanDto {
  readonly calls: readonly OneSelfToolCallBlockDto[];
  readonly maxParallelToolCalls: number;
  readonly omitAgent: boolean;
  readonly omitLog: boolean;
  readonly omitToolStep: boolean;
  readonly log?: { readonly turn: number; readonly step: number };
}

export type OneSelfToolBatchPlanResultDto =
  | { readonly ok: true; readonly plan: OneSelfHostToolBatchPlanDto }
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * Pure validator/builder for a One Self host tool batch plan enforcing HF-CAP-1 §1.5 rules:
 * - never pass `log` or `toolStep` without `agent` (`omitLog` false with `agentContextRef.kind === 'none'` is rejected);
 * - never invent an agent object from client input;
 * - `maxParallelToolCalls` defaults to 1.
 */
export function buildOneSelfToolBatchPlan(
  context: OneSelfToolExecutionContextDto,
  calls: readonly OneSelfToolCallBlockDto[],
): OneSelfToolBatchPlanResultDto {
  if (!Array.isArray(calls) || calls.length === 0) {
    return { ok: false, code: "EMPTY_TOOL_CALLS", message: "Tool batch must contain at least one call" };
  }
  for (const c of calls) {
    if (!c || typeof c.id !== "string" || c.id.trim().length === 0 || typeof c.name !== "string" || c.name.trim().length === 0) {
      return { ok: false, code: "INVALID_TOOL_CALL", message: "Each tool call needs non-empty id and name" };
    }
    if (typeof c.arguments !== "string") {
      return { ok: false, code: "INVALID_TOOL_ARGUMENTS", message: "Tool call arguments must be a JSON string" };
    }
  }
  if (context.agentContextRef.kind === "none") {
    if (context.sessionLog.enabled !== false) {
      return {
        ok: false,
        code: "LOG_REQUIRES_AGENT",
        message: "Session log requires a bound root session agent; disable sessionLog for unscoped execution",
      };
    }
    return {
      ok: true,
      plan: {
        calls,
        maxParallelToolCalls: 1,
        omitAgent: true,
        omitLog: true,
        omitToolStep: true,
      },
    };
  }
  if (typeof context.agentContextRef.hostSessionId !== "string" || context.agentContextRef.hostSessionId.trim().length === 0) {
    return { ok: false, code: "MISSING_SESSION_CONTEXT", message: "bound_root_session requires a verified hostSessionId" };
  }
  if (context.sessionLog.enabled) {
    const turn = context.sessionLog.turn;
    const step = context.sessionLog.step;
    if (!Number.isSafeInteger(turn) || (turn as number) < 1 || !Number.isSafeInteger(step) || (step as number) < 1) {
      return { ok: false, code: "INVALID_LOG_COORDINATE", message: "sessionLog requires positive integer turn and step" };
    }
    return {
      ok: true,
      plan: {
        calls,
        maxParallelToolCalls: 1,
        omitAgent: false,
        omitLog: false,
        omitToolStep: true,
        log: { turn: turn as number, step: step as number },
      },
    };
  }
  return {
    ok: true,
    plan: {
      calls,
      maxParallelToolCalls: 1,
      omitAgent: false,
      omitLog: true,
      omitToolStep: true,
    },
  };
}

export type OneSelfHostPreExecuteVerdictDto =
  | { readonly kind: "allow" }
  | { readonly kind: "deny"; readonly reason: string };

/**
 * Map SuperFish PEP decision to host `tools/pre-execute` verdict.
 * NEVER returns `{ kind: "ask" }` (HF-CAP-1: `ask` fails with `APPROVAL_UNAVAILABLE` without open native turn).
 * `ask_owner` is surfaced by SuperFish's own inline ticket state machine (`awaiting_owner`), so at the
 * host hook boundary an unapproved call is held/denied until a ticket has been consumed.
 */
export function toOneSelfHostPreExecuteVerdict(
  pep: { readonly kind: "allow_policy" | "ask_owner" | "deny"; readonly reasonCode?: string },
): OneSelfHostPreExecuteVerdictDto {
  if (pep.kind === "allow_policy") return { kind: "allow" };
  if (pep.kind === "ask_owner") return { kind: "deny", reason: "HUMAN_GATE_TICKET_REQUIRED" };
  return { kind: "deny", reason: typeof pep.reasonCode === "string" && pep.reasonCode.length > 0 ? pep.reasonCode : "PDP_DENIED" };
}

/** `pending_action_json` structure stored on `sf_one_self_turns` (`01` line 825). */
export interface OneSelfPendingActionDto {
  readonly requestId: string;
  readonly capabilityId: string;
  readonly actionDigest: string;
  readonly argsSummary: string;
}

export interface OneSelfTurnDto {
  readonly turnId: string;
  readonly threadId: string;
  readonly originSurface: OneSelfOriginSurface;
  readonly state: OneSelfTurnState;
  readonly modelRefJson: string | null;
  readonly userMessageId: string;
  readonly assistantMessageId: string | null;
  readonly stepCount: number;
  readonly maxSteps: number;
  readonly budgetReservationId: string | null;
  readonly pendingAction: OneSelfPendingActionDto | null;
  readonly lastErrorCode: string | null;
  readonly lastErrorMessageZh: string | null;
  readonly cancelRequested: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface OneSelfTurnAttachmentDto {
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly contentBase64?: string;
  readonly localPathRef?: string;
}

export interface OneSelfTurnStartRequestDto {
  readonly threadId: string;
  readonly text: string;
  readonly attachments?: readonly OneSelfTurnAttachmentDto[];
  readonly clientRequestId: string;
  readonly originSurface: OneSelfOriginSurface;
  readonly ownerMode?: OwnerMode;
  readonly modelRef?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null;
}

export interface OneSelfTurnStartResponseDto {
  readonly turnId: string;
  readonly userMessageId: string;
}

export interface OneSelfInlineApprovalCardDto {
  readonly requestId: string;
  readonly ticketId: string;
  readonly turnId: string;
  readonly threadId: string;
  readonly capabilityId: string;
  readonly displayNameZh: string;
  readonly riskClass: import("./contract-capabilities.ts").CapabilityRiskClass;
  readonly actionDigest: string;
  readonly argsSummary: string;
  readonly allowedScopes: readonly OneSelfApprovalScope[];
  readonly expiresAt: string;
}

export interface OneSelfInlineApprovalDecisionRequestDto {
  readonly requestId: string;
  readonly decision: "allow" | "deny";
  readonly scope: OneSelfApprovalScope;
  /** Client-supplied actor is ignored by backend; route must read authenticated `peer.principal.id`. */
  readonly note?: string;
}

export function isOwnerMode(value: unknown): value is OwnerMode {
  return typeof value === "string" && (OWNER_MODES as readonly string[]).includes(value);
}

export function isOneSelfTurnState(value: unknown): value is OneSelfTurnState {
  return typeof value === "string" && (ONE_SELF_TURN_STATES as readonly string[]).includes(value);
}

export function isOneSelfOriginSurface(value: unknown): value is OneSelfOriginSurface {
  return typeof value === "string" && (ONE_SELF_ORIGIN_SURFACES as readonly string[]).includes(value);
}

export function isOneSelfApprovalScope(value: unknown): value is OneSelfApprovalScope {
  return typeof value === "string" && (ONE_SELF_APPROVAL_SCOPES as readonly string[]).includes(value);
}

export function isOneSelfTurnStartRequest(value: unknown): value is OneSelfTurnStartRequestDto {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.threadId !== "string" || v.threadId.trim().length === 0) return false;
  if (typeof v.text !== "string" || v.text.trim().length === 0) return false;
  if (typeof v.clientRequestId !== "string" || v.clientRequestId.trim().length === 0) return false;
  if (!isOneSelfOriginSurface(v.originSurface)) return false;
  if (v.ownerMode !== undefined && !isOwnerMode(v.ownerMode)) return false;
  if (v.attachments !== undefined) {
    if (!Array.isArray(v.attachments)) return false;
    for (const a of v.attachments) {
      if (typeof a !== "object" || a === null) return false;
      const att = a as Record<string, unknown>;
      if (typeof att.name !== "string" || typeof att.mimeType !== "string" || typeof att.sizeBytes !== "number") {
        return false;
      }
    }
  }
  return true;
}
