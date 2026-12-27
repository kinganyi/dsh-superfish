/**
 * W4 M2 blind-review fixes — forward delivery, sync hub and capability governance regressions
 * (ORANGE O-4/O-5/O-6, YELLOW Y-1/Y-2/Y-3/Y-4).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import { BudgetReservationLedger } from "../src/app/capabilities/budget-reservation.ts";
import { ForwardService } from "../src/app/forward-service.ts";
import { getW24SyncHub, resetW24SyncHubForTests, topicForWritePath } from "../src/app/sync/w24-sync-hub.ts";
import { createW24CapabilityRouter } from "../src/host/routes/w24-capability-routes.ts";
import { createW24ForwardRouter } from "../src/host/routes/w24-forward-routes.ts";
import { createW24SyncRouteHandler } from "../src/host/routes/w24-sync-routes.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  installW24WriteBroadcast,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";

const OWNER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "human-owner-1" } };
const OTHER: WebServerPeerLike = { id: "pet-peer", principal: { kind: "pet", id: "pet-1" } };
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
  resetW24SyncHubForTests();
});
beforeEach(() => resetW24SyncHubForTests());

interface HostFixture { readonly dir: string; readonly storage: SqliteStorage; readonly engine: SuperfishEngine }

function openHost(): HostFixture {
  const dir = mkdtempSync(join(tmpdir(), "sf-w4-m2-blind-fs-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  ensureMigrations(storage.controlDb, "control");
  ensureMigrations(storage.memoryDb, "memory");
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => storage.close());
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return { dir, storage, engine };
}

function handlerFor(fixture: HostFixture, extra: Record<string, unknown> = {}): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX, engine: fixture.engine as never, ctx: {}, outbox: new EffectsOutbox(),
    controlDb: fixture.storage.controlDb, memoryDb: fixture.storage.memoryDb, dataDir: fixture.dir, ...extra,
  } as never);
}

async function call(
  handler: PanelRequestHandler, method: string, path: string,
  opts: { readonly body?: unknown; readonly peer?: WebServerPeerLike | null } = {},
): Promise<{ status: number; body: any; text: string }> {
  let status = 0; let text = "";
  const peer = opts.peer === undefined ? OWNER : opts.peer === null ? undefined : opts.peer;
  const res: any = {
    destroyed: false, writableEnded: false,
    writeHead(code: number) { status = code; return this; }, setHeader() { return this; },
    end(payload?: unknown) { text = typeof payload === "string" ? payload : String(payload ?? ""); this.writableEnded = true; return this; },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  const req: any = { method, url: path, headers: {}, ...(opts.body !== undefined ? { body: opts.body } : {}) };
  await handler(req, res, peer);
  let body: any = null; try { body = JSON.parse(text); } catch { body = null; }
  return { status, body, text };
}

function newProject(f: HostFixture, key: string) {
  const r = f.engine.createProject({ key, name: `项目-${key}`, type: "code" }, "owner");
  if (!r.ok) throw new Error(r.code);
  return r.data;
}

function makePeerSession(f: HostFixture, key: string, name = "真实伙伴") {
  const p = newProject(f, key);
  const bot = f.engine.createBot({ name: `${name}BOT`, kind: "agent" }, "owner");
  if (!bot.ok) throw new Error(bot.code);
  const sess = f.engine.upsertSession({
    host: "dsh", sessionId: `host-${key}`, botId: bot.data.botId, projectId: p.projectId,
    status: "active", title: `${name}会话`, skipAutoMatch: true,
  });
  if (!sess.ok) throw new Error(sess.code);
  return { p, bot: bot.data, sess: sess.data };
}

function promptDispatcher(log: Array<Record<string, unknown>>) {
  return {
    promptSession: async (input: Record<string, unknown>) => {
      log.push(input);
      return { ok: true, status: "queued", requestId: String(input.requestId ?? ""), hostSessionId: String(input.hostSessionId ?? "") };
    },
  };
}

describe("W4 M2 blind-fix · O-4 to_peer resolves ordinary real BOTs (sf_bots/sf_sessions)", () => {
  it("a normal engine.createBot BOT can receive a to_peer delivery and the receipt names its session", async () => {
    const f = openHost();
    const { bot, sess } = makePeerSession(f, "o4-peer");
    // The sample-2 seed table has no row for this real BOT (the old gate's only source).
    expect((f.storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_s2_bot_runtime").get() as { n: number }).n).toBe(0);
    const log: Array<Record<string, unknown>> = [];
    const handler = handlerFor(f, { steeringDispatcher: promptDispatcher(log) });
    const res = await call(handler, "POST", "/superfish/api/v3/w24-forward/deliver", {
      body: { kind: "to_peer", targetBotId: bot.botId, text: "转达给伙伴", sourceLabel: "测试", requestId: "req-peer-1" },
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.status).toBe("queued");
    expect(res.body.data.targetSessionUid).toBe(sess.sessionUid);
    expect(log).toHaveLength(1);
    expect(log[0].hostSessionId).toBe(`host-o4-peer`);
  });

  it("a truly missing target bot is still refused: 404 FORWARD_TARGET_BOT_NOT_FOUND and no port call", async () => {
    const f = openHost();
    const log: Array<Record<string, unknown>> = [];
    const handler = handlerFor(f, { steeringDispatcher: promptDispatcher(log) });
    const res = await call(handler, "POST", "/superfish/api/v3/w24-forward/deliver", {
      body: { kind: "to_peer", targetBotId: "bot-does-not-exist", text: "转达", sourceLabel: "测试", requestId: "req-peer-404" },
    });
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe("FORWARD_TARGET_BOT_NOT_FOUND");
    expect(log).toHaveLength(0);
  });
});

describe("W4 M2 blind-fix · O-5 w24-forward/deliver never wraps validation failures in HTTP 200 ok:true", () => {
  it("blank text WITH requestId → 400 ok:false FORWARD_TEXT_REQUIRED (same without requestId)", async () => {
    const f = openHost();
    const handler = handlerFor(f);
    for (const requestId of ["req-invalid-1", undefined]) {
      const body: Record<string, unknown> = { kind: "to_session", targetSessionUid: "sess-x", text: "   ", sourceLabel: "测试" };
      if (requestId !== undefined) body.requestId = requestId;
      const res = await call(handler, "POST", "/superfish/api/v3/w24-forward/deliver", { body });
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("FORWARD_TEXT_REQUIRED");
    }
  });

  it("invalid kind → 400 FORWARD_INVALID_KIND; unknown session → 404 FORWARD_TARGET_SESSION_NOT_FOUND", async () => {
    const f = openHost();
    const handler = handlerFor(f);
    const bad = await call(handler, "POST", "/superfish/api/v3/w24-forward/deliver", {
      body: { kind: "bogus", text: "x", sourceLabel: "测试", requestId: "req-bad-kind" },
    });
    expect(bad.status).toBe(400); expect(bad.body.ok).toBe(false); expect(bad.body.error.code).toBe("FORWARD_INVALID_KIND");
    const gone = await call(handler, "POST", "/superfish/api/v3/w24-forward/deliver", {
      body: { kind: "to_session", targetSessionUid: "session-nope", text: "x", sourceLabel: "测试", requestId: "req-gone" },
    });
    expect(gone.status).toBe(404); expect(gone.body.ok).toBe(false); expect(gone.body.error.code).toBe("FORWARD_TARGET_SESSION_NOT_FOUND");
  });

  it("successful to_session delivery → 200 ok:true queued (not a failure envelope)", async () => {
    const f = openHost();
    const { sess } = makePeerSession(f, "o5-ok");
    const log: Array<Record<string, unknown>> = [];
    const handler = handlerFor(f, { steeringDispatcher: promptDispatcher(log) });
    const res = await call(handler, "POST", "/superfish/api/v3/w24-forward/deliver", {
      body: { kind: "to_session", targetSessionUid: sess.sessionUid, text: "请查收", sourceLabel: "测试", requestId: "req-ok-1" },
    });
    expect(res.status).toBe(200); expect(res.body.ok).toBe(true); expect(res.body.data.status).toBe("queued");
    expect(log).toHaveLength(1);
  });

  it("delivery timeout is a 502 ok:false envelope, never ok:true", async () => {
    const router = createW24ForwardRouter({
      forwardService: {
        deliverAsync: async () => ({
          status: "failed", targetSessionUid: "", requestId: "req-timeout", error: "PROMPT_TIMEOUT",
          attemptedAt: "2026-12-27T00:00:00.000Z", message: "投递未完成",
        }),
        getAsyncReceipt: () => null,
      } as never,
    });
    const result = await router({ method: "POST", path: "/superfish/api/v3/w24-forward/deliver", isOwner: true, body: {} });
    expect(result.status).toBe(502);
    expect(result.body.ok).toBe(false);
    expect(result.body.error?.code).toBe("PROMPT_TIMEOUT");
  });
});

describe("W4 M2 blind-fix · O-6 topicForWritePath covers every real M2 write prefix + /n1/rail", () => {
  const expectations: Array<[string, string]> = [
    ["/n1/w24/truth/forget", "truth.changed"],
    ["/n1/w24/truth/reconcile", "truth.changed"],
    ["/n1/w24/library-patrol/ingest", "library.changed"],
    ["/v3/w24-forward/deliver", "steering.changed"],
    ["/v3/w24-capabilities/budget-reservations/probe", "policy.changed"],
    ["/v3/provisioning/partner-saga/start", "project.changed"],
    ["/v3/kr-annotations", "delivery.changed"],
    ["/v3/kr-decision", "delivery.changed"],
    ["/v3/kr-remove", "delivery.changed"],
    ["/v3/kr-restore", "delivery.changed"],
    ["/v3/kr-save-to-library", "delivery.changed"],
    ["/v3/kr-versions", "delivery.changed"],
    ["/v3/asset-edit", "delivery.changed"],
    ["/n1/rail/notes", "project.changed"],
    ["/n1/rail/inbox/questions/t1/answer", "inbox.changed"],
    ["/n1/rail/functions/f1/mount", "bot.changed"],
    ["/n1/rail/materials/m1/authorize", "library.changed"],
    ["/n1/rail/reference-basket/deliver", "delivery.changed"],
  ];
  it("maps the previously-missing write paths to a real topic", () => {
    for (const [path, topic] of expectations) expect([path, topicForWritePath("POST", path)]).toEqual([path, topic]);
  });
  it("does not misfire on the pure search query path; GET never maps", () => {
    expect(topicForWritePath("POST", "/search")).toBeNull();
    expect(topicForWritePath("POST", "/superfish/api/search")).toBeNull();
    expect(topicForWritePath("GET", "/n1/w24/truth/forget")).toBeNull();
  });
  it("a real capability probe write publishes policy.changed to the hub", async () => {
    const f = openHost();
    const hub = getW24SyncHub();
    const handler = handlerFor(f);
    const res = await call(handler, "POST", "/superfish/api/v3/w24-capabilities/budget-reservations/probe", {
      body: { poolId: "pool-1", capacity: 10, units: 1 },
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(hub.readSince(0).events.some((e) => e.topic === "policy.changed")).toBe(true);
  });
});

describe("W4 M2 blind-fix · Y-1 capability route hygiene (no double decode, query-safe slash, honest probe/settle/forget)", () => {
  const describer = {
    listCapabilities: async () => ({ items: [], total: 0 }),
    getCapability: async (id: string) => ({ capabilityId: id, nameZh: "n", purposeZh: "p", riskLevel: "low", parameterSummary: [] }),
  } as never;

  it("catalog trailing slash WITH ?query resolves like /catalog (query split before slash strip)", async () => {
    const router = createW24CapabilityRouter({ describer, budgetReservations: new BudgetReservationLedger() });
    const res = await router({ method: "GET", path: "/superfish/api/v3/w24-capabilities/catalog/?limit=5", isOwner: true });
    expect(res.status).toBe(200);
  });

  it("path parameter is not decodeURIComponent-ed a second time", async () => {
    const seen: string[] = [];
    const router = createW24CapabilityRouter({
      describer: { listCapabilities: async () => ({ items: [] }), getCapability: async (id: string) => { seen.push(id); return {}; } } as never,
      budgetReservations: new BudgetReservationLedger(),
    });
    const res = await router({ method: "GET", path: "/superfish/api/v3/w24-capabilities/catalog/%25bad/parameters", isOwner: true, pathDecoded: true });
    expect(res.status).toBe(200);
    expect(seen).toEqual(["%25bad"]);
  });

  it("probe with invalid capacity returns 400 ok:false (not 200 ok:true with inner claim.ok=false)", async () => {
    const router = createW24CapabilityRouter({ describer, budgetReservations: new BudgetReservationLedger() });
    const res = await router({ method: "POST", path: "/superfish/api/v3/w24-capabilities/budget-reservations/probe", isOwner: true, body: { poolId: "p", capacity: -1 } });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error?.code).toBe("BUDGET_INVALID");
  });

  it("settle for an unknown reservation returns 404 ok:false instead of 200 applied:false", async () => {
    const router = createW24CapabilityRouter({ describer, budgetReservations: new BudgetReservationLedger() });
    const res = await router({ method: "POST", path: "/superfish/api/v3/w24-capabilities/budget-reservations/settle", isOwner: true, body: { reservationId: "nope", outcome: "commit" } });
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
  });

  it("truth /forget for an unknown object returns 404 W24_TRUTH_NOT_FOUND (not 200 ok:true)", async () => {
    const f = openHost();
    const handler = handlerFor(f);
    const res = await call(handler, "POST", "/superfish/api/n1/w24/truth/forget", { body: { id: "no-such-truth-object" } });
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe("W24_TRUTH_NOT_FOUND");
  });
});

describe("W4 M2 blind-fix · Y-3 getW24GovRuntime builds no schema/row writes before owner", () => {
  function tableCounts(db: SqliteStorage["controlDb"]): Record<string, number> {
    const names = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
    const out: Record<string, number> = {};
    for (const n of names) out[n] = Number((db.prepare(`SELECT COUNT(*) AS c FROM "${n.replaceAll('"', '""')}"`).get() as { c: number }).c);
    return out;
  }
  it("a first GET /n1/w24/paths/roots changes no table row count (no path-roots upsert / DDL write)", async () => {
    const f = openHost();
    const before = tableCounts(f.storage.controlDb);
    const res = await call(handlerFor(f), "GET", "/superfish/api/n1/w24/paths/roots");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(tableCounts(f.storage.controlDb)).toEqual(before);
  });
  it("non-owner GET is 403 and likewise changes nothing", async () => {
    const f = openHost();
    const before = tableCounts(f.storage.controlDb);
    const res = await call(handlerFor(f), "GET", "/superfish/api/n1/w24/paths/roots", { peer: OTHER });
    expect(res.status).toBe(403);
    expect(tableCounts(f.storage.controlDb)).toEqual(before);
  });
});

describe("W4 M2 blind-fix · Y-4 response guards + chunked write broadcast", () => {
  it("split JSON written via res.write(...) then res.end() detects ok:false and keeps the body bytes intact", () => {
    const hub = getW24SyncHub();
    const received: string[] = [];
    const res: any = {
      statusCode: 200,
      writeHead(code: number) { this.statusCode = code; return this; },
      write(chunk: unknown) { received.push(String(chunk)); return true; },
      end(chunk?: unknown) { if (chunk !== undefined) received.push(String(chunk)); return this; },
    };
    installW24WriteBroadcast(res, "delivery.changed", "/v3/whatever");
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"ok":f');
    res.write('alse,"data":n');
    res.end('ull}');
    expect(received.join("")).toBe('{"ok":false,"data":null}');
    expect(hub.lastSeq).toBe(0);
  });

  it("split JSON ok:true still publishes exactly once", () => {
    const hub = getW24SyncHub();
    const res: any = {
      statusCode: 200, writeHead(code: number) { this.statusCode = code; return this; },
      write() { return true; }, end() { return this; },
    };
    installW24WriteBroadcast(res, "delivery.changed", "/v3/x");
    res.writeHead(200);
    res.write('{"ok":tr');
    res.end('ue}');
    expect(hub.lastSeq).toBe(1);
  });

  it("sync long-poll returns immediately when req.destroyed is already true and installs no waiter", async () => {
    const hub = getW24SyncHub();
    const handler = createW24SyncRouteHandler({ hub });
    const req: any = new EventEmitter();
    let replies = 0;
    const ctx: any = {
      req, res: { destroyed: false, writableEnded: false }, method: "GET", subpath: "/sync/events",
      sp: new URLSearchParams("waitMs=200"), isOwner: true,
      requireOwner: () => true, sendJson: () => { replies += 1; },
    };
    req.destroyed = true;
    const started = Date.now();
    expect(await handler(ctx)).toBe(true);
    expect(Date.now() - started).toBeLessThan(100);
    expect(hub.waiterCount).toBe(0);
    expect(replies).toBe(0);
  });

  it("a response with writableEnded=true is not written again (res.destroyed-only guard is not enough)", async () => {
    const hub = getW24SyncHub();
    hub.publish("x.changed");
    const handler = createW24SyncRouteHandler({ hub });
    const req: any = new EventEmitter();
    let replies = 0;
    const ctx: any = {
      req, res: { destroyed: false, writableEnded: true }, method: "GET", subpath: "/sync/events",
      sp: new URLSearchParams("waitMs=0"), isOwner: true, requireOwner: () => true, sendJson: () => { replies += 1; },
    };
    expect(await handler(ctx)).toBe(true);
    expect(replies).toBe(0);
  });
});

describe("W4 M2 blind-fix · Y-2 asyncReceipts bounded + TTL + persisted lookup across instances", () => {
  it("evicts old receipt cache entries beyond the cap; TTL expires entries", async () => {
    const f = openHost();
    const { sess } = makePeerSession(f, "y2-cap");
    let nowMs = Date.parse("2026-12-27T00:00:00.000Z");
    const svc = new ForwardService({
      db: f.storage.controlDb,
      now: () => new Date(nowMs).toISOString(),
      asyncReceiptMaxEntries: 2,
      asyncReceiptTtlMs: 1000,
      deliverPort: async () => ({ ok: true, status: "queued" }),
    });
    for (const id of ["r1", "r2", "r3"]) {
      await svc.deliverAsync({ kind: "to_session", targetSessionUid: sess.sessionUid, text: "t", sourceLabel: "s", requestId: id });
    }
    const map = (svc as unknown as { asyncReceipts: Map<string, unknown> }).asyncReceipts;
    expect(map.size).toBeLessThanOrEqual(2);
    expect(map.has("r1")).toBe(false);
    nowMs += 5000;
    expect(svc.getAsyncReceipt("r3")).toBeNull();
  });

  it("a second ForwardService instance on the same DB can still read the receipt (persisted fallback)", async () => {
    const f = openHost();
    const { sess } = makePeerSession(f, "y2-persist");
    const svc = new ForwardService({ db: f.storage.controlDb, deliverPort: async () => ({ ok: true, status: "queued" }) });
    const receipt = await svc.deliverAsync({ kind: "to_session", targetSessionUid: sess.sessionUid, text: "t", sourceLabel: "s", requestId: "persist-1" });
    expect(receipt.status).toBe("queued");
    const svc2 = new ForwardService({ db: f.storage.controlDb });
    expect(svc2.getAsyncReceipt("persist-1")?.status).toBe("queued");
  });
});
