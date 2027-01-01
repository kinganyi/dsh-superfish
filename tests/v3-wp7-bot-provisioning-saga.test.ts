/**
 * Sample 2 Backend — WP7 quick-create 3-field provisioning saga + runtime batch tests.
 *
 * Covers:
 *  - 3-step saga ends in project roster (create_profile -> bind_session -> join_roster);
 *  - same clientRequestId posted 3 times adds only 1 BOT / 1 session binding / 1 roster row;
 *  - failure injected at step 2 is recorded and a retry resumes without redoing create_profile;
 *  - device x agent mismatch is rejected 400; non-owner 403;
 *  - runtime preview does not write; apply writes session-only overrides, never sf_bots default.
 */
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { ensureSample2Schema, seedSample2Preview, getContextCard, readBotRuntimeBySession } from "../src/storage/placement-store.ts";
import { Sample2BotProvisioningService } from "../src/storage/bot-provisioning-store.ts";
import { createSample2Backend, type Sample2BackendHandle } from "../src/host/routes/forward-routes.ts";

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

function freshDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* closed */
    }
  });
  ensureMigrations(db, "control");
  ensureSample2Schema(db);
  seedSample2Preview(db);
  return db;
}

function count(db: SqlDatabase, sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...params) as { n?: number | bigint } | undefined;
  return Number(row?.n ?? 0);
}

const QUICK_BODY = {
  clientRequestId: "creq-blue-0001",
  projectKey: "proj_yanwen_ep3",
  name: "海报设计师阿蓝",
  responsibility: "负责第 3 集宣传海报与封面图设计",
  deviceId: "dev_win_studio_02",
  agentId: "agent_codex_cli",
  model: "gpt-5.2-codex",
};

interface CapturedResponse {
  status: number;
  body: any;
  text: string;
}

async function call(
  handle: Sample2BackendHandle,
  method: string,
  url: string,
  body?: unknown,
  peer?: { principal?: { kind?: string; id?: string } },
): Promise<CapturedResponse> {
  const result: CapturedResponse = { status: 0, body: null, text: "" };
  const req: any = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) };
  const res: any = {
    writeHead(status: number) {
      result.status = status;
      return this;
    },
    setHeader() {
      return this;
    },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try {
        result.body = JSON.parse(result.text);
      } catch {
        result.body = null;
      }
      return this;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    off() {
      return this;
    },
  };
  await handle.handleRequest(req, res, peer);
  return result;
}

const OWNER = { principal: { kind: "owner", id: "human-owner-1" } };
const VIEWER = { principal: { kind: "user", id: "viewer-1" } };

describe("WP7 quick-create 3-field saga", () => {
  it("runs create_profile -> bind_session -> join_roster to success and lands the partner in the project roster", () => {
    const db = freshDb();
    const before = {
      bots: count(db, `SELECT COUNT(*) AS n FROM sf_bots`),
      managedSessions: count(db, `SELECT COUNT(*) AS n FROM sf_sessions WHERE host = 'superfish-managed'`),
      memberships: count(db, `SELECT COUNT(*) AS n FROM sf_project_memberships WHERE project_id = ? AND status = 'active'`, "proj_yanwen_ep3"),
      seatAssignments: count(db, `SELECT COUNT(*) AS n FROM sf_s2_seat_assignments WHERE project_id = ? AND status = 'active'`, "proj_yanwen_ep3"),
    };
    const pmBefore = JSON.stringify(db.prepare(`SELECT membership_id, bot_id FROM sf_project_memberships WHERE project_id = ? AND role = 'pm' AND status = 'active'`).all("proj_yanwen_ep3"));

    const service = new Sample2BotProvisioningService(db, { now: () => "2026-12-25T10:00:00.000Z" });
    const res = service.create(QUICK_BODY);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.status).toBe("succeeded");
    expect(res.data.steps.map((s) => s.key)).toEqual(["create_profile", "bind_session", "join_roster"]);
    expect(res.data.steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(res.data.steps.map((s) => s.label)).toEqual(["建伙伴档案", "绑定/拉起会话", "加入项目花名册"]);
    expect(res.data.bot?.name).toBe("海报设计师阿蓝");
    expect(res.data.bot?.deviceLabel).toBe("远端工作站 WIN-STUDIO-02");
    expect(res.data.bot?.agentLabel).toBe("Codex CLI");
    expect(res.data.bot?.modelLabel).toBe("gpt-5.2-codex");

    expect(count(db, `SELECT COUNT(*) AS n FROM sf_bots`)).toBe(before.bots + 1);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_sessions WHERE host = 'superfish-managed'`)).toBe(before.managedSessions + 1);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_project_memberships WHERE project_id = ? AND status = 'active'`, "proj_yanwen_ep3")).toBe(before.memberships + 1);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_s2_seat_assignments WHERE project_id = ? AND status = 'active'`, "proj_yanwen_ep3")).toBe(before.seatAssignments + 1);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_project_memberships WHERE project_id = ? AND role = 'pm' AND status = 'active'`, "proj_yanwen_ep3")).toBe(1);
    expect(JSON.stringify(db.prepare(`SELECT membership_id, bot_id FROM sf_project_memberships WHERE project_id = ? AND role = 'pm' AND status = 'active'`).all("proj_yanwen_ep3"))).toBe(pmBefore);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_project_memberships WHERE bot_id = ? AND role = 'worker' AND status = 'active'`, res.data.bot!.botId)).toBe(1);

    const card = getContextCard(db, "sess_writer");
    expect(card?.peers.some((p) => p.name === "海报设计师阿蓝")).toBe(true);
    expect(readBotRuntimeBySession(db, res.data.bot!.sessionUid)?.name).toBe("海报设计师阿蓝");
  });

  it("same clientRequestId posted 3 times creates only 1 BOT, 1 session binding and 1 roster row", () => {
    const db = freshDb();
    const service = new Sample2BotProvisioningService(db, { now: () => "2026-12-25T10:00:00.000Z" });
    const beforeBots = count(db, `SELECT COUNT(*) AS n FROM sf_bots`);
    const beforeSessions = count(db, `SELECT COUNT(*) AS n FROM sf_sessions WHERE host = 'superfish-managed'`);
    const beforeRoster = count(db, `SELECT COUNT(*) AS n FROM sf_project_memberships WHERE project_id = ? AND status = 'active'`, "proj_yanwen_ep3");
    const one = service.create(QUICK_BODY);
    const two = service.create(QUICK_BODY);
    const three = service.create(QUICK_BODY);
    expect(one.ok && two.ok && three.ok).toBe(true);
    if (!one.ok || !two.ok || !three.ok) return;
    expect(two.data.status).toBe("succeeded");
    expect(three.data.status).toBe("succeeded");
    expect(two.data.bot?.botId).toBe(one.data.bot?.botId);
    expect(three.data.bot?.botId).toBe(one.data.bot?.botId);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_bots`)).toBe(beforeBots + 1);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_sessions WHERE host = 'superfish-managed'`)).toBe(beforeSessions + 1);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_project_memberships WHERE project_id = ? AND status = 'active'`, "proj_yanwen_ep3")).toBe(beforeRoster + 1);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_bots WHERE name = ?`, QUICK_BODY.name)).toBe(1);
  });

  it("a failed step 2 is recorded; retry resumes without creating a second profile", () => {
    const db = freshDb();
    const failing = new Sample2BotProvisioningService(db, {
      now: () => "2026-12-25T10:00:00.000Z",
      failAtStep: "bind_session",
    });
    const first = failing.create(QUICK_BODY);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.status).toBe("failed");
    expect(first.data.steps.map((s) => s.state)).toEqual(["done", "failed", "pending"]);
    expect(first.data.error).toBeTruthy();
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_bots WHERE name = ?`, QUICK_BODY.name)).toBe(1);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_sessions WHERE host = 'superfish-managed'`)).toBe(0);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_project_memberships WHERE bot_id = ?`, first.data.bot!.botId)).toBe(0);

    const healthy = new Sample2BotProvisioningService(db, { now: () => "2026-12-25T10:00:00.000Z" });
    const second = healthy.create(QUICK_BODY);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.status).toBe("succeeded");
    expect(second.data.steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_bots WHERE name = ?`, QUICK_BODY.name)).toBe(1);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_sessions WHERE host = 'superfish-managed'`)).toBe(1);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_project_memberships WHERE bot_id = ? AND role = 'worker' AND status = 'active'`, second.data.bot!.botId)).toBe(1);
    const saga = db.prepare(`SELECT attempt_count FROM sf_bot_provision_sagas WHERE client_request_id = ?`).get(QUICK_BODY.clientRequestId) as { attempt_count: number };
    expect(Number(saga.attempt_count)).toBe(2);
  });

  it("device x agent mismatch returns 400 and non-owner is 403; quick-create-status returns the saga result", async () => {
    const db = freshDb();
    const backend = createSample2Backend({ db, now: () => "2026-12-25T10:00:00.000Z" });
    const mismatch = await call(backend, "POST", "/superfish/api/v3/bots/quick-create", {
      ...QUICK_BODY,
      clientRequestId: "creq-mismatch-0001",
      deviceId: "dev_win_studio_02",
      agentId: "agent_dsh_native",
    }, OWNER);
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe("RUNTIME_AGENT_NOT_INSTALLED");

    const denied = await call(backend, "POST", "/superfish/api/v3/bots/quick-create", QUICK_BODY, VIEWER);
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("OWNER_REQUIRED");

    const blankName = await call(backend, "POST", "/superfish/api/v3/bots/quick-create", { ...QUICK_BODY, clientRequestId: "creq-blank-0001", name: "   " }, OWNER);
    expect(blankName.status).toBe(400);

    const ok = await call(backend, "POST", "/superfish/api/v3/bots/quick-create", QUICK_BODY, OWNER);
    expect(ok.status).toBe(200);
    expect(ok.body.data.status).toBe("succeeded");
    const status = await call(backend, "GET", `/superfish/api/v3/bots/quick-create-status?clientRequestId=${encodeURIComponent(QUICK_BODY.clientRequestId)}`);
    expect(status.status).toBe(200);
    expect(status.body.data.status).toBe("succeeded");
    expect(status.body.data.bot.name).toBe("海报设计师阿蓝");

    const unknown = await call(backend, "GET", "/superfish/api/v3/bots/quick-create-status?clientRequestId=creq-nope");
    expect(unknown.status).toBe(404);
  });
});

describe("WP7 runtime placement batch (fix 3879005: session override only, never sf_bots default)", () => {
  it("preview does not write; apply writes sf_session_runtime_overrides and leaves sf_bots unchanged", async () => {
    const db = freshDb();
    const backend = createSample2Backend({ db, now: () => "2026-12-25T10:00:00.000Z" });
    const botsBefore = JSON.stringify(db.prepare(`SELECT * FROM sf_bots ORDER BY bot_id`).all());
    const runtimeBefore = JSON.stringify(db.prepare(`SELECT * FROM sf_s2_bot_runtime ORDER BY bot_id`).all());
    const body = { sessionUids: ["sess_storyboard", "sess_mixer"], targetDeviceId: "dev_local_desktop", targetAgentId: "agent_dsh_native" };
    const preview = await call(backend, "POST", "/superfish/api/v3/runtime/preview-batch", body);
    expect(preview.status).toBe(200);
    expect(preview.body.data.affectedCount).toBe(2);
    expect(preview.body.data.nextSourceLabel).toBe("会话显式设置");
    expect(preview.body.data.diffSummary).toContain("2 个会话将从 远端 Codex 改为 本机 DSH");
    expect(preview.body.data.diffSummary).toContain("下次新任务生效");
    expect(preview.body.data.diffSummary).toContain("会话显式设置");
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_session_runtime_overrides`)).toBe(0);
    expect(JSON.stringify(db.prepare(`SELECT * FROM sf_bots ORDER BY bot_id`).all())).toBe(botsBefore);
    expect(JSON.stringify(db.prepare(`SELECT * FROM sf_s2_bot_runtime ORDER BY bot_id`).all())).toBe(runtimeBefore);

    const denied = await call(backend, "POST", "/superfish/api/v3/runtime/apply-batch", body, VIEWER);
    expect(denied.status).toBe(403);
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_session_runtime_overrides`)).toBe(0);

    const applied = await call(backend, "POST", "/superfish/api/v3/runtime/apply-batch", body, OWNER);
    expect(applied.status).toBe(200);
    expect(applied.body.data.updated.length).toBe(2);
    for (const row of applied.body.data.updated) {
      expect(row.runtimeSource).toBe("explicit");
      expect(row.runtimeSourceLabel).toBe("显式指定（覆盖伙伴默认偏好）");
      expect(row.deviceLabel).toBe("本机 DESKTOP");
      expect(row.agentLabel).toBe("DSH 原生");
      expect(row.modelLabel).toBe("deepseek-flash");
    }
    expect(count(db, `SELECT COUNT(*) AS n FROM sf_session_runtime_overrides`)).toBe(2);
    expect(JSON.stringify(db.prepare(`SELECT * FROM sf_bots ORDER BY bot_id`).all())).toBe(botsBefore);
    expect(JSON.stringify(db.prepare(`SELECT * FROM sf_s2_bot_runtime ORDER BY bot_id`).all())).toBe(runtimeBefore);
    const card = await call(backend, "GET", "/superfish/api/v3/context-card?sessionUid=sess_storyboard");
    expect(card.body.data.bot.runtimeSourceLabel).toBe("显式指定（覆盖伙伴默认偏好）");
    expect(card.body.data.bot.deviceLabel).toBe("本机 DESKTOP");
  });

  it("running tasks are counted as unaffected in the preview sentence", async () => {
    const db = freshDb();
    const backend = createSample2Backend({ db, now: () => "2026-12-25T10:00:00.000Z" });
    const preview = await call(backend, "POST", "/superfish/api/v3/runtime/preview-batch", {
      sessionUids: ["sess_storyboard", "sess_cutter"],
      targetDeviceId: "dev_local_desktop",
      targetAgentId: "agent_dsh_native",
    });
    expect(preview.status).toBe(200);
    expect(preview.body.data.runningUnaffectedCount).toBe(1);
    expect(preview.body.data.diffSummary).toContain("正在跑的 1 个任务不受影响");
  });
});
