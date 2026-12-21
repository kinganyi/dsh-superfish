#!/usr/bin/env node
/** MIT desktop-presence exporter invariants on a disposable directory and real loopback HTTP. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const NOW = Date.parse("2026-12-19T04:00:00.000Z");
const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString();
const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const {
  DesktopChatError, DesktopPresenceExporter, projectPresenceFeed, DshSessionAlerts,
  isStaleAdmissionAttention, filterStaleAdmissionAttention, admissionStateLookupFromEngine,
} = await import(
  pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href
);
const SYNTHETIC_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzeW50aGV0aWMifQ.c3ludGhldGljLXNpZ25hdHVyZQ";
const O06_LEAKS = ["json-token-42", "url-password-7", "abc123", "mut-secret-123", "eyJhbGci", "alice", "/home/", "/var/lib", "/etc/", "C:/Users", "private.json", "secret.txt", "secret.conf", "chat-secret"];

function attention(id, overrides = {}) {
  return {
    attentionId: id, kind: "review", targetKind: "human", targetId: "owner", sourceKind: "key_result", sourceId: "kr_1",
    projectId: "proj_1", priority: 90, status: "open", deliveryMode: "immediate",
    reason: "关键成果「桌宠接入」交付待 Owner 验收", dedupKey: `kr:${id}`, dedupCount: 1, topicKey: `kr:${id}`,
    createdAt: iso(-60_000), dueAt: null, deliveredAt: null, ackedAt: null, expiresAt: null, digestId: null, ...overrides,
  };
}

function commitment(id, overrides = {}) {
  return {
    id, kind: "commitment", text: "晚上一起检查桌宠提醒", dueAt: iso(-1000), done: false,
    createdAt: iso(-86_400_000), updatedAt: iso(-60_000), version: 1, messageId: null, ...overrides,
  };
}

// Pure projection: only human-owner immediate pending attention and due unfinished commitments survive.
{
  const feed = {
    attention: [
      attention("att_review"),
      attention("att_approval", { kind: "approval", reason: "  请确认\n是否发布内部预览版  ", priority: 140 }),
      attention("att_acked", { status: "acked" }),
      attention("att_bot", { targetKind: "bot", targetId: "bot_1" }),
      attention("att_silent", { deliveryMode: "silent" }),
      attention("att_digest", { kind: "digest" }),
      attention("att_done", { kind: "done" }),
      attention("att_expired", { expiresAt: iso(-1) }),
      attention("att_channel", { targetId: "channel:feishu", deliveryMode: "digest" }),
      attention("att_long", { reason: "鲸".repeat(300) }),
      attention("bad id with spaces"),
    ],
    commitments: [
      commitment("com_due"),
      commitment("com_future", { dueAt: iso(86_400_000) }),
      commitment("com_done", { done: true }),
      commitment("com_memory", { kind: "memory", dueAt: null }),
      commitment("com_long", { text: "鲸".repeat(300) }),
    ],
  };
  const projected = projectPresenceFeed(feed, NOW);
  const byId = new Map(projected.map((item) => [item.id, item]));
  assert.deepEqual([...byId.keys()].sort(), ["attention:att_approval", "attention:att_long", "attention:att_review", "commitment:com_due", "commitment:com_long"]);
  assert.equal(byId.get("attention:att_review").kind, "approval");
  assert.equal(byId.get("attention:att_review").summary, "关键成果「桌宠接入」交付待 Owner 验收");
  assert.equal(byId.get("attention:att_approval").summary, "请确认 是否发布内部预览版");
  assert.equal(byId.get("attention:att_approval").priority, 100);
  assert.equal(byId.get("attention:att_long").summary.length, 240);
  assert.equal(Array.from(byId.get("attention:att_long").summary).length, 240);
  assert.equal(byId.get("commitment:com_due").kind, "commitment");
  assert.equal(byId.get("commitment:com_due").title, "有一个约定到时间了");
  assert.equal(byId.get("commitment:com_long").summary.length, 240);
  assert.ok(projected.every((item) => item.openTarget === null));
  assert.ok(projected.every((item) => /^[A-Za-z0-9._:-]+$/.test(item.sourceRevision)));
  // A changed displayed reason produces a new revision; an unrelated source field does not.
  const original = projectPresenceFeed({ attention: [attention("att_review")] }, NOW)[0];
  const changed = projectPresenceFeed({ attention: [attention("att_review", { reason: "关键成果「桌宠接入」待你验收" })] }, NOW)[0];
  const irrelevant = projectPresenceFeed({ attention: [attention("att_review", { status: "delivered", deliveredAt: iso(1), dedupCount: 4 })] }, NOW)[0];
  assert.notEqual(changed.sourceRevision, original.sourceRevision);
  assert.equal(irrelevant.sourceRevision, original.sourceRevision);
}

// Stale admission reminders: only a readable terminal admission is dropped; pending, missing,
// unknown, throwing, or error-result lookups keep the reminder. Non-admission sources are untouched.
{
  const states = new Map([
    ["adm_rejected", { status: "rejected", readyState: "decided" }],
    ["adm_published", { status: "published", readyState: "decided" }],
    ["adm_admitted", { status: "admitted", readyState: "decided" }],
    ["adm_withdrawn", { status: "withdrawn", readyState: "archived" }],
    ["adm_archived", { status: "proposed", readyState: "archived" }],
    ["adm_ready", { status: "proposed", readyState: "ready" }],
    ["adm_brewing", { status: "proposed", readyState: "brewing" }],
    ["adm_unknown", { status: "future", readyState: "future" }],
  ]);
  const lookup = (id) => states.get(id);
  const admission = (id, sourceId, extra = {}) => attention(id, { sourceKind: "admission", sourceId, ...extra });
  for (const id of ["adm_rejected", "adm_published", "adm_admitted", "adm_withdrawn", "adm_archived"]) {
    assert.equal(isStaleAdmissionAttention(admission(`att_${id}`, id), lookup), true, `${id} must be stale`);
  }
  for (const id of ["adm_ready", "adm_brewing", "adm_unknown", "adm_missing"]) {
    assert.equal(isStaleAdmissionAttention(admission(`att_${id}`, id), lookup), false, `${id} must be kept`);
  }
  let nonAdmissionLookups = 0;
  const krRow = attention("att_kr", { sourceKind: "key_result", sourceId: "adm_rejected" });
  assert.equal(isStaleAdmissionAttention(krRow, (id) => {
    nonAdmissionLookups += 1;
    return lookup(id);
  }), false);
  assert.equal(nonAdmissionLookups, 0, "non-admission sources must not query admissions");
  assert.equal(isStaleAdmissionAttention(admission("att_throw", "adm_rejected"), () => { throw new Error("boom"); }), false);
  const errorLookup = admissionStateLookupFromEngine({ getAdmissionDecisionState: () => ({ ok: false }) });
  const throwingLookup = admissionStateLookupFromEngine({ getAdmissionDecisionState: () => { throw new Error("boom"); } });
  assert.equal(isStaleAdmissionAttention(admission("att_err", "adm_rejected"), errorLookup), false);
  assert.equal(isStaleAdmissionAttention(admission("att_err2", "adm_rejected"), throwingLookup), false);
  const okLookup = admissionStateLookupFromEngine({ getAdmissionDecisionState: (id) => ({ ok: true, data: states.get(id) ?? null }) });
  assert.equal(isStaleAdmissionAttention(admission("att_ok", "adm_rejected"), okLookup), true);
  assert.equal(isStaleAdmissionAttention(admission("att_missing", "adm_missing"), okLookup), false);

  const mixed = Object.freeze([
    admission("att_r", "adm_rejected"), admission("att_p", "adm_published"), admission("att_a", "adm_admitted"),
    admission("att_w", "adm_withdrawn"), admission("att_ar", "adm_archived"), admission("att_ready", "adm_ready"),
    admission("att_brewing", "adm_brewing"), admission("att_unknown", "adm_unknown"), admission("att_missing", "adm_missing"),
    attention("att_kr"),
  ]);
  const kept = filterStaleAdmissionAttention(mixed, lookup);
  assert.deepEqual(kept.map((row) => row.attentionId), ["att_ready", "att_brewing", "att_unknown", "att_missing", "att_kr"]);
  assert.equal(mixed.length, 10, "filter must not mutate its input");
  assert.notEqual(kept, mixed);
  // 64 decided admission rows (33 rejected + 31 published) project to zero; pending stay visible.
  const cohort = Array.from({ length: 64 }, (_, i) => admission(`att_cohort_${i}`, i < 33 ? "adm_rejected" : "adm_published"));
  assert.equal(projectPresenceFeed({ attention: cohort }, NOW).length, 64);
  assert.equal(projectPresenceFeed({ attention: filterStaleAdmissionAttention(cohort, lookup) }, NOW).length, 0);
  const surviving = projectPresenceFeed({
    attention: filterStaleAdmissionAttention([...cohort, admission("att_survivor", "adm_ready")], lookup),
  }, NOW);
  assert.deepEqual(surviving.map((item) => item.id), ["attention:att_survivor"]);
}

// O-06: attention / commitments / session alerts all use the shared structured redaction.
// Normal prose survives; JSON quoted keys, JWTs, URL passwords and forward-slash paths do not.
{
  const projected = projectPresenceFeed({
    attention: [attention("att_o06", { reason: `请确认 {"token": "json-token-42"} 与 JWT ${SYNTHETIC_JWT}，读取 /var/lib/sf/private.json 后继续` })],
    commitments: [commitment("com_o06", { text: "旧约定 password=abc123，请检查 C:/Users/alice/project/secret.txt 与 /home/alice/private/plan.md" })],
  }, NOW);
  const serialized = JSON.stringify(projected);
  for (const leak of O06_LEAKS) assert.ok(!serialized.includes(leak), `O-06 leak survived projection: ${leak}`);
  const att = projected.find((item) => item.id === "attention:att_o06");
  const com = projected.find((item) => item.id === "commitment:com_o06");
  assert.ok(att.summary.includes("请确认"), "attention normal prose must survive redaction");
  assert.ok(att.summary.includes("后继续"), "attention trailing prose must survive redaction");
  assert.ok(att.summary.includes("[已隐藏]") && att.summary.includes("[路径已隐藏]"), "attention must carry redaction markers");
  assert.ok(com.summary.includes("旧约定") && com.summary.includes("请检查"), "commitment normal prose must survive redaction");
  assert.ok(com.summary.includes("[已隐藏]") && com.summary.includes("[路径已隐藏]"), "commitment must carry redaction markers");
  assert.equal(projectPresenceFeed({ attention: [attention("att_normal", { reason: "请查看 https://example.test/docs/guide 后确认，读/写与 A/B 测试正常" })] }, NOW)[0].summary,
    "请查看 https://example.test/docs/guide 后确认，读/写与 A/B 测试正常", "ordinary URLs, slashes and prose must not be over-redacted");
}

// O-06: the same raw callId in two sessions must never silently resolve the wrong session.
{
  const store = new DshSessionAlerts();
  const a = store.onQuestionRequest({ sessionId: "s-o06-a", callId: "same-call", questions: [{ question: "A" }] }).alert;
  const b = store.onQuestionRequest({ sessionId: "s-o06-b", callId: "same-call", questions: [{ question: "B" }] }).alert;
  assert.equal(store.resolvePending("waiting_answer", "same-call"), false, "ambiguous bare callId must not resolve");
  assert.equal(store.listActive().length, 2);
  assert.equal(store.resolvePending("waiting_answer", a.id, "s-o06-b"), false, "a scoped id from another session must not resolve");
  assert.equal(store.resolvePending("waiting_answer", "same-call", "s-o06-b"), true);
  assert.equal(store.getAlert(b.id).status, "resolved");
  assert.equal(store.getAlert(a.id).status, "active");
  assert.equal(store.resolvePending("waiting_answer", "same-call"), true);
  assert.equal(store.getAlert(a.id).status, "resolved");
}

const stateDirectory = mkdtempSync(join(tmpdir(), "sf-desktop-presence-"));
let first;
let second;
try {
  let attentionRows = [attention("att_review")];
  let commitmentRows = [commitment("com_due")];
  const clock = () => NOW;
  first = new DesktopPresenceExporter({ stateDirectory, port: 0, now: clock, pollIntervalMs: 20, feed: () => ({ attention: attentionRows, commitments: commitmentRows }) });
  const address = await first.start();
  assert.match(address.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  const pairing = JSON.parse(readFileSync(first.pairingFile, "utf8"));
  assert.equal(pairing.baseUrl, address.baseUrl);
  assert.equal(pairing.clientId, "desktop-pet");
  assert.ok(pairing.token.length >= 32);
  assert.equal(readFileSync(first.tokenFile, "utf8").trim(), pairing.token);
  const auth = (extra = {}) => ({ Authorization: `Bearer ${pairing.token}`, ...extra });

  assert.equal((await fetch(`${address.baseUrl}/v1/snapshot`)).status, 401);
  assert.equal((await fetch(`${address.baseUrl}/v1/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: "chat-no-auth", text: "你好" }) })).status, 401);
  // Without a host-attached SuperFish conversation service the bridge never falls back to another model.
  assert.equal((await fetch(`${address.baseUrl}/v1/chat`, { method: "POST", headers: auth({ "Content-Type": "application/json" }), body: JSON.stringify({ requestId: "chat-unattached", text: "你好" }) })).status, 503);
  assert.equal((await fetch(`${address.baseUrl}/v1/chat`, { method: "POST", headers: auth({ "Content-Type": "application/json" }), body: JSON.stringify({ requestId: "chat-empty", text: "   " }) })).status, 400);
  // Gate1 P1-1b: the proposal write route is retired. Every method/credential gets the same safe
  // 410 before auth and without body parsing, callbacks or database access.
  for (const headers of [
    { "Content-Type": "application/json" },
    auth({ "Content-Type": "application/json" }),
    { Authorization: "Bearer wrong-token", "Content-Type": "application/json" },
  ]) {
    const retired = await fetch(`${address.baseUrl}/v1/chat/proposal`, { method: "POST", headers, body: JSON.stringify({ messageId: "cm_unattached", decision: "save" }) });
    assert.equal(retired.status, 410);
    const retiredBody = await retired.json();
    assert.equal(retiredBody.ok, false);
    assert.equal(retiredBody.error.code, "DESKTOP_PROPOSAL_WRITE_RETIRED");
  }
  const retiredGet = await fetch(`${address.baseUrl}/v1/chat/proposal`, { headers: auth() });
  assert.equal(retiredGet.status, 410);
  assert.equal((await retiredGet.json()).error.code, "DESKTOP_PROPOSAL_WRITE_RETIRED");
  const snap = await (await fetch(`${address.baseUrl}/v1/snapshot`, { headers: auth() })).json();
  assert.equal(snap.protocolVersion, 1);
  assert.deepEqual(snap.items.map((i) => i.id).sort(), ["attention:att_review", "commitment:com_due"]);
  assert.ok(snap.items.every((i) => !("token" in i) && !("reason" in i) && !("text" in i)));
  const target = snap.items.find((i) => i.id === "attention:att_review");
  const receipt = {
    receiptId: "r_exporter_test_0001", clientId: "desktop-pet", itemId: target.id, itemRevision: target.sourceRevision, action: "shown",
  };
  const postReceipt = async (body) => fetch(`${address.baseUrl}/v1/receipts`, { method: "POST", headers: auth({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
  const recorded = await postReceipt(receipt);
  assert.equal(recorded.status, 200);
  assert.equal((await recorded.json()).duplicate, false);
  const retry = await postReceipt(receipt);
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).duplicate, true);
  assert.equal((await postReceipt({ ...receipt, action: "dismissed" })).status, 400, "reusing a receiptId for another action is refused");
  const afterReceipt = await (await fetch(`${address.baseUrl}/v1/snapshot`, { headers: auth() })).json();
  assert.deepEqual(afterReceipt.items, snap.items, "shown/dismissed receipts never mutate source projection or sequence");
  assert.equal(afterReceipt.sequence, snap.sequence);
  const receiptRows = await (await fetch(`${address.baseUrl}/v1/receipts?clientId=desktop-pet`, { headers: auth() })).json();
  assert.equal(receiptRows.receipts.length, 1);
  assert.equal(receiptRows.receipts[0].action, "shown");

  // Authority revision changes are observable to the authenticated SSE client (raw fetch stream).
  const stream = await fetch(`${address.baseUrl}/v1/events`, { headers: auth({ Accept: "text/event-stream" }) });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type"), /^text\/event-stream/);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const readUntil = async (needle) => {
    const deadline = Date.now() + 4000;
    while (!text.includes(needle)) {
      if (Date.now() > deadline) throw new Error(`SSE timeout waiting for ${needle}`);
      const chunk = await Promise.race([reader.read(), new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 400))]);
      if (chunk.timeout) continue;
      if (chunk.done) throw new Error("SSE closed early");
      text += decoder.decode(chunk.value, { stream: true });
    }
  };
  await readUntil('"id":"commitment:com_due"');
  assert.match(text, /event: snapshot/);
  attentionRows = [attention("att_review", { reason: "修订后的验收提醒" })];
  commitmentRows = [];
  first.refresh();
  await readUntil("修订后的验收提醒");
  await readUntil("event: remove");
  assert.match(text, /"id":"commitment:com_due"/);
  await reader.cancel();

  // Stale display revision cannot be recorded; unknown item cannot be recorded.
  const revised = (await (await fetch(`${address.baseUrl}/v1/snapshot`, { headers: auth() })).json()).items.find((i) => i.id === "attention:att_review");
  assert.notEqual(revised.sourceRevision, target.sourceRevision);
  assert.equal((await postReceipt({ receiptId: "r_exporter_test_0003", clientId: "desktop-pet", itemId: target.id, itemRevision: target.sourceRevision, action: "shown" })).status, 400);
  assert.equal((await postReceipt({ receiptId: "r_exporter_test_0004", clientId: "desktop-pet", itemId: "attention:missing", itemRevision: "rev-1", action: "shown" })).status, 400);

  // Restart reuses the private pairing token and receipt ledger; it starts a fresh projection sequence.
  await first.stop();
  first = null;
  second = new DesktopPresenceExporter({ stateDirectory, port: 0, now: clock, pollIntervalMs: 20, feed: () => ({ attention: attentionRows, commitments: [] }) });
  const address2 = await second.start();
  const pairing2 = JSON.parse(readFileSync(second.pairingFile, "utf8"));
  assert.equal(pairing2.token, pairing.token);
  assert.equal((await fetch(`${address2.baseUrl}/v1/snapshot`)).status, 401);
  const auth2 = { Authorization: `Bearer ${pairing2.token}` };
  const replayTarget = (await (await fetch(`${address2.baseUrl}/v1/snapshot`, { headers: auth2 })).json()).items.find((i) => i.id === "attention:att_review");
  assert.equal(replayTarget.sourceRevision, revised.sourceRevision);
  const newPortReceipts = await fetch(`${address2.baseUrl}/v1/receipts?clientId=desktop-pet`, { headers: auth2 });
  assert.equal((await newPortReceipts.json()).receipts.length, 1);
  const duplicateAfterRestart = await fetch(`${address2.baseUrl}/v1/receipts`, { method: "POST", headers: { ...auth2, "Content-Type": "application/json" }, body: JSON.stringify(receipt) });
  assert.equal(duplicateAfterRestart.status, 200);
  assert.equal((await duplicateAfterRestart.json()).duplicate, true);
  await second.stop();
  second = null;
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  try { await first?.stop(); } catch { /* ignore */ }
  try { await second?.stop(); } catch { /* ignore */ }
  rmSync(stateDirectory, { recursive: true, force: true });
}

// O-06: snapshot, SSE, log and error-response channels carry the same redacted text.
if (!process.exitCode) {
  const dir = mkdtempSync(join(tmpdir(), "sf-desktop-presence-o06-http-"));
  const logs = [];
  const token = "sf-o06-test-token-0123456789abcdef0123456789";
  let failFeed = false;
  const exporter = new DesktopPresenceExporter({
    stateDirectory: dir,
    port: 0,
    token,
    now: () => NOW,
    pollIntervalMs: 20,
    log: (level, event, fields) => logs.push({ level, event, fields }),
    feed: () => {
      if (failFeed) throw new Error("feed failed token=abc123 at C:/Users/alice/secret.txt");
      return {
        attention: [attention("att_o06_http", { reason: `请确认 {"token": "json-token-42"} 与 JWT ${SYNTHETIC_JWT}，读取 /home/alice/private/plan.md 后继续` })],
        commitments: [commitment("com_o06_http", { text: "约定 password=abc123，查看 /etc/secret.conf 后回复" })],
      };
    },
    chat: async () => { throw new DesktopChatError(400, "INVALID_CHAT", "bad token=chat-secret at https://svc:url-password-7@example.test/cb /home/alice/chat.txt"); },
  });
  try {
    const address = await exporter.start();
    const auth = { Authorization: `Bearer ${token}` };
    const snapshotResponse = await fetch(`${address.baseUrl}/v1/snapshot`, { headers: auth });
    assert.equal(snapshotResponse.status, 200);
    const snapText = await snapshotResponse.text();
    for (const leak of O06_LEAKS) assert.ok(!snapText.includes(leak), `O-06 leak survived snapshot: ${leak}`);
    assert.ok(snapText.includes("请确认") && snapText.includes("后继续") && snapText.includes("后回复"), "snapshot normal prose must survive");

    const stream = await fetch(`${address.baseUrl}/v1/events`, { headers: { ...auth, Accept: "text/event-stream" } });
    assert.equal(stream.status, 200);
    const reader = stream.body.getReader();
    const decoder = new TextDecoder();
    let eventText = "";
    const deadline = Date.now() + 4000;
    while (!eventText.includes("attention:att_o06_http")) {
      if (Date.now() > deadline) throw new Error("SSE timeout waiting for redacted snapshot");
      const chunk = await Promise.race([reader.read(), new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 250))]);
      if (chunk?.done) throw new Error("SSE closed early");
      if (chunk?.value) eventText += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel();
    for (const leak of O06_LEAKS) assert.ok(!eventText.includes(leak), `O-06 leak survived SSE: ${leak}`);
    assert.ok(eventText.includes("请确认") && eventText.includes("后继续"), "SSE normal prose must survive");

    failFeed = true;
    exporter.refresh();
    failFeed = false;
    const logText = JSON.stringify(logs);
    for (const leak of O06_LEAKS) assert.ok(!logText.includes(leak), `O-06 leak survived log: ${leak}`);
    assert.ok(logText.includes("desktop-presence-source-failed"));
    assert.ok(logText.includes("feed failed") && logText.includes("[已隐藏]") && logText.includes("[路径已隐藏]"));

    const chatResponse = await fetch(`${address.baseUrl}/v1/chat`, {
      method: "POST", headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ requestId: "o06-error-case", text: "你好" }),
    });
    assert.equal(chatResponse.status, 400);
    const errorText = await chatResponse.text();
    for (const leak of O06_LEAKS) assert.ok(!errorText.includes(leak), `O-06 leak survived error response: ${leak}`);
    assert.ok(errorText.includes("bad") && errorText.includes("[已隐藏]") && errorText.includes("[路径已隐藏]"));
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    try { await exporter.stop(); } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true });
  }
}

// O-06 mutation self-proof on a disposable copy: control passes, both single-point regressions fail.
if (!process.exitCode) {
  const root = mkdtempSync(join(tmpdir(), "sf-presence-o06-mutations-"));
  try {
    const probe = [
      'import assert from "node:assert/strict";',
      'import { projectPresenceFeed } from "./src/host/desktop-presence.ts";',
      'import { DshSessionAlerts } from "./src/host/dsh-session-alerts.ts";',
      'const now = Date.parse("2026-12-19T04:00:00.000Z");',
      'const row = { attentionId: "att_mut", kind: "review", targetKind: "human", targetId: "owner", deliveryMode: "immediate", status: "open", priority: 1, createdAt: new Date(now).toISOString(), expiresAt: null, dueAt: null, reason: "请确认 token=mut-secret-123，剩余正常文本" };',
      'const items = projectPresenceFeed({ attention: [row] }, now);',
      'assert.equal(items.length, 1);',
      'assert.ok(!JSON.stringify(items).includes("mut-secret-123"), "redaction mutant survived: credential leaked");',
      'assert.ok(items[0].summary.includes("剩余正常文本"), "normal summary text must survive");',
      'const store = new DshSessionAlerts();',
      'store.onQuestionRequest({ sessionId: "s-mut-a", callId: "same-call", questions: [{ question: "A" }] });',
      'store.onQuestionRequest({ sessionId: "s-mut-b", callId: "same-call", questions: [{ question: "B" }] });',
      'assert.equal(store.resolvePending("waiting_answer", "same-call"), false, "ambiguous callId must not resolve");',
      'assert.equal(store.listActive().length, 2);',
      'assert.equal(store.resolvePending("waiting_answer", "same-call", "s-mut-a"), true);',
      'console.log("O06_MUTATION_PROBE_PASS");',
      '',
    ].join("\n");
    const cases = [
      { name: "control", file: null, from: null, to: null, expectExitZero: true },
      {
        name: "redaction-bypass",
        file: "src/domain/presence-redact.ts",
        from: '  if (typeof raw !== "string" || raw.length === 0) return "";',
        to: '  if (typeof raw !== "string" || raw.length === 0) return "";\n  return raw;',
        expectExitZero: false,
      },
      {
        name: "ambiguous-callid-first-match",
        file: "src/host/dsh-session-alerts.ts",
        from: "      if (matches.length !== 1) return false;",
        to: "      if (matches.length === 0) return false;",
        expectExitZero: false,
      },
    ];
    for (const c of cases) {
      const dir = join(root, c.name);
      cpSync(join(PLUGIN_DIR, "src"), join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "probe.mjs"), probe, "utf8");
      if (c.file) {
        const target = join(dir, c.file);
        const before = readFileSync(target, "utf8");
        assert.ok(before.includes(c.from), `mutation anchor missing for ${c.name}`);
        writeFileSync(target, before.replace(c.from, c.to), "utf8");
      }
      const res = spawnSync(process.execPath, [join(dir, "probe.mjs")], { cwd: dir, encoding: "utf8", env: process.env });
      if (c.expectExitZero) {
        assert.equal(res.status, 0, `O-06 control probe must pass: ${res.stderr || res.stdout}`);
      } else {
        assert.notEqual(res.status, 0, `O-06 ${c.name} mutation was not caught (exit ${String(res.status)})`);
      }
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (!process.exitCode) {
  console.log(JSON.stringify({
    status: "PASS",
    checks: "projection, auth, proposal-retired(410), receipts, SSE, restart, redaction(all channels), callId isolation, mutation self-proof",
    tokenPersisted: true,
  }));
}
