#!/usr/bin/env node
/** MIT desktop-presence exporter invariants on a disposable directory and real loopback HTTP. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopPresenceExporter, projectPresenceFeed } from "../src/host/desktop-presence.ts";

const NOW = Date.parse("2026-12-19T04:00:00.000Z");
const iso = (offsetMs) => new Date(NOW + offsetMs).toISOString();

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
  assert.equal((await fetch(`${address.baseUrl}/v1/chat/proposal`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messageId: "cm_unattached", decision: "save" }) })).status, 401);
  assert.equal((await fetch(`${address.baseUrl}/v1/chat/proposal`, { method: "POST", headers: auth({ "Content-Type": "application/json" }), body: JSON.stringify({ messageId: "cm_unattached", decision: "save" }) })).status, 503);
  assert.equal((await fetch(`${address.baseUrl}/v1/chat/proposal`, { method: "POST", headers: auth({ "Content-Type": "application/json" }), body: JSON.stringify({ messageId: "cm_unattached", decision: "anything" }) })).status, 400);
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
  console.log(JSON.stringify({ status: "PASS", checks: "projection, auth, receipts, SSE, restart", tokenPersisted: true }));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  try { await first?.stop(); } catch { /* ignore */ }
  try { await second?.stop(); } catch { /* ignore */ }
  rmSync(stateDirectory, { recursive: true, force: true });
}
