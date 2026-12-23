import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CompanionThreadSummaryService,
  type CompanionThreadSummaryGenerateInput,
  type CompanionThreadSummaryGenerateOutput,
} from "../src/app/companion-thread-summary-service.ts";
import type { CompanionThreadSummary } from "../src/domain/companion-thread-summary.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const OWNER = "owner";
const T0 = "2026-12-21T10:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-thread-summary-service-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function expectFail(result: DomainResult<unknown>, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.code).toBe(code);
    expect(result.effects).toEqual([]);
    expect(result.message.length).toBeGreaterThan(0);
  }
}

function makeClock(start = T0, stepMs = 1000) {
  let current = Date.parse(start);
  return {
    now: () => {
      const value = new Date(current).toISOString();
      current += stepMs;
      return value;
    },
  };
}

type RawGenerator = (
  input: CompanionThreadSummaryGenerateInput,
) => CompanionThreadSummaryGenerateOutput | Promise<CompanionThreadSummaryGenerateOutput>;

interface Harness {
  readonly storage: SqliteStorage;
  readonly companion: CompanionStore;
  readonly summaryStore: CompanionThreadSummaryStore;
  readonly service: CompanionThreadSummaryService;
  readonly calls: CompanionThreadSummaryGenerateInput[];
}

function openHarness(options: {
  readonly maxInputMessages?: number;
  readonly maxInputChars?: number;
  readonly maxMessageChars?: number;
  readonly generate?: RawGenerator;
} = {}): Harness {
  const dir = tempDir();
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => {
    try {
      storage.close();
    } catch {
      /* already closed */
    }
  });
  const companion = new CompanionStore(storage.controlDb);
  companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const clock = makeClock();
  let summarySeq = 0;
  const summaryStore = new CompanionThreadSummaryStore(storage.controlDb, {
    ownerId: OWNER,
    now: clock.now,
    newId: () => `cts_svc_${String(++summarySeq).padStart(4, "0")}`,
  });
  const calls: CompanionThreadSummaryGenerateInput[] = [];
  const rawGenerate: RawGenerator = options.generate
    ?? (async () => ({ text: `摘要 ${calls.length}` }));
  const service = new CompanionThreadSummaryService({
    summaryStore,
    companionStore: companion,
    generate: async (input) => {
      calls.push(input);
      return rawGenerate(input);
    },
    now: clock.now,
    ...(options.maxInputMessages !== undefined ? { maxInputMessages: options.maxInputMessages } : {}),
    ...(options.maxInputChars !== undefined ? { maxInputChars: options.maxInputChars } : {}),
    ...(options.maxMessageChars !== undefined ? { maxMessageChars: options.maxMessageChars } : {}),
  });
  return { storage, companion, summaryStore, service, calls };
}

let requestCounter = 0;

function addTurn(
  h: Harness,
  threadId?: string,
  texts?: { readonly user?: string; readonly assistant?: string },
): { readonly threadId: string; readonly userId: string; readonly assistantId: string } {
  requestCounter += 1;
  const requestId = `svc-summary-${requestCounter}`;
  const history = threadId ? h.companion.messagesWithSeq(threadId) : [];
  const turn = h.companion.commitTurn({
    requestId,
    text: texts?.user ?? `问题 ${requestCounter}`,
    reply: { text: texts?.assistant ?? `答复 ${requestCounter}`, model: "test/one", sources: [] },
    ...(threadId ? { threadId, previousId: history.at(-1)!.id } : {}),
  });
  return { threadId: turn.thread.id, userId: turn.user.id, assistantId: turn.assistant.id };
}

function addTurns(h: Harness, count: number, threadId?: string): string {
  let current = threadId;
  for (let index = 0; index < count; index += 1) {
    current = addTurn(h, current).threadId;
  }
  return current!;
}

interface Pointer {
  readonly id: string;
  readonly seq: number;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
}

function pointers(h: Harness, threadId: string): Pointer[] {
  return h.companion.messagesWithSeq(threadId).map((message) => ({
    id: message.id,
    seq: message.seq,
    role: message.role,
    text: message.text,
    createdAt: message.createdAt,
  }));
}

function summaryRows(h: Harness, threadId?: string): number {
  const row = threadId
    ? h.storage.controlDb.prepare(
      "SELECT COUNT(*) AS n FROM sf_companion_thread_summaries WHERE thread_id=?",
    ).get(threadId)
    : h.storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_companion_thread_summaries").get();
  return Number(row?.n ?? 0);
}

describe("CompanionThreadSummaryService — full-build and no-op", () => {
  it("S01: first summary projects only text fields with persisted seqs (not seq 1), covers the full thread, and records active v1", async () => {
    const h = openHarness();
    addTurn(h); // another thread consumes earlier global seq values
    const threadId = addTurns(h, 2);
    const pts = pointers(h, threadId);
    expect(pts.map((p) => p.seq)).not.toContain(1);
    expect(h.companion.messagesWithSeq(threadId).map((m) => m.seq)).toEqual(pts.map((p) => p.seq));
    for (const legacyMessage of h.companion.messages(threadId)) {
      expect("seq" in legacyMessage).toBe(false);
    }

    const result = expectOk(await h.service.summarizeThread(threadId));
    expect(h.calls).toHaveLength(1);
    const input = h.calls[0]!;
    expect(Object.keys(input).sort()).toEqual(["messages", "sourceMessageIds", "threadId"]);
    expect(input.threadId).toBe(threadId);
    expect(input.previousSummary).toBeUndefined();
    expect(input.messages).toEqual(pts);
    for (const message of input.messages) {
      expect(Object.keys(message).sort()).toEqual(["createdAt", "id", "role", "seq", "text"]);
    }
    expect(input.sourceMessageIds).toEqual(pts.map((p) => p.id));

    expect(result).toMatchObject({ generated: true, summary: {
      version: 1,
      status: "active",
      generationKind: "trusted_model_summary",
      coveredStartSeq: pts[0]!.seq,
      coveredEndSeq: pts.at(-1)!.seq,
      sourceMessageIds: pts.map((p) => p.id),
      text: "摘要 1",
      modelRunId: null,
      retiredAt: null,
      staleReason: null,
    } });
    expect(result.reason).toBeUndefined();
    expect(h.summaryStore.getActive(threadId)).toEqual({ summary: result.summary, staleReason: null });
    expect(h.summaryStore.listHistory(threadId).map((s) => [s.version, s.status]))
      .toEqual([[1, "active"]]);
    expect(summaryRows(h)).toBe(1);
  });

  it("S02: retrying an already-current thread is an up_to_date no-op and never calls the generator again", async () => {
    const h = openHarness();
    const threadId = addTurns(h, 2);
    const first = expectOk(await h.service.summarizeThread(threadId));

    const again = expectOk(await h.service.summarizeThread(threadId, { force: false }));
    expect(again.generated).toBe(false);
    expect(again.reason).toBe("up_to_date");
    expect(again.summary).toEqual(first.summary);
    expect(h.calls).toHaveLength(1);
    expect(summaryRows(h, threadId)).toBe(1);
    expect(h.summaryStore.listHistory(threadId).map((s) => s.version)).toEqual([1]);
  });

  it("S03: force on a short thread rebuilds all messages, retires the old active row and retains its history", async () => {
    const h = openHarness();
    const threadId = addTurns(h, 2);
    const pts = pointers(h, threadId);
    const v1 = expectOk(await h.service.summarizeThread(threadId));

    const v2 = expectOk(await h.service.summarizeThread(threadId, { force: true }));
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.previousSummary).toBeUndefined();
    expect(h.calls[1]!.messages).toEqual(pts);
    expect(h.calls[1]!.sourceMessageIds).toEqual(pts.map((p) => p.id));
    expect(v2.generated).toBe(true);
    expect(v2.summary.version).toBe(2);
    expect(v2.summary.status).toBe("active");
    expect(v2.summary.text).toBe("摘要 2");
    const history = h.summaryStore.listHistory(threadId);
    expect(history.map((s) => [s.version, s.status, s.staleReason])).toEqual([
      [2, "active", null],
      [1, "retired", null],
    ]);
    expect(history[1]!.id).toBe(v1.summary.id);
    expect(history[1]!.text).toBe(v1.summary.text);
    expect(history[1]!.retiredAt).toBe(v2.summary.activatedAt);
    expect(summaryRows(h, threadId)).toBe(2);
  });

  it("S30: a per-call now overrides the injected clock for the recorded summary timestamps", async () => {
    const h = openHarness();
    const threadId = addTurns(h, 1);
    const at = "2026-12-22T01:00:00.000Z";
    const result = expectOk(await h.service.summarizeThread(threadId, { now: at }));
    expect(result.generated).toBe(true);
    expect(result.summary.activatedAt).toBe(at);
    expect(result.summary.createdAt).toBe(at);
  });
});

describe("CompanionThreadSummaryService — rolling coverage", () => {
  it("S04: after new messages make the active row stale, a long thread rolls from previousSummary plus only new messages", async () => {
    const h = openHarness({ maxInputMessages: 4 });
    const threadId = addTurns(h, 2);
    const v1 = expectOk(await h.service.summarizeThread(threadId));
    addTurn(h, threadId);
    const all = pointers(h, threadId);
    const fresh = h.summaryStore.getActive(threadId);
    expect(fresh).toEqual({ summary: null, staleReason: "thread_advanced" });
    expect(h.summaryStore.listHistory(threadId)[0]!.status).toBe("active");

    const v2 = expectOk(await h.service.summarizeThread(threadId));
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.previousSummary).toEqual({
      version: 1,
      text: v1.summary.text,
      coveredEndSeq: v1.summary.coveredEndSeq,
    });
    expect(h.calls[1]!.messages).toEqual(all.slice(4));
    expect(h.calls[1]!.sourceMessageIds).toEqual(all.map((p) => p.id));
    expect(v2.generated).toBe(true);
    expect(v2.summary.version).toBe(2);
    expect(v2.summary.coveredStartSeq).toBe(all[0]!.seq);
    expect(v2.summary.coveredEndSeq).toBe(all.at(-1)!.seq);
    expect(v2.summary.sourceMessageIds).toEqual(all.map((p) => p.id));
    const history = h.summaryStore.listHistory(threadId);
    expect(history.map((s) => [s.version, s.status, s.staleReason])).toEqual([
      [2, "active", null],
      [1, "stale", "thread_advanced"],
    ]);
    expect(history[1]!.id).toBe(v1.summary.id);
    expect(history[1]!.text).toBe(v1.summary.text);
  });

  it("S05: a second roll uses only the latest active summary and its immediate new messages, keeping the full source union", async () => {
    const h = openHarness({ maxInputMessages: 4 });
    const threadId = addTurns(h, 2);
    expectOk(await h.service.summarizeThread(threadId));
    addTurn(h, threadId);
    const v2 = expectOk(await h.service.summarizeThread(threadId));
    addTurn(h, threadId);
    const all = pointers(h, threadId);

    const v3 = expectOk(await h.service.summarizeThread(threadId));
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2]!.previousSummary).toEqual({
      version: 2,
      text: v2.summary.text,
      coveredEndSeq: v2.summary.coveredEndSeq,
    });
    expect(h.calls[2]!.messages).toEqual(all.slice(6));
    expect(h.calls[2]!.sourceMessageIds).toEqual(all.map((p) => p.id));
    expect(v3.summary.version).toBe(3);
    expect(v3.summary.sourceMessageIds).toEqual(all.map((p) => p.id));
    expect(h.summaryStore.listHistory(threadId).map((s) => [s.version, s.status]))
      .toEqual([[3, "active"], [2, "stale"], [1, "stale"]]);
    expect(summaryRows(h, threadId)).toBe(3);
  });

  it("S06: force on a fresh over-threshold summary rolls with the previous summary and zero new messages, retiring the old active row", async () => {
    const h = openHarness({ maxInputMessages: 2 });
    const threadId = addTurn(h).threadId;
    expectOk(await h.service.summarizeThread(threadId));
    addTurn(h, threadId);
    const v2 = expectOk(await h.service.summarizeThread(threadId));
    expect(v2.summary.version).toBe(2);
    expect(v2.summary.sourceMessageIds).toHaveLength(4);

    const v3 = expectOk(await h.service.summarizeThread(threadId, { force: true }));
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2]!.previousSummary).toEqual({
      version: 2,
      text: v2.summary.text,
      coveredEndSeq: v2.summary.coveredEndSeq,
    });
    expect(h.calls[2]!.messages).toEqual([]);
    expect(h.calls[2]!.sourceMessageIds).toEqual(v2.summary.sourceMessageIds);
    expect(v3.summary.version).toBe(3);
    expect(v3.summary.sourceMessageIds).toEqual(v2.summary.sourceMessageIds);
    const history = h.summaryStore.listHistory(threadId);
    expect(history.map((s) => [s.version, s.status, s.staleReason])).toEqual([
      [3, "active", null],
      [2, "retired", null],
      [1, "stale", "thread_advanced"],
    ]);
  });

  it("S07: the default threshold of 80 messages allows a full first summary and forces rolling at 82", async () => {
    const h = openHarness();
    const threadId = addTurns(h, 40);
    const full = expectOk(await h.service.summarizeThread(threadId));
    expect(full.summary.sourceMessageIds).toHaveLength(80);
    expect(full.summary.coveredStartSeq).toBe(1);
    expect(full.summary.coveredEndSeq).toBe(80);
    expect(h.calls[0]!.messages).toHaveLength(80);

    addTurn(h, threadId);
    const rolled = expectOk(await h.service.summarizeThread(threadId));
    expect(h.calls).toHaveLength(2);
    expect(h.calls[1]!.messages).toHaveLength(2);
    expect(h.calls[1]!.previousSummary).toEqual({
      version: 1,
      text: full.summary.text,
      coveredEndSeq: 80,
    });
    expect(rolled.summary.sourceMessageIds).toHaveLength(82);
    expect(rolled.summary.coveredEndSeq).toBe(82);
    expect(rolled.summary.version).toBe(2);
  });

  it("S08: an over-threshold thread with no previous summary returns SUMMARY_ROLLUP_REQUIRED, with no generator call or write", async () => {
    const h = openHarness({ maxInputMessages: 2 });
    const threadId = addTurns(h, 2);
    const before = pointers(h, threadId);

    expectFail(await h.service.summarizeThread(threadId), "SUMMARY_ROLLUP_REQUIRED");
    expect(h.calls).toHaveLength(0);
    expect(summaryRows(h)).toBe(0);
    expect(pointers(h, threadId)).toEqual(before);
    expect(h.summaryStore.getActive(threadId)).toEqual({ summary: null, staleReason: null });
  });

  it("S09: a terminal stale row is not a rollup base; an over-threshold thread needs SUMMARY_ROLLUP_REQUIRED", async () => {
    const h = openHarness({ maxInputMessages: 2 });
    const threadId = addTurn(h).threadId;
    expectOk(await h.service.summarizeThread(threadId));
    addTurn(h, threadId);
    expectOk(h.summaryStore.invalidate(threadId, "owner_invalidated_for_test"));

    expectFail(await h.service.summarizeThread(threadId), "SUMMARY_ROLLUP_REQUIRED");
    expect(h.calls).toHaveLength(1);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.listHistory(threadId).map((s) => [s.version, s.status]))
      .toEqual([[1, "stale"]]);
  });

  it("S10: a terminal stale row on a short thread does not block a fresh full rebuild (kept as history)", async () => {
    const h = openHarness();
    const threadId = addTurns(h, 2);
    const v1 = expectOk(await h.service.summarizeThread(threadId));
    expectOk(h.summaryStore.invalidate(threadId, "owner_invalidated_for_test"));

    const v2 = expectOk(await h.service.summarizeThread(threadId));
    expect(v2.generated).toBe(true);
    expect(v2.summary.version).toBe(2);
    expect(h.calls[1]!.previousSummary).toBeUndefined();
    expect(h.calls[1]!.messages).toEqual(pointers(h, threadId));
    const history = h.summaryStore.listHistory(threadId);
    expect(history.map((s) => [s.version, s.status])).toEqual([[2, "active"], [1, "stale"]]);
    expect(history[1]!.id).toBe(v1.summary.id);
    expect(history[1]!.staleReason).toBe("owner_invalidated_for_test");
  });
});

describe("CompanionThreadSummaryService — source integrity and input limits", () => {
  it("S11: a missing previous source on an over-threshold thread returns SUMMARY_SOURCE_INCOMPLETE without generation or overwrite", async () => {
    const h = openHarness({ maxInputMessages: 2 });
    const threadId = addTurn(h).threadId;
    expectOk(await h.service.summarizeThread(threadId));
    addTurn(h, threadId);
    const all = pointers(h, threadId);
    h.storage.controlDb.prepare("DELETE FROM sf_companion_messages WHERE id=?").run(all[0]!.id);
    const historyBefore = h.summaryStore.listHistory(threadId);

    expectFail(await h.service.summarizeThread(threadId), "SUMMARY_SOURCE_INCOMPLETE");
    expect(h.calls).toHaveLength(1);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.listHistory(threadId)).toEqual(historyBefore);
    expect(h.summaryStore.getActive(threadId)).toEqual({ summary: null, staleReason: "thread_advanced" });
  });

  it("S12: an active summary with a deleted source is never silently replaced even when the remaining thread fits the full-build limit", async () => {
    const h = openHarness({ maxInputMessages: 4 });
    const threadId = addTurns(h, 2);
    const all = pointers(h, threadId);
    expectOk(await h.service.summarizeThread(threadId));
    h.storage.controlDb.prepare("DELETE FROM sf_companion_messages WHERE id=?").run(all[0]!.id);
    expect(pointers(h, threadId).length).toBeLessThanOrEqual(4);
    expect(h.summaryStore.getActive(threadId)).toEqual({ summary: null, staleReason: "source_missing" });

    expectFail(await h.service.summarizeThread(threadId), "SUMMARY_SOURCE_INCOMPLETE");
    expect(h.calls).toHaveLength(1);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.listHistory(threadId)[0]!.status).toBe("active");
  });

  it("S13: an over-threshold roll whose union exceeds the 200-source store limit fails before generation and keeps the old row", async () => {
    const h = openHarness({ maxInputMessages: 200 });
    const threadId = addTurns(h, 100);
    const v1 = expectOk(await h.service.summarizeThread(threadId));
    expect(v1.summary.sourceMessageIds).toHaveLength(200);
    addTurn(h, threadId);

    expectFail(await h.service.summarizeThread(threadId), "SUMMARY_SOURCE_LIMIT_EXCEEDED");
    expect(h.calls).toHaveLength(1);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.listHistory(threadId)).toEqual([v1.summary]);
  });

  it("S14: total input characters over maxInputChars returns SUMMARY_INPUT_TOO_LARGE with no generation or rows", async () => {
    const h = openHarness({ maxInputChars: 20, maxMessageChars: 100 });
    const threadId = addTurn(h, undefined, { user: "a".repeat(11), assistant: "b".repeat(10) }).threadId;

    expectFail(await h.service.summarizeThread(threadId), "SUMMARY_INPUT_TOO_LARGE");
    expect(h.calls).toHaveLength(0);
    expect(summaryRows(h)).toBe(0);
  });

  it("S15: per-message limits count Unicode code points, not UTF-16 units, and reject an oversized message without calling the generator", async () => {
    const allowed = openHarness({ maxInputChars: 1000, maxMessageChars: 3 });
    const okThread = addTurn(allowed, undefined, { user: "😀😀😀", assistant: "答" }).threadId;
    const ok = expectOk(await allowed.service.summarizeThread(okThread));
    expect(ok.generated).toBe(true);
    expect(allowed.calls[0]!.messages[0]!.text).toBe("😀😀😀");

    const rejected = openHarness({ maxInputChars: 1000, maxMessageChars: 2 });
    const badThread = addTurn(rejected, undefined, { user: "😀😀😀", assistant: "答" }).threadId;
    expectFail(await rejected.service.summarizeThread(badThread), "SUMMARY_INPUT_TOO_LARGE");
    expect(rejected.calls).toHaveLength(0);
    expect(summaryRows(rejected)).toBe(0);
  });

  it("S16: rolling budget includes previousSummary text and only the new messages; oversize rejects before generation", async () => {
    const h = openHarness({ maxInputMessages: 2, maxInputChars: 10 });
    const threadId = addTurn(h, undefined, { user: "q", assistant: "a" }).threadId;
    expectOk(await h.service.summarizeThread(threadId)); // generated "摘要 1" = 4 code points
    addTurn(h, threadId, { user: "new", assistant: "reply" }); // 8 + previous 4 > 10

    expectFail(await h.service.summarizeThread(threadId), "SUMMARY_INPUT_TOO_LARGE");
    expect(h.calls).toHaveLength(1);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.getActive(threadId)).toEqual({ summary: null, staleReason: "thread_advanced" });
  });

  it("S17: invalid thread ids and options return SUMMARY_INVALID without reading or generating", async () => {
    const h = openHarness();
    const threadId = addTurns(h, 1);
    for (const badId of ["", " ct_bad", "ct_bad id", "ct_bad\u0007", "x".repeat(129), null as never, 42 as never]) {
      expectFail(await h.service.summarizeThread(badId), "SUMMARY_INVALID");
    }
    for (const badOptions of [
      { force: "yes" }, { extra: true }, { now: "2026-12-21 10:00:00" },
      null, [], { force: 1 },
    ]) {
      expectFail(await h.service.summarizeThread(threadId, badOptions as never), "SUMMARY_INVALID");
    }
    expect(h.calls).toHaveLength(0);
    expect(summaryRows(h)).toBe(0);
  });
});

describe("CompanionThreadSummaryService — generator failures and output validation", () => {
  it("S18: a rejecting generator returns SUMMARY_GENERATION_FAILED, hides its message, and leaves the active version unchanged", async () => {
    let calls = 0;
    const h = openHarness({
      generate: async () => {
        calls += 1;
        if (calls === 1) return { text: "首版摘要" };
        throw new Error("provider-secret-token-should-not-leak");
      },
    });
    const threadId = addTurns(h, 2);
    const v1 = expectOk(await h.service.summarizeThread(threadId));

    const failed = await h.service.summarizeThread(threadId, { force: true });
    expectFail(failed, "SUMMARY_GENERATION_FAILED");
    if (!failed.ok) expect(failed.message).not.toContain("provider-secret-token");
    expect(h.calls).toHaveLength(2);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.listHistory(threadId)).toEqual([v1.summary]);
    expect(h.summaryStore.getActive(threadId).summary).toEqual(v1.summary);
  });

  it("S19: empty or whitespace-only generator text is rejected by the summary store; the old active row remains the only version", async () => {
    for (const badText of ["", "   \n\t "]) {
      let next: CompanionThreadSummaryGenerateOutput = { text: "首版摘要" };
      const h = openHarness({ generate: async () => next });
      const threadId = addTurns(h, 1);
      const v1 = expectOk(await h.service.summarizeThread(threadId));
      next = { text: badText };
      expectFail(await h.service.summarizeThread(threadId, { force: true }), "THREAD_SUMMARY_INVALID");
      expect(h.calls).toHaveLength(2);
      expect(summaryRows(h)).toBe(1);
      expect(h.summaryStore.listHistory(threadId)).toEqual([v1.summary]);
      expect(h.summaryStore.getActive(threadId)).toEqual({ summary: v1.summary, staleReason: null });
    }
  });

  it("S20: control characters and bidi controls in generator text are rejected without changing the active row", async () => {
    for (const badText of ["bad\u0007text", "bad\u0000text", "bad\u202Etext"]) {
      let next: CompanionThreadSummaryGenerateOutput = { text: "首版摘要" };
      const h = openHarness({ generate: async () => next });
      const threadId = addTurns(h, 1);
      const v1 = expectOk(await h.service.summarizeThread(threadId));
      next = { text: badText };
      expectFail(await h.service.summarizeThread(threadId, { force: true }), "THREAD_SUMMARY_INVALID");
      expect(h.calls).toHaveLength(2);
      expect(summaryRows(h)).toBe(1);
      expect(h.summaryStore.getActive(threadId).summary).toEqual(v1.summary);
      expect(h.summaryStore.listHistory(threadId)).toEqual([v1.summary]);
    }
  });

  it("S21: generator text over 4000 code points is rejected without overwriting the old active row", async () => {
    let next: CompanionThreadSummaryGenerateOutput = { text: "首版摘要" };
    const h = openHarness({ generate: async () => next });
    const threadId = addTurns(h, 1);
    const v1 = expectOk(await h.service.summarizeThread(threadId));
    next = { text: "字".repeat(4001) };

    expectFail(await h.service.summarizeThread(threadId, { force: true }), "THREAD_SUMMARY_INVALID");
    expect(h.calls).toHaveLength(2);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.getActive(threadId).summary).toEqual(v1.summary);
    expect(h.summaryStore.listHistory(threadId)).toEqual([v1.summary]);
  });

  it("S22: malformed generator outputs return SUMMARY_GENERATION_INVALID before storage and never change the active row", async () => {
    let next: unknown = { text: "首版摘要" };
    const h = openHarness({ generate: async () => next as CompanionThreadSummaryGenerateOutput });
    const threadId = addTurns(h, 1);
    const v1 = expectOk(await h.service.summarizeThread(threadId));
    for (const bad of [null, "raw text", {}, { text: 123 }, { text: "ok", modelRunId: 7 }, []]) {
      next = bad;
      expectFail(await h.service.summarizeThread(threadId, { force: true }), "SUMMARY_GENERATION_INVALID");
    }
    expect(h.calls).toHaveLength(7);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.getActive(threadId).summary).toEqual(v1.summary);
    expect(h.summaryStore.listHistory(threadId)).toEqual([v1.summary]);
  });

  it("S23: a provided modelRunId is stored verbatim, omitted/null stays null, and no model-run or attempt rows are fabricated", async () => {
    const outputs: CompanionThreadSummaryGenerateOutput[] = [
      { text: "带运行标识", modelRunId: "mr_summary_001" },
      { text: "没有运行标识" },
      { text: "显式空运行标识", modelRunId: null },
    ];
    const h = openHarness({ generate: async () => outputs.shift()! });
    const threadId = addTurns(h, 1);
    const countTable = (name: string) => Number(
      h.storage.controlDb.prepare(`SELECT COUNT(*) AS n FROM ${name}`).get()?.n ?? 0,
    );
    const runsBefore = countTable("sf_companion_model_runs");
    const attemptsBefore = countTable("sf_companion_attempts");

    const r1 = expectOk(await h.service.summarizeThread(threadId));
    expect(r1.summary.modelRunId).toBe("mr_summary_001");
    const r2 = expectOk(await h.service.summarizeThread(threadId, { force: true }));
    expect(r2.summary.modelRunId).toBeNull();
    const r3 = expectOk(await h.service.summarizeThread(threadId, { force: true }));
    expect(r3.summary.modelRunId).toBeNull();
    expect(h.calls).toHaveLength(3);
    expect(countTable("sf_companion_model_runs")).toBe(runsBefore);
    expect(countTable("sf_companion_attempts")).toBe(attemptsBefore);
    expect(h.summaryStore.listHistory(threadId).map((s) => s.modelRunId))
      .toEqual([null, null, "mr_summary_001"]);
  });

  it("S24: an invalid modelRunId string is rejected by the store without adding a version", async () => {
    let next: CompanionThreadSummaryGenerateOutput = { text: "首版摘要" };
    const h = openHarness({ generate: async () => next });
    const threadId = addTurns(h, 1);
    const v1 = expectOk(await h.service.summarizeThread(threadId));
    next = { text: "第二版", modelRunId: "mr bad id" };

    expectFail(await h.service.summarizeThread(threadId, { force: true }), "THREAD_SUMMARY_INVALID");
    expect(h.calls).toHaveLength(2);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.getActive(threadId).summary).toEqual(v1.summary);
  });
});

describe("CompanionThreadSummaryService — concurrency, lifecycle and side effects", () => {
  it("S25: two concurrent default calls generate exactly once; the second sees the committed version and returns up_to_date", async () => {
    let enteredResolve!: () => void;
    const entered = new Promise<void>((resolve) => { enteredResolve = resolve; });
    let releaseResolve!: () => void;
    const release = new Promise<void>((resolve) => { releaseResolve = resolve; });
    let generatorCalls = 0;
    const h = openHarness({
      generate: async () => {
        generatorCalls += 1;
        enteredResolve();
        await release;
        return { text: "并发摘要" };
      },
    });
    const threadId = addTurns(h, 1);
    const firstPromise = h.service.summarizeThread(threadId);
    await entered;
    const secondPromise = h.service.summarizeThread(threadId);
    await Promise.resolve();
    releaseResolve();
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    const firstData = expectOk(first);
    const secondData = expectOk(second);
    expect(generatorCalls).toBe(1);
    expect(h.calls).toHaveLength(1);
    expect(firstData.generated).toBe(true);
    expect(secondData.generated).toBe(false);
    expect(secondData.reason).toBe("up_to_date");
    expect(secondData.summary.id).toBe(firstData.summary.id);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.listHistory(threadId).map((s) => [s.version, s.status]))
      .toEqual([[1, "active"]]);
  });

  it("S26: a message appended while generation is in flight makes recordGenerated reject stale coverage; the old active row stays and a retry succeeds", async () => {
    let invoke = 0;
    let threadId: string;
    let h!: Harness;
    h = openHarness({
      generate: async () => {
        invoke += 1;
        if (invoke === 2) addTurn(h, threadId);
        return { text: `摘要 ${invoke}` };
      },
    });
    threadId = addTurns(h, 1);
    const v1 = expectOk(await h.service.summarizeThread(threadId));
    expect(h.calls).toHaveLength(1);

    expectFail(await h.service.summarizeThread(threadId, { force: true }), "THREAD_SUMMARY_INVALID");
    expect(h.calls).toHaveLength(2);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.listHistory(threadId)).toEqual([v1.summary]);
    expect(h.summaryStore.getActive(threadId)).toEqual({ summary: null, staleReason: "thread_advanced" });

    const retry = expectOk(await h.service.summarizeThread(threadId));
    expect(retry.generated).toBe(true);
    expect(retry.summary.version).toBe(2);
    expect(retry.summary.coveredEndSeq).toBe(pointers(h, threadId).at(-1)!.seq);
    expect(h.calls).toHaveLength(3);
    expect(h.calls[2]!.messages).toEqual(pointers(h, threadId));
  });

  it("S27: missing, empty, and deleted threads fail safely with no generator call; deleting a thread cascades summaries", async () => {
    const h = openHarness();
    expectFail(await h.service.summarizeThread("ct_missing_service_thread"), "SUMMARY_THREAD_NOT_FOUND");
    h.storage.controlDb.prepare(
      "INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES (?,?,?,?)",
    ).run("ct_empty_service_thread", "空对话", T0, T0);
    expectFail(await h.service.summarizeThread("ct_empty_service_thread"), "SUMMARY_EMPTY_THREAD");
    expect(h.calls).toHaveLength(0);

    const threadId = addTurns(h, 2);
    expectOk(await h.service.summarizeThread(threadId));
    expect(h.companion.deleteThread(threadId)).toBe(true);
    expect(summaryRows(h, threadId)).toBe(0);
    expectFail(await h.service.summarizeThread(threadId), "SUMMARY_THREAD_NOT_FOUND");
    expect(h.calls).toHaveLength(1);
  });

  it("S28: a closed control database returns a typed storage failure rather than throwing, with no generation", async () => {
    const h = openHarness();
    const threadId = addTurns(h, 1);
    h.storage.close();

    const result = await h.service.summarizeThread(threadId);
    expectFail(result, "SUMMARY_STORAGE_FAILED");
    expect(h.calls).toHaveLength(0);
  });

  it("S29: summary generation changes only summary storage: records, core memory, self revisions, attempts, messages and threads stay identical", async () => {
    const h = openHarness();
    const threadId = addTurns(h, 2);
    const pts = pointers(h, threadId);
    h.companion.saveRecord({ kind: "memory", text: "已确认事实", messageId: pts[0]!.id });
    const rowTables = ["sf_companion_threads", "sf_companion_messages", "sf_companion_records"];
    const countTables = [
      "sf_companion_core_memory", "sf_companion_self_revisions", "sf_companion_attempts",
      "sf_companion_model_runs", "sf_companion_action_capabilities",
    ];
    const snapshotRows = () => Object.fromEntries(rowTables.map((table) => [
      table, h.storage.controlDb.prepare(`SELECT * FROM ${table} ORDER BY 1`).all(),
    ]));
    const countRows = () => Object.fromEntries(countTables.map((table) => [
      table, Number(h.storage.controlDb.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0),
    ]));
    const rowsBefore = snapshotRows();
    const countsBefore = countRows();
    expect(Number((rowsBefore.sf_companion_records as unknown[]).length)).toBe(1);
    expect(Number((rowsBefore.sf_companion_messages as unknown[]).length)).toBe(4);

    const result = expectOk(await h.service.summarizeThread(threadId));
    expect(result.generated).toBe(true);
    expect(snapshotRows()).toEqual(rowsBefore);
    expect(countRows()).toEqual(countsBefore);
    expect(summaryRows(h)).toBe(1);
    expect(h.summaryStore.getActive(threadId).summary?.id).toBe(result.summary.id);
    expect(h.companion.records()).toHaveLength(1);
    expect(h.companion.messages(threadId)).toHaveLength(4);
  });
});
