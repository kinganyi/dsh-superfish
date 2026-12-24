import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import {
  CARRIER_SCOPE_PROJECT_READ,
  CARRIER_SCOPE_SYSTEM_READ,
  CARRIER_SOURCE_SYSTEM_HEALTH,
  CARRIER_TOOL_PROJECT_SUMMARY,
  CARRIER_TOOL_SYSTEM_HEALTH,
  type CarrierCallRequest,
} from "../src/host/tool-carrier-bridge.ts";
import {
  CARRIER_RUNTIME_DEFAULT_OWNER_ID,
  CARRIER_RUNTIME_LIMITS,
  openCarrierRuntime,
  type CarrierRuntime,
  type CarrierRuntimeOptions,
  type GrantReadInput,
} from "../src/host/tool-carrier-runtime.ts";
import {
  ToolCarrierError,
  type ToolCall,
  type ToolGrant,
} from "../src/host/tool-carrier.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));

const OWNER_ID = "owner-runtime-test";
const CARRIER_BOT = "bot-carrier-configured-test";
const COMPANION_ID = "companion-home-1";
const BASE_NOW = Date.parse("2026-12-20T10:00:00.000Z");
const ALL_TOOLS = [CARRIER_TOOL_PROJECT_SUMMARY, CARRIER_TOOL_SYSTEM_HEALTH] as const;
const ALL_SCOPES = [CARRIER_SCOPE_PROJECT_READ, CARRIER_SCOPE_SYSTEM_READ] as const;

interface Env {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
}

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

function makeClock(start = BASE_NOW): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function openEnv(dir?: string): Env {
  let resolved = dir;
  if (resolved === undefined) {
    resolved = mkdtempSync(join(tmpdir(), "sf-tc-runtime-"));
    const dirToRemove = resolved;
    cleanups.push(() => rmSync(dirToRemove, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  }
  const storage = SqliteStorage.open({ dataDir: resolved, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  return { dir: resolved, storage, engine: new SuperfishEngine(storage) };
}

function openRuntime(
  env: Env,
  overrides: Partial<Omit<CarrierRuntimeOptions, "engine" | "storage">> = {},
): CarrierRuntime {
  const runtime = openCarrierRuntime({
    engine: env.engine,
    storage: env.storage,
    brokerBotId: CARRIER_BOT,
    ownerId: OWNER_ID,
    ...overrides,
  });
  cleanups.push(() => runtime.close());
  return runtime;
}

function addProject(env: Env, name: string, rootSuffix = "private-owner-workspace-SECRET"): string {
  const created = env.engine.createProject(
    { name, type: "ops", rootPath: join(env.dir, rootSuffix) },
    OWNER_ID,
  );
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("project fixture creation failed");
  return created.data.projectId;
}

function makeCaller(requestId: string, overrides: Partial<CarrierCallRequest["caller"]> = {}): CarrierCallRequest["caller"] {
  return {
    ownerId: OWNER_ID,
    companionId: COMPANION_ID,
    conversationId: "conv-runtime-1",
    turnId: "turn-runtime-1",
    requestId,
    ...overrides,
  };
}

function makeRequest(
  grant: Pick<ToolGrant, "grantId" | "version">,
  requestId = "req-1",
  overrides: Partial<CarrierCallRequest> = {},
): CarrierCallRequest {
  const caller = overrides.caller ?? makeCaller(requestId);
  return {
    schemaVersion: 1,
    caller,
    grantId: grant.grantId,
    grantVersion: grant.version,
    tool: CARRIER_TOOL_PROJECT_SUMMARY,
    scope: [CARRIER_SCOPE_PROJECT_READ],
    arguments: { limit: 5 },
    purpose: "回答主人关于项目进展的问题",
    ...overrides,
  };
}

function healthRequest(
  grant: Pick<ToolGrant, "grantId" | "version">,
  requestId: string,
  overrides: Partial<CarrierCallRequest> = {},
): CarrierCallRequest {
  return makeRequest(grant, requestId, {
    tool: CARRIER_TOOL_SYSTEM_HEALTH,
    scope: [CARRIER_SCOPE_SYSTEM_READ],
    arguments: undefined,
    ...overrides,
  });
}

function countReads(engine: SuperfishEngine): { listProjects: number; getHealth: number } {
  const counts = { listProjects: 0, getHealth: 0 };
  const originalList = engine.listProjects.bind(engine);
  const originalHealth = engine.getHealth.bind(engine);
  engine.listProjects = () => {
    counts.listProjects += 1;
    return originalList();
  };
  engine.getHealth = () => {
    counts.getHealth += 1;
    return originalHealth();
  };
  return counts;
}

function tableCounts(db: SqliteStorage["memoryDb"], like: string): Record<string, number> {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ORDER BY name",
  ).all(like) as Array<{ name: unknown }>;
  const counts: Record<string, number> = {};
  for (const row of rows) {
    const name = String(row.name);
    const countRow = db.prepare(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).get() as { n?: unknown } | undefined;
    counts[name] = Number(countRow?.n ?? 0);
  }
  return counts;
}

function makeCapturingTokens(): { tokenFactory: () => string; tokens: string[] } {
  const tokens: string[] = [];
  return {
    tokens,
    tokenFactory: () => {
      const token = `runtime-secret-token-${tokens.length + 1}`;
      tokens.push(token);
      return token;
    },
  };
}

describe("persistent read-only CarrierBroker runtime", () => {
  it("runs real project.summary/system.health through SqliteStorage.toolCarrier and persists evidence/audit only", async () => {
    const clock = makeClock();
    const env = openEnv();
  expect(env.storage.getMigrationHealth().control.version).toBe(CONTROL_MAX_VERSION);
    expect(env.storage.controlDb.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'sf_tool_carrier_%' ORDER BY name",
    ).all().map((row) => String(row.name))).toEqual([
      "sf_tool_carrier_audit",
      "sf_tool_carrier_grants",
      "sf_tool_carrier_spent",
    ]);

    const projectTitle = "真实载体只读项目";
    const projectId = addProject(env, projectTitle);
    const reads = countReads(env.engine);
    const memoryBefore = tableCounts(env.storage.memoryDb, "%");
    const botsBefore = tableCounts(env.storage.controlDb, "%bot%");
    const memoryGenBefore = env.storage.getGenerations().memoryGen;
    const { tokenFactory, tokens } = makeCapturingTokens();
    const runtime = openRuntime(env, { now: clock.now, tokenFactory });
    const grant = runtime.grantRead({
      grantId: "grant-read-all",
      tools: [...ALL_TOOLS],
      scopes: [...ALL_SCOPES],
      expiresInMs: 600_000,
    });
    expect(grant).toMatchObject({
      grantId: "grant-read-all",
      ownerId: OWNER_ID,
      brokerBotId: CARRIER_BOT,
      tools: [...ALL_TOOLS],
      scopes: [...ALL_SCOPES],
      version: 1,
      expiresAt: BASE_NOW + 600_000,
    });
    expect(env.storage.toolCarrier.readGrant("grant-read-all")).toMatchObject({
      ownerId: OWNER_ID,
      brokerBotId: CARRIER_BOT,
      tools: [...ALL_TOOLS],
      scopes: [...ALL_SCOPES],
      version: 1,
      revokedAt: null,
    });

    const summary = await runtime.invokeForCompanion(makeRequest(grant, "req-summary"));
    expect(summary.status).toBe("success");
    expect(summary.code).toBe("OK");
    expect(summary.requestId).toBe("req-summary");
    expect(summary.evidence?.trust).toBe("untrusted");
    expect(summary.evidence?.sourceRef).toBe(projectId);
    const summaryData = summary.evidence?.data as {
      count: number;
      totalProjects: number;
      projects: Array<Record<string, unknown>>;
    };
    expect(summaryData.count).toBe(1);
    expect(summaryData.totalProjects).toBe(1);
    expect(summaryData.projects).toHaveLength(1);
    expect(summaryData.projects[0]).toMatchObject({ projectId, title: projectTitle, status: "active" });
    expect(Object.keys(summaryData.projects[0]!).sort()).toEqual([
      "progress",
      "projectId",
      "status",
      "title",
      "updatedAt",
    ]);

    const health = await runtime.invokeForCompanion(healthRequest(grant, "req-health"));
    expect(health.status).toBe("success");
    expect(health.code).toBe("OK");
    expect(health.evidence?.sourceRef).toBe(CARRIER_SOURCE_SYSTEM_HEALTH);
    const healthData = health.evidence?.data as Record<string, unknown>;
    expect(Object.keys(healthData).sort()).toEqual(["edition", "healthy", "status"]);
    expect(healthData.healthy).toBe(true);
    expect(healthData.status).toBe("ok");
    expect(typeof healthData.edition).toBe("string");
    expect(String(healthData.edition).length).toBeGreaterThan(0);

    expect(reads).toEqual({ listProjects: 1, getHealth: 1 });
    expect(tokens).toHaveLength(2);
    const resultJson = JSON.stringify({ summary, health });
    for (const banned of ["rootPath", "dataDir", "databases", "private-owner-workspace-SECRET", env.dir]) {
      expect(resultJson).not.toContain(banned);
    }
    for (const token of tokens) {
      expect(resultJson).not.toContain(token);
    }
    expect(resultJson).not.toMatch(/oneTimeToken|grantId|grantVersion/);

    const audit = runtime.listAudit();
    expect(audit.map((event) => [event.seq, event.auditId, event.decision, event.code, event.tool, event.scope])).toEqual([
      [1, summary.permissionAuditId, "success", "OK", CARRIER_TOOL_PROJECT_SUMMARY, [CARRIER_SCOPE_PROJECT_READ]],
      [2, health.permissionAuditId, "success", "OK", CARRIER_TOOL_SYSTEM_HEALTH, [CARRIER_SCOPE_SYSTEM_READ]],
    ]);
    for (const event of audit) {
      expect(event.actor).toEqual({
        brokerBotId: CARRIER_BOT,
        onBehalfOf: makeCaller(event.actor.onBehalfOf.requestId),
      });
      expect(event.grantId).toBe("grant-read-all");
      expect(event.grantVersion).toBe(1);
      expect(event.toolKind).toBe("read");
      expect(event.argumentsDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(Object.isFrozen(event)).toBe(true);
    }
    expect(Object.isFrozen(audit)).toBe(true);
    const storedAudit = env.storage.toolCarrier.listAudit({ limit: 1000 });
    expect(storedAudit.map((row) => [row.seq, row.auditId, row.code, row.decision])).toEqual(
      audit.map((event) => [event.seq, event.auditId, event.code, event.decision]),
    );

    const auditJson = JSON.stringify(audit);
    for (const banned of [
      "rootPath",
      "dataDir",
      "private-owner-workspace-SECRET",
      env.dir,
      projectTitle,
      "回答主人",
    ]) {
      expect(auditJson).not.toContain(banned);
    }
    for (const token of tokens) expect(auditJson).not.toContain(token);
    const ledgerDump = JSON.stringify({
      grants: env.storage.toolCarrier.listGrants(),
      audit: storedAudit,
      spent: env.storage.toolCarrier.listSpent(),
    });
    for (const token of tokens) expect(ledgerDump).not.toContain(token);
    for (const banned of ["private-owner-workspace-SECRET", env.dir, "rootPath", "dataDir"]) {
      expect(ledgerDump).not.toContain(banned);
    }
    expect(env.storage.toolCarrier.listSpent()).toHaveLength(2);

    expect(tableCounts(env.storage.memoryDb, "%")).toEqual(memoryBefore);
    expect(env.storage.getGenerations().memoryGen).toBe(memoryGenBefore);
    expect(tableCounts(env.storage.controlDb, "%bot%")).toEqual(botsBefore);
    expect(env.storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_bots").get()).toMatchObject({ n: 0 });
  });

  it("limits grants to the read manifest, derives minimal default scopes, bumps versions and defaults owner", () => {
    const clock = makeClock();
    const env = openEnv();
    const runtime = openRuntime(env, { now: clock.now });

    const minimal = runtime.grantRead({ grantId: "grant-min", tools: [CARRIER_TOOL_PROJECT_SUMMARY] });
    expect(minimal.tools).toEqual([CARRIER_TOOL_PROJECT_SUMMARY]);
    expect(minimal.scopes).toEqual([CARRIER_SCOPE_PROJECT_READ]);
    expect(minimal.expiresAt).toBe(BASE_NOW + CARRIER_RUNTIME_LIMITS.defaultGrantExpiresInMs);
    expect(env.storage.toolCarrier.readGrant("grant-min")).toMatchObject({
      tools: [CARRIER_TOOL_PROJECT_SUMMARY],
      scopes: [CARRIER_SCOPE_PROJECT_READ],
      brokerBotId: CARRIER_BOT,
    });

    const beforeInvalid = env.storage.toolCarrier.listGrants().length;
    const invalid: unknown[] = [
      { tools: ["project.write"], scopes: [CARRIER_SCOPE_PROJECT_READ] },
      { tools: ["memory.write"], scopes: ["memory:read"] },
      { tools: ["project.summary", "project.write"] },
      { tools: ["*"] },
      { tools: ["project.summary"], scopes: ["*"] },
      { tools: ["project.summary"], scopes: ["project:*"] },
      { tools: ["project.summary"], scopes: ["project:read", "project:write"] },
      { tools: ["project.summary"], scopes: ["project:read", "system:write"] },
      { tools: ["project.summary"], scopes: ["system:read"] },
      { tools: ["project.summary"], scopes: [] },
      { tools: [] },
      { tools: [CARRIER_TOOL_PROJECT_SUMMARY], brokerBotId: "bot-override-attempt" },
      { tools: [CARRIER_TOOL_PROJECT_SUMMARY], expiresInMs: 0 },
      { tools: [CARRIER_TOOL_PROJECT_SUMMARY], expiresInMs: -1 },
      { tools: [CARRIER_TOOL_PROJECT_SUMMARY], expiresInMs: CARRIER_RUNTIME_LIMITS.maxGrantExpiresInMs + 1 },
    ];
    for (const input of invalid) {
      expect(() => runtime.grantRead(input as GrantReadInput)).toThrowError(ToolCarrierError);
    }
    expect(env.storage.toolCarrier.listGrants()).toHaveLength(beforeInvalid);

    const v1 = runtime.grantRead({
      grantId: "grant-versioned",
      tools: [CARRIER_TOOL_PROJECT_SUMMARY],
      scopes: [CARRIER_SCOPE_PROJECT_READ],
    });
    const v2 = runtime.grantRead({
      grantId: "grant-versioned",
      tools: [CARRIER_TOOL_SYSTEM_HEALTH],
      scopes: [CARRIER_SCOPE_SYSTEM_READ],
    });
    expect([v1.version, v2.version]).toEqual([1, 2]);
    expect(env.storage.toolCarrier.listGrants({ grantId: "grant-versioned" }).map((row) => row.version))
      .toEqual([1, 2]);

    const c1 = runtime.grantRead({ companionId: COMPANION_ID, tools: [CARRIER_TOOL_SYSTEM_HEALTH] });
    const c2 = runtime.grantRead({ companionId: COMPANION_ID, tools: [CARRIER_TOOL_SYSTEM_HEALTH] });
    expect(c2.grantId).toBe(c1.grantId);
    expect([c1.version, c2.version]).toEqual([1, 2]);
    expect(c1.ownerId).toBe(OWNER_ID);
    expect(c1.brokerBotId).toBe(CARRIER_BOT);

    const defaultOwnerRuntime = openCarrierRuntime({
      engine: env.engine,
      storage: env.storage,
      brokerBotId: CARRIER_BOT,
      now: clock.now,
    });
    cleanups.push(() => defaultOwnerRuntime.close());
    const defaultOwnerGrant = defaultOwnerRuntime.grantRead({
      companionId: COMPANION_ID,
      tools: [CARRIER_TOOL_PROJECT_SUMMARY],
    });
    expect(defaultOwnerGrant.ownerId).toBe(CARRIER_RUNTIME_DEFAULT_OWNER_ID);
    expect(defaultOwnerGrant.brokerBotId).toBe(CARRIER_BOT);

    expect(() => openCarrierRuntime({
      engine: env.engine,
      storage: env.storage,
      brokerBotId: "   ",
    })).toThrowError(ToolCarrierError);
    expect(tableCounts(env.storage.controlDb, "%bot%")).toEqual(
      expect.objectContaining({ sf_bots: 0, sf_bot_versions: 0, sf_bot_functions: 0, sf_bot_writers: 0 }),
    );
  });

  it("denies missing/over-scoped/unknown/write/revoked/expired/replayed calls and only runs allowed reads", async () => {
    const clock = makeClock();
    const env = openEnv();
    addProject(env, "拒绝路径不执行项目的项目");
    const reads = countReads(env.engine);
    const runtime = openRuntime(env, { now: clock.now });
    const grant = runtime.grantRead({
      grantId: "grant-policy",
      tools: [...ALL_TOOLS],
      scopes: [...ALL_SCOPES],
      expiresInMs: 600_000,
    });
    const expiring = runtime.grantRead({
      grantId: "grant-short",
      tools: [CARRIER_TOOL_PROJECT_SUMMARY],
      expiresInMs: 1_000,
    });
    expect(expiring.scopes).toEqual([CARRIER_SCOPE_PROJECT_READ]);

    const missing = await runtime.invokeForCompanion({
      ...makeRequest(grant, "req-missing"),
      grantId: "no-such-grant",
    });
    expect(missing).toMatchObject({ status: "denied", code: "GRANT_NOT_FOUND" });
    expect(missing.evidence).toBeUndefined();

    const extraScope = await runtime.invokeForCompanion(makeRequest(grant, "req-extra", {
      scope: [CARRIER_SCOPE_PROJECT_READ, CARRIER_SCOPE_SYSTEM_READ],
    }));
    expect(extraScope).toMatchObject({ status: "denied", code: "SCOPE_NOT_ALLOWED" });
    const notGrantedScope = await runtime.invokeForCompanion(makeRequest(grant, "req-scope", {
      scope: [CARRIER_SCOPE_PROJECT_READ, "memory:read"],
    }));
    expect(notGrantedScope).toMatchObject({ status: "denied", code: "SCOPE_NOT_GRANTED" });
    const writeTool = await runtime.invokeForCompanion(makeRequest(grant, "req-write", {
      tool: "project.write",
      scope: [CARRIER_SCOPE_PROJECT_READ],
    }));
    expect(writeTool).toMatchObject({ status: "denied", code: "UNKNOWN_TOOL" });
    const unknownTool = await runtime.invokeForCompanion(makeRequest(grant, "req-unknown", { tool: "unknown.tool" }));
    expect(unknownTool).toMatchObject({ status: "denied", code: "UNKNOWN_TOOL" });
    expect(reads).toEqual({ listProjects: 0, getHealth: 0 });

    const consumed = makeRequest(grant, "req-request-replay");
    const first = await runtime.invokeForCompanion(consumed);
    expect(first.status).toBe("success");
    const requestReplay = await runtime.invokeForCompanion(consumed);
    expect(requestReplay).toMatchObject({ status: "denied", code: "REQUEST_REPLAY" });
    expect(requestReplay.evidence).toBeUndefined();

    const issued: ToolCall = runtime.issueToken(makeRequest(grant, "req-token-replay"));
    expect(typeof issued.oneTimeToken).toBe("string");
    const tokenFirst = await runtime.invokeIssuedCall(issued);
    expect(tokenFirst.status).toBe("success");
    const tokenReplay = await runtime.invokeIssuedCall(issued);
    expect(tokenReplay).toMatchObject({ status: "denied", code: "TOKEN_REPLAY" });
    expect(tokenReplay.evidence).toBeUndefined();

    expect(runtime.revoke(grant.grantId)).toBe(true);
    const revoked = await runtime.invokeForCompanion(makeRequest(grant, "req-revoked"));
    expect(revoked).toMatchObject({ status: "denied", code: "GRANT_REVOKED" });
    expect(env.storage.toolCarrier.readGrant(grant.grantId)?.revokedAt).not.toBeNull();

    const beforeExpiry = await runtime.invokeForCompanion(makeRequest(expiring, "req-short-ok"));
    expect(beforeExpiry.status).toBe("success");
    clock.advance(1_000);
    const expired = await runtime.invokeForCompanion(makeRequest(expiring, "req-expired"));
    expect(expired).toMatchObject({ status: "denied", code: "GRANT_EXPIRED" });
    expect(expired.evidence).toBeUndefined();

    expect(reads).toEqual({ listProjects: 3, getHealth: 0 });
    const audits = runtime.listAudit({ limit: 1000 });
    expect(audits.map((event) => event.code)).toEqual([
      "GRANT_NOT_FOUND",
      "SCOPE_NOT_ALLOWED",
      "SCOPE_NOT_GRANTED",
      "UNKNOWN_TOOL",
      "UNKNOWN_TOOL",
      "OK",
      "REQUEST_REPLAY",
      "OK",
      "TOKEN_REPLAY",
      "GRANT_REVOKED",
      "OK",
      "GRANT_EXPIRED",
    ]);
    expect(audits.map((event) => event.seq)).toEqual(
      Array.from({ length: audits.length }, (_, index) => index + 1),
    );
    expect(audits.every((event) => event.actor.brokerBotId === CARRIER_BOT)).toBe(true);
    expect(new Set(audits.map((event) => event.auditId)).size).toBe(audits.length);
  });

  it("restores active grants, keeps revocation/expiry, rejects old tokens and spent requests, and continues audit after reopen", async () => {
    const clock = makeClock();
    const first = openEnv();
    const projectId = addProject(first, "重启后仍可读的真实项目", "restart-secret-root");
    const { tokenFactory, tokens } = makeCapturingTokens();
    const firstReads = countReads(first.engine);
    const runtime1 = openRuntime(first, { now: clock.now, tokenFactory });
    const active = runtime1.grantRead({
      grantId: "grant-active",
      tools: [CARRIER_TOOL_PROJECT_SUMMARY],
      scopes: [CARRIER_SCOPE_PROJECT_READ],
      expiresInMs: 3_600_000,
    });
    const revoked = runtime1.grantRead({
      grantId: "grant-revoked",
      tools: [CARRIER_TOOL_SYSTEM_HEALTH],
      expiresInMs: 3_600_000,
    });
    const expiring = runtime1.grantRead({
      grantId: "grant-expiring",
      tools: [CARRIER_TOOL_SYSTEM_HEALTH],
      expiresInMs: 1_000,
    });
    expect(runtime1.revoke("grant-revoked")).toBe(true);

    const consumedCall = runtime1.issueToken(makeRequest(active, "req-consumed"));
    const firstResult = await runtime1.invokeIssuedCall(consumedCall);
    expect(firstResult.status).toBe("success");
    const oldUnusedCall = runtime1.issueToken(makeRequest(active, "req-unused"));
    expect(tokens).toHaveLength(2);
    expect(firstReads).toEqual({ listProjects: 1, getHealth: 0 });
    const auditBefore = runtime1.listAudit({ limit: 1000 });
    expect(auditBefore).toHaveLength(1);
    expect(auditBefore[0]).toMatchObject({
      seq: 1,
      auditId: "audit-000001",
      code: "OK",
      decision: "success",
      grantId: "grant-active",
      grantVersion: 1,
    });
    expect(auditBefore[0]!.auditId).toBe(firstResult.permissionAuditId);
    expect(first.storage.toolCarrier.listSpent()).toHaveLength(1);

    runtime1.close();
    expect(() => runtime1.listAudit()).toThrowError(ToolCarrierError);
    first.storage.close();

    const second = openEnv(first.dir);
    const secondReads = countReads(second.engine);
    const runtime2 = openRuntime(second, { now: clock.now, tokenFactory });
    expect(runtime2.listAudit().map((event) => event.auditId)).toEqual(["audit-000001"]);
    expect(second.storage.toolCarrier.readGrant("grant-revoked")?.revokedAt).not.toBeNull();

    const afterActive = await runtime2.invokeForCompanion(makeRequest(active, "req-after-restart"));
    expect(afterActive.status).toBe("success");
    expect(afterActive.evidence?.sourceRef).toBe(projectId);
    expect(secondReads).toEqual({ listProjects: 1, getHealth: 0 });

    const oldConsumed = await runtime2.invokeIssuedCall(consumedCall);
    expect(oldConsumed).toMatchObject({ status: "denied", code: "TOKEN_REPLAY" });
    const oldUnused = await runtime2.invokeIssuedCall(oldUnusedCall);
    expect(oldUnused).toMatchObject({ status: "denied", code: "TOKEN_UNKNOWN" });
    expect([oldConsumed.evidence, oldUnused.evidence]).toEqual([undefined, undefined]);

    const freshForOldRequest = runtime2.issueToken(makeRequest(active, "req-consumed"));
    expect(freshForOldRequest.oneTimeToken).not.toBe(consumedCall.oneTimeToken);
    const requestReplay = await runtime2.invokeIssuedCall(freshForOldRequest);
    expect(requestReplay).toMatchObject({ status: "denied", code: "REQUEST_REPLAY" });

    const revokedAfterRestart = await runtime2.invokeForCompanion(healthRequest(revoked, "req-revoked-after"));
    expect(revokedAfterRestart).toMatchObject({ status: "denied", code: "GRANT_REVOKED" });
    expect(secondReads).toEqual({ listProjects: 1, getHealth: 0 });

    clock.advance(1_000);
    const expiredAfterRestart = await runtime2.invokeForCompanion(healthRequest(expiring, "req-expired-after"));
    expect(expiredAfterRestart).toMatchObject({ status: "denied", code: "GRANT_EXPIRED" });
    const stillActive = await runtime2.invokeForCompanion(makeRequest(active, "req-active-later"));
    expect(stillActive.status).toBe("success");
    expect(secondReads).toEqual({ listProjects: 2, getHealth: 0 });

    const audits = runtime2.listAudit({ limit: 1000 });
    expect(audits.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(audits.map((event) => event.auditId)).toEqual([
      "audit-000001", "audit-000002", "audit-000003", "audit-000004",
      "audit-000005", "audit-000006", "audit-000007", "audit-000008",
    ]);
    expect(audits.map((event) => event.code)).toEqual([
      "OK",
      "OK",
      "TOKEN_REPLAY",
      "TOKEN_UNKNOWN",
      "REQUEST_REPLAY",
      "GRANT_REVOKED",
      "GRANT_EXPIRED",
      "OK",
    ]);
    expect(audits[0]).toEqual(auditBefore[0]);
    expect(audits[1]!.auditId).toBe(afterActive.permissionAuditId);
    expect(audits[7]!.auditId).toBe(stillActive.permissionAuditId);
    expect(new Set(audits.map((event) => event.auditId)).size).toBe(audits.length);
    expect(audits.filter((event) => event.actor.brokerBotId === CARRIER_BOT)).toHaveLength(audits.length);
    const storedAudit = second.storage.toolCarrier.listAudit({ limit: 1000 });
    expect(storedAudit.map((row) => [row.seq, row.auditId, row.code, row.decision])).toEqual(
      audits.map((event) => [event.seq, event.auditId, event.code, event.decision]),
    );
    expect(second.storage.toolCarrier.listSpent()).toHaveLength(3);

    const ledgerDump = JSON.stringify({
      grants: second.storage.toolCarrier.listGrants(),
      audit: storedAudit,
      spent: second.storage.toolCarrier.listSpent(),
    });
    for (const token of tokens) expect(ledgerDump).not.toContain(token);
    expect(ledgerDump).not.toContain("restart-secret-root");
  });
});
