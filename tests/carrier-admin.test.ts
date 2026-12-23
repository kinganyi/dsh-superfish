import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DesktopPresenceExporter } from "../src/host/desktop-presence.ts";
import {
  CARRIER_ADMIN_BOT_NAME,
  createCarrierAdminService,
  parseCarrierAdminGrantRequest,
  parseCarrierAdminInvokeRequest,
  parseCarrierAdminRevokeRequest,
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

interface DbLike {
  prepare(sql: string): {
    all(...params: unknown[]): Array<Record<string, unknown>>;
    get(...params: unknown[]): unknown;
  };
}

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

function db(env: Env): DbLike {
  return env.storage.controlDb as unknown as DbLike;
}

function countRows(env: Env, table: string, where = "1=1", params: unknown[] = []): number {
  const row = db(env).prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`).get(...params) as { c: number };
  return Number(row.c);
}

/** Full control-DB content fingerprint: any insert/update/delete in any table changes it. */
function fingerprint(dbLike: DbLike): Record<string, string> {
  const tables = dbLike
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ name: string }>;
  const out: Record<string, string> = {};
  for (const { name } of tables) {
    const rows = dbLike.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all();
    out[name] = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
  }
  return out;
}

type Auth = string | null | undefined;

async function api(
  target: { baseUrl: string; token?: string },
  method: string,
  path: string,
  options: { body?: unknown; auth?: Auth } = {},
): Promise<{ status: number; json: Record<string, any>; text: string }> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (options.auth !== null) headers.Authorization = `Bearer ${options.auth ?? target.token ?? ""}`;
  let body: string | undefined;
  if (options.body !== undefined) {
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
    /* HEAD responses and the like have no JSON body */
  }
  return { status: response.status, json, text };
}

let presenceSeq = 0;
async function startPresence(
  env: Env,
  extra: Record<string, unknown> = {},
): Promise<{ exporter: DesktopPresenceExporter; baseUrl: string; token: string }> {
  presenceSeq += 1;
  const exporter = new DesktopPresenceExporter({
    stateDirectory: join(env.dir, `presence-${presenceSeq}`),
    port: 0,
    now: env.clock.now,
    pollIntervalMs: 60_000,
    feed: () => ({ attention: [], commitments: [] }),
    ...extra,
  } as never);
  cleanups.push(() => exporter.stop());
  const address = await exporter.start();
  const pairing = JSON.parse(readFileSync(exporter.pairingFile, "utf8")) as { token: string; baseUrl: string };
  expect(pairing.baseUrl).toBe(address.baseUrl);
  return { exporter, baseUrl: address.baseUrl, token: pairing.token };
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

function legacyCarrierAdminSpy(): { calls: string[]; admin: Record<string, (...args: unknown[]) => never> } {
  const calls: string[] = [];
  const method = (name: string) => (..._args: unknown[]): never => {
    calls.push(name);
    throw new Error(`legacy carrierAdmin callback ${name} must never be reached`);
  };
  return {
    calls,
    admin: { status: method("status"), provision: method("provision"), grant: method("grant"), revoke: method("revoke"), invoke: method("invoke") },
  };
}

const CARRIER_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ["GET", "/v1/carrier/status"],
  ["POST", "/v1/carrier/status"],
  ["POST", "/v1/carrier/provision"],
  ["GET", "/v1/carrier/provision"],
  ["PUT", "/v1/carrier/provision"],
  ["POST", "/v1/carrier/grant"],
  ["GET", "/v1/carrier/grant"],
  ["DELETE", "/v1/carrier/grant"],
  ["POST", "/v1/carrier/revoke"],
  ["PUT", "/v1/carrier/revoke"],
  ["POST", "/v1/carrier/invoke"],
  ["GET", "/v1/carrier/invoke"],
  ["PATCH", "/v1/carrier/invoke"],
  ["GET", "/v1/carrier/audit"],
  ["POST", "/v1/carrier/issueToken"],
  ["GET", "/v1/carrier"],
  ["GET", "/v1/carrier/status/extra"],
  ["HEAD", "/v1/carrier/status"],
  ["OPTIONS", "/v1/carrier/status"],
];

describe("Gate0: desktop pairing server exposes no tool-carrier administration surface", () => {
  it("rejects every carrier path and method with 404 for valid/missing/wrong Bearer, ignores a legacy carrierAdmin option, and touches no state", async () => {
    const env = openEnv();
    const spy = legacyCarrierAdminSpy();
    const presence = await startPresence(env, { carrierAdmin: spy.admin });
    const before = fingerprint(db(env));

    // The runtime option is gone; even an old caller still passing `carrierAdmin` gets no callbacks.
    expect("carrierAdmin" in presence.exporter).toBe(false);
    expect("handleCarrierAdmin" in DesktopPresenceExporter.prototype).toBe(false);

    for (const auth of [undefined, null, "wrong-" + "x".repeat(40)] as Auth[]) {
      for (const [method, path] of CARRIER_ROUTES) {
        const hasBody = method === "POST" || method === "PUT" || method === "PATCH";
        const response = await api(presence, method, path, {
          auth,
          ...(hasBody ? { body: { tools: ["project.summary"], grantId: "g", tool: "project.summary" } } : {}),
        });
        expect([404, 405], `${method} ${path} auth=${String(auth)}`).toContain(response.status);
        expect(response.text).not.toContain(presence.token);
        if (method !== "HEAD") expect(response.json).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
      }
    }

    expect(spy.calls).toEqual([]);
    expect(countRows(env, "sf_bots", "kind = 'tool_carrier'")).toBe(0);
    expect(countRows(env, "sf_tool_carrier_grants")).toBe(0);
    expect(countRows(env, "sf_tool_carrier_audit")).toBe(0);
    expect(fingerprint(db(env))).toEqual(before);

    // Normal paired endpoints are unchanged; unknown non-carrier routes still authenticate first.
    const snapshot = await api(presence, "GET", "/v1/snapshot");
    expect(snapshot.status).toBe(200);
    expect(snapshot.json).toMatchObject({ protocolVersion: 1, sequence: 0, items: [] });
    expect((await api(presence, "GET", "/v1/snapshot", { auth: null })).status).toBe(401);
    const receipts = await api(presence, "GET", "/v1/receipts?clientId=desktop-pet");
    expect(receipts.status).toBe(200);
    expect(receipts.json).toMatchObject({ ok: true, receipts: [] });
    expect((await api(presence, "GET", "/v1/not-a-route", { auth: null })).status).toBe(401);
    expect((await api(presence, "GET", "/v1/not-a-route")).status).toBe(404);
  });

  it("rejects carrier POSTs before reading an unfinished request body, with or without a Bearer", async () => {
    const env = openEnv();
    const spy = legacyCarrierAdminSpy();
    const presence = await startPresence(env, { carrierAdmin: spy.admin });
    const before = fingerprint(db(env));

    const sendUnfinished = (path: string, auth: Auth): Promise<{ status: number; body: string }> =>
      new Promise((resolvePromise, reject) => {
        const base = new URL(presence.baseUrl);
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "Content-Length": "100000",
          ...(auth === null ? {} : { Authorization: `Bearer ${auth ?? presence.token}` }),
        };
        let settled = false;
        const req = httpRequest(
          { hostname: base.hostname, port: Number(base.port), path, method: "POST", headers },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => { body += chunk; });
            res.on("end", () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              req.destroy();
              resolvePromise({ status: res.statusCode ?? 0, body });
            });
          },
        );
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          req.destroy();
          reject(new Error(`carrier route waited for the request body: ${path}`));
        }, 3_000);
        req.on("error", (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        });
        // Deliberately incomplete JSON and no end(): Content-Length is far from satisfied.
        req.write('{"tools":["project.summary"]');
      });

    for (const [path, auth] of [
      ["/v1/carrier/grant", undefined],
      ["/v1/carrier/invoke", null],
      ["/v1/carrier/provision", "wrong-" + "x".repeat(40)],
      ["/v1/carrier/revoke", null],
    ] as Array<[string, Auth]>) {
      const response = await sendUnfinished(path, auth);
      expect(response.status, `${path} auth=${String(auth)}`).toBe(404);
      expect(JSON.parse(response.body)).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    }

    expect(spy.calls).toEqual([]);
    expect(fingerprint(db(env))).toEqual(before);
  });
});

describe("Gate0: host boot wiring does not attach carrier administration", () => {
  it("starts desktop presence without carrier admin; paired carrier requests stay 404 with zero DB/BOT/grant/audit changes while snapshot and receipts still work", async () => {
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
      expect("carrierAdmin" in exporter!).toBe(false);
      expect("carrierAdmin" in handle).toBe(false);
      const target = { baseUrl: address!.baseUrl, token: pairing.token };

      const controlDb = (handle.engine as unknown as { storage: { controlDb: DbLike } }).storage.controlDb;
      const carrierRows = () => ({
        bots: controlDb.prepare("SELECT COUNT(*) AS c FROM sf_bots WHERE kind = 'tool_carrier'").get() as { c: number },
        allBots: controlDb.prepare("SELECT COUNT(*) AS c FROM sf_bots").get() as { c: number },
        botVersions: controlDb.prepare("SELECT COUNT(*) AS c FROM sf_bot_versions").get() as { c: number },
        grants: controlDb.prepare("SELECT COUNT(*) AS c FROM sf_tool_carrier_grants").get() as { c: number },
        carrierAudit: controlDb.prepare("SELECT COUNT(*) AS c FROM sf_tool_carrier_audit").get() as { c: number },
      });
      const before = carrierRows();
      expect(Number(before.bots.c)).toBe(0);
      expect(Number(before.grants.c)).toBe(0);
      expect(Number(before.carrierAudit.c)).toBe(0);

      for (const [method, path, body] of [
        ["GET", "/v1/carrier/status", undefined],
        ["POST", "/v1/carrier/provision", {}],
        ["POST", "/v1/carrier/grant", { tools: ["project.summary"] }],
        ["POST", "/v1/carrier/revoke", { grantId: "g" }],
        ["POST", "/v1/carrier/invoke", invokeBody()],
      ] as Array<[string, string, unknown]>) {
        for (const auth of [undefined, null] as Auth[]) {
          const response = await api(target, method, path, { auth, ...(body !== undefined ? { body } : {}) });
          expect([404, 405], `${method} ${path} auth=${String(auth)}`).toContain(response.status);
          expect(response.text).not.toContain(pairing.token);
          if (auth === null) expect(response.json).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
        }
      }

      expect(carrierRows()).toEqual(before);
      const listed = handle.engine.listBots();
      expect(listed.ok).toBe(true);
      if (listed.ok) expect(listed.data.filter((bot) => bot.kind === "tool_carrier")).toHaveLength(0);
      expect(Number(carrierRows().allBots.c)).toBe(Number(before.allBots.c));

      // Ordinary desktop-pet endpoints keep their pairing-auth behavior.
      const snapshot = await api(target, "GET", "/v1/snapshot");
      expect(snapshot.status).toBe(200);
      expect(snapshot.json).toMatchObject({ protocolVersion: 1 });
      expect(Array.isArray(snapshot.json.items)).toBe(true);
      expect((await api(target, "GET", "/v1/snapshot", { auth: null })).status).toBe(401);
      const receipts = await api(target, "GET", "/v1/receipts?clientId=desktop-pet");
      expect(receipts.status).toBe(200);
      expect(receipts.json).toMatchObject({ ok: true, receipts: [] });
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

describe("Gate0: legacy CLI and internal service", () => {
  it("carrier-admin.mjs is a disabled stub: every invocation exits 1 with LEGACY_ADMIN_UNAVAILABLE and makes no pairing-file/network access", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-carrier-admin-cli-"));
    let hits = 0;
    const sink = createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((resolveListen) => sink.listen(0, "127.0.0.1", () => resolveListen()));
    cleanups.push(async () => {
      sink.closeAllConnections?.();
      await new Promise<void>((resolveClose) => sink.close(() => resolveClose()));
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const token = "t".repeat(48);
    const pairingFile = join(dir, "pairing.json");
    writeFileSync(pairingFile, JSON.stringify({ baseUrl: `http://127.0.0.1:${(sink.address() as AddressInfo).port}`, token }));

    const runCli = (args: string[]): Promise<{ status: number; stdout: string; stderr: string }> =>
      new Promise((resolveRun) => {
        execFile(process.execPath, [CLI, ...args], {
          cwd: PLUGIN_DIR,
          encoding: "utf8",
          timeout: 20_000,
          windowsHide: true,
          env: { ...process.env, SUPERFISH_PRESENCE_PAIRING_FILE: pairingFile },
        }, (error, stdout, stderr) => {
          const rawCode = (error as { code?: unknown } | null)?.code;
          resolveRun({
            status: error ? (typeof rawCode === "number" ? rawCode : 1) : 0,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          });
        });
      });

    for (const args of [
      ["status"],
      ["provision", "--pairing", pairingFile],
      ["grant", "--tools", "project.summary,system.health", "--pairing", pairingFile],
      ["revoke", "--grant-id", "g", "--version", "1", "--pairing", pairingFile],
      ["invoke", "--tool", "project.summary", "--conversation", "c", "--turn", "t", "--request", "r", "--pairing", pairingFile],
      ["--help"],
      ["--legacy-unavailable"],
    ]) {
      const result = await runCli(args);
      expect(result.status, args.join(" ")).toBe(1);
      expect(result.stderr).not.toContain(token);
      expect(result.stdout).not.toContain(token);
      const json = JSON.parse(result.stdout) as Record<string, any>;
      expect(json).toMatchObject({ ok: false, error: { code: "LEGACY_ADMIN_UNAVAILABLE" } });
      expect(json.error.message).toContain("受信管理界面尚未实现");
    }
    expect(hits).toBe(0);

    const source = readFileSync(CLI, "utf8");
    for (const forbidden of ["fetch(", "node:http", "node:https", "Authorization", "Bearer ", "/v1/carrier", "readFileSync"]) {
      expect(source).not.toContain(forbidden);
    }
  }, 60_000);

  it("keeps CarrierAdminService an in-process library: direct calls still work; its only HTTP surface is the owner-only provisioning entry", async () => {
    const env = openEnv();
    const projectId = addProject(env, "载体直调项目");
    const admin = createCarrierAdminService({
      engine: env.engine,
      storage: env.storage,
      resolveOwnerId: () => env.companion.profile().id,
      now: env.clock.now,
    });
    cleanups.push(() => admin.close());

    const initial = admin.status();
    expect(initial).toMatchObject({ ok: true, carrier: null, ownerId: env.ownerId, grants: [], audit: [] });
    expect(countRows(env, "sf_bots", "kind = 'tool_carrier'")).toBe(0);

    const first = admin.provision();
    expect(first).toMatchObject({
      ok: true,
      created: true,
      ownerId: env.ownerId,
      carrier: { name: CARRIER_ADMIN_BOT_NAME, kind: "tool_carrier", status: "active" },
    });
    const botId = first.carrier.botId;
    const second = admin.provision();
    expect(second).toMatchObject({ ok: true, created: false, carrier: { botId, kind: "tool_carrier" }, ownerId: env.ownerId });
    expect(countRows(env, "sf_bots", "kind = 'tool_carrier'")).toBe(1);

    const granted = admin.grant(parseCarrierAdminGrantRequest({ tools: ["project.summary"], grantId: "grant-direct" }));
    expect(granted).toMatchObject({
      ok: true,
      grant: { grantId: "grant-direct", ownerId: env.ownerId, brokerBotId: botId, tools: ["project.summary"], scopes: ["project:read"], version: 1 },
    });
    const invoked = await admin.invoke(parseCarrierAdminInvokeRequest(invokeBody({ requestId: "req-direct-1" })));
    expect(invoked).toMatchObject({
      ok: true,
      result: { status: "success", code: "OK", evidence: { sourceTool: "project.summary", sourceRef: projectId } },
    });
    const invokedText = JSON.stringify(invoked);
    expect(invokedText).not.toMatch(/oneTimeToken|"token"\s*:/i);
    expect(invokedText).not.toContain(env.dir);
    expect(invokedText).not.toContain("PRIVATE-ROOT-SECRET");

    const afterInvoke = admin.status();
    expect(afterInvoke.grants).toHaveLength(1);
    expect(afterInvoke.audit).toHaveLength(1);

    const revoked = admin.revoke(parseCarrierAdminRevokeRequest({ grantId: "grant-direct", version: 1 }));
    expect(revoked).toEqual({ ok: true, revoked: true, grantId: "grant-direct", version: 1 });
    const denied = await admin.invoke(parseCarrierAdminInvokeRequest(invokeBody({ requestId: "req-direct-2" })));
    expect(denied).toMatchObject({ ok: true, result: { status: "denied", code: "GRANT_REVOKED" } });
    expect(JSON.stringify(admin.status())).not.toMatch(/oneTimeToken|"token"\s*:/i);

    // Static Gate0 boundary: the presence exporter still has no carrier-admin import. The host
    // boot now wires CarrierAdminService through the single owner-only provisioning entry added
    // in tool-carrier-provision.ts (no legacy /v1/carrier admin surface and no other call site).
    const presenceSource = readFileSync(join(PLUGIN_DIR, "src", "host", "desktop-presence.ts"), "utf8");
    expect(presenceSource).not.toMatch(/carrierAdmin|carrier-admin/);
    const indexSource = readFileSync(join(PLUGIN_DIR, "src", "host", "index.ts"), "utf8");
    expect(indexSource.match(/createCarrierAdminService\s*\(/g) ?? []).toHaveLength(1);
    expect(indexSource).not.toMatch(/\/v1\/carrier/);
    const routeSource = readFileSync(join(PLUGIN_DIR, "src", "host", "routes", "companion-tool-carrier-routes.ts"), "utf8");
    expect(routeSource).toContain("requireOwner()");
    expect(routeSource).toContain("parseToolCarrierProvisionConfirm");
  });
});
