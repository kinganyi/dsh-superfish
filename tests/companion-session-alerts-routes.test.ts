/**
 * Phase II P4 — owner-gated, read-only main-panel session alerts route.
 *
 * Real `DshSessionAlerts` instances are seeded through their public collector methods and
 * read through the real panel dispatcher with a fake HTTP req/res. No database, model, GUI
 * or real DSH session is involved.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DshSessionAlerts,
  SESSION_ALERT_PRIORITY,
  type SessionAlert,
} from "../src/host/dsh-session-alerts.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  type PanelRequestHandler,
  type WebServerPeerLike,
} from "../src/host/panel-routes.ts";
import type { SessionAlertsReadSource } from "../src/host/route-helpers.ts";
import {
  MAX_SESSION_ALERT_VIEWS,
  normalizeSessionAlertViews,
  type SessionAlertView,
} from "../src/domain/session-alert-view.ts";

const PATH = "/superfish/api/companion/session-alerts";
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const PET_PEER: WebServerPeerLike = { id: "pet-peer-1", principal: { kind: "pet", id: "pet-1" } };
const MEMBER_PEER: WebServerPeerLike = { id: "member-peer-1", principal: { kind: "member", id: "member-1" } };

afterEach(() => {
  vi.restoreAllMocks();
});

interface PanelResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  // Tests intentionally inspect hostile/extra fields on the wire.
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
  sessionAlerts: SessionAlertsReadSource | undefined,
  allowUnauthenticatedLocalOwner = false,
): PanelRequestHandler {
  return createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: {} as never,
    outbox: {} as never,
    allowUnauthenticatedLocalOwner,
    ...(sessionAlerts !== undefined ? { sessionAlerts } : {}),
  } as never);
}

function clock(start = 1_000_000) {
  let current = start;
  const alerts = new DshSessionAlerts({ now: () => current });
  return {
    alerts,
    advance(ms = 1_000) { current += ms; return current; },
    now: () => current,
  };
}

/** One alert of every kind, including one resolved tombstone that must never be exported. */
function seedEveryKind(t: ReturnType<typeof clock>): void {
  const { alerts } = t;
  alerts.onTurnEnd({
    sessionId: "session-done", turn: 1, title: "整理航标资料",
    cwd: "C:\\TOPSECRET_CWD_DONE", reason: { kind: "completed" },
  });
  t.advance();
  alerts.onError({
    sessionId: "session-error", turn: 2, title: "出海检查",
    cwd: "C:\\TOPSECRET_CWD_ERROR", error: new Error("TOPSECRET_ERR_MESSAGE"),
  });
  t.advance();
  alerts.onQuestionRequest({
    sessionId: "session-answer", title: "潮汐问答", cwd: "C:\\TOPSECRET_CWD_ANSWER",
    wait: { callId: "call-answer-1" },
    questions: [{
      id: "q-1", header: "TOPSECRET_Q_HEADER", question: "TOPSECRET_Q_BODY 是否继续？",
      options: [{ label: "TOPSECRET_OPTION_A" }, { label: "继续" }], multiSelect: false,
    }],
  });
  t.advance();
  alerts.onApprovalRequest({
    sessionId: "session-approval", title: "审批提醒", cwd: "C:\\TOPSECRET_CWD_APPROVAL",
    callId: "call-approval-1", toolName: "TOPSECRET_TOOL_NAME", reason: "TOPSECRET_REASON",
  });
  t.advance();
  alerts.onTurnEnd({
    sessionId: "session-interrupted", turn: 3,
    cwd: "C:\\TOPSECRET_CWD_INTERRUPTED", reason: { kind: "aborted" },
  });
  t.advance();
  // Resolved tombstone: must stay in the tracker but never appear in the response.
  alerts.onQuestionRequest({
    sessionId: "session-resolved", title: "已解决会话", cwd: "C:\\TOPSECRET_CWD_RESOLVED",
    callId: "call-resolved-1", questions: [{ id: "q-r", question: "TOPSECRET_Q_RESOLVED" }],
  });
  expect(alerts.resolvePending("waiting_answer", "call-resolved-1")).toBe(true);
  t.advance();
}

function byKind(data: readonly SessionAlertView[], kind: SessionAlertView["kind"]): SessionAlertView {
  const item = data.find((entry) => entry.kind === kind);
  expect(item, `missing kind ${kind}`).toBeTruthy();
  return item!;
}

describe("GET /superfish/api/companion/session-alerts — whitelist DTO", () => {
  it("returns only the five active alerts as whitelist DTOs (no cwd/questions/error/toolName/reason/tombstone)", async () => {
    const t = clock();
    seedEveryKind(t);
    const handler = handlerWith(t.alerts);

    const res = await invokePanel(handler, OWNER_PEER, "GET", PATH);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.error).toBeNull();
    const data = res.body.data as SessionAlertView[];
    expect(data).toHaveLength(5);
    expect(data.map((item) => item.kind)).toEqual([
      "waiting_approval", "error", "waiting_answer", "interrupted", "completed",
    ]);
    for (const item of data) {
      expect(Object.keys(item).sort()).toEqual(
        item.title === undefined
          ? ["createdAt", "hostSessionId", "id", "kind", "priority", "revision", "updatedAt"]
          : ["createdAt", "hostSessionId", "id", "kind", "priority", "revision", "title", "updatedAt"],
      );
    }
    expect(byKind(data, "waiting_approval")).toMatchObject({
      hostSessionId: "session-approval", title: "审批提醒", priority: SESSION_ALERT_PRIORITY.waiting_approval,
      revision: 1,
    });
    expect(byKind(data, "waiting_answer")).toMatchObject({
      hostSessionId: "session-answer", title: "潮汐问答", priority: SESSION_ALERT_PRIORITY.waiting_answer,
    });
    expect(byKind(data, "error")).toMatchObject({
      hostSessionId: "session-error", title: "出海检查", priority: SESSION_ALERT_PRIORITY.error,
    });
    expect(byKind(data, "completed")).toMatchObject({
      hostSessionId: "session-done", title: "整理航标资料", priority: SESSION_ALERT_PRIORITY.completed,
    });
    const interrupted = byKind(data, "interrupted");
    expect(interrupted.hostSessionId).toBe("session-interrupted");
    expect(interrupted.title).toBeUndefined();
    expect("title" in interrupted).toBe(false);
    for (const item of data) {
      expect(Number.isFinite(item.createdAt)).toBe(true);
      expect(Number.isFinite(item.updatedAt)).toBe(true);
      expect(Number.isInteger(item.revision)).toBe(true);
    }
    // No tombstone, no secret payload, no non-whitelist field names on the wire.
    expect(data.some((item) => item.hostSessionId === "session-resolved")).toBe(false);
    const wire = JSON.stringify(res.body.data);
    for (const marker of [
      "TOPSECRET_CWD", "TOPSECRET_ERR_MESSAGE", "TOPSECRET_Q_HEADER", "TOPSECRET_Q_BODY",
      "TOPSECRET_OPTION_A", "TOPSECRET_Q_RESOLVED", "TOPSECRET_TOOL_NAME", "TOPSECRET_REASON",
      "call-resolved-1", "\"cwd\"", "\"questions\"", "\"questionCount\"", "\"pendingRef\"",
      "\"toolName\"", "\"reason\"", "\"status\"", "\"resolvedAt\"", "\"resolvedBy\"", "\"origin\"",
      "\"sessionId\"", "\"key\"",
    ]) {
      expect(wire).not.toContain(marker);
    }
    expect(JSON.stringify(res.body.data)).not.toMatch(/"error"\s*:/);
    expect(JSON.stringify(res.body.data)).not.toMatch(/"turn"\s*:/);
  });

  it("sets no-store, nosniff and JSON content-type headers on success and denial", async () => {
    const t = clock();
    t.alerts.onTurnEnd({ sessionId: "session-h", turn: 1, reason: { kind: "completed" } });
    const handler = handlerWith(t.alerts);
    for (const response of [
      await invokePanel(handler, OWNER_PEER, "GET", PATH),
      await invokePanel(handler, PET_PEER, "GET", PATH),
    ]) {
      expect(response.headers["cache-control"]).toContain("no-store");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["content-type"]).toContain("application/json");
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("cleans titles defensively (control chars flatten, cap 120 code points, paths/secrets redacted)", async () => {
    const rawAlerts = [
      {
        id: "a-1", kind: "completed", status: "active", sessionId: "session-t1",
        title: "  标题\u0000一\n二\t三  ", priority: 50, createdAt: 1, updatedAt: 2, revision: 1,
      },
      {
        id: "a-2", kind: "completed", status: "active", sessionId: "session-t2",
        title: "长".repeat(200), priority: 50, createdAt: 3, updatedAt: 4, revision: 1,
      },
      {
        id: "a-3", kind: "completed", status: "active", sessionId: "session-t3",
        title: "读取 C:\\secret\\report.txt 与 sk-abcdefghijklmnop", priority: 50,
        createdAt: 5, updatedAt: 6, revision: 1,
      },
      { id: "a-4", kind: "completed", status: "active", sessionId: "session-t4", title: " \u0007 ", priority: 50, createdAt: 7, updatedAt: 8, revision: 1 },
    ];
    const source: SessionAlertsReadSource = { activeItems: () => rawAlerts as never };
    const res = await invokePanel(handlerWith(source), OWNER_PEER, "GET", PATH);
    expect(res.status).toBe(200);
    const data = res.body.data as SessionAlertView[];
    expect(data.map((item) => item.id)).toEqual(["a-1", "a-2", "a-3", "a-4"]);
    expect(data[0]!.title).toBe("标题 一 二 三");
    expect(Array.from(data[1]!.title!).length).toBe(120);
    expect(data[2]!.title).toContain("[路径已隐藏]");
    expect(data[2]!.title).toContain("[已隐藏]");
    expect(data[2]!.title).not.toContain("C:\\secret");
    expect(data[2]!.title).not.toContain("sk-abcdefghijklmnop");
    expect("title" in data[3]!).toBe(false);
  });

  it("drops malformed, duplicate-id, non-active and non-whitelist-kind entries", async () => {
    const good = {
      id: "ok-1", kind: "waiting_answer", status: "active", sessionId: "session-ok",
      title: "有效提醒", priority: 30, createdAt: 10, updatedAt: 11, revision: 1,
    };
    const source: SessionAlertsReadSource = {
      activeItems: () => [
        null,
        { ...good, id: "bad-kind", kind: "made_up" },
        { ...good, id: "bad-priority", priority: Number.NaN },
        { ...good, id: "bad-revision", revision: -1 },
        { ...good, id: "bad-session", sessionId: 42 },
        { ...good, id: "tombstone", status: "resolved", resolvedAt: 12 },
        good,
        { ...good, title: "重复条目" },
      ] as never,
    };
    const res = await invokePanel(handlerWith(source), OWNER_PEER, "GET", PATH);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0]).toMatchObject({ id: "ok-1", title: "有效提醒", hostSessionId: "session-ok" });
  });
});

describe("ordering, limit and live snapshot", () => {
  it("sorts by priority then createdAt then id, regardless of insertion order", async () => {
    const t = clock(5_000);
    const { alerts } = t;
    alerts.onTurnEnd({ sessionId: "session-b", turn: 1, reason: { kind: "completed" } });
    alerts.onTurnEnd({ sessionId: "session-a", turn: 1, reason: { kind: "completed" } });
    t.advance(10);
    alerts.onTurnEnd({ sessionId: "session-int", turn: 1, reason: { kind: "aborted" } });
    t.advance(10);
    alerts.onQuestionRequest({ sessionId: "session-ans", callId: "call-ans-1", questions: [{ question: "继续？" }] });
    t.advance(10);
    alerts.onError({ sessionId: "session-err", turn: 1, error: new Error("失败") });
    t.advance(10);
    alerts.onApprovalRequest({ sessionId: "session-app", callId: "call-app-1", toolName: "bash" });
    const res = await invokePanel(handlerWith(alerts), OWNER_PEER, "GET", PATH);
    expect(res.status).toBe(200);
    const data = res.body.data as SessionAlertView[];
    expect(data.map((item) => item.id)).toEqual([
      "pending:session-app:waiting_approval:call-app-1",
      "turn:session-err:1",
      "pending:session-ans:waiting_answer:call-ans-1",
      "turn:session-int:1",
      "turn:session-a:1",
      "turn:session-b:1",
    ]);
    expect(data.map((item) => item.priority)).toEqual([
      SESSION_ALERT_PRIORITY.waiting_approval,
      SESSION_ALERT_PRIORITY.error,
      SESSION_ALERT_PRIORITY.waiting_answer,
      SESSION_ALERT_PRIORITY.interrupted,
      SESSION_ALERT_PRIORITY.completed,
      SESSION_ALERT_PRIORITY.completed,
    ]);
    // Same priority and createdAt: id ascending.
    expect(data[4]!.createdAt).toBe(data[5]!.createdAt);
    expect(data[4]!.id.localeCompare(data[5]!.id)).toBeLessThan(0);
  });

  it("caps the response at 50 after sorting, so a newer urgent alert still makes the cut", async () => {
    const t = clock(10_000);
    for (let turn = 1; turn <= 60; turn += 1) {
      t.alerts.onTurnEnd({ sessionId: "session-limit", turn, reason: { kind: "completed" } });
      t.advance(1);
    }
    const handler = handlerWith(t.alerts);
    const first = await invokePanel(handler, OWNER_PEER, "GET", PATH);
    expect(first.status).toBe(200);
    expect(first.body.data).toHaveLength(MAX_SESSION_ALERT_VIEWS);
    expect(first.body.data[0].id).toBe("turn:session-limit:1");
    expect(first.body.data[49].id).toBe("turn:session-limit:50");

    t.advance(1);
    t.alerts.onApprovalRequest({ sessionId: "session-urgent", callId: "call-urgent-1", title: "紧急审批", toolName: "bash" });
    const second = await invokePanel(handler, OWNER_PEER, "GET", PATH);
    expect(second.body.data).toHaveLength(MAX_SESSION_ALERT_VIEWS);
    expect(second.body.data[0]).toMatchObject({ kind: "waiting_approval", title: "紧急审批", hostSessionId: "session-urgent" });
    expect(second.body.data[49].id).toBe("turn:session-limit:49");
    expect(t.alerts.size).toBe(61); // the route never deletes tracker entries
  });

  it("reflects resolve / reconcile / clear / updates live without the route mutating the tracker", async () => {
    const t = clock(20_000);
    const { alerts } = t;
    alerts.onQuestionRequest({ sessionId: "session-a", callId: "call-a", title: "等待回答会话", questions: [{ question: "可以继续吗？" }] });
    const handler = handlerWith(alerts);
    const first = await invokePanel(handler, OWNER_PEER, "GET", PATH);
    expect(first.body.data).toHaveLength(1);

    expect(alerts.resolvePending("waiting_answer", "call-a")).toBe(true);
    expect(alerts.size).toBe(1); // resolved tombstone stays inside the tracker
    const afterResolve = await invokePanel(handler, OWNER_PEER, "GET", PATH);
    expect(afterResolve.body.data).toEqual([]);

    t.advance();
    alerts.onApprovalRequest({ sessionId: "session-b", callId: "call-b", title: "旧标题", toolName: "bash", reason: "执行命令" });
    t.advance();
    alerts.onApprovalRequest({ sessionId: "session-b", callId: "call-b", title: "新标题", toolName: "bash", reason: "执行命令" });
    t.advance();
    alerts.onTurnEnd({ sessionId: "session-c", turn: 1, title: "完成会话", reason: { kind: "completed" } });
    const updated = await invokePanel(handler, OWNER_PEER, "GET", PATH);
    expect(updated.body.data).toHaveLength(2);
    expect(byKind(updated.body.data, "waiting_approval")).toMatchObject({
      title: "新标题", revision: 2, createdAt: t.now() - 2_000, updatedAt: t.now() - 1_000,
    });
    expect(byKind(updated.body.data, "completed")).toMatchObject({ title: "完成会话", revision: 1 });

    expect(alerts.reconcilePending([])).toHaveLength(1);
    const afterReconcile = await invokePanel(handler, OWNER_PEER, "GET", PATH);
    expect(afterReconcile.body.data.map((item: SessionAlertView) => item.kind)).toEqual(["completed"]);
    alerts.clear();
    const afterClear = await invokePanel(handler, OWNER_PEER, "GET", PATH);
    expect(afterClear.body.data).toEqual([]);
    expect(alerts.size).toBe(0);
  });

  it("is strictly read-only: GET only calls activeItems(), leaves every alert reference/content identical, and never resolves", async () => {
    const t = clock(30_000);
    seedEveryKind(t);
    const handler = handlerWith(t.alerts);
    const beforeActive = t.alerts.activeItems();
    const beforeJson = JSON.stringify(beforeActive);
    const beforeSize = t.alerts.size;
    const spies = [
      vi.spyOn(t.alerts, "resolvePending"),
      vi.spyOn(t.alerts, "reconcilePending"),
      vi.spyOn(t.alerts, "clear"),
      vi.spyOn(t.alerts, "clearSession"),
      vi.spyOn(t.alerts, "onTurnEnd"),
      vi.spyOn(t.alerts, "onError"),
      vi.spyOn(t.alerts, "onQuestionRequest"),
      vi.spyOn(t.alerts, "onApprovalRequest"),
      vi.spyOn(t.alerts, "getAlert"),
    ];
    const activeSpy = vi.spyOn(t.alerts, "activeItems");

    for (let i = 0; i < 3; i += 1) {
      const res = await invokePanel(handler, OWNER_PEER, "GET", PATH);
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(5);
    }
    expect(activeSpy).toHaveBeenCalledTimes(3);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    const afterActive = t.alerts.activeItems();
    expect(JSON.stringify(afterActive)).toBe(beforeJson);
    expect(t.alerts.size).toBe(beforeSize);
    for (let i = 0; i < beforeActive.length; i += 1) {
      expect(afterActive[i]).toBe(beforeActive[i]); // same frozen snapshots, nothing rewritten
      expect(Object.isFrozen(afterActive[i])).toBe(true);
    }
  });
});

describe("owner gate, disabled source and failure handling", () => {
  it("rejects no-cookie, pairing-Bearer, pet and member callers with 403 OWNER_REQUIRED and zero reads", async () => {
    const t = clock(40_000);
    seedEveryKind(t);
    const handler = handlerWith(t.alerts);
    const before = JSON.stringify(t.alerts.activeItems());
    const beforeSize = t.alerts.size;
    const activeSpy = vi.spyOn(t.alerts, "activeItems");

    const attempts = [
      await invokePanel(handler, undefined, "GET", PATH), // no peer / no cookie
      await invokePanel(handler, undefined, "GET", PATH, { authorization: "Bearer sf_pairing_token_must_not_work" }),
      await invokePanel(handler, undefined, "GET", PATH, { cookie: "sf_session=forged" }),
      await invokePanel(handler, PET_PEER, "GET", PATH, { authorization: "Bearer sf_pairing_token_must_not_work" }),
      await invokePanel(handler, MEMBER_PEER, "GET", PATH),
      await invokePanel(handler, undefined, "GET", PATH, { authorization: "Bearer anything", cookie: "x=1" }),
    ];
    for (const res of attempts) {
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ ok: false, data: null, error: { code: "OWNER_REQUIRED" } });
    }
    expect(activeSpy).not.toHaveBeenCalled();
    expect(t.alerts.size).toBe(beforeSize);
    expect(JSON.stringify(t.alerts.activeItems())).toBe(before);
  });

  it("still allows the explicit offline local-owner mode only when the host enabled it", async () => {
    const t = clock();
    t.alerts.onTurnEnd({ sessionId: "session-local", turn: 1, title: "本地所有者", reason: { kind: "completed" } });
    const denied = await invokePanel(handlerWith(t.alerts, false), undefined, "GET", PATH);
    expect(denied.status).toBe(403);
    const allowed = await invokePanel(handlerWith(t.alerts, true), undefined, "GET", PATH);
    expect(allowed.status).toBe(200);
    expect(allowed.body.data).toHaveLength(1);
    expect(allowed.body.data[0].hostSessionId).toBe("session-local");
  });

  it("returns an owner-only empty list when no alert source is wired or the source is empty/non-array", async () => {
    for (const source of [
      undefined,
      { activeItems: () => [] } as SessionAlertsReadSource,
      { activeItems: () => null as never } as SessionAlertsReadSource,
    ]) {
      const res = await invokePanel(handlerWith(source), OWNER_PEER, "GET", PATH);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, data: [], error: null });
      const denied = await invokePanel(handlerWith(source), PET_PEER, "GET", PATH);
      expect(denied.status).toBe(403);
    }
  });

  it("maps a tracker read failure to a fixed 503 message without leaking the exception", async () => {
    const source: SessionAlertsReadSource = {
      activeItems() { throw new Error("TOPSECRET_INTERNAL_STACK_DETAIL"); },
    };
    const res = await invokePanel(handlerWith(source), OWNER_PEER, "GET", PATH);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      ok: false, data: null, error: { code: "SESSION_ALERTS_UNAVAILABLE" },
    });
    expect(res.body.error.message).toBe("会话提醒暂时无法读取，请稍后再试。");
    expect(res.text).not.toContain("TOPSECRET_INTERNAL_STACK_DETAIL");
    expect(res.headers["cache-control"]).toContain("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("does not expose read or write behavior on other methods/query strings", async () => {
    const t = clock();
    t.alerts.onTurnEnd({ sessionId: "session-m", turn: 1, reason: { kind: "completed" } });
    const handler = handlerWith(t.alerts);
    const withQuery = await invokePanel(handler, OWNER_PEER, "GET", `${PATH}?limit=999&status=resolved`);
    expect(withQuery.status).toBe(200);
    expect(withQuery.body.data).toHaveLength(1);
    const activeSpy = vi.spyOn(t.alerts, "activeItems");
    const postOwner = await invokePanel(handler, OWNER_PEER, "POST", PATH, {}, { ack: true });
    expect(postOwner.status).toBeGreaterThanOrEqual(400);
    expect(postOwner.body.ok).toBe(false);
    const deleteOwner = await invokePanel(handler, OWNER_PEER, "DELETE", PATH);
    expect(deleteOwner.status).toBeGreaterThanOrEqual(400);
    const postPet = await invokePanel(handler, PET_PEER, "POST", PATH, {}, { ack: true });
    expect(postPet.status).toBe(403);
    expect(activeSpy).not.toHaveBeenCalled();
    // None of those attempts changed the only active alert.
    expect(t.alerts.activeItems()).toHaveLength(1);
    expect(t.alerts.size).toBe(1);
  });
});

describe("shared normalizer mirrors the host projection", () => {
  it("rebuilds whitelist objects, sorts/caps, and tolerates hostile entries", () => {
    const raw = [
      { id: "b", kind: "completed", hostSessionId: "session-b", priority: 50, createdAt: 2, updatedAt: 2, revision: 1, cwd: "x", extra: true },
      { id: "a", kind: "completed", hostSessionId: "session-a", priority: 50, createdAt: 1, updatedAt: 1, revision: 1, title: "  标题\n一  " },
      null,
      "str",
      { id: "c", kind: "completed", hostSessionId: "session-c", priority: 50, createdAt: 3, updatedAt: 3, revision: 1, title: 7 },
      { get id(): string { throw new Error("boom"); } },
    ];
    const out = normalizeSessionAlertViews(raw);
    expect(Array.isArray(out)).toBe(true);
    expect(Object.isFrozen(out)).toBe(true);
    expect(out.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(Object.keys(out[0]!).sort()).toEqual(
      ["createdAt", "hostSessionId", "id", "kind", "priority", "revision", "title", "updatedAt"],
    );
    expect(out[0]!.title).toBe("标题 一");
    expect(out[1]!.title).toBeUndefined();
    expect(out[2]!.title).toBeUndefined();
    expect(normalizeSessionAlertViews({ nope: true })).toEqual([]);
    expect(normalizeSessionAlertViews(undefined)).toEqual([]);
    const many = Array.from({ length: 60 }, (_, index) => ({
      id: `id-${index}`, kind: "completed", hostSessionId: `session-${index}`,
      priority: 50, createdAt: index, updatedAt: index, revision: 1,
    }));
    expect(normalizeSessionAlertViews(many)).toHaveLength(MAX_SESSION_ALERT_VIEWS);
  });
});
