/**
 * First-run privacy gate (`first_run_gate_v1`) — fresh empty DB only, old DB untouched.
 *
 * Covers:
 *  1. Fresh empty DB: `applyFactoryPresetOnFirstRun()` writes the independent pending gate in the
 *     same transaction, without polluting the factory marker or changing seed content; a second
 *     call is the original no-op.
 *  2. Already-seeded / legacy DB (marker present without gate row, or existing BOTs/functions):
 *     no gate is written, background stays allowed, all calculations/tables are unchanged.
 *  3. Old DB with 0 BOT/functions but existing projects/memories is not mistaken for a fresh DB
 *     (no seed, no gate; background stays on as before).
 *  4. A fresh pending gate is not released by later projects/memories (even with 0 BOTs) or by
 *     intro close/dont-show style writes; only an explicit `allowFirstRunBackground()` releases.
 *  5. Seed failure and gate-write failure roll back seed + marker + gate completely; a retry
 *     re-seeds and writes the pending gate again.
 *  6. Release is idempotent, no-op on legacy DBs, and never resets `intro_seen` or any other
 *     setting / the factory marker.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIRST_RUN_GATE_SETTING_KEY, SuperfishEngine } from "../../src/domain/engine.ts";
import { SqliteStorage } from "../../src/storage/sqlite-storage.ts";
import {
  FIRST_RUN_GATE_EXPLICIT_TRIGGERS,
  FirstRunGateError,
  allowFirstRunBackground,
  readFirstRunGatePending,
} from "../../src/app/onboarding/first-run-gate/index.ts";

const cleanup: Array<() => void> = [];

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

interface Rig {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
}

function makeRig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), "sf-first-run-gate-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  // LIFO cleanup: close the DB first, then remove the temp dir.
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  cleanup.push(() => storage.close());
  return { dir, storage, engine };
}

function expectOk<T>(
  res: { readonly ok: boolean; readonly data?: T; readonly code?: string; readonly message?: string },
  label: string,
): T {
  if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
  return res.data as T;
}

const ZERO_RESULT = {
  applied: false,
  bots: 0,
  functionsPublished: 0,
  functionsDraft: 0,
  executorsSeeded: 0,
  decidersSeeded: 0,
};

const SNAPSHOT_CONTROL_TABLES = [
  "sf_bots",
  "sf_functions",
  "sf_function_revisions",
  "sf_bot_functions",
  "sf_projects",
  "sf_streams",
  "sf_docs",
  "sf_settings_kv",
  "sf_events",
  "sf_audit",
  "sf_executors",
  "sf_deciders",
] as const;

function snapshot(storage: SqliteStorage): string {
  const control: Record<string, unknown> = {};
  for (const table of SNAPSHOT_CONTROL_TABLES) {
    control[table] = storage.controlDb.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  }
  const memory = {
    entries: storage.memoryDb.prepare("SELECT * FROM mem_entries ORDER BY rowid").all(),
    admissions: storage.memoryDb.prepare("SELECT * FROM mem_admissions ORDER BY rowid").all(),
  };
  const dump = {
    control,
    memory,
    overview: storage.getOverviewCounts(),
  };
  return createHash("sha256").update(JSON.stringify(dump)).digest("hex");
}

function settingsExceptGate(storage: SqliteStorage): unknown[] {
  return storage.controlDb
    .prepare("SELECT key, value_json, updated_at, updated_by FROM sf_settings_kv WHERE key <> ? ORDER BY key")
    .all(FIRST_RUN_GATE_SETTING_KEY);
}

describe("first-run gate — fresh empty DB", () => {
  it("writes first_run_gate_v1 pending in the seed transaction, independent from the factory marker", () => {
    const { storage, engine } = makeRig();
    expect(storage.getSetting("factory_preset_v1")).toBeNull();
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);
    const freshCounts = storage.getOverviewCounts().counts;
    expect(Object.values(freshCounts).every((count) => count === 0)).toBe(true);

    const applied = expectOk(engine.applyFactoryPresetOnFirstRun(), "fresh apply");
    expect(applied).toEqual({
      applied: true,
      reason: "applied",
      bots: 10,
      functionsPublished: 7,
      functionsDraft: 3,
      executorsSeeded: 4,
      decidersSeeded: 8,
    });
    expect(storage.listBots()).toHaveLength(10);
    expect(storage.listFunctions()).toHaveLength(10);

    // Factory marker keeps its exact original shape and values (gate fields never mixed in).
    const marker = storage.getSetting("factory_preset_v1");
    expect(marker).not.toBeNull();
    expect(Object.keys(marker!).sort()).toEqual([
      "appliedAt",
      "bots",
      "budgetUnits",
      "decidersSeeded",
      "executorsSeeded",
      "functionsDraft",
      "functionsPublished",
      "version",
    ]);
    expect(marker!.bots).toBe(10);
    expect(marker!.functionsPublished).toBe(7);
    expect(marker!.functionsDraft).toBe(3);
    expect(marker!.executorsSeeded).toBe(4);
    expect(marker!.decidersSeeded).toBe(8);
    expect(marker!.pending).toBeUndefined();
    expect(marker!.createdAt).toBeUndefined();

    // Independent gate row: exactly { pending: true, createdAt }, same timestamp as the seed.
    const gate = storage.getSetting(FIRST_RUN_GATE_SETTING_KEY);
    expect(gate).toEqual({ pending: true, createdAt: marker!.appliedAt });
    expect(Object.keys(gate!).sort()).toEqual(["createdAt", "pending"]);
    expect(typeof gate!.createdAt).toBe("string");
    const gateRow = storage.controlDb
      .prepare("SELECT updated_by FROM sf_settings_kv WHERE key = ?")
      .get(FIRST_RUN_GATE_SETTING_KEY) as { updated_by?: string };
    expect(gateRow.updated_by).toBe("factory-preset");
    expect(readFirstRunGatePending(storage)).toBe(true);

    // A second boot is the original no-op: no re-seed, gate/marker/tables byte-identical.
    const beforeSecond = snapshot(storage);
    const second = expectOk(engine.applyFactoryPresetOnFirstRun(), "second apply");
    expect(second).toEqual({ ...ZERO_RESULT, reason: "already_applied" });
    expect(snapshot(storage)).toBe(beforeSecond);
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toEqual({ pending: true, createdAt: marker!.appliedAt });
    expect(readFirstRunGatePending(storage)).toBe(true);
  });
});

describe("first-run gate — legacy databases keep original behavior", () => {
  it("already-seeded old DB (marker present, no gate row) is untouched and ungated", () => {
    const { storage, engine } = makeRig();
    expectOk(engine.applyFactoryPresetOnFirstRun(), "initial apply");
    // Simulate a pre-gate release DB: marker + seed exist, first_run_gate_v1 was never written.
    storage.controlDb.prepare("DELETE FROM sf_settings_kv WHERE key = ?").run(FIRST_RUN_GATE_SETTING_KEY);
    const project = expectOk(
      engine.createProject({ key: "legacy-proj", name: "老库项目", type: "mixed" }, "owner"),
      "legacy project",
    );
    expectOk(
      engine.writeMemory(
        {
          scopeKind: "project",
          scopeId: project.projectId,
          kind: "rule",
          title: "老库规则",
          body: "老库记忆正文",
          createdByKind: "human",
          createdById: "owner",
          origin: "human",
        },
      ),
      "legacy memory",
    );
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);

    const overviewBefore = expectOk(engine.getOverview(), "overview before");
    const before = snapshot(storage);
    const res = expectOk(engine.applyFactoryPresetOnFirstRun(), "legacy apply");
    expect(res).toEqual({ ...ZERO_RESULT, reason: "already_applied" });
    expect(snapshot(storage)).toBe(before);
    expect(expectOk(engine.getOverview(), "overview after")).toEqual(overviewBefore);
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);
  });

  it("old DB without marker but with existing BOTs/functions remains non_empty_db no-op", () => {
    const { storage, engine } = makeRig();
    const bot = expectOk(engine.createBot({ name: "老库伙伴", promptContent: "你是老库伙伴。" }, "owner"), "legacy bot");
    expect(bot.botId).toBeTruthy();
    expect(storage.getSetting("factory_preset_v1")).toBeNull();
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);

    const overviewBefore = expectOk(engine.getOverview(), "overview before");
    const before = snapshot(storage);
    const res = expectOk(engine.applyFactoryPresetOnFirstRun(), "existing bot apply");
    expect(res).toEqual({ ...ZERO_RESULT, reason: "non_empty_db" });
    expect(snapshot(storage)).toBe(before);
    expect(expectOk(engine.getOverview(), "overview after")).toEqual(overviewBefore);
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);
    expect(storage.listBots()).toHaveLength(1);
    expect(storage.listFunctions()).toHaveLength(0);
  });

  it("does not mistake a 0-BOT/0-function legacy DB with an existing project for a fresh install", () => {
    const { storage, engine } = makeRig();
    expectOk(engine.createProject({ key: "zero-bot-proj", name: "零伙伴老项目", type: "content" }, "owner"), "project");
    expect(storage.listBots()).toHaveLength(0);
    expect(storage.listFunctions()).toHaveLength(0);
    expect(storage.getOverviewCounts().counts.projects).toBeGreaterThan(0);
    expect(storage.getSetting("factory_preset_v1")).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);

    const overviewBefore = expectOk(engine.getOverview(), "overview before");
    const before = snapshot(storage);
    const res = expectOk(engine.applyFactoryPresetOnFirstRun(), "project old-db apply");
    expect(res).toEqual({ ...ZERO_RESULT, reason: "non_empty_db" });
    expect(snapshot(storage)).toBe(before);
    expect(expectOk(engine.getOverview(), "overview after")).toEqual(overviewBefore);
    expect(storage.getSetting("factory_preset_v1")).toBeNull();
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);
    expect(storage.listBots()).toHaveLength(0);
    expect(storage.listFunctions()).toHaveLength(0);
  });

  it("does not mistake a 0-BOT/0-function legacy DB with an existing memory for a fresh install", () => {
    const { storage, engine } = makeRig();
    const mem = expectOk(
      engine.writeMemory({
        scopeKind: "role",
        scopeId: "role:legacy",
        kind: "rule",
        title: "老库唯一记忆",
        body: "只有记忆没有伙伴",
        createdByKind: "human",
        createdById: "owner",
        origin: "human",
      }),
      "memory",
    );
    expect(mem.entry.entryId).toBeTruthy();
    expect(storage.listBots()).toHaveLength(0);
    expect(storage.listFunctions()).toHaveLength(0);
    expect(storage.getOverviewCounts().counts.memories).toBeGreaterThan(0);
    expect(readFirstRunGatePending(storage)).toBe(false);

    const overviewBefore = expectOk(engine.getOverview(), "overview before");
    const before = snapshot(storage);
    const res = expectOk(engine.applyFactoryPresetOnFirstRun(), "memory old-db apply");
    expect(res).toEqual({ ...ZERO_RESULT, reason: "non_empty_db" });
    expect(snapshot(storage)).toBe(before);
    expect(expectOk(engine.getOverview(), "overview after")).toEqual(overviewBefore);
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);
    expect(storage.listBots()).toHaveLength(0);
    expect(storage.listFunctions()).toHaveLength(0);
  });

  it("treats allow on a legacy DB without a gate row as a no-op (no setting created)", () => {
    const { storage } = makeRig();
    const before = snapshot(storage);
    expect(readFirstRunGatePending(storage)).toBe(false);
    const res = allowFirstRunBackground(storage, { triggeredBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask });
    expect(res).toEqual({ changed: false, pending: false, record: null });
    expect(snapshot(storage)).toBe(before);
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);
  });
});

describe("first-run gate — pending is only released by explicit user action", () => {
  it("stays pending after later projects/memories and with 0 BOTs/functions; intro close/dont-show never releases", () => {
    // 1) Fresh gate + user content appearing afterwards: still pending.
    const fresh = makeRig();
    expectOk(fresh.engine.applyFactoryPresetOnFirstRun(), "fresh apply");
    const project = expectOk(
      fresh.engine.createProject({ key: "after-gate", name: "首启后项目", type: "mixed" }, "owner"),
      "project after gate",
    );
    expectOk(
      fresh.engine.writeMemory({
        scopeKind: "project",
        scopeId: project.projectId,
        kind: "preference",
        title: "首启后记忆",
        body: "用户首启后写入的内容不能解除闸门",
        createdByKind: "human",
        createdById: "owner",
        origin: "human",
      }),
      "memory after gate",
    );
    const gateAfterContent = fresh.storage.getSetting(FIRST_RUN_GATE_SETTING_KEY);
    expect(gateAfterContent).toMatchObject({ pending: true });
    expect(readFirstRunGatePending(fresh.storage)).toBe(true);
    fresh.storage.setSetting("intro_seen", { seen: true, seenAt: "2026-12-30T00:00:00.000Z" }, "panel:onboarding");
    fresh.storage.setSetting("onboarding_intro_dont_show", { dismissed: true }, "panel:onboarding");
    expect(readFirstRunGatePending(fresh.storage)).toBe(true);
    expect(fresh.storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toEqual(gateAfterContent);

    // 2) A pending gate + 0 BOT/functions + existing project/memory must not be misread as released.
    const zero = makeRig();
    expectOk(zero.engine.createProject({ key: "zero-bot-gated", name: "零伙伴但已锁定", type: "ops" }, "owner"), "zero project");
    expectOk(
      zero.engine.writeMemory({
        scopeKind: "role",
        scopeId: "role:zero",
        kind: "rule",
        title: "零伙伴记忆",
        body: "仍处首启闸门",
        createdByKind: "human",
        createdById: "owner",
        origin: "human",
      }),
      "zero memory",
    );
    zero.storage.setSetting(
      FIRST_RUN_GATE_SETTING_KEY,
      { pending: true, createdAt: "2026-12-30T00:00:00.000Z" },
      "factory-preset",
    );
    expect(zero.storage.listBots()).toHaveLength(0);
    expect(zero.storage.listFunctions()).toHaveLength(0);
    expect(readFirstRunGatePending(zero.storage)).toBe(true);

    for (const trigger of [
      "intro_close",
      "intro.dismiss",
      "onboarding_intro_dont_show",
      "dont_show",
      "skip",
      "hide_intro",
      "close",
      "   ",
    ]) {
      expect(() => allowFirstRunBackground(zero.storage, { triggeredBy: trigger })).toThrowError(FirstRunGateError);
      expect(readFirstRunGatePending(zero.storage)).toBe(true);
      expect(zero.storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toEqual({
        pending: true,
        createdAt: "2026-12-30T00:00:00.000Z",
      });
    }

    const allowed = allowFirstRunBackground(zero.storage, {
      triggeredBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
      now: "2026-12-30T01:02:03.000Z",
    });
    expect(allowed).toEqual({
      changed: true,
      pending: false,
      record: {
        pending: false,
        createdAt: "2026-12-30T00:00:00.000Z",
        allowedAt: "2026-12-30T01:02:03.000Z",
        allowedBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
      },
    });
    expect(readFirstRunGatePending(zero.storage)).toBe(false);
    expect(zero.storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toEqual({
      pending: false,
      createdAt: "2026-12-30T00:00:00.000Z",
      allowedAt: "2026-12-30T01:02:03.000Z",
      allowedBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
  });

  it("explicit allow is idempotent and never resets intro_seen, other settings, or the factory marker", () => {
    const { storage, engine } = makeRig();
    expectOk(engine.applyFactoryPresetOnFirstRun(), "apply");
    // Persisted intro state owned by the onboarding UI (this gate module does not implement intro).
    storage.setSetting("intro_seen", { seen: true, seenAt: "2026-12-30T00:00:00.000Z" }, "panel:onboarding");
    storage.setSetting("onboarding_intro_dont_show", { dismissed: true }, "panel:onboarding");
    const markerBefore = storage.getSetting("factory_preset_v1");
    expect(readFirstRunGatePending(storage)).toBe(true);

    const otherBefore = settingsExceptGate(storage);
    const res = allowFirstRunBackground(storage, {
      triggeredBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
      now: "2026-12-30T02:00:00.000Z",
    });
    expect(res.changed).toBe(true);
    expect(res.pending).toBe(false);
    expect(readFirstRunGatePending(storage)).toBe(false);
    expect(storage.getSetting("intro_seen")).toEqual({ seen: true, seenAt: "2026-12-30T00:00:00.000Z" });
    expect(storage.getSetting("onboarding_intro_dont_show")).toEqual({ dismissed: true });
    expect(settingsExceptGate(storage)).toEqual(otherBefore);
    expect(storage.getSetting("factory_preset_v1")).toEqual(markerBefore);

    // Idempotent second allow: keeps the first allowedAt / allowedBy.
    const released = storage.getSetting(FIRST_RUN_GATE_SETTING_KEY);
    const again = allowFirstRunBackground(storage, {
      triggeredBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
      now: "2026-12-30T03:00:00.000Z",
    });
    expect(again).toEqual({
      changed: false,
      pending: false,
      record: {
        pending: false,
        createdAt: released!.createdAt,
        allowedAt: "2026-12-30T02:00:00.000Z",
        allowedBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
      },
    });
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toEqual(released);
    expect(readFirstRunGatePending(storage)).toBe(false);

    // Re-running the factory preset after release must not re-arm the gate.
    const reapply = expectOk(engine.applyFactoryPresetOnFirstRun(), "reapply after release");
    expect(reapply).toEqual({ ...ZERO_RESULT, reason: "already_applied" });
    expect(readFirstRunGatePending(storage)).toBe(false);
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toEqual(released);
  });

  it("reads released as false, fails closed on malformed/unreadable gate rows", () => {
    const { storage } = makeRig();
    storage.setSetting(FIRST_RUN_GATE_SETTING_KEY, { pending: "yes" }, "test");
    expect(readFirstRunGatePending(storage)).toBe(true);
    storage.setSetting(FIRST_RUN_GATE_SETTING_KEY, {}, "test");
    expect(readFirstRunGatePending(storage)).toBe(true);
    storage.setSetting(
      FIRST_RUN_GATE_SETTING_KEY,
      { pending: false, createdAt: "c", allowedAt: "a", allowedBy: "b" },
      "test",
    );
    expect(readFirstRunGatePending(storage)).toBe(false);

    const throwing = {
      getSetting(): Record<string, unknown> | null {
        throw new Error("settings store unavailable");
      },
    };
    expect(readFirstRunGatePending(throwing)).toBe(true);
  });
});

describe("first-run gate — transactional failure, pre-lock persistence and retry", () => {
  it("seed failure keeps the pre-lock gate pending (background stays closed), rolls back seed, and retry applies", () => {
    const { storage, engine } = makeRig();
    const anyStorage = storage as any;
    const origCreateBot = anyStorage.createBot.bind(storage);
    let calls = 0;
    anyStorage.createBot = (...args: unknown[]) => {
      calls += 1;
      if (calls === 2) throw new Error("simulated seed failure");
      return origCreateBot(...args);
    };

    const failed = engine.applyFactoryPresetOnFirstRun();
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe("FACTORY_PRESET_FAILED");
      expect(failed.message).toContain("simulated seed failure");
    }
    expect(calls).toBe(2);
    // No applied-success illusion: no marker, no partial BOTs/functions/events/audits/settings.
    expect(storage.getSetting("factory_preset_v1")).toBeNull();
    expect(storage.listBots()).toHaveLength(0);
    expect(storage.listFunctions()).toHaveLength(0);
    expect(Object.values(storage.getOverviewCounts().counts).every((count) => count === 0)).toBe(true);
    // The pre-lock row written before the seed transaction survives the rollback: gate stays
    // pending (closed) instead of falling back to "legacy no row -> background on".
    const prelock = storage.getSetting(FIRST_RUN_GATE_SETTING_KEY);
    expect(prelock).toMatchObject({ pending: true, initializing: true });
    expect(typeof prelock!.createdAt).toBe("string");
    expect(readFirstRunGatePending(storage)).toBe(true);
    const survivingRows = storage.controlDb.prepare("SELECT key FROM sf_settings_kv").all() as Array<{ key?: string }>;
    expect(survivingRows.map((row) => row.key)).toEqual([FIRST_RUN_GATE_SETTING_KEY]);

    // Retry without the fault: the pre-lock row is not mistaken for content, seed + formal gate
    // land together in one transaction.
    anyStorage.createBot = origCreateBot;
    const retried = expectOk(engine.applyFactoryPresetOnFirstRun(), "retry after seed failure");
    expect(retried.applied).toBe(true);
    expect(storage.listBots()).toHaveLength(10);
    expect(storage.listFunctions()).toHaveLength(10);
    const marker = storage.getSetting("factory_preset_v1");
    expect(marker).not.toBeNull();
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toEqual({
      pending: true,
      createdAt: marker!.appliedAt,
    });
    expect(readFirstRunGatePending(storage)).toBe(true);

    // Explicit allow after the successful retry releases the gate once.
    const allowed = allowFirstRunBackground(storage, {
      triggeredBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(allowed).toMatchObject({ changed: true, pending: false });
    expect(readFirstRunGatePending(storage)).toBe(false);
  });

  it("in-transaction gate write failure rolls back marker/seed but keeps the pre-lock pending row", () => {
    const { storage, engine } = makeRig();
    const anyStorage = storage as any;
    const origSetSetting = anyStorage.setSetting.bind(storage);
    let formalGateWrites = 0;
    anyStorage.setSetting = (key: string, value: Record<string, unknown>, updatedBy: string) => {
      if (key === FIRST_RUN_GATE_SETTING_KEY && value.initializing !== true) {
        formalGateWrites += 1;
        if (formalGateWrites === 1) throw new Error("simulated gate write failure");
      }
      return origSetSetting(key, value, updatedBy);
    };

    const failed = engine.applyFactoryPresetOnFirstRun();
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe("FACTORY_PRESET_FAILED");
      expect(failed.message).toContain("simulated gate write failure");
    }
    // The marker is written before the formal gate row; the seed transaction rolls back, but the
    // pre-lock row (written before the transaction) survives -> pending stays true.
    expect(storage.getSetting("factory_preset_v1")).toBeNull();
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toMatchObject({
      pending: true,
      initializing: true,
    });
    expect(readFirstRunGatePending(storage)).toBe(true);
    expect(storage.listBots()).toHaveLength(0);
    expect(storage.listFunctions()).toHaveLength(0);
    expect(Object.values(storage.getOverviewCounts().counts).every((count) => count === 0)).toBe(true);
    const survivingRows = storage.controlDb.prepare("SELECT key FROM sf_settings_kv").all() as Array<{ key?: string }>;
    expect(survivingRows.map((row) => row.key)).toEqual([FIRST_RUN_GATE_SETTING_KEY]);

    const retried = expectOk(engine.applyFactoryPresetOnFirstRun(), "retry after gate failure");
    expect(retried.applied).toBe(true);
    expect(formalGateWrites).toBe(2);
    const marker = storage.getSetting("factory_preset_v1");
    expect(marker).not.toBeNull();
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toEqual({
      pending: true,
      createdAt: marker!.appliedAt,
    });
    expect(storage.listBots()).toHaveLength(10);
    expect(storage.listFunctions()).toHaveLength(10);
    expect(readFirstRunGatePending(storage)).toBe(true);
  });

  it("pre-lock write failure is recoverable when the seed transaction writes the formal gate row", () => {
    const { storage, engine } = makeRig();
    const anyStorage = storage as any;
    const origSetSetting = anyStorage.setSetting.bind(storage);
    let prelockAttempts = 0;
    anyStorage.setSetting = (key: string, value: Record<string, unknown>, updatedBy: string) => {
      if (key === FIRST_RUN_GATE_SETTING_KEY && value.initializing === true) {
        prelockAttempts += 1;
        if (prelockAttempts === 1) throw new Error("simulated pre-lock failure");
      }
      return origSetSetting(key, value, updatedBy);
    };
    const applied = expectOk(engine.applyFactoryPresetOnFirstRun(), "apply after pre-lock failure");
    expect(applied.applied).toBe(true);
    const marker = storage.getSetting("factory_preset_v1");
    expect(marker).not.toBeNull();
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toEqual({
      pending: true,
      createdAt: marker!.appliedAt,
    });
    expect(readFirstRunGatePending(storage)).toBe(true);
  });
});

describe("first-run gate — probe failure and extra legacy content signals (P2-2)", () => {
  it("never seeds when the old-library probe throws (reason probe_failed, no pending row injected)", () => {
    const { storage, engine } = makeRig();
    const anyStorage = storage as any;
    const origGetOverview = anyStorage.getOverviewCounts.bind(storage);
    anyStorage.getOverviewCounts = () => {
      throw new Error("probe exploded");
    };
    const res = expectOk(engine.applyFactoryPresetOnFirstRun(), "probe failure apply");
    expect(res).toEqual({ ...ZERO_RESULT, reason: "probe_failed" });
    expect(storage.listBots()).toHaveLength(0);
    expect(storage.listFunctions()).toHaveLength(0);
    expect(storage.getSetting("factory_preset_v1")).toBeNull();
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);
    // Legacy behavior is preserved after the probe is readable again (still no seed without approval).
    anyStorage.getOverviewCounts = origGetOverview;
  });

  it("does not seed a 0-BOT legacy DB that only holds a non-system settings row", () => {
    const { storage, engine } = makeRig();
    storage.setSetting("user_custom_setting", { theme: "dark" }, "owner");
    expect(storage.listBots()).toHaveLength(0);
    expect(storage.listFunctions()).toHaveLength(0);
    const before = snapshot(storage);
    const res = expectOk(engine.applyFactoryPresetOnFirstRun(), "settings-only legacy apply");
    expect(res).toEqual({ ...ZERO_RESULT, reason: "non_empty_db" });
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);
    expect(snapshot(storage)).toBe(before);
    expect(storage.listBots()).toHaveLength(0);
  });

  it("does not seed a 0-BOT legacy DB that only holds an archived project", () => {
    const { storage, engine } = makeRig();
    expectOk(engine.createProject({ key: "archived-proj", name: "已归档项目", type: "mixed" }, "owner"), "create project");
    storage.controlDb.prepare("UPDATE sf_projects SET status = 'archived'").run();
    expect(storage.getOverviewCounts().counts.projects).toBe(0);
    const res = expectOk(engine.applyFactoryPresetOnFirstRun(), "archived-project legacy apply");
    expect(res).toEqual({ ...ZERO_RESULT, reason: "non_empty_db" });
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);
    expect(storage.listBots()).toHaveLength(0);
  });

  it("does not seed a 0-BOT legacy DB that only holds an archived/forgotten memory row", () => {
    const { storage, engine } = makeRig();
    const mem = expectOk(
      engine.writeMemory({
        scopeKind: "role",
        scopeId: "role:archived",
        kind: "rule",
        title: "已归档记忆",
        body: "仅保留归档行",
        createdByKind: "human",
        createdById: "owner",
        origin: "human",
      }),
      "write memory",
    );
    storage.memoryDb.prepare("UPDATE mem_entries SET status = 'forgotten' WHERE entry_id = ?").run(mem.entry.entryId);
    expect(storage.getOverviewCounts().counts.memories).toBe(0);
    const res = expectOk(engine.applyFactoryPresetOnFirstRun(), "archived-memory legacy apply");
    expect(res).toEqual({ ...ZERO_RESULT, reason: "non_empty_db" });
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(false);
    expect(storage.listBots()).toHaveLength(0);
  });
});

describe("first-run gate — strict trigger whitelist and null-row fail-closed (P2-1)", () => {
  it("rejects every non-whitelist trigger with FIRST_RUN_GATE_TRIGGER_NOT_ALLOWED before touching settings", () => {
    const readSpy = { calls: 0 };
    const storage = {
      getSetting(): Record<string, unknown> | null {
        readSpy.calls += 1;
        return { pending: true, createdAt: "2026-12-30T00:00:00.000Z" };
      },
      setSetting(): void {
        throw new Error("must not write for non-whitelist triggers");
      },
    };
    for (const trigger of ["user.click", "onboarding.other", "onboarding.start_task ", "ONBOARDING.START_TASK", "close", "dismiss"]) {
      let thrown: unknown = null;
      try {
        allowFirstRunBackground(storage, { triggeredBy: trigger });
      } catch (err) {
        thrown = err;
      }
      expect(thrown, trigger).toBeInstanceOf(FirstRunGateError);
      expect((thrown as FirstRunGateError).code, trigger).toBe("FIRST_RUN_GATE_TRIGGER_NOT_ALLOWED");
    }
    expect(readSpy.calls).toBe(0);
  });

  it("treats an existing value_json='null' row as malformed pending (not legacy no-row) and allows explicit release", () => {
    const { storage } = makeRig();
    storage.controlDb
      .prepare("INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by) VALUES (?, 'null', ?, 'test')")
      .run(FIRST_RUN_GATE_SETTING_KEY, "2026-12-30T00:00:00.000Z");
    // The JSON literal `null` parses to null through getSetting, yet the row physically exists.
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
    expect(readFirstRunGatePending(storage)).toBe(true);
    const allowed = allowFirstRunBackground(storage, {
      triggeredBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
      now: "2026-12-30T05:00:00.000Z",
    });
    expect(allowed).toMatchObject({ changed: true, pending: false });
    expect(readFirstRunGatePending(storage)).toBe(false);
    expect(storage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toMatchObject({
      pending: false,
      allowedBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
    });
  });

  it("still returns false for a real legacy DB with no row at all (lightweight fake storage without row probe)", () => {
    const fake = {
      getSetting(): Record<string, unknown> | null {
        return null;
      },
      setSetting(): void {},
    };
    expect(readFirstRunGatePending(fake)).toBe(false);
  });
});
