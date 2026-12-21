#!/usr/bin/env node
/**
 * SuperFish v2.6 Performance & Interaction Acceptance Suite (`scripts/verify-v26-perf.mjs`).
 *
 * Anti-false-green design (docs/06 §六铁律):
 *  1. FAILABILITY — every assertion is a predicate that CAN turn red: an EXPLAIN plan that loses its
 *     index, a cache that serves a stale row, a wrong HTTP status code, a probe that runs twice.
 *     There is no "log and continue": any assertion failure exits 1.
 *  2. ISOLATION — every database lives in a fresh `os.tmpdir()` directory and is deleted in `finally`.
 *     No production path is ever opened read-write (and none is opened at all by this suite).
 *  3. ARTIFACT TRUTH — everything is exercised through `lib/index.js` (the shipped bundle), never
 *     through `src/**`, so a build that silently misses a file cannot pass.
 *
 * Coverage:
 *   T1. PRAGMA tuning + the 3 index-heavy migrations (control v19 / memory v9 / corpus v5),
 *       `sqlite_stat1`, `cache_size` / `temp_store` and `foreign_key_check` = 0.
 *   T2. Query-plan anti-regression (`EXPLAIN QUERY PLAN`) on the six hottest reads.
 *   T3. `EngineCache` strong consistency + cross-connection `PRAGMA data_version` fallback.
 *   T4. `DELETE /settings/deciders/:id` full status matrix + all 8 `DECIDER_KINDS`.
 *   T5. `GET /llm/models` 3 s hard timeout + SWR cache + `?refresh=1`.
 *   T6. `GET /storage/reconcile` 60 s soft TTL + `?force=1` + zero false `vault_root_missing`.
 *   T7. `backupSqlite` through the mutation-tracking proxy (`POST /backup/run`, fast + full).
 *   T8. `CorpusBackfillScheduler` snapshot zero-DB-roundtrip, DSH `maxAgeDays` anti-rescan and
 *       automatic-round panel-activity yielding.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  applyForTest,
  backupSqlite,
  CorpusBackfillScheduler,
  CorpusV3Store,
  createDefaultHostAdapters,
  openSqlite,
  SqliteStorage,
} = hostBundle;

// ── Harness ──────────────────────────────────────────────────────────────────
const results = [];

async function test(name, fn) {
  const startedMs = Date.now();
  try {
    await fn();
    const ms = Date.now() - startedMs;
    results.push({ name, ok: true, ms });
    console.log(`  ✓ ${name} (${ms}ms)`);
  } catch (err) {
    const ms = Date.now() - startedMs;
    results.push({ name, ok: false, ms, error: err });
    console.error(`  ✗ ${name} (${ms}ms)`);
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
  }
}

function makeTempDir(tag) {
  const dir = join(
    tmpdir(),
    `sf-v26-perf-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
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

function planText(db, sql, params = []) {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
  return rows.map((r) => String(r.detail ?? "")).join(" | ");
}

/**
 * Runs a production storage API on a throw-away DB and records every SQL string it prepares.
 * T2 plans those captured statements (never hand-copied SQL), so a production query change
 * cannot silently pass against a stale test copy.
 */
function capturePreparedSql(db, fn) {
  const original = db.prepare.bind(db);
  const captured = [];
  db.prepare = (sql) => {
    captured.push(String(sql));
    return original(sql);
  };
  try {
    fn();
  } finally {
    db.prepare = original;
  }
  return captured;
}

function assertNoTempBTree(plan, label) {
  assert.equal(
    /TEMP B-TREE/i.test(plan),
    false,
    `${label}: query plan must not materialize a TEMP B-TREE — ${plan}`,
  );
}

function scalar(db, sql, params = []) {
  const row = db.prepare(sql).get(...params);
  if (!row) return null;
  return Object.values(row)[0];
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const OWNER_PEER = { principal: { kind: "owner" } };
const GUEST_PEER = { principal: { kind: "viewer" } };

// `listen(0)` on Windows can hand out a port on Chromium/undici's blocked-port list, which makes
// fetch fail with `bad port` (seen as a flaky `TypeError: fetch failed`). Re-bind until safe
// (same pattern as verify-m5).
const FORBIDDEN_HTTP_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101,
  102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389,
  427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636,
  989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);
async function listenOnSafePort(server) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    const boundPort = address && typeof address === "object" ? address.port : 0;
    if (boundPort > 0 && !FORBIDDEN_HTTP_PORTS.has(boundPort)) return boundPort;
    await new Promise((resolveClose) => server.close(resolveClose));
  }
  throw new Error("verify-v26-perf: could not bind a fetch-safe ephemeral port after 10 attempts");
}

/** Real loopback HTTP server over `panelHandler` with switchable peer (owner / non-owner). */
async function startPanelServer(panelHandler) {
  let peer = OWNER_PEER;
  const server = createServer((req, res) => {
    void panelHandler(req, res, peer);
  });
  const port = await listenOnSafePort(server);
  const base = `http://127.0.0.1:${port}/superfish/api`;

  async function request(method, path, body) {
    const rawBody = body === undefined ? undefined : JSON.stringify(body);
    const resp = await fetch(`${base}${path}`, {
      method,
      headers: rawBody === undefined ? {} : { "content-type": "application/json; charset=utf-8" },
      body: rawBody,
    });
    const text = await resp.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: resp.status, json, text };
  }

  return {
    base,
    request,
    setOwner(isOwner) {
      peer = isOwner ? OWNER_PEER : GUEST_PEER;
    },
    async close() {
      await new Promise((resolveClose) => server.close(resolveClose));
    },
  };
}

// ── The 24 v2.6 indexes, by database ─────────────────────────────────────────
const V26_CONTROL_INDEXES = [
  "idx_sf_sessions_analyst",
  "idx_sf_sessions_status",
  "idx_sf_sessions_stream",
  "idx_sf_triage_hv_undistilled",
  "idx_sf_abi_doc_claimed",
  "idx_sf_abi_item_status",
  "idx_sf_analysis_batches_created",
  "idx_sf_timeline_links_session",
  "idx_sf_ai_tasks_decider",
  "idx_sf_function_ops_fn_op",
  "idx_sf_attention_dedup",
];
const V26_MEMORY_INDEXES = [
  "idx_mem_entries_status_updated",
  "idx_mem_entries_active_ai_updated",
  "idx_vault_doc_updated",
  "idx_vault_link_doc_res",
  "idx_vault_link_version_res",
  "idx_mem_outcome_signals_created",
];
const V26_CORPUS_INDEXES = [
  "ix_cseg_dialogue_host_sess",
  "ix_cseg_record_kind",
  "ix_cseg_fts_eligible",
  "ix_cseg_host_sess_offset_live",
  "ix_cses_analyst_lookup",
  "ix_cses_last_event_at",
  "ix_csrc_ingested_desc",
];

// ── T1 · PRAGMA tuning + the 3 pure-index migrations ─────────────────────────
await test("T1. 3 index-heavy migrations (control v19 / memory v9 / corpus v5) + PRAGMA tuning + sqlite_stat1", () => {
  const dir = makeTempDir("t1-pragma");
  let st = null;
  try {
    st = SqliteStorage.open({ dataDir: dir });
    const health = st.getMigrationHealth();
    assert.equal(health.control.ok, true, `control migration health failed: ${JSON.stringify(health.control)}`);
    assert.equal(health.memory.ok, true, `memory migration health failed: ${JSON.stringify(health.memory)}`);
    assert.equal(health.corpus.ok, true, `corpus migration health failed: ${JSON.stringify(health.corpus)}`);
    // v2.7 final assembly: control gained `0008_v27_scorecard_governance.sql` (superfish-2's alias
    // table), so the exact ceiling moved 7 -> 8. v2.8 session identity tiering added
    // `0009_v28_session_visibility.sql` (host_archived / host_blank), moving it 8 -> 9.
    // v2.9 room-message image attachments added `0010_v29_room_message_attachments.sql`
    // (attachments_json), moving it 9 -> 10. v2.9 admission review added
    // `memory/0007_v29_admission_note_and_ai_delegation.sql` (admission_note / ai_delegation_json),
    // moving memory 6 -> 7. Corpus is unchanged by these lines.
    // v2.9 loop closure added `0011_v29_loop_closure.sql` (sf_function_outcome_samples +
    // sf_function_revisions boundary snapshot columns), moving control 10 -> 11.
    // v3.0 honest steering receipts added `0012_v30_steering_delivery_honesty.sql`
    // (queued/unavailable delivery_status values via lossless sf_room_messages rebuild), moving control 11 -> 12.
    // v3.1 KR governance added `0013_v31_kr_governance.sql` (KR proposals/deliveries + KR/root columns),
    // moving control 12 -> 13; patrol follow-ups added `0014_v31_patrol_followups.sql`
    // (sf_patrol_followups / sf_patrol_followup_urges), moving control 13 -> 14.
    // v3.2 remote station added `0015_v32_remote_station.sql` (sf_runtime_nodes / sf_station_tasks /
    // sf_bots.runtime_node_id), moving control 14 -> 15.
    // v3.3 membership runtime scope added `0016_v33_membership_runtime.sql` (membership runtime_node_id
    // + backfill/clear legacy bots column + room+membership task uniqueness), moving control 15 -> 16.
    // R-09 root-unbind integrity added `0017_v34_root_unbind_integrity.sql` (delivery root SET NULL),
    // moving control 16 -> 17. Wave2 added `0018_v35_storage_perf_indexes.sql` (6 high-frequency
    // index groups) and `0019_v35_store_schema_adoption.sql` (library/companion schema adoption),
    // moving control 17 -> 19. ADR-2 added `0020_v36_delegations.sql` (thin delegation ledger +
    // wakeup/transition/cursor/budget tables), moving control 19 -> 20. v3.7 added
    // `0021_v37_tool_carrier_bot.sql` (sf_bots.kind + carrier/flagship triggers), moving 20 -> 21.
  assert.equal(health.control.version, 30, `control must be exactly v30 (0017 root + 0018 indexes + 0019 store adoption + 0020 delegations + 0021 bot kind + 0022 tool carrier grants + 0023 avatar phase1a + 0024 avatar phase1b + 0025 companion self + 0026 companion action capabilities + 0027 companion attempts + 0028 companion core memory + 0029 companion thread summaries + 0030 companion capability registry), got ${health.control.version}`);
    // v3.1 vault editor added `memory/0008_v31_vault_trash.sql` (vault_trash / vault_trash_versions),
    // moving memory 7 -> 8. Corpus is unchanged by that line.
    // Wave2 added `memory/0009_v35_mem_access_retention.sql` (idx_mem_access_ts + rollup tables),
    // moving memory 8 -> 9; `corpus/0005_v35_tool_stats_json_guard.sql` adds JSON write guards,
    // moving corpus 4 -> 5.
    assert.equal(health.memory.version, 9, `memory must be exactly v9 (0008 vault trash + 0009 mem_access retention), got ${health.memory.version}`);
    assert.equal(health.corpus.version, 5, `corpus must be exactly v5 (0004 perf indexes + 0005 JSON guard), got ${health.corpus.version}`);

    const handleSets = [
      ["control", st.controlDb, V26_CONTROL_INDEXES, -32768],
      ["memory", st.memoryDb, V26_MEMORY_INDEXES, -32768],
      ["corpus", st.corpusDb, V26_CORPUS_INDEXES, -65536],
    ];
    for (const [label, db, expected, expectedCacheKiB] of handleSets) {
      // 1. Every v2.6 index physically exists (a missing one silently restores the 1,000x regression).
      const present = new Set(
        db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
          .all()
          .map((r) => String(r.name)),
      );
      for (const idx of expected) {
        assert.ok(present.has(idx), `${label}: v2.6 index ${idx} is missing`);
      }
      const unexpectedPartial = expected.filter((idx) => {
        const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(idx);
        return row && /WHERE/i.test(String(row.sql)) && !String(row.sql).includes("WHERE");
      });
      assert.equal(unexpectedPartial.length, 0, `malformed index definition in ${label}`);

      // 2. ANALYZE ran: without sqlite_stat1 the planner re-regresses (root cause of the 1,275x pull).
      const statTable = scalar(db, "SELECT count(*) AS n FROM sqlite_master WHERE name = 'sqlite_stat1'");
      assert.equal(Number(statTable), 1, `${label}: sqlite_stat1 table must exist after migration`);
      assert.ok(
        Number(scalar(db, "SELECT count(*) AS n FROM sqlite_stat1")) > 0,
        `${label}: sqlite_stat1 must hold real planner statistics (ANALYZE ran)`,
      );

      // 3. Connection-local tuning is actually in effect on the production handle.
      assert.equal(
        Number(scalar(db, "PRAGMA cache_size")),
        expectedCacheKiB,
        `${label}: PRAGMA cache_size must be ${String(expectedCacheKiB)} KiB`,
      );
      assert.equal(Number(scalar(db, "PRAGMA temp_store")), 2, `${label}: PRAGMA temp_store must be 2 (MEMORY)`);
      assert.ok(Number(scalar(db, "PRAGMA mmap_size")) > 0, `${label}: PRAGMA mmap_size must be enabled`);

      // 4. The index migrations are index-only: zero FK violations, integrity intact.
      assert.equal(
        db.prepare("PRAGMA foreign_key_check").all().length,
        0,
        `${label}: PRAGMA foreign_key_check must report 0 violations`,
      );
      assert.equal(String(scalar(db, "PRAGMA integrity_check")), "ok", `${label}: integrity_check must be ok`);
    }

    // v3.2 remote station bumps control schema_edition to v3.2-unified; memory stayed at v2.5-unified.
    assert.equal(
      String(scalar(st.controlDb, "SELECT value FROM sf_meta WHERE key = 'schema_edition'")),
      "v3.2-unified",
      "control schema_edition must be v3.2-unified after 0015_v32_remote_station",
    );
    assert.equal(
      String(scalar(st.memoryDb, "SELECT value FROM mem_meta WHERE key = 'schema_edition'")),
      "v2.5-unified",
      "memory schema_edition must stay v2.5-unified for a pure-index migration",
    );
  } finally {
    try {
      st?.close();
    } catch {
      /* ignore */
    }
    safeRm(dir);
  }
});

// ── T2 · Query-plan anti-regression ──────────────────────────────────────────
await test("T2. EXPLAIN QUERY PLAN anti-regression on the 6 hottest reads captured from production APIs (0 TEMP B-TREE)", () => {
  const dir = makeTempDir("t2-plan");
  let st = null;
  try {
    st = SqliteStorage.open({ dataDir: dir });

    // 2a. probeFtsSamples: the production constant exported by `corpus-v3-store.ts`
    //     (`CorpusV3Store.FTS_SAMPLE_SEEK_SQL`) must anchor on the INTEGER PRIMARY KEY and never sort.
    const ftsSeekSql = String(CorpusV3Store.FTS_SAMPLE_SEEK_SQL || "");
    assert.ok(
      ftsSeekSql.includes("FROM corpus_segment") && ftsSeekSql.includes("LIMIT 1"),
      `production CORPUS_FTS_SAMPLE_SEEK_SQL must be loadable from lib/index.js — got: ${ftsSeekSql.slice(0, 120)}`,
    );
    const ftsPlan = planText(st.corpusDb, ftsSeekSql, [1]);
    assert.match(ftsPlan, /INTEGER PRIMARY KEY/i, `probeFtsSamples must seek the rowid PK — ${ftsPlan}`);
    assertNoTempBTree(ftsPlan, "probeFtsSamples");

    // 2b. getAnalysisOverview: analyst-exclusion subtraction must stay covering (no 133k random
    //     table lookups, no table scan of corpus_segment). SQL is captured from the real call.
    const overviewSqls = capturePreparedSql(st.corpusDb, () => { st.getAnalysisOverview(); });
    const overviewSql = overviewSqls.find(
      (sql) => /FROM corpus_segment/.test(sql) && /corpus_session s/.test(sql) && /COALESCE\(/.test(sql),
    );
    assert.ok(
      overviewSql,
      `getAnalysisOverview must execute the coverage-subtraction SQL through the captured corpus connection; got ${overviewSqls.length} statement(s)`,
    );
    const overviewPlan = planText(st.corpusDb, overviewSql);
    assertNoTempBTree(overviewPlan, "getAnalysisOverview");
    assert.equal(
      /\bSCAN corpus_segment\b(?!\s+USING)/i.test(overviewPlan),
      false,
      `getAnalysisOverview must not full-scan corpus_segment — ${overviewPlan}`,
    );
    assert.match(
      overviewPlan,
      /ix_cseg_dialogue_id|ix_cseg_dialogue_host_sess|ix_cses_analyst_lookup/i,
      `getAnalysisOverview must be answered from the v2.6 covering partial indexes — ${overviewPlan}`,
    );

    // 2c. pullNextAnalysisBatch("corpus_triage"): the pinned ordered walk over the dialogue index.
    //     SQL + LIMIT parameter are captured from the real storage call (pageSize = max(batchSize*3, 200)).
    const triageSqls = capturePreparedSql(st.corpusDb, () => {
      st.pullNextAnalysisBatch({ groupKind: "corpus_triage", batchSize: 20 });
    });
    const triageSql = triageSqls.find(
      (sql) => /FROM corpus_segment c\b/.test(sql) && /INDEXED BY ix_cseg_dialogue_id/.test(sql),
    );
    assert.ok(
      triageSql,
      `pullNextAnalysisBatch(corpus_triage) must execute the INDEXED BY ix_cseg_dialogue_id query; got ${triageSqls.length} statement(s)`,
    );
    const triagePlan = planText(st.corpusDb, triageSql, [200]);
    assert.match(triagePlan, /ix_cseg_dialogue_id/i, `triage pull must use ix_cseg_dialogue_id — ${triagePlan}`);
    assertNoTempBTree(triagePlan, "pullNextAnalysisBatch(corpus_triage)");

    // 2d. listMemories: the (status, updated_at DESC) index must remove the sort entirely.
    const memoriesSqls = capturePreparedSql(st.memoryDb, () => { st.listMemories({ limit: 150 }); });
    const memoriesSql = memoriesSqls.find(
      (sql) => /FROM mem_entries e\b/.test(sql) && /ORDER BY e\.updated_at DESC/.test(sql),
    );
    assert.ok(
      memoriesSql,
      `listMemories must execute the active-status ordered query; got ${memoriesSqls.length} statement(s)`,
    );
    const memoriesPlan = planText(st.memoryDb, memoriesSql, [150]);
    assert.match(
      memoriesPlan,
      /idx_mem_entries_status_updated/i,
      `listMemories must use idx_mem_entries_status_updated — ${memoriesPlan}`,
    );
    assertNoTempBTree(memoriesPlan, "listMemories");

    // 2e. listAudits: ordered by the pre-existing ts DESC index, no sorter.
    const auditsSqls = capturePreparedSql(st.controlDb, () => { st.listAudits(50); });
    const auditsSql = auditsSqls.find((sql) => /FROM sf_audit\b/.test(sql) && /ORDER BY ts DESC/.test(sql));
    assert.ok(auditsSql, `listAudits must execute the ts DESC query; got ${auditsSqls.length} statement(s)`);
    const auditsPlan = planText(st.controlDb, auditsSql, [50]);
    assert.match(auditsPlan, /idx_sf_audit_ts/i, `listAudits must walk idx_sf_audit_ts — ${auditsPlan}`);
    assertNoTempBTree(auditsPlan, "listAudits");

    // 2f. getCorpusLatestEventAt: the split MAX() form must resolve MAX(last_event_at) by index.
    const latestSqls = capturePreparedSql(st.corpusDb, () => { st.getCorpusLatestEventAt(); });
    const latestSql = latestSqls.find(
      (sql) => /MAX\(last_event_at\)/.test(sql) && /MAX\(started_at\)/.test(sql),
    );
    assert.ok(
      latestSql,
      `getCorpusLatestEventAt must execute the split MAX() query; got ${latestSqls.length} statement(s)`,
    );
    const latestPlan = planText(st.corpusDb, latestSql);
    assert.match(latestPlan, /ix_cses_last_event_at/i, `getCorpusLatestEventAt must use ix_cses_last_event_at — ${latestPlan}`);
    assertNoTempBTree(latestPlan, "getCorpusLatestEventAt");

    // 2g. MUTATION CONTROL (docs/06 rule 1: a gate that cannot turn red is not a gate).
    //     Drop the very indexes asserted above on this throw-away copy and prove the plans DEGRADE:
    //     if these checks were vacuous, the degraded plans would still look "green".
    st.memoryDb.exec("DROP INDEX idx_mem_entries_status_updated");
    const mutatedMemories = planText(st.memoryDb, memoriesSql, [150]);
    assert.equal(
      mutatedMemories.includes("idx_mem_entries_status_updated"),
      false,
      `mutation control: the dropped index must disappear from the plan — ${mutatedMemories}`,
    );
    assert.match(
      mutatedMemories,
      /TEMP B-TREE/i,
      `mutation control: without the index, listMemories MUST sort in a TEMP B-TREE — ${mutatedMemories}`,
    );

    st.controlDb.exec("DROP INDEX idx_sf_audit_ts");
    const mutatedAudits = planText(st.controlDb, auditsSql, [50]);
    assert.equal(
      mutatedAudits.includes("idx_sf_audit_ts"),
      false,
      `mutation control: the dropped audit index must disappear from the plan — ${mutatedAudits}`,
    );

    // The corpus read handle is deliberately READ-ONLY (production contract), so the corpus-side
    // mutation control uses its own writable connection to the same throw-away file.
    const corpusMut = openSqlite(join(dir, "corpus.sqlite"), { profile: "corpus_rw" });
    try {
      corpusMut.exec("DROP INDEX ix_cses_last_event_at");
      const mutatedLatest = planText(corpusMut, latestSql);
      assert.equal(
        mutatedLatest.includes("ix_cses_last_event_at"),
        false,
        `mutation control: the dropped corpus session index must disappear from the plan — ${mutatedLatest}`,
      );

      // The `INDEXED BY` pinning is load-bearing: with the index gone, SQLite must refuse the query
      // instead of silently falling back to a full scan (which is what the 1,275x regression was).
      corpusMut.exec("DROP INDEX ix_cseg_dialogue_id");
      assert.throws(
        () => planText(corpusMut, triageSql, [200]),
        /no such index/i,
        "mutation control: `INDEXED BY ix_cseg_dialogue_id` must be a hard requirement, not a hint",
      );
    } finally {
      corpusMut.close();
    }
  } finally {
    try {
      st?.close();
    } catch {
      /* ignore */
    }
    safeRm(dir);
  }
});

// ── T3 · EngineCache strong consistency + cross-connection data_version ──────
await test("T3. EngineCache write-invalidation (zero dirty read) + cross-connection PRAGMA data_version", async () => {
  const dir = makeTempDir("t3-cache");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;

    // 3a. A repeated read inside one generation is served from the very same cached object.
    const first = engine.listProjects();
    assert.equal(first.ok, true);
    const second = engine.listProjects();
    assert.equal(second.ok, true);
    assert.equal(
      second.data,
      first.data,
      "a second read in the same generation must be a cache hit (identical array reference)",
    );

    // 3b. ANY write (here createProject) must be visible on the very next read: zero dirty read.
    const created = engine.createProject({ name: "v2.6 缓存一致性验证项目", type: "code" }, "owner");
    assert.equal(created.ok, true, `createProject failed: ${created.code ?? ""} ${created.message ?? ""}`);
    const third = engine.listProjects();
    assert.equal(third.ok, true);
    assert.notEqual(third.data, first.data, "a committed write must invalidate the cached array reference");
    assert.ok(
      third.data.some((p) => p.name === "v2.6 缓存一致性验证项目"),
      "the freshly created project must be present on the next read (no stale snapshot)",
    );

    // 3c. A second, independent connection commits to corpus.sqlite. The main (read-only) handle
    //     must notice through `PRAGMA data_version` and drop its corpus-derived cache slot.
    const corpusPath = join(dir, "corpus.sqlite");
    const beforeOverview = engine.getAnalysisOverview();
    assert.equal(beforeOverview.ok, true);
    const genBefore = engine.storage.getGenerations();

    const external = openSqlite(corpusPath, { profile: "corpus_rw" });
    try {
      external.exec(`
        INSERT OR REPLACE INTO corpus_session (host, session_id, sid8, title, origin)
        VALUES ('dsh', 'sess-v26-cache-probe', 'v26cache', '跨连接 data_version 探针', 'main');
        INSERT OR REPLACE INTO corpus_segment
          (host, session_id, loc, part, role, occurred_at, text, chars, raw_sha256, stored_sha256,
           byte_from, byte_to, offset_space, shadowed, ingested_at, fts_tokens)
        VALUES ('dsh', 'sess-v26-cache-probe', 'turn=1/step=1', 0, 'user',
                '2026-12-14T00:00:00.000Z', 'data_version 兜底探针', 9,
                '${"a".repeat(64)}', '${"b".repeat(64)}', 0, 9, 'live', 0,
                '2026-12-14T00:00:01.000Z', 'data version probe');
      `);
    } finally {
      external.close();
    }

    const genAfter = engine.storage.getGenerations();
    assert.ok(
      genAfter.corpusGen > genBefore.corpusGen,
      `corpusGen must advance after a foreign commit (data_version fallback): ${String(genBefore.corpusGen)} -> ${String(genAfter.corpusGen)}`,
    );

    const afterOverview = engine.getAnalysisOverview();
    assert.equal(afterOverview.ok, true);
    assert.notEqual(
      afterOverview.data,
      beforeOverview.data,
      "the corpus-derived cache slot must be invalidated by the foreign commit",
    );
    assert.equal(
      afterOverview.data.corpusTotalSegments,
      beforeOverview.data.corpusTotalSegments + 1,
      "the foreign-connection row must be counted immediately (no stale corpus snapshot)",
    );

    // 3d. And the mem/control generation counters never collide with the corpus counter.
    assert.ok(genAfter.controlGen >= genBefore.controlGen, "controlGen must be monotonic");
    assert.ok(genAfter.memoryGen >= genBefore.memoryGen, "memoryGen must be monotonic");
  } finally {
    try {
      await handle.dispose?.();
    } catch {
      /* ignore */
    }
    safeRm(dir);
  }
});

// ── T4 · DELETE /settings/deciders/:id full status matrix + 8 kinds ─────────
await test("T4. DELETE /settings/deciders/:id — 8 DECIDER_KINDS, 403/409/200/404 + event/audit trace", async () => {
  const DECIDER_KINDS = [
    "distill",
    "extract",
    "review",
    "assign",
    "function_candidate",
    "taste_distill",
    "function_draft",
    "memory_consolidate",
  ];
  const dir = makeTempDir("t4-deciders");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir, aiWorkerEnabled: false });
  const server = await startPanelServer(handle.panelHandler);
  try {
    const { engine } = handle;
    const controlDb = engine.storage.controlDb;

    // 4a. All 8 DECIDER_KINDS are creatable through the real HTTP route.
    const createdIds = [];
    for (const kind of DECIDER_KINDS) {
      const res = await server.request("POST", "/settings/deciders", {
        kind,
        tierTag: "standard",
        targetKind: "model",
        targetRef: `model:probe/${kind}`,
        actor: "owner",
      });
      assert.equal(res.status, 201, `POST decider kind=${kind} must answer 201, got ${res.status}: ${res.text}`);
      assert.equal(res.json?.ok, true);
      createdIds.push(String(res.json.data.deciderId));
    }
    assert.equal(new Set(createdIds).size, 8, "eight distinct deciders must be created");
    const overview = await server.request("GET", "/settings/overview");
    assert.equal(overview.status, 200);
    const overviewKinds = new Set((overview.json?.data?.deciders ?? []).map((d) => String(d.kind)));
    for (const kind of DECIDER_KINDS) {
      assert.ok(overviewKinds.has(kind), `settings overview must expose decider kind ${kind}`);
    }

    // 4b. Unauthenticated (non-owner peer) delete -> 403 OWNER_REQUIRED, nothing removed.
    const victim = createdIds[0];
    server.setOwner(false);
    const denied = await server.request("DELETE", `/settings/deciders/${victim}`);
    server.setOwner(true);
    assert.equal(denied.status, 403, `non-owner DELETE must answer 403, got ${denied.status}: ${denied.text}`);
    assert.equal(denied.json?.error?.code, "OWNER_REQUIRED");
    assert.equal(
      Number(scalar(controlDb, "SELECT count(*) AS n FROM sf_deciders WHERE decider_id = ?", [victim])),
      1,
      "a denied delete must not remove the decider",
    );

    // 4c. A `running` AI task referencing the decider -> 409 DECIDER_IN_USE, row preserved.
    const inUse = createdIds[1];
    const enqueued = engine.enqueueAiTask({ kind: "taste_distill", payload: { probe: "decider_in_use" } });
    assert.equal(enqueued.ok, true, `enqueueAiTask failed: ${enqueued.message ?? ""}`);
    const taskId = String(enqueued.data.taskId);
    controlDb
      .prepare(
        `UPDATE sf_ai_tasks
         SET status = 'running', decider_id = ?, target_kind = 'model', target_ref = 'model:probe/in-use',
             started_at = ?, updated_at = ?
         WHERE task_id = ?`,
      )
      .run(inUse, new Date().toISOString(), new Date().toISOString(), taskId);
    const conflict = await server.request("DELETE", `/settings/deciders/${inUse}`);
    assert.equal(conflict.status, 409, `running-task delete must answer 409, got ${conflict.status}: ${conflict.text}`);
    assert.equal(conflict.json?.error?.code, "DECIDER_IN_USE");
    assert.equal(
      Number(scalar(controlDb, "SELECT count(*) AS n FROM sf_deciders WHERE decider_id = ?", [inUse])),
      1,
      "DECIDER_IN_USE must preserve the decider row",
    );

    // 4d. Non-running (done) task -> 200; FK detached to NULL, target_ref preserved, full trace written.
    controlDb
      .prepare("UPDATE sf_ai_tasks SET status = 'done', finished_at = ?, updated_at = ? WHERE task_id = ?")
      .run(new Date().toISOString(), new Date().toISOString(), taskId);
    const deleted = await server.request("DELETE", `/settings/deciders/${inUse}`);
    assert.equal(deleted.status, 200, `done-task delete must answer 200, got ${deleted.status}: ${deleted.text}`);
    assert.equal(deleted.json?.ok, true);
    const taskRow = controlDb
      .prepare("SELECT decider_id, target_ref, target_kind, status FROM sf_ai_tasks WHERE task_id = ?")
      .get(taskId);
    assert.equal(taskRow.decider_id, null, "the detached task's decider_id must be NULL");
    assert.equal(String(taskRow.target_ref), "model:probe/in-use", "the detached task must keep target_ref");
    assert.equal(String(taskRow.status), "done", "the detached task must keep its status");
    assert.equal(
      Number(scalar(controlDb, "SELECT count(*) AS n FROM sf_deciders WHERE decider_id = ?", [inUse])),
      0,
      "the decider row must be gone after a successful delete",
    );

    // The `decider.deleted` event (hash-chained) + the four-slot `decider.delete` audit row.
    const evt = controlDb
      .prepare("SELECT type, subject_kind, subject_id FROM sf_events WHERE type = 'decider.deleted' ORDER BY seq DESC LIMIT 1")
      .get();
    assert.ok(evt, "a decider.deleted event must be appended");
    assert.equal(String(evt.subject_id), inUse);
    const audit = controlDb
      .prepare(
        `SELECT actor_kind, actor_id, decision, on_behalf_of, recorded_by
         FROM sf_audit WHERE action = 'decider.delete' AND target_id = ? LIMIT 1`,
      )
      .get(inUse);
    assert.ok(audit, "a decider.delete audit row must be appended");
    assert.equal(String(audit.decision), "allow");
    assert.equal(String(audit.actor_kind), "human");
    assert.equal(String(audit.on_behalf_of), "human:owner", "on_behalf_of must be filled (four-slot trail)");
    assert.equal(String(audit.recorded_by), "panel:http", "recorded_by must be filled (four-slot trail)");

    // 4e. Deleting again -> 404 DECIDER_NOT_FOUND.
    const gone = await server.request("DELETE", `/settings/deciders/${inUse}`);
    assert.equal(gone.status, 404, `second delete must answer 404, got ${gone.status}: ${gone.text}`);
    assert.equal(gone.json?.error?.code, "DECIDER_NOT_FOUND");
  } finally {
    try {
      await server.close();
    } catch {
      /* ignore */
    }
    try {
      await handle.dispose?.();
    } catch {
      /* ignore */
    }
    safeRm(dir);
  }
});

// ── T5 · GET /llm/models 3 s hard timeout + SWR cache + ?refresh=1 ──────────
await test("T5. GET /llm/models — 3s per-provider hard cap, SWR cache (0 repeat probes) & ?refresh=1", async () => {
  const probes = new Map();
  const bump = (id) => probes.set(id, (probes.get(id) ?? 0) + 1);
  const HUNG = new Promise(() => {});
  const fakeLlm = {
    listProviders() {
      return [
        { id: "p_fast", name: "Fast Provider" },
        { id: "p_hung", name: "Hung Provider" },
      ];
    },
    listModels(providerId) {
      bump(providerId);
      if (providerId === "p_hung") return HUNG; // never settles -> must be cut at 3 s
      return [{ id: "fast-model-1", name: "Fast Model 1" }, { id: "fast-model-2" }];
    },
  };
  const dir = makeTempDir("t5-llm");
  const handle = applyForTest(
    { webServer: { register: () => () => {} }, llm: fakeLlm },
    { dataDir: dir, aiWorkerEnabled: false },
  );
  const server = await startPanelServer(handle.panelHandler);
  try {
    // 5a. Cold request: bounded by the 3 s per-provider cap, and the hung provider never sinks the
    //     healthy one (partial catalog, not an empty/error response).
    const t0 = Date.now();
    const cold = await server.request("GET", "/llm/models?refresh=1");
    const coldMs = Date.now() - t0;
    assert.equal(cold.status, 200, `GET /llm/models must answer 200, got ${cold.status}: ${cold.text}`);
    assert.equal(cold.json?.ok, true);
    assert.ok(
      coldMs < 6_000,
      `the request must be capped at ~3 s per provider, took ${String(coldMs)}ms`,
    );
    assert.ok(coldMs >= 2_500, `the hung provider must be awaited up to its 3 s cap, took ${String(coldMs)}ms`);
    const providers = cold.json?.data?.providers ?? [];
    const fast = providers.find((p) => p.id === "p_fast");
    const hung = providers.find((p) => p.id === "p_hung");
    assert.ok(fast, "the fast provider must appear in the catalog");
    assert.equal(fast.models.length, 2, "the fast provider's models must survive the hung sibling");
    assert.ok(hung, "the hung provider must appear with an empty model list (degraded, not dropped)");
    assert.equal(hung.models.length, 0, "the hung provider must contribute zero models");
    const probesAfterCold = new Map(probes);

    // 5b. Immediately again: a fresh hit must answer from cache with ZERO provider probes.
    const warmMs0 = Date.now();
    const warm = await server.request("GET", "/llm/models");
    const warmMs = Date.now() - warmMs0;
    assert.equal(warm.status, 200);
    // A cache hit must be far cheaper than any uncached path (which waits on the hung provider's
    // 3s cap). Budget: max(250ms scheduling floor, one fifth of the measured cold request), capped
    // at 750ms. Failability control: the cache-bypassed request in 5c must pay the cap again and
    // be several times slower; if the cache stopped working, warmMs would also be ~3s and fail.
    const warmBudgetMs = Math.min(750, Math.max(250, Math.round(coldMs / 5)));
    assert.ok(
      warmMs < warmBudgetMs,
      `a cache hit must answer from memory, not wait for the uncached provider path (budget ${String(warmBudgetMs)}ms = cold/5), took ${String(warmMs)}ms`,
    );
    assert.deepEqual(
      [...probes.entries()].sort(),
      [...probesAfterCold.entries()].sort(),
      "a fresh cache hit must not re-probe any provider",
    );

    // 5c. `?refresh=1` forces exactly one more probe per provider and re-pays the 3s hung-provider cap.
    const forcedMs0 = Date.now();
    const forced = await server.request("GET", "/llm/models?refresh=1");
    const forcedMs = Date.now() - forcedMs0;
    assert.equal(forced.status, 200);
    assert.ok(
      forcedMs >= 2_500,
      `?refresh=1 must bypass the cache and await the hung provider's ~3s cap, took ${String(forcedMs)}ms`,
    );
    assert.ok(
      warmMs * 4 < forcedMs,
      `a warm cache hit (${String(warmMs)}ms) must be several times faster than an uncached refresh (${String(forcedMs)}ms)`,
    );
    for (const id of ["p_fast", "p_hung"]) {
      assert.equal(
        probes.get(id),
        (probesAfterCold.get(id) ?? 0) + 1,
        `?refresh=1 must re-probe ${id} exactly once`,
      );
    }
  } finally {
    try {
      await server.close();
    } catch {
      /* ignore */
    }
    try {
      await handle.dispose?.();
    } catch {
      /* ignore */
    }
    safeRm(dir);
  }
});

// ── T6 · GET /storage/reconcile 60s soft TTL + ?force=1 + zero false alarms ─
await test("T6. GET /storage/reconcile — 60s soft TTL, ?force=1 bypass & zero false vault_root_missing", async () => {
  const dir = makeTempDir("t6-reconcile");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir, aiWorkerEnabled: false });
  const server = await startPanelServer(handle.panelHandler);
  try {
    const memoryDb = handle.engine.storage.memoryDb;
    // An historical, purely `index_only` knowledge base with NO local root_path: it has never been
    // materialized, so reporting `vault_root_missing` would be a FALSE alarm.
    memoryDb
      .prepare(
        `INSERT OR REPLACE INTO vault_root
           (root_fingerprint, display_name, root_path, materialize_policy, status, created_at, updated_at)
         VALUES ('rf_indexonly0001', '纯索引历史知识库', '', 'index_only', 'active', ?, ?)`,
      )
      .run(new Date().toISOString(), new Date().toISOString());

    const first = await server.request("GET", "/storage/reconcile");
    assert.equal(first.status, 200, `GET /storage/reconcile must answer 200, got ${first.status}: ${first.text}`);
    assert.equal(first.json?.ok, true);
    const report1 = first.json.data.report;
    const rootMissing = report1.issues.filter((i) => i.code === "vault_root_missing");
    assert.equal(
      rootMissing.length,
      0,
      `a pure index_only root with empty root_path must never raise vault_root_missing: ${JSON.stringify(rootMissing)}`,
    );

    // 6b. A second read inside the 60s soft TTL reuses the cached snapshot (identical checkedAt).
    const second = await server.request("GET", "/storage/reconcile");
    assert.equal(second.status, 200);
    assert.equal(
      second.json.data.report.checkedAt,
      report1.checkedAt,
      "a repeat read inside the 60s soft TTL must reuse the cached reconcile snapshot",
    );

    // 6c. ?force=1 physically re-probes the filesystem: a fresh checkedAt, no TTL reuse.
    const forced = await server.request("GET", "/storage/reconcile?force=1");
    assert.equal(forced.status, 200);
    assert.notEqual(
      forced.json.data.report.checkedAt,
      report1.checkedAt,
      "?force=1 must re-run the disk reconcile instead of reusing the TTL snapshot",
    );
    assert.equal(
      forced.json.data.report.issues.filter((i) => i.code === "vault_root_missing").length,
      0,
      "?force=1 must still report zero false vault_root_missing alarms",
    );
  } finally {
    try {
      await server.close();
    } catch {
      /* ignore */
    }
    try {
      await handle.dispose?.();
    } catch {
      /* ignore */
    }
    safeRm(dir);
  }
});

// ── T7 · backupSqlite through the mutation-tracking proxy ───────────────────
await test("T7. POST /backup/run (fast + full) succeeds through the wrapped handle & files verify", async () => {
  const dir = makeTempDir("t7-backup");
  const handle = applyForTest({ webServer: { register: () => () => {} } }, { dataDir: dir, aiWorkerEnabled: false });
  const server = await startPanelServer(handle.panelHandler);
  try {
    // Sanity: the storage layer really does hand a *wrapped* handle to `backupSqlite()` — the very
    // handle that used to throw `The "sourceDb" argument must be an instance of Database`.
    const wrapped = handle.engine.storage.controlDb;
    const directDest = join(dir, "direct-backup", "control.sqlite");
    const pages = await backupSqlite(wrapped, directDest);
    assert.ok(Number(pages) >= 0, "backupSqlite must resolve with a page count");
    assert.ok(existsSync(directDest), "backupSqlite must materialize the destination file");
    const directDb = openSqlite(directDest, { readOnly: true });
    try {
      assert.equal(String(scalar(directDb, "PRAGMA integrity_check")), "ok", "a direct backup must be readable & intact");
    } finally {
      directDb.close();
    }

    for (const [label, body, expectCorpus] of [
      ["fast", { actor: "owner", includeCorpus: false }, false],
      ["full", { actor: "owner", includeCorpus: true }, true],
    ]) {
      const res = await server.request("POST", "/backup/run", body);
      assert.ok(
        res.status === 200 || res.status === 201,
        `${label} backup must answer 2xx, got ${res.status}: ${res.text}`,
      );
      assert.equal(res.json?.ok, true, `${label} backup must report ok=true`);
      const data = res.json.data;
      assert.ok(data?.backupDir, `${label} backup must return a backupDir`);
      const names = (data.files ?? []).map((f) => String(f.name));
      assert.ok(names.includes("control.sqlite"), `${label} backup must contain control.sqlite`);
      assert.ok(names.includes("memory.sqlite"), `${label} backup must contain memory.sqlite`);
      assert.equal(
        names.includes("corpus.sqlite"),
        expectCorpus,
        `${label} backup must ${expectCorpus ? "include" : "exclude"} corpus.sqlite`,
      );
      for (const f of data.files ?? []) {
        const abs = join(String(data.backupDir), String(f.name));
        assert.ok(existsSync(abs), `${label} backup file missing on disk: ${abs}`);
        assert.equal(sha256File(abs), String(f.sha256), `${label} backup SHA-256 mismatch for ${String(f.name)}`);
      }
      const manifestPath = join(String(data.backupDir), "backup-manifest.json");
      assert.ok(existsSync(manifestPath), `${label} backup must write backup-manifest.json`);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      assert.equal(manifest.backupId, data.backupId, `${label} manifest backupId must match the response`);
      const controlCopy = openSqlite(join(String(data.backupDir), "control.sqlite"), { readOnly: true });
      try {
        assert.equal(String(scalar(controlCopy, "PRAGMA integrity_check")), "ok", `${label} control backup must be intact`);
      } finally {
        controlCopy.close();
      }
    }
  } finally {
    try {
      await server.close();
    } catch {
      /* ignore */
    }
    try {
      await handle.dispose?.();
    } catch {
      /* ignore */
    }
    safeRm(dir);
  }
});

// ── T8 · CorpusBackfillScheduler snapshot / maxAgeDays / panel yielding ─────
await test("T8. Backfill scheduler: snapshot zero-DB probe, DSH maxAgeDays anti-rescan & panel yield", async () => {
  const dir = makeTempDir("t8-backfill");
  const yieldMs = 40;
  // The scheduler's cooperative sleeps are `timer.unref()`ed (correct in production, where the host
  // owns hundreds of live handles). Inside a bare script an unref'd sleep would let the event loop
  // drain and Node would abort the pending top-level await, so hold one ref'd interval and add a
  // watchdog that turns a genuine hang into a deterministic failure instead of a silent exit.
  const keepAlive = setInterval(() => {}, 250);
  let watchdog = null;
  const guard = new Promise((_, reject) => {
    watchdog = setTimeout(() => reject(new Error("T8 watchdog: backfill scheduler did not settle within 60s")), 60_000);
  });
  let analystCalls = 0;
  let tombstoneCalls = 0;
  let snapshotReads = 0;

  /** Minimal adapter: N synthetic sessions, each consulting the analyst/tombstone predicates. */
  function makeProbeAdapter(sessionCount) {
    return {
      id: "workbuddy",
      displayName: "Snapshot Probe",
      channelKind: "host_native",
      detectPaths() {
        return [dir];
      },
      async scanIncremental(ctx) {
        let filesScanned = 0;
        for (let i = 0; i < sessionCount; i += 1) {
          const sessionId = `probe-session-${String(i)}`;
          if (ctx.isTombstoned("workbuddy", sessionId)) continue;
          if (ctx.isAnalystSession("workbuddy", sessionId, null)) continue;
          filesScanned += 1;
          await ctx.emitBatch(
            {
              host: "workbuddy",
              sessionId,
              title: `probe ${String(i)}`,
              cwd: null,
              segments: [],
            },
            "backfill",
          );
        }
        return {
          adapterId: "workbuddy",
          filesScanned,
          filesSkipped: 0,
          degraded: false,
          warnings: [],
          sessionsTouched: sessionCount,
          segmentsEmitted: 0,
        };
      },
    };
  }

  function makeDeps(adapters, { withSnapshots }) {
    return {
      adapters,
      resolveProjectIdByCwd: () => null,
      isAnalystSession: () => {
        analystCalls += 1;
        return false;
      },
      isTombstoned: () => {
        tombstoneCalls += 1;
        return false;
      },
      ...(withSnapshots
        ? {
            getAnalystSessionKeySet: () => {
              snapshotReads += 1;
              return new Set();
            },
            getTombstoneKeySet: () => {
              snapshotReads += 1;
              return new Set();
            },
          }
        : {}),
      listWatermarks: () => [],
      emitBatch: async () => ({ inserted: 0, replaced: 0, shadowed: 0, segments: 0 }),
    };
  }

  try {
    await Promise.race([runBackfillAssertions(), guard]);
  } finally {
    clearInterval(keepAlive);
    if (watchdog) clearTimeout(watchdog);
    safeRm(dir);
  }

  async function runBackfillAssertions() {
    // 8a. With snapshots supplied, a 12-session round performs ZERO per-file DB round trips
    //     (only one snapshot read per reader instead of 12 × 2 predicate calls).
    const scheduler = new CorpusBackfillScheduler(makeDeps([makeProbeAdapter(12)], { withSnapshots: true }), {
      batchYieldMs: yieldMs,
    });
    const summary = await scheduler.triggerBackfillNow(["workbuddy"], { runKind: "manual" });
    assert.equal(summary.skippedReason ?? null, null, `snapshot round must run: ${JSON.stringify(summary.skippedReason)}`);
    assert.equal(analystCalls, 0, "the analyst predicate must never hit the DB when a snapshot is present");
    assert.equal(tombstoneCalls, 0, "the tombstone predicate must never hit the DB when a snapshot is present");
    assert.equal(snapshotReads, 2, `exactly one snapshot read per reader is expected, got ${String(snapshotReads)}`);

    // 8b. Without snapshots the same round falls back to per-file predicates (proving 8a is real).
    analystCalls = 0;
    tombstoneCalls = 0;
    const legacy = new CorpusBackfillScheduler(makeDeps([makeProbeAdapter(12)], { withSnapshots: false }), {
      batchYieldMs: yieldMs,
    });
    await legacy.triggerBackfillNow(["workbuddy"], { runKind: "manual" });
    assert.equal(analystCalls + tombstoneCalls, 24, `fallback path must probe per session, got ${String(analystCalls + tombstoneCalls)}`);

    // 8c. An automatic round steps aside while the panel is active; a manual round never does.
    const yieldScheduler = new CorpusBackfillScheduler(makeDeps([makeProbeAdapter(2)], { withSnapshots: true }), {
      batchYieldMs: yieldMs,
    });
    yieldScheduler.markPanelActivity();
    assert.ok(
      Date.now() - yieldScheduler.getLastPanelActivityMs() < 1_000,
      "markPanelActivity must record the current timestamp",
    );
    const autoStart = Date.now();
    const autoRun = yieldScheduler.triggerBackfillNow(["workbuddy"], { runKind: "auto" });
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(yieldScheduler.isRunning(), true, "the automatic round must still be deferring after 700ms");
    await yieldScheduler.pauseForRelocation();
    await autoRun;
    const deferredMs = Date.now() - autoStart;
    assert.ok(deferredMs >= 600, `the automatic round must yield to panel activity (waited ${String(deferredMs)}ms)`);
    yieldScheduler.resumeAfterRelocation();

    const manualStart = Date.now();
    await yieldScheduler.triggerBackfillNow(["workbuddy"], { runKind: "manual" });
    const manualMs = Date.now() - manualStart;
    assert.ok(manualMs < 600, `a manual round must never be deferred (took ${String(manualMs)}ms)`);

    // 8d. DSH adapter `maxAgeDays` window: an out-of-window session is never opened (anti-rescan).
    const dshDir = join(dir, "dsh-sessions");
    mkdirSync(dshDir, { recursive: true });
    const openedSessions = [];
    const nowMs = Date.now();
    const dayMs = 86_400_000;
    const dshAdapter = createDefaultHostAdapters({
      dsh: {
        sessionPersistence: {
          async list() {
            return [
              { id: "dsh-old-session", header: { title: "60 days ago", updatedAt: new Date(nowMs - 60 * dayMs).toISOString() } },
              { id: "dsh-mid-session", header: { title: "20 days ago", updatedAt: new Date(nowMs - 20 * dayMs).toISOString() } },
              { id: "dsh-new-session", header: { title: "1 minute ago", updatedAt: new Date(nowMs - 60_000).toISOString() } },
              { id: "dsh-rev-session", revision: "rev-1", persistedEventCount: 5, header: { title: "unchanged", updatedAt: new Date(nowMs - 60_000).toISOString() } },
            ];
          },
          async open(sessionId) {
            openedSessions.push(sessionId);
            return { persistedEventCount: 1, events: [], header: null, async close() {} };
          },
        },
      },
    }).find((a) => a.id === "dsh");
    assert.ok(dshAdapter, "the default adapter set must include the DSH backfill adapter");

    const dshCtx = {
      resolveProjectIdByCwd: () => null,
      isAnalystSession: () => false,
      isTombstoned: () => false,
      getWatermark: (host, sessionId) =>
        sessionId === "dsh-rev-session" ? { host, sessionId, revisionToken: "rev-1", eventsSeen: 5 } : null,
      emitBatch: async () => ({ inserted: 0, replaced: 0, shadowed: 0, segments: 0 }),
      signal: new AbortController().signal,
      config: { maxAgeDays: 7, customPaths: { dsh: [dshDir] }, batchSegmentLimit: 64 },
    };
    const dshScan = await dshAdapter.scanIncremental(dshCtx);
    assert.equal(
      openedSessions.includes("dsh-old-session"),
      false,
      "an out-of-maxAgeDays session with no growth evidence must never be opened (anti-rescan)",
    );
    assert.equal(
      openedSessions.includes("dsh-mid-session"),
      false,
      "every out-of-window session must be skipped, not just the oldest one",
    );
    assert.ok(
      openedSessions.includes("dsh-new-session"),
      "an in-window session whose revision moved must still be scanned",
    );
    assert.equal(
      openedSessions.includes("dsh-rev-session"),
      false,
      "an unchanged revision (watermark match) must be skipped without opening the session",
    );
    assert.ok(dshScan.filesSkipped >= 3, `expected >= 3 skipped DSH sessions, got ${String(dshScan.filesSkipped)}`);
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
  console.error(`\nverify-v26-perf FAILED: ${String(failed.length)}/${String(results.length)} checks failed (${totalMs}ms)`);
  process.exit(1);
}
console.log(`\nverify-v26-perf PASS (${String(results.length)}/${String(results.length)} checks, ${totalMs}ms)`);
