/**
 * Wave-3 ADR-1 single-responsibility slice regression — `FederatedSearchStore`.
 *
 * Proves that the extracted federated-search implementation (moved out of
 * `M3MemoryVaultStore` into `m3-federated-search-store.ts`) keeps the original behavior
 * through the unchanged facade API:
 *  - facade delegation, preview guard, QUERY_TOO_LONG and empty-plan boundaries;
 *  - `mem_fts` + `mem_chunk_fts` union dedupe, filterRow, TS coverage filter, degraded warning;
 *  - Memory / Vault / Corpus fan-out, KB-10 corpus isolation (`authoritative=false`),
 *    ai_visible + privacy tier + project + subagent + analyst filters, sharedPreview,
 *    bucket quota balancing, cold-corpus cascade dedupe;
 *  - `mem_access` ('search_hit') + `sf_corpus_access_log` ('search') audit transactions,
 *    mem_utility bump, rollback on injected trigger failure and post-failure resume;
 *  - unchanged facade `resolveProvenance2Hop` (links + project edge + hop2 + cycle guard).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyForTest, openSqlite, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import { M3MemoryVaultStore } from "../src/storage/m3-memory-vault-store.ts";
import { FederatedSearchStore } from "../src/storage/m3-federated-search-store.ts";
import { sha256Hex } from "../src/domain/hashing.ts";
import { buildMatchPlan, type FederatedSearchHit } from "../src/domain/search-provenance.ts";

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

interface Rig {
  readonly dir: string;
  readonly handle: SuperfishRuntimeHandle;
  readonly engine: SuperfishRuntimeHandle["engine"];
  readonly m3: M3MemoryVaultStore;
  readonly federated: FederatedSearchStore;
  readonly controlDb: DbLike;
  readonly memoryDb: DbLike;
  readonly corpusDb: DbLike;
}

function newRig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), "sf-w3-m3-federated-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const handle = applyForTest(createFakeHostContext() as never, { dataDir: dir, aiWorkerEnabled: false });
  cleanup.push(() => handle.dispose());
  const storage = (
    handle.engine as unknown as {
      storage: {
        m3: M3MemoryVaultStore;
        controlDb: DbLike;
        memoryDb: DbLike;
        corpusDb: DbLike;
      };
    }
  ).storage;
  const federated = (storage.m3 as unknown as { federatedSearch: FederatedSearchStore }).federatedSearch;
  return {
    dir,
    handle,
    engine: handle.engine,
    m3: storage.m3,
    federated,
    controlDb: storage.controlDb,
    memoryDb: storage.memoryDb,
    corpusDb: storage.corpusDb,
  };
}

type RawDb = ReturnType<typeof openSqlite>;

/** Opens a writable handle on the temp corpus DB so fixtures can insert rows, closing before dispose. */
function openCorpusRw(rig: Rig): RawDb {
  const rw = openSqlite(join(rig.dir, "corpus.sqlite"));
  cleanup.push(() => rw.close());
  return rw;
}

function expectOk<T>(
  res: { ok: boolean; data?: T; code?: string; message?: string },
  label: string,
): T {
  if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
  return res.data as T;
}

function writeMem(rig: Rig, input: Parameters<SuperfishRuntimeHandle["engine"]["writeMemory"]>[0]): string {
  return expectOk<{ entry: { entryId: string } }>(rig.handle.engine.writeMemory(input), "writeMemory").entry.entryId;
}

interface CorpusSessionSeed {
  readonly sessionId: string;
  readonly host?: string;
  readonly title?: string;
  readonly origin?: string;
  readonly delegationDepth?: number;
  readonly projectId?: string | null;
  readonly botId?: string | null;
  readonly sessionUid?: string | null;
  readonly privacyTier?: string;
}

function seedCorpusSession(rw: RawDb, s: CorpusSessionSeed): void {
  rw.prepare(
    `INSERT INTO corpus_session
     (host, session_id, sid8, title, origin, delegation_depth, project_id, bot_id, session_uid, privacy_tier)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    s.host ?? "dsh",
    s.sessionId,
    s.sessionId.slice(0, 8),
    s.title ?? `联邦语料会话 ${s.sessionId}`,
    s.origin ?? "main",
    s.delegationDepth ?? 0,
    s.projectId ?? null,
    s.botId ?? null,
    s.sessionUid ?? null,
    s.privacyTier ?? "owner_private",
  );
}

interface CorpusSegmentSeed {
  readonly sessionId: string;
  readonly loc: string;
  readonly text: string;
  readonly ftsTokens: string;
  readonly host?: string;
  readonly role?: string;
  readonly recordKind?: string;
  readonly shadowed?: number;
}

function seedCorpusSegment(rw: RawDb, s: CorpusSegmentSeed): number {
  const host = s.host ?? "dsh";
  const part = 0;
  const now = new Date().toISOString();
  const hash = sha256Hex(s.text);
  rw.prepare(
    `INSERT INTO corpus_segment
     (host, session_id, loc, part, role, occurred_at, text, chars, raw_sha256, stored_sha256,
      byte_from, byte_to, offset_space, shadowed, ingested_at, fts_tokens, record_kind)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'utf8', ?, ?, ?, ?)`,
  ).run(
    host,
    s.sessionId,
    s.loc,
    part,
    s.role ?? "assistant",
    now,
    s.text,
    s.text.length,
    hash,
    hash,
    Buffer.byteLength(s.text, "utf8"),
    s.shadowed ?? 0,
    now,
    s.ftsTokens,
    s.recordKind ?? "dialogue",
  );
  const row = rw
    .prepare("SELECT id FROM corpus_segment WHERE host = ? AND session_id = ? AND loc = ? AND part = ?")
    .get(host, s.sessionId, s.loc, part);
  return Number(row?.id);
}

function makeHit(
  overrides: Partial<FederatedSearchHit> & Pick<FederatedSearchHit, "source" | "id" | "title">,
): FederatedSearchHit {
  const source = overrides.source;
  return {
    authoritative: source !== "corpus",
    snippet: `${overrides.title} 片段`,
    scopeLabel: "历史语料（参考）· cold · user",
    aiVisible: true,
    score: 0.5,
    provenanceKind: source === "corpus" ? "corpus_segment" : "memory",
    ...overrides,
  };
}

function seedFederatedScene(rig: Rig) {
  const engine = rig.handle.engine;
  const bot = expectOk<{ botId: string }>(engine.createBot({ name: "联邦切片BOT" }, "owner"), "createBot");
  const proj = expectOk<{ projectId: string; key: string; name: string }>(
    engine.createProject({ name: "联邦切片项目", type: "code" }, "owner"),
    "createProject",
  );
  const otherProj = expectOk<{ projectId: string; key: string; name: string }>(
    engine.createProject({ name: "联邦切片旁项目", type: "code" }, "owner"),
    "createProject other",
  );
  const sess = expectOk<{ sessionUid: string }>(
    engine.upsertSession({
      host: "dsh",
      sessionId: "w3-fed-hot-session",
      botId: bot.botId,
      projectId: proj.projectId,
    }),
    "upsertSession",
  );
  const mem = {
    projVisible: writeMem(rig, {
      scopeKind: "project",
      scopeId: proj.projectId,
      kind: "fact",
      title: "联邦项目事实",
      body: "w3fedtoken 项目公开事实正文",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    }),
    projPrivate: writeMem(rig, {
      scopeKind: "project",
      scopeId: proj.projectId,
      kind: "fact",
      title: "联邦项目私密",
      body: "w3fedtoken 项目私密事实正文",
      aiVisible: false,
      createdByKind: "human",
      createdById: "owner",
    }),
    otherProj: writeMem(rig, {
      scopeKind: "project",
      scopeId: otherProj.projectId,
      kind: "fact",
      title: "联邦旁项目事实",
      body: "w3fedtoken 旁项目事实正文",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    }),
    session: writeMem(rig, {
      scopeKind: "session",
      scopeId: sess.sessionUid,
      botId: bot.botId,
      kind: "episode",
      title: "联邦会话现场",
      body: "w3fedtoken 会话现场正文",
      aiVisible: true,
      createdByKind: "bot",
      createdById: bot.botId,
    }),
  };
  const doc = expectOk<{ docId: string }>(
    engine.createVaultDoc({
      relPath: "fed/visible.md",
      content: "# 可见知识\n\nw3fedtoken 知识库公开段落",
      aiVisible: true,
      actorId: "owner",
    }),
    "createVaultDoc visible",
  );
  const docPrivate = expectOk<{ docId: string }>(
    engine.createVaultDoc({
      relPath: "fed/private.md",
      content: "# 私密知识\n\nw3fedtoken 知识库私密段落",
      aiVisible: false,
      actorId: "owner",
    }),
    "createVaultDoc private",
  );
  const analystSession = expectOk<{ sessionUid: string }>(
    engine.upsertSession({
      host: "dsh",
      sessionId: "w3fed-corpus-analyst",
      botId: bot.botId,
      projectId: proj.projectId,
    }),
    "upsertSession analyst",
  );
  rig.controlDb
    .prepare("UPDATE sf_sessions SET is_analyst = 1 WHERE session_id = ?")
    .run("w3fed-corpus-analyst");

  const rw = openCorpusRw(rig);
  seedCorpusSession(rw, {
    sessionId: "w3fed-corpus-main",
    title: "联邦主会话",
    projectId: proj.projectId,
    botId: bot.botId,
    privacyTier: "project_shared",
  });
  seedCorpusSession(rw, {
    sessionId: "w3fed-corpus-private",
    title: "联邦私密会话",
    projectId: proj.projectId,
    privacyTier: "owner_private",
  });
  seedCorpusSession(rw, {
    sessionId: "w3fed-corpus-sub",
    title: "联邦子代理会话",
    origin: "subagent",
    delegationDepth: 1,
    projectId: proj.projectId,
    privacyTier: "project_shared",
  });
  seedCorpusSession(rw, {
    sessionId: "w3fed-corpus-other",
    title: "联邦旁项目会话",
    projectId: otherProj.projectId,
    privacyTier: "project_shared",
  });
  seedCorpusSession(rw, {
    sessionId: "w3fed-corpus-analyst",
    title: "联邦分析会话语料",
    projectId: proj.projectId,
    sessionUid: analystSession.sessionUid,
    privacyTier: "project_shared",
  });
  const corpus = {
    public: seedCorpusSegment(rw, {
      sessionId: "w3fed-corpus-main",
      loc: "seq=1",
      text: "w3fedtoken 公开历史语料正文",
      ftsTokens: "w3fedtoken",
    }),
    private: seedCorpusSegment(rw, {
      sessionId: "w3fed-corpus-private",
      loc: "seq=1",
      text: "w3fedtoken 私密历史语料正文",
      ftsTokens: "w3fedtoken",
    }),
    subagent: seedCorpusSegment(rw, {
      sessionId: "w3fed-corpus-sub",
      loc: "seq=1",
      text: "w3fedtoken 子代理历史语料正文",
      ftsTokens: "w3fedtoken",
    }),
    otherProject: seedCorpusSegment(rw, {
      sessionId: "w3fed-corpus-other",
      loc: "seq=1",
      text: "w3fedtoken 旁项目历史语料正文",
      ftsTokens: "w3fedtoken",
    }),
    analyst: seedCorpusSegment(rw, {
      sessionId: "w3fed-corpus-analyst",
      loc: "seq=1",
      text: "w3fedtoken 分析会话语料正文",
      ftsTokens: "w3fedtoken",
    }),
    toolSummary: seedCorpusSegment(rw, {
      sessionId: "w3fed-corpus-main",
      loc: "seq=2",
      text: "w3fedtoken 工具摘要不得命中",
      ftsTokens: "w3fedtoken",
      recordKind: "tool_summary",
    }),
    shadowed: seedCorpusSegment(rw, {
      sessionId: "w3fed-corpus-main",
      loc: "seq=3",
      text: "w3fedtoken 已遮蔽片段不得命中",
      ftsTokens: "w3fedtoken",
      shadowed: 1,
    }),
  };
  return { bot, proj, otherProj, sess, mem, doc, docPrivate, corpus, rw };
}

describe("W3 M3 FederatedSearch slice — facade compatibility & delegation", () => {
  it("keeps searchFederated on the facade, delegates to FederatedSearchStore and preserves preview/query guards", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    expect(rig.m3).toBeInstanceOf(M3MemoryVaultStore);
    expect(rig.federated).toBeInstanceOf(FederatedSearchStore);
    expect(typeof rig.m3.searchFederated).toBe("function");

    const bot = expectOk<{ botId: string }>(engine.createBot({ name: "联邦委托BOT" }, "owner"), "createBot");
    const proj = expectOk<{ projectId: string }>(
      engine.createProject({ name: "联邦委托项目", type: "code" }, "owner"),
      "createProject",
    );
    const sharedId = writeMem(rig, {
      scopeKind: "project",
      scopeId: proj.projectId,
      kind: "fact",
      title: "联邦委托记忆",
      body: "w3feddelegate 委托令牌正文",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    });
    writeMem(rig, {
      scopeKind: "project",
      scopeId: proj.projectId,
      kind: "fact",
      title: "联邦作用域记忆",
      body: "w3feddelegate 作用域令牌正文",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    });

    const spy = vi.spyOn(rig.federated, "searchFederated");
    const params = {
      query: "w3feddelegate",
      caller: "human" as const,
      includeCorpus: false,
      scopeKind: "project",
      scopeId: proj.projectId,
    };
    const viaFacade = rig.m3.searchFederated(params);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(params);
    const viaStore = rig.federated.searchFederated(params);
    expect(viaFacade).toEqual(viaStore);
    spy.mockRestore();

    if (!viaFacade.ok) throw new Error(`facade search failed: ${viaFacade.code}`);
    expect(viaFacade.data.total).toBe(2);
    expect(viaFacade.data.countsBySource).toEqual({ memory: 2, vault: 0, corpus: 0, liveSession: 0 });
    const hit = viaFacade.data.hits.find((h) => h.id === sharedId);
    expect(hit).toMatchObject({
      source: "memory",
      authoritative: true,
      provenanceKind: "memory",
      aiVisible: true,
    });
    expect(hit!.scopeLabel).toContain("项目 · 联邦委托项目");
    expect(hit!.scopeLabel).toContain("事实");

    // Engine caller path is unchanged (same hits as the delegated facade call).
    const viaEngine = engine.searchFederated({
      query: "w3feddelegate",
      caller: "human",
      includeCorpus: false,
      scopeKind: "project",
      scopeId: proj.projectId,
    });
    expect(viaEngine.ok).toBe(true);
    if (viaEngine.ok) expect(viaEngine.data.hits).toEqual(viaFacade.data.hits);

    // sharedPreview guard: only AI-visible shared knowledge, no corpus, no live/extra/bot/session.
    expect(
      rig.m3.searchFederated({ query: "w3feddelegate", caller: "human", sharedPreview: true, includeCorpus: false }),
    ).toMatchObject({ ok: false, code: "INVALID_PREVIEW" });
    expect(
      rig.m3.searchFederated({
        query: "w3feddelegate",
        caller: "ai",
        sharedPreview: true,
        includeCorpus: false,
        liveSessionHits: [],
      }),
    ).toMatchObject({ ok: false, code: "INVALID_PREVIEW" });
    expect(
      rig.m3.searchFederated({
        query: "w3feddelegate",
        caller: "ai",
        sharedPreview: true,
        includeCorpus: false,
        botId: bot.botId,
      }),
    ).toMatchObject({ ok: false, code: "INVALID_PREVIEW" });
    expect(
      rig.m3.searchFederated({
        query: "w3feddelegate",
        caller: "ai",
        sharedPreview: true,
        includeCorpus: false,
        sessionUid: "any-session",
      }),
    ).toMatchObject({ ok: false, code: "INVALID_PREVIEW" });
    expect(
      rig.m3.searchFederated({
        query: "w3feddelegate",
        caller: "ai",
        sharedPreview: true,
        includeCorpus: false,
        extraCorpusHits: [makeHit({ source: "corpus", id: "x", title: "x" })],
      }),
    ).toMatchObject({ ok: false, code: "INVALID_PREVIEW" });

    // Valid shared preview: default visibility "scope" is filtered out; only "shared" remains.
    rig.memoryDb.prepare("UPDATE mem_entries SET visibility = 'shared' WHERE entry_id = ?").run(sharedId);
    const preview = rig.m3.searchFederated({
      query: "w3feddelegate",
      caller: "ai",
      sharedPreview: true,
      includeCorpus: false,
    });
    if (!preview.ok) throw new Error("shared preview should be ok");
    expect(preview.data.hits.map((h) => h.id)).toEqual([sharedId]);
    expect(preview.data.countsBySource).toEqual({ memory: 1, vault: 0, corpus: 0, liveSession: 0 });

    // Query guards: oversize query rejected with original code; punctuation-only query is empty-ok.
    const tooLong = rig.m3.searchFederated({ query: "a".repeat(4097), caller: "human" });
    expect(tooLong).toMatchObject({ ok: false, code: "QUERY_TOO_LONG" });
    const empty = rig.m3.searchFederated({ query: "  !!!  ...  ", caller: "human" });
    expect(empty).toMatchObject({
      ok: true,
      data: {
        query: "  !!!  ...  ",
        total: 0,
        hits: [],
        countsBySource: { memory: 0, vault: 0, corpus: 0, liveSession: 0 },
      },
    });
  });
});

describe("W3 M3 FederatedSearch slice — queryMemoryFtsUnion (dual FTS, coverage, filters)", () => {
  it("unions mem_fts + mem_chunk_fts with best-score dedupe, filterRow, coverage filter and empty-plan boundary", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    const bot = expectOk<{ botId: string }>(engine.createBot({ name: "联合检索BOT" }, "owner"), "createBot");
    const write = (title: string, body: string): string =>
      writeMem(rig, {
        botId: bot.botId,
        kind: "lesson",
        title,
        body,
        aiVisible: true,
        createdByKind: "bot",
        createdById: bot.botId,
      });

    const unionId = write("联合检索条目", "w3fedunion 独立令牌正文");
    const richId = write("覆盖矩阵甲", "w3fedcov alpha beta gamma 丰富正文");
    const sparseId = write("覆盖矩阵乙", "w3fedcov 稀疏正文");

    const plan = buildMatchPlan("w3fedunion");
    if (!plan.ok) throw new Error("plan should be ok");
    const warnings: string[] = [];
    const union = rig.federated.queryMemoryFtsUnion(plan, "e.status = 'active'", [], 50, { warnings });
    expect(warnings).toEqual([]);
    const target = union.entries.find((e) => String(e.row.entry_id) === unionId);
    expect(target).toBeDefined();
    expect(union.entries.filter((e) => String(e.row.entry_id) === unionId)).toHaveLength(1);
    const rawForTarget = union.rawRows.filter((r) => String(r.entry_id) === unionId);
    // Both mem_fts and mem_chunk_fts produced rows; the union keeps one entry with the best score.
    expect(rawForTarget.length).toBeGreaterThanOrEqual(2);
    expect(new Set(rawForTarget.map((r) => (r.tokens_title === undefined ? "fts" : "chunk"))).size).toBe(2);
    const rawScores = rawForTarget.map((r) => Math.abs(Number(r.rank ?? 0)));
    expect(target!.score).toBe(Math.max(...rawScores));
    expect(union.rawRows.length).toBeGreaterThanOrEqual(union.entries.length);
    expect(new Set(union.entries.map((e) => String(e.row.entry_id))).size).toBe(union.entries.length);

    // filterRow is applied to `entries` only; rawRows stay the raw SQL evidence rows.
    const filtered = rig.federated.queryMemoryFtsUnion(plan, "e.status = 'active'", [], 50, {
      filterRow: (r) => String(r.entry_id) !== unionId,
    });
    expect(filtered.entries.map((e) => String(e.row.entry_id))).not.toContain(unionId);
    expect(filtered.rawRows.map((r) => String(r.entry_id))).toContain(unionId);

    // Long OR query: FTS matches both rows via the shared token, TS coverage filter keeps only rich.
    const covPlan = buildMatchPlan("w3fedcov alpha beta gamma delta");
    if (!covPlan.ok) throw new Error("coverage plan should be ok");
    expect(covPlan.matchExpr).toContain(" OR ");
    const cov = rig.federated.queryMemoryFtsUnion(covPlan, "e.status = 'active'", [], 50);
    const covIds = cov.entries.map((e) => String(e.row.entry_id));
    expect(covIds).toContain(richId);
    expect(covIds).not.toContain(sparseId);
    expect(cov.rawRows.map((r) => String(r.entry_id))).toContain(sparseId);

    // Empty plan returns the exact empty shape and never touches SQLite.
    const emptyPlan = buildMatchPlan("!!!");
    if (!emptyPlan.ok) throw new Error("empty plan should be ok");
    expect(emptyPlan.empty).toBe(true);
    expect(emptyPlan.matchExpr).toBeNull();
    expect(rig.federated.queryMemoryFtsUnion(emptyPlan, "e.status = 'active'", [], 50)).toEqual({
      entries: [],
      rawRows: [],
    });
  });

  it("degrades to mem_fts only with a structured warning when mem_chunk_fts is unavailable", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    const bot = expectOk<{ botId: string }>(engine.createBot({ name: "退化检索BOT" }, "owner"), "createBot");
    const entryId = writeMem(rig, {
      botId: bot.botId,
      kind: "lesson",
      title: "退化检索条目",
      body: "w3fedchunk 退化令牌正文",
      aiVisible: true,
      createdByKind: "bot",
      createdById: bot.botId,
    });
    rig.memoryDb.exec("DROP TABLE mem_chunk_fts");

    const plan = buildMatchPlan("w3fedchunk");
    if (!plan.ok) throw new Error("plan should be ok");
    const warnings: string[] = [];
    const union = rig.federated.queryMemoryFtsUnion(plan, "e.status = 'active'", [], 50, { warnings });
    expect(warnings.some((w) => w.startsWith("mem_chunk_fts_unavailable:"))).toBe(true);
    expect(union.entries.map((e) => String(e.row.entry_id))).toEqual([entryId]);
    expect(union.rawRows.every((r) => r.tokens_title === undefined)).toBe(true);

    const res = rig.m3.searchFederated({ query: "w3fedchunk", caller: "human", includeCorpus: false });
    if (!res.ok) throw new Error("degraded federated search should stay ok");
    expect(res.data.hits.map((h) => h.id)).toEqual([entryId]);
    expect(res.data.warnings?.some((w) => w.startsWith("mem_chunk_fts_unavailable:"))).toBe(true);
  });
});

describe("W3 M3 FederatedSearch slice — multi-source fan-out, KB-10 isolation & quotas", () => {
  it("keeps memory/vault/corpus filters, KB-10 authoritative=false and sharedPreview semantics", () => {
    const rig = newRig();
    const s = seedFederatedScene(rig);

    // Human owner: sees ai_visible=0 memory/vault, owner-private corpus, hides subagent/analyst/tool/shadow.
    const human = rig.m3.searchFederated({
      query: "w3fedtoken",
      caller: "human",
      actorId: "owner",
      includeCorpus: true,
      limit: 20,
    });
    if (!human.ok) throw new Error("human search failed");
    expect(human.data.countsBySource).toEqual({ memory: 4, vault: 2, corpus: 3, liveSession: 0 });
    expect(human.data.total).toBe(9);
    const humanMemIds = human.data.hits.filter((h) => h.source === "memory").map((h) => h.id).sort();
    expect(humanMemIds).toEqual([s.mem.projVisible, s.mem.projPrivate, s.mem.otherProj, s.mem.session].sort());
    const humanVaultIds = human.data.hits.filter((h) => h.source === "vault").map((h) => h.id).sort();
    expect(humanVaultIds).toEqual([s.doc.docId, s.docPrivate.docId].sort());
    const humanCorpusIds = human.data.hits.filter((h) => h.source === "corpus").map((h) => h.id).sort();
    expect(humanCorpusIds).toEqual([String(s.corpus.public), String(s.corpus.private), String(s.corpus.otherProject)].sort());

    for (const h of human.data.hits) {
      if (h.source === "corpus") {
        expect(h.authoritative).toBe(false); // KB-10 hard isolation
        expect(h.provenanceKind).toBe("corpus_segment");
        expect(h.aiVisible).toBe(true);
        expect(typeof h.meta?.pointer).toBe("string");
        expect(h.meta?.pointer).toContain("corpus:");
      } else {
        expect(h.authoritative).toBe(true);
      }
      expect(h.snippet.length).toBeGreaterThan(0);
    }
    const pubHit = human.data.hits.find((h) => h.source === "corpus" && h.id === String(s.corpus.public))!;
    expect(pubHit.meta).toMatchObject({
      host: "dsh",
      sessionId: "w3fed-corpus-main",
      loc: "seq=1",
      part: 0,
      role: "assistant",
      privacyTier: "project_shared",
      projectId: s.proj.projectId,
    });
    const privHit = human.data.hits.find((h) => h.source === "corpus" && h.id === String(s.corpus.private))!;
    expect(privHit.meta?.privacyTier).toBe("owner_private");
    const vaultHit = human.data.hits.find((h) => h.source === "vault" && h.id === s.doc.docId)!;
    expect(vaultHit.scopeLabel).toBe("知识库 · fed/visible.md");
    expect(vaultHit.meta).toEqual({ relPath: "fed/visible.md", version: 1 });
    const privateVaultHit = human.data.hits.find((h) => h.source === "vault" && h.id === s.docPrivate.docId)!;
    expect(privateVaultHit.aiVisible).toBe(false);

    // AI caller: hides ai_visible=0 memory/vault, and owner_private corpus unless explicitly allowed.
    const ai = rig.m3.searchFederated({ query: "w3fedtoken", caller: "ai", includeCorpus: true, limit: 20 });
    if (!ai.ok) throw new Error("ai search failed");
    expect(ai.data.countsBySource).toEqual({ memory: 3, vault: 1, corpus: 2, liveSession: 0 });
    const aiMemIds = ai.data.hits.filter((h) => h.source === "memory").map((h) => h.id);
    expect(aiMemIds).not.toContain(s.mem.projPrivate);
    expect(aiMemIds).toEqual(expect.arrayContaining([s.mem.projVisible, s.mem.otherProj, s.mem.session]));
    const aiVaultIds = ai.data.hits.filter((h) => h.source === "vault").map((h) => h.id);
    expect(aiVaultIds).toEqual([s.doc.docId]);
    const aiCorpusIds = ai.data.hits.filter((h) => h.source === "corpus").map((h) => h.id).sort();
    expect(aiCorpusIds).toEqual([String(s.corpus.public), String(s.corpus.otherProject)].sort());

    const aiAllowPrivate = rig.m3.searchFederated({
      query: "w3fedtoken",
      caller: "ai",
      allowOwnerPrivateCorpus: true,
      includeCorpus: true,
      limit: 20,
    });
    if (!aiAllowPrivate.ok) throw new Error("ai allow private search failed");
    expect(aiAllowPrivate.data.countsBySource.corpus).toBe(3);
    expect(aiAllowPrivate.data.hits.some((h) => h.source === "corpus" && h.id === String(s.corpus.private))).toBe(true);

    const aiSubagent = rig.m3.searchFederated({
      query: "w3fedtoken",
      caller: "ai",
      includeSubagentCorpus: true,
      includeCorpus: true,
      limit: 20,
    });
    if (!aiSubagent.ok) throw new Error("ai subagent search failed");
    const subCorpusIds = aiSubagent.data.hits.filter((h) => h.source === "corpus").map((h) => h.id);
    expect(subCorpusIds).toContain(String(s.corpus.subagent));
    expect(subCorpusIds).not.toContain(String(s.corpus.analyst));
    expect(subCorpusIds).not.toContain(String(s.corpus.toolSummary));
    expect(subCorpusIds).not.toContain(String(s.corpus.shadowed));

    // Project scope: memory pushed down via SQL; corpus joined on project_id; vault has no scope filter.
    const scoped = rig.m3.searchFederated({
      query: "w3fedtoken",
      caller: "human",
      actorId: "owner",
      includeCorpus: true,
      scopeKind: "project",
      scopeId: s.proj.projectId,
      limit: 20,
    });
    if (!scoped.ok) throw new Error("scoped search failed");
    expect(scoped.data.countsBySource).toEqual({ memory: 2, vault: 2, corpus: 2, liveSession: 0 });
    expect(scoped.data.hits.filter((h) => h.source === "memory").map((h) => h.id).sort()).toEqual(
      [s.mem.projVisible, s.mem.projPrivate].sort(),
    );
    expect(scoped.data.hits.filter((h) => h.source === "corpus").map((h) => h.id).sort()).toEqual(
      [String(s.corpus.public), String(s.corpus.private)].sort(),
    );

    // Shared preview: only memory.visibility='shared' + vault presence='present' + ai_visible=1.
    rig.memoryDb.prepare("UPDATE mem_entries SET visibility = 'shared' WHERE entry_id = ?").run(s.mem.projVisible);
    const preview = rig.m3.searchFederated({
      query: "w3fedtoken",
      caller: "ai",
      sharedPreview: true,
      includeCorpus: false,
      limit: 20,
    });
    if (!preview.ok) throw new Error("shared preview failed");
    expect(preview.data.countsBySource).toEqual({ memory: 1, vault: 1, corpus: 0, liveSession: 0 });
    expect(preview.data.hits.map((h) => h.id).sort()).toEqual([s.mem.projVisible, s.doc.docId].sort());
  });

  it("balances bucket quotas, spills leftover seats and honours the limit clamp + liveSession bucket", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    const bot = expectOk<{ botId: string }>(engine.createBot({ name: "配额联邦BOT" }, "owner"), "createBot");
    const proj = expectOk<{ projectId: string }>(
      engine.createProject({ name: "配额联邦项目", type: "code" }, "owner"),
      "createProject",
    );
    const memIds: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      memIds.push(
        writeMem(rig, {
          scopeKind: "project",
          scopeId: proj.projectId,
          kind: "fact",
          title: `配额记忆${i}`,
          body: `w3fedquota 配额记忆正文 ${i}`,
          aiVisible: true,
          createdByKind: "human",
          createdById: "owner",
        }),
      );
    }
    const doc = expectOk<{ docId: string }>(
      engine.createVaultDoc({
        relPath: "quota/doc.md",
        content: "# 配额知识\n\nw3fedquota 配额知识库段落",
        aiVisible: true,
        actorId: "owner",
      }),
      "createVaultDoc",
    );
    const rw = openCorpusRw(rig);
    seedCorpusSession(rw, {
      sessionId: "w3fed-quota-corpus",
      projectId: proj.projectId,
      privacyTier: "project_shared",
    });
    const corpusId = seedCorpusSegment(rw, {
      sessionId: "w3fed-quota-corpus",
      loc: "seq=1",
      text: "w3fedquota 配额语料正文",
      ftsTokens: "w3fedquota",
    });

    // limit=2 => maxTotal=4 across 3 non-empty buckets: 1 each + leftover seat to memory.
    const res = rig.m3.searchFederated({
      query: "w3fedquota",
      caller: "human",
      actorId: "owner",
      includeCorpus: true,
      limit: 2,
    });
    if (!res.ok) throw new Error("quota search failed");
    expect(res.data.total).toBe(4);
    expect(res.data.countsBySource).toEqual({ memory: 2, vault: 1, corpus: 1, liveSession: 0 });
    expect(res.data.hits.map((h) => h.source)).toEqual(["memory", "memory", "vault", "corpus"]);
    expect(res.data.hits.filter((h) => h.source === "vault").map((h) => h.id)).toEqual([doc.docId]);
    expect(res.data.hits.filter((h) => h.source === "corpus").map((h) => h.id)).toEqual([String(corpusId)]);

    // limit=0 clamps to 1 => maxTotal=2 with 3 non-empty buckets: memory 1 + vault 1, corpus gets 0.
    const clamped = rig.m3.searchFederated({
      query: "w3fedquota",
      caller: "human",
      actorId: "owner",
      includeCorpus: true,
      limit: 0,
    });
    if (!clamped.ok) throw new Error("clamped search failed");
    expect(clamped.data.total).toBe(2);
    expect(clamped.data.countsBySource).toEqual({ memory: 1, vault: 1, corpus: 0, liveSession: 0 });

    // limit=5 => maxTotal=10 across 4 non-empty buckets (live included): 2 each (spill fills).
    const live = makeHit({ source: "live_session", id: "live-1", title: "实时会话命中", score: 1.5, provenanceKind: "session" });
    const withLive = rig.m3.searchFederated({
      query: "w3fedquota",
      caller: "human",
      actorId: "owner",
      includeCorpus: true,
      limit: 5,
      liveSessionHits: [live],
    });
    if (!withLive.ok) throw new Error("live bucket search failed");
    expect(withLive.data.countsBySource).toEqual({ memory: 2, vault: 1, corpus: 1, liveSession: 1 });
    expect(withLive.data.total).toBe(5);
    expect(withLive.data.hits.map((h) => h.source)).toEqual(["memory", "memory", "vault", "live_session", "corpus"]);
    expect(withLive.data.hits.find((h) => h.source === "live_session")).toEqual(live);

    // includeCorpus=false removes only the corpus bucket.
    const noCorpus = rig.m3.searchFederated({
      query: "w3fedquota",
      caller: "human",
      actorId: "owner",
      includeCorpus: false,
      limit: 2,
    });
    if (!noCorpus.ok) throw new Error("no corpus search failed");
    expect(noCorpus.data.countsBySource).toEqual({ memory: 2, vault: 1, corpus: 0, liveSession: 0 });
  });

  it("cascades extraCorpusHits with analyst/privacy/project/dedupe guards and score truncation", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    const bot = expectOk<{ botId: string }>(engine.createBot({ name: "冷卷联邦BOT" }, "owner"), "createBot");
    const proj = expectOk<{ projectId: string }>(
      engine.createProject({ name: "冷卷联邦项目", type: "code" }, "owner"),
      "createProject",
    );
    const otherProj = expectOk<{ projectId: string }>(
      engine.createProject({ name: "冷卷旁项目", type: "code" }, "owner"),
      "createProject other",
    );
    writeMem(rig, {
      scopeKind: "project",
      scopeId: proj.projectId,
      kind: "fact",
      title: "冷卷记忆",
      body: "w3fedextra 冷卷记忆正文",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    });
    expectOk(
      engine.upsertSession({
        host: "dsh",
        sessionId: "w3fed-extra-analyst",
        botId: bot.botId,
        projectId: proj.projectId,
      }),
      "upsertSession analyst",
    );
    rig.controlDb
      .prepare("UPDATE sf_sessions SET is_analyst = 1 WHERE session_id = ?")
      .run("w3fed-extra-analyst");
    const rw = openCorpusRw(rig);
    seedCorpusSession(rw, {
      sessionId: "w3fed-extra-hot",
      projectId: proj.projectId,
      privacyTier: "project_shared",
    });
    const hotId = seedCorpusSegment(rw, {
      sessionId: "w3fed-extra-hot",
      loc: "seq=1",
      text: "w3fedextra 热库语料正文",
      ftsTokens: "w3fedextra",
    });

    const baseMeta = { host: "cold", loc: "seq=9", part: 0, privacyTier: "project_shared", projectId: proj.projectId };
    const valid = makeHit({
      source: "corpus",
      id: "cold-valid-1",
      title: "冷卷有效一",
      score: 0.2,
      meta: { ...baseMeta, sessionId: "cold-session-1", pointer: "corpus:cold:cold-session-1#seq=9.0" },
    });
    const validHigh = makeHit({
      source: "corpus",
      id: "cold-valid-high",
      title: "冷卷有效高",
      score: 0.99,
      meta: { ...baseMeta, sessionId: "cold-session-2", pointer: "corpus:cold:cold-session-2#seq=9.0" },
    });
    const dupByPointer = makeHit({
      source: "corpus",
      id: "cold-dup-pointer",
      title: "冷卷重复指针",
      score: 0.9,
      meta: { ...baseMeta, sessionId: "w3fed-extra-hot", pointer: "corpus:dsh:w3fed-extra-hot#seq=1" },
    });
    const dupById = makeHit({
      source: "corpus",
      id: String(hotId),
      title: "冷卷重复编号",
      score: 0.9,
      meta: { ...baseMeta, sessionId: "cold-session-3", pointer: "corpus:cold:cold-session-3#seq=9.0" },
    });
    const analyst = makeHit({
      source: "corpus",
      id: "cold-analyst",
      title: "冷卷分析会话",
      score: 0.9,
      meta: { ...baseMeta, sessionId: "w3fed-extra-analyst", pointer: "corpus:cold:w3fed-extra-analyst#seq=9.0" },
    });
    const privateHit = makeHit({
      source: "corpus",
      id: "cold-private",
      title: "冷卷私密",
      score: 0.8,
      meta: {
        ...baseMeta,
        sessionId: "cold-session-4",
        privacyTier: "owner_private",
        pointer: "corpus:cold:cold-session-4#seq=9.0",
      },
    });
    const wrongProject = makeHit({
      source: "corpus",
      id: "cold-other-project",
      title: "冷卷旁项目",
      score: 0.7,
      meta: {
        ...baseMeta,
        sessionId: "cold-session-5",
        projectId: otherProj.projectId,
        pointer: "corpus:cold:cold-session-5#seq=9.0",
      },
    });

    const scopedAi = rig.m3.searchFederated({
      query: "w3fedextra",
      caller: "ai",
      includeCorpus: true,
      scopeKind: "project",
      scopeId: proj.projectId,
      limit: 20,
      extraCorpusHits: [valid, validHigh, dupByPointer, dupById, analyst, privateHit, wrongProject],
    });
    if (!scopedAi.ok) throw new Error("extra corpus search failed");
    const corpusIds = scopedAi.data.hits.filter((h) => h.source === "corpus").map((h) => h.id);
    expect(corpusIds).toHaveLength(3);
    expect(new Set(corpusIds)).toEqual(new Set([String(hotId), "cold-valid-1", "cold-valid-high"]));
    // Score-sorted cascade: hot score vs extra scores, highest first.
    const scores = scopedAi.data.hits.filter((h) => h.source === "corpus").map((h) => h.score);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    expect(scopedAi.data.countsBySource.corpus).toBe(3);

    const allowPrivate = rig.m3.searchFederated({
      query: "w3fedextra",
      caller: "ai",
      includeCorpus: true,
      scopeKind: "project",
      scopeId: proj.projectId,
      allowOwnerPrivateCorpus: true,
      limit: 20,
      extraCorpusHits: [privateHit, analyst, wrongProject],
    });
    if (!allowPrivate.ok) throw new Error("extra corpus allow-private search failed");
    const allowedCorpus = allowPrivate.data.hits.filter((h) => h.source === "corpus").map((h) => h.id);
    expect(allowedCorpus).toContain("cold-private");
    expect(allowedCorpus).not.toContain("cold-analyst");
    expect(allowedCorpus).not.toContain("cold-other-project");

    // Outside project scope the other-project extra hit is allowed; truncation caps at min(10, limit).
    const manyExtras = Array.from({ length: 12 }, (_, i) =>
      makeHit({
        source: "corpus",
        id: `cold-bulk-${i}`,
        title: `冷卷批量${i}`,
        score: 0.1 + i * 0.01,
        meta: {
          ...baseMeta,
          sessionId: `cold-bulk-session-${i}`,
          projectId: otherProj.projectId,
          pointer: `corpus:cold:cold-bulk-session-${i}#seq=9.0`,
        },
      }),
    );
    const unscoped = rig.m3.searchFederated({
      query: "w3fedextra",
      caller: "human",
      actorId: "owner",
      includeCorpus: true,
      limit: 20,
      extraCorpusHits: [wrongProject, ...manyExtras],
    });
    if (!unscoped.ok) throw new Error("extra corpus unscoped search failed");
    const bulkCorpus = unscoped.data.hits.filter((h) => h.source === "corpus");
    expect(bulkCorpus.some((h) => h.id === "cold-other-project")).toBe(true);
    expect(bulkCorpus.length).toBeLessThanOrEqual(10);
    expect(bulkCorpus[0]!.score).toBeGreaterThanOrEqual(bulkCorpus[bulkCorpus.length - 1]!.score);
  });

  it("surfaces corpus_search_unavailable warning without failing memory/vault search", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    const bot = expectOk<{ botId: string }>(engine.createBot({ name: "语料降级BOT" }, "owner"), "createBot");
    const entryId = writeMem(rig, {
      botId: bot.botId,
      kind: "lesson",
      title: "语料降级记忆",
      body: "w3feddegrade 降级令牌正文",
      aiVisible: true,
      createdByKind: "bot",
      createdById: bot.botId,
    });
    const rw = openCorpusRw(rig);
    rw.exec("DROP TABLE corpus_segment_fts");

    const res = rig.m3.searchFederated({
      query: "w3feddegrade",
      caller: "human",
      actorId: "owner",
      includeCorpus: true,
    });
    if (!res.ok) throw new Error("corpus degraded search should stay ok");
    expect(res.data.hits.map((h) => h.id)).toEqual([entryId]);
    expect(res.data.countsBySource).toEqual({ memory: 1, vault: 0, corpus: 0, liveSession: 0 });
    expect(res.data.warnings?.some((w) => w.startsWith("corpus_search_unavailable:"))).toBe(true);
  });
});

describe("W3 M3 FederatedSearch slice — audit trail & transaction boundaries", () => {
  it("records mem_access search_hit + mem_utility and sf_corpus_access_log rows with original actor/context shapes", () => {
    const rig = newRig();
    const s = seedFederatedScene(rig);
    const q = "w3fedtoken";
    // AI caller + project scope: only ai_visible memory/vault and project_shared corpus survive.
    const memIds = [s.mem.projVisible];

    const countSearchAccess = (): number =>
      Number(rig.memoryDb.prepare("SELECT count(*) AS n FROM mem_access WHERE action = 'search_hit'").get()?.n ?? 0);
    const countCorpusLog = (): number =>
      Number(rig.controlDb.prepare("SELECT count(*) AS n FROM sf_corpus_access_log WHERE action = 'search'").get()?.n ?? 0);
    const accessCount = (id: string): number =>
      Number(rig.memoryDb.prepare("SELECT access_count FROM mem_entries WHERE entry_id = ?").get(id)?.access_count ?? -1);
    const utility = (id: string): Record<string, unknown> | undefined =>
      rig.memoryDb.prepare("SELECT uses, successes, failures, failure_streak, last_used_at FROM mem_utility WHERE entry_id = ?").get(id);

    expect(countSearchAccess()).toBe(0);
    expect(countCorpusLog()).toBe(0);

    const res = rig.m3.searchFederated({
      query: q,
      caller: "ai",
      botId: `  ${s.bot.botId}  `,
      actorId: "  actor-w3  ",
      sessionUid: `  ${s.sess.sessionUid}  `,
      scopeKind: "project",
      scopeId: s.proj.projectId,
      includeCorpus: true,
      limit: 20,
    });
    if (!res.ok) throw new Error("audited search failed");
    expect(res.data.countsBySource).toEqual({ memory: 1, vault: 1, corpus: 1, liveSession: 0 });
    const memHits = res.data.hits.filter((h) => h.source === "memory");
    const corpusHits = res.data.hits.filter((h) => h.source === "corpus");
    expect(memHits).toHaveLength(1);

    const rows = rig.memoryDb
      .prepare("SELECT * FROM mem_access WHERE action = 'search_hit' ORDER BY access_id ASC")
      .all();
    expect(rows).toHaveLength(1);
    const ts = String(rows[0]!.ts);
    for (const row of rows) {
      expect(row.actor_kind).toBe("bot");
      expect(row.actor_id).toBe("actor-w3");
      expect(row.session_uid).toBe(s.sess.sessionUid);
      expect(row.ts).toBe(ts);
      expect(typeof row.trace_id).toBe("string");
      expect(row.trace_id).not.toBe(row.access_id);
      expect(row.context_json).toBe(
        JSON.stringify({ query: q, caller: "ai", scopeKind: "project", scopeId: s.proj.projectId }),
      );
    }
    expect(new Set(rows.map((r) => r.trace_id)).size).toBe(1);
    expect(rows.map((r) => r.entry_id).sort()).toEqual([...memHits.map((h) => h.id)].sort());
    for (const id of memIds) {
      expect(accessCount(id)).toBe(0); // search never bumps access_count
      const u = utility(id)!;
      expect(u).toBeDefined();
      expect(Number(u.uses)).toBe(1);
      expect(Number(u.successes)).toBe(0);
      expect(Number(u.failures)).toBe(0);
      expect(Number(u.failure_streak)).toBe(0);
      expect(String(u.last_used_at)).toBe(ts);
    }

    const logs = rig.controlDb
      .prepare("SELECT * FROM sf_corpus_access_log WHERE action = 'search' ORDER BY access_id ASC")
      .all();
    expect(logs).toHaveLength(1);
    for (const log of logs) {
      expect(log.actor_kind).toBe("bot");
      expect(log.actor_id).toBe("actor-w3");
      expect(log.bot_id).toBe(s.bot.botId);
      expect(log.session_uid).toBe(s.sess.sessionUid);
      expect(log.action).toBe("search");
      expect(log.target_kind).toBe("corpus_segment");
      expect(log.decision).toBe("allow");
      expect(String(log.reason)).toBe(`search_hit:${q}`);
      expect(log.created_at).toBe(ts);
      const hit = corpusHits.find((h) => h.id === log.target_ref || h.meta?.pointer === log.target_ref);
      expect(hit).toBeDefined();
      expect(log.privacy_tier).toBe(hit!.meta?.privacyTier);
    }
    expect(new Set(logs.map((l) => l.target_ref))).toEqual(new Set(corpusHits.map((h) => String(h.meta?.pointer))));

    // Human actor without bot: actor_kind human, bot_id NULL; corpus log mirrors memory actor.
    rig.m3.searchFederated({
      query: q,
      caller: "human",
      actorId: "owner-human",
      scopeKind: "project",
      scopeId: s.proj.projectId,
      includeCorpus: true,
      limit: 20,
    });
    const humanRows = rig.memoryDb
      .prepare("SELECT actor_kind, actor_id FROM mem_access WHERE action = 'search_hit' AND actor_id = 'owner-human'")
      .all();
    expect(humanRows.length).toBe(2);
    for (const r of humanRows) expect(r.actor_kind).toBe("human");
    const humanLogs = rig.controlDb
      .prepare("SELECT actor_kind, actor_id, bot_id FROM sf_corpus_access_log WHERE actor_id = 'owner-human'")
      .all();
    expect(humanLogs.length).toBe(2);
    for (const l of humanLogs) {
      expect(l.actor_kind).toBe("human");
      expect(l.bot_id ?? null).toBeNull();
    }

    // No actor/bot => no audit; sharedPreview => no audit; includeCorpus:false => no corpus log.
    const beforeMem = countSearchAccess();
    const beforeLog = countCorpusLog();
    rig.m3.searchFederated({
      query: q,
      caller: "human",
      scopeKind: "project",
      scopeId: s.proj.projectId,
      includeCorpus: true,
      limit: 20,
    });
    rig.m3.searchFederated({
      query: q,
      caller: "ai",
      sharedPreview: true,
      includeCorpus: false,
      limit: 20,
    });
    expect(countSearchAccess()).toBe(beforeMem);
    expect(countCorpusLog()).toBe(beforeLog);

    rig.m3.searchFederated({
      query: q,
      caller: "ai",
      botId: s.bot.botId,
      scopeKind: "project",
      scopeId: s.proj.projectId,
      includeCorpus: false,
      limit: 20,
    });
    expect(countSearchAccess()).toBe(beforeMem + 1);
    expect(countCorpusLog()).toBe(beforeLog);

    // Zero corpus hits => one corpus_query audit row with original privacy-tier fallback.
    const miss = rig.m3.searchFederated({
      query: "w3fednomatch",
      caller: "ai",
      botId: s.bot.botId,
      includeCorpus: true,
    });
    if (!miss.ok) throw new Error("zero-hit search failed");
    expect(miss.data.total).toBe(0);
    const zeroLog = rig.controlDb
      .prepare("SELECT * FROM sf_corpus_access_log WHERE target_ref = 'w3fednomatch' ORDER BY created_at DESC, access_id DESC")
      .get();
    expect(zeroLog).toMatchObject({
      action: "search",
      target_kind: "corpus_query",
      privacy_tier: "project_shared",
      decision: "allow",
      reason: "search_hits=0",
      actor_kind: "bot",
      bot_id: s.bot.botId,
    });
  });

  it("rolls back the memory audit transaction on injected trigger failure, continues corpus audit and resumes after removal", () => {
    const rig = newRig();
    const s = seedFederatedScene(rig);
    const q = "w3fedtoken";
    const countSearchAccess = (): number =>
      Number(rig.memoryDb.prepare("SELECT count(*) AS n FROM mem_access WHERE action = 'search_hit'").get()?.n ?? 0);
    const countCorpusLog = (): number =>
      Number(rig.controlDb.prepare("SELECT count(*) AS n FROM sf_corpus_access_log WHERE action = 'search'").get()?.n ?? 0);
    const uses = (id: string): number =>
      Number(rig.memoryDb.prepare("SELECT uses FROM mem_utility WHERE entry_id = ?").get(id)?.uses ?? 0);

    // Project-scope hits: memory = projVisible + projPrivate (ordered by score). Block the LAST hit's
    // insert so both rows + both utility bumps must roll back atomically.
    const probe = rig.m3.searchFederated({
      query: q,
      caller: "human",
      scopeKind: "project",
      scopeId: s.proj.projectId,
      includeCorpus: false,
      limit: 20,
    });
    if (!probe.ok) throw new Error("probe failed");
    const memHitIds = probe.data.hits.filter((h) => h.source === "memory").map((h) => h.id);
    expect(memHitIds).toHaveLength(2);
    const failId = memHitIds[1]!;
    const beforeUses = new Map(memHitIds.map((id) => [id, uses(id)]));

    rig.memoryDb.exec(
      `CREATE TRIGGER w3_fed_mem_abort BEFORE INSERT ON mem_access
       WHEN NEW.action = 'search_hit' AND NEW.entry_id = '${failId}'
       BEGIN SELECT RAISE(ABORT, 'w3-fed-mem-audit-abort'); END;`,
    );
    let failed: ReturnType<typeof rig.m3.searchFederated>;
    try {
      failed = rig.m3.searchFederated({
        query: q,
        caller: "human",
        actorId: "audit-actor",
        botId: s.bot.botId,
        scopeKind: "project",
        scopeId: s.proj.projectId,
        includeCorpus: true,
        limit: 20,
      });
    } finally {
      rig.memoryDb.exec("DROP TRIGGER IF EXISTS w3_fed_mem_abort");
    }
    if (!failed!.ok) throw new Error("audit failure must not fail the search");
    expect(failed!.data.warnings?.some((w) => w.startsWith("mem_access_audit_failed:"))).toBe(true);
    expect(failed!.data.warnings?.some((w) => w.includes("w3-fed-mem-audit-abort"))).toBe(true);
    expect(countSearchAccess()).toBe(0);
    for (const id of memHitIds) expect(uses(id)).toBe(beforeUses.get(id) ?? 0);
    // Memory audit failing does not suppress the corpus audit (both warnings/rows are separate try blocks).
    expect(countCorpusLog()).toBe(failed!.data.countsBySource.corpus);

    // After the trigger is gone, memory audit resumes inside the same atomic transaction.
    const resumed = rig.m3.searchFederated({
      query: q,
      caller: "human",
      actorId: "audit-actor",
      botId: s.bot.botId,
      scopeKind: "project",
      scopeId: s.proj.projectId,
      includeCorpus: true,
      limit: 20,
    });
    if (!resumed.ok) throw new Error("resumed search failed");
    expect(resumed.data.warnings).toBeUndefined();
    expect(countSearchAccess()).toBe(memHitIds.length);
    for (const id of memHitIds) expect(uses(id)).toBe((beforeUses.get(id) ?? 0) + 1);
    expect(
      new Set(
        rig.memoryDb
          .prepare("SELECT trace_id FROM mem_access WHERE action = 'search_hit'")
          .all()
          .map((r) => String(r.trace_id)),
      ).size,
    ).toBe(1);

    // Corpus audit failure: rollback corpus log only, keep already-committed memory audit, warn.
    const memBefore = countSearchAccess();
    const logBefore = countCorpusLog();
    rig.controlDb.exec(
      `CREATE TRIGGER w3_fed_corpus_abort BEFORE INSERT ON sf_corpus_access_log
       WHEN NEW.action = 'search'
       BEGIN SELECT RAISE(ABORT, 'w3-fed-corpus-audit-abort'); END;`,
    );
    let corpusFailed: ReturnType<typeof rig.m3.searchFederated>;
    try {
      corpusFailed = rig.m3.searchFederated({
        query: q,
        caller: "human",
        actorId: "audit-actor",
        botId: s.bot.botId,
        scopeKind: "project",
        scopeId: s.proj.projectId,
        includeCorpus: true,
        limit: 20,
      });
    } finally {
      rig.controlDb.exec("DROP TRIGGER IF EXISTS w3_fed_corpus_abort");
    }
    if (!corpusFailed!.ok) throw new Error("corpus audit failure must not fail the search");
    expect(corpusFailed!.data.warnings?.some((w) => w.startsWith("corpus_access_audit_failed:"))).toBe(true);
    expect(countCorpusLog()).toBe(logBefore);
    expect(countSearchAccess()).toBe(memBefore + memHitIds.length);

    const recovered = rig.m3.searchFederated({
      query: q,
      caller: "human",
      actorId: "audit-actor",
      botId: s.bot.botId,
      scopeKind: "project",
      scopeId: s.proj.projectId,
      includeCorpus: true,
      limit: 20,
    });
    if (!recovered.ok) throw new Error("recovered search failed");
    expect(recovered.data.warnings).toBeUndefined();
    expect(countCorpusLog()).toBe(logBefore + recovered.data.countsBySource.corpus);
  });
});

describe("W3 M3 FederatedSearch slice — 2-hop provenance stays on the facade", () => {
  it("resolves memory links, project edge and second-hop neighbors through unchanged resolveProvenance2Hop", () => {
    const rig = newRig();
    const engine = rig.handle.engine;
    const bot = expectOk<{ botId: string }>(engine.createBot({ name: "溯源切片BOT" }, "owner"), "createBot");
    const proj = expectOk<{ projectId: string }>(
      engine.createProject({ name: "溯源切片项目", type: "code" }, "owner"),
      "createProject",
    );
    const write = (title: string, body: string): string =>
      writeMem(rig, {
        scopeKind: "project",
        scopeId: proj.projectId,
        kind: "fact",
        title,
        body,
        aiVisible: true,
        createdByKind: "human",
        createdById: "owner",
      });
    const root = write("溯源根记忆", "w3fedprov 根节点正文");
    const hopOne = write("溯源一跳记忆", "w3fedprov 一跳正文");
    const hopTwo = write("溯源二跳记忆", "w3fedprov 二跳正文");
    // writeMemory auto-links same-scope peers; drop those to isolate the explicit 2-hop chain.
    rig.memoryDb.prepare("DELETE FROM mem_links WHERE rel = 'same_scope'").run();
    expectOk(
      engine.linkMemories({ fromEntryId: root, toEntryId: hopOne, rel: "derived_from", weight: 0.9, createdBy: "owner" }),
      "link root->hop1",
    );
    expectOk(
      engine.linkMemories({ fromEntryId: hopOne, toEntryId: hopTwo, rel: "related", createdBy: "owner" }),
      "link hop1->hop2",
    );

    const graph = rig.m3.resolveProvenance2Hop("memory", root);
    expect(graph).not.toBeNull();
    expect(graph!.root).toMatchObject({ kind: "memory", id: root, title: "溯源根记忆" });
    const hop1Keys = graph!.hop1.map((e) => `${e.rel}:${e.node.kind}:${e.node.id}`);
    expect(hop1Keys).toContain(`derived_from:memory:${hopOne}`);
    expect(hop1Keys).toContain(`belongs_to_project:project:${proj.projectId}`);
    const hop2Keys = graph!.hop2.map((e) => `${e.rel}:${e.node.kind}:${e.node.id}`);
    expect(hop2Keys).toContain(`related:memory:${hopTwo}`);

    // No duplicate node across root/hop1/hop2, and the root never comes back as a hop descendant.
    const allKeys = [
      `${graph!.root.kind}:${graph!.root.id}`,
      ...graph!.hop1.map((e) => `${e.node.kind}:${e.node.id}`),
      ...graph!.hop2.map((e) => `${e.node.kind}:${e.node.id}`),
    ];
    expect(new Set(allKeys).size).toBe(allKeys.length);
    expect([...hop1Keys, ...hop2Keys]).not.toContain(`memory:${root}`);

    expect(rig.m3.resolveProvenance2Hop("memory", "missing-entry-id")).toBeNull();
    const viaEngine = engine.resolveProvenance2Hop("memory", root);
    expect(viaEngine.ok).toBe(true);
    if (viaEngine.ok) expect(viaEngine.data).toEqual(graph);
  });
});
