#!/usr/bin/env node
/**
 * ADR-2 thin delegation ledger verification (`scripts/verify-delegations.mjs`).
 *
 * Exercises the BUILT `lib/index.js` runtime (same artifact the host loads):
 *  D1. control migration reaches v23 / 36 SQL files (23 control + 9 memory + 4 corpus), the five
 *      `sf_delegation*` tables exist, the built host exposes `DelegationCoordinator` and the
 *      `delegations` runtime handle, and the `sf_events` append observer exists.
 *  D2. minimal sample through the built host: 1 Owner-approved KR + 2 workstreams (dev leader,
 *      independent verifier leader) + deliberate validation failure → rework wake → re-submit →
 *      retest pass → owner accept → both delegations done. Every wake goes ONLY to the single
 *      responsible host session through the existing dispatcher promptSession path; the verifier
 *      is never woken twice for the same delivery, and validation never bypasses the owner gate.
 *  D3. fail-closed: revoking the responsible membership before the rework fact arrives blocks the
 *      delegation (`RESPONSIBLE_MEMBERSHIP_INACTIVE`) and never wakes anyone; owner "stop"
 *      cancels pending automatic follow-ups.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";
import { checkMigrationFiles, expectedCounts, sqlTotal, versions } from "./lib/migration-manifest-check.mjs";

const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const { applyForTest, DelegationCoordinator, M1DelegationsStore } = hostMod;

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`  ✗ ${name} (${Date.now() - t0}ms)`);
    console.error(err && err.stack ? err.stack : err);
  }
}

function fakeHostCtx() {
  return {
    on() { return () => {}; },
    get() { return undefined; },
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };
}

function ok(res, label) {
  assert.ok(res && res.ok === true, `${label}: expected ok, got ${res && res.code}: ${res && res.message}`);
  return res.data;
}

function makeHost() {
  const dir = mkdtempSync(join(tmpdir(), "sf-delegations-verify-"));
  const handle = applyForTest(fakeHostCtx(), { dataDir: dir, aiWorkerEnabled: false });
  const prompts = [];
  let impl = async (p) => ({ ok: true, status: "queued", requestId: p.requestId ?? "req", hostSessionId: p.hostSessionId });
  handle.steeringDispatcher.promptSession = async (p) => {
    prompts.push(p);
    return await impl(p);
  };
  const rig = {
    dir,
    handle,
    engine: handle.engine,
    prompts,
    setPrompt: (fn) => { impl = fn; },
    cleanup() {
      try { handle.dispose(); } catch { /* ignore */ }
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 }); } catch { /* ignore */ }
    },
  };
  const e = handle.engine;
  const devBot = ok(e.createBot({ name: "dlg-dev", whenText: "开发" }, "owner"), "dev bot");
  const verifyBot = ok(e.createBot({ name: "dlg-verify", whenText: "独立验证" }, "owner"), "verify bot");
  const pmBot = ok(e.createBot({ name: "dlg-pm", whenText: "统筹" }, "owner"), "pm bot");
  const project = ok(e.createProject({ name: "ADR-2 验证项目", type: "code" }, "owner"), "project");
  const streamA = ok(e.createStream({ projectKey: project.key, name: "开发线", weight: 60, actorId: "owner" }), "streamA");
  const streamB = ok(e.createStream({ projectKey: project.key, name: "验证线", weight: 40, actorId: "owner" }), "streamB");
  const role = (botId, sessionId, title, roleKind, streamId) => {
    const sess = ok(e.upsertSession({ host: "dsh", sessionId, botId, title, status: "active", skipAutoMatch: true }), `session ${sessionId}`);
    const member = ok(e.provisionProjectRole({
      projectKey: project.key, botId, role: roleKind,
      ...(streamId ? { streamId } : {}),
      sessionUid: sess.sessionUid, sessionTitle: title, assignedBy: "owner",
    }), `role ${roleKind}`);
    return { sess, member };
  };
  const dev = role(devBot.botId, "verify-dlg-dev", "开发负责人", "leader", streamA.streamId);
  const verify = role(verifyBot.botId, "verify-dlg-verify", "独立验证负责人", "leader", streamB.streamId);
  const pm = role(pmBot.botId, "verify-dlg-pm", "项目经理", "pm");
  const kr = ok(e.createKeyResult({
    projectKey: project.key, title: "修复可复测缺陷", deliverable: "修复证据", visibleOutcome: "可打开的交付+复测结论",
    acceptance: "独立验证通过并获所有者验收", requiredKinds: ["link"], streamId: streamA.streamId, ownerBotId: devBot.botId,
    actorId: "owner", humanApprovalVerified: true,
  }), "KR");
  return { ...rig, devBot, verifyBot, project, streamA, streamB, dev, verify, pm, kr };
}

const live = (rig, id) => ok(rig.handle.delegations.getDelegation(id), "get delegation");
const roomOf = (rig) => ok(rig.handle.engine.getProjectDetail(rig.project.key), "project detail").steeringRoom.roomId;
async function postRoom(rig, payload) {
  const raw = rig.handle.engine.postRoomMessage({
    roomId: roomOf(rig),
    actor: "owner",
    kind: "broadcast",
    deliveryStatus: "pending",
    deliveryDetail: { senderOrigin: "human_owner" },
    ...payload,
  });
  const msg = ok(raw, "post room message");
  await rig.handle.outbox.flush(raw.effects);
  return msg;
}
const submit = (rig, target, supersedesDeliveryId) => ok(rig.engine.submitKeyResultDelivery({
  projectKey: rig.project.key, krId: rig.kr.krId, kind: "link", target,
  actorId: rig.devBot.botId, actorKind: "bot", callerHostSessionId: rig.dev.sessionId,
  ...(supersedesDeliveryId ? { supersedesDeliveryId } : {}),
}), "submit delivery").delivery.deliveryId;

await test(`D1. built artifact: control v${versions.control} + ${sqlTotal} SQL files + sf_delegation* tables + exported coordinator`, async () => {
  checkMigrationFiles(join(PLUGIN_DIR, "lib", "migrations"));
  assert.equal(typeof DelegationCoordinator, "function");
  assert.equal(typeof M1DelegationsStore, "function");
  const counts = {};
  for (const kind of ["control", "memory", "corpus"]) {
    counts[kind] = readdirSync(join(PLUGIN_DIR, "lib", "migrations", kind)).filter((f) => f.endsWith(".sql")).length;
  }
  assert.deepEqual(counts, expectedCounts);
  assert.equal(counts.control + counts.memory + counts.corpus, sqlTotal);
  const rig = makeHost();
  try {
    const h = ok(rig.engine.getHealth(), "health");
    assert.equal(h.databases.control.version, versions.control);
    assert.equal(h.databases.control.ok, true);
    assert.ok(rig.handle.delegations instanceof DelegationCoordinator, "runtime handle exposes delegations coordinator");
    const db = rig.handle.delegations["store"].db;
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'sf_delegation%' ORDER BY name").all().map((r) => String(r.name));
    assert.deepEqual(names, ["sf_delegation_budgets", "sf_delegation_state", "sf_delegation_transitions", "sf_delegation_wakeups", "sf_delegations"]);
    // Observer hook exists on the real storage object so production boot can wire event-driven ticks.
    assert.equal(typeof rig.engine.storage.onEventAppended, "function");
  } finally {
    rig.cleanup();
  }
});

await test("D2. built minimal sample: fail → rework → resubmit → retest pass → owner accept (single responsible session per wake)", async () => {
  const rig = makeHost();
  try {
    const d1 = ok(rig.handle.delegations.createDelegation({
      projectId: rig.project.projectId, krId: rig.kr.krId, krVersion: rig.kr.version, streamId: rig.streamA.streamId,
      fromMembershipId: rig.pm.member.membershipId, fromSessionUid: rig.pm.sess.sessionUid,
      toMembershipId: rig.dev.member.membershipId, deliveryCondition: "修复并交付；独立验证复测通过",
      writeScopes: ["src/fix"], maxAutoFollowups: 3,
    }), "d1");
    const d2 = ok(rig.handle.delegations.createDelegation({
      projectId: rig.project.projectId, streamId: rig.streamB.streamId, fromMembershipId: rig.pm.member.membershipId,
      toMembershipId: rig.verify.member.membershipId, deliveryCondition: "独立验证与复测",
      writeScopes: ["reports/verify"], dependsOn: [{ kind: "kr", ref: rig.kr.krId, on: "submitted" }],
    }), "d2");
    // Idempotent re-create (same deterministic idempotency key) returns the same row.
    const again = ok(rig.handle.delegations.createDelegation({
      projectId: rig.project.projectId, krId: rig.kr.krId, krVersion: rig.kr.version, streamId: rig.streamA.streamId,
      fromMembershipId: rig.pm.member.membershipId, fromSessionUid: rig.pm.sess.sessionUid,
      toMembershipId: rig.dev.member.membershipId, deliveryCondition: "修复并交付；独立验证复测通过",
      writeScopes: ["src/fix"], maxAutoFollowups: 3,
    }), "d1 again");
    assert.equal(again.delegationId, d1.delegationId);
    assert.equal(ok(rig.handle.delegations.listDelegations({ projectId: rig.project.projectId }), "list").length, 2);
    assert.equal(rig.prompts.length, 0);

    const delivery1 = submit(rig, "https://example.com/verify-evidence-1");
    await rig.handle.delegations.tick();
    assert.equal(live(rig, d1.delegationId).status, "waiting_validation");
    assert.equal(live(rig, d1.delegationId).evidenceRef, delivery1);
    assert.equal(live(rig, d2.delegationId).status, "active");
    assert.equal(live(rig, d2.delegationId).attempts, 1);
    assert.equal(rig.prompts.length, 1);
    assert.equal(rig.prompts[0].hostSessionId, rig.verify.sess.sessionId);
    assert.match(rig.prompts[0].text, /委托续做/);

    ok(rig.handle.delegations.recordValidationOutcome({
      delegationId: d2.delegationId, result: "failed", krId: rig.kr.krId, deliveryId: delivery1,
      note: "故意测试失败", actorId: rig.verifyBot.botId,
    }), "record failed");
    await rig.handle.delegations.tick();
    assert.equal(live(rig, d1.delegationId).status, "needs_rework");
    assert.equal(rig.prompts.length, 2);
    assert.equal(rig.prompts[1].hostSessionId, rig.dev.sess.sessionId);
    assert.equal(live(rig, d2.delegationId).status, "queued");

    const delivery2 = submit(rig, "https://example.com/verify-evidence-2", delivery1);
    await rig.handle.delegations.tick();
    assert.equal(live(rig, d1.delegationId).evidenceRef, delivery2);
    assert.equal(live(rig, d2.delegationId).status, "active");
    assert.equal(live(rig, d2.delegationId).attempts, 2);
    assert.equal(rig.prompts.length, 3);
    assert.equal(rig.prompts[2].hostSessionId, rig.verify.sess.sessionId);

    ok(rig.handle.delegations.recordValidationOutcome({
      delegationId: d2.delegationId, result: "passed", krId: rig.kr.krId, deliveryId: delivery2,
      note: "复测通过", actorId: rig.verifyBot.botId,
    }), "record passed");
    await rig.handle.delegations.tick();
    assert.equal(live(rig, d2.delegationId).status, "done");
    assert.equal(live(rig, d1.delegationId).status, "waiting_validation", "validation is not the owner acceptance gate");
    assert.equal(ok(rig.engine.getKeyResult(rig.kr.krId), "kr").lifecycle, "pending_acceptance");
    assert.equal(rig.prompts.length, 3);

    ok(rig.engine.acceptKeyResultDelivery({
      krId: rig.kr.krId, deliveryId: delivery2, projectKey: rig.project.key,
      actorId: "owner", actorKind: "human", humanApprovalVerified: true,
    }), "owner accept");
    await rig.handle.delegations.tick();
    assert.equal(ok(rig.engine.getKeyResult(rig.kr.krId), "kr after accept").lifecycle, "achieved");
    assert.equal(live(rig, d1.delegationId).status, "done");
    assert.equal(rig.prompts.length, 3, "no extra wake on final acceptance");
    // Idempotent replay: resetting the cursor and pumping again never re-wakes.
    await rig.handle.delegations.tick();
    assert.equal(rig.prompts.length, 3);
  } finally {
    rig.cleanup();
  }
});

await test("D3. fail-closed: revoked responsible membership blocks rework; owner stop cancels a queued auto-followup", async () => {
  const rig = makeHost();
  try {
    const d1 = ok(rig.handle.delegations.createDelegation({
      projectId: rig.project.projectId, krId: rig.kr.krId, krVersion: rig.kr.version, streamId: rig.streamA.streamId,
      toMembershipId: rig.dev.member.membershipId, deliveryCondition: "修复并交付",
    }), "d1");
    const d2 = ok(rig.handle.delegations.createDelegation({
      projectId: rig.project.projectId, streamId: rig.streamB.streamId,
      toMembershipId: rig.verify.member.membershipId, deliveryCondition: "独立验证",
      dependsOn: [{ kind: "kr", ref: rig.kr.krId, on: "submitted" }],
    }), "d2");
    const delivery1 = submit(rig, "https://example.com/revoke-evidence");
    await rig.handle.delegations.tick();
    assert.equal(rig.prompts.length, 1);
    ok(rig.engine.removeProjectMembership(rig.project.key, rig.dev.member.membershipId, "owner"), "revoke dev seat");
    ok(rig.handle.delegations.recordValidationOutcome({ delegationId: d2.delegationId, result: "failed", krId: rig.kr.krId, deliveryId: delivery1 }), "fail");
    await rig.handle.delegations.tick();
    const blocked = live(rig, d1.delegationId);
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.blockedReason, "RESPONSIBLE_MEMBERSHIP_INACTIVE");
    assert.equal(rig.prompts.length, 1, "revoked seat is never woken");
    // Owner stop after a fact was recorded but before the coordinator ran: cancelled, no wake.
    ok(rig.handle.delegations.cancelDelegation(d2.delegationId, "owner_stop"), "owner stop");
    await rig.handle.delegations.tick();
    assert.equal(live(rig, d2.delegationId).status, "cancelled");
    assert.equal(rig.prompts.length, 1);
} finally {
    rig.cleanup();
  }
});

await test("D4. built auto-intake: explicit @member + directive creates one bound delegation; chit-chat/broadcast do not; replay is idempotent", async () => {
  const rig = makeHost();
  try {
    const h = rig.handle;
    // Chit-chat with an explicit mention and a pure broadcast must never create a ledger row.
    await postRoom(rig, { body: "谢谢 @开发 辛苦了", mentions: [`member:${rig.dev.member.membershipId}`] });
    await postRoom(rig, { body: "大家讨论一下这个方向", mentions: ["all"] });
    await h.delegations.tick();
    assert.equal(ok(h.delegations.listDelegations({ projectId: rig.project.projectId }), "list empty").length, 0);
    // Explicit owner assignment to one concrete seat, with structured write scope + KR ref.
    const msg = await postRoom(rig, {
      body: "请负责修复登录缺陷并交付证据。\n写面：src/auth, tests/auth",
      mentions: [`member:${rig.dev.member.membershipId}`],
      refs: [rig.kr.krId],
    });
    assert.equal(rig.prompts.at(-1).hostSessionId, rig.dev.sess.sessionId, "existing dispatcher still delivers the assignment prompt");
    let rows = ok(h.delegations.listDelegations({ projectId: rig.project.projectId }), "list one");
    assert.equal(rows.length, 1);
    const d = rows[0];
    assert.equal(d.sourceMessageId, msg.messageId);
    assert.equal(d.status, "queued", "ledger written before dispatch outcome is pumped");
    assert.equal(d.projectId, rig.project.projectId);
    assert.equal(d.streamId, rig.streamA.streamId);
    assert.equal(d.krId, rig.kr.krId);
    assert.equal(d.krVersion, rig.kr.version);
    assert.equal(d.toMembershipId, rig.dev.member.membershipId);
    assert.equal(d.toSessionUid, rig.dev.sess.sessionUid);
    assert.deepEqual(d.writeScopes, ["src/auth", "tests/auth"]);
    assert.deepEqual(d.dependsOn, []);
    await h.delegations.tick();
    assert.equal(live(rig, d.delegationId).status, "active");
    assert.equal(live(rig, d.delegationId).attempts, 0);
    assert.equal(ok(h.delegations.listWakeups(d.delegationId), "wakeups").length, 0);
    // Replaying the same message never creates/overwrites another delegation or stacks wakeups.
    await h.steeringDispatcher.dispatchSteeringMessage({ roomId: roomOf(rig), messageId: msg.messageId, projectId: rig.project.projectId });
    await h.delegations.tick();
    await h.delegations.tick();
    rows = ok(h.delegations.listDelegations({ projectId: rig.project.projectId }), "list after replay");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].delegationId, d.delegationId);
    assert.equal(rows[0].status, "active");
    assert.equal(ok(h.delegations.listWakeups(d.delegationId), "wakeups after replay").length, 0);
  } finally {
    rig.cleanup();
  }
});

await test("D5. built auto-intake: owner reject wakes only the responsible session; remote seat is blocked fail-closed without prompt", async () => {
  const rig = makeHost();
  try {
    const h = rig.handle;
    const msg = await postRoom(rig, {
      body: "请负责修复登录缺陷并交付证据",
      mentions: [`member:${rig.dev.member.membershipId}`],
      refs: [rig.kr.krId],
    });
    await h.delegations.tick();
    const d = ok(h.delegations.listDelegations({ projectId: rig.project.projectId }), "list auto")[0];
    assert.equal(d.sourceMessageId, msg.messageId);
    assert.equal(live(rig, d.delegationId).status, "active");
    const delivery = submit(rig, "https://example.com/built-auto-intake-v1");
    await h.delegations.tick();
    assert.equal(live(rig, d.delegationId).status, "waiting_validation");
    ok(rig.engine.rejectKeyResultDelivery({
      krId: rig.kr.krId, deliveryId: delivery, projectKey: rig.project.key,
      actorId: "owner", actorKind: "human", humanApprovalVerified: true, note: "请返工后重新交付",
    }), "owner reject");
    await h.delegations.tick();
    assert.equal(live(rig, d.delegationId).status, "needs_rework");
    assert.equal(rig.prompts.at(-1).hostSessionId, rig.dev.sess.sessionId, "rework wake goes only to the bound responsible session");
    assert.match(rig.prompts.at(-1).text, /委托续做/);

    // Remote seat: coordinator records the delegation then blocks it (local-only promptSession, no broadcast).
    const node = ok(rig.engine.createRuntimeNode({ name: "built-remote-node", host: "100.64.0.12", sshUser: "tester" }, "owner"), "runtime node");
    ok(rig.engine.setMembershipRuntimeNode(rig.verify.member.membershipId, node.nodeId, "owner"), "bind remote seat");
    const probe = ok(rig.engine.postRoomMessage({
      roomId: roomOf(rig), actor: "owner", kind: "broadcast", body: "请验证修复结果并交付复测结论",
      mentions: [`member:${rig.verify.member.membershipId}`], deliveryStatus: "pending",
      deliveryDetail: { senderOrigin: "human_owner" }, dispatch: false,
    }), "remote probe");
    const promptsBeforeRemote = rig.prompts.length;
    const res = h.delegations.intakeSteeringAssignment({
      projectId: rig.project.projectId,
      senderKind: "human",
      targets: [{
        membershipId: rig.verify.member.membershipId, botId: rig.verifyBot.botId, role: "leader",
        streamId: rig.streamB.streamId, sessionUid: rig.verify.sess.sessionUid, hostSessionId: rig.verify.sess.sessionId,
        matchedBy: `member:${rig.verify.member.membershipId}`,
      }],
      message: {
        messageId: probe.messageId, roomId: roomOf(rig), actor: "owner", kind: "broadcast",
        body: "请验证修复结果并交付复测结论", mentions: [`member:${rig.verify.member.membershipId}`], refs: [],
        threadId: null, sessionUid: null, botId: null, hopCount: 0, deliveryDetail: { senderOrigin: "human_owner" },
      },
    });
    assert.equal(res.eligible, true);
    assert.equal(res.accepted.length, 1);
    assert.equal(res.accepted[0].status, "blocked");
    const remoteRow = live(rig, res.accepted[0].delegationId);
    assert.equal(remoteRow.blockedReason, "RESPONSIBLE_MEMBERSHIP_REMOTE_UNSUPPORTED");
    assert.equal(rig.prompts.length, promptsBeforeRemote, "remote seat never receives a local prompt / broadcast");
    assert.equal(ok(h.delegations.listWakeups(remoteRow.delegationId), "remote wakeups").length, 0);
  } finally {
    rig.cleanup();
  }
});

const failed = results.filter((r) => !r.ok);
console.log(`verify-delegations: ${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) {
  process.exitCode = 1;
}
