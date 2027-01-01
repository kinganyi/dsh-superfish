/**
 * Gate-Sample 单点总装 integration test (v3 unified dispatch).
 *
 * Covers: 0052..0055 migrations reach control user_version 55; the `/superfish/api/v3`
 * dispatcher rejects non-owner peers; a plain HTTP request never auto-seeds demo data;
 * the preview-asset whitelist rejects unknown names; preview-feedback persists a round-trip;
 * and the three sample backends are reachable through the single panel protocol path.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { seedSample1Preview } from "../src/app/artifacts/seed-sample1.ts";
import { seedSample2Preview } from "../src/storage/placement-store.ts";
import { seedSample3Preview } from "../src/host/routes/one-self-routes.ts";
import { createPanelRequestHandler } from "../src/host/panel-routes.ts";
import { getOrCreateSampleV3Runtime } from "../src/host/routes/sample-v3-dispatch.ts";
import type { PanelRouteDeps } from "../src/host/route-helpers.ts";

const cleanupTasks: Array<() => void> = [];
let root = "";
let db: SqlDatabase;
let dataDir = "";

const OWNER_PEER = { id: "integration-owner", principal: { kind: "owner", id: "integration-owner" } };
const GUEST_PEER = { id: "integration-guest", principal: { kind: "guest", id: "integration-guest" } };

interface CapturedResponse {
  readonly status: number;
  readonly headers: Record<string, unknown>;
  readonly text: string;
  json(): any;
}

function makeResponse(): { res: any; captured: CapturedResponse } {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  const state = { status: 0, headers: {} as Record<string, unknown> };
  stream.on("data", (c: Buffer | string) => chunks.push(Buffer.from(c)));
  const res: any = stream;
  res.writeHead = (code: number, headers?: Record<string, unknown>) => {
    state.status = code;
    if (headers) for (const [k, v] of Object.entries(headers)) state.headers[k.toLowerCase()] = v;
    return res;
  };
  res.setHeader = (k: string, v: unknown) => {
    state.headers[k.toLowerCase()] = v;
  };
  return {
    res,
    captured: {
      get status() { return state.status; },
      get headers() { return state.headers; },
      get text() { return Buffer.concat(chunks).toString("utf8"); },
      json() { return JSON.parse(Buffer.concat(chunks).toString("utf8")); },
    },
  };
}

async function call(
  handler: (req: any, res: any, peer?: any) => Promise<void>,
  method: string,
  url: string,
  options: { body?: Record<string, unknown>; peer?: unknown } = {},
): Promise<CapturedResponse> {
  const req: any = { method, url, headers: {} };
  if (options.body !== undefined) req.body = options.body;
  const { res, captured } = makeResponse();
  await handler(req, res, options.peer);
  await new Promise<void>((r) => setImmediate(r));
  return captured;
}

function depsFor(targetDb: SqlDatabase, targetDataDir: string): PanelRouteDeps {
  return {
    prefix: "/superfish/api",
    engine: {} as never,
    ctx: {} as never,
    outbox: {} as never,
    controlDb: targetDb,
    dataDir: targetDataDir,
    allowUnauthenticatedLocalOwner: false,
  } as unknown as PanelRouteDeps;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sf3-sample-integration-"));
  dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  db = openSqlite(join(dataDir, "control.sqlite"));
  ensureMigrations(db, "control");
  seedSample1Preview(db, { mediaDir: join(dataDir, "seed-media") });
  seedSample2Preview(db);
  seedSample3Preview(db, dataDir);
  cleanupTasks.push(() => {
    try { db.close(); } catch { /* ignore */ }
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
});

afterAll(() => {
  while (cleanupTasks.length > 0) cleanupTasks.pop()!();
});

describe("Gate-Sample 0052..0055 formal migrations", () => {
  it("control user_version is 55 and the three sample table families exist (48 new tables)", () => {
    const v = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    expect(v).toBe(Math.max(...loadMigrations("control").map((m) => m.version)));

    const files = [
      "../src/storage/migrations/control/0052_v67_sample1_artifact_tables.sql",
      "../src/storage/migrations/control/0053_v68_sample2_forward_provisioning_tables.sql",
      "../src/storage/migrations/control/0054_v69_one_self_onboarding_tables.sql",
    ];
    const expected: string[] = [];
    for (const f of files) {
      const sql = readFileSync(new URL(f, import.meta.url), "utf8");
      for (const m of sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+([A-Za-z0-9_]+)/g)) expected.push(m[1]);
    }
    expect(expected.length).toBe(48);
    const present = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((r) => r.name),
    );
    for (const name of expected) expect(present.has(name), name).toBe(true);
    expect(present.has("sf_art_v3_krs")).toBe(true);
    expect(present.has("sf_forward_records")).toBe(true);
    expect(present.has("sf_os_home_inbox")).toBe(true);
    expect(String(db.prepare("PRAGMA integrity_check").get().integrity_check)).toBe("ok");
  });
});

describe("unified /v3 panel dispatch", () => {
  it("rejects a non-owner peer on /superfish/api/v3 (403, no data leak)", async () => {
    const handler = createPanelRequestHandler(depsFor(db, dataDir));
    const r = await call(handler, "GET", "/superfish/api/v3/project-overview?projectKey=proj_yanwen_ep3", {
      peer: GUEST_PEER,
    });
    expect(r.status).toBe(403);
    expect(r.json().ok).toBe(false);
    expect(r.json().error.code).toBe("OWNER_REQUIRED");
    expect(r.json().data).toBeNull();
  });

  it("routes all three sample backends through one handler and returns non-empty data", async () => {
    const handler = createPanelRequestHandler(depsFor(db, dataDir));
    const s1 = await call(handler, "GET", "/superfish/api/v3/project-overview?projectKey=proj_yanwen_ep3", { peer: OWNER_PEER });
    expect(s1.status).toBe(200);
    expect(s1.json().ok).toBe(true);
    expect(s1.json().data.title).toBe("言纹 · 第 3 集交付");
    expect(s1.json().data.pendingItems.length).toBeGreaterThan(0);

    const s2 = await call(handler, "GET", "/superfish/api/v3/context-card?sessionUid=sess_writer", { peer: OWNER_PEER });
    expect(s2.status).toBe(200);
    expect(s2.json().ok).toBe(true);
    expect(s2.json().data.projectKey).toBe("proj_yanwen_ep3");

    const s3 = await call(handler, "GET", "/superfish/api/v3/home/overview", { peer: OWNER_PEER });
    expect(s3.status).toBe(200);
    expect(s3.json().ok).toBe(true);
    expect(String(s3.json().data.greeting)).toContain("超级肥鱼");
  });

  it("a plain HTTP request only ensures schema and never auto-seeds demo data", async () => {
    const freshDir = mkdtempSync(join(tmpdir(), "sf3-sample-integration-fresh-"));
    cleanupTasks.push(() => { try { rmSync(freshDir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const freshDb = openSqlite(join(freshDir, "control.sqlite"));
    cleanupTasks.push(() => { try { freshDb.close(); } catch { /* ignore */ } });
    ensureMigrations(freshDb, "control");
    const handler = createPanelRequestHandler(depsFor(freshDb, freshDir));
    const r = await call(handler, "GET", "/superfish/api/v3/project-overview?projectKey=proj_yanwen_ep3", { peer: OWNER_PEER });
    expect([200, 404]).toContain(r.status);
    const n = Number((freshDb.prepare("SELECT COUNT(*) AS n FROM sf_art_v3_projects").get() as { n: number }).n);
    expect(n).toBe(0);
    const inbox = Number((freshDb.prepare("SELECT COUNT(*) AS n FROM sf_os_home_inbox").get() as { n: number }).n);
    expect(inbox).toBe(0);
  });

  it("getOrCreateSampleV3Runtime returns the same runtime for the same db instance", () => {
    const a = getOrCreateSampleV3Runtime({ db, dataDir });
    const b = getOrCreateSampleV3Runtime({ db, dataDir });
    expect(a).toBe(b);
  });
});

describe("preview assets and local preview feedback", () => {
  it("serves only whitelisted preview asset names and rejects unknown names", async () => {
    mkdirSync(join(dataDir, "preview-assets"), { recursive: true });
    writeFileSync(join(dataDir, "preview-assets", "m1-full.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    const handler = createPanelRequestHandler(depsFor(db, dataDir));

    const good = await call(handler, "GET", "/superfish/api/v3/preview-assets/m1-full.png", { peer: OWNER_PEER });
    expect(good.status).toBe(200);
    expect(String(good.headers["content-type"])).toBe("image/png");
    expect(String(good.headers["cache-control"])).toBe("no-store");
    expect(good.text.length).toBe(8);

    const bad = await call(handler, "GET", "/superfish/api/v3/preview-assets/not-whitelisted.png", { peer: OWNER_PEER });
    expect(bad.status).toBe(404);
    expect(bad.json().ok).toBe(false);
    expect(bad.json().error.code).toBe("PREVIEW_ASSET_NOT_FOUND");
  });

  it("preview-feedback persists a POST and reads it back on a later GET", async () => {
    const handler = createPanelRequestHandler(depsFor(db, dataDir));
    const before = await call(handler, "GET", "/superfish/api/v3/preview-feedback", { peer: OWNER_PEER });
    expect(before.status).toBe(200);
    expect(before.json().ok).toBe(true);

    const saved = await call(handler, "POST", "/superfish/api/v3/preview-feedback", {
      peer: OWNER_PEER,
      body: { choiceKey: "portraitMainRole", optionValue: "calm-main" },
    });
    expect(saved.status).toBe(200);
    expect(saved.json().data.saved).toBe(true);
    expect(saved.json().data.feedback.portraitMainRole).toBe("calm-main");

    const after = await call(handler, "GET", "/superfish/api/v3/preview-feedback", { peer: OWNER_PEER });
    expect(after.json().data.portraitMainRole).toBe("calm-main");

    const badKey = await call(handler, "POST", "/superfish/api/v3/preview-feedback", {
      peer: OWNER_PEER,
      body: { choiceKey: "not-a-choice", optionValue: "x" },
    });
    expect(badKey.status).toBe(400);
    expect(badKey.json().error.code).toBe("PREVIEW_FEEDBACK_KEY_INVALID");
  });
});
