// @vitest-environment jsdom
/**
 * Phase-1 onboarding guide entry (`tests/onboarding-guide/guide-entry.test.tsx`, jsdom).
 *
 * The parallel project / memory / corpus dialogs do not exist in this worktree yet, so this
 * suite replaces ONLY the production factory module with fake dialogs built on the real
 * SfDialog. It locks: original exports/props/testids, three illustrated core cards, the
 * de-duplicated copy, folded legacy tasks on SfButton, single-dialog exclusivity, injected
 * dialog props/callbacks, zero network on open, and the private guide-open event.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/client/onboarding/guide-defaults/production-dialogs.tsx", async () => {
  const React = await import("react");
  const { SfDialog } = await import("../../src/client/components/ui/SfDialog.tsx");
  const makeFake = (kind: "project" | "memory" | "corpus") =>
    function FakeDialog(props: {
      open: boolean;
      onClose: () => void;
      apiBase?: string;
      onOpenProject?: (key: string) => void;
      onOpenSession?: (hostSessionId: string) => void;
    }) {
      if (!props.open) return null;
      return React.createElement(
        SfDialog,
        { open: true, title: `${kind} 任务`, onClose: props.onClose, "data-testid": `fake-${kind}-dialog` },
        React.createElement("span", { "data-fake-api": props.apiBase ?? "" }, `fake-${kind}-body`),
        React.createElement(
          "button",
          { type: "button", onClick: () => props.onOpenProject?.("proj-key-1") },
          "fake-open-project",
        ),
        React.createElement(
          "button",
          { type: "button", onClick: () => props.onOpenSession?.("host-session-1") },
          "fake-open-session",
        ),
        React.createElement("button", { type: "button", onClick: () => props.onClose() }, "fake-close-task"),
      );
    };
  const fakeDialogs = { project: makeFake("project"), memory: makeFake("memory"), corpus: makeFake("corpus") };
  return { createProductionGuideDialogs: () => fakeDialogs };
});

import {
  GUIDE_TASK_GROUPS,
  ONBOARDING_GUIDE_CSS,
  OnboardingGuideEntry,
} from "../../src/client/onboarding/OnboardingGuideEntry.tsx";

const fetchSpy = vi.fn(async () =>
  ({
    status: 200,
    ok: true,
    json: async () => ({ ok: true, data: {}, error: null, meta: { ts: "2026-12-30T10:00:00.000Z", durationMs: 1 } }),
  }) as unknown as Response,
);

beforeEach(() => {
  fetchSpy.mockClear();
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function openGuide(): HTMLElement {
  fireEvent.click(screen.getByTestId("onboarding-guide-trigger"));
  return screen.getByTestId("onboarding-guide-dialog");
}

describe("OnboardingGuideEntry · phase-1 three-card guide", () => {
  it("keeps old exports / props / testids and opens a non-clipped SfDialog with footer", () => {
    expect(typeof OnboardingGuideEntry).toBe("function");
    expect(GUIDE_TASK_GROUPS.length).toBe(1);
    expect(GUIDE_TASK_GROUPS[0]!.cards.length).toBe(2);
    expect(ONBOARDING_GUIDE_CSS).toContain(".sfg-guide-trigger{");
    const onOpenProject = vi.fn();
    const onOpenSession = vi.fn();
    render(createElement(OnboardingGuideEntry, { apiBase: "/superfish/api/v3", onOpenProject, onOpenSession }));
    const trigger = screen.getByTestId("onboarding-guide-trigger");
    expect(trigger.textContent).toContain("新手指引");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull();

    const dialog = openGuide();
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(within(dialog).getByRole("heading", { name: "新手指引" })).toBeTruthy();
    expect(screen.getByTestId("onboarding-guide-trigger").getAttribute("aria-expanded")).toBe("true");
    const footer = dialog.querySelector(".sf-dialog-foot");
    expect(footer).not.toBeNull();
    expect(within(footer as HTMLElement).getByRole("button", { name: "关闭" })).toBeTruthy();
    expect(within(footer as HTMLElement).getByRole("button", { name: "重看首次提示" })).toBeTruthy();
    expect(footer!.textContent).not.toContain("三件事都可以以后再做");
  });

  it("shows three illustrated core cards, removes the duplicated intro/footer copy and folds legacy tasks on SfButton", () => {
    render(createElement(OnboardingGuideEntry, {}));
    const dialog = openGuide();
    const coreButtons = dialog.querySelectorAll("[data-guide-core-task]");
    expect(coreButtons.length).toBe(3);
    expect(Array.from(coreButtons).map((el) => el.getAttribute("data-guide-core-task"))).toEqual([
      "project",
      "memory",
      "corpus",
    ]);
    for (const [action, title] of [
      ["project", "创建项目"],
      ["memory", "录入记忆"],
      ["corpus", "录入语料"],
    ] as const) {
      const card = dialog.querySelector(`[data-guide-core-card="${action}"]`) as HTMLElement;
      expect(card).not.toBeNull();
      expect(within(card).getByRole("heading", { name: title })).toBeTruthy();
      expect(within(card).getByRole("button", { name: title })).toBeTruthy();
      expect(card.querySelector("img")).not.toBeNull();
    }
    // Finalized HTTP illustrations only.
    const images = Array.from(dialog.querySelectorAll("img"));
    expect(images.length).toBe(4);
    for (const image of images) {
      const src = image.getAttribute("src") ?? "";
      expect(src.startsWith("/superfish/api/v3/final-assets/")).toBe(true);
      expect(src.startsWith("data:")).toBe(false);
    }
    // Legacy group is real collapsed <details>, default closed.
    const details = dialog.querySelector("details[data-guide-more]") as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")!.textContent).toBe("更多数据准备（可选）");
    // The old duplicate inner heading / intro / foot note are gone.
    expect(within(dialog).queryByText("数据准备（可选）")).toBeNull();
    expect(within(dialog).getAllByText("一键初始化").length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getAllByText("目录初建").length).toBeGreaterThanOrEqual(1);
    expect(within(dialog).getByText(/扫描已有会话，提炼记忆、偏好与项目草案/)).toBeTruthy();
    expect(within(dialog).getByText(/按批次整理进海底书房知识库/)).toBeTruthy();
    expect(within(dialog).queryByText(/新装插件不用先初始化就能直接和超级肥鱼对话/)).toBeNull();
    expect(within(dialog).queryByText(/三件事都可以以后再做/)).toBeNull();
    expect(within(dialog).getByText("把项目、记忆和语料交给超级肥鱼")).toBeTruthy();
    expect(within(dialog).getByText("按需开始；未确认前不会扫描目录或调用模型。")).toBeTruthy();
    // Only the two legacy buttons carry data-guide-task / old testids, all inside the fold.
    expect(dialog.querySelectorAll("[data-guide-task]").length).toBe(2);
    const wizardBtn = screen.getByTestId("onboarding-production-open");
    const ingestBtn = screen.getByTestId("onboarding-production-ingest-open");
    expect(details.contains(wizardBtn)).toBe(true);
    expect(details.contains(ingestBtn)).toBe(true);
    expect(wizardBtn.getAttribute("data-guide-task")).toBe("wizard");
    expect(ingestBtn.getAttribute("data-guide-task")).toBe("ingest");
    // Every action button is the shared SfButton primitive (no bare .sf-btn).
    for (const id of ["onboarding-production-open", "onboarding-production-ingest-open"]) {
      expect(screen.getByTestId(id).classList.contains("sf-ui-btn")).toBe(true);
    }
    expect(dialog.querySelectorAll("button.sf-btn:not(.sf-ui-btn)").length).toBe(0);
    // Copy constraints.
    expect(dialog.textContent).not.toContain("您");
    expect(dialog.textContent).not.toContain("工作线");
    expect(dialog.textContent).not.toMatch(/[✓✗]/);
    // Merely opening the guide performs zero network / scan / model calls.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("closes the guide before each core task opens; only one dialog at a time; callbacks propagate", async () => {
    const onOpenProject = vi.fn();
    const onOpenSession = vi.fn();
    render(createElement(OnboardingGuideEntry, { apiBase: "/superfish/api/v3", onOpenProject, onOpenSession }));

    // project
    openGuide();
    fireEvent.click(document.querySelector('[data-guide-core-task="project"]')!);
    expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull();
    const projectDialog = screen.getByTestId("fake-project-dialog");
    expect(screen.getAllByRole("dialog").length).toBe(1);
    expect(projectDialog.querySelector("[data-fake-api]")!.getAttribute("data-fake-api")).toBe("/superfish/api/v3");
    expect(projectDialog.textContent).toContain("fake-project-body");
    fireEvent.click(within(projectDialog).getByRole("button", { name: "fake-open-project" }));
    await waitFor(() => expect(screen.queryByTestId("fake-project-dialog")).toBeNull());
    expect(onOpenProject).toHaveBeenCalledWith("proj-key-1");
    expect(screen.queryAllByRole("dialog").length).toBe(0);

    // memory
    openGuide();
    fireEvent.click(document.querySelector('[data-guide-core-task="memory"]')!);
    expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull();
    const memoryDialog = screen.getByTestId("fake-memory-dialog");
    expect(screen.getAllByRole("dialog").length).toBe(1);
    fireEvent.click(within(memoryDialog).getByRole("button", { name: "fake-open-session" }));
    await waitFor(() => expect(screen.queryByTestId("fake-memory-dialog")).toBeNull());
    expect(onOpenSession).toHaveBeenCalledWith("host-session-1");

    // corpus
    openGuide();
    fireEvent.click(document.querySelector('[data-guide-core-task="corpus"]')!);
    expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull();
    const corpusDialog = screen.getByTestId("fake-corpus-dialog");
    expect(screen.getAllByRole("dialog").length).toBe(1);
    fireEvent.click(within(corpusDialog).getByRole("button", { name: "fake-close-task" }));
    await waitFor(() => expect(screen.queryByTestId("fake-corpus-dialog")).toBeNull());

    // Default apiBase is the old /superfish/api/v3 prefix; no fetch happened at any point.
    openGuide();
    fireEvent.click(document.querySelector('[data-guide-core-task="project"]')!);
    expect(screen.getByTestId("fake-project-dialog").querySelector("[data-fake-api]")!.getAttribute("data-fake-api")).toBe(
      "/superfish/api/v3",
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps legacy wizard and ingest reachable from the folded area with single-dialog exclusivity", async () => {
    render(createElement(OnboardingGuideEntry, {}));
    openGuide();
    fireEvent.click(screen.getByTestId("onboarding-production-open"));
    await screen.findByTestId("onboarding-wizard");
    expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull();
    expect(screen.getAllByRole("dialog").length).toBe(1);
    const wizardDialog = screen.getByRole("dialog");
    fireEvent.click(within(wizardDialog).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-wizard")).toBeNull());

    openGuide();
    fireEvent.click(screen.getByTestId("onboarding-production-ingest-open"));
    await screen.findByTestId("directory-ingest-modal");
    expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull();
    expect(screen.getAllByRole("dialog").length).toBe(1);
  });

  it("reopens the guide on the private sf:onboarding-guide-open event and closes any active task", async () => {
    render(createElement(OnboardingGuideEntry, {}));
    openGuide();
    fireEvent.click(document.querySelector('[data-guide-core-task="project"]')!);
    expect(screen.getByTestId("fake-project-dialog")).toBeTruthy();
    act(() => {
      window.dispatchEvent(new Event("sf:onboarding-guide-open"));
    });
    expect(screen.queryByTestId("fake-project-dialog")).toBeNull();
    const guideDialog = screen.getByTestId("onboarding-guide-dialog");
    expect(screen.getAllByRole("dialog").length).toBe(1);
    // Footer close button dismisses the guide.
    fireEvent.click(within(guideDialog.querySelector(".sf-dialog-foot") as HTMLElement).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByTestId("onboarding-guide-dialog")).toBeNull());
    expect(screen.queryAllByRole("dialog").length).toBe(0);
  });
});
