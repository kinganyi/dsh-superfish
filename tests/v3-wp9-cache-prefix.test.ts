// @vitest-environment jsdom
/**
 * WP9 cache prefix invalidation & credential cache blacklist tests
 * (`tests/v3-wp9-cache-prefix.test.ts`).
 * Verifies Mandate M-WP9-SHELL-1 item 7 cache criteria plus `03` §6.2 rule table, sub-path
 * extras, boundary prefix matching, NEVER_CACHE_PATTERNS / isCredentialCacheKey, real
 * `fetchSuperfish` multi-call behavior (no SWR read/write/in-flight sharing, `cache: 'no-store'`,
 * zero leak into cache maps or Web Storage), and backward compatibility with `o02-swr-cache`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CACHE_FALLBACK_INVALIDATION_PREFIXES,
  CACHE_PREFIX_INVALIDATION_RULES,
  NEVER_CACHE_PATTERNS,
  clearSuperfishCache,
  invalidateByPrefix,
  invalidateSuperfishByMutation,
  isCredentialCacheKey,
  isSuperfishCacheFresh,
  matchesCacheKeyPrefix,
  peekSuperfishCache,
  peekSuperfishInflight,
  resolveCacheInvalidation,
  resolveSuperfishInvalidationPrefixes,
  resolveSuperfishStaleTimeMs,
  resolveSuperfishTimeoutMs,
  shouldSuperfishCachePath,
  subscribeSuperfishCache,
  superfishCacheEpoch,
  superfishCacheKeys,
  superfishCacheSize,
  superfishInflightKeys,
  trackSuperfishInflight,
  uiMemory,
  withSuperfishNoStoreInit,
  writeSuperfishCache,
  type CachePrefixInvalidationRule,
} from "../src/client/cache.ts";
import { fetchSuperfish } from "../src/client/api.ts";

function entryOf<T>(data: T) {
  return { data, ts: "2026-12-24T00:00:00.000Z", fetchedAt: Date.now(), durationMs: 1 };
}

function jsonEnvelope(data: unknown): { ok: boolean; status: number; text(): Promise<string> } {
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        ok: true,
        data,
        error: null,
        meta: { ts: "2026-12-24T00:00:00.000Z", durationMs: 1 },
      }),
  };
}

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length(): number {
      return map.size;
    },
    clear(): void {
      map.clear();
    },
    getItem(key: string): string | null {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number): string | null {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string): void {
      map.delete(key);
    },
    setItem(key: string, value: string): void {
      map.set(String(key), String(value));
    },
  };
}

let savedLocalDesc: PropertyDescriptor | undefined;
let savedSessionDesc: PropertyDescriptor | undefined;

beforeEach(() => {
  clearSuperfishCache();
  savedLocalDesc = Object.getOwnPropertyDescriptor(window, "localStorage");
  savedSessionDesc = Object.getOwnPropertyDescriptor(window, "sessionStorage");
  Object.defineProperty(window, "localStorage", { value: createMemoryStorage(), configurable: true, writable: true });
  Object.defineProperty(window, "sessionStorage", { value: createMemoryStorage(), configurable: true, writable: true });
});

afterEach(() => {
  clearSuperfishCache();
  if (savedLocalDesc) Object.defineProperty(window, "localStorage", savedLocalDesc);
  else delete (window as unknown as Record<string, unknown>).localStorage;
  if (savedSessionDesc) Object.defineProperty(window, "sessionStorage", savedSessionDesc);
  else delete (window as unknown as Record<string, unknown>).sessionStorage;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("WP9 cache prefix invalidation rule table", () => {
  it("规则表为纯数据且覆盖 03 §6.2(1) 全部首段映射目标前缀", () => {
    expect(CACHE_PREFIX_INVALIDATION_RULES.length).toBeGreaterThanOrEqual(16);
    for (const rule of CACHE_PREFIX_INVALIDATION_RULES) {
      expect(rule.id.length).toBeGreaterThan(0);
      for (const from of rule.fromPrefixes) expect(from.startsWith("/")).toBe(true);
      for (const to of rule.toPrefixes) expect(to.startsWith("/")).toBe(true);
    }

    const specRows: ReadonlyArray<{ readonly sample: string; readonly required: readonly string[] }> = [
      { sample: "/projects/p1/agent-seats/provision", required: ["/projects", "/overview", "/sessions", "/bots", "/artifacts", "/one-self"] },
      { sample: "/artifacts/a1/trash", required: ["/artifacts", "/projects", "/overview", "/one-self", "/delivery"] },
      { sample: "/artifact-versions/v1/edit", required: ["/artifacts", "/projects", "/overview", "/one-self", "/delivery"] },
      { sample: "/annotations/an1/resolve", required: ["/artifacts", "/projects", "/overview", "/one-self", "/delivery"] },
      { sample: "/materials/m1/save", required: ["/artifacts", "/projects", "/overview", "/one-self", "/delivery"] },
      { sample: "/memberships/m1/archive", required: ["/projects", "/bots", "/sessions", "/overview", "/avatars", "/orchestration"] },
      { sample: "/agent-seats/s1/provision", required: ["/projects", "/bots", "/sessions", "/overview", "/avatars", "/orchestration"] },
      { sample: "/bots/b1/profile", required: ["/bots", "/functions", "/skills", "/projects", "/overview"] },
      { sample: "/functions/f1/publish", required: ["/bots", "/functions", "/skills", "/projects", "/overview"] },
      { sample: "/sessions/s1/wake", required: ["/sessions", "/projects", "/overview", "/steering"] },
      { sample: "/forward/send", required: ["/sessions", "/projects", "/overview", "/steering"] },
      { sample: "/steering/msg", required: ["/steering", "/projects", "/overview", "/inbox", "/tickets"] },
      { sample: "/rooms/r1/messages", required: ["/steering", "/projects", "/overview", "/inbox", "/tickets"] },
      { sample: "/room-messages/m1", required: ["/steering", "/projects", "/overview", "/inbox", "/tickets"] },
      { sample: "/vault/import", required: ["/vault", "/graph", "/truth", "/search", "/overview", "/library-study"] },
      { sample: "/knowledge/doc/save", required: ["/vault", "/graph", "/truth", "/search", "/overview", "/library-study"] },
      { sample: "/memories/m1/approve", required: ["/memory", "/memories", "/evolution", "/graph", "/truth", "/one-self", "/overview"] },
      { sample: "/evolution/proposals/p1/adopt", required: ["/memory", "/memories", "/evolution", "/graph", "/truth", "/one-self", "/overview"] },
      { sample: "/truth/visibility", required: ["/truth", "/memory", "/vault", "/graph", "/overview", "/one-self"] },
      { sample: "/credentials/c1/archive", required: ["/library", "/projects", "/overview"] },
      { sample: "/library/item1/link", required: ["/library", "/projects", "/overview"] },
      { sample: "/capabilities/c1/grant", required: ["/capabilities", "/policies", "/inbox", "/tickets", "/one-self", "/overview", "/settings"] },
      { sample: "/policies/p1/revoke", required: ["/capabilities", "/policies", "/inbox", "/tickets", "/one-self", "/overview", "/settings"] },
      { sample: "/approvals/a1", required: ["/capabilities", "/policies", "/inbox", "/tickets", "/one-self", "/overview", "/settings"] },
      { sample: "/onboarding/run1/commit", required: ["/onboarding", "/projects", "/streams", "/bots", "/sessions", "/vault", "/memory", "/overview", "/evolution"] },
      { sample: "/kb-ingest/start", required: ["/onboarding", "/projects", "/streams", "/bots", "/sessions", "/vault", "/memory", "/overview", "/evolution"] },
      { sample: "/placements/p1", required: ["/orchestration", "/placements", "/sessions", "/projects", "/overview", "/runtime-options"] },
      { sample: "/orchestration/plan", required: ["/orchestration", "/placements", "/sessions", "/projects", "/overview", "/runtime-options"] },
      { sample: "/exec/cmd1", required: ["/orchestration", "/placements", "/sessions", "/projects", "/overview", "/runtime-options"] },
      { sample: "/backups/run", required: ["/storage", "/backups", "/settings", "/overview"] },
      { sample: "/storage/locations", required: ["/storage", "/backups", "/settings", "/overview"] },
      { sample: "/companion/chat", required: ["/companion", "/one-self", "/overview"] },
      { sample: "/one-self/turn", required: ["/companion", "/one-self", "/overview"] },
      { sample: "/settings/theme", required: ["/settings", "/overview", "/prefs"] },
    ];

    for (const row of specRows) {
      const got = resolveCacheInvalidation(row.sample);
      for (const required of row.required) {
        expect(got, `${row.sample} should invalidate ${required}`).toContain(required);
      }
    }
  });

  it("改设置路由只失效映射前缀不误伤项目/伙伴/成果/记忆/知识库等无关缓存", () => {
    const prefixes = resolveCacheInvalidation("/settings/theme");
    expect(prefixes).toEqual(expect.arrayContaining(["/settings", "/overview", "/prefs"]));
    for (const unrelated of ["/projects", "/bots", "/artifacts", "/memory", "/memories", "/vault", "/sessions", "/orchestration"]) {
      expect(prefixes).not.toContain(unrelated);
    }

    // Live cache proof: seed settings + unrelated caches, write settings mutation.
    writeSuperfishCache("/settings/theme", entryOf("dark"));
    writeSuperfishCache("/settings/models", entryOf("models"));
    writeSuperfishCache("/prefs/theme", entryOf("pref"));
    writeSuperfishCache("/overview?full=1", entryOf("ov"));
    writeSuperfishCache("/projects/p1", entryOf("proj"));
    writeSuperfishCache("/bots", entryOf("bots"));
    writeSuperfishCache("/artifacts", entryOf("arts"));
    writeSuperfishCache("/vault/docs", entryOf("docs"));

    const settingsHits = vi.fn();
    const projectHits = vi.fn();
    const vaultHits = vi.fn();
    const u1 = subscribeSuperfishCache("/settings/theme", settingsHits);
    const u2 = subscribeSuperfishCache("/projects/p1", projectHits);
    const u3 = subscribeSuperfishCache("/vault/docs", vaultHits);
    try {
      const droppedPrefixes = invalidateSuperfishByMutation("/settings/theme/save");
      expect(droppedPrefixes).toEqual(expect.arrayContaining(["/settings", "/overview", "/prefs"]));
      expect(peekSuperfishCache("/settings/theme")).toBeUndefined();
      expect(peekSuperfishCache("/settings/models")).toBeUndefined();
      expect(peekSuperfishCache("/prefs/theme")).toBeUndefined();
      expect(peekSuperfishCache("/overview?full=1")).toBeUndefined();

      expect(peekSuperfishCache("/projects/p1")?.data).toBe("proj");
      expect(peekSuperfishCache("/bots")?.data).toBe("bots");
      expect(peekSuperfishCache("/artifacts")?.data).toBe("arts");
      expect(peekSuperfishCache("/vault/docs")?.data).toBe("docs");

      expect(settingsHits).toHaveBeenCalled();
      expect(projectHits).not.toHaveBeenCalled();
      expect(vaultHits).not.toHaveBeenCalled();
    } finally {
      u1();
      u2();
      u3();
    }
  });

  it("子路径附加规则、段边界防误伤与未知路径宽失效兜底", () => {
    // Sub-path extras (03 §6.2(2) + table footnote).
    expect(resolveCacheInvalidation("/projects/p1/deliveries/d1/accept")).toContain("/artifacts");
    expect(resolveCacheInvalidation("/projects/p1/artifacts")).toContain("/artifacts");
    expect(resolveCacheInvalidation("/projects/p1/key-results/kr1")).toContain("/key-results");
    expect(resolveCacheInvalidation("/projects/p1/proposals")).toContain("/key-results");
    expect(resolveCacheInvalidation("/companion/model-route")).toEqual(
      expect.arrayContaining(["/companion", "/one-self", "/overview", "/settings"]),
    );

    // Segment boundary: `/settings-archive` is NOT a `/settings` child route.
    expect(resolveCacheInvalidation("/settings-archive")).not.toContain("/prefs");
    expect(resolveCacheInvalidation("/settings-archive")).toEqual(CACHE_FALLBACK_INVALIDATION_PREFIXES);
    expect(matchesCacheKeyPrefix("/projects-old", "/projects")).toBe(false);
    expect(matchesCacheKeyPrefix("/projects/p1", "/projects")).toBe(true);
    expect(matchesCacheKeyPrefix("/projects?limit=5", "/projects")).toBe(true);
    expect(matchesCacheKeyPrefix("/projects", "/projects")).toBe(true);

    // Unknown write route falls back to the safe wider set (03 §6.2(3)).
    expect(resolveCacheInvalidation("/never-mapped-domain/write")).toEqual(CACHE_FALLBACK_INVALIDATION_PREFIXES);
  });

  it("自定义 rules 参数纯函数映射且结果对规则变化敏感（变异敏感自证）", () => {
    const custom: readonly CachePrefixInvalidationRule[] = [
      { id: "custom-a", fromPrefixes: ["/custom"], toPrefixes: ["/cache-a", "/cache-b"] },
    ];
    expect(resolveCacheInvalidation("/custom/x", custom)).toEqual(["/cache-a", "/cache-b"]);
    // Mutated rule table drops `/cache-b` -> pure function output changes accordingly.
    const mutated: readonly CachePrefixInvalidationRule[] = [
      { id: "custom-a", fromPrefixes: ["/custom"], toPrefixes: ["/cache-a"] },
    ];
    expect(resolveCacheInvalidation("/custom/x", mutated)).toEqual(["/cache-a"]);
    expect(resolveCacheInvalidation("/custom/x", mutated)).not.toEqual(["/cache-a", "/cache-b"]);

    // Pure function never touches the live cache maps.
    writeSuperfishCache("/cache-a", entryOf(1));
    const sizeBefore = superfishCacheSize();
    const first = resolveCacheInvalidation("/custom/abc");
    const second = resolveCacheInvalidation("/custom/abc");
    expect(first).toEqual(second);
    expect(superfishCacheSize()).toBe(sizeBefore);
    expect(peekSuperfishCache("/cache-a")?.data).toBe(1);
  });

  it("invalidateByPrefix 按前缀精确清理缓存与在途请求，不误伤相似前缀的其他资源", () => {
    writeSuperfishCache("/projects/p1", entryOf("p1"));
    writeSuperfishCache("/projects/p1/krs", entryOf("krs"));
    writeSuperfishCache("/projects-archive", entryOf("arch"));
    writeSuperfishCache("/bots", entryOf("bots"));
    const inflightP = Promise.resolve("inflight-p1");
    const inflightBots = Promise.resolve("inflight-bots");
    trackSuperfishInflight("/projects/p1", inflightP);
    trackSuperfishInflight("/bots", inflightBots);

    const out = invalidateByPrefix("/projects");
    expect(out).toEqual(["/projects"]);
    expect(peekSuperfishCache("/projects/p1")).toBeUndefined();
    expect(peekSuperfishCache("/projects/p1/krs")).toBeUndefined();
    expect(peekSuperfishInflight("/projects/p1")).toBeUndefined();

    expect(peekSuperfishCache("/projects-archive")?.data).toBe("arch");
    expect(peekSuperfishCache("/bots")?.data).toBe("bots");
    expect(peekSuperfishInflight("/bots")).toBe(inflightBots);
  });
});

describe("WP9 credential cache blacklist", () => {
  it("isCredentialCacheKey 覆盖 credentials/password/secret/token/reveal/凭据/密码 与显式标记，普通业务键不误判", () => {
    expect(NEVER_CACHE_PATTERNS.length).toBeGreaterThanOrEqual(5);
    const positive = [
      "/library/reveal",
      "/library/reveal?item=x",
      "/credentials/cred_1/reveal",
      "/credential/c1",
      "/credentials",
      "/api/credentials?limit=10",
      "/projects/p1/credentials",
      "/settings/password",
      "/security/passwords",
      "/secrets/abc",
      "/tokens/t1",
      "/corpus/tokens",
      "/settings/export?includeSecret=1",
      "/api/items?token=abc123",
      "/vault/凭据/reveal",
      "/vault/密码/1",
      "credential:cred_9",
      "secret:item_1",
      "https://127.0.0.1:1219/superfish/api/credentials/reveal",
    ];
    for (const key of positive) {
      expect(isCredentialCacheKey(key), `expected credential key: ${key}`).toBe(true);
      expect(shouldSuperfishCachePath(key)).toBe(false);
    }

    const negative = [
      "/settings/theme",
      "/projects",
      "/projects/p1/deliveries",
      "/overview",
      "/bots/b1",
      "/vault/docs/d1",
      "/sessions",
      "/settings/overview",
    ];
    for (const key of negative) {
      expect(isCredentialCacheKey(key), `unexpected credential match: ${key}`).toBe(false);
      expect(shouldSuperfishCachePath(key)).toBe(true);
    }
  });

  it("缓存底层读写、新鲜度、在途共享与订阅全部拦截凭据键，序列化容器不含敏感键", () => {
    const fakeSecret = "sk-" + "A".repeat(20) + "777";
    const revealKey = `/credentials/c1/reveal?token=${encodeURIComponent(fakeSecret)}`;

    writeSuperfishCache(revealKey, entryOf(fakeSecret));
    expect(peekSuperfishCache(revealKey)).toBeUndefined();
    expect(isSuperfishCacheFresh(revealKey, 60_000)).toBe(false);
    expect(superfishCacheSize()).toBe(0);
    expect(JSON.stringify(superfishCacheKeys())).not.toContain(fakeSecret);

    const p = Promise.resolve(fakeSecret);
    trackSuperfishInflight(revealKey, p);
    expect(peekSuperfishInflight(revealKey)).toBeUndefined();
    expect(superfishInflightKeys()).not.toContain(revealKey);
    expect(JSON.stringify(superfishInflightKeys())).not.toContain(fakeSecret);

    const listener = vi.fn();
    const unsub = subscribeSuperfishCache(revealKey, listener);
    // Even mutation notifications cannot reach subscribers registered for credential keys.
    invalidateByPrefix("/credentials");
    expect(listener).not.toHaveBeenCalled();
    unsub();

    // Non-credential keys are unaffected (guard is selective, not a global cache shutdown).
    writeSuperfishCache("/settings/theme", entryOf("light"));
    expect(peekSuperfishCache("/settings/theme")?.data).toBe("light");
    expect(withSuperfishNoStoreInit({ method: "GET" }).cache).toBe("no-store");
  });

  it("真实 fetchSuperfish 对凭据读取并发/连续调用每次都发请求（不被缓存或在途合并拦截），cache:no-store 且 Web Storage 零落盘", async () => {
    const fakeSecret = "sk-" + "B".repeat(24) + "42";
    let calls = 0;
    const seenInit: RequestInit[] = [];
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      void input;
      calls += 1;
      if (init) seenInit.push(init);
      return Promise.resolve(jsonEnvelope({ secret: fakeSecret, callIndex: calls }));
    });
    vi.stubGlobal("fetch", fetchMock);
    clearSuperfishCache();

    // `/credentials/.../reveal` is NOT matched by api.ts's legacy `/companion|/library` bypass prefix —
    // proving the cache.ts layer itself blocks SWR writes and single-flight sharing.
    const revealPath = "/credentials/cred_demo_1/reveal";
    const results = await Promise.all([
      fetchSuperfish<{ secret: string }>(revealPath),
      fetchSuperfish<{ secret: string }>(revealPath),
      fetchSuperfish<{ secret: string }>(revealPath),
    ]);

    expect(results.every((r) => r.ok)).toBe(true);
    expect(calls).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(seenInit.length).toBe(3);
    for (const init of seenInit) {
      expect(init.cache).toBe("no-store");
    }

    // Sequential fourth call still hits network (never served from SWR).
    const fourth = await fetchSuperfish<{ secret: string }>(revealPath);
    expect(fourth.ok && fourth.data.callIndex === 4).toBe(true);
    expect(calls).toBe(4);

    // Inspect every cache container and Web Storage: no secret value or credential key persisted.
    expect(peekSuperfishCache(revealPath)).toBeUndefined();
    expect(superfishCacheKeys()).not.toContain(revealPath);
    expect(superfishInflightKeys()).not.toContain(revealPath);
    expect(JSON.stringify(superfishCacheKeys())).not.toContain(fakeSecret);
    expect(JSON.stringify(superfishInflightKeys())).not.toContain(fakeSecret);

    // Pre-seed unrelated host preference to prove cache code neither writes secrets nor wipes host storage.
    window.localStorage.setItem("host_theme_pref", "dark-blue");
    window.sessionStorage.setItem("host_session_flag", "1");
    await fetchSuperfish<{ secret: string }>("/settings/password-policy");
    for (const storage of [window.localStorage, window.sessionStorage]) {
      for (let i = 0; i < storage.length; i += 1) {
        const k = storage.key(i) ?? "";
        const v = storage.getItem(k) ?? "";
        expect(`${k}${v}`).not.toContain(fakeSecret);
      }
    }
    expect(window.localStorage.length).toBe(1);
    expect(window.localStorage.getItem("host_theme_pref")).toBe("dark-blue");
    expect(window.sessionStorage.length).toBe(1);
    expect(window.sessionStorage.getItem("host_session_flag")).toBe("1");
  });

  it("项目修改经 invalidateSuperfishByMutation 同时失效关联 /bots 缓存条目并递增 epoch（跨页同步删后消失）", () => {
    writeSuperfishCache("/projects/p1", entryOf("old-p1"));
    writeSuperfishCache("/bots", entryOf("bots-referencing-project"));
    const pInFlight = Promise.resolve("p");
    const bInFlight = Promise.resolve("b");
    trackSuperfishInflight("/projects/p1", pInFlight);
    trackSuperfishInflight("/bots/b1", bInFlight);
    const epochBefore = superfishCacheEpoch();

    invalidateSuperfishByMutation("/projects/p1/archive");

    // Cached entries across mapped fan-out are dropped immediately.
    expect(peekSuperfishCache("/projects/p1")).toBeUndefined();
    expect(peekSuperfishCache("/bots")).toBeUndefined();
    // Own-domain in-flight dropped; unrelated domain's in-flight promise preserved (o02 contract).
    expect(peekSuperfishInflight("/projects/p1")).toBeUndefined();
    expect(peekSuperfishInflight("/bots/b1")).toBe(bInFlight);
    // Epoch bumped so any pre-write response cannot repopulate cache.
    expect(superfishCacheEpoch()).toBeGreaterThan(epochBefore);
  });
});

describe("WP9 backward compatibility with o02-swr-cache", () => {
  it("保留 o02 断言的跨域前缀与基础导出行为", () => {
    expect(resolveSuperfishInvalidationPrefixes("/projects/p1/memberships/m1/runtime-node")).toContain("/stations");
    expect(resolveSuperfishInvalidationPrefixes("/rooms/r1/messages")).toContain("/stations");
    expect(resolveSuperfishInvalidationPrefixes("/storage/reconcile")).toContain("/vault");
    expect(resolveSuperfishInvalidationPrefixes("/corpus/overview")).toContain("/vault");

    expect(uiMemory.lastActiveTab).toBeTypeOf("string");
    expect(resolveSuperfishTimeoutMs("/settings/theme")).toBe(12_000);
    expect(resolveSuperfishStaleTimeMs("/settings/overview")).toBe(30_000);
    writeSuperfishCache("/normal-cache-key", entryOf("ok"));
    expect(peekSuperfishCache("/normal-cache-key")?.data).toBe("ok");
  });
});
