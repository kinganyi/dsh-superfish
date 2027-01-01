// @vitest-environment jsdom
/**
 * Phase 3 (owner IN-2026-12-31-002): "管理她" single-dialog guarantee.
 * Every sub-panel (core memory / self revision / taste / capabilities / audit) renders embedded
 * inside the SAME SfDialog — at every step there is at most one visible aria-modal dialog, the
 * back button returns to the management overview, and Esc closes with focus restored.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ManageSelfModal } from "../src/client/agent/home/ManageSelfModal.tsx";
import { HomeView } from "../src/client/agent/home/HomeView.tsx";

function failResponse(): Response {
  const body = { ok: false, data: null, error: { code: "NOT_AVAILABLE", message: "面板测试环境未连接服务" }, meta: { ts: "2026-12-31T00:00:00Z", durationMs: 1 } };
  return {
    ok: false,
    status: 404,
    headers: new Headers({ "content-type": "application/json" }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function countModals(): number {
  return document.querySelectorAll('[role="dialog"][aria-modal="true"]').length;
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => failResponse()));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.querySelectorAll("[data-sf-portal-root]").forEach((el) => el.remove());
});

describe("Phase 3 · 管理她 single-dialog embedded sub-panels", () => {
  it("walks core / revision / taste / capability / diagnostics with dialogCount<=1, back works, Esc closes and restores focus", async () => {
    const onClose = vi.fn();
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" data-testid="open-host" onClick={() => setOpen(true)}>打开管理</button>
          <ManageSelfModal open={open} onClose={() => { onClose(); setOpen(false); }} />
        </>
      );
    }
    render(<Host />);
    const trigger = screen.getByTestId("open-host") as HTMLButtonElement;
    trigger.focus();
    fireEvent.click(trigger);
    await screen.findByRole("dialog", { name: "管理她" });
    expect(countModals()).toBe(1);

    const dialog = () => screen.getByRole("dialog");
    const checks: Array<{ nav: string; button: RegExp; subpanel: string; title: string; contentTestId?: string }> = [
      { nav: "manage-nav-core", button: /打开核心记忆完整面板/, subpanel: "manage-subpanel-core", title: "核心记忆", contentTestId: "core-memory-panel" },
      { nav: "manage-nav-revision", button: /打开自我修订档案/, subpanel: "manage-subpanel-revision", title: "自我修订", contentTestId: "companion-self-section-revision" },
      { nav: "manage-nav-taste", button: /编辑她的表达与性格偏好/, subpanel: "manage-subpanel-taste", title: "品味与偏好", contentTestId: "companion-self-section-taste" },
      { nav: "manage-nav-capability", button: /打开完整工具能力中心/, subpanel: "manage-subpanel-capability", title: "能力配置", contentTestId: "capability-center" },
      { nav: "manage-nav-diagnostics", button: /加载高级诊断与日志/, subpanel: "manage-subpanel-diagnostics", title: "高级诊断与日志", contentTestId: "companion-audit-center" },
    ];
    for (const step of checks) {
      const dlg = dialog();
      fireEvent.click(within(dlg).getByTestId(step.nav));
      await waitFor(() => expect(within(dlg).getByRole("button", { name: step.button })).toBeTruthy());
      expect(countModals()).toBe(1);
      fireEvent.click(within(dlg).getByRole("button", { name: step.button }));
      await waitFor(() => expect(screen.getByTestId(step.subpanel)).toBeTruthy());
      // Never a second dialog / alertdialog / nested modal; still exactly one aria-modal dialog.
      expect(countModals()).toBe(1);
      expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
      expect(document.querySelectorAll('[role="alertdialog"]').length).toBe(0);
      expect(screen.getByRole("dialog", { name: step.title })).toBeTruthy();
      if (step.contentTestId) {
        await waitFor(() => expect(screen.getByTestId(step.contentTestId!)).toBeTruthy());
      }
      // Back button returns to the management overview inside the same dialog.
      fireEvent.click(screen.getByTestId("manage-self-back"));
      await waitFor(() => expect(screen.queryByTestId(step.subpanel)).toBeNull());
      expect(countModals()).toBe(1);
      expect(screen.getByTestId(`manage-content-${step.nav.replace("manage-nav-", "")}`)).toBeTruthy();
      expect(screen.getByRole("dialog", { name: "管理她" })).toBeTruthy();
    }
    // revision and taste are not disguised as unrelated pages: both carry honest orientation notes.
    fireEvent.click(within(dialog()).getByTestId("manage-nav-revision"));
    fireEvent.click(within(dialog()).getByRole("button", { name: /打开自我修订档案/ }));
    await screen.findByTestId("companion-self-section-revision");
    expect(screen.getByTestId("companion-self-section-revision").textContent).toContain("与「品味与偏好」共用同一份自我档案");
    expect(countModals()).toBe(1);

    // Esc closes the single dialog and focus returns to the trigger.
    const panel = document.querySelector(".sf-dialog-panel") as HTMLElement;
    fireEvent.keyDown(panel, { key: "Escape", bubbles: true, cancelable: true });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(countModals()).toBe(0);
  });

  it("HomeView 管理她 entry still opens a single dialog (standalone path) and never stacks", async () => {
    render(<HomeView initialOverview={{ greeting: "测试问候", inboxCounts: { artifact: 0, grant: 0, memory: 0, question: 0 } }} />);
    fireEvent.click(screen.getByTestId("open-manage-self"));
    await screen.findByRole("dialog", { name: "管理她" });
    expect(countModals()).toBe(1);
    fireEvent.click(screen.getByTestId("manage-nav-core"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /打开核心记忆完整面板/ }));
    await screen.findByTestId("manage-subpanel-core");
    expect(countModals()).toBe(1);
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
  });
});
