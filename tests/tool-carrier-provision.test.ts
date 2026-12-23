/**
 * P3 read-only tool carrier — formal host-side owner-only provisioning entry.
 * Isolated temp control DB + real CarrierAdminService / SqliteStorage / SuperfishEngine.
 * No production database is opened.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CARRIER_ADMIN_BOT_NAME,
  createCarrierAdminService,
  type CarrierAdminService,
} from "../src/host/carrier-admin.ts";
import {
  TOOL_CARRIER_PROVISION_CONFIG_FILENAME,
  TOOL_CARRIER_PROVISION_DEFAULT_CONFIG,
  TOOL_CARRIER_PROVISION_DEFAULT_GRANT_TTL_MS,
  TOOL_CARRIER_PROVISION_PRESET,
  ToolCarrierProvisionService,
  loadToolCarrierProvisionConfig,
  parseToolCarrierProvisionConfigText,
  parseToolCarrierProvisionConfirm,
  type ToolCarrierProvisionConfigLoad,
} from "../src/host/tool-carrier-provision.ts";
import { carrierPurityViolations } from "../src/host/tool-carrier-rollout.ts";
import { createPanelRequestHandler, DEFAULT_PANEL_API_PREFIX, type PanelRequestHandler } from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const BASE_NOW = Date.parse("2026-12-23T02:00:00.000Z");
const PROVISION_PATH = "/superfish/api/companion/tool-carrier/provision";
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };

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
  readonly admin: CarrierAdminService;
  readonly service: ToolCarrierProvisionService;
  readonly clock: { now: () => number; advance: (ms: number) => void };
}

function openEnv(config?: ToolCarrierProvisionConfigLoad): Env {
  const dir = mkdtempSync(join(tmpdir(), "sf-tool-carrier-provision-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const companion = new CompanionStore(storage.controlDb);
  const ownerId = companion.profile().id;
  let current = BASE_NOW;
  const clock = { now: () => current, advance: (ms: number) => { current += ms; } };
  const admin = createCarrierAdminService({
    engine,
    storage,
    resolveOwnerId: () => companion.profile().id,
    now: clock.now,
  });
  const service = new ToolCarrierProvisionService({
    admin,
    now: clock.now,
    audit: storage,
    config: config ?? loadToolCarrierProvisionConfig(dir),
    readAudit: () => storage.toolCarrier.listAudit({ limit: 1000 }),
  });
  return { dir, storage, engine, companion, ownerId, admin, service, clock };
}

type DbLike = {
  prepare(sql: string): {
    all(...params: unknown[]): Array<Record<string, unknown>>;
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): unknown;
  };
};

function db(env: Env): DbLike {
  return env.storage.controlDb as unknown as DbLike;
}

function countRows(env: Env, table: string, where = "1=1", params: unknown[] = []): number {
  const row = db(env).prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`).get(...params) as { c: number };
  return Number(row.c);
}

function snapshot(env: Env): string {
  const tables = db(env).prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
  const out: Record<string, number> = {};
  for (const { name } of tables) out[name] = countRows(env, `"${name.replaceAll('"', '""')}"`);
  return JSON.stringify(out);
}

function carrierBots(env: Env): ReturnType<SqliteStorage["listBots"]> {
  return env.storage.listBots().filter((bot) => bot.kind === "tool_carrier");
}

function auditCount(env: Env, action: string): number {
  return countRows(env, "sf_audit", "action = ?", [action]);
}

function panelFor(service: ToolCarrierProvisionService | undefined): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    ...(service ? { toolCarrierProvisionService: service } : {}),
    allowUnauthenticatedLocalOwner: false,
  } as never);
}

interface PanelResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
  text: string;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
      return this;
    },
    setHeader(key: string, value: unknown) { result.headers[key.toLowerCase()] = String(value); },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function api(
  handler: PanelRequestHandler,
  method: string,
  body?: unknown,
  peer: WebServerPeerLike | undefined = OWNER_PEER,
): Promise<PanelResponse> {
  return invokePanel(handler, peer, method, PROVISION_PATH, body);
}

describe("tool-carrier-provision pure parsing / config", () => {
  it("TCP01: confirm body is only the literal {confirm:true}; missing/false/extra/typed values are rejected", () => {
    expect(parseToolCarrierProvisionConfirm({ confirm: true })).toEqual({ ok: true });
    expect(parseToolCarrierProvisionConfirm({})).toEqual({ ok: false, code: "TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED" });
    expect(parseToolCarrierProvisionConfirm({ confirm: false })).toEqual({ ok: false, code: "TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED" });
    expect(parseToolCarrierProvisionConfirm({ confirm: "true" })).toEqual({ ok: false, code: "TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED" });
    expect(parseToolCarrierProvisionConfirm({ confirm: true, actorId: "x" })).toEqual({ ok: false, code: "TOOL_CARRIER_PROVISION_INVALID" });
    expect(parseToolCarrierProvisionConfirm(null)).toEqual({ ok: false, code: "TOOL_CARRIER_PROVISION_INVALID" });
  });

  it("TCP02: missing config file = default gate-off config with the 24h grant TTL", () => {
    const env = openEnv();
    const loaded = loadToolCarrierProvisionConfig(env.dir);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.config).toEqual(TOOL_CARRIER_PROVISION_DEFAULT_CONFIG);
    expect(loaded.config.gray.enabled).toBe(false);
    expect(loaded.config.grantTtlMs).toBe(TOOL_CARRIER_PROVISION_DEFAULT_GRANT_TTL_MS);
  });

  it("TCP03: valid gray config parses; malformed / unknown-field config fails closed", () => {
    const ok = parseToolCarrierProvisionConfigText(JSON.stringify({
      gray: { enabled: true, observationStartedAt: "2026-12-20T00:00:00.000Z" },
      grantTtlMs: 3600_000,
    }));
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.config.gray.enabled).toBe(true);
      expect(ok.config.gray.observationStartedAt).toBe(Date.parse("2026-12-20T00:00:00.000Z"));
      expect(ok.config.grantTtlMs).toBe(3600_000);
    }
    expect(parseToolCarrierProvisionConfigText("not-json").ok).toBe(false);
    expect(parseToolCarrierProvisionConfigText(JSON.stringify({ gray: { enabled: true } })).ok).toBe(false);
    expect(parseToolCarrierProvisionConfigText(JSON.stringify({ extra: 1 })).ok).toBe(false);
    expect(parseToolCarrierProvisionConfigText(JSON.stringify({ grantTtlMs: 0 })).ok).toBe(false);
  });
});

describe("tool-carrier-provision preview (read-only)", () => {
  it("TCP04: empty store preview says absent/canProvision with the fixed system.health+project.summary preset and zero DB change", () => {
    const env = openEnv();
    const before = snapshot(env);
    const preview = env.service.preview();
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.state).toBe("absent");
    expect(preview.data.canProvision).toBe(true);
    expect(preview.data.reason).toBeNull();
    expect(preview.data.carrier).toBeNull();
    expect(preview.data.preset.tools).toEqual(["system.health", "project.summary"]);
    expect(preview.data.preset.scopes).toEqual(["system:read", "project:read"]);
    expect(preview.data.gray).toEqual({ enabled: false, state: "disabled", reasons: [] });
    expect(preview.data.configError).toBeNull();
    expect(snapshot(env)).toBe(before);
  });

  it("TCP05: after provisioning preview says provisioned / cannot provision again and presetGrantActive true", () => {
    const env = openEnv();
    env.service.confirm({ confirm: true });
    const preview = env.service.preview();
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.state).toBe("provisioned");
    expect(preview.data.canProvision).toBe(false);
    expect(preview.data.reason).toBe("ALREADY_PROVISIONED");
    expect(preview.data.carrier?.name).toBe(CARRIER_ADMIN_BOT_NAME);
    expect(preview.data.presetGrantActive).toBe(true);
  });

  it("TCP06: preview does not create anything when called repeatedly", () => {
    const env = openEnv();
    const before = snapshot(env);
    env.service.preview();
    env.service.preview();
    env.service.preview();
    expect(snapshot(env)).toBe(before);
  });
});

describe("tool-carrier-provision confirm (one-time owner confirmation)", () => {
  it("TCP07: missing confirm returns CONFIRM_REQUIRED and performs zero DB writes", () => {
    const env = openEnv();
    const before = snapshot(env);
    for (const bad of [{}, { confirm: false }, { confirm: "true" }]) {
      const res = env.service.confirm(bad);
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      expect(res.code).toBe("TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED");
    }
    expect(snapshot(env)).toBe(before);
    expect(carrierBots(env)).toHaveLength(0);
  });

  it("TCP08: extra fields / unknown shapes return INVALID and perform zero DB writes", () => {
    const env = openEnv();
    const before = snapshot(env);
    for (const bad of [{ confirm: true, actorId: "spoof" }, { confirm: true, ownerId: "x" }, ["confirm"], "confirm", null]) {
      const res = env.service.confirm(bad);
      expect(res.ok).toBe(false);
      if (res.ok) continue;
      expect(res.code).toBe("TOOL_CARRIER_PROVISION_INVALID");
    }
    expect(snapshot(env)).toBe(before);
  });

  it("TCP09: owner confirm:true creates exactly one tool carrier BOT and the carrier is purity-clean (no persona/memory/prompt)", () => {
    const env = openEnv();
    const res = env.service.confirm({ confirm: true }, "human-42");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.created).toBe(true);
    expect(res.data.granted).toBe(true);
    expect(res.data.alreadyProvisioned).toBe(false);
    const bots = carrierBots(env);
    expect(bots).toHaveLength(1);
    expect(bots[0]!.name).toBe(CARRIER_ADMIN_BOT_NAME);
    expect(bots[0]!.kind).toBe("tool_carrier");
    expect(carrierPurityViolations(bots[0]!)).toEqual([]);
    expect(bots[0]!.isFlagship).toBe(false);
    expect(bots[0]!.personaRef).toBeNull();
    expect(bots[0]!.memoryScope).toBeNull();
  });

  it("TCP10: owner confirm:true adds exactly the fixed read-only preset grant with configured TTL", () => {
    const env = openEnv();
    const res = env.service.confirm({ confirm: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.grant).not.toBeNull();
    expect([...res.data.grant!.tools].sort()).toEqual(["project.summary", "system.health"]);
    expect([...res.data.grant!.scopes].sort()).toEqual(["project:read", "system:read"]);
    expect(res.data.grant!.expiresAt).toBe(env.clock.now() + TOOL_CARRIER_PROVISION_DEFAULT_GRANT_TTL_MS);
    const grants = env.storage.toolCarrier.listGrants({ ownerId: env.ownerId, brokerBotId: res.data.carrier.botId, includeRevoked: true });
    expect(grants).toHaveLength(1);
    expect(grants[0]!.tools).toEqual([...TOOL_CARRIER_PROVISION_PRESET.tools].sort());
    expect(grants[0]!.scopes).toEqual([...TOOL_CARRIER_PROVISION_PRESET.scopes].sort());
    expect(grants[0]!.version).toBe(1);
  });

  it("TCP11: a repeat confirm is idempotent — created:false / granted:false, no second carrier or grant", () => {
    const env = openEnv();
    env.service.confirm({ confirm: true });
    const botsAfterFirst = carrierBots(env).length;
    const grantsAfterFirst = countRows(env, "sf_tool_carrier_grants");
    const auditsAfterFirst = auditCount(env, "tool_carrier.provision");
    const res = env.service.confirm({ confirm: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.created).toBe(false);
    expect(res.data.granted).toBe(false);
    expect(res.data.alreadyProvisioned).toBe(true);
    expect(carrierBots(env).length).toBe(botsAfterFirst);
    expect(countRows(env, "sf_tool_carrier_grants")).toBe(grantsAfterFirst);
    expect(auditCount(env, "tool_carrier.provision")).toBe(auditsAfterFirst);
  });

  it("TCP12: an existing carrier is not duplicated; a missing preset grant is ensured once", () => {
    const env = openEnv();
    const pre = env.admin.provision();
    expect(pre.created).toBe(true);
    const res = env.service.confirm({ confirm: true });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.created).toBe(false);
    expect(res.data.granted).toBe(true);
    expect(carrierBots(env)).toHaveLength(1);
    expect(res.data.carrier.botId).toBe(pre.carrier.botId);
    expect(countRows(env, "sf_tool_carrier_grants")).toBe(1);
  });

  it("TCP13: the successful confirm appends an sf_audit row action=tool_carrier.provision (allow, owner, target bot)", () => {
    const env = openEnv();
    const res = env.service.confirm({ confirm: true }, "human-42");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.auditId).not.toBeNull();
    const row = db(env).prepare("SELECT * FROM sf_audit WHERE action = 'tool_carrier.provision' ORDER BY ts").get() as Record<string, unknown>;
    expect(row).toBeTruthy();
    expect(String(row.decision)).toBe("allow");
    expect(String(row.target_id)).toBe(res.data.carrier.botId);
    expect(String(row.target_kind)).toBe("tool_carrier");
    expect(String(row.actor_id)).toBe("human-42");
    expect(auditCount(env, "tool_carrier.provision")).toBe(1);
    expect(auditCount(env, "bot.create")).toBe(1);
  });

  it("TCP14: invalid confirm never writes any sf_audit row (zero side effects)", () => {
    const env = openEnv();
    env.service.confirm({ confirm: false });
    expect(auditCount(env, "tool_carrier.provision")).toBe(0);
    expect(auditCount(env, "bot.create")).toBe(0);
  });

  it("TCP15: two active carriers (conflict) → confirm refused as CONFLICT without changing state", () => {
    const env = openEnv();
    env.engine.createBot({ name: "carrier-one", kind: "tool_carrier", scopeKind: "org", scopeId: "org:default" }, env.ownerId);
    env.engine.createBot({ name: "carrier-two", kind: "tool_carrier", scopeKind: "org", scopeId: "org:default" }, env.ownerId);
    const before = snapshot(env);
    const res = env.service.confirm({ confirm: true });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe("TOOL_CARRIER_PROVISION_CONFLICT");
    expect(snapshot(env)).toBe(before);
  });
});

describe("tool-carrier-provision configurable gray gate", () => {
  it("TCP16: gray.enabled true without observation start / no audit blocks confirm (GRAY_GATE_BLOCKED, zero writes)", () => {
    const env = openEnv({ ok: true, config: { gray: { enabled: true, observationStartedAt: BASE_NOW }, grantTtlMs: 86_400_000 } });
    const before = snapshot(env);
    const preview = env.service.preview();
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.data.canProvision).toBe(false);
      expect(preview.data.reason).toBe("GRAY_GATE_BLOCKED");
      expect(preview.data.gray.enabled).toBe(true);
      expect(preview.data.gray.state).toBe("observing");
    }
    const res = env.service.confirm({ confirm: true });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("TOOL_CARRIER_PROVISION_GRAY_GATE_BLOCKED");
    expect(snapshot(env)).toBe(before);
  });

  it("TCP17: gray.enabled true with a passing evaluateGrayGate ledger lets confirm proceed (ready)", () => {
    const env = openEnv({ ok: true, config: { gray: { enabled: true, observationStartedAt: Date.parse("2026-12-20T00:00:00.000Z") }, grantTtlMs: 86_400_000 } });
    for (let i = 0; i < 50; i += 1) {
      env.storage.toolCarrier.appendAudit({
        auditId: `happy-audit-${i}`, grantId: "g1", grantVersion: 1, brokerBotId: "b1", ownerId: env.ownerId,
        companionId: env.ownerId, conversationId: "c1", turnId: "t1", requestId: `req-${i}`,
        tool: "system.health", toolKind: "read", scope: ["system:read"], decision: "success",
        code: "OK", argumentsDigest: null, occurredAt: "2026-12-22T00:00:00.000Z",
      });
    }
    const preview = env.service.preview();
    expect(preview.ok).toBe(true);
    if (preview.ok) expect(preview.data.gray.state).toBe("ready");
    const res = env.service.confirm({ confirm: true });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.data.created).toBe(true);
  });

  it("TCP18: invalid provisioning config fails closed (configError, canProvision false, confirm CONFIG_INVALID, zero writes)", () => {
    const env = openEnv({ ok: false, code: "TOOL_CARRIER_PROVISION_CONFIG_INVALID" });
    const before = snapshot(env);
    const preview = env.service.preview();
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.data.configError).toBe("TOOL_CARRIER_PROVISION_CONFIG_INVALID");
      expect(preview.data.canProvision).toBe(false);
      expect(preview.data.reason).toBe("CONFIG_INVALID");
    }
    const res = env.service.confirm({ confirm: true });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("TOOL_CARRIER_PROVISION_CONFIG_INVALID");
    expect(snapshot(env)).toBe(before);
  });

  it("TCP19: a config file on disk drives the gate and custom grantTtlMs (load path)", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-tool-carrier-provision-cfg-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    writeFileSync(join(dir, TOOL_CARRIER_PROVISION_CONFIG_FILENAME), JSON.stringify({ grantTtlMs: 3_600_000 }), "utf8");
    const loaded = loadToolCarrierProvisionConfig(dir);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.config.grantTtlMs).toBe(3_600_000);
  });
});

describe("tool-carrier-provision owner-only HTTP route", () => {
  it("TCP20: owner GET preview returns 200 with the canonical shape; non-owner and anonymous are 403 OWNER_REQUIRED with no data", async () => {
    const env = openEnv();
    const handler = panelFor(env.service);
    const ok = await api(handler, "GET");
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.data.state).toBe("absent");
    for (const peer of [PET_PEER, undefined]) {
      const denied = await invokePanel(handler, peer, "GET", PROVISION_PATH);
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe("OWNER_REQUIRED");
      expect(denied.body.data).toBeNull();
    }
  });

  it("TCP21: non-owner / anonymous POST confirm:true is 403 and writes nothing; only the owner can confirm", async () => {
    const env = openEnv();
    const handler = panelFor(env.service);
    const before = snapshot(env);
    for (const peer of [PET_PEER, undefined]) {
      const denied = await invokePanel(handler, peer, "POST", PROVISION_PATH, { confirm: true });
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe("OWNER_REQUIRED");
    }
    expect(snapshot(env)).toBe(before);
    const ok = await api(handler, "POST", { confirm: true });
    expect(ok.status).toBe(200);
    expect(ok.body.data.created).toBe(true);
    expect(carrierBots(env)).toHaveLength(1);
  });

  it("TCP22: owner POST without confirm is 400 CONFIRM_REQUIRED before service call; extra fields 400 INVALID; zero writes", async () => {
    const env = openEnv();
    const handler = panelFor(env.service);
    const before = snapshot(env);
    for (const body of [{}, { confirm: false }, { confirm: "true" }]) {
      const res = await api(handler, "POST", body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("TOOL_CARRIER_PROVISION_CONFIRM_REQUIRED");
    }
    for (const body of [{ confirm: true, actorId: "x" }, { confirm: true, ownerId: "x" }]) {
      const res = await api(handler, "POST", body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("TOOL_CARRIER_PROVISION_INVALID");
    }
    expect(snapshot(env)).toBe(before);
  });

  it("TCP23: route is unavailable (503) when the host has no provisioning service wired", async () => {
    const handler = panelFor(undefined);
    const res = await api(handler, "GET");
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe("TOOL_CARRIER_PROVISION_UNAVAILABLE");
  });

  it("TCP24: owner POST confirm:true over the route returns the confirm payload and leaves one carrier + one grant", async () => {
    const env = openEnv();
    const handler = panelFor(env.service);
    const res = await api(handler, "POST", { confirm: true });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.created).toBe(true);
    expect(res.body.data.granted).toBe(true);
    expect(res.body.data.carrier.name).toBe(CARRIER_ADMIN_BOT_NAME);
    expect(carrierBots(env)).toHaveLength(1);
    expect(countRows(env, "sf_tool_carrier_grants")).toBe(1);
    const again = await api(handler, "POST", { confirm: true });
    expect(again.status).toBe(200);
    expect(again.body.data.created).toBe(false);
    expect(carrierBots(env)).toHaveLength(1);
  });
});

describe("tool-carrier-provision host wiring (applyForTest)", () => {
  it("TCP25: the host runtime always constructs the provisioning service and exposes the owner route end-to-end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-tool-carrier-provision-host-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const hostCtx = {
      on(): () => void { return () => {}; },
      get(): unknown { return undefined; },
      logger: { info() {}, warn() {}, error() {} },
    };
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(hostCtx as never, { dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false });
      expect(handle.toolCarrierProvisionService).toBeDefined();
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", PROVISION_PATH);
      expect(res.status).toBe(200);
      expect(res.body.data.state).toBe("absent");
      const confirm = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", PROVISION_PATH, { confirm: true });
      expect(confirm.status).toBe(200);
      expect(confirm.body.data.created).toBe(true);
      const bots = handle.engine.listBots();
      expect(bots.ok).toBe(true);
      if (bots.ok) expect(bots.data.filter((b) => b.kind === "tool_carrier")).toHaveLength(1);
    } finally {
      handle?.dispose();
    }
  });

  it("TCP26: host wiring reads tool-carrier-provision.json from dataDir (gray enabled blocks without a gate ledger)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-tool-carrier-provision-hostcfg-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    writeFileSync(join(dir, TOOL_CARRIER_PROVISION_CONFIG_FILENAME), JSON.stringify({
      gray: { enabled: true, observationStartedAt: "2026-12-22T00:00:00.000Z" },
    }), "utf8");
    const hostCtx = {
      on(): () => void { return () => {}; },
      get(): unknown { return undefined; },
      logger: { info() {}, warn() {}, error() {} },
    };
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(hostCtx as never, { dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false });
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", PROVISION_PATH);
      expect(res.status).toBe(200);
      expect(res.body.data.canProvision).toBe(false);
      expect(res.body.data.reason).toBe("GRAY_GATE_BLOCKED");
      const confirm = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", PROVISION_PATH, { confirm: true });
      expect(confirm.status).toBe(409);
      expect(confirm.body.error.code).toBe("TOOL_CARRIER_PROVISION_GRAY_GATE_BLOCKED");
    } finally {
      handle?.dispose();
    }
  });
});
