import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isBotKind, planDynamicDelegation } from "../src/domain/bots-functions.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { loadMigrations } from "../src/storage/migrator.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

import { readdirSync } from "node:fs";
const CONTROL_SQL_FILES = readdirSync(new URL("../src/storage/migrations/control", import.meta.url)).filter((name) => /^\d+_.+\.sql$/.test(name));
const CONTROL_MIGRATION_COUNT = CONTROL_SQL_FILES.length;
const CONTROL_MAX_VERSION = Math.max(...CONTROL_SQL_FILES.map((name) => Number.parseInt(name, 10)));

const cleanup: Array<() => void> = [];

afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-bot-kind-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function openStorage(dir: string): SqliteStorage {
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanup.push(() => storage.close());
  return storage;
}

function expectOk<T>(res: { readonly ok: boolean; readonly data?: T; readonly code?: string; readonly message?: string }, label: string): T {
  if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
  return res.data as T;
}

/**
 * Build a genuine pre-0021 control DB by executing the checked-in migrations 0001..0020 and
 * writing the same checksum ledger rows the migrator writes. Then seed rows without a `kind`
 * column and reopen through SqliteStorage so migration 0021 upgrades the existing DB.
 */
function createLegacyV20ControlDb(dir: string): void {
  const dbPath = join(dir, "control.sqlite");
  const db = openSqlite(dbPath);
  try {
    db.exec("PRAGMA foreign_keys = OFF;");
    const legacyMigrations = loadMigrations("control").filter((m) => m.version <= 20);
    expect(legacyMigrations.at(-1)?.version).toBe(20);
    for (const mig of legacyMigrations) {
      db.exec(mig.sql);
      db.prepare(
        "INSERT INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)",
      ).run(mig.version, mig.name, mig.checksum, "2026-12-19T00:00:00.000Z");
    }
    db.exec("PRAGMA user_version = 20;");
    const insert = db.prepare(
      `INSERT INTO sf_bots
       (bot_id, name, scope_kind, scope_id, status, is_flagship, active_version, avoid_frozen, created_at)
       VALUES (?, ?, 'org', 'org:default', 'active', ?, 1, 0, '2026-12-19T00:00:00.000Z')`,
    );
    insert.run("bot_legacy_flagship", "Legacy Flagship", 1);
    insert.run("bot_legacy_worker", "Legacy Worker", 0);
    db.exec("PRAGMA foreign_keys = ON;");
  } finally {
    db.close();
  }
}

describe("bot kind migration (0021_v37_tool_carrier_bot.sql)", () => {
  it("upgrades a real v20 control DB: old rows become agent and flagship uniqueness stays intact", () => {
    expect(loadMigrations("control").filter((m) => m.version === 21).map((m) => m.name)).toEqual([
      "0021_v37_tool_carrier_bot.sql",
    ]);
    const dir = tempDir();
    createLegacyV20ControlDb(dir);
    const storage = openStorage(dir);
    const health = storage.getMigrationHealth();
    expect(health.control.ok).toBe(true);
    expect(health.control.version).toBe(CONTROL_MAX_VERSION);
    expect(Number(storage.controlDb.prepare("PRAGMA user_version").get()?.user_version)).toBe(CONTROL_MAX_VERSION);

    const flagship = storage.getBotDetail("bot_legacy_flagship");
    const worker = storage.getBotDetail("bot_legacy_worker");
    expect(flagship).toMatchObject({ kind: "agent", isFlagship: true, status: "active", memoryScope: null });
    expect(worker).toMatchObject({ kind: "agent", isFlagship: false, status: "active", memoryScope: null });
    expect(storage.listBots().every((b) => b.kind === "agent")).toBe(true);
    expect(storage.listBotsBrief().every((b) => b.kind === "agent")).toBe(true);

    const insertFlagship = storage.controlDb.prepare(
      `INSERT INTO sf_bots
       (bot_id, name, scope_kind, scope_id, status, is_flagship, active_version, avoid_frozen, created_at)
       VALUES ('bot_other_flagship', 'Other Flagship', 'org', 'org:default', 'active', 1, 1, 0, '2026-12-20T00:00:00.000Z')`,
    );
    expect(() => insertFlagship.run()).toThrow(/UNIQUE constraint failed/i);
    expect(storage.getBotDetail("bot_legacy_flagship")?.isFlagship).toBe(true);
  });

  it("defaults createBot to agent, rejects illegal kinds, and allows creating a readable tool_carrier", () => {
    const storage = openStorage(tempDir());
    const engine = new SuperfishEngine(storage);

    const agent = expectOk(engine.createBot({ name: "普通代理" }, "owner"), "create default agent");
    expect(agent.kind).toBe("agent");
    expect(agent.memoryScope).toBe(`bot:${agent.botId}`);
    expect(storage.getBotDetail(agent.botId)?.kind).toBe("agent");

    const carrier = expectOk(
      engine.createBot({ name: "只读工具载体", kind: "tool_carrier" }, "owner"),
      "create tool carrier",
    );
    expect(carrier.kind).toBe("tool_carrier");
    expect(carrier.memoryScope).toBeNull();
    expect(isBotKind(carrier.kind)).toBe(true);
    expect(expectOk(engine.getBotDetail(carrier.botId), "get carrier").kind).toBe("tool_carrier");
    expect(expectOk(engine.listBots(), "list bots").map((b) => [b.botId, b.kind])).toEqual(
      expect.arrayContaining([
        [agent.botId, "agent"],
        [carrier.botId, "tool_carrier"],
      ]),
    );
    const brief = expectOk(engine.listBotsBrief(), "list bots brief");
    expect(brief.find((b) => b.botId === carrier.botId)?.kind).toBe("tool_carrier");

    const invalidStorage = (() => {
      try {
        storage.createBot({ name: "非法载体", kind: "robot" as never }, "owner");
        return null;
      } catch (err) {
        return err;
      }
    })();
    expect(invalidStorage).toBeInstanceOf(Error);
    expect(String((invalidStorage as Error).message)).toMatch(/INVALID_BOT_KIND/);
    expect(() => storage.createBot({ name: "空种类", kind: null as never }, "owner")).toThrow(/INVALID_BOT_KIND/);
    const invalidEngine = engine.createBot({ name: "非法类型", kind: "robot" as never }, "owner");
    expect(invalidEngine).toMatchObject({ ok: false, code: "INVALID_BOT_KIND" });

    const rawInsert = storage.controlDb.prepare(
      `INSERT INTO sf_bots
       (bot_id, name, scope_kind, scope_id, status, is_flagship, active_version, avoid_frozen, created_at, kind)
       VALUES (?, ?, 'org', 'org:default', 'active', 0, 1, 0, '2026-12-20T00:00:00.000Z', ?)`,
    );
    expect(() => rawInsert.run("bot_bad_kind", "Bad Kind", "robot")).toThrow(/CHECK constraint failed/i);
  });

  it("forbids a tool_carrier from becoming flagship in storage, engine, and DB triggers", () => {
    const storage = openStorage(tempDir());
    const engine = new SuperfishEngine(storage);
    const agent = expectOk(engine.createBot({ name: "可当旗舰" }, "owner"), "create agent");
    const carrier = expectOk(
      engine.createBot({ name: "不可当旗舰的载体", kind: "tool_carrier" }, "owner"),
      "create carrier",
    );

    expect(expectOk(engine.setFlagshipBot(agent.botId, "owner"), "set agent flagship").isFlagship).toBe(true);
    expect(engine.setFlagshipBot(carrier.botId, "owner")).toMatchObject({
      ok: false,
      code: "TOOL_CARRIER_FLAGSHIP_FORBIDDEN",
    });
    expect(storage.getBotDetail(agent.botId)?.isFlagship).toBe(true);
    expect(storage.getBotDetail(carrier.botId)?.isFlagship).toBe(false);
    expect(() => storage.setFlagshipBot(carrier.botId)).toThrow(/TOOL_CARRIER_FLAGSHIP_FORBIDDEN/);

    expect(() =>
      storage.controlDb.prepare("UPDATE sf_bots SET is_flagship = 1 WHERE bot_id = ?").run(carrier.botId),
    ).toThrow(/BOT_TOOL_CARRIER_CANNOT_BE_FLAGSHIP/);
    expect(() =>
      storage.controlDb
        .prepare("UPDATE sf_bots SET kind = 'tool_carrier' WHERE bot_id = ?")
        .run(agent.botId),
    ).toThrow(/BOT_TOOL_CARRIER_CANNOT_BE_FLAGSHIP/);
    expect(() =>
      storage.controlDb
        .prepare(
          `INSERT INTO sf_bots
           (bot_id, name, scope_kind, scope_id, status, is_flagship, active_version, avoid_frozen, created_at, kind)
           VALUES ('bot_carrier_flagship', 'Carrier Flagship', 'org', 'org:default', 'active', 1, 1, 0, '2026-12-20T00:00:00.000Z', 'tool_carrier')`,
        )
        .run(),
    ).toThrow(/BOT_TOOL_CARRIER_CANNOT_BE_FLAGSHIP/);
  });
});

describe("tool_carrier guards on delegation, roster, session selection, and memory", () => {
  it("excludes tool_carrier from dynamic delegation even when preferred and semantically matching", () => {
    const storage = openStorage(tempDir());
    const engine = new SuperfishEngine(storage);
    const carrier = expectOk(
      engine.createBot(
        {
          name: "Alpha Beta 专用工具载体",
          kind: "tool_carrier",
          whenText: "alpha beta specialized carrier for this task",
          expectedText: "alpha beta exact match",
        },
        "owner",
      ),
      "create carrier",
    );
    const agent = expectOk(engine.createBot({ name: "普通执行代理" }, "owner"), "create agent");
    const plan = expectOk(
      engine.planDelegation({ taskSummary: "alpha beta", preferredBotId: carrier.botId }),
      "plan delegation",
    );
    expect(plan.recommendedBot?.botId).toBe(agent.botId);
    expect(plan.candidates.some((c) => c.botId === carrier.botId)).toBe(false);

    const direct = planDynamicDelegation({
      taskSummary: "alpha beta",
      preferredBotId: carrier.botId,
      bots: [carrier],
    });
    expect(direct).toMatchObject({ matched: false, recommendedBot: null, candidates: [] });

    const ordinary = planDynamicDelegation({
      taskSummary: "alpha beta",
      preferredBotId: agent.botId,
      bots: [carrier, agent],
    });
    expect(ordinary.recommendedBot?.botId).toBe(agent.botId);
    expect(ordinary.candidates.map((c) => c.botId)).toEqual([agent.botId]);
  });

  it("rejects tool_carrier in role provisioning and direct roster/stream-leader writes", () => {
    const storage = openStorage(tempDir());
    const engine = new SuperfishEngine(storage);
    const agent = expectOk(engine.createBot({ name: "正常成员" }, "owner"), "create agent");
    const carrier = expectOk(
      engine.createBot({ name: "被挡在花名册外", kind: "tool_carrier" }, "owner"),
      "create carrier",
    );
    const project = expectOk(
      engine.createProject({ name: "载体岗位守卫项目", type: "code" }, "owner"),
      "create project",
    );
    const stream = expectOk(
      engine.createStream({ projectKey: project.key, name: "守卫工作线", actorId: "owner" }),
      "create stream",
    );

    expect(
      engine.validateProjectRoleProvision({
        projectKey: project.key,
        botId: agent.botId,
        role: "worker",
        sessionTitle: "普通成员会话",
      }),
    ).toMatchObject({ ok: true });
    expect(
      engine.validateProjectRoleProvision({
        projectKey: project.key,
        botId: carrier.botId,
        role: "worker",
        sessionTitle: "载体被拒会话",
      }),
    ).toMatchObject({ ok: false, code: "TOOL_CARRIER_ROLE_FORBIDDEN" });
    expect(
      engine.provisionProjectRole({
        projectKey: project.key,
        botId: carrier.botId,
        role: "worker",
        sessionTitle: "载体被拒会话",
        sessionUid: "ses_missing_carrier",
        assignedBy: "owner",
      }),
    ).toMatchObject({ ok: false, code: "TOOL_CARRIER_ROLE_FORBIDDEN" });
    expect(
      engine.assignProjectRole({
        projectKey: project.key,
        botId: carrier.botId,
        role: "worker",
        sessionTitle: "改派载体也被拒",
        assignedBy: "owner",
      }),
    ).toMatchObject({ ok: false, code: "TOOL_CARRIER_ROLE_FORBIDDEN" });
    expect(() =>
      storage.assignProjectRole({
        projectKey: project.key,
        botId: carrier.botId,
        role: "worker",
        sessionTitle: "绕过引擎仍然被拒",
        assignedBy: "owner",
      }),
    ).toThrow(/TOOL_CARRIER_ROLE_FORBIDDEN/);
    expect(expectOk(engine.listProjectMemberships(project.projectId), "list project memberships")).toEqual([]);

    expect(
      engine.updateStreamLeader(project.key, stream.streamId, carrier.botId, "owner", "ses_missing_carrier", undefined, "载体负责人"),
    ).toMatchObject({ ok: false, code: "TOOL_CARRIER_ROLE_FORBIDDEN" });
    expect(() => storage.updateStreamLeader(project.key, stream.streamId, carrier.botId)).toThrow(
      /TOOL_CARRIER_ROLE_FORBIDDEN/,
    );
  });

  it("auto/session fallback ignores carriers and memory writes for/by carriers are refused", () => {
    const storage = openStorage(tempDir());
    const engine = new SuperfishEngine(storage);
    // Carrier is created first and is active: fallback selection must still skip it.
    const carrier = expectOk(
      engine.createBot({ name: "提前创建的工具载体", kind: "tool_carrier" }, "owner"),
      "create carrier",
    );
    expect(storage.getFlagshipBot()).toBeNull();
    const agent = expectOk(engine.createBot({ name: "后创建的代理" }, "owner"), "create agent");
    expect(storage.getFlagshipBot()).toMatchObject({ botId: agent.botId });

    const session = storage.upsertSession({
      host: "dsh",
      sessionId: "auto-selected-session",
      title: "自动归属会话",
      skipAutoMatch: true,
    });
    expect(session.botId).toBe(agent.botId);
    expect(storage.switchSessionBot(session.sessionUid, carrier.botId)).toBeNull();
    expect(storage.getSessionByUid(session.sessionUid)?.botId).toBe(agent.botId);

    const analyst = storage.markSessionAnalyst("legacy-analyst-carrier-request", { botId: carrier.botId });
    expect(storage.getSessionByUid(analyst.sessionUid)?.botId).toBe(agent.botId);

    const before = storage.listMemories({ limit: 1000 }).length;
    const botScopeWrite = engine.writeMemory({
      scopeKind: "bot",
      scopeId: carrier.botId,
      kind: "fact",
      title: "不应写入",
      body: "工具载体无长期记忆",
      createdByKind: "human",
      createdById: "owner",
      origin: "human",
    });
    expect(botScopeWrite).toMatchObject({ ok: false, code: "TOOL_CARRIER_MEMORY_FORBIDDEN" });
    const proxiedWrite = engine.writeMemory({
      scopeKind: "project",
      scopeId: "project:any",
      botId: carrier.botId,
      kind: "fact",
      title: "不应代理写入",
      body: "工具载体无长期记忆",
      createdByKind: "bot",
      createdById: carrier.botId,
      origin: "bot",
    });
    expect(proxiedWrite).toMatchObject({ ok: false, code: "TOOL_CARRIER_MEMORY_FORBIDDEN" });
    const directStorageWrite = storage.writeMemory({
      scopeKind: "bot",
      scopeId: carrier.botId,
      kind: "fact",
      title: "绕过引擎仍不应写入",
      body: "工具载体无长期记忆",
      createdByKind: "human",
      createdById: "owner",
      origin: "human",
    });
    expect(directStorageWrite).toMatchObject({ ok: false, code: "TOOL_CARRIER_MEMORY_FORBIDDEN" });
    expect(storage.listMemories({ limit: 1000 }).length).toBe(before);
  });
});
