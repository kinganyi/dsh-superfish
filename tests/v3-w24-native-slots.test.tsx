// @vitest-environment jsdom
/**
 * W2-D — registerNativeSlots production entry: slot matrix, disposer, selection forward,
 * session context card states and the /sf-init command view.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, Fragment } from "react";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerNativeSlots } from "../src/client/native-slots/registerNativeSlots.ts";
import { SessionContextCardSlot } from "../src/client/native-slots/SessionContextCardSlot.tsx";
import { setActiveHostDraftWriter } from "../src/client/forward/hostDraftWriter.ts";
import { SelectionForwardSlot } from "../src/client/native-slots/SelectionForwardSlot.tsx";
import { resetNativeSessionLinkCache } from "../src/client/native-slots/sessionLink.ts";
import {
  SfInitCommandView,
  SfInitWizardHost,
  closeSfInitWizard,
} from "../src/client/onboarding/registerSfInitCommand.ts";

interface CapturedCall {
  readonly url: string;
  readonly method: string;
  readonly body: Record<string, unknown> | undefined;
}

function responseOf(data: unknown): unknown {
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, data }),
    text: async () => JSON.stringify({ ok: true, data }),
  };
}

function installFetch(handler: (url: string, init?: RequestInit) => unknown): CapturedCall[] {
  const calls: CapturedCall[] = [];
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let body: Record<string, unknown> | undefined;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = undefined;
      }
    }
    calls.push({ url, method: (init?.method ?? "GET").toUpperCase(), body });
    const data = await handler(url, init);
    return responseOf(data);
  });
  vi.stubGlobal("fetch", fake);
  return calls;
}

function makeBot(botId: string, name: string, sessionUid: string): Record<string, unknown> {
  return {
    botId,
    name,
    helmetColor: "#1f4fd8",
    sessionUid,
    deviceLabel: "本机",
    agentLabel: "DSH 原生",
    modelLabel: "deepseek-flash",
    status: "idle",
    currentTaskText: "没有任务",
    runtimeSource: "inherited",
    runtimeSourceLabel: "继承自会话设置",
    locationHint: "本机会话",
  };
}

function makeCard(projectName: string, sessionUid: string, botName: string): Record<string, unknown> {
  return {
    projectKey: "proj_live_1",
    projectName,
    streamId: "stream_live_1",
    streamName: "主线",
    bot: makeBot("bot_live_1", botName, sessionUid),
    peers: [makeBot("bot_live_2", "现场分镜", "sess_live_2")],
    availableTargets: [],
    availableStreams: [{ streamId: "stream_live_1", streamName: "主线" }],
    sessionTitle: "现场会话",
  };
}

interface SlotRegistration {
  readonly slot: string;
  readonly options: Record<string, unknown>;
  readonly component: unknown;
}

function makeSlotsCtx() {
  const registrations: SlotRegistration[] = [];
  const commands: Array<Record<string, unknown>> = [];
  let injectDone = 0;
  let registerDisposed = 0;
  let commandDisposed = 0;
  const ctx: Record<string, unknown> = {
    slots: {
      inject(slot: string, factory: () => unknown) {
        const inner = factory();
        let done = false;
        return () => {
          if (done) return;
          done = true;
          injectDone += 1;
          if (typeof inner === "function") (inner as () => void)();
        };
      },
      register(options: Record<string, unknown>, component: unknown) {
        registrations.push({ slot: String(options.name ?? ""), options, component });
        return () => {
          registerDisposed += 1;
        };
      },
    },
    commandUi: {
      register(contribution: Record<string, unknown>) {
        commands.push(contribution);
        return () => {
          commandDisposed += 1;
        };
      },
    },
    get(name: string) {
      return name === "commandUi" ? ctx.commandUi : undefined;
    },
    effect(fn: () => unknown) {
      return fn();
    },
  };
  return {
    ctx,
    registrations,
    commands,
    stats: () => ({ injectDone, registerDisposed, commandDisposed }),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetNativeSessionLinkCache();
  closeSfInitWizard();
  setActiveHostDraftWriter(null);
});

describe("registerNativeSlots — full slot matrix and disposer", () => {
  it("registers every native slot with the agreed id/key and never touches the L1 id or banned keys", () => {
    const { ctx, registrations, commands } = makeSlotsCtx();
    const dispose = registerNativeSlots(ctx);

    const bySlot = (slot: string): SlotRegistration[] => registrations.filter((r) => r.slot === slot);
    const context = bySlot("conversation.session.panel.section");
    // owner IN-2026-12-28-006：未经设计打磨的会话上下文弹层卡片先隐藏，不在此槽位注册
    expect(context).toHaveLength(0);
    expect(registrations.some((r) => r.options.id === "superfish-context")).toBe(false);
    expect(registrations.some((r) => r.options.id === "superfish-session-context-card")).toBe(false);

    expect(bySlot("conversation.chat.selection-actions")[0]!.options).toMatchObject({
      id: "superfish-selection-forward",
      order: 40,
    });
    expect(bySlot("conversation.chat.assistant-actions")[0]!.options).toMatchObject({
      id: "superfish-forward-assistant-message",
      order: 40,
    });
    expect(bySlot("conversation.chat.user-actions")[0]!.options).toMatchObject({
      id: "superfish-forward-user-message",
      order: 40,
    });
    expect(bySlot("deliverables.file.actions")[0]!.options).toMatchObject({
      id: "superfish-artifact-actions",
      order: 60,
    });
    expect(bySlot("deliverables.review.file.actions")[0]!.options).toMatchObject({
      id: "superfish-changed-file-actions",
      order: 60,
    });
    expect(bySlot("conversation.chat.commandview").map((r) => r.options.key).sort()).toEqual(["sf-ingest", "sf-init"]);
    expect(bySlot("conversation.input.dock").map((r) => r.options.id).sort()).toEqual([
      "superfish-ingest-picker-host",
      "superfish-ingest-runs",
      "superfish-sf-init-wizard-host",
    ]);
    expect(bySlot("conversation.input.left")).toHaveLength(0);
    expect(bySlot("conversation.input.overlay")).toHaveLength(0);
    expect(registrations.some((r) => r.options.id === "superfish-case-tag")).toBe(false);
    expect(registrations.every((r) => r.options.key !== "present" && r.options.key !== "quote")).toBe(true);
    expect(commands.map((c) => c.name).sort()).toEqual(["sf-ingest", "sf-init"]);
  });

  it("is idempotent per ctx, calls both inject and register disposers, and repeated dispose is a no-op", () => {
    const { ctx, registrations, commands, stats } = makeSlotsCtx();
    const dispose = registerNativeSlots(ctx);
    expect(registerNativeSlots(ctx)).toBe(dispose);
    expect(registrations.length).toBeGreaterThan(0);
    expect(commands.length).toBe(2);

    const before = stats();
    expect(before.registerDisposed).toBe(0);
    dispose();
    const after = stats();
    expect(after.registerDisposed).toBe(registrations.length);
    expect(after.commandDisposed).toBe(commands.length);
    expect(after.injectDone).toBeGreaterThan(0);
    dispose();
    expect(stats()).toEqual(after);
  });

  it("isolates a throwing seat and accepts a ctx without slots", () => {
    const throwing = {
      slots: {
        inject() {
          throw new Error("no seat in this host");
        },
      },
      commandUi: { register() { throw new Error("duplicate command"); } },
    };
    expect(() => registerNativeSlots(throwing)).not.toThrow();
    expect(() => registerNativeSlots(null)).not.toThrow();
    expect(() => registerNativeSlots({})).not.toThrow();
  });
});

describe("SelectionForwardSlot — slot props readText / clearSelection / dismiss", () => {
  const LONG_TEXT = "镜头一：清晨的潮汐书馆，镜头从金色鲸尾发夹慢慢推到女主眼睛。".repeat(12);

  function installForwardFetch(): CapturedCall[] {
    return installFetch((url) => {
      if (url.endsWith("/superfish/api/n1/projects")) return [{ id: "p_live_1", name: "潮汐现场项目" }];
      if (url.includes("/superfish/api/n1/projects/p_live_1/sessions")) {
        return [{ sessionUid: "sess_live_1", hostSessionId: "host-live-1", name: "现场会话" }];
      }
      if (url.includes("/superfish/api/v3/context-card")) return makeCard("潮汐现场项目", "sess_live_1", "现场编剧");
      if (url.endsWith("/superfish/api/v3/w24-forward/deliver")) {
        return { status: "queued", requestId: "rq", targetSessionUid: "sess_live_1", message: "已进入投递队列", attemptedAt: "2026-12-27T00:00:00.000Z" };
      }
      return {};
    });
  }

  it("转发文本按钮无预览、样式对齐官方引用文本，点开后转到会话把完整原文放入目标草稿并清理选区", async () => {
    const sessionRows = [
      { sessionId: "host-live-1", sessionUid: "sess_live_1", host: "dsh", title: "现场会话", status: "active" },
      { sessionId: "host-target-9", sessionUid: "sess_live_2", host: "dsh", title: "目标分镜会话", botName: "现场分镜", status: "active" },
    ];
    installFetch((url) => {
      if (url.includes("/superfish/api/sessions")) return sessionRows;
      return {};
    });
    const clearSelection = vi.fn();
    const dismiss = vi.fn();
    const writer = vi.fn(async () => ({ ok: true as const, via: "host" as const, message: "已放入目标输入框草稿" }));
    setActiveHostDraftWriter(writer);
    render(createElement(SelectionForwardSlot, { readText: () => LONG_TEXT, clearSelection, dismiss, sessionId: "host-live-1" }));

    expect(screen.queryByTestId("selection-forward-slot-preview")).toBeNull();
    const btn = screen.getByTestId("selection-forward-slot-button");
    expect(btn.textContent).toBe("转发文本");
    expect(btn.getAttribute("aria-label")).toBe("转发文本");

    fireEvent.click(btn);
    expect(screen.getByText("转到会话")).toBeTruthy();
    expect(screen.queryByText("发给伙伴")).toBeNull();
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBe(1));
    fireEvent.click(screen.getAllByTestId("session-forward-item")[0]!);
    fireEvent.click(screen.getByTestId("session-forward-draft"));
    await waitFor(() => expect(clearSelection).toHaveBeenCalledTimes(1));
    expect(dismiss).toHaveBeenCalledTimes(1);
    expect(writer).toHaveBeenCalledTimes(1);
    expect(writer.mock.calls[0]![0]).toBe("host-target-9");
    expect(String(writer.mock.calls[0]![1])).toContain(LONG_TEXT);
    expect(screen.queryByTestId("session-forward-body")).toBeNull();
  });

  it("shows a clear Chinese hint and makes no network request when readText() is null or empty", () => {
    const calls = installFetch(() => ({}));
    render(createElement(SelectionForwardSlot, { readText: () => null, clearSelection: vi.fn(), dismiss: vi.fn(), sessionId: "host-live-1" }));
    expect(screen.getByTestId("selection-forward-slot-empty").textContent).toContain("没有读到选中的文字");
    expect(screen.queryByTestId("selection-forward-slot-button")).toBeNull();
    expect(calls.length).toBe(0);
    cleanup();

    render(createElement(SelectionForwardSlot, { readText: () => "   ", clearSelection: vi.fn(), dismiss: vi.fn() }));
    expect(screen.getByTestId("selection-forward-slot-empty").textContent).toContain("没有读到选中的文字");
    expect(calls.length).toBe(0);
  });
});

describe("SessionContextCardSlot — host sessionId resolution and neutral states", () => {
  it("resolves host sessionId to the real session uid and renders the real loaded card (never the sample default)", async () => {
    const calls = installFetch((url) => {
      if (url.endsWith("/superfish/api/n1/projects")) return [{ id: "p_live_1", name: "潮汐现场项目" }];
      if (url.includes("/superfish/api/n1/projects/p_live_1/sessions")) {
        return [{ sessionUid: "sess_live_1", hostSessionId: "host-live-1", name: "现场会话" }];
      }
      if (url.includes("/superfish/api/v3/context-card")) return makeCard("潮汐现场项目", "sess_live_1", "现场编剧");
      return {};
    });
    render(createElement(SessionContextCardSlot, { sessionId: "host-live-1" }));
    await screen.findByTestId("context-card");
    expect(screen.getByTestId("context-card").textContent).toContain("潮汐现场项目");
    expect(screen.getByTestId("context-card").textContent).toContain("现场编剧");
    expect(screen.getByTestId("context-card").textContent).not.toContain("言纹");
    const cardCalls = calls.filter((c) => c.url.includes("/context-card"));
    expect(cardCalls).toHaveLength(1);
    expect(cardCalls[0]!.url).toContain("sess_live_1");
    expect(cardCalls[0]!.url).not.toContain("sess_writer");
  });

  it("shows the neutral not-bound state for an unresolved host sessionId and retries on demand", async () => {
    let bound = false;
    const calls = installFetch((url) => {
      if (url.endsWith("/superfish/api/n1/projects")) {
        return bound ? [{ id: "p_live_1", name: "潮汐现场项目" }] : [];
      }
      if (url.includes("/superfish/api/n1/projects/p_live_1/sessions")) {
        return [{ sessionUid: "sess_live_1", hostSessionId: "host-unbound", name: "现场会话" }];
      }
      if (url.includes("/superfish/api/v3/context-card")) return makeCard("潮汐现场项目", "sess_live_1", "现场编剧");
      return {};
    });
    render(createElement(SessionContextCardSlot, { sessionId: "host-unbound" }));
    await screen.findByTestId("session-context-card-unbound");
    expect(screen.getByTestId("session-context-card-unbound").textContent).toBe("当前会话尚未绑定项目伙伴信息");
    expect(screen.queryByTestId("context-card")).toBeNull();
    expect(calls.some((c) => c.url.includes("/context-card"))).toBe(false);

    bound = true;
    fireEvent.click(screen.getByTestId("session-context-card-retry"));
    await screen.findByTestId("context-card");
    expect(screen.getByTestId("context-card").textContent).toContain("潮汐现场项目");
  });

  it("shows a human error with a retry button when the bound session's context card fails", async () => {
    installFetch((url) => {
      if (url.endsWith("/superfish/api/n1/projects")) return [{ id: "p_live_1", name: "潮汐现场项目" }];
      if (url.includes("/superfish/api/n1/projects/p_live_1/sessions")) {
        return [{ sessionUid: "sess_live_1", hostSessionId: "host-error", name: "现场会话" }];
      }
      if (url.includes("/superfish/api/v3/context-card")) throw new Error("network down");
      return {};
    });
    render(createElement(SessionContextCardSlot, { sessionId: "host-error" }));
    await screen.findByTestId("session-context-card-error");
    expect(screen.getByTestId("session-context-card-error").textContent).toContain("会话上下文读取失败");
    expect(screen.getByTestId("session-context-card-retry").textContent).toBe("重新读取");
  });
});

describe("/sf-init — command view opens the shared SfDialog wizard", () => {
  it("renders the honest summary with text >= 15px and opens a role=dialog wizard without claiming success", async () => {
    render(createElement(Fragment, null, createElement(SfInitCommandView), createElement(SfInitWizardHost)));
    const view = screen.getByTestId("sf-init-commandview");
    expect(view.textContent).toContain("新用户初始化");
    expect(view.textContent).toContain("打开初始化向导");
    expect(Number.parseFloat(view.style.fontSize)).toBeGreaterThanOrEqual(15);
    expect(view.textContent).not.toContain("初始化完成");

    fireEvent.click(screen.getByTestId("sf-init-open-wizard"));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
    expect(screen.getByRole("dialog").textContent).toContain("新用户初始化向导");
    expect(screen.getByTestId("onboarding-wizard")).toBeTruthy();
  });
});

describe("native-slot UI hygiene — font size >= 15px and zero copy-lint hard violations", () => {
  const root = process.cwd();
  const files = [
    "src/client/native-slots/SessionContextCardSlot.tsx",
    "src/client/native-slots/SelectionForwardSlot.tsx",
    "src/client/forward/SessionForwardDialog.tsx",
    "src/client/native-slots/MessageForwardAction.tsx",
    "src/client/surface-dsh/ContextCard.tsx",
    "src/client/surface-dsh/BatchRuntimeDialog.tsx",
    "src/client/onboarding/registerSfInitCommand.ts",
    "src/client/onboarding/registerOnboarding.ts",
    "src/client/onboarding/IngestProgressCard.tsx",
    "src/client/onboarding/OnboardingWizard.tsx",
    "src/client/onboarding/styles.ts",
  ];

  it("declares no sub-15px font-size in the newly registered UI sources", () => {
    for (const file of files) {
      const text = readFileSync(join(root, file), "utf8");
      for (const match of text.matchAll(/fontSize:\s*(\d+)/g)) {
        expect(Number(match[1]), `${file}: fontSize ${match[1]}`).toBeGreaterThanOrEqual(15);
      }
      for (const match of text.matchAll(/font-size:\s*(\d+)px/g)) {
        expect(Number(match[1]), `${file}: font-size ${match[1]}`).toBeGreaterThanOrEqual(15);
      }
    }
  });

  it("passes copy-lint with zero hard violations for these UI sources", () => {
    const output = execFileSync(
      process.execPath,
      ["scripts/copy-lint.mjs", "--files", files.join(",")],
      { cwd: root, encoding: "utf8" },
    );
    expect(output).toContain("阻断违规: 0 项");
  });
});
