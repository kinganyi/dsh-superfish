#!/usr/bin/env node
/**
 * SuperFish 3.0 WP7 verification entry — SEC-T09 (P0-10).
 *
 * "职能发布强校验 / ctx.skills 按伙伴挂载过滤 / 人设进入 KV-Cache 稳定前缀"
 *
 * Standalone run:
 *   node scripts/verify-3.0-bot-provisioning.mjs [--json]
 * Mutation self-proof (each mutation must turn its assertions red; baseline must stay green):
 *   node scripts/verify-3.0-bot-provisioning.mjs --self-test [--json]
 *
 * Also exports `runSecT09(options)` for the P0 security aggregate entry
 * (`verify-3.0-p0-security.mjs`) — importing this file never executes the CLI main.
 *
 * Design notes:
 *  - Works against a throw-away SQLite database created under os.tmpdir() (+ fs.mkdtempSync).
 *    The schema is built by the project's own migrator (`ensureMigrations`) from all formal
 *    `src/storage/migrations/control/*.sql` (+ memory) files in filename order, so the test
 *    DB matches production's ledger + `PRAGMA user_version` handling.
 *  - Modules are imported from the project's TypeScript sources via Node's built-in type
 *    stripping (works on the system Node and the Electron-bundled Node), so the script exercises
 *    the same code as the plugin without requiring a built `lib/` bundle.
 *  - No network, no real model calls, no writes outside the temp directory.
 */
import assert from "node:assert/strict";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_PROJECT_ROOT = resolve(dirname(SCRIPT_PATH), "..");
export const SEC_T09_CASE_ID = "SEC-T09";

const PROVIDER_NAME = "superfish-functions";
const PERSONA_A = "你是伙伴甲，擅长需求梳理。后面是更多说明文字。";
const PERSONA_B = "你是伙伴乙，专注代码评审。";
const PERSONA_FLAGSHIP = "你是旗舰伙伴，负责整体统筹。";
const PERSONA_LONG = `你是长人设伙伴。${"详细说明".repeat(220)}TAIL_SENTINEL_LONG`;
const PERSONA_LONG_TAIL = "TAIL_SENTINEL_LONG";

function safeRemove(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  } catch {
    /* best effort temporary cleanup */
  }
}

function errorText(err) {
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

function captureThrow(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err;
  }
}

function sortedNames(candidates) {
  return candidates.map((c) => String(c.name)).sort();
}

function freshAbortSignal() {
  return new AbortController().signal;
}

/** Loads the real (possibly sandbox-mutated) project modules from `projectRoot`. */
async function loadProjectModules(projectRoot) {
  const imp = (rel) => import(pathToFileURL(join(projectRoot, rel)).href);
  const [
    sqlite,
    migrator,
    m2,
    versionedFileStore,
    skillFilter,
    skillsProvider,
    vaultPush,
    contextInjection,
  ] = await Promise.all([
    imp("src/storage/sqlite-engine.ts"),
    imp("src/storage/migrator.ts"),
    imp("src/storage/m2-bots-functions-store.ts"),
    imp("src/storage/versioned-file-store.ts"),
    imp("src/app/bot-skill-filter.ts"),
    imp("src/host/skills-provider.ts"),
    imp("src/domain/vault-push.ts"),
    imp("src/storage/m3-context-injection-store.ts"),
  ]);
  return {
    openSqlite: sqlite.openSqlite,
    ensureMigrations: migrator.ensureMigrations,
    M2BotsFunctionsStore: m2.M2BotsFunctionsStore,
    FunctionNotPublishedError: m2.FunctionNotPublishedError,
    FUNCTION_NOT_PUBLISHED_CODE: m2.FUNCTION_NOT_PUBLISHED_CODE,
    FUNCTION_NOT_PUBLISHED: m2.FUNCTION_NOT_PUBLISHED,
    VersionedFileStore: versionedFileStore.VersionedFileStore,
    createBotSkillFilter: skillFilter.createBotSkillFilter,
    createSqliteBotSkillReadPort: skillFilter.createSqliteBotSkillReadPort,
    extractHostSessionIdFromSkillOptions: skillFilter.extractHostSessionIdFromSkillOptions,
    isEffectiveSkillMount: skillFilter.isEffectiveSkillMount,
    computeMountVersion: skillFilter.computeMountVersion,
    buildSkillCacheKey: skillFilter.buildSkillCacheKey,
    installSuperfishSkillsProvider: skillsProvider.installSuperfishSkillsProvider,
    SUPERFISH_SKILL_PROVIDER_NAME: skillsProvider.SUPERFISH_SKILL_PROVIDER_NAME,
    buildKvCacheSafePrompt: vaultPush.buildKvCacheSafePrompt,
    normalizePersonaExcerpt: vaultPush.normalizePersonaExcerpt,
    PERSONA_EXCERPT_MAX_CHARS: vaultPush.PERSONA_EXCERPT_MAX_CHARS,
    ContextInjectionStore: contextInjection.ContextInjectionStore,
  };
}

/**
 * SEC-T09 runner.
 * @param {object} [options]
 * @param {string} [options.projectRoot] Source tree to test (default: this repo).
 * @param {string} [options.sandboxDir] Optional parent directory for temp databases (default: os.tmpdir()).
 * @returns {Promise<{caseId: string, status: "pass"|"fail", details: object, assertions: Array<object>, failures: Array<object>}>}
 */
export async function runSecT09(options = {}) {
  const startedAt = Date.now();
  const projectRoot = resolve(
    typeof options.projectRoot === "string" && options.projectRoot.trim().length > 0
      ? options.projectRoot
      : DEFAULT_PROJECT_ROOT,
  );
  const sandboxParent =
    typeof options.sandboxDir === "string" && options.sandboxDir.trim().length > 0
      ? resolve(options.sandboxDir)
      : tmpdir();
  mkdirSync(sandboxParent, { recursive: true });
  const workRoot = mkdtempSync(join(sandboxParent, "sf-sec-t09-"));

  const assertions = [];
  const failures = [];
  const details = {
    caseId: SEC_T09_CASE_ID,
    projectRoot,
    runtime: process.version,
    platform: process.platform,
    sourceMode: "typescript-strip-types",
    startedAt: new Date(startedAt).toISOString(),
  };

  let controlDb = null;
  let memoryDb = null;

  async function check(id, group, description, fn) {
    try {
      await fn();
      assertions.push({ id, group, description, status: "pass" });
    } catch (err) {
      const message = errorText(err);
      assertions.push({ id, group, description, status: "fail", error: message });
      failures.push({ id, group, description, error: message });
    }
  }

  try {
    const mods = await loadProjectModules(projectRoot);
    const {
      openSqlite,
      ensureMigrations,
      M2BotsFunctionsStore,
      FunctionNotPublishedError,
      FUNCTION_NOT_PUBLISHED_CODE,
      FUNCTION_NOT_PUBLISHED,
      VersionedFileStore,
      createBotSkillFilter,
      createSqliteBotSkillReadPort,
      extractHostSessionIdFromSkillOptions,
      isEffectiveSkillMount,
      computeMountVersion,
      buildSkillCacheKey,
      installSuperfishSkillsProvider,
      SUPERFISH_SKILL_PROVIDER_NAME,
      buildKvCacheSafePrompt,
      normalizePersonaExcerpt,
      PERSONA_EXCERPT_MAX_CHARS,
      ContextInjectionStore,
    } = mods;

    // ── 1. Throw-away DBs from ALL formal migrations (filename order, real ledger + user_version)
    controlDb = openSqlite(join(workRoot, "control.sqlite"));
    memoryDb = openSqlite(join(workRoot, "memory.sqlite"));
    const controlMig = ensureMigrations(controlDb, "control");
    const memoryMig = ensureMigrations(memoryDb, "memory");
    const controlSqlFiles = readdirSync(join(projectRoot, "src", "storage", "migrations", "control"))
      .filter((f) => /^\d+_.+\.sql$/.test(f))
      .sort();
    details.controlMigrationFiles = controlSqlFiles.length;
    details.controlMigrationsApplied = Number(controlMig.applied ?? 0);
    details.memoryMigrationsApplied = Number(memoryMig.applied ?? 0);
    details.controlSchemaVersion = Number(
      controlDb.prepare("PRAGMA user_version").get()?.user_version ?? 0,
    );
    details.controlLedgerRows = Number(
      controlDb.prepare("SELECT count(*) AS n FROM sf_migrations").get()?.n ?? 0,
    );

    const files = new VersionedFileStore(workRoot);
    const store = new M2BotsFunctionsStore(controlDb, files);
    const now = new Date().toISOString();

    // ── 2. Seed partners / functions / sessions / mounts
    const flagship = store.createBot({ name: "旗舰伙伴", promptContent: PERSONA_FLAGSHIP }, "owner");
    store.setFlagshipBot(flagship.botId);
    const botA = store.createBot({ name: "伙伴甲", promptContent: PERSONA_A }, "owner");
    const botB = store.createBot({ name: "伙伴乙", promptContent: PERSONA_B }, "owner");
    const botEmpty = store.createBot({ name: "空挂载伙伴", promptContent: "你是空挂载伙伴。" }, "owner");
    const botLong = store.createBot({ name: "长人设伙伴", promptContent: PERSONA_LONG }, "owner");

    const mk = (slug, status = "published") =>
      store.createFunction(
        {
          slug,
          name: `职能-${slug}`,
          summary: `摘要-${slug}`,
          level: "L2",
          status,
          body: `# ${slug}\n正文-${slug}`,
        },
        "owner",
      );
    const F1 = mk("fn-one");
    const F2 = mk("fn-two");
    const F3 = mk("fn-draft", "draft");
    const F4 = mk("fn-rev-draft");
    const F5 = mk("fn-legacy", "review");
    const F6 = mk("fn-flagship");
    // F4: the function row says published, but its CURRENT revision is not published.
    controlDb
      .prepare("UPDATE sf_function_revisions SET status = 'draft' WHERE revision_id = ?")
      .run(F4.currentRevisionId);

    // Published mounts through the guarded write path.
    assert.equal(store.mountBotFunction(botA.botId, F1.functionId, "A 挂 F1", "owner"), true);
    assert.equal(store.mountBotFunction(botB.botId, F2.functionId, "B 挂 F2", "owner"), true);
    assert.equal(store.mountBotFunction(flagship.botId, F6.functionId, "旗舰挂 F6", "owner"), true);
    // Historical non-published mount (simulating rows written before the hard guard existed).
    controlDb
      .prepare(
        "INSERT INTO sf_bot_functions (bot_id, function_id, mounted_at, mounted_by, note) VALUES (?, ?, ?, 'legacy', 'historical review mount')",
      )
      .run(botA.botId, F5.functionId, "2026-01-01T00:00:00.000Z");

    const insertSession = controlDb.prepare(
      "INSERT INTO sf_sessions (session_uid, host, session_id, bot_id, status, opened_at) VALUES (?, ?, ?, ?, 'active', ?)",
    );
    insertSession.run("su-a", "dsh", "sess-a", botA.botId, now);
    insertSession.run("su-b", "dsh", "sess-b", botB.botId, now);
    insertSession.run("su-empty", "dsh", "sess-empty", botEmpty.botId, now);
    insertSession.run("su-sub-a", "subagent", "sess-sub-a", botA.botId, now);

    // ── 3. Engine-like view over the real store (the provider only needs these read methods)
    const engineView = {
      listPublishedFunctionsForSkills: () => ({ ok: true, data: store.listPublishedFunctionsDetailed() }),
      getFunctionDetail: (key) => {
        const detail = store.getFunctionDetail(key);
        return detail
          ? { ok: true, data: detail }
          : { ok: false, code: "FUNCTION_NOT_FOUND", message: `Function not found: ${String(key)}` };
      },
      getBotDetail: (botId) => {
        const detail = store.getBotDetail(botId);
        return detail
          ? { ok: true, data: detail }
          : { ok: false, code: "BOT_NOT_FOUND", message: `BOT not found: ${String(botId)}` };
      },
      listBots: () => ({ ok: true, data: store.listBots() }),
      getSessionByHostId: (host, hostSessionId) => {
        const row = controlDb
          .prepare("SELECT bot_id FROM sf_sessions WHERE host = ? AND session_id = ?")
          .get(host, hostSessionId);
        return { ok: true, data: row ? { botId: String(row.bot_id) } : null };
      },
    };

    function installCapturedProvider(extraDeps = {}) {
      let captured = null;
      const ctx = {
        skills: {
          registerProvider(create) {
            captured = create({ signal: freshAbortSignal(), invalidate() {} });
            return () => {};
          },
        },
      };
      const outbox = { on() { return () => {}; } };
      installSuperfishSkillsProvider({ ctx, engine: engineView, outbox, ...extraDeps });
      if (!captured) throw new Error("SuperFish skills provider was not registered");
      return captured;
    }
    const provider = installCapturedProvider({ controlDb });
    const enginePortProvider = installCapturedProvider();

    // ── 4. A. Per-partner ctx.skills isolation (list + get)
    await check("filter:extract-session-id", "filter-boundary", "SkillViewOptions scope 会话身份提取（scope.session.id / scope.id，臆造字段忽略）", () => {
      assert.equal(extractHostSessionIdFromSkillOptions({ scope: { id: "root-1" } }), "root-1");
      assert.equal(extractHostSessionIdFromSkillOptions({ scope: { session: { id: " deep-1 " } } }), "deep-1");
      assert.equal(extractHostSessionIdFromSkillOptions({ sessionId: "invented-field" }), null);
      assert.equal(extractHostSessionIdFromSkillOptions({ scope: { sessionId: "invented-field" } }), null);
      assert.equal(extractHostSessionIdFromSkillOptions({}), null);
      assert.equal(extractHostSessionIdFromSkillOptions(null), null);
    });

    await check("filter:effective-mount", "filter-boundary", "生效挂载 = 职能 published 且当前修订 published", () => {
      assert.equal(isEffectiveSkillMount({ functionStatus: "published", revisionStatus: "published" }), true);
      assert.equal(isEffectiveSkillMount({ functionStatus: "published", revisionStatus: "draft" }), false);
      assert.equal(isEffectiveSkillMount({ functionStatus: "draft", revisionStatus: "published" }), false);
      assert.equal(isEffectiveSkillMount({ functionStatus: "review", revisionStatus: null }), false);
    });

    await check("filter:mount-version-cache-key", "filter-boundary", "挂载指纹确定且缓存键 = botId + mountVersion（跨伙伴不共享）", () => {
      const row = {
        functionId: "fn-x",
        slug: "fn-x",
        functionStatus: "published",
        currentRevisionId: "rev-x1",
        revisionStatus: "published",
        revision: 1,
      };
      const v1 = computeMountVersion([row]);
      const v1Again = computeMountVersion([{ ...row }]);
      assert.equal(v1, v1Again);
      assert.match(v1, /^[0-9a-f]{16}$/);
      assert.notEqual(v1, computeMountVersion([row, { ...row, functionId: "fn-y", slug: "fn-y" }]));
      assert.notEqual(v1, computeMountVersion([{ ...row, revisionStatus: "draft" }]));
      assert.notEqual(buildSkillCacheKey("bot-a", v1), buildSkillCacheKey("bot-b", v1));
      assert.notEqual(buildSkillCacheKey("bot-a", v1), buildSkillCacheKey("bot-a", "other"));
    });

    await check("filter:unbound-flagship-only", "filter-boundary", "未知/空白会话只回退旗舰默认挂载，空挂载伙伴不泄露全站", () => {
      const filter = createBotSkillFilter({ port: createSqliteBotSkillReadPort(controlDb) });
      const unknown = filter.allowanceForSession("sess-unknown");
      assert.equal(unknown.botId, flagship.botId);
      assert.equal(unknown.resolution, "flagship_fallback");
      assert.deepEqual([...unknown.allowedSlugs], ["fn-flagship"]);
      const empty = filter.allowanceForSession(null);
      assert.equal(empty.botId, flagship.botId);
      assert.deepEqual([...empty.allowedSlugs], ["fn-flagship"]);
      const boundEmpty = filter.allowanceForSession("sess-empty");
      assert.equal(boundEmpty.botId, botEmpty.botId);
      assert.deepEqual([...boundEmpty.allowedFunctionIds], []);
    });

    await check("filter:no-flagship-empty", "filter-boundary", "查不到旗舰配置时保守返回空集合（不全局串味）", async () => {
      const noFlagshipFilter = createBotSkillFilter({
        port: {
          lookupSessionBotId: () => null,
          lookupFlagshipBotId: () => null,
          lookupBot: () => null,
          listActiveMounts: () => [],
        },
      });
      const none = await noFlagshipFilter.allowanceForOptions({ scope: { id: "sess-any" } });
      assert.equal(none.botId, null);
      assert.equal(none.resolution, "none");
      assert.deepEqual([...none.allowedFunctionIds], []);
      assert.deepEqual([...none.allowedSlugs], []);
    });

    const scopeA = { scope: { id: "sess-a" } };
    const scopeB = { scope: { session: { id: "sess-b" } } };
    const listA = await provider.list(scopeA);
    const listB = await provider.list(scopeB);

    await check("list:A-only-F1", "skills-list-isolation", "伙伴 A 只见已挂载的 F1（不见 F2 / 旗舰 F6 / 未发布或历史挂载）", () => {
      assert.deepEqual(sortedNames(listA), ["fn-one"]);
      assert.equal(listA.length, 1);
    });
    await check("list:B-only-F2", "skills-list-isolation", "伙伴 B 只见已挂载的 F2（不见 F1）", () => {
      assert.deepEqual(sortedNames(listB), ["fn-two"]);
      assert.equal(listB.length, 1);
    });
    await check("list:subagent-session-host", "skills-list-isolation", "subagent 宿主会话同样按 session_id 绑定到对应 BOT", async () => {
      const listSub = await provider.list({ scope: { id: "sess-sub-a" } });
      assert.deepEqual(sortedNames(listSub), ["fn-one"]);
    });
    await check("list:unbound-flagship-only", "skills-list-isolation", "未绑定/无 scope 的普通会话仅返回旗舰默认挂载", async () => {
      assert.deepEqual(sortedNames(await provider.list()), ["fn-flagship"]);
      assert.deepEqual(sortedNames(await provider.list({ scope: { id: "sess-unknown" } })), ["fn-flagship"]);
    });
    await check("list:empty-partner-no-leak", "skills-list-isolation", "已绑定但零挂载的伙伴返回空列表（绝不退化成全站 published）", async () => {
      assert.deepEqual(sortedNames(await provider.list({ scope: { id: "sess-empty" } })), []);
    });
    await check("list:metadata-cache-partition", "skills-list-isolation", "候选 metadata 带 botId + mountVersion + cacheKey，A/B 互不相同", () => {
      const metaA = listA[0]?.metadata ?? {};
      const metaB = listB[0]?.metadata ?? {};
      assert.equal(metaA.botId, botA.botId);
      assert.equal(metaB.botId, botB.botId);
      assert.equal(typeof metaA.mountVersion, "string");
      assert.match(String(metaA.mountVersion), /^[0-9a-f]{16}$/);
      assert.notEqual(metaA.mountVersion, metaB.mountVersion);
      assert.notEqual(metaA.cacheKey, metaB.cacheKey);
      assert.equal(String(metaA.cacheKey).includes(botA.botId), true);
      assert.equal(String(metaB.cacheKey).includes(botA.botId), false);
    });
    await check("list:engine-port-parity", "skills-list-isolation", "无 controlDb 的引擎只读端口路径与 SQLite 端口结果一致（不全局串味）", async () => {
      assert.deepEqual(sortedNames(await enginePortProvider.list(scopeA)), ["fn-one"]);
      assert.deepEqual(sortedNames(await enginePortProvider.list(scopeB)), ["fn-two"]);
      assert.deepEqual(sortedNames(await enginePortProvider.list()), ["fn-flagship"]);
      assert.deepEqual(sortedNames(await enginePortProvider.list({ scope: { id: "sess-empty" } })), []);
    });

    const candA = listA[0];
    const candB = listB[0];

    await check("get:A-loads-mounted-F1", "skills-get-isolation", "伙伴 A 能加载自己挂载的 F1 正文", async () => {
      assert.ok(candA);
      const def = await provider.get(candA, scopeA);
      assert.ok(def, "A get(F1) must return the definition");
      assert.equal(def.name, "fn-one");
      assert.equal(def.provider, SUPERFISH_SKILL_PROVIDER_NAME);
      assert.equal(String(def.content).includes("正文-fn-one"), true);
      assert.equal(def.metadata?.botId, botA.botId);
    });
    await check("get:B-loads-mounted-F2", "skills-get-isolation", "伙伴 B 能加载自己挂载的 F2 正文", async () => {
      assert.ok(candB);
      const def = await provider.get(candB, scopeB);
      assert.ok(def, "B get(F2) must return the definition");
      assert.equal(def.name, "fn-two");
      assert.equal(String(def.content).includes("正文-fn-two"), true);
    });
    await check("get:cross-partner-refused", "skills-get-isolation", "B 直接点名加载 F1 被拒，A 直接点名加载 F2 被拒", async () => {
      assert.equal(await provider.get(candA, scopeB), undefined);
      assert.equal(await provider.get(candB, scopeA), undefined);
    });
    await check("get:forged-locator-refused", "skills-get-isolation", "伪造 locator / name 指向其他伙伴或未挂载职能均被拒", async () => {
      const forgedF2 = { ...candA, name: "fn-two", locator: { functionId: F2.functionId } };
      const forgedF6 = { ...candA, name: "fn-flagship", locator: { functionId: F6.functionId } };
      assert.equal(await provider.get(forgedF2, scopeA), undefined);
      assert.equal(await provider.get(forgedF6, scopeA), undefined);
    });
    await check("get:unpublished-refused", "skills-get-isolation", "未发布职能（draft / review / 当前修订未发布 / 历史挂载）不可加载", async () => {
      for (const fnRow of [F3, F4, F5]) {
        const forged = { ...candA, name: fnRow.slug, locator: { functionId: fnRow.functionId } };
        assert.equal(await provider.get(forged, scopeA), undefined, `${fnRow.slug} must not load`);
      }
    });
    await check("get:unbound-flagship-only", "skills-get-isolation", "未绑定会话只能加载旗舰挂载的 F6，不能加载 A 的 F1", async () => {
      assert.equal(await provider.get(candA, {}), undefined);
      const f6Cand = { ...candA, name: "fn-flagship", locator: { functionId: F6.functionId } };
      const def = await provider.get(f6Cand, { scope: { id: "sess-unknown" } });
      assert.ok(def, "unknown session must fall back to the flagship mount F6");
      assert.equal(def.name, "fn-flagship");
    });

    // ── 5. B. Mount write path hard guard (FUNCTION_NOT_PUBLISHED)
    const activeMountCount = (botId, functionId) =>
      Number(
        controlDb
          .prepare(
            "SELECT count(*) AS n FROM sf_bot_functions WHERE bot_id = ? AND function_id = ? AND unmounted_at IS NULL",
          )
          .get(botId, functionId)?.n ?? 0,
      );

    await check("mount:draft-rejected", "mount-published-guard", "挂载 draft 职能抛 FUNCTION_NOT_PUBLISHED，且不新增挂载行", () => {
      assert.equal(FUNCTION_NOT_PUBLISHED, "FUNCTION_NOT_PUBLISHED");
      assert.equal(FUNCTION_NOT_PUBLISHED_CODE, "FUNCTION_NOT_PUBLISHED");
      const before = activeMountCount(botA.botId, F3.functionId);
      const err = captureThrow(() =>
        store.mountBotFunction(botA.botId, F3.functionId, "draft attempt", "owner"),
      );
      assert.ok(err instanceof FunctionNotPublishedError, "expected FunctionNotPublishedError");
      assert.equal(err.code, FUNCTION_NOT_PUBLISHED_CODE);
      assert.equal(err.functionStatus, "draft");
      assert.equal(activeMountCount(botA.botId, F3.functionId), before);
      assert.equal(before, 0);
    });
    await check("mount:unpublished-revision-rejected", "mount-published-guard", "职能 published 但当前修订非 published 也抛 FUNCTION_NOT_PUBLISHED", () => {
      const err = captureThrow(() =>
        store.mountBotFunction(botA.botId, F4.functionId, "revision-draft attempt", "owner"),
      );
      assert.ok(err instanceof FunctionNotPublishedError, "expected FunctionNotPublishedError for unpublished revision");
      assert.equal(err.code, FUNCTION_NOT_PUBLISHED_CODE);
      assert.equal(err.revisionStatus, "draft");
      assert.equal(activeMountCount(botA.botId, F4.functionId), 0);
    });
    await check("mount:published-accepted-idempotent", "mount-published-guard", "published 职能可挂载；重复挂载幂等且不产生重复行", () => {
      assert.equal(store.mountBotFunction(botA.botId, F1.functionId, "re-mount", "owner"), true);
      assert.equal(activeMountCount(botA.botId, F1.functionId), 1);
    });
    await check("mount:forged-actor-suffix-cannot-bypass", "mount-published-guard", "仅传 actor=factory-preset 无法绕过（豁免须同时满足出厂引导的持久化行证据）", () => {
      const err = captureThrow(() =>
        store.mountBotFunction(botA.botId, F3.functionId, "forged bootstrap", "factory-preset"),
      );
      assert.ok(err instanceof FunctionNotPublishedError, "expected FunctionNotPublishedError");
      assert.equal(err.code, FUNCTION_NOT_PUBLISHED_CODE);
      assert.equal(activeMountCount(botA.botId, F3.functionId), 0);
    });
    await check("mount:missing-entities-false", "mount-published-guard", "不存在的 BOT / 职能仍返回 false（兼容既有语义）", () => {
      assert.equal(store.mountBotFunction("bot-missing", F1.functionId, "x", "owner"), false);
      assert.equal(store.mountBotFunction(botA.botId, "fn-missing", "x", "owner"), false);
    });
    await check("mount:legacy-rows-kept-with-status-view", "mount-published-guard", "历史非 published 挂载保留不删，挂载列表视图带 status 供 UI 标注", () => {
      assert.equal(activeMountCount(botA.botId, F5.functionId), 1);
      const detail = store.getBotDetail(botA.botId);
      const legacy = detail.mountedFunctions.find((m) => m.functionId === F5.functionId);
      assert.ok(legacy, "legacy review mount must stay in getBotDetail view");
      assert.equal(legacy.status, "review");
      assert.equal(legacy.slug, "fn-legacy");
      const published = detail.mountedFunctions.find((m) => m.functionId === F1.functionId);
      assert.equal(published.status, "published");
      const listed = store.listBots().find((b) => b.botId === botA.botId);
      const legacyListed = listed.mountedFunctions.find((m) => m.functionId === F5.functionId);
      assert.ok(legacyListed);
      assert.equal(legacyListed.status, "review");
    });

    // ── 6. C. Persona enters the KV-cache stable prefix through assembleInjectContext
    const injection = new ContextInjectionStore({
      controlDb,
      memoryDb,
      files,
      queryMemoryFtsUnion: () => ({ entries: [], rawRows: [] }),
      bumpMemoryUtilityInTx: () => {},
    });
    const bundleA = injection.assembleInjectContext({ botId: botA.botId, recordAccess: false });
    const bundleB = injection.assembleInjectContext({ botId: botB.botId, recordAccess: false });

    await check("persona:partner-name-and-first-sentence", "persona-prefix", "assembleInjectContext 稳定前缀含伙伴名字与人设首句（位于 botName 之后固定位置）", () => {
      assert.ok(bundleA, "bundleA must not be null");
      const lines = bundleA.staticPrefix.split("\n");
      assert.equal(lines[0], "# SuperFish BOT 身份：伙伴甲");
      assert.equal(lines[1], `- 人设与口吻：${PERSONA_A}`);
      assert.equal(bundleA.staticPrefix.includes("你是伙伴甲，擅长需求梳理。"), true);
      assert.equal(bundleA.staticPrefix.includes("(`skill:fn-one`)"), true);
      assert.equal(bundleA.staticPrefix.includes("fn-two"), false);
    });
    await check("persona:static-prefix-invariant", "persona-prefix", "同 BOT 同版本的 staticPrefix 跨轮次/模式字节一致，动态内容只在 dynamicContext", () => {
      const again = injection.assembleInjectContext({ botId: botA.botId, mode: "bot-only", recordAccess: false });
      assert.ok(again);
      assert.equal(again.staticPrefix, bundleA.staticPrefix);
      assert.equal(again.dynamicContext, "");
      assert.equal(bundleA.dynamicContext.includes("你是伙伴甲"), false);
    });
    await check("persona:partner-prefix-differs", "persona-prefix", "伙伴乙的前缀含乙的名字与首句，不串入甲的人设", () => {
      assert.ok(bundleB);
      assert.equal(bundleB.staticPrefix.includes("# SuperFish BOT 身份：伙伴乙"), true);
      assert.equal(bundleB.staticPrefix.includes(`- 人设与口吻：${PERSONA_B}`), true);
      assert.equal(bundleB.staticPrefix.includes("伙伴甲"), false);
      assert.notEqual(bundleB.staticPrefix, bundleA.staticPrefix);
    });
    await check("persona:long-truncated-400", "persona-prefix", "超长人设截断到 ≤400 字且不泄露尾部哨兵", () => {
      const longBundle = injection.assembleInjectContext({ botId: botLong.botId, recordAccess: false });
      assert.ok(longBundle);
      const personaLine = longBundle.staticPrefix.split("\n")[1];
      assert.equal(personaLine.startsWith("- 人设与口吻："), true);
      const excerpt = personaLine.slice("- 人设与口吻：".length);
      assert.equal(Array.from(excerpt).length <= 400, true);
      assert.equal(excerpt.endsWith("…"), true);
      assert.equal(longBundle.staticPrefix.includes(PERSONA_LONG_TAIL), false);
      assert.equal(PERSONA_EXCERPT_MAX_CHARS, 400);
    });
    await check("persona:no-persona-omits-line", "persona-prefix", "无人设时前缀不出现人设行（向后兼容，不注入空行）", () => {
      assert.equal(normalizePersonaExcerpt("   "), null);
      assert.equal(normalizePersonaExcerpt(null), null);
      const plain = buildKvCacheSafePrompt({
        botName: "无人设伙伴",
        whenText: "场景",
        expectedText: "产出",
        avoidText: "红线",
        avoidFrozen: false,
        functions: [],
        memories: [],
        excludedPrivateCount: 0,
      });
      const lines = plain.staticPrefix.split("\n");
      assert.equal(lines[0], "# SuperFish BOT 身份：无人设伙伴");
      assert.equal(lines[1], "- 适用场景：场景");
      assert.equal(plain.staticPrefix.includes("人设与口吻"), false);
    });
    await check("persona:builder-position-and-dynamic-boundary", "build-kv-prefix", "buildKvCacheSafePrompt 将人设放稳定前缀固定位置，记忆/项目只进动态段", () => {
      const built = buildKvCacheSafePrompt({
        botName: "伙伴甲",
        personaExcerpt: "你是伙伴甲，擅长需求梳理。",
        whenText: "场景",
        expectedText: "产出",
        avoidText: "红线",
        avoidFrozen: false,
        functions: [{ name: "职能一", slug: "fn-one", summary: "摘要一" }],
        projectName: "动态项目",
        projectGoalExcerpt: "动态目标",
        memories: [{ entryId: "mem-1", kind: "fact", title: "动态记忆", body: "只在动态段", scopeKind: "project" }],
        excludedPrivateCount: 0,
      });
      const lines = built.staticPrefix.split("\n");
      assert.equal(lines[0], "# SuperFish BOT 身份：伙伴甲");
      assert.equal(lines[1], "- 人设与口吻：你是伙伴甲，擅长需求梳理。");
      assert.equal(lines[2], "- 适用场景：场景");
      assert.equal(built.staticPrefix.includes("只在动态段"), false);
      assert.equal(built.dynamicContext.includes("只在动态段"), true);
      assert.equal(built.dynamicContext.includes("动态项目"), true);
    });

    details.assertionCount = assertions.length;
    details.failureCount = failures.length;
  } catch (err) {
    failures.push({
      id: "harness:bootstrap",
      group: "bootstrap",
      description: "SEC-T09 harness setup / module loading",
      error: errorText(err),
    });
  } finally {
    try {
      controlDb?.close();
    } catch {
      /* ignore */
    }
    try {
      memoryDb?.close();
    } catch {
      /* ignore */
    }
    safeRemove(workRoot);
  }

  details.elapsedMs = Date.now() - startedAt;
  return {
    caseId: SEC_T09_CASE_ID,
    status: failures.length === 0 && assertions.length > 0 ? "pass" : "fail",
    details,
    assertions,
    failures,
  };
}

/** Four independent mutation points; each must turn its expected assertion group red. */
export const SEC_T09_MUTATIONS = Object.freeze([
  {
    id: "M1-global-skills-leak",
    description: "去掉 ctx.skills 按 BOT 过滤，list 退回全量 published 职能",
    target: "src/host/skills-provider.ts",
    find: "if (!allowed.has(fn.functionId)) continue;",
    replace: "if (false && !allowed.has(fn.functionId)) continue;",
    expectedFailureGroup: "skills-list-isolation",
  },
  {
    id: "M2-mount-draft-allowed",
    description: "去掉挂载 published 硬校验，允许挂载 draft 职能",
    target: "src/storage/m2-bots-functions-store.ts",
    find: "if (!publishState.published && !this.isFactoryPresetBootstrapMount(botId, functionId, actorId)) {",
    replace: "if (false && !publishState.published && !this.isFactoryPresetBootstrapMount(botId, functionId, actorId)) {",
    expectedFailureGroup: "mount-published-guard",
  },
  {
    id: "M3-get-skips-mount-check",
    description: "get 不校验 BOT 挂载，允许直接点名加载未挂载职能",
    target: "src/host/skills-provider.ts",
    find: "if (!allowance.allowedFunctionIds.includes(fn.functionId)) return undefined;",
    replace: "if (false && !allowance.allowedFunctionIds.includes(fn.functionId)) return undefined;",
    expectedFailureGroup: "skills-get-isolation",
  },
  {
    id: "M4-persona-dropped",
    description: "人设不再进入稳定前缀（staticPrefix 不含人设行）",
    target: "src/domain/vault-push.ts",
    find: "const personaExcerpt = normalizePersonaExcerpt(params.personaExcerpt);",
    replace: "const personaExcerpt: string | null = null;",
    expectedFailureGroup: "persona-prefix",
  },
]);

/**
 * Mutation self-test: baseline must pass; every mutation applied to a temporary copy of `src/`
 * must make its expected assertion group fail (unexpected green = self-test failure).
 */
export async function runSecT09SelfTest(options = {}) {
  const startedAt = Date.now();
  const projectRoot = resolve(
    typeof options.projectRoot === "string" && options.projectRoot.trim().length > 0
      ? options.projectRoot
      : DEFAULT_PROJECT_ROOT,
  );
  const parent =
    typeof options.sandboxDir === "string" && options.sandboxDir.trim().length > 0
      ? resolve(options.sandboxDir)
      : tmpdir();
  const sandboxRoot = mkdtempSync(join(parent, "sf-sec-t09-self-"));
  const result = {
    caseId: `${SEC_T09_CASE_ID}-SELF-TEST`,
    status: "fail",
    baseline: null,
    mutations: [],
    failures: [],
    details: {
      projectRoot,
      runtime: process.version,
      platform: process.platform,
      startedAt: new Date(startedAt).toISOString(),
    },
  };
  try {
    const baseline = await runSecT09({ projectRoot });
    result.baseline = {
      status: baseline.status,
      assertionCount: baseline.assertions.length,
      failureCount: baseline.failures.length,
      failures: baseline.failures,
    };
    if (baseline.status !== "pass" || baseline.assertions.length === 0) {
      result.failures.push({ id: "baseline", group: "self-test", error: "unmutated baseline must pass" });
      result.details.elapsedMs = Date.now() - startedAt;
      return result;
    }

    for (const mutation of SEC_T09_MUTATIONS) {
      const sandbox = mkdtempSync(join(sandboxRoot, `${mutation.id}-`));
      const entry = {
        id: mutation.id,
        description: mutation.description,
        target: mutation.target,
        expectedFailureGroup: mutation.expectedFailureGroup,
        status: "invalid",
        observedFailureGroups: [],
        observedFailures: [],
      };
      try {
        cpSync(join(projectRoot, "src"), join(sandbox, "src"), { recursive: true });
        const targetPath = join(sandbox, mutation.target);
        const original = readFileSync(targetPath, "utf8");
        if (!original.includes(mutation.find)) {
          entry.status = "invalid";
          entry.error = `mutation anchor not found in ${mutation.target}`;
          result.failures.push({ id: `mutation:${mutation.id}`, group: "self-test", error: entry.error });
        } else {
          writeFileSync(targetPath, original.split(mutation.find).join(mutation.replace), "utf8");
          const mutated = await runSecT09({ projectRoot: sandbox });
          const groups = [...new Set(mutated.failures.map((f) => f.group))];
          entry.observedFailureGroups = groups;
          entry.observedFailures = mutated.failures.map((f) => f.id);
          entry.status =
            mutated.status === "fail" && groups.includes(mutation.expectedFailureGroup)
              ? "expected-red"
              : mutated.status === "pass"
                ? "unexpected-green"
                : "unrelated-red";
          if (entry.status !== "expected-red") {
            result.failures.push({
              id: `mutation:${mutation.id}`,
              group: "self-test",
              error: `mutation did not turn ${mutation.expectedFailureGroup} red (status=${entry.status}, groups=${groups.join(",") || "none"})`,
            });
          }
        }
      } catch (err) {
        entry.status = "error";
        entry.error = errorText(err);
        result.failures.push({ id: `mutation:${mutation.id}`, group: "self-test", error: entry.error });
      }
      result.mutations.push(entry);
    }
  } catch (err) {
    result.failures.push({ id: "self-test:harness", group: "self-test", error: errorText(err) });
  } finally {
    safeRemove(sandboxRoot);
  }
  result.status =
    result.failures.length === 0
    && result.mutations.length === SEC_T09_MUTATIONS.length
    && result.mutations.every((m) => m.status === "expected-red")
      ? "pass"
      : "fail";
  result.details.elapsedMs = Date.now() - startedAt;
  return result;
}

function printHuman(result) {
  const lines = [];
  lines.push(`[verify-3.0-bot-provisioning] ${result.caseId} ${String(result.status).toUpperCase()} (${String(result.details?.elapsedMs ?? "?")}ms; node ${String(process.version)})`);
  if (Array.isArray(result.assertions)) {
    lines.push(`assertions: ${result.assertions.filter((a) => a.status === "pass").length}/${result.assertions.length} passed`);
    for (const a of result.assertions) {
      if (a.status !== "pass") lines.push(`  FAIL [${a.group}] ${a.id}: ${a.error ?? ""}`);
    }
  }
  if (Array.isArray(result.mutations)) {
    for (const m of result.mutations) {
      lines.push(`  ${String(m.status).toUpperCase()} ${m.id} -> ${m.expectedFailureGroup} [${(m.observedFailureGroups ?? []).join(",")}]`);
    }
  }
  for (const f of result.failures ?? []) lines.push(`  FAILURE [${f.group}] ${f.id}: ${f.error}`);
  if (result.caseId === SEC_T09_CASE_ID && result.status === "pass") {
    lines.push(`  migrations: control ${String(result.details.controlMigrationsApplied)}/${String(result.details.controlMigrationFiles)}, schema v${String(result.details.controlSchemaVersion)}`);
  }
  return lines.join("\n");
}

async function main(argv) {
  const args = argv.slice(2);
  const json = args.includes("--json");
  const selfTest = args.includes("--self-test");
  const projectRootFlag = args.find((a) => a.startsWith("--project-root="));
  const options = projectRootFlag ? { projectRoot: projectRootFlag.slice("--project-root=".length) } : {};
  const result = selfTest ? await runSecT09SelfTest(options) : await runSecT09(options);
  if (json) console.log(JSON.stringify(result, null, 2));
  else console.log(printHuman(result));
  process.exitCode = result.status === "pass" ? 0 : 1;
}

const isDirectRun =
  typeof process.argv[1] === "string"
  && process.argv[1].length > 0
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main(process.argv).catch((err) => {
    console.error(`[verify-3.0-bot-provisioning] fatal: ${errorText(err)}`);
    process.exitCode = 1;
  });
}
