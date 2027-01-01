/**
 * W4 存储/备份红线修复 · H（O10 本机探测：退出码 / 版本 / 异步非阻塞）+ I（sqlite openSqlite busy_timeout 顺序）
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { afterAll, describe, expect, it } from "vitest";
import * as probeModule from "../src/app/storage/w3-local-runtime-probe.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";

const BASE = fileURLToPath(new URL("../.tmp/w4-storage-fix-probe/", import.meta.url));
const roots: string[] = [];
const mk = () => { mkdirSync(BASE, { recursive: true }); const d = mkdtempSync(join(BASE, "p-")); roots.push(d); return d; };

afterAll(() => { for (const d of roots) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ } } });

describe("H · O10 本机运行环境探测", () => {
  it("H1 defaultProbe：退出码 1 且 stderr 有文字 → ok:false（绝不再凭 stderr 判成功）", async () => {
    const fn = (probeModule as Record<string, unknown>).defaultProbe as
      ((command: string, args: readonly string[]) => Promise<{ ok: boolean; output: string }>) | undefined;
    expect(typeof fn).toBe("function");
    const result = await fn!(process.execPath, ["-e", "process.stderr.write('error while loading shared libraries: libnss3.so\\n'); process.exit(1);"]);
    expect(result.ok).toBe(false);
  });

  it("H2 版本解析严格：错误文本不能当版本号；正常版本号仍能解析", () => {
    const vp = (probeModule as Record<string, unknown>).versionOfPython as ((s: string) => string | null) | undefined;
    expect(typeof vp).toBe("function");
    expect(vp!("error while loading shared libraries: 1.2.3")).toBeNull();
    expect(vp!("Python 3.12.4")).toBe("3.12.4");
    expect(vp!("Python 3.12.4 (main, Jan 1 2026) [MSC 64 bit]")).toBe("3.12.4");
  });

  it("H3 probeLocalRuntime 返回 Promise（异步），非 ok 探测的 version 为 null", async () => {
    const resultOrPromise = probeModule.probeLocalRuntime({ probe: () => ({ ok: false, output: "error while loading shared libraries: 1.2.3" }) });
    expect(resultOrPromise).toBeInstanceOf(Promise);
    const result = await resultOrPromise;
    for (const item of result.items) {
      if (!item.available) expect(item.version).toBeNull();
    }
    // 源码不再使用 spawnSync 同步阻塞宿主主线程
    const src = readFileSync(fileURLToPath(new URL("../src/app/storage/w3-local-runtime-probe.ts", import.meta.url)), "utf8");
    expect(src.includes("spawnSync")).toBe(false);
  });
});

describe("I · sqlite-engine openSqlite：busy_timeout 先于 journal_mode=WAL", () => {
  it("I1 12 路并发首开同一新建 sqlite 文件：有全成功轮次、失败率受控、最终 journal_mode=wal", async () => {
    const dir = mk();
    const moduleUrl = pathToFileURL(fileURLToPath(new URL("../src/storage/sqlite-engine.ts", import.meta.url))).href;
    const workerFile = join(dir, "worker.mjs");
    writeFileSync(workerFile, [
      'import { workerData, parentPort } from "node:worker_threads";',
      "const mod = await import(workerData.moduleUrl);",
      "const sab = new Int32Array(workerData.sab);",
      "Atomics.wait(sab, 0, 0);",
      "try {",
      "  const db = mod.openSqlite(workerData.dbPath);",
      '  const mode = db.prepare("PRAGMA journal_mode").get();',
      "  db.close();",
      "  parentPort.postMessage({ ok: true, mode: String(Object.values(mode)[0] || '') });",
      "} catch (err) {",
      "  parentPort.postMessage({ ok: false, error: String(err && err.message ? err.message : err) });",
      "}",
    ].join("\n"), "utf8");

    let cleanRounds = 0;
    let totalFailures = 0;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const dbPath = join(dir, `concurrent-${attempt}.sqlite`);
      const sab = new SharedArrayBuffer(4);
      const workers = Array.from({ length: 12 }, () => new Worker(pathToFileURL(workerFile), {
        workerData: { moduleUrl, dbPath, sab },
      }));
      const results = workers.map((w) => new Promise<{ ok: boolean; error?: string; mode?: string }>((resolve) => {
        w.once("message", (m) => resolve(m as { ok: boolean; error?: string; mode?: string }));
        w.once("error", (e) => resolve({ ok: false, error: String(e) }));
        w.once("exit", (code) => { if (code !== 0) resolve({ ok: false, error: `exit ${code}` }); });
      }));
      Atomics.store(new Int32Array(sab), 0, 1);
      Atomics.notify(new Int32Array(sab), 0);
      const all = await Promise.all(results);
      await Promise.all(workers.map((w) => w.terminate()));
      const failed = all.filter((r) => !r.ok);
      totalFailures += failed.length;
      if (failed.length === 0) cleanRounds += 1;
      const db = openSqlite(dbPath);
      try {
        const mode = db.prepare("PRAGMA journal_mode").get() as Record<string, unknown>;
        expect(String(Object.values(mode)[0]).toLowerCase()).toBe("wal");
      } finally { db.close(); }
    }
    expect(cleanRounds, `cleanRounds=${cleanRounds} totalFailures=${totalFailures}`).toBe(20);
    // Deterministic root-cause gate: WAL transition lock contention is handled by bounded retry
    // in openSqlite, so all 240 concurrent first-opens must succeed (zero probabilistic allowance).
    expect(totalFailures, `totalFailures=${totalFailures}/240`).toBe(0);
  }, 120_000);
});
