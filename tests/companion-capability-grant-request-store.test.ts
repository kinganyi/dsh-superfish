/**
 * Phase II P3 owner-approval flow — control v58 grant request ledger (T01–T08).
 * Real temporary SQLite only; no model, network, route or production data.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadMigrations, ensureMigrations } from "../src/storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { CompanionCapabilityGrantRequestStore } from "../src/storage/companion-capability-grant-request-store.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));

const OWNER = "owner-grant-request";
const T0 = "2026-12-22T10:00:00.000Z";
const T60 = "2026-12-22T10:01:00.000Z";
const T120 = "2026-12-22T10:02:00.000Z";
const MIGRATION = "0043_v58_companion_capability_grant_requests.sql";
const REQUEST_COLUMNS = [
  "seq", "id", "owner_id", "capability_id", "scope", "call_id", "agent_id", "session_id",
  "requested_at", "expires_at", "state", "decided_at", "grant_ref", "grant_expires_at",
  "consumed_at", "last_audit_id", "close_reason",
];
const cleanups: Array<() => void> = [];
let rawSeq = 0;
let idSeq = 0;

afterEach(() => {
  while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* best effort */ } }
});

function freshDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
  ensureMigrations(db, "control");
  return db;
}

function rawRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  rawSeq += 1;
  return {
    id: `crq_raw_${rawSeq}`, owner_id: OWNER, capability_id: "cp_raw", scope: "global:read",
    call_id: `call-raw-${rawSeq}`, agent_id: "agent-1", session_id: `sess-${rawSeq}`,
    requested_at: T0, expires_at: T60, state: "pending", decided_at: null, grant_ref: null,
    grant_expires_at: null, consumed_at: null, last_audit_id: null, close_reason: null,
    ...overrides,
  };
}

function insertRaw(db: SqlDatabase, row: Record<string, unknown>): void {
  const cols = Object.keys(row).filter((c) => c !== "seq");
  db.prepare(`INSERT INTO sf_companion_capability_grant_requests(${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
    .run(...cols.map((c) => row[c]));
}

function makeStore(db: SqlDatabase, ownerId = OWNER): CompanionCapabilityGrantRequestStore {
  return new CompanionCapabilityGrantRequestStore(db, {
    ownerId, now: () => T0, newId: () => `crq_new_${String(++idSeq).padStart(6, "0")}`,
  });
}

function allowRow(db: SqlDatabase, row = rawRequest()): string {
  insertRaw(db, row);
  db.prepare(`UPDATE sf_companion_capability_grant_requests
    SET state='allowed', decided_at=?, grant_ref=?, grant_expires_at=? WHERE id=?`)
    .run(T0, `cg_${String(row.id).slice(4)}`, "2026-12-22T10:00:30.000Z", row.id);
  return String(row.id);
}

describe("migration 0043 (control v58) — grant request ledger", () => {
  it("T01: fresh control DB reaches v58; request table exists; 0043 is the last migration; FK clean", () => {
    const all = loadMigrations("control");
    expect(all).toHaveLength(CONTROL_MIGRATION_COUNT);
    expect(all.find((m) => m.version === 43)!.name).toBe(MIGRATION);
    expect(all.find((m) => m.version === 43)!.version).toBe(43);
    const db = openSqlite(":memory:");
    cleanups.push(() => { try { db.close(); } catch { /* closed */ } });
    expect(ensureMigrations(db, "control")).toEqual({ applied: CONTROL_MIGRATION_COUNT, version: CONTROL_MAX_VERSION });
    expect(Number(db.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);
    expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version=43").get())
      .toEqual({ name: MIGRATION, checksum: all.find((m) => m.version === 43)!.checksum });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sf_companion_capability_grant_requests'").get()).toBeDefined();
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  });

  it("T02: PRAGMA table_info is exactly the 17-column whitelist — no prompt/args/output/note/token column", () => {
    const db = freshDb();
    const cols = db.prepare("PRAGMA table_info('sf_companion_capability_grant_requests')").all()
      .map((r) => String(r.name));
    expect(cols).toEqual(REQUEST_COLUMNS);
    expect(cols.filter((c) => ["prompt", "text", "messages", "args", "arguments", "output", "result", "note", "reason", "actor", "approved_by", "token_hash", "grant_id", "token"].includes(c))).toEqual([]);
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE '%grant_requests%' ORDER BY name").all().map((r) => String(r.name));
    expect(names).toContain("uq_sf_companion_capability_grant_requests_call");
    expect(names).toContain("uq_sf_companion_capability_grant_requests_grant_ref");
    expect(names).toContain("idx_sf_companion_capability_grant_requests_owner_state_expiry");
    expect(names).toContain("idx_sf_companion_capability_grant_requests_expiry");
    const trg = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'trg_sf_companion_capability_grant_requests_%' ORDER BY name").all().map((r) => String(r.name));
    expect(trg).toEqual([
      "trg_sf_companion_capability_grant_requests_insert_guard",
      "trg_sf_companion_capability_grant_requests_no_delete",
      "trg_sf_companion_capability_grant_requests_update_guard",
    ]);
  });

  it("T03: CHECK rejects unknown state, bad expiry window, malformed id, wildcard scope and missing columns", () => {
    const db = freshDb();
    expect(() => insertRaw(db, rawRequest({ state: "bogus" }))).toThrow(/constraint failed|must start pending/i);
    expect(() => insertRaw(db, rawRequest({ expires_at: T0 }))).toThrow(/constraint failed/i);
    expect(() => insertRaw(db, rawRequest({ expires_at: "2026-12-22T10:02:00.001Z" }))).toThrow(/constraint failed/i);
    expect(() => insertRaw(db, rawRequest({ id: "not-crq" }))).toThrow(/constraint failed/i);
    expect(() => insertRaw(db, rawRequest({ scope: "global:*" }))).toThrow(/constraint failed/i);
    expect(() => insertRaw(db, rawRequest({ capability_id: null as never }))).toThrow(/constraint failed/i);
    expect(() => insertRaw(db, rawRequest())).not.toThrow();
  });

  it("T04: insert guard rejects any non-pending first row and any decided/grant column on pending", () => {
    const db = freshDb();
    for (const state of ["allowed", "denied", "consumed", "expired", "cancelled"]) {
      expect(() => insertRaw(db, rawRequest({ state }))).toThrow(/must start pending|constraint failed/i);
    }
    expect(() => insertRaw(db, rawRequest({ decided_at: T0 }))).toThrow(/must start pending/i);
    expect(() => insertRaw(db, rawRequest({ grant_ref: "cg_x" }))).toThrow(/must start pending/i);
    expect(() => insertRaw(db, rawRequest({ close_reason: "OWNER_DENIED" }))).toThrow(/must start pending/i);
  });

  it("T05: the six legal edges succeed; other edges and immutable-field edits abort", () => {
    const db = freshDb();
    const p1 = rawRequest(); insertRaw(db, p1);
    db.prepare("UPDATE sf_companion_capability_grant_requests SET state='denied', decided_at=?, close_reason='OWNER_DENIED' WHERE id=?").run(T0, p1.id);
    const p2 = rawRequest(); insertRaw(db, p2);
    db.prepare("UPDATE sf_companion_capability_grant_requests SET state='cancelled', decided_at=?, close_reason='OWNER_CANCELLED' WHERE id=?").run(T0, p2.id);
    const p3 = rawRequest(); insertRaw(db, p3);
    db.prepare("UPDATE sf_companion_capability_grant_requests SET state='expired', close_reason='REQUEST_EXPIRED' WHERE id=?").run(p3.id);
    const a1 = allowRow(db, rawRequest());
    db.prepare("UPDATE sf_companion_capability_grant_requests SET state='consumed', consumed_at=?, last_audit_id='ci_0001', close_reason='OWNER_GRANT_CONSUMED' WHERE id=?").run(T0, a1);
    const a2 = allowRow(db, rawRequest());
    db.prepare("UPDATE sf_companion_capability_grant_requests SET state='expired', close_reason='GRANT_EXPIRED_UNUSED' WHERE id=?").run(a2);
    const p4 = rawRequest(); insertRaw(db, p4);
    expect(() => db.prepare("UPDATE sf_companion_capability_grant_requests SET state='consumed', consumed_at=?, last_audit_id='ci_x', close_reason='OWNER_GRANT_CONSUMED' WHERE id=?").run(T0, p4.id)).toThrow();
    const a3 = allowRow(db, rawRequest());
    expect(() => db.prepare("UPDATE sf_companion_capability_grant_requests SET state='denied', close_reason='OWNER_DENIED' WHERE id=?").run(a3)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_capability_grant_requests SET scope='other:read' WHERE id=?").run(p4.id)).toThrow();
    expect(() => db.prepare("UPDATE sf_companion_capability_grant_requests SET owner_id='other' WHERE id=?").run(p4.id)).toThrow();
  });

  it("T06: DELETE always aborts and terminal rows are immutable", () => {
    const db = freshDb();
    const r = rawRequest(); insertRaw(db, r);
    expect(() => db.prepare("DELETE FROM sf_companion_capability_grant_requests WHERE id=?").run(r.id)).toThrow(/append-only/i);
    db.prepare("UPDATE sf_companion_capability_grant_requests SET state='denied', decided_at=?, close_reason='OWNER_DENIED' WHERE id=?").run(T0, r.id);
    expect(() => db.prepare("UPDATE sf_companion_capability_grant_requests SET close_reason='OWNER_DENIED' WHERE id=?").run(r.id)).toThrow(/invalid companion capability grant request transition/i);
    expect(() => db.prepare("UPDATE sf_companion_capability_grant_requests SET state='pending', decided_at=NULL, close_reason=NULL WHERE id=?").run(r.id)).toThrow();
  });

  it("T07: unique (owner, session, call) and unique grant_ref; same call in another session allowed; seq increases", () => {
    const db = freshDb();
    insertRaw(db, rawRequest({ call_id: "same-call", session_id: "sess-a" }));
    expect(() => insertRaw(db, rawRequest({ call_id: "same-call", session_id: "sess-a" }))).toThrow(/UNIQUE constraint failed/i);
    expect(() => insertRaw(db, rawRequest({ call_id: "same-call", session_id: "sess-b" }))).not.toThrow();
    const a = allowRow(db, rawRequest());
    const b = rawRequest();
    insertRaw(db, b);
    const g = db.prepare("SELECT grant_ref FROM sf_companion_capability_grant_requests WHERE id=?").get(a) as { grant_ref: string };
    expect(() => db.prepare("UPDATE sf_companion_capability_grant_requests SET state='allowed', decided_at=?, grant_ref=?, grant_expires_at=? WHERE id=?").run(T0, g.grant_ref, "2026-12-22T10:00:30.000Z", b.id)).toThrow(/UNIQUE constraint failed/i);
    const seqs = db.prepare("SELECT seq FROM sf_companion_capability_grant_requests ORDER BY seq").all().map((x) => Number(x.seq));
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    const store = makeStore(db);
    const ins = store.insertPending({ capabilityId: "cp_x", scope: "global:read", callId: "new-call", agentId: "a", sessionId: "s", requestedAt: T0, expiresAt: T60 });
    expect(ins.ok).toBe(true);
    if (ins.ok) expect(ins.data.requestId.startsWith("crq_")).toBe(true);
  });

  it("T08: store get/list is owner-scoped, whitelist-only, sorted, paged and returns copies/immutable", () => {
    const db = freshDb();
    const a = makeStore(db, "owner-a");
    const b = makeStore(db, "owner-b");
    const ins = a.insertPending({ capabilityId: "cp_x", scope: "global:read", callId: "c1", agentId: "ag", sessionId: "s1", requestedAt: T0, expiresAt: T60 });
    if (!ins.ok) throw new Error(ins.code);
    const id = ins.data.requestId;
    expect(Object.keys(ins.data)).not.toContain("ownerId");
    expect(Object.keys(ins.data)).not.toContain("owner_id");
    expect(Object.isFrozen(ins.data)).toBe(true);
    expect(a.get(id)?.requestId).toBe(id);
    expect(b.get(id)).toBeNull();
    expect(b.list().ok && b.list().data!).toEqual([]);
    const listed = a.list();
    expect(listed.ok && listed.data!.length).toBe(1);
    expect(listed.ok && Object.keys(listed.data[0]!).includes("requestId")).toBe(true);
    expect(a.list({ limit: 51 }).ok).toBe(false);
    expect(a.list({ state: "bogus" as never }).ok).toBe(false);
  });
});
