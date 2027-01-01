/**
 * P1-1 / P1-2 / P2-1 / P2-2 / P2-6 — CLI regression suite for
 * `scripts/replace-native-preset.mjs` (spawned as a real child process).
 *
 * Every fixture is built under the system temp directory (never the live data dir); all refusal
 * cases assert exit 2, the documented error code, zero backup-directory creation and unchanged
 * database file hashes. The happy path asserts exit 0, 10 active partners / 10 active mounts,
 * `总控统筹与交付`, untouched memory/corpus file SHA-256, verified cold snapshots and idempotency.
 *
 * Requires a built `lib/index.js` (like every `scripts/verify-*.mjs`); if missing, the suite runs
 * `scripts/build.mjs` once in `beforeAll`.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { spawnSync, execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { applyForTest } from "../src/host/index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = join(ROOT, "scripts", "replace-native-preset.mjs");

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(() => {
  while (cleanup.length > 0) {
    const run = cleanup.pop()!;
    try {
      run();
    } catch {
      /* best effort */
    }
  }
});

function okData<T>(res: { ok: boolean; data?: T; code?: string; message?: string }, label: string): T {
  if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
  return res.data as T;
}

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-native-cli-${tag}-`));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }));
  return dir;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function dbHashes(dataDir: string): { control: string; memory: string; corpus: string } {
  return {
    control: sha256File(join(dataDir, "control.sqlite")),
    memory: sha256File(join(dataDir, "memory.sqlite")),
    corpus: sha256File(join(dataDir, "corpus.sqlite")),
  };
}

/** Build a small but real v83/v11/v6 data directory: old flagship + one custom partner + 1 session + 1 memory. */
function seedMinimalOld(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true });
  const handle = applyForTest(
    { webServer: { register: () => () => {} } } as never,
    {
      dataDir,
      aiWorkerEnabled: false,
      factoryPresetOnBoot: false,
      mainBrainGuidance: false,
      memoryAccessRetention: false,
      memoryAccessRetentionIntervalMs: 0,
    },
  );
  try {
    const e = handle.engine;
    const oldFlagship = okData(
      e.createBot(
        { name: "旧旗舰", promptContent: "你是旧版旗舰。", scopeKind: "org", scopeId: "org:default", owner: "owner" },
        "owner",
      ),
      "create old flagship",
    );
    okData(e.setFlagshipBot(oldFlagship.botId, "owner"), "setFlagshipBot");
    const custom = okData(
      e.createBot({ name: "老张", promptContent: "你是老张。", scopeKind: "org", scopeId: "org:default", owner: "owner" }, "owner"),
      "create custom bot",
    );
    okData(e.upsertSession({ host: "dsh", sessionId: "cli-fixture-session", botId: custom.botId, title: "老张会话", status: "active" }), "session");
    okData(
      e.writeMemory({ scopeKind: "bot", scopeId: oldFlagship.botId, kind: "preference", title: "旧记忆", body: "旧记忆正文", createdByKind: "human", createdById: "human:owner" }),
      "memory",
    );
  } finally {
    handle.dispose();
  }
}

function cliEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...process.env };
  // Never inherit accidental pollution from the developer/CI shell for these two test-only knobs.
  delete env.SUPERFISH_LIVE_DATA_DIR;
  delete env.SUPERFISH_TEST_FAKE_LIVE_DIR;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env as NodeJS.ProcessEnv;
}

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
  json: any;
}

function runCli(args: readonly string[], extraEnv: Record<string, string | undefined> = {}, timeout = 150_000): CliRun {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: ROOT,
    env: cliEnv(extraEnv),
    encoding: "utf8",
    timeout,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  let json: any = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    json = null;
  }
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "", json };
}

function readCount(dataDir: string, sql: string): number {
  const db = new DatabaseSync(join(dataDir, "control.sqlite"), { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    const row = db.prepare(sql).get() as Record<string, unknown>;
    return Number(Object.values(row)[0]);
  } finally {
    db.close();
  }
}

function readScalar(dataDir: string, sql: string, ...params: Array<string | number>): unknown {
  const db = new DatabaseSync(join(dataDir, "control.sqlite"), { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON");
    const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
    return row ? Object.values(row)[0] : undefined;
  } finally {
    db.close();
  }
}

beforeAll(() => {
  if (existsSync(join(ROOT, "lib", "index.js"))) return;
  execFileSync(process.execPath, [join(ROOT, "scripts", "build.mjs")], {
    cwd: ROOT,
    env: process.env,
    stdio: "ignore",
    timeout: 300_000,
    windowsHide: true,
  });
}, 300_000);

describe("replace-native-preset CLI — refusal guards", () => {
  it("missing --yes exits 2 (CONFIRMATION_REQUIRED), creates no backup dir and writes nothing", () => {
    const base = tempDir("no-yes");
    const data = join(base, "data");
    seedMinimalOld(data);
    const before = dbHashes(data);
    const backup = join(base, "backup");
    const r = runCli(["--data-dir", data, "--backup-dir", backup]);
    expect(r.status).toBe(2);
    expect(r.json?.ok).toBe(false);
    expect(r.json?.error?.code).toBe("CONFIRMATION_REQUIRED");
    expect(existsSync(backup)).toBe(false);
    expect(dbHashes(data)).toEqual(before);
  }, 120_000);

  it("P1-1/P2-1: live-dir protection is a union — a SUPERFISH_LIVE_DATA_DIR decoy cannot remove a DSH_HOME-derived live dir, and a junction alias is still refused", () => {
    const base = tempDir("live-union");
    const dshHome = join(base, "dshhome", "home");
    mkdirSync(dshHome, { recursive: true });
    const liveA = join(base, "dshhome", ".dsh-data", "superfish");
    seedMinimalOld(liveA);
    const decoyB = join(base, "decoy-live");
    mkdirSync(decoyB, { recursive: true });
    const before = dbHashes(liveA);
    const env = { DSH_HOME: dshHome, SUPERFISH_LIVE_DATA_DIR: decoyB };

    const backup1 = join(base, "bk-direct");
    const r1 = runCli(["--data-dir", liveA, "--backup-dir", backup1, "--yes"], env);
    expect(r1.status).toBe(2);
    expect(r1.json?.error?.code).toBe("LIVE_DATA_DIR_REQUIRES_ALLOW_FLAG");
    expect(existsSync(backup1)).toBe(false);
    expect(dbHashes(liveA)).toEqual(before);

    // junction alias to the same live directory must resolve to the same protected realpath key
    const alias = join(base, "live-alias");
    symlinkSync(liveA, alias, "junction");
    const backup2 = join(base, "bk-junction");
    const r2 = runCli(["--data-dir", alias, "--backup-dir", backup2, "--yes"], env);
    expect(r2.status).toBe(2);
    expect(r2.json?.error?.code).toBe("LIVE_DATA_DIR_REQUIRES_ALLOW_FLAG");
    expect(existsSync(backup2)).toBe(false);
    expect(dbHashes(liveA)).toEqual(before);
  }, 120_000);

  it("simulated live dir (SUPERFISH_TEST_FAKE_LIVE_DIR=1 + SUPERFISH_LIVE_DATA_DIR) refuses without --allow-live-data-dir", () => {
    const base = tempDir("fake-live");
    const liveL = join(base, "live");
    seedMinimalOld(liveL);
    const before = dbHashes(liveL);
    const backup = join(base, "backup");
    const r = runCli(
      ["--data-dir", liveL, "--backup-dir", backup, "--yes"],
      { SUPERFISH_TEST_FAKE_LIVE_DIR: "1", SUPERFISH_LIVE_DATA_DIR: liveL },
    );
    expect(r.status).toBe(2);
    expect(r.json?.error?.code).toBe("LIVE_DATA_DIR_REQUIRES_ALLOW_FLAG");
    expect(existsSync(backup)).toBe(false);
    expect(dbHashes(liveL)).toEqual(before);
  }, 120_000);

  it("refuses a backup directory inside the data dir (direct path and junction alias) before creating anything", () => {
    const base = tempDir("backup-inside");
    const data = join(base, "data");
    seedMinimalOld(data);
    const before = dbHashes(data);

    const direct = join(data, "backup-direct");
    const r1 = runCli(["--data-dir", data, "--backup-dir", direct, "--yes"]);
    expect(r1.status).toBe(2);
    expect(r1.json?.error?.code).toBe("BACKUP_DIR_INSIDE_DATA_DIR");
    expect(existsSync(direct)).toBe(false);
    expect(dbHashes(data)).toEqual(before);

    const inner = join(data, "inner-backup-target");
    mkdirSync(inner, { recursive: true });
    const link = join(base, "backup-junction");
    symlinkSync(inner, link, "junction");
    const r2 = runCli(["--data-dir", data, "--backup-dir", link, "--yes"]);
    expect(r2.status).toBe(2);
    expect(r2.json?.error?.code).toBe("BACKUP_DIR_INSIDE_DATA_DIR");
    expect(readdirSync(inner)).toEqual([]);
    expect(existsSync(join(inner, "backup-manifest.json"))).toBe(false);
    expect(dbHashes(data)).toEqual(before);
  }, 120_000);

  it("refuses an active lock (live pid) and a stale/non-empty backup dir including leftover JSON exports", () => {
    const base = tempDir("locked-stale");
    const data = join(base, "data");
    seedMinimalOld(data);
    const before = dbHashes(data);
    const lockPath = join(data, ".superfish.lock");
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        token: "fixture-lock",
        acquiredAt: new Date().toISOString(),
        protocol: 2,
        leaseTtlMs: 60_000,
        heartbeatIntervalMs: 5_000,
      }),
      "utf8",
    );
    const backup1 = join(base, "bk-lock");
    const r1 = runCli(["--data-dir", data, "--backup-dir", backup1, "--yes"]);
    expect(r1.status).toBe(2);
    expect(r1.json?.error?.code).toBe("DATA_DIR_LOCKED");
    expect(existsSync(backup1)).toBe(false);
    expect(dbHashes(data)).toEqual(before);
    rmSync(lockPath, { force: true });

    // P2-2: non-empty backup dir containing ONLY a leftover export JSON still refuses
    const stale = join(base, "bk-stale");
    mkdirSync(stale, { recursive: true });
    const leftover = join(stale, "before-export-bots.json");
    writeFileSync(leftover, '{"schema":"superfish-bots-export@1","stale":true}', "utf8");
    const r2 = runCli(["--data-dir", data, "--backup-dir", stale, "--yes"]);
    expect(r2.status).toBe(2);
    expect(r2.json?.error?.code).toBe("BACKUP_DIR_NOT_FRESH");
    expect(readFileSync(leftover, "utf8")).toContain('"stale":true');
    expect(dbHashes(data)).toEqual(before);

    const stale2 = join(base, "bk-manifest");
    mkdirSync(stale2, { recursive: true });
    writeFileSync(join(stale2, "backup-manifest.json"), "{}", "utf8");
    const r3 = runCli(["--data-dir", data, "--backup-dir", stale2, "--yes"]);
    expect(r3.status).toBe(2);
    expect(r3.json?.error?.code).toBe("BACKUP_DIR_NOT_FRESH");
  }, 120_000);

  it("P2-6: fails closed (LIVE_DESKTOP_CHECK_FAILED) when the tasklist probe cannot be queried for a live data dir", () => {
    const base = tempDir("desktop-probe-fail");
    const live = join(base, "live");
    seedMinimalOld(live);
    const before = dbHashes(live);
    // A fake `tasklist.exe` that exits non-zero simulates a query failure deterministically on Windows.
    const fakeBin = join(base, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? "";
    copyFileSync(join(systemRoot, "System32", "where.exe"), join(fakeBin, "tasklist.exe"));
    const backup = join(base, "backup");
    const r = runCli(
      ["--data-dir", live, "--backup-dir", backup, "--yes", "--allow-live-data-dir"],
      {
        SUPERFISH_TEST_FAKE_LIVE_DIR: "1",
        SUPERFISH_LIVE_DATA_DIR: live,
        PATH: `${fakeBin};${process.env.PATH ?? ""}`,
      },
    );
    expect(r.status).toBe(2);
    expect(r.json?.error?.code).toBe("LIVE_DESKTOP_CHECK_FAILED");
    expect(existsSync(backup)).toBe(false);
    expect(dbHashes(live)).toEqual(before);
  }, 120_000);
});

describe("replace-native-preset CLI — happy path + idempotency", () => {
  it("P2-2/P2-6: replaces a non-live temp copy (dead-pid fresh lock treated as stale), verifies snapshots, leaves memory/corpus byte-identical, second run idempotent", () => {
    const base = tempDir("happy");
    const data = join(base, "data");
    seedMinimalOld(data);
    // P2-6: protocol-2 lock whose pid is explicitly dead is stale even with a fresh mtime.
    const shortChild = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
    const deadPid = shortChild.pid;
    expect(typeof deadPid).toBe("number");
    writeFileSync(
      join(data, ".superfish.lock"),
      JSON.stringify({
        pid: deadPid,
        host: hostname(),
        token: "dead-pid-lock",
        acquiredAt: new Date().toISOString(),
        protocol: 2,
        leaseTtlMs: 60_000,
        heartbeatIntervalMs: 5_000,
      }),
      "utf8",
    );
    const memoryBefore = sha256File(join(data, "memory.sqlite"));
    const corpusBefore = sha256File(join(data, "corpus.sqlite"));
    const sessionsBefore = readCount(data, "SELECT count(*) AS n FROM sf_sessions");
    const memoryEntriesBefore = (() => {
      const db = new DatabaseSync(join(data, "memory.sqlite"), { readOnly: true });
      try {
        db.exec("PRAGMA query_only = ON");
        return Number(Object.values(db.prepare("SELECT count(*) AS n FROM mem_entries").get() as Record<string, unknown>)[0]);
      } finally {
        db.close();
      }
    })();

    const backup1 = join(base, "bk1");
    const r1 = runCli(["--data-dir", data, "--backup-dir", backup1, "--yes", "--reason", "cli test replacement"]);
    expect(r1.stderr).toBe("");
    expect(r1.status).toBe(0);
    expect(r1.json?.ok).toBe(true);
    expect(r1.json?.confirmation?.liveDataDir).toBe(false);
    expect(r1.json?.replacement?.activeBots).toBe(10);
    expect(r1.json?.replacement?.activeMounts).toBe(10);
    expect(r1.json?.replacement?.changed).toBe(true);
    expect(r1.json?.replacement?.alreadyReplaced).toBe(false);
    expect(r1.json?.replacement?.functions?.find((f: any) => f.slug === "super-agent-pm")?.name).toBe("总控统筹与交付");
    expect(r1.json?.postDispose?.lockFileRemaining).toBe(false);
    expect(r1.json?.postDispose?.quick_check_ok).toBe(true);
    expect(r1.json?.postDispose?.foreign_key_violations).toEqual([]);
    expect(r1.json?.postDispose?.activeAgentBots).toBe(10);
    expect(r1.json?.postDispose?.activeMounts).toBe(10);
    expect(r1.json?.untouchedVolumes?.memory?.unchanged).toBe(true);
    expect(r1.json?.untouchedVolumes?.corpus?.unchanged).toBe(true);
    expect(sha256File(join(data, "memory.sqlite"))).toBe(memoryBefore);
    expect(sha256File(join(data, "corpus.sqlite"))).toBe(corpusBefore);
    // P2-2: every cold snapshot was verified after writing (quick_check ok + matching user_version)
    expect(r1.json?.backup?.snapshots?.length).toBe(3);
    for (const snap of r1.json.backup.snapshots) {
      expect(snap.quickCheck).toBe("ok");
      expect(typeof snap.userVersion).toBe("number");
      expect(snap.userVersion).toBeGreaterThan(0);
      expect(existsSync(snap.snapshotPath)).toBe(true);
      const sdb = new DatabaseSync(snap.snapshotPath, { readOnly: true });
      try {
        sdb.exec("PRAGMA query_only = ON");
        const qc = sdb.prepare("PRAGMA quick_check").all() as Array<Record<string, unknown>>;
        expect(String(Object.values(qc[0])[0])).toBe("ok");
        const uv = sdb.prepare("PRAGMA user_version").get() as Record<string, unknown>;
        expect(Number(Object.values(uv)[0])).toBe(snap.userVersion);
      } finally {
        sdb.close();
      }
    }
    expect(existsSync(join(backup1, "replacement-result.json"))).toBe(true);
    // control DB state after replacement
    expect(readCount(data, "SELECT count(*) AS n FROM sf_bots WHERE status='active' AND retired_at IS NULL AND kind='agent'")).toBe(10);
    expect(readCount(data, "SELECT count(*) AS n FROM sf_bot_functions WHERE unmounted_at IS NULL")).toBe(10);
    expect(readScalar(data, "SELECT name FROM sf_functions WHERE slug='super-agent-pm'")).toBe("总控统筹与交付");
    expect(readScalar(data, "SELECT status FROM sf_functions WHERE slug='super-agent-pm'")).toBe("published");
    expect(readCount(data, "SELECT count(*) AS n FROM sf_functions WHERE slug IN ('security-audit','release-canary','delivery-retro') AND status <> 'published'")).toBe(3);
    expect(readCount(data, "SELECT count(*) AS n FROM sf_sessions")).toBe(sessionsBefore);
    const memDb = new DatabaseSync(join(data, "memory.sqlite"), { readOnly: true });
    try {
      memDb.exec("PRAGMA query_only = ON");
      expect(Number(Object.values(memDb.prepare("SELECT count(*) AS n FROM mem_entries").get() as Record<string, unknown>)[0])).toBe(memoryEntriesBefore);
    } finally {
      memDb.close();
    }

    // second run: idempotent, memory/corpus still untouched
    const backup2 = join(base, "bk2");
    const r2 = runCli(["--data-dir", data, "--backup-dir", backup2, "--yes", "--reason", "second run"]);
    expect(r2.status).toBe(0);
    expect(r2.json?.ok).toBe(true);
    expect(r2.json?.replacement?.alreadyReplaced).toBe(true);
    expect(r2.json?.replacement?.changed).toBe(false);
    expect(r2.json?.replacement?.createdBotIds).toEqual([]);
    expect(r2.json?.replacement?.retiredBotIds).toEqual([]);
    expect(r2.json?.replacement?.mountedFunctions).toBe(0);
    expect(r2.json?.replacement?.unmountedMounts).toBe(0);
    expect(r2.json?.untouchedVolumes?.memory?.unchanged).toBe(true);
    expect(r2.json?.untouchedVolumes?.corpus?.unchanged).toBe(true);
    expect(sha256File(join(data, "memory.sqlite"))).toBe(memoryBefore);
    expect(sha256File(join(data, "corpus.sqlite"))).toBe(corpusBefore);
    expect(r2.json?.postDispose?.lockFileRemaining).toBe(false);
    expect(readCount(data, "SELECT count(*) AS n FROM sf_bot_functions WHERE unmounted_at IS NULL")).toBe(10);
    expect(statSync(join(backup2, "replacement-result.json")).size).toBeGreaterThan(100);
  }, 240_000);
});
