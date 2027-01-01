// @vitest-environment jsdom
/**
 * p1-shell / task-16 acceptance:
 * - real corner badge count (ready + high-risk approvals), anchored on the 超级肥鱼 tab,
 *   accessible name with the exact count, 99+ cap, and a landing that lists the same rows;
 * - brand mark + settings wake entry navigate to 日常总控 with chat focus;
 * - legacy navigation protocol and 「管理她」 stay available;
 * - default daily conversation never silently picks a project-bound session;
 * - whole-shell feedback uses the independent Feedback layer and shell type roles use vars.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StageN1Shell } from "../src/client/stage-n1/shell/index.tsx";
import { AppearanceProvider } from "../src/client/stage-n1/shell/Appearance.tsx";
import { shellStyles } from "../src/client/stage-n1/shell/shellStyles.ts";
import { StarEntry } from "../src/client/stage-n1/shell/StarEntry.tsx";
import { FiveShellSettingsPage } from "../src/client/stage-n1/shell/ShellFiveBridge.tsx";
import {
  APPROVAL_WINDOW_LIMIT,
  formatPendingBadgeCount,
  pendingBadgeAriaLabel,
  pendingBadgeTitle,
  READY_WINDOW_LIMIT,
  summarizePendingResponses,
} from "../src/client/stage-n1/shell/pendingResponses.ts";
import {
  isDefaultSelfSessionCandidate,
  isProjectBoundSession,
  pickDefaultSelfSession,
} from "../src/client/stage-n1/shell/sessionTarget.ts";
import {
  mapCredentialsDispatch,
  mapPendingResponsesDispatch,
  mapSoulNavTarget,
} from "../src/client/stage-n1/shell/soulNavMapper.ts";
import {
  SF_NAVIGATE_EVENT,
  clearDeepLinkQueue,
  peekDeepLinkQueue,
  sfNavEventTarget,
} from "../src/client/platform/navigator.ts";
import { clearSuperfishCache, notifySuperfishCachePath } from "../src/client/cache.ts";
import { HOME_COPY } from "../src/client/home/homeModel.ts";
import type { SessionDto } from "../src/client/api.ts";
import { createMainWithWorkspace } from "../src/client/index.tsx";
import { installSoulShellMockFetch, type SoulShellMockController } from "./soul-shell-mock-fetch";

let ctrl: SoulShellMockController;

const ANALYSIS_OVERVIEW = {
  vaultTotalDocs: 0,
  vaultAnalyzedDocs: 0,
  corpusTotalSegments: 0,
  corpusTriagedSegments: 0,
  corpusHighValueSegments: 0,
  corpusJunkSegments: 0,
  analystSessionsExcluded: 0,
  recentBatches: [],
};

const APPROVAL = {
  approvalId: "apr-shell-1",
  subjectKind: "tool",
  subjectId: "tool-1",
  headline: "对外发送前三思",
  requestedBy: "worker:claude",
  requestedAt: "2026-12-30T08:00:00.000Z",
  note: "需要人工确认后才会执行。",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: status >= 200 && status < 300, data, error: null, meta: { ts: "2026-12-31T08:00:00.000Z", durationMs: 1 } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function rawUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return (input as Request).url;
}

function methodOf(input: RequestInfo | URL, init?: RequestInit): string {
  return String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
}

/** Override just GET /evolution/inbox while delegating every other route to the shared mock. */
function overrideInbox(data: unknown): void {
  const orig = ctrl.fetchMock.getMockImplementation()!;
  ctrl.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = rawUrl(input);
    if (methodOf(input, init) === "GET" && url.includes("/evolution/inbox")) return json(data);
    return orig(input, init);
  });
}

/** Override just GET /sessions while delegating every other route to the shared mock. */
function overrideSessions(sessions: readonly SessionDto[]): void {
  const orig = ctrl.fetchMock.getMockImplementation()!;
  ctrl.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = rawUrl(input);
    if (methodOf(input, init) === "GET" && new URL(url, "http://localhost").pathname.endsWith("/sessions")) {
      return json(sessions);
    }
    return orig(input, init);
  });
}

/** Override GET /onboarding/guide-preferences only (shared mock leaves the rest intact). */
function overrideGuidePreferences(overrides: Record<string, unknown> = {}): void {
  const orig = ctrl.fetchMock.getMockImplementation()!;
  ctrl.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = rawUrl(input);
    const pathname = new URL(url, "http://localhost").pathname;
    if (methodOf(input, init) === "GET" && pathname.endsWith("/onboarding/guide-preferences")) {
      return json({
        preferences: {
          schema_version: 1,
          version: "phase1",
          guide_intro_seen: false,
          guide_intro_version: null,
          guide_intro_seen_at: null,
          card_dismissed: false,
          card_dismissed_version: null,
          card_dismissed_at: null,
          card_completed: false,
          card_completed_version: null,
          card_completed_at: null,
          active_task: null,
          task_pointers: { project: null, memory: null, corpus: null },
          run_history: [],
          updated_at: "2026-12-31T08:00:00.000Z",
          ...overrides,
        },
        currentVersion: "phase1",
      });
    }
    return orig(input, init);
  });
}

interface DailyStubOptions {
  session: { hostSessionId: string; title: string; botId: string } | null;
  openFailMessage?: string;
}

/** Mock the four IN-026 `/home/daily-session*` endpoints on top of the shared shell mock. */
function overrideDailyEndpoints(opts: DailyStubOptions): { state: { session: { hostSessionId: string; title: string; botId: string } | null } } {
  const orig = ctrl.fetchMock.getMockImplementation()!;
  const state = { session: opts.session ? { ...opts.session } : null };
  ctrl.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = rawUrl(input);
    const method = methodOf(input, init);
    const u = new URL(url, "http://localhost");
    const path = u.pathname.replace(/^\/superfish\/api/, "");
    if (path === "/home/daily-session" && method === "GET") return json({ session: state.session });
    if (path === "/home/daily-session/messages" && method === "GET") {
      const sid = u.searchParams.get("sessionId");
      if (!state.session || state.session.hostSessionId !== sid) {
        return json({ message: "目标会话不是超级肥鱼当前可用的普通会话。" }, 403);
      }
      return json({ sessionId: sid, messages: [], lastSeq: -1 });
    }
    if (path === "/home/daily-session/open" && method === "POST") {
      if (opts.openFailMessage) {
        return new Response(
          JSON.stringify({ ok: false, data: null, error: { code: "DAILY_SESSION_OPEN_FAILED", message: opts.openFailMessage }, meta: { ts: "2026-12-31T08:00:00.000Z", durationMs: 1 } }),
          { status: 503, headers: { "content-type": "application/json" } },
        );
      }
      if (!state.session) state.session = { hostSessionId: "host-daily-created", title: "超级肥鱼日常会话", botId: "bot_flagship" };
      const reqBody = typeof init?.body === "string" ? JSON.parse(init.body) as { requestId?: string } : {};
      return json({ session: state.session, reused: false, created: true, requestId: reqBody.requestId });
    }
    if (path === "/home/daily-session/send" && method === "POST") {
      const reqBody = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
      return json({ admitted: true, sessionId: state.session?.hostSessionId, requestId: reqBody.requestId, message: "已入队", deduplicated: false });
    }
    return orig(input, init);
  });
  return { state };
}

function fetchCallsTo(fetchMock: ReturnType<typeof vi.fn>, path: string, method: string): Array<Record<string, unknown>> {
  return fetchMock.mock.calls
    .filter(([u, init]) => {
      const p = new URL(String(u), "http://localhost").pathname.replace(/^\/superfish\/api/, "");
      return p === path && String((init as RequestInit | undefined)?.method ?? "GET").toUpperCase() === method;
    })
    .map(([, init]) => (init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {}));
}

function mountShell(props: Partial<Parameters<typeof StageN1Shell>[0]> = {}) {
  const openSession = vi.fn();
  const view = render(
    <AppearanceProvider mode="light">
      <StageN1Shell
        openSession={openSession}
        settingsPage={<FiveShellSettingsPage isActive={true} />}
        {...props}
      />
    </AppearanceProvider>,
  );
  return { ...view, openSession };
}

const topbar = (): HTMLElement => document.querySelector("header.sf-soul-topbar") as HTMLElement;
const panel = (id: string): HTMLElement => document.getElementById(`sf-soul-panel-${id}`) as HTMLElement;
const inPanel = (id: string) => within(panel(id));
const topTab = (id: string): HTMLElement => document.getElementById(`sf-soul-tab-${id}`) as HTMLElement;

function baseSession(overrides: Partial<SessionDto> & Record<string, unknown> = {}): SessionDto {
  return {
    sessionUid: "su-default",
    host: "dsh",
    sessionId: "host-default",
    botId: "bot_flagship",
    botName: "超级肥鱼",
    projectId: null,
    projectKey: null,
    streamId: null,
    parentSessionUid: null,
    cwd: null,
    title: null,
    status: "idle",
    timelineSummary: null,
    openedAt: "2026-12-30T07:00:00.000Z",
    lastSeenAt: "2026-12-30T08:00:00.000Z",
    closedAt: null,
    ...(overrides as Partial<SessionDto>),
  };
}

function emit(target: unknown): void {
  act(() => {
    sfNavEventTarget.dispatchEvent(new CustomEvent(SF_NAVIGATE_EVENT, { detail: target }));
  });
}

beforeEach(() => {
  cleanup();
  clearDeepLinkQueue();
  clearSuperfishCache();
  window.history.replaceState(null, "", "/");
  try {
    window.localStorage.clear();
    window.sessionStorage.clear();
  } catch { /* ignore storage */ }
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  ctrl = installSoulShellMockFetch({ pendingCount: 0 });
});

afterEach(() => {
  cleanup();
  clearDeepLinkQueue();
  clearSuperfishCache();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("1. 角标口径与封顶纯函数", () => {
  it("只计 ready 提案与高风险审批；暂缓/异常载荷不计；最新提案取首个有效 id", () => {
    expect(summarizePendingResponses(null)).toEqual({
      count: 0, proposalCount: 0, approvalCount: 0, latestProposalId: null,
      truncated: false, readyWindowFull: false, approvalWindowFull: false,
    });
    expect(summarizePendingResponses({
      ready: [
        { proposalId: "  " },
        { proposalId: " prop-2 " },
        { proposalId: "prop-2" }, // duplicate id
        { proposalId: "prop-done", status: "adopted", readyState: "ready" }, // already handled
        { proposalId: "prop-brew", status: "proposed", readyState: "brewing" }, // not ready
        { proposalId: "prop-3", status: "proposed", readyState: "ready" },
      ],
      highRiskApprovals: [
        { approvalId: "a1", status: "pending" },
        { approvalId: "a1" }, // duplicate id
        { approvalId: "a2", status: "approved" }, // already decided
        { approvalId: "a3", status: "pending" },
      ],
      brewing: [{ proposalId: "b1" }, { proposalId: "b2" }, { proposalId: "b3" }],
    })).toEqual({
      count: 4, proposalCount: 2, approvalCount: 2, latestProposalId: "prop-2",
      truncated: false, readyWindowFull: false, approvalWindowFull: false,
    });
    expect(summarizePendingResponses({ ready: "bad" as unknown as unknown[], highRiskApprovals: null }).count).toBe(0);
  });

  it("窗口未满精确、命中窗口显示可见去重 N+、保留99+兼容；0 不显示；读屏/悬停不声称精确总数", () => {
    expect([READY_WINDOW_LIMIT, APPROVAL_WINDOW_LIMIT]).toEqual([60, 30]);
    expect(formatPendingBadgeCount(0)).toBe("");
    expect(formatPendingBadgeCount(-3)).toBe("");
    expect(formatPendingBadgeCount(0, true)).toBe("");
    expect(formatPendingBadgeCount(1)).toBe("1");
    expect(formatPendingBadgeCount(99)).toBe("99");
    expect(formatPendingBadgeCount(100)).toBe("99+");
    expect(formatPendingBadgeCount(1697)).toBe("99+");
    // Window full: visible deduped N gets the "+" meaning "possibly more", still capped at 99+.
    expect(formatPendingBadgeCount(60, true)).toBe("60+");
    expect(formatPendingBadgeCount(89, true)).toBe("89+");
    expect(formatPendingBadgeCount(90, true)).toBe("90+");
    expect(formatPendingBadgeCount(99, true)).toBe("99+");
    expect(formatPendingBadgeCount(103, true)).toBe("99+");
    expect(pendingBadgeAriaLabel(4)).toBe("她的进化，4 条待回应");
    expect(pendingBadgeAriaLabel(60, true)).toBe("她的进化，当前列出 60 条待回应，可能更多");
    expect(pendingBadgeAriaLabel(89, true)).toBe("她的进化，当前列出 89 条待回应，可能更多");
    expect(pendingBadgeAriaLabel(0, true)).toBe("");
    expect(pendingBadgeTitle(88)).toBe("去她的进化处理 88 条待回应");
    expect(pendingBadgeTitle(90, true)).toContain("当前列出 90 条待回应，可能更多");
    expect(pendingBadgeTitle(90, true)).toContain("待拍板最多列出 60 条");
    expect(pendingBadgeTitle(90, true)).toContain("高风险审批最多列出 30 条");
  });

  it("窗口边界：60+0 / 59+30 / 两满 / 下穿恢复 / 窗口内重复只计可见去重数", () => {
    const ready = (n: number) => Array.from({ length: n }, (_, i) => ({ proposalId: `r-${i}`, status: "proposed", readyState: "ready" }));
    const approvals = (n: number) => Array.from({ length: n }, (_, i) => ({ approvalId: `a-${i}`, status: "pending" }));
    const at60 = summarizePendingResponses({ ready: ready(60), highRiskApprovals: [] });
    expect(at60).toMatchObject({ count: 60, truncated: true, readyWindowFull: true, approvalWindowFull: false });
    expect(formatPendingBadgeCount(at60.count, at60.truncated)).toBe("60+");
    const at8930 = summarizePendingResponses({ ready: ready(59), highRiskApprovals: approvals(30) });
    expect(at8930).toMatchObject({ count: 89, proposalCount: 59, approvalCount: 30, truncated: true, readyWindowFull: false, approvalWindowFull: true });
    expect(formatPendingBadgeCount(at8930.count, at8930.truncated)).toBe("89+");
    const bothFull = summarizePendingResponses({ ready: ready(60), highRiskApprovals: approvals(30) });
    expect(bothFull).toMatchObject({ count: 90, proposalCount: 60, approvalCount: 30, truncated: true, readyWindowFull: true, approvalWindowFull: true });
    expect(formatPendingBadgeCount(bothFull.count, bothFull.truncated)).toBe("90+");
    const below = summarizePendingResponses({ ready: ready(59), highRiskApprovals: approvals(29) });
    expect(below).toMatchObject({ count: 88, truncated: false, readyWindowFull: false, approvalWindowFull: false });
    expect(formatPendingBadgeCount(below.count, below.truncated)).toBe("88");
    // Raw window 60 with one duplicate + one handled row: visible unique pending = 59, still a lower bound.
    const dedupedAtWindow = summarizePendingResponses({
      ready: [...ready(59), { proposalId: "r-0", status: "proposed", readyState: "ready" }],
      highRiskApprovals: [],
    });
    expect(dedupedAtWindow).toMatchObject({ count: 59, truncated: true, readyWindowFull: true });
    expect(formatPendingBadgeCount(dedupedAtWindow.count, dedupedAtWindow.truncated)).toBe("59+");
    const dedupedBelowWindow = summarizePendingResponses({
      ready: [...ready(58), { proposalId: "r-0" }],
      highRiskApprovals: [],
    });
    expect(dedupedBelowWindow).toMatchObject({ count: 58, truncated: false });
    expect(formatPendingBadgeCount(dedupedBelowWindow.count, dedupedBelowWindow.truncated)).toBe("58");
  });

  it("角标落点走旧 growthView=triage 兼容映射（经验分诊=合并审批台），旧 13 类协议保持原字段", () => {
    expect(mapPendingResponsesDispatch(7)).toEqual({
      tab: "evolution",
      homeNav: { subTab: "growth", growthView: "triage", seq: 7 },
    });
    expect(mapSoulNavTarget({ type: "home", focus: "chat" }, 8)).toMatchObject({
      tab: "evolution",
      homeNav: { subTab: "home", focus: "chat", seq: 8 },
    });
    expect(mapSoulNavTarget({ type: "proposal", proposalId: "prop-1" }, 9)).toMatchObject({
      tab: "evolution",
      homeNav: { subTab: "growth", growthView: "stage", proposalId: "prop-1", seq: 9 },
    });
    expect(mapSoulNavTarget({ type: "analysis", groupKind: "corpus_triage" }, 10)).toMatchObject({
      tab: "evolution",
      homeNav: { subTab: "growth", growthView: "batches", groupKind: "corpus_triage", seq: 10 },
    });
  });
});

describe("2. 默认日常会话不误投项目会话", () => {
  it("纯函数：项目绑定（任一项目标识）排除；无项目绑定的旗舰活跃/闲置会话取最新；只剩项目会话返回 null", () => {
    expect(isProjectBoundSession({ projectId: "p-a", projectKey: null })).toBe(true);
    expect(isProjectBoundSession({ projectId: null, projectKey: "ka" })).toBe(true);
    expect(isProjectBoundSession({ projectId: null, projectKey: null, streamId: "stream-1" })).toBe(true);
    expect(isProjectBoundSession({ projectId: "  ", projectKey: " ", streamId: "  " })).toBe(false);
    expect(isProjectBoundSession(null)).toBe(false);
    const bad = [
      baseSession({ sessionId: "host-child", parentSessionUid: "su-parent", lastSeenAt: "2026-12-30T15:01:00.000Z" }),
      baseSession({ sessionId: "host-subagent-host", host: "subagent", lastSeenAt: "2026-12-30T15:02:00.000Z" }),
      baseSession({ sessionId: "host-codex", host: "codex", lastSeenAt: "2026-12-30T15:03:00.000Z" }),
      baseSession({ sessionId: "host-workline", streamId: "stream-1", lastSeenAt: "2026-12-30T15:04:00.000Z" }),
      baseSession({ sessionId: "host-project", projectId: "p-a", lastSeenAt: "2026-12-30T15:05:00.000Z" }),
      baseSession({ sessionId: "host-project-key", projectKey: "ka", lastSeenAt: "2026-12-30T15:06:00.000Z" }),
      baseSession({ sessionId: "host-archived", hostArchived: true, lastSeenAt: "2026-12-30T15:07:00.000Z" }),
      baseSession({ sessionId: "host-blank", hostBlank: 1, lastSeenAt: "2026-12-30T15:08:00.000Z" }),
      baseSession({ sessionId: "host-closed-at", closedAt: "2026-12-30T10:00:00.000Z", lastSeenAt: "2026-12-30T15:09:00.000Z" }),
      baseSession({ sessionId: "host-close-reason", closeReason: "role_provision_failed", lastSeenAt: "2026-12-30T15:10:00.000Z" }),
      baseSession({ sessionId: "host-empty-id", sessionId: "   ", lastSeenAt: "2026-12-30T15:11:00.000Z" }),
      baseSession({ sessionUid: "  ", sessionId: "host-empty-uid", lastSeenAt: "2026-12-30T15:12:00.000Z" }),
    ];
    for (const row of bad) {
      expect(isDefaultSelfSessionCandidate(row, "bot_flagship"), `${String(row.sessionId)} excluded`).toBe(false);
    }
    expect(pickDefaultSelfSession(bad, "bot_flagship")).toBeNull();
    const picked = pickDefaultSelfSession([
      baseSession({ sessionId: "host-project-newest", projectId: "p-a", projectKey: "ka", status: "active", lastSeenAt: "2026-12-30T12:00:00.000Z" }),
      baseSession({ sessionId: "host-child-newer", parentSessionUid: "su-root", status: "active", lastSeenAt: "2026-12-30T12:01:00.000Z" }),
      baseSession({ sessionId: "host-stream-newer", streamId: "stream-1", status: "active", lastSeenAt: "2026-12-30T12:02:00.000Z" }),
      baseSession({ sessionId: "host-other-host-newer", host: "codex", status: "active", lastSeenAt: "2026-12-30T12:03:00.000Z" }),
      baseSession({ sessionId: "host-archived-newer", hostArchived: true, status: "active", lastSeenAt: "2026-12-30T12:04:00.000Z" }),
      baseSession({ sessionId: "host-daily-older", status: "idle", lastSeenAt: "2026-12-30T09:00:00.000Z" }),
      baseSession({ sessionId: "host-daily-newer", status: "active", lastSeenAt: "2026-12-30T10:00:00.000Z" }),
      baseSession({ sessionId: "host-other-bot", botId: "bot_designer", status: "active", lastSeenAt: "2026-12-30T13:00:00.000Z" }),
      baseSession({ sessionId: "host-closed", status: "closed", lastSeenAt: "2026-12-30T14:01:00.000Z" }),
      baseSession({ sessionId: "host-lost", status: "lost", lastSeenAt: "2026-12-30T14:02:00.000Z" }),
    ], "bot_flagship");
    expect(picked).toBe("host-daily-newer");
    expect(pickDefaultSelfSession([
      baseSession({ sessionId: "host-project-only", projectId: "p-a", projectKey: "ka", status: "active" }),
    ], "bot_flagship")).toBeNull();
    expect(pickDefaultSelfSession([baseSession({ sessionId: "host-x" })], "  ")).toBeNull();
  });

  it("真实壳：日常发送只走 /send 到当前日常目标，绝不误投项目会话；完整会话按钮才传当前 hostSessionId", async () => {
    const flagship = (ctrl.s4State.bots.find((b: { isFlagship?: boolean }) => b.isFlagship === true) as { botId?: string } | undefined)?.botId ?? "bot_flagship";
    overrideSessions([
      baseSession({ sessionUid: "su-project", sessionId: "host-project-newest", botId: flagship, projectId: "p-a", projectKey: "ka", status: "active", lastSeenAt: "2026-12-30T12:00:00.000Z", title: "最近项目会话" }),
      baseSession({ sessionUid: "su-daily", sessionId: "host-daily-unbound", botId: flagship, projectId: null, projectKey: null, status: "idle", lastSeenAt: "2026-12-30T09:00:00.000Z", title: "她的日常对话" }),
    ]);
    overrideDailyEndpoints({
      session: { hostSessionId: "host-daily-unbound", title: "她的日常对话", botId: flagship },
    });
    const { openSession } = mountShell();
    fireEvent.click(topTab("evolution"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-chat-empty")).toBeTruthy(), { timeout: 8000 });
    expect(openSession).not.toHaveBeenCalled();

    const input = inPanel("evolution").getByTestId("she-home-chat-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "今晚先对一下发布顺序" } });
    fireEvent.click(inPanel("evolution").getByTestId("she-home-chat-submit"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-enqueued")).toBeTruthy(), { timeout: 8000 });

    const sendBodies = fetchCallsTo(ctrl.fetchMock, "/home/daily-session/send", "POST");
    expect(sendBodies).toHaveLength(1);
    expect(sendBodies[0]!.sessionId).toBe("host-daily-unbound");
    expect(sendBodies[0]!.sessionId).not.toBe("host-project-newest");
    expect(sendBodies[0]!.text).toBe("今晚先对一下发布顺序");
    expect(typeof sendBodies[0]!.requestId).toBe("string");
    expect(inPanel("evolution").getByTestId("she-home-enqueued").textContent).toContain(HOME_COPY.enqueuedLabel);
    expect(openSession).not.toHaveBeenCalled();
    expect(openSession).not.toHaveBeenCalledWith("host-project-newest");
    expect(openSession.mock.calls.every((args) => args[0] !== undefined)).toBe(true);

    // 只有「完整会话（含旧记录）」按钮才调 openSession，且传当前日常目标 ID
    fireEvent.click(inPanel("evolution").getByTestId("she-home-open-session"));
    await waitFor(() => expect(openSession).toHaveBeenCalledTimes(1), { timeout: 8000 });
    expect(openSession).toHaveBeenCalledWith("host-daily-unbound");
    await inPanel("evolution").findByText("已为你打开会话", {}, { timeout: 8000 });
  }, 40000);

  it("真实壳：无可用旗舰日常会话（只有项目会话）时不回退、不假报成功，如实展示失败原因且保稿", async () => {
    const flagship = (ctrl.s4State.bots.find((b: { isFlagship?: boolean }) => b.isFlagship === true) as { botId?: string } | undefined)?.botId ?? "bot_flagship";
    overrideSessions([
      baseSession({ sessionUid: "su-project-only", sessionId: "host-project-only", botId: flagship, projectId: "p-a", projectKey: "ka", status: "active", lastSeenAt: "2026-12-30T12:00:00.000Z" }),
    ]);
    const daily = overrideDailyEndpoints({
      session: null,
      openFailMessage: "未找到处于启用状态的旗舰伙伴，未创建会话。",
    });
    const { openSession } = mountShell();
    emit({ type: "session", sessionId: "host-project-only" });
    expect(openSession).toHaveBeenCalledWith("host-project-only");
    openSession.mockClear();

    fireEvent.click(topTab("evolution"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-no-session")).toBeTruthy(), { timeout: 8000 });
    const input = inPanel("evolution").getByTestId("she-home-chat-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "请只发给日常旗舰" } });
    fireEvent.click(inPanel("evolution").getByTestId("she-home-chat-submit"));

    await waitFor(() => {
      const notice = inPanel("evolution").getByTestId("she-home-chat-notice");
      expect(notice.textContent).toBe(HOME_COPY.sendNoSessionNotice);
      expect(notice.getAttribute("role")).toBe("alert");
    }, { timeout: 8000 });
    expect(daily.state.session).toBeNull();
    expect(input.value).toBe("请只发给日常旗舰");
    expect(openSession).not.toHaveBeenCalled();
    expect(fetchCallsTo(ctrl.fetchMock, "/home/daily-session/send", "POST")).toHaveLength(0);
    expect(fetchCallsTo(ctrl.fetchMock, "/home/daily-session/open", "POST")).toHaveLength(0);
    expect(document.querySelector('.sf-feedback[data-tone="ok"]')).toBeNull();

    // 显式点「开启日常会话」→ 仅按钮触发 POST /open，后端失败如实报原因且仍不打开宿主窗口
    fireEvent.click(inPanel("evolution").getByTestId("she-home-open-daily"));
    await waitFor(() => expect(fetchCallsTo(ctrl.fetchMock, "/home/daily-session/open", "POST")).toHaveLength(1), { timeout: 8000 });
    const openBodies = fetchCallsTo(ctrl.fetchMock, "/home/daily-session/open", "POST");
    expect(Object.keys(openBodies[0]!)).toEqual(["requestId"]);
    await waitFor(() => {
      const notice = inPanel("evolution").getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toContain(HOME_COPY.openDailyFailedPrefix);
      expect(notice.textContent).toContain("未找到处于启用状态的旗舰伙伴");
    }, { timeout: 8000 });
    expect(input.value).toBe("请只发给日常旗舰");
    expect(inPanel("evolution").queryByText("已为你打开会话")).toBeNull();
    expect(document.querySelector('.sf-feedback[data-tone="ok"]')).toBeNull();
    expect(openSession).not.toHaveBeenCalled();
  }, 40000);
});

describe("3. 真实角标锚定、可访问名称与同集落点", () => {
  it("概览 1697 不再影响；角标=ready+高风险审批=4，位于超级肥鱼 slot 右上独立按钮，点击落经验分诊同一 4 行队列", async () => {
    ctrl.pendingCount = 1697;
    overrideInbox({
      ready: ctrl.s3.ready,
      brewing: ctrl.s3.brewing,
      highRiskApprovals: [APPROVAL],
      metrics: { readyCount: ctrl.s3.ready.length, brewingCount: ctrl.s3.brewing.length, adoptedTotal: 0, editAdoptedTotal: 0, rejectedTotal: 0, signalsDistilled: 0, activeCases: 0 },
      recentSignals: [],
      signalsTotal: 0,
      signalsTotalDistilled: 0,
      analysisOverview: ANALYSIS_OVERVIEW,
      maxReadyPerScope: 60,
    });
    mountShell();
    const badge = await screen.findByRole("button", { name: "她的进化，4 条待回应" }, { timeout: 8000 });
    expect(badge.textContent).toBe("4");
    expect(badge.getAttribute("aria-label")).toBe("她的进化，4 条待回应");
    expect(badge.getAttribute("title")).toContain("4 条待回应");
    expect(badge.parentElement?.closest("button")).toBeNull();
    expect(badge.parentElement?.getAttribute("role")).toBe("presentation");
    expect(badge.parentElement?.getAttribute("data-soul-tab-slot")).toBe("evolution");
    expect(topTab("evolution").contains(badge)).toBe(false);
    expect(topTab("evolution").textContent).toBe("超级肥鱼");
    const tablist = topbar().querySelector<HTMLElement>('[role="tablist"][aria-label="主导航"]')!;
    expect(within(tablist).getAllByRole("tab").map((el) => el.id)).toEqual([
      "sf-soul-tab-project", "sf-soul-tab-works", "sf-soul-tab-knowledge", "sf-soul-tab-bot", "sf-soul-tab-evolution",
    ]);
    expect(topbar().querySelectorAll("button button")).toHaveLength(0);
    expect(topbar().querySelector(".sf-soul-topbar-actions")?.lastElementChild?.id).toBe("sf-soul-tab-settings");

    fireEvent.click(badge);
    await waitFor(() => expect(topTab("evolution").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("evolution"), { timeout: 8000 });
    const desk = await inPanel("evolution").findByTestId("m6x-triage-desk", {}, { timeout: 8000 });
    expect(inPanel("evolution").queryByTestId("sf-growth-home")).toBeNull();
    await waitFor(() => expect(desk.querySelectorAll(".ev-row-item")).toHaveLength(4), { timeout: 8000 });
    const rows = Array.from(desk.querySelectorAll(".ev-row-item"));
    const titles = rows.map((row) => row.getAttribute("title"));
    expect(titles).toContain("对外发送前三思");
    expect(titles).toContain("清晨画面的留白上限与底色");
    await waitFor(() => expect(within(desk).getByRole("button", { name: "批准放行" })).toBeTruthy(), { timeout: 8000 });
    const proposalRow = rows.find((row) => row.getAttribute("title") === "清晨画面的留白上限与底色") as HTMLElement;
    fireEvent.click(proposalRow);
    await waitFor(() => expect(within(desk).getByRole("button", { name: /采纳/ })).toBeTruthy(), { timeout: 8000 });
    expect(desk.querySelector('[data-testid="sf-growth-title"]')?.textContent).toContain("清晨画面的留白上限与底色");
    expect(inPanel("evolution").queryByTestId("sf-growth-nav-note")).toBeNull();
    expect(screen.queryByText("未能找到对应进化/记忆提案：可能已处理或已撤回")).toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);
  }, 40000);

  it("超窗口且超 99 仍显示 99+，读屏说明当前列出 103 条可能更多；只有 brewing 与大 overview 数时不渲染角标", async () => {
    const manyReady = Array.from({ length: 101 }, (_, i) => ({ proposalId: `bulk-${i}`, title: `批量提案 ${i}`, kind: "lesson" }));
    overrideInbox({
      ready: manyReady,
      brewing: [{ proposalId: "b1" }, { proposalId: "b2" }],
      highRiskApprovals: [{ approvalId: "a1" }, { approvalId: "a2" }],
      metrics: {},
      recentSignals: [],
      analysisOverview: ANALYSIS_OVERVIEW,
    });
    ctrl.pendingCount = 1697;
    const first = mountShell();
    const capped = await screen.findByRole("button", { name: "她的进化，当前列出 103 条待回应，可能更多" }, { timeout: 8000 });
    expect(capped.textContent).toBe("99+");
    expect(capped.getAttribute("title")).toContain("当前列出 103 条待回应，可能更多");
    first.unmount();
    cleanup();
    clearSuperfishCache();

    ctrl = installSoulShellMockFetch({ pendingCount: 1697 });
    ctrl.s3.ready = [];
    ctrl.s3.brewing = [{ proposalId: "b1" }, { proposalId: "b2" }, { proposalId: "b3" }];
    mountShell();
    await waitFor(() => expect(ctrl.calls.some((c) => c.method === "GET" && c.url.includes("/evolution/inbox"))).toBe(true), { timeout: 8000 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(screen.queryByTestId("sf-soul-evolution-badge")).toBeNull();
    expect(screen.queryByRole("button", { name: /条待回应/ })).toBeNull();
  }, 40000);

  it("角标窗口语义对齐：60+0→60+、59+30→89+、60+30→90+、59+29→88 精确；下穿恢复且窗口边界去重不重复", async () => {
    const ready = (n: number) => Array.from({ length: n }, (_, i) => ({ proposalId: `win-r-${i}`, status: "proposed", readyState: "ready" }));
    const approvals = (n: number) => Array.from({ length: n }, (_, i) => ({ approvalId: `win-a-${i}`, status: "pending" }));
    let currentInbox: Record<string, unknown> = { ready: ready(60), highRiskApprovals: [], brewing: [], metrics: {}, recentSignals: [], analysisOverview: ANALYSIS_OVERVIEW };
    const orig = ctrl.fetchMock.getMockImplementation()!;
    ctrl.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (methodOf(input, init) === "GET" && rawUrl(input).includes("/evolution/inbox")) {
        return json(currentInbox);
      }
      return orig(input, init);
    });
    mountShell();

    const at60 = await screen.findByRole("button", { name: "她的进化，当前列出 60 条待回应，可能更多" }, { timeout: 8000 });
    expect(at60.textContent).toBe("60+");
    expect(at60.getAttribute("title")).toBe("当前列出 60 条待回应，可能更多（待拍板最多列出 60 条，高风险审批最多列出 30 条）；去她的进化处理");

    currentInbox = { ...currentInbox, ready: ready(59), highRiskApprovals: approvals(30) };
    act(() => { notifySuperfishCachePath("/evolution/inbox"); });
    const at8930 = await screen.findByRole("button", { name: "她的进化，当前列出 89 条待回应，可能更多" }, { timeout: 8000 });
    expect(at8930.textContent).toBe("89+");

    currentInbox = { ...currentInbox, ready: ready(60), highRiskApprovals: approvals(30) };
    act(() => { notifySuperfishCachePath("/evolution/inbox"); });
    const bothFull = await screen.findByRole("button", { name: "她的进化，当前列出 90 条待回应，可能更多" }, { timeout: 8000 });
    expect(bothFull.textContent).toBe("90+");

    // Both windows drop below their caps: recover from "possibly more" to an exact count/label.
    currentInbox = { ...currentInbox, ready: ready(59), highRiskApprovals: approvals(29) };
    act(() => { notifySuperfishCachePath("/evolution/inbox"); });
    const below = await screen.findByRole("button", { name: "她的进化，88 条待回应" }, { timeout: 8000 });
    expect(below.textContent).toBe("88");
    expect(below.getAttribute("title")).toBe("去她的进化处理 88 条待回应");

    // Window full with a duplicate row: raw 60 still means may-more; visible unique is 59 → 59+.
    currentInbox = { ...currentInbox, ready: [...ready(59), { proposalId: "win-r-0", status: "proposed", readyState: "ready" }], highRiskApprovals: [] };
    act(() => { notifySuperfishCachePath("/evolution/inbox"); });
    const dupFull = await screen.findByRole("button", { name: "她的进化，当前列出 59 条待回应，可能更多" }, { timeout: 8000 });
    expect(dupFull.textContent).toBe("59+");
    // Drop below the window with the same duplicate: recover to exact 58.
    currentInbox = { ...currentInbox, ready: [...ready(58), { proposalId: "win-r-0", status: "proposed", readyState: "ready" }], highRiskApprovals: [] };
    act(() => { notifySuperfishCachePath("/evolution/inbox"); });
    const dupBelow = await screen.findByRole("button", { name: "她的进化，58 条待回应" }, { timeout: 8000 });
    expect(dupBelow.textContent).toBe("58");
  }, 40000);

  it("角标随真实队列更新：共享缓存失效后重取；离开她的进化（失活切换）立即重读最新待回应数", async () => {
    let currentInbox: Record<string, unknown> = {
      ready: ctrl.s3.ready,
      brewing: ctrl.s3.brewing,
      highRiskApprovals: [APPROVAL],
      metrics: { readyCount: ctrl.s3.ready.length, brewingCount: ctrl.s3.brewing.length },
      recentSignals: [],
      analysisOverview: ANALYSIS_OVERVIEW,
    };
    const orig = ctrl.fetchMock.getMockImplementation()!;
    ctrl.fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (methodOf(input, init) === "GET" && rawUrl(input).includes("/evolution/inbox")) {
        return json({ ...currentInbox, ready: (currentInbox.ready as unknown[]).map((item) => ({ ...(item as object) })) });
      }
      return orig(input, init);
    });
    mountShell();
    const initial = await screen.findByRole("button", { name: "她的进化，4 条待回应" }, { timeout: 8000 });
    expect(initial.textContent).toBe("4");

    // A real write invalidates /evolution/inbox; the badge subscribes to the same shared entry.
    currentInbox = {
      ...currentInbox,
      ready: ctrl.s3.ready.slice(0, 1),
      highRiskApprovals: [],
    };
    act(() => { notifySuperfishCachePath("/evolution/inbox"); });
    const afterMutation = await screen.findByRole("button", { name: "她的进化，1 条待回应" }, { timeout: 8000 });
    expect(afterMutation.textContent).toBe("1");

    // Enter 她的进化 (active), then the backend queue changes while no invalidation reaches us;
    // switching away deactivates that page and the shell re-reads the latest count.
    fireEvent.click(topTab("evolution"));
    await waitFor(() => expect(topTab("evolution").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("home"), { timeout: 8000 });
    currentInbox = { ...currentInbox, ready: ctrl.s3.ready.slice(0, 2), highRiskApprovals: [] };
    expect(document.querySelector('[data-testid="sf-soul-evolution-badge"]')?.textContent).toBe("1");
    fireEvent.click(topTab("works"));
    await waitFor(() => expect(topTab("works").getAttribute("aria-selected")).toBe("true"));
    const afterSwitch = await screen.findByRole("button", { name: "她的进化，2 条待回应" }, { timeout: 8000 });
    expect(afterSwitch.textContent).toBe("2");
    expect(topTab("evolution").getAttribute("aria-selected")).toBe("false");
  }, 40000);
});

describe("4. 品牌标识、设置入口、管理她与旧入口", () => {
  it("品牌鲸鱼按钮直达日常总控并聚焦输入框，不调用旧彩蛋回调", async () => {
    const onEgg = vi.fn();
    mountShell({ onOpenSelfHome: onEgg });
    fireEvent.click(screen.getByRole("button", { name: "唤醒超级肥鱼" }));
    expect(onEgg).not.toHaveBeenCalled();
    await waitFor(() => expect(topTab("evolution").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("home"), { timeout: 8000 });
    await waitFor(() => expect(document.activeElement).toBe(inPanel("evolution").getByTestId("she-home-chat-input")), { timeout: 8000 });
  }, 40000);

  it("设置「与超级肥鱼对话」横幅：唤醒按钮注入为日常聚焦；管理她打开单层真实 ManageSelfModal；独立组件保留旧 onOpenSelfHome 兼容", async () => {
    const onEgg = vi.fn();
    mountShell({ settingsPage: <FiveShellSettingsPage isActive={true} onOpenSelfHome={onEgg} /> });
    fireEvent.click(topTab("settings"));
    await inPanel("settings").findByRole("navigation", { name: "设置分组" }, { timeout: 8000 });
    fireEvent.click(inPanel("settings").getByRole("button", { name: "超级肥鱼" }));
    const wakeSection = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-setting-anchor="self-wake"]');
      expect(el).toBeTruthy();
      return el!;
    }, { timeout: 8000 });
    fireEvent.click(within(wakeSection).getByRole("button", { name: "管理她" }));
    const dialog = await screen.findByRole("dialog", { name: "管理她" }, { timeout: 8000 });
    expect(dialog.querySelector('[data-testid="manage-self-nav"]')).not.toBeNull();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "管理她" })).toBeNull(), { timeout: 8000 });

    fireEvent.click(within(wakeSection).getByRole("button", { name: "唤醒超级肥鱼" }));
    expect(onEgg).not.toHaveBeenCalled();
    await waitFor(() => expect(topTab("evolution").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("home"), { timeout: 8000 });
    await waitFor(() => expect(document.activeElement).toBe(inPanel("evolution").getByTestId("she-home-chat-input")), { timeout: 8000 });
  }, 60000);

  it("独立挂载 FiveShellSettingsPage 时仍调用传入的 onOpenSelfHome（公共参数兼容）", async () => {
    const onOpenSelfHome = vi.fn();
    render(<FiveShellSettingsPage isActive={true} onOpenSelfHome={onOpenSelfHome} />);
    await screen.findByRole("navigation", { name: "设置分组" }, { timeout: 8000 });
    fireEvent.click(screen.getByRole("button", { name: "超级肥鱼" }));
    const wakeSection = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-setting-anchor="self-wake"]');
      expect(el).toBeTruthy();
      return el!;
    }, { timeout: 8000 });
    fireEvent.click(within(wakeSection).getByRole("button", { name: "唤醒超级肥鱼" }));
    expect(onOpenSelfHome).toHaveBeenCalledTimes(1);
  }, 40000);

  it("伙伴页旧入口「去她的主场看看 →」真实接到日常总控并聚焦聊天输入框", async () => {
    mountShell();
    fireEvent.click(topTab("bot"));
    const link = await inPanel("bot").findByTestId("she-home-link", {}, { timeout: 8000 });
    fireEvent.click(link);
    await waitFor(() => expect(topTab("evolution").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("home"), { timeout: 8000 });
    await waitFor(() => expect(document.activeElement).toBe(inPanel("evolution").getByTestId("she-home-chat-input")), { timeout: 8000 });
  }, 40000);

  it("宿主真实装配 MainWithWorkspace：品牌与设置唤醒不弹旧彩蛋而落日常；设置管理她单弹窗", async () => {
    const Main = createMainWithWorkspace(() => ({ ok: true }));
    render(<Main />);
    const brand = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(".sf-soul-brand");
      expect(el).toBeTruthy();
      return el!;
    }, { timeout: 8000 });
    fireEvent.click(brand);
    await waitFor(() => expect(topTab("evolution").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("home"), { timeout: 8000 });
    expect(document.querySelector('[data-testid="egg-self-home-body"]')).toBeNull();
    expect(screen.queryByRole("dialog", { name: "超级肥鱼" })).toBeNull();

    fireEvent.click(topTab("settings"));
    await inPanel("settings").findByRole("navigation", { name: "设置分组" }, { timeout: 8000 });
    fireEvent.click(inPanel("settings").getByRole("button", { name: "超级肥鱼" }));
    const wakeSection = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-setting-anchor="self-wake"]');
      expect(el).toBeTruthy();
      return el!;
    }, { timeout: 8000 });
    fireEvent.click(within(wakeSection).getByRole("button", { name: "管理她" }));
    const manageDialog = await screen.findByRole("dialog", { name: "管理她" }, { timeout: 8000 });
    expect(manageDialog.querySelector('[data-testid="manage-self-nav"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="egg-self-home-body"]')).toBeNull();
    fireEvent.click(within(manageDialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "管理她" })).toBeNull(), { timeout: 8000 });

    fireEvent.click(within(wakeSection).getByRole("button", { name: "唤醒超级肥鱼" }));
    await waitFor(() => expect(topTab("evolution").getAttribute("aria-selected")).toBe("true"), { timeout: 8000 });
    await waitFor(() => expect(inPanel("evolution").getByTestId("she-home-page").getAttribute("data-she-tab")).toBe("home"), { timeout: 8000 });
    await waitFor(() => expect(document.activeElement).toBe(inPanel("evolution").getByTestId("she-home-chat-input")), { timeout: 8000 });
    expect(document.querySelector('[data-testid="egg-self-home-body"]')).toBeNull();
    expect(screen.queryByRole("dialog", { name: "超级肥鱼" })).toBeNull();
  }, 60000);

  it("全局搜索打开会话失败（handleOpenAnySession）进入持久 danger 反馈层，不落绿色 notice", async () => {
    const openSession = vi.fn(() => { throw new Error("宿主窗口不存在"); });
    mountShell({ openSession });
    fireEvent.click(screen.getByRole("button", { name: "全局搜索" }));
    const dialog = await screen.findByRole("dialog", {}, { timeout: 8000 });
    const input = dialog.querySelector("input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "封面打磨" } });
    const option = await waitFor(() => {
      const found = within(dialog).getAllByRole("option").find((el) => el.textContent?.includes("封面打磨会话"));
      expect(found).toBeTruthy();
      return found!;
    }, { timeout: 8000 });
    fireEvent.click(option);
    const alert = await screen.findByRole("alert", {}, { timeout: 8000 });
    expect(alert.textContent).toContain("未能找到该会话");
    expect(alert.textContent).toContain("宿主窗口不存在");
    const card = alert.closest(".sf-feedback");
    expect(card?.getAttribute("data-tone")).toBe("danger");
    expect(document.querySelector('.sf-feedback[data-tone="ok"]')).toBeNull();
    // Persistent error stays until the user closes it (never auto-dismissed like a green status).
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(screen.getByRole("alert").textContent).toContain("宿主窗口不存在");
    fireEvent.click(screen.getByRole("button", { name: "关闭导航提示" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull(), { timeout: 8000 });
  }, 40000);
});

describe("5. 全壳独立反馈、共享样式与字号变量", () => {
  it("导航错误进入壳外独立 Feedback 浮层（role=alert、可关闭、不占顶部布局、无旧非 Feedback sf-soul-banner）", async () => {
    mountShell();
    emit({ type: "artifact", artifactId: "   " });
    const alert = await screen.findByRole("alert", {}, { timeout: 8000 });
    expect(alert.textContent).toContain("未能打开对应交付物：交付物标识为空");
    const card = alert.closest(".sf-feedback") as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.closest(".sf-feedback-stack")).not.toBeNull();
    expect(card.closest(".sf-soul-shell")).not.toBeNull();
    expect(document.querySelector("header.sf-soul-topbar")?.contains(alert)).toBe(false);
    expect(document.querySelector("#sf-soul-panel-project")?.contains(alert)).toBe(false);
    expect(document.querySelector(".sf-soul-banner:not(.sf-feedback)")).toBeNull();
    expect(alert.classList.contains("sf-soul-banner")).toBe(true);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "关闭导航提示" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull(), { timeout: 8000 });

    emit({ type: "project", key: "   ", view: "goal" });
    const notice = await screen.findByText("请先选择要打开的项目", {}, { timeout: 8000 });
    const noticeCard = notice.closest(".sf-feedback") as HTMLElement;
    expect(noticeCard).not.toBeNull();
    expect(noticeCard.getAttribute("data-tone")).toBe("ok");
    expect(noticeCard.querySelector('[role="status"]')).not.toBeNull();
    expect(document.querySelector(".sf-soul-banner:not(.sf-feedback)")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "关闭导航提示" }));
    await waitFor(() => expect(screen.queryByText("请先选择要打开的项目")).toBeNull(), { timeout: 8000 });
  }, 40000);

  it("共享 surface 样式只注入 head 一份；壳内不再二次注入 SCOPED_PANEL_CSS/printStyles；字号角色全部走 --sf-font-*", () => {
    mountShell();
    expect(document.querySelectorAll('style[data-sf-surface-styles="v3"]').length).toBe(1);
    const shellStyleText = Array.from(document.querySelectorAll(".sf-soul-shell style")).map((el) => el.textContent ?? "").join("\n");
    expect(shellStyleText).not.toContain(".n1-shell .n1-shell-brand svg");
    expect(shellStyleText).not.toContain(".sf-btn-primary{");
    expect(shellStyleText).toContain(".sf-soul-tab-slot");

    const stylesSource = readFileSync(join(process.cwd(), "src/client/stage-n1/shell/shellStyles.ts"), "utf8");
    expect(stylesSource).toContain("var(--sf-font-body, 15px)");
    expect(stylesSource).toContain("var(--sf-font-meta, 15px)");
    expect(stylesSource).toContain("var(--sf-font-title, 18px)");
    expect(stylesSource).toContain("background: var(--sf-warn-soft)");
    expect(stylesSource).toContain("color: var(--sf-warn)");
    expect(stylesSource).toContain("position: absolute");
    expect(stylesSource).toContain("top: 2px");
    expect(stylesSource).toContain("right: -4px");
    expect(stylesSource).not.toContain("margin-top: -22px");
    expect(stylesSource).not.toContain("#FFF6DC");
    expect(stylesSource).not.toContain("#0B63F6");
    expect(stylesSource).not.toContain("!important");
    expect(stylesSource).not.toContain("color-mix(");
    expect(stylesSource).not.toMatch(/#[0-9a-fA-F]{3,8}/);

    const indexSource = readFileSync(join(process.cwd(), "src/client/stage-n1/shell/index.tsx"), "utf8");
    expect(indexSource).toContain("acquireSurfaceStyles");
    expect(indexSource).not.toContain("SCOPED_PANEL_CSS");
    expect(indexSource).not.toContain("printStyles");
    expect(indexSource).not.toContain("fontSize: 15");
    expect(indexSource).toContain("tokensToCssVars(palette)");
    expect(indexSource).toContain("<FeedbackLayer>");
    expect(indexSource).not.toContain("usePendingEvolutionSummary");
    expect(indexSource).not.toContain("counts.pendingDecisions");

    const bridgeSource = readFileSync(join(process.cwd(), "src/client/stage-n1/shell/ShellFiveBridge.tsx"), "utf8");
    expect(bridgeSource).toContain("var(--sf-font-body, 15px)");
    expect(bridgeSource).not.toContain("fontSize: 15");
    expect(bridgeSource).not.toContain("#ffffff");
    expect(bridgeSource).not.toContain("#162e38");

    const root = document.querySelector(".sf-soul-shell") as HTMLElement;
    expect(root.style.getPropertyValue("--sf-accent")).not.toBe("");
    expect(root.style.getPropertyValue("--sf-ink")).not.toBe("");
  });

  it("首次浮窗唯一挂载在壳公共层：非项目页初始进入也已挂载一份；项目页懒挂载/延迟返回不重复、不自动弹、不抢焦点", async () => {
    // (1) Unseen prefs + initial non-project page: the card is mounted once even though the
    // project panel has never been visited.
    overrideGuidePreferences({ guide_intro_seen: false, card_dismissed: false, card_completed: false });
    const first = render(
      <AppearanceProvider mode="light">
        <StageN1Shell openSession={vi.fn()} initialTab="knowledge" settingsPage={<FiveShellSettingsPage isActive={true} />} />
      </AppearanceProvider>,
    );
    const card = await screen.findByTestId("onboarding-first-run-card", {}, { timeout: 8000 });
    expect(document.querySelectorAll('[data-testid="onboarding-first-run-card"]')).toHaveLength(1);
    expect(panel("project").childElementCount).toBe(0); // project page still lazy/unmounted
    expect(document.activeElement).not.toBe(card);
    fireEvent.click(topTab("project"));
    await waitFor(() => expect(panel("project").childElementCount).toBeGreaterThan(0), { timeout: 8000 });
    expect(document.querySelectorAll('[data-testid="onboarding-first-run-card"]')).toHaveLength(1);
    fireEvent.click(topTab("knowledge"));
    fireEvent.click(topTab("project"));
    expect(document.querySelectorAll('[data-testid="onboarding-first-run-card"]')).toHaveLength(1);
    expect(document.activeElement).not.toBe(card);
    first.unmount();
    cleanup();
    clearSuperfishCache();

    // (2) Already-seen prefs + initial non-project page: visiting the hidden project later never
    // remounts a second card and never flashes/focus-steals.
    ctrl = installSoulShellMockFetch({ pendingCount: 0 });
    overrideGuidePreferences({
      guide_intro_seen: true,
      guide_intro_version: "phase1",
      guide_intro_seen_at: "2026-12-31T08:00:00.000Z",
      card_dismissed: true,
      card_dismissed_version: "phase1",
      card_completed: true,
      card_completed_version: "phase1",
    });
    render(
      <AppearanceProvider mode="light">
        <StageN1Shell openSession={vi.fn()} initialTab="knowledge" settingsPage={<FiveShellSettingsPage isActive={true} />} />
      </AppearanceProvider>,
    );
    await waitFor(() => expect(panel("knowledge").childElementCount).toBeGreaterThan(0), { timeout: 8000 });
    fireEvent.click(topTab("project"));
    await waitFor(() => expect(panel("project").childElementCount).toBeGreaterThan(0), { timeout: 8000 });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(document.querySelector('[data-testid="onboarding-first-run-card"]')).toBeNull();
    fireEvent.click(topTab("knowledge"));
    fireEvent.click(topTab("project"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(document.querySelector('[data-testid="onboarding-first-run-card"]')).toBeNull();
    const active = document.activeElement;
    expect(active?.getAttribute("data-testid")).not.toBe("onboarding-first-run-card");
  }, 60000);
});

// ---------------------------------------------------------------------------
// p1-shell-narrow / task-45:
// CSS 文本契约断言（不伪造 jsdom 几何通过）。1024×768 与 960×800 带宿主侧栏下
// 「设置」与 Star 的真实 right <= innerWidth、无横向溢出，留待合流后浏览器复测。
// ---------------------------------------------------------------------------
interface MediaBlockText {
  readonly params: string;
  readonly maxWidth: number | null;
  readonly body: string;
}

function listMediaBlocks(css: string): MediaBlockText[] {
  const blocks: MediaBlockText[] = [];
  const re = /@media\s*([^{]+)\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(css)) !== null) {
    const params = m[1]!.trim();
    const start = re.lastIndex;
    let depth = 1;
    let i = start;
    while (i < css.length && depth > 0) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") depth -= 1;
      i += 1;
    }
    if (depth !== 0) throw new Error(`Unclosed @media block: ${params}`);
    const body = css.slice(start, i - 1);
    const mw = /max-width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(params);
    blocks.push({ params, maxWidth: mw ? Number(mw[1]) : null, body });
    re.lastIndex = i;
  }
  return blocks;
}

function rulesOf(cssFragment: string): Array<{ selector: string; props: Map<string, string> }> {
  const clean = cssFragment.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: Array<{ selector: string; props: Map<string, string> }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean)) !== null) {
    const props = new Map<string, string>();
    for (const decl of m[2]!.split(";")) {
      const idx = decl.indexOf(":");
      if (idx <= 0) continue;
      const key = decl.slice(0, idx).trim().toLowerCase();
      const val = decl.slice(idx + 1).trim().replace(/\s+/g, " ");
      props.set(key, val);
    }
    out.push({ selector: m[1]!.trim().replace(/\s+/g, " "), props });
  }
  return out;
}

function findRuleProps(cssFragment: string, selector: string): Map<string, string> | undefined {
  const norm = selector.replace(/\s+/g, " ").trim();
  for (const rule of rulesOf(cssFragment)) {
    const selectors = rule.selector.split(",").map((s) => s.trim());
    if (selectors.includes(norm)) return rule.props;
  }
  return undefined;
}

/** Narrow breakpoint blocks in shellStyles that actually cover 1024 and 960 viewports. */
function narrowShellBlocks(): MediaBlockText[] {
  return listMediaBlocks(shellStyles).filter(
    (b) => b.maxWidth !== null && b.maxWidth >= 1024 && b.maxWidth <= 1100,
  );
}

describe("6. 窄窗壳顶栏收缩与关键按钮可达（CSS 文本契约，非几何实测）", () => {
  it("窄窗媒体断点提升至覆盖 1024 与 960（1024..1100px），顶栏与主导航可收缩并收紧间距", () => {
    const blocks = narrowShellBlocks();
    // 删除新断点或退回 980px 均在此判红（980 不覆盖 1024）。
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.some((b) => b.maxWidth !== null && b.maxWidth >= 1024 && 960 < b.maxWidth)).toBe(true);
    const css = blocks.map((b) => b.body).join("\n");

    const bar = findRuleProps(css, ".sf-soul-shell .n1-shell-bar.sf-soul-topbar");
    expect(bar?.get("gap")).toBe("8px");
    expect(bar?.get("padding")).toBe("0 12px");

    const mainTabs = findRuleProps(css, ".sf-soul-shell .sf-soul-main-tabs");
    expect(mainTabs?.get("flex")).toBe("0 1 auto");
    expect(mainTabs?.get("min-width")).toBe("0");

    const mainTabBtn = findRuleProps(css, ".sf-soul-shell .sf-soul-main-tabs .sf-soul-tab");
    expect(mainTabBtn?.get("padding")).toBe("0 8px");
    expect(mainTabBtn?.get("gap")).toBe("5px");

    const slotTab = findRuleProps(css, ".sf-soul-shell .sf-soul-tab-slot > .sf-soul-tab");
    expect(slotTab?.get("padding-right")).toContain("var(--sf-font-meta, 15px)");
  });

  it("窄窗内 .sf-soul-topbar-actions 恢复 flex: 0 1 auto 可收缩（非 flex:none），低优先级文字折叠且字号 >=15px", () => {
    const blocks = narrowShellBlocks();
    expect(blocks.length).toBeGreaterThan(0);
    const css = blocks.map((b) => b.body).join("\n");
    expect(css).not.toContain("!important");

    const actions = findRuleProps(css, ".sf-soul-shell .sf-soul-topbar-actions");
    expect(actions, "narrow block must declare .sf-soul-topbar-actions rule").toBeTruthy();
    // 恢复 flex:none（或去掉收缩规则）在此判红。
    expect(actions!.get("flex")).toBe("0 1 auto");
    expect(actions!.get("flex")).not.toBe("none");
    expect(actions!.get("min-width")).toBe("0");
    expect(actions!.get("margin-left")).toBe("auto");
    expect(actions!.get("gap")).toBe("6px");
    expect(actions!.get("padding-left")).toBe("0");

    // 新手指引：保留 32px 图标按钮与可访问名称（span 视觉隐藏而非 font-size:0 / 移除 DOM）。
    const guideBtn = findRuleProps(css, ".sf-soul-shell .sf-soul-topbar-actions .sfg-guide-trigger");
    expect(guideBtn?.get("width")).toBe("32px");
    expect(guideBtn?.get("min-width")).toBe("32px");
    expect(guideBtn?.get("padding")).toBe("0");
    expect(guideBtn?.get("justify-content")).toBe("center");
    const guideLabel = findRuleProps(css, ".sf-soul-shell .sf-soul-topbar-actions .sfg-guide-trigger > span");
    expect(guideLabel?.get("position")).toBe("absolute");
    expect(guideLabel?.get("width")).toBe("1px");
    expect(guideLabel?.get("height")).toBe("1px");
    expect(guideLabel?.get("overflow")).toBe("hidden");

    // Star：隐藏低优先级文字标签，保留图标按钮本体与既有 aria-label。
    const starLabel = findRuleProps(css, ".sf-soul-shell .sf-soul-topbar-actions .sf-star-entry-label");
    expect(starLabel?.get("display")).toBe("none");

    // 设置：文字不隐藏、不压缩，留在视口右端内侧，字号仍为 15px 角色。
    const settings = findRuleProps(css, ".sf-soul-shell .sf-soul-topbar-actions .sf-soul-tab-settings");
    expect(settings?.get("flex")).toBe("none");
    expect(settings?.get("display")).not.toBe("none");
    expect(settings?.get("padding")).toBe("0 10px");
    expect(settings?.get("font-size")).toBe("var(--sf-font-body, 15px)");

    // 窄窗规则内所有显式 px 字号均不小于 15px。
    const pxSizes: number[] = [];
    for (const rule of rulesOf(css)) {
      const fs = rule.props.get("font-size");
      if (!fs) continue;
      for (const m of fs.matchAll(/(\d+(?:\.\d+)?)px/g)) pxSizes.push(Number(m[1]));
    }
    expect(pxSizes.length).toBeGreaterThan(0);
    for (const size of pxSizes) expect(size).toBeGreaterThanOrEqual(15);
  });

  it("StarEntry 窄窗按钮规则同步覆盖 1100px，图标按钮保留真实 aria 语义与点击开卡行为", () => {
    render(<StarEntry />);
    const trigger = screen.getByTestId("sf-github-star-trigger");
    const root = trigger.closest(".sf-star-entry") as HTMLElement;
    const css = root.querySelector("style")?.textContent ?? "";

    const starNarrow = listMediaBlocks(css)
      .filter((b) => b.maxWidth === 1100)
      .map((b) => b.body)
      .join("\n");
    expect(starNarrow.length).toBeGreaterThan(0);
    const narrowBtn = findRuleProps(starNarrow, ".sf-star-entry-btn");
    expect(narrowBtn?.get("padding")).toBe("0 8px");
    expect(narrowBtn?.get("min-width")).toBe("34px");
    expect(narrowBtn?.get("justify-content")).toBe("center");

    // 基础按钮高度/字号契约不变；窄窗隐藏文字后 aria-label 仍提供完整可访问名称。
    const baseBtn = findRuleProps(css, ".sf-star-entry-btn");
    expect(baseBtn?.get("font-size")).toBe("15px");
    expect(baseBtn?.get("height")).toBe("32px");
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("type")).toBe("button");
    expect(trigger.getAttribute("aria-label")).toBe("给 SuperFish 点星");
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.querySelector(".sf-star-entry-label")).not.toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("dialog", { name: "给 SuperFish 点星" })).toBeTruthy();
  });
});

describe("7. IN-029 旧凭据入口兼容映射（旧 settings 地址 → 记忆/密码与凭证；其余设置不变）", () => {
  it("仅精确 storage+credential-library 迁往 knowledge/credentials；新分发每次独立 seq；其它设置定位原样", () => {
    const legacy = mapSoulNavTarget({ type: "settings", section: "storage", anchor: "credential-library" }, 41);
    expect(legacy).toEqual({ tab: "knowledge", memoryNav: { lens: "credentials", seq: 41 } });
    expect(legacy).toEqual(mapCredentialsDispatch(41));
    expect(legacy.settingsNav).toBeUndefined();
    expect(legacy.memoryNav && "docId" in legacy.memoryNav).toBe(false);
    // Fresh dispatch each call: two calls never collapse onto one seq.
    expect(mapCredentialsDispatch(42)).not.toEqual(mapCredentialsDispatch(43));
    expect(mapCredentialsDispatch(42)).toEqual({ tab: "knowledge", memoryNav: { lens: "credentials", seq: 42 } });

    // Everything else under 设置 keeps its original destination and payload.
    expect(mapSoulNavTarget({ type: "settings", section: "storage" }, 44)).toEqual({
      tab: "settings", settingsNav: { section: "storage", seq: 44 },
    });
    expect(mapSoulNavTarget({ type: "settings", section: "storage", anchor: "backup-center" }, 45)).toEqual({
      tab: "settings", settingsNav: { section: "storage", anchor: "backup-center", seq: 45 },
    });
    expect(mapSoulNavTarget({ type: "settings", section: "prefs", anchor: "credential-library" }, 46)).toEqual({
      tab: "settings", settingsNav: { section: "prefs", anchor: "credential-library", seq: 46 },
    });
    expect(mapSoulNavTarget({ type: "settings", section: "security", anchor: "bot-policy-panel" }, 47)).toEqual({
      tab: "settings", settingsNav: { section: "security", anchor: "bot-policy-panel", seq: 47 },
    });
  });
});
