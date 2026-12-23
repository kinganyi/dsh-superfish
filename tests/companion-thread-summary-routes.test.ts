/**
 * Phase 2 P2 manual thread-summary routes + host wiring tests.
 *
 * Everything runs against real temporary SQLite stores and a fake DSH LLM runtime; no real
 * provider, network, production config or other agent's data is touched.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  COMPANION_THREAD_SUMMARY_HISTORY_PAGE,
  CompanionThreadSummaryService,
  companionThreadSummaryErrorMessage,
} from "../src/app/companion-thread-summary-service.ts";
import { createCompanionThreadSummaryGenerator } from "../src/app/companion-thread-summary-generator.ts";
import type {
  DshLlmGenerateOptions,
  DshLlmRuntimeLike,
  DshLlmStreamChunk,
} from "../src/app/llm-runtime-helper.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
} from "../src/host/panel-routes.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import type { RouteContext, WebServerPeerLike } from "../src/host/route-helpers.ts";
import { tryHandleCompanionThreadSummaryRoutes } from "../src/host/routes/companion-thread-summary-routes.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

const OWNER = "owner";
const P = "/superfish/api/companion/thread-summary";
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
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

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-summary-routes-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

interface Behavior {
  readonly chunks?: readonly DshLlmStreamChunk[];
  readonly hang?: boolean;
  readonly error?: Error;
}

function stopText(text: string): Behavior {
  return {
    chunks: [
      { type: "text-delta", delta: text },
      { type: "finish", reason: { kind: "stop" } },
    ],
  };
}

function panelFor(service: CompanionThreadSummaryService | undefined, allowLocal = false): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    ...(service ? { companionThreadSummaryService: service } : {}),
    allowUnauthenticatedLocalOwner: allowLocal,
  } as never);
}

interface Fixture {
  readonly dir: string;
  readonly db: SqlDatabase;
  readonly companion: CompanionStore;
  readonly summaryStore: CompanionThreadSummaryStore;
  readonly service: CompanionThreadSummaryService;
  readonly handler: PanelRequestHandler;
  readonly calls: DshLlmGenerateOptions[];
  readonly addTurn: (threadId?: string, user?: string, assistant?: string) => { readonly threadId: string; readonly userId: string; readonly assistantId: string };
  readonly addMessage: (threadId: string, role: "user" | "assistant", text: string) => void;
  readonly summaryCount: (threadId?: string) => number;
  readonly setBehavior: (next: Behavior) => void;
  readonly setSelection: (next: { readonly provider: string; readonly model: string } | null) => void;
}

function openFixture(options: {
  readonly withService?: boolean;
  readonly maxInputMessages?: number;
  readonly selection?: { readonly provider: string; readonly model: string } | null;
  readonly initialBehavior?: Behavior;
} = {}): Fixture {
  const dir = tempDir("svc");
  const db = openSqlite(join(dir, "control.sqlite"));
  cleanups.push(() => db.close());
  const companion = new CompanionStore(db);
  companion.configure({ modelRef: "", allowContext: true, quiet: false });
  const summaryStore = new CompanionThreadSummaryStore(db, { ownerId: OWNER });
  let behavior: Behavior = options.initialBehavior ?? stopText("  摘要正文  ");
  let selection = options.selection === undefined
    ? { provider: "route-a", model: "model-a" } as { readonly provider: string; readonly model: string } | null
    : options.selection;
  const calls: DshLlmGenerateOptions[] = [];
  const llm: DshLlmRuntimeLike = {
    stream(args) {
      calls.push(args);
      const current = behavior;
      return (async function* () {
        if (current.error) throw current.error;
        if (current.hang) {
          await new Promise<never>((_resolve, reject) => {
            const fail = () => reject(new Error("provider-secret-abort-token"));
            if (args.signal?.aborted) fail();
            else args.signal?.addEventListener("abort", fail, { once: true });
          });
          return;
        }
        for (const chunk of current.chunks ?? []) yield chunk;
      })();
    },
  };
  const service = new CompanionThreadSummaryService({
    summaryStore,
    companionStore: companion,
    generate: createCompanionThreadSummaryGenerator({
      llm,
      agentDefaultModel: { currentSelection: () => selection },
    }),
    ...(options.maxInputMessages !== undefined ? { maxInputMessages: options.maxInputMessages } : {}),
  });
  let counter = 0;
  const addTurn = (threadId?: string, user = "问题", assistant = "答复") => {
    counter += 1;
    const history = threadId ? companion.messagesWithSeq(threadId) : [];
    const turn = companion.commitTurn({
      requestId: `route-int-${counter}`,
      text: user,
      reply: { text: assistant, model: "route-a/model-a", sources: [] },
      ...(threadId ? { threadId, previousId: history.at(-1)!.id } : {}),
    });
    return { threadId: turn.thread.id, userId: turn.user.id, assistantId: turn.assistant.id };
  };
  const addMessage = (threadId: string, role: "user" | "assistant", text: string) => {
    counter += 1;
    db.prepare(`
      INSERT INTO sf_companion_messages(id, thread_id, request_id, request_hash, role, text, created_at, details)
      VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)
    `).run(`cm_route_msg_${counter}`, threadId, `route-req-${counter}`, role, text, new Date().toISOString());
  };
  const summaryCount = (threadId?: string): number => {
    const row = threadId
      ? db.prepare("SELECT COUNT(*) AS n FROM sf_companion_thread_summaries WHERE thread_id=?").get(threadId)
      : db.prepare("SELECT COUNT(*) AS n FROM sf_companion_thread_summaries").get();
    return Number(row?.n ?? 0);
  };
  return {
    dir, db, companion, summaryStore, service,
    handler: panelFor(options.withService === false ? undefined : service),
    calls, addTurn, addMessage, summaryCount,
    setBehavior(next: Behavior) { behavior = next; },
    setSelection(next: { readonly provider: string; readonly model: string } | null) { selection = next; },
  };
}

interface PanelResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
  text: string;
  ended: boolean;
}

interface PanelExchange {
  readonly promise: Promise<PanelResponse>;
  readonly response: PanelResponse;
  readonly closeClient: () => void;
}

function startPanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): PanelExchange {
  const response: PanelResponse = { status: 0, headers: {}, body: null, text: "", ended: false };
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const req = {
    method, url, headers: { ...extraHeaders },
    ...(body !== undefined ? { body } : {}),
  } as never;
  const res: any = {
    destroyed: false,
    writableEnded: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      response.status = status;
      response.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
      return this;
    },
    setHeader(key: string, value: unknown) {
      response.headers[key.toLowerCase()] = String(value);
    },
    end(payload: unknown) {
      response.ended = true;
      res.writableEnded = true;
      response.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { response.body = JSON.parse(response.text); } catch { response.body = null; }
      return this;
    },
    on(event: string, listener: (...args: any[]) => void) {
      let set = listeners.get(event);
      if (!set) { set = new Set(); listeners.set(event, set); }
      set.add(listener);
      return this;
    },
    once(event: string, listener: (...args: any[]) => void) {
      const wrapped = (...args: any[]) => { res.off(event, wrapped); listener(...args); };
      return res.on(event, wrapped);
    },
    off(event: string, listener: (...args: any[]) => void) {
      listeners.get(event)?.delete(listener);
      return this;
    },
    emit(event: string, ...args: any[]) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(...args);
    },
  };
  const promise = Promise.resolve(handler(req, res, peer)).then(() => response);
  return {
    promise, response,
    closeClient() {
      res.destroyed = true;
      res.emit("close");
    },
  };
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<PanelResponse> {
  return startPanel(handler, peer, method, url, body, extraHeaders).promise;
}

function getSummary(f: Fixture, query: string, peer: WebServerPeerLike | undefined = OWNER_PEER): Promise<PanelResponse> {
  return invokePanel(f.handler, peer, "GET", `${P}${query}`);
}

function refresh(f: Fixture, body: unknown, peer: WebServerPeerLike | undefined = OWNER_PEER, headers: Record<string, string> = {}): Promise<PanelResponse> {
  return invokePanel(f.handler, peer, "POST", `${P}/refresh`, body, headers);
}

function expectNoStore(res: PanelResponse): void {
  expect(res.headers["cache-control"]).toContain("no-store");
  expect(res.headers["x-content-type-options"]).toBe("nosniff");
}

const VIEW_KEYS = [
  "id", "threadId", "version", "coveredStartSeq", "coveredEndSeq", "sourceMessageIds",
  "text", "status", "generationKind", "modelRunId", "createdAt", "activatedAt", "retiredAt", "staleReason",
].sort();

// ── GET snapshot ─────────────────────────────────────────────────────────────────────────────
describe("GET /companion/thread-summary — owner snapshot, stale state and pagination", () => {
  it("R01: fresh owner GET on an existing thread returns empty active/current/history with limits, no-store/nosniff and no ownerId", async () => {
    const f = openFixture();
    const { threadId } = f.addTurn();
    const res = await getSummary(f, `?threadId=${threadId}`);
    expect(res.status).toBe(200);
    expectNoStore(res);
    expect(res.body.ok).toBe(true);
    expect(res.body.data).toEqual({
      threadId,
      active: null,
      staleReason: null,
      current: null,
      history: { items: [], limit: COMPANION_THREAD_SUMMARY_HISTORY_PAGE.defaultLimit, offset: 0, hasMore: false },
      limits: { textMaxChars: 4000, maxSourceMessages: 200, historyDefaultLimit: 10, historyMaxLimit: 20 },
    });
    expect(res.text).not.toContain("ownerId");
    expect(res.text).not.toContain("owner_id");
    expect(f.calls).toHaveLength(0);
  });

  it("R02: refresh generates an active summary; GET exposes only safe fields, source ids and timestamps", async () => {
    const f = openFixture();
    const { threadId } = f.addTurn();
    const points = f.companion.messagesWithSeq(threadId);
    const created = await refresh(f, { threadId });
    expect(created.status).toBe(200);
    expectNoStore(created);
    expect(created.body.data.generated).toBe(true);
    expect(created.body.data.summary.text).toBe("摘要正文");
    expect(created.body.data.summary.version).toBe(1);
    expect(f.calls).toHaveLength(1);

    const res = await getSummary(f, `?threadId=${threadId}`);
    expect(res.status).toBe(200);
    const snap = res.body.data;
    expect(snap.active).toEqual(snap.current);
    expect(snap.staleReason).toBeNull();
    expect(snap.active).toMatchObject({
      threadId, version: 1, status: "active", modelRunId: null, staleReason: null,
      coveredStartSeq: points[0]!.seq, coveredEndSeq: points[points.length - 1]!.seq,
      sourceMessageIds: points.map((p) => p.id), text: "摘要正文",
      generationKind: "trusted_model_summary", retiredAt: null,
    });
    expect(Object.keys(snap.active).sort()).toEqual(VIEW_KEYS);
    expect(snap.active.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(snap.history.items).toHaveLength(1);
    expect(snap.history.items[0]).toEqual(snap.active);
    expect(res.text).not.toContain("ownerId");
    expect(res.text).not.toContain("owner_id");
    expect(res.text).not.toContain("generation_kind");
  });

  it("R03: after the thread advances, GET reports active=null with staleReason and current/status stale; a manual refresh rolls forward to version 2", async () => {
    const f = openFixture();
    const { threadId } = f.addTurn("", "第一问", "第一答");
    expect((await refresh(f, { threadId })).status).toBe(200);
    f.addTurn(threadId, "第二问", "第二答");

    const stale = await getSummary(f, `?threadId=${threadId}`);
    expect(stale.status).toBe(200);
    expect(stale.body.data.active).toBeNull();
    expect(stale.body.data.staleReason).toBe("thread_advanced");
    expect(stale.body.data.current).toMatchObject({
      version: 1, status: "stale", staleReason: "thread_advanced", text: "摘要正文",
    });
    expect(stale.body.data.history.items).toHaveLength(1);
    expect(stale.body.data.history.items[0]).toEqual(stale.body.data.current);
    expect(f.calls).toHaveLength(1);

    const rerolled = await refresh(f, { threadId });
    expect(rerolled.status).toBe(200);
    expect(rerolled.body.data.generated).toBe(true);
    expect(rerolled.body.data.summary.version).toBe(2);
    expect(f.calls).toHaveLength(2);
    const pts = f.companion.messagesWithSeq(threadId);
    expect(rerolled.body.data.summary.coveredEndSeq).toBe(pts[pts.length - 1]!.seq);

    const fresh = await getSummary(f, `?threadId=${threadId}`);
    expect(fresh.body.data.active.version).toBe(2);
    expect(fresh.body.data.staleReason).toBeNull();
    expect(fresh.body.data.history.items.map((s: any) => [s.version, s.status]))
      .toEqual([[2, "active"], [1, "stale"]]);
  });

  it("R04: history pagination is newest-first and strict over limit/offset; current always stays the latest row", async () => {
    const f = openFixture();
    const { threadId } = f.addTurn();
    for (const text of ["第一版摘要", "第二版摘要", "第三版摘要"]) {
      f.setBehavior(stopText(text));
      const res = await refresh(f, { threadId, force: true });
      expect(res.status).toBe(200);
      expect(res.body.data.summary.text).toBe(text);
    }
    const page0 = await getSummary(f, `?threadId=${threadId}&limit=1&offset=0`);
    expect(page0.status).toBe(200);
    expect(page0.body.data.history).toMatchObject({ limit: 1, offset: 0, hasMore: true });
    expect(page0.body.data.history.items.map((s: any) => s.version)).toEqual([3]);
    expect(page0.body.data.current.version).toBe(3);
    expect(page0.body.data.active.version).toBe(3);

    const page1 = await getSummary(f, `?threadId=${threadId}&limit=1&offset=1`);
    expect(page1.body.data.history.items.map((s: any) => [s.version, s.status])).toEqual([[2, "retired"]]);
    expect(page1.body.data.history.hasMore).toBe(true);
    expect(page1.body.data.current.version).toBe(3);
    expect(page1.body.data.active.version).toBe(3);

    const page2 = await getSummary(f, `?threadId=${threadId}&limit=1&offset=2`);
    expect(page2.body.data.history.items.map((s: any) => [s.version, s.status])).toEqual([[1, "retired"]]);
    expect(page2.body.data.history.hasMore).toBe(false);

    const beyond = await getSummary(f, `?threadId=${threadId}&limit=1&offset=9`);
    expect(beyond.status).toBe(200);
    expect(beyond.body.data.history.items).toEqual([]);
    expect(beyond.body.data.history.hasMore).toBe(false);

    const max = await getSummary(f, `?threadId=${threadId}&limit=20&offset=0`);
    expect(max.status).toBe(200);
    expect(max.body.data.history.items).toHaveLength(3);
    expect(max.body.data.history.hasMore).toBe(false);
  });

  it("R05: GET rejects missing/unknown/duplicated query keys and out-of-range or non-canonical pagination with 400 SUMMARY_INVALID and zero model calls", async () => {
    const f = openFixture();
    const { threadId } = f.addTurn();
    const badQueries = [
      "", "?threadId=", `?threadId=${threadId}&extra=1`, `?threadId=${threadId}&threadId=${threadId}`,
      `?threadId=${threadId}&limit=0`, `?threadId=${threadId}&limit=21`, `?threadId=${threadId}&limit=01`,
      `?threadId=${threadId}&limit=abc`, `?threadId=${threadId}&limit=1.5`,
      `?threadId=${threadId}&offset=-1`, `?threadId=${threadId}&offset=01`, `?threadId=${threadId}&offset=1.5`,
      `?threadId=${threadId}&limit=1&limit=2`, "?threadId=%20bad", `?threadId=${"x".repeat(129)}`,
    ];
    for (const query of badQueries) {
      const res = await getSummary(f, query);
      expect(res.status, query).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error).toEqual({
        code: "SUMMARY_INVALID", message: companionThreadSummaryErrorMessage("SUMMARY_INVALID"),
      });
      expectNoStore(res);
    }
    expect(f.calls).toHaveLength(0);
    expect(f.summaryCount()).toBe(0);
  });

  it("R06: GET for a valid-format missing thread returns 404 SUMMARY_THREAD_NOT_FOUND with a fixed safe message and no-store", async () => {
    const f = openFixture();
    const res = await getSummary(f, "?threadId=ct_missing_route_thread");
    expect(res.status).toBe(404);
    expectNoStore(res);
    expect(res.body.error).toEqual({
      code: "SUMMARY_THREAD_NOT_FOUND",
      message: companionThreadSummaryErrorMessage("SUMMARY_THREAD_NOT_FOUND"),
    });
    expect(res.text).not.toMatch(/SQLITE|SELECT|ownerId|owner_id/);
    expect(f.calls).toHaveLength(0);
  });
});

// ── POST refresh ─────────────────────────────────────────────────────────────────────────────
describe("POST /companion/thread-summary/refresh — manual-only model generation", () => {
  it("R07: first refresh generates once; identical default refresh is up_to_date without a model call; force regenerates and retires the old active row", async () => {
    const f = openFixture();
    const { threadId } = f.addTurn();
    const first = await refresh(f, { threadId });
    expect(first.status).toBe(200);
    expect(first.body.data.generated).toBe(true);
    expect(first.body.data.reason).toBeUndefined();
    const firstId = first.body.data.summary.id;
    expect(f.calls).toHaveLength(1);

    const second = await refresh(f, { threadId, force: false });
    expect(second.status).toBe(200);
    expect(second.body.data.generated).toBe(false);
    expect(second.body.data.reason).toBe("up_to_date");
    expect(second.body.data.summary.id).toBe(firstId);
    expect(f.calls).toHaveLength(1);

    f.setBehavior(stopText("强制重生成的摘要"));
    const forced = await refresh(f, { threadId, force: true });
    expect(forced.status).toBe(200);
    expect(forced.body.data.generated).toBe(true);
    expect(forced.body.data.summary.version).toBe(2);
    expect(forced.body.data.summary.text).toBe("强制重生成的摘要");
    expect(f.calls).toHaveLength(2);
    expect(f.summaryStore.listHistory(threadId).map((s) => [s.version, s.status]))
      .toEqual([[2, "active"], [1, "retired"]]);
  });

  it("R08: strict body validation rejects unknown fields, bad threadId/force types with 400 SUMMARY_INVALID and zero calls or writes", async () => {
    const f = openFixture();
    const { threadId } = f.addTurn();
    const badBodies: unknown[] = [
      {}, { threadId: 7 }, { threadId: "bad id" }, { threadId: "x".repeat(129) },
      { threadId, force: "true" }, { threadId, force: null }, { threadId, force: 1 },
      { threadId, extra: true }, { threadId, force: true, ownerId: "attacker" },
      { threadId, now: "2099-01-01T00:00:00.000Z" }, { threadId, modelRef: "x/y" },
    ];
    for (const body of badBodies) {
      const res = await refresh(f, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.ok).toBe(false);
      expect(res.body.error.code).toBe("SUMMARY_INVALID");
      expectNoStore(res);
    }
    expect(f.calls).toHaveLength(0);
    expect(f.summaryCount()).toBe(0);
    expect(f.companion.messagesWithSeq(threadId)).toHaveLength(2);
  });

  it("R09: refreshing a missing thread returns 404 SUMMARY_THREAD_NOT_FOUND without model calls or writes", async () => {
    const f = openFixture();
    const res = await refresh(f, { threadId: "ct_missing_refresh_thread" });
    expect(res.status).toBe(404);
    expectNoStore(res);
    expect(res.body.error).toEqual({
      code: "SUMMARY_THREAD_NOT_FOUND",
      message: companionThreadSummaryErrorMessage("SUMMARY_THREAD_NOT_FOUND"),
    });
    expect(f.calls).toHaveLength(0);
    expect(f.summaryCount()).toBe(0);
  });

  it("R10: model unavailable maps to 503 SUMMARY_MODEL_UNAVAILABLE with zero stream calls and no summary written", async () => {
    const f = openFixture({ selection: null });
    const { threadId } = f.addTurn();
    const res = await refresh(f, { threadId });
    expect(res.status).toBe(503);
    expectNoStore(res);
    expect(res.body.error).toEqual({
      code: "SUMMARY_MODEL_UNAVAILABLE",
      message: companionThreadSummaryErrorMessage("SUMMARY_MODEL_UNAVAILABLE"),
    });
    expect(res.text).not.toMatch(/route-a|model-a|SQLITE|owner_id/i);
    expect(f.calls).toHaveLength(0);
    expect(f.summaryCount()).toBe(0);
    const snap = await getSummary(f, `?threadId=${threadId}`);
    expect(snap.body.data.active).toBeNull();
  });

  it("R11: generation failure/invalid output maps to 502 safely and never overwrites the old active summary", async () => {
    const f = openFixture();
    const { threadId } = f.addTurn();
    const v1 = await refresh(f, { threadId });
    expect(v1.status).toBe(200);
    const original = v1.body.data.summary;

    f.setBehavior({
      chunks: [
        { type: "text-delta", delta: "不应覆盖旧版的非完整文本" },
        { type: "finish", reason: { kind: "max-tokens" } },
      ],
    });
    const nonStop = await refresh(f, { threadId, force: true });
    expect(nonStop.status).toBe(502);
    expectNoStore(nonStop);
    expect(nonStop.body.error).toEqual({
      code: "SUMMARY_GENERATION_FAILED",
      message: companionThreadSummaryErrorMessage("SUMMARY_GENERATION_FAILED"),
    });
    expect(nonStop.text).not.toContain("不应覆盖旧版");
    expect(f.summaryStore.getActive(threadId).summary).toEqual(original);
    expect(f.summaryCount()).toBe(1);

    f.setBehavior(stopText("   "));
    const empty = await refresh(f, { threadId, force: true });
    expect(empty.status).toBe(502);
    expect(empty.body.error.code).toBe("SUMMARY_GENERATION_INVALID");
    expect(f.summaryStore.getActive(threadId).summary).toEqual(original);

    f.setBehavior(stopText("字".repeat(4001)));
    const tooLong = await refresh(f, { threadId, force: true });
    expect(tooLong.status).toBe(502);
    expect(tooLong.body.error.code).toBe("SUMMARY_GENERATION_INVALID");
    expect(f.summaryStore.getActive(threadId).summary).toEqual(original);

    f.setBehavior({ error: new Error("provider-secret-token-should-not-leak") });
    const thrown = await refresh(f, { threadId, force: true });
    expect(thrown.status).toBe(502);
    expect(thrown.body.error.code).toBe("SUMMARY_GENERATION_FAILED");
    expect(thrown.text).not.toContain("provider-secret-token");
    expect(f.summaryStore.getActive(threadId).summary).toEqual(original);
    expect(f.summaryStore.listHistory(threadId)).toEqual([original]);
    expect(f.calls).toHaveLength(5);
  });

  it("R12: input over the service char limit returns 400 SUMMARY_INPUT_TOO_LARGE with zero stream calls", async () => {
    const f = openFixture();
    const { threadId } = f.addTurn();
    for (let i = 0; i < 2; i += 1) {
      f.addMessage(threadId, "user", "长".repeat(31_000));
      f.addMessage(threadId, "assistant", "答".repeat(31_000));
    }
    const res = await refresh(f, { threadId });
    expect(res.status).toBe(400);
    expectNoStore(res);
    expect(res.body.error).toEqual({
      code: "SUMMARY_INPUT_TOO_LARGE",
      message: companionThreadSummaryErrorMessage("SUMMARY_INPUT_TOO_LARGE"),
    });
    expect(res.text).not.toContain("长长");
    expect(f.calls).toHaveLength(0);
    expect(f.summaryCount()).toBe(0);
  });

  it("R13: a rollup whose source set would exceed 200 messages returns 409 SUMMARY_SOURCE_LIMIT_EXCEEDED with zero extra stream calls and keeps the existing version", async () => {
    const f = openFixture({ maxInputMessages: 200 });
    const { threadId } = f.addTurn();
    for (let i = 0; i < 99; i += 1) {
      f.addMessage(threadId, "user", `第 ${i + 2} 问`);
      f.addMessage(threadId, "assistant", `第 ${i + 2} 答`);
    }
    expect(f.companion.messagesWithSeq(threadId)).toHaveLength(200);
    const first = await refresh(f, { threadId });
    expect(first.status).toBe(200);
    expect(first.body.data.generated).toBe(true);
    expect(first.body.data.summary.coveredStartSeq).toBe(1);
    expect(first.body.data.summary.coveredEndSeq).toBe(200);
    expect(f.calls).toHaveLength(1);

    f.addMessage(threadId, "user", "第 201 问");
    f.addMessage(threadId, "assistant", "第 201 答");
    const overflow = await refresh(f, { threadId });
    expect(overflow.status).toBe(409);
    expectNoStore(overflow);
    expect(overflow.body.error).toEqual({
      code: "SUMMARY_SOURCE_LIMIT_EXCEEDED",
      message: companionThreadSummaryErrorMessage("SUMMARY_SOURCE_LIMIT_EXCEEDED"),
    });
    expect(f.calls).toHaveLength(1);
    expect(f.summaryCount()).toBe(1);
    const snap = await getSummary(f, `?threadId=${threadId}`);
    expect(snap.body.data.active).toBeNull();
    expect(snap.body.data.staleReason).toBe("thread_advanced");
    expect(snap.body.data.current.version).toBe(1);
  });
});

// ── auth / disabled / lifecycle ──────────────────────────────────────────────────────────────
describe("owner gate, disabled runtime, route fallthrough and client disconnect", () => {
  it("R14: pet/guest/missing peer and pairing-style bearer tokens are denied 403 OWNER_REQUIRED before any read/write or model call", async () => {
    const f = openFixture();
    const { threadId } = f.addTurn();
    const tries: Array<{ peer: WebServerPeerLike | undefined; method: string; url: string; body?: unknown; hdr?: Record<string, string> }> = [
      { peer: PET_PEER, method: "GET", url: `${P}?threadId=${threadId}` },
      { peer: PET_PEER, method: "POST", url: `${P}/refresh`, body: { threadId } },
      { peer: undefined, method: "GET", url: `${P}?threadId=${threadId}`, hdr: { authorization: "Bearer sf_pairing_or_pet_long_lived_token" } },
      { peer: undefined, method: "POST", url: `${P}/refresh`, body: { threadId }, hdr: { authorization: "Bearer sf_pet_token" } },
      { peer: { id: "unknown-peer" }, method: "GET", url: `${P}?threadId=${threadId}` },
      { peer: { id: "guest", principal: { kind: "guest", id: "g" } }, method: "POST", url: `${P}/refresh`, body: { threadId } },
    ];
    for (const t of tries) {
      const res = await invokePanel(f.handler, t.peer, t.method, t.url, t.body, t.hdr ?? {});
      expect(res.status, `${t.method} ${t.url}`).toBe(403);
      expect(res.body).toMatchObject({ ok: false, error: { code: "OWNER_REQUIRED" } });
      expectNoStore(res);
      expect(res.text).not.toContain("sf_pairing_or_pet");
      expect(res.text).not.toContain("sf_pet_token");
    }
    expect(f.calls).toHaveLength(0);
    expect(f.summaryCount()).toBe(0);
    expect(f.companion.messagesWithSeq(threadId)).toHaveLength(2);
  });

  it("R15: without the enabled service, owner GET/POST get 404 COMPANION_THREAD_SUMMARY_DISABLED; pet is still 403", async () => {
    const disabled = panelFor(undefined, false);
    const get = await invokePanel(disabled, OWNER_PEER, "GET", `${P}?threadId=ct_any_thread`);
    expect(get.status).toBe(404);
    expectNoStore(get);
    expect(get.body).toEqual({
      ok: false, data: null,
      error: {
        code: "COMPANION_THREAD_SUMMARY_DISABLED",
        message: companionThreadSummaryErrorMessage("COMPANION_THREAD_SUMMARY_DISABLED"),
      },
      meta: expect.any(Object),
    });
    const post = await invokePanel(disabled, OWNER_PEER, "POST", `${P}/refresh`, { threadId: "ct_any_thread" });
    expect(post.status).toBe(404);
    expect(post.body.error.code).toBe("COMPANION_THREAD_SUMMARY_DISABLED");
    const pet = await invokePanel(disabled, PET_PEER, "GET", `${P}?threadId=ct_any_thread`);
    expect(pet.status).toBe(403);
    expect(pet.body.error.code).toBe("OWNER_REQUIRED");
  });

  it("R16: unknown subpaths and methods fall through without claiming or writing; owner GET on /refresh is not a route", async () => {
    const f = openFixture();
    const { threadId } = f.addTurn();
    const calls: Array<[string, string, unknown?]> = [
      ["POST", `${P}/unknown`, { threadId }],
      ["POST", `${P}`, { threadId }],
      ["POST", `${P}/refresh/extra`, { threadId }],
      ["DELETE", `${P}?threadId=${threadId}`, undefined],
      ["PUT", `${P}/refresh`, { threadId }],
    ];
    for (const [method, url, body] of calls) {
      const res = await invokePanel(f.handler, OWNER_PEER, method, url, body);
      // Later domain routes (e.g. legacy home routes) may claim unknown companion paths and
      // answer 503 with no home service; the summary module itself must not claim them.
      expect(res.status, `${method} ${url}`).not.toBe(200);
      expect(res.body.error.code).not.toMatch(/THREAD_SUMMARY|SUMMARY_/);
    }
    const getRefresh = await getSummary(f, `/refresh?threadId=${threadId}`);
    expect(getRefresh.status).not.toBe(200);
    expect(getRefresh.body.error.code).not.toMatch(/THREAD_SUMMARY|SUMMARY_/);

    // Direct route-module check: unclaimed paths/methods return false without sending a reply.
    let replies = 0;
    const routeCtx = (method: string, subpath: string): RouteContext => ({
      method, subpath, seg: subpath.split("/").filter(Boolean), sp: new URLSearchParams(),
      isOwner: true, deps: { companionThreadSummaryService: f.service }, req: {}, res: { destroyed: false },
      sendJson: () => { replies += 1; },
      requireOwner: () => true,
      denyOwnerRequired: () => { replies += 1; },
      readJsonBodyOrReply: async () => ({ body: {}, rawText: "{}" }),
    } as unknown as RouteContext);
    for (const [method, subpath] of [
      ["POST", "/companion/thread-summary/unknown"],
      ["POST", "/companion/thread-summary"],
      ["GET", "/companion/thread-summary/refresh"],
      ["DELETE", "/companion/thread-summary"],
      ["GET", "/companion/other"],
    ] as const) {
      expect(await tryHandleCompanionThreadSummaryRoutes(routeCtx(method, subpath)), `${method} ${subpath}`).toBe(false);
    }
    expect(replies).toBe(0);
    expect(f.calls).toHaveLength(0);
    expect(f.summaryCount()).toBe(0);
  });

  it("R17: client disconnect during refresh aborts the provider stream, never writes a summary and never sends a fake completion; a later explicit refresh still works", async () => {
    const f = openFixture({ initialBehavior: { hang: true } });
    const { threadId } = f.addTurn();
    const exchange = startPanel(f.handler, OWNER_PEER, "POST", `${P}/refresh`, { threadId });
    const deadline = Date.now() + 2_000;
    while (f.calls.length < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(f.calls).toHaveLength(1);
    exchange.closeClient();
    const response = await exchange.promise;
    expect(f.calls[0]!.signal?.aborted).toBe(true);
    expect(response.ended).toBe(false);
    expect(response.status).toBe(0);
    expect(response.text).toBe("");
    expect(f.summaryCount()).toBe(0);
    expect(f.summaryStore.listHistory(threadId)).toEqual([]);

    f.setBehavior(stopText("断连后重新手动生成的摘要"));
    const retry = await refresh(f, { threadId });
    expect(retry.status).toBe(200);
    expect(retry.body.data.generated).toBe(true);
    expect(retry.body.data.summary.text).toBe("断连后重新手动生成的摘要");
    expect(f.calls).toHaveLength(2);
    expect(f.summaryCount()).toBe(1);
  });
});

// ── host wiring (default off / explicit opt-in, real temporary dataDir) ─────────────────────
function hostContextStub() {
  return {
    on(): () => void { return () => {}; },
    get(): unknown { return undefined; },
    logger: { info(): void {}, warn(): void {}, error(): void {} },
    llm: { async *stream(): AsyncIterable<unknown> {} },
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
  };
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
      windowSource: "host-summary-route-test-window",
    },
    attempt: false,
  };
}

function countInDb(db: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  const row = db.prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

function insertHostThread(dir: string, threadId: string, texts: readonly string[]): void {
  const db = new DatabaseSync(join(dir, "control.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000;");
    const now = new Date().toISOString();
    db.prepare("INSERT INTO sf_companion_threads(id,title,created_at,updated_at) VALUES (?,?,?,?)")
      .run(threadId, "主机接线测试对话", now, now);
    texts.forEach((text, index) => {
      db.prepare(`
        INSERT INTO sf_companion_messages(id,thread_id,request_id,request_hash,role,text,created_at,details)
        VALUES (?,?,?,NULL,?,?,?,NULL)
      `).run(
        `cm_${threadId}_${index + 1}`, threadId, `req-${threadId}-${index + 1}`,
        index % 2 === 0 ? "user" : "assistant", text, now,
      );
    });
  } finally {
    db.close();
  }
}

describe("Host wiring — summary service only exists with enabled Companion V2 and only manual refresh invokes it", () => {
  it("R18: default config creates no summary service/store; owner GET/POST get 404 disabled and pet gets 403", async () => {
    const dir = tempDir("host-off");
    const host = hostContextStub();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionThreadSummaryService).toBeUndefined();
      expect(handle.companionThreadSummaries).toBeUndefined();
      const get = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", `${P}?threadId=ct_any_thread`);
      expect(get.status).toBe(404);
      expect(get.body.error.code).toBe("COMPANION_THREAD_SUMMARY_DISABLED");
      const post = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${P}/refresh`, { threadId: "ct_any_thread" });
      expect(post.status).toBe(404);
      expect(post.body.error.code).toBe("COMPANION_THREAD_SUMMARY_DISABLED");
      const pet = await invokePanel(handle.panelHandler, PET_PEER, "POST", `${P}/refresh`, { threadId: "ct_any_thread" });
      expect(pet.status).toBe(403);
      expect(pet.body.error.code).toBe("OWNER_REQUIRED");
      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_thread_summaries")).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });

  it("R19: enabled V2 Host wires the real generator over live llm/agents/defaultModel; manual refresh works, no-op/force behave, and no ModelRun/attempt rows or ownerId leak", async () => {
    const dir = tempDir("host-on");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    const calls: DshLlmGenerateOptions[] = [];
    const summaryTexts = ["  主机摘要一  ", "主机摘要二"];
    const host = hostContextStub();
    (host as any).llm = {
      async *stream(args: DshLlmGenerateOptions) {
        calls.push(args);
        const isSummary = typeof args.system === "string" && args.system.includes("对话摘要整理器");
        const text = isSummary
          ? summaryTexts[Math.min(calls.filter((c) => c.system?.includes("对话摘要整理器")).length - 1, summaryTexts.length - 1)]
          : JSON.stringify({ text: "普通答复" });
        yield { type: "text-delta", delta: text };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionThreadSummaryService).toBeDefined();
      expect(handle.companionThreadSummaries).toBeDefined();
      expect(handle.companionThreadSummaryService).toBeInstanceOf(CompanionThreadSummaryService);

      insertHostThread(dir, "ct_route_host_1", ["主机测试第一问", "主机测试第一答"]);
      expect(calls).toHaveLength(0);
      expect(handle.companionThreadSummaries!.listHistory("ct_route_host_1")).toEqual([]);

      const first = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", `${P}?threadId=ct_route_host_1`);
      expect(first.status).toBe(200);
      expect(first.body.data.active).toBeNull();
      expect(first.body.data.history.items).toEqual([]);
      expect(calls).toHaveLength(0);

      const created = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${P}/refresh`, { threadId: "ct_route_host_1" });
      expect(created.status).toBe(200);
      expect(created.body.data.generated).toBe(true);
      expect(created.body.data.summary).toMatchObject({
        threadId: "ct_route_host_1", version: 1, text: "主机摘要一", status: "active",
      });
      expect(created.body.data.summary.modelRunId).toMatch(/^mca_[0-9A-Z]{26}$/);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ provider: "test", model: "one" });
      expect(calls[0]!.system).toContain("不可信数据");
      const prompt = JSON.parse(calls[0]!.messages[0]!.content[0]!.text);
      expect(prompt.messages.map((m: any) => m.text)).toEqual(["主机测试第一问", "主机测试第一答"]);

      const idem = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${P}/refresh`, { threadId: "ct_route_host_1" });
      expect(idem.status).toBe(200);
      expect(idem.body.data.generated).toBe(false);
      expect(idem.body.data.reason).toBe("up_to_date");
      expect(idem.body.data.summary.id).toBe(created.body.data.summary.id);
      expect(calls).toHaveLength(1);

      const forced = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", `${P}/refresh`, { threadId: "ct_route_host_1", force: true });
      expect(forced.status).toBe(200);
      expect(forced.body.data.generated).toBe(true);
      expect(forced.body.data.summary.version).toBe(2);
      expect(forced.body.data.summary.text).toBe("主机摘要二");
      expect(calls).toHaveLength(2);

      const snap = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", `${P}?threadId=ct_route_host_1`);
      expect(snap.status).toBe(200);
      expectNoStore(snap);
      expect(snap.body.data.active.version).toBe(2);
      expect(snap.body.data.history.items.map((s: any) => [s.version, s.status]))
        .toEqual([[2, "active"], [1, "retired"]]);
      expect(snap.text).not.toContain("ownerId");
      expect(snap.text).not.toContain("owner_id");

      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_thread_summaries WHERE thread_id=?", "ct_route_host_1")).toBe(2);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_thread_summaries WHERE model_run_id IS NOT NULL")).toBe(2);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_model_call_audit")).toBe(2);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_model_runs")).toBe(0);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_attempts")).toBe(0);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_core_memory")).toBe(0);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_self_revisions")).toBe(0);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_records")).toBe(0);
      } finally {
        db.close();
      }
      await handle.disposeAsync();
      handle = undefined;
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });

  it("R20: enabled Host does not auto-summarize an ordinary /companion/ask turn (zero summary rows, no summary-prompt model call)", async () => {
    const dir = tempDir("host-ask");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    const calls: DshLlmGenerateOptions[] = [];
    const host = hostContextStub();
    (host as any).llm = {
      async *stream(args: DshLlmGenerateOptions) {
        calls.push(args);
        yield { type: "text-delta", delta: JSON.stringify({ text: "普通答复。" }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionThreadSummaryService).toBeDefined();
      const ask = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", {
        requestId: "host-summary-no-auto-1", text: "你好，记录一下今天的对话。",
      });
      expect(ask.status).toBe(200);
      expect(ask.body.ok).toBe(true);
      expect(calls.length).toBeGreaterThanOrEqual(1);
      expect(calls.some((c) => typeof c.system === "string" && c.system.includes("对话摘要整理器"))).toBe(false);
      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_thread_summaries")).toBe(0);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_messages")).toBeGreaterThanOrEqual(2);
      } finally {
        db.close();
      }
      await handle.disposeAsync();
      handle = undefined;
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });
});
