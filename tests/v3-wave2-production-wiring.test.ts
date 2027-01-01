import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import { N1ProjectFollowService, type N1FollowPorts } from "../src/app/projects/n1-project-follow-service.ts";
import { N1ExecutionBridge, type N1BridgePortInput, type N1BridgePortResult } from "../src/app/orchestration/n1-execution-bridge.ts";
import { OneSelfService, ONE_SELF_DEMO_MODE_LABEL } from "../src/app/one-self/service.ts";
import { panelAttribution, type PanelRouteDeps } from "../src/host/route-helpers.ts";
import { createN1ExecutionObserver } from "../src/host/routes/n1-project-routes.ts";
import { getOrCreateSampleV3Runtime, getCachedSampleV3Runtime, disposeSampleV3Runtime } from "../src/host/routes/sample-v3-dispatch.ts";
import { createPanelRequestHandler } from "../src/host/panel-routes.ts";
import { installSharedMemoryContext, renderSharedNotesSection, SHARED_NOTES_MAX_CHARS } from "../src/host/shared-memory-context.ts";
import {
  createN1ExecutionDueTicker,
  createWave2AcpExecutionPort,
  createWave2DeliverySnapshotHandler,
  createWave2ExecutionPorts,
  createWave2OneSelfModelPort,
  createWave2Sample3Ports,
} from "../src/host/adapters/wave2-production-ports.ts";
import { PersistentAcpClientPool } from "../src/host/acp-prototype/PersistentAcpClientPool.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function openControl() {
  const dir = mkdtempSync(join(tmpdir(), "sf-wave2-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanup.push(() => storage.close());
  const db = storage.controlDb;
  ensureMigrations(db, "control");
  const engine = new SuperfishEngine(storage);
  return { dir, storage, db, engine };
}

function aSession(engine: SuperfishEngine, hostId: string) {
  const bot = engine.createBot({ name: `伙伴-${hostId}` }, "owner");
  if (!bot.ok) throw new Error(bot.message);
  const s = engine.upsertSession({ host: "dsh", sessionId: hostId, title: hostId, botId: bot.data.botId, status: "idle", skipAutoMatch: true });
  if (!s.ok) throw new Error(s.message);
  return { ...s.data, botId: bot.data.botId };
}

function addNote(db: SqliteStorage["controlDb"], id: string, sessionUid: string, title: string, body: string,
  extra: { share?: number; done?: number; deletedAt?: string | null } = {}) {
  db.prepare(`INSERT INTO sf_rail_session_notes
    (note_id, session_uid, title, body, share_with_bot, done, deleted_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(id, sessionUid, title, body, extra.share ?? 0, extra.done ?? 0,
    extra.deletedAt ?? null, "2026-12-27T00:00:00.000Z", "2026-12-27T00:00:00.000Z");
}

function promptHost() {
  const entries: Array<{ text: (ctx?: unknown) => string }> = [];
  const ctx = {
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
    systemPrompt: { context: (entry: { text: (ctx?: unknown) => string }) => { entries.push(entry); return () => {}; } },
  };
  const warnings: unknown[] = [];
  return { ctx, entries, warnings };
}

function panelCall(handler: (req: unknown, res: unknown, peer?: unknown) => Promise<void>, method: string, url: string, body?: unknown) {
  let parsed: { ok?: boolean; data?: any; error?: any } | null = null;
  let httpStatus = 0;
  const res = {
    writeHead(code: number) { httpStatus = code; return this; }, setHeader() { return this; }, end(text: unknown) {
      try { parsed = JSON.parse(String(text)); } catch { parsed = null; }
    },
  };
  return handler({ method, url, body }, res).then(() => ({ ...(parsed ?? {}), __httpStatus: httpStatus }));
}

describe("Wave 2 IN-014: shared session notes enter the bot context only when shared", () => {
  it("injects only this session's share_with_bot=1, not-deleted, not-done notes, and only after the switch is on", () => {
    const { db, engine } = openControl();
    const s1 = aSession(engine, "wave2-notes-1");
    const s2 = aSession(engine, "wave2-notes-2");
    addNote(db, "note-a", s1.sessionUid, "私有便签甲", "这是只给主人看的私有正文", { share: 0 });
    addNote(db, "note-b", s1.sessionUid, "共享便签乙", "这是共享给伙伴的正文", { share: 1 });
    addNote(db, "note-c1", s1.sessionUid, "已删共享便签", "删除后的正文不应出现", { share: 1, deletedAt: "2026-12-26T00:00:00.000Z" });
    addNote(db, "note-c2", s1.sessionUid, "已完成共享便签", "完成后的正文不应出现", { share: 1, done: 1 });

    const host = promptHost();
    const dispose = installSharedMemoryContext({ ctx: host.ctx as never, engine, mode: "bot-only", controlDb: db });
    try {
      const entry = host.entries[0]!;
      const out = entry.text({ session: { id: "wave2-notes-1" } });
      expect(out).toContain("共享便签乙");
      expect(out).toContain("这是共享给伙伴的正文");
      expect(out).not.toContain("私有便签甲");
      expect(out).not.toContain("只给主人看的私有正文");
      expect(out).not.toContain("已删共享便签");
      expect(out).not.toContain("已完成共享便签");
      // Another session cannot see session 1's shared note.
      expect(entry.text({ session: { id: "wave2-notes-2" } })).not.toContain("共享便签乙");

      // share_with_bot 0 -> 1: the note only appears on the next assembly.
      db.prepare("UPDATE sf_rail_session_notes SET share_with_bot=1 WHERE note_id='note-a'").run();
      const after = entry.text({ session: { id: "wave2-notes-1" } });
      expect(after).toContain("私有便签甲");
      expect(after).toContain("这是只给主人看的私有正文");
    } finally { dispose(); }
  });

  it("keeps the no-notes output byte-identical and tolerates a missing notes table", () => {
    const { db, engine } = openControl();
    const s1 = aSession(engine, "wave2-notes-baseline");
    const host = promptHost();
    const dispose = installSharedMemoryContext({ ctx: host.ctx as never, engine, mode: "bot-only", controlDb: db });
    try {
      const entry = host.entries[0]!;
      const bundle = engine.assembleInjectContext({ botId: s1.botId, projectId: null, sessionUid: s1.sessionUid, mode: "bot-only" });
      if (!bundle.ok) throw new Error(bundle.message);
      const expected = [bundle.data.staticPrefix, bundle.data.dynamicContext].map(s => s.trim()).filter(Boolean).join("\n\n");
      expect(entry.text({ session: { id: "wave2-notes-baseline" } })).toBe(expected);

      db.exec("DROP TABLE sf_rail_session_notes");
      expect(() => entry.text({ session: { id: "wave2-notes-baseline" } })).not.toThrow();
      expect(entry.text({ session: { id: "wave2-notes-baseline" } })).toBe(expected);
    } finally { dispose(); }
  });

  it("caps the shared-notes block at 20 notes / 4000 chars and states how many were omitted", () => {
    const notes = Array.from({ length: 25 }, (_, i) => ({ noteId: `n-${i}`, title: `标题 ${i}`, body: "很长的一段共享正文".repeat(12) }));
    const block = renderSharedNotesSection(notes);
    expect(block.length).toBeLessThanOrEqual(SHARED_NOTES_MAX_CHARS);
    expect(block).toContain("【本会话共享便签】");
    expect(block).toMatch(/另有 \d+ 条未展开/);
    expect(renderSharedNotesSection([])).toBe("");
  });

  it("production default mode from cordis.patch.yml is bot-only and really injects shared notes", () => {
    const yml = readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
    expect(yml).toMatch(/sharedMemoryInjection:\s*"?bot-only"?/);
    const { db, engine } = openControl();
    const s = aSession(engine, "wave2-default-mode");
    const host = promptHost();
    const dispose = installSharedMemoryContext({ ctx: host.ctx as never, engine, mode: "bot-only", controlDb: db });
    try {
      const entry = host.entries[0]!;
      const bundle = engine.assembleInjectContext({ botId: s.botId, projectId: null, sessionUid: s.sessionUid, mode: "bot-only" });
      if (!bundle.ok) throw new Error(bundle.message);
      const expected = [bundle.data.staticPrefix, bundle.data.dynamicContext].map(x => x.trim()).filter(Boolean).join("\n\n");
      expect(entry.text({ session: { id: "wave2-default-mode" } })).toBe(expected);
      addNote(db, "note-default-mode", s.sessionUid, "默认模式共享便签", "默认 bot-only 模式也要能看到", { share: 1 });
      const after = entry.text({ session: { id: "wave2-default-mode" } });
      expect(after).toContain("默认模式共享便签");
      expect(after.startsWith(expected + "\n\n")).toBe(true);
    } finally { dispose(); }
  });
});

describe("Wave 2 W1-D: One Self modelPort reads the real DSH LLM stream (never a canned reply)", () => {
  it("maps DSH text chunks to ModelChunk text with no duplicate appends", async () => {
    const calls: unknown[] = [];
    const llm = {
      stream: vi.fn((request: unknown) => {
        calls.push(request);
        return (async function* () {
          yield { type: "text-delta", delta: "你" };
          yield { type: "text-delta", delta: "好" };
          yield { type: "text", text: "，世界" };
          yield { type: "finish", reason: { kind: "stop" } };
        })();
      }),
    };
    const port = createWave2OneSelfModelPort({
      llm: llm as never,
      agentDefaultModel: { currentSelection: () => ({ provider: "test-provider", model: "test-model" }) } as never,
      engine: { listDeciders: () => ({ ok: false }), recordDeciderCall: () => undefined } as never,
    });
    expect(port).not.toBeNull();
    const controller = new AbortController();
    const chunks: unknown[] = [];
    for await (const chunk of port!({ turnId: "t1", message: "你好", preferences: ["偏好"], signal: controller.signal,
      surface: "main", history: [{ role: "user", text: "前文" }, { role: "assistant", text: "回应" }] })) chunks.push(chunk);
    expect(chunks).toEqual([{ type: "text", text: "你" }, { type: "text", text: "好" }, { type: "text", text: "，世界" }]);
    expect(chunks.map((c) => (c as { text: string }).text).join("")).toBe("你好，世界");
    expect(calls).toHaveLength(1);
    const request = calls[0] as { provider: string; model: string; messages: Array<{ role: string; content: Array<{ text: string }> }>; system: string };
    expect(request.provider).toBe("test-provider");
    expect(request.model).toBe("test-model");
    expect(request.messages.map(m => m.role)).toEqual(["user", "assistant", "user"]);
    expect(request.messages.at(-1)!.content[0]!.text).toBe("你好");
    expect(request.system).toContain("偏好");
  });

  it("does not fabricate a model when llm or llm.stream is missing: real One Self runtime is honest 503", async () => {
    const { dir, db, engine } = openControl();
    const runtime = getOrCreateSampleV3Runtime({ db, dataDir: dir });
    try {
      expect(runtime.sample3.preview).toBe(false);
      await expect(runtime.sample3.oneSelf.postChat({ message: "在吗" })).rejects
        .toMatchObject({ status: 503, code: "MODEL_NOT_CONFIGURED" });
      expect(createWave2OneSelfModelPort({ llm: null })).toBeNull();
      expect(createWave2OneSelfModelPort({ llm: {} as never })).toBeNull();
      const ports = createWave2Sample3Ports({ engine, controlDb: db, llm: null });
      expect(ports.modelPort).toBeUndefined();
      expect(ports.projectPort).toBeTruthy();
      expect(ports.evolutionPort).toBeTruthy();
      expect(ports.ingestPorts).toBeTruthy();
    } finally { runtime.dispose(); }
  });

  it("runs a real modelPort spy through getOrCreateSampleV3Runtime with preview=false", async () => {
    const { dir, db } = openControl();
    const modelPort = vi.fn(async function* (input: { message: string }) {
      yield { type: "text" as const, text: `真回复：${input.message}` };
    });
    const runtime = getOrCreateSampleV3Runtime({ db, dataDir: dir, modelPort: modelPort as never });
    try {
      expect(runtime.sample3.preview).toBe(false);
      const view = await runtime.sample3.oneSelf.postChat({ message: "测试一下" });
      expect(modelPort).toHaveBeenCalledTimes(1);
      expect(view.messages.at(-1)).toMatchObject({ role: "assistant", text: "真回复：测试一下", kind: "text" });
    } finally { runtime.dispose(); }
  });

  it("reaches the sample3 modelPort through createPanelRequestHandler's real /v3 dependency chain", async () => {
    const { dir, db, engine } = openControl();
    const modelPort = vi.fn(async function* (input: { message: string }) {
      yield { type: "text" as const, text: `链上：${input.message}` };
    });
    const handler = createPanelRequestHandler({
      prefix: "/superfish/api", engine: engine as never, ctx: {}, outbox: new EffectsOutbox(),
      controlDb: db, dataDir: dir, allowUnauthenticatedLocalOwner: true,
      sample3Ports: () => ({ modelPort: modelPort as never }),
    } as never);
    try {
      const response = await panelCall(handler, "POST", "/superfish/api/v3/home/chat", { message: "走真链路" });
      expect(response?.ok).toBe(true);
      expect(modelPort).toHaveBeenCalledTimes(1);
      expect(response?.data.messages.at(-1)).toMatchObject({ role: "assistant", text: "链上：走真链路" });
    } finally { disposeSampleV3Runtime(db); }
  });

  it("O2: first request before llm readiness gets 503 MODEL_NOT_CONFIGURED; after llm appears the cached runtime refreshes and succeeds", async () => {
    const { dir, db, engine } = openControl();
    let ready = false;
    const modelPort = vi.fn(async function* (input: { message: string }) {
      yield { type: "text" as const, text: `晚到模型：${input.message}` };
    });
    const handler = createPanelRequestHandler({
      prefix: "/superfish/api", engine: engine as never, ctx: {}, outbox: new EffectsOutbox(),
      controlDb: db, dataDir: dir, allowUnauthenticatedLocalOwner: true,
      sample3Ports: () => (ready ? { modelPort: modelPort as never } : {}),
    } as never);
    try {
      const first = await panelCall(handler, "POST", "/superfish/api/v3/home/chat", { message: "早到了" });
      expect(first.__httpStatus).toBe(503);
      expect(first.ok).toBe(false);
      expect(first.error?.code).toBe("MODEL_NOT_CONFIGURED");
      ready = true;
      const second = await panelCall(handler, "POST", "/superfish/api/v3/home/chat", { message: "现在呢" });
      expect(second.__httpStatus).toBe(200);
      expect(second.ok).toBe(true);
      expect(modelPort).toHaveBeenCalledTimes(1);
      expect(second.data.messages.at(-1)).toMatchObject({ role: "assistant", text: "晚到模型：现在呢", kind: "text" });
      // Response JSON cannot carry the runtime object; its preview-related field is demoModeLabel
      // (preview true => ONE_SELF_DEMO_MODE_LABEL). The cached runtime itself is also preview=false.
      expect(second.data.demoModeLabel).toBe("主页对话");
      expect(second.data.demoModeLabel).not.toBe(ONE_SELF_DEMO_MODE_LABEL);
      expect(getCachedSampleV3Runtime(db)?.sample3.preview).toBe(false);
    } finally { disposeSampleV3Runtime(db); }
  });

  it("Y1: a stream that ends without a finish chunk fails instead of counting as a complete reply", async () => {
    const { db, engine } = openControl();
    const llm = { stream: () => (async function* () { yield { type: "text-delta", delta: "半截" }; })() };
    const port = createWave2OneSelfModelPort({ llm: llm as never,
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) } as never, engine });
    await expect((async () => { for await (const _ of port!({ turnId: "t", message: "说完整", preferences: [], signal: new AbortController().signal,
      surface: "main", history: [] })) { /* drain */ } })()).rejects.toThrow(/llm_finish_missing/);
    const service = new OneSelfService({ db, modelPort: port! });
    const view = await service.postChat({ message: "说完整" });
    expect(view.state).toBe("failed");
    expect(view.messages.at(-1)).toMatchObject({ role: "assistant", kind: "failed", text: "半截" });
    service.dispose();
  });

  it("Y2: real modelPort + real OneSelfService persists the exact concatenated chunk text", async () => {
    const { db, engine } = openControl();
    const llm = { stream: vi.fn(() => (async function* () {
      yield { type: "text-delta", delta: "第一段" };
      yield { type: "delta", delta: "｜" };
      yield { type: "text-delta", delta: "第二段" };
      yield { type: "finish", reason: { kind: "stop" } };
    })()) };
    const port = createWave2OneSelfModelPort({ llm: llm as never,
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) } as never, engine });
    const service = new OneSelfService({ db, modelPort: port! });
    const view = await service.postChat({ message: "请看" });
    expect(view.state).toBe("completed");
    expect(view.messages.at(-1)).toMatchObject({ role: "assistant", kind: "text", text: "第一段｜第二段" });
    expect(llm.stream).toHaveBeenCalledTimes(1);
    service.dispose();
  });
});

function acpSeatFixture(adapters: {
  now: () => string; checkIntervalMs: number; leaseMs: number; acp: (input: N1BridgePortInput) => Promise<N1BridgePortResult>;
}) {
  const f = openControl();
  const calls: N1BridgePortInput[] = [];
  const acp = vi.fn(async (input: N1BridgePortInput) => { calls.push(input); return adapters.acp(input); });
  const bridge = new N1ExecutionBridge(f.db, { ...adapters, acp });
  const service = new N1ProjectFollowService({
    controlDb: f.db, engine: f.engine, actor: panelAttribution(true, "owner"), prompt: vi.fn(async () => { throw new Error("legacy must not run"); }) as never,
    executionBridge: bridge,
  });
  return { ...f, calls, acp, bridge, service };
}

describe("Wave 2 W1-C: ACP execution port stays honest and the due ticker drives collectDue", () => {
  it("returns a typed failed result without throwing when ACP launch config is missing or the connection fails", async () => {
    const pool = new PersistentAcpClientPool({ graceMs: 200, timeoutMs: 1_000, launch: async () => { throw new Error("ENOENT wave2-no-such-command"); } });
    cleanup.push(() => pool.shutdown(0));
    const input = { kind: "commission", text: "请交付", requestId: "n1-x", executionId: "exec-1", attempt: 1,
      plan: { sessionUid: "su", modelRef: null } } as unknown as N1BridgePortInput;
    const noConfig = createWave2AcpExecutionPort({ pool });
    const r1 = await noConfig(input);
    expect(r1).toMatchObject({ status: "failed", confirmed: false });
    expect(r1.message).toContain("未配置");

    const badLaunch = createWave2AcpExecutionPort({ pool, launch: { command: "x", cwd: process.cwd(), permissionPolicy: "reject" } });
    const r2 = await badLaunch(input);
    expect(r2.status).toBe("failed");
    expect(r2.confirmed).toBe(false);
    expect(r2).not.toMatchObject({ confirmed: true });
  });

  it("keeps a missing-launch ACP bridge dispatch as an honest delivery failure (never confirmed)", async () => {
    const f = openControl();
    const execution = createWave2ExecutionPorts({});
    cleanup.push(() => execution.dispose());
    const acp = execution.n1Execution.acp!;
    const direct = await acp({ kind: "commission", text: "x", requestId: "n1-x", executionId: "e", attempt: 1,
      plan: { sessionUid: "su", modelRef: null } } as unknown as N1BridgePortInput);
    expect(direct).toMatchObject({ status: "failed", confirmed: false });

    const service = new N1ProjectFollowService({
      controlDb: f.db, engine: f.engine, actor: panelAttribution(true, "owner"),
      prompt: vi.fn(async () => { throw new Error("no legacy"); }) as never,
      executionBridge: new N1ExecutionBridge(f.db, { acp }),
    });
    const p = await service.createProject({ name: "W2 ACP 诚实失败" });
    const bot = f.engine.createBot({ name: "伙伴-acp" }, "owner");
    if (!bot.ok) throw new Error(bot.message);
    const seat = f.engine.upsertSession({ host: "dsh", sessionId: "wave2-acp-seat", title: "acp", botId: bot.data.botId, status: "idle", skipAutoMatch: true });
    if (!seat.ok) throw new Error(seat.message);
    await service.bindProjectSessions(p.id, { hostSessionIds: ["wave2-acp-seat"] });
    await service.updateProjectSession(p.id, seat.data.sessionUid, { locationGroup: "local", executorKind: "codex", executorModel: "m1", shareRule: "none" });
    const item = await service.createOutcome(p.id, { name: "封面", spec: "图", teamSessionUids: [seat.data.sessionUid] });
    expect(item.events[0]!.text).toContain("投递失败");
    expect(item.status).not.toBe("running");
  });

  it("maps a real ACP prompt return to a trusted delivery event only when the sink admits it", async () => {
    const fakeClient = {
      newSession: vi.fn(async () => "acp-session-1"),
      readModel: () => null,
      prompt: vi.fn(async () => ({ text: "ACP 成品文本", stopReason: "end_turn" })),
    };
    const pool = { acquire: vi.fn(async () => fakeClient) } as unknown as PersistentAcpClientPool;
    const launch = { command: "x", cwd: process.cwd(), permissionPolicy: "reject" as const };
    const events: unknown[] = [];
    const port = createWave2AcpExecutionPort({ pool, launch, cwd: process.cwd(), reportEvent: (e) => { events.push(e); return true; } });
    const input = { kind: "commission", text: "请交付", requestId: "n1-x", executionId: "exec-ok", attempt: 2,
      plan: { sessionUid: "su", modelRef: null } } as unknown as N1BridgePortInput;
    const ok = await port(input);
    expect(ok).toMatchObject({ status: "running", confirmed: true, claimed: true });
    expect(events[0]).toMatchObject({ executionId: "exec-ok", attempt: 2, sessionUid: "su", route: "acp", kind: "delivery", text: "ACP 成品文本" });
    const rejected = createWave2AcpExecutionPort({ pool, launch, cwd: process.cwd(), reportEvent: () => false });
    expect(await rejected(input)).toMatchObject({ status: "queued_unconfirmed", confirmed: false });
  });

  it("O1: reuses one ACP session for a commission and its nudge, and isolates different executions", async () => {
    let next = 0;
    const client = {
      key: "conn-1",
      newSession: vi.fn(async () => `acp-session-${++next}`),
      readModel: () => null,
      prompt: vi.fn(async (sid: string, text: string) => ({ text: `${sid}:${text}`, stopReason: "end_turn" })),
    };
    const pool = { acquire: vi.fn(async () => client) } as unknown as PersistentAcpClientPool;
    const port = createWave2AcpExecutionPort({
      pool, launch: { command: "x", cwd: process.cwd(), permissionPolicy: "reject" },
      cwd: process.cwd(), reportEvent: () => true,
    });
    const job = (executionId: string, kind: "commission" | "nudge", text: string) => ({
      kind, text, requestId: "n1-x", executionId, attempt: 1,
      plan: { sessionUid: "su", modelRef: null },
    } as unknown as N1BridgePortInput);
    await port(job("exec-1", "commission", "首次"));
    await port(job("exec-1", "nudge", "催收"));
    expect(client.newSession).toHaveBeenCalledTimes(1);
    expect(client.prompt).toHaveBeenCalledTimes(2);
    expect(client.prompt.mock.calls[0]![0]).toBe("acp-session-1");
    expect(client.prompt.mock.calls[1]![0]).toBe("acp-session-1");
    await port(job("exec-2", "commission", "另一任务"));
    expect(client.newSession).toHaveBeenCalledTimes(2);
    expect(client.prompt.mock.calls[2]![0]).toBe("acp-session-2");
    expect(port.sessionCacheSize()).toBe(2);
  });

  it("O1: bounds the ACP session cache by LRU (maxSessions) and expires idle entries by TTL", async () => {
    let next = 0;
    let at = 10_000;
    const client = {
      key: "conn-1",
      newSession: vi.fn(async () => `s-${++next}`),
      readModel: () => null,
      prompt: vi.fn(async () => ({ text: "ok", stopReason: "end_turn" })),
    };
    const pool = { acquire: vi.fn(async () => client) } as unknown as PersistentAcpClientPool;
    const port = createWave2AcpExecutionPort({ pool, launch: { command: "x", cwd: process.cwd(), permissionPolicy: "reject" },
      cwd: process.cwd(), reportEvent: () => true, maxSessions: 2, sessionTtlMs: 1_000, now: () => at });
    const job = (executionId: string) => ({ kind: "commission", text: "x", requestId: "r", executionId, attempt: 1,
      plan: { sessionUid: "su", modelRef: null } } as unknown as N1BridgePortInput);
    for (const id of ["e1", "e2", "e3"]) await port(job(id));
    expect(port.sessionCacheSize()).toBe(2);
    expect(client.newSession).toHaveBeenCalledTimes(3);
    await port(job("e1")); // e1 was LRU-evicted when e3 was inserted
    expect(client.newSession).toHaveBeenCalledTimes(4);
    at += 1_001;
    await port(job("e1")); // all idle entries expired
    expect(client.newSession).toHaveBeenCalledTimes(5);
    expect(port.sessionCacheSize()).toBe(1);
  });

  it("O1: a reused-session invalid error rebuilds exactly once and never loops", async () => {
    let next = 0;
    const invalid = new Set<string>();
    const client = {
      key: "conn-1",
      newSession: vi.fn(async () => `s-${++next}`),
      readModel: () => null,
      prompt: vi.fn(async (sid: string) => {
        if (invalid.has(sid)) throw new Error("Unknown ACP session");
        return { text: "ok", stopReason: "end_turn" };
      }),
    };
    const pool = { acquire: vi.fn(async () => client) } as unknown as PersistentAcpClientPool;
    const port = createWave2AcpExecutionPort({ pool, launch: { command: "x", cwd: process.cwd(), permissionPolicy: "reject" },
      cwd: process.cwd(), reportEvent: () => true });
    const job = { kind: "commission", text: "x", requestId: "r", executionId: "exec-retry", attempt: 1,
      plan: { sessionUid: "su", modelRef: null } } as unknown as N1BridgePortInput;
    expect((await port(job)).status).toBe("running");
    expect(client.newSession).toHaveBeenCalledTimes(1);
    invalid.add("s-1");
    expect((await port(job)).status).toBe("running"); // reused s-1 -> rebuild s-2 -> succeeds
    expect(client.newSession).toHaveBeenCalledTimes(2);
    invalid.add("s-2"); invalid.add("s-3");
    expect((await port(job)).status).toBe("queued_unconfirmed"); // second failure: no third newSession
    expect(client.newSession).toHaveBeenCalledTimes(3);
  });

  it("O1: createWave2ExecutionPorts.dispose clears the ACP session cache", async () => {
    const client = { key: "conn-1", newSession: vi.fn(async () => "s-1"), readModel: () => null,
      prompt: vi.fn(async () => ({ text: "ok", stopReason: "end_turn" })) };
    const pool = { acquire: vi.fn(async () => client), shutdown: vi.fn(async () => {}) } as unknown as PersistentAcpClientPool;
    const execution = createWave2ExecutionPorts({ pool, acpLaunch: { command: "x", cwd: process.cwd(), permissionPolicy: "reject" }, acpCwd: process.cwd(), reportEvent: () => true });
    const acp = execution.n1Execution.acp as unknown as { (i: unknown): Promise<N1BridgePortResult>; sessionCacheSize(): number };
    await acp({ kind: "commission", text: "x", requestId: "r", executionId: "exec-dispose", attempt: 1, plan: { sessionUid: "su", modelRef: null } });
    expect(acp.sessionCacheSize()).toBe(1);
    await execution.dispose();
    expect(acp.sessionCacheSize()).toBe(0);
    expect(pool.shutdown).toHaveBeenCalledTimes(1);
  });

  it("O1: a reused session whose readModel says Unknown ACP session rebuilds once and succeeds", async () => {
    let next = 0;
    let throwOnS1 = false;
    const client = {
      key: "conn-1",
      newSession: vi.fn(async () => `s-${++next}`),
      readModel: vi.fn((sid: string) => {
        if (sid === "s-1" && throwOnS1) throw new Error("Unknown ACP session");
        return { configId: "m", current: "m", available: ["m"] };
      }),
      prompt: vi.fn(async () => ({ text: "ok", stopReason: "end_turn" })),
    };
    const pool = { acquire: vi.fn(async () => client) } as unknown as PersistentAcpClientPool;
    const port = createWave2AcpExecutionPort({ pool, launch: { command: "x", cwd: process.cwd(), permissionPolicy: "reject" },
      cwd: process.cwd(), reportEvent: () => true });
    const job = { kind: "commission", text: "x", requestId: "r", executionId: "exec-readmodel-retry", attempt: 1,
      plan: { sessionUid: "su", modelRef: "m" } } as unknown as N1BridgePortInput;
    expect((await port(job)).status).toBe("running");
    throwOnS1 = true;
    expect((await port(job)).status).toBe("running");
    expect(client.newSession).toHaveBeenCalledTimes(2);
  });

  it("O1: concurrent same-executionId misses share one newSession promise", async () => {
    const gate = Promise.withResolvers<string>();
    const client = {
      key: "conn-1",
      newSession: vi.fn(() => gate.promise),
      readModel: () => null,
      prompt: vi.fn(async () => ({ text: "ok", stopReason: "end_turn" })),
    };
    const pool = { acquire: vi.fn(async () => client) } as unknown as PersistentAcpClientPool;
    const port = createWave2AcpExecutionPort({ pool, launch: { command: "x", cwd: process.cwd(), permissionPolicy: "reject" },
      cwd: process.cwd(), reportEvent: () => true });
    const job = { kind: "commission", text: "x", requestId: "r", executionId: "exec-concurrent", attempt: 1,
      plan: { sessionUid: "su", modelRef: null } } as unknown as N1BridgePortInput;
    const a = port(job);
    const b = port(job);
    await new Promise(r => setTimeout(r, 20));
    expect(client.newSession).toHaveBeenCalledTimes(1);
    gate.resolve("s-1");
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra.status).toBe("running");
    expect(rb.status).toBe("running");
    expect(client.newSession).toHaveBeenCalledTimes(1);
    expect(client.prompt).toHaveBeenCalledTimes(2);
  });

  it("O1 residual: real PersistentAcpClientPool releaseSession bounds its sessions map and refuses busy sessions", async () => {
    const peer = String.raw`
const { createInterface } = require('node:readline');
const rl = createInterface({ input: process.stdin });
let n = 0, held = null;
const send = m => process.stdout.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, m)) + '\n');
const reply = (id, result) => send({ id, result });
const chunk = (sessionId, text) => send({ method: 'session/update', params: { sessionId,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
rl.on('line', line => {
  const m = JSON.parse(line); const id = m.id, method = m.method, params = m.params || {};
  if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new') return reply(id, { sessionId: 's-' + (++n) });
  if (method === 'session/cancel') { if (held !== null) { reply(held, { stopReason: 'cancelled' }); held = null; } return; }
  if (method === 'session/prompt') {
    const text = params.prompt[0].text;
    if (text === 'hold') { held = id; return; }
    chunk(params.sessionId, 'ok:' + text);
    return reply(id, { stopReason: 'end_turn' });
  }
});
`;
    const pool = new PersistentAcpClientPool({ graceMs: 400, timeoutMs: 10_000 });
    cleanup.push(() => pool.shutdown(0));
    const spec = { key: "wave2-r3-release", command: process.execPath, args: ["--input-type=commonjs", "-e", peer],
      cwd: tmpdir(), permissionPolicy: "reject" as const };
    const port = createWave2AcpExecutionPort({ pool, launch: spec, cwd: spec.cwd, reportEvent: () => true, maxSessions: 2 });
    const job = (id: string) => ({ kind: "commission", text: "x", requestId: "r", executionId: id, attempt: 1,
      plan: { sessionUid: "su", modelRef: null } } as unknown as N1BridgePortInput);
    for (const id of ["r3-e1", "r3-e2", "r3-e3", "r3-e4"]) await port(job(id));
    expect(pool.size).toBe(1);
    const client = await pool.acquire(spec);
    expect(() => client.readModel("s-1")).toThrow(/Unknown ACP session/);
    expect(() => client.readModel("s-2")).toThrow(/Unknown ACP session/);
    expect(() => client.readModel("s-3")).not.toThrow();
    expect(() => client.readModel("s-4")).not.toThrow();
    const busySid = await client.newSession(spec.cwd);
    const held = client.prompt(busySid, "hold");
    await new Promise(r => setTimeout(r, 50));
    expect(client.releaseSession!(busySid)).toBe(false);
    await client.cancel(busySid);
    await expect(held).resolves.toMatchObject({ stopReason: "cancelled" });
    expect(client.releaseSession!(busySid)).toBe(true);
  });

  it("drives observer.collectDue from the single-flight ticker on a real DB without unhandled errors", async () => {
    let at = Date.parse("2026-12-27T00:00:00.000Z");
    const f = openControl();
    const acpImpl = vi.fn(async (): Promise<N1BridgePortResult> => ({ status: "running", confirmed: true, claimed: true }));
    const adapters = { now: () => new Date(at).toISOString(), checkIntervalMs: 100, leaseMs: 1_000, acp: acpImpl };
    const bridge = new N1ExecutionBridge(f.db, adapters);
    const service = new N1ProjectFollowService({ controlDb: f.db, engine: f.engine, actor: panelAttribution(true, "owner"),
      prompt: vi.fn(async () => { throw new Error("no legacy"); }) as never, executionBridge: bridge });
    const p = await service.createProject({ name: "W2 到期催收" });
    const bot = f.engine.createBot({ name: "伙伴-到期" }, "owner");
    if (!bot.ok) throw new Error(bot.message);
    const seat = f.engine.upsertSession({ host: "dsh", sessionId: "wave2-due-seat", title: "due", botId: bot.data.botId, status: "idle", skipAutoMatch: true });
    if (!seat.ok) throw new Error(seat.message);
    await service.bindProjectSessions(p.id, { hostSessionIds: ["wave2-due-seat"] });
    await service.updateProjectSession(p.id, seat.data.sessionUid, { locationGroup: "local", executorKind: "codex", executorModel: "m1", shareRule: "none" });
    const item = await service.createOutcome(p.id, { name: "封面", spec: "图", teamSessionUids: [seat.data.sessionUid] });
    expect(item.status).toBe("running");

    const deps: PanelRouteDeps = { prefix: "/superfish/api", engine: f.engine, ctx: {}, outbox: new EffectsOutbox(), controlDb: f.db, dataDir: f.dir, n1Execution: adapters };
    const observer = createN1ExecutionObserver(deps);
    expect(await observer.collectDue()).toBe(0);
    at += 100;
    const ticker = createN1ExecutionDueTicker({ collectDue: () => observer.collectDue(), intervalMs: 0 });
    expect(await ticker.runOnce()).toBe(1);
    expect(acpImpl.mock.calls.length).toBeGreaterThanOrEqual(2);

    const boom = vi.fn();
    const failing = createN1ExecutionDueTicker({ collectDue: async () => { throw new Error("boom"); }, logger: { warn: boom } });
    await expect(failing.runOnce()).resolves.toBe(0);
    expect(boom).toHaveBeenCalled();

    const gate = Promise.withResolvers<number>();
    const busy = createN1ExecutionDueTicker({ collectDue: () => gate.promise });
    const first = busy.runOnce();
    expect(await busy.runOnce()).toBe(0);
    gate.resolve(7);
    expect(await first).toBe(7);
  });

  it("delivers n1Execution through createPanelRequestHandler into the real N1 route chain", async () => {
    const f = openControl();
    const acp = vi.fn(async (): Promise<N1BridgePortResult> => ({ status: "running", confirmed: true, claimed: true }));
    const handler = createPanelRequestHandler({
      prefix: "/superfish/api", engine: f.engine as never, ctx: {}, outbox: new EffectsOutbox(),
      controlDb: f.db, dataDir: f.dir, allowUnauthenticatedLocalOwner: true,
      n1Execution: { acp, now: () => "2026-12-27T00:00:00.000Z", checkIntervalMs: 300_000, leaseMs: 600_000 },
    } as never);
    const created = await panelCall(handler, "POST", "/superfish/api/n1/projects", { name: "W2 HTTP 端口" });
    expect(created?.ok).toBe(true);
    const pid = created!.data.id as string;
    const bot = f.engine.createBot({ name: "伙伴-http" }, "owner");
    if (!bot.ok) throw new Error(bot.message);
    const seat = f.engine.upsertSession({ host: "dsh", sessionId: "wave2-http-seat", title: "http", botId: bot.data.botId, status: "idle", skipAutoMatch: true });
    if (!seat.ok) throw new Error(seat.message);
    const bound = await panelCall(handler, "POST", `/superfish/api/n1/projects/${pid}/sessions`, { hostSessionIds: ["wave2-http-seat"] });
    expect(bound?.ok).toBe(true);
    const uid = bound!.data[0].sessionUid as string;
    const updated = await panelCall(handler, "PATCH", `/superfish/api/n1/projects/${pid}/sessions/${encodeURIComponent(uid)}`,
      { locationGroup: "local", executorKind: "codex", executorModel: "m1", shareRule: "none" });
    expect(updated?.ok).toBe(true);
    const out = await panelCall(handler, "POST", `/superfish/api/n1/projects/${pid}/outcomes`,
      { name: "封面", spec: "图", teamSessionUids: [uid] });
    expect(out?.ok).toBe(true);
    expect(acp).toHaveBeenCalledTimes(1);
  });
});

describe("Wave 2 W1-B: delivery acceptance auto-captures an immutable snapshot without blocking", () => {
  function acceptFixture(onAccepted?: N1FollowPorts["onDeliveryAccepted"]) {
    const f = openControl();
    const service = new N1ProjectFollowService({ controlDb: f.db, engine: f.engine, actor: panelAttribution(true, "owner"),
      prompt: vi.fn(async () => ({ status: "failed" as never })) as never, onDeliveryAccepted: onAccepted });
    return { ...f, service };
  }

  it("calls the real ArtifactLedgerService.captureDelivery with the accepted deliveryId and writes sf_artifact_snapshots", async () => {
    const f = acceptFixture();
    const p = await f.service.createProject({ name: "W2 快照" });
    f.db.prepare("UPDATE sf_projects SET root_path=? WHERE project_id=?").run(f.dir, p.id);
    const file = join(f.dir, "wave2-delivery.txt");
    writeFileSync(file, "wave2 snapshot body");
    const item = await f.service.createOutcome(p.id, { name: "文稿", spec: "写一段", teamSessionUids: [] });
    const afterIntake = await f.service.intakeOutcomeVersion(item.id, { title: "第一版", kind: "file", content: file });
    const version = afterIntake.versions[0]!;
    const seen: unknown[] = [];
    const handler = createWave2DeliverySnapshotHandler({ controlDb: f.db, dataDir: f.dir });
    const service2 = new N1ProjectFollowService({ controlDb: f.db, engine: f.engine, actor: panelAttribution(true, "owner"),
      prompt: vi.fn(async () => ({ status: "failed" as never })) as never,
      onDeliveryAccepted: (input) => { seen.push(input); return handler(input); } });
    const accepted = service2.acceptOutcomeVersion(item.id, version.id);
    expect(accepted.status).toBe("done");
    expect(seen).toEqual([{ projectId: p.id, outcomeId: item.id, deliveryId: version.id, versionId: version.id }]);
    await vi.waitFor(() => {
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM sf_artifact_snapshots WHERE delivery_id=?").get(version.id)).toEqual({ n: 1 });
    });
  });

  it("accepts normally even when the snapshot callback throws synchronously or rejects", async () => {
    for (const bad of [(() => { throw new Error("snapshot boom"); }) as N1FollowPorts["onDeliveryAccepted"],
      (async () => { throw new Error("snapshot boom async"); }) as N1FollowPorts["onDeliveryAccepted"]]) {
      const f = acceptFixture(bad);
      const p = await f.service.createProject({ name: "W2 快照失败不阻塞" });
      const item = await f.service.createOutcome(p.id, { name: "文稿", spec: "写", teamSessionUids: [] });
      const after = await f.service.intakeOutcomeVersion(item.id, { title: "第一版", content: "正文内容" });
      const accepted = f.service.acceptOutcomeVersion(item.id, after.versions[0]!.id);
      expect(accepted.status).toBe("done");
      expect(f.db.prepare("SELECT accepted_version_id FROM sf_outcome_requests WHERE outcome_id=?").get(item.id)).toEqual({ accepted_version_id: after.versions[0]!.id });
      await Promise.resolve();
    }
  });
});

describe("wave2 PM-H3 guards: cache clear epoch and shared-notes budget packing", () => {
  it("clearSessionCache invalidates an in-flight newSession so it neither re-populates cache nor prompts after clear", async () => {
    const gate = Promise.withResolvers<string>();
    const released: string[] = [];
    const client = {
      key: "conn-1",
      newSession: vi.fn(() => gate.promise),
      readModel: () => null,
      releaseSession: vi.fn((sid: string) => { released.push(sid); return true; }),
      prompt: vi.fn(async () => ({ text: "ok", stopReason: "end_turn" })),
    };
    const pool = { acquire: vi.fn(async () => client) } as unknown as PersistentAcpClientPool;
    const port = createWave2AcpExecutionPort({ pool, launch: { command: "x", cwd: process.cwd(), permissionPolicy: "reject" },
      cwd: process.cwd(), reportEvent: () => true });
    const job = { kind: "commission", text: "x", requestId: "r-clear", executionId: "exec-clear-inflight", attempt: 1,
      plan: { sessionUid: "su", modelRef: null } } as unknown as N1BridgePortInput;

    const pending = port(job);
    await new Promise(r => setTimeout(r, 20));
    expect(client.newSession).toHaveBeenCalledTimes(1);
    port.clearSessionCache();
    gate.resolve("s-late-after-clear");
    const res = await pending;

    expect(res.status).toBe("failed");
    expect(res.confirmed).toBe(false);
    expect(port.sessionCacheSize()).toBe(0);
    expect(client.prompt).not.toHaveBeenCalled();
    expect(released).toContain("s-late-after-clear");
  });

  it("skips an oversized first note without starving later shorter notes within budget", () => {
    const notes = [
      { title: "超长便签", body: "x".repeat(200) },
      { title: "短便签", body: "保留这条短便签内容" },
    ];
    const block = renderSharedNotesSection(notes, 20, 200);
    expect(block).toContain("短便签");
    expect(block).toContain("保留这条短便签内容");
    expect(block).not.toContain("x".repeat(50));
  });
});
