/**
 * Phase II P3 owner tool-capability API tests: real temporary SQLite + real registry store —
 * service (no mocks), real panel HTTP handler with fake owner/pet peers. Fixtures register
 * test-only manifests through the trusted host store entrypoint; nothing here is production
 * registration, discovery, grants or execution.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompanionCapabilityRegistryStore } from "../src/storage/companion-capability-registry-store.ts";
import {
  CompanionToolCapabilitiesService,
  companionCapabilityErrorMessage,
  type CompanionToolCapabilitiesSnapshot,
} from "../src/app/companion-tool-capabilities-service.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
} from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import type { DomainResult } from "../src/domain/types.ts";
import type {
  CompanionCapabilityManifest,
  RegisterCompanionCapabilityInput,
} from "../src/domain/companion-capability-registry.ts";

const OWNER = "owner";
const P = "/superfish/api/companion/tool-capabilities";
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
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

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-cap-owner-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function makeClock(start = "2026-12-21T00:00:00.000Z") {
  let ms = Date.parse(start);
  return {
    now: () => new Date(ms).toISOString(),
    advanceSeconds(seconds: number): void { ms += seconds * 1000; },
    nowMs: () => ms,
  };
}
type Clock = ReturnType<typeof makeClock>;

interface Fixture {
  readonly db: SqlDatabase;
  readonly clock: Clock;
  readonly store: CompanionCapabilityRegistryStore;
  readonly service: CompanionToolCapabilitiesService;
  readonly handler: PanelRequestHandler;
}

function panelFor(service: CompanionToolCapabilitiesService | undefined, allowLocal = false): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    ...(service ? { companionToolCapabilitiesService: service } : {}),
    allowUnauthenticatedLocalOwner: allowLocal,
  } as never);
}

function openFixture(tag = "svc"): Fixture {
  const dir = tempDir(tag);
  const db = openSqlite(join(dir, "control.sqlite"));
  cleanups.push(() => db.close());
  const clock = makeClock();
  const store = new CompanionCapabilityRegistryStore(db, { ownerId: OWNER, now: clock.now });
  const service = new CompanionToolCapabilitiesService(store);
  return { db, clock, store, service, handler: panelFor(service, false) };
}

function okData<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function rowCount(f: Fixture, table: string): number {
  const row = f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get();
  return Number(row?.n ?? 0);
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
  extraHeaders: Record<string, string> = {},
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = {
    method,
    url,
    headers: { ...extraHeaders },
    ...(body !== undefined ? { body } : {}),
  } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
      return this;
    },
    setHeader(key: string, value: unknown) {
      result.headers[key.toLowerCase()] = String(value);
    },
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
  f: Fixture,
  method: string,
  path: string,
  body?: unknown,
  peer: WebServerPeerLike | undefined = OWNER_PEER,
  headers: Record<string, string> = {},
): Promise<PanelResponse> {
  return invokePanel(f.handler, peer, method, `${P}${path}`, body, headers);
}

/** Test-only host fixture registration (trusted store entrypoint; does not exercise any tool). */
function registerCap(f: Fixture, overrides: Partial<RegisterCompanionCapabilityInput> = {}): CompanionCapabilityManifest {
  f.clock.advanceSeconds(1);
  const result = f.store.registerCapability({
    sourceId: "fixture.read",
    toolName: "list_notes",
    displayName: "只读笔记",
    description: "读取示例笔记（测试夹具，不是可用工具）",
    source: "plugin",
    sourceRef: "fixture://read",
    riskClass: "read",
    effectKind: "none_read",
    idempotent: true,
    toolProvider: "host_gateway",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    productionReady: true,
    enabled: true,
    ...overrides,
  });
  if (!result.ok) throw new Error(`fixture register failed: ${result.code}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function registerRisk(f: Fixture, tag: string, riskClass: RegisterCompanionCapabilityInput["riskClass"], effectKind: RegisterCompanionCapabilityInput["effectKind"], idempotent: boolean): CompanionCapabilityManifest {
  return registerCap(f, {
    sourceId: `fixture.${tag}`,
    toolName: `${tag}_op`,
    displayName: `${tag} 测试能力`,
    sourceRef: `fixture://${tag}`,
    riskClass,
    effectKind,
    idempotent,
  });
}

function okHeaders(res: PanelResponse): void {
  expect(res.headers["cache-control"]).toContain("no-store");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
}

// ── GET snapshot ─────────────────────────────────────────────────────────────────────────────
describe("GET /companion/tool-capabilities — safe snapshot", () => {
  it("R01: fresh owner GET returns empty capabilities, limits, no-store/nosniff and no private fields", async () => {
    const f = openFixture("empty");
    const res = await api(f, "GET", "");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    okHeaders(res);
    const snap = res.body.data as CompanionToolCapabilitiesSnapshot;
    expect(snap.capabilities).toEqual([]);
    expect(snap.limits).toEqual({
      maxScopes: 32, scopeMaxChars: 128, maxCallsPerWindow: 1000, windowSecondsMax: 86400,
      noteMaxChars: 500, pageDefaultLimit: 20, pageMaxLimit: 50,
    });
    expect(res.text).not.toMatch(/ownerId|configuredById|inputSchema|actor|token_hash/);
    expect(rowCount(f, "sf_companion_capability_registry")).toBe(0);
    expect(rowCount(f, "sf_companion_capability_owner_configs")).toBe(0);
    expect(rowCount(f, "sf_companion_capability_audit")).toBe(0);
  });

  it("R02: seeded manifests map to safe DTOs only (no raw inputSchema / digests / owner binding)", async () => {
    const f = openFixture("list");
    const read = registerCap(f);
    const write = registerCap(f, {
      sourceId: "fixture.write", toolName: "update_note", displayName: "写入笔记", description: "改写示例笔记（测试夹具）",
      source: "mcp", sourceRef: "fixture://write", riskClass: "write", effectKind: "local_write", idempotent: false,
    });
    const res = await api(f, "GET", "");
    expect(res.status).toBe(200);
    okHeaders(res);
    const caps = res.body.data.capabilities as any[];
    expect(caps.map((c) => c.id)).toEqual([read.id, write.id]);
    expect(Object.keys(caps[0]).sort()).toEqual([
      "description", "displayName", "effectKind", "id", "idempotent", "manifestEnabled", "ownerConfig",
      "productionReady", "registeredAt", "riskClass", "riskFloor", "source", "sourceRef", "stableKey",
      "updatedAt",
    ]);
    expect(caps[0]).toMatchObject({
      id: read.id, stableKey: "fixture.read:list_notes", displayName: "只读笔记",
      description: "读取示例笔记（测试夹具，不是可用工具）", source: "plugin", sourceRef: "fixture://read",
      riskClass: "read", effectKind: "none_read", idempotent: true, productionReady: true,
      manifestEnabled: true, riskFloor: "auto_allowed_candidate", ownerConfig: null,
    });
    expect(caps[1]).toMatchObject({
      stableKey: "fixture.write:update_note", source: "mcp", riskClass: "write", effectKind: "local_write",
      idempotent: false, riskFloor: "owner_confirm", ownerConfig: null,
    });
    expect(res.text).not.toContain("inputSchema");
    expect(res.text).not.toContain("input_schema");
    expect(res.text).not.toContain("properties");
    expect(res.text).not.toContain("required");
    expect(res.text).not.toContain("ownerId");
    expect(res.text).not.toContain("configuredById");
    expect(res.text).not.toContain("toolProvider");
  });

  it("R16: configuring minimal fields applies store defaults (allowAuto false, empty scopes, no budget/expiry/note)", async () => {
    const f = openFixture("defaults");
    const cap = registerCap(f);
    const res = await api(f, "POST", "/owner/configure", { capabilityId: cap.id, enabled: true, expectedConfigVersion: 0 });
    expect(res.status).toBe(200);
    okHeaders(res);
    expect(res.body.data.ownerConfig).toMatchObject({
      capabilityId: cap.id, configVersion: 1, enabled: true, allowAuto: false, allowedScopes: [],
      budget: null, expiresAt: null, note: null, configuredBy: "owner",
    });
    const listed = await api(f, "GET", "");
    expect(listed.body.data.capabilities[0].ownerConfig.configVersion).toBe(1);
    expect(res.text).not.toContain("ownerId");
    expect(res.text).not.toContain("configuredById");
  });
});

// ── POST owner/configure ─────────────────────────────────────────────────────────────────────
describe("POST /companion/tool-capabilities/owner/configure", () => {
  it("R03: owner enables a read capability with allowAuto, explicit scopes, budget, future expiry and note", async () => {
    const f = openFixture("enable");
    const cap = registerCap(f);
    const expiry = "2026-12-22T00:00:00.000Z";
    const res = await api(f, "POST", "/owner/configure", {
      capabilityId: cap.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read", "notes:list"],
      budget: { maxCallsPerWindow: 7, windowSeconds: 60 }, expiresAt: expiry, note: "允许只读笔记查询",
      expectedConfigVersion: 0,
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    okHeaders(res);
    const data = res.body.data;
    expect(data.ownerConfig).toMatchObject({
      capabilityId: cap.id, configVersion: 1, enabled: true, allowAuto: true,
      allowedScopes: ["notes:read", "notes:list"], budget: { maxCallsPerWindow: 7, windowSeconds: 60 },
      expiresAt: expiry, note: "允许只读笔记查询", configuredBy: "owner",
    });
    expect(data.ownerConfig.configuredAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(data.ownerConfig.updatedAt).toBe(data.ownerConfig.configuredAt);
    expect(data.capability.id).toBe(cap.id);
    expect(data.capability.ownerConfig).toEqual(data.ownerConfig);
    expect(rowCount(f, "sf_companion_capability_owner_configs")).toBe(1);
    expect(rowCount(f, "sf_companion_capability_audit")).toBe(2);
    expect(res.text).not.toContain("ownerId");
    expect(res.text).not.toContain("configuredById");
    expect(res.text).not.toMatch(/token|secret|grant/i);

    const listed = await api(f, "GET", "");
    expect(listed.body.data.capabilities[0].ownerConfig).toEqual(data.ownerConfig);
  });

  it("R04: disabling appends a new version and immediately revokes the policy (history is retained)", async () => {
    const f = openFixture("revoke");
    const cap = registerCap(f);
    const enabled = await api(f, "POST", "/owner/configure", {
      capabilityId: cap.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], expectedConfigVersion: 0,
    });
    expect(enabled.status).toBe(200);
    f.clock.advanceSeconds(1);
    const disabled = await api(f, "POST", "/owner/configure", {
      capabilityId: cap.id, enabled: false, expectedConfigVersion: 1,
    });
    expect(disabled.status).toBe(200);
    expect(disabled.body.data.ownerConfig).toMatchObject({
      configVersion: 2, enabled: false, allowAuto: false, allowedScopes: [],
    });
    expect(rowCount(f, "sf_companion_capability_owner_configs")).toBe(2);
    expect(rowCount(f, "sf_companion_capability_audit")).toBe(3);
    const decision = f.store.resolveCapabilityPolicy(cap.id, { scope: "notes:read" });
    expect(decision).toMatchObject({ outcome: "deny", reasonCode: "DISABLED", autoAllowed: false, approvalRequired: true, configVersion: 2 });
    const history = await api(f, "GET", `/history?capabilityId=${cap.id}`);
    expect(history.status).toBe(200);
    expect(history.body.data.items.map((i: any) => i.configVersion)).toEqual([2, 1]);
    expect(history.body.data.items[1].allowedScopes).toEqual(["notes:read"]);
  });

  it("R05: write / egress / execute / destructive / non-eligible read reject allowAuto=true with fixed message and zero write", async () => {
    const f = openFixture("ceiling");
    const cases: Array<[string, CompanionCapabilityManifest["riskClass"], CompanionCapabilityManifest["effectKind"], boolean]> = [
      ["write", "write", "local_write", false],
      ["egress", "egress", "external_write", false],
      ["execute", "execute", "local_exec", false],
      ["destructive", "destructive", "local_write", false],
      ["read_non_idempotent", "read", "none_read", false],
      ["read_network", "read", "network", true],
    ];
    const caps: CompanionCapabilityManifest[] = [];
    for (const [tag, riskClass, effectKind, idempotent] of cases) caps.push(registerRisk(f, tag, riskClass, effectKind, idempotent));
    const auditBefore = rowCount(f, "sf_companion_capability_audit");
    for (const cap of caps) {
      const res = await api(f, "POST", "/owner/configure", {
        capabilityId: cap.id, enabled: true, allowAuto: true, allowedScopes: ["fixture:scope"], expectedConfigVersion: 0,
      });
      expect(res.status).toBe(403);
      expect(res.body.ok).toBe(false);
      expect(res.body.error).toEqual({
        code: "CAPABILITY_RISK_CEILING",
        message: "该能力的风险下限不允许自动放行，每次都需要主人确认。",
      });
      okHeaders(res);
      expect(res.text).not.toMatch(/read \+ idempotent|none_read|detail/);
    }
    expect(rowCount(f, "sf_companion_capability_owner_configs")).toBe(0);
    expect(rowCount(f, "sf_companion_capability_audit")).toBe(auditBefore);
    for (const cap of caps) expect(f.store.getOwnerConfig(cap.id)).toBeNull();
    const listed = await api(f, "GET", "");
    expect(listed.body.data.capabilities.every((c: any) => c.ownerConfig === null)).toBe(true);
  });

  it("R06: read + idempotent + none_read allowAuto is accepted as a policy candidate only (exact scope still gates)", async () => {
    const f = openFixture("auto");
    const cap = registerCap(f);
    const res = await api(f, "POST", "/owner/configure", {
      capabilityId: cap.id, enabled: true, allowAuto: true, allowedScopes: ["notes:read"], expectedConfigVersion: 0,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.ownerConfig.allowAuto).toBe(true);
    const allowed = f.store.resolveCapabilityPolicy(cap.id, { scope: "notes:read" });
    expect(allowed).toMatchObject({
      outcome: "auto_allowed", autoAllowed: true, approvalRequired: false, reasonCode: "AUTO_ALLOWED",
      allowedScopes: ["notes:read"], budget: null,
    });
    const mismatch = f.store.resolveCapabilityPolicy(cap.id, { scope: "notes:write" });
    expect(mismatch).toMatchObject({ outcome: "deny", autoAllowed: false, approvalRequired: true, reasonCode: "SCOPE_DENIED" });
    const empty = f.store.resolveCapabilityPolicy(cap.id, {});
    expect(empty.outcome).toBe("deny");
    // Only owner policy rows were written; no executor/grant/call counter exists in this slice.
    expect(rowCount(f, "sf_companion_capability_owner_configs")).toBe(1);
    expect(rowCount(f, "sf_companion_capability_audit")).toBe(2);
  });

  it("R07: stale expectedConfigVersion conflicts with 409 and zero write; retry with current version succeeds", async () => {
    const f = openFixture("cas");
    const cap = registerCap(f);
    const before = await api(f, "POST", "/owner/configure", {
      capabilityId: cap.id, enabled: true, allowedScopes: ["notes:read"], expectedConfigVersion: 0,
    });
    expect(before.status).toBe(200);
    const configs = rowCount(f, "sf_companion_capability_owner_configs");
    const audit = rowCount(f, "sf_companion_capability_audit");
    const stale = await api(f, "POST", "/owner/configure", {
      capabilityId: cap.id, enabled: false, expectedConfigVersion: 0,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toEqual({
      code: "CAPABILITY_CONFLICT", message: "配置版本已变化，请刷新后重试。",
    });
    okHeaders(stale);
    expect(rowCount(f, "sf_companion_capability_owner_configs")).toBe(configs);
    expect(rowCount(f, "sf_companion_capability_audit")).toBe(audit);
    expect(f.store.getOwnerConfig(cap.id)?.configVersion).toBe(1);
    const retry = await api(f, "POST", "/owner/configure", {
      capabilityId: cap.id, enabled: true, allowAuto: false, allowedScopes: ["notes:write"], expectedConfigVersion: 1,
    });
    expect(retry.status).toBe(200);
    expect(retry.body.data.ownerConfig.configVersion).toBe(2);
    expect(retry.body.data.ownerConfig.allowedScopes).toEqual(["notes:write"]);
    // A first configuration claiming a future version is also a conflict with zero write.
    const fresh = registerCap(f, { sourceId: "fixture.second", toolName: "second_op", displayName: "第二个能力" });
    const auditTwo = rowCount(f, "sf_companion_capability_audit");
    const wrong = await api(f, "POST", "/owner/configure", {
      capabilityId: fresh.id, enabled: true, expectedConfigVersion: 3,
    });
    expect(wrong.status).toBe(409);
    expect(f.store.getOwnerConfig(fresh.id)).toBeNull();
    expect(rowCount(f, "sf_companion_capability_audit")).toBe(auditTwo);
  });

  it("R08: unknown keys, forged identity/risk/version fields and bad types are 400 with zero write and fixed message", async () => {
    const f = openFixture("invalid");
    const cap = registerCap(f);
    const base = { capabilityId: cap.id, enabled: true, expectedConfigVersion: 0 };
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["unknown key", { ...base, foo: 1 }, "CAPABILITY_INVALID"],
      ["forged actor", { ...base, actor: "owner" }, "CAPABILITY_FORBIDDEN"],
      ["forged ownerId", { ...base, ownerId: "intruder" }, "CAPABILITY_FORBIDDEN"],
      ["forged riskFloor", { ...base, riskFloor: "auto_allowed_candidate" }, "CAPABILITY_FORBIDDEN"],
      ["forged riskClass", { ...base, riskClass: "read" }, "CAPABILITY_FORBIDDEN"],
      ["forged configVersion", { ...base, configVersion: 99 }, "CAPABILITY_FORBIDDEN"],
      ["forged approvedBy", { ...base, approvedBy: "human" }, "CAPABILITY_FORBIDDEN"],
      ["forged now", { ...base, now: "2026-12-21T00:00:00.000Z" }, "CAPABILITY_FORBIDDEN"],
      ["enabled string", { ...base, enabled: "true" }, "CAPABILITY_INVALID"],
      ["allowAuto string", { ...base, allowAuto: "yes" }, "CAPABILITY_INVALID"],
      ["scopes string", { ...base, allowedScopes: "notes:read" }, "CAPABILITY_INVALID"],
      ["scope wildcard", { ...base, allowedScopes: ["notes:*"] }, "CAPABILITY_INVALID"],
      ["scope duplicate", { ...base, allowedScopes: ["notes:read", "notes:read"] }, "CAPABILITY_INVALID"],
      ["budget zero", { ...base, budget: { maxCallsPerWindow: 0, windowSeconds: 60 } }, "CAPABILITY_INVALID"],
      ["budget extra key", { ...base, budget: { maxCallsPerWindow: 5, windowSeconds: 60, extra: 1 } }, "CAPABILITY_INVALID"],
      ["expiresAt malformed", { ...base, expiresAt: "not-a-date" }, "CAPABILITY_INVALID"],
      ["expiresAt past", { ...base, expiresAt: "2020-01-01T00:00:00.000Z" }, "CAPABILITY_INVALID"],
      ["note too long", { ...base, note: "x".repeat(501) }, "CAPABILITY_INVALID"],
      ["missing enabled", { capabilityId: cap.id, expectedConfigVersion: 0 }, "CAPABILITY_INVALID"],
      ["missing capabilityId", { enabled: true, expectedConfigVersion: 0 }, "CAPABILITY_INVALID"],
    ];
    const configs = rowCount(f, "sf_companion_capability_owner_configs");
    const audit = rowCount(f, "sf_companion_capability_audit");
    for (const [label, body, code] of cases) {
      const res = await api(f, "POST", "/owner/configure", body);
      expect(res.status, label).toBe(400);
      expect(res.body.error.code, label).toBe(code);
      expect(res.body.error.message, label).toBe(companionCapabilityErrorMessage(code));
      okHeaders(res);
    }
    expect(rowCount(f, "sf_companion_capability_owner_configs")).toBe(configs);
    expect(rowCount(f, "sf_companion_capability_audit")).toBe(audit);
    expect(f.store.getOwnerConfig(cap.id)).toBeNull();
  });

  it("R09: configuring an unregistered capability is 404 CAPABILITY_NOT_FOUND with zero write", async () => {
    const f = openFixture("unknown");
    const audit = rowCount(f, "sf_companion_capability_audit");
    const res = await api(f, "POST", "/owner/configure", {
      capabilityId: "cp_unknown_fixture", enabled: true, expectedConfigVersion: 0,
    });
    expect(res.status).toBe(404);
    expect(res.body.error).toEqual({ code: "CAPABILITY_NOT_FOUND", message: "没有找到这个工具能力。" });
    okHeaders(res);
    expect(rowCount(f, "sf_companion_capability_owner_configs")).toBe(0);
    expect(rowCount(f, "sf_companion_capability_audit")).toBe(audit);
  });
});

// ── history / audit ──────────────────────────────────────────────────────────────────────────
describe("GET /companion/tool-capabilities/history and /audit", () => {
  it("R12: history and audit paginate newest-first with strict 1..50 limits, filters and no token/private fields", async () => {
    const f = openFixture("pages");
    const first = registerCap(f);
    for (const [version, enabled, note] of [[1, true, "第一次"], [2, false, "停用"], [3, true, "重新启用"]] as const) {
      f.clock.advanceSeconds(1);
      const res = await api(f, "POST", "/owner/configure", {
        capabilityId: first.id, enabled, allowedScopes: enabled ? ["notes:read"] : [], note,
        expectedConfigVersion: version - 1,
      });
      expect(res.status).toBe(200);
    }
    const second = registerCap(f, { sourceId: "fixture.second", toolName: "second_op", displayName: "第二个能力" });
    expect(second.id).not.toBe(first.id);

    const page1 = await api(f, "GET", `/history?capabilityId=${first.id}&limit=2&offset=0`);
    expect(page1.status).toBe(200);
    okHeaders(page1);
    expect(page1.body.data).toMatchObject({ capabilityId: first.id, limit: 2, offset: 0, hasMore: true });
    expect(page1.body.data.items.map((i: any) => i.configVersion)).toEqual([3, 2]);
    expect(Object.keys(page1.body.data.items[0]).sort()).toEqual([
      "allowAuto", "allowedScopes", "budget", "capabilityId", "configVersion", "configuredAt", "configuredBy",
      "enabled", "expiresAt", "note", "updatedAt",
    ]);
    expect(page1.body.data.items[0]).toMatchObject({ enabled: true, note: "重新启用", allowedScopes: ["notes:read"] });
    expect(page1.text).not.toContain("ownerId");
    expect(page1.text).not.toContain("configuredById");
    expect(page1.text).not.toMatch(/token|secret|grant/i);

    const page2 = await api(f, "GET", `/history?capabilityId=${first.id}&limit=2&offset=2`);
    expect(page2.body.data.items.map((i: any) => i.configVersion)).toEqual([1]);
    expect(page2.body.data.hasMore).toBe(false);

    const defaultPage = await api(f, "GET", `/history?capabilityId=${first.id}&limit=50`);
    expect(defaultPage.status).toBe(200);
    expect(defaultPage.body.data.items.map((i: any) => i.configVersion)).toEqual([3, 2, 1]);

    const audit1 = await api(f, "GET", `/audit?capabilityId=${first.id}&limit=2&offset=0`);
    expect(audit1.status).toBe(200);
    okHeaders(audit1);
    expect(audit1.body.data).toMatchObject({ capabilityId: first.id, limit: 2, offset: 0, hasMore: true });
    expect(audit1.body.data.items.map((i: any) => [i.action, i.configVersion])).toEqual([["configure", 3], ["configure", 2]]);
    expect(Object.keys(audit1.body.data.items[0]).sort()).toEqual([
      "action", "actor", "configVersion", "created_at", "id", "reason", "targetId",
    ]);
    expect(audit1.body.data.items[0]).toMatchObject({
      actor: { kind: "owner", id: OWNER }, action: "configure", targetId: first.id, configVersion: 3, reason: "重新启用",
    });

    const audit2 = await api(f, "GET", `/audit?capabilityId=${first.id}&limit=2&offset=2`);
    expect(audit2.body.data.items.map((i: any) => [i.action, i.configVersion])).toEqual([["configure", 1], ["register", 1]]);
    expect(audit2.body.data.hasMore).toBe(false);
    expect(audit2.body.data.items[1]).toMatchObject({ actor: { kind: "host", id: "registry" }, reason: null });

    const global = await api(f, "GET", "/audit?limit=2");
    expect(global.status).toBe(200);
    expect(global.body.data.capabilityId).toBeNull();
    expect(global.body.data.items.map((i: any) => i.targetId)).toEqual([second.id, first.id]);
    expect(global.body.data.hasMore).toBe(true);
    for (const page of [audit1, audit2, global]) {
      expect(page.text).not.toMatch(/token|token_hash|secret/i);
      expect(page.text).not.toContain("ownerId");
      expect(page.text).not.toContain("configuredById");
    }
  });

  it("R12b: query validation is strict (missing/extra keys, duplicates, non-integer/out-of-range paging, bad capabilityId)", async () => {
    const f = openFixture("query");
    const cap = registerCap(f);
    const bad = [
      "/history",
      "/history?capabilityId=not-an-id",
      "/history?capabilityId=cp_a&capabilityId=cp_b",
      `/history?capabilityId=${cap.id}&limit=0`,
      `/history?capabilityId=${cap.id}&limit=51`,
      `/history?capabilityId=${cap.id}&limit=abc`,
      `/history?capabilityId=${cap.id}&limit=1.5`,
      `/history?capabilityId=${cap.id}&offset=-1`,
      `/history?capabilityId=${cap.id}&foo=1`,
      `/history?capabilityId=${cap.id}&limit=1&limit=2`,
      `/audit?capabilityId=bad%20id`,
      "/audit?limit=51",
      "/audit?offset=zzz",
      "/audit?limit=1&limit=2",
    ];
    for (const path of bad) {
      const res = await api(f, "GET", path);
      expect(res.status, path).toBe(400);
      expect(res.body.error.code, path).toBe("CAPABILITY_INVALID");
      okHeaders(res);
    }
    const okMax = await api(f, "GET", `/history?capabilityId=${cap.id}&limit=50`);
    expect(okMax.status).toBe(200);
    const okAudit = await api(f, "GET", "/audit?limit=50&offset=0");
    expect(okAudit.status).toBe(200);
    expect(okAudit.body.data.items).toHaveLength(1);
  });
});

// ── auth / disabled / error safety ──────────────────────────────────────────────────────────
describe("tool-capability routes — auth, disabled runtime and error safety", () => {
  it("R10: no owner (anonymous cookies, pairing bearer, pet peer) is 403 with zero write", async () => {
    const f = openFixture("auth");
    const cap = registerCap(f);
    const audit = rowCount(f, "sf_companion_capability_audit");
    const payload = { capabilityId: cap.id, enabled: true, expectedConfigVersion: 0 };

    const anonGet = await invokePanel(f.handler, undefined, "GET", P);
    expect(anonGet.status).toBe(403);
    expect(anonGet.body.error.code).toBe("OWNER_REQUIRED");
    const anonPost = await invokePanel(f.handler, undefined, "POST", `${P}/owner/configure`, payload);
    expect(anonPost.status).toBe(403);
    const bearerOnly = await invokePanel(f.handler, undefined, "POST", `${P}/owner/configure`, payload, {
      authorization: "Bearer sf_pairing_secret_token_123",
    });
    expect(bearerOnly.status).toBe(403);
    expect(bearerOnly.text).not.toContain("sf_pairing_secret_token_123");
    const petGet = await api(f, "GET", "", undefined, PET_PEER);
    expect(petGet.status).toBe(403);
    expect(petGet.body.error.code).toBe("OWNER_REQUIRED");
    const petPost = await api(f, "POST", "/owner/configure", payload, PET_PEER, {
      authorization: "Bearer sf_pairing_secret_token_123",
    });
    expect(petPost.status).toBe(403);
    expect(petPost.text).not.toContain("sf_pairing_secret_token_123");
    expect(rowCount(f, "sf_companion_capability_owner_configs")).toBe(0);
    expect(rowCount(f, "sf_companion_capability_audit")).toBe(audit);
    expect(f.store.getOwnerConfig(cap.id)).toBeNull();
  });

  it("R11: owner routes return 404 COMPANION_CAPABILITY_DISABLED when the runtime is not wired (all methods)", async () => {
    const handler = panelFor(undefined);
    for (const [method, path, body] of [
      ["GET", "", undefined],
      ["GET", "/history?capabilityId=cp_fixture", undefined],
      ["GET", "/audit", undefined],
      ["POST", "/owner/configure", { capabilityId: "cp_fixture", enabled: true }],
    ] as const) {
      const res = await invokePanel(handler, OWNER_PEER, method, `${P}${path}`, body);
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.body.error).toEqual({ code: "COMPANION_CAPABILITY_DISABLED", message: "工具能力配置未启用。" });
      okHeaders(res);
    }
  });

  it("R13: unexpected store failures map to a fixed 500 body and never leak raw SQL/token text", async () => {
    const secret = "SQLITE_ERROR secret_token_abc";
    const failing = {
      listOwnerConfigs() { throw new Error(secret); },
      listCapabilities() { throw new Error(secret); },
      configureCapabilityOwner() { throw new Error(secret); },
    } as unknown as CompanionCapabilityRegistryStore;
    const handler = panelFor(new CompanionToolCapabilitiesService(failing));
    const get = await invokePanel(handler, OWNER_PEER, "GET", P);
    expect(get.status).toBe(500);
    expect(get.body.error).toEqual({
      code: "CAPABILITY_STORAGE_FAILED", message: "工具能力配置保存失败，未写入。",
    });
    expect(get.text).not.toContain(secret);
    expect(get.text).not.toContain("SQLITE");
    okHeaders(get);
    const post = await invokePanel(handler, OWNER_PEER, "POST", `${P}/owner/configure`, {
      capabilityId: "cp_fixture", enabled: true,
    });
    expect(post.status).toBe(500);
    expect(post.text).not.toContain(secret);
    expect(post.body.error.code).toBe("CAPABILITY_STORAGE_FAILED");
  });
});
