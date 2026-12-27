/**
 * W24 M2 integration wiring — real-chain coverage for the PM integration pass:
 *  1) `GET /superfish/api/sync/events` is reachable through createPanelRequestHandler with
 *     the exact path/query the client SyncChannel requests.
 *  2) A successful non-GET panel write auto-publishes its mapped topic to the W24SyncHub;
 *     a GET does not publish and a failed write does not publish.
 *  3) `POST /superfish/api/v3/artifacts/from-presented-ref` is actually mounted (W2-D caller
 *     otherwise 404s): valid presented ref accepted, invalid ref rejected, non-owner denied.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";
import { getW24SyncHub, resetW24SyncHubForTests, topicForWritePath } from "../src/app/sync/w24-sync-hub.ts";

const OWNER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "human-owner-1" } };
const OTHER: WebServerPeerLike = { id: "pet-peer", principal: { kind: "pet", id: "pet-1" } };

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
  resetW24SyncHubForTests();
});

beforeEach(() => {
  resetW24SyncHubForTests();
});

interface HostFixture {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
}

function openHost(): HostFixture {
  const dir = mkdtempSync(join(tmpdir(), "sf-w24-m2-int-"));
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
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: fixture.engine as never,
    ctx: {},
    outbox: new EffectsOutbox(),
    controlDb: fixture.storage.controlDb,
    memoryDb: fixture.storage.memoryDb,
    dataDir: fixture.dir,
    ...extra,
  } as never);
}

interface PanelReply {
  readonly status: number;
  readonly body: any;
  readonly text: string;
}

async function call(
  handler: PanelRequestHandler,
  method: string,
  path: string,
  opts: { readonly body?: unknown; readonly peer?: WebServerPeerLike | null } = {},
): Promise<PanelReply> {
  let status = 0;
  let text = "";
  const peer = opts.peer === undefined ? OWNER : opts.peer === null ? undefined : opts.peer;
  const res: any = {
    destroyed: false,
    writableEnded: false,
    writeHead(code: number) { status = code; return this; },
    setHeader() { return this; },
    end(payload?: unknown) {
      text = typeof payload === "string" ? payload : String(payload ?? "");
      this.writableEnded = true;
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  const req: any = { method, url: path, headers: {}, ...(opts.body !== undefined ? { body: opts.body } : {}) };
  await handler(req, res, peer);
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status, body, text };
}

describe("W24 M2 · /sync/events long-poll is mounted on the production panel dispatch", () => {
  it("GET /superfish/api/sync/events?cursor=0&waitMs=0 returns the hub events (client URL shape)", async () => {
    const fixture = openHost();
    const hub = getW24SyncHub();
    hub.publish("project.changed", "/projects/p1");

    // This is byte-for-byte the default URL SyncChannel builds: baseUrl "" + eventsPath
    // "/superfish/api/sync/events" + "?cursor=<n>&waitMs=<n>" (SyncChannel.#request).
    const reply = await call(handlerFor(fixture), "GET", "/superfish/api/sync/events?cursor=0&waitMs=0");

    expect(reply.status).toBe(200);
    expect(reply.body.ok).toBe(true);
    expect(reply.body.data.events.some((e: any) => e.topic === "project.changed")).toBe(true);
    expect(typeof reply.body.data.cursor).toBe("number");
  });

  it("the /v3/sync/events alias is matched before the /v3 sample dispatch and stays owner-gated", async () => {
    const fixture = openHost();
    const handler = handlerFor(fixture);
    const healthy = await call(handler, "GET", "/superfish/api/v3/sync/events?cursor=0&waitMs=0");
    expect(healthy.status).toBe(200);
    expect(healthy.body.ok).toBe(true);

    const denied = await call(handler, "GET", "/superfish/api/sync/events?cursor=0&waitMs=0", { peer: OTHER });
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("OWNER_REQUIRED");
  });

  it("non-GET on /sync/events is rejected by the sync handler (405), not routed as a write", async () => {
    const fixture = openHost();
    const reply = await call(handlerFor(fixture), "POST", "/superfish/api/sync/events?cursor=0&waitMs=0", { body: {} });
    expect(reply.status).toBe(405);
    expect(reply.body.error.code).toBe("W24_SYNC_METHOD_NOT_ALLOWED");
    expect(getW24SyncHub().lastSeq).toBe(0);
  });
});

describe("W24 M2 · successful non-GET write auto-publishes its sync topic", () => {
  it("POST /superfish/api/n1/projects (real write endpoint) pushes project.changed to a waiting subscriber", async () => {
    const fixture = openHost();
    const hub = getW24SyncHub();
    const before = hub.lastSeq;
    const waiting = hub.waitForEvents(before, 2000);

    const reply = await call(handlerFor(fixture), "POST", "/superfish/api/n1/projects", { body: { name: "M2 集成写广播" } });
    expect(reply.status).toBe(200);
    expect(reply.body.ok).toBe(true);

    const woke = await waiting;
    expect(woke.events.some((e) => e.seq > before && e.topic === "project.changed")).toBe(true);
    expect(hub.readSince(before).events.some((e) => e.topic === "project.changed")).toBe(true);
  });

  it("GET requests never broadcast (a read of the same namespace leaves lastSeq untouched)", async () => {
    const fixture = openHost();
    const hub = getW24SyncHub();
    const handler = handlerFor(fixture);
    await call(handler, "POST", "/superfish/api/n1/projects", { body: { name: "M2 只读不广播" } });
    const afterWrite = hub.lastSeq;
    expect(afterWrite).toBeGreaterThan(0);

    const read = await call(handler, "GET", "/superfish/api/n1/projects");
    expect(read.status).toBe(200);
    expect(hub.lastSeq).toBe(afterWrite);
  });

  it("a failed write (4xx / ok:false) does not publish", async () => {
    const fixture = openHost();
    const hub = getW24SyncHub();
    const reply = await call(handlerFor(fixture), "POST", "/superfish/api/n1/projects", { body: {} });
    expect(reply.status).toBeGreaterThanOrEqual(400);
    expect(reply.body.ok).toBe(false);
    expect(hub.lastSeq).toBe(0);
  });

  it("topicForWritePath covers the write namespace used by the mounting proof", () => {
    expect(topicForWritePath("POST", "/n1/projects")).toBe("project.changed");
    expect(topicForWritePath("POST", "/v3/artifacts/from-presented-ref")).toBe("delivery.changed");
    expect(topicForWritePath("GET", "/n1/projects")).toBeNull();
  });
});

describe("W24 M2 · POST /superfish/api/v3/artifacts/from-presented-ref is mounted with the real resolver", () => {
  const ACTION_URL = "api/present.open?sessionId=host-live-1&seq=3&index=0";

  it("accepts a valid presented ref and returns the parsed coordinates (W2-D caller body shape)", async () => {
    const fixture = openHost();
    const reply = await call(handlerFor(fixture), "POST", "/superfish/api/v3/artifacts/from-presented-ref", {
      body: { action: "submit_artifact", projectId: "proj_1", input: { actionUrl: ACTION_URL } },
    });
    expect(reply.status).toBe(200);
    expect(reply.body.ok).toBe(true);
    expect(reply.body.data).toMatchObject({
      saved: true, kind: "presented", sessionId: "host-live-1", seq: 3, index: 0,
    });
  });

  it("rejects an invalid ref (absolute URL origin) with 400 and a resolver error code", async () => {
    const fixture = openHost();
    const reply = await call(handlerFor(fixture), "POST", "/superfish/api/v3/artifacts/from-presented-ref", {
      body: { action: "submit_artifact", input: { actionUrl: "https://evil.example/api/present.open?sessionId=s&seq=1&index=0" } },
    });
    expect(reply.status).toBe(400);
    expect(reply.body.ok).toBe(false);
    expect(reply.body.error.code).toBe("PRESENTED_REF_ORIGIN_REJECTED");
  });

  it("rejects a non-owner before the handler runs (owner gate preserved)", async () => {
    const fixture = openHost();
    const reply = await call(handlerFor(fixture), "POST", "/superfish/api/v3/artifacts/from-presented-ref", {
      body: { action: "submit_artifact", input: { actionUrl: ACTION_URL } },
      peer: OTHER,
    });
    expect(reply.status).toBe(403);
    expect(reply.body.error.code).toBe("OWNER_REQUIRED");
  });
});
