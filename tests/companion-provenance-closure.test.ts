/**
 * Phase II P2 S3 — provenance closure: close H1 (accepted summary candidate → record → thread),
 * H2 (thread_summary sourceRefs → self revision taint) and H3 (accepted self suggestion draft
 * is covered by the same thread_summary edge).
 *
 * Real temporary control database, real CompanionForgetService transaction path.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompanionForgetService } from "../src/app/companion-forget-service.ts";
import type { CompanionSelfContent } from "../src/domain/companion-self.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { CompanionCoreMemoryStore } from "../src/storage/companion-core-memory-store.ts";
import { CompanionForgetAuditStore } from "../src/storage/companion-forget-audit-store.ts";
import { CompanionSelfSuggestionStore } from "../src/storage/companion-self-suggestion-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionSummaryCandidateStore } from "../src/storage/companion-summary-candidate-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const T0 = "2026-12-22T10:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-provenance-closure-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function makeClock(): () => string {
  let ms = Date.parse(T0);
  return () => {
    const out = new Date(ms).toISOString();
    ms += 1000;
    return out;
  };
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

let turnNo = 0;
let idNo = 0;

function openEnv() {
  const dir = tempDir("env");
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => { try { storage.close(); } catch { /* already closed */ } });
  const now = makeClock();
  const companion = new CompanionStore(storage.controlDb, now);
  companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const core = new CompanionCoreMemoryStore(storage.controlDb, {
    ownerId: "owner", companionId: companion.profile().id, now,
  });
  const summary = new CompanionThreadSummaryStore(storage.controlDb, { ownerId: "owner", now });
  const self = new CompanionSelfStore(storage.controlDb, { ownerId: "owner", now });
  const candidates = new CompanionSummaryCandidateStore(storage.controlDb, {
    ownerId: "owner", now, newId: () => `csc_pc_${++idNo}`,
  });
  const suggestions = new CompanionSelfSuggestionStore(storage.controlDb, {
    companionId: self.getIdentity().id, now, newId: () => `csu_pc_${++idNo}`,
  });
  const audit = new CompanionForgetAuditStore(storage.controlDb, { now, newId: () => `cfa_pc_${++idNo}` });
  const service = new CompanionForgetService({
    recordStore: companion, coreMemoryStore: core, threadSummaryStore: summary, selfRevisionStore: self,
    summaryCandidateStore: candidates, selfSuggestionStore: suggestions, auditStore: audit,
  });
  return { dir, storage, db: storage.controlDb, companion, core, summary, self, candidates, suggestions, audit, service };
}

type Env = ReturnType<typeof openEnv>;

function seed(env: Env, label: string) {
  const turn = env.companion.commitTurn({
    requestId: `pc-req-${++turnNo}-${label}`,
    text: `PCUSER-${label}-SECRET`,
    reply: { text: `PCREPLY-${label}-SECRET`, model: null, sources: [] },
  });
  const messages = env.companion.messagesWithSeq(turn.thread.id);
  const record = env.companion.saveRecord({
    kind: "memory", text: `PCRECORD-${label}-SECRET`, messageId: turn.assistant.id,
  });
  const summaryRow = expectOk(env.summary.recordGenerated({
    threadId: turn.thread.id,
    text: `PCSUMMARY-${label}-SECRET`,
    sourceMessageIds: messages.map((m) => m.id),
    coveredStartSeq: messages[0]!.seq,
    coveredEndSeq: messages[messages.length - 1]!.seq,
  }));
  return { threadId: turn.thread.id, assistantId: turn.assistant.id, recordId: record.id, summaryId: summaryRow.id };
}

function selfContent(label: string): CompanionSelfContent {
  return {
    expression: `PCEXPR-${label}-SECRET`,
    personality: `PCPERSON-${label}-SECRET`,
    workPrinciples: `PCWORK-${label}-SECRET`,
    relationshipBoundaries: `PCBOUND-${label}-SECRET`,
  };
}

function nextHead(env: Env): number {
  return env.self.list({ limit: 500 }).reduce((max, row) => Math.max(max, row.revision), 0);
}

function makeDraft(env: Env, label: string, sourceRefs: Array<{ kind: string; id: string; revision?: number | string }> = []): string {
  return expectOk(env.self.createOwnerRevision({
    actor: { kind: "owner", id: "owner" }, expectedHeadRevision: nextHead(env), activate: false,
    content: selfContent(label), sourceRefs,
  })).id;
}

function makeActive(env: Env, label: string, sourceRefs: Array<{ kind: string; id: string; revision?: number | string }> = []): string {
  const active = env.self.getActive();
  return expectOk(env.self.createOwnerRevision({
    actor: { kind: "owner", id: "owner" }, expectedHeadRevision: nextHead(env),
    expectedActiveRevisionId: active ? active.id : null, content: selfContent(label), sourceRefs,
  })).id;
}

function summaryStatus(env: Env, summaryId: string): string {
  return String(env.db.prepare("SELECT status FROM sf_companion_thread_summaries WHERE id=?").get(summaryId)?.status);
}

describe("S3 H1 — accepted summary candidate → record → thread closure", () => {
  it("H1a: forgetting a candidate-accepted record (messageId null) invalidates its thread summary via accepted_record_id", () => {
    const env = openEnv();
    const s = seed(env, "h1a");
    const inserted = expectOk(env.candidates.insertPending({
      threadId: s.threadId, sourceSummaryId: s.summaryId, sourceSummaryVersion: 1, kind: "memory",
      text: "PCCAND-h1a-SECRET",
    }));
    expect(inserted.inserted).toBe(true);
    const acceptedRecord = env.companion.saveRecord({ kind: "memory", text: "PCACCEPTED-h1a-SECRET", messageId: null });
    expect(acceptedRecord.messageId).toBeNull();
    expect(env.candidates.markAccepted(inserted.candidate!.id, acceptedRecord.id)).toBe(true);
    expect(env.candidates.candidateForRecord(acceptedRecord.id)?.threadId).toBe(s.threadId);

    const before = summaryStatus(env, s.summaryId);
    expect(before).toBe("active");
    const report = expectOk(env.service.forgetRecord(acceptedRecord.id));
    expect(report.deleted).toBe(true);
    expect(report.invalidatedThreads).toContainEqual({
      threadId: s.threadId, summaryId: s.summaryId, version: 1,
    });
    expect(summaryStatus(env, s.summaryId)).toBe("stale");
    expect(env.companion.getRecord(acceptedRecord.id)).toBeNull();
  });

  it("H1b: the candidate's thread summary is the one that gets source_forgotten", () => {
    const env = openEnv();
    const s = seed(env, "h1b");
    const inserted = expectOk(env.candidates.insertPending({
      threadId: s.threadId, sourceSummaryId: s.summaryId, sourceSummaryVersion: 1, kind: "memory",
      text: "PCCAND-h1b-SECRET",
    }));
    const acceptedRecord = env.companion.saveRecord({ kind: "memory", text: "PCACCEPTED-h1b-SECRET", messageId: null });
    env.candidates.markAccepted(inserted.candidate!.id, acceptedRecord.id);
    expectOk(env.service.forgetRecord(acceptedRecord.id));
    const row = env.db.prepare("SELECT stale_reason FROM sf_companion_thread_summaries WHERE id=?").get(s.summaryId);
    expect(String(row?.stale_reason)).toContain("source_forgotten");
  });

  it("H1c: a record with an ordinary messageId is not rerouted by an unrelated candidate", () => {
    const env = openEnv();
    const s = seed(env, "h1c");
    const other = seed(env, "h1c-other");
    insertCandidateWithAccept(env, other, "h1c");
    const report = expectOk(env.service.forgetRecord(s.recordId));
    expect(report.invalidatedThreads.some((t) => t.threadId === s.threadId)).toBe(true);
    expect(summaryStatus(env, other.summaryId)).toBe("active");
  });
});

function insertCandidateWithAccept(env: Env, s: ReturnType<typeof seed>, label: string): string {
  const inserted = expectOk(env.candidates.insertPending({
    threadId: s.threadId, sourceSummaryId: s.summaryId, sourceSummaryVersion: 1, kind: "memory",
    text: `PCCAND-${label}-SECRET`,
  }));
  const record = env.companion.saveRecord({ kind: "memory", text: `PCACCEPTED-${label}-SECRET`, messageId: null });
  env.candidates.markAccepted(inserted.candidate!.id, record.id);
  return record.id;
}

describe("S3 H2 — thread_summary sourceRefs self revisions become tainted", () => {
  it("H2a: a thread_summary-sourced revision is tainted after a record forget and reported in taintedSelfRevisionIds", () => {
    const env = openEnv();
    const s = seed(env, "h2a");
    const rev = makeDraft(env, "h2a", [{ kind: "thread_summary", id: s.summaryId, revision: 1 }]);
    expect(env.self.isTainted(rev)).toBe(false);
    const report = expectOk(env.service.forgetRecord(s.recordId));
    expect(env.self.isTainted(rev)).toBe(true);
    expect(report.taintedSelfRevisionIds).toContain(rev);
  });

  it("H2b: optional revision must match summary version; a missing revision is matched conservatively", () => {
    const env = openEnv();
    const s = seed(env, "h2b");
    const ok = makeDraft(env, "h2bok", [{ kind: "thread_summary", id: s.summaryId, revision: 1 }]);
    const noRev = makeDraft(env, "h2bnone", [{ kind: "thread_summary", id: s.summaryId }]);
    const bad = makeDraft(env, "h2bbad", [{ kind: "thread_summary", id: s.summaryId, revision: 99 }]);
    expectOk(env.service.forgetRecord(s.recordId));
    expect(env.self.isTainted(ok)).toBe(true);
    expect(env.self.isTainted(noRev)).toBe(true);
    expect(env.self.isTainted(bad)).toBe(false);
  });

  it("H2c: an unrelated thread's summary-sourced revision is not tainted", () => {
    const env = openEnv();
    const s = seed(env, "h2c");
    const other = seed(env, "h2c-other");
    const otherRev = makeDraft(env, "h2cother", [{ kind: "thread_summary", id: other.summaryId, revision: 1 }]);
    expectOk(env.service.forgetRecord(s.recordId));
    expect(env.self.isTainted(otherRev)).toBe(false);
    expect(summaryStatus(env, other.summaryId)).toBe("active");
  });

  it("H2d: tainted thread_summary revision stops being active context and cannot be activated", () => {
    const env = openEnv();
    const s = seed(env, "h2d");
    const active = makeActive(env, "h2dactive", [{ kind: "thread_summary", id: s.summaryId, revision: 1 }]);
    expect(env.self.getActiveForContext()?.id).toBe(active);
    const draft = makeDraft(env, "h2ddraft", [{ kind: "thread_summary", id: s.summaryId, revision: 1 }]);
    expectOk(env.service.forgetRecord(s.recordId));
    expect(env.self.getActiveForContext()).toBeNull();
    const attempt = env.self.activate({
      actor: { kind: "owner", id: "owner" }, revisionId: draft, expectedVersion: 1,
      expectedActiveRevisionId: active,
    });
    expect(attempt.ok).toBe(false);
    if (!attempt.ok) expect(attempt.code).toBe("SELF_TAINTED");
  });

  it("H2e: a non-thread_summary kind with the same id is not matched by the summary edge", () => {
    const env = openEnv();
    const s = seed(env, "h2e");
    const notSummaryKind = makeDraft(env, "h2ekind", [{ kind: "not_thread_summary", id: s.summaryId, revision: 1 }]);
    expectOk(env.service.forgetRecord(s.recordId));
    expect(env.self.isTainted(notSummaryKind)).toBe(false);
  });

  it("H2f: taintByThreadSummary is idempotent and validates its inputs", () => {
    const env = openEnv();
    const s = seed(env, "h2f");
    const rev = makeDraft(env, "h2f", [{ kind: "thread_summary", id: s.summaryId, revision: 1 }]);
    const first = expectOk(env.self.taintByThreadSummary(s.summaryId, { recordId: s.recordId, summaryVersion: 1 }));
    expect(first.newlyTaintedRevisionIds).toEqual([rev]);
    const again = expectOk(env.self.taintByThreadSummary(s.summaryId, { recordId: s.recordId, summaryVersion: 1 }));
    expect(again.newlyTaintedRevisionIds).toEqual([]);
    expect(again.taintedRevisionIds).toContain(rev);
    expect(env.self.taintByThreadSummary("", { recordId: s.recordId }).ok).toBe(false);
    expect(env.self.taintByThreadSummary(s.summaryId, { recordId: "" }).ok).toBe(false);
    expect(env.self.taintByThreadSummary(s.summaryId, { recordId: s.recordId, summaryVersion: 0 }).ok).toBe(false);
  });
});

describe("S3 H3 — accepted self suggestion draft is covered by the summary edge", () => {
  it("H3a: an accepted suggestion's draft references its source summary and is tainted by the same forget", () => {
    const env = openEnv();
    const s = seed(env, "h3a");
    const draft = makeDraft(env, "h3adraft", [{ kind: "thread_summary", id: s.summaryId, revision: 1 }]);
    const inserted = expectOk(env.suggestions.insertPending({
      sourceThreadId: s.threadId, sourceSummaryId: s.summaryId, sourceSummaryVersion: 1,
      baseActiveRevisionId: null, baseActiveRevisionVersion: null,
      content: selfContent("h3a"), reason: "PCREASON-h3a-SECRET",
    }));
    expect(inserted.inserted).toBe(true);
    expect(env.suggestions.markAccepted(inserted.suggestion!.id, draft)).toBe(true);
    expect(env.suggestions.suggestionForRevision(draft)?.id).toBe(inserted.suggestion!.id);
    const report = expectOk(env.service.forgetRecord(s.recordId));
    expect(env.self.isTainted(draft)).toBe(true);
    expect(report.taintedSelfRevisionIds).toContain(draft);
    expect(env.suggestions.getSuggestion(inserted.suggestion!.id)?.reviewStatus).toBe("accepted");
  });

  it("H3b: an accepted suggestion from another thread does not get the taint", () => {
    const env = openEnv();
    const s = seed(env, "h3b");
    const other = seed(env, "h3b-other");
    const draft = makeDraft(env, "h3bother", [{ kind: "thread_summary", id: other.summaryId, revision: 1 }]);
    const inserted = expectOk(env.suggestions.insertPending({
      sourceThreadId: other.threadId, sourceSummaryId: other.summaryId, sourceSummaryVersion: 1,
      baseActiveRevisionId: null, baseActiveRevisionVersion: null,
      content: selfContent("h3b"), reason: "PCREASON-h3b-SECRET",
    }));
    env.suggestions.markAccepted(inserted.suggestion!.id, draft);
    expectOk(env.service.forgetRecord(s.recordId));
    expect(env.self.isTainted(draft)).toBe(false);
  });
});

describe("S3 regression boundaries", () => {
  it("S3-R1: forget report and audit row include only ids/counts; no candidate/reason text leaks", () => {
    const env = openEnv();
    const s = seed(env, "r1");
    const rev = makeDraft(env, "r1", [{ kind: "thread_summary", id: s.summaryId, revision: 1 }]);
    const report = expectOk(env.service.forgetRecord(s.recordId));
    expect(report.taintedSelfRevisionIds).toContain(rev);
    expect(JSON.stringify(report)).not.toContain("SECRET");
    const auditRow = env.db.prepare("SELECT * FROM sf_companion_forget_audit ORDER BY seq DESC LIMIT 1").get()!;
    expect(JSON.stringify(auditRow)).not.toContain("SECRET");
  });

  it("S3-R2: a second forget is NOT_FOUND and does not add taint rows", () => {
    const env = openEnv();
    const s = seed(env, "r2");
    makeDraft(env, "r2", [{ kind: "thread_summary", id: s.summaryId, revision: 1 }]);
    expectOk(env.service.forgetRecord(s.recordId));
    const countBefore = Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_self_source_taints").get()?.n);
    const again = env.service.forgetRecord(s.recordId);
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.code).toBe("FORGET_NOT_FOUND");
    expect(Number(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_self_source_taints").get()?.n)).toBe(countBefore);
  });

  it("S3-R3: a store fake without taintByThreadSummary / candidateForRecord still works as before", () => {
    const env = openEnv();
    const s = seed(env, "r3");
    const legacy = new CompanionForgetService({
      recordStore: env.companion, coreMemoryStore: env.core, threadSummaryStore: env.summary,
      selfRevisionStore: { getIdentity: () => env.self.getIdentity(), taintByRecord: (id) => env.self.taintByRecord(id) },
      summaryCandidateStore: { invalidateByThread: (tid, reason) => env.candidates.invalidateByThread(tid, reason) },
      selfSuggestionStore: env.suggestions,
    });
    const report = expectOk(legacy.forgetRecord(s.recordId));
    expect(report.deleted).toBe(true);
  });
});
