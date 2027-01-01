import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCorpusTriageApi,
  normalizeCorpusTriageApiBase,
} from "../src/client/onboarding/corpus-triage/api.ts";
import {
  deriveCorpusTriageView,
  EMPTY_CORPUS_TRIAGE_SNAPSHOT,
  selectCorpusTriageRun,
} from "../src/client/onboarding/corpus-triage/model.ts";
import {
  makeAnalysisOverview,
  makeAutoRunState,
  makeBackfill,
  makeBatch,
  makeCorpusOverview,
} from "./onboarding-corpus-triage-fixtures.ts";

interface CallRecord {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
}

function fakeResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as unknown as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("corpus-triage transport", () => {
  it("normalizes /superfish/api and strips a trailing /v3 so existing routes stay reachable", () => {
    expect(normalizeCorpusTriageApiBase()).toBe("/superfish/api");
    expect(normalizeCorpusTriageApiBase("")).toBe("/superfish/api");
    expect(normalizeCorpusTriageApiBase("/superfish/api")).toBe("/superfish/api");
    expect(normalizeCorpusTriageApiBase("/superfish/api/v3")).toBe("/superfish/api");
    expect(normalizeCorpusTriageApiBase("/superfish/api/v3/")).toBe("/superfish/api");
    expect(normalizeCorpusTriageApiBase("http://127.0.0.1:5204/superfish/api/v3")).toBe(
      "http://127.0.0.1:5204/superfish/api",
    );
  });

  it("reuses the six existing routes with exact start/stop/backfill payloads", async () => {
    const calls: CallRecord[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      let body: unknown = null;
      if (typeof init?.body === "string") body = JSON.parse(init.body) as unknown;
      calls.push({ url, method, body });
      if (url.endsWith("/corpus/overview")) {
        return fakeResponse({ ok: true, data: makeCorpusOverview(), error: null });
      }
      if (url.endsWith("/corpus/backfill/trigger")) {
        return fakeResponse({
          ok: true,
          data: { triggered: true, progress: makeBackfill() },
          error: null,
        }, 202);
      }
      if (url.endsWith("/onboarding/phase1/first-run-gate") && method === "GET") {
        return fakeResponse({ ok: true, data: { pending: false }, error: null });
      }
      if (url.endsWith("/analysis/auto-run") && method === "GET") {
        return fakeResponse({ ok: true, data: { runs: [makeAutoRunState()] }, error: null });
      }
      if (url.endsWith("/analysis/auto-run") && method === "POST") {
        return fakeResponse({
          ok: true,
          data: makeAutoRunState({ status: "running", startedAt: "2026-12-30T17:01:00.000Z" }),
          error: null,
        });
      }
      if (url.endsWith("/analysis/overview")) {
        return fakeResponse({ ok: true, data: makeAnalysisOverview(), error: null });
      }
      return fakeResponse({ ok: false, error: { code: "NOT_FOUND", message: "unexpected" } }, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    const api = createCorpusTriageApi("/superfish/api/v3");
    const overview = await api.getCorpusOverview();
    const backfill = await api.triggerBackfill();
    const runs = await api.getAutoRun();
    const started = await api.startAutoRun();
    const stopped = await api.stopAutoRun();
    const analysis = await api.getAnalysisOverview();

    expect(overview.ok).toBe(true);
    expect(backfill.ok).toBe(true);
    expect(runs.ok).toBe(true);
    expect(started.ok).toBe(true);
    expect(stopped.ok).toBe(true);
    expect(analysis.ok).toBe(true);

    expect(calls.map((c) => `${c.method} ${new URL(c.url, "http://local").pathname}`)).toEqual([
      "GET /superfish/api/corpus/overview",
      "POST /superfish/api/corpus/backfill/trigger",
      "GET /superfish/api/analysis/auto-run",
      "GET /superfish/api/onboarding/phase1/first-run-gate",
      "POST /superfish/api/analysis/auto-run",
      "POST /superfish/api/analysis/auto-run",
      "GET /superfish/api/analysis/overview",
    ]);
    expect(calls[1]?.body).toEqual({});
    expect(calls[3]?.body).toBeNull();
    expect(calls[4]?.body).toEqual({
      action: "start",
      groupKind: "corpus_triage",
      order: "newest",
      includeSubagents: false,
    });
    expect(calls[5]?.body).toEqual({ action: "stop", groupKind: "corpus_triage" });
  });

  it("surfaces ANALYSIS_BUSY without pretending a run started", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : String(input.url);
        calls.push(`${(init?.method ?? "GET").toUpperCase()} ${new URL(url, "http://local").pathname}`);
        if (url.endsWith("/onboarding/phase1/first-run-gate")) {
          return fakeResponse({ ok: true, data: { pending: false }, error: null });
        }
        return fakeResponse(
          {
            ok: false,
            data: null,
            error: {
              code: "ANALYSIS_BUSY",
              message: "「知识库分析」自动运行进行中；请先停止或等待其完成后再启动",
            },
          },
          409,
        );
      }),
    );
    const api = createCorpusTriageApi("/superfish/api");
    const res = await api.startAutoRun();
    expect(res).toMatchObject({
      ok: false,
      code: "ANALYSIS_BUSY",
      message: "「知识库分析」自动运行进行中；请先停止或等待其完成后再启动",
    });
    expect(calls).toEqual([
      "GET /superfish/api/onboarding/phase1/first-run-gate",
      "POST /superfish/api/analysis/auto-run",
    ]);
  });
});

describe("corpus-triage view model", () => {
  it("derives real stage, batch, processed and verdict counts without inventing a percentage", () => {
    const view = deriveCorpusTriageView({
      corpus: makeCorpusOverview({
        backfill: makeBackfill({
          running: true,
          totalFiles: 10,
          processedFiles: 3,
          totalSegmentsAdded: 7,
        }),
      }),
      runs: [
        makeAutoRunState({
          status: "running",
          currentBatchId: "batch-1",
          batchesStarted: 2,
          itemsProcessed: 40,
          startedAt: "2026-12-30T17:00:00.000Z",
        }),
        makeAutoRunState({ groupKind: "vault_analysis", status: "idle" }),
      ],
      analysis: makeAnalysisOverview({
        corpusTriagedSegments: 50,
        corpusHighValueSegments: 20,
        corpusJunkSegments: 10,
        recentBatches: [
          makeBatch({
            batchId: "batch-1",
            status: "running",
            phase: "running_llm",
            itemCount: 50,
            processedCount: 10,
            currentLabel: "正在处理第 3 组",
          }),
        ],
      }),
    });

    expect(view.statusKey).toBe("running");
    expect(view.statusLabel).toBe("正在粗筛");
    expect(view.stageLabel).toBe("模型粗筛中");
    expect(view.processedCount).toBe(50);
    expect(view.batchLabel).toContain("已开始 2 批");
    expect(view.batchLabel).toContain("10/50 条");
    expect(view.metrics).toEqual({ triaged: 50, highValue: 20, junk: 10, skip: 20, failed: 0 });
    expect(view.backfillLabel).toContain("3/10 个文件");
    expect(view.currentLabel).toBe("正在处理第 3 组");
    expect(view.isActive).toBe(true);
    expect(view.hint).toContain("不显示百分比");
    expect(JSON.stringify(view)).not.toContain("%");
  });

  it("maps a failed model run to 失败 + unprocessed failure count and never to 已完成", () => {
    const modelError = "未检测到可用 DSH 模型路由，请在「设置 → 模型与预算」配置或登录模型";
    const view = deriveCorpusTriageView({
      corpus: makeCorpusOverview(),
      runs: [makeAutoRunState({ status: "failed", lastError: modelError, batchesStarted: 1 })],
      analysis: makeAnalysisOverview({
        recentBatches: [
          makeBatch({
            batchId: "batch-failed",
            status: "failed",
            phase: "failed",
            itemCount: 50,
            processedCount: 12,
            errorMessage: "模型调用失败：模型路由不可用",
          }),
        ],
      }),
    });

    expect(view.statusKey).toBe("failed");
    expect(view.statusLabel).toBe("粗筛失败");
    expect(view.statusLabel).not.toBe("本轮已完成");
    expect(view.metrics?.failed).toBe(38);
    expect(view.errors.join("|")).toContain(modelError);
    expect(view.errors.join("|")).toContain("模型调用失败：模型路由不可用");
    expect(view.hint).toContain("已完成的结果会保留");
    expect(view.isActive).toBe(false);
  });

  it("treats a user stop (batch status failed + phase aborted) as retained progress, not a failure", () => {
    const view = deriveCorpusTriageView({
      corpus: makeCorpusOverview(),
      runs: [makeAutoRunState({ status: "stopped", itemsProcessed: 12, batchesStarted: 1 })],
      analysis: makeAnalysisOverview({
        corpusTriagedSegments: 12,
        corpusHighValueSegments: 5,
        corpusJunkSegments: 2,
        recentBatches: [
          makeBatch({
            batchId: "batch-stopped",
            status: "failed",
            phase: "aborted",
            itemCount: 50,
            processedCount: 12,
            errorMessage: "已由用户手动中止",
          }),
        ],
      }),
    });

    expect(view.statusKey).toBe("stopped");
    expect(view.statusLabel).toBe("已停止");
    expect(view.metrics).toEqual({ triaged: 12, highValue: 5, junk: 2, skip: 5, failed: 0 });
    expect(view.errors).toEqual([]);
    expect(view.hint).toContain("停止后续批次，已完成结果保留");
    expect(view.hint).toContain("重新开始会发起新一轮");
    expect(view.hint).not.toContain("暂停");
    expect(view.hint).not.toContain("断点");
  });

  it("maps a process restart to idle with a truthful restart hint and re-startable state", () => {
    const view = deriveCorpusTriageView({
      corpus: makeCorpusOverview({
        backfill: makeBackfill({ lastCompletedAt: "2026-12-30T16:50:00.000Z", totalSegmentsAdded: 30 }),
      }),
      runs: [makeAutoRunState({ status: "idle" })],
      analysis: makeAnalysisOverview({
        corpusTriagedSegments: 20,
        corpusHighValueSegments: 6,
        corpusJunkSegments: 4,
        recentBatches: [makeBatch({ status: "done", phase: "done", processedCount: 20 })],
      }),
    });

    expect(view.statusKey).toBe("idle");
    expect(view.statusLabel).toBe("未在运行");
    expect(view.stageLabel).toBe("尚未开始");
    expect(view.isEmpty).toBe(false);
    expect(view.showResultButton).toBe(true);
    expect(view.hint).toContain("宿主重启后自动运行状态会重置为未运行");
    expect(view.hint).toContain("可重新开启一轮");
  });

  it("shows an empty-state next step only when the read endpoints are loaded and no history exists", () => {
    const empty = deriveCorpusTriageView({
      corpus: makeCorpusOverview(),
      runs: [makeAutoRunState({ status: "idle" })],
      analysis: makeAnalysisOverview(),
    });
    expect(empty.isEmpty).toBe(true);
    expect(empty.hint).toContain("还没有粗筛记录");
    expect(empty.showResultButton).toBe(false);
    expect(empty.metrics).toEqual({ triaged: 0, highValue: 0, junk: 0, skip: 0, failed: 0 });

    const unknown = deriveCorpusTriageView(EMPTY_CORPUS_TRIAGE_SNAPSHOT);
    expect(unknown.statusKey).toBe("unknown");
    expect(unknown.statusLabel).toBe("状态暂不可用");
    expect(unknown.processedCount).toBeNull();
    expect(unknown.metrics).toBeNull();
    expect(unknown.isEmpty).toBe(false);
  });

  it("selects only the corpus_triage run and flags another active group truthfully", () => {
    const other = makeAutoRunState({ groupKind: "memory_consolidate", status: "stopping" });
    const selected = selectCorpusTriageRun([
      makeAutoRunState({ status: "idle" }),
      other,
    ]);
    expect(selected.corpusTriage?.groupKind).toBe("corpus_triage");
    expect(selected.otherActive.map((r) => r.groupKind)).toEqual(["memory_consolidate"]);

    const view = deriveCorpusTriageView({
      corpus: makeCorpusOverview(),
      runs: [makeAutoRunState({ status: "idle" }), other],
      analysis: makeAnalysisOverview(),
    });
    expect(view.otherActiveLabel).toBe("记忆整理与职能打磨");
    expect(view.isActive).toBe(true);
    expect(view.hint).toContain("其它分析任务");
  });
});
