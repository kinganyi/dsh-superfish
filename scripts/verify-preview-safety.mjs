#!/usr/bin/env node
/**
 * Preview-server fail-closed safety suite (`scripts/verify-preview-safety.mjs`).
 *
 * O-08 regression proof for `scripts/preview-server.mjs`:
 *  - only isolated synthetic `project-library-*` dirs under `<plugin>/.tmp` are accepted;
 *  - production, removed `--allow-live-write`, outside dirs and Windows junction escapes exit 2;
 *  - the host `allowUnauthenticatedLocalOwner` escape hatch stays off;
 *  - API calls need the per-process HttpOnly SameSite=Strict preview cookie;
 *  - mismatched Host, missing cookie, cross-site Sec-Fetch-Site and non-same-origin writes are 403;
 *  - a same-origin write with the cookie reaches the panel handler (404 on an unknown route).
 *
 * Read-only toward production and all persistent data: every accepted target is a fresh
 * synthetic directory under `.tmp/project-library-*` removed in `finally`.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dshHomeDir, PLUGIN_DIR } from "./toolchain.mjs";

const SCRIPT = join(PLUGIN_DIR, "scripts", "preview-server.mjs");
const TMP_ROOT = join(PLUGIN_DIR, ".tmp");
const results = [];

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS" });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, status: "FAIL" });
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function safeRm(path) {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
  } catch {
    // Best-effort cleanup of a synthetic temp dir on transient Windows handle release.
  }
}

function safeRemoveLink(path) {
  try {
    if (!lstatSync(path).isSymbolicLink()) throw new Error(`refuse to unlink non-symlink: ${path}`);
    unlinkSync(path);
  } catch {
    try {
      // Junction fallback; rmdir removes the link itself, never its target.
      rmSync(path, { recursive: false, force: true });
    } catch {
      // Best-effort cleanup only.
    }
  }
}

function resolveProdDataDir() {
  const siblingProd = join(dirname(PLUGIN_DIR), "DSH-Home", ".dsh-data", "superfish");
  if (existsSync(siblingProd)) return siblingProd;
  return join(dirname(dshHomeDir()), ".dsh-data", "superfish");
}

function runPreview(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: PLUGIN_DIR,
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env },
  });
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

// A live DSH host legally advances `.superfish.lock` mtime every 5s via token-checked `utimesSync`
// (DirLock heartbeat); the JSON record bytes and inode stay identical. Tolerate only that pure
// live-heartbeat timestamp advance; creation, removal, replacement or any byte rewrite still fails.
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

function rawRequest(port, { method = "GET", path = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { buf += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function errorCode(res) {
  try {
    return JSON.parse(res.body).error?.code;
  } catch {
    return null;
  }
}

mkdirSync(TMP_ROOT, { recursive: true });
const prodDir = resolveProdDataDir();
const prodLock = join(prodDir, ".superfish.lock");

await test("默认无 --data-dir 启动：fail-closed EXIT 2，提示仅允许隔离合成试读目录", () => {
  const res = runPreview([]);
  assert.equal(res.status, 2, `expected EXIT 2, got ${res.status}: ${res.stderr}`);
  assert.ok(res.stderr.includes("安全拦截"), res.stderr);
  assert.ok(res.stderr.includes("只允许打开隔离的合成试读目录"), res.stderr);
  assert.ok(res.stderr.includes("--data-dir"), res.stderr);
});

await test("已移除的 --allow-live-write 仍被显式拒绝（EXIT 2，不打开任何目录）", () => {
  const res = runPreview(["--data-dir", prodDir, "--allow-live-write"]);
  assert.equal(res.status, 2, `expected EXIT 2, got ${res.status}: ${res.stderr}`);
  assert.ok(res.stderr.includes("--allow-live-write 已移除"), res.stderr);
});

await test("生产数据目录（含大小写/正斜杠归一化）被拒绝且不触碰生产锁文件", () => {
  const lockBefore = snapLockFile(prodLock);
  for (const candidate of [prodDir, prodDir.replace(/\\/g, "/").toLowerCase() + "/"]) {
    const res = runPreview(["--data-dir", candidate]);
    assert.equal(res.status, 2, `expected EXIT 2 for ${candidate}, got ${res.status}: ${res.stderr}`);
    assert.ok(res.stderr.includes("安全拦截"), res.stderr);
  }
  assertLockUntouchedByPreview(
    lockBefore,
    snapLockFile(prodLock),
    "preview-server must not create/replace/rewrite/remove the production lock",
  );
});

await test("Windows junction / symlink 指向生产目录：realpath 校验拒绝（EXIT 2）", () => {
  const linkPath = join(TMP_ROOT, `project-library-o08-link-${process.pid}-${Date.now()}`);
  let created = false;
  try {
    if (!existsSync(prodDir)) {
      console.log("    ↳ production dir absent in this environment; symlink-escape test skipped");
      return;
    }
    symlinkSync(prodDir, linkPath, "junction");
    created = true;
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true, "fixture must be a junction/symlink");
    const res = runPreview(["--data-dir", linkPath]);
    assert.equal(res.status, 2, `expected EXIT 2 for junction path, got ${res.status}: ${res.stderr}`);
    assert.ok(res.stderr.includes("符号链接") || res.stderr.includes("隔离预览根目录"), res.stderr);
  } finally {
    if (created) safeRemoveLink(linkPath);
  }
});

await test("隔离目录之外的普通目录（os.tmpdir）被拒绝（EXIT 2）", () => {
  const outside = mkdtempSync(join(tmpdir(), "sf-preview-outside-"));
  try {
    const res = runPreview(["--data-dir", outside]);
    assert.equal(res.status, 2, `expected EXIT 2 for outside dir, got ${res.status}: ${res.stderr}`);
    assert.ok(res.stderr.includes("安全拦截"), res.stderr);
  } finally {
    safeRm(outside);
  }
});

await test("隔离根目录本身或非 project-library-* 目录被拒绝（EXIT 2）", () => {
  const wrong = join(TMP_ROOT, `o08-plain-${process.pid}-${Date.now()}`);
  mkdirSync(wrong, { recursive: true });
  try {
    for (const candidate of [TMP_ROOT, wrong]) {
      const res = runPreview(["--data-dir", candidate]);
      assert.equal(res.status, 2, `expected EXIT 2 for ${candidate}, got ${res.status}: ${res.stderr}`);
      assert.ok(res.stderr.includes("安全拦截"), res.stderr);
    }
  } finally {
    safeRm(wrong);
  }
});

await test("实时预览：Host/预览 Cookie/同源 Origin 校验均 fail-closed，同源写入可达面板", async () => {
  const dataDir = mkdtempSync(join(TMP_ROOT, "project-library-o08safety-"));
  const child = spawn(process.execPath, [SCRIPT, "--port", "0", "--data-dir", dataDir], {
    cwd: PLUGIN_DIR,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  let exited = false;
  const exitPromise = once(child, "exit").then(() => { exited = true; });
  const stop = async () => {
    if (!exited) {
      child.kill();
      await Promise.race([exitPromise, new Promise((resolve) => setTimeout(resolve, 5000))]);
      if (!exited) child.kill("SIGKILL");
    }
  };
  try {
    const ready = await Promise.race([
      once(child.stdout, "data").then(([chunk]) => JSON.parse(String(chunk))),
      exitPromise.then(() => { throw new Error(`preview-server exited early: ${stderr}`); }),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`preview-server ready timeout: ${stderr}`)), 20_000)),
    ]);
    const port = new URL(ready.url).port;
    const host = `127.0.0.1:${port}`;
    const origin = `http://127.0.0.1:${port}`;

    const badHostPage = await rawRequest(port, { headers: { Host: "evil.example" } });
    assert.equal(badHostPage.status, 403, `bad Host page: ${badHostPage.status}`);
    assert.equal(badHostPage.headers["set-cookie"], undefined, "bad Host must not receive a preview cookie");

    const page = await rawRequest(port, { headers: { Host: host } });
    assert.equal(page.status, 200, `expected preview page 200, got ${page.status}: ${page.body.slice(0, 120)}`);
    const rawCookie = page.headers["set-cookie"]?.[0] ?? "";
    assert.ok(rawCookie.startsWith("sf_preview_session="), `expected preview cookie, got ${rawCookie}`);
    assert.ok(/HttpOnly/i.test(rawCookie) && /SameSite=Strict/i.test(rawCookie), rawCookie);
    const cookie = rawCookie.split(";")[0];
    assert.ok(page.body.includes("__ModuleLoader__"), "preview HTML payload missing");

    const noCookie = await rawRequest(port, {
      path: "/superfish/api/overview",
      headers: { Host: host },
    });
    assert.equal(noCookie.status, 403, `API without cookie must be 403, got ${noCookie.status}`);
    assert.equal(errorCode(noCookie), "PREVIEW_UNAUTHORIZED");

    const crossSiteFetch = await rawRequest(port, {
      path: "/superfish/api/overview",
      headers: { Host: host, Cookie: cookie, "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(crossSiteFetch.status, 403, `cross-site API must be 403, got ${crossSiteFetch.status}`);
    assert.equal(errorCode(crossSiteFetch), "PREVIEW_UNAUTHORIZED");

    const withCookie = await rawRequest(port, {
      path: "/superfish/api/overview",
      headers: { Host: host, Cookie: cookie, Referer: `${origin}/` },
    });
    assert.equal(withCookie.status, 200, `same-origin API GET with cookie must be 200, got ${withCookie.status}: ${withCookie.body.slice(0, 120)}`);
    assert.equal(JSON.parse(withCookie.body).ok, true);

    const crossSitePost = await rawRequest(port, {
      method: "POST",
      path: "/superfish/api/definitely-not-a-route",
      headers: { Host: host, Cookie: cookie, Origin: "http://evil.example", "Content-Type": "text/plain" },
      body: "{}",
    });
    assert.equal(crossSitePost.status, 403, `cross-site POST must be 403, got ${crossSitePost.status}`);
    assert.equal(errorCode(crossSitePost), "PREVIEW_CSRF_BLOCKED");

    const noOriginPost = await rawRequest(port, {
      method: "POST",
      path: "/superfish/api/definitely-not-a-route",
      headers: { Host: host, Cookie: cookie, "Content-Type": "text/plain" },
      body: "{}",
    });
    assert.equal(noOriginPost.status, 403, `POST without Origin/Referer must be 403, got ${noOriginPost.status}`);
    assert.equal(errorCode(noOriginPost), "PREVIEW_CSRF_BLOCKED");

    const badHostApi = await rawRequest(port, {
      method: "POST",
      path: "/superfish/api/definitely-not-a-route",
      headers: { Host: "evil.example", Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(badHostApi.status, 403, `API with bad Host must be 403, got ${badHostApi.status}`);
    assert.equal(errorCode(badHostApi), "PREVIEW_HOST_REJECTED");

    const sameOriginPost = await rawRequest(port, {
      method: "POST",
      path: "/superfish/api/definitely-not-a-route",
      headers: { Host: host, Cookie: cookie, Origin: origin, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(sameOriginPost.status, 404, `same-origin POST must reach panel handler (404), got ${sameOriginPost.status}: ${sameOriginPost.body.slice(0, 160)}`);
    assert.equal(errorCode(sameOriginPost), "NOT_FOUND");
  } finally {
    await stop();
    safeRm(dataDir);
  }
});

const failed = results.filter((r) => r.status !== "PASS");
console.log(`\nverify-preview-safety ${failed.length === 0 ? "PASSED" : "FAILED"}: ${results.length - failed.length}/${results.length} tests`);
process.exit(failed.length === 0 ? 0 : 1);
