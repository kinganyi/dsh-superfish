// @vitest-environment jsdom
/**
 * 「超级肥鱼」真实主场页（W6）交互验收测试（`tests/she-home-interactive.test.tsx`）。
 *
 * 覆盖：
 * - 纯函数状态机：idle→greeting→idle、idle→listening→idle、2.5s 冷却与 6.5s 兜底超时；
 * - 立绘 URL 全部来自白名单静态路由，`assertPresenceAssetUrl` 拒绝 data:/base64 内联数据；
 * - 舞台组件：视频 `onError` 后降级静态立绘不崩；`reducedMotion` 下不渲染 `<video>` 只显示静态图；
 *   `isActive=false` 暂停播放、恢复后继续播放；待机循环、反应片段不循环；
 * - 主页三页签「日常总控 / 她的进化 / 经验学习」：默认激活「日常总控」，日常不渲染审批队列；
 *   `requestedProposalId` 非空时默认进入「她的进化」并透传定位回调；
 * - 日常直连四端点：进入只读 GET `/home/daily-session` 与 messages；发送走 POST `/send`
 *   且只认匹配的 `admitted:true`（失败保留草稿、如实 alert、不伪造回复、不调 openSession）；
 *   「完整会话」按钮才调用 openSession 并传当前 hostSessionId；
 * - 待拍板提案在「她的进化」合并审批台（`/evolution/inbox` 真实数据、空态、错误重试与条目选择）处理。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HOME_COPY,
  HOME_GREETING_LINE,
  HOME_GREETING_TAG,
  HOME_LISTENING_LINE,
  HOME_REACTION_COOLDOWN_MS,
  HOME_REACTION_TIMEOUT_MS,
  HOME_VIDEO_URLS,
  SheHomePage,
  SheHomeStage,
  buildHomePendingItems,
  createHomeReactionState,
  resolveHomeStageVisual,
  transitionHomeReaction,
} from "../src/client/home/index.ts";
import { DAILY_REQUEST_ID_RE } from "../src/client/home/dailySessionApi.ts";
import { assertPresenceAssetUrl } from "../src/client/stage-n1/presence/types.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";

const ASSERT_PREFIX = "/superfish/api/v3/final-assets/";

const EMPTY_INBOX = {
  ready: [],
  brewing: [],
  highRiskApprovals: [],
  metrics: {
    readyCount: 0,
    brewingCount: 0,
    adoptedTotal: 0,
    editAdoptedTotal: 0,
    rejectedTotal: 0,
    signalsDistilled: 0,
    activeCases: 0,
  },
  recentSignals: [],
  signalsTotal: 0,
  signalsTotalDistilled: 0,
  analysisOverview: { recentBatches: [] },
  maxReadyPerScope: 5,
};

const PROPOSAL_FIXTURE = {
  proposalId: "prop_20261230_demo",
  scopeId: "scope_global",
  kind: "lesson",
  riskTier: "low",
  title: "先对齐再动手：多文件改动前先写清目标与边界",
  body: "在动笔前先列清目标、写面与验收，再开始修改。",
  status: "proposed",
  readyState: "ready",
  coldStart: false,
  preflight: {
    passed: true,
    structureOk: true,
    sizeOk: true,
    conflictCount: 0,
    conflictSummary: null,
    replayTotalCases: 1,
    replayPassedCases: 1,
    replayFailedTitles: [],
    coldStart: false,
    blockingReason: null,
  },
  storyCard: {
    headline: "先对齐再动手：多文件改动前先写清目标与边界",
    originStory: "来自上一次跨文件返工。",
    evidenceBasis: "两次返工的对话记录。",
    proposedTitle: "先对齐再动手：多文件改动前先写清目标与边界",
    proposedBody: "在动笔前先列清目标、写面与验收，再开始修改。",
    impactSummary: "少走返工弯路，改动前先对清目标与边界。",
    safetyBadge: "低风险",
    coldStartNote: null,
    provenanceKind: "admission",
    provenanceId: "prop_20261230_demo",
  },
  editCount: 0,
  adoptedEditId: null,
  publishedEntryId: null,
  proposedBy: "super-agent-pm",
  proposedAt: "2026-12-30T15:00:00.000Z",
  decidedBy: null,
  decidedAt: null,
};

const APPROVAL_FIXTURE = {
  approvalId: "apr_20261230_demo",
  subjectKind: "outbound_send",
  subjectId: "out_1",
  headline: "向项目群发送今晚的发布说明",
  requestedBy: "super-agent-pm",
  requestedAt: "2026-12-30T15:10:00.000Z",
  note: "属于外发动作，需要你本人点头",
};

type StubOutcome = { readonly data: unknown } | { readonly failure: { readonly code: string; readonly message: string } };

interface DailyTargetStub {
  readonly hostSessionId: string;
  readonly title: string;
  readonly botId: string;
}

const DEFAULT_DAILY_TARGET: DailyTargetStub = {
  hostSessionId: "host-daily-unbound-1",
  title: "超级肥鱼日常对话",
  botId: "bot-flagship",
};

/** Stateful stub for the four IN-026 daily endpoints (`/home/daily-session*`). */
const dailyState: {
  session: DailyTargetStub | null;
  openTarget: DailyTargetStub;
  messages: Array<Record<string, unknown>>;
  sessionFailure: { code: string; message: string } | null;
  openFailure: { code: string; message: string } | null;
  sendFailure: { code: string; message: string } | null;
  admitFalse: boolean;
} = {
  session: { ...DEFAULT_DAILY_TARGET },
  openTarget: { ...DEFAULT_DAILY_TARGET, hostSessionId: "host-daily-created-1" },
  messages: [],
  sessionFailure: null,
  openFailure: null,
  sendFailure: null,
  admitFalse: false,
};

function resetDailyState(): void {
  dailyState.session = { ...DEFAULT_DAILY_TARGET };
  dailyState.openTarget = { ...DEFAULT_DAILY_TARGET, hostSessionId: "host-daily-created-1" };
  dailyState.messages = [];
  dailyState.sessionFailure = null;
  dailyState.openFailure = null;
  dailyState.sendFailure = null;
  dailyState.admitFalse = false;
}

function envelopeJson(data: unknown, status = 200, failure?: { code: string; message: string }): Response {
  const ok = status >= 200 && status < 300 && !failure;
  const body = ok
    ? { ok: true, data, error: null, meta: { durationMs: 1, ts: "2026-12-31T16:00:00.000Z" } }
    : { ok: false, data: null, error: failure ?? { code: "MOCK_FAIL", message: "mock failure" }, meta: { durationMs: 1, ts: "2026-12-31T16:00:00.000Z" } };
  return {
    ok,
    status: ok ? status : status < 400 ? 500 : status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response;
}

function handleDailyEndpoint(url: string, method: string, initBody: unknown): Response | null {
  const u = new URL(url, "http://localhost");
  const path = u.pathname.replace(/^\/superfish\/api/, "").replace(/^\/v3(?=\/)/, "");
  if (path !== "/home/daily-session" && path !== "/home/daily-session/messages"
    && path !== "/home/daily-session/open" && path !== "/home/daily-session/send") {
    return null;
  }
  let body: Record<string, unknown> = {};
  if (typeof initBody === "string" && initBody.trim()) {
    body = JSON.parse(initBody) as Record<string, unknown>;
  }
  if (method === "GET" && path === "/home/daily-session") {
    if (dailyState.sessionFailure) return envelopeJson(null, 503, dailyState.sessionFailure);
    return envelopeJson({ session: dailyState.session });
  }
  if (method === "GET" && path === "/home/daily-session/messages") {
    const sessionId = u.searchParams.get("sessionId") ?? "";
    if (!dailyState.session || dailyState.session.hostSessionId !== sessionId) {
      return envelopeJson(null, 403, { code: "DAILY_SESSION_NOT_FLAGSHIP", message: "目标会话不是超级肥鱼当前可用的普通会话。" });
    }
    const afterRaw = u.searchParams.get("after");
    const after = afterRaw === null ? null : Number(afterRaw);
    const list = after === null
      ? dailyState.messages
      : dailyState.messages.filter((m) => Number(m.seq) > after);
    const lastSeq = dailyState.messages.reduce((mx, m) => Math.max(mx, Number(m.seq) || 0), after ?? -1);
    return envelopeJson({ sessionId, messages: list, lastSeq });
  }
  if (method === "POST" && path === "/home/daily-session/open") {
    if (dailyState.openFailure) return envelopeJson(null, 503, dailyState.openFailure);
    const reused = dailyState.session !== null;
    if (!dailyState.session) dailyState.session = { ...dailyState.openTarget };
    return envelopeJson({
      session: dailyState.session,
      reused,
      created: !reused,
      requestId: body.requestId,
    });
  }
  if (method === "POST" && path === "/home/daily-session/send") {
    if (dailyState.sendFailure) return envelopeJson(null, 502, dailyState.sendFailure);
    if (dailyState.admitFalse) {
      return envelopeJson({
        admitted: false,
        sessionId: body.sessionId,
        requestId: body.requestId,
        message: "宿主没有确认入队",
      });
    }
    return envelopeJson({
      admitted: true,
      sessionId: body.sessionId,
      requestId: body.requestId,
      message: "已送入超级肥鱼会话",
      deduplicated: false,
    });
  }
  return envelopeJson(null, 405, { code: "METHOD_NOT_ALLOWED", message: `unexpected ${method} ${path}` });
}

function fetchCalls(fetchMock: ReturnType<typeof vi.fn>, pathSuffix: string, method?: string): Array<[unknown, RequestInit | undefined]> {
  return fetchMock.mock.calls.filter(([u, init]) => {
    const pathname = new URL(String(u), "http://localhost").pathname;
    const m = String((init as RequestInit | undefined)?.method ?? "GET").toUpperCase();
    return pathname.endsWith(pathSuffix) && (method === undefined || m === method);
  }) as Array<[unknown, RequestInit | undefined]>;
}

function installFetch(handler: (url: string) => StubOutcome) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const daily = handleDailyEndpoint(url, method, init?.body);
    if (daily) return daily;
    const out = handler(url);
    if ("failure" in out) {
      const body = { ok: false, data: null, error: out.failure };
      return {
        ok: false,
        status: 500,
        text: async () => JSON.stringify(body),
        json: async () => body,
      } as unknown as Response;
    }
    const body = { ok: true, data: out.data, error: null, meta: { durationMs: 1, ts: "2026-12-30T16:00:00.000Z" } };
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify(body),
      json: async () => body,
    } as unknown as Response;
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

function defaultHandler(url: string): StubOutcome {
  if (url.includes("/evolution/inbox")) return { data: EMPTY_INBOX };
  if (url.includes("/analysis/overview")) return { data: { recentBatches: [] } };
  if (url.includes("/analysis/auto-run")) return { data: { runs: [] } };
  if (url.includes("/overview")) {
    return { data: { counts: { pendingDecisions: 0, readyDecisions: 0, memories: 0 } } };
  }
  return { data: {} };
}

beforeEach(() => {
  clearSuperfishCache();
  resetDailyState();
  installFetch(defaultHandler);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  clearSuperfishCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("homeModel: reaction state machine, cooldown and visuals", () => {
  it("transitions idle → greeting → idle with 2.5s cooldown after the reaction ends", () => {
    const t0 = 10_000;
    const idle = createHomeReactionState();
    const greeting = transitionHomeReaction(idle, { type: "greet" }, t0);
    expect(greeting.reaction).toBe("greeting");
    expect(greeting.enteredAtMs).toBe(t0);
    expect(greeting.expiresAtMs).toBe(t0 + HOME_REACTION_TIMEOUT_MS);
    expect(greeting.lastInteractionAtMs).toBe(t0);

    // 同一种反应重复触发不重播（保持同一状态引用）
    expect(transitionHomeReaction(greeting, { type: "greet" }, t0 + 300)).toBe(greeting);
    // 反应进行中且未满冷却，切换另一种反应被忽略
    expect(transitionHomeReaction(greeting, { type: "listen" }, t0 + 1000)).toBe(greeting);
    // 满 2.5s 后允许切到倾听
    const switched = transitionHomeReaction(greeting, { type: "listen" }, t0 + HOME_REACTION_COOLDOWN_MS);
    expect(switched.reaction).toBe("listening");
    expect(switched.enteredAtMs).toBe(t0 + HOME_REACTION_COOLDOWN_MS);

    const ended = transitionHomeReaction(greeting, { type: "reaction-ended" }, t0 + 5060);
    expect(ended.reaction).toBe("idle");
    expect(ended.enteredAtMs).toBeNull();
    expect(ended.expiresAtMs).toBeNull();
    expect(ended.lastInteractionAtMs).toBe(t0 + 5060);

    // 结束后的冷却期内（2.5s）不重新触发
    expect(transitionHomeReaction(ended, { type: "greet" }, t0 + 5060 + 100)).toBe(ended);
    // 冷却期满后重新触发成功
    const again = transitionHomeReaction(ended, { type: "greet" }, t0 + 5060 + HOME_REACTION_COOLDOWN_MS);
    expect(again.reaction).toBe("greeting");
  });

  it("transitions idle → listening → idle via timeout and ignores idle no-ops", () => {
    const idle = createHomeReactionState();
    expect(transitionHomeReaction(idle, { type: "reaction-ended" }, 50)).toBe(idle);
    expect(transitionHomeReaction(idle, { type: "timeout" }, 50)).toBe(idle);

    const listening = transitionHomeReaction(idle, { type: "listen" }, 500);
    expect(listening.reaction).toBe("listening");
    expect(listening.expiresAtMs).toBe(500 + HOME_REACTION_TIMEOUT_MS);
    const back = transitionHomeReaction(listening, { type: "timeout" }, 500 + HOME_REACTION_TIMEOUT_MS);
    expect(back.reaction).toBe("idle");
    // 兜底超时后同样进入冷却
    expect(transitionHomeReaction(back, { type: "listen" }, 500 + HOME_REACTION_TIMEOUT_MS + 10)).toBe(back);

    const reset = transitionHomeReaction(listening, { type: "reset" }, 900);
    expect(reset.reaction).toBe("idle");
    expect(reset.enteredAtMs).toBeNull();
    expect(reset.expiresAtMs).toBeNull();
  });

  it("resolves three whitelisted MP4 URLs with static posters and fixed honest bubble copy", () => {
    expect(HOME_VIDEO_URLS).toEqual({
      idle: "/superfish/api/v3/final-assets/she-loop-5s-seedance25-v1.mp4",
      greeting: "/superfish/api/v3/final-assets/she-react-smile-v1.mp4",
      listening: "/superfish/api/v3/final-assets/she-react-listen-v1.mp4",
    });
    for (const url of Object.values(HOME_VIDEO_URLS)) {
      expect(url.startsWith(ASSERT_PREFIX)).toBe(true);
      expect(url.startsWith("data:")).toBe(false);
    }
    const idle = resolveHomeStageVisual("idle");
    expect(idle.loop).toBe(true);
    expect(idle.bubble).toBeNull();
    expect(idle.posterUrl).toBe("/superfish/api/v3/final-assets/r2-she-golden-master.webp");

    const greeting = resolveHomeStageVisual("greeting");
    expect(greeting.loop).toBe(false);
    expect(greeting.posterUrl).toBe("/superfish/api/v3/final-assets/r2-she-golden-smile.webp");
    expect(greeting.bubble?.text).toBe(HOME_GREETING_LINE);
    expect(greeting.bubble?.tag).toBe(HOME_GREETING_TAG);
    expect(greeting.bubble?.tag).toContain("非模型生成");

    const listening = resolveHomeStageVisual("listening");
    expect(listening.loop).toBe(false);
    expect(listening.videoUrl).toBe(HOME_VIDEO_URLS.listening);
    expect(listening.bubble?.text).toBe(HOME_LISTENING_LINE);
    expect(listening.bubble?.tag).toContain("固定界面文案");
  });

  it("assertPresenceAssetUrl rejects base64 data URLs and accepts relative HTTP asset paths", () => {
    expect(() => assertPresenceAssetUrl("data:image/webp;base64,AAAA", "立绘地址")).toThrow(/不接受内联数据/);
    expect(() => assertPresenceAssetUrl("data:video/mp4;base64,AAAA", "视频地址")).toThrow(/不接受内联数据/);
    expect(() => assertPresenceAssetUrl("   ", "立绘地址")).toThrow(/不能为空/);
    expect(assertPresenceAssetUrl(" /superfish/api/v3/final-assets/r2-she-golden-master.webp ", "立绘地址")).toBe(
      "/superfish/api/v3/final-assets/r2-she-golden-master.webp",
    );
    for (const visual of [resolveHomeStageVisual("idle"), resolveHomeStageVisual("greeting"), resolveHomeStageVisual("listening")]) {
      expect(visual.videoUrl.startsWith(ASSERT_PREFIX)).toBe(true);
      expect(visual.posterUrl.startsWith(ASSERT_PREFIX)).toBe(true);
      expect(visual.portraitUrl.startsWith(ASSERT_PREFIX)).toBe(true);
    }
  });

  it("maps only real inbox data into pending items and returns an empty list for empty data", () => {
    expect(buildHomePendingItems(null)).toEqual([]);
    expect(buildHomePendingItems({ ready: [], highRiskApprovals: [] })).toEqual([]);
    const items = buildHomePendingItems({
      highRiskApprovals: [APPROVAL_FIXTURE],
      ready: [PROPOSAL_FIXTURE],
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: "approval",
      proposalId: null,
      title: APPROVAL_FIXTURE.headline,
      chip: "高风险确认",
      tone: "danger",
    });
    expect(items[1]).toMatchObject({
      kind: "proposal",
      proposalId: PROPOSAL_FIXTURE.proposalId,
      title: PROPOSAL_FIXTURE.title,
      chip: "进化提案",
      tone: "blue",
    });
  });
});

function byId(container: HTMLElement, name: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(`[data-testid="${name}"]`);
  if (!el) throw new Error(`missing element [data-testid="${name}"]`);
  return el;
}

function allById(container: HTMLElement, name: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(`[data-testid="${name}"]`));
}

describe("SheHomeStage: video playback, error fallback and reduced motion", () => {
  it("renders three persistent whitelisted videos with loop only in idle and onPlaying crossfade", async () => {
    const view = render(createElement(SheHomeStage, { state: "idle" }));
    const idle = byId(view.container, "she-home-stage-video-idle") as HTMLVideoElement;
    const greeting = byId(view.container, "she-home-stage-video-greeting") as HTMLVideoElement;
    const listening = byId(view.container, "she-home-stage-video-listening") as HTMLVideoElement;
    expect(idle.getAttribute("src")).toBe(HOME_VIDEO_URLS.idle);
    expect(greeting.getAttribute("src")).toBe(HOME_VIDEO_URLS.greeting);
    expect(listening.getAttribute("src")).toBe(HOME_VIDEO_URLS.listening);
    expect(idle.loop).toBe(true);
    expect(greeting.loop).toBe(false);
    expect(listening.loop).toBe(false);
    expect(idle.muted).toBe(true);
    expect(idle.getAttribute("playsinline")).not.toBeNull();
    expect(idle.getAttribute("autoplay")).not.toBeNull();
    expect(greeting.getAttribute("autoplay")).toBeNull();

    fireEvent.playing(idle);
    await waitFor(() => expect(idle.classList.contains("is-visible")).toBe(true));

    view.rerender(createElement(SheHomeStage, { state: "greeting" }));
    const stage = byId(view.container, "she-home-stage");
    expect(stage.getAttribute("data-stage-state")).toBe("greeting");
    expect(greeting.classList.contains("is-visible")).toBe(false);
    expect(idle.classList.contains("is-visible")).toBe(true);
    const bubble = byId(view.container, "she-home-stage-bubble");
    expect(bubble.textContent).toContain(HOME_GREETING_LINE);
    expect(bubble.textContent).toContain("非模型生成");

    fireEvent.playing(greeting);
    await waitFor(() => {
      expect(greeting.classList.contains("is-visible")).toBe(true);
      expect(stage.getAttribute("data-stage-displayed")).toBe("greeting");
    });

    view.rerender(createElement(SheHomeStage, { state: "listening" }));
    expect(stage.getAttribute("data-stage-state")).toBe("listening");
    fireEvent.playing(listening);
    await waitFor(() => expect(listening.classList.contains("is-visible")).toBe(true));
    expect(byId(view.container, "she-home-stage-bubble").textContent).toContain(HOME_LISTENING_LINE);
    expect(byId(view.container, "she-home-stage-video-idle")).toBe(idle);
    expect(byId(view.container, "she-home-stage-video-greeting")).toBe(greeting);
    expect(byId(view.container, "she-home-stage-video-listening")).toBe(listening);
  });

  it("falls back to the static differential portrait after video onError without crashing", async () => {
    const view = render(createElement(SheHomeStage, { state: "greeting", reducedMotion: false }));
    expect(byId(view.container, "she-home-stage-poster").getAttribute("src")?.startsWith(ASSERT_PREFIX)).toBe(true);

    fireEvent.error(byId(view.container, "she-home-stage-video-greeting"));
    await waitFor(() => expect(byId(view.container, "she-home-stage").getAttribute("data-video-fallback")).toBe("true"));
    expect(byId(view.container, "she-home-stage-video-greeting").getAttribute("data-visible")).toBe("false");
    expect(byId(view.container, "she-home-stage-fallback-note").textContent).toBe(HOME_COPY.fallbackNote);

    fireEvent.error(byId(view.container, "she-home-stage-video-idle"));
    fireEvent.error(byId(view.container, "she-home-stage-video-listening"));
    await waitFor(() => expect(byId(view.container, "she-home-stage-static")).toBeTruthy());
    expect(view.container.querySelector("video")).toBeNull();
    expect(byId(view.container, "she-home-stage-static").getAttribute("src")).toBe(
      "/superfish/api/v3/final-assets/r2-she-golden-smile.webp",
    );
    expect(byId(view.container, "she-home-stage").getAttribute("data-video-mode")).toBe("static");
    expect(byId(view.container, "she-home-stage-fallback-note").textContent).toBe(HOME_COPY.fallbackNote);
    expect(byId(view.container, "she-home-stage-bubble").textContent).toContain(HOME_GREETING_LINE);
  });

  it("renders only the static portrait (no autoplay video element) when reducedMotion is on", () => {
    const view = render(createElement(SheHomeStage, { state: "idle", reducedMotion: true }));
    expect(view.container.querySelector("video")).toBeNull();
    expect(byId(view.container, "she-home-stage-static").getAttribute("src")).toBe(
      "/superfish/api/v3/final-assets/r2-she-golden-master.webp",
    );
    expect(byId(view.container, "she-home-stage-reduced-note").textContent).toBe(HOME_COPY.reducedMotionNote);
    expect(byId(view.container, "she-home-stage").getAttribute("data-reduced-motion")).toBe("true");

    view.rerender(createElement(SheHomeStage, { state: "greeting", reducedMotion: true }));
    expect(view.container.querySelector("video")).toBeNull();
    expect(byId(view.container, "she-home-stage-static").getAttribute("src")).toBe(
      "/superfish/api/v3/final-assets/r2-she-golden-smile.webp",
    );
  });

  it("pauses the video while inactive and resumes playback when it becomes active", async () => {
    const view = render(createElement(SheHomeStage, { state: "idle", isActive: false }));
    await waitFor(() => expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled());
    (HTMLMediaElement.prototype.play as unknown as ReturnType<typeof vi.fn>).mockClear();
    view.rerender(createElement(SheHomeStage, { state: "idle", isActive: true }));
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
  });
});


describe("SheHomePage: three tabs, IN-026 daily session and honest evolution inbox", () => {
  it("defaults to 「日常总控」 with exact three tabs, probes daily endpoints read-only and renders no approval queue", async () => {
    const fetchMock = installFetch(defaultHandler);
    const openSession = vi.fn();
    const view = render(createElement(SheHomePage, { openSession }));
    const c = view.container;

    const tabLabels = Array.from(c.querySelectorAll<HTMLElement>("[data-she-tab-id]")).map((el) => el.textContent?.trim());
    expect(tabLabels).toEqual(["日常总控", "她的进化", "经验学习"]);
    expect(byId(c, "she-tab-home").getAttribute("aria-selected")).toBe("true");
    expect(byId(c, "she-tab-growth").getAttribute("aria-selected")).toBe("false");
    expect(byId(c, "she-tab-learning").getAttribute("aria-selected")).toBe("false");
    expect(byId(c, "she-home-panel").hidden).toBe(false);
    expect(byId(c, "she-home-growth").hidden).toBe(true);
    expect(byId(c, "she-home-learning").hidden).toBe(true);

    await waitFor(() => expect(byId(c, "she-home-chat-empty")).toBeTruthy());
    expect(byId(c, "she-home-status").getAttribute("data-session-phase")).toBe("ready");

    expect(fetchCalls(fetchMock, "/home/daily-session", "GET").length).toBeGreaterThanOrEqual(1);
    const msgCalls = fetchCalls(fetchMock, "/home/daily-session/messages", "GET");
    expect(msgCalls.length).toBeGreaterThanOrEqual(1);
    const firstMsgUrl = new URL(String(msgCalls[0]![0]), "http://localhost");
    expect(firstMsgUrl.searchParams.get("sessionId")).toBe(DEFAULT_DAILY_TARGET.hostSessionId);
    expect(fetchCalls(fetchMock, "/home/daily-session/open", "POST")).toHaveLength(0);
    expect(fetchCalls(fetchMock, "/home/daily-session/send", "POST")).toHaveLength(0);
    expect(openSession).not.toHaveBeenCalled();

    expect(byId(c, "she-home-page").querySelector('[data-testid="she-home-pending"]')).toBeNull();
    expect(c.querySelector('[data-testid="she-home-pending-empty"]')).toBeNull();
    expect(c.querySelector('[data-testid="she-home-pending-count"]')).toBeNull();
    expect(c.querySelector('[data-testid="she-pending-proposal"]')).toBeNull();
    expect(byId(c, "she-home-chat").textContent).not.toContain(HOME_COPY.pendingTitle);
    expect(fetchCalls(fetchMock, "/evolution/inbox", "GET")).toHaveLength(0);

    expect(byId(c, "she-home-stage-video-idle").getAttribute("src")).toBe(HOME_VIDEO_URLS.idle);
    expect(byId(c, "she-home-open-session").textContent).toContain(HOME_COPY.chatFullSession);
  });

  it("activates 「她的进化」 when requestedProposalId is given and forwards deep-link results (found=false and true)", async () => {
    installFetch((url) => {
      if (url.includes("/evolution/inbox")) return { data: { ...EMPTY_INBOX, ready: [PROPOSAL_FIXTURE] } };
      return defaultHandler(url);
    });
    const onProposalNavResult = vi.fn();
    const view = render(
      createElement(SheHomePage, {
        requestedProposalId: "prop_missing_from_list",
        proposalNavSeq: 7,
        onProposalNavResult,
      }),
    );
    const c = view.container;
    expect(byId(c, "she-tab-growth").getAttribute("aria-selected")).toBe("true");
    expect(byId(c, "she-tab-home").getAttribute("aria-selected")).toBe("false");
    expect(byId(c, "she-home-page").getAttribute("data-she-tab")).toBe("evolution");
    expect(byId(c, "she-home-growth").hidden).toBe(false);
    expect(byId(c, "she-home-panel").hidden).toBe(true);
    expect(c.querySelector('[data-testid="sf-growth-tab-stage"]')).toBeNull();
    expect(c.querySelector('[data-testid="sf-growth-tab-triage"]')).toBeNull();
    expect(byId(c, "m6x-triage-desk")).toBeTruthy();

    await waitFor(() => expect(onProposalNavResult).toHaveBeenCalledWith(7, false));
    expect(byId(c, "sf-growth-nav-note").textContent).toContain(HOME_COPY.growthNavNotFound);

    view.rerender(
      createElement(SheHomePage, {
        requestedProposalId: PROPOSAL_FIXTURE.proposalId,
        proposalNavSeq: 8,
        onProposalNavResult,
      }),
    );
    await waitFor(() => expect(onProposalNavResult).toHaveBeenCalledWith(8, true));
    await waitFor(() => expect(byId(c, "sf-growth-title").textContent).toContain(PROPOSAL_FIXTURE.title));
    await waitFor(() => expect(c.querySelector('[data-testid="sf-growth-nav-note"]')).toBeNull());
  });

  it("stays on 「她的进化」 when the shell clears requestedProposalId to null and lets the user pick tabs freely", async () => {
    const view = render(createElement(SheHomePage, { requestedProposalId: "prop_from_shell", proposalNavSeq: 3 }));
    expect(byId(view.container, "she-tab-growth").getAttribute("aria-selected")).toBe("true");

    view.rerender(createElement(SheHomePage, { requestedProposalId: null, proposalNavSeq: 3 }));
    expect(byId(view.container, "she-tab-growth").getAttribute("aria-selected")).toBe("true");
    expect(byId(view.container, "she-home-page").getAttribute("data-she-tab")).toBe("evolution");
    expect(byId(view.container, "she-home-growth").hidden).toBe(false);
    expect(byId(view.container, "she-home-panel").hidden).toBe(true);

    fireEvent.click(byId(view.container, "she-tab-home"));
    expect(byId(view.container, "she-tab-home").getAttribute("aria-selected")).toBe("true");
    expect(byId(view.container, "she-home-panel").hidden).toBe(false);
    expect(byId(view.container, "she-home-growth").hidden).toBe(true);

    view.rerender(createElement(SheHomePage, { requestedProposalId: "prop_next", proposalNavSeq: 4 }));
    expect(byId(view.container, "she-tab-growth").getAttribute("aria-selected")).toBe("true");
    expect(byId(view.container, "she-home-growth").hidden).toBe(false);
  });
});

describe("SheHomePage: daily send and evolution desk flows", () => {

  it("greets on stage tap, returns to idle after reaction video ends and honors cooldown", async () => {
    let now = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const view = render(createElement(SheHomePage, {}));
    const c = view.container;
    const stage = byId(c, "she-home-stage");

    fireEvent.click(byId(c, "she-home-stage-hit"));
    const greetingVideo = byId(c, "she-home-stage-video-greeting") as HTMLVideoElement;
    expect(stage.getAttribute("data-stage-state")).toBe("greeting");
    expect(greetingVideo.getAttribute("src")).toBe(HOME_VIDEO_URLS.greeting);
    expect(greetingVideo.loop).toBe(false);
    expect(byId(c, "she-home-stage-bubble").textContent).toContain(HOME_GREETING_LINE);

    now += 5060;
    fireEvent.ended(greetingVideo);
    await waitFor(() => {
      expect(stage.getAttribute("data-stage-state")).toBe("idle");
      expect(c.querySelector('[data-testid="she-home-stage-bubble"]')).toBeNull();
    });
    expect((byId(c, "she-home-stage-video-idle") as HTMLVideoElement).loop).toBe(true);

    now += 100;
    fireEvent.click(byId(c, "she-home-stage-hit"));
    expect(stage.getAttribute("data-stage-state")).toBe("idle");
    expect(c.querySelector('[data-testid="she-home-stage-bubble"]')).toBeNull();

    now += HOME_REACTION_COOLDOWN_MS + 10;
    fireEvent.click(byId(c, "she-home-stage-hit"));
    expect(stage.getAttribute("data-stage-state")).toBe("greeting");
    nowSpy.mockRestore();
  });

  it("switches to listening on input, submits Enter to POST /send (matched admitted) and never fabricates a reply or calls openSession", async () => {
    const fetchMock = installFetch(defaultHandler);
    const openSession = vi.fn();
    const onOpenSession = vi.fn();
    const view = render(createElement(SheHomePage, { openSession, onOpenSession }));
    const c = view.container;

    await waitFor(() => expect(byId(c, "she-home-chat-empty")).toBeTruthy());
    const input = byId(c, "she-home-chat-input") as HTMLTextAreaElement;
    expect(input.getAttribute("aria-label")).toBe("对她说句话");
    expect(input.getAttribute("placeholder")).toBe(HOME_COPY.chatPlaceholder);

    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "帮我理一下今晚的发布清单" } });
    await waitFor(() => {
      expect(byId(c, "she-home-stage").getAttribute("data-stage-state")).toBe("listening");
      expect(byId(c, "she-home-stage-bubble").textContent).toContain(HOME_LISTENING_LINE);
    });
    const listenVideo = byId(c, "she-home-stage-video-listening") as HTMLVideoElement;
    expect(listenVideo.getAttribute("src")).toBe(HOME_VIDEO_URLS.listening);
    expect(listenVideo.loop).toBe(false);

    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    expect(fetchCalls(fetchMock, "/home/daily-session/send", "POST")).toHaveLength(0);

    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(fetchCalls(fetchMock, "/home/daily-session/send", "POST")).toHaveLength(1);
      expect(byId(c, "she-home-enqueued")).toBeTruthy();
    });
    const sendCall = fetchCalls(fetchMock, "/home/daily-session/send", "POST")[0]!;
    const sendBody = JSON.parse(String((sendCall[1] as RequestInit).body)) as Record<string, unknown>;
    expect(Object.keys(sendBody).sort()).toEqual(["requestId", "sessionId", "text"]);
    expect(sendBody.sessionId).toBe(DEFAULT_DAILY_TARGET.hostSessionId);
    expect(sendBody.text).toBe("帮我理一下今晚的发布清单");
    expect(DAILY_REQUEST_ID_RE.test(String(sendBody.requestId))).toBe(true);

    expect(byId(c, "she-home-enqueued").textContent).toContain(HOME_COPY.enqueuedLabel);
    const notice = byId(c, "she-home-chat-notice");
    expect(notice.textContent).toBe(HOME_COPY.sentNotice);
    expect(notice.getAttribute("role")).toBe("status");
    expect(input.value).toBe("");
    expect(allById(c, "she-home-message")).toHaveLength(0);
    expect(c.querySelectorAll(".she-msg-assistant")).toHaveLength(0);
    expect(screen.queryByTestId("she-home-reply")).toBeNull();
    expect(byId(c, "she-home-stage-bubble").textContent).toContain("固定界面文案");
    expect(openSession).not.toHaveBeenCalled();
    expect(onOpenSession).not.toHaveBeenCalled();

    fireEvent.click(byId(c, "she-home-open-session"));
    expect(openSession).toHaveBeenCalledTimes(1);
    expect(openSession).toHaveBeenCalledWith(DEFAULT_DAILY_TARGET.hostSessionId);
    await waitFor(() => expect(byId(c, "she-home-chat-notice").textContent).toBe(HOME_COPY.chatRequestedNotice));
  });

  it("honestly reports no session with listening feedback, never auto-opens or auto-sends, and opens explicitly via /open", async () => {
    dailyState.session = null;
    const fetchMock = installFetch(defaultHandler);
    const view = render(createElement(SheHomePage, {}));
    const c = view.container;
    await waitFor(() => expect(byId(c, "she-home-open-daily")).toBeTruthy());

    const input = byId(c, "she-home-chat-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "在吗" } });
    fireEvent.click(byId(c, "she-home-chat-submit"));
    await waitFor(() => {
      const notice = byId(c, "she-home-chat-notice");
      expect(notice.textContent).toBe(HOME_COPY.sendNoSessionNotice);
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.getAttribute("data-tone")).toBe("warn");
    });
    await waitFor(() => expect(byId(c, "she-home-stage").getAttribute("data-stage-state")).toBe("listening"));
    expect(input.value).toBe("在吗");
    expect(fetchCalls(fetchMock, "/home/daily-session/open", "POST")).toHaveLength(0);
    expect(fetchCalls(fetchMock, "/home/daily-session/send", "POST")).toHaveLength(0);
    expect(c.querySelector('[data-testid="she-home-enqueued"]')).toBeNull();

    fireEvent.click(byId(c, "she-home-open-daily"));
    await waitFor(() => expect(c.querySelector('[data-testid="she-home-open-daily"]')).toBeNull());
    const openCalls = fetchCalls(fetchMock, "/home/daily-session/open", "POST");
    expect(openCalls).toHaveLength(1);
    const openBody = JSON.parse(String((openCalls[0]![1] as RequestInit).body)) as Record<string, unknown>;
    expect(Object.keys(openBody)).toEqual(["requestId"]);
    expect(DAILY_REQUEST_ID_RE.test(String(openBody.requestId))).toBe(true);
    expect(fetchCalls(fetchMock, "/home/daily-session/send", "POST")).toHaveLength(0);
    expect((byId(c, "she-home-chat-input") as HTMLTextAreaElement).value).toBe("在吗");
  });

  it("keeps draft and shows honest alert on send failure (502 and admitted:false) with same requestId retry and zero openSession", async () => {
    dailyState.sendFailure = { code: "UPSTREAM_DOWN", message: "宿主会话通道暂时不可用" };
    const fetchMock = installFetch(defaultHandler);
    const openSession = vi.fn();
    const onOpenSession = vi.fn();
    const view = render(createElement(SheHomePage, { openSession, onOpenSession }));
    const c = view.container;
    await waitFor(() => expect(byId(c, "she-home-chat-empty")).toBeTruthy());

    const box = byId(c, "she-home-chat-input") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "失败也要留稿" } });
    fireEvent.click(byId(c, "she-home-chat-submit"));
    await waitFor(() => {
      const notice = byId(c, "she-home-chat-notice");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.getAttribute("data-tone")).toBe("warn");
      expect(notice.textContent).toContain(HOME_COPY.sendFailedPrefix);
      expect(notice.textContent).toContain("宿主会话通道暂时不可用");
    });
    expect(box.value).toBe("失败也要留稿");
    expect(allById(c, "she-home-enqueued")).toHaveLength(0);
    expect(c.textContent).not.toContain(HOME_COPY.sentNotice);

    dailyState.sendFailure = null;
    dailyState.admitFalse = true;
    fireEvent.click(byId(c, "she-home-chat-submit"));
    await waitFor(() => expect(fetchCalls(fetchMock, "/home/daily-session/send", "POST")).toHaveLength(2));
    await waitFor(() => {
      expect(byId(c, "she-home-chat-notice").textContent).toContain(HOME_COPY.sendFailedPrefix);
      expect(box.value).toBe("失败也要留稿");
    });
    expect(allById(c, "she-home-enqueued")).toHaveLength(0);

    const bodies = fetchCalls(fetchMock, "/home/daily-session/send", "POST").map((call) =>
      JSON.parse(String((call[1] as RequestInit).body)) as { requestId: string; sessionId: string },
    );
    expect(bodies[0]!.requestId).toBe(bodies[1]!.requestId);
    expect(bodies[0]!.sessionId).toBe(DEFAULT_DAILY_TARGET.hostSessionId);
    expect(openSession).not.toHaveBeenCalled();
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it("keeps approvals off daily and maps real inbox rows on 「她的进化」 merged approval desk", async () => {
    installFetch((url) => {
      if (url.includes("/evolution/inbox")) {
        return {
          data: {
            ...EMPTY_INBOX,
            ready: [PROPOSAL_FIXTURE],
            highRiskApprovals: [APPROVAL_FIXTURE],
            metrics: { ...EMPTY_INBOX.metrics, readyCount: 1 },
          },
        };
      }
      return defaultHandler(url);
    });
    const onProposalNavResult = vi.fn();
    const view = render(createElement(SheHomePage, { onProposalNavResult }));
    const c = view.container;
    await waitFor(() => expect(byId(c, "she-home-chat-empty")).toBeTruthy());
    expect(byId(c, "she-home-panel").querySelector('[data-testid="she-pending-proposal"]')).toBeNull();
    expect(byId(c, "she-home-panel").querySelector('[data-testid="she-pending-approval"]')).toBeNull();

    fireEvent.click(byId(c, "she-tab-growth"));
    expect(byId(c, "she-tab-growth").getAttribute("aria-selected")).toBe("true");
    expect(byId(c, "she-home-page").getAttribute("data-she-tab")).toBe("evolution");
    const desk = byId(c, "m6x-triage-desk");
    await waitFor(() => expect(desk.querySelectorAll(".ev-row-item")).toHaveLength(2));
    const rows = Array.from(desk.querySelectorAll<HTMLButtonElement>(".ev-row-item"));
    const titles = rows.map((row) => row.getAttribute("title"));
    expect(titles).toContain(APPROVAL_FIXTURE.headline);
    expect(titles).toContain(PROPOSAL_FIXTURE.title);
    expect(byId(desk, "sf-growth-bucket-pending").getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(within(desk).getByRole("button", { name: "批准放行" })).toBeTruthy());

    fireEvent.click(rows.find((row) => row.getAttribute("title") === PROPOSAL_FIXTURE.title)!);
    await waitFor(() => expect(byId(desk, "sf-growth-title").textContent).toContain(PROPOSAL_FIXTURE.title));
    expect(byId(desk, "sf-growth-adopt").textContent).toContain("采纳");
    expect(onProposalNavResult).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps daily unaffected by inbox outage and shows real inbox error with retry on 「她的进化」", async () => {
    let failing = true;
    const fetchMock = installFetch((url) => {
      if (url.includes("/evolution/inbox") && failing) {
        return { failure: { code: "INBOX_UNAVAILABLE", message: "服务暂时不可用" } };
      }
      return defaultHandler(url);
    });
    const view = render(createElement(SheHomePage, {}));
    const c = view.container;
    await waitFor(() => expect(byId(c, "she-home-chat-empty")).toBeTruthy());
    expect(c.querySelector('[data-testid="she-home-pending-error"]')).toBeNull();
    expect(byId(c, "she-home-panel").querySelector('[role="alert"]')).toBeNull();
    expect(fetchCalls(fetchMock, "/evolution/inbox", "GET")).toHaveLength(0);

    fireEvent.click(byId(c, "she-tab-growth"));
    const desk = byId(c, "m6x-triage-desk");
    const alert = await within(desk).findByRole("alert", {}, { timeout: 8000 });
    expect(alert.textContent).toContain("待拍板读取失败，请稍后重试。");
    expect(alert.textContent).toContain("服务暂时不可用");
    expect(fetchCalls(fetchMock, "/evolution/inbox", "GET").length).toBeGreaterThanOrEqual(1);

    failing = false;
    fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
    await waitFor(() => {
      expect(byId(desk, "sf-growth-empty").textContent).toContain("现在没有等你拍板的成长提案");
    }, { timeout: 8000 });
    expect(desk.querySelector('[role="alert"]')).toBeNull();
  });
});
