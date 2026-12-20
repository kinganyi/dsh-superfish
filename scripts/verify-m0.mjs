#!/usr/bin/env node
/**
 * Phase M0 Comprehensive Verification & Mutation Test Suite (`scripts/verify-m0.mjs`).
 *
 * Tests the actual built bundle (`lib/index.js`) across:
 *  - Dual hash caliber vectors + mutation
 *  - Pure-TS event hash-chain + tamper detection + secret redaction
 *  - SQLite v2.1 DB triggers (immutable events/audit, irreversible avoid_frozen,
 *    same-bot single-writer, bot memory isolation, strict UTC timestamps)
 *  - DirLock atomic exclusion & stale PID reclaim
 *  - VersionedFileStore traversal rejections & atomic writes
 *  - Cordis `apply() === undefined` + `ctx.effect` lock release
 *  - HTTP route traversal blocking + JSON envelope + `cache-control: no-store`
 *  - `ToolsService` `this`-binding preservation & `ToolRegistryUnavailableError` handling
 *  - Full read-only ETL verification against frozen repo (if present) into an isolated temp dir
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostBundle = await import(new URL("../lib/index.js", import.meta.url).href);
const {
  apply,
  applyForTest,
  canonicalJson,
  computeEventHash,
  contentHash,
  bodyHash,
  verifyHashCaliber,
  verifyEventChain,
  DirLock,
  SqliteStorage,
  parseSafeSubpath,
  listToolsSafe,
  runEtlFromFrozen,
  VersionedFileStore,
  openSqlite,
  backupSqlite,
} = hostBundle;

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS", ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, status: "FAIL", ms: Date.now() - t0, error: err instanceof Error ? err.message : String(err) });
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(tmpdir(), `sf-m0-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {
    // Windows Defender or brief handle release on tmpdir; ignore best-effort cleanup
  }
}

console.log(`[verify-m0] node=${process.version}`);

await test("1. Dual hash caliber vectors match v1 & catch mutation", () => {
  const ok = verifyHashCaliber();
  assert.equal(ok.ok, true);
  assert.equal(contentHash("标题", "正文"), "7f31287e6d43045a63156ecf43892dbf4f0fc5927b9d6c329ddfddd6ef30e075");
  assert.equal(bodyHash("正文"), "d661c3d96d53ebc0ca8a55aae24b5df4a4d1bf28d37337b982fe8ebf54846eeb");
  // NFKC normalization check: fullwidth digits normalize identically
  assert.equal(bodyHash("　１２３　"), bodyHash("123"));
  const bad = verifyHashCaliber("0".repeat(64), ok.expectedBodyVector);
  assert.equal(bad.ok, false);
});

await test("2. Event hash chain appends, verifies, redacts secrets, and catches tampering", () => {
  const dir = makeTempDir("chain");
  try {
    const st = SqliteStorage.open({ dataDir: dir });
    for (let i = 1; i <= 5; i += 1) {
      st.appendEvent({
        type: "test.ping",
        actor: { kind: "human", id: "tester" },
        subject: { kind: "project", id: `prj_${i}` },
        payload: { idx: i, token: "super-secret-value", nested: { api_key: "sk-123" } },
        refs: [{ kind: "project", id: `prj_${i}` }],
        traceId: `trc_${i}`,
      });
    }
    const rows = [...st.iterateAllEvents()];
    assert.equal(rows.length, 5);
    assert.equal(rows[0].payload.includes("super-secret-value"), false);
    assert.equal(rows[0].payload.includes("[REDACTED]"), true);
    assert.equal(rows[0].payload.includes("sk-123"), false);

    const verified = verifyEventChain(rows);
    assert.equal(verified.ok, true);
    assert.equal(verified.verified, 5);

    // Tamper mutation: modify payload of row #3 -> must fail at seq 3
    const tampered = rows.map((r, i) => (i === 2 ? { ...r, payload: canonicalJson({ idx: 999 }) } : r));
    const bad = verifyEventChain(tampered);
    assert.equal(bad.ok, false);
    assert.equal(bad.firstBrokenSeq, 3);
    st.close();
  } finally {
    safeRm(dir);
  }
});

await test("3. Control v3 / Memory v2 schemas, corpus RO, triggers & 4-slot audit columns", () => {
  const dir = makeTempDir("triggers");
  const st = SqliteStorage.open({ dataDir: dir });
  try {
    const now = "2026-12-12T15:30:00.000Z";
    // 3.0 Verify Control (>= v6), Memory (>= v5), Corpus (>= v3) schema migrations + corpus physical read-only
    const migHealth = st.getMigrationHealth();
    assert.ok(migHealth.control.version >= 6, `Control DB must be >= v6, got ${migHealth.control.version}`);
    assert.ok(migHealth.memory.version >= 5, `Memory DB must be >= v5, got ${migHealth.memory.version}`);
    assert.ok(migHealth.corpus.version >= 3, `Corpus DB must be >= v3, got ${migHealth.corpus.version}`);
    const leasesTable = st.controlDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sf_leases'")
      .get();
    assert.equal(leasesTable, undefined, "Legacy sf_leases table MUST be dropped in Control v3");
    const auditCols = st.controlDb.prepare("PRAGMA table_info(sf_audit)").all().map((r) => String(r.name));
    for (const col of ["on_behalf_of", "recorded_by", "delegation_ref"]) {
      assert.ok(auditCols.includes(col), `sf_audit must include v3 attribution column: ${col}`);
    }
    const batchCols = st.memoryDb.prepare("PRAGMA table_info(vault_import_batches)").all().map((r) => String(r.name));
    assert.ok(batchCols.includes("overwritten_docs_json"), "vault_import_batches must include overwritten_docs_json in Memory v2");
    // corpus.sqlite MUST be physically read-only at runtime
    assert.throws(
      () => st.corpusDb.exec("INSERT INTO corpus_session (host, session_id, sid8, title) VALUES ('dsh', 'ro_test', 'ro123456', 'ro')"),
      /readonly/i,
      "corpus.sqlite must reject runtime writes",
    );

    // 3a. sf_events immutable
    st.appendEvent({
      type: "test.immut",
      actor: { kind: "system", id: "test" },
      subject: { kind: "system", id: "self" },
      payload: { a: 1 },
      refs: [{ kind: "system", id: "self" }],
      traceId: "trc_immut",
    });
    assert.throws(() => st.controlDb.exec("UPDATE sf_events SET type = 'hacked'"), /SF_EVENTS_IMMUTABLE/);
    assert.throws(() => st.controlDb.exec("DELETE FROM sf_events"), /SF_EVENTS_IMMUTABLE/);

    // 3b. sf_audit immutable & 4-slot attribution persistence
    st.appendAudit({
      actorKind: "human", actorId: "owner", action: "test", targetKind: "sys", targetId: "1",
      decision: "allow", reason: "ok", traceId: "trc_1",
      onBehalfOf: "human:owner", recordedBy: "verify:m0", delegationRef: "dlg_m0_1",
    });
    const auditRow = st.controlDb.prepare("SELECT on_behalf_of, recorded_by, delegation_ref FROM sf_audit LIMIT 1").get();
    assert.equal(auditRow.on_behalf_of, "human:owner");
    assert.equal(auditRow.recorded_by, "verify:m0");
    assert.equal(auditRow.delegation_ref, "dlg_m0_1");
    assert.throws(() => st.controlDb.exec("UPDATE sf_audit SET decision = 'deny'"), /SF_AUDIT_IMMUTABLE/);
    assert.throws(() => st.controlDb.exec("DELETE FROM sf_audit"), /SF_AUDIT_IMMUTABLE/);

    // 3c. avoid_frozen irreversible & version inheritance
    st.controlDb.prepare(
      `INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, status, is_flagship, active_version, avoid_frozen, avoid_frozen_at, avoid_frozen_by, created_at)
       VALUES ('bot_a', 'Bot A', 'org', 'org:1', 'active', 1, 1, 1, ?, 'human:owner', ?)`,
    ).run(now, now);
    st.controlDb.prepare(
      `INSERT INTO sf_bot_versions (version_id, bot_id, version, avoid_text, avoid_frozen, created_by, created_at)
       VALUES ('bvr_1', 'bot_a', 1, 'NEVER delete prod', 1, 'human:owner', ?)`,
    ).run(now);
    assert.throws(
      () => st.controlDb.exec("UPDATE sf_bots SET avoid_frozen = 0, avoid_frozen_at = NULL WHERE bot_id = 'bot_a'"),
      /BOT_AVOID_FROZEN_IRREVERSIBLE/,
    );
    assert.throws(
      () => st.controlDb.exec("UPDATE sf_bot_versions SET avoid_text = 'changed' WHERE version_id = 'bvr_1'"),
      /BOT_AVOID_FROZEN_IMMUTABLE/,
    );
    assert.throws(
      () =>
        st.controlDb.prepare(
          `INSERT INTO sf_bot_versions (version_id, bot_id, version, avoid_text, avoid_frozen, created_by, created_at)
           VALUES ('bvr_2', 'bot_a', 2, 'weakened', 1, 'human:owner', ?)`,
        ).run(now),
      /BOT_AVOID_FROZEN_INHERIT/,
    );
    // Preserving exact avoid_text succeeds!
    st.controlDb.prepare(
      `INSERT INTO sf_bot_versions (version_id, bot_id, version, avoid_text, avoid_frozen, created_by, created_at)
       VALUES ('bvr_2', 'bot_a', 2, 'NEVER delete prod', 1, 'human:owner', ?)`,
    ).run(now);

    // 3d. sf_bot_writers single active writer + same-bot check
    st.controlDb.prepare(
      `INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, status, is_flagship, active_version, avoid_frozen, created_at)
       VALUES ('bot_b', 'Bot B', 'org', 'org:1', 'active', 0, 1, 0, ?)`,
    ).run(now);
    st.controlDb.prepare(
      `INSERT INTO sf_sessions (session_uid, host, session_id, bot_id, status, opened_at)
       VALUES ('ses_a1', 'dsh', 's1', 'bot_a', 'active', ?),
              ('ses_a2', 'dsh', 's2', 'bot_a', 'active', ?),
              ('ses_b1', 'dsh', 's3', 'bot_b', 'active', ?)`,
    ).run(now, now, now);
    st.controlDb.prepare(
      "INSERT INTO sf_bot_writers (writer_id, bot_id, session_uid, status, acquired_at) VALUES ('bwr_1', 'bot_a', 'ses_a1', 'active', ?)",
    ).run(now);
    // Duplicate active writer on bot_a must fail UNIQUE
    assert.throws(
      () => st.controlDb.prepare(
        "INSERT INTO sf_bot_writers (writer_id, bot_id, session_uid, status, acquired_at) VALUES ('bwr_2', 'bot_a', 'ses_a2', 'active', ?)",
      ).run(now),
    );
    // Cross-bot session writer must fail trigger
    assert.throws(
      () => st.controlDb.prepare(
        "INSERT INTO sf_bot_writers (writer_id, bot_id, session_uid, status, acquired_at) VALUES ('bwr_3', 'bot_b', 'ses_a1', 'active', ?)",
      ).run(now),
      /BOT_WRITER_SESSION_MISMATCH/,
    );

    // 3e. mem_entries DB-level bot memory isolation
    assert.throws(() =>
      st.memoryDb.prepare(
        `INSERT INTO mem_entries (entry_id, scope_kind, scope_id, kind, title, body, content_hash, created_by_kind, created_by_id, created_at, updated_at, trace_id)
         VALUES ('mem_bad', 'bot', 'bot_a', 'fact', 't', 'b', ?, 'bot', 'bot_b', ?, ?, 'trc_1')`,
      ).run(contentHash("t", "b"), now, now),
    );

    // 3e-2. Memory v2 MEM_ADMISSION_EDITS_IMMUTABLE trigger (UPDATE & DELETE blocked)
    st.memoryDb.prepare(
      `INSERT INTO mem_admissions (proposal_id, scope_id, kind, title, body, content_hash, status, ready_state, proposed_by, proposed_at)
       VALUES ('adm_imm_1', 'general', 'rule', 'T', 'B', ?, 'proposed', 'ready', 'owner', ?)`,
    ).run(contentHash("T", "B"), now);
    st.memoryDb.prepare(
      `INSERT INTO mem_admission_edits (edit_id, proposal_id, revision, title, body, content_hash, editor, edited_at, note)
       VALUES ('edt_imm_1', 'adm_imm_1', 1, 'T1', 'B1', ?, 'owner', ?, 'init')`,
    ).run(contentHash("T1", "B1"), now);
    assert.throws(
      () => st.memoryDb.exec("UPDATE mem_admission_edits SET body = 'tampered' WHERE edit_id = 'edt_imm_1'"),
      /MEM_ADMISSION_EDITS_IMMUTABLE/,
    );
    assert.throws(
      () => st.memoryDb.exec("DELETE FROM mem_admission_edits WHERE edit_id = 'edt_imm_1'"),
      /MEM_ADMISSION_EDITS_IMMUTABLE/,
    );

    // 3f. sf_ai_tasks strict UTC timestamp check
    assert.throws(() =>
      st.controlDb.prepare(
        `INSERT INTO sf_ai_tasks (task_id, kind, scope, estimate_units, created_at, updated_at)
         VALUES ('ait_bad', 'extract', 'global', 1, '2026-12-12 15:00:00', '2026-12-12 15:00:00')`,
      ).run(),
    );
  } finally {
    st.close();
    safeRm(dir);
  }
});

await test("4. DirLock atomic exclusion & stale PID reclaim", () => {
  const dir = makeTempDir("lock");
  try {
    const l1 = DirLock.acquire(dir);
    assert.equal(l1.isHeld(), true);
    assert.throws(() => DirLock.acquire(dir), /DATA_DIR_LOCKED/);
    l1.release();
    assert.equal(l1.isHeld(), false);

    // Write stale lock with impossible PID on same host -> must be reclaimed
    writeFileSync(
      join(dir, ".superfish.lock"),
      JSON.stringify({ pid: 99999999, host: hostname(), token: "dead", acquiredAt: new Date().toISOString() }),
      "utf8",
    );
    const l2 = DirLock.acquire(dir);
    assert.equal(l2.isHeld(), true);
    l2.release();
  } finally {
    safeRm(dir);
  }
});

await test("5. VersionedFileStore rejects traversal & writes atomically", () => {
  const dir = makeTempDir("vfs");
  try {
    const vfs = new VersionedFileStore(dir);
    for (const bad of ["../x.md", "a/../../b.md", "C:\\Windows\\win.ini", "\\\\host\\share\\a", "a\0b.md", ""]) {
      assert.throws(() => vfs.resolvePath(bad), `should reject ${bad}`);
    }
    const res = vfs.write("docs/test.md", "hello\r\nworld");
    assert.equal(res.sizeBytes, 12);
    assert.notEqual(res.rawSha256, res.lfSha256);
    assert.equal(vfs.readText("docs/test.md"), "hello\r\nworld");
  } finally {
    safeRm(dir);
  }
});

await test("6. Host apply() returns undefined, releases DirLock on effect dispose, and routes reject traversal", async () => {
  const dir = makeTempDir("host");
  try {
    const cleanups = [];
    let registeredRoute = null;
    const toolsSvc = {
      _marker: "bound",
      getAll() {
        if (this !== toolsSvc) throw new Error("detached this!");
        return [{ name: "read_file", description: "read" }];
      },
      get(n) {
        if (this !== toolsSvc) throw new Error("detached this!");
        return n === "read_file" ? { name: "read_file" } : undefined;
      },
    };
    const mockCtx = {
      tools: toolsSvc,
      webServer: {
        register(route) {
          registeredRoute = route;
          return () => { registeredRoute = null; };
        },
      },
      effect(fn) {
        const undo = fn();
        if (typeof undo === "function") cleanups.push(undo);
      },
    };

    // Cordis contract: apply() MUST return undefined!
    const ret = apply(mockCtx, { dataDir: dir });
    assert.equal(ret, undefined);
    assert.ok(registeredRoute !== null);

    // Path traversal tests
    for (const badUrl of [
      "/superfish/api/../secret",
      "/superfish/api/%2e%2e/secret",
      "/superfish/api/health/..",
      "/superfish/api/a\\b",
    ]) {
      assert.equal(parseSafeSubpath(badUrl, "/superfish/api").ok, false, `must reject ${badUrl}`);
    }

    // Live HTTP handler check (health, overview, doctor, 400 traversal, 404 unknown)
    const callRoute = async (url) => {
      let statusCode = 0;
      let headers = {};
      let body = "";
      const req = { method: "GET", url };
      const res = {
        writeHead(code, h) { statusCode = code; headers = h; },
        end(chunk) { body = String(chunk ?? ""); },
      };
      await registeredRoute.handler(req, res);
      return { statusCode, headers, json: JSON.parse(body) };
    };

    const h = await callRoute("/superfish/api/health");
    assert.equal(h.statusCode, 200);
    assert.equal(h.headers["cache-control"], "no-store");
    assert.equal(h.json.ok, true);
    assert.equal(h.json.data.toolsProbe.state, "ok");
    assert.equal(h.json.data.toolsProbe.count, 1);
    // Build identity is delivered separately from the storage schema edition.
    const stamp = JSON.parse(readFileSync(join(PLUGIN_DIR, "lib", "build-stamp.json"), "utf8"));
    const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, "package.json"), "utf8"));
    assert.equal(h.json.data.pluginVersion, pkg.version, "/health pluginVersion must equal package.json version");
    assert.deepEqual(h.json.data.build, {
      packageVersion: stamp.packageVersion,
      gitCommit: stamp.gitCommit,
      gitDirty: stamp.gitDirty,
      buildId: stamp.buildId,
      builtAt: stamp.builtAt,
    });
    assert.equal(h.json.data.build.packageVersion, pkg.version);
    assert.equal(h.json.data.build.buildId, stamp.buildId);
    assert.ok(typeof h.json.data.edition === "string" && h.json.data.edition.length > 0);
    assert.notEqual(h.json.data.edition, pkg.version, "edition is the storage schema edition, not the plugin version");

    const trav = await callRoute("/superfish/api/%2e%2e/secret");
    assert.equal(trav.statusCode, 400);
    assert.equal(trav.json.ok, false);

    const nf = await callRoute("/superfish/api/nonexistent");
    assert.equal(nf.statusCode, 404);

    // Tools unavailable error handling
    const unavail = listToolsSafe({
      getAll() {
        const e = new Error("unavailable");
        e.name = "ToolRegistryUnavailableError";
        throw e;
      },
    });
    assert.equal(unavail.state, "unavailable");

    // Lock is held while active, then released cleanly on effect cleanup
    assert.throws(() => DirLock.acquire(dir), /DATA_DIR_LOCKED/);
    for (const fn of cleanups) fn();
    const lockAfter = DirLock.acquire(dir);
    lockAfter.release();

    // Also test applyForTest returns handle
    const handle = applyForTest(mockCtx, { dataDir: dir });
    assert.equal(handle.engine.getHealth().ok, true);
    handle.dispose();
  } finally {
    safeRm(dir);
  }
});

// 7. Online backupSqlite() verification on synthetic corpus DB
await test("7. Online backupSqlite() completes atomically before source close", async () => {
  const dir = makeTempDir("backup");
  try {
    const srcPath = join(dir, "src.sqlite");
    const dstPath = join(dir, "dst.sqlite");
    const src = openSqlite(srcPath);
    src.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO t VALUES (1, 'ok'), (2, 'verified');");
    const pages = await backupSqlite(src, dstPath);
    assert.ok(pages > 0);
    src.close();
    const dst = openSqlite(dstPath);
    const rows = dst.prepare("SELECT * FROM t ORDER BY id").all();
    assert.equal(rows.length, 2);
    assert.equal(rows[1].val, "verified");
    dst.close();
  } finally {
    safeRm(dir);
  }
});

// 8. Full Read-Only ETL Dry-Run against real frozen repo (if present next to plugin)
const frozenCandidate = join(dirname(PLUGIN_DIR), "superfish");
if (existsSync(join(frozenCandidate, "data", "superfish.sqlite"))) {
  await test("8. Read-Only ETL dry-run from frozen repo: zero mutation, 20/20 docs, 32743/32743 events, 17 functions, 9 steps", async () => {
    const dir = makeTempDir("etl-dryrun");
    try {
      const frozenDataFiles = [
        "superfish.sqlite",
        "superfish.sqlite-wal",
        "memory.sqlite",
        "memory.sqlite-wal",
        "corpus.sqlite",
        "corpus.sqlite-wal",
      ].map((f) => join(frozenCandidate, "data", f));
      const snapFile = (p) => {
        if (!existsSync(p)) return { exists: false, size: -1, mtimeMs: -1 };
        const s = statSync(p);
        return { exists: true, size: s.size, mtimeMs: s.mtimeMs };
      };
      const beforeSnaps = frozenDataFiles.map((p) => [p, snapFile(p)]);

      const receipt = await runEtlFromFrozen({
        frozenRepoDir: frozenCandidate,
        targetDataDir: dir,
        skipCorpusBackup: true,
      });
      for (const [p, before] of beforeSnaps) {
        const after = snapFile(p);
        assert.deepEqual(after, before, `Frozen repo file mutated during RO ETL: ${p}`);
      }
      assert.equal(receipt.frozenImmutabilityVerified, true);
      assert.equal(receipt.docsVerification.total, 20);
      assert.equal(receipt.docsVerification.verified, 20);
      assert.equal(receipt.eventChainVerification.ok, true);
      assert.equal(receipt.eventChainVerification.verified, 32743);
      assert.equal(receipt.hashCaliberVerification.ok, true);
      assert.equal(receipt.controlCounts.sf_bots, 13);
      assert.equal(receipt.controlCounts.sf_functions, 17);
      assert.equal(receipt.controlCounts.sf_function_steps, 9);
      assert.equal(receipt.memoryCounts.mem_entries, 572);
      assert.equal(receipt.memoryCounts.vault_doc, 296);
      assert.equal(receipt.flagshipBot?.name, "超级肥鱼");

      // Fail-closed: re-running ETL on already initialized target must throw
      await assert.rejects(
        () => runEtlFromFrozen({ frozenRepoDir: frozenCandidate, targetDataDir: dir, skipCorpusBackup: true }),
        /ETL_TARGET_EXISTS/,
      );

      // Verify freshly migrated target opens cleanly with engine.runDoctor({ verifyEventChain: true })
      const st = SqliteStorage.open({ dataDir: dir });
      const eng = new hostBundle.SuperfishEngine(st);
      const doc = eng.runDoctor({ verifyEventChain: true });
      assert.equal(doc.ok, true);
      assert.equal(doc.data.ok, true);
      assert.ok(doc.data.databases.control.version >= 6);
      assert.ok(doc.data.databases.memory.version >= 5);
      assert.ok(doc.data.databases.corpus.version >= 3);
      assert.equal(doc.data.eventChain.verified, 32743);
      assert.equal(doc.data.hashCaliber.ok, true);
      eng.close();
    } finally {
      safeRm(dir);
    }
  });
}

// 9. Phase 0 Corpus v3 / Control v2.5 (non-contiguous 1,2,3,5) / Memory v2.5 + Legacy Corpus v1/v2 Upgrade
await test("9. Phase 0 migrations (fresh + legacy v1/v2 corpus upgrade + conditional FTS5 triggers)", () => {
  const dir = makeTempDir("p0-mig");
  try {
    const now = "2026-12-13T10:00:00.000Z";
    // 9a. Fresh DB open verifies non-contiguous control (1,2,3,5), memory (1..4), corpus (1,3)
    const st = SqliteStorage.open({ dataDir: dir });
    try {
      const health = st.getMigrationHealth();
      assert.equal(health.control.ok, true);
      assert.equal(health.memory.ok, true);
      assert.equal(health.corpus.ok, true);
      assert.ok(health.control.version >= 6);
      assert.ok(health.memory.version >= 5);
      assert.ok(health.corpus.version >= 3);

      // Control v2.5 tables & columns
      for (const tbl of [
        "sf_analysis_batch_items",
        "sf_corpus_access_log",
        "sf_corpus_ingest_tokens",
        "sf_corpus_adapters",
        "sf_storage_relocations",
      ]) {
        const found = st.controlDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
          .get(tbl);
        assert.ok(found, `Missing control v2.5 table: ${tbl}`);
      }
      const triageCols = st.controlDb.prepare("PRAGMA table_info(sf_corpus_triage)").all().map((r) => String(r.name));
      assert.ok(triageCols.includes("distilled_at"));
      assert.ok(triageCols.includes("distilled_batch_id"));

      // Memory v2.5 tables & columns
      const admCols = st.memoryDb.prepare("PRAGMA table_info(mem_admissions)").all().map((r) => String(r.name));
      assert.ok(admCols.includes("source_refs_json"));
      const vRootCols = st.memoryDb.prepare("PRAGMA table_info(vault_root)").all().map((r) => String(r.name));
      assert.ok(vRootCols.includes("root_path"));
      const vDocCols = st.memoryDb.prepare("PRAGMA table_info(vault_doc)").all().map((r) => String(r.name));
      assert.ok(vDocCols.includes("missing_since"));
      assert.ok(
        st.memoryDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='vault_tombstones'").get(),
      );
    } finally {
      st.close();
    }

    // 9b. RW corpus conditional FTS5 triggers (dialogue vs tool_summary, shadowed 0->1->0, update, delete)
    const rwCorpus = openSqlite(join(dir, "corpus.sqlite"));
    try {
      rwCorpus.prepare(
        `INSERT INTO corpus_session (host, session_id, sid8, title, project_id, bot_id, channel_kind, privacy_tier)
         VALUES ('dsh', 's_fts_1', 'sfts1234', 'FTS Trigger Test', 'prj_1', 'bot_1', 'host_native', 'owner_private')`,
      ).run();

      // Dialogue segment enters FTS5
      rwCorpus.prepare(
        `INSERT INTO corpus_segment (
           host, session_id, loc, part, role, occurred_at, text, chars,
           raw_sha256, stored_sha256, byte_from, byte_to, offset_space, shadowed, ingested_at,
           fts_tokens, record_kind, ingest_mode
         ) VALUES (
           'dsh', 's_fts_1', 'seq=1', 0, 'user', ?, 'hello dialogue alpha', 20,
           'a', 'a', 0, 20, 'line', 0, ?, 'hello dialogue alpha', 'dialogue', 'live'
         )`,
      ).run(now, now);

      // Tool summary segment MUST NOT enter FTS5
      rwCorpus.prepare(
        `INSERT INTO corpus_segment (
           host, session_id, loc, part, role, occurred_at, text, chars,
           raw_sha256, stored_sha256, byte_from, byte_to, offset_space, shadowed, ingested_at,
           fts_tokens, record_kind, tool_name, tool_status, ingest_mode
         ) VALUES (
           'dsh', 's_fts_1', 'seq=2', 0, 'tool', ?, '[tool:read] ok', 14,
           'b', 'b', 20, 34, 'line', 0, ?, 'toolonlymarker', 'tool_summary', 'read', 'ok', 'live'
         )`,
      ).run(now, now);

      const hitDialogue = rwCorpus.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH 'alpha'").all();
      assert.equal(hitDialogue.length, 1, "dialogue segment must be indexed in FTS5");
      const hitTool = rwCorpus.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH 'toolonlymarker'").all();
      assert.equal(hitTool.length, 0, "tool_summary segment must NOT enter FTS5");

      // Shadow 0 -> 1 removes from FTS5
      rwCorpus.exec("UPDATE corpus_segment SET shadowed = 1 WHERE loc = 'seq=1'");
      assert.equal(
        rwCorpus.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH 'alpha'").all().length,
        0,
      );
      // Shadow 1 -> 0 restores to FTS5
      rwCorpus.exec("UPDATE corpus_segment SET shadowed = 0 WHERE loc = 'seq=1'");
      assert.equal(
        rwCorpus.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH 'alpha'").all().length,
        1,
      );
      // Update fts_tokens swaps index cleanly
      rwCorpus.exec("UPDATE corpus_segment SET fts_tokens = 'hello dialogue beta' WHERE loc = 'seq=1'");
      assert.equal(
        rwCorpus.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH 'alpha'").all().length,
        0,
      );
      assert.equal(
        rwCorpus.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH 'beta'").all().length,
        1,
      );
      // Delete removes from FTS5 without corruption
      rwCorpus.exec("DELETE FROM corpus_segment WHERE loc = 'seq=1'");
      assert.equal(
        rwCorpus.prepare("SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH 'beta'").all().length,
        0,
      );
      // FTS5 internal integrity check
      rwCorpus.exec("INSERT INTO corpus_segment_fts (corpus_segment_fts) VALUES ('integrity-check')");
    } finally {
      rwCorpus.close();
    }

    // 9c. Simulated legacy corpus DB (versions 1 & 2 with legacy checksums) must auto-apply 0003 and verify v3 checksum strictly
    const legacyDir = makeTempDir("p0-legacy");
    try {
      const legacyCorpusPath = join(legacyDir, "corpus.sqlite");
      const legacyDb = openSqlite(legacyCorpusPath);
      try {
        legacyDb.exec(`
          CREATE TABLE corpus_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL);
          CREATE TABLE corpus_session (host TEXT NOT NULL, session_id TEXT NOT NULL, sid8 TEXT NOT NULL, title TEXT, cwd TEXT, workspace TEXT NOT NULL DEFAULT '', project TEXT NOT NULL DEFAULT '', project_source TEXT NOT NULL DEFAULT '', citizen_id TEXT, origin TEXT NOT NULL DEFAULT 'main', parent_session TEXT, delegation_depth INTEGER NOT NULL DEFAULT 0, conversation_type TEXT NOT NULL DEFAULT 'unknown', started_at TEXT, last_event_at TEXT, segments INTEGER NOT NULL DEFAULT 0, shadowed INTEGER NOT NULL DEFAULT 0, extra TEXT, PRIMARY KEY (host, session_id));
          CREATE TABLE corpus_segment (id INTEGER PRIMARY KEY AUTOINCREMENT, host TEXT NOT NULL, session_id TEXT NOT NULL, loc TEXT NOT NULL, part INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL, msg_id TEXT, turn INTEGER, step INTEGER, occurred_at TEXT NOT NULL, text TEXT NOT NULL, chars INTEGER NOT NULL, redacted_count INTEGER NOT NULL DEFAULT 0, raw_sha256 TEXT NOT NULL, stored_sha256 TEXT NOT NULL, byte_from INTEGER NOT NULL, byte_to INTEGER NOT NULL, offset_space TEXT NOT NULL, shadowed INTEGER NOT NULL DEFAULT 0, ingested_at TEXT NOT NULL, fts_tokens TEXT NOT NULL DEFAULT '', UNIQUE (host, session_id, loc, part));
          CREATE VIRTUAL TABLE corpus_segment_fts USING fts5 (fts_tokens, content='corpus_segment', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
          CREATE TABLE corpus_source (host TEXT NOT NULL, session_id TEXT NOT NULL, path TEXT NOT NULL, format TEXT NOT NULL, bytes_total INTEGER NOT NULL DEFAULT 0, mtime_ns INTEGER NOT NULL DEFAULT 0, events_seen INTEGER NOT NULL DEFAULT 0, segments_kept INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'ok', first_ingested_at TEXT NOT NULL, last_ingested_at TEXT NOT NULL, PRIMARY KEY (host, session_id));
          INSERT INTO corpus_migrations VALUES (1, 'legacy_0001.sql', '${"1".repeat(64)}', '${now}');
          INSERT INTO corpus_migrations VALUES (2, 'legacy_0002.sql', '${"2".repeat(64)}', '${now}');
        `);
      } finally {
        legacyDb.close();
      }

      // Opening via SqliteStorage must detect pending 0003 and apply it automatically
      const upgraded = SqliteStorage.open({ dataDir: legacyDir });
      try {
        const h = upgraded.getMigrationHealth();
        assert.equal(h.corpus.ok, true, `Legacy corpus upgrade failed: ${JSON.stringify(h.corpus)}`);
        assert.ok(h.corpus.version >= 3);
        const volTbl = upgraded.corpusDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='corpus_volumes'")
          .get();
        assert.ok(volTbl, "0003 migration must create corpus_volumes on legacy corpus DB");
      } finally {
        upgraded.close();
      }

      // Tampering v3 checksum on upgraded legacy corpus DB MUST fail verification (not skipped by legacy rule!)
      const tamperDb = openSqlite(legacyCorpusPath);
      try {
        tamperDb.prepare("UPDATE corpus_migrations SET checksum = ? WHERE version = 3").run("f".repeat(64));
      } finally {
        tamperDb.close();
      }
      const checkTampered = SqliteStorage.open({ dataDir: legacyDir });
      try {
        const hBad = checkTampered.getMigrationHealth();
        assert.equal(hBad.corpus.ok, false, "Tampered v3 checksum on legacy corpus MUST fail verifyMigrations");
        assert.match(hBad.corpus.detail, /Checksum mismatch at v3/);
      } finally {
        checkTampered.close();
      }
    } finally {
      safeRm(legacyDir);
    }
  } finally {
    safeRm(dir);
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-m0] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
