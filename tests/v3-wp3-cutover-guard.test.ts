/**
 * P0-06 / F-HG-01 — legacy open-grant cutover must really block `redeem()`.
 *
 * Sandbox: a fresh os.tmpdir() sqlite file runs every official control migration plus the
 * migration handoff drafts (or uses the formal migration when it has been promoted).
 * Never touches a production data directory.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { CompanionCapabilityGrantStore } from "../src/storage/companion-capability-grant-store.ts";
import { ApprovalTicketStore } from "../src/storage/approval-ticket-store.ts";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import { CompanionCapabilityInvocationStore } from "../src/storage/companion-capability-invocation-store.ts";
import { CompanionCapabilityGateway } from "../src/app/companion-capability-gateway.ts";
import {
  COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY,
  registerCompanionBuiltinCapabilities,
} from "../src/app/companion-capability-builtin.ts";
import { applyHandoffDrafts } from "../scripts/verify-3.0-p0-security.mjs";

const OWNER = "owner-cutover-guard-test";
const T0 = "2026-12-24T00:00:00.000Z";
const SCOPE = "global:read";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* best effort */ } }
});

function freshDb(): { db: SqlDatabase; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "sf-wp3-cutover-guard-"));
  cleanups.push(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }); } catch { /* ignore */ } });
  const db = openSqlite(join(dir, "control.sqlite"));
  cleanups.push(() => { try { db.close(); } catch { /* ignore */ } });
  ensureMigrations(db, "control");
  applyHandoffDrafts(db);
  return { db, dir };
}

describe("P0-06 cutover guard · F-HG-01 legacy open grant cannot redeem after cleanup", () => {
  it("cleanupLegacyOpenGrants() closes the issued grant: redeem returns ok:false and the row stays issued/unconsumed; a consumed historical grant still answers GRANT_ALREADY_CONSUMED", () => {
    const { db } = freshDb();
    const now = () => T0;
    const grants = new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now });
    const tickets = new ApprovalTicketStore(db, { now });

    const open = grants.issue({
      capabilityId: "cp_cutover_demo", scope: SCOPE, callId: "call-cut-1", agentId: "agent-cut",
      sessionId: "sess-cut", ttlMs: 300000, now: T0,
    });
    if (!open.ok) throw new Error(`issue open: ${open.code}`);
    const consumed = grants.issue({
      capabilityId: "cp_cutover_demo", scope: SCOPE, callId: "call-cut-2", agentId: "agent-cut",
      sessionId: "sess-cut", ttlMs: 300000, now: T0,
    });
    if (!consumed.ok) throw new Error(`issue consumed: ${consumed.code}`);
    const first = grants.redeem(consumed.data.grantId, {
      capabilityId: "cp_cutover_demo", scope: SCOPE, callId: "call-cut-2", agentId: "agent-cut",
      sessionId: "sess-cut", now: T0,
    });
    expect(first.ok).toBe(true);

    expect(tickets.cleanupLegacyOpenGrants(T0)).toBe(1);
    expect(tickets.cleanupLegacyOpenGrants(T0)).toBe(0);

    const blocked = grants.redeem(open.data.grantId, {
      capabilityId: "cp_cutover_demo", scope: SCOPE, callId: "call-cut-1", agentId: "agent-cut",
      sessionId: "sess-cut", now: T0,
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.code).toBe("GRANT_CUTOVER_CLOSED");
    const row = db.prepare(
      "SELECT outcome, consumed_at FROM sf_companion_capability_grants WHERE id = ?",
    ).get(open.data.id) as { outcome: string; consumed_at: string | null };
    expect(row.outcome).toBe("issued");
    expect(row.consumed_at).toBeNull();

    const again = grants.redeem(consumed.data.grantId, {
      capabilityId: "cp_cutover_demo", scope: SCOPE, callId: "call-cut-2", agentId: "agent-cut",
      sessionId: "sess-cut", now: T0,
    });
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("GRANT_ALREADY_CONSUMED");
  });

  it("gateway.executeWithOwnerGrant returns a clean denial (not a throw) for a cutover-closed grant", async () => {
    const { db } = freshDb();
    const now = () => T0;
    const registry = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now });
    const reg = registerCompanionBuiltinCapabilities(registry);
    expect(reg.ok).toBe(true);
    const builtinId = registry.listCapabilities().find((x) => x.stableKey === COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY)!.id;
    expect(registry.configureCapabilityOwner({
      capabilityId: builtinId, enabled: true, allowAuto: false, allowedScopes: [SCOPE], now: T0,
    }).ok).toBe(true);
    let calls = 0;
    const gateway = new CompanionCapabilityGateway({
      registryStore: registry,
      invocationsStore: new CompanionCapabilityInvocationStore(db, { ownerId: OWNER, now }),
      grantsStore: new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now }),
      handlers: { [COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY]: () => { calls += 1; return { service: "superfish", readOnly: true }; } },
      now,
      monotonicNowMs: () => 0,
    });
    const grants = new CompanionCapabilityGrantStore(db, { ownerId: OWNER, now });
    const issued = grants.issue({
      capabilityId: builtinId, scope: SCOPE, callId: "call-cut-gw", agentId: "agent-cut", sessionId: "sess-cut",
      ttlMs: 300000, now: T0,
    });
    if (!issued.ok) throw new Error(issued.code);
    expect(new ApprovalTicketStore(db, { now }).cleanupLegacyOpenGrants(T0)).toBe(1);
    const res = await gateway.executeWithOwnerGrant(builtinId, {
      scope: SCOPE, grantId: issued.data.grantId, callId: "call-cut-gw", agentId: "agent-cut",
      sessionId: "sess-cut", now: T0,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("GRANT_CUTOVER_CLOSED");
    expect(calls).toBe(0);
  });
});
