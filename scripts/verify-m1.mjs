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
  measureAll,
  evaluateWriteScope,
  detectScopeOverlaps,
  computeLineDiff,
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

async function callApi(handler, method, url, body) {
  let statusCode = 0;
  let headers = {};
  let raw = "";
  const req = { method, url, ...(body !== undefined ? { body } : {}) };
  const res = {
    writeHead(code, h) { statusCode = code; headers = h; },
    end(chunk) { raw = String(chunk ?? ""); },
  };
  await handler(req, res);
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

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-m1] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
