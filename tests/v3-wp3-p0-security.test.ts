/**
 * SuperFish 3.0.0 Stage A — WP3 P0-01..06 security integration tests.
 *
 * Each `describe` maps to one SEC-T case implemented by
 * `scripts/verify-3.0-p0-security.mjs` (same assertions, no duplicated logic).
 * The migration test builds a fresh in-memory control DB through the 45 official
 * migrations, then applies `migration-handoff/wp3/approval-tickets.sql.draft`,
 * and proves the ticket triggers reject tampering (e.g. a terminal ticket cannot
 * be UPDATE-d back to pending).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { ApprovalTicketStore } from "../src/storage/approval-ticket-store.ts";
import {
  runP0BuiltInSecurityCases,
  runSecT01,
  runSecT02,
  runSecT03,
  runSecT04,
  runSecT05,
  runSecT13,
} from "../scripts/verify-3.0-p0-security.mjs";

const DDL_PATH = join(process.cwd(), "migration-handoff", "wp3", "approval-tickets.sql.draft");
const DDL = readFileSync(DDL_PATH, "utf8");

function freshDb(): ReturnType<typeof openSqlite> {
  const db = openSqlite(":memory:");
  ensureMigrations(db, "control");
  db.exec(DDL);
  return db;
}

describe("v3-wp3 P0 security · migration handoff", () => {
  it("control migrations 45 + approval ticket draft DDL applies and creates all guard objects", () => {
    const db = freshDb();
    const names = db.prepare(
      "SELECT name FROM sqlite_master WHERE type IN ('table','trigger','view') ORDER BY name",
    ).all().map((r) => String(r.name));
    expect(names).toContain("sf_capability_approval_tickets");
    expect(names).toContain("sf_capability_execution_commands");
    expect(names).toContain("approval_history_v");
    expect(names).toContain("trg_cap_approval_tickets_insert_guard");
    expect(names).toContain("trg_cap_approval_tickets_guard");
    expect(names).toContain("trg_cap_approval_tickets_no_delete");
    expect(names).toContain("trg_cap_exec_commands_insert_guard");
    expect(names).toContain("trg_cap_exec_commands_guard");
    expect(names).toContain("trg_cap_exec_commands_no_delete");
    db.close();
  });

  it("a terminal ticket cannot be UPDATE-d back to pending (trigger raises CAPABILITY_TICKET_INVALID_TRANSITION)", () => {
    const db = freshDb();
    const store = new ApprovalTicketStore(db, { now: () => "2026-12-24T00:00:00.000Z" });
    const ticket = store.createPendingTicket({
      ownerId: "owner-test", sessionId: "sess-test", agentId: "agent-test", callId: "call-test",
      capabilityId: "cp_test_1", scope: "global:read", args: {}, summaryZh: "trigger probe", riskClass: "read",
      requestedAt: "2026-12-24T00:00:00.000Z", ttlMs: 60_000,
    });
    db.prepare(`UPDATE sf_capability_approval_tickets SET status='consumed', decision='allow', close_reason='CONSUMED',
      closed_by_kind='human', human_actor_id='human-1', decided_at=requested_at, consumed_at=requested_at,
      execution_command_id='cec_test_1' WHERE id = ?`).run(ticket.id);
    expect(() => db.prepare(
      "UPDATE sf_capability_approval_tickets SET status='pending', decision=NULL, close_reason=NULL, closed_by_kind=NULL, human_actor_id=NULL, decided_at=NULL, consumed_at=NULL, execution_command_id=NULL WHERE id = ?",
    ).run(ticket.id)).toThrow(/CAPABILITY_TICKET_INVALID_TRANSITION/);
    expect(() => db.prepare("DELETE FROM sf_capability_approval_tickets WHERE id = ?").run(ticket.id))
      .toThrow(/CAPABILITY_TICKET_NO_DELETE/);
    db.close();
  });

  it("the INSERT guard refuses a born-consumed ticket with CAPABILITY_TICKET_MUST_START_PENDING", () => {
    const db = freshDb();
    const store = new ApprovalTicketStore(db, { now: () => "2026-12-24T00:00:00.000Z" });
    const ticket = store.createPendingTicket({
      ownerId: "owner-test", sessionId: "sess-test", agentId: "agent-test", callId: "call-test-2",
      capabilityId: "cp_test_1", scope: "global:read", args: {}, summaryZh: "insert guard probe", riskClass: "read",
      requestedAt: "2026-12-24T00:00:00.000Z", ttlMs: 60_000,
    });
    expect(() => db.prepare(`INSERT INTO sf_capability_approval_tickets
      (id, owner_id, bot_id, session_id, agent_id, call_id, capability_id, action_digest, args_json, summary_zh,
       risk_class, status, decision, close_reason, closed_by_kind, human_actor_id, requested_at, expires_at,
       decided_at, consumed_at, execution_command_id)
      SELECT 'tkt_born_consumed', owner_id, bot_id, session_id, agent_id, call_id || '-x', capability_id,
             action_digest, args_json, summary_zh, risk_class, 'consumed', 'allow', 'CONSUMED', 'human',
             'human-1', requested_at, expires_at, requested_at, requested_at, 'cec_born'
      FROM sf_capability_approval_tickets WHERE id = ?`).run(ticket.id))
      .toThrow(/CAPABILITY_TICKET_MUST_START_PENDING/);
    db.close();
  });
});

describe("v3-wp3 P0 security · SEC-T01..05 / SEC-T13 built-in gates", () => {
  it("SEC-T01 · flag-file self-approval hook removed (static + dynamic)", async () => {
    const r = await runSecT01();
    expect(r.status, r.failures.join("\n")).toBe("pass");
  }, 90_000);

  it("SEC-T02 · un-forgeable owner decision proof (export table, forgeries, legit route)", async () => {
    const r = await runSecT02();
    expect(r.status, r.failures.join("\n")).toBe("pass");
  }, 90_000);

  it("SEC-T03 · host approval -> OWNER grant fallback removed (APPROVAL_BRIDGE_MISS)", async () => {
    const r = await runSecT03();
    expect(r.status, r.failures.join("\n")).toBe("pass");
  }, 90_000);

  it("SEC-T04 · auto_allowed private branch converged to the single PDP (revoke live)", async () => {
    const r = await runSecT04();
    expect(r.status, r.failures.join("\n")).toBe("pass");
  }, 90_000);

  it("SEC-T05 · close-reason split via new ticket table + DB guard negatives + legacy row intact", async () => {
    const r = await runSecT05();
    expect(r.status, r.failures.join("\n")).toBe("pass");
  }, 90_000);

  it("SEC-T13 · atomic consume + persistent command pump (10x concurrency, tamper, TTL, crash recovery)", async () => {
    const r = await runSecT13();
    expect(r.status, r.failures.join("\n")).toBe("pass");
  }, 120_000);

  it("aggregate registry returns exactly the six built-in caseIds and all pass", async () => {
    const results = await runP0BuiltInSecurityCases();
    expect(results.map((r) => r.caseId)).toEqual(["SEC-T01", "SEC-T02", "SEC-T03", "SEC-T04", "SEC-T05", "SEC-T13"]);
    expect(results.every((r) => r.status === "pass")).toBe(true);
  }, 180_000);
});
