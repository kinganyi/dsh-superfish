/**
 * Phase-1 onboarding guide preferences routes (`tests/onboarding-preferences/guide-preferences-routes.test.ts`).
 * Runs against a real migrat ed SQLite fixture + real RouteContext: persistence across reopen,
 * owner gate, validation, task pointer/history, pointer-only reset preserving projects / memories
 * / corpus rows / other module settings, malformed old data, and storage failure honesty.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { SqliteStorage } from "../../src/storage/sqlite-storage.ts";
import { openSqlite } from "../../src/storage/sqlite-engine.ts";
import { SuperfishEngine, type EngineForPanel } from "../../src/domain/engine.ts";
import type { DomainResult } from "../../src/domain/types.ts";
import { createRouteContext, parseSafeSubpath } from "../../src/host/route-helpers.ts";
import { tryHandleOnboardingPhase1PreferencesRoutes } from "../../src/host/routes/onboarding-phase1-preferences.ts";
import {
  GUIDE_PREFERENCES_SETTINGS_KEY,
  defaultGuidePreferences,
  type GuidePreferencesDoc,
} from "../../src/app/onboarding/guide-preferences/contract.ts";

interface Response {
  status: number;
  ok: boolean;
  data: unknown;
  error: { code?: string; message?: string } | null;
}

interface PrefsData {
  preferences: GuidePreferencesDoc;
  currentVersion: string;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "sf-onboarding-guide-prefs-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try {
      storage.close();
    } catch {
      /* already closed */
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      /* best effort */
    }
  });
  return { dir, storage, engine };
}

function okData<T>(result: DomainResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: ${result.code} ${result.message}`);
  return result.data;
}

async function dispatch(
  engine: EngineForPanel,
  method: string,
  subpath: string,
  body: Record<string, unknown> = {},
  isOwner = true,
) {
  const parsed = parseSafeSubpath(`/superfish/api${subpath}`, "/superfish/api");
  if (!parsed.ok) throw new Error(`${parsed.code} ${parsed.message}`);
  const responses: Response[] = [];
  let status = 200;
  const flush = vi.fn(async () => undefined);
  const res = {
    writeHead(statusCode: number) {
      status = statusCode;
      return res;
    },
    end(payload?: string) {
      if (typeof payload === "string" && payload.length > 0) {
        const env = JSON.parse(payload) as { ok: boolean; data: unknown; error: Response["error"] };
        responses.push({ status, ...env });
      }
      return res;
    },
  } as unknown as ServerResponse;
  const req = { body } as unknown as IncomingMessage;
  const rctx = createRouteContext({
    req,
    res,
    peer: undefined,
    method,
    subpath: parsed.subpath,
    seg: parsed.segments,
    sp: parsed.searchParams,
    isOwner,
    startedMs: Date.now(),
    deps: { prefix: "/superfish/api", engine, ctx: {} as never, outbox: { flush } } as never,
  });
  const handled = await tryHandleOnboardingPhase1PreferencesRoutes(rctx);
  return { handled, responses, flush };
}

function prefsOf(response: Response): PrefsData {
  return response.data as PrefsData;
}

describe("guide preferences routes · real SQLite persistence", () => {
  it("fresh / old database without the setting returns safe defaults and performs no write", async () => {
    const { storage, engine } = rig();
    const res = await dispatch(engine, "GET", "/onboarding/guide-preferences");
    expect(res.handled).toBe(true);
    expect(res.responses.length).toBe(1);
    expect(res.responses[0]!.status).toBe(200);
    expect(res.responses[0]!.ok).toBe(true);
    const data = prefsOf(res.responses[0]!);
    expect(data.currentVersion).toBe("phase1");
    expect(data.preferences).toEqual(defaultGuidePreferences());
    expect(storage.getSetting(GUIDE_PREFERENCES_SETTINGS_KEY)).toBeNull();
  });

  it("ignores unrelated paths and returns false so other route handlers can run", async () => {
    const { engine } = rig();
    const res = await dispatch(engine, "GET", "/settings/theme-colors");
    expect(res.handled).toBe(false);
    expect(res.responses.length).toBe(0);
    const extra = await dispatch(engine, "GET", "/onboarding/guide-preferences/extra");
    expect(extra.handled).toBe(false);
  });

  it("owner-gates every POST write (403 when not owner, state unchanged)", async () => {
    const { engine } = rig();
    for (const [path, body] of [
      ["/onboarding/guide-preferences/card", { version: "phase1", action: "dismiss" }],
      ["/onboarding/guide-preferences/task", { runId: "run-1", module: "corpus", status: "running" }],
      ["/onboarding/guide-preferences/reset", {}],
    ] as const) {
      const res = await dispatch(engine, "POST", path, body as Record<string, unknown>, false);
      expect(res.handled).toBe(true);
      expect(res.responses[0]!.status).toBe(403);
      expect(res.responses[0]!.error?.code).toBe("OWNER_REQUIRED");
    }
    const read = await dispatch(engine, "GET", "/onboarding/guide-preferences");
    expect(prefsOf(read.responses[0]!).preferences).toEqual(defaultGuidePreferences());
  });

  it("dismiss / complete persist guide_intro_seen + version + card flags into sf_settings_kv", async () => {
    const { storage, engine } = rig();
    const dismiss = await dispatch(engine, "POST", "/onboarding/guide-preferences/card", {
      version: "phase1",
      action: "dismiss",
      actor: "owner",
    });
    expect(dismiss.responses[0]!.status).toBe(200);
    const dismissed = prefsOf(dismiss.responses[0]!).preferences;
    expect(dismissed).toMatchObject({
      version: "phase1",
      guide_intro_seen: true,
      guide_intro_version: "phase1",
      card_dismissed: true,
      card_dismissed_version: "phase1",
      card_completed: false,
    });
    expect(typeof dismissed.guide_intro_seen_at).toBe("string");
    expect(typeof dismissed.card_dismissed_at).toBe("string");
    expect(typeof dismissed.updated_at).toBe("string");

    // Stored as real settings KV JSON under the dedicated key only.
    const stored = storage.getSetting(GUIDE_PREFERENCES_SETTINGS_KEY) as Record<string, unknown>;
    expect(stored).toMatchObject({
      schema_version: 1,
      version: "phase1",
      guide_intro_seen: true,
      guide_intro_version: "phase1",
      card_dismissed: true,
      card_dismissed_version: "phase1",
    });
    const raw = storage.controlDb
      .prepare("SELECT value_json AS v FROM sf_settings_kv WHERE key = ?")
      .get(GUIDE_PREFERENCES_SETTINGS_KEY) as { v: string };
    expect(JSON.parse(raw.v)).toMatchObject({ card_dismissed: true, card_dismissed_version: "phase1" });

    // A fresh request context (new port / page refresh) reads the same state.
    const read = await dispatch(engine, "GET", "/onboarding/guide-preferences");
    expect(prefsOf(read.responses[0]!).preferences.card_dismissed).toBe(true);
    expect(prefsOf(read.responses[0]!).preferences.guide_intro_version).toBe("phase1");

    const complete = await dispatch(engine, "POST", "/onboarding/guide-preferences/card", {
      version: "phase1",
      action: "complete",
      actor: "owner",
    });
    expect(complete.responses[0]!.status).toBe(200);
    const completed = prefsOf(complete.responses[0]!).preferences;
    expect(completed.card_completed).toBe(true);
    expect(completed.card_completed_version).toBe("phase1");
    expect(completed.card_dismissed).toBe(true);
    expect(completed.card_dismissed_version).toBe("phase1");
  });

  it("validates card inputs and task pointers with 400 and never writes on invalid input", async () => {
    const { engine } = rig();
    const badVersion = await dispatch(engine, "POST", "/onboarding/guide-preferences/card", {
      version: "bad version!",
      action: "dismiss",
    });
    expect(badVersion.responses[0]!.status).toBe(400);
    expect(badVersion.responses[0]!.error?.code).toBe("INVALID_GUIDE_VERSION");
    const badAction = await dispatch(engine, "POST", "/onboarding/guide-preferences/card", {
      version: "phase1",
      action: "reset",
    });
    expect(badAction.responses[0]!.status).toBe(400);
    expect(badAction.responses[0]!.error?.code).toBe("INVALID_GUIDE_CARD_ACTION");
    for (const body of [
      {},
      { runId: "run-1", module: "nope", status: "running" },
      { runId: "run-1", module: "corpus", status: "nope" },
      { runId: "run-1", module: "corpus", status: "running", resultEntry: { kind: "nope" } },
    ]) {
      const res = await dispatch(engine, "POST", "/onboarding/guide-preferences/task", body as Record<string, unknown>);
      expect(res.responses[0]!.status).toBe(400);
      expect(res.responses[0]!.error?.code).toBe("INVALID_GUIDE_TASK_POINTER");
    }
    const read = await dispatch(engine, "GET", "/onboarding/guide-preferences");
    expect(prefsOf(read.responses[0]!).preferences).toEqual(defaultGuidePreferences());
  });

  it("tracks active pointer, per-module pointers and run history with result entries", async () => {
    const { engine } = rig();
    const running = await dispatch(engine, "POST", "/onboarding/guide-preferences/task", {
      runId: "run-1",
      module: "corpus",
      status: "running",
      title: "历史对话初筛",
    });
    expect(running.responses[0]!.status).toBe(200);
    const first = prefsOf(running.responses[0]!).preferences;
    expect(first.active_task).toMatchObject({ runId: "run-1", module: "corpus", status: "running", title: "历史对话初筛" });
    expect(typeof first.active_task!.updatedAt).toBe("string");
    expect(first.task_pointers.corpus?.runId).toBe("run-1");
    expect(first.task_pointers.project).toBeNull();
    expect(first.task_pointers.memory).toBeNull();
    expect(first.run_history.length).toBe(1);

    const completed = await dispatch(engine, "POST", "/onboarding/guide-preferences/task", {
      runId: "run-1",
      module: "corpus",
      status: "completed",
      resultEntry: { kind: "analysis", groupKind: "corpus_triage", runId: "run-1", label: "历史对话初筛" },
    });
    expect(completed.responses[0]!.status).toBe(200);
    const second = prefsOf(completed.responses[0]!).preferences;
    expect(second.active_task?.status).toBe("completed");
    expect(second.active_task?.resultEntry).toEqual({
      kind: "analysis",
      groupKind: "corpus_triage",
      runId: "run-1",
      label: "历史对话初筛",
    });
    expect(second.active_task?.startedAt).toBe(first.active_task!.startedAt);
    expect(second.active_task?.title).toBe("历史对话初筛");
    expect(second.run_history.length).toBe(1);

    const memory = await dispatch(engine, "POST", "/onboarding/guide-preferences/task", {
      runId: "run-2",
      module: "memory",
      status: "paused",
      resultEntry: { kind: "library-shelf", documentId: "doc-1" },
    });
    expect(memory.responses[0]!.status).toBe(200);
    const third = prefsOf(memory.responses[0]!).preferences;
    expect(third.active_task?.runId).toBe("run-2");
    expect(third.task_pointers.memory?.runId).toBe("run-2");
    expect(third.task_pointers.corpus).toMatchObject({ runId: "run-1", status: "completed" });
    expect(third.run_history.map((r) => r.runId)).toEqual(["run-1", "run-2"]);
    expect(third.run_history.find((r) => r.runId === "run-1")?.resultEntry?.groupKind).toBe("corpus_triage");
  });

  it("reset clears only guide task pointers; projects / memories / corpus rows / other settings stay", async () => {
    const { dir, storage, engine } = rig();
    // Other module setting + real project, memory and corpus rows.
    storage.setSetting("other_module_pref", { keep: true }, "test");
    const keysBefore = (storage.controlDb.prepare("SELECT key FROM sf_settings_kv ORDER BY key").all() as Array<{ key: string }>).map((r) => r.key);
    const project = okData(
      engine.createProject({ name: "保留的项目", key: "guide-pref-keep", type: "code" }, "owner"),
      "create project",
    );
    okData(
      engine.writeMemory({
        scopeKind: "project",
        scopeId: project.projectId,
        kind: "lesson",
        title: "保留的记忆",
        body: "重置任务指针不应删除这条记忆",
        createdByKind: "human",
        createdById: "human:owner",
      }),
      "write memory",
    );
    // The runtime corpus handle is read-only; seed the fixture through a short-lived writable handle.
    const corpusWriter = openSqlite(join(dir, "corpus.sqlite"), { profile: "corpus_rw" });
    try {
      corpusWriter
        .prepare("INSERT INTO corpus_session (host, session_id, sid8) VALUES (?, ?, ?)")
        .run("dsh", "host-1", "sid8-1");
      corpusWriter
        .prepare(
          `INSERT INTO corpus_segment
            (host, session_id, loc, part, role, occurred_at, text, chars, redacted_count,
             raw_sha256, stored_sha256, byte_from, byte_to, offset_space, ingested_at)
           VALUES (?, ?, ?, 0, 'user', ?, ?, ?, 0, ?, ?, 0, ?, 'utf8', ?)`,
        )
        .run(
          "dsh",
          "host-1",
          "turn-1",
          "2026-12-30T00:00:00.000Z",
          "保留的语料",
          5,
          "a".repeat(64),
          "b".repeat(64),
          15,
          "2026-12-30T00:00:00.000Z",
        );
    } finally {
      corpusWriter.close();
    }

    // Seed card prefs + two task runs.
    expect((await dispatch(engine, "POST", "/onboarding/guide-preferences/card", { version: "phase1", action: "dismiss" })).responses[0]!.status).toBe(200);
    expect((await dispatch(engine, "POST", "/onboarding/guide-preferences/task", { runId: "run-1", module: "project", status: "completed" })).responses[0]!.status).toBe(200);
    expect((await dispatch(engine, "POST", "/onboarding/guide-preferences/task", { runId: "run-2", module: "memory", status: "running" })).responses[0]!.status).toBe(200);

    const counts = () => ({
      projects: (storage.controlDb.prepare("SELECT COUNT(*) AS c FROM sf_projects").get() as { c: number }).c,
      memories: (storage.memoryDb.prepare("SELECT COUNT(*) AS c FROM mem_entries").get() as { c: number }).c,
      corpusSessions: (storage.corpusDb.prepare("SELECT COUNT(*) AS c FROM corpus_session").get() as { c: number }).c,
      corpusSegments: (storage.corpusDb.prepare("SELECT COUNT(*) AS c FROM corpus_segment").get() as { c: number }).c,
    });
    const before = counts();

    const reset = await dispatch(engine, "POST", "/onboarding/guide-preferences/reset", { actor: "owner" });
    expect(reset.responses[0]!.status).toBe(200);
    const afterReset = prefsOf(reset.responses[0]!).preferences;
    expect(afterReset.active_task).toBeNull();
    expect(afterReset.task_pointers).toEqual({ project: null, memory: null, corpus: null });
    expect(afterReset.run_history.map((r) => r.runId)).toEqual(["run-1", "run-2"]);
    expect(afterReset.card_dismissed).toBe(true);
    expect(afterReset.card_dismissed_version).toBe("phase1");
    expect(afterReset.guide_intro_seen).toBe(true);
    expect(afterReset.guide_intro_version).toBe("phase1");

    // Result data and other module settings are untouched.
    expect(counts()).toEqual(before);
    expect(storage.controlDb.prepare("SELECT name FROM sf_projects WHERE key = ?").get("guide-pref-keep")).toEqual({
      name: "保留的项目",
    });
    expect(storage.memoryDb.prepare("SELECT title, body FROM mem_entries WHERE title = ?").get("保留的记忆")).toEqual({
      title: "保留的记忆",
      body: "重置任务指针不应删除这条记忆",
    });
    expect(storage.corpusDb.prepare("SELECT text FROM corpus_segment WHERE session_id = ?").get("host-1")).toEqual({
      text: "保留的语料",
    });
    expect(storage.getSetting("other_module_pref")).toEqual({ keep: true });
    const keysAfter = (storage.controlDb.prepare("SELECT key FROM sf_settings_kv ORDER BY key").all() as Array<{ key: string }>).map((r) => r.key);
    expect(keysAfter.filter((key) => !keysBefore.includes(key))).toEqual([GUIDE_PREFERENCES_SETTINGS_KEY]);

    // Restart (close + reopen the same data dir) keeps preferences, history and results readable.
    storage.close();
    const reopened = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    cleanups.push(() => {
      try {
        reopened.close();
      } catch {
        /* already closed */
      }
    });
    const engine2 = new SuperfishEngine(reopened);
    const readAgain = await dispatch(engine2, "GET", "/onboarding/guide-preferences");
    expect(readAgain.responses[0]!.status).toBe(200);
    const persisted = prefsOf(readAgain.responses[0]!).preferences;
    expect(persisted.active_task).toBeNull();
    expect(persisted.task_pointers).toEqual({ project: null, memory: null, corpus: null });
    expect(persisted.run_history.map((r) => r.runId)).toEqual(["run-1", "run-2"]);
    expect(persisted.card_dismissed).toBe(true);
    expect(persisted.card_dismissed_version).toBe("phase1");
    expect(
      (reopened.controlDb.prepare("SELECT COUNT(*) AS c FROM sf_projects WHERE key = ?").get("guide-pref-keep") as { c: number }).c,
    ).toBe(1);
    expect(
      (reopened.memoryDb.prepare("SELECT COUNT(*) AS c FROM mem_entries WHERE title = ?").get("保留的记忆") as { c: number }).c,
    ).toBe(1);
    expect(
      (reopened.corpusDb.prepare("SELECT COUNT(*) AS c FROM corpus_segment WHERE host = ?").get("dsh") as { c: number }).c,
    ).toBe(1);
  });

  it("malformed stored values in an old database are normalized safely (200 defaults, no crash)", async () => {
    const { storage, engine } = rig();
    const put = (valueJson: string) => {
      storage.controlDb
        .prepare("INSERT OR REPLACE INTO sf_settings_kv (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?)")
        .run(GUIDE_PREFERENCES_SETTINGS_KEY, valueJson, "2026-12-30T00:00:00.000Z", "legacy");
    };
    put(JSON.stringify([1, 2, 3]));
    const arrayRes = await dispatch(engine, "GET", "/onboarding/guide-preferences");
    expect(arrayRes.responses[0]!.status).toBe(200);
    expect(prefsOf(arrayRes.responses[0]!).preferences).toEqual(defaultGuidePreferences());

    put(JSON.stringify({ card_dismissed: true, card_dismissed_version: "phase1", active_task: { runId: 9 } }));
    const partialRes = await dispatch(engine, "GET", "/onboarding/guide-preferences");
    expect(partialRes.responses[0]!.status).toBe(200);
    const partial = prefsOf(partialRes.responses[0]!).preferences;
    expect(partial.card_dismissed).toBe(true);
    expect(partial.card_dismissed_version).toBe("phase1");
    expect(partial.active_task).toBeNull();
    expect(partial.run_history).toEqual([]);
  });

  it("an active task pointer survives a full restart and is returned by GET for resume", async () => {
    const { dir, storage, engine } = rig();
    expect((await dispatch(engine, "POST", "/onboarding/guide-preferences/task", {
      runId: "run-keep",
      module: "corpus",
      status: "paused",
      title: "可继续的粗筛",
      resultEntry: { kind: "analysis", groupKind: "corpus_triage", runId: "run-keep" },
    })).responses[0]!.status).toBe(200);
    storage.close();
    const reopened = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    cleanups.push(() => {
      try {
        reopened.close();
      } catch {
        /* already closed */
      }
    });
    const engine2 = new SuperfishEngine(reopened);
    // A brand-new request context simulates refresh / a different port reading the same store.
    const read = await dispatch(engine2, "GET", "/onboarding/guide-preferences");
    expect(read.responses[0]!.status).toBe(200);
    const restored = prefsOf(read.responses[0]!).preferences;
    expect(restored.active_task).toMatchObject({
      runId: "run-keep",
      module: "corpus",
      status: "paused",
      title: "可继续的粗筛",
    });
    expect(restored.active_task?.resultEntry).toEqual({
      kind: "analysis",
      groupKind: "corpus_triage",
      runId: "run-keep",
    });
    expect(restored.task_pointers.corpus?.runId).toBe("run-keep");
    expect(restored.run_history.length).toBe(1);
  });
});

describe("guide preferences routes · storage failure honesty", () => {
  function fakeEngine(overrides: { getSetting?: (...args: unknown[]) => unknown; updateSettings?: (...args: unknown[]) => unknown }) {
    const getSetting = vi.fn(overrides.getSetting ?? (() => ({ ok: true, data: null, effects: [] })));
    const updateSettings = vi.fn(
      overrides.updateSettings ??
        (() => ({ ok: true, data: { key: GUIDE_PREFERENCES_SETTINGS_KEY, updatedAt: "2026-12-30T00:00:00.000Z" }, effects: [] })),
    );
    return { engine: { getSetting, updateSettings } as unknown as EngineForPanel, getSetting, updateSettings };
  }

  it("GET answers 503 when reading the setting fails (never fakes a 200 default)", async () => {
    const { engine } = fakeEngine({
      getSetting: () => ({ ok: false, code: "SETTING_READ_FAILED", message: "read failed", effects: [] }),
    });
    const res = await dispatch(engine, "GET", "/onboarding/guide-preferences");
    expect(res.handled).toBe(true);
    expect(res.responses[0]!.status).toBe(503);
    expect(res.responses[0]!.error?.code).toBe("GUIDE_PREFERENCES_READ_FAILED");
  });

  it("GET answers 503 when reading throws", async () => {
    const { engine } = fakeEngine({
      getSetting: () => {
        throw new Error("db gone");
      },
    });
    const res = await dispatch(engine, "GET", "/onboarding/guide-preferences");
    expect(res.responses[0]!.status).toBe(503);
    expect(res.responses[0]!.error?.code).toBe("GUIDE_PREFERENCES_READ_FAILED");
  });

  it("POST answers 503 with the failure message when updateSettings fails or throws", async () => {
    const leakedPath = "I:\\Users\\secret\\control.sqlite";
    const failing = fakeEngine({
      updateSettings: () => ({
        ok: false,
        code: "SETTINGS_UPDATE_FAILED",
        message: `disk is full: ${leakedPath} (SQLITE_FULL)`,
        effects: [],
      }),
    });
    const res = await dispatch(failing.engine, "POST", "/onboarding/guide-preferences/card", {
      version: "phase1",
      action: "dismiss",
    });
    expect(res.responses[0]!.status).toBe(503);
    expect(res.responses[0]!.error?.code).toBe("GUIDE_PREFERENCES_UPDATE_FAILED");
    const message = String(res.responses[0]!.error?.message ?? "");
    expect(message.length).toBeGreaterThan(0);
    expect(message).toMatch(/[\u4e00-\u9fff]/);
    expect(message).not.toContain(leakedPath);
    expect(message).not.toContain("Users\\secret");
    expect(message).not.toContain("control.sqlite");
    expect(message).not.toContain("disk is full");
    expect(message).not.toContain("SQLITE");
    expect(failing.updateSettings).toHaveBeenCalledTimes(1);

    // A normal Chinese business failure stays readable and is not replaced by the generic fallback.
    const business = fakeEngine({
      updateSettings: () => ({ ok: false, code: "SETTINGS_UPDATE_FAILED", message: "设置值格式不合法", effects: [] }),
    });
    const businessRes = await dispatch(business.engine, "POST", "/onboarding/guide-preferences/card", {
      version: "phase1",
      action: "dismiss",
    });
    expect(businessRes.responses[0]!.status).toBe(503);
    expect(businessRes.responses[0]!.error?.message).toBe("设置值格式不合法");

    const throwing = fakeEngine({
      updateSettings: () => {
        throw new Error("write boom");
      },
    });
    const res2 = await dispatch(throwing.engine, "POST", "/onboarding/guide-preferences/task", {
      runId: "run-1",
      module: "corpus",
      status: "running",
    });
    expect(res2.responses[0]!.status).toBe(503);
    expect(res2.responses[0]!.error?.code).toBe("GUIDE_PREFERENCES_UPDATE_FAILED");
  });

  it("POST task/reset answer 503 when reading the current preferences fails", async () => {
    const { engine, updateSettings } = fakeEngine({
      getSetting: () => ({ ok: false, code: "SETTING_READ_FAILED", message: "read failed", effects: [] }),
    });
    const task = await dispatch(engine, "POST", "/onboarding/guide-preferences/task", {
      runId: "run-1",
      module: "corpus",
      status: "running",
    });
    expect(task.responses[0]!.status).toBe(503);
    expect(task.responses[0]!.error?.code).toBe("GUIDE_PREFERENCES_READ_FAILED");
    const reset = await dispatch(engine, "POST", "/onboarding/guide-preferences/reset", {});
    expect(reset.responses[0]!.status).toBe(503);
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it("successful writes flush the engine settings effect through the outbox", async () => {
    const effects = [{ kind: "refresh_panel", scope: "settings" }];
    const { engine } = fakeEngine({
      updateSettings: () => ({ ok: true, data: { key: GUIDE_PREFERENCES_SETTINGS_KEY, updatedAt: "2026-12-30T00:00:00.000Z" }, effects }),
    });
    const res = await dispatch(engine, "POST", "/onboarding/guide-preferences/card", {
      version: "phase1",
      action: "dismiss",
    });
    expect(res.responses[0]!.status).toBe(200);
    expect(res.flush).toHaveBeenCalledWith(effects);
  });
});
