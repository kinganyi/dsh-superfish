// @vitest-environment jsdom
/**
 * W3 self line — onboarding UI regression for Y3 partial-scan notice and Y1 pending follow-up receipt.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OnboardingWizard } from "../src/client/onboarding/OnboardingWizard.tsx";
import type { ProjectDraft } from "../src/client/onboarding/types.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return { status, ok: status >= 200 && status < 300, json: async () => body } as unknown as Response;
}
afterEach(() => { cleanup(); try { vi.unstubAllGlobals(); } catch { /* ignore */ } });

describe("W3-self onboarding UI Y3", () => {
  it("shows the partial-scan counters and warning (>=15px) instead of a calm empty result", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ ok: true, data: {
      state: "done", scannedMainCount: 1, totalMainCount: 1, skippedSubagentCount: 0, skippedLoopCount: 0,
      filteredPercentText: "0%", bubbles: [], partial: true, warning: "部分会话未能读取或内容有截断，请核对扫描范围。",
      skippedUnreadableCount: 2, skippedTooLargeCount: 1, failedDirectoryCount: 1, truncatedFileCount: 3,
      completionNote: "部分完成。",
    } })));
    render(createElement(OnboardingWizard, { initialStep: 2, initialRunId: "r-partial", pollIntervalMs: 10 }));
    const notice = await screen.findByTestId("scan-partial-warning");
    expect(notice.textContent).toContain("不可读 2 个");
    expect(notice.textContent).toContain("超限 1 个");
    expect(notice.textContent).toContain("截断 3 个");
    expect(notice.style.fontSize).toBe("15px");
    expect(screen.getByTestId("bubble-placeholder").textContent).toContain("部分文件未能读取");
  });
});

describe("W3-self onboarding UI Y1", () => {
  it("shows pendingFollowUps in the confirmation receipt instead of claiming everything was applied", async () => {
    const draft: ProjectDraft = { draftId: "d1", name: "草案一", goalText: "把调研做完", selected: true,
      worklines: [{ id: "w1", name: "主工作线" }], recommendedBots: [{ name: "助手", existing: false, selected: true }],
      sessions: [{ sessionId: "s1", title: "会话一", selected: true }] };
    const followUps = [
      { field: "goalText", label: "一句话目标", reason: "目标文本已保留在草案，需本人确认后单独设置正式目标，未自动写入。", status: "pending_owner_confirmation" },
      { field: "recommendedBots", label: "推荐成员", reason: "推荐成员已保留在草案，需本人确认后按正式岗位流程逐一任命，未自动写入。", status: "pending_owner_confirmation" },
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/onboarding/commit")) return jsonResponse({ ok: true, data: {
        batchId: "b1", createdProjects: [{ projectKey: "p1", title: "草案一", streamCount: 1, sessionCount: 1,
          pendingActions: ["goal_review", "member_appointment"], pendingFollowUps: followUps }],
        pendingFollowUps: followUps, message: "已创建 1 个项目。草案中的目标和推荐成员尚未应用，请分别确认目标和任命成员。",
      } });
      return jsonResponse({ ok: true, data: {} });
    }));
    render(createElement(OnboardingWizard, { initialStep: 3, initialRunId: "r1", initialDrafts: [draft] }));
    fireEvent.click(screen.getByTestId("open-commit-confirm"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByTestId("confirm-commit-submit"));
    await screen.findByTestId("onboarding-step-4");
    const block = screen.getByTestId("commit-pending-followups");
    expect(block.textContent).toContain("2 项");
    expect(block.textContent).toContain("一句话目标");
    expect(block.textContent).toContain("推荐成员");
    expect(block.textContent).toContain("未自动写入");
    expect(block.style.fontSize).toBe("15px");
    expect(screen.getByTestId("commit-success-heading").textContent).toContain("还有事项等你确认");
  });
});
