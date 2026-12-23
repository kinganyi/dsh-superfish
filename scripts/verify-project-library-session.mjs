/**
 * Runs against the built host artifact `lib/index.js` (Artifact Truth).
 * No production DB, host, or network is required.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const {
  readLibraryInputs,
  captureLibraryMessage,
  extractDshLiveEvent,
  SessionRuntime,
  redactCorpusText,
  redactMetaString,
  installProjectRoleContext,
  installSharedMemoryContext,
  SHARED_MEMORY_CONTEXT_NAME,
  buildAllSuperfishToolDefinitions,
} = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);

const secret = ["Synth", "Fixture", "927", "_!"].join("");
const pass = "生产服务器：10.12.0.4:22，用户名：deploy，密码为“" + secret + " !”";
const key = "DeepSeek API key 是 " + secret;
assert.deepEqual(readLibraryInputs(pass), [{
  kind: "credential", title: "10.12.0.4:22 登录凭据", location: "10.12.0.4:22",
  environment: "生产", account: "deploy", secret: secret + " !",
}]);
assert.equal(readLibraryInputs(key)[0].title, "DeepSeek API Key");
for (const entry of [
  key, pass, "DEEPSEEK_API_KEY = " + secret, "密钥：\n" + secret,
  "access token is " + secret, "用户名:dev 密码=" + secret,
  "口令：'" + secret + "   123'，账号：dev", "账号为river\npassword is " + secret,
]) {
  const [input] = readLibraryInputs(entry);
  assert.ok(input?.secret.startsWith(secret));
  const { secret: _, ...metadata } = input;
  assert.ok(!JSON.stringify(metadata).includes(secret));
  for (const output of [redactMetaString(entry), redactCorpusText(entry).storedText]) {
    assert.ok(!output.includes(secret) && output.includes("已脱敏"));
  }
}
for (const entry of [
  "不要收录 " + key, "例如：" + pass, "临时 " + key, "密码=" + secret, key + "？",
  "口令：changeme", "API_KEY=YOUR_API_KEY_HERE", "API_KEY=xxxx", "TOKEN=123",
  "验证码：" + secret, "仓库地址：https://user:pass@sf.invalid",
  key + "\n密码：" + secret, pass + "\n账号：ops", pass + "\n另一个服务器：192.0.2.2",
  "请读 /etc/hosts", "交付目录：/tmp/sf", "文档：E:\\cache\\notes.txt",
  "项目文档：https://docs.sf.invalid/page?access=" + secret, "团队文档：https://docs.sf.invalid/#" + secret,
  "草稿: /srv/stuff", "日志: " + "x".repeat(4096) + key, "示例：工作区：/srv/sample",
]) assert.deepEqual(readLibraryInputs(entry), []);
const unlabeled = "sk-" + "Q6M".repeat(11);
assert.equal(readLibraryInputs(unlabeled)[0].secret, unlabeled);
assert.equal(readLibraryInputs("这个项目的 DeepSeek 密钥 " + unlabeled)[0].title, "DeepSeek API Key");
assert.ok(!redactCorpusText(unlabeled).storedText.includes(unlabeled));
for (const bad of ["示例 " + unlabeled, "别记录" + unlabeled, "https://sf.invalid/" + unlabeled, unlabeled + " " + unlabeled]) {
  assert.deepEqual(readLibraryInputs(bad), []);
}
const positions = [
  ["machine", "服务器地址：192.0.2.7"],
  ["workspace", "项目工作区：E:\\app\\project"],
  ["dependency", "Node 依赖路径：/opt/bin/node"],
  ["document", "需求文档在“E:\\资料\\Super Fish\\规则.md”"],
  ["artifact", "交付目录：/srv/releases"],
  ["service", "服务地址：https://project.sf.invalid"],
];
for (const [kind, text] of positions) assert.equal(readLibraryInputs(text)[0]?.kind, kind, text);
assert.equal(readLibraryInputs(positions.map(([, s]) => s).join("\n")).length, 0);

const sid = "session-1";
const meta = { sessionId: sid, origin: "main" };
const actor = { sessionId: sid, projectId: "project-1", botId: "bot-1" };
const source = { kind: "user", rpcId: "ui-1" };
const message = { id: "message-1", role: "user", source, content: [{ type: "text", text: key }] };
const event = { type: "user/message", data: message, seq: 3, surfaceOp: "append" };
const calls = [];
let bound = false;
const library = {
  forSession: (id) => bound && id === sid ? actor : null,
  propose: async (...args) => { calls.push(args); return { status: args[2] ? "saved" : "pending" }; },
  search: (id, q) => {
    assert.equal(id, sid);
    assert.equal(q, "目标");
    return [
      { id: "i1", kind: "credential", title: "目标", secret, sessionId: sid, links: [{ projectId: "other" }] },
      { id: "i2", kind: "document", title: "目标文档" },
    ];
  },
  revealForSession: async (id, ref) => {
    if (id !== sid || ref !== "sfcred://i1") throw new Error(secret);
    return secret;
  },
};
const [segment] = extractDshLiveEvent(meta, event).segments;
assert.equal(segment.text, key);
await captureLibraryMessage(library, meta, event, segment);
assert.equal(calls.length, 0, "unbound session must not be admitted");
bound = true;
for (const mod of [
  { seq: 1 }, { type: "assistant/message" }, { data: { ...message, id: "msg_sf_123" } },
  ...[{ kind: "user" }, { ...source, kind: "schedule" }, { ...source, rpcId: "sf-1" },
    { ...source, principal: { role: "guest" } }].map((s) => ({ data: { ...message, source: s } })),
]) await captureLibraryMessage(library, { ...meta, inheritedEventCount: 2 }, { ...event, ...mod }, segment);
for (const mod of [{ origin: "side" }, { delegationDepth: 2 }, { parentSession: sid }, { agentPreset: "superfish-analyst" }]) {
  await captureLibraryMessage(library, { ...meta, ...mod }, event, segment);
}
for (const mod of [{ ingestMode: "file_scan" }, { sessionId: "other" }, { role: "assistant" }, { text: "[SuperFish 提问路由]\n" + key }]) {
  await captureLibraryMessage(library, meta, event, { ...segment, ...mod });
}
assert.equal(calls.length, 0);

// Real session callbacks, including first-message race and analyst filtering.
bound = false;
const tasks = [];
const runtime = new SessionRuntime({
  engine: {
    isAnalystSessionId: () => false,
    getSessionByHostId: () => ({ ok: false }),
    upsertSession: (s) => {
      assert.equal(s.sessionId, sid);
      assert.ok(!s.title.includes(secret));
      bound = true;
      return { ok: true, effects: [], data: { sessionUid: "u1" } };
    },
  },
  outbox: { flush: async () => {} },
  onCorpusLiveEvent: (m, ev) => {
    const [part] = extractDshLiveEvent(m, ev).segments;
    if (part) tasks.push(captureLibraryMessage(library, m, ev, part, () => runtime.flushNow()));
  },
});
const session = { id: sid, header: { title: key } };
runtime.onSessionCreated(session);
runtime.onSessionEvent(session, event);
runtime.markAnalystSessionInMemory(sid);
runtime.onSessionEvent(session, event);
await Promise.all(tasks);
runtime.dispose();
assert.equal(calls.length, 1);
assert.deepEqual(calls[0], [sid, readLibraryInputs(key)[0], true]);

// O-1: an ordinary session title (contains "token is invalid") must reach storage verbatim,
// both at session creation and when a session/title event updates it.
const plainTitle = "修复 token is invalid 报错";
const titleUpserts = [];
const titleRuntime = new SessionRuntime({
  engine: {
    isAnalystSessionId: () => false,
    getSessionByHostId: () => ({ ok: false }),
    upsertSession: (s) => {
      titleUpserts.push(s);
      return { ok: true, effects: [], data: { sessionUid: "u-title" } };
    },
  },
  outbox: { flush: async () => {} },
});
const titleSession = { id: "session-title", header: { title: plainTitle } };
titleRuntime.onSessionCreated(titleSession);
titleRuntime.flushNow();
titleRuntime.onSessionEvent(titleSession, { type: "session/title", seq: 2, data: { title: plainTitle } });
titleRuntime.flushNow();
titleRuntime.dispose();
assert.equal(titleUpserts.length, 2, "creation and title update should each persist");
for (const upsert of titleUpserts) assert.equal(upsert.title, plainTitle, "ordinary session title must be persisted verbatim");

const defs = buildAllSuperfishToolDefinitions({ engine: {}, library });
const tool = defs.find((entry) => entry.name === "superfish_project_resource");
assert.ok(tool);
assert.ok(!tool.parameters.properties.secret);
const exec = { agent: { id: sid } };
for (const unauth of [undefined, {}, { agent: { id: "other" } }, { agent: { id: sid, origin: "side" } }, { agent: { id: sid, session: { header: { delegationDepth: 1 } } } }]) {
  assert.equal((await tool.execute({ action: "reveal", id: "sfcred://i1" }, unauth)).ok, false);
}
const found = await tool.execute({ action: "search", q: "目标" }, exec);
assert.equal(found.results[0].credentialRef, "sfcred://i1");
assert.ok(!found.results[1].credentialRef);
assert.doesNotMatch(JSON.stringify(found), new RegExp("other|sessionId|" + secret));
const propose = { action: "propose", kind: "document", title: "设计文档", location: "/srv/project/design.md" };
for (const mod of [
  { fromUser: true }, { projectId: "other" }, { botId: "other" }, { secret }, { kind: "credential" },
  { kind: "note" }, { location: "https://user:pass@docs.sf.invalid" }, { note: key },
  { location: "https://sf.invalid/?key=" + secret }, { action: "reveal" },
]) assert.equal((await tool.execute({ ...propose, ...mod }, exec)).ok, false);
assert.equal(calls.length, 1);
assert.equal((await tool.execute(propose, exec)).status, "pending");
assert.equal(calls[1][2], false, "agent can only propose");
assert.equal((await tool.execute({ action: "reveal", id: "sfcred://i1" }, exec)).secret, secret);
const failure = await tool.execute({ action: "reveal", id: "other" }, exec);
assert.equal(failure.ok, false);
assert.ok(!JSON.stringify(failure).includes(secret));

// One exact-membership rule for both project resources and steering speech. The same unbound
// session is denied by both doors; adding an active worker seat opens both without changing the gate.
{
  let gateBound = false;
  const gateSession = {
    sessionUid: "u-gate", host: "dsh", sessionId: "session-gate", botId: "bot-gate", botName: "门禁验证 BOT",
    projectId: "project-gate", projectKey: "gate-proj", streamId: "stream-gate", parentSessionUid: null,
    hostArchived: false, status: "idle", title: "门禁一致性验证会话",
  };
  const gateMembership = {
    membershipId: "mem-gate", projectId: "project-gate", streamId: "stream-gate", streamName: "门禁线",
    botId: "bot-gate", botName: "门禁验证 BOT", runtimeNodeId: null, runtimeNodeName: null, role: "worker",
    sessionUid: "u-gate", hostSessionId: "session-gate", sessionTitle: gateSession.title, sessionStatus: "idle",
    presetId: "standard", title: "门禁验证", status: "active", assignedBy: "owner",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const gateDetail = {
    project: { projectId: "project-gate", key: "gate-proj", name: "门禁一致性项目", status: "active" },
    steeringRoom: { roomId: "room-gate", projectId: "project-gate" },
    memberships: [],
  };
  const posted = [];
  const gateEngine = {
    getSessionByHostId: (host, id) => ({ ok: true, data: host === "dsh" && id === gateSession.sessionId ? gateSession : null }),
    getProjectDetail: (key) => ({ ok: true, data: key === gateDetail.project.key || key === gateDetail.project.projectId ? gateDetail : null }),
    listProjectMemberships: (id) => ({ ok: true, data: gateBound && id === gateDetail.project.projectId ? [gateMembership] : [] }),
    listBots: () => ({ ok: true, data: [{ botId: gateSession.botId, name: gateMembership.botName }] }),
    getRoomSteeringHopStats: () => ({ ok: true, data: { roomBotStreak: 0, roomMaxHop: 0, threadBotStreak: 0, threadMaxHop: 0 } }),
    postRoomMessage: (input) => {
      posted.push(input);
      return { ok: true, data: { messageId: "msg-gate-1" }, effects: [] };
    },
    recordToolSpoofAudit: () => { throw new Error("membership denial must not write actor_spoof audit"); },
  };
  const gatePrincipal = {
    projectKey: "gate-proj", projectId: "project-gate", botId: "bot-gate",
    sessionId: "session-gate", uid: "u-gate", membershipId: "mem-gate",
  };
  const gateLibrary = {
    forSession: (id) => (gateBound && id === gateSession.sessionId ? gatePrincipal : null),
    search: (id, q) => {
      assert.equal(id, gateSession.sessionId);
      assert.equal(q, "");
      return [];
    },
    propose: async () => ({ status: "pending" }),
    revealForSession: async () => secret,
  };
  const gateDefs = buildAllSuperfishToolDefinitions({ engine: gateEngine, questionRouter: {}, library: gateLibrary });
  const gateResource = gateDefs.find((entry) => entry.name === "superfish_project_resource");
  const gatePost = gateDefs.find((entry) => entry.name === "superfish_post_steering");
  assert.ok(gateResource && gatePost, "both membership-gated tools must be built");
  const gateExec = { callId: "gate-consistency", agent: { id: gateSession.sessionId } };
  const gateArgs = { projectKey: gateDetail.project.key, actor: "门禁验证会话", body: "一致性验证", mentions: ["none"] };

  const unboundResource = await gateResource.execute({ action: "search", q: "" }, gateExec);
  const unboundPost = await gatePost.execute(gateArgs, gateExec);
  assert.equal(unboundResource.ok, false);
  assert.equal(unboundResource.error, "ACCESS_DENIED");
  assert.equal(unboundPost.ok, false);
  assert.equal(unboundPost.error, "MEMBERSHIP_REQUIRED");
  assert.equal(posted.length, 0, "unbound session must not persist a steering message");

  gateBound = true;
  const boundResource = await gateResource.execute({ action: "search", q: "" }, gateExec);
  const boundPost = await gatePost.execute(gateArgs, gateExec);
  assert.equal(boundResource.ok, true, JSON.stringify(boundResource).slice(0, 200));
  assert.deepEqual(boundResource.results, []);
  assert.equal(boundPost.error, undefined, JSON.stringify(boundPost).slice(0, 200));
  assert.equal(boundPost.messageId, "msg-gate-1");
  assert.equal(posted.length, 1, "bound worker seat opens exactly one persisted message");
  assert.equal(posted[0].sessionUid, gateSession.sessionUid);
  assert.equal(posted[0].botId, gateSession.botId);
}

for (const ingestMode of ["live", "file_scan"]) {
  for (const nested of [false, true]) {
    const opts = { ingestMode, toolCallCache: new Map() };
    const content = [{ type: "tool-call", id: "c", name: tool.name, arguments: secret }];
    const data = nested ? { message: { content } } : { content };
    extractDshLiveEvent(meta, { type: "assistant/message", seq: 5, data }, opts);
    assert.deepEqual(opts.toolCallCache.get("c"), { toolName: tool.name });
    const result = { toolCallId: "c", content: [{ type: "text", text: secret }] };
    const filtered = extractDshLiveEvent(meta, {
      type: "tool/result", seq: 6, data: { ...(nested ? { message: result } : result), summary: secret },
    }, opts);
    assert.equal(filtered.skippedReason, "private_library_tool");
    assert.equal(filtered.segments.length, 0);
  }
}
let context;
const dispose = installProjectRoleContext({
  ctx: { systemPrompt: { context: (c) => { context = c; } } },
  engine: { getSessionByHostId: () => ({ ok: false }), getStorageGenerations: () => ({ controlGen: 4 }) },
  library,
});
assert.equal(context.text({ session: { id: "other" } }), "");
const prompt = context.text({ session: { id: sid } });
assert.ok(prompt.includes(tool.name) && !prompt.includes(secret));
assert.equal(context.text({ session: { id: sid } }), prompt);
dispose();

// O-03 injection path: the shared-memory systemPrompt.context entry forwards the bound session's
// botId + sessionUid (+ projectId only in full mode) to assembleInjectContext and degrades safely.
{
  const calls = [];
  const prompts = [];
  const boundSession = { sessionUid: "u-inject-1", botId: "bot-1", projectId: "project-1" };
  const injectEngine = {
    getSessionByHostId: (host, id) => id === sid
      ? { ok: true, data: boundSession, effects: [] }
      : { ok: true, data: null, effects: [] },
    assembleInjectContext: (params) => {
      calls.push(params);
      return {
        ok: true,
        data: {
          staticPrefix: "STATIC-BOT-IDENTITY",
          dynamicContext: params.mode === "bot-only"
            ? "## BOT-ONLY-MEMORY"
            : "## 相关历史记忆\n- 项目记忆\n- 当前会话",
        },
      };
    },
  };
  const fakeCtx = {
    systemPrompt: {
      context: (entry) => {
        prompts.push(entry);
        return () => {
          const idx = prompts.indexOf(entry);
          if (idx >= 0) prompts.splice(idx, 1);
        };
      },
    },
  };
  const offFull = installSharedMemoryContext({ ctx: fakeCtx, engine: injectEngine, mode: "full", maxMemories: 5 });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].name, SHARED_MEMORY_CONTEXT_NAME);
  const fullText = prompts[0].text({ session: { id: sid } });
  assert.ok(fullText.includes("STATIC-BOT-IDENTITY"));
  assert.ok(fullText.includes("项目记忆") && fullText.includes("当前会话"));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].botId, "bot-1");
  assert.equal(calls[0].projectId, "project-1");
  assert.equal(calls[0].sessionUid, "u-inject-1");
  assert.equal(calls[0].mode, "full");
  assert.equal(calls[0].maxMemories, 5);
  offFull();

  const offBot = installSharedMemoryContext({ ctx: fakeCtx, engine: injectEngine, mode: "bot-only", maxMemories: 5 });
  const botText = prompts[0].text({ session: { id: sid } });
  assert.ok(botText.includes("BOT-ONLY-MEMORY") && !botText.includes("项目记忆"));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].mode, "bot-only");
  assert.equal(calls[1].projectId, null, "bot-only must not forward projectId");
  assert.equal(calls[1].sessionUid, "u-inject-1");
  offBot();

  const offNeg = installSharedMemoryContext({ ctx: fakeCtx, engine: injectEngine, mode: "full" });
  const callsBefore = calls.length;
  assert.equal(prompts[0].text({ session: { id: "unbound-session" } }), "");
  assert.equal(prompts[0].text({}), "");
  assert.equal(calls.length, callsBefore, "unbound/missing host session must not assemble memory context");
  offNeg();
}

console.log("PASS project library: owner capture, DSH lifecycle, tools, scope, corpus filtering, role context");
