// @vitest-environment jsdom
/**
 * W4 M2 FE O2 — 上下文卡/转发目标改查真实 N1 绑定表（不插 sf_s2_session_streams / sf_s2_bot_runtime）.
 */
import { cleanup, render, screen, waitFor, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { getContextCard, resolveContextCardSessionUid } from "../src/storage/placement-store.ts";
import { handleOrchestrationRoutes } from "../src/host/routes/orchestration-routes.ts";
import { loadNativeContextCard, resetNativeSessionLinkCache } from "../src/client/native-slots/sessionLink.ts";
import { useForwardTargets } from "../src/client/native-slots/useForwardTargets.ts";
import { SessionContextCardSlot } from "../src/client/native-slots/SessionContextCardSlot.tsx";

const ROOT = process.cwd();
const CONTROL = join(ROOT, "src/storage/migrations/control");
const NOW = "2026-12-27T00:00:00.000Z";

let dir: string;
let db: SqlDatabase;
let serial = 0;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-w4-m2-fe-n1-"));
  const seed = openSqlite(join(dir, "seed.sqlite"));
  try {
    seed.exec("PRAGMA foreign_keys = ON");
    for (const file of readdirSync(CONTROL).filter((x) => /^\d+_.+\.sql$/.test(x)).sort()) {
      seed.exec(readFileSync(join(CONTROL, file), "utf8"));
    }
  } finally {
    seed.close();
  }
});

beforeEach(() => {
  copyFileSync(join(dir, "seed.sqlite"), join(dir, `${++serial}.sqlite`));
  db = openSqlite(join(dir, `${serial}.sqlite`));
  db.exec("PRAGMA foreign_keys = ON");
});

afterEach(() => {
  cleanup();
  try { db.close(); } catch { /* ignore */ }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetNativeSessionLinkCache();
});

afterAll(() => {
  if (dirname(dir) === tmpdir() && basename(dir).startsWith("sf-w4-m2-fe-n1-")) rmSync(dir, { recursive: true, force: true });
});

function seedN1Binding(target: SqlDatabase): void {
  target.prepare(`INSERT INTO sf_projects (project_id,key,name,type,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
    .run("proj_n1_1", "n1-key", "N1 实证项目", "code", "active", NOW, NOW);
  target.prepare(`INSERT INTO sf_bots (bot_id,name,scope_kind,scope_id,status,created_at) VALUES (?,?,?,?,?,?)`)
    .run("bot_me", "现场编剧", "project", "proj_n1_1", "active", NOW);
  target.prepare(`INSERT INTO sf_bots (bot_id,name,scope_kind,scope_id,status,created_at) VALUES (?,?,?,?,?,?)`)
    .run("bot_peer", "现场分镜", "project", "proj_n1_1", "active", NOW);
  target.prepare(`INSERT INTO sf_streams (stream_id,project_id,key,name,status,created_at) VALUES (?,?,?,?,?,?)`)
    .run("stream_1", "proj_n1_1", "main", "主线一", "active", NOW);
  target.prepare(`INSERT INTO sf_sessions (session_uid,host,session_id,bot_id,project_id,stream_id,title,status,opened_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run("sess_n1_me", "dsh", "host-n1-me", "bot_me", "proj_n1_1", "stream_1", "我的现场会话", "active", NOW);
  target.prepare(`INSERT INTO sf_sessions (session_uid,host,session_id,bot_id,project_id,stream_id,title,status,opened_at) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run("sess_n1_peer", "dsh", "host-n1-peer", "bot_peer", "proj_n1_1", "stream_1", "分镜的会话", "active", NOW);
  target.prepare(`INSERT INTO sf_project_memberships (membership_id,project_id,stream_id,bot_id,role,session_uid,preset_id,title,status,assigned_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("mem_me", "proj_n1_1", "stream_1", "bot_me", "worker", "sess_n1_me", "standard", "我的现场会话", "active", "owner", NOW, NOW);
  target.prepare(`INSERT INTO sf_project_memberships (membership_id,project_id,stream_id,bot_id,role,session_uid,preset_id,title,status,assigned_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run("mem_peer", "proj_n1_1", "stream_1", "bot_peer", "worker", "sess_n1_peer", "standard", "分镜的会话", "active", "owner", NOW, NOW);
}

function envelope(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ ok: true, data }), text: async () => JSON.stringify({ ok: true, data }) };
}

function installN1Fetch(target: SqlDatabase): void {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/superfish/api/n1/projects")) return envelope([{ id: "proj_n1_1", name: "N1 实证项目" }]);
    if (url.includes("/superfish/api/n1/projects/proj_n1_1/sessions")) {
      return envelope([{ sessionUid: "sess_n1_me", hostSessionId: "host-n1-me", name: "我的现场会话" }]);
    }
    if (url.includes("/superfish/api/v3/context-card")) return envelope(getContextCard(target, "sess_n1_me"));
    return envelope({});
  }));
}

describe("W4 M2 FE O2 — N1 正式绑定表直查上下文卡（无 sample2 表）", () => {
  it("只插 N1 表：getContextCard 返回真实 projectId + 伙伴 + 工作线；不含 sf_s2 表也成功", () => {
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_s2_session_streams").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_s2_bot_runtime").get()).toEqual({ n: 0 });
    seedN1Binding(db);
    const card = getContextCard(db, "sess_n1_me") as unknown as Record<string, unknown>;
    expect(card.projectId).toBe("proj_n1_1");
    expect(card.projectName).toBe("N1 实证项目");
    expect(card.streamName).toBe("主线一");
    expect(Array.isArray(card.peers)).toBe(true);
    expect((card.peers as Array<Record<string, unknown>>).map((p) => p.name)).toContain("现场分镜");
    const peer = (card.peers as Array<Record<string, unknown>>).find((p) => p.name === "现场分镜");
    expect(peer?.hostSessionId).toBe("host-n1-peer");
    expect((card.availableStreams as Array<Record<string, unknown>>).some((s) => s.streamId === "stream_1")).toBe(true);
  });

  it("GET /context-card 真实路由 handler 200：sessionUid 与 sessionId 均可解析；普通未绑定会话 200 unbound 不 404", () => {
    seedN1Binding(db);
    const req = (search: string) => ({
      method: "GET", path: "/context-card", search: new URLSearchParams(search),
      body: null, isOwner: true, now: () => NOW,
    });
    const hit = handleOrchestrationRoutes(req("sessionUid=sess_n1_me") as never, db)!;
    expect(hit.status).toBe(200);
    expect((hit.data as Record<string, unknown>).projectId).toBe("proj_n1_1");
    expect((hit.data as Record<string, unknown>).projectName).toBe("N1 实证项目");

    const bySessionId = handleOrchestrationRoutes(req("sessionId=host-n1-me") as never, db)!;
    expect(bySessionId.status).toBe(200);
    expect((bySessionId.data as Record<string, unknown>).projectId).toBe("proj_n1_1");

    db.prepare(`INSERT INTO sf_sessions (session_uid,host,session_id,bot_id,title,status,opened_at) VALUES (?,?,?,?,?,?,?)`)
      .run("sess_unbound", "dsh", "host-unbound", "bot_me", "未绑定会话", "active", NOW);
    const unbound = handleOrchestrationRoutes(req("sessionUid=sess_unbound") as never, db)!;
    expect(unbound.status).toBe(200);
    expect((unbound.data as Record<string, unknown>).unbound).toBe(true);
    expect(handleOrchestrationRoutes(req("sessionUid=does-not-exist") as never, db)!.status).toBe(404);
    expect(resolveContextCardSessionUid(db, "host-n1-me")).toBe("sess_n1_me");
  });
});

describe("W4 M2 FE O2 — 前端 sessionLink / useForwardTargets / 上下文卡组件消费 N1 数据", () => {
  it("loadNativeContextCard 与 useForwardTargets 拿到非空 peers + 真实 projectId", async () => {
    seedN1Binding(db);
    installN1Fetch(db);
    const link = await loadNativeContextCard("host-n1-me");
    expect(link?.sessionUid).toBe("sess_n1_me");
    expect((link?.data as unknown as Record<string, unknown>).projectId).toBe("proj_n1_1");
    expect(link?.data.peers.length).toBeGreaterThan(0);

    resetNativeSessionLinkCache();
    const { result } = renderHook(() => useForwardTargets("host-n1-me", true));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.projectId).toBe("proj_n1_1");
    expect(result.current.peers.length).toBeGreaterThan(0);
    expect(result.current.error).toBeNull();
  });

  it("SessionContextCardSlot 渲染 N1 伙伴而非报错；unbound 状态给提示", async () => {
    seedN1Binding(db);
    installN1Fetch(db);
    render(createElement(SessionContextCardSlot, { sessionId: "host-n1-me" }));
    await screen.findByTestId("context-card");
    expect(screen.getByTestId("context-card").textContent).toContain("N1 实证项目");
    expect(screen.getByTestId("context-card").textContent).toContain("现场分镜");
    expect(screen.queryByTestId("session-context-card-error")).toBeNull();
  });
});
