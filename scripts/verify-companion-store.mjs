#!/usr/bin/env node
/** Built-artifact storage invariants on Node 24+, using only disposable directories. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { PLUGIN_DIR } from "./toolchain.mjs";

// The race writers run in worker threads. Never load the full host bundle in a worker: its
// corpus-worker channel keeps the thread alive and the main thread would wait forever for the
// worker's `exit` event. The small test-exports artifact carries only the storage primitives.
const { CompanionStore, openSqlite, SqliteStorage } = isMainThread
  ? await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href)
  : await import(pathToFileURL(join(PLUGIN_DIR, "lib", "test-exports.js")).href);

const ask = { text: "请检查灯塔计划", requestId: "key-1" };
const reply = {
  text: "示例答复", model: "provider/model",
  sources: [{ kind: "project", id: "p1", title: "测试项目", excerpt: "项目尚未启动" }],
  proposal: { kind: "commitment", text: "检查计划", dueAt: "2021-05-01" },
};

function isolatedReadTests(store, db) {
  const changes = () => db.prepare("SELECT total_changes() AS n").get().n;
  const before = changes();
  store.profile();
  store.threads({ q: "%" });
  store.getThread("absent");
  store.messages("absent");
  store.getMessage("absent");
  store.replayTurn({ requestId: "absent", text: "hello" });
  store.records();
  store.recall("计划");
  store.dueCommitments(2);
  store.history("absent");
  store.exportArchive();
  assert.equal(changes(), before, "no write on owner reads");
}

/**
 * Overview decision counts on a disposable DB: true pending backlog (all undecided proposals, not just the
 * ready window), cumulative processed (adopted + rejected), and backward compatibility of the old fields.
 * Fixture deliberately includes proposed rows in every ready_state and pending approvals in every ready_state,
 * plus admitted/published/approved (adopted), rejected (negative), and withdrawn/expired (must be ignored).
 */
function overviewDecisionCountTests(base) {
  const dataDir = join(base, "overview-counts");
  const storage = SqliteStorage.open({ dataDir });
  try {
    const empty = storage.getOverviewCounts().counts;
    assert.equal(empty.readyDecisions, 0, "empty DB readyDecisions");
    assert.equal(empty.brewingDecisions, 0, "empty DB brewingDecisions");
    assert.equal(empty.pendingDecisions, 0, "empty DB pendingDecisions");
    assert.equal(empty.processedDecisions, 0, "empty DB processedDecisions");
    assert.equal(empty.adoptedDecisions, 0, "empty DB adoptedDecisions");
    assert.equal(empty.rejectedDecisions, 0, "empty DB rejectedDecisions");

    const insertAdmission = storage.memoryDb.prepare(
      `INSERT INTO mem_admissions
         (proposal_id, scope_id, kind, title, body, content_hash, status, ready_state, proposed_by, proposed_at)
       VALUES (?, 'scope-overview-counts', 'lesson', ?, ?, ?, ?, ?, 'verify-test', '2026-12-16T00:00:00.000Z')`,
    );
    let seq = 0;
    const addAdmission = (status, readyState) => {
      seq += 1;
      const hex = seq.toString(16).padStart(64, "0");
      insertAdmission.run(`adm_count_${seq}`, `待办口径测试 ${seq}`, `临时库测试正文 ${seq}`, hex, status, readyState);
    };
    for (let i = 0; i < 3; i += 1) addAdmission("proposed", "ready");
    for (let i = 0; i < 4; i += 1) addAdmission("proposed", "brewing");
    addAdmission("proposed", "decided");
    addAdmission("proposed", "archived");
    addAdmission("admitted", "decided");
    for (let i = 0; i < 2; i += 1) addAdmission("published", "decided");
    for (let i = 0; i < 2; i += 1) addAdmission("rejected", "decided");
    addAdmission("withdrawn", "archived");

    const insertApproval = storage.controlDb.prepare(
      `INSERT INTO sf_approvals
         (approval_id, subject_kind, subject_id, requested_by, requested_at, status, ready_state)
       VALUES (?, 'ops', ?, 'verify-test', '2026-12-16T00:00:00.000Z', ?, ?)`,
    );
    let approvalSeq = 0;
    const addApproval = (status, readyState) => {
      approvalSeq += 1;
      insertApproval.run(`apv_count_${approvalSeq}`, `subject_${approvalSeq}`, status, readyState);
    };
    for (let i = 0; i < 2; i += 1) addApproval("pending", "ready");
    for (let i = 0; i < 2; i += 1) addApproval("pending", "brewing");
    addApproval("pending", "decided");
    addApproval("pending", "archived");
    for (let i = 0; i < 4; i += 1) addApproval("approved", "decided");
    for (let i = 0; i < 2; i += 1) addApproval("rejected", "decided");
    addApproval("expired", "decided");
    addApproval("withdrawn", "decided");

    const check = (label, expected) => {
      const counts = storage.getOverviewCounts().counts;
      for (const key of ["readyDecisions", "brewingDecisions", "pendingDecisions", "processedDecisions", "adoptedDecisions", "rejectedDecisions"]) {
        assert.equal(typeof counts[key], "number", `${label}: counts.${key} must be a number`);
      }
      assert.equal(counts.readyDecisions, expected.ready, `${label}: readyDecisions = ready approvals + ready admissions`);
      assert.equal(counts.brewingDecisions, expected.brewing, `${label}: brewingDecisions keeps its legacy meaning`);
      assert.equal(counts.pendingDecisions, expected.pending, `${label}: pendingDecisions = ALL proposed admissions + ALL pending approvals`);
      assert.equal(counts.adoptedDecisions, expected.adopted, `${label}: adoptedDecisions = admitted/published + approved`);
      assert.equal(counts.rejectedDecisions, expected.rejected, `${label}: rejectedDecisions = rejected + rejected`);
      assert.equal(counts.processedDecisions, expected.adopted + expected.rejected, `${label}: processedDecisions = adopted + rejected`);
      assert.equal(counts.processedDecisions, counts.adoptedDecisions + counts.rejectedDecisions, `${label}: processed invariant`);
      return counts;
    };

    const seeded = check("seeded", { ready: 5, brewing: 6, pending: 15, adopted: 7, rejected: 4 });
    assert.equal(seeded.pendingDecisions, 15, "proposed in decided/archived + pending approvals in decided/archived must count as pending");
    assert.notEqual(seeded.pendingDecisions, seeded.readyDecisions, "pending must not collapse into the ready window");

    // Simulate an owner decision + automatic refill from brewing: pending -1, processed +1, ready stays filled.
    storage.memoryDb.prepare("UPDATE mem_admissions SET status = 'published' WHERE proposal_id = 'adm_count_1'").run();
    storage.memoryDb.prepare("UPDATE mem_admissions SET ready_state = 'ready' WHERE proposal_id = 'adm_count_4'").run();
    check("after adopt + refill", { ready: 5, brewing: 5, pending: 14, adopted: 8, rejected: 4 });

    // A rejection is also "processed": pending -1, processed +1, rejected +1.
    storage.controlDb.prepare("UPDATE sf_approvals SET status = 'rejected' WHERE approval_id = 'apv_count_1'").run();
    check("after reject", { ready: 4, brewing: 5, pending: 13, adopted: 8, rejected: 5 });
  } finally {
    storage.close();
  }
}

/**
 * R-10: model-facing recall (`includeDone=false`) must apply the same done filter on its
 * FTS5 branch as on its due/fallback branches, and revoked/superseded rows must stay gone.
 * `ownerRecall(includeDone=true)` remains the local-only path that can see completed items.
 */
function recallDoneAndConsistencyTests(base) {
  const dataDir = join(base, "done-recall");
  const storage = SqliteStorage.open({ dataDir });
  try {
    const store = new CompanionStore(storage.controlDb);
    assert.deepEqual(store.recall("灯塔交付终章"), [], "allowContext=false denies model recall");
    const openCommit = store.saveRecord({ kind: "commitment", text: "灯塔交付终章 保持未完成" });
    const openMemory = store.saveRecord({ kind: "memory", text: "公开摘记 海底星光" });
    store.configure({ allowContext: true });

    assert.ok(store.recall("灯塔交付终章", 5).some(r => r.id === openCommit.id), "open commitment is recalled via FTS");
    const nonFtsOpen = store.recall("！？", 20);
    assert.ok(nonFtsOpen.some(r => r.id === openCommit.id), "non-FTS recall path returns the open commitment");
    assert.ok(nonFtsOpen.every(r => r.kind !== "origin" && !r.done), "non-FTS path excludes origin and completed");

    const doneCommit = store.saveRecord({ ...openCommit, done: true });
    assert.equal(doneCommit.done, true);
    assert.equal(doneCommit.version, 2);
    const ftsDone = store.recall("灯塔交付终章", 20);
    assert.equal(ftsDone.some(r => r.id === openCommit.id), false, "FTS branch must filter r.done=0 when includeDone=false");
    assert.ok(store.recall("", 20).every(r => r.id !== openCommit.id && !r.done), "empty-query fallback filters done");
    assert.ok(store.recall("！？", 20).every(r => r.id !== openCommit.id && !r.done), "non-FTS punctuation query filters done");
    assert.ok(store.recall("灯塔交付终章", 1).every(r => r.id !== openCommit.id && !r.done), "a done FTS hit is not padded back from a filtered branch");
    // Owner-local recall (includeDone=true) still finds the completed commitment; recall(false) matches recall().
    assert.ok(store.ownerRecall("灯塔交付终章", 20, true).some(r => r.id === openCommit.id && r.done === true && r.version === 2), "owner local search still sees completed commitments");
    assert.equal(store.ownerRecall("灯塔交付终章", 20, false).some(r => r.id === openCommit.id), false, "explicit includeDone=false matches recall()");
    assert.ok(store.ownerRecall("灯塔交付终章", 20).some(r => r.id === openCommit.id), "default ownerRecall keeps completed for local answers");

    const revoked = store.saveRecord({ kind: "memory", text: "已撤销暗语 航道北端" });
    assert.ok(store.recall("航道北端", 5).some(r => r.id === revoked.id), "open memory is recalled before revocation");
    store.deleteRecord(revoked.id);
    assert.equal(store.recall("航道北端", 5).some(r => r.id === revoked.id), false, "deleted record leaves FTS recall");
    assert.equal(store.recall("！？", 20).some(r => r.id === revoked.id), false, "deleted record leaves fallback recall");

    const revised = store.saveRecord({ ...openMemory, text: "公开摘记 天际星光" });
    assert.ok(store.recall("海底星光", 20).every(r => r.text !== "公开摘记 海底星光" && r.version === 2 || r.id !== openMemory.id), "superseded content/version cannot be recalled after revision");
    assert.ok(store.recall("天际星光", 20).some(r => r.id === revised.id && r.version === 2), "current version is recalled after revision");
    assert.ok(store.recall("天际星光", 20).every(r => !r.done && r.kind !== "origin"), "model recall only returns open, non-origin records");
  } finally {
    storage.close();
  }
}

// Hold two independent SQLite writers at a barrier, then race a single request.
// Production uses one handle under DirLock. This exercises the DB constraint too.
function raceWriter(file, barrier, name) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { file, barrier, name } });
    let turn;
    worker.on("message", (msg) => {
      if (msg === "ready") {
        const shared = new Int32Array(barrier);
        if (Atomics.add(shared, 0, 1) === 1) Atomics.notify(shared, 0);
      } else turn = msg;
    });
    worker.on("error", reject);
    worker.on("exit", (code) => {
      if (code !== 0 || !turn) reject(new Error("missing concurrent writer result"));
      else resolve(turn);
    });
  });
}

if (!isMainThread) {
  const db = openSqlite(workerData.file);
  try {
    const store = new CompanionStore(db);
    const state = new Int32Array(workerData.barrier);
    parentPort.postMessage("ready");
    for (let count = Atomics.load(state, 0); count < 2; count = Atomics.load(state, 0)) {
      assert.notEqual(Atomics.wait(state, 0, count, 10_000), "timed-out");
    }
    parentPort.postMessage(store.commitTurn({ ...ask, reply: { ...reply, model: workerData.name } }));
  } finally {
    db.close();
  }
} else {
  const base = mkdtempSync(join(tmpdir(), "sf-companion-store-"));
  let storage;
  try {
    const dataDir = join(base, "owner");
    storage = SqliteStorage.open({ dataDir });
    const core = storage.getMigrationHealth().control;
    assert.ok(core.ok);
    // Wave2 Y-02: the companion schema is now created by control migration 0019 (no constructor
    // DDL). It must exist after open, be empty, and never have a migration-invented identity.
    assert.ok(storage.controlDb.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sf_companion_profile'").get(),
      "sf_companion_profile must exist via the numbered control migration");
    assert.equal(Number(storage.controlDb.prepare("SELECT count(*) AS n FROM sf_companion_profile").get()?.n), 0,
      "migration creates tables only; the owner identity is minted on first CompanionStore use");
    assert.ok(storage.controlDb.prepare("SELECT 1 FROM sqlite_schema WHERE name='sf_companion_recall'").get(),
      "contentless FTS5 sf_companion_recall must be created by the migration");
    const before = await storage.runOnlineBackup({ includeCorpus: false });
    const first = new CompanionStore(storage.controlDb);
    const identity = first.profile();
    assert.equal(identity.allowContext, false);
    assert.equal(identity.quiet, false);
    assert.equal(identity.modelRef, "");
    assert.deepEqual(storage.refreshMigrationHealth().control, core);
    isolatedReadTests(first, storage.controlDb);
    assert.throws(() => first.configure({ quiet: "false" }), { code: "INVALID" });
    assert.throws(() => first.commitTurn({ ...ask, reply: { ...reply, text: "" } }), { code: "INVALID" });
    assert.throws(() => first.commitTurn({ ...ask, reply: { ...reply, sources: Array(21).fill({}) } }), { code: "INVALID" });
    assert.throws(() => first.commitTurn({ ...ask, reply: { ...reply, proposal: { kind: "theme", theme: "bad", text: "x" } } }), { code: "INVALID" });
    assert.equal(first.threads().length, 0, "failed assistant insert left no thread");
    assert.equal(first.replayTurn(ask), null);
    const barrier = new SharedArrayBuffer(4);
    const file = join(dataDir, "control.sqlite");
    const [turn, other] = await Promise.all([raceWriter(file, barrier, "a"), raceWriter(file, barrier, "b")]);
    assert.deepEqual(turn, other);
    assert.deepEqual(first.commitTurn({ ...ask, reply }), turn);
    assert.deepEqual(first.replayTurn(ask), turn);
    assert.equal(first.threads().length, 1);
    assert.deepEqual(first.records(), [], "a suggestion is not yet a record");
    assert.deepEqual(turn.assistant.sources, reply.sources);
    assert.deepEqual(turn.assistant.proposal, reply.proposal);
    assert.equal(turn.assistant.threadId, turn.thread.id);
    assert.deepEqual(first.messages(turn.thread.id), [turn.user, turn.assistant]);
    for (const changed of [{ text: "different" }, { originId: "changed" }, { previousId: "changed" }, { threadId: "changed" }]) {
      assert.throws(() => first.replayTurn({ ...ask, ...changed }), { code: "CONFLICT" });
      assert.throws(() => first.commitTurn({ ...ask, ...changed, reply }), { code: "CONFLICT" });
    }
    const next = first.commitTurn({
      threadId: turn.thread.id, previousId: turn.assistant.id, requestId: "key-2", text: "第二轮", reply,
    });
    // O-10/O-21: replay must keep savedRecordId, while a stale previousId is refused inside the
    // commit transaction (CAS) and leaves no partial user/assistant rows behind.
    const replayRecord = first.saveRecord({ kind: "memory", text: "重放保留已保存记录", messageId: next.assistant.id });
    assert.equal(first.replayTurn({ threadId: turn.thread.id, previousId: turn.assistant.id, requestId: "key-2", text: "第二轮" }).assistant.savedRecordId, replayRecord.id);
    assert.equal(first.commitTurn({ threadId: turn.thread.id, previousId: turn.assistant.id, requestId: "key-2", text: "第二轮", reply }).assistant.savedRecordId, replayRecord.id);
    assert.throws(
      () => first.commitTurn({ threadId: turn.thread.id, previousId: turn.assistant.id, requestId: "key-stale", text: "过期前序", reply }),
      { code: "CONFLICT" },
      "stale previousId must be refused inside commitTurn (CAS)",
    );
    assert.equal(first.messages(turn.thread.id).length, 4, "stale commit wrote no rows");
    assert.equal(first.replayTurn({ requestId: "key-stale", text: "过期前序", threadId: turn.thread.id, previousId: turn.assistant.id }), null);
    assert.equal(first.deleteRecord(replayRecord.id), true, "temporary replay record removed so existing counts stay valid");
    const unlinked = first.commitTurn({ ...ask, requestId: "key-3", text: "第二段", reply: { ...reply, text: "LITERAL %_" } });
    assert.deepEqual(first.messages(turn.thread.id, { limit: 2 }), [next.user, next.assistant]);
    assert.deepEqual(first.messages(turn.thread.id, { limit: 2, offset: 2 }), [turn.user, turn.assistant]);
    assert.deepEqual(first.threads({ q: "literal %_" }), [unlinked.thread]);
    assert.equal(first.threads({ q: "第二轮" })[0].id, turn.thread.id);
    assert.equal(first.getMessage(unlinked.user.id).threadId, unlinked.thread.id);
    assert.throws(() => first.threads({ offset: -1 }), { code: "INVALID" });
    assert.throws(() => first.records({ limit: NaN }), { code: "INVALID" });

    const input = { ...reply.proposal, messageId: turn.assistant.id };
    const promise = first.saveRecord(input);
    assert.deepEqual(first.saveRecord(input), promise);
    assert.throws(() => first.saveRecord({ ...input, text: "other" }), { code: "CONFLICT" });
    assert.throws(() => first.saveRecord({ ...input, messageId: "unknown" }), { code: "NOT_FOUND" });
    assert.throws(() => first.saveRecord({ kind: "memory", text: "x", done: true }), { code: "INVALID" });
    assert.throws(() => first.saveRecord({ ...input, dueAt: "2021-02-29" }), { code: "INVALID" });
    assert.throws(() => first.saveRecord({ ...input, dueAt: "2026-03-01T24:00:00Z" }), { code: "INVALID" });
    assert.throws(() => first.saveRecord({ ...input, dueAt: "2026-03-01T23:60:00Z" }), { code: "INVALID" });
    assert.throws(() => first.saveRecord({ ...promise, kind: "memory" }), { code: "INVALID" });
    const later = first.saveRecord({ kind: "commitment", text: "计划二", dueAt: "2021-06-04T08:20:00+08:00" });
    assert.equal(later.dueAt, "2021-06-04T00:20:00.000Z");
    first.saveRecord({ kind: "commitment", text: "未来", dueAt: "2999-01-01" });
    const done = first.saveRecord({ id: promise.id, kind: promise.kind, text: promise.text, done: true, version: 1 });
    assert.deepEqual(first.dueCommitments(), [later]);
    assert.equal(done.dueAt, promise.dueAt);
    assert.equal(done.version, 2);
    assert.deepEqual(first.saveRecord(done), done, "no-op updates are stable");
    assert.deepEqual(first.history(promise.id), [done, promise]);
    assert.throws(() => first.saveRecord(promise), { code: "CONFLICT" });
    assert.equal(first.records({ openOnly: true }).length, 2);
    const reset = first.saveRecord({ ...done, text: "重新检查计划", done: false });
    const origin = first.saveRecord({ kind: "origin", text: "前史私密".repeat(4000) });
    const memory = first.saveRecord({ kind: "memory", text: "海底灯塔" });
    assert.equal(first.records({ q: "前史" })[0].id, origin.id);
    assert.deepEqual(first.recall("海底灯塔"), []);
    first.configure({ allowContext: true, quiet: true, modelRef: "other/provider" });
    assert.equal(first.profile().id, identity.id);
    assert.ok(first.recall("前史私密").every(r => r.kind !== "origin"));
    assert.deepEqual(first.recall("海底灯塔", 1), [memory]);
    const revised = first.saveRecord({ ...memory, text: "天际孤帆" });
    for (let i = 0; i < 105; i++) {
      first.saveRecord({ kind: "reflection", text: "观察-" + i });
    }
    assert.deepEqual(first.recall("天际孤帆", 1), [revised], "rank searches beyond the first page");
    assert.ok(!first.recall("海底灯塔").some(r => r.id === memory.id));
    assert.deepEqual(first.dueCommitments(), [reset, later], "overdue commitments beyond page one");
    assert.equal(first.records({ limit: 999 }).length, 100);
    assert.ok(first.records({ offset: 100 }).length > 0);
    assert.ok(first.records({ kind: "reflection" }).every(r => r.kind === "reflection"));
    isolatedReadTests(first, storage.controlDb);
    const archive = first.exportArchive();
    assert.equal(archive.messages.length, 6);
    assert.equal(archive.threads.length, 2);
    assert.equal(archive.records.length, 110);
    assert.equal(archive.revisions.length, 3);
    assert.deepEqual(JSON.parse(JSON.stringify(archive)), archive);
    assert.equal(storage.controlDb.prepare("SELECT count(*) AS cnt FROM sf_companion_recall").get().cnt, 109);
    assert.equal(storage.controlDb.prepare("SELECT count(*) AS cnt FROM sf_room_messages").get().cnt, 0);
    const snapshot = await storage.runOnlineBackup({ includeCorpus: false });
    storage.close();
    storage = undefined;

    for (const root of [before.backupDir, snapshot.backupDir, dataDir]) {
      const reopened = SqliteStorage.open({ dataDir: root });
      try {
        assert.deepEqual(reopened.getMigrationHealth().control, core);
        const store = new CompanionStore(reopened.controlDb);
        if (root === before.backupDir) {
          assert.notEqual(store.profile().id, identity.id);
          assert.deepEqual(store.records(), []);
          assert.deepEqual(store.threads(), []);
          continue;
        }
        const restored = store.exportArchive();
        assert.deepEqual({ ...restored, exportedAt: archive.exportedAt }, archive);
        assert.equal(store.replayTurn(ask).assistant.id, turn.assistant.id);
        assert.equal(store.recall("天际孤帆", 1)[0].id, revised.id);
        assert.equal(store.deleteThread(turn.thread.id), true);
        assert.equal(store.getMessage(turn.assistant.id), null);
        assert.equal(store.replayTurn(ask), null);
        assert.equal(store.history(promise.id).length, 3);
        assert.ok(store.history(promise.id).every(r => r.messageId === null));
        assert.equal(store.deleteRecord(memory.id), true);
        assert.equal(store.deleteRecord(memory.id), false);
        assert.deepEqual(store.history(memory.id), []);
        assert.ok(!JSON.stringify(store.exportArchive()).includes("天际孤帆"));
        assert.equal(store.deleteRecord(origin.id), true);
        assert.ok(!JSON.stringify(store.exportArchive()).includes("前史私密"));
        assert.equal(reopened.controlDb.prepare("SELECT count(*) AS cnt FROM sf_companion_recall").get().cnt, 108);
        assert.deepEqual(reopened.controlDb.prepare("PRAGMA foreign_key_check").all(), []);
        store.configure({ allowContext: false });
        assert.deepEqual(store.recall("计划"), []);
        assert.deepEqual(reopened.refreshMigrationHealth().control, core);
        reopened.controlDb.exec("UPDATE sf_companion_profile SET schema_version=999");
        assert.throws(() => new CompanionStore(reopened.controlDb), { code: "CONFLICT" });
      } finally {
        reopened.close();
      }
    }
    overviewDecisionCountTests(base);
    recallDoneAndConsistencyTests(base);
    console.log("PASS companion store: schema, race, atomic turns, private recall, revisions, deletion, backup and restart");
  } finally {
    storage?.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 });
  }
}
