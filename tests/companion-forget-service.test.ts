import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPANION_FORGET_DEPENDENCY_WARNING,
  COMPANION_FORGET_THREAD_STALE_REASON,
  CompanionForgetService,
  type CompanionForgetCoreMemoryStore,
  type CompanionForgetRecordStore,
  type CompanionForgetReport,
  type CompanionForgetThreadSummaryStore,
} from "../src/app/companion-forget-service.ts";
import type {
  CompanionCoreMemoryCategory,
  CompanionCoreMemoryEntry,
} from "../src/domain/companion-core-memory.ts";
import type { CompanionRecord, CompanionRecordInput } from "../src/domain/companion.ts";
import type { CompanionThreadSummary } from "../src/domain/companion-thread-summary.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { CompanionCoreMemoryStore } from "../src/storage/companion-core-memory-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import {
  CompanionStore,
  type CompanionSequencedMessage,
} from "../src/storage/companion-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import type { SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const OWNER = "owner";
const COMPANION = "cmp_forget_test";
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
  const dir = mkdtempSync(join(tmpdir(), "sf-forget-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function makeClock(start = T0) {
  let current = Date.parse(start);
  return {
    now: () => new Date(current).toISOString(),
    advance(ms: number): string {
      current += ms;
      return new Date(current).toISOString();
    },
  };
}

interface Env {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly db: SqlDatabase;
  readonly clock: ReturnType<typeof makeClock>;
  readonly companion: CompanionStore;
  readonly core: CompanionCoreMemoryStore | null;
  readonly summary: CompanionThreadSummaryStore | null;
  readonly self: CompanionSelfStore;
  readonly service: CompanionForgetService;
}

function openEnv(options: {
  readonly withCore?: boolean;
  readonly withSummary?: boolean;
} = {}): Env {
  const dir = tempDir();
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => {
    try {
      storage.close();
    } catch {
      /* already closed */
    }
  });
  const clock = makeClock();
  const companion = new CompanionStore(storage.controlDb, clock.now);
  companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const core = options.withCore === false
    ? null
    : new CompanionCoreMemoryStore(storage.controlDb, {
      ownerId: OWNER,
      companionId: COMPANION,
      now: clock.now,
      newId: () => `cm_${String(coreSeq++).padStart(4, "0")}`,
    });
  const summary = options.withSummary === false
    ? null
    : new CompanionThreadSummaryStore(storage.controlDb, {
      ownerId: OWNER,
      now: clock.now,
      newId: () => `cts_${String(summarySeq++).padStart(4, "0")}`,
    });
  const self = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER, now: clock.now });
  const service = new CompanionForgetService({
    recordStore: companion,
    ...(core ? { coreMemoryStore: core } : {}),
    ...(summary ? { threadSummaryStore: summary } : {}),
    selfRevisionStore: self,
  });
  return { dir, storage, db: storage.controlDb, clock, companion, core, summary, self, service };
}

let coreSeq = 0;
let summarySeq = 0;
let requestSeq = 0;

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

type Failed<T> = Extract<DomainResult<T>, { ok: false }>;

function expectFail<T>(result: DomainResult<T>, code: string): Failed<T> {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected failure");
  expect(result.code).toBe(code);
  expect(result.effects).toEqual([]);
  expect(result.message.length).toBeGreaterThan(0);
  return result;
}

interface SeededThread {
  readonly threadId: string;
  readonly userId: string;
  readonly assistantId: string;
  readonly messages: readonly CompanionSequencedMessage[];
}

function seedThread(env: Env, label: string): SeededThread {
  const turn = env.companion.commitTurn({
    requestId: `req-forget-${++requestSeq}-${label}`,
    text: `用户消息 ${label}`,
    reply: { text: `助手回复 ${label}`, model: null, sources: [] },
  });
  const messages = env.companion.messagesWithSeq(turn.thread.id);
  return {
    threadId: turn.thread.id,
    userId: turn.user.id,
    assistantId: turn.assistant.id,
    messages,
  };
}

function seedSummary(env: Env, threadId: string, text = "持久摘要正文"): CompanionThreadSummary {
  const messages = env.companion.messagesWithSeq(threadId);
  return expectOk(env.summary!.recordGenerated({
    threadId,
    text,
    sourceMessageIds: messages.map((message) => message.id),
    coveredStartSeq: messages[0]!.seq,
    coveredEndSeq: messages[messages.length - 1]!.seq,
  }));
}

function saveRecord(env: Env, input: CompanionRecordInput): CompanionRecord {
  return env.companion.saveRecord(input);
}

function createCore(
  env: Env,
  text: string,
  sourceRefs: readonly string[] = [],
  category: CompanionCoreMemoryCategory = "owner",
): CompanionCoreMemoryEntry {
  return expectOk(env.core!.createOwnerEntry({
    text,
    category,
    ...(sourceRefs.length > 0 ? { sourceRefs: [...sourceRefs] } : {}),
  }));
}

function proposeCore(
  env: Env,
  text: string,
  sourceRefs: readonly string[] = [],
  category: CompanionCoreMemoryCategory = "preference",
): CompanionCoreMemoryEntry {
  return expectOk(env.core!.proposeFromCompanion({
    text,
    category,
    ...(sourceRefs.length > 0 ? { sourceRefs: [...sourceRefs] } : {}),
  }));
}

/** A delegating wrapper is deliberately NOT the concrete store: the service cannot prove that
 *  it shares a connection, so it must use the honestly-reported sequential fallback. */
function wrapCoreHideDb(
  core: CompanionCoreMemoryStore,
  overrides: Partial<CompanionForgetCoreMemoryStore> = {},
): CompanionForgetCoreMemoryStore {
  return {
    getBinding: () => core.getBinding(),
    listActive: () => core.listActive(),
    listPending: () => core.listPending(),
    retireOwnerEntry: (id, options) => core.retireOwnerEntry(id, options),
    rejectProposal: (id, options) => core.rejectProposal(id, options),
    ...overrides,
  };
}

function wrapSummaryHideDb(
  summary: CompanionThreadSummaryStore,
  overrides: Partial<CompanionForgetThreadSummaryStore> = {},
): CompanionForgetThreadSummaryStore {
  return {
    getBinding: () => summary.getBinding(),
    invalidate: (threadId, reason) => summary.invalidate(threadId, reason),
    ...overrides,
  };
}

function wrapRecordHideDb(
  companion: CompanionStore,
  overrides: Partial<CompanionForgetRecordStore> = {},
): CompanionForgetRecordStore {
  return {
    getRecord: (id) => companion.getRecord(id),
    deleteRecord: (id) => companion.deleteRecord(id),
    threadIdOfMessage: (id) => companion.threadIdOfMessage(id),
    markMessageForgotten: (id, options) => companion.markMessageForgotten(id, options),
    ...overrides,
  };
}

function reportOf(result: Failed<CompanionForgetReport>): {
  report: CompanionForgetReport;
  rolledBack: boolean;
  stage: string;
  causeCode?: string;
} {
  const detail = result.detail as {
    report: CompanionForgetReport;
    rolledBack: boolean;
    stage: string;
    causeCode?: string;
  };
  return detail;
}

function rawRecordCount(env: Env, id: string): number {
  const row = env.db.prepare("SELECT count(*) AS n FROM sf_companion_records WHERE id=?").get(id);
  return Number(row?.n ?? 0);
}

function rawFtsHits(env: Env, token: string): number {
  const row = env.db.prepare(
    "SELECT count(*) AS n FROM sf_companion_recall WHERE sf_companion_recall MATCH ?",
  ).get(token);
  return Number(row?.n ?? 0);
}

describe("CompanionForgetService — full propagation", () => {
  it("F01 forgets the record, all its versions and FTS row, retires/rejects exact sourceRefs dependencies, stales the owning thread summary and keeps everything unrelated", () => {
    const env = openEnv();
    const threadA = seedThread(env, "alpha");
    const threadB = seedThread(env, "beta");
    const summaryA = seedSummary(env, threadA.threadId, "ALPHA-SUMMARY-TOKEN 应被失效的摘要正文");
    const summaryB = seedSummary(env, threadB.threadId, "BETA-SUMMARY-TOKEN 另一个线程摘要");
    const created = saveRecord(env, {
      kind: "memory", text: "old-version-tokenalpha 旧版本正文", messageId: threadA.assistantId,
    });
    const target = saveRecord(env, {
      id: created.id, version: created.version, kind: "memory",
      text: "ZEBRAFORGETTARGET 目标记忆正文",
    });
    expect(target.version).toBe(2);
    const other = saveRecord(env, {
      kind: "memory", text: "OTHER-RECORD-TOKEN 另一个记录", messageId: threadB.assistantId,
    });
    const activeA = createCore(env, "核心记忆甲", [target.id], "owner");
    const activeB = createCore(env, "核心记忆乙", ["unrelated_ref", target.id], "agreement");
    const pendingA = proposeCore(env, "待审提案甲", [target.id], "preference");
    const unrelActive = createCore(env, "无关核心记忆", [other.id], "boundary");
    const nearActive = createCore(env, "近似引用核心记忆", [`${target.id}_suffix`, `record:${target.id}`], "relationship");
    const unrelPending = proposeCore(env, "无关待审提案", [other.id], "preference");

    expect(env.companion.ownerRecall("ZEBRAFORGETTARGET", 40, true).map((r) => r.id)).toContain(target.id);
    expect(rawFtsHits(env, "ZEBRAFORGETTARGET")).toBeGreaterThan(0);

    const report = expectOk(env.service.forgetRecord(target.id, { note: "  主人说：  这条不要再记  " }));
    expect(report).toEqual({
      recordId: target.id,
      kind: "memory",
      deleted: true,
      retiredCoreMemoryIds: [activeA.id, activeB.id].sort(),
      rejectedCoreMemoryProposalIds: [pendingA.id],
      forgottenMessageIds: [threadA.assistantId],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [{ threadId: threadA.threadId, summaryId: summaryA.id, version: 1 }],
      warnings: [],
      partial: false,
    });
    const serialized = JSON.stringify(report);
    for (const secret of [
      "ZEBRAFORGETTARGET", "目标记忆正文", "old-version-tokenalpha", "核心记忆甲", "待审提案甲",
      "ALPHA-SUMMARY-TOKEN", "应被失效的摘要正文", "用户消息", "助手回复",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(Object.keys(report).sort()).toEqual([
      "deleted", "forgottenMessageIds", "invalidatedThreads", "kind", "partial", "recordId", "rejectedCoreMemoryProposalIds",
      "retiredCoreMemoryIds", "taintedSelfRevisionIds", "warnings",
    ]);

    // Record: all versions and the FTS row are gone; the old message itself stays.
    expect(env.companion.getRecord(target.id)).toBeNull();
    expect(env.companion.history(target.id)).toEqual([]);
    expect(rawRecordCount(env, target.id)).toBe(0);
    expect(rawFtsHits(env, "ZEBRAFORGETTARGET")).toBe(0);
    expect(env.companion.ownerRecall("ZEBRAFORGETTARGET", 40, true).some((r) => r.id === target.id)).toBe(false);
    expect(env.companion.records({ includeExpired: true, limit: 100 }).some((r) => r.id === target.id)).toBe(false);
    expect(env.companion.getMessage(threadA.assistantId)).not.toBeNull();
    expect(env.companion.getMessage(threadA.assistantId)?.savedRecordId).toBeUndefined();
    expect(env.companion.getThread(threadA.threadId)).not.toBeNull();
    expect(env.companion.getMessage(threadA.assistantId)?.forgotten).toBe(true);
    expect(env.companion.messagesWithSeq(threadA.threadId).find((m) => m.id === threadA.assistantId)?.forgotten).toBe(true);
    expect(env.companion.isMessageForgotten(threadA.assistantId)).toBe(true);
    expect(env.companion.forgottenMessageIds(threadA.threadId)).toEqual([threadA.assistantId]);

    // Core memory: only exact sourceRefs dependencies move; terminal audit rows are retained.
    const activeIds = env.core!.listActive().map((entry) => entry.id);
    expect(activeIds).toContain(unrelActive.id);
    expect(activeIds).toContain(nearActive.id);
    expect(activeIds).not.toContain(activeA.id);
    expect(activeIds).not.toContain(activeB.id);
    for (const id of [activeA.id, activeB.id]) {
      const retired = env.core!.get(id)!;
      expect(retired.status).toBe("retired");
      expect(retired.version).toBe(2);
      expect(retired.retiredAt).not.toBeNull();
      expect(retired.decisionNote).toContain("source forgotten:");
      expect(retired.decisionNote).toContain(target.id);
      expect(retired.decisionNote).toContain("主人说： 这条不要再记");
      expect(retired.text).not.toBe("");
    }
    const rejected = env.core!.get(pendingA.id)!;
    expect(rejected.status).toBe("rejected");
    expect(rejected.version).toBe(2);
    expect(rejected.decisionNote).toContain("source forgotten:");
    expect(env.core!.get(unrelActive.id)!.status).toBe("active");
    expect(env.core!.get(unrelActive.id)!.version).toBe(1);
    expect(env.core!.get(nearActive.id)!.status).toBe("active");
    expect(env.core!.get(unrelPending.id)!.status).toBe("proposed");
    expect(env.core!.listPending().map((entry) => entry.id)).toEqual([unrelPending.id]);
    expect(env.core!.listActive().map((entry) => entry.id)).not.toContain(activeA.id);

    // Thread summary: active -> terminal stale, reason persisted, history/text retained.
    expect(env.summary!.getActive(threadA.threadId)).toEqual({ summary: null, staleReason: null });
    const historyA = env.summary!.listHistory(threadA.threadId);
    expect(historyA).toHaveLength(1);
    expect(historyA[0]).toMatchObject({
      id: summaryA.id, threadId: threadA.threadId, version: 1, status: "stale",
      staleReason: COMPANION_FORGET_THREAD_STALE_REASON, text: "ALPHA-SUMMARY-TOKEN 应被失效的摘要正文",
    });
    expect(historyA[0]!.retiredAt).not.toBeNull();
    expect(env.summary!.getActive(threadB.threadId).summary?.id).toBe(summaryB.id);
    expect(env.summary!.listHistory(threadB.threadId)[0]!.status).toBe("active");
    expect(env.companion.getRecord(other.id)?.text).toBe("OTHER-RECORD-TOKEN 另一个记录");
  });

  it("F02 retires/rejects sourceRefs dependencies and invalidates no thread when the record has no messageId", () => {
    const env = openEnv();
    const keep = seedThread(env, "keep");
    const keepSummary = seedSummary(env, keep.threadId, "KEPT-SUMMARY 保留摘要");
    const target = saveRecord(env, { kind: "reflection", text: "REFLECT-NO-MSG 无来源消息的记录" });
    const dep = createCore(env, "无来源核心记忆", [target.id]);
    const pending = proposeCore(env, "无来源待审提案", [target.id]);

    const report = expectOk(env.service.forgetRecord(target.id));
    expect(report).toMatchObject({
      recordId: target.id, kind: "reflection", deleted: true,
      retiredCoreMemoryIds: [dep.id], rejectedCoreMemoryProposalIds: [pending.id],
      invalidatedThreads: [], warnings: [], partial: false,
    });
    expect(env.companion.getRecord(target.id)).toBeNull();
    expect(env.summary!.getActive(keep.threadId).summary?.id).toBe(keepSummary.id);
    expect(env.summary!.listHistory(keep.threadId)[0]!.status).toBe("active");
    expect(env.core!.get(dep.id)!.status).toBe("retired");
    expect(env.core!.get(pending.id)!.status).toBe("rejected");
  });

  it("F03 forgets an already-expired ordinary memory and its derived core memory", () => {
    const env = openEnv();
    const target = saveRecord(env, {
      kind: "memory", text: "EXPIREDZEBRA 已经过期的记忆", validUntil: "2026-12-21T11:00:00.000Z",
    });
    const dep = createCore(env, "过期记忆衍生的核心", [target.id]);
    env.clock.advance(2 * 60 * 60 * 1000);
    const before = env.companion.getRecord(target.id);
    expect(before?.expired).toBe(true);
    expect(env.companion.recall("EXPIREDZEBRA").some((r) => r.id === target.id)).toBe(false);
    expect(rawRecordCount(env, target.id)).toBe(1);

    const report = expectOk(env.service.forgetRecord(target.id));
    expect(report.deleted).toBe(true);
    expect(report.retiredCoreMemoryIds).toEqual([dep.id]);
    expect(env.companion.getRecord(target.id)).toBeNull();
    expect(rawRecordCount(env, target.id)).toBe(0);
    expect(env.core!.get(dep.id)!.status).toBe("retired");
  });

  it("F04 allows memory, commitment, reflection and origin records and propagates each to its thread summary", () => {
    for (const kind of ["memory", "commitment", "reflection", "origin"] as const) {
      const env = openEnv();
      const thread = seedThread(env, kind);
      const summary = seedSummary(env, thread.threadId, `KIND-${kind}-SUMMARY`);
      const target = saveRecord(env, {
        kind, text: `KIND-${kind}-TARGET 正文`, messageId: thread.assistantId,
        ...(kind === "commitment" ? { dueAt: "2026-12-30" } : {}),
      });
      const dep = createCore(env, `KIND-${kind}-CORE`, [target.id]);
      const report = expectOk(env.service.forgetRecord(target.id));
      expect(report.kind).toBe(kind);
      expect(report.deleted).toBe(true);
      expect(report.retiredCoreMemoryIds).toEqual([dep.id]);
      expect(report.invalidatedThreads).toEqual([
        { threadId: thread.threadId, summaryId: summary.id, version: 1 },
      ]);
      expect(report.warnings).toEqual([]);
      expect(report.partial).toBe(false);
      expect(env.companion.getRecord(target.id)).toBeNull();
      expect(rawRecordCount(env, target.id)).toBe(0);
      expect(env.core!.get(dep.id)!.status).toBe("retired");
      expect(env.summary!.listHistory(thread.threadId)[0]!.status).toBe("stale");
    }
  });

  it("F05 a repeated forget is NOT_FOUND and performs no further core-memory or summary writes", () => {
    const env = openEnv();
    const thread = seedThread(env, "repeat");
    seedSummary(env, thread.threadId, "REPEAT-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "REPEAT-TARGET", messageId: thread.assistantId,
    });
    const dep = createCore(env, "REPEAT-CORE", [target.id]);
    const pending = proposeCore(env, "REPEAT-PENDING", [target.id]);
    const first = expectOk(env.service.forgetRecord(target.id));
    expect(first.deleted).toBe(true);
    const coreAfter = env.core!.get(dep.id)!;
    const pendingAfter = env.core!.get(pending.id)!;
    const summaryAfter = env.summary!.listHistory(thread.threadId);
    expect(coreAfter.status).toBe("retired");
    expect(pendingAfter.status).toBe("rejected");
    expect(summaryAfter).toHaveLength(1);
    expect(summaryAfter[0]!.status).toBe("stale");

    const second = expectFail(env.service.forgetRecord(target.id), "FORGET_NOT_FOUND");
    expect(second.detail?.report).toBeUndefined();
    expect(env.core!.get(dep.id)).toEqual(coreAfter);
    expect(env.core!.get(pending.id)).toEqual(pendingAfter);
    expect(env.summary!.listHistory(thread.threadId)).toEqual(summaryAfter);
    expect(rawRecordCount(env, target.id)).toBe(0);
  });

  it("F06 invalid ids, forged owner/status payloads, unknown options and oversized notes are rejected without touching the target", () => {
    const env = openEnv();
    const thread = seedThread(env, "guard");
    seedSummary(env, thread.threadId, "GUARD-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "GUARD-TARGET 正文", messageId: thread.assistantId,
    });
    const dep = createCore(env, "GUARD-CORE", [target.id]);
    const pending = proposeCore(env, "GUARD-PENDING", [target.id]);
    const svc = env.service;

    for (const bad of ["", "bad id", "cr_", `cr_${"a".repeat(126)}`, "xx_123", 123, null, undefined, {}]) {
      expectFail(svc.forgetRecord(bad as never), "FORGET_INVALID");
    }
    const forged = expectFail(svc.forgetRecord(target.id, { ownerId: "intruder" } as never), "FORGET_FORBIDDEN");
    expect(forged.detail?.field).toBe("ownerId");
    expectFail(svc.forgetRecord(target.id, { note: "ok", status: "deleted" } as never), "FORGET_FORBIDDEN");
    expectFail(svc.forgetRecord(target.id, { note: "ok", actor: "companion" } as never), "FORGET_FORBIDDEN");
    expectFail(svc.forgetRecord(target.id, { note: "ok", extra: true } as never), "FORGET_INVALID");
    expectFail(svc.forgetRecord(target.id, null as never), "FORGET_INVALID");
    expectFail(svc.forgetRecord(target.id, { note: "x".repeat(600) }), "FORGET_INVALID");
    expectFail(svc.forgetRecord(target.id, { note: "   \n  " }), "FORGET_INVALID");
    expectFail(svc.forgetRecord("cr_missing_record_0001"), "FORGET_NOT_FOUND");

    expect(env.companion.getRecord(target.id)?.text).toBe("GUARD-TARGET 正文");
    expect(env.companion.history(target.id)).toHaveLength(1);
    expect(env.core!.get(dep.id)!.status).toBe("active");
    expect(env.core!.get(pending.id)!.status).toBe("proposed");
    expect(env.summary!.getActive(thread.threadId).summary).not.toBeNull();
    expect(env.summary!.listHistory(thread.threadId)[0]!.status).toBe("active");
    expect(rawFtsHits(env, "GUARD")).toBeGreaterThan(0);
  });
});

describe("CompanionForgetService — optional dependencies", () => {
  it("F07 with no dependency stores configured the record is deleted with a warning and no propagation is claimed", () => {
    const env = openEnv();
    const thread = seedThread(env, "nodeps");
    const summary = seedSummary(env, thread.threadId, "NODEPS-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "NODEPS-TARGET", messageId: thread.assistantId,
    });
    const dep = createCore(env, "NODEPS-CORE", [target.id]);
    const pending = proposeCore(env, "NODEPS-PENDING", [target.id]);
    const svc = new CompanionForgetService({ recordStore: env.companion });

    const report = expectOk(svc.forgetRecord(target.id));
    expect(report).toMatchObject({
      recordId: target.id, kind: "memory", deleted: true,
      retiredCoreMemoryIds: [], rejectedCoreMemoryProposalIds: [], invalidatedThreads: [],
      warnings: [COMPANION_FORGET_DEPENDENCY_WARNING], partial: false,
    });
    expect(env.companion.getRecord(target.id)).toBeNull();
    // Without the stores the service cannot and must not touch them.
    expect(env.core!.get(dep.id)!.status).toBe("active");
    expect(env.core!.get(pending.id)!.status).toBe("proposed");
    // The summary store was not injected, so the raw row is untouched; the durable tombstone
    // still makes it unusable for model context on read.
    expect(env.summary!.getActive(thread.threadId)).toEqual({ summary: null, staleReason: "source_forgotten" });
    expect(env.summary!.listHistory(thread.threadId)[0]).toMatchObject({ id: summary.id, status: "active" });
  });

  it("F08a with only core memory configured: propagates core refs, leaves the summary untouched and warns", () => {
    const env = openEnv();
    const thread = seedThread(env, "coreonly");
    const summary = seedSummary(env, thread.threadId, "COREONLY-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "COREONLY-TARGET", messageId: thread.assistantId,
    });
    const dep = createCore(env, "COREONLY-CORE", [target.id]);
    const pending = proposeCore(env, "COREONLY-PENDING", [target.id]);
    const svc = new CompanionForgetService({ recordStore: env.companion, coreMemoryStore: env.core! });

    const report = expectOk(svc.forgetRecord(target.id));
    expect(report.deleted).toBe(true);
    expect(report.retiredCoreMemoryIds).toEqual([dep.id]);
    expect(report.rejectedCoreMemoryProposalIds).toEqual([pending.id]);
    expect(report.invalidatedThreads).toEqual([]);
    expect(report.warnings).toEqual([COMPANION_FORGET_DEPENDENCY_WARNING]);
    expect(report.partial).toBe(false);
    expect(env.core!.get(dep.id)!.status).toBe("retired");
    expect(env.core!.get(pending.id)!.status).toBe("rejected");
    expect(env.summary!.getActive(thread.threadId)).toEqual({ summary: null, staleReason: "source_forgotten" });
    expect(env.summary!.listHistory(thread.threadId)[0]).toMatchObject({ id: summary.id, status: "active" });
  });

  it("F08b with only thread summaries configured: invalidates the thread, leaves core refs untouched and warns", () => {
    const env = openEnv();
    const thread = seedThread(env, "summaryonly");
    const summary = seedSummary(env, thread.threadId, "SUMMARYONLY-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "SUMMARYONLY-TARGET", messageId: thread.assistantId,
    });
    const dep = createCore(env, "SUMMARYONLY-CORE", [target.id]);
    const pending = proposeCore(env, "SUMMARYONLY-PENDING", [target.id]);
    const svc = new CompanionForgetService({
      recordStore: env.companion, threadSummaryStore: env.summary!,
    });

    const report = expectOk(svc.forgetRecord(target.id));
    expect(report.deleted).toBe(true);
    expect(report.retiredCoreMemoryIds).toEqual([]);
    expect(report.rejectedCoreMemoryProposalIds).toEqual([]);
    expect(report.invalidatedThreads).toEqual([
      { threadId: thread.threadId, summaryId: summary.id, version: 1 },
    ]);
    expect(report.warnings).toEqual([COMPANION_FORGET_DEPENDENCY_WARNING]);
    expect(env.core!.get(dep.id)!.status).toBe("active");
    expect(env.core!.get(pending.id)!.status).toBe("proposed");
    expect(env.summary!.listHistory(thread.threadId)[0]!.status).toBe("stale");
  });
});

describe("CompanionForgetService — failures are never reported as success", () => {
  it("F09 a core retire failure in a wrapped (non-shared) store stops before pending/summary/delete and truthfully reports the completed id as partial", () => {
    const env = openEnv();
    const thread = seedThread(env, "corefail");
    const summary = seedSummary(env, thread.threadId, "COREFAIL-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "COREFAIL-TARGET 正文", messageId: thread.assistantId,
    });
    const active1 = createCore(env, "COREFAIL-CORE-1", [target.id]);
    const active2 = createCore(env, "COREFAIL-CORE-2", [target.id]);
    const [firstId, secondId] = [active1.id, active2.id].sort();
    const pending = proposeCore(env, "COREFAIL-PENDING", [target.id]);
    const retireCalls: string[] = [];
    const wrapper = wrapCoreHideDb(env.core!, {
      retireOwnerEntry: (id, options) => {
        retireCalls.push(id);
        if (id === secondId) {
          return { ok: false, code: "CORE_MEMORY_STORAGE_FAILED", message: "simulated secret", effects: [] };
        }
        return env.core!.retireOwnerEntry(id, options);
      },
    });
    const svc = new CompanionForgetService({
      recordStore: env.companion, coreMemoryStore: wrapper, threadSummaryStore: env.summary!,
      selfRevisionStore: env.self,
    });

    const failed = expectFail(svc.forgetRecord(target.id), "FORGET_CORE_MEMORY_FAILED");
    expect(failed.message).not.toContain("simulated secret");
    const detail = reportOf(failed);
    expect(detail.rolledBack).toBe(false);
    expect(detail.stage).toBe("core_retire");
    expect(detail.causeCode).toBe("CORE_MEMORY_STORAGE_FAILED");
    expect(detail.report).toEqual({
      recordId: target.id, kind: "memory", deleted: false,
      retiredCoreMemoryIds: [firstId], rejectedCoreMemoryProposalIds: [], forgottenMessageIds: [],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [],
      warnings: [], partial: true,
    });
    expect(JSON.stringify(detail)).not.toContain("COREFAIL-TARGET");
    expect(JSON.stringify(detail)).not.toContain("COREFAIL-CORE-1");
    expect(retireCalls).toEqual([firstId, secondId]);

    // Honest on-disk state: first retirement happened, nothing after it did.
    expect(env.companion.getRecord(target.id)?.text).toBe("COREFAIL-TARGET 正文");
    expect(env.core!.get(firstId)!.status).toBe("retired");
    expect(env.core!.get(secondId)!.status).toBe("active");
    expect(env.core!.get(pending.id)!.status).toBe("proposed");
    expect(env.summary!.getActive(thread.threadId).summary?.id).toBe(summary.id);
    expect(env.summary!.listHistory(thread.threadId)[0]!.status).toBe("active");

    // A later retry with the real store only handles what is still eligible.
    const retry = expectOk(env.service.forgetRecord(target.id));
    expect(retry.deleted).toBe(true);
    expect(retry.retiredCoreMemoryIds).toEqual([secondId]);
    expect(retry.rejectedCoreMemoryProposalIds).toEqual([pending.id]);
    expect(retry.invalidatedThreads).toHaveLength(1);
    expect(retry.partial).toBe(false);
  });

  it("F10 a pending-proposal rejection failure does not invalidate the summary or delete the record, and reports the retired entries", () => {
    const env = openEnv();
    const thread = seedThread(env, "rejectfail");
    const summary = seedSummary(env, thread.threadId, "REJECTFAIL-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "REJECTFAIL-TARGET", messageId: thread.assistantId,
    });
    const active = createCore(env, "REJECTFAIL-CORE", [target.id]);
    const pending1 = proposeCore(env, "REJECTFAIL-PENDING-1", [target.id]);
    const pending2 = proposeCore(env, "REJECTFAIL-PENDING-2", [target.id]);
    const [firstPending, secondPending] = [pending1.id, pending2.id].sort();
    const rejectCalls: string[] = [];
    const wrapper = wrapCoreHideDb(env.core!, {
      rejectProposal: (id, options) => {
        rejectCalls.push(id);
        if (id === secondPending) {
          return { ok: false, code: "CORE_MEMORY_CONFLICT", message: "simulated", effects: [] };
        }
        return env.core!.rejectProposal(id, options);
      },
    });
    const svc = new CompanionForgetService({
      recordStore: env.companion, coreMemoryStore: wrapper, threadSummaryStore: env.summary!,
      selfRevisionStore: env.self,
    });

    const failed = expectFail(svc.forgetRecord(target.id), "FORGET_CORE_MEMORY_FAILED");
    const detail = reportOf(failed);
    expect(detail).toMatchObject({ rolledBack: false, stage: "core_reject", causeCode: "CORE_MEMORY_CONFLICT" });
    expect(detail.report).toEqual({
      recordId: target.id, kind: "memory", deleted: false,
      retiredCoreMemoryIds: [active.id], rejectedCoreMemoryProposalIds: [firstPending],
      forgottenMessageIds: [],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [], warnings: [], partial: true,
    });
    expect(rejectCalls).toEqual([firstPending, secondPending]);
    expect(env.companion.getRecord(target.id)).not.toBeNull();
    expect(env.core!.get(active.id)!.status).toBe("retired");
    expect(env.core!.get(firstPending)!.status).toBe("rejected");
    expect(env.core!.get(secondPending)!.status).toBe("proposed");
    expect(env.summary!.getActive(thread.threadId).summary?.id).toBe(summary.id);
  });

  it("F11 a thread-summary invalidation failure keeps the record, reports retired/rejected ids, and leaves the summary active", () => {
    const env = openEnv();
    const thread = seedThread(env, "summaryfail");
    const summary = seedSummary(env, thread.threadId, "SUMMARYFAIL-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "SUMMARYFAIL-TARGET", messageId: thread.assistantId,
    });
    const active = createCore(env, "SUMMARYFAIL-CORE", [target.id]);
    const pending = proposeCore(env, "SUMMARYFAIL-PENDING", [target.id]);
    const wrapper = wrapSummaryHideDb(env.summary!, {
      invalidate: () => ({
        ok: false, code: "THREAD_SUMMARY_STORAGE_FAILED", message: "simulated", effects: [],
      }),
    });
    const svc = new CompanionForgetService({
      recordStore: env.companion, coreMemoryStore: env.core!, threadSummaryStore: wrapper,
      selfRevisionStore: env.self,
    });

    const failed = expectFail(svc.forgetRecord(target.id), "FORGET_THREAD_SUMMARY_FAILED");
    const detail = reportOf(failed);
    expect(detail).toMatchObject({ rolledBack: false, stage: "thread_summary_invalidate", causeCode: "THREAD_SUMMARY_STORAGE_FAILED" });
    expect(detail.report).toEqual({
      recordId: target.id, kind: "memory", deleted: false,
      retiredCoreMemoryIds: [active.id], rejectedCoreMemoryProposalIds: [pending.id],
      forgottenMessageIds: [thread.assistantId],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [], warnings: [], partial: true,
    });
    expect(env.companion.getRecord(target.id)).not.toBeNull();
    expect(env.core!.get(active.id)!.status).toBe("retired");
    expect(env.core!.get(pending.id)!.status).toBe("rejected");
    // The summary row itself is still raw-active (invalidation failed), but the tombstone written
    // earlier in the same sequential attempt already makes it unusable for model context.
    expect(env.summary!.getActive(thread.threadId)).toEqual({ summary: null, staleReason: "source_forgotten" });
    expect(env.summary!.listHistory(thread.threadId)[0]!.status).toBe("active");
    expect(env.companion.isMessageForgotten(thread.assistantId)).toBe(true);
  });

  it("F12 a deleteRecord=false after completed dependencies reports deleted:false and partial:true with every completed id", () => {
    const env = openEnv();
    const thread = seedThread(env, "deletefalse");
    const summary = seedSummary(env, thread.threadId, "DELETEFALSE-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "DELETEFALSE-TARGET", messageId: thread.assistantId,
    });
    const active = createCore(env, "DELETEFALSE-CORE", [target.id]);
    const pending = proposeCore(env, "DELETEFALSE-PENDING", [target.id]);
    const targetId = target.id;
    const wrapper = wrapRecordHideDb(env.companion, {
      deleteRecord: (id) => {
        expect(id).toBe(targetId);
        return false;
      },
    });
    const svc = new CompanionForgetService({
      recordStore: wrapper, coreMemoryStore: env.core!, threadSummaryStore: env.summary!,
      selfRevisionStore: env.self,
    });

    const failed = expectFail(svc.forgetRecord(target.id), "FORGET_RECORD_DELETE_FAILED");
    const detail = reportOf(failed);
    expect(detail).toMatchObject({ rolledBack: false, stage: "record_delete", causeCode: "DELETE_RETURNED_FALSE" });
    expect(detail.report).toEqual({
      recordId: target.id, kind: "memory", deleted: false,
      retiredCoreMemoryIds: [active.id], rejectedCoreMemoryProposalIds: [pending.id],
      forgottenMessageIds: [thread.assistantId],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [{ threadId: thread.threadId, summaryId: summary.id, version: 1 }],
      warnings: [], partial: true,
    });
    expect(env.companion.getRecord(target.id)).not.toBeNull();
    expect(rawRecordCount(env, target.id)).toBe(1);
    expect(env.core!.get(active.id)!.status).toBe("retired");
    expect(env.core!.get(pending.id)!.status).toBe("rejected");
    expect(env.summary!.listHistory(thread.threadId)[0]).toMatchObject({
      status: "stale", staleReason: COMPANION_FORGET_THREAD_STALE_REASON,
    });
    // Retrying once the delete works removes the record; already-terminal dependencies are no-ops.
    const retry = expectOk(env.service.forgetRecord(target.id));
    expect(retry).toMatchObject({
      deleted: true, retiredCoreMemoryIds: [], rejectedCoreMemoryProposalIds: [],
      forgottenMessageIds: [thread.assistantId],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [], partial: false,
    });
    expect(env.companion.getRecord(target.id)).toBeNull();
  });

  it("F13 a throwing deleteRecord is converted to a fixed failure message and partial report, without leaking the thrown text", () => {
    const env = openEnv();
    const thread = seedThread(env, "deletethrow");
    const summary = seedSummary(env, thread.threadId, "DELETETHROW-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "DELETETHROW-TARGET", messageId: thread.assistantId,
    });
    const active = createCore(env, "DELETETHROW-CORE", [target.id]);
    const wrapper = wrapRecordHideDb(env.companion, {
      deleteRecord: () => { throw new Error("disk full secret detail"); },
    });
    const svc = new CompanionForgetService({
      recordStore: wrapper, coreMemoryStore: env.core!, threadSummaryStore: env.summary!,
      selfRevisionStore: env.self,
    });

    const failed = expectFail(svc.forgetRecord(target.id), "FORGET_RECORD_DELETE_FAILED");
    expect(failed.message).not.toContain("disk full secret detail");
    expect(JSON.stringify(failed)).not.toContain("disk full secret detail");
    const detail = reportOf(failed);
    expect(detail).toMatchObject({ rolledBack: false, stage: "record_delete", causeCode: "STORE_THREW" });
    expect(detail.report).toEqual({
      recordId: target.id, kind: "memory", deleted: false,
      retiredCoreMemoryIds: [active.id], rejectedCoreMemoryProposalIds: [],
      forgottenMessageIds: [thread.assistantId],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [{ threadId: thread.threadId, summaryId: summary.id, version: 1 }],
      warnings: [], partial: true,
    });
    expect(env.companion.getRecord(target.id)).not.toBeNull();
    expect(env.core!.get(active.id)!.status).toBe("retired");
    expect(env.summary!.listHistory(thread.threadId)[0]!.status).toBe("stale");
  });

  it("F14 a core-memory read failure aborts before any write: record, core rows and summary are untouched", () => {
    const env = openEnv();
    const thread = seedThread(env, "readfail");
    const summary = seedSummary(env, thread.threadId, "READFAIL-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "READFAIL-TARGET", messageId: thread.assistantId,
    });
    const active = createCore(env, "READFAIL-CORE", [target.id]);
    const pending = proposeCore(env, "READFAIL-PENDING", [target.id]);
    const wrapper = wrapCoreHideDb(env.core!, {
      listActive: () => { throw new Error("read secret detail"); },
    });
    const svc = new CompanionForgetService({
      recordStore: env.companion, coreMemoryStore: wrapper, threadSummaryStore: env.summary!,
      selfRevisionStore: env.self,
    });

    const failed = expectFail(svc.forgetRecord(target.id), "FORGET_CORE_MEMORY_FAILED");
    expect(failed.message).not.toContain("read secret detail");
    expect(JSON.stringify(failed)).not.toContain("read secret detail");
    const detail = reportOf(failed);
    expect(detail).toMatchObject({ rolledBack: false, stage: "load_core_memory" });
    expect(detail.report).toEqual({
      recordId: target.id, kind: "memory", deleted: false,
      retiredCoreMemoryIds: [], rejectedCoreMemoryProposalIds: [], forgottenMessageIds: [],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [],
      warnings: [], partial: false,
    });
    expect(env.companion.getRecord(target.id)).not.toBeNull();
    expect(env.core!.get(active.id)!.status).toBe("active");
    expect(env.core!.get(pending.id)!.status).toBe("proposed");
    expect(env.summary!.getActive(thread.threadId).summary?.id).toBe(summary.id);
    expect(env.summary!.listHistory(thread.threadId)[0]!.status).toBe("active");
  });
});

describe("CompanionForgetService — shared SQLite transaction atomicity", () => {
  it("F15 when the final record delete fails inside the shared-DB transaction, the core retirement, pending rejection and summary invalidation all roll back", () => {
    const env = openEnv();
    const thread = seedThread(env, "atomicdelete");
    const summary = seedSummary(env, thread.threadId, "ATOMICDELETE-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "ATOMICDELETE-TOKEN 原子删除测试", messageId: thread.assistantId,
    });
    const active = createCore(env, "ATOMICDELETE-CORE", [target.id]);
    const pending = proposeCore(env, "ATOMICDELETE-PENDING", [target.id]);
    env.db.exec(
      `CREATE TRIGGER trg_test_block_forget_delete BEFORE DELETE ON sf_companion_records `
      + `WHEN OLD.id='${target.id}' BEGIN SELECT RAISE(ABORT, 'blocked delete secret'); END;`,
    );

    const failed = expectFail(env.service.forgetRecord(target.id, { note: "回滚测试" }), "FORGET_RECORD_DELETE_FAILED");
    expect(failed.message).not.toContain("blocked delete secret");
    expect(JSON.stringify(failed)).not.toContain("blocked delete secret");
    const detail = reportOf(failed);
    expect(detail).toMatchObject({ rolledBack: true, stage: "record_delete" });
    expect(detail.report).toEqual({
      recordId: target.id, kind: "memory", deleted: false,
      retiredCoreMemoryIds: [], rejectedCoreMemoryProposalIds: [], forgottenMessageIds: [],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [],
      warnings: [], partial: false,
    });

    // Every earlier step (retire, reject, invalidate, FTS delete) was rolled back with the delete.
    expect(env.companion.getRecord(target.id)?.text).toBe("ATOMICDELETE-TOKEN 原子删除测试");
    expect(rawRecordCount(env, target.id)).toBe(1);
    expect(rawFtsHits(env, "ATOMICDELETE")).toBeGreaterThan(0);
    expect(env.companion.ownerRecall("ATOMICDELETE-TOKEN", 40, true).some((r) => r.id === target.id)).toBe(true);
    expect(env.companion.getMessage(thread.assistantId)?.savedRecordId).toBe(target.id);
    const coreAfter = env.core!.get(active.id)!;
    expect(coreAfter.status).toBe("active");
    expect(coreAfter.version).toBe(active.version);
    expect(coreAfter.retiredAt).toBeNull();
    expect(coreAfter.decisionNote).toBeNull();
    expect(env.core!.get(pending.id)!.status).toBe("proposed");
    expect(env.core!.get(pending.id)!.version).toBe(1);
    expect(env.summary!.getActive(thread.threadId).summary?.id).toBe(summary.id);
    const history = env.summary!.listHistory(thread.threadId);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ status: "active", staleReason: null, retiredAt: null });
    expect(env.companion.isMessageForgotten(thread.assistantId)).toBe(false);
    expect(env.companion.forgottenMessageIds(thread.threadId)).toEqual([]);

    env.db.exec("DROP TRIGGER trg_test_block_forget_delete");
    const report = expectOk(env.service.forgetRecord(target.id));
    expect(report.deleted).toBe(true);
    expect(report.retiredCoreMemoryIds).toEqual([active.id]);
    expect(report.rejectedCoreMemoryProposalIds).toEqual([pending.id]);
    expect(report.forgottenMessageIds).toEqual([thread.assistantId]);
    expect(report.invalidatedThreads).toEqual([
      { threadId: thread.threadId, summaryId: summary.id, version: 1 },
    ]);
    expect(env.companion.getRecord(target.id)).toBeNull();
    expect(rawFtsHits(env, "ATOMICDELETE")).toBe(0);
  });

  it("F16 when a core retirement fails inside the shared-DB transaction, the earlier retirement and all later steps roll back and the record is kept", () => {
    const env = openEnv();
    const thread = seedThread(env, "atomiccore");
    const summary = seedSummary(env, thread.threadId, "ATOMICCORE-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "ATOMICCORE-TARGET", messageId: thread.assistantId,
    });
    const active1 = createCore(env, "ATOMICCORE-CORE-1", [target.id]);
    const active2 = createCore(env, "ATOMICCORE-CORE-2", [target.id]);
    const [firstId, secondId] = [active1.id, active2.id].sort();
    const pending = proposeCore(env, "ATOMICCORE-PENDING", [target.id]);
    env.db.exec(
      `CREATE TRIGGER trg_test_block_forget_core BEFORE UPDATE ON sf_companion_core_memory `
      + `WHEN OLD.id='${secondId}' BEGIN SELECT RAISE(ABORT, 'blocked core secret'); END;`,
    );

    const failed = expectFail(env.service.forgetRecord(target.id), "FORGET_CORE_MEMORY_FAILED");
    expect(JSON.stringify(failed)).not.toContain("blocked core secret");
    const detail = reportOf(failed);
    expect(detail.rolledBack).toBe(true);
    expect(detail.stage).toBe("core_retire");
    expect(detail.report).toEqual({
      recordId: target.id, kind: "memory", deleted: false,
      retiredCoreMemoryIds: [], rejectedCoreMemoryProposalIds: [], forgottenMessageIds: [],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [],
      warnings: [], partial: false,
    });
    expect(env.companion.getRecord(target.id)).not.toBeNull();
    expect(env.core!.get(firstId)!.status).toBe("active");
    expect(env.core!.get(firstId)!.version).toBe(1);
    expect(env.core!.get(firstId)!.decisionNote).toBeNull();
    expect(env.core!.get(secondId)!.status).toBe("active");
    expect(env.core!.get(pending.id)!.status).toBe("proposed");
    expect(env.summary!.getActive(thread.threadId).summary?.id).toBe(summary.id);

    env.db.exec("DROP TRIGGER trg_test_block_forget_core");
    const retry = expectOk(env.service.forgetRecord(target.id));
    expect(retry.deleted).toBe(true);
    expect(retry.retiredCoreMemoryIds).toEqual([firstId, secondId]);
    expect(retry.rejectedCoreMemoryProposalIds).toEqual([pending.id]);
    expect(retry.invalidatedThreads).toHaveLength(1);
  });

  it("F17 when the summary invalidation fails inside the shared-DB transaction, core retirements and pending rejections roll back", () => {
    const env = openEnv();
    const thread = seedThread(env, "atomicsummary");
    const summary = seedSummary(env, thread.threadId, "ATOMICSUMMARY-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "ATOMICSUMMARY-TARGET", messageId: thread.assistantId,
    });
    const active = createCore(env, "ATOMICSUMMARY-CORE", [target.id]);
    const pending = proposeCore(env, "ATOMICSUMMARY-PENDING", [target.id]);
    env.db.exec(
      `CREATE TRIGGER trg_test_block_forget_summary BEFORE UPDATE ON sf_companion_thread_summaries `
      + `WHEN OLD.id='${summary.id}' BEGIN SELECT RAISE(ABORT, 'blocked summary secret'); END;`,
    );

    const failed = expectFail(env.service.forgetRecord(target.id), "FORGET_THREAD_SUMMARY_FAILED");
    expect(JSON.stringify(failed)).not.toContain("blocked summary secret");
    const detail = reportOf(failed);
    expect(detail).toMatchObject({ rolledBack: true, stage: "thread_summary_invalidate" });
    expect(detail.report).toEqual({
      recordId: target.id, kind: "memory", deleted: false,
      retiredCoreMemoryIds: [], rejectedCoreMemoryProposalIds: [], forgottenMessageIds: [],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [],
      warnings: [], partial: false,
    });
    expect(env.companion.getRecord(target.id)).not.toBeNull();
    expect(env.core!.get(active.id)!.status).toBe("active");
    expect(env.core!.get(active.id)!.version).toBe(1);
    expect(env.core!.get(pending.id)!.status).toBe("proposed");
    expect(env.summary!.getActive(thread.threadId).summary?.id).toBe(summary.id);
    expect(env.summary!.listHistory(thread.threadId)[0]!.status).toBe("active");
    expect(env.companion.isMessageForgotten(thread.assistantId)).toBe(false);

    env.db.exec("DROP TRIGGER trg_test_block_forget_summary");
    const retry = expectOk(env.service.forgetRecord(target.id));
    expect(retry.deleted).toBe(true);
    expect(retry.retiredCoreMemoryIds).toEqual([active.id]);
    expect(retry.rejectedCoreMemoryProposalIds).toEqual([pending.id]);
    expect(retry.invalidatedThreads).toEqual([
      { threadId: thread.threadId, summaryId: summary.id, version: 1 },
    ]);
    expect(retry.forgottenMessageIds).toEqual([thread.assistantId]);
    expect(env.companion.isMessageForgotten(thread.assistantId)).toBe(true);
  });
});

describe("CompanionForgetService — trust boundary, wiring and edge cases", () => {
  it("F18 rejects a core-memory store or thread-summary store bound to another owner at construction", () => {
    const coreDir = tempDir();
    const coreStorage = SqliteStorage.open({ dataDir: coreDir, lock: false, memoryAccessRetention: false });
    cleanups.push(() => coreStorage.close());
    const coreCompanion = new CompanionStore(coreStorage.controlDb, makeClock().now);
    const intruderCore = new CompanionCoreMemoryStore(coreStorage.controlDb, {
      ownerId: "intruder", companionId: COMPANION,
    });
    expect(intruderCore.getBinding().ownerId).toBe("intruder");
    expect(() => new CompanionForgetService({
      recordStore: coreCompanion, coreMemoryStore: intruderCore,
    })).toThrow(/owner/i);

    const summaryDir = tempDir();
    const summaryStorage = SqliteStorage.open({ dataDir: summaryDir, lock: false, memoryAccessRetention: false });
    cleanups.push(() => summaryStorage.close());
    const summaryCompanion = new CompanionStore(summaryStorage.controlDb, makeClock().now);
    const intruderSummary = new CompanionThreadSummaryStore(summaryStorage.controlDb, { ownerId: "intruder" });
    expect(intruderSummary.getBinding().ownerId).toBe("intruder");
    expect(() => new CompanionForgetService({
      recordStore: summaryCompanion, threadSummaryStore: intruderSummary,
    })).toThrow(/owner/i);
  });

  it("F19 construction accepts only the three store injections (no model/generate seam) and forgetRecord is synchronous", () => {
    const env = openEnv();
    expect(() => new CompanionForgetService({
      recordStore: env.companion, generate: () => "not allowed",
    } as never)).toThrow(/generate/);
    expect(() => new CompanionForgetService({
      recordStore: env.companion, ownerId: "intruder",
    } as never)).toThrow(/ownerId/);
    expect(() => new CompanionForgetService({} as never)).toThrow();
    expect(() => new CompanionForgetService({
      recordStore: env.companion, coreMemoryStore: {} as never,
    })).toThrow();
    expect(() => new CompanionForgetService({
      recordStore: env.companion, threadSummaryStore: {} as never,
    })).toThrow();

    const result = env.service.forgetRecord("cr_missing_contract_check");
    expect(result instanceof Promise).toBe(false);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("FORGET_NOT_FOUND");
  });

  it("F20 a raw active summary that is already logically stale (thread advanced) is still finalised with source_forgotten for the target record's thread", () => {
    const env = openEnv();
    const thread = seedThread(env, "advanced");
    const summary = seedSummary(env, thread.threadId, "ADVANCED-SUMMARY");
    const target = saveRecord(env, {
      kind: "memory", text: "ADVANCED-TARGET", messageId: thread.assistantId,
    });
    const last = env.companion.messagesWithSeq(thread.threadId).at(-1)!;
    env.companion.commitTurn({
      requestId: `req-forget-${++requestSeq}-advanced-next`,
      threadId: thread.threadId,
      previousId: last.id,
      text: "继续问一句",
      reply: { text: "继续答一句", model: null, sources: [] },
    });
    expect(env.summary!.getActive(thread.threadId)).toEqual({ summary: null, staleReason: "thread_advanced" });
    expect(env.summary!.listHistory(thread.threadId)[0]!.status).toBe("active");

    const report = expectOk(env.service.forgetRecord(target.id));
    expect(report.invalidatedThreads).toEqual([
      { threadId: thread.threadId, summaryId: summary.id, version: 1 },
    ]);
    const history = env.summary!.listHistory(thread.threadId);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      id: summary.id, status: "stale", staleReason: COMPANION_FORGET_THREAD_STALE_REASON,
    });
  });
});
