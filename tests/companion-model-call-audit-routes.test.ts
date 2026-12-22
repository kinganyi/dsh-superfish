/**
 * Phase II P2 modelrun-ledger — owner-only read API + host wiring (T25–T28).
 *
 * No production data, no real provider: temp SQLite control DB + fake DSH LLM.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CompanionModelCallAuditEntry } from "../src/domain/companion-model-call-audit.ts";
import { CompanionModelCallAuditStore } from "../src/storage/companion-model-call-audit-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { HomeService } from "../src/app/home-service.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
} from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";

const OWNER = "owner";
const T0 = "2026-12-22T10:00:00.000Z";
const ROUTE = "/superfish/api/companion/model-call-audit";
const OWNER_PEER: WebServerPeerLike = { id: "mca-owner-peer", principal: { kind: "owner", id: "human-42" } };
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-mca-routes-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

interface PanelResponse { status: number; headers: Record<string, string>; body: any; text: string }

async function invokePanel(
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
    writableEnded: false,
    writeHead(status: number, hdrs: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), String(v)]));
      return this;
    },
    setHeader(key: string, value: unknown) { result.headers[key.toLowerCase()] = String(value); },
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

function validEntry(overrides: Partial<CompanionModelCallAuditEntry> = {}): CompanionModelCallAuditEntry {
  return {
    sourceKind: "summary_manual", sourceId: null, threadId: "ct_thread_1",
    provider: "route-a", model: "model-a", startedAt: T0, finishedAt: "2026-12-22T10:00:01.000Z",
    outcome: "ok", finishKind: "stop", errorCode: null, durationMs: 1000, jobId: null,
    ...overrides,
  };
}

function openRouteEnv() {
  const storage = SqliteStorage.open({ dataDir: tempDir("env"), lock: false, memoryAccessRetention: false });
  cleanups.push(() => { try { storage.close(); } catch { /* best effort */ } });
  const db = storage.controlDb;
  const companion = new CompanionStore(db);
  companion.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const audit = new CompanionModelCallAuditStore(db, { ownerId: OWNER });
  const home = new HomeService(companion, {} as never);
  const handler = createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    home,
    companionModelCallAuditStore: audit,
    allowUnauthenticatedLocalOwner: false,
  } as never);
  return { storage, db, companion, audit, handler };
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
      windowSource: "host-summary-test-window",
    },
    attempt: false,
  };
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

function fakeHostLlm() {
  const calls: unknown[] = [];
  const llm = {
    async *stream(args: any) {
      calls.push(args);
      yield { type: "text-delta", delta: "主机会话答复。" };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  return { llm, calls };
}

function countInDb(db: DatabaseSync, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

describe("T25–T28 — model-call-audit owner API and host wiring", () => {
  it("T25: owner-only GET: auth denied without owner, owner 200, started_at desc, limit default/max, filters work", async () => {
    const env = openRouteEnv();
    expect(env.audit.record(validEntry({ threadId: "ct_a", startedAt: "2026-12-22T10:00:00.000Z", finishedAt: "2026-12-22T10:00:01.000Z" })).ok).toBe(true);
    expect(env.audit.record(validEntry({ sourceKind: "candidate_extract", sourceId: "cts_1", threadId: "ct_b", outcome: "error", errorCode: "unknown_error", startedAt: "2026-12-22T10:00:05.000Z", finishedAt: "2026-12-22T10:00:06.000Z" })).ok).toBe(true);
    expect(env.audit.record(validEntry({ sourceKind: "self_suggest", sourceId: "cts_1", threadId: "ct_b", startedAt: "2026-12-22T10:00:09.000Z", finishedAt: "2026-12-22T10:00:10.000Z" })).ok).toBe(true);

    const all = await invokePanel(env.handler, OWNER_PEER, "GET", ROUTE);
    expect(all.status).toBe(200);
    expect(all.body.ok).toBe(true);
    expect(all.body.data.count).toBe(3);
    const started = all.body.data.items.map((i: any) => i.startedAt);
    expect(started).toEqual([...started].sort().reverse());
    expect(all.body.data.items[0].sourceKind).toBe("self_suggest");

    const one = await invokePanel(env.handler, OWNER_PEER, "GET", `${ROUTE}?limit=1`);
    expect(one.status).toBe(200);
    expect(one.body.data.items).toHaveLength(1);
    const filtered = await invokePanel(env.handler, OWNER_PEER, "GET", `${ROUTE}?sourceKind=candidate_extract&threadId=ct_b&outcome=error`);
    expect(filtered.status).toBe(200);
    expect(filtered.body.data.count).toBe(1);
    expect(filtered.body.data.items[0].sourceKind).toBe("candidate_extract");
    expect(filtered.body.data.items[0].threadId).toBe("ct_b");
    expect(filtered.body.data.items[0].outcome).toBe("error");

    for (const [peer, headers] of [
      [undefined, {}],
      [{ id: "pet", principal: { kind: "pet", id: "p1" } }, {}],
      [undefined, { authorization: "Bearer sf_pairing_token_secret" }],
    ] as Array<[WebServerPeerLike | undefined, Record<string, string>]>) {
      const denied = await invokePanel(env.handler, peer, "GET", ROUTE, undefined, headers);
      expect([401, 403]).toContain(denied.status);
      expect(denied.body?.data ?? null).toBeNull();
    }
  });

  it("T26: invalid query → 400; missing store → 404; response whitelist (no owner_id/text); no-store; no POST write", async () => {
    const env = openRouteEnv();
    expect(env.audit.record(validEntry({ threadId: "ct_t26" })).ok).toBe(true);
    for (const query of ["limit=0", "limit=201", "limit=abc", "sourceKind=nope", "outcome=success", "threadId=bad%20id"]) {
      const bad = await invokePanel(env.handler, OWNER_PEER, "GET", `${ROUTE}?${query}`);
      expect(bad.status).toBe(400);
    }
    const good = await invokePanel(env.handler, OWNER_PEER, "GET", ROUTE);
    expect(good.status).toBe(200);
    expect(Object.keys(good.body.data.items[0]).sort()).toEqual([
      "cacheReadTokens", "cacheWriteTokens", "callId", "durationMs", "errorCode", "finishKind",
      "finishedAt", "inputTokens", "model", "outcome", "outputTokens", "provider", "reasoningTokens",
      "sourceId", "sourceKind", "startedAt", "threadId",
    ]);
    expect(JSON.stringify(good.body)).not.toContain("owner_id");
    expect(JSON.stringify(good.body)).not.toContain("ownerId");
    expect(good.headers["cache-control"]).toBe("no-store");
    expect(good.headers["x-content-type-options"]).toBe("nosniff");

    const write = await invokePanel(env.handler, OWNER_PEER, "POST", ROUTE, {});
    expect(write.status).not.toBe(200);
    expect(env.audit.count()).toBe(1);

    const noStoreHandler = createPanelRequestHandler({
      prefix: DEFAULT_PANEL_API_PREFIX, engine: {} as never, outbox: {} as never,
      home: new HomeService(env.companion, {} as never), allowUnauthenticatedLocalOwner: false,
    } as never);
    const missing = await invokePanel(noStoreHandler, OWNER_PEER, "GET", ROUTE);
    expect(missing.status).toBe(404);
  });

  it("T27: host wiring — V2 disabled has no store; enabled constructs a read-only store and one summary call writes 1 row; main chat 0 rows", async () => {
    const offDir = tempDir("off");
    const offFake = fakeHostLlm();
    const offHandle = applyForTest(hostContext(offFake.llm).ctx as never, {
      dataDir: offDir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
    });
    try {
      expect(offHandle.companionModelCallAuditStore).toBeUndefined();
    } finally {
      await offHandle.disposeAsync();
    }

    const onDir = tempDir("on");
    writeFileSync(join(onDir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    const onFake = fakeHostLlm();
    const onHandle: SuperfishRuntimeHandle = applyForTest(hostContext(onFake.llm).ctx as never, {
      dataDir: onDir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
    });
    try {
      expect(onHandle.companionModelCallAuditStore).toBeDefined();
      expect(onHandle.companionModelCallAuditStore!.count()).toBe(0);
      const ask = await invokePanel(onHandle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", {
        requestId: "mca-host-ask-1", text: "你好",
      });
      expect(ask.status).toBe(200);
      expect(onHandle.companionModelCallAuditStore!.count()).toBe(0);
      const db = new DatabaseSync(join(onDir, "control.sqlite"));
      let threadId: string;
      try { threadId = String((db.prepare("SELECT id FROM sf_companion_threads LIMIT 1").get() as { id: string }).id); }
      finally { db.close(); }
      const summary = await onHandle.companionThreadSummaryService!.summarizeThread(threadId);
      expect(summary.ok).toBe(true);
      expect(onHandle.companionModelCallAuditStore!.count()).toBe(1);
      expect(onHandle.companionModelCallAuditStore!.list()[0]!.sourceKind).toBe("summary_manual");
      expect(onHandle.companionModelCallAuditStore!.list()[0]!.threadId).toBe(threadId);
      const src = readFileSync(join(process.cwd(), "src/host/index.ts"), "utf8");
      expect((src.match(/modelCallAudit: modelCallAuditStore/g) ?? []).length).toBe(3);
    } finally {
      await onHandle.disposeAsync();
    }
  });

  it("T28: regression — a main-chat ask leaves sf_companion_model_runs count unchanged and model_call_audit stays 0 (no double count)", async () => {
    const dir = tempDir("t28");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    const fake = fakeHostLlm();
    const handle = applyForTest(hostContext(fake.llm).ctx as never, {
      dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
    });
    try {
      const before = new DatabaseSync(join(dir, "control.sqlite"));
      let beforeRuns: number;
      try { beforeRuns = countInDb(before, "sf_companion_model_runs"); } finally { before.close(); }
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", {
        requestId: "mca-t28-ask-1", text: "主聊天回归问题",
      });
      expect(res.status).toBe(200);
      const after = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(countInDb(after, "sf_companion_model_runs")).toBe(beforeRuns);
        expect(countInDb(after, "sf_companion_model_call_audit")).toBe(0);
      } finally { after.close(); }
    } finally {
      await handle.disposeAsync();
    }
  });
});
