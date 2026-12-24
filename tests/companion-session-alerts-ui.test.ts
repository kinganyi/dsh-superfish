// @vitest-environment jsdom
/**
 * Phase II P4 — SuperFish Home "会话提醒" center (jsdom).
 *
 * Mounts the real Home / SessionAlertsCenter and stubs only the HTTP boundary plus the native
 * `openSession` handler. Fixtures are synthetic; no real DSH session is opened.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeSnapshot } from "../src/domain/home.ts";
import type { CompanionPendingProposal } from "../src/domain/companion.ts";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { Home } from "../src/client/companion/Home.tsx";
import {
  SessionAlertsCenter,
  SESSION_ALERT_KIND_LABELS,
  SESSION_ALERT_OPEN_FAILED,
  SESSION_ALERT_OPEN_UNAVAILABLE,
} from "../src/client/companion/SessionAlertsCenter.tsx";
import type { SessionAlertView } from "../src/domain/session-alert-view.ts";
import type { OpenSessionHandler } from "../src/client/utils/sessionOpen.ts";

const HOME_PATH = "/superfish/api/companion";
const ALERTS_PATH = "/superfish/api/companion/session-alerts";
const CAPABILITY_GRANT_REQUESTS_PATH = "/superfish/api/companion/tool-capabilities/owner/requests";
const T0 = Date.UTC(2026, 11, 22, 4, 0, 0);

const FIVE_ALERTS: readonly SessionAlertView[] = [
  {
    id: "a-approval", kind: "waiting_approval", hostSessionId: "session-approval", title: "潮汐观测计划",
    priority: 10, createdAt: T0 - 60_000, updatedAt: T0 - 30_000, revision: 2,
  },
  {
    id: "a-error", kind: "error", hostSessionId: "session-error", title: "出海检查",
    priority: 20, createdAt: T0 - 50_000, updatedAt: T0 - 20_000, revision: 1,
  },
  {
    id: "a-answer", kind: "waiting_answer", hostSessionId: "session:answer_1.2-3", title: "航标坐标核对",
    priority: 30, createdAt: T0 - 40_000, updatedAt: T0 - 10_000, revision: 1,
  },
  {
    id: "a-interrupted", kind: "interrupted", hostSessionId: "session-interrupted",
    priority: 40, createdAt: T0 - 30_000, updatedAt: T0 - 5_000, revision: 1,
  },
  {
    id: "a-completed", kind: "completed", hostSessionId: "session-completed", title: "整理航标资料",
    priority: 50, createdAt: T0 - 20_000, updatedAt: T0 - 1_000, revision: 1,
  },
];

const MEMORY_PROPOSAL: CompanionPendingProposal = {
  messageId: "cm_fixture_mem", threadId: "ct_fixture_tides", threadTitle: "潮汐观测计划", kind: "memory",
  text: "潮汐航标在海岸东侧。", createdAt: "2026-12-21T08:00:00.000Z",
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

type FakeReply = { readonly status: number; readonly body: unknown };
type ReplyFactory = () => FakeReply | Promise<FakeReply>;
interface CapturedRequest { readonly path: string; readonly url: string; readonly method: string; readonly body: unknown }

const env = {
  calls: [] as CapturedRequest[],
  home: (() => okReply(homeSnapshot())) as ReplyFactory,
  alerts: (() => okReply([])) as ReplyFactory,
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
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
    }
    const parsed = new URL(url, "http://127.0.0.1");
    env.calls.push({ path: parsed.pathname, url, method, body: parsedBody });
    let reply: FakeReply;
    if (parsed.pathname === HOME_PATH && method === "GET") reply = await env.home();
    else if (parsed.pathname === ALERTS_PATH && method === "GET") reply = await env.alerts();
    // O5: Home also mounts CapabilityGrantRequestsSection on first screen -> one extra GET for
    // pending one-shot capability grant requests; an empty list renders nothing.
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
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function renderHome(options: { readonly openSession?: OpenSessionHandler; readonly omitOpenSession?: boolean } = {}) {
  const openSession = options.openSession ?? vi.fn<OpenSessionHandler>(() => ({ ok: true }));
  const props: Record<string, unknown> = {
    active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
  };
  if (!options.omitOpenSession) props.openSession = openSession;
  const view = render(createElement(FeedbackLayer, null, createElement(Home, props as never)));
  return { ...view, openSession };
}

async function alertsRegion(): Promise<HTMLElement> {
  return screen.findByRole("region", { name: /会话提醒/ });
}

beforeEach(() => {
  installFetch();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
  delete (window as unknown as Record<string, unknown>).__pwned;
  delete (window as unknown as Record<string, unknown>).__pwned2;
  delete (window as unknown as Record<string, unknown>).__pwned3;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Session alerts center — read-only rendering", () => {
  it("renders the section only with active alerts: count, all five kind labels, title fallback, priority, time and one button per openable alert", async () => {
    env.alerts = () => okReply(FIVE_ALERTS);
    const { openSession } = renderHome();
    const region = await alertsRegion();
    expect(within(region).getByRole("heading", { name: /会话提醒\s*\(5\)/ })).toBeTruthy();
    expect(within(region).getByTitle("5 条会话提醒").textContent).toBe("(5)");
    for (const label of Object.values(SESSION_ALERT_KIND_LABELS)) {
      expect(within(region).getByText(label)).toBeTruthy();
    }
    expect(SESSION_ALERT_KIND_LABELS.waiting_answer).toBe("等待回答");
    expect(SESSION_ALERT_KIND_LABELS.waiting_approval).toBe("等待审批");
    expect(SESSION_ALERT_KIND_LABELS.completed).toBe("已完成");
    expect(SESSION_ALERT_KIND_LABELS.interrupted).toBe("已中断");
    expect(SESSION_ALERT_KIND_LABELS.error).toBe("出错");
    expect(within(region).getByText("潮汐观测计划")).toBeTruthy();
    expect(within(region).getByText("出海检查")).toBeTruthy();
    expect(within(region).getByText("航标坐标核对")).toBeTruthy();
    expect(within(region).getByText("未命名会话")).toBeTruthy();
    expect(within(region).getByText("整理航标资料")).toBeTruthy();
    for (const priority of [10, 20, 30, 40, 50]) {
      expect(within(region).getByText(`优先级 ${priority}`)).toBeTruthy();
    }
    const times = region.querySelectorAll("time");
    expect(times).toHaveLength(5);
    for (let i = 0; i < times.length; i += 1) {
      expect(times[i]!.getAttribute("datetime")).toBe(new Date(FIVE_ALERTS[i]!.updatedAt).toISOString());
      expect(times[i]!.textContent).toMatch(/\d{2}-\d{2} \d{2}:\d{2}/);
    }
    const buttons = within(region).getAllByRole("button", { name: "打开会话" });
    expect(buttons).toHaveLength(5);
    for (const button of buttons) {
      expect(button.getAttribute("type")).toBe("button");
      expect(button.getAttribute("aria-describedby")).toBeTruthy();
    }
    expect(within(region).queryByRole("button", { name: /回答|批准|批准|发送|忽略|删除|关闭/ })).toBeNull();
    expect(within(region).getByText("只打开原会话；回答、审批请在 DSH 中处理。")).toBeTruthy();
    // Rendering never opens anything by itself.
    expect(openSession).not.toHaveBeenCalled();
    // Four read-only GETs: home snapshot, session alerts, change ledger and the O5 capability
    // grant requests list that Home now mounts on the first screen.
    await waitFor(() => expect(callsTo(CAPABILITY_GRANT_REQUESTS_PATH)).toHaveLength(1));
    expect(callsTo(CAPABILITY_GRANT_REQUESTS_PATH)).toHaveLength(1);
    expect(env.calls).toHaveLength(4);
    expect(env.calls.every((call) => call.method === "GET")).toBe(true);
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
    expect(callsTo("/superfish/api/companion/changes")).toHaveLength(1);
  });

  it("never renders sensitive or extraneous fields even if the server mistakenly includes them", async () => {
    const tainted = [{
      ...FIVE_ALERTS[0]!,
      cwd: "C:\\TOPSECRET_CWD",
      questions: [{ question: "TOPSECRET_QUESTION_BODY", options: ["TOPSECRET_OPTION"] }],
      error: { message: "TOPSECRET_ERROR_MESSAGE", code: "TOPSECRET_ERROR_CODE" },
      toolName: "TOPSECRET_TOOL_NAME", reason: "TOPSECRET_REASON", origin: "TOPSECRET_ORIGIN",
      pendingRef: "TOPSECRET_PENDING_REF", status: "resolved", key: "TOPSECRET_KEY",
      sessionId: "TOPSECRET_SESSION_ID", turn: 9, resolvedAt: 12345, resolvedBy: "TOPSECRET_RESOLVER",
      body: "TOPSECRET_BODY", questionCount: 7,
    }];
    env.alerts = () => okReply(tainted);
    renderHome();
    const region = await alertsRegion();
    const text = document.body.textContent ?? "";
    for (const marker of [
      "TOPSECRET_CWD", "TOPSECRET_QUESTION_BODY", "TOPSECRET_OPTION", "TOPSECRET_ERROR_MESSAGE",
      "TOPSECRET_ERROR_CODE", "TOPSECRET_TOOL_NAME", "TOPSECRET_REASON", "TOPSECRET_ORIGIN",
      "TOPSECRET_PENDING_REF", "TOPSECRET_KEY", "TOPSECRET_SESSION_ID", "TOPSECRET_RESOLVER",
      "TOPSECRET_BODY",
    ]) {
      expect(text).not.toContain(marker);
    }
    expect(within(region).getByText("潮汐观测计划")).toBeTruthy();
    expect(region.querySelector("[data-kind]")?.getAttribute("data-kind")).toBe("waiting_approval");
    expect(region.textContent).not.toContain("resolved");
  });

  it("drops malformed DTO items and tolerates a legacy/malformed payload without crashing the home page", async () => {
    env.alerts = () => okReply([
      { ...FIVE_ALERTS[0] },
      { id: "wrong-kind", kind: "unknown_kind", hostSessionId: "session-x", priority: 1, createdAt: 1, updatedAt: 1, revision: 1 },
      { id: "missing-fields", kind: "completed", hostSessionId: "session-x" },
      null,
      { ...FIVE_ALERTS[1]!, id: "a-approval" }, // duplicate id
    ]);
    renderHome();
    const region = await alertsRegion();
    expect(within(region).getAllByRole("button", { name: "打开会话" })).toHaveLength(1);
    expect(within(region).getByRole("heading", { name: /会话提醒\s*\(1\)/ })).toBeTruthy();

    cleanup();
    env.alerts = () => okReply({ alerts: FIVE_ALERTS });
    renderHome();
    await screen.findByText("最近对话");
    expect(screen.queryByRole("region", { name: /会话提醒/ })).toBeNull();
  });

  it("renders hostile titles as inert text and never injects markup or runs script", async () => {
    const hostile = '<img src=x onerror="window.__pwned=1">潮汐<script>window.__pwned2=1</script><b>粗体</b>';
    env.alerts = () => okReply([{ ...FIVE_ALERTS[0]!, title: hostile }]);
    renderHome();
    const region = await alertsRegion();
    expect(within(region).getByText(hostile)).toBeTruthy();
    expect(region.querySelector("img")).toBeNull();
    expect(region.querySelector("script")).toBeNull();
    expect(region.querySelector("b")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    expect((window as unknown as Record<string, unknown>).__pwned2).toBeUndefined();
  });
});

describe("打开会话 — native openSession only, no writes", () => {
  it("each button calls the native handler exactly once with the exact hostSessionId and performs no fetch/write/ack", async () => {
    env.alerts = () => okReply(FIVE_ALERTS);
    const windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
    const { openSession } = renderHome();
    const region = await alertsRegion();
    await waitFor(() => expect(callsTo(CAPABILITY_GRANT_REQUESTS_PATH)).toHaveLength(1));
    const before = env.calls.length;

    const approvalButton = within(region).getAllByRole("button", { name: "打开会话" })[0]!;
    await act(async () => { fireEvent.click(approvalButton); await Promise.resolve(); });
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenLastCalledWith("session-approval");

    const answerItem = within(region).getByText("航标坐标核对").closest("li")!;
    await act(async () => { fireEvent.click(within(answerItem).getByRole("button", { name: "打开会话" })); await Promise.resolve(); });
    expect(openSession).toHaveBeenCalledTimes(2);
    expect(openSession).toHaveBeenLastCalledWith("session:answer_1.2-3");

    const completedItem = within(region).getByText("整理航标资料").closest("li")!;
    await act(async () => { fireEvent.click(within(completedItem).getByRole("button", { name: "打开会话" })); await Promise.resolve(); });
    expect(openSession).toHaveBeenCalledTimes(3);
    expect(openSession).toHaveBeenLastCalledWith("session-completed");

    // Opening never calls the network, never opens a window/URL, and never changes the reminders.
    expect(env.calls.length).toBe(before);
    expect(env.calls.every((call) => call.method === "GET")).toBe(true);
    expect(windowOpen).not.toHaveBeenCalled();
    expect(within(region).getAllByRole("button", { name: "打开会话" })).toHaveLength(5);
    expect(within(region).queryByRole("alert")).toBeNull();
  });

  it("shows a fixed safe notice when openSession returns {ok:false,message} and never displays the handler message", async () => {
    env.alerts = () => okReply(FIVE_ALERTS);
    const openSession = vi.fn<OpenSessionHandler>(() => ({ ok: false, message: "TOPSECRET_HANDLER_MESSAGE" }));
    renderHome({ openSession });
    const region = await alertsRegion();
    await waitFor(() => expect(callsTo(CAPABILITY_GRANT_REQUESTS_PATH)).toHaveLength(1));
    const before = env.calls.length;
    fireEvent.click(within(region).getAllByRole("button", { name: "打开会话" })[0]!);
    const alert = await within(region).findByRole("alert");
    expect(alert.textContent).toBe(SESSION_ALERT_OPEN_FAILED);
    expect(document.body.textContent).not.toContain("TOPSECRET_HANDLER_MESSAGE");
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(within(region).getAllByRole("button", { name: "打开会话" })).toHaveLength(5);
    expect(env.calls.length).toBe(before);
  });

  it("shows the same fixed notice when openSession throws, keeps rendering, and leaks no exception text", async () => {
    env.alerts = () => okReply(FIVE_ALERTS);
    const openSession = vi.fn<OpenSessionHandler>(() => { throw new Error("TOPSECRET_THROWN_DETAIL"); });
    renderHome({ openSession });
    const region = await alertsRegion();
    fireEvent.click(within(region).getAllByRole("button", { name: "打开会话" })[0]!);
    const alert = await within(region).findByRole("alert");
    expect(alert.textContent).toBe(SESSION_ALERT_OPEN_FAILED);
    expect(document.body.textContent).not.toContain("TOPSECRET_THROWN_DETAIL");
    expect(within(region).getByText("潮汐观测计划")).toBeTruthy();
    expect(within(region).getAllByRole("button", { name: "打开会话" })).toHaveLength(5);
    expect(openSession).toHaveBeenCalledTimes(1);
  });

  it("shows a safe unavailable notice when no openSession handler is provided and does not crash", async () => {
    env.alerts = () => okReply(FIVE_ALERTS);
    renderHome({ omitOpenSession: true });
    const region = await alertsRegion();
    fireEvent.click(within(region).getAllByRole("button", { name: "打开会话" })[2]!);
    const alert = await within(region).findByRole("alert");
    expect(alert.textContent).toBe(SESSION_ALERT_OPEN_UNAVAILABLE);
    expect(within(region).getByText("航标坐标核对")).toBeTruthy();
  });

  it("never renders an open button or calls openSession for unsafe/empty/overlong hostSessionIds", async () => {
    const badIds = [
      "", "session with space", "../../etc/passwd", "javascript:alert(1)",
      "<img src=x onerror=window.__pwned=1>", "x".repeat(257), "session-ok\nnext", "https://evil.example/x",
    ];
    env.alerts = () => okReply(badIds.map((hostSessionId, index) => ({
      id: `bad-${index}`, kind: "waiting_approval" as const, hostSessionId, title: `坏标识 ${index}`,
      priority: 10, createdAt: T0 + index, updatedAt: T0 + index, revision: 1,
    })));
    const { openSession } = renderHome();
    const region = await alertsRegion();
    expect(within(region).queryAllByRole("button", { name: /打开会话/ })).toHaveLength(0);
    expect(within(region).getAllByText("该提醒没有可打开的会话")).toHaveLength(badIds.length);
    const text = document.body.textContent ?? "";
    for (const bad of badIds) {
      if (bad.length > 0) expect(text).not.toContain(bad);
    }
    expect(document.querySelector("img")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    expect(openSession).not.toHaveBeenCalled();
    expect(within(region).getByText("坏标识 0")).toBeTruthy();
  });

  it("accepts safe ids containing colon/underscore/dot/dash up to 256 chars and passes them through unchanged", async () => {
    const safe256 = "a".repeat(256);
    env.alerts = () => okReply([
      { ...FIVE_ALERTS[0]!, id: "safe-1", hostSessionId: "session:abc_def.1-2", title: "安全标识一" },
      { ...FIVE_ALERTS[0]!, id: "safe-2", hostSessionId: safe256, title: "安全标识二" },
      { ...FIVE_ALERTS[0]!, id: "unsafe-3", hostSessionId: "b".repeat(257), title: "超长标识" },
    ]);
    const { openSession } = renderHome();
    const region = await alertsRegion();
    const buttons = within(region).getAllByRole("button", { name: "打开会话" });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]!);
    fireEvent.click(buttons[1]!);
    expect(openSession.mock.calls.map((call) => call[0])).toEqual(["session:abc_def.1-2", safe256]);
    expect(openSession).toHaveBeenCalledTimes(2);
  });

  it("stops the open click from bubbling, so no surrounding/other action handler fires", () => {
    const parentClick = vi.fn();
    const openSession = vi.fn<OpenSessionHandler>(() => ({ ok: true }));
    render(createElement("div", { onClick: parentClick },
      createElement(SessionAlertsCenter, { alerts: [FIVE_ALERTS[0]!], openSession })));
    const button = screen.getByRole("button", { name: "打开会话" });
    fireEvent.click(button);
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith("session-approval");
    expect(parentClick).not.toHaveBeenCalled();
  });
});

describe("visibility, failures and Home refresh coupling", () => {
  it("hides the whole section when there are no alerts and leaves existing Home content intact", async () => {
    env.alerts = () => okReply([]);
    renderHome();
    await screen.findByText("最近对话");
    expect(screen.queryByRole("region", { name: /会话提醒/ })).toBeNull();
    expect(screen.queryByText(/会话提醒/)).toBeNull();
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
    expect(callsTo(HOME_PATH)).toHaveLength(1);
  });

  it("keeps Home healthy when the alerts endpoint fails (500) or its fetch rejects", async () => {
    env.alerts = () => failReply(500, "SESSION_ALERTS_UNAVAILABLE", "TOPSECRET_ALERTS_BACKEND_MESSAGE");
    renderHome();
    await screen.findByText("最近对话");
    expect(screen.queryByRole("region", { name: /会话提醒/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("TOPSECRET_ALERTS_BACKEND_MESSAGE");
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);

    cleanup();
    env.calls = [];
    env.alerts = () => { throw new Error("TOPSECRET_NETWORK_THROW"); };
    renderHome();
    await screen.findByText("最近对话");
    expect(screen.queryByRole("region", { name: /会话提醒/ })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("TOPSECRET_NETWORK_THROW");
  });

  it("starts home and alerts in parallel; a pending alerts fetch never blocks Home, and late alerts appear without another home fetch", async () => {
    const alertsGate = deferred<FakeReply>();
    env.alerts = () => alertsGate.promise;
    renderHome();
    await screen.findByText("最近对话");
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
    expect(screen.queryByRole("region", { name: /会话提醒/ })).toBeNull();

    await act(async () => { alertsGate.resolve(okReply(FIVE_ALERTS)); await Promise.resolve(); });
    const region = await alertsRegion();
    expect(within(region).getByText("航标坐标核对")).toBeTruthy();
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
  });

  it("also requests both endpoints before a slow home snapshot resolves; alerts wait for Home and render together", async () => {
    const homeGate = deferred<FakeReply>();
    env.home = () => homeGate.promise;
    env.alerts = () => okReply(FIVE_ALERTS);
    renderHome();
    await waitFor(() => expect(callsTo(HOME_PATH)).toHaveLength(1));
    await waitFor(() => expect(callsTo(ALERTS_PATH)).toHaveLength(1));
    expect(screen.queryByRole("region", { name: /会话提醒/ })).toBeNull();
    await act(async () => { homeGate.resolve(okReply(homeSnapshot())); await Promise.resolve(); });
    await screen.findByText("最近对话");
    const region = await alertsRegion();
    expect(within(region).getByRole("heading", { name: /会话提醒\s*\(5\)/ })).toBeTruthy();
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
  });

  it("rides Home's single 30 s polling refresh for both home and alerts (no extra alerts timer)", async () => {
    vi.useFakeTimers();
    env.alerts = () => okReply(FIVE_ALERTS);
    renderHome();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);
    expect(screen.getByRole("region", { name: /会话提醒/ })).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(callsTo(HOME_PATH)).toHaveLength(1);
    expect(callsTo(ALERTS_PATH)).toHaveLength(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(callsTo(HOME_PATH)).toHaveLength(2);
    expect(callsTo(ALERTS_PATH)).toHaveLength(2);
    expect(callsTo(HOME_PATH).every((call) => call.method === "GET")).toBe(true);
    expect(callsTo(ALERTS_PATH).every((call) => call.method === "GET")).toBe(true);
  });
});

describe("Home regression with alerts present", () => {
  it("keeps the existing inbox, toolbar button order, CoreMemory and ToolCapabilities entries and desk layout", async () => {
    env.home = () => okReply(homeSnapshot([MEMORY_PROPOSAL]));
    env.alerts = () => okReply(FIVE_ALERTS);
    const { openSession } = renderHome();
    const region = await alertsRegion();
    const inbox = await screen.findByRole("region", { name: /待你确认的记忆建议/ });
    expect(within(inbox).getByText("潮汐航标在海岸东侧。")).toBeTruthy();
    expect(within(inbox).getAllByRole("button", { name: "核对并保存" })).toHaveLength(1);
    expect(within(inbox).getAllByRole("button", { name: "查看原对话" })).toHaveLength(1);

    // New alerts section sits below the pending-proposal inbox and above the two-column desk.
    expect(inbox.nextElementSibling).toBe(region);
    expect(region.nextElementSibling?.className).toContain("sf-hm-desk");
    expect(region.nextElementSibling?.textContent).toContain("最近对话");

    const tools = Array.from(document.querySelectorAll(".sf-hm-tools button")).map((b) => b.textContent);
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

    expect(openSession).not.toHaveBeenCalled();
    expect(within(region).getAllByRole("button", { name: "打开会话" })).toHaveLength(5);
  });
});
