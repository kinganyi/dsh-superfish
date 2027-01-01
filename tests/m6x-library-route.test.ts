// @vitest-environment node
/**
 * m6x p1-library-route (task-28): real route + real service contract for material intake.
 *
 * Runs real HTTP requests against `createPanelRequestHandler` (DOMAIN_ROUTES → real
 * `tryHandleLibraryRoutes` → `createRouteContext.requireOwner`/`readJsonBodyOrReply`/`sendJson`)
 * backed by real `LibraryService` + `LibraryStore` + `SqliteStorage` in isolated OS temp dirs.
 * Every title, path, project, principal and secret below is synthetic; no formal DB/profile is read or written.
 */
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LibraryError, LibraryService } from "../src/app/library-service.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import type { LibraryMutation } from "../src/domain/library.ts";
import { LibraryStore } from "../src/storage/library-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import { createPanelRequestHandler } from "../src/host/panel-routes.ts";
import { tryHandleLibraryRoutes } from "../src/host/routes/library-routes.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

const TS = "2026-12-31T08:00:00.000Z";
const PROJECT_A = "proj-alpha";
const PROJECT_B = "proj-beta";
const SESSION_HOST_ID = "host-syn-1";
const API = "/superfish/api";

// Deliberately hyphenated and non-ASCII so no fixture looks like a real API key.
const SECRET_ALPHA = "fixture-alpha-key-甲";
const SECRET_BETA = "fixture-beta-key-乙";

const OWNER_PEER = { id: "owner", principal: { kind: "owner", id: "owner" } };
const BOT_PEER = { id: "bot-peer-syn", principal: { kind: "bot", id: "bot-syn-1" } };
const SPOOFED_OWNER_PEER = { id: "spoofed", principal: { kind: "owner", id: "" } };

type Peer = typeof OWNER_PEER | typeof BOT_PEER | typeof SPOOFED_OWNER_PEER | undefined;
type Cleanup = () => void | Promise<void>;
const cleanups: Cleanup[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()!(); } catch { /* best-effort teardown */ }
  }
});

const codec = {
  supported: () => true,
  seal: async (_scope: string, _id: string, plaintext: string) =>
    `sealed:${Buffer.from(plaintext, "utf8").toString("base64")}`,
  open: async (_scope: string, _id: string, sealed: string) =>
    Buffer.from(sealed.slice(7), "base64").toString("utf8"),
};

function peerForHeader(raw: string | string[] | undefined): Peer {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === "owner") return OWNER_PEER;
  if (value === "bot") return BOT_PEER;
  if (value === "spoofed-owner") return SPOOFED_OWNER_PEER;
  return undefined;
}

function wrapLibrary(target: LibraryService, overrides: Record<string, unknown>): LibraryService {
  return new Proxy(target, {
    get(t, prop) {
      if (Reflect.has(overrides, prop)) return Reflect.get(overrides, prop);
      const value = Reflect.get(t, prop, t);
      return typeof value === "function" ? value.bind(t) : value;
    },
  });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function makeWorld() {
  const dir = mkdtempSync(join(tmpdir(), "sf-m6x-route-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  const store = new LibraryStore(storage.controlDb, storage.memoryDb);
  const library = new LibraryService(store, storage, codec);
  const db = storage.controlDb;

  db.prepare(`INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at)
    VALUES (?, ?, ?, 'content', 'active', ?, ?)`).run(PROJECT_A, "pa", "合成项目甲", TS, TS);
  db.prepare(`INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at)
    VALUES (?, ?, ?, 'content', 'active', ?, ?)`).run(PROJECT_B, "pb", "合成项目乙", TS, TS);
  db.prepare(`INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, created_at)
    VALUES (?, ?, 'org', 'org_synthetic', ?)`).run("bot-syn-1", "合成伙伴甲", TS);
  db.prepare(`INSERT INTO sf_sessions (session_uid, host, session_id, bot_id, project_id, stream_id, title, status, opened_at, last_seen_at, host_archived, host_blank)
    VALUES ('sess-syn-1', 'dsh', ?, 'bot-syn-1', ?, NULL, '合成会话甲', 'active', ?, ?, 0, 0)`)
    .run(SESSION_HOST_ID, PROJECT_A, TS, TS);
  db.prepare(`INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
    VALUES ('mem-syn-1', ?, NULL, 'bot-syn-1', 'worker', 'sess-syn-1', 'standard', '', 'active', 'owner', ?, ?)`)
    .run(PROJECT_A, TS, TS);

  const servers: http.Server[] = [];
  const world = {
    dir, storage, engine, store, library, db,
    async startServer(options: {
      service?: LibraryService; omitService?: boolean;
      capture?: (res: http.ServerResponse, req: http.IncomingMessage) => void;
      onHandled?: () => void;
    } = {}) {
      const service = options.omitService ? undefined : (options.service === undefined ? library : options.service);
      const deps = {
        prefix: API,
        engine,
        ctx: { on: () => () => {} },
        outbox: new EffectsOutbox(),
        library: service,
        allowUnauthenticatedLocalOwner: false,
      };
      const handler = createPanelRequestHandler(deps as never);
      const server = http.createServer((req, res) => {
        options.capture?.(res, req);
        void handler(req, res, peerForHeader(req.headers["x-synthetic-principal"]))
          .catch(() => {
            if (!res.destroyed && !res.writableEnded) {
              res.writeHead(500, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: false, data: null, error: { code: "TEST_SERVER_ESCAPE", message: "escaped" } }));
            }
          })
          .finally(() => { options.onHandled?.(); });
      });
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      return {
        server,
        port,
        origin: `http://127.0.0.1:${port}`,
        async request(path: string, init: {
          method?: string; body?: unknown; principal?: string; rawBody?: string;
        } = {}) {
          const response = await fetch(`http://127.0.0.1:${port}${path}`, {
            method: init.method ?? (init.body !== undefined || init.rawBody !== undefined ? "POST" : "GET"),
            headers: {
              ...(init.body !== undefined || init.rawBody !== undefined ? { "content-type": "application/json" } : {}),
              "x-synthetic-principal": init.principal ?? "owner",
            },
            ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
            ...(init.rawBody !== undefined ? { body: init.rawBody } : {}),
          });
          const text = await response.text();
          let parsed: Record<string, unknown> | null = null;
          try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { /* caller asserts */ }
          return { status: response.status, body: parsed, text };
        },
        mutate(body: LibraryMutation, principal = "owner") {
          return this.request(`${API}/library`, { method: "POST", body: body as unknown as Record<string, unknown>, principal });
        },
      };
    },
    async closeServers() {
      for (const server of servers.splice(0).reverse()) {
        await new Promise<void>(resolve => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }
    },
    closeStorage() { storage.close(); },
    removeDir() { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); },
  };
  cleanups.push(world.removeDir, world.closeStorage, world.closeServers);
  return world;
}

type World = Awaited<ReturnType<typeof makeWorld>>;

async function pendingDoc(w: World, title: string, location: string, projectId = PROJECT_A): Promise<string> {
  if (projectId !== PROJECT_A) {
    // Seed a second membership for cross-project proposals only when explicitly requested.
    throw new Error("only PROJECT_A session fixture is seeded");
  }
  const out = await w.library.propose(SESSION_HOST_ID, { kind: "document", title, location, note: "普通备注" }, false);
  expect(out.status).toBe("pending");
  expect(out.id).toBeTruthy();
  return out.id!;
}

async function pendingCredential(w: World, title: string, secret: string, extra: { account?: string; location?: string } = {}): Promise<string> {
  const out = await w.library.propose(SESSION_HOST_ID, { kind: "credential", title, secret, ...extra }, true);
  expect(out.status).toBe("pending");
  expect(out.id).toBeTruthy();
  return out.id!;
}

function itemOf(w: World, id: string) {
  return w.store.get(id)?.item;
}

function actionsOf(w: World, id: string): string[] {
  return (w.db.prepare("SELECT action FROM sf_library_events WHERE item_id=? ORDER BY rowid").all(id) as { action: string }[])
    .map(row => row.action);
}

function versionCount(w: World, id: string): number {
  return Number((w.db.prepare("SELECT COUNT(*) AS n FROM sf_library_versions WHERE item_id=?").get(id) as { n: number }).n);
}

/** Mirrors src/client/library-core/api.ts `requestSuperfishJson` envelope acceptance rules. */
function expectConsumerSuccess(r: { status: number; body: Record<string, unknown> | null }) {
  expect(r.status).toBe(200);
  expect(r.body).not.toBeNull();
  expect(r.body!.ok).toBe(true);
  expect(r.body!.error).toBeNull();
  expect(r.body!.data).not.toBeNull();
  expect(r.body!.data).not.toBeUndefined();
  return r.body!.data as Record<string, unknown>;
}

function expectConsumerError(r: { status: number; body: Record<string, unknown> | null; text: string }) {
  expect(r.status).toBeGreaterThanOrEqual(400);
  expect(r.body).not.toBeNull();
  expect(r.body!.ok).toBe(false);
  expect(r.body!.data).toBeNull();
  const error = r.body!.error as { code?: unknown; message?: unknown } | null;
  expect(error && typeof error === "object").toBe(true);
  expect(typeof error!.code).toBe("string");
  expect((error!.code as string).length).toBeGreaterThan(0);
  expect(typeof error!.message).toBe("string");
  expect((error!.message as string).trim().length).toBeGreaterThan(0);
  return { status: r.status, code: error!.code as string, message: error!.message as string };
}

function directRouteCtx(options: {
  method?: string; subpath?: string; seg?: string[]; body?: Record<string, unknown>;
  isOwner?: boolean; service?: unknown; res?: Record<string, unknown>;
  readBody?: () => Promise<{ body: Record<string, unknown>; rawText: string } | null>;
}) {
  const replies: Array<{ status: number; ok: boolean; data: unknown; error: { code: string; message: string } | null }> = [];
  const calls: string[] = [];
  const readJsonBodyOrReply = vi.fn(options.readBody ?? (async () => ({
    body: options.body ?? {}, rawText: JSON.stringify(options.body ?? {}),
  })));
  const res = options.res ?? { destroyed: false, writableEnded: false, headersSent: false };
  const isOwner = options.isOwner !== false;
  const ctx = {
    req: { aborted: false },
    res,
    method: options.method ?? "POST",
    subpath: options.subpath ?? "/library",
    seg: options.seg ?? ["library"],
    sp: new URLSearchParams(),
    isOwner,
    deps: { library: options.service },
    readJsonBodyOrReply,
    sendJson: (status: number, ok: boolean, data: unknown, error: { code: string; message: string } | null) => {
      calls.push("sendJson");
      replies.push({ status, ok, data, error });
    },
    denyOwnerRequired: () => { calls.push("denyOwnerRequired"); },
    requireOwner: () => {
      calls.push("requireOwner");
      if (!isOwner) { calls.push("denyOwnerRequired"); }
      return isOwner;
    },
  } as unknown as RouteContext;
  return { ctx, replies, calls, readJsonBodyOrReply, res };
}

describe("m6x library route · owner gate and legacy boundaries", () => {
  it("所有者先鉴权：非 owner、伪造 owner、匿名 peer 均 403 OWNER_REQUIRED，存在与不存在响应一致且不触服务", async () => {
    const w = await makeWorld();
    const id = await pendingDoc(w, "合成转交文档甲", "C:/synthetic-library/handoff-alpha.md");
    const mutateSpy = vi.fn((m: LibraryMutation) => w.library.mutate(m));
    const service = wrapLibrary(w.library, { mutate: mutateSpy });
    const app = await w.startServer({ service });

    for (const principal of ["bot", "spoofed-owner", "none"]) {
      const existing = await app.mutate({ action: "accept", projectId: PROJECT_A, id, version: 1 }, principal);
      const missing = await app.mutate({ action: "accept", projectId: PROJECT_A, id: "missing-item-auth", version: 1 }, principal);
      const e1 = expectConsumerError(existing);
      const e2 = expectConsumerError(missing);
      expect(e1).toEqual({ status: 403, code: "OWNER_REQUIRED", message: e1.message });
      expect(e2).toEqual(e1);
      expect(existing.text).not.toContain(id);
      expect(missing.text).not.toContain("missing-item-auth");
      expect(itemOf(w, id)!.state).toBe("pending");

      const read = await app.request(`${API}/library?projectId=${PROJECT_A}`, { principal });
      expect(expectConsumerError(read).code).toBe("OWNER_REQUIRED");
    }
    expect(mutateSpy).not.toHaveBeenCalled();
    expect(actionsOf(w, id)).toEqual(["propose"]);

    // Direct unit check: requireOwner runs before body read and service access.
    const svcMutate = vi.fn(async () => ({ saved: true, id }));
    const direct = directRouteCtx({ isOwner: false, service: { mutate: svcMutate }, body: { action: "accept", id, version: 1 } });
    await expect(tryHandleLibraryRoutes(direct.ctx)).resolves.toBe(true);
    expect(direct.calls).toEqual(["requireOwner", "denyOwnerRequired"]);
    expect(direct.readJsonBodyOrReply).not.toHaveBeenCalled();
    expect(svcMutate).not.toHaveBeenCalled();
    expect(direct.replies).toEqual([]);
  });

  it("非收录接口与错误保持旧契约：save/archive/reveal/warm/GET/未知子路径与缺失服务行为不变", async () => {
    const w = await makeWorld();
    const id = await pendingDoc(w, "合成兼容资料", "C:/synthetic-library/compat-doc.md");
    const app = await w.startServer();

    const snapshot = expectConsumerSuccess(await app.request(`${API}/library?projectId=${PROJECT_A}`)) as unknown as { items: unknown[] };
    expect(Array.isArray(snapshot.items)).toBe(true);
    expect(Array.isArray(expectConsumerSuccess(await app.request(`${API}/library/history?id=${id}`)))).toBe(true);
    expect(Array.isArray(expectConsumerSuccess(await app.request(`${API}/library/search?q=合成`)))).toBe(true);

    // Service throws LIBRARY_STATE_CONFLICT(409) for archive on pending, but non-intake must keep legacy 400 LIBRARY_INVALID.
    const archive = expectConsumerError(await app.mutate({ action: "archive", projectId: PROJECT_A, id, version: 1 }));
    expect(archive.status).toBe(400);
    expect(archive.code).toBe("LIBRARY_INVALID");
    expect(archive.message).toContain("归档");
    expect(itemOf(w, id)!.state).toBe("pending");

    // Non-intake cross-project restriction keeps legacy 400 LIBRARY_INVALID (only intake is remapped/desensitized).
    const crossArchive = expectConsumerError(await app.mutate({ action: "archive", projectId: PROJECT_B, id, version: 1 }));
    expect(crossArchive.status).toBe(400);
    expect(crossArchive.code).toBe("LIBRARY_INVALID");

    const revealInvalid = expectConsumerError(await app.mutate({} as never, "owner"));
    expect(revealInvalid).toMatchObject({ status: 400, code: "LIBRARY_INVALID" });
    const revealBad = expectConsumerError(await app.request(`${API}/library/reveal`, { body: {} }));
    expect(revealBad).toEqual({ status: 400, code: "LIBRARY_INVALID", message: "凭据信息不完整，请刷新后重试。" });

    const warm = expectConsumerSuccess(await app.request(`${API}/library/warm`, { body: {} }));
    expect(warm).toEqual({ warmed: true });

    // Unknown subpath and non-GET/POST return false from route → panel handler falls through to 404 NOT_FOUND.
    const unknownPost = expectConsumerError(await app.request(`${API}/library/not-a-route`, { body: {} }));
    expect(unknownPost).toMatchObject({ status: 404, code: "NOT_FOUND" });
    const put = expectConsumerError(await app.request(`${API}/library`, { method: "PUT", body: {} }));
    expect(put).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(put.code).not.toBe("LIBRARY_INVALID");

    const noService = await w.startServer({ omitService: true });
    expect(expectConsumerError(await noService.request(`${API}/library`)).code).toBe("LIBRARY_UNAVAILABLE");
    expect(expectConsumerError(await noService.mutate({ action: "accept", projectId: PROJECT_A, id, version: 1 })))
      .toEqual({ status: 503, code: "LIBRARY_UNAVAILABLE", message: "资料服务暂不可用，请稍后重试。" });
  });
});

describe("m6x library route · intake success, idempotency, state and stale errors", () => {
  it("首次收录/忽略成功返回真实 state 与 idempotent 标记，写库一次；显式与缺省项目契约正确", async () => {
    const w = await makeWorld();
    const id = await pendingDoc(w, "合成转交文档甲", "C:/synthetic-library/handoff-alpha.md");
    const app = await w.startServer();

    const accepted = expectConsumerSuccess(await app.mutate({ action: "accept", projectId: PROJECT_A, id, version: 1 }));
    expect(accepted).toEqual({ saved: true, id, state: "active", idempotent: false });
    expect(itemOf(w, id)).toMatchObject({ state: "active", version: 2 });
    expect(actionsOf(w, id)).toEqual(["propose", "accept"]);
    expect(versionCount(w, id)).toBe(2);

    const ignoreId = await pendingDoc(w, "合成忽略文档乙", "C:/synthetic-library/handoff-beta.md");
    const ignored = expectConsumerSuccess(await app.mutate({ action: "ignore", projectId: PROJECT_A, id: ignoreId, version: 1 }));
    expect(ignored).toEqual({ saved: true, id: ignoreId, state: "ignored", idempotent: false });
    expect(itemOf(w, ignoreId)).toMatchObject({ state: "ignored", version: 2 });
    expect(actionsOf(w, ignoreId)).toEqual(["propose", "ignore"]);

    // After refresh-style GET snapshot, accepted item no longer appears as pending.
    const snap = expectConsumerSuccess(await app.request(`${API}/library?projectId=${PROJECT_A}`)) as unknown as {
      items: Array<{ id: string; state: string }>;
    };
    expect(snap.items.find(item => item.id === id)!.state).toBe("active");
    expect(snap.items.find(item => item.id === ignoreId)!.state).toBe("ignored");
  });

  it("重复收录/忽略与并发双击幂等：旧版本重放返回 200 idempotent:true，不追加版本、事件或改 updatedAt", async () => {
    const w = await makeWorld();
    const id = await pendingDoc(w, "合成幂等资料", "C:/synthetic-library/idempotent-doc.md");
    const app = await w.startServer();

    expectConsumerSuccess(await app.mutate({ action: "accept", projectId: PROJECT_A, id, version: 1 }));
    const settled = itemOf(w, id)!;
    for (const version of [1, settled.version, undefined]) {
      const replay = expectConsumerSuccess(await app.mutate({ action: "accept", projectId: PROJECT_A, id, version }));
      expect(replay).toEqual({ saved: true, id, state: "active", idempotent: true });
    }
    expect(itemOf(w, id)).toMatchObject({ version: 2, updatedAt: settled.updatedAt });
    expect(actionsOf(w, id)).toEqual(["propose", "accept"]);
    expect(versionCount(w, id)).toBe(2);

    const ignoreId = await pendingDoc(w, "合成幂等忽略", "C:/synthetic-library/idempotent-ignore.md");
    expectConsumerSuccess(await app.mutate({ action: "ignore", projectId: PROJECT_A, id: ignoreId, version: 1 }));
    const replayIgnore = expectConsumerSuccess(await app.mutate({ action: "ignore", projectId: PROJECT_A, id: ignoreId, version: 1 }));
    expect(replayIgnore).toEqual({ saved: true, id: ignoreId, state: "ignored", idempotent: true });
    expect(actionsOf(w, ignoreId)).toEqual(["propose", "ignore"]);
    expect(versionCount(w, ignoreId)).toBe(2);

    const raceId = await pendingDoc(w, "合成并发资料", "C:/synthetic-library/race-doc.md");
    const results = await Promise.all([
      app.mutate({ action: "accept", projectId: PROJECT_A, id: raceId, version: 1 }),
      app.mutate({ action: "accept", projectId: PROJECT_A, id: raceId, version: 1 }),
    ]);
    const datas = results.map(r => expectConsumerSuccess(r) as { saved: boolean; state: string; idempotent: boolean });
    expect(datas.every(d => d.saved && d.state === "active")).toBe(true);
    expect(datas.map(d => d.idempotent).sort()).toEqual([false, true]);
    expect(itemOf(w, raceId)!.version).toBe(2);
    expect(actionsOf(w, raceId)).toEqual(["propose", "accept"]);
  });

  it("状态冲突返回 409 LIBRARY_STATE_CONFLICT 与具体状态/处理建议，数据零变化", async () => {
    const w = await makeWorld();
    const app = await w.startServer();

    const activeId = await pendingDoc(w, "合成已收录资料", "C:/synthetic-library/state-active.md");
    expectConsumerSuccess(await app.mutate({ action: "accept", projectId: PROJECT_A, id: activeId, version: 1 }));
    const ignoreAfterAccept = expectConsumerError(await app.mutate({ action: "ignore", projectId: PROJECT_A, id: activeId, version: 2 }));
    expect(ignoreAfterAccept.status).toBe(409);
    expect(ignoreAfterAccept.code).toBe("LIBRARY_STATE_CONFLICT");
    expect(ignoreAfterAccept.message).toContain("已收录");
    expect(ignoreAfterAccept.message).toContain("不能直接忽略");

    const ignoredId = await pendingDoc(w, "合成已忽略资料", "C:/synthetic-library/state-ignored.md");
    expectConsumerSuccess(await app.mutate({ action: "ignore", projectId: PROJECT_A, id: ignoredId, version: 1 }));
    const acceptAfterIgnore = expectConsumerError(await app.mutate({ action: "accept", projectId: PROJECT_A, id: ignoredId, version: 2 }));
    expect(acceptAfterIgnore.status).toBe(409);
    expect(acceptAfterIgnore.code).toBe("LIBRARY_STATE_CONFLICT");
    expect(acceptAfterIgnore.message).toContain("已忽略");
    expect(acceptAfterIgnore.message).toContain("待确认");

    await w.library.mutate({ action: "restore", projectId: PROJECT_A, id: ignoredId, version: 2 });
    expectConsumerSuccess(await app.mutate({ action: "accept", projectId: PROJECT_A, id: ignoredId, version: 3 }));
    await w.library.mutate({ action: "archive", projectId: PROJECT_A, id: ignoredId, version: 4 });
    for (const action of ["accept", "ignore"] as const) {
      const archivedErr = expectConsumerError(await app.mutate({ action, projectId: PROJECT_A, id: ignoredId, version: 5 }));
      expect(archivedErr).toMatchObject({ status: 409, code: "LIBRARY_STATE_CONFLICT" });
      expect(archivedErr.message).toContain("已归档");
    }

    expect(itemOf(w, activeId)).toMatchObject({ state: "active", version: 2 });
    expect(itemOf(w, ignoredId)).toMatchObject({ state: "archived", version: 5 });
    expect(actionsOf(w, activeId)).toEqual(["propose", "accept"]);
    expect(actionsOf(w, ignoredId)).toEqual(["propose", "ignore", "restore", "accept", "archive"]);
  });

  it("pending 版本过期返回 409 LIBRARY_STALE，刷新取新版本后可收录；旧实现 400 必红", async () => {
    const w = await makeWorld();
    const id = await pendingDoc(w, "合成版本变更文档", "C:/synthetic-library/version-doc.md");
    await w.library.mutate({ action: "ignore", projectId: PROJECT_A, id, version: 1 });
    await w.library.mutate({ action: "restore", projectId: PROJECT_A, id, version: 2 });
    expect(itemOf(w, id)).toMatchObject({ state: "pending", version: 3 });
    const app = await w.startServer();

    for (const version of [1, 2, "3" as unknown as number]) {
      const stale = expectConsumerError(await app.mutate({ action: "accept", projectId: PROJECT_A, id, version }));
      expect(stale).toEqual({ status: 409, code: "LIBRARY_STALE", message: "资料已更新，请刷新后重试。" });
    }
    expect(itemOf(w, id)).toMatchObject({ state: "pending", version: 3 });
    expect(actionsOf(w, id)).toEqual(["propose", "ignore", "restore"]);

    const accepted = expectConsumerSuccess(await app.mutate({ action: "accept", projectId: PROJECT_A, id, version: 3 }));
    expect(accepted).toMatchObject({ state: "active", idempotent: false });
  });

  it("缺项目上下文对非凭据返回 400 LIBRARY_PROJECT_REQUIRED；凭据无 projectId 仍可收录/忽略", async () => {
    const w = await makeWorld();
    const id = await pendingDoc(w, "合成缺项目资料", "C:/synthetic-library/no-project.md");
    const app = await w.startServer();

    for (const body of [
      { action: "accept", id, version: 1 },
      { action: "ignore", id, version: 1 },
      { action: "ignore", id, version: 1, projectId: "" },
      { action: "accept", id, version: 1, projectId: 7 as unknown as string },
    ]) {
      const err = expectConsumerError(await app.mutate(body));
      expect(err.status).toBe(400);
      expect(err.code).toBe("LIBRARY_PROJECT_REQUIRED");
      expect(err.message).toContain("缺少当前项目");
      expect(err.message).toContain("刷新");
    }
    expect(itemOf(w, id)).toMatchObject({ state: "pending", version: 1 });
    expect(actionsOf(w, id)).toEqual(["propose"]);

    // Legacy credential semantics: credentials are global and may be accepted/ignored without projectId.
    const credA = await pendingCredential(w, "合成全局凭据甲", SECRET_ALPHA);
    const accepted = expectConsumerSuccess(await app.mutate({ action: "accept", id: credA, version: 1 }));
    expect(accepted).toEqual({ saved: true, id: credA, state: "active", idempotent: false });
    const credB = await pendingCredential(w, "合成全局凭据乙", SECRET_BETA);
    const ignored = expectConsumerSuccess(await app.mutate({ action: "ignore", id: credB, version: 1 }));
    expect(ignored).toEqual({ saved: true, id: credB, state: "ignored", idempotent: false });
  });

  it("凭据同身份冲突返回 409 LIBRARY_DUPLICATE 与处理建议，且不泄露任何凭据字段", async () => {
    const w = await makeWorld();
    const base = await w.library.mutate({
      action: "save", projectId: PROJECT_A, shared: true,
      input: { kind: "credential", title: "合成部署凭据", account: "ops-bot", location: "ops.synthetic.internal", secret: SECRET_ALPHA },
    });
    expect(base.saved).toBe(true);
    const candidateId = await pendingCredential(w, "合成部署凭据", SECRET_BETA, { account: "ops-bot", location: "ops.synthetic.internal" });
    const app = await w.startServer();

    const dup = expectConsumerError(await app.mutate({ action: "accept", id: candidateId, version: 1 }));
    expect(dup.status).toBe(409);
    expect(dup.code).toBe("LIBRARY_DUPLICATE");
    expect(dup.message).toContain("已有相同位置");
    expect(dup.message).toContain("编辑原记录");
    for (const forbiddenText of [SECRET_ALPHA, SECRET_BETA, "fixture-alpha", "fixture-beta", "sealed:", "合成部署凭据"]) {
      expect(dup.message).not.toContain(forbiddenText);
    }
    expect(itemOf(w, candidateId)).toMatchObject({ state: "pending", version: 1 });
  });
});

describe("m6x library route · anti-enumeration desensitization and error sanitization", () => {
  it("跨项目受限/项目不存在/资料不存在/已删除在 accept 与 ignore 上返回完全一致的 404，零存在性泄露", async () => {
    const w = await makeWorld();
    const title = "合成内部转交文档";
    const location = "C:/synthetic-library/internal-handoff.md";
    const id = await pendingDoc(w, title, location);
    const app = await w.startServer();

    // Project B exists, item has no link to B; project nonexistent; item nonexistent; physically deleted record.
    const deletedCredId = await pendingCredential(w, "合成待删凭据", SECRET_ALPHA);
    await w.library.mutate({ action: "unlink", projectId: PROJECT_A, id: deletedCredId, version: 1 });
    await w.library.mutate({ action: "delete", id: deletedCredId, version: 2 });
    expect(itemOf(w, deletedCredId)).toBeUndefined();
    const deletedId = deletedCredId;

    for (const action of ["accept", "ignore"] as const) {
      const variants = [
        { action, projectId: PROJECT_B, id, version: 1 },
        { action, projectId: PROJECT_A, id: "missing-item-synthetic", version: 1 },
        { action, projectId: PROJECT_B, id: "missing-item-synthetic", version: 1 },
        { action, projectId: "proj-does-not-exist", id, version: 1 },
        { action, projectId: "proj-does-not-exist", id: "missing-item-synthetic", version: 1 },
        { action, projectId: PROJECT_A, id: deletedId, version: 1 },
      ];
      const results = [];
      for (const body of variants) results.push(await app.mutate(body));
      const errors = results.map(r => expectConsumerError(r));
      for (const err of errors) {
        expect(err.status).toBe(404);
        expect(err.code).toBe("LIBRARY_NOT_FOUND");
      }
      for (const r of results) {
        const parsed = JSON.parse(r.text) as { error: { code: string; message: string } };
        expect(JSON.stringify(parsed.error)).toBe(JSON.stringify((results[0]!.body as { error: unknown }).error));
        for (const leak of [title, location, "普通备注", PROJECT_A, "合成项目甲", "proj-alpha", "资料已更新", "不在当前项目"]) {
          expect(r.text).not.toContain(leak);
        }
      }
      expect(errors[0]!.message).toContain("刷新");
    }

    expect(itemOf(w, id)).toMatchObject({ state: "pending", version: 1 });
    expect(actionsOf(w, id)).toEqual(["propose"]);
  });

  it("凭据跨项目受限与凭据不存在同样脱敏，响应不含凭据标题、账号、密文或明文", async () => {
    const w = await makeWorld();
    const base = await w.library.mutate({
      action: "save", projectId: PROJECT_A, shared: false,
      input: { kind: "credential", title: "合成令牌甲", account: "cred-user-alpha", location: "cred.synthetic.internal", secret: SECRET_ALPHA },
    });
    expect(base.saved).toBe(true);
    // Fresh standalone pending credential linked to project A via link (so cross-project check can trigger):
    const linked = await w.library.mutate({
      action: "save", projectId: PROJECT_A,
      input: { kind: "credential", title: "合成令牌乙", account: "cred-user-beta", secret: SECRET_BETA },
    });
    expect(linked.saved).toBe(true);
    const credId = linked.id;
    const app = await w.startServer();

    const cross = await app.mutate({ action: "ignore", projectId: PROJECT_B, id: credId, version: 1 });
    const missing = await app.mutate({ action: "ignore", projectId: PROJECT_B, id: "missing-cred-synthetic", version: 1 });
    const e1 = expectConsumerError(cross);
    const e2 = expectConsumerError(missing);
    expect(e1).toEqual(e2);
    expect(e1.status).toBe(404);
    expect(e1.code).toBe("LIBRARY_NOT_FOUND");
    for (const body of [cross, missing]) {
      for (const secretFragment of [SECRET_ALPHA, SECRET_BETA, "fixture-alpha", "fixture-beta", "cred-user-alpha", "cred-user-beta", "合成令牌", "sealed:"]) {
        expect(body.text).not.toContain(secretFragment);
      }
    }
    expect(itemOf(w, credId)!.state).toBe("active");
  });

  it("内部异常统一 503 LIBRARY_UNAVAILABLE 不回内部细节；异常 LibraryError 的 code/status/message 受路由白名单约束", async () => {
    const w = await makeWorld();
    const id = await pendingDoc(w, "合成容错资料", "C:/synthetic-library/fault-doc.md");
    let fault: "none" | "internal" | "unknown-code" | "long-message" | "control-char" | "source" = "none";
    const service = wrapLibrary(w.library, {
      mutate: async (m: LibraryMutation) => {
        if (fault !== "none" && (m.action === "accept" || m.action === "ignore")) {
          if (fault === "internal") throw new Error(`SQLITE_IOERR at I:/private/control.sqlite ${SECRET_ALPHA}`);
          if (fault === "unknown-code") throw new LibraryError(`RAW_INTERNAL_${SECRET_ALPHA}`, "LIBRARY_SQL_LEAK" as never, 500);
          if (fault === "long-message") throw new LibraryError(`${"detail".repeat(40)}${SECRET_ALPHA}`, "LIBRARY_STALE", 409);
          if (fault === "control-char") throw new LibraryError(`bad\x00${SECRET_ALPHA}`, "LIBRARY_STATE_CONFLICT", 409);
          if (fault === "source") throw new LibraryError("来源已移除，请刷新资料。", "LIBRARY_SOURCE_INVALID", 409);
        }
        return w.library.mutate(m);
      },
    });
    const app = await w.startServer({ service });

    fault = "internal";
    for (const action of ["accept", "ignore"] as const) {
      const r = await app.mutate({ action, projectId: PROJECT_A, id, version: 1 });
      const err = expectConsumerError(r);
      expect(err).toEqual({ status: 503, code: "LIBRARY_UNAVAILABLE", message: "资料服务暂不可用，请稍后重试。" });
      for (const leak of ["SQLITE", "control.sqlite", "I:/private", SECRET_ALPHA, "fixture-alpha", "合成容错资料"]) {
        expect(r.text).not.toContain(leak);
      }
    }

    fault = "unknown-code";
    const unknownCode = expectConsumerError(await app.mutate({ action: "accept", projectId: PROJECT_A, id, version: 1 }));
    expect(unknownCode).toEqual({ status: 400, code: "LIBRARY_INVALID", message: "资料操作未完成，请刷新后重试。" });
    expect(unknownCode.message).not.toContain("LIBRARY_SQL_LEAK");
    expect(unknownCode.message).not.toContain("RAW_INTERNAL_");

    fault = "long-message";
    expect(expectConsumerError(await app.mutate({ action: "accept", projectId: PROJECT_A, id, version: 1 })))
      .toEqual({ status: 409, code: "LIBRARY_STALE", message: "资料已更新，请刷新后重试。" });

    fault = "control-char";
    const controlChar = expectConsumerError(await app.mutate({ action: "ignore", projectId: PROJECT_A, id, version: 1 }));
    expect(controlChar.status).toBe(409);
    expect(controlChar.code).toBe("LIBRARY_STATE_CONFLICT");
    expect(controlChar.message).not.toContain(SECRET_ALPHA);
    expect(controlChar.message).not.toContain("bad");

    fault = "source";
    expect(expectConsumerError(await app.mutate({ action: "ignore", projectId: PROJECT_A, id, version: 1 })))
      .toEqual({ status: 409, code: "LIBRARY_SOURCE_INVALID", message: "来源已移除，请刷新资料。" });

    expect(itemOf(w, id)).toMatchObject({ state: "pending", version: 1 });
    expect(actionsOf(w, id)).toEqual(["propose"]);
  });
});

describe("m6x library route · client disconnection handling", () => {
  it("真实 HTTP：客户端在 mutate 执行中断开，服务完成后不回写死连接；重连重放幂等收敛", async () => {
    const w = await makeWorld();
    const id = await pendingDoc(w, "合成断连资料", "C:/synthetic-library/disconnect-doc.md");
    const entered = deferred<void>();
    const release = deferred<void>();
    const service = wrapLibrary(w.library, {
      mutate: async (m: LibraryMutation) => {
        entered.resolve();
        await release.promise;
        return w.library.mutate(m);
      },
    });

    let writeHeadCalls = 0;
    let endCalls = 0;
    const closedOnServer = deferred<void>();
    let targetRes: http.ServerResponse | null = null;
    const handled = deferred<void>();
    const app = await w.startServer({
      service,
      onHandled: () => handled.resolve(),
      capture: (res, req) => {
        if (req.url?.includes("/library") && req.method === "POST") {
          targetRes = res;
          const origWriteHead = res.writeHead.bind(res);
          const origEnd = res.end.bind(res);
          res.writeHead = ((...args: unknown[]) => { writeHeadCalls += 1; return (origWriteHead as (...a: unknown[]) => unknown)(...args); }) as unknown as typeof res.writeHead;
          res.end = ((...args: unknown[]) => { endCalls += 1; return (origEnd as (...a: unknown[]) => unknown)(...args); }) as unknown as typeof res.end;
          res.once("close", () => closedOnServer.resolve());
        }
      },
    });

    const payload = JSON.stringify({ action: "accept", projectId: PROJECT_A, id, version: 1 });
    await new Promise<void>((resolve) => {
      const req = http.request({
        host: "127.0.0.1", port: app.port, path: `${API}/library`, method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), "x-synthetic-principal": "owner" },
      }, (res) => {
        res.on("data", () => {});
        res.on("end", () => resolve());
        res.on("error", () => resolve());
      });
      req.on("error", () => resolve());
      req.on("close", () => resolve());
      req.write(payload);
      req.end();
      // Destroy from the client side once the server-side mutate has actually started.
      void entered.promise.then(() => { req.destroy(); resolve(); });
    });

    await closedOnServer.promise;
    expect(targetRes).not.toBeNull();
    expect(targetRes!.destroyed).toBe(true);

    release.resolve();
    // Wait until the real panel handler promise has fully settled after the commit.
    await handled.promise;

    expect(writeHeadCalls).toBe(0);
    expect(endCalls).toBe(0);
    expect(itemOf(w, id)).toMatchObject({ state: "active", version: 2 });
    expect(actionsOf(w, id)).toEqual(["propose", "accept"]);

    // Client reconnects and retries the exact same old-version request: converges idempotently.
    const retry = await app.mutate({ action: "accept", projectId: PROJECT_A, id, version: 1 });
    expect(expectConsumerSuccess(retry)).toEqual({ saved: true, id, state: "active", idempotent: true });
    expect(itemOf(w, id)!.version).toBe(2);
    expect(actionsOf(w, id)).toEqual(["propose", "accept"]);
  });

  it("断开后才 settle 的成功/失败/未知异常均不写响应，已结束响应不重复写，已中断请求不读体", async () => {
    for (const outcome of ["resolve", "library-error", "unknown-error"] as const) {
      const resState: Record<string, unknown> = { destroyed: false, writableEnded: false, headersSent: false };
      const service = {
        mutate: vi.fn(async () => {
          resState.destroyed = true; // peer disconnects while service is working
          if (outcome === "library-error") throw new LibraryError("资料已更新，请刷新后重试。", "LIBRARY_STALE", 409);
          if (outcome === "unknown-error") throw new Error("internal socket/pipe failure detail");
          return { saved: true, id: "item-disconnect", state: "active", idempotent: false };
        }),
      };
      const direct = directRouteCtx({ service, body: { action: "accept", projectId: PROJECT_A, id: "item-disconnect", version: 1 }, res: resState });
      await expect(tryHandleLibraryRoutes(direct.ctx)).resolves.toBe(true);
      expect(direct.replies).toEqual([]);
      expect(direct.calls).toEqual(["requireOwner"]);
    }

    // Already ended or headers-sent response: never write a second envelope.
    for (const res of [{ destroyed: false, writableEnded: true, headersSent: true }, { destroyed: false, writableEnded: false, headersSent: true }]) {
      const direct = directRouteCtx({ service: { mutate: vi.fn(async () => ({ saved: true, id: "x" })) }, body: { action: "accept", id: "x", version: 1 }, res });
      await expect(tryHandleLibraryRoutes(direct.ctx)).resolves.toBe(true);
      expect(direct.replies).toEqual([]);
    }

    // Aborted request before body read: do not invoke readJsonBodyOrReply (which writes via raw sendJson on error).
    const aborted = directRouteCtx({ service: { mutate: vi.fn() }, body: { action: "accept" }, res: { destroyed: true } });
    (aborted.ctx.req as unknown as { aborted: boolean }).aborted = true;
    await expect(tryHandleLibraryRoutes(aborted.ctx)).resolves.toBe(true);
    expect(aborted.readJsonBodyOrReply).not.toHaveBeenCalled();
    expect(aborted.replies).toEqual([]);

    // Body reader itself throws/rejects after disconnect: swallowed safely without leaking or writing.
    const failingRead = directRouteCtx({
      service: { mutate: vi.fn() },
      readBody: async () => { throw new Error("ECONNRESET socket hang up internal"); },
      res: { destroyed: true },
    });
    await expect(tryHandleLibraryRoutes(failingRead.ctx)).resolves.toBe(true);
    expect(failingRead.replies).toEqual([]);
  });
});
