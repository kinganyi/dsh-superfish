#!/usr/bin/env node
/**
 * SuperFish dsh-hive Retirement End-to-End Anti-False-Green Verification Suite
 * (`scripts/verify-hive-retire.mjs`).
 *
 * Imports ONLY compiled `../lib/index.js` (identical to real DSH runtime) and verifies
 * the retained K0/K1/K2/K3 post-retirement contracts in isolated `os.tmpdir()` sandboxes:
 *  T1. K0 SQL scope pushdown (25 high-relevance cross-BOT/cross-project noise rows vs 1 target),
 *      project empty-set fail-closed isolation, source badges (`[BOT共享 · ...]`, `[项目记忆 · ...]`,
 *      `[当前会话 · ...]`), zero `MEMORY.md`, and KV-Cache byte-for-byte determinism.
 *  T2. K0 `shared-memory-context` switch (`off`=0 reg, `bot-only`=order 520 + 0 warn on normal
 *      bound/unbound sessions) & mutation fallback (`ok:false` / thrown error -> `""` + explicit warn).
 *  T3. All 22 `superfish_*` native tools pass REAL DSH 0.3.0 `assertToolDefinition` &
 *      `assertSupportedJsonSchema` (+ negative mutation proof); ZERO `approve`/`reject` in tool names
 *      or `EngineForTools` / `createToolsEngineProxy`.
 *  T4. K1 `superfish_session_spawn` lineage (`parent_session_uid` persisted in `sf_sessions`),
 *      `workspaceId` XOR `cwd` + `agents.withoutInitiator`, hard preset whitelist rejection
 *      (`INVALID_AGENT_PRESET` + `availablePresets`, 0 `create`), non-existent `cwd` rejection
 *      (`INVALID_CWD`, never creates dir, 0 `create`), and subagent/child recursion guard
 *      (`ROOT_SESSION_REQUIRED` + `sf_audit(deny)`).
 *  T5. K1 `superfish_session_wake` / `list` / `status` closed loop:
 *      AbortSignal delivery, archived pre-flight block (`SESSION_ARCHIVED`, 0 `prompt`),
 *      self-wake & subagent deny, keyword filter + live archived flag, and `newTitle` rename sync.
 *  T6. K2 `sf_attention` queue, 24h dedup (`dedupCount === 2`, no duplicate row), consecutive dismissal
 *      downgrade (2x -> `digest`/level 1, 4x -> `silent`+`suppressed`/level 2 with 0 outbound adapter calls),
 *      and `ackAttentionItem` resetting `consecutiveDismissals` back to 0.
 *  T7. K2 `superfish_notify` 6-layer `channel.send` policy + Layer 5 human gate + mock `fetchImpl`:
 *      no-policy deny + `sf_attention(open)` + `sf_audit(deny)` + 0 fetch; allow-without-approval
 *      blocked at Layer 5 (`HUMAN_APPROVAL_REQUIRED`, 0 fetch); approved dispatch calls mock fetch once,
 *      flips `sf_attention.status = delivered`, logs `sf_audit(allow)`, NEVER leaks webhook URL secret
 *      into `sf_attention`/`sf_audit`, verifies `notify` vs `direct` templates, and `channel="web"` 0 fetch.
 *  T8. K2/K3 Panel HTTP routes closed loop: `GET /presence` left-joining `sf_sessions` (even without
 *      `sf_session_presence` rows), `GET /attention`, `POST /attention/:id/ack`,
 *      `POST /attention/:id/dismiss`, `POST /notify` (non-owner 403, owner 200).
 *
 * Wave2 Y-03: the historical one-time Prerequisite E/P0 migration scripts were archived/retired
 * and their T9 self-test regression was removed with them. T1–T8 remain active coverage; see
 * `archive/2026-12-19-y03-historical-scripts/README.md`.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR, resolveDshSourceRoot } from "./toolchain.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  applyForTest,
  buildAllSuperfishToolDefinitions,
  buildNotifyToolDefinitions,
  ChannelNotifier,
  createToolsEngineProxy,
  ENGINE_FOR_TOOLS_METHODS,
  installSharedMemoryContext,
  openSqlite,
  SHARED_MEMORY_CONTEXT_NAME,
  SHARED_MEMORY_CONTEXT_ORDER,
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
async function test(name, fn) {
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
    `sf-hive-retire-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * v2.7 gate hardening — `sf_audit.ts` timestamps are millisecond-precision, so `listAudits()[0]` is
 * NOT a reliable "the row I just wrote" selector when two rows land in the same millisecond. Under
 * full-suite CPU contention that made T5/4d flaky (`'allow' !== 'deny'`). Select newly inserted rows
 * by auditId delta instead, which is exactly the property the assertion cares about.
 */
function auditIdSet(engine, limit = 200) {
  return new Set(engine.listAudits(limit).data.map((a) => a.auditId));
}

function pickNewAudit(engine, beforeIds, predicate = () => true) {
  return engine.listAudits(200).data.find((a) => !beforeIds.has(a.auditId) && predicate(a)) ?? null;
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

function createMockHost(opts = {}) {
  let withoutInitiatorDepth = 0;
  const registeredTools = new Map();
  const promptContexts = [];
  const createCalls = [];
  const promptCalls = [];
  const renameCalls = [];
  const resolveByPathCalls = [];
  const warnings = [];
  const liveAgents = new Map();

  const state = {
    archivedSessionIds: [...(opts.archivedSessionIds ?? [])],
    workspaceMap: new Map(Object.entries(opts.workspaceMap ?? {})),
    availablePresets: [...(opts.availablePresets ?? ["standard", "super-agent-pm"])],
    listedSessions: [...(opts.listedSessions ?? [])],
    resolvedAgents: new Map(Object.entries(opts.resolvedAgents ?? {})),
  };

  const sessionController = {
    async list() {
      return { items: [...state.listedSessions] };
    },
    async resolveAgent(id) {
      return state.resolvedAgents.get(id) ?? null;
    },
    async create(request, signal) {
      const record = {
        request: structuredClone(request),
        signal,
        inWithoutInitiator: withoutInitiatorDepth > 0,
      };
      createCalls.push(record);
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
      return () => {
        const idx = promptContexts.indexOf(entry);
        if (idx >= 0) promptContexts.splice(idx, 1);
      };
    },
  };

  const webServer = {
    register() {
      return () => {};
    },
  };

  const serviceMap = {
    agents,
    tools,
    systemPrompt,
    webServer,
    sessionController,
    workspaceRegistry,
    agentPresets,
  };

  const ctx = {
    logger: {
      warn(...args) {
        warnings.push(args.map(String).join(" "));
      },
      info() {},
      error() {},
    },
    get(name) {
      return serviceMap[name] ?? null;
    },
    inject(names, cb) {
      const hasAll = names.every((n) => serviceMap[n] !== undefined && serviceMap[n] !== null);
      if (!hasAll) return () => {};
      const cleanups = [];
      const subCtx = {
        ...ctx,
        effect(factory) {
          const fn = factory();
          if (typeof fn === "function") cleanups.push(fn);
        },
      };
      const maybeDispose = cb(subCtx);
      return () => {
        if (typeof maybeDispose === "function") maybeDispose();
        for (const fn of cleanups.splice(0)) fn();
      };
    },
    on() {
      return () => {};
    },
    effect() {},
  };

  return {
    ctx,
    state,
    registeredTools,
    promptContexts,
    createCalls,
    promptCalls,
    renameCalls,
    resolveByPathCalls,
    warnings,
    liveAgents,
  };
}

console.log(
  `[verify-hive-retire] node=${process.version} realHostValidator=${Boolean(realAssertToolDefinition)}`,
);

// ── T1: K0 SQL scope pushdown, fail-closed project empty-set, source badges & KV-Cache ──
await test("T1. K0 SQL scope pushdown (25 noise vs 1 target), project fail-closed, source badges & KV-Cache", async () => {
  const dir = makeTempDir("t1-sql-pushdown");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const botTarget = engine.createBot({
      name: "目标BOT-Alpha",
      whenText: "负责核心验证",
      expectedText: "严谨可复现",
      avoidText: "严禁泄漏跨界记忆",
    }, "owner").data;
    const botNoise = engine.createBot({ name: "噪声BOT-Beta" }, "owner").data;

    const projTarget = engine.createProject({ name: "目标项目A", type: "code" }, "owner").data;
    const projNoise = engine.createProject({ name: "噪声项目Z", type: "code" }, "owner").data;

    const sessTarget = engine.upsertSession({
      host: "dsh",
      sessionId: "sess-t1-target",
      botId: botTarget.botId,
      projectId: projTarget.projectId,
    }).data;

    // Seed 25 high-relevance cross-BOT & cross-project noise memories (exceeds global top-15!)
    for (let i = 1; i <= 13; i += 1) {
      const r = engine.writeMemory({
        botId: botNoise.botId,
        kind: "lesson",
        title: `噪声BOT量子校准通道条款${i}`,
        body: `量子校准通道 量子校准通道 跨BOT干扰条目#${i} NOISE_BOT_SENTINEL_${i}`,
        aiVisible: true,
        createdByKind: "bot",
        createdById: botNoise.botId,
      });
      assert.equal(r.ok, true);
    }
    for (let i = 1; i <= 12; i += 1) {
      const r = engine.writeMemory({
        scopeKind: "project",
        scopeId: projNoise.projectId,
        kind: "fact",
        title: `噪声项目量子校准通道记录${i}`,
        body: `量子校准通道 量子校准通道 跨项目干扰条目#${i} NOISE_PROJ_SENTINEL_${i}`,
        aiVisible: true,
        createdByKind: "human",
        createdById: "owner",
      });
      assert.equal(r.ok, true);
    }

    // Write 1 target BOT memory, 1 target project memory, and 1 target session memory
    const targetBotMem = engine.writeMemory({
      botId: botTarget.botId,
      kind: "rule",
      title: "目标BOT核心法则",
      body: "启用量子校准通道前必须先校验签名指纹 TARGET_BOT_GOLD",
      aiVisible: true,
      createdByKind: "bot",
      createdById: botTarget.botId,
    }).data.entry;

    const targetProjMem = engine.writeMemory({
      scopeKind: "project",
      scopeId: projTarget.projectId,
      kind: "lesson",
      title: "目标项目里程碑教训",
      body: "目标项目的量子校准通道切换需双运行时验证 TARGET_PROJ_GOLD",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    }).data.entry;

    const targetSessMem = engine.writeMemory({
      scopeKind: "session",
      scopeId: sessTarget.sessionUid,
      kind: "episode",
      title: "当前会话临时观察",
      body: "本回合量子校准通道延迟正常 TARGET_SESS_GOLD",
      aiVisible: true,
      createdByKind: "bot",
      createdById: botTarget.botId,
    }).data.entry;

    // 1a. `bot-only` SQL pushdown: recalls target BOT memory cleanly despite 25 high-BM25 noise rows!
    const botOnly = engine.assembleInjectContext({
      botId: botTarget.botId,
      mode: "bot-only",
      query: "量子校准通道",
      maxMemories: 5,
    });
    assert.equal(botOnly.ok, true);
    assert.deepEqual(botOnly.data.injectedMemoryIds, [targetBotMem.entryId]);
    assert.ok(botOnly.data.dynamicContext.includes("[BOT共享 · rule]"));
    assert.ok(botOnly.data.dynamicContext.includes("TARGET_BOT_GOLD"));
    assert.equal(botOnly.data.dynamicContext.includes("NOISE_BOT_SENTINEL"), false);
    assert.equal(botOnly.data.dynamicContext.includes("NOISE_PROJ_SENTINEL"), false);
    assert.equal(botOnly.data.dynamicContext.includes("TARGET_PROJ_GOLD"), false);
    assert.equal(botOnly.data.dynamicContext.includes("TARGET_SESS_GOLD"), false);
    assert.equal(botOnly.data.staticPrefix.includes("MEMORY.md"), false);
    assert.equal(botOnly.data.dynamicContext.includes("MEMORY.md"), false);

    // 1b. `full` mode WITHOUT `projectId`: fail-closed, 0 project memory leaked!
    const fullNoProj = engine.assembleInjectContext({
      botId: botTarget.botId,
      sessionUid: sessTarget.sessionUid,
      mode: "full",
      query: "量子校准通道",
      maxMemories: 10,
    });
    assert.equal(fullNoProj.ok, true);
    assert.equal(fullNoProj.data.injectedMemoryIds.includes(targetBotMem.entryId), true);
    assert.equal(fullNoProj.data.injectedMemoryIds.includes(targetSessMem.entryId), true);
    assert.equal(fullNoProj.data.injectedMemoryIds.includes(targetProjMem.entryId), false);
    assert.equal(fullNoProj.data.dynamicContext.includes("TARGET_PROJ_GOLD"), false);
    assert.equal(fullNoProj.data.dynamicContext.includes("NOISE_PROJ_SENTINEL"), false);
    assert.equal(fullNoProj.data.dynamicContext.includes("[项目记忆 · "), false);

    // 1c. `full` mode WITH `projectId` + `sessionUid`: all 3 scopes annotated & 0 noise & 0 MEMORY.md
    const fullAll1 = engine.assembleInjectContext({
      botId: botTarget.botId,
      projectId: projTarget.projectId,
      sessionUid: sessTarget.sessionUid,
      mode: "full",
      query: "量子校准通道",
      maxMemories: 10,
    });
    const fullAll2 = engine.assembleInjectContext({
      botId: botTarget.botId,
      projectId: projTarget.projectId,
      sessionUid: sessTarget.sessionUid,
      mode: "full",
      query: "量子校准通道",
      maxMemories: 10,
    });
    assert.equal(fullAll1.ok && fullAll2.ok, true);
    assert.equal(fullAll1.data.injectedMemoryIds.length, 3);
    assert.ok(fullAll1.data.dynamicContext.includes("[BOT共享 · rule]"));
    assert.ok(fullAll1.data.dynamicContext.includes("[项目记忆 · lesson]"));
    assert.ok(fullAll1.data.dynamicContext.includes("[当前会话 · episode]"));
    assert.equal(fullAll1.data.dynamicContext.includes("NOISE_BOT_SENTINEL"), false);
    assert.equal(fullAll1.data.dynamicContext.includes("NOISE_PROJ_SENTINEL"), false);
    assert.equal(fullAll1.data.staticPrefix.includes("MEMORY.md"), false);
    assert.equal(fullAll1.data.dynamicContext.includes("MEMORY.md"), false);

    // 1d. KV-Cache byte-for-byte invariance across consecutive runs & across queries
    assert.equal(fullAll1.data.staticPrefix, fullAll2.data.staticPrefix);
    assert.equal(fullAll1.data.dynamicContext, fullAll2.data.dynamicContext);
    assert.equal(botOnly.data.staticPrefix, fullAll1.data.staticPrefix);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T2: K0 shared-memory-context switch & mutation degradation ──
await test("T2. K0 shared-memory-context switch (off=0 reg, bot-only=520/0 warn) & error-degradation mutation", async () => {
  const dir = makeTempDir("t2-shared-ctx");
  const hostOff = createMockHost();
  const handleOff = applyForTest(hostOff.ctx, {
    dataDir: dir,
    aiWorkerEnabled: false,
    sharedMemoryInjection: "off",
  });
  try {
    const sharedEntriesOff = hostOff.promptContexts.filter((c) => c.name === SHARED_MEMORY_CONTEXT_NAME);
    assert.equal(sharedEntriesOff.length, 0, "mode='off' MUST perform 0 shared-memory registrations");
  } finally {
    handleOff.dispose();
  }

  const hostBotOnly = createMockHost();
  const handleBotOnly = applyForTest(hostBotOnly.ctx, {
    dataDir: dir,
    aiWorkerEnabled: false,
    sharedMemoryInjection: "bot-only",
  });
  try {
    const sharedEntries = hostBotOnly.promptContexts.filter((c) => c.name === SHARED_MEMORY_CONTEXT_NAME);
    assert.equal(sharedEntries.length, 1, "mode='bot-only' must register exactly 1 context entry");
    const entry = sharedEntries[0];
    assert.equal(entry.order, 520);
    assert.equal(entry.order, SHARED_MEMORY_CONTEXT_ORDER);
    assert.equal(entry.required, false);
    assert.equal(entry.interpolate, false);

    const bot = handleBotOnly.engine.createBot({ name: "注入验证BOT" }, "owner").data;
    const proj = handleBotOnly.engine.createProject({ name: "隔离项目", type: "code" }, "owner").data;
    handleBotOnly.engine.upsertSession({
      host: "dsh",
      sessionId: "t2-bound-sess",
      botId: bot.botId,
      projectId: proj.projectId,
    });
    handleBotOnly.engine.writeMemory({
      botId: bot.botId,
      kind: "rule",
      title: "BOT共享守则",
      body: "T2_BOT_SHARED_OK",
      createdByKind: "bot",
      createdById: bot.botId,
    });

    const warningsBefore = hostBotOnly.warnings.length;
    const outBound = entry.text({ session: { id: "t2-bound-sess" } });
    assert.ok(outBound.includes("T2_BOT_SHARED_OK"));
    assert.equal(hostBotOnly.warnings.length, warningsBefore, "Bound session injection must emit 0 warnings");

    const outUnbound = entry.text({ session: { id: "t2-normal-unbound-session" } });
    assert.equal(outUnbound, "");
    assert.equal(hostBotOnly.warnings.length, warningsBefore, "Normal unbound session must emit 0 warnings");
  } finally {
    handleBotOnly.dispose();
    safeRm(dir);
  }

  // Mutation A: assembleInjectContext returns `{ ok: false }` -> degrades to "" + explicit warn
  {
    const hostMutA = createMockHost();
    const disposeA = installSharedMemoryContext({
      ctx: hostMutA.ctx,
      mode: "bot-only",
      logger: hostMutA.ctx.logger,
      engine: {
        getSessionByHostId() {
          return {
            ok: true,
            data: { sessionUid: "sess_mut_a", botId: "bot_mut_a", projectId: null },
            effects: [],
          };
        },
        assembleInjectContext() {
          return { ok: false, code: "INJECT_BROKEN", message: "SIMULATED_OK_FALSE" };
        },
      },
    });
    try {
      assert.equal(hostMutA.promptContexts.length, 1);
      const text = hostMutA.promptContexts[0].text({ session: { id: "s-mut-a" } });
      assert.equal(text, "");
      assert.ok(hostMutA.warnings.length >= 1);
      assert.ok(hostMutA.warnings.some((w) => w.includes("SIMULATED_OK_FALSE")));
    } finally {
      disposeA();
    }
  }

  // Mutation B: assembleInjectContext throws -> degrades to "" + explicit warn
  {
    const hostMutB = createMockHost();
    const disposeB = installSharedMemoryContext({
      ctx: hostMutB.ctx,
      mode: "bot-only",
      logger: hostMutB.ctx.logger,
      engine: {
        getSessionByHostId() {
          return {
            ok: true,
            data: { sessionUid: "sess_mut_b", botId: "bot_mut_b", projectId: null },
            effects: [],
          };
        },
        assembleInjectContext() {
          throw new Error("SIMULATED_THROW_ERR");
        },
      },
    });
    try {
      assert.equal(hostMutB.promptContexts.length, 1);
      const text = hostMutB.promptContexts[0].text({ session: { id: "s-mut-b" } });
      assert.equal(text, "");
      assert.ok(hostMutB.warnings.length >= 1);
      assert.ok(hostMutB.warnings.some((w) => w.includes("SIMULATED_THROW_ERR")));
    } finally {
      disposeB();
    }
  }
});

// ── T3: All 24 superfish_* native tools real host validation & zero approve/reject exposure ──
await test("T3. All 24 superfish_* native tools pass real DSH assertToolDefinition/JsonSchema & zero approve/reject exposure", async () => {
  const dir = makeTempDir("t3-tools-22");
  const host = createMockHost({ validateToolsWithRealHost: true });
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const proxy = createToolsEngineProxy(handle.engine);
    // Canonical full registry (same builder production uses via installSuperfishTools):
    // includes the v2.9 `superfish_record_function_outcome` tool (#22).
    const defs = buildAllSuperfishToolDefinitions({
      engine: proxy,
      questionRouter: handle.questionRouter,
      steeringDispatcher: handle.steeringDispatcher,
      channelNotifier: handle.channelNotifier,
      outbox: handle.outbox,
    });

    const expected22 = [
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
      "superfish_propose_key_result",
      "superfish_submit_kr_delivery",
      "superfish_respond_patrol_followup",
      "superfish_read_steering",
      "superfish_session_spawn",
      "superfish_session_wake",
      "superfish_session_list",
      "superfish_session_status",
      "superfish_notify",
      "superfish_ingest_corpus_turn",
      "superfish_search_corpus",
      "superfish_remember",
      "superfish_record_function_outcome",
    ].sort();

    const actualNames = defs.map((d) => d.name).sort();
    assert.equal(defs.length, 25, `Expected exactly 25 tools, got ${defs.length}: ${actualNames.join(", ")}`);
    assert.deepEqual(actualNames, expected22);
    assert.ok(actualNames.includes("superfish_record_function_outcome"), "the outcome-reporting tool must be registered");
    assert.equal(handle.toolRegistrationErrors.length, 0);
    // The host additionally installs a library-backed, session-scoped tool + the Phase1A remote avatar tool.
    assert.equal(host.registeredTools.size, 27);
    validateToolWithRealHost(host.registeredTools.get("superfish_project_resource"));
    validateToolWithRealHost(host.registeredTools.get("superfish_remote_avatar"));

    for (const def of defs) {
      assert.equal(/(approve|reject)/i.test(def.name), false, `Tool must not expose approve/reject: ${def.name}`);
      validateToolWithRealHost(def);
    }

    // Negative mutation proof: real host schema validator rejects unsupported JSON Schema keyword
    assert.throws(
      () =>
        realAssertSupportedJsonSchema({
          type: "object",
          properties: { x: { type: "integer", minimum: 1 } },
        }),
      /unsupported JSON schema/i,
    );

    // Zero approve/reject substring on ENGINE_FOR_TOOLS_METHODS & runtime proxy
    for (const methodName of ENGINE_FOR_TOOLS_METHODS) {
      assert.equal(
        /(approve|reject)/i.test(methodName),
        false,
        `EngineForTools must never expose approve/reject method: ${methodName}`,
      );
    }
    const proxyKeys = Object.keys(proxy);
    assert.equal(proxyKeys.some((k) => /(approve|reject)/i.test(k)), false);
    for (const forbidden of [
      "approveGoalProposal",
      "rejectGoalProposal",
      "approveOutboundRequest",
      "decideHighRiskApproval",
      "createPolicy",
      "revokePolicy",
    ]) {
      assert.throws(() => proxy[forbidden], /ENGINE_SCOPE_VIOLATION/);
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T4: K1 superfish_session_spawn lineage, preset whitelist, cwd guard & subagent recursion guard ──
await test("T4. K1 superfish_session_spawn lineage, preset whitelist, cwd guard & subagent recursion guard", async () => {
  const dir = makeTempDir("t4-session-spawn");
  const mappedCwd = join(dir, "ws-mapped");
  const unmappedCwd = join(dir, "ws-unmapped");
  const missingCwd = join(dir, "does-not-exist-cwd-xyz");
  mkdirSync(mappedCwd, { recursive: true });
  mkdirSync(unmappedCwd, { recursive: true });

  const host = createMockHost({
    availablePresets: ["standard", "super-agent-pm"],
    workspaceMap: { [mappedCwd]: "ws_mapped_001" },
  });
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const bot = engine.createBot({ name: "编排主脑BOT" }, "owner").data;
    const rootSess = engine.upsertSession({
      host: "dsh",
      sessionId: "root-host-session-1",
      botId: bot.botId,
      cwd: mappedCwd,
      status: "active",
    }).data;
    assert.equal(rootSess.parentSessionUid, null);

    const spawnTool = host.registeredTools.get("superfish_session_spawn");
    assert.ok(spawnTool, "superfish_session_spawn must be registered");

    const rootExec = {
      origin: "root",
      agent: { id: "root-host-session-1", origin: "root", cwd: mappedCwd },
    };

    // 4a. Root spawn with mapped workspace -> workspaceId XOR cwd, withoutInitiator=true, parent_session_uid persisted
    const spawn1 = await spawnTool.execute(
      {
        prompt: "执行专项任务一号",
        title: "专项执行一号",
        cwd: mappedCwd,
        agentPreset: "standard",
      },
      rootExec,
    );
    assert.equal(spawn1.ok, true);
    assert.equal(host.createCalls.length, 1);
    assert.equal(host.createCalls[0].inWithoutInitiator, true);
    assert.equal(host.createCalls[0].request.workspaceId, "ws_mapped_001");
    assert.equal(host.createCalls[0].request.cwd, undefined);
    assert.equal(host.createCalls[0].request.agentPreset, "standard");

    // Verify lineage in SQLite directly
    const controlDb = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    let childHostSessionId = spawn1.hostSessionId;
    try {
      const childRow = controlDb
        .prepare("SELECT session_uid, session_id, parent_session_uid FROM sf_sessions WHERE session_id = ?")
        .get(childHostSessionId);
      assert.ok(childRow, "Spawned session must exist in sf_sessions");
      assert.equal(childRow.parent_session_uid, rootSess.sessionUid);
      assert.ok(typeof childRow.parent_session_uid === "string" && childRow.parent_session_uid.length > 0);
    } finally {
      controlDb.close();
    }

    // 4a-2. Unmapped existing cwd -> cwd set & workspaceId strictly absent (XOR)
    const spawn2 = await spawnTool.execute(
      {
        prompt: "执行专项任务二号",
        cwd: unmappedCwd,
        agentPreset: "super-agent-pm",
      },
      rootExec,
    );
    assert.equal(spawn2.ok, true);
    assert.equal(host.createCalls.length, 2);
    assert.equal(host.createCalls[1].inWithoutInitiator, true);
    assert.equal(host.createCalls[1].request.workspaceId, undefined);
    assert.equal(host.createCalls[1].request.cwd, unmappedCwd);

    // 4b. Illegal agentPreset -> INVALID_AGENT_PRESET + availablePresets, 0 new create calls
    const badPresetRes = await spawnTool.execute(
      {
        prompt: "测试非法预设",
        agentPreset: "nonexistent-preset-xyz",
      },
      rootExec,
    );
    assert.equal(badPresetRes.ok, false);
    assert.equal(badPresetRes.error, "INVALID_AGENT_PRESET");
    assert.ok(Array.isArray(badPresetRes.availablePresets) && badPresetRes.availablePresets.includes("standard"));
    assert.equal(host.createCalls.length, 2, "Invalid preset must trigger 0 sessionController.create calls");

    // 4c. Non-existent cwd -> INVALID_CWD, never creates directory, 0 new create calls
    const badCwdRes = await spawnTool.execute(
      {
        prompt: "测试不存在目录",
        cwd: missingCwd,
      },
      rootExec,
    );
    assert.equal(badCwdRes.ok, false);
    assert.equal(badCwdRes.error, "INVALID_CWD");
    assert.equal(existsSync(missingCwd), false, "INVALID_CWD must never silently create directory");
    assert.equal(host.createCalls.length, 2, "Invalid cwd must trigger 0 sessionController.create calls");

    // 4d-1. Subagent context (origin: "subagent") -> ROOT_SESSION_REQUIRED + sf_audit(deny)
    const auditsBeforeSub = engine.listAudits(100).data.length;
    const subAuditIds = auditIdSet(engine);
    const subRes = await spawnTool.execute(
      { prompt: "子代理企图递归拉起" },
      { origin: "subagent", agent: { id: "sub-agent-99", origin: "subagent" } },
    );
    assert.equal(subRes.ok, false);
    assert.equal(subRes.error, "ROOT_SESSION_REQUIRED");
    assert.equal(host.createCalls.length, 2);
    const auditsAfterSub = engine.listAudits(100).data;
    assert.ok(auditsAfterSub.length > auditsBeforeSub, "Subagent spawn block must write sf_audit");
    assert.ok(
      pickNewAudit(engine, subAuditIds, (a) => a.decision === "deny"),
      "Subagent spawn block must write a NEW sf_audit(deny) row",
    );

    // 4d-2. Child session (with non-null parent_session_uid) -> ROOT_SESSION_REQUIRED + sf_audit(deny)
    const auditsBeforeChild = auditsAfterSub.length;
    const childAuditIds = auditIdSet(engine);
    const childRes = await spawnTool.execute(
      { prompt: "已带父血缘子会话企图套娃拉起" },
      { origin: "root", agent: { id: childHostSessionId, origin: "root" } },
    );
    assert.equal(childRes.ok, false);
    assert.equal(childRes.error, "ROOT_SESSION_REQUIRED");
    assert.equal(host.createCalls.length, 2);
    const auditsAfterChild = engine.listAudits(100).data;
    assert.ok(auditsAfterChild.length > auditsBeforeChild, "Nested child spawn block must write sf_audit");
    assert.ok(
      pickNewAudit(engine, childAuditIds, (a) => a.decision === "deny"),
      "Nested child spawn block must write a NEW sf_audit(deny) row",
    );
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T5: K1 superfish_session_wake / list / status closed loop ──
await test("T5. K1 superfish_session_wake (AbortSignal/archived/self/subagent), list & status+rename", async () => {
  const dir = makeTempDir("t5-session-ops");
  const host = createMockHost({
    archivedSessionIds: ["host-sess-archived"],
  });
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const bot = engine.createBot({ name: "调度BOT" }, "owner").data;
    const callerSess = engine.upsertSession({
      host: "dsh",
      sessionId: "host-sess-caller",
      botId: bot.botId,
      title: "主控会话",
      status: "active",
    }).data;
    const idleSess = engine.upsertSession({
      host: "dsh",
      sessionId: "host-sess-idle",
      botId: bot.botId,
      title: "后端研发线Alpha",
      status: "idle",
    }).data;
    const archivedSess = engine.upsertSession({
      host: "dsh",
      sessionId: "host-sess-archived",
      botId: bot.botId,
      title: "历史归档研发线Alpha",
      status: "idle",
    }).data;

    const wakeTool = host.registeredTools.get("superfish_session_wake");
    const listTool = host.registeredTools.get("superfish_session_list");
    const statusTool = host.registeredTools.get("superfish_session_status");
    assert.ok(wakeTool && listTool && statusTool);

    const callerExec = { origin: "root", agent: { id: callerSess.sessionId, origin: "root" } };

    // 5a. Normal wake delivers with mandatory AbortSignal inside withoutInitiator
    const wakeOk = await wakeTool.execute(
      { sessionId: idleSess.sessionUid, prompt: "请继续执行回归检查", mode: "queue" },
      callerExec,
    );
    assert.equal(wakeOk.ok, true);
    assert.equal(host.promptCalls.length, 1);
    assert.ok(host.promptCalls[0].signal instanceof AbortSignal);
    assert.equal(host.promptCalls[0].inWithoutInitiator, true);
    assert.equal(host.promptCalls[0].request.sessionId, "host-sess-idle");

    // 5b. Archived session wake blocked with SESSION_ARCHIVED (0 prompt calls)
    const wakeArchived = await wakeTool.execute(
      { sessionId: archivedSess.sessionId, prompt: "尝试唤醒已归档会话" },
      callerExec,
    );
    assert.equal(wakeArchived.ok, false);
    assert.equal(wakeArchived.error, "SESSION_ARCHIVED");
    assert.equal(host.promptCalls.length, 1);

    // 5c. Self-wake blocked with SELF_WAKE_DENIED (0 prompt calls)
    const wakeSelf = await wakeTool.execute(
      { sessionId: callerSess.sessionId, prompt: "尝试唤醒自己" },
      callerExec,
    );
    assert.equal(wakeSelf.ok, false);
    assert.equal(wakeSelf.error, "SELF_WAKE_DENIED");
    assert.equal(host.promptCalls.length, 1);

    // 5d. Subagent wake blocked with ROOT_SESSION_REQUIRED + audit deny
    const wakeSub = await wakeTool.execute(
      { sessionId: idleSess.sessionId, prompt: "子代理企图唤醒" },
      { origin: "subagent", agent: { id: "sub-wake-1", origin: "subagent" } },
    );
    assert.equal(wakeSub.ok, false);
    assert.equal(wakeSub.error, "ROOT_SESSION_REQUIRED");
    assert.equal(host.promptCalls.length, 1);

    // 5d-2. [K1-A Adversarial Shape A] Target row in sf_sessions with host="subagent" -> SUBAGENT_TARGET_DENIED + 0 prompts + audit
    const storedSub = engine.upsertSession({
      host: "subagent",
      sessionId: "sub-stored-shape-a",
      botId: bot.botId,
      title: "落库子代理ShapeA",
      status: "active",
    }).data;
    assert.equal(storedSub.host, "subagent");
    const auditsBeforeShapeA = engine.listAudits(100).data.length;
    const shapeAAuditIds = auditIdSet(engine);
    const wakeShapeA = await wakeTool.execute(
      { sessionId: "sub-stored-shape-a", prompt: "尝试唤醒ShapeA子代理" },
      callerExec,
    );
    assert.equal(wakeShapeA.ok, false);
    assert.equal(wakeShapeA.error, "SUBAGENT_TARGET_DENIED");
    assert.equal(host.promptCalls.length, 1, "Shape A subagent wake MUST trigger 0 prompt calls");
    const auditsAfterShapeA = engine.listAudits(100).data;
    assert.ok(auditsAfterShapeA.length > auditsBeforeShapeA, "Shape A block must write sf_audit");
    assert.ok(
      pickNewAudit(engine, shapeAAuditIds, (a) => a.decision === "deny"),
      "Shape A block must write a NEW sf_audit(deny) row",
    );

    // 5d-3. [K1-A Adversarial Shape B] Real SessionRuntime.onSessionCreated(origin="subagent") -> stored as host="subagent" & blocked
    handle.sessionRuntime.onSessionCreated({
      id: "sub-real-1",
      header: { origin: "subagent", parentSession: callerSess.sessionId },
    });
    handle.sessionRuntime.flushNow();
    const realSubRow = engine.getSessionByHostId("subagent", "sub-real-1").data;
    assert.ok(realSubRow, "SessionRuntime.onSessionCreated(origin='subagent') MUST store row under host='subagent'");
    assert.equal(realSubRow.host, "subagent");
    assert.equal(realSubRow.parentSessionUid, callerSess.sessionUid);
    assert.equal(engine.getSessionByHostId("dsh", "sub-real-1").data, null, "Must NOT duplicate subagent under host='dsh'");
    // Follow-up lifecycle event on same subagent must preserve host="subagent" without creating shadow dsh row
    handle.sessionRuntime.onSessionEvent({ id: "sub-real-1" }, { type: "turn/end", data: {} });
    handle.sessionRuntime.flushNow();
    assert.equal(engine.getSessionByHostId("dsh", "sub-real-1").data, null);
    const auditsBeforeShapeB = engine.listAudits(100).data.length;
    const shapeBAuditIds = auditIdSet(engine);
    const wakeShapeB = await wakeTool.execute(
      { sessionId: "sub-real-1", prompt: "尝试唤醒ShapeB真实事件子代理" },
      callerExec,
    );
    assert.equal(wakeShapeB.ok, false);
    assert.equal(wakeShapeB.error, "SUBAGENT_TARGET_DENIED");
    assert.equal(host.promptCalls.length, 1, "Shape B subagent wake MUST trigger 0 prompt calls");
    const auditsAfterShapeB = engine.listAudits(100).data;
    assert.ok(auditsAfterShapeB.length > auditsBeforeShapeB, "Shape B block must write sf_audit");
    assert.ok(
      pickNewAudit(engine, shapeBAuditIds, (a) => a.decision === "deny"),
      "Shape B block must write a NEW sf_audit(deny) row",
    );

    // 5d-4. [K1-A Adversarial Shape C] Unregistered OR mislabeled host="dsh" target exposed as origin="subagent" by host -> blocked
    host.state.listedSessions.push({ sessionId: "sub-unreg-list-c1", origin: "subagent" });
    const auditsBeforeShapeC1 = engine.listAudits(100).data.length;
    const wakeShapeC1 = await wakeTool.execute(
      { sessionId: "sub-unreg-list-c1", prompt: "尝试唤醒未登记但宿主list暴露为subagent的目标" },
      callerExec,
    );
    assert.equal(wakeShapeC1.ok, false);
    assert.equal(wakeShapeC1.error, "SUBAGENT_TARGET_DENIED");
    assert.equal(host.promptCalls.length, 1, "Shape C1 unregistered subagent MUST trigger 0 prompt calls");
    assert.ok(engine.listAudits(100).data.length > auditsBeforeShapeC1);

    // Shape C2: Mislabeled as host="dsh" in sf_sessions, but live agents exposes origin="subagent"
    engine.upsertSession({
      host: "dsh",
      sessionId: "sub-mislabeled-dsh-c2",
      botId: bot.botId,
      status: "idle",
    });
    host.liveAgents.set("sub-mislabeled-dsh-c2", {
      id: "sub-mislabeled-dsh-c2",
      origin: "subagent",
      delegationDepth: 1,
    });
    const auditsBeforeShapeC2 = engine.listAudits(100).data.length;
    const wakeShapeC2 = await wakeTool.execute(
      { sessionId: "sub-mislabeled-dsh-c2", prompt: "尝试唤醒误标host=dsh但liveAgents为subagent的目标" },
      callerExec,
    );
    assert.equal(wakeShapeC2.ok, false);
    assert.equal(wakeShapeC2.error, "SUBAGENT_TARGET_DENIED");
    assert.equal(host.promptCalls.length, 1, "Shape C2 mislabeled subagent MUST trigger 0 prompt calls");
    assert.ok(engine.listAudits(100).data.length > auditsBeforeShapeC2);

    // Shape C3: Unregistered target resolved via sessionController.resolveAgent with delegationDepth > 0
    host.state.resolvedAgents.set("sub-resolve-agent-c3", {
      id: "sub-resolve-agent-c3",
      session: { header: { origin: "side", delegationDepth: 2 } },
    });
    const auditsBeforeShapeC3 = engine.listAudits(100).data.length;
    const wakeShapeC3 = await wakeTool.execute(
      { sessionId: "sub-resolve-agent-c3", prompt: "尝试唤醒resolveAgent暴露的side子代理" },
      callerExec,
    );
    assert.equal(wakeShapeC3.ok, false);
    assert.equal(wakeShapeC3.error, "SUBAGENT_TARGET_DENIED");
    assert.equal(host.promptCalls.length, 1, "Shape C3 resolveAgent subagent MUST trigger 0 prompt calls");
    assert.ok(engine.listAudits(100).data.length > auditsBeforeShapeC3);

    // 5d-5. [K1-A Positive Control] Legitimate root session created via superfish_session_spawn
    //       (host="dsh", parentSessionUid non-null, origin="user") MUST still wake normally!
    const spawnTool = host.registeredTools.get("superfish_session_spawn");
    assert.ok(spawnTool, "superfish_session_spawn must be registered");
    const spawnedRoot = await spawnTool.execute(
      { prompt: "首轮独立根会话任务", title: "合法独立根会话对照", agentPreset: "standard" },
      callerExec,
    );
    assert.equal(spawnedRoot.ok, true);
    assert.equal(spawnedRoot.parentSessionUid, callerSess.sessionUid);
    const spawnedRow = engine.getSessionByHostId("dsh", spawnedRoot.hostSessionId).data;
    assert.ok(spawnedRow && spawnedRow.host === "dsh" && spawnedRow.parentSessionUid === callerSess.sessionUid);
    host.state.listedSessions.push({
      sessionId: spawnedRoot.hostSessionId,
      origin: "user",
      delegationDepth: 0,
    });
    const promptCallsBeforeControlWake = host.promptCalls.length;
    const wakeSpawnedRoot = await wakeTool.execute(
      { sessionId: spawnedRoot.hostSessionId, prompt: "继续推进独立根会话任务" },
      callerExec,
    );
    assert.equal(wakeSpawnedRoot.ok, true, `Legitimate spawned root session must wake cleanly: ${JSON.stringify(wakeSpawnedRoot)}`);
    assert.equal(wakeSpawnedRoot.status, "queued", "prompt admission without a confirming host ack is queued, not delivered");
    assert.equal(host.promptCalls.length, promptCallsBeforeControlWake + 1);
    assert.equal(host.promptCalls[host.promptCalls.length - 1].request.sessionId, spawnedRoot.hostSessionId);

    // 5e. list filters by keyword and annotates archived flag
    const listed = await listTool.execute({ query: "研发线Alpha" });
    assert.equal(listed.ok, true);
    assert.equal(listed.total, 2);
    const byHostId = new Map(listed.sessions.map((s) => [s.hostSessionId, s]));
    assert.equal(byHostId.get("host-sess-idle")?.archived, false);
    assert.equal(byHostId.get("host-sess-archived")?.archived, true);

    // 5f. status inspects single session & supports newTitle synced to host + SQLite
    const renameCallsBeforeStatus = host.renameCalls.length;
    const st = await statusTool.execute({
      sessionId: idleSess.sessionUid,
      newTitle: "后端研发线-已更名",
    });
    assert.equal(st.ok, true);
    assert.equal(st.renamed, true);
    assert.equal(st.hostRenamed, true);
    assert.equal(st.session.title, "后端研发线-已更名");
    assert.equal(host.renameCalls.length, renameCallsBeforeStatus + 1);
    assert.equal(host.renameCalls[host.renameCalls.length - 1].request.title, "后端研发线-已更名");
    const persisted = engine.getSessionByUid(idleSess.sessionUid).data;
    assert.equal(persisted.title, "后端研发线-已更名");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T6: K2 sf_attention 24h dedup, consecutive dismissal downgrade (2->digest, 4->silent+suppressed) & ack reset ──
await test("T6. K2 sf_attention 24h dedup, dismissal downgrade (2->digest, 4->silent/0 fetch) & ack reset", async () => {
  const dir = makeTempDir("t6-attention");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine } = handle;
    const bot = engine.createBot({ name: "通知BOT" }, "owner").data;

    // 6a. 24h dedup on identical dedupKey -> dedupCount === 2, 0 duplicate rows
    const q1 = engine.enqueueAttentionNotification({
      kind: "alert",
      targetKind: "human",
      targetId: "channel:feishu",
      sourceKind: "bot",
      sourceId: bot.botId,
      reason: "重复通知测试",
      dedupKey: "dedup-t6-fixed",
      topicKey: "topic-dedup-test",
    });
    const q2 = engine.enqueueAttentionNotification({
      kind: "alert",
      targetKind: "human",
      targetId: "channel:feishu",
      sourceKind: "bot",
      sourceId: bot.botId,
      reason: "重复通知测试",
      dedupKey: "dedup-t6-fixed",
      topicKey: "topic-dedup-test",
    });
    assert.equal(q1.ok && q2.ok, true);
    assert.equal(q1.data.deduplicated, false);
    assert.equal(q2.data.deduplicated, true);
    assert.equal(q2.data.item.attentionId, q1.data.item.attentionId);
    assert.equal(q2.data.item.dedupCount, 2);
    const sameTopicRows = engine.listAttentionItems({ topicKey: "topic-dedup-test" }).data;
    assert.equal(sameTopicRows.length, 1, "24h dedup MUST NOT insert duplicate rows");

    // 6b. Consecutive dismiss 2x -> digest (level 1); 4x -> silent + suppressed (level 2)
    const topic = "topic-noisy-alerts";
    const mkItem = (idx) =>
      engine.enqueueAttentionNotification({
        kind: "alert",
        targetKind: "human",
        targetId: "channel:feishu",
        sourceKind: "bot",
        sourceId: bot.botId,
        reason: `高频提醒 #${idx}`,
        dedupKey: `dk-noisy-${idx}`,
        topicKey: topic,
      }).data;

    const d1 = mkItem(1);
    assert.equal(d1.item.deliveryMode, "immediate");
    assert.equal(engine.dismissAttentionItem(d1.item.attentionId, "owner").data.downgradeLevel, 0);

    const d2 = mkItem(2);
    assert.equal(engine.dismissAttentionItem(d2.item.attentionId, "owner").data.downgradeLevel, 1);

    const d3 = mkItem(3);
    assert.equal(d3.downgradeLevel, 1);
    assert.equal(d3.item.deliveryMode, "digest", "2 consecutive dismissals must downgrade to digest");
    assert.equal(d3.item.status, "open");
    assert.equal(engine.dismissAttentionItem(d3.item.attentionId, "owner").data.downgradeLevel, 1);

    const d4 = mkItem(4);
    assert.equal(engine.dismissAttentionItem(d4.item.attentionId, "owner").data.downgradeLevel, 2);

    const d5 = mkItem(5);
    assert.equal(d5.downgradeLevel, 2);
    assert.equal(d5.item.deliveryMode, "silent", "4 consecutive dismissals must downgrade to silent");
    assert.equal(d5.item.status, "suppressed", "4 consecutive dismissals must mark new item suppressed");

    // 6c. Even with allow policy + approved human gate, downgraded level-2 topic MUST NOT invoke fetch!
    const pol = engine.createPolicy({
      subjectKind: "bot",
      subjectId: bot.botId,
      capability: "channel.send",
      scopeKind: "channel",
      scopeId: "feishu",
      effect: "allow",
      grantedBy: "owner",
      humanApprovalVerified: true,
      reason: "T6 downgrade verification",
    });
    assert.equal(pol.ok, true);
    const reqApr = engine.requestOutboundApproval({
      executorId: "channel:feishu",
      summary: "T6 approval",
      requestedBy: `bot:${bot.botId}`,
    }).data;
    assert.equal(engine.approveOutboundRequest(reqApr.approvalId, "owner", { humanApprovalVerified: true }).ok, true);

    let fetchCount = 0;
    const notifier = new ChannelNotifier({
      engine,
      env: { SUPERFISH_FEISHU_WEBHOOK_URL: "https://open.feishu.cn/open-apis/bot/v2/hook/t6-never-call" },
      fetchImpl: async () => {
        fetchCount += 1;
        return { ok: true, status: 200, text: async () => JSON.stringify({ message_id: "m_bad" }) };
      },
    });
    const suppressedDispatch = await notifier.dispatch({
      channel: "feishu",
      style: "notify",
      title: "降级静默测试",
      content: "这条不应真的外发",
      topicKey: topic,
      dedupKey: "dk-noisy-dispatch-6",
      actorKind: "bot",
      actorId: bot.botId,
      humanApprovalId: reqApr.approvalId,
    });
    assert.equal(suppressedDispatch.ok, true);
    assert.equal(suppressedDispatch.code, "SUPPRESSED_BY_DOWNGRADE");
    assert.equal(suppressedDispatch.delivered, false);
    assert.equal(suppressedDispatch.deliveryMode, "silent");
    assert.equal(suppressedDispatch.attentionStatus, "suppressed");
    assert.equal(fetchCount, 0, "Suppressed level-2 topic MUST NEVER call external adapter");

    // 6d. ackAttentionItem resets consecutiveDismissals to 0 and restores immediate delivery!
    const ackRes = engine.ackAttentionItem(d5.item.attentionId, "owner");
    assert.equal(ackRes.ok, true);
    assert.equal(ackRes.data.downgradeLevel, 0);

    const db = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const stRow = db
        .prepare(
          "SELECT consecutive_dismissals, downgrade_level FROM sf_attention_states WHERE target_kind = 'human' AND target_id = 'channel:feishu' AND topic_key = ?",
        )
        .get(topic);
      assert.equal(Number(stRow.consecutive_dismissals), 0);
      assert.equal(Number(stRow.downgrade_level), 0);
    } finally {
      db.close();
    }

    const recovered = mkItem(7);
    assert.equal(recovered.downgradeLevel, 0);
    assert.equal(recovered.item.deliveryMode, "immediate");
    assert.equal(recovered.item.status, "open");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T7: K2 superfish_notify 6-layer channel.send policy, Layer 5 human gate & mock outbound ──
await test("T7. K2 superfish_notify 6-layer policy, Layer 5 human gate, secret redaction, notify vs direct & web", async () => {
  const dir = makeTempDir("t7-notify");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  const SECRET_TOKEN = "SECRET_FEISHU_TOKEN_NEVER_STORE_987654";
  const WEBHOOK_URL = `https://open.feishu.cn/open-apis/bot/v2/hook/${SECRET_TOKEN}`;
  const fetchCalls = [];

  try {
    const { engine } = handle;
    const bot = engine.createBot({ name: "外发测试BOT" }, "owner").data;
    const sess = engine.upsertSession({
      host: "dsh",
      sessionId: "t7-host-sess",
      botId: bot.botId,
      status: "active",
    }).data;

    const mockNotifier = new ChannelNotifier({
      engine,
      env: { SUPERFISH_FEISHU_WEBHOOK_URL: WEBHOOK_URL },
      fetchImpl: async (url, init) => {
        fetchCalls.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ message_id: `msg_mock_${fetchCalls.length}` }),
        };
      },
    });

    const proxy = createToolsEngineProxy(engine);
    const [notifyTool] = buildNotifyToolDefinitions({
      engine: proxy,
      channelNotifier: mockNotifier,
    });
    const execCtx = { origin: "root", agent: { id: sess.sessionId, origin: "root" } };

    // 7a. No policy / no approval -> sf_attention(open), denied by 6-layer policy (L5), sf_audit(deny, channel.send), 0 fetch
    const rNoPol = await notifyTool.execute(
      {
        channel: "feishu",
        style: "notify",
        title: "无策略告警",
        content: "此消息无策略不应发出",
        topicKey: "t7-policy-gate",
      },
      execCtx,
    );
    assert.equal(rNoPol.ok, false);
    assert.equal(rNoPol.error, "HUMAN_APPROVAL_REQUIRED");
    assert.equal(rNoPol.policyLayer, "L5_outbound_human_gate");
    assert.equal(rNoPol.delivered, false);
    assert.ok(rNoPol.attentionId);
    assert.equal(engine.getAttentionItem(rNoPol.attentionId).data.status, "open");
    assert.equal(fetchCalls.length, 0);
    const audits1 = engine.listAudits(50).data;
    assert.ok(audits1.some((a) => a.action === "channel.send" && a.decision === "deny"));

    // 7a-2. Approved humanApprovalId STILL denied without allow policy (L3_grant_match -> POLICY_DENIED), 0 fetch
    assert.ok(typeof rNoPol.approvalId === "string" && rNoPol.approvalId.startsWith("apr_"));
    assert.equal(engine.approveOutboundRequest(rNoPol.approvalId, "owner", { humanApprovalVerified: true }).ok, true);
    const rApprovedNoPol = await notifyTool.execute(
      {
        channel: "feishu",
        style: "notify",
        title: "无策略告警",
        content: "此消息无策略不应发出",
        topicKey: "t7-policy-gate",
        humanApprovalId: rNoPol.approvalId,
      },
      execCtx,
    );
    assert.equal(rApprovedNoPol.ok, false);
    assert.equal(rApprovedNoPol.error, "POLICY_DENIED");
    assert.equal(rApprovedNoPol.policyLayer, "L3_grant_match");
    assert.equal(rApprovedNoPol.delivered, false);
    assert.equal(fetchCalls.length, 0);

    // 7b. Allow policy WITHOUT humanApprovalId -> still blocked at Layer 5 (HUMAN_APPROVAL_REQUIRED), 0 fetch
    const pol = engine.createPolicy({
      subjectKind: "bot",
      subjectId: bot.botId,
      capability: "channel.send",
      scopeKind: "channel",
      scopeId: "feishu",
      effect: "allow",
      grantedBy: "owner",
      humanApprovalVerified: true,
      reason: "T7 allow feishu channel.send",
    });
    assert.equal(pol.ok, true);

    const rNoHuman = await notifyTool.execute(
      {
        channel: "feishu",
        style: "notify",
        title: "缺人门告警",
        content: "有策略但缺人门批准单号",
        topicKey: "t7-human-gate",
      },
      execCtx,
    );
    assert.equal(rNoHuman.ok, false);
    assert.equal(rNoHuman.error, "HUMAN_APPROVAL_REQUIRED");
    assert.equal(rNoHuman.delivered, false);
    assert.ok(typeof rNoHuman.approvalId === "string" && rNoHuman.approvalId.startsWith("apr_"));
    assert.equal(fetchCalls.length, 0);

    // 7c. Owner approves approvalId -> style="notify" dispatches 1 fetch, flips status="delivered", sf_audit(allow)
    assert.equal(engine.approveOutboundRequest(rNoHuman.approvalId, "owner", { humanApprovalVerified: true }).ok, true);

    const rNotify = await notifyTool.execute(
      {
        channel: "feishu",
        style: "notify",
        title: "缺人门告警",
        content: "有策略但缺人门批准单号",
        topicKey: "t7-human-gate",
        humanApprovalId: rNoHuman.approvalId,
      },
      execCtx,
    );
    assert.equal(rNotify.ok, true);
    assert.equal(rNotify.delivered, true);
    assert.equal(rNotify.attentionStatus, "delivered");
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, WEBHOOK_URL);
    const notifyText = String(fetchCalls[0].body?.content?.text ?? "");
    assert.ok(notifyText.includes("主题：缺人门告警"));
    assert.ok(notifyText.includes("摘要："));
    assert.ok(notifyText.includes("来源："));
    assert.ok(notifyText.includes("时间："));
    assert.equal(engine.getAttentionItem(rNotify.attentionId).data.status, "delivered");
    const audits2 = engine.listAudits(50).data;
    assert.ok(audits2.some((a) => a.action === "channel.send" && a.decision === "allow"));

    // 7c-2. [Y1 Adversarial] Unauthorized BOT replaying IDENTICAL delivered title/content MUST NOT get DEDUPLICATED:
    //       must hit 6-layer policy deny + write new sf_audit(deny) + 0 extra fetch + keep delivered row unpolluted!
    const unauthBot = engine.createBot({ name: "未授权重放BOT" }, "owner").data;
    const unauthSess = engine.upsertSession({
      host: "dsh",
      sessionId: "t7-unauth-replay-sess",
      botId: unauthBot.botId,
      status: "active",
    }).data;
    const unauthExecCtx = { origin: "root", agent: { id: unauthSess.sessionId, origin: "root" } };
    const auditsBeforeReplay1 = engine.listAudits(100).data.length;
    const replay1AuditIds = auditIdSet(engine);
    const rUnauthReplayNoApr = await notifyTool.execute(
      {
        channel: "feishu",
        style: "notify",
        title: "缺人门告警",
        content: "有策略但缺人门批准单号",
        topicKey: "t7-human-gate",
      },
      unauthExecCtx,
    );
    assert.equal(rUnauthReplayNoApr.ok, false, "Unauthorized replay MUST be denied, NEVER ok:true/DEDUPLICATED");
    assert.equal(rUnauthReplayNoApr.error, "HUMAN_APPROVAL_REQUIRED");
    assert.equal(rUnauthReplayNoApr.delivered, false);
    assert.equal(fetchCalls.length, 1, "Unauthorized replay must trigger 0 extra fetch calls");
    assert.equal(engine.getAttentionItem(rNotify.attentionId).data.status, "delivered", "Existing delivered row must remain delivered");
    const auditsAfterReplay1 = engine.listAudits(100).data;
    assert.ok(auditsAfterReplay1.length > auditsBeforeReplay1, "Unauthorized replay must write new sf_audit(deny)");
    const replay1Deny = pickNewAudit(
      engine,
      replay1AuditIds,
      (a) => a.action === "channel.send" && a.decision === "deny" && a.actorId === unauthBot.botId,
    );
    assert.ok(replay1Deny, "Unauthorized replay must write a NEW sf_audit(action=channel.send, deny)");

    // Even if unauthorized BOT borrows an approved humanApprovalId, missing policy MUST hit POLICY_DENIED (L3) + sf_audit(deny)
    const auditsBeforeReplay2 = auditsAfterReplay1.length;
    const replay2AuditIds = auditIdSet(engine);
    const rUnauthReplayWithApr = await notifyTool.execute(
      {
        channel: "feishu",
        style: "notify",
        title: "缺人门告警",
        content: "有策略但缺人门批准单号",
        topicKey: "t7-human-gate",
        humanApprovalId: rNoHuman.approvalId,
      },
      unauthExecCtx,
    );
    assert.equal(rUnauthReplayWithApr.ok, false);
    assert.equal(rUnauthReplayWithApr.error, "POLICY_DENIED");
    assert.equal(rUnauthReplayWithApr.policyLayer, "L3_grant_match");
    assert.equal(fetchCalls.length, 1);
    assert.equal(engine.getAttentionItem(rNotify.attentionId).data.status, "delivered");
    const auditsAfterReplay2 = engine.listAudits(100).data;
    assert.ok(auditsAfterReplay2.length > auditsBeforeReplay2);
    assert.ok(
      pickNewAudit(
        engine,
        replay2AuditIds,
        (a) => a.decision === "deny" && a.actorId === unauthBot.botId,
      ),
      "Borrowed approval replay must write a NEW sf_audit(deny) for the unauthorized BOT",
    );

    // 7c-3. [Y1 Positive Control] Authorized BOT replaying same content with policy + approval -> ok:true, DEDUPLICATED, 0 extra fetch
    const rAuthReplay = await notifyTool.execute(
      {
        channel: "feishu",
        style: "notify",
        title: "缺人门告警",
        content: "有策略但缺人门批准单号",
        topicKey: "t7-human-gate",
        humanApprovalId: rNoHuman.approvalId,
      },
      execCtx,
    );
    assert.equal(rAuthReplay.ok, true);
    assert.equal(rAuthReplay.code, "DEDUPLICATED");
    assert.equal(rAuthReplay.deduplicated, true);
    assert.equal(rAuthReplay.delivered, false);
    assert.equal(fetchCalls.length, 1, "Authorized DEDUPLICATED replay must NOT re-call mock fetchImpl");

    // 7d-1. [P0-07 one-time consumption] rNoHuman.approvalId was already consumed by rNotify in 7c:
    //       replaying the same approvalId on a non-deduplicated direct send MUST be rejected with 0 extra fetch.
    const rConsumedReplay = await notifyTool.execute(
      {
        channel: "feishu",
        style: "direct",
        title: "直发播报",
        content: "构建与门禁全部通过",
        topicKey: "t7-direct-style-replay",
        humanApprovalId: rNoHuman.approvalId,
      },
      execCtx,
    );
    assert.equal(rConsumedReplay.ok, false);
    assert.equal(rConsumedReplay.code, "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
    assert.equal(rConsumedReplay.delivered, false);
    assert.equal(fetchCalls.length, 1, "Consumed approvalId replay MUST NOT reach mock fetchImpl");

    // 7d-2. A fresh one-time approval first sends style="direct" (concise direct template, distinct from
    //       notify template), and a second non-deduplicated send reusing that approvalId is rejected.
    const rDirectReq = await notifyTool.execute(
      {
        channel: "feishu",
        style: "direct",
        title: "直发播报",
        content: "构建与门禁全部通过",
        topicKey: "t7-direct-style",
      },
      execCtx,
    );
    assert.equal(rDirectReq.ok, false);
    assert.equal(rDirectReq.error, "HUMAN_APPROVAL_REQUIRED");
    assert.ok(typeof rDirectReq.approvalId === "string" && rDirectReq.approvalId.startsWith("apr_"));
    assert.equal(fetchCalls.length, 1);
    assert.equal(engine.approveOutboundRequest(rDirectReq.approvalId, "owner", { humanApprovalVerified: true }).ok, true);

    const rDirect = await notifyTool.execute(
      {
        channel: "feishu",
        style: "direct",
        title: "直发播报",
        content: "构建与门禁全部通过",
        topicKey: "t7-direct-style",
        humanApprovalId: rDirectReq.approvalId,
      },
      execCtx,
    );
    assert.equal(rDirect.ok, true);
    assert.equal(rDirect.delivered, true);
    assert.equal(fetchCalls.length, 2);
    const directText = String(fetchCalls[1].body?.content?.text ?? "");
    assert.equal(directText, "直发播报\n\n构建与门禁全部通过");
    assert.equal(directText.includes("主题："), false);
    assert.notEqual(notifyText, directText);

    const rDirectSecond = await notifyTool.execute(
      {
        channel: "feishu",
        style: "direct",
        title: "直发播报第二次",
        content: "复用同一批准单号不得再次外发",
        topicKey: "t7-direct-style-replay-2",
        humanApprovalId: rDirectReq.approvalId,
      },
      execCtx,
    );
    assert.equal(rDirectSecond.ok, false);
    assert.equal(rDirectSecond.code, "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED");
    assert.equal(rDirectSecond.delivered, false);
    assert.equal(fetchCalls.length, 2, "Second send with consumed direct approvalId MUST trigger 0 extra fetch");

    // 7e. channel="web" goes directly to in-app queue without public HTTP fetch
    const rWeb = await notifyTool.execute(
      {
        channel: "web",
        style: "notify",
        title: "站内消息",
        content: "无需公网外发，直接入站内队列",
        topicKey: "t7-web-inapp",
      },
      execCtx,
    );
    assert.equal(rWeb.ok, true);
    assert.equal(rWeb.code, "QUEUED_WEB");
    assert.equal(rWeb.delivered, true);
    assert.equal(fetchCalls.length, 2, "channel='web' MUST NOT trigger public network fetch");

    // 7f. Secret URL MUST NEVER be persisted into sf_attention or sf_audit!
    const db = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      const attDump = JSON.stringify(db.prepare("SELECT * FROM sf_attention").all());
      const auditDump = JSON.stringify(db.prepare("SELECT * FROM sf_audit").all());
      assert.equal(attDump.includes(SECRET_TOKEN), false, "Webhook secret MUST NOT appear in sf_attention");
      assert.equal(auditDump.includes(SECRET_TOKEN), false, "Webhook secret MUST NOT appear in sf_audit");
    } finally {
      db.close();
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── T8: K2/K3 Panel HTTP routes closed loop ──
await test("T8. K2/K3 Panel HTTP routes: GET /presence (sf_sessions join), /attention, ack, dismiss & /notify (403/200)", async () => {
  const dir = makeTempDir("t8-panel-http");
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  try {
    const { engine, panelHandler } = handle;
    const bot = engine.createBot({ name: "面板路由BOT" }, "owner").data;
    const proj = engine.createProject({ name: "路由测试项目", type: "code" }, "owner").data;

    // Session 1: active WITHOUT sf_session_presence row
    const sActiveNoPr = engine.upsertSession({
      host: "dsh",
      sessionId: "t8-active-no-pr",
      botId: bot.botId,
      projectId: proj.projectId,
      title: "无在场行活跃会话",
      cwd: dir,
      status: "active",
    }).data;
    // Session 2: idle WITHOUT sf_session_presence row
    const sIdleNoPr = engine.upsertSession({
      host: "dsh",
      sessionId: "t8-idle-no-pr",
      botId: bot.botId,
      projectId: proj.projectId,
      title: "无在场行闲置会话",
      cwd: dir,
      status: "idle",
    }).data;
    // Session 3: active WITH sf_session_presence row
    const sWithPr = engine.upsertSession({
      host: "dsh",
      sessionId: "t8-with-pr",
      botId: bot.botId,
      projectId: proj.projectId,
      title: "带写面活跃会话",
      cwd: dir,
      status: "active",
    }).data;
    engine.upsertPresence({
      sessionUid: sWithPr.sessionUid,
      projectId: proj.projectId,
      botId: bot.botId,
      writeScopes: ["src/host"],
      status: "active",
    });

    // GET /presence: guest 403, owner 200 with all 3 sessions joined from sf_sessions
    const prGuest = await callApi(panelHandler, "GET", "/superfish/api/presence", undefined, GUEST_PEER);
    assert.equal(prGuest.statusCode, 403);
    const prOwner = await callApi(panelHandler, "GET", "/superfish/api/presence", undefined, OWNER_PEER);
    assert.equal(prOwner.statusCode, 200);
    assert.equal(prOwner.json.ok, true);
    assert.ok(Array.isArray(prOwner.json.data.entries), "GET /presence must return data.entries array");
    assert.ok(Array.isArray(prOwner.json.data.overlaps), "GET /presence must return data.overlaps array");
    const prMap = new Map(prOwner.json.data.entries.map((row) => [row.sessionUid, row]));
    for (const [uid, expectedTitle, expectedSessStatus] of [
      [sActiveNoPr.sessionUid, "无在场行活跃会话", "active"],
      [sIdleNoPr.sessionUid, "无在场行闲置会话", "idle"],
      [sWithPr.sessionUid, "带写面活跃会话", "active"],
    ]) {
      const row = prMap.get(uid);
      assert.ok(row, `GET /presence must include sf_sessions row ${uid}`);
      assert.equal(row.sessionStatus, expectedSessStatus);
      assert.equal(row.sessionTitle, expectedTitle);
      assert.equal(row.cwd, dir);
      assert.ok(typeof row.lastSeenAt === "string" && row.lastSeenAt.length > 0);
    }

    // Seed 2 attention items for ack & dismiss tests
    const a1 = engine.enqueueAttentionNotification({
      kind: "review",
      targetKind: "panel",
      targetId: "channel:web",
      sourceKind: "bot",
      sourceId: bot.botId,
      reason: "待确认项一",
      dedupKey: "t8-att-1",
      topicKey: "t8-topic",
    }).data.item;
    const a2 = engine.enqueueAttentionNotification({
      kind: "alert",
      targetKind: "panel",
      targetId: "channel:web",
      sourceKind: "bot",
      sourceId: bot.botId,
      reason: "待忽略项二",
      dedupKey: "t8-att-2",
      topicKey: "t8-topic",
    }).data.item;

    // GET /attention: guest 403, owner 200
    const attGuest = await callApi(panelHandler, "GET", "/superfish/api/attention", undefined, GUEST_PEER);
    assert.equal(attGuest.statusCode, 403);
    const attOwner = await callApi(panelHandler, "GET", "/superfish/api/attention", undefined, OWNER_PEER);
    assert.equal(attOwner.statusCode, 200);
    assert.equal(attOwner.json.ok, true);
    assert.ok(attOwner.json.data.length >= 2);

    // POST /attention/:id/ack: guest 403, owner 200
    const ackGuest = await callApi(panelHandler, "POST", `/superfish/api/attention/${a1.attentionId}/ack`, {}, GUEST_PEER);
    assert.equal(ackGuest.statusCode, 403);
    const ackOwner = await callApi(panelHandler, "POST", `/superfish/api/attention/${a1.attentionId}/ack`, {}, OWNER_PEER);
    assert.equal(ackOwner.statusCode, 200);
    assert.equal(ackOwner.json.ok, true);
    assert.equal(ackOwner.json.data.item.status, "acked");

    // POST /attention/:id/dismiss: guest 403, owner 200
    const disGuest = await callApi(panelHandler, "POST", `/superfish/api/attention/${a2.attentionId}/dismiss`, {}, GUEST_PEER);
    assert.equal(disGuest.statusCode, 403);
    const disOwner = await callApi(panelHandler, "POST", `/superfish/api/attention/${a2.attentionId}/dismiss`, {}, OWNER_PEER);
    assert.equal(disOwner.statusCode, 200);
    assert.equal(disOwner.json.ok, true);
    assert.equal(disOwner.json.data.item.status, "dismissed");

    // POST /notify: guest 403, owner 200 (channel: "web")
    const notifyGuest = await callApi(
      panelHandler,
      "POST",
      "/superfish/api/notify",
      { channel: "web", style: "notify", title: "非法访客", content: "必须403" },
      GUEST_PEER,
    );
    assert.equal(notifyGuest.statusCode, 403);
    const notifyOwner = await callApi(
      panelHandler,
      "POST",
      "/superfish/api/notify",
      { channel: "web", style: "notify", title: "所有者站内通知", content: "通过面板直发", topicKey: "t8-notify-web" },
      OWNER_PEER,
    );
    assert.equal(notifyOwner.statusCode, 200);
    assert.equal(notifyOwner.json.ok, true);
    assert.equal(notifyOwner.json.data.code, "QUEUED_WEB");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-hive-retire] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
