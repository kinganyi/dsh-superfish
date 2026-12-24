// @vitest-environment jsdom
/**
 * SAMPLE-2 front-end — ForwardDialog / SelectionForwardToolbar / deliverable action tests.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ForwardDialog,
  SelectionForwardToolbar,
  registerSample2DeliverableActions,
  DELIVERABLES_FILE_ACTIONS_SLOT,
} from "../src/client/forward/index.ts";

interface Captured {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
}

function reply(data: unknown): unknown {
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, data }),
    text: async () => JSON.stringify({ ok: true, data }),
  };
}

function parseBody(init?: RequestInit): Record<string, unknown> | undefined {
  if (typeof init?.body === "string" && init.body.length > 0) {
    return JSON.parse(init.body) as Record<string, unknown>;
  }
  return undefined;
}

function installFetch(handler: (url: string, body: Record<string, unknown> | undefined) => unknown): Captured[] {
  const calls: Captured[] = [];
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = parseBody(init);
    calls.push({ url, method: (init?.method ?? "GET").toUpperCase(), body });
    const data = await handler(url, body);
    return reply(data);
  });
  vi.stubGlobal("fetch", fake);
  return calls;
}

const SOURCE_LABEL = "《言纹 · 第 3 集》 / 编剧阿纸";
const LONG_TEXT =
  "镜头一：清晨的潮汐书馆，镜头从金色鲸尾发夹慢慢推到女主眼睛。".repeat(12) + "镜头二：风声穿过海面。";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SelectionForwardToolbar", () => {
  it("F01: shows 转发给… for a non-empty selection and opens the dialog carrying the 300-character text", () => {
    expect(LONG_TEXT.length).toBeGreaterThanOrEqual(300);
    render(
      createElement(SelectionForwardToolbar, {
        selectedText: LONG_TEXT,
        sourceLabel: SOURCE_LABEL,
        sourceSessionUid: "sess_writer",
      }),
    );
    expect(screen.getByTestId("selection-forward-toolbar").textContent).toContain("转发给…");
    fireEvent.click(screen.getByTestId("selection-forward-button"));
    expect(screen.getByTestId("forward-dialog")).toBeTruthy();
    expect(screen.getByTestId("forward-selected-text").textContent).toBe(LONG_TEXT);
    expect(screen.getByRole("tab", { name: "发给伙伴" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "另一个会话" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "跨工具转达" })).toBeTruthy();
  });

  it("F01b: window.getSelection() non-empty + mouseup also reveals the toolbar", async () => {
    const selection = { toString: () => "选中的这一段话" };
    vi.spyOn(window, "getSelection").mockReturnValue(selection as unknown as Selection);
    render(createElement(SelectionForwardToolbar, { sourceLabel: SOURCE_LABEL }));
    expect(screen.queryByTestId("selection-forward-toolbar")).toBeNull();
    fireEvent.mouseUp(document.body);
    await waitFor(() => expect(screen.getByTestId("selection-forward-toolbar")).toBeTruthy());
    expect(screen.getByTestId("selection-forward-toolbar").textContent).toContain("转发给…");
  });
});

describe("ForwardDialog tab 1 — 发给伙伴", () => {
  it("F02: defaults to 分镜师老白, sends one to_peer request on double click with a stable requestId", async () => {
    const calls = installFetch(() => ({
      forwardId: "fwd_1",
      requestId: "x",
      mode: "sent_to_peer",
      deduplicated: false,
      receiptMessage: "已发送给分镜师老白",
    }));
    render(
      createElement(ForwardDialog, {
        open: true,
        selectedText: LONG_TEXT,
        sourceLabel: SOURCE_LABEL,
        sourceSessionUid: "sess_writer",
        onClose: () => {},
      }),
    );
    const peerSelect = screen.getByTestId("forward-peer-select") as HTMLSelectElement;
    expect(peerSelect.options[peerSelect.selectedIndex].textContent).toBe("分镜师老白");
    fireEvent.change(screen.getByTestId("forward-note-input"), { target: { value: "按这段改成 6 个镜头" } });

    const button = screen.getByTestId("forward-peer-send") as HTMLButtonElement;
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByTestId("forward-receipt")).toBeTruthy());
    expect(calls.length).toBe(1);
    expect(screen.getByTestId("forward-receipt").textContent).toContain("已发送给分镜师老白");

    const body = calls[0].body ?? {};
    expect(body.kind).toBe("to_peer");
    expect(body.targetBotId).toBe("bot_storyboard");
    expect(body.text).toBe(LONG_TEXT);
    expect(body.note).toBe("按这段改成 6 个镜头");
    expect(body.sourceLabel).toBe(SOURCE_LABEL);
    expect(body.sourceSessionUid).toBe("sess_writer");
    expect(typeof body.requestId).toBe("string");
    expect((body.requestId as string).length).toBeGreaterThan(4);
  });

  it("F02b: after a network failure the retry reuses the exact same requestId", async () => {
    const bodies: Record<string, unknown>[] = [];
    let attempt = 0;
    const fake = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      attempt += 1;
      bodies.push(parseBody(init) ?? {});
      if (attempt === 1) throw new Error("network down");
      return reply({
        forwardId: "fwd_2",
        requestId: "x",
        mode: "sent_to_peer",
        deduplicated: false,
        receiptMessage: "已发送",
      });
    });
    vi.stubGlobal("fetch", fake);
    render(
      createElement(ForwardDialog, {
        open: true,
        selectedText: LONG_TEXT,
        sourceLabel: SOURCE_LABEL,
        onClose: () => {},
      }),
    );
    fireEvent.click(screen.getByTestId("forward-peer-send"));
    await waitFor(() => expect(screen.getByTestId("forward-error")).toBeTruthy());
    fireEvent.click(screen.getByTestId("forward-peer-send"));
    await waitFor(() => expect(screen.getByTestId("forward-receipt")).toBeTruthy());
    expect(bodies.length).toBe(2);
    expect(bodies[0].requestId).toBe(bodies[1].requestId);
  });
});

describe("ForwardDialog tab 2 — 另一个会话 (draft first)", () => {
  it("F03: defaults to draft placement with immediateSend omitted; explicit checkbox adds immediateSend:true", async () => {
    const calls = installFetch((_url, body) => {
      if (body?.immediateSend === true) {
        return {
          forwardId: "fwd_3b",
          requestId: String(body.requestId),
          mode: "sent_to_session",
          targetSessionUid: "sess_poster",
          openSessionUrl: "/sessions/sess_poster",
          deduplicated: false,
          receiptMessage: "已发送到目标会话",
        };
      }
      return {
        forwardId: "fwd_3a",
        requestId: String(body?.requestId ?? ""),
        mode: "placed_in_draft",
        targetSessionUid: "sess_poster",
        draftText: `来自《言纹 · 第 3 集》 / 编剧阿纸 · 2026-12-25 01:00\n${LONG_TEXT}`,
        deduplicated: false,
        receiptMessage: "已放入目标输入框草稿",
      };
    });
    const onDone = vi.fn();
    render(
      createElement(ForwardDialog, {
        open: true,
        selectedText: LONG_TEXT,
        sourceLabel: SOURCE_LABEL,
        sourceSessionUid: "sess_writer",
        onClose: () => {},
        onDone,
      }),
    );
    fireEvent.click(screen.getByTestId("forward-tab-session"));
    expect(screen.getByTestId("forward-draft-notice").textContent).toBe(
      "将把 1 段对话放入目标会话输入框草稿，由你确认后再发（推荐，防发错窗）",
    );
    const checkbox = screen.getByTestId("forward-immediate-checkbox") as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    const targetSelect = screen.getByTestId("forward-session-select") as HTMLSelectElement;
    expect(targetSelect.options[targetSelect.selectedIndex].textContent).toBe("海报设计师阿蓝");

    fireEvent.click(screen.getByTestId("forward-session-send"));
    await waitFor(() => expect(screen.getByTestId("forward-draft-preview")).toBeTruthy());
    const first = calls.find((c) => c.body?.kind === "to_session");
    expect(first).toBeTruthy();
    expect(Object.prototype.hasOwnProperty.call(first?.body ?? {}, "immediateSend")).toBe(false);
    expect(first?.body?.targetSessionUid).toBe("sess_poster");
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(onDone.mock.calls[0][0].draftText).toContain(LONG_TEXT);
    expect(onDone.mock.calls[0][0].draftText).toContain(SOURCE_LABEL);
    expect(screen.getByTestId("forward-draft-preview").textContent).toContain(LONG_TEXT);

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(screen.getByTestId("forward-session-send").textContent).toBe("立即发送");
    fireEvent.click(screen.getByTestId("forward-session-send"));
    await waitFor(() => {
      const sessionCalls = calls.filter((c) => c.body?.kind === "to_session");
      expect(sessionCalls.length).toBe(2);
      expect(sessionCalls[1].body?.immediateSend).toBe(true);
    });
    expect(screen.getByTestId("forward-immediate-link").textContent).toContain("立即发送");
  });
});

describe("ForwardDialog tab 3 — 跨工具转达", () => {
  it("F04: shows generated transfer card and copy button becomes 已复制到剪贴板", async () => {
    const copyMarkdown = `### 跨工具转达卡\n来源：${SOURCE_LABEL}\n时间：2026-12-25 01:00\n\n正文：\n${LONG_TEXT}`;
    const calls = installFetch((_url, body) => {
      if (body?.kind === "cross_tool") {
        return {
          forwardId: "fwd_4",
          requestId: String(body.requestId),
          mode: "copy_card",
          copyMarkdown,
          deduplicated: false,
          receiptMessage: "转达卡已生成",
        };
      }
      return {};
    });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: { writeText } });

    render(
      createElement(ForwardDialog, {
        open: true,
        selectedText: LONG_TEXT,
        sourceLabel: SOURCE_LABEL,
        sourceSessionUid: "sess_writer",
        onClose: () => {},
      }),
    );
    fireEvent.click(screen.getByTestId("forward-tab-cross"));
    expect(calls).toHaveLength(0);
    expect(screen.getByTestId("cross-tool-card").textContent).toContain(SOURCE_LABEL);
    expect(screen.getByTestId("cross-tool-card").textContent).toContain(LONG_TEXT);

    fireEvent.click(screen.getByTestId("forward-copy-button"));
    await waitFor(() => expect(screen.getByTestId("forward-copy-button").textContent).toBe("已复制到剪贴板"));
    expect(calls.map((call) => call.body?.kind)).toEqual(["cross_tool"]);
    expect(screen.getByTestId("cross-tool-card").textContent).toBe(copyMarkdown);
    expect(writeText).toHaveBeenCalledWith(copyMarkdown);
  });

  it("F04b: falls back to hidden textarea + execCommand when navigator.clipboard is absent", async () => {
    installFetch(() => ({}));
    Object.defineProperty(window.navigator, "clipboard", { configurable: true, value: undefined });
    const exec = vi.fn(() => true);
    const originalExec = (document as unknown as { execCommand?: unknown }).execCommand;
    (document as unknown as { execCommand?: unknown }).execCommand = exec;
    try {
      render(
        createElement(ForwardDialog, {
          open: true,
          selectedText: LONG_TEXT,
          sourceLabel: SOURCE_LABEL,
          onClose: () => {},
        }),
      );
      fireEvent.click(screen.getByTestId("forward-tab-cross"));
      await waitFor(() => expect(screen.getByTestId("cross-tool-card")).toBeTruthy());
      fireEvent.click(screen.getByTestId("forward-copy-button"));
      await waitFor(() => expect(screen.getByTestId("forward-copy-button").textContent).toBe("已复制到剪贴板"));
      expect(exec).toHaveBeenCalledWith("copy");
      expect(screen.getByTestId("forward-copy-fallback")).toBeTruthy();
    } finally {
      (document as unknown as { execCommand?: unknown }).execCommand = originalExec;
    }
  });
});

describe("registerSample2DeliverableActions", () => {
  it("F05: injects deliverables.file.actions, returns an idempotent disposer, and never throws when inject throws", async () => {
    let disposed = 0;
    let slotName = "";
    let contribution: unknown;
    const ctx = {
      slots: {
        inject(name: string, factory: () => unknown) {
          slotName = name;
          contribution = factory();
          return () => {
            disposed += 1;
          };
        },
      },
    };
    const onCollect = vi.fn();
    const onSubmit = vi.fn();
    const dispose = registerSample2DeliverableActions(ctx, {
      onCollectToStudy: onCollect,
      onSubmitAsArtifact: onSubmit,
    });
    expect(slotName).toBe(DELIVERABLES_FILE_ACTIONS_SLOT);
    expect(typeof contribution).toBe("function");
    expect(() => dispose()).not.toThrow();
    expect(() => dispose()).not.toThrow();
    expect(disposed).toBe(1);

    render(createElement(contribution as never));
    expect(screen.getByText("收进书房")).toBeTruthy();
    expect(screen.getByText("提交为项目成果")).toBeTruthy();
    fireEvent.click(screen.getByText("收进书房"));
    await waitFor(() => expect(screen.getByText("已收进书房")).toBeTruthy());
    expect(onCollect).toHaveBeenCalledTimes(1);

    const throwingCtx = {
      slots: {
        inject: () => {
          throw new Error("host refused");
        },
      },
    };
    expect(() => registerSample2DeliverableActions(throwingCtx)).not.toThrow();
    const throwingRegisterCtx = {
      slots: {
        inject: (_name: string, factory: () => unknown) => factory(),
        register: () => {
          throw new Error("register failed");
        },
      },
    };
    expect(() => registerSample2DeliverableActions(throwingRegisterCtx)).not.toThrow();
  });
});
