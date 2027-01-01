// @vitest-environment jsdom
/**
 * m6x-home · 超级肥鱼三页签回归（p1-self）。
 *
 * 锁定：
 * 1. 一级三页签「日常总控 / 她的进化 / 经验学习」；旧「成长舞台 / 经验分诊 / 后台批次」不再出现在产品 UI。
 * 2. 日常总控：真实对话主区（沿用 openSession(undefined)，不传最近会话 id、不建会话、不发消息、不 POST）；
 *    移除审批列表（不请求 /evolution/inbox、无 she-home-pending）；focus chat 与 focus inbox 深链兼容。
 * 3. 立绘视频：三层常驻 <video>、等比同框（786:1178 / object-fit:contain）、无 key 重挂、无缩放呼吸动画；
 *    新层 onPlaying 前旧层保持可见，之后才交叉淡入；失败 / 弱动效静态降级同框。
 * 4. 她的进化：分诊布局为主（.ev-desk + .ev-verdict 底栏）合并原成长舞台：风险筛选含高/中/低、
 *    待拍板/暂缓与核对中/高风险审批三队列、暂缓条单条恢复预检、新旧对照、关联职能测试题与试用登记、
 *    采纳真实载荷、post-decide 顺序前进。
 * 5. 经验学习：学习批次（原 AnalysisLab）与成长记录子功能；旧 analysis / groupKind / batches / records 深链映射。
 * 6. 失败回归对照：接口失败如实报错不假成功；视频 key 重挂检测器对坏样例必须变红、对真实源码为绿。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOME_COPY,
  HOME_VIDEO_URLS,
  SheHomePage,
  SheHomeStage,
} from "../src/client/home/index.ts";
import { SHE_HOME_CSS } from "../src/client/home/homeStyles.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(TEST_DIR, "..");

const METRICS = {
  readyCount: 2,
  brewingCount: 1,
  adoptedTotal: 2,
  editAdoptedTotal: 1,
  rejectedTotal: 1,
  signalsDistilled: 1,
  activeCases: 2,
};

const NOW = "2026-12-31T08:00:00.000Z";

function makeProposal(proposalId: string, title: string, over: Record<string, unknown> = {}): any {
  return {
    proposalId,
    scopeId: "scope_global",
    kind: "lesson",
    riskTier: "low",
    title,
    body: `${title}的正文`,
    status: "proposed",
    readyState: "ready",
    coldStart: false,
    preflight: {
      passed: true, structureOk: true, sizeOk: true, conflictCount: 0, conflictSummary: null,
      replayTotalCases: 1, replayPassedCases: 1, replayFailedTitles: [], coldStart: false, blockingReason: null,
    },
    storyCard: {
      headline: title,
      originStory: "来自一次真实返工。",
      evidenceBasis: "两段对话记录。",
      proposedTitle: title,
      proposedBody: `${title}的正文`,
      impactSummary: "少走返工弯路。",
      safetyBadge: "低风险",
      coldStartNote: null,
      provenanceKind: "admission",
      provenanceId: proposalId,
    },
    editCount: 0,
    adoptedEditId: null,
    publishedEntryId: null,
    proposedBy: "super-agent-pm",
    proposedAt: NOW,
    decidedBy: null,
    decidedAt: null,
    aiDelegation: null,
    ...over,
  };
}

function makeInbox(over: Record<string, unknown> = {}): any {
  return {
    ready: [],
    brewing: [],
    highRiskApprovals: [],
    metrics: { ...METRICS },
    recentSignals: [],
    signalsTotal: 2,
    signalsTotalDistilled: 2,
    maxReadyPerScope: 5,
    analysisOverview: {
      vaultTotalDocs: 2,
      vaultAnalyzedDocs: 1,
      corpusTotalSegments: 10,
      corpusTriagedSegments: 4,
      corpusHighValueSegments: 2,
      corpusJunkSegments: 2,
      analystSessionsExcluded: 0,
      recentBatches: [],
    },
    ...over,
  };
}

const APPROVAL = {
  approvalId: "apr_high_9",
  subjectKind: "outbound_send",
  subjectId: "out_9",
  headline: "向客户群发送交付说明",
  requestedBy: "super-agent-pm",
  requestedAt: NOW,
  note: "属于对外发送，需要你本人点头",
};

const FUNCTION_DETAIL = {
  functionId: "fn-copy",
  name: "配色说明",
  status: "published",
  revision: 3,
  currentRevisionId: "rev-3",
  revisions: [
    {
      revisionId: "rev-3", functionId: "fn-copy", revision: 3, status: "published",
      observedJson: { samples: 10, successCount: 6, failureCount: 4, lastOutcomes: [{ at: NOW, success: false, note: "漏问了用途" }] },
    },
    {
      revisionId: "rev-4", functionId: "fn-copy", revision: 4, status: "draft",
      observedJson: { samples: 10, successCount: 8, failureCount: 2, lastOutcomes: [] },
    },
  ],
  cases: [
    { caseId: "case-1", kind: "golden", title: "客户问配色", input: { question: "用哪个蓝" }, expectedBehavior: "先确认场景", avoidBehavior: "直接给色值", status: "active" },
    { caseId: "case-2", kind: "negative", title: "客户临时改交期", input: { question: "明天能交吗" }, expectedBehavior: "先问清影响范围", avoidBehavior: "直接答应", status: "active" },
  ],
};

const PROVENANCE = {
  root: {
    kind: "memory",
    id: "mem_old",
    title: "旧的预算确认规则",
    excerpt: "旧规则节选（前 220 字）：先确认预算，再给两套方案。",
    meta: { scope: "org:1", kind: "rule", aiVisible: true },
  },
  hop1: [],
  hop2: [],
};

interface Call {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
}

function envelope(data: unknown, status = 200): Response {
  const payload = { ok: status < 400, data, error: null, meta: { durationMs: 1, ts: NOW } };
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(payload), json: async () => payload } as unknown as Response;
}

function failEnvelope(status: number, code: string, message: string): Response {
  const payload = { ok: false, data: null, error: { code, message }, meta: { durationMs: 1, ts: NOW } };
  return { ok: false, status, text: async () => JSON.stringify(payload), json: async () => payload } as unknown as Response;
}

interface ServerState {
  inbox: any;
  detail?: unknown;
  provenance?: unknown;
  onPost?: (path: string, body: unknown, state: ServerState) => Response | undefined;
  failInbox?: boolean;
  /** 日常总控直连会话（默认给一个普通旗舰会话；置 null 模拟首次无会话）。 */
  dailySession?: { readonly hostSessionId: string; readonly title: string; readonly botId: string } | null;
  dailyMessages?: ReadonlyArray<Record<string, unknown>>;
  dailyLastSeq?: number;
}

function installServer(initial: ServerState) {
  const state: ServerState = {
    dailySession: { hostSessionId: "session-daily-1", title: "超级肥鱼 · 日常", botId: "bot-flag" },
    dailyMessages: [],
    ...initial,
  };
  const calls: Call[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = String(input);
    const rel = raw.replace(/^\/superfish\/api/, "");
    const path = (rel.split("?")[0] ?? rel).replace(/^\/v3/, "");
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url: raw, path, method, body });
    if (method !== "GET") {
      const custom = state.onPost?.(path, body, state);
      if (custom) return custom;
      if (path === "/home/daily-session/open") {
        const existed = state.dailySession !== null && state.dailySession !== undefined;
        const session = state.dailySession ?? {
          hostSessionId: "session-daily-1",
          title: "超级肥鱼 · 日常",
          botId: "bot-flag",
        };
        state.dailySession = session;
        const b = (body ?? {}) as { requestId?: string };
        return envelope({ session, ...session, reused: existed, created: !existed, requestId: b.requestId });
      }
      if (path === "/home/daily-session/send") {
        const b = (body ?? {}) as { sessionId?: string; requestId?: string };
        return envelope({
          admitted: true,
          sessionId: b.sessionId,
          requestId: b.requestId,
          message: "已送入超级肥鱼会话",
          deduplicated: false,
        });
      }
      return failEnvelope(404, "UNMOCKED_ROUTE", `unmocked POST ${path}`);
    }
    if (path === "/home/daily-session") {
      return envelope({ session: state.dailySession ?? null });
    }
    if (path === "/home/daily-session/messages") {
      const query = new URLSearchParams(raw.includes("?") ? raw.slice(raw.indexOf("?") + 1) : "");
      const sessionId = query.get("sessionId") ?? "";
      const afterRaw = query.get("after");
      const after = afterRaw === null ? null : Number(afterRaw);
      const all = state.dailyMessages ?? [];
      const messages = after === null ? all : all.filter((m) => Number(m.seq) > after);
      const maxSeq = all.reduce((mx, m) => Math.max(mx, Number(m.seq) || 0), after ?? -1);
      const lastSeq = typeof state.dailyLastSeq === "number" ? state.dailyLastSeq : maxSeq;
      return envelope({ sessionId, messages, lastSeq });
    }
    if (path === "/evolution/inbox") {
      if (state.failInbox) return failEnvelope(500, "INBOX_READ_FAILED", "列表暂时读不出来");
      return envelope(state.inbox);
    }
    if (path === "/overview") {
      return envelope({ counts: { pendingDecisions: 0, readyDecisions: 0, memories: 4 } });
    }
    if (path === "/evolution/tasks") return envelope([]);
    if (path === "/corpus/overview") {
      return envelope({
        sessions: { total: 1, indexed: 1, pending: 0 },
        corpus: { totalSegments: 10, indexedSegments: 10, pendingSegments: 0 },
        memory: { totalEntries: 4, embeddedEntries: 4 },
        vault: { totalDocs: 2, analyzedDocs: 1 },
        liveSession: { active: 0 },
        backfill: { running: false, processed: 0, total: 0 },
      });
    }
    if (path === "/analysis/overview") return envelope(state.inbox.analysisOverview);
    if (path === "/analysis/auto-run") return envelope({ runs: [] });
    if (path.startsWith("/functions/")) return envelope(state.detail ?? FUNCTION_DETAIL);
    if (path.startsWith("/provenance/")) return envelope(state.provenance ?? PROVENANCE);
    return envelope({});
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls, state };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  clearSuperfishCache();
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  class ObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
    takeRecords(): [] { return []; }
  }
  vi.stubGlobal("ResizeObserver", ObserverStub);
  vi.stubGlobal("IntersectionObserver", ObserverStub);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    x: 0, y: 0, top: 0, left: 0, right: 140, bottom: 40, width: 140, height: 40,
    toJSON: () => ({}),
  } as DOMRect);
});

afterEach(() => {
  cleanup();
  clearSuperfishCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("三页签 IA 与旧名字退役", () => {
  it("defaults to 日常总控 and exposes exactly 日常总控 / 她的进化 / 经验学习", { timeout: 15000 }, async () => {
    installServer({ inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")] }) });
    const view = render(createElement(SheHomePage, {}));
    const tabs = view.getAllByRole("tab").filter((el) => el.getAttribute("data-she-tab-id"));
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(["日常总控", "她的进化", "经验学习"]);
    expect(within(view.container).getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");
    expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("false");
    expect(within(view.container).getByTestId("she-tab-learning").getAttribute("aria-selected")).toBe("false");
    expect(within(view.container).getByTestId("she-home-panel").hidden).toBe(false);
    expect(within(view.container).getByTestId("she-home-growth").hidden).toBe(true);
    expect(within(view.container).getByTestId("she-home-learning").hidden).toBe(true);

    fireEvent.click(within(view.container).getByTestId("she-tab-growth"));
    expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(view.container.querySelector(".ev-desk")).toBeTruthy());
    // 合并后旧「成长舞台 / 经验分诊」两个名字与子签条都不在产品 UI。
    expect(view.container.querySelector('[data-testid="sf-growth-tab-stage"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="sf-growth-tab-triage"]')).toBeNull();
    expect(view.container.querySelector('[data-testid="sf-growth-frames"]')).toBeNull();
    expect(view.container.textContent).not.toContain("成长舞台");
    expect(view.container.textContent).not.toContain("经验分诊");
    expect(view.container.querySelector(".ev-desk")).toBeTruthy();
  });

  it("旧 GrowthHome/GrowthStage 作为保留组件仍可单独渲染（旧能力真保留）", async () => {
    const { GrowthHome } = await import("../src/client/home/growth/GrowthHome.tsx");
    installServer({ inbox: makeInbox({ ready: [makeProposal("prop-legacy", "旧舞台仍可用")] }), detail: FUNCTION_DETAIL });
    const view = render(createElement(GrowthHome, { isActive: true, view: "stage", onViewChange: () => {} }));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("旧舞台仍可用"));
    expect(within(view.container).getByTestId("sf-growth-tab-stage").getAttribute("aria-selected")).toBe("true");
    expect(within(view.container).getByTestId("sf-growth-tab-triage")).toBeTruthy();
    expect(within(view.container).getByTestId("sf-growth-tab-batches")).toBeTruthy();
    expect(within(view.container).getByTestId("sf-growth-tab-records")).toBeTruthy();
  });
});

describe("日常总控：直连旗舰会话 + 移除审批 + 显式入口", () => {
  it("has no approval list or inbox fetch; reads daily session via GET only and opens explicitly with requestId (never auto-POST)", async () => {
    const server = installServer({
      inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")], highRiskApprovals: [APPROVAL] }),
      dailySession: null,
    });
    const openSession = vi.fn();
    const view = render(createElement(SheHomePage, { openSession }));
    expect(within(view.container).getByTestId("she-home-panel").hidden).toBe(false);
    expect(within(view.container).queryByTestId("she-home-pending")).toBeNull();
    expect(within(view.container).queryByTestId("she-home-pending-card")).toBeNull();
    expect(within(view.container).getByTestId("she-home-chat-input")).toBeTruthy();
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-open-daily")).toBeTruthy());
    expect(server.calls.some((call) => call.path === "/evolution/inbox")).toBe(false);
    expect(server.calls.some((call) => call.method !== "GET")).toBe(false);
    expect(server.calls.some((call) => call.path === "/home/daily-session")).toBe(true);
    expect(openSession).not.toHaveBeenCalled();

    // 无会话时用户按 Enter：不创建、不发送、不丢稿，只如实提示先显式开启
    const input = within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement;
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "今天先推进哪件事？" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toBe(HOME_COPY.sendNoSessionNotice);
    });
    expect(server.calls.some((call) => call.method !== "GET")).toBe(false);
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("今天先推进哪件事？");

    // 只有显式点击「开启日常会话」才 POST /open（带 requestId），随后读取首屏消息
    fireEvent.click(within(view.container).getByTestId("she-home-open-daily"));
    await waitFor(() => expect(server.calls.some((call) => call.path === "/home/daily-session/open" && call.method === "POST")).toBe(true));
    const openCall = server.calls.find((call) => call.path === "/home/daily-session/open")!;
    expect(Object.keys(openCall.body as Record<string, unknown>).sort()).toEqual(["requestId"]);
    expect(/^[A-Za-z0-9_.:-]{1,128}$/.test((openCall.body as { requestId: string }).requestId)).toBe(true);
    await waitFor(() => expect(within(view.container).getByTestId("she-home-status").textContent).toBe(HOME_COPY.statusIdle));
    expect(within(view.container).getByTestId("she-home-chat-notice").textContent).toBe(HOME_COPY.openDailyDoneNotice);
    // 草稿保留：开启会话不等于替用户把它发出去，也不存在任何 /send POST
    expect((within(view.container).getByTestId("she-home-chat-input") as HTMLTextAreaElement).value).toBe("今天先推进哪件事？");
    expect(server.calls.some((call) => call.path === "/home/daily-session/send")).toBe(false);
    expect(openSession).not.toHaveBeenCalled();
  });

  it("shows the real failure reason and never claims success when opening the daily session fails", async () => {
    installServer({
      inbox: makeInbox(),
      dailySession: null,
      onPost: (path) => {
        if (path === "/home/daily-session/open") {
          return failEnvelope(502, "DAILY_SESSION_OPEN_FAILED", "宿主会话服务暂不可用");
        }
        return undefined;
      },
    });
    const view = render(createElement(SheHomePage, {}));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-open-daily")).toBeTruthy());
    fireEvent.click(within(view.container).getByTestId("she-home-open-daily"));
    await waitFor(() => {
      const notice = within(view.container).getByTestId("she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toContain("宿主会话服务暂不可用");
      expect(notice.textContent).toContain(HOME_COPY.openDailyFailedPrefix);
      expect(notice.textContent).not.toContain(HOME_COPY.openDailyDoneNotice);
    });
    // 失败后仍停留在无会话状态，未凭空出现消息
    expect(within(view.container).queryByTestId("she-home-open-daily")).toBeTruthy();
    expect(within(view.container).queryByTestId("she-home-messages")).toBeNull();
  });

  it("keeps old records reachable by an explicit full-session button targeting the same hostSessionId, never auto-selects on mount", async () => {
    const server = installServer({ inbox: makeInbox() });
    const openSession = vi.fn();
    const view = render(createElement(SheHomePage, { openSession }));
    await waitFor(() => expect(within(view.container).getByTestId("she-home-status").getAttribute("data-session-phase")).toBe("ready"));
    await waitFor(() => expect(within(view.container).queryByTestId("she-home-chat-empty")).toBeTruthy());
    expect(openSession).not.toHaveBeenCalled();
    expect(server.calls.some((call) => call.path === "/home/daily-session")).toBe(true);
    fireEvent.click(within(view.container).getByTestId("she-home-open-session"));
    expect(openSession).toHaveBeenCalledTimes(1);
    // 只打开当前探测到的同一目标，绝不传 undefined 让壳层乱挑「最近会话」
    expect(openSession).toHaveBeenCalledWith("session-daily-1");
    expect(within(view.container).getByTestId("she-home-chat-notice").textContent).toBe("已请求打开会话");
  });

  it("preserves focus chat deep link and redirects legacy focus inbox to 她的进化", async () => {
    installServer({ inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")] }) });
    const onHandled = vi.fn();
    const view = render(createElement(SheHomePage, { navTarget: { subTab: "home", focus: "chat", seq: 21 }, onNavTargetHandled: onHandled }));
    expect(onHandled).toHaveBeenCalledWith(21);
    expect(within(view.container).getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(within(view.container).getByTestId("she-home-chat-input"));

    view.rerender(createElement(SheHomePage, {
      navTarget: { subTab: "home", focus: "inbox", seq: 22 },
      onNavTargetHandled: onHandled,
    }));
    await waitFor(() => expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true"));
    expect(onHandled).toHaveBeenCalledWith(22);
    expect(within(view.container).queryByTestId("she-home-pending")).toBeNull();
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产"));
  });
});

describe("立绘视频：等比同框、常驻三层、onPlaying 交叉淡入、失败与弱动效", () => {
  it("keeps three persistent video nodes across idle/greeting/listening and never swaps identity", async () => {
    const view = render(createElement(SheHomePage, {}));
    const idle = within(view.container).getByTestId("she-home-stage-video-idle") as HTMLVideoElement;
    const greeting = within(view.container).getByTestId("she-home-stage-video-greeting") as HTMLVideoElement;
    const listening = within(view.container).getByTestId("she-home-stage-video-listening") as HTMLVideoElement;
    expect(idle.getAttribute("src")).toBe(HOME_VIDEO_URLS.idle);
    expect(greeting.getAttribute("src")).toBe(HOME_VIDEO_URLS.greeting);
    expect(listening.getAttribute("src")).toBe(HOME_VIDEO_URLS.listening);
    expect(idle.loop).toBe(true);
    expect(greeting.loop).toBe(false);

    fireEvent.playing(idle);
    await waitFor(() => expect(idle.classList.contains("is-visible")).toBe(true));
    fireEvent.click(within(view.container).getByTestId("she-home-stage-hit"));
    expect(within(view.container).getByTestId("she-home-stage").getAttribute("data-stage-state")).toBe("greeting");
    // 新层 onPlaying 之前：旧层保持可见，新层不可见。
    expect(greeting.classList.contains("is-visible")).toBe(false);
    expect(idle.classList.contains("is-visible")).toBe(true);
    fireEvent.playing(greeting);
    await waitFor(() => expect(greeting.classList.contains("is-visible")).toBe(true));
    // 新层可见后旧层仍短暂保留用于淡出，随后移除可见集合。
    expect(idle.classList.contains("is-visible")).toBe(true);
    await waitFor(() => expect(idle.classList.contains("is-visible")).toBe(false), { timeout: 1500 });

    expect(within(view.container).getByTestId("she-home-stage-video-idle")).toBe(idle);
    expect(within(view.container).getByTestId("she-home-stage-video-greeting")).toBe(greeting);
    expect(within(view.container).getByTestId("she-home-stage-video-listening")).toBe(listening);
    expect(within(view.container).getByTestId("she-home-stage-bubble").textContent).toContain("非模型生成");
  });

  it("falls back to a same-frame static portrait and note when all videos fail", async () => {
    const view = render(
      createElement("div", { className: "she-stage-frame", "data-testid": "she-home-stage-frame-placeholder" },
        createElement(SheHomeStage, { state: "greeting", reducedMotion: false })),
    );
    expect(within(view.container).getByTestId("she-home-stage-frame-placeholder")).toBeTruthy();
    for (const name of ["idle", "greeting", "listening"]) {
      fireEvent.error(within(view.container).getByTestId(`she-home-stage-video-${name}`));
    }
    await waitFor(() => expect(within(view.container).getByTestId("she-home-stage-static")).toBeTruthy());
    expect(view.container.querySelector("video")).toBeNull();
    expect(within(view.container).getByTestId("she-home-stage-static").getAttribute("src")).toContain("r2-she-golden-smile.webp");
    expect(within(view.container).getByTestId("she-home-stage").getAttribute("data-video-fallback")).toBe("true");
    expect(within(view.container).getByTestId("she-home-stage-fallback-note").textContent).toBe(HOME_COPY.fallbackNote);
    expect(within(view.container).getByTestId("she-home-stage-bubble").textContent).toContain("非模型生成");
  });

  it("renders only a static portrait in the same frame when reducedMotion is on", () => {
    const view = render(createElement(SheHomeStage, { state: "idle", reducedMotion: true }));
    expect(view.container.querySelector("video")).toBeNull();
    const img = within(view.container).getByTestId("she-home-stage-static");
    expect(img.getAttribute("src")).toContain("r2-she-golden-master.webp");
    expect(within(view.container).getByTestId("she-home-stage-reduced-note").textContent).toBe(HOME_COPY.reducedMotionNote);
    expect(within(view.container).getByTestId("she-home-stage").getAttribute("data-reduced-motion")).toBe("true");
    view.rerender(createElement(SheHomeStage, { state: "greeting", reducedMotion: true }));
    expect(within(view.container).getByTestId("she-home-stage-static").getAttribute("src")).toContain("r2-she-golden-smile.webp");
  });

  it("pauses videos while inactive and resumes playback when active again", { timeout: 20000 }, async () => {
    const view = render(createElement(SheHomeStage, { state: "idle", isActive: false }));
    await waitFor(() => expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled());
    (HTMLMediaElement.prototype.play as unknown as ReturnType<typeof vi.fn>).mockClear();
    view.rerender(createElement(SheHomeStage, { state: "idle", isActive: true }));
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
  });

  it("locks the anti-jump contract in source and CSS, with a mutation-sensitive detector", () => {
    const stageSource = readFileSync(join(REPO_ROOT, "src/client/home/SheHomeStage.tsx"), "utf8");
    const detectsKeyRemount = (source: string): boolean => /<video[\s\S]{0,300}?key=\{[^}]*videoUrl[^}]*\}/.test(source);
    expect(detectsKeyRemount(stageSource)).toBe(false);
    // 失败回归对照：同样的检测器对旧实现（key 重挂）必须变红，不能是永远绿灯。
    expect(detectsKeyRemount('<video key={visual.videoUrl} data-testid="she-home-stage-video" />')).toBe(true);
    expect(stageSource).toContain("onPlaying=");
    expect(stageSource).not.toContain("key={visual.videoUrl}");
    expect(SHE_HOME_CSS).toContain("aspect-ratio: 786 / 1178");
    expect(SHE_HOME_CSS).toContain("object-fit: contain");
    expect(SHE_HOME_CSS).not.toContain("she-breathe");
    expect(SHE_HOME_CSS).not.toMatch(/\.she-stage-media\s*\{[^}]*object-fit:\s*cover/);
  });
});

describe("她的进化：合并审批台", () => {
  function readyInbox() {
    const fnProposal = makeProposal("prop-fn", "把配色说明改得更清楚", {
      storyCard: {
        ...makeProposal("prop-fn", "把配色说明改得更清楚").storyCard,
        provenanceKind: "function",
        provenanceId: "fn-copy",
      },
    });
    const compareProposal = makeProposal("prop-compare", "先确认预算再给方案", { supersedesEntryId: "mem_old" });
    const brewing = makeProposal("prop-brew", "还在核对的提案", { readyState: "brewing", preflight: { ...makeProposal("x", "x").preflight, snoozed: true } });
    return makeInbox({
      ready: [fnProposal, compareProposal],
      brewing: [brewing],
      highRiskApprovals: [APPROVAL],
    });
  }

  it("uses triage desk layout with fixed verdict area, unified risk filter, brewing preflight and merged toolkit", async () => {
    const server = installServer({
      inbox: readyInbox(),
      detail: FUNCTION_DETAIL,
      provenance: PROVENANCE,
      onPost: (path, body, state) => {
        if (path === "/evolution/proposals/prop-fn/cases") return envelope({ caseId: "case-new" }, 201);
        if (path === "/evolution/proposals/prop-fn/outcome") return envelope({ ok: true });
        if (path === "/functions/fn-copy/cases") return envelope({ caseId: "case-new" }, 201);
        if (path === "/functions/fn-copy/outcome") return envelope({ ok: true });
        if (path === "/functions/fn-copy/cases" ) return envelope({ caseId: "case-new" }, 201);
        if (path.endsWith("/preflight")) {
          const p = state.inbox.brewing[0];
          state.inbox = makeInbox({
            ready: [{ ...p, readyState: "ready" }, ...state.inbox.ready],
            highRiskApprovals: state.inbox.highRiskApprovals,
          });
          return envelope({ ...p, readyState: "ready" });
        }
        void body;
        return undefined;
      },
    });
    const view = render(createElement(SheHomePage, {}));
    fireEvent.click(within(view.container).getByTestId("she-tab-growth"));
    await waitFor(() => expect(within(view.container).getByTestId("m6x-triage-desk")).toBeTruthy());
    await waitFor(() => expect(view.container.querySelector(".ev-desk")).toBeTruthy());
    // 底栏（审批操作区）位于详情卡内部，随定高链固定可见。
    await waitFor(() => expect(view.container.querySelector(".ev-verdict")).toBeTruthy());
    expect(within(view.container).getByTestId("m6x-triage-desk").textContent).toContain("采纳");

    // 风险筛选补齐 high。
    const riskGroup = within(view.container).getByRole("group", { name: "风险过滤" });
    expect(within(riskGroup).getByRole("button", { name: "高风险" })).toBeTruthy();
    fireEvent.click(within(riskGroup).getByRole("button", { name: "高风险" }));
    await waitFor(() => expect(view.container.querySelector(".ev-queue")?.textContent).toContain("向客户群发送交付说明"));
    expect(view.container.querySelector(".ev-queue")?.textContent).not.toContain("把配色说明改得更清楚");

    // 回到全部，验证新旧对照 + 关联职能工具箱。
    fireEvent.click(within(riskGroup).getByRole("button", { name: "全部" }));
    const queueEl = view.container.querySelector(".ev-list") as HTMLElement;
    await waitFor(() => expect(queueEl.textContent).toContain("把配色说明改得更清楚"));
    fireEvent.click(within(queueEl).getByText("把配色说明改得更清楚"));
    const toolkit = await within(view.container).findByTestId("m6x-toolkit");
    await waitFor(() => expect(toolkit.textContent).toContain("配色说明（fn-copy）"));
    fireEvent.click(within(view.container).getByTestId("m6x-toolkit-ask-toggle"));
    fireEvent.change(within(view.container).getByTestId("m6x-toolkit-ask-title"), { target: { value: "客户问色值" } });
    fireEvent.change(within(view.container).getByTestId("m6x-toolkit-ask-expected"), { target: { value: "先问用途再给色值" } });
    fireEvent.click(within(view.container).getByTestId("m6x-toolkit-ask-save"));
    await waitFor(() => {
      const call = server.calls.find((c) => c.path === "/functions/fn-copy/cases" && c.method === "POST");
      expect(call).toBeTruthy();
      expect(call?.body).toMatchObject({
        kind: "golden",
        sourceKind: "manual",
        title: "客户问色值",
        expectedBehavior: "先问用途再给色值",
      });
    });
    fireEvent.click(within(view.container).getByTestId("m6x-toolkit-outcome-toggle"));
    fireEvent.click(within(view.container).getByTestId("m6x-toolkit-outcome-fail"));
    fireEvent.change(within(view.container).getByTestId("m6x-toolkit-outcome-note"), { target: { value: "实际漏问了预算" } });
    fireEvent.click(within(view.container).getByTestId("m6x-toolkit-outcome-save"));
    await waitFor(() => {
      const call = server.calls.find((c) => c.path === "/functions/fn-copy/outcome" && c.method === "POST");
      expect(call).toBeTruthy();
      expect(call?.body).toMatchObject({ success: false, revisionId: "rev-3", note: "实际漏问了预算" });
    });
    fireEvent.click(within(queueEl).getByText("先确认预算再给方案"));
    await waitFor(() => expect(within(view.container).getByTestId("m6x-old-rule").textContent).toBe(PROVENANCE.root.excerpt));
    expect(within(view.container).getByTestId("m6x-new-rule").textContent).toContain("先确认预算再给方案");

    // 暂缓与核对中：真实恢复预检。
    fireEvent.click(within(view.container).getByTestId("sf-growth-bucket-brewing"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("还在核对的提案"));
    expect(within(view.container).queryByTestId("sf-growth-adopt")).toBeNull();
    fireEvent.click(within(view.container).getByTestId("sf-growth-restore-preflight"));
    await waitFor(() => {
      const call = server.calls.find((c) => c.path === "/evolution/proposals/prop-brew/preflight");
      expect(call?.method).toBe("POST");
      expect(call?.body).toEqual({});
    });
  });

  it("adopts with the real owner/admission payload, advances in order and reports failures honestly", { timeout: 15000 }, async () => {
    let failNextAdopt = false;
    const p1 = makeProposal("prop-1", "第一条提案");
    const p2 = makeProposal("prop-2", "第二条提案");
    const p3 = makeProposal("prop-3", "第三条提案");
    const server = installServer({
      inbox: makeInbox({ ready: [p1, p2, p3] }),
      onPost: (path, body, state) => {
        if (path === "/evolution/proposals/prop-1/adopt") {
          if (failNextAdopt) return failEnvelope(400, "PROPOSAL_NOT_READY", "提案尚未通过预检");
          expect(body).toMatchObject({ actor: "owner", note: "direct_adopt", admissionNote: "这次先这样用" });
          state.inbox = makeInbox({ ready: [p2, p3] });
          return envelope({ publishedEntryId: "mem-new", wasEdited: false, distilledCaseId: null });
        }
        return undefined;
      },
    });
    const view = render(createElement(SheHomePage, {}));
    fireEvent.click(within(view.container).getByTestId("she-tab-growth"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("第一条提案"));

    // 失败路径：如实报错，不前进、不假成功。
    failNextAdopt = true;
    fireEvent.change(within(view.container).getByLabelText("录入说明（选填）"), { target: { value: "这次先这样用" } });
    fireEvent.click(within(view.container).getByTestId("sf-growth-adopt"));
    await waitFor(() => {
      const alert = within(view.container).getByRole("alert");
      expect(alert.textContent).toContain("提案尚未通过预检");
    });
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("第一条提案");

    // 成功路径：真实载荷，随后顺序前进到第二条（列表对应位置递补，而非跳回第一行）。
    failNextAdopt = false;
    await waitFor(() => expect((within(view.container).getByTestId("sf-growth-adopt") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(view.container).getByTestId("sf-growth-adopt"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("第二条提案"));
    const call = server.calls.find((c) => c.path === "/evolution/proposals/prop-1/adopt");
    expect(call?.body).toEqual({ actor: "owner", note: "direct_adopt", admissionNote: "这次先这样用" });
  });

  it("rejects with a required reason, snoozes, and opens the AI delegation confirm dialog", { timeout: 15000 }, async () => {
    const p1 = makeProposal("prop-1", "第一条提案");
    const p2 = makeProposal("prop-2", "第二条提案");
    const server = installServer({
      inbox: makeInbox({ ready: [p1, p2] }),
      onPost: (path, body, state) => {
        if (path === "/evolution/proposals/prop-1/reject") {
          expect(body).toEqual({ reason: "证据不足，结论下得太满", actor: "owner" });
          state.inbox = makeInbox({ ready: [p2] });
          return envelope({ distilledCaseId: "case-x" });
        }
        if (path === "/evolution/proposals/prop-1/snooze") {
          expect(body).toEqual({ reason: "暂缓处理", actor: "owner" });
          state.inbox = makeInbox({ ready: [p2] });
          return envelope({ downgradeLevel: 1 });
        }
        if (path === "/evolution/proposals/prop-2/delegate-ai") {
          expect(body).toEqual({ actor: "owner" });
          return envelope({ authorizationId: "auth-1", taskId: "task-1", proposal: { ...p2, aiDelegation: { status: "pending", authorizationId: "auth-1", taskId: "task-1" } } });
        }
        return undefined;
      },
    });
    const view = render(createElement(SheHomePage, {}));
    fireEvent.click(within(view.container).getByTestId("she-tab-growth"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("第一条提案"));

    await waitFor(() => expect((within(view.container).getByTestId("sf-growth-reject") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(view.container).getByTestId("sf-growth-reject"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "拒绝提案" })).toBeTruthy(), { timeout: 3000 });
    const rejectDialog = screen.getByRole("dialog", { name: "拒绝提案" });
    fireEvent.click(within(rejectDialog).getByRole("button", { name: "证据不足，结论下得太满" }));
    fireEvent.click(within(rejectDialog).getByRole("button", { name: "确认拒绝" }));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("第二条提案"));

    fireEvent.click(within(view.container).getByRole("button", { name: /授权 AI 判断/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "授权 AI 判断" })).toBeTruthy(), { timeout: 3000 });
    const delegateDialog = screen.getByRole("dialog", { name: "授权 AI 判断" });
    fireEvent.click(within(delegateDialog).getByRole("button", { name: "确认授权" }));
    await waitFor(() => {
      const call = server.calls.find((c) => c.path === "/evolution/proposals/prop-2/delegate-ai");
      expect(call?.method).toBe("POST");
    });
    await waitFor(() => expect(within(view.container).getByText(/已提交 AI 判断/)).toBeTruthy(), { timeout: 3000 });
  });

  it("supports keyboard E/R/S/O/Enter shortcuts only while the evolution tab is active", { timeout: 15000 }, async () => {
    const p1 = makeProposal("prop-1", "第一条提案");
    const p2 = makeProposal("prop-2", "第二条提案");
    installServer({ inbox: makeInbox({ ready: [p1, p2] }), provenance: PROVENANCE });
    const view = render(createElement(SheHomePage, {}));
    fireEvent.click(within(view.container).getByTestId("she-tab-growth"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("第一条提案"));

    fireEvent.keyDown(window, { key: "j" });
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("第二条提案"));
    fireEvent.keyDown(window, { key: "e" });
    expect(await within(view.container).findByLabelText("修订标题")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(within(view.container).queryByLabelText("修订标题")).toBeNull());

    // 切回日常后单键快捷键不再生效。
    fireEvent.click(within(view.container).getByTestId("she-tab-home"));
    fireEvent.keyDown(window, { key: "e" });
    expect(within(view.container).queryByLabelText("修订标题")).toBeNull();
  });

  it("reports real inbox errors and never fakes an empty success", { timeout: 15000 }, async () => {
    installServer({ inbox: makeInbox(), failInbox: true });
    const view = render(createElement(SheHomePage, {}));
    fireEvent.click(within(view.container).getByTestId("she-tab-growth"));
    await waitFor(() => expect(within(view.container).getByText(/待拍板读取失败/)).toBeTruthy());
    expect(within(view.container).queryByTestId("sf-growth-title")).toBeNull();
  });

  it("shows both ready proposals and high-risk approvals, decides an approval, refreshes and syncs counts", async () => {
    const p1 = makeProposal("prop-1", "待拍板提案一");
    const server = installServer({
      inbox: makeInbox({ ready: [p1], highRiskApprovals: [APPROVAL] }),
      onPost: (path, body, state) => {
        if (path === "/approvals/apr_high_9/decide") {
          expect(body).toEqual({ decision: "approved", actor: "owner" });
          state.inbox = makeInbox({ ready: [p1], highRiskApprovals: [] });
          return envelope({ decision: "approved" });
        }
        return undefined;
      },
    });
    const view = render(createElement(SheHomePage, {}));
    fireEvent.click(within(view.container).getByTestId("she-tab-growth"));
    await waitFor(() => expect(view.container.querySelector(".ev-desk")).toBeTruthy());
    expect(within(view.container).getByTestId("sf-growth-bucket-pending").textContent).toContain("1 条提案");
    expect(within(view.container).getByTestId("sf-growth-bucket-pending").textContent).toContain("1 条审批");
    // 默认队列高风险审批在前，已就绪提案紧随其后，两组都可见。
    const queue = view.container.querySelector(".ev-list") as HTMLElement;
    expect(queue?.textContent).toContain("向客户群发送交付说明");
    expect(queue?.textContent).toContain("待拍板提案一");
    // 队列行与右侧详情会同时显示同一标题（合法渲染）：只在队列容器内点选行按钮，避免全局文本查询命中两处。
    fireEvent.click(within(queue).getByRole("button", { name: /向客户群发送交付说明/ }));
    await waitFor(() => expect(view.container.querySelector(".ev-verdict")?.textContent).toContain("批准放行"));
    fireEvent.click(within(view.container).getByRole("button", { name: "批准放行" }));
    await waitFor(() => expect(document.querySelector(".sf-confirm-wrap")).toBeTruthy());
    fireEvent.click(within(document.querySelector(".sf-confirm-wrap") as HTMLElement).getByText("确认批准"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("待拍板提案一"));
    const call = server.calls.find((c) => c.path === "/approvals/apr_high_9/decide");
    expect(call?.method).toBe("POST");
    expect(call?.body).toEqual({ decision: "approved", actor: "owner" });
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-bucket-pending").textContent).toContain("0 条审批"));
    expect(within(view.container).getByTestId("sf-growth-bucket-pending").textContent).toContain("1 条提案");
    expect(within(view.container).queryByText("向客户群发送交付说明")).toBeNull();
  });
});

describe("经验学习与深链兼容", () => {
  it("shows 学习批次 / 成长记录 sub-features with real batch lab and records", { timeout: 15000 }, async () => {
    installServer({
      inbox: makeInbox({
        metrics: { ...METRICS, adoptedTotal: 2 },
        recentSignals: [{ signalId: "sig_1", kind: "edit_diff", targetKind: "admission", targetId: "prop-1", actor: "owner", summary: "采纳后改了一句", distilledStatus: "distilled", distilledCaseId: "case_1", createdAt: NOW }],
      }),
    });
    const view = render(createElement(SheHomePage, {}));
    fireEvent.click(within(view.container).getByTestId("she-tab-learning"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-tab-batches").getAttribute("aria-selected")).toBe("true"));
    const batches = within(view.container).getByTestId("sf-growth-panel-batches");
    await waitFor(() => expect(batches.querySelector(".ev-workbench")).toBeTruthy());
    expect(batches.querySelectorAll('[role="tab"]').length).toBe(0);
    const navButtons = Array.from(batches.querySelectorAll<HTMLButtonElement>(".ev-workbench nav button"));
    expect(navButtons[0]?.textContent).toContain("历史对话");
    expect(navButtons[0]?.getAttribute("aria-pressed")).toBe("true");
    expect(batches.textContent).toContain("历史对话初筛");
    expect(batches.textContent).toContain("自动初筛历史对话");

    fireEvent.click(within(view.container).getByTestId("sf-growth-tab-records"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-tab-records").getAttribute("aria-selected")).toBe("true"));
    const records = within(view.container).getByTestId("sf-growth-panel-records");
    await waitFor(() => expect(within(records).getByTestId("ev-records-inline")).toBeTruthy());
    expect(records.textContent).toContain("已采纳 2 条");
    expect(records.textContent).toContain("采纳后改了一句");
    expect(within(view.container).getByTestId("she-learning-home").getAttribute("data-learning-view")).toBe("records");
  });

  it("maps legacy groupKind / analysisNav / batches / records deep links to 经验学习", { timeout: 15000 }, async () => {
    installServer({ inbox: makeInbox() });
    const onHandled = vi.fn();
    const view = render(createElement(SheHomePage, {
      navTarget: { groupKind: "corpus_triage", seq: 11 },
      onNavTargetHandled: onHandled,
    }));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-tab-batches").getAttribute("aria-selected")).toBe("true"));
    expect(within(view.container).getByTestId("she-tab-learning").getAttribute("aria-selected")).toBe("true");
    expect(onHandled).toHaveBeenCalledWith(11);
    await waitFor(() => {
      const panel = within(view.container).getByTestId("sf-growth-panel-batches");
      const navButtons = Array.from(panel.querySelectorAll<HTMLButtonElement>(".ev-workbench nav button"));
      expect(navButtons[0]?.textContent).toContain("历史对话");
      expect(navButtons[0]?.getAttribute("aria-pressed")).toBe("true");
    });

    // 用户手动切走后，同 seq 重渲染 / 清空 prop 都不得把他拽回经验学习。
    fireEvent.click(within(view.container).getByTestId("she-tab-home"));
    view.rerender(createElement(SheHomePage, {
      navTarget: { groupKind: "corpus_triage", seq: 11 },
      onNavTargetHandled: onHandled,
    }));
    expect(within(view.container).getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");
    view.rerender(createElement(SheHomePage, { navTarget: null, onNavTargetHandled: onHandled }));
    expect(within(view.container).getByTestId("she-tab-home").getAttribute("aria-selected")).toBe("true");

    // 旧 analysisNav 与 growthView:"records" 也落到对应子功能。
    view.rerender(createElement(SheHomePage, { analysisNav: { groupKind: "corpus_triage", seq: 5 } }));
    await waitFor(() => expect(within(view.container).getByTestId("she-tab-learning").getAttribute("aria-selected")).toBe("true"));
    expect(within(view.container).getByTestId("sf-growth-tab-batches").getAttribute("aria-selected")).toBe("true");
    view.rerender(createElement(SheHomePage, { navTarget: { subTab: "growth", growthView: "records", seq: 12 } }));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-tab-records").getAttribute("aria-selected")).toBe("true"));
  });

  it("maps legacy growthView stage/triage to 她的进化 and keeps mixed pages from bouncing", { timeout: 15000 }, async () => {
    installServer({ inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")] }) });
    const view = render(createElement(SheHomePage, { navTarget: { subTab: "growth", growthView: "stage", seq: 13 } }));
    await waitFor(() => expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("先确认交期再排产"));
    view.rerender(createElement(SheHomePage, { navTarget: { subTab: "growth", growthView: "triage", seq: 14 } }));
    expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true");
  });
});

describe("深链：proposal 精确定位（ready / brewing / 未找到）", () => {
  it("legacy requestedProposalId selects the proposal inside 她的进化 and reports once", async () => {
    installServer({ inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产"), makeProposal("prop-b", "把配色说明改得更清楚")] }) });
    const onResult = vi.fn();
    const view = render(createElement(SheHomePage, { requestedProposalId: "prop-b", proposalNavSeq: 9, onProposalNavResult: onResult }));
    expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(9, true));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("把配色说明改得更清楚"));
    // 清空旧 prop 不改变已选提案，也不抢回页签。
    view.rerender(createElement(SheHomePage, { requestedProposalId: null, proposalNavSeq: 9, onProposalNavResult: onResult }));
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("把配色说明改得更清楚");
    expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true");
  });

  it("locates a brewing proposal in its own bucket and acknowledges it", async () => {
    const snoozed = makeProposal("prop-brew", "还在核对的提案", { readyState: "brewing", preflight: { ...makeProposal("x", "x").preflight, snoozed: true } });
    installServer({ inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")], brewing: [snoozed] }) });
    const onNavHandled = vi.fn();
    const onResult = vi.fn();
    render(createElement(SheHomePage, {
      navTarget: { proposalId: "prop-brew", seq: 12 },
      onNavTargetHandled: onNavHandled,
      onProposalNavResult: onResult,
    }));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(12, true));
    expect(onNavHandled).toHaveBeenCalledWith(12);
    await waitFor(() => expect(screen.getByTestId("sf-growth-bucket-brewing").getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(screen.getByTestId("sf-growth-title").textContent).toContain("还在核对的提案"));
  });

  it("reports false once and shows a truthful note when the proposal is missing; no POST", async () => {
    const server = installServer({ inbox: makeInbox({ ready: [makeProposal("prop-a", "先确认交期再排产")] }) });
    const onResult = vi.fn();
    render(createElement(SheHomePage, { requestedProposalId: "prop_missing", proposalNavSeq: 8, onProposalNavResult: onResult }));
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(8, false), { timeout: 6000 });
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("sf-growth-nav-note").textContent).toBe(HOME_COPY.growthNavNotFound);
    expect(server.calls.some((call) => call.method !== "GET")).toBe(false);
  });

  it("revalidates a fresh cache miss once before reporting not-found, then finds a just-ready proposal", { timeout: 20000 }, async () => {
    let inboxCalls = 0;
    let releaseSecond: (() => void) | null = null;
    const oldInbox = makeInbox();
    const newInbox = makeInbox({ ready: [makeProposal("prop-new", "刚送来的新提案")] });
    const server = installServer({ inbox: oldInbox });
    const baseFetch = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
    baseFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = String(input);
      const path = raw.replace(/^\/superfish\/api/, "").split("?")[0] ?? raw;
      const method = (init?.method ?? "GET").toUpperCase();
      if (path === "/evolution/inbox" && method === "GET") {
        inboxCalls += 1;
        if (inboxCalls === 1) return envelope(oldInbox);
        return new Promise<Response>((resolve) => {
          releaseSecond = () => resolve(envelope(newInbox));
        });
      }
      if (path === "/overview") return envelope({ counts: { pendingDecisions: 0, readyDecisions: 0, memories: 0 } });
      return envelope({});
    });
    const onResult = vi.fn();
    const view = render(createElement(SheHomePage, {}));
    fireEvent.click(within(view.container).getByTestId("she-tab-growth"));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-empty")).toBeTruthy());
    expect(inboxCalls).toBe(1);
    view.rerender(createElement(SheHomePage, { requestedProposalId: "prop-new", proposalNavSeq: 15, onProposalNavResult: onResult }));
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-locating").textContent).toContain("正在定位提案…"), { timeout: 4000 });
    expect(inboxCalls).toBe(2);
    expect(onResult).not.toHaveBeenCalled();
    expect(within(view.container).queryByTestId("sf-growth-nav-note")).toBeNull();
    releaseSecond?.();
    await waitFor(() => expect(onResult).toHaveBeenCalledWith(15, true), { timeout: 5000 });
    expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("刚送来的新提案");
    expect(onResult).not.toHaveBeenCalledWith(15, false);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(server.calls.some((call) => call.method !== "GET")).toBe(false);
  });

  it("empty / undefined / null proposalId lands on the merged default queue without false not-found", { timeout: 15000 }, async () => {
    const brewing = makeProposal("prop-brew", "暂缓的提案", { readyState: "brewing", preflight: { ...makeProposal("x", "x").preflight, snoozed: true } });
    installServer({ inbox: makeInbox({ brewing: [brewing] }) });
    const onHandled = vi.fn();
    const onResult = vi.fn();
    const view = render(createElement(SheHomePage, { navTarget: { proposalId: "", seq: 31 }, onNavTargetHandled: onHandled, onProposalNavResult: onResult }));
    await waitFor(() => expect(onHandled).toHaveBeenCalledWith(31));
    expect(onResult).not.toHaveBeenCalled();
    expect(within(view.container).queryByTestId("sf-growth-nav-note")).toBeNull();
    await waitFor(() => expect(within(view.container).getByTestId("sf-growth-title").textContent).toContain("暂缓的提案"), { timeout: 6000 });
    expect(within(view.container).getByTestId("sf-growth-bucket-brewing").getAttribute("aria-selected")).toBe("true");

    onHandled.mockClear();
    view.rerender(createElement(SheHomePage, { navTarget: { proposalId: undefined as unknown as string, seq: 32 }, onNavTargetHandled: onHandled, onProposalNavResult: onResult }));
    await waitFor(() => expect(onHandled).toHaveBeenCalledWith(32));
    expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true");
    expect(within(view.container).queryByTestId("sf-growth-nav-note")).toBeNull();
    expect(onResult).not.toHaveBeenCalled();
  });
});

/**
 * p1-home-fix（task-43）四缺陷定向回归（只追加，不改上方既有 25 例）：
 * A 窄屏队列轨道保底非零高度不塌缩；B 未找到提示在空目标/重定向深链与手动选行后清除；
 * C AbortError 不误判视频损坏、真实媒体错误仍降级；D 窄屏日常对话最小高度与空态可滚可达。
 */
describe("p1-home-fix 四缺陷定向回归", () => {
  function extractAtRuleBlocks(css: string, headerNeedle: string): string[] {
    const blocks: string[] = [];
    let from = 0;
    while (true) {
      const idx = css.indexOf(headerNeedle, from);
      if (idx < 0) break;
      const open = css.indexOf("{", idx + headerNeedle.length);
      if (open < 0) break;
      let depth = 0;
      let end = open;
      for (; end < css.length; end += 1) {
        if (css[end] === "{") depth += 1;
        else if (css[end] === "}") {
          depth -= 1;
          if (depth === 0) {
            end += 1;
            break;
          }
        }
      }
      blocks.push(css.slice(open + 1, end - 1));
      from = end;
    }
    return blocks;
  }

  function ruleBodyIn(blockCss: string, selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(blockCss);
    return match ? match[1]! : "";
  }

  function narrowQueueSurvives(css: string): boolean {
    const blocks = extractAtRuleBlocks(css, "@container sf (max-width: 760px)")
      .filter((b) => b.includes(".sf-she-home .sf-evolution .ev-desk"));
    if (!blocks.length) return false;
    const narrow = blocks[blocks.length - 1]!;
    const desk = ruleBodyIn(narrow, ".sf-she-home .sf-evolution .ev-desk");
    const rowsMatch = /grid-template-rows\s*:\s*([^;]+)/.exec(desk);
    if (!rowsMatch) return false;
    const rows = rowsMatch[1]!.trim();
    const firstTrackMatch = /^(minmax\([^)]*\)|\S+)/.exec(rows);
    if (!firstTrackMatch) return false;
    const firstTrack = firstTrackMatch[1]!;
    if (firstTrack === "auto") return false;
    const firstMin = /minmax\(\s*(\d+(?:\.\d+)?)px/.exec(firstTrack);
    if (!firstMin || Number(firstMin[1]) < 200) return false;
    const queue = ruleBodyIn(narrow, ".sf-she-home .sf-evolution .ev-pending .ev-queue");
    if (!/max-height\s*:\s*none\b/.test(queue)) return false;
    if (!/min-height\s*:\s*0\b/.test(queue)) return false;
    const list = ruleBodyIn(narrow, ".sf-she-home .sf-evolution .ev-pending .ev-queue .ev-list");
    if (!/overflow-y\s*:\s*auto\b/.test(list) || !/min-height\s*:\s*0\b/.test(list)) return false;
    return true;
  }

  function narrowDailySurvives(css: string): boolean {
    const blocks = extractAtRuleBlocks(css, "@media (max-width: 1080px)")
      .filter((b) => b.includes(".sf-she-home .she-daily"));
    if (!blocks.length) return false;
    const narrow = blocks[blocks.length - 1]!;
    const daily = ruleBodyIn(narrow, ".sf-she-home .she-daily");
    const rowsMatch = /grid-template-rows\s*:\s*([^;]+)/.exec(daily);
    if (!rowsMatch) return false;
    const firstTrackMatch = /^(minmax\([^)]*\)|\S+)/.exec(rowsMatch[1]!.trim());
    if (!firstTrackMatch) return false;
    const firstMin = /minmax\(\s*(\d+(?:\.\d+)?)px/.exec(firstTrackMatch[1]!);
    if (!firstMin || Number(firstMin[1]) < 240) return false;
    const thread = ruleBodyIn(narrow, ".sf-she-home .she-chat-thread");
    const threadMin = /min-height\s*:\s*(\d+(?:\.\d+)?)px/.exec(thread);
    if (!threadMin || Number(threadMin[1]) < 100) return false;
    const empty = ruleBodyIn(narrow, ".sf-she-home .she-chat-empty");
    if (!/margin\s*:\s*0\s+auto\b/.test(empty) || /margin\s*:\s*auto\b/.test(empty)) return false;
    return true;
  }

  it("A 窄屏队列轨道保底非零高度且解除 max-height 截断，检测器对 0px 塌缩样例必红", async () => {
    const { EVOLUTION_STYLES } = await import("../src/client/pages/evolution/styles.ts");
    expect(narrowQueueSurvives(EVOLUTION_STYLES)).toBe(true);
    const collapsedSample = EVOLUTION_STYLES.replace(
      "grid-template-rows: minmax(320px, 1.4fr) minmax(0, 1fr);",
      "grid-template-rows: auto minmax(0, 1fr);",
    );
    expect(collapsedSample).not.toBe(EVOLUTION_STYLES);
    expect(narrowQueueSurvives(collapsedSample)).toBe(false);
    const cappedSample = EVOLUTION_STYLES.replace(
      "max-height: none;\n    overflow: hidden;\n  }\n  .sf-she-home .sf-evolution .ev-queue-top",
      "max-height: min(223px, 34dvh);\n    overflow: hidden;\n  }\n  .sf-she-home .sf-evolution .ev-queue-top",
    );
    expect(narrowQueueSurvives(cappedSample)).toBe(false);
  });

  it("B1 深链未找到提示后，空 proposalId 深链清除旧提示且不产生误报回调", { timeout: 15000 }, async () => {
    const server = installServer({
      inbox: makeInbox({
        ready: [makeProposal("prop-a", "先确认交期再排产"), makeProposal("prop-b", "把配色说明改得更清楚")],
      }),
    });
    const onHandled = vi.fn();
    const onResult = vi.fn();
    const view = render(createElement(SheHomePage, {
      navTarget: { proposalId: "prop-missing-b1", seq: 101 },
      onNavTargetHandled: onHandled,
      onProposalNavResult: onResult,
    }));
    await waitFor(() => expect(screen.getByTestId("sf-growth-nav-note").textContent).toContain("未找到该提案"), { timeout: 8000 });
    expect(onResult).toHaveBeenCalledWith(101, false);

    view.rerender(createElement(SheHomePage, {
      navTarget: { proposalId: "", seq: 102 },
      onNavTargetHandled: onHandled,
      onProposalNavResult: onResult,
    }));
    await waitFor(() => expect(screen.queryByTestId("sf-growth-nav-note")).toBeNull(), { timeout: 4000 });
    expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true");
    expect(onHandled).toHaveBeenCalledWith(102);
    expect(onResult.mock.calls.filter(([seq]) => seq === 101).length).toBe(1);
    expect(onResult.mock.calls.some(([seq]) => seq === 102)).toBe(false);
    expect(server.calls.some((call) => call.method !== "GET")).toBe(false);
  });

  it("B2 深链未找到提示后，旧 focus inbox 深链重定向进化台并清除旧提示", { timeout: 15000 }, async () => {
    installServer({
      inbox: makeInbox({
        ready: [makeProposal("prop-a", "先确认交期再排产"), makeProposal("prop-b", "把配色说明改得更清楚")],
      }),
    });
    const onHandled = vi.fn();
    const onResult = vi.fn();
    const view = render(createElement(SheHomePage, {
      navTarget: { proposalId: "prop-missing-b2", seq: 201 },
      onNavTargetHandled: onHandled,
      onProposalNavResult: onResult,
    }));
    await waitFor(() => expect(screen.getByTestId("sf-growth-nav-note").textContent).toContain("未找到该提案"), { timeout: 8000 });

    view.rerender(createElement(SheHomePage, {
      navTarget: { focus: "inbox", seq: 202 },
      onNavTargetHandled: onHandled,
      onProposalNavResult: onResult,
    }));
    await waitFor(() => expect(screen.queryByTestId("sf-growth-nav-note")).toBeNull(), { timeout: 4000 });
    expect(within(view.container).getByTestId("she-tab-growth").getAttribute("aria-selected")).toBe("true");
    expect(onHandled).toHaveBeenCalledWith(202);
    expect(onResult.mock.calls.some(([seq]) => seq === 202)).toBe(false);
  });

  it("B3 深链未找到提示后，用户手动点选其它有效提案行立即清除提示并切换详情", { timeout: 15000 }, async () => {
    installServer({
      inbox: makeInbox({
        ready: [makeProposal("prop-a", "先确认交期再排产"), makeProposal("prop-b", "把配色说明改得更清楚")],
      }),
    });
    render(createElement(SheHomePage, {
      requestedProposalId: "prop-missing-b3",
      proposalNavSeq: 301,
      onProposalNavResult: vi.fn(),
    }));
    await waitFor(() => expect(screen.getByTestId("sf-growth-nav-note").textContent).toContain("未找到该提案"), { timeout: 8000 });

    const queueEl = document.querySelector("#she-panel-evolution .ev-list") as HTMLElement;
    expect(queueEl).toBeTruthy();
    const targetRow = within(queueEl).getByRole("button", { name: /把配色说明改得更清楚/ });
    fireEvent.click(targetRow);

    await waitFor(() => expect(screen.queryByTestId("sf-growth-nav-note")).toBeNull(), { timeout: 4000 });
    await waitFor(() => expect(screen.getByTestId("sf-growth-title").textContent).toContain("把配色说明改得更清楚"));
    expect(within(queueEl).getByRole("button", { name: /把配色说明改得更清楚/ }).getAttribute("aria-current")).toBe("true");
  });

  it("C1 慢网/切页 AbortError 拒绝不锁死为视频损坏，切页暂停恢复后仍能正常播放", { timeout: 15000 }, async () => {
    const { act } = await import("@testing-library/react");
    const playMock = HTMLMediaElement.prototype.play as unknown as ReturnType<typeof vi.fn>;
    playMock.mockImplementation(() => Promise.reject(new DOMException("The play() request was interrupted by a call to pause().", "AbortError")));
    const view = render(createElement(SheHomeStage, { state: "idle", isActive: true, reducedMotion: false }));
    const stage = within(view.container).getByTestId("she-home-stage");
    const idleVideo = within(view.container).getByTestId("she-home-stage-video-idle") as HTMLVideoElement;
    expect(idleVideo.error == null).toBe(true);

    await waitFor(() => expect(playMock.mock.calls.length).toBeGreaterThan(0));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
    expect(stage.getAttribute("data-video-fallback")).toBe("false");
    expect(stage.getAttribute("data-video-mode")).toBe("layered");
    expect(within(view.container).queryByTestId("she-home-stage-fallback-note")).toBeNull();

    view.rerender(createElement(SheHomeStage, { state: "idle", isActive: false, reducedMotion: false }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    playMock.mockClear();
    view.rerender(createElement(SheHomeStage, { state: "idle", isActive: true, reducedMotion: false }));
    await waitFor(() => expect(playMock.mock.calls.length).toBeGreaterThan(0));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
    expect(stage.getAttribute("data-video-fallback")).toBe("false");
    expect(within(view.container).queryByTestId("she-home-stage-fallback-note")).toBeNull();
    expect(view.container.querySelectorAll("video").length).toBe(3);
  });

  it("C2 真实解码/源不支持错误（非 Abort）仍如实触发视频失败降级与提示", { timeout: 15000 }, async () => {
    const playMock = HTMLMediaElement.prototype.play as unknown as ReturnType<typeof vi.fn>;
    playMock.mockImplementation(() => Promise.reject(new DOMException("Unsupported video source", "NotSupportedError")));
    const view = render(createElement(SheHomeStage, { state: "idle", isActive: true, reducedMotion: false }));
    await waitFor(() => expect(within(view.container).getByTestId("she-home-stage").getAttribute("data-video-fallback")).toBe("true"));
    expect(within(view.container).getByTestId("she-home-stage-fallback-note").textContent).toBe(HOME_COPY.fallbackNote);
  });

  it("D 窄屏日常对话最小高度与非居中挤压契约成立，检测器对旧塌缩预算与 margin:auto 必红", () => {
    expect(narrowDailySurvives(SHE_HOME_CSS)).toBe(true);
    const collapsedDaily = SHE_HOME_CSS.replace(
      "grid-template-rows: minmax(396px, 1.3fr) minmax(120px, 1fr);",
      "grid-template-rows: minmax(0, 1fr) minmax(280px, 44%);",
    );
    expect(collapsedDaily).not.toBe(SHE_HOME_CSS);
    expect(narrowDailySurvives(collapsedDaily)).toBe(false);
    const autoMargin = SHE_HOME_CSS.replace("margin: 0 auto;\n    gap: 8px;", "margin: auto;\n    gap: 8px;");
    expect(autoMargin).not.toBe(SHE_HOME_CSS);
    expect(narrowDailySurvives(autoMargin)).toBe(false);
  });
});
