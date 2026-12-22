/**
 * Phase II P2 forget wiring — Host opt-in construction + owner-gated /companion/forget.
 *
 * Real temporary SQLite control DB + fake DSH LLM runtime; no real provider, network, production
 * config or other agent's data is touched.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DomainResult } from "../src/domain/types.ts";
import type { PanelRequestHandler } from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import {
  applyForTest,
  CompanionForgetService,
  type SuperfishRuntimeHandle,
} from "../src/host/index.ts";

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-forget", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-forget", principal: { kind: "pet", id: "pet-1" } };
const FORGET = "/superfish/api/companion/forget";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-forget-host-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function okData<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

function fakeLlm(respond = JSON.stringify({ text: "主机答复。" })) {
  const calls: Array<{ system: string; promptRaw: string }> = [];
  const llm = {
    async *stream(args: any) {
      const promptRaw = args.messages[0].content[0].text as string;
      calls.push({ system: args.system, promptRaw });
      yield { type: "text-delta", delta: respond };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  return { llm, calls };
}

function hostContext(llm: unknown) {
  const ctx = {
    on(): () => void { return () => {}; },
    get(): unknown { return undefined; },
    logger: { info() {}, warn() {}, error() {} },
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
  };
  return { ctx };
}

interface PanelResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
  text: string;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = { method, url, headers: { ...extraHeaders }, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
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

function enabledHostConfig(): Record<string, unknown> {
  return {
    enabled: true,
    context: {
      inputWindowTokens: 14_848,
      outputReserveTokens: 1_024,
      safetyMarginTokens: 512,
      toolSchemaReserveTokens: 0,
      stream: false,
      windowSource: "host-forget-test-window",
    },
    attempt: false,
  };
}

function appendCleanups(handle: SuperfishRuntimeHandle) {
  cleanups.push(async () => { await handle.disposeAsync(); });
}

function readDb<T>(dir: string, fn: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(dir, "control.sqlite"));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

interface EnabledSeed {
  readonly dir: string;
  readonly handle: SuperfishRuntimeHandle;
  readonly calls: Array<{ system: string; promptRaw: string }>;
  readonly threadId: string;
  readonly assistantId: string;
  readonly recordId: string;
  readonly activeCoreId: string;
  readonly pendingCoreId: string;
  readonly summaryId: string;
}

const SECRET_RECORD = "HOSTRECORDSECRET7 目标记忆正文不应出现";
const SECRET_OLD = "HOSTOLDVERSIONSECRET7 旧版正文不应出现";
const SECRET_CORE = "HOSTCORESECRET7 核心记忆正文不应出现";
const SECRET_PENDING = "HOSTPENDINGSECRET7 待审提案正文不应出现";
const SECRET_SUMMARY = "HOSTSUMMARYSECRET7 摘要正文不应出现";

/** Boot an enabled V2 host and seed a real thread/record/core-memory/summary dependency set. */
async function seedEnabledHost(tag: string): Promise<EnabledSeed> {
  const dir = tempDir(tag);
  writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
  const fake = fakeLlm(JSON.stringify({ text: "主机答复。" }));
  const host = hostContext(fake.llm);
  const handle = applyForTest(host.ctx as never, {
    dataDir: dir,
    aiWorkerEnabled: false,
    corpusBackfillOnBoot: false,
    stationRelayOnBoot: false,
    allowUnauthenticatedLocalOwner: false,
  });
  appendCleanups(handle);

  expect(handle.companionForgetService).toBeInstanceOf(CompanionForgetService);
  expect(handle.companionProvenanceView).toBeDefined();
  expect(handle.companionCoreMemory).toBeDefined();
  expect(handle.companionThreadSummaries).toBeDefined();

  const asked = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", {
    requestId: `host-forget-ask-${tag}`, text: "今天先做什么？",
  });
  expect(asked.status).toBe(200);
  expect(asked.body.ok).toBe(true);
  expect(fake.calls).toHaveLength(1);

  const rows = readDb(dir, (db) => db.prepare(
    "SELECT seq, id, thread_id, role FROM sf_companion_messages ORDER BY seq ASC",
  ).all() as Array<{ seq: number; id: string; thread_id: string; role: string }>);
  expect(rows).toHaveLength(2);
  const threadId = rows[0]!.thread_id;
  const assistant = rows.find((row) => row.role === "assistant")!;

  const saved = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/save", {
    kind: "memory", text: SECRET_RECORD, messageId: assistant.id,
  });
  expect(saved.status).toBe(200);
  expect(saved.body.ok).toBe(true);
  const recordId = saved.body.data.id as string;
  const revised = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/save", {
    id: recordId, version: saved.body.data.version, kind: "memory", text: SECRET_OLD,
  });
  expect(revised.status).toBe(200);
  expect(revised.body.data.version).toBe(2);

  const active = okData(handle.companionCoreMemory!.createOwnerEntry({
    text: SECRET_CORE, category: "owner", sourceRefs: [recordId],
  }));
  const pending = okData(handle.companionCoreMemory!.proposeFromCompanion({
    text: SECRET_PENDING, category: "preference", sourceRefs: [recordId],
  }));
  const summary = okData(handle.companionThreadSummaries!.recordGenerated({
    threadId,
    text: SECRET_SUMMARY,
    sourceMessageIds: rows.map((row) => row.id),
    coveredStartSeq: rows[0]!.seq,
    coveredEndSeq: rows[rows.length - 1]!.seq,
  }));
  return {
    dir, handle, calls: fake.calls, threadId, assistantId: assistant.id, recordId,
    activeCoreId: active.id, pendingCoreId: pending.id, summaryId: summary.id,
  };
}

function sideEffectSnapshot(dir: string): string {
  return readDb(dir, (db) => JSON.stringify({
    records: db.prepare("SELECT * FROM sf_companion_records ORDER BY id, version").all(),
    core: db.prepare("SELECT * FROM sf_companion_core_memory ORDER BY id, version").all(),
    summaries: db.prepare("SELECT * FROM sf_companion_thread_summaries ORDER BY id").all(),
  }));
}

describe("Host opt-in wiring — CompanionForgetService only with enabled Companion V2", () => {
  it("HF01 default/disabled config exposes no forget service; legacy /companion/forget still returns boolean true then false", async () => {
    const dir = tempDir("off");
    const host = hostContext(fakeLlm().llm);
    const handle = applyForTest(host.ctx as never, {
      dataDir: dir,
      aiWorkerEnabled: false,
      corpusBackfillOnBoot: false,
      stationRelayOnBoot: false,
      allowUnauthenticatedLocalOwner: false,
    });
    appendCleanups(handle);
    expect(handle.companionForgetService).toBeUndefined();
    expect(handle.companionProvenanceView).toBeUndefined();
    expect(handle.companionCoreMemory).toBeUndefined();
    expect(handle.companionThreadSummaries).toBeUndefined();

    const saved = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/save", {
      kind: "memory", text: "LEGACYFORGETRECORD 旧路径记录",
    });
    expect(saved.status).toBe(200);
    const id = saved.body.data.id as string;

    const first = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", FORGET, { id });
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(true);
    expect(first.body.data).toBe(true);
    expect(first.headers["cache-control"]).toContain("no-store");

    const second = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", FORGET, { id });
    expect(second.status).toBe(200);
    expect(second.body.ok).toBe(true);
    expect(second.body.data).toBe(false);

    const counts = readDb(dir, (db) => ({
      records: Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_records WHERE id=?").get(id) as { n: number }).n),
      coreBindings: Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_core_memory_binding").get() as { n: number }).n),
      summaryBindings: Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_thread_summary_binding").get() as { n: number }).n),
    }));
    expect(counts).toEqual({ records: 0, coreBindings: 0, summaryBindings: 0 });
  }, 30_000);

  it("HF02 enabled V2 Host exposes the service; owner forget returns the safe report with real delete, core retire/reject and summary stale; a repeat is 404 with zero extra side effects", async () => {
    const seed = await seedEnabledHost("on");
    const { handle, dir, recordId } = seed;
    const res = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", FORGET, { id: recordId });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    const auditId = res.body.data.auditId as string;
    expect(auditId).toMatch(/^cfa_[0-9A-Z]{26}$/);
    expect(res.body.data).toEqual({
      recordId,
      kind: "memory",
      deleted: true,
      retiredCoreMemoryIds: [seed.activeCoreId],
      rejectedCoreMemoryProposalIds: [seed.pendingCoreId],
      forgottenMessageIds: [seed.assistantId],
      taintedSelfRevisionIds: [],
      invalidatedThreads: [{ threadId: seed.threadId, summaryId: seed.summaryId, version: 1 }],
      warnings: [],
      partial: false,
      auditId,
    });
    expect(Object.keys(res.body.data).sort()).toEqual([
      "auditId", "deleted", "forgottenMessageIds", "invalidatedThreads", "kind", "partial", "recordId", "rejectedCoreMemoryProposalIds",
      "retiredCoreMemoryIds", "taintedSelfRevisionIds", "warnings",
    ]);
    for (const secret of [SECRET_RECORD, SECRET_OLD, SECRET_CORE, SECRET_PENDING, SECRET_SUMMARY, "sf_companion_"]) {
      expect(res.text).not.toContain(secret);
    }

    // Real side effects: record + all versions gone; core rows terminal (kept as audit history);
    // summary row retained but terminal stale and no longer returned as active.
    expect(handle.companionCoreMemory!.get(seed.activeCoreId)!.status).toBe("retired");
    expect(handle.companionCoreMemory!.get(seed.pendingCoreId)!.status).toBe("rejected");
    expect(handle.companionCoreMemory!.listActive().some((entry) => entry.id === seed.activeCoreId)).toBe(false);
    expect(handle.companionCoreMemory!.listPending().some((entry) => entry.id === seed.pendingCoreId)).toBe(false);
    expect(handle.companionThreadSummaries!.getActive(seed.threadId).summary).toBeNull();
    const history = handle.companionThreadSummaries!.listHistory(seed.threadId);
    expect(history[0]).toMatchObject({ id: seed.summaryId, status: "stale", staleReason: "source_forgotten" });
    expect(readDb(dir, (db) => Number((db.prepare(
      "SELECT COUNT(*) AS n FROM sf_companion_forgotten_messages WHERE message_id=?",
    ).get(seed.assistantId) as { n: number }).n))).toBe(1);
    expect(readDb(dir, (db) => (
      Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_records WHERE id=?").get(recordId) as { n: number }).n)
    ))).toBe(0);
    const afterFirst = sideEffectSnapshot(dir);
    expect(seed.calls).toHaveLength(1); // forget never invoked the model

    const repeat = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", FORGET, { id: recordId });
    expect(repeat.status).toBe(404);
    expect(repeat.body.ok).toBe(false);
    expect(repeat.body.error.code).toBe("FORGET_NOT_FOUND");
    expect(repeat.body.data).toBeNull();
    expect(sideEffectSnapshot(dir)).toBe(afterFirst);
    expect(seed.calls).toHaveLength(1);
  }, 30_000);

  it("HF03 enabled route rejects bad ids, unknown keys, forged actor/owner/status fields and bad note types with 400 and zero writes", async () => {
    const seed = await seedEnabledHost("bad");
    const { handle, dir, recordId } = seed;
    const before = sideEffectSnapshot(dir);
    const badBodies: Array<Record<string, unknown>> = [
      {},
      { id: "not-a-valid-record-id" },
      { id: "cr_" + "x".repeat(140) },
      { id: 42 },
      { id: recordId, extra: true },
      { id: recordId, actor: "human:owner" },
      { id: recordId, ownerId: "owner" },
      { id: recordId, role: "owner" },
      { id: recordId, status: "deleted" },
      { id: recordId, note: 123 },
      { id: recordId, note: { text: "x" } },
    ];
    for (const body of badBodies) {
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", FORGET, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("FORGET_INVALID");
      expect(res.text).not.toContain(SECRET_RECORD);
    }
    expect(sideEffectSnapshot(dir)).toBe(before);
    expect(handle.companionCoreMemory!.get(seed.activeCoreId)!.status).toBe("active");
    expect(handle.companionThreadSummaries!.getActive(seed.threadId).summary?.id).toBe(seed.summaryId);
    expect(seed.calls).toHaveLength(1);
  }, 30_000);

  it("HF04 pet peer, pairing-style Bearer and missing peer/no session get 403 OWNER_REQUIRED before any write", async () => {
    const seed = await seedEnabledHost("auth");
    const { handle, dir, recordId } = seed;
    const before = sideEffectSnapshot(dir);
    const cases: Array<{ peer: WebServerPeerLike | undefined; headers?: Record<string, string> }> = [
      { peer: PET_PEER },
      { peer: undefined, headers: { authorization: "Bearer sf_pairing_long_lived_token_secret" } },
      { peer: undefined, headers: { authorization: "Bearer sf_pet_token_secret" } },
      { peer: undefined },
      { peer: { id: "guest", principal: { kind: "guest", id: "g1" } } },
    ];
    for (const item of cases) {
      const res = await invokePanel(handle.panelHandler, item.peer, "POST", FORGET, { id: recordId }, item.headers ?? {});
      expect(res.status).toBe(403);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("OWNER_REQUIRED");
      expect(res.text).not.toContain("sf_pairing_long_lived_token_secret");
      expect(res.text).not.toContain("sf_pet_token_secret");
    }
    expect(sideEffectSnapshot(dir)).toBe(before);
    expect(handle.companionCoreMemory!.get(seed.activeCoreId)!.status).toBe("active");
    expect(seed.calls).toHaveLength(1);
  }, 30_000);

  it("HF05 real DB trigger failure rolls back atomically and returns 500 with deleted:false; retry after removing the trigger succeeds", async () => {
    const seed = await seedEnabledHost("trigger");
    const { handle, dir, recordId } = seed;
    readDb(dir, (db) => {
      db.exec(
        "CREATE TRIGGER trg_host_block_forget_delete BEFORE DELETE ON sf_companion_records "
        + "BEGIN SELECT RAISE(ABORT, 'HOSTTRIGGER_SECRET_SQL_TEXT'); END;",
      );
    });
    const failed = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", FORGET, { id: recordId });
    expect(failed.status).toBe(500);
    expect(failed.body.ok).toBe(false);
    expect(failed.body.error.code).toBe("FORGET_RECORD_DELETE_FAILED");
    expect(failed.body.data).toMatchObject({ recordId, kind: "memory", deleted: false, partial: false });
    expect(failed.body.data.retiredCoreMemoryIds).toEqual([]);
    expect(failed.body.data.invalidatedThreads).toEqual([]);
    expect(failed.text).not.toContain("HOSTTRIGGER_SECRET_SQL_TEXT");
    expect(failed.text).not.toContain(SECRET_RECORD);
    // Atomic rollback: the record, its active core memory and active summary are all untouched.
    expect(readDb(dir, (db) => Number((db.prepare("SELECT COUNT(*) AS n FROM sf_companion_records WHERE id=?").get(recordId) as { n: number }).n))).toBe(2);
    expect(handle.companionCoreMemory!.get(seed.activeCoreId)!.status).toBe("active");
    expect(handle.companionThreadSummaries!.getActive(seed.threadId).summary?.id).toBe(seed.summaryId);

    readDb(dir, (db) => db.exec("DROP TRIGGER trg_host_block_forget_delete;"));
    const retry = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", FORGET, { id: recordId });
    expect(retry.status).toBe(200);
    expect(retry.body.ok).toBe(true);
    expect(retry.body.data).toMatchObject({
      recordId, deleted: true, partial: false,
      retiredCoreMemoryIds: [seed.activeCoreId],
      rejectedCoreMemoryProposalIds: [seed.pendingCoreId],
    });
    expect(handle.companionCoreMemory!.get(seed.activeCoreId)!.status).toBe("retired");
    expect(seed.calls).toHaveLength(1);
  }, 30_000);

  it("HF06 enabled V2 Host passes the real selfStore: forget returns taintedSelfRevisionIds and the snapshot still shows the tainted active", async () => {
    const seed = await seedEnabledHost("selftaint");
    const { handle, dir, recordId } = seed;
    const identity = handle.companionSelf!.snapshot().identity.id;
    const revId = "self_host_taint_1";
    readDb(dir, (db) => {
      db.prepare(
        "INSERT INTO sf_companion_self_revisions("
        + "id, companion_id, revision, status, author_kind, proposed_by, approved_by, reviewed_by, "
        + "decision_note, expression, personality, work_principles, relationship_boundaries, "
        + "parent_revision_id, rollback_of_revision_id, source_refs_json, created_at, updated_at, "
        + "activated_at, retired_at, reviewed_at, version) VALUES (?, ?, 1, 'active', 'owner', 'owner', "
        + "'owner', 'owner', NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, ?, 1)",
      ).run(
        revId, identity, "主机自我表达", "主机自我性格", "主机自我原则", "主机自我边界",
        JSON.stringify([{ kind: "record", id: recordId }]),
        "2026-12-22T18:00:00.000Z", "2026-12-22T18:00:00.000Z",
        "2026-12-22T18:00:00.000Z", "2026-12-22T18:00:00.000Z",
      );
    });
    expect(handle.companionSelf!.snapshot().activeRevisionId).toBe(revId);
    expect(handle.companionSelf!.snapshot().taintedRevisionIds).toEqual([]);
    const res = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", FORGET, { id: recordId });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.data.taintedSelfRevisionIds).toEqual([revId]);
    expect(handle.companionSelf!.snapshot().taintedRevisionIds).toEqual([revId]);
    expect(handle.companionSelf!.snapshot().activeRevisionId).toBe(revId);
    expect(handle.companionSelf!.snapshot().activeRevision?.status).toBe("active");
    expect(seed.calls).toHaveLength(1);
  }, 30_000);

  it("HF07 enabled V2 Host exposes the owner-only read-only provenance route: 200 before and after forget, 403 for pet", async () => {
    const seed = await seedEnabledHost("prov");
    const { handle, recordId } = seed;
    const url = `/superfish/api/companion/provenance?recordId=${encodeURIComponent(recordId)}`;
    const before = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", url);
    expect(before.status).toBe(200);
    expect(before.body.data.record.id).toBe(recordId);
    expect(before.text).not.toContain(SECRET_RECORD);
    expect(before.text).not.toContain(SECRET_SUMMARY);
    const denied = await invokePanel(handle.panelHandler, PET_PEER, "GET", url);
    expect(denied.status).toBe(403);
    const forgotten = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", FORGET, { id: recordId });
    expect(forgotten.status).toBe(200);
    const after = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", url);
    expect(after.status).toBe(200);
    expect(after.body.data.record).toBeNull();
    expect(after.body.data.forgottenMessages.map((m: any) => m.messageId)).toContain(seed.assistantId);
    expect(after.body.data.forgetAudits.length).toBe(1);
    expect(after.text).not.toContain(SECRET_RECORD);
    expect(after.text).not.toContain(SECRET_SUMMARY);
    expect(seed.calls).toHaveLength(1);
  }, 30_000);
});
