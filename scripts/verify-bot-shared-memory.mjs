#!/usr/bin/env node
/**
 * BOT Shared Memory Verification & Mutation Test Suite (`scripts/verify-bot-shared-memory.mjs`).
 *
 * Covers all 10 verifiable/fail-able criteria from `bot-shared-memory-contract.md` §4:
 *  1. Session A (BOT X) default write -> scope_kind='bot', scope_id=botX -> Session B (BOT X) recalls it.
 *  2. Session A & Session B (same BOT X) produce identical BOT identity `staticPrefix`.
 *  3. Session C (BOT Y) cannot recall BOT X's bot-level memory (empty query & matching query).
 *  4. Session A explicit `scopeKind='session'` memory is invisible to Session B (same BOT X).
 *  5. BOT X spoofing write to `scopeKind='bot', scopeId=botY` fails DB CHECK constraint (`0001_v21_memory.sql:69`).
 *  6. Missing `botId` and missing explicit scope -> `MEMORY_SCOPE_UNRESOLVED`, zero rows inserted.
 *  7. Injection error (unbound session / failing assembleInjectContext) -> returns "" without throwing + logger.warn.
 *  8. `sharedMemoryInjection='off'` (and omitted default) -> 0 registrations on `ctx.systemPrompt.context`.
 *  9. `sharedMemoryInjection='bot-only'` -> exactly 1 registration (`superfish:bot-shared`, order=520, required=false,
 *     interpolate=false), returns BOT X shared memory and excludes project/global memories.
 * 10. Same-BOT multi-session append-only dedup via `uq_mem_entries_dedup` (even while writer lock is held elsewhere)
 *     + isolated `os.tmpdir()` rehearsal of production `memory.sqlite` v2->v3 migration with zero data loss.
 */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { dshHomeDir, PLUGIN_DIR } from "./toolchain.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  applyForTest,
  installSharedMemoryContext,
  openSqlite,
  resolveMemoryScope,
  SqliteStorage,
  SHARED_MEMORY_CONTEXT_NAME,
  SHARED_MEMORY_CONTEXT_ORDER,
} = hostBundle;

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
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(
    tmpdir(),
    `sf-bot-mem-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 });
  } catch {
    // Best-effort cleanup on transient Windows handle release
  }
}

function snapFile(filePath) {
  if (!existsSync(filePath)) return { exists: false, size: -1, mtimeMs: -1 };
  const s = statSync(filePath);
  return { exists: true, size: s.size, mtimeMs: s.mtimeMs };
}

function resolveProdDataDir() {
  const siblingProd = join(dirname(PLUGIN_DIR), "DSH-Home", ".dsh-data", "superfish");
  if (existsSync(siblingProd)) return siblingProd;
  return join(dirname(dshHomeDir()), ".dsh-data", "superfish");
}

function createFakeHostCtx() {
  const registeredPrompts = [];
  const warnings = [];
  const systemPrompt = {
    context(entry) {
      registeredPrompts.push(entry);
      return () => {
        const idx = registeredPrompts.indexOf(entry);
        if (idx >= 0) registeredPrompts.splice(idx, 1);
      };
    },
  };
  const ctx = {
    webServer: { register: () => () => {} },
    systemPrompt,
    logger: {
      warn(...args) {
        warnings.push(args.map((a) => String(a)).join(" "));
      },
      info() {},
      error() {},
    },
    get(serviceName) {
      if (serviceName === "systemPrompt") return systemPrompt;
      if (serviceName === "webServer") return ctx.webServer;
      return undefined;
    },
    inject(deps, cb) {
      if (deps.every((d) => ctx.get(d) !== undefined)) {
        const off = cb(ctx);
        return typeof off === "function" ? off : () => {};
      }
      return () => {};
    },
  };
  return { ctx, registeredPrompts, warnings };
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

console.log(`[verify-bot-shared-memory] node=${process.version}`);

// ── Criteria 1 & 2 + Panel API visibility ────────────────────────────────────
await test("1 & 2. Default BOT-scope aggregation, cross-session recall, staticPrefix identity & panel endpoints", async () => {
  const dir = makeTempDir("pos-1-2");
  const { ctx } = createFakeHostCtx();
  const handle = applyForTest(ctx, { dataDir: dir });
  try {
    const botX = handle.engine.createBot(
      {
        name: "架构师小鱼",
        whenText: "负责多会话系统设计与编码",
        expectedText: "结论先行，附盘面证据",
        avoidText: "绝不虚构不存在的文件",
      },
      "owner",
    );
    assert.equal(botX.ok, true);
    const botIdX = botX.data.botId;

    const fn = handle.engine.createFunction(
      {
        slug: "bot-shared-fn",
        name: "架构评审",
        summary: "核验契约与边界一致性",
        status: "published",
      },
      "owner",
    );
    assert.equal(fn.ok, true);
    handle.engine.mountBotFunction(botIdX, fn.data.functionId, "mount", "owner");

    const sessA = handle.engine.upsertSession({
      host: "dsh",
      sessionId: "host-sess-A",
      botId: botIdX,
      cwd: "I:/work/repo-a",
      title: "会话 A：架构梳理",
    });
    const sessB = handle.engine.upsertSession({
      host: "dsh",
      sessionId: "host-sess-B",
      botId: botIdX,
      cwd: "I:/work/repo-b",
      title: "会话 B：接口落地",
    });
    assert.equal(sessA.ok && sessB.ok, true);

    // Criterion 1: Session A writes memory WITHOUT passing scopeKind/scopeId -> auto-resolves to bot scope
    const writeRes = handle.engine.writeMemory({
      botId: botIdX,
      sessionUid: sessA.data.sessionUid,
      kind: "lesson",
      title: "发布前必须核验哈希指纹",
      body: "每次修改插件源码后必须重跑 build.mjs 核验 build-stamp.json 与双运行时门禁。",
      sourceRefs: [{ kind: "session", id: sessA.data.sessionUid }],
      createdByKind: "bot",
      createdById: botIdX,
    });
    assert.equal(writeRes.ok, true, `writeMemory failed: ${JSON.stringify(writeRes)}`);
    assert.equal(writeRes.data.entry.scopeKind, "bot");
    assert.equal(writeRes.data.entry.scopeId, botIdX);

    // Session B (same BOT X) recalls it with empty query AND with matching query
    const injA = handle.engine.assembleInjectContext({
      botId: botIdX,
      sessionUid: sessA.data.sessionUid,
    });
    const injB = handle.engine.assembleInjectContext({
      botId: botIdX,
      sessionUid: sessB.data.sessionUid,
    });
    const injBQuery = handle.engine.assembleInjectContext({
      botId: botIdX,
      sessionUid: sessB.data.sessionUid,
      query: "哈希指纹 门禁",
    });
    assert.equal(injA.ok && injB.ok && injBQuery.ok, true);
    assert.ok(
      injB.data.injectedMemoryIds.includes(writeRes.data.entry.entryId),
      "Session B must recall BOT X's shared memory (no query)",
    );
    assert.ok(
      injBQuery.data.injectedMemoryIds.includes(writeRes.data.entry.entryId),
      "Session B must recall BOT X's shared memory (with query)",
    );
    assert.ok(injB.data.dynamicContext.includes("发布前必须核验哈希指纹"));

    // Criterion 2: Session A and Session B have byte-for-byte identical BOT identity `staticPrefix`
    assert.equal(
      injA.data.staticPrefix,
      injB.data.staticPrefix,
      "Sessions of the same BOT must share identical staticPrefix identity block",
    );
    assert.ok(injB.data.staticPrefix.includes("架构师小鱼"));

    // Verify new panel endpoints (`GET /bots/:id/sessions` & `GET /bots/:id/memories`) + owner gate
    const sessApi = await callApi(handle.panelHandler, "GET", `/superfish/api/bots/${botIdX}/sessions`);
    assert.equal(sessApi.statusCode, 200);
    assert.equal(sessApi.json.ok, true);
    assert.equal(sessApi.json.data.length, 2);

    const memApi = await callApi(handle.panelHandler, "GET", `/superfish/api/bots/${botIdX}/memories?limit=20`);
    assert.equal(memApi.statusCode, 200);
    assert.equal(memApi.json.ok, true);
    assert.equal(memApi.json.data.length, 1);
    assert.equal(memApi.json.data[0].entryId, writeRes.data.entry.entryId);

    // Non-owner peer MUST be rejected with 403
    const deniedSess = await callApi(
      handle.panelHandler,
      "GET",
      `/superfish/api/bots/${botIdX}/sessions`,
      undefined,
      { principal: { kind: "guest" } },
    );
    const deniedMem = await callApi(
      handle.panelHandler,
      "GET",
      `/superfish/api/bots/${botIdX}/memories`,
      undefined,
      { principal: { kind: "guest" } },
    );
    assert.equal(deniedSess.statusCode, 403);
    assert.equal(deniedMem.statusCode, 403);
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── Criteria 3 & 4: Cross-BOT isolation & Session-scoped isolation ───────────
await test("3 & 4. Cross-BOT memory isolation (BOT Y sees 0 of BOT X) & session-scoped memory stays private to Session A", async () => {
  const dir = makeTempDir("neg-3-4");
  const { ctx } = createFakeHostCtx();
  const handle = applyForTest(ctx, { dataDir: dir });
  try {
    const botX = handle.engine.createBot({ name: "BOT-X" }, "owner").data;
    const botY = handle.engine.createBot({ name: "BOT-Y" }, "owner").data;
    const sessA = handle.engine.upsertSession({ host: "dsh", sessionId: "iso-A", botId: botX.botId }).data;
    const sessB = handle.engine.upsertSession({ host: "dsh", sessionId: "iso-B", botId: botX.botId }).data;
    const sessC = handle.engine.upsertSession({ host: "dsh", sessionId: "iso-C", botId: botY.botId }).data;

    // BOT X writes a BOT-shared memory
    const xBotMem = handle.engine.writeMemory({
      botId: botX.botId,
      kind: "rule",
      title: "BOTX专属加密约定",
      body: "量子风筝仅属于 BOTX 的内部共享记忆内容。",
      createdByKind: "bot",
      createdById: botX.botId,
    });
    assert.equal(xBotMem.ok, true);

    // Session A explicitly writes a session-scoped scratch memory
    const sessAMem = handle.engine.writeMemory({
      scopeKind: "session",
      scopeId: sessA.sessionUid,
      botId: botX.botId,
      kind: "episode",
      title: "会话A临时草稿",
      body: "仅会话A可见的临时草稿琥珀暗号，禁止跨到会话B。",
      createdByKind: "bot",
      createdById: botX.botId,
    });
    assert.equal(sessAMem.ok, true);
    assert.equal(sessAMem.data.entry.scopeKind, "session");
    assert.equal(sessAMem.data.entry.scopeId, sessA.sessionUid);

    // Criterion 3: Session C (BOT Y) recalls ZERO of BOT X's bot-level memories (no query & matching query)
    const injCNoQuery = handle.engine.assembleInjectContext({
      botId: botY.botId,
      sessionUid: sessC.sessionUid,
    });
    const injCQuery = handle.engine.assembleInjectContext({
      botId: botY.botId,
      sessionUid: sessC.sessionUid,
      query: "量子风筝 加密约定",
    });
    assert.equal(injCNoQuery.ok && injCQuery.ok, true);
    assert.equal(injCNoQuery.data.injectedMemoryIds.length, 0, "BOT Y must not see BOT X memory (empty query)");
    assert.equal(injCQuery.data.injectedMemoryIds.length, 0, "BOT Y must not see BOT X memory (matching query)");

    // Criterion 4: Session B (same BOT X) CANNOT recall Session A's session-scoped memory
    const injBNoQuery = handle.engine.assembleInjectContext({
      botId: botX.botId,
      sessionUid: sessB.sessionUid,
    });
    const injBQuery = handle.engine.assembleInjectContext({
      botId: botX.botId,
      sessionUid: sessB.sessionUid,
      query: "琥珀暗号 临时草稿",
    });
    assert.equal(injBNoQuery.ok && injBQuery.ok, true);
    assert.equal(
      injBNoQuery.data.injectedMemoryIds.includes(sessAMem.data.entry.entryId),
      false,
      "Session B must not recall Session A's session-scoped memory (empty query)",
    );
    assert.equal(
      injBQuery.data.injectedMemoryIds.includes(sessAMem.data.entry.entryId),
      false,
      "Session B must not recall Session A's session-scoped memory (matching query)",
    );

    // Sanity: Session A itself still sees its own session-scoped memory in full mode
    const injA = handle.engine.assembleInjectContext({
      botId: botX.botId,
      sessionUid: sessA.sessionUid,
    });
    assert.equal(injA.ok, true);
    assert.ok(injA.data.injectedMemoryIds.includes(sessAMem.data.entry.entryId));
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── Criteria 5 & 6: DB CHECK spoofing guard & MEMORY_SCOPE_UNRESOLVED ────────
await test("5 & 6. Cross-BOT spoof write rejected by DB CHECK & unresolved scope rejected with 0 rows written", async () => {
  const dir = makeTempDir("neg-5-6");
  const { ctx } = createFakeHostCtx();
  const handle = applyForTest(ctx, { dataDir: dir });
  try {
    const botX = handle.engine.createBot({ name: "BOT-X" }, "owner").data;
    const botY = handle.engine.createBot({ name: "BOT-Y" }, "owner").data;

    // Criterion 5: BOT X tries to write into BOT Y's bot-level memory -> DB CHECK rejects!
    const spoofRes = handle.engine.writeMemory({
      scopeKind: "bot",
      scopeId: botY.botId,
      botId: botX.botId,
      kind: "rule",
      title: "冒充写入企图",
      body: "试图以 BOT X 身份污染 BOT Y 的记忆域",
      createdByKind: "bot",
      createdById: botX.botId,
    });
    assert.equal(spoofRes.ok, false, "Cross-BOT spoof write MUST fail");
    assert.match(spoofRes.message, /CHECK constraint failed/i);

    const botYMems = handle.engine.listBotSharedMemories(botY.botId);
    assert.equal(botYMems.ok, true);
    assert.equal(botYMems.data.length, 0, "BOT Y must have 0 memories after blocked spoof");

    // Criterion 6: Missing botId & missing explicit scope -> MEMORY_SCOPE_UNRESOLVED + 0 rows inserted
    const beforeCount = handle.engine.listMemories({ limit: 200 }).data.length;
    const unresolvedPure = resolveMemoryScope({});
    assert.equal(unresolvedPure.ok, false);
    assert.equal(unresolvedPure.code, "MEMORY_SCOPE_UNRESOLVED");

    const unresolvedWrite = handle.engine.writeMemory({
      kind: "fact",
      title: "无主记忆",
      body: "没有 botId 也没有显式 scope 的非法写入",
      createdByKind: "worker",
      createdById: "orphan-worker",
    });
    assert.equal(unresolvedWrite.ok, false);
    assert.equal(unresolvedWrite.code, "MEMORY_SCOPE_UNRESOLVED");

    const afterCount = handle.engine.listMemories({ limit: 200 }).data.length;
    assert.equal(afterCount, beforeCount, "DB must have ZERO newly inserted rows on MEMORY_SCOPE_UNRESOLVED");
  } finally {
    handle.dispose();
    safeRm(dir);
  }
});

// ── Criteria 7, 8 & 9: systemPrompt.context modes & fail-safe degradation ────
await test("7, 8 & 9. sharedMemoryInjection 'off' (0 reg), 'bot-only' (1 reg, order=520, no project leak) & error fallback", async () => {
  // Criterion 8: default & explicit 'off' -> 0 `superfish:bot-shared` registrations (project-role order=530 is independent)
  {
    const dir = makeTempDir("cfg-off");
    const fake1 = createFakeHostCtx();
    const hDefault = applyForTest(fake1.ctx, { dataDir: dir });
    try {
      const sharedRegs = fake1.registeredPrompts.filter((p) => p.name === SHARED_MEMORY_CONTEXT_NAME);
      assert.equal(sharedRegs.length, 0, "Default config must perform 0 superfish:bot-shared registrations");
    } finally {
      hDefault.dispose();
    }

    const fake2 = createFakeHostCtx();
    const hOff = applyForTest(fake2.ctx, { dataDir: dir, sharedMemoryInjection: "off" });
    try {
      const sharedRegs = fake2.registeredPrompts.filter((p) => p.name === SHARED_MEMORY_CONTEXT_NAME);
      assert.equal(sharedRegs.length, 0, "sharedMemoryInjection='off' must perform 0 superfish:bot-shared registrations");
    } finally {
      hOff.dispose();
      safeRm(dir);
    }
  }

  // Criterion 9: 'bot-only' -> exactly 1 registration with verified DSH 0.3.0 metadata + strict bot-only content
  {
    const dir = makeTempDir("cfg-bot-only");
    const fake = createFakeHostCtx();
    const handle = applyForTest(fake.ctx, {
      dataDir: dir,
      sharedMemoryInjection: "bot-only",
      sharedMemoryMaxItems: 5,
    });
    try {
      const sharedRegs = fake.registeredPrompts.filter((p) => p.name === SHARED_MEMORY_CONTEXT_NAME);
      assert.equal(sharedRegs.length, 1, "bot-only must register exactly 1 superfish:bot-shared systemPrompt context");
      const entry = sharedRegs[0];
      assert.equal(entry.name, SHARED_MEMORY_CONTEXT_NAME);
      assert.equal(entry.name, "superfish:bot-shared");
      assert.equal(entry.order, SHARED_MEMORY_CONTEXT_ORDER);
      assert.equal(entry.order, 520);
      assert.equal(entry.required, false);
      assert.equal(entry.interpolate, false);

      const botX = handle.engine.createBot({ name: "研发主脑", whenText: "负责研发" }, "owner").data;
      const proj = handle.engine.createProject({ name: "绝密项目P", type: "code" }, "owner").data;
      const sessB = handle.engine.upsertSession({
        host: "dsh",
        sessionId: "dsh-sess-bot-only",
        botId: botX.botId,
        projectId: proj.projectId,
      }).data;

      // Write 1 BOT-level memory + 1 project-level memory (simulating MEMORY.md/project dump)
      handle.engine.writeMemory({
        botId: botX.botId,
        kind: "rule",
        title: "BOT级共享规范",
        body: "这是研发主脑的专属共享经验。",
        createdByKind: "bot",
        createdById: botX.botId,
      });
      handle.engine.writeMemory({
        scopeKind: "project",
        scopeId: proj.projectId,
        kind: "fact",
        title: "全局MEMORY倾倒哨兵",
        body: "PROJECT_GLOBAL_DUMP_SENTINEL_DO_NOT_LEAK_IN_BOT_ONLY",
        createdByKind: "human",
        createdById: "owner",
      });

      // Invoke with authentic DSH 0.3.0 AssembleContext shape `{ session: { id } }`
      const injected = entry.text({ session: { id: "dsh-sess-bot-only" } });
      assert.ok(injected.length > 0, "bot-only prompt text must be non-empty");
      assert.ok(injected.includes("研发主脑"), "Must include BOT identity");
      assert.ok(injected.includes("BOT级共享规范"), "Must include BOT X shared memory");
      assert.equal(
        injected.includes("PROJECT_GLOBAL_DUMP_SENTINEL_DO_NOT_LEAK_IN_BOT_ONLY"),
        false,
        "bot-only MUST NOT leak project/global memories",
      );
      assert.equal(
        injected.includes("绝密项目P"),
        false,
        "bot-only MUST NOT inject project goal/header block",
      );

      // Criterion 7a: Normal unbound host session returns "" silently with 0 logger.warn (Plan §5 P1)
      const warnCountBefore = fake.warnings.length;
      const missingOut = entry.text({ session: { id: "nonexistent-session-999" } });
      assert.equal(missingOut, "");
      assert.equal(fake.warnings.length, warnCountBefore, "Normal unbound session must stay quiet (0 logger.warn)");

      // Missing host session id in AssembleContext still degrades cleanly with logger.warn >= 1
      const warnBeforeMissingId = fake.warnings.length;
      const noIdOut = entry.text({});
      assert.equal(noIdOut, "");
      assert.ok(fake.warnings.length > warnBeforeMissingId, "Missing sessionId must record a logger.warn");

      // Sanity: ensure session uid binding was used cleanly
      assert.ok(sessB.sessionUid.length > 0);
    } finally {
      handle.dispose();
      safeRm(dir);
    }
  }

  // Criterion 7b: assembleInjectContext returning null / error / throwing -> returns "" without crashing + logger.warn
  {
    const fake = createFakeHostCtx();
    const brokenEngine = {
      getSessionByHostId() {
        return {
          ok: true,
          data: {
            sessionUid: "sess_broken",
            botId: "bot_broken",
            projectId: null,
          },
          effects: [],
        };
      },
      assembleInjectContext() {
        return { ok: true, data: null, effects: [] };
      },
    };
    const dispose = installSharedMemoryContext({
      ctx: fake.ctx,
      engine: brokenEngine,
      mode: "bot-only",
      logger: fake.ctx.logger,
    });
    try {
      assert.equal(fake.registeredPrompts.length, 1);
      const out1 = fake.registeredPrompts[0].text({ session: { id: "broken-1" } });
      assert.equal(out1, "", "Null bundle must degrade to empty string");
      assert.ok(fake.warnings.length >= 1, "Null bundle must emit logger.warn");
    } finally {
      dispose();
    }

    // Also test thrown exception inside engine
    const fakeThrow = createFakeHostCtx();
    const throwingEngine = {
      getSessionByHostId() {
        throw new Error("SIMULATED_DB_BUSY");
      },
      assembleInjectContext() {
        throw new Error("SIMULATED_FAIL");
      },
    };
    const disposeThrow = installSharedMemoryContext({
      ctx: fakeThrow.ctx,
      engine: throwingEngine,
      mode: "full",
      logger: fakeThrow.ctx.logger,
    });
    try {
      const out2 = fakeThrow.registeredPrompts[0].text({ session: { id: "broken-2" } });
      assert.equal(out2, "", "Thrown exception must never crash prompt assembly");
      assert.ok(fakeThrow.warnings.some((w) => w.includes("SIMULATED_DB_BUSY")));
    } finally {
      disposeThrow();
    }
  }
});

// ── Criterion 10: Concurrent/duplicate append-only write dedup + Prod v2->v3 rehearsal
await test("10. Concurrent same-BOT duplicate writes dedup to 1 row (bypassing sf_bot_writers) & prod memory.sqlite v2->v3 rehearsal", async () => {
  // 10a. Append-only dedup + uq_mem_entries_dedup + independence from sf_bot_writers
  const dir = makeTempDir("dedup-10");
  const { ctx } = createFakeHostCtx();
  const handle = applyForTest(ctx, { dataDir: dir });
  try {
    const botX = handle.engine.createBot({ name: "并行协作BOT" }, "owner").data;
    const sessA = handle.engine.upsertSession({ host: "dsh", sessionId: "par-A", botId: botX.botId }).data;
    const sessB = handle.engine.upsertSession({ host: "dsh", sessionId: "par-B", botId: botX.botId }).data;

    // Session A acquires sf_bot_writers (protects persona/functions, NOT memory!)
    const lockRes = handle.engine.acquireBotWriter(botX.botId, sessA.sessionUid);
    assert.equal(lockRes.ok, true);

    // Session B (NOT writer holder!) writes memory first -> MUST SUCCEED (no writer lock check)
    const w1 = handle.engine.writeMemory({
      botId: botX.botId,
      sessionUid: sessB.sessionUid,
      kind: "fact",
      title: "并行并发幂等记忆",
      body: "同一 BOT 的两会话并发写入相同正文必须收敛为唯一一条 active 记录。",
      createdByKind: "bot",
      createdById: botX.botId,
    });
    // Session A writes identical content_hash -> MUST deduplicate cleanly
    const w2 = handle.engine.writeMemory({
      botId: botX.botId,
      sessionUid: sessA.sessionUid,
      kind: "fact",
      title: "并行并发幂等记忆",
      body: "同一 BOT 的两会话并发写入相同正文必须收敛为唯一一条 active 记录。",
      createdByKind: "bot",
      createdById: botX.botId,
    });
    assert.equal(w1.ok && w2.ok, true);
    assert.equal(w1.data.deduplicated, false);
    assert.equal(w2.data.deduplicated, true);
    assert.equal(w1.data.entry.entryId, w2.data.entry.entryId);

    const sharedList = handle.engine.listBotSharedMemories(botX.botId);
    assert.equal(sharedList.ok, true);
    assert.equal(sharedList.data.length, 1, "mem_entries must contain strictly 1 active row");

    // Verify DB-level UNIQUE index `uq_mem_entries_dedup` actually blocks raw duplicate active INSERT
    const memDb = openSqlite(join(dir, "memory.sqlite"));
    try {
      const idx = memDb
        .prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND name='uq_mem_entries_dedup'")
        .get();
      assert.ok(idx, "uq_mem_entries_dedup index must exist in memory.sqlite");
      assert.throws(
        () => {
          memDb
            .prepare(
              `INSERT INTO mem_entries
               (entry_id, scope_kind, scope_id, kind, title, body, body_format, tags_json, source_refs_json,
                trust, visibility, ai_visible, status, content_hash, confidence, decay_class,
                created_by_kind, created_by_id, created_at, updated_at, origin, trace_id)
               VALUES ('mem_raw_dup', 'bot', ?, 'fact', '并行并发幂等记忆', 'dup', 'md', '[]', '[]',
                       'trusted', 'scope', 1, 'active', ?, 0.7, 'slow', 'bot', ?, '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z', 'bot', 'trace_raw')`,
            )
            .run(botX.botId, w1.data.entry.contentHash, botX.botId);
        },
        /UNIQUE constraint failed/i,
        "Raw duplicate active INSERT must be blocked by uq_mem_entries_dedup",
      );
    } finally {
      memDb.close();
    }
  } finally {
    handle.dispose();
    safeRm(dir);
  }

  // 10b. Isolated `os.tmpdir()` copy of real production `memory.sqlite` -> Memory v3 upgrade rehearsal
  const prodDir = resolveProdDataDir();
  const prodControl = join(prodDir, "control.sqlite");
  const prodMemory = join(prodDir, "memory.sqlite");
  if (existsSync(prodControl) && existsSync(prodMemory)) {
    // A live host legitimately appends to its SQLite WAL files while the user
    // works (adopting/rejecting memories, session events, AI workers). Those
    // -wal files cannot be part of a byte-for-byte "test left prod untouched"
    // assertion while the host's exclusive lock is present; the isolated copy
    // and migration still run exclusively on temp files. Main DB files stay
    // guarded, and when no live host lock exists all four files stay guarded.
    const liveHostLock = existsSync(join(prodDir, ".superfish.lock"));
    const watchFiles = [
      prodControl,
      ...(liveHostLock ? [] : [`${prodControl}-wal`]),
      prodMemory,
      ...(liveHostLock ? [] : [`${prodMemory}-wal`]),
    ];
    const beforeProd = watchFiles.map((p) => [p, snapFile(p)]);

    const copyDir = makeTempDir("prod-mem-v3");
    let st = null;
    try {
      copyFileSync(prodControl, join(copyDir, "control.sqlite"));
      if (existsSync(`${prodControl}-wal`)) {
        copyFileSync(`${prodControl}-wal`, join(copyDir, "control.sqlite-wal"));
      }
      copyFileSync(prodMemory, join(copyDir, "memory.sqlite"));
      if (existsSync(`${prodMemory}-wal`)) {
        copyFileSync(`${prodMemory}-wal`, join(copyDir, "memory.sqlite-wal"));
      }

      // Count pre-migration memories on the isolated copy (NEVER touch prod!)
      const preDb = openSqlite(join(copyDir, "memory.sqlite"), { readOnly: true });
      let preCount = 0;
      try {
        preCount = Number(preDb.prepare("SELECT count(*) AS n FROM mem_entries").get()?.n ?? 0);
      } finally {
        preDb.close();
      }
      assert.ok(preCount >= 572, `Expected >= 572 pre-migration prod memories, got ${preCount}`);

      // Open copy via SqliteStorage -> triggers Memory v2->v3 migration
      st = SqliteStorage.open({ dataDir: copyDir });
      const health = st.getMigrationHealth();
      assert.equal(health.memory.ok, true, `Memory v3 health failed: ${JSON.stringify(health.memory)}`);
      assert.ok(health.memory.version >= 3, `Migrated prod copy memory.sqlite must be >= v3, got ${health.memory.version}`);

      const uqIdx = st.memoryDb
        .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='uq_mem_entries_dedup'")
        .get();
      assert.ok(uqIdx, "Migrated prod copy must contain uq_mem_entries_dedup");

      const memFk = st.memoryDb.prepare("PRAGMA foreign_key_check").all();
      assert.equal(memFk.length, 0, `memory.sqlite foreign_key_check non-empty: ${JSON.stringify(memFk)}`);

      const memInt = st.memoryDb.prepare("PRAGMA integrity_check").get();
      assert.equal(Object.values(memInt ?? {})[0], "ok", "memory.sqlite integrity_check must be ok");

      const postCount = Number(st.memoryDb.prepare("SELECT count(*) AS n FROM mem_entries").get()?.n ?? 0);
      assert.equal(postCount, preCount, `Zero memory loss required: before=${preCount}, after=${postCount}`);

      console.log(
        `    ↳ prod memory.sqlite v3 sandbox rehearsal: version=3, rows=${postCount}/${preCount}, uq_mem_entries_dedup=present, fk=0, integrity=ok`,
      );
    } finally {
      try {
        st?.close();
      } catch {
        /* ignore */
      }
      safeRm(copyDir);
    }

    // Prove production directory main files are untouched byte-for-byte (and WAL
    // too when no live host can legitimately advance it).
    for (const [p, before] of beforeProd) {
      assert.deepEqual(snapFile(p), before, `Production file must remain untouched: ${p}`);
    }
  } else {
    console.log(`    ↳ prod data dir not found at ${prodDir}, skipping prod-copy memory v3 rehearsal`);
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-bot-shared-memory] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
