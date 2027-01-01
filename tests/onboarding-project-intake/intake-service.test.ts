import { afterEach, describe, expect, it } from "vitest";
import { createIntakeFixture, GUIDE_SESSION_TITLE, GUIDE_WORKSPACE_TITLE, type IntakeFixture } from "./fixture.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture(options?: Parameters<typeof createIntakeFixture>[0]): IntakeFixture {
  const f = createIntakeFixture(options);
  cleanups.push(() => f.cleanup());
  return f;
}

describe("onboarding project intake service", () => {
  it("catalog is read-only: no guide creation, no content read, no model call, real bots only", async () => {
    const f = fixture();
    const beforeProjects = Number(f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_projects").get()?.n);
    const cat = await f.service.catalog();
    expect(cat.workspaces.map((w) => w.id)).toEqual(["ws-a", "ws-b"]);
    expect(cat.sessions.map((s) => s.hostSessionId)).toEqual(["host-s1", "host-s2", "host-s3"]);
    expect(cat.sessions.some((s) => s.hostSessionId === "host-sub" || s.hostSessionId === "host-arch")).toBe(false);
    expect(cat.bots.map((b) => b.botId)).toEqual(["bot-flagship", "bot-pm"]);
    expect(cat.guide).toBeNull();
    expect(cat.modelNote).toContain("host/default-v1");
    expect(cat.empty).toBe(false);
    expect(f.registryCreateCalls).toHaveLength(0);
    expect(f.registryResolveCalls).toHaveLength(0);
    expect(f.createCalls).toHaveLength(0);
    expect(f.renameCalls).toHaveLength(0);
    expect(f.openCalls).toHaveLength(0);
    expect(f.streamCalls.count).toBe(0);
    expect(Number(f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_projects").get()?.n)).toBe(beforeProjects);
  });

  it("catalog reports a real empty state and never fabricates workspaces or sessions", async () => {
    const f = fixture({ empty: true });
    const cat = await f.service.catalog();
    expect(cat.empty).toBe(true);
    expect(cat.workspaces).toEqual([]);
    expect(cat.sessions).toEqual([]);
    expect(cat.warnings.length).toBeGreaterThan(0);
    expect(f.registryCreateCalls).toHaveLength(0);
    expect(f.createCalls).toHaveLength(0);
    expect(f.streamCalls.count).toBe(0);
  });

  it("prepareGuide creates the official guide workspace + session once without preset/model and reuses them across restarts", async () => {
    const f = fixture();
    const g1 = await f.service.prepareGuide();
    expect(g1.workspaceTitle).toBe(GUIDE_WORKSPACE_TITLE);
    expect(g1.title).toBe(GUIDE_SESSION_TITLE);
    expect(g1.reused).toBe(false);
    expect(f.registryCreateCalls).toHaveLength(1);
    expect(f.registryCreateCalls[0]).toMatchObject({ path: f.guidePath, title: GUIDE_WORKSPACE_TITLE });
    expect(f.createCalls).toHaveLength(1);
    expect(f.createCalls[0]).toEqual({ workspaceId: g1.workspaceId });
    expect("agentPreset" in f.createCalls[0]!).toBe(false);
    expect("model" in f.createCalls[0]!).toBe(false);
    expect(f.renameCalls[0]).toEqual({ sessionId: g1.hostSessionId, title: GUIDE_SESSION_TITLE });
    expect(f.streamCalls.count).toBe(0);

    const g2 = await f.service.prepareGuide();
    expect(g2.reused).toBe(true);
    expect(g2.hostSessionId).toBe(g1.hostSessionId);
    expect(f.registryCreateCalls).toHaveLength(1);
    expect(f.createCalls).toHaveLength(1);

    // A fresh service over the same control DB (restart) must reuse, not recreate.
    const g3 = await f.newService().prepareGuide();
    expect(g3.reused).toBe(true);
    expect(g3.hostSessionId).toBe(g1.hostSessionId);
    expect(f.registryCreateCalls).toHaveLength(1);
    expect(f.createCalls).toHaveLength(1);

    // Guide prompt is whitelisted to the guide host session only.
    const section = f.promptProviders.find((p) => p.kind === "section");
    const context = f.promptProviders.find((p) => p.kind === "context");
    expect(section).toBeTruthy();
    expect(context).toBeTruthy();
    expect(section!.text({ session: { id: g1.hostSessionId } })).toContain("SuperFish 新手指引");
    expect(section!.text({ session: { id: "some-other-session" } })).toBe("");
    expect(context!.text({ session: { id: g1.hostSessionId } })).toContain("当前引导进度");
    expect(context!.text({ session: { id: "some-other-session" } })).toBe("");
  });

  it("analyze reads only selected real sessions, validates model output as a closed draft and is idempotent", async () => {
    const f = fixture();
    const analysis = await f.service.analyze({ clientRequestId: "req-analyze", workspaceIds: ["ws-a"], sessionIds: [] });
    expect(analysis.mode).toBe("model");
    expect(analysis.model).toEqual({ provider: "host", model: "default-v1" });
    expect(analysis.draft.name).toBe("内容创作项目");
    expect(analysis.draft.goalText).toBe("完成第 3 集脚本、分镜与海报导出");
    expect(analysis.draft.sessions.map((s) => s.hostSessionId)).toEqual(["host-s1", "host-s2"]);
    expect(analysis.draft.sessions.find((s) => s.hostSessionId === "host-s1")?.botId).toBe("bot-flagship");
    // Unknown bot in the second duplicate entry must not override the valid partner.
    expect(analysis.draft.sessions.find((s) => s.hostSessionId === "host-s2")?.botId).toBe("bot-pm");
    expect(analysis.draft.uncertainties).toEqual(["海报交付时间未确认"]);
    // Model output fields outside the draft shape (role/newBot/authorize) never surface.
    expect(analysis.warnings.join(" ")).toContain("草案结构之外的字段");
    expect("role" in analysis.draft).toBe(false);
    expect(analysis.draft.evidence.materials.map((m) => m.id)).toEqual(["lib-in-1"]);
    expect(f.llmRequests).toHaveLength(1);
    expect(f.llmRequests[0]).toMatchObject({ provider: "host", model: "default-v1" });
    expect(f.llmRequests[0]!.prompt).toContain("第 3 集脚本");
    // Only the two selected sessions were opened; unrelated ws-b session never read.
    expect(f.openCalls.map((c) => c.id)).toEqual(["host-s1", "host-s2"]);
    expect(f.registryCreateCalls).toHaveLength(1);
    expect(f.createCalls).toHaveLength(1);
    expect(analysis.guide?.title).toBe(GUIDE_SESSION_TITLE);

    const again = await f.service.analyze({ clientRequestId: "req-analyze", workspaceIds: ["ws-a"], sessionIds: [] });
    expect(again).toEqual(analysis);
    expect(f.streamCalls.count).toBe(1);
    expect(f.registryCreateCalls).toHaveLength(1);
    expect(f.createCalls).toHaveLength(1);
  });

  it("commit uses formal project creation + bind for existing sessions, is idempotent and reports real counts", async () => {
    const f = fixture();
    await f.service.analyze({ clientRequestId: "req-commit", workspaceIds: ["ws-a"], sessionIds: [] });
    const result = await f.service.commit({
      clientRequestId: "req-commit",
      draft: {
        name: "我的内容项目",
        goalText: "完成第 3 集全流程交付",
        selectedSessionIds: ["host-s1", "host-s2"],
        sessionBots: { "host-s1": "bot-flagship", "host-s2": "bot-pm" },
      },
    });
    expect(result.status).toBe("completed");
    expect(result.sessionCount).toBe(2);
    expect(result.failedSessionCount).toBe(0);
    expect(result.project.key).toBeTruthy();
    expect(result.project.name).toBe("我的内容项目");
    expect(result.materialsCount).toBe(2);
    expect(result.outcomesCount).toBe(0);
    expect(result.artifactCount).toBe(0);
    expect(result.pendingFollowUps.join(" ")).toContain("项目经理尚未任命");
    // Only the guide session was created through sessionController; selected sessions were bound, never recreated.
    expect(f.createCalls).toHaveLength(1);
    expect(f.createCalls[0]).toEqual({ workspaceId: expect.any(String) });
    expect(f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_projects WHERE key=?").get(result.project.key)?.n).toBe(1);
    const memberships = f.storage.controlDb.prepare("SELECT role,bot_id,title FROM sf_project_memberships WHERE project_id=? ORDER BY bot_id").all(result.project.id) as Array<Record<string, unknown>>;
    expect(memberships).toHaveLength(2);
    expect(memberships.map((m) => m.bot_id)).toEqual(["bot-flagship", "bot-pm"]);
    expect(memberships.every((m) => m.role === "worker")).toBe(true);
    const sessions = f.storage.controlDb.prepare("SELECT session_id,project_id,parent_session_uid FROM sf_sessions WHERE session_id IN ('host-s1','host-s2') ORDER BY session_id").all() as Array<Record<string, unknown>>;
    expect(sessions).toHaveLength(2);
    expect(sessions.every((s) => s.project_id === result.project.id && s.parent_session_uid === null)).toBe(true);

    // A different draft under the same clientRequestId is rejected, never silently ignored.
    await expect(f.service.commit({ clientRequestId: "req-commit", draft: { name: "别的名字" } }))
      .rejects.toMatchObject({ code: "CLIENT_REQUEST_DRAFT_CONFLICT", status: 409 });
    expect(f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_projects").get()?.n).toBe(1);
    const sameDraft = {
      name: "我的内容项目",
      goalText: "完成第 3 集全流程交付",
      selectedSessionIds: ["host-s1", "host-s2"],
      sessionBots: { "host-s1": "bot-flagship", "host-s2": "bot-pm" },
    };
    const repeat = await f.service.commit({ clientRequestId: "req-commit", draft: sameDraft });
    expect(repeat).toEqual(result);
    const repeatAfterRestart = await f.newService().commit({ clientRequestId: "req-commit", draft: sameDraft });
    expect(repeatAfterRestart.project.key).toBe(result.project.key);
    expect(f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_projects").get()?.n).toBe(1);
    expect(f.createCalls).toHaveLength(1);
  });

  it("rejects draft edits with unknown bots or unselected sessions before creating a project", async () => {
    const f = fixture();
    await f.service.analyze({ clientRequestId: "req-invalid", workspaceIds: ["ws-a"], sessionIds: [] });
    await expect(f.service.commit({
      clientRequestId: "req-invalid",
      draft: { name: "坏草案", selectedSessionIds: ["host-s1"], sessionBots: { "host-s1": "bot-ghost" } },
    })).rejects.toMatchObject({ code: "BOT_NOT_ALLOWED", status: 400 });
    await expect(f.service.commit({
      clientRequestId: "req-invalid",
      draft: { name: "坏草案", selectedSessionIds: ["host-sub"], sessionBots: { "host-sub": "bot-flagship" } },
    })).rejects.toMatchObject({ code: "INVALID_DRAFT_SESSION", status: 400 });
    expect(f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_projects").get()?.n).toBe(0);
    expect(f.createCalls).toHaveLength(1); // only the guide session prepared by analyze
    await expect(f.service.analyze({ clientRequestId: "req-none", workspaceIds: [], sessionIds: [] }))
      .rejects.toMatchObject({ code: "NO_SESSION_SELECTED", status: 400 });
  });

  it.each([
    ["no-model", false, 0, "未调用模型"],
    ["out-not-catalog", false, 0, "未调用模型"],
    ["throw", true, 1, "本地规则草案"],
    ["error", true, 1, "本地规则草案"],
    ["bad-json", true, 1, "本地规则草案"],
    ["bad-shape", true, 1, "本地规则草案"],
  ] as const)("model failure mode %s degrades explicitly to local rules without switching provider", async (mode, attempted, streams, notePart) => {
    const f = fixture({ modelMode: mode });
    const analysis = await f.service.analyze({ clientRequestId: `req-${mode}`, workspaceIds: [], sessionIds: ["host-s1"] });
    expect(analysis.mode).toBe("local_rules");
    expect(analysis.modelAttempted).toBe(attempted);
    expect(f.streamCalls.count).toBe(streams);
    expect(analysis.modelNote).toContain("本地规则草案");
    expect(analysis.modelNote).toContain(notePart);
    if (streams > 0) expect(f.llmRequests.every((r) => r.provider === "host" && r.model === "default-v1")).toBe(true);
    expect(analysis.draft.sessions).toHaveLength(1);
    expect(analysis.draft.sessions[0]).toMatchObject({ hostSessionId: "host-s1", botId: "bot-flagship" });
    expect(analysis.warnings.join(" ")).toContain("本地规则");
  });

  it("half-success commit keeps the project, retry reuses it and real outcomes/snapshots appear in the result", async () => {
    const f = fixture();
    await f.service.analyze({ clientRequestId: "req-partial", workspaceIds: ["ws-a"], sessionIds: [] });
    f.failNextClaim();
    const first = await f.service.commit({
      clientRequestId: "req-partial",
      draft: {
        name: "部分失败项目",
        goalText: "",
        selectedSessionIds: ["host-s1", "host-s2"],
        sessionBots: { "host-s1": "bot-flagship", "host-s2": "bot-pm" },
      },
    });
    expect(first.status).toBe("partial");
    expect(first.sessionCount).toBe(1);
    expect(first.failedSessionCount).toBe(1);
    expect(first.sessions.find((s) => s.hostSessionId === "host-s1")?.status).toBe("failed");
    expect(first.warnings.join(" ")).toContain("未能绑定");
    expect(f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_projects").get()?.n).toBe(1);

    // Seed a real outcome delivery + artifact snapshot for the created project.
    const now = "2026-12-30T12:30:00.000Z";
    f.storage.controlDb.prepare(
      `INSERT INTO sf_outcome_requests (outcome_id,project_id,name,spec,original_spec,status,team_session_uids_json,nudge_count,created_at,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ).run("out-1", first.project.id, "海报成果", "交付海报", "交付海报", "running", "[]", 0, now, now);
    f.storage.controlDb.prepare(
      `INSERT INTO sf_outcome_deliveries (delivery_id,outcome_id,group_id,version_label,kind,title,uri,summary,by_host_session_id,source_kind,created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run("del-1", "out-1", "g1", "v1", "image", "海报初稿", "C:/tmp/poster.png", "", "host-s1", "n1_turn", now);
    f.storage.controlDb.prepare(
      `INSERT INTO sf_artifact_snapshots (delivery_id,blob_path,original_sha256,snapshot_sha256,size_bytes,mtime_ms,summary_json)
       VALUES (?,?,?,?,?,?,?)`,
    ).run("del-1", `artifacts/blobs/${"a".repeat(2)}/${"a".repeat(64)}`, "a".repeat(64), "a".repeat(64), 10, 1, "{}");

    const retry = await f.service.commit({ clientRequestId: "req-partial" });
    expect(retry.status).toBe("completed");
    expect(retry.project.key).toBe(first.project.key);
    expect(retry.sessionCount).toBe(2);
    expect(retry.failedSessionCount).toBe(0);
    expect(retry.outcomesCount).toBe(1);
    expect(retry.artifactCount).toBe(1);
    expect(retry.snapshotsCount).toBe(1);
    expect(retry.artifacts[0]).toMatchObject({ deliveryId: "del-1", outcomeId: "out-1", title: "海报初稿", hasSnapshot: true });
    expect(f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_projects").get()?.n).toBe(1);
    expect(f.createCalls).toHaveLength(1);

    // Same request id after completion returns the stored result; no new project/session.
    const third = await f.newService().commit({ clientRequestId: "req-partial" });
    expect(third.project.key).toBe(first.project.key);
    expect(f.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_projects").get()?.n).toBe(1);
    expect(f.createCalls).toHaveLength(1);
  });

  it("serializes concurrent guide preparation so two clicks share one guide workspace and session", async () => {
    const f = fixture();
    const [a, b] = await Promise.all([
      f.service.analyze({ clientRequestId: "req-concurrent-a", workspaceIds: [], sessionIds: ["host-s1"] }),
      f.service.analyze({ clientRequestId: "req-concurrent-b", workspaceIds: [], sessionIds: ["host-s2"] }),
    ]);
    expect(a.guide?.hostSessionId).toBeTruthy();
    expect(b.guide?.hostSessionId).toBe(a.guide?.hostSessionId);
    expect(f.registryCreateCalls).toHaveLength(1);
    expect(f.createCalls).toHaveLength(1);
    expect(f.promptProviders.filter((p) => p.kind === "section")).toHaveLength(1);
  });

  it("lists and observes selected sessions through sessionQuery when sessionPersistence is absent", async () => {
    const f = fixture({ queryOnly: true });
    const cat = await f.service.catalog();
    expect(cat.sessions.map((s) => s.hostSessionId)).toEqual(["host-s1", "host-s2", "host-s3"]);
    expect(cat.guide).toBeNull();
    expect(f.openCalls).toHaveLength(0);
    expect(f.streamCalls.count).toBe(0);
    const analysis = await f.service.analyze({ clientRequestId: "req-query", workspaceIds: [], sessionIds: ["host-s2"] });
    expect(analysis.mode).toBe("model");
    expect(analysis.draft.sessions.map((s) => s.hostSessionId)).toEqual(["host-s2"]);
    expect(f.openCalls.map((c) => c.id)).toEqual(["host-s2"]);
    expect(f.llmRequests[0]?.prompt).toContain("海报初稿已确认");
    expect(f.createCalls).toHaveLength(1);
  });

  it("project-intake source never writes sf_project_memberships or sf_sessions directly", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const dir = new URL("../../src/app/onboarding/project-intake/", import.meta.url);
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".ts")) continue;
      const text = readFileSync(new URL(file, dir), "utf8");
      expect(text).not.toMatch(/INSERT\s+INTO\s+sf_(project_memberships|sessions)/i);
      expect(text).not.toMatch(/UPDATE\s+sf_(project_memberships|sessions)\b/i);
    }
  });
});
