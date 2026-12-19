#!/usr/bin/env node
/**
 * Phase M1 Comprehensive Verification & Mutation Test Suite (`scripts/verify-m1.mjs`).
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const hostBundle = await import(new URL("../lib/index.js", import.meta.url).href);
const {
  applyForTest,
  createToolsEngineProxy,
  measureAll,
  evaluateWriteScope,
  detectScopeOverlaps,
  computeLineDiff,
  verifyEventChain,
  openSqlite,
} = hostBundle;

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS", ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, status: "FAIL", ms: Date.now() - t0, error: err instanceof Error ? err.message : String(err) });
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(tmpdir(), `sf-m1-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeRm(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }); } catch { /* ignore */ }
}

function createEventHub() {
  const map = new Map();
  return {
    on(event, listener) {
      let set = map.get(event);
      if (!set) { set = new Set(); map.set(event, set); }
      set.add(listener);
      return () => { set.delete(listener); };
    },
    emit(event, ...args) {
      const set = map.get(event);
      if (!set) return;
      for (const fn of [...set]) fn(...args);
    },
    listenerCount(event) {
      return map.get(event)?.size ?? 0;
    },
  };
}

async function callApi(handler, method, url, body, peer) {
  let statusCode = 0;
  let headers = {};
  let raw = "";
  const req = { method, url, ...(body !== undefined ? { body } : {}) };
  const res = {
    writeHead(code, h) { statusCode = code; headers = h; },
    end(chunk) { raw = String(chunk ?? ""); },
  };
  await handler(req, res, peer);
  return { statusCode, headers, json: JSON.parse(raw) };
}

console.log(`[verify-m1] node=${process.version}`);

await test("1. measureAll() faithful rollup skips retired tasks & computes weighted breakdown", () => {
  const tasks = [
    { id: "p1", parent: null, title: "Phase 1", status: "active", timeShare: 2 },
    { id: "c1", parent: "p1", title: "Done child", status: "done", timeShare: 1 },
    { id: "c2", parent: "p1", title: "Half active", status: "active", done: [1, 2], timeShare: 1 },
    { id: "c3", parent: "p1", title: "Retired child", status: "retired", timeShare: 10 },
    { id: "p2", parent: null, title: "Phase 2", status: "blocked", done: [0, 1], timeShare: 1 },
  ];
  const m = measureAll(tasks);
  const root = m.get(null);
  assert.ok(root);
  // p1 = (1 + 0.5)/2 = 0.75 (weight 2/3); p2 = 0 (weight 1/3) -> root = 0.5
  assert.ok(Math.abs(root.progress - 0.5) < 1e-6, `expected 0.5, got ${root.progress}`);
  assert.equal(root.totalLeaves, 3); // retired skipped!
  assert.equal(root.status, "blocked");
  assert.equal(root.parts.done.leaves, 1);
  assert.equal(root.parts.active.leaves, 1);
  assert.equal(root.parts.blocked.leaves, 1);
});

await test("2. SessionRuntime real DSH 0.3.0 header.cwd, workspace-root/change, plugin:timeline/tree & agent/status", () => {
  const dir = makeTempDir("runtime");
  const hub = createEventHub();
  const handle = applyForTest(
    {
      on: hub.on,
      webServer: { register: () => () => {} },
    },
    { dataDir: dir, sessionBatchDelayMs: 5000 },
  );
  try {
    // Create outer and inner projects
    const pOuter = handle.engine.createProject({ key: "mono", name: "Mono", type: "code", rootPath: "I:\\repos\\mono" }, "owner");
    const pInner = handle.engine.createProject({ key: "mono-web", name: "Mono Web", type: "code", rootPath: "I:/repos/mono/apps/web" }, "owner");
    assert.equal(pOuter.ok, true);
    assert.equal(pInner.ok, true);

    // Honest unstarted progress
    assert.equal(pInner.data.progress.state, "not_started");
    assert.equal(pInner.data.progress.label, "— 尚未启动");

    // Fire 500 noisy delta events -> O(1) ignored, 0 flushes
    for (let i = 0; i < 500; i += 1) {
      hub.emit("session/event", { id: "dsh-s1" }, { type: "message/delta", data: { chunk: "x" } });
    }
    assert.equal(handle.sessionRuntime.ignoredEvents, 500);
    assert.equal(handle.sessionRuntime.flushedBatches, 0);

    // Real DSH 0.3.0 session/created shape: `session.header.cwd` + `session.header.title`
    hub.emit("session/created", {
      id: "dsh-s1",
      header: { cwd: "I:\\repos\\mono", title: "Web Sprint" },
    });
    // Real DSH 0.3.0 `workspace-root/change` moves session into deepest project (`mono-web`)
    hub.emit("session/event", { id: "dsh-s1" }, {
      type: "workspace-root/change",
      data: { cwd: "I:\\repos\\mono\\apps\\web\\src" },
    });
    // Real DSH 0.3.0 `plugin:timeline/tree` with NaN / invalid-status sanitization check
    hub.emit("session/event", { id: "dsh-s1" }, {
      type: "plugin:timeline/tree",
      data: {
        tree: {
          id: "tree-1",
          title: "Web Sprint Tree",
          tasks: [
            { id: "t1", parent: null, title: "Build UI", status: "done", timeShare: 1 },
            { id: "t2", parent: null, title: "Write tests", status: "active", done: [1, 2], timeShare: Number.NaN },
          ],
        },
      },
    });
    // Real DSH 0.3.0 root `agent/status` transitions status active <-> idle
    hub.emit("agent/status", { agent: { id: "dsh-s1" }, status: "idle" });
    // Create unmatched session -> goes to unassigned list, still bound to flagship bot!
    hub.emit("session/created", { id: "dsh-s2", header: { cwd: "D:\\random\\place", title: "Ad-hoc Chat" } });
    hub.emit("session/flush");

    assert.equal(handle.sessionRuntime.flushedBatches, 1);

    const detail = handle.engine.getProjectDetail("mono-web");
    assert.equal(detail.ok, true);
    assert.equal(detail.data.sessions.length, 1);
    assert.equal(detail.data.sessions[0].botName, "超级肥鱼");
    assert.equal(detail.data.sessions[0].status, "idle");
    assert.equal(detail.data.project.progress.state, "in_progress");
    assert.equal(detail.data.project.progress.label, "75%（1/2）");

    // agent/status running -> active
    hub.emit("agent/status", { agent: { id: "dsh-s1" }, status: "running" });
    hub.emit("session/flush");
    assert.equal(handle.engine.getProjectDetail("mono-web").data.sessions[0].status, "active");

    const unassigned = handle.engine.listSessions({ unassignedOnly: true });
    assert.equal(unassigned.ok, true);
    assert.equal(unassigned.data.length, 1);
    assert.equal(unassigned.data[0].sessionId, "dsh-s2");
    assert.equal(unassigned.data[0].botName, "超级肥鱼");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("3. Physical write-scope guard: real exec.arguments, agent.id, write/edit/apply_patch, fail-closed & startup attach", () => {
  const dir = makeTempDir("guard");
  const rootHub = createEventHub();
  // Pre-existing live agent already registered before plugin startup (`ctx.agents.list()`)
  let preGuard = null;
  const preHub = createEventHub();
  const preAgent = {
    id: "sess-pre",
    ctx: {
      tools: {
        guard(fn) {
          preGuard = fn;
          return () => { preGuard = null; };
        },
      },
      on: preHub.on,
    },
  };
  const handle = applyForTest(
    {
      on: rootHub.on,
      agents: { list: () => [preAgent] },
      webServer: { register: () => () => {} },
    },
    { dataDir: dir },
  );
  try {
    assert.ok(preGuard !== null, "Startup must retroactively attach scope guard via ctx.agents.list()");
    const p = handle.engine.createProject({ key: "app", name: "App", type: "code", rootPath: "I:/work/app" }, "owner");
    const s1 = handle.engine.upsertSession({ host: "dsh", sessionId: "sess-1", projectId: p.data.projectId, title: "S1" });
    const s2 = handle.engine.upsertSession({ host: "dsh", sessionId: "sess-2", projectId: p.data.projectId, title: "S2" });
    assert.equal(s1.ok && s2.ok, true);

    handle.engine.upsertPresence({ sessionUid: s1.data.sessionUid, writeScopes: ["I:/work/app/src"], status: "active" });
    handle.engine.upsertPresence({ sessionUid: s2.data.sessionUid, writeScopes: ["I:/work/app/src/client"], status: "active" });

    // Overlap detection
    const pres = handle.engine.listPresence(p.data.projectId);
    assert.equal(pres.ok, true);
    assert.equal(pres.data.overlaps.length, 1);

    // Mount agent.ctx with real DSH 0.3.0 `agent.id` (no fake sessionId field)
    let installedGuard = null;
    let guardDisposed = false;
    const agentHub = createEventHub();
    const agentCtx = {
      tools: {
        guard(fn) {
          installedGuard = fn;
          return () => {
            guardDisposed = true;
            installedGuard = null;
          };
        },
      },
      on: agentHub.on,
    };
    rootHub.emit("agent/created", { agent: { id: "sess-1", ctx: agentCtx } });
    assert.ok(installedGuard !== null);
    assert.equal(agentHub.listenerCount("tools/result"), 1);

    // Native DSH `write` with real `exec.arguments` inside scope -> allowed (returns undefined)
    assert.equal(
      installedGuard({ name: "write", arguments: { file_path: "I:\\work\\app\\src\\main.ts", content: "ok" }, agent: { id: "sess-1" } }),
      undefined,
    );
    // Read tool outside scope -> allowed (not a write tool)
    assert.equal(
      installedGuard({ name: "read", arguments: { file_path: "I:\\work\\app\\package.json" }, agent: { id: "sess-1" } }),
      undefined,
    );
    // Native DSH `edit` outside scope -> DENIED
    const denyOut = installedGuard({ name: "edit", arguments: { file_path: "I:/work/app/package.json" }, agent: { id: "sess-1" } });
    assert.ok(denyOut && typeof denyOut.reason === "string");
    // Traversal escape -> DENIED
    const denyTrav = installedGuard({ name: "write", arguments: { file_path: "I:/work/app/src/../../secret.txt" }, agent: { id: "sess-1" } });
    assert.ok(denyTrav && typeof denyTrav.reason === "string");
    // Native DSH `apply_patch` inside scope -> allowed
    assert.equal(
      installedGuard({
        name: "apply_patch",
        arguments: { input: "*** Begin Patch\n*** Update File: I:/work/app/src/ok.ts\n@@\n-a\n+b\n*** End Patch" },
        agent: { id: "sess-1" },
      }),
      undefined,
    );
    // Native DSH `apply_patch` targeting outside scope (or Move to outside) -> DENIED
    const denyPatchOut = installedGuard({
      name: "apply_patch",
      arguments: {
        input: "*** Begin Patch\n*** Update File: I:/work/app/src/ok.ts\n*** Move to: I:/work/app/escaped.ts\n*** End Patch",
      },
      agent: { id: "sess-1" },
    });
    assert.ok(denyPatchOut && typeof denyPatchOut.reason === "string", "apply_patch Move to outside scope must be denied");
    // Fail-closed: known write tool with empty/unparseable path args while scopes declared -> DENIED!
    const denyEmptyPath = installedGuard({
      name: "write",
      arguments: { content: "no path provided" },
      agent: { id: "sess-1" },
    });
    assert.ok(denyEmptyPath && typeof denyEmptyPath.reason === "string", "Pathless write tool must fail-closed when scopes are declared");

    // Disk evidence projection on tools/result with real `exec.arguments` & native `write`
    agentHub.emit("tools/result", { name: "write", arguments: { file_path: "I:/work/app/src/main.ts" }, agent: { id: "sess-1" } }, { isError: false });
    const afterPres = handle.engine.listPresence(p.data.projectId);
    const s1Pres = afterPres.data.entries.find((e) => e.sessionUid === s1.data.sessionUid);
    assert.ok(s1Pres.activeFiles.includes("I:/work/app/src/main.ts"));

    // Dual-Ownership Teardown: dispose plugin WITHOUT agent/disposed -> guard & listener cleaned up!
    handle.dispose();
    assert.equal(guardDisposed, true);
    assert.equal(agentHub.listenerCount("tools/result"), 0);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("4. Full M1 HTTP API: goal versions + diff, root bind, claim session, switch bot, persistent rooms", async () => {
  const dir = makeTempDir("http");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const h = handle.panelHandler;

    // Create project via HTTP
    const createRes = await callApi(h, "POST", "/superfish/api/projects", {
      key: "alpha",
      name: "Alpha Project",
      type: "mixed",
    });
    assert.equal(createRes.statusCode, 201);
    assert.equal(createRes.json.data.key, "alpha");

    // Bind root_path
    const bindRes = await callApi(h, "PATCH", "/superfish/api/projects/alpha/root", {
      rootPath: "I:\\Projects\\Alpha\\",
    });
    assert.equal(bindRes.statusCode, 200);
    assert.equal(bindRes.json.data.rootPath, "i:/projects/alpha");

    // Save Goal v1 and Goal v2, then verify diff!
    const g1 = await callApi(h, "POST", "/superfish/api/projects/alpha/goal", {
      title: "Alpha 目标",
      content: "第一行\n旧目标",
    });
    const g2 = await callApi(h, "POST", "/superfish/api/projects/alpha/goal", {
      title: "Alpha 目标",
      content: "第一行\n新目标\n追加验收",
    });
    assert.equal(g1.statusCode, 201);
    assert.equal(g2.statusCode, 201);
    assert.equal(g2.json.data.version, 2);

    const diffRes = await callApi(
      h,
      "GET",
      `/superfish/api/docs/${g2.json.data.docId}/content?compareTo=${g1.json.data.docId}`,
    );
    assert.equal(diffRes.statusCode, 200);
    assert.ok(diffRes.json.data.diff.some((d) => d.kind === "remove" && d.text === "旧目标"));
    assert.ok(diffRes.json.data.diff.some((d) => d.kind === "add" && d.text === "新目标"));

    // Unassigned session claim
    const uSess = handle.engine.upsertSession({ host: "dsh", sessionId: "unassigned-1", title: "Loose Chat" });
    const claimRes = await callApi(h, "POST", `/superfish/api/sessions/${uSess.data.sessionUid}/claim`, {
      projectId: createRes.json.data.projectId,
    });
    assert.equal(claimRes.statusCode, 200);
    assert.equal(claimRes.json.data.projectKey, "alpha");

    // Persistent Room + Messages
    const roomRes = await callApi(h, "POST", "/superfish/api/rooms", {
      projectId: createRes.json.data.projectId,
      name: "架构同步",
      topic: "M1 联调",
    });
    assert.equal(roomRes.statusCode, 201);
    const roomId = roomRes.json.data.roomId;

    const msgRes = await callApi(h, "POST", `/superfish/api/rooms/${roomId}/messages`, {
      kind: "decision",
      body: "确认采用物理写域守卫",
    });
    assert.equal(msgRes.statusCode, 201);

    const listMsgRes = await callApi(h, "GET", `/superfish/api/rooms/${roomId}/messages`);
    assert.equal(listMsgRes.statusCode, 200);
    assert.equal(listMsgRes.json.data.length, 1);
    assert.equal(listMsgRes.json.data[0].body, "确认采用物理写域守卫");

    // Verify pure helpers exported cleanly
    assert.equal(evaluateWriteScope(["i:/a"], ["i:/a/b"]).allowed, true);
    assert.equal(detectScopeOverlaps([]).length, 0);
    assert.equal(computeLineDiff("a", "b").length, 2);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("5. Session reassign (A -> B), unclaim back to unassignedOnly, archived-project guard & project edit/archive/restore", async () => {
  const dir = makeTempDir("sess-proj-edit");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const h = handle.panelHandler;

    // Create project A and project B
    const pA = (await callApi(h, "POST", "/superfish/api/projects", {
      key: "proj-a",
      name: "项目甲",
      type: "code",
    })).json.data;
    const pB = (await callApi(h, "POST", "/superfish/api/projects", {
      key: "proj-b",
      name: "项目乙",
      type: "content",
      contentKind: "video",
    })).json.data;

    const stA = (await callApi(h, "POST", `/superfish/api/projects/${pA.key}/streams`, {
      name: "甲研发线",
    })).json.data;

    // Create an unassigned session + presence
    const sess = handle.engine.upsertSession({
      host: "dsh",
      sessionId: "dsh_reassign_1",
      title: "跨项目迁移测试会话",
    }).data;
    handle.engine.upsertPresence({
      sessionUid: sess.sessionUid,
      writeScopes: ["src/"],
      status: "active",
    });

    // Claim into project A + stream A
    const claimA = await callApi(h, "POST", `/superfish/api/sessions/${sess.sessionUid}/claim`, {
      projectId: pA.projectId,
      streamId: stA.streamId,
    });
    assert.equal(claimA.statusCode, 200);
    assert.equal(claimA.json.data.projectId, pA.projectId);
    assert.equal(claimA.json.data.streamId, stA.streamId);

    // Negative: claiming into project B with stream from project A must fail
    const badStream = await callApi(h, "POST", `/superfish/api/sessions/${sess.sessionUid}/claim`, {
      projectId: pB.projectId,
      streamId: stA.streamId,
    });
    assert.equal(badStream.statusCode, 400);
    assert.equal(badStream.json.error.code, "INVALID_STREAM");

    // Direct reassign from project A -> project B (no streamId -> clears old stream_id!)
    const claimB = await callApi(h, "POST", `/superfish/api/sessions/${sess.sessionUid}/claim`, {
      projectId: pB.projectId,
    });
    assert.equal(claimB.statusCode, 200);
    assert.equal(claimB.json.data.projectId, pB.projectId);
    assert.equal(claimB.json.data.projectKey, "proj-b");
    assert.equal(claimB.json.data.streamId, null);

    // Unclaim session back to unassignedOnly
    const unclaimRes = await callApi(h, "POST", `/superfish/api/sessions/${sess.sessionUid}/unclaim`, {});
    assert.equal(unclaimRes.statusCode, 200);
    assert.equal(unclaimRes.json.data.projectId, null);
    assert.equal(unclaimRes.json.data.streamId, null);

    // Verify DB truth: sf_sessions & sf_session_presence both cleared
    const unassigned = (await callApi(h, "GET", "/superfish/api/sessions?unassigned=1")).json.data;
    assert.ok(unassigned.some((s) => s.sessionUid === sess.sessionUid));
    const presAfterUnclaim = handle.engine.listPresence().data.entries.find((p) => p.sessionUid === sess.sessionUid);
    assert.ok(presAfterUnclaim);
    assert.equal(presAfterUnclaim.projectId, null);

    // Project edit: rename, switch type to content+article, then ops (clears contentKind), pause, archive, restore
    const emptyNameRes = await callApi(h, "PATCH", `/superfish/api/projects/${pA.key}`, { name: "   " });
    assert.equal(emptyNameRes.statusCode, 400);
    assert.equal(emptyNameRes.json.error.code, "INVALID_PROJECT_NAME");

    const editContent = await callApi(h, "PATCH", `/superfish/api/projects/${pA.key}`, {
      name: "项目甲·改名",
      type: "content",
      contentKind: "article",
      status: "paused",
    });
    assert.equal(editContent.statusCode, 200);
    assert.equal(editContent.json.data.name, "项目甲·改名");
    assert.equal(editContent.json.data.type, "content");
    assert.equal(editContent.json.data.contentKind, "article");
    assert.equal(editContent.json.data.status, "paused");

    const archiveRes = await callApi(h, "PATCH", `/superfish/api/projects/${pA.key}`, {
      type: "ops",
      status: "archived",
    });
    assert.equal(archiveRes.statusCode, 200);
    assert.equal(archiveRes.json.data.type, "ops");
    assert.equal(archiveRes.json.data.contentKind, null, "Switching away from content must clear content_kind");
    assert.equal(archiveRes.json.data.status, "archived");

    // Negative: cannot claim session into archived project
    const claimArchived = await callApi(h, "POST", `/superfish/api/sessions/${sess.sessionUid}/claim`, {
      projectId: pA.projectId,
    });
    assert.equal(claimArchived.statusCode, 400);
    assert.equal(claimArchived.json.error.code, "PROJECT_ARCHIVED");

    // Verify archived_at is populated when archived and cleared when restored
    const roDb1 = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const rowArch = roDb1.prepare("SELECT archived_at FROM sf_projects WHERE project_id = ?").get(pA.projectId);
      assert.ok(typeof rowArch?.archived_at === "string" && rowArch.archived_at.length > 0);
    } finally {
      roDb1.close();
    }

    const restoreRes = await callApi(h, "PATCH", `/superfish/api/projects/${pA.key}`, { status: "active" });
    assert.equal(restoreRes.statusCode, 200);
    assert.equal(restoreRes.json.data.status, "active");

    const roDb2 = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const rowRestored = roDb2.prepare("SELECT archived_at FROM sf_projects WHERE project_id = ?").get(pA.projectId);
      assert.equal(rowRestored?.archived_at, null);
      const evTypes = roDb2.prepare("SELECT type FROM sf_events ORDER BY seq ASC").all().map((r) => String(r.type));
      assert.ok(evTypes.includes("session.unclaimed"));
      assert.ok(evTypes.includes("project.updated"));
      assert.ok(evTypes.includes("project.archived"));
      assert.ok(evTypes.includes("project.restored"));
    } finally {
      roDb2.close();
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

await test("6. Project delete: confirmation gate, human gate, L2 deny, full 11-table FK-safe cleanup, memory preservation & EngineForTools isolation", async () => {
  const dir = makeTempDir("proj-delete-full");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const h = handle.panelHandler;
    const engine = handle.engine;

    // 6a. EngineForTools proxy MUST physically block updateProject / deleteProject / unclaimSessionFromProject
    const toolsProxy = createToolsEngineProxy(engine);
    for (const forbiddenMethod of ["updateProject", "deleteProject", "unclaimSessionFromProject"]) {
      assert.throws(
        () => toolsProxy[forbiddenMethod],
        /ENGINE_SCOPE_VIOLATION/,
        `EngineForTools must block ${forbiddenMethod}`,
      );
      assert.equal(forbiddenMethod in toolsProxy, false, `${forbiddenMethod} must not appear in EngineForTools`);
    }

    // 6b. Populate a project with EVERY referencing table + memory.sqlite entry
    const proj = engine.createProject({
      key: "doomed-proj",
      name: "待彻底删除的综合项目",
      type: "mixed",
      rootPath: "I:/work/doomed-root",
    }, "owner").data;
    const stream = engine.createStream({
      projectKey: proj.key,
      name: "核心研发线",
      weight: 60,
      actorId: "owner",
    }).data;
    engine.addProjectRoot({
      projectKey: proj.key,
      path: "I:/work/doomed-extra",
      label: "附加目录",
      streamId: stream.streamId,
      actorKind: "human",
      actorId: "owner",
    });
    const seededKr = engine.createKeyResult({
      projectKey: proj.key,
      streamId: stream.streamId,
      title: "关键成果1",
      deliverable: "可运行的项目交付物",
      visibleOutcome: "项目页面可打开",
      acceptance: "验收通过",
      requiredKinds: ["link"],
      actorKind: "human",
      actorId: "owner", humanApprovalVerified: true,
    });
    assert.equal(seededKr.ok, true, `createKeyResult for delete fixture failed: ${seededKr.code ?? ""} ${seededKr.message ?? ""}`);
    engine.saveProjectGoal(proj.key, "总目标", "# 目标正文", "owner");
    const sess = engine.upsertSession({
      host: "dsh",
      sessionId: "dsh_doomed_sess",
      projectId: proj.projectId,
      streamId: stream.streamId,
      title: "关联执行会话",
    }).data;
    engine.upsertPresence({
      sessionUid: sess.sessionUid,
      writeScopes: ["I:/work/doomed-root/src"],
      status: "active",
    });
    engine.createRoom(proj.projectId, "额外讨论组", "测试清理", "owner");
    const ticket = engine.createQuestionTicket({
      projectId: proj.projectId,
      streamId: stream.streamId,
      sourceSessionUid: sess.sessionUid,
      sourceHostSessionId: sess.sessionId,
      sourceBotId: sess.botId,
      leaderBotId: null,
      leaderSessionUid: null,
      questions: [{ id: "q1", question: "删除前遗留问题" }],
      status: "awaiting_human",
    }).data;

    // Insert sf_approvals + sf_attention rows referencing project_id directly in control.sqlite
    const rwCtrl = openSqlite(join(dir, "control.sqlite"));
    try {
      const now = new Date().toISOString();
      rwCtrl.prepare(
        `INSERT INTO sf_approvals (approval_id, subject_kind, subject_id, project_id, requested_by, requested_at, status, ready_state)
         VALUES ('apr_doomed_1', 'ops', 'op_1', ?, 'owner', ?, 'pending', 'ready')`,
      ).run(proj.projectId, now);
      rwCtrl.prepare(
        `INSERT INTO sf_attention (attention_id, kind, target_kind, target_id, project_id, dedup_key, created_at)
         VALUES ('att_doomed_1', 'alert', 'human', 'owner', ?, 'dk_doomed_1', ?)`,
      ).run(proj.projectId, now);
    } finally {
      rwCtrl.close();
    }

    // Write a memory entry in memory.sqlite scoped to this project — MUST survive deletion untouched!
    const memRes = engine.writeMemory({
      scopeKind: "project",
      scopeId: `project:${proj.key}`,
      kind: "lesson",
      title: "必须完整保留的历史记忆",
      body: "即使项目被彻底删除，memory.sqlite 中的历史记忆也绝不能被删除。",
      createdByKind: "human",
      createdById: "owner",
    });
    assert.equal(memRes.ok, true);
    const memId = memRes.data.entry.entryId;

    // 6c. Negative checks
    // Missing confirmed=true via HTTP -> 400 CONFIRMATION_REQUIRED
    const noConfirmHttp = await callApi(h, "DELETE", `/superfish/api/projects/${proj.key}`, {});
    assert.equal(noConfirmHttp.statusCode, 400);
    assert.equal(noConfirmHttp.json.error.code, "CONFIRMATION_REQUIRED");

    // Non-owner HTTP peer -> 403 OWNER_REQUIRED across PATCH / DELETE / unclaim
    const viewerPeer = { id: "peer-v", principal: { kind: "viewer", id: "guest" } };
    assert.equal((await callApi(h, "PATCH", `/superfish/api/projects/${proj.key}`, { name: "x" }, viewerPeer)).statusCode, 403);
    assert.equal((await callApi(h, "DELETE", `/superfish/api/projects/${proj.key}`, { confirmed: true }, viewerPeer)).statusCode, 403);
    assert.equal((await callApi(h, "POST", `/superfish/api/sessions/${sess.sessionUid}/unclaim`, {}, viewerPeer)).statusCode, 403);

    // Non-human caller at domain layer -> HUMAN_GATE_REQUIRED
    const botDelete = engine.deleteProject(proj.key, {
      confirmed: true,
      actorKind: "bot",
      actorId: "bot_rogue",
      attribution: {
        actorKind: "bot",
        actorId: "bot_rogue",
        onBehalfOf: "human:owner",
        recordedBy: "tool:spoof",
        delegationRef: "fake",
      },
    });
    assert.equal(botDelete.ok, false);
    assert.equal(botDelete.code, "HUMAN_GATE_REQUIRED");

    // Explicit L2 deny policy for project.delete blocks even verified human owner
    const denyPol = engine.createPolicy({
      subjectKind: "principal",
      subjectId: "*",
      capability: "project.delete",
      scopeKind: "project",
      scopeId: proj.projectId,
      effect: "deny",
      grantedBy: "owner",
      humanApprovalVerified: true,
      reason: "临时锁定禁止删除",
    }).data;
    const l2Blocked = await callApi(h, "DELETE", `/superfish/api/projects/${proj.key}`, { confirmed: true });
    assert.equal(l2Blocked.statusCode, 403);
    assert.equal(l2Blocked.json.error.code, "POLICY_DENIED");
    engine.revokePolicy(denyPol.policyId, "owner", "解除测试锁定", { humanApprovalVerified: true });

    // 6d. Confirmed owner deletion succeeds with accurate impact counters
    const delRes = await callApi(h, "DELETE", `/superfish/api/projects/${proj.key}`, { confirmed: true });
    assert.equal(delRes.statusCode, 200, `Expected 200 on confirmed delete, got ${delRes.statusCode}: ${JSON.stringify(delRes.json)}`);
    const impact = delRes.json.data;
    assert.equal(impact.projectId, proj.projectId);
    assert.equal(impact.key, proj.key);
    assert.equal(impact.detachedSessions, 1);
    assert.equal(impact.removedStreams, 1);
    assert.equal(impact.detachedDocs, 1);
    assert.equal(impact.removedRoots, 2);
    assert.equal(impact.removedKeyResults, 1);
    assert.ok(impact.archivedRooms >= 2); // steering room + extra room
    assert.equal(impact.detachedTickets, 1);

    // Project gone
    const detailAfter = engine.getProjectDetail(proj.key);
    assert.equal(detailAfter.ok, false);
    assert.equal(detailAfter.code, "PROJECT_NOT_FOUND");

    // Session detached into unassignedOnly with cleared stream_id & presence.project_id
    const unassignedAfter = engine.listSessions({ unassignedOnly: true }).data;
    const detachedSess = unassignedAfter.find((s) => s.sessionUid === sess.sessionUid);
    assert.ok(detachedSess, "Detached session must appear in unassignedOnly list");
    assert.equal(detachedSess.projectId, null);
    assert.equal(detachedSess.streamId, null);
    const presAfter = engine.listPresence().data.entries.find((p) => p.sessionUid === sess.sessionUid);
    assert.equal(presAfter.projectId, null);

    // Historical memory in memory.sqlite 100% preserved!
    const memAfter = engine.getMemoryDetail(memId);
    assert.equal(memAfter.ok, true);
    assert.equal(memAfter.data.title, "必须完整保留的历史记忆");

    // Verify SQLite FK check = 0, event chain intact, and 4-slot audit present
    const roCtrl = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const fkViolations = roCtrl.prepare("PRAGMA foreign_key_check").all();
      assert.equal(fkViolations.length, 0, `FK check must have 0 violations, got ${JSON.stringify(fkViolations)}`);

      const apr = roCtrl.prepare("SELECT project_id FROM sf_approvals WHERE approval_id = 'apr_doomed_1'").get();
      assert.equal(apr?.project_id, null);
      const att = roCtrl.prepare("SELECT project_id FROM sf_attention WHERE attention_id = 'att_doomed_1'").get();
      assert.equal(att?.project_id, null);
      const qtk = roCtrl.prepare("SELECT project_id, stream_id FROM sf_question_tickets WHERE ticket_id = ?").get(ticket.ticketId);
      assert.equal(qtk?.project_id, null);
      assert.equal(qtk?.stream_id, null);

      const delEvent = roCtrl.prepare("SELECT * FROM sf_events WHERE type = 'project.deleted' ORDER BY seq DESC LIMIT 1").get();
      assert.ok(delEvent, "project.deleted event must be recorded");
      const delPayload = JSON.parse(String(delEvent.payload));
      assert.equal(delPayload.detachedSessions, 1);
      assert.equal(delPayload.memoriesPreserved, true);

      const delAudit = roCtrl
        .prepare("SELECT * FROM sf_audit WHERE action = 'project.deleted' AND target_id = ? ORDER BY ts DESC LIMIT 1")
        .get(proj.projectId);
      assert.ok(delAudit, "project.deleted audit must be recorded");
      assert.equal(delAudit.decision, "allow");
      assert.equal(delAudit.on_behalf_of, "human:owner");
      assert.equal(delAudit.recorded_by, "panel:http");
      assert.equal(delAudit.delegation_ref, "human_gate:project.delete");

      const allEvents = roCtrl
        .prepare("SELECT seq, event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject FROM sf_events ORDER BY seq ASC")
        .all();
      const chain = verifyEventChain(allEvents);
      assert.equal(chain.ok, true, `Event hash chain must stay intact after project deletion: ${chain.reason}`);
    } finally {
      roCtrl.close();
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// O-05: SessionRuntime same-batch multi-tree persistence + real timeline/remove deletion, and
// parentSession-only forks staying root sessions (DSH header: parentSession alone is NOT subagent).
await test("O-05. SessionRuntime keeps multiple timeline trees per batch, deletes removed trees, and does not misclassify parentSession roots", () => {
  const dir = makeTempDir("o05-timeline");
  const hub = createEventHub();
  const handle = applyForTest(
    {
      on: hub.on,
      webServer: { register: () => () => {} },
    },
    { dataDir: dir, sessionBatchDelayMs: 5000 },
  );
  try {
    const created = handle.engine.createProject(
      { key: "o05", name: "O05 Timeline", type: "code", rootPath: "I:/repos/o05" },
      "owner",
    );
    assert.equal(created.ok, true);

    hub.emit("session/created", { id: "o05-s1", header: { cwd: "I:/repos/o05", title: "O05 Runtime" } });
    // Both trees arrive inside the same 150ms micro-batch (pre-fix: second overwrote first).
    hub.emit("session/event", { id: "o05-s1" }, {
      type: "plugin:timeline/tree",
      data: {
        tree: {
          id: "o05-tree-a",
          title: "Tree A",
          tasks: [
            { id: "a1", parent: null, title: "A1 done", status: "done", timeShare: 1 },
            { id: "a2", parent: null, title: "A2 half", status: "active", done: [1, 2], timeShare: 1 },
          ],
        },
      },
    });
    hub.emit("session/event", { id: "o05-s1" }, {
      type: "plugin:timeline/tree",
      data: {
        tree: {
          id: "o05-tree-b",
          title: "Tree B",
          tasks: [{ id: "b1", parent: null, title: "B1 pending", status: "pending", timeShare: 1 }],
        },
      },
    });
    hub.emit("session/flush");

    const readTimelineState = () => {
      const ro = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
      try {
        const links = ro
          .prepare("SELECT dsh_tree_id FROM sf_timeline_links WHERE dsh_session_id = 'o05-s1' ORDER BY dsh_tree_id ASC")
          .all()
          .map((r) => String(r.dsh_tree_id));
        const sess = ro
          .prepare("SELECT session_uid, timeline_summary_json FROM sf_sessions WHERE host = 'dsh' AND session_id = 'o05-s1'")
          .get();
        return {
          links,
          summary: sess ? JSON.parse(String(sess.timeline_summary_json)) : null,
        };
      } finally {
        ro.close();
      }
    };

    const both = readTimelineState();
    assert.deepEqual(both.links, ["o05-tree-a", "o05-tree-b"], "both trees from one micro-batch must survive");
    assert.equal(both.summary.totalLeaves, 3, "aggregate covers both trees (2 + 1 leaves)");
    assert.equal(both.summary.parts.done.leaves, 1);
    assert.equal(both.summary.parts.active.leaves, 1);
    assert.equal(both.summary.parts.pending.leaves, 1);
    assert.ok(Math.abs(Number(both.summary.progress) - 0.5) < 1e-6, `expected weighted progress 0.5, got ${both.summary.progress}`);

    // Real DSH `plugin:timeline/remove` payload must DELETE the link (pre-fix: ignored → ghost tree).
    hub.emit("session/event", { id: "o05-s1" }, {
      type: "plugin:timeline/remove",
      data: { version: 1, sessionId: "o05-s1", treeId: "o05-tree-a" },
    });
    hub.emit("session/flush");
    const afterA = readTimelineState();
    assert.deepEqual(afterA.links, ["o05-tree-b"], "removed tree must disappear from sf_timeline_links");
    assert.equal(afterA.summary.totalLeaves, 1, "summary reaggregates from the remaining tree only");
    assert.equal(afterA.summary.parts.done.leaves, 0, "removed tree's completed leaf must not linger in summary");
    assert.equal(afterA.summary.parts.pending.leaves, 1);

    hub.emit("session/event", { id: "o05-s1" }, {
      type: "plugin:timeline/remove",
      data: { version: 1, sessionId: "o05-s1", treeId: "o05-tree-b" },
    });
    hub.emit("session/flush");
    const none = readTimelineState();
    assert.deepEqual(none.links, [], "all removed trees leave zero ghost links");
    assert.equal(none.summary.totalLeaves, 0, "summary is the canonical empty measure, not a stale ghost");
    assert.equal(Number(none.summary.progress), 0);

    // DSH 0.3.0: an ordinary fork/rewind child carries parentSession but no subagent origin or
    // delegationDepth -> it MUST remain a visible root `dsh` session.
    hub.emit("session/created", {
      id: "o05-fork",
      header: { cwd: "I:/repos/o05", title: "O05 Fork Root", parentSession: "o05-s1" },
    });
    hub.emit("session/flush");
    assert.ok(handle.engine.getSessionByHostId("dsh", "o05-fork").ok, "parentSession-only fork must be stored as host=dsh");
    const forkSub = handle.engine.getSessionByHostId("subagent", "o05-fork");
    assert.equal(forkSub.ok ? forkSub.data : null, null, "parentSession alone must never classify a session as subagent");
    const visibleRoots = handle.engine.listSessions().data.map((s) => s.sessionId);
    assert.ok(visibleRoots.includes("o05-fork"), "ordinary fork with parentSession stays visible in default session list");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-m1] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
