/**
 * Phase-1 onboarding guide preferences service (`tests/onboarding-preferences/guide-preferences-service.test.ts`).
 * Uses a fake engine settings port to lock validation, per-version card state, task pointers,
 * history preservation, pointer-only reset and storage failure honesty.
 */
import { describe, expect, it, vi } from "vitest";
import { OnboardingGuidePreferencesService } from "../../src/app/onboarding/guide-preferences/service.ts";
import {
  GUIDE_PREFERENCES_SETTINGS_KEY,
  GUIDE_PREFERENCE_CURRENT_VERSION,
  defaultGuidePreferences,
  isGuideCardHiddenForVersion,
  normalizeGuidePreferences,
  type GuidePreferencesDoc,
} from "../../src/app/onboarding/guide-preferences/contract.ts";
import type { DomainResult } from "../../src/domain/types.ts";

interface FakeEngine {
  readonly port: {
    getSetting(key: string): DomainResult<Record<string, unknown> | null>;
    updateSettings(key: string, value: Record<string, unknown>, actorId: string, options?: unknown): DomainResult<{ key: string; updatedAt: string }>;
  };
  stored(): Record<string, unknown> | null;
  setStored(value: Record<string, unknown> | null): void;
  updates: Array<{ key: string; value: Record<string, unknown>; actorId: string; options?: unknown }>;
  failRead: boolean;
  throwRead: boolean;
  failWrite: boolean;
  failWriteMessage: string;
  throwWrite: boolean;
}

function makeEngine(initial: Record<string, unknown> | null = null): FakeEngine {
  let current: Record<string, unknown> | null = initial === null ? null : JSON.parse(JSON.stringify(initial));
  const updates: FakeEngine["updates"] = [];
  const state: FakeEngine = {
    port: {
      getSetting(key: string) {
        if (state.throwRead) throw new Error("read boom");
        if (state.failRead) return { ok: false, code: "SETTING_READ_FAILED", message: "read failed", effects: [] };
        return { ok: true, data: current === null ? null : JSON.parse(JSON.stringify(current)), effects: [] };
      },
      updateSettings(key: string, value: Record<string, unknown>, actorId: string, options?: unknown) {
        if (state.throwWrite) throw new Error("write boom");
        if (state.failWrite) return { ok: false, code: "SETTINGS_UPDATE_FAILED", message: state.failWriteMessage, effects: [] };
        updates.push({ key, value: JSON.parse(JSON.stringify(value)), actorId, options });
        current = JSON.parse(JSON.stringify(value));
        return { ok: true, data: { key, updatedAt: "2026-12-30T10:00:00.000Z" }, effects: [{ kind: "refresh_panel", scope: "settings" }] };
      },
    } as FakeEngine["port"],
    stored: () => (current === null ? null : JSON.parse(JSON.stringify(current))),
    setStored(value) {
      current = value === null ? null : JSON.parse(JSON.stringify(value));
    },
    updates,
    failRead: false,
    throwRead: false,
    failWrite: false,
    failWriteMessage: "disk is full",
    throwWrite: false,
  };
  return state;
}

const ATTR = { actorKind: "human" as const };

describe("guide preferences contract normalization", () => {
  it("old database without the key yields safe defaults", () => {
    const doc = normalizeGuidePreferences(null);
    expect(doc).toEqual(defaultGuidePreferences());
    expect(doc.schema_version).toBe(1);
    expect(doc.version).toBe(GUIDE_PREFERENCE_CURRENT_VERSION);
    expect(doc.guide_intro_seen).toBe(false);
    expect(doc.card_dismissed).toBe(false);
    expect(doc.card_completed).toBe(false);
    expect(doc.active_task).toBeNull();
    expect(doc.task_pointers).toEqual({ project: null, memory: null, corpus: null });
    expect(doc.run_history).toEqual([]);
    expect(doc.updated_at).toBeNull();
  });

  it("malformed / partial stored values never throw and never leak invalid pointers", () => {
    expect(normalizeGuidePreferences("garbage")).toEqual(defaultGuidePreferences());
    expect(normalizeGuidePreferences([1, 2, 3])).toEqual(defaultGuidePreferences());
    const partial = normalizeGuidePreferences({
      card_dismissed: true,
      card_dismissed_version: 123,
      guide_intro_seen: "yes",
      active_task: { runId: 5, module: "corpus", status: "running", updatedAt: "2026-12-30T00:00:00.000Z" },
      task_pointers: { corpus: { runId: "ok-1", module: "corpus", status: "bogus", updatedAt: "x" } },
      run_history: [
        "not-an-object",
        { runId: "ok-2", module: "memory", status: "completed", updatedAt: "2026-12-30T00:00:00.000Z", resultEntry: { kind: "weird" } },
      ],
    });
    expect(partial.card_dismissed).toBe(true);
    expect(partial.card_dismissed_version).toBeNull();
    expect(partial.guide_intro_seen).toBe(false);
    expect(partial.active_task).toBeNull();
    expect(partial.task_pointers).toEqual({ project: null, memory: null, corpus: null });
    expect(partial.run_history).toEqual([
      {
        runId: "ok-2",
        module: "memory",
        status: "completed",
        updatedAt: "2026-12-30T00:00:00.000Z",
        startedAt: "2026-12-30T00:00:00.000Z",
        resultEntry: null,
      },
    ]);
  });
});

describe("OnboardingGuidePreferencesService", () => {
  it("dismiss persists guide_intro_seen/version + card_dismissed/version under the dedicated key", () => {
    const engine = makeEngine();
    const service = new OnboardingGuidePreferencesService(engine.port);
    const result = service.markCardAction({ version: "phase1", action: "dismiss" }, "owner", ATTR, "2026-12-30T10:30:00.000Z");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.guide_intro_seen).toBe(true);
    expect(result.data.guide_intro_version).toBe("phase1");
    expect(result.data.guide_intro_seen_at).toBe("2026-12-30T10:30:00.000Z");
    expect(result.data.card_dismissed).toBe(true);
    expect(result.data.card_dismissed_version).toBe("phase1");
    expect(result.data.card_dismissed_at).toBe("2026-12-30T10:30:00.000Z");
    expect(result.data.card_completed).toBe(false);
    expect(isGuideCardHiddenForVersion(result.data, "phase1")).toBe(true);
    expect(isGuideCardHiddenForVersion(result.data, "phase2")).toBe(false);
    expect(engine.updates.length).toBe(1);
    expect(engine.updates[0]!.key).toBe(GUIDE_PREFERENCES_SETTINGS_KEY);
    expect(engine.updates[0]!.key).toBe("onboarding_guide_preferences_v1");
    expect(engine.updates[0]!.actorId).toBe("owner");
    expect(engine.updates[0]!.options).toEqual(ATTR);
    expect(result.effects.length).toBeGreaterThan(0);
    expect(engine.stored()).toMatchObject({
      guide_intro_seen: true,
      guide_intro_version: "phase1",
      card_dismissed: true,
      card_dismissed_version: "phase1",
    });
  });

  it("complete marks card_completed by version and keeps the completed record for reads", () => {
    const engine = makeEngine();
    const service = new OnboardingGuidePreferencesService(engine.port);
    const result = service.markCardAction({ version: "phase1", action: "complete" }, "owner", ATTR, "2026-12-30T10:31:00.000Z");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.card_completed).toBe(true);
    expect(result.data.card_completed_version).toBe("phase1");
    expect(result.data.card_completed_at).toBe("2026-12-30T10:31:00.000Z");
    expect(result.data.card_dismissed).toBe(true);
    expect(result.data.card_dismissed_version).toBe("phase1");
    const read = service.read();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.data.card_completed).toBe(true);
    expect(read.data.card_completed_version).toBe("phase1");
  });

  it("rejects invalid card version/action without writing", () => {
    const engine = makeEngine();
    const service = new OnboardingGuidePreferencesService(engine.port);
    const badVersion = service.markCardAction({ version: "bad version!", action: "dismiss" }, "owner", ATTR);
    expect(badVersion.ok).toBe(false);
    if (!badVersion.ok) expect(badVersion.code).toBe("INVALID_GUIDE_VERSION");
    const badAction = service.markCardAction({ version: "phase1", action: "reset" as never }, "owner", ATTR);
    expect(badAction.ok).toBe(false);
    if (!badAction.ok) expect(badAction.code).toBe("INVALID_GUIDE_CARD_ACTION");
    expect(engine.updates.length).toBe(0);
  });

  it("tracks task pointers per module, keeps run history and preserves startedAt across updates", () => {
    const engine = makeEngine();
    const service = new OnboardingGuidePreferencesService(engine.port);
    const run1 = service.updateTask(
      { runId: "run-1", module: "corpus", status: "running", title: "历史对话初筛" },
      "owner",
      ATTR,
      "2026-12-30T10:40:00.000Z",
    );
    expect(run1.ok).toBe(true);
    if (!run1.ok) return;
    expect(run1.data.active_task).toMatchObject({
      runId: "run-1",
      module: "corpus",
      status: "running",
      updatedAt: "2026-12-30T10:40:00.000Z",
      startedAt: "2026-12-30T10:40:00.000Z",
      title: "历史对话初筛",
    });
    expect(run1.data.task_pointers.corpus?.runId).toBe("run-1");
    expect(run1.data.task_pointers.project).toBeNull();
    expect(run1.data.run_history.length).toBe(1);

    const done = service.updateTask(
      {
        runId: "run-1",
        module: "corpus",
        status: "completed",
        resultEntry: { kind: "analysis", groupKind: "corpus_triage", runId: "run-1", label: "历史对话初筛" },
      },
      "owner",
      ATTR,
      "2026-12-30T10:45:00.000Z",
    );
    expect(done.ok).toBe(true);
    if (!done.ok) return;
    expect(done.data.run_history.length).toBe(1);
    expect(done.data.active_task).toMatchObject({
      runId: "run-1",
      status: "completed",
      updatedAt: "2026-12-30T10:45:00.000Z",
      startedAt: "2026-12-30T10:40:00.000Z",
      title: "历史对话初筛",
    });
    expect(done.data.active_task?.resultEntry).toEqual({
      kind: "analysis",
      groupKind: "corpus_triage",
      runId: "run-1",
      label: "历史对话初筛",
    });

    const run2 = service.updateTask(
      { runId: "run-2", module: "memory", status: "running" },
      "owner",
      ATTR,
      "2026-12-30T10:50:00.000Z",
    );
    expect(run2.ok).toBe(true);
    if (!run2.ok) return;
    expect(run2.data.active_task?.runId).toBe("run-2");
    expect(run2.data.task_pointers.memory?.runId).toBe("run-2");
    expect(run2.data.task_pointers.corpus).toMatchObject({ runId: "run-1", status: "completed" });
    expect(run2.data.run_history.map((record) => record.runId)).toEqual(["run-1", "run-2"]);

    // A background run update (active:false) must not steal the active pointer.
    const background = service.updateTask(
      { runId: "run-1", module: "corpus", status: "stopped", active: false },
      "owner",
      ATTR,
      "2026-12-30T10:55:00.000Z",
    );
    expect(background.ok).toBe(true);
    if (!background.ok) return;
    expect(background.data.active_task?.runId).toBe("run-2");
    expect(background.data.task_pointers.corpus?.status).toBe("stopped");
    expect(background.data.run_history.length).toBe(2);
    expect(background.data.run_history.find((record) => record.runId === "run-1")?.startedAt).toBe(
      "2026-12-30T10:40:00.000Z",
    );
  });

  it("rejects invalid task pointer inputs without writing", () => {
    const engine = makeEngine();
    const service = new OnboardingGuidePreferencesService(engine.port);
    const cases: unknown[] = [
      null,
      {},
      { runId: "run-1", module: "other", status: "running" },
      { runId: "run-1", module: "project", status: "idle" },
      { runId: "bad run id", module: "project", status: "running" },
      { runId: "run-1", module: "project", status: "running", resultEntry: { kind: "not-a-kind" } },
      { runId: "run-1", module: "project", status: "running", active: "yes" },
    ];
    for (const input of cases) {
      const result = service.updateTask(input, "owner", ATTR);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("INVALID_GUIDE_TASK_POINTER");
    }
    expect(engine.updates.length).toBe(0);
  });

  it("reset clears only active pointer + task pointers; history, card/intro prefs and version stay", () => {
    const engine = makeEngine();
    const service = new OnboardingGuidePreferencesService(engine.port);
    expect(service.markCardAction({ version: "phase1", action: "dismiss" }, "owner", ATTR, "2026-12-30T10:30:00.000Z").ok).toBe(true);
    expect(service.updateTask({ runId: "run-1", module: "project", status: "completed" }, "owner", ATTR, "2026-12-30T10:40:00.000Z").ok).toBe(true);
    expect(service.updateTask({ runId: "run-2", module: "memory", status: "running" }, "owner", ATTR, "2026-12-30T10:50:00.000Z").ok).toBe(true);
    const result = service.resetTaskPointers("owner", ATTR, "2026-12-30T11:00:00.000Z");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.active_task).toBeNull();
    expect(result.data.task_pointers).toEqual({ project: null, memory: null, corpus: null });
    expect(result.data.run_history.map((record) => record.runId)).toEqual(["run-1", "run-2"]);
    expect(result.data.card_dismissed).toBe(true);
    expect(result.data.card_dismissed_version).toBe("phase1");
    expect(result.data.guide_intro_seen).toBe(true);
    expect(result.data.guide_intro_version).toBe("phase1");
    expect(result.data.version).toBe("phase1");
    expect(result.data.updated_at).toBe("2026-12-30T11:00:00.000Z");
  });

  it("caps run history at 100 while keeping the newest runs", () => {
    const engine = makeEngine();
    const service = new OnboardingGuidePreferencesService(engine.port);
    for (let i = 0; i < 105; i += 1) {
      const result = service.updateTask(
        { runId: `run-${i}`, module: "corpus", status: "completed" },
        "owner",
        ATTR,
        `2026-12-30T11:${String(i % 60).padStart(2, "0")}:00.000Z`,
      );
      expect(result.ok).toBe(true);
    }
    const read = service.read();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.data.run_history.length).toBe(100);
    expect(read.data.run_history[0]!.runId).toBe("run-5");
    expect(read.data.run_history[99]!.runId).toBe("run-104");
  });

  it("read failures return an honest error and never write", () => {
    const engine = makeEngine();
    const service = new OnboardingGuidePreferencesService(engine.port);
    engine.failRead = true;
    const read = service.read();
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.code).toBe("GUIDE_PREFERENCES_READ_FAILED");
    const card = service.markCardAction({ version: "phase1", action: "dismiss" }, "owner", ATTR);
    expect(card.ok).toBe(false);
    if (!card.ok) expect(card.code).toBe("GUIDE_PREFERENCES_READ_FAILED");
    const task = service.updateTask({ runId: "run-1", module: "corpus", status: "running" }, "owner", ATTR);
    expect(task.ok).toBe(false);
    const reset = service.resetTaskPointers("owner", ATTR);
    expect(reset.ok).toBe(false);
    expect(engine.updates.length).toBe(0);

    engine.failRead = false;
    engine.throwRead = true;
    const thrown = service.read();
    expect(thrown.ok).toBe(false);
    if (!thrown.ok) expect(thrown.code).toBe("GUIDE_PREFERENCES_READ_FAILED");
  });

  it("write failures are reported truthfully (domain failure and thrown error)", () => {
    const engine = makeEngine();
    const service = new OnboardingGuidePreferencesService(engine.port);
    engine.failWrite = true;
    const failed = service.markCardAction({ version: "phase1", action: "dismiss" }, "owner", ATTR);
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(failed.code).toBe("GUIDE_PREFERENCES_UPDATE_FAILED");
      // Raw low-level IO text ("disk is full") is not human-facing copy: replaced with a safe
      // Chinese fallback, never echoed verbatim.
      expect(failed.message).toBe("新手引导偏好没有保存成功，请稍后重试。");
      expect(failed.message).not.toContain("disk is full");
    }
    expect(engine.stored()).toBeNull();
    engine.failWrite = false;
    engine.throwWrite = true;
    const thrown = service.updateTask({ runId: "run-1", module: "corpus", status: "running" }, "owner", ATTR);
    expect(thrown.ok).toBe(false);
    if (!thrown.ok) expect(thrown.code).toBe("GUIDE_PREFERENCES_UPDATE_FAILED");
  });

  it("keeps readable Chinese business failures but strips absolute paths / SQLite details from update failures", () => {
    const engine = makeEngine();
    const service = new OnboardingGuidePreferencesService(engine.port);
    engine.failWrite = true;
    engine.failWriteMessage = "设置值格式不合法";
    const business = service.markCardAction({ version: "phase1", action: "dismiss" }, "owner", ATTR);
    expect(business.ok).toBe(false);
    if (!business.ok) expect(business.message).toBe("设置值格式不合法");

    engine.failWriteMessage =
      "写入失败：I:\\Users\\secret\\control.sqlite: SQLITE_BUSY constraint failed";
    const leaked = service.updateTask({ runId: "run-1", module: "corpus", status: "running" }, "owner", ATTR);
    expect(leaked.ok).toBe(false);
    if (!leaked.ok) {
      expect(leaked.code).toBe("GUIDE_PREFERENCES_UPDATE_FAILED");
      expect(leaked.message).not.toContain("Users\\secret");
      expect(leaked.message).not.toContain("control.sqlite");
      expect(leaked.message).not.toContain("SQLITE");
      expect(leaked.message).toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it("only touches its dedicated settings key", () => {
    const engine = makeEngine({ other_module: { keep: true } });
    const service = new OnboardingGuidePreferencesService(engine.port);
    expect(service.markCardAction({ version: "phase1", action: "dismiss" }, "owner", ATTR).ok).toBe(true);
    expect(engine.updates.every((update) => update.key === GUIDE_PREFERENCES_SETTINGS_KEY)).toBe(true);
    expect(engine.updates.some((update) => update.key === "other_module")).toBe(false);
    const doc = engine.stored() as unknown as GuidePreferencesDoc;
    expect(doc.card_dismissed).toBe(true);
  });
});
