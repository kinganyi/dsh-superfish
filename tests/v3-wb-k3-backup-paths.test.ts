import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  BackupRestoreError,
  BackupRestoreService,
  evaluateRestoreFile,
  inspectSnapshotFile,
  isPathWithin,
  type BackupFileEntry,
  type BackupManifest,
  type BackupSource,
} from "../src/storage/backup-restore-service.ts";
import {
  PathGovernanceError,
  PathGovernanceService,
  isPathWithinRoot,
} from "../src/storage/path-governance-service.ts";
import { BACKUP_RESTORE_ROUTE_PREFIX, createBackupRestoreRouter } from "../src/host/routes/backup-restore-routes.ts";
import type { SqlDatabase } from "../src/storage/sqlite-engine.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const CONTROL_MIGRATIONS_DIR = path.join(REPO_ROOT, "src", "storage", "migrations", "control");
const DRAFT_BACKUP_SQL = path.join(REPO_ROOT, "migration-handoff", "wb-k3", "0060_v75_backup_catalog.sql.draft");
const DRAFT_ROOTS_SQL = path.join(REPO_ROOT, "migration-handoff", "wb-k3", "0061_v76_external_path_registry.sql.draft");

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      fn();
    } catch {
      // keep cleaning the rest
    }
  }
});

function tempDir(prefix = "sf-v3-wb-k3-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 80 }));
  return dir;
}

function defer(fn: () => void): void {
  cleanups.push(fn);
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function seedSourceFile(filePath: string, rowCount: number, userVersion = 0): void {
  const db = new DatabaseSync(filePath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO notes (id, body) VALUES (?, ?)");
  for (let i = 1; i <= rowCount; i += 1) insert.run(i, `note-${i}`);
  db.exec(`PRAGMA user_version = ${userVersion}`);
  db.close();
}

function seedSourceSet(dir: string, rowCount = 3): BackupSource[] {
  mkdirSync(dir, { recursive: true });
  const sources: BackupSource[] = [];
  for (const kind of ["control", "memory", "corpus"] as const) {
    const filePath = path.join(dir, `${kind}.sqlite`);
    seedSourceFile(filePath, rowCount, kind === "control" ? 71 : kind === "memory" ? 8 : 5);
    sources.push({ kind, path: filePath });
  }
  return sources;
}

interface Fixture {
  dir: string;
  sourceDir: string;
  destDir: string;
  sources: BackupSource[];
  service: BackupRestoreService;
  result: Awaited<ReturnType<BackupRestoreService["createBackup"]>>;
}

async function makeFixture(rowCount = 3): Promise<Fixture> {
  const dir = tempDir("sf-v3-wb-k3-fx-");
  const sourceDir = path.join(dir, "sources");
  const destDir = path.join(dir, "backups");
  const sources = seedSourceSet(sourceDir, rowCount);
  const service = new BackupRestoreService({ now: () => new Date("2026-02-03T04:05:06.000Z") });
  const result = await service.createBackup({
    sources,
    destDir,
    label: "daily-full",
    actor: "wb-k3-backup",
    onBehalfOf: "human:owner",
    delegationRef: "tree-d47d1759babbcf39/wb-k3-backup@v1",
  });
  return { dir, sourceDir, destDir, sources, service, result };
}

function readManifest(backupDir: string): BackupManifest {
  return JSON.parse(readFileSync(path.join(backupDir, "manifest.json"), "utf8")) as BackupManifest;
}

function writeManifest(backupDir: string, manifest: BackupManifest): void {
  writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
}

/** 修改快照内容后重算 manifest 的 sizeBytes 与 sha256（模拟恶意方把哈希改成匹配）。 */
function refreshEntry(backupDir: string, kind: string): BackupFileEntry {
  const manifest = readManifest(backupDir);
  const entry = manifest.files.find((file) => file.kind === kind)!;
  const filePath = path.join(backupDir, entry.relativeName);
  const updated: BackupFileEntry = {
    ...entry,
    sizeBytes: statSync(filePath).size,
    sha256: sha256File(filePath),
  };
  manifest.files[manifest.files.indexOf(entry)] = updated;
  writeManifest(backupDir, manifest);
  return updated;
}

function expectSyncCode(fn: () => unknown, code: string): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as { code?: string }).code).toBe(code);
}

function openGovernanceDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(readFileSync(DRAFT_ROOTS_SQL, "utf8"));
  return db;
}

function govService(db: DatabaseSync): PathGovernanceService {
  return new PathGovernanceService(db as unknown as SqlDatabase);
}

function newTempRoot(prefix = "sf-v3-wb-k3-root-"): string {
  const root = tempDir(prefix);
  return root;
}

// ---------------------------------------------------------------------------
// 1. createBackup: WAL 未 checkpoint 的已提交数据必须进快照
// ---------------------------------------------------------------------------

describe("BackupRestoreService.createBackup — WAL 一致性快照", () => {
  it("01 WAL 未 checkpoint 的已提交写入被完整快照且 integrity_check 为 ok", async () => {
    const dir = tempDir("sf-v3-wb-k3-wal-");
    const sourceDir = path.join(dir, "sources");
    mkdirSync(sourceDir, { recursive: true });

    const controlPath = path.join(sourceDir, "control.sqlite");
    const writer = new DatabaseSync(controlPath);
    defer(() => {
      try {
        writer.close();
      } catch {
        // already closed
      }
    });
    writer.exec("PRAGMA journal_mode = WAL;");
    writer.exec("PRAGMA wal_autocheckpoint = 0;");
    writer.exec("CREATE TABLE events (id INTEGER PRIMARY KEY, body TEXT NOT NULL)");
    const insert = writer.prepare("INSERT INTO events (id, body) VALUES (?, ?)");
    for (let i = 1; i <= 4; i += 1) insert.run(i, `event-${i}`);
    expect(existsSync(`${controlPath}-wal`)).toBe(true);
    expect(statSync(`${controlPath}-wal`).size).toBeGreaterThan(0);

    seedSourceFile(path.join(sourceDir, "memory.sqlite"), 2, 8);
    seedSourceFile(path.join(sourceDir, "corpus.sqlite"), 2, 5);

    const service = new BackupRestoreService({ now: () => new Date("2026-02-03T04:05:06.000Z") });
    const result = await service.createBackup({
      sources: [
        { kind: "control", path: controlPath },
        { kind: "memory", path: path.join(sourceDir, "memory.sqlite") },
        { kind: "corpus", path: path.join(sourceDir, "corpus.sqlite") },
      ],
      destDir: path.join(dir, "backups"),
      actor: "wb-k3-backup",
      onBehalfOf: "human:owner",
      delegationRef: "tree-d47d1759babbcf39/wb-k3-backup@v1",
    });

    expect(result.ok).toBe(true);
    const controlEntry = result.manifest.files.find((file) => file.kind === "control")!;
    expect(controlEntry.tableCounts.events).toBe(4);

    const snapshot = new DatabaseSync(path.join(result.backupDir, "control.sqlite"), { readOnly: true });
    try {
      const countRow = snapshot.prepare("SELECT COUNT(*) AS c FROM events").get() as { c: number };
      expect(Number(countRow.c)).toBe(4);
      const checkRow = snapshot.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
      expect(checkRow.integrity_check).toBe("ok");
    } finally {
      snapshot.close();
    }
  });
});

describe("BackupRestoreService.createBackup — manifest 契约", () => {
  it("02 manifest 四格字段齐全、sha256 与实际文件一致且 manifestSha256 可复算", async () => {
    const fx = await makeFixture(3);
    const manifest = fx.result.manifest;

    expect(manifest.formatTag).toBe("sf-backup-v1");
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.backupId).toBe(fx.result.backupId);
    expect(manifest.label).toBe("daily-full");
    expect(manifest.createdAt).toBe("2026-02-03T04:05:06.000Z");
    expect(Object.keys(manifest.fourGrid).sort()).toEqual(
      ["actor", "delegation_ref", "on_behalf_of", "recorded_by"].sort(),
    );
    expect(manifest.fourGrid).toEqual({
      actor: "wb-k3-backup",
      on_behalf_of: "human:owner",
      recorded_by: "wb-k3-backup",
      delegation_ref: "tree-d47d1759babbcf39/wb-k3-backup@v1",
    });
    expect(manifest.files).toHaveLength(3);

    for (const entry of manifest.files) {
      const filePath = path.join(fx.result.backupDir, entry.relativeName);
      expect(entry.relativeName).toBe(`${entry.kind}.sqlite`);
      expect(statSync(filePath).size).toBe(entry.sizeBytes);
      expect(sha256File(filePath)).toBe(entry.sha256);
      expect(entry.tableCounts.notes).toBe(3);
      expect(entry.foreignKeyViolations).toBe(0);
    }
    expect(manifest.files.find((file) => file.kind === "control")!.userVersion).toBe(71);
    expect(fx.result.manifestSha256).toBe(sha256File(path.join(fx.result.backupDir, "manifest.json")));
    expect(fx.result.manifestSha256).toHaveLength(64);
    // 正式目录里只剩 manifest.json 与三个快照，没有 .building 残留
    expect(readdirSync(fx.result.backupDir).sort()).toEqual(["control.sqlite", "corpus.sqlite", "manifest.json", "memory.sqlite"]);
    expect(readdirSync(fx.destDir).some((name) => name.startsWith(".building-"))).toBe(false);
  });

  it("03 四格任一字段缺失时 createBackup 拒绝且不建任何目录", async () => {
    const dir = tempDir("sf-v3-wb-k3-fourgrid-");
    const service = new BackupRestoreService({ now: () => new Date("2026-02-03T04:05:06.000Z") });
    const good = {
      sources: [] as BackupSource[],
      destDir: path.join(dir, "backups"),
      actor: "a",
      onBehalfOf: "human:owner",
      delegationRef: "ref",
    };
    await expect(service.createBackup({ ...good, actor: "   " })).rejects.toMatchObject({ code: "FOUR_GRID_REQUIRED" });
    await expect(service.createBackup({ ...good, onBehalfOf: "" })).rejects.toMatchObject({ code: "FOUR_GRID_REQUIRED" });
    await expect(service.createBackup({ ...good, delegationRef: "" })).rejects.toMatchObject({ code: "FOUR_GRID_REQUIRED" });
    expect(existsSync(path.join(dir, "backups"))).toBe(false);
  });

  it("04 传入 db 时向 sf_backup_runs 写一条账本记录，字段与 manifest 一致", async () => {
    const dir = tempDir("sf-v3-wb-k3-ledger-");
    const ledgerPath = path.join(dir, "control-ledger.sqlite");
    const ledger = new DatabaseSync(ledgerPath);
    defer(() => ledger.close());
    ledger.exec("PRAGMA foreign_keys = ON;");
    ledger.exec(readFileSync(DRAFT_BACKUP_SQL, "utf8"));

    const sources = seedSourceSet(path.join(dir, "sources"), 2);
    const service = new BackupRestoreService({
      db: ledger as unknown as SqlDatabase,
      now: () => new Date("2026-02-03T04:05:06.000Z"),
    });
    const result = await service.createBackup({
      sources,
      destDir: path.join(dir, "backups"),
      label: "ledger case",
      actor: "actor-1",
      onBehalfOf: "human:owner",
      delegationRef: "delegation-1",
    });

    const row = ledger.prepare("SELECT * FROM sf_backup_runs WHERE backup_id = ?").get(result.backupId) as Record<string, unknown>;
    expect(row).toBeTruthy();
    expect(row.dest_dir).toBe(path.resolve(path.join(dir, "backups")));
    expect(row.label).toBe("ledger case");
    expect(row.status).toBe("completed");
    expect(row.manifest_sha256).toBe(result.manifestSha256);
    expect(Number(row.size_total)).toBe(result.manifest.files.reduce((sum, file) => sum + file.sizeBytes, 0));
    expect(Number(row.verify_ok)).toBe(1);
    expect(row.actor).toBe("actor-1");
    expect(row.on_behalf_of).toBe("human:owner");
    expect(row.recorded_by).toBe("actor-1");
    expect(row.delegation_ref).toBe("delegation-1");
    expect(row.created_at).toBe("2026-02-03T04:05:06.000Z");
  });

  it("05 createBackup 失败时清掉 .building 临时目录不留垃圾", async () => {
    const dir = tempDir("sf-v3-wb-k3-cleanup-");
    const sourceDir = path.join(dir, "sources");
    mkdirSync(sourceDir, { recursive: true });
    const badSource = path.join(sourceDir, "control.sqlite");
    writeFileSync(badSource, "this is not a sqlite database", "utf8");
    const destDir = path.join(dir, "backups");

    const service = new BackupRestoreService({ now: () => new Date("2026-02-03T04:05:06.000Z") });
    await expect(
      service.createBackup({
        sources: [{ kind: "control", path: badSource }],
        destDir,
        actor: "a",
        onBehalfOf: "human:owner",
        delegationRef: "ref",
      }),
    ).rejects.toMatchObject({ code: "SNAPSHOT_FAILED" });
    expect(readdirSync(destDir).filter((name) => name.startsWith(".building-"))).toEqual([]);
    expect(readdirSync(destDir)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 2. verifyBackup: 篡改变异自证 / 路径逃逸
// ---------------------------------------------------------------------------

describe("BackupRestoreService.verifyBackup — 完整性校验与变异自证", () => {
  it("06 完整备份 verifyBackup 为 ok；篡改快照任意 1 字节后 ok=false 且报 sha256 不符", async () => {
    const fx = await makeFixture(3);
    expect(fx.service.verifyBackup(fx.result.backupDir).ok).toBe(true);

    const snapshotPath = path.join(fx.result.backupDir, "control.sqlite");
    const bytes = readFileSync(snapshotPath);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    writeFileSync(snapshotPath, bytes);

    const res = fx.service.verifyBackup(fx.result.backupDir);
    expect(res.ok).toBe(false);
    expect(res.mismatches.some((item) => item.startsWith("sha256_mismatch:control"))).toBe(true);
  });

  it("07 verifyBackup 拒绝 manifest relativeName 的 ../ 与绝对路径/盘符逃逸写法", async () => {
    const fx = await makeFixture(2);
    const manifest = readManifest(fx.result.backupDir);
    const badNames = ["../evil.sqlite", "..\\evil.sqlite", "C:\\evil.sqlite", "/evil.sqlite"];
    for (const badName of badNames) {
      manifest.files[0] = { ...manifest.files[0]!, relativeName: badName };
      writeManifest(fx.result.backupDir, manifest);
      const res = fx.service.verifyBackup(fx.result.backupDir);
      expect(res.ok).toBe(false);
      expect(res.mismatches.some((item) => item.startsWith("relative_name_unsafe"))).toBe(true);
    }
  });

  it("08 verifyBackup 发现 user_version 与 tableCounts 被改过（哈希修好也照样红）", async () => {
    const fx = await makeFixture(3);
    const snapshotPath = path.join(fx.result.backupDir, "control.sqlite");
    const db = new DatabaseSync(snapshotPath);
    db.exec("PRAGMA user_version = 999");
    db.close();
    refreshEntry(fx.result.backupDir, "control");
    const versionRes = fx.service.verifyBackup(fx.result.backupDir);
    expect(versionRes.ok).toBe(false);
    expect(versionRes.mismatches.some((item) => item.startsWith("user_version_mismatch:control"))).toBe(true);

    const fx2 = await makeFixture(3);
    const manifest2 = readManifest(fx2.result.backupDir);
    manifest2.files[0] = { ...manifest2.files[0]!, tableCounts: { notes: 999 } };
    writeManifest(fx2.result.backupDir, manifest2);
    const countsRes = fx2.service.verifyBackup(fx2.result.backupDir);
    expect(countsRes.ok).toBe(false);
    expect(countsRes.mismatches.some((item) => item.startsWith("table_counts_mismatch:control"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. restoreToSandbox: 非空拒写 / 三判据 / 行数不符变红 / 损坏变红 / 回放
// ---------------------------------------------------------------------------

describe("BackupRestoreService.restoreToSandbox — 隔离恢复三判据", () => {
  it("09 targetDir 已存在且非空时拒绝恢复且原文件字节不变", async () => {
    const fx = await makeFixture(2);
    const target = path.join(fx.dir, "target-nonempty");
    mkdirSync(target, { recursive: true });
    const sentinel = path.join(target, "keep-me.txt");
    writeFileSync(sentinel, "do not touch", "utf8");

    const res = await fx.service.restoreToSandbox(fx.result.backupDir, target);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("TARGET_DIR_NOT_EMPTY");
    expect(readFileSync(sentinel, "utf8")).toBe("do not touch");
    expect(readdirSync(target)).toEqual(["keep-me.txt"]);
  });

  it("10 全新沙箱目录恢复三判据全过（integrity ok / 外键 0 / 行数逐一相等）", async () => {
    const fx = await makeFixture(3);
    const target = path.join(fx.dir, "sandbox-restore");
    const res = await fx.service.restoreToSandbox(fx.result.backupDir, target);

    expect(res.ok).toBe(true);
    expect(res.replayed).toBe(false);
    expect(res.checks).toHaveLength(3);
    for (const check of res.checks) {
      expect(check.integrityOk).toBe(true);
      expect(check.fkViolations).toBe(0);
      expect(check.rowCountsMatch).toBe(true);
      expect(check.detail).toBeUndefined();
    }
    for (const entry of fx.result.manifest.files) {
      expect(existsSync(path.join(target, entry.relativeName))).toBe(true);
    }
    const db = new DatabaseSync(path.join(target, "control.sqlite"), { readOnly: true });
    try {
      const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(String(mode.journal_mode).toLowerCase()).toBe("wal");
      const count = db.prepare("SELECT COUNT(*) AS c FROM notes").get() as { c: number };
      expect(Number(count.c)).toBe(3);
    } finally {
      db.close();
    }
  });

  it("11 verifyBackup 不通过的备份 restoreToSandbox 直接拒绝（VERIFY_FAILED）", async () => {
    const fx = await makeFixture(2);
    const snapshotPath = path.join(fx.result.backupDir, "control.sqlite");
    const bytes = readFileSync(snapshotPath);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    writeFileSync(snapshotPath, bytes);

    const target = path.join(fx.dir, "sandbox-verify-fail");
    const res = await fx.service.restoreToSandbox(fx.result.backupDir, target);
    expect(res.ok).toBe(false);
    expect(res.code).toBe("VERIFY_FAILED");
    expect(existsSync(target)).toBe(false);
  });

  it("12 删掉快照 1 行并重算哈希后：verify 仍红，恢复行数判据 rowCountsMatch=false", async () => {
    const fx = await makeFixture(3);
    const snapshotPath = path.join(fx.result.backupDir, "control.sqlite");
    const db = new DatabaseSync(snapshotPath);
    db.exec("DELETE FROM notes WHERE id = 1");
    db.close();
    const entry = refreshEntry(fx.result.backupDir, "control");

    const evaluator = evaluateRestoreFile(snapshotPath, entry);
    expect(evaluator.integrityOk).toBe(true);
    expect(evaluator.fkViolations).toBe(0);
    expect(evaluator.rowCountsMatch).toBe(false);
    expect(evaluator.detail ?? "").toContain("行数不符");

    const res = fx.service.verifyBackup(fx.result.backupDir);
    expect(res.ok).toBe(false);
    expect(res.mismatches.some((item) => item.startsWith("table_counts_mismatch:control"))).toBe(true);
    const sandbox = await fx.service.restoreToSandbox(fx.result.backupDir, path.join(fx.dir, "sandbox-row-count"));
    expect(sandbox.ok).toBe(false);
  });

  it("13 快照被外部破坏到 integrity_check 失败时 evaluate 与 restore 都报 ok=false", async () => {
    const fx = await makeFixture(2);
    const snapshotPath = path.join(fx.result.backupDir, "control.sqlite");
    const bytes = readFileSync(snapshotPath);
    for (let i = 100; i < Math.min(bytes.length, 200); i += 1) bytes[i] = 0xff;
    writeFileSync(snapshotPath, bytes);
    const entry = refreshEntry(fx.result.backupDir, "control");

    const evaluator = evaluateRestoreFile(snapshotPath, entry);
    expect(evaluator.integrityOk).toBe(false);

    const res = await fx.service.restoreToSandbox(fx.result.backupDir, path.join(fx.dir, "sandbox-corrupt"));
    expect(res.ok).toBe(false);
  });

  it("14 replayMigrations 回调正常重放后再次 integrity_check 与 foreign_key_check 仍健康", async () => {
    const fx = await makeFixture(2);
    const target = path.join(fx.dir, "sandbox-replay-ok");
    let calls = 0;
    const res = await fx.service.restoreToSandbox(fx.result.backupDir, target, {
      replayMigrations: (sqlitePath, kind) => {
        calls += 1;
        expect(["control", "memory", "corpus"]).toContain(kind);
        const db = new DatabaseSync(sqlitePath);
        db.exec("CREATE TABLE IF NOT EXISTS migration_log (id INTEGER PRIMARY KEY, note TEXT);");
        db.exec("INSERT INTO migration_log (note) VALUES ('replayed');");
        db.exec("PRAGMA user_version = 123;");
        db.close();
      },
    });
    expect(calls).toBe(3);
    expect(res.replayed).toBe(true);
    expect(res.ok).toBe(true);
    for (const check of res.checks) {
      expect(check.integrityOk).toBe(true);
      expect(check.fkViolations).toBe(0);
      expect(check.rowCountsMatch).toBe(true);
    }
  });

  it("15 replayMigrations 留下外键违规时，重放后的 foreign_key_check 会把它抓红", async () => {
    const fx = await makeFixture(2);
    const target = path.join(fx.dir, "sandbox-replay-bad");
    const res = await fx.service.restoreToSandbox(fx.result.backupDir, target, {
      replayMigrations: (sqlitePath) => {
        const db = new DatabaseSync(sqlitePath);
        db.exec("PRAGMA foreign_keys = OFF;");
        db.exec("CREATE TABLE bad_child (child_id INTEGER PRIMARY KEY, note_id INTEGER REFERENCES notes(id));");
        db.exec("INSERT INTO bad_child (child_id, note_id) VALUES (1, 99999);");
        db.close();
      },
    });
    expect(res.replayed).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.checks.some((check) => check.fkViolations > 0)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. pruneBackups
// ---------------------------------------------------------------------------

describe("BackupRestoreService.pruneBackups — 只删合法过期备份", () => {
  it("16 按 createdAt 倒序保留 keepLast 个，跳过无 manifest / tag 不符的目录和 root 外同名目录", async () => {
    const outer = tempDir("sf-v3-wb-k3-prune-");
    const root = path.join(outer, "backup-root");
    mkdirSync(root, { recursive: true });
    const sources = seedSourceSet(path.join(outer, "sources"), 1);

    let tick = Date.parse("2026-01-01T00:00:00.000Z");
    const service = new BackupRestoreService({ now: () => new Date(tick) });
    const dirs: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      tick += 60_000;
      const created = await service.createBackup({
        sources,
        destDir: root,
        actor: "a",
        onBehalfOf: "human:owner",
        delegationRef: "ref",
      });
      dirs.push(created.backupDir);
    }

    const manualDir = path.join(root, "manual-folder");
    mkdirSync(manualDir, { recursive: true });
    writeFileSync(path.join(manualDir, "我的重要笔记.txt"), "用户自己的笔记", "utf8");
    const wrongTagDir = path.join(root, "wrong-tag");
    mkdirSync(wrongTagDir, { recursive: true });
    writeFileSync(path.join(wrongTagDir, "manifest.json"), JSON.stringify({ formatTag: "not-a-backup", createdAt: "2020-01-01T00:00:00.000Z" }), "utf8");
    const nestedDir = path.join(root, "parent", "child");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(path.join(nestedDir, "manifest.json"), JSON.stringify({ formatTag: "sf-backup-v1", createdAt: "2020-01-01T00:00:00.000Z" }), "utf8");

    const outside = path.join(outer, "outside-same-name");
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(outside, "manifest.json"), JSON.stringify({ formatTag: "sf-backup-v1", createdAt: "2020-01-01T00:00:00.000Z" }), "utf8");

    const result = service.pruneBackups(root, 2);
    expect(result.ok).toBe(true);
    expect(result.kept).toHaveLength(2);
    expect(result.deleted).toHaveLength(2);
    expect(new Set(result.kept)).toEqual(new Set([dirs[2], dirs[3]]));
    expect(new Set(result.deleted)).toEqual(new Set([dirs[0], dirs[1]]));
    expect(existsSync(dirs[0]!)).toBe(false);
    expect(existsSync(dirs[1]!)).toBe(false);
    expect(existsSync(dirs[2]!)).toBe(true);
    expect(existsSync(dirs[3]!)).toBe(true);
    expect(readFileSync(path.join(manualDir, "我的重要笔记.txt"), "utf8")).toBe("用户自己的笔记");
    expect(existsSync(wrongTagDir)).toBe(true);
    expect(existsSync(nestedDir)).toBe(true);
    expect(existsSync(outside)).toBe(true);
    expect(result.skipped.some((item) => item.includes("manual-folder"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5. PathGovernanceService
// ---------------------------------------------------------------------------

describe("PathGovernanceService — 外部根登记与路径防逃逸", () => {
  it("17 登记根目录规范化、重复幂等、列出与启停生效", () => {
    const db = openGovernanceDb();
    defer(() => db.close());
    const service = govService(db);
    const root = newTempRoot();
    const record = service.registerRoot({
      rootId: "root-backup-1",
      path: root,
      label: "备份目标根",
      purpose: "backup",
      actor: "owner",
    });
    expect(record.rootId).toBe("root-backup-1");
    expect(record.canonicalPath.toLowerCase()).toBe(path.resolve(root).toLowerCase());
    expect(record.enabled).toBe(true);
    expect(record.readOnly).toBe(false);

    const again = service.registerRoot({
      rootId: "root-backup-1-alias",
      path: root.toUpperCase(),
      label: "重复",
      purpose: "backup",
      actor: "owner",
    });
    expect(again.rootId).toBe("root-backup-1");
    expect(service.listRoots()).toHaveLength(1);
    expect(service.listRoots("backup")).toHaveLength(1);
    expect(service.listRoots("vault")).toHaveLength(0);

    expect(service.setRootEnabled("root-backup-1", false)).toBe(true);
    expect(service.getRoot("root-backup-1")!.enabled).toBe(false);
    const blocked = service.resolveWithinRoot("root-backup-1", "a.txt");
    expect(blocked.ok).toBe(false);
    expect(blocked.code).toBe("ROOT_DISABLED");
    expect(service.setRootEnabled("root-backup-1", true)).toBe(true);
    expect(service.resolveWithinRoot("root-backup-1", "a.txt").ok).toBe(true);
  });

  it("18 拒绝 ../ 穿越、绝对路径与 root-evil 兄弟前缀欺骗", () => {
    const db = openGovernanceDb();
    defer(() => db.close());
    const service = govService(db);
    const root = newTempRoot();
    const sibling = path.join(path.dirname(root), `${path.basename(root)}-evil`);
    mkdirSync(sibling, { recursive: true });
    writeFileSync(path.join(sibling, "secret.txt"), "secret", "utf8");
    service.registerRoot({ rootId: "r-escape", path: root, label: "root", purpose: "artifact", actor: "owner" });

    expect(service.resolveWithinRoot("r-escape", "../escape.txt").code).toBe("PATH_ESCAPE");
    expect(service.resolveWithinRoot("r-escape", "..\\escape.txt").code).toBe("PATH_ESCAPE");
    expect(service.resolveWithinRoot("r-escape", `..\\${path.basename(sibling)}\\secret.txt`).code).toBe("PATH_ESCAPE");
    expect(service.resolveWithinRoot("r-escape", "C:\\Windows\\System32\\cmd.exe").code).toBe("PATH_ESCAPE");
    expect(service.resolveWithinRoot("r-escape", "sub/ok.txt").ok).toBe(true);

    // 直接验前缀边界函数：root-evil 不是 root 的子路径
    expect(isPathWithinRoot(root, sibling)).toBe(false);
    expect(isPathWithin(root, path.join(root, "a.txt"))).toBe(true);
    expect(isPathWithin("C:\\data\\root", "C:\\data\\root-evil\\x")).toBe(false);
    expect(isPathWithin("C:\\data\\root", "C:\\data\\root\\x")).toBe(true);
  });

  it("19 Windows 目录联接（junction）指向根外时 resolveWithinRoot 返回 SYMLINK_ESCAPE", () => {
    const db = openGovernanceDb();
    defer(() => db.close());
    const service = govService(db);
    const root = newTempRoot();
    const outside = newTempRoot("sf-v3-wb-k3-outside-");
    writeFileSync(path.join(outside, "secret.txt"), "outside secret", "utf8");
    let linked = false;
    try {
      symlinkSync(outside, path.join(root, "link-out"), "junction");
      linked = true;
    } catch (err) {
      // 若系统权限不允许建目录联接，则本用例如实注明并跳过链接断言（不算通过逃逸结论）
      console.warn(`junction 创建被系统拒绝，注明：${(err as Error).message}`);
    }
    if (!linked) {
      expect(linked).toBe(false);
      return;
    }
    service.registerRoot({ rootId: "r-link", path: root, label: "root", purpose: "artifact", actor: "owner" });
    const viaExisting = service.resolveWithinRoot("r-link", "link-out\\secret.txt");
    expect(viaExisting.ok).toBe(false);
    expect(viaExisting.code).toBe("SYMLINK_ESCAPE");
    const viaChild = service.resolveWithinRoot("r-link", "link-out\\no-such-child.txt");
    expect(viaChild.ok).toBe(false);
    expect(viaChild.code).toBe("SYMLINK_ESCAPE");
  });

  it("20 read_only 根拒绝写意图；拒绝登记 C:\\Windows、盘根与生产数据根；mustExist 缺失报 PATH_NOT_FOUND", () => {
    const db = openGovernanceDb();
    defer(() => db.close());
    const service = govService(db);
    const root = newTempRoot();
    service.registerRoot({ rootId: "r-ro", path: root, label: "只读根", purpose: "vault", readOnly: true, actor: "owner" });
    expect(service.resolveWithinRoot("r-ro", "a.txt", { intent: "read" }).ok).toBe(true);
    expect(service.resolveWithinRoot("r-ro", "a.txt", { intent: "write" }).code).toBe("ROOT_READ_ONLY");
    expect(service.resolveWithinRoot("r-ro", "missing.txt", { mustExist: true }).code).toBe("PATH_NOT_FOUND");
    expect(service.resolveWithinRoot("no-such-root", "a.txt").code).toBe("ROOT_DISABLED");
    expect(service.resolveWithinRoot("r-ro", "a\0b").code).toBe("INVALID_PATH");

    const prevDshHome = process.env.DSH_HOME;
    const isolatedHomeParent = tempDir("sf-prod-guard-home-");
    process.env.DSH_HOME = path.join(isolatedHomeParent, "home");
    try {
      for (const bad of ["C:\\Windows", "C:\\Windows\\System32", "C:\\", path.join(isolatedHomeParent, ".dsh-data")]) {
        expectSyncCode(
          () => service.registerRoot({ rootId: `bad-${bad}`, path: bad, label: "bad", purpose: "other", actor: "owner" }),
          "ROOT_PROTECTED",
        );
      }
    } finally {
      if (prevDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome;
    }
    expectSyncCode(
      () => service.registerRoot({ rootId: "bad-purpose", path: root, label: "x", purpose: "nonsense", actor: "owner" }),
      "INVALID_ROOT",
    );
  });
});

// ---------------------------------------------------------------------------
// 6. 迁移草案
// ---------------------------------------------------------------------------

describe("migration-handoff/wb-k3 SQL 草稿 — 在 control 正式迁移之上应用", () => {
  it("21 现有 control 迁移按序执行后套用 0060/0061 草案：表字段、索引、UNIQUE 与 PRAGMA 全通过", () => {
    const db = new DatabaseSync(":memory:");
    defer(() => db.close());
    db.exec("PRAGMA foreign_keys = ON;");
    const files = readdirSync(CONTROL_MIGRATIONS_DIR).filter((name) => name.endsWith(".sql")).sort();
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) db.exec(readFileSync(path.join(CONTROL_MIGRATIONS_DIR, file), "utf8"));
    db.exec(readFileSync(DRAFT_BACKUP_SQL, "utf8"));
    db.exec(readFileSync(DRAFT_ROOTS_SQL, "utf8"));

    const backupCols = (db.prepare("PRAGMA table_info(sf_backup_runs)").all() as Array<{ name: string }>).map((row) => row.name);
    expect(backupCols).toEqual([
      "backup_id",
      "dest_dir",
      "label",
      "status",
      "manifest_sha256",
      "size_total",
      "verify_ok",
      "actor",
      "on_behalf_of",
      "recorded_by",
      "delegation_ref",
      "created_at",
    ]);
    const rootCols = (db.prepare("PRAGMA table_info(sf_external_roots)").all() as Array<{ name: string }>).map((row) => row.name);
    expect(rootCols).toEqual([
      "root_id",
      "canonical_path",
      "label",
      "purpose",
      "read_only",
      "enabled",
      "created_by",
      "created_at",
    ]);
    const backupIndexes = (db.prepare("PRAGMA index_list('sf_backup_runs')").all() as Array<{ name: string }>).map((row) => row.name);
    expect(backupIndexes).toContain("idx_sf_backup_runs_created_at");
    expect(backupIndexes).toContain("idx_sf_backup_runs_status");
    const rootIndexes = (db.prepare("PRAGMA index_list('sf_external_roots')").all() as Array<{ name: string; unique: number }>);
    expect(rootIndexes.some((row) => row.name === "idx_sf_external_roots_purpose_enabled")).toBe(true);
    expect(rootIndexes.some((row) => Number(row.unique) === 1)).toBe(true);
    const rootSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='sf_external_roots'").get() as { sql: string }).sql;
    expect(rootSql).toContain("UNIQUE");

    const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check: string };
    expect(integrity.integrity_check).toBe("ok");
    expect(db.prepare("PRAGMA foreign_key_check").all().length).toBe(0);

    // UNIQUE(canonical_path, purpose) 真的生效
    db.exec(
      "INSERT INTO sf_external_roots (root_id, canonical_path, label, purpose, read_only, enabled, created_by, created_at) VALUES ('r1', 'C:/demo-root', '演示根', 'backup', 0, 1, 'owner', '2026-01-01T00:00:00.000Z')",
    );
    expect(() =>
      db.exec(
        "INSERT INTO sf_external_roots (root_id, canonical_path, label, purpose, read_only, enabled, created_by, created_at) VALUES ('r2', 'C:/demo-root', '重复', 'backup', 0, 1, 'owner', '2026-01-01T00:00:00.000Z')",
      ),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// 7. 路由
// ---------------------------------------------------------------------------

describe("createBackupRestoreRouter — 纯函数路由", () => {
  it("22 非 isOwner 的请求全部 403；未知异常 500 固定文案且不回显原始路径字符串", async () => {
    const stubBackups = {
      createBackup: async () => ({}),
      verifyBackup: () => ({ ok: true, mismatches: [] }),
      restoreToSandbox: async () => ({ ok: true, checks: [], replayed: false }),
      pruneBackups: () => ({ ok: true, kept: [], deleted: [], skipped: [] }),
    } as unknown as BackupRestoreService;
    const stubPaths = {
      listRoots: () => [],
      registerRoot: () => ({}),
      setRootEnabled: () => true,
      resolveWithinRoot: () => ({ ok: true, resolvedPath: "" }),
    } as unknown as PathGovernanceService;
    const router = createBackupRestoreRouter({ backups: stubBackups, paths: stubPaths });
    const posts = [
      "/roots",
      "/roots/register",
      "/roots/set-enabled",
      "/paths/resolve",
      "/backups",
      "/backups/create",
      "/backups/verify",
      "/backups/restore-sandbox",
      "/backups/prune",
    ];
    for (const suffix of posts) {
      const res = await router({ method: "POST", path: `${BACKUP_RESTORE_ROUTE_PREFIX}${suffix}`, isOwner: false, body: {} });
      expect(res.status).toBe(403);
      expect(res.body.ok).toBe(false);
      expect(res.body.error?.code).toBe("OWNER_REQUIRED");
    }
    const getRes = await router({ method: "GET", path: `${BACKUP_RESTORE_ROUTE_PREFIX}/roots`, isOwner: false });
    expect(getRes.status).toBe(403);

    const leaky = {
      ...stubBackups,
      verifyBackup: () => {
        throw new Error("C:\\Windows\\System32\\top-secret-path 的秘密");
      },
    } as unknown as BackupRestoreService;
    const leakyRouter = createBackupRestoreRouter({ backups: leaky, paths: stubPaths });
    const unknown = await leakyRouter({
      method: "POST",
      path: `${BACKUP_RESTORE_ROUTE_PREFIX}/backups/verify`,
      isOwner: true,
      body: { backupDir: "any" },
    });
    expect(unknown.status).toBe(500);
    expect(unknown.body.ok).toBe(false);
    expect(unknown.body.error?.message).toBe("存储服务暂时不可用，请稍后重试");
    expect(JSON.stringify(unknown.body)).not.toContain("secret");
    expect(JSON.stringify(unknown.body)).not.toContain("Windows");
  });

  it("23 restore-sandbox 的 targetDir 只接受 purpose=backup 已启用根目录或 allowRoots，拒绝系统目录", async () => {
    const fx = await makeFixture(2);
    const db = openGovernanceDb();
    defer(() => db.close());
    const paths = govService(db);
    const backupRoot = newTempRoot("sf-v3-wb-k3-backuproot-");
    paths.registerRoot({ rootId: "bk-root", path: backupRoot, label: "备份根", purpose: "backup", actor: "owner" });
    const router = createBackupRestoreRouter({ backups: fx.service, paths });

    const okRes = await router({
      method: "POST",
      path: `${BACKUP_RESTORE_ROUTE_PREFIX}/backups/restore-sandbox`,
      isOwner: true,
      body: { backupDir: fx.result.backupDir, targetDir: path.join(backupRoot, "restore-1") },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body.ok).toBe(true);

    const prevDshHome23 = process.env.DSH_HOME;
    const isolatedHomeParent23 = tempDir("sf-prod-guard-restore-");
    process.env.DSH_HOME = path.join(isolatedHomeParent23, "home");
    try {
      for (const badTarget of ["C:\\Windows\\System32\\restore-1", path.join(isolatedHomeParent23, ".dsh-data", "restore-1"), path.join(fx.dir, "unregistered-target")]) {
        const res = await router({
          method: "POST",
          path: `${BACKUP_RESTORE_ROUTE_PREFIX}/backups/restore-sandbox`,
          isOwner: true,
          body: { backupDir: fx.result.backupDir, targetDir: badTarget },
        });
        expect(res.status).toBe(403);
        expect(res.body.error?.code).toBe("TARGET_DIR_FORBIDDEN");
      }
    } finally {
      if (prevDshHome23 === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = prevDshHome23;
    }

    const allowDir = newTempRoot("sf-v3-wb-k3-allowroot-");
    const allowRouter = createBackupRestoreRouter({ backups: fx.service, paths, allowRoots: [allowDir] });
    const allowRes = await allowRouter({
      method: "POST",
      path: `${BACKUP_RESTORE_ROUTE_PREFIX}/backups/restore-sandbox`,
      isOwner: true,
      body: { backupDir: fx.result.backupDir, targetDir: path.join(allowDir, "restore-2") },
    });
    expect(allowRes.status).toBe(200);
    expect(allowRes.body.data.ok).toBe(true);
  });

  it("24 路由的 roots 列表、注册、路径解析、verify 与 create 走统一信封", async () => {
    const fx = await makeFixture(2);
    const db = openGovernanceDb();
    defer(() => db.close());
    const paths = govService(db);
    const router = createBackupRestoreRouter({ backups: fx.service, paths });

    const roots0 = await router({ method: "GET", path: `${BACKUP_RESTORE_ROUTE_PREFIX}/roots`, isOwner: true });
    expect(roots0.status).toBe(200);
    expect(roots0.body.ok).toBe(true);
    expect((roots0.body.data as { roots: unknown[] }).roots).toEqual([]);

    const reg = await router({
      method: "POST",
      path: `${BACKUP_RESTORE_ROUTE_PREFIX}/roots`,
      isOwner: true,
      body: { rootId: "r-route", path: fx.dir, label: "路由根", purpose: "artifact", actor: "owner" },
    });
    expect(reg.status).toBe(200);
    expect((reg.body.data as { rootId: string }).rootId).toBe("r-route");
    expect((reg.body.error ?? null)).toBeNull();

    const resolved = await router({
      method: "POST",
      path: `${BACKUP_RESTORE_ROUTE_PREFIX}/paths/resolve`,
      isOwner: true,
      body: { rootId: "r-route", relativePath: "x.txt", intent: "read" },
    });
    expect(resolved.status).toBe(200);
    expect((resolved.body.data as { ok: boolean }).ok).toBe(true);

    const verified = await router({
      method: "POST",
      path: `${BACKUP_RESTORE_ROUTE_PREFIX}/backups/verify`,
      isOwner: true,
      body: { backupDir: fx.result.backupDir },
    });
    expect(verified.status).toBe(200);
    expect((verified.body.data as { ok: boolean }).ok).toBe(true);

    const created = await router({
      method: "POST",
      path: `${BACKUP_RESTORE_ROUTE_PREFIX}/backups`,
      isOwner: true,
      body: {
        sources: fx.sources,
        destDir: path.join(fx.dir, "router-backups"),
        actor: "actor-route",
        onBehalfOf: "human:owner",
        delegationRef: "delegation-route",
      },
    });
    expect(created.status).toBe(200);
    expect(created.body.ok).toBe(true);
    expect((created.body.data as { backupId: string }).backupId).toBeTruthy();

    const missing = await router({ method: "GET", path: `${BACKUP_RESTORE_ROUTE_PREFIX}/no-such-route`, isOwner: true });
    expect(missing.status).toBe(404);
  });
});
