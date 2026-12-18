#!/usr/bin/env node
/** Exercise the bundled panel, registered tool and session event path against disposable data only. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { applyForTest } from "../lib/index.js";

const dataDir = mkdtempSync(join(tmpdir(), "sf-library-"));
const tools = new Map();
const config = { dataDir, aiWorkerEnabled: false, allowUnauthenticatedLocalOwner: false };
const run = () => applyForTest({ tools: {
  register(def) { tools.set(def.name, def); return () => tools.delete(def.name); },
  get(name) { return tools.get(name); }, getAll() { return [...tools.values()]; },
} }, config);
let h = run();
const owner = { principal: { kind: "owner" } };
const guest = { principal: { kind: "guest" } };
function value(result) { assert.ok(result.ok, result.code + " " + result.message); return result.data; }
async function request(path = "", body, peer = owner) {
  let raw;
  const req = { method: body === undefined ? "GET" : "POST", url: "/superfish/api/library" + path, body };
  await h.panelHandler(req, { writeHead() {}, end(chunk) { raw = JSON.parse(String(chunk)); } }, peer || undefined);
  return raw;
}
const get = async (path) => value(await request(path));
const post = async (body, path) => value(await request(path, body));
const act = async (item, action, extra = {}) => post({ action, id: item.id, version: item.version, ...extra });
const reveal = async (item) => post({ id: item.id, version: item.version }, "/reveal");
const tool = (id, args) => tools.get("superfish_project_resource").execute(args, { agent: { id } });
const search = async (id, q = "") => {
  const response = await tool(id, { action: "search", q });
  assert.ok(response.ok, response.message);
  return response.results;
};
const read = (sid, id) => tool(sid, { action: "reveal", id: "sfcred://" + id });
const secret = randomUUID();
const next = randomUUID();
const cid = "writer", sibling = "other-member", external = "same-bot-other-project";
const andThen = async (fn) => {
  for (let i = 0; i < 300; i++) {
    const found = await fn();
    if (found) return found;
    await delay(120);
  }
  assert.fail("event did not arrive");
};

try {
  const e = h.engine;
  const project = value(e.createProject({ key: "example-project", name: "示例项目", type: "code" }, "owner"));
  const other = value(e.createProject({ key: "second", name: "外部", type: "code" }, "owner"));
  const projectId = project.projectId;
  const workerBot = value(e.createBot({ name: "示例执行成员", whenText: "设计" }, "owner")).botId;
  const pm = value(e.createBot({ name: "示例项目经理", whenText: "PM" }, "owner")).botId;
  const stream = value(e.createStream({ projectKey: project.key, name: "项目交付", actorId: "owner" }));
  const bind = async (p, sessionId, botId, role, streamId) => {
    const sessionTitle = sessionId + " 事务";
    const s = value(e.upsertSession({ host: "dsh", sessionId, botId, title: sessionTitle, projectId: p.projectId, status: "active", streamId }));
    value(await e.assignProjectRole({ projectKey: p.key, botId, role, streamId, sessionTitle, sessionUid: s.sessionUid, assignedBy: "owner" }));
    return s;
  };
  const session = await bind(project, cid, pm, "pm");
  await bind(project, sibling, workerBot, "worker", stream.streamId);
  await bind(other, external, pm, "pm");
  const projectView = () => get("?projectId=" + projectId);
  const lookup = async (id) => (await projectView()).items.find(i => i.id === id);
  const globalItem = async (id) => (await get()).items.find(i => i.id === id);
  assert.ok(tools.has("superfish_project_resource"));
  for (const peer of [guest, null]) {
    for (const path of ["", "?projectId=" + projectId, "/history?id=a", "/search?q=test"]) {
      assert.equal((await request(path, undefined, peer)).ok, false);
    }
    assert.equal((await request("/reveal", { id: "a", version: 1 }, peer)).ok, false);
    assert.equal((await request("", { action: "save" }, peer)).ok, false);
  }
  assert.equal((await tool("missing", { action: "search" })).ok, false);
  const input = { kind: "workspace", title: "依赖入口", location: "C:\\Work\\APP", environment: "内网" };
  const add = { action: "save", projectId, input };
  const { id } = await post(add);
  assert.equal((await request("", { ...add, input: { ...input, location: "c:/work/app/" } })).ok, false);
  for (const bad of [{ note: "密码是" + secret }, { location: "https://usr:pw@host" }, { secret }, { title: "" }]) {
    assert.equal((await request("", { ...add, input: { ...input, ...bad } })).ok, false);
  }
  assert.equal((await search(cid))[0].id, id);
  assert.deepEqual(await search(external), []);
  assert.equal((await get("/search?q=APP"))[0].projectKey, project.key);
  const before = await lookup(id);
  await act(before, "save", { projectId, input: { ...input, note: "系统" } });
  assert.equal((await request("", { action: "archive", projectId, id, version: before.version })).ok, false);
  assert.equal((await get("/history?id=" + id)).length, 2);

  value(e.ingestVaultBatch({ sourceKind: "markdown", sourceLabel: "测试", files: [
    { relPath: "项目文档/项目说明.md", aiVisible: true, content: "# 项目说明\n\n测试文档" },
  ], actorId: "owner" }));
  const doc = (await projectView()).sources.find(s => s.kind === "vault");
  assert.ok(doc);
  const linked = await post({ ...add, input: { kind: "document", title: doc.title, location: doc.location,
    ref: { kind: "vault", id: doc.id } } });
  assert.equal((await lookup(linked.id)).refState, "current");
  assert.equal((await search(cid, "项目说明")).length, 1);
  e.storage.setVaultDocAiVisible(doc.id, false);
  assert.equal((await search(cid, "项目说明")).length, 0);
  e.storage.setVaultDocAiVisible(doc.id, true);
  e.storage.memoryDb.prepare("UPDATE vault_doc SET current_version=current_version+1 WHERE doc_id=?").run(doc.id);
  assert.equal((await lookup(linked.id)).refState, "changed");
  assert.equal((await search(cid, "项目说明")).length, 0);
  e.storage.memoryDb.prepare("UPDATE vault_doc SET presence='missing' WHERE doc_id=?").run(doc.id);
  assert.equal((await lookup(linked.id)).refState, "missing");

  value(e.saveProjectGoal(project.key, "首版", "目标一", "owner"));
  value(e.writeMemory({ scopeKind: "project", scopeId: projectId, kind: "rule", title: "日志规范",
    body: "使用本地时间", aiVisible: true, createdByKind: "human", createdById: "owner" }));
  const { sources } = await projectView();
  for (const kind of ["memory", "project"]) {
    const src = sources.find(s => s.kind === kind);
    assert.ok(src?.visible);
    const saved = await post({ ...add, input: { kind: "document", title: src.title, location: src.location,
      ref: { kind, id: src.id } } });
    assert.ok((await search(cid, src.title)).length);
    assert.equal((await get("/source?id=" + saved.id)).text, kind === "memory" ? "使用本地时间" : "目标一");
    if (kind === "project") {
      value(e.saveProjectGoal(project.key, "更新版", "目标二", "owner"));
      const detail = await lookup(saved.id);
      assert.equal(detail.refState, "changed");
      assert.equal(detail.sourceRevision, "v1");
      assert.equal(detail.currentRevision, "v2");
      assert.equal((await get("/source?id=" + saved.id)).text, "目标二");
      assert.equal((await search(cid, src.title)).length, 0);
      await act(detail, "save", { projectId, input: { kind: "document", title: src.title, location: detail.currentLocation, ref: detail.ref } });
      assert.equal((await lookup(saved.id)).refState, "current");
    }
  }

  const suggestion = { action: "propose", kind: "artifact", title: "可安装版本", location: "/srv/build/releases" };
  const result = await tool(cid, suggestion);
  assert.equal(result.status, "pending");
  assert.deepEqual(await search(cid, "可安装"), []);
  await act(await lookup(result.id), "ignore", { projectId });
  assert.equal((await tool(cid, suggestion)).status, "ignored");
  await act(await lookup(result.id), "restore", { projectId });
  await act(await lookup(result.id), "accept", { projectId });
  assert.equal((await search(sibling, "可安装")).length, 1);
  assert.equal((await tool(cid, suggestion)).status, "duplicate");
  const send = (text, seq) => h.sessionRuntime.onSessionEvent({ id: cid, header: { title: session.title } }, {
    type: "user/message", seq, surfaceOp: "append",
    data: { id: "m" + seq, role: "user", source: { kind: "user", rpcId: "ui-" + seq }, content: [{ type: "text", text }] },
  });
  send("工作目录：/srv/project", 2);
  await andThen(async () => (await projectView()).items.find(i => i.location === "/srv/project"));
  const db = e.storage.controlDb;
  if ((await get()).supported) {
    send("生产服务器：192.0.2.8 账号：tester 密码：" + secret, 3);
    const c = await andThen(async () => (await get()).items.find(i => i.account === "tester"));
    assert.ok(!c.links[0].shared && c.sessionId === cid);
    assert.equal((await read(cid, c.id)).secret, secret);
    assert.equal((await reveal(c)).secret, secret);
    const reads = await get("/reads?id=" + c.id);
    assert.equal(reads.length, 2);
    assert.ok(reads.some(r => r.actor.includes(session.sessionUid)));
    assert.ok(!JSON.stringify(reads).includes(secret));
    assert.equal((await request("/reads?id=" + c.id, undefined, guest)).ok, false);
    assert.equal((await search(cid, "tester"))[0].credentialRef, "sfcred://" + c.id);
    assert.equal((await read(sibling, c.id)).ok, false);
    assert.equal((await read(external, c.id)).ok, false);
    assert.equal((await get("/search?q=tester")).length, 0);
    const denyWrite = e.storage.createPolicy({ subjectKind: "bot", subjectId: pm, capability: "library.write",
      scopeKind: "global", scopeId: "*", effect: "deny", grantedBy: "owner" });
    assert.equal((await tool(cid, { ...suggestion, location: "/home/other" })).ok, false);
    e.storage.revokePolicy(denyWrite.policyId, "test");
    const { members } = await projectView();
    assert.deepEqual(new Set(members.map(m => m.botId)), new Set([pm, workerBot]));
    const selected = members.find(m => m.botId === workerBot);
    const denySpoof = await request("", { action: "grant", id: c.id, version: c.version,
      projectId, readers: [{ ...selected, sessionUid: session.sessionUid }] });
    assert.equal(denySpoof.ok, false);
    await act(c, "grant", { projectId, readers: [selected] });
    assert.equal((await read(sibling, c.id)).secret, secret);
    assert.equal((await read(cid, c.id)).ok, false, "owner can revoke writer");
    await act(await lookup(c.id), "grant", { projectId, readers: [] });
    assert.equal((await read(sibling, c.id)).ok, false);
    await act(await lookup(c.id), "share", { projectId, shared: true });
    assert.equal((await read(sibling, c.id)).secret, secret);
    assert.equal((await read(external, c.id)).ok, false);
    const veto = e.storage.createPolicy({ subjectKind: "bot", subjectId: workerBot, capability: "credential.read",
      scopeKind: "session", scopeId: sibling, effect: "deny", grantedBy: "owner" });
    assert.equal((await read(sibling, c.id)).ok, false);
    assert.deepEqual(await search(sibling, "tester"), []);
    assert.equal((await search(sibling, "可安装")).length, 1);
    e.storage.revokePolicy(veto.policyId, "test");
    assert.equal((await search(sibling, "tester")).length, 1);
    const inFlight = read(sibling, c.id);
    await act(await lookup(c.id), "share", { projectId, shared: false });
    assert.equal((await inFlight).ok, false, "concurrent revocation must win");
    await act(await lookup(c.id), "link", { projectId: other.projectId, shared: true });
    assert.equal((await read(external, c.id)).secret, secret);
    await act(await lookup(c.id), "grant", { projectId, readers: [members.find(m => m.botId === pm)] });
    const rotated = randomUUID();
    send("生产服务器：192.0.2.8 账号：tester 密码：" + rotated, 4);
    const revision = await andThen(async () => (await get()).items.find(i => i.conflict?.id === c.id));
    assert.equal(revision.conflict.projects, 2);
    assert.equal((await read(cid, revision.id)).ok, false);
    assert.equal((await read(external, c.id)).secret, secret);
    assert.equal((await request("", { action: "accept", id: revision.id, version: revision.version })).ok, false);
    await act(revision, "rotate", { targetId: c.id, targetVersion: revision.conflict.version });
    assert.equal((await read(external, c.id)).secret, rotated);
    assert.equal(await globalItem(revision.id), undefined);
    await act(await lookup(c.id), "grant", { projectId, readers: [] });
    await act(await lookup(c.id), "save", { input: { kind: "credential", title: "新版凭据", account: "tester", secret: next } });
    assert.equal((await read(cid, c.id)).ok, false, "rotation must drop writer privilege");
    assert.equal((await read(external, c.id)).secret, next);
    await act(await globalItem(c.id), "archive");
    assert.equal((await read(external, c.id)).ok, false);
    await act(await globalItem(c.id), "restore");
    for (const linked of [projectId, other.projectId]) await act(await globalItem(c.id), "unlink", { projectId: linked });
    assert.equal((await read(external, c.id)).ok, false);
    const rows = ["items", "events", "versions", "projects"].map(table => db.prepare("SELECT * FROM sf_library_" + table).all());
    const history = await get("/history?id=" + c.id);
    const serialized = JSON.stringify([rows, history, await get(), await projectView()]);
    assert.ok(!serialized.includes(secret) && !serialized.includes(next) && !serialized.includes(rotated));
    assert.ok(!JSON.stringify(history).includes("dpapi-user"));
    await act(await globalItem(c.id), "link", { projectId: other.projectId, shared: true });
    assert.equal((await read(external, c.id)).secret, next);
    e.storage.deleteProject(other.projectId);
    assert.deepEqual((await globalItem(c.id)).links, []);
    assert.equal((await read(external, c.id)).ok, false);
    await act(await globalItem(c.id), "delete");
    assert.equal(await globalItem(c.id), undefined);
  }
  await h.disposeAsync();
  h = run();
  assert.equal((await lookup(id)).version, 2);
  assert.equal((await search(cid, "可安装")).length, 1);
  console.log("PASS project library: owner, references, search, versions, live capture, dedupe, isolation, rotation and restart");
} finally {
  await h.disposeAsync();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
