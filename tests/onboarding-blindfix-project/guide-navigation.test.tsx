// @vitest-environment jsdom
/**
 * Blind-review R1 P1-2: real assembly of `<OnboardingGuideEntry>` with the REAL
 * production dialogs (production-dialogs.tsx is NOT mocked). Shell mount shape is
 * `<OnboardingGuideEntry apiBase="/superfish/api/v3" onOpenSession={fn} />` with no
 * `onOpenProject`; clicking 「打开项目目标」 must emit `sf:navigate` with
 * `{ type: "project", key, view: "goal" }` instead of only closing the dialog.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingGuideEntry } from "../../src/client/onboarding/OnboardingGuideEntry.tsx";
import {
  NavigatorProvider,
  SF_NAVIGATE_EVENT,
  createSuperfishNavigator,
  type SfNavTarget,
  type SuperfishNavigator,
} from "../../src/client/platform/navigator.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function makeCatalog() {
  return {
    guide: null,
    workspaces: [
      { id: "ws-a", title: "内容创作", path: "C:/work/a", sessionIds: ["host-s1", "host-s2"], isGuide: false },
    ],
    sessions: [
      { hostSessionId: "host-s1", title: "第 3 集脚本讨论", cwd: "C:/work/a", workspaceId: "ws-a", updatedAt: "2026-12-30T10:00:00.000Z", eventCount: 4 },
      { hostSessionId: "host-s2", title: "海报评审", cwd: "C:/work/a", workspaceId: "ws-a", updatedAt: "2026-12-30T10:05:00.000Z", eventCount: 2 },
    ],
    bots: [
      {
        botId: "bot-flagship", name: "旗舰伙伴", isFlagship: true, roleKey: null,
        mountedFunctions: [{ functionId: "fn-1", slug: "script", name: "剧本策划", status: "published" }],
      },
      {
        botId: "bot-pm", name: "项目经理伙伴", isFlagship: false, roleKey: "pm",
        mountedFunctions: [{ functionId: "fn-2", slug: "poster", name: "海报设计", status: "published" }],
      },
    ],
    defaultModel: { provider: "host", model: "default-v1" },
    modelNote: "模型归纳将使用宿主默认模型 host/default-v1，不会改用其他模型。",
    warnings: [],
    empty: false,
  };
}

function makeAnalysis(requestId: string) {
  return {
    clientRequestId: requestId,
    mode: "model",
    modelNote: "已由宿主默认模型 host/default-v1 归纳，输出已按安全草案结构校验。",
    model: { provider: "host", model: "default-v1" },
    modelAttempted: true,
    draft: {
      name: "内容创作项目",
      goalText: "完成第 3 集全流程交付",
      sessions: [
        { hostSessionId: "host-s1", title: "第 3 集脚本讨论", cwd: "C:/work/a", workspaceId: "ws-a", botId: "bot-flagship", botName: "旗舰伙伴", selected: true, reason: "负责脚本" },
        { hostSessionId: "host-s2", title: "海报评审", cwd: "C:/work/a", workspaceId: "ws-a", botId: "bot-pm", botName: "项目经理伙伴", selected: true, reason: "" },
      ],
      uncertainties: [],
      pendingFollowUps: [],
      evidence: { materials: [], outcomes: [], snapshots: [] },
      selectedWorkspaceIds: ["ws-a"],
      selectedSessionIds: ["host-s1", "host-s2"],
    },
    bots: makeCatalog().bots,
    workspaces: makeCatalog().workspaces,
    stages: [
      { key: "read", label: "读取", state: "done" },
      { key: "analyze", label: "分析", state: "done" },
      { key: "draft", label: "草案", state: "done" },
      { key: "commit", label: "提交", state: "pending" },
      { key: "result", label: "结果", state: "pending" },
    ],
    warnings: [],
    guide: {
      workspaceId: "ws-guide", workspaceTitle: "SuperFish 新手指引", workspacePath: "C:/dsh/SuperFish 新手指引",
      hostSessionId: "guide-host-1", title: "SuperFish 新手指引", reused: false,
    },
  };
}

function makeResult(requestId: string) {
  return {
    clientRequestId: requestId,
    status: "completed",
    project: { id: "prj-1", key: "p-test-1", name: "内容创作项目" },
    sessions: [
      { hostSessionId: "host-s1", title: "第 3 集脚本讨论", status: "bound", sessionUid: "ses_uid_only_for_ledger", botId: "bot-flagship", botName: "旗舰伙伴", role: "worker" },
      { hostSessionId: "host-s2", title: "海报评审", status: "bound", sessionUid: "ses_uid_two", botId: "bot-pm", botName: "项目经理伙伴", role: "worker" },
    ],
    sessionCount: 2,
    failedSessionCount: 0,
    materialsCount: 0,
    outcomesCount: 0,
    artifactCount: 0,
    snapshotsCount: 0,
    artifacts: [],
    warnings: [],
    pendingFollowUps: [],
    stages: [
      { key: "read", label: "读取", state: "done" },
      { key: "analyze", label: "分析", state: "done" },
      { key: "draft", label: "草案", state: "done" },
      { key: "commit", label: "提交", state: "done", detail: "已绑定 2 个会话" },
      { key: "result", label: "结果", state: "done" },
    ],
  };
}

function installApiMock() {
  const calls: Array<{ path: string; method: string; body: Record<string, unknown> | null }> = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.split("?")[0] ?? url;
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
    }
    calls.push({ path, method, body });
    const json = (data: unknown): Response => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, data, error: null, meta: {} }),
    }) as unknown as Response;
    if (path.endsWith("/onboarding-phase1-project/latest")) return json({ latest: null });
    if (path.endsWith("/onboarding-phase1-project/catalog")) return json(makeCatalog());
    if (path.endsWith("/onboarding-phase1-project/analyze")) {
      return json(makeAnalysis(String(body?.clientRequestId ?? "req-1")));
    }
    if (path.endsWith("/onboarding-phase1-project/commit")) {
      return json(makeResult(String(body?.clientRequestId ?? "req-1")));
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

function listenNavigate(): { events: SfNavTarget[]; stop: () => void } {
  const events: SfNavTarget[] = [];
  const handler = (evt: Event): void => {
    const detail = (evt as CustomEvent<SfNavTarget>).detail;
    if (detail && typeof detail === "object" && typeof detail.type === "string") events.push(detail);
  };
  window.addEventListener(SF_NAVIGATE_EVENT, handler);
  return { events, stop: () => window.removeEventListener(SF_NAVIGATE_EVENT, handler) };
}

function mountEntry(props: Record<string, unknown>, navigator: SuperfishNavigator) {
  return render(createElement(
    NavigatorProvider,
    { value: navigator },
    createElement(OnboardingGuideEntry, props as never),
  ));
}

async function completeProjectIntake(): Promise<void> {
  fireEvent.click(screen.getByTestId("onboarding-guide-trigger"));
  fireEvent.click(document.querySelector('[data-guide-core-task="project"]')!);
  await screen.findByTestId("project-intake-dialog");
  await screen.findByText("选择工作区（可多选）");
  fireEvent.click(screen.getByLabelText("选择工作区 内容创作"));
  fireEvent.click(screen.getByTestId("intake-create"));
  await waitFor(() => expect(screen.getByTestId("intake-commit")).toBeTruthy());
  fireEvent.click(screen.getByTestId("intake-commit"));
  await waitFor(() => expect(screen.getByTestId("intake-result-status").textContent).toContain("已完成"));
}

async function reopenProjectResult(): Promise<void> {
  fireEvent.click(screen.getByTestId("onboarding-guide-trigger"));
  fireEvent.click(document.querySelector('[data-guide-core-task="project"]')!);
  await waitFor(() => expect(screen.getByTestId("intake-open-goal")).toBeTruthy());
}

beforeEach(() => {
  vi.unstubAllGlobals();
});

describe("P1-2 real OnboardingGuideEntry + real ProjectIntakeDialog navigation", () => {
  it("shell props (no onOpenProject): opening project goal emits sf:navigate project/goal; onOpenSession callback opens the host session", async () => {
    installApiMock();
    const navigator = createSuperfishNavigator();
    const seenByNavigator: SfNavTarget[] = [];
    navigator.onNavigate((target) => seenByNavigator.push(target));
    const nav = listenNavigate();
    try {
      const onOpenSession = vi.fn();
      mountEntry({ apiBase: "/superfish/api/v3", onOpenSession }, navigator);
      await completeProjectIntake();

      // Shell-provided onOpenSession: the real callback is invoked, no double navigator jump.
      fireEvent.click(screen.getByTestId("intake-open-session-host-s1"));
      expect(onOpenSession).toHaveBeenCalledTimes(1);
      expect(onOpenSession).toHaveBeenCalledWith("host-s1");
      expect(nav.events.some((t) => t.type === "session")).toBe(false);
      expect(screen.queryByTestId("project-intake-dialog")).toBeNull();

      // Reopen from the guide entry: module store keeps the result; goal navigation must really fire.
      await reopenProjectResult();
      fireEvent.click(screen.getByTestId("intake-open-goal"));
      await waitFor(() => {
        expect(nav.events.some((t) => t.type === "project" && t.key === "p-test-1" && t.view === "goal")).toBe(true);
      });
      expect(seenByNavigator.some((t) => t.type === "project" && t.key === "p-test-1" && t.view === "goal")).toBe(true);
      expect(screen.queryByTestId("project-intake-dialog")).toBeNull();
      expect(onOpenSession).toHaveBeenCalledTimes(1);
    } finally {
      nav.stop();
    }
  });

  it("without either callback: project goal and host session both navigate through sf:navigate", async () => {
    installApiMock();
    const navigator = createSuperfishNavigator();
    const nav = listenNavigate();
    try {
      mountEntry({ apiBase: "/superfish/api/v3-t2" }, navigator);
      await completeProjectIntake();

      fireEvent.click(screen.getByTestId("intake-open-session-host-s1"));
      await waitFor(() => {
        expect(nav.events.some((t) => t.type === "session" && t.sessionId === "host-s1")).toBe(true);
      });
      expect(screen.queryByTestId("project-intake-dialog")).toBeNull();

      await reopenProjectResult();
      fireEvent.click(screen.getByTestId("intake-open-goal"));
      await waitFor(() => {
        expect(nav.events.some((t) => t.type === "project" && t.key === "p-test-1" && t.view === "goal")).toBe(true);
      });
    } finally {
      nav.stop();
    }
  });

  it("with explicit onOpenProject callback: calls the callback once and does not also emit sf:navigate", async () => {
    installApiMock();
    const navigator = createSuperfishNavigator();
    const nav = listenNavigate();
    try {
      const onOpenProject = vi.fn();
      mountEntry({ apiBase: "/superfish/api/v3-t3", onOpenProject }, navigator);
      // Entry wrapper invokes the shell callback; the dialog closes through its own onClose too.
      await completeProjectIntake();
      fireEvent.click(screen.getByTestId("intake-open-goal"));
      expect(onOpenProject).toHaveBeenCalledTimes(1);
      expect(onOpenProject).toHaveBeenCalledWith("p-test-1");
      expect(nav.events.some((t) => t.type === "project")).toBe(false);
      expect(screen.queryByTestId("project-intake-dialog")).toBeNull();
    } finally {
      nav.stop();
    }
  });
});
