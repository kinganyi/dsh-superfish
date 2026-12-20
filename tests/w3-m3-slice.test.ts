/**
 * Wave-3 ADR-1 single-responsibility slice regression — `ContextInjectionStore`.
 *
 * Proves that the extracted `assembleInjectContext` implementation (moved out of
 * `M3MemoryVaultStore` into `m3-context-injection-store.ts`) keeps the original behavior through
 * the unchanged facade API:
 *  - facade delegation / null-BOT boundary;
 *  - scope-fair quota floors + spillover, ai_visible & scope isolation;
 *  - scoped FTS query path + bounded LIKE fallback (escape + >256-byte skip);
 *  - atomic `mem_access` / `access_count` / `mem_utility` logging and `recordAccess:false` purity;
 *  - KV-cache-safe prompt assembly (persona, mounted functions, project goal, labels).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import { M3MemoryVaultStore } from "../src/storage/m3-memory-vault-store.ts";
import { ContextInjectionStore } from "../src/storage/m3-context-injection-store.ts";

type Listener = (...args: unknown[]) => unknown;

function createFakeHostContext() {
  return {
    on(_event: string, _listener: Listener, _options?: unknown): () => void {
      return () => {};
    },
    get(_name: string): unknown {
      return undefined;
    },
    webServer: { register: () => () => {} },
    logger: { info() {}, warn() {}, error() {} },
  };
}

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

interface SliceRig {
  handle: SuperfishRuntimeHandle;
  m3: M3MemoryVaultStore;
  controlDb: DbLike;
  memoryDb: DbLike;
}

function newRig(): SliceRig {
  const dir = mkdtempSync(join(tmpdir(), "sf-w3-m3-slice-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const handle = applyForTest(createFakeHostContext() as never, { dataDir: dir, aiWorkerEnabled: false });
  cleanup.push(() => handle.dispose());
  const storage = (
    handle.engine as unknown as {
      storage: { m3: M3MemoryVaultStore; controlDb: DbLike; memoryDb: DbLike };
    }
  ).storage;
  return { handle, m3: storage.m3, controlDb: storage.controlDb, memoryDb: storage.memoryDb };
}

function expectOk<T>(
  res: { ok: boolean; data?: T; code?: string; message?: string },
  label: string,
): T {
  if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
  return res.data as T;
}

describe("W3 M3 ContextInjection slice — facade compatibility & delegation", () => {
  it("keeps assembleInjectContext on the facade and delegates to ContextInjectionStore", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    const bot = expectOk<{ botId: string }>(
      engine.createBot({ name: "切片委托BOT", whenText: "委托验证场景" }, "owner"),
      "createBot",
    );

    expect(rig.m3).toBeInstanceOf(M3MemoryVaultStore);
    const ctxStore = (rig.m3 as unknown as { contextInjection: ContextInjectionStore }).contextInjection;
    expect(ctxStore).toBeInstanceOf(ContextInjectionStore);
    expect(typeof rig.m3.assembleInjectContext).toBe("function");

    // Missing BOT boundary: storage facade returns null; the engine wrapper maps BOT_NOT_FOUND.
    expect(rig.m3.assembleInjectContext({ botId: "missing-bot", recordAccess: false })).toBeNull();
    expect(engine.assembleInjectContext({ botId: "missing-bot", recordAccess: false })).toMatchObject({
      ok: false,
      code: "BOT_NOT_FOUND",
    });

    const spy = vi.spyOn(ctxStore, "assembleInjectContext");
    const viaFacade = rig.m3.assembleInjectContext({ botId: bot.botId, recordAccess: false });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({ botId: bot.botId, recordAccess: false }));
    spy.mockRestore();

    const viaStore = ctxStore.assembleInjectContext({ botId: bot.botId, recordAccess: false });
    expect(viaFacade).not.toBeNull();
    expect(viaFacade).toEqual(viaStore);
    expect(viaFacade!.staticPrefix).toContain("切片委托BOT");
    expect(viaFacade!.injectedMemoryIds).toEqual([]);

    const viaEngine = engine.assembleInjectContext({ botId: bot.botId, recordAccess: false });
    expect(viaEngine.ok).toBe(true);
    if (viaEngine.ok) expect(viaEngine.data).toEqual(viaFacade);
  });
});

describe("W3 M3 ContextInjection slice — scope-fair selection", () => {
  it("keeps quota floors, spillover, visibility and scope isolation for query and non-query paths", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    const bot = expectOk<{ botId: string }>(
      engine.createBot({ name: "切片配额BOT" }, "owner"),
      "createBot",
    );
    const proj = expectOk<{ projectId: string; key: string }>(
      engine.createProject({ name: "切片配额项目", type: "code" }, "owner"),
      "createProject",
    );
    const sess = expectOk<{ sessionUid: string }>(
      engine.upsertSession({
        host: "dsh",
        sessionId: "w3-m3-slice-quota-session",
        botId: bot.botId,
        projectId: proj.projectId,
      }),
      "upsertSession",
    );

    const sets = {
      bot: new Set<string>(),
      session: new Set<string>(),
      project: new Set<string>(),
      hidden: new Set<string>(),
    };
    const write = (input: Parameters<typeof engine.writeMemory>[0], bucket: keyof typeof sets): string => {
      const data = expectOk<{ entry: { entryId: string } }>(engine.writeMemory(input), "writeMemory");
      sets[bucket].add(data.entry.entryId);
      return data.entry.entryId;
    };

    for (let i = 0; i < 10; i += 1) {
      write(
        {
          botId: bot.botId,
          kind: "lesson",
          title: `切片BOT记忆${i}`,
          body: `w3slicequota 令牌 BOT 记忆 ${i}`,
          aiVisible: true,
          createdByKind: "bot",
          createdById: bot.botId,
        },
        "bot",
      );
    }
    for (let i = 0; i < 3; i += 1) {
      write(
        {
          scopeKind: "session",
          scopeId: sess.sessionUid,
          botId: bot.botId,
          kind: "episode",
          title: `切片会话记忆${i}`,
          body: `w3slicequota 令牌 会话 记忆 ${i}`,
          aiVisible: true,
          createdByKind: "bot",
          createdById: bot.botId,
        },
        "session",
      );
    }
    for (let i = 0; i < 8; i += 1) {
      write(
        {
          scopeKind: "project",
          scopeId: proj.projectId,
          kind: "fact",
          title: `切片项目记忆${i}`,
          body: `w3slicequota 令牌 项目 记忆 ${i}`,
          aiVisible: true,
          createdByKind: "human",
          createdById: "owner",
        },
        "project",
      );
    }
    write(
      {
        scopeKind: "project",
        scopeId: proj.projectId,
        kind: "fact",
        title: "切片私密项目记忆",
        body: "w3slicequota 令牌 私密 不可注入",
        aiVisible: false,
        createdByKind: "human",
        createdById: "owner",
      },
      "hidden",
    );

    const countScopes = (ids: readonly string[]) => ({
      bot: ids.filter((id) => sets.bot.has(id)).length,
      session: ids.filter((id) => sets.session.has(id)).length,
      project: ids.filter((id) => sets.project.has(id)).length,
    });
    const activePrivateRows = Number(
      rig.memoryDb
        .prepare("SELECT count(*) AS n FROM mem_entries WHERE status = 'active' AND ai_visible = 0")
        .get()?.n ?? 0,
    );

    for (const query of [undefined, "w3slicequota令牌"] as const) {
      const r = rig.m3.assembleInjectContext({
        botId: bot.botId,
        projectId: proj.projectId,
        sessionUid: sess.sessionUid,
        query,
        maxMemories: 5,
        recordAccess: false,
      });
      expect(r, `inject failed for query=${String(query)}`).not.toBeNull();
      const ids = r!.injectedMemoryIds;
      expect(ids).toHaveLength(5);
      expect(new Set(ids).size).toBe(5);
      expect(countScopes(ids)).toEqual({ bot: 2, session: 1, project: 2 });
      expect(ids.some((id) => sets.hidden.has(id))).toBe(false);
      expect(r!.excludedPrivateCount).toBe(activePrivateRows);
      expect(r!.dynamicContext).toContain("切片项目记忆");
      expect(r!.dynamicContext).toContain("切片会话记忆");
      expect(r!.dynamicContext).not.toContain("切片私密项目记忆");
    }

    const edgeExpected: Array<[number, { bot: number; session: number; project: number }]> = [
      [1, { bot: 0, session: 0, project: 1 }],
      [2, { bot: 0, session: 1, project: 1 }],
      [3, { bot: 1, session: 1, project: 1 }],
      [4, { bot: 1, session: 1, project: 2 }],
    ];
    for (const [budget, expected] of edgeExpected) {
      const r = rig.m3.assembleInjectContext({
        botId: bot.botId,
        projectId: proj.projectId,
        sessionUid: sess.sessionUid,
        maxMemories: budget,
        recordAccess: false,
      });
      expect(r!.injectedMemoryIds).toHaveLength(budget);
      expect(countScopes(r!.injectedMemoryIds)).toEqual(expected);
    }

    // Budget clamp: maxMemories is clamped to [1, 12].
    const clampedHigh = rig.m3.assembleInjectContext({
      botId: bot.botId,
      projectId: proj.projectId,
      sessionUid: sess.sessionUid,
      maxMemories: 999,
      recordAccess: false,
    });
    expect(clampedHigh!.injectedMemoryIds).toHaveLength(12);
    expect(new Set(clampedHigh!.injectedMemoryIds).size).toBe(12);
    const clampedLow = rig.m3.assembleInjectContext({
      botId: bot.botId,
      projectId: proj.projectId,
      sessionUid: sess.sessionUid,
      maxMemories: 0,
      recordAccess: false,
    });
    expect(clampedLow!.injectedMemoryIds).toHaveLength(1);
    expect(countScopes(clampedLow!.injectedMemoryIds)).toEqual({ bot: 0, session: 0, project: 1 });

    const botOnly = rig.m3.assembleInjectContext({
      botId: bot.botId,
      projectId: proj.projectId,
      sessionUid: sess.sessionUid,
      mode: "bot-only",
      maxMemories: 5,
      recordAccess: false,
    });
    expect(botOnly!.injectedMemoryIds).toHaveLength(5);
    expect(botOnly!.injectedMemoryIds.every((id) => sets.bot.has(id))).toBe(true);
    expect(botOnly!.dynamicContext).not.toContain("## 当前项目");

    const noProject = rig.m3.assembleInjectContext({
      botId: bot.botId,
      projectId: null,
      sessionUid: sess.sessionUid,
      maxMemories: 5,
      recordAccess: false,
    });
    expect(countScopes(noProject!.injectedMemoryIds).project).toBe(0);
    expect(countScopes(noProject!.injectedMemoryIds).session).toBeGreaterThan(0);
    expect(noProject!.dynamicContext).not.toContain("切片项目记忆");

    const noSession = rig.m3.assembleInjectContext({
      botId: bot.botId,
      projectId: proj.projectId,
      sessionUid: null,
      maxMemories: 5,
      recordAccess: false,
    });
    expect(countScopes(noSession!.injectedMemoryIds).session).toBe(0);
    expect(countScopes(noSession!.injectedMemoryIds).project).toBeGreaterThan(0);

    // Project key (not only project_id) resolves the same project scope.
    const byKey = rig.m3.assembleInjectContext({
      botId: bot.botId,
      projectId: proj.key,
      sessionUid: sess.sessionUid,
      maxMemories: 5,
      recordAccess: false,
    });
    expect(countScopes(byKey!.injectedMemoryIds)).toEqual({ bot: 2, session: 1, project: 2 });

    const otherBot = expectOk<{ botId: string }>(
      engine.createBot({ name: "切片旁观BOT" }, "owner"),
      "createBot other",
    );
    for (const query of [undefined, "w3slicequota令牌"] as const) {
      const other = rig.m3.assembleInjectContext({
        botId: otherBot.botId,
        query,
        maxMemories: 5,
        recordAccess: false,
      });
      expect(other!.injectedMemoryIds).toEqual([]);
    }
  });
});

describe("W3 M3 ContextInjection slice — query retrieval boundaries", () => {
  it("keeps scoped FTS hits and bounded LIKE fallback (escape %, skip >256-byte queries)", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    const bot = expectOk<{ botId: string }>(
      engine.createBot({ name: "切片检索BOT" }, "owner"),
      "createBot",
    );
    const write = (title: string, body: string, aiVisible = true): string => {
      const data = expectOk<{ entry: { entryId: string } }>(
        engine.writeMemory({
          botId: bot.botId,
          kind: "lesson",
          title,
          body,
          aiVisible,
          createdByKind: "bot",
          createdById: bot.botId,
        }),
        "writeMemory",
      );
      return data.entry.entryId;
    };

    const ftsHit = write("量子部署手册", "量子部署流程说明");
    const ftsMiss = write("无关记录", "普通内容");
    const hiddenHit = write("量子部署私密", "量子部署私密内容", false);

    let r = rig.m3.assembleInjectContext({
      botId: bot.botId,
      query: "量子部署",
      recordAccess: false,
    });
    expect(r!.injectedMemoryIds).toEqual([ftsHit]);
    expect(r!.injectedMemoryIds).not.toContain(ftsMiss);
    expect(r!.injectedMemoryIds).not.toContain(hiddenHit);
    expect(r!.dynamicContext).toContain("量子部署流程说明");

    // Query tokenizes to zero FTS terms -> scoped SQL LIKE fallback matches literal punctuation.
    const bangHit = write("感叹记录", "发布闸门 !!! 通过");
    write("无标点记录", "发布闸门 通过");
    r = rig.m3.assembleInjectContext({ botId: bot.botId, query: "!!!", recordAccess: false });
    expect(r!.injectedMemoryIds).toEqual([bangHit]);

    // LIKE wildcard characters are escaped: a literal "%" query must not match every row.
    const percentHit = write("进度记录", "进度 100% 已完成");
    r = rig.m3.assembleInjectContext({ botId: bot.botId, query: "%", recordAccess: false });
    expect(r!.injectedMemoryIds).toEqual([percentHit]);

    // >256-byte queries stay bounded: FTS miss does NOT degrade into a LIKE table scan.
    r = rig.m3.assembleInjectContext({
      botId: bot.botId,
      query: "z".repeat(257),
      recordAccess: false,
    });
    expect(r!.injectedMemoryIds).toEqual([]);
    expect(r!.dynamicContext).not.toContain("相关历史记忆");
  });
});

describe("W3 M3 ContextInjection slice — audit & transaction boundary", () => {
  it("keeps recordAccess purity, mem_access/access_count/mem_utility writes, and atomic rollback on failure", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    const bot = expectOk<{ botId: string }>(
      engine.createBot({ name: "切片审计BOT" }, "owner"),
      "createBot",
    );
    const proj = expectOk<{ projectId: string }>(
      engine.createProject({ name: "切片审计项目", type: "code" }, "owner"),
      "createProject",
    );
    const sess = expectOk<{ sessionUid: string }>(
      engine.upsertSession({
        host: "dsh",
        sessionId: "w3-m3-slice-audit-session",
        botId: bot.botId,
        projectId: proj.projectId,
      }),
      "upsertSession",
    );
    for (const [i, suffix] of ["一", "二"].entries()) {
      expectOk(
        engine.writeMemory({
          botId: bot.botId,
          kind: "lesson",
          title: `审计切片记忆${suffix}`,
          body: `w3sliceaudit 第${i + 1}条`,
          aiVisible: true,
          createdByKind: "bot",
          createdById: bot.botId,
        }),
        "writeMemory",
      );
    }

    const countAccess = (): number =>
      Number(rig.memoryDb.prepare("SELECT count(*) AS n FROM mem_access WHERE action = 'inject'").get()?.n ?? 0);
    const entryState = (id: string): Record<string, unknown> =>
      rig.memoryDb
        .prepare("SELECT access_count, last_accessed_at FROM mem_entries WHERE entry_id = ?")
        .get(id)!;
    const utility = (id: string): Record<string, unknown> | undefined =>
      rig.memoryDb
        .prepare("SELECT uses, successes, failures, failure_streak, last_used_at FROM mem_utility WHERE entry_id = ?")
        .get(id);
    const call = (recordAccess?: boolean) =>
      rig.m3.assembleInjectContext({
        botId: bot.botId,
        projectId: proj.projectId,
        sessionUid: sess.sessionUid,
        mode: "bot-only",
        maxMemories: 2,
        ...(recordAccess === undefined ? {} : { recordAccess }),
      });

    // Snapshot utility rows that `writeMemory` may have created (uses may start at 0).
    const baselineUtility = new Map(
      rig.memoryDb
        .prepare("SELECT entry_id, uses, last_used_at FROM mem_utility")
        .all()
        .map((r) => [String(r.entry_id), { uses: Number(r.uses), lastUsedAt: r.last_used_at ?? null }]),
    );

    // Pure preview: no mem_access insert, no access_count increment, no mem_utility bump.
    const preview = call(false);
    expect(preview!.injectedMemoryIds).toHaveLength(2);
    expect(countAccess()).toBe(0);
    for (const id of preview!.injectedMemoryIds) {
      expect(Number(entryState(id).access_count)).toBe(0);
      expect(entryState(id).last_accessed_at ?? null).toBeNull();
      const base = baselineUtility.get(id);
      expect(Number(utility(id)?.uses ?? 0)).toBe(base?.uses ?? 0);
      expect(utility(id)?.last_used_at ?? null).toBe(base?.lastUsedAt ?? null);
    }

    // Default (recordAccess omitted) logs one atomic 'inject' access per selected memory.
    const first = call();
    expect(first).toEqual(preview);
    expect(countAccess()).toBe(2);
    const rows = rig.memoryDb
      .prepare("SELECT * FROM mem_access WHERE action = 'inject' ORDER BY ts ASC, access_id ASC")
      .all();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.actor_kind).toBe("bot");
      expect(row.actor_id).toBe(bot.botId);
      expect(row.session_uid).toBe(sess.sessionUid);
      expect(row.context_json).toBe(JSON.stringify({ projectId: proj.projectId }));
      expect(typeof row.trace_id).toBe("string");
    }
    expect(rows[0]!.trace_id).toBe(rows[1]!.trace_id);
    expect(rows[0]!.trace_id).not.toBe(rows[1]!.access_id);
    const accessTs = String(rows[0]!.ts);
    for (const id of first!.injectedMemoryIds) {
      expect(Number(entryState(id).access_count)).toBe(1);
      expect(String(entryState(id).last_accessed_at)).toBe(accessTs);
      const u = utility(id)!;
      expect(u).toBeDefined();
      expect(Number(u.uses)).toBe((baselineUtility.get(id)?.uses ?? 0) + 1);
      expect(Number(u.successes)).toBe(0);
      expect(Number(u.failures)).toBe(0);
      expect(Number(u.failure_streak)).toBe(0);
      expect(String(u.last_used_at)).toBe(accessTs);
    }

    const second = call();
    expect(countAccess()).toBe(4);
    for (const id of second!.injectedMemoryIds) {
      expect(Number(entryState(id).access_count)).toBe(2);
      expect(Number(utility(id)!.uses)).toBe((baselineUtility.get(id)?.uses ?? 0) + 2);
    }

    // Atomicity: abort on the SECOND selected entry's mem_access insert -> the first entry's
    // access_count / mem_utility increments must roll back with the failed transaction.
    const failEntryId = String(second!.injectedMemoryIds[1]!);
    const beforeAccess = countAccess();
    const before = new Map(
      second!.injectedMemoryIds.map((id) => [
        id,
        { count: Number(entryState(id).access_count), uses: Number(utility(id)!.uses) },
      ]),
    );
    rig.memoryDb.exec(
      `CREATE TRIGGER w3_slice_inject_abort BEFORE INSERT ON mem_access
       WHEN NEW.action = 'inject' AND NEW.entry_id = '${failEntryId}'
       BEGIN SELECT RAISE(ABORT, 'w3-slice-audit-abort'); END;`,
    );
    try {
      expect(() => call()).toThrow();
    } finally {
      rig.memoryDb.exec("DROP TRIGGER IF EXISTS w3_slice_inject_abort");
    }
    expect(countAccess()).toBe(beforeAccess);
    for (const id of second!.injectedMemoryIds) {
      expect(Number(entryState(id).access_count)).toBe(before.get(id)!.count);
      expect(Number(utility(id)!.uses)).toBe(before.get(id)!.uses);
    }

    // After the fault is removed, normal audit logging resumes.
    const third = call();
    expect(third!.injectedMemoryIds).toEqual(second!.injectedMemoryIds);
    expect(countAccess()).toBe(beforeAccess + 2);
  });
});

describe("W3 M3 ContextInjection slice — prompt assembly", () => {
  it("keeps persona/version text, mounted functions, project goal excerpt, scope labels and static-prefix stability", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    const bot = expectOk<{ botId: string }>(
      engine.createBot(
        {
          name: "切片提示词BOT",
          whenText: "审计切片场景",
          expectedText: "等价回执",
          avoidText: "不得改写语义",
        },
        "owner",
      ),
      "createBot",
    );
    const fn = expectOk<{ functionId: string }>(
      engine.createFunction(
        {
          slug: "slice-context-fn",
          name: "切片注入职能",
          summary: "提供切片注入验证摘要",
          level: "L2",
          status: "published",
          covers: ["交付"],
          doesNotCover: ["不负责最终验收"],
          body: "按切片验证注入上下文等价。",
        },
        "owner",
      ),
      "createFunction",
    );
    expectOk(
      engine.mountBotFunction(bot.botId, fn.functionId, "切片注入挂载", "owner"),
      "mountBotFunction",
    );
    const proj = expectOk<{ projectId: string; key: string }>(
      engine.createProject({ name: "切片提示项目", type: "code" }, "owner"),
      "createProject",
    );
    expectOk(
      engine.saveProjectGoal(proj.key, "切片目标", "目标摘要：交付可审计的 ContextInjection 切片。", "owner"),
      "saveProjectGoal",
    );
    const sess = expectOk<{ sessionUid: string }>(
      engine.upsertSession({
        host: "dsh",
        sessionId: "w3-m3-slice-prompt-session",
        botId: bot.botId,
        projectId: proj.projectId,
      }),
      "upsertSession",
    );

    const write = (input: Parameters<typeof engine.writeMemory>[0]): string =>
      expectOk<{ entry: { entryId: string } }>(engine.writeMemory(input), "writeMemory").entry.entryId;

    write({
      botId: bot.botId,
      kind: "lesson",
      title: "BOT切片经验",
      body: "w3prompt 切片 BOT 经验正文",
      aiVisible: true,
      createdByKind: "bot",
      createdById: bot.botId,
    });
    write({
      scopeKind: "session",
      scopeId: sess.sessionUid,
      botId: bot.botId,
      kind: "episode",
      title: "会话切片现场",
      body: "w3prompt 会话 现场正文",
      aiVisible: true,
      createdByKind: "bot",
      createdById: bot.botId,
    });
    write({
      scopeKind: "project",
      scopeId: proj.projectId,
      kind: "fact",
      title: "项目切片事实",
      body: "w3prompt 项目 事实正文",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    });
    write({
      scopeKind: "project",
      scopeId: proj.projectId,
      kind: "fact",
      title: "项目隐私切片",
      body: "w3prompt 隐私 绝不注入",
      aiVisible: false,
      createdByKind: "human",
      createdById: "owner",
    });

    const activePrivateRows = Number(
      rig.memoryDb
        .prepare("SELECT count(*) AS n FROM mem_entries WHERE status = 'active' AND ai_visible = 0")
        .get()?.n ?? 0,
    );

    // Project resolved by key; sessionUid is trimmed before scope matching.
    const full = rig.m3.assembleInjectContext({
      botId: bot.botId,
      projectId: proj.key,
      sessionUid: `  ${sess.sessionUid}  `,
      recordAccess: false,
    });
    expect(full).not.toBeNull();
    expect(full!.staticPrefix).toContain("# SuperFish BOT 身份：切片提示词BOT");
    expect(full!.staticPrefix).toContain("- 适用场景：审计切片场景");
    expect(full!.staticPrefix).toContain("- 期望产出：等价回执");
    expect(full!.staticPrefix).toContain("- 红线禁忌：不得改写语义");
    expect(full!.staticPrefix).toContain("## 已挂载上线职能");
    expect(full!.staticPrefix).toContain("- **切片注入职能** (`skill:slice-context-fn`): 提供切片注入验证摘要");
    expect(full!.dynamicContext).toContain("## 当前项目：切片提示项目");
    expect(full!.dynamicContext).toContain("目标摘要：交付可审计的 ContextInjection 切片。");
    expect(full!.dynamicContext).toContain("[项目记忆 · fact] **项目切片事实**");
    expect(full!.dynamicContext).toContain("[当前会话 · episode] **会话切片现场**");
    expect(full!.dynamicContext).toContain("[BOT共享 · lesson] **BOT切片经验**");
    expect(full!.dynamicContext).not.toContain("项目隐私切片");
    expect(full!.dynamicContext).not.toContain("绝不注入");
    expect(full!.excludedPrivateCount).toBe(activePrivateRows);
    expect(full!.excludedPrivateCount).toBeGreaterThanOrEqual(1);
    expect(full!.injectedMemoryIds).toHaveLength(3);

    // Static prefix stays invariant across query / mode changes (KV-cache safety).
    const withQuery = rig.m3.assembleInjectContext({
      botId: bot.botId,
      projectId: proj.key,
      sessionUid: sess.sessionUid,
      query: "w3prompt",
      recordAccess: false,
    });
    expect(withQuery!.staticPrefix).toBe(full!.staticPrefix);
    expect(withQuery!.injectedMemoryIds).toHaveLength(3);
    const botOnly = rig.m3.assembleInjectContext({
      botId: bot.botId,
      projectId: proj.key,
      sessionUid: sess.sessionUid,
      mode: "bot-only",
      recordAccess: false,
    });
    expect(botOnly!.staticPrefix).toBe(full!.staticPrefix);
    expect(botOnly!.dynamicContext).not.toContain("## 当前项目");
    expect(botOnly!.dynamicContext).not.toContain("项目切片事实");
    expect(botOnly!.injectedMemoryIds).toHaveLength(1);
    expect(botOnly!.dynamicContext).toContain("BOT切片经验");

    // No projectId => no project heading, goal or project-scope memory leaks in.
    const noProject = rig.m3.assembleInjectContext({
      botId: bot.botId,
      projectId: "   ",
      sessionUid: sess.sessionUid,
      recordAccess: false,
    });
    expect(noProject!.dynamicContext).not.toContain("当前项目");
    expect(noProject!.dynamicContext).not.toContain("目标摘要");
    expect(noProject!.dynamicContext).not.toContain("项目切片事实");
    expect(noProject!.dynamicContext).toContain("会话切片现场");
    expect(noProject!.dynamicContext).toContain("BOT切片经验");
  });
});
