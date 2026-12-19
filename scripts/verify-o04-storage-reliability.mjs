#!/usr/bin/env node
/**
 * O-04 storage reliability regressions (isolated synthetic fixtures only).
 *
 * Covers:
 *  - reconcileManagedStorage never falls back to a raw join(): traversal / junction escapes
 *    are reported as `vault_path_invalid` and never read into vault_fts;
 *  - relocation preflight refuses same-name destination collisions and leaves every existing
 *    target file byte-identical; unrelated files in a non-empty target stay untouched;
 *  - fault injection after Phase 5 promotion rolls the switch back and RESTORES pre-existing
 *    target files (backup/restore), never deleting user data; source stays intact and usable;
 *  - v3.2 legacy station tasks (membership_id NULL) remain idempotent after the v3.3 upgrade,
 *    are isolated per BOT and per project, and membership-bound tasks win over legacy rows;
 *  - archiving / deleting one project never clears another project's runtime seat or task;
 *  - pre-existing archived projects / retired BOTs with a stale runtime_node_id no longer
 *    lock runtime-node deletion and can no longer be (re)bound remotely.
 */
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const { applyForTest, SqliteStorage } = hostMod;

const results = [];
let assertionCount = 0;
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, err });
    console.log(`  ✗ ${name} (${Date.now() - t0}ms)`);
    console.error(err && err.stack ? err.stack : err);
  }
}
function eq(actual, expected, msg) {
  assertionCount += 1;
  assert.equal(actual, expected, msg);
}
function ok(value, msg) {
  assertionCount += 1;
  assert.ok(value, msg);
}

const NOW = "2026-12-19T00:00:00.000Z";
const tempDirs = [];
function makeDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `sf-o04-${label}-`));
  tempDirs.push(dir);
  return dir;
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
      if (name === "agents") {
        return { get() { return undefined; }, list() { return []; } };
      }
      return undefined;
    },
    on() {
      return () => {};
    },
    logger: { warn() {}, info() {}, error() {}, debug() {} },
  };
  return { ctx, registeredTools };
}
function makeRuntime(label) {
  const dir = makeDir(label);
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  return { dir, host, handle, engine: handle.engine, storage: handle.engine.storage };
}
function disposeRuntime(rt) {
  try {
    rt.handle.dispose();
  } catch {
    /* ignore */
  }
}

function newRuntimeNode(st, name) {
  return st.insertRuntimeNode({
    name,
    transport: "ssh",
    host: "127.0.0.1",
    sshUser: "owner",
    port: 22,
    workDir: "/tmp/o04",
    nodeExe: "",
    dshEntry: "",
    dshHome: "",
    profile: "superfish-station",
    enabled: true,
  });
}

function insertMembership(st, { id, projectId, botId, role = "worker", status = "active", runtimeNodeId = null }) {
  st.controlDb
    .prepare(
      `INSERT INTO sf_project_memberships
       (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status,
        assigned_by, created_at, updated_at, runtime_node_id)
       VALUES (?, ?, NULL, ?, ?, NULL, 'standard', '', ?, 'owner', ?, ?, ?)`,
    )
    .run(id, projectId, botId, role, status, NOW, NOW, runtimeNodeId);
}

function postMessage(st, roomId, body) {
  const msg = st.postRoomMessage({ roomId, actor: "owner", kind: "broadcast", body });
  assert.ok(msg && msg.messageId, "postMessage must return messageId");
  return msg;
}

console.log(`[verify-o04-storage-reliability] node=${process.version} platform=${process.platform}`);

// ── O04-1 · reconcile must never fall back to raw join() ──────────────────────
await test("O04-1 reconcile rejects traversal + junction escapes as vault_path_invalid and never indexes outside files", () => {
  const dir = makeDir("reconcile");
  const st = SqliteStorage.open({ dataDir: dir });
  try {
    const vaultRoot = join(dir, "vault");
    const outsideDir = join(dir, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(dir, "outside.md"), "# 外部机密\n\nO04_TRAVERSAL_MARKER_SECRET_9f3\n", "utf8");
    writeFileSync(join(outsideDir, "secret.md"), "# 外部目录机密\n\nO04_JUNCTION_MARKER_SECRET_7c1\n", "utf8");

    const docA = st.createVaultDoc({ relPath: "notes/a.md", content: "# 文档甲\n\n正常正文甲。\n", actorId: "owner" });
    eq(docA.ok, true, "seed vault doc A");
    const docB = st.createVaultDoc({ relPath: "notes/b.md", content: "# 文档乙\n\n正常正文乙。\n", actorId: "owner" });
    eq(docB.ok, true, "seed vault doc B");
    const docKeep = st.createVaultDoc({ relPath: "notes/keep.md", content: "# 保留\n\n正常文档保留。\n", actorId: "owner" });
    eq(docKeep.ok, true, "seed vault doc keep");

    // A traversal rel_path + an outside file that exists: the old catch { join() } fallback read it.
    rmSync(join(vaultRoot, "notes", "a.md"));
    st.memoryDb
      .prepare("UPDATE vault_doc SET rel_path = ?, presence = 'missing', missing_since = ?, observed_sha256 = NULL, observed_size = NULL WHERE doc_id = ?")
      .run("../outside.md", NOW, docA.doc.docId);
    // A junction inside the vault root that points at an outside directory.
    symlinkSync(outsideDir, join(vaultRoot, "escape-link"), process.platform === "win32" ? "junction" : "dir");
    rmSync(join(vaultRoot, "notes", "b.md"));
    st.memoryDb
      .prepare("UPDATE vault_doc SET rel_path = ?, presence = 'missing', missing_since = ?, observed_sha256 = NULL, observed_size = NULL WHERE doc_id = ?")
      .run("escape-link/secret.md", NOW, docB.doc.docId);

    const report = st.reconcileManagedStorage({ force: true });
    const invalid = report.issues.filter((i) => i.code === "vault_path_invalid");
    eq(invalid.length, 2, `both unsafe paths must be reported as vault_path_invalid, got codes=${report.issues.map((i) => i.code).join(",")}`);
    eq(new Set(invalid.map((i) => i.targetId)).size, 2, "both invalid docs reported");
    eq(invalid.every((i) => i.severity === "error"), true, "invalid-path issues are errors");
    eq(invalid.every((i) => i.canRestoreFromSnapshot === false), true, "invalid path cannot be restored from snapshot");

    const rowA = st.memoryDb.prepare("SELECT presence, observed_sha256, observed_size FROM vault_doc WHERE doc_id = ?").get(docA.doc.docId);
    eq(rowA.presence, "missing", "traversal doc must stay missing (outside file was NOT recovered)");
    eq(rowA.observed_sha256, null, "traversal doc has no observed hash from outside file");
    eq(rowA.observed_size, null, "traversal doc has no observed size from outside file");
    const rowB = st.memoryDb.prepare("SELECT presence, observed_sha256 FROM vault_doc WHERE doc_id = ?").get(docB.doc.docId);
    eq(rowB.presence, "missing", "junction doc must stay missing (outside dir was NOT recovered)");
    eq(rowB.observed_sha256, null, "junction doc has no observed hash from outside dir");

    for (const id of [docA.doc.docId, docB.doc.docId]) {
      const ftsCount = Number(st.memoryDb.prepare("SELECT count(*) AS n FROM vault_fts WHERE doc_id = ?").get(id)?.n ?? 0);
      eq(ftsCount, 0, "unsafe doc is removed from vault_fts");
    }
    const allFts = st.memoryDb.prepare("SELECT tokens_title || ' ' || tokens_body AS t FROM vault_fts").all();
    ok(
      allFts.every((r) => !String(r.t).includes("O04_TRAVERSAL_MARKER_SECRET_9f3") && !String(r.t).includes("O04_JUNCTION_MARKER_SECRET_7c1")),
      "no outside marker ever enters vault_fts",
    );
    // Control: an ordinary in-root doc is still reconciled as present.
    const keepRow = st.memoryDb.prepare("SELECT presence FROM vault_doc WHERE doc_id = ?").get(docKeep.doc.docId);
    eq(keepRow.presence, "present", "ordinary in-root doc stays present");
    eq(report.vaultMissingDocsCount, 2, "only the two invalid docs are counted missing");
  } finally {
    st.close();
    safeRm(dir);
  }
});

// ── O04-2 · preflight refuses collisions; non-conflicting non-empty targets still work ────
await test("O04-2 preflight blocks same-name target collisions without touching user files; unrelated files in a non-empty target still relocate cleanly", async () => {
  const dir = makeDir("collide");
  const dataDir = join(dir, "data");
  const st = SqliteStorage.open({ dataDir });
  try {
    const sourceText = "# 迁移源文档\n\nO04_SOURCE_ONLY\n";
    const created = st.createVaultDoc({ relPath: "notes/collide.md", content: sourceText, actorId: "owner" });
    eq(created.ok, true, "seed colliding vault doc");

    const target = join(dir, "target-collision");
    mkdirSync(join(target, "notes"), { recursive: true });
    writeFileSync(join(target, "keep.txt"), "O04_USER_KEEP_FILE", "utf8");
    writeFileSync(join(target, "notes", "collide.md"), "O04_USER_PREEXISTING_COLLISION", "utf8");

    const pf = st.preflightStorageRelocation("vault", target);
    eq(pf.ok, false, "preflight must reject a same-name collision");
    ok(
      pf.issues.some((s) => s.includes("notes/collide.md") && /同名|冲突|覆盖/.test(s)),
      `collision issue names the conflicting relPath: ${JSON.stringify(pf.issues)}`,
    );
    const start = st.startStorageRelocation({ kind: "vault", targetPath: target, cleanupSource: true, actorId: "owner" });
    eq(start.ok, true, "relocation job accepted for async preflight");
    const job = await st.waitForStorageRelocation(start.job.jobId);
    eq(job.status, "failed", "colliding relocation must fail");
    eq(job.errorCode, "PREFLIGHT_FAILED", "failed at preflight (never copied/promoted)");
    eq(readFileSync(join(target, "notes", "collide.md"), "utf8"), "O04_USER_PREEXISTING_COLLISION", "existing colliding target file preserved byte-exact");
    eq(readFileSync(join(target, "keep.txt"), "utf8"), "O04_USER_KEEP_FILE", "unrelated target file preserved");
    eq(readFileSync(join(dataDir, "vault", "notes", "collide.md"), "utf8"), sourceText, "source file untouched after rejected preflight");
    eq(st.getStorageLocations().vaultRoot, join(dataDir, "vault"), "vault root unchanged after rejected preflight");

    // Positive control: non-empty target WITHOUT a colliding relPath still relocates.
    const targetOk = join(dir, "target-ok");
    mkdirSync(targetOk, { recursive: true });
    writeFileSync(join(targetOk, "keep.txt"), "O04_KEEP_ME_AFTER_MOVE", "utf8");
    const pfOk = st.preflightStorageRelocation("vault", targetOk);
    eq(pfOk.ok, true, `non-conflicting non-empty target preflight stays ok: ${JSON.stringify(pfOk.issues)}`);
    const startOk = st.startStorageRelocation({ kind: "vault", targetPath: targetOk, cleanupSource: false, actorId: "owner" });
    eq(startOk.ok, true, "non-conflicting relocation accepted");
    const jobOk = await st.waitForStorageRelocation(startOk.job.jobId);
    eq(jobOk.status, "done", `non-conflicting relocation done: ${jobOk.errorCode} ${jobOk.errorMessage}`);
    eq(readFileSync(join(targetOk, "notes", "collide.md"), "utf8"), sourceText, "relocated vault doc written to new root");
    eq(readFileSync(join(targetOk, "keep.txt"), "utf8"), "O04_KEEP_ME_AFTER_MOVE", "unrelated pre-existing target file preserved after successful move");
    eq(st.getStorageLocations().vaultRoot, resolve(targetOk), "vault root switched after successful move");
  } finally {
    st.close();
    safeRm(dir);
  }
});

// ── O04-3 · Phase 5 fault injection: rollback restores pre-existing target file ──────────
await test("O04-3 Phase-5 fault injection restores a pre-existing target file from backup (never unlink-deletes user data) and keeps source intact", async () => {
  const dir = makeDir("rollback");
  const dataDir = join(dir, "data");
  const st = SqliteStorage.open({ dataDir });
  try {
    const a = st.createVaultDoc({ relPath: "notes/a.md", content: "# A\n\nO04_SOURCE_A\n", actorId: "owner" });
    const b = st.createVaultDoc({ relPath: "notes/b.md", content: "# B\n\nO04_SOURCE_B\n", actorId: "owner" });
    eq(a.ok, true, "seed vault doc A");
    eq(b.ok, true, "seed vault doc B");
    const preexistingA = "O04_USER_PREEXISTING_A_MUST_SURVIVE";
    const target = join(dir, "target-rollback");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "keep.txt"), "O04_USER_KEEP_DURING_ROLLBACK", "utf8");

    // White-box fault injection: after preflight/quiesce, place a colliding file in the target;
    // after Phase 5 promotion + switch, make onResume fail so the engine must roll back.
    const lm = st.locationManager;
    ok(lm && typeof lm === "object" && lm.hooks, "locationManager hooks exposed for fault injection");
    const originalHooks = lm.hooks;
    let injectedCollision = false;
    let resumeFaultArmed = false;
    lm.hooks = {
      onQuiesce: async (kind) => {
        await originalHooks.onQuiesce(kind);
        if (kind === "vault" && !injectedCollision) {
          injectedCollision = true;
          mkdirSync(join(target, "notes"), { recursive: true });
          writeFileSync(join(target, "notes", "a.md"), preexistingA, "utf8");
        }
      },
      onResume: async (kind, newRoot) => {
        await originalHooks.onResume(kind, newRoot);
        if (kind === "vault" && resolve(newRoot) === resolve(target) && !resumeFaultArmed) {
          resumeFaultArmed = true;
          throw new Error("O04 injected onResume failure after Phase 5 promotion");
        }
      },
    };

    const start = st.startStorageRelocation({ kind: "vault", targetPath: target, cleanupSource: false, actorId: "owner" });
    eq(start.ok, true, "relocation job accepted");
    const job = await st.waitForStorageRelocation(start.job.jobId);
    eq(injectedCollision, true, "fault injection ran after preflight");
    eq(resumeFaultArmed, true, "resume fault fired after promotion");
    eq(job.status, "failed", "job must fail after injected resume fault");
    eq(job.errorCode, "RESUME_NEW_ROOT_FAILED", `job errorCode=${job.errorCode} message=${job.errorMessage}`);

    // The pre-existing target file was overwritten in Phase 5, but rollback must restore it.
    eq(existsSync(join(target, "notes", "a.md")), true, "pre-existing target file still exists after rollback");
    eq(readFileSync(join(target, "notes", "a.md"), "utf8"), preexistingA, "pre-existing target file restored byte-exact (not deleted)");
    eq(existsSync(join(target, "notes", "b.md")), false, "newly promoted file (no prior target file) is removed on rollback");
    eq(readFileSync(join(target, "keep.txt"), "utf8"), "O04_USER_KEEP_DURING_ROLLBACK", "unrelated target file untouched");
    const leftover = readdirSync(target).filter((n) => n.startsWith(".sf-relocate-"));
    eq(leftover.length, 0, `stage/backup dirs cleaned: ${leftover.join(",")}`);

    // Source stays intact & usable; pointer never committed to the new root.
    eq(readFileSync(join(dataDir, "vault", "notes", "a.md"), "utf8"), "# A\n\nO04_SOURCE_A\n", "source A intact");
    eq(readFileSync(join(dataDir, "vault", "notes", "b.md"), "utf8"), "# B\n\nO04_SOURCE_B\n", "source B intact");
    eq(st.getStorageLocations().vaultRoot, join(dataDir, "vault"), "vault root pointer still the original");
    const detailA = st.getVaultDocDetail(a.doc.docId);
    ok(detailA, "vault doc A still readable after rollback");
    eq(detailA.presence, "present", "vault doc A present again in reopened original root");
    eq(detailA.currentVersion, 1, "vault doc A version unchanged");
    const postReconcile = st.reconcileManagedStorage({ force: true });
    eq(postReconcile.vaultMissingDocsCount, 0, "original vault root reconciles clean after rollback");
  } finally {
    st.close();
    safeRm(dir);
  }
});

// ── O04-4 · v3.2 legacy station tasks stay idempotent; per-BOT / per-project isolation ──
await test("O04-4 v3.2 legacy (membership_id NULL) station task is reused after v3.3 upgrade; no cross-BOT / cross-project fallback; bound task wins", () => {
  const rt = makeRuntime("idem");
  try {
    const st = rt.storage;
    const p1 = st.createProject({ key: "o04-idem-a", name: "O04 幂等项目甲", type: "code" });
    const p2 = st.createProject({ key: "o04-idem-b", name: "O04 幂等项目乙", type: "code" });
    const botA = st.createBot({ name: "O04 幂等BOT甲" }, "owner");
    const botB = st.createBot({ name: "O04 幂等BOT乙" }, "owner");
    const node = newRuntimeNode(st, "O04 幂等驻点");
    const room1 = st.createRoom(p1.projectId, "O04 幂等房间甲", "", "owner");
    const room2 = st.createRoom(p2.projectId, "O04 幂等房间乙", "", "owner");
    const msg1 = postMessage(st, room1.roomId, "O04 旧版消息一");
    insertMembership(st, { id: "pmb_o04_m1", projectId: p1.projectId, botId: botA.botId, runtimeNodeId: node.nodeId });
    insertMembership(st, { id: "pmb_o04_otherbot", projectId: p1.projectId, botId: botB.botId });
    insertMembership(st, { id: "pmb_o04_m2_samebot", projectId: p2.projectId, botId: botA.botId, runtimeNodeId: node.nodeId });

    const legacy = st.createStationTaskRow({
      nodeId: node.nodeId,
      nodeNameSnapshot: node.name,
      botId: botA.botId,
      botNameSnapshot: botA.name,
      projectId: p1.projectId,
      roomId: room1.roomId,
      roomMessageId: msg1.messageId,
      membershipId: null,
      threadId: msg1.messageId,
      hopCount: 0,
      promptText: "legacy v3.2 task",
      payload: {},
    });
    eq(legacy.membershipId, null, "legacy seed has membership_id NULL");
    const taskCountBefore = Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_station_tasks").get().n);
    const enqBefore = Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_events WHERE type = 'station.task.enqueued'").get().n);

    const replay = rt.engine.createStationTaskIfAbsent(
      {
        nodeId: node.nodeId,
        botId: botA.botId,
        projectId: p1.projectId,
        roomId: room1.roomId,
        roomMessageId: msg1.messageId,
        membershipId: "pmb_o04_m1",
        threadId: msg1.messageId,
        hopCount: 0,
        promptText: "replay after v3.3 upgrade must not create a second task",
        payload: {},
      },
      "owner",
    );
    eq(replay.ok, true, `legacy replay must succeed: ${replay.ok ? "" : replay.message}`);
    eq(replay.data.created, false, "legacy row reused (created=false), no duplicate task");
    eq(replay.data.task.taskId, legacy.taskId, "legacy taskId returned");
    eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_station_tasks").get().n), taskCountBefore, "no second sf_station_tasks row");
    eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_events WHERE type = 'station.task.enqueued'").get().n), enqBefore, "no extra enqueue event");
    eq(rt.engine.findStationTaskByRoomMembership(msg1.messageId, "pmb_o04_m1")?.taskId, legacy.taskId, "engine lookup finds the legacy task for its seat");

    // Isolation: another BOT's seat in the same project and the same BOT's seat in another project
    // must never inherit a legacy task that belongs to project A + bot A.
    eq(rt.engine.findStationTaskByRoomMembership(msg1.messageId, "pmb_o04_otherbot"), null, "other BOT seat must not match legacy task");
    eq(rt.engine.findStationTaskByRoomMembership(msg1.messageId, "pmb_o04_m2_samebot"), null, "same BOT seat in another project must not match legacy task");

    // Legacy row with project_id NULL but a room owned by project A is still reusable by project A.
    const msg2 = postMessage(st, room1.roomId, "O04 旧版消息二");
    const legacyNullProject = st.createStationTaskRow({
      nodeId: node.nodeId,
      nodeNameSnapshot: node.name,
      botId: botA.botId,
      botNameSnapshot: botA.name,
      projectId: null,
      roomId: room1.roomId,
      roomMessageId: msg2.messageId,
      membershipId: null,
      threadId: msg2.messageId,
      hopCount: 0,
      promptText: "legacy null project",
      payload: {},
    });
    eq(
      rt.engine.findStationTaskByRoomMembership(msg2.messageId, "pmb_o04_m1")?.taskId,
      legacyNullProject.taskId,
      "legacy NULL project_id still matches through project-A room membership",
    );
    eq(rt.engine.findStationTaskByRoomMembership(msg2.messageId, "pmb_o04_m2_samebot"), null, "legacy NULL project_id does not leak into project B");

    // A membership-bound row wins over a co-existing legacy row for the same message.
    const msg3 = postMessage(st, room1.roomId, "O04 旧版消息三");
    const legacy3 = st.createStationTaskRow({
      nodeId: node.nodeId,
      nodeNameSnapshot: node.name,
      botId: botA.botId,
      botNameSnapshot: botA.name,
      projectId: p1.projectId,
      roomId: room1.roomId,
      roomMessageId: msg3.messageId,
      membershipId: null,
      threadId: msg3.messageId,
      hopCount: 0,
      promptText: "legacy row three",
      payload: {},
    });
    const bound3 = st.createStationTaskRow({
      nodeId: node.nodeId,
      nodeNameSnapshot: node.name,
      botId: botA.botId,
      botNameSnapshot: botA.name,
      projectId: p1.projectId,
      roomId: room1.roomId,
      roomMessageId: msg3.messageId,
      membershipId: "pmb_o04_m1",
      threadId: msg3.messageId,
      hopCount: 0,
      promptText: "bound row three",
      payload: {},
    });
    eq(rt.engine.findStationTaskByRoomMembership(msg3.messageId, "pmb_o04_m1")?.taskId, bound3.taskId, "membership-bound task has priority over legacy row");
    ok(legacy3.taskId !== bound3.taskId, "seed rows are distinct");
    // Unused project keeps its room/task rows intact through the lookup phase.
    ok(room2.roomId, "second project room created");
  } finally {
    disposeRuntime(rt);
    safeRm(rt.dir);
  }
});

// ── O04-5 · archive/delete one project never strips another project's seat or task ────────
await test("O04-5 archiving/deleting project A clears only A's runtime binding + station tasks; project B seat/task stay intact and still guard the shared node", async () => {
  const rt = makeRuntime("isolation");
  try {
    const st = rt.storage;
    const p1 = st.createProject({ key: "o04-iso-a", name: "O04 隔离项目甲", type: "code" });
    const p2 = st.createProject({ key: "o04-iso-b", name: "O04 隔离项目乙", type: "code" });
    const bot = st.createBot({ name: "O04 隔离BOT" }, "owner");
    const node = newRuntimeNode(st, "O04 隔离驻点");
    const room1 = st.createRoom(p1.projectId, "O04 隔离房间甲", "", "owner");
    const room2 = st.createRoom(p2.projectId, "O04 隔离房间乙", "", "owner");
    const msg1 = postMessage(st, room1.roomId, "O04 隔离消息甲");
    const msg2 = postMessage(st, room2.roomId, "O04 隔离消息乙");
    insertMembership(st, { id: "pmb_o04_iso_a", projectId: p1.projectId, botId: bot.botId, runtimeNodeId: node.nodeId });
    insertMembership(st, { id: "pmb_o04_iso_b", projectId: p2.projectId, botId: bot.botId, runtimeNodeId: node.nodeId });
    const task1 = st.createStationTaskRow({
      nodeId: node.nodeId, nodeNameSnapshot: node.name, botId: bot.botId, botNameSnapshot: bot.name,
      projectId: p1.projectId, roomId: room1.roomId, roomMessageId: msg1.messageId, membershipId: "pmb_o04_iso_a",
      threadId: msg1.messageId, hopCount: 0, promptText: "a", payload: {},
    });
    const task2 = st.createStationTaskRow({
      nodeId: node.nodeId, nodeNameSnapshot: node.name, botId: bot.botId, botNameSnapshot: bot.name,
      projectId: p2.projectId, roomId: room2.roomId, roomMessageId: msg2.messageId, membershipId: "pmb_o04_iso_b",
      threadId: msg2.messageId, hopCount: 0, promptText: "b", payload: {},
    });
    eq(st.countActiveMembershipsForRuntimeNode(node.nodeId), 2, "both project seats counted before archive");

    st.updateProject(p1.key, { status: "archived" });
    eq(st.controlDb.prepare("SELECT runtime_node_id FROM sf_project_memberships WHERE membership_id = 'pmb_o04_iso_a'").get().runtime_node_id, null, "archived project A seat unbound");
    eq(st.controlDb.prepare("SELECT runtime_node_id FROM sf_project_memberships WHERE membership_id = 'pmb_o04_iso_b'").get().runtime_node_id, node.nodeId, "project B seat binding untouched by A's archive");
    eq(st.countActiveMembershipsForRuntimeNode(node.nodeId), 1, "only B still counts after A archive");
    eq(st.getMembershipRuntimeNode("pmb_o04_iso_a"), null, "archived seat no longer routable");
    eq(st.getMembershipRuntimeNode("pmb_o04_iso_b"), node.nodeId, "project B seat still routable");

    const removed = st.deleteProject(p1.key);
    ok(removed, "project A deleted");
    eq(removed.removedStationTasks, 1, "only project A's station task removed (count reported)");
    eq(st.getStationTask(task1.taskId), null, "project A task gone");
    ok(st.getStationTask(task2.taskId), "project B task survives project A deletion");
    eq(st.controlDb.prepare("SELECT project_id FROM sf_station_tasks WHERE task_id = ?").get(task2.taskId).project_id, p2.projectId, "project B task ownership intact");
    eq(st.countActiveMembershipsForRuntimeNode(node.nodeId), 1, "project B membership survives project A deletion");
    eq(st.controlDb.prepare("SELECT count(*) AS n FROM sf_project_memberships WHERE membership_id = 'pmb_o04_iso_b'").get().n, 1, "project B membership row intact");

    const blocked = rt.engine.deleteRuntimeNode(node.nodeId, "owner");
    eq(blocked.ok, false, "node still in use by project B after project A deletion");
    eq(blocked.code, "RUNTIME_NODE_IN_USE", "project A cleanup must not release project B's lock");

    // Clear B's seat + finish B's task, then the node is removable and B history remains.
    const cleared = rt.engine.setMembershipRuntimeNode("pmb_o04_iso_b", null, "owner");
    eq(cleared.ok, true, `clear project B seat: ${cleared.ok ? "" : cleared.message}`);
    st.updateStationTaskRow(task2.taskId, {
      status: "failed", errorCode: "O04_FAULT", lastError: "test terminal", completedAt: NOW, ackedAt: NOW,
    });
    const deletedNode = rt.engine.deleteRuntimeNode(node.nodeId, "owner");
    eq(deletedNode.ok, true, `node removable after B unbound: ${deletedNode.ok ? "" : deletedNode.message}`);
    eq(st.controlDb.prepare("SELECT node_id FROM sf_station_tasks WHERE task_id = ?").get(task2.taskId).node_id, null, "project B task retained with node_id NULL");
  } finally {
    disposeRuntime(rt);
    safeRm(rt.dir);
  }
});

// ── O04-6 · stale archived-project / retired-BOT bindings no longer lock node deletion ──
await test("O04-6 pre-existing archived-project and retired-BOT seats are ignored by counts/reads, cannot be re-bound, and are released when the node is deleted", () => {
  const rt = makeRuntime("stale");
  try {
    const st = rt.storage;
    const pA = st.createProject({ key: "o04-stale-a", name: "O04 旧归档项目", type: "code" });
    const pB = st.createProject({ key: "o04-stale-b", name: "O04 旧退役BOT项目", type: "code" });
    const pC = st.createProject({ key: "o04-stale-c", name: "O04 活项目", type: "code" });
    const botA = st.createBot({ name: "O04 旧归档BOT" }, "owner");
    const botB = st.createBot({ name: "O04 旧退役BOT" }, "owner");
    const botC = st.createBot({ name: "O04 活跃BOT" }, "owner");
    const nodeA = newRuntimeNode(st, "O04 旧归档驻点");
    const nodeB = newRuntimeNode(st, "O04 旧退役驻点");
    const nodeC = newRuntimeNode(st, "O04 活跃驻点");
    insertMembership(st, { id: "pmb_o04_stale_a", projectId: pA.projectId, botId: botA.botId, runtimeNodeId: nodeA.nodeId });
    insertMembership(st, { id: "pmb_o04_stale_b", projectId: pB.projectId, botId: botB.botId, runtimeNodeId: nodeB.nodeId });
    insertMembership(st, { id: "pmb_o04_live_c", projectId: pC.projectId, botId: botC.botId, runtimeNodeId: nodeC.nodeId });
    // Simulate legacy rows produced by the old 0016 backfill: archive / retire state set directly
    // without going through updateProject's binding cleanup.
    st.controlDb.prepare("UPDATE sf_projects SET status = 'archived' WHERE project_id = ?").run(pA.projectId);
    st.controlDb.prepare("UPDATE sf_bots SET status = 'retired' WHERE bot_id = ?").run(botB.botId);

    eq(st.countActiveMembershipsForRuntimeNode(nodeA.nodeId), 0, "archived-project active seat is not a routable binding");
    eq(st.countActiveMembershipsForRuntimeNode(nodeB.nodeId), 0, "retired-BOT active seat is not a routable binding");
    eq(st.countActiveMembershipsForRuntimeNode(nodeC.nodeId), 1, "live project seat still counted");
    eq(st.getMembershipRuntimeNode("pmb_o04_stale_a"), null, "archived-project seat read returns null (no remote routing)");
    eq(st.getMembershipRuntimeNode("pmb_o04_stale_b"), null, "retired-BOT seat read returns null");
    eq(st.getMembershipRuntimeNode("pmb_o04_live_c"), nodeC.nodeId, "live seat read stays intact");

    const bindArchived = rt.engine.setMembershipRuntimeNode("pmb_o04_stale_a", nodeC.nodeId, "owner");
    eq(bindArchived.ok, false, "archived project seat cannot be (re)bound");
    eq(bindArchived.code, "PROJECT_ARCHIVED", `archived bind error code=${bindArchived.code}`);
    const bindRetired = rt.engine.setMembershipRuntimeNode("pmb_o04_stale_b", nodeC.nodeId, "owner");
    eq(bindRetired.ok, false, "retired BOT seat cannot be (re)bound");
    eq(bindRetired.code, "BOT_RETIRED", `retired bind error code=${bindRetired.code}`);
    eq(st.controlDb.prepare("SELECT runtime_node_id FROM sf_project_memberships WHERE membership_id = 'pmb_o04_stale_a'").get().runtime_node_id, nodeA.nodeId, "rejected bind leaves stale row unchanged");

    const delA = rt.engine.deleteRuntimeNode(nodeA.nodeId, "owner");
    eq(delA.ok, true, `archived-project stale binding no longer locks deleteRuntimeNode: ${delA.ok ? "" : delA.message}`);
    eq(st.controlDb.prepare("SELECT runtime_node_id FROM sf_project_memberships WHERE membership_id = 'pmb_o04_stale_a'").get().runtime_node_id, null, "stale archived binding released on node deletion");
    const delB = rt.engine.deleteRuntimeNode(nodeB.nodeId, "owner");
    eq(delB.ok, true, `retired-BOT stale binding no longer locks deleteRuntimeNode: ${delB.ok ? "" : delB.message}`);
    eq(st.controlDb.prepare("SELECT runtime_node_id FROM sf_project_memberships WHERE membership_id = 'pmb_o04_stale_b'").get().runtime_node_id, null, "stale retired-BOT binding released on node deletion");

    const liveStillBlocked = rt.engine.deleteRuntimeNode(nodeC.nodeId, "owner");
    eq(liveStillBlocked.ok, false, "live project binding still blocks node deletion");
    eq(liveStillBlocked.code, "RUNTIME_NODE_IN_USE", "live seat guard remains");
    eq(st.controlDb.prepare("SELECT runtime_node_id FROM sf_project_memberships WHERE membership_id = 'pmb_o04_live_c'").get().runtime_node_id, nodeC.nodeId, "live seat untouched");
  } finally {
    disposeRuntime(rt);
    safeRm(rt.dir);
  }
});

for (const dir of tempDirs) safeRm(dir);
const failed = results.filter((r) => !r.ok);
console.log(`\n[verify-o04-storage-reliability] ${results.length - failed.length}/${results.length} PASS (${assertionCount} assertions)`);
if (failed.length > 0) {
  console.error("FAILED: " + failed.map((f) => f.name).join(" | "));
  process.exit(1);
}
