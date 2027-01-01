// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectIntakeDialog } from "../../src/client/onboarding/project-intake/ProjectIntakeDialog.tsx";
import { PROJECT_INTAKE_CSS } from "../../src/client/onboarding/project-intake/styles.ts";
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

function makeCatalog(empty = false) {
  return {
    guide: null,
    workspaces: empty ? [] : [
      { id: "ws-a", title: "内容创作", path: "C:/work/a", sessionIds: ["host-s1", "host-s2"], isGuide: false },
      { id: "ws-b", title: "产品运营", path: "C:/work/b", sessionIds: ["host-s3"], isGuide: false },
    ],
    sessions: empty ? [] : [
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
    empty,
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
      uncertainties: ["海报交付时间未确认"],
      pendingFollowUps: [],
      evidence: {
        materials: [{ id: "lib-1", title: "海报需求说明", kind: "document", source: "library" }],
        outcomes: [],
        snapshots: [],
      },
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
    warnings: mode === "local_rules" ? ["本次使用本地规则草案，未采用模型归纳。"] : [],
    guide: {
      workspaceId: "ws-guide", workspaceTitle: "SuperFish 新手指引", workspacePath: "C:/dsh/SuperFish 新手指引",
      hostSessionId: "guide-host-1", title: "SuperFish 新手指引", reused: false,
    },
  };
}

function makeResult(status: "completed" | "partial" = "completed", name = "改过的项目名") {
  const partial = status === "partial";
  return {
    clientRequestId: "intake-test",
    status,
    project: { id: "prj-1", key: "p-test-1", name },
    sessions: [
      { hostSessionId: "host-s1", title: "第 3 集脚本讨论", status: "bound", sessionUid: "ses_uid_only_for_ledger", botId: "bot-flagship", botName: "旗舰伙伴", role: "worker" },
      partial
        ? { hostSessionId: "host-s2", title: "海报评审", status: "failed", botId: "bot-pm", botName: "项目经理伙伴", error: { code: "TRANSIENT_CLAIM_FAILED", message: "临时未能认领会话" } }
        : { hostSessionId: "host-s2", title: "海报评审", status: "bound", sessionUid: "ses_uid_two", botId: "bot-pm", botName: "项目经理伙伴", role: "worker" },
    ],
    sessionCount: partial ? 1 : 2,
    failedSessionCount: partial ? 1 : 0,
    materialsCount: 2,
    outcomesCount: 1,
    artifactCount: 1,
    snapshotsCount: 1,
    artifacts: [
      { deliveryId: "del-1", outcomeId: "out-1", outcomeName: "海报成果", title: "海报初稿", kind: "image", hasSnapshot: true },
    ],
    warnings: partial ? ["有 1 个会话未能绑定：海报评审（TRANSIENT_CLAIM_FAILED）。"] : [],
    pendingFollowUps: partial ? ["仍有会话未完成绑定，可继续补齐，不会重复创建项目。"] : ["项目经理尚未任命；会话暂为执行成员，请在项目会话页确认岗位。"],
    stages: [
      { key: "read", label: "读取", state: "done" },
      { key: "analyze", label: "分析", state: "done" },
      { key: "draft", label: "草案", state: "done" },
      { key: "commit", label: "提交", state: "done", detail: partial ? "已绑定 1 个会话，1 个未完成" : "已绑定 2 个会话" },
      { key: "result", label: "结果", state: "done" },
    ],
  };
}

interface FetchCall {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly body: Record<string, unknown> | null;
}

function installMock(options: {
  readonly catalog?: unknown;
  readonly analysis?: unknown | (() => Promise<unknown>);
  readonly commit?: (body: Record<string, unknown>, count: number) => unknown | Promise<unknown>;
  readonly latest?: unknown | (() => Promise<unknown>);
} = {}) {
  const calls: FetchCall[] = [];
  let commitCount = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const path = url.split("?")[0] ?? url;
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
    }
    calls.push({ url, path, method, body });
    if (path.endsWith("/onboarding-phase1-project/catalog")) {
      return jsonResponse({ ok: true, data: options.catalog ?? makeCatalog() });
    }
    if (path.endsWith("/onboarding-phase1-project/latest")) {
      const value = typeof options.latest === "function" ? await (options.latest as () => Promise<unknown>)() : options.latest;
      return jsonResponse({ ok: true, data: value ?? { latest: null } });
    }
    if (path.endsWith("/onboarding-phase1-project/analyze")) {
      const value = typeof options.analysis === "function" ? await options.analysis() : (options.analysis ?? makeAnalysis());
      const rec = value as { ok?: boolean; error?: unknown; code?: string; message?: string } | null;
      if (rec && rec.ok === false) {
        return jsonResponse({ ok: false, data: null, error: rec.error ?? { code: rec.code ?? "ANALYZE_FAILED", message: rec.message ?? "归纳未完成" } }, 500);
      }
      return jsonResponse({ ok: true, data: value });
    }
    if (path.endsWith("/onboarding-phase1-project/commit")) {
      commitCount += 1;
      const value = options.commit
        ? await options.commit(body ?? {}, commitCount)
        : makeResult("completed", String(body?.draft && (body.draft as { name?: string }).name || "改过的项目名"));
      return jsonResponse({ ok: true, data: value });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

function fakeNavigator() {
  return { navigate: vi.fn(), onNavigate: vi.fn(() => () => {}) };
}

function renderDialog(props: Record<string, unknown>, nav = fakeNavigator()) {
  const onClose = props.onClose as () => void ?? vi.fn();
  const view = render(createElement(
    NavigatorProvider,
    { value: nav },
    createElement(ProjectIntakeDialog, { open: true, ...props, onClose } as never),
  ));
  return { ...view, nav, onClose };
}

describe("ProjectIntakeDialog", () => {
  it("does nothing before the explicit 创建项目 click, then analyzes real selection and commits an edited draft with real navigation", async () => {
    const mock = installMock();
    const { nav, onClose } = renderDialog({ apiBase: "/superfish/api/ui-1" });
    await screen.findByText("选择工作区（可多选）");
    expect(
      mock.calls.every((c) => c.method === "GET" && (c.path.endsWith("/catalog") || c.path.endsWith("/latest"))),
    ).toBe(true);
    expect(mock.calls.some((c) => c.method === "POST")).toBe(false);
    expect(screen.getByText(/现在不会创建会话、不会调用模型、不会扫描/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText("选择工作区 内容创作"));
    fireEvent.click(screen.getByTestId("intake-create"));
    await waitFor(() => expect(screen.getByTestId("intake-mode").textContent).toContain("模型归纳"));
    const analyzeCall = mock.calls.find((c) => c.path.endsWith("/analyze"));
    expect(analyzeCall?.method).toBe("POST");
    expect(analyzeCall?.body).toMatchObject({ workspaceIds: ["ws-a"], sessionIds: [] });
    expect(typeof analyzeCall?.body?.clientRequestId).toBe("string");
    expect(screen.getByTestId("intake-model-note").textContent).toContain("host/default-v1");
    expect(screen.getByText(/归纳时已核对：资料 1 份/)).toBeTruthy();
    expect(screen.getByText("海报交付时间未确认")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("项目名称"), { target: { value: "改过的项目名" } });
    fireEvent.change(screen.getByLabelText("项目目标"), { target: { value: "新的项目目标" } });
    fireEvent.change(screen.getByTestId("intake-bot-host-s2"), { target: { value: "bot-pm" } });
    fireEvent.click(screen.getByTestId("intake-commit"));
    await waitFor(() => expect(screen.getByTestId("intake-result-status").textContent).toContain("已完成"));
    const commitCall = mock.calls.find((c) => c.path.endsWith("/commit"));
    expect(commitCall?.body?.clientRequestId).toBe(analyzeCall?.body?.clientRequestId);
    expect(commitCall?.body?.draft).toMatchObject({
      name: "改过的项目名",
      goalText: "新的项目目标",
      selectedSessionIds: ["host-s1", "host-s2"],
      sessionBots: { "host-s1": "bot-flagship", "host-s2": "bot-pm" },
    });
    expect(screen.getByTestId("intake-result-project").textContent).toContain("p-test-1");
    expect(screen.getByText("项目经理尚未任命；会话暂为执行成员，请在项目会话页确认岗位。")).toBeTruthy();

    fireEvent.click(screen.getByTestId("intake-open-goal"));
    expect(nav.navigate).toHaveBeenCalledWith({ type: "project", key: "p-test-1", view: "goal" });
    expect(onClose).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("intake-open-materials"));
    expect(nav.navigate).toHaveBeenLastCalledWith({ type: "project", key: "p-test-1", view: "materials" });
    fireEvent.click(screen.getByTestId("intake-open-session-host-s1"));
    expect(nav.navigate).toHaveBeenLastCalledWith({ type: "session", sessionId: "host-s1" });
    expect(nav.navigate.mock.calls.flat().some((t) => JSON.stringify(t).includes("ses_uid"))).toBe(false);
    fireEvent.click(screen.getByTestId("intake-open-artifact-del-1"));
    expect(nav.navigate).toHaveBeenLastCalledWith({ type: "artifact", artifactId: "del-1" });
  });

  it("marks local-rule fallback explicitly and shows inline role=alert errors", async () => {
    const mock = installMock({ analysis: makeAnalysis("local_rules") });
    renderDialog({ apiBase: "/superfish/api/ui-2" });
    await screen.findByText("选择工作区（可多选）");
    fireEvent.click(screen.getByLabelText("选择工作区 内容创作"));
    fireEvent.click(screen.getByTestId("intake-create"));
    await waitFor(() => expect(screen.getByTestId("intake-mode").textContent).toContain("本地规则草案"));
    expect(screen.getByTestId("intake-model-note").textContent).toContain("模型不可用");
    expect(screen.getByTestId("intake-model-note").textContent).toContain("本地规则草案");
    expect(screen.getByTestId("intake-analysis-warnings").textContent).toContain("未采用模型归纳");
    // No model badge must not appear as a fake success.
    expect(screen.queryByText("模型归纳")).toBeNull();
    expect(mock.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("keeps the dialog usable after an analyze error and reuses the same clientRequestId for retry", async () => {
    let attempts = 0;
    const mock = installMock({
      analysis: async () => {
        attempts += 1;
        if (attempts === 1) return { ok: false, error: { code: "ANALYZE_TEMP_FAILED", message: "归纳服务暂时不可用，请重试。" } };
        return makeAnalysis("model", "retry-id");
      },
    });
    renderDialog({ apiBase: "/superfish/api/ui-3" });
    await screen.findByText("选择工作区（可多选）");
    fireEvent.click(screen.getByLabelText("选择工作区 内容创作"));
    fireEvent.click(screen.getByTestId("intake-create"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("归纳服务暂时不可用，请重试。");
    expect(screen.getByTestId("intake-create")).toBeTruthy();
    fireEvent.click(screen.getByTestId("intake-create"));
    await waitFor(() => expect(screen.getByTestId("intake-mode").textContent).toContain("模型归纳"));
    const analyzeCalls = mock.calls.filter((c) => c.path.endsWith("/analyze"));
    expect(analyzeCalls).toHaveLength(2);
    expect(analyzeCalls[0]?.body?.clientRequestId).toBe(analyzeCalls[1]?.body?.clientRequestId);
  });

  it("continues in background when closed during analysis and restores the draft after reopen without re-analyzing", async () => {
    let resolveAnalyze!: (value: unknown) => void;
    const gate = new Promise<unknown>((resolve) => { resolveAnalyze = resolve; });
    let analysisMode: "model" | "local_rules" = "model";
    const mock = installMock({ analysis: () => gate.then(() => makeAnalysis(analysisMode)) });
    const first = renderDialog({ apiBase: "/superfish/api/ui-4" });
    await screen.findByText("选择工作区（可多选）");
    fireEvent.click(screen.getByLabelText("选择工作区 内容创作"));
    fireEvent.click(screen.getByTestId("intake-create"));
    await screen.findByText("正在归纳所选内容");
    first.unmount();
    resolveAnalyze(undefined);
    await waitFor(() => expect(mock.calls.filter((c) => c.path.endsWith("/analyze"))).toHaveLength(1));
    // Give the background promise a tick to patch the module store.
    await new Promise((resolve) => setTimeout(resolve, 0));
    renderDialog({ apiBase: "/superfish/api/ui-4" });
    await waitFor(() => expect(screen.getByTestId("intake-mode").textContent).toContain("模型归纳"));
    expect(screen.getByLabelText("项目名称")).toBeTruthy();
    expect(mock.calls.filter((c) => c.path.endsWith("/analyze"))).toHaveLength(1);
    expect(mock.calls.filter((c) => c.path.endsWith("/catalog"))).toHaveLength(1);
  });

  it("shows partial results, continues remaining sessions with the same request id and keeps the result after reopen", async () => {
    const mock = installMock({
      commit: (_body, count) => count === 1 ? makeResult("partial") : makeResult("completed"),
    });
    const first = renderDialog({ apiBase: "/superfish/api/ui-5" });
    await screen.findByText("选择工作区（可多选）");
    fireEvent.click(screen.getByLabelText("选择工作区 内容创作"));
    fireEvent.click(screen.getByTestId("intake-create"));
    await waitFor(() => expect(screen.getByTestId("intake-commit")).toBeTruthy());
    fireEvent.click(screen.getByTestId("intake-commit"));
    await waitFor(() => expect(screen.getByTestId("intake-result-status").textContent).toContain("部分完成"));
    expect(screen.getByTestId("intake-result-warnings").textContent).toContain("未能绑定");
    expect(screen.getByText(/未完成：临时未能认领会话/)).toBeTruthy();
    fireEvent.click(screen.getByTestId("intake-continue"));
    await waitFor(() => expect(screen.getByTestId("intake-result-status").textContent).toContain("已完成"));
    const commitCalls = mock.calls.filter((c) => c.path.endsWith("/commit"));
    expect(commitCalls).toHaveLength(2);
    expect(commitCalls[0]?.body?.clientRequestId).toBe(commitCalls[1]?.body?.clientRequestId);

    first.unmount();
    renderDialog({ apiBase: "/superfish/api/ui-5" });
    await waitFor(() => expect(screen.getByTestId("intake-result-status").textContent).toContain("已完成"));
    expect(mock.calls.filter((c) => c.path.endsWith("/commit"))).toHaveLength(2);
  });

  it("uses onOpenProject/onOpenSession callbacks when provided and shows a real empty state", async () => {
    const onOpenProject = vi.fn();
    const onOpenSession = vi.fn();
    const nav = fakeNavigator();
    installMock({ catalog: makeCatalog(true) });
    const emptyView = renderDialog({ apiBase: "/superfish/api/ui-6-empty" }, nav);
    await screen.findByText(/还没有可选的 DSH 工作区或会话/);
    expect((screen.getByTestId("intake-create") as HTMLButtonElement).disabled).toBe(true);
    emptyView.unmount();

    installMock();
    const view = renderDialog({ apiBase: "/superfish/api/ui-6", onOpenProject, onOpenSession }, nav);
    await screen.findByText("选择工作区（可多选）");
    fireEvent.click(screen.getByLabelText("选择工作区 内容创作"));
    fireEvent.click(screen.getByTestId("intake-create"));
    await waitFor(() => expect(screen.getByTestId("intake-commit")).toBeTruthy());
    fireEvent.click(screen.getByTestId("intake-commit"));
    await waitFor(() => expect(screen.getByTestId("intake-result-status").textContent).toContain("已完成"));
    fireEvent.click(screen.getByTestId("intake-open-goal"));
    expect(onOpenProject).toHaveBeenCalledWith("p-test-1");
    fireEvent.click(screen.getByTestId("intake-open-session-host-s1"));
    expect(onOpenSession).toHaveBeenCalledWith("host-s1");
    expect(nav.navigate).not.toHaveBeenCalledWith(expect.objectContaining({ type: "artifact" }));
    view.unmount();
  });

  it("lets the draft exclude a session and submits only the kept session", async () => {
    const mock = installMock();
    renderDialog({ apiBase: "/superfish/api/ui-7" });
    await screen.findByText("选择工作区（可多选）");
    fireEvent.click(screen.getByLabelText("选择工作区 内容创作"));
    fireEvent.click(screen.getByTestId("intake-create"));
    await waitFor(() => expect(screen.getByTestId("intake-commit")).toBeTruthy());
    fireEvent.click(screen.getByLabelText("选择会话 海报评审"));
    fireEvent.click(screen.getByTestId("intake-commit"));
    await waitFor(() => expect(screen.getByTestId("intake-result-status").textContent).toContain("已完成"));
    const commitCall = mock.calls.find((c) => c.path.endsWith("/commit"));
    expect(commitCall?.body?.draft).toMatchObject({
      selectedSessionIds: ["host-s1"],
      sessionBots: { "host-s1": "bot-flagship" },
    });
  });

  it("keeps all readable source text out of forbidden words and uses font sizes >= 15px", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const forbidden = new RegExp(["\\u60a8", "\\u5de5\\u4f5c\\u7ebf", "color" + "-mix"].join("|"));
    const source = readFileSync(
      join(process.cwd(), "src", "client", "onboarding", "project-intake", "ProjectIntakeDialog.tsx"),
      "utf8",
    );
    expect(source).not.toMatch(forbidden);
    expect(PROJECT_INTAKE_CSS).not.toMatch(forbidden);
    const sizes = [...PROJECT_INTAKE_CSS.matchAll(/font-size:\s*(\d+)px/g)].map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(0);
    expect(sizes.every((n) => n >= 15)).toBe(true);
    expect(source).toContain('role="alert"');
  });
});
