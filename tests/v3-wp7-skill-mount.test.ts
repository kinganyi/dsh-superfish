/**
 * P0-10 (SEC-T09) — WP7 skill-mount / per-partner `ctx.skills` filter regression suite.
 *
 * Covers:
 *  - `bot-skill-filter` pure boundaries (session id extraction, unbound session → flagship-only,
 *    no flagship → empty, cache key = botId + mountVersion never shared across partners);
 *  - `skills-provider` list/get per partner (A only F1, B only F2, forged candidate refused);
 *  - `mountBotFunction` published hard guard (draft function / unpublished current revision →
 *    FUNCTION_NOT_PUBLISHED, no row written) + legacy non-published mount preservation in views;
 *  - persona excerpt entering the KV-cache stable prefix (name + first sentence, bounded to 400
 *    code points, identical across turns/modes).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import {
  buildBotSkillAllowance,
  buildSkillCacheKey,
  computeMountVersion,
  createBotSkillFilter,
  emptyBotSkillAllowance,
  extractHostSessionIdFromSkillOptions,
  isEffectiveSkillMount,
  type BotSkillIdentity,
  type BotSkillReadPort,
  type SkillMountRow,
} from "../src/app/bot-skill-filter.ts";
import {
  buildKvCacheSafePrompt,
  normalizePersonaExcerpt,
  PERSONA_EXCERPT_MAX_CHARS,
} from "../src/domain/vault-push.ts";
import {
  installSuperfishSkillsProvider,
  SUPERFISH_SKILL_PROVIDER_NAME,
  type DshSkillCandidate,
  type DshSkillDefinition,
  type DshSkillProviderControl,
} from "../src/host/skills-provider.ts";
import {
  FUNCTION_NOT_PUBLISHED,
  FUNCTION_NOT_PUBLISHED_CODE,
  FunctionNotPublishedError,
} from "../src/storage/m2-bots-functions-store.ts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) {
    const run = cleanup.pop()!;
    try {
      await run();
    } catch {
      /* best effort */
    }
  }
});

interface DbLike {
  prepare(sql: string): {
    all(...args: unknown[]): Array<Record<string, unknown>>;
    get(...args: unknown[]): Record<string, unknown> | undefined;
    run(...args: unknown[]): { changes?: number | bigint };
  };
  exec(sql: string): void;
}

interface CapturedProvider {
  readonly name: string;
  list(options?: unknown): Promise<readonly DshSkillCandidate[]>;
  get(candidate: DshSkillCandidate, options?: unknown): Promise<DshSkillDefinition | undefined>;
}

interface SkillRig {
  readonly dir: string;
  readonly handle: SuperfishRuntimeHandle;
  readonly engine: SuperfishRuntimeHandle["engine"];
  readonly controlDb: DbLike;
  readonly provider: CapturedProvider;
  readonly invalidations: () => number;
}

function newSkillRig(options?: { readonly factoryPresetOnBoot?: boolean }): SkillRig {
  const dir = mkdtempSync(join(tmpdir(), "sf-wp7-skill-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  let captured: CapturedProvider | null = null;
  let invalidationCount = 0;
  const ac = new AbortController();
  const hostCtx = {
    webServer: { register: () => () => {} },
    skills: {
      registerProvider(create: (control: DshSkillProviderControl) => CapturedProvider) {
        captured = create({
          signal: ac.signal,
          invalidate() {
            invalidationCount += 1;
          },
        });
        return () => {
          ac.abort();
        };
      },
    },
  };
  const handle = applyForTest(hostCtx as never, {
    dataDir: dir,
    aiWorkerEnabled: false,
    ...(options?.factoryPresetOnBoot === true ? { factoryPresetOnBoot: true } : {}),
  });
  cleanup.push(() => handle.dispose());
  const controlDb = (
    handle.engine as unknown as { storage: { controlDb: DbLike } }
  ).storage.controlDb;
  if (!captured) throw new Error("ctx.skills provider was not captured");
  return {
    dir,
    handle,
    engine: handle.engine,
    controlDb,
    get provider() {
      return captured as CapturedProvider;
    },
    invalidations: () => invalidationCount,
  };
}

function expectOk<T>(
  res: { ok: boolean; data?: T; code?: string; message?: string },
  label: string,
): T {
  if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
  return res.data as T;
}

function scopeOf(sessionId: string): { scope: { id: string } } {
  return { scope: { id: sessionId } };
}

function namesOf(candidates: ReadonlyArray<{ name: string }>): string[] {
  return candidates.map((c) => c.name).sort();
}

function seedPartners(rig: SkillRig) {
  const e = rig.engine;
  const flagship = expectOk(
    e.createBot({ name: "旗舰伙伴", promptContent: "你是旗舰伙伴，负责整体统筹。" }, "owner"),
    "create flagship bot",
  );
  expectOk(e.setFlagshipBot(flagship.botId, "owner"), "setFlagshipBot");
  const botA = expectOk(
    e.createBot(
      { name: "伙伴甲", promptContent: "你是伙伴甲，擅长需求梳理。后面是更多说明文字。" },
      "owner",
    ),
    "create bot A",
  );
  const botB = expectOk(
    e.createBot({ name: "伙伴乙", promptContent: "你是伙伴乙，专注代码评审。" }, "owner"),
    "create bot B",
  );
  const mkFn = (slug: string, status: "published" | "draft" | "review" = "published") =>
    expectOk(
      e.createFunction(
        {
          slug,
          name: `职能-${slug}`,
          summary: `摘要-${slug}`,
          level: "L2",
          status,
          body: `# ${slug}\n正文-${slug}`,
        },
        "owner",
      ),
      `createFunction ${slug}`,
    );
  const f1 = mkFn("fn-one");
  const f2 = mkFn("fn-two");
  const f3 = mkFn("fn-draft", "draft");
  const f4 = mkFn("fn-four");
  expectOk(e.mountBotFunction(botA.botId, f1.functionId, "A 挂 F1", "owner"), "mount F1 to A");
  expectOk(e.mountBotFunction(botB.botId, f2.functionId, "B 挂 F2", "owner"), "mount F2 to B");
  expectOk(e.upsertSession({ host: "dsh", sessionId: "host-sess-a", botId: botA.botId }), "session A");
  expectOk(e.upsertSession({ host: "dsh", sessionId: "host-sess-b", botId: botB.botId }), "session B");
  return { flagship, botA, botB, f1, f2, f3, f4 };
}

// ── 1. Pure bot-skill-filter logic ────────────────────────────────────────────────────────────

describe("bot-skill-filter — pure boundaries", () => {
  it("extracts the DSH session id only from the real SkillViewOptions scope handle", () => {
    expect(extractHostSessionIdFromSkillOptions({ scope: { id: "root-1" } })).toBe("root-1");
    expect(extractHostSessionIdFromSkillOptions({ scope: { id: "root-1", session: { id: " deep-1 " } } })).toBe("deep-1");
    expect(extractHostSessionIdFromSkillOptions({ scope: { session: { id: "deep-2" } } })).toBe("deep-2");
    expect(extractHostSessionIdFromSkillOptions({ scope: { id: "   " } })).toBeNull();
    expect(extractHostSessionIdFromSkillOptions({ scope: { session: { id: 42 }, id: "fallback-id" } })).toBe("fallback-id");
    // No invented fields: DSH SkillViewOptions has no sessionId option; those shapes are ignored.
    expect(extractHostSessionIdFromSkillOptions({ sessionId: "not-a-scope" })).toBeNull();
    expect(extractHostSessionIdFromSkillOptions({ scope: { sessionId: "not-a-scope" } })).toBeNull();
    expect(extractHostSessionIdFromSkillOptions({})).toBeNull();
    expect(extractHostSessionIdFromSkillOptions(null)).toBeNull();
    expect(extractHostSessionIdFromSkillOptions(undefined)).toBeNull();
    expect(extractHostSessionIdFromSkillOptions("host-sess-a")).toBeNull();
  });

  it("isEffectiveSkillMount requires both the function and its current revision to be published", () => {
    expect(isEffectiveSkillMount({ functionStatus: "published", revisionStatus: "published" })).toBe(true);
    expect(isEffectiveSkillMount({ functionStatus: "published", revisionStatus: "draft" })).toBe(false);
    expect(isEffectiveSkillMount({ functionStatus: "draft", revisionStatus: "published" })).toBe(false);
    expect(isEffectiveSkillMount({ functionStatus: "published", revisionStatus: null })).toBe(false);
    expect(isEffectiveSkillMount({ functionStatus: "review", revisionStatus: "proposed" })).toBe(false);
  });

  it("mount fingerprint is order-independent and changes with mount / publication state", () => {
    const rowA: SkillMountRow = {
      functionId: "fnA",
      slug: "alpha",
      functionStatus: "published",
      currentRevisionId: "revA1",
      revisionStatus: "published",
      revision: 1,
    };
    const rowB: SkillMountRow = {
      functionId: "fnB",
      slug: "beta",
      functionStatus: "draft",
      currentRevisionId: "revB1",
      revisionStatus: "draft",
      revision: 1,
    };
    const v1 = computeMountVersion([rowA, rowB]);
    expect(v1).toBe(computeMountVersion([rowB, rowA]));
    expect(v1).toMatch(/^[0-9a-f]{16}$/);
    expect(computeMountVersion([rowA])).not.toBe(v1);
    expect(computeMountVersion([rowA, { ...rowB, functionStatus: "published", revisionStatus: "published" }])).not.toBe(v1);
    expect(computeMountVersion([rowA, { ...rowB, revisionStatus: "published" }])).not.toBe(v1);
    expect(computeMountVersion([])).toBe(computeMountVersion([]));
  });

  it("allowance keeps only effective mounts and ties its cache key to BOT identity + mountVersion", () => {
    const mounts: SkillMountRow[] = [
      { functionId: "fn1", slug: "one", functionStatus: "published", currentRevisionId: "r1", revisionStatus: "published", revision: 1 },
      { functionId: "fn2", slug: "two", functionStatus: "draft", currentRevisionId: "r2", revisionStatus: "draft", revision: 1 },
      { functionId: "fn3", slug: "three", functionStatus: "review", currentRevisionId: "r3", revisionStatus: "draft", revision: 1 },
    ];
    const a = buildBotSkillAllowance({ botId: "bot-a", botName: "甲", mounts });
    expect(a.allowedFunctionIds).toEqual(["fn1"]);
    expect(a.allowedSlugs).toEqual(["one"]);
    expect(a.mounts).toHaveLength(3, "legacy non-published mounts stay in diagnostics/fingerprint");
    expect(a.cacheKey).toBe(buildSkillCacheKey("bot-a", a.mountVersion));
    expect(a.cacheKey).toContain("bot-a");
    const b = buildBotSkillAllowance({ botId: "bot-b", botName: "乙", mounts });
    expect(b.cacheKey).not.toBe(a.cacheKey);
    expect(buildSkillCacheKey("bot-a", "v1")).not.toBe(buildSkillCacheKey("bot-b", "v1"));
    expect(buildSkillCacheKey("bot-a", "v1")).not.toBe(buildSkillCacheKey("bot-a", "v2"));
    const empty = buildBotSkillAllowance({ botId: null, mounts });
    expect(empty).toEqual(emptyBotSkillAllowance(null, null, "none"));
    expect(empty.allowedFunctionIds).toEqual([]);
  });

  it("factory fails closed: missing session → flagship only; missing flagship → empty; mountless bot → empty", async () => {
    const bots: Record<string, BotSkillIdentity> = {
      "bot-a": { botId: "bot-a", name: "甲", status: "active", kind: "agent", isFlagship: false },
      "bot-b": { botId: "bot-b", name: "乙", status: "active", kind: "agent", isFlagship: false },
      "bot-f": { botId: "bot-f", name: "旗舰", status: "active", kind: "agent", isFlagship: true },
      "bot-empty": { botId: "bot-empty", name: "空伙伴", status: "active", kind: "agent", isFlagship: false },
    };
    const sessionBots: Record<string, string> = {
      "sess-a": "bot-a",
      "sess-b": "bot-b",
      "sess-empty": "bot-empty",
    };
    const mountFor = (id: string): SkillMountRow[] => {
      if (id === "bot-a") {
        return [{ functionId: "fn1", slug: "one", functionStatus: "published", currentRevisionId: "r1", revisionStatus: "published", revision: 1 }];
      }
      if (id === "bot-b") {
        return [{ functionId: "fn2", slug: "two", functionStatus: "published", currentRevisionId: "r2", revisionStatus: "published", revision: 1 }];
      }
      if (id === "bot-f") {
        return [{ functionId: "fn9", slug: "nine", functionStatus: "published", currentRevisionId: "r9", revisionStatus: "published", revision: 1 }];
      }
      return [];
    };
    const makePort = (flagshipId: string | null): BotSkillReadPort => ({
      lookupSessionBotId: (sid) => sessionBots[sid] ?? null,
      lookupFlagshipBotId: () => flagshipId,
      lookupBot: (id) => bots[id] ?? null,
      listActiveMounts: (id) => mountFor(id),
    });

    const filter = createBotSkillFilter({ port: makePort("bot-f") });
    const a = await filter.allowanceForOptions({ scope: { id: "sess-a" } });
    expect(a.botId).toBe("bot-a");
    expect(a.resolution).toBe("session");
    expect(a.sessionMatched).toBe(true);
    expect(a.allowedSlugs).toEqual(["one"]);

    const b = await filter.allowanceForOptions({ scope: { session: { id: "sess-b" } } });
    expect(b.botId).toBe("bot-b");
    expect(b.allowedSlugs).toEqual(["two"]);
    expect(a.cacheKey).not.toBe(b.cacheKey);

    // Missing / unknown session → flagship-default mounts ONLY, never all published functions.
    const unknown = await filter.allowanceForOptions({ scope: { id: "sess-unknown" } });
    expect(unknown.botId).toBe("bot-f");
    expect(unknown.resolution).toBe("flagship_fallback");
    expect(unknown.sessionMatched).toBe(false);
    expect(unknown.allowedSlugs).toEqual(["nine"]);
    expect((await filter.allowanceForOptions({})).allowedSlugs).toEqual(["nine"]);
    expect((await filter.allowanceForOptions(undefined)).allowedSlugs).toEqual(["nine"]);

    // A bound BOT with no mounts exposes nothing (no global fallback).
    const empty = await filter.allowanceForOptions({ scope: { id: "sess-empty" } });
    expect(empty.botId).toBe("bot-empty");
    expect(empty.allowedFunctionIds).toEqual([]);
    expect(empty.allowedSlugs).toEqual([]);

    // Explicit unknown BOT id → fail-closed empty.
    expect(filter.allowanceForBot("bot-missing").allowedFunctionIds).toEqual([]);
    expect(filter.allowanceForBot(null).allowedFunctionIds).toEqual([]);

    // No active flagship at all → conservative empty set even for an unknown session.
    const noFlagship = createBotSkillFilter({ port: makePort(null) });
    const none = await noFlagship.allowanceForOptions({ scope: { id: "sess-unknown" } });
    expect(none.botId).toBeNull();
    expect(none.resolution).toBe("none");
    expect(none.allowedFunctionIds).toEqual([]);
    expect(none.allowedSlugs).toEqual([]);
    expect(none.cacheKey).toBe(buildSkillCacheKey(null, "empty"));
  });

  it("honours an injected resolveSessionBotId override and fails closed when it throws", async () => {
    const bots: Record<string, BotSkillIdentity> = {
      "bot-a": { botId: "bot-a", name: "甲", status: "active", kind: "agent", isFlagship: false },
      "bot-b": { botId: "bot-b", name: "乙", status: "active", kind: "agent", isFlagship: false },
      "bot-f": { botId: "bot-f", name: "旗舰", status: "active", kind: "agent", isFlagship: true },
    };
    const port: BotSkillReadPort = {
      lookupSessionBotId: () => "bot-a",
      lookupFlagshipBotId: () => "bot-f",
      lookupBot: (id) => bots[id] ?? null,
      listActiveMounts: (id) => [
        {
          functionId: `fn-${id}`,
          slug: `skill-${id}`,
          functionStatus: "published",
          currentRevisionId: `r-${id}`,
          revisionStatus: "published",
          revision: 1,
        },
      ],
    };
    const override = createBotSkillFilter({ port, resolveSessionBotId: async () => "bot-b" });
    const res = await override.allowanceForOptions({ scope: { id: "sess-a" } });
    expect(res.botId).toBe("bot-b");
    expect(res.allowedSlugs).toEqual(["skill-bot-b"]);
    expect(await override.resolveSessionBotId({})).toBe("bot-b");

    const nullOverride = createBotSkillFilter({ port, resolveSessionBotId: () => null });
    const fallback = await nullOverride.allowanceForOptions({ scope: { id: "sess-a" } });
    expect(fallback.botId).toBe("bot-f");
    expect(fallback.resolution).toBe("flagship_fallback");

    const throwing = createBotSkillFilter({
      port,
      resolveSessionBotId: () => {
        throw new Error("resolver exploded");
      },
    });
    const failed = await throwing.allowanceForOptions({ scope: { id: "sess-a" } });
    expect(failed.botId).toBeNull();
    expect(failed.allowedFunctionIds).toEqual([]);
  });
});

// ── 2. Persona excerpt + KV-cache stable prefix ─────────────────────────────────────────────────

describe("persona excerpt in the KV-cache stable prefix", () => {
  it("normalizes, caps at 400 code points and rejects blank input", () => {
    expect(normalizePersonaExcerpt(null)).toBeNull();
    expect(normalizePersonaExcerpt(undefined)).toBeNull();
    expect(normalizePersonaExcerpt(123)).toBeNull();
    expect(normalizePersonaExcerpt("   \n\t  ")).toBeNull();
    expect(normalizePersonaExcerpt("# 标题\n\n  你是  伙伴甲。\r\n第二行  ")).toBe("标题 你是 伙伴甲。 第二行");
    expect(PERSONA_EXCERPT_MAX_CHARS).toBe(400);
    const long = `你是长人设伙伴。${"扩展说明".repeat(300)}TAIL_SENTINEL`;
    const clipped = normalizePersonaExcerpt(long);
    expect(clipped).not.toBeNull();
    expect(Array.from(clipped!).length).toBeLessThanOrEqual(400);
    expect(clipped!.endsWith("…")).toBe(true);
    expect(clipped!).not.toContain("TAIL_SENTINEL");
    const small = normalizePersonaExcerpt("一二三四五六七八九十", 5);
    expect(Array.from(small!).length).toBe(5);
    expect(small!.endsWith("…")).toBe(true);
  });

  it("puts the excerpt right after the BOT name and keeps staticPrefix invariant across turns/modes", () => {
    const base = {
      botName: "伙伴甲",
      personaExcerpt: "你是伙伴甲，擅长需求梳理。后续说明。",
      whenText: "做需求梳理时",
      expectedText: "一份清晰的范围说明",
      avoidText: "不替人拍板",
      avoidFrozen: false,
      functions: [{ name: "职能一", slug: "fn-one", summary: "摘要一" }],
      memories: [],
      excludedPrivateCount: 0,
    };
    const first = buildKvCacheSafePrompt(base);
    const lines = first.staticPrefix.split("\n");
    expect(lines[0]).toBe("# SuperFish BOT 身份：伙伴甲");
    expect(lines[1]).toBe("- 人设与口吻：你是伙伴甲，擅长需求梳理。后续说明。");
    expect(lines[2]).toBe("- 适用场景：做需求梳理时");
    expect(first.dynamicContext).toBe("");

    const second = buildKvCacheSafePrompt({
      ...base,
      projectName: "某个动态项目",
      projectGoalExcerpt: "动态目标",
      memories: [
        { entryId: "mem-1", kind: "fact", title: "动态记忆", body: "只在动态段出现", scopeKind: "project" },
      ],
      excludedPrivateCount: 2,
    });
    expect(second.staticPrefix).toBe(first.staticPrefix);
    expect(second.dynamicContext).toContain("某个动态项目");
    expect(second.dynamicContext).toContain("只在动态段出现");
    expect(second.staticPrefix).not.toContain("只在动态段出现");

    // Oversized persona is still bounded inside the static prefix.
    const huge = buildKvCacheSafePrompt({
      ...base,
      personaExcerpt: `你是长人设伙伴。${"扩".repeat(1000)}TAIL_SENTINEL`,
    });
    const personaLine = huge.staticPrefix.split("\n")[1]!;
    expect(personaLine.startsWith("- 人设与口吻：")).toBe(true);
    expect(Array.from(personaLine.slice("- 人设与口吻：".length)).length).toBeLessThanOrEqual(400);
    expect(huge.staticPrefix).not.toContain("TAIL_SENTINEL");

    // Missing / blank persona → no persona line at all (backward compatible).
    const none = buildKvCacheSafePrompt({ ...base, personaExcerpt: null });
    expect(none.staticPrefix).not.toContain("人设与口吻");
    expect(none.staticPrefix.split("\n")[1]).toBe("- 适用场景：做需求梳理时");
  });
});

// ── 3. Real DB integration: per-partner skills + mount guard + persona injection ───────────────

describe("skills-provider + mountBotFunction — real temporary DB", () => {
  it("partner A sees only F1, partner B sees only F2; get refuses cross-partner and forged candidates", async () => {
    const rig = newSkillRig();
    const { botA, botB, f1, f2, f4 } = seedPartners(rig);
    const p = rig.provider;

    const listA = await p.list(scopeOf("host-sess-a"));
    const listB = await p.list({ scope: { session: { id: "host-sess-b" } } });
    expect(namesOf(listA)).toEqual(["fn-one"]);
    expect(namesOf(listB)).toEqual(["fn-two"]);
    expect(listA[0]!.metadata).toMatchObject({
      functionId: f1.functionId,
      botId: botA.botId,
      cacheKey: expect.stringContaining(botA.botId),
    });
    expect(listB[0]!.metadata?.botId).toBe(botB.botId);
    expect(listA[0]!.metadata?.cacheKey).not.toBe(listB[0]!.metadata?.cacheKey);
    expect(listA[0]!.metadata?.mountVersion).not.toBe(listB[0]!.metadata?.mountVersion);

    const candA = listA[0]!;
    const candB = listB[0]!;
    const defA = await p.get(candA, scopeOf("host-sess-a"));
    expect(defA).toBeDefined();
    expect(defA!.content).toContain("正文-fn-one");
    expect(defA!.provider).toBe(SUPERFISH_SKILL_PROVIDER_NAME);
    expect(defA!.metadata?.botId).toBe(botA.botId);
    expect((await p.get(candB, scopeOf("host-sess-b")))?.content).toContain("正文-fn-two");

    // Direct named loads across partners are refused: B is not mounted F1, A is not mounted F2.
    expect(await p.get(candA, scopeOf("host-sess-b"))).toBeUndefined();
    expect(await p.get(candB, scopeOf("host-sess-a"))).toBeUndefined();

    // Forged candidates (locator/name swapped to a published but unmounted / other partner's function).
    expect(
      await p.get(
        { ...candA, name: "fn-two", locator: { functionId: f2.functionId } } as DshSkillCandidate,
        scopeOf("host-sess-a"),
      ),
    ).toBeUndefined();
    expect(
      await p.get(
        { ...candA, name: "fn-four", locator: { functionId: f4.functionId } } as DshSkillCandidate,
        scopeOf("host-sess-a"),
      ),
    ).toBeUndefined();
    // A forged locator pointing at F1 but claiming another name still cannot load F2.
    expect(
      (
        await p.get(
          { ...candA, name: "fn-two" } as DshSkillCandidate,
          scopeOf("host-sess-a"),
        )
      )?.name,
    ).toBe("fn-one");

    // Unscoped / unknown-session lookups use flagship-default mounts only (flagship has none here).
    expect(await p.list()).toEqual([]);
    expect(await p.list(scopeOf("host-sess-unknown"))).toEqual([]);
    expect(await p.get(candA, {})).toBeUndefined();
  });

  it("falls back only to the active flagship BOT's mounts and never leaks an empty partner's global catalog", async () => {
    const rig = newSkillRig();
    const { flagship, botA, botB, f4 } = seedPartners(rig);
    const p = rig.provider;
    expectOk(rig.engine.mountBotFunction(flagship.botId, f4.functionId, "旗舰挂 F4", "owner"), "mount F4 to flagship");

    // Unscoped lookup and unknown session → flagship mounts only.
    expect(namesOf(await p.list())).toEqual(["fn-four"]);
    expect(namesOf(await p.list(scopeOf("host-sess-unknown")))).toEqual(["fn-four"]);
    // Bound partners keep their own scope: flagship's F4 must not bleed into A or B.
    expect(namesOf(await p.list(scopeOf("host-sess-a")))).toEqual(["fn-one"]);
    expect(namesOf(await p.list(scopeOf("host-sess-b")))).toEqual(["fn-two"]);

    // A bound BOT with zero mounts sees nothing (not "all published").
    const botEmpty = expectOk(rig.engine.createBot({ name: "空挂载伙伴" }, "owner"), "create empty bot");
    expectOk(rig.engine.upsertSession({ host: "dsh", sessionId: "host-sess-empty", botId: botEmpty.botId }), "empty session");
    expect(await p.list(scopeOf("host-sess-empty"))).toEqual([]);

    // Pause the flagship: it is no longer the active flagship → unknown sessions get the empty set.
    rig.controlDb.prepare("UPDATE sf_bots SET status = 'paused' WHERE bot_id = ?").run(flagship.botId);
    expect(await p.list()).toEqual([]);
    expect(await p.list(scopeOf("host-sess-unknown"))).toEqual([]);
    // A/B bindings are unaffected by flagship changes.
    expect(namesOf(await p.list(scopeOf("host-sess-a")))).toEqual(["fn-one"]);
    expect(namesOf(await p.list(scopeOf("host-sess-b")))).toEqual(["fn-two"]);
  });

  it("mount hard guard: draft function or unpublished current revision → FUNCTION_NOT_PUBLISHED, no new mount", () => {
    const rig = newSkillRig();
    const { botA, f1, f3 } = seedPartners(rig);
    const storage = (
      rig.engine as unknown as {
        storage: {
          mountBotFunction(botId: string, functionId: string, note: string, actorId: string): boolean;
        };
      }
    ).storage;
    expect(FUNCTION_NOT_PUBLISHED).toBe("FUNCTION_NOT_PUBLISHED");
    expect(FUNCTION_NOT_PUBLISHED_CODE).toBe(FUNCTION_NOT_PUBLISHED);

    const activeMounts = () =>
      Number(
        rig.controlDb
          .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE bot_id = ? AND function_id = ? AND unmounted_at IS NULL")
          .get(botA.botId, f3.functionId)?.n ?? 0,
      );
    expect(activeMounts()).toBe(0);

    // Storage-level guard throws a typed, coded error and writes no row.
    let thrown: unknown = null;
    try {
      storage.mountBotFunction(botA.botId, f3.functionId, "draft attempt", "owner");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(FunctionNotPublishedError);
    expect((thrown as FunctionNotPublishedError).code).toBe(FUNCTION_NOT_PUBLISHED);
    expect((thrown as FunctionNotPublishedError).functionStatus).toBe("draft");
    expect(activeMounts()).toBe(0);

    // Engine-level result is a failure carrying the code (message always contains it; code becomes
    // FUNCTION_NOT_PUBLISHED once the thin engine pass-through wiring is applied).
    const engineRes = rig.engine.mountBotFunction(botA.botId, f3.functionId, "draft attempt", "owner");
    expect(engineRes.ok).toBe(false);
    if (!engineRes.ok) {
      expect(
        engineRes.code === FUNCTION_NOT_PUBLISHED || String(engineRes.message).includes(FUNCTION_NOT_PUBLISHED),
      ).toBe(true);
    }
    expect(activeMounts()).toBe(0);

    // Function row says published, but its current revision is not published → also refused.
    const f5 = expectOk(
      rig.engine.createFunction(
        { slug: "fn-rev-draft", name: "修订未发布", summary: "修订未发布摘要", status: "published", body: "# x" },
        "owner",
      ),
      "create f5",
    );
    rig.controlDb
      .prepare("UPDATE sf_function_revisions SET status = 'draft' WHERE revision_id = ?")
      .run(f5.currentRevisionId);
    expect(() => storage.mountBotFunction(botA.botId, f5.functionId, "rev draft", "owner")).toThrow(FunctionNotPublishedError);
    expect(
      Number(
        rig.controlDb
          .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE bot_id = ? AND function_id = ?")
          .get(botA.botId, f5.functionId)?.n ?? 0,
      ),
    ).toBe(0);

    // Mounting an already-published function still succeeds and is idempotent.
    expect(storage.mountBotFunction(botA.botId, f1.functionId, "re-mount", "owner")).toBe(true);
    expect(
      Number(
        rig.controlDb
          .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE bot_id = ? AND function_id = ? AND unmounted_at IS NULL")
          .get(botA.botId, f1.functionId)?.n ?? 0,
      ),
    ).toBe(1);
  });

  it("preserves legacy non-published mounts in views (status carried) while never exposing them", async () => {
    const rig = newSkillRig();
    const { botA, f1, f3 } = seedPartners(rig);
    // Simulate a historical non-published mount row (data written before the hard guard existed).
    rig.controlDb
      .prepare(
        "INSERT INTO sf_bot_functions (bot_id, function_id, mounted_at, mounted_by, note) VALUES (?, ?, ?, 'legacy', 'historical review mount')",
      )
      .run(botA.botId, f3.functionId, "2026-01-01T00:00:00.000Z");

    const detail = expectOk(rig.engine.getBotDetail(botA.botId), "getBotDetail");
    const mountedDraft = detail.mountedFunctions.find((m) => m.functionId === f3.functionId);
    expect(mountedDraft).toBeDefined();
    expect(mountedDraft!.status).toBe("draft");
    expect(mountedDraft!.slug).toBe("fn-draft");
    const mountedPublished = detail.mountedFunctions.find((m) => m.functionId === f1.functionId);
    expect(mountedPublished!.status).toBe("published");

    const listed = expectOk(rig.engine.listBots(), "listBots").find((b) => b.botId === botA.botId);
    expect(listed!.mountedFunctions.map((m) => [m.slug, m.status]).sort()).toEqual([
      ["fn-draft", "draft"],
      ["fn-one", "published"],
    ]);

    // Not exposed via ctx.skills list/get, and not in the published-only catalog.
    expect(namesOf(await rig.provider.list(scopeOf("host-sess-a")))).toEqual(["fn-one"]);
    expect(
      await rig.provider.get(
        { name: "fn-draft", locator: { functionId: f3.functionId }, provider: SUPERFISH_SKILL_PROVIDER_NAME } as DshSkillCandidate,
        scopeOf("host-sess-a"),
      ),
    ).toBeUndefined();
    const publishedCatalog = expectOk(rig.engine.listPublishedFunctionsForSkills(), "published catalog");
    expect(publishedCatalog.some((fn) => fn.functionId === f3.functionId)).toBe(false);
  });

  it("invalid skill slugs are filtered out and never crash the catalog (existing DSH guard kept)", async () => {
    const rig = newSkillRig();
    const { botA, f1 } = seedPartners(rig);
    rig.controlDb.prepare("UPDATE sf_functions SET slug = ? WHERE function_id = ?").run("Bad_Slug", f1.functionId);
    expect(namesOf(await rig.provider.list(scopeOf("host-sess-a")))).toEqual([]);
    expect(
      await rig.provider.get(
        { name: "Bad_Slug", locator: { functionId: f1.functionId }, provider: SUPERFISH_SKILL_PROVIDER_NAME } as DshSkillCandidate,
        scopeOf("host-sess-a"),
      ),
    ).toBeUndefined();
  });

  it("outbox invalidate_skills clears the catalog on mount/unmount; optional resolver + controlDb wiring work", async () => {
    const rig = newSkillRig();
    const { botA, botB, f4 } = seedPartners(rig);
    const e = rig.engine;
    const before = rig.invalidations();
    const mountRes = e.mountBotFunction(botA.botId, f4.functionId, "A 挂 F4", "owner");
    expect(mountRes.ok).toBe(true);
    if (mountRes.ok) await rig.handle.outbox.flush(mountRes.effects);
    expect(rig.invalidations()).toBeGreaterThan(before);
    expect(namesOf(await rig.provider.list(scopeOf("host-sess-a")))).toEqual(["fn-four", "fn-one"]);
    // B must still not see F4 (or F1).
    expect(namesOf(await rig.provider.list(scopeOf("host-sess-b")))).toEqual(["fn-two"]);

    const unmountRes = e.unmountBotFunction(botA.botId, f4.functionId, "owner");
    expect(unmountRes.ok).toBe(true);
    if (unmountRes.ok) await rig.handle.outbox.flush(unmountRes.effects);
    expect(namesOf(await rig.provider.list(scopeOf("host-sess-a")))).toEqual(["fn-one"]);
    expect(
      await rig.provider.get(
        { name: "fn-four", locator: { functionId: f4.functionId }, provider: SUPERFISH_SKILL_PROVIDER_NAME } as DshSkillCandidate,
        scopeOf("host-sess-a"),
      ),
    ).toBeUndefined();

    // Optional deps: custom resolveSessionBotId override + explicit controlDb port; and the
    // engine-only port (no controlDb) yields the same partner separation.
    let overrideProvider: CapturedProvider | null = null;
    installSuperfishSkillsProvider({
      ctx: {
        skills: {
          registerProvider(create: (control: DshSkillProviderControl) => CapturedProvider) {
            overrideProvider = create({ signal: new AbortController().signal, invalidate() {} });
            return () => {};
          },
        },
      } as never,
      engine: e,
      outbox: rig.handle.outbox,
      controlDb: rig.controlDb as never,
      resolveSessionBotId: () => botB.botId,
    });
    expect(overrideProvider).not.toBeNull();
    expect(namesOf(await overrideProvider!.list(scopeOf("host-sess-a")))).toEqual(["fn-two"]);

    let enginePortProvider: CapturedProvider | null = null;
    installSuperfishSkillsProvider({
      ctx: {
        skills: {
          registerProvider(create: (control: DshSkillProviderControl) => CapturedProvider) {
            enginePortProvider = create({ signal: new AbortController().signal, invalidate() {} });
            return () => {};
          },
        },
      } as never,
      engine: e,
      outbox: rig.handle.outbox,
    });
    expect(enginePortProvider).not.toBeNull();
    expect(namesOf(await enginePortProvider!.list(scopeOf("host-sess-a")))).toEqual(["fn-one"]);
    expect(namesOf(await enginePortProvider!.list(scopeOf("host-sess-b")))).toEqual(["fn-two"]);
  });

  it("factory preset on a fresh DB still seeds 10 BOTs / 10 mounts (bootstrap exemption) and only published ones are exposed", async () => {
    const rig = newSkillRig({ factoryPresetOnBoot: true });
    const bots = expectOk(rig.engine.listBots(), "listBots");
    expect(bots).toHaveLength(10);
    const flagship = bots.find((b) => b.isFlagship)!;
    expect(flagship.mountedFunctions.map((m) => m.slug)).toEqual(["super-agent-pm"]);
    const draftRole = bots.find((b) => (b.roleKey ?? "") === "release")!;
    expect(draftRole.mountedFunctions).toHaveLength(1);
    expect(draftRole.mountedFunctions[0]!.status).toBe("draft");

    // Session bound to the flagship sees only the published super-agent-pm skill.
    expectOk(
      rig.engine.upsertSession({ host: "dsh", sessionId: "host-sess-factory-flagship", botId: flagship.botId }),
      "bind flagship session",
    );
    expect(namesOf(await rig.provider.list(scopeOf("host-sess-factory-flagship")))).toEqual(["super-agent-pm"]);

    const designer = bots.find((b) => b.roleKey === "designer")!;
    const designScope = scopeOf("host-sess-factory-design");
    expectOk(rig.engine.upsertSession({ host: "dsh", sessionId: "host-sess-factory-design", botId: designer.botId }), "bind design session");
    const designSkills = await rig.provider.list(designScope);
    expect(namesOf(designSkills)).toEqual(["experience-design"]);
    const design = await rig.provider.get(designSkills[0]!, designScope);
    expect(design?.whenToUse).toContain("不含：");
    expect(design?.content).toContain("在实际媒介检查");
    expect(design?.content).toContain("验收");
    expect(design?.content).toContain("superfish_record_function_outcome");
    expect(design?.content).not.toContain("总控统筹与交付");

    // Session bound to a role BOT whose only mount is draft/review sees nothing (not the global catalog).
    const reviewRole = bots.find((b) => (b.roleKey ?? "") === "security")!;
    expect(reviewRole.mountedFunctions[0]!.status).toBe("review");
    expectOk(
      rig.engine.upsertSession({ host: "dsh", sessionId: "host-sess-factory-review", botId: reviewRole.botId }),
      "bind review session",
    );
    const reviewList = await rig.provider.list(scopeOf("host-sess-factory-review"));
    expect(reviewList).toEqual([]);
    expect(
      await rig.provider.get(
        { name: "security-audit", locator: { functionId: reviewRole.mountedFunctions[0]!.functionId }, provider: SUPERFISH_SKILL_PROVIDER_NAME } as DshSkillCandidate,
        scopeOf("host-sess-factory-review"),
      ),
    ).toBeUndefined();
  });

  it("assembleInjectContext puts partner name + persona first sentence into staticPrefix (bounded, invariant)", () => {
    const rig = newSkillRig();
    const { botA, botB } = seedPartners(rig);
    const e = rig.engine;

    const bundleA = expectOk(e.assembleInjectContext({ botId: botA.botId, recordAccess: false }), "inject A");
    const lines = bundleA.staticPrefix.split("\n");
    expect(lines[0]).toBe("# SuperFish BOT 身份：伙伴甲");
    expect(lines[1]).toBe("- 人设与口吻：你是伙伴甲，擅长需求梳理。后面是更多说明文字。");
    expect(bundleA.staticPrefix).toContain("你是伙伴甲，擅长需求梳理。");
    expect(bundleA.staticPrefix).toContain("(`skill:fn-one`)");
    expect(bundleA.staticPrefix).not.toContain("fn-two");
    // Stable across turns / modes: same BOT + same active version → byte-identical static prefix.
    const bundleA2 = expectOk(
      e.assembleInjectContext({ botId: botA.botId, mode: "bot-only", recordAccess: false }),
      "inject A bot-only",
    );
    expect(bundleA2.staticPrefix).toBe(bundleA.staticPrefix);
    expect(bundleA2.dynamicContext).toBe("");

    const bundleB = expectOk(e.assembleInjectContext({ botId: botB.botId, recordAccess: false }), "inject B");
    expect(bundleB.staticPrefix).toContain("# SuperFish BOT 身份：伙伴乙");
    expect(bundleB.staticPrefix).toContain("- 人设与口吻：你是伙伴乙，专注代码评审。");
    expect(bundleB.staticPrefix).not.toContain("伙伴甲");
    expect(bundleB.staticPrefix).not.toBe(bundleA.staticPrefix);

    // Oversized persona: still one bounded line, never leaks the tail token.
    const longBot = expectOk(
      e.createBot(
        {
          name: "长人设伙伴",
          promptContent: `你是长人设伙伴。${"详细说明".repeat(200)}TAIL_SENTINEL_LONG`,
        },
        "owner",
      ),
      "long persona bot",
    );
    const huge = expectOk(e.assembleInjectContext({ botId: longBot.botId, recordAccess: false }), "inject long");
    const personaLine = huge.staticPrefix.split("\n")[1]!;
    expect(personaLine.startsWith("- 人设与口吻：")).toBe(true);
    expect(Array.from(personaLine.slice("- 人设与口吻：".length)).length).toBeLessThanOrEqual(PERSONA_EXCERPT_MAX_CHARS);
    expect(huge.staticPrefix).not.toContain("TAIL_SENTINEL_LONG");
  });
});
