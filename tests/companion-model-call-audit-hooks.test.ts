/**
 * Phase II P2 modelrun-ledger — generator hooks (T12–T24), fake LLM only, real SQLite.
 *
 * Covers the four source kinds, all four outcomes, invalid output, pre-model zero rows,
 * best-effort failure isolation, modelRunId backfill, usage NULL-vs-0 and exact counting.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DomainResult } from "../src/domain/types.ts";
import type { DshLlmStreamChunk, DshLlmRuntimeLike } from "../src/app/llm-runtime-helper.ts";
import {
  CompanionThreadSummaryGenerationError,
  createCompanionThreadSummaryGenerator,
} from "../src/app/companion-thread-summary-generator.ts";
import {
  CompanionThreadSummaryService,
  type CompanionThreadSummaryGenerateInput,
} from "../src/app/companion-thread-summary-service.ts";
import {
  createCompanionSummaryCandidateGenerator,
} from "../src/app/companion-summary-candidate-generator.ts";
import { CompanionSummaryCandidateService } from "../src/app/companion-summary-candidate-service.ts";
import { createCompanionSelfSuggestionGenerator } from "../src/app/companion-self-suggestion-generator.ts";
import { CompanionSelfSuggestionService } from "../src/app/companion-self-suggestion-service.ts";
import { CompanionSummaryAutoScheduler } from "../src/app/companion-summary-auto-scheduler.ts";
import { CompanionSummaryAutoPolicyStore } from "../src/storage/companion-summary-auto-policy-store.ts";
import { CompanionSummaryCandidateStore } from "../src/storage/companion-summary-candidate-store.ts";
import { CompanionSelfSuggestionStore } from "../src/storage/companion-self-suggestion-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import { CompanionModelCallAuditStore } from "../src/storage/companion-model-call-audit-store.ts";
import type { CompanionModelCallAuditSink } from "../src/app/companion-model-call-audit.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const OWNER = "owner";
const T0 = "2026-12-22T10:00:00.000Z";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-mca-hooks-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  return result.data;
}

interface Behavior {
  readonly chunks?: readonly DshLlmStreamChunk[];
  readonly error?: Error;
  readonly hang?: boolean;
}

function stopText(text: string, usage?: DshLlmStreamChunk["usage"]): Behavior {
  return {
    chunks: [
      { type: "text-delta", delta: text },
      { type: "finish", reason: { kind: "stop" }, ...(usage ? { usage } : {}) },
    ],
  };
}

function makeFakeLlm() {
  const calls: unknown[] = [];
  let current: Behavior = stopText("有效摘要");
  const llm: DshLlmRuntimeLike = {
    stream(args) {
      calls.push(args);
      const b = current;
      return (async function* () {
        if (b.error) throw b.error;
        if (b.hang) {
          await new Promise<never>((_resolve, reject) => {
            const fail = () => reject(new Error("provider-secret-abort"));
            if (args.signal?.aborted) fail();
            else args.signal?.addEventListener("abort", fail, { once: true });
          });
          return;
        }
        for (const chunk of b.chunks ?? []) yield chunk;
      })();
    },
  };
  return {
    llm,
    calls,
    setBehavior(next: Behavior) { current = next; },
  };
}

interface SummaryHarness {
  readonly storage: SqliteStorage;
  readonly db: SqliteStorage["controlDb"];
  readonly companion: CompanionStore;
  readonly summaryStore: CompanionThreadSummaryStore;
  readonly audit: CompanionModelCallAuditStore;
  readonly service: CompanionThreadSummaryService;
  readonly llm: ReturnType<typeof makeFakeLlm>;
  readonly addTurn: (threadId?: string, text?: string) => string;
  readonly auditRows: () => Array<Record<string, any>>;
}

function openSummaryHarness(options: { readonly sink?: CompanionModelCallAuditSink | null; readonly timeoutMs?: number } = {}): SummaryHarness {
  const storage = SqliteStorage.open({ dataDir: tempDir("summary"), lock: false, memoryAccessRetention: false });
  cleanups.push(() => { try { storage.close(); } catch { /* best effort */ } });
  const db = storage.controlDb;
  const companion = new CompanionStore(db);
  companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const summaryStore = new CompanionThreadSummaryStore(db, { ownerId: OWNER });
  const audit = new CompanionModelCallAuditStore(db, { ownerId: OWNER });
  const llm = makeFakeLlm();
  const generator = createCompanionThreadSummaryGenerator({
    llm: llm.llm,
    agentDefaultModel: { currentSelection: () => ({ provider: "route-a", model: "model-a" }) },
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    modelCallAudit: options.sink === undefined ? audit : options.sink,
  });
  const service = new CompanionThreadSummaryService({ summaryStore, companionStore: companion, generate: generator });
  let counter = 0;
  const addTurn = (threadId?: string, text = "请总结这个项目的下一步。"): string => {
    counter += 1;
    const history = threadId ? companion.messagesWithSeq(threadId) : [];
    const turn = companion.commitTurn({
      requestId: `mca-hooks-${counter}`,
      text,
      reply: { text: "下一步先核对预算，再安排评审。", model: "route-a/model-a", sources: [] },
      ...(threadId ? { threadId, previousId: history.at(-1)!.id } : {}),
    });
    return turn.thread.id!;
  };
  return {
    storage, db, companion, summaryStore, audit, service, llm, addTurn,
    auditRows: () => db.prepare("SELECT * FROM sf_companion_model_call_audit ORDER BY seq").all() as Array<Record<string, any>>,
  };
}

function makeSummaryInput(): CompanionThreadSummaryGenerateInput {
  return {
    threadId: "ct_direct_1",
    sourceMessageIds: ["cm_1"],
    messages: [{ id: "cm_1", seq: 1, role: "user", text: "请总结。", createdAt: T0 }],
  };
}

describe("T12–T24 — companion model call audit hooks", () => {
  it("T12: summary_manual success → exactly 1 row (thread/provider/model/outcome/usage/duration)", async () => {
    const h = openSummaryHarness();
    h.llm.setBehavior(stopText("摘要成功", { inputTokens: 11, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 2, reasoningTokens: 5 }));
    const threadId = h.addTurn();
    const result = expectOk(await h.service.summarizeThread(threadId));
    expect(result.generated).toBe(true);
    const rows = h.auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source_kind: "summary_manual", source_id: null, thread_id: threadId,
      provider: "route-a", model: "model-a", outcome: "ok", finish_kind: "stop", error_code: null,
      input_tokens: 11, output_tokens: 7, cache_read_tokens: 3, cache_write_tokens: 2, reasoning_tokens: 5,
    });
    expect(Number(rows[0]!.duration_ms)).toBeGreaterThanOrEqual(0);
    expect(rows[0]!.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(rows[0]!.finished_at >= rows[0]!.started_at).toBe(true);
    expect(h.llm.calls).toHaveLength(1);
  });

  it("T13: CompanionSummaryAutoScheduler.tick success → 1 row with source_kind summary_auto (not manual)", async () => {
    const h = openSummaryHarness();
    const policyStore = new CompanionSummaryAutoPolicyStore(h.db, { ownerId: OWNER, now: () => T0 });
    const configured = policyStore.configure({ enabled: true, minNewMessages: 1, cooldownSeconds: 30, expectedVersion: 0 });
    expect(configured.ok).toBe(true);
    h.addTurn();
    const scheduler = new CompanionSummaryAutoScheduler({
      policyStore,
      threadSummaryStore: h.summaryStore,
      summaryService: h.service,
      listThreads: () => h.companion.threads({ limit: 100 }),
      profile: () => ({ allowContext: true, quiet: false }),
      now: () => Date.now(),
    });
    const result = await scheduler.tick();
    expect(result.modelCalls).toBe(1);
    const rows = h.auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source_kind).toBe("summary_auto");
    expect(rows[0]!.outcome).toBe("ok");
  });

  it("T14: candidate extract success → 1 candidate_extract row with source_id == snapshot.id and thread_id", async () => {
    const storage = SqliteStorage.open({ dataDir: tempDir("candidate"), lock: false, memoryAccessRetention: false });
    cleanups.push(() => { try { storage.close(); } catch { /* best effort */ } });
    const db = storage.controlDb;
    const companion = new CompanionStore(db);
    companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
    const summaryStore = new CompanionThreadSummaryStore(db, { ownerId: OWNER });
    const candidateStore = new CompanionSummaryCandidateStore(db, { ownerId: OWNER });
    const audit = new CompanionModelCallAuditStore(db, { ownerId: OWNER });
    const llm = makeFakeLlm();
    llm.setBehavior(stopText(JSON.stringify({ candidates: [] })));
    const generate = createCompanionSummaryCandidateGenerator({
      llm: llm.llm,
      agentDefaultModel: { currentSelection: () => ({ provider: "route-a", model: "model-a" }) },
      modelCallAudit: audit,
    });
    const service = new CompanionSummaryCandidateService({
      candidateStore, summaryStore, companionStore: companion, generate, now: () => new Date().toISOString(),
    });
    const turn = companion.commitTurn({
      requestId: "mca-cand-1", text: "候选问题",
      reply: { text: "候选答复", model: "route-a/model-a", sources: [] },
    });
    const threadId = turn.thread.id!;
    const all = companion.messagesWithSeq(threadId);
    const saved = expectOk(summaryStore.recordGenerated({
      threadId, text: "候选摘要正文", sourceMessageIds: all.map((m) => m.id),
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[all.length - 1]!.seq,
    }));
    const result = await service.extract(threadId);
    expect(result.ok).toBe(true);
    const rows = db.prepare("SELECT * FROM sf_companion_model_call_audit ORDER BY seq").all() as Array<Record<string, any>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source_kind: "candidate_extract", source_id: saved.id, thread_id: threadId,
      provider: "route-a", model: "model-a", outcome: "ok",
    });
  });

  it("T15: self suggestion extract success → 1 self_suggest row with source_id == snapshot.id and thread_id", async () => {
    const storage = SqliteStorage.open({ dataDir: tempDir("self"), lock: false, memoryAccessRetention: false });
    cleanups.push(() => { try { storage.close(); } catch { /* best effort */ } });
    const db = storage.controlDb;
    const companion = new CompanionStore(db);
    companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
    const summaryStore = new CompanionThreadSummaryStore(db, { ownerId: OWNER });
    const selfStore = new CompanionSelfStore(db, { ownerId: OWNER });
    const suggestionStore = new CompanionSelfSuggestionStore(db, { companionId: selfStore.getIdentity().id });
    const audit = new CompanionModelCallAuditStore(db, { ownerId: OWNER });
    const llm = makeFakeLlm();
    llm.setBehavior(stopText(JSON.stringify({ candidates: [] })));
    const generate = createCompanionSelfSuggestionGenerator({
      llm: llm.llm,
      agentDefaultModel: { currentSelection: () => ({ provider: "route-a", model: "model-a" }) },
      modelCallAudit: audit,
    });
    const service = new CompanionSelfSuggestionService({
      suggestionStore, summaryStore, selfStore, companionStore: companion, generate, now: () => new Date().toISOString(),
    });
    const turn = companion.commitTurn({
      requestId: "mca-self-1", text: "自我问题",
      reply: { text: "自我答复", model: "route-a/model-a", sources: [] },
    });
    const threadId = turn.thread.id!;
    const all = companion.messagesWithSeq(threadId);
    const saved = expectOk(summaryStore.recordGenerated({
      threadId, text: "自我摘要正文", sourceMessageIds: all.map((m) => m.id),
      coveredStartSeq: all[0]!.seq, coveredEndSeq: all[all.length - 1]!.seq,
    }));
    const result = await service.extract(threadId);
    expect(result.ok).toBe(true);
    const rows = db.prepare("SELECT * FROM sf_companion_model_call_audit ORDER BY seq").all() as Array<Record<string, any>>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source_kind: "self_suggest", source_id: saved.id, thread_id: threadId, outcome: "ok",
    });
  });

  it("T16: timeout reply → 1 timeout row with provider_timeout; original SUMMARY_GENERATION_FAILED unchanged, no summary", async () => {
    const h = openSummaryHarness({ timeoutMs: 10 });
    h.llm.setBehavior({ hang: true });
    const threadId = h.addTurn();
    const result = await h.service.summarizeThread(threadId);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("SUMMARY_GENERATION_FAILED");
    const rows = h.auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe("timeout");
    expect(rows[0]!.error_code).toBe("provider_timeout");
    expect(h.summaryStore.listHistory(threadId)).toEqual([]);
  });

  it("T17: pre-aborted signal → 0 rows; mid-flight abort → 1 aborted row, no summary, original code unchanged", async () => {
    const pre = openSummaryHarness();
    const preThread = pre.addTurn();
    const preController = new AbortController();
    preController.abort();
    const preResult = await pre.service.summarizeThread(preThread, { force: true, signal: preController.signal });
    expect(preResult.ok).toBe(false);
    if (!preResult.ok) expect(preResult.code).toBe("SUMMARY_GENERATION_FAILED");
    expect(pre.auditRows()).toHaveLength(0);
    expect(pre.llm.calls).toHaveLength(0);

    const mid = openSummaryHarness();
    const midThread = mid.addTurn();
    mid.llm.setBehavior({ hang: true });
    const controller = new AbortController();
    const pending = mid.service.summarizeThread(midThread, { force: true, signal: controller.signal });
    const deadline = Date.now() + 2000;
    while (mid.llm.calls.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    controller.abort();
    const midResult = await pending;
    expect(midResult.ok).toBe(false);
    if (!midResult.ok) expect(midResult.code).toBe("SUMMARY_GENERATION_FAILED");
    const rows = mid.auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.outcome).toBe("aborted");
    expect(rows[0]!.error_code).toBe("provider_aborted");
    expect(mid.summaryStore.listHistory(midThread)).toEqual([]);
  });

  it("T18: reply.threw / finishKind error / non-stop error → outcome error with fixed error_code, same external code", async () => {
    const cases: Array<[Behavior, string]> = [
      [{ error: new Error("provider-secret-SECRET") }, "transport_error"],
      [{ chunks: [{ type: "finish", reason: { kind: "error" } }] }, "provider_error"],
      [{ chunks: [{ type: "text-delta", delta: "x" }, { type: "finish", reason: { kind: "max-tokens" } }] }, "unknown_error"],
    ];
    for (const [behavior, code] of cases) {
      const h = openSummaryHarness();
      h.llm.setBehavior(behavior);
      const threadId = h.addTurn();
      const result = await h.service.summarizeThread(threadId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("SUMMARY_GENERATION_FAILED");
      const rows = h.auditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.outcome).toBe("error");
      expect(rows[0]!.error_code).toBe(code);
      expect(JSON.stringify(rows[0])).not.toContain("provider-secret-SECRET");
    }
  });

  it("T19: stop reply with invalid summary text → 1 error row invalid_output (not ok), no summary", async () => {
    for (const text of ["   ", "字".repeat(4001)]) {
      const h = openSummaryHarness();
      h.llm.setBehavior(stopText(text));
      const threadId = h.addTurn();
      const result = await h.service.summarizeThread(threadId);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("SUMMARY_GENERATION_INVALID");
      const rows = h.auditRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.outcome).toBe("error");
      expect(rows[0]!.error_code).toBe("invalid_output");
      expect(h.summaryStore.listHistory(threadId)).toEqual([]);
    }
  });

  it("T20: pre-model failures produce 0 rows (no llm / no route / pre-aborted / up_to_date / rollup-required)", async () => {
    const audit = new CompanionModelCallAuditStore(openSummaryHarness().db, { ownerId: OWNER });
    const noLlm = createCompanionThreadSummaryGenerator({ llm: null, agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) }, modelCallAudit: audit });
    await expect(noLlm(makeSummaryInput())).rejects.toBeInstanceOf(CompanionThreadSummaryGenerationError);
    expect(audit.count()).toBe(0);

    const noRoute = createCompanionThreadSummaryGenerator({ llm: makeFakeLlm().llm, agentDefaultModel: { currentSelection: () => null }, modelCallAudit: audit });
    await expect(noRoute(makeSummaryInput())).rejects.toBeInstanceOf(CompanionThreadSummaryGenerationError);
    expect(audit.count()).toBe(0);

    const h = openSummaryHarness();
    const threadId = h.addTurn();
    expectOk(await h.service.summarizeThread(threadId));
    expect(h.auditRows()).toHaveLength(1);
    const up = await h.service.summarizeThread(threadId);
    expect(up.ok && up.data.generated).toBe(false);
    expect(h.auditRows()).toHaveLength(1);

    const rollup = new CompanionThreadSummaryService({ summaryStore: h.summaryStore, companionStore: h.companion, generate: (i, c) => h.service?.generate ? (h.service as any).generate(i, c) : Promise.reject(), maxInputMessages: 1 });
    const r2 = await rollup.summarizeThread(h.addTurn());
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe("SUMMARY_ROLLUP_REQUIRED");
    expect(h.auditRows()).toHaveLength(1);
  });

  it("T21: all four entry points survive a throwing sink; success/result unchanged; no retry; modelRunId null", async () => {
    const throwing: CompanionModelCallAuditSink = { record() { throw new Error("sink exploded"); } };
    const h = openSummaryHarness({ sink: throwing });
    const threadId = h.addTurn();
    const result = await h.service.summarizeThread(threadId);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.generated).toBe(true);
      expect(result.data.summary.modelRunId).toBeNull();
    }
    expect(h.llm.calls).toHaveLength(1);

    const auto = await h.service.summarizeThread(threadId, { force: true, sourceKind: "summary_auto" });
    expect(auto.ok).toBe(true);
    expect(h.llm.calls).toHaveLength(2);

    const candidateLlm = makeFakeLlm();
    candidateLlm.setBehavior(stopText(JSON.stringify({ candidates: [] })));
    const candidateGenerator = createCompanionSummaryCandidateGenerator({
      llm: candidateLlm.llm,
      agentDefaultModel: { currentSelection: () => ({ provider: "route-a", model: "model-a" }) },
      modelCallAudit: throwing,
    });
    await expect(candidateGenerator(
      { summaryText: "摘要", sourceSummaryId: "cts_x", sourceSummaryVersion: 1 },
      { sourceKind: "candidate_extract", sourceId: "cts_x", threadId: "ct_x" },
    )).resolves.toBeDefined();
    expect(candidateLlm.calls).toHaveLength(1);

    const selfLlm = makeFakeLlm();
    selfLlm.setBehavior(stopText(JSON.stringify({ candidates: [] })));
    const selfGenerator = createCompanionSelfSuggestionGenerator({
      llm: selfLlm.llm,
      agentDefaultModel: { currentSelection: () => ({ provider: "route-a", model: "model-a" }) },
      modelCallAudit: throwing,
    });
    await expect(selfGenerator({
      summaryText: "摘要", sourceSummaryId: "cts_x", sourceSummaryVersion: 1,
      currentSelf: { expression: "", personality: "", workPrinciples: "", relationshipBoundaries: "" },
      baseActiveRevisionId: null, baseActiveRevisionVersion: null,
    }, { sourceKind: "self_suggest", sourceId: "cts_x", threadId: "ct_x" })).resolves.toBeDefined();
    expect(selfLlm.calls).toHaveLength(1);
  });

  it("T22: summary success fills modelRunId == callId (summary, DB column, snapshot view), audit row exists; failed audit → null + summary saved", async () => {
    const h = openSummaryHarness();
    const threadId = h.addTurn();
    const r = expectOk(await h.service.summarizeThread(threadId));
    const rows = h.auditRows();
    expect(rows).toHaveLength(1);
    const callId = String(rows[0]!.call_id);
    expect(r.summary.modelRunId).toBe(callId);
    const dbRow = h.db.prepare("SELECT model_run_id FROM sf_companion_thread_summaries WHERE id=?").get(r.summary.id) as { model_run_id: string };
    expect(dbRow.model_run_id).toBe(callId);
    const snap = expectOk(h.service.snapshot(threadId));
    expect(snap.active?.modelRunId).toBe(callId);
    expect(rows[0]!.thread_id).toBe(threadId);
    expect(rows[0]!.outcome).toBe("ok");

    const failing: CompanionModelCallAuditSink = {
      record() { return { ok: false, code: "BOOM", message: "x", effects: [] } as never; },
    };
    const f = openSummaryHarness({ sink: failing });
    const fThread = f.addTurn();
    const fr = await f.service.summarizeThread(fThread);
    expect(fr.ok).toBe(true);
    if (fr.ok) {
      expect(fr.data.generated).toBe(true);
      expect(fr.data.summary.modelRunId).toBeNull();
    }
    expect(f.summaryStore.listHistory(fThread)).toHaveLength(1);
  });

  it("T23: no reply.usage → five columns all NULL; usage {input:0,output:0} → zeros; unreported cache remains NULL; no estimation", async () => {
    const h = openSummaryHarness();
    const threadId = h.addTurn();
    h.llm.setBehavior(stopText("无 usage 的摘要"));
    expectOk(await h.service.summarizeThread(threadId));
    let row = h.auditRows()[0]!;
    expect(row.input_tokens).toBeNull(); expect(row.output_tokens).toBeNull(); expect(row.cache_read_tokens).toBeNull();
    expect(row.cache_write_tokens).toBeNull(); expect(row.reasoning_tokens).toBeNull();
    h.llm.setBehavior(stopText("零 usage 的摘要", { inputTokens: 0, outputTokens: 0 }));
    expectOk(await h.service.summarizeThread(threadId, { force: true }));
    row = h.auditRows()[1]!;
    expect(row.input_tokens).toBe(0); expect(row.output_tokens).toBe(0);
    expect(row.cache_read_tokens).toBeNull(); expect(row.cache_write_tokens).toBeNull(); expect(row.reasoning_tokens).toBeNull();
  });

  it("T24: one summarize = 1 row; two force = two more distinct call ids; concurrent threads each 1; up_to_date replay adds 0", async () => {
    const h = openSummaryHarness();
    const t1 = h.addTurn();
    expectOk(await h.service.summarizeThread(t1));
    expect(h.auditRows()).toHaveLength(1);
    expectOk(await h.service.summarizeThread(t1, { force: true }));
    expectOk(await h.service.summarizeThread(t1, { force: true }));
    expect(h.auditRows()).toHaveLength(3);
    expect(new Set(h.auditRows().map((r) => r.call_id)).size).toBe(3);
    const up = await h.service.summarizeThread(t1);
    expect(up.ok && up.data.generated).toBe(false);
    expect(h.auditRows()).toHaveLength(3);

    const t2 = h.addTurn();
    const t3 = h.addTurn();
    const [r2, r3] = await Promise.all([h.service.summarizeThread(t2), h.service.summarizeThread(t3)]);
    expect(r2.ok && r3.ok).toBe(true);
    expect(h.auditRows()).toHaveLength(5);
  });
});
