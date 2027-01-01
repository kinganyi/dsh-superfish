// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryIntakeDialog } from "../../src/client/onboarding/memory-intake/MemoryIntakeDialog.tsx";
import type { MiItem, MiRunStatus } from "../../src/client/onboarding/memory-intake/types.ts";
import { NavigatorProvider } from "../../src/client/platform/navigator.ts";

afterEach(() => {
  cleanup();
  try { vi.unstubAllGlobals(); } catch { /* ignore */ }
});

function okResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ ok: true, data, error: null, meta: { ts: "2026-12-30T00:00:00.000Z", durationMs: 1 } }),
  } as unknown as Response;
}

function makeItem(overrides: Partial<MiItem> & { id: string; relPath: string }): MiItem {
  return {
    title: "资料标题",
    kind: "article",
    contentSha256: "a".repeat(64),
    sizeBytes: 100,
    state: "done",
    processed: true,
    outcome: "ready",
    updated: false,
    needsUpdate: false,
    aiVisible: true,
    summary: "",
    summaryStatus: "ai",
    tags: [],
    evidenceLinks: [],
    uncertainRelations: [],
    ...overrides,
  };
}

function makeStatus(overrides: Partial<MiRunStatus> & { runId: string; status: string }): MiRunStatus {
  return {
    directoryName: "dir_opaque_1",
    folderLabel: "装修资料",
    allowAiAnalysis: true,
    modelLabel: "dsh-official/test-model",
    modelAvailable: true,
    directoryValid: true,
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
    stageLabel: "整理中",
    progress: { total: 1, processed: 0, percent: 0 },
    counts: {
      totalFiles: 1, candidates: 1, ready: 0, added: 0, updated: 0, duplicate: 0, skipped: 0, failed: 0, summaryFailed: 0, memoriesCreated: 0,
    },
    items: [],
    skipped: [],
    skipSummary: [],
    graph: { tagCount: 0, tags: [], docLinkCount: 0, docLinks: [], memoryLinkCount: 0, provenance: [], uncertainRelations: [], analyzedDocCount: 0 },
    analysis: { batchId: null, status: null, processedCount: null, note: null },
    rollback: { available: false, rolledBackDocs: 0, skippedDocs: 0, retainedMemoryEntryIds: [], message: null },
    resultOk: false,
    errors: [],
    ...overrides,
  };
}

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly body: Record<string, unknown> | undefined;
}

function renderDialog(options: { pollIntervalMs?: number } = {}) {
  const nav = { navigate: () => {}, onNavigate: () => () => {} };
  return render(createElement(
    NavigatorProvider,
    { value: nav },
    createElement(MemoryIntakeDialog, {
      open: true,
      apiBase: "/superfish/api/v3",
      pollIntervalMs: options.pollIntervalMs ?? 20,
      onClose: () => {},
    }),
  ));
}

describe("P2-5 stable clientRequestId per picked handle across retries", () => {
  it("reuses the same clientRequestId when retrying after a network failure, and resets after picking another folder", async () => {
    const calls: RecordedCall[] = [];
    let pickCount = 0;
    let startCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ url, method, body });
      if (url.includes("/runs/latest")) return okResponse(null);
      if (url.includes("/directory/pick")) {
        pickCount += 1;
        return okResponse(pickCount === 1
          ? { handle: "dir_a", name: "资料夹甲" }
          : { handle: "dir_b", name: "资料夹乙" });
      }
      if (url.includes("/runs/start")) {
        startCount += 1;
        if (startCount <= 3) throw new TypeError("network down");
        return okResponse(makeStatus({
          runId: "mi_ok_1",
          status: "running",
          directoryName: "dir_b",
          folderLabel: "资料夹乙",
          stageLabel: "本地盘点完成，准备分类",
        }));
      }
      return okResponse(null);
    }));
    renderDialog();

    // Pick folder A, consent, start -> network failure.
    fireEvent.click(screen.getByTestId("mi-pick"));
    await screen.findByTestId("mi-picked");
    expect(screen.getByTestId("mi-picked").textContent).toContain("资料夹甲");
    fireEvent.click(screen.getByTestId("mi-consent"));
    fireEvent.click(screen.getByTestId("mi-start"));
    await waitFor(() => expect(startCount).toBe(1));
    await screen.findByTestId("mi-alert");
    await waitFor(() => expect((screen.getByTestId("mi-start") as HTMLButtonElement).disabled).toBe(false));

    // Retry the same folder -> same clientRequestId.
    fireEvent.click(screen.getByTestId("mi-start"));
    await waitFor(() => expect(startCount).toBe(2));
    await screen.findByTestId("mi-alert");
    await waitFor(() => expect((screen.getByTestId("mi-start") as HTMLButtonElement).disabled).toBe(false));

    // Pick another folder -> a fresh clientRequestId is generated for it, and reused on retry.
    fireEvent.click(screen.getByTestId("mi-pick"));
    await waitFor(() => expect(screen.getByTestId("mi-picked").textContent).toContain("资料夹乙"));
    fireEvent.click(screen.getByTestId("mi-consent"));
    fireEvent.click(screen.getByTestId("mi-start"));
    await waitFor(() => expect(startCount).toBe(3));
    await screen.findByTestId("mi-alert");
    await waitFor(() => expect((screen.getByTestId("mi-start") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("mi-start"));
    await waitFor(() => expect(startCount).toBe(4));
    await screen.findByTestId("mi-progress-card");

    const startCalls = calls.filter((c) => c.url.includes("/runs/start"));
    expect(startCalls).toHaveLength(4);
    const ids = startCalls.map((c) => String(c.body?.["clientRequestId"] ?? ""));
    expect(ids.every((id) => id.length > 0)).toBe(true);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(ids[3]).toBe(ids[2]);
    expect(startCalls[0]!.body?.["directoryName"]).toBe("dir_a");
    expect(startCalls[1]!.body?.["directoryName"]).toBe("dir_a");
    expect(startCalls[2]!.body?.["directoryName"]).toBe("dir_b");
    expect(startCalls[3]!.body?.["directoryName"]).toBe("dir_b");
  });
});

describe("P2-3 controlled open restore merges the server's latest status", () => {
  it("replaces stale local status on reopen (same run advanced) and adopts a more relevant newer run without clobbering a fresh pick", async () => {
    let latest: MiRunStatus | null = makeStatus({
      runId: "mi_run_1",
      status: "running",
      folderLabel: "资料夹一",
      stageLabel: "正在分类第 1 篇",
      progress: { total: 1, processed: 0, percent: 0 },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/runs/latest")) return okResponse(latest);
      return okResponse(null);
    }));
    const nav = { navigate: () => {}, onNavigate: () => () => {} };
    const element = (open: boolean) => createElement(
      NavigatorProvider,
      { value: nav },
      createElement(MemoryIntakeDialog, { open, apiBase: "/superfish/api", pollIntervalMs: 60000, onClose: () => {} }),
    );
    const { rerender } = render(element(true));
    await screen.findByTestId("mi-progress-card");
    await waitFor(() => expect(screen.getByTestId("mi-stage").textContent).toContain("正在分类第 1 篇"));

    // Server advanced the SAME run while the dialog was closed: reopening must replace the
    // stale running view with the ready_for_confirm status (not keep the old state).
    latest = makeStatus({
      runId: "mi_run_1",
      status: "ready_for_confirm",
      folderLabel: "资料夹一",
      stageLabel: "整理完成，等待确认写入知识库",
      progress: { total: 1, processed: 1, percent: 100 },
      counts: { totalFiles: 1, candidates: 1, ready: 1, added: 0, updated: 0, duplicate: 0, skipped: 0, failed: 0, summaryFailed: 0, memoriesCreated: 0 },
      items: [makeItem({ id: "sl_1", relPath: "article.md", title: "装修总则", needsUpdate: false })],
    });
    rerender(element(false));
    rerender(element(true));
    await screen.findByTestId("mi-ready-card");
    await waitFor(() => expect(screen.getByTestId("mi-run-stage").textContent).toContain("整理完成，等待确认写入知识库"));
    expect(screen.getByTestId("mi-ready-counts").textContent).toContain("将新增 1 篇");
    expect(screen.queryByTestId("mi-progress-card")).toBeNull();

    // A newer, more relevant run becomes the server's latest: reopening adopts it and its folder.
    latest = makeStatus({
      runId: "mi_run_2",
      status: "ready_for_confirm",
      folderLabel: "第二个资料夹",
      stageLabel: "第二个文件夹整理完成",
      progress: { total: 1, processed: 1, percent: 100 },
      counts: { totalFiles: 1, candidates: 1, ready: 1, added: 0, updated: 0, duplicate: 0, skipped: 0, failed: 0, summaryFailed: 0, memoriesCreated: 0 },
      items: [makeItem({ id: "sl_9", relPath: "second.md", title: "第二篇资料", needsUpdate: false })],
    });
    rerender(element(false));
    rerender(element(true));
    await waitFor(() => expect(screen.getByTestId("mi-run-head").textContent).toContain("第二个资料夹"));
    expect(screen.getByTestId("mi-ready-card").textContent).toContain("第二篇资料");
    expect(screen.getByTestId("mi-run-stage").textContent).toContain("第二个文件夹整理完成");
  });

  it("does not overwrite a freshly picked folder with an unrelated older run returning late", async () => {
    let resolveLatest: (value: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/runs/latest")) return new Promise<Response>((resolve) => { resolveLatest = resolve; });
      if (url.includes("/directory/pick")) return okResponse({ handle: "dir_fresh", name: "新选文件夹" });
      return okResponse(null);
    }));
    renderDialog();
    fireEvent.click(screen.getByTestId("mi-pick"));
    await screen.findByTestId("mi-picked");
    expect(screen.getByTestId("mi-picked").textContent).toContain("新选文件夹");
    resolveLatest(okResponse(makeStatus({
      runId: "mi_old",
      status: "completed",
      directoryName: "dir_old",
      folderLabel: "旧资料夹",
      resultOk: true,
    })));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.getByTestId("mi-picked").textContent).toContain("新选文件夹");
    expect(screen.queryByTestId("mi-results")).toBeNull();
    expect(screen.getByTestId("mi-start")).toBeTruthy();
  });
});

describe("P2-8 confirm view plan counts match pending write items", () => {
  it("shows real planned add/update counts for the first ready_for_confirm view", async () => {
    const ready = makeStatus({
      runId: "mi_plan_1",
      status: "ready_for_confirm",
      stageLabel: "整理完成，等待确认写入知识库",
      progress: { total: 3, processed: 3, percent: 100 },
      counts: { totalFiles: 3, candidates: 3, ready: 3, added: 0, updated: 0, duplicate: 0, skipped: 0, failed: 0, summaryFailed: 0, memoriesCreated: 0 },
      items: [
        makeItem({ id: "sl_1", relPath: "a.md", title: "新增一", needsUpdate: false }),
        makeItem({ id: "sl_2", relPath: "b.md", title: "新增二", needsUpdate: false }),
        makeItem({ id: "sl_3", relPath: "c.md", title: "更新一", needsUpdate: true }),
      ],
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/runs/latest")) return okResponse(ready);
      return okResponse(null);
    }));
    renderDialog();
    await screen.findByTestId("mi-ready-card");
    const countsText = screen.getByTestId("mi-ready-counts").textContent ?? "";
    expect(countsText).toContain("将新增 2 篇");
    expect(countsText).toContain("将更新 1 篇");
    expect(countsText).not.toContain("将新增 0 篇");
    expect(screen.getByTestId("mi-confirm").textContent).toBe("确认写入知识库（3 项）");
  });

  it("keeps already committed items out of the planned counts and shows them as already written", async () => {
    const partial = makeStatus({
      runId: "mi_plan_2",
      status: "ready_for_confirm",
      stageLabel: "部分完成：已写入 2 篇，3 项未完成，可重试",
      progress: { total: 5, processed: 5, percent: 100 },
      counts: { totalFiles: 5, candidates: 5, ready: 2, added: 1, updated: 1, duplicate: 0, skipped: 0, failed: 1, summaryFailed: 0, memoriesCreated: 2 },
      items: [
        makeItem({ id: "sl_1", relPath: "a.md", title: "已写入一", outcome: "committed", docId: "doc_a", docVersion: 1, memoryEntryId: "mem_a", needsUpdate: false }),
        makeItem({ id: "sl_2", relPath: "b.md", title: "已更新一", outcome: "updated", updated: true, docId: "doc_b", docVersion: 2, memoryEntryId: "mem_b", needsUpdate: true }),
        makeItem({ id: "sl_3", relPath: "c.md", title: "待新增", outcome: "ready", needsUpdate: false }),
        makeItem({ id: "sl_4", relPath: "d.md", title: "待更新", outcome: "ready", needsUpdate: true }),
        makeItem({ id: "sl_5", relPath: "e.md", title: "失败项", outcome: "failed", processed: true, commitError: "文件在整理后已变化，请重新开始整理" }),
      ],
      rollback: { available: true, rolledBackDocs: 0, skippedDocs: 0, retainedMemoryEntryIds: [], message: null },
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/runs/latest")) return okResponse(partial);
      return okResponse(null);
    }));
    renderDialog();
    await screen.findByTestId("mi-ready-card");
    const countsText = screen.getByTestId("mi-ready-counts").textContent ?? "";
    expect(countsText).toContain("将新增 1 篇");
    expect(countsText).toContain("将更新 1 篇");
    expect(countsText).toContain("已写入 2 篇");
    expect(screen.getByTestId("mi-confirm").textContent).toBe("重试未完成项（3）");
  });
});
