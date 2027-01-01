/**
 * First-run privacy gate host wiring (`src/host/index.ts` + `/onboarding/phase1/first-run-gate*`).
 *
 * Boots the real runtime (`applyForTest` over temporary SQLite data dirs + fake Cordis context)
 * and drives the real panel HTTP handler. Proves:
 *  1. Pending gate keeps all four background paths off (auto-brewing, AI worker polling +
 *     schedule_ai_task wake-up, startup backfill + periodic watch) and GET reports the truth.
 *  2. Explicit allow releases the gate and resumes each background service exactly once;
 *     repeated allow is idempotent and changed=false.
 *  3. Legacy DB without a gate row keeps original background behavior; allow is a no-op.
 *  4. Malformed gate rows fail closed (pending true, background off).
 *  5. Invalid triggers (close / dismiss / intro / empty / non-strings) are rejected 400 with
 *     the stored setting byte-for-byte unchanged.
 *  6. Non-owner callers are rejected 403 before state changes.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyForTest, type SuperfishRuntimeHandle } from "../../src/host/index.ts";
import type { PanelRequestHandler, WebServerPeerLike } from "../../src/host/panel-routes.ts";
import { AiTaskWorker } from "../../src/app/ai-task-worker.ts";
import { CorpusBackfillScheduler } from "../../src/app/corpus-backfill-scheduler.ts";
import { SuperfishEngine } from "../../src/domain/engine.ts";
import { SqliteStorage } from "../../src/storage/sqlite-storage.ts";
import {
  FIRST_RUN_GATE_EXPLICIT_TRIGGERS,
  FIRST_RUN_GATE_SETTING_KEY,
} from "../../src/app/onboarding/first-run-gate/index.ts";

const API = "/superfish/api";
const GATE_PATH = "/onboarding/phase1/first-run-gate";
const ALLOW_PATH = `${GATE_PATH}/allow`;
const OWNER_PEER: WebServerPeerLike = { id: "owner-peer", principal: { kind: "owner", id: "human-owner-1" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer", principal: { kind: "pet", id: "pet-1" } };

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
  vi.restoreAllMocks();
});

interface FakeHost {
  readonly ctx: Record<string, unknown>;
  readonly effectCleanups: Array<() => void>;
}

function createFakeHost(options: { readonly llm?: boolean; readonly warnLog?: string[] } = {}): FakeHost {
  const effectCleanups: Array<() => void> = [];
  const ctx: Record<string, unknown> = {
    on(): () => void {
      return () => {};
    },
    get(name: string): unknown {
      return ctx[name];
    },
    effect(fn: () => void | (() => void), label?: string): () => void {
      const cleanup = fn();
      if (label !== "dsh-superfish:runtime" && typeof cleanup === "function") {
        effectCleanups.push(cleanup as () => void);
      }
      return () => {};
    },
    logger: {
      info() {},
      warn(...args: unknown[]) {
        options.warnLog?.push(args.map(String).join(" "));
      },
      error() {},
    },
  };
  if (options.llm !== false) {
    ctx.llm = {
      async *stream() {
        yield { type: "finish", reason: { kind: "stop" } };
      },
      listProviders() {
        return [];
      },
      listModels() {
        return [];
      },
      isModelInCatalog() {
        return true;
      },
    };
  }
  return { ctx, effectCleanups };
}

interface PanelResponse {
  readonly status: number;
  readonly body: any;
  readonly text: string;
}

async function callPanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<PanelResponse> {
  let status = 0;
  let text = "";
  const req = {
    method,
    url: `${API}${path}`,
    headers: {},
    ...(body !== undefined ? { body } : {}),
  } as never;
  const res: any = {
    destroyed: false,
    writeHead(code: number) {
      status = code;
      return this;
    },
    setHeader() {
      return this;
    },
    end(payload?: unknown) {
      text = typeof payload === "string" ? payload : String(payload ?? "");
      return this;
    },
    on() {
      return this;
    },
    once() {
      return this;
    },
    off() {
      return this;
    },
  };
  await handler(req, res, peer);
  let parsedBody: any = null;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    parsedBody = null;
  }
  return { status, body: parsedBody, text };
}

interface BootOptions {
  /** Pre-seed a gate row before the host opens the data dir. */
  readonly preseed?: "legacy" | "malformed-object" | "malformed-pending" | "null-literal" | "released" | "none";
  readonly factoryPreset?: boolean;
  readonly corpusBackfillOnBoot?: boolean;
  readonly aiWorkerEnabled?: boolean;
  readonly warnLog?: string[];
}

function bootHost(options: BootOptions = {}): SuperfishRuntimeHandle {
  const dir = mkdtempSync(join(tmpdir(), "sf-onboarding-hostgate-"));
  if (
    options.preseed === "legacy"
    || options.preseed === "malformed-object"
    || options.preseed === "malformed-pending"
    || options.preseed === "null-literal"
    || options.preseed === "released"
  ) {
    const seedStorage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    try {
      if (options.preseed === "legacy") {
        // An already-seeded database from before the gate existed: factory data present, no gate row.
        const seedEngine = new SuperfishEngine(seedStorage);
        const seeded = seedEngine.applyFactoryPresetOnFirstRun();
        if (!seeded.ok || !seeded.data.applied) {
          throw new Error(`legacy seed failed: ${seeded.ok ? seeded.data.reason : seeded.code}`);
        }
        seedStorage.controlDb.prepare("DELETE FROM sf_settings_kv WHERE key = ?").run(FIRST_RUN_GATE_SETTING_KEY);
        expect(seedStorage.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toBeNull();
      } else if (options.preseed === "malformed-object") {
        seedStorage.setSetting(FIRST_RUN_GATE_SETTING_KEY, {}, "test-seed");
      } else if (options.preseed === "malformed-pending") {
        seedStorage.setSetting(FIRST_RUN_GATE_SETTING_KEY, { pending: "yes" }, "test-seed");
      } else if (options.preseed === "null-literal") {
        seedStorage.controlDb
          .prepare("INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by) VALUES (?, 'null', ?, 'test-seed')")
          .run(FIRST_RUN_GATE_SETTING_KEY, "2026-12-30T00:00:00.000Z");
      } else {
        seedStorage.setSetting(
          FIRST_RUN_GATE_SETTING_KEY,
          {
            pending: false,
            createdAt: "2026-01-01T00:00:00.000Z",
            allowedAt: "2026-01-01T00:01:00.000Z",
            allowedBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
          },
          "test-seed",
        );
      }
    } finally {
      seedStorage.close();
    }
  }
  const host = createFakeHost({ llm: options.aiWorkerEnabled !== false, warnLog: options.warnLog });
  const handle = applyForTest(host.ctx as never, {
    dataDir: dir,
    allowUnauthenticatedLocalOwner: false,
    aiWorkerEnabled: options.aiWorkerEnabled !== false,
    corpusBackfillOnBoot: options.corpusBackfillOnBoot !== false,
    factoryPresetOnBoot: options.factoryPreset === true,
    stationRelayOnBoot: false,
    avatarRunnerOnBoot: false,
    delegationCoordinatorOnBoot: false,
    n1ExecutionOnBoot: false,
  });
  cleanups.push(async () => {
    for (const cleanup of host.effectCleanups.splice(0).reverse()) {
      try {
        cleanup();
      } catch {
        /* best effort */
      }
    }
    try {
      await handle.disposeAsync();
    } catch {
      /* best effort */
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      /* best effort */
    }
  });
  return handle;
}

function installBackgroundSpies() {
  return {
    evolutionInbox: vi.spyOn(SuperfishEngine.prototype, "getEvolutionInbox"),
    startPolling: vi.spyOn(AiTaskWorker.prototype, "startPolling"),
    tick: vi.spyOn(AiTaskWorker.prototype, "tick"),
    scheduleStartupBackfill: vi.spyOn(CorpusBackfillScheduler.prototype, "scheduleStartupBackfill"),
    startPeriodicWatch: vi.spyOn(CorpusBackfillScheduler.prototype, "startPeriodicWatch"),
  };
}

function gateSetting(handle: SuperfishRuntimeHandle): Record<string, unknown> | null {
  const res = handle.engine.getSetting(FIRST_RUN_GATE_SETTING_KEY);
  if (!res.ok) throw new Error(`getSetting failed: ${res.code}: ${res.message}`);
  return res.data;
}

async function flushScheduleAiTask(handle: SuperfishRuntimeHandle, taskId: string): Promise<void> {
  await handle.outbox.flush([{ kind: "schedule_ai_task", taskId, taskKind: "judge" }]);
}

describe("first-run gate host wiring", () => {
  it("pending boot keeps all four background paths off; first explicit allow resumes each once; repeat allow is idempotent", async () => {
    const spies = installBackgroundSpies();
    const handle = bootHost({ factoryPreset: true, corpusBackfillOnBoot: true });

    // Factory preset on a fresh data dir wrote the pending gate; GET reports the live truth.
    expect(gateSetting(handle)).toMatchObject({ pending: true });
    const initialGet = await callPanel(handle.panelHandler, OWNER_PEER, "GET", GATE_PATH);
    expect(initialGet.status).toBe(200);
    expect(initialGet.body.ok).toBe(true);
    expect(initialGet.body.data).toEqual({ pending: true });

    // Boot guards: no auto-brewing tick, no AI polling, no backfill timers, no schedule_ai_task tick.
    expect(spies.evolutionInbox).not.toHaveBeenCalled();
    expect(spies.startPolling).not.toHaveBeenCalled();
    expect(spies.scheduleStartupBackfill).not.toHaveBeenCalled();
    expect(spies.startPeriodicWatch).not.toHaveBeenCalled();
    await flushScheduleAiTask(handle, "pending-task-1");
    expect(spies.tick).not.toHaveBeenCalled();

    // Invalid trigger while pending changes nothing and starts nothing.
    const rejected = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, { trigger: "close" });
    expect(rejected.status).toBe(400);
    expect(gateSetting(handle)).toMatchObject({ pending: true });
    expect(spies.startPolling).not.toHaveBeenCalled();

    // First explicit allow: gate released; every skipped service resumed exactly once.
    const first = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(true);
    expect(first.body.data).toMatchObject({ pending: false, changed: true });
    expect(first.body.data.record).toMatchObject({
      pending: false,
      allowedBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(gateSetting(handle)).toMatchObject({ pending: false, allowedBy: "onboarding.start_task" });
    expect(spies.startPolling).toHaveBeenCalledTimes(1);
    expect(spies.startPolling).toHaveBeenCalledWith(15_000);
    expect(spies.scheduleStartupBackfill).toHaveBeenCalledTimes(1);
    expect(spies.startPeriodicWatch).toHaveBeenCalledTimes(1);
    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);

    const releasedGet = await callPanel(handle.panelHandler, OWNER_PEER, "GET", GATE_PATH);
    expect(releasedGet.status).toBe(200);
    expect(releasedGet.body.data).toEqual({ pending: false });

    // Live live-read guard: the very next schedule_ai_task wake-up now ticks the worker.
    await flushScheduleAiTask(handle, "released-task-1");
    expect(spies.tick).toHaveBeenCalledTimes(1);

    // Repeat allow with the other explicit trigger: idempotent, no duplicate timer / start.
    const second = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
    });
    expect(second.status).toBe(200);
    expect(second.body.ok).toBe(true);
    expect(second.body.data).toMatchObject({ pending: false, changed: false });
    expect(spies.startPolling).toHaveBeenCalledTimes(1);
    expect(spies.scheduleStartupBackfill).toHaveBeenCalledTimes(1);
    expect(spies.startPeriodicWatch).toHaveBeenCalledTimes(1);
    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);
  });

  it("legacy database with no gate row keeps original background boot behavior; allow is a no-op without duplicate timers", async () => {
    const spies = installBackgroundSpies();
    const handle = bootHost({ preseed: "legacy", factoryPreset: false, corpusBackfillOnBoot: true });

    expect(gateSetting(handle)).toBeNull();
    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);
    expect(spies.startPolling).toHaveBeenCalledTimes(1);
    expect(spies.scheduleStartupBackfill).toHaveBeenCalledTimes(1);
    expect(spies.startPeriodicWatch).toHaveBeenCalledTimes(1);

    const initialGet = await callPanel(handle.panelHandler, OWNER_PEER, "GET", GATE_PATH);
    expect(initialGet.status).toBe(200);
    expect(initialGet.body.data).toEqual({ pending: false });

    const allow = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
    });
    expect(allow.status).toBe(200);
    expect(allow.body.ok).toBe(true);
    expect(allow.body.data).toMatchObject({ pending: false, changed: false, record: null });

    // Legacy DB is not written and every timer still exists exactly once.
    expect(gateSetting(handle)).toBeNull();
    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);
    expect(spies.startPolling).toHaveBeenCalledTimes(1);
    expect(spies.scheduleStartupBackfill).toHaveBeenCalledTimes(1);
    expect(spies.startPeriodicWatch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["empty object", "malformed-object"],
    ["non-boolean pending", "malformed-pending"],
    ["JSON null literal", "null-literal"],
  ] as const)("malformed gate row (%s) fails closed until an explicit valid allow", async (_label, preseed) => {
    const spies = installBackgroundSpies();
    const handle = bootHost({ preseed, factoryPreset: false, corpusBackfillOnBoot: true });

    expect(spies.evolutionInbox).not.toHaveBeenCalled();
    expect(spies.startPolling).not.toHaveBeenCalled();
    expect(spies.scheduleStartupBackfill).not.toHaveBeenCalled();
    expect(spies.startPeriodicWatch).not.toHaveBeenCalled();

    const get = await callPanel(handle.panelHandler, OWNER_PEER, "GET", GATE_PATH);
    expect(get.status).toBe(200);
    expect(get.body.data).toEqual({ pending: true });

    await flushScheduleAiTask(handle, "malformed-task-1");
    expect(spies.tick).not.toHaveBeenCalled();

    const allow = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(allow.status).toBe(200);
    expect(allow.body.data).toMatchObject({ pending: false, changed: true });
    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);
    expect(spies.startPolling).toHaveBeenCalledTimes(1);
    expect(spies.scheduleStartupBackfill).toHaveBeenCalledTimes(1);
    expect(spies.startPeriodicWatch).toHaveBeenCalledTimes(1);
    expect((await callPanel(handle.panelHandler, OWNER_PEER, "GET", GATE_PATH)).body.data).toEqual({ pending: false });
  });

  it("rejects close / dismiss / intro / empty / non-string triggers without touching settings, then accepts allow_background once", async () => {
    const spies = installBackgroundSpies();
    const handle = bootHost({ factoryPreset: true, corpusBackfillOnBoot: true });
    const before = JSON.stringify(gateSetting(handle));
    expect(JSON.parse(before)).toMatchObject({ pending: true });

    const invalidBodies: unknown[] = [
      { trigger: "close" },
      { trigger: "dismiss" },
      { trigger: "intro" },
      { trigger: "intro_close" },
      { trigger: "onboarding.close" },
      { trigger: "onboarding.dismiss" },
      { trigger: "onboarding.intro_seen" },
      { trigger: "dont-show" },
      { trigger: "" },
      { trigger: "   " },
      { trigger: " onboarding.start_task" },
      { trigger: "onboarding.start_task " },
      { trigger: 42 },
      { trigger: null },
      { trigger: ["onboarding.start_task"] },
      {},
    ];
    for (const body of invalidBodies) {
      const res = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, body);
      expect(res.status, `body=${JSON.stringify(body)}`).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.data).toBeNull();
      expect(res.body.error.code).toBe("FIRST_RUN_GATE_TRIGGER_NOT_ALLOWED");
      expect(typeof res.body.error.message).toBe("string");
      expect(res.body.error.message.length).toBeGreaterThan(0);
      expect(JSON.stringify(gateSetting(handle))).toBe(before);
    }
    expect(spies.evolutionInbox).not.toHaveBeenCalled();
    expect(spies.startPolling).not.toHaveBeenCalled();
    expect(spies.scheduleStartupBackfill).not.toHaveBeenCalled();
    expect(spies.startPeriodicWatch).not.toHaveBeenCalled();

    const accepted = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
    });
    expect(accepted.status).toBe(200);
    expect(accepted.body.data).toMatchObject({ pending: false, changed: true });
    expect(gateSetting(handle)).toMatchObject({
      pending: false,
      allowedBy: "onboarding.allow_background",
    });
    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);
    expect(spies.startPolling).toHaveBeenCalledTimes(1);
    expect(spies.scheduleStartupBackfill).toHaveBeenCalledTimes(1);
    expect(spies.startPeriodicWatch).toHaveBeenCalledTimes(1);
  });

  it("rejects non-owner callers on GET and POST with no state change and no background start", async () => {
    const spies = installBackgroundSpies();
    const handle = bootHost({ factoryPreset: true, corpusBackfillOnBoot: true });
    const before = JSON.stringify(gateSetting(handle));

    // Authenticated non-owner peer (pet).
    const petGet = await callPanel(handle.panelHandler, PET_PEER, "GET", GATE_PATH);
    expect(petGet.status).toBe(403);
    expect(petGet.body.ok).toBe(false);
    const petPost = await callPanel(handle.panelHandler, PET_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(petPost.status).toBe(403);
    expect(petPost.body.ok).toBe(false);

    // Unauthenticated caller (no peer; allowUnauthenticatedLocalOwner=false in this boot).
    const anonGet = await callPanel(handle.panelHandler, undefined, "GET", GATE_PATH);
    expect(anonGet.status).toBe(403);
    const anonPost = await callPanel(handle.panelHandler, undefined, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
    });
    expect(anonPost.status).toBe(403);

    expect(JSON.stringify(gateSetting(handle))).toBe(before);
    expect(spies.evolutionInbox).not.toHaveBeenCalled();
    expect(spies.startPolling).not.toHaveBeenCalled();
    expect(spies.scheduleStartupBackfill).not.toHaveBeenCalled();
    expect(spies.startPeriodicWatch).not.toHaveBeenCalled();

    // Owner still reads the real pending state afterwards.
    const ownerGet = await callPanel(handle.panelHandler, OWNER_PEER, "GET", GATE_PATH);
    expect(ownerGet.status).toBe(200);
    expect(ownerGet.body.data).toEqual({ pending: true });
  });

  it("already released row reports pending=false at boot and repeated allow stays changed=false without duplicate timers", async () => {
    const spies = installBackgroundSpies();
    const handle = bootHost({ preseed: "released", factoryPreset: false, corpusBackfillOnBoot: true });

    expect((await callPanel(handle.panelHandler, OWNER_PEER, "GET", GATE_PATH)).body.data).toEqual({ pending: false });
    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);
    expect(spies.startPolling).toHaveBeenCalledTimes(1);
    expect(spies.scheduleStartupBackfill).toHaveBeenCalledTimes(1);
    expect(spies.startPeriodicWatch).toHaveBeenCalledTimes(1);

    const allow = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(allow.status).toBe(200);
    expect(allow.body.data).toMatchObject({ pending: false, changed: false });
    expect(allow.body.data.record).toMatchObject({
      pending: false,
      allowedBy: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
      allowedAt: "2026-01-01T00:01:00.000Z",
    });
    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);
    expect(spies.startPolling).toHaveBeenCalledTimes(1);
    expect(spies.scheduleStartupBackfill).toHaveBeenCalledTimes(1);
    expect(spies.startPeriodicWatch).toHaveBeenCalledTimes(1);
  });

  it("resume honors original boot configuration: disabled AI worker / backfill stay off while auto-brewing starts once", async () => {
    const spies = installBackgroundSpies();
    const handle = bootHost({ factoryPreset: true, corpusBackfillOnBoot: false, aiWorkerEnabled: false });

    const allow = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(allow.status).toBe(200);
    expect(allow.body.data).toMatchObject({ pending: false, changed: true });

    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);
    expect(spies.startPolling).not.toHaveBeenCalled();
    expect(spies.scheduleStartupBackfill).not.toHaveBeenCalled();
    expect(spies.startPeriodicWatch).not.toHaveBeenCalled();

    // A repeated allow still does not start the disabled services.
    const again = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
    });
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ pending: false, changed: false });
    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);
    expect(spies.startPolling).not.toHaveBeenCalled();
    expect(spies.scheduleStartupBackfill).not.toHaveBeenCalled();
    expect(spies.startPeriodicWatch).not.toHaveBeenCalled();
  });

  it("seed failure on a fresh DB: pre-lock keeps pending true, all four guards stay off, warn logs only a code, allow resumes once", async () => {
    const spies = installBackgroundSpies();
    const warnLog: string[] = [];
    const proto = SqliteStorage.prototype as any;
    const originalCreateBot = proto.createBot;
    let createBotCalls = 0;
    const createBotSpy = vi.spyOn(proto, "createBot").mockImplementation(function (this: SqliteStorage, ...args: unknown[]) {
      createBotCalls += 1;
      if (createBotCalls === 2) {
        throw new Error("simulated seed failure at I:\\Users\\secret\\control.sqlite");
      }
      return originalCreateBot.apply(this, args);
    });
    const handle = bootHost({ factoryPreset: true, corpusBackfillOnBoot: true, warnLog });
    createBotSpy.mockRestore();
    expect(createBotCalls).toBe(2);

    // Seed rolled back: no factory marker / BOTs, but the pre-lock gate row survived -> pending.
    expect(handle.engine.getSetting("factory_preset_v1").ok).toBe(true);
    const markerRes = handle.engine.getSetting("factory_preset_v1");
    expect(markerRes.ok && markerRes.data).toBeNull();
    expect(handle.engine.getSetting(FIRST_RUN_GATE_SETTING_KEY)).toMatchObject({
      ok: true,
      data: { pending: true, initializing: true },
    });
    expect(spies.evolutionInbox).not.toHaveBeenCalled();
    expect(spies.startPolling).not.toHaveBeenCalled();
    expect(spies.scheduleStartupBackfill).not.toHaveBeenCalled();
    expect(spies.startPeriodicWatch).not.toHaveBeenCalled();
    await flushScheduleAiTask(handle, "seed-failed-task-1");
    expect(spies.tick).not.toHaveBeenCalled();

    // Warn log carries only a short code; never the raw message / path.
    expect(warnLog.some((line) => line.includes("first-run factory seed failed code=FACTORY_PRESET_FAILED"))).toBe(true);
    expect(warnLog.join("\n")).not.toContain("secret");
    expect(warnLog.join("\n")).not.toContain("control.sqlite");
    expect(warnLog.join("\n")).not.toContain("simulated seed failure");

    const get = await callPanel(handle.panelHandler, OWNER_PEER, "GET", GATE_PATH);
    expect(get.status).toBe(200);
    expect(get.body.data).toEqual({ pending: true });

    // Explicit allow after the failed seed releases the surviving pre-lock row and resumes once.
    const allow = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(allow.status).toBe(200);
    expect(allow.body.data).toMatchObject({ pending: false, changed: true });
    expect(spies.startPolling).toHaveBeenCalledTimes(1);
    expect(spies.scheduleStartupBackfill).toHaveBeenCalledTimes(1);
    expect(spies.startPeriodicWatch).toHaveBeenCalledTimes(1);
    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);
    await flushScheduleAiTask(handle, "seed-failed-task-2");
    expect(spies.tick).toHaveBeenCalledTimes(1);
  });

  it("in-memory fail-closed when pre-lock write and seed both fail (no row on disk); allow clears it and resumes once", async () => {
    const spies = installBackgroundSpies();
    const warnLog: string[] = [];
    const proto = SqliteStorage.prototype as any;
    const originalSetSetting = proto.setSetting;
    const originalCreateBot = proto.createBot;
    let createBotCalls = 0;
    const setSpy = vi.spyOn(proto, "setSetting").mockImplementation(function (
      this: SqliteStorage,
      key: string,
      value: Record<string, unknown>,
      updatedBy: string,
    ) {
      if (key === FIRST_RUN_GATE_SETTING_KEY && value.initializing === true) {
        throw new Error("simulated pre-lock write failure");
      }
      return originalSetSetting.call(this, key, value, updatedBy);
    });
    const createSpy = vi.spyOn(proto, "createBot").mockImplementation(function (this: SqliteStorage, ...args: unknown[]) {
      createBotCalls += 1;
      if (createBotCalls === 2) throw new Error("simulated seed failure");
      return originalCreateBot.apply(this, args);
    });
    const handle = bootHost({ factoryPreset: true, corpusBackfillOnBoot: true, warnLog });
    createSpy.mockRestore();
    setSpy.mockRestore();

    // No row survived on disk, yet the same boot stays fail-closed via the in-memory bit.
    const gateRes = handle.engine.getSetting(FIRST_RUN_GATE_SETTING_KEY);
    expect(gateRes.ok && gateRes.data).toBeNull();
    expect(spies.evolutionInbox).not.toHaveBeenCalled();
    expect(spies.startPolling).not.toHaveBeenCalled();
    expect(spies.scheduleStartupBackfill).not.toHaveBeenCalled();
    expect(spies.startPeriodicWatch).not.toHaveBeenCalled();
    await flushScheduleAiTask(handle, "inmemory-task-1");
    expect(spies.tick).not.toHaveBeenCalled();
    const get = await callPanel(handle.panelHandler, OWNER_PEER, "GET", GATE_PATH);
    expect(get.status).toBe(200);
    expect(get.body.data).toEqual({ pending: true });

    // Explicit allow clears the in-memory bit (legacy no-op write) and resumes once.
    const allow = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(allow.status).toBe(200);
    expect(allow.body.data).toMatchObject({ pending: false, changed: false, record: null });
    expect(spies.evolutionInbox).toHaveBeenCalledTimes(1);
    expect(spies.startPolling).toHaveBeenCalledTimes(1);
    expect(spies.scheduleStartupBackfill).toHaveBeenCalledTimes(1);
    expect(spies.startPeriodicWatch).toHaveBeenCalledTimes(1);
    await flushScheduleAiTask(handle, "inmemory-task-2");
    expect(spies.tick).toHaveBeenCalledTimes(1);
    const releasedGet = await callPanel(handle.panelHandler, OWNER_PEER, "GET", GATE_PATH);
    expect(releasedGet.body.data).toEqual({ pending: false });
  });

  it("dispose after allow stops the resumed polling timer and disposes the backfill scheduler", async () => {
    const stopPolling = vi.fn();
    const startPolling = vi.spyOn(AiTaskWorker.prototype, "startPolling").mockReturnValue(stopPolling);
    const disposeScheduler = vi.spyOn(CorpusBackfillScheduler.prototype, "dispose");
    const handle = bootHost({ factoryPreset: true, corpusBackfillOnBoot: true });
    expect(startPolling).not.toHaveBeenCalled();

    const allow = await callPanel(handle.panelHandler, OWNER_PEER, "POST", ALLOW_PATH, {
      trigger: FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
    });
    expect(allow.status).toBe(200);
    expect(startPolling).toHaveBeenCalledTimes(1);
    expect(stopPolling).not.toHaveBeenCalled();

    // Run this host's teardown exactly as the runtime cleanup does (effects + disposeAsync).
    const teardown = cleanups.pop();
    expect(typeof teardown).toBe("function");
    await teardown!();
    expect(stopPolling).toHaveBeenCalledTimes(1);
    expect(disposeScheduler).toHaveBeenCalledTimes(1);
  });
});
