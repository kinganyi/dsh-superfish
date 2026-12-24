// @vitest-environment jsdom
/**
 * Phase II P2 — SuperFish Home "其他待处理提醒" read-only change-ledger attention center.
 *
 * Mounts the real Home / AttentionChangesCenter with jsdom + fake fetch only. Fixtures are
 * synthetic test data; no database, model, GUI, real owner or production row is involved.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeSnapshot } from "../src/domain/home.ts";
import type { CompanionPendingProposal } from "../src/domain/companion.ts";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { Home } from "../src/client/companion/Home.tsx";
import {
  AttentionChangesCenter,
  ATTENTION_CHANGE_PRIORITY_LABELS,
  ATTENTION_CHANGES_HINT,
} from "../src/client/companion/AttentionChangesCenter.tsx";
import {
  filterAttentionChangeViews,
  normalizeCompanionChangePage,
  normalizeCompanionChangeViews,
} from "../src/domain/change-ledger-view.ts";
import {
  COMPANION_CHANGES_LIMIT,
  COMPANION_CHANGES_PATH,
  COMPANION_CHANGES_TIMEOUT_MS,
  fetchAttentionChanges,
} from "../src/client/companion/changes-client.ts";
import type { OpenSessionHandler } from "../src/client/utils/sessionOpen.ts";
import type { SessionAlertView } from "../src/domain/session-alert-view.ts";

const HOME_PATH = "/superfish/api/companion";
const ALERTS_PATH = "/superfish/api/companion/session-alerts";
const CHANGES_PATH = "/superfish/api/companion/changes";
const CAPABILITY_GRANT_REQUESTS_PATH = "/superfish/api/companion/tool-capabilities/owner/requests";
const T0 = Date.UTC(2026, 11, 22, 4, 0, 0);

const MEMORY_PROPOSAL: CompanionPendingProposal = {
  messageId: "cm_fixture_mem", threadId: "ct_fixture_tides", threadTitle: "潮汐观测计划", kind: "memory",
  text: "潮汐航标在海岸东侧。", createdAt: "2026-12-21T08:00:00.000Z",
};

const SESSION_ALERT: SessionAlertView = {
  id: "a-approval", kind: "waiting_approval", hostSessionId: "session-approval", title: "潮汐观测计划",
  priority: 10, createdAt: T0 - 60_000, updatedAt: T0 - 30_000, revision: 1,
};

function homeSnapshot(pendingProposals: CompanionPendingProposal[] = []): HomeSnapshot {
  return {
    profile: {
      id: "sf_fixture_owner", createdAt: "2026-12-20T00:00:00.000Z",
      modelRef: "test/one", quiet: false, allowContext: true,
    },
    defaultRef: "test/one", hasRuntime: true, quietMode: false,
    recent: [{ id: "ct_fixture_tides", title: "潮汐观测计划", createdAt: "2026-12-21T07:00:00.000Z", updatedAt: "2026-12-21T08:00:00.000Z" }],
    upcoming: [], due: [], pendingProposals, projects: [], ready: null,
  };
}

/** Wire fixture: one change as the host service would serialize it (plus optional test extras). */
function attention(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    changeId: "chg_att_fixture_1",
    source: "attention",
    sourceId: "attn_fixture_1",
    kind: "attention_alert",
    title: "待处理的注意力提醒",
    summary: "注意力提醒 · 提醒",
    priority: "normal",
    decisionRequired: false,
    visibility: "owner",
    createdAt: "2026-12-22T03:40:00.000Z",
    updatedAt: "2026-12-22T03:45:00.000Z",
    revision: "open:1",
    openIntent: null,
    ...overrides,
  };
}

const ATT_LOW = attention({
  changeId: "chg_att_low", sourceId: "attn_low", title: "低优先提醒", summary: "注意力提醒 · 提醒",
  priority: "low", decisionRequired: false, createdAt: "2026-12-22T03:50:00.000Z", updatedAt: "2026-12-22T03:55:00.000Z",
});
const ATT_URGENT = attention({
  changeId: "chg_att_urgent", sourceId: "attn_urgent", title: "紧急审批提醒", summary: "注意力提醒 · 待审批",
  priority: "urgent", decisionRequired: true, createdAt: "2026-12-22T03:40:00.000Z", updatedAt: "2026-12-22T03:59:00.000Z",
});
const ATT_HIGH = attention({
  changeId: "chg_att_high", sourceId: "attn_high", title: "高优先回答提醒", summary: "注意力提醒 · 等待回答",
  priority: "high", decisionRequired: true, createdAt: "2026-12-22T03:41:00.000Z", updatedAt: "2026-12-22T03:58:00.000Z",
});
const ATT_NORMAL = attention({
  changeId: "chg_att_normal", sourceId: "attn_normal", title: "普通提醒", summary: undefined,
  priority: "normal", decisionRequired: false, createdAt: "2026-12-22T03:42:00.000Z", updatedAt: "2026-12-22T03:57:00.000Z",
});

function ledgerPage(changes: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const list = Array.isArray(changes) ? changes : [];
  return {
    generatedAt: "2026-12-22T04:00:00.000Z",
    cursor: "cur_fixture_ledger",
    changes: list,
    total: list.length,
    limit: 50,
    offset: 0,
    hasMore: false,
    warnings: [],
    ...overrides,
  };
}

type FakeReply = { readonly status: number; readonly body: unknown };
type ReplyFactory = (signal: AbortSignal | null) => FakeReply | Promise<FakeReply>;
interface CapturedRequest {
  readonly path: string;
  readonly search: string;
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
  readonly headers: unknown;
}

const env = {
  calls: [] as CapturedRequest[],
  home: (() => okReply(homeSnapshot())) as ReplyFactory,
  alerts: (() => okReply([])) as ReplyFactory,
  changes: (() => okReply(ledgerPage([]))) as ReplyFactory,
};

function okReply(data: unknown): FakeReply {
  return {
    status: 200,
    body: { ok: true, data, error: null, meta: { ts: "2026-12-22T00:00:00.000Z", durationMs: 1 } },
  };
}

function failReply(status: number, code: string, message: string): FakeReply {
  return {
    status,
    body: { ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-22T00:00:00.000Z", durationMs: 1 } },
  };
}

function installFetch(): void {
  env.calls = [];
  env.home = () => okReply(homeSnapshot());
  env.alerts = () => okReply([]);
  env.changes = () => okReply(ledgerPage([]));
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
    }
    const parsed = new URL(url, "http://127.0.0.1");
    env.calls.push({
      path: parsed.pathname, search: parsed.search, url, method, body: parsedBody, headers: init?.headers,
    });
    let reply: FakeReply;
    if (parsed.pathname === HOME_PATH && method === "GET") reply = await env.home(init?.signal ?? null);
    else if (parsed.pathname === ALERTS_PATH && method === "GET") reply = await env.alerts(init?.signal ?? null);
    else if (parsed.pathname === CHANGES_PATH && method === "GET") reply = await env.changes(init?.signal ?? null);
    // O5: Home now also mounts CapabilityGrantRequestsSection on first screen -> one extra GET
    // for the pending one-shot capability grant requests; empty list -> renders nothing.
    else if (parsed.pathname === CAPABILITY_GRANT_REQUESTS_PATH && method === "GET") reply = okReply({ pendingCount: 0, items: [] });
    else reply = failReply(404, "TEST_UNHANDLED", "unexpected fetch " + url);
    const text = typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, text: async () => text } as unknown as Response;
  });
  vi.stubGlobal("fetch", fake);
}

function callsTo(path: string): CapturedRequest[] {
  return env.calls.filter((call) => call.path === path);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface RenderOptions {
  readonly openSession?: OpenSessionHandler;
  readonly omitOpenSession?: boolean;
}

function renderHome(options: RenderOptions = {}) {
  const openSession = options.openSession ?? vi.fn<OpenSessionHandler>(() => ({ ok: true }));
  const props: Record<string, unknown> = {
    active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
  };
  if (!options.omitOpenSession) props.openSession = openSession;
  const view = render(createElement(FeedbackLayer, null, createElement(Home, props as never)));
  return { ...view, openSession, props };
}

function rerenderHome(view: ReturnType<typeof renderHome>, patch: Record<string, unknown>): void {
  view.rerender(createElement(FeedbackLayer, null, createElement(Home, { ...view.props, ...patch } as never)));
}

async function attentionRegion(): Promise<HTMLElement> {
  return screen.findByRole("region", { name: /其他待处理提醒/ });
}

async function alertsRegion(): Promise<HTMLElement> {
  return screen.findByRole("region", { name: /会话提醒/ });
}

beforeEach(() => {
  installFetch();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
  for (const key of ["__pwned", "__pwned2", "__pwned3"]) delete (window as unknown as Record<string, unknown>)[key];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("change-ledger-view — shared browser-safe whitelist normalizer", () => {
  it("rebuilds whitelisted fields, preserves server order, and drops malformed or non-owner items", () => {
    const raw = ledgerPage([
      attention({ changeId: "chg_low", sourceId: "attn_low", title: "低优先", priority: "low", decisionRequired: false }),
      null,
      "junk",
      attention({ changeId: "chg_memory", source: "memory_suggestion", title: "记忆建议" }),
      attention({ changeId: "chg_not_owner", visibility: "member", title: "不可见" }),
      attention({ changeId: "chg_bad_priority", priority: "critical" }),
      attention({ changeId: "chg_bad_decision", decisionRequired: "yes" }),
      attention({ changeId: "chg_bad_time", updatedAt: "not-a-date" }),
      attention({ changeId: "chg_bad_title", title: 42 }),
      attention({ changeId: "chg_bad_summary", summary: { text: "x" } }),
      attention({ changeId: "chg_bad_revision", revision: null }),
      attention({ changeId: "chg_bad_change_id", changeId: "" }),
      {
        ...attention({ changeId: "chg_urgent", title: "紧急", summary: undefined, priority: "urgent", decisionRequired: true }),
        body: "TOPSECRET_EXTRA_BODY", cwd: "C:\\TOPSECRET_CWD", reason: "TOPSECRET_REASON",
        token: "TOPSECRET_TOKEN", nested: { arbitrary: true },
      },
      attention({ changeId: "chg_low", title: "重复ID应丢弃" }),
    ]);

    const views = normalizeCompanionChangePage(raw);
    expect(views.map((view) => view.changeId)).toEqual(["chg_low", "chg_memory", "chg_urgent"]);

    const allowedKeys = new Set([
      "changeId", "source", "sourceId", "kind", "title", "summary", "priority", "decisionRequired",
      "visibility", "createdAt", "updatedAt", "revision", "openIntent",
    ]);
    for (const view of views) {
      for (const key of Object.keys(view)) expect(allowedKeys.has(key)).toBe(true);
    }
    const urgent = views.find((view) => view.changeId === "chg_urgent")!;
    expect(Object.keys(urgent).sort()).toEqual([
      "changeId", "createdAt", "decisionRequired", "kind", "priority", "revision", "source",
      "sourceId", "title", "updatedAt", "visibility",
    ]);
    const serialized = JSON.stringify(views);
    for (const marker of [
      "TOPSECRET_EXTRA_BODY", "TOPSECRET_CWD", "TOPSECRET_REASON", "TOPSECRET_TOKEN",
      "任意字段", "chg_not_owner", "不可见", "重复ID应丢弃", "critical", "not-a-date",
    ]) {
      expect(serialized).not.toContain(marker);
    }

    // openIntent is whitelisted as inert data; unknown/invalid kinds are omitted, never copied raw.
    const intents = normalizeCompanionChangePage(ledgerPage([
      attention({ changeId: "chg_intent_session", openIntent: { kind: "open_session", hostSessionId: "session-ok" } }),
      attention({ changeId: "chg_intent_bad", openIntent: { kind: "open_url", url: "javascript:alert(1)" } }),
      attention({ changeId: "chg_intent_unsafe_id", openIntent: { kind: "open_session", hostSessionId: "bad id<>" } }),
    ]));
    expect(intents[0]!.openIntent).toEqual({ kind: "open_session", hostSessionId: "session-ok" });
    expect(intents[1]!.openIntent).toBeUndefined();
    expect(intents[2]!.openIntent).toBeUndefined();
    expect(JSON.stringify(intents)).not.toContain("javascript:alert");

    // Whole-page malformed payloads fail safe to an empty list, never throw.
    for (const page of [null, undefined, [], "x", 42, {}, { changes: null }, { changes: "nope" }]) {
      expect(normalizeCompanionChangePage(page)).toEqual([]);
    }
    expect(normalizeCompanionChangeViews({})).toEqual([]);
  });

  it("re-cleans title/summary on the client: strips controls/bidi/zero-width, caps at 160/240 code points", () => {
    const views = normalizeCompanionChangePage(ledgerPage([
      attention({
        changeId: "chg_clean",
        title: "  第一行\u0000\u0007\u200b第二行\u202e反向\ufeff  ",
        summary: "摘\u0000要\u2028正文\u200d",
        priority: "high", decisionRequired: true, updatedAt: "2026-12-22T03:59:00.000Z",
      }),
      attention({ changeId: "chg_cap", title: `\n ${"标".repeat(200)}`, summary: "述".repeat(300) }),
      attention({ changeId: "chg_empty_title", title: "\u0000\u200b \n" }),
    ]));
    expect(views.map((view) => view.changeId)).toEqual(["chg_clean", "chg_cap"]);
    expect(views[0]!.title).toBe("第一行 第二行 反向");
    expect(views[0]!.summary).toBe("摘 要 正文");
    expect(views[0]!.updatedAt).toBe("2026-12-22T03:59:00.000Z");
    expect(Object.keys(views[0]!).includes("openIntent")).toBe(false);

    const capped = views[1]!;
    expect(Array.from(capped.title)).toHaveLength(160);
    expect(capped.title.endsWith("…")).toBe(true);
    expect(Array.from(capped.summary!)).toHaveLength(240);
    expect(capped.summary!.endsWith("…")).toBe(true);
    expect(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/.test(
      capped.title + capped.summary,
    )).toBe(false);
  });

  it("filterAttentionChangeViews keeps only owner attention entries in original order", () => {
    const views = normalizeCompanionChangePage(ledgerPage([
      attention({ changeId: "chg_att_b", title: "B", priority: "low" }),
      attention({ changeId: "chg_mem", source: "memory_suggestion", title: "M" }),
      attention({ changeId: "chg_att_a", title: "A", priority: "urgent" }),
      attention({ changeId: "chg_ses", source: "session_alert", title: "S" }),
    ]));
    const filtered = filterAttentionChangeViews(views);
    expect(filtered.map((view) => view.changeId)).toEqual(["chg_att_b", "chg_att_a"]);
    expect(Object.isFrozen(filtered)).toBe(true);
    // Direct runtime defense: non-owner or non-attention objects are rejected even if forged.
    const forged = [
      { changeId: "x", source: "attention", visibility: "member" },
      { changeId: "y", source: "memory_suggestion", visibility: "owner" },
    ];
    expect(filterAttentionChangeViews(forged as never)).toEqual([]);
  });
});

describe("Home attention changes — read-only rendering", () => {
  it("requests home, session alerts and changes in parallel with GET /companion/changes?limit=50 and places the section after SessionAlertsCenter", async () => {
    env.home = () => okReply(homeSnapshot());
    env.alerts = () => okReply([SESSION_ALERT]);
    env.changes = () => okReply(ledgerPage([ATT_LOW, ATT_URGENT]));
    const { openSession } = renderHome();

    const region = await attentionRegion();
    await screen.findByText("最近对话");
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    expect(callsTo(CAPABILITY_GRANT_REQUESTS_PATH)).toHaveLength(1);
    expect(env.calls).toHaveLength(4);
    for (const call of env.calls) {
      expect(call.method).toBe("GET");
      expect(call.body).toBeUndefined();
    }
    const changesCall = callsTo(CHANGES_PATH)[0]!;
    expect(COMPANION_CHANGES_LIMIT).toBe(50);
    expect(COMPANION_CHANGES_PATH).toBe("/companion/changes?limit=50");
    expect(changesCall.search).toBe("?limit=50");
    expect([...new URLSearchParams(changesCall.search).keys()]).toEqual(["limit"]);
    expect(new URLSearchParams(changesCall.search).get("limit")).toBe("50");
    expect(new URL(changesCall.url, "http://127.0.0.1").origin).toBe("http://127.0.0.1");

    const alerts = await alertsRegion();
    expect(alerts.nextElementSibling).toBe(region);
    expect(region.nextElementSibling?.className).toContain("sf-hm-desk");
    expect(region.nextElementSibling?.textContent).toContain("最近对话");
    expect(within(region).getByRole("heading", { name: /其他待处理提醒\s*\(2\)/ })).toBeTruthy();
    expect(within(region).getByTitle("2 条其他待处理提醒").textContent).toBe("(2)");
    expect(within(region).getByText(ATTENTION_CHANGES_HINT)).toBeTruthy();
    expect(ATTENTION_CHANGES_HINT).toBe("仅展示，请到对应事项处理；不会在这里确认、回答或审批。");
    expect(openSession).not.toHaveBeenCalled();
  });

  it("shows only source=attention entries in server order with priority labels, decision markers, short times and optional summaries", async () => {
    env.changes = () => okReply(ledgerPage([
      attention({ changeId: "chg_hidden_memory", source: "memory_suggestion", title: "记忆建议不应出现在这里", secret: "TOPSECRET_MEMORY_FIELD" }),
      { ...ATT_LOW },
      attention({ changeId: "chg_hidden_session", source: "session_alert", title: "会话提醒不应出现在这里" }),
      { ...ATT_URGENT, body: "TOPSECRET_CHANGE_BODY", cwd: "C:\\TOPSECRET_CHANGE_CWD", hidden: "TOPSECRET_CHANGE_HIDDEN" },
      { ...ATT_HIGH },
      { ...ATT_NORMAL },
    ]));
    renderHome();
    const region = await attentionRegion();
    expect(within(region).getByRole("heading", { name: /其他待处理提醒\s*\(4\)/ })).toBeTruthy();
    expect(within(region).getByTitle("4 条其他待处理提醒").textContent).toBe("(4)");
    expect(ATTENTION_CHANGE_PRIORITY_LABELS).toEqual({ urgent: "紧急", high: "高", normal: "普通", low: "低" });

    const items = within(region).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    // Deliberately not sorted by priority/time: the DOM order must equal server response order.
    expect(items.map((li) => li.querySelector(".sf-hm-attention-title")?.textContent))
      .toEqual(["低优先提醒", "紧急审批提醒", "高优先回答提醒", "普通提醒"]);
    expect(items.map((li) => li.querySelector(".sf-hm-attention-priority")?.textContent))
      .toEqual(["低", "紧急", "高", "普通"]);
    expect(items.map((li) => li.querySelector(".sf-hm-attention-priority")?.getAttribute("data-priority")))
      .toEqual(["low", "urgent", "high", "normal"]);
    expect(items.map((li) => li.querySelector(".sf-hm-attention-decision")?.textContent ?? null))
      .toEqual([null, "需你处理", "需你处理", null]);
    expect(within(region).getAllByText("需你处理")).toHaveLength(2);

    const expectedTimes = [ATT_LOW, ATT_URGENT, ATT_HIGH, ATT_NORMAL].map((item) => item.updatedAt as string);
    items.forEach((li, index) => {
      const time = li.querySelector("time")!;
      expect(time.getAttribute("datetime")).toBe(new Date(expectedTimes[index]!).toISOString());
      expect(time.textContent).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
    });
    expect(items[0]!.querySelector(".sf-hm-attention-summary")?.textContent).toBe("注意力提醒 · 提醒");
    expect(items[1]!.querySelector(".sf-hm-attention-summary")?.textContent).toBe("注意力提醒 · 待审批");
    expect(items[3]!.querySelector(".sf-hm-attention-summary")).toBeNull();

    const bodyText = document.body.textContent ?? "";
    for (const marker of [
      "记忆建议不应出现在这里", "会话提醒不应出现在这里", "TOPSECRET_MEMORY_FIELD",
      "TOPSECRET_CHANGE_BODY", "TOPSECRET_CHANGE_CWD", "TOPSECRET_CHANGE_HIDDEN",
    ]) {
      expect(bodyText).not.toContain(marker);
    }
    expect(within(region).queryAllByRole("button")).toHaveLength(0);
  });

  it("renders no section when changes are empty or only contain memory_suggestion/session_alert entries, keeping Home healthy", async () => {
    env.home = () => okReply(homeSnapshot([MEMORY_PROPOSAL]));
    env.alerts = () => okReply([SESSION_ALERT]);
    env.changes = () => okReply(ledgerPage([
      attention({ changeId: "chg_only_mem", source: "memory_suggestion", title: "只属于收件箱的记忆建议" }),
      attention({ changeId: "chg_only_ses", source: "session_alert", title: "只属于提醒区的会话提醒" }),
    ]));
    renderHome();
    const inbox = await screen.findByRole("region", { name: /待你确认的记忆建议/ });
    const alerts = await alertsRegion();
    await screen.findByText("最近对话");
    await waitFor(() => expect(callsTo(CHANGES_PATH)).toHaveLength(1));
    expect(within(inbox).getByText(MEMORY_PROPOSAL.text)).toBeTruthy();
    expect(within(alerts).getByText("潮汐观测计划")).toBeTruthy();
    expect(screen.queryByRole("region", { name: /其他待处理提醒/ })).toBeNull();
    expect(screen.queryByText(/其他待处理提醒/)).toBeNull();
    expect(screen.queryByText("只属于收件箱的记忆建议")).toBeNull();
    expect(screen.queryByText("只属于提醒区的会话提醒")).toBeNull();
    expect(inbox.nextElementSibling).toBe(alerts);
    expect(alerts.nextElementSibling?.className).toContain("sf-hm-desk");

    cleanup();
    env.calls = [];
    env.home = () => okReply(homeSnapshot());
    env.alerts = () => okReply([]);
    env.changes = () => okReply(ledgerPage([]));
    renderHome();
    await screen.findByText("最近对话");
    expect(screen.queryByRole("region", { name: /其他待处理提醒/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
  });

  it("re-validates source and visibility on the client: non-owner attention and other sources never render", async () => {
    env.changes = () => okReply(ledgerPage([
      attention({ changeId: "chg_owner_att", title: "合规的注意力提醒", source: "attention", visibility: "owner" }),
      attention({ changeId: "chg_member_att", title: "非所有者项不可见", visibility: "member" }),
      attention({ changeId: "chg_public_att", title: "公开项不可见", visibility: "public" }),
      attention({ changeId: "chg_owner_mem", title: "所有者记忆建议不进此区", source: "memory_suggestion" }),
      attention({ changeId: "chg_owner_ses", title: "所有者会话提醒不进此区", source: "session_alert" }),
    ]));
    renderHome();
    const region = await attentionRegion();
    expect(within(region).getByText("合规的注意力提醒")).toBeTruthy();
    expect(within(region).getAllByRole("listitem")).toHaveLength(1);
    for (const title of ["非所有者项不可见", "公开项不可见", "所有者记忆建议不进此区", "所有者会话提醒不进此区"]) {
      expect(screen.queryByText(title)).toBeNull();
    }
  });

  it("renders hostile title/summary as inert text and never injects markup or executes handlers", async () => {
    const hostileTitle = '<img src=x onerror="window.__pwned=1">提醒<script>window.__pwned2=1</script><b>加粗</b>';
    const hostileSummary = '<svg onload="window.__pwned3=1">摘要</svg>\u0000\u202e';
    env.changes = () => okReply(ledgerPage([
      attention({ changeId: "chg_xss", title: hostileTitle, summary: hostileSummary }),
    ]));
    renderHome();
    const region = await attentionRegion();
    expect(within(region).getByText(hostileTitle)).toBeTruthy();
    expect(within(region).getByText('<svg onload="window.__pwned3=1">摘要</svg>')).toBeTruthy();
    expect(region.querySelector("img")).toBeNull();
    expect(region.querySelector("script")).toBeNull();
    expect(region.querySelector("b")).toBeNull();
    expect(region.querySelector("svg[onload]")).toBeNull();
    expect(region.querySelector(".sf-hm-attention-title b")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    expect((window as unknown as Record<string, unknown>).__pwned2).toBeUndefined();
    expect((window as unknown as Record<string, unknown>).__pwned3).toBeUndefined();
    expect(region.textContent).not.toContain("\u0000");
    // Only the heading's decorative icon is an SVG; no payload-created element exists.
    expect(region.querySelectorAll("svg")).toHaveLength(1);
  });

  it("offers no interactive controls, performs no ack/approve/answer request, executes no openIntent and stores nothing locally", async () => {
    const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    env.changes = () => okReply(ledgerPage([
      {
        ...ATT_URGENT,
        openIntent: { kind: "open_session", hostSessionId: "session-approval" },
      },
      {
        ...ATT_HIGH,
        openIntent: { kind: "open_thread", threadId: "ct_fixture_zone" },
      },
    ]));
    const { openSession } = renderHome();
    const region = await attentionRegion();
    expect(within(region).queryAllByRole("button")).toHaveLength(0);
    expect(within(region).queryAllByRole("link")).toHaveLength(0);
    expect(within(region).queryAllByRole("textbox")).toHaveLength(0);
    expect(within(region).queryAllByRole("checkbox")).toHaveLength(0);
    expect(region.querySelector("button,a,input,select,textarea,[role=button],[role=link],[tabindex],[contenteditable]")).toBeNull();
    expect(region.querySelectorAll("[onclick],[onchange],[onsubmit]")).toHaveLength(0);

    const before = env.calls.length;
    expect(before).toBe(4);
    fireEvent.click(region);
    fireEvent.keyDown(region, { key: "Enter" });
    fireEvent.mouseDown(region);
    await act(async () => { await Promise.resolve(); });
    expect(env.calls).toHaveLength(before);
    expect(env.calls.every((call) => call.method === "GET")).toBe(true);
    expect(openSession).not.toHaveBeenCalled();
    expect(windowOpen).not.toHaveBeenCalled();
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    // No bearer/token header or localStorage credential is introduced by the changes client.
    for (const call of env.calls) {
      const names = Object.keys((call.headers ?? {}) as Record<string, string>).map((key) => key.toLowerCase());
      expect(names).not.toContain("authorization");
      expect(names).not.toContain("x-superfish-token");
      expect(names).not.toContain("cookie");
    }
    expect(setItem).not.toHaveBeenCalled();
    // ensure captured openIntent stayed inert: no panel-specific ids/URLs surfaced as controls
    expect(region.querySelectorAll("a[href]")).toHaveLength(0);
  });
});

describe("Home attention changes — failures, latency and refresh isolation", () => {
  it("silently degrades on 500, backend error text or network rejection without blocking Home or session alerts", async () => {
    env.alerts = () => okReply([SESSION_ALERT]);
    env.changes = () => failReply(503, "CHANGES_UNAVAILABLE", "TOPSECRET_CHANGES_BACKEND_MESSAGE");
    const first = renderHome();
    await alertsRegion();
    await screen.findByText("最近对话");
    expect(screen.queryByRole("region", { name: /其他待处理提醒/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("TOPSECRET_CHANGES_BACKEND_MESSAGE");
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    first.unmount();

    env.calls = [];
    env.changes = () => { throw new Error("TOPSECRET_CHANGES_NETWORK_THROW"); };
    renderHome();
    await alertsRegion();
    await screen.findByText("最近对话");
    expect(screen.queryByRole("region", { name: /其他待处理提醒/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("TOPSECRET_CHANGES_NETWORK_THROW");
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
  });

  it("drops malformed entries, accepts valid neighbors, and fails safe to hidden on malformed whole pages", async () => {
    env.alerts = () => okReply([SESSION_ALERT]);
    env.changes = () => okReply(ledgerPage([
      { ...ATT_URGENT },
      null,
      { ...ATT_HIGH, visibility: "member" },
      { ...ATT_NORMAL, priority: "nope", title: "坏优先级" },
      { ...ATT_LOW, updatedAt: "not-a-date", title: "坏时间" },
      { ...ATT_LOW, changeId: "chg_bad_decision", decisionRequired: "yes", title: "坏布尔" },
      { ...ATT_LOW, changeId: "chg_missing_title", title: undefined },
    ]));
    renderHome();
    const region = await attentionRegion();
    expect(within(region).getAllByRole("listitem")).toHaveLength(1);
    expect(within(region).getByText("紧急审批提醒")).toBeTruthy();
    expect(screen.queryByText("坏优先级")).toBeNull();
    expect(screen.queryByText("坏时间")).toBeNull();
    expect(screen.queryByText("坏布尔")).toBeNull();

    for (const payload of [null, undefined, "junk", 42, [], { changes: null }, { changes: "nope" }, { changes: { 0: ATT_URGENT } }]) {
      cleanup();
      env.calls = [];
      env.home = () => okReply(homeSnapshot());
      env.alerts = () => okReply([SESSION_ALERT]);
      env.changes = () => okReply(payload);
      renderHome();
      await alertsRegion();
      await screen.findByText("最近对话");
      await waitFor(() => expect(callsTo(CHANGES_PATH)).toHaveLength(1));
      expect(screen.queryByRole("region", { name: /其他待处理提醒/ })).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    }
  });

  it("lets a hanging changes request leave Home and alerts usable, then shows late attention without another home/alerts fetch", async () => {
    const gate = deferred<FakeReply>();
    env.alerts = () => okReply([SESSION_ALERT]);
    env.changes = () => gate.promise;
    renderHome();
    await screen.findByText("最近对话");
    const alerts = await alertsRegion();
    await waitFor(() => expect(callsTo(CHANGES_PATH)).toHaveLength(1));
    expect(within(alerts).getByRole("button", { name: "打开会话" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "历史对话" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: /其他待处理提醒/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    await act(async () => {
      gate.resolve(okReply(ledgerPage([ATT_URGENT])));
      await Promise.resolve();
    });
    const region = await attentionRegion();
    expect(within(region).getByText("紧急审批提醒")).toBeTruthy();
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
  });

  it("starts all three requests before any resolves; changes wait for a slow Home snapshot while slow alerts do not block Home", async () => {
    const homeGate = deferred<FakeReply>();
    const alertsGate = deferred<FakeReply>();
    env.home = () => homeGate.promise;
    env.alerts = () => alertsGate.promise;
    env.changes = () => okReply(ledgerPage([ATT_URGENT]));
    renderHome();
    await waitFor(() => expect(env.calls).toHaveLength(3));
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    expect(screen.queryByRole("region", { name: /其他待处理提醒/ })).toBeNull();
    expect(screen.queryByRole("region", { name: /会话提醒/ })).toBeNull();

    await act(async () => {
      alertsGate.resolve(okReply([SESSION_ALERT]));
      await Promise.resolve();
    });
    expect(screen.queryByRole("region", { name: /其他待处理提醒/ })).toBeNull();
    expect(screen.getByText("正在打开主页…")).toBeTruthy();

    await act(async () => {
      homeGate.resolve(okReply(homeSnapshot()));
      await Promise.resolve();
    });
    const region = await attentionRegion();
    expect(within(region).getByText("紧急审批提醒")).toBeTruthy();
    const alerts = await alertsRegion();
    expect(alerts.nextElementSibling).toBe(region);
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    expect(callsTo(CAPABILITY_GRANT_REQUESTS_PATH)).toHaveLength(1);
  });

  it("times out a stuck changes request on the client guard and degrades silently with no retry", async () => {
    vi.useFakeTimers();
    env.alerts = () => okReply([SESSION_ALERT]);
    let observedSignal: AbortSignal | null = null;
    env.changes = (signal) => new Promise<FakeReply>((_, reject) => {
      observedSignal = signal;
      if (!signal) return;
      signal.addEventListener("abort", () => reject(new Error("aborted-by-client-guard")), { once: true });
    });
    renderHome();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    expect(screen.getByText("最近对话")).toBeTruthy();
    expect(screen.getByRole("region", { name: /会话提醒/ })).toBeTruthy();
    expect(COMPANION_CHANGES_TIMEOUT_MS).toBe(15_000);
    expect(observedSignal?.aborted).toBe(false);

    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    expect(observedSignal?.aborted).toBe(true);
    expect(screen.queryByRole("region", { name: /其他待处理提醒/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    expect(screen.getByText("最近对话")).toBeTruthy();
    expect(screen.getByRole("region", { name: /会话提醒/ })).toBeTruthy();
  });

  it("ignores a late changes response from an older refresh after a newer refresh already applied", async () => {
    vi.useFakeTimers();
    const first = deferred<FakeReply>();
    const second = deferred<FakeReply>();
    let index = 0;
    env.changes = () => (index++ === 0 ? first.promise : second.promise);
    renderHome();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(callsTo(HOME_PATH)).toHaveLength(2);
    expect(callsTo(ALERTS_PATH)).toHaveLength(2);
    expect(callsTo(CHANGES_PATH)).toHaveLength(2);

    await act(async () => {
      second.resolve(okReply(ledgerPage([attention({ changeId: "chg_new", title: "新刷新提醒" })])));
      await Promise.resolve();
    });
    expect(screen.getByRole("region", { name: /其他待处理提醒/ }).textContent).toContain("新刷新提醒");

    await act(async () => {
      first.resolve(okReply(ledgerPage([attention({ changeId: "chg_old", title: "旧刷新提醒" })])));
      await Promise.resolve();
    });
    expect(screen.queryByText("旧刷新提醒")).toBeNull();
    expect(screen.getByText("新刷新提醒")).toBeTruthy();
    expect(callsTo(CHANGES_PATH)).toHaveLength(2);
  });

  it("rides Home's single 30 s polling refresh: one GET per endpoint per tick including limit=50, no extra timer", async () => {
    vi.useFakeTimers();
    env.alerts = () => okReply([SESSION_ALERT]);
    env.changes = () => okReply(ledgerPage([ATT_URGENT]));
    renderHome();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    expect(screen.getByRole("region", { name: /其他待处理提醒\s*\(1\)/ })).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(callsTo(HOME_PATH)).toHaveLength(2);
    expect(callsTo(ALERTS_PATH)).toHaveLength(2);
    expect(callsTo(CHANGES_PATH)).toHaveLength(2);
    expect(callsTo(CHANGES_PATH).every((call) => call.method === "GET" && call.search === "?limit=50")).toBe(true);
    expect(callsTo(HOME_PATH).every((call) => call.method === "GET")).toBe(true);
    expect(callsTo(ALERTS_PATH).every((call) => call.method === "GET")).toBe(true);

    env.calls = [];
    env.changes = () => okReply(ledgerPage([]));
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    expect(screen.queryByRole("region", { name: /其他待处理提醒/ })).toBeNull();
  });

  it("ignores a late changes response after Home becomes hidden and never shows stale data on reopen", async () => {
    const first = deferred<FakeReply>();
    const second = deferred<FakeReply>();
    let index = 0;
    env.changes = () => (index++ === 0 ? first.promise : second.promise);
    const view = renderHome();
    await screen.findByText("最近对话");
    await waitFor(() => expect(callsTo(CHANGES_PATH)).toHaveLength(1));

    rerenderHome(view, { active: false, quick: false });
    expect(document.body.textContent).not.toContain("最近对话");

    await act(async () => {
      first.resolve(okReply(ledgerPage([attention({ changeId: "chg_hidden_old", title: "隐藏期间的旧提醒" })])));
      await Promise.resolve();
    });

    rerenderHome(view, { active: true, quick: false });
    await screen.findByText("最近对话");
    await waitFor(() => expect(callsTo(CHANGES_PATH)).toHaveLength(2));
    // The old hidden response must not have populated state.
    expect(screen.queryByText("隐藏期间的旧提醒")).toBeNull();
    expect(screen.queryByRole("region", { name: /其他待处理提醒/ })).toBeNull();

    await act(async () => {
      second.resolve(okReply(ledgerPage([attention({ changeId: "chg_fresh", title: "重新打开后的提醒" })])));
      await Promise.resolve();
    });
    const region = await attentionRegion();
    expect(within(region).getByText("重新打开后的提醒")).toBeTruthy();
    expect(screen.queryByText("隐藏期间的旧提醒")).toBeNull();
  });

  it("ignores a late changes response after unmount without crashing or touching the document", async () => {
    const gate = deferred<FakeReply>();
    env.changes = () => gate.promise;
    const view = renderHome();
    await screen.findByText("最近对话");
    await waitFor(() => expect(callsTo(CHANGES_PATH)).toHaveLength(1));
    view.unmount();
    await act(async () => {
      gate.resolve(okReply(ledgerPage([attention({ changeId: "chg_after_unmount", title: "卸载后迟到提醒" })])));
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain("卸载后迟到提醒");
  });
});

describe("Home regression with attention changes present", () => {
  it("keeps pending-proposal inbox, session alerts opening, toolbar order, CoreMemory and ToolCapabilities entries intact", async () => {
    env.home = () => okReply(homeSnapshot([MEMORY_PROPOSAL]));
    env.alerts = () => okReply([SESSION_ALERT]);
    env.changes = () => okReply(ledgerPage([ATT_URGENT]));
    const { openSession } = renderHome();

    const region = await attentionRegion();
    const alerts = await alertsRegion();
    const inbox = await screen.findByRole("region", { name: /待你确认的记忆建议/ });
    expect(inbox.nextElementSibling).toBe(alerts);
    expect(alerts.nextElementSibling).toBe(region);
    expect(region.nextElementSibling?.className).toContain("sf-hm-desk");
    expect(region.nextElementSibling?.textContent).toContain("最近对话");

    // Pending-proposal inbox still renders its text and existing actions.
    expect(within(inbox).getByText(MEMORY_PROPOSAL.text)).toBeTruthy();
    expect(within(inbox).getAllByRole("button", { name: "核对并保存" })).toHaveLength(1);
    expect(within(inbox).getAllByRole("button", { name: "忽略" })).toHaveLength(1);
    expect(within(inbox).getAllByRole("button", { name: "查看原对话" })).toHaveLength(1);

    // Session alert keeps its guarded native open-session button and works exactly as before.
    fireEvent.click(within(alerts).getByRole("button", { name: "打开会话" }));
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenLastCalledWith("session-approval");

    // Attention region stays read-only even with inbox/alerts present.
    expect(within(region).queryAllByRole("button")).toHaveLength(0);
    expect(within(region).getByText("紧急审批提醒")).toBeTruthy();
    expect(within(region).getByText("需你处理")).toBeTruthy();

    const tools = Array.from(document.querySelectorAll(".sf-hm-tools button")).map((button) => button.textContent);
    expect(tools).toEqual(["历史对话", "记录", "主页对话设置", "她的自我", "核心记忆", "工具能力", "审计账本"]);

    fireEvent.click(screen.getByRole("button", { name: "核心记忆" }));
    const memoryDialog = await screen.findByRole("dialog", { name: "她的核心记忆" });
    expect(within(memoryDialog).getByTestId("core-memory-panel")).toBeTruthy();
    fireEvent.click(within(memoryDialog).getByRole("button", { name: /关闭/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "她的核心记忆" })).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "工具能力" }));
    const toolsDialog = await screen.findByRole("dialog", { name: "工具能力" });
    expect(within(toolsDialog).getByTestId("capability-center")).toBeTruthy();
    fireEvent.click(within(toolsDialog).getByRole("button", { name: /关闭/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "工具能力" })).toBeNull());

    // Only read-only GETs; no ack/approve/answer/delete mutations were issued.
    expect(env.calls.every((call) => call.method === "GET")).toBe(true);
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    expect(env.calls.filter((call) => /ack|approve|resolve|answer|dismiss/i.test(call.path))).toHaveLength(0);
  });

  it("fetchAttentionChanges returns only attention entries in server order and passes failures through", async () => {
    env.changes = () => okReply(ledgerPage([ATT_LOW, ATT_URGENT]));
    const ok = await fetchAttentionChanges();
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.data.map((item) => item.changeId)).toEqual(["chg_att_low", "chg_att_urgent"]);
      expect(ok.data.every((item) => item.source === "attention" && item.visibility === "owner")).toBe(true);
    }
    expect(callsTo(CHANGES_PATH)).toHaveLength(1);
    expect(callsTo(CHANGES_PATH)[0]!.search).toBe("?limit=50");

    env.changes = () => failReply(503, "CHANGES_UNAVAILABLE", "raw-backend-detail");
    const failed = await fetchAttentionChanges();
    expect(failed).toMatchObject({ ok: false, code: "CHANGES_UNAVAILABLE" });
  });
});
