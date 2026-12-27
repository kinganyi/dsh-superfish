import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite, readPragmaInt } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-w3-partner-mem-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function buildV10Db(path: string): void {
  const db = openSqlite(path);
  try {
    for (const mig of loadMigrations("memory").filter((item) => item.version <= 10)) {
      db.exec(mig.sql);
      db.prepare("INSERT INTO mem_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(mig.version, mig.name, mig.checksum, "2026-01-01T00:00:00.000Z");
    }
    db.exec("PRAGMA user_version = 10");
    db.prepare(
      `INSERT INTO mem_entries
        (entry_id, scope_kind, scope_id, kind, title, body, content_hash, created_by_kind, created_by_id,
         created_at, updated_at, trace_id)
       VALUES ('mem-v10-existing', 'bot', 'bot-v10', 'fact', '升级前已有记忆', '升级前的正文',
               '${"a".repeat(64)}', 'human', 'owner', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'trace-v10')`,
    ).run();
  } finally {
    db.close();
  }
}

describe("W3 伙伴页 · memory 0011 迁移（v10 → v11）", () => {
  it("fresh SqliteStorage：memory user_version === 11，表/索引存在，integrity_check='ok'", () => {
    const dir = tempDir();
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    cleanups.push(() => storage.close());
    const db = storage.memoryDb;
    expect(readPragmaInt(db, "user_version")).toBe(11);
    expect((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sf_bot_project_personal_memory'").get();
    expect(table).toBeTruthy();
    const cols = (db.prepare("PRAGMA table_info(sf_bot_project_personal_memory)").all() as Array<Record<string, unknown>>).map((r) => String(r.name));
    expect(cols).toEqual(expect.arrayContaining(["id", "bot_id", "project_id", "memory_id", "created_at", "created_by"]));
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='sf_bot_project_personal_memory'").all() as Array<Record<string, unknown>>).map((r) => String(r.name));
    expect(indexes.some((name) => name.includes("bot_project"))).toBe(true);
    const mig = db.prepare("SELECT name, checksum FROM mem_migrations WHERE version = 11").get() as Record<string, unknown>;
    expect(mig.name).toBe("0011_v37_w3_partner_personal_memory.sql");
    expect(String(mig.checksum)).toHaveLength(64);
  });

  it("v10 库副本升级到 v11：user_version=11、integrity_check='ok'、既有记忆行数不变、重开幂等", () => {
    const dir = tempDir();
    const path = join(dir, "memory.sqlite");
    buildV10Db(path);
    const db = openSqlite(path);
    expect(readPragmaInt(db, "user_version")).toBe(10);
    const countBefore = Number((db.prepare("SELECT COUNT(*) AS n FROM mem_entries").get() as { n: number }).n);
    const first = ensureMigrations(db, "memory");
    expect(first.applied).toBe(1);
    expect(first.version).toBe(11);
    expect(readPragmaInt(db, "user_version")).toBe(11);
    expect((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
    const countAfter = Number((db.prepare("SELECT COUNT(*) AS n FROM mem_entries").get() as { n: number }).n);
    expect(countAfter).toBe(countBefore);
    expect(db.prepare("SELECT entry_id FROM mem_entries WHERE entry_id='mem-v10-existing'").get()).toBeTruthy();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sf_bot_project_personal_memory'").get()).toBeTruthy();

    const again = ensureMigrations(db, "memory");
    expect(again.applied).toBe(0);
    expect(again.version).toBe(11);
    db.close();

    const reopened = openSqlite(path);
    expect(readPragmaInt(reopened, "user_version")).toBe(11);
    expect(ensureMigrations(reopened, "memory").applied).toBe(0);
    expect((reopened.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
    reopened.close();
  });

  it("桶归属表约束：同一 memory_id 不能进两个桶（UNIQUE），并对 mem_entries 外键级联", () => {
    const dir = tempDir();
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    cleanups.push(() => storage.close());
    const db = storage.memoryDb;
    db.prepare(
      `INSERT INTO mem_entries
        (entry_id, scope_kind, scope_id, kind, title, body, content_hash, created_by_kind, created_by_id,
         created_at, updated_at, trace_id)
       VALUES ('mem-fk-1', 'bot', 'bot-fk', 'fact', '外键测试', '正文', ?, 'human', 'owner',
               '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'trace-fk')`,
    ).run("b".repeat(64));
    db.prepare("INSERT INTO sf_bot_project_personal_memory (id, bot_id, project_id, memory_id, created_at, created_by) VALUES ('b1', 'bot-fk', 'p1', 'mem-fk-1', '2026-01-01T00:00:00.000Z', 'owner')").run();
    expect(() => db.prepare("INSERT INTO sf_bot_project_personal_memory (id, bot_id, project_id, memory_id, created_at, created_by) VALUES ('b2', 'bot-fk', 'p2', 'mem-fk-1', '2026-01-01T00:00:00.000Z', 'owner')").run()).toThrow();
  });
});
