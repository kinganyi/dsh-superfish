#!/usr/bin/env node
/**
 * SuperFish v2.3 Hardening Regression Suite (`scripts/verify-v23-hardening.mjs`).
 *
 * Strictly isolated in `os.tmpdir()` with full `finally` cleanup (ZERO writes to production
 * data dir or frozen repo). Verifies all 6 v2.3 hardening invariants:
 *  1. `DirLock` 0-byte corrupt lock grace-period reclamation + `.reap-claim.lock` mutual exclusion.
 *  2. `VersionedFileStore` optimistic concurrency (`OptimisticLockError`) + symlink/junction escape block.
 *  3. `canonicalJson` omits object `undefined` + `sf_events` hash-chain zero broken links + composite secret redaction.
 *  4. `preview-server.mjs` only accepts isolated synthetic preview dirs; production/default targets and the removed `--allow-live-write` flag exit 2.
 *  5. Isolated `os.tmpdir()` copy of real production `control.sqlite` + `memory.sqlite`: Control v2->v3 & Memory v1->v2
 *     migration + full `sf_events` hash-chain verification (>=32,743 events) + `foreign_key_check=0` + `integrity_check=ok`
 *     with zero production directory mutation.
 *  6. Compiled `lib/client.js` verification: `SuperfishDecisionCardBody` never fakes success on `undefined` or
 *     `{ status: "refused" }`, registers all 5 L1/L2 slots + `superfish.decision`, and contains ZERO native `<select>`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { dshHomeDir, PLUGIN_DIR } from "./toolchain.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  DirLock,
  DirLockError,
  VersionedFileStore,
  OptimisticLockError,
  PathSecurityError,
  SqliteStorage,
  SuperfishEngine,
  applyForTest,
  buildHumanStoryCard,
  canonicalJson,
  verifyEventChain,
  openSqlite,
  syncExistingHostSessions,
} = hostBundle;

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS", ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({
      name,
      status: "FAIL",
      ms: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    });
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(
    tmpdir(),
    `sf-v23-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {
    // Best-effort cleanup on transient Windows handle release
  }
}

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
  throw new Error("verify-v23-hardening: could not bind a fetch-safe ephemeral port after 10 attempts");
}

function snapFile(filePath) {
  if (!existsSync(filePath)) return { exists: false, size: -1, mtimeMs: -1 };
  const s = statSync(filePath);
  return { exists: true, size: s.size, mtimeMs: s.mtimeMs };
}

function snapLockFile(filePath) {
  if (!existsSync(filePath)) return { exists: false, size: -1, mtimeMs: -1, ino: -1, raw: null };
  const s = statSync(filePath);
  let raw = null;
  try { raw = readFileSync(filePath, "utf8"); } catch { /* observation only */ }
  return { exists: true, size: s.size, mtimeMs: s.mtimeMs, ino: Number(s.ino), raw };
}

// T4 fixture isolation for a running DSH: the holder heartbeat touches only mtime (token-checked
// `utimesSync`), never the JSON bytes. Accept exactly that live-PID timestamp advance; any
// creation/removal/replacement/rewrite of the lock still fails the preview-safety assertion.
function assertLockUntouchedByPreview(before, after, message) {
  if (!before.exists || !after.exists) {
    assert.deepEqual(after, before, message);
    return;
  }
  assert.equal(after.ino, before.ino, `${message}: lock file was replaced`);
  assert.equal(after.raw, before.raw, `${message}: lock record bytes changed`);
  if (after.mtimeMs === before.mtimeMs) return;
  let record = null;
  try { record = JSON.parse(String(before.raw)); } catch { /* handled below */ }
  assert.ok(
    record
      && Number.isInteger(record.pid)
      && record.pid > 0
      && Number.isFinite(record.heartbeatIntervalMs)
      && record.heartbeatIntervalMs > 0,
    `${message}: mtime changed without a live heartbeat record`,
  );
  let alive = false;
  try {
    process.kill(record.pid, 0);
    alive = true;
  } catch (err) {
    alive = err?.code === "EPERM";
  }
  assert.ok(alive, `${message}: mtime changed but lock holder PID ${record.pid} is not alive`);
  assert.ok(
    after.mtimeMs > before.mtimeMs && after.mtimeMs <= Date.now() + 1_000,
    `${message}: mtime moved outside a live heartbeat window`,
  );
}

function resolveProdDataDir() {
  const siblingProd = join(dirname(PLUGIN_DIR), "DSH-Home", ".dsh-data", "superfish");
  if (existsSync(siblingProd)) return siblingProd;
  return join(dirname(dshHomeDir()), ".dsh-data", "superfish");
}

function listFilesRecursive(dir, extFilter) {
  const out = [];
  if (!existsSync(dir)) return out;
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (extFilter(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

console.log(`[verify-v23-hardening] node=${process.version}`);

// ── 1. DirLock 0-byte corrupt lock grace-period reclaim + reap-claim mutual exclusion
await test("1. DirLock 0-byte corrupt lock grace-period reclaim & reap-claim mutual exclusion", () => {
  const dir = makeTempDir("dirlock");
  try {
    const lockPath = join(dir, ".superfish.lock");
    const claimPath = `${lockPath}.reap-claim.lock`;

    // 1a. Fresh 0-byte corrupt lock inside grace period MUST NOT be reaped
    writeFileSync(lockPath, "", "utf8");
    assert.throws(
      () => DirLock.acquire(dir, ".superfish.lock", { corruptGraceMs: 5_000 }),
      (err) => err instanceof DirLockError && err.code === "DATA_DIR_LOCKED",
      "Fresh 0-byte corrupt lock inside grace period must fail closed",
    );

    // 1b. Aged 0-byte corrupt lock past grace period MUST be reclaimed cleanly
    const tenSecAgo = new Date(Date.now() - 10_000);
    utimesSync(lockPath, tenSecAgo, tenSecAgo);
    const l1 = DirLock.acquire(dir, ".superfish.lock", { corruptGraceMs: 5_000 });
    assert.equal(l1.isHeld(), true);
    assert.equal(existsSync(claimPath), false, ".reap-claim.lock must be cleaned up after reclaim");
    l1.release();

    // 1c. Stale dead-PID lock WITH fresh active .reap-claim.lock MUST respect mutual exclusion
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: 99999998, host: hostname(), token: "dead-1", acquiredAt: new Date().toISOString() }),
      "utf8",
    );
    writeFileSync(
      claimPath,
      JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() }),
      "utf8",
    );
    assert.throws(
      () => DirLock.acquire(dir, ".superfish.lock", { claimStaleMs: 30_000 }),
      (err) => err instanceof DirLockError && err.code === "DATA_DIR_LOCKED",
      "Active reap-claim ticket must block concurrent reaper",
    );

    // 1d. Abandoned stale .reap-claim.lock older than claimStaleMs MUST be safely reaped
    const oneMinAgo = new Date(Date.now() - 60_000);
    utimesSync(claimPath, oneMinAgo, oneMinAgo);
    const l2 = DirLock.acquire(dir, ".superfish.lock", { claimStaleMs: 5_000 });
    assert.equal(l2.isHeld(), true);
    assert.equal(existsSync(claimPath), false, "Stale reap-claim ticket must be cleaned up");
    l2.release();
  } finally {
    safeRm(dir);
  }
});

// ── 2. VersionedFileStore OptimisticLockError + Symlink/Junction escape defense
await test("2. VersionedFileStore OptimisticLockError conflict & symlink/junction root escape defense", () => {
  const rootDir = makeTempDir("vfs-root");
  const outsideDir = makeTempDir("vfs-outside");
  try {
    const vfs = new VersionedFileStore(rootDir);

    // 2a. Create new file requiring non-existence (`expectedRawSha256: null`)
    const w1 = vfs.write("notes/doc.md", "v1 content", { expectedRawSha256: null });
    assert.equal(w1.rawSha256.length, 64);

    // 2b. Creating again with `expectedRawSha256: null` throws OptimisticLockError
    assert.throws(
      () => vfs.write("notes/doc.md", "overwrite attempt", { expectedRawSha256: null }),
      (err) =>
        err instanceof OptimisticLockError
        && err.code === "OPTIMISTIC_LOCK_CONFLICT"
        && err.actualRawSha256 === w1.rawSha256,
    );

    // 2c. Updating with wrong sha throws OptimisticLockError and preserves original bytes
    assert.throws(
      () => vfs.write("notes/doc.md", "bad sha", { expectedRawSha256: "0".repeat(64) }),
      (err) => err instanceof OptimisticLockError && err.code === "OPTIMISTIC_LOCK_CONFLICT",
    );
    assert.equal(vfs.readText("notes/doc.md"), "v1 content");

    // 2d. Updating with matching expectedRawSha256 succeeds
    const w2 = vfs.write("notes/doc.md", "v2 content", { expectedRawSha256: w1.rawSha256 });
    assert.notEqual(w2.rawSha256, w1.rawSha256);
    assert.equal(vfs.readText("notes/doc.md"), "v2 content");

    // 2e. Directory junction / symlink escape pointing outside rootDir MUST throw SYMLINK_ESCAPE
    const linkPath = join(rootDir, "escaped-link");
    symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");

    assert.throws(
      () => vfs.resolvePath("escaped-link/pwned.md"),
      (err) => err instanceof PathSecurityError && err.code === "SYMLINK_ESCAPE",
    );
    assert.throws(
      () => vfs.write("escaped-link/pwned.md", "should never be written"),
      (err) => err instanceof PathSecurityError && err.code === "SYMLINK_ESCAPE",
    );
    assert.equal(existsSync(join(outsideDir, "pwned.md")), false, "Escaped write must never touch outsideDir");
  } finally {
    safeRm(rootDir);
    safeRm(outsideDir);
  }
});

// ── 3. canonicalJson undefined omission + sf_events zero broken links + composite secret redaction
await test("3. canonicalJson skips object undefined + sf_events chain intact + composite secret redaction", () => {
  // 3a. canonicalJson semantics
  assert.equal(
    canonicalJson({ z: 1, skipMe: undefined, a: "ok", nested: { drop: undefined, keep: true } }),
    '{"a":"ok","nested":{"keep":true},"z":1}',
  );
  assert.equal(canonicalJson([1, undefined, "x"]), '[1,null,"x"]');
  const cyc = { a: 1 };
  cyc.self = cyc;
  assert.throws(() => canonicalJson(cyc), /circular/i);

  // 3b. sf_events append with undefined properties & composite secret keys -> redacted + 0 broken links
  const dir = makeTempDir("events-redact");
  const st = SqliteStorage.open({ dataDir: dir });
  try {
    const secrets = [
      "RAW-API-KEY-VAL-111",
      "RAW-ACCESS-TOK-222",
      "RAW-BEARER-VAL-333",
      "RAW-PASSWD-VAL-444",
      "RAW-PRIVKEY-VAL-555",
      "RAW-COOKIE-VAL-666",
      "RAW-CRED-VAL-777",
    ];
    for (let i = 0; i < 3; i += 1) {
      st.appendEvent({
        type: "v23.hardening.audit",
        actor: { kind: "human", id: "tester" },
        subject: { kind: "system", id: `sub_${i}` },
        payload: {
          idx: i,
          omittedField: undefined,
          safeNote: "visible-text",
          openai_api_key: secrets[0],
          userAccessToken: secrets[1],
          x_bearer_header: secrets[2],
          db_password_hash: secrets[3],
          nested: {
            omittedNested: undefined,
            privateKeyPem: secrets[4],
            sessionCookieJar: secrets[5],
            awsCredentialId: secrets[6],
          },
        },
        refs: [{ kind: "system", id: `sub_${i}` }],
        traceId: `trc_v23_${i}`,
      });
    }

    const rows = [...st.iterateAllEvents()];
    assert.equal(rows.length, 3);
    for (const row of rows) {
      for (const s of secrets) {
        assert.equal(row.payload.includes(s), false, `Composite secret leaked into sf_events: ${s}`);
      }
      assert.equal(row.payload.includes("omittedField"), false, "undefined object keys must be omitted");
      assert.equal(row.payload.includes("omittedNested"), false, "nested undefined keys must be omitted");
      assert.equal(row.payload.includes("[REDACTED]"), true);
      assert.equal(row.payload.includes("visible-text"), true);
    }

    const verified = verifyEventChain(rows);
    assert.equal(verified.ok, true, `Event chain broken: ${verified.reason}`);
    assert.equal(verified.verified, 3);
    assert.equal(verified.firstBrokenSeq, null);
  } finally {
    st.close();
    safeRm(dir);
  }
});

// ── 4. preview-server.mjs only accepts isolated synthetic preview dirs (EXIT 2 otherwise)
await test("4. preview-server.mjs refuses live production dir and removed --allow-live-write (EXIT 2)", () => {
  const prodDir = resolveProdDataDir();
  const prodLock = join(prodDir, ".superfish.lock");
  const lockBefore = snapLockFile(prodLock);

  const scriptPath = join(PLUGIN_DIR, "scripts", "preview-server.mjs");

  // 4a. Default invocation (no --data-dir) targets production dir -> MUST exit 2
  const resDefault = spawnSync(process.execPath, [scriptPath], {
    cwd: PLUGIN_DIR,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env },
  });
  assert.equal(resDefault.status, 2, `Expected EXIT 2 for default prod dir, got ${resDefault.status}: ${resDefault.stderr}`);
  assert.ok(
    resDefault.stderr.includes("安全拦截")
      && resDefault.stderr.includes("只允许打开隔离的合成试读目录")
      && resDefault.stderr.includes("--allow-live-write 不再受支持"),
    `Expected Chinese safety warning in stderr, got: ${resDefault.stderr}`,
  );

  // 4b. Explicit --data-dir with mixed-case / forward-slash normalization matching prod dir -> MUST exit 2
  const mixedCaseProd = prodDir.replace(/\\/g, "/").toLowerCase() + "/";
  const resExplicit = spawnSync(process.execPath, [scriptPath, "--data-dir", mixedCaseProd], {
    cwd: PLUGIN_DIR,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env },
  });
  assert.equal(resExplicit.status, 2, `Expected EXIT 2 for explicit normalized prod dir, got ${resExplicit.status}`);
  assertLockUntouchedByPreview(
    lockBefore,
    snapLockFile(prodLock),
    "preview-server must never create, replace, rewrite, or remove .superfish.lock in prod dir",
  );
});

// ── 5. Real production DB copy migration rehearsal (Control v2->v3, Memory v1->v2, 32,746 events)
const prodDir = resolveProdDataDir();
const prodControl = join(prodDir, "control.sqlite");
const prodMemory = join(prodDir, "memory.sqlite");
if (existsSync(prodControl) && existsSync(prodMemory)) {
  await test("5. Isolated prod DB copy migration (Control v2->v3, Memory v1->v2), full event-chain verify & integrity_check=ok", () => {
    // When a live DSH host holds `.superfish.lock`, the user is actively using the product:
    // normal writes and SQLite auto-checkpoints may update both WAL and main DB files at any
    // moment. Byte-identical production snapshots are therefore only meaningful without a live
    // host; the isolated-copy migration rehearsal below still runs in every case.
    const liveHostHoldingLock = existsSync(join(prodDir, ".superfish.lock"));
    const prodWatchFiles = (liveHostHoldingLock
      ? []
      : ["control.sqlite", "control.sqlite-wal", "memory.sqlite", "memory.sqlite-wal", "corpus.sqlite", "corpus.sqlite-wal", ".superfish.lock"]
    ).map((f) => join(prodDir, f));
    const beforeProd = prodWatchFiles.map((p) => [p, snapFile(p)]);
    if (liveHostHoldingLock) {
      console.log("    ↳ live host holds .superfish.lock: skipping byte-identical prod snapshot guard (SQLite may checkpoint concurrently); isolated-copy rehearsal still enforced");
    }

    const copyDir = makeTempDir("prod-migrate-rehearsal");
    let st = null;
    try {
      // Copy ONLY SQLite files (+ -wal if present) into isolated os.tmpdir(); never open prod files!
      copyFileSync(prodControl, join(copyDir, "control.sqlite"));
      if (existsSync(`${prodControl}-wal`)) {
        copyFileSync(`${prodControl}-wal`, join(copyDir, "control.sqlite-wal"));
      }
      copyFileSync(prodMemory, join(copyDir, "memory.sqlite"));
      if (existsSync(`${prodMemory}-wal`)) {
        copyFileSync(`${prodMemory}-wal`, join(copyDir, "memory.sqlite-wal"));
      }

      // Open isolated copy via SqliteStorage -> triggers Control v2->v3 and Memory v1->v2 migrations!
      st = SqliteStorage.open({ dataDir: copyDir });

      const health = st.getMigrationHealth();
      assert.equal(health.control.ok, true, `Control migration health failed: ${JSON.stringify(health.control)}`);
      assert.ok(health.control.version >= 6, `Migrated prod copy control.sqlite must be >= v6, got ${health.control.version}`);
      assert.equal(health.memory.ok, true, `Memory migration health failed: ${JSON.stringify(health.memory)}`);
      assert.ok(health.memory.version >= 5, `Migrated prod copy memory.sqlite must be >= v5, got ${health.memory.version}`);

      // Verify v3 / v2 structural invariants
      assert.equal(
        st.controlDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sf_leases'").get(),
        undefined,
        "sf_leases must be dropped after Control v3 migration",
      );
      const auditCols = st.controlDb.prepare("PRAGMA table_info(sf_audit)").all().map((r) => String(r.name));
      for (const col of ["on_behalf_of", "recorded_by", "delegation_ref"]) {
        assert.ok(auditCols.includes(col), `Migrated sf_audit missing ${col}`);
      }
      const batchCols = st.memoryDb.prepare("PRAGMA table_info(vault_import_batches)").all().map((r) => String(r.name));
      assert.ok(batchCols.includes("overwritten_docs_json"), "Migrated vault_import_batches missing overwritten_docs_json");
      const memTriggers = st.memoryDb
        .prepare("SELECT name FROM sqlite_master WHERE type='trigger'")
        .all()
        .map((r) => String(r.name));
      assert.ok(memTriggers.includes("trg_mem_admission_edits_no_update"));
      assert.ok(memTriggers.includes("trg_mem_admission_edits_no_delete"));

      // PRAGMA foreign_key_check = 0 & PRAGMA integrity_check = ok on both DBs
      const ctrlFk = st.controlDb.prepare("PRAGMA foreign_key_check").all();
      assert.equal(ctrlFk.length, 0, `control.sqlite foreign_key_check non-empty: ${JSON.stringify(ctrlFk.slice(0, 5))}`);
      const memFk = st.memoryDb.prepare("PRAGMA foreign_key_check").all();
      assert.equal(memFk.length, 0, `memory.sqlite foreign_key_check non-empty: ${JSON.stringify(memFk.slice(0, 5))}`);

      const ctrlInt = st.controlDb.prepare("PRAGMA integrity_check").get();
      assert.equal(Object.values(ctrlInt ?? {})[0], "ok", "control.sqlite integrity_check must be ok");
      const memInt = st.memoryDb.prepare("PRAGMA integrity_check").get();
      assert.equal(Object.values(memInt ?? {})[0], "ok", "memory.sqlite integrity_check must be ok");

      // Full sf_events hash-chain verification (>=32,743, prod has 32,746)
      const chain = verifyEventChain(st.iterateAllEvents());
      assert.equal(chain.ok, true, `Migrated prod event chain broken: ${chain.reason}`);
      assert.ok(chain.verified >= 32743, `Expected >= 32743 verified events, got ${chain.verified}`);
      assert.equal(chain.verified, chain.total);
      console.log(`    ↳ prod-copy rehearsal verified: control v${health.control.version}, memory v${health.memory.version}, events=${chain.verified}/${chain.total}, fk=0, integrity=ok`);

      st.close();
      st = null;

      // Verify reopened read-only check succeeds cleanly
      const roCtrl = openSqlite(join(copyDir, "control.sqlite"), { readOnly: true });
      try {
        const metaEdition = roCtrl.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get();
  assert.equal(String(metaEdition?.value ?? ""), "v3.2-unified");
      } finally {
        roCtrl.close();
      }
    } finally {
      try { st?.close(); } catch { /* ignore */ }
      safeRm(copyDir);
    }

    // Confirm production directory is 100% untouched byte-for-byte
    for (const [p, before] of beforeProd) {
      assert.deepEqual(snapFile(p), before, `Production file must remain completely untouched: ${p}`);
    }
  });
}

// ── 6. Client lib/client.js: SuperfishDecisionCardBody strict result check, 5 slots, 0 native <select>
await test("6. Client lib/client.js: DecisionCardBody strict act() validation, 5 slots & zero native <select>", async () => {
  const clientPath = join(PLUGIN_DIR, "lib", "client.js");
  const clientCode = readFileSync(clientPath, "utf8");

  // 6a. Zero native `<select>` in both src/client/**/*.tsx and bundled lib/client.js
  const clientSrcFiles = listFilesRecursive(join(PLUGIN_DIR, "src", "client"), (n) => n.endsWith(".ts") || n.endsWith(".tsx"));
  for (const f of clientSrcFiles) {
    const srcText = readFileSync(f, "utf8");
    assert.equal(/<select[\s>]/i.test(srcText), false, `Native <select> found in ${f}`);
  }
  assert.equal(/\bjsxs?\(\s*["']select["']/.test(clientCode), false, "Native select element found in lib/client.js");

  // 6b. Stateful hook harness executing the REAL bundled `lib/client.js`
  let hookStates = [];
  let hookIndex = 0;
  const reactStub = {
    memo: (component) => component,
    useId: () => 'stub-id',
    Component: class Component {
      constructor(props) { this.props = props; }
    },
    useState(initial) {
      const idx = hookIndex++;
      if (idx >= hookStates.length) {
        hookStates.push(typeof initial === "function" ? initial() : initial);
      }
      const setState = (next) => {
        hookStates[idx] = typeof next === "function" ? next(hookStates[idx]) : next;
      };
      return [hookStates[idx], setState];
    },
    useEffect() {},
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    useRef(v) { return { current: v }; },
    useDeferredValue(v) { return v; },
    useLayoutEffect() {},
    createContext(defaultValue) {
      const ctx = { _currentValue: defaultValue };
      ctx.Provider = (props) => props?.children ?? null;
      ctx.Consumer = () => null;
      return ctx;
    },
    useContext(ctx) { return ctx && "_currentValue" in ctx ? ctx._currentValue : undefined; },
    Fragment: Symbol("Fragment"),
  };
  const jsxStub = {
    jsx(type, props) { return { $$el: true, type, props: props ?? {} }; },
    jsxs(type, props) { return { $$el: true, type, props: props ?? {} }; },
    Fragment: reactStub.Fragment,
  };
  // DSH official client plugins also require `react-dom` at runtime (portal host etc.);
  // stub the portal entry so the client bundle loads under the VM harness.
  const reactDomStub = {
    createPortal: (node) => node,
    flushSync: (fn) => (typeof fn === "function" ? fn() : undefined),
  };

  let loaded = null;
  const fakeWindow = {
    __ModuleLoader__: { load(def) { loaded = def; } },
  };
  vm.runInNewContext(clientCode, { window: fakeWindow, globalThis: fakeWindow, console });
  assert.ok(loaded && typeof loaded.factory === "function");

  const clientMod = loaded.factory((spec) => {
    if (spec === "react") return reactStub;
    if (spec === "react/jsx-runtime") return jsxStub;
    if (spec === "react-dom") return reactDomStub;
    throw new Error(`Unexpected external client require: ${spec}`);
  });

  // Mount client plugin & verify all 5 slots + actionCards registration
  const registeredSlots = [];
  let actionCardDesc = null;
  const mockClientCtx = {
    slots: {
      inject(_slot, cb) { cb(); return () => {}; },
      register(opts, comp) { registeredSlots.push({ opts, comp }); return () => {}; },
    },
    get(svc) {
      if (svc === "actionCards") {
        return {
          register(desc) { actionCardDesc = desc; return () => {}; },
        };
      }
      return undefined;
    },
    inject(_deps, cb) { cb(mockClientCtx); },
    effect(fn) { fn(); },
  };
  clientMod.apply(mockClientCtx);

  const slotNames = registeredSlots.map((s) => s.opts.name);
  for (const expected of [
    "main",
    "sidebar.panellist",
    "sidebar.panellist.trailing",
    "conversation.session.panel.section",
    "conversation.chat.assistant-actions",
  ]) {
    assert.ok(slotNames.includes(expected), `Missing required client slot: ${expected}`);
  }
  assert.equal(actionCardDesc?.action, "superfish.decision");
  assert.equal(typeof actionCardDesc?.Body, "function");

  // Helper: render WrappedBody -> unwrap PanelErrorBoundary -> render real SuperfishDecisionCardBody
  function renderTree(node) {
    if (node === null || node === undefined || typeof node === "boolean") return null;
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(renderTree);
    if (typeof node === "object" && node.$$el) {
      if (typeof node.type === "function") {
        if (node.type.prototype && typeof node.type.prototype.render === "function") {
          const inst = new node.type(node.props);
          return renderTree(inst.render());
        }
        return renderTree(node.type(node.props));
      }
      return {
        tag: node.type,
        props: node.props,
        children: renderTree(node.props?.children),
      };
    }
    return node;
  }

  function collectText(node) {
    if (node === null || node === undefined) return "";
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(collectText).join(" ");
    if (typeof node === "object") return collectText(node.children);
    return "";
  }

  function findNode(node, predicate) {
    if (!node || typeof node !== "object") return null;
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = findNode(item, predicate);
        if (hit) return hit;
      }
      return null;
    }
    if (predicate(node)) return node;
    return findNode(node.children, predicate);
  }

  async function testDecisionActOutcome(actImpl) {
    hookStates = [];
    const baseProps = {
      proposal: {
        cardId: "card_v23_test",
        action: "superfish.decision",
        title: "测试决策标题",
        brief: "测试决策正文说明",
        details: { proposalId: "adm_test_1" },
      },
      act: actImpl,
    };
    const renderOnce = () => {
      hookIndex = 0;
      return renderTree(jsxStub.jsx(actionCardDesc.Body, baseProps));
    };
    const initialTree = renderOnce();
    const adoptBtn = findNode(
      initialTree,
      (n) => n.tag === "button" && collectText(n).trim() === "采纳",
    );
    assert.ok(adoptBtn && typeof adoptBtn.props.onClick === "function", "Adopt button must be rendered");
    await adoptBtn.props.onClick();
    // Flush microtask queue so async runVerb completes state updates
    await new Promise((r) => setTimeout(r, 10));
    return renderOnce();
  }

  // 6c. act() returns undefined -> MUST show error alert, NEVER fake success!
  const treeUndef = await testDecisionActOutcome(async () => undefined);
  const textUndef = collectText(treeUndef);
  assert.ok(findNode(treeUndef, (n) => n.props?.role === "alert"), "act()=undefined must render role=alert");
  assert.ok(textUndef.includes("操作未完成") && textUndef.includes("操作失败"), `Expected error copy, got: ${textUndef}`);
  assert.equal(textUndef.includes("已采纳"), false, "act()=undefined MUST NOT claim success!");

  // 6d. act() returns { status: "refused", reason: "仅限主人操作" } -> MUST show real refusal reason, NEVER fake success!
  const treeRefused = await testDecisionActOutcome(async () => ({ status: "refused", reason: "仅限主人操作" }));
  const textRefused = collectText(treeRefused);
  assert.ok(findNode(treeRefused, (n) => n.props?.role === "alert"), "act()=refused must render role=alert");
  assert.ok(textRefused.includes("仅限主人操作"), `Expected refusal reason, got: ${textRefused}`);
  assert.equal(textRefused.includes("已采纳"), false, "act()=refused MUST NOT claim success!");

  // 6e. act() returns { status: "settled", decision } -> MUST show success and NO alert!
  const treeSettled = await testDecisionActOutcome(async () => ({
    status: "settled",
    decision: { cardId: "card_v23_test", action: "superfish.decision", phase: "adopted" },
  }));
  const textSettled = collectText(treeSettled);
  assert.equal(findNode(treeSettled, (n) => n.props?.role === "alert"), null, "settled result must not render alert");
  assert.ok(textSettled.includes("已采纳"), `Expected settled success text, got: ${textSettled}`);
  assert.equal(/[✓✗]/.test(textSettled), false, `Client copy must not contain ✓/✗ decorative glyphs: ${textSettled}`);

  // 6f. Terminal phases (`dismissed` / `snoozed`) + missing proposalId fallback
  hookStates = [];
  hookIndex = 0;
  const dismissedText = collectText(
    renderTree(
      jsxStub.jsx(actionCardDesc.Body, {
        proposal: { cardId: "c_d", action: "superfish.decision", title: "t", brief: "b", details: { proposalId: "adm_2" } },
        decision: { phase: "dismissed" },
        act: async () => ({ status: "settled" }),
      }),
    ),
  );
  assert.ok(dismissedText.includes("已忽略"), `dismissed phase copy missing: ${dismissedText}`);

  hookStates = [];
  hookIndex = 0;
  const snoozedText = collectText(
    renderTree(
      jsxStub.jsx(actionCardDesc.Body, {
        proposal: { cardId: "c_s", action: "superfish.decision", title: "t", brief: "b", details: { proposalId: "adm_3" } },
        decision: { phase: "snoozed" },
        act: async () => ({ status: "settled" }),
      }),
    ),
  );
  assert.ok(snoozedText.includes("已暂缓"), `snoozed phase copy missing: ${snoozedText}`);

  hookStates = [];
  hookIndex = 0;
  const fallbackRendered = renderTree(
    jsxStub.jsx(actionCardDesc.Body, {
      proposal: { cardId: "c_fb", action: "superfish.decision", title: "t", brief: "b", details: {} },
      fallback: "FALLBACK_RENDERED_SENTINEL",
      act: async () => ({ status: "settled" }),
    }),
  );
  assert.equal(collectText(fallbackRendered), "FALLBACK_RENDERED_SENTINEL");
});

// ── 7. R1 Negative Regression: Partial/Wrong-ID question answers MUST fail with INCOMPLETE_ANSWERS (never synthesize)
await test("7. R1 Negative: 2-question ticket rejects partial/wrong/empty answers & keeps Promise pending until complete", async () => {
  const dir = makeTempDir("r1-incomplete-answers");
  let capturedHook = null;
  const mockCtx = {
    get() { return undefined; },
    on(eventName, handler) {
      if (eventName === "user-questions/request") capturedHook = handler;
      return () => {};
    },
  };
  const handle = applyForTest(mockCtx, { dataDir: dir, aiWorkerEnabled: false, pendingQuestionTimeoutMs: 5_000 });
  try {
    const { engine, questionRouter } = handle;
    const leaderBot = engine.createBot({ name: "R1负责人", whenText: "测试" }, "owner").data;
    const workerBot = engine.createBot({ name: "R1执行者", whenText: "测试" }, "owner").data;
    const proj = engine.createProject({ name: "R1测试项目", type: "code" }, "owner").data;
    const stream = engine.createStream({
      projectKey: proj.key,
      name: "研发线",
      actorId: "owner",
    }).data;
    const execSess = engine.upsertSession({
      host: "dsh",
      sessionId: "dsh_r1_exec",
      botId: workerBot.botId,
      projectId: proj.projectId,
      streamId: stream.streamId,
      title: "R1执行会话",
    }).data;
    const leaderSess = engine.upsertSession({
      host: "dsh",
      sessionId: "dsh_r1_leader",
      botId: leaderBot.botId,
      projectId: proj.projectId,
      streamId: stream.streamId,
      title: "R1负责人会话",
    }).data;
    assert.equal(
      engine.assignProjectRole({
        projectKey: proj.key,
        botId: leaderBot.botId,
        role: "leader",
        streamId: stream.streamId,
        sessionTitle: leaderSess.title,
        sessionUid: leaderSess.sessionUid,
        assignedBy: "owner",
      }).ok,
      true,
    );

    let settled = false;
    const pendingPromise = capturedHook(
      {
        agent: { id: execSess.sessionId },
        wait: { callId: "call_r1_multi" },
        questions: [
          { id: "q1", question: "问题一：选哪个构建目标？", options: [{ label: "ESM" }, { label: "CJS" }] },
          { id: "q2", question: "问题二：是否开启压缩？", options: [{ label: "开启" }, { label: "关闭" }] },
        ],
      },
      async () => ({ answers: [] }),
    ).then((v) => {
      settled = true;
      return v;
    });

    await new Promise((r) => setTimeout(r, 20));
    const ticket = engine.listQuestionTickets({ projectId: proj.projectId, status: "routed_to_leader" }).data[0];
    assert.ok(ticket, "Intercepted 2-question ticket must exist");
    assert.equal(questionRouter.getPendingCount(), 1);

    // 7a. Only 1 of 2 questions answered -> MUST reject with INCOMPLETE_ANSWERS
    const partialRes = questionRouter.answerTicket({
      ticketId: ticket.ticketId,
      answers: [{ id: "q1", selected: ["ESM"] }],
      actorKind: "bot",
      actorId: leaderBot.botId,
      recordedBy: "tool:superfish_answer_question",
    });
    assert.equal(partialRes.ok, false);
    assert.equal(partialRes.code, "INCOMPLETE_ANSWERS");
    assert.equal(settled, false, "Partial answer must NOT resolve pending Promise");
    assert.equal(questionRouter.getPendingCount(), 1, "Pending suspension must remain intact");
    assert.equal(engine.getQuestionTicket(ticket.ticketId).data.status, "routed_to_leader");

    // 7b. Wrong question ID -> MUST reject with INCOMPLETE_ANSWERS
    const wrongIdRes = questionRouter.answerTicket({
      ticketId: ticket.ticketId,
      answers: [
        { id: "q1", selected: ["ESM"] },
        { id: "q_unknown", selected: ["开启"] },
      ],
      actorKind: "bot",
      actorId: leaderBot.botId,
      recordedBy: "tool:superfish_answer_question",
    });
    assert.equal(wrongIdRes.ok, false);
    assert.equal(wrongIdRes.code, "INCOMPLETE_ANSWERS");
    assert.equal(settled, false);

    // 7c. Empty answer (neither selected nor custom) for q2 -> MUST reject
    const emptyAnsRes = questionRouter.answerTicket({
      ticketId: ticket.ticketId,
      answers: [
        { id: "q1", selected: ["ESM"] },
        { id: "q2", selected: [], custom: "   " },
      ],
      actorKind: "bot",
      actorId: leaderBot.botId,
      recordedBy: "tool:superfish_answer_question",
    });
    assert.equal(emptyAnsRes.ok, false);
    assert.equal(emptyAnsRes.code, "INCOMPLETE_ANSWERS");
    assert.equal(settled, false);

    // 7d. Complete valid answers for both q1 and q2 -> MUST succeed and unblock Promise with exact answers
    const okRes = questionRouter.answerTicket({
      ticketId: ticket.ticketId,
      answers: [
        { id: "q1", selected: ["ESM"] },
        { id: "q2", selected: ["开启"], custom: "生产构建压缩" },
      ],
      actorKind: "bot",
      actorId: leaderBot.botId,
      recordedBy: "tool:superfish_answer_question",
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.unblockedLive, true);
    const finalPayload = await pendingPromise;
    assert.equal(settled, true);
    assert.equal(questionRouter.getPendingCount(), 0);
    assert.equal(finalPayload.answers.length, 2);
    assert.deepEqual(finalPayload.answers[0], { id: "q1", selected: ["ESM"] });
    assert.deepEqual(finalPayload.answers[1], { id: "q2", selected: ["开启"], custom: "生产构建压缩" });
    assert.equal(engine.getQuestionTicket(ticket.ticketId).data.status, "answered");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── 8. R2 Negative Regression: Tool caller spoofing another BOT's botId via exec.agent.id MUST be denied & audited
await test("8. R2 Negative: superfish_* tools reject BOT spoofing (exec.agent.id=BOT A claiming BOT B) & audit deny", async () => {
  const dir = makeTempDir("r2-actor-spoof");
  const registeredTools = new Map();
  const mockCtx = {
    get(name) {
      if (name === "tools") {
        return {
          register(def) {
            registeredTools.set(def.name, def);
            return () => registeredTools.delete(def.name);
          },
        };
      }
      return undefined;
    },
    on() { return () => {}; },
  };
  const handle = applyForTest(mockCtx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const botA = engine.createBot({ name: "普通执行BOT_A", whenText: "无目录绑定权限" }, "owner").data;
    const botB = engine.createBot({ name: "授权主脑BOT_B", whenText: "有目录绑定权限" }, "owner").data;
    const proj = engine.createProject({ name: "R2权限隔离测试", type: "code" }, "owner").data;

    // Grant `project.root.bind` ONLY to botB, NEVER to botA
    engine.createPolicy({
      subjectKind: "bot",
      subjectId: botB.botId,
      capability: "project.root.bind",
      scopeKind: "project",
      scopeId: proj.projectId,
      effect: "allow",
      grantedBy: "owner",
      humanApprovalVerified: true,
      reason: "仅授权 BOT B 绑定目录",
    });

    // Register host session bound to botA
    engine.upsertSession({
      host: "dsh",
      sessionId: "dsh_sess_bot_a",
      botId: botA.botId,
      projectId: proj.projectId,
      title: "BOT A 会话",
    });
    // Register host session bound to botB
    engine.upsertSession({
      host: "dsh",
      sessionId: "dsh_sess_bot_b",
      botId: botB.botId,
      projectId: proj.projectId,
      title: "BOT B 会话",
    });

    const bindTool = registeredTools.get("superfish_bind_project_root");
    assert.ok(bindTool, "superfish_bind_project_root must be registered");

    // 8a. Session of BOT A claims args.botId = BOT B -> MUST return ACTOR_SPOOFING_DENIED & write sf_audit deny!
    const spoofOut = await bindTool.execute(
      { projectKey: proj.key, path: "I:/work/spoof-dir", label: "冒充尝试", botId: botB.botId },
      { callId: "call_spoof_01", agent: { id: "dsh_sess_bot_a" } },
    );
    assert.equal(spoofOut.ok, false);
    assert.equal(spoofOut.error, "ACTOR_SPOOFING_DENIED");
    const auditsAfterSpoof = engine.listAudits(10).data;
    assert.ok(
      auditsAfterSpoof.some((a) => a.action === "tool.superfish_bind_project_root.actor_spoof" && a.decision === "deny" && a.delegationRef === "call_spoof_01"),
      "Spoofing attempt must be logged in immutable sf_audit with non-empty delegationRef",
    );

    // 8b. Session of BOT A passes its true BOT A id -> proceeds to L3 policy check -> POLICY_DENIED (not granted)
    const deniedPolicyOut = await bindTool.execute(
      { projectKey: proj.key, path: "I:/work/bot-a-dir", label: "真实BOT A无权限", botId: botA.botId },
      { callId: "call_real_a_01", agent: { id: "dsh_sess_bot_a" } },
    );
    assert.equal(deniedPolicyOut.error, "POLICY_DENIED");

    // 8c. Missing agent.id in provided host exec on sensitive tool -> ACTOR_SPOOFING_DENIED
    const missingAgentOut = await bindTool.execute(
      { projectKey: proj.key, path: "I:/work/no-agent", botId: botB.botId },
      { callId: "call_no_agent" },
    );
    assert.equal(missingAgentOut.ok, false);
    assert.equal(missingAgentOut.error, "ACTOR_SPOOFING_DENIED");

    // 8d. Session of BOT B passes its true BOT B id -> policy allows and binds cleanly with non-empty delegationRef
    const okBindOut = await bindTool.execute(
      { projectKey: proj.key, path: "I:/work/bot-b-authorized", label: "BOT B合法绑定", botId: botB.botId },
      { callId: "call_real_b_01", agent: { id: "dsh_sess_bot_b" } },
    );
    assert.equal(okBindOut.path.toLowerCase(), "i:/work/bot-b-authorized");
    const auditsAfterAllow = engine.listAudits(10).data;
    assert.ok(
      auditsAfterAllow.some((a) => a.action === "project.root.bind" && a.decision === "allow" && a.delegationRef === "call_real_b_01"),
      "Authorized bind audit must record host callId in delegationRef",
    );
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── 9. O1 Negative Regression: Stale `running` sf_ai_tasks leases MUST expire & release budget
await test("9. O1 Negative: leaseNextAiTask reclaims expired stale running tasks & unblocks queued task", () => {
  const dir = makeTempDir("o1-stale-lease");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    // Enqueue 2 tasks of 4 units each (= 8 units total, filling default budget limit 8)
    const t1 = engine.enqueueAiTask({ kind: "judge", scope: "global", payload: { n: 1 }, estimateUnits: 4 }).data;
    const t2 = engine.enqueueAiTask({ kind: "judge", scope: "global", payload: { n: 2 }, estimateUnits: 4 }).data;
    const l1 = engine.leaseNextAiTask().data;
    const l2 = engine.leaseNextAiTask().data;
    assert.equal(l1.leased?.taskId, t1.taskId);
    assert.equal(l2.leased?.taskId, t2.taskId);

    // Enqueue a 3rd task while both running leases are still fresh -> budget exhausted -> parked
    const tBlocked = engine.enqueueAiTask({ kind: "judge", scope: "global", payload: { n: 3 }, estimateUnits: 2 }).data;
    const blockedLease = engine.leaseNextAiTask({ staleLeaseMs: 60_000 }).data;
    assert.equal(blockedLease.leased, null);
    assert.equal(blockedLease.parkedTaskId, tBlocked.taskId);
    assert.equal(blockedLease.reclaimedExpiredCount, 0);

    // Simulate crash: backdate started_at of both running tasks to 5 minutes ago
    const staleIso = new Date(Date.now() - 5 * 60_000).toISOString();
    st.controlDb
      .prepare("UPDATE sf_ai_tasks SET started_at = ? WHERE task_id IN (?, ?)")
      .run(staleIso, t1.taskId, t2.taskId);

    // Enqueue fresh queued task t4 and lease with staleLeaseMs: 1000
    const t4 = engine.enqueueAiTask({ kind: "judge", scope: "global", payload: { n: 4 }, estimateUnits: 2 }).data;
    const recoveredLease = engine.leaseNextAiTask({ staleLeaseMs: 1_000 }).data;
    assert.equal(recoveredLease.reclaimedExpiredCount, 2, "Must reclaim both stale running leases");
    assert.equal(recoveredLease.leased?.taskId, t4.taskId, "Must lease queued task after budget freed");

    const staleRows = st.controlDb
      .prepare("SELECT task_id, status, finished_at, park_reason FROM sf_ai_tasks WHERE task_id IN (?, ?)")
      .all(t1.taskId, t2.taskId);
    assert.equal(staleRows.length, 2);
    for (const row of staleRows) {
      assert.equal(row.status, "expired");
      assert.ok(typeof row.finished_at === "string" && row.finished_at.length > 0);
      assert.equal(row.park_reason, "lease_expired");
    }
  } finally {
    engine.close();
    safeRm(dir);
  }
});

// ── 10. O2 Negative Regression: Atomic ingestVaultBatch (pre-validation + mid-batch DB failure rollback)
await test("10. O2 Negative: ingestVaultBatch leaves 0 orphan files on path error or mid-batch DB failure & preserves overwritten files", () => {
  const dir = makeTempDir("o2-vault-atomic");
  const st = SqliteStorage.open({ dataDir: dir });
  const engine = new SuperfishEngine(st);
  try {
    // Seed an existing vault file so we also verify overwrite restoration!
    const seedRes = engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "初始种子",
      files: [{ relPath: "existing/keep.md", content: "# Original\nOriginal Body v1" }],
      actorId: "owner",
    });
    assert.equal(seedRes.ok, true);
    const existingDiskPath = join(dir, "vault", "existing", "keep.md");
    assert.equal(readFileSync(existingDiskPath, "utf8"), "# Original\nOriginal Body v1");

    // 10a. 3 files: 1st overwrites existing, 2nd new valid, 3rd has `../escape.md` -> Phase 0 rejects before ANY write!
    const badPathRes = engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "越界路径批次",
      files: [
        { relPath: "existing/keep.md", content: "# Mutated\nShould never persist" },
        { relPath: "notes/orphan-should-not-exist.md", content: "# Orphan\nShould never exist" },
        { relPath: "../escape.md", content: "# Escape" },
      ],
      actorId: "owner",
    });
    assert.equal(badPathRes.ok, false);
    assert.equal(existsSync(join(dir, "vault", "notes", "orphan-should-not-exist.md")), false, "File #2 must NOT exist on disk");
    assert.equal(readFileSync(existingDiskPath, "utf8"), "# Original\nOriginal Body v1", "Overwritten existing file must stay byte-exact");
    assert.equal(engine.listVaultImportBatches().data.length, 1, "No failed batch row in DB");

    // 10b. Mid-batch SQLite failure AFTER files #1 and #2 were written to disk -> Phase 2 compensating rollback!
    st.memoryDb.exec(`
      CREATE TRIGGER trg_test_fail_vault_batch
      BEFORE INSERT ON vault_import_batches
      BEGIN
        SELECT RAISE(ABORT, 'SIMULATED_DB_TX_FAILURE');
      END;
    `);
    try {
      const dbFailRes = engine.ingestVaultBatch({
        sourceKind: "markdown",
        sourceLabel: "事务中途失败批次",
        files: [
          { relPath: "existing/keep.md", content: "# Overwritten During Tx\nMust be rolled back" },
          { relPath: "notes/mid-batch-new.md", content: "# Mid Batch New\nMust be deleted on rollback" },
        ],
        actorId: "owner",
      });
      assert.equal(dbFailRes.ok, false);
      assert.ok(dbFailRes.message.includes("SIMULATED_DB_TX_FAILURE"));
      assert.equal(existsSync(join(dir, "vault", "notes", "mid-batch-new.md")), false, "New file written before DB error must be unlinked");
      assert.equal(readFileSync(existingDiskPath, "utf8"), "# Original\nOriginal Body v1", "Existing file modified before DB error must be restored");
      assert.equal(engine.listVaultImportBatches().data.length, 1, "DB must have 0 residual batch rows");
      assert.equal(engine.listVaultDocs().data.length, 1, "DB must have 0 residual vault_doc rows");
    } finally {
      st.memoryDb.exec("DROP TRIGGER IF EXISTS trg_test_fail_vault_batch;");
    }

    // 10c. Bonus hardening check: `active_files_json` dedup & 100-item cap
    const s = engine.upsertSession({ host: "dsh", sessionId: "dsh_active_files_cap", title: "dedup" }).data;
    const batchPaths = [];
    for (let i = 0; i < 120; i += 1) batchPaths.push(`src/file_${i}.ts`);
    // Include duplicates too
    batchPaths.push("src/file_10.ts", "src/file_119.ts");
    const ev = engine.recordDiskEvidence({
      hostSessionId: s.sessionId,
      toolName: "edit",
      paths: batchPaths,
      isError: false,
    });
    assert.equal(ev.ok, true);
    assert.equal(ev.data.activeFiles.length, 100, "activeFiles must be capped at 100 unique entries");
    assert.equal(new Set(ev.data.activeFiles).size, 100, "activeFiles must be deduplicated");
    assert.equal(ev.data.activeFiles[ev.data.activeFiles.length - 1], "src/file_119.ts");
  } finally {
    engine.close();
    safeRm(dir);
  }
});

// ── 11. T11: AnalysisRunner real 3-stage lock-free execution, incremental persistence, no-route fail & abort
await test("11. T11: AnalysisRunner real 3-stage LLM execution, progress lifecycle, no-route fail & abort", async () => {
  const dir = makeTempDir("t11-analysis-runner");
  let withoutInitiatorCount = 0;
  const streamCalls = [];

  const mockCtx = {
    get(name) {
      if (name === "agents") {
        return {
          async withoutInitiator(fn) {
            withoutInitiatorCount += 1;
            return await fn();
          },
          list() {
            return [];
          },
        };
      }
      if (name === "agentDefaultModel") {
        return {
          currentSelection() {
            return { provider: "magpie", model: "aimxapi/gemini-4-neon-t" };
          },
        };
      }
      if (name === "llm") {
        return {
          async *stream(opts) {
            assert.equal(typeof opts.provider, "string");
            assert.equal(typeof opts.model, "string");
            assert.ok(Array.isArray(opts.messages) && opts.messages[0]?.role === "user");
            assert.ok(Array.isArray(opts.messages[0]?.content) && opts.messages[0].content[0]?.type === "text");
            streamCalls.push({ provider: opts.provider, model: opts.model, system: opts.system });
            const promptText = opts.messages[0].content[0].text;

            // If prompt contains the abort sentinel, wait until AbortSignal fires
            if (promptText.includes("ABORT_SENTINEL_DOC")) {
              await new Promise((resolve, reject) => {
                if (opts.signal?.aborted) {
                  reject(new Error("ABORTED"));
                  return;
                }
                const onAbort = () => reject(new Error("ABORTED"));
                opts.signal?.addEventListener("abort", onAbort, { once: true });
                setTimeout(() => {
                  opts.signal?.removeEventListener("abort", onAbort);
                  resolve();
                }, 5_000);
              });
            }

            const extractPromptArray = (txt) => {
              const unbounded = txt.replace(/<\/?untrusted_data_[a-f0-9]+>/g, "");
              const idx = unbounded.lastIndexOf("\n[");
              return JSON.parse(idx >= 0 ? unbounded.slice(idx + 1) : unbounded.slice(unbounded.indexOf("[")));
            };

            if (opts.system.includes("个人知识库分析")) {
              const docs = extractPromptArray(promptText);
              const payload = {
                classifications: docs.map((d) => ({
                  docId: d.docId,
                  category: d.relPath.includes("漫剧") ? "AI漫剧" : "工程脚本",
                  summary: `自动摘要：${d.title}`,
                })),
                proposals: docs.some((d) => d.relPath.includes("漫剧"))
                  ? [
                      {
                        scopeId: "general",
                        kind: "lesson",
                        title: "分镜镜头切换先定情绪节拍",
                        body: "在编写 AI 漫剧分镜提示词前，先锁定每一镜的情绪节拍与景别切换，避免画面跳跃。",
                      },
                    ]
                  : [],
              };
              yield { type: "text-delta", delta: "```json\n" + JSON.stringify(payload) + "\n```" };
              yield { type: "finish", reason: { kind: "stop" } };
              return;
            }

            // Corpus triage
            const segs = extractPromptArray(promptText);
            const payload = {
              triageVerdicts: segs.map((s) => ({
                segmentId: s.segmentId,
                verdict: s.excerpt.includes("方法论") ? "high_value" : "junk",
                reason: s.excerpt.includes("方法论") ? "包含可复用方法论" : "纯寒暄噪音",
              })),
            };
            yield { type: "text-delta", delta: JSON.stringify(payload) };
            yield { type: "finish", reason: { kind: "stop" } };
          },
        };
      }
      return undefined;
    },
    on() {
      return () => {};
    },
  };

  const handle = applyForTest(mockCtx, { dataDir: dir, aiWorkerEnabled: false });
  const server = createServer((req, res) => {
    void handle.panelHandler(req, res);
  });
  const port = await listenOnSafePort(server);
  const baseUrl = `http://127.0.0.1:${port}/superfish/api`;

  let rwCorpus = null;
  try {
    const { engine, analysisRunner } = handle;

    // 11a. Seed 3 vault docs -> vault_analysis runs 2 chunks (2 + 1)
    const ingestRes = engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "T11知识库",
      files: [
        { relPath: "10-漫剧/镜头语言.md", content: "# 镜头语言\n推拉摇移与情绪曲线方法论。" },
        { relPath: "10-漫剧/角色一致性.md", content: "# 角色一致性\n多镜人物服装锚定清单。" },
        { relPath: "80-资料库/构建脚本.md", content: "# 构建脚本\nNode 构建与体检命令记录。" },
      ],
      actorId: "owner",
    });
    assert.equal(ingestRes.ok, true);

    const memCountBefore = engine.listMemories().data.length;
    const pullVaultHttp = await fetch(`${baseUrl}/analysis/batches/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ groupKind: "vault_analysis", batchSize: 10, autoRun: true }),
    });
    assert.equal(pullVaultHttp.status, 201);
    const pullVaultJson = await pullVaultHttp.json();
    assert.equal(pullVaultJson.ok, true);
    assert.equal(pullVaultJson.data.running, true);
    assert.equal(pullVaultJson.data.items.length, 3);

    await analysisRunner.waitForAll();

    const ovVault = engine.getAnalysisOverview().data;
    const vaultBatch = ovVault.recentBatches.find((b) => b.batchId === pullVaultJson.data.batch.batchId);
    assert.ok(vaultBatch, "vault batch must appear in overview");
    assert.equal(vaultBatch.status, "done");
    assert.equal(vaultBatch.phase, "done");
    assert.equal(vaultBatch.processedCount, 3);
    assert.equal(vaultBatch.itemCount, 3);
    assert.equal(vaultBatch.modelUsed, "magpie/aimxapi/gemini-4-neon-t");
    assert.equal(vaultBatch.errorMessage, null);
    assert.ok(ovVault.vaultAnalyzedDocs >= 3, "all 3 vault docs must persist in sf_vault_doc_meta");
    assert.equal(engine.listMemories().data.length, memCountBefore, "proposals must stay in Ready-Only mem_admissions");
    assert.ok(withoutInitiatorCount >= 2, "must call agents.withoutInitiator for each chunk");

    // 11b. Seed corpus.sqlite (read-only invariant!) -> corpus_triage
    rwCorpus = openSqlite(join(dir, "corpus.sqlite"));
    rwCorpus
      .prepare("INSERT INTO corpus_session (host, session_id, sid8, title) VALUES ('dsh', 'sess_t11', 't11s0001', 'T11会话')")
      .run();
    const insSeg = rwCorpus.prepare(
      `INSERT INTO corpus_segment
       (host, session_id, loc, part, role, occurred_at, text, chars, raw_sha256, stored_sha256, byte_from, byte_to, offset_space, ingested_at, fts_tokens)
       VALUES ('dsh', 'sess_t11', ?, 0, 'user', '2026-12-13T00:00:00.000Z', ?, 12, '0000', '0000', 0, 12, 'utf8', '2026-12-13T00:00:00.000Z', '')`,
    );
    insSeg.run("L1", "今天总结了一套三段无锁异步写库方法论，必须沉淀下来");
    insSeg.run("L2", "嗯嗯好的收到");
    rwCorpus.close();
    rwCorpus = null;

    const pullCorpus = engine.pullNextAnalysisBatch({ groupKind: "corpus_triage", batchSize: 10 }).data;
    assert.equal(pullCorpus.items.length, 2);
    const triageOutcome = await analysisRunner.runBatch(pullCorpus.batch, pullCorpus.items);
    assert.equal(triageOutcome.status, "done");
    assert.equal(triageOutcome.processedCount, 2);

    const ovCorpus = engine.getAnalysisOverview().data;
    assert.equal(ovCorpus.corpusTriagedSegments, 2);
    assert.equal(ovCorpus.corpusHighValueSegments, 1);
    assert.equal(ovCorpus.corpusJunkSegments, 1);
    const roCorpus = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      assert.equal(Number(roCorpus.prepare("SELECT count(*) AS n FROM corpus_segment").get().n), 2, "corpus.sqlite must remain untouched");
    } finally {
      roCorpus.close();
    }

    // 11c. Abort in-flight batch via HTTP POST /analysis/batches/:id/abort
    engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "T11中止测试",
      files: [{ relPath: "99-test/abort.md", content: "# ABORT_SENTINEL_DOC\n用于测试手动中止" }],
      actorId: "owner",
    });
    const pullAbortHttp = await fetch(`${baseUrl}/analysis/batches/pull`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ groupKind: "vault_analysis", batchSize: 10, autoRun: true }),
    });
    const pullAbortJson = await pullAbortHttp.json();
    const abortBatchId = pullAbortJson.data.batch.batchId;
    await new Promise((r) => setTimeout(r, 25));
    const abortHttp = await fetch(`${baseUrl}/analysis/batches/${encodeURIComponent(abortBatchId)}/abort`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(abortHttp.status, 200);
    await analysisRunner.waitForAll();
    const abortedBatch = engine.getAnalysisOverview().data.recentBatches.find((b) => b.batchId === abortBatchId);
    assert.equal(abortedBatch?.status, "failed");
    assert.equal(abortedBatch?.phase, "aborted");
    assert.ok(abortedBatch?.errorMessage?.includes("中止"));
  } finally {
    try { rwCorpus?.close(); } catch { /* ignore */ }
    await new Promise((r) => server.close(r));
    handle.dispose();
    safeRm(dir);
  }

  // 11d. Separate instance with NO LLM route -> must fail honestly with Chinese error (never stuck running)
  const dirNoLlm = makeTempDir("t11-no-llm");
  const handleNoLlm = applyForTest({ get: () => undefined, on: () => () => {} }, { dataDir: dirNoLlm, aiWorkerEnabled: false });
  try {
    handleNoLlm.engine.ingestVaultBatch({
      sourceKind: "markdown",
      sourceLabel: "无模型测试",
      files: [{ relPath: "notes/no-model.md", content: "# 无模型测试\n检查无路由诚实报错。" }],
      actorId: "owner",
    });
    const pulled = handleNoLlm.engine.pullNextAnalysisBatch({ groupKind: "vault_analysis", batchSize: 10 }).data;
    const outcome = await handleNoLlm.analysisRunner.runBatch(pulled.batch, pulled.items);
    assert.equal(outcome.status, "failed");
    assert.ok(outcome.errorMessage?.includes("未检测到可用 DSH 模型路由"));
    const batchView = handleNoLlm.engine.getAnalysisOverview().data.recentBatches.find((b) => b.batchId === pulled.batch.batchId);
    assert.equal(batchView?.status, "failed");
    assert.ok(batchView?.errorMessage?.includes("未检测到可用 DSH 模型路由"));
  } finally {
    handleNoLlm.dispose();
    safeRm(dirNoLlm);
  }
});

// ── 12. T12: GET /superfish/api/llm/models grouped catalog + single-provider fault tolerance
await test("12. T12: GET /superfish/api/llm/models returns grouped provider catalog & tolerates single-provider error", async () => {
  const dir = makeTempDir("t12-llm-models");
  const mockCtx = {
    get(name) {
      if (name === "agentDefaultModel") {
        return {
          currentSelection() {
            return { provider: "deepseek-account", model: "deepseek-flash" };
          },
        };
      }
      if (name === "llm") {
        return {
          listProviders() {
            return [
              { id: "deepseek-account", name: "DeepSeek 官方账号" },
              { id: "broken-provider", name: "故障供应商" },
              { id: "magpie", name: "Magpie 网关" },
            ];
          },
          async listModels(provider) {
            if (provider === "broken-provider") {
              throw new Error("Simulated provider catalog failure");
            }
            if (provider === "deepseek-account") {
              return [
                { provider, id: "deepseek-flash", name: "DeepSeek-V41-Flash", description: "高速多模态" },
              ];
            }
            return [
              { provider, id: "aimxapi/gemini-4-neon-t", name: "Gemini 4 Neon" },
            ];
          },
        };
      }
      return undefined;
    },
    on() {
      return () => {};
    },
  };
  const handle = applyForTest(mockCtx, { dataDir: dir, aiWorkerEnabled: false });
  const server = createServer((req, res) => {
    void handle.panelHandler(req, res);
  });
  await listenOnSafePort(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}/superfish/api`;
  try {
    const res = await fetch(`${baseUrl}/llm/models`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.deepEqual(json.data.defaultSelection, { provider: "deepseek-account", model: "deepseek-flash" });
    assert.equal(json.data.providers.length, 3);
    const ds = json.data.providers.find((p) => p.id === "deepseek-account");
    const broken = json.data.providers.find((p) => p.id === "broken-provider");
    const magpie = json.data.providers.find((p) => p.id === "magpie");
    assert.equal(ds.models[0].ref, "model:deepseek-account/deepseek-flash");
    assert.equal(ds.models[0].name, "DeepSeek-V41-Flash");
    assert.equal(broken.models.length, 0, "Failing provider must gracefully degrade to empty models without breaking response");
    assert.equal(magpie.models[0].ref, "model:magpie/aimxapi/gemini-4-neon-t");
  } finally {
    await new Promise((r) => server.close(r));
    handle.dispose();
    safeRm(dir);
  }

  // Offline host without `llm` service -> graceful empty catalog
  const dirOffline = makeTempDir("t12-llm-offline");
  const handleOffline = applyForTest({ get: () => undefined, on: () => () => {} }, { dataDir: dirOffline, aiWorkerEnabled: false });
  const serverOffline = createServer((req, res) => {
    void handleOffline.panelHandler(req, res);
  });
  await listenOnSafePort(serverOffline);
  try {
    const res = await fetch(`http://127.0.0.1:${serverOffline.address().port}/superfish/api/llm/models`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.deepEqual(json.data, { defaultSelection: null, providers: [] });
  } finally {
    await new Promise((r) => serverOffline.close(r));
    handleOffline.dispose();
    safeRm(dirOffline);
  }
});

// ── 13. T13: syncExistingHostSessions + POST /superfish/api/sessions/sync filtering & idempotency
await test("13. T13: syncExistingHostSessions filters blank/subagent/side/archived & preserves manual project_id", async () => {
  const dir = makeTempDir("t13-session-sync");
  const mockSessions = [
    { sessionId: "s_blank", blank: true, cwd: "/work/proj-a", projections: { values: { title: "空白会话" } } },
    { sessionId: "s_sub", origin: "subagent", cwd: "/work/proj-a", projections: { values: { title: "子代理会话" } } },
    { sessionId: "s_side", origin: "side", cwd: "/work/proj-a", projections: { values: { title: "侧栏会话" } } },
    { sessionId: "s_archived", cwd: "/work/proj-a", projections: { values: { title: "已归档会话" } } },
    { sessionId: "s_matched", cwd: "/work/proj-a/sub", running: true, projections: { values: { title: "命中目录主会话" } } },
    { sessionId: "s_unassigned", cwd: "/work/other-dir", running: false, projections: { values: { title: "未命中待认领会话" } } },
  ];
  const mockCtx = {
    get(name) {
      if (name === "sessionController") {
        return {
          async list() {
            return { items: mockSessions };
          },
        };
      }
      if (name === "workspaceRegistry") {
        return { archivedSessionIds: ["s_archived"] };
      }
      return undefined;
    },
    on() {
      return () => {};
    },
  };

  const handle = applyForTest(mockCtx, { dataDir: dir, aiWorkerEnabled: false });
  const server = createServer((req, res) => {
    void handle.panelHandler(req, res);
  });
  await listenOnSafePort(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}/superfish/api`;
  try {
    const { engine } = handle;
    const projA = engine.createProject({ name: "项目甲", type: "code", rootPath: "/work/proj-a" }, "owner").data;
    const projB = engine.createProject({ name: "项目乙", type: "ops" }, "owner").data;

    // Direct helper invocation
    const syncRes = await syncExistingHostSessions(mockCtx, engine);
    assert.equal(syncRes.synced, 2);
    assert.equal(syncRes.skippedArchived, 1);
    assert.equal(syncRes.skippedSubagentOrBlank, 3);

    const allSessions = engine.listSessions().data;
    assert.equal(allSessions.length, 2, "Only 2 unarchived primary sessions should be synced");
    const matched = allSessions.find((s) => s.sessionId === "s_matched");
    const unassigned = allSessions.find((s) => s.sessionId === "s_unassigned");
    assert.equal(matched?.title, "命中目录主会话");
    assert.equal(matched?.projectId, projA.projectId);
    assert.equal(matched?.status, "active");
    assert.equal(unassigned?.title, "未命中待认领会话");
    assert.equal(unassigned?.projectId, null);
    assert.equal(unassigned?.status, "idle");

    // Manually claim s_unassigned -> projB, then trigger HTTP POST /sessions/sync again
    const claimed = engine.claimSessionToProject(unassigned.sessionUid, projB.projectId, null, "owner");
    assert.equal(claimed.ok, true);

    const httpSync = await fetch(`${baseUrl}/sessions/sync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(httpSync.status, 200);
    const httpJson = await httpSync.json();
    assert.equal(httpJson.ok, true);
    assert.equal(httpJson.data.synced, 2);

    const afterReSync = engine.listSessions().data;
    assert.equal(afterReSync.length, 2, "Re-sync must be idempotent");
    const stillClaimed = afterReSync.find((s) => s.sessionId === "s_unassigned");
    assert.equal(stillClaimed?.projectId, projB.projectId, "Re-sync must NEVER overwrite manually claimed project_id");
  } finally {
    await new Promise((r) => server.close(r));
    handle.dispose();
    safeRm(dir);
  }
});

// ── 14. T14: UX 3-Bug Root-Cause Regression (Idempotent Snooze + Auto-Halving AnalysisRunner + Chinese Scope Labels)
await test("14. T14: Idempotent snooze collapse, AnalysisRunner 6->3+3 max-tokens self-heal & zero 「general」 leak", async () => {
  const dir = makeTempDir("t14-ux-polish");
  const observedCalls = [];

  const mockCtx = {
    get(name) {
      if (name === "agents") {
        return {
          async withoutInitiator(fn) {
            return await fn();
          },
          list() {
            return [];
          },
        };
      }
      if (name === "agentDefaultModel") {
        return {
          currentSelection() {
            return { provider: "deepseek-account", model: "deepseek-flash" };
          },
        };
      }
      if (name === "llm") {
        return {
          async *stream(opts) {
            const promptText = opts.messages[0].content[0].text;
            const unbounded = promptText.replace(/<\/?untrusted_data_[a-f0-9]+>/g, "");
            const arrStart = unbounded.lastIndexOf("\n[");
            const jsonSlice = arrStart >= 0 ? unbounded.slice(arrStart + 1) : unbounded.slice(unbounded.indexOf("["));
            const segs = JSON.parse(jsonSlice);
            observedCalls.push({ count: segs.length, maxTokens: opts.maxTokens });

            // Simulate reasoning model exhausting output budget on a 6-segment chunk
            if (segs.length >= 6) {
              yield { type: "text-delta", delta: '{"triageVerdicts":[{"segmentId":' };
              yield { type: "finish", reason: { kind: "max-tokens" } };
              return;
            }

            // Single-item sentinel to verify accurate Chinese error copy when even chunk.length===1 hits max-tokens
            if (segs.length === 1 && String(segs[0]?.excerpt ?? "").includes("FORCE_SINGLE_MAX_TOKENS")) {
              yield { type: "text-delta", delta: '{"triageVerdicts":[' };
              yield { type: "finish", reason: { kind: "max-tokens" } };
              return;
            }

            const payload = {
              triageVerdicts: segs.map((s) => ({
                segmentId: s.segmentId,
                verdict: s.segmentId % 2 === 1 ? "high_value" : "junk",
                reason: s.segmentId % 2 === 1 ? "含可复用经验" : "纯寒暄",
              })),
            };
            yield { type: "text-delta", delta: JSON.stringify(payload) };
            yield { type: "finish", reason: { kind: "stop" } };
          },
        };
      }
      return undefined;
    },
    on() {
      return () => {};
    },
  };

  const handle = applyForTest(mockCtx, { dataDir: dir, aiWorkerEnabled: false });
  let rwCorpus = null;
  let rwMem = null;
  try {
    const { engine, analysisRunner } = handle;

    // ── 14a. Snooze collapses out of ready -> brewing (snoozed=true), idempotent on repeat, never auto-promoted, restores on preflight
    const pA = engine.proposeEvolutionItem({
      scopeId: "t14-snooze-scope",
      kind: "lesson",
      title: "T14 暂缓验证提案一",
      body: "用于验证点击暂缓后立即移出就绪列表并防连点重复记信号。",
      proposedBy: "worker:t14",
      autoPreflight: true,
    });
    assert.equal(pA.ok, true);
    assert.equal(pA.data.readyState, "ready");

    const pB = engine.proposeEvolutionItem({
      scopeId: "t14-snooze-scope",
      kind: "lesson",
      title: "T14 同领域活跃提案二",
      body: "用于验证采纳其他提案时不会把人工暂缓条目重新顶回就绪区。",
      proposedBy: "worker:t14",
      autoPreflight: true,
    });
    assert.equal(pB.ok, true);
    assert.equal(pB.data.readyState, "ready");

    const sn1 = engine.snoozeEvolutionProposal({ proposalId: pA.data.proposalId, actorId: "owner" });
    assert.equal(sn1.ok, true);
    const inboxAfterSn1 = engine.getEvolutionInbox().data;
    assert.equal(inboxAfterSn1.ready.some((p) => p.proposalId === pA.data.proposalId), false, "Snoozed item must leave inbox.ready");
    const brewingItem = inboxAfterSn1.brewing.find((p) => p.proposalId === pA.data.proposalId);
    assert.ok(brewingItem, "Snoozed item must enter inbox.brewing");
    assert.equal(brewingItem.preflight?.snoozed, true, "Snoozed item must carry preflight.snoozed === true");
    assert.ok(typeof brewingItem.preflight?.snoozedAt === "string" && brewingItem.preflight.snoozedAt.length > 0);

    // Repeat snooze 3 times -> idempotent, ZERO additional snooze signals!
    const sn2 = engine.snoozeEvolutionProposal({ proposalId: pA.data.proposalId, actorId: "owner" });
    const sn3 = engine.snoozeEvolutionProposal({ proposalId: pA.data.proposalId, actorId: "owner" });
    assert.equal(sn2.ok && sn3.ok, true);
    assert.equal(sn2.data.signalId, sn1.data.signalId);
    assert.equal(sn3.data.signalId, sn1.data.signalId);
    const roMemCheck = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      const sigCount = Number(
        roMemCheck
          .prepare("SELECT count(*) AS n FROM mem_outcome_signals WHERE kind = 'snooze' AND target_id = ?")
          .get(pA.data.proposalId)?.n ?? 0,
      );
      assert.equal(sigCount, 1, `Expected exactly 1 snooze signal after repeat clicks, got ${sigCount}`);
    } finally {
      roMemCheck.close();
    }

    // Adopting another proposal in the same scope must NOT promote the manually snoozed item back into ready
    const adoptB = engine.adoptEvolutionProposal({ proposalId: pB.data.proposalId, actorId: "owner" });
    assert.equal(adoptB.ok, true);
    const stillSnoozed = engine.getEvolutionProposal(pA.data.proposalId).data;
    assert.equal(stillSnoozed.readyState, "brewing", "promoteNextRateLimited must NEVER promote a manually snoozed proposal");
    assert.equal(stillSnoozed.preflight?.snoozed, true);

    // Explicit re-preflight restores proposal back to ready and clears snoozed
    const rePreflight = engine.preflightEvolutionProposal(pA.data.proposalId);
    assert.equal(rePreflight.ok, true);
    assert.equal(rePreflight.data.readyState, "ready");
    assert.notEqual(rePreflight.data.preflight?.snoozed, true);
    assert.equal(engine.getEvolutionInbox().data.ready.some((p) => p.proposalId === pA.data.proposalId), true);

    // ── 14b. AnalysisRunner auto-halves 6-segment chunk on max-tokens -> 3 + 3 -> done 6/6
    rwCorpus = openSqlite(join(dir, "corpus.sqlite"));
    rwCorpus
      .prepare("INSERT INTO corpus_session (host, session_id, sid8, title) VALUES ('dsh', 'sess_t14', 't14s0001', 'T14语料会话')")
      .run();
    const insSeg = rwCorpus.prepare(
      `INSERT INTO corpus_segment
       (host, session_id, loc, part, role, occurred_at, text, chars, raw_sha256, stored_sha256, byte_from, byte_to, offset_space, ingested_at, fts_tokens)
       VALUES ('dsh', 'sess_t14', ?, 0, 'user', '2026-12-13T00:00:00.000Z', ?, 20, '0000', '0000', 0, 20, 'utf8', '2026-12-13T00:00:00.000Z', '')`,
    );
    for (let i = 1; i <= 6; i += 1) {
      insSeg.run(`L${i}`, `第 ${i} 段历史语料：验证自动折半重试自愈逻辑。`);
    }
    rwCorpus.close();
    rwCorpus = null;

    const pulled6 = engine.pullNextAnalysisBatch({ groupKind: "corpus_triage", batchSize: 6 }).data;
    assert.equal(pulled6.items.length, 6);
    const out6 = await analysisRunner.runBatch(pulled6.batch, pulled6.items);
    assert.equal(out6.status, "done", `Expected auto-halved batch to succeed, got ${out6.status}: ${out6.errorMessage}`);
    assert.equal(out6.processedCount, 6);
    assert.deepEqual(
      observedCalls.map((c) => c.count),
      [6, 3, 3],
      `Expected chunk sizes [6, 3, 3] after auto-halving retry, got ${JSON.stringify(observedCalls)}`,
    );
    assert.ok(observedCalls.every((c) => c.maxTokens === 4096), "corpus_triage must use maxTokens=4096");
    const ovAfter6 = engine.getAnalysisOverview().data;
    assert.equal(ovAfter6.corpusTriagedSegments, 6);
    assert.equal(ovAfter6.corpusHighValueSegments, 3);
    assert.equal(ovAfter6.corpusJunkSegments, 3);

    // Verify single-item max-tokens still fails cleanly with accurate Chinese guidance
    rwCorpus = openSqlite(join(dir, "corpus.sqlite"));
    rwCorpus
      .prepare(
        `INSERT INTO corpus_segment
         (host, session_id, loc, part, role, occurred_at, text, chars, raw_sha256, stored_sha256, byte_from, byte_to, offset_space, ingested_at, fts_tokens)
         VALUES ('dsh', 'sess_t14', 'L7', 0, 'user', '2026-12-13T00:00:00.000Z', 'FORCE_SINGLE_MAX_TOKENS 单条超长', 30, '0000', '0000', 0, 30, 'utf8', '2026-12-13T00:00:00.000Z', '')`,
      )
      .run();
    rwCorpus.close();
    rwCorpus = null;
    const pulled1 = engine.pullNextAnalysisBatch({ groupKind: "corpus_triage", batchSize: 1 }).data;
    const out1 = await analysisRunner.runBatch(pulled1.batch, pulled1.items);
    assert.equal(out1.status, "failed");
    assert.ok(
      out1.errorMessage?.includes("单条样本模型输出仍达上限") && out1.errorMessage?.includes("非长思考快速模型"),
      `Expected accurate Chinese error message on single-item max-tokens, got: ${out1.errorMessage}`,
    );

    // ── 14c. buildHumanStoryCard & legacy DB story_card_json map `general` -> `通用经验` with ZERO 「general」 leak
    const freshCard = buildHumanStoryCard({
      proposalId: "adm_t14_card",
      scopeId: "general",
      kind: "lesson",
      title: "验证通用领域中文显示",
      body: "所有面向人类的进化卡片必须以自然中文呈现领域名称。",
      proposedBy: "worker:t14",
      preflight: null,
    });
    assert.ok(freshCard.originStory.includes("「通用经验」"), `originStory should use 通用经验: ${freshCard.originStory}`);
    assert.ok(freshCard.impactSummary.includes("「通用经验」"), `impactSummary should use 通用经验: ${freshCard.impactSummary}`);
    assert.equal(JSON.stringify(freshCard).includes("「general」"), false, "Fresh storyCard must not contain 「general」");

    const mappedAiManju = buildHumanStoryCard({
      proposalId: "adm_t14_manju",
      scopeId: "ai-manju",
      kind: "rule",
      title: "漫剧分镜规则",
      body: "分镜需锁定景别与情绪节拍。",
      proposedBy: "worker:t14",
      preflight: null,
    });
    assert.ok(mappedAiManju.originStory.includes("「AI 漫剧」"), `Expected AI 漫剧 mapping: ${mappedAiManju.originStory}`);

    // Legacy DB row with pre-existing raw 「general」 in story_card_json MUST be localized on read!
    const legacyProp = engine.proposeEvolutionItem({
      scopeId: "general",
      kind: "lesson",
      title: "历史遗留 general 卡片测试",
      body: "模拟旧版本已落库的 story_card_json 含英文 general 标签。",
      proposedBy: "worker:legacy",
      autoPreflight: true,
    }).data;
    rwMem = openSqlite(join(dir, "memory.sqlite"));
    rwMem
      .prepare("UPDATE mem_admissions SET story_card_json = ? WHERE proposal_id = ?")
      .run(
        JSON.stringify({
          ...legacyProp.storyCard,
          originStory: "后台智能复盘从近期协作中提炼，建议为「general」沉淀一条实战教训。",
          impactSummary: "采纳后，后续涉及「general」的工作会自动参考这条经验，减少重复沟通与返工。",
        }),
        legacyProp.proposalId,
      );
    rwMem.close();
    rwMem = null;

    const readBackLegacy = engine.getEvolutionProposal(legacyProp.proposalId).data;
    assert.ok(readBackLegacy.storyCard.originStory.includes("「通用经验」"), `Legacy originStory not localized: ${readBackLegacy.storyCard.originStory}`);
    assert.ok(readBackLegacy.storyCard.impactSummary.includes("「通用经验」"), `Legacy impactSummary not localized: ${readBackLegacy.storyCard.impactSummary}`);
    assert.equal(JSON.stringify(readBackLegacy.storyCard).includes("「general」"), false, "Legacy storyCard must have ZERO 「general」");
  } finally {
    try { rwCorpus?.close(); } catch { /* ignore */ }
    try { rwMem?.close(); } catch { /* ignore */ }
    handle.dispose();
    safeRm(dir);
  }
});

// ── 15. T15 (O-05): AnalysisRunner incremental persistence, partial-failure resume, replay idempotency
await test("15. T15 O-05: corpus_distill persists each chunk (proposals + distilled_at) before later-chunk failure; memory_consolidate marks chunks done and never duplicates an open function revision on retry", async () => {
  const dir = makeTempDir("t15-o05-analysis");
  const observed = [];
  let distillCalls = 0;
  let memoryCalls = 0;
  let targetFunctionId = "";
  const FUNCTION_BODY = "# O05 职能修订待审体\n\n同一份正文在重放时只能存在一个待审修订。";

  const extractTrailingArray = (promptText) => {
    const unbounded = promptText.replace(/<\/?untrusted_data_[a-f0-9]+>/g, "");
    const arrStart = unbounded.lastIndexOf("\n[");
    assert.ok(arrStart >= 0, "mock prompt must contain a trailing JSON array");
    return JSON.parse(unbounded.slice(arrStart + 1));
  };

  const mockCtx = {
    get(name) {
      if (name === "agents") {
        return {
          async withoutInitiator(fn) {
            return await fn();
          },
          list() {
            return [];
          },
        };
      }
      if (name === "agentDefaultModel") {
        return {
          currentSelection() {
            return { provider: "deepseek-account", model: "deepseek-flash" };
          },
        };
      }
      if (name === "llm") {
        return {
          async *stream(opts) {
            const sys = String(opts.system ?? "");
            const promptText = String(opts?.messages?.[0]?.content?.[0]?.text ?? "");
            if (sys.includes("高价值语料深度提炼助手")) {
              const arr = extractTrailingArray(promptText);
              const segIds = arr.map((it) => Number(it.segmentId)).filter((n) => Number.isFinite(n));
              observed.push({ kind: "distill", count: segIds.length });
              const call = distillCalls;
              distillCalls += 1;
              // First 4-segment chunk succeeds; the trailing 2-segment chunk fails mid-stream.
              if (call === 1) {
                yield { type: "text-delta", delta: '{"proposals":[{"scopeId":"通用经验"' };
                yield { type: "finish", reason: { kind: "error", message: "simulated second-chunk stream outage" } };
                return;
              }
              const payload = {
                proposals: segIds.slice(0, Math.min(2, segIds.length)).map((segId, i) => ({
                  scopeId: "通用经验",
                  kind: "lesson",
                  title: `O05深炼提案-${call}-${i}`,
                  body: `从高价值语料片段提炼的可复用经验（批次 ${call}-${i}）。`,
                  tags: ["o05-distill"],
                  supersedesEntryId: null,
                  verdict: "new",
                  segmentIds: [segId],
                })),
              };
              yield { type: "text-delta", delta: JSON.stringify(payload) };
              yield { type: "finish", reason: { kind: "stop" } };
              return;
            }
            if (sys.includes("记忆整理")) {
              const arr = extractTrailingArray(promptText);
              const entryIds = arr.map((it) => String(it.entryId ?? "")).filter(Boolean);
              observed.push({ kind: "memory", count: entryIds.length });
              const call = memoryCalls;
              memoryCalls += 1;
              // First 6-entry chunk succeeds; the trailing 2-entry chunk fails mid-stream.
              if (call === 1) {
                yield { type: "text-delta", delta: '{"proposals":[{"scopeId":"通用经验"' };
                yield { type: "finish", reason: { kind: "error", message: "simulated memory chunk outage" } };
                return;
              }
              const payload = {
                proposals: [{
                  scopeId: "通用经验",
                  kind: "lesson",
                  title: `O05记忆整理提案-${call}`,
                  body: `记忆整理候选结论正文（调用 ${call}）。`,
                  tags: ["o05-memory"],
                  sourceRefs: entryIds,
                }],
                functionProposals: [{
                  proposalKind: "improve",
                  functionId: targetFunctionId,
                  body: FUNCTION_BODY,
                  covers: ["O05 幂等验证"],
                  doesNotCover: ["无关范围"],
                  steps: [{
                    title: "核对单一待审修订",
                    instruction: "重放同一正文时不得再创建第二个 proposed 修订",
                    acceptance: "仅存在一个相同正文的待审修订",
                    evidenceRequired: true,
                  }],
                  whyChange: "记忆整理组发现需要固化幂等约束",
                  rootCause: "此前重试会重复创建待审职能草案",
                  prediction: { expectedImpact: "消除重复待审草案" },
                  memEntryIds: entryIds,
                }],
              };
              yield { type: "text-delta", delta: JSON.stringify(payload) };
              yield { type: "finish", reason: { kind: "stop" } };
              return;
            }
            yield { type: "text-delta", delta: "{}" };
            yield { type: "finish", reason: { kind: "stop" } };
          },
        };
      }
      return undefined;
    },
    on() {
      return () => {};
    },
  };

  const handle = applyForTest(mockCtx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, analysisRunner } = handle;

    // ── A. corpus_distill: 6 high-value segments -> chunks [4, 2]; second chunk fails.
    const rwCorpus = openSqlite(join(dir, "corpus.sqlite"));
    try {
      rwCorpus
        .prepare("INSERT INTO corpus_session (host, session_id, sid8, title) VALUES ('dsh', 'sess_o05_distill', 'o05dis01', 'O05语料蒸馏会话')")
        .run();
      const insSeg = rwCorpus.prepare(
        `INSERT INTO corpus_segment
         (host, session_id, loc, part, role, occurred_at, text, chars, raw_sha256, stored_sha256, byte_from, byte_to, offset_space, ingested_at, fts_tokens)
         VALUES ('dsh', 'sess_o05_distill', ?, 0, 'user', '2026-12-19T00:00:00.000Z', ?, 24, '0000', '0000', 0, 24, 'utf8', '2026-12-19T00:00:00.000Z', '')`,
      );
      for (let i = 1; i <= 6; i += 1) {
        insSeg.run(`O05-L${i}`, `O05 高价值语料片段 ${i}：验证分块落库与失败续跑。`);
      }
    } finally {
      rwCorpus.close();
    }
    const tri = engine.pullNextAnalysisBatch({ groupKind: "corpus_triage", batchSize: 10 }).data;
    assert.equal(tri.items.length, 6, "triage must claim all 6 O-05 segments");
    const triRep = engine.reportAnalysisBatch({
      batchId: tri.batch.batchId,
      actorId: "t15-seed",
      triageVerdicts: tri.items.map((it) => ({ segmentId: Number(it.segmentId), verdict: "high_value", reason: "O05 高价值" })),
    });
    assert.equal(triRep.ok, true);

    const p1 = engine.pullNextAnalysisBatch({ groupKind: "corpus_distill", batchSize: 6 }).data;
    assert.equal(p1.items.length, 6, "distill batch must claim 6 high-value segments");
    const dOut1 = await analysisRunner.runBatch(p1.batch, p1.items);
    assert.equal(dOut1.status, "failed", "second chunk error must fail the batch honestly");
    assert.equal(dOut1.processedCount, 4, "only the committed first chunk counts as processed");
    assert.deepEqual(observed.filter((x) => x.kind === "distill").map((x) => x.count), [4, 2], "chunk sizes [4,2]");

    let ctrlDb = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    let memDb = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      const triRows1 = ctrlDb.prepare("SELECT segment_id, distilled_at, distilled_batch_id FROM sf_corpus_triage ORDER BY segment_id ASC").all();
      assert.equal(triRows1.length, 6);
      assert.equal(triRows1.filter((r) => r.distilled_at === null).length, 2, "failed chunk's 2 segments stay undistilled (pullable)");
      assert.equal(triRows1.filter((r) => r.distilled_batch_id === p1.batch.batchId).length, 4, "first chunk's 4 segments stamped as persisted");
      const itemRows1 = ctrlDb.prepare("SELECT status, COUNT(*) AS n FROM sf_analysis_batch_items WHERE batch_id = ? GROUP BY status").all(p1.batch.batchId);
      const byStatus1 = Object.fromEntries(itemRows1.map((r) => [String(r.status), Number(r.n)]));
      assert.equal(byStatus1.done, 4, "first chunk items are done (never re-released)");
      assert.equal(byStatus1.released, 2, "only the failed chunk's claimed items are released");
      const persistedProposals = Number(memDb.prepare("SELECT COUNT(*) AS n FROM mem_admissions WHERE proposed_by = ?").get(`analysis:${p1.batch.batchId}`).n);
      assert.ok(persistedProposals >= 1, "first chunk proposals must be in mem_admissions BEFORE the later chunk fails");
    } finally {
      ctrlDb.close();
      memDb.close();
    }

    // Retry pulls ONLY the 2 undistilled segments; successful run completes without re-billing chunk 1.
    const p2 = engine.pullNextAnalysisBatch({ groupKind: "corpus_distill", batchSize: 6 }).data;
    assert.equal(p2.items.length, 2, "retry must claim only the remaining undistilled segments");
    assert.notEqual(p2.batch.batchId, p1.batch.batchId);
    const dOut2 = await analysisRunner.runBatch(p2.batch, p2.items);
    assert.equal(dOut2.status, "done");
    assert.equal(dOut2.processedCount, 2);
    assert.deepEqual(observed.filter((x) => x.kind === "distill").map((x) => x.count), [4, 2, 2], "retry re-bills only the remaining 2 segments");
    ctrlDb = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const triRows2 = ctrlDb.prepare("SELECT distilled_at, distilled_batch_id FROM sf_corpus_triage ORDER BY segment_id ASC").all();
      assert.equal(triRows2.filter((r) => r.distilled_at === null).length, 0, "all 6 segments are distilled after resume");
      assert.equal(triRows2.filter((r) => r.distilled_batch_id === p2.batch.batchId).length, 2);
      const itemRows2 = ctrlDb.prepare("SELECT status, COUNT(*) AS n FROM sf_analysis_batch_items WHERE batch_id = ? GROUP BY status").all(p2.batch.batchId);
      assert.equal(Number(itemRows2.find((r) => String(r.status) === "done")?.n ?? 0), 2);
    } finally {
      ctrlDb.close();
    }

    // ── B. memory_consolidate: 8 memories -> chunks [6, 2]; second chunk fails.
    const fn = engine.createFunction(
      { slug: "o05-consolidate-fn", name: "O05记忆整理职能", summary: "O05 幂等回归验证", status: "published" },
      "owner",
    ).data;
    targetFunctionId = fn.functionId;
    const revBefore = engine.getFunctionDetail(fn.functionId).data.currentRevisionId;
    for (let i = 0; i < 8; i += 1) {
      const w = engine.writeMemory({
        scopeKind: "project",
        scopeId: "prj_o05_memory",
        kind: "lesson",
        title: `O05 记忆条目 ${i + 1}`,
        body: `O05 记忆正文 ${i + 1}：验证逐块完成标记、失败续跑与重复待审草案去重。`,
        createdByKind: "human",
        createdById: "owner",
      });
      assert.equal(w.ok, true);
    }
    const pm1 = engine.pullNextAnalysisBatch({ groupKind: "memory_consolidate", batchSize: 8 }).data;
    assert.equal(pm1.items.length, 8, "memory_consolidate must claim all 8 seeded memories");
    const mOut1 = await analysisRunner.runBatch(pm1.batch, pm1.items);
    assert.equal(mOut1.status, "failed");
    assert.equal(mOut1.processedCount, 6);
    assert.deepEqual(observed.filter((x) => x.kind === "memory").map((x) => x.count), [6, 2]);
    ctrlDb = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    memDb = openSqlite(join(dir, "memory.sqlite"), { readOnly: true });
    try {
      const mItems1 = ctrlDb.prepare("SELECT status, COUNT(*) AS n FROM sf_analysis_batch_items WHERE batch_id = ? GROUP BY status").all(pm1.batch.batchId);
      const mBy1 = Object.fromEntries(mItems1.map((r) => [String(r.status), Number(r.n)]));
      assert.equal(mBy1.done, 6, "memory_consolidate first chunk must be marked done immediately");
      assert.equal(mBy1.released, 2, "only the failed memory chunk is released");
      const mProp1 = Number(memDb.prepare("SELECT COUNT(*) AS n FROM mem_admissions WHERE proposed_by = ?").get(`analysis:${pm1.batch.batchId}`).n);
      assert.ok(mProp1 >= 1, "first chunk memory proposal persisted before later chunk failure");
    } finally {
      ctrlDb.close();
      memDb.close();
    }
    const fnAfterFail = engine.getFunctionDetail(fn.functionId).data;
    const proposedAfterFail = fnAfterFail.revisions.filter((r) => r.status === "proposed" && r.body.trim() === FUNCTION_BODY);
    assert.equal(proposedAfterFail.length, 1, "chunk 1 created exactly one proposed revision");
    assert.equal(fnAfterFail.currentRevisionId, revBefore, "memory_consolidate never auto-publishes");

    // Retry: only remaining 2 memories; same functionProposal body must NOT create a 2nd proposed revision.
    const pm2 = engine.pullNextAnalysisBatch({ groupKind: "memory_consolidate", batchSize: 8 }).data;
    assert.equal(pm2.items.length, 2, "retry must claim only the remaining 2 memories");
    const mOut2 = await analysisRunner.runBatch(pm2.batch, pm2.items);
    assert.equal(mOut2.status, "done");
    assert.equal(mOut2.processedCount, 2);
    assert.deepEqual(observed.filter((x) => x.kind === "memory").map((x) => x.count), [6, 2, 2], "retry re-bills only the remaining 2 memories");
    const fnFinal = engine.getFunctionDetail(fn.functionId).data;
    const proposedFinal = fnFinal.revisions.filter((r) => r.status === "proposed" && r.body.trim() === FUNCTION_BODY);
    assert.equal(proposedFinal.length, 1, "replayed identical functionProposal must not duplicate the open proposed revision");
    assert.equal(fnFinal.currentRevisionId, revBefore, "still never auto-published");
    ctrlDb = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const mItems2 = ctrlDb.prepare("SELECT status, COUNT(*) AS n FROM sf_analysis_batch_items WHERE batch_id = ? GROUP BY status").all(pm2.batch.batchId);
      assert.equal(Number(mItems2.find((r) => String(r.status) === "done")?.n ?? 0), 2, "remaining 2 items are done after resume");
      const batches = ctrlDb.prepare("SELECT batch_id, status FROM sf_analysis_batches WHERE batch_id IN (?, ?)").all(p1.batch.batchId, p2.batch.batchId);
      assert.equal(batches.find((b) => b.batch_id === p1.batch.batchId)?.status, "failed");
      assert.equal(batches.find((b) => b.batch_id === p2.batch.batchId)?.status, "done");
    } finally {
      ctrlDb.close();
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-v23-hardening] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
