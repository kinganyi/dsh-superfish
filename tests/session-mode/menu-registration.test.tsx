// @vitest-environment jsdom
/**
 * Native session context-menu registration + HMR-safe disposer tests for session mode.
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_MODE_ACTION_ID,
  SESSION_MODE_HOST_ID,
  SESSION_MODE_ICON_KEY,
  SESSION_MODE_MENU_ID,
  SessionModeDialogHost,
  SessionModeMenuIcon,
  closeSessionModeDialog,
  getSessionModeRequest,
  registerSessionModeMenu,
  type SessionModeDialogRequest,
} from "../../src/client/session-mode/index.ts";
import { registerNativeSlots } from "../../src/client/native-slots/registerNativeSlots.ts";

interface MenuContributionRecord {
  readonly id: string;
  readonly target: string;
  readonly order: number;
  readonly resolve: (
    target: { readonly sessionId?: unknown; readonly displayTitle?: unknown },
    signal?: AbortSignal,
  ) => readonly Record<string, unknown>[];
}

interface SlotRegistrationRecord {
  readonly slot: string;
  readonly options: Record<string, unknown>;
  readonly component: unknown;
}

function makeCtx(options: { readonly menus?: boolean } = {}) {
  const registrations: SlotRegistrationRecord[] = [];
  const contributions: MenuContributionRecord[] = [];
  const slotDisposed: string[] = [];
  const registerDisposed: string[] = [];
  let menuUnregisterCalls = 0;
  let menuRegisterCalls = 0;
  const slots = {
    inject(slot: string, factory: () => unknown) {
      const inner = factory();
      return () => {
        slotDisposed.push(slot);
        if (typeof inner === "function") (inner as () => void)();
      };
    },
    register(opts: Record<string, unknown>, component: unknown) {
      registrations.push({ slot: String(opts.name ?? ""), options: opts, component });
      return () => {
        registerDisposed.push(String(opts.key ?? opts.id ?? opts.name ?? ""));
      };
    },
  };
  const contextMenus = {
    register(contribution: MenuContributionRecord) {
      menuRegisterCalls += 1;
      contributions.push(contribution);
      return () => {
        menuUnregisterCalls += 1;
      };
    },
  };
  const commandUi = {
    register() {
      return () => {};
    },
    decorate() {
      return () => {};
    },
  };
  const ctx: Record<string, unknown> = {
    slots,
    commandUi,
    get(name: string) {
      if (name === "contextMenus") return options.menus === false ? undefined : contextMenus;
      if (name === "commandUi") return commandUi;
      return undefined;
    },
    effect(fn: () => unknown) {
      return fn();
    },
  };
  return {
    ctx,
    registrations,
    contributions,
    slotDisposed,
    registerDisposed,
    stats: () => ({
      menuUnregisterCalls,
      menuRegisterCalls,
      slotDisposed: [...slotDisposed],
      registerDisposed: [...registerDisposed],
    }),
  };
}

function okEnvelope(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: true, data, error: null, meta: { ts: "2026-12-31T00:00:00.000Z", durationMs: 1 } }),
  } as unknown as Response;
}

function stubDialogReads(hostSessionId: string): void {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/superfish/api/sessions/sync")) {
      return okEnvelope({ synced: 1, skippedArchived: 0, skippedSubagentOrBlank: 0 });
    }
    if (url.includes("/superfish/api/sessions")) {
      return okEnvelope([{
        sessionUid: "su-menu-1",
        host: "dsh",
        sessionId: hostSessionId,
        botId: "bot-1",
        botName: "本机",
        projectId: null,
        projectKey: null,
        streamId: null,
        parentSessionUid: null,
        cwd: "D:\\synthetic-work",
        title: "测试会话",
        status: "active",
        timelineSummary: null,
        openedAt: "2026-12-31T00:00:00.000Z",
        lastSeenAt: null,
        closedAt: null,
      }]);
    }
    if (url.includes("/superfish/api/agent-links/binding")) return okEnvelope({ binding: null });
    if (url.includes("/superfish/api/agent-links/catalog")) {
      return okEnvelope({ devices: [{ deviceId: "local", label: "本机", online: true }], entries: [], directReady: false, commandReady: false });
    }
    return okEnvelope(null);
  }));
}

afterEach(() => {
  cleanup();
  closeSessionModeDialog();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("registerSessionModeMenu — native session context-menu contribution", () => {
  it("registers order 700 at the bottom footer with a separator, no commandId/danger and a keyed icon", () => {
    const { ctx, contributions, registrations } = makeCtx();
    const dispose = registerSessionModeMenu(ctx);
    expect(contributions).toHaveLength(1);
    const contribution = contributions[0]!;
    expect(contribution.id).toBe(SESSION_MODE_MENU_ID);
    expect(contribution.target).toBe("session");
    expect(contribution.order).toBe(700);
    const actions = contribution.resolve({ sessionId: "s1", displayTitle: "测试会话" }, new AbortController().signal);
    expect(actions).toHaveLength(1);
    const action = actions[0]!;
    expect(action.id).toBe(SESSION_MODE_ACTION_ID);
    expect(action.label).toBe("会话模式");
    expect(action.afterContent).toBe(true);
    expect(action.separatorBefore).toBe(true);
    expect(action.commandId).toBeUndefined();
    expect(action.danger).toBeUndefined();
    expect(action.icon).toEqual({ key: SESSION_MODE_ICON_KEY });
    expect(typeof action.run).toBe("function");

    const iconReg = registrations.find((item) => item.options.name === "contextMenu.icon");
    expect(iconReg?.options).toEqual({ name: "contextMenu.icon", key: SESSION_MODE_ICON_KEY });
    const overlayReg = registrations.find((item) => item.options.name === "shell.overlay");
    expect(overlayReg?.options).toEqual({ name: "shell.overlay", id: SESSION_MODE_HOST_ID });
    expect(overlayReg?.component).toBe(SessionModeDialogHost);

    dispose();
  });

  it("renders the keyed icon as a 16px currentColor outline SVG", () => {
    const { container } = render(createElement(SessionModeMenuIcon, { icon: { key: SESSION_MODE_ICON_KEY } }));
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(svg?.getAttribute("width")).toBe("16");
    expect(svg?.getAttribute("height")).toBe("16");
    expect(svg?.getAttribute("fill")).toBe("none");
    expect(svg?.getAttribute("stroke")).toBe("currentColor");
    expect(svg?.querySelectorAll("circle").length).toBe(3);
  });

  it("opens the shell.overlay dialog host for the clicked session and renders through SfDialog", async () => {
    const { ctx, contributions } = makeCtx();
    stubDialogReads("s1");
    const dispose = registerSessionModeMenu(ctx);
    const action = contributions[0]!.resolve({ sessionId: "s1", displayTitle: "测试会话" })[0]!;
    (action.run as () => void)();
    const request: SessionModeDialogRequest | null = getSessionModeRequest();
    expect(request).toMatchObject({ hostSessionId: "s1", displayTitle: "测试会话" });
    expect(request?.seq).toBeGreaterThan(0);

    render(createElement(SessionModeDialogHost));
    await waitFor(() => expect(screen.getByTestId("session-mode-dialog")).toBeTruthy());
    expect(screen.getByTestId("sm-current-title").textContent).toBe("测试会话");
    expect(screen.getByRole("dialog")).toBeTruthy();
    dispose();
  });

  it("disposes menu contribution and both slot registrations, then re-registers cleanly (HMR)", () => {
    const { ctx, contributions, registrations, stats } = makeCtx();
    const dispose = registerSessionModeMenu(ctx);
    expect(contributions).toHaveLength(1);
    expect(registrations).toHaveLength(2);
    dispose();
    const afterDispose = stats();
    expect(afterDispose.menuUnregisterCalls).toBe(1);
    expect(afterDispose.slotDisposed.sort()).toEqual(["contextMenu.icon", "shell.overlay"]);
    expect(afterDispose.registerDisposed.sort()).toEqual(["superfish-session-mode-host", SESSION_MODE_ICON_KEY].sort());

    dispose();
    expect(stats().menuUnregisterCalls).toBe(1);

    expect(() => {
      const disposeAgain = registerSessionModeMenu(ctx);
      expect(contributions).toHaveLength(2);
      expect(registrations).toHaveLength(4);
      disposeAgain();
    }).not.toThrow();
    expect(stats().menuUnregisterCalls).toBe(2);
  });

  it("skips the menu safely when contextMenus is absent while still mounting icon and dialog host", () => {
    const { ctx, contributions, registrations } = makeCtx({ menus: false });
    let dispose: () => void = () => {};
    expect(() => { dispose = registerSessionModeMenu(ctx); }).not.toThrow();
    expect(contributions).toHaveLength(0);
    expect(registrations.map((item) => item.options.name).sort()).toEqual(["contextMenu.icon", "shell.overlay"]);
    expect(() => dispose()).not.toThrow();
  });

  it("rides registerNativeSlots disposer so contextMenus unregister is released with the plugin lifecycle", () => {
    const { ctx, contributions, stats } = makeCtx();
    const disposeNative = registerNativeSlots(ctx);
    expect(contributions.some((item) => item.id === SESSION_MODE_MENU_ID && item.order === 700)).toBe(true);
    disposeNative();
    expect(stats().menuUnregisterCalls).toBe(1);
  });
});
