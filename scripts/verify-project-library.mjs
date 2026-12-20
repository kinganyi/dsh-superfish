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

  // O-1: ordinary explanatory text in name/notes must pass clean(), not be rejected as a secret.
  const proseTitle = "修复 token is invalid 报错";
  const proseNote = [
    "the token is invalid",
    "secret is required by the API",
    "密码是用于登录的",
    "密码为空时请先设置",
    "密钥是成对生成的",
    "password must be at least 8 chars",
  ].join("\n");
  const proseDoc = await post({ action: "save", projectId, input: {
    kind: "document", title: proseTitle, location: "/srv/docs/token-troubleshooting.md", note: proseNote, environment: "测试",
  } });
  const storedProse = await lookup(proseDoc.id);
  assert.equal(storedProse.title, proseTitle, "ordinary explanation title must not be rejected or rewritten");
  assert.equal(storedProse.note, proseNote, "ordinary explanation notes must not be rejected or rewritten");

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
  // O-1: the real SessionRuntime persistence path must store an ordinary title unchanged.
  h.sessionRuntime.onSessionCreated({ id: "title-hygiene-session", header: { title: proseTitle } });
  h.sessionRuntime.flushNow();
  const storedTitle = db.prepare("SELECT title FROM sf_sessions WHERE host='dsh' AND session_id=?").get("title-hygiene-session");
  assert.equal(storedTitle?.title, proseTitle, "ordinary session title must reach the database verbatim");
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

  // ── O-3: revocation, deletion and policy coverage (fictional fixtures only) ────────────
  if ((await get()).supported) {
    const life = value(e.createProject({ key: "lifecycle-review", name: "生命周期测试", type: "code" }, "owner"));
    const lifeBot = value(e.createBot({ name: "生命周期测试成员", whenText: "测试" }, "owner")).botId;
    const lifeStream = value(e.createStream({ projectKey: life.key, name: "生命周期测试线", actorId: "owner" }));
    const lifeSid = "lifecycle-review-session";
    const lifeWorkerSid = "lifecycle-review-worker";
    const lifeSession = await bind(life, lifeSid, lifeBot, "pm");
    const lifeWorkerSession = await bind(life, lifeWorkerSid, lifeBot, "worker", lifeStream.streamId);
    const lifeView = () => get("?projectId=" + life.projectId);
    const lifeItem = async (itemId) => {
      const found = (await lifeView()).items.find(i => i.id === itemId);
      assert.ok(found, "lifecycle fixture item missing: " + itemId);
      return found;
    };
    const lifeSend = (sid, text, seq) => h.sessionRuntime.onSessionEvent({ id: sid, header: { title: lifeSession.title } }, {
      type: "user/message", seq, surfaceOp: "append",
      data: { id: "life-msg-" + seq, role: "user", source: { kind: "user", rpcId: "ui-life-" + seq }, content: [{ type: "text", text }] },
    });

    // 1. Paused/archived project => no session authorization; restoring active revives the shared grant.
    const lifeCredSecret = randomUUID();
    const lifeCred = await post({ action: "save", projectId: life.projectId, input: {
      kind: "credential", title: "生命周期测试凭据", account: "lifecycle-acct", location: "lifecycle.invalid", secret: lifeCredSecret,
    } });
    await act(await lifeItem(lifeCred.id), "share", { projectId: life.projectId, shared: true });
    assert.equal((await read(lifeSid, lifeCred.id)).secret, lifeCredSecret);
    assert.equal((await read(lifeWorkerSid, lifeCred.id)).secret, lifeCredSecret);
    assert.equal((await search(lifeSid, "lifecycle-acct")).length, 1);

    value(e.updateProject(life.key, { status: "paused" }, "owner"));
    for (const sid of [lifeSid, lifeWorkerSid]) {
      assert.equal((await tool(sid, { action: "search", q: "" })).ok, false, "paused project must deny session search");
      assert.equal((await read(sid, lifeCred.id)).ok, false, "paused project must deny credential reveal");
    }
    assert.deepEqual(await search(cid, "lifecycle-acct"), [], "other projects must never see lifecycle items");
    value(e.updateProject(life.key, { status: "active" }, "owner"));
    assert.equal((await read(lifeSid, lifeCred.id)).secret, lifeCredSecret, "restoring active revives the shared grant");
    assert.equal((await read(lifeWorkerSid, lifeCred.id)).secret, lifeCredSecret);
    value(e.updateProject(life.key, { status: "archived" }, "owner"));
    assert.equal((await read(lifeSid, lifeCred.id)).ok, false, "archived project must deny credential reveal");
    assert.equal((await tool(lifeWorkerSid, { action: "search", q: "lifecycle-acct" })).ok, false, "archived project must deny search");
    value(e.updateProject(life.key, { status: "active" }, "owner"));
    assert.equal((await read(lifeSid, lifeCred.id)).secret, lifeCredSecret);

    // 2. Explicit grant is bound to the old sessionUid; roster removal revokes the replacement too.
    const boundSecret = randomUUID();
    const boundCred = await post({ action: "save", projectId: life.projectId, input: {
      kind: "credential", title: "会话绑定测试凭据", account: "bound-acct", location: "bound.invalid", secret: boundSecret,
    } });
    const workerBefore = (await lifeView()).members.find(m => m.sessionUid === lifeWorkerSession.sessionUid);
    assert.ok(workerBefore && workerBefore.botId === lifeBot);
    await act(await lifeItem(boundCred.id), "grant", { projectId: life.projectId, readers: [workerBefore] });
    assert.equal((await read(lifeWorkerSid, boundCred.id)).secret, boundSecret);
    assert.equal((await read(lifeSid, boundCred.id)).ok, false, "only the granted worker session may read");
    const replacementId = "lifecycle-review-worker-replaced";
    const replacement = value(e.upsertSession({ host: "dsh", sessionId: replacementId, botId: lifeBot,
      title: "替换后的生命周期会话", projectId: life.projectId, status: "active", streamId: lifeStream.streamId }));
    // Same exact-membership rule for steering speech: the old session can post while its seat is
    // bound, loses post_steering once rebound, and the newly bound session can speak.
    const postTool = tools.get("superfish_post_steering");
    assert.ok(postTool, "superfish_post_steering must be registered");
    const lifeRoomId = value(e.getProjectDetail(life.key)).steeringRoom.roomId;
    const lifeRoomCount = () => value(e.listRoomMessages(lifeRoomId, 100)).length;
    const preRebindPost = await postTool.execute(
      { projectKey: life.key, actor: "换绑前 Worker 会话", body: "换绑前正常留痕", mentions: ["none"] },
      { callId: "life-post-before-rebind", agent: { id: lifeWorkerSid } },
    );
    assert.equal(preRebindPost.error, undefined, "bound worker session may post before the rebind");
    assert.ok(preRebindPost.messageId, "pre-rebind post must return its message id");
    const beforeRebindRoomCount = lifeRoomCount();
    value(e.bindMembershipSession(workerBefore.membershipId, replacement.sessionUid, "owner"));
    const workerAfter = (await lifeView()).members.find(m => m.membershipId === workerBefore.membershipId);
    assert.ok(workerAfter && workerAfter.sessionUid === replacement.sessionUid && workerAfter.sessionUid !== lifeWorkerSession.sessionUid);
    assert.equal((await read(lifeWorkerSid, boundCred.id)).ok, false, "old sessionUid must lose access after replacement");
    assert.equal((await read(replacementId, boundCred.id)).ok, false, "an existing grant must not silently follow the new sessionUid");
    const replacementSearch = await tool(replacementId, { action: "search", q: "bound-acct" });
    assert.equal(replacementSearch.ok, true, "the new session is a valid member and can search");
    assert.deepEqual(replacementSearch.results, [], "but the old session-bound grant does not transfer");
    const oldPost = await postTool.execute(
      { projectKey: life.key, actor: "旧 Worker 会话", body: "换绑后旧会话仍尝试发言", mentions: ["none"] },
      { callId: "life-post-old-rebound", agent: { id: lifeWorkerSid } },
    );
    assert.equal(oldPost.ok, false);
    assert.equal(oldPost.error, "MEMBERSHIP_REQUIRED", "old session with no active membership must be denied post_steering");
    assert.equal(lifeRoomCount(), beforeRebindRoomCount, "rejected old-session post must not persist a room message");
    const newPost = await postTool.execute(
      { projectKey: life.key, actor: "新 Worker 会话", body: "换绑后新会话正常留痕", mentions: ["none"] },
      { callId: "life-post-new-rebound", agent: { id: replacementId } },
    );
    assert.equal(newPost.error, undefined, "newly bound replacement session must be allowed to post: " + JSON.stringify(newPost).slice(0, 150));
    assert.ok(newPost.messageId, "post-rebind post must return its message id");
    assert.equal(lifeRoomCount(), beforeRebindRoomCount + 1, "accepted new-session post must persist one room message");
    await act(await lifeItem(boundCred.id), "grant", { projectId: life.projectId, readers: [workerAfter] });
    assert.equal((await read(replacementId, boundCred.id)).secret, boundSecret, "explicit re-grant to the new session works");
    assert.equal((await read(lifeWorkerSid, boundCred.id)).ok, false);
    value(e.removeProjectMembership(life.key, workerBefore.membershipId, "owner"));
    assert.equal((await read(replacementId, boundCred.id)).ok, false, "removed member must lose credential reveal");
    assert.equal((await tool(replacementId, { action: "search", q: "bound-acct" })).ok, false, "removed member must lose search");

    // 3. Policy scoping: credential.write only blocks credential capture; read denials block whole search.
    const ordinaryProposal = await tool(lifeSid, { action: "propose", kind: "document", title: "策略测试文档", location: "/srv/lifecycle/docs/policy.md", environment: "测试" });
    assert.equal(ordinaryProposal.ok, true, ordinaryProposal.message);
    assert.equal(ordinaryProposal.status, "pending");
    const ordinaryItem = await lifeItem(ordinaryProposal.id);
    await act(ordinaryItem, "accept", { projectId: life.projectId });
    const denyCredentialWrite = e.storage.createPolicy({ subjectKind: "bot", subjectId: lifeBot, capability: "credential.write",
      scopeKind: "global", scopeId: "*", effect: "deny", grantedBy: "owner" });
    const ordinaryWhileDenied = await tool(lifeSid, { action: "propose", kind: "service", title: "拒绝期间普通资料", location: "https://lifecycle.invalid/status", environment: "测试" });
    assert.equal(ordinaryWhileDenied.ok, true, "credential.write deny must not block ordinary resource proposals");
    assert.equal(ordinaryWhileDenied.status, "pending");
    const countBeforeBlockedCapture = (await lifeView()).items.length;
    const blockedCaptureSecret = randomUUID();
    lifeSend(lifeSid, "生产服务器：192.0.2.55 账号：denied-lifecycle 密码：" + blockedCaptureSecret, 1);
    await delay(400);
    const afterBlockedCapture = await lifeView();
    assert.equal(afterBlockedCapture.items.some(item => item.account === "denied-lifecycle"), false, "credential.write deny must stop live credential capture");
    assert.equal(afterBlockedCapture.items.length, countBeforeBlockedCapture, "credential.write deny must not create a credential item");
    e.storage.revokePolicy(denyCredentialWrite.policyId, "test");
    const allowedCaptureSecret = randomUUID();
    lifeSend(lifeSid, "生产服务器：192.0.2.56 账号：allowed-lifecycle 密码：" + allowedCaptureSecret, 2);
    const capturedCredential = await andThen(async () => (await lifeView()).items.find(item => item.account === "allowed-lifecycle"));
    assert.equal(capturedCredential.kind, "credential");
    assert.equal((await read(lifeSid, capturedCredential.id)).secret, allowedCaptureSecret, "capture resumes after the deny is revoked");

    const allowLibraryRead = e.storage.createPolicy({ subjectKind: "bot", subjectId: lifeBot, capability: "library.read",
      scopeKind: "global", scopeId: "*", effect: "allow", grantedBy: "owner" });
    const denyLibraryRead = e.storage.createPolicy({ subjectKind: "bot", subjectId: lifeBot, capability: "library.read",
      scopeKind: "global", scopeId: "*", effect: "deny", grantedBy: "owner" });
    assert.equal((await tool(lifeSid, { action: "search", q: "" })).ok, false, "library.read deny blocks whole search despite a global allow");
    assert.equal((await read(lifeSid, lifeCred.id)).ok, false, "library.read deny also blocks credential reveal");
    e.storage.revokePolicy(denyLibraryRead.policyId, "test");
    const searchRestored = await tool(lifeSid, { action: "search", q: "" });
    assert.equal(searchRestored.ok, true, "revoking library.read deny restores search");
    assert.ok(searchRestored.results.some(item => item.id === ordinaryItem.id));
    assert.ok(searchRestored.results.some(item => item.id === lifeCred.id));
    const denyProjectRead = e.storage.createPolicy({ subjectKind: "bot", subjectId: lifeBot, capability: "project.read",
      scopeKind: "project", scopeId: life.projectId, effect: "deny", grantedBy: "owner" });
    assert.equal((await tool(lifeSid, { action: "search", q: "" })).ok, false, "project.read deny blocks whole search");
    assert.equal((await tool(lifeSid, { action: "propose", kind: "service", title: "读取拒绝期间普通资料", location: "https://lifecycle.invalid/blocked" })).ok, false,
      "read denial also blocks writes that need dedupe");
    e.storage.revokePolicy(denyProjectRead.policyId, "test");
    assert.equal((await tool(lifeSid, { action: "search", q: "" })).ok, true);
    e.storage.revokePolicy(allowLibraryRead.policyId, "test");

    // 4. Wildcard subject deny: credential.read hides credentials while ordinary search stays alive.
    const wildcardDeny = e.storage.createPolicy({ subjectKind: "bot", subjectId: "*", capability: "credential.read",
      scopeKind: "global", scopeId: "*", effect: "deny", grantedBy: "owner" });
    assert.equal((await read(lifeSid, lifeCred.id)).ok, false, "subjectId=* deny must block credential reveal");
    const wildcardSearch = await tool(lifeSid, { action: "search", q: "" });
    assert.equal(wildcardSearch.ok, true, "credential.read deny must not block ordinary search");
    assert.ok(wildcardSearch.results.some(item => item.id === ordinaryItem.id), "ordinary resource stays visible");
    assert.equal(wildcardSearch.results.some(item => item.kind === "credential"), false, "credentials are filtered out");
    e.storage.revokePolicy(wildcardDeny.policyId, "test");
    assert.equal((await read(lifeSid, lifeCred.id)).secret, lifeCredSecret);
    assert.ok((await tool(lifeSid, { action: "search", q: "lifecycle-acct" })).results.some(item => item.kind === "credential"));
  }

  // ── O-01: ordinary project resources stay visible to the whole project; only credentials carry grants. ──
  const shareInput = { kind: "document", title: "共享口径测试资料", location: "/srv/docs/share-policy.md", environment: "测试" };
  const shareDoc = await post({ action: "save", projectId, input: shareInput });
  const shareView = await lookup(shareDoc.id);
  assert.equal(shareView.links[0].shared, true, "new ordinary project resources default to whole-project visibility");
  assert.equal((await search(sibling, "共享口径测试资料")).length, 1, "every active project member session can read an ordinary resource");
  for (const [action, extra] of [
    ["share", { shared: false }],
    ["grant", { readers: [(await projectView()).members[0]] }],
    ["save", { shared: false, input: { ...shareInput, note: "尝试取消共享" } }],
  ]) {
    const denied = await request("", { action, id: shareDoc.id, version: shareView.version, projectId, ...extra });
    assert.equal(denied.ok, false, `ordinary resource must reject ${String(action)} that narrows visibility`);
  }
  const shareAfterDenied = await lookup(shareDoc.id);
  assert.equal(shareAfterDenied.version, shareView.version, "rejected narrowing attempts must not bump the version");
  assert.equal(shareAfterDenied.links[0].shared, true, "ordinary resource stays shared after rejected attempts");
  assert.equal((await search(sibling, "共享口径测试资料")).length, 1, "member visibility is unchanged after rejected attempts");

  // A legacy row can still be unshared; the owner-facing "设为全员可查阅" action restores it (share=true is allowed).
  const legacyRow = db.prepare("SELECT metadata FROM sf_library_items WHERE id=?").get(shareDoc.id);
  const legacyMeta = JSON.parse(String(legacyRow.metadata));
  legacyMeta.links[0].shared = false;
  db.prepare("UPDATE sf_library_items SET metadata=? WHERE id=?").run(JSON.stringify(legacyMeta), shareDoc.id);
  assert.equal((await search(sibling, "共享口径测试资料")).length, 0, "legacy unshared ordinary resource is not exposed to other members");
  const healed = await act(await lookup(shareDoc.id), "share", { projectId, shared: true });
  assert.equal(healed.saved, true, "share=true restores whole-project visibility for a legacy ordinary resource");
  assert.equal((await lookup(shareDoc.id)).links[0].shared, true, "legacy row is shared again");
  assert.equal((await search(sibling, "共享口径测试资料")).length, 1, "member can read again after the restore");

  // 5. Project deletion removes its ordinary resources/versions; other projects and global credentials survive.
  const doomed = value(e.createProject({ key: "delete-review", name: "删除测试项目", type: "code" }, "owner"));
  const keeperDoc = await post({ action: "save", projectId, input: { kind: "document", title: "保留项目的普通资料", location: "/srv/keeper/keep.md", environment: "测试" } });
  const doomedDoc = await post({ action: "save", projectId: doomed.projectId, input: { kind: "document", title: "待删除项目的普通资料", location: "/srv/doomed/remove.md", environment: "测试" } });
  const dualSecret = randomUUID();
  const dualCred = await post({ action: "save", projectId: doomed.projectId, input: { kind: "credential", title: "跨项目测试凭据", account: "dual-acct", location: "dual.invalid", secret: dualSecret } });
  await act(await globalItem(dualCred.id), "link", { projectId, shared: false });
  const dualBefore = await globalItem(dualCred.id);
  assert.equal(Number(dualBefore?.version), 2, "creating then linking a credential reaches version 2");
  const countRow = (sql, ...args) => Number(db.prepare(sql).get(...args)?.n ?? 0);
  assert.equal(countRow("SELECT COUNT(*) AS n FROM sf_library_items WHERE id=?", doomedDoc.id), 1);
  assert.equal(countRow("SELECT COUNT(*) AS n FROM sf_library_versions WHERE item_id=?", doomedDoc.id), 1);
  assert.equal(countRow("SELECT COUNT(*) AS n FROM sf_library_projects WHERE project_id=? AND item_id=?", doomed.projectId, doomedDoc.id), 1);
  const deleted = value(e.deleteProject(doomed.key, { confirmed: true, actorId: "owner", humanApprovalVerified: true, attribution: {
    onBehalfOf: "human:owner", recordedBy: "test:verify-project-library", delegationRef: "human:owner:verify-project-library",
  } }));
  assert.equal(deleted.key, doomed.key);
  assert.equal(countRow("SELECT COUNT(*) AS n FROM sf_library_items WHERE id=?", doomedDoc.id), 0);
  assert.equal(countRow("SELECT COUNT(*) AS n FROM sf_library_versions WHERE item_id=?", doomedDoc.id), 0);
  assert.equal(countRow("SELECT COUNT(*) AS n FROM sf_library_projects WHERE project_id=?", doomed.projectId), 0);
  assert.equal(countRow("SELECT COUNT(*) AS n FROM sf_projects WHERE project_id=?", doomed.projectId), 0);
  assert.equal((await request("?projectId=" + doomed.projectId)).ok, false, "deleted project no longer has a library view");
  assert.equal((await lookup(keeperDoc.id)).title, "保留项目的普通资料", "other projects' ordinary resources are untouched");
  const dualAfter = await globalItem(dualCred.id);
  assert.deepEqual(dualAfter?.links.map(link => link.projectId), [projectId], "credential keeps its other-project link after one project is deleted");
  assert.equal(Number(dualAfter?.version), Number(dualBefore.version) + 1, "credential detach bumps the version once");

  await h.disposeAsync();
  h = run();
  assert.equal((await lookup(id)).version, 2);
  assert.equal((await search(cid, "可安装")).length, 1);
  console.log("PASS project library: owner, references, search, versions, live capture, dedupe, isolation, rotation and restart");
} finally {
  await h.disposeAsync();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
