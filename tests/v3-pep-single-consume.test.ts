import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CapabilityApprovalRequiredError, PolicyEnforcementPoint, type CapabilityRequest, type PolicyEnforcementDeps,
} from "../src/domain/capabilities/index.ts";
import { verifyEventChain, type StoredEventRow } from "../src/domain/events-hashchain.ts";
import {
  ApprovalTicketError, ApprovalTicketStore, CapabilityExecutionPump, computeCapabilityActionDigest,
  type CreatePendingTicketInput,
} from "../src/storage/approval-ticket-store.ts";
import { CapabilityCatalogStore } from "../src/storage/capability-catalog-store.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

const now = "2026-12-24T22:00:00.000Z";
const capabilityId = "mcp.example.publish";
const humanActorId = "principal:reviewer";
const caller = { ownerId: "human:owner", botId: "bot:editor", sessionId: "session:editor", agentId: "agent:a", callId: "call:a" };
const action = { scope: "project:one", stableKey: "draft:one", targetSessionId: "session:target", originThreadId: "thread:a" };
const mismatch = { name: "CapabilityApprovalRequiredError", code: "TICKET_INVALID_OR_MISMATCH" };
let db: SqlDatabase;
let catalog: CapabilityCatalogStore;

beforeEach(() => {
  db = openSqlite(":memory:");
  ensureMigrations(db, "control");
  catalog = new CapabilityCatalogStore(db);
  catalog.syncDiscovered([{
    id: capabilityId, source: "mcp", title: "发布", description: "提交稿件", enabled: true,
    riskLevel: "L2", sideEffect: "external_irreversible", defaultPolicy: "deny", requiredScopes: [action.scope],
  }], now);
  catalog.addRule({
    ruleId: "publish-once", capabilityPattern: capabilityId, priority: 100, enabled: true,
    effect: "allow", requireTicket: true, scopeFilter: [action.scope], actor: humanActorId,
    onBehalfOf: caller.ownerId, recordedBy: "test", delegationRef: "test:rule",
  }, now);
});
afterEach(() => db.close());

// Per-invocation host adapter example. Production must take the approval from the verified
// human gate and the caller/action binding from the host, never from a client assertion.
function directDeps(tickets: ApprovalTicketStore, approved: { id: string; actionDigest: string; principalId: string }): PolicyEnforcementDeps {
  return {
    store: catalog,
    computeActionDigest: (id, args) => computeCapabilityActionDigest({ capabilityId: id, args, ...action }),
    verifyTicket(ticketId, expected) {
      try {
        const row = tickets.get(ticketId);
        if (!row || row.id !== approved.id || row.actionDigest !== approved.actionDigest
          || row.ownerId !== caller.ownerId || row.ownerId !== expected.onBehalfOf
          || row.botId !== caller.botId || row.botId !== expected.actorBotId || row.capabilityId !== expected.capabilityId
          || row.sessionId !== caller.sessionId || row.agentId !== caller.agentId || row.callId !== caller.callId) {
          return { valid: false };
        }
        tickets.consumeForDirectExecution({ ticketId, expectedActionDigest: expected.argsSha256, humanActorId: approved.principalId });
        return { valid: true };
      } catch {
        return { valid: false };
      }
    },
  };
}

function fixture(overrides: Partial<CreatePendingTicketInput> = {}) {
  let clock = now;
  const tickets = new ApprovalTicketStore(db, { now: () => clock });
  const args = { title: "草稿甲", nested: { z: 2, a: 1 } };
  const ticket = tickets.createPendingTicket({
    ...caller, ...action, args, capabilityId, summaryZh: "提交稿件", riskClass: "egress", ...overrides,
  });
  const consume = { ticketId: ticket.id, expectedActionDigest: ticket.actionDigest, humanActorId };
  const request: CapabilityRequest = {
    capabilityId, args, actorBotId: caller.botId, onBehalfOf: caller.ownerId, sessionUid: caller.sessionId,
    scopes: [action.scope], delegationRef: `test:${ticket.id}`, ticketId: ticket.id,
  };
  const deps = directDeps(tickets, { id: ticket.id, actionDigest: ticket.actionDigest, principalId: humanActorId });
  const pep = new PolicyEnforcementPoint(deps);
  const handler = vi.fn(async (_input: unknown) => "published");
  return { tickets, ticket, consume, request, args, deps, pep, handler, setTime: (iso: string) => { clock = iso; } };
}
const commandCount = () => Number(db.prepare("SELECT count(*) AS n FROM sf_capability_execution_commands").get()!.n);
const decisions = () => db.prepare("SELECT * FROM sf_capability_decision_audit ORDER BY rowid").all();
const audits = () => db.prepare("SELECT * FROM sf_audit WHERE action='capability_approval_ticket_consume'").all();
const events = () => db.prepare("SELECT * FROM sf_events WHERE type='capability_approval_ticket.consumed'").all();

describe("direct ticket consumption and the persistent command pump", () => {
  it("commits before the handler, enqueues nothing and leaves zero work for a real pump pass", async () => {
    const { pep, request, ticket, tickets, handler } = fixture();
    const before = commandCount();
    handler.mockImplementationOnce(async () => {
      expect(db.isTransaction).toBe(false);
      expect(tickets.get(ticket.id)?.status).toBe("consumed");
      expect(decisions()).toMatchObject([{
        phase: "intent", ticket_id: ticket.id, args_sha256: ticket.actionDigest, reason_code: "APPROVED_BY_VERIFIED_TICKET",
        matched_rule_id: "publish-once", executed: 0,
      }]);
      return "published";
    });
    await expect(pep.execute(request, handler)).resolves.toBe("published");
    expect(commandCount() - before).toBe(0);
    expect(tickets.getCommandByTicket(ticket.id)).toBeNull();
    const pump = new CapabilityExecutionPump({ store: tickets, handlerExecutor: handler });
    await expect(pump.runOnce()).resolves.toEqual({ claimed: 0, succeeded: 0, failed: 0 });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(request.args);
    expect(decisions()).toMatchObject([{ phase: "intent" }, {
      phase: "result", ticket_id: ticket.id, args_sha256: ticket.actionDigest, executed: 1, exec_ok: 1,
    }]);
  });

  it("returns the settled row and records the human attribution and verifiable event chain once", () => {
    const { ticket, tickets, consume } = fixture();
    const settled = tickets.consumeForDirectExecution(consume);
    expect(settled).toEqual(tickets.get(ticket.id));
    expect(settled).toMatchObject({
      status: "consumed", decision: "allow", closeReason: "CONSUMED", closedByKind: "human", humanActorId,
      consumedAt: now, decidedAt: now, executionCommandId: `direct:${ticket.id}`,
    });
    expect(() => tickets.consumeForDirectExecution(consume)).toThrowError("TICKET_ALREADY_SETTLED");
    expect(audits()).toMatchObject([{
      actor_kind: "human", actor_id: humanActorId, on_behalf_of: caller.ownerId, recorded_by: "capability_pep",
      delegation_ref: `human_gate:ticket_direct:${ticket.id}`, target_id: ticket.id, ts: now, decision: "allow",
    }]);
    const rows = events();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(String(rows[0]!.payload))).toEqual({
      ticketId: ticket.id, actionDigest: ticket.actionDigest, human_actor_id: humanActorId, executionMode: "direct",
    });
    expect(db.prepare("SELECT ref_id FROM sf_event_refs WHERE event_seq=?").all(rows[0]!.seq)).toEqual([{ ref_id: ticket.id }]);
    expect(verifyEventChain(db.prepare("SELECT * FROM sf_events ORDER BY seq").all() as unknown as StoredEventRow[]).ok).toBe(true);
    expect(commandCount()).toBe(0);
  });

  it("retains the direct outcome across a fresh store, boot reconciliation, expiry sweep and pump", async () => {
    const { pep, request, ticket, handler } = fixture();
    await pep.execute(request, handler);
    const reopened = new ApprovalTicketStore(db, { now: () => ticket.expiresAt });
    expect(reopened.listRunningCommandSnapshots()).toEqual([]);
    expect(reopened.reconcileStaleRunningCommands()).toBe(0);
    expect(reopened.reconcileLegacyRunningCommand(`direct:${ticket.id}`)).toBe(0);
    expect(reopened.sweepExpiredTickets()).toBe(0);
    expect(reopened.getTicketExecutionResult(ticket.id)).toEqual({
      ticketStatus: "consumed", commandState: null, result: null, errorCode: null,
    });
    const pump = new CapabilityExecutionPump({ store: reopened, handlerExecutor: handler });
    expect(await pump.runOnce()).toEqual({ claimed: 0, succeeded: 0, failed: 0 });
    expect(reopened.get(ticket.id)).toMatchObject({ status: "consumed", executionCommandId: `direct:${ticket.id}` });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rejects a second execution and a subsequent enqueue for the same ticket", async () => {
    const { pep, request, tickets, consume, handler } = fixture();
    await pep.execute(request, handler);
    await expect(pep.execute(request, handler)).rejects.toMatchObject(mismatch);
    expect(() => tickets.consumeAndEnqueue(consume)).toThrowError("TICKET_ALREADY_SETTLED");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(commandCount()).toBe(0);
    expect(audits()).toHaveLength(1);
    expect(events()).toHaveLength(1);
  });

  it("leaves a queued winner to the pump alone, even after a direct attempt", async () => {
    const { tickets, consume, pep, request, handler } = fixture();
    const { command } = tickets.consumeAndEnqueue(consume);
    await expect(pep.execute(request, handler)).rejects.toMatchObject(mismatch);
    expect(handler).not.toHaveBeenCalled();
    expect(tickets.getCommand(command.commandId)).toEqual(command);
    const pump = new CapabilityExecutionPump({ store: tickets, handlerExecutor: handler });
    expect(await pump.runOnce()).toEqual({ claimed: 1, succeeded: 1, failed: 0 });
    expect((await pump.runOnce()).claimed).toBe(0);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(audits()).toMatchObject([{ recorded_by: "panel:human_gate" }]);
  });

  it("admits just one of five overlapping execute calls on a single approval", async () => {
    const { pep, request, handler } = fixture();
    const outcomes = await Promise.all(Array.from({ length: 5 }, () => pep.execute(request, handler).catch(error => {
      expect(error).toBeInstanceOf(CapabilityApprovalRequiredError);
      expect(error).toMatchObject(mismatch);
      return "refused";
    })));
    expect(outcomes.filter(value => value === "published")).toHaveLength(1);
    expect(outcomes.filter(value => value === "refused")).toHaveLength(4);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(commandCount()).toBe(0);
    expect(audits()).toHaveLength(1);
    expect(events()).toHaveLength(1);
  });
});

describe("verified action and principal binding", () => {
  it("passes a deep snapshot to the digest adapter and executes exactly that snapshot", async () => {
    const { deps, request, args, handler, ticket } = fixture();
    const computeActionDigest = vi.fn((id: string, snapshot: Record<string, unknown>) => {
      args.nested.z = 99;
      return deps.computeActionDigest!(id, snapshot);
    });
    const pep = new PolicyEnforcementPoint({ ...deps, computeActionDigest });
    await pep.execute(request, handler);
    const [id, snapshot] = computeActionDigest.mock.calls[0]!;
    expect(id).toBe(capabilityId);
    expect(snapshot).not.toBe(args);
    expect(snapshot.nested).not.toBe(args.nested);
    expect(snapshot.nested).toEqual({ a: 1, z: 2 });
    expect(handler.mock.calls[0]![0]).toBe(snapshot);
    expect(computeActionDigest.mock.results[0]!.value).toBe(ticket.actionDigest);
  });

  it("rejects a single changed character without burning the ticket, then accepts the original", async () => {
    const { pep, request, tickets, ticket, handler } = fixture();
    await expect(pep.execute({ ...request, args: { ...request.args, title: "草稿乙" } }, handler)).rejects.toMatchObject(mismatch);
    expect(tickets.get(ticket.id)).toEqual(ticket);
    expect(handler).not.toHaveBeenCalled();
    expect(audits()).toEqual([]);
    await expect(pep.execute(request, handler)).resolves.toBe("published");
  });

  it.each([
    { actorBotId: "bot:other" }, { onBehalfOf: "human:other" }, { onBehalfOf: undefined }, { ticketId: "missing" },
  ])("rejects mismatched request identity %j", async (changed) => {
    const { pep, request, tickets, ticket, handler } = fixture();
    await expect(pep.execute({ ...request, ...changed }, handler)).rejects.toMatchObject(mismatch);
    expect(tickets.get(ticket.id)).toEqual(ticket);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { botId: null }, { capabilityId: "mcp.example.other" }, { sessionId: "session:other" }, { agentId: "agent:other" },
    { callId: "call:other" }, { scope: "project:other" }, { stableKey: "draft:two" }, { targetSessionId: "session:other" },
    { originThreadId: "thread:other" },
  ])("rejects a different ticket binding %j", async (changed) => {
    const { pep, request, tickets, ticket, handler } = fixture(changed);
    await expect(pep.execute(request, handler)).rejects.toMatchObject(mismatch);
    expect(tickets.get(ticket.id)).toEqual(ticket);
    expect(handler).not.toHaveBeenCalled();
  });

  it("preserves canonical argument hashing when no digest adapter is supplied", async () => {
    const { deps, request, ticket, tickets, handler } = fixture();
    const verifyTicket = vi.fn(deps.verifyTicket);
    const pep = new PolicyEnforcementPoint({ store: catalog, verifyTicket });
    await expect(pep.execute(request, handler)).rejects.toMatchObject(mismatch);
    const hash = createHash("sha256").update('{"nested":{"a":1,"z":2},"title":"草稿甲"}').digest("hex");
    expect(hash).not.toBe(ticket.actionDigest);
    expect(verifyTicket).toHaveBeenCalledWith(ticket.id, { capabilityId, argsSha256: hash, actorBotId: caller.botId, onBehalfOf: caller.ownerId });
    expect(tickets.get(ticket.id)).toEqual(ticket);
    expect(handler).not.toHaveBeenCalled();
  });

  it("fails before verification if the digest adapter cannot compute the digest", async () => {
    const { deps, request, ticket, tickets, handler } = fixture();
    const verifyTicket = vi.fn(deps.verifyTicket);
    const pep = new PolicyEnforcementPoint({ ...deps, verifyTicket, computeActionDigest() { throw new Error("unavailable"); } });
    await expect(pep.execute(request, handler)).rejects.toMatchObject({ code: "INVALID_ARGUMENTS" });
    expect(verifyTicket).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(tickets.get(ticket.id)).toEqual(ticket);
  });
});

describe("failures around the commit boundary", () => {
  it("checks digest equality strictly and rejects inconsistent persisted arguments", () => {
    const { tickets, ticket, consume } = fixture();
    const different = computeCapabilityActionDigest({ ...action, capabilityId, args: {} });
    expect(() => tickets.consumeForDirectExecution({ ...consume, expectedActionDigest: different }))
      .toThrowError(expect.objectContaining({ name: "ApprovalTicketError", code: "ACTION_DIGEST_MISMATCH" }));
    expect(tickets.get(ticket.id)).toEqual(ticket);
    const inconsistent = fixture({ callId: "call:b", actionDigest: different });
    expect(() => inconsistent.tickets.consumeForDirectExecution(inconsistent.consume)).toThrowError("ACTION_DIGEST_MISMATCH");
    expect(tickets.get(inconsistent.ticket.id)).toEqual(inconsistent.ticket);
  });

  it("rejects a missing row, empty human identity or malformed time before writing", () => {
    const { tickets, ticket, consume } = fixture();
    expect(() => tickets.consumeForDirectExecution({ ...consume, ticketId: "missing" })).toThrowError("GRANT_REQUEST_NOT_FOUND");
    expect(() => tickets.consumeForDirectExecution({ ...consume, humanActorId: "  " })).toThrowError("OWNER_ACTOR_REQUIRED");
    expect(() => tickets.consumeForDirectExecution({ ...consume, nowIso: "not-a-date" })).toThrowError("INVALID_TIMESTAMP:nowIso");
    expect(tickets.get(ticket.id)).toEqual(ticket);
    expect(audits()).toEqual([]);
  });

  it("rejects at the exact expiry instant and after the normal expiration sweep", async () => {
    const { ticket, tickets, pep, request, setTime, handler } = fixture();
    setTime(ticket.expiresAt);
    await expect(pep.execute(request, handler)).rejects.toMatchObject(mismatch);
    expect(tickets.get(ticket.id)).toEqual(ticket);
    expect(tickets.sweepExpiredTickets()).toBe(1);
    await expect(pep.execute(request, handler)).rejects.toMatchObject(mismatch);
    expect(tickets.get(ticket.id)?.status).toBe("expired");
    expect(handler).not.toHaveBeenCalled();
  });

  it("accepts just before expiry using the supplied UTC clock", () => {
    const { tickets, ticket, consume } = fixture();
    const nowIso = new Date(Date.parse(ticket.expiresAt) - 1).toISOString();
    expect(tickets.consumeForDirectExecution({ ...consume, nowIso })).toMatchObject({ status: "consumed", consumedAt: nowIso });
  });

  it.each(["OWNER_DENIED", "OWNER_CANCELLED"] as const)("does not reopen %s", async reason => {
    const { tickets, ticket, request, pep, handler } = fixture();
    const closed = tickets.closePendingTicket(ticket.id, reason, { humanActorId });
    expect(closed.changed).toBe(true);
    await expect(pep.execute(request, handler)).rejects.toMatchObject(mismatch);
    expect(tickets.get(ticket.id)).toEqual(closed.ticket);
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not return an undurable consumption from a nested transaction", () => {
    const { tickets, ticket, consume } = fixture();
    tickets.runInImmediateTx(() => {
      expect(() => tickets.consumeForDirectExecution(consume)).toThrowError("DIRECT_CONSUME_REQUIRES_COMMIT");
    });
    expect(tickets.get(ticket.id)).toEqual(ticket);
  });

  it.each([
    ["ticket CAS", "UPDATE ON sf_capability_approval_tickets", "IGNORE"],
    ["audit error", "INSERT ON sf_audit", "ABORT, 'audit unavailable'"],
    ["ignored audit", "INSERT ON sf_audit", "IGNORE"],
    ["event error", "INSERT ON sf_events", "ABORT, 'event unavailable'"],
    ["ignored event", "INSERT ON sf_events", "IGNORE"],
  ])("rolls the transaction back on %s, then permits a clean retry", async (_case, operation, failure) => {
    const { tickets, ticket, request, pep, handler } = fixture();
    db.exec(`CREATE TEMP TRIGGER fail_ticket BEFORE ${operation} BEGIN SELECT RAISE(${failure}); END`);
    await expect(pep.execute(request, handler)).rejects.toMatchObject(mismatch);
    expect(tickets.get(ticket.id)).toEqual(ticket);
    expect(audits()).toEqual([]);
    expect(events()).toEqual([]);
    expect(commandCount()).toBe(0);
    expect(handler).not.toHaveBeenCalled();
    db.exec("DROP TRIGGER fail_ticket");
    await expect(pep.execute(request, handler)).resolves.toBe("published");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("keeps a committed approval spent when the separate PEP intent cannot be recorded", async () => {
    const { tickets, ticket, request, pep, handler } = fixture();
    db.exec(`CREATE TEMP TRIGGER omit_intent BEFORE INSERT ON sf_capability_decision_audit
      WHEN NEW.phase='intent' BEGIN SELECT RAISE(IGNORE); END`);
    await expect(pep.execute(request, handler)).rejects.toMatchObject({ code: "AUDIT_UNAVAILABLE" });
    expect(tickets.get(ticket.id)?.status).toBe("consumed");
    db.exec("DROP TRIGGER omit_intent");
    await expect(pep.execute(request, handler)).rejects.toMatchObject(mismatch);
    expect(handler).not.toHaveBeenCalled();
    expect(commandCount()).toBe(0);
  });

  it("never replays a handler failure or silently switches to the queue", async () => {
    const { tickets, ticket, request, pep, handler, consume } = fixture();
    const error = new Error("service failed");
    handler.mockRejectedValueOnce(error);
    await expect(pep.execute(request, handler)).rejects.toBe(error);
    expect(tickets.get(ticket.id)?.status).toBe("consumed");
    expect(decisions()).toMatchObject([{ phase: "intent" }, { phase: "result", executed: 1, exec_ok: 0 }]);
    await expect(pep.execute(request, handler)).rejects.toMatchObject(mismatch);
    expect(() => tickets.consumeAndEnqueue(consume)).toThrowError(ApprovalTicketError);
    expect(commandCount()).toBe(0);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
