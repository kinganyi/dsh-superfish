import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TOOL_CARRIER_MANIFEST_V1,
  ToolCarrierError,
  type PreparedToolCall,
  type ToolCall,
  type ToolExecutor,
  type ToolGrant,
  type ToolManifestEntry,
} from "../src/host/tool-carrier.ts";
import {
  openPersistentToolCarrier,
  type PersistentToolCarrier,
  type PersistentToolCarrierOptions,
} from "../src/host/tool-carrier-persistence.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { loadMigrations } from "../src/storage/migrator.ts";
import {
  ToolCarrierStoreError,
  type ToolCarrierAuditInput,
} from "../src/storage/tool-carrier-store.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));

const BASE = Date.UTC(2026, 0, 15, 12, 0, 0);
const MANIFEST: readonly ToolManifestEntry[] = TOOL_CARRIER_MANIFEST_V1
  .filter((entry) => entry.name === "project.summary" || entry.name === "system.health")
  .map((entry) => Object.freeze({ ...entry }));

const RAW_ARG_SECRET = "RAW_ARG_SECRET_never_persist";
const RAW_RESULT_SECRET = "RAW_RESULT_SECRET_never_persist";
const TOKEN_SECRET = "tok_SECRET_one_time_never_persist";

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-tc-persist-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function openStorage(dir?: string): { dir: string; storage: SqliteStorage } {
  const resolved = dir ?? tempDir();
  const storage = SqliteStorage.open({ dataDir: resolved, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  return { dir: resolved, storage };
}

function makeClock(start = BASE): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function makeExecutor(): { executor: ToolExecutor; calls: () => number } {
  let calls = 0;
  return {
    executor: {
      execute: () => {
        calls += 1;
        return {
          sourceRef: "project:fixture",
          summary: `fixture summary ${RAW_RESULT_SECRET}`,
          data: {
            id: "p-1",
            name: "Fixture",
            status: "active",
            summary: `fixture data ${RAW_RESULT_SECRET}`,
          },
        };
      },
    },
    calls: () => calls,
  };
}

function prepared(overrides: Partial<Omit<PreparedToolCall, "caller">> = {}, requestId = "req-1"): PreparedToolCall {
  return {
    schemaVersion: 1,
    caller: {
      ownerId: "owner-1",
      companionId: "companion-1",
      conversationId: "conv-1",
      turnId: "turn-1",
      requestId,
    },
    brokerBotId: "bot-carrier-1",
    grantId: "grant-1",
    grantVersion: 1,
    tool: "project.summary",
    scope: ["project:read"],
    arguments: { limit: 1, projectId: RAW_ARG_SECRET },
    purpose: "summarize fixture project",
    ...overrides,
  };
}

function makeGrant(overrides: Partial<ToolGrant> = {}): ToolGrant {
  return {
    grantId: "grant-1",
    ownerId: "owner-1",
    brokerBotId: "bot-carrier-1",
    tools: ["project.summary"],
    scopes: ["project:read"],
    version: 1,
    expiresAt: BASE + 3_600_000,
    ...overrides,
  };
}

function sampleAudit(overrides: Partial<ToolCarrierAuditInput> = {}): ToolCarrierAuditInput {
  return {
    auditId: "audit-000001",
    grantId: "grant-1",
    grantVersion: 1,
    brokerBotId: "bot-carrier-1",
    ownerId: "owner-1",
    companionId: "companion-1",
    conversationId: "conv-1",
    turnId: "turn-1",
    requestId: "req-1",
    tool: "project.summary",
    toolKind: "read",
    scope: ["project:read"],
    decision: "success",
    code: "OK",
    argumentsDigest: `sha256:${"a".repeat(64)}`,
    occurredAt: new Date(BASE).toISOString(),
    ...overrides,
  };
}

function makeCarrier(
  store: PersistentToolCarrierOptions["store"],
  options: Partial<PersistentToolCarrierOptions> = {},
): { carrier: PersistentToolCarrier; calls: () => number } {
  const exec = makeExecutor();
  const carrier = openPersistentToolCarrier({
    store,
    manifest: MANIFEST,
    executor: exec.executor,
    now: () => BASE,
    ...options,
  });
  return { carrier, calls: exec.calls };
}

describe("tool carrier persistence (0022_v37_tool_carrier_grants_audit.sql)", () => {
  it("applies the full migration chain and persists versioned, revocable grants across reopen", () => {
    expect(loadMigrations("control").filter((m) => m.version === 22).map((m) => m.name)).toEqual([
      "0022_v37_tool_carrier_grants_audit.sql",
    ]);

    const clock = makeClock();
    const first = openStorage();
  expect(first.storage.getMigrationHealth().control.version).toBe(CONTROL_MAX_VERSION);
    const tables = first.storage.controlDb.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sf_tool_carrier_%' ORDER BY name",
    ).all().map((row) => String(row.name));
    expect(tables).toEqual(["sf_tool_carrier_audit", "sf_tool_carrier_grants", "sf_tool_carrier_spent"]);

    const store = first.storage.toolCarrier;
    const carrier1 = makeCarrier(store, { now: clock.now }).carrier;
    const v1 = makeGrant();
    expect(carrier1.registerGrant(v1)).toMatchObject({ grantId: "grant-1", version: 1 });
    expect(() => carrier1.registerGrant(v1)).toThrowError(ToolCarrierError);
    try {
      carrier1.registerGrant(v1);
      throw new Error("duplicate version should have failed");
    } catch (error) {
      expect(error).toBeInstanceOf(ToolCarrierError);
      expect((error as ToolCarrierError).code).toBe("GRANT_VERSION_CONFLICT");
    }
    expect(store.listGrants()).toHaveLength(1);

    clock.advance(1_000);
    const v2 = makeGrant({ version: 2, oneTime: true, expiresAt: BASE + 7_200_000 });
    carrier1.registerGrant(v2);
    // Older revisions are immutable history; the latest revision is the effective one.
    expect(carrier1.revokeGrant("grant-1", 1)).toBe(false);
    expect(carrier1.revokeGrant("grant-1", 2)).toBe(true);
    expect(carrier1.revokeGrant("grant-1", 2)).toBe(true);

    let rows = store.listGrants();
    expect(rows.map((row) => [row.version, row.revokedAt !== null, row.expiresAt, row.oneTime])).toEqual([
      [1, false, BASE + 3_600_000, false],
      [2, true, BASE + 7_200_000, true],
    ]);
    expect(rows[1]!.createdAt).toBe(new Date(BASE + 1_000).toISOString());
    expect(rows[1]!.updatedAt).toBe(new Date(BASE + 1_000).toISOString());
    expect(store.listGrants({ includeRevoked: false })).toHaveLength(1);
    expect(store.readGrant("grant-1")?.version).toBe(2);
    expect(store.readGrant("grant-1", 1)?.version).toBe(1);
    expect(store.readGrant("missing-grant")).toBeNull();

    first.storage.close();
    const reopened = openStorage(first.dir).storage;
    const carrier2 = makeCarrier(reopened.toolCarrier, { now: clock.now }).carrier;
    expect(carrier2.listGrants().map((row) => row.version)).toEqual([1, 2]);
    expect(carrier2.listGrants()[1]!.revokedAt).not.toBeNull();
    expect(() => carrier2.issueOneTimeToken(prepared({ grantVersion: 2 })))
      .toThrowError(expect.objectContaining({ code: "GRANT_REVOKED" }));

    // A strictly newer revision becomes effective again after restart and survives a reopen.
    clock.advance(1_000);
    const v3 = makeGrant({ version: 3, expiresAt: BASE + 9_000_000 });
    carrier2.registerGrant(v3);
    expect(carrier2.issueOneTimeToken(prepared({ grantVersion: 3 })).grantVersion).toBe(3);
    expect(() => carrier2.registerGrant(makeGrant({ version: 2 }))).toThrowError(ToolCarrierError);
    reopened.close();
    const third = openStorage(first.dir).storage;
    const carrier3 = makeCarrier(third.toolCarrier, { now: clock.now }).carrier;
    expect(third.toolCarrier.listGrants().map((row) => row.version)).toEqual([1, 2, 3]);
    expect(carrier3.readGrant("grant-1")?.revokedAt).toBeNull();
    expect(carrier3.issueOneTimeToken(prepared({ grantVersion: 3 })).grantVersion).toBe(3);
  });

  it("enforces append-only audit, one-way revocation and monotonic revisions at the SQL boundary", () => {
    const { storage } = openStorage();
    const db = storage.controlDb;
    const store = storage.toolCarrier;
    const created = store.insertGrant({
      grantId: "grant-1",
      ownerId: "owner-1",
      brokerBotId: "bot-carrier-1",
      tools: ["project.summary"],
      scopes: ["project:read"],
      version: 1,
      expiresAt: BASE + 3_600_000,
      oneTime: false,
      createdAt: new Date(BASE).toISOString(),
    });

    // Raw mutation of immutable grant fields is rejected.
    expect(() => db.prepare("UPDATE sf_tool_carrier_grants SET tools_json = ? WHERE id = ?")
      .run(JSON.stringify(["system.health"]), created.id)).toThrow(/TOOL_CARRIER_GRANT_IMMUTABLE/);
    expect(() => db.prepare("UPDATE sf_tool_carrier_grants SET updated_at = ? WHERE id = ?")
      .run(new Date(BASE + 5_000).toISOString(), created.id)).toThrow(/TOOL_CARRIER_GRANT_IMMUTABLE/);
    expect(() => db.prepare("DELETE FROM sf_tool_carrier_grants WHERE id = ?").run(created.id))
      .toThrow(/TOOL_CARRIER_GRANT_IMMUTABLE/);
    // Out-of-order / duplicate revisions are rejected even by direct SQL INSERT.
    expect(() => db.prepare(
      "INSERT INTO sf_tool_carrier_grants "
      + "(grant_id, version, broker_bot_id, owner_id, tools_json, scopes_json, expires_at, one_time, created_at, updated_at) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)",
    ).run(
      "grant-1", 1, "bot-carrier-1", "owner-1", JSON.stringify(["project.summary"]),
      JSON.stringify(["project:read"]), BASE + 3_600_000,
      new Date(BASE).toISOString(), new Date(BASE).toISOString(),
    )).toThrow(/TOOL_CARRIER_GRANT_VERSION_CONFLICT/);

    // The one allowed transition is the first revocation; it cannot be replayed or cleared.
    expect(store.revokeGrant("grant-1", new Date(BASE + 5_000).toISOString())).toBe(true);
    expect(() => db.prepare("UPDATE sf_tool_carrier_grants SET revoked_at = ? WHERE id = ?")
      .run(new Date(BASE + 9_000).toISOString(), created.id)).toThrow(/TOOL_CARRIER_GRANT_IMMUTABLE/);
    expect(() => db.prepare("UPDATE sf_tool_carrier_grants SET revoked_at = NULL WHERE id = ?").run(created.id))
      .toThrow(/TOOL_CARRIER_GRANT_IMMUTABLE/);

    const audit = store.appendAudit(sampleAudit());
    expect(() => db.prepare("UPDATE sf_tool_carrier_audit SET decision = 'denied' WHERE seq = ?").run(audit.seq))
      .toThrow(/TOOL_CARRIER_AUDIT_APPEND_ONLY/);
    expect(() => db.prepare("DELETE FROM sf_tool_carrier_audit WHERE seq = ?").run(audit.seq))
      .toThrow(/TOOL_CARRIER_AUDIT_APPEND_ONLY/);

    store.appendSpent({
      requestDigest: `sha256:${"b".repeat(64)}`,
      tokenDigest: `sha256:${"c".repeat(64)}`,
      grantId: "grant-1",
      grantVersion: 1,
      oneTime: false,
      spentAt: new Date(BASE).toISOString(),
    });
    expect(() => db.prepare("UPDATE sf_tool_carrier_spent SET one_time = 1").run())
      .toThrow(/TOOL_CARRIER_SPENT_APPEND_ONLY/);
    expect(() => db.prepare("DELETE FROM sf_tool_carrier_spent").run())
      .toThrow(/TOOL_CARRIER_SPENT_APPEND_ONLY/);
  });

  it("validates audit input against a strict whitelist and returns frozen read-only views", () => {
    const { storage } = openStorage();
    const store = storage.toolCarrier;
    const valid = sampleAudit();
    const first = store.appendAudit(valid);
    expect(first).toMatchObject({ seq: 1, ...valid });

    for (const forbidden of ["token", "oneTimeToken", "rawArgs", "rawArguments", "rawResult", "rawOutput", "stack", "secret"]) {
      expect(() => store.appendAudit({ ...valid, auditId: `audit-${forbidden}`, [forbidden]: "leak" } as ToolCarrierAuditInput))
        .toThrowError(ToolCarrierStoreError);
    }
    expect(() => store.appendAudit({ ...valid, auditId: "audit-000002", tool: "x".repeat(129) }))
      .toThrowError(/bounded/);
    expect(() => store.appendAudit({ ...valid, auditId: "audit-000003", argumentsDigest: "raw:leak" }))
      .toThrowError(/sha256/);
    expect(() => store.appendAudit({ ...valid, auditId: "audit-000004", occurredAt: "2026-01-15 12:00:00" }))
      .toThrowError(/ISO-8601/);
    expect(() => store.appendAudit({ ...valid, auditId: "audit-000005", grantVersion: 0 }))
      .toThrowError(/positive safe integer/);
    expect(store.listAudit()).toHaveLength(1);

    store.appendAudit(sampleAudit({ auditId: "audit-000002", decision: "denied", code: "TOKEN_REPLAY", toolKind: null, argumentsDigest: null }));
    store.appendAudit(sampleAudit({ auditId: "audit-000003", decision: "confirmation_required", toolKind: "write", code: "NEEDS_OWNER_CONFIRMATION" }));
    expect(store.listAudit({ decision: "denied" }).map((row) => row.code)).toEqual(["TOKEN_REPLAY"]);
    expect(store.listAudit({ limit: 2 }).map((row) => row.seq)).toEqual([1, 2]);
    expect(store.listAudit({ sinceSeq: 2 }).map((row) => row.seq)).toEqual([3]);
    expect(store.listAudit({ grantId: "grant-1", grantVersion: 1, tool: "project.summary" })).toHaveLength(3);
    expect(() => store.listAudit({ limit: 1001 })).toThrowError(ToolCarrierStoreError);
    expect(() => store.listAudit({ raw: "x" } as never)).toThrowError(/unsupported field/);

    const listed = store.listAudit();
    expect(Object.isFrozen(listed)).toBe(true);
    expect(Object.isFrozen(listed[0])).toBe(true);
    expect(Object.isFrozen(listed[0]!.scope)).toBe(true);
    expect(() => {
      (listed[0]!.scope as string[]).push("project:write");
    }).toThrow(TypeError);
    expect(() => {
      (listed as unknown as unknown[]).pop();
    }).toThrow(TypeError);
  });

  it("mirrors success and denial audit events, keeps no secrets, and ignores extra-key audit pollution", async () => {
    const clock = makeClock();
    const { storage } = openStorage();
    const store = storage.toolCarrier;
    const { carrier, calls } = makeCarrier(store, {
      now: clock.now,
      tokenFactory: () => TOKEN_SECRET,
    });
    carrier.registerGrant(makeGrant());

    const issued = carrier.issueOneTimeToken(prepared());
    expect(issued.oneTimeToken).toBe(TOKEN_SECRET);
    const result = await carrier.invoke(issued);
    expect(result.status).toBe("success");
    expect(result.code).toBe("OK");
    expect(calls()).toBe(1);
    expect(result.evidence?.summary).toContain(RAW_RESULT_SECRET);

    let events = carrier.listAudit();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      seq: 1,
      auditId: result.permissionAuditId,
      at: BASE,
      grantId: "grant-1",
      grantVersion: 1,
      tool: "project.summary",
      toolKind: "read",
      scope: ["project:read"],
      decision: "success",
      code: "OK",
    });
    expect(events[0]!.actor).toEqual({
      brokerBotId: "bot-carrier-1",
      onBehalfOf: {
        ownerId: "owner-1",
        companionId: "companion-1",
        conversationId: "conv-1",
        turnId: "turn-1",
        requestId: "req-1",
      },
    });
    expect(events[0]!.argumentsDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(store.listAudit()[0]!.occurredAt).toBe(new Date(BASE).toISOString());

    // Token replay denial is audited too (and never reaches the executor).
    const replay = await carrier.invoke(issued);
    expect(replay.status).toBe("denied");
    expect(replay.code).toBe("TOKEN_REPLAY");
    expect(calls()).toBe(1);

    // Early core rejection of a malformed envelope is audited with its sanitized metadata.
    const malformed = await carrier.invoke({} as ToolCall);
    expect(malformed.status).toBe("denied");
    expect(malformed.code).toBe("INVALID_CALLER");
    expect(calls()).toBe(1);

    // A well-formed envelope naming an unknown tool is rejected before token checks and audited.
    const unknown = await carrier.invoke({ ...issued, tool: "unknown.tool", oneTimeToken: "never-issued-token" });
    expect(unknown.status).toBe("denied");
    expect(unknown.code).toBe("UNKNOWN_TOOL");

    events = carrier.listAudit();
    expect(events.map((event) => event.code)).toEqual(["OK", "TOKEN_REPLAY", "INVALID_CALLER", "UNKNOWN_TOOL"]);
    expect(events.map((event) => event.decision)).toEqual(["success", "denied", "denied", "denied"]);
    expect(new Set(events.map((event) => event.auditId)).size).toBe(4);
    expect(events[2]!.actor.onBehalfOf.ownerId).toBe("");
    expect(events[2]!.argumentsDigest).toBeNull();
    expect(carrier.listAudit({ decision: "denied", limit: 2 }).map((event) => event.code)).toEqual([
      "TOKEN_REPLAY", "INVALID_CALLER",
    ]);
    expect(store.listAudit()).toHaveLength(4);

    // No ledger column/row stores the one-time token, raw arguments, raw result or a stack.
    const ledgerDump = JSON.stringify({
      grants: store.listGrants(),
      audit: store.listAudit({ limit: 1000 }),
      spent: store.listSpent(),
    });
    for (const secret of [TOKEN_SECRET, RAW_ARG_SECRET, RAW_RESULT_SECRET]) {
      expect(ledgerDump).not.toContain(secret);
    }
    const columns = (table: string): string[] => (storage.controlDb.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>)
      .map((row) => String(row.name));
    expect(columns("sf_tool_carrier_audit")).not.toContain("token");
    expect(columns("sf_tool_carrier_audit")).not.toContain("raw_args");
    expect(columns("sf_tool_carrier_audit")).not.toContain("raw_result");
    expect(columns("sf_tool_carrier_audit")).not.toContain("stack");
    expect(columns("sf_tool_carrier_grants")).not.toContain("token");

    // Store-side audit input cannot be polluted with token/raw/stack fields.
    expect(() => store.appendAudit({ ...sampleAudit({ auditId: "audit-polluted" }), token: TOKEN_SECRET } as unknown as ToolCarrierAuditInput))
      .toThrowError(/unsupported field "token"/);
    expect(store.listAudit()).toHaveLength(4);
  });

  it("denies old tokens, replayed requests and spent one-time grants after restart; continues audit sequence", async () => {
    const firstOpen = openStorage();
    const clock = makeClock();
    let tokenSeq = 0;
    const firstExec = makeExecutor();
    const first = openPersistentToolCarrier({
      store: firstOpen.storage.toolCarrier,
      manifest: MANIFEST,
      executor: firstExec.executor,
      now: clock.now,
      tokenFactory: () => `restart-token-${++tokenSeq}`,
    });
    first.registerGrant(makeGrant({ grantId: "grant-replay" }));
    first.registerGrant(makeGrant({ grantId: "grant-once", oneTime: true }));

    const callReplay = first.issueOneTimeToken(prepared({ grantId: "grant-replay" }, "req-replay"));
    expect((await first.invoke(callReplay)).code).toBe("OK");
    const callOnce = first.issueOneTimeToken(prepared({ grantId: "grant-once" }, "req-once"));
    expect((await first.invoke(callOnce)).code).toBe("OK");
    const callUnused = first.issueOneTimeToken(prepared({ grantId: "grant-replay" }, "req-unused"));
    expect(firstExec.calls()).toBe(2);
    expect(firstOpen.storage.toolCarrier.listSpent()).toHaveLength(2);
    const spentBefore = JSON.stringify(firstOpen.storage.toolCarrier.listSpent());
    expect(spentBefore).not.toContain("restart-token-");
    expect(spentBefore).not.toContain("req-replay");

    firstOpen.storage.close();
    const secondOpen = openStorage(firstOpen.dir);
    const secondExec = makeExecutor();
    const second = openPersistentToolCarrier({
      store: secondOpen.storage.toolCarrier,
      manifest: MANIFEST,
      executor: secondExec.executor,
      now: clock.now,
      tokenFactory: () => `after-restart-token-${++tokenSeq}`,
    });
    expect(second.listGrants().map((row) => row.grantId)).toEqual(["grant-once", "grant-replay"]);

    // A token consumed before the restart is denied by its digest; an unused old token was never
    // restored and is therefore unknown. Neither can reach the executor.
    const oldConsumed = await second.invoke(callReplay);
    expect(oldConsumed.status).toBe("denied");
    expect(oldConsumed.code).toBe("TOKEN_REPLAY");
    const oldUnused = await second.invoke(callUnused);
    expect(oldUnused.status).toBe("denied");
    expect(oldUnused.code).toBe("TOKEN_UNKNOWN");
    const oldOnce = await second.invoke(callOnce);
    expect(oldOnce.status).toBe("denied");
    expect(oldOnce.code).toBe("TOKEN_REPLAY");
    expect(secondExec.calls()).toBe(0);

    // A freshly minted token cannot reuse a requestId consumed before the restart.
    const freshTokenForOldRequest = second.issueOneTimeToken(prepared({ grantId: "grant-replay" }, "req-replay"));
    expect(freshTokenForOldRequest.oneTimeToken).not.toBe(callReplay.oneTimeToken);
    const requestReplay = await second.invoke(freshTokenForOldRequest);
    expect(requestReplay.status).toBe("denied");
    expect(requestReplay.code).toBe("REQUEST_REPLAY");
    expect(secondExec.calls()).toBe(0);

    // A one-time grant consumed before the restart stays exhausted at the same revision.
    expect(() => second.issueOneTimeToken(prepared({ grantId: "grant-once" }, "req-once-2")))
      .toThrowError(expect.objectContaining({ code: "GRANT_ONE_TIME_EXHAUSTED" }));
    // A strictly newer revision is a fresh authority and can execute once.
    second.registerGrant(makeGrant({ grantId: "grant-once", version: 2, oneTime: true, expiresAt: BASE + 5_400_000 }));
    const callOnceV2 = second.issueOneTimeToken(prepared({ grantId: "grant-once", grantVersion: 2 }, "req-once-v2"));
    expect((await second.invoke(callOnceV2)).code).toBe("OK");
    expect(secondExec.calls()).toBe(1);
    expect(() => second.issueOneTimeToken(prepared({ grantId: "grant-once", grantVersion: 2 }, "req-once-v2b")))
      .toThrowError(expect.objectContaining({ code: "GRANT_ONE_TIME_EXHAUSTED" }));

    const events = second.listAudit();
    expect(events.map((event) => event.code)).toEqual([
      "OK", "OK", "TOKEN_REPLAY", "TOKEN_UNKNOWN", "TOKEN_REPLAY", "REQUEST_REPLAY", "OK",
    ]);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(new Set(events.map((event) => event.auditId)).size).toBe(events.length);
    expect(events[0]!.auditId).toBe("audit-000001");
    expect(events[6]!.auditId).toBe("audit-000007");
    expect(secondOpen.storage.toolCarrier.listSpent()).toHaveLength(3);

    // Reopen once more: the v2 one-time grant is now spent too, and replay still fails closed.
    secondOpen.storage.close();
    const thirdOpen = openStorage(firstOpen.dir);
    const thirdExec = makeExecutor();
    const third = openPersistentToolCarrier({
      store: thirdOpen.storage.toolCarrier,
      manifest: MANIFEST,
      executor: thirdExec.executor,
      now: clock.now,
      tokenFactory: () => `third-token-${++tokenSeq}`,
    });
    expect(() => third.issueOneTimeToken(prepared({ grantId: "grant-once", grantVersion: 2 }, "req-once-v2c")))
      .toThrowError(expect.objectContaining({ code: "GRANT_ONE_TIME_EXHAUSTED" }));
    const replayV2 = await third.invoke(callOnceV2);
    expect(replayV2.code).toBe("TOKEN_REPLAY");
    expect(thirdExec.calls()).toBe(0);
    expect(third.listAudit().at(-1)).toMatchObject({ code: "TOKEN_REPLAY", auditId: "audit-000008", seq: 8 });
  });
});
