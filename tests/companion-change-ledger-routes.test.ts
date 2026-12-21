/**
 * Phase II P2 — owner-gated, read-only `GET /superfish/api/companion/changes` route.
 *
 * Uses the real panel dispatcher with a fake HTTP req/res and the real derived ledger service
 * over fake providers (plus the default unwired case). No database, model, GUI or real session
 * is involved.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CompanionChangeLedgerService,
  type CompanionChangeLedgerDeps,
} from "../src/app/companion-change-ledger-service.ts";
import { sha256Hex } from "../src/domain/hashing.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";

const PATH = "/superfish/api/companion/changes";
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
const MEMBER_PEER: WebServerPeerLike = { id: "member-peer-1", principal: { kind: "member", id: "member-1" } };
const T0 = Date.parse("2026-12-22T00:00:00.000Z");
const EMPTY_CURSOR = `cur_${sha256Hex("").slice(0, 32)}`;

afterEach(() => {
  vi.restoreAllMocks();
});

interface PanelResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  // Tests intentionally inspect the wire shape and JSON text.
  readonly body: any;
  readonly text: string;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  extraHeaders: Record<string, string> = {},
  body?: unknown,
): Promise<PanelResponse> {
  const result = { status: 0, headers: {} as Record<string, string>, body: null as any, text: "" };
  const req = {
    method,
    url,
    headers: { ...extraHeaders },
    ...(body !== undefined ? { body } : {}),
  } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
      return this;
    },
    setHeader(key: string, value: unknown) {
      result.headers[key.toLowerCase()] = String(value);
    },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try {
        result.body = JSON.parse(result.text);
      } catch {
        result.body = null;
      }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function handlerWith(
  ledger: CompanionChangeLedgerService | undefined,
  allowUnauthenticatedLocalOwner = false,
): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    allowUnauthenticatedLocalOwner,
    ...(ledger !== undefined ? { companionChangeLedger: ledger } : {}),
  } as never);
}

function memoryItem(index: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    messageId: `cm_route_${index}`,
    threadId: `ct_route_${index}`,
    threadTitle: "路由测试",
    kind: "memory",
    text: `路由建议 ${index}`,
    createdAt: `2026-12-21T08:00:0${index}.000Z`,
    ...overrides,
  };
}

function routeSources() {
  const memories = Array.from({ length: 5 }, (_, index) => memoryItem(index));
  const alerts = [{
    id: "alert-route-1", key: "k", kind: "waiting_answer", status: "active", priority: 30, revision: 1,
    sessionId: "session-route-1", title: "路由提醒", cwd: "C:\\TOPSECRET_ROUTE_CWD",
    createdAt: 1_766_300_000_000, updatedAt: 1_766_300_000_000,
    questions: [{ question: "TOPSECRET_ROUTE_QUESTION" }], pendingRef: "call-route-1",
  }];
  const attention = [{
    attentionId: "attention_route_1", kind: "alert", targetKind: "human", targetId: "owner",
    sourceKind: "ledger-test", sourceId: "src-route", projectId: null, priority: 100, status: "open",
    deliveryMode: "immediate", reason: "请查看路由提醒", dedupKey: "d", dedupCount: 1, topicKey: "t",
    createdAt: "2026-12-21T08:00:00.000Z", dueAt: null, deliveredAt: null, ackedAt: null,
    expiresAt: null, digestId: null,
  }];
  return { memories, alerts, attention };
}

function countedLedger(overrides: Partial<CompanionChangeLedgerDeps> = {}) {
  const sources = routeSources();
  const calls = { pending: 0, alerts: 0, attention: 0 };
  const ledger = new CompanionChangeLedgerService({
    pendingProposals: () => { calls.pending += 1; return sources.memories as never; },
    sessionAlerts: () => { calls.alerts += 1; return sources.alerts as never; },
    attention: { list: () => { calls.attention += 1; return sources.attention as never; } },
    now: () => T0,
    ...overrides,
  });
  return { ledger, calls, sources };
}

describe("GET /superfish/api/companion/changes — page model and headers", () => {
  it("returns the unified page envelope for the owner and calls each source once", async () => {
    const { ledger, calls } = countedLedger();
    const res = await invokePanel(handlerWith(ledger), OWNER_PEER, "GET", PATH);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.error).toBeNull();
    expect(res.body.meta.ts).toEqual(expect.any(String));
    expect(typeof res.body.meta.durationMs).toBe("number");
    const data = res.body.data;
    expect(Object.keys(data).sort()).toEqual([
      "changes", "cursor", "generatedAt", "hasMore", "limit", "offset", "total", "warnings",
    ]);
    expect(data).toMatchObject({
      generatedAt: new Date(T0).toISOString(), total: 7, limit: 50, offset: 0, hasMore: false, warnings: [],
    });
    expect(data.changes).toHaveLength(7);
    expect(data.cursor).toMatch(/^cur_[0-9a-f]{32}$/);
    expect(data.changes.map((change: any) => change.source).sort()).toEqual([
      "attention", "memory_suggestion", "memory_suggestion", "memory_suggestion",
      "memory_suggestion", "memory_suggestion", "session_alert",
    ]);
    expect(calls).toEqual({ pending: 1, alerts: 1, attention: 1 });
  });

  it("sets no-store, nosniff and JSON content-type headers on success, denial and bad queries", async () => {
    const { ledger } = countedLedger();
    const handler = handlerWith(ledger);
    for (const response of [
      await invokePanel(handler, OWNER_PEER, "GET", PATH),
      await invokePanel(handler, OWNER_PEER, "GET", `${PATH}?limit=abc`),
      await invokePanel(handler, PET_PEER, "GET", PATH),
    ]) {
      expect(response.headers["cache-control"]).toContain("no-store");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["content-type"]).toContain("application/json");
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
  });
});

describe("GET /superfish/api/companion/changes — owner gate", () => {
  it("rejects no-peer, pairing Bearer, cookie, pet and member callers with 403 OWNER_REQUIRED and zero reads", async () => {
    const { ledger, calls } = countedLedger();
    const handler = handlerWith(ledger);
    const attempts = [
      await invokePanel(handler, undefined, "GET", PATH),
      await invokePanel(handler, undefined, "GET", PATH, { authorization: "Bearer sf_pairing_token_must_not_work" }),
      await invokePanel(handler, undefined, "GET", PATH, { cookie: "sf_session=forged" }),
      await invokePanel(handler, PET_PEER, "GET", PATH, { authorization: "Bearer sf_pairing_token_must_not_work" }),
      await invokePanel(handler, MEMBER_PEER, "GET", PATH),
      await invokePanel(handler, undefined, "GET", PATH, { authorization: "Bearer anything", cookie: "x=1" }),
      await invokePanel(handler, PET_PEER, "GET", PATH),
    ];
    for (const res of attempts) {
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ ok: false, data: null, error: { code: "OWNER_REQUIRED" } });
    }
    expect(calls).toEqual({ pending: 0, alerts: 0, attention: 0 });
  });

  it("allows the explicit offline local-owner mode only when the host enabled it", async () => {
    const { ledger, calls } = countedLedger();
    const denied = await invokePanel(handlerWith(ledger, false), undefined, "GET", PATH);
    expect(denied.status).toBe(403);
    expect(calls).toEqual({ pending: 0, alerts: 0, attention: 0 });
    const allowed = await invokePanel(handlerWith(ledger, true), undefined, "GET", PATH);
    expect(allowed.status).toBe(200);
    expect(allowed.body.data.total).toBe(7);
    expect(calls).toEqual({ pending: 1, alerts: 1, attention: 1 });
  });
});

describe("GET /superfish/api/companion/changes — strict query handling", () => {
  it("rejects malformed, duplicate, unknown and since-style query parameters with 400 and zero reads", async () => {
    const invalidQueries = [
      "limit=abc", "limit=1.5", "limit=-1", "limit=", "limit=10000", "limit=1&limit=2",
      "offset=-1", "offset=abc", "offset=", "offset=1&offset=2", "offset=99999999999999999",
      "offset=9007199254740992", "limit=", "since=cur_abc", "cursor=cur_abc", "status=open",
      "limit=1&since=cur_abc", "LIMIT=5", "limit=%2B1", "limit=1%20", "limit=0001",
    ];
    const { ledger, calls } = countedLedger();
    const handler = handlerWith(ledger);
    for (const query of invalidQueries) {
      const res = await invokePanel(handler, OWNER_PEER, "GET", `${PATH}?${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.ok, query).toBe(false);
      expect(res.body.data, query).toBeNull();
      expect(res.body.error.code, query).toBe("INVALID_QUERY");
    }
    expect(calls).toEqual({ pending: 0, alerts: 0, attention: 0 });
  });

  it("applies limit/offset, clamps numeric limit to 1..100, and keeps the same full-snapshot cursor on every page", async () => {
    const { ledger, calls } = countedLedger();
    const handler = handlerWith(ledger);
    const full = await invokePanel(handler, OWNER_PEER, "GET", PATH);
    expect(full.status).toBe(200);
    const fullIds = full.body.data.changes.map((change: any) => change.changeId);

    const page = await invokePanel(handler, OWNER_PEER, "GET", `${PATH}?limit=2&offset=1`);
    expect(page.status).toBe(200);
    expect(page.body.data).toMatchObject({ total: 7, limit: 2, offset: 1, hasMore: true });
    expect(page.body.data.changes).toHaveLength(2);
    expect(page.body.data.changes.map((change: any) => change.changeId)).toEqual(fullIds.slice(1, 3));
    expect(page.body.data.cursor).toBe(full.body.data.cursor);

    const clampedHigh = await invokePanel(handler, OWNER_PEER, "GET", `${PATH}?limit=999`);
    expect(clampedHigh.body.data).toMatchObject({ limit: 100, offset: 0, total: 7, hasMore: false });
    expect(clampedHigh.body.data.changes).toHaveLength(7);
    expect(clampedHigh.body.data.cursor).toBe(full.body.data.cursor);

    const clampedLow = await invokePanel(handler, OWNER_PEER, "GET", `${PATH}?limit=0`);
    expect(clampedLow.body.data).toMatchObject({ limit: 1, offset: 0, total: 7, hasMore: true });
    expect(clampedLow.body.data.changes).toHaveLength(1);
    expect(clampedLow.body.data.cursor).toBe(full.body.data.cursor);

    const tail = await invokePanel(handler, OWNER_PEER, "GET", `${PATH}?limit=10&offset=6`);
    expect(tail.body.data).toMatchObject({ total: 7, limit: 10, offset: 6, hasMore: false });
    expect(tail.body.data.changes).toHaveLength(1);

    const beyond = await invokePanel(handler, OWNER_PEER, "GET", `${PATH}?offset=100`);
    expect(beyond.body.data).toMatchObject({ total: 7, limit: 50, offset: 100, hasMore: false });
    expect(beyond.body.data.changes).toEqual([]);
    expect(beyond.body.data.cursor).toBe(full.body.data.cursor);
    expect(calls).toEqual({ pending: 6, alerts: 6, attention: 6 });
  });
});

describe("GET /superfish/api/companion/changes — empty, failure and non-GET behavior", () => {
  it("answers an owner-only empty page with the stable empty cursor when the service is unwired or has no sources", async () => {
    for (const ledger of [undefined, new CompanionChangeLedgerService()]) {
      const handler = handlerWith(ledger);
      const res = await invokePanel(handler, OWNER_PEER, "GET", PATH);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        cursor: EMPTY_CURSOR, changes: [], total: 0, limit: 50, offset: 0, hasMore: false, warnings: [],
      });
      expect(res.body.data.changes).toEqual([]);
      const paged = await invokePanel(handler, OWNER_PEER, "GET", `${PATH}?limit=5&offset=2`);
      expect(paged.status).toBe(200);
      expect(paged.body.data).toMatchObject({
        cursor: EMPTY_CURSOR, changes: [], total: 0, limit: 5, offset: 2, hasMore: false, warnings: [],
      });
      const denied = await invokePanel(handler, PET_PEER, "GET", PATH);
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe("OWNER_REQUIRED");
    }
  });

  it("maps a throwing ledger service to 503 with a fixed message and no leaked exception text", async () => {
    let listCalls = 0;
    const broken = {
      list() {
        listCalls += 1;
        throw new Error("TOPSECRET_BROKEN_LEDGER_DETAIL sk-abcdefghijklmnop");
      },
    };
    const handler = handlerWith(broken as never);
    const denied = await invokePanel(handler, PET_PEER, "GET", PATH);
    expect(denied.status).toBe(403);
    expect(listCalls).toBe(0);
    const res = await invokePanel(handler, OWNER_PEER, "GET", PATH);
    expect(res.status).toBe(503);
    expect(res.body.ok).toBe(false);
    expect(res.body.data).toBeNull();
    expect(res.body.error).toEqual({
      code: "CHANGES_UNAVAILABLE",
      message: "变更账本暂时无法读取，请稍后再试。",
    });
    expect(res.text).not.toContain("TOPSECRET_BROKEN_LEDGER_DETAIL");
    expect(res.text).not.toContain("sk-abcdefghijklmnop");
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(listCalls).toBe(1);
  });

  it("does not expose write behavior on other methods: owner non-GET is rejected, pet POST is 403, zero reads", async () => {
    const { ledger, calls, sources } = countedLedger();
    const handler = handlerWith(ledger);
    const before = JSON.stringify(sources);
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const res = await invokePanel(handler, OWNER_PEER, method, PATH, {}, { ack: true });
      // The ledger route itself returns false for non-GET. With no HomeService wired, the
      // pre-existing /companion/* home route answers 503 to owner writes; either way it is
      // rejected (never 2xx) and nothing here reads or writes.
      expect(res.status, method).toBeGreaterThanOrEqual(400);
      expect(res.body.ok, method).toBe(false);
      expect(res.body.error?.code, method).not.toBe("CHANGES_UNAVAILABLE");
    }
    const petPost = await invokePanel(handler, PET_PEER, "POST", PATH, {}, { ack: true });
    expect(petPost.status).toBe(403);
    expect(petPost.body.error.code).toBe("OWNER_REQUIRED");
    expect(calls).toEqual({ pending: 0, alerts: 0, attention: 0 });
    expect(JSON.stringify(sources)).toBe(before);
    const ownerGet = await invokePanel(handler, OWNER_PEER, "GET", PATH);
    expect(ownerGet.status).toBe(200);
    expect(calls).toEqual({ pending: 1, alerts: 1, attention: 1 });
    expect(JSON.stringify(sources)).toBe(before);
  });

  it("never leaks sensitive source fields or non-whitelist keys on the wire", async () => {
    const sensitiveMemory = memoryItem(1, {
      text: "请记下 sk-abcdefghijklmnop 与 C:\\secret\\plan.txt",
    });
    const sensitiveAlert = {
      id: "alert-sensitive", key: "TOPSECRET_KEY", kind: "waiting_approval", status: "active", priority: 10,
      revision: 2, sessionId: "session-sensitive", title: "等待审批", cwd: "C:\\TOPSECRET_CWD",
      createdAt: 1_766_300_000_000, updatedAt: 1_766_300_001_000,
      toolName: "TOPSECRET_TOOL_NAME", reason: "TOPSECRET_REASON", pendingRef: "TOPSECRET_PENDING_REF",
    };
    const sensitiveAttention = routeSources().attention[0]!;
    const ledger = new CompanionChangeLedgerService({
      pendingProposals: () => [sensitiveMemory] as never,
      sessionAlerts: () => [sensitiveAlert] as never,
      attention: { list: () => [{ ...sensitiveAttention, reason: "请处理 C:\\secret\\attention.txt sk-abcdefghijklmnop" }] as never },
      now: () => T0,
    });
    const res = await invokePanel(handlerWith(ledger), OWNER_PEER, "GET", PATH);
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(3);
    const wire = JSON.stringify(res.body.data.changes);
    for (const marker of [
      "TOPSECRET_KEY", "TOPSECRET_CWD", "TOPSECRET_TOOL_NAME", "TOPSECRET_REASON",
      "TOPSECRET_PENDING_REF", "sk-abcdefghijklmnop", "C:\\secret",
      "\"cwd\"", "\"questions\"", "\"error\"", "\"toolName\"", "\"reason\"", "\"sessionId\"",
      "\"status\"", "\"pendingRef\"", "\"ownerId\"", "\"token\"",
    ]) {
      expect(wire).not.toContain(marker);
    }
    for (const change of res.body.data.changes) {
      expect(Object.keys(change).sort()).toEqual(expect.arrayContaining([
        "changeId", "source", "sourceId", "kind", "title", "priority", "decisionRequired",
        "visibility", "createdAt", "updatedAt", "revision", "openIntent",
      ]));
      expect(change.visibility).toBe("owner");
      expect(change.openIntent === null || ["open_thread", "open_session"].includes(change.openIntent.kind)).toBe(true);
    }
  });
});
