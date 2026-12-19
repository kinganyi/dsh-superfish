#!/usr/bin/env node
/** Exercise the bundled host over loopback with an in-process, deterministic DSH model double. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyForTest } from "../lib/index.js";

const dir = mkdtempSync(join(tmpdir(), "sf-owner-"));
const prompts = [];
const started = Promise.withResolvers();
const cancelled = Promise.withResolvers();
const llm = {
  isModelInCatalog: (provider, model) => provider === "test" && ["one", "two"].includes(model),
  async *stream({ provider, model, system, messages, signal }) {
    const p = JSON.parse(messages[0].content[0].text);
    prompts.push({ provider, model, system, ...p });
    if (p.question === "wait") {
      started.resolve();
      await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
      cancelled.resolve();
      return;
    }
    if (p.question === "failure") throw Error("private-provider-error");
    const answer = p.question === "scan" && !p.lookup ? { lookup: "潮汐校验" }
      : p.question === "建议" ? { text: "请核对", proposal: { kind: "reflection", text: "只是推断" } }
      : p.question === "bad" ? { text: "[999]尝试", proposal: { kind: "theme", theme: "dark", text: "伪造写入" } }
      : { text: "测试回复 [1]" };
    yield { type: "text-delta", delta: p.question === "broken" ? "{broken" : JSON.stringify(answer) };
    yield { type: "finish", reason: { kind: "stop" } };
  },
};
const h = applyForTest({ llm, agentDefaultModel: { currentSelection: () => ({provider:"test", model:"one"}) } }, {
  dataDir: dir, aiWorkerEnabled: false, allowUnauthenticatedLocalOwner: false,
});
const server = createServer((req, res) => {
  const kind = req.headers["x-test-peer"];
  void h.panelHandler(req, res, kind === "absent" ? undefined : {principal: {kind}});
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const api = "http://127.0.0.1:" + server.address().port + "/superfish/api";
const call = async (path, body, status = 200, peer = "owner", signal) => {
  const res = await fetch(api + (path.startsWith("/vault/") ? "" : "/companion") + path, {
    headers: { "content-type": "application/json", "x-test-peer": peer },
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined, signal,
  });
  const json = await res.json();
  assert.equal(res.status, status, path + " " + JSON.stringify(json.error));
  assert.equal(res.headers.get("cache-control"), "no-store");
  return json.data;
};
let seq = 0;
const ask = (text, prior, extra = {}) => call("/ask", {
  requestId: "turn-" + ++seq, text, threadId: prior?.thread.id, previousId: prior?.assistant.id, ...extra,
});
const config = (modelRef, allowContext = false, quiet = false) => call("/preferences", {modelRef, allowContext, quiet});
const save = data => call("/save", data);
const last = () => prompts.at(-1);
try {
  for (const peer of ["absent", "bot"]) {
    for (const path of ["", "/export", "/records", "/threads"]) await call(path, null, 403, peer);
    await call("/ask", {text:"denied",requestId:"deny"}, 403, peer);
  }
  const initial = await call("");
  assert.equal(initial.profile.allowContext, false);
  assert.equal(initial.hasRuntime, true);
  const proposed = await ask("请记住，潮汐航标保存在东岸");
  assert.equal(proposed.assistant.proposal.kind, "memory");
  assert.equal((await call("/records")).length, 0);
  const memory = await save({...proposed.assistant.proposal, messageId:proposed.assistant.id});
  const messages = await call("/messages?thread=" + proposed.thread.id);
  assert.equal(messages.at(-1).savedRecordId, memory.id);
  // Default-private profile (allowContext=false): explicit owner lookups stay local; no model call
  // and no record/project excerpts leave the machine. Trial 1 & 2 must work before enabling lookup.
  const promptsBeforeLocalLookups = prompts.length;
  const localStatus = await ask("检查系统状态");
  assert.equal(localStatus.assistant.model, null);
  assert.ok(
    localStatus.assistant.sources.some(s => s.kind === "overview"),
    "system status must include the local overview source while allowContext is off",
  );
  const localMemory = await ask("我的共同记忆");
  assert.equal(localMemory.assistant.model, null);
  assert.ok(
    localMemory.assistant.sources.some(s => s.id === memory.id),
    "confirmed shared memory must be found locally while allowContext is off",
  );
  assert.equal(prompts.length, promptsBeforeLocalLookups, "explicit owner lookups must not call the model while allowContext is off");
  const origin = await save({kind:"origin", text:"来自前史".repeat(7000)});
  const due = await save({kind:"commitment", text:"今天回顾", dueAt:"2025-01-01T00:00:00Z"});
  assert.equal((await call("")).due[0].id, due.id);
  const intent = await ask("记下约定，明天上午九点检查进度");
  assert.equal(new Date(intent.assistant.proposal.dueAt).getHours(), 9);
  assert.equal((await ask("切到深色模式")).assistant.proposal.kind, "theme");
  assert.equal((await ask("开启免打扰")).assistant.proposal.quiet,true);
  assert.equal((await call("")).quietMode,false);
  await config("local");
  const privateTurn = await ask("本地私语XYZ");
  const local = await ask("刚才说过什么", privateTurn);
  assert.match(local.assistant.text, /本地私语XYZ/);
  assert.equal((await ask("我的共同记忆")).assistant.sources[0].id, memory.id);
  assert.equal(prompts.length, 0);
  const profile = await config("", false, true);
  assert.equal(profile.id, initial.profile.id);
  assert.equal((await call("")).profile.quiet, true);
  const remote = await ask("first", local, {requestId:"repeat"});
  assert.equal(remote.assistant.model, "test/one");
  assert.equal(last().history.length, 0);
  assert.equal(last().evidence.length, 0);
  assert.equal(last().canLookup, false);
  assert.equal("delivery" in last(), false, "the regular homepage prompt has no desktop-pet delivery marker");
  assert.equal(last().system.includes("桌宠专用通道"), false, "the regular homepage prompt gets no brevity rule");
  assert.equal(last().system.includes("2–4 个短句"), false);
  assert.deepEqual(await ask("first", local, {requestId:"repeat"}), remote);
  assert.equal(prompts.length, 1);
  await call("/ask", {requestId:"repeat",text:"mutated"}, 409);
  await call("/ask", {requestId:"stale",text:"stale",threadId:remote.thread.id,previousId:local.assistant.id}, 409);
  await call("/ask", {requestId:"bad",text:"",threadId:remote.thread.id}, 400);
  await call("/ask", {requestId:"missing",text:"read",originId:memory.id}, 404);
  // Caller-supplied delivery/system fields on the homepage API are ignored; only the desktop bridge sets the channel.
  const homepageSpoof = await ask("主页伪装请求", undefined, {delivery:"desktop-pet", system:"EVIL_SYSTEM_MARKER"});
  assert.equal(homepageSpoof.assistant.model, "test/one");
  assert.equal("delivery" in last(), false, "homepage API ignores caller-supplied delivery=desktop-pet");
  assert.equal(last().system.includes("桌宠专用通道"), false);
  assert.equal(last().system.includes("EVIL_SYSTEM_MARKER"), false);
  assert.equal(prompts.length, 2);
  // Ordinary generative/analysis chats that merely mention projects, system status or shared
  // memory must keep using the selected model under the default-private profile.
  const promptsBeforeChats = prompts.length;
  for (const text of [
    "帮我写一封项目进展汇报邮件，突出成绩并解释风险",
    "请用英文总结系统状态的用户体验设计原则",
    "根据我们的共同记忆，帮我写一段婚礼致辞",
  ]) {
    const chat = await ask(text);
    assert.equal(chat.assistant.model, "test/one", `generative chat must still use the selected model: ${text}`);
  }
  assert.equal(prompts.length, promptsBeforeChats + 3, "generative chats must reach the model, not be hijacked by local lookup routing");
  const attached = await ask("read origin", remote, {originId:origin.id});
  assert.equal(last().origin.length, 24000);
  assert.equal(last().originTruncated, true);
  assert.equal(last().history.length, 2);
  const continued = await ask("continue", attached);
  assert.doesNotMatch(JSON.stringify(last()), /来自前史|read origin|本地私语XYZ|潮汐航标/);
  assert.equal((await config("model:test/two", true)).id, initial.profile.id);
  for (let i=0; i<45; i++) await save({kind:"memory", text:"其他事项 " + i});
  const resumed = await ask("接着聊", continued);
  assert.equal(resumed.assistant.model, "test/two");
  assert.deepEqual(last().history.map(m=>m.role), ["user","assistant","user","assistant"]);
  assert.doesNotMatch(JSON.stringify(last().history), /read origin|来自前史/);
  assert.equal(last().history[1].via, "test/one");
  assert.match(last().history[1].text, /测试回复/);
  assert.doesNotMatch(JSON.stringify(last()), /本地私语XYZ/);
  await ask("接着本地内容", resumed, {includeLocalHistory:true});
  assert.match(JSON.stringify(last().history), /本地私语XYZ/);
  const across = await ask("潮汐航标");
  assert.equal(across.assistant.model, "test/two");
  assert.match(JSON.stringify(last().evidence), /东岸/);
  await call("/vault/ingest", {sourceKind:"feishu",sourceLabel:"Test revision",files:[
    {relPath:"feishu/tide.md",content:"# 潮汐校验\n\n潮汐校验 蓝色标志",aiVisible:true},
    {relPath:"feishu/secret.md",content:"# 潮汐校验\n\n潮汐校验 私有文档",aiVisible:false},
  ]}, 201);
  const scoped = h.engine.writeMemory({scopeKind:"project", scopeId:"test",kind:"fact",
    title:"潮汐校验",body:"潮汐校验 范围内资料",aiVisible:true,createdByKind:"human",createdById:"owner"});
  assert.equal(scoped.ok, true);
  const count = prompts.length;
  const scan = await ask("scan");
  assert.equal(prompts.length, count+2);
  assert.equal(last().canLookup, false);
  assert.match(JSON.stringify(last().evidence), /蓝色标志/);
  assert.doesNotMatch(JSON.stringify(last()), /私有文档|范围内资料|来自前史/);
  assert.ok(scan.assistant.sources.some(s=>s.kind==="vault_doc"));
  const citedDoc = scan.assistant.sources.find(s=>s.kind==="vault_doc");
  assert.ok(citedDoc?.signature, "vault citation must persist a content signature");
  // Change a cited record after its 520-char excerpt window; the old answer must not be
  // replayed into the next model turn even though title and excerpt are unchanged.
  const longRecord = await save({kind:"memory", text:"长记忆开头" + "甲".repeat(600) + "旧结论"});
  const citedTurn = await ask("长记忆开头");
  const citedRec = citedTurn.assistant.sources.find(s => s.id === longRecord.id);
  assert.ok(citedRec?.signature, "record citation must persist a content signature");
  const revisedLong = await save({id:longRecord.id, kind:"memory", version:longRecord.version,
    text:"长记忆开头" + "甲".repeat(600) + "新结论"});
  assert.equal(revisedLong.version, 2);
  assert.equal(revisedLong.text.slice(0, 520), longRecord.text.slice(0, 520), "test change must be beyond the excerpt window");
  await ask("记录修订后继续", citedTurn);
  assert.doesNotMatch(JSON.stringify(last().history), /测试回复/, "stale cited answer must be dropped after cited content changes beyond its excerpt");
  await call("/forget", {id: longRecord.id});
  await config("model:test/one");
  await ask("other", scan);
  assert.doesNotMatch(JSON.stringify(last()), /蓝色标志|测试回复|东岸/);
  assert.equal((await ask("建议")).assistant.proposal.kind,"reflection");
  assert.equal((await call("/records?kind=reflection")).length, 0);
  const switched = await ask("接续旧模型", across);
  assert.doesNotMatch(JSON.stringify(last()), /东岸|测试回复/);
  assert.equal(switched.assistant.model, "test/one");
  const forged = await ask("bad");
  assert.equal(forged.assistant.proposal, undefined);
  assert.doesNotMatch(forged.assistant.text, /999/);
  for (const name of ["broken","failure"]) {
    const fallback = await ask(name);
    assert.equal(fallback.assistant.model, null);
    assert.equal(fallback.assistant.localOnly, true, "local fallbacks must carry the local-only mark even while a model is selected");
    assert.doesNotMatch(JSON.stringify(fallback), /private-provider-error/);
  }
  const offline = await ask("failure");
  await config("model:test/two");
  const recovered = await ask("恢复",offline);
  assert.equal(last().history.length, 0, "a local fallback must not silently become provider history");
  await ask("带上刚才的本地回答", recovered, {includeLocalHistory:true});
  assert.match(JSON.stringify(last().history), /failure/, "the explicit per-thread opt-in still carries local-only turns");
  await config("model:missing/one");
  const before = prompts.length;
  assert.equal((await ask("检查系统状态")).assistant.model, null);
  assert.equal(prompts.length, before);
  // "Carry earlier local-only Q&A" is an explicit owner opt-in and must include sourced
  // local answers even while the general allowContext switch is off.
  await config("local");
  const localOptStart = await ask("本地勾选起点");
  const localOptAnswer = await ask("我的共同记忆", localOptStart);
  assert.equal(localOptAnswer.assistant.model, null);
  assert.ok(localOptAnswer.assistant.sources.length > 0);
  assert.equal(localOptAnswer.assistant.sources[0].kind, "record");
  await config("model:test/one", false);
  const optedIn = await ask("带上之前的本地问答", localOptAnswer, {includeLocalHistory:true});
  assert.equal(optedIn.assistant.model, "test/one");
  assert.ok(last().history.some(m => m.role === "user" && m.text === "本地勾选起点"));
  // The local lookup returns the most recent cited records (not a fixed fixture record); compare
  // against the actual local answer this run produced instead of a brittle record-title literal.
  const localOptText = String(localOptAnswer.assistant.text ?? "");
  const localOptExcerpt = String(localOptAnswer.assistant.sources[0]?.excerpt ?? "");
  assert.ok(localOptExcerpt.length > 0 && localOptText.includes(localOptExcerpt),
    "local lookup answer carries its cited record excerpt");
  assert.match(localOptText, /长期记忆/, "local lookup answer labels the record with the canonical 长期记忆");
  assert.ok(
    last().history.some(m => m.role === "assistant" && m.text === localOptText),
    "explicitly opted-in local answers must be included even when allowContext=false",
  );
  // Default continuation window = exactly the latest seven usable Q&A rounds, not seven
  // raw rounds sliced before filtering.
  await config("model:test/one", false);
  let windowTurn = await ask("窗口轮次0");
  for (let i = 1; i <= 9; i += 1) windowTurn = await ask("窗口轮次" + i, windowTurn);
  await ask("窗口检查", windowTurn);
  assert.equal(last().history.length, 14, "default continuation window is the latest seven usable rounds (14 messages)");
  assert.match(JSON.stringify(last().history), /窗口轮次3/);
  assert.doesNotMatch(JSON.stringify(last().history), /窗口轮次2/);
  // Stored time validation rejects hour/minute/second rollover, not just date rollover.
  await call("/save", {kind:"commitment", text:"非法时间", dueAt:"2026-03-01T24:00:00Z"}, 400);
  // A 32,000-unit origin made of JSON-escaped control characters must fit the companion body limit.
  const denseOrigin = await save({kind:"origin", text:"\u0001".repeat(32000)});
  assert.equal((await call("/history?id=" + denseOrigin.id))[0].text.length, 32000);
  await call("/forget", {id:denseOrigin.id});
  await call("/save", {kind:"origin", text:"\u0001".repeat(50000)}, 413);
  // Truncating a search query at 160 UTF-16 units must not leave an unpaired surrogate -> 400.
  const slicedQuery = await call("/records?q=" + encodeURIComponent("a".repeat(159) + "😀"));
  assert.ok(Array.isArray(slicedQuery), "truncated surrogate query must be sanitized, not rejected");
  // ── R-10: localAnswer quotes owner-private records → it must be localOnly, and every
  // cited source must survive revalidation before history can reach a provider prompt. ──
  const privateRecord = await save({kind:"memory", text:"私密暗语AZURE7 只留本机"});
  await config("model:test/one", false);
  const privateLookup = await ask("我的共同记忆");
  assert.equal(privateLookup.assistant.model, null);
  assert.equal(privateLookup.assistant.localOnly, true, "local lookups must be marked localOnly even while a model is selected");
  assert.ok(privateLookup.assistant.sources.some(s => s.id === privateRecord.id), "local lookup quotes the private companion record");
  const promptsBeforePrivate = prompts.length;
  await config("model:test/one", true);
  const afterPrivate = await ask("continue please", privateLookup);
  assert.equal(afterPrivate.assistant.model, "test/one");
  assert.equal(prompts.length, promptsBeforePrivate + 1);
  assert.equal(last().history.length, 0, "a localOnly lookup must not silently become provider history");
  assert.doesNotMatch(JSON.stringify(last()), /私密暗语AZURE7/, "localOnly record excerpts must not enter an external LLM prompt");
  await ask("continue with history", afterPrivate, {includeLocalHistory:true});
  assert.match(JSON.stringify(last().history), /私密暗语AZURE7/, "explicit per-thread opt-in still carries a still-visible local answer");

  // An edited (replaced version) record invalidates the old local citation even with the opt-in.
  await config("model:test/one", false);
  const revB = await save({kind:"memory", text:"撤回暗语BRAVO9 原稿绝密"});
  const localB = await ask("我的共同记忆");
  assert.ok(localB.assistant.sources.some(s => s.id === revB.id && s.excerpt.includes("原稿绝密")));
  const optB = await ask("carry bravo history", localB, {includeLocalHistory:true});
  assert.match(JSON.stringify(last().history), /原稿绝密/, "still-valid cited local answer is carried by explicit opt-in");
  const revB2 = await save({id:revB.id, kind:"memory", version:revB.version, text:"改写后公开说明BRAVO9"});
  assert.equal(revB2.version, 2);
  await ask("carry bravo history again", optB, {includeLocalHistory:true});
  assert.doesNotMatch(JSON.stringify(last().history), /原稿绝密|撤回暗语BRAVO9/, "edited record invalidates the old local citation even with includeLocalHistory");

  // A deleted record likewise cannot be revived through includeLocalHistory.
  const revC = await save({kind:"memory", text:"删除暗语CHARLIE4 只此一份"});
  const localC = await ask("我的共同记忆");
  assert.ok(localC.assistant.sources.some(s => s.id === revC.id));
  await call("/forget", {id:revC.id});
  await ask("carry charlie history", localC, {includeLocalHistory:true});
  assert.doesNotMatch(JSON.stringify(last().history), /删除暗语CHARLIE4|只此一份/, "deleted record invalidates the old local citation even with includeLocalHistory");

  // Completed commitments are local-only: never model evidence (FTS done filter) and never history.
  const openD = await save({kind:"commitment", text:"完成边界DELTA3 待办内容"});
  const localD = await ask("查看我的待办");
  assert.equal(localD.assistant.localOnly, true);
  assert.ok(localD.assistant.sources.some(s => s.id === openD.id), "open commitment is quoted by the local lookup");
  await config("model:test/one", true);
  const openProbe = await ask("完成边界DELTA3");
  assert.match(JSON.stringify(last().evidence), /完成边界DELTA3/, "open commitment is legitimate context while allowContext is on");
  assert.ok(openProbe.assistant.sources.some(s => s.kind === "record" && s.id === openD.id));
  await save({id:openD.id, kind:"commitment", version:openD.version, text:openD.text, done:true});
  const doneProbe = await ask("完成边界DELTA3");
  assert.doesNotMatch(JSON.stringify(last().evidence), /完成边界DELTA3/, "completed commitment must not be recalled into external evidence (FTS done filter)");
  assert.ok(!doneProbe.assistant.sources.some(s => s.id === openD.id));
  await config("model:test/one", false);
  await ask("carry delta history", localD, {includeLocalHistory:true});
  assert.doesNotMatch(JSON.stringify(last().history), /完成边界DELTA3/, "completing a cited commitment invalidates the old local answer in history");

  // An ai-visible vault document is a legal public memory, until it is hidden or trashed.
  const foxIngest = await call("/vault/ingest", {sourceKind:"feishu", sourceLabel:"R10 fox", files:[
    {relPath:"feishu/fox-echo5.md", content:"# 狐狸档案ECHO5\n\n狐狸档案ECHO5 私密可见原文", aiVisible:true},
  ]}, 201);
  const foxDocId = foxIngest.docIds[0];
  assert.ok(foxDocId);
  await config("local");
  const localFox = await ask("查一下 狐狸档案ECHO5");
  assert.equal(localFox.assistant.model, null);
  assert.equal(localFox.assistant.localOnly, true);
  assert.ok(localFox.assistant.sources.some(s => s.kind === "vault_doc" && s.id === foxDocId), "ai-visible vault doc is quoted by the local answer");
  await config("model:test/one", false);
  const foxOpt = await ask("carry fox history", localFox, {includeLocalHistory:true});
  assert.match(JSON.stringify(last().history), /私密可见原文/, "still-visible vault citation is carried by explicit opt-in");
  await config("model:test/one", true);
  await ask("查一下 狐狸档案ECHO5");
  assert.match(JSON.stringify(last().evidence), /私密可见原文/, "ai-visible vault doc remains legitimate evidence for a model turn");
  assert.equal(h.engine.setVaultDocAiVisible(foxDocId, false, "owner", {actorKind:"human"}).ok, true);
  await config("model:test/one", false);
  const afterFoxAi = await ask("carry fox history again", foxOpt, {includeLocalHistory:true});
  assert.doesNotMatch(JSON.stringify(last().history), /私密可见原文|狐狸档案ECHO5/, "hiding an ai-visible vault doc invalidates its old citation even with includeLocalHistory");
  assert.equal(h.engine.setVaultDocAiVisible(foxDocId, true, "owner", {actorKind:"human"}).ok, true);
  const foxRestored = await ask("carry fox history restored", afterFoxAi, {includeLocalHistory:true});
  assert.match(JSON.stringify(last().history), /私密可见原文/, "restoring ai-visible makes the still-matching citation valid again");
  const foxTrash = h.engine.trashVaultDoc(foxDocId, {reason:"r10-test"}, "owner", {actorKind:"human"});
  assert.equal(foxTrash.ok, true);
  await ask("carry fox history trashed", foxRestored, {includeLocalHistory:true});
  assert.doesNotMatch(JSON.stringify(last().history), /私密可见原文|狐狸档案ECHO5/, "trashing a vault doc invalidates its old citation even with includeLocalHistory");

  // Project/session-scoped memories are not companion-visible evidence; only an explicitly
  // shared, active, ai-visible memory may be cited, and dropping back to scope revokes it.
  const projMem = h.engine.writeMemory({scopeKind:"project", scopeId:"r10-project-boundary", kind:"fact",
    title:"边界存证GOLF6", body:"边界存证GOLF6 项目范围记忆", aiVisible:true, createdByKind:"human", createdById:"owner"});
  assert.equal(projMem.ok, true);
  const projMemId = projMem.data.entry.entryId;
  const sessMem = h.engine.writeMemory({scopeKind:"session", scopeId:"sess_r10_boundary", kind:"fact",
    title:"会话存证HOTEL8", body:"会话存证HOTEL8 会话范围记忆", aiVisible:true, createdByKind:"human", createdById:"owner"});
  assert.equal(sessMem.ok, true);
  await config("model:test/one", true);
  await ask("查一下 边界存证GOLF6 会话存证HOTEL8");
  assert.doesNotMatch(JSON.stringify(last().evidence), /GOLF6|HOTEL8/, "project/session scope memories stay outside the companion's model context");
  const memDb = h.engine.storage.memoryDb;
  assert.equal(memDb.prepare("UPDATE mem_entries SET visibility='shared' WHERE entry_id=?").run(projMemId).changes, 1);
  const sharedProbe = await ask("查一下 边界存证GOLF6");
  assert.match(JSON.stringify(last().evidence), /边界存证GOLF6/, "explicitly shared, ai-visible project memory is legitimate context");
  assert.ok(sharedProbe.assistant.sources.some(s => s.kind === "memory" && s.id === projMemId));
  const sharedNext = await ask("next while shared", sharedProbe);
  assert.equal(last().history.length, 2, "still-shared memory citation replays into history");
  assert.match(JSON.stringify(last().history), /测试回复 \[1\]/);
  assert.equal(memDb.prepare("UPDATE mem_entries SET visibility='scope' WHERE entry_id=?").run(projMemId).changes, 1);
  const afterScope = await ask("next after scope", sharedNext);
  assert.equal(last().history.length, 2, "only the newer unsourced turn remains after the cited memory leaves shared scope");
  assert.doesNotMatch(JSON.stringify(last().history), /测试回复 \[1\]/, "project-scoped memory citation must not be replayed");
  assert.doesNotMatch(JSON.stringify(last().evidence), /GOLF6/);
  assert.equal(afterScope.assistant.model, "test/one");
  await config("");
  const ctrl = new AbortController();
  const hanging = call("/ask", {requestId:"wait",text:"wait"}, 200, "owner", ctrl.signal);
  const timeout = AbortSignal.timeout(8000);
  const within = promise => Promise.race([promise, once(timeout, "abort").then(()=>{throw Error("timed out");})]);
  await within(started.promise);
  await call("/preferences", {modelRef:"",allowContext:false,quiet:true}, 409);
  ctrl.abort();
  await assert.rejects(hanging, {name:"AbortError"});
  await within(cancelled.promise);
  assert.equal((await call("/threads?q=wait")).length, 0);
  await call("/forget", {id:memory.id});
  assert.equal((await call("/message?id="+proposed.assistant.id)).savedRecordId, undefined);
  assert.equal((await call("/export")).profile.id, initial.profile.id);
  console.log("PASS companion owner / consent / evidence / switching / attachment / stale writes / cancel",process.version);
} finally {
  server.closeAllConnections();
  server.close();
  await h.disposeAsync();
  rmSync(dir,{recursive:true,force:true,maxRetries:6,retryDelay:80});
}
