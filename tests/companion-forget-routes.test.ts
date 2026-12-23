/**
 * Phase II P2 forget route contract — real temporary SQLite stores + fake panel handler.
 *
 * Covers owner-gated `/companion/forget`: V2 service reports and failures, legacy boolean
 * compatibility, strict body allowlist, sanitized error mapping and zero-write denials.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CompanionForgetService,
  type CompanionForgetCoreMemoryStore,
  type CompanionForgetReport,
  type CompanionForgetThreadSummaryStore,
} from "../src/app/companion-forget-service.ts";
import { HomeService } from "../src/app/home-service.ts";
import type { CompanionCoreMemoryCategory } from "../src/domain/companion-core-memory.ts";
import type { DomainResult } from "../src/domain/types.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
} from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import { CompanionCoreMemoryStore } from "../src/storage/companion-core-memory-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
const FORGET = "/superfish/api/companion/forget";
const cleanups: Array<() => void> = [];
let requestSeq = 0;

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-forget-route-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  return result.data;
}

interface Env {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly companion: CompanionStore;
  readonly core: CompanionCoreMemoryStore;
  readonly summary: CompanionThreadSummaryStore;
  readonly self: CompanionSelfStore;
  readonly service: CompanionForgetService;
}

function openEnv(): Env {
  const dir = tempDir();
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => { try { storage.close(); } catch { /* already closed */ } });
  const companion = new CompanionStore(storage.controlDb);
  companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const core = new CompanionCoreMemoryStore(storage.controlDb, {
    ownerId: "owner", companionId: companion.profile().id,
  });
  const summary = new CompanionThreadSummaryStore(storage.controlDb, { ownerId: "owner" });
  const self = new CompanionSelfStore(storage.controlDb, { ownerId: "owner" });
  const service = new CompanionForgetService({
    recordStore: companion, coreMemoryStore: core, threadSummaryStore: summary, selfRevisionStore: self,
  });
  return { dir, storage, companion, core, summary, self, service };
}

function panelFor(companion: CompanionStore, service?: unknown): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    home: new HomeService(companion, {} as never),
    ...(service !== undefined ? { companionForgetService: service as CompanionForgetService } : {}),
    allowUnauthenticatedLocalOwner: false,
  } as never);
}

interface PanelResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
  text: string;
}

async function invoke(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = { method, url, headers: { ...headers }, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, hdrs: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), String(v)]));
      return this;
    },
    setHeader(key: string, value: unknown) { result.headers[key.toLowerCase()] = String(value); return this; },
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

const SECRET_RECORD = "ROUTERECORDSECRET 目标记录正文";
const SECRET_OLD = "ROUTEOLDSECRET 旧版本正文";
const SECRET_CORE = "ROUTECORESECRET 核心记忆正文";
const SECRET_PENDING = "ROUTEPENDING 提案正文";
const SECRET_SUMMARY = "ROUTESUMMARYSECRET 摘要正文";
const SECRET_USER = "ROUTEUSERSECRET 用户消息";
const SECRET_REPLY = "ROUTEREPLYSECRET 助手回复";

interface Seed {
  readonly threadId: string;
  readonly assistantId: string;
  readonly recordId: string;
  readonly activeId: string;
  readonly pendingId: string;
  readonly summaryId: string;
}

function seed(env: Env, label = "target"): Seed {
  const turn = env.companion.commitTurn({
    requestId: `route-forget-${++requestSeq}-${label}`,
    text: SECRET_USER,
    reply: { text: SECRET_REPLY, model: null, sources: [] },
  });
  const created = env.companion.saveRecord({
    kind: "memory", text: SECRET_RECORD, messageId: turn.assistant.id,
  });
  const target = env.companion.saveRecord({
    id: created.id, version: created.version, kind: "memory", text: SECRET_OLD,
  });
  const active = expectOk(env.core.createOwnerEntry({
    text: SECRET_CORE, category: "owner", sourceRefs: [target.id],
  }));
  const pending = expectOk(env.core.proposeFromCompanion({
    text: SECRET_PENDING, category: "preference" as CompanionCoreMemoryCategory, sourceRefs: [target.id],
  }));
  const messages = env.companion.messagesWithSeq(turn.thread.id);
  const summary = expectOk(env.summary.recordGenerated({
    threadId: turn.thread.id,
    text: SECRET_SUMMARY,
    sourceMessageIds: messages.map((message) => message.id),
    coveredStartSeq: messages[0]!.seq,
    coveredEndSeq: messages[messages.length - 1]!.seq,
  }));
  return {
    threadId: turn.thread.id, assistantId: turn.assistant.id, recordId: target.id,
    activeId: active.id, pendingId: pending.id, summaryId: summary.id,
  };
}

function wrapCore(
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

function wrapSummary(
  summary: CompanionThreadSummaryStore,
  overrides: Partial<CompanionForgetThreadSummaryStore> = {},
): CompanionForgetThreadSummaryStore {
  return {
    getBinding: () => summary.getBinding(),
    invalidate: (threadId, reason) => summary.invalidate(threadId, reason),
    ...overrides,
  };
}

function allSecrets(): string[] {
  return [SECRET_RECORD, SECRET_OLD, SECRET_CORE, SECRET_PENDING, SECRET_SUMMARY, SECRET_USER, SECRET_REPLY];
}

function expectNoSecrets(text: string, extra: string[] = []) {
  for (const secret of [...allSecrets(), ...extra]) expect(text).not.toContain(secret);
}

describe("/companion/forget — V2 service route", () => {
  it("FR01 owner forget through the real service returns the safe report and performs real propagation; no-store + no text leakage", async () => {
    const env = openEnv();
    const s = seed(env);
    const handler = panelFor(env.companion, env.service);
    const res = await invoke(handler, OWNER_PEER, "POST", FORGET, { id: s.recordId });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.body.data).toEqual({
      recordId: s.recordId, kind: "memory", deleted: true,
      retiredCoreMemoryIds: [s.activeId],
      rejectedCoreMemoryProposalIds: [s.pendingId],
      forgottenMessageIds: [s.assistantId],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [{ threadId: s.threadId, summaryId: s.summaryId, version: 1 }],
      warnings: [], partial: false,
    });
    expect(Object.keys(res.body.data).sort()).toEqual([
      "deleted", "forgottenMessageIds", "invalidatedThreads", "kind", "partial", "recordId", "rejectedCoreMemoryProposalIds",
      "retiredCoreMemoryIds", "taintedSelfRevisionIds", "warnings",
    ]);
    expectNoSecrets(res.text, ["sf_companion_"]);
    expect(env.companion.getRecord(s.recordId)).toBeNull();
    expect(env.companion.history(s.recordId)).toEqual([]);
    expect(env.core.get(s.activeId)!.status).toBe("retired");
    expect(env.core.get(s.pendingId)!.status).toBe("rejected");
    expect(env.companion.isMessageForgotten(s.assistantId)).toBe(true);
    expect(env.summary.getActive(s.threadId).summary).toBeNull();
    expect(env.summary.listHistory(s.threadId)[0]).toMatchObject({
      id: s.summaryId, status: "stale", staleReason: "source_forgotten",
    });
  });

  it("FR02 without the V2 service the old route keeps the boolean contract and does not touch core memory or summaries", async () => {
    const env = openEnv();
    const s = seed(env, "legacy");
    const handler = panelFor(env.companion, undefined);
    const first = await invoke(handler, OWNER_PEER, "POST", FORGET, { id: s.recordId });
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(true);
    expect(first.body.data).toBe(true);
    expect(env.companion.getRecord(s.recordId)).toBeNull();
    // Disabled V2 = legacy direct delete only: no propagation store was wired.
    expect(env.core.get(s.activeId)!.status).toBe("active");
    expect(env.summary.getActive(s.threadId).summary?.id).toBe(s.summaryId);
    const second = await invoke(handler, OWNER_PEER, "POST", FORGET, { id: s.recordId });
    expect(second.status).toBe(200);
    expect(second.body.ok).toBe(true);
    expect(second.body.data).toBe(false);
  });

  it("FR03 a wrapped core-memory failure returns 500 FORGET_CORE_MEMORY_FAILED with deleted:false and keeps record/core/summary", async () => {
    const env = openEnv();
    const s = seed(env);
    const wrapper = wrapCore(env.core, {
      retireOwnerEntry: () => ({ ok: false, code: "CORE_MEMORY_STORAGE_FAILED", message: "SQLSECRET core failure detail", effects: [] }),
    });
    const service = new CompanionForgetService({
      recordStore: env.companion, coreMemoryStore: wrapper, threadSummaryStore: env.summary,
      selfRevisionStore: env.self,
    });
    const res = await invoke(panelFor(env.companion, service), OWNER_PEER, "POST", FORGET, { id: s.recordId });
    expect(res.status).toBe(500);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe("FORGET_CORE_MEMORY_FAILED");
    expect(res.body.error.message).not.toContain("SQLSECRET");
    expect(res.body.data).toEqual({
      recordId: s.recordId, kind: "memory", deleted: false,
      retiredCoreMemoryIds: [], rejectedCoreMemoryProposalIds: [], forgottenMessageIds: [],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [],
      warnings: [], partial: false,
    });
    expectNoSecrets(res.text, ["SQLSECRET", "CORE_MEMORY_STORAGE_FAILED"]);
    expect(env.companion.getRecord(s.recordId)).not.toBeNull();
    expect(env.core.get(s.activeId)!.status).toBe("active");
    expect(env.summary.getActive(s.threadId).summary?.id).toBe(s.summaryId);
  });

  it("FR04 a partial wrapped failure returns 409 with truthful completed ids and deleted:false; record and summary stay", async () => {
    const env = openEnv();
    const s = seed(env);
    const wrapper = wrapSummary(env.summary, {
      invalidate: () => ({ ok: false, code: "THREAD_SUMMARY_STORAGE_FAILED", message: "SQLSECRET summary failure", effects: [] }),
    });
    const service = new CompanionForgetService({
      recordStore: env.companion, coreMemoryStore: env.core, threadSummaryStore: wrapper,
      selfRevisionStore: env.self,
    });
    const res = await invoke(panelFor(env.companion, service), OWNER_PEER, "POST", FORGET, { id: s.recordId });
    expect(res.status).toBe(409);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe("FORGET_THREAD_SUMMARY_FAILED");
    expect(res.body.data).toEqual({
      recordId: s.recordId, kind: "memory", deleted: false,
      retiredCoreMemoryIds: [s.activeId], rejectedCoreMemoryProposalIds: [s.pendingId],
      forgottenMessageIds: [s.assistantId],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [], warnings: [], partial: true,
    });
    expectNoSecrets(res.text, ["SQLSECRET"]);
    expect(env.companion.getRecord(s.recordId)).not.toBeNull();
    expect(env.core.get(s.activeId)!.status).toBe("retired");
    expect(env.core.get(s.pendingId)!.status).toBe("rejected");
    expect(env.summary.getActive(s.threadId)).toEqual({ summary: null, staleReason: "source_forgotten" });
    expect(env.summary.listHistory(s.threadId)[0]!.status).toBe("active");
  });

  it("FR05 a faulty service returning ok:true with deleted:false is never answered as 200 success", async () => {
    const env = openEnv();
    const fake = {
      forgetRecord: () => ({
        ok: true,
        data: {
          recordId: "cr_never_deleted", kind: "memory", deleted: false,
          retiredCoreMemoryIds: ["cm_fake"], rejectedCoreMemoryProposalIds: [], forgottenMessageIds: [],
          taintedSelfRevisionIds: [],
          invalidatedThreads: [],
          warnings: [], partial: true,
        },
        effects: [],
      }),
    };
    const res = await invoke(panelFor(env.companion, fake), OWNER_PEER, "POST", FORGET, { id: "cr_never_deleted" });
    expect(res.status).toBe(409);
    expect(res.body.ok).toBe(false);
    expect(res.body.error.code).toBe("FORGET_RECORD_DELETE_FAILED");
    expect(res.body.data).toMatchObject({ deleted: false, partial: true, retiredCoreMemoryIds: ["cm_fake"] });
  });

  it("FR06 the route rebuilds only the public report fields and drops extra text/warnings from a faulty service", async () => {
    const env = openEnv();
    const fake = {
      forgetRecord: () => ({
        ok: true,
        data: {
          recordId: "cr_sanitized", kind: "memory", deleted: true,
          retiredCoreMemoryIds: ["cm_1"], rejectedCoreMemoryProposalIds: [], forgottenMessageIds: ["cm_2"],
          taintedSelfRevisionIds: [],
          invalidatedThreads: [
            { threadId: "ct_1", summaryId: "cts_1", version: 1, text: "FAKESECRET summary text" },
          ],
          warnings: ["DEPENDENCY_STORE_NOT_CONFIGURED", "SQLSECRET warning"],
          partial: false,
          secretText: "FAKESECRET extra report field",
        },
        effects: [],
      }),
    };
    const res = await invoke(panelFor(env.companion, fake), OWNER_PEER, "POST", FORGET, { id: "cr_sanitized" });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toEqual({
      recordId: "cr_sanitized", kind: "memory", deleted: true,
      retiredCoreMemoryIds: ["cm_1"], rejectedCoreMemoryProposalIds: [], forgottenMessageIds: ["cm_2"],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [{ threadId: "ct_1", summaryId: "cts_1", version: 1 }],
      warnings: ["DEPENDENCY_STORE_NOT_CONFIGURED"], partial: false,
    });
    expectNoSecrets(res.text, ["FAKESECRET", "SQLSECRET"]);
  });

  it("FR07 unknown keys, forged actor/owner/status fields and non-string note are 400 before the service runs; zero writes", async () => {
    const env = openEnv();
    const s = seed(env, "forged");
    const spy = vi.spyOn(env.service, "forgetRecord");
    const handler = panelFor(env.companion, env.service);
    const blocked: Array<Record<string, unknown>> = [
      { id: s.recordId, actor: "human:owner" },
      { id: s.recordId, ownerId: "owner" },
      { id: s.recordId, role: "owner" },
      { id: s.recordId, status: "deleted" },
      { id: s.recordId, extra: 1 },
      { id: s.recordId, note: 123 },
      { id: s.recordId, note: null },
    ];
    for (const body of blocked) {
      const res = await invoke(handler, OWNER_PEER, "POST", FORGET, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("FORGET_INVALID");
      expect(res.body.data).toBeNull();
    }
    expect(spy).not.toHaveBeenCalled();
    // Missing id / bad note pass the key allowlist and are rejected by the service (still 400 zero-write).
    for (const body of [{}, { note: "仅备注" }, { id: s.recordId, note: "x".repeat(600) }, { id: s.recordId, note: "bad\u0000note" }]) {
      const res = await invoke(handler, OWNER_PEER, "POST", FORGET, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("FORGET_INVALID");
    }
    expect(spy).toHaveBeenCalledTimes(4);
    expect(env.companion.getRecord(s.recordId)).not.toBeNull();
    expect(env.core.get(s.activeId)!.status).toBe("active");
    expect(env.summary.getActive(s.threadId).summary?.id).toBe(s.summaryId);
  });

  it("FR08 malformed ids are 400 FORGET_INVALID with zero writes and safe messages", async () => {
    const env = openEnv();
    const s = seed(env, "badid");
    const handler = panelFor(env.companion, env.service);
    const badIds: unknown[] = ["bad", "cr_", `cr_${"x".repeat(130)}`, 42, null, ["cr_x"], { id: "cr_x" }];
    for (const id of badIds) {
      const res = await invoke(handler, OWNER_PEER, "POST", FORGET, { id });
      expect(res.status).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("FORGET_INVALID");
      expect(res.body.data).toBeNull();
      expectNoSecrets(res.text);
    }
    expect(env.companion.getRecord(s.recordId)).not.toBeNull();
    expect(env.core.get(s.activeId)!.status).toBe("active");
    expect(env.summary.getActive(s.threadId).summary?.id).toBe(s.summaryId);
  });

  it("FR09 pet/guest peers, pairing-style Bearer headers and missing peer are 403 OWNER_REQUIRED before the service is called", async () => {
    const env = openEnv();
    const forgetRecord = vi.fn();
    const handler = panelFor(env.companion, { forgetRecord });
    const cases: Array<{ peer: WebServerPeerLike | undefined; headers?: Record<string, string> }> = [
      { peer: PET_PEER },
      { peer: { id: "guest-peer", principal: { kind: "guest", id: "guest-1" } } },
      { peer: { id: "bot-peer", principal: { kind: "bot", id: "bot-1" } } },
      { peer: undefined, headers: { authorization: "Bearer sf_pairing_long_lived_token" } },
      { peer: undefined, headers: { cookie: "dsh_session=forged-cookie" } },
      { peer: undefined },
    ];
    for (const item of cases) {
      const res = await invoke(handler, item.peer, "POST", FORGET, { id: "cr_valid_id" }, item.headers ?? {});
      expect(res.status).toBe(403);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("OWNER_REQUIRED");
      expect(res.text).not.toContain("sf_pairing_long_lived_token");
    }
    expect(forgetRecord).not.toHaveBeenCalled();
  });

  it("FR10 error codes map to 400/403/404/409/500 with fixed safe messages; a partial failure report is surfaced as data", async () => {
    const env = openEnv();
    const mkHandler = (result: unknown) => panelFor(env.companion, { forgetRecord: () => result });
    const err = (code: string, detail?: Record<string, unknown>) => ({
      ok: false, code, message: "SQLSECRET raw error message", ...(detail ? { detail } : {}), effects: [],
    });

    const forbidden = await invoke(mkHandler(err("FORGET_FORBIDDEN", { field: "actor" })), OWNER_PEER, "POST", FORGET, { id: "cr_x" });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe("FORGET_FORBIDDEN");
    expect(forbidden.body.error.message).toContain("不能指定调用方身份");
    expect(forbidden.body.data).toBeNull();
    expectNoSecrets(forbidden.text, ["SQLSECRET"]);

    const missing = await invoke(mkHandler(err("FORGET_NOT_FOUND", { rolledBack: true })), OWNER_PEER, "POST", FORGET, { id: "cr_x" });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("FORGET_NOT_FOUND");
    expect(missing.body.data).toBeNull();
    expectNoSecrets(missing.text, ["SQLSECRET"]);

    const failed = await invoke(mkHandler(err("FORGET_CORE_MEMORY_FAILED", { rolledBack: true })), OWNER_PEER, "POST", FORGET, { id: "cr_x" });
    expect(failed.status).toBe(500);
    expect(failed.body.error.code).toBe("FORGET_CORE_MEMORY_FAILED");
    expectNoSecrets(failed.text, ["SQLSECRET"]);

    const storageFailed = await invoke(mkHandler(err("FORGET_STORAGE_FAILED", { rolledBack: false })), OWNER_PEER, "POST", FORGET, { id: "cr_x" });
    expect(storageFailed.status).toBe(500);
    expect(storageFailed.body.error.code).toBe("FORGET_STORAGE_FAILED");

    const unknown = await invoke(mkHandler(err("SQLSECRET_UNKNOWN_CODE", {})), OWNER_PEER, "POST", FORGET, { id: "cr_x" });
    expect(unknown.status).toBe(500);
    expect(unknown.body.error.code).toBe("FORGET_STORAGE_FAILED");
    expectNoSecrets(unknown.text, ["SQLSECRET"]);

    const partialReport: CompanionForgetReport = {
      recordId: "cr_x", kind: "memory", deleted: false,
      retiredCoreMemoryIds: ["cm_1"], rejectedCoreMemoryProposalIds: [], forgottenMessageIds: [],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [],
      warnings: [], partial: true,
    };
    const partial = await invoke(
      mkHandler(err("FORGET_THREAD_SUMMARY_FAILED", { rolledBack: false, report: partialReport, stage: "thread_summary_invalidate" })),
      OWNER_PEER, "POST", FORGET, { id: "cr_x" },
    );
    expect(partial.status).toBe(409);
    expect(partial.body.ok).toBe(false);
    expect(partial.body.error.code).toBe("FORGET_THREAD_SUMMARY_FAILED");
    expect(partial.body.data).toEqual(partialReport);
    expectNoSecrets(partial.text, ["SQLSECRET", "thread_summary_invalidate"]);
  });

  it("FR11 a throwing service and a malformed ok report both yield safe non-200 errors", async () => {
    const env = openEnv();
    const thrown = await invoke(
      panelFor(env.companion, { forgetRecord: () => { throw new Error("SQLITE_SECRET stack trace"); } }),
      OWNER_PEER, "POST", FORGET, { id: "cr_x" },
    );
    expect(thrown.status).toBe(500);
    expect(thrown.body.ok).toBe(false);
    expect(thrown.body.error.code).toBe("FORGET_STORAGE_FAILED");
    expect(thrown.body.data).toBeNull();
    expect(thrown.text).not.toContain("SQLITE_SECRET");

    const malformed = await invoke(
      panelFor(env.companion, { forgetRecord: () => ({ ok: true, data: { deleted: true, recordId: "cr_x" }, effects: [] }) }),
      OWNER_PEER, "POST", FORGET, { id: "cr_x" },
    );
    expect(malformed.status).toBe(409);
    expect(malformed.body.ok).toBe(false);
    expect(malformed.body.error.code).toBe("FORGET_RECORD_DELETE_FAILED");
    expect(malformed.body.data).toBeNull();
  });
});
