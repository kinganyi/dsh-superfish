// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryIntakeDialog } from "../../src/client/onboarding/memory-intake/MemoryIntakeDialog.tsx";
import type { MiRunStatus } from "../../src/client/onboarding/memory-intake/types.ts";
import { NavigatorProvider } from "../../src/client/platform/navigator.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function okResponse(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, data, error: null }),
  } as unknown as Response;
}

function rolledBackStatus(available: boolean): MiRunStatus {
  return {
    runId: "mi_rollback_resume",
    status: "rolled_back",
    directoryName: "dir_opaque_1",
    folderLabel: "装修资料",
    allowAiAnalysis: true,
    modelLabel: "dsh-official/test-model",
    modelAvailable: true,
    directoryValid: true,
    createdAt: "2026-12-30T00:00:00.000Z",
    updatedAt: "2026-12-30T00:00:00.000Z",
    stageLabel: "已撤回 2 篇，1 篇未撤回",
    progress: { total: 3, processed: 3, percent: 100 },
    counts: { totalFiles: 3, candidates: 3, ready: 0, added: 3, updated: 0, duplicate: 0, skipped: 0, failed: 0, summaryFailed: 0, memoriesCreated: 3 },
    items: [],
    skipped: [],
    skipSummary: [],
    graph: { tagCount: 0, tags: [], docLinkCount: 0, docLinks: [], memoryLinkCount: 0, provenance: [], uncertainRelations: [], analyzedDocCount: 0 },
    analysis: { batchId: null, status: null, processedCount: null, note: null },
    rollback: { available, rolledBackDocs: 2, skippedDocs: available ? 1 : 0, retainedMemoryEntryIds: [], message: "已撤回 2 篇，1 篇未撤回" },
    resultOk: true,
    errors: [],
  };
}

function renderDialog(): void {
  const nav = { navigate: () => {}, onNavigate: () => () => {} };
  render(createElement(
    NavigatorProvider,
    { value: nav },
    createElement(MemoryIntakeDialog, { open: true, onClose: () => {}, pollIntervalMs: 60000 }),
  ));
}

describe("P2-9 rolled_back keeps a real resume-rollback path only while documents remain", () => {
  it("shows truthful partial-rollback labels and POSTs confirmed rollback without re-confirming writes", async () => {
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = String(init?.method ?? "GET").toUpperCase();
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({ url, method, ...(body ? { body } : {}) });
      if (url.includes("/runs/latest")) return okResponse(rolledBackStatus(true));
      if (url.includes("/runs/rollback")) return okResponse(rolledBackStatus(false));
      return okResponse(null);
    }));
    renderDialog();

    await screen.findByTestId("mi-results");
    expect(screen.getByTestId("mi-result-chip").textContent).toBe("已撤回");
    const results = screen.getByTestId("mi-results");
    expect(results.querySelector(".mi-step-title")?.textContent).toBe("已撤回 2 篇，1 篇未撤回");
    expect(results.textContent).toContain("已撤回 2 篇，1 篇未撤回");
    expect(screen.queryByTestId("mi-rollback-resume")).not.toBeNull();
    fireEvent.click(screen.getByTestId("mi-rollback-resume"));
    fireEvent.click(screen.getByTestId("mi-rollback-confirm"));

    await waitFor(() => expect(calls.some((call) => call.url.includes("/runs/rollback") && call.method === "POST")).toBe(true));
    const rollback = calls.find((call) => call.url.includes("/runs/rollback"));
    expect(rollback?.body).toMatchObject({ runId: "mi_rollback_resume", confirmed: true });
    expect(calls.some((call) => call.url.includes("/runs/confirm"))).toBe(false);
  });

  it("hides the rollback card when the server says no committed documents remain", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okResponse(rolledBackStatus(false))));
    renderDialog();
    await screen.findByTestId("mi-results");
    expect(screen.queryByTestId("mi-rollback-card")).toBeNull();
    expect(screen.queryByTestId("mi-rollback-resume")).toBeNull();
  });
});
