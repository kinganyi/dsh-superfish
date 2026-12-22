/**
 * Phase II P2 S2 — read-only CompanionProvenanceView (control schema v55, no new migration).
 *
 * The view is exercised against a real temporary SQLite control DB: metadata-only nodes and
 * edges (E01–E14), tombstone/taint/audit evidence after forget, accepted candidate/suggestion
 * links, bounded traversal, no-text assertions, read-only guarantees and the owner-only GET
 * route (including 404 / 400 / 403 and an existence-oracle check).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CompanionForgetService } from "../src/app/companion-forget-service.ts";
import {
  CompanionProvenanceView,
  COMPANION_PROVENANCE_MAX_DEPTH,
  COMPANION_PROVENANCE_MAX_NODES,
  isValidCompanionProvenanceRecordId,
  type CompanionProvenanceViewResult,
} from "../src/app/companion-provenance-view.ts";
import { HomeService } from "../src/app/home-service.ts";
import type { CompanionSelfContent } from "../src/domain/companion-self.ts";
import type { DomainResult } from "../src/domain/types.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
} from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import { CompanionCoreMemoryStore } from "../src/storage/companion-core-memory-store.ts";
import { CompanionForgetAuditStore } from "../src/storage/companion-forget-audit-store.ts";
import { CompanionSelfSuggestionStore } from "../src/storage/companion-self-suggestion-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionSummaryCandidateStore } from "../src/storage/companion-summary-candidate-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import type { SqlDatabase } from "../src/storage/sqlite-engine.ts";

const T0 = "2026-12-22T10:00:00.000Z";
const OWNER_PEER: WebServerPeerLike = { id: "pv-owner", principal: { kind: "owner", id: "human-pv" } };
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-provenance-view-${tag}-`));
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

interface Env {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly db: SqlDatabase;
  readonly companion: CompanionStore;
  readonly core: CompanionCoreMemoryStore;
  readonly summary: CompanionThreadSummaryStore;
  readonly self: CompanionSelfStore;
  readonly candidates: CompanionSummaryCandidateStore;
  readonly suggestions: CompanionSelfSuggestionStore;
  readonly audit: CompanionForgetAuditStore;
  readonly service: CompanionForgetService;
  readonly view: CompanionProvenanceView;
}

function openEnv(): Env {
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
    ownerId: "owner", now, newId: () => `csc_pv_${++idNo}`,
  });
  const suggestions = new CompanionSelfSuggestionStore(storage.controlDb, {
    companionId: self.getIdentity().id, now, newId: () => `csu_pv_${++idNo}`,
  });
  const audit = new CompanionForgetAuditStore(storage.controlDb, { now, newId: () => `cfa_pv_${++idNo}` });
  const service = new CompanionForgetService({
    recordStore: companion, coreMemoryStore: core, threadSummaryStore: summary, selfRevisionStore: self,
    summaryCandidateStore: candidates, selfSuggestionStore: suggestions, auditStore: audit,
  });
  const view = new CompanionProvenanceView(storage.controlDb);
  return { dir, storage, db: storage.controlDb, companion, core, summary, self, candidates, suggestions, audit, service, view };
}

interface Seed {
  readonly threadId: string;
  readonly assistantId: string;
  readonly messageIds: string[];
  readonly recordId: string;
  readonly summaryId: string;
}

function seed(env: Env, label: string): Seed {
  const turn = env.companion.commitTurn({
    requestId: `pv-req-${++turnNo}-${label}`,
    text: `PVUSER-${label}-SECRET`,
    reply: { text: `PVREPLY-${label}-SECRET`, model: null, sources: [] },
  });
  const messages = env.companion.messagesWithSeq(turn.thread.id);
  const record = env.companion.saveRecord({
    kind: "memory", text: `PVRECORD-${label}-SECRET`, messageId: turn.assistant.id,
  });
  const summaryRow = expectOk(env.summary.recordGenerated({
    threadId: turn.thread.id,
    text: `PVSUMMARY-${label}-SECRET`,
    sourceMessageIds: messages.map((m) => m.id),
    coveredStartSeq: messages[0]!.seq,
    coveredEndSeq: messages[messages.length - 1]!.seq,
  }));
  return {
    threadId: turn.thread.id, assistantId: turn.assistant.id,
    messageIds: messages.map((m) => m.id), recordId: record.id, summaryId: summaryRow.id,
  };
}

function selfContent(label: string): CompanionSelfContent {
  return {
    expression: `PVEXPR-${label}-SECRET`,
    personality: `PVPERSON-${label}-SECRET`,
    workPrinciples: `PVWORK-${label}-SECRET`,
    relationshipBoundaries: `PVBOUND-${label}-SECRET`,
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

function addCandidate(env: Env, seed: Seed, label: string, acceptRecordId: string | null): string {
  const inserted = expectOk(env.candidates.insertPending({
    threadId: seed.threadId, sourceSummaryId: seed.summaryId, sourceSummaryVersion: 1,
    kind: "memory", text: `PVCAND-${label}-SECRET`,
  }));
  expect(inserted.inserted).toBe(true);
  const candidateId = inserted.candidate!.id;
  if (acceptRecordId !== null) expect(env.candidates.markAccepted(candidateId, acceptRecordId)).toBe(true);
  return candidateId;
}

function addSuggestion(env: Env, seed: Seed, label: string, acceptRevisionId: string | null): string {
  const inserted = expectOk(env.suggestions.insertPending({
    sourceThreadId: seed.threadId, sourceSummaryId: seed.summaryId, sourceSummaryVersion: 1,
    baseActiveRevisionId: null, baseActiveRevisionVersion: null,
    content: selfContent(label), reason: `PVREASON-${label}-SECRET`,
  }));
  expect(inserted.inserted).toBe(true);
  const suggestionId = inserted.suggestion!.id;
  if (acceptRevisionId !== null) expect(env.suggestions.markAccepted(suggestionId, acceptRevisionId)).toBe(true);
  return suggestionId;
}

function allKeys(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) allKeys(item, out);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out.add(key);
      allKeys(item, out);
    }
  }
  return out;
}

function assertNoSecrets(result: CompanionProvenanceViewResult): void {
  const text = JSON.stringify(result);
  for (const marker of ["SECRET", "PVUSER", "PVREPLY", "PVRECORD", "PVSUMMARY", "PVEXPR", "PVPERSON", "PVWORK", "PVBOUND", "PVCAND", "PVREASON"]) {
    expect(text).not.toContain(marker);
  }
  expect([...allKeys(result)].map((key) => key.toLowerCase())).not.toContain("text");
}

interface PanelResponse { status: number; body: any; text: string }

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, body: null, text: "" };
  const req = { method, url, headers: { ...headers }, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false, writableEnded: false,
    writeHead(status: number) { result.status = status; return this; },
    setHeader() { return this; },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function panelFor(env: Env): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    home: new HomeService(env.companion, {} as never),
    companionProvenanceView: env.view,
    allowUnauthenticatedLocalOwner: false,
  } as never);
}

describe("T17–T21 — nodes and direct edges from existing columns", () => {
  it("T17: record.message_id→message→thread is the E01 seed route and record metadata has no text", () => {
    const env = openEnv();
    const s = seed(env, "t17");
    const view = env.view.read(s.recordId)!;
    expect(view.record).toMatchObject({
      id: s.recordId, kind: "memory", version: 1, messageId: s.assistantId, versionCount: 1,
    });
    expect(view.nodes.some((n) => n.kind === "record" && n.id === s.recordId)).toBe(true);
    expect(view.nodes.some((n) => n.kind === "message" && n.id === s.assistantId && n.via === "E01")).toBe(true);
    expect(view.edges.some((e) => e.fromKind === "record" && e.toKind === "message" && e.toId === s.assistantId && e.via === "E01")).toBe(true);
    assertNoSecrets(view);
  });

  it("T17b: a record with messageId=null returns only itself and no message route", () => {
    const env = openEnv();
    const record = env.companion.saveRecord({ kind: "reflection", text: "PVRECORD-SECRET-nullmsg" });
    const view = env.view.read(record.id)!;
    expect(view.record?.messageId).toBeNull();
    expect(view.nodes.filter((n) => n.kind === "message")).toEqual([]);
    expect(view.edges.filter((e) => e.via === "E01")).toEqual([]);
  });

  it("T18: thread_summary.source_message_ids_json→message is E04 and tolerates an invalid JSON guard", () => {
    const env = openEnv();
    const s = seed(env, "t18");
    const view = env.view.read(s.recordId)!;
    for (const messageId of s.messageIds) {
      expect(view.nodes.some((n) => n.kind === "message" && n.id === messageId)).toBe(true);
    }
    expect(view.edges.some((e) => e.fromKind === "thread_summary" && e.toKind === "message" && e.via === "E04")).toBe(true);
    expect(view.nodes.some((n) => n.kind === "thread_summary" && n.id === s.summaryId && n.status === "active")).toBe(true);
  });

  it("T19: core_memory.sourceRefs matches recordId by exact string only (cr_1 does not hit cr_10, no casefold)", () => {
    const env = openEnv();
    const s = seed(env, "t19");
    const hit = expectOk(env.core.createOwnerEntry({ text: "PVCORE-hit", category: "owner", sourceRefs: [s.recordId] }));
    const near = expectOk(env.core.createOwnerEntry({ text: "PVCORE-near", category: "owner", sourceRefs: [`${s.recordId}x`] }));
    const upper = expectOk(env.core.createOwnerEntry({ text: "PVCORE-upper", category: "owner", sourceRefs: [s.recordId.toUpperCase()] }));
    const view = env.view.read(s.recordId)!;
    const coreIds = view.nodes.filter((n) => n.kind === "core_memory").map((n) => n.id);
    expect(coreIds).toContain(hit.id);
    expect(coreIds).not.toContain(near.id);
    expect(coreIds).not.toContain(upper.id);
    expect(view.edges.some((e) => e.fromKind === "record" && e.toKind === "core_memory" && e.toId === hit.id && e.via === "E05")).toBe(true);
  });

  it("T20: self_revision.sourceRefs hits any kind/status by exact id only", () => {
    const env = openEnv();
    const s = seed(env, "t20");
    const hit = makeDraft(env, "t20hit", [{ kind: "whatever_kind", id: s.recordId }]);
    const missed = makeDraft(env, "t20miss", [{ kind: "record", id: `${s.recordId}-suffix` }]);
    const view = env.view.read(s.recordId)!;
    expect(view.nodes.some((n) => n.kind === "self_revision" && n.id === hit && n.via === "E06")).toBe(true);
    expect(view.nodes.some((n) => n.kind === "self_revision" && n.id === missed)).toBe(false);
  });

  it("T21: thread_summary-source self revisions (E09) match the optional revision and mismatch is skipped", () => {
    const env = openEnv();
    const s = seed(env, "t21");
    const okRev = makeDraft(env, "t21ok", [{ kind: "thread_summary", id: s.summaryId, revision: 1 }]);
    const noRev = makeDraft(env, "t21none", [{ kind: "thread_summary", id: s.summaryId }]);
    const badRev = makeDraft(env, "t21bad", [{ kind: "thread_summary", id: s.summaryId, revision: 99 }]);
    const view = env.view.read(s.recordId)!;
    expect(view.nodes.some((n) => n.kind === "self_revision" && n.id === okRev && n.via === "E09")).toBe(true);
    expect(view.nodes.some((n) => n.kind === "self_revision" && n.id === noRev && n.via === "E09")).toBe(true);
    expect(view.nodes.some((n) => n.kind === "self_revision" && n.id === badRev)).toBe(false);
  });
});

describe("H1/H3 links — accepted summary candidate and accepted self suggestion", () => {
  it("H1: an accepted summary candidate exposes accepted_record_id → record as an acceptedCandidateLink and E11", () => {
    const env = openEnv();
    const s = seed(env, "h1");
    const candidateId = addCandidate(env, s, "h1", s.recordId);
    const view = env.view.read(s.recordId)!;
    const link = view.acceptedCandidateLinks.find((l) => l.candidateId === candidateId);
    expect(link).toMatchObject({
      candidateId, recordId: s.recordId, threadId: s.threadId, sourceSummaryId: s.summaryId,
      sourceSummaryVersion: 1,
    });
    expect(view.nodes.some((n) => n.kind === "summary_candidate" && n.id === candidateId && n.via === "E11")).toBe(true);
    expect(view.edges.some((e) => e.fromKind === "summary_candidate" && e.toKind === "record" && e.toId === s.recordId && e.via === "E11")).toBe(true);
    expect(view.edges.some((e) => e.fromKind === "thread_summary" && e.toKind === "summary_candidate" && e.toId === candidateId && e.via === "E10")).toBe(true);
    assertNoSecrets(view);
  });

  it("H3: an accepted self suggestion exposes accepted_revision_id/source_summary links and E13", () => {
    const env = openEnv();
    const s = seed(env, "h3");
    const draft = makeDraft(env, "h3draft");
    const suggestionId = addSuggestion(env, s, "h3", draft);
    const view = env.view.read(s.recordId)!;
    const link = view.acceptedSuggestionLinks.find((l) => l.suggestionId === suggestionId);
    expect(link).toMatchObject({
      suggestionId, acceptedRevisionId: draft, sourceThreadId: s.threadId,
      sourceSummaryId: s.summaryId, sourceSummaryVersion: 1,
    });
    expect(view.nodes.some((n) => n.kind === "self_suggestion" && n.id === suggestionId && n.via === "E12")).toBe(true);
    expect(view.edges.some((e) => e.fromKind === "self_suggestion" && e.toKind === "self_revision" && e.toId === draft && e.via === "E13")).toBe(true);
    assertNoSecrets(view);
  });

  it("unaccepted candidates/suggestions never appear as accepted links", () => {
    const env = openEnv();
    const s = seed(env, "unacc");
    const pendingCandidate = addCandidate(env, s, "unaccc", null);
    const pendingSuggestion = addSuggestion(env, s, "unaccs", null);
    const view = env.view.read(s.recordId)!;
    expect(view.acceptedCandidateLinks.some((l) => l.candidateId === pendingCandidate)).toBe(false);
    expect(view.acceptedSuggestionLinks.some((l) => l.suggestionId === pendingSuggestion)).toBe(false);
  });
});

describe("T22–T23 — after forget the evidence layer remains readable", () => {
  it("T22: after forget the record is gone but tombstone time, stale summary, taint revisions and audit rows are listed", () => {
    const env = openEnv();
    const s = seed(env, "t22");
    const direct = makeActive(env, "t22direct", [{ kind: "record", id: s.recordId }]);
    const summaryRev = makeDraft(env, "t22sum", [{ kind: "thread_summary", id: s.summaryId, revision: 1 }]);
    const candidateId = addCandidate(env, s, "t22", s.recordId);
    const report = env.service.forgetRecord(s.recordId);
    expect(report.ok).toBe(true);
    if (!report.ok) throw new Error("unreachable");
    expect(report.data.deleted).toBe(true);

    const view = env.view.read(s.recordId)!;
    expect(view.record).toBeNull();
    expect(view.forgottenMessages.some((m) => m.messageId === s.assistantId)).toBe(true);
    for (const m of view.forgottenMessages) expect(m.forgottenAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(view.staleSummaries.some((x) => x.summaryId === s.summaryId && x.status === "stale")).toBe(true);
    expect(view.selfTaints.some((t) => t.revisionId === direct)).toBe(true);
    expect(view.selfTaints.some((t) => t.revisionId === summaryRev)).toBe(true); // H2 closed: summary-source taint written
    expect(view.forgetAudits.length).toBeGreaterThan(0);
    const row = view.forgetAudits[0]!;
    expect(row.outcome).toBe("ok");
    expect(row.deleted).toBe(true);
    expect(row.recordId).toBe(s.recordId);
    expect(row.forgottenMessageIds).toContain(s.assistantId);
    expect(row.taintedSelfRevisionIds).toContain(direct);
    expect(row.taintedSelfRevisionIds).toContain(summaryRev);
    expect(view.acceptedCandidateLinks.some((l) => l.candidateId === candidateId)).toBe(true);
    assertNoSecrets(view);
  });

  it("T23: after forget self-taint evidence is shown as id/time/status only, never a reason or text column", () => {
    const env = openEnv();
    const s = seed(env, "t23");
    const rev = makeActive(env, "t23", [{ kind: "record", id: s.recordId }]);
    expectOk(env.service.forgetRecord(s.recordId));
    const view = env.view.read(s.recordId)!;
    const taint = view.selfTaints.find((t) => t.revisionId === rev)!;
    expect(Object.keys(taint).sort()).toEqual(["revisionId", "revisionStatus", "taintedAt"]);
    expect(taint.revisionStatus).not.toBeNull();
    expect("reason" in taint).toBe(false);
  });

  it("T22b: without any accepted candidate, the tombstone message id still seeds the thread summary branch", () => {
    const env = openEnv();
    const s = seed(env, "t22b");
    expectOk(env.service.forgetRecord(s.recordId));
    const view = env.view.read(s.recordId)!;
    expect(view.record).toBeNull();
    expect(view.forgottenMessages.map((m) => m.messageId)).toContain(s.assistantId);
    expect(view.staleSummaries.some((x) => x.summaryId === s.summaryId && x.status === "stale")).toBe(true);
    expect(view.nodes.some((n) => n.kind === "message" && n.id === s.assistantId && n.status === "forgotten")).toBe(true);
  });
});

describe("T25 — read-only, bounded, deterministic", () => {
  it("T25a: read() never writes: data_version, sqlite_master and migration count are unchanged", () => {
    const env = openEnv();
    const s = seed(env, "t25a");
    const beforeVersion = env.db.prepare("PRAGMA data_version").get();
    const beforeSchema = JSON.stringify(env.db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all());
    const beforeCount = env.db.prepare("SELECT COUNT(*) AS n FROM sf_migrations").get();
    env.view.read(s.recordId);
    env.view.read(s.recordId);
    expect(env.db.prepare("PRAGMA data_version").get()).toEqual(beforeVersion);
    expect(JSON.stringify(env.db.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all())).toBe(beforeSchema);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_migrations").get()).toEqual(beforeCount);
    expect(env.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%provenance%'").get()).toBeUndefined();
  });

  it("T25b: is deterministic by (kind,id) and counts match the arrays", () => {
    const env = openEnv();
    const s = seed(env, "t25b");
    addCandidate(env, s, "t25b", s.recordId);
    const a = env.view.read(s.recordId)!;
    const b = env.view.read(s.recordId)!;
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.nodes.map((n) => `${n.kind}:${n.id}`)).toEqual([...a.nodes.map((n) => `${n.kind}:${n.id}`)].sort());
    expect(a.counts.nodes).toBe(a.nodes.length);
    expect(a.counts.edges).toBe(a.edges.length);
    expect(a.counts.byKind.record).toBe(a.nodes.filter((n) => n.kind === "record").length);
    expect(a.counts.acceptedCandidateLinks).toBe(a.acceptedCandidateLinks.length);
  });

  it("T25c: maxNodes overflow returns truncated:true instead of a silently short 'success'", () => {
    const env = openEnv();
    const s = seed(env, "t25c");
    const small = new CompanionProvenanceView(env.db, { maxNodes: 2 }).read(s.recordId)!;
    expect(small.truncated).toBe(true);
    expect(small.nodes.length).toBeLessThanOrEqual(2);
    expect(COMPANION_PROVENANCE_MAX_NODES).toBe(4096);
    expect(COMPANION_PROVENANCE_MAX_DEPTH).toBe(4);
  });
});

describe("routes — owner-only GET /superfish/api/companion/provenance?recordId=...", () => {
  it("owner gets 200 with the view payload; no text marker in the HTTP body", async () => {
    const env = openEnv();
    const s = seed(env, "routeok");
    const handler = panelFor(env);
    const res = await invokePanel(handler, OWNER_PEER, "GET", `/superfish/api/companion/provenance?recordId=${encodeURIComponent(s.recordId)}`);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.recordId).toBe(s.recordId);
    expect(JSON.stringify(res.body)).not.toContain("SECRET");
    expect([...allKeys(res.body)].map((k) => k.toLowerCase())).not.toContain("text");
  });

  it("pet peer, no peer and pairing Bearer are all 403 before any record lookup", async () => {
    const env = openEnv();
    const s = seed(env, "route403");
    const handler = panelFor(env);
    for (const [peer, headers] of [
      [{ id: "pet", principal: { kind: "pet", id: "p1" } }, {}],
      [undefined, {}],
      [undefined, { authorization: "Bearer sf_pairing_token_secret" }],
    ] as Array<[WebServerPeerLike | undefined, Record<string, string>]>) {
      const denied = await invokePanel(handler, peer, "GET", `/superfish/api/companion/provenance?recordId=${encodeURIComponent(s.recordId)}`, undefined, headers);
      expect(denied.status).toBe(403);
    }
  });

  it("missing / malformed / overlong recordId is 400 and unknown record is a uniform, id-free 404 (no existence oracle)", async () => {
    const env = openEnv();
    const s = seed(env, "route404");
    const handler = panelFor(env);
    for (const url of [
      "/superfish/api/companion/provenance",
      "/superfish/api/companion/provenance?recordId=",
      "/superfish/api/companion/provenance?recordId=%25%27%20OR%201%3D1--",
      `/superfish/api/companion/provenance?recordId=${"a".repeat(129)}`,
    ]) {
      const bad = await invokePanel(handler, OWNER_PEER, "GET", url);
      expect(bad.status).toBe(400);
    }
    const missing1 = await invokePanel(handler, OWNER_PEER, "GET", "/superfish/api/companion/provenance?recordId=cr_never_existed_1");
    const missing2 = await invokePanel(handler, OWNER_PEER, "GET", "/superfish/api/companion/provenance?recordId=cr_never_existed_2");
    expect(missing1.status).toBe(404);
    expect(missing1.body.error.code).toBe("PROVENANCE_NOT_FOUND");
    expect(missing1.body.error.message).toBe(missing2.body.error.message);
    expect(missing1.text).not.toContain("cr_never_existed_1");
    expect(missing2.text).not.toContain("cr_never_existed_2");
    expect(JSON.stringify(missing1.body)).not.toContain(s.recordId);
    const good = await invokePanel(handler, OWNER_PEER, "GET", `/superfish/api/companion/provenance?recordId=${encodeURIComponent(s.recordId)}`);
    expect(good.status).toBe(200);
  });

  it("POST to the provenance route is not a write path; DB evidence is unchanged", async () => {
    const env = openEnv();
    const s = seed(env, "routepost");
    const handler = panelFor(env);
    const before = env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forget_audit").get();
    const res = await invokePanel(handler, OWNER_PEER, "POST", "/superfish/api/companion/provenance?recordId=" + encodeURIComponent(s.recordId), {});
    expect(res.status).not.toBe(200);
    expect(env.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forget_audit").get()).toEqual(before);
    expect(isValidCompanionProvenanceRecordId(s.recordId)).toBe(true);
    expect(isValidCompanionProvenanceRecordId("")).toBe(false);
  });
});
