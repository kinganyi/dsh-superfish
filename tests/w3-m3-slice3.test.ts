/**
 * Wave-3 ADR-1 single-responsibility slice regression — `PushEngineStore`.
 *
 * Proves that the extracted PushEngine implementation (moved out of `M3MemoryVaultStore`
 * into `m3-push-engine-store.ts`) keeps the original behavior through the unchanged facade API:
 *  - facade delegation + injected `searchFederated` callback wiring, no-candidate boundary;
 *  - Category 1 write-scope overlap: scope detection, 95 score, host visibility filters
 *    (subagent / archived / blank), 24h dedup and `mem_push_log` delivery rows;
 *  - Category 2 circuit-broken functions: provenance, blocked_reason fallback, local
 *    `consecutive_dismissals` decay (0.25 floor), `downgrade_level` 1 = 0.5 / 2 = silent,
 *    shared `scope:<slug>` decay is the MINIMUM and only adds `decayReason` when lower;
 *  - Category 3 relevant memories: `caller:"ai"` visibility filter, memory scope decay,
 *    per-sessionUid/global dedup, `mem_access` search_hit + `mem_utility` audit side effects,
 *    and the hard `includeCorpus:false` isolation (no `sf_corpus_access_log` row);
 *  - failed federated search callback is non-fatal;
 *  - top-5 score cap and only-delivered candidates are logged;
 *  - `mem_push_log` transaction atomicity (late insert failure rolls back all rows).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import { M3MemoryVaultStore } from "../src/storage/m3-memory-vault-store.ts";
import { PushEngineStore } from "../src/storage/m3-push-engine-store.ts";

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
  readonly pushEngine: PushEngineStore;
  readonly controlDb: DbLike;
  readonly memoryDb: DbLike;
}

function newRig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), "sf-w3-m3-slice3-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const handle = applyForTest(createFakeHostContext() as never, { dataDir: dir, aiWorkerEnabled: false });
  cleanup.push(() => handle.dispose());
  const storage = (
    handle.engine as unknown as {
      storage: { m3: M3MemoryVaultStore; controlDb: DbLike; memoryDb: DbLike };
    }
  ).storage;
  const pushEngine = (storage.m3 as unknown as { pushEngine: PushEngineStore }).pushEngine;
  return {
    dir,
    handle,
    engine: handle.engine,
    m3: storage.m3,
    pushEngine,
    controlDb: storage.controlDb,
    memoryDb: storage.memoryDb,
  };
}

function expectOk<T>(
  res: { ok: boolean; data?: T; code?: string; message?: string },
  label: string,
): T {
  if (!res.ok) throw new Error(`${label}: expected ok, got ${String(res.code)} ${String(res.message)}`);
  return res.data as T;
}

function createBot(rig: Rig, name: string): string {
  return expectOk<{ botId: string }>(
    rig.engine.createBot({ name, whenText: "PushEngine 切片验证" }, "owner"),
    "createBot",
  ).botId;
}

function newSession(rig: Rig, botId: string, sessionId: string): string {
  return expectOk<{ sessionUid: string }>(
    rig.engine.upsertSession({ host: "dsh", sessionId, botId }),
    "upsertSession",
  ).sessionUid;
}

function writeMem(rig: Rig, input: Parameters<SuperfishRuntimeHandle["engine"]["writeMemory"]>[0]): string {
  return expectOk<{ entry: { entryId: string } }>(rig.engine.writeMemory(input), "writeMemory").entry.entryId;
}

function blockedFunction(rig: Rig, slug: string, name: string): string {
  const fn = expectOk<{ functionId: string }>(
    rig.engine.createFunction(
      { slug, name, summary: "PushEngine 切片熔断验证职能", status: "published" },
      "owner",
    ),
    "createFunction",
  );
  for (let i = 1; i <= 3; i += 1) {
    expectOk(
      rig.engine.recordFunctionOutcome(fn.functionId, false, `slice3-${slug}-failure-${i}`, "sys"),
      "recordFunctionOutcome",
    );
  }
  return fn.functionId;
}

function seedOverlap(rig: Rig, tag: string, basePath = "i:/w3-slice3/proj/src"): { s1: string; s2: string } {
  const bot1 = createBot(rig, `写域甲-${tag}`);
  const bot2 = createBot(rig, `写域乙-${tag}`);
  const s1 = newSession(rig, bot1, `ov-a-${tag}`);
  const s2 = newSession(rig, bot2, `ov-b-${tag}`);
  expectOk(rig.engine.upsertPresence({ sessionUid: s1, writeScopes: [basePath], status: "active" }), "presence1");
  expectOk(
    rig.engine.upsertPresence({ sessionUid: s2, writeScopes: [`${basePath}/ui`], status: "active" }),
    "presence2",
  );
  return { s1, s2 };
}

function seedAttention(rig: Rig, topicKey: string, dismissals: number, downgradeLevel: number): void {
  const now = new Date().toISOString();
  rig.controlDb
    .prepare(
      `INSERT INTO sf_attention_states
       (target_kind, target_id, topic_key, consecutive_dismissals, last_dismissed_at, downgrade_level, updated_at)
       VALUES ('human', 'owner', ?, ?, ?, ?, ?)
       ON CONFLICT(target_kind, target_id, topic_key) DO UPDATE SET
         consecutive_dismissals = excluded.consecutive_dismissals,
         downgrade_level = excluded.downgrade_level,
         last_dismissed_at = excluded.last_dismissed_at,
         updated_at = excluded.updated_at`,
    )
    .run(topicKey, dismissals, now, downgradeLevel, now);
}

function clearAttention(rig: Rig, topicKey: string): void {
  rig.controlDb.prepare("DELETE FROM sf_attention_states WHERE topic_key = ?").run(topicKey);
}

function pushLog(rig: Rig): Array<Record<string, unknown>> {
  return rig.memoryDb.prepare("SELECT * FROM mem_push_log ORDER BY rowid ASC").all();
}

describe("W3 M3 PushEngine slice — facade compatibility & delegation", () => {
  it("keeps evaluatePushCandidates on the facade and delegates to PushEngineStore", () => {
    const rig = newRig();

    expect(rig.m3).toBeInstanceOf(M3MemoryVaultStore);
    expect(rig.pushEngine).toBeInstanceOf(PushEngineStore);
    expect(typeof rig.m3.evaluatePushCandidates).toBe("function");

    // No candidates boundary: empty list, no push log row.
    expect(rig.m3.evaluatePushCandidates({})).toEqual([]);
    expect(pushLog(rig)).toHaveLength(0);

    const spy = vi.spyOn(rig.pushEngine, "evaluatePushCandidates");
    const params = { sessionUid: "sess-direct", projectId: "project-ignored", query: "   " };
    const viaFacade = rig.m3.evaluatePushCandidates(params);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(params);
    spy.mockRestore();
    expect(viaFacade).toEqual([]);
    // Whitespace-only query does not call federated search and writes no log row.
    expect(pushLog(rig)).toHaveLength(0);

    const viaEngine = rig.engine.evaluatePushCandidates({});
    expect(viaEngine.ok).toBe(true);
    if (viaEngine.ok) expect(viaEngine.data).toEqual([]);
  });

  it("wires the facade's searchFederated callback into the extracted store for query pushes", () => {
    const rig = newRig();
    const entryId = writeMem(rig, {
      scopeKind: "project",
      scopeId: "p-slice3-wire",
      kind: "lesson",
      title: "部署备份清单",
      body: "部署前必须备份配置文件与索引目录",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    });

    const spy = vi.spyOn(rig.m3, "searchFederated");
    const out = rig.m3.evaluatePushCandidates({ query: "部署备份", sessionUid: "wire-sess" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({
      query: "部署备份",
      caller: "ai",
      includeCorpus: false,
      limit: 3,
    });
    spy.mockRestore();

    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      category: "relevant_memory",
      provenanceKind: "memory",
      provenanceId: entryId,
      dedupKey: `mem:${entryId}:wire-sess`,
      score: 70,
      title: "相关经验：部署备份清单",
    });
    expect(out[0]!.body.length).toBeGreaterThan(0);
    expect(pushLog(rig)).toHaveLength(1);
  });
});

describe("W3 M3 PushEngine slice — write-scope overlap warnings", () => {
  it("emits sorted overlap candidates at score 95, logs delivery and dedups within 24h", () => {
    const rig = newRig();
    const { s1, s2 } = seedOverlap(rig, "basic");

    const out = rig.m3.evaluatePushCandidates({ sessionUid: s1 });
    expect(out).toHaveLength(1);
    const cand = out[0]!;
    expect(cand.category).toBe("write_scope_overlap");
    expect(cand.score).toBe(95);
    expect(cand.dedupKey).toBe(`overlap:${[s1, s2].sort().join(":")}`);
    expect(cand.title).toBe("多会话物理写域重叠提醒");
    expect(cand.body).toContain("写域甲-basic");
    expect(cand.body).toContain("写域乙-basic");
    expect(cand.body).toContain("写域重叠");
    expect(cand.body).toContain("i:/w3-slice3/proj/src");
    expect(cand.provenanceKind).toBeUndefined();
    expect(cand.provenanceId).toBeUndefined();
    expect(typeof cand.pushId).toBe("string");
    expect(cand.pushId.length).toBeGreaterThan(0);

    const rows = pushLog(rig);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      push_id: cand.pushId,
      dedup_key: cand.dedupKey,
      session_uid: s1,
      category: "write_scope_overlap",
      entry_id: cand.dedupKey,
      score: 95,
      status: "delivered",
    });
    expect(String(rows[0]!.delivered_at ?? "").length).toBeGreaterThan(0);

    // Dedup is by dedup_key regardless of which participating session asks again.
    expect(rig.m3.evaluatePushCandidates({ sessionUid: s1 })).toEqual([]);
    expect(rig.m3.evaluatePushCandidates({ sessionUid: s2 })).toEqual([]);
    expect(pushLog(rig)).toHaveLength(1);
  });

  it("excludes subagent, host-archived and host-blank sessions from overlap evaluation", () => {
    const rig = newRig();
    const { s2 } = seedOverlap(rig, "visibility");
    const setFlags = (sql: string, ...args: unknown[]): void => {
      rig.controlDb.prepare(sql).run(...args);
    };

    // Subagent-hosted presence is never considered.
    setFlags("UPDATE sf_sessions SET host = 'subagent' WHERE session_uid = ?", s2);
    expect(rig.m3.evaluatePushCandidates({})).toEqual([]);
    expect(pushLog(rig)).toHaveLength(0);

    // Archived host session is excluded.
    setFlags("UPDATE sf_sessions SET host = 'dsh', host_archived = 1 WHERE session_uid = ?", s2);
    expect(rig.m3.evaluatePushCandidates({})).toEqual([]);
    expect(pushLog(rig)).toHaveLength(0);

    // Blank host session is excluded.
    setFlags("UPDATE sf_sessions SET host_archived = 0, host_blank = 1 WHERE session_uid = ?", s2);
    expect(rig.m3.evaluatePushCandidates({})).toEqual([]);
    expect(pushLog(rig)).toHaveLength(0);

    // Restoring the visibility flags is the only change that lets the overlap surface.
    setFlags("UPDATE sf_sessions SET host_blank = 0 WHERE session_uid = ?", s2);
    const out = rig.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(1);
    expect(out[0]!.category).toBe("write_scope_overlap");
    expect(pushLog(rig)).toHaveLength(1);
  });

  it("applies write_scope_overlap attention decay (dismissals + silent downgrade_level 2)", () => {
    const rig = newRig();
    seedOverlap(rig, "decay");

    seedAttention(rig, "write_scope_overlap", 3, 0); // factor max(0.25, 1 - 0.6) = 0.4
    let out = rig.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(1);
    expect(out[0]!.category).toBe("write_scope_overlap");
    expect(out[0]!.score).toBeCloseTo(38, 5);
    expect(pushLog(rig)).toHaveLength(1);

    // Fresh rig: level 1 halves the score, level 2 is silent suppression.
    const rig2 = newRig();
    seedOverlap(rig2, "decay2");
    seedAttention(rig2, "write_scope_overlap", 0, 1);
    out = rig2.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(1);
    expect(out[0]!.score).toBeCloseTo(47.5, 5);

    const rig3 = newRig();
    seedOverlap(rig3, "decay3");
    seedAttention(rig3, "write_scope_overlap", 0, 2);
    expect(rig3.m3.evaluatePushCandidates({})).toEqual([]);
    expect(pushLog(rig3)).toHaveLength(0);
  });
});

describe("W3 M3 PushEngine slice — circuit-broken functions and decay", () => {
  it("pushes blocked functions with provenance and the blocked_reason body", () => {
    const rig = newRig();
    const fnId = blockedFunction(rig, "slice3-fn-basic", "切片三熔断职能");

    const out = rig.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(1);
    const cand = out[0]!;
    expect(cand).toMatchObject({
      category: "function_circuit_break",
      score: 88,
      provenanceKind: "function",
      provenanceId: fnId,
      dedupKey: `fn_blocked:${fnId}`,
      title: "职能「切片三熔断职能」已触发自动熔断",
    });
    expect(cand.body.length).toBeGreaterThan(0);
    expect(cand.decayReason).toBeUndefined();

    const rows = pushLog(rig);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      push_id: cand.pushId,
      dedup_key: `fn_blocked:${fnId}`,
      session_uid: "",
      category: "function_circuit_break",
      entry_id: fnId,
      score: 88,
      status: "delivered",
    });

    // Same-function dedup on the next poll.
    expect(rig.m3.evaluatePushCandidates({})).toEqual([]);
    expect(pushLog(rig)).toHaveLength(1);
  });

  it("decays a function by local dismissals with a 0.25 floor", () => {
    const rig = newRig();
    blockedFunction(rig, "slice3-fn-dismiss", "切片三递减职能");
    seedAttention(rig, "function_circuit_break", 1, 0); // factor 0.8
    let out = rig.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(1);
    expect(out[0]!.score).toBeCloseTo(70.4, 5);
    expect(out[0]!.decayReason).toBeUndefined();

    const rig2 = newRig();
    blockedFunction(rig2, "slice3-fn-floor", "切片三保底职能");
    seedAttention(rig2, "function_circuit_break", 10, 0); // 1 - 2.0 -> floor 0.25
    out = rig2.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(1);
    expect(out[0]!.score).toBeCloseTo(22, 5);
  });

  it("uses the MINIMUM of local topic and scope:<slug> decay; adds decayReason only when scope is lower", () => {
    // Local downgrade_level 1 alone -> 0.5, no scope reason.
    const localRig = newRig();
    blockedFunction(localRig, "slice3-fn-local1", "切片三本地降级");
    seedAttention(localRig, "function_circuit_break", 0, 1);
    let out = localRig.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(1);
    expect(out[0]!.score).toBeCloseTo(44, 5);
    expect(out[0]!.decayReason).toBeUndefined();

    // Scope downgrade_level 1 lower than local 1.0 -> 0.5 + scope_decay reason.
    const scopeRig = newRig();
    blockedFunction(scopeRig, "slice3-fn-scoped", "切片三范围降级");
    seedAttention(scopeRig, "scope:slice3-fn-scoped", 0, 1);
    out = scopeRig.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(1);
    expect(out[0]!.score).toBeCloseTo(44, 5);
    expect(out[0]!.decayReason).toBe("scope_decay:scope:slice3-fn-scoped");

    // Both at 0.5 -> tie keeps the effective factor but scope is not strictly lower.
    const tieRig = newRig();
    blockedFunction(tieRig, "slice3-fn-tie", "切片三同级降级");
    seedAttention(tieRig, "function_circuit_break", 0, 1);
    seedAttention(tieRig, "scope:slice3-fn-tie", 0, 1);
    out = tieRig.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(1);
    expect(out[0]!.score).toBeCloseTo(44, 5);
    expect(out[0]!.decayReason).toBeUndefined();

    // Scope silent suppression (level 2) removes the candidate entirely.
    const silentRig = newRig();
    blockedFunction(silentRig, "slice3-fn-silent", "切片三静默职能");
    seedAttention(silentRig, "scope:slice3-fn-silent", 0, 2);
    expect(silentRig.m3.evaluatePushCandidates({})).toEqual([]);
    expect(pushLog(silentRig)).toHaveLength(0);

    // Lifting suppression resumes the candidate (guard is the only thing that blocked it).
    clearAttention(silentRig, "scope:slice3-fn-silent");
    out = silentRig.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(1);
    expect(out[0]!.category).toBe("function_circuit_break");
  });

  it("keeps the legacy fallback body when blocked_reason is NULL", () => {
    const rig = newRig();
    const now = new Date().toISOString();
    rig.controlDb
      .prepare(
        `INSERT INTO sf_functions
         (function_id, slug, name, summary, level, status, revision, blocked_reason, created_at, updated_at)
         VALUES ('fn-slice3-null-reason', 'slice3-fn-null', '无原因熔断', '摘要', 'L1', 'blocked', 1, NULL, ?, ?)`,
      )
      .run(now, now);
    const out = rig.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      category: "function_circuit_break",
      provenanceId: "fn-slice3-null-reason",
      body: "连续失败达到阈值，已自动从 DSH Skills 下架",
    });
  });
});

describe("W3 M3 PushEngine slice — relevant memory visibility, audit and isolation", () => {
  it("suggests only AI-visible matching memory, keeps search audit rows and never touches corpus logs", () => {
    const rig = newRig();
    const visibleId = writeMem(rig, {
      scopeKind: "project",
      scopeId: "p-slice3-mem",
      kind: "lesson",
      title: "部署备份规范",
      body: "部署备份前必须检查配置",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    });
    const hiddenId = writeMem(rig, {
      scopeKind: "project",
      scopeId: "p-slice3-mem",
      kind: "fact",
      title: "部署备份私密条目",
      body: "部署备份的私密备注不可外泄",
      aiVisible: false,
      createdByKind: "human",
      createdById: "owner",
    });

    const out = rig.m3.evaluatePushCandidates({
      sessionUid: "mem-sess",
      projectId: "unused-project-id",
      query: "部署备份",
    });
    expect(out).toHaveLength(1);
    const cand = out[0]!;
    expect(cand).toMatchObject({
      category: "relevant_memory",
      score: 70,
      provenanceKind: "memory",
      provenanceId: visibleId,
      dedupKey: `mem:${visibleId}:mem-sess`,
      title: "相关经验：部署备份规范",
    });
    expect(out.some((c) => c.provenanceId === hiddenId)).toBe(false);
    expect(cand.decayReason).toBeUndefined();

    // Search audit side effect is preserved for the visible memory only.
    const access = rig.memoryDb
      .prepare("SELECT * FROM mem_access WHERE action = 'search_hit' ORDER BY rowid ASC")
      .all();
    expect(access.map((r) => String(r.entry_id))).toEqual([visibleId]);
    expect(access[0]).toMatchObject({ actor_kind: "ai", actor_id: "ai:search" });
    expect(String(access[0]!.context_json ?? "")).toContain("部署备份");

    const uses = (id: string): number =>
      Number(rig.memoryDb.prepare("SELECT uses FROM mem_utility WHERE entry_id = ?").get(id)?.uses ?? 0);
    expect(uses(visibleId)).toBe(1);
    expect(uses(hiddenId)).toBe(0);

    // KB-10 isolation: push suggestion path never queries/audits corpus.
    const corpusLogCount = Number(
      rig.controlDb.prepare("SELECT count(*) AS n FROM sf_corpus_access_log").get()?.n ?? 0,
    );
    expect(corpusLogCount).toBe(0);

    const rows = pushLog(rig);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      push_id: cand.pushId,
      dedup_key: `mem:${visibleId}:mem-sess`,
      session_uid: "mem-sess",
      category: "relevant_memory",
      entry_id: visibleId,
      score: 70,
      status: "delivered",
    });
  });

  it("dedups relevant memory per sessionUid with a global fallback and separate scopes", () => {
    const rig = newRig();
    const entryId = writeMem(rig, {
      scopeKind: "project",
      scopeId: "p-slice3-dedup",
      kind: "lesson",
      title: "回滚检查单",
      body: "回滚前核对版本与索引",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    });

    expect(rig.m3.evaluatePushCandidates({ sessionUid: "sess-a", query: "回滚检查" })).toHaveLength(1);
    expect(rig.m3.evaluatePushCandidates({ sessionUid: "sess-a", query: "回滚检查" })).toEqual([]);
    expect(rig.m3.evaluatePushCandidates({ sessionUid: "sess-b", query: "回滚检查" })).toHaveLength(1);
    const globalOut = rig.m3.evaluatePushCandidates({ query: "回滚检查" });
    expect(globalOut).toHaveLength(1);
    expect(globalOut[0]!.dedupKey).toBe(`mem:${entryId}:global`);
    expect(rig.m3.evaluatePushCandidates({ query: "回滚检查" })).toEqual([]);

    const rows = pushLog(rig);
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => String(r.session_uid)).sort()).toEqual(["", "sess-a", "sess-b"]);
    expect(rows.every((r) => r.entry_id === entryId)).toBe(true);
    expect(rows.map((r) => String(r.dedup_key)).sort()).toEqual(
      [`mem:${entryId}:global`, `mem:${entryId}:sess-a`, `mem:${entryId}:sess-b`].sort(),
    );
  });

  it("applies memory scope:<scopeId> decay and local mem:<id> silent suppression", () => {
    const rig = newRig();
    const entryId = writeMem(rig, {
      scopeKind: "project",
      scopeId: "p-slice3-decay",
      kind: "lesson",
      title: "索引重建步骤",
      body: "索引重建先停写入再校验",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    });
    seedAttention(rig, "scope:p-slice3-decay", 0, 1);
    let out = rig.m3.evaluatePushCandidates({ sessionUid: "scope-decay", query: "索引重建" });
    expect(out).toHaveLength(1);
    expect(out[0]!.score).toBeCloseTo(35, 5);
    expect(out[0]!.decayReason).toBe("scope_decay:scope:p-slice3-decay");

    // Local mem:<id> silent suppression on a fresh rig.
    const silentRig = newRig();
    const silentId = writeMem(silentRig, {
      scopeKind: "project",
      scopeId: "p-slice3-silent",
      kind: "lesson",
      title: "索引重建静默条目",
      body: "索引重建先停写入再校验",
      aiVisible: true,
      createdByKind: "human",
      createdById: "owner",
    });
    seedAttention(silentRig, `mem:${silentId}`, 0, 2);
    expect(silentRig.m3.evaluatePushCandidates({ sessionUid: "silent-sess", query: "索引重建" })).toEqual([]);
    expect(pushLog(silentRig)).toHaveLength(0);
    // Query path still runs its normal search audit even though push is silenced.
    expect(silentRig.memoryDb.prepare("SELECT count(*) AS n FROM mem_access WHERE action = 'search_hit'").get()?.n).toBe(1);
    expect(entryId.length).toBeGreaterThan(0);
  });

  it("treats a failed federated search result as no memory candidates without throwing", () => {
    const rig = newRig();
    const spy = vi.spyOn(rig.m3, "searchFederated").mockReturnValue({
      ok: false,
      code: "SEARCH_DOWN",
      message: "simulated federated search failure",
    } as never);
    let out: ReturnType<M3MemoryVaultStore["evaluatePushCandidates"]>;
    let callCount = 0;
    try {
      out = rig.m3.evaluatePushCandidates({ query: "部署备份" });
      callCount = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
    expect(callCount).toBe(1);
    expect(out!).toEqual([]);
    expect(pushLog(rig)).toHaveLength(0);
  });
});

describe("W3 M3 PushEngine slice — top-5 cap, ordering and delivery-log transaction", () => {
  it("caps at five highest-scoring candidates and only logs the delivered ones", () => {
    const rig = newRig();
    const botIds = [1, 2, 3].map((n) => createBot(rig, `帽测BOT${n}`));
    const sessionUids = botIds.map((botId, i) => newSession(rig, botId, `cap-session-${i}`));
    for (const uid of sessionUids) {
      expectOk(
        rig.engine.upsertPresence({ sessionUid: uid, writeScopes: ["i:/w3-slice3/cap"], status: "active" }),
        "presence",
      );
    }
    const fnIds = [
      blockedFunction(rig, "slice3-cap-a", "帽测熔断A"),
      blockedFunction(rig, "slice3-cap-b", "帽测熔断B"),
      blockedFunction(rig, "slice3-cap-c", "帽测熔断C"),
    ];

    // Raw candidates: 3 pairwise overlaps (95) + 3 blocked functions (88) = 6 -> top 5.
    const out = rig.m3.evaluatePushCandidates({});
    expect(out).toHaveLength(5);
    expect(out.map((c) => c.score)).toEqual([95, 95, 95, 88, 88]);
    expect(out.filter((c) => c.category === "write_scope_overlap")).toHaveLength(3);
    const deliveredFns = out.filter((c) => c.category === "function_circuit_break");
    expect(deliveredFns).toHaveLength(2);

    const rows = pushLog(rig);
    expect(rows).toHaveLength(5);
    expect(new Set(rows.map((r) => String(r.category)))).toEqual(
      new Set(["write_scope_overlap", "function_circuit_break"]),
    );

    // The one function candidate that did not make the top 5 was not logged, so it surfaces next.
    const loggedFnIds = new Set(rows.map((r) => String(r.entry_id)));
    const unloggedFnId = fnIds.find((id) => !loggedFnIds.has(id));
    expect(unloggedFnId).toBeDefined();
    const second = rig.m3.evaluatePushCandidates({});
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({
      category: "function_circuit_break",
      provenanceId: unloggedFnId,
      score: 88,
    });
    expect(pushLog(rig)).toHaveLength(6);
  });

  it("rolls back the whole mem_push_log transaction on a late insert failure and resumes after recovery", () => {
    const rig = newRig();
    seedOverlap(rig, "tx");
    blockedFunction(rig, "slice3-fn-tx", "事务熔断职能");

    rig.memoryDb.exec(
      `CREATE TRIGGER w3_slice3_push_abort BEFORE INSERT ON mem_push_log
       WHEN NEW.category = 'function_circuit_break'
       BEGIN SELECT RAISE(ABORT, 'w3-slice3-push-log-abort'); END;`,
    );
    let failed: unknown = null;
    try {
      rig.m3.evaluatePushCandidates({ sessionUid: "tx-sess" });
    } catch (err) {
      failed = err;
    } finally {
      rig.memoryDb.exec("DROP TRIGGER IF EXISTS w3_slice3_push_abort");
    }
    expect(failed).toBeInstanceOf(Error);
    expect(String((failed as Error).message)).toContain("w3-slice3-push-log-abort");
    // The overlap row was inserted first (score 95) and must also be rolled back.
    expect(pushLog(rig)).toHaveLength(0);

    // After removing the failing trigger both candidates are emitted and logged.
    const recovered = rig.m3.evaluatePushCandidates({ sessionUid: "tx-sess" });
    expect(recovered.map((c) => c.category).sort()).toEqual(["function_circuit_break", "write_scope_overlap"]);
    expect(pushLog(rig)).toHaveLength(2);
    expect(rig.m3.evaluatePushCandidates({ sessionUid: "tx-sess" })).toEqual([]);
  });
});
