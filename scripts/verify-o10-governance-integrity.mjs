#!/usr/bin/env node
/**
 * Wave1 O-10 regression suite — seat/session ownership + multi-delivery KR + attention + companion.
 *
 * Imports the compiled `lib/index.js` runtime for engine/storage tests (same artifact as the real
 * DSH host) and the owner-private `CompanionStore` from `src/` (it is not re-exported by the host
 * bundle) for storage-level CAS/replay assertions.
 *
 *  T1. O-7 seat↔session ownership: bind rejects cross-BOT / cross-project / occupied / inactive;
 *      claim & switchSessionBot refuse to tear an active seat; unclaim cascades the seat release;
 *      a deliberate SQL invariant query stays empty after every operation.
 *  T2. O-9 multi-delivery KR: rejecting one of several `submitted` deliveries keeps the KR in
 *      `pending_acceptance` (sibling still acceptable); rejecting the last one moves to `rework`;
 *      duplicate reject / cross-project / non-owner (human gate) attempts fail without mutation;
 *      multi-delivery withdraw keeps `pending_acceptance` until the last one; role matrix intact.
 *  T3. O-21 attention: repeating `dismiss` on the SAME attention row is idempotent and cannot
 *      inflate the shared topic's 4-dismissal silence threshold; distinct dismissals still reach
 *      digest (2) and silent (4); ack resets the streak.
 *  T4. O-21 companion: `previousId` CAS is enforced inside commitTurn (stale / missing / new-thread
 *      with previousId → CONFLICT, valid chain works), idempotent replay still returns the held
 *      turn after the thread advanced, and replay keeps `savedRecordId`.
 *  T5. O-21 companion concurrency: two independent SQLite writers race the SAME previousId across
 *      a barrier → exactly one commit succeeds, the other becomes CONFLICT, no partial/orphan rows.
 *  M6. Mutation self-proof (O10_SELF_TEST=1): each single-point revert of an O-10 fix turns the
 *      isolated copied suite red; the unmutated control copy stays green.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { PLUGIN_DIR } from "./toolchain.mjs";

const results = [];
let assertionCount = 0;
const ONLY_TESTS = (process.env.SF_ONLY_TESTS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

async function test(name, fn) {
  if (ONLY_TESTS.length > 0 && !ONLY_TESTS.some((p) => name.startsWith(`${p}.`) || name.startsWith(`${p} `))) return;
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, err });
    console.log(`  ✗ ${name}`);
    console.error(err && err.stack ? err.stack : err);
  }
}

function eq(actual, expected, msg) {
  assertionCount += 1;
  if (msg === undefined) assert.equal(actual, expected);
  else assert.equal(actual, expected, msg);
}
function ok(value, msg) {
  assertionCount += 1;
  if (msg === undefined) assert.ok(value);
  else assert.ok(value, msg);
}
function deep(actual, expected, msg) {
  assertionCount += 1;
  if (msg === undefined) assert.deepEqual(actual, expected);
  else assert.deepEqual(actual, expected, msg);
}
function expectOk(res, label) {
  ok(res && res.ok === true, `${label}: expected ok, got ${res && res.code}: ${res && res.message}`);
  return res && res.data;
}
function expectErr(res, code, label) {
  ok(res && res.ok === false, `${label}: expected failure ${code}, got ok=${res && res.ok}`);
  eq(res && res.code, code, `${label}: error code (message=${res && res.message})`);
}
function makeTempDir(tag) {
  return mkdtempSync(join(tmpdir(), `sf-o10-${tag}-`));
}
function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  } catch {
    /* ignore transient Windows handle release */
  }
}
function createMockHost() {
  const registeredTools = new Map();
  const ctx = {
    get(name) {
      if (name === "tools") {
        return {
          register(def) {
            registeredTools.set(def.name, def);
            return () => registeredTools.delete(def.name);
          },
        };
      }
      if (name === "agents") return { get() { return undefined; }, list() { return []; } };
      return undefined;
    },
    on() {
      return () => {};
    },
    logger: { warn() {}, info() {}, error() {}, debug() {} },
  };
  return { ctx, registeredTools };
}

// ── T5 worker: two independent SQLite connections race the same `previousId` ──────────────
if (!isMainThread) {
  // Import only the storage engine in the worker thread: importing the full host bundle here would
  // boot plugin-side handles (corpus worker etc.) that keep the worker thread alive after the race.
  const { openSqlite: openWorkerDb } = await import(
    pathToFileURL(join(PLUGIN_DIR, "src", "storage", "sqlite-engine.ts")).href
  );
  const { CompanionStore: WorkerCompanionStore } = await import(
    pathToFileURL(join(PLUGIN_DIR, "src", "storage", "companion-store.ts")).href
  );
  const db = openWorkerDb(workerData.file);
  try {
    const store = new WorkerCompanionStore(db);
    const state = new Int32Array(workerData.barrier);
    parentPort.postMessage("ready");
    for (let count = Atomics.load(state, 0); count < 2; count = Atomics.load(state, 0)) {
      assert.notEqual(Atomics.wait(state, 0, count, 15_000), "timed-out");
    }
    let out;
    try {
      const turn = store.commitTurn({
        threadId: workerData.threadId,
        previousId: workerData.previousId,
        requestId: workerData.requestId,
        text: workerData.text,
        reply: workerData.reply,
      });
      out = { ok: true, assistantId: turn.assistant.id, userId: turn.user.id };
    } catch (err) {
      out = { ok: false, code: err && err.code ? err.code : String(err) };
    }
    parentPort.postMessage(out);
  } finally {
    db.close();
  }
} else {
  await main();
}

function raceWriteTurn(file, barrier, payload) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { file, barrier, ...payload } });
    let outcome = null;
    worker.on("message", (msg) => {
      if (msg === "ready") {
        const shared = new Int32Array(barrier);
        if (Atomics.add(shared, 0, 1) === 1) Atomics.notify(shared, 0);
      } else if (msg && typeof msg === "object" && "ok" in msg) {
        outcome = msg;
      }
    });
    worker.on("error", reject);
    worker.on("exit", (code) => {
      if (code !== 0 || !outcome) reject(new Error(`missing concurrent companion result (exit ${code})`));
      else resolve(outcome);
    });
  });
}

async function main() {
  const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
  const { applyForTest, openSqlite } = hostMod;
  const { CompanionStore } = await import(
    pathToFileURL(join(PLUGIN_DIR, "src", "storage", "companion-store.ts")).href
  );

  // ── T1: O-7 seat↔session ownership invariants ──────────────────────────────────────────
  await test("T1. O-7 seat↔session ownership: bind/claim/switchBot/unclaim cannot tear bot/project/stream ownership", async () => {
    const dir = makeTempDir("ownership");
    const host = createMockHost();
    const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
    try {
      const { engine } = handle;
      const db = engine.storage.controlDb;
      const q = (sql, ...args) => db.prepare(sql).all(...args);

      const mkBot = (name) => expectOk(engine.createBot({ name }, "owner"), `createBot ${name}`);
      const botPm = mkBot("O10-PM");
      const botWorker = mkBot("O10-Worker");
      const botLeader = mkBot("O10-Leader");
      const botOther = mkBot("O10-Other");
      const projA = expectOk(engine.createProject({ name: "O10-A", type: "code" }, "owner"), "projA");
      const projB = expectOk(engine.createProject({ name: "O10-B", type: "code" }, "owner"), "projB");
      const streamA1 = expectOk(engine.createStream({ projectKey: projA.key, name: "O10-A1", actorId: "owner" }), "A1");
      const streamA2 = expectOk(engine.createStream({ projectKey: projA.key, name: "O10-A2", actorId: "owner" }), "A2");
      const streamB1 = expectOk(engine.createStream({ projectKey: projB.key, name: "O10-B1", actorId: "owner" }), "B1");

      const newSession = (sessionId, botId, projectId, streamId, title = sessionId) =>
        expectOk(engine.upsertSession({
          host: "dsh", sessionId, botId, projectId, streamId, title, status: "active", skipAutoMatch: true,
        }), `upsertSession ${sessionId}`);

      const sessPm = newSession("o10-pm", botPm.botId, projA.projectId, null, "O10 PM 会话");
      const sessWorker = newSession("o10-worker", botWorker.botId, projA.projectId, streamA1.streamId, "O10 Worker 会话");
      const sessLeader = newSession("o10-leader", botLeader.botId, projA.projectId, streamA1.streamId, "O10 Leader 会话");

      const provision = (projectKey, botId, role, streamId, session, sessionTitle) =>
        expectOk(engine.provisionProjectRole({
          projectKey, botId, role,
          ...(streamId ? { streamId } : {}),
          sessionUid: session.sessionUid, sessionTitle, assignedBy: "owner",
        }), `provision ${role}`);
      const pmMem = provision(projA.key, botPm.botId, "pm", null, sessPm, "O10 PM 会话");
      const workerMem = provision(projA.key, botWorker.botId, "worker", streamA1.streamId, sessWorker, "O10 Worker 会话");
      const leaderMem = provision(projA.key, botLeader.botId, "leader", streamA1.streamId, sessLeader, "O10 Leader 会话");

      const membershipOf = (projectKey, membershipId) =>
        expectOk(engine.listProjectMemberships(projectKey), "listProjectMemberships")
          .find((m) => m.membershipId === membershipId);
      const sessionOf = (uid) => expectOk(engine.getSessionByUid(uid), `getSessionByUid ${uid}`);
      const ownershipViolations = () => q(`
        SELECT m.membership_id, m.role, m.bot_id AS m_bot, m.project_id AS m_project, m.stream_id AS m_stream,
               s.session_uid, s.bot_id AS s_bot, s.project_id AS s_project, s.stream_id AS s_stream
        FROM sf_project_memberships m JOIN sf_sessions s ON s.session_uid = m.session_uid
        WHERE m.status = 'active' AND (
          s.bot_id <> m.bot_id
          OR s.project_id IS NULL OR s.project_id <> m.project_id
          OR (m.role = 'pm' AND s.stream_id IS NOT NULL)
          OR (m.role <> 'pm' AND COALESCE(s.stream_id, '') <> COALESCE(m.stream_id, ''))
        )`);
      const leaderLinkViolations = () => q(`
        SELECT st.stream_id, st.leader_session_uid, m.session_uid
        FROM sf_streams st
        JOIN sf_project_memberships m
          ON m.project_id = st.project_id AND m.stream_id = st.stream_id
         AND m.role = 'leader' AND m.status = 'active'
        WHERE COALESCE(st.leader_session_uid, '') <> COALESCE(m.session_uid, '')`);
      const assertOwnership = (label) => {
        const bad = ownershipViolations();
        eq(bad.length, 0, `${label}: seat↔session invariant violations: ${JSON.stringify(bad).slice(0, 700)}`);
        const lbad = leaderLinkViolations();
        eq(lbad.length, 0, `${label}: leader_session_uid drift: ${JSON.stringify(lbad).slice(0, 500)}`);
      };
      assertOwnership("after provisioning");
      eq(q("SELECT leader_session_uid FROM sf_streams WHERE stream_id = ?", streamA1.streamId)[0].leader_session_uid, sessLeader.sessionUid);

      // (a) bind: cross-BOT, cross-project, occupied, inactive membership are all refused.
      expectErr(engine.bindMembershipSession(workerMem.membershipId, sessPm.sessionUid, "owner"),
        "SESSION_BOT_MISMATCH", "bind another BOT's session to the worker seat");
      eq(membershipOf(projA.key, workerMem.membershipId).sessionUid, sessWorker.sessionUid, "worker seat stays on its own session");
      eq(sessionOf(sessPm.sessionUid).projectId, projA.projectId, "PM session unchanged after refused cross-BOT bind");

      const sessWorkerB = newSession("o10-worker-b", botWorker.botId, projB.projectId, null, "O10 Worker B 会话");
      expectErr(engine.bindMembershipSession(workerMem.membershipId, sessWorkerB.sessionUid, "owner"),
        "SESSION_PROJECT_CONFLICT", "bind same-BOT session owned by another project");
      eq(membershipOf(projA.key, workerMem.membershipId).sessionUid, sessWorker.sessionUid, "worker seat unchanged after cross-project bind");
      eq(sessionOf(sessWorkerB.sessionUid).projectId, projB.projectId, "other-project session unchanged");

      // An unbound active seat for the PM BOT in another stream gives a same-BOT occupied target.
      const unboundPmWorker = engine.storage.assignProjectRole({
        projectKey: projA.key, botId: botPm.botId, role: "worker", streamId: streamA2.streamId, assignedBy: "owner",
      });
      ok(unboundPmWorker && unboundPmWorker.sessionUid === null, "synthetic unbound active seat exists");
      expectErr(engine.bindMembershipSession(unboundPmWorker.membershipId, sessPm.sessionUid, "owner"),
        "SESSION_ALREADY_BOUND", "bind a session already pinned by another active seat");
      eq(membershipOf(projA.key, unboundPmWorker.membershipId).sessionUid, null, "occupied target seat stays unbound");
      eq(membershipOf(projA.key, pmMem.membershipId).sessionUid, sessPm.sessionUid, "PM seat keeps its session");

      engine.storage.removeProjectMembership(projA.key, unboundPmWorker.membershipId);
      expectErr(engine.bindMembershipSession(unboundPmWorker.membershipId, sessPm.sessionUid, "owner"),
        "MEMBERSHIP_INACTIVE", "bind an inactive membership");

      // Valid rebind to a same-BOT, same-project (unassigned) session; stream is derived from the seat.
      const workerAlt = newSession("o10-worker-alt", botWorker.botId, null, null, "O10 Worker 替身会话");
      expectOk(engine.bindMembershipSession(workerMem.membershipId, workerAlt.sessionUid, "owner"), "valid same-BOT rebind");
      eq(sessionOf(workerAlt.sessionUid).projectId, projA.projectId, "rebound session adopts the seat project");
      eq(sessionOf(workerAlt.sessionUid).streamId, streamA1.streamId, "rebound session adopts the seat stream");
      eq(membershipOf(projA.key, workerMem.membershipId).sessionUid, workerAlt.sessionUid, "seat now points to the rebound session");
      assertOwnership("after valid bind rebind");

      // (b) claim: a seat-bound session cannot be re-owned to another project nor moved to another stream.
      expectErr(engine.claimSessionToProject(workerAlt.sessionUid, projB.projectId, null, "owner"),
        "SESSION_ROLE_BOUND", "claim seat-bound session into another project");
      eq(sessionOf(workerAlt.sessionUid).projectId, projA.projectId, "claim refusal leaves project intact");
      eq(sessionOf(workerAlt.sessionUid).streamId, streamA1.streamId, "claim refusal leaves stream intact");
      expectErr(engine.claimSessionToProject(workerAlt.sessionUid, projA.projectId, streamA2.streamId, "owner"),
        "SESSION_ROLE_BOUND", "claim seat-bound session into another stream");
      eq(sessionOf(workerAlt.sessionUid).streamId, streamA1.streamId, "stream stays seat-owned");
      expectOk(engine.claimSessionToProject(workerAlt.sessionUid, projA.projectId, streamA1.streamId, "owner"),
        "exact no-op claim of a seat-bound session stays allowed");
      expectErr(engine.claimSessionToProject(sessPm.sessionUid, projB.projectId, null, "owner"),
        "SESSION_ROLE_BOUND", "PM-bound session cannot be claimed by another project");
      expectErr(engine.claimSessionToProject(sessPm.sessionUid, projA.projectId, streamA1.streamId, "owner"),
        "PM_SESSION_STREAM_FORBIDDEN", "PM-bound session keeps refusing a stream");
      expectOk(engine.claimSessionToProject(sessPm.sessionUid, projA.projectId, null, "owner"), "PM-bound no-op claim allowed");
      assertOwnership("after claim guards");

      const loose = newSession("o10-loose", botPm.botId, null, null, "O10 游离会话");
      expectOk(engine.claimSessionToProject(loose.sessionUid, projB.projectId, streamB1.streamId, "owner"), "plain session claim still works");
      eq(sessionOf(loose.sessionUid).projectId, projB.projectId, "plain session claimed");

      // (c) switchSessionBot: refused for an active seat (different BOT), no-op for same BOT, allowed when unbound.
      expectErr(engine.switchSessionBot(workerAlt.sessionUid, botOther.botId, "owner"),
        "SESSION_ROLE_BOUND", "switch BOT of a seat-bound session");
      eq(sessionOf(workerAlt.sessionUid).botId, botWorker.botId, "session BOT unchanged after refused switch");
      eq(membershipOf(projA.key, workerMem.membershipId).botId, botWorker.botId, "seat BOT unchanged after refused switch");
      expectOk(engine.switchSessionBot(workerAlt.sessionUid, botWorker.botId, "owner"), "same-BOT switch is a no-op");
      expectOk(engine.switchSessionBot(loose.sessionUid, botOther.botId, "owner"), "plain unbound session may switch BOT");
      eq(sessionOf(loose.sessionUid).botId, botOther.botId, "plain session switched BOT");
      assertOwnership("after switchSessionBot guards");

      // (d) unclaim: releases the active seat binding (and leader_session_uid), then the session is plain.
      const unclaimedLeader = expectOk(engine.unclaimSessionFromProject(sessLeader.sessionUid, "owner"), "unclaim leader seat session");
      eq(unclaimedLeader.projectId, null, "unclaimed session project cleared");
      eq(unclaimedLeader.streamId, null, "unclaimed session stream cleared");
      eq(membershipOf(projA.key, leaderMem.membershipId).sessionUid, null, "leader seat releases its session on unclaim");
      eq(membershipOf(projA.key, leaderMem.membershipId).status, "active", "leader seat itself stays active");
      eq(q("SELECT leader_session_uid FROM sf_streams WHERE stream_id = ?", streamA1.streamId)[0].leader_session_uid, null,
        "sf_streams.leader_session_uid mirror cleared with the seat release");
      assertOwnership("after unclaim of leader seat session");
      const sessLeader2 = newSession("o10-leader-2", botLeader.botId, null, null, "O10 Leader 新会话");
      expectOk(engine.bindMembershipSession(leaderMem.membershipId, sessLeader2.sessionUid, "owner"), "rebind released leader seat");
      eq(q("SELECT leader_session_uid FROM sf_streams WHERE stream_id = ?", streamA1.streamId)[0].leader_session_uid, sessLeader2.sessionUid,
        "leader_session_uid restored on valid rebind");
      assertOwnership("after leader rebind");

      const unclaimedWorker = expectOk(engine.unclaimSessionFromProject(workerAlt.sessionUid, "owner"), "unclaim worker seat session");
      eq(unclaimedWorker.projectId, null, "worker unclaimed session project cleared");
      eq(membershipOf(projA.key, workerMem.membershipId).sessionUid, null, "worker seat releases its session on unclaim");
      deep(expectOk(engine.findMembershipsBySessionUid(workerAlt.sessionUid), "memberships by session"), [],
        "no active seat still references the unclaimed session");
      assertOwnership("after unclaim of worker seat session");
      // After the seat release the session is a plain session again and can be claimed elsewhere.
      expectOk(engine.claimSessionToProject(workerAlt.sessionUid, projB.projectId, streamB1.streamId, "owner"),
        "released session can be claimed as a plain session");
      eq(sessionOf(workerAlt.sessionUid).projectId, projB.projectId, "released session now belongs to project B");
      assertOwnership("after re-claim of released session");

      expectOk(engine.unclaimSessionFromProject(loose.sessionUid, "owner"), "plain session unclaim still works");
      eq(sessionOf(loose.sessionUid).projectId, null, "plain session unclaimed");
      assertOwnership("end of T1");
      eq(ownershipViolations().length, 0, "no active membership ever points at a mismatched session");
    } finally {
      handle.dispose();
      safeRm(dir);
    }
  });

  // ── T2: O-9 multi-delivery KR lifecycle ───────────────────────────────────────────────
  await test("T2. O-9 multi-delivery KR: reject one keeps siblings pending_acceptance; last reject → rework; withdraw/role/cross-project guards", async () => {
    const dir = makeTempDir("kr");
    const host = createMockHost();
    const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
    try {
      const { engine } = handle;
      const ownerHuman = { actorId: "owner", actorKind: "human", humanApprovalVerified: true };
      const mkBot = (name) => expectOk(engine.createBot({ name }, "owner"), `createBot ${name}`);
      const botPm = mkBot("O10-KR-PM");
      const botLeader = mkBot("O10-KR-Leader");
      const botWorker = mkBot("O10-KR-Worker");
      const proj = expectOk(engine.createProject({ name: "O10-KR", type: "code" }, "owner"), "create proj");
      const projOther = expectOk(engine.createProject({ name: "O10-KR-OTHER", type: "code" }, "owner"), "create other proj");
      const stream = expectOk(engine.createStream({ projectKey: proj.key, name: "O10-KR-Stream", actorId: "owner" }), "create stream");
      const newSession = (sessionId, botId, streamId, title) =>
        expectOk(engine.upsertSession({
          host: "dsh", sessionId, botId, projectId: proj.projectId, streamId, title, status: "active", skipAutoMatch: true,
        }), `upsert ${sessionId}`);
      const provision = (botId, role, streamId, session) => expectOk(engine.provisionProjectRole({
        projectKey: proj.key, botId, role, ...(streamId ? { streamId } : {}),
        sessionUid: session.sessionUid, sessionTitle: session.title, assignedBy: "owner",
      }), `provision ${role}`);
      provision(botPm.botId, "pm", null, newSession("o10-kr-pm-sess", botPm.botId, null, "O10 KR PM 会话"));
      provision(botLeader.botId, "leader", stream.streamId, newSession("o10-kr-leader-sess", botLeader.botId, stream.streamId, "O10 KR Leader 会话"));
      provision(botWorker.botId, "worker", stream.streamId, newSession("o10-kr-worker-sess", botWorker.botId, stream.streamId, "O10 KR Worker 会话"));

      const mkKr = (title, over = {}) => expectOk(engine.createKeyResult({
        projectKey: proj.key, title,
        deliverable: "O10 多交付回归交付物", visibleOutcome: "O10 多交付回归可见成果",
        acceptance: "Owner 逐份人工核验", requiredKinds: ["link"],
        actorId: "owner", humanApprovalVerified: true, ...over,
      }), `createKeyResult ${title}`);
      const submitLink = (krId, target, note = "") => expectOk(engine.submitKeyResultDelivery({
        projectKey: proj.key, krId, kind: "link", target, note, actorId: "owner", humanApprovalVerified: true,
      }), `submit ${target}`);
      const krState = (krId) => expectOk(engine.getKeyResult(krId), `getKeyResult ${krId}`).lifecycle;
      const dlState = (deliveryId) => expectOk(engine.getKeyResultDelivery(deliveryId), `getKeyResultDelivery ${deliveryId}`).lifecycle;

      // 1) Reject one of two pending deliveries → sibling stays acceptable.
      const krMulti = mkKr("O10 多交付·退回一条仍可验收");
      const a1 = submitLink(krMulti.krId, "https://example.com/o10-multi-a1").delivery;
      const a2 = submitLink(krMulti.krId, "https://example.com/o10-multi-a2").delivery;
      eq(krState(krMulti.krId), "pending_acceptance", "two pending deliveries put the KR in pending_acceptance");

      // cross-project reject is rejected before any write (KR_NOT_FOUND)
      expectErr(engine.rejectKeyResultDelivery({ krId: krMulti.krId, deliveryId: a1.deliveryId, projectKey: projOther.key, ...ownerHuman }),
        "KR_NOT_FOUND", "cross-project reject must not see the KR");
      eq(krState(krMulti.krId), "pending_acceptance", "cross-project reject leaves KR state");
      eq(dlState(a1.deliveryId), "submitted", "cross-project reject leaves the delivery pending");
      // cross-role: bots (even the project PM) cannot reject through the human gate.
      expectErr(engine.rejectKeyResultDelivery({ krId: krMulti.krId, deliveryId: a1.deliveryId, projectKey: proj.key, actorId: botPm.botId, actorKind: "bot" }),
        "HUMAN_GATE_REQUIRED", "PM bot cannot reject a delivery (human gate)");
      eq(dlState(a1.deliveryId), "submitted", "denied bot reject leaves the delivery pending");
      eq(krState(krMulti.krId), "pending_acceptance", "denied bot reject leaves KR state");

      const rej1 = expectOk(engine.rejectKeyResultDelivery({
        krId: krMulti.krId, deliveryId: a1.deliveryId, projectKey: proj.key, note: "退回第一条", ...ownerHuman,
      }), "owner rejects a1");
      eq(rej1.delivery.lifecycle, "rejected", "rejected delivery is marked rejected");
      eq(rej1.keyResult.lifecycle, "pending_acceptance", "sibling submitted delivery keeps the KR pending_acceptance (NOT rework)");
      eq(krState(krMulti.krId), "pending_acceptance", "KR readable state stays pending_acceptance");
      eq(dlState(a2.deliveryId), "submitted", "sibling delivery untouched");
      // duplicate reject of the same delivery is refused and changes nothing
      expectErr(engine.rejectKeyResultDelivery({ krId: krMulti.krId, deliveryId: a1.deliveryId, projectKey: proj.key, ...ownerHuman }),
        "DELIVERY_NOT_PENDING", "duplicate reject of an already rejected delivery");
      eq(krState(krMulti.krId), "pending_acceptance", "duplicate reject leaves KR state");
      eq(dlState(a2.deliveryId), "submitted", "duplicate reject leaves sibling pending");
      // the still-pending sibling can now be accepted → achieved
      const accA2 = expectOk(engine.acceptKeyResultDelivery({
        krId: krMulti.krId, deliveryId: a2.deliveryId, projectKey: proj.key, note: "验收第二条", ...ownerHuman,
      }), "accept a2 after sibling reject");
      eq(accA2.achieved, true, "remaining pending delivery can still be accepted");
      eq(accA2.delivery.lifecycle, "accepted");
      eq(accA2.keyResult.lifecycle, "achieved");
      const histMulti = expectOk(engine.listKeyResultDeliveries(krMulti.krId), "multi history");
      eq(histMulti.find((d) => d.deliveryId === a1.deliveryId).lifecycle, "rejected", "rejected row retained in history");
      eq(histMulti.find((d) => d.deliveryId === a2.deliveryId).lifecycle, "accepted", "accepted sibling in history");

      // 2) Reject every pending delivery → rework only when the last submitted one is gone.
      const krAll = mkKr("O10 多交付·全部退回才 rework");
      const b1 = submitLink(krAll.krId, "https://example.com/o10-all-b1").delivery;
      const b2 = submitLink(krAll.krId, "https://example.com/o10-all-b2").delivery;
      const rejB1 = expectOk(engine.rejectKeyResultDelivery({ krId: krAll.krId, deliveryId: b1.deliveryId, projectKey: proj.key, ...ownerHuman }), "reject b1");
      eq(rejB1.keyResult.lifecycle, "pending_acceptance", "first of two rejections keeps pending_acceptance");
      const rejB2 = expectOk(engine.rejectKeyResultDelivery({ krId: krAll.krId, deliveryId: b2.deliveryId, projectKey: proj.key, ...ownerHuman }), "reject b2");
      eq(rejB2.keyResult.lifecycle, "rework", "rejecting the last submitted delivery moves the KR to rework");
      eq(krState(krAll.krId), "rework");
      const b3 = submitLink(krAll.krId, "https://example.com/o10-all-b3");
      eq(b3.keyResult.lifecycle, "pending_acceptance", "resubmission after rework returns to pending_acceptance");
      const accB3 = expectOk(engine.acceptKeyResultDelivery({ krId: krAll.krId, deliveryId: b3.delivery.deliveryId, projectKey: proj.key, ...ownerHuman }), "accept b3");
      eq(accB3.achieved, true, "resubmitted delivery after full reject is acceptable");

      // 3) Withdraw one of several pending deliveries keeps pending_acceptance; last withdraw → active.
      const krW = mkKr("O10 多交付·撤回");
      const w1 = submitLink(krW.krId, "https://example.com/o10-wd-w1").delivery;
      const w2 = submitLink(krW.krId, "https://example.com/o10-wd-w2").delivery;
      const wd1 = expectOk(engine.withdrawKeyResultDelivery({
        deliveryId: w1.deliveryId, krId: krW.krId, actorId: "owner", actorKind: "human", humanApprovalVerified: true,
      }), "owner withdraws w1");
      eq(wd1.delivery.lifecycle, "withdrawn");
      eq(wd1.keyResult.lifecycle, "pending_acceptance", "withdrawing one of two pending deliveries leaves the KR pending_acceptance");
      // cross-role: another bot cannot withdraw a human-submitted sibling
      expectErr(engine.withdrawKeyResultDelivery({ deliveryId: w2.deliveryId, krId: krW.krId, actorId: botLeader.botId, actorKind: "bot" }),
        "POLICY_DENIED", "non-submitter bot cannot withdraw a sibling delivery");
      eq(dlState(w2.deliveryId), "submitted", "denied withdraw leaves the sibling pending");
      const wd2 = expectOk(engine.withdrawKeyResultDelivery({
        deliveryId: w2.deliveryId, krId: krW.krId, actorId: "owner", actorKind: "human", humanApprovalVerified: true,
      }), "owner withdraws w2");
      eq(wd2.keyResult.lifecycle, "active", "withdrawing the last pending delivery returns the KR to active");
      const w3 = submitLink(krW.krId, "https://example.com/o10-wd-w3");
      const accW3 = expectOk(engine.acceptKeyResultDelivery({ krId: krW.krId, deliveryId: w3.delivery.deliveryId, projectKey: proj.key, ...ownerHuman }), "accept w3");
      eq(accW3.achieved, true, "resubmitted delivery after withdraw is acceptable");
      const histW = expectOk(engine.listKeyResultDeliveries(krW.krId), "withdraw history");
      eq(histW.find((d) => d.deliveryId === w1.deliveryId).lifecycle, "withdrawn");
      eq(histW.find((d) => d.deliveryId === w2.deliveryId).lifecycle, "withdrawn");

      // 4) Cross-role submit matrix on a stream-scoped KR is unchanged by the multi-delivery fix.
      const krRole = mkKr("O10 多交付·跨角色提交", { streamId: stream.streamId });
      const workerTry = engine.submitKeyResultDelivery({
        projectKey: proj.key, krId: krRole.krId, kind: "link", target: "https://example.com/o10-role-worker",
        actorId: botWorker.botId, actorKind: "bot",
      });
      expectErr(workerTry, "ROLE_PERMISSION_DENIED", "worker cannot submit evidence for a stream KR");
      const leaderOk = expectOk(engine.submitKeyResultDelivery({
        projectKey: proj.key, krId: krRole.krId, kind: "link", target: "https://example.com/o10-role-leader",
        actorId: botLeader.botId, actorKind: "bot",
      }), "stream leader can submit evidence");
      eq(leaderOk.delivery.submittedById, botLeader.botId);
      const pmOk = expectOk(engine.submitKeyResultDelivery({
        projectKey: proj.key, krId: krRole.krId, kind: "link", target: "https://example.com/o10-role-pm",
        actorId: botPm.botId, actorKind: "bot",
      }), "PM can submit evidence for any KR in the project");
      eq(pmOk.keyResult.lifecycle, "pending_acceptance");
    } finally {
      handle.dispose();
      safeRm(dir);
    }
  });

  // ── T3: O-21 attention repeated dismiss idempotency ───────────────────────────────────
  await test("T3. O-21 attention: repeated dismiss on ONE item is idempotent; distinct dismissals still reach digest/silent; ack resets", async () => {
    const dir = makeTempDir("attention");
    const host = createMockHost();
    const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
    try {
      const { engine } = handle;
      const db = engine.storage.controlDb;
      const topic = "o10-repeat-dismiss-topic";
      let seq = 0;
      const enqueue = () => expectOk(engine.enqueueAttentionNotification({
        kind: "alert", targetKind: "human", targetId: "channel:o10-attention", sourceKind: "bot", sourceId: "o10-bot",
        reason: `O10 重复忽略阈值 #${++seq}`, dedupKey: `o10-attn-dedup-${seq}`, topicKey: topic,
      }), `enqueue attention ${seq}`);
      const stateRow = () => db.prepare(
        "SELECT consecutive_dismissals, downgrade_level FROM sf_attention_states WHERE target_kind = 'human' AND target_id = 'channel:o10-attention' AND topic_key = ?",
      ).get(topic);

      const first = enqueue();
      eq(first.item.deliveryMode, "immediate", "fresh topic starts immediate");
      eq(first.item.status, "open");
      const firstId = first.item.attentionId;
      eq(expectOk(engine.dismissAttentionItem(firstId, "owner"), "dismiss first once").downgradeLevel, 0, "first dismissal keeps level 0");
      // The reported bug: clicking dismiss on the SAME row 3 more times (4 total) used to push the
      // shared topic to level 2 (silent) and suppress every later alert.
      for (let i = 0; i < 5; i += 1) {
        const again = expectOk(engine.dismissAttentionItem(firstId, "owner"), `duplicate dismiss #${i + 2}`);
        eq(again.downgradeLevel, 0, `duplicate dismiss #${i + 2} must stay at level 0`);
        eq(again.item.status, "dismissed");
      }
      const stAfterRepeats = stateRow();
      eq(Number(stAfterRepeats.consecutive_dismissals), 1, "repeated dismiss of the SAME item counts as exactly one dismissal");
      eq(Number(stAfterRepeats.downgrade_level), 0, "no silent threshold from duplicate dismiss clicks");

      // A subsequent distinct item is still immediate (the false silence did not happen).
      const second = enqueue();
      eq(second.downgradeLevel, 0, "new item after duplicate dismisses is not downgraded");
      eq(second.item.deliveryMode, "immediate", "new item remains immediate");
      eq(second.item.status, "open");
      // distinct dismissal #2 → digest
      eq(expectOk(engine.dismissAttentionItem(second.item.attentionId, "owner"), "dismiss second distinct item").downgradeLevel, 1,
        "second distinct dismissal reaches level 1");
      const third = enqueue();
      eq(third.downgradeLevel, 1, "third item sees level 1");
      eq(third.item.deliveryMode, "digest", "2 distinct dismissals downgrade new items to digest");
      eq(expectOk(engine.dismissAttentionItem(third.item.attentionId, "owner"), "dismiss third distinct item").downgradeLevel, 1,
        "third distinct dismissal stays level 1");
      // distinct dismissal #4 → silent/suppressed
      const fourth = enqueue();
      eq(expectOk(engine.dismissAttentionItem(fourth.item.attentionId, "owner"), "dismiss fourth distinct item").downgradeLevel, 2,
        "fourth distinct dismissal reaches level 2");
      const fifth = enqueue();
      eq(fifth.downgradeLevel, 2, "next item sees level 2");
      eq(fifth.item.deliveryMode, "silent", "4 distinct dismissals downgrade new items to silent");
      eq(fifth.item.status, "suppressed", "4 distinct dismissals suppress new items");
      // Duplicate dismisses at level 2 are also idempotent.
      expectOk(engine.dismissAttentionItem(fifth.item.attentionId, "owner"), "dismiss fifth once");
      const afterFifthCount = Number(stateRow().consecutive_dismissals);
      eq(afterFifthCount, 5, "one fresh dismissal increments the streak once");
      for (let i = 0; i < 3; i += 1) expectOk(engine.dismissAttentionItem(fifth.item.attentionId, "owner"), "duplicate dismiss at level 2");
      eq(Number(stateRow().consecutive_dismissals), 5, "duplicate dismisses at level 2 never inflate the counter");

      // ack resets the streak and restores immediate delivery
      const ack = expectOk(engine.ackAttentionItem(fifth.item.attentionId, "owner"), "ack resets streak");
      eq(ack.downgradeLevel, 0, "ack returns downgrade level 0");
      eq(Number(stateRow().consecutive_dismissals), 0, "ack resets consecutive_dismissals to 0");
      const sixth = enqueue();
      eq(sixth.downgradeLevel, 0, "after ack new items start from level 0 again");
      eq(sixth.item.deliveryMode, "immediate");
      eq(sixth.item.status, "open");
    } finally {
      handle.dispose();
      safeRm(dir);
    }
  });

  // ── T4: O-21 companion previousId CAS + savedRecordId replay ──────────────────────────
  await test("T4. O-21 companion: previousId CAS inside commitTurn, stale/missing/new-thread rejects, idempotent replay + savedRecordId retained", async () => {
    const dir = makeTempDir("companion-cas");
    const dbPath = join(dir, "companion-control.sqlite");
    const db = openSqlite(dbPath);
    try {
      const store = new CompanionStore(db);
      const reply = (text) => ({ text, model: "o10/model", sources: [] });
      const t1 = store.commitTurn({ requestId: "o10-cas-1", text: "第一轮", reply: reply("答复一") });
      eq(t1.thread.id.length > 0, true);
      eq(t1.assistant.savedRecordId, undefined, "no record linked yet");
      const saved = store.saveRecord({ kind: "memory", text: "O10 已保存记录", messageId: t1.assistant.id });
      eq(saved.messageId, t1.assistant.id);
      // replayTurn / commitTurn replay use the same projection as messages(): savedRecordId survives.
      eq(store.replayTurn({ requestId: "o10-cas-1", text: "第一轮" }).assistant.savedRecordId, saved.id,
        "replayTurn keeps savedRecordId after a record is confirmed for the assistant message");
      eq(store.commitTurn({ requestId: "o10-cas-1", text: "第一轮", reply: reply("答复一") }).assistant.savedRecordId, saved.id,
        "idempotent commitTurn replay keeps savedRecordId");
      eq(store.getMessage(t1.assistant.id).savedRecordId, saved.id);

      const t2 = store.commitTurn({
        requestId: "o10-cas-2", text: "第二轮", threadId: t1.thread.id, previousId: t1.assistant.id, reply: reply("答复二"),
      });
      eq(t2.assistant.threadId, t1.thread.id, "valid previousId chain appends to the same thread");
      const countAfterT2 = store.messages(t1.thread.id, { limit: 100 }).length;
      eq(countAfterT2, 4, "two turns = four messages");

      // STALE previousId: another writer already advanced the thread → CAS must reject.
      assert.throws(() => store.commitTurn({
        requestId: "o10-cas-stale", text: "过期续写", threadId: t1.thread.id, previousId: t1.assistant.id, reply: reply("X"),
      }), { code: "CONFLICT" }, "stale previousId must raise CONFLICT inside commitTurn");
      eq(store.messages(t1.thread.id, { limit: 100 }).length, 4, "stale commit wrote no user/assistant rows");
      eq(store.replayTurn({ requestId: "o10-cas-stale", text: "过期续写", threadId: t1.thread.id, previousId: t1.assistant.id }), null,
        "stale commit left no replayable turn");
      // MISSING previousId on a non-empty thread → CONFLICT, no rows.
      assert.throws(() => store.commitTurn({
        requestId: "o10-cas-missing", text: "缺少前序", threadId: t1.thread.id, reply: reply("X"),
      }), { code: "CONFLICT" }, "missing previousId on a non-empty thread must raise CONFLICT");
      // A NEW thread may not carry a previousId.
      assert.throws(() => store.commitTurn({
        requestId: "o10-cas-newthread", text: "新对话", previousId: t1.assistant.id, reply: reply("X"),
      }), { code: "CONFLICT" }, "new thread with previousId must raise CONFLICT");
      eq(store.threads().length, 1, "rejected commits created no extra thread");
      eq(store.messages(t1.thread.id, { limit: 100 }).length, 4, "rejected commits wrote no messages");
      eq(store.replayTurn({ requestId: "o10-cas-missing", text: "缺少前序", threadId: t1.thread.id }), null);

      // Valid chain continues; replay of an old request remains idempotent even after the thread advanced.
      const t3 = store.commitTurn({
        requestId: "o10-cas-3", text: "第三轮", threadId: t1.thread.id, previousId: t2.assistant.id, reply: reply("答复三"),
      });
      eq(store.messages(t1.thread.id, { limit: 100 }).length, 6, "valid third turn appended");
      const replayT2 = store.commitTurn({
        requestId: "o10-cas-2", text: "第二轮", threadId: t1.thread.id, previousId: t1.assistant.id, reply: reply("答复二"),
      });
      eq(replayT2.assistant.id, t2.assistant.id, "idempotent replay of an older turn still returns the held turn (no false stale conflict)");
      eq(store.messages(t1.thread.id, { limit: 100 }).length, 6, "replay wrote nothing");
      // Same requestId with a changed previousId is still a request-hash conflict.
      assert.throws(() => store.commitTurn({
        requestId: "o10-cas-2", text: "第二轮", threadId: t1.thread.id, previousId: t2.assistant.id, reply: reply("答复二"),
      }), { code: "CONFLICT" }, "same requestId reused with a different previousId is refused");
      // The latest previousId must be the newest message, not an arbitrary message in the thread.
      assert.throws(() => store.commitTurn({
        requestId: "o10-cas-notlatest", text: "非最新前序", threadId: t1.thread.id, previousId: t2.assistant.id, reply: reply("X"),
      }), { code: "CONFLICT" }, "previousId that is not the newest message is refused");
      const t4 = store.commitTurn({
        requestId: "o10-cas-4", text: "第四轮", threadId: t1.thread.id, previousId: t3.assistant.id, reply: reply("答复四"),
      });
      eq(t4.user.threadId, t1.thread.id);
      eq(store.messages(t1.thread.id, { limit: 100 }).length, 8, "fourth valid turn appended");
      // A record linked to an older assistant message also replays with its savedRecordId.
      eq(store.replayTurn({ requestId: "o10-cas-1", text: "第一轮" }).assistant.savedRecordId, saved.id,
        "old replay still carries savedRecordId after later turns");
    } finally {
      db.close();
      safeRm(dir);
    }
  });

  // ── T5: O-21 companion concurrent previousId race across two SQLite writers ────────────
  await test("T5. O-21 companion concurrency: two writers racing the same previousId → exactly one commit wins, loser CONFLICT, no orphan rows", async () => {
    const dir = makeTempDir("companion-race");
    const file = join(dir, "companion-race.sqlite");
    const mainDb = openSqlite(file);
    try {
      const store = new CompanionStore(mainDb);
      const reply = (text) => ({ text, model: "o10/model", sources: [] });
      const base = store.commitTurn({ requestId: "o10-race-base", text: "基线", reply: reply("基线答复") });
      const barrier = new SharedArrayBuffer(4);
      const [ra, rb] = await Promise.all([
        raceWriteTurn(file, barrier, {
          threadId: base.thread.id, previousId: base.assistant.id, requestId: "o10-race-a",
          text: "并发甲", reply: reply("并发答复甲"),
        }),
        raceWriteTurn(file, barrier, {
          threadId: base.thread.id, previousId: base.assistant.id, requestId: "o10-race-b",
          text: "并发乙", reply: reply("并发答复乙"),
        }),
      ]);
      const winners = [ra, rb].filter((r) => r.ok === true);
      const losers = [ra, rb].filter((r) => r.ok === false);
      eq(winners.length, 1, `exactly one concurrent writer must win the previousId CAS: ${JSON.stringify([ra, rb])}`);
      eq(losers.length, 1, "the other concurrent writer must fail");
      eq(losers[0].code, "CONFLICT", "losing concurrent writer gets CONFLICT (stale previousId)");
      const messages = store.messages(base.thread.id, { limit: 100 });
      eq(messages.length, 4, "baseline turn + exactly one winning turn = 4 messages (no orphan user row from the loser)");
      eq(store.threads().length, 1, "no extra thread was created by the race");
      const winnerId = winners[0].assistantId;
      eq(messages.at(-1).id, winnerId, "the winner's assistant message is the newest message");
      const loserRequestId = ra.ok === false ? "o10-race-a" : "o10-race-b";
      const loserText = ra.ok === false ? "并发甲" : "并发乙";
      eq(store.replayTurn({ requestId: loserRequestId, text: loserText, threadId: base.thread.id, previousId: base.assistant.id }), null,
        "the losing concurrent request left no replayable turn");
      const winnerRequestId = ra.ok === true ? "o10-race-a" : "o10-race-b";
      const winnerText = ra.ok === true ? "并发甲" : "并发乙";
      const replayWinner = store.replayTurn({ requestId: winnerRequestId, text: winnerText, threadId: base.thread.id, previousId: base.assistant.id });
      ok(replayWinner && replayWinner.assistant.id === winnerId, "the winning concurrent turn is replayable");
      eq(Number(mainDb.prepare("SELECT count(*) AS n FROM sf_companion_messages WHERE thread_id = ?").get(base.thread.id).n), 4);
      eq(mainDb.prepare("SELECT count(*) AS n FROM sf_companion_messages WHERE request_id = ?").get(loserRequestId).n, 0,
        "loser request_id wrote zero rows");
    } finally {
      mainDb.close();
      safeRm(dir);
    }
  });

  // ── M6: mutation self-proof (isolated copies; source/bundle revert → red) ───────────────
  if (process.env.O10_SELF_TEST === "1" && ONLY_TESTS.length === 0) {
    await test("M6. Mutation self-proof: reverting any single O-10 fix in an isolated copy turns its suite red (control green)", async () => {
      const mutRoot = makeTempDir("mutation");
      try {
        const runCopy = (label, mutation, only) => {
          const dir = join(mutRoot, label);
          mkdirSync(join(dir, "scripts"), { recursive: true });
          cpSync(join(PLUGIN_DIR, "src"), join(dir, "src"), { recursive: true });
          cpSync(join(PLUGIN_DIR, "lib"), join(dir, "lib"), { recursive: true });
          copyFileSync(join(PLUGIN_DIR, "package.json"), join(dir, "package.json"));
          copyFileSync(join(PLUGIN_DIR, "scripts", "toolchain.mjs"), join(dir, "scripts", "toolchain.mjs"));
          copyFileSync(join(PLUGIN_DIR, "scripts", "verify-o10-governance-integrity.mjs"), join(dir, "scripts", "verify-o10-governance-integrity.mjs"));
          if (mutation) {
            const fp = join(dir, mutation.file);
            let text = readFileSync(fp, "utf8").replace(/\r\n/g, "\n");
            assert.ok(text.includes(mutation.from), `${label}: mutation anchor missing in ${mutation.file}: ${mutation.from.slice(0, 90)}`);
            const next = text.replace(mutation.from, mutation.to);
            assert.notEqual(next, text, `${label}: mutation must change ${mutation.file}`);
            writeFileSync(fp, next, "utf8");
          }
          return spawnSync(process.execPath, [join(dir, "scripts", "verify-o10-governance-integrity.mjs")], {
            cwd: dir,
            env: { ...process.env, SF_ONLY_TESTS: only, O10_SELF_TEST: "" },
            encoding: "utf8",
            timeout: 180_000,
          });
        };

        // Unmutated control copy must stay green (proves the copied judge is not a no-op).
        const control = runCopy("control", null, "T1,T2,T3,T4,T5");
        assert.equal(control.status, 0, `control copy must pass T1-T5: ${String(control.stderr ?? "").slice(-2000)}\n${String(control.stdout ?? "").slice(-1200)}`);

        const mutations = [
          {
            label: "m1-bind-cross-bot-allowed",
            only: "T1",
            file: "lib/index.js",
            from: "if (String(sess.bot_id) !== memberBotId) throw new Error(",
            to: "if (false) throw new Error(",
          },
          {
            label: "m2-unclaim-leaves-seat-bound",
            only: "T1",
            file: "lib/index.js",
            from: "SET session_uid = NULL, updated_at = ? WHERE session_uid = ? AND status = 'active'",
            to: "SET session_uid = session_uid, updated_at = ? WHERE session_uid = ? AND status = 'active'",
          },
          {
            label: "m3-claim-ignores-seat",
            only: "T1",
            file: "lib/index.js",
            from: "for (const seat of seatBound) {",
            to: "for (const seat of []) {",
          },
          {
            label: "m4-switchbot-ignores-seat",
            only: "T1",
            file: "lib/index.js",
            from: "if (seat && String(seat.bot_id) !== botId) throw new Error(",
            to: "if (false) throw new Error(",
          },
          {
            label: "m5-reject-delivery-always-rework",
            only: "T2",
            file: "lib/index.js",
            from: "if (Number(remaining?.n ?? 0) === 0) this.db.prepare(\"UPDATE sf_project_key_results SET lifecycle = 'rework', updated_at = ? WHERE kr_id = ?\").run(now, kr.krId);",
            to: "if (true) this.db.prepare(\"UPDATE sf_project_key_results SET lifecycle = 'rework', updated_at = ? WHERE kr_id = ?\").run(now, kr.krId);",
          },
          {
            label: "m6-dismiss-always-increments",
            only: "T3",
            file: "lib/index.js",
            from: "if (!wasDismissed) {",
            to: "if (true) {",
          },
          {
            label: "m7-companion-no-previousid-cas",
            only: "T4",
            file: "src/storage/companion-store.ts",
            from: "if (input.previousId !== latestId) {",
            to: "if (false) {",
          },
          {
            label: "m8-companion-replay-drops-savedrecord",
            only: "T4",
            file: "src/storage/companion-store.ts",
            from: "this.db.prepare(messageQuery + \" WHERE m.request_id=? ORDER BY m.seq\")",
            to: "this.db.prepare(\"SELECT * FROM sf_companion_messages WHERE request_id=? ORDER BY seq\")",
          },
        ];
        for (const mutation of mutations) {
          const res = runCopy(mutation.label, mutation, mutation.only);
          const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
          assert.notEqual(res.status, 0, `${mutation.label}: mutated copy MUST fail (${mutation.only})`);
          assert.match(out, new RegExp(`${mutation.only}\\.`), `${mutation.label}: expected ${mutation.only} to report a failed assertion`);
          assert.match(out, /AssertionError|✗/, `${mutation.label}: expected a concrete assertion failure`);
          assertionCount += 1;
        }
      } finally {
        safeRm(mutRoot);
      }
    });
  }

  const failures = results.filter((r) => !r.ok);
  if (failures.length > 0) {
    console.error(`\n[verify-o10-governance-integrity] ${results.length - failures.length}/${results.length} PASS, ${failures.length} FAILED`);
    for (const f of failures) console.error(`  - ${f.name}: ${f.err instanceof Error ? f.err.message : String(f.err)}`);
    process.exit(1);
  }
  console.log(`\n[verify-o10-governance-integrity] node=${process.version} tests=${results.length}/${results.length} assertions=${assertionCount} PASS`);
}
