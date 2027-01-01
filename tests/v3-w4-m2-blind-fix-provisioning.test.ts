/**
 * W4 M2 blind-review fixes — provisioning saga regressions (RED R-1, ORANGE O-2/O-3, YELLOW Y-5).
 * Every case runs the real SuperfishEngine + real SteeringDispatcher + createPanelRequestHandler.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import { SteeringDispatcher } from "../src/app/steering-dispatcher.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  buildWaveBProvisioningPorts,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";

const OWNER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "human-owner-1" } };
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
  const dir = mkdtempSync(join(tmpdir(), "sf-w4-m2-blind-prov-"));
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

async function call(
  handler: PanelRequestHandler,
  method: string,
  path: string,
  opts: { readonly body?: unknown; readonly peer?: WebServerPeerLike | null } = {},
): Promise<{ status: number; body: any; text: string }> {
  let status = 0;
  let text = "";
  const peer = opts.peer === undefined ? OWNER : opts.peer === null ? undefined : opts.peer;
  const res: any = {
    destroyed: false, writableEnded: false,
    writeHead(code: number) { status = code; return this; },
    setHeader() { return this; }, end(payload?: unknown) {
      text = typeof payload === "string" ? payload : String(payload ?? "");
      this.writableEnded = true; return this;
    },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  const req: any = { method, url: path, headers: {}, ...(opts.body !== undefined ? { body: opts.body } : {}) };
  await handler(req, res, peer);
  let body: any = null;
  try { body = JSON.parse(text); } catch { body = null; }
  return { status, body, text };
}

function startBody(idempotencyKey: string, projectKey: string, overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey, name: "新伙伴小蓝", responsibility: "负责整理会议纪要",
    runtimeSpec: { deviceId: "dev_local", agentId: "agent_dsh" },
    projectKey, role: "worker",
    actor: "human:owner", onBehalfOf: "human:owner", recordedBy: "super-agent-pm",
    delegationRef: "tree-test/delegation",
    ...overrides,
  };
}

function newProject(fixture: HostFixture, key: string, name = `项目-${key}`) {
  const created = fixture.engine.createProject({ key, name, type: "code" }, "owner");
  if (!created.ok) throw new Error(`project create failed: ${created.code}`);
  return created.data;
}

function newDispatcher(fixture: HostFixture): SteeringDispatcher {
  const sessionController = {
    create: async (req: { sessionId?: string }) => ({ sessionId: String(req?.sessionId ?? "host-new-session") }),
    rename: async () => undefined,
    prompt: async () => ({ accepted: true, status: "delivered" }),
  };
  return new SteeringDispatcher({
    getSessionController: () => sessionController as never,
    engine: fixture.engine as never,
  });
}

function countAudit(fixture: HostFixture, action: string) {
  return fixture.storage.controlDb.prepare(
    `SELECT actor_kind, actor_id, on_behalf_of, recorded_by, delegation_ref FROM sf_audit
     WHERE action = ? ORDER BY rowid DESC LIMIT 1`,
  ).get(action) as { actor_kind: string; actor_id: string; on_behalf_of: string; recorded_by: string; delegation_ref: string } | undefined;
}

describe("W4 M2 blind-fix · R-1 incumbent PM/leader slot protection", () => {
  it("role=pm on a project with an incumbent PM → 409 ROLE_SLOT_OCCUPIED, incumbent intact, no saga completed", async () => {
    const f = openHost();
    const p = newProject(f, "p-r1-pm");
    const bot = f.engine.createBot({ name: "现任 PM BOT", kind: "agent" }, "owner");
    expect(bot.ok).toBe(true);
    const sess = f.engine.upsertSession({
      host: "dsh", sessionId: "host-incumbent-pm-1", botId: bot.data.botId,
      projectId: p.projectId, status: "active", title: "现任 PM 会话", skipAutoMatch: true,
    });
    expect(sess.ok).toBe(true);
    const member = f.engine.provisionProjectRole({
      projectKey: p.key, botId: bot.data.botId, role: "pm", sessionUid: sess.data.sessionUid,
      sessionTitle: "现任 PM 会话", assignedBy: "owner",
    });
    expect(member.ok).toBe(true);
    const incumbent = member.data;

    const dispatcher = newDispatcher(f);
    const handler = handlerFor(f, { steeringDispatcher: dispatcher });
    const res = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("r1-pm-occupied", p.key, { role: "pm", name: "新任伙伴PM" }),
    });
    expect(res.status).toBe(409);
    expect(res.body.ok).toBe(false);
    expect(res.body.code).toBe("ROLE_SLOT_OCCUPIED");
    expect(res.body.status).not.toBe("completed");

    const memberships = f.engine.listProjectMemberships(p.key);
    expect(memberships.ok).toBe(true);
    const pms = memberships.data.filter((m) => m.role === "pm");
    expect(pms).toHaveLength(1);
    expect(pms[0].membershipId).toBe(incumbent.membershipId);
    expect(pms[0].status).toBe("active");
    const session = f.engine.getSessionByUid(sess.data.sessionUid);
    expect(session.ok && session.data?.status).toBe("active");
    expect(session.ok && session.data?.projectId).toBe(p.projectId);
    expect(session.ok && session.data?.closeReason).toBeFalsy();
    const sagaCount = f.storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_partner_onboarding_sagas").get() as { n: number };
    expect(sagaCount.n).toBe(0);
    expect(f.engine.listBots().data.some((b) => b.name === "新任伙伴PM")).toBe(false);
    dispatcher.dispose();
  });

  it("port-level defense: a direct saga.start with role=pm on an occupied slot ends needs_recovery and changes nothing", async () => {
    const f = openHost();
    const p = newProject(f, "p-r1-port");
    const bot = f.engine.createBot({ name: "端口层现任 PM", kind: "agent" }, "owner");
    const sess = f.engine.upsertSession({
      host: "dsh", sessionId: "host-r1-port-pm", botId: bot.data.botId, projectId: p.projectId,
      status: "active", title: "端口层 PM 会话", skipAutoMatch: true,
    });
    expect(f.engine.provisionProjectRole({
      projectKey: p.key, botId: bot.data.botId, role: "pm", sessionUid: sess.data.sessionUid,
      sessionTitle: "端口层 PM 会话", assignedBy: "owner",
    }).ok).toBe(true);
    const dispatcher = newDispatcher(f);
    const ports = buildWaveBProvisioningPorts({
      prefix: DEFAULT_PANEL_API_PREFIX, engine: f.engine as never, ctx: {}, outbox: new EffectsOutbox(),
      controlDb: f.storage.controlDb, memoryDb: f.storage.memoryDb, dataDir: f.dir, steeringDispatcher: dispatcher,
    } as never);
    const { PartnerOnboardingSaga } = await import("../src/app/provisioning/partner-onboarding-saga.ts");
    const saga = new PartnerOnboardingSaga(f.storage.controlDb, ports as never);
    const view = await saga.start({
      idempotencyKey: "r1-port-direct", name: "端口层新 PM", responsibility: "x",
      runtimeSpec: {}, projectKey: p.key, role: "pm",
      actor: "human:owner", onBehalfOf: "human:owner", recordedBy: "super-agent-pm", delegationRef: "tree-test/delegation",
    } as never);
    expect(view.status).toBe("needs_recovery");
    expect(view.failedStep).toBe("profile");
    expect(view.botId).toBeNull();
    const s = f.engine.getSessionByUid(sess.data.sessionUid);
    expect(s.ok && s.data?.status).toBe("active");
    expect(f.engine.listProjectMemberships(p.key).data.filter((m) => m.role === "pm")).toHaveLength(1);
    dispatcher.dispose();
  });

  it("role=leader on an occupied stream leader slot → 409 and the incumbent leader session survives", async () => {
    const f = openHost();
    const p = newProject(f, "p-r1-leader");
    const streamId = "line-r1";
    // create a stream row for this leader slot
    f.storage.controlDb.prepare(
      "INSERT INTO sf_streams (stream_id, project_id, key, name, status, created_at) VALUES (?,?,?,?,?,?)",
    ).run(streamId, p.projectId, "line-r1", "工作线一", "active", new Date().toISOString());
    const bot = f.engine.createBot({ name: "现任 Leader BOT", kind: "agent" }, "owner");
    const sess = f.engine.upsertSession({
      host: "dsh", sessionId: "host-incumbent-leader-1", botId: bot.data.botId,
      projectId: p.projectId, status: "active", title: "现任 Leader 会话", skipAutoMatch: true,
    });
    const member = f.engine.provisionProjectRole({
      projectKey: p.key, botId: bot.data.botId, role: "leader", streamId,
      sessionUid: sess.data.sessionUid, sessionTitle: "现任 Leader 会话", assignedBy: "owner",
    });
    expect(member.ok).toBe(true);
    const handler = handlerFor(f, { steeringDispatcher: newDispatcher(f) });
    const res = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("r1-leader-occupied", p.key, { role: "leader", streamId, name: "新任伙伴Leader" }),
    });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("ROLE_SLOT_OCCUPIED");
    const s = f.engine.getSessionByUid(sess.data.sessionUid);
    expect(s.ok && s.data?.status).toBe("active");
  });
});

describe("W4 M2 blind-fix · O-2 saga port idempotency is anchored to sagaId, never to display name", () => {
  it("pre-existing same-name BOT in project A is untouched; same-name saga for project B creates its own new BOT", async () => {
    const f = openHost();
    const pa = newProject(f, "p-o2-a");
    const pb = newProject(f, "p-o2-b");
    const oldBot = f.engine.createBot({ name: "同名助手", kind: "agent" }, "owner");
    expect(oldBot.ok).toBe(true);
    const oldSess = f.engine.upsertSession({
      host: "dsh", sessionId: "host-old-helper", botId: oldBot.data.botId,
      projectId: pa.projectId, status: "active", title: "同名助手", skipAutoMatch: true,
    });
    expect(oldSess.ok).toBe(true);

    const handler = handlerFor(f, { steeringDispatcher: newDispatcher(f) });
    const res = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("o2-same-name-b", pb.key, { name: "同名助手" }),
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("completed");
    expect(res.body.botId).toBeTruthy();
    expect(res.body.botId).not.toBe(oldBot.data.botId);

    const oldAfter = f.engine.getBotDetail(oldBot.data.botId);
    expect(oldAfter.ok && oldAfter.data?.name).toBe("同名助手");
    const oldSessAfter = f.engine.getSessionByUid(oldSess.data.sessionUid);
    expect(oldSessAfter.ok && oldSessAfter.data?.projectId).toBe(pa.projectId);
    const admins = f.engine.listProjectMemberships(pb.key);
    expect(admins.ok && admins.data.some((m) => m.botId === res.body.botId && m.role === "worker")).toBe(true);
  });

  it("two different sagaIds with the same name both complete as independent records", async () => {
    const f = openHost();
    const p1 = newProject(f, "p-o2-dup-1");
    const p2 = newProject(f, "p-o2-dup-2");
    const handler = handlerFor(f, { steeringDispatcher: newDispatcher(f) });
    const a = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("o2-dup-k1", p1.key, { name: "同名二号伙伴" }),
    });
    const b = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("o2-dup-k2", p2.key, { name: "同名二号伙伴" }),
    });
    expect(a.body.status).toBe("completed");
    expect(b.body.status).toBe("completed");
    expect(a.body.botId).toBeTruthy();
    expect(b.body.botId).toBeTruthy();
    expect(a.body.botId).not.toBe(b.body.botId);
    expect(a.body.sessionUid).not.toBe(b.body.sessionUid);
  });

  it("same-saga step replay returns the originally created entities and creates no duplicates", async () => {
    const f = openHost();
    const p = newProject(f, "p-o2-replay");
    const dispatcher = newDispatcher(f);
    const handler = handlerFor(f, { steeringDispatcher: dispatcher });
    const res = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("o2-replay-k", p.key, { name: "重放伙伴" }),
    });
    expect(res.body.status).toBe("completed");
    const sagaId = String(res.body.sagaId);
    const beforeBots = f.engine.listBots().data.length;
    const ports = buildWaveBProvisioningPorts({
      prefix: DEFAULT_PANEL_API_PREFIX, engine: f.engine as never, ctx: {}, outbox: new EffectsOutbox(),
      controlDb: f.storage.controlDb, memoryDb: f.storage.memoryDb, dataDir: f.dir,
      steeringDispatcher: dispatcher,
    } as never);
    expect(ports).toBeTruthy();
    const again = await ports!.profile.createProfile({
      sagaId, idempotencyKey: "o2-replay-k", name: "重放伙伴", responsibility: "负责整理会议纪要",
    });
    expect(again.botId).toBe(res.body.botId);
    expect(again.createdNew).toBe(false);
    expect(f.engine.listBots().data.length).toBe(beforeBots);
  });
});

describe("W4 M2 blind-fix · O-3 saga audit carries the real four-slot attribution (not fake human)", () => {
  it("bot.create and project.role.assign audit rows are plugin actor + real owner on-behalf + non-null delegation", async () => {
    const f = openHost();
    const p = newProject(f, "p-o3");
    const handler = handlerFor(f, { steeringDispatcher: newDispatcher(f) });
    const res = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("o3-audit-k", p.key, { name: "审计伙伴" }),
    });
    expect(res.body.status).toBe("completed");
    for (const action of ["bot.create", "project.role.assign"]) {
      const row = countAudit(f, action);
      expect(row, `audit row for ${action}`).toBeTruthy();
      expect(row!.actor_kind).not.toBe("human");
      expect(row!.actor_kind).toBe("plugin");
      expect(row!.actor_id.startsWith("saga:")).toBe(true);
      expect(row!.on_behalf_of).toBe("human:owner");
      expect(row!.recorded_by).toBe("super-agent-pm");
      expect(row!.delegation_ref).toBe("tree-test/delegation");
    }
  });
});

describe("W4 M2 blind-fix · Y-5 role/streamId entry validation rejects before any side effect", () => {
  it("unknown role → 400 INVALID_ROLE, no BOT/session/saga half-product", async () => {
    const f = openHost();
    const p = newProject(f, "p-y5-role");
    const handler = handlerFor(f, { steeringDispatcher: newDispatcher(f) });
    const res = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("y5-bad-role", p.key, { role: "woker" }),
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_ROLE");
    expect(f.engine.listBots().data.some((b) => b.name === "新伙伴小蓝")).toBe(false);
    expect((f.storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_partner_onboarding_sagas").get() as { n: number }).n).toBe(0);
  });

  it("leader without streamId → 400 STREAM_REQUIRED before any side effect", async () => {
    const f = openHost();
    const p = newProject(f, "p-y5-leader");
    const handler = handlerFor(f, { steeringDispatcher: newDispatcher(f) });
    const res = await call(handler, "POST", "/superfish/api/v3/provisioning/partner-saga/start", {
      body: startBody("y5-leader-nostream", p.key, { role: "leader" }),
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("STREAM_REQUIRED");
    expect(f.engine.listBots().data.some((b) => b.name === "新伙伴小蓝")).toBe(false);
  });
});
