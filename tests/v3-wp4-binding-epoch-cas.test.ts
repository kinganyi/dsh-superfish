/**
 * P0-09 O6（盲审橙 O6）`binding_epoch` 与 `setMembershipRuntimeNode` CAS：
 * 初始 0 → 连续改运行位置 1、2 → 过期 expectedBindingEpoch / 旧 expectedRuntimeNodeId
 * 的第二次写入被拒且数据库保持第一次写入的值不被覆盖。
 */
import { mkdtempSync, readFileSync, rmSync , existsSync} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations, loadMigrations, verifyMigrations } from "../src/storage/migrator.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

interface Env {
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
  readonly membershipId: string;
  readonly nodeA: string;
  readonly nodeB: string;
}

function makeEnv(tag: string): Env {
  const dir = mkdtempSync(join(tmpdir(), "sf-v3-wp4-binding-epoch-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanup.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const project = engine.createProject({ key: `be-${tag}`, name: `binding_epoch 测试项目 ${tag}`, type: "code" }, "owner");
  if (!project.ok) throw new Error(project.message);
  const bot = engine.createBot({ name: `binding_epoch 测试 BOT ${tag}` }, "owner");
  if (!bot.ok) throw new Error(bot.message);
  const sess = engine.upsertSession({
    host: "dsh", sessionId: `host-binding-epoch-${tag}`, botId: bot.data.botId,
    projectId: project.data.projectId, title: `binding_epoch 会话 ${tag}`,
  });
  if (!sess.ok) throw new Error(sess.message);
  const membership = engine.assignProjectRole({
    projectKey: project.data.key, botId: bot.data.botId, role: "worker",
    sessionTitle: sess.data.title ?? `binding_epoch 会话 ${tag}`,
    sessionUid: sess.data.sessionUid, assignedBy: "owner",
  });
  if (!membership.ok) throw new Error(membership.message);
  const nodeA = engine.createRuntimeNode({ name: `binding_epoch 驻点 A ${tag}`, host: "100.64.9.11", sshUser: "owner" }, "owner");
  const nodeB = engine.createRuntimeNode({ name: `binding_epoch 驻点 B ${tag}`, host: "100.64.9.12", sshUser: "owner" }, "owner");
  if (!nodeA.ok || !nodeB.ok) throw new Error("createRuntimeNode failed");
  return {
    storage, engine,
    membershipId: membership.data.membershipId,
    nodeA: nodeA.data.nodeId,
    nodeB: nodeB.data.nodeId,
  };
}

function epochOf(storage: SqliteStorage, membershipId: string): number {
  const row = storage.controlDb
    .prepare("SELECT COALESCE(binding_epoch, 0) AS binding_epoch FROM sf_project_memberships WHERE membership_id = ?")
    .get(membershipId);
  return Number(row?.binding_epoch ?? 0);
}

describe("P0-09 O6 binding_epoch CAS", () => {
  it("初始 binding_epoch=0，连续改运行位置递增为 1、2 并返回 bindingEpoch", () => {
    const env = makeEnv("main");
    // Formal migration 0055 already adds the column on fresh DBs; drop it to simulate a pre-0055 legacy DB
    // and prove ensureBindingEpochColumn() still backfills it correctly and idempotently.
    env.storage.controlDb.exec("ALTER TABLE sf_project_memberships DROP COLUMN binding_epoch");
    const colsBefore = env.storage.controlDb.prepare("PRAGMA table_info(sf_project_memberships)").all()
      .map((r) => String((r as Record<string, unknown>).name));
    expect(colsBefore).not.toContain("binding_epoch");
    const stationStore = (env.storage as unknown as { m5Stations: { ensureBindingEpochColumn(): void } }).m5Stations;
    stationStore.ensureBindingEpochColumn();
    stationStore.ensureBindingEpochColumn(); // repeat call must be a safe no-op
    const colsAfter = env.storage.controlDb.prepare("PRAGMA table_info(sf_project_memberships)").all()
      .map((r) => String((r as Record<string, unknown>).name)).filter((n) => n === "binding_epoch");
    expect(colsAfter).toEqual(["binding_epoch"]);
    expect(epochOf(env.storage, env.membershipId)).toBe(0);

    const r1 = env.engine.setMembershipRuntimeNode(env.membershipId, env.nodeA, "owner");
    expect(r1.ok, JSON.stringify(r1)).toBe(true);
    if (r1.ok) expect(r1.data.bindingEpoch).toBe(1);
    expect(epochOf(env.storage, env.membershipId)).toBe(1);
    expect(env.storage.getProjectMembership(env.membershipId)?.runtimeNodeId).toBe(env.nodeA);

    const r2 = env.engine.setMembershipRuntimeNode(env.membershipId, env.nodeB, "owner");
    expect(r2.ok, JSON.stringify(r2)).toBe(true);
    if (r2.ok) expect(r2.data.bindingEpoch).toBe(2);
    expect(epochOf(env.storage, env.membershipId)).toBe(2);
    expect(env.storage.getProjectMembership(env.membershipId)?.runtimeNodeId).toBe(env.nodeB);
  });

  it("过期 expectedBindingEpoch:1 与旧 expectedRuntimeNodeId 的第二次写入被拒，数据库保持第一次写入的值", () => {
    const env = makeEnv("conflict");
    env.engine.setMembershipRuntimeNode(env.membershipId, env.nodeA, "owner");
    env.engine.setMembershipRuntimeNode(env.membershipId, env.nodeB, "owner");
    expect(epochOf(env.storage, env.membershipId)).toBe(2);

    const staleEpoch = env.engine.setMembershipRuntimeNode(env.membershipId, env.nodeA, "owner", { expectedBindingEpoch: 1 });
    expect(staleEpoch.ok).toBe(false);
    if (!staleEpoch.ok) expect(staleEpoch.code).toBe("BINDING_EPOCH_CONFLICT");
    expect(epochOf(env.storage, env.membershipId)).toBe(2);
    expect(env.storage.getProjectMembership(env.membershipId)?.runtimeNodeId).toBe(env.nodeB);

    const staleNode = env.engine.setMembershipRuntimeNode(env.membershipId, env.nodeA, "owner", { expectedRuntimeNodeId: env.nodeA });
    expect(staleNode.ok).toBe(false);
    if (!staleNode.ok) expect(staleNode.code).toBe("RUNTIME_NODE_CONFLICT");
    expect(epochOf(env.storage, env.membershipId)).toBe(2);
    expect(env.storage.getProjectMembership(env.membershipId)?.runtimeNodeId).toBe(env.nodeB);

    // 正确 expected 才放行，并继续递增。
    const good = env.engine.setMembershipRuntimeNode(env.membershipId, env.nodeA, "owner", { expectedBindingEpoch: 2, expectedRuntimeNodeId: env.nodeB });
    expect(good.ok, JSON.stringify(good)).toBe(true);
    if (good.ok) expect(good.data.bindingEpoch).toBe(3);
    expect(epochOf(env.storage, env.membershipId)).toBe(3);

    // 并发第二次写入（两个调用都拿着同一 expected 3）：第一个成功，第二个必须冲突且不覆盖。
    const first = env.engine.setMembershipRuntimeNode(env.membershipId, env.nodeB, "owner", { expectedBindingEpoch: 3 });
    expect(first.ok).toBe(true);
    const second = env.engine.setMembershipRuntimeNode(env.membershipId, env.nodeA, "owner", { expectedBindingEpoch: 3 });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe("BINDING_EPOCH_CONFLICT");
    expect(epochOf(env.storage, env.membershipId)).toBe(4);
    expect(env.storage.getProjectMembership(env.membershipId)?.runtimeNodeId).toBe(env.nodeB);
  });

  it("SQL 草案可在全新 control 库上应用并出现 binding_epoch 列（默认 0）", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-v3-wp4-binding-epoch-sql-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }));
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    cleanup.push(() => storage.close());
    // Draft was promoted to formal migration 0055; prefer formal SQL file with draft fallback for branch isolation.
    const formalPath = join(process.cwd(), "src", "storage", "migrations", "control", "0055_v70_binding_epoch.sql");
    const draftPath = join(process.cwd(), "migration-handoff", "p0-redact-r2", "0001_binding_epoch.sql.draft");
    const sqlSource = existsSync(formalPath) ? formalPath : draftPath;
    expect(existsSync(sqlSource)).toBe(true);
    const draft = readFileSync(sqlSource, "utf8");
    expect(draft).toContain("ALTER TABLE sf_project_memberships ADD COLUMN binding_epoch INTEGER NOT NULL DEFAULT 0");
    // Simulate pre-migration column state since fresh SqliteStorage.open may already run 0055
    storage.controlDb.exec("ALTER TABLE sf_project_memberships DROP COLUMN binding_epoch");
    storage.controlDb.exec(draft);
    const cols = storage.controlDb.prepare("PRAGMA table_info(sf_project_memberships)").all()
      .map((r) => String((r as Record<string, unknown>).name));
    expect(cols).toContain("binding_epoch");
    const def = storage.controlDb.prepare("SELECT dflt_value FROM pragma_table_info('sf_project_memberships') WHERE name = 'binding_epoch'").get();
    expect(String(def?.dflt_value ?? "")).toBe("0");
  });

  it("0055 迁移与运行时自动补列顺序 A：已存在 binding_epoch 列（无 55 账本）时 ensureMigrations 幂等跳过并补记 55 行", () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-v3-wp4-binding-epoch-order-a-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }));
    const db = openSqlite(join(dir, "control.sqlite"));
    cleanup.push(() => { try { db.close(); } catch { /* closed */ } });
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA foreign_keys = ON;");
    const migs = loadMigrations("control");
    const before55 = migs.filter((m) => m.version < 55);
    for (const m of before55) {
      db.exec(m.sql);
      db.prepare("INSERT INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(m.version, m.name, m.checksum, new Date().toISOString());
    }
    db.exec("PRAGMA user_version = 54");
    // 模拟运行时 ensureBindingEpochColumn()/ensureLeaseFenceSchema() 已自动补列但没写 55 号账本。
    db.exec("ALTER TABLE sf_project_memberships ADD COLUMN binding_epoch INTEGER NOT NULL DEFAULT 0 CHECK (typeof(binding_epoch) = 'integer' AND binding_epoch >= 0)");
    // 以前这里会抛 ERR_SQLITE_ERROR: duplicate column name: binding_epoch
    const remainingFrom55 = migs.filter((m) => m.version >= 55);
    expect(ensureMigrations(db, "control")).toEqual({ applied: remainingFrom55.length, version: migs[migs.length - 1]!.version });
    const mig55 = migs.find((m) => m.version === 55)!;
    const row = db.prepare("SELECT version, name, checksum FROM sf_migrations WHERE version = 55").get() as
      | { version: number; name: string; checksum: string }
      | undefined;
    expect(row?.version).toBe(55);
    expect(row?.name).toBe(mig55.name);
    expect(row?.checksum).toBe(mig55.checksum);
    expect(verifyMigrations(db, "control").ok).toBe(true);
    expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: migs[migs.length - 1]!.version });
  });
});
