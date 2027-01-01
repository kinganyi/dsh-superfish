// @vitest-environment jsdom
/**
 * SAMPLE-2 ContextCard behaviour tests (SteeringPanel retired with its orphan module in Phase 3).
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ContextCard } from "../src/client/surface-dsh/index.ts";
import { SAMPLE2_DEFAULT_CONTEXT_CARD } from "../src/client/surface-dsh/sample2-defaults.ts";

interface CapturedRequest {
  url: string;
  method: string;
  body: unknown;
}

let calls: CapturedRequest[] = [];

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function installFetch(handler: (url: string, method: string, body: unknown) => unknown): void {
  calls = [];
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = undefined;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ url, method, body });
    const data = await handler(url, method, body);
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, data }),
      text: async () => JSON.stringify({ ok: true, data }),
    } as unknown as Response;
  });
  vi.stubGlobal("fetch", fake);
}

function pathOf(url: string): string {
  return new URL(url, "http://127.0.0.1").pathname;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ContextCard", () => {
  it("S05: ContextCard assigns a stream in two steps without changing sessionTitle; batch runtime preview/apply changes source label", async () => {
    const initial = clone(SAMPLE2_DEFAULT_CONTEXT_CARD);
    installFetch(async (url, _method, body) => {
      const path = pathOf(url);
      if (path.endsWith("/context-card/assign-stream")) {
        return { streamId: "line_visual", streamName: "画面与镜头", sessionTitleUnchanged: true };
      }
      if (path.endsWith("/runtime/preview-batch")) {
        return {
          diffSummary: "2 个会话将从 远端 Codex 改为 本机 DSH；下次新任务生效，正在跑的 1 个任务不受影响；运行位置来源将标记为 会话显式设置",
          affectedCount: 2,
          runningUnaffectedCount: 1,
          nextSourceLabel: "会话显式设置",
        };
      }
      if (path.endsWith("/runtime/apply-batch")) {
        const requested = (body as { sessionUids?: string[] }).sessionUids ?? [];
        const updated = initial.peers
          .filter((p) => requested.includes(p.sessionUid))
          .map((p) => ({ ...p, runtimeSource: "explicit", runtimeSourceLabel: "显式指定（覆盖伙伴默认偏好）" }));
        return { updated, diffSummary: "已应用" };
      }
      return {};
    });

    const onOpenEnv = vi.fn();
    render(
      createElement(ContextCard, {
        sessionUid: "sess_writer",
        sessionTitle: "第 3 集 · 剧本工作线会话",
        initialData: initial,
        onOpenRuntimeEnvironment: onOpenEnv,
      }),
    );
    expect(screen.getByTestId("context-card-session-title").textContent).toBe("第 3 集 · 剧本工作线会话");
    expect(screen.getByTestId("context-card-line1").textContent).toContain("言纹 · 第 3 集");
    expect(screen.getByTestId("context-card-stream-name").textContent).toBe("剧本分组");
    expect(screen.getByTestId("context-card-line2").textContent).toContain("编剧阿纸");
    expect(screen.getByText("同项目伙伴（4）")).toBeTruthy();

    fireEvent.click(screen.getByTestId("peer-status-bot_storyboard"));
    const bubble = screen.getByTestId("peer-status-bubble");
    expect(bubble.textContent).toContain("模型：gpt-5.2-codex");
    expect(bubble.textContent).toContain("运行位置继承自：");
    expect(bubble.textContent).toContain("当前任务：等待新任务");
    expect(bubble.textContent).toContain("查看运行环境");
    fireEvent.click(screen.getByTestId("peer-status-open-environment"));
    expect(onOpenEnv).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("context-card-change-stream"));
    expect(screen.getByTestId("assign-stream-dialog")).toBeTruthy();
    fireEvent.click(screen.getByTestId("assign-stream-option-line_visual"));
    fireEvent.click(screen.getByTestId("assign-stream-confirm"));
    await waitFor(() => expect(screen.getByTestId("context-card-stream-name").textContent).toBe("画面与镜头"));
    expect(screen.getByTestId("context-card-session-title").textContent).toBe("第 3 集 · 剧本工作线会话");
    const assignCall = calls.find((c) => pathOf(c.url).endsWith("/context-card/assign-stream"));
    expect(assignCall?.body).toEqual({ sessionUid: "sess_writer", streamId: "line_visual" });

    fireEvent.click(screen.getByTestId("context-card-batch-runtime"));
    const dialog = screen.getByTestId("batch-runtime-dialog");
    fireEvent.click(within(dialog).getByTestId("batch-runtime-check-bot_storyboard"));
    fireEvent.click(within(dialog).getByTestId("batch-runtime-check-bot_editor"));
    await waitFor(() =>
      expect((screen.getByTestId("batch-runtime-preview-btn") as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(screen.getByTestId("batch-runtime-preview-btn"));
    await waitFor(() => expect(screen.getByTestId("batch-runtime-preview")).toBeTruthy());
    const previewText = screen.getByTestId("batch-runtime-preview").textContent ?? "";
    expect(previewText).toContain("2 个会话");
    expect(previewText).toContain("下次新任务生效");
    expect(previewText).toContain("会话显式设置");

    fireEvent.click(screen.getByTestId("batch-runtime-apply-btn"));
    await waitFor(() =>
      expect(screen.getByTestId("peer-source-bot_storyboard").textContent).toBe("显式指定（覆盖伙伴默认偏好）"),
    );
    expect(screen.getByTestId("peer-source-bot_editor").textContent).toBe("显式指定（覆盖伙伴默认偏好）");
    const applyCall = calls.find((c) => pathOf(c.url).endsWith("/runtime/apply-batch"));
    expect((applyCall?.body as { sessionUids: string[] }).sessionUids).toEqual(["sess_storyboard", "sess_editor"]);
    expect((applyCall?.body as { targetDeviceId: string }).targetDeviceId).toBe("local_desktop");
  });
});
