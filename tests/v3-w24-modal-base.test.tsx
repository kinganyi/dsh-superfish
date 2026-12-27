// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SfDialog } from "../src/client/components/ui/SfDialog.tsx";
import { StandardDialog } from "../src/client/modals/StandardDialog.tsx";

afterEach(() => cleanup());

describe("W24 统一弹窗底座", () => {
  it("四档尺寸映射到固定宽度，显式 width 优先", async () => {
    const { rerender } = render(<SfDialog open title="尺寸" size="sm" onClose={() => {}}>内容</SfDialog>);
    const panel = () => screen.getByRole("dialog").getAttribute("style") ?? "";
    expect(panel()).toContain("--sf-dialog-w: 420px");
    for (const [size, width] of [["md", 640], ["lg", 860], ["xl", 1180]] as const) {
      rerender(<SfDialog open title="尺寸" size={size} onClose={() => {}}>内容</SfDialog>);
      expect(panel()).toContain(`--sf-dialog-w: ${width}px`);
    }
    rerender(<SfDialog open title="尺寸" size="xl" width={500} onClose={() => {}}>内容</SfDialog>);
    expect(panel()).toContain("--sf-dialog-w: 500px");
    await waitFor(() => expect(document.querySelector('[data-sf-surface-styles="v3"]')).toBeTruthy());
    const css = document.querySelector('[data-sf-surface-styles="v3"]')?.textContent ?? "";
    expect(css).toContain("max-height: min(860px, 88vh)");
    expect(css).toContain(".sf-dialog-subtitle");
  });

  it("dirty 关闭先进入确认栈，继续编辑不关，放弃才关且 Esc 只关顶层", async () => {
    const onClose = vi.fn();
    render(<StandardDialog open dirty title="草稿" onClose={onClose}>正文</StandardDialog>);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.getAllByRole("dialog")).toHaveLength(2);
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    fireEvent.click(screen.getByRole("button", { name: "放弃并关闭" }));
    expect(onClose).toHaveBeenCalledWith("api");
  });
});
