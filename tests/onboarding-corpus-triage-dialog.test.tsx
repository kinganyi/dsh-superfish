// @vitest-environment jsdom
/**
 * `<CorpusTriageDialog>` behavioral suite.
 *
 * Covers: zero work before the user click, backfill -> auto-run start order, already_running
 * reuse, ANALYSIS_BUSY honesty, non-blocking source failure (DSH corpus fallback), stop with
 * retained results, close/reopen polling behavior, model-unavailable failure, and the frozen
 * `{type:'analysis',groupKind:'corpus_triage'}` navigation event.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AnalysisAutoRunStateDto,
  AnalysisOverviewDto,
  CorpusStorageOverviewDto,
} from "../src/client/api.ts";
import { CorpusTriageDialog } from "../src/client/onboarding/corpus-triage/CorpusTriageDialog.tsx";
import {
  clearDeepLinkQueue,
  createSuperfishNavigator,
  NavigatorProvider,
  peekDeepLinkQueue,
} from "../src/client/platform/navigator.ts";
import {
  makeAnalysisOverview,
  makeAutoRunState,
  makeBatch,
  makeCorpusOverview,
} from "./onboarding-corpus-triage-fixtures.ts";

interface Reply {
  readonly status?: number;
  readonly data?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

interface ApiCall {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly body: Record<string, unknown>;
}

interface MockApi {
  readonly calls: ApiCall[];
  corpus: CorpusStorageOverviewDto;
  runs: AnalysisAutoRunStateDto[];
  analysis: AnalysisOverviewDto;
  backfillHandler?: (call: ApiCall) => Reply;
  startHandler?: (call: ApiCall) => Reply;
  stopHandler?: (call: ApiCall) => Reply;
}

function fakeResponse(reply: Reply): Response {
  const status = reply.status ?? 200;
  const payload = reply.error
    ? { ok: false, data: null, error: reply.error }
    : { ok: true, data: reply.data, error: null };
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  } as unknown as Response;
}

function installMockApi(
  init: Partial<Pick<MockApi, "corpus" | "runs" | "analysis">> = {},
): MockApi {
  const mock: MockApi = {
    calls: [],
    corpus: init.corpus ?? makeCorpusOverview(),
    runs: init.runs ?? [makeAutoRunState({ status: "idle" })],
    analysis: init.analysis ?? makeAnalysisOverview(),
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, requestInit?: RequestInit) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : String(input.url);
    const method = (requestInit?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> = {};
    if (typeof requestInit?.body === "string") {
      try {
        body = JSON.parse(requestInit.body) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    const path = url.startsWith("http") ? new URL(url).pathname : url.split("?")[0] ?? url;
    const call: ApiCall = { url, path, method, body };
    mock.calls.push(call);

    if (path.endsWith("/onboarding/phase1/first-run-gate") && method === "GET") {
      return fakeResponse({ data: { pending: false } });
    }
    if (path.endsWith("/corpus/overview") && method === "GET") {
      return fakeResponse({ data: mock.corpus });
    }
    if (path.endsWith("/analysis/auto-run") && method === "GET") {
      return fakeResponse({ data: { runs: mock.runs } });
    }
    if (path.endsWith("/analysis/overview") && method === "GET") {
      return fakeResponse({ data: mock.analysis });
    }
    if (path.endsWith("/corpus/backfill/trigger") && method === "POST") {
      if (mock.backfillHandler) return fakeResponse(mock.backfillHandler(call));
      return fakeResponse({
        status: 202,
        data: { triggered: true, progress: mock.corpus.backfill },
      });
    }
    if (path.endsWith("/analysis/auto-run") && method === "POST") {
      if (body.action === "start") {
        if (mock.startHandler) return fakeResponse(mock.startHandler(call));
        const next = makeAutoRunState({
          status: "running",
          startedAt: "2026-12-30T17:00:01.000Z",
        });
        mock.runs = [next];
        return fakeResponse({ data: next });
      }
      if (body.action === "stop") {
        if (mock.stopHandler) return fakeResponse(mock.stopHandler(call));
        const current = mock.runs.find((run) => run.groupKind === "corpus_triage") ?? makeAutoRunState();
        const next = makeAutoRunState({
          ...current,
          status: "stopped",
          currentBatchId: null,
          endedAt: "2026-12-30T17:00:02.000Z",
        });
        mock.runs = mock.runs.map((run) => (run.groupKind === "corpus_triage" ? next : run));
        return fakeResponse({ data: next });
      }
      return fakeResponse({
        status: 400,
        error: { code: "INVALID_AUTO_RUN_ACTION", message: "不支持的操作，请重试" },
      });
    }
    return fakeResponse({
      status: 404,
      error: { code: "NOT_FOUND", message: `unexpected ${method} ${path}` },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return mock;
}

const runningState = (overrides: Partial<AnalysisAutoRunStateDto> = {}): AnalysisAutoRunStateDto =>
  makeAutoRunState({
    status: "running",
    currentBatchId: "batch-1",
    batchesStarted: 1,
    itemsProcessed: 0,
    startedAt: "2026-12-30T17:00:00.000Z",
    ...overrides,
  });

/** Visible copy only (the inline `<style>` tag is part of the dialog's textContent). */
function visibleDialogText(): string {
  const dialog = screen.getByTestId("corpus-triage-dialog");
  return Array.from(dialog.querySelectorAll("p, dt, dd, h3, strong, button"))
    .map((node) => node.textContent ?? "")
    .join(" ");
}

beforeEach(() => {
  clearDeepLinkQueue();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearDeepLinkQueue();
});

describe("CorpusTriageDialog", () => {
  it("发起任何工作前：关闭时不请求，打开后未点击只做只读状态 GET", async () => {
    const closedMock = installMockApi();
    const closed = render(<CorpusTriageDialog open={false} onClose={() => {}} />);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(closedMock.calls).toHaveLength(0);
    closed.unmount();

    const mock = installMockApi();
    render(<CorpusTriageDialog open onClose={() => {}} pollIntervalMs={20} />);
    await screen.findByTestId("corpus-triage-status");
    expect(screen.getByRole("button", { name: "开启一轮语料粗筛" })).toBeTruthy();
    expect(
      screen.getByText("会用系统默认模型，可能产生算力消耗；只处理允许来源的语料。"),
    ).toBeTruthy();
    expect(screen.getByTestId("corpus-triage-empty").textContent).toContain("还没有粗筛记录");

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(mock.calls.filter((call) => call.method !== "GET")).toEqual([]);
    expect(mock.calls.some((call) => call.path.endsWith("/corpus/backfill/trigger"))).toBe(false);
    expect(
      mock.calls.some((call) => call.method === "POST" && call.path.endsWith("/analysis/auto-run")),
    ).toBe(false);
    const readPaths = new Set(mock.calls.map((call) => call.path));
    expect(readPaths).toEqual(
      new Set([
        "/superfish/api/corpus/overview",
        "/superfish/api/analysis/auto-run",
        "/superfish/api/analysis/overview",
      ]),
    );
  });

  it("首次 start：先触发补采，再按冻结参数启动 corpus_triage 自动运行并展示真实进度", async () => {
    const mock = installMockApi();
    mock.backfillHandler = () => {
      mock.corpus = makeCorpusOverview({
        backfill: {
          ...mock.corpus.backfill,
          running: true,
          totalFiles: 12,
          processedFiles: 2,
          totalSegmentsAdded: 5,
        },
      });
      return { status: 202, data: { triggered: true, progress: mock.corpus.backfill } };
    };
    mock.startHandler = () => {
      const running = runningState();
      mock.runs = [running];
      mock.analysis = makeAnalysisOverview({
        recentBatches: [
          makeBatch({
            batchId: "batch-1",
            status: "running",
            phase: "running_llm",
            itemCount: 50,
            processedCount: 12,
            currentLabel: "正在处理第 2 组",
          }),
        ],
      });
      return { status: 200, data: running };
    };

    render(<CorpusTriageDialog open onClose={() => {}} pollIntervalMs={20} />);
    const start = await screen.findByTestId("corpus-triage-start");
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-status").textContent).toBe("正在粗筛"),
    );

    const posts = mock.calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.path)).toEqual([
      "/superfish/api/corpus/backfill/trigger",
      "/superfish/api/analysis/auto-run",
    ]);
    expect(posts[0]?.body).toEqual({});
    expect(posts[1]?.body).toEqual({
      action: "start",
      groupKind: "corpus_triage",
      order: "newest",
      includeSubagents: false,
    });

    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-processed").textContent).toBe("12 条"),
    );
    expect(screen.getByTestId("corpus-triage-stage").textContent).toBe("模型粗筛中");
    expect(screen.getByTestId("corpus-triage-batches").textContent).toContain("12/50 条");
    expect(screen.getByTestId("corpus-triage-backfill").textContent).toContain("2/12 个文件");
    expect(screen.getByText("当前批次：正在处理第 2 组")).toBeTruthy();
    expect(screen.getByTestId("corpus-triage-source-note").textContent).toContain(
      "已开始同步允许来源",
    );
    expect(visibleDialogText()).not.toContain("%");
  });

  it("补采返回 already_running 时复用当前进度；连点不会重复补采或重复启动", async () => {
    const mock = installMockApi({
      corpus: makeCorpusOverview({
        backfill: {
          running: true,
          totalFiles: 8,
          processedFiles: 3,
          totalSegmentsAdded: 2,
          currentAdapter: "dsh",
          currentFile: null,
          startedAt: "2026-12-30T17:00:00.000Z",
          updatedAt: "2026-12-30T17:00:00.000Z",
          lastCompletedAt: null,
          lastError: null,
        },
      }),
    });
    mock.backfillHandler = () => ({
      status: 200,
      data: { triggered: false, skippedReason: "already_running", progress: mock.corpus.backfill },
    });
    mock.startHandler = () => {
      const running = runningState({ currentBatchId: null });
      mock.runs = [running];
      return { status: 200, data: running };
    };

    render(<CorpusTriageDialog open onClose={() => {}} pollIntervalMs={20} />);
    const start = await screen.findByTestId("corpus-triage-start");
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);
    fireEvent.click(start);

    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-source-note").textContent).toContain(
        "已有补采正在运行，已复用当前进度，不重复采集",
      ),
    );
    await waitFor(() =>
      expect(mock.calls.filter((call) => call.method === "POST")).toHaveLength(2),
    );
    expect(
      mock.calls.filter((call) => call.method === "POST" && call.path.endsWith("/corpus/backfill/trigger")),
    ).toHaveLength(1);
    expect(
      mock.calls.filter((call) => call.method === "POST" && call.path.endsWith("/analysis/auto-run")),
    ).toHaveLength(1);
    expect(screen.getByTestId("corpus-triage-backfill").textContent).toContain("3/8 个文件");
  });

  it("ANALYSIS_BUSY：如实显示占用原因与其它任务，不假报新任务", async () => {
    const other = makeAutoRunState({
      groupKind: "vault_analysis",
      status: "running",
      currentBatchId: "vault-batch-1",
      batchesStarted: 1,
      startedAt: "2026-12-30T16:59:00.000Z",
    });
    const mock = installMockApi({
      runs: [makeAutoRunState({ status: "idle" }), other],
    });
    mock.startHandler = () => ({
      status: 409,
      error: {
        code: "ANALYSIS_BUSY",
        message: "「知识库分析」自动运行进行中；请先停止或等待其完成后再启动",
      },
    });

    render(<CorpusTriageDialog open onClose={() => {}} pollIntervalMs={20} />);
    const start = await screen.findByTestId("corpus-triage-start");
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);

    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-errors").textContent).toContain("ANALYSIS_BUSY"),
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts.map((node) => node.textContent ?? "").join(" ")).toContain(
      "「知识库分析」自动运行进行中；请先停止或等待其完成后再启动",
    );
    expect(screen.getByTestId("corpus-triage-status").textContent).toBe("未在运行");
    expect(screen.queryByText("本轮已完成")).toBeNull();
    expect(screen.getByTestId("corpus-triage-other-active").textContent).toContain("知识库分析");
    expect(screen.queryByTestId("corpus-triage-stop")).toBeNull();
  });

  it("其它来源补采失败不阻断 DSH 兜底粗筛", async () => {
    const mock = installMockApi();
    mock.backfillHandler = () => ({
      status: 503,
      error: { code: "BACKFILL_UNAVAILABLE", message: "后台语料补采调度器未挂载" },
    });
    mock.startHandler = () => {
      const running = runningState({ currentBatchId: null });
      mock.runs = [running];
      return { status: 200, data: running };
    };

    render(<CorpusTriageDialog open onClose={() => {}} pollIntervalMs={20} />);
    const start = await screen.findByTestId("corpus-triage-start");
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);

    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-status").textContent).toBe("正在粗筛"),
    );
    expect(
      mock.calls.filter((call) => call.method === "POST" && call.path.endsWith("/corpus/backfill/trigger")),
    ).toHaveLength(1);
    expect(
      mock.calls.filter((call) => call.method === "POST" && call.path.endsWith("/analysis/auto-run")),
    ).toHaveLength(1);
    const errors = screen.getByTestId("corpus-triage-errors").textContent ?? "";
    expect(errors).toContain("BACKFILL_UNAVAILABLE");
    expect(errors).toContain("已用现有语料继续粗筛");
    expect(screen.getByTestId("corpus-triage-stage").textContent).toBe("正在准备下一批");
  });

  it("停止后续批次：复用 stop，保留已完成结果，不把中止误报为失败或暂停", async () => {
    const mock = installMockApi({
      runs: [runningState()],
      analysis: makeAnalysisOverview({
        corpusTriagedSegments: 12,
        corpusHighValueSegments: 5,
        corpusJunkSegments: 2,
        recentBatches: [
          makeBatch({
            batchId: "batch-1",
            status: "running",
            phase: "running_llm",
            itemCount: 50,
            processedCount: 12,
            currentLabel: "正在处理第 3 组",
          }),
        ],
      }),
    });
    mock.stopHandler = () => {
      const stopped = makeAutoRunState({
        status: "stopped",
        batchesStarted: 1,
        itemsProcessed: 12,
        currentBatchId: null,
        endedAt: "2026-12-30T17:00:02.000Z",
      });
      mock.runs = [stopped];
      mock.analysis = makeAnalysisOverview({
        corpusTriagedSegments: 12,
        corpusHighValueSegments: 5,
        corpusJunkSegments: 2,
        recentBatches: [
          makeBatch({
            batchId: "batch-1",
            status: "failed",
            phase: "aborted",
            itemCount: 50,
            processedCount: 12,
            errorMessage: "已由用户手动中止",
          }),
        ],
      });
      return { status: 200, data: stopped };
    };

    render(<CorpusTriageDialog open onClose={() => {}} pollIntervalMs={20} />);
    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-status").textContent).toBe("正在粗筛"),
    );
    const bar = screen.getByRole("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBeNull();
    expect(bar.getAttribute("aria-valuetext")).toBe("进度不确定，按批处理中");
    expect(screen.getByTestId("corpus-triage-skip").textContent).toBe("5 条");
    expect(visibleDialogText()).not.toContain("%");

    const stop = screen.getByTestId("corpus-triage-stop");
    fireEvent.click(stop);
    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-status").textContent).toBe("已停止"),
    );

    const stopPosts = mock.calls.filter(
      (call) => call.method === "POST" && call.path.endsWith("/analysis/auto-run"),
    );
    expect(stopPosts).toHaveLength(1);
    expect(stopPosts[0]?.body).toEqual({ action: "stop", groupKind: "corpus_triage" });
    expect(screen.getByTestId("corpus-triage-notice").textContent).toContain(
      "已停止后续批次，已完成结果保留",
    );
    expect(screen.getByTestId("corpus-triage-high-value").textContent).toBe("5 条");
    expect(screen.getByTestId("corpus-triage-skip").textContent).toBe("5 条");
    expect(screen.getByTestId("corpus-triage-failed").textContent).toBe("0 条");
    expect(screen.getByTestId("corpus-triage-processed").textContent).toBe("12 条");
    expect(screen.queryByText(/已由用户手动中止/)).toBeNull();
    expect(visibleDialogText()).not.toContain("暂停");
  });

  it("关窗只停本地轮询，不取消后台；重开重新 GET 并显示真实最新进度", async () => {
    const mock = installMockApi({
      runs: [runningState()],
      analysis: makeAnalysisOverview({
        recentBatches: [
          makeBatch({
            batchId: "batch-1",
            status: "running",
            phase: "running_llm",
            itemCount: 50,
            processedCount: 10,
          }),
        ],
      }),
    });

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" data-testid="reopen" onClick={() => setOpen(true)}>
            重开
          </button>
          <CorpusTriageDialog
            open={open}
            onClose={() => setOpen(false)}
            pollIntervalMs={20}
          />
        </>
      );
    }

    render(<Harness />);
    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-status").textContent).toBe("正在粗筛"),
    );
    fireEvent.click(screen.getByTestId("corpus-triage-close"));
    await waitFor(() => expect(screen.queryByTestId("corpus-triage-dialog")).toBeNull());
    expect(mock.calls.filter((call) => call.method === "POST")).toHaveLength(0);

    const getCountAtClose = mock.calls.filter((call) => call.method === "GET").length;
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(mock.calls.filter((call) => call.method === "GET").length).toBe(getCountAtClose);
    expect(screen.queryByTestId("corpus-triage-dialog")).toBeNull();

    mock.analysis = makeAnalysisOverview({
      recentBatches: [
        makeBatch({
          batchId: "batch-1",
          status: "running",
          phase: "running_llm",
          itemCount: 50,
          processedCount: 33,
        }),
      ],
    });
    fireEvent.click(screen.getByTestId("reopen"));
    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-processed").textContent).toBe("33 条"),
    );
    expect(mock.calls.filter((call) => call.method === "POST")).toHaveLength(0);
    expect(screen.getByTestId("corpus-triage-status").textContent).toBe("正在粗筛");
  });

  it("模型不可用：状态映射为失败、错误内联告警、失败条数真实，不假报完成", async () => {
    const modelError = "未检测到可用 DSH 模型路由，请在「设置 → 模型与预算」配置或登录模型";
    const mock = installMockApi();
    mock.startHandler = () => {
      const running = runningState({ currentBatchId: null });
      mock.runs = [running];
      return { status: 200, data: running };
    };

    render(<CorpusTriageDialog open onClose={() => {}} pollIntervalMs={20} />);
    const start = await screen.findByTestId("corpus-triage-start");
    await waitFor(() => expect((start as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(start);

    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-status").textContent).toBe("正在粗筛"),
    );
    // The model route fails asynchronously after the synchronous start response.
    await new Promise((resolve) => setTimeout(resolve, 40));
    mock.runs = [
      makeAutoRunState({
        status: "failed",
        currentBatchId: null,
        batchesStarted: 1,
        itemsProcessed: 0,
        lastError: modelError,
        endedAt: "2026-12-30T17:00:02.000Z",
      }),
    ];
    mock.analysis = makeAnalysisOverview({
      recentBatches: [
        makeBatch({
          batchId: "batch-failed",
          status: "failed",
          phase: "failed",
          itemCount: 50,
          processedCount: 0,
          errorMessage: modelError,
        }),
      ],
    });

    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-status").textContent).toBe("粗筛失败"),
    );
    const alerts = screen.getAllByRole("alert").map((node) => node.textContent ?? "").join(" ");
    expect(alerts).toContain(modelError);
    expect(screen.getByTestId("corpus-triage-failed").textContent).toBe("50 条");
    expect(screen.getByTestId("corpus-triage-status").textContent).not.toBe("本轮已完成");
    expect(screen.queryByTestId("corpus-triage-notice")).toBeNull();
    const retry = screen.getByTestId("corpus-triage-start") as HTMLButtonElement;
    await waitFor(() => expect(retry.disabled).toBe(false));
  });

  it("结果按钮发出冻结的 analysis 导航目标，并广播 sf:navigate 事件", async () => {
    const nav = createSuperfishNavigator();
    const received: unknown[] = [];
    const off = nav.onNavigate((target) => received.push(target));
    const windowEvents: unknown[] = [];
    const onWindowEvent = (event: Event): void => {
      windowEvents.push((event as CustomEvent).detail);
    };
    window.addEventListener("sf:navigate", onWindowEvent);
    const onClose = vi.fn();
    installMockApi({
      analysis: makeAnalysisOverview({
        corpusTriagedSegments: 10,
        corpusHighValueSegments: 4,
        corpusJunkSegments: 3,
      }),
    });

    render(
      <NavigatorProvider value={nav}>
        <CorpusTriageDialog open onClose={onClose} />
      </NavigatorProvider>,
    );
    const resultButton = await screen.findByTestId("corpus-triage-results");
    await waitFor(() => expect((resultButton as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(resultButton);

    const expected = { type: "analysis", groupKind: "corpus_triage" };
    expect(received).toEqual([expected]);
    expect(windowEvents).toEqual([expected]);
    expect(peekDeepLinkQueue()).toContainEqual(expected);
    expect(onClose).toHaveBeenCalledTimes(1);
    off();
    window.removeEventListener("sf:navigate", onWindowEvent);
  });

  it("停止后的文案不虚构续跑/扣费承诺；重新点击只发起新一轮且保留已完成结果", async () => {
    const stopped = makeAutoRunState({
      status: "stopped",
      batchesStarted: 1,
      itemsProcessed: 12,
      currentBatchId: null,
      endedAt: "2026-12-30T17:00:02.000Z",
    });
    const mock = installMockApi({
      runs: [stopped],
      analysis: makeAnalysisOverview({
        corpusTriagedSegments: 12,
        corpusHighValueSegments: 5,
        corpusJunkSegments: 2,
        recentBatches: [
          makeBatch({
            batchId: "batch-previous",
            status: "failed",
            phase: "aborted",
            itemCount: 50,
            processedCount: 12,
            errorMessage: "已由用户手动中止",
          }),
        ],
      }),
    });
    mock.startHandler = () => {
      const running = runningState({ currentBatchId: null });
      mock.runs = [running];
      return { status: 200, data: running };
    };

    render(<CorpusTriageDialog open onClose={() => {}} pollIntervalMs={20} />);
    await screen.findByTestId("corpus-triage-status");
    const dialogText = visibleDialogText();
    expect(dialogText).toContain("停止后续批次，已完成结果保留");
    expect(dialogText).toContain("重新开始会发起新一轮");
    expect(dialogText).not.toContain("暂停");
    expect(dialogText).not.toContain("断点");
    expect(dialogText).not.toContain("不重复扣费");
    expect(dialogText).not.toContain("不会重复扣费");
    expect(dialogText).not.toContain("精确续跑");
    expect(screen.getByTestId("corpus-triage-high-value").textContent).toBe("5 条");

    const start = screen.getByTestId("corpus-triage-start");
    fireEvent.click(start);
    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-status").textContent).toBe("正在粗筛"),
    );
    const posts = mock.calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.path)).toEqual([
      "/superfish/api/corpus/backfill/trigger",
      "/superfish/api/analysis/auto-run",
    ]);
    expect(screen.getByTestId("corpus-triage-high-value").textContent).toBe("5 条");
  });

  it("宿主重启后自动运行 idle 如实显示且可重新 start", async () => {
    const mock = installMockApi({
      runs: [makeAutoRunState({ status: "idle" })],
      analysis: makeAnalysisOverview({
        corpusTriagedSegments: 20,
        corpusHighValueSegments: 6,
        corpusJunkSegments: 4,
        recentBatches: [
          makeBatch({
            batchId: "batch-old",
            status: "done",
            phase: "done",
            itemCount: 20,
            processedCount: 20,
          }),
        ],
      }),
    });

    render(<CorpusTriageDialog open onClose={() => {}} pollIntervalMs={20} />);
    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-status").textContent).toBe("未在运行"),
    );
    expect(screen.getByTestId("corpus-triage-hint").textContent).toContain(
      "宿主重启后自动运行状态会重置为未运行",
    );
    expect(screen.getByTestId("corpus-triage-backfill").textContent).toContain("当前未在补采");
    expect(screen.getByTestId("corpus-triage-high-value").textContent).toBe("6 条");

    mock.startHandler = () => {
      const running = runningState({ currentBatchId: null });
      mock.runs = [running];
      return { status: 200, data: running };
    };
    fireEvent.click(screen.getByTestId("corpus-triage-start"));
    await waitFor(() =>
      expect(screen.getByTestId("corpus-triage-status").textContent).toBe("正在粗筛"),
    );
    expect(
      mock.calls.filter((call) => call.method === "POST" && call.path.endsWith("/analysis/auto-run")),
    ).toHaveLength(1);
  });
});
