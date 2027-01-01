// @vitest-environment jsdom
/**
 * m6x-host — session mode context-menu late injection + hot remount + dialog feedback.
 *
 * These are behavioural tests: they mount the production registerSessionModeMenu /
 * registerNativeSlots against the REAL Cordis Context from the DSH source tree and the REAL
 * host MenuRegistry (compiled `lib/types/client/registry.js`), so the host's own `target.value`
 * unwrapping, duplicate-contribution rejection and provider lifetime are exercised rather than a
 * hand-written registry double. Only the surrounding client services (slots, locale, shortcuts)
 * are minimal service doubles.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SESSION_MODE_ICON_KEY,
  SESSION_MODE_MENU_ID,
  SessionModeDialogHost,
  SessionModeMenuIcon,
  closeSessionModeDialog,
  getSessionModeRequest,
  openSessionModeDialog,
  registerSessionModeMenu,
} from "../src/client/session-mode/index.ts";
import { registerNativeSlots } from "../src/client/native-slots/registerNativeSlots.ts";
import { PANEL_LABEL, PANEL_RAIL_ORDER, apply, createMainWithWorkspace } from "../src/client/index.tsx";
import { installSoulShellMockFetch } from "./soul-shell-mock-fetch";

const HERE = dirname(fileURLToPath(import.meta.url));
const DSH_SOURCE_DIR = process.env.DSH_SOURCE;
if (!DSH_SOURCE_DIR) throw new Error("DSH_SOURCE environment variable is required");
const DSH_ROOT = resolve(DSH_SOURCE_DIR);
const nativeRequire = createRequire(import.meta.url);
const { Context } = nativeRequire(join(DSH_ROOT, "vendor", "cordis", "lib", "index.js")) as {
  Context: new () => any;
};
const { MenuRegistry } = nativeRequire(join(
  DSH_ROOT,
  "packages",
  "client",
  "ui-context-menu",
  "lib",
  "types",
  "client",
  "registry.js",
)) as {
  MenuRegistry: new (
    failed: (message?: string) => void,
    timeoutMs: () => number | undefined,
  ) => {
    readonly registeredKinds: unknown;
    register(contribution: Record<string, unknown>): () => void;
    resolve(target: { readonly kind: string; readonly value: unknown }): {
      readonly source: { getSnapshot(): readonly Record<string, unknown>[] };
      readonly ready: Promise<void>;
      select(id: string): void;
      dispose(): void;
    };
    dispose(): void;
  };
};

/** Real host registry + the public ContextMenus surface our registrar may touch. */
function createHostMenuService() {
  const errors: Array<string | undefined> = [];
  const registry = new MenuRegistry((message) => { errors.push(message); }, () => 1000);
  const counts = { registered: 0, unregistered: 0 };
  return {
    active: { getSnapshot: () => null, subscribe: () => () => {} },
    opener: { getSnapshot: () => null, subscribe: () => () => {} },
    registeredKinds: registry.registeredKinds,
    notify: () => {},
    close: () => {},
    open: () => {},
    register(contribution: Record<string, unknown>) {
      counts.registered += 1;
      const unregister = registry.register(contribution);
      return () => {
        counts.unregistered += 1;
        unregister();
      };
    },
    resolve(target: { readonly kind: string; readonly value: unknown }) {
      return registry.resolve(target);
    },
    __registry: registry,
    __errors: errors,
    __counts: counts,
  };
}

/** Minimal slots service that rejects duplicate active keyed registrations like the host. */
function createSlotsService() {
  interface Record {
    readonly slot: string;
    readonly identity: string;
    readonly options: Record<string, unknown>;
    readonly component: unknown;
    disposed: boolean;
  }
  const records: Record[] = [];
  const active = new Map<string, Record>();
  const slots = {
    inject(slotName: string, factory: () => unknown) {
      let inner: unknown;
      let innerRan = false;
      const runInner = () => {
        if (innerRan) return;
        innerRan = true;
        inner = factory();
      };
      runInner();
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        if (typeof inner === "function") (inner as () => void)();
      };
    },
    register(options: Record<string, unknown>, component: unknown) {
      const name = String(options["name"] ?? "");
      const identity = `${name}:${String(options["key"] ?? options["id"] ?? "")}`;
      if (active.has(identity)) throw new Error(`duplicate slot registration ${identity}`);
      const record: Record = { slot: name, identity, options, component, disposed: false };
      records.push(record);
      active.set(identity, record);
      return () => {
        if (record.disposed) return;
        record.disposed = true;
        if (active.get(identity) === record) active.delete(identity);
      };
    },
  };
  return {
    slots,
    records,
    activeIdentities: () => [...active.keys()].sort(),
  };
}

async function createHostContext() {
  const root = new (Context as any)();
  const slots = createSlotsService();
  root.provide("slots", slots.slots);
  let pluginCtx: any = null;
  const pluginFiber = root.plugin({
    name: "dsh-superfish-m6x-host-probe",
    inject: ["slots"],
    apply(ctx: any) {
      pluginCtx = ctx;
    },
  });
  await pluginFiber;
  return { root, pluginCtx, pluginFiber, slots };
}

/** A near-host ui-context-menu activator: provides contextMenus only when its fiber applies. */
function mountMenuProvider(root: any, service: ReturnType<typeof createHostMenuService>) {
  return root.plugin({
    name: "dsh-client-ui-context-menu-like",
    inject: ["slots"],
    apply(ctx: any) {
      ctx.provide("contextMenus", service);
      ctx.effect(() => () => { service.__registry.dispose(); });
    },
  });
}

function okEnvelope(data: unknown): Response {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      ok: true,
      data,
      error: null,
      meta: { ts: "2026-12-31T00:00:00.000Z", durationMs: 1 },
    }),
  } as unknown as Response;
}

function errEnvelope(status: number, code: string, message: string): Response {
  return {
    ok: false,
    status,
    text: async () => JSON.stringify({
      ok: false,
      data: null,
      error: { code, message },
      meta: { ts: "2026-12-31T00:00:00.000Z", durationMs: 1 },
    }),
  } as unknown as Response;
}

const SESSION_ROW = {
  sessionUid: "su-host-1",
  host: "dsh",
  sessionId: "s-late",
  botId: "bot-1",
  botName: "本机",
  projectId: null,
  projectKey: null,
  streamId: null,
  parentSessionUid: null,
  cwd: "D:\\synthetic-work",
  title: "晚到会话",
  status: "active",
  timelineSummary: null,
  openedAt: "2026-12-31T00:00:00.000Z",
  lastSeenAt: null,
  closedAt: null,
};

/** Stub only the HTTP transport; the real dialog store + api modules run. */
function installDialogFetch(options: { readonly failBindingRead?: number } = {}): void {
  let bindingReads = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/superfish/api/sessions/sync")) {
      return okEnvelope({ synced: 1, skippedArchived: 0, skippedSubagentOrBlank: 0 });
    }
    if (url.includes("/superfish/api/sessions")) return okEnvelope([SESSION_ROW]);
    if (url.includes("/superfish/api/agent-links/binding")) {
      bindingReads += 1;
      if (options.failBindingRead === bindingReads) {
        return errEnvelope(503, "READ_FAILED", "设备应用目录暂不可用");
      }
      return okEnvelope({ binding: null });
    }
    if (url.includes("/superfish/api/agent-links/catalog")) {
      return okEnvelope({
        devices: [{ deviceId: "local", label: "本机", online: true }],
        entries: [],
        directReady: false,
        commandReady: false,
      });
    }
    return okEnvelope(null);
  }));
}

async function openAndRenderDialog(): Promise<void> {
  openSessionModeDialog({ hostSessionId: "s-late", displayTitle: "晚到会话" });
  render(createElement(SessionModeDialogHost));
  await waitFor(() => expect(screen.getByTestId("session-mode-dialog")).toBeTruthy());
  await waitFor(() => expect((screen.getByTestId("sm-save") as HTMLButtonElement).disabled).toBe(false));
}

afterEach(() => {
  cleanup();
  closeSessionModeDialog();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("m6x-host — session mode menu survives late ui-context-menu delivery", () => {
  it("waits via real Cordis inject and serves the host-unwrapped session target after late provision", async () => {
    const host = await createHostContext();
    const dispose = registerSessionModeMenu(host.pluginCtx);
    // Slots are available immediately; the native menu is not yet provided.
    expect(host.slots.activeIdentities()).toEqual([
      `contextMenu.icon:${SESSION_MODE_ICON_KEY}`,
      "shell.overlay:superfish-session-mode-host",
    ]);

    const service = createHostMenuService();
    expect(service.__counts.registered).toBe(0);
    const provider = mountMenuProvider(host.root, service);
    await provider;
    await vi.waitFor(() => expect(service.__counts.registered).toBe(1));
    expect(service.__errors).toEqual([]);

    // Real host MenuRegistry unwraps { kind, value }; target.sessionId/displayTitle arrive directly.
    const occurrence = service.resolve({
      kind: "session",
      value: { sessionId: "  s-late  ", displayTitle: "晚到会话" },
    });
    await occurrence.ready;
    const views = occurrence.source.getSnapshot();
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({
      id: `${SESSION_MODE_MENU_ID}/session-mode`,
      label: "会话模式",
      icon: { key: SESSION_MODE_ICON_KEY },
      afterContent: true,
      separatorBefore: true,
    });
    expect(views[0]!["commandId"]).toBeUndefined();
    expect(views[0]!["danger"]).toBeUndefined();

    occurrence.select(String(views[0]!["id"]));
    expect(getSessionModeRequest()).toMatchObject({ hostSessionId: "s-late", displayTitle: "晚到会话" });
    occurrence.dispose();

    // Missing/blank session identity declines inside the contributor without opening anything.
    closeSessionModeDialog();
    const blank = service.resolve({ kind: "session", value: { sessionId: "   ", displayTitle: "无标识" } });
    await blank.ready;
    expect(blank.source.getSnapshot()).toEqual([]);
    blank.dispose();

    dispose();
    expect(service.__counts.unregistered).toBe(1);
    await provider.dispose();
  });

  it("withdraws with the provider, re-registers exactly once on hot remount, and stops after outer dispose", async () => {
    const host = await createHostContext();
    const dispose = registerSessionModeMenu(host.pluginCtx);
    const first = createHostMenuService();
    const firstProvider = mountMenuProvider(host.root, first);
    await firstProvider;
    await vi.waitFor(() => expect(first.__counts.registered).toBe(1));

    await firstProvider.dispose();
    await vi.waitFor(() => expect(first.__counts.unregistered).toBe(1));
    expect(first.__errors).toEqual([]);
    // Losing ui-context-menu must not unmount the always-available icon/overlay slots.
    expect(host.slots.activeIdentities()).toEqual([
      `contextMenu.icon:${SESSION_MODE_ICON_KEY}`,
      "shell.overlay:superfish-session-mode-host",
    ]);

    // Hot remount = a fresh provider with a fresh registry; duplicate ids would throw & be reported.
    const second = createHostMenuService();
    const secondProvider = mountMenuProvider(host.root, second);
    await secondProvider;
    await vi.waitFor(() => expect(second.__counts.registered).toBe(1));
    expect(second.__errors).toEqual([]);
    const occurrence = second.resolve({ kind: "session", value: { sessionId: "s-remount", displayTitle: "重挂会话" } });
    await occurrence.ready;
    expect(occurrence.source.getSnapshot().map((view) => view["label"])).toEqual(["会话模式"]);
    occurrence.select(String(occurrence.source.getSnapshot()[0]!["id"]));
    expect(getSessionModeRequest()?.hostSessionId).toBe("s-remount");
    occurrence.dispose();

    dispose();
    expect(second.__counts.unregistered).toBe(1);
    await secondProvider.dispose();

    // After the owner disposed, a third activation must not resurrect a ghost contribution.
    const third = createHostMenuService();
    const thirdProvider = mountMenuProvider(host.root, third);
    await thirdProvider;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    expect(third.__counts.registered).toBe(0);
    await thirdProvider.dispose();
    await host.pluginFiber.dispose();
  });

  it("lets registerNativeSlots own the late menu contribution and releases it idempotently", async () => {
    const host = await createHostContext();
    const disposeNative = registerNativeSlots(host.pluginCtx);
    const service = createHostMenuService();
    const provider = mountMenuProvider(host.root, service);
    await provider;
    await vi.waitFor(() => expect(service.__counts.registered).toBe(1));
    expect(service.__errors).toEqual([]);
    const occurrence = service.resolve({ kind: "session", value: { sessionId: "s-native", displayTitle: "原生入口" } });
    await occurrence.ready;
    expect(occurrence.source.getSnapshot()).toHaveLength(1);
    occurrence.select(String(occurrence.source.getSnapshot()[0]!["id"]));
    expect(getSessionModeRequest()?.hostSessionId).toBe("s-native");
    occurrence.dispose();

    disposeNative();
    expect(service.__counts.unregistered).toBe(1);
    disposeNative();
    expect(service.__counts.unregistered).toBe(1);

    await provider.dispose();
    const again = createHostMenuService();
    const providerAgain = mountMenuProvider(host.root, again);
    await providerAgain;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    expect(again.__counts.registered).toBe(0);
    await providerAgain.dispose();
    await host.pluginFiber.dispose();
  });

  it("legacy host without the inject seam keeps one-shot lookup and safe skip behaviour", () => {
    const registrations: string[] = [];
    let menus: ReturnType<typeof createHostMenuService> | null = null;
    const slots = {
      inject(slot: string, factory: () => unknown) {
        const inner = factory();
        return () => { if (typeof inner === "function") (inner as () => void)(); };
      },
      register(options: Record<string, unknown>) {
        registrations.push(`${String(options["name"])}:${String(options["key"] ?? options["id"] ?? "")}`);
        return () => {};
      },
    };
    const legacyCtx = {
      slots,
      get(name: string) { return name === "contextMenus" ? menus : undefined; },
      effect(fn: () => unknown) { return fn(); },
    };
    const disposeAbsent = registerSessionModeMenu(legacyCtx);
    expect(registrations).toEqual([
      `contextMenu.icon:${SESSION_MODE_ICON_KEY}`,
      "shell.overlay:superfish-session-mode-host",
    ]);
    // Arriving after the legacy one-shot lookup is deliberately not observed (no inject seam).
    menus = createHostMenuService();
    expect(menus.__counts.registered).toBe(0);
    disposeAbsent();
    expect(menus.__counts.registered).toBe(0);

    // When the service already exists, the legacy path still registers synchronously and disposes.
    const legacyWithMenus = registerSessionModeMenu(legacyCtx);
    expect(menus.__counts.registered).toBe(1);
    legacyWithMenus();
    expect(menus.__counts.unregistered).toBe(1);
  });

  it("failure regression control: the pre-fix one-shot lookup inside real Cordis misses a late provider", async () => {
    const host = await createHostContext();
    let preFixRegistered = 0;
    // Exactly what the old registrar did: ctx.get("contextMenus") once at apply time.
    const preFixFiber = host.root.plugin({
      name: "pre-fix-one-shot-lookup",
      inject: ["slots"],
      apply(ctx: any) {
        const menus = ctx.get("contextMenus");
        if (menus && typeof menus.register === "function") preFixRegistered += 1;
      },
    });
    await preFixFiber;
    expect(preFixRegistered).toBe(0);

    const service = createHostMenuService();
    const provider = mountMenuProvider(host.root, service);
    await provider;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    // The service now exists, but the one-shot registrar never hears about it (the bug).
    expect(host.pluginCtx.get("contextMenus")).toBe(service);
    expect(service.__counts.registered).toBe(0);

    // The fixed registrar applied to the same live context does hear it and registers once.
    const dispose = registerSessionModeMenu(host.pluginCtx);
    await vi.waitFor(() => expect(service.__counts.registered).toBe(1));
    dispose();
    expect(service.__counts.unregistered).toBe(1);
    await provider.dispose();
    await preFixFiber.dispose();
    await host.pluginFiber.dispose();
  });

  it("declares the ui-context-menu client inject edge without dropping existing edges", () => {
    const manifest = JSON.parse(readFileSync(join(HERE, "..", "package.json"), "utf8")) as {
      dsh?: { client?: { inject?: string[] } };
    };
    const inject = manifest.dsh?.client?.inject ?? [];
    expect(inject).toEqual([
      "@deepseek-ai/dsh-client-ui-layout",
      "@deepseek-ai/dsh-client-ui-sidebar",
      "@deepseek-ai/dsh-client-ui-conversation",
      "@deepseek-ai/dsh-client-ui-session-panel",
      "@deepseek-ai/dsh-client-ui-action-cards",
      "@deepseek-ai/dsh-client-ui-workspace",
      "@deepseek-ai/dsh-client-ui-context-menu",
    ]);
    expect(new Set(inject).size).toBe(inject.length);
  });

  it("keeps the keyed menu icon on the host's regular outline contract (16px, 1px currentColor)", () => {
    const hostArtwork = readFileSync(
      join(DSH_ROOT, "packages", "client", "ui-primitives", "src", "client", "icons", "artwork.ts"),
      "utf8",
    );
    const regularStroke = /ICON_REGULAR_STROKE\s*=\s*([0-9.]+)/.exec(hostArtwork)?.[1];
    expect(regularStroke).toBe("1");

    const { container } = render(createElement(SessionModeMenuIcon, { icon: { key: SESSION_MODE_ICON_KEY } }));
    const svg = container.querySelector("svg");
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(svg?.getAttribute("width")).toBe("16");
    expect(svg?.getAttribute("height")).toBe("16");
    expect(svg?.getAttribute("fill")).toBe("none");
    expect(svg?.getAttribute("stroke")).toBe("currentColor");
    expect(svg?.getAttribute("stroke-width")).toBe(regularStroke);
    expect(svg?.getAttribute("data-icon")).toBe(SESSION_MODE_ICON_KEY);
  });
});

describe("m6x-host — session mode dialog keeps its own notice and readable type", () => {
  it("shows a save error as an in-dialog alert (no outer FeedbackLayer) at >=15px", async () => {
    installDialogFetch({ failBindingRead: 2 });
    await openAndRenderDialog();
    fireEvent.click(screen.getByTestId("sm-save"));
    const alert = await screen.findByTestId("sm-save-error");
    const dialog = screen.getByTestId("session-mode-dialog");
    expect(dialog.contains(alert)).toBe(true);
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("无法读取最新绑定状态");
    expect(Number.parseFloat(window.getComputedStyle(alert).fontSize)).toBeGreaterThanOrEqual(15);
    expect(screen.queryByTestId("sm-save-notice")).toBeNull();
  });

  it("shows a no-op save notice as an in-dialog status (no outer FeedbackLayer) at >=15px", async () => {
    installDialogFetch();
    await openAndRenderDialog();
    fireEvent.click(screen.getByTestId("sm-save"));
    const notice = await screen.findByTestId("sm-save-notice");
    const dialog = screen.getByTestId("session-mode-dialog");
    expect(dialog.contains(notice)).toBe(true);
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toMatch(/无需更改|无需重复保存/);
    expect(Number.parseFloat(window.getComputedStyle(notice).fontSize)).toBeGreaterThanOrEqual(15);
    expect(screen.queryByTestId("sm-save-error")).toBeNull();
  });
});

describe("m6x-host — main entry drops the retired self-home egg dialog and keeps the shell contract", () => {
  it("brand click no longer mounts the legacy egg / nested 管理她 dialog, while the soul shell still renders", async () => {
    installSoulShellMockFetch();
    window.history.replaceState(null, "", "/?tab=project");
    const Main = createMainWithWorkspace(() => ({ ok: true }));
    const view = render(createElement(Main));
    const brand = await screen.findByRole("button", { name: "唤醒超级肥鱼" }, { timeout: 8000 });
    expect(view.container.querySelector(".n1-shell")).not.toBeNull();
    for (const id of ["project", "works", "knowledge", "bot", "evolution", "settings"]) {
      expect(document.getElementById(`sf-soul-tab-${id}`)).toBeTruthy();
    }
    expect(document.querySelector(".sf-home-room")).toBeNull();
    expect(screen.queryByTestId("one-self-home-production")).toBeNull();

    fireEvent.click(brand);
    await act(async () => {
      await Promise.resolve();
    });

    // The old createMainWithWorkspace passed onOpenSelfHome={setEggOpen(true)} plus a selfHome
    // SfDialog (className "sf-home-room") that wrapped OneSelfHomeProduction / ManageSelfModal.
    // That retired path must stay closed after the brand interaction.
    expect(document.querySelector(".sf-home-room")).toBeNull();
    expect(screen.queryByTestId("one-self-home-production")).toBeNull();
    expect(Array.from(document.querySelectorAll('[role="dialog"]')).filter((dialog) => dialog.textContent?.includes("超级肥鱼"))).toHaveLength(0);
    // The shell itself must remain mounted and usable after the brand click.
    expect(view.container.querySelector(".n1-shell")).not.toBeNull();
    expect(document.getElementById("sf-soul-tab-settings")).toBeTruthy();
    view.unmount();
  });

  it("keeps shell/theme/settings wiring and carries no legacy egg orphan references in the main entry", () => {
    const source = readFileSync(join(HERE, "..", "src", "client", "index.tsx"), "utf8");
    const start = source.indexOf("export function createMainWithWorkspace");
    const end = source.indexOf("export function apply", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const main = source.slice(start, end);
    for (const orphan of [
      "eggOpen",
      "manageOpen",
      "homeDialogTitle",
      "selfHome",
      "onOpenSelfHome",
      "OneSelfHomeProduction",
      "ManageSelfModal",
      "SfDialog",
      "onSfNavigateEvent",
      "sf-home-room",
    ]) {
      expect(main, `orphan reference in createMainWithWorkspace: ${orphan}`).not.toContain(orphan);
    }
    // The host entry keeps its real wiring: soul shell + theme/appearance + settings page + session opener.
    expect(main).toContain("<StageN1Shell");
    expect(main).toContain("<AppearanceProvider mode={themeMode} onModeChange={handleThemeModeChange}>");
    expect(main).toContain("<NavigatorProvider value={navInstance}>");
    expect(main).toContain("settingsPage={<FiveShellSettingsPage isActive={true} themeMode={themeMode} onThemeModeChange={handleThemeModeChange} />}");
    expect(main).toContain("initialTab={readInitialTab(");
    expect(main).toContain("openSession={(hostSessionId: string) => {");
    // Retired components stay un-imported by the module (their source files remain for the daily page).
    expect(source).not.toContain("./agent/home/OneSelfHomeProduction.tsx");
    expect(source).not.toContain("./agent/home/ManageSelfModal.tsx");
    expect(source).not.toContain("./components/ui/SfDialog.tsx");
    expect(source).not.toContain("onSfNavigateEvent");
  });

  it("apply() keeps the official keyed slots and the native session-menu seats on a real Cordis context", async () => {
    installDialogFetch();
    const host = await createHostContext();
    apply(host.pluginCtx);
    const ids = host.slots.activeIdentities();
    expect(ids).toEqual(expect.arrayContaining([
      "main:superfish",
      "sidebar.panellist:superfish",
      "sidebar.panellist.trailing:superfish",
      `contextMenu.icon:${SESSION_MODE_ICON_KEY}`,
      "shell.overlay:superfish-session-mode-host",
    ]));
    const main = host.slots.records.find((record) => record.identity === "main:superfish");
    expect(main?.options).toMatchObject({ name: "main", key: "superfish" });
    const rail = host.slots.records.find((record) => record.identity === "sidebar.panellist:superfish");
    expect(rail?.options).toMatchObject({ name: "sidebar.panellist", id: "superfish", order: PANEL_RAIL_ORDER, label: PANEL_LABEL });
    expect(ids.some((id) => /self-?home|egg/i.test(id))).toBe(false);
    await host.pluginFiber.dispose();
  });
});
