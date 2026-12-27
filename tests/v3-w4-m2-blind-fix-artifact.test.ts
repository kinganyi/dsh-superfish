/**
 * W4 M2 blind-review fixes — O-1 `/artifacts/from-presented-ref` real artifact-ledger write.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import { getW24SyncHub, resetW24SyncHubForTests } from "../src/app/sync/w24-sync-hub.ts";
import {
  createPanelRequestHandler, DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler, type WebServerPeerLike,
} from "../src/host/panel-routes.ts";

const OWNER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "human-owner-1" } };
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) { try { cleanups.pop()!(); } catch { /* best effort */ } }
  resetW24SyncHubForTests();
});
beforeEach(() => resetW24SyncHubForTests());

interface HostFixture { readonly dir: string; readonly storage: SqliteStorage; readonly engine: SuperfishEngine }

function openHost(): HostFixture {
  const dir = mkdtempSync(join(tmpdir(), "sf-w4-m2-blind-art-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  ensureMigrations(storage.controlDb, "control");
  ensureMigrations(storage.memoryDb, "memory");
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => storage.close());
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return { dir, storage, engine };
}

function handlerFor(f: HostFixture, extra: Record<string, unknown> = {}): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX, engine: f.engine as never, ctx: {}, outbox: new EffectsOutbox(),
    controlDb: f.storage.controlDb, memoryDb: f.storage.memoryDb, dataDir: f.dir, ...extra,
  } as never);
}

async function call(handler: PanelRequestHandler, method: string, path: string, body?: unknown) {
  let status = 0; let text = "";
  const res: any = {
    destroyed: false, writableEnded: false,
    writeHead(code: number) { status = code; return this; }, setHeader() { return this; },
    end(payload?: unknown) { text = typeof payload === "string" ? payload : String(payload ?? ""); this.writableEnded = true; return this; },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  const req: any = { method, url: path, headers: {}, ...(body !== undefined ? { body } : {}) };
  await handler(req, res, OWNER);
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { status, body: parsed, text };
}

function seedPresented(f: HostFixture) {
  writeFileSync(join(f.dir, "report.md"), "# 报告正文\n\n交付内容。\n", "utf8");
  const p = f.engine.createProject({ key: "p-o1", name: "O1 项目", type: "code", rootPath: f.dir }, "owner");
  if (!p.ok) throw new Error(p.code);
  const b = f.engine.createBot({ name: "O1 作者", kind: "agent" }, "owner");
  if (!b.ok) throw new Error(b.code);
  const s = f.engine.upsertSession({
    host: "dsh", sessionId: "host-o1", botId: b.data.botId, projectId: p.data.projectId,
    status: "active", title: "O1 会话", cwd: f.dir, skipAutoMatch: true,
  });
  if (!s.ok) throw new Error(s.code);
  const ctx = {
    sessionQuery: {
      readEvent: async ({ sessionId, seq }: { sessionId: string; seq: number }) => {
        if (sessionId !== "host-o1" || seq !== 7) return null;
        return { target: { type: "deliverables/presented", data: { turn: 1, callId: "c1", files: [{ path: "report.md", description: "报告文件" }] } } };
      },
    },
  };
  return { project: p.data, session: s.data, ctx, actionUrl: "api/present.open?sessionId=host-o1&seq=7&index=0" };
}

function countOutcomeRows(f: HostFixture) {
  const db = f.storage.controlDb;
  return {
    deliveries: Number((db.prepare("SELECT COUNT(*) AS c FROM sf_outcome_deliveries").get() as { c: number }).c),
    outcomes: Number((db.prepare("SELECT COUNT(*) AS c FROM sf_outcome_requests").get() as { c: number }).c),
    snaps: Number((db.prepare("SELECT COUNT(*) AS c FROM sf_artifact_snapshots").get() as { c: number }).c),
  };
}

describe("W4 M2 blind-fix · O-1 from-presented-ref writes the real artifact ledger", () => {
  it("valid same-source ref → real delivery/outcome/snapshot rows and real deliveryId returned", async () => {
    const f = openHost();
    const seeded = seedPresented(f);
    const handler = handlerFor(f, { ctx: seeded.ctx });
    const res = await call(handler, "POST", "/superfish/api/v3/artifacts/from-presented-ref", {
      action: "submit_artifact", projectId: "p-o1", input: { actionUrl: seeded.actionUrl },
    });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    const data = res.body.data;
    expect(data.saved).toBe(true);
    expect(typeof data.deliveryId).toBe("string");
    expect(data.deliveryId.length).toBeGreaterThan(4);
    expect(data.outcomeId).toBeTruthy();
    expect(data.snapshotSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(data.kind).toBe("presented");

    const db = f.storage.controlDb;
    const delivery = db.prepare("SELECT * FROM sf_outcome_deliveries WHERE delivery_id = ?").get(data.deliveryId) as
      | { outcome_id: string; uri: string; title: string; source_kind: string }
      | undefined;
    expect(delivery).toBeTruthy();
    expect(delivery!.outcome_id).toBe(data.outcomeId);
    expect(delivery!.uri).toContain("report.md");
    expect(delivery!.source_kind).toBe("presented_ref");
    const snap = db.prepare("SELECT * FROM sf_artifact_snapshots WHERE delivery_id = ?").get(data.deliveryId) as
      | { snapshot_sha256: string; size_bytes: number }
      | undefined;
    expect(snap).toBeTruthy();
    const sha = createHash("sha256").update("# 报告正文\n\n交付内容。\n").digest("hex");
    expect(snap!.snapshot_sha256).toBe(sha);

    // The only delivery.changed event is the true save, with the real delivery resource key.
    const events = getW24SyncHub().readSince(0).events;
    expect(events.some((e) => e.topic === "delivery.changed" && e.resourceKey === `delivery:${data.deliveryId}`)).toBe(true);
  });

  it("a well-formed ref whose session/event does not exist → 404, zero rows, no delivery.changed broadcast", async () => {
    const f = openHost();
    const seeded = seedPresented(f);
    const before = countOutcomeRows(f);
    const handler = handlerFor(f, { ctx: seeded.ctx });
    const res = await call(handler, "POST", "/superfish/api/v3/artifacts/from-presented-ref", {
      action: "submit_artifact", projectId: "p-o1",
      input: { actionUrl: "api/present.open?sessionId=sess-never-exists&seq=12345&index=777" },
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.data).toBeNull();
    expect(countOutcomeRows(f)).toEqual(before);
    expect(getW24SyncHub().lastSeq).toBe(0);
  });

  it("missing project context that cannot be derived from the ref → 400 ARTIFACT_PROJECT_REQUIRED and zero writes", async () => {
    const f = openHost();
    writeFileSync(join(f.dir, "report.md"), "# x\n", "utf8");
    const b = f.engine.createBot({ name: "O1 无项目", kind: "agent" }, "owner");
    const s = f.engine.upsertSession({
      host: "dsh", sessionId: "host-o1-noproj", botId: b.ok ? b.data.botId : "", status: "active",
      title: "无项目", cwd: f.dir, skipAutoMatch: true,
    });
    const ctx = { sessionQuery: { readEvent: async () => ({ target: { type: "deliverables/presented", data: { files: [{ path: "report.md" }] } } }) } };
    const before = countOutcomeRows(f);
    const res = await call(handlerFor(f, { ctx }), "POST", "/superfish/api/v3/artifacts/from-presented-ref", {
      action: "submit_artifact", input: { actionUrl: "api/present.open?sessionId=host-o1-noproj&seq=1&index=0" },
    });
    expect(s.ok).toBe(true);
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe("ARTIFACT_PROJECT_REQUIRED");
    expect(countOutcomeRows(f)).toEqual(before);
  });

  it("the same valid ref submitted twice is idempotent (same deliveryId, no duplicate rows)", async () => {
    const f = openHost();
    const seeded = seedPresented(f);
    const handler = handlerFor(f, { ctx: seeded.ctx });
    const body = { action: "submit_artifact", projectId: "p-o1", input: { actionUrl: seeded.actionUrl } };
    const first = await call(handler, "POST", "/superfish/api/v3/artifacts/from-presented-ref", body);
    const second = await call(handler, "POST", "/superfish/api/v3/artifacts/from-presented-ref", body);
    expect(first.status).toBe(200); expect(second.status).toBe(200);
    expect(second.body.data.deliveryId).toBe(first.body.data.deliveryId);
    expect(countOutcomeRows(f).deliveries).toBe(1);
  });
});
