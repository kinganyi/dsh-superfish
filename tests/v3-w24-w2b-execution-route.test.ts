/**
 * W2-B K4 — approval decision-time explicit route (pump vs direct, mutually exclusive).
 * Uses the real ApprovalTicketStore on a fresh in-memory control database.
 */
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { ApprovalTicketStore, type ApprovalTicketRecord } from "../src/storage/approval-ticket-store.ts";
import {
  CapabilityExecutionRouteRegistry,
  ExecutionRouteError,
  consumeApprovedTicketByRoute,
  decideApprovalExecutionRoute,
  isCapabilityExecutionRoute,
  routesToPumpQueue,
} from "../src/app/capabilities/execution-route.ts";

const T0 = "2026-12-27T10:00:00.000Z";
const HUMAN = "human:owner-w2b";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function fresh() {
  const db = openSqlite(":memory:");
  cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
  ensureMigrations(db, "control");
  const store = new ApprovalTicketStore(db, { now: () => T0 });
  return { db, store };
}

let seq = 0;
function ticket(store: ApprovalTicketStore): ApprovalTicketRecord {
  seq += 1;
  return store.createPendingTicket({
    ownerId: "human:owner",
    botId: "bot:editor",
    sessionId: "session:editor",
    agentId: "agent:a",
    callId: `call:w2b-${seq}`,
    capabilityId: "mcp.example.publish",
    stableKey: "draft:one",
    scope: "project:one",
    args: { title: "草稿甲" },
    summaryZh: "提交稿件",
    riskClass: "egress",
    requestedAt: T0,
    ttlMs: 3_600_000,
  });
}

function commandCount(db: ReturnType<typeof fresh>["db"]): number {
  return Number((db.prepare("SELECT count(*) AS n FROM sf_capability_execution_commands").get() as { n: number }).n);
}

describe("W2-B K4 — explicit execution route decision", () => {
  it("defaults to pump for legacy approvals and accepts one explicit route only", () => {
    expect(decideApprovalExecutionRoute({ ticketId: "t1", capabilityId: "cap.a", now: T0 })).toMatchObject({
      route: "pump", source: "default",
    });
    expect(decideApprovalExecutionRoute({ ticketId: "t1", capabilityId: "cap.a", declaredRoute: "direct", now: T0 })).toMatchObject({
      route: "direct", source: "declared",
    });
    expect(isCapabilityExecutionRoute("direct")).toBe(true);
    expect(isCapabilityExecutionRoute("other")).toBe(false);

    const registry = new CapabilityExecutionRouteRegistry();
    expect(registry.resolve("cap.a")).toMatchObject({ route: "pump", source: "default" });
    registry.declare("cap.a", "direct");
    expect(registry.resolve("cap.a")).toMatchObject({ route: "direct", source: "declared" });
    expect(() => registry.declare("cap.a", "pump")).toThrow(ExecutionRouteError);
    expect(routesToPumpQueue("direct")).toBe(false);
    expect(routesToPumpQueue("pump")).toBe(true);
  });

  it("direct route consumes the ticket, creates zero command rows and refuses a later pump attempt", () => {
    const { db, store } = fresh();
    const t = ticket(store);
    const out = consumeApprovedTicketByRoute({
      ticketStore: store, ticketId: t.id, expectedActionDigest: t.actionDigest,
      humanActorId: HUMAN, route: "direct", nowIso: T0,
    });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.route).toBe("direct");
      expect(out.commandId).toBeNull();
    }
    expect(store.get(t.id)?.status).toBe("consumed");
    expect(store.get(t.id)?.executionCommandId).toBe(`direct:${t.id}`);
    expect(commandCount(db)).toBe(0);
    // A later pump attempt on the same ticket must not double-execute.
    const again = consumeApprovedTicketByRoute({
      ticketStore: store, ticketId: t.id, expectedActionDigest: t.actionDigest,
      humanActorId: HUMAN, route: "pump", nowIso: T0,
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("TICKET_ALREADY_SETTLED");
    expect(commandCount(db)).toBe(0);
  });

  it("pump route creates exactly one command and a later direct attempt is refused", () => {
    const { db, store } = fresh();
    const t = ticket(store);
    const out = consumeApprovedTicketByRoute({
      ticketStore: store, ticketId: t.id, expectedActionDigest: t.actionDigest,
      humanActorId: HUMAN, route: "pump", nowIso: T0,
    });
    expect(out.ok).toBe(true);
    if (out.ok) expect(out.commandId).toBeTruthy();
    expect(commandCount(db)).toBe(1);
    expect(store.getCommandByTicket(t.id)?.state).toBe("queued");
    const again = consumeApprovedTicketByRoute({
      ticketStore: store, ticketId: t.id, expectedActionDigest: t.actionDigest,
      humanActorId: HUMAN, route: "direct", nowIso: T0,
    });
    expect(again.ok).toBe(false);
    expect(commandCount(db)).toBe(1);
  });

  it("a racing pump/direct pair on one ticket has exactly one winner (no double execution)", async () => {
    const { db, store } = fresh();
    const t = ticket(store);
    const outcomes = await Promise.all(Array.from({ length: 12 }, (_, index) =>
      Promise.resolve().then(() => consumeApprovedTicketByRoute({
        ticketStore: store, ticketId: t.id, expectedActionDigest: t.actionDigest,
        humanActorId: HUMAN, route: index % 2 === 0 ? "direct" : "pump", nowIso: T0,
      }))));
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    // exactly one of command rows (pump winner) or zero (direct winner) — never both paths.
    const commands = commandCount(db);
    const winner = outcomes.find((outcome) => outcome.ok);
    expect(winner && winner.ok ? (winner.route === "pump" ? 1 : 0) : -1).toBe(commands);
  });

  it("refuses a wrong digest and an unknown ticket without consuming anything", () => {
    const { db, store } = fresh();
    const t = ticket(store);
    const wrong = consumeApprovedTicketByRoute({
      ticketStore: store, ticketId: t.id, expectedActionDigest: "0".repeat(64),
      humanActorId: HUMAN, route: "direct", nowIso: T0,
    });
    expect(wrong.ok).toBe(false);
    if (!wrong.ok) expect(wrong.code).toBe("ACTION_DIGEST_MISMATCH");
    expect(store.get(t.id)?.status).toBe("pending");
    const missing = consumeApprovedTicketByRoute({
      ticketStore: store, ticketId: "no-such-ticket", expectedActionDigest: t.actionDigest,
      humanActorId: HUMAN, route: "pump", nowIso: T0,
    });
    expect(missing.ok).toBe(false);
    expect(commandCount(db)).toBe(0);
  });
});
