/**
 * Test fixture for the project-intake flow: real control SQLite + real engine
 * with live DSH host service fakes (workspaceRegistry/sessionController/
 * sessionPersistence/llm/agentDefaultModel/systemPrompt).
 */
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SuperfishEngine } from "../../src/domain/engine.ts";
import { SqliteStorage } from "../../src/storage/sqlite-storage.ts";
import { ensureMigrations } from "../../src/storage/migrator.ts";
import { ProjectIntakeService } from "../../src/app/onboarding/project-intake/intake-service.ts";
import {
  GUIDE_SESSION_TITLE,
  GUIDE_WORKSPACE_TITLE,
  type HostObservedSessionLike,
  type HostSessionHandleLike,
  type HostSessionHeaderLike,
  type HostSessionListEntryLike,
  type HostSessionPersistenceLike,
  type HostSessionQueryLike,
  type SessionControllerLike,
  type WorkspaceRegistryLike,
} from "../../src/app/onboarding/project-intake/host-bridge.ts";
import type { DshLlmRuntimeLike, DshAgentDefaultModelLike } from "../../src/app/llm-runtime-helper.ts";
import type { CallAttributionOptions } from "../../src/domain/engine.ts";

const DISPOSE_SYMBOL: symbol = (Symbol as unknown as { readonly dispose?: symbol }).dispose
  ?? Symbol.for("Symbol.dispose");
const ASYNC_DISPOSE_SYMBOL: symbol = (Symbol as unknown as { readonly asyncDispose?: symbol }).asyncDispose
  ?? Symbol.for("Symbol.asyncDispose");

export interface FakeSessionRecord {
  /** Internal map key / event routing id; real DSH snapshots carry the id only in `header.id`. */
  id: string;
  /** Latest folded host title (`session/title` projection; never on `SessionHeader`). */
  title: string;
  header: HostSessionHeaderLike;
  events: Array<{ seq: number; type: string; data: Record<string, unknown> }>;
}

export interface FakeWorkspace {
  id: string;
  title: string;
  defaultEnvironmentId: string;
  sessionIds: string[];
  path: string;
}

export interface IntakeFixtureOptions {
  readonly empty?: boolean;
  readonly workspaceTitle?: string;
  readonly sessionTexts?: Record<string, string>;
  readonly modelMode?: "ok" | "no-model" | "out-not-catalog" | "throw" | "error" | "bad-json" | "bad-shape";
  readonly modelText?: string;
  readonly sessionEvents?: boolean;
  readonly libraryItems?: Array<{ id: string; title: string; kind: string; state: string; location: string }>;
  readonly projectLibraryItems?: Array<{ id: string; title: string; kind: string; state: string; location: string }>;
  readonly queryOnly?: boolean;
  /** Adds an ordinary `rewind` child (must stay listed) and a `side` session (must be filtered) to ws-a. */
  readonly includeRewindAndSide?: boolean;
}

export interface IntakeFixture {
  readonly dir: string;
  readonly guidePath: string;
  readonly storage: SqliteStorage;
  readonly engine: SuperfishEngine;
  readonly intakeEngine: SuperfishEngine;
  readonly workspaces: FakeWorkspace[];
  readonly sessions: Map<string, FakeSessionRecord>;
  readonly createCalls: Array<Record<string, unknown>>;
  readonly renameCalls: Array<Record<string, unknown>>;
  readonly registryCreateCalls: Array<{ path: string; title?: string }>;
  readonly registryResolveCalls: string[];
  readonly openCalls: Array<{ id: string; start: number; end?: number }>;
  readonly listCalls: number[];
  readonly counters: {
    handleCloseCalls: number;
    handleAsyncDisposeCalls: number;
    leaseDisposeCalls: number;
    leaseLegacyDisposeCalls: number;
    observeCalls: number;
    dataReadEventsCalls: number;
  };
  readonly llmRequests: Array<{ provider: string; model: string; system?: string; prompt: string }>;
  readonly streamCalls: { count: number };
  readonly promptProviders: Array<{ kind: "section" | "context"; name: string; text: (context?: unknown) => string }>;
  readonly host: {
    workspaceRegistry: WorkspaceRegistryLike;
    sessionController: SessionControllerLike;
    sessionPersistence: HostSessionPersistenceLike | null;
    sessionQuery: HostSessionQueryLike | null;
    llm: DshLlmRuntimeLike;
    agentDefaultModel: DshAgentDefaultModelLike;
  };
  readonly hostContext: Record<string, unknown>;
  readonly attribution: CallAttributionOptions;
  readonly service: ProjectIntakeService;
  readonly library: { snapshot(projectId?: string): { items: Array<Record<string, unknown>> } };
  failNextClaim(): void;
  /** First checkpoint (`status:"partial"` + `commit`) settings save fails once. */
  failNextCheckpointSave(): void;
  /** First `readDocContent` (post-commit detail read inside follow.createProject) fails once. */
  failNextReadDocContent(): void;
  /** First `data.readEvents` on an observed lease throws once. */
  failNextObserveRead(): void;
  newService(): ProjectIntakeService;
  cleanup(): void;
}

const DEFAULT_MODEL_OUTPUT = JSON.stringify({
  name: "内容创作项目",
  goalText: "完成第 3 集脚本、分镜与海报导出",
  sessions: [
    { hostSessionId: "host-s1", botId: "bot-flagship", reason: "负责脚本与分镜" },
    { hostSessionId: "host-s2", botId: "bot-pm", reason: "负责海报导出" },
    { hostSessionId: "host-unknown", botId: "bot-flagship", reason: "追加未选中的会话" },
    { hostSessionId: "host-s2", botId: "bot-ghost", reason: "引用不存在的伙伴" },
  ],
  uncertainties: ["海报交付时间未确认"],
  role: "pm",
  newBot: { name: "新造伙伴" },
  authorize: true,
});

export function createIntakeFixture(options: IntakeFixtureOptions = {}): IntakeFixture {
  const dir = mkdtempSync(join(tmpdir(), "sf-project-intake-"));
  const guidePath = join(dir, GUIDE_WORKSPACE_TITLE);
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  ensureMigrations(storage.controlDb, "control");
  // Seed real bot rows so the formal N1 binding path can validate partner ids.
  for (const [botId, name, status, flagship] of [
    ["bot-flagship", "旗舰伙伴", "active", 1],
    ["bot-pm", "项目经理伙伴", "active", 0],
    ["bot-inactive", "停用伙伴", "retired", 0],
  ] as const) {
    storage.controlDb.prepare(
      `INSERT INTO sf_bots (bot_id,name,role_key,scope_kind,scope_id,status,is_flagship,active_version,avoid_frozen,created_at)
       VALUES (?,?,NULL,'org','test',?,?,1,0,?)`,
    ).run(botId, name, status, flagship, "2026-12-30T00:00:00.000Z");
  }
  const engine = new SuperfishEngine(storage);
  const attribution: CallAttributionOptions = {
    actorKind: "human",
    humanApprovalVerified: true,
    attribution: {
      actorKind: "human",
      actorId: "owner",
      onBehalfOf: "human:owner",
      recordedBy: "panel:http",
      delegationRef: "human_gate:owner_panel",
    },
  };

  const workA = join(dir, "work-a");
  const workB = join(dir, "work-b");
  mkdirSync(workA, { recursive: true });
  mkdirSync(workB, { recursive: true });

  const workspaces: FakeWorkspace[] = [];
  const sessions = new Map<string, FakeSessionRecord>();
  const registryCreateCalls: Array<{ path: string; title?: string }> = [];
  const registryResolveCalls: string[] = [];
  const createCalls: Array<Record<string, unknown>> = [];
  const renameCalls: Array<Record<string, unknown>> = [];
  const openCalls: Array<{ id: string; start: number; end?: number }> = [];
  const listCalls: number[] = [];
  const counters = {
    handleCloseCalls: 0,
    handleAsyncDisposeCalls: 0,
    leaseDisposeCalls: 0,
    leaseLegacyDisposeCalls: 0,
    observeCalls: 0,
    dataReadEventsCalls: 0,
  };
  const llmRequests: Array<{ provider: string; model: string; system?: string; prompt: string }> = [];
  const streamCalls = { count: 0 };
  const promptProviders: Array<{ kind: "section" | "context"; name: string; text: (context?: unknown) => string }> = [];
  let failNextClaimOnce = false;
  let failNextCheckpointOnce = false;
  let failNextReadDocOnce = false;
  let failNextObserveReadOnce = false;
  let guideCounter = 0;

  const makeHeader = (
    hostSessionId: string,
    cwd: string,
    lineage?: { readonly parentSession?: string | null; readonly origin?: "subagent" | "side" | "rewind"; readonly delegationDepth?: number },
  ): HostSessionHeaderLike => ({
    version: 4,
    id: hostSessionId,
    createdAt: Date.UTC(2026, 11, 30, 10, 0, 0),
    cwd,
    isSeeded: false,
    ...(lineage?.parentSession ? { parentSession: lineage.parentSession } : {}),
    ...(lineage?.origin ? { origin: lineage.origin } : {}),
    ...(lineage?.delegationDepth !== undefined ? { delegationDepth: lineage.delegationDepth } : {}),
  });

  const addSession = (
    hostSessionId: string,
    title: string,
    cwd: string,
    text: string | undefined,
    extra?: {
      parentSession?: string | null;
      archived?: boolean;
      origin?: "subagent" | "side" | "rewind";
      delegationDepth?: number;
    },
  ): void => {
    const events = options.sessionEvents === false
      ? []
      : [
          { seq: 0, type: "user/message", data: { message: { content: [{ type: "text", text: text ?? `关于 ${title} 的讨论` }] } } },
          { seq: 1, type: "assistant/message", data: { message: { content: `正在推进 ${title}` } } },
        ];
    sessions.set(hostSessionId, {
      id: hostSessionId,
      title,
      header: makeHeader(hostSessionId, cwd, extra),
      events,
    });
  };

  if (!options.empty) {
    const wsA: FakeWorkspace = { id: "ws-a", title: options.workspaceTitle ?? "内容创作", defaultEnvironmentId: "env-a", sessionIds: ["host-s1", "host-s2"], path: workA };
    const wsB: FakeWorkspace = { id: "ws-b", title: "产品运营", defaultEnvironmentId: "env-b", sessionIds: ["host-s3"], path: workB };
    workspaces.push(wsA, wsB);
    addSession("host-s1", "第 3 集脚本讨论", workA, options.sessionTexts?.["host-s1"] ?? "我们想完成第 3 集脚本和分镜，海报交给设计伙伴。");
    addSession("host-s2", "海报评审", workA, options.sessionTexts?.["host-s2"] ?? "海报初稿已确认，需要导出并归档。");
    addSession("host-s3", "运营复盘", workB, options.sessionTexts?.["host-s3"] ?? "复盘本期数据，准备下一轮排期。");
    // Delegated (`origin:"subagent"` or depth>0) and archived sessions are never selectable main sessions.
    addSession("host-sub", "子会话", workA, "子会话内容", { parentSession: "host-s1", origin: "subagent", delegationDepth: 1 });
    addSession("host-arch", "归档会话", workA, "归档内容", { archived: true });
    if (options.includeRewindAndSide) {
      // A rewind child carries `parentSession` but is an ordinary listed session; `side` is delegated.
      addSession("host-rewind", "改写后的脚本讨论", workA, "改写后的正文：第 3 集脚本重新确认。", {
        parentSession: "host-s1",
        origin: "rewind",
      });
      addSession("host-side", "旁支试写", workA, "旁支内容", { parentSession: "host-s1", origin: "side" });
      wsA.sessionIds.push("host-rewind", "host-side");
    }
  }

  const sessionRecords = sessions;
  const archivedIds = ["host-arch"];

  const workspaceRegistry: WorkspaceRegistryLike & {
    list(): Promise<readonly FakeWorkspace[]>;
    get(id: string): FakeWorkspace | undefined;
    resolveByPath(path: string): Promise<FakeWorkspace | undefined>;
    create(path: string, title?: string): Promise<FakeWorkspace>;
    environments: { mainDirectory(id: unknown): string | undefined };
    archivedSessionIds: readonly string[];
  } = {
    archivedSessionIds: archivedIds,
    environments: {
      mainDirectory(id: unknown): string | undefined {
        return workspaces.find((w) => w.defaultEnvironmentId === id)?.path;
      },
    },
    async list() { return [...workspaces]; },
    get(id: string) { return workspaces.find((w) => w.id === id); },
    async resolveByPath(path: string) {
      registryResolveCalls.push(path);
      return workspaces.find((w) => w.path === path);
    },
    async create(path: string, title?: string) {
      registryCreateCalls.push({ path, ...(title !== undefined ? { title } : {}) });
      const existing = workspaces.find((w) => w.path === path);
      if (existing) return existing;
      const ws: FakeWorkspace = {
        id: `ws-guide-${workspaces.length + 1}`,
        title: title ?? GUIDE_WORKSPACE_TITLE,
        defaultEnvironmentId: `env-guide-${workspaces.length + 1}`,
        sessionIds: [],
        path,
      };
      workspaces.push(ws);
      return ws;
    },
  };

  const sessionController: SessionControllerLike = {
    async create(request: Record<string, unknown>) {
      createCalls.push({ ...request });
      const workspaceId = String(request.workspaceId ?? "");
      const ws = workspaces.find((w) => w.id === workspaceId);
      if (!ws) throw new Error("workspace not found");
      guideCounter += 1;
      const sid = `guide-host-${guideCounter}`;
      ws.sessionIds.push(sid);
      sessionRecords.set(sid, {
        id: sid,
        title: "",
        header: makeHeader(sid, ws.path),
        events: [],
      });
      return { sessionId: sid };
    },
    async rename(request: { sessionId: string; title: string }) {
      renameCalls.push({ ...request });
      const rec = sessionRecords.get(request.sessionId);
      if (rec) rec.title = request.title;
      return { title: request.title, seq: 1 };
    },
  };

  // DSH 0.4.1 real shapes: `SessionPersistenceSnapshot[]` = { header:{id,...}, revision, eventCount }
  // with no top-level id/persistedEventCount; `SessionHandle.read(offset,length)` -> { eventState, events }.
  const sessionPersistence: HostSessionPersistenceLike = {
    async list() {
      listCalls.push(Date.now());
      return [...sessionRecords.values()].map((r): HostSessionListEntryLike => ({
        header: r.header,
        revision: `rev-${r.events.length}`,
        eventCount: r.events.length,
      }));
    },
    async open(sessionId: string) {
      const rec = sessionRecords.get(sessionId);
      if (!rec) return null;
      const handle: Record<PropertyKey, unknown> = {
        id: sessionId,
        header: rec.header,
        inheritedEventCount: 0,
        access: "read",
        async read(offset?: number, length?: number) {
          const start = offset ?? 0;
          const stop = length === undefined ? rec.events.length : start + length;
          openCalls.push({ id: sessionId, start, end: stop });
          return {
            eventState: "shared",
            events: rec.events.filter((ev) => ev.seq >= start && ev.seq < stop),
          };
        },
        async close() { counters.handleCloseCalls += 1; },
      };
      handle[ASYNC_DISPOSE_SYMBOL] = async () => { counters.handleAsyncDisposeCalls += 1; };
      return handle as unknown as HostSessionHandleLike;
    },
  };

  const sessionQueryFake: HostSessionQueryLike = {
    async listSessions() {
      listCalls.push(Date.now());
      return [...sessionRecords.values()].map((r): HostSessionListEntryLike => ({
        header: r.header,
        live: false,
        persisted: true,
      }));
    },
    async observeSession(sessionId: string) {
      counters.observeCalls += 1;
      const rec = sessionRecords.get(sessionId);
      if (!rec) return null;
      const snapshot = [...rec.events];
      let disposed = false;
      const lease: Record<PropertyKey, unknown> = {
        source: "prepared",
        header: rec.header,
        inheritedEventCount: 0,
        persistedEventCount: snapshot.length,
        events: snapshot,
        cursor: snapshot.length > 0 ? snapshot.length - 1 : -1,
        data: {
          header: rec.header,
          inheritedEventCount: 0,
          seq: snapshot.length,
          isEmpty: snapshot.length === 0,
          persistedEventCount: snapshot.length,
          async readEvents(fromSeq?: number, toSeqExclusive?: number) {
            counters.dataReadEventsCalls += 1;
            if (failNextObserveReadOnce) {
              failNextObserveReadOnce = false;
              throw new Error("observe read failed");
            }
            const start = fromSeq ?? 0;
            const stop = toSeqExclusive ?? snapshot.length;
            openCalls.push({ id: sessionId, start, end: stop });
            return snapshot.filter((ev) => ev.seq >= start && ev.seq < stop);
          },
        },
        retain() { return lease; },
        dispose() { counters.leaseLegacyDisposeCalls += 1; },
      };
      lease[DISPOSE_SYMBOL] = () => {
        if (disposed) return;
        disposed = true;
        counters.leaseDisposeCalls += 1;
      };
      return lease as unknown as HostObservedSessionLike;
    },
    async readTitleSnapshots(sessionIds: readonly string[]) {
      return sessionIds.map((sessionId) => {
        const rec = sessionRecords.get(sessionId);
        if (!rec) return { sessionId, status: "rejected", reason: new Error("not found") };
        const title = rec.title.trim();
        return {
          sessionId,
          status: "fulfilled",
          value: {
            session: rec.header,
            ...(title
              ? {
                  title: {
                    title,
                    messageSeqs: [],
                    source: "user",
                    eventSeq: 1,
                    updatedAt: Date.UTC(2026, 11, 30, 10, 0, 0),
                  },
                }
              : {}),
          },
        };
      });
    },
  };

  const modelMode = options.modelMode ?? "ok";
  const modelText = options.modelText ?? (modelMode === "bad-json"
    ? "这不是 JSON"
    : modelMode === "bad-shape"
      ? JSON.stringify({ name: 42, goalText: ["bad"], sessions: "not-an-array" })
      : DEFAULT_MODEL_OUTPUT);

  const llm: DshLlmRuntimeLike = {
    async isModelInCatalog(provider: string, model: string) {
      if (modelMode === "no-model" || modelMode === "out-not-catalog") return false;
      return provider === "host" && model === "default-v1";
    },
    listProviders() { return ["host", "other-provider"]; },
    listModels(provider?: string) {
      return provider === "host" || provider === undefined ? ["default-v1"] : ["other-model"];
    },
    stream(request) {
      streamCalls.count += 1;
      const userMessage = request.messages?.[0]?.content?.[0]?.text ?? "";
      llmRequests.push({
        provider: request.provider,
        model: request.model,
        ...(request.system !== undefined ? { system: request.system } : {}),
        prompt: userMessage,
      });
      if (modelMode === "throw") throw new Error("host model rejected");
      return (async function* () {
        if (modelMode === "error") {
          yield { type: "finish", reason: { kind: "error" as const, message: "upstream error" } };
          return;
        }
        const chunkSize = 120;
        for (let i = 0; i < modelText.length; i += chunkSize) {
          yield { type: "text-delta", delta: modelText.slice(i, i + chunkSize) };
        }
        yield { type: "finish", reason: { kind: "stop" as const } };
      })();
    },
  };

  const agentDefaultModel: DshAgentDefaultModelLike = {
    currentSelection() {
      return { provider: "host", model: "default-v1" };
    },
  };

  const systemPromptFake = {
    section(def: { name: string; text: string | ((context?: unknown) => string) }) {
      promptProviders.push({
        kind: "section",
        name: def.name,
        text: typeof def.text === "function" ? def.text : () => def.text,
      });
      return () => {};
    },
    context(def: { name: string; text: string | ((context?: unknown) => string) }) {
      promptProviders.push({
        kind: "context",
        name: def.name,
        text: typeof def.text === "function" ? def.text : () => def.text,
      });
      return () => {};
    },
  };

  const hostContext: Record<string, unknown> = {
    systemPrompt: systemPromptFake,
    get(name: string) { return hostContext[name] ?? null; },
  };

  const libraryItems = options.libraryItems ?? [
    { id: "lib-in-1", title: "海报需求说明", kind: "document", state: "active", location: join(workA, "海报需求.md") },
    { id: "lib-in-2", title: "旧版素材", kind: "file", state: "archived", location: join(workA, "旧版.png") },
    { id: "lib-out", title: "其他目录资料", kind: "file", state: "active", location: join(dir, "other", "x.txt") },
    { id: "lib-cred", title: "凭据不应出现", kind: "credential", state: "active", location: join(workA, "cred.txt") },
  ];
  const projectLibraryItems = options.projectLibraryItems ?? [
    { id: "plib-1", title: "项目资料一", kind: "document", state: "active", location: "docs/a.md" },
    { id: "plib-2", title: "项目资料二", kind: "file", state: "active", location: "docs/b.md" },
    { id: "plib-old", title: "已归档", kind: "file", state: "archived", location: "docs/old.md" },
  ];
  const library = {
    snapshot(projectId?: string) {
      return { items: projectId ? projectLibraryItems : libraryItems };
    },
  };

  const fakeBots = [
    {
      botId: "bot-flagship", name: "旗舰伙伴", kind: "agent", status: "active", isFlagship: true, roleKey: null,
      mountedFunctions: [
        { functionId: "fn-1", slug: "script", name: "剧本策划", status: "published", revision: 1 },
        { functionId: "fn-draft-flagged", slug: "draft-script", name: "未发布职能名", status: "draft", revision: 1 },
      ],
    },
    {
      botId: "bot-pm", name: "项目经理伙伴", kind: "agent", status: "active", isFlagship: false, roleKey: "pm",
      mountedFunctions: [{ functionId: "fn-2", slug: "poster", name: "海报设计", status: "published", revision: 1 }],
    },
    {
      botId: "bot-inactive", name: "停用伙伴", kind: "agent", status: "retired", isFlagship: false, roleKey: null,
      mountedFunctions: [{ functionId: "fn-3", slug: "old", name: "旧职能", status: "published", revision: 1 }],
    },
    {
      botId: "bot-empty", name: "空挂载伙伴", kind: "agent", status: "active", isFlagship: false, roleKey: null,
      mountedFunctions: [],
    },
    {
      botId: "bot-draft-only", name: "仅草稿职能伙伴", kind: "agent", status: "active", isFlagship: false, roleKey: null,
      mountedFunctions: [
        { functionId: "fn-draft-only", slug: "draft-only", name: "只挂了草稿职能", status: "draft", revision: 1 },
      ],
    },
  ];

  const intakeEngine = new Proxy(engine, {
    get(target, prop) {
      if (prop === "listBots") return () => ({ ok: true, data: fakeBots });
      if (prop === "claimSessionToProject") {
        return (sessionUid: string, projectId: string, streamId: string | null, actorId: string, options?: CallAttributionOptions) => {
          if (failNextClaimOnce) {
            failNextClaimOnce = false;
            return { ok: false, code: "TRANSIENT_CLAIM_FAILED", message: "临时未能认领会话", effects: [] };
          }
          return target.claimSessionToProject(sessionUid, projectId, streamId, actorId, options);
        };
      }
      if (prop === "readDocContent") {
        return (...args: Parameters<SuperfishEngine["readDocContent"]>) => {
          if (failNextReadDocOnce) {
            failNextReadDocOnce = false;
            return { ok: false, code: "TRANSIENT_READ_FAILED", message: "临时读取失败", effects: [] };
          }
          return (target.readDocContent as (...a: Parameters<SuperfishEngine["readDocContent"]>) => unknown)(...args);
        };
      }
      if (prop === "updateSettings") {
        return (...args: Parameters<SuperfishEngine["updateSettings"]>) => {
          const value = args[1] as { readonly status?: unknown; readonly commit?: unknown } | null | undefined;
          if (failNextCheckpointOnce && value && typeof value === "object" && value.commit && value.status === "partial") {
            failNextCheckpointOnce = false;
            return { ok: false, code: "TRANSIENT_STATE_FAILED", message: "临时保存失败", effects: [] };
          }
          return (target.updateSettings as (...a: Parameters<SuperfishEngine["updateSettings"]>) => unknown)(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as unknown as SuperfishEngine;

  const makeService = (): ProjectIntakeService => new ProjectIntakeService({
    engine: intakeEngine,
    controlDb: storage.controlDb,
    dataDir: dir,
    library,
    outbox: { flush: async () => undefined },
    host: {
      workspaceRegistry,
      sessionController,
      sessionPersistence: options.queryOnly ? null : sessionPersistence,
      sessionQuery: sessionQueryFake,
      llm,
      agentDefaultModel,
    },
    attribution,
    guideWorkspacePath: guidePath,
    hostContext: hostContext as never,
    now: () => "2026-12-30T12:00:00.000Z",
  });

  let service = makeService();
  return {
    dir,
    guidePath,
    storage,
    engine,
    intakeEngine,
    workspaces,
    sessions,
    createCalls,
    renameCalls,
    registryCreateCalls,
    registryResolveCalls,
    openCalls,
    listCalls,
    counters,
    llmRequests,
    streamCalls,
    promptProviders,
    host: {
      workspaceRegistry,
      sessionController,
      sessionPersistence: options.queryOnly ? null : sessionPersistence,
      sessionQuery: sessionQueryFake,
      llm,
      agentDefaultModel,
    },
    hostContext,
    attribution,
    get service() { return service; },
    library,
    failNextClaim() { failNextClaimOnce = true; },
    failNextCheckpointSave() { failNextCheckpointOnce = true; },
    failNextReadDocContent() { failNextReadDocOnce = true; },
    failNextObserveRead() { failNextObserveReadOnce = true; },
    newService() { service = makeService(); return service; },
    cleanup() {
      try { storage.close(); } catch { /* ignore */ }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

export { GUIDE_SESSION_TITLE, GUIDE_WORKSPACE_TITLE };
