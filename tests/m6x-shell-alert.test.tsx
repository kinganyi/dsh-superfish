// @vitest-environment jsdom
/**
 * p2-fix-shell-alert — 壳层非阻断导航告警「整卡 role=alert + sf-soul-banner + 卡内可关闭」契约：
 * - Feedback 可选 className 附加到外层 .sf-feedback；roleOnCard=true 时外层 status/alert、内层无 role；
 * - className 与 roleOnCard 缺省时外层 DOM/class/role 与内层 role 完全不变；shellNotice 保持默认结构；
 * - 真实缺失提案深链（SheHomePage → onProposalNavResult(seq,false)）出整卡 .sf-soul-banner[role="alert"]，
 *   卡内「关闭导航提示」按钮真实清除且不重弹、重拉 /evolution/inbox（GET）、全程零 POST/非 GET 请求。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Feedback, FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { StageN1Shell } from "../src/client/stage-n1/shell/index.tsx";
import { AppearanceProvider } from "../src/client/stage-n1/shell/Appearance.tsx";
import { PROPOSAL_NOT_FOUND_MESSAGE } from "../src/client/stage-n1/shell/soulNavMapper.ts";
import {
  clearDeepLinkQueue,
  fallbackSuperfishNavigator,
  peekDeepLinkQueue,
  type SfNavTarget,
} from "../src/client/platform/navigator.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { installSoulShellMockFetch, type SoulShellMockController } from "./soul-shell-mock-fetch";

let ctrl: SoulShellMockController;

function mountShell(props: Partial<Parameters<typeof StageN1Shell>[0]> = {}) {
  const openSession = vi.fn();
  const view = render(
    <AppearanceProvider mode="light">
      <StageN1Shell
        openSession={openSession}
        settingsPage={<div data-testid="settings-probe">设置</div>}
        {...props}
      />
    </AppearanceProvider>,
  );
  return { ...view, openSession };
}

function navigate(target: SfNavTarget): void {
  act(() => {
    fallbackSuperfishNavigator.navigate(target);
  });
}

beforeEach(() => {
  cleanup();
  clearDeepLinkQueue();
  clearSuperfishCache();
  window.history.replaceState(null, "", "/");
  try {
    window.localStorage.clear();
    window.sessionStorage.clear();
  } catch { /* ignore storage */ }
  Element.prototype.scrollIntoView = function (this: Element) { /* jsdom noop */ };
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
  ctrl = installSoulShellMockFetch({ pendingCount: 0 });
});

afterEach(() => {
  cleanup();
  clearDeepLinkQueue();
  clearSuperfishCache();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  try {
    window.localStorage.clear();
    window.sessionStorage.clear();
  } catch { /* ignore storage */ }
  window.history.replaceState(null, "", "/");
});

describe("Feedback className / roleOnCard 契约", () => {
  it("roleOnCard=true 时 tone=ok 外层为 status、warn/danger 外层为 alert，内层无 role、卡内含关闭按钮且真实关闭", async () => {
    const onOkDismiss = vi.fn();
    render(
      <FeedbackLayer>
        <Feedback tone="ok" message="状态在整卡" roleOnCard className="sf-soul-banner custom-ok" persistent dismissLabel="关闭ok" onDismiss={onOkDismiss} />
        <Feedback tone="warn" message="警告在整卡" roleOnCard className="custom-warn" persistent />
        <Feedback tone="danger" message="危险在整卡" roleOnCard persistent />
      </FeedbackLayer>,
    );

    const okCard = screen.getByText("状态在整卡").closest(".sf-feedback") as HTMLElement;
    expect(okCard).not.toBeNull();
    expect(okCard.className).toBe("sf-feedback sf-soul-banner custom-ok");
    expect(okCard.getAttribute("role")).toBe("status");
    expect(okCard.getAttribute("data-tone")).toBe("ok");
    expect(okCard.querySelector('[role="status"], [role="alert"]')).toBeNull();
    expect(screen.getByRole("status")).toBe(okCard);
    expect(within(okCard).getByRole("button", { name: "关闭ok" })).toBeTruthy();

    const warnCard = screen.getByText("警告在整卡").closest(".sf-feedback") as HTMLElement;
    expect(warnCard.className).toBe("sf-feedback custom-warn");
    expect(warnCard.getAttribute("role")).toBe("alert");
    expect(warnCard.getAttribute("data-tone")).toBe("warn");
    expect(warnCard.querySelector('[role="status"], [role="alert"]')).toBeNull();
    expect(within(warnCard).getByRole("button", { name: "关闭提示" })).toBeTruthy();

    const dangerCard = screen.getByText("危险在整卡").closest(".sf-feedback") as HTMLElement;
    expect(dangerCard.className).toBe("sf-feedback");
    expect(dangerCard.getAttribute("role")).toBe("alert");
    expect(dangerCard.querySelector('[role="status"], [role="alert"]')).toBeNull();
    expect(screen.getAllByRole("alert")).toEqual(expect.arrayContaining([warnCard, dangerCard]));
    expect(screen.getAllByRole("alert")).toHaveLength(2);
    expect(within(dangerCard).getByRole("button", { name: "关闭提示" })).toBeTruthy();

    // Real close: removes that card, fires onDismiss once for the closed card only.
    fireEvent.click(within(dangerCard).getByRole("button", { name: "关闭提示" }));
    await waitFor(() => expect(document.contains(dangerCard)).toBe(false));
    expect(screen.queryByText("危险在整卡")).toBeNull();
    expect(document.contains(okCard)).toBe(true);
    expect(onOkDismiss).not.toHaveBeenCalled();

    fireEvent.click(within(okCard).getByRole("button", { name: "关闭ok" }));
    await waitFor(() => expect(document.contains(okCard)).toBe(false));
    expect(onOkDismiss).toHaveBeenCalledTimes(1);

    fireEvent.click(within(warnCard).getByRole("button", { name: "关闭提示" }));
    await waitFor(() => expect(document.querySelector(".sf-feedback-stack")).toBeNull());
  });

  it("className 与 roleOnCard 缺省时 DOM/role 完全不变（外层无 role、role 在内部文本容器）；仅传 className 不改变默认 role", () => {
    render(
      <FeedbackLayer>
        <Feedback tone="ok" message="默认成功" persistent />
        <Feedback tone="warn" message="默认警告" persistent />
        <Feedback tone="danger" message="默认错误" persistent />
        <Feedback tone="ok" message="仅类名" className="extra-only" persistent />
      </FeedbackLayer>,
    );

    const okCard = screen.getByText("默认成功").closest(".sf-feedback") as HTMLElement;
    expect(okCard.className).toBe("sf-feedback");
    expect(okCard.hasAttribute("role")).toBe(false);
    const okInner = okCard.querySelector(".sf-feedback-body > [role='status']") as HTMLElement;
    expect(okInner).not.toBeNull();
    expect(okInner.textContent).toContain("默认成功");
    expect(within(okCard).getByRole("status")).toBe(okInner);

    for (const text of ["默认警告", "默认错误"]) {
      const card = screen.getByText(text).closest(".sf-feedback") as HTMLElement;
      expect(card.className).toBe("sf-feedback");
      expect(card.hasAttribute("role")).toBe(false);
      expect(card.querySelector(".sf-feedback-body > [role='alert']")?.textContent).toContain(text);
      expect(card.querySelector("[role='status']")).toBeNull();
    }

    const clsCard = screen.getByText("仅类名").closest(".sf-feedback") as HTMLElement;
    expect(clsCard.className).toBe("sf-feedback extra-only");
    expect(clsCard.hasAttribute("role")).toBe(false);
    expect(clsCard.querySelector(".sf-feedback-body > [role='status']")).not.toBeNull();
  });
});

describe("StageN1Shell 导航告警与提示", () => {
  it("缺失提案深链产生整卡 .sf-soul-banner[role=alert]，先重拉 inbox、卡内关闭按钮真实清除、不重弹且零非 GET 请求", async () => {
    mountShell();
    const nonGetBefore = ctrl.nonGetCalls().length;
    const inboxGets = () => ctrl.calls.filter((c) => c.method === "GET" && c.path.includes("/evolution/inbox")).length;
    const inboxBefore = inboxGets();

    navigate({ type: "proposal", proposalId: "prop-missing-shell-alert-1" });

    const banner = await waitFor(() => {
      const el = document.querySelector('.sf-soul-banner[role="alert"]') as HTMLElement | null;
      expect(el).not.toBeNull();
      expect(el!.textContent).toContain("未能找到");
      return el!;
    }, { timeout: 8000 });

    // Whole card itself carries role=alert + sf-soul-banner, in the floating Feedback stack (not topbar/in-flow).
    expect(banner.classList.contains("sf-feedback")).toBe(true);
    expect(banner.getAttribute("data-tone")).toBe("danger");
    expect(banner.textContent).toContain(PROPOSAL_NOT_FOUND_MESSAGE);
    expect(banner.closest(".sf-feedback-stack")).not.toBeNull();
    expect(banner.closest(".sf-soul-shell")).not.toBeNull();
    expect(document.querySelector("header.sf-soul-topbar")?.contains(banner)).toBe(false);

    // Unique role node on the card containing its own close button; inner div no longer duplicates role.
    // (GrowthStage keeps its own inline nav-note role; the shell banner itself is one unique card role.)
    expect(document.querySelectorAll('.sf-soul-banner[role="alert"]')).toHaveLength(1);
    expect(banner.querySelectorAll('[role="alert"], [role="status"]')).toHaveLength(0);
    const closeBtn = within(banner).getByRole("button", { name: "关闭导航提示" });
    expect(banner.querySelector('button[aria-label="关闭导航提示"]')).toBe(closeBtn);
    expect(closeBtn.closest('[role="alert"]')).toBe(banner);

    // GrowthStage inline honest note + forced /evolution/inbox refresh (GET only) + acked queue.
    await waitFor(() => {
      expect(document.querySelector('[data-testid="sf-growth-nav-note"]')?.textContent).toContain("未找到该提案");
    }, { timeout: 8000 });
    expect(inboxGets()).toBeGreaterThan(inboxBefore);
    expect(peekDeepLinkQueue()).toHaveLength(0);

    // Persistent alert stays until closed, never auto-dismisses and never POSTs.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(document.querySelector('.sf-soul-banner[role="alert"]')).toBe(banner);
    expect(ctrl.nonGetCalls().length).toBe(nonGetBefore);

    // Real dismiss via the in-card button: alert + lazy stack removed, never reappears, zero non-GET requests.
    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(document.querySelector('.sf-soul-banner[role="alert"]')).toBeNull();
      expect(screen.queryByText(PROPOSAL_NOT_FOUND_MESSAGE)).toBeNull();
    }, { timeout: 8000 });
    expect(document.contains(banner)).toBe(false);
    expect(document.querySelector(".sf-soul-banner")).toBeNull();
    await waitFor(() => expect(document.querySelector(".sf-feedback-stack")).toBeNull(), { timeout: 8000 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(document.querySelector('.sf-soul-banner[role="alert"]')).toBeNull();
    expect(ctrl.nonGetCalls().length).toBe(nonGetBefore);
  }, 40000);

  it("shellNotice 不附加 sf-soul-banner/roleOnCard：保持外层无 role、内层 status，且关闭同样零 POST", async () => {
    mountShell();
    const nonGetBefore = ctrl.nonGetCalls().length;
    navigate({ type: "project", key: "   ", view: "goal" });

    const textEl = await screen.findByText("请先选择要打开的项目", {}, { timeout: 8000 });
    const noticeCard = textEl.closest(".sf-feedback") as HTMLElement;
    expect(noticeCard).not.toBeNull();
    expect(noticeCard.getAttribute("data-tone")).toBe("ok");
    expect(noticeCard.className).toBe("sf-feedback");
    expect(noticeCard.classList.contains("sf-soul-banner")).toBe(false);
    expect(noticeCard.hasAttribute("role")).toBe(false);
    expect(noticeCard.querySelector('[role="status"]')).not.toBeNull();
    expect(document.querySelector('.sf-soul-banner[role="alert"]')).toBeNull();

    fireEvent.click(within(noticeCard).getByRole("button", { name: "关闭导航提示" }));
    await waitFor(() => expect(screen.queryByText("请先选择要打开的项目")).toBeNull(), { timeout: 8000 });
    expect(ctrl.nonGetCalls().length).toBe(nonGetBefore);
  }, 40000);
});
