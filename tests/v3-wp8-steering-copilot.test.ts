// @vitest-environment jsdom
/**
 * SAMPLE-2 front-end — steering copilot + context card behaviour tests.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SteeringPanel, computeComposerHeight, clearRoomDrafts } from "../src/client/steering/index.ts";
import { ContextCard } from "../src/client/surface-dsh/index.ts";
import {
  SAMPLE2_DEFAULT_CONTEXT_CARD,
  SAMPLE2_DEFAULT_STEERING_DATA,
} from "../src/client/surface-dsh/sample2-defaults.ts";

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

beforeEach(() => {
  clearRoomDrafts();
  calls = [];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SteeringPanel", () => {
  it("S01: shows title and three segments with contract counts and switches views", () => {
    render(
      createElement(SteeringPanel, {
        projectKey: "proj_yanwen_ep3",
        roomId: "room_main",
        initialData: clone(SAMPLE2_DEFAULT_STEERING_DATA),
      }),
    );
    expect(screen.getByText("项目推进组")).toBeTruthy();
    expect(screen.getByTestId("steering-tab-discussion").textContent).toContain("讨论（未读 2）");
    expect(screen.getByTestId("steering-tab-todo").textContent).toContain("待办（5）");
    expect(screen.getByTestId("steering-tab-members").textContent).toContain("成员与设备（6）");

    expect(screen.getByTestId("steering-discussion-view")).toBeTruthy();
    fireEvent.click(screen.getByTestId("steering-tab-todo"));
    expect(screen.getByTestId("steering-todo-view").textContent).toContain("确认第 3 集分镜稿");
    fireEvent.click(screen.getByTestId("steering-tab-members"));
    expect(screen.getByTestId("steering-members-view")).toBeTruthy();
    expect(document.querySelectorAll('[data-testid^="steering-member-"]').length).toBe(6);
  });

  it("S02: hop-block renders one grey line (no alertdialog), 放行一次 calls owner-resume and clears it", async () => {
    installFetch(async (url) => {
      if (pathOf(url).endsWith("/steering-panel/owner-resume")) return { ok: true };
      return { ok: true };
    });
    const data = clone(SAMPLE2_DEFAULT_STEERING_DATA);
    (data as { hopBlocked: boolean }).hopBlocked = false;
    render(createElement(SteeringPanel, { projectKey: "proj_yanwen_ep3", roomId: "room_main", initialData: data }));

    expect(screen.queryByTestId("steering-hop-line")).toBeNull();
    fireEvent.click(screen.getByTestId("steering-simulate-hop"));
    await waitFor(() => expect(screen.getByTestId("steering-hop-line")).toBeTruthy());
    const line = screen.getByTestId("steering-hop-line");
    expect(line.textContent).toContain("为保护讨论秩序，本轮自动接力已暂停");
    expect(line.textContent).toContain("放行一次");
    expect(line.textContent).toContain("停止");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(document.querySelectorAll('[role="alertdialog"]').length).toBe(0);

    fireEvent.click(screen.getByTestId("steering-hop-resume"));
    await waitFor(() => expect(screen.queryByTestId("steering-hop-line")).toBeNull());
    expect(calls.some((c) => pathOf(c.url).endsWith("/steering-panel/owner-resume") && c.method === "POST")).toBe(true);
    expect(screen.getByTestId("steering-discussion-view")).toBeTruthy();
  });

  it("S03: text + pasted image attachment survive tab switch and project room switch via projectKey:roomId", async () => {
    const view = render(
      createElement(SteeringPanel, {
        projectKey: "proj_yanwen_ep3",
        roomId: "room_main",
        initialData: clone(SAMPLE2_DEFAULT_STEERING_DATA),
      }),
    );
    const textarea = screen.getByTestId("steering-textarea") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "关于片尾字幕我有个想法……" } });
    expect(textarea.value).toBe("关于片尾字幕我有个想法……");

    const file = new File(["image-bytes"], "clip.png", { type: "image/png" });
    fireEvent.paste(textarea, {
      clipboardData: { items: [{ type: "image/png", getAsFile: () => file }] },
    });
    await waitFor(() => expect(screen.getByText("clip.png")).toBeTruthy());
    expect(screen.getByTestId("steering-attachment")).toBeTruthy();

    fireEvent.click(screen.getByTestId("steering-tab-todo"));
    expect(screen.getByTestId("steering-todo-view")).toBeTruthy();
    fireEvent.click(screen.getByTestId("steering-tab-discussion"));
    expect((screen.getByTestId("steering-textarea") as HTMLTextAreaElement).value).toBe("关于片尾字幕我有个想法……");
    expect(screen.getByText("clip.png")).toBeTruthy();
    view.rerender(
      createElement(SteeringPanel, {
        projectKey: "proj_yanwen_ep3",
        roomId: "room_other",
        initialData: clone(SAMPLE2_DEFAULT_STEERING_DATA),
      }),
    );
    expect((screen.getByTestId("steering-textarea") as HTMLTextAreaElement).value).toBe("");
    view.rerender(
      createElement(SteeringPanel, {
        projectKey: "proj_yanwen_ep3",
        roomId: "room_main",
        initialData: clone(SAMPLE2_DEFAULT_STEERING_DATA),
      }),
    );
    expect((screen.getByTestId("steering-textarea") as HTMLTextAreaElement).value).toBe("关于片尾字幕我有个想法……");
    expect(screen.getByText("clip.png")).toBeTruthy();
  });

  it("S03b: room switch keeps the draft in the module-level projectKey:roomId store", async () => {
    const initial = clone(SAMPLE2_DEFAULT_STEERING_DATA);
    const view = render(
      createElement(SteeringPanel, { projectKey: "proj_yanwen_ep3", roomId: "room_a", initialData: initial }),
    );
    fireEvent.change(screen.getByTestId("steering-textarea"), { target: { value: "room-a 的草稿" } });
    const file = new File(["image-bytes"], "clip-a.png", { type: "image/png" });
    fireEvent.paste(screen.getByTestId("steering-textarea"), {
      clipboardData: { items: [{ type: "image/png", getAsFile: () => file }] },
    });
    await waitFor(() => expect(screen.getByText("clip-a.png")).toBeTruthy());

    view.rerender(createElement(SteeringPanel, { projectKey: "proj_yanwen_ep3", roomId: "room_b", initialData: initial }));
    expect((screen.getByTestId("steering-textarea") as HTMLTextAreaElement).value).toBe("");
    fireEvent.change(screen.getByTestId("steering-textarea"), { target: { value: "room-b 的草稿" } });
    expect((screen.getByTestId("steering-textarea") as HTMLTextAreaElement).value).toBe("room-b 的草稿");

    view.rerender(createElement(SteeringPanel, { projectKey: "proj_yanwen_ep3", roomId: "room_a", initialData: initial }));
    expect((screen.getByTestId("steering-textarea") as HTMLTextAreaElement).value).toBe("room-a 的草稿");
    expect(screen.getByText("clip-a.png")).toBeTruthy();
  });

  it("S04: composer height caps at 180, bottom is pinned, first message class exists, ⋯ menu starts closed", () => {
    expect(computeComposerHeight(100)).toBe(100);
    expect(computeComposerHeight(300)).toBe(180);
    const { container } = render(
      createElement(SteeringPanel, {
        projectKey: "proj_yanwen_ep3",
        roomId: "room_main",
        initialData: clone(SAMPLE2_DEFAULT_STEERING_DATA),
      }),
    );
    const textarea = screen.getByTestId("steering-textarea") as HTMLTextAreaElement;
    expect(textarea.style.maxHeight).toBe("180px");
    const shell = screen.getByTestId("steering-composer");
    expect(shell.style.flexDirection).toBe("column");
    expect(shell.style.justifyContent).toBe("flex-end");
    expect(container.querySelector(".sf-steering-first-message")).toBeTruthy();

    expect(screen.queryByTestId("steering-type-menu")).toBeNull();
    fireEvent.click(screen.getByTestId("steering-more-menu-button"));
    expect(screen.getByTestId("steering-type-menu").textContent).toContain("普通讨论");
    expect(screen.getByTestId("steering-type-menu").textContent).toContain("任务指派");
    expect(screen.getByTestId("steering-type-menu").textContent).toContain("决策请求");

    Object.defineProperty(textarea, "scrollHeight", { value: 300, configurable: true });
    fireEvent.change(textarea, { target: { value: "多行内容" } });
    expect(textarea.style.height).toBe("180px");
    expect(textarea.style.overflowY).toBe("auto");
  });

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
    expect(screen.getByTestId("context-card-stream-name").textContent).toBe("剧本工作线");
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
