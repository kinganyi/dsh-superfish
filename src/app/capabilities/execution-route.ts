/**
 * W2-B K4 — explicit execution-route selection at the approval decision point.
 *
 * Existing approvals all flow through the durable command queue ("pump"). A capability that is
 * explicitly declared for direct execution must not also enqueue a pump command: choosing one
 * route is exclusive, and the ticket CAS in the same store transaction is what forbids a second
 * execution (only one of pending -> consumed can win).
 *
 * `consumeApprovedTicketByRoute` performs the route choice and ticket redemption in one
 * synchronous call: `pump` delegates to `consumeAndEnqueue` (ticket consume + command insert in
 * one transaction); `direct` delegates to `consumeForDirectExecution` (durable direct:... mark,
 * no command row). Both paths CAS the same `pending` row, so a racing pump/direct pair can
 * never both succeed. Default when no declaration exists is `pump`, preserving legacy behavior.
 */
import type {
  ApprovalTicketRecord,
  CapabilityExecutionCommandRecord,
  ConsumeAndEnqueueInput,
} from "../../storage/approval-ticket-store.ts";
import { recomputeTicketActionDigest } from "../../storage/approval-ticket-store.ts";

export const CAPABILITY_EXECUTION_ROUTES = ["pump", "direct"] as const;
export type CapabilityExecutionRoute = (typeof CAPABILITY_EXECUTION_ROUTES)[number];

export type ExecutionRouteErrorCode = "ROUTE_CONFLICT" | "ROUTE_INVALID";

export class ExecutionRouteError extends Error {
  readonly code: ExecutionRouteErrorCode;
  constructor(code: ExecutionRouteErrorCode, message: string) {
    super(message);
    this.name = "ExecutionRouteError";
    this.code = code;
  }
}

export function isCapabilityExecutionRoute(value: unknown): value is CapabilityExecutionRoute {
  return value === "pump" || value === "direct";
}

export interface CapabilityExecutionRouteDeclaration {
  readonly capabilityId: string;
  readonly route: CapabilityExecutionRoute;
}

export interface ResolvedCapabilityExecutionRoute {
  readonly capabilityId: string;
  readonly route: CapabilityExecutionRoute;
  /** `declared` when a capability-specific declaration exists; otherwise `default`. */
  readonly source: "declared" | "default";
}

export interface CapabilityExecutionRouteRegistryOptions {
  /** Legacy compatibility default: existing approvals are queue-pump first. */
  readonly defaultRoute?: CapabilityExecutionRoute;
}

/**
 * Small host-owned declaration table: a capability explicitly declared `pump` keeps the queue,
 * an explicitly `direct` capability never enters it. Re-declaring another route is a conflict.
 */
export class CapabilityExecutionRouteRegistry {
  private readonly declarations = new Map<string, CapabilityExecutionRoute>();
  private readonly defaultRoute: CapabilityExecutionRoute;

  constructor(options: CapabilityExecutionRouteRegistryOptions = {}) {
    const fallback = options.defaultRoute ?? "pump";
    if (!isCapabilityExecutionRoute(fallback)) throw new ExecutionRouteError("ROUTE_INVALID", "默认执行路由不合法");
    this.defaultRoute = fallback;
  }

  declare(capabilityId: string, route: CapabilityExecutionRoute): void {
    if (typeof capabilityId !== "string" || capabilityId.trim().length === 0) {
      throw new ExecutionRouteError("ROUTE_INVALID", "能力标识不合法");
    }
    if (!isCapabilityExecutionRoute(route)) throw new ExecutionRouteError("ROUTE_INVALID", "执行路由不合法");
    const existing = this.declarations.get(capabilityId);
    if (existing !== undefined && existing !== route) {
      throw new ExecutionRouteError("ROUTE_CONFLICT", "同一能力已声明了另一个执行路由");
    }
    this.declarations.set(capabilityId, route);
  }

  resolve(capabilityId: string): ResolvedCapabilityExecutionRoute {
    const declared = this.declarations.get(capabilityId);
    if (declared !== undefined) return { capabilityId, route: declared, source: "declared" };
    return { capabilityId, route: this.defaultRoute, source: "default" };
  }

  isDeclaredDirect(capabilityId: string): boolean {
    return this.declarations.get(capabilityId) === "direct";
  }

  list(): readonly CapabilityExecutionRouteDeclaration[] {
    return Array.from(this.declarations.entries()).map(([capabilityId, route]) => ({ capabilityId, route }));
  }
}

/** The route decision attached to an approval result. `route` is explicit and single-valued. */
export interface ApprovalRouteDecision {
  readonly ticketId: string;
  readonly capabilityId: string;
  readonly route: CapabilityExecutionRoute;
  readonly source: "declared" | "default";
  readonly decidedAt: string;
}

export function decideApprovalExecutionRoute(input: {
  readonly ticketId: string;
  readonly capabilityId: string;
  readonly declaredRoute?: CapabilityExecutionRoute | null;
  readonly now?: string;
}): ApprovalRouteDecision {
  if (input.declaredRoute !== undefined && input.declaredRoute !== null
    && !isCapabilityExecutionRoute(input.declaredRoute)) {
    throw new ExecutionRouteError("ROUTE_INVALID", "审批路由只能是 pump 或 direct");
  }
  const declared = input.declaredRoute ?? null;
  return {
    ticketId: input.ticketId,
    capabilityId: input.capabilityId,
    route: declared ?? "pump",
    source: declared === null ? "default" : "declared",
    decidedAt: input.now ?? new Date().toISOString(),
  };
}

/** Narrow structural port required for route-based ticket redemption. */
export interface ApprovalTicketRouteStore {
  get(ticketId: string): ApprovalTicketRecord | null | undefined;
  consumeAndEnqueue(input: ConsumeAndEnqueueInput): {
    readonly ticket: ApprovalTicketRecord;
    readonly command: CapabilityExecutionCommandRecord;
  };
  consumeForDirectExecution(input: {
    readonly ticketId: string;
    readonly expectedActionDigest: string;
    readonly humanActorId: string;
    readonly nowIso?: string;
  }): ApprovalTicketRecord;
}

export interface ConsumeApprovedTicketByRouteInput {
  readonly ticketStore: ApprovalTicketRouteStore;
  readonly ticketId: string;
  readonly expectedActionDigest: string;
  readonly humanActorId: string;
  readonly route: CapabilityExecutionRoute;
  readonly nowIso?: string;
}

export type ConsumeApprovedTicketByRouteResult =
  | {
    readonly ok: true;
    readonly route: CapabilityExecutionRoute;
    readonly ticketId: string;
    readonly commandId: string | null;
    readonly ticket: ApprovalTicketRecord;
  }
  | { readonly ok: false; readonly code: string; readonly message: string };

function routeErrorCode(error: unknown): string {
  if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return "ROUTE_CONSUME_FAILED";
}

/**
 * Atomically redeem an approved ticket through exactly one route.
 *
 * The digest is re-checked against the stored envelope before any write (the same rule the
 * queue pump uses). `pump` creates exactly one command row; `direct` creates no command row
 * and marks `direct:<ticketId>`. Both paths hit the same `pending -> consumed` CAS so only one
 * can ever win, even when called concurrently — the loser receives TICKET_ALREADY_SETTLED.
 */
export function consumeApprovedTicketByRoute(
  input: ConsumeApprovedTicketByRouteInput,
): ConsumeApprovedTicketByRouteResult {
  if (!isCapabilityExecutionRoute(input.route)) {
    return { ok: false, code: "ROUTE_INVALID", message: "执行路由只能是 pump 或 direct" };
  }
  const ticket = input.ticketStore.get(input.ticketId);
  if (!ticket) return { ok: false, code: "TICKET_NOT_FOUND", message: "没有找到这张审批票据" };
  if (ticket.status !== "pending") {
    return { ok: false, code: "TICKET_ALREADY_SETTLED", message: "这张审批票据已经处理过了" };
  }
  if (ticket.actionDigest !== input.expectedActionDigest
    || recomputeTicketActionDigest(ticket) !== ticket.actionDigest) {
    return { ok: false, code: "ACTION_DIGEST_MISMATCH", message: "审批内容与票据摘要不一致" };
  }
  try {
    if (input.route === "pump") {
      const consumed = input.ticketStore.consumeAndEnqueue({
        ticketId: input.ticketId,
        humanActorId: input.humanActorId,
        ...(input.nowIso === undefined ? {} : { nowIso: input.nowIso }),
      });
      return {
        ok: true,
        route: "pump",
        ticketId: input.ticketId,
        commandId: consumed.command.commandId,
        ticket: consumed.ticket,
      };
    }
    const consumed = input.ticketStore.consumeForDirectExecution({
      ticketId: input.ticketId,
      expectedActionDigest: input.expectedActionDigest,
      humanActorId: input.humanActorId,
      ...(input.nowIso === undefined ? {} : { nowIso: input.nowIso }),
    });
    return { ok: true, route: "direct", ticketId: input.ticketId, commandId: null, ticket: consumed };
  } catch (error) {
    return { ok: false, code: routeErrorCode(error), message: "票据核销失败，未执行" };
  }
}

/** True only for the queue route: a direct decision must never also enqueue a pump command. */
export function routesToPumpQueue(route: CapabilityExecutionRoute): boolean {
  return route === "pump";
}
