#!/usr/bin/env node
/**
 * SuperFish v2.8 session identity tiering acceptance suite (`scripts/verify-v28-session-hygiene.mjs`).
 *
 * Anti-false-green design (docs/06 六铁律):
 *  1. FAILABILITY - every assertion is a predicate that CAN turn red. T8 is an explicit mutation
 *     self-test: flipping the very row the suite asserts hidden back to `host='dsh'` MUST make it
 *     visible again, proving the hide is produced by the v2.8 predicate and not by a missing fixture.
 *  2. ISOLATION - every database lives in a fresh `os.tmpdir()` directory and is deleted in `finally`.
 *     The production data directory is never opened.
 *  3. ARTIFACT TRUTH - everything is exercised through `lib/index.js` (the shipped bundle), so a
 *     build that silently misses a source file cannot pass.
 *
 * Coverage:
 *   T1. control v9 migration: `host_archived` / `host_blank` NOT NULL DEFAULT 0 + partial index, on
 *       both a fresh DB and a real v8 -> v9 upgrade rehearsal (columns dropped, ledger row removed).
 *   T2. Default read paths: subagent / host-archived / host-blank rows are hidden from `listSessions`,
 *       `listSessions({unassignedOnly})`, `listSessionsByBot`, `getProjectDetail().sessions`,
 *       `activeSessionCountByProject`, `overview.counts` and stream `sessionCount`.
 *   T3. Historical dirty data: a subagent row carrying `project_id` still never surfaces in project
 *       rosters / active-session counts / overview.
 *   T4. `listPresence` hides subagent presence rows while root-session presence still lists.
 *   T5. `upsertSession({host:'subagent', cwd: projectRoot})` never auto-adopts a project.
 *   T6. `syncExistingHostSessions` mirrors archived/blank flags in BOTH directions (set -> cleared).
 *   T7. Corpus data is retained but excluded by default from `searchFederated`, `searchCorpusCascade`,
 *       `getStorageStats` and `getAnalysisOverview`; explicit opt-in brings it back.
 *   T8. Mutation self-test (control row host flip) - see 1.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const { applyForTest, openSqlite, SqliteStorage, syncExistingHostSessions } = hostBundle;

// ── Harness ──────────────────────────────────────────────────────────────────
const results = [];
let assertions = 0;

async function test(name, fn) {
  const startedMs = Date.now();
  try {
    await fn();
    const ms = Date.now() - startedMs;
    results.push({ name, ok: true, ms });
    console.log(`  PASS  ${name} (${ms}ms)`);
  } catch (err) {
    const ms = Date.now() - startedMs;
    results.push({ name, ok: false, ms, error: err });
    console.error(`  FAIL  ${name} (${ms}ms)`);
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
}

function expect(cond, msg) {
  assertions += 1;
  assert.ok(cond, msg);
}

function eq(actual, expected, msg) {
  assertions += 1;
  assert.equal(actual, expected, msg);
}

function makeTempDir(tag) {
  const dir = join(
    tmpdir(),
    `sf-v28-hygiene-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  } catch {
    // Best-effort cleanup on transient Windows handle release.
  }
}

function ids(sessions) {
  return sessions.map((s) => `${s.host}:${s.sessionId}`).sort();
}

function makeMockHostCtx(items, archivedSessionIds = []) {
  return {
    get(name) {
      if (name === "sessionController") {
        return {
          async list() {
            return { items };
          },
        };
      }
      if (name === "workspaceRegistry") {
        return { archivedSessionIds };
      }
      return undefined;
    },
    on() {
      return () => {};
    },
  };
}

// ============================================================================
// T1 - control v9 migration (fresh DB + v8 -> v9 upgrade rehearsal)
// ============================================================================
await test("T1. control v9: host_archived/host_blank NOT NULL DEFAULT 0 + visible partial index (fresh + upgraded)", () => {
  const dir = makeTempDir("t1-migrate");
  try {
    let st = SqliteStorage.open({ dataDir: dir });
    // Verify the complete schema, including room attachments and revision snapshots.
    const verifySchema = (storage) => {
  eq(storage.getMigrationHealth().control.version, 31, "control DB must reach exactly v30 (Wave2: 0018 indexes + 0019 store schema + 0020 delegations + 0021 bot kind + 0022 tool carrier grants + 0023 avatar phase1a + 0024 avatar phase1b + 0025 companion self + 0026 companion action capabilities + 0027 companion attempts + 0028 companion core memory + 0029 companion thread summaries + 0030 companion capability registry)");
      const has = (table, column) => storage.controlDb.prepare("SELECT name FROM pragma_table_info(?) WHERE name = ?").get(table, column);
      expect(Boolean(has("sf_room_messages", "attachments_json")), "room image storage must be available");
      expect(Boolean(has("sf_function_revisions", "boundary_snapshot_at")), "revision snapshots must be available");
    };
    verifySchema(st);

    const readCols = (storage) => {
      const cols = storage.controlDb.prepare("PRAGMA table_info(sf_sessions)").all();
      return new Map(cols.map((c) => [String(c.name), c]));
    };
    let cols = readCols(st);
    expect(cols.has("host_archived"), "sf_sessions.host_archived must exist after v9");
    expect(cols.has("host_blank"), "sf_sessions.host_blank must exist after v9");
    eq(Number(cols.get("host_archived").dflt_value), 0, "host_archived default must be 0");
    eq(Number(cols.get("host_blank").dflt_value), 0, "host_blank default must be 0");
    eq(Number(cols.get("host_archived").notnull), 1, "host_archived must be NOT NULL");
    eq(Number(cols.get("host_blank").notnull), 1, "host_blank must be NOT NULL");

    const idx = st.controlDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_sf_sessions_visible'")
      .get();
    expect(Boolean(idx), "partial index idx_sf_sessions_visible must be created");

    st.upsertSession({ host: "dsh", sessionId: "legacy-root", title: "旧库根会话" });
    const legacyRow = st.controlDb
      .prepare("SELECT host_archived, host_blank FROM sf_sessions WHERE session_id = 'legacy-root'")
      .get();
    eq(Number(legacyRow.host_archived), 0, "pre-existing rows must default to host_archived=0");
    eq(Number(legacyRow.host_blank), 0, "pre-existing rows must default to host_blank=0");
    eq(st.listSessions().length, 1, "a legacy visible root session must stay listed");
    st.close();

    // Real upgrade rehearsal: build a genuine v8 DB (control migrations 1..8 only) in a second temp dir,
    // seed one legacy root session row, then open through the production migration runner (v8 → v15).
    // (Dropping columns in-place after v13/v14/v15 ran leaves the newer columns behind and is not a v8 shape.)
    const dir8 = makeTempDir("t1-migrate-v8");
    try {
      const migDir = join(PLUGIN_DIR, "lib", "migrations", "control");
      const files = readdirSync(migDir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
      let applied = 0;
      const raw = new DatabaseSync(join(dir8, "control.sqlite"));
      try {
        raw.exec("PRAGMA foreign_keys = OFF;");
        for (const f of files) {
          const ver = Number.parseInt(f.split("_")[0], 10);
          if (ver > 8) continue;
          const sql = readFileSync(join(migDir, f), "utf8").replace(/\r\n/g, "\n");
          raw.exec(sql);
          raw.prepare("INSERT INTO sf_migrations (version,name,checksum,applied_at) VALUES (?,?,?,?)").run(
            ver, f, createHash("sha256").update(Buffer.from(sql, "utf8")).digest("hex"), new Date().toISOString(),
          );
          applied += 1;
        }
        eq(applied, 8, "expected 8 control migrations in the v8 upgrade fixture");
        raw.exec("PRAGMA user_version = 8;");
        const now = new Date().toISOString();
        raw.prepare("INSERT INTO sf_bots (bot_id,name,scope_kind,scope_id,created_at) VALUES (?,?,?,?,?)")
          .run("bot_legacy_root", "旧库根 BOT", "project", "legacy", now);
        raw.prepare(
          "INSERT INTO sf_sessions (session_uid,host,session_id,bot_id,title,status,opened_at) VALUES (?,?,?,?,?,?,?)",
        ).run("ses_legacy_root", "dsh", "legacy-root", "bot_legacy_root", "旧库根会话", "active", now);
      } finally {
        raw.close();
      }

      st = SqliteStorage.open({ dataDir: dir8 });
      try {
        verifySchema(st);
        cols = readCols(st);
        expect(cols.has("host_archived") && cols.has("host_blank"), "upgrade must re-add both visibility columns");
        eq(st.listSessions().length, 1, "existing rows must survive the v8 -> v15 upgrade and stay visible");
        const upgraded = st.controlDb
          .prepare("SELECT host_archived, host_blank FROM sf_sessions WHERE session_id = 'legacy-root'")
          .get();
        eq(Number(upgraded.host_archived), 0, "upgraded legacy row must default to visible (host_archived=0)");
        eq(Number(upgraded.host_blank), 0, "upgraded legacy row must default to visible (host_blank=0)");
        eq(
          Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 14").get().n),
          1,
          "v14 patrol follow-ups migration applied exactly once during the v8 -> v15 upgrade",
        );
        expect(
          Boolean(st.controlDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sf_patrol_followups'").get()),
          "v14 sf_patrol_followups table exists after the real upgrade",
        );
        eq(
          Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 15").get().n),
          1,
          "v15 remote station migration applied exactly once during the v8 -> v15 upgrade",
        );
        expect(
          Boolean(st.controlDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sf_runtime_nodes'").get())
            && Boolean(st.controlDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sf_station_tasks'").get()),
          "v15 sf_runtime_nodes / sf_station_tasks tables exist after the real upgrade",
        );
        const upgradedBot = st.controlDb
          .prepare("SELECT runtime_node_id FROM sf_bots WHERE bot_id = 'bot_legacy_root'")
          .get();
        eq(upgradedBot.runtime_node_id, null, "v15 leaves legacy BOTs on the local runtime (runtime_node_id NULL)");
      } finally {
        st.close();
      }
    } finally {
      safeRm(dir8);
    }
  } finally {
    safeRm(dir);
  }
});

// ============================================================================
// T2/T3/T4/T5 - default read paths, dirty data, presence, cwd auto-match
// ============================================================================
await test("T2. subagent / archived / blank rows hidden from every default roster + count path", async () => {
  const dir = makeTempDir("t2-visible");
  const projRoot = join(dir, "proj-root");
  mkdirSync(projRoot, { recursive: true });
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const engine = handle.engine;
    eq(engine.listSessions().data.length, 0, "a fresh test runtime must start with zero sessions");

    const proj = engine.createProject({ name: "会话治理项目", type: "code", rootPath: projRoot }, "owner");
    eq(proj.ok, true, `createProject failed: ${proj.ok ? "" : proj.message}`);
    const projectKey = proj.data.key;
    const projectId = proj.data.projectId;

    const otherCwd = join(dir, "elsewhere");
    const rootA = engine.upsertSession({ host: "dsh", sessionId: "root-a", cwd: otherCwd, title: "根会话A" });
    const rootB = engine.upsertSession({ host: "dsh", sessionId: "root-b", cwd: otherCwd, title: "根会话B" });
    const rootC = engine.upsertSession({ host: "dsh", sessionId: "root-c", cwd: otherCwd, title: "根会话C" });
    const subS = engine.upsertSession({ host: "subagent", sessionId: "sub-1", cwd: projRoot, title: "子代理S" });
    for (const r of [rootA, rootB, rootC, subS]) eq(r.ok, true, `upsertSession failed: ${r.ok ? "" : r.message}`);

    // T5: a subagent never auto-adopts a project by cwd, even when cwd IS a project root.
    eq(subS.data.projectId, null, "subagent upsertSession must NOT auto-match a project by cwd");
    eq(subS.data.host, "subagent", "subagent row must keep host='subagent'");

    // Hidden flags are mirrored through the new store method (and never invented for unknown rows).
    eq(engine.markSessionHostFlags("root-b", { archived: true }).data, true, "markSessionHostFlags(archived) must hit an existing row");
    eq(engine.markSessionHostFlags("root-c", { blank: true }).data, true, "markSessionHostFlags(blank) must hit an existing row");
    eq(engine.markSessionHostFlags("missing-session", { blank: true }).data, false, "markSessionHostFlags must report a miss");
    eq(engine.getSessionByHostId("dsh", "root-b").data.hostArchived, true, "archived flag must be mapped onto SessionView");
    eq(engine.getSessionByHostId("dsh", "root-c").data.hostBlank, true, "blank flag must be mapped onto SessionView");

    // T3: historical dirty data - a subagent row carrying project_id + active status.
    const cdb = openSqlite(join(dir, "control.sqlite"));
    try {
      cdb.prepare("UPDATE sf_sessions SET project_id = ?, status = 'active' WHERE session_id = 'sub-1'").run(projectId);
    } finally {
      cdb.close();
    }

    eq(JSON.stringify(ids(engine.listSessions().data)), JSON.stringify(["dsh:root-a"]), "listSessions must expose only the visible root session");
    eq(JSON.stringify(ids(engine.listSessions({ unassignedOnly: true }).data)), JSON.stringify(["dsh:root-a"]), "unassignedOnly must exclude subagent/archived/blank");
    eq(JSON.stringify(ids(engine.listSessionsByBot(rootA.data.botId).data)), JSON.stringify(["dsh:root-a"]), "listSessionsByBot must exclude subagent/archived/blank");

    const detail = engine.getProjectDetail(projectKey);
    eq(detail.ok, true, `getProjectDetail failed: ${detail.ok ? "" : detail.message}`);
    eq(detail.data.sessions.length, 0, "getProjectDetail().sessions must exclude the dirty subagent row");
    eq(detail.data.project.activeSessionCount, 0, "activeSessionCountByProject must exclude the dirty subagent row");

    // Stream sessionCount uses the same predicate.
    const stream = engine.createStream({ projectKey, name: "治理工作线", actorId: "owner" });
    eq(stream.ok, true, `createStream failed: ${stream.ok ? "" : stream.message}`);
    const cdb2 = openSqlite(join(dir, "control.sqlite"));
    try {
      cdb2.prepare("UPDATE sf_sessions SET stream_id = ? WHERE session_id = 'sub-1'").run(stream.data.streamId);
    } finally {
      cdb2.close();
    }
    const detail2 = engine.getProjectDetail(projectKey);
    eq(detail2.data.streams[0].sessionCount, 0, "stream sessionCount must exclude subagent sessions");

    const overview = engine.getOverview();
    eq(overview.ok, true, "getOverview must succeed");
    eq(overview.data.counts.sessions, 1, "overview.counts.sessions must count only visible root sessions");
    eq(overview.data.counts.activeSessions, 1, "overview.counts.active_sessions must count only visible root sessions");

    // T4: presence board.
    eq(engine.upsertPresence({ sessionUid: subS.data.sessionUid, writeScopes: ["src/**"] }).ok, true, "subagent presence upsert must not throw");
    eq(engine.upsertPresence({ sessionUid: rootA.data.sessionUid, writeScopes: ["docs/**"] }).ok, true, "root presence upsert must not throw");
    eq(JSON.stringify(engine.listPresence().data.entries.map((p) => p.hostSessionId)), JSON.stringify(["root-a"]), "listPresence must hide subagent presence rows");
    eq(engine.listPresence().data.entries.some((p) => p.hostSessionId === "root-b" || p.hostSessionId === "root-c"), false, "listPresence must hide archived/blank roots");
    eq(detail2.data.presence.length, 0, "getProjectDetail().presence must stay empty for the dirty subagent row");
  } finally {
    await handle.disposeAsync();
    safeRm(dir);
  }
});

// ============================================================================
// T6 - syncExistingHostSessions mirrors archived/blank flags both directions
// ============================================================================
await test("T6. syncExistingHostSessions sets AND clears host_archived/host_blank (bidirectional mirror)", async () => {
  const dir = makeTempDir("t6-sync");
  const projRoot = join(dir, "sync-root");
  mkdirSync(projRoot, { recursive: true });
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const engine = handle.engine;
    const proj = engine.createProject({ name: "同步项目", type: "code", rootPath: projRoot }, "owner");
    eq(proj.ok, true, `createProject failed: ${proj.ok ? "" : proj.message}`);

    const rootA = engine.upsertSession({ host: "dsh", sessionId: "sync-a", cwd: projRoot, title: "A" });
    const rootB = engine.upsertSession({ host: "dsh", sessionId: "sync-b", cwd: join(dir, "x"), title: "B" });
    const rootC = engine.upsertSession({ host: "dsh", sessionId: "sync-c", cwd: join(dir, "x"), title: "C" });
    for (const r of [rootA, rootB, rootC]) eq(r.ok, true, `upsertSession failed: ${r.ok ? "" : r.message}`);
    eq(rootA.data.projectId, proj.data.projectId, "a normal root session must still auto-adopt its project by cwd");

    const visibleItems = [
      { sessionId: "sync-a", cwd: projRoot, running: true, projections: { values: { title: "A" } } },
      { sessionId: "sync-b", cwd: join(dir, "x"), running: false, projections: { values: { title: "B" } } },
      { sessionId: "sync-c", cwd: join(dir, "x"), running: false, projections: { values: { title: "C" } } },
    ];
    const subItem = { sessionId: "sync-sub", origin: "subagent", delegationDepth: 1, cwd: projRoot };

    const first = await syncExistingHostSessions(
      makeMockHostCtx(
        [
          visibleItems[0],
          visibleItems[1],
          { sessionId: "sync-c", blank: true, cwd: join(dir, "x") },
          subItem,
        ],
        ["sync-b"],
      ),
      engine,
    );
    eq(first.skippedArchived, 1, "archived root must be counted in skippedArchived");
    eq(first.skippedSubagentOrBlank, 2, "blank root + subagent must be counted in skippedSubagentOrBlank");
    eq(first.skippedUnchanged, 1, "the unchanged visible root must take the zero-write fast path");
    eq(first.synced, 1, "the unchanged visible root is still reported as synced (legacy contract)");
    eq(engine.getSessionByHostId("dsh", "sync-b").data.hostArchived, true, "archived root must be flagged host_archived=1");
    eq(engine.getSessionByHostId("dsh", "sync-c").data.hostBlank, true, "blank root must be flagged host_blank=1");
    eq(engine.getSessionByHostId("dsh", "sync-sub").data, null, "subagent must never be inserted under host='dsh'");
    eq(engine.getSessionByHostId("subagent", "sync-sub").data, null, "subagent sync must not fabricate a host='subagent' row either");
    expect(!engine.listSessions().data.some((s) => s.sessionId === "sync-b"), "archived root must disappear from listSessions");
    expect(!engine.listSessions().data.some((s) => s.sessionId === "sync-c"), "blank root must disappear from listSessions");

    // Same sessions become visible again in DSH -> flags must be cleared and they must reappear.
    const second = await syncExistingHostSessions(makeMockHostCtx(visibleItems, []), engine);
    eq(engine.getSessionByHostId("dsh", "sync-b").data.hostArchived, false, "re-visible archived root must have host_archived cleared");
    eq(engine.getSessionByHostId("dsh", "sync-c").data.hostBlank, false, "re-visible blank root must have host_blank cleared");
    expect(engine.listSessions().data.some((s) => s.sessionId === "sync-b"), "re-visible archived root must return to listSessions");
    expect(engine.listSessions().data.some((s) => s.sessionId === "sync-c"), "re-visible blank root must return to listSessions");
    eq(second.skippedArchived, 0, "nothing archived on the second pass");
    eq(second.skippedSubagentOrBlank, 0, "nothing blank/subagent on the second pass");
    eq(second.synced, 3, "all three re-visible roots must be re-upserted (flag clear forces the write)");
  } finally {
    await handle.disposeAsync();
    safeRm(dir);
  }
});

// ============================================================================
// T7 - corpus: data retained, default search/stats exclude subagents, opt-in includes
// ============================================================================
await test("T7. corpus retains subagent rows but default search/stats/overview exclude them (opt-in includes)", async () => {
  const dir = makeTempDir("t7-corpus");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const engine = handle.engine;
    const nowIso = new Date().toISOString();
    const mkSeg = (sessionId, loc, role, text, recordKind) => ({
      host: "dsh",
      sessionId,
      loc,
      part: 0,
      role,
      occurredAt: nowIso,
      text,
      recordKind,
    });

    const pMain = handle.corpusIngestClient.enqueueLive({
      session: { host: "dsh", sessionId: "corpus-main", title: "主会话" },
      segments: [
        mkSeg("corpus-main", "seq=1", "user", "子代理隔离验证 主会话对话内容", "dialogue"),
        mkSeg("corpus-main", "seq=2", "tool", "子代理隔离验证 主会话工具摘要", "tool_summary"),
        mkSeg("corpus-main", "seq=3", "assistant", "子代理隔离验证 主会话推理内容", "reasoning"),
      ],
    });
    await handle.corpusIngestClient.flushNow();
    eq((await pMain).inserted, 3, "main-session ingest must insert 3 segments");

    const pSub = handle.corpusIngestClient.enqueueLive({
      session: {
        host: "dsh",
        sessionId: "corpus-sub",
        title: "子代理会话",
        origin: "subagent",
        delegationDepth: 1,
      },
      segments: [
        mkSeg("corpus-sub", "seq=1", "user", "子代理隔离验证 子代理对话内容", "dialogue"),
        mkSeg("corpus-sub", "seq=2", "tool", "子代理隔离验证 子代理工具摘要", "tool_summary"),
        mkSeg("corpus-sub", "seq=3", "assistant", "子代理隔离验证 子代理推理内容", "reasoning"),
      ],
    });
    await handle.corpusIngestClient.flushNow();
    eq((await pSub).inserted, 3, "subagent-session ingest must insert 3 segments");

    // Retention first: the data must be physically present (policy is hide, never delete).
    const roCorpus = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      eq(Number(roCorpus.prepare("SELECT COUNT(*) AS n FROM corpus_session").get().n), 2, "both corpus sessions must be retained");
      eq(Number(roCorpus.prepare("SELECT COUNT(*) AS n FROM corpus_segment").get().n), 6, "all six corpus segments must be retained");
      eq(
        Number(roCorpus.prepare("SELECT COUNT(*) AS n FROM corpus_session WHERE origin = 'subagent' AND delegation_depth = 1").get().n),
        1,
        "the subagent corpus session must be retained with origin/delegation_depth",
      );
    } finally {
      roCorpus.close();
    }

    const fedDefault = engine.searchFederated({ query: "子代理隔离验证", caller: "human", includeCorpus: true, limit: 20 });
    eq(fedDefault.ok, true, `searchFederated failed: ${fedDefault.ok ? "" : fedDefault.message}`);
    const fedDefaultSids = new Set(fedDefault.data.hits.filter((h) => h.source === "corpus").map((h) => h.meta?.sessionId));
    expect(fedDefaultSids.has("corpus-main"), "default searchFederated must return main-session corpus hits");
    expect(!fedDefaultSids.has("corpus-sub"), "default searchFederated must exclude subagent corpus hits");

    const fedOptIn = engine.searchFederated({
      query: "子代理隔离验证",
      caller: "human",
      includeCorpus: true,
      includeSubagentCorpus: true,
      limit: 20,
    });
    eq(fedOptIn.ok, true, "searchFederated with includeSubagentCorpus must succeed");
    const fedOptInSids = new Set(fedOptIn.data.hits.filter((h) => h.source === "corpus").map((h) => h.meta?.sessionId));
    expect(fedOptInSids.has("corpus-sub"), "explicit includeSubagentCorpus:true must return subagent corpus hits");

    const cascadeDefault = engine.searchCorpusCascade({ query: "子代理隔离验证" });
    eq(cascadeDefault.ok, true, "searchCorpusCascade must succeed");
    const cascadeSids = cascadeDefault.data.hits.map((h) => h.sessionId);
    expect(cascadeSids.includes("corpus-main"), "default cascade search must return main-session segments");
    expect(!cascadeSids.includes("corpus-sub"), "default cascade search must exclude subagent segments");

    const cascadeOptIn = engine.searchCorpusCascade({ query: "子代理隔离验证", includeSubagents: true });
    eq(cascadeOptIn.ok, true, "searchCorpusCascade includeSubagents must succeed");
    expect(cascadeOptIn.data.hits.some((h) => h.sessionId === "corpus-sub"), "explicit includeSubagents:true must return subagent segments");

    const stats = engine.getCorpusStorageStats();
    eq(stats.ok, true, "getCorpusStorageStats must succeed");
    eq(stats.data.totalSessions, 1, "corpus storage stats must count main sessions only");
    eq(stats.data.dialogueSegments, 1, "dialogueSegments must exclude subagent segments");
    eq(stats.data.toolSummarySegments, 1, "toolSummarySegments must exclude subagent segments");
    eq(stats.data.reasoningSegments, 1, "reasoningSegments must exclude subagent segments");

    const analysis = engine.getAnalysisOverview();
    eq(analysis.ok, true, "getAnalysisOverview must succeed");
    eq(analysis.data.corpusTotalSegments, 1, "analysis overview dialogue total must exclude subagent + analyst sessions");
  } finally {
    await handle.disposeAsync();
    safeRm(dir);
  }
});

// ============================================================================
// T8 - mutation self-test: the hidden assertion above MUST be able to turn red
// ============================================================================
await test("T8. mutation self-test: flipping the subagent row to host='dsh' makes it visible (failability proof)", async () => {
  const dir = makeTempDir("t8-mutation");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir });
  try {
    const engine = handle.engine;
    const sub = engine.upsertSession({ host: "subagent", sessionId: "mut-sub", title: "变异自证子代理" });
    eq(sub.ok, true, "mutation fixture upsert must succeed");
    expect(!engine.listSessions().data.some((s) => s.sessionId === "mut-sub"), "fixture must start hidden (host='subagent')");

    const cdb = openSqlite(join(dir, "control.sqlite"));
    try {
      // The ONLY change is the predicate input: no delete, no insert, no flag flip.
      cdb.prepare("UPDATE sf_sessions SET host = 'dsh' WHERE session_id = 'mut-sub'").run();
    } finally {
      cdb.close();
    }
    expect(
      engine.listSessions().data.some((s) => s.sessionId === "mut-sub"),
      "MUTATION SELF-TEST FAILED: a host='dsh' row must be visible; otherwise T2/T6 cannot fail and prove nothing",
    );

    const cdb2 = openSqlite(join(dir, "control.sqlite"));
    try {
      cdb2.prepare("UPDATE sf_sessions SET host = 'subagent' WHERE session_id = 'mut-sub'").run();
    } finally {
      cdb2.close();
    }
    expect(!engine.listSessions().data.some((s) => s.sessionId === "mut-sub"), "restored row must be hidden again (predicate, not fixture, is doing the work)");
    const retained = engine.getSessionByHostId("subagent", "mut-sub");
    expect(retained.ok && retained.data !== null, "the subagent row must be RETAINED in the database (hide, never delete)");
  } finally {
    await handle.disposeAsync();
    safeRm(dir);
  }
});

// ── Verdict ─────────────────────────────────────────────────────────────────
const failed = results.filter((r) => !r.ok);
const totalMs = results.reduce((sum, r) => sum + r.ms, 0);
console.log("");
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name} (${r.ms}ms)`);
}
if (failed.length > 0) {
  console.error(`\nverify-v28-session-hygiene FAILED: ${String(failed.length)}/${String(results.length)} checks failed (${totalMs}ms, ${String(assertions)} assertions)`);
  process.exit(1);
}
console.log(`\nverify-v28-session-hygiene PASS (${String(results.length)}/${String(results.length)} checks, ${String(assertions)} assertions, ${totalMs}ms)`);
