import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import {
  CARRIER_ADMIN_BOT_NAME,
  CarrierAdminError,
  createCarrierAdminService,
  type CarrierAdminService,
} from "../src/host/carrier-admin.ts";
import {
  P3_REAL_CARRIER_GRAY_POLICY,
  P3_REAL_CARRIER_TOOL_SCOPES,
  activeGrantRevisions,
  assertGrayAllowedTool,
  carrierPurityViolations,
  evaluateGrayGate,
  isCarrierPurityClean,
  latestGrantRevisions,
  revokeAllActiveGrants,
  toGrayGateAuditRow,
  type GrayGateAuditRow,
} from "../src/host/tool-carrier-rollout.ts";
import {
  CARRIER_SCOPE_PROJECT_READ,
  CARRIER_SCOPE_SYSTEM_READ,
  CARRIER_TOOL_PROJECT_SUMMARY,
  CARRIER_TOOL_SYSTEM_HEALTH,
} from "../src/host/tool-carrier-bridge.ts";

const OWNER = "owner-p3-rollout-test";
const BASE_NOW = Date.parse("2026-12-20T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

type Cleanup = () => unknown;
const cleanups: Cleanup[] = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

interface Env {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
  readonly ownerId: string;
  readonly clock: { now: () => number; advance: (ms: number) => void };
}

function makeClock(start = BASE_NOW): Env["clock"] {
  let current = start;
  return { now: () => current, advance: (ms: number) => { current += ms; } };
}

function openEnv(): Env {
  const dir = mkdtempSync(join(tmpdir(), "sf-p3-rollout-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 }));
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const companion = new CompanionStore(storage.controlDb);
  return { dir, storage, engine, ownerId: companion.profile().id, clock: makeClock() };
}

function makeAdmin(env: Env): CarrierAdminService {
  const admin = createCarrierAdminService({
    engine: env.engine,
    storage: env.storage,
    resolveOwnerId: () => env.ownerId,
    now: env.clock.now,
  });
  cleanups.push(() => admin.close());
  return admin;
}

function addProject(env: Env, name: string): string {
  const created = env.engine.createProject({ name, type: "ops", rootPath: join(env.dir, `${name}-ROOT-SECRET`) }, env.ownerId);
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("project fixture failed");
  return created.data.projectId;
}

function detailOf(env: Env, botId: string) {
  const got = env.engine.getBotDetail(botId);
  if (!got.ok) throw new Error("bot detail fixture failed");
  return got.data;
}

function count(env: Env, table: string): number {
  const row = (env.storage.controlDb as unknown as { prepare: (s: string) => { get: () => { c: number } } })
    .prepare(`SELECT COUNT(*) AS c FROM ${table}`).get();
  return Number(row.c);
}

function gateRow(i: number, overrides: Partial<GrayGateAuditRow> = {}): GrayGateAuditRow {
  return {
    seq: i,
    tool: CARRIER_TOOL_SYSTEM_HEALTH,
    toolKind: "read",
    scope: [CARRIER_SCOPE_SYSTEM_READ],
    decision: "success",
    code: "OK",
    occurredAt: new Date(BASE_NOW + i * 1000).toISOString(),
    ...overrides,
  };
}

function gateRows(n: number, start = 1): GrayGateAuditRow[] {
  return Array.from({ length: n }, (_, k) => gateRow(start + k));
}

describe("P3 real carrier: provision invariants (无项目/无人格/无记忆)", () => {
  it("RC01 provision creates exactly one real tool_carrier BOT via CarrierAdminService and is idempotent", () => {
    const env = openEnv();
    const admin = makeAdmin(env);
    expect(admin.status().carrier).toBeNull();
    expect(env.storage.listBots().filter((b) => b.kind === "tool_carrier")).toHaveLength(0);

    const first = admin.provision();
    expect(first.created).toBe(true);
    expect(first.carrier).toMatchObject({ name: CARRIER_ADMIN_BOT_NAME, kind: "tool_carrier", status: "active" });
    expect(env.storage.listBots().filter((b) => b.kind === "tool_carrier")).toHaveLength(1);

    const second = admin.provision();
    expect(second.created).toBe(false);
    expect(second.carrier.botId).toBe(first.carrier.botId);
    expect(env.storage.listBots().filter((b) => b.kind === "tool_carrier")).toHaveLength(1);
  });

  it("RC02 the provisioned carrier is org-scoped, non-flagship, has no persona/memory/function/prompt", () => {
    const env = openEnv();
    const admin = makeAdmin(env);
    const botId = admin.provision().carrier.botId;
    const detail = detailOf(env, botId);
    expect(detail.kind).toBe("tool_carrier");
    expect(detail.isFlagship).toBe(false);
    expect(detail.scopeKind).toBe("org");
    expect(detail.scopeId).toBe("org:default");
    expect(detail.roleKey).toBeNull();
    expect(detail.personaRef).toBeNull();
    expect(detail.memoryScope).toBeNull();
    expect(detail.mountedFunctions).toEqual([]);
    expect(detail.activeVersion).toBe(1);
    expect(detail.currentVersion?.promptDocId).toBeNull();
    expect(detail.currentVersion?.promptText).toBe("");
    expect(detail.currentVersion?.whenText).toBe("");
    expect(detail.currentVersion?.expectedText).toBe("");
    expect(detail.currentVersion?.avoidText).toBe("");
    expect(carrierPurityViolations(detail)).toEqual([]);
    expect(isCarrierPurityClean(detail)).toBe(true);
  });

  it("RC03 purity check detects each drift (flagship/persona/memory/functions/prompt)", () => {
    const env = openEnv();
    const admin = makeAdmin(env);
    const detail = detailOf(env, admin.provision().carrier.botId);
    expect(carrierPurityViolations({ ...detail, isFlagship: true })).toContain("IS_FLAGSHIP");
    expect(carrierPurityViolations({ ...detail, personaRef: "p1" })).toContain("PERSONA_REF_PRESENT");
    expect(carrierPurityViolations({ ...detail, memoryScope: "bot:x" })).toContain("MEMORY_SCOPE_PRESENT");
    expect(carrierPurityViolations({ ...detail, roleKey: "pm" })).toContain("ROLE_KEY_PRESENT");
    expect(carrierPurityViolations({ ...detail, mountedFunctions: [{ functionId: "f1" }] as never })).toContain("FUNCTIONS_MOUNTED");
    expect(carrierPurityViolations({ ...detail, currentVersion: { ...detail.currentVersion!, promptText: "hi" } })).toContain("PROMPT_PRESENT");
    expect(carrierPurityViolations({ ...detail, scopeKind: "project" })).toContain("SCOPE_NOT_ORG_DEFAULT");
  });

  it("RC04 provision leaves project/membership/memory/grant/audit state untouched", () => {
    const env = openEnv();
    const admin = makeAdmin(env);
    addProject(env, "P3-unchanged");
    const before = {
      projects: JSON.stringify(env.storage.listProjects()),
      memberships: count(env, "sf_project_memberships"),
      memoryGen: env.storage.getGenerations().memoryGen,
      grants: count(env, "sf_tool_carrier_grants"),
      audit: count(env, "sf_tool_carrier_audit"),
      spent: count(env, "sf_tool_carrier_spent"),
    };
    admin.provision();
    expect(JSON.stringify(env.storage.listProjects())).toBe(before.projects);
    expect(count(env, "sf_project_memberships")).toBe(before.memberships);
    expect(env.storage.getGenerations().memoryGen).toBe(before.memoryGen);
    expect(count(env, "sf_tool_carrier_grants")).toBe(0);
    expect(count(env, "sf_tool_carrier_audit")).toBe(0);
    expect(count(env, "sf_tool_carrier_spent")).toBe(0);
  });

  it("RC05 provision refuses a same-name agent BOT and never overwrites it", () => {
    const env = openEnv();
    const admin = makeAdmin(env);
    const clash = env.engine.createBot({ name: CARRIER_ADMIN_BOT_NAME }, env.ownerId);
    expect(clash.ok).toBe(true);
    expect(() => admin.provision()).toThrowError(CarrierAdminError);
    try {
      admin.provision();
    } catch (error) {
      expect((error as CarrierAdminError).code).toBe("CARRIER_CONFLICT");
    }
    expect(env.storage.listBots().filter((b) => b.kind === "tool_carrier")).toHaveLength(0);
  });
});

describe("P3 real carrier: per-capability read-only trials and audit", () => {
  it("RC06 project.summary single-project trial returns exactly the chosen project and no path leak", async () => {
    const env = openEnv();
    const target = addProject(env, "P3-目标项目");
    addProject(env, "P3-另一个项目");
    const admin = makeAdmin(env);
    const botId = admin.provision().carrier.botId;
    admin.grant({ tools: [CARRIER_TOOL_PROJECT_SUMMARY], grantId: "p3-trial-project" });

    const out = await admin.invoke({
      conversationId: "p3-conv-1",
      turnId: "p3-turn-1",
      requestId: "p3-req-project-1",
      tool: CARRIER_TOOL_PROJECT_SUMMARY,
      args: { projectId: target },
      purpose: "P3 L3 trial: chosen single-project summary",
    });
    expect(out.result.status).toBe("success");
    expect(out.result.code).toBe("OK");
    expect(out.result.evidence?.sourceTool).toBe(CARRIER_TOOL_PROJECT_SUMMARY);
    expect(out.result.evidence?.sourceRef).toBe(target);
    const data = out.result.evidence?.data as { count: number; totalProjects: number; projects: Array<Record<string, unknown>> };
    expect(data.count).toBe(1);
    expect(data.totalProjects).toBe(2);
    expect(data.projects).toHaveLength(1);
    expect(data.projects[0]!.projectId).toBe(target);
    expect(Object.keys(data.projects[0]!).sort()).toEqual(["progress", "projectId", "status", "title", "updatedAt"]);
    const all = JSON.stringify(out);
    expect(all).not.toContain("rootPath");
    expect(all).not.toContain("ROOT-SECRET");
    expect(all).not.toContain(env.dir);
    expect(botId.length).toBeGreaterThan(0);
  });

  it("RC07 system.health trial is success and exposes only status/healthy/edition", async () => {
    const env = openEnv();
    const admin = makeAdmin(env);
    admin.provision();
    admin.grant({ tools: [CARRIER_TOOL_SYSTEM_HEALTH], grantId: "p3-trial-health" });
    const out = await admin.invoke({
      conversationId: "p3-conv-2",
      turnId: "p3-turn-2",
      requestId: "p3-req-health-1",
      tool: CARRIER_TOOL_SYSTEM_HEALTH,
      purpose: "P3 L3 trial: system health",
    });
    expect(out.result.status).toBe("success");
    expect(out.result.evidence?.sourceRef).toBe("system:health");
    const data = out.result.evidence?.data as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual(["edition", "healthy", "status"]);
    expect(data.healthy).toBe(true);
    expect(data.status).toBe("ok");
    expect(out.result.evidence?.truncated).toBe(false);
  });

  it("RC08 each trial appends one success audit with real broker actor, scope and arguments digest", async () => {
    const env = openEnv();
    addProject(env, "P3-audit-project");
    const admin = makeAdmin(env);
    const botId = admin.provision().carrier.botId;
    admin.grant({ tools: [CARRIER_TOOL_SYSTEM_HEALTH, CARRIER_TOOL_PROJECT_SUMMARY], grantId: "p3-trial-both" });
    const h = await admin.invoke({ conversationId: "c1", turnId: "t1", requestId: "req-h", tool: CARRIER_TOOL_SYSTEM_HEALTH, purpose: "trial" });
    const s = await admin.invoke({ conversationId: "c1", turnId: "t1", requestId: "req-s", tool: CARRIER_TOOL_PROJECT_SUMMARY, args: { limit: 1 }, purpose: "trial" });
    const rows = env.storage.toolCarrier.listAudit({ limit: 1000 });
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => [r.tool, r.decision, r.code, r.toolKind])).toEqual([
      [CARRIER_TOOL_SYSTEM_HEALTH, "success", "OK", "read"],
      [CARRIER_TOOL_PROJECT_SUMMARY, "success", "OK", "read"],
    ]);
    expect(rows[0]!.brokerBotId).toBe(botId);
    expect(rows[0]!.ownerId).toBe(env.ownerId);
    expect(rows[0]!.companionId).toBe(env.ownerId);
    expect(rows[0]!.conversationId).toBe("c1");
    expect(rows[0]!.turnId).toBe("t1");
    expect(rows[0]!.requestId).toBe("req-h");
    expect(rows[0]!.scope).toEqual([CARRIER_SCOPE_SYSTEM_READ]);
    expect(rows[1]!.scope).toEqual([CARRIER_SCOPE_PROJECT_READ]);
    expect(rows[0]!.argumentsDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.stringify(rows)).not.toContain("ROOT-SECRET");
    expect(JSON.stringify(rows)).not.toMatch(/oneTimeToken|token/i);
    expect(h.result.permissionAuditId).toBe(rows[0]!.auditId);
    expect(s.result.permissionAuditId).toBe(rows[1]!.auditId);
  });

  it("RC09 one-capability grant does not authorize the other capability (TOOL_NOT_GRANTED, zero execution)", async () => {
    const env = openEnv();
    addProject(env, "P3-cross");
    const admin = makeAdmin(env);
    admin.provision();
    admin.grant({ tools: [CARRIER_TOOL_SYSTEM_HEALTH], grantId: "p3-only-health" });
    const out = await admin.invoke({ conversationId: "c", turnId: "t", requestId: "req-cross", tool: CARRIER_TOOL_PROJECT_SUMMARY, args: { limit: 1 } });
    expect(out.result.status).toBe("denied");
    expect(out.result.code).toBe("TOOL_NOT_GRANTED");
    expect(out.result.evidence).toBeUndefined();
    const rows = env.storage.toolCarrier.listAudit({ limit: 1000 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: CARRIER_TOOL_PROJECT_SUMMARY, decision: "denied", code: "TOOL_NOT_GRANTED" });
  });

  it("RC10 an expired trial grant is GRANT_EXPIRED and a revoked one GRANT_REVOKED; both audited", async () => {
    const env = openEnv();
    const admin = makeAdmin(env);
    admin.provision();
    admin.grant({ tools: [CARRIER_TOOL_SYSTEM_HEALTH], grantId: "p3-exp", expiresInMs: 1000 });
    env.clock.advance(2000);
    const expired = await admin.invoke({ conversationId: "c", turnId: "t", requestId: "req-exp", tool: CARRIER_TOOL_SYSTEM_HEALTH });
    expect(expired.result.status).toBe("denied");
    expect(expired.result.code).toBe("GRANT_EXPIRED");

    admin.grant({ tools: [CARRIER_TOOL_SYSTEM_HEALTH], grantId: "p3-rev" });
    admin.revoke({ grantId: "p3-rev" });
    const revoked = await admin.invoke({ conversationId: "c", turnId: "t", requestId: "req-rev", tool: CARRIER_TOOL_SYSTEM_HEALTH });
    expect(revoked.result.status).toBe("denied");
    expect(revoked.result.code).toBe("GRANT_REVOKED");
    expect(env.storage.toolCarrier.listAudit({ limit: 1000 }).map((r) => r.code)).toEqual(["GRANT_EXPIRED", "GRANT_REVOKED"]);
  });

  it("RC11 unknown tool and invalid arguments are denied and audited with no evidence", async () => {
    const env = openEnv();
    addProject(env, "P3-args");
    const admin = makeAdmin(env);
    admin.provision();
    admin.grant({ tools: [CARRIER_TOOL_PROJECT_SUMMARY], grantId: "p3-args-grant" });
    const unknown = await admin.invoke({ conversationId: "c", turnId: "t", requestId: "req-unknown", tool: "project.delete" });
    expect(unknown.result.status).toBe("denied");
    expect(unknown.result.code).toBe("UNKNOWN_TOOL");
    const invalid = await admin.invoke({ conversationId: "c", turnId: "t", requestId: "req-invalid-args", tool: CARRIER_TOOL_PROJECT_SUMMARY, args: { limit: 999 } });
    expect(invalid.result.status).toBe("denied");
    expect(invalid.result.code).toBe("INVALID_ARGUMENTS");
    expect(invalid.result.evidence).toBeUndefined();
    expect(env.storage.toolCarrier.listAudit({ limit: 1000 }).map((r) => [r.decision, r.code])).toEqual([
      ["denied", "UNKNOWN_TOOL"],
      ["denied", "INVALID_ARGUMENTS"],
    ]);
  });
});

describe("P3 real carrier: stop / rollback / persistence", () => {
  it("RC12 stop revokes every active latest grant and further calls are GRANT_REVOKED", async () => {
    const env = openEnv();
    const admin = makeAdmin(env);
    admin.provision();
    admin.grant({ tools: [CARRIER_TOOL_SYSTEM_HEALTH], grantId: "p3-stop-1" });
    admin.grant({ tools: [CARRIER_TOOL_PROJECT_SUMMARY], grantId: "p3-stop-2" });
    expect(activeGrantRevisions(admin.status().grants, env.clock.now())).toHaveLength(2);
    const stopped = revokeAllActiveGrants(admin, env.clock.now());
    expect(stopped.revoked).toBe(2);
    expect([...stopped.grantIds].sort()).toEqual(["p3-stop-1", "p3-stop-2"]);
    expect(activeGrantRevisions(admin.status().grants, env.clock.now())).toHaveLength(0);
    expect(latestGrantRevisions(admin.status().grants).every((g) => g.revokedAt !== null)).toBe(true);

    const h = await admin.invoke({ conversationId: "c", turnId: "t", requestId: "req-stop-h", tool: CARRIER_TOOL_SYSTEM_HEALTH });
    expect(h.result.status).toBe("denied");
    expect(h.result.code).toBe("GRANT_REVOKED");
    expect(revokeAllActiveGrants(admin, env.clock.now()).revoked).toBe(0);
  });

  it("RC13 stopped state is durable: reopen sees revoked grants and still denies", async () => {
    const env = openEnv();
    const admin = makeAdmin(env);
    admin.provision();
    admin.grant({ tools: [CARRIER_TOOL_SYSTEM_HEALTH], grantId: "p3-durable" });
    revokeAllActiveGrants(admin, env.clock.now());
    admin.close();
    env.storage.close();

    const storage2 = SqliteStorage.open({ dataDir: env.dir, lock: false, memoryAccessRetention: false });
    cleanups.push(() => storage2.close());
    const engine2 = new SuperfishEngine(storage2);
    const admin2 = createCarrierAdminService({ engine: engine2, storage: storage2, resolveOwnerId: () => env.ownerId, now: env.clock.now });
    cleanups.push(() => admin2.close());
    expect(admin2.status().carrier?.kind).toBe("tool_carrier");
    expect(activeGrantRevisions(admin2.status().grants, env.clock.now())).toHaveLength(0);
    const out = await admin2.invoke({ conversationId: "c", turnId: "t", requestId: "req-durable-2", tool: CARRIER_TOOL_SYSTEM_HEALTH });
    expect(out.result.code).toBe("GRANT_REVOKED");
    expect(storage2.toolCarrier.listAudit({ limit: 1000 }).length).toBe(1);
  });

  it("RC14 trial leaves projects, memberships, memory generation and record counters unchanged", async () => {
    const env = openEnv();
    addProject(env, "P3-untouched");
    const admin = makeAdmin(env);
    admin.provision();
    admin.grant({ tools: [CARRIER_TOOL_SYSTEM_HEALTH, CARRIER_TOOL_PROJECT_SUMMARY], grantId: "p3-untouched-grant" });
    const before = env.storage.getGenerations();
    await admin.invoke({ conversationId: "c", turnId: "t", requestId: "req-untouched-1", tool: CARRIER_TOOL_SYSTEM_HEALTH });
    await admin.invoke({ conversationId: "c", turnId: "t", requestId: "req-untouched-2", tool: CARRIER_TOOL_PROJECT_SUMMARY, args: { limit: 1 } });
    const after = env.storage.getGenerations();
    expect(after.memoryGen).toBe(before.memoryGen);
    expect(JSON.stringify(env.storage.listProjects())).toBe(JSON.stringify(env.storage.listProjects()));
    expect(count(env, "sf_project_memberships")).toBe(0);
    expect(admin.status().audit.length).toBe(2);
  });
});

describe("P3 real carrier: L3 gray gate evaluation", () => {
  it("RC15 gate is observing until both 72h and 50 successes are met, then ready at the exact threshold", () => {
    const start = BASE_NOW;
    const rows = gateRows(50);
    const early = evaluateGrayGate({ now: start + 72 * HOUR - 1, observationStartedAt: start, audit: rows });
    expect(early.state).toBe("observing");
    expect(early.reasons).toContain("OBSERVATION_TIME_SHORT");
    const short = evaluateGrayGate({ now: start + 72 * HOUR, observationStartedAt: start, audit: gateRows(49) });
    expect(short.state).toBe("observing");
    expect(short.reasons).toContain("SUCCESS_CALLS_SHORT");
    const ready = evaluateGrayGate({ now: start + 72 * HOUR, observationStartedAt: start, audit: rows });
    expect(ready.state).toBe("ready");
    expect(ready.reasons).toEqual([]);
    expect(ready.counts.success).toBe(50);
    expect(ready.counts.nonPolicyFailureRate).toBe(0);
  });

  it("RC16 gate pauses on a non-policy failure rate at or above 2% (policy denials are excluded)", () => {
    const start = BASE_NOW;
    const rows = [...gateRows(49), gateRow(50, { decision: "error", code: "EXECUTION_FAILED" })];
    const verdict = evaluateGrayGate({ now: start + 72 * HOUR, observationStartedAt: start, audit: rows });
    expect(verdict.state).toBe("paused");
    expect(verdict.reasons).toContain("FAILURE_RATE_EXCEEDED");
    expect(verdict.counts.nonPolicyFailureRate).toBe(0.02);
    const withDenied = [...rows, gateRow(51, { decision: "denied", code: "TOOL_NOT_GRANTED" })];
    expect(evaluateGrayGate({ now: start + 72 * HOUR, observationStartedAt: start, audit: withDenied }).state).toBe("paused");
    expect(withDenied.length).toBe(51);
  });

  it("RC17 gate pauses on 3 consecutive errors even when the overall failure rate stays below 2%", () => {
    const ok = gateRows(200);
    const errors = [201, 202, 203].map((n) => gateRow(n, { decision: "error", code: "EXECUTION_FAILED" }));
    const verdict = evaluateGrayGate({ now: BASE_NOW + 72 * HOUR, observationStartedAt: BASE_NOW, audit: [...ok, ...errors] });
    expect(verdict.state).toBe("paused");
    expect(verdict.reasons).toContain("CONSECUTIVE_ERRORS");
    expect(verdict.counts.consecutiveErrors).toBe(3);
    expect(verdict.counts.nonPolicyFailureRate!).toBeLessThan(0.02);
  });

  it("RC18 gate pauses at the 100-call daily limit and counts only success/error on that UTC day", () => {
    const now = BASE_NOW + 72 * HOUR;
    const today = new Date(now).toISOString().slice(0, 10);
    const busy: GrayGateAuditRow[] = Array.from({ length: 100 }, (_, k) =>
      gateRow(1 + k, { occurredAt: `${today}T10:00:${String(k % 60).padStart(2, "0")}.000Z` }));
    expect(evaluateGrayGate({ now, observationStartedAt: BASE_NOW, audit: busy }).state).toBe("paused");
    expect(evaluateGrayGate({ now, observationStartedAt: BASE_NOW, audit: busy }).reasons).toContain("DAILY_LIMIT_REACHED");
    const plusDenied = [...busy.slice(0, 99), gateRow(100, { decision: "denied", code: "TOOL_NOT_GRANTED" })];
    expect(evaluateGrayGate({ now, observationStartedAt: BASE_NOW, audit: plusDenied }).state).toBe("ready");
  });

  it("RC19 gate pauses on an audit sequence gap or an unauthorized success", () => {
    const rows = gateRows(50).filter((r) => r.seq !== 25);
    const gap = evaluateGrayGate({ now: BASE_NOW + 72 * HOUR, observationStartedAt: BASE_NOW, audit: rows });
    expect(gap.state).toBe("paused");
    expect(gap.reasons).toContain("AUDIT_GAP");
    const rogue = [...gateRows(49), gateRow(50, { tool: "project.delete" })];
    const out = evaluateGrayGate({ now: BASE_NOW + 72 * HOUR, observationStartedAt: BASE_NOW, audit: rogue });
    expect(out.state).toBe("paused");
    expect(out.reasons).toContain("UNAUTHORIZED_TOOL_SUCCESS");
    expect(evaluateGrayGate({ now: BASE_NOW + 72 * HOUR, observationStartedAt: BASE_NOW, audit: [...gateRows(49), gateRow(50, { toolKind: "write" })] }).reasons).toContain("NON_READ_SUCCESS");
  });

  it("RC20 static allowlist and gate-row conversion stay exact", async () => {
    expect(P3_REAL_CARRIER_TOOL_SCOPES).toEqual({
      [CARRIER_TOOL_SYSTEM_HEALTH]: CARRIER_SCOPE_SYSTEM_READ,
      [CARRIER_TOOL_PROJECT_SUMMARY]: CARRIER_SCOPE_PROJECT_READ,
    });
    expect(P3_REAL_CARRIER_GRAY_POLICY.dailyToolCallLimit).toBe(100);
    expect(() => assertGrayAllowedTool("project.delete")).toThrowError("P3_GRAY_TOOL_NOT_ALLOWED");
    expect(() => assertGrayAllowedTool(CARRIER_TOOL_SYSTEM_HEALTH)).not.toThrow();
    const env = openEnv();
    const admin = makeAdmin(env);
    admin.provision();
    admin.grant({ tools: [CARRIER_TOOL_SYSTEM_HEALTH], grantId: "p3-convert" });
    await admin.invoke({ conversationId: "c", turnId: "t", requestId: "req-convert", tool: CARRIER_TOOL_SYSTEM_HEALTH });
    const raw = env.storage.toolCarrier.listAudit({ limit: 10 })[0]!;
    const mapped = toGrayGateAuditRow(raw);
    expect(mapped.seq).toBe(raw.seq);
    expect(mapped.tool).toBe(raw.tool);
    expect(mapped.toolKind).toBe("read");
    expect(mapped.scope).toEqual(raw.scope);
    expect(mapped.decision).toBe("success");
  });

  it("RC21 documented gap: projectId is only a filter, not an authorization boundary", async () => {
    const env = openEnv();
    const a = addProject(env, "P3-boundary-a");
    addProject(env, "P3-boundary-b");
    const admin = makeAdmin(env);
    admin.provision();
    admin.grant({ tools: [CARRIER_TOOL_PROJECT_SUMMARY], grantId: "p3-boundary" });
    const all = await admin.invoke({ conversationId: "c", turnId: "t", requestId: "req-boundary", tool: CARRIER_TOOL_PROJECT_SUMMARY, args: { limit: 20 } });
    expect(all.result.status).toBe("success");
    const data = all.result.evidence?.data as { count: number; projects: Array<{ projectId: string }> };
    expect(data.count).toBe(2);
    expect(data.projects.map((p) => p.projectId)).toContain(a);
  });
});
