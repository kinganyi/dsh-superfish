/**
 * W24-M2 governance host wiring — proves the five W2-B/W2-C route groups are mounted on the
 * real `createPanelRequestHandler` production dispatch chain (not only their standalone
 * routers), that owner gates still hold, and that the W2-B provisioning placeholder can be
 * replaced by real host ports.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import { BudgetReservationLedger } from "../src/app/capabilities/budget-reservation.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";
import { hasWaveBProvisioningPorts, setWaveBProvisioningPorts } from "../src/host/routes/waveb-kernel-dispatch.ts";

const OWNER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "human-owner-1" } };
const OTHER: WebServerPeerLike = { id: "pet-peer", principal: { kind: "pet", id: "pet-1" } };

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

interface HostFixture {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
}

function openHost(): HostFixture {
  const dir = mkdtempSync(join(tmpdir(), "sf-w24-gov-"));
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
  const req: any = {
    method,
    url: path,
    headers: {},
    ...(opts.body !== undefined ? { body: opts.body } : {}),
  };
  await handler(req, res, peer);
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status, body, text };
}

const CAP_BASE = "/superfish/api/v3/w24-capabilities";
const FWD_BASE = "/superfish/api/v3/w24-forward";
const TRUTH_BASE = "/superfish/api/n1/w24/truth";
const PATH_BASE = "/superfish/api/n1/w24/paths";
const PATROL_BASE = "/superfish/api/n1/w24/library-patrol";

describe("W24-M2 host routes — production panel dispatch mounts all five route groups", () => {
  it("GET /v3/w24-capabilities/catalog is served through createPanelRequestHandler (not 404) with owner gate", async () => {
    const fixture = openHost();
    const handler = handlerFor(fixture, {
      ctx: {
        tools: {
          getAll: () => [
            {
              name: "demo_reader",
              description: "读取演示资料",
              inputSchema: { type: "object", properties: { q: { type: "string", description: "查询词" } }, required: ["q"] },
              readOnly: true,
            },
            { name: "internal_debug", description: "内部调试", internal: true },
          ],
        },
      },
    });

    const ok = await call(handler, "GET", `${CAP_BASE}/catalog`);
    expect(ok.status).toBe(200);
    expect(ok.body.ok).toBe(true);
    expect(ok.body.data.discoveredCount).toBe(2);
    expect(ok.body.data.filteredCount).toBe(1);
    expect(ok.body.data.items.map((x: any) => x.capabilityId)).toEqual(["host_tool:demo_reader"]);
    expect(ok.body.data.items[0].parameterSummary.total).toBe(1);

    const params = await call(handler, "GET", `${CAP_BASE}/catalog/host_tool:demo_reader/parameters`);
    expect(params.status).toBe(200);
    expect(params.body.data.parameterSummary.entries[0].name).toBe("q");

    // Non-owner principals and anonymous calls are refused before the pure router runs.
    const other = await call(handler, "GET", `${CAP_BASE}/catalog`, { peer: OTHER });
    expect(other.status).toBe(403);
    const anon = await call(handler, "GET", `${CAP_BASE}/catalog`, { peer: null });
    expect(anon.status).toBe(403);
  });

  it("budget reservation read + owner probe endpoints are mounted and gate writes", async () => {
    const fixture = openHost();
    const ledger = new BudgetReservationLedger();
    const handler = handlerFor(fixture, { w24BudgetReservations: ledger });

    const before = await call(handler, "GET", `${CAP_BASE}/budget-reservations`);
    expect(before.status).toBe(200);
    expect(before.body.data.pools).toEqual([]);

    const denied = await call(handler, "POST", `${CAP_BASE}/budget-reservations/probe`, {
      body: { poolId: "demo", capacity: 2 }, peer: OTHER,
    });
    expect(denied.status).toBe(403);

    const probe = await call(handler, "POST", `${CAP_BASE}/budget-reservations/probe`, {
      body: { poolId: "demo", capacity: 2 },
    });
    expect(probe.status).toBe(200);
    expect(probe.body.data.claim.ok).toBe(true);
    expect(probe.body.data.snapshot.pools[0].poolId).toBe("demo");
    // The same ledger instance is the host-injected one (shared with the capability gateway).
    expect(ledger.snapshot().pools[0]?.poolId).toBe("demo");
  });

  it("POST /v3/w24-forward/deliver and GET /receipts/:id are mounted; receipt is real and idempotent", async () => {
    const fixture = openHost();
    const created = fixture.engine.createBot({ name: "转发目标伙伴" }, "owner");
    if (!created.ok) throw new Error(created.message);
    const session = fixture.engine.upsertSession({
      host: "dsh", sessionId: "forward-host-1", title: "转发目标", botId: created.data.botId, status: "idle",
    });
    if (!session.ok) throw new Error(session.message);

    const promptSession = vi.fn(async () => ({
      ok: true as const, status: "queued" as const, requestId: "req-w24-1", hostSessionId: "forward-host-1",
    }));
    const handler = handlerFor(fixture, { steeringDispatcher: { promptSession } as never });

    const first = await call(handler, "POST", `${FWD_BASE}/deliver`, {
      body: { kind: "to_session", text: "请查收这条转达", targetSessionUid: session.data.sessionUid, requestId: "req-w24-1" },
    });
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(true);
    expect(first.body.data.status).toBe("queued");
    expect(first.body.data.requestId).toBe("req-w24-1");
    expect(promptSession).toHaveBeenCalledTimes(1);

    const receipt = await call(handler, "GET", `${FWD_BASE}/receipts/req-w24-1`);
    expect(receipt.status).toBe(200);
    expect(receipt.body.data.status).toBe("queued");

    const again = await call(handler, "POST", `${FWD_BASE}/deliver`, {
      body: { kind: "to_session", text: "请查收这条转达", targetSessionUid: session.data.sessionUid, requestId: "req-w24-1" },
    });
    expect(again.body.data.deduplicated).toBe(true);
    expect(promptSession).toHaveBeenCalledTimes(1);

    const missing = await call(handler, "GET", `${FWD_BASE}/receipts/never-sent`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("RECEIPT_NOT_FOUND");

    const denied = await call(handler, "POST", `${FWD_BASE}/deliver`, {
      body: { kind: "to_session", text: "x", targetSessionUid: session.data.sessionUid }, peer: OTHER,
    });
    expect(denied.status).toBe(403);
  });

  it("GET/POST /n1/w24/truth routes are mounted (search → reconcile → search finds the projected truth)", async () => {
    const fixture = openHost();
    const handler = handlerFor(fixture);

    const empty = await call(handler, "GET", `${TRUTH_BASE}/search?q=${encodeURIComponent("真相甲")}`);
    expect(empty.status).toBe(200);
    expect(empty.body.ok).toBe(true);
    expect(empty.body.data.count).toBe(0);

    const rec = await call(handler, "POST", `${TRUTH_BASE}/reconcile`, {
      body: { memories: [{ entry_id: "m-w24-1", title: "真相甲", body: "这是统一真相的内容" }], dryRun: false },
    });
    expect(rec.status).toBe(200);
    expect(rec.body.data.dryRun).toBe(false);
    expect(rec.body.data.counts.added).toBe(1);

    const hit = await call(handler, "GET", `${TRUTH_BASE}/search?q=${encodeURIComponent("真相甲")}`);
    expect(hit.body.data.count).toBe(1);

    const denied = await call(handler, "GET", `${TRUTH_BASE}/search?q=x`, { peer: null });
    expect(denied.status).toBe(403);
  });

  it("/n1/w24/paths roots list shows the real data root and POST /plan is a dry-run plan", async () => {
    const fixture = openHost();
    mkdirSync(join(fixture.dir, "mig-src"));
    writeFileSync(join(fixture.dir, "mig-src", "a.txt"), "hello w24 path");
    const handler = handlerFor(fixture);

    const roots = await call(handler, "GET", `${PATH_BASE}/roots`);
    expect(roots.status).toBe(200);
    expect(roots.body.ok).toBe(true);
    const dataRoot = roots.body.data.roots.find((r: any) => r.alias === "data");
    expect(dataRoot).toBeTruthy();
    expect(dataRoot.absPath).toBe(fixture.dir);
    expect(dataRoot.health.status).toBe("ok");

    const plan = await call(handler, "POST", `${PATH_BASE}/plan`, {
      body: { sourceRoot: join(fixture.dir, "mig-src"), targetRoot: join(fixture.dir, "mig-target"), fileRelPaths: ["a.txt"] },
    });
    expect(plan.status).toBe(200);
    expect(plan.body.data.dryRun).toBe(true);
    expect(plan.body.data.planId).toBeTruthy();
    expect(plan.body.data.files[0].rel).toBe("a.txt");

    const denied = await call(handler, "GET", `${PATH_BASE}/roots`, { peer: null });
    expect(denied.status).toBe(403);
  });

  it("/n1/w24/library-patrol preview + ingest use the injected library port (no fake data)", async () => {
    const fixture = openHost();
    const snapshot = vi.fn(() => ({ items: [{ kind: "document", title: "设计说明", state: "active" }] }));
    const propose = vi.fn(async () => ({ status: "pending", id: "lib-w24-1" }));
    const handler = handlerFor(fixture, { library: { snapshot, propose } as never });

    const preview = await call(handler, "GET", `${PATROL_BASE}/preview?projectId=proj-w24`);
    expect(preview.status).toBe(200);
    expect(preview.body.data.projectId).toBe("proj-w24");
    expect(preview.body.data.existingCount).toBe(1);
    expect(preview.body.data.allowedKinds).toContain("document");

    const refreshed = await call(handler, "POST", `${PATROL_BASE}/preview`, { body: { projectId: "proj-w24" } });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.data.projectId).toBe("proj-w24");

    const ingested = await call(handler, "POST", `${PATROL_BASE}/ingest`, {
      body: {
        projectId: "proj-w24",
        sessionUid: "sess-w24-1",
        candidates: [{ kind: "document", title: "新的资料", location: "D:/docs/new.pdf", note: "项目文档", environment: "local" }],
      },
    });
    expect(ingested.status).toBe(200);
    expect(ingested.body.data.proposedCount).toBe(1);

    const denied = await call(handler, "GET", `${PATROL_BASE}/preview?projectId=proj-w24`, { peer: null });
    expect(denied.status).toBe(403);
  });

  it("does not swallow neighbouring non-W24 routes: /overview still answers and an unknown n1 path stays 404", async () => {
    const fixture = openHost();
    const handler = handlerFor(fixture);
    const overview = await call(handler, "GET", "/superfish/api/overview");
    expect(overview.status).toBe(200);
    expect(overview.body.ok).toBe(true);

    const unknown = await call(handler, "GET", "/superfish/api/n1/w24/not-a-route");
    expect(unknown.status).toBe(404);
    expect(String(unknown.body?.error?.message ?? "")).toContain("Unknown SuperFish route");
  });
});

describe("W24-M2 provisioning ports — placeholder replaced, no fake success", () => {
  function startBody(key: string): Record<string, unknown> {
    return {
      idempotencyKey: key,
      name: "新伙伴小蓝",
      responsibility: "负责整理会议纪要",
      runtimeSpec: { deviceId: "dev_local", agentId: "agent_dsh" },
      projectKey: "proj-w24",
      role: "worker",
      actor: "human:owner",
      onBehalfOf: "human:owner",
      recordedBy: "super-agent-pm",
      delegationRef: "tree-5b7e58b406032108/m2-wave2-platform@m2-gov-ds",
    };
  }

  it("without host ports the saga gets the explicit safe failure (needs_recovery, not fake success)", async () => {
    const fixture = openHost();
    const handler = handlerFor(fixture);
    expect(hasWaveBProvisioningPorts(fixture.storage.controlDb)).toBe(false);

    const res = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("gov-prov-unconfigured-1"),
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("needs_recovery");
    expect(res.body.failedStep).toBe("profile");
    expect(res.body.botId).toBeNull();
  });

  it("after setWaveBProvisioningPorts the saga runs all three steps with the injected ids (no throw placeholder)", async () => {
    const fixture = openHost();
    const handler = handlerFor(fixture);
    const order: string[] = [];
    setWaveBProvisioningPorts(fixture.storage.controlDb, {
      profile: { createProfile: async () => { order.push("profile"); return { botId: "bot-real-1", createdNew: true }; } },
      session: { ensureSession: async () => { order.push("session"); return { sessionUid: "sess-real-1", createdNew: true }; } },
      membership: { ensureMembership: async () => { order.push("membership"); return { membershipId: "mem-real-1", createdNew: true }; } },
    });

    const res = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("gov-prov-injected-1"),
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("completed");
    expect(res.body.botId).toBe("bot-real-1");
    expect(res.body.sessionUid).toBe("sess-real-1");
    expect(res.body.membershipId).toBe("mem-real-1");
    expect(order).toEqual(["profile", "session", "membership"]);
  });

  it("panel handler registers host provisioning ports when the host dispatcher is present; profile step really creates a bot", async () => {
    const fixture = openHost();
    const dispatcher = {
      spawnRoleSession: vi.fn(async () => ({ ok: false as const, code: "HOST_SESSION_UNAVAILABLE", message: "宿主未提供会话" })),
      provisionProjectRole: vi.fn(async () => ({ ok: false as const, code: "NOT_CALLED", message: "not called" })),
    };
    const handler = handlerFor(fixture, { steeringDispatcher: dispatcher as never });
    expect(hasWaveBProvisioningPorts(fixture.storage.controlDb)).toBe(true);

    const res = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("gov-prov-real-profile-1"),
    });
    // The profile step created a real bot through engine.createBot; the unconfigured session port then fails honestly.
    expect(res.body.botId).toBeTruthy();
    expect(res.body.failedStep).toBe("session");
    const bots = fixture.engine.listBots();
    expect(bots.ok && bots.data.some((b) => b.name === "新伙伴小蓝")).toBe(true);
  });
});
