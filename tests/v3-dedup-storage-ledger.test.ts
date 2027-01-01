import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { OneSelfService } from "../src/app/one-self/service.ts";
import { verifyEventChain, type StoredEventRow } from "../src/domain/events-hashchain.ts";
import * as ids from "../src/domain/ids.ts";
import { ApprovalTicketStore } from "../src/storage/approval-ticket-store.ts";
import { CompanionActionCapabilityStore } from "../src/storage/companion-action-store.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import { CompanionCoreMemoryStore } from "../src/storage/companion-core-memory-store.ts";
import {
  canonicalIdText, isDbTimestamp, parseIsoInstant, UNSAFE_CONTROL_RE, UNSAFE_ID_RE,
  UNSAFE_TEXT_BASIC_RE, UNSAFE_TEXT_BIDI_RE, UNSAFE_TEXT_MULTILINE_RE,
} from "../src/storage/companion-validation.ts";
import { N1OutcomeStore } from "../src/storage/n1-outcome-store.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import {
  loadAnalystSessionIds, parseJsonObject, parseJsonSafe, parseJsonValue, tableColumnNames, tableExists,
} from "../src/storage/store-helpers.ts";

const now = "2026-12-24T22:00:00.000Z";
function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "sf-ledger-"));
  const storage = SqliteStorage.open({ dataDir, memoryAccessRetention: false });
  onTestFinished(() => {
    vi.restoreAllMocks();
    storage.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 4 });
  });
  return { storage, dataDir };
}

it.each([
  // basic, single-line, multiline, summary ID, grant binding controls
  ["\u0000", true, true, true, true, true],
  ["\u000b", true, true, true, true, true],
  ["\t", true, true, false, true, true],
  ["\r", true, true, false, true, true],
  ["\n", true, true, false, true, true],
  [" ", false, false, false, true, false],
  ["\u061c", true, true, true, true, false],
  ["\u202e", true, true, true, true, false],
  ["\u2066", true, true, true, true, false],
  ["\u200b", false, true, true, true, false],
  ["\ufeff", false, true, true, true, false],
  ["\u2028", false, true, true, true, true],
  ["文", false, false, false, false, false],
] as const)("keeps the five companion character policies distinct for %j", (text, ...expected) => {
  const policies = [UNSAFE_TEXT_BASIC_RE, UNSAFE_TEXT_BIDI_RE, UNSAFE_TEXT_MULTILINE_RE, UNSAFE_ID_RE, UNSAFE_CONTROL_RE];
  expect(policies.map(re => re.test(text))).toEqual(expected);
});

it("binds each store to its original ID policy", () => {
  const db = openSqlite(":memory:");
  onTestFinished(() => db.close());
  const ownerId = "a\u200bb";
  expect(new CompanionActionCapabilityStore(db, { ownerId }).getOwnerId()).toBe(ownerId);
  expect(() => new CompanionActionCapabilityStore(db, { ownerId: "a\u202eb" })).toThrow(/方向覆盖/);
  expect(() => new CompanionCapabilityRegistryStore(db, { ownerId })).toThrow(/方向覆盖/);
  expect(() => new CompanionCoreMemoryStore(db, { ownerId })).toThrow(/方向覆盖/);
  expect(canonicalIdText("a\u00a0b", { max: 3, unsafe: UNSAFE_CONTROL_RE })).toBeNull();
  expect(canonicalIdText("a\u00a0b", { max: 3, unsafe: UNSAFE_ID_RE, allowInternalWhitespace: true })).toBe("a\u00a0b");
  expect(canonicalIdText("a b", { max: 3, unsafe: UNSAFE_ID_RE, allowInternalWhitespace: true })).toBeNull();
});

it("distinguishes fixed-width UTC from ISO instants with offsets and fractions", () => {
  const offset = "2026-12-25T06:00:00.000123456+08:00";
  expect(parseIsoInstant(offset)).toEqual({ iso: now, ms: Date.parse(now) });
  expect(isDbTimestamp(offset)).toBe(false);
  expect(isDbTimestamp(now)).toBe(true);
  expect(parseIsoInstant(` ${now}`)).toBeNull();
  expect(parseIsoInstant("2026-13-01T00:00:00Z")).toBeNull();
  expect(parseIsoInstant("2026-12-24T22:00:00")).toBeNull();
});

it("probes table names as data, preserving strict migration errors", () => {
  const db = openSqlite(":memory:");
  try {
    db.exec(`CREATE TABLE "a'b" (id INTEGER, "Mixed Case" TEXT); CREATE VIEW v AS SELECT 1`);
    expect(tableExists(db, "a'b")).toBe(true);
    expect(tableExists(db, "v")).toBe(false);
    expect(tableColumnNames(db, "a'b")).toEqual(new Set(["id", "Mixed Case"]));
    expect(tableColumnNames(db, "missing")).toEqual(new Set());
    expect(tableExists(db, "missing", "strict")).toBe(false);
  } finally {
    db.close();
  }
  expect(tableExists(db, "a'b")).toBe(false);
  expect(() => tableExists(db, "a'b", "strict")).toThrow();
});

it("preserves legacy JSON coercion, arrays and object-only metadata", () => {
  expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });
  for (const raw of ["[1]", "null", "1", "{", null]) expect(parseJsonObject(raw)).toBeNull();
  expect(parseJsonSafe<unknown>("[1]", null)).toEqual([1]);
  expect(parseJsonSafe<unknown>(42, null)).toBeNull();
  expect(parseJsonValue<unknown>(42, null)).toBe(42);
  expect(parseJsonValue(Object.create(null), "fallback")).toBe("fallback");
});

it("unions control and corpus analyst IDs and UIDs, reusing only the current generation", () => {
  const { storage, dataDir } = fixture();
  const db = storage.controlDb;
  db.prepare("INSERT INTO sf_bots(bot_id,name,scope_kind,scope_id,created_at) VALUES ('b','test','org','org',?)").run(now);
  db.prepare(`INSERT INTO sf_sessions(session_uid,host,session_id,bot_id,opened_at,is_analyst)
    VALUES ('uid1','dsh','id1','b',?,1), ('uid2','dsh','id2','b',?,0)`).run(now, now);
  expect(loadAnalystSessionIds(db)).toEqual(new Set(["id1"]));
  const keys = storage.getAnalystSessionKeySet();
  expect(keys).toEqual(new Set(["uid1", "id1"]));
  expect(storage.getAnalystSessionKeySet()).toBe(keys);
  // SqliteStorage opens the corpus DB read-only; seed through a short-lived RW handle.
  const corpusWriter = openSqlite(join(dataDir, "corpus.sqlite"));
  try {
    corpusWriter.exec(`INSERT INTO corpus_session(host,session_id,sid8,session_uid,is_analyst)
      VALUES ('dsh','id3','id3','uid3',1)`);
  } finally {
    corpusWriter.close();
  }
  expect(storage.getAnalystSessionKeySet()).toEqual(new Set(["uid1", "id1", "uid3", "id3"]));
});

it("portable history matches literal backslashes, percent and underscore only", () => {
  const db = fixture().storage.controlDb;
  const service = new OneSelfService({ db });
  const texts = ["root\\file", "rootfile", "root\\%_", "root\\x_", "root\\%x", "root%"];
  for (const text of texts) {
    db.prepare("INSERT INTO sf_os_portable_messages(message_id, role, text, created_at) VALUES (?, 'user', ?, ?)")
      .run(text, text, now);
  }
  const matches = (q: string) => service.getPortableHistory(q).items.map(m => m.text);
  expect(matches("root\\file")).toEqual(["root\\file"]);
  expect(matches("root\\%_")).toEqual(["root\\%_"]);
  expect(matches("root\\")).toEqual(["root\\file", "root\\%_", "root\\x_", "root\\%x"]);
  expect(matches("root\\\\")).toEqual([]);
  service.dispose();
});

it("preserves the pre-refactor rows, canonical bytes and chain across all three writers", () => {
  const { storage } = fixture();
  const db = storage.controlDb;
  let serial = 0;
  vi.spyOn(ids, "nextId").mockImplementation(kind => `${kind}_${++serial}`);
  vi.spyOn(ids, "nowIso").mockReturnValue(now);
  const events = () => db.prepare("SELECT * FROM sf_events ORDER BY seq").all() as unknown as StoredEventRow[];
  const checkChain = (length: number) => {
    const rows = events();
    expect(rows).toHaveLength(length);
    expect(verifyEventChain(rows).ok).toBe(true);
  };
  const listener = vi.fn();
  storage.onEventAppended(listener);
  const ref = { kind: "project", id: "p" };
  const event = storage.appendEvent({
    type: "project.test", actor: { kind: "bot", id: "b" }, subject: ref,
    payload: { z: "示例", nested: { password: "placeholder", a: 1 } }, refs: [ref, ref],
    causeEventId: "previous", traceId: "trace-test",
  });
  storage.appendAudit({ actorKind: "bot", actorId: "b", action: "test", targetKind: "project", targetId: "p",
    decision: "deny", reason: "test", traceId: "trace-test", eventId: event.eventId, recordedBy: "  " });
  checkChain(1);
  const tickets = new ApprovalTicketStore(db, { now: () => now, newTicketId: () => "crq_test" });
  const ticket = tickets.createPendingTicket({ ownerId: "human:owner", botId: "b", sessionId: "s", agentId: "a",
    callId: "c", args: { z: 1 }, capabilityId: "mcp.example.publish", summaryZh: "提交稿件", riskClass: "egress" });
  tickets.consumeForDirectExecution({ ticketId: ticket.id, expectedActionDigest: ticket.actionDigest, humanActorId: "reviewer" });
  checkChain(2);
  const n1 = new N1OutcomeStore(db);
  n1.tx(() => n1.recordRoleAssignedEvent({ projectId: "p", sessionUid: "s", membershipId: "m", botId: "b",
    role: "worker", streamId: "stream", previousRole: "leader", previousStreamId: null,
    actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: " panel ", delegationRef: "test:role" }));
  n1.audit("outcome.test", "out", true);
  checkChain(3);
  expect(listener.mock.calls).toEqual([[{ seq: 1, eventId: event.eventId, type: "project.test" }]]);
  expect(events()).toMatchInlineSnapshot(`
    [
      {
        "actor": "{"id":"b","kind":"bot"}",
        "actor_id": "b",
        "actor_kind": "bot",
        "cause_event_id": "previous",
        "event_id": "event_1",
        "hash": "sha256:50727efe2ca3c58192821cc83c84aac4b8a6915ab906e4a586eddaa4c5b20958",
        "payload": "{"nested":{"a":1,"password":"[REDACTED]"},"z":"示例"}",
        "prev_hash": "sha256:0000000000000000000000000000000000000000000000000000000000000000",
        "refs": "[{"id":"p","kind":"project"},{"id":"p","kind":"project"}]",
        "schema": "sfevt@1",
        "seq": 1,
        "subject": "{"id":"p","kind":"project"}",
        "subject_id": "p",
        "subject_kind": "project",
        "trace": "{"trace_id":"trace-test"}",
        "trace_id": "trace-test",
        "ts": "2026-12-24T22:00:00.000Z",
        "type": "project.test",
      },
      {
        "actor": "{"id":"reviewer","kind":"human"}",
        "actor_id": "reviewer",
        "actor_kind": "human",
        "cause_event_id": null,
        "event_id": "event_5",
        "hash": "sha256:1bba180db0b6ef8b8ca02feb3cc6834b76286b6827ad97f8cca493f13a13477d",
        "payload": "{"actionDigest":"46e74ef4fec569bc8c52efa9fe452a8f326b3043c1ec1dfab1e23f662e14b28a","executionMode":"direct","human_actor_id":"reviewer","ticketId":"crq_test"}",
        "prev_hash": "sha256:50727efe2ca3c58192821cc83c84aac4b8a6915ab906e4a586eddaa4c5b20958",
        "refs": "[{"id":"crq_test","kind":"capability_approval_ticket"}]",
        "schema": "sfevt@1",
        "seq": 2,
        "subject": "{"id":"crq_test","kind":"capability_approval_ticket"}",
        "subject_id": "crq_test",
        "subject_kind": "capability_approval_ticket",
        "trace": "{"trace_id":"trace_6"}",
        "trace_id": "trace_6",
        "ts": "2026-12-24T22:00:00.000Z",
        "type": "capability_approval_ticket.consumed",
      },
      {
        "actor": "{"id":"owner","kind":"human"}",
        "actor_id": "owner",
        "actor_kind": "human",
        "cause_event_id": null,
        "event_id": "event_8",
        "hash": "sha256:ca4224b8e6f061ea08753866de544724aa618cdebefaa169f5498a2faad33027",
        "payload": "{"botId":"b","previousRole":"leader","previousStreamId":null,"projectId":"p","role":"worker","sessionUid":"s","streamId":"stream"}",
        "prev_hash": "sha256:1bba180db0b6ef8b8ca02feb3cc6834b76286b6827ad97f8cca493f13a13477d",
        "refs": "[{"id":"p","kind":"project"},{"id":"b","kind":"bot"},{"id":"stream","kind":"stream"},{"id":"s","kind":"session"}]",
        "schema": "sfevt@1",
        "seq": 3,
        "subject": "{"id":"m","kind":"project_membership"}",
        "subject_id": "m",
        "subject_kind": "project_membership",
        "trace": "{"trace_id":"trace_7"}",
        "trace_id": "trace_7",
        "ts": "2026-12-24T22:00:00.000Z",
        "type": "project.role_assigned",
      },
    ]
  `);
  expect(db.prepare("SELECT * FROM sf_audit ORDER BY rowid").all()).toMatchInlineSnapshot(`
    [
      {
        "action": "test",
        "actor_id": "b",
        "actor_kind": "bot",
        "audit_id": "audit_2",
        "decision": "deny",
        "delegation_ref": null,
        "event_id": "event_1",
        "on_behalf_of": null,
        "reason": "test",
        "recorded_by": "dsh-superfish",
        "target_id": "p",
        "target_kind": "project",
        "trace_id": "trace-test",
        "ts": "2026-12-24T22:00:00.000Z",
      },
      {
        "action": "capability_approval_ticket_consume",
        "actor_id": "reviewer",
        "actor_kind": "human",
        "audit_id": "audit_4",
        "decision": "allow",
        "delegation_ref": "human_gate:ticket_direct:crq_test",
        "event_id": null,
        "on_behalf_of": "human:owner",
        "reason": "CONSUMED",
        "recorded_by": "capability_pep",
        "target_id": "crq_test",
        "target_kind": "capability_approval_ticket",
        "trace_id": "trace_3",
        "ts": "2026-12-24T22:00:00.000Z",
      },
      {
        "action": "project.role.assign",
        "actor_id": "owner",
        "actor_kind": "human",
        "audit_id": "audit_9",
        "decision": "allow",
        "delegation_ref": "test:role",
        "event_id": "event_8",
        "on_behalf_of": "human:owner",
        "reason": "role=worker,previousRole=leader,streamId=stream",
        "recorded_by": " panel ",
        "target_id": "m",
        "target_kind": "project_membership",
        "trace_id": "trace_7",
        "ts": "2026-12-24T22:00:00.000Z",
      },
      {
        "action": "n1.outcome.test",
        "actor_id": "n1-turn",
        "actor_kind": "system",
        "audit_id": "audit_10",
        "decision": "allow",
        "delegation_ref": "outcome:out",
        "event_id": null,
        "on_behalf_of": "human:owner",
        "reason": "turn_end",
        "recorded_by": "session/event",
        "target_id": "out",
        "target_kind": "outcome",
        "trace_id": "trace_11",
        "ts": "2026-12-24T22:00:00.000Z",
      },
    ]
  `);
  expect(db.prepare("SELECT * FROM sf_event_refs ORDER BY event_seq, ref_kind").all()).toMatchInlineSnapshot(`
    [
      {
        "event_seq": 1,
        "ref_id": "p",
        "ref_kind": "project",
      },
      {
        "event_seq": 2,
        "ref_id": "crq_test",
        "ref_kind": "capability_approval_ticket",
      },
      {
        "event_seq": 3,
        "ref_id": "b",
        "ref_kind": "bot",
      },
      {
        "event_seq": 3,
        "ref_id": "p",
        "ref_kind": "project",
      },
      {
        "event_seq": 3,
        "ref_id": "s",
        "ref_kind": "session",
      },
      {
        "event_seq": 3,
        "ref_id": "stream",
        "ref_kind": "stream",
      },
    ]
  `);
});
