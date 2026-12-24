// @vitest-environment jsdom
/**
 * Gate-Sample preview workbench smoke (jsdom): default tab is 她 · 主页, four nav tabs
 * really switch, the forward dialog opens on its button, the preview feedback card is
 * wired to /superfish/api/v3/preview-feedback.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SamplePreviewWorkbench } from "../src/client/sample-preview/SamplePreviewWorkbench.tsx";
import {
  SAMPLE2_DEFAULT_CONTEXT_CARD,
  SAMPLE2_DEFAULT_RUNTIME_OPTIONS,
  SAMPLE2_DEFAULT_STEERING_DATA,
} from "../src/client/surface-dsh/sample2-defaults.ts";

function jsonResponse(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, data, error: null }),
    text: async () => JSON.stringify({ ok: true, data, error: null }),
  } as unknown as Response;
}

function installFetch() {
  const calls: string[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/preview-feedback")) {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, string>;
        return jsonResponse({ saved: true, feedback: { [body.choiceKey]: body.optionValue } });
      }
      return jsonResponse({});
    }
    if (url.includes("/home/inbox")) return jsonResponse({ items: [] });
    if (url.includes("/context-card")) return jsonResponse(SAMPLE2_DEFAULT_CONTEXT_CARD);
    if (url.includes("/steering-panel")) return jsonResponse(SAMPLE2_DEFAULT_STEERING_DATA);
    if (url.includes("/runtime-options")) return jsonResponse({ options: SAMPLE2_DEFAULT_RUNTIME_OPTIONS });
    if (url.includes("/home/overview")) {
      return jsonResponse({
        personaVersion: "v3",
        onlineLabel: "在线",
        capabilitySummary: { mounted: 3, needConfirm: 1 },
        bodies: [],
        greeting: "我是超级肥鱼。今天想先看成果，还是跟我聊聊？",
        inboxCounts: { artifact: 0, grant: 0, memory: 0, question: 0 },
        pinnedProjects: [],
        portraitAssetMap: {},
      });
    }
    if (url.includes("/project-overview")) {
      return jsonResponse({
        projectKey: "proj_yanwen_ep3",
        title: "言纹 · 第 3 集交付",
        goalText: "做出一部让观众追下去的东方奇幻短剧",
        progressText: "4 / 11 项关键成果已验收（36%）",
        progressHint: "项目不以 100% 为必须终点",
        pendingCount: 0,
        streams: [],
        pendingItems: [],
        shelfItems: [],
        removedCount: 0,
      });
    }
    return jsonResponse({});
  });
  vi.stubGlobal("fetch", mock);
  return { mock, calls };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Gate-Sample SamplePreviewWorkbench", () => {
  it("defaults to the home tab and shows the preview chrome", () => {
    installFetch();
    render(createElement(SamplePreviewWorkbench));
    expect(screen.getByTestId("sample-preview-workbench")).toBeTruthy();
    expect(screen.getByText("超级肥鱼 · 潮汐来信")).toBeTruthy();
    expect(screen.getByText("3.0 样板预览 · 隔离合成数据")).toBeTruthy();
    expect(screen.getByText("立绘与插图初稿预览（未定稿）")).toBeTruthy();
    expect(screen.getByTestId("workbench-tab-home").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("preview-panel-home")).toBeTruthy();
    expect(screen.getByTestId("home-hero-bg").getAttribute("src")).toBe("/superfish/api/v3/preview-assets/m3-home-bg.png");
    expect(screen.getByTestId("home-hero-portrait-overlay")).toBeTruthy();
  });

  it("switches tabs with real buttons", async () => {
    installFetch();
    render(createElement(SamplePreviewWorkbench));
    fireEvent.click(screen.getByTestId("workbench-tab-results"));
    expect(screen.getByTestId("preview-panel-results")).toBeTruthy();
    expect(screen.getByTestId("sample1-preset-strip")).toBeTruthy();
    expect(screen.getByTestId("sample1-preset-cinema")).toBeTruthy();
    fireEvent.click(screen.getByTestId("workbench-tab-steering"));
    expect(screen.getByTestId("preview-panel-steering")).toBeTruthy();
    expect(screen.getByTestId("ds-right-rail-sim")).toBeTruthy();
    fireEvent.click(screen.getByTestId("workbench-tab-onboarding"));
    await waitFor(() => expect(screen.getByTestId("preview-panel-onboarding")).toBeTruthy());
    expect(screen.getByTestId("art-feedback-card")).toBeTruthy();
  });

  it("opens the real ForwardDialog from the forward demo bench button", async () => {
    installFetch();
    render(createElement(SamplePreviewWorkbench));
    fireEvent.click(screen.getByTestId("workbench-tab-steering"));
    fireEvent.click(screen.getByTestId("open-forward-default"));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
  });

  it("preview feedback buttons POST the choice to /superfish/api/v3/preview-feedback", async () => {
    const { calls } = installFetch();
    render(createElement(SamplePreviewWorkbench));
    fireEvent.click(screen.getByTestId("workbench-tab-onboarding"));
    await waitFor(() => expect(screen.getByTestId("feedback-portrait-calm")).toBeTruthy());
    fireEvent.click(screen.getByTestId("feedback-portrait-calm"));
    await waitFor(() => expect(calls.some((c) => c.includes("/preview-feedback"))).toBe(true));
    await waitFor(() => expect(screen.getByTestId("feedback-portrait-calm").getAttribute("aria-pressed")).toBe("true"));
  });
});
