#!/usr/bin/env node
/**
 * O-09 storage hardening regression suite (`scripts/verify-o09-storage-hardening.mjs`).
 *
 * Strictly isolated in `os.tmpdir()` (never touches the live data dir / profile / repo DBs).
 * Exercises the built host artifact `lib/index.js` (Artifact Truth). Cross-process DirLock
 * children import the small `lib/test-exports.js` seam instead of booting the full host bundle.
 * The opt-in mutation self-proof (`O09_SELF_TEST=1`) copies `src/` into a temp sandbox, introduces
 * single-point source regressions and rebuilds the artifact there before running the suite.
 *
 * Groups:
 *   T1 DirLock identity: PID-reuse detection via processStartTime, live holder protection,
 *      heartbeat mtime refresh, release token fence.
 *   T2 DirLock heartbeat lease: stale heartbeat with unverifiable start time is reclaimed,
 *      fresh heartbeat protects, stale `.reap-claim.lock` is cleaned up.
 *   T3 DirLock deterministic TOCTOU: stale claim takeover never deletes a freshly-written ticket;
 *      lock CAS never deletes a lock replaced after observation (hook-orchestrated races).
 *   T4 DirLock crash recovery + cross-process live-holder contention.
 *   T5 DirLock multi-process stale-claim race: exactly one winner per round, no leftovers.
 *   T6 VersionedFileStore path policy: NTFS ADS colon rejected, `..notes.md` allowed,
 *      sibling-prefix junction escape blocked, Windows case-insensitive containment.
 *   T7 RealpathCache invalidation: junction swap after warm cache is detected/evicted,
 *      recovery works, root-as-junction works, capacity/TTL/no-negative-cache invariants.
 *   T8 atomicWriteFile: pre-commit guard cleanup, Windows rename retry (injected EPERM/EBUSY/
 *      EACCES), normal write intact, cached resolve performance sanity.
 *   T9 sqlite-engine mutation proxy: RETURNING writes via get/all/iterate notify; comment /
 *      literal semicolons in exec() do not hide mutations; read-only SQL never notifies.
 *   T10 sqlite-engine tx depth keyed by raw handle (nested wrapper/raw transactions), dynamic
 *      DB alias unwrap, and degraded (missing on-disk corpus path) online hot backup.
 *
 * Env:
 *   O09_ONLY=T1,T7     run only the listed groups (prefix match)
 *   O09_SELF_TEST=1    also run the isolated-copy mutation self-proof (control green + each
 *                      single-point mutation turns its targeted group red).
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR, resolveDshSourceRoot } from "./toolchain.mjs";

const {
  DirLock,
  DirLockError,
  VersionedFileStore,
  RealpathCache,
  PathSecurityError,
  resolveSafeSubpath,
  atomicWriteFile,
  renameSyncWithRetry,
  openSqlite,
  wrapMutationTrackingDatabase,
  unwrapRawSqliteDb,
  registerSqliteDbAlias,
  inImmediateTx,
  backupSqlite,
  SqliteStorage,
} = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);

const ONLY = (process.env.O09_ONLY ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0);
const results = [];
const tempDirs = [];

function makeTempDir(tag) {
  const dir = join(
    tmpdir(),
    `sf-o09-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  } catch {
    // best-effort cleanup on transient Windows handle release
  }
}

function removeLinkIfExists(linkPath) {
  try {
    if (existsSync(linkPath)) rmSync(linkPath, { recursive: true, force: true });
  } catch {
    // best effort
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(predicate, timeoutMs = 20_000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (predicate()) return true;
    } catch {
      // transient file read — retry
    }
    await sleep(stepMs);
  }
  return false;
}

function trackChild(child) {
  // Attach immediately at spawn time: a child may exit before the test later awaits it.
  const exitPromise = new Promise((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
    child.once("error", (error) => resolve({ code: null, signal: null, error: String(error) }));
  });
  child.o09ExitPromise = exitPromise;
  return child;
}

function waitChildExit(child, timeoutMs = 40_000) {
  const exitPromise = child.o09ExitPromise ?? trackChild(child).o09ExitPromise;
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new Error("O-09 test child process timed out"));
    }, timeoutMs);
    exitPromise.then((result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result.error) reject(new Error(result.error));
      else resolve(result);
    });
  });
}

async function test(id, name, fn) {
  if (ONLY.length > 0 && !ONLY.some((token) => id === token || id.startsWith(`${token}.`))) return;
  const t0 = Date.now();
  console.log(`\n[${id}] ${name}`);
  try {
    await fn();
    results.push({ id, name, status: "PASS", ms: Date.now() - t0 });
    console.log(`  ✓ ${id}. ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ id, name, status: "FAIL", ms: Date.now() - t0, error: err instanceof Error ? err.stack ?? err.message : String(err) });
    console.error(`  ✗ ${id}. ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

const CHILD_CODE = [
  'const fs = await import("node:fs");',
  'const { DirLock } = await import(process.env.O09_DIRLOCK_URL);',
  'const sleep = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };',
  'const dir = process.env.O09_LOCK_DIR;',
  'const out = process.env.O09_OUT_FILE;',
  'const mode = process.env.O09_MODE;',
  'const baseOptions = { heartbeatIntervalMs: 30, leaseTtlMs: 1500, getProcessStartTime: () => null };',
  'if (mode === "race") {',
  '  fs.appendFileSync(process.env.O09_READY_FILE, String(process.pid) + "\\n");',
  '  const deadline = Date.now() + 20000;',
  '  while (!fs.existsSync(process.env.O09_START_FILE) && Date.now() < deadline) sleep(5);',
  '  try {',
  '    const lock = DirLock.acquire(dir, ".superfish.lock", { ...baseOptions, leaseTtlMs: 3000 });',
  '    fs.appendFileSync(out, JSON.stringify({ ok: true, pid: process.pid, token: lock.record.token }) + "\\n");',
  '    const releaseDeadline = Date.now() + 25000;',
  '    while (!fs.existsSync(process.env.O09_RELEASE_FILE) && Date.now() < releaseDeadline) {',
  '      await new Promise((resolve) => setTimeout(resolve, 5));',
  '    }',
  '    lock.release();',
  '  } catch (err) {',
  '    fs.appendFileSync(out, JSON.stringify({ ok: false, pid: process.pid, code: err && err.code ? err.code : String(err) }) + "\\n");',
  '  }',
  '  process.exit(0);',
  '}',
  'if (mode === "try") {',
  '  try {',
  '    const lock = DirLock.acquire(dir, ".superfish.lock", baseOptions);',
  '    fs.appendFileSync(out, JSON.stringify({ ok: true, pid: process.pid, token: lock.record.token }) + "\\n");',
  '    lock.release();',
  '  } catch (err) {',
  '    fs.appendFileSync(out, JSON.stringify({ ok: false, pid: process.pid, code: err && err.code ? err.code : String(err) }) + "\\n");',
  '  }',
  '  process.exit(0);',
  '}',
  'if (mode === "hold") {',
  '  const lock = DirLock.acquire(dir, ".superfish.lock", { heartbeatIntervalMs: 40, leaseTtlMs: 800 });',
  '  fs.appendFileSync(out, JSON.stringify({ ok: true, pid: process.pid, token: lock.record.token }) + "\\n");',
  '  setInterval(() => {}, 1000);',
  '}',
].join("\n");

function childEnv(extra) {
  return {
    ...process.env,
    O09_DIRLOCK_URL: pathToFileURL(join(PLUGIN_DIR, "lib", "test-exports.js")).href,
    ...extra,
  };
}

function spawnLockChild(env) {
  return trackChild(spawn(process.execPath, ["--input-type=module", "-e", CHILD_CODE], {
    env,
    stdio: "ignore",
    windowsHide: true,
  }));
}

console.log(`[verify-o09-storage-hardening] node=${process.version} platform=${process.platform}`);

// ── T1 · DirLock identity, PID reuse, heartbeat, release token fence ────────
await test("T1", "DirLock identity: simulated PID reuse, live holder protection, heartbeat refresh, release token fence", async () => {
  const dir = makeTempDir("lock-identity");
  try {
    const lockPath = join(dir, ".superfish.lock");
    const host = hostname();
    const l1 = DirLock.acquire(dir, ".superfish.lock", { heartbeatIntervalMs: 40, leaseTtlMs: 600 });
    let liveRecord;
    try {
      assert.equal(l1.isHeld(), true);
      assert.equal(l1.record.protocol, 2, "new locks must carry protocol 2 identity fields");
      assert.equal(typeof l1.record.processStartTime, "number");
      liveRecord = l1.record;

      assert.throws(
        () => DirLock.acquire(dir),
        (err) => err instanceof DirLockError && err.code === "DATA_DIR_LOCKED",
        "second acquire while live must fail closed",
      );

      const mtime1 = statSync(lockPath).mtimeMs;
      await sleep(180);
      const mtime2 = statSync(lockPath).mtimeMs;
      assert.ok(mtime2 > mtime1, `heartbeat must refresh lock mtime (${mtime1} -> ${mtime2})`);
      assert.equal(l1.isHeld(), true);

      // A live holder with a matching start time is protected even when the heartbeat is stale
      // (e.g. a long synchronous pause): start-time identity outranks the mtime lease.
      const longAgo = new Date(Date.now() - 3_600_000);
      utimesSync(lockPath, longAgo, longAgo);
      assert.throws(
        () => DirLock.acquire(dir, ".superfish.lock", { leaseTtlMs: 100 }),
        (err) => err instanceof DirLockError && err.code === "DATA_DIR_LOCKED",
        "alive holder with matching processStartTime must never be stolen on stale heartbeat",
      );
    } finally {
      l1.release();
    }
    assert.equal(existsSync(lockPath), false, "release removes own lock");
    await sleep(90);
    assert.equal(existsSync(lockPath), false, "heartbeat timer stops after release and never recreates the lock");

    // Simulated Windows PID reuse: PID is alive (= our own live PID) and the heartbeat is fresh,
    // but the recorded process start time belongs to a long-dead process. Old code saw a live PID
    // and deadlocked forever; the start-time mismatch must make the lock reclaimable immediately.
    const reused = {
      pid: process.pid,
      host,
      token: "reused-pid-old-owner",
      acquiredAt: new Date(Date.now() - 3_600_000).toISOString(),
      protocol: 2,
      processStartTime: liveRecord.processStartTime - 3_600_000,
      heartbeatIntervalMs: 5000,
      leaseTtlMs: 60000,
    };
    writeFileSync(lockPath, `${JSON.stringify(reused)}\n`, "utf8");
    const l2 = DirLock.acquire(dir, ".superfish.lock", { leaseTtlMs: 60000 });
    try {
      assert.equal(l2.isHeld(), true);
      assert.notEqual(l2.record.token, reused.token, "reclaimed lock belongs to the new owner");
      const current = JSON.parse(readFileSync(lockPath, "utf8"));
      assert.equal(current.token, l2.record.token);
      assert.equal(current.pid, process.pid);
    } finally {
      l2.release();
    }
    assert.equal(existsSync(lockPath), false);

    // Legacy (4-field) records never trust a bare PID indefinitely either: a live PID with an
    // expired heartbeat lease is a reused-PID candidate and becomes reclaimable.
    const legacyReusedRaw = `${JSON.stringify({
      pid: process.pid,
      host,
      token: "legacy-reused-pid-owner",
      acquiredAt: new Date(Date.now() - 120_000).toISOString(),
    })}\n`;
    writeFileSync(lockPath, legacyReusedRaw, "utf8");
    const oldTwoMin = new Date(Date.now() - 120_000);
    utimesSync(lockPath, oldTwoMin, oldTwoMin);
    const l2b = DirLock.acquire(dir, ".superfish.lock", { leaseTtlMs: 1_000 });
    try {
      assert.equal(l2b.isHeld(), true);
      assert.notEqual(l2b.record.token, "legacy-reused-pid-owner");
    } finally {
      l2b.release();
    }
    assert.equal(existsSync(lockPath), false);
    // Control: the same legacy record with a fresh heartbeat still blocks within the lease.
    writeFileSync(lockPath, legacyReusedRaw, "utf8");
    assert.throws(
      () => DirLock.acquire(dir, ".superfish.lock", { leaseTtlMs: 60_000 }),
      (err) => err instanceof DirLockError && err.code === "DATA_DIR_LOCKED",
      "fresh legacy heartbeat must still protect a live holder",
    );
    unlinkSync(lockPath);

    // release() must never unlink a lock file now owned by a foreign token (ABA after takeover).
    const l3 = DirLock.acquire(dir, ".superfish.lock");
    const foreign = { ...l3.record, token: "foreign-owner-token", acquiredAt: new Date().toISOString() };
    const foreignRaw = `${JSON.stringify(foreign)}\n`;
    writeFileSync(lockPath, foreignRaw, "utf8");
    assert.equal(l3.isHeld(), false, "isHeld must reject a replaced token");
    l3.release();
    assert.equal(existsSync(lockPath), true, "release must not remove a foreign lock");
    assert.equal(readFileSync(lockPath, "utf8"), foreignRaw, "foreign lock bytes untouched");
    unlinkSync(lockPath);
  } finally {
    safeRm(dir);
  }
});

// ── T2 · DirLock heartbeat lease + stale claim cleanup ──────────────────────
await test("T2", "DirLock heartbeat lease: unknown start-time probe falls back to mtime lease; stale ticket cleaned", async () => {
  const dir = makeTempDir("lock-lease");
  const child = trackChild(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true }));
  try {
    const lockPath = join(dir, ".superfish.lock");
    const claimPath = `${lockPath}.reap-claim.lock`;
    const host = hostname();
    const leaseTtlMs = 2_000;
    const base = {
      pid: child.pid,
      host,
      token: "lease-old-owner",
      acquiredAt: new Date(Date.now() - 5000).toISOString(),
      protocol: 2,
      processStartTime: 1,
      heartbeatIntervalMs: 50,
      leaseTtlMs,
    };
    const old = new Date(Date.now() - 10_000);
    // live child PID + unknown start-time probe + expired heartbeat => stale by lease.
    writeFileSync(lockPath, `${JSON.stringify(base)}\n`, "utf8");
    utimesSync(lockPath, old, old);
    const l1 = DirLock.acquire(dir, ".superfish.lock", { leaseTtlMs, getProcessStartTime: () => null });
    try {
      assert.equal(l1.isHeld(), true);
      assert.notEqual(l1.record.token, base.token);
    } finally {
      l1.release();
    }
    assert.equal(existsSync(lockPath), false);

    // same live child PID + unknown start-time probe + fresh heartbeat => alive (blocked).
    writeFileSync(lockPath, `${JSON.stringify({ ...base, token: "lease-fresh-owner" })}\n`, "utf8");
    const now = new Date();
    utimesSync(lockPath, now, now);
    assert.throws(
      () => DirLock.acquire(dir, ".superfish.lock", { leaseTtlMs, getProcessStartTime: () => null }),
      (err) => err instanceof DirLockError && err.code === "DATA_DIR_LOCKED",
      "fresh heartbeat lease must protect a live holder when processStartTime cannot be verified",
    );
    // age the heartbeat past the lease -> reclaim succeeds.
    utimesSync(lockPath, old, old);
    const l2 = DirLock.acquire(dir, ".superfish.lock", { leaseTtlMs, getProcessStartTime: () => null });
    assert.equal(l2.isHeld(), true);
    l2.release();

    // Dead legacy lock + stale `.reap-claim.lock`: reclaim succeeds and removes every ticket artifact.
    writeFileSync(
      lockPath,
      `${JSON.stringify({ pid: 99999998, host, token: "dead-legacy", acquiredAt: new Date().toISOString() })}\n`,
      "utf8",
    );
    writeFileSync(
      claimPath,
      `${JSON.stringify({ pid: 99999997, host, at: new Date().toISOString() })}\n`,
      "utf8",
    );
    const aged = new Date(Date.now() - 60_000);
    utimesSync(lockPath, aged, aged);
    utimesSync(claimPath, aged, aged);
    const l3 = DirLock.acquire(dir, ".superfish.lock", { claimStaleMs: 5_000 });
    assert.equal(l3.isHeld(), true);
    l3.release();
    assert.deepEqual(readdirSync(dir), [], "stale lock, stale ticket and quarantine artifacts are all cleaned up");
  } finally {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
    await waitChildExit(child).catch(() => {});
    safeRm(dir);
  }
});

// ── T3 · DirLock deterministic TOCTOU (claim ticket + lock CAS) ─────────────
await test("T3", "DirLock reclaim TOCTOU: stale-ticket takeover and lock CAS never delete a concurrently written owner", () => {
  const dir = makeTempDir("lock-cas");
  try {
    const lockPath = join(dir, ".superfish.lock");
    const claimPath = `${lockPath}.reap-claim.lock`;
    const host = hostname();
    const staleLockRaw = `${JSON.stringify({ pid: 99999998, host, token: "dead-lock", acquiredAt: new Date(Date.now() - 60_000).toISOString() })}\n`;
    const staleClaimRaw = `${JSON.stringify({ pid: 99999997, host, at: new Date(Date.now() - 60_000).toISOString() })}\n`;
    const old = new Date(Date.now() - 60_000);

    // 3a. A stale ticket is observed; before it is removed another reaper writes a fresh ticket.
    //     The reaper must restore the fresh ticket byte-identically and fail closed.
    writeFileSync(lockPath, staleLockRaw, "utf8");
    writeFileSync(claimPath, staleClaimRaw, "utf8");
    utimesSync(lockPath, old, old);
    utimesSync(claimPath, old, old);
    const freshClaimRaw = `${JSON.stringify({ pid: process.pid, host, token: "fresh-claim-token", at: new Date().toISOString() })}\n`;
    let claimHookCalls = 0;
    let claimThrown = null;
    try {
      DirLock.acquire(dir, ".superfish.lock", {
        claimStaleMs: 5_000,
        onReclaimPhase: (phase) => {
          if (phase === "claim-stale-observed") {
            claimHookCalls += 1;
            writeFileSync(claimPath, freshClaimRaw, "utf8");
            const now = new Date();
            utimesSync(claimPath, now, now);
          }
        },
      });
    } catch (err) {
      claimThrown = err;
    }
    assert.equal(claimHookCalls, 1, "claim-stale-observed hook must run once");
    assert.ok(
      claimThrown instanceof DirLockError && claimThrown.code === "DATA_DIR_LOCKED",
      `stale-ticket racer must fail closed, got ${claimThrown ? String(claimThrown) : "success"}`,
    );
    assert.equal(readFileSync(lockPath, "utf8"), staleLockRaw, "stale lock must not be stolen while fresh ticket exists");
    assert.equal(existsSync(claimPath), true, "fresh reap ticket must survive");
    assert.equal(readFileSync(claimPath, "utf8"), freshClaimRaw, "fresh reap ticket must be restored byte-identically");
    assert.deepEqual(
      readdirSync(dir).sort(),
      [".superfish.lock", ".superfish.lock.reap-claim.lock"],
      "no quarantine leftovers after claim restore",
    );

    // 3b. Lock CAS: after the reaper observed a stale lock and acquired the ticket, another
    //     process replaces the lock file with a fresh live record. Reclaim must abort and leave
    //     the fresh lock byte-identical.
    unlinkSync(claimPath);
    utimesSync(lockPath, old, old);
    const freshLockRecord = {
      pid: process.pid,
      host,
      token: "fresh-live-lock",
      acquiredAt: new Date().toISOString(),
      protocol: 2,
      processStartTime: Date.now() - Math.round(process.uptime() * 1000),
      heartbeatIntervalMs: 5000,
      leaseTtlMs: 60000,
    };
    const freshLockRaw = `${JSON.stringify(freshLockRecord)}\n`;
    let lockHookCalls = 0;
    let lockThrown = null;
    try {
      DirLock.acquire(dir, ".superfish.lock", {
        onReclaimPhase: (phase) => {
          if (phase === "claim-acquired") {
            lockHookCalls += 1;
            writeFileSync(lockPath, freshLockRaw, "utf8");
            const now = new Date();
            utimesSync(lockPath, now, now);
          }
        },
      });
    } catch (err) {
      lockThrown = err;
    }
    assert.equal(lockHookCalls, 1, "claim-acquired hook must run once");
    assert.ok(
      lockThrown instanceof DirLockError && lockThrown.code === "DATA_DIR_LOCKED",
      `lock CAS racer must fail closed, got ${lockThrown ? String(lockThrown) : "success"}`,
    );
    assert.equal(readFileSync(lockPath, "utf8"), freshLockRaw, "fresh lock written after observation must stay byte-identical");
    assert.equal(existsSync(claimPath), false, "reaper releases its own ticket on abort");
    assert.deepEqual(readdirSync(dir).sort(), [".superfish.lock"], "no quarantine leftovers after lock CAS abort");
  } finally {
    safeRm(dir);
  }
});

// ── T4 · DirLock crash recovery + cross-process live-holder contention ─────
await test("T4", "DirLock crash recovery (killed holder) and live cross-process holder protection", async () => {
  const dir = makeTempDir("lock-crash");
  const outFile = join(dir, ".out");
  const env = childEnv({
    O09_LOCK_DIR: dir,
    O09_MODE: "hold",
    O09_OUT_FILE: outFile,
  });
  const holder = spawnLockChild(env);
  try {
    const ready = await waitUntil(() => existsSync(outFile) && readFileSync(outFile, "utf8").includes('"ok":true'), 20_000);
    assert.ok(ready, "holder child must acquire the lock");
    const info = JSON.parse(readFileSync(outFile, "utf8").trim().split("\n")[0]);
    assert.equal(info.ok, true);
    assert.ok(existsSync(join(dir, ".superfish.lock")), "child holder leaves a lock file");
    const rec = JSON.parse(readFileSync(join(dir, ".superfish.lock"), "utf8"));
    assert.equal(rec.pid, holder.pid);
    assert.equal(rec.protocol, 2);
    assert.equal(rec.token, info.token);

    // Simulate an abrupt crash: SIGKILL leaves no cleanup chance (no release, no claim written).
    holder.kill("SIGKILL");
    const exit = await waitChildExit(holder);
    assert.ok(exit.code !== 0 || exit.signal, "holder must die without graceful release");

    let recovered = null;
    let lastErr = null;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      try {
        recovered = DirLock.acquire(dir, ".superfish.lock", { leaseTtlMs: 400 });
        break;
      } catch (err) {
        lastErr = err;
        await sleep(60);
      }
    }
    assert.ok(recovered && recovered.isHeld(), `must reclaim crashed holder's lock: ${lastErr ? String(lastErr) : "no lock"}`);
    assert.notEqual(recovered.record.token, info.token);
    recovered.release();
    assert.equal(existsSync(join(dir, ".superfish.lock")), false);
  } finally {
    try {
      holder.kill("SIGKILL");
    } catch {
      // ignore
    }
    safeRm(dir);
  }

  // Cross-process: a live parent holder with fresh heartbeat must block child acquirers.
  const dir2 = makeTempDir("lock-cross-live");
  const held = DirLock.acquire(dir2, ".superfish.lock");
  try {
    const out2 = join(dir2, ".try-out");
    const env2 = childEnv({ O09_LOCK_DIR: dir2, O09_MODE: "try", O09_OUT_FILE: out2 });
    const kids = [0, 1, 2].map(() => spawnLockChild(env2));
    const exits = await Promise.all(kids.map((kid) => waitChildExit(kid)));
    for (const ex of exits) assert.equal(ex.code, 0, `try child exit ${JSON.stringify(ex)}`);
    const lines = readFileSync(out2, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lines.length, 3);
    assert.ok(
      lines.every((l) => l.ok === false && l.code === "DATA_DIR_LOCKED"),
      `all three contenders must fail closed: ${JSON.stringify(lines)}`,
    );
    assert.equal(held.isHeld(), true);
    assert.equal(JSON.parse(readFileSync(held.lockPath, "utf8")).token, held.record.token);
  } finally {
    held.release();
    safeRm(dir2);
  }
});

// ── T5 · DirLock multi-process stale-claim race ────────────────────────────
await test("T5", "DirLock multi-process stale-claim race: exactly one winner per round, no double reclaim or leftovers", async () => {
  const ROUNDS = 2;
  const N = 4;
  for (let round = 0; round < ROUNDS; round += 1) {
    const dir = makeTempDir(`lock-race-${round}`);
    try {
      const lockPath = join(dir, ".superfish.lock");
      const claimPath = `${lockPath}.reap-claim.lock`;
      const host = hostname();
      const staleAt = new Date(Date.now() - 60_000).toISOString();
      writeFileSync(lockPath, `${JSON.stringify({ pid: 99999998, host, token: `dead-race-${round}`, acquiredAt: staleAt })}\n`, "utf8");
      writeFileSync(claimPath, `${JSON.stringify({ pid: 99999997, host, at: staleAt })}\n`, "utf8");
      const old = new Date(Date.now() - 60_000);
      utimesSync(lockPath, old, old);
      utimesSync(claimPath, old, old);
      const readyFile = join(dir, ".ready");
      const startFile = join(dir, ".start");
      const releaseFile = join(dir, ".release");
      const outFile = join(dir, ".out");
      const env = childEnv({
        O09_LOCK_DIR: dir,
        O09_MODE: "race",
        O09_OUT_FILE: outFile,
        O09_READY_FILE: readyFile,
        O09_START_FILE: startFile,
        O09_RELEASE_FILE: releaseFile,
      });
      const kids = Array.from({ length: N }, () => spawnLockChild(env));
      const ready = await waitUntil(() => {
        if (!existsSync(readyFile)) return false;
        return readFileSync(readyFile, "utf8").split("\n").filter(Boolean).length >= N;
      }, 25_000);
      assert.ok(ready, `round ${round}: all ${N} contenders must signal ready`);
      writeFileSync(startFile, "go", "utf8");
      // The winner holds the live lock until every contender has recorded its attempt; a late
      // process cannot "win" merely because the winner already released.
      const reported = await waitUntil(() => {
        if (!existsSync(outFile)) return false;
        return readFileSync(outFile, "utf8").split("\n").filter(Boolean).length >= N;
      }, 25_000);
      writeFileSync(releaseFile, "release", "utf8");
      const exits = await Promise.all(kids.map((kid) => waitChildExit(kid)));
      for (const ex of exits) assert.equal(ex.code, 0, `round ${round}: child exit ${JSON.stringify(ex)}`);
      assert.ok(reported, `round ${round}: all ${N} contenders must record an attempt while the winner holds`);
      const lines = readFileSync(outFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
      const wins = lines.filter((l) => l.ok === true);
      const losses = lines.filter((l) => l.ok === false);
      assert.equal(wins.length, 1, `round ${round}: exactly one winner, got ${JSON.stringify(lines)}`);
      assert.equal(losses.length, N - 1, `round ${round}: all other contenders report a loss`);
      assert.ok(
        losses.every((l) => l.code === "DATA_DIR_LOCKED"),
        `round ${round}: losers must fail closed DATA_DIR_LOCKED: ${JSON.stringify(losses)}`,
      );
      assert.equal(existsSync(lockPath), false, `round ${round}: winner releases the lock`);
      const leftovers = readdirSync(dir).filter((name) => name.startsWith(".superfish.lock") || /\.(reap|del|stale)-/.test(name));
      assert.deepEqual(leftovers, [], `round ${round}: no lock/quarantine leftovers (${JSON.stringify(leftovers)})`);
    } finally {
      safeRm(dir);
    }
  }
});

// ── T6 · VersionedFileStore path policy ─────────────────────────────────────
await test("T6", "VersionedFileStore path policy: NTFS ADS rejected, ..notes.md allowed, sibling-prefix junction & case boundaries", () => {
  const root = makeTempDir("vfs-policy");
  const sibling = `${root}-evil`;
  mkdirSync(sibling, { recursive: true });
  try {
    const vfs = new VersionedFileStore(root);
    // Previously rejected by the sloppy `rel.startsWith("..")` containment check.
    const w = vfs.write("..notes.md", "dotfile-ok");
    assert.equal(w.sizeBytes, Buffer.byteLength("dotfile-ok"));
    assert.equal(vfs.readText("..notes.md"), "dotfile-ok");
    assert.equal(vfs.exists("..notes.md"), true);
    assert.ok(w.absPath.toLowerCase().startsWith(`${root.toLowerCase()}`));
    assert.equal(vfs.write("..notes.md.bak", "backup-ok").sizeBytes, Buffer.byteLength("backup-ok"));
    assert.equal(vfs.readText("..notes.md.bak"), "backup-ok");

    for (const bad of [
      "../escape.md",
      "a/../../b.md",
      "C:\\Windows\\win.ini",
      "\\\\host\\share\\a",
      "//host/share/b",
      "a\0b.md",
      "a:b",
      "",
    ]) {
      assert.throws(() => vfs.resolvePath(bad), PathSecurityError, `must reject ${JSON.stringify(bad)}`);
    }

    // NTFS alternate data streams: every colon in a relative path is rejected on all platforms.
    for (const bad of ["docs/a.md:secret", "docs/a.md::$DATA", "docs/x:y/z.md", "stream:name/nested.md"]) {
      assert.throws(
        () => vfs.resolvePath(bad),
        (err) => err instanceof PathSecurityError && err.code === "ADS_PATH_REJECTED",
        `ADS path must be rejected: ${JSON.stringify(bad)}`,
      );
      assert.throws(() => vfs.write(bad, "must-never-be-written"), PathSecurityError);
    }
    assert.equal(existsSync(join(root, "docs")), false, "rejected ADS writes must not materialize directories");

    // A sibling directory whose name starts with the root string must not count as inside.
    symlinkSync(sibling, join(root, "evil-link"), process.platform === "win32" ? "junction" : "dir");
    assert.throws(
      () => vfs.resolvePath("evil-link/pwn.md"),
      (err) => err instanceof PathSecurityError && err.code === "SYMLINK_ESCAPE",
      "sibling-prefix target must be rejected as outside root",
    );
    assert.equal(existsSync(join(sibling, "pwn.md")), false);

    if (process.platform === "win32") {
      const upperRoot = root.toUpperCase();
      const vfsCase = new VersionedFileStore(upperRoot);
      vfsCase.write("sub/Case.TXT", "case-ok");
      assert.equal(vfsCase.readText("SUB/case.txt"), "case-ok", "Windows containment must be case-insensitive");
      assert.ok(vfsCase.resolvePath("sub/case.txt").toLowerCase().startsWith(root.toLowerCase()));
      assert.throws(() => vfsCase.resolvePath("..\\outside.txt"), PathSecurityError);
      assert.equal(existsSync(join(root, "sub", "Case.TXT")), true);
    } else {
      vfs.write("sub/Case.TXT", "upper");
      vfs.write("sub/case.txt", "lower");
      assert.equal(vfs.readText("sub/Case.TXT"), "upper", "POSIX keeps case-sensitive distinct files");
      assert.equal(vfs.readText("sub/case.txt"), "lower");
    }
  } finally {
    removeLinkIfExists(join(root, "evil-link"));
    safeRm(root);
    safeRm(sibling);
  }
});

// ── T7 · RealpathCache invalidation, junction swaps, recovery, root junction ─
await test("T7", "RealpathCache invalidation: junction swap after warm cache is detected and evicted; recovery & root-junction work", () => {
  const root = makeTempDir("vfs-cache-root");
  const outside = makeTempDir("vfs-cache-outside");
  const rootTarget = makeTempDir("vfs-root-target");
  const rootLinkParent = makeTempDir("vfs-root-link");
  try {
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "sub", "file.md"), "inside", "utf8");
    writeFileSync(join(outside, "file.md"), "OUTSIDE-SECRET", "utf8");
    const vfs = new VersionedFileStore(root);
    assert.equal(vfs.readText("sub/file.md"), "inside");
    assert.equal(vfs.readText("sub/file.md"), "inside", "second read warms the RealpathCache");
    assert.equal(vfs.exists("sub/file.md"), true);

    // Swap the real directory for a junction pointing outside AFTER the cache is warm.
    renameSync(join(root, "sub"), join(root, "sub-moved"));
    symlinkSync(outside, join(root, "sub"), process.platform === "win32" ? "junction" : "dir");

    assert.throws(
      () => vfs.resolvePath("sub/file.md"),
      (err) => err instanceof PathSecurityError && err.code === "SYMLINK_ESCAPE",
      "warm cache must not hide a junction swap",
    );
    assert.throws(
      () => vfs.readText("sub/file.md"),
      (err) => err instanceof PathSecurityError && err.code === "SYMLINK_ESCAPE",
      "read must throw instead of returning outside content",
    );
    assert.throws(
      () => vfs.write("sub/pwned.md", "pwn"),
      (err) => err instanceof PathSecurityError && err.code === "SYMLINK_ESCAPE",
      "write must throw instead of creating an outside file",
    );
    assert.equal(readFileSync(join(outside, "file.md"), "utf8"), "OUTSIDE-SECRET", "outside file untouched");
    assert.equal(existsSync(join(outside, "pwned.md")), false, "no outside file created");

    // Removing the junction and restoring the real directory recovers cleanly (no poisoned cache).
    unlinkSync(join(root, "sub"));
    renameSync(join(root, "sub-moved"), join(root, "sub"));
    assert.equal(vfs.readText("sub/file.md"), "inside");
    assert.equal(vfs.exists("sub/file.md"), true);
    assert.equal(existsSync(join(outside, "file.md")), true);

    // Direct cache check: after a swap the cached in-root realpath must not be reused.
    const directCache = new RealpathCache(8, { ttlMs: 60_000 });
    const insideReal = directCache.resolve(join(root, "sub", "file.md"));
    assert.equal(insideReal.toLowerCase().startsWith(root.toLowerCase()), true);
    renameSync(join(root, "sub"), join(root, "sub-moved2"));
    symlinkSync(outside, join(root, "sub"), process.platform === "win32" ? "junction" : "dir");
    const outsideReal = directCache.resolve(join(root, "sub", "file.md"));
    assert.notEqual(outsideReal, insideReal, "cache hit after junction swap must be invalidated");
    assert.equal(outsideReal.toLowerCase().startsWith(outside.toLowerCase()), true);
    assert.throws(
      () => resolveSafeSubpath(root, "sub/file.md", directCache),
      (err) => err instanceof PathSecurityError && err.code === "SYMLINK_ESCAPE",
    );
    unlinkSync(join(root, "sub"));
    renameSync(join(root, "sub-moved2"), join(root, "sub"));
    assert.equal(directCache.resolve(join(root, "sub", "file.md")), insideReal, "recovered path resolves inside again");

    // Bounded capacity + no negative caching + ttl=0 disables memoization.
    for (let i = 0; i < 20; i += 1) directCache.resolve(root);
    assert.ok(directCache.size <= 8, `cache size must stay within capacity, got ${directCache.size}`);
    directCache.clear();
    assert.equal(directCache.size, 0);
    const disabledCache = new RealpathCache(8, { ttlMs: 0 });
    disabledCache.resolve(root);
    assert.equal(disabledCache.size, 0, "ttlMs=0 must not memoize");
    const negativeCache = new RealpathCache();
    assert.throws(() => negativeCache.resolve(join(root, "does-not-exist")));
    assert.equal(negativeCache.size, 0, "failed realpath lookups are never memoized");

    // Root itself being a Windows junction is legitimate: root realpath anchors containment.
    writeFileSync(join(rootTarget, "a.txt"), "root-junction-ok", "utf8");
    const rootLink = join(rootLinkParent, "root-link");
    symlinkSync(rootTarget, rootLink, process.platform === "win32" ? "junction" : "dir");
    const vfsLink = new VersionedFileStore(rootLink);
    assert.equal(vfsLink.readText("a.txt"), "root-junction-ok");
    vfsLink.write("b.txt", "written-through-root");
    assert.equal(readFileSync(join(rootTarget, "b.txt"), "utf8"), "written-through-root");
    assert.equal(vfsLink.exists("b.txt"), true);
  } finally {
    removeLinkIfExists(join(root, "sub"));
    removeLinkIfExists(join(rootLinkParent, "root-link"));
    safeRm(root);
    safeRm(outside);
    safeRm(rootTarget);
    safeRm(rootLinkParent);
  }
});

// ── T8 · atomicWriteFile guard + rename retry + performance sanity ──────────
await test("T8", "atomicWriteFile: pre-commit guard cleanup, Windows rename retry on transient errors, cached resolve sanity", () => {
  const dir = makeTempDir("vfs-atomic");
  try {
    // Retry helper: EPERM / EBUSY / EACCES are transient; retry with linear backoff then succeed.
    const calls = [];
    const sleeps = [];
    let attempts = 0;
    renameSyncWithRetry("a", "b", {
      attempts: 6,
      delayMs: 10,
      sleep: (ms) => sleeps.push(ms),
      rename: (from, to) => {
        calls.push([from, to]);
        attempts += 1;
        if (attempts <= 3) {
          const err = new Error(`transient-${attempts}`);
          err.code = attempts === 1 ? "EPERM" : attempts === 2 ? "EBUSY" : "EACCES";
          throw err;
        }
      },
    });
    assert.equal(attempts, 4, "must succeed on the 4th attempt after 3 transient failures");
    assert.deepEqual(calls, [["a", "b"], ["a", "b"], ["a", "b"], ["a", "b"]]);
    assert.deepEqual(sleeps, [10, 20, 30], "linear backoff between retries");

    let nonTransientCalls = 0;
    assert.throws(
      () => renameSyncWithRetry("a", "b", {
        sleep: () => {},
        rename: () => {
          nonTransientCalls += 1;
          const err = new Error("missing-src");
          err.code = "ENOENT";
          throw err;
        },
      }),
      /missing-src/,
    );
    assert.equal(nonTransientCalls, 1, "ENOENT must never be retried");

    let exhausted = 0;
    assert.throws(
      () => renameSyncWithRetry("a", "b", {
        attempts: 3,
        delayMs: 0,
        sleep: () => {},
        rename: () => {
          exhausted += 1;
          const err = new Error("still-busy");
          err.code = "EBUSY";
          throw err;
        },
      }),
      /still-busy/,
    );
    assert.equal(exhausted, 3, "retry is bounded");

    // Pre-commit guard failure: temp is cleaned, target remains untouched, guard sees complete temp.
    const target = join(dir, "guarded.txt");
    writeFileSync(target, "old", "utf8");
    let seenTmp = null;
    let guardRan = false;
    assert.throws(
      () => atomicWriteFile(target, "new-content", {
        verifyBeforeCommit: ({ tmpPath }) => {
          guardRan = true;
          seenTmp = tmpPath;
          assert.equal(existsSync(tmpPath), true, "temp file exists at the commit guard");
          assert.equal(readFileSync(tmpPath, "utf8"), "new-content", "temp is fully written before the guard");
          throw new PathSecurityError("SYMLINK_ESCAPE", "simulated swap before commit");
        },
      }),
      (err) => err instanceof PathSecurityError && err.code === "SYMLINK_ESCAPE",
    );
    assert.equal(guardRan, true);
    assert.equal(existsSync(seenTmp), false, "temp file cleaned after guard failure");
    assert.equal(readFileSync(target, "utf8"), "old", "target untouched after guard failure");
    const leftovers = readdirSync(dir).filter((n) => n.startsWith(".tmp."));
    assert.deepEqual(leftovers, [], "no temp leftovers in directory");

    // Normal write still commits atomically and reports hashes.
    const ok = atomicWriteFile(target, "newer");
    assert.equal(readFileSync(target, "utf8"), "newer");
    assert.equal(ok.rawSha256.length, 64);
    assert.equal(ok.lfSha256.length, 64);

    // Performance sanity: 200 cached resolves stay comfortably interactive (lstat checkpoints only,
    // no repeated realpath). Generous absolute bound to stay robust on slow CI.
    mkdirSync(join(dir, "perf", "sub"), { recursive: true });
    writeFileSync(join(dir, "perf", "sub", "f.txt"), "x", "utf8");
    const cache = new RealpathCache();
    const probe = join(dir, "perf", "sub", "f.txt");
    cache.resolve(probe);
    const t0 = performance.now();
    for (let i = 0; i < 200; i += 1) cache.resolve(probe);
    const cachedMs = performance.now() - t0;
    console.log(`  ↳ RealpathCache 200 validated hits: ${cachedMs.toFixed(1)}ms (avg ${(cachedMs / 200).toFixed(3)}ms)`);
    assert.ok(cachedMs < 3000, `cached resolves must stay fast, took ${cachedMs.toFixed(1)}ms`);
  } finally {
    safeRm(dir);
  }
});

// ── T9 · sqlite-engine mutation proxy (RETURNING + exec comment/literal split) ─
await test("T9", "Mutation proxy: RETURNING via get/all/iterate and comment/literal-semicolon exec() notify; read-only SQL never does", () => {
  const raw = openSqlite(":memory:", { profile: "ephemeral" });
  let gen = 0;
  const db = wrapMutationTrackingDatabase(raw, () => {
    gen += 1;
  });
  try {
    db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
    assert.equal(gen, 1, "DDL via exec notifies");

    gen = 0;
    db.prepare("INSERT INTO t (v) VALUES (?)").run("a");
    assert.equal(gen, 1, "run() notifies");

    gen = 0;
    const got = db.prepare("INSERT INTO t (v) VALUES (?) RETURNING id, v").get("b");
    assert.equal(got?.v, "b");
    assert.equal(gen, 1, "RETURNING via get() must notify (RETURNING is a write)");

    gen = 0;
    const allRows = db.prepare("UPDATE t SET v = ? WHERE id = ? RETURNING id").all("b2", got.id);
    assert.equal(allRows.length, 1);
    assert.equal(gen, 1, "RETURNING via all() must notify");

    gen = 0;
    const iter = db.prepare("DELETE FROM t WHERE id = ? RETURNING id").iterate(got.id);
    const iterRows = [...iter];
    assert.equal(iterRows.length, 1);
    assert.equal(gen, 1, "RETURNING via iterate() must notify");
    const remaining = Number(db.prepare("SELECT count(*) AS n FROM t").get().n);
    assert.equal(remaining, 1, "the DELETE ... RETURNING really happened");

    // Semicolons inside comments / string literals must not truncate statement classification.
    gen = 0;
    db.exec("/* a;b */ INSERT INTO t (v) VALUES ('x;y');");
    assert.equal(gen, 1, "block-comment semicolon must not hide INSERT");
    gen = 0;
    db.exec("-- comment ; with ; semicolons\nINSERT INTO t (v) VALUES ('z')");
    assert.equal(gen, 1, "line-comment semicolon must not hide INSERT");
    gen = 0;
    db.exec("SELECT 'not;a;statement'; /* ; */ INSERT INTO t (v) VALUES ('w')");
    assert.equal(gen, 1, "literal semicolons before a real write must not hide it");
    gen = 0;
    const cteWrite = db.prepare("WITH src(x) AS (SELECT ?) INSERT INTO t (v) SELECT x FROM src RETURNING id").get("cte");
    assert.ok(cteWrite && cteWrite.id !== undefined);
    assert.equal(gen, 1, "WITH ... INSERT ... RETURNING via get() notifies");

    // Read-only controls: no phantom invalidations for SELECT / WITH SELECT / strings / comments.
    gen = 0;
    db.prepare("SELECT * FROM t").all();
    db.prepare("SELECT 'insert; update; delete' AS s").get();
    db.prepare("WITH x AS (SELECT 1) SELECT * FROM x").all();
    db.exec("/* insert; delete */ SELECT 1; -- update; drop\nSELECT 2;");
    db.exec("PRAGMA cache_size = -1000;");
    assert.equal(gen, 0, `read-only SQL must not notify, gen=${gen}`);

    // A real comment-containing write through exec() still notifies exactly once per exec call.
    gen = 0;
    db.exec("CREATE TABLE t2 (x TEXT); /* ; */ INSERT INTO t2 (x) VALUES ('q;r'); SELECT 1;");
    assert.equal(gen, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM t2").get().n, 1);
  } finally {
    db.close();
  }
});

// ── T10 · tx depth raw key + dynamic alias unwrap + degraded hot backup ────
await test("T10", "inImmediateTx raw-handle savepoints, dynamic DB alias unwrap, degraded hot backup without TypeError", async () => {
  // 10a. Nested transactions across wrapper and raw handle share depth (raw-keyed txDepthMap).
  const raw = openSqlite(":memory:", { profile: "ephemeral" });
  const wrapped = wrapMutationTrackingDatabase(raw, () => {});
  try {
    wrapped.exec("CREATE TABLE tx (v TEXT)");
    inImmediateTx(wrapped, () => {
      wrapped.prepare("INSERT INTO tx(v) VALUES ('outer-1')").run();
      inImmediateTx(raw, () => {
        raw.prepare("INSERT INTO tx(v) VALUES ('inner')").run();
      });
      wrapped.prepare("INSERT INTO tx(v) VALUES ('outer-2')").run();
    });
    assert.deepEqual(
      wrapped.prepare("SELECT v FROM tx ORDER BY rowid").all().map((r) => r.v),
      ["outer-1", "inner", "outer-2"],
      "nested wrapper->raw inImmediateTx must use a savepoint, not a second BEGIN",
    );

    inImmediateTx(wrapped, () => {
      wrapped.prepare("INSERT INTO tx(v) VALUES ('keep')").run();
      try {
        inImmediateTx(raw, () => {
          raw.prepare("INSERT INTO tx(v) VALUES ('drop')").run();
          throw new Error("inner boom");
        });
      } catch (err) {
        assert.match(String(err && err.message), /inner boom/);
      }
    });
    const afterRollback = wrapped.prepare("SELECT v FROM tx ORDER BY rowid").all().map((r) => r.v);
    assert.ok(afterRollback.includes("keep"), "outer transaction commits after inner savepoint rollback");
    assert.ok(!afterRollback.includes("drop"), "inner savepoint rollback removes only inner rows");

    // Two different wrappers around the same raw handle share depth too.
    const wrapped2 = wrapMutationTrackingDatabase(raw, () => {});
    inImmediateTx(wrapped, () => {
      inImmediateTx(wrapped2, () => {
        wrapped2.prepare("INSERT INTO tx(v) VALUES ('wrapped-2')").run();
      });
    });
    assert.ok(wrapped.prepare("SELECT v FROM tx").all().some((r) => r.v === "wrapped-2"));

    // Depth is reset after errors: a fresh top-level transaction still works.
    inImmediateTx(raw, () => {
      raw.prepare("INSERT INTO tx(v) VALUES ('after-errors')").run();
    });
    assert.ok(wrapped.prepare("SELECT v FROM tx").all().some((r) => r.v === "after-errors"));
  } finally {
    wrapped.close();
  }

  // 10b. Dynamic alias resolver: unwrap follows the current handle across a simulated hot-swap.
  const dir = makeTempDir("backup-alias");
  const dbA = openSqlite(join(dir, "a.sqlite"), { profile: "ephemeral" });
  const dbB = openSqlite(join(dir, "b.sqlite"), { profile: "ephemeral" });
  try {
    dbA.exec("CREATE TABLE x (v TEXT); INSERT INTO x(v) VALUES ('A')");
    dbB.exec("CREATE TABLE x (v TEXT); INSERT INTO x(v) VALUES ('B')");
    let current = dbA;
    const facade = {
      exec: (sql) => current.exec(sql),
      prepare: (sql) => current.prepare(sql),
      close: () => current.close(),
    };
    assert.equal(unwrapRawSqliteDb(facade), facade, "unregistered facade is returned unchanged");
    registerSqliteDbAlias(facade, () => current);
    assert.equal(unwrapRawSqliteDb(facade), dbA, "alias resolves to current native handle A");

    const destA = join(dir, "backup-a.sqlite");
    await backupSqlite(facade, destA);
    const copyA = openSqlite(destA, { readOnly: true });
    try {
      assert.equal(copyA.prepare("SELECT v FROM x").get()?.v, "A");
    } finally {
      copyA.close();
    }
    current = dbB;
    assert.equal(unwrapRawSqliteDb(facade), dbB, "alias resolver follows hot-swap to handle B");
    const destB = join(dir, "backup-b.sqlite");
    await backupSqlite(facade, destB);
    const copyB = openSqlite(destB, { readOnly: true });
    try {
      assert.equal(copyB.prepare("SELECT v FROM x").get()?.v, "B");
    } finally {
      copyB.close();
    }
    // A mutation-tracking wrapper around the facade still unwraps through the alias chain.
    const wrappedFacade = wrapMutationTrackingDatabase(facade, () => {});
    const destWrapped = join(dir, "backup-wrapped.sqlite");
    await backupSqlite(wrappedFacade, destWrapped);
    const copyW = openSqlite(destWrapped, { readOnly: true });
    try {
      assert.equal(copyW.prepare("SELECT v FROM x").get()?.v, "B");
    } finally {
      copyW.close();
    }
    wrappedFacade.close(); // closes current (dbB) through the facade
  } finally {
    try {
      dbA.close();
    } catch {
      // already closed
    }
    try {
      dbB.close();
    } catch {
      // already closed
    }
  }

  // 10c. Degraded online hot backup: caller passes a non-existent corpus path so m5 falls back
  //      to SqliteStorage's dynamic read-only facade (not a native DatabaseSync). The alias must
  //      unwrap it to the live corpus handle; the backup must contain all three databases.
  const dataDir = makeTempDir("degraded-backup");
  const st = SqliteStorage.open({ dataDir });
  try {
    const manifest = await st.runOnlineBackup({
      includeCorpus: true,
      corpusDbPath: join(dataDir, "missing-corpus.sqlite"),
    });
    assert.equal(manifest.includeCorpus, true);
    assert.equal(manifest.files.length, 3, `expected control+memory+corpus, got ${JSON.stringify(manifest.files.map((f) => f.name))}`);
    assert.deepEqual(
      manifest.files.map((f) => f.name).sort(),
      ["control.sqlite", "corpus.sqlite", "memory.sqlite"],
    );
    for (const f of manifest.files) {
      assert.ok(f.sizeBytes > 0, `${f.name} backup must be non-empty`);
      assert.equal(f.sha256.length, 64);
      assert.equal(existsSync(join(manifest.backupDir, f.name)), true);
    }
    assert.equal(existsSync(join(manifest.backupDir, "backup-manifest.json")), true);
    const corpusCopy = openSqlite(join(manifest.backupDir, "corpus.sqlite"), { readOnly: true });
    try {
      const integrity = corpusCopy.prepare("PRAGMA integrity_check").get();
      assert.equal(String(Object.values(integrity ?? {})[0]), "ok", "backed-up corpus.sqlite must be intact");
    } finally {
      corpusCopy.close();
    }
  } finally {
    st.close();
  }
});

// ── Mutation self-proof (isolated source copies; control green, each mutant red) ──
if (process.env.O09_SELF_TEST === "1" && ONLY.length === 0) {
  await test("MUT", "Mutation self-proof: each single-point regression turns its targeted O-09 group red (control stays green)", () => {
    const mutRoot = makeTempDir("mutation");
    const scriptName = "verify-o09-storage-hardening.mjs";
    try {
      const runCopy = (label, mutation, only) => {
        const dir = join(mutRoot, label);
        cpSync(join(PLUGIN_DIR, "src"), join(dir, "src"), { recursive: true });
        mkdirSync(join(dir, "scripts"), { recursive: true });
        copyFileSync(join(PLUGIN_DIR, "scripts", "toolchain.mjs"), join(dir, "scripts", "toolchain.mjs"));
        copyFileSync(join(PLUGIN_DIR, "scripts", scriptName), join(dir, "scripts", scriptName));
        copyFileSync(join(PLUGIN_DIR, "package.json"), join(dir, "package.json"));
        // Artifact Truth: the suite under test imports lib/index.js, so every source mutation must
        // be compiled into that copy's own artifact before it can judge anything.
        // Keep the full static/dynamic relative-import closure of build.mjs:
        // build.mjs imports build-info.mjs (and build-artifact-check.mjs imports it too).
        for (const helper of ["build.mjs", "build-artifact-check.mjs", "fingerprint.mjs", "build-info.mjs"]) {
          copyFileSync(join(PLUGIN_DIR, "scripts", helper), join(dir, "scripts", helper));
        }
        copyFileSync(join(PLUGIN_DIR, "tsdown.config.ts"), join(dir, "tsdown.config.ts"));
        copyFileSync(join(PLUGIN_DIR, "tsconfig.json"), join(dir, "tsconfig.json"));
        if (mutation) {
          const fp = join(dir, mutation.file);
          let text = readFileSync(fp, "utf8").replace(/\r\n/g, "\n");
          if (typeof mutation.from === "string") {
            assert.ok(
              text.includes(mutation.from),
              `${label}: mutation anchor missing in ${mutation.file}: ${mutation.from.slice(0, 100)}`,
            );
            text = text.replace(mutation.from, mutation.to);
          } else {
            const next = mutation.transform(text);
            assert.notEqual(next, text, `${label}: transform must change ${mutation.file}`);
            text = next;
          }
          writeFileSync(fp, text, "utf8");
        }
        const dshRoot = resolveDshSourceRoot();
        const build = spawnSync(process.execPath, [join(dir, "scripts", "build.mjs")], {
          cwd: dir,
          env: { ...process.env, ...(dshRoot ? { DSH_SOURCE: dshRoot.root } : {}) },
          encoding: "utf8",
          timeout: 180_000,
        });
        if (build.status !== 0) {
          throw new Error(
            `${label}: temp-copy build failed: ${String(build.stderr ?? "").slice(-1200)}${String(build.stdout ?? "").slice(-800)}`,
          );
        }
        return spawnSync(process.execPath, [join(dir, "scripts", scriptName)], {
          cwd: dir,
          env: { ...process.env, O09_ONLY: only, O09_SELF_TEST: "" },
          encoding: "utf8",
          timeout: 180_000,
        });
      };

      // Unmutated control copy must stay green (prevents a no-op judge).
      const controlOnly = "T1,T3,T6,T7,T8,T9,T10";
      const control = runCopy("control", null, controlOnly);
      assert.equal(
        control.status,
        0,
        `control copy must pass ${controlOnly}: ${String(control.stderr ?? "").slice(-1200)}${String(control.stdout ?? "").slice(-600)}`,
      );

      const mutations = [
        {
          label: "m01-dirlock-ignore-start-time-mismatch",
          only: "T1",
          file: "src/storage/dir-lock.ts",
          from: "        return Math.abs(actualStart - recordedStart) > PROCESS_START_TOLERANCE_MS;",
          to: "        return false;",
        },
        {
          label: "m02-dirlock-no-heartbeat-touch",
          only: "T1",
          file: "src/storage/dir-lock.ts",
          from: "      utimesSync(this.lockPath, now, now);",
          to: "      void now;",
        },
        {
          label: "m03-dirlock-claim-takeover-no-cas",
          only: "T3",
          file: "src/storage/dir-lock.ts",
          from: [
            "    if (readRawText(quarantinePath) !== raw) {",
            "      // Captured a ticket written by a concurrent reaper after we observed the stale one:",
            "      // put the fresh ticket back untouched and back off (never unlink it by path).",
            "      restoreQuarantinedFile(quarantinePath, claimPath);",
            "      return false;",
            "    }",
          ].join("\n"),
          to: [
            "    if (false) {",
            "      restoreQuarantinedFile(quarantinePath, claimPath);",
            "      return false;",
            "    }",
          ].join("\n"),
        },
        {
          label: "m04-vfs-cache-skip-checkpoint-validation",
          only: "T7",
          file: "src/storage/versioned-file-store.ts",
          from: "      if (nowMs < hit.expiresAt && checkpointsUnchanged(hit.checkpoints)) {",
          to: "      if (nowMs < hit.expiresAt) {",
        },
        {
          label: "m05-vfs-ads-check-disabled",
          only: "T6",
          file: "src/storage/versioned-file-store.ts",
          from: "    if (seg.includes(\":\")) {",
          to: "    if (false && seg.includes(\":\")) {",
        },
        {
          label: "m06-vfs-within-root-dotdot-prefix-bug",
          only: "T6",
          file: "src/storage/versioned-file-store.ts",
          from: "  return rel !== \"..\" && !rel.startsWith(`..${sep}`) && !rel.startsWith(\"../\");",
          to: "  return !rel.startsWith(\"..\");",
        },
        {
          label: "m07-vfs-rename-retry-disabled",
          only: "T8",
          file: "src/storage/versioned-file-store.ts",
          from: "      if (code === undefined || !RENAME_TRANSIENT_CODES.has(code)) throw error;",
          to: "      throw error;",
        },
        {
          label: "m08-sqlite-returning-get-not-notified",
          only: "T9",
          file: "src/storage/sqlite-engine.ts",
          from: [
            "        get(...params: unknown[]): Record<string, unknown> | undefined {",
            "          const result = stmt.get(...params);",
            "          notify();",
            "          return result;",
            "        },",
          ].join("\n"),
          to: "        get: (...params: unknown[]) => stmt.get(...params),",
        },
        {
          label: "m09-sqlite-exec-block-comment-semicolon",
          only: "T9",
          file: "src/storage/sqlite-engine.ts",
          from: "    if (ch === \"/\" && next === \"*\") {",
          to: "    if (false && ch === \"/\" && next === \"*\") {",
        },
        {
          label: "m10-sqlite-tx-depth-keyed-by-wrapper",
          only: "T10",
          file: "src/storage/sqlite-engine.ts",
          from: "  const txKey = unwrapRawSqliteDb(db);",
          to: "  const txKey = db;",
        },
        {
          label: "m11-sqlite-dynamic-alias-not-registered",
          only: "T10",
          file: "src/storage/sqlite-storage.ts",
          from: "    registerSqliteDbAlias(dynamicCorpusDb, () => this._corpusDb);",
          to: "    void dynamicCorpusDb;",
        },
        {
          label: "m12-sqlite-alias-resolver-ignored",
          only: "T10",
          file: "src/storage/sqlite-engine.ts",
          from: "    const resolver = rawDbAliasResolvers.get(cursor);",
          to: "    const resolver = undefined;",
        },
      ];

      for (const mutation of mutations) {
        const res = runCopy(mutation.label, mutation, mutation.only);
        const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
        assert.notEqual(res.status, 0, `${mutation.label}: mutated copy MUST fail (${mutation.only})`);
        const first = mutation.only.split(",")[0];
        assert.match(out, new RegExp(`${first}\\.`), `${mutation.label}: expected ${first} to report a failed assertion`);
        assert.match(out, /FAILED|AssertionError/, `${mutation.label}: expected a concrete assertion failure`);
        console.log(`  ↳ mutation red as expected: ${mutation.label} (${mutation.only})`);
      }
      console.log(`  ↳ mutation self-proof: control green, ${mutations.length}/${mutations.length} single-point mutants red`);
    } finally {
      safeRm(mutRoot);
    }
  });
}

for (const dir of tempDirs) safeRm(dir);

const failed = results.filter((r) => r.status === "FAIL");
if (failed.length > 0) {
  console.error(`\n[verify-o09-storage-hardening] ${results.length - failed.length} passed, ${failed.length} FAILED:`);
  for (const f of failed) console.error(`  - ${f.id}. ${f.name}: ${f.error}`);
  process.exit(1);
}
console.log(`\n[verify-o09-storage-hardening] ${results.length}/${results.length} PASS`);
process.exit(0);
