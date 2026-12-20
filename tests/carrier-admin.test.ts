import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DesktopPresenceExporter } from "../src/host/desktop-presence.ts";
import {
  CARRIER_ADMIN_ACTOR_ID,
  CARRIER_ADMIN_BOT_NAME,
  CARRIER_ADMIN_DEFAULT_EXPIRES_IN_MS,
  CARRIER_ADMIN_DELEGATION_REF,
  CARRIER_ADMIN_MAX_EXPIRES_IN_MS,
  CARRIER_ADMIN_RECORDED_BY,
  createCarrierAdminService,
  type CarrierAdminService,
  type CarrierSummary,
} from "../src/host/carrier-admin.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = dirname(HERE);
const CLI = join(PLUGIN_DIR, "scripts", "carrier-admin.mjs");
const BASE_NOW = Date.parse("2026-12-20T10:00:00.000Z");

type Cleanup = () => unknown | Promise<unknown>;
const cleanups: Cleanup[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

interface Env {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
  readonly companion: CompanionStore;
  readonly ownerId: string;
  readonly clock: { now: () => number; advance: (ms: number) => void };
}

function makeClock(start = BASE_NOW): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return { now: () => current, advance: (ms: number) => { current += ms; } };
}

function openEnv(): Env {
  const dir = mkdtempSync(join(tmpdir(), "sf-carrier-admin-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const companion = new CompanionStore(storage.controlDb);
  return { dir, storage, engine, companion, ownerId: companion.profile().id, clock: makeClock() };
}

interface Harness {
  readonly env: Env;
  readonly exporter: DesktopPresenceExporter;
  readonly admin: CarrierAdminService;
  readonly baseUrl: string;
  readonly token: string;
}

async function startHarness(env: Env): Promise<Harness> {
  const admin = createCarrierAdminService({
    engine: env.engine,
    storage: env.storage,
    resolveOwnerId: () => env.companion.profile().id,
    now: env.clock.now,
  });
  cleanups.push(() => admin.close());
  const exporter = new DesktopPresenceExporter({
    stateDirectory: join(env.dir, "desktop-presence"),
    port: 0,
    now: env.clock.now,
    pollIntervalMs: 60_000,
    feed: () => ({ attention: [], commitments: [] }),
    carrierAdmin: admin,
  });
  cleanups.push(() => exporter.stop());
  const address = await exporter.start();
  const pairing = JSON.parse(readFileSync(exporter.pairingFile, "utf8")) as { token: string; baseUrl: string };
  expect(pairing.baseUrl).toBe(address.baseUrl);
  return { env, exporter, admin, baseUrl: address.baseUrl, token: pairing.token };
}

interface HttpResult {
  readonly status: number;
  readonly json: Record<string, any>;
  readonly text: string;
}

async function api(
  target: { baseUrl: string; token?: string },
  method: string,
  path: string,
  options: { body?: unknown; rawBody?: string; auth?: string | null } = {},
): Promise<HttpResult> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.auth !== null) headers.Authorization = `Bearer ${options.auth ?? target.token ?? ""}`;
  let body: string | undefined;
  if (options.rawBody !== undefined) {
    body = options.rawBody;
  } else if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${target.baseUrl}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  const text = await response.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    /* keep empty for non-JSON responses */
  }
  return { status: response.status, json, text };
}

function countRows(env: Env, table: string, where = "1=1", params: unknown[] = []): number {
  const row = env.storage.controlDb.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`).get(...params) as { c: number };
  return Number(row.c);
}

function addProject(env: Env, name: string, rootSuffix = "PRIVATE-ROOT-SECRET"): string {
  const created = env.engine.createProject(
    { name, type: "ops", rootPath: join(env.dir, rootSuffix) },
    env.ownerId,
  );
  expect(created.ok).toBe(true);
  if (!created.ok) throw new Error("project fixture failed");
  return created.data.projectId;
}

async function provision(h: Harness): Promise<{ botId: string; carrier: CarrierSummary }> {
  const response = await api(h, "POST", "/v1/carrier/provision", { body: {} });
  expect(response.status).toBe(200);
  expect(response.json.ok).toBe(true);
  return { botId: response.json.carrier.botId as string, carrier: response.json.carrier as CarrierSummary };
}

async function grant(
  h: Harness,
  body: Record<string, unknown>,
): Promise<Record<string, any>> {
  const response = await api(h, "POST", "/v1/carrier/grant", { body });
  expect(response.status).toBe(200);
  expect(response.json.ok).toBe(true);
  return response.json.grant as Record<string, any>;
}

function invokeBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: "conv-admin-1",
    turnId: "turn-admin-1",
    requestId: "req-admin-1",
    tool: "project.summary",
    args: { limit: 5 },
    purpose: "回答主人的项目进展问题",
    ...overrides,
  };
}

function assertNoCredentialMaterial(text: string, harness: Harness): void {
  expect(text).not.toContain(harness.token);
  expect(text).not.toMatch(/oneTimeToken/i);
  expect(text).not.toMatch(/"token"\s*:/i);
}

describe("carrier admin loopback channel (DesktopPresence pairing auth)", () => {
  it("keeps /v1/carrier/* at 404 without an injected service and enforces the pairing Bearer check", async () => {
    const env = openEnv();
    // 1) No service injected: valid Bearer still sees 404 for every carrier route.
    const plain = new DesktopPresenceExporter({
      stateDirectory: join(env.dir, "presence-plain"),
      port: 0,
      pollIntervalMs: 60_000,
      feed: () => ({ attention: [], commitments: [] }),
    });
    cleanups.push(() => plain.stop());
    const plainAddress = await plain.start();
    const plainPairing = JSON.parse(readFileSync(plain.pairingFile, "utf8")) as { token: string };
    const plainTarget = { baseUrl: plainAddress.baseUrl, token: plainPairing.token };
    for (const [method, path, body] of [
      ["GET", "/v1/carrier/status", undefined],
      ["POST", "/v1/carrier/provision", {}],
      ["POST", "/v1/carrier/grant", { tools: ["project.summary"] }],
      ["POST", "/v1/carrier/revoke", { grantId: "g" }],
      ["POST", "/v1/carrier/invoke", invokeBody()],
    ] as const) {
      const response = await api(plainTarget, method, path, body !== undefined ? { body } : {});
      expect(response.status).toBe(404);
    }

    // 2) Injected: missing / wrong Bearer => 401 before any route work.
    const h = await startHarness(env);
    expect((await api(h, "GET", "/v1/carrier/status", { auth: null })).status).toBe(401);
    expect((await api(h, "GET", "/v1/carrier/status", { auth: "wrong-" + "x".repeat(40) })).status).toBe(401);
    expect((await api(h, "POST", "/v1/carrier/provision", { body: {}, auth: null })).status).toBe(401);

    const status = await api(h, "GET", "/v1/carrier/status");
    expect(status.status).toBe(200);
    expect(status.json).toMatchObject({ ok: true, carrier: null, ownerId: env.ownerId, grants: [], audit: [] });
    assertNoCredentialMaterial(status.text, h);

    // 3) Other methods / paths are still 404, not an expanded surface.
    for (const [method, path] of [
      ["POST", "/v1/carrier/status"],
      ["GET", "/v1/carrier/grant"],
      ["GET", "/v1/carrier/provision"],
      ["PUT", "/v1/carrier/revoke"],
      ["GET", "/v1/carrier/invoke"],
      ["GET", "/v1/carrier/audit"],
      ["POST", "/v1/carrier/issueToken"],
      ["GET", "/v1/carrier/status/extra"],
    ] as const) {
      expect((await api(h, method, path)).status).toBe(404);
    }
    // Status is read-only: no carrier was created just by asking.
    expect(countRows(env, "sf_bots", "kind = 'tool_carrier'")).toBe(0);
    expect(countRows(env, "sf_tool_carrier_grants")).toBe(0);
  });

  it("provision creates exactly one official tool_carrier BOT (no persona/prompt), is idempotent and keeps the flagship", async () => {
    const env = openEnv();
    const flagship = env.engine.createBot(
      { name: "旗舰助手", kind: "agent", scopeKind: "org", scopeId: "org:default" },
      "test-owner",
    );
    expect(flagship.ok).toBe(true);
    if (!flagship.ok) throw new Error("flagship fixture failed");
    expect(env.engine.setFlagshipBot(flagship.data.botId, "test-owner").ok).toBe(true);
    const h = await startHarness(env);
    const botsBefore = countRows(env, "sf_bots");
    const versionsBefore = countRows(env, "sf_bot_versions");
    const docsBefore = countRows(env, "sf_docs");

    const first = await api(h, "POST", "/v1/carrier/provision", { body: {} });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({
      ok: true,
      created: true,
      ownerId: env.ownerId,
      carrier: { name: CARRIER_ADMIN_BOT_NAME, kind: "tool_carrier", status: "active" },
    });
    const botId = first.json.carrier.botId as string;

    const carriers = env.storage.listBots().filter((bot) => bot.kind === "tool_carrier");
    expect(carriers).toHaveLength(1);
    expect(carriers[0]).toMatchObject({
      botId,
      name: "工具载体",
      kind: "tool_carrier",
      scopeKind: "org",
      scopeId: "org:default",
      status: "active",
      personaRef: null,
      memoryScope: null,
      isFlagship: false,
      avoidFrozen: false,
    });
    expect(carriers[0]!.currentVersion).toMatchObject({
      version: 1,
      promptDocId: null,
      promptText: "",
      whenText: "",
      expectedText: "",
      avoidText: "",
    });
    expect(countRows(env, "sf_bots")).toBe(botsBefore + 1);
    expect(countRows(env, "sf_bot_versions")).toBe(versionsBefore + 1);
    expect(countRows(env, "sf_docs")).toBe(docsBefore);
    expect(countRows(env, "sf_docs", "scope_kind = 'bot' AND scope_id = ?", [botId])).toBe(0);
    const versionRow = env.storage.controlDb
      .prepare("SELECT prompt_doc_id, when_text, expected_text, avoid_text FROM sf_bot_versions WHERE bot_id = ?")
      .get(botId) as Record<string, unknown>;
    expect(versionRow).toEqual({ prompt_doc_id: null, when_text: "", expected_text: "", avoid_text: "" });

    // Truthful attribution: non-human plugin actor; the paired Companion owner is recorded.
    const createdRow = env.storage.controlDb.prepare("SELECT created_by, kind, is_flagship FROM sf_bots WHERE bot_id = ?").get(botId) as Record<string, unknown>;
    expect(createdRow.created_by).toBe(CARRIER_ADMIN_ACTOR_ID);
    expect(createdRow.created_by).not.toMatch(/human/i);
    const auditRow = env.storage.controlDb
      .prepare("SELECT actor_kind, actor_id, on_behalf_of, recorded_by, delegation_ref, reason FROM sf_audit WHERE action = 'bot.create' ORDER BY rowid DESC LIMIT 1")
      .get() as Record<string, unknown>;
    expect(auditRow).toMatchObject({
      actor_kind: "plugin",
      actor_id: CARRIER_ADMIN_ACTOR_ID,
      on_behalf_of: `companion:${env.ownerId}`,
      recorded_by: CARRIER_ADMIN_RECORDED_BY,
      delegation_ref: CARRIER_ADMIN_DELEGATION_REF,
    });
    const eventRow = env.storage.controlDb
      .prepare("SELECT actor, payload FROM sf_events WHERE type = 'bot.created' ORDER BY seq DESC LIMIT 1")
      .get() as { actor: string; payload: string };
    expect(JSON.parse(eventRow.actor)).toEqual({ kind: "plugin", id: CARRIER_ADMIN_ACTOR_ID });
    expect(JSON.parse(eventRow.payload)).toMatchObject({ kind: "tool_carrier", name: "工具载体" });

    // Idempotent second call: no new bot / version / provenance row.
    const second = await api(h, "POST", "/v1/carrier/provision", { body: {} });
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ ok: true, created: false, carrier: { botId, kind: "tool_carrier" }, ownerId: env.ownerId });
    expect(countRows(env, "sf_bots")).toBe(botsBefore + 1);
    expect(countRows(env, "sf_bot_versions")).toBe(versionsBefore + 1);
    expect(countRows(env, "sf_audit", "action = 'bot.create'")).toBe(2); // flagship + carrier only

    // Flagship untouched.
    const flagshipAfter = env.engine.listBots().ok ? env.engine.listBots() : null;
    const flagshipBot = flagshipAfter!.data.find((bot) => bot.isFlagship);
    expect(flagshipBot?.botId).toBe(flagship.data.botId);
    expect(flagshipBot?.kind).toBe("agent");
    expect(env.storage.listBots().filter((bot) => bot.isFlagship)).toHaveLength(1);
  });

  it("provision refuses conflicts (same-name non-carrier, multiple carriers, retired carrier) without creating a replacement", async () => {
    // (a) Same-name agent in the same scope.
    {
      const env = openEnv();
      const named = env.engine.createBot(
        { name: CARRIER_ADMIN_BOT_NAME, kind: "agent", scopeKind: "org", scopeId: "org:default" },
        "test-owner",
      );
      expect(named.ok).toBe(true);
      const h = await startHarness(env);
      const botsBefore = countRows(env, "sf_bots");
      const response = await api(h, "POST", "/v1/carrier/provision", { body: {} });
      expect(response.status).toBe(409);
      expect(response.json).toMatchObject({ ok: false, error: { code: "CARRIER_CONFLICT" } });
      expect(countRows(env, "sf_bots")).toBe(botsBefore);
      expect(countRows(env, "sf_bots", "kind = 'tool_carrier'")).toBe(0);
    }
    // (b) Two pre-existing tool_carrier BOTs.
    {
      const env = openEnv();
      for (const name of ["工具载体A", "工具载体B"]) {
        const created = env.engine.createBot(
          { name, kind: "tool_carrier", scopeKind: "org", scopeId: "org:default" },
          "test-owner",
        );
        expect(created.ok).toBe(true);
      }
      const h = await startHarness(env);
      const botsBefore = countRows(env, "sf_bots");
      const response = await api(h, "POST", "/v1/carrier/provision", { body: {} });
      expect(response.status).toBe(409);
      expect(response.json).toMatchObject({ ok: false, error: { code: "CARRIER_CONFLICT" } });
      expect(countRows(env, "sf_bots")).toBe(botsBefore);
      expect(countRows(env, "sf_bots", "kind = 'tool_carrier'")).toBe(2);
      const status = await api(h, "GET", "/v1/carrier/status");
      expect(status.json).toMatchObject({ ok: true, carrier: null });
      const grantRes = await api(h, "POST", "/v1/carrier/grant", { body: { tools: ["project.summary"] } });
      expect(grantRes.status).toBe(409);
    }
    // (c) A retired carrier is never silently replaced.
    {
      const env = openEnv();
      const created = env.engine.createBot(
        { name: CARRIER_ADMIN_BOT_NAME, kind: "tool_carrier", scopeKind: "org", scopeId: "org:default" },
        "test-owner",
      );
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error("carrier fixture failed");
      env.storage.controlDb.prepare("UPDATE sf_bots SET status = 'retired' WHERE bot_id = ?").run(created.data.botId);
      const h = await startHarness(env);
      const botsBefore = countRows(env, "sf_bots");
      const response = await api(h, "POST", "/v1/carrier/provision", { body: {} });
      expect(response.status).toBe(409);
      expect(response.json).toMatchObject({ ok: false, error: { code: "CARRIER_RETIRED" } });
      expect(countRows(env, "sf_bots")).toBe(botsBefore);
      expect(countRows(env, "sf_bots", "kind = 'tool_carrier'")).toBe(1);
    }
  });

  it("grant fixes owner/broker, only allows the read whitelist and persists revisions in the grant table", async () => {
    const env = openEnv();
    const h = await startHarness(env);
    const { botId } = await provision(h);

    const defaulted = await grant(h, { tools: ["project.summary"] });
    expect(defaulted).toMatchObject({
      grantId: expect.stringMatching(/^grant-/),
      ownerId: env.ownerId,
      brokerBotId: botId,
      tools: ["project.summary"],
      scopes: ["project:read"],
      version: 1,
      expiresAt: BASE_NOW + CARRIER_ADMIN_DEFAULT_EXPIRES_IN_MS,
    });
    const persisted = env.storage.toolCarrier.readGrant(defaulted.grantId as string);
    expect(persisted).toMatchObject({
      grantId: defaulted.grantId,
      ownerId: env.ownerId,
      brokerBotId: botId,
      tools: ["project.summary"],
      scopes: ["project:read"],
      version: 1,
      expiresAt: BASE_NOW + CARRIER_ADMIN_DEFAULT_EXPIRES_IN_MS,
      revokedAt: null,
    });

    const both = await grant(h, {
      tools: ["system.health", "project.summary"],
      scopes: ["project:read", "system:read"],
      expiresInMs: 60_000,
      grantId: "grant-read-both",
    });
    expect(both).toMatchObject({
      grantId: "grant-read-both",
      ownerId: env.ownerId,
      brokerBotId: botId,
      tools: ["project.summary", "system.health"],
      scopes: ["project:read", "system:read"],
      version: 1,
      expiresAt: BASE_NOW + 60_000,
    });
    // Re-granting the same id is a strictly newer persisted revision for the same fixed identities.
    const revised = await grant(h, { tools: ["system.health"], grantId: "grant-read-both", expiresInMs: 120_000 });
    expect(revised).toMatchObject({ grantId: "grant-read-both", version: 2, tools: ["system.health"], scopes: ["system:read"] });
    expect(countRows(env, "sf_tool_carrier_grants", "grant_id = ?", ["grant-read-both"])).toBe(2);
    expect(countRows(env, "sf_tool_carrier_grants", "owner_id <> ? OR broker_bot_id <> ?", [env.ownerId, botId])).toBe(0);

    // Reject caller-supplied identity, non-whitelisted tools/scopes, wildcards and bad bounds.
    const rejectedBodies: unknown[] = [
      { tools: ["project.summary"], ownerId: "attacker" },
      { tools: ["project.summary"], brokerBotId: "bot-attacker" },
      { tools: ["project.summary"], companionId: "attacker" },
      { tools: ["project.summary"], toolsExtra: [] },
      { tools: "project.summary" },
      { tools: [] },
      { tools: ["project.delete"] },
      { tools: ["system.health"], scopes: ["project:read"] },
      { tools: ["project.summary"], scopes: ["project:write"] },
      { tools: ["project.summary"], scopes: ["*"] },
      { tools: ["project.summary"], scopes: [] },
      { tools: ["project.summary"], expiresInMs: 0 },
      { tools: ["project.summary"], expiresInMs: -5 },
      { tools: ["project.summary"], expiresInMs: 1.5 },
      { tools: ["project.summary"], expiresInMs: "60000" },
      { tools: ["project.summary"], expiresInMs: CARRIER_ADMIN_MAX_EXPIRES_IN_MS + 1 },
      { tools: ["project.summary"], grantId: "../../etc/passwd" },
      { tools: ["project.summary"], grantId: "has space" },
      { tools: ["project.summary"], grantId: "" },
    ];
    const grantRowsBefore = countRows(env, "sf_tool_carrier_grants");
    for (const body of rejectedBodies) {
      const response = await api(h, "POST", "/v1/carrier/grant", { body });
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(response.json.ok).toBe(false);
    }
    expect(countRows(env, "sf_tool_carrier_grants")).toBe(grantRowsBefore);
  });

  it("invoke returns real project.summary/system.health evidence, audits with no token/path, and never mints tokens to the client", async () => {
    const env = openEnv();
    const projectTitle = "载体只读真实项目";
    const projectId = addProject(env, projectTitle, "PRIVATE-PROJECT-ROOT-DO-NOT-LEAK");
    const h = await startHarness(env);
    const { botId } = await provision(h);
    await grant(h, { tools: ["project.summary", "system.health"], grantId: "grant-all" });

    const reads = { listProjects: 0, getHealth: 0 };
    const originalList = env.engine.listProjects.bind(env.engine);
    const originalHealth = env.engine.getHealth.bind(env.engine);
    env.engine.listProjects = () => { reads.listProjects += 1; return originalList(); };
    env.engine.getHealth = () => { reads.getHealth += 1; return originalHealth(); };

    const summaryRes = await api(h, "POST", "/v1/carrier/invoke", { body: invokeBody({ requestId: "req-summary-1" }) });
    expect(summaryRes.status).toBe(200);
    expect(summaryRes.json).toMatchObject({
      ok: true,
      result: {
        schemaVersion: 1,
        requestId: "req-summary-1",
        conversationId: "conv-admin-1",
        turnId: "turn-admin-1",
        status: "success",
        code: "OK",
        evidence: {
          trust: "untrusted",
          untrusted: true,
          sourceTool: "project.summary",
          sourceRef: projectId,
        },
      },
    });
    const summaryData = summaryRes.json.result.evidence.data as { count: number; totalProjects: number; projects: Array<Record<string, unknown>> };
    expect(summaryData.count).toBe(1);
    expect(summaryData.totalProjects).toBe(1);
    expect(summaryData.projects[0]).toMatchObject({ projectId, title: projectTitle, status: "active" });
    expect(Object.keys(summaryData.projects[0]!).sort()).toEqual(["progress", "projectId", "status", "title", "updatedAt"]);

    const healthRes = await api(h, "POST", "/v1/carrier/invoke", {
      body: invokeBody({ requestId: "req-health-1", tool: "system.health", args: {} }),
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.json).toMatchObject({
      ok: true,
      result: {
        status: "success",
        code: "OK",
        evidence: { trust: "untrusted", sourceTool: "system.health", sourceRef: "system:health" },
      },
    });
    expect(healthRes.json.result.evidence.data).toMatchObject({ status: "ok", healthy: true });
    expect(typeof healthRes.json.result.evidence.data.edition).toBe("string");
    expect(reads).toEqual({ listProjects: 1, getHealth: 1 });

    for (const response of [summaryRes, healthRes]) {
      assertNoCredentialMaterial(response.text, h);
      expect(response.text).not.toContain("oneTimeToken");
      expect(response.text).not.toContain("rootPath");
      expect(response.text).not.toContain("PRIVATE-PROJECT-ROOT-DO-NOT-LEAK");
      expect(response.text).not.toContain(env.dir);
      expect(response.text).not.toContain("grant-all");
    }

    const status = await api(h, "GET", "/v1/carrier/status");
    expect(status.status).toBe(200);
    expect(status.json.carrier).toEqual({ botId, name: "工具载体", kind: "tool_carrier", status: "active" });
    expect(status.json.ownerId).toBe(env.ownerId);
    expect(status.json.grants).toHaveLength(1);
    expect(status.json.grants[0]).toMatchObject({ grantId: "grant-all", ownerId: env.ownerId, brokerBotId: botId, version: 1 });
    expect(status.json.audit).toHaveLength(2);
    expect(status.json.audit.map((entry: Record<string, unknown>) => [entry.code, entry.decision, entry.tool, entry.grantId])).toEqual([
      ["OK", "success", "project.summary", "grant-all"],
      ["OK", "success", "system.health", "grant-all"],
    ]);
    for (const entry of status.json.audit as Array<Record<string, any>>) {
      expect(entry.brokerBotId).toBe(botId);
      expect(entry.ownerId).toBe(env.ownerId);
      expect(entry.companionId).toBe(env.ownerId);
      expect(entry.argumentsDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(entry.grantVersion).toBe(1);
    }
    expect(status.json.audit[0]).toMatchObject({
      conversationId: "conv-admin-1",
      turnId: "turn-admin-1",
      requestId: "req-summary-1",
    });
    assertNoCredentialMaterial(status.text, h);
    const statusJson = JSON.stringify(status.json);
    expect(statusJson).not.toMatch(/token/i);
    for (const secret of [env.dir, "PRIVATE-PROJECT-ROOT-DO-NOT-LEAK", projectTitle, "rootPath", "oneTimeToken"]) {
      expect(statusJson).not.toContain(secret);
    }

    // Replaying the exact same request id is denied and audited (no second read).
    const replay = await api(h, "POST", "/v1/carrier/invoke", { body: invokeBody({ requestId: "req-summary-1" }) });
    expect(replay.status).toBe(200);
    expect(replay.json.result).toMatchObject({ status: "denied", code: "REQUEST_REPLAY" });
    expect(replay.json.result.evidence).toBeUndefined();
    expect(reads).toEqual({ listProjects: 1, getHealth: 1 });
    const auditAfterReplay = await api(h, "GET", "/v1/carrier/status");
    expect(auditAfterReplay.json.audit).toHaveLength(3);
    expect(auditAfterReplay.json.audit[2]).toMatchObject({ code: "REQUEST_REPLAY", decision: "denied", requestId: "req-summary-1" });
  });

  it("denies invoke without a grant, for unknown/write tools, non-granted tools, revoked and expired grants — each audited", async () => {
    const env = openEnv();
    const projectId = addProject(env, "拒绝场景项目");
    const h = await startHarness(env);
    const { botId } = await provision(h);

    const call = async (overrides: Record<string, unknown>) =>
      await api(h, "POST", "/v1/carrier/invoke", { body: invokeBody(overrides) });

    // No grant at all.
    const noGrant = await call({ requestId: "req-nogrant" });
    expect(noGrant.status).toBe(200);
    expect(noGrant.json.result).toMatchObject({ status: "denied", code: "GRANT_NOT_FOUND" });
    expect(noGrant.json.result.evidence).toBeUndefined();
    assertNoCredentialMaterial(noGrant.text, h);

    // Grant only project.summary: system.health is outside the grant, unknown/write tools denied.
    const g1 = await grant(h, { tools: ["project.summary"], grantId: "grant-summary-only", expiresInMs: 30_000 });
    expect(g1.ownerId).toBe(env.ownerId);
    const notGranted = await call({ requestId: "req-notgranted", tool: "system.health", args: {} });
    expect(notGranted.json.result).toMatchObject({ status: "denied", code: "TOOL_NOT_GRANTED" });
    for (const [requestId, tool] of [
      ["req-unknown-1", "project.delete"],
      ["req-write-1", "memory.write"],
      ["req-write-2", "filesystem.exec"],
    ] as const) {
      const denied = await call({ requestId, tool });
      expect(denied.status).toBe(200);
      expect(denied.json.result.status).toBe("denied");
      expect(["UNKNOWN_TOOL", "TOOL_NOT_READ_ONLY"]).toContain(denied.json.result.code);
      expect(denied.json.result.evidence).toBeUndefined();
    }
    const okSummary = await call({ requestId: "req-ok-1" });
    expect(okSummary.json.result).toMatchObject({ status: "success", code: "OK", evidence: { sourceRef: projectId } });

    // Bad argument shapes are denied by the bridge with an audited INVALID_ARGUMENTS, never executed.
    const badArgs = await call({ requestId: "req-badargs", args: { limit: 999 } });
    expect(badArgs.json.result).toMatchObject({ status: "denied", code: "INVALID_ARGUMENTS" });

    // Revoke: persist + deny subsequent calls with GRANT_REVOKED.
    const revoke = await api(h, "POST", "/v1/carrier/revoke", { body: { grantId: "grant-summary-only" } });
    expect(revoke.status).toBe(200);
    expect(revoke.json).toEqual({ ok: true, revoked: true, grantId: "grant-summary-only", version: 1 });
    const revokedCall = await call({ requestId: "req-revoked" });
    expect(revokedCall.json.result).toMatchObject({ status: "denied", code: "GRANT_REVOKED" });
    expect(revokedCall.json.result.evidence).toBeUndefined();

    // A fresh service instance (new lazily opened runtime) still sees the persisted revocation.
    const statusAfter = await api(h, "GET", "/v1/carrier/status");
    expect(statusAfter.json.grants[0]).toMatchObject({ grantId: "grant-summary-only", revokedAt: expect.any(String) });
    const secondAdmin = createCarrierAdminService({
      engine: env.engine,
      storage: env.storage,
      resolveOwnerId: () => env.companion.profile().id,
      now: env.clock.now,
    });
    cleanups.push(() => secondAdmin.close());
    const secondStatus = secondAdmin.status() as { grants: Array<{ revokedAt: string | null }>; audit: Array<{ code: string }> };
    expect(secondStatus.grants[0]!.revokedAt).toEqual(expect.any(String));
    expect(secondStatus.audit.some((entry) => entry.code === "GRANT_REVOKED")).toBe(true);
    await expect(secondAdmin.invoke(JSON.parse(JSON.stringify(invokeBody({ requestId: "req-revoked-2" }))))).resolves.toMatchObject({
      ok: true,
      result: { status: "denied", code: "GRANT_REVOKED" },
    });

    // Expired grant: advance the shared clock beyond a 5s grant.
    const g2 = await grant(h, { tools: ["project.summary"], grantId: "grant-short", expiresInMs: 5_000 });
    expect(g2.expiresAt).toBe(BASE_NOW + 5_000);
    env.clock.advance(5_001);
    const expired = await call({ requestId: "req-expired" });
    expect(expired.status, JSON.stringify(expired.json)).toBe(200);
    expect(expired.json.result).toMatchObject({ status: "denied", code: "GRANT_EXPIRED" });
    expect(expired.json.result.evidence).toBeUndefined();

    // All denials/allowances landed in the persistent audit ledger, with no token/path material.
    const finalStatus = await api(h, "GET", "/v1/carrier/status");
    const codes = (finalStatus.json.audit as Array<{ code: string }>).map((entry) => entry.code);
    for (const expected of ["GRANT_NOT_FOUND", "TOOL_NOT_GRANTED", "UNKNOWN_TOOL", "OK", "INVALID_ARGUMENTS", "GRANT_REVOKED", "GRANT_EXPIRED"]) {
      expect(codes).toContain(expected);
    }
    expect(finalStatus.json.audit.every((entry: Record<string, unknown>) => entry.decision !== "success" || entry.code === "OK")).toBe(true);
    for (const entry of finalStatus.json.audit as Array<Record<string, any>>) {
      expect(entry.brokerBotId).toBe(botId);
      expect(entry.ownerId).toBe(env.ownerId);
    }
    assertNoCredentialMaterial(finalStatus.text, h);
    const finalText = JSON.stringify(finalStatus.json);
    expect(finalText).not.toContain(env.dir);
    expect(finalText).not.toContain("PRIVATE-ROOT-SECRET");
    expect(finalText).not.toMatch(/"token"/i);
  });

  it("revoke validates grant ownership/version, is idempotent and survives a new runtime", async () => {
    const env = openEnv();
    const h = await startHarness(env);
    const { botId } = await provision(h);
    await grant(h, { tools: ["project.summary"], grantId: "grant-rev", expiresInMs: 600_000 });
    const v2 = await grant(h, { tools: ["project.summary", "system.health"], grantId: "grant-rev", expiresInMs: 600_000 });
    expect(v2.version).toBe(2);

    const wrongVersion = await api(h, "POST", "/v1/carrier/revoke", { body: { grantId: "grant-rev", version: 1 } });
    expect(wrongVersion.status).toBe(409);
    expect(wrongVersion.json).toMatchObject({ ok: false, error: { code: "GRANT_VERSION_MISMATCH" } });
    expect(env.storage.toolCarrier.readGrant("grant-rev")?.revokedAt).toBeNull();

    const unknown = await api(h, "POST", "/v1/carrier/revoke", { body: { grantId: "grant-does-not-exist" } });
    expect(unknown.status).toBe(404);
    expect(unknown.json).toMatchObject({ ok: false, error: { code: "GRANT_NOT_FOUND" } });

    for (const body of [
      { grantId: "grant-rev", ownerId: env.ownerId },
      { grantId: "grant-rev", brokerBotId: botId },
      { grantId: "grant-rev", version: 0 },
      { grantId: "grant-rev", version: "2" },
      { grantId: "../grant-rev" },
      {},
    ]) {
      const rejected = await api(h, "POST", "/v1/carrier/revoke", { body });
      expect(rejected.status).toBe(400);
    }
    expect(env.storage.toolCarrier.readGrant("grant-rev")?.revokedAt).toBeNull();

    // Wrong-owner grant: persisted for someone else, but this channel cannot see/revoke it.
    const forged = {
      grantId: "grant-foreign",
      ownerId: "sf_foreign_owner",
      brokerBotId: botId,
      tools: ["project.summary"],
      scopes: ["project:read"],
      version: 1,
      expiresAt: BASE_NOW + 60_000,
      oneTime: false,
    };
    env.storage.toolCarrier.insertGrant({ ...forged, createdAt: new Date(BASE_NOW).toISOString() });
    const foreignRevoke = await api(h, "POST", "/v1/carrier/revoke", { body: { grantId: "grant-foreign" } });
    expect(foreignRevoke.status).toBe(404);
    expect(env.storage.toolCarrier.readGrant("grant-foreign")?.revokedAt).toBeNull();

    const ok = await api(h, "POST", "/v1/carrier/revoke", { body: { grantId: "grant-rev", version: 2 } });
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ ok: true, revoked: true, grantId: "grant-rev", version: 2 });
    expect(env.storage.toolCarrier.readGrant("grant-rev")).toMatchObject({ version: 2, revokedAt: expect.any(String) });
    // Older revision rows stay as written history; the latest row is the revoked one.
    expect(env.storage.toolCarrier.readGrant("grant-rev", 1)?.revokedAt).toBeNull();

    // Repeating revoke is safe and doesn't change the stored state.
    const repeat = await api(h, "POST", "/v1/carrier/revoke", { body: { grantId: "grant-rev" } });
    expect(repeat.status).toBe(200);
    expect(repeat.json).toMatchObject({ ok: true, revoked: true, grantId: "grant-rev", version: 2 });

    // New service + new runtime restores the revoked grant from the durable table.
    const reopenedAdmin = createCarrierAdminService({
      engine: env.engine,
      storage: env.storage,
      resolveOwnerId: () => env.companion.profile().id,
      now: env.clock.now,
    });
    cleanups.push(() => reopenedAdmin.close());
    const status = reopenedAdmin.status() as { grants: Array<Record<string, any>> };
    expect(status.grants.find((entry) => entry.grantId === "grant-rev" && entry.version === 2)?.revokedAt).toEqual(expect.any(String));
    await expect(reopenedAdmin.invoke({
      conversationId: "conv-admin-1",
      turnId: "turn-admin-1",
      requestId: "req-after-reopen",
      tool: "project.summary",
      args: { limit: 1 },
    })).resolves.toMatchObject({ ok: true, result: { status: "denied", code: "GRANT_REVOKED" } });
  });

  it("rejects malformed JSON, unknown/mistyped fields and oversized bodies without touching state", async () => {
    const env = openEnv();
    const h = await startHarness(env);
    const { botId } = await provision(h);
    await grant(h, { tools: ["project.summary"], grantId: "grant-body" });
    const grantsBefore = countRows(env, "sf_tool_carrier_grants");
    const auditsBefore = countRows(env, "sf_tool_carrier_audit");

    // Invalid JSON / non-object roots.
    for (const [path, rawBody] of [
      ["/v1/carrier/grant", "{not json"],
      ["/v1/carrier/grant", "[]"],
      ["/v1/carrier/grant", "null"],
      ["/v1/carrier/grant", "\"tools\""],
      ["/v1/carrier/revoke", "{"],
      ["/v1/carrier/invoke", "[1,2,3]"],
      ["/v1/carrier/invoke", "null"],
      ["/v1/carrier/provision", "[]"],
      ["/v1/carrier/provision", "{\"anything\":1}"],
      ["/v1/carrier/provision", "null"],
      ["/v1/carrier/provision", "{bad"],
    ] as const) {
      const response = await api(h, "POST", path, { rawBody });
      expect(response.status, `${path} ${rawBody}`).toBe(400);
      expect(response.json.ok).toBe(false);
    }

    // Strict top-level field whitelists for invoke.
    for (const extra of [
      { ownerId: "attacker" },
      { brokerBotId: "bot-attacker" },
      { companionId: "attacker" },
      { grantId: "grant-body" },
      { grantVersion: 1 },
      { scope: ["project:read"] },
      { arguments: {} },
      { caller: {} },
    ]) {
      const response = await api(h, "POST", "/v1/carrier/invoke", { body: invokeBody({ requestId: "req-extra", ...extra }) });
      expect(response.status, JSON.stringify(extra)).toBe(400);
    }

    // Field type / shape validation.
    const badInvokeBodies: unknown[] = [
      invokeBody({ conversationId: 7 }),
      invokeBody({ turnId: "" }),
      invokeBody({ requestId: "has space" }),
      invokeBody({ requestId: "a".repeat(129) }),
      invokeBody({ tool: "bad tool" }),
      invokeBody({ tool: 42 }),
      invokeBody({ args: [] }),
      invokeBody({ args: "x" }),
      invokeBody({ args: null }),
      invokeBody({ args: { limit: 5, ["__proto__"]: { polluted: true } } }),
      invokeBody({ args: { nested: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } } } }),
      invokeBody({ purpose: 5 }),
      invokeBody({ purpose: "x".repeat(501) }),
      invokeBody({ purpose: "" }),
    ];
    for (const body of badInvokeBodies) {
      const response = await api(h, "POST", "/v1/carrier/invoke", { body });
      expect(response.status, JSON.stringify(body).slice(0, 160)).toBe(400);
      expect(response.json.ok).toBe(false);
    }
    // Direct parser guard for prototype-polluting keys (JSON.parse keeps "__proto__" as an own key).
    const polluted = await api(h, "POST", "/v1/carrier/invoke", {
      rawBody: "{\"conversationId\":\"conv-admin-1\",\"turnId\":\"turn-admin-1\",\"requestId\":\"req-proto\",\"tool\":\"project.summary\",\"args\":{\"__proto__\":{\"x\":1}}}",
    });
    expect(polluted.status).toBe(400);

    // Oversized bodies => 413 before parsing / state changes.
    const hugeGrant = JSON.stringify({ tools: ["project.summary"], pad: "x".repeat(20_000) });
    expect((await api(h, "POST", "/v1/carrier/grant", { rawBody: hugeGrant })).status).toBe(413);
    const hugeInvoke = JSON.stringify(invokeBody({ requestId: "req-huge", args: { pad: "x".repeat(40_000) } }));
    expect((await api(h, "POST", "/v1/carrier/invoke", { rawBody: hugeInvoke })).status).toBe(413);
    const hugeProvision = "{\"pad\":\"" + "x".repeat(2_000) + "\"}";
    expect((await api(h, "POST", "/v1/carrier/provision", { rawBody: hugeProvision })).status).toBe(413);
    // Oversized revoke body too.
    const hugeRevoke = JSON.stringify({ grantId: "grant-body", pad: "x".repeat(5_000) });
    expect((await api(h, "POST", "/v1/carrier/revoke", { rawBody: hugeRevoke })).status).toBe(413);

    // Nothing above may have changed grants/audit; carrier identity is still the same single one.
    expect(countRows(env, "sf_tool_carrier_grants")).toBe(grantsBefore);
    expect(countRows(env, "sf_tool_carrier_audit")).toBe(auditsBefore);
    expect(env.storage.listBots().filter((bot) => bot.kind === "tool_carrier" && bot.botId === botId)).toHaveLength(1);
    const status = await api(h, "GET", "/v1/carrier/status");
    expect(status.json.grants).toHaveLength(1);
    expect(status.json.audit).toHaveLength(0);
  });

  it("status returns at most the 50 most recent audit rows (ascending) and no credential material", async () => {
    const env = openEnv();
    const h = await startHarness(env);
    const { botId } = await provision(h);
    for (let index = 1; index <= 55; index += 1) {
      env.storage.toolCarrier.appendAudit({
        auditId: `audit-seed-${String(index).padStart(4, "0")}`,
        grantId: "grant-seed",
        grantVersion: null,
        brokerBotId: botId,
        ownerId: env.ownerId,
        companionId: env.ownerId,
        conversationId: "conv-seed",
        turnId: "turn-seed",
        requestId: `req-seed-${index}`,
        tool: "system.health",
        toolKind: "read",
        scope: ["system:read"],
        decision: "success",
        code: "OK",
        argumentsDigest: null,
        occurredAt: new Date(BASE_NOW + index).toISOString(),
      });
    }
    const status = await api(h, "GET", "/v1/carrier/status");
    expect(status.status).toBe(200);
    expect(status.json.audit).toHaveLength(50);
    expect(status.json.audit[0].seq).toBe(6);
    expect(status.json.audit[49].seq).toBe(55);
    expect(status.json.audit.map((entry: { seq: number }) => entry.seq)).toEqual(
      Array.from({ length: 50 }, (_, index) => index + 6),
    );
    assertNoCredentialMaterial(status.text, h);
  });
});

describe("carrier admin CLI (loopback pairing only)", () => {
  it("drives status/provision/grant/invoke/revoke via env pairing or --pairing and never prints the token", async () => {
    const env = openEnv();
    const projectId = addProject(env, "CLI 只读项目");
    const h = await startHarness(env);
    const pairingFile = h.exporter.pairingFile;

    // Async child process: the loopback exporter lives in this process and must keep serving
    // the event loop while the CLI runs (spawnSync would deadlock).
    const runCli = (
      args: string[],
      options: { envPairing?: boolean } = {},
    ): Promise<{ status: number; stdout: string; stderr: string; json: Record<string, any> }> =>
      new Promise((resolveRun) => {
        execFile(process.execPath, [CLI, ...args], {
          cwd: PLUGIN_DIR,
          encoding: "utf8",
          timeout: 20_000,
          windowsHide: true,
          env: {
            ...process.env,
            SUPERFISH_PRESENCE_PAIRING_FILE: options.envPairing === true ? pairingFile : "",
          },
        }, (error, stdout, stderr) => {
          const out = String(stdout ?? "");
          const err = String(stderr ?? "");
          expect(err).not.toContain(h.token);
          expect(out).not.toContain(h.token);
          let status = 0;
          if (error) {
            const rawCode = (error as { code?: unknown }).code;
            status = typeof rawCode === "number" ? rawCode : 1;
          }
          let json: Record<string, any> = {};
          try { json = JSON.parse(out) as Record<string, any>; } catch { /* asserted by callers */ }
          resolveRun({ status, stdout: out, stderr: err, json });
        });
      });

    // Env pairing file for status.
    const status0 = await runCli(["status"], { envPairing: true });
    expect(status0.status).toBe(0);
    expect(status0.json).toMatchObject({ ok: true, carrier: null, ownerId: env.ownerId, grants: [], audit: [] });
    expect(JSON.stringify(status0.json)).not.toMatch(/token/i);

    // Explicit --pairing path for provision.
    const provisioned = await runCli(["provision", "--pairing", pairingFile]);
    expect(provisioned.status).toBe(0);
    expect(provisioned.json).toMatchObject({ ok: true, created: true, carrier: { name: "工具载体", kind: "tool_carrier" } });
    const carrierBotId = provisioned.json.carrier.botId as string;

    const granted = await runCli([
      "grant", "--tools", "project.summary,system.health", "--expires-ms", "60000", "--grant-id", "grant-cli",
      "--pairing", pairingFile,
    ]);
    expect(granted.status).toBe(0);
    expect(granted.json).toMatchObject({
      ok: true,
      grant: {
        grantId: "grant-cli", ownerId: env.ownerId, brokerBotId: carrierBotId,
        tools: ["project.summary", "system.health"], scopes: ["project:read", "system:read"], version: 1,
        expiresAt: BASE_NOW + 60_000,
      },
    });

    const summary = await runCli([
      "invoke", "--tool", "project.summary", "--conversation", "conv-cli", "--turn", "turn-cli", "--request", "req-cli-1",
      "--args", "{\"limit\":5}", "--pairing", pairingFile,
    ]);
    expect(summary.status).toBe(0);
    expect(summary.json).toMatchObject({
      ok: true,
      result: { status: "success", code: "OK", evidence: { sourceRef: projectId, sourceTool: "project.summary" } },
    });
    expect(summary.stdout).not.toContain(h.token);
    expect(summary.stdout).not.toMatch(/oneTimeToken/i);
    expect(summary.stdout).not.toContain("PRIVATE-ROOT-SECRET");

    const health = await runCli([
      "invoke", "--tool", "system.health", "--conversation", "conv-cli", "--turn", "turn-cli", "--request", "req-cli-2",
      "--pairing", pairingFile,
    ]);
    expect(health.status).toBe(0);
    expect(health.json).toMatchObject({ ok: true, result: { status: "success", evidence: { sourceRef: "system:health" } } });

    const status1 = await runCli(["status"], { envPairing: true });
    expect(status1.status).toBe(0);
    expect(status1.json.grants).toHaveLength(1);
    expect(status1.json.audit).toHaveLength(2);

    const revoked = await runCli(["revoke", "--grant-id", "grant-cli", "--version", "1", "--pairing", pairingFile]);
    expect(revoked.status).toBe(0);
    expect(revoked.json).toEqual({ ok: true, revoked: true, grantId: "grant-cli", version: 1 });
    const denied = await runCli([
      "invoke", "--tool", "project.summary", "--conversation", "conv-cli", "--turn", "turn-cli", "--request", "req-cli-3",
      "--pairing", pairingFile,
    ]);
    expect(denied.status).toBe(0);
    expect(denied.json).toMatchObject({ ok: true, result: { status: "denied", code: "GRANT_REVOKED" } });

    // Usage/auth errors are JSON and non-zero, still without credential material.
    const missingPairing = await runCli(["status"], { envPairing: false });
    expect(missingPairing.status).toBe(1);
    expect(missingPairing.json).toMatchObject({ ok: false, error: { code: "PAIRING_REQUIRED" } });
    const wrongCommand = await runCli(["frobnicate", "--pairing", pairingFile]);
    expect(wrongCommand.status).toBe(1);
    expect(wrongCommand.json).toMatchObject({ ok: false, error: { code: "UNKNOWN_COMMAND" } });
    const badArgs = await runCli(["invoke", "--tool", "project.summary", "--pairing", pairingFile]);
    expect(badArgs.status).toBe(1);
    expect(badArgs.json).toMatchObject({ ok: false, error: { code: "INVALID_ARGUMENT" } });

    // A pairing file that points at a non-loopback host is refused before any request/token use.
    const remotePairing = join(env.dir, "remote-pairing.json");
    writeFileSync(remotePairing, JSON.stringify({ baseUrl: "http://192.0.2.10:4317", token: "t".repeat(40) }));
    const remote = await runCli(["status", "--pairing", remotePairing]);
    expect(remote.status).toBe(1);
    expect(remote.json).toMatchObject({ ok: false, error: { code: "PAIRING_NOT_LOOPBACK" } });
    expect(remote.stdout).not.toContain("t".repeat(40));
  }, 60_000);
});

describe("host index wiring", () => {
  it("attaches the carrier admin service to the exporter started by bootRuntime (applyForTest)", async () => {
    const previousPresence = process.env.SUPERFISH_DESKTOP_PRESENCE;
    const previousPort = process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
    process.env.SUPERFISH_DESKTOP_PRESENCE = "1";
    process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = "0";
    const dir = mkdtempSync(join(tmpdir(), "sf-carrier-admin-wiring-"));
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      const ctx = {
        on(): () => void { return () => {}; },
        get(): unknown { return undefined; },
        webServer: { register: () => () => {} },
        logger: { info() {}, warn() {}, error() {} },
      };
      handle = applyForTest(ctx as never, {
        dataDir: dir,
        aiWorkerEnabled: false,
        allowUnauthenticatedLocalOwner: false,
        factoryPresetOnBoot: false,
        stationRelayOnBoot: false,
        corpusBackfillOnBoot: false,
      });
      const exporter = handle.desktopPresence;
      expect(exporter).toBeDefined();
      const deadline = Date.now() + 8_000;
      while (!exporter!.address && Date.now() < deadline) {
        await new Promise((resolveTimer) => setTimeout(resolveTimer, 20));
      }
      const address = exporter!.address;
      expect(address).not.toBeNull();
      const pairing = JSON.parse(readFileSync(exporter!.pairingFile, "utf8")) as { token: string; baseUrl: string };
      expect(pairing.baseUrl).toBe(address!.baseUrl);
      const target = { baseUrl: address!.baseUrl, token: pairing.token };

      const status = await api(target, "GET", "/v1/carrier/status");
      expect(status.status).toBe(200);
      expect(status.json).toMatchObject({ ok: true, carrier: null, grants: [], audit: [] });
      expect(status.json.ownerId).toMatch(/^sf_[0-9A-Z]+$/);
      expect(status.text).not.toContain(pairing.token);

      const provisioned = await api(target, "POST", "/v1/carrier/provision", { body: {} });
      expect(provisioned.status).toBe(200);
      expect(provisioned.json).toMatchObject({ ok: true, created: true, ownerId: status.json.ownerId, carrier: { name: "工具载体", kind: "tool_carrier" } });
      const listed = handle.engine.listBots();
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        const carriers = listed.data.filter((bot) => bot.kind === "tool_carrier");
        expect(carriers).toHaveLength(1);
        expect(carriers[0]!.botId).toBe(provisioned.json.carrier.botId);
      }
      expect((await api(target, "GET", "/v1/carrier/status")).status).toBe(200);
      // No token leaks through an unauthenticated request either.
      expect((await api(target, "GET", "/v1/carrier/status", { auth: null })).status).toBe(401);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best effort */ }
      if (previousPresence === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE;
      else process.env.SUPERFISH_DESKTOP_PRESENCE = previousPresence;
      if (previousPort === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
      else process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = previousPort;
    }
  }, 45_000);
});
