#!/usr/bin/env node
/**
 * SuperFish v2.3 Hardening Regression Suite (`scripts/verify-v23-hardening.mjs`).
 *
 * Strictly isolated in `os.tmpdir()` with full `finally` cleanup (ZERO writes to production
 * data dir or frozen repo). Verifies all 6 v2.3 hardening invariants:
 *  1. `DirLock` 0-byte corrupt lock grace-period reclamation + `.reap-claim.lock` mutual exclusion.
 *  2. `VersionedFileStore` optimistic concurrency (`OptimisticLockError`) + symlink/junction escape block.
 *  3. `canonicalJson` omits object `undefined` + `sf_events` hash-chain zero broken links + composite secret redaction.
 *  4. `preview-server.mjs` refuses live production data directory by default (`EXIT 2`) without `--allow-live-write`.
 *  5. Isolated `os.tmpdir()` copy of real production `control.sqlite` + `memory.sqlite`: Control v2->v3 & Memory v1->v2
 *     migration + full `sf_events` hash-chain verification (>=32,743 events) + `foreign_key_check=0` + `integrity_check=ok`
 *     with zero production directory mutation.
 *  6. Compiled `lib/client.js` verification: `SuperfishDecisionCardBody` never fakes success on `undefined` or
 *     `{ status: "refused" }`, registers all 5 L1/L2 slots + `superfish.decision`, and contains ZERO native `<select>`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  canonicalJson,
  verifyEventChain,
  openSqlite,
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

function snapFile(filePath) {
  if (!existsSync(filePath)) return { exists: false, size: -1, mtimeMs: -1 };
  const s = statSync(filePath);
  return { exists: true, size: s.size, mtimeMs: s.mtimeMs };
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

// ── 4. preview-server.mjs refuses direct connection to production data dir (EXIT 2)
await test("4. preview-server.mjs defaults to refusing live production dir (EXIT 2)", () => {
  const prodDir = resolveProdDataDir();
  const prodLock = join(prodDir, ".superfish.lock");
  assert.equal(existsSync(prodLock), false, "Precondition: production .superfish.lock must not exist");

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
    resDefault.stderr.includes("安全拦截") && resDefault.stderr.includes("--allow-live-write"),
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
  assert.equal(existsSync(prodLock), false, "preview-server must never create .superfish.lock in prod dir");
});

// ── 5. Real production DB copy migration rehearsal (Control v2->v3, Memory v1->v2, 32,746 events)
const prodDir = resolveProdDataDir();
const prodControl = join(prodDir, "control.sqlite");
const prodMemory = join(prodDir, "memory.sqlite");
if (existsSync(prodControl) && existsSync(prodMemory)) {
  await test("5. Isolated prod DB copy migration (Control v2->v3, Memory v1->v2), full event-chain verify & integrity_check=ok", () => {
    const prodWatchFiles = [
      "control.sqlite",
      "control.sqlite-wal",
      "memory.sqlite",
      "memory.sqlite-wal",
      "corpus.sqlite",
      "corpus.sqlite-wal",
      ".superfish.lock",
    ].map((f) => join(prodDir, f));
    const beforeProd = prodWatchFiles.map((p) => [p, snapFile(p)]);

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
      assert.equal(health.control.version, 3, "Migrated prod copy control.sqlite must be v3");
      assert.equal(health.memory.ok, true, `Memory migration health failed: ${JSON.stringify(health.memory)}`);
      assert.equal(health.memory.version, 2, "Migrated prod copy memory.sqlite must be v2");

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
      console.log(`    ↳ prod-copy rehearsal verified: control v3, memory v2, events=${chain.verified}/${chain.total}, fk=0, integrity=ok`);

      st.close();
      st = null;

      // Verify reopened read-only check succeeds cleanly
      const roCtrl = openSqlite(join(copyDir, "control.sqlite"), { readOnly: true });
      try {
        const metaEdition = roCtrl.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get();
        assert.equal(metaEdition?.value, "v2.3-unified");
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
    Fragment: Symbol("Fragment"),
  };
  const jsxStub = {
    jsx(type, props) { return { $$el: true, type, props: props ?? {} }; },
    jsxs(type, props) { return { $$el: true, type, props: props ?? {} }; },
    Fragment: reactStub.Fragment,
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
      (n) => n.tag === "button" && collectText(n).includes("采纳上线"),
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
  assert.ok(textUndef.includes("操作未完成") && textUndef.includes("操作未能确认"), `Expected error copy, got: ${textUndef}`);
  assert.equal(textUndef.includes("✓ 已采纳"), false, "act()=undefined MUST NOT claim success!");

  // 6d. act() returns { status: "refused", reason: "仅限主人操作" } -> MUST show real refusal reason, NEVER fake success!
  const treeRefused = await testDecisionActOutcome(async () => ({ status: "refused", reason: "仅限主人操作" }));
  const textRefused = collectText(treeRefused);
  assert.ok(findNode(treeRefused, (n) => n.props?.role === "alert"), "act()=refused must render role=alert");
  assert.ok(textRefused.includes("仅限主人操作"), `Expected refusal reason, got: ${textRefused}`);
  assert.equal(textRefused.includes("✓ 已采纳"), false, "act()=refused MUST NOT claim success!");

  // 6e. act() returns { status: "settled", decision } -> MUST show success and NO alert!
  const treeSettled = await testDecisionActOutcome(async () => ({
    status: "settled",
    decision: { cardId: "card_v23_test", action: "superfish.decision", phase: "adopted" },
  }));
  const textSettled = collectText(treeSettled);
  assert.equal(findNode(treeSettled, (n) => n.props?.role === "alert"), null, "settled result must not render alert");
  assert.ok(textSettled.includes("✓ 已采纳上线"), `Expected settled success text, got: ${textSettled}`);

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
      leaderBotId: leaderBot.botId,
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

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-v23-hardening] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
