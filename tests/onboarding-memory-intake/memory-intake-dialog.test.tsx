// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryIntakeDialog } from "../../src/client/onboarding/memory-intake/MemoryIntakeDialog.tsx";
import type { MiItem, MiRunStatus } from "../../src/client/onboarding/memory-intake/types.ts";
import { NavigatorProvider, type SfNavTarget } from "../../src/client/platform/navigator.ts";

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

function errorResponse(status: number, code: string, message: string): Response {
  return {
    ok: false,
    status,
    json: async () => ({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-30T00:00:00.000Z", durationMs: 1 } }),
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

function renderDialog(options: { onClose?: () => void; apiBase?: string } = {}): { targets: SfNavTarget[]; closed: () => number } {
  const targets: SfNavTarget[] = [];
  let closed = 0;
  const nav = {
    navigate: (target: SfNavTarget) => { targets.push(target); },
    onNavigate: () => () => {},
  };
  render(createElement(
    NavigatorProvider,
    { value: nav },
    createElement(MemoryIntakeDialog, {
      open: true,
      apiBase: options.apiBase ?? "/superfish/api/v3",
      pollIntervalMs: 20,
      onClose: () => { closed += 1; options.onClose?.(); },
    }),
  ));
  return { targets, closed: () => closed };
}

describe("MemoryIntakeDialog — pick, consent, zero work before click", () => {
  it("explains read-only / filters / model cost / sensitive handling, and sends no scan or model request before clicks", async () => {
    const calls: RecordedCall[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ url, method, body });
      if (url.includes("/runs/latest")) return okResponse(null);
      if (url.includes("/directory/pick")) return okResponse({ handle: "dir_opaque_1", name: "装修资料" });
      if (url.includes("/runs/start")) return okResponse(makeStatus({ runId: "mi_run_1", status: "running", stageLabel: "本地盘点完成，准备分类" }));
      if (url.includes("/runs/status")) {
        return okResponse(makeStatus({
          runId: "mi_run_1", status: "ready_for_confirm", stageLabel: "整理完成，等待确认写入知识库",
          progress: { total: 1, processed: 1, percent: 100 },
          counts: { totalFiles: 1, candidates: 1, ready: 1, added: 0, updated: 0, duplicate: 0, skipped: 0, failed: 0, summaryFailed: 0, memoriesCreated: 0 },
          items: [makeItem({ id: "sl_1", relPath: "article.md", title: "装修总则", summary: "完整文章要点", tags: ["装修资料"] })],
        }));
      }
      return okResponse(null);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { closed } = renderDialog();

    await waitFor(() => expect(calls.some((c) => c.url.includes("/runs/latest"))).toBe(true));
    // No scan, no model call, no run start before explicit clicks.
    expect(calls.filter((c) => c.method === "POST")).toEqual([]);

    const rules = screen.getByTestId("mi-rules").textContent ?? "";
    expect(rules).toContain("原文件不会被改动");
    expect(rules).toContain(".md .txt .csv .json .yml .yaml");
    expect(rules).toContain("512KB");
    expect(rules).toContain("5000");
    expect(rules).toContain("DSH 当前默认模型");
    expect(rules).toContain("模型额度");
    expect(rules).toContain("敏感");
    expect(screen.getByTestId("mi-intro-card").textContent).toContain("确认后才会写入");

    const startBtn = screen.getByTestId("mi-start") as HTMLButtonElement;
    expect(startBtn.disabled).toBe(true);
    fireEvent.click(startBtn);
    expect(calls.some((c) => c.url.includes("/runs/start"))).toBe(false);

    fireEvent.click(screen.getByTestId("mi-pick"));
    const picked = await screen.findByTestId("mi-picked");
    expect(picked.textContent).toContain("装修资料");
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/onboarding/phase1/memory/directory/pick"))).toBe(true);
    // Still no start: consent must be explicit.
    expect((screen.getByTestId("mi-start") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("mi-start"));
    expect(calls.some((c) => c.url.includes("/runs/start"))).toBe(false);
    expect(screen.getByTestId("mi-consent-hint").textContent).toContain("请先勾选");

    fireEvent.click(screen.getByTestId("mi-consent"));
    expect((screen.getByTestId("mi-start") as HTMLButtonElement).disabled).toBe(false);
    expect(calls.some((c) => c.url.includes("/preview"))).toBe(false);
    expect(calls.some((c) => c.url.includes("/runs/start"))).toBe(false);

    fireEvent.click(screen.getByTestId("mi-start"));
    await screen.findByTestId("mi-ready-card");
    const startCall = calls.find((c) => c.url.includes("/runs/start"));
    expect(startCall?.method).toBe("POST");
    expect(startCall?.body?.["directoryName"]).toBe("dir_opaque_1");
    expect(startCall?.body?.["allowAiAnalysis"]).toBe(true);
    expect(typeof startCall?.body?.["clientRequestId"]).toBe("string");
    expect(startCall?.body?.["path"]).toBeUndefined();
    // Ready card lists the item and marks the summary as AI generated with original as evidence.
    const readyText = screen.getByTestId("mi-ready-card").textContent ?? "";
    expect(readyText).toContain("待写入清单（1）");
    expect(readyText).toContain("AI 摘要（AI 生成，原文为事实依据）：完整文章要点");
    expect(readyText).toContain("可被 AI 分析");
    expect(closed()).toBe(0);
  });

  it("shows the explicit unavailable message from the picker and never renders a path input fallback", async () => {
    const calls: RecordedCall[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ url, method, body: undefined });
      if (url.includes("/runs/latest")) return okResponse(null);
      if (url.includes("/directory/pick")) return errorResponse(503, "DIRECTORY_PICKER_UNAVAILABLE", "当前环境没有可用的系统文件夹选择器，无法选择本地文件夹。");
      return okResponse(null);
    }));
    renderDialog();
    fireEvent.click(screen.getByTestId("mi-pick"));
    const alert = await screen.findByTestId("mi-alert");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("当前环境没有可用的系统文件夹选择器");
    // No raw-path input fallback exists.
    const inputs = document.querySelectorAll("input");
    expect(Array.from(inputs).every((el) => el.getAttribute("type") !== "text")).toBe(true);
    expect(document.querySelectorAll("input[type='text']").length).toBe(0);
  });
});

describe("MemoryIntakeDialog — progress, pause/resume, ready, results and navigation", () => {
  it("pauses/resumes with the server run, renders real counts, and navigates to vault-doc / memory / library-shelf", async () => {
    const calls: RecordedCall[] = [];
    const base = makeStatus({ runId: "mi_run_2", status: "running" });
    const paused = { ...base, status: "paused", stageLabel: "已暂停，继续会从断点接着整理" };
    const readyStatus = makeStatus({
      runId: "mi_run_2", status: "ready_for_confirm", stageLabel: "整理完成，等待确认写入知识库",
      progress: { total: 1, processed: 1, percent: 100 },
      counts: { totalFiles: 2, candidates: 1, ready: 1, added: 0, updated: 0, duplicate: 1, skipped: 3, failed: 0, summaryFailed: 0, memoriesCreated: 0 },
      items: [makeItem({ id: "sl_1", relPath: "article.md", title: "装修总则", summary: "完整文章摘要", tags: ["装修资料"], state: "done", processed: true, outcome: "ready" })],
      skipped: [
        { relPath: "sub/copy.md", category: "duplicate", reason: "与 article.md 内容相同，已去重", duplicateOf: "article.md" },
        { relPath: "misc.txt", category: "sensitive", reason: "检测到密钥或敏感信息，已跳过，未送入模型、未入库" },
      ],
      skipSummary: [{ category: "duplicate", count: 1, label: "重复内容" }, { category: "sensitive", count: 1, label: "含敏感信息" }],
    });
    const completedStatus = makeStatus({
      runId: "mi_run_2", status: "completed", stageLabel: "已完成：1 篇资料已写入知识库，1 条记忆已生成", resultOk: true,
      progress: { total: 1, processed: 1, percent: 100 },
      counts: { totalFiles: 2, candidates: 1, ready: 0, added: 1, updated: 0, duplicate: 1, skipped: 3, failed: 0, summaryFailed: 0, memoriesCreated: 1 },
      items: [makeItem({
        id: "sl_1", relPath: "article.md", title: "装修总则", summary: "完整文章摘要", tags: ["装修资料", "AI标签"],
        state: "done", processed: true, outcome: "committed", docId: "doc_1", docVersion: 1, memoryEntryId: "mem_1",
      })],
      skipped: [{ relPath: "misc.txt", category: "sensitive", reason: "检测到密钥或敏感信息，已跳过，未送入模型、未入库" }],
      skipSummary: [{ category: "sensitive", count: 1, label: "含敏感信息" }],
      graph: {
        tagCount: 2, tags: ["装修资料", "AI标签"], docLinkCount: 1,
        docLinks: [{ fromDocId: "doc_1", fromTitle: "装修总则", toDocId: "doc_2", toTitle: "另一篇" }],
        memoryLinkCount: 1,
        provenance: [{ relPath: "article.md", title: "装修总则", docId: "doc_1", contentSha256: "abc123", aiVisible: true, tags: ["装修资料"], linkedTitles: ["另一篇"] }],
        uncertainRelations: [{ relPath: "article.md", target: "可能的关联（AI 推断，未写入图谱）" }],
        analyzedDocCount: 0,
      },
      analysis: { batchId: "batch_1", status: "running", processedCount: 0, note: "已启动知识库分析（后台生成分类与摘要）" },
      rollback: { available: true, rolledBackDocs: 0, skippedDocs: 0, retainedMemoryEntryIds: [], message: null },
    });

    let pauseCount = 0;
    let resumeCount = 0;
    let confirmCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ url, method, body });
      if (url.includes("/runs/latest")) return okResponse(null);
      if (url.includes("/directory/pick")) return okResponse({ handle: "dir_opaque_1", name: "装修资料" });
      if (url.includes("/runs/start")) return okResponse(makeStatus({ runId: "mi_run_2", status: "running", stageLabel: "本地盘点完成，准备分类" }));
      if (url.includes("/runs/pause")) { pauseCount += 1; return okResponse(paused); }
      if (url.includes("/runs/resume")) { resumeCount += 1; return okResponse(makeStatus({ runId: "mi_run_2", status: "running" })); }
      if (url.includes("/runs/status")) {
        if (pauseCount > 0 && resumeCount === 0) return okResponse(paused);
        if (resumeCount > 0) return okResponse(readyStatus);
        return okResponse(makeStatus({ runId: "mi_run_2", status: "running", progress: { total: 1, processed: 0, percent: 0 } }));
      }
      if (url.includes("/runs/confirm")) { confirmCount += 1; return okResponse(completedStatus); }
      return okResponse(null);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { targets } = renderDialog();

    fireEvent.click(screen.getByTestId("mi-pick"));
    await screen.findByTestId("mi-picked");
    fireEvent.click(screen.getByTestId("mi-consent"));
    fireEvent.click(screen.getByTestId("mi-start"));
    await screen.findByTestId("mi-progress-card");
    expect(screen.getByTestId("mi-metrics").textContent).toContain("待整理 1");

    fireEvent.click(screen.getByTestId("mi-pause"));
    await screen.findByTestId("mi-resume");
    expect(calls.some((c) => c.url.endsWith("/runs/pause") && c.body?.["runId"] === "mi_run_2")).toBe(true);
    expect(await screen.findByTestId("mi-stage")).toBeTruthy();
    expect(screen.getAllByTestId("mi-stage")[0]!.textContent).toContain("已暂停");

    fireEvent.click(screen.getByTestId("mi-resume"));
    await screen.findByTestId("mi-ready-card");
    expect(calls.some((c) => c.url.endsWith("/runs/resume") && c.body?.["runId"] === "mi_run_2")).toBe(true);
    const readyText = screen.getByTestId("mi-ready-card").textContent ?? "";
    expect(readyText).toContain("待写入清单（1）");
    expect(readyText).toContain("重复 1 项");
    expect(readyText).toContain("跳过 3 项");
    expect(screen.getByTestId("mi-skipped").textContent).toContain("检测到密钥或敏感信息");

    fireEvent.click(screen.getByTestId("mi-confirm"));
    await screen.findByTestId("mi-results");
    expect(confirmCount).toBe(1);
    expect(calls.some((c) => c.url.endsWith("/runs/confirm") && c.body?.["runId"] === "mi_run_2")).toBe(true);
    const counts = screen.getByTestId("mi-result-counts").textContent ?? "";
    expect(counts).toContain("新增 1 篇");
    expect(counts).toContain("更新 0 篇");
    expect(counts).toContain("新建记忆 1 条");
    expect(counts).toContain("跳过 3 项");
    expect(counts).toContain("重复 1 项");
    expect(counts).toContain("失败 0 项");
    const graphText = screen.getByTestId("mi-graph").textContent ?? "";
    expect(screen.getByTestId("mi-graph-stats").textContent).toContain("主题标签 2 个");
    expect(screen.getByTestId("mi-graph-stats").textContent).toContain("文档链接 1 条");
    expect(screen.getByTestId("mi-graph-stats").textContent).toContain("记忆关联 1 条");
    expect(screen.getByTestId("mi-graph-stats").textContent).toContain("已由知识库分析 0 篇");
    expect(graphText).toContain("不确定关系（仅建议，未写入图谱）");
    expect(screen.getByTestId("mi-analysis-note").textContent).toContain("已启动知识库分析");
    expect(screen.getByTestId("mi-analysis-note").textContent).toContain("后台分析中");

    // Real navigation targets only: vault-doc docId, memory entryId, library-shelf segment.
    fireEvent.click(screen.getByTestId("mi-open-doc-sl_1"));
    expect(targets).toContainEqual({ type: "vault-doc", docId: "doc_1" });
    fireEvent.click(screen.getByTestId("mi-open-memory-sl_1"));
    expect(targets).toContainEqual({ type: "memory", entryId: "mem_1" });
    fireEvent.click(screen.getByTestId("mi-open-docs"));
    expect(targets).toContainEqual({ type: "library-shelf", segment: "docs" });
    fireEvent.click(screen.getByTestId("mi-open-memories"));
    expect(targets).toContainEqual({ type: "library-shelf", segment: "memories" });
    // No fabricated graph deep-link target exists in the navigator union.
    expect(targets.every((t) => t.type === "vault-doc" || t.type === "memory" || t.type === "library-shelf")).toBe(true);
  });

  it("renders partial failure, retries unfinished items, and shows verified-owner rollback errors inline", async () => {
    const calls: RecordedCall[] = [];
    const partial = makeStatus({
      runId: "mi_run_3", status: "ready_for_confirm", stageLabel: "部分完成：已写入 1 篇，1 项未完成，可重试",
      progress: { total: 2, processed: 2, percent: 100 },
      counts: { totalFiles: 2, candidates: 2, ready: 0, added: 1, updated: 0, duplicate: 0, skipped: 0, failed: 1, summaryFailed: 0, memoriesCreated: 1 },
      items: [
        makeItem({ id: "sl_1", relPath: "a.md", title: "第一篇", summary: "摘要一", outcome: "committed", docId: "doc_a", docVersion: 1, memoryEntryId: "mem_a" }),
        makeItem({ id: "sl_2", relPath: "b.md", title: "第二篇", summaryStatus: "failed", summary: "", summaryError: "模型调用超时", outcome: "failed", processed: true, commitError: "文件在整理后已变化，请重新开始整理" }),
      ],
      rollback: { available: true, rolledBackDocs: 0, skippedDocs: 0, retainedMemoryEntryIds: [], message: null },
    });
    const completed = makeStatus({
      runId: "mi_run_3", status: "completed", stageLabel: "已完成：2 篇资料已写入知识库，2 条记忆已生成", resultOk: true,
      progress: { total: 2, processed: 2, percent: 100 },
      counts: { totalFiles: 2, candidates: 2, ready: 0, added: 2, updated: 0, duplicate: 0, skipped: 0, failed: 0, summaryFailed: 1, memoriesCreated: 2 },
      items: [
        makeItem({ id: "sl_1", relPath: "a.md", title: "第一篇", summary: "摘要一", outcome: "committed", docId: "doc_a", docVersion: 1, memoryEntryId: "mem_a" }),
        makeItem({ id: "sl_2", relPath: "b.md", title: "第二篇", summaryStatus: "failed", summary: "", summaryError: "模型调用超时", outcome: "committed", docId: "doc_b", docVersion: 1 }),
      ],
      rollback: { available: true, rolledBackDocs: 0, skippedDocs: 0, retainedMemoryEntryIds: [], message: null },
    });
    let confirmCount = 0;
    let rollbackCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ url, method, body });
      if (url.includes("/runs/latest")) return okResponse(null);
      if (url.includes("/directory/pick")) return okResponse({ handle: "dir_opaque_1", name: "装修资料" });
      if (url.includes("/runs/start")) return okResponse(partial);
      if (url.includes("/runs/status")) return okResponse(partial);
      if (url.includes("/runs/confirm")) { confirmCount += 1; return okResponse(completed); }
      if (url.includes("/runs/rollback")) {
        rollbackCount += 1;
        return errorResponse(403, "VERIFIED_OWNER_REQUIRED", "撤回需要当前本人登录确认。");
      }
      return okResponse(null);
    }));
    renderDialog();
    fireEvent.click(screen.getByTestId("mi-pick"));
    await screen.findByTestId("mi-picked");
    fireEvent.click(screen.getByTestId("mi-consent"));
    fireEvent.click(screen.getByTestId("mi-start"));
    await screen.findByTestId("mi-ready-card");

    // Model-failure note is shown honestly; no fabricated summary is rendered for the failed item.
    const readyText = screen.getByTestId("mi-ready-card").textContent ?? "";
    expect(readyText).toContain("摘要生成失败：模型调用超时");
    expect(readyText).toContain("不会生成替代摘要，原文完整保留");
    expect(readyText).not.toContain("资料摘要：");

    // Partial results are visible immediately, with a retry action that reuses receipts server-side.
    const resultsText = screen.getByTestId("mi-results").textContent ?? "";
    expect(resultsText).toContain("部分写入完成");
    expect(screen.getByTestId("mi-failed-list").textContent).toContain("文件在整理后已变化");
    expect(screen.getByTestId("mi-confirm").textContent).toContain("重试未完成项（1）");
    fireEvent.click(screen.getByTestId("mi-confirm"));
    await waitFor(() => expect(confirmCount).toBe(1));
    await waitFor(() => expect(screen.getByTestId("mi-results").textContent).toContain("写入结果"));
    const doneText = screen.getByTestId("mi-results").textContent ?? "";
    expect(doneText).toContain("新增 2 篇");
    expect(doneText).toContain("失败 0 项");
    expect(doneText).toContain("摘要生成失败：模型调用超时；原文完整保留。");
    // Second failed item has no memory entry button (no fake memory from a failed summary).
    expect(screen.queryByTestId("mi-open-memory-sl_2")).toBeNull();

    // Rollback needs confirmed=true and surfaces verified-owner failures inline with role=alert.
    fireEvent.click(screen.getByTestId("mi-rollback"));
    fireEvent.click(screen.getByTestId("mi-rollback-confirm"));
    const alert = await screen.findByTestId("mi-alert");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("撤回需要当前本人登录确认");
    expect(rollbackCount).toBe(1);
    const rollbackCall = calls.find((c) => c.url.endsWith("/runs/rollback"));
    expect(rollbackCall?.body?.["confirmed"]).toBe(true);
    expect(rollbackCall?.body?.["runId"]).toBe("mi_run_3");
  });

  it("shows a real empty state when there is nothing new to write", async () => {
    const emptyReady = makeStatus({
      runId: "mi_run_4", status: "ready_for_confirm", stageLabel: "整理完成，等待确认写入知识库",
      progress: { total: 1, processed: 1, percent: 100 },
      counts: { totalFiles: 4, candidates: 1, ready: 0, added: 0, updated: 0, duplicate: 1, skipped: 2, failed: 0, summaryFailed: 0, memoriesCreated: 0 },
      items: [],
      skipped: [{ relPath: "a.md", category: "duplicate", reason: "与上次已入库内容相同，未重复导入", duplicateOf: "a.md" }],
      skipSummary: [{ category: "duplicate", count: 1, label: "重复内容" }],
    });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/runs/latest")) return okResponse(emptyReady);
      return okResponse(null);
    }));
    renderDialog();
    const empty = await screen.findByTestId("mi-empty-ready");
    expect(empty.textContent).toContain("这次没有需要写入的新内容");
    expect(screen.getByTestId("mi-confirm").textContent).toBe("完成");
    expect(screen.getByTestId("mi-ready-counts").textContent).toContain("重复 1 项");
  });
});

describe("MemoryIntakeDialog — copy and typography rules", () => {
  it("uses only theme variables, keeps every font-size >= 15px, avoids forbidden copy, and honors reduced motion", () => {
    const source = readFileSync(join(process.cwd(), "src", "client", "onboarding", "memory-intake", "MemoryIntakeDialog.tsx"), "utf8");
    expect(source).not.toMatch(/您|工作线|color-mix\(/);
    expect(source).toContain("@media (prefers-reduced-motion:reduce)");
    vi.stubGlobal("fetch", vi.fn(async () => okResponse(null)));
    renderDialog();
    const styleText = Array.from(document.querySelectorAll("style")).map((el) => el.textContent ?? "").join("\n");
    expect(styleText).toContain(".mi-panel");
    const all = Array.from(document.querySelectorAll("style")).filter((el) => (el.textContent ?? "").includes(".mi-root"));
    expect(all.length).toBeGreaterThan(0);
    const css = all.map((el) => el.textContent ?? "").join("\n");
    expect(css).not.toContain("color-mix(");
    const sizes = Array.from(css.matchAll(/font-size:\s*([0-9.]+)px/g)).map((m) => Number(m[1]));
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) expect(size).toBeGreaterThanOrEqual(15);
  });
});
