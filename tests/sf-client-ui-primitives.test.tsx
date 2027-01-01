// @vitest-environment jsdom
/**
 * Phase 1 FE-05/FE-06 shared UI primitives regressions (`tests/sf-client-ui-primitives.test.tsx`).
 *
 * Covers:
 *  - the legacy `components/SfSelect.tsx` path re-exports the single `ui/SfSelect.tsx` implementation;
 *  - legacy default width (`width: 100%`, trigger fills the wrapper; explicit style still wins);
 *  - popover positioning via `computeFloatingCoords` (below/flip-up + window-controls avoidance);
 *  - keyboard interaction (open, skip disabled, Enter select, Escape closes + restores focus, search);
 *  - `copyText` Clipboard API / `execCommand("copy")` fallback / exception safety and CopyButton
 *    success + fallback labels (never reports success when the copy failed).
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement as h } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SfSelect as LegacySfSelect,
  type SfSelectOption as LegacyOption,
} from "../src/client/components/SfSelect.tsx";
import {
  SfListbox,
  SfSelect,
  type SfSelectOption as UiOption,
} from "../src/client/components/ui/SfSelect.tsx";
import { SfDialog } from "../src/client/components/ui/SfDialog.tsx";
import { CopyButton } from "../src/client/components/Primitives.tsx";
import { copyText } from "../src/client/utils/clipboard.ts";
import { computeFloatingCoords } from "../src/client/utils/floatingGeometry.ts";

const OPTIONS = [
  { value: "a", label: "选项甲" },
  { value: "b", label: "选项乙", disabled: true },
  { value: "c", label: "选项丙", hint: "说明文字" },
] as const;

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
const originalExecCommand = Object.getOwnPropertyDescriptor(document, "execCommand");

function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value });
}

function setExecCommand(value: unknown): void {
  Object.defineProperty(document, "execCommand", { configurable: true, writable: true, value });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else {
    try {
      delete (navigator as unknown as Record<string, unknown>).clipboard;
    } catch {
      // ignore non-configurable environments
    }
  }
  if (originalExecCommand) Object.defineProperty(document, "execCommand", originalExecCommand);
  else {
    try {
      delete (document as unknown as Record<string, unknown>).execCommand;
    } catch {
      // ignore
    }
  }
});

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe("SfSelect single implementation + compatibility shell", () => {
  it("legacy path is the same component/type as ui/SfSelect (no second implementation)", () => {
    expect(LegacySfSelect).toBe(SfSelect);
    expect(SfListbox).toBe(SfSelect);
    const legacyOption: LegacyOption<"a" | "c"> = { value: "a", label: "选项甲" };
    const uiOption: UiOption<"a" | "c"> = legacyOption;
    expect(uiOption.label).toBe("选项甲");
  });

  it("defaults to full width while explicit width/minWidth still apply", () => {
    const first = render(h(LegacySfSelect, {
      ariaLabel: "旧默认宽度",
      value: "a",
      options: OPTIONS,
      onChange: () => {},
    }));
    const wrap = first.container.querySelector(".sf-select-wrap") as HTMLElement;
    expect(wrap.style.position).toBe("relative");
    expect(wrap.style.display).toBe("inline-block");
    expect(wrap.style.width).toBe("100%");
    const trigger = screen.getByRole("button", { name: "旧默认宽度" }) as HTMLButtonElement;
    expect(trigger.style.width).toBe("100%");
    first.unmount();

    const direct = render(h(SfSelect, {
      ariaLabel: "直接使用原语",
      value: "a",
      options: OPTIONS,
      onChange: () => {},
    }));
    const directWrap = direct.container.querySelector(".sf-select-wrap") as HTMLElement;
    expect(directWrap.style.width).toBe("100%");
    direct.unmount();

    const second = render(h(LegacySfSelect, {
      ariaLabel: "显式宽度",
      value: "a",
      options: OPTIONS,
      onChange: () => {},
      style: { width: "100%", minWidth: 220 },
    }));
    const explicitWrap = second.container.querySelector(".sf-select-wrap") as HTMLElement;
    expect(explicitWrap.style.width).toBe("100%");
    expect(explicitWrap.style.minWidth).toBe("220px");
  });

  it("positions the portal popover with computeFloatingCoords (below, then flipped above)", () => {
    render(h(LegacySfSelect, {
      ariaLabel: "浮动定位",
      value: "a",
      options: OPTIONS,
      onChange: () => {},
    }));
    const trigger = screen.getByRole("button", { name: "浮动定位" }) as HTMLButtonElement;
    const geometry = { minWidth: 176, clampWidthToViewport: true, flipThreshold: 180, minHeight: 110, maxHeight: 260 };
    const belowRect = rect(100, 200, 400, 36);
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(belowRect);
    fireEvent.click(trigger);

    const expectedBelow = computeFloatingCoords(trigger, geometry);
    expect(expectedBelow.top).toBeDefined();
    const popover = document.body.querySelector('[data-sf-select-popover="true"]') as HTMLElement;
    expect(popover.style.position).toBe("fixed");
    expect(popover.style.left).toBe(`${expectedBelow.left}px`);
    expect(popover.style.top).toBe(`${expectedBelow.top}px`);
    expect(popover.style.minWidth).toBe(`${expectedBelow.minWidth}px`);
    expect(popover.style.getPropertyValue("--sf-r-panel")).toBe("8px");
    expect(screen.getByRole("listbox").style.maxHeight).toBe(`${expectedBelow.maxHeight}px`);
    fireEvent.click(trigger);
    expect(screen.queryByRole("listbox")).toBeNull();

    const vh = window.innerHeight;
    const vw = window.innerWidth;
    const upRect = rect(Math.max(8, vw - 320), vh - 68, 240, 36);
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(upRect);
    fireEvent.click(trigger);
    const expectedUp = computeFloatingCoords(trigger, geometry);
    expect(expectedUp.bottom).toBeDefined();
    const upPopover = document.body.querySelector('[data-sf-select-popover="true"]') as HTMLElement;
    expect(upPopover.style.bottom).toBe(`${expectedUp.bottom}px`);
    expect(upPopover.style.top).toBe("");
    expect(upPopover.style.left).toBe(`${expectedUp.left}px`);
  });

  it("keeps the popover away from [data-window-controls] even when flipped up near the top-right", () => {
    const controls = document.createElement("div");
    controls.setAttribute("data-window-controls", "");
    controls.getBoundingClientRect = () => rect(900, 0, 124, 40);
    document.body.appendChild(controls);
    try {
      render(h(LegacySfSelect, {
        ariaLabel: "窗控避让",
        value: "a",
        options: OPTIONS,
        onChange: () => {},
      }));
      const trigger = screen.getByRole("button", { name: "窗控避让" }) as HTMLButtonElement;
      // A tall trigger near the bottom flips the 260px popover up into the controls band.
      vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(rect(700, 300, 300, 300));
      fireEvent.click(trigger);
      const popover = document.body.querySelector('[data-sf-select-popover="true"]') as HTMLElement;
      const left = Number.parseFloat(popover.style.left);
      const bottom = Number.parseFloat(popover.style.bottom);
      const maxHeight = Number.parseFloat(screen.getByRole("listbox").style.maxHeight);
      const vh = window.innerHeight;
      // Default (unclamped) geometry would put left=700, right=1000, which overlaps the controls.
      expect(left).toBeLessThan(900 - 8);
      expect(left + 300).toBeLessThanOrEqual(900 - 8);
      // The worst-case menu box (bottom-anchored + capped height) stays inside the viewport.
      const worstTop = vh - bottom - maxHeight;
      expect(worstTop).toBeGreaterThanOrEqual(8);
    } finally {
      controls.remove();
    }
  });

  it("keeps options inside the owning dialog (legacy within(dialog) queries) and portals standalone selects to body", () => {
    render(h(SfDialog, { open: true, title: "弹窗内选择", onClose: () => {} },
      h(LegacySfSelect, {
        ariaLabel: "弹窗内下拉",
        value: "a",
        options: OPTIONS,
        onChange: () => {},
      }),
    ));
    const dialog = screen.getByRole("dialog", { name: "弹窗内选择" });
    fireEvent.click(screen.getByRole("button", { name: "弹窗内下拉" }));
    const listbox = screen.getByRole("listbox");
    expect(dialog.contains(listbox)).toBe(true);
    const overlayTag = listbox.closest("[data-sf-overlay-id]");
    expect(overlayTag?.getAttribute("data-sf-overlay-id")).toBeTruthy();
    expect(overlayTag?.getAttribute("data-sf-overlay-id"))
      .toBe(dialog.closest("[data-sf-overlay-id]")?.getAttribute("data-sf-overlay-id"));

    cleanup();
    render(h(LegacySfSelect, {
      ariaLabel: "独立下拉",
      value: "a",
      options: OPTIONS,
      onChange: () => {},
    }));
    fireEvent.click(screen.getByRole("button", { name: "独立下拉" }));
    const standalone = screen.getByRole("listbox");
    expect(standalone.closest('[role="dialog"]')).toBeNull();
    expect(standalone.closest("[data-sf-overlay-id]")?.getAttribute("data-sf-overlay-id")).toBeTruthy();
  });

  it("handles keyboard open/navigation (skips disabled), Enter select and Escape focus return", () => {
    const onChange = vi.fn();
    render(h(LegacySfSelect, {
      ariaLabel: "键盘选择",
      value: "a",
      options: OPTIONS,
      onChange,
    }));
    const trigger = screen.getByRole("button", { name: "键盘选择" }) as HTMLButtonElement;
    trigger.focus();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("listbox")).toBeTruthy();
    const listboxId = trigger.getAttribute("aria-controls");
    expect(listboxId).toBeTruthy();
    expect(document.getElementById(listboxId!)).toBe(screen.getByRole("listbox"));
    expect(trigger.getAttribute("aria-activedescendant")).toBe(`${listboxId!}-opt-0`);

    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const active = document.querySelector('[data-option-index="2"]') as HTMLElement;
    expect(active.getAttribute("data-active")).toBe("true");
    expect((document.querySelector('[data-option-index="1"]') as HTMLElement).getAttribute("data-active")).toBe("false");

    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    expect((document.querySelector('[data-option-index="0"]') as HTMLElement).getAttribute("data-active")).toBe("true");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.keyDown(trigger, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("c");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    const focused = onChange.mock.calls.length;
    fireEvent.click(trigger);
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onChange).toHaveBeenCalledTimes(focused);
  });

  it("filters searchable options, keeps focus in the search box and selects the match", () => {
    const onChange = vi.fn();
    render(h(LegacySfSelect, {
      ariaLabel: "可搜索选择",
      searchable: true,
      value: "a",
      options: OPTIONS,
      onChange,
    }));
    fireEvent.click(screen.getByRole("button", { name: "可搜索选择" }));
    const search = screen.getByRole("combobox") as HTMLInputElement;
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "丙" } });
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(1);
    expect(options[0]!.textContent).toContain("选项丙");
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("c");
    expect(screen.queryByRole("listbox")).toBeNull();
  });
});

describe("copyText helper", () => {
  it("prefers navigator.clipboard.writeText and reports success", async () => {
    const writeText = vi.fn(async () => {});
    setClipboard({ writeText });
    await expect(copyText("文本一")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("文本一");
  });

  it("falls back to execCommand('copy') when the Clipboard API is missing or rejects", async () => {
    setClipboard(undefined);
    let copied = "";
    const execCommand = vi.fn((command: string) => {
      const textarea = document.querySelector("textarea") as HTMLTextAreaElement | null;
      copied = textarea?.value ?? "";
      return command === "copy";
    });
    setExecCommand(execCommand);
    await expect(copyText("降级文本", { fallback: "execCommand" })).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(copied).toBe("降级文本");
    expect(document.querySelectorAll("textarea")).toHaveLength(0);

    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    setClipboard({ writeText });
    copied = "";
    execCommand.mockClear();
    await expect(copyText("再试一次", { fallback: "execCommand" })).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("再试一次");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(copied).toBe("再试一次");
  });

  it("never throws and reports failure when every mechanism fails", async () => {
    setClipboard(undefined);
    setExecCommand(vi.fn(() => false));
    await expect(copyText("不成功")).resolves.toBe(false);
    await expect(copyText("不成功", { fallback: "execCommand" })).resolves.toBe(false);

    setClipboard({
      writeText: vi.fn(async () => {
        throw new Error("denied");
      }),
    });
    await expect(copyText("抛错")).resolves.toBe(false);

    setClipboard(undefined);
    setExecCommand(vi.fn(() => {
      throw new Error("execCommand exploded");
    }));
    await expect(copyText("抛错降级", { fallback: "execCommand" })).resolves.toBe(false);
    expect(document.querySelectorAll("textarea")).toHaveLength(0);
  });
});

describe("CopyButton labels and fallback", () => {
  it("shows 已复制 only after a successful clipboard write", async () => {
    const writeText = vi.fn(async () => {});
    setClipboard({ writeText });
    const onFallback = vi.fn();
    render(h(CopyButton, { text: "复制这段", onFallback }));
    const button = screen.getByRole("button", { name: "复制" });
    fireEvent.click(button);
    await waitFor(() => expect(button.textContent).toBe("已复制"));
    expect(writeText).toHaveBeenCalledWith("复制这段");
    expect(onFallback).not.toHaveBeenCalled();
    expect(button.className).toContain("sf-btn");
  });

  it("uses the execCommand fallback when the Clipboard API rejects, and honors custom labels", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("denied");
    });
    setClipboard({ writeText });
    const execCommand = vi.fn(() => true);
    setExecCommand(execCommand);
    const onFallback = vi.fn();
    render(h(CopyButton, {
      text: "回退文本",
      label: "复制内容",
      copiedLabel: "已复制内容",
      onFallback,
    }));
    const button = screen.getByRole("button", { name: "复制内容" });
    fireEvent.click(button);
    await waitFor(() => expect(button.textContent).toBe("已复制内容"));
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("calls onFallback and keeps the failure label when both paths fail", async () => {
    setClipboard(undefined);
    setExecCommand(vi.fn(() => false));
    const onFallback = vi.fn();
    render(h(CopyButton, { text: "无法复制", onFallback }));
    const button = screen.getByRole("button", { name: "复制" });
    fireEvent.click(button);
    await waitFor(() => expect(onFallback).toHaveBeenCalledTimes(1));
    expect(button.textContent).toBe("复制");
  });
});
