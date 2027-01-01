// @vitest-environment jsdom
/**
 * W2-D — production adapter behaviour against the real API paths: message forward text
 * resolution, deliverable file actions and the safe onboarding option subset.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DeliverableFileActionsSlot,
  DeliverableReviewFileActionsSlot,
  registerNativeDeliverableActions,
} from "../src/client/forward/registerDeliverableActions.ts";
import {
  AssistantMessageForwardAction,
  UserMessageForwardAction,
  readMessageTextFromChatSnapshot,
} from "../src/client/native-slots/MessageForwardAction.tsx";
import { resetNativeSessionLinkCache } from "../src/client/native-slots/sessionLink.ts";
import { registerOnboardingEntries } from "../src/client/onboarding/registerOnboarding.ts";

interface CapturedCall {
  readonly url: string;
  readonly method: string;
  readonly body: Record<string, unknown> | undefined;
}

function installFetch(handler: (url: string, init?: RequestInit) => unknown): CapturedCall[] {
  const calls: CapturedCall[] = [];
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let body: Record<string, unknown> | undefined;
    if (typeof init?.body === "string" && init.body.length > 0) body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ url, method: (init?.method ?? "GET").toUpperCase(), body });
    const data = await handler(url, init);
    return { ok: true, status: 200, json: async () => ({ ok: true, data }), text: async () => JSON.stringify({ ok: true, data }) };
  });
  vi.stubGlobal("fetch", fake);
  return calls;
}

function makeBot(botId: string, name: string, sessionUid: string): Record<string, unknown> {
  return {
    botId, name, helmetColor: "#1f4fd8", sessionUid, deviceLabel: "本机", agentLabel: "DSH 原生",
    modelLabel: "deepseek-flash", status: "idle", currentTaskText: "没有任务",
    runtimeSource: "inherited", runtimeSourceLabel: "继承自会话设置", locationHint: "本机会话",
  };
}

function makeCard(): Record<string, unknown> {
  return {
    projectKey: "proj_live_1", projectName: "潮汐现场项目", streamId: "stream_live_1", streamName: "主线",
    bot: makeBot("bot_live_1", "现场编剧", "sess_live_1"),
    peers: [makeBot("bot_live_2", "现场分镜", "sess_live_2")],
    availableTargets: [], sessionTitle: "现场会话",
  };
}

function installLiveFetch(): CapturedCall[] {
  return installFetch((url) => {
    if (url.endsWith("/superfish/api/n1/projects")) return [{ id: "p_live_1", name: "潮汐现场项目" }];
    if (url.includes("/superfish/api/n1/projects/p_live_1/sessions")) {
      return [{ sessionUid: "sess_live_1", hostSessionId: "host-live-1", name: "现场会话" }];
    }
    if (url.includes("/superfish/api/v3/context-card")) return makeCard();
    if (url.endsWith("/superfish/api/library")) return { saved: true, id: "lib_live_1" };
    if (url.endsWith("/superfish/api/v3/artifacts/from-presented-ref")) return { saved: true, deliveryId: "dlv_live_1" };
    if (url.endsWith("/superfish/api/n1/knowledge/docs")) return { id: "doc:doc_live_1", title: "交付文件" };
    return {};
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetNativeSessionLinkCache();
});

describe("MessageForwardAction — reads the real message text, never sends an empty message", () => {
  const snapshot = {
    nodes: {
      values: () => [
        {
          kind: "assistant-step",
          data: {
            blocks: [{ kind: "text", text: "初步想法" }],
            finalNode: {
              messageId: "m-assist-1",
              blocks: [
                { kind: "reasoning", text: "思考不该转" },
                { kind: "text", text: "这是助手回复的正文" },
                { kind: "tool-call", text: "不该转" },
              ],
            },
          },
        },
        { kind: "user", data: { messageId: "m-user-1", content: [{ type: "text", text: "这是用户的问题" }] } },
      ],
    },
  };
  const useChat = (selector: (value: unknown) => unknown): unknown => selector(snapshot);

  it("extracts assistant text (no reasoning/tool) and opens ForwardDialog with the full text", () => {
    expect(readMessageTextFromChatSnapshot(snapshot, "m-assist-1", "assistant")).toBe("这是助手回复的正文");
    expect(readMessageTextFromChatSnapshot(snapshot, "m-user-1", "user")).toBe("这是用户的问题");
    render(createElement(AssistantMessageForwardAction, { messageId: "m-assist-1", useChat }));
    fireEvent.click(screen.getByTestId("message-forward-assistant-button"));
    expect(screen.getByTestId("session-forward-source-card").textContent).toContain("这是助手回复的正文");
  });

  it("user message action uses the user message text; missing text shows a notice and opens no dialog", () => {
    render(createElement(UserMessageForwardAction, { messageId: "m-user-1", useChat }));
    fireEvent.click(screen.getByTestId("message-forward-user-button"));
    expect(screen.getByTestId("session-forward-source-card").textContent).toContain("这是用户的问题");
    cleanup();

    const calls = installFetch(() => ({}));
    render(createElement(AssistantMessageForwardAction, { messageId: "missing", useChat: () => "" as unknown }));
    fireEvent.click(screen.getByTestId("message-forward-assistant-button"));
    expect(screen.getByTestId("message-forward-assistant-notice").textContent).toContain("没能读到这条消息的原文");
    expect(screen.queryByTestId("session-forward-dialog")).toBeNull();
    expect(calls.length).toBe(0);
  });
});

describe("DeliverableFileActionsSlot — IN-019 forward-only official icon action", () => {
  const ACTION_URL = "api/present.open?sessionId=host-live-1&seq=3&index=0";

  it("renders ONLY the native 转发 icon button (no 收进书房 / 提交为成果) and makes zero mount requests", () => {
    const calls = installLiveFetch();
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false }));
    expect(screen.getByTestId("native-deliverable-actions")).not.toBeNull();
    expect(screen.getByTestId("native-deliverable-forward").getAttribute("aria-label")).toBe("转发");
    expect(screen.getByTestId("native-deliverable-forward").textContent).toBe("");
    expect(screen.getByTestId("native-deliverable-forward").querySelector("svg")).not.toBeNull();
    expect(screen.queryByTestId("native-deliverable-collect")).toBeNull();
    expect(screen.queryByTestId("native-deliverable-submit")).toBeNull();
    expect(screen.queryByText("收进书房")).toBeNull();
    expect(screen.queryByText("存到项目资料")).toBeNull();
    expect(screen.queryByText("提交为成果")).toBeNull();
    expect(calls.length).toBe(0);
  });

  it("available=false keeps 转发 rendered and enabled (O4); pending=true disables it", () => {
    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: false, pending: false }));
    expect((screen.getByTestId("native-deliverable-forward") as HTMLButtonElement).disabled).toBe(false);
    cleanup();

    render(createElement(DeliverableFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: true }));
    expect((screen.getByTestId("native-deliverable-forward") as HTMLButtonElement).disabled).toBe(true);
  });

  it("review variant also renders ONLY 转发 and opens 转到会话 dialog resolving real file path", async () => {
    const calls = installFetch((url) => {
      if (url.endsWith("/superfish/api/sessions")) {
        return [
          { sessionId: "host-live-1", sessionUid: "sess_live_1", status: "active", host: "dsh", title: "源会话" },
          { sessionId: "host-other-9", sessionUid: "sess_other_9", status: "active", host: "dsh", title: "目标会话" },
        ];
      }
      if (url.includes("/artifacts/resolve-presented-ref")) {
        return { resolved: true, fileName: "方案.md", absolutePath: "D:\\work\\方案.md", relativePath: "方案.md" };
      }
      return {};
    });
    render(createElement(DeliverableReviewFileActionsSlot, { actionUrl: ACTION_URL, available: true, pending: false }));
    expect(screen.queryByTestId("native-deliverable-collect")).toBeNull();
    expect(screen.queryByTestId("native-deliverable-submit")).toBeNull();
    fireEvent.click(screen.getByTestId("native-deliverable-forward"));
    await screen.findByTestId("session-forward-source-card");
    await waitFor(() => expect(screen.getByTestId("session-forward-source-card").textContent).toContain("方案.md"));
    expect(screen.getByTestId("session-forward-source-card").textContent).toContain("D:\\work\\方案.md");
    expect(screen.queryByText("发给伙伴")).toBeNull();
    // Source session host-live-1 (parsed from actionUrl) is excluded; target session is offered.
    await waitFor(() => {
      const ids = Array.from(document.querySelectorAll('[data-testid="session-forward-item"]')).map((n) => n.getAttribute("data-session-id"));
      expect(ids).toContain("host-other-9");
      expect(ids).not.toContain("host-live-1");
    });
    expect(calls.filter((c) => c.url.includes("/context-card")).length).toBe(0);
    expect(calls.filter((c) => c.url.includes("from-presented-ref") || c.url.includes("knowledge/docs")).length).toBe(0);
  });

  it("registerNativeDeliverableActions registers both slots with the native ids and a safe disposer", () => {
    const registered: Array<{ slot: string; options: Record<string, unknown> }> = [];
    let disposed = 0;
    const ctx = {
      slots: {
        inject(slot: string, factory: () => unknown) {
          factory();
          return () => { disposed += 1; };
        },
        register(options: Record<string, unknown>) {
          registered.push({ slot: String(options.name), options });
          return () => {};
        },
      },
    };
    const dispose = registerNativeDeliverableActions(ctx);
    expect(registered.map((r) => [r.slot, r.options.id, r.options.order])).toEqual([
      ["deliverables.file.actions", "superfish-artifact-actions", 60],
      ["deliverables.review.file.actions", "superfish-changed-file-actions", 60],
    ]);
    dispose();
    dispose();
    expect(disposed).toBe(2);
  });
});

describe("registerOnboardingEntries — 3.0 safe default subset and opt-in legacy switches", () => {
  function makeCtx() {
    const slots: string[] = [];
    const registered: Array<Record<string, unknown>> = [];
    const ctx = {
      slots: {
        inject(slot: string, factory: () => unknown) {
          slots.push(slot);
          return factory();
        },
        register(options: Record<string, unknown>) {
          registered.push(options);
          return () => {};
        },
      },
      commandUi: { register: () => () => {} },
    };
    return { ctx, slots, registered };
  }

  it("defaults to commandview + commandUi + dock cards only (no input.left / input.overlay)", () => {
    const { ctx, slots } = makeCtx();
    const dispose = registerOnboardingEntries(ctx);
    expect(slots).toContain("conversation.chat.commandview");
    expect(slots).toContain("conversation.input.dock");
    expect(slots).not.toContain("conversation.input.left");
    expect(slots).not.toContain("conversation.input.overlay");
    dispose();
  });

  it("explicit enableComposerLeftButton / enableInputOverlay restore the old seats", () => {
    const { ctx, slots } = makeCtx();
    const dispose = registerOnboardingEntries(ctx, { enableComposerLeftButton: true, enableInputOverlay: true });
    expect(slots).toContain("conversation.input.left");
    expect(slots).toContain("conversation.input.overlay");
    dispose();
  });
});
