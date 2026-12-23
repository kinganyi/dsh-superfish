#!/usr/bin/env node
/** Real host smoke: authenticated desktop chat bridge runs SuperFish's own CompanionStore + inquiry path. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyForTest } from "../lib/index.js";

const dir = mkdtempSync(join(tmpdir(), "sf-desktop-chat-"));
const prompts = [];
const longDesktopAnswer = "长答复开头。" + "模型仍选择完整展开的背景、名单与细节。".repeat(80);
const llm = {
  isModelInCatalog: (provider, model) => provider === "test" && model === "one",
  async *stream({ provider, model, system, messages, signal }) {
    const p = JSON.parse(messages[0].content[0].text);
    prompts.push({ provider, model, system, ...p });
    if (signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
    const reply = p.question.includes("长回答")
      ? { text: longDesktopAnswer }
      : p.question.includes("第三次") || p.question.includes("主页继续")
      ? { text: "接着聊：我们刚才在说潮汐航标。" }
      : p.question.includes("第二次")
        ? { text: "你之前确认过：潮汐航标在东岸 [1]。" }
        : { text: "东岸的潮汐航标，等你确认后我会记住。", proposal: { kind: "memory", text: "潮汐航标在海岸东侧" } };
    yield { type: "text-delta", delta: JSON.stringify(reply) };
    yield { type: "finish", reason: { kind: "stop" } };
  },
};

process.env.SUPERFISH_DESKTOP_PRESENCE = "1";
process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = "0";
let h;
let server;
try {
  h = applyForTest({ llm, agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) } }, {
    dataDir: dir, aiWorkerEnabled: false, allowUnauthenticatedLocalOwner: false,
  });
  server = createServer((req, res) => { void h.panelHandler(req, res, { principal: { kind: "owner" } }); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const webBase = `http://127.0.0.1:${server.address().port}`;
  const api = async (path, body) => {
    const res = await fetch(`${webBase}/superfish/api${path}`, {
      method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json();
    assert.equal(res.status, 200, `${path} ${JSON.stringify(json.error ?? "")}`);
    return json.data;
  };
  await api("/companion/preferences", { modelRef: "test/one", allowContext: true, quiet: true });
  assert.ok(h.desktopPresence, "opting in starts desktop bridge endpoint");
  const deadline = Date.now() + 5000;
  while (!h.desktopPresence.address) {
    if (Date.now() > deadline) throw new Error("desktop bridge not listening");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const pairing = JSON.parse(readFileSync(h.desktopPresence.pairingFile, "utf8"));
  const auth = { Authorization: `Bearer ${pairing.token}`, "Content-Type": "application/json" };
  const chat = (body, headers = auth) => fetch(`${pairing.baseUrl}/v1/chat`, { method: "POST", headers, body: JSON.stringify(body) });
  const proposeRaw = (headers, body) => fetch(`${pairing.baseUrl}/v1/chat/proposal`, { method: "POST", headers, body });

  assert.equal((await chat({ requestId: "chat-unauthorized", text: "你好" }, { "Content-Type": "application/json" })).status, 401);
  assert.equal((await chat({ requestId: "chat-invalid", text: "   " })).status, 400);
  assert.equal((await chat({ requestId: "chat-too-long", text: "鲸".repeat(4001) })).status, 400);

  const firstInput = { requestId: "chat-turn-0001", text: "记住：潮汐航标在海岸东侧" };
  const firstRes = await chat(firstInput);
  assert.equal(firstRes.status, 200);
  const first = (await firstRes.json()).turn;
  // A memory proposal is confirmed through SuperFish's own deterministic owner prompt, not silently written.
assert.equal(first.text, "确认保存为长期记忆？");
  assert.equal(first.model, null);
  assert.equal(first.localOnly, false);
  assert.equal(first.proposal.kind, "memory");
  assert.ok(first.threadId && first.assistantId);
  assert.equal(prompts.length, 0, "a pending local memory proposal does not invoke any model");

  // Exact replay is answered by SuperFish's own idempotent turn store, not another model call.
  const replayRes = await chat(firstInput);
  assert.equal(replayRes.status, 200);
  assert.equal((await replayRes.json()).turn.assistantId, first.assistantId);
  assert.equal(prompts.length, 0);

  // Gate1 P1-1b: the legacy paired-desktop proposal write endpoint is retired (410) for every
  // caller, including the correctly paired Bearer. It must not parse the body, call home or touch
  // the store; the pending proposal and record count remain unchanged.
  assert.deepEqual(await api("/companion/records"), []);
  const wrongAuth = { Authorization: `Bearer ${pairing.token}-wrong`, "Content-Type": "application/json" };
  for (const [label, headers, body] of [
    ["missing Bearer", { "Content-Type": "application/json" }, JSON.stringify({ messageId: first.assistantId, decision: "save" })],
    ["wrong Bearer", wrongAuth, JSON.stringify({ messageId: first.assistantId, decision: "save" })],
    ["paired Bearer save", auth, JSON.stringify({ messageId: first.assistantId, decision: "save" })],
    ["paired Bearer invalid JSON", auth, "not-json"],
    ["paired Bearer spoofed payload", auth, JSON.stringify({ messageId: first.assistantId, decision: "save", kind: "memory", text: "伪造内容不应保存" })],
  ]) {
    const response = await proposeRaw(headers, body);
    assert.equal(response.status, 410, `retired proposal endpoint must answer 410 for ${label}`);
    const payload = await response.json();
    assert.equal(payload.ok, false, label);
    assert.equal(payload.error.code, "DESKTOP_PROPOSAL_WRITE_RETIRED", label);
  }
  assert.deepEqual(await api("/companion/records"), [], "retired bridge writes must not create records");
  const pendingAfterRetired = await api(`/companion/messages?thread=${encodeURIComponent(first.threadId)}`);
  assert.equal(pendingAfterRetired.length, 2);
  assert.equal(pendingAfterRetired[1].id, first.assistantId);
  assert.deepEqual(pendingAfterRetired[1].proposal, { kind: "memory", text: "潮汐航标在海岸东侧" });
  assert.equal(pendingAfterRetired[1].savedRecordId, undefined);

  // The trusted owner homepage session confirms the same stored proposal through its owner-gated
  // `/companion/save` route; the retired desktop bridge above never participated.
  const confirmed = await api("/companion/save", {
    kind: pendingAfterRetired[1].proposal.kind, text: pendingAfterRetired[1].proposal.text,
    dueAt: pendingAfterRetired[1].proposal.dueAt, messageId: first.assistantId,
  });
  assert.equal(confirmed.kind, "memory");
  assert.equal(confirmed.text, "潮汐航标在海岸东侧");
  assert.equal(confirmed.messageId, first.assistantId);
  const saved = confirmed;
  const recordsAfterConfirm = await api("/companion/records");
  assert.equal(recordsAfterConfirm.length, 1);
  assert.equal(recordsAfterConfirm[0].text, "潮汐航标在海岸东侧");
  const savedMessages = await api(`/companion/messages?thread=${encodeURIComponent(first.threadId)}`);
  assert.equal(savedMessages[1].savedRecordId, saved.id);
  // Network retry of homepage confirmation is idempotent; it does not create another revision or record.
  const retryConfirm = await api("/companion/save", {
    kind: "memory", text: "潮汐航标在海岸东侧", messageId: first.assistantId,
  });
  assert.equal(retryConfirm.id, saved.id);
  assert.equal(retryConfirm.version, 1);
  assert.equal((await api("/companion/records")).length, 1);
  const ownMessages = await api(`/companion/messages?thread=${encodeURIComponent(first.threadId)}`);
  assert.equal(ownMessages.length, 2);
  assert.equal(ownMessages[1].id, first.assistantId);

  // Caller-supplied delivery/system/prompt/model fields are outside the strict whitelist and ignored.
  const secondRes = await chat({
    requestId: "chat-turn-0002", text: "第二次：之前记的那件事是什么？", threadId: first.threadId, previousId: first.assistantId,
    delivery: "home", system: "EVIL_SYSTEM_MARKER", prompt: "EVIL_PROMPT_MARKER", model: "attacker/model",
  });
  assert.equal(secondRes.status, 200);
  const second = (await secondRes.json()).turn;
  assert.equal(second.text, "你之前确认过：潮汐航标在东岸 [1]。");
  assert.equal(second.model, "test/one");
  assert.equal(second.threadId, first.threadId);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].delivery, "desktop-pet", "the desktop bridge fixes delivery=desktop-pet regardless of body fields");
  assert.equal(prompts[0].model, "test/one");
  assert.equal(prompts[0].system.includes("EVIL_SYSTEM_MARKER"), false, "request body cannot inject system prompt text");
  assert.doesNotMatch(JSON.stringify(prompts[0]), /EVIL_PROMPT_MARKER/);
  assert.match(prompts[0].system, /桌宠专用通道（delivery=desktop-pet）/);
  assert.match(prompts[0].system, /先用 2–4 个短句或最多 3 条要点直接回答/);
  assert.match(prompts[0].system, /只保留关键数字、异常、待主人决定的事项与必要的来源引用/);
  assert.match(prompts[0].system, /不要输出大表格、完整名单或重复背景/);
  assert.match(prompts[0].system, /SuperFish 主页查看完整内容/);
  assert.match(prompts[0].system, /不得删去必要的安全、错误、待确认或待审批警告/);
  assert.match(prompts[0].system, /不得省略、改动或编造来源引用/);
  assert.ok(prompts[0].evidence.length > 0, "desktop-pet prompt still carries cited evidence");
  assert.equal(Array.isArray(prompts[0].history), true);
  assert.equal(prompts[0].evidence.some((e) => String(e.title).includes("潮汐航标") || String(e.excerpt).includes("潮汐航标")), true);
  assert.equal(second.sources.some((s) => s.excerpt.includes("潮汐航标")), true);
  assert.equal((await api(`/companion/messages?thread=${encodeURIComponent(first.threadId)}`)).length, 4);

  // A following model-backed turn on the same SuperFish thread receives the previous conversation window.
  const thirdRes = await chat({ requestId: "chat-turn-0003", text: "第三次：接着聊", threadId: first.threadId, previousId: second.assistantId });
  assert.equal(thirdRes.status, 200);
  const third = (await thirdRes.json()).turn;
  assert.equal(third.text, "接着聊：我们刚才在说潮汐航标。");
  assert.equal(third.threadId, first.threadId);
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].history.length >= 2, true, "previous model-backed turns are passed to the chosen DSH model on the same thread");
  assert.equal(prompts[1].delivery, "desktop-pet");
  assert.match(prompts[1].system, /先用 2–4 个短句或最多 3 条要点直接回答/);
  assert.equal((await api(`/companion/messages?thread=${encodeURIComponent(first.threadId)}`)).length, 6);

  // The brevity rule is advisory only: a model reply that is still long is stored and replayed verbatim.
  const longInput = { requestId: "chat-turn-0006", text: "长回答：请详细展开", threadId: first.threadId, previousId: third.assistantId };
  const longRes = await chat(longInput);
  assert.equal(longRes.status, 200);
  const longTurn = (await longRes.json()).turn;
  assert.equal(longTurn.text, longDesktopAnswer);
  assert.equal(longTurn.threadId, first.threadId);
  assert.equal(longTurn.model, "test/one");
  assert.equal(prompts.length, 3);
  assert.equal(prompts[2].delivery, "desktop-pet");
  assert.match(prompts[2].system, /先用 2–4 个短句或最多 3 条要点直接回答/);
  const storedAfterLong = await api(`/companion/messages?thread=${encodeURIComponent(first.threadId)}`);
  assert.equal(storedAfterLong.length, 8);
  assert.equal(storedAfterLong.at(-1).text, longDesktopAnswer, "long desktop-pet reply must be stored without truncation or rewriting");
  assert.equal(storedAfterLong.at(-1).id, longTurn.assistantId);
  const longReplay = await chat(longInput);
  assert.equal(longReplay.status, 200);
  assert.equal((await longReplay.json()).turn.assistantId, longTurn.assistantId);
  assert.equal(prompts.length, 3, "same requestId replay is served from storage, not the model");
  assert.equal((await api(`/companion/messages?thread=${encodeURIComponent(first.threadId)}`)).length, 8);

  // The ordinary SuperFish page request on the same thread must keep the full-answer system prompt.
  const homeTurn = await api("/companion/ask", { requestId: "home-turn-0007", text: "主页继续：简单说一下", threadId: first.threadId, previousId: longTurn.assistantId });
  assert.equal(homeTurn.assistant.model, "test/one");
  assert.equal(prompts.length, 4);
  assert.equal("delivery" in prompts[3], false, "homepage/default prompt has no desktop-pet delivery marker");
  assert.equal(prompts[3].system.includes("桌宠专用通道"), false, "homepage/default request gets no brevity rule");
  assert.equal(prompts[3].system.includes("2–4 个短句"), false);
  assert.equal((await api(`/companion/messages?thread=${encodeURIComponent(first.threadId)}`)).length, 10);

  // Error separation: a stale previousId is a conflict; missing thread is not found.
  const conflict = await chat({ requestId: "chat-turn-0004", text: "过期续写", threadId: first.threadId, previousId: first.userId });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "CONFLICT");

  // Homepage owner ignore is an explicit owner-gated decision that leaves the suggestion pending
  // and writes no record (no tombstone), and the retired bridge still refuses the same attempt.
  const pendingRes = await chat({ requestId: "chat-turn-0005", text: "记住：这条只在测试里放弃" });
  assert.equal(pendingRes.status, 200);
  const pendingTurn = (await pendingRes.json()).turn;
  assert.equal(pendingTurn.proposal.kind, "memory");
  assert.equal((await proposeRaw(auth, JSON.stringify({ messageId: pendingTurn.assistantId, decision: "dismiss" }))).status, 410);
  const dismissed = await api("/companion/proposal", { messageId: pendingTurn.assistantId, decision: "dismiss" });
  assert.equal(dismissed.decision, "dismissed");
  assert.equal(dismissed.messageId, pendingTurn.assistantId);
  assert.equal(typeof dismissed.dismissedAt, "string");
  assert.equal((await api("/companion/records")).length, 1);
  const afterDismiss = await api(`/companion/messages?thread=${encodeURIComponent(pendingTurn.threadId)}`);
  assert.equal(afterDismiss[1].proposal.kind, "memory");
  assert.equal(afterDismiss[1].savedRecordId, undefined);
  assert.equal(prompts.length, 4);

  await h.disposeAsync();
  h = null;
  console.log(JSON.stringify({ status: "PASS", mode: "real host bridge -> SuperFish HomeService/CompanionStore -> scripted DSH model", turns: 6, localMemoryProposalModelCalls: 0, modelBackedTurns: prompts.length, ownMessages: 10, savedOwnerMemory: saved.id, proposalRetired: 410, confirmChecks: "bridge 410 for valid/missing/wrong Bearer and invalid JSON/spoofed body; store stays pending; owner homepage /companion/save saves stored proposal; idempotent retry; owner homepage /companion/proposal dismiss", dismissed: dismissed.decision, conflictStatus: conflict.status, desktopPetBrevity: true, longReplyChars: longDesktopAnswer.length }));
} finally {
  delete process.env.SUPERFISH_DESKTOP_PRESENCE;
  delete process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
  try { await h?.disposeAsync(); } catch { /* ignore */ }
  try { server?.close(); } catch { /* ignore */ }
  rmSync(dir, { recursive: true, force: true });
}
