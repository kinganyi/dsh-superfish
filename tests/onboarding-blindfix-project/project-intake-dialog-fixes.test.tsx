// @vitest-environment jsdom
/**
 * Blind-review R1 P2-3 (frontend) / P2-4 (frontend):
 * - opening the dialog on a fresh module store restores persisted draft/result via read-only GET /latest,
 *   never re-running analyze/commit/model;
 * - 「返回修改选择」 resets the clientRequestId so a fresh click really re-analyzes;
 * - 「再创建一个项目」 clears the restored view and does not re-fetch /latest.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectIntakeDialog } from "../../src/client/onboarding/project-intake/ProjectIntakeDialog.tsx";
import { NavigatorProvider } from "../../src/client/platform/navigator.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function jsonResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  } as unknown as Response;
}

function makeCatalog() {
  return {
    guide: null,
    workspaces: [
      { id: "ws-a", title: "内容创作", path: "C:/work/a", sessionIds: ["host-s1", "host-s2"], isGuide: false },
      { id: "ws-b", title: "产品运营", path: "C:/work/b", sessionIds: ["host-s3"], isGuide: false },
    ],
    sessions: [
      { hostSessionId: "host-s1", title: "第 3 集脚本讨论", cwd: "C:/work/a", workspaceId: "ws-a", updatedAt: "2026-12-30T10:00:00.000Z", eventCount: 4 },
      { hostSessionId: "host-s2", title: "海报评审", cwd: "C:/work/a", workspaceId: "ws-a", updatedAt: "2026-12-30T10:05:00.000Z", eventCount: 2 },
      { hostSessionId: "host-s3", title: "运营复盘", cwd: "C:/work/b", workspaceId: "ws-b", updatedAt: "2026-12-30T10:10:00.000Z", eventCount: 6 },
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

function makeAnalysis(mode: "model" | "local_rules" = "model", requestId = "intake-test") {
  return {
    clientRequestId: requestId,
    mode,
    modelNote: mode === "model"
      ? "已由宿主默认模型 host/default-v1 归纳，输出已按安全草案结构校验。"
      : "模型不可用（宿主没有提供默认模型），已使用本地规则草案，未调用模型。",
    model: mode === "model" ? { provider: "host", model: "default-v1" } : null,
    modelAttempted: mode === "model",
    draft: {
      name: "内容创作项目",
      goalText: "完成第 3 集全流程交付",
      sessions: [
        { hostSessionId: "host-s1", title: "第 3 集脚本讨论", cwd: "C:/work/a", workspaceId: "ws-a", botId: "bot-flagship", botName: "旗舰伙伴", selected: true, reason: "负责脚本" },
        { hostSessionId: "host-s2", title: "海报评审", cwd: "C:/work/a", workspaceId: "ws-a", botId: "bot-flagship", botName: "旗舰伙伴", selected: true, reason: "" },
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

function makeResult(requestId = "intake-test", name = "内容创作项目") {
  return {
    clientRequestId: requestId,
    status: "completed",
    project: { id: "prj-1", key: "p-test-1", name },
    sessions: [
      { hostSessionId: "host-s1", title: "第 3 集脚本讨论", status: "bound", sessionUid: "ses_uid_only_for_ledger", botId: "bot-flagship", botName: "旗舰伙伴", role: "worker" },
      { hostSessionId: "host-s2", title: "海报评审", status: "bound", sessionUid: "ses_uid_two", botId: "bot-flagship", botName: "旗舰伙伴", role: "worker" },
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

interface Call {
  readonly path: string;
  readonly method: string;
  readonly body: Record<string, unknown> | null;
}

function installMock(latestValue: unknown = { latest: null }) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.split("?")[0] ?? url;
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
    }
    calls.push({ path, method, body });
    if (path.endsWith("/onboarding-phase1-project/latest")) {
      return jsonResponse({ ok: true, data: latestValue, error: null });
    }
    if (path.endsWith("/onboarding-phase1-project/catalog")) {
      return jsonResponse({ ok: true, data: makeCatalog(), error: null });
    }
    if (path.endsWith("/onboarding-phase1-project/analyze")) {
      return jsonResponse({ ok: true, data: makeAnalysis("model", String(body?.clientRequestId ?? "req")), error: null });
    }
    if (path.endsWith("/onboarding-phase1-project/commit")) {
      return jsonResponse({
        ok: true,
        data: makeResult(String(body?.clientRequestId ?? "req"), "内容创作项目"),
        error: null,
      });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

function countCalls(calls: readonly Call[], suffix: string, method?: string): number {
  return calls.filter((c) => c.path.endsWith(suffix) && (method === undefined || c.method === method)).length;
}

function fakeNavigator() {
  return { navigate: vi.fn(), onNavigate: vi.fn(() => () => {}) };
}

function renderDialog(apiBase: string, nav = fakeNavigator()) {
  const onClose = vi.fn();
  const view = render(createElement(
    NavigatorProvider,
    { value: nav },
    createElement(ProjectIntakeDialog, { open: true, apiBase, onClose } as never),
  ));
  return { ...view, nav, onClose };
}

describe("P2-3 dialog restore from GET /latest", () => {
  it("restores a persisted draft on a fresh store via one GET, without analyze/commit POSTs, and reuses its request id", async () => {
    const latest = {
      latest: {
        clientRequestId: "intake-restored-draft",
        status: "draft",
        updatedAt: "2026-12-30T12:00:00.000Z",
        analysis: makeAnalysis("model", "intake-restored-draft"),
        result: null,
      },
    };
    const mock = installMock(latest);
    const first = renderDialog("/superfish/api/r-draft-1");
    await waitFor(() => expect(screen.getByTestId("intake-mode").textContent).toContain("模型归纳"));
    expect((screen.getByLabelText("项目名称") as HTMLInputElement).value).toBe("内容创作项目");
    expect((screen.getByLabelText("项目目标") as HTMLTextAreaElement).value).toBe("完成第 3 集全流程交付");
    expect(countCalls(mock.calls, "/latest", "GET")).toBe(1);
    expect(countCalls(mock.calls, "/analyze")).toBe(0);
    expect(countCalls(mock.calls, "/commit")).toBe(0);
    expect(mock.calls.filter((c) => c.method === "POST")).toHaveLength(0);

    // Reopen (same module store): no second /latest lookup and still no POST.
    first.unmount();
    renderDialog("/superfish/api/r-draft-1");
    await waitFor(() => expect(screen.getByTestId("intake-mode").textContent).toContain("模型归纳"));
    expect(countCalls(mock.calls, "/latest", "GET")).toBe(1);
    expect(mock.calls.filter((c) => c.method === "POST")).toHaveLength(0);

    // Explicit commit after restore uses the restored clientRequestId.
    fireEvent.click(screen.getByTestId("intake-commit"));
    await waitFor(() => expect(screen.getByTestId("intake-result-status").textContent).toContain("已完成"));
    const commitCall = mock.calls.find((c) => c.path.endsWith("/commit"));
    expect(commitCall?.body?.clientRequestId).toBe("intake-restored-draft");
    expect(countCalls(mock.calls, "/analyze")).toBe(0);
    expect(countCalls(mock.calls, "/latest", "GET")).toBe(1);
  });

  it("restores a persisted completed result view and 「再创建一个项目」 clears it without refetching /latest", async () => {
    const latest = {
      latest: {
        clientRequestId: "intake-restored-done",
        status: "completed",
        updatedAt: "2026-12-30T12:05:00.000Z",
        analysis: makeAnalysis("model", "intake-restored-done"),
        result: makeResult("intake-restored-done", "内容创作项目"),
      },
    };
    const mock = installMock(latest);
    renderDialog("/superfish/api/r-result-1");
    await waitFor(() => expect(screen.getByTestId("intake-result-status").textContent).toContain("已完成"));
    expect(screen.getByTestId("intake-result-project").textContent).toContain("p-test-1");
    expect(countCalls(mock.calls, "/latest", "GET")).toBe(1);
    expect(mock.calls.filter((c) => c.method === "POST")).toHaveLength(0);

    fireEvent.click(screen.getByTestId("intake-new"));
    await waitFor(() => expect(screen.getByText("选择工作区（可多选）")).toBeTruthy());
    expect(screen.queryByTestId("intake-result-status")).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(countCalls(mock.calls, "/latest", "GET")).toBe(1);
    expect(mock.calls.filter((c) => c.method === "POST")).toHaveLength(0);
  });

  it("does not overwrite a user-started analysis if /latest resolves late", async () => {
    let releaseLatest!: (value: unknown) => void;
    const latestGate = new Promise<unknown>((resolve) => { releaseLatest = resolve; });
    const latest = {
      latest: {
        clientRequestId: "intake-old",
        status: "completed",
        updatedAt: "2026-12-30T12:00:00.000Z",
        analysis: makeAnalysis("model", "intake-old"),
        result: makeResult("intake-old", "旧项目"),
      },
    };
    const calls: Call[] = [];
    let analyzeCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      const path = url.split("?")[0] ?? url;
      let body: Record<string, unknown> | null = null;
      if (typeof init?.body === "string") {
        try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
      }
      calls.push({ path, method, body });
      if (path.endsWith("/onboarding-phase1-project/latest")) {
        return jsonResponse({ ok: true, data: await latestGate, error: null });
      }
      if (path.endsWith("/onboarding-phase1-project/catalog")) {
        return jsonResponse({ ok: true, data: makeCatalog(), error: null });
      }
      if (path.endsWith("/onboarding-phase1-project/analyze")) {
        analyzeCount += 1;
        return jsonResponse({ ok: true, data: makeAnalysis("model", String(body?.clientRequestId ?? "req")), error: null });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    renderDialog("/superfish/api/r-race-1");
    await screen.findByText("选择工作区（可多选）");
    fireEvent.click(screen.getByLabelText("选择工作区 内容创作"));
    fireEvent.click(screen.getByTestId("intake-create"));
    await waitFor(() => expect(screen.getByTestId("intake-commit")).toBeTruthy());
    releaseLatest(latest);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(analyzeCount).toBe(1);
    // Still the fresh analysis we just started, never the stale restored result.
    expect(screen.queryByTestId("intake-result-status")).toBeNull();
    expect(screen.getByTestId("intake-commit")).toBeTruthy();
    expect(countCalls(calls, "/latest", "GET")).toBe(1);
  });
});

describe("P2-4 返回修改选择 resets the request id", () => {
  it("re-analyzes with a fresh clientRequestId after going back to selection without changing the choice", async () => {
    const mock = installMock({ latest: null });
    renderDialog("/superfish/api/r-back-1");
    await screen.findByText("选择工作区（可多选）");
    fireEvent.click(screen.getByLabelText("选择工作区 内容创作"));
    fireEvent.click(screen.getByTestId("intake-create"));
    await waitFor(() => expect(screen.getByTestId("intake-commit")).toBeTruthy());
    const analyzeCallsBefore = mock.calls.filter((c) => c.path.endsWith("/analyze"));
    expect(analyzeCallsBefore).toHaveLength(1);
    const firstRequestId = analyzeCallsBefore[0]?.body?.clientRequestId;
    expect(typeof firstRequestId).toBe("string");

    fireEvent.click(screen.getByRole("button", { name: "返回修改选择" }));
    await screen.findByText("选择工作区（可多选）");
    // No new toggle: selection is unchanged, yet the old request id must be gone.
    fireEvent.click(screen.getByTestId("intake-create"));
    await waitFor(() => expect(screen.getByTestId("intake-commit")).toBeTruthy());
    const analyzeCallsAfter = mock.calls.filter((c) => c.path.endsWith("/analyze"));
    expect(analyzeCallsAfter).toHaveLength(2);
    const secondRequestId = analyzeCallsAfter[1]?.body?.clientRequestId;
    expect(typeof secondRequestId).toBe("string");
    expect(secondRequestId).not.toBe(firstRequestId);
    // Going back does not re-fetch the persisted latest (which would resurrect stale state).
    expect(countCalls(mock.calls, "/latest", "GET")).toBe(1);
  });
});
