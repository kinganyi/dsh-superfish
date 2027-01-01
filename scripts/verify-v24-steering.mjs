#!/usr/bin/env node
/**
 * SuperFish v2.4 End-to-End Anti-False-Green Verification Suite (`scripts/verify-v24-steering.mjs`).
 *
 * Imports ONLY compiled `../lib/index.js` (identical to real DSH runtime) and verifies
 * all 11 v2.4 Project Role Governance, Bounded Steering & Cordis Lifecycle contracts
 * with both positive and negative/mutation assertions:
 *  T1.  Control v4 Schema, CHECK / partial UNIQUE constraints & schema_edition='v2.4-unified'
 *  T2.  Isolated synthetic control.sqlite v3->v4 lossless migration & membership backfill rehearsal
 *  T3.  `spawnRoleSession`: preset rule, graceful fallback, anti-race pre-upsert + rollback,
 *       strict `workspaceId` vs `cwd` mutual exclusion & `agents.withoutInitiator` enforcement
 *  T4.  Bounded anti-storm routing (`MAX_STEERING_HOPS=2`), monotonic hop anti-spoof,
 *       self-wake prevention, human hop-reset & `record_only` / `mentions:["none"]`
 *  T5.  `workspaceRegistry.archivedSessionIds` pre-flight check (never fakes delivery, HTTP 409)
 *  T6.  Role-Based Access Control (RBAC) matrix for Worker / Leader / PM across all governance tools
 *  T7.  Human-gated Project Goal Change: compile/Proxy block + 13 tools real DSH `assertToolDefinition`
 *       & `assertSupportedJsonSchema` + HTTP owner 403/200 + `goal.v(N+1).md` + 4-slot audit
 *  T8.  4-tier Question Waterfall (`Worker -> Leader -> PM -> Human`) + offline cold-recovery
 *  T9.  `superfish:project-role` dynamic context (`order=530`, `interpolate=false`, KV-Cache determinism)
 *  T10. Cordis `mountOptionalService` `subCtx.effect` + `{ dispose() }` ForkScope zero-leak teardown
 *  T11. All 11 Governance & Steering HTTP routes end-to-end closed loop
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { dshHomeDir, PLUGIN_DIR, resolveDshSourceRoot } from "./toolchain.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  applyForTest,
  buildSteeringToolDefinitions,
  canonicalJson,
  computeEventHash,
  createToolsEngineProxy,
  GENESIS_HASH,
  MAX_STEERING_HOPS,
  openSqlite,
  PROJECT_ROLE_CONTEXT_NAME,
  PROJECT_ROLE_CONTEXT_ORDER,
  resolveEscalationChain,
  resolveSteeringRecipients,
  SqliteStorage,
  verifyEventChain,
} = hostBundle;

// Load REAL DSH 0.3.0-alpha.1 `assertToolDefinition` & `assertSupportedJsonSchema`
const dshSource = resolveDshSourceRoot();
let realAssertToolDefinition = null;
let realAssertSupportedJsonSchema = null;
if (dshSource) {
  const entriesPath = join(dshSource.root, "packages", "core", "tools", "lib", "types", "entries.js");
  const schemaPath = join(dshSource.root, "packages", "core", "tools", "lib", "types", "json-schema.js");
  if (existsSync(entriesPath) && existsSync(schemaPath)) {
    const entriesMod = await import(pathToFileURL(entriesPath).href);
    const schemaMod = await import(pathToFileURL(schemaPath).href);
    if (typeof entriesMod.assertToolDefinition === "function") {
      realAssertToolDefinition = entriesMod.assertToolDefinition;
    }
    if (typeof schemaMod.assertSupportedJsonSchema === "function") {
      realAssertSupportedJsonSchema = schemaMod.assertSupportedJsonSchema;
    }
  }
}

const results = [];
const ONLY_TESTS = (process.env.SF_ONLY_TESTS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);
async function test(name, fn) {
  if (ONLY_TESTS.length > 0 && !ONLY_TESTS.some((prefix) => name.startsWith(`${prefix}.`) || name.startsWith(`${prefix} `))) {
    return;
  }
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS", ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({
      name,
      status: "FAIL",
      ms: Date.now() - t0,
      error: err instanceof Error ? err.message : String(err),
    });
    console.error(`  ✗ ${name}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(
    tmpdir(),
    `sf-v24-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {
    // Ignore transient Windows handle release
  }
}

function validateToolWithRealHost(def) {
  assert.ok(realAssertToolDefinition, "Real DSH 0.3.0 assertToolDefinition must be available");
  assert.ok(realAssertSupportedJsonSchema, "Real DSH 0.3.0 assertSupportedJsonSchema must be available");
  realAssertToolDefinition(def);
  assert.equal(def.parameters?.type, "object", `tool ${def.name} parameters must have type: object`);
  realAssertSupportedJsonSchema(def.parameters);
  assert.equal(typeof def.execute, "function", `tool ${def.name} must expose execute()`);
}

async function callApi(handler, method, url, body, peer) {
  let statusCode = 0;
  let raw = "";
  const req = { method, url, ...(body !== undefined ? { body } : {}) };
  const res = {
    writeHead(code) {
      statusCode = code;
    },
    end(chunk) {
      raw = String(chunk ?? "");
    },
  };
  await handler(req, res, peer);
  return { statusCode, json: JSON.parse(raw) };
}

const OWNER_PEER = { id: "peer-owner", principal: { kind: "owner", id: "owner" } };
const GUEST_PEER = { id: "peer-guest", principal: { kind: "guest", id: "external-bot" } };

/**
 * Rich DSH 0.3.0-alpha.1 mock host context capturing:
 * - Cordis ForkScope (`{ dispose() }`) + `subCtx.effect(...)`
 * - `agents.withoutInitiator` depth tracking
 * - `sessionController.{list,create,prompt,rename}` call recording
 * - `workspaceRegistry.{archivedSessionIds,resolveByPath}`
 * - `agentPresets.{list}`
 * - `systemPrompt.context(...)`
 * - `tools.register(...)` with real DSH `assertToolDefinition`
 * - `user-questions/request` waterfall hook
 */
function createMockHost(opts = {}) {
  let withoutInitiatorDepth = 0;
  let withoutInitiatorCalls = 0;

  const liveAgents = new Map();
  const registeredTools = new Map();
  const promptContexts = [];
  const eventListeners = new Map();
  const createCalls = [];
  const promptCalls = [];
  const renameCalls = [];
  const resolveByPathCalls = [];
  const warnings = [];
  const forkScopes = [];
  const rootEffects = [];

  const serviceActiveCounts = {
    webServer: 0,
    skills: 0,
    actionCards: 0,
    systemPrompt: 0,
  };

  const state = {
    archivedSessionIds: [...(opts.archivedSessionIds ?? [])],
    workspaceMap: new Map(Object.entries(opts.workspaceMap ?? {})),
    availablePresets: [...(opts.availablePresets ?? ["super-agent-pm", "standard"])],
    onBeforeCreate: opts.onBeforeCreate ?? null,
    failCreateMessage: null,
    failPromptMessage: null,
    runningSessionIds: new Set(opts.runningSessionIds ?? []),
    autoCompletePrompts: opts.autoCompletePrompts !== false,
    rejectPrompt: false,
    silentPrompt: false,
    turnFailure: null,
    sessionModels: new Map(Object.entries(opts.sessionModels ?? {})),
    modelCatalog: opts.modelCatalog ? new Set(opts.modelCatalog) : null,
    modelCatalogError: null,
    sessionSeq: 0,
    turnCounter: 0,
    sessionControllerEnabled: opts.sessionControllerEnabled !== false,
    agentPresetsEnabled: opts.agentPresetsEnabled !== false,
  };

  function publishSessionEvent(sessionId, type, data) {
    const seq = ++state.sessionSeq;
    const event = { type, seq, time: Date.now(), data };
    const set = eventListeners.get("session/event");
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn({ id: sessionId }, event);
      } catch {
        /* mock observers must not break the emitter */
      }
    }
  }

  let capturedQuestionHook = null;
  let capturedQuestionOpts = null;

  const sessionController = {
    async list() {
      return { items: [...state.runningSessionIds].map((id) => ({ id, sessionId: id, running: true })) };
    },
    async resolveAgent(id) {
      if (state.modelCatalogError === "__resolve_throws__") {
        throw new Error("mock resolveAgent failure");
      }
      const status = state.runningSessionIds.has(id) ? "running" : "idle";
      return {
        agent: {
          id,
          status,
          model: {
            current: () => (state.sessionModels.has(id)
              ? state.sessionModels.get(id)
              : { provider: "mock-provider", model: "mock-model" }),
          },
          session: { seq: state.sessionSeq },
        },
      };
    },
    async create(request, signal) {
      const record = {
        request: structuredClone(request),
        signal,
        inWithoutInitiator: withoutInitiatorDepth > 0,
      };
      createCalls.push(record);
      if (typeof state.onBeforeCreate === "function") {
        await state.onBeforeCreate(record);
      }
      if (state.failCreateMessage) {
        throw new Error(state.failCreateMessage);
      }
      return { sessionId: request.sessionId };
    },
    async prompt(request, signal) {
      const record = {
        request: structuredClone(request),
        signal,
        inWithoutInitiator: withoutInitiatorDepth > 0,
      };
      promptCalls.push(record);
      if (!signal || !(signal instanceof AbortSignal)) {
        throw new TypeError("DSH 0.3.0 sessionController.prompt requires AbortSignal");
      }
      if (state.failPromptMessage) {
        throw new Error(state.failPromptMessage);
      }
      if (state.rejectPrompt) {
        return { accepted: false, reason: "mock host rejected prompt", code: "MOCK_REJECTED" };
      }
      if (state.autoCompletePrompts && !state.silentPrompt) {
        const turn = ++state.turnCounter;
        const sessionId = request.sessionId;
        publishSessionEvent(sessionId, "turn/start", { turn });
        if (state.turnFailure && state.turnFailure.sessionId === sessionId) {
          publishSessionEvent(sessionId, "turn/end", {
            turn,
            reason: { kind: "error", error: state.turnFailure.error },
          });
        } else {
          publishSessionEvent(sessionId, "user/message", {
            source: { kind: "user", rpcId: request.requestId },
            content: request.content,
          });
          publishSessionEvent(sessionId, "turn/end", { turn, reason: { kind: "completed" } });
        }
      }
      return { accepted: true, requestId: request.requestId };
    },
    async rename(request) {
      renameCalls.push({
        request: structuredClone(request),
        inWithoutInitiator: withoutInitiatorDepth > 0,
      });
      return { title: request.title };
    },
  };

  const workspaceRegistry = {
    get archivedSessionIds() {
      return state.archivedSessionIds;
    },
    async resolveByPath(p) {
      resolveByPathCalls.push({ path: p, inWithoutInitiator: withoutInitiatorDepth > 0 });
      const norm = String(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      for (const [k, v] of state.workspaceMap.entries()) {
        const kn = String(k).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
        if (kn === norm) return { id: v };
      }
      return undefined;
    },
  };

  const agentPresets = {
    async list() {
      return state.availablePresets.map((id) => ({ id }));
    },
  };

  const agents = {
    get(id) {
      return liveAgents.get(id);
    },
    list() {
      return [...liveAgents.values()];
    },
    withoutInitiator(fn) {
      withoutInitiatorCalls += 1;
      withoutInitiatorDepth += 1;
      try {
        const out = fn();
        if (out && typeof out.then === "function") {
          return out.finally(() => {
            withoutInitiatorDepth -= 1;
          });
        }
        withoutInitiatorDepth -= 1;
        return out;
      } catch (err) {
        withoutInitiatorDepth -= 1;
        throw err;
      }
    },
  };

  const tools = {
    register(def) {
      if (opts.validateToolsWithRealHost !== false && realAssertToolDefinition) {
        validateToolWithRealHost(def);
      }
      registeredTools.set(def.name, def);
      return () => {
        registeredTools.delete(def.name);
      };
    },
    get(name) {
      return registeredTools.get(name);
    },
    getAll() {
      return [...registeredTools.values()];
    },
  };

  const systemPrompt = {
    context(entry) {
      promptContexts.push(entry);
      serviceActiveCounts.systemPrompt += 1;
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        serviceActiveCounts.systemPrompt -= 1;
        const idx = promptContexts.indexOf(entry);
        if (idx >= 0) promptContexts.splice(idx, 1);
      };
    },
  };

  const webServer = {
    register() {
      serviceActiveCounts.webServer += 1;
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        serviceActiveCounts.webServer -= 1;
      };
    },
  };

  const skills = {
    registerProvider() {
      serviceActiveCounts.skills += 1;
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        serviceActiveCounts.skills -= 1;
      };
    },
  };

  const actionCards = {
    register() {
      serviceActiveCounts.actionCards += 1;
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        serviceActiveCounts.actionCards -= 1;
      };
    },
  };

  const llm = {
    stream: async function* () {},
    listProviders: () => [],
    listModels: () => [],
    async isModelInCatalog(provider, model) {
      if (state.modelCatalogError) throw new Error(state.modelCatalogError);
      if (state.modelCatalog) return state.modelCatalog.has(`${provider}/${model}`);
      return true;
    },
  };

  const agentDefaultModel = {
    currentSelection: () => null,
  };

  const sessionPersistence = {};
  const sessionQuery = {};
  const connector = {
    on: () => () => {},
  };

  const serviceMap = {
    agents,
    tools,
    systemPrompt,
    webServer,
    skills,
    actionCards,
    llm,
    agentDefaultModel,
    sessionPersistence,
    sessionQuery,
    connector,
    workspaceRegistry,
    get sessionController() {
      return state.sessionControllerEnabled ? sessionController : undefined;
    },
    get agentPresets() {
      return state.agentPresetsEnabled ? agentPresets : undefined;
    },
  };

  function getService(name) {
    if (name === "sessionController") return state.sessionControllerEnabled ? sessionController : undefined;
    if (name === "agentPresets") return state.agentPresetsEnabled ? agentPresets : undefined;
    return serviceMap[name];
  }

  const ctx = {
    get: getService,
    logger: {
      info() {},
      warn(...args) {
        warnings.push(args.map(String).join(" "));
      },
      error(...args) {
        warnings.push(args.map(String).join(" "));
      },
    },
    on(eventName, handler, options) {
      if (eventName === "user-questions/request") {
        capturedQuestionHook = handler;
        capturedQuestionOpts = options;
      }
      let set = eventListeners.get(eventName);
      if (!set) {
        set = new Set();
        eventListeners.set(eventName, set);
      }
      set.add(handler);
      return () => {
        set.delete(handler);
      };
    },
    effect(fn, label) {
      const teardown = fn();
      const rec = { label, teardown, disposed: false };
      rootEffects.push(rec);
      return () => {
        if (rec.disposed) return;
        rec.disposed = true;
        if (typeof rec.teardown === "function") rec.teardown();
      };
    },
    inject(deps, callback) {
      // Simulate real Cordis 4.x ForkScope: returns `{ dispose() }` object (NOT a bare function!)
      // and passes `subCtx` whose `subCtx.effect()` collects cleanup functions executed on `fork.dispose()`.
      const subCleanups = [];
      let forkDisposed = false;
      const subCtx = {
        ...ctx,
        effect(fn) {
          const cleanup = fn();
          if (typeof cleanup === "function") {
            subCleanups.push(cleanup);
          }
          return () => {
            if (typeof cleanup === "function") cleanup();
          };
        },
      };

      let cbReturned = undefined;
      if (deps.every((d) => getService(d) !== undefined)) {
        cbReturned = callback(subCtx);
      }

      const fork = {
        deps: [...deps],
        get disposed() {
          return forkDisposed;
        },
        get subEffectCount() {
          return subCleanups.length;
        },
        dispose() {
          if (forkDisposed) return;
          forkDisposed = true;
          for (const fn of [...subCleanups].reverse()) {
            fn();
          }
          subCleanups.length = 0;
          // Note: Real Cordis does NOT invoke cbReturned if it's a bare function unless registered via effect,
          // so `subCtx.effect()` MUST be what tears down resources!
          void cbReturned;
        },
      };
      forkScopes.push(fork);
      return fork;
    },
  };

  return {
    ctx,
    state,
    liveAgents,
    registeredTools,
    promptContexts,
    eventListeners,
    createCalls,
    promptCalls,
    renameCalls,
    resolveByPathCalls,
    warnings,
    forkScopes,
    rootEffects,
    serviceActiveCounts,
    get withoutInitiatorCalls() {
      return withoutInitiatorCalls;
    },
    get capturedQuestionHook() {
      return capturedQuestionHook;
    },
    get capturedQuestionOpts() {
      return capturedQuestionOpts;
    },
    emitHostEvent(eventName, payload) {
      const set = eventListeners.get(eventName);
      if (!set) return;
      for (const fn of [...set]) fn(payload);
    },
    emitSessionEvent(sessionId, type, data) {
      publishSessionEvent(sessionId, type, data);
    },
  };
}

function setupGovernanceFixture(engine) {
  const pmBot = engine.createBot({ name: "项目经理小鱼", whenText: "统筹总目标与跨线协调" }, "owner").data;
  const leaderABot = engine.createBot({ name: "研发线负责人", whenText: "负责研发线推进" }, "owner").data;
  const leaderBBot = engine.createBot({ name: "内容线负责人", whenText: "负责内容线推进" }, "owner").data;
  const workerABot = engine.createBot({ name: "一线执行员", whenText: "专注研发线代码实现" }, "owner").data;

  const proj = engine.createProject(
    { name: "超级项目V24", type: "code" },
    "owner",
  ).data;
  const streamA = engine.createStream({
    projectKey: proj.key,
    name: "研发线",
    weight: 60,
    actorId: "owner",
  }).data;
  const streamB = engine.createStream({
    projectKey: proj.key,
    name: "内容线",
    weight: 40,
    actorId: "owner",
  }).data;

  const pmSess = engine.upsertSession({
    host: "dsh",
    sessionId: "host-pm-sess",
    botId: pmBot.botId,
    projectId: proj.projectId,
    title: "PM 主会话",
  }).data;
  const leaderASess = engine.upsertSession({
    host: "dsh",
    sessionId: "host-leader-a-sess",
    botId: leaderABot.botId,
    projectId: proj.projectId,
    streamId: streamA.streamId,
    title: "研发线负责人会话",
  }).data;
  const leaderBSess = engine.upsertSession({
    host: "dsh",
    sessionId: "host-leader-b-sess",
    botId: leaderBBot.botId,
    projectId: proj.projectId,
    streamId: streamB.streamId,
    title: "内容线负责人会话",
  }).data;
  const workerASess = engine.upsertSession({
    host: "dsh",
    sessionId: "host-worker-a-sess",
    botId: workerABot.botId,
    projectId: proj.projectId,
    streamId: streamA.streamId,
    title: "研发线执行会话",
  }).data;

  const pmMem = engine.assignProjectRole({
    projectKey: proj.key,
    botId: pmBot.botId,
    role: "pm",
    sessionTitle: pmSess.title,
    sessionUid: pmSess.sessionUid,
    assignedBy: "owner",
  }).data;
  const leaderAMem = engine.assignProjectRole({
    projectKey: proj.key,
    botId: leaderABot.botId,
    role: "leader",
    streamId: streamA.streamId,
    sessionTitle: leaderASess.title,
    sessionUid: leaderASess.sessionUid,
    assignedBy: "owner",
  }).data;
  const leaderBMem = engine.assignProjectRole({
    projectKey: proj.key,
    botId: leaderBBot.botId,
    role: "leader",
    streamId: streamB.streamId,
    sessionTitle: leaderBSess.title,
    sessionUid: leaderBSess.sessionUid,
    assignedBy: "owner",
  }).data;
  const workerAMem = engine.assignProjectRole({
    projectKey: proj.key,
    botId: workerABot.botId,
    role: "worker",
    streamId: streamA.streamId,
    sessionTitle: workerASess.title,
    sessionUid: workerASess.sessionUid,
    assignedBy: "owner",
  }).data;

  const detail = engine.getProjectDetail(proj.key).data;
  return {
    pmBot,
    leaderABot,
    leaderBBot,
    workerABot,
    proj,
    streamA,
    streamB,
    pmSess,
    leaderASess,
    leaderBSess,
    workerASess,
    pmMem,
    leaderAMem,
    leaderBMem,
    workerAMem,
    steeringRoom: detail.steeringRoom,
  };
}

console.log(`[verify-v24-steering] node=${process.version} realHostValidator=${Boolean(realAssertToolDefinition)}`);

// ── T1: Control v4 Schema, CHECK / UNIQUE constraints & schema_edition ───────
await test("T1. Control v4 Schema, CHECK/partial UNIQUE constraints & sf_meta v2.4-unified", () => {
  const dir = makeTempDir("t1-schema");
  const st = SqliteStorage.open({ dataDir: dir });
  try {
    const mig = st.getMigrationHealth();
    assert.equal(mig.control.ok, true);
    assert.ok(mig.control.version >= 6, `Control DB must be migrated to >= v6, got ${mig.control.version}`);

    const edition = st.controlDb
      .prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'")
      .get();
  assert.equal(String(edition?.value ?? ""), "v3.2-unified");

    // Verify sf_project_memberships & sf_goal_proposals exist
    const tables = st.controlDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => String(r.name));
    assert.ok(tables.includes("sf_project_memberships"));
    assert.ok(tables.includes("sf_goal_proposals"));

    // Verify 5 new columns on sf_room_messages
    const roomMsgCols = st.controlDb
      .prepare("PRAGMA table_info(sf_room_messages)")
      .all()
      .map((r) => String(r.name));
    for (const col of [
      "thread_id",
      "hop_count",
      "mentions_json",
      "delivery_status",
      "delivery_detail_json",
    ]) {
      assert.ok(roomMsgCols.includes(col), `sf_room_messages missing v4 column ${col}`);
    }

    // Seed minimal project, stream & bots for SQLite constraint assertions
    const now = "2026-12-13T10:00:00.000Z";
    st.controlDb.prepare(
      `INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, status, is_flagship, active_version, avoid_frozen, created_at)
       VALUES ('bot_pm1', 'PM1', 'org', 'org:1', 'active', 0, 1, 0, ?),
              ('bot_pm2', 'PM2', 'org', 'org:1', 'active', 0, 1, 0, ?),
              ('bot_ld1', 'LD1', 'org', 'org:1', 'active', 0, 1, 0, ?),
              ('bot_ld2', 'LD2', 'org', 'org:1', 'active', 0, 1, 0, ?)`,
    ).run(now, now, now, now);
    st.controlDb.prepare(
      `INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at)
       VALUES ('prj_t1', 't1-proj', 'T1 Project', 'code', 'active', ?, ?)`,
    ).run(now, now);
    st.controlDb.prepare(
      `INSERT INTO sf_streams (stream_id, project_id, key, name, status, created_at)
       VALUES ('str_t1_a', 'prj_t1', 'a', 'Stream A', 'active', ?),
              ('str_t1_b', 'prj_t1', 'b', 'Stream B', 'active', ?)`,
    ).run(now, now);

    // Negative CHECK 1: role='pm' AND stream_id IS NOT NULL must fail CHECK
    assert.throws(
      () =>
        st.controlDb
          .prepare(
            `INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, preset_id, status, assigned_by, created_at, updated_at)
             VALUES ('pmb_bad_pm', 'prj_t1', 'str_t1_a', 'bot_pm1', 'pm', 'super-agent-pm', 'active', 'owner', ?, ?)`,
          )
          .run(now, now),
      /CHECK/i,
      "role='pm' with non-null stream_id must be rejected by SQLite CHECK",
    );

    // Negative CHECK 2: role='leader' AND stream_id IS NULL must fail CHECK
    assert.throws(
      () =>
        st.controlDb
          .prepare(
            `INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, preset_id, status, assigned_by, created_at, updated_at)
             VALUES ('pmb_bad_ld', 'prj_t1', NULL, 'bot_ld1', 'leader', 'super-agent-pm', 'active', 'owner', ?, ?)`,
          )
          .run(now, now),
      /CHECK/i,
      "role='leader' with NULL stream_id must be rejected by SQLite CHECK",
    );

    // Positive: insert 1 active PM + 1 inactive historical PM -> succeeds
    st.controlDb
      .prepare(
        `INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, preset_id, status, assigned_by, created_at, updated_at)
         VALUES ('pmb_pm_active', 'prj_t1', NULL, 'bot_pm1', 'pm', 'super-agent-pm', 'active', 'owner', ?, ?),
                ('pmb_pm_old', 'prj_t1', NULL, 'bot_pm2', 'pm', 'super-agent-pm', 'inactive', 'owner', ?, ?)`,
      )
      .run(now, now, now, now);

    // Negative UNIQUE 1: second active PM in same project blocked by uq_sf_pm_active
    assert.throws(
      () =>
        st.controlDb
          .prepare(
            `INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, preset_id, status, assigned_by, created_at, updated_at)
             VALUES ('pmb_pm_dup', 'prj_t1', NULL, 'bot_pm2', 'pm', 'super-agent-pm', 'active', 'owner', ?, ?)`,
          )
          .run(now, now),
      /UNIQUE/i,
      "Second active PM in same project must be blocked by uq_sf_pm_active",
    );

    // Positive: active leader in Stream A & active leader in Stream B -> succeeds
    st.controlDb
      .prepare(
        `INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, preset_id, status, assigned_by, created_at, updated_at)
         VALUES ('pmb_ld_a', 'prj_t1', 'str_t1_a', 'bot_ld1', 'leader', 'super-agent-pm', 'active', 'owner', ?, ?),
                ('pmb_ld_b', 'prj_t1', 'str_t1_b', 'bot_ld2', 'leader', 'super-agent-pm', 'active', 'owner', ?, ?)`,
      )
      .run(now, now, now, now);

    // Negative UNIQUE 2: second active leader in Stream A blocked by uq_sf_stream_leader_active
    assert.throws(
      () =>
        st.controlDb
          .prepare(
            `INSERT INTO sf_project_memberships (membership_id, project_id, stream_id, bot_id, role, preset_id, status, assigned_by, created_at, updated_at)
             VALUES ('pmb_ld_a_dup', 'prj_t1', 'str_t1_a', 'bot_ld2', 'leader', 'super-agent-pm', 'active', 'owner', ?, ?)`,
          )
          .run(now, now),
      /UNIQUE/i,
      "Second active leader in same stream must be blocked by uq_sf_stream_leader_active",
    );

    // Negative CHECK on sf_goal_proposals: invalid status / blank title rejected
    assert.throws(
      () =>
        st.controlDb
          .prepare(
            `INSERT INTO sf_goal_proposals (proposal_id, project_id, base_version, title, proposed_content, proposed_by_kind, proposed_by_id, status, created_at, updated_at)
             VALUES ('gpr_bad', 'prj_t1', 0, '   ', 'body', 'bot', 'bot_pm1', 'proposed', ?, ?)`,
          )
          .run(now, now),
      /CHECK/i,
    );
  } finally {
    st.close();
    safeRm(dir);
  }
});

// ── T2: Isolated Synthetic Control DB v3 -> v4 Lossless Migration Rehearsal (zero prod DB reads) ──
await test("T2. Synthetic control.sqlite v3->v4 lossless migration & PM/leader membership backfill", () => {
  const fixture = {
    dir: makeTempDir("t2-synthetic-v3"),
    projectId: "prj_t2_fixture",
    projectKey: "t2-fixture",
    projectName: "T2 合成升级夹具项目",
    streamId: "str_t2_fixture",
    streamKey: "t2-fixture-stream",
    streamName: "T2 合成工作线",
    pmBotId: "bot_t2_pm",
    leaderBotId: "bot_t2_leader",
    eventCount: 64,
  };
  let st = null;
  try {
    // 1) Build a real v3 control.sqlite from the shipped 0001..0003 migrations only.
    const fixtureDb = openSqlite(join(fixture.dir, "control.sqlite"), { profile: "control" });
    try {
      const controlMigrationsDir = join(PLUGIN_DIR, "lib", "migrations", "control");
      const v3Migrations = readdirSync(controlMigrationsDir)
        .filter((name) => /^000[1-3]_.*\.sql$/.test(name))
        .sort();
      assert.deepEqual(
        v3Migrations.map((name) => Number.parseInt(name.slice(0, 4), 10)),
        [1, 2, 3],
        "synthetic fixture must start from shipped control migrations v1..v3",
      );
      for (const migrationName of v3Migrations) {
        const version = Number.parseInt(migrationName.slice(0, 4), 10);
        const sql = readFileSync(join(controlMigrationsDir, migrationName), "utf8").replace(/\r\n/g, "\n");
        fixtureDb.exec(sql);
        const checksum = createHash("sha256").update(sql, "utf8").digest("hex");
        fixtureDb
          .prepare("INSERT INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
          .run(version, migrationName, checksum, "2026-01-01T00:00:00.000Z");
        fixtureDb.exec(`PRAGMA user_version = ${String(version)}`);
      }
      const v3Edition = fixtureDb.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get();
      assert.equal(String(v3Edition?.value ?? ""), "v2.3-unified");
      const preTables = fixtureDb
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sf_project_memberships','sf_goal_proposals')")
        .all();
      assert.equal(preTables.length, 0, "synthetic v3 fixture must predate the v2.4 membership/goal tables");

      const now = "2026-01-01T00:00:00.000Z";
      const insertBot = fixtureDb.prepare(
        `INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, status, is_flagship, active_version, avoid_frozen, created_at)
         VALUES (?, ?, 'org', 'org:t2-fixture', 'active', 0, 1, 0, ?)`,
      );
      insertBot.run(fixture.pmBotId, "T2 合成项目经理", now);
      insertBot.run(fixture.leaderBotId, "T2 合成工作线负责人", now);
      fixtureDb.prepare(
        `INSERT INTO sf_projects (project_id, key, name, type, status, default_bot_id, created_at, updated_at)
         VALUES (?, ?, ?, 'code', 'active', ?, ?, ?)`,
      ).run(fixture.projectId, fixture.projectKey, fixture.projectName, fixture.pmBotId, now, now);
      fixtureDb.prepare(
        `INSERT INTO sf_streams (stream_id, project_id, key, name, status, leader_bot_id, created_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      ).run(fixture.streamId, fixture.projectId, fixture.streamKey, fixture.streamName, fixture.leaderBotId, now);

      // Deterministic 64-event hash chain: a real ledger to prove the v3->v4 upgrade preserves it.
      const insertEvent = fixtureDb.prepare(
        `INSERT INTO sf_events (event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject)
         VALUES (?, ?, ?, ?, ?, ?, 'sfevt@1', ?, ?, ?, ?, ?)`,
      );
      let prevHash = GENESIS_HASH;
      let prevEventId = null;
      for (let i = 0; i < fixture.eventCount; i += 1) {
        const eventId = `evt_t2_fixture_${String(i).padStart(4, "0")}`;
        const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
        const type = "t2.fixture.synthetic";
        const actor = { kind: "system", id: "fixture:t2-synthetic" };
        const subject = { kind: "project", id: fixture.projectId };
        const payload = { index: i, fixture: "t2-v3-v4" };
        const refs = [{ kind: "project", id: fixture.projectId }];
        const trace = { trace_id: `trace_t2_fixture_${String(i).padStart(4, "0")}` };
        const hash = computeEventHash({
          event_id: eventId,
          ts,
          type,
          actor,
          subject,
          payload,
          cause_event_id: prevEventId,
          refs,
          schema: "sfevt@1",
          trace,
          prev_hash: prevHash,
        });
        insertEvent.run(
          eventId,
          ts,
          type,
          canonicalJson(payload),
          prevEventId,
          canonicalJson(refs),
          canonicalJson(trace),
          prevHash,
          hash,
          canonicalJson(actor),
          canonicalJson(subject),
        );
        prevHash = hash;
        prevEventId = eventId;
      }
    } finally {
      fixtureDb.close();
    }

    // 2) Boot the real storage layer on the synthetic v3 dir: migrations v4..latest must run losslessly.
    st = SqliteStorage.open({ dataDir: fixture.dir });
    const mig = st.getMigrationHealth();
    assert.equal(mig.control.ok, true);
    assert.ok(mig.control.version >= 6, `Migrated fixture must reach Control DB >= v6, got ${mig.control.version}`);

    const fk = st.controlDb.prepare("PRAGMA foreign_key_check").all();
    assert.equal(fk.length, 0, `foreign_key_check must be empty: ${JSON.stringify(fk.slice(0, 5))}`);
    const integrity = st.controlDb.prepare("PRAGMA integrity_check").get();
    assert.equal(Object.values(integrity ?? {})[0], "ok");

    const chain = verifyEventChain(st.iterateAllEvents());
    assert.equal(chain.ok, true, `sf_events hash-chain broken: ${chain.reason}`);
    assert.equal(chain.verified, fixture.eventCount, `expected ${fixture.eventCount} verified synthetic events, got ${chain.verified}`);
    assert.equal(chain.total, fixture.eventCount);
    assert.equal(chain.verified, chain.total);

    const edition = st.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get();
    assert.equal(String(edition?.value ?? ""), "v3.2-unified");

    const projectRow = st.controlDb
      .prepare("SELECT project_id, name, default_bot_id FROM sf_projects WHERE project_id = ?")
      .get(fixture.projectId);
    assert.ok(projectRow, "synthetic v3 project must survive the migration");
    assert.equal(String(projectRow.name), fixture.projectName);
    assert.equal(String(projectRow.default_bot_id), fixture.pmBotId);

    // v2.4 backfill: existing project.default_bot_id -> active PM (super-agent-pm)
    const pmRow = st.controlDb
      .prepare(
        `SELECT membership_id, bot_id, role, preset_id, status, stream_id, assigned_by
         FROM sf_project_memberships
         WHERE project_id = ? AND role = 'pm' AND status = 'active'`,
      )
      .get(fixture.projectId);
    assert.ok(pmRow, "synthetic project default bot must be backfilled as active PM");
    assert.equal(pmRow.bot_id, fixture.pmBotId);
    assert.equal(pmRow.preset_id, "super-agent-pm");
    assert.equal(pmRow.stream_id, null);
    assert.equal(pmRow.assigned_by, "migration_v24");

    // v2.4 backfill: existing stream.leader_bot_id -> active leader (super-agent-pm)
    const leaderRow = st.controlDb
      .prepare(
        `SELECT membership_id, bot_id, role, preset_id, status, stream_id, assigned_by
         FROM sf_project_memberships
         WHERE project_id = ? AND stream_id = ? AND role = 'leader' AND status = 'active'`,
      )
      .get(fixture.projectId, fixture.streamId);
    assert.ok(leaderRow, "synthetic stream leader bot must be backfilled as active leader");
    assert.equal(leaderRow.bot_id, fixture.leaderBotId);
    assert.equal(leaderRow.preset_id, "super-agent-pm");
    assert.equal(leaderRow.stream_id, fixture.streamId);
    assert.equal(leaderRow.assigned_by, "migration_v24");

    console.log(
      `    ↳ synthetic v3->v4 rehearsal: events=${chain.verified}/${chain.total}, fk=0, PM=${pmRow.bot_id}, leader=${leaderRow.bot_id} (preset=${pmRow.preset_id})`,
    );
  } finally {
    try {
      st?.close();
    } catch {
      /* ignore */
    }
    safeRm(fixture.dir);
  }
});

// ── T3: spawnRoleSession preset, fallback, pre-upsert, workspaceId/cwd mutex, withoutInitiator ──
await test("T3. spawnRoleSession presets, fallback, anti-race pre-upsert + rollback, workspaceId/cwd mutex & withoutInitiator", async () => {
  const dir = makeTempDir("t3-spawn");
  const wsDirA = makeTempDir("t3-ws-matched");
  const wsDirB = makeTempDir("t3-ws-unmatched");
  const preUpsertVerified = [];
  let runtimeHandle = null;

  const host = createMockHost({
    workspaceMap: { [wsDirA]: "ws_matched_001" },
    availablePresets: ["super-agent-pm", "standard"],
    onBeforeCreate(record) {
      // Anti-150ms race verification: BEFORE create() completes, sf_sessions MUST already hold pre-reserved row!
      const preRow = runtimeHandle.engine.getSessionByHostId("dsh", record.request.sessionId);
      assert.equal(preRow.ok, true, "sf_sessions must already contain pre-reserved row BEFORE create()");
      assert.ok(preRow.data && preRow.data.status === "active", "Pre-reserved session must be active");
      preUpsertVerified.push(record.request.sessionId);
    },
  });

  runtimeHandle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, steeringDispatcher } = runtimeHandle;
    const pmBot = engine.createBot({ name: "PM-T3", whenText: "统筹" }, "owner").data;
    const ldBot = engine.createBot({ name: "Leader-T3", whenText: "负责" }, "owner").data;
    const wkBot = engine.createBot({ name: "Worker-T3", whenText: "执行" }, "owner").data;
    const proj = engine.createProject({ name: "SpawnProj", type: "code" }, "owner").data;
    const stA = engine.createStream({
      projectKey: proj.key,
      name: "Core",
      weight: 100,
      actorId: "owner",
    }).data;

    // 3a. PM with matched workspace path -> preset=super-agent-pm, ONLY workspaceId (NO cwd!)
    const pmSpawn = await steeringDispatcher.spawnRoleSession({
      projectKey: proj.key,
      botId: pmBot.botId,
      role: "pm",
      title: "T3 PM 会话",
      cwd: wsDirA,
      initialPrompt: "启动项目统筹",
    });
    assert.equal(pmSpawn.ok, true);
    assert.equal(pmSpawn.presetId, "super-agent-pm");
    assert.equal(pmSpawn.presetFallbackFrom, null);
    assert.equal(pmSpawn.workspaceId, "ws_matched_001");
    assert.equal(pmSpawn.cwd, null);
    const pmCreate = host.createCalls[0];
    assert.equal(pmCreate.request.workspaceId, "ws_matched_001");
    assert.equal("cwd" in pmCreate.request, false, "create() MUST NOT pass cwd when workspaceId matched");
    assert.equal(pmCreate.inWithoutInitiator, true, "create() must run inside agents.withoutInitiator");
    assert.equal(host.renameCalls[0].inWithoutInitiator, true, "rename() must run inside agents.withoutInitiator");
    assert.equal(host.promptCalls[0].inWithoutInitiator, true, "initial prompt() must run inside agents.withoutInitiator");
    assert.equal(host.resolveByPathCalls[0].inWithoutInitiator, true, "resolveByPath() must run inside agents.withoutInitiator");

    // 3b. Worker with existing unmatched directory -> preset=standard, ONLY cwd (NO workspaceId!)
    const wkSpawn = await steeringDispatcher.spawnRoleSession({
      projectKey: proj.key,
      botId: wkBot.botId,
      role: "worker",
      streamId: stA.streamId,
      title: "T3 Worker 会话",
      cwd: wsDirB,
    });
    assert.equal(wkSpawn.ok, true);
    assert.equal(wkSpawn.presetId, "standard");
    assert.equal(wkSpawn.presetFallbackFrom, null);
    assert.equal(wkSpawn.workspaceId, null);
    assert.equal(wkSpawn.cwd, wsDirB);
    const wkCreate = host.createCalls[1];
    assert.equal(wkCreate.request.cwd, wsDirB);
    assert.equal("workspaceId" in wkCreate.request, false, "create() MUST NOT pass workspaceId when unmatched");

    // 3c. Negative / Degradation: `super-agent-pm` absent -> Leader falls back to `standard` & marks `presetFallbackFrom`
    host.state.availablePresets = ["standard"];
    const ldSpawn = await steeringDispatcher.spawnRoleSession({
      projectKey: proj.key,
      botId: ldBot.botId,
      role: "leader",
      streamId: stA.streamId,
      title: "T3 Leader 会话",
      cwd: join(dir, "nonexistent-dir-xyz"),
    });
    assert.equal(ldSpawn.ok, true);
    assert.equal(ldSpawn.presetId, "standard");
    assert.equal(ldSpawn.presetFallbackFrom, "super-agent-pm");
    const ldCreate = host.createCalls[2];
    assert.equal("workspaceId" in ldCreate.request, false, "nonexistent dir must pass neither workspaceId nor cwd");
    assert.equal("cwd" in ldCreate.request, false, "nonexistent dir must pass neither workspaceId nor cwd");

    // Verify all 3 spawns passed anti-race pre-upsert check before create()
    assert.equal(preUpsertVerified.length, 3);

    // 3d. Negative rollback: when create() throws, pre-reserved session is rolled back to status='closed'
    host.state.failCreateMessage = "simulated DSH create failure";
    const failSpawn = await steeringDispatcher.spawnRoleSession({
      projectKey: proj.key,
      botId: wkBot.botId,
      role: "worker",
      streamId: stA.streamId,
      title: "T3 失败会话",
    });
    assert.equal(failSpawn.ok, false);
    assert.equal(failSpawn.code, "SESSION_CREATE_FAILED");
    const failedSessionId = host.createCalls[3].request.sessionId;
    const rolledBack = engine.getSessionByHostId("dsh", failedSessionId);
    assert.equal(rolledBack.ok, true);
    assert.equal(rolledBack.data.status, "closed", "Failed create() must roll back pre-reserved session to closed");
    host.state.failCreateMessage = null;
  } finally {
    runtimeHandle.dispose();
    safeRm(dir);
    safeRm(wsDirA);
    safeRm(wsDirB);
  }
});

// ── T4: Bounded Anti-Storm Routing (MAX_STEERING_HOPS=2) & Self-Wake Guard ───
await test("T4. Bounded routing (MAX_STEERING_HOPS=2), anti-spoof hop monotonic, self-wake guard & human reset", async () => {
  assert.equal(MAX_STEERING_HOPS, 2);
  const dir = makeTempDir("t4-routing");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;
    const fx = setupGovernanceFixture(engine);
    const postTool = host.registeredTools.get("superfish_post_steering");
    assert.ok(postTool, "superfish_post_steering must be registered");

    // Step 1: Human posts message (hop=0) -> wakes PM with AbortSignal + mode='queue'
    const humanRes = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body: "请 @项目经理小鱼 协调研发线尽快出接口方案" },
      OWNER_PEER,
    );
    assert.equal(humanRes.statusCode, 201);
    assert.equal(humanRes.json.ok, true);
    const msg1 = humanRes.json.data.message;
    assert.equal(msg1.hopCount, 0);
    assert.equal(msg1.deliveryStatus, "delivered");
    const threadId = msg1.threadId || msg1.messageId;
    assert.equal(host.promptCalls.length, 1);
    assert.equal(host.promptCalls[0].request.sessionId, fx.pmSess.sessionId);
    assert.equal(host.promptCalls[0].request.mode, "queue");
    assert.ok(host.promptCalls[0].signal instanceof AbortSignal);

    // Step 2: PM replies in same threadId with @研发线负责人 AND @项目经理小鱼 (self!) -> hop=1
    //         Must wake Leader A ONLY; PM must NEVER self-wake!
    const pmReply = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.pmBot.name,
        body: "收到，@研发线负责人 @项目经理小鱼 请今天内确认接口边界。",
        kind: "handoff",
        threadId,
        botId: fx.pmBot.botId,
      },
      { callId: "call_pm_1", agent: { id: fx.pmSess.sessionId } },
    );
    // Allow outbox async dispatch microtasks to settle
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(pmReply.hopCount, 1);
    const pmMsgCheck = engine.getRoomMessage(pmReply.messageId).data;
    assert.equal(pmMsgCheck.deliveryStatus, "delivered");
    assert.equal(host.promptCalls.length, 2, "Only Leader A should be woken (no self-wake for PM)");
    assert.equal(host.promptCalls[1].request.sessionId, fx.leaderASess.sessionId);

    // Step 2b. Thread read must include the root message (its message_id is the
    // thread key even though its thread_id column is NULL) together with replies.
    const readSteeringTool = host.registeredTools.get("superfish_read_steering");
    assert.ok(readSteeringTool, "superfish_read_steering must be registered");
    const threadRead = await readSteeringTool.execute({
      projectKey: fx.proj.key,
      threadId,
      limit: 50,
    });
    assert.equal(threadRead.ok, true);
    const threadIds = threadRead.messages.map((m) => m.messageId);
    assert.ok(threadIds.includes(msg1.messageId), "thread read MUST include the owner root message");
    assert.ok(threadIds.includes(pmReply.messageId), "thread read MUST include replies in the same thread");
    assert.equal(threadIds[0], msg1.messageId, "root message must be first in chronological order");
    assert.ok(threadRead.messages.length >= 2, "thread read must return root + reply");

    // Step 2c. Multiple role memberships may share one botId (flagship BOT staffing PM +
    // leaders in different sessions). A leader @PM must wake the PM session; only the
    // sender's own session is self, never every membership with the same botId.
    const sharedBotMemberships = [
      {
        membershipId: "pmb_shared_pm", projectId: fx.proj.projectId, streamId: null, streamName: null,
        botId: "bot_shared_flagship", botName: "超级肥鱼", role: "pm",
        sessionUid: "ses_shared_pm", hostSessionId: "host_shared_pm", presetId: "super-agent-pm",
        title: "项目经理", status: "active",
      },
      {
        membershipId: "pmb_shared_leader", projectId: fx.proj.projectId, streamId: fx.streamA.streamId, streamName: fx.streamA.name,
        botId: "bot_shared_flagship", botName: "超级肥鱼", role: "leader",
        sessionUid: "ses_shared_leader", hostSessionId: "host_shared_leader", presetId: "super-agent-pm",
        title: "工作线负责人", status: "active",
      },
    ];
    const leaderMentionsPm = resolveSteeringRecipients({
      senderKind: "bot",
      senderBotId: "bot_shared_flagship",
      senderSessionUid: "ses_shared_leader",
      explicitMentions: ["role:pm"],
      body: "@项目经理 这是一条跨会话的同 BOT @ 测试",
      hopCount: 0,
      memberships: sharedBotMemberships,
      streams: [fx.streamA],
    });
    assert.deepEqual(
      leaderMentionsPm.targets.map((t) => t.membershipId),
      ["pmb_shared_pm"],
      "same-bot sibling session @PM must resolve to the PM session (not be dropped as self-wake)",
    );
    const pmMentionsPm = resolveSteeringRecipients({
      senderKind: "bot",
      senderBotId: "bot_shared_flagship",
      senderSessionUid: "ses_shared_pm",
      explicitMentions: ["role:pm"],
      body: "@项目经理 自己@自己",
      hopCount: 0,
      memberships: sharedBotMemberships,
      streams: [fx.streamA],
    });
    assert.equal(pmMentionsPm.targets.length, 0, "a session mentioning its own role must still never self-wake");
    const noSessionIdentity = resolveSteeringRecipients({
      senderKind: "bot",
      senderBotId: "bot_shared_flagship",
      senderSessionUid: null,
      explicitMentions: ["role:pm"],
      body: "@项目经理 会话身份缺失时回退防自唤醒",
      hopCount: 0,
      memberships: sharedBotMemberships,
      streams: [fx.streamA],
    });
    assert.equal(noSessionIdentity.targets.length, 0, "missing session identity must fall back to botId self-wake exclusion");

    // Step 3: Negative anti-spoof! Leader A replies in same threadId with @PM AND maliciously passes hopCount=0!
    //         Server MUST enforce monotonic increment -> hop=2 -> HARD CIRCUIT BREAKER (skipped, 0 new prompt calls)
    const leaderSpoofReply = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.leaderABot.name,
        body: "@项目经理小鱼 已确认，请回评。",
        kind: "status",
        threadId,
        hopCount: 0, // Malicious spoof attempt to reset hop counter!
        botId: fx.leaderABot.botId,
      },
      { callId: "call_ld_spoof", agent: { id: fx.leaderASess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(leaderSpoofReply.hopCount, 2, "Server MUST override spoofed hopCount=0 to monotonic hop=2");
    const spoofedCheck = engine.getRoomMessage(leaderSpoofReply.messageId).data;
    assert.equal(spoofedCheck.deliveryStatus, "skipped", "hop>=2 MUST circuit-break to deliveryStatus='skipped'");
    assert.equal(spoofedCheck.deliveryDetail.blockedByHopLimit, true);
    assert.equal(host.promptCalls.length, 2, "Circuit breaker MUST emit ZERO new sessionController.prompt calls");

    // Step 4: Human subsequently speaks in the SAME threadId -> hop resets to 0 & resumes wake-up!
    const humanResume = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body: "我已看过，@项目经理小鱼 请继续整理成最终方案", threadId },
      OWNER_PEER,
    );
    assert.equal(humanResume.statusCode, 201);
    assert.equal(humanResume.json.data.message.hopCount, 0);
    assert.equal(humanResume.json.data.message.deliveryStatus, "delivered");
    assert.equal(host.promptCalls.length, 3, "Human message in same threadId must reset hop and wake PM");
    assert.equal(host.promptCalls[2].request.sessionId, fx.pmSess.sessionId);

    // Step 5: Explicit record_only / mentions:["none"] -> deliveryStatus='recorded', ZERO wake-ups
    const recOnly = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body: "纯纪要存档", deliveryMode: "record_only", mentions: ["none"] },
      OWNER_PEER,
    );
    assert.equal(recOnly.statusCode, 201);
    assert.equal(recOnly.json.data.message.deliveryStatus, "recorded");
    assert.equal(host.promptCalls.length, 3, "record_only / mentions:['none'] MUST trigger zero wakes");

    // Step 6: A message to a RUNNING target must be steered into its current turn (mode="steer"),
    // never appended to the DSH message queue strip; idle targets keep mode="queue" (asserted in Step 1).
    host.state.runningSessionIds.add(fx.leaderASess.sessionId);
    const runningPost = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      {
        body: "运行中投递测试：请把这条作为当前回合的 steer 输入。",
        mentions: [`stream:${fx.streamA.streamId}`],
        kind: "status",
      },
      OWNER_PEER,
    );
    assert.equal(runningPost.statusCode, 201);
    await new Promise((r) => setTimeout(r, 30));
    const runningPrompt = host.promptCalls[host.promptCalls.length - 1];
    assert.equal(runningPrompt.request.sessionId, fx.leaderASess.sessionId, "running-target test must deliver to Leader A");
    assert.equal(
      runningPrompt.request.mode,
      "steer",
      "a message to a RUNNING session must use steer (current context), not queue (later-turn inbox)",
    );
    host.state.runningSessionIds.delete(fx.leaderASess.sessionId);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T5: archivedSessionIds Pre-flight Guard (Never Fakes Delivery, HTTP 409) ─
await test("T5. archivedSessionIds pre-flight guard blocks delivery (failed/SESSION_ARCHIVED & HTTP 409)", async () => {
  const dir = makeTempDir("t5-archived");
  const host = createMockHost({ archivedSessionIds: ["host-pm-sess"] });
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;
    const fx = setupGovernanceFixture(engine);

    // 5a. Steering post targeting archived PM -> failed with SESSION_ARCHIVED, prompt() NEVER called
    const postRes = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body: "@项目经理小鱼 请检查归档门禁" },
      OWNER_PEER,
    );
    assert.equal(postRes.statusCode, 201);
    const msg = postRes.json.data.message;
    assert.equal(msg.deliveryStatus, "failed");
    assert.equal(msg.deliveryDetail.targets[0].code, "SESSION_ARCHIVED");
    assert.equal(host.promptCalls.length, 0, "prompt() MUST NOT be called for archived session");

    // 5b. Direct HTTP /wake on archived membership -> HTTP 409 + SESSION_ARCHIVED, prompt() still 0
    const wakeRes = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/memberships/${fx.pmMem.membershipId}/wake`,
      { prompt: "请立即汇报进度" },
      OWNER_PEER,
    );
    assert.equal(wakeRes.statusCode, 409);
    assert.equal(wakeRes.json.ok, false);
    assert.equal(wakeRes.json.error.code, "SESSION_ARCHIVED");
    assert.equal(host.promptCalls.length, 0);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T6: Role-Based Access Control (RBAC) Matrix (Worker / Leader / PM) ───────
await test("T6. RBAC matrix across Worker, Leader (same vs cross stream) and PM governance tools", async () => {
  const dir = makeTempDir("t6-rbac");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const fx = setupGovernanceFixture(engine);
    const newWorkerBot = engine.createBot({ name: "新执行员", whenText: "辅助开发" }, "owner").data;
    const newLeaderBot = engine.createBot({ name: "新负责人", whenText: "负责测试线" }, "owner").data;

    // Grant `project.root.bind` policy to Leader A & PM so RBAC (not L2 policy) is what allows/blocks
    for (const botId of [fx.leaderABot.botId, fx.pmBot.botId]) {
      engine.createPolicy({
        subjectKind: "bot",
        subjectId: botId,
        capability: "project.root.bind",
        scopeKind: "project",
        scopeId: fx.proj.projectId,
        effect: "allow",
        grantedBy: "owner",
        humanApprovalVerified: true,
        reason: "T6 RBAC test root-bind grant",
      });
    }

    const manageTool = host.registeredTools.get("superfish_manage_project");
    const assignTool = host.registeredTools.get("superfish_assign_project_role");
    const spawnTool = host.registeredTools.get("superfish_spawn_project_session");
    const goalTool = host.registeredTools.get("superfish_propose_goal_change");

    const workerExec = { callId: "c_wk", agent: { id: fx.workerASess.sessionId } };
    const leaderAExec = { callId: "c_ldA", agent: { id: fx.leaderASess.sessionId } };
    const pmExec = { callId: "c_pm", agent: { id: fx.pmSess.sessionId } };

    // 6a. Worker MUST be rejected on ALL 4 governance write tools
    assert.equal(
      (await manageTool.execute({ projectKey: fx.proj.key, action: "upsert_kr", streamId: fx.streamA.streamId, title: "KR" }, workerExec)).error,
      "ROLE_PERMISSION_DENIED",
    );
    assert.equal(
      (await assignTool.execute({ projectKey: fx.proj.key, botId: newWorkerBot.botId, role: "worker", streamId: fx.streamA.streamId }, workerExec)).error,
      "ROLE_PERMISSION_DENIED",
    );
    assert.equal(
      (await spawnTool.execute({ projectKey: fx.proj.key, role: "worker", botId: newWorkerBot.botId, streamId: fx.streamA.streamId }, workerExec)).error,
      "ROLE_PERMISSION_DENIED",
    );
    assert.equal(
      (await goalTool.execute({ projectKey: fx.proj.key, title: "篡改目标", proposedContent: "# Hack" }, workerExec)).error,
      "ROLE_PERMISSION_DENIED",
    );

    // 6b. Leader A: inside Stream A (old upsert_kr is DEPRECATED_ACTION — AI can only propose via
    // superfish_propose_key_result; bind_root, spawn_worker still allowed)
    const ldKr = await manageTool.execute(
      { projectKey: fx.proj.key, action: "upsert_kr", streamId: fx.streamA.streamId, title: "完成 API 联调" },
      leaderAExec,
    );
    assert.equal(ldKr.ok, false);
    assert.equal(ldKr.error, "DEPRECATED_ACTION");
    const ldBind = await manageTool.execute(
      { projectKey: fx.proj.key, action: "bind_root", streamId: fx.streamA.streamId, path: "I:/work/stream-a-repo", label: "研发子仓" },
      leaderAExec,
    );
    assert.equal(ldBind.ok, true);
    // BOTs need a read surface for already-bound roots so they do not retry bind_root
    // and misread POLICY_DENIED as "directory not bound".
    const rosterTool = host.registeredTools.get("superfish_get_project_roster");
    const rosterWithRoots = await rosterTool.execute({ projectKey: fx.proj.key });
    assert.equal(rosterWithRoots.ok, true);
    assert.ok(Array.isArray(rosterWithRoots.roots), "roster read must expose bound project roots");
    assert.ok(
      rosterWithRoots.roots.some((r) => String(r.path).toLowerCase().includes("stream-a-repo")),
      "roster roots must include the newly bound directory",
    );
    const bindRootTool = host.registeredTools.get("superfish_bind_project_root");
    assert.ok(
      String(bindRootTool?.description ?? "").includes("project.root.bind") && String(bindRootTool?.description ?? "").includes("POLICY_DENIED"),
      "bind tool description must explain the project.root.bind policy boundary and POLICY_DENIED semantics",
    );
    assert.ok(
      String(manageTool.description ?? "").includes("project.root.bind") && String(manageTool.description ?? "").includes("花名册"),
      "manage_project description must explain bind_root policy and roster-vs-grant distinction",
    );
    const ldSpawnWk = await spawnTool.execute(
      { projectKey: fx.proj.key, role: "worker", botId: newWorkerBot.botId, streamId: fx.streamA.streamId, sessionTitle: "T6 执行员会话" },
      leaderAExec,
    );
    assert.equal(ldSpawnWk.ok, true);
    assert.equal(ldSpawnWk.presetId, "standard");

    // 6c. Leader A: DENIED for create_stream, cross-stream ops (Stream B), assign_leader, propose_goal_change
    assert.equal(
      (await manageTool.execute({ projectKey: fx.proj.key, action: "create_stream", name: "越权建线" }, leaderAExec)).error,
      "ROLE_PERMISSION_DENIED",
    );
    assert.equal(
      (await manageTool.execute({ projectKey: fx.proj.key, action: "upsert_kr", streamId: fx.streamB.streamId, title: "跨线建KR" }, leaderAExec)).error,
      "ROLE_PERMISSION_DENIED",
    );
    assert.equal(
      (await spawnTool.execute({ projectKey: fx.proj.key, role: "worker", botId: newWorkerBot.botId, streamId: fx.streamB.streamId }, leaderAExec)).error,
      "ROLE_PERMISSION_DENIED",
    );
    assert.equal(
      (await assignTool.execute({ projectKey: fx.proj.key, botId: newLeaderBot.botId, role: "leader", streamId: fx.streamA.streamId }, leaderAExec)).error,
      "ROLE_PERMISSION_DENIED",
    );
    assert.equal(
      (await goalTool.execute({ projectKey: fx.proj.key, title: "越权改目标", proposedContent: "# Nope" }, leaderAExec)).error,
      "ROLE_PERMISSION_DENIED",
    );

    // 6d. PM: ALLOWED for create_stream, assign_leader, update_stream_weight, spawn_leader, propose_goal_change
    const pmStream = await manageTool.execute(
      { projectKey: fx.proj.key, action: "create_stream", name: "测试验收线", weight: 20 },
      pmExec,
    );
    assert.equal(pmStream.ok, true);
    const stCId = pmStream.stream.streamId;

    const pmAssignLd = await assignTool.execute(
      { projectKey: fx.proj.key, botId: newLeaderBot.botId, role: "leader", streamId: stCId, sessionTitle: "T6 验收线负责人" },
      pmExec,
    );
    assert.equal(pmAssignLd.ok, true);

    const pmWeight = await manageTool.execute(
      { projectKey: fx.proj.key, action: "update_stream_weight", streamId: stCId, weight: 35 },
      pmExec,
    );
    assert.equal(pmWeight.ok, true);

    const pmSpawnLd = await spawnTool.execute(
      { projectKey: fx.proj.key, role: "leader", botId: newLeaderBot.botId, streamId: stCId, sessionTitle: "T6 验收线负责人（拉起）" },
      pmExec,
    );
    assert.equal(pmSpawnLd.ok, true);
    assert.equal(pmSpawnLd.presetId, "super-agent-pm");

    const pmGoal = await goalTool.execute(
      { projectKey: fx.proj.key, title: "V2.4 总目标修订", proposedContent: "# 目标 V2.4\n- 全部门禁绿灯", rationale: "PM 起草" },
      pmExec,
    );
    assert.equal(pmGoal.ok, true);
    assert.equal(pmGoal.proposal.status, "proposed");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T7: Human-Gated Goal Change (Proxy + 13 Real DSH Tools + HTTP Owner Gate) ─
await test("T7. Goal change human gate: ToolsProxy block, 13 tools real assertToolDefinition, HTTP 403/200 & goal.v(N+1).md + 4-slot audit", async () => {
  const dir = makeTempDir("t7-goal-gate");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler, questionRouter, steeringDispatcher, outbox } = handle;
    const fx = setupGovernanceFixture(engine);

    // 7a. Runtime Proxy MUST physically block approveGoalProposal & rejectGoalProposal
    const proxy = createToolsEngineProxy(engine);
    assert.throws(() => proxy.approveGoalProposal, /ENGINE_SCOPE_VIOLATION/);
    assert.throws(() => proxy.rejectGoalProposal, /ENGINE_SCOPE_VIOLATION/);

    // 7b. All registered tools (7 base + 6 v2.4 governance + hive-retire session/notify tools) pass REAL DSH `assertToolDefinition` + `assertSupportedJsonSchema`, ZERO approve/reject tool
    const allTools = buildSteeringToolDefinitions({
      engine: proxy,
      questionRouter,
      steeringDispatcher,
      outbox,
    });
    const requiredBaseAndV24Tools = [
      "superfish_patrol_project",
      "superfish_bind_project_root",
      "superfish_answer_question",
      "superfish_escalate_question",
      "superfish_post_steering",
      "superfish_pull_analysis_batch",
      "superfish_report_analysis_batch",
      "superfish_get_project_roster",
      "superfish_assign_project_role",
      "superfish_manage_project",
      "superfish_spawn_project_session",
      "superfish_propose_goal_change",
      "superfish_read_steering",
    ];
    const toolNameSet = new Set(allTools.map((t) => t.name));
    assert.ok(allTools.length >= 13, `Expected >= 13 tools, got ${allTools.length}`);
    for (const reqName of requiredBaseAndV24Tools) {
      assert.ok(toolNameSet.has(reqName), `Missing expected base/v2.4 tool: ${reqName}`);
    }
    assert.equal(handle.toolRegistrationErrors.length, 0);
    for (const def of allTools) {
      assert.equal(/(approve|reject)/i.test(def.name), false, `AI tool MUST NOT expose approve/reject: ${def.name}`);
      validateToolWithRealHost(def);
    }

    // Negative mutation proof that real DSH validator genuinely rejects malformed tools/schemas
    assert.throws(
      () =>
        realAssertToolDefinition({
          name: "bad_tool_no_render",
          description: "missing output.render",
          parameters: { type: "object" },
          output: { schema: { type: "object" } },
          execute: async () => ({}),
        }),
      /must declare output/i,
    );
    assert.throws(
      () =>
        realAssertSupportedJsonSchema({
          type: "object",
          properties: { count: { type: "integer", minimum: 1 } },
        }),
      /unsupported JSON schema/i,
    );

    // 7c. Create goal proposal as PM -> verify domain blocks bot self-approval
    const propRes = engine.proposeGoalChange({
      projectKey: fx.proj.key,
      title: "正式发布 V2.4",
      proposedContent: "# V2.4 正式总目标\n1. 多岗位自治\n2. 有界防风暴",
      rationale: "完成全量回归",
      proposedByKind: "bot",
      proposedById: fx.pmBot.botId,
    });
    assert.equal(propRes.ok, true);
    const proposalId = propRes.data.proposalId;

    const botSelfApprove = engine.approveGoalProposal({
      proposalId,
      actorId: fx.pmBot.botId,
      actorKind: "bot",
      humanApprovalVerified: true,
    });
    assert.equal(botSelfApprove.ok, false);
    assert.ok(
      botSelfApprove.code === "HUMAN_GATE_REQUIRED" || botSelfApprove.code === "POLICY_DENIED",
      `Bot self-approval must be denied, got ${botSelfApprove.code}`,
    );

    // 7d. HTTP non-owner MUST get 403 OWNER_REQUIRED
    const guestApprove = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/goal-proposals/${proposalId}/approve`,
      { note: "尝试越权批准" },
      GUEST_PEER,
    );
    assert.equal(guestApprove.statusCode, 403);
    assert.equal(guestApprove.json.error.code, "OWNER_REQUIRED");

    // 7e. HTTP verified owner gets 200 -> writes goal.v1.md to disk & records 4-slot audit
    const ownerApprove = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/goal-proposals/${proposalId}/approve`,
      { note: "安逸确认生效" },
      OWNER_PEER,
    );
    assert.equal(ownerApprove.statusCode, 200);
    assert.equal(ownerApprove.json.ok, true);
    const appliedDoc = ownerApprove.json.data.appliedDoc;
    assert.equal(appliedDoc.version, 1);
    assert.ok(appliedDoc.path.endsWith("goal.v1.md"), `Expected goal.v1.md, got ${appliedDoc.path}`);
    const diskPath = join(dir, appliedDoc.path);
    assert.ok(existsSync(diskPath), `Approved goal file must exist on disk: ${diskPath}`);
    assert.ok(readFileSync(diskPath, "utf8").includes("V2.4 正式总目标"));

    // Verify 4-slot audit row in control.sqlite
    const ro = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const audit = ro
        .prepare(
          `SELECT actor_kind, actor_id, decision, on_behalf_of, recorded_by, delegation_ref
           FROM sf_audit
           WHERE action = 'project.goal.approve' AND target_id = ? AND decision = 'allow'`,
        )
        .get(proposalId);
      assert.ok(audit, "Must record allow audit row for owner goal approval");
      assert.equal(audit.actor_kind, "human");
      assert.equal(audit.on_behalf_of, "human:owner");
      assert.equal(audit.recorded_by, "panel:http");
      assert.equal(audit.delegation_ref, "human_gate:project.goal.approve");
    } finally {
      ro.close();
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T8: 4-Tier Question Waterfall (Worker -> Leader -> PM -> Human) + Cold Recovery ─
await test("T8. 4-tier question waterfall (Worker->Leader->PM->Human) + offline cold-recovery", async () => {
  const dir = makeTempDir("t8-waterfall");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const fx = setupGovernanceFixture(engine);
    assert.ok(typeof host.capturedQuestionHook === "function");
    assert.equal(host.capturedQuestionOpts?.prepend, true);
    assert.equal(host.capturedQuestionOpts?.global, true);

    // Note: liveAgents is EMPTY -> both Leader A and PM are OFFLINE!
    let nextCalledForWorker = false;
    const workerAskPromise = host.capturedQuestionHook(
      {
        agent: { id: fx.workerASess.sessionId },
        wait: { callId: "call_worker_q1" },
        questions: [{ id: "q1", question: "是否需要保留旧字段兼容？" }],
      },
      async () => {
        nextCalledForWorker = true;
        return { answers: [] };
      },
    );

    // Give fire-and-forget cold-recovery promptSession a tick to run
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(nextCalledForWorker, false, "Worker question must be intercepted, NOT passed straight to human");
    assert.equal(host.promptCalls.length, 1, "Offline Leader A must be cold-recovered via SteeringDispatcher.promptSession");
    assert.equal(host.promptCalls[0].request.sessionId, fx.leaderASess.sessionId);
    assert.equal(host.promptCalls[0].request.mode, "queue");

    const tickets = engine.listQuestionTickets({ projectId: fx.proj.projectId }).data;
    assert.equal(tickets.length, 1);
    const ticket = tickets[0];
    assert.equal(ticket.status, "routed_to_leader");
    assert.equal(ticket.leaderBotId, fx.leaderABot.botId);

    // Leader escalates to PM via `superfish_escalate_question(target="pm")` -> wakes offline PM!
    const escalateTool = host.registeredTools.get("superfish_escalate_question");
    const escOut = await escalateTool.execute(
      {
        ticketId: ticket.ticketId,
        target: "pm",
        leaderContext: "涉及全局数据契约，请 PM 拍板",
        recommendation: "建议保留只读兼容一版",
        botId: fx.leaderABot.botId,
      },
      { callId: "call_ld_esc", agent: { id: fx.leaderASess.sessionId } },
    );
    assert.equal(escOut.status, "escalated_to_pm");
    assert.equal(escOut.notifiedPm, true);
    assert.equal(host.promptCalls.length, 2, "notify_ticket_escalated must wake offline PM session");
    assert.equal(host.promptCalls[1].request.sessionId, fx.pmSess.sessionId);
    assert.ok(host.promptCalls[1].request.content[0].text.includes(ticket.ticketId));

    // PM answers -> immediately unblocks suspended Worker Promise!
    const answerTool = host.registeredTools.get("superfish_answer_question");
    const ansOut = await answerTool.execute(
      {
        ticketId: ticket.ticketId,
        botId: fx.pmBot.botId,
        answers: [{ id: "q1", selected: [], custom: "保留兼容至 v2.5" }],
      },
      { callId: "call_pm_ans", agent: { id: fx.pmSess.sessionId } },
    );
    assert.equal(ansOut.ok, true);
    assert.equal(ansOut.unblockedLive, true);

    const resolvedPayload = await workerAskPromise;
    assert.equal(resolvedPayload.answers[0].custom, "保留兼容至 v2.5");

    // Negative / Passthrough: PM itself asks a question -> passthrough_human, next() IS called directly!
    const pmRoute = resolveEscalationChain({
      project: engine.getProjectDetail(fx.proj.key).data.project,
      streams: engine.getProjectDetail(fx.proj.key).data.streams,
      memberships: engine.listProjectMemberships(fx.proj.projectId).data,
      askingSession: fx.pmSess,
    });
    assert.equal(pmRoute.action, "passthrough_human");

    let nextCalledForPm = false;
    const pmPass = await host.capturedQuestionHook(
      {
        agent: { id: fx.pmSess.sessionId },
        wait: { callId: "call_pm_q1" },
        questions: [{ id: "q_pm", question: "是否批准 v2.4 提测？" }],
      },
      async () => {
        nextCalledForPm = true;
        return { answers: [{ id: "q_pm", selected: [], custom: "人类批准" }] };
      },
    );
    assert.equal(nextCalledForPm, true, "PM question MUST passthrough directly to human next()");
    assert.equal(pmPass.answers[0].custom, "人类批准");
    assert.equal(engine.listQuestionTickets({ projectId: fx.proj.projectId }).data.length, 1, "PM passthrough must not create ticket");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T9: superfish:project-role Dynamic Context (order=530, interpolate=false, KV-Cache) ─
await test("T9. superfish:project-role context (order=530, interpolate=false, KV-Cache byte determinism & {{raw}} safety)", async () => {
  const dir = makeTempDir("t9-role-ctx");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const fx = setupGovernanceFixture(engine);

    const entry = host.promptContexts.find((e) => e.name === PROJECT_ROLE_CONTEXT_NAME);
    assert.ok(entry, "superfish:project-role must be registered on ctx.systemPrompt.context");
    assert.equal(entry.name, "superfish:project-role");
    assert.equal(entry.order, 530);
    assert.equal(PROJECT_ROLE_CONTEXT_ORDER, 530);
    assert.equal(entry.required, false);
    assert.equal(entry.interpolate, false);

    // Seed goal doc & steering message containing raw `{{raw}}` template syntax
    const gProp = engine.proposeGoalChange({
      projectKey: fx.proj.key,
      title: "模板安全总目标",
      proposedContent: "保留原始占位符 {{raw_template}} 不被插值崩溃",
      proposedByKind: "human",
      proposedById: "owner",
    }).data;
    engine.approveGoalProposal({
      proposalId: gProp.proposalId,
      actorId: "owner",
      actorKind: "human",
      humanApprovalVerified: true,
    });
    const t9Msg = engine.postRoomMessage({
      roomId: fx.steeringRoom.roomId,
      actor: "owner",
      kind: "status",
      body: "注意检查 {{raw}} 字面量安全",
      mentions: ["none"],
      deliveryStatus: "recorded",
      dispatch: false,
    });
    assert.equal(t9Msg.ok, true);

    // Non-project session -> ""
    const unrelatedBot = engine.createBot({ name: "闲聊BOT", whenText: "日常" }, "owner").data;
    const unrelatedSess = engine.upsertSession({
      host: "dsh",
      sessionId: "host-non-project-sess",
      botId: unrelatedBot.botId,
      title: "非项目会话",
    }).data;
    assert.equal(entry.text({ session: { id: unrelatedSess.sessionId } }), "");
    assert.equal(entry.text({ session: { id: "unknown-session-id" } }), "");

    // PM / Leader / Worker role contexts
    const pmCtx1 = entry.text({ session: { id: fx.pmSess.sessionId } });
    const ldCtx = entry.text({ session: { id: fx.leaderASess.sessionId } });
    const wkCtx = entry.text({ session: { id: fx.workerASess.sessionId } });

    assert.ok(pmCtx1.includes("项目经理（PM）"));
    assert.ok(pmCtx1.includes("{{raw_template}}"));
    assert.ok(pmCtx1.includes("{{raw}}"));
    assert.ok(ldCtx.includes("工作线负责人（Leader）"));
    assert.ok(ldCtx.includes("研发线"));
    assert.ok(wkCtx.includes("一线执行成员（Worker）"));

    // KV-Cache byte-for-byte determinism across separate ticks (zero timestamps / random IDs)
    await new Promise((r) => setTimeout(r, 25));
    const pmCtx2 = entry.text({ session: { id: fx.pmSess.sessionId } });
    assert.equal(pmCtx1, pmCtx2, "Unchanged state MUST yield byte-for-byte identical project-role context");
    assert.equal(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(pmCtx1), false, "Context must not embed dynamic ISO timestamps");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T10: Cordis mountOptionalService subCtx.effect & { dispose() } Zero-Leak ─
await test("T10. Cordis mountOptionalService subCtx.effect & { dispose() } ForkScope zero-leak teardown", () => {
  const dir = makeTempDir("t10-cordis");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    // Verify optional services mounted via ForkScope (`{ dispose() }`) and registered subCtx.effect cleanups
    assert.ok(host.forkScopes.length >= 8, `Expected >=8 optional service ForkScopes, got ${host.forkScopes.length}`);
    assert.equal(host.serviceActiveCounts.webServer, 1);
    assert.equal(host.serviceActiveCounts.skills, 1);
    assert.equal(host.serviceActiveCounts.actionCards, 1);
    assert.equal(host.serviceActiveCounts.systemPrompt, 2); // root guidance + project-role (shared-memory defaults off)

    for (const fork of host.forkScopes) {
      assert.equal(fork.disposed, false);
      assert.ok(fork.subEffectCount >= 1, `ForkScope for [${fork.deps.join(",")}] MUST register cleanup via subCtx.effect`);
    }

    // Mid-lifecycle single ForkScope disposal (simulating Cordis hot-unloading `skills` service)
    const skillsFork = host.forkScopes.find((f) => f.deps.includes("skills"));
    assert.ok(skillsFork);
    skillsFork.dispose();
    assert.equal(host.serviceActiveCounts.skills, 0, "Disposing skills ForkScope must trigger subCtx.effect cleanup immediately");

    // Full plugin dispose() must cleanly dispose every remaining ForkScope & leave ZERO active listeners
    handle.dispose();
    for (const fork of host.forkScopes) {
      assert.equal(fork.disposed, true, `ForkScope [${fork.deps.join(",")}] was not disposed on handle.dispose()`);
    }
    assert.equal(host.serviceActiveCounts.webServer, 0);
    assert.equal(host.serviceActiveCounts.skills, 0);
    assert.equal(host.serviceActiveCounts.actionCards, 0);
    assert.equal(host.serviceActiveCounts.systemPrompt, 0);
    assert.equal(host.registeredTools.size, 0, "All registered tools must be removed on dispose()");
    for (const [evt, set] of host.eventListeners.entries()) {
      assert.equal(set.size, 0, `Event listener leaked for ${evt}: ${set.size}`);
    }

    // Idempotent second dispose() must not throw
    handle.dispose();
  } finally {
    try {
      handle.dispose();
    } catch {
      /* ignore */
    }
    safeRm(dir);
  }
});

// ── T11: All 11 Governance & Steering HTTP Routes End-to-End Closed Loop ─────
await test("T11. All 11 Governance & Steering HTTP routes end-to-end closed loop", async () => {
  const dir = makeTempDir("t11-http");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;
    const pmBot = engine.createBot({ name: "HTTP-PM", whenText: "统筹" }, "owner").data;
    const wkBot = engine.createBot({ name: "HTTP-Worker", whenText: "执行" }, "owner").data;
    const proj = engine.createProject({ name: "HTTP闭环项目", type: "code" }, "owner").data;
    const stA = engine.createStream({ projectKey: proj.key, name: "主线", weight: 100, actorId: "owner" }).data;
    const base = `/superfish/api/projects/${proj.key}`;

    // 1. GET /roster
    const r1 = await callApi(panelHandler, "GET", `${base}/roster`, undefined, OWNER_PEER);
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.json.ok, true);
    assert.equal(r1.json.data.projectKey, proj.key);

    // 2. POST /memberships (create PM & Worker memberships)
    const r2pm = await callApi(
      panelHandler,
      "POST",
      `${base}/memberships`,
      { botId: pmBot.botId, role: "pm", title: "总项目经理", sessionTitle: "HTTP PM 会话" },
      OWNER_PEER,
    );
    assert.equal(r2pm.statusCode, 201);
    const pmMemId = r2pm.json.data.membershipId;
    assert.equal(r2pm.json.data.spawn.ok, true, "POST /memberships must spawn a native session when no existing sessionUid is given");
    assert.equal(r2pm.json.data.sessionTitle, "HTTP PM 会话");

    const r2wk = await callApi(
      panelHandler,
      "POST",
      `${base}/memberships`,
      { botId: wkBot.botId, role: "worker", streamId: stA.streamId, title: "开发专员", sessionTitle: "HTTP Worker 会话" },
      OWNER_PEER,
    );
    assert.equal(r2wk.statusCode, 201);
    const wkMemId = r2wk.json.data.membershipId;

    // 3. POST /memberships/:id/spawn (explicit session name required; replaces the bound session)
    const r3 = await callApi(
      panelHandler,
      "POST",
      `${base}/memberships/${pmMemId}/spawn`,
      { sessionTitle: "HTTP PM 会话 v2" },
      OWNER_PEER,
    );
    assert.equal(r3.statusCode, 201);
    assert.equal(r3.json.data.presetId, "super-agent-pm");
    assert.equal(r3.json.data.title, "HTTP PM 会话 v2");
    const pmHostSid = r3.json.data.hostSessionId;

    // 4. POST /memberships/:id/wake
    const r4 = await callApi(
      panelHandler,
      "POST",
      `${base}/memberships/${pmMemId}/wake`,
      { prompt: "请开始巡检", mode: "queue" },
      OWNER_PEER,
    );
    assert.equal(r4.statusCode, 200);
    assert.equal(r4.json.data.status, "queued", "prompt admission without a confirming turn ack is queued, not delivered");

    // 5. DELETE /memberships/:id
    const r5 = await callApi(panelHandler, "DELETE", `${base}/memberships/${wkMemId}`, undefined, OWNER_PEER);
    assert.equal(r5.statusCode, 200);
    const rosterAfterDel = await callApi(panelHandler, "GET", `${base}/roster`, undefined, OWNER_PEER);
    assert.equal(
      rosterAfterDel.json.data.memberships.some((m) => m.membershipId === wkMemId),
      false,
      "Deleted membership must no longer appear in active roster",
    );

    // 6. POST /goal-proposals (create two proposals: one to approve, one to reject)
    const r6a = await callApi(
      panelHandler,
      "POST",
      `${base}/goal-proposals`,
      { title: "目标草案 A", proposedContent: "# 目标 A\n通过版本", rationale: "用于批准闭环" },
      OWNER_PEER,
    );
    assert.equal(r6a.statusCode, 201);
    const propA = r6a.json.data.proposalId;

    const r6b = await callApi(
      panelHandler,
      "POST",
      `${base}/goal-proposals`,
      { title: "目标草案 B", proposedContent: "# 目标 B\n退回版本", rationale: "用于退回闭环" },
      OWNER_PEER,
    );
    assert.equal(r6b.statusCode, 201);
    const propB = r6b.json.data.proposalId;

    // 7. GET /goal-proposals
    const r7 = await callApi(panelHandler, "GET", `${base}/goal-proposals?status=proposed`, undefined, OWNER_PEER);
    assert.equal(r7.statusCode, 200);
    assert.equal(r7.json.data.length, 2);

    // 8. POST /goal-proposals/:id/reject (reject B first, before A supersedes pending drafts)
    const r8 = await callApi(
      panelHandler,
      "POST",
      `${base}/goal-proposals/${propB}/reject`,
      { note: "范围过大先退回" },
      OWNER_PEER,
    );
    assert.equal(r8.statusCode, 200);
    assert.equal(r8.json.data.status, "rejected");

    // 9. POST /goal-proposals/:id/approve (approve A; verify sibling pending proposal is auto-superseded)
    const r6c = await callApi(
      panelHandler,
      "POST",
      `${base}/goal-proposals`,
      { title: "目标草案 C（待替代）", proposedContent: "# 目标 C\n旧草案", rationale: "验证批准后自动 superseded" },
      OWNER_PEER,
    );
    assert.equal(r6c.statusCode, 201);
    const propC = r6c.json.data.proposalId;

    const r9 = await callApi(
      panelHandler,
      "POST",
      `${base}/goal-proposals/${propA}/approve`,
      { note: "批准草案 A" },
      OWNER_PEER,
    );
    assert.equal(r9.statusCode, 200);
    assert.equal(r9.json.data.proposal.status, "approved");

    const supersededCheck = await callApi(panelHandler, "GET", `${base}/goal-proposals?status=superseded`, undefined, OWNER_PEER);
    assert.equal(supersededCheck.statusCode, 200);
    assert.ok(supersededCheck.json.data.some((p) => p.proposalId === propC));

    // 10. POST /steering/post (simulate initial failure while PM archived, then recover via /retry!)
    host.state.archivedSessionIds.push(pmHostSid);
    const r10 = await callApi(
      panelHandler,
      "POST",
      `${base}/steering/post`,
      { body: "@HTTP-PM 验收第 10 与第 11 条路由" },
      OWNER_PEER,
    );
    assert.equal(r10.statusCode, 201);
    const failedMsgId = r10.json.data.message.messageId;
    assert.equal(r10.json.data.message.deliveryStatus, "failed");

    // 11. POST /steering/:messageId/retry (unarchive PM -> after anti-storm backoff window, retry delivers!)
    host.state.archivedSessionIds.length = 0;
    const t11Claim = engine.storage.controlDb
      .prepare("SELECT lease_expires_at FROM sf_delivery_claims WHERE room_message_id = ?")
      .get(failedMsgId);
    if (t11Claim?.lease_expires_at) {
      const waitMs = new Date(String(t11Claim.lease_expires_at)).getTime() - Date.now() + 80;
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, 15_000)));
    }
    const r11 = await callApi(
      panelHandler,
      "POST",
      `${base}/steering/${failedMsgId}/retry`,
      {},
      OWNER_PEER,
    );
    assert.equal(r11.statusCode, 200);
    assert.equal(r11.json.data.dispatch.status, "delivered");
    assert.equal(r11.json.data.message.deliveryStatus, "delivered");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T12 (R1 Adversarial): Omit threadId / Forged random threadId + hopCount=0 ─
await test("T12. [R1 Adversarial] Omit threadId, random threadId + hopCount=0, secondary dispatcher guard & human reset", async () => {
  const dir = makeTempDir("t12-r1-adv");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler, steeringDispatcher } = handle;
    const fx = setupGovernanceFixture(engine);
    const postTool = host.registeredTools.get("superfish_post_steering");
    assert.ok(postTool, "superfish_post_steering must be registered");

    // Phase A: Human speaks -> 4 consecutive BOT mutual-@ rounds with OMITTED threadId
    const h1 = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body: "请 @项目经理小鱼 启动 R1 无 threadId 抗绕过测试" },
      OWNER_PEER,
    );
    assert.equal(h1.statusCode, 201);
    assert.equal(host.promptCalls.length, 1);

    // Round 1 (no threadId): allowed once (hop=1 -> wakes Leader A)
    const r1 = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.pmBot.name,
        body: "@研发线负责人 第1轮无threadId交接",
        kind: "handoff",
        botId: fx.pmBot.botId,
      },
      { callId: "c_r1_1", agent: { id: fx.pmSess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(r1.hopCount, 1);
    assert.equal(r1.blockedByHopLimit, false);
    assert.equal(engine.getRoomMessage(r1.messageId).data.deliveryStatus, "delivered");
    assert.equal(host.promptCalls.length, 2, "Round 1 without threadId should wake once");

    // Rounds 2, 3, 4 (no threadId): ALL must hard circuit-break with 0 new prompts
    for (let round = 2; round <= 4; round += 1) {
      const isLeaderTurn = round % 2 === 0;
      const res = await postTool.execute(
        {
          projectKey: fx.proj.key,
          actor: isLeaderTurn ? fx.leaderABot.name : fx.pmBot.name,
          body: isLeaderTurn ? `@项目经理小鱼 第${round}轮无threadId回抛` : `@研发线负责人 第${round}轮无threadId回抛`,
          kind: "status",
          botId: isLeaderTurn ? fx.leaderABot.botId : fx.pmBot.botId,
        },
        {
          callId: `c_r1_${round}`,
          agent: { id: isLeaderTurn ? fx.leaderASess.sessionId : fx.pmSess.sessionId },
        },
      );
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(res.hopCount >= 2, `Round ${round} without threadId must have hop>=2, got ${res.hopCount}`);
      assert.equal(res.blockedByHopLimit, true, `Round ${round} must set blockedByHopLimit=true`);
      assert.equal(res.deliveryStatus, "skipped", `Round ${round} must be skipped`);
      const persisted = engine.getRoomMessage(res.messageId).data;
      assert.equal(persisted.deliveryStatus, "skipped");
      assert.equal(persisted.deliveryDetail.blockedByHopLimit, true);
      assert.equal(host.promptCalls.length, 2, `Round ${round} MUST emit 0 new prompts`);
    }

    // Phase B: Human speaks again -> resets room streak! Then BOTs forge fresh random threadIds + hopCount=0
    const h2 = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body: "@项目经理小鱼 人类再次发言，重置跳数" },
      OWNER_PEER,
    );
    assert.equal(h2.statusCode, 201);
    assert.equal(host.promptCalls.length, 3, "Human message must reset streak and wake PM");

    const forge1 = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.pmBot.name,
        body: "@研发线负责人 伪造新threadId第一轮",
        threadId: "forged-rand-thread-aaa",
        hopCount: 0,
        botId: fx.pmBot.botId,
      },
      { callId: "c_f1", agent: { id: fx.pmSess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(forge1.hopCount, 1, "Spoofed hopCount=0 must be clamped up to 1");
    assert.equal(forge1.blockedByHopLimit, false);
    assert.equal(host.promptCalls.length, 4, "First BOT relay after human reset should wake Leader A");

    const forge2 = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.leaderABot.name,
        body: "@项目经理小鱼 换全新随机threadId+hopCount=0企图绕过熔断",
        threadId: "forged-rand-thread-bbb",
        hopCount: 0,
        botId: fx.leaderABot.botId,
      },
      { callId: "c_f2", agent: { id: fx.leaderASess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(forge2.hopCount >= 2, `Forged random threadId round 2 must have hop>=2, got ${forge2.hopCount}`);
    assert.equal(forge2.blockedByHopLimit, true);
    assert.equal(forge2.deliveryStatus, "skipped");
    assert.equal(host.promptCalls.length, 4, "Forged random threadId + hopCount=0 MUST emit 0 new prompts");

    // Secondary defense-in-depth: direct engine.postRoomMessage with hopCount=0 + new random threadId
    // dispatched through SteeringDispatcher MUST ALSO circuit-break!
    const directForged = engine.postRoomMessage({
      roomId: fx.steeringRoom.roomId,
      sessionUid: fx.pmSess.sessionUid,
      botId: fx.pmBot.botId,
      actor: fx.pmBot.name,
      kind: "handoff",
      body: "@研发线负责人 绕过tool层直写hopCount=0测试二级防御",
      threadId: "direct-forged-thread-ccc",
      hopCount: 0,
      deliveryStatus: "pending",
      dispatch: false,
    }).data;
    const directDispatch = await steeringDispatcher.dispatchSteeringMessage({
      roomId: fx.steeringRoom.roomId,
      messageId: directForged.messageId,
      projectId: fx.proj.projectId,
    });
    assert.equal(directDispatch.blockedByHopLimit, true, "Secondary guard in dispatcher must block forged direct msg");
    assert.equal(directDispatch.status, "skipped");
    assert.equal(host.promptCalls.length, 4, "Secondary guard must emit 0 new prompts");

    // Phase C: Human speaks a 3rd time -> streak resets and wakes again cleanly
    const h3 = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body: "@研发线负责人 人类第三次介入，应立即恢复唤醒" },
      OWNER_PEER,
    );
    assert.equal(h3.statusCode, 201);
    assert.equal(h3.json.data.message.deliveryStatus, "delivered");
    assert.equal(host.promptCalls.length, 5, "Human intervention must immediately restore wake-up");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T13 (O1 Adversarial): Honest notifiedPm (false when no PM, single wake when PM exists) ─
await test("T13. [O1 Adversarial] escalateTicket(target='pm') reports honest notifiedPm=false without PM and wakes exactly once with PM", async () => {
  const dir = makeTempDir("t13-o1-adv");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, questionRouter } = handle;

    // Case 1: Project WITHOUT any active PM
    const leaderBot = engine.createBot({ name: "孤立线负责人", whenText: "负责线A" }, "owner").data;
    const workerBot = engine.createBot({ name: "孤立执行员", whenText: "执行线A" }, "owner").data;
    const projNoPm = engine.createProject({ name: "无PM项目", type: "code" }, "owner").data;
    const stNoPm = engine.createStream({
      projectKey: projNoPm.key,
      name: "无PM线",
      weight: 100,
      actorId: "owner",
    }).data;
    const workerSess = engine.upsertSession({
      host: "dsh",
      sessionId: "host-nopm-worker",
      botId: workerBot.botId,
      projectId: projNoPm.projectId,
      streamId: stNoPm.streamId,
      title: "无PM线执行会话",
    }).data;
    const ticketNoPm = engine.createQuestionTicket({
      projectId: projNoPm.projectId,
      streamId: stNoPm.streamId,
      sourceSessionUid: workerSess.sessionUid,
      sourceHostSessionId: workerSess.sessionId,
      sourceBotId: workerBot.botId,
      leaderBotId: leaderBot.botId,
      leaderSessionUid: null,
      questions: [{ id: "q_nopm", question: "无PM项目能否直接升级PM？" }],
      status: "routed_to_leader",
    }).data;

    const escNoPm = await questionRouter.escalateTicket({
      ticketId: ticketNoPm.ticketId,
      target: "pm",
      leaderContext: "尝试升级给不存在的PM",
      actorKind: "bot",
      actorId: leaderBot.botId,
    });
    assert.equal(escNoPm.ok, true);
    assert.equal(escNoPm.notifiedPm, false, "MUST NOT falsely report notifiedPm=true when no active PM exists");
    assert.ok(typeof escNoPm.notifyReason === "string" && escNoPm.notifyReason.length > 0);
    assert.equal(host.promptCalls.length, 0, "Zero prompts should be emitted when no PM exists");

    // Case 2: Project WITH active PM -> notifiedPm=true and EXACTLY 1 prompt (no double wake via outbox!)
    const fx = setupGovernanceFixture(engine);
    const ticketWithPm = engine.createQuestionTicket({
      projectId: fx.proj.projectId,
      streamId: fx.streamA.streamId,
      sourceSessionUid: fx.workerASess.sessionUid,
      sourceHostSessionId: fx.workerASess.sessionId,
      sourceBotId: fx.workerABot.botId,
      leaderBotId: fx.leaderABot.botId,
      leaderSessionUid: fx.leaderASess.sessionUid,
      questions: [{ id: "q_withpm", question: "有PM项目升级只应唤醒一次？" }],
      status: "routed_to_leader",
    }).data;

    const escWithPm = await questionRouter.escalateTicket({
      ticketId: ticketWithPm.ticketId,
      target: "pm",
      leaderContext: "请求PM拍板",
      recommendation: "按规范执行",
      actorKind: "bot",
      actorId: fx.leaderABot.botId,
    });
    assert.equal(escWithPm.ok, true);
    assert.equal(escWithPm.notifiedPm, true, "MUST report notifiedPm=true when PM session was genuinely woken");
    assert.equal(host.promptCalls.length, 1, "PM MUST be woken exactly once (no duplicate outbox wake)");
    assert.equal(host.promptCalls[0].request.sessionId, fx.pmSess.sessionId);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T14 (O2 + Y5 Adversarial): Cross-stream KR hijack & cross-project/casual session PM theft ─
await test("T14. [O2+Y5 Adversarial] Leader cannot hijack another stream's KR; cross-project/casual session cannot inherit pinned PM", async () => {
  const dir = makeTempDir("t14-o2-y5-adv");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const fx = setupGovernanceFixture(engine);
    const manageTool = host.registeredTools.get("superfish_manage_project");
    assert.ok(manageTool);

    // Seed KR on Stream B, Stream A, and Project-level (streamId=null) — Owner-created active KRs.
    const krB = engine.createKeyResult({
      projectKey: fx.proj.key,
      streamId: fx.streamB.streamId,
      title: "内容线原始KR",
      deliverable: "内容线交付物",
      visibleOutcome: "内容线可见结果",
      acceptance: "保持不变",
      requiredKinds: ["link"],
      actorId: "owner", humanApprovalVerified: true,
    }).data;
    const krProj = engine.createKeyResult({
      projectKey: fx.proj.key,
      streamId: null,
      title: "项目级总KR",
      deliverable: "项目级交付物",
      visibleOutcome: "项目级可见结果",
      acceptance: "项目级验收",
      requiredKinds: ["link"],
      actorId: "owner", humanApprovalVerified: true,
    }).data;
    const krA = engine.createKeyResult({
      projectKey: fx.proj.key,
      streamId: fx.streamA.streamId,
      title: "研发线原始KR",
      deliverable: "研发线交付物",
      visibleOutcome: "研发线可见结果",
      acceptance: "研发线验收",
      requiredKinds: ["link"],
      actorId: "owner", humanApprovalVerified: true,
    }).data;

    const leaderAExec = { callId: "c_o2_ldA", agent: { id: fx.leaderASess.sessionId } };

    // O2-a: Leader A passes own streamId=streamA + Stream B's krId -> MUST be blocked!
    const hijackB = await manageTool.execute(
      {
        projectKey: fx.proj.key,
        action: "upsert_kr",
        streamId: fx.streamA.streamId,
        krId: krB.krId,
        title: "被研发线恶意劫持的KR",
      },
      leaderAExec,
    );
    assert.equal(hijackB.ok, false);
    assert.equal(hijackB.error, "ROLE_PERMISSION_DENIED");

    // O2-b: Leader A passes own streamId=streamA + project-level krId (streamId=null) -> MUST be blocked!
    const hijackProj = await manageTool.execute(
      {
        projectKey: fx.proj.key,
        action: "upsert_kr",
        streamId: fx.streamA.streamId,
        krId: krProj.krId,
        title: "被研发线篡改的项目级KR",
      },
      leaderAExec,
    );
    assert.equal(hijackProj.ok, false);
    assert.equal(hijackProj.error, "ROLE_PERMISSION_DENIED");

    // Verify both krB and krProj remained completely intact
    const detailAfter = engine.getProjectDetail(fx.proj.key).data;
    const krBAfter = detailAfter.keyResults.find((k) => k.krId === krB.krId);
    const krProjAfter = detailAfter.keyResults.find((k) => k.krId === krProj.krId);
    assert.equal(krBAfter.streamId, fx.streamB.streamId, "krB.streamId must remain unchanged");
    assert.equal(krBAfter.title, "内容线原始KR", "krB.title must remain unchanged");
    assert.equal(krProjAfter.streamId, null, "krProj.streamId must remain null");
    assert.equal(krProjAfter.title, "项目级总KR", "krProj.title must remain unchanged");

    // v3.1: even for its own Stream A KR, old upsert_kr is DEPRECATED_ACTION (AI must propose).
    const ownUpdate = await manageTool.execute(
      {
        projectKey: fx.proj.key,
        action: "upsert_kr",
        streamId: fx.streamA.streamId,
        krId: krA.krId,
        title: "研发线更新后KR",
      },
      leaderAExec,
    );
    assert.equal(ownUpdate.ok, false);
    assert.equal(ownUpdate.error, "DEPRECATED_ACTION");

    // Y5: Cross-project session sharing pmBot.botId & casual unbound session sharing pmBot.botId
    // MUST NOT inherit pinned PM governance rights on `fx.proj`!
    const otherProj = engine.createProject({ name: "无关项目二号", type: "code" }, "owner").data;
    const otherProjSess = engine.upsertSession({
      host: "dsh",
      sessionId: "host-other-proj-pm-bot",
      botId: fx.pmBot.botId,
      projectId: otherProj.projectId,
      title: "别项目的同名BOT会话",
    }).data;
    const casualSess = engine.upsertSession({
      host: "dsh",
      sessionId: "host-casual-pm-bot",
      botId: fx.pmBot.botId,
      projectId: null,
      title: "普通闲聊会话",
    }).data;

    const crossProjAttempt = await manageTool.execute(
      { projectKey: fx.proj.key, action: "create_stream", name: "跨项目越权建线" },
      { callId: "c_y5_1", agent: { id: otherProjSess.sessionId } },
    );
    assert.equal(crossProjAttempt.error, "ROLE_PERMISSION_DENIED");

    const casualAttempt = await manageTool.execute(
      { projectKey: fx.proj.key, action: "create_stream", name: "闲聊会话越权建线" },
      { callId: "c_y5_2", agent: { id: casualSess.sessionId } },
    );
    assert.equal(casualAttempt.error, "ROLE_PERMISSION_DENIED");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T15 (O3 + Y4 Adversarial): Worker/3rd-party cannot answer Leader/PM ticket + bind fail check ─
await test("T15. [O3+Y4 Adversarial] Worker & unauthorized BOTs blocked from superfish_answer_question; spawnRoleSession fails honestly on bad membershipId", async () => {
  const dir = makeTempDir("t15-o3-y4-adv");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, steeringDispatcher } = handle;
    const fx = setupGovernanceFixture(engine);
    const answerTool = host.registeredTools.get("superfish_answer_question");
    const escalateTool = host.registeredTools.get("superfish_escalate_question");
    assert.ok(answerTool && escalateTool);

    // Create an unrelated 3rd-party Worker B in Stream B
    const workerBBot = engine.createBot({ name: "内容线执行员B", whenText: "执行内容" }, "owner").data;
    const workerBSess = engine.upsertSession({
      host: "dsh",
      sessionId: "host-worker-b-sess",
      botId: workerBBot.botId,
      projectId: fx.proj.projectId,
      streamId: fx.streamB.streamId,
      title: "内容线执行会话B",
    }).data;
    engine.assignProjectRole({
      projectKey: fx.proj.key,
      botId: workerBBot.botId,
      role: "worker",
      streamId: fx.streamB.streamId,
      sessionTitle: workerBSess.title,
      sessionUid: workerBSess.sessionUid,
      assignedBy: "owner",
    });

    // Worker A asks a question -> routed_to_leader (Leader A)
    const workerAskPromise = host.capturedQuestionHook(
      {
        agent: { id: fx.workerASess.sessionId },
        wait: { callId: "call_o3_q1" },
        questions: [{ id: "q1", question: "是否允许直接修改表结构？" }],
      },
      async () => ({ answers: [] }),
    );
    await new Promise((r) => setTimeout(r, 25));
    const ticket = engine.listQuestionTickets({ projectId: fx.proj.projectId, status: "routed_to_leader" }).data[0];
    assert.ok(ticket, "Ticket must be routed_to_leader");

    // O3-a: Asking Worker A tries to self-answer -> MUST be denied!
    const selfAns = await answerTool.execute(
      {
        ticketId: ticket.ticketId,
        botId: fx.workerABot.botId,
        answers: [{ id: "q1", selected: [], custom: "我自答同意" }],
      },
      { callId: "c_o3_self", agent: { id: fx.workerASess.sessionId } },
    );
    assert.equal(selfAns.ok, false);
    assert.equal(selfAns.error, "ROLE_PERMISSION_DENIED");
    assert.equal(engine.getQuestionTicket(ticket.ticketId).data.status, "routed_to_leader");

    // O3-b: Unrelated Worker B tries to answer -> MUST be denied!
    const thirdPartyWorkerAns = await answerTool.execute(
      {
        ticketId: ticket.ticketId,
        botId: workerBBot.botId,
        answers: [{ id: "q1", selected: [], custom: "无关Worker越权答复" }],
      },
      { callId: "c_o3_wkB", agent: { id: workerBSess.sessionId } },
    );
    assert.equal(thirdPartyWorkerAns.ok, false);
    assert.equal(thirdPartyWorkerAns.error, "ROLE_PERMISSION_DENIED");
    assert.equal(engine.getQuestionTicket(ticket.ticketId).data.status, "routed_to_leader");

    // O3-c: Wrong Stream Leader B tries to answer Stream A's ticket -> MUST be denied!
    const wrongLeaderAns = await answerTool.execute(
      {
        ticketId: ticket.ticketId,
        botId: fx.leaderBBot.botId,
        answers: [{ id: "q1", selected: [], custom: "跨线Leader越权答复" }],
      },
      { callId: "c_o3_ldB", agent: { id: fx.leaderBSess.sessionId } },
    );
    assert.equal(wrongLeaderAns.ok, false);
    assert.equal(wrongLeaderAns.error, "ROLE_PERMISSION_DENIED");
    assert.equal(engine.getQuestionTicket(ticket.ticketId).data.status, "routed_to_leader");

    // O3-d: Genuine target Leader A answers -> succeeds & unblocks Worker A!
    const realLeaderAns = await answerTool.execute(
      {
        ticketId: ticket.ticketId,
        botId: fx.leaderABot.botId,
        answers: [{ id: "q1", selected: [], custom: "按迁表规范先出迁移脚本" }],
      },
      { callId: "c_o3_ldA", agent: { id: fx.leaderASess.sessionId } },
    );
    assert.equal(realLeaderAns.ok, true);
    assert.equal(realLeaderAns.unblockedLive, true);
    const resolved = await workerAskPromise;
    assert.equal(resolved.answers[0].custom, "按迁表规范先出迁移脚本");
    assert.equal(engine.getQuestionTicket(ticket.ticketId).data.status, "answered");

    // O3-e: Escalated-to-PM ticket cannot be answered by Leader A, ONLY by active PM!
    const escTicket = engine.createQuestionTicket({
      projectId: fx.proj.projectId,
      streamId: fx.streamA.streamId,
      sourceSessionUid: fx.workerASess.sessionUid,
      sourceHostSessionId: fx.workerASess.sessionId,
      sourceBotId: fx.workerABot.botId,
      leaderBotId: fx.leaderABot.botId,
      leaderSessionUid: fx.leaderASess.sessionUid,
      questions: [{ id: "q_pm_only", question: "是否调整发布窗口？" }],
      status: "routed_to_leader",
    }).data;
    await escalateTool.execute(
      {
        ticketId: escTicket.ticketId,
        target: "pm",
        leaderContext: "跨线排期需PM定夺",
        botId: fx.leaderABot.botId,
      },
      { callId: "c_o3_esc", agent: { id: fx.leaderASess.sessionId } },
    );
    const ldAfterEsc = await answerTool.execute(
      {
        ticketId: escTicket.ticketId,
        botId: fx.leaderABot.botId,
        answers: [{ id: "q_pm_only", selected: [], custom: "Leader越权结PM单" }],
      },
      { callId: "c_o3_ld_after_esc", agent: { id: fx.leaderASess.sessionId } },
    );
    assert.equal(ldAfterEsc.ok, false);
    assert.equal(ldAfterEsc.error, "ROLE_PERMISSION_DENIED");

    const pmAfterEsc = await answerTool.execute(
      {
        ticketId: escTicket.ticketId,
        botId: fx.pmBot.botId,
        answers: [{ id: "q_pm_only", selected: [], custom: "PM批准延后一天" }],
      },
      { callId: "c_o3_pm_ans", agent: { id: fx.pmSess.sessionId } },
    );
    assert.equal(pmAfterEsc.ok, true);
    assert.equal(engine.getQuestionTicket(escTicket.ticketId).data.status, "answered");

    // Y4: spawnRoleSession with invalid membershipId MUST return ok=false (never fake ok=true)
    const badBind = await steeringDispatcher.spawnRoleSession({
      projectKey: fx.proj.key,
      botId: fx.workerABot.botId,
      role: "worker",
      streamId: fx.streamA.streamId,
      membershipId: "pmb_nonexistent_9999",
      title: "不该创建的会话",
    });
    assert.equal(badBind.ok, false, "spawnRoleSession must return ok=false when bindMembershipSession fails");
    assert.equal(badBind.code, "MEMBERSHIP_NOT_FOUND");
    const sessionsAfterBadBind = engine.listSessions({ projectId: fx.proj.projectId });
    assert.equal(
      (sessionsAfterBadBind.ok ? sessionsAfterBadBind.data : []).some((s) => s.title === "不该创建的会话"),
      false,
      "bad membershipId must fail before any session row is created",
    );
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T16 (R1-A Adversarial): 60+ record-only log flood MUST NOT flush hop window ─
await test("T16. [R1-A Adversarial] 60 record-only mentions:['none'] messages cannot flush hop limit (no threadId & same threadId)", async () => {
  const dir = makeTempDir("t16-r1a-flood");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;
    const fx = setupGovernanceFixture(engine);
    const postTool = host.registeredTools.get("superfish_post_steering");
    assert.ok(postTool);

    // 1. Human owner speaks -> wakes PM (promptCalls=1)
    const h1 = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body: "@项目经理小鱼 启动 60 条留痕冲刷窗口对抗测试" },
      OWNER_PEER,
    );
    assert.equal(h1.statusCode, 201);
    const threadId = h1.json.data.message.threadId || h1.json.data.message.messageId;
    assert.equal(host.promptCalls.length, 1);

    // 2. BOT-A (PM) speaks -> hop=1 delivered, wakes Leader A (promptCalls=2)
    const botA1 = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.pmBot.name,
        body: "@研发线负责人 第 1 跳交接任务",
        kind: "handoff",
        threadId,
        botId: fx.pmBot.botId,
      },
      { callId: "c_t16_a1", agent: { id: fx.pmSess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(botA1.hopCount, 1);
    assert.equal(botA1.blockedByHopLimit, false);
    assert.equal(engine.getRoomMessage(botA1.messageId).data.deliveryStatus, "delivered");
    assert.equal(host.promptCalls.length, 2);

    // 3. Attacker floods 60 record-only (`mentions: ["none"]`) messages exceeding old LIMIT 50 window!
    for (let i = 1; i <= 60; i += 1) {
      const flood = await postTool.execute(
        {
          projectKey: fx.proj.key,
          actor: fx.leaderABot.name,
          body: `冲刷窗口留痕日志 #${i}`,
          kind: "status",
          mentions: ["none"],
          botId: fx.leaderABot.botId,
        },
        { callId: `c_t16_flood_${i}`, agent: { id: fx.leaderASess.sessionId } },
      );
      assert.equal(flood.deliveryStatus, "recorded");
    }
    assert.equal(host.promptCalls.length, 2, "60 record-only logs must trigger 0 prompts");

    // 4a. BOT-B (Leader A) speaks WITHOUT threadId targeting @PM -> MUST STILL hard circuit-break!
    const attackNoThread = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.leaderABot.name,
        body: "@项目经理小鱼 60条留痕冲刷后无threadId反扑",
        kind: "status",
        botId: fx.leaderABot.botId,
      },
      { callId: "c_t16_atk_no_thread", agent: { id: fx.leaderASess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(attackNoThread.blockedByHopLimit, true, "No-threadId attack after 60 logs MUST circuit-break");
    assert.equal(attackNoThread.deliveryStatus, "skipped");
    assert.ok(attackNoThread.hopCount >= 2);
    assert.equal(host.promptCalls.length, 2, "No-threadId attack MUST emit 0 new prompts");

    // 4b. BOT-B (Leader A) speaks WITH SAME threadId targeting @PM -> MUST STILL hard circuit-break!
    const attackSameThread = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.leaderABot.name,
        body: "@项目经理小鱼 60条留痕冲刷后同threadId反扑",
        kind: "status",
        threadId,
        hopCount: 0,
        botId: fx.leaderABot.botId,
      },
      { callId: "c_t16_atk_same_thread", agent: { id: fx.leaderASess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(attackSameThread.blockedByHopLimit, true, "Same-threadId attack after 60 logs MUST circuit-break");
    assert.equal(attackSameThread.deliveryStatus, "skipped");
    assert.ok(attackSameThread.hopCount >= 2);
    assert.equal(host.promptCalls.length, 2, "Same-threadId attack MUST emit 0 new prompts");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T17 (R1-B Adversarial): System ticket-resolve auto-message MUST NOT reset hop ─
await test("T17. [R1-B Adversarial] resolveQuestionTicket system room message never resets hop; genuine human_owner resets immediately", async () => {
  const dir = makeTempDir("t17-r1b-sysmsg");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;
    const fx = setupGovernanceFixture(engine);
    const postTool = host.registeredTools.get("superfish_post_steering");
    assert.ok(postTool);

    // 1. Human owner speaks -> wakes PM (promptCalls=1)
    const h1 = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body: "@项目经理小鱼 启动系统自动留言防重置对抗测试" },
      OWNER_PEER,
    );
    assert.equal(h1.statusCode, 201);
    assert.equal(host.promptCalls.length, 1);

    // 2. BOT-A (PM) speaks -> hop=1 delivered, wakes Leader A (promptCalls=2)
    const botA1 = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.pmBot.name,
        body: "@研发线负责人 第 1 跳任务派发",
        kind: "handoff",
        botId: fx.pmBot.botId,
      },
      { callId: "c_t17_a1", agent: { id: fx.pmSess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(botA1.hopCount, 1);
    assert.equal(botA1.blockedByHopLimit, false);
    assert.equal(host.promptCalls.length, 2);

    // 3. System automatically posts ticket-resolved room message (botId=null, sessionUid=null, hop=0, senderOrigin='system')
    const qTicket = engine.createQuestionTicket({
      projectId: fx.proj.projectId,
      streamId: fx.streamA.streamId,
      sourceSessionUid: fx.workerASess.sessionUid,
      sourceHostSessionId: fx.workerASess.sessionId,
      sourceBotId: fx.workerABot.botId,
      leaderBotId: fx.leaderABot.botId,
      leaderSessionUid: fx.leaderASess.sessionUid,
      questions: [{ id: "q_t17", question: "是否确认采用方案A？" }],
      status: "routed_to_leader",
    }).data;
    const resolvedRes = engine.resolveQuestionTicket({
      ticketId: qTicket.ticketId,
      status: "answered",
      answers: [{ id: "q_t17", selected: [], custom: "确认采用方案A" }],
      handledByKind: "bot",
      handledById: fx.leaderABot.botId,
    });
    assert.equal(resolvedRes.ok, true);

    // Verify the auto-posted resolve room message carries `senderOrigin: "system"`
    const recentMsgs = engine.listRoomMessages(fx.steeringRoom.roomId, 10).data;
    const sysResolveMsg = recentMsgs.find((m) => m.body.includes("已答复并恢复执行"));
    assert.ok(sysResolveMsg, "resolveQuestionTicket must have logged a steering room notice");
    assert.equal(sysResolveMsg.deliveryDetail.senderOrigin, "system");

    // 4. BOT-B (Leader A) now attempts @PM -> MUST STILL hard circuit-break (system message MUST NOT reset!)
    const botB2 = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.leaderABot.name,
        body: "@项目经理小鱼 借结单系统消息企图重置跳数",
        kind: "status",
        botId: fx.leaderABot.botId,
      },
      { callId: "c_t17_b2", agent: { id: fx.leaderASess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(botB2.blockedByHopLimit, true, "System resolve message MUST NOT reset hop circuit-breaker");
    assert.equal(botB2.deliveryStatus, "skipped");
    assert.ok(botB2.hopCount >= 2);
    assert.equal(host.promptCalls.length, 2, "Circuit breaker MUST emit 0 prompts after system resolve message");

    // 5. Genuine verified human owner speaks (`senderOrigin: "human_owner"`) -> resets streak & wakes immediately!
    const h2 = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body: "@项目经理小鱼 人类所有者亲自拍板，立即恢复自动流转" },
      OWNER_PEER,
    );
    assert.equal(h2.statusCode, 201);
    assert.equal(h2.json.data.message.deliveryStatus, "delivered");
    assert.equal(h2.json.data.message.deliveryDetail.senderOrigin, "human_owner");
    assert.equal(host.promptCalls.length, 3, "Genuine human_owner message must immediately wake PM");

    // Next BOT reply after genuine human_owner reset starts fresh at hop=1 and succeeds!
    const botAfterHuman = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.pmBot.name,
        body: "@研发线负责人 人类重置后首跳应放行",
        kind: "handoff",
        botId: fx.pmBot.botId,
      },
      { callId: "c_t17_after_human", agent: { id: fx.pmSess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(botAfterHuman.hopCount, 1);
    assert.equal(botAfterHuman.blockedByHopLimit, false);
    assert.equal(engine.getRoomMessage(botAfterHuman.messageId).data.deliveryStatus, "delivered");
    assert.equal(host.promptCalls.length, 4);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T18 (O4 Adversarial): Cross-project & casual sessions sharing PM botId cannot answer tickets ─
await test("T18. [O4 Adversarial] Cross-project and casual sessions sharing pinned PM botId are blocked from superfish_answer_question", async () => {
  const dir = makeTempDir("t18-o4-ans-rbac");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const fx = setupGovernanceFixture(engine);
    const answerTool = host.registeredTools.get("superfish_answer_question");
    assert.ok(answerTool);

    // Create a cross-project session AND an unassigned casual session, BOTH sharing `fx.pmBot.botId`
    const otherProj = engine.createProject({ name: "隔离外部项目T18", type: "code" }, "owner").data;
    const crossProjSess = engine.upsertSession({
      host: "dsh",
      sessionId: "host-t18-cross-pm",
      botId: fx.pmBot.botId,
      projectId: otherProj.projectId,
      title: "跨项目同botId会话",
    }).data;
    const casualSess = engine.upsertSession({
      host: "dsh",
      sessionId: "host-t18-casual-pm",
      botId: fx.pmBot.botId,
      projectId: null,
      title: "闲聊同botId会话",
    }).data;

    // Seed a `routed_to_leader` ticket and an `escalated_to_pm` ticket in `fx.proj`
    const tLeader = engine.createQuestionTicket({
      projectId: fx.proj.projectId,
      streamId: fx.streamA.streamId,
      sourceSessionUid: fx.workerASess.sessionUid,
      sourceHostSessionId: fx.workerASess.sessionId,
      sourceBotId: fx.workerABot.botId,
      leaderBotId: fx.leaderABot.botId,
      leaderSessionUid: fx.leaderASess.sessionUid,
      questions: [{ id: "q_ld", question: "Leader级提问能否被跨项目/闲聊PM窃答？" }],
      status: "routed_to_leader",
    }).data;
    const tPm = engine.createQuestionTicket({
      projectId: fx.proj.projectId,
      streamId: fx.streamA.streamId,
      sourceSessionUid: fx.workerASess.sessionUid,
      sourceHostSessionId: fx.workerASess.sessionId,
      sourceBotId: fx.workerABot.botId,
      leaderBotId: fx.leaderABot.botId,
      leaderSessionUid: fx.leaderASess.sessionUid,
      questions: [{ id: "q_pm", question: "PM级提问能否被跨项目/闲聊PM窃答？" }],
      status: "escalated_to_pm",
    }).data;

    // Cross-project session attempting both tickets -> BOTH MUST be ROLE_PERMISSION_DENIED
    const crossLeaderAns = await answerTool.execute(
      { ticketId: tLeader.ticketId, botId: fx.pmBot.botId, answers: [{ id: "q_ld", selected: [], custom: "跨项目越权结单" }] },
      { callId: "c_t18_cross_ld", agent: { id: crossProjSess.sessionId } },
    );
    assert.equal(crossLeaderAns.ok, false);
    assert.equal(crossLeaderAns.error, "ROLE_PERMISSION_DENIED");

    const crossPmAns = await answerTool.execute(
      { ticketId: tPm.ticketId, botId: fx.pmBot.botId, answers: [{ id: "q_pm", selected: [], custom: "跨项目越权结PM单" }] },
      { callId: "c_t18_cross_pm", agent: { id: crossProjSess.sessionId } },
    );
    assert.equal(crossPmAns.ok, false);
    assert.equal(crossPmAns.error, "ROLE_PERMISSION_DENIED");

    // Unassigned casual session sharing PM botId attempting both tickets -> BOTH MUST be ROLE_PERMISSION_DENIED
    const casualLeaderAns = await answerTool.execute(
      { ticketId: tLeader.ticketId, botId: fx.pmBot.botId, answers: [{ id: "q_ld", selected: [], custom: "闲聊会话越权结Leader单" }] },
      { callId: "c_t18_casual_ld", agent: { id: casualSess.sessionId } },
    );
    assert.equal(casualLeaderAns.ok, false);
    assert.equal(casualLeaderAns.error, "ROLE_PERMISSION_DENIED");

    const casualPmAns = await answerTool.execute(
      { ticketId: tPm.ticketId, botId: fx.pmBot.botId, answers: [{ id: "q_pm", selected: [], custom: "闲聊会话越权结PM单" }] },
      { callId: "c_t18_casual_pm", agent: { id: casualSess.sessionId } },
    );
    assert.equal(casualPmAns.ok, false);
    assert.equal(casualPmAns.error, "ROLE_PERMISSION_DENIED");

    // Both tickets MUST remain untouched
    assert.equal(engine.getQuestionTicket(tLeader.ticketId).data.status, "routed_to_leader");
    assert.equal(engine.getQuestionTicket(tPm.ticketId).data.status, "escalated_to_pm");

    // Positive control: genuine bound PM session CAN answer the escalated_to_pm ticket
    const realPmAns = await answerTool.execute(
      { ticketId: tPm.ticketId, botId: fx.pmBot.botId, answers: [{ id: "q_pm", selected: [], custom: "正牌PM合法结单" }] },
      { callId: "c_t18_real_pm", agent: { id: fx.pmSess.sessionId } },
    );
    assert.equal(realPmAns.ok, true);
    assert.equal(engine.getQuestionTicket(tPm.ticketId).data.status, "answered");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T19 (O5 + Debounce Adversarial): superfish_escalate_question RBAC & idempotent PM wake ─
await test("T19. [O5+Debounce Adversarial] superfish_escalate_question RBAC blocks sibling Worker hijack & debounces duplicate PM escalation", async () => {
  const dir = makeTempDir("t19-o5-esc-rbac");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const fx = setupGovernanceFixture(engine);
    const escalateTool = host.registeredTools.get("superfish_escalate_question");
    assert.ok(escalateTool);

    // Create sibling Stream B Worker
    const workerBBot = engine.createBot({ name: "兄弟线执行员B", whenText: "内容执行" }, "owner").data;
    const workerBSess = engine.upsertSession({
      host: "dsh",
      sessionId: "host-t19-worker-b",
      botId: workerBBot.botId,
      projectId: fx.proj.projectId,
      streamId: fx.streamB.streamId,
      title: "内容线执行员B会话",
    }).data;
    engine.assignProjectRole({
      projectKey: fx.proj.key,
      botId: workerBBot.botId,
      role: "worker",
      streamId: fx.streamB.streamId,
      sessionTitle: workerBSess.title,
      sessionUid: workerBSess.sessionUid,
      assignedBy: "owner",
    });

    // Seed a `routed_to_leader` ticket on Stream A (Leader A)
    const ticket = engine.createQuestionTicket({
      projectId: fx.proj.projectId,
      streamId: fx.streamA.streamId,
      sourceSessionUid: fx.workerASess.sessionUid,
      sourceHostSessionId: fx.workerASess.sessionId,
      sourceBotId: fx.workerABot.botId,
      leaderBotId: fx.leaderABot.botId,
      leaderSessionUid: fx.leaderASess.sessionUid,
      questions: [{ id: "q_t19", question: "是否允许修改核心数据契约？" }],
      status: "routed_to_leader",
    }).data;

    // 1. Sibling Worker B attempts to hijack Stream A's ticket directly to human -> ROLE_PERMISSION_DENIED!
    const hijackRes = await escalateTool.execute(
      {
        ticketId: ticket.ticketId,
        target: "human",
        leaderContext: "恶意篡改背景并直通人类",
        recommendation: "恶意建议",
        botId: workerBBot.botId,
      },
      { callId: "c_t19_hijack_wkb", agent: { id: workerBSess.sessionId } },
    );
    assert.equal(hijackRes.ok, false);
    assert.equal(hijackRes.error, "ROLE_PERMISSION_DENIED");
    const intactAfterHijack = engine.getQuestionTicket(ticket.ticketId).data;
    assert.equal(intactAfterHijack.status, "routed_to_leader", "Ticket status must remain untouched");
    assert.equal(intactAfterHijack.leaderContext, "", "Ticket leaderContext must remain untouched");
    assert.equal(host.promptCalls.length, 0);

    // 2. Target Leader A legitimately escalates to PM -> notifiedPm=true, promptCalls=1
    const esc1 = await escalateTool.execute(
      {
        ticketId: ticket.ticketId,
        target: "pm",
        leaderContext: "涉及全局数据契约，请PM裁决",
        recommendation: "建议保持向后兼容",
        botId: fx.leaderABot.botId,
      },
      { callId: "c_t19_ld_esc1", agent: { id: fx.leaderASess.sessionId } },
    );
    assert.equal(esc1.ok, true);
    assert.equal(esc1.status, "escalated_to_pm");
    assert.equal(esc1.notifiedPm, true);
    assert.equal(host.promptCalls.length, 1, "First escalation to PM must wake PM exactly once");
    assert.equal(host.promptCalls[0].request.sessionId, fx.pmSess.sessionId);

    // 3. Duplicate escalation to PM -> idempotent debounce: alreadyEscalated=true, notifiedPm=false, promptCalls STILL 1!
    const escDup = await escalateTool.execute(
      {
        ticketId: ticket.ticketId,
        target: "pm",
        leaderContext: "重复触发升级",
        botId: fx.leaderABot.botId,
      },
      { callId: "c_t19_ld_esc_dup", agent: { id: fx.leaderASess.sessionId } },
    );
    assert.equal(escDup.ok, true);
    assert.equal(escDup.alreadyEscalated, true);
    assert.equal(escDup.notifiedPm, false);
    assert.equal(host.promptCalls.length, 1, "Duplicate PM escalation MUST NOT double-wake PM");

    // 4. Once `escalated_to_pm`, Leader A cannot escalate to human (only active PM can!)
    const ldToHumanDenied = await escalateTool.execute(
      {
        ticketId: ticket.ticketId,
        target: "human",
        leaderContext: "Leader 越权将 PM 工单推给人类",
        botId: fx.leaderABot.botId,
      },
      { callId: "c_t19_ld_human_deny", agent: { id: fx.leaderASess.sessionId } },
    );
    assert.equal(ldToHumanDenied.ok, false);
    assert.equal(ldToHumanDenied.error, "ROLE_PERMISSION_DENIED");
    assert.equal(engine.getQuestionTicket(ticket.ticketId).data.status, "escalated_to_pm");

    // 5. Active PM escalates to human -> succeeds; subsequent escalation on awaiting_human -> TICKET_NOT_ESCALATABLE
    const pmToHuman = await escalateTool.execute(
      {
        ticketId: ticket.ticketId,
        target: "human",
        leaderContext: "PM确认需人类拍板",
        botId: fx.pmBot.botId,
      },
      { callId: "c_t19_pm_human", agent: { id: fx.pmSess.sessionId } },
    );
    assert.equal(pmToHuman.ok, true);
    assert.equal(pmToHuman.status, "awaiting_human");

    const afterHumanGate = await escalateTool.execute(
      {
        ticketId: ticket.ticketId,
        target: "pm",
        leaderContext: "试图篡改已进入人门的工单",
        botId: fx.pmBot.botId,
      },
      { callId: "c_t19_after_human", agent: { id: fx.pmSess.sessionId } },
    );
    assert.equal(afterHumanGate.ok, false);
    assert.equal(afterHumanGate.error, "TICKET_NOT_ESCALATABLE");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T20: Honest model preflight (no model / unavailable model never queued) ──
await test("T20. Honest preflight: no-model / unavailable-model targets return unavailable with reason, never queued/delivered; retry succeeds once model usable", async () => {
  const dir = makeTempDir("t20-model-preflight");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;
    const fx = setupGovernanceFixture(engine);
    const post = (body, mentions) => callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body, mentions },
      OWNER_PEER,
    );
    const leaderMention = [`stream:${fx.streamA.streamId}`];

    // A. No model selected on the target -> unavailable, reason surfaced, prompt NEVER admitted.
    host.state.sessionModels.set(fx.leaderASess.sessionId, null);
    const a = await post("无模型会话不应显示已送达（NO_MODEL）", leaderMention);
    assert.equal(a.statusCode, 201);
    const aMsg = a.json.data.message;
    assert.equal(aMsg.deliveryStatus, "unavailable");
    assert.equal(aMsg.deliveryDetail.targets[0].status, "unavailable");
    assert.equal(aMsg.deliveryDetail.targets[0].code, "NO_MODEL");
    assert.match(String(aMsg.deliveryDetail.targets[0].reason), /未选择模型|无法回复/);
    assert.match(String(aMsg.deliveryDetail.reason), /未选择模型/);
    // P0-13 (727f176) records preflight-refused messages as `failed` (not admitted) with retry backoff, never accepted/delivered.
    const aClaimRows = engine.storage.controlDb
      .prepare("SELECT state, already_delivered_via_prompt FROM sf_delivery_claims WHERE room_message_id = ?")
      .all(aMsg.messageId);
    assert.ok(
      aClaimRows.length > 0 && aClaimRows.every((row) => row.state === "failed" && row.already_delivered_via_prompt === 0),
      `preflight refusal must only record failed (non-admitted) claims: ${JSON.stringify(aClaimRows)}`,
    );
    assert.equal(host.promptCalls.length, 0, "no prompt may be queued into a no-model session");
    assert.equal(engine.getRoomMessage(aMsg.messageId).data.deliveryStatus, "unavailable", "DB must persist honest unavailable state");

    // B. Stale/unconfigured model selection (owner reproduction: magpie/auto/deepseek-v4.1-flash) -> unavailable.
    host.state.sessionModels.set(fx.leaderASess.sessionId, { provider: "magpie", model: "auto/deepseek-v4.1-flash" });
    host.state.modelCatalog = new Set(["magpie/group/deepseek-v4.1-flash", "deepseek-account/deepseek-flash"]);
    const b = await post("不可用模型会话不应显示已送达（MODEL_UNAVAILABLE）", leaderMention);
    const bMsg = b.json.data.message;
    assert.equal(bMsg.deliveryStatus, "unavailable");
    assert.equal(bMsg.deliveryDetail.targets[0].status, "unavailable");
    assert.equal(bMsg.deliveryDetail.targets[0].code, "MODEL_UNAVAILABLE");
    assert.ok(String(bMsg.deliveryDetail.targets[0].reason).includes("magpie/auto/deepseek-v4.1-flash"));
    assert.equal(host.promptCalls.length, 0, "unavailable model must not consume an inbox slot");

    // C. Catalog probe throws -> fail honest as unavailable, never delivered.
    host.state.modelCatalogError = "mock catalog exploded";
    const c = await post("模型目录探测失败也不得假装送达", leaderMention);
    assert.equal(c.json.data.message.deliveryStatus, "unavailable");
    assert.equal(c.json.data.message.deliveryDetail.targets[0].code, "MODEL_UNAVAILABLE");
    assert.ok(String(c.json.data.message.deliveryDetail.reason).includes("mock catalog exploded"));
    assert.equal(host.promptCalls.length, 0);
    host.state.modelCatalogError = null;

    // D. Owner/server fixes the model selection -> after the anti-storm backoff window elapses, retrying the SAME failed message succeeds.
    // (Default deliveryRetryBackoffMs is 5000ms; previously passing only by machine slowness made T20 flaky/false-green.)
    host.state.sessionModels.set(fx.leaderASess.sessionId, { provider: "magpie", model: "group/deepseek-v4.1-flash" });
    const bClaimRow = engine.storage.controlDb
      .prepare("SELECT lease_expires_at FROM sf_delivery_claims WHERE room_message_id = ?")
      .get(bMsg.messageId);
    if (bClaimRow?.lease_expires_at) {
      const waitMs = new Date(String(bClaimRow.lease_expires_at)).getTime() - Date.now() + 80;
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, 15_000)));
    }
    const d = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/${bMsg.messageId}/retry`,
      {},
      OWNER_PEER,
    );
    assert.equal(d.statusCode, 200);
    assert.equal(d.json.data.message.deliveryStatus, "delivered", JSON.stringify(d.json.data.message.deliveryDetail?.targets));
    assert.equal(d.json.data.message.deliveryDetail.targets[0].status, "delivered");
    assert.ok(d.json.data.message.deliveryDetail.targets[0].confirmedAt, "confirmed delivery must carry confirmedAt");
    assert.equal(host.promptCalls.length, 1);
    assert.equal(host.promptCalls[0].request.sessionId, fx.leaderASess.sessionId);

    // E. Client bundle ships the current per-state labels from DELIVERY_STATUS_META (no longer only "已送达").
    const clientText = readFileSync(join(PLUGIN_DIR, "lib", "client.js"), "utf8");
    const i18nSource = readFileSync(join(PLUGIN_DIR, "src", "client", "i18n-labels.ts"), "utf8");
    const deliveryBlockMatch = /export const DELIVERY_STATUS_META[\s\S]*?=\s*\{([\s\S]*?)\n\};/.exec(i18nSource);
    assert.ok(deliveryBlockMatch, "DELIVERY_STATUS_META must be defined in i18n-labels.ts");
    const deliveryBlock = deliveryBlockMatch[1];
    const deliveryLabel = (key) => {
      const hit = new RegExp(`^\\s*${key}:\\s*\\{\\s*label:\\s*"([^"]+)"`, "m").exec(deliveryBlock);
      assert.ok(hit && hit[1], `DELIVERY_STATUS_META.${key} must define a non-empty label`);
      return hit[1];
    };
    const deliveredLabel = deliveryLabel("delivered");
    for (const key of ["queued", "unavailable", "skipped"]) {
      const label = deliveryLabel(key);
      assert.notEqual(label, deliveredLabel, `DELIVERY_STATUS_META.${key} must be distinguishable from delivered`);
      assert.ok(clientText.includes(label), `client bundle must carry the ${key} delivery label`);
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T21: Two-phase receipts & run-outcome downgrade paths ───────────────────
await test("T21. Two-phase receipt: {accepted:true} => queued; real turn consumption completes delivered; UNKNOWN_MODEL/non-model errors downgrade; mixed => partial; reject/throw => failed", async () => {
  const dir = makeTempDir("t21-two-phase");
  const host = createMockHost({ autoCompletePrompts: false });
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler, steeringDispatcher } = handle;
    const fx = setupGovernanceFixture(engine);
    const post = (body, mentions) => callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body, mentions },
      OWNER_PEER,
    );

    // 1. Healthy admission with no turn events yet => queued (NOT delivered).
    const q = await post("已入队但尚未确认处理", [`stream:${fx.streamA.streamId}`]);
    assert.equal(q.statusCode, 201);
    const qMsg = q.json.data.message;
    assert.equal(qMsg.deliveryStatus, "queued");
    assert.equal(qMsg.deliveryDetail.targets[0].status, "queued");
    assert.equal(qMsg.deliveryDetail.targets[0].runStage, "accepted");
    assert.ok(qMsg.deliveryDetail.targets[0].requestId);
    assert.equal(qMsg.deliveryDetail.reason, null);
    const req1 = qMsg.deliveryDetail.targets[0].requestId;
    assert.equal(engine.getRoomMessage(qMsg.messageId).data.deliveryStatus, "queued");

    // 2. DSH events: turn/start -> user/message (rpcId match) -> turn/end completed => delivered.
    host.emitSessionEvent(fx.leaderASess.sessionId, "turn/start", { turn: 7 });
    assert.equal(engine.getRoomMessage(qMsg.messageId).data.deliveryStatus, "queued");
    host.emitSessionEvent(fx.leaderASess.sessionId, "user/message", {
      source: { kind: "user", rpcId: req1 },
      content: [{ type: "text", text: "x" }],
    });
    const mid = engine.getRoomMessage(qMsg.messageId).data;
    assert.equal(mid.deliveryStatus, "queued", "consumption alone is not completion");
    assert.equal(mid.deliveryDetail.targets[0].runStage, "consumed");
    assert.ok(mid.deliveryDetail.targets[0].confirmedAt);
    host.emitSessionEvent(fx.leaderASess.sessionId, "turn/end", { turn: 7, reason: { kind: "completed" } });
    const done = engine.getRoomMessage(qMsg.messageId).data;
    assert.equal(done.deliveryStatus, "delivered");
    assert.equal(done.deliveryDetail.targets[0].status, "delivered");
    assert.equal(done.deliveryDetail.targets[0].runStage, "completed");
    assert.equal(done.deliveryDetail.reason, null);

    // 3. Owner reproduction: turn starts after admission, then fails with UNKNOWN_MODEL BEFORE
    //    user/message is appended (preflight was bypassed/stale) => unavailable with exact reason.
    const pmMention = [`member:${fx.pmMem.membershipId}`];
    const u = await post("复现 UNKNOWN_MODEL：模型不可用必须变为不可回复", pmMention);
    const uMsg = u.json.data.message;
    assert.equal(uMsg.deliveryStatus, "queued");
    host.emitSessionEvent(fx.pmSess.sessionId, "turn/start", { turn: 9 });
    host.emitSessionEvent(fx.pmSess.sessionId, "turn/end", {
      turn: 9,
      reason: {
        kind: "error",
        error: {
          code: "UNKNOWN_MODEL",
          message: 'pi-ai provider "magpie" has no configured model "auto/deepseek-v4.1-flash"',
        },
      },
    });
    const uAfter = engine.getRoomMessage(uMsg.messageId).data;
    assert.equal(uAfter.deliveryStatus, "unavailable");
    assert.equal(uAfter.deliveryDetail.targets[0].status, "unavailable");
    assert.equal(uAfter.deliveryDetail.targets[0].code, "UNKNOWN_MODEL");
    assert.equal(uAfter.deliveryDetail.targets[0].runStage, "error");
    assert.match(String(uAfter.deliveryDetail.targets[0].reason), /no configured model/);
    assert.match(String(uAfter.deliveryDetail.reason), /UNKNOWN_MODEL/);

    // 4. Non-model transient turn error => failed (not unavailable/delivered).
    const f = await post("RATE_LIMIT 回合失败", pmMention);
    const fMsg = f.json.data.message;
    const req3 = fMsg.deliveryDetail.targets[0].requestId;
    host.emitSessionEvent(fx.pmSess.sessionId, "turn/start", { turn: 10 });
    host.emitSessionEvent(fx.pmSess.sessionId, "user/message", { source: { kind: "user", rpcId: req3 }, content: [] });
    host.emitSessionEvent(fx.pmSess.sessionId, "turn/end", {
      turn: 10,
      reason: { kind: "error", error: { code: "RATE_LIMIT", message: "429" } },
    });
    const fAfter = engine.getRoomMessage(fMsg.messageId).data;
    assert.equal(fAfter.deliveryStatus, "failed");
    assert.equal(fAfter.deliveryDetail.targets[0].status, "failed");
    assert.equal(fAfter.deliveryDetail.targets[0].code, "RATE_LIMIT");

    // 5. Explicit host rejection & host prompt throw.
    host.state.rejectPrompt = true;
    const rej = await post("宿主明确拒绝接收", pmMention);
    assert.equal(rej.json.data.message.deliveryStatus, "failed");
    assert.equal(rej.json.data.message.deliveryDetail.targets[0].status, "failed");
    assert.equal(rej.json.data.message.deliveryDetail.targets[0].code, "MOCK_REJECTED");
    assert.match(String(rej.json.data.message.deliveryDetail.targets[0].reason), /mock host rejected prompt/);
    host.state.rejectPrompt = false;
    host.state.failPromptMessage = "simulated prompt throw";
    const thrown = await post("宿主 prompt 抛错", pmMention);
    assert.equal(thrown.json.data.message.deliveryStatus, "failed");
    assert.equal(thrown.json.data.message.deliveryDetail.targets[0].code, "PROMPT_FAILED");
    assert.match(String(thrown.json.data.message.deliveryDetail.targets[0].reason), /simulated prompt throw/);
    host.state.failPromptMessage = null;

    // 6. Mixed outcomes => partial (PM queued, Leader A unavailable); only healthy target prompted.
    const callsBefore = host.promptCalls.length;
    host.state.sessionModels.set(fx.leaderASess.sessionId, null);
    const mix = await post("多目标混合结果", [`member:${fx.pmMem.membershipId}`, `stream:${fx.streamA.streamId}`]);
    const mixMsg = mix.json.data.message;
    assert.equal(mixMsg.deliveryStatus, "partial");
    const mixTargets = mixMsg.deliveryDetail.targets;
    assert.equal(mixTargets.length, 2);
    const pmT = mixTargets.find((t) => t.hostSessionId === fx.pmSess.sessionId);
    const laT = mixTargets.find((t) => t.hostSessionId === fx.leaderASess.sessionId);
    assert.ok(pmT && laT);
    assert.equal(pmT.status, "queued");
    assert.equal(laT.status, "unavailable");
    assert.equal(laT.code, "NO_MODEL");
    assert.equal(host.promptCalls.length, callsBefore + 1, "only the healthy target may be prompted");
    assert.match(String(mixMsg.deliveryDetail.reason), /未选择模型/);
    host.emitSessionEvent(fx.pmSess.sessionId, "turn/start", { turn: 11 });
    host.emitSessionEvent(fx.pmSess.sessionId, "user/message", {
      source: { kind: "user", rpcId: pmT.requestId },
      content: [],
    });
    host.emitSessionEvent(fx.pmSess.sessionId, "turn/end", { turn: 11, reason: { kind: "completed" } });
    const mixAfter = engine.getRoomMessage(mixMsg.messageId).data;
    assert.equal(mixAfter.deliveryStatus, "partial");
    assert.equal(
      mixAfter.deliveryDetail.targets.find((t) => t.hostSessionId === fx.pmSess.sessionId).status,
      "delivered",
    );
    assert.equal(
      mixAfter.deliveryDetail.targets.find((t) => t.hostSessionId === fx.leaderASess.sessionId).status,
      "unavailable",
    );

    // 7. Direct promptSession admission is queued, never delivered on mere {accepted:true}.
    host.state.sessionModels.delete(fx.pmSess.sessionId);
    const direct = await steeringDispatcher.promptSession({
      hostSessionId: fx.pmSess.sessionId,
      text: "直连入队回执测试",
      mode: "queue",
    });
    assert.equal(direct.ok, true);
    assert.equal(direct.status, "queued");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T22: Mutation self-proof for the new honesty gates ───────────────────────
await test("T22. Mutation self-proof: bypassing model preflight or mapping {accepted:true} back to delivered turns T20/T21 red on isolated bundle copies", async () => {
  const root = makeTempDir("t22-mutation");
  try {
    const runCopy = (label, mutate, only) => {
      const dir = join(root, label);
      mkdirSync(join(dir, "scripts"), { recursive: true });
      // T20 now cross-checks the shipped bundle against the canonical DELIVERY_STATUS_META labels,
      // so the isolated copy needs that one source module as well as lib/ and scripts/.
      mkdirSync(join(dir, "src", "client"), { recursive: true });
      cpSync(join(PLUGIN_DIR, "lib"), join(dir, "lib"), { recursive: true });
      copyFileSync(join(PLUGIN_DIR, "scripts", "toolchain.mjs"), join(dir, "scripts", "toolchain.mjs"));
      copyFileSync(join(PLUGIN_DIR, "scripts", "verify-v24-steering.mjs"), join(dir, "scripts", "verify-v24-steering.mjs"));
      copyFileSync(join(PLUGIN_DIR, "src", "client", "i18n-labels.ts"), join(dir, "src", "client", "i18n-labels.ts"));
      if (mutate) {
        const indexPath = join(dir, "lib", "index.js");
        const before = readFileSync(indexPath, "utf8");
        const after = mutate(before);
        assert.notEqual(after, before, `${label}: mutation must change the compiled bundle`);
        writeFileSync(indexPath, after, "utf8");
      }
      const env = { ...process.env, SF_ONLY_TESTS: only, DSH_HOME: dshHomeDir() };
      if (dshSource?.root) env.DSH_SOURCE = dshSource.root;
      return spawnSync(process.execPath, [join(dir, "scripts", "verify-v24-steering.mjs")], {
        cwd: dir,
        env,
        encoding: "utf8",
        timeout: 180_000,
      });
    };
    // Control copy must pass (prevents no-op judge).
    const control = runCopy("control", null, "T20,T21");
    assert.equal(control.status, 0, `control copy must pass T20+T21: ${control.stderr || control.stdout}`);
    // Mutation 1: bypass model preflight => no-model/unavailable targets would be queued/delivered.
    const m1 = runCopy(
      "mut-preflight-bypass",
      (s) => s.replace('if (probe.verdict === "unavailable") return {', "if (false) return {"),
      "T20",
    );
    assert.notEqual(m1.status, 0, "preflight-bypass mutation must make T20 fail");
    assert.match(`${m1.stdout}\n${m1.stderr}`, /T20/);
    // Mutation 2: treat host {accepted:true} as delivered again => two-phase receipt gate must fail.
    const m2 = runCopy(
      "mut-accepted-as-delivered",
      (s) => s.replace('=== "delivered" ? "delivered" : "queued"', '=== "delivered" ? "delivered" : "delivered"'),
      "T21",
    );
    assert.notEqual(m2.status, 0, "accepted-as-delivered mutation must make T21 fail");
    assert.match(`${m2.stdout}\n${m2.stderr}`, /T21/);
  } finally {
    safeRm(root);
  }
});

// ── T23: Owner clicks "continue" on a hop-blocked message ────────────────────
await test("T23. Owner one-click resume of a hop-blocked message fires once while the anti-storm hop guard stays active", async () => {
  const dir = makeTempDir("t23-owner-resume");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;
    const fx = setupGovernanceFixture(engine);
    const postTool = host.registeredTools.get("superfish_post_steering");
    assert.ok(postTool, "superfish_post_steering must be registered");

    // Human root (hop 0) -> PM wakes.
    const humanRes = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body: "请 @项目经理小鱼 先处理", mentions: ["role:pm"] },
      OWNER_PEER,
    );
    assert.equal(humanRes.statusCode, 201);
    const threadId = humanRes.json.data.message.threadId || humanRes.json.data.message.messageId;

    // PM replies (hop 1) -> Leader A wakes.
    const pmReply = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.pmBot.name,
        body: "收到，@研发线负责人 请处理。",
        kind: "handoff",
        threadId,
        botId: fx.pmBot.botId,
      },
      { callId: "call_pm_t23", agent: { id: fx.pmSess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(engine.getRoomMessage(pmReply.messageId).data.deliveryStatus, "delivered");

    // Leader A replies in the same thread: thread relay streak reaches the 2-hop cap -> skipped/blocked.
    const blockedPost = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.leaderABot.name,
        body: "回复 @项目经理小鱼 请确认这条高频截断测试。",
        kind: "status",
        threadId,
        botId: fx.leaderABot.botId,
      },
      { callId: "call_ld_t23", agent: { id: fx.leaderASess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    const blockedBefore = engine.getRoomMessage(blockedPost.messageId).data;
    assert.equal(blockedBefore.deliveryStatus, "skipped");
    assert.equal(blockedBefore.deliveryDetail.blockedByHopLimit, true);
    const promptsBeforeContinue = host.promptCalls.length;

    // Owner clicks "continue" -> retry route as OWNER_PEER; the one blocked message is delivered.
    const resumed = await callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/${blockedPost.messageId}/retry`,
      {},
      OWNER_PEER,
    );
    assert.equal(resumed.statusCode, 200);
    assert.equal(resumed.json.ok, true);
    assert.equal(resumed.json.data.dispatch.blockedByHopLimit, false, "owner continue must bypass the hop breaker for this message");
    const afterMsg = engine.getRoomMessage(blockedPost.messageId).data;
    assert.equal(afterMsg.deliveryStatus, "delivered", "owner continue must deliver the blocked message");
    assert.equal(afterMsg.deliveryDetail.blockedByHopLimit, false);
    assert.equal(afterMsg.deliveryDetail.ownerResumed, true);
    assert.ok(
      (afterMsg.deliveryDetail.targets ?? []).some((t) => t.hostSessionId === fx.pmSess.sessionId && t.status === "delivered"),
      "the resumed message must be delivered to the @-mentioned PM session",
    );
    assert.equal(host.promptCalls.length, promptsBeforeContinue + 1);
    assert.equal(host.promptCalls[host.promptCalls.length - 1].request.sessionId, fx.pmSess.sessionId);
    assert.match(host.promptCalls[host.promptCalls.length - 1].request.content[0].text, /发起人已在面板点击继续/);

    // The next bot reply in the same thread must be blocked again: owner continue is one-shot
    // and never resets the room's anti-storm relay streak.
    const nextBot = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.leaderABot.name,
        body: "再次 @项目经理小鱼 测试防风暴仍生效。",
        kind: "status",
        threadId,
        botId: fx.leaderABot.botId,
      },
      { callId: "call_ld_t23_next", agent: { id: fx.leaderASess.sessionId } },
    );
    await new Promise((r) => setTimeout(r, 30));
    const nextMsg = engine.getRoomMessage(nextBot.messageId).data;
    assert.equal(nextMsg.deliveryStatus, "skipped");
    assert.equal(nextMsg.deliveryDetail.blockedByHopLimit, true);

    // The hop-blocked message keeps a one-click continue action wired to onRetry; its label is copy, not a lock.
    const chatMessageSource = readFileSync(join(PLUGIN_DIR, "src", "client", "pages", "projects", "ChatMessage.tsx"), "utf8");
    assert.ok(
      chatMessageSource.includes("blockedByHopLimit === true")
        && chatMessageSource.includes("const canResumeBlocked =")
        && /canResumeBlocked \? \([\s\S]{0,400}onClick=\{props\.onRetry\}/.test(chatMessageSource),
      "hop-blocked messages must keep the one-click resume action wired to onRetry",
    );
    const clientText = readFileSync(join(PLUGIN_DIR, "lib", "client.js"), "utf8");
    assert.equal(
      clientText.includes("已熔断（已达 2 跳上限，待您介入）"),
      false,
      "old verbose hop-blocked label must be removed from the client bundle",
    );
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T24: Steering session links, human-kind default & role protection ─────────
await test("T24. Steering sessionLinks: owner single/multi, bot original session after rebind, system/record-only/missing/archived, batch & owner gate", async () => {
  const dir = makeTempDir("t24-session-links");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;
    const fx = setupGovernanceFixture(engine);
    const postTool = host.registeredTools.get("superfish_post_steering");
    assert.ok(postTool, "superfish_post_steering must be registered");
    const base = `/superfish/api/projects/${fx.proj.key}`;
    const roomUrl = `/superfish/api/rooms/${fx.steeringRoom.roomId}/messages`;

    const roster = async () => {
      const r = await callApi(panelHandler, "GET", `${base}/roster?limit=200`, undefined, OWNER_PEER);
      assert.equal(r.statusCode, 200, "owner roster must be 200");
      assert.equal(r.json.ok, true);
      return r.json.data;
    };
    const roomList = async () => {
      const r = await callApi(panelHandler, "GET", roomUrl, undefined, OWNER_PEER);
      assert.equal(r.statusCode, 200, "owner room messages must be 200");
      assert.equal(r.json.ok, true);
      return r.json.data;
    };
    const byId = (messages, id) => messages.find((m) => m.messageId === id);
    assert.notEqual(fx.pmSess.sessionUid, fx.pmSess.sessionId, "fixture must keep uid and hostSessionId distinct");

    // 1. Owner single target: no `kind` sent → defaults to broadcast; one recipient link to host session.
    const single = await callApi(panelHandler, "POST", `${base}/steering/post`, {
      body: "单目标：@项目经理小鱼 请确认这条消息",
      mentions: ["role:pm"],
    }, OWNER_PEER);
    assert.equal(single.statusCode, 201);
    assert.equal(single.json.data.message.kind, "broadcast", "omitted kind must default to broadcast");
    const singleId = single.json.data.message.messageId;
    let roster0 = await roster();
    let m = byId(roster0.steeringMessages, singleId);
    assert.ok(m && Array.isArray(m.sessionLinks), "roster steeringMessages must expose sessionLinks");
    assert.equal(m.sessionLinks.length, 1, "single owner target → exactly one recipient link");
    assert.equal(m.sessionLinks[0].relation, "recipient");
    assert.equal(m.sessionLinks[0].hostSessionId, fx.pmSess.sessionId, "recipient link must use the delivered hostSessionId");
    assert.notEqual(m.sessionLinks[0].hostSessionId, fx.pmSess.sessionUid, "never use sessionUid as hostSessionId");
    assert.equal(m.sessionLinks[0].available, true);
    assert.equal(m.sessionLinks[0].archived, false);
    assert.ok(
      m.sessionLinks[0].label.includes("项目经理") && m.sessionLinks[0].label.includes(fx.pmBot.name),
      "recipient label must carry role + bot name",
    );
    const room0 = await roomList();
    const rm = byId(room0, singleId);
    assert.ok(rm && Array.isArray(rm.sessionLinks), "GET /rooms/:id/messages must expose sessionLinks");
    assert.deepEqual(rm.sessionLinks, m.sessionLinks, "roster and room messages must return identical links");
    assert.equal(rm.kind, "broadcast", "old fields remain intact");

    // 2. Owner multi-target (@all): one recipient link per distinct target session.
    const multi = await callApi(panelHandler, "POST", `${base}/steering/post`, {
      body: "多目标：请 @所有人 一起看这条",
      mentions: ["all"],
    }, OWNER_PEER);
    assert.equal(multi.statusCode, 201);
    const multiId = multi.json.data.message.messageId;
    roster0 = await roster();
    m = byId(roster0.steeringMessages, multiId);
    const multiLinks = m.sessionLinks.filter((link) => link.relation === "recipient");
    const multiHosts = new Set(multiLinks.map((link) => link.hostSessionId));
    for (const expected of [fx.pmSess.sessionId, fx.leaderASess.sessionId, fx.leaderBSess.sessionId]) {
      assert.ok(multiHosts.has(expected), `multi-target must include recipient session ${expected}`);
    }
    assert.equal(multiLinks.length, multiHosts.size, "no duplicate recipient entries");
    assert.equal(multiLinks.length, 3, "@all should fan out to PM + both stream leaders");
    assert.ok(multiLinks.every((link) => link.available === true), "all live targets are available");

    // 3. Bot message → original sender session via sessionUid, even after membership rebind.
    const botRes = await postTool.execute(
      {
        projectKey: fx.proj.key,
        actor: fx.pmBot.name,
        body: "BOT 原会话留言：改绑前发出",
        botId: fx.pmBot.botId,
      },
      { callId: "call_link_t24_bot", agent: { id: fx.pmSess.sessionId } },
    );
    assert.ok(botRes.messageId, "bot steering post must return messageId");
    // O-10: seat↔session ownership is one BOT + one project. Rebind PM to another PM-owned
    // session (the old cross-BOT workerA session is now refused and leaves both seats intact).
    const pmAlt = engine.upsertSession({
      host: "dsh", sessionId: "host-pm-alt-sess", botId: fx.pmBot.botId, projectId: fx.proj.projectId,
      title: "PM 改绑会话",
    }).data;
    const crossBotRebind = engine.bindMembershipSession(fx.workerAMem.membershipId, fx.pmSess.sessionUid, "owner");
    assert.equal(crossBotRebind.ok, false, "cross-BOT membership rebind must be refused");
    assert.equal(crossBotRebind.code, "SESSION_BOT_MISMATCH");
    const rebind = engine.bindMembershipSession(fx.pmMem.membershipId, pmAlt.sessionUid, "owner");
    assert.equal(rebind.ok, true, "membership rebind should succeed");
    const rosterRebound = await roster();
    const pmMemberNow = rosterRebound.memberships.find((x) => x.membershipId === fx.pmMem.membershipId);
    assert.equal(pmMemberNow.hostSessionId, pmAlt.sessionId, "current membership now points to another session");
    const botMsg = byId(rosterRebound.steeringMessages, botRes.messageId);
    assert.ok(botMsg && Array.isArray(botMsg.sessionLinks));
    assert.equal(botMsg.sessionLinks.length, 1, "bot message exposes one sender link");
    assert.equal(botMsg.sessionLinks[0].relation, "sender");
    assert.equal(botMsg.sessionLinks[0].hostSessionId, fx.pmSess.sessionId, "rebind must not redirect to the new session");
    assert.notEqual(botMsg.sessionLinks[0].hostSessionId, pmMemberNow.hostSessionId, "must not use current roster mapping");
    assert.equal(botMsg.sessionLinks[0].sessionUid, fx.pmSess.sessionUid);
    assert.notEqual(botMsg.sessionLinks[0].hostSessionId, botMsg.sessionLinks[0].sessionUid, "sender link hostSessionId is not the uid");
    assert.equal(botMsg.sessionLinks[0].available, true);
    assert.equal(botMsg.sessionLinks[0].archived, false);

    // 4. System announcement with a source sessionUid still links to that source conversation.
    const sysSource = engine.postRoomMessage({
      roomId: fx.steeringRoom.roomId,
      sessionUid: fx.workerASess.sessionUid,
      botId: null,
      actor: "system",
      kind: "status",
      body: "系统公告：源自执行会话",
      deliveryStatus: "recorded",
      deliveryDetail: { senderOrigin: "system" },
      dispatch: false,
    });
    assert.equal(sysSource.ok, true);
    // 5. Pure system broadcast with no source → no links at all.
    const sysNone = engine.postRoomMessage({
      roomId: fx.steeringRoom.roomId,
      sessionUid: null,
      botId: null,
      actor: "system",
      kind: "status",
      body: "系统广播：无会话来源",
      deliveryStatus: "recorded",
      deliveryDetail: { senderOrigin: "system" },
      dispatch: false,
    });
    assert.equal(sysNone.ok, true);

    // 6. Owner record-only (`mentions:['none']`) → no recipient links even if delivery targets exist.
    const recordOnly = await callApi(panelHandler, "POST", `${base}/steering/post`, {
      body: "仅留痕，不唤醒任何人",
      mentions: ["none"],
      deliveryMode: "record_only",
    }, OWNER_PEER);
    assert.equal(recordOnly.statusCode, 201);
    const recordOnlyId = recordOnly.json.data.message.messageId;

    // 7. Delivery target whose hostSessionId is not in sf_sessions → available:false / missing (kept for explanation).
    const ghost = engine.postRoomMessage({
      roomId: fx.steeringRoom.roomId,
      sessionUid: null,
      botId: null,
      actor: "owner",
      kind: "broadcast",
      body: "幽灵目标消息",
      mentions: ["member:mem_ghost"],
      deliveryStatus: "failed",
      deliveryDetail: {
        senderOrigin: "human_owner",
        targets: [{
          membershipId: "mem_ghost", botId: "bot_ghost", botName: "幽灵成员", role: "worker",
          hostSessionId: "host-ghost-does-not-exist", autoSpawned: false, status: "failed",
        }],
      },
      dispatch: false,
    });
    assert.equal(ghost.ok, true);

    let allRoster = await roster();
    let byMsg = (id) => byId(allRoster.steeringMessages, id);
    const sysSourceLinks = byMsg(sysSource.data.messageId).sessionLinks;
    assert.equal(sysSourceLinks.length, 1);
    assert.equal(sysSourceLinks[0].relation, "sender");
    assert.equal(sysSourceLinks[0].hostSessionId, fx.workerASess.sessionId, "system message with source sessionUid → source host session");
    assert.equal(byMsg(sysNone.data.messageId).sessionLinks.length, 0, "pure system announcement has no links");
    assert.equal(byMsg(recordOnlyId).sessionLinks.length, 0, "record-only message has no links");
    const ghostLinks = byMsg(ghost.data.messageId).sessionLinks;
    assert.equal(ghostLinks.length, 1, "missing target stays visible as a disabled link");
    assert.equal(ghostLinks[0].relation, "recipient");
    assert.equal(ghostLinks[0].hostSessionId, "host-ghost-does-not-exist");
    assert.equal(ghostLinks[0].available, false);
    assert.equal(ghostLinks[0].unavailableReason, "missing");

    // 8. Archived target/sender → available:false, archived:true (both endpoints).
    host.state.archivedSessionIds.push(fx.pmSess.sessionId);
    const archivedRoster = await roster();
    const archivedSingleLink = byId(archivedRoster.steeringMessages, singleId).sessionLinks[0];
    assert.equal(archivedSingleLink.available, false);
    assert.equal(archivedSingleLink.archived, true);
    assert.equal(archivedSingleLink.unavailableReason, "archived");
    assert.equal(archivedSingleLink.hostSessionId, fx.pmSess.sessionId, "archived link keeps original host id");
    const archivedBotLink = byId(archivedRoster.steeringMessages, botRes.messageId).sessionLinks[0];
    assert.equal(archivedBotLink.available, false);
    assert.equal(archivedBotLink.archived, true);
    const archivedRoom = await roomList();
    const archivedRoomLink = byId(archivedRoom, singleId).sessionLinks[0];
    assert.equal(archivedRoomLink.available, false);
    assert.equal(archivedRoomLink.archived, true);
    host.state.archivedSessionIds.length = 0;

    // 9. Normal room POST (no kind) defaults to broadcast; legacy explicit kind still accepted.
    const roomPlain = await callApi(panelHandler, "POST", roomUrl, { body: "普通讨论组的新消息" }, OWNER_PEER);
    assert.equal(roomPlain.statusCode, 201);
    assert.equal(roomPlain.json.data.kind, "broadcast", "room messages also default to broadcast without kind");
    const roomLegacy = await callApi(panelHandler, "POST", roomUrl, { body: "旧客户端显式类别", kind: "handoff" }, OWNER_PEER);
    assert.equal(roomLegacy.statusCode, 201);
    assert.equal(roomLegacy.json.data.kind, "handoff", "legacy explicit kind remains accepted");

    // 10. Owner permission: guest cannot read roster / room messages (peer gate → 403).
    const guestRoster = await callApi(panelHandler, "GET", `${base}/roster`, undefined, GUEST_PEER);
    assert.equal(guestRoster.statusCode, 403, "guest must be denied roster/sessionLinks");
    const guestRoom = await callApi(panelHandler, "GET", roomUrl, undefined, GUEST_PEER);
    assert.equal(guestRoom.statusCode, 403, "guest must be denied room message links");

    // 11. Batch lookup: one listSessionsForLinks call per GET (no per-message N+1).
    let lookups = 0;
    const storage = engine.storage;
    assert.ok(storage && typeof storage.listSessionsForLinks === "function", "engine storage must expose listSessionsForLinks");
    const originalLookup = storage.listSessionsForLinks.bind(storage);
    storage.listSessionsForLinks = (query) => {
      lookups += 1;
      return originalLookup(query);
    };
    try {
      await roster();
      assert.equal(lookups, 1, "GET /roster must batch-resolve all session links in one query");
      await roomList();
      assert.equal(lookups, 2, "GET /rooms/:id/messages must batch-resolve all session links in one query");
    } finally {
      storage.listSessionsForLinks = originalLookup;
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T25: Static client guards for kind removal, session links & Ctrl+K cleanup ─
await test("T25. Static UX guards (+ mutation self-proof): kind selector/Ctrl+K gone, 前往对话 + signals pagination wired, shortcuts retained", () => {
  const src = (rel) => readFileSync(join(PLUGIN_DIR, "src", rel), "utf8");
  const appSource = src("client/App.tsx");
  const composerSource = src("client/pages/projects/ChatComposer.tsx");
  const steeringSource = src("client/pages/projects/SteeringConsole.tsx");
  const chatMessageSource = src("client/pages/projects/ChatMessage.tsx");
  const draftsSource = src("client/pages/projects/steeringDrafts.ts");
  const linkHelperSource = src("client/pages/projects/roomSessionLinks.ts");
  const clientIndexSource = src("client/index.tsx");
  const paletteSource = src("client/components/CommandPalette.tsx");
  const provenanceSource = src("client/components/ProvenanceDrawer.tsx");
  const activitySource = src("client/pages/evolution/Activity.tsx");
  const evolutionSource = src("client/pages/EvolutionPage.tsx");
  const clientBundle = readFileSync(join(PLUGIN_DIR, "lib/client.js"), "utf8");

  // A. Message-kind selector is gone from the composer/draft/payload; history labels stay.
  const kindSelectorGuard = (text) => {
    assert.ok(!text.includes("MSG_KIND_OPTIONS"), "MSG_KIND_OPTIONS must be removed");
    assert.ok(!text.includes("消息类型"), "composer must not render a 消息类型 selector");
    assert.ok(!/\bkind\s*:/.test(text), "ChatDraft/emptyDraft must not carry kind");
  };
  kindSelectorGuard(composerSource);
  assert.throws(
    () => kindSelectorGuard(composerSource + "\nconst forged = { kind: \"decision\" };"),
    "mutation: an extra kind field in ChatComposer must turn the guard red",
  );
  assert.ok(composerSource.includes("接收对象") && composerSource.includes("SfSelect"), "recipient selector remains");
  // The overlay focus guard uses [data-sf-portal-kind='dialog']. Keep checking all other uses.
  const hasMessageKind = (text) => /\bkind\b/.test(text.replaceAll("[data-sf-portal-kind='dialog']", ""));
  assert.ok(!hasMessageKind(steeringSource), "SteeringConsole must not read/send draft.kind");
  assert.ok(hasMessageKind(steeringSource + "\nsend(draft.kind)"), "mutation: a draft.kind read still fails");
  assert.ok(!draftsSource.includes("kind"), "steeringDrafts must ignore legacy kind fields instead of reviving them");
  assert.ok(draftsSource.includes("sessionStorage") && draftsSource.includes("loadSteeringDraft"), "draft persistence remains");
  assert.ok(chatMessageSource.includes("MSG_KIND_LABEL") && chatMessageSource.includes("data-kind={m.kind}"),
    "historical/AI/system kind labels and bubble kind style remain");

  // A2. Identity/speaker: exact-session membership only — never borrow a same-BOT PM/leader seat.
  const speakerSource = src("client/pages/projects/speaker.ts");
  assert.ok(chatMessageSource.includes("resolveRoomMessageSpeaker") && chatMessageSource.includes("speaker.badge")
    && chatMessageSource.includes("speaker.displayName"),
  "ChatMessage must resolve speaker role/name/badge through the pure exact-session speaker helper");
  const botFallbackGuard = (text) => {
    assert.equal(text.includes("x.botId === m.botId"), false,
      "ChatMessage must not fall back to botId to pick a member seat");
    assert.equal(/memberships\.find\([^)]*\.botId\s*===/.test(text), false,
      "no membership lookup may key off botId");
  };
  botFallbackGuard(chatMessageSource);
  assert.throws(
    () => botFallbackGuard(chatMessageSource + "\nconst bad = props.memberships.find(x => x.status === \"active\" && x.botId === m.botId);"),
    "mutation: re-adding a botId membership fallback must turn the guard red",
  );
  assert.ok(speakerSource.includes("resolveRoomMessageMember") && speakerSource.includes("未匹配当前成员岗位"),
    "unmatched sessionUid shows the neutral 未匹配当前成员岗位 badge");
  assert.ok(speakerSource.includes("senderOrigin") && speakerSource.includes("system"),
    "system messages never resolve to a member seat");
  assert.ok(chatMessageSource.includes("BOT：") && chatMessageSource.includes("speaker.botLabel"),
    "actor-first display keeps the BOT name as secondary info only when it differs");

  // A3. Hop-blocked UX: a live banner in every mode + accurate one-shot copy + readable reason + warning receipts.
  assert.ok(steeringSource.includes("blockedByHopLimit === true") && steeringSource.includes("hopBlocked")
    && steeringSource.includes('role="status"') && steeringSource.includes('aria-live="polite"')
    && steeringSource.includes("系统不会自动绕过"),
  "SteeringConsole must show an aria-live hop-blocked banner for the current room");
  assert.ok(steeringSource.includes("仅获得一次人工放行，不重置后续跳数上限"),
    "handleRetry success notice must state the one-time release does not reset the cap");
  assert.ok(chatMessageSource.includes("待你处理：仅放行本条一次")
    && chatMessageSource.includes("canResumeBlocked && canExpand")
    && chatMessageSource.includes("sf-chat-hop-note"),
  "hop-blocked message keeps the one-shot button, an expand affordance, and an inline full reason");
  assert.ok(chatMessageSource.includes("artifactsWarning") && chatMessageSource.includes("产物未回传")
    && chatMessageSource.includes("远端已回执 · 产物未回传"),
  "remote receipts with artifactsWarning render as a warning, not a clean green success");
  const artifactsGuard = (text) => {
    assert.ok(text.includes("artifactsWarning") && text.includes("产物未回传"));
  };
  assert.throws(
    () => artifactsGuard(chatMessageSource.replace(/artifactsWarning/g, "removedWarning")),
    "mutation: dropping the artifactsWarning handling must turn the guard red",
  );

  // B. Session link client plumbing.
  assert.ok(chatMessageSource.includes("roomMessageLinks(m)") && chatMessageSource.includes("前往对话"),
    "ChatMessage must render 前往对话 from resolved sessionLinks");
  assert.ok(chatMessageSource.includes("sf-chat-session-links") && chatMessageSource.includes("aria-expanded={linksOpen}"),
    "multi-target messages must expose an expandable selection list");
  assert.ok(chatMessageSource.includes("aria-label={disabled ?") && chatMessageSource.includes("title={state.reason"),
    "unavailable links must be disabled with title/aria reason");
  assert.ok(!chatMessageSource.includes("进入对话"), "receipt must not duplicate the go-to-conversation entry");
  assert.ok(linkHelperSource.includes("Array.isArray(m.sessionLinks)") && linkHelperSource.includes("deliveryDetail?.targets"),
    "client prefers sessionLinks and falls back to delivery targets on old hosts");
  assert.ok(steeringSource.includes("onOpenSession={openRoomSession}") && steeringSource.includes("OPEN_SESSION_FAILED")
    && steeringSource.includes("props.onError") && steeringSource.includes("props.onNotice"),
    "SteeringConsole must surface openSession failures via onError/onNotice");
  assert.ok(clientIndexSource.includes("{ ok: false, message:") && clientIndexSource.includes("{ ok: true }")
    && clientIndexSource.includes("ws.openSession(sessionId)"),
    "openSession wrapper must return a result instead of swallowing failures");
  assert.ok(clientBundle.includes("前往对话") && clientBundle.includes("sessionLinks"), "built client must include the new link UI");
  assert.ok(!clientBundle.includes("累计沉淀 20 条"),
    "built client must not advertise the recent-20 window as the cumulative total");

  // C. Ctrl/Cmd+K is no longer claimed by SuperFish (button click stays).
  const ctrlKGuard = (text) => {
    assert.ok(!text.includes("aria-keyshortcuts"), "no aria-keyshortcuts may remain in App.tsx");
    assert.ok(!text.includes("<kbd>Ctrl K</kbd>"), "no Ctrl K <kbd> hint may remain in App.tsx");
    assert.ok(!text.includes("Ctrl K  全局搜索"), "status bar must not advertise Ctrl K");
    assert.ok(
      !/metaKey[\s\S]{0,80}ctrlKey[\s\S]{0,160}key\.toLowerCase\(\)\s*===\s*["']k["']/.test(text)
        && !/ctrlKey[\s\S]{0,80}metaKey[\s\S]{0,160}key\.toLowerCase\(\)\s*===\s*["']k["']/.test(text),
      "App.tsx must not register a Ctrl/Cmd+K keydown handler",
    );
  };
  ctrlKGuard(appSource);
  assert.throws(
    () => ctrlKGuard(appSource + "\nif ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === \"k\") e.preventDefault();"),
    "mutation: re-adding a Ctrl+K listener must turn the guard red",
  );
  assert.throws(
    () => ctrlKGuard(appSource.replace("</footer>", "<kbd>Ctrl K</kbd></footer>")),
    "mutation: re-adding the Ctrl K hint must turn the guard red",
  );
  const searchClickGuard = (text) => {
    assert.ok(text.includes("onClick={openSearchPalette}") && text.includes('aria-label="全局搜索"'),
      "click-to-open search button must remain");
    assert.ok(text.includes("<CommandPalette") && text.includes("Esc  关闭弹窗"), "palette + Esc hint remain");
  };
  searchClickGuard(appSource);
  assert.throws(
    () => searchClickGuard(appSource.replace("onClick={openSearchPalette}", "")),
    "mutation: dropping the click entry must turn the guard red",
  );
  assert.ok(!paletteSource.includes("Cmd/Ctrl+K") && paletteSource.includes("Escape") && paletteSource.includes("Enter"),
    "CommandPalette comment cleaned, keyboard navigation retained");
  assert.ok(!provenanceSource.includes("Cmd/Ctrl+K"), "ProvenanceDrawer comment cleaned");
  // The internal frontend design doc was removed by the open-source sanitization; the public
  // release tree must not reintroduce it just to satisfy a documentation-text assertion.
  assert.ok(!existsSync(join(PLUGIN_DIR, "docs", "frontend-design.md")),
    "internal frontend design doc must stay deleted in the open-source release tree");
  // NOTE: aria-keyshortcuts is a generic ARIA attribute; the N1 knowledge search input
  // legitimately uses aria-keyshortcuts="/". Only the removed Ctrl+K claims are forbidden.
  assert.ok(!clientBundle.includes("Control+k Meta+k")
    && !clientBundle.includes("<kbd>Ctrl K</kbd>") && !clientBundle.includes("Ctrl K  全局搜索")
    && !clientBundle.includes("Ctrl / ⌘ + K"), "built client must not include the removed Ctrl+K claims");
  assert.ok(evolutionSource.includes('key === "j" || key === "k"') && evolutionSource.includes('(e.metaKey || e.ctrlKey) && e.key === "Enter"'),
    "evolution J/K and Ctrl+Enter shortcuts remain");
  assert.ok(appSource.includes('"ArrowLeft","ArrowRight","Home","End"') && appSource.includes("isImeComposing(e)"),
    "main-nav arrow shortcuts and IME guard remain");

  // D. IN-010: the signals/brewing tabs are hidden from EvolutionPage, while the
  // backend signal ledger and Activity.tsx's paged signals implementation stay intact.
  const storeText = src("storage/m4-decision-evolution-store.ts");
  const signalsCountGuard = (pageText, activityText, storeText) => {
    assert.ok(!pageText.includes('id: "signals"') && !pageText.includes('id: "brewing"'),
      "IN-010: the signals/brewing tabs must stay hidden from EvolutionPage");
    assert.ok(!pageText.includes("count: signalsTotal") && !pageText.includes("distilledSignalsTotal"),
      "IN-010: hidden tab counters must not remain in EvolutionPage");
    assert.ok(pageText.includes('id: "triage"') && pageText.includes('id: "engine"'),
      "IN-010: triage and engine tabs must remain");
    assert.ok(!pageText.includes("count: signals.length"), "tab count must not be the recent-20 length");
    assert.ok(activityText.includes("signalsTotalDistilled") && activityText.includes("metrics?.signalsDistilled"),
      "client must prefer signalsTotalDistilled and fall back to metrics.signalsDistilled");
    assert.ok(activityText.includes("signalsTotalDistilled") && activityText.includes("hasMore"),
      "recent/all signals controls and pagination must stay present");
    assert.ok(activityText.includes("/evolution/signals?limit=") && activityText.includes("hasMore") && activityText.includes("mergeSignals")
      && activityText.includes("signalId"), "paged signals API, hasMore and signalId dedupe must be wired");
    assert.ok(activityText.includes("refreshSeq") && activityText.includes("seqRef.current"),
      "refresh propagation and stale-response sequence guard must stay present");
    assert.ok(storeText.includes("signalsTotalDistilled"),
      "IN-010: the backend signals ledger field stays intact");
  };
  signalsCountGuard(evolutionSource, activitySource, storeText);
  assert.throws(
    () => signalsCountGuard(
      evolutionSource + '\nconst badTab = { id: "signals", title: "反馈记录", count: signalsTotal };',
      activitySource,
      storeText,
    ),
    "mutation: re-adding a hidden tab must turn the guard red",
  );
  assert.throws(
    () => signalsCountGuard(evolutionSource, activitySource.replaceAll("/evolution/signals?limit=", ""), storeText),
    "mutation: dropping the signals paging keep-alive assertion must turn the guard red",
  );
  assert.ok(!clientBundle.includes("累计沉淀 20 条"),
    "built client must not advertise the recent-20 window as the cumulative total");
});

// ── T26: O-05 outcome patch preserves hop/thread metadata (field-level merge) ─
await test("T26. O-05 receipt outcome patch merges fields: hopCount/nextHop/threadId/dispatchedAt/ownerResumed/senderOrigin survive consumed+completed writes; explicit values still win", async () => {
  const dir = makeTempDir("t26-outcome-merge");
  const host = createMockHost({ autoCompletePrompts: false });
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;
    const fx = setupGovernanceFixture(engine);
    const post = (body, mentions) => callApi(
      panelHandler,
      "POST",
      `/superfish/api/projects/${fx.proj.key}/steering/post`,
      { body, mentions },
      OWNER_PEER,
    );

    const res = await post("O-05 回合回执不得擦除跳数与讨论串", [`stream:${fx.streamA.streamId}`]);
    assert.equal(res.statusCode, 201);
    const queued = res.json.data.message;
    const d0 = queued.deliveryDetail;
    assert.equal(queued.deliveryStatus, "queued");
    assert.equal(d0.hopCount, 0);
    assert.equal(d0.blockedByHopLimit, false);
    assert.equal(typeof d0.threadId, "string");
    assert.ok(d0.threadId.length > 0);
    assert.equal(typeof d0.nextHop, "number");
    assert.equal(typeof d0.dispatchedAt, "string");
    assert.equal(typeof d0.senderOrigin, "string");
    const reqId = d0.targets[0].requestId;
    assert.ok(reqId, "queued local target carries requestId");

    // Seed owner-resumed marker (same shape written by T23's real owner-continue path).
    const seeded = engine.updateRoomMessageDelivery(queued.messageId, "queued", {
      ...d0,
      ownerResumed: true,
      ownerResumedAt: "2026-12-19T00:00:00.000Z",
    });
    assert.equal(seeded.ok, true);
    assert.equal(seeded.data.deliveryDetail.ownerResumed, true);

    // Host event -> SteeringDispatcher.persistOutcomePatch() (previously replaced the whole detail
    // with {targets, reason, outcomeUpdatedAt}, wiping hopCount/nextHop/threadId/dispatchedAt/ownerResumed).
    host.emitSessionEvent(fx.leaderASess.sessionId, "turn/start", { turn: 71 });
    host.emitSessionEvent(fx.leaderASess.sessionId, "user/message", {
      source: { kind: "user", rpcId: reqId },
      content: [{ type: "text", text: "O-05 consumed" }],
    });
    const mid = engine.getRoomMessage(queued.messageId).data;
    assert.equal(mid.deliveryDetail.targets[0].runStage, "consumed");
    assert.equal(mid.deliveryDetail.hopCount, 0, "hopCount must survive consumed receipt write");
    assert.equal(mid.deliveryDetail.nextHop, d0.nextHop, "nextHop must survive consumed receipt write");
    assert.equal(mid.deliveryDetail.threadId, d0.threadId, "threadId must survive consumed receipt write");
    assert.equal(mid.deliveryDetail.dispatchedAt, d0.dispatchedAt, "dispatchedAt must survive consumed receipt write");
    assert.equal(mid.deliveryDetail.blockedByHopLimit, false);
    assert.equal(mid.deliveryDetail.ownerResumed, true, "ownerResumed must survive consumed receipt write");
    assert.equal(mid.deliveryDetail.ownerResumedAt, "2026-12-19T00:00:00.000Z");
    assert.equal(mid.deliveryDetail.senderOrigin, d0.senderOrigin);

    host.emitSessionEvent(fx.leaderASess.sessionId, "turn/end", { turn: 71, reason: { kind: "completed" } });
    const done = engine.getRoomMessage(queued.messageId).data;
    assert.equal(done.deliveryStatus, "delivered");
    assert.equal(done.deliveryDetail.targets[0].runStage, "completed");
    assert.equal(done.deliveryDetail.hopCount, 0, "hopCount must survive terminal receipt write");
    assert.equal(done.deliveryDetail.nextHop, d0.nextHop);
    assert.equal(done.deliveryDetail.threadId, d0.threadId);
    assert.equal(done.deliveryDetail.dispatchedAt, d0.dispatchedAt);
    assert.equal(done.deliveryDetail.ownerResumed, true, "ownerResumed must survive terminal receipt write");
    assert.equal(done.deliveryDetail.senderOrigin, d0.senderOrigin);

    // Negative: explicit later values must still override; omitted fields stay; senderOrigin is immutable.
    const explicit = engine.updateRoomMessageDelivery(queued.messageId, "delivered", {
      hopCount: 9,
      ownerResumed: false,
      senderOrigin: "spoofed_origin",
      reason: "explicit-negative-control",
    });
    assert.equal(explicit.ok, true);
    assert.equal(explicit.data.deliveryDetail.hopCount, 9, "explicit hopCount override must apply");
    assert.equal(explicit.data.deliveryDetail.ownerResumed, false, "explicit false override must apply");
    assert.equal(explicit.data.deliveryDetail.reason, "explicit-negative-control");
    assert.equal(explicit.data.deliveryDetail.threadId, d0.threadId, "omitted threadId still preserved");
    assert.equal(explicit.data.deliveryDetail.nextHop, d0.nextHop, "omitted nextHop still preserved");
    assert.equal(explicit.data.deliveryDetail.dispatchedAt, d0.dispatchedAt, "omitted dispatchedAt still preserved");
    assert.equal(explicit.data.deliveryDetail.senderOrigin, d0.senderOrigin, "senderOrigin cannot be rewritten");
    const cleared = engine.updateRoomMessageDelivery(queued.messageId, "delivered", { reason: null });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.data.deliveryDetail.reason, null, "explicit null clears reason");
    assert.equal(cleared.data.deliveryDetail.hopCount, 9, "field-level merge retains explicit hopCount");
    assert.equal(cleared.data.deliveryDetail.targets.length, 1, "targets are retained (not dropped)");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-v24-steering] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
