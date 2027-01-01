// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { useEffect, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StageN1Shell } from "../src/client/stage-n1/shell/index.tsx";
import { AppearanceProvider, useAppearance } from "../src/client/stage-n1/shell/Appearance.tsx";
import { FiveShellSettingsPage } from "../src/client/stage-n1/shell/ShellFiveBridge.tsx";
import { createMainWithWorkspace } from "../src/client/index.tsx";
import { ProvenanceDrawer } from "../src/client/components/ProvenanceDrawer.tsx";
import { SfDialog } from "../src/client/components/ui/SfDialog.tsx";
import { createStageN1Clients } from "../src/client/stage-n1/api-client.ts";
import {
  SF_NAVIGATE_EVENT,
  clearDeepLinkQueue,
  enqueueDeepLink,
  peekDeepLinkQueue,
  sfNavEventTarget,
  type SfNavTarget,
} from "../src/client/platform/navigator.ts";
import { useStudio } from "../src/client/atelier/studioContext.ts";
import { resolvePalette, tokensToCssVars, type ThemeMode } from "../src/client/theme.ts";
import type { StageN1KnowledgePageProps, StageN1ProjectNavTarget, StageN1ProjectPageProps } from "../src/shared/stage-n1-contracts.ts";
import { clearSuperfishCache, notifySuperfishCachePath } from "../src/client/cache.ts";
import { installSoulShellMockFetch } from "./soul-shell-mock-fetch";
import { windowStyles } from "../src/client/atelier/windowStyles.ts";
import { SURFACE_STYLES_CSS } from "../src/client/platform/surface-styles.ts";
import { controls } from "../src/client/styles/controls.ts";
import { frame } from "../src/client/styles/frame.ts";
import { HOME_CSS, ORB_CSS, PORTRAIT_CSS } from "../src/client/agent/styles.ts";

vi.mock("../src/client/pages/EvolutionPage.tsx", () => ({
  EvolutionPage: (props: { isActive?: boolean }) => (
    <div data-testid="mock-evo" data-isactive={String(props.isActive)}>进化桩</div>
  ),
}));
vi.mock("../src/client/pages/SettingsPage.tsx", () => ({
  SettingsPage: (props: {
    isActive?: boolean;
    themeMode?: ThemeMode;
    onThemeModeChange?: (mode: ThemeMode) => void;
    requestedSection?: string | null;
    requestedAnchor?: string | null;
    navSeq?: number;
    companion?: ReactNode;
  }) => (
    <div
      data-testid="mock-settings"
      data-isactive={String(props.isActive)}
      data-theme-mode={props.themeMode}
      data-section={props.requestedSection ?? ""}
      data-anchor={props.requestedAnchor ?? ""}
      data-nav-seq={String(props.navSeq ?? "")}
    >
      {props.companion}
      <button type="button" onClick={() => props.onThemeModeChange?.("dark")}>切暗色桩</button>
    </div>
  ),
}));
vi.mock("../src/client/stage-n1/project-follow/index.tsx", () => ({
  ProjectFollowPage: () => <div data-testid="mock-project-page">项目桩</div>,
}));
vi.mock("../src/client/stage-n1/knowledge/index.tsx", () => ({
  KnowledgePage: () => <div data-testid="mock-know-page">记忆桩</div>,
}));
vi.mock("../src/client/stage-n1/partner-bot/index.tsx", () => ({
  PartnerBotPage: () => <div data-testid="mock-bot-page">BOT桩</div>,
}));

function readSource(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

function emitNav(target: SfNavTarget, options: { enqueue?: boolean } = {}): void {
  if (options.enqueue !== false) enqueueDeepLink(target);
  sfNavEventTarget.dispatchEvent(new CustomEvent(SF_NAVIGATE_EVENT, { detail: target }));
}

function smallFontDeclarations(css: string): string[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: string[] = [];
  for (const match of clean.matchAll(/(?:^|[;{}\s])(font-size|font)\s*:\s*([^;{}]+)/gi)) {
    const prop = match[1].toLowerCase();
    const value = match[2];
    if (prop === "font-size") {
      for (const px of value.matchAll(/(\d+(?:\.\d+)?)px/g)) {
        if (Number.parseFloat(px[1]) < 15) found.push(match[0].trim());
      }
    } else if (!/^(?:inherit|initial|unset|revert)/i.test(value.trim())) {
      const size = value.match(/(\d+(?:\.\d+)?)px/);
      if (size && Number.parseFloat(size[1]) < 15) found.push(match[0].trim());
    }
  }
  return found;
}

beforeEach(() => {
  clearDeepLinkQueue();
  clearSuperfishCache();
});

if (typeof HTMLElement.prototype.scrollTo !== "function") {
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { value: () => {}, configurable: true, writable: true });
}

afterEach(() => {
  cleanup();
  clearDeepLinkQueue();
  clearSuperfishCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("S0A S01: StageN1Shell 消费 sf:navigate 总线", () => {
  interface Captured {
    settings?: { isActive?: boolean; requestedSection?: string | null; requestedAnchor?: string | null; navSeq?: number };
  }

  function mountShell() {
    installSoulShellMockFetch();
    const openSession = vi.fn();
    const captured: Captured = {};
    function SettingsProbe(props: {
      isActive?: boolean;
      requestedSection?: string | null;
      requestedAnchor?: string | null;
      navSeq?: number;
    }) {
      captured.settings = props;
      return (
        <div
          data-testid="settings-probe"
          data-section={props.requestedSection ?? ""}
          data-anchor={props.requestedAnchor ?? ""}
          data-seq={String(props.navSeq ?? "")}
          data-is-active={String(props.isActive)}
        />
      );
    }

    const view = render(
      <StageN1Shell
        openSession={openSession}
        settingsPage={<SettingsProbe isActive={true} />}
      />,
    );
    return { captured, openSession, view };
  }

  const sceneTabOf = () => document.querySelector('[data-testid="sf-field-root"]')?.getAttribute("data-scene-tab");

  it("project：连续派发落对应真实镜头且不卸载 FieldSpacePage 根节点，即时事件与挂载前队列都被 ack 不重放", async () => {
    const first = mountShell();
    await waitFor(() => expect(sceneTabOf()).toBe("active"), { timeout: 8000 });
    const fieldRootNode = document.querySelector('[data-testid="sf-field-root"]');

    act(() => emitNav({ type: "project", key: "p-a", view: "materials" }));
    await waitFor(() => expect(sceneTabOf()).toBe("files"), { timeout: 8000 });
    expect(document.getElementById("sf-soul-tab-project")?.getAttribute("aria-selected")).toBe("true");
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => emitNav({ type: "project", key: "p-a", view: "goal" }));
    await waitFor(() => expect(sceneTabOf()).toBe("settings"), { timeout: 8000 });
    expect(document.querySelector('[data-testid="sf-field-root"]')).toBe(fieldRootNode);
    expect(peekDeepLinkQueue()).toHaveLength(0);
    first.view.unmount();
    cleanup();

    // 挂载前已经在队里的目标由壳补消费并确认，卸掉重挂不再重放。
    enqueueDeepLink({ type: "project", key: "p-a", view: "materials" });
    const second = mountShell();
    await waitFor(() => expect(sceneTabOf()).toBe("files"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);
    second.view.unmount();
    cleanup();

    mountShell();
    await waitFor(() => expect(sceneTabOf()).toBe("active"), { timeout: 8000 });
    expect(peekDeepLinkQueue()).toHaveLength(0);
  });

  it("settings / bot / session / library-shelf：切页、透传深链、seq 单调递增且队列清零", async () => {
    const { openSession, view } = mountShell();

    act(() => emitNav({ type: "settings", section: "w24gov", anchor: "capability" }));
    await waitFor(() => expect(screen.getByTestId("settings-probe").getAttribute("data-section")).toBe("w24gov"));
    expect(document.getElementById("sf-soul-tab-settings")?.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("settings-probe").getAttribute("data-anchor")).toBe("capability");
    expect(screen.getByTestId("settings-probe").getAttribute("data-seq")).toBe("1");
    expect(screen.getByTestId("settings-probe").getAttribute("data-is-active")).toBe("true");
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => emitNav({ type: "settings", section: "w24gov", anchor: "capability" }));
    await waitFor(() => expect(screen.getByTestId("settings-probe").getAttribute("data-seq")).toBe("2"));
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => emitNav({ type: "bot", botId: "bot_designer", tab: "functions" }));
    const partnerDialog = await screen.findByTestId("partner-detail-dialog", {}, { timeout: 8000 });
    await waitFor(() => expect(document.querySelector('[data-testid="partners-studio"]')?.getAttribute("data-sfp-detail-open")).toBe("true"), { timeout: 8000 });
    expect(partnerDialog.getAttribute("role")).toBe("dialog");
    expect(document.querySelector('[data-testid="partners-studio"]')?.getAttribute("data-sfp-lens")).toBe("all");
    expect(within(partnerDialog).getByTestId("lens-detail-view")).toBeTruthy();
    expect(partnerDialog.querySelector(".sfp-banner-name")?.textContent).toContain("体验设计师");
    expect(within(partnerDialog).getByTestId("detail-tab-functions").getAttribute("aria-selected")).toBe("true");
    expect(document.getElementById("sf-soul-tab-bot")?.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("lens-all").getAttribute("data-active")).toBe("true");
    expect(screen.getByTestId("lens-functions").getAttribute("data-active")).toBe("false");
    expect(screen.queryByTestId("lens-detail")).toBeNull();
    expect(screen.queryByTestId("lens-revision")).toBeNull();
    expect(document.body.getAttribute("data-sf-modal-open")).toBe("true");
    expect(partnerDialog.closest("[inert]")).toBeNull();
    const studioEl = document.querySelector('[data-testid="partners-studio"]') as HTMLElement;
    expect(studioEl.closest("[inert]")).not.toBeNull();
    expect(studioEl.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => emitNav({ type: "session", sessionId: "sess-1" }, { enqueue: false }));
    expect(openSession).toHaveBeenCalledWith("sess-1");
    expect(document.getElementById("sf-soul-tab-bot")?.getAttribute("aria-selected")).toBe("true");

    act(() => emitNav({ type: "library-shelf", segment: "docs", q: "报告" }));
    await waitFor(() => expect(document.getElementById("sf-soul-tab-knowledge")?.getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(document.querySelector('[data-testid="memory-workspace"]')?.getAttribute("data-lens")).toBe("knowledge"), { timeout: 8000 });
    await waitFor(() => expect(screen.queryByTestId("partner-detail-dialog")).toBeNull());
    expect(document.body.hasAttribute("data-sf-modal-open")).toBe(false);
    expect(peekDeepLinkQueue()).toHaveLength(0);

    act(() => emitNav({ type: "library-shelf", segment: "memories" }));
    await waitFor(() => expect(document.querySelector('[data-testid="memory-workspace"]')?.getAttribute("data-lens")).toBe("memory"), { timeout: 8000 });
    act(() => emitNav({ type: "settings", section: "prefs" }));
    await waitFor(() => expect(Number(screen.getByTestId("settings-probe").getAttribute("data-seq"))).toBeGreaterThan(2));
    expect(peekDeepLinkQueue()).toHaveLength(0);
    view.unmount();
  });
});

describe("S0A O-4: 主题单一来源", () => {
  it("AppearanceProvider 受控 + FiveShellSettingsPage 扇出：setMode 与外层回调同时生效且内外一致", async () => {
    const appearanceOnModeChange = vi.fn();
    const outerOnThemeModeChange = vi.fn();
    function ModeProbe() {
      const appearance = useAppearance();
      return <div data-testid="mode-probe" data-mode={appearance?.mode ?? ""} />;
    }
    function Harness() {
      const [mode, setMode] = useState<ThemeMode>("light");
      return (
        <AppearanceProvider
          mode={mode}
          onModeChange={(next) => {
            appearanceOnModeChange(next);
            setMode(next);
          }}
        >
          <ModeProbe />
          <FiveShellSettingsPage
            isActive={false}
            themeMode={mode}
            onThemeModeChange={(next) => {
              outerOnThemeModeChange(next);
              setMode(next);
            }}
          />
        </AppearanceProvider>
      );
    }
    render(<Harness />);
    expect(screen.getByTestId("mode-probe").getAttribute("data-mode")).toBe("light");
    fireEvent.click(screen.getByRole("button", { name: "切暗色桩" }));
    expect(appearanceOnModeChange).toHaveBeenCalledWith("dark");
    expect(outerOnThemeModeChange).toHaveBeenCalledWith("dark");
    await waitFor(() => expect(screen.getByTestId("mode-probe").getAttribute("data-mode")).toBe("dark"));
    expect(screen.getByTestId("mock-settings").getAttribute("data-theme-mode")).toBe("dark");
  });

  it("冷启动由 /settings/overview 水合外层与内壳为 dark", async () => {
    document.documentElement.removeAttribute("data-ds-theme-source");
    document.documentElement.style.colorScheme = "light";
    document.body.removeAttribute("data-ds-dark-theme");
    let overviewFetches = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/settings/overview")) {
        overviewFetches += 1;
        return Response.json({
          ok: true,
          data: {
            executors: [], budgets: [], deciders: [], policies: [], audits: [], backups: [],
            prefs: { quietMode: false, themeMode: "dark" },
          },
          error: null,
        });
      }
      return Response.json({ ok: true, data: { ok: true }, error: null });
    }));

    const Main = createMainWithWorkspace(() => ({ ok: true }));
    const view = render(<Main />);
    const outer = document.querySelector(".sf-root") as HTMLElement;
    expect(outer).not.toBeNull();
    await waitFor(() => expect(outer.getAttribute("data-theme")).toBe("dark"));
    expect(document.querySelector(".n1-shell")?.getAttribute("data-theme")).toBe("dark");
    expect(outer.style.getPropertyValue("--sf-bg")).toBe("#0b1326");
    expect(document.querySelector(".n1-shell")?.style.getPropertyValue("--sf-bg")).toBe("#0b1326");
    expect(overviewFetches).toBeGreaterThanOrEqual(1);
    view.unmount();
  });

  it("用户主动切暗色后，迟到的旧 SWR 响应（auto）不回滚内外主题", async () => {
    document.documentElement.removeAttribute("data-ds-theme-source");
    document.documentElement.style.colorScheme = "light";
    document.body.removeAttribute("data-ds-dark-theme");
    let overviewTheme: "auto" | "dark" = "auto";
    let overviewFetches = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/settings/overview")) {
        overviewFetches += 1;
        return Response.json({
          ok: true,
          data: {
            executors: [], budgets: [], deciders: [], policies: [], audits: [], backups: [],
            prefs: { quietMode: false, themeMode: overviewTheme },
          },
          error: null,
        });
      }
      return Response.json({ ok: true, data: { ok: true }, error: null });
    }));
    const Main = createMainWithWorkspace(() => ({ ok: true }));
    const view = render(<Main />);
    const outer = document.querySelector(".sf-root") as HTMLElement;
    await waitFor(() => expect(overviewFetches).toBeGreaterThanOrEqual(1));
    expect(outer.getAttribute("data-theme")).toBe("light");

    fireEvent.click(screen.getByRole("tab", { name: "设置" }));
    fireEvent.click(await screen.findByRole("button", { name: "切暗色桩" }));
    await waitFor(() => expect(outer.getAttribute("data-theme")).toBe("dark"));
    await waitFor(() => expect(document.querySelector(".n1-shell")?.getAttribute("data-theme")).toBe("dark"));

    const before = overviewFetches;
    await act(async () => {
      notifySuperfishCachePath("/settings/overview");
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await waitFor(() => expect(overviewFetches).toBeGreaterThan(before));
    expect(outer.getAttribute("data-theme")).toBe("dark");
    expect(document.querySelector(".n1-shell")?.getAttribute("data-theme")).toBe("dark");

    overviewTheme = "dark";
    await act(async () => {
      notifySuperfishCachePath("/settings/overview");
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await waitFor(() => expect(overviewFetches).toBe(before + 2));
    expect(outer.getAttribute("data-theme")).toBe("dark");
    expect(document.querySelector(".n1-shell")?.getAttribute("data-theme")).toBe("dark");
    view.unmount();
  });
});

describe("S0A S14: 关闭入口收敛为单一图标（SfDialog 与 ProvenanceDrawer）", () => {
  it("SfDialog 渲染 aria-label=关闭 的图标按钮，保留 footer", () => {
    const onClose = vi.fn();
    render(
      <SfDialog open title="资料编辑" onClose={onClose} footer={<button type="button">保存</button>}>
        正文
      </SfDialog>,
    );
    const close = screen.getByRole("button", { name: "关闭" });
    expect(close.querySelector("svg")).toBeTruthy();
    expect(close.textContent?.trim()).toBe("");
    expect(screen.queryByText(/关闭 Esc/)).toBeNull();
    expect(screen.getByRole("button", { name: "保存" })).toBeTruthy();
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ProvenanceDrawer 关闭改为图标按钮，保留 返回上一级 / 显示 ID", () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
    render(
      <ProvenanceDrawer
        target={{ kind: "memory", id: "m1" }}
        onNavigate={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const close = screen.getByRole("button", { name: "关闭" });
    expect(close.querySelector("svg")).toBeTruthy();
    expect(screen.queryByText("关闭 Esc")).toBeNull();
    expect(screen.getByRole("button", { name: "显示 ID" })).toBeTruthy();
    const source = readSource("../src/client/components/ProvenanceDrawer.tsx");
    expect(source).toContain("返回上一级");
    expect(source).toContain('aria-label="关闭"');
  });

});

describe("S0A 共享底座静态契约", () => {
  it("SfDialog portal 显式携带 color-scheme 与统一圆角令牌，深色 light-dark() 不退回浅色", () => {
    render(
      <SfDialog open title="暗色弹窗" theme="dark" onClose={() => {}}>
        内容
      </SfDialog>,
    );
    const portalRoot = document.querySelector(".sf-dialog-portal-root") as HTMLElement;
    expect(portalRoot).not.toBeNull();
    expect(portalRoot.getAttribute("data-theme")).toBe("dark");
    expect(portalRoot.style.colorScheme).toBe("dark");
    expect(portalRoot.style.getPropertyValue("--sf-r-panel")).toBe("12px");
    expect(portalRoot.style.getPropertyValue("--sf-r-ctrl")).toBe("8px");
    expect(portalRoot.style.getPropertyValue("--sf-surface")).toBe("#14203b");
    expect(portalRoot.style.getPropertyValue("--sf-btn-primary-bg")).toBe("#1e6bff");
    expect(portalRoot.style.getPropertyValue("--sf-btn-primary-fg")).toBe("#ffffff");
    expect(portalRoot.style.getPropertyValue("--atelier-base")).toBe("#0b1326");
    expect(portalRoot.style.getPropertyValue("--folio-fibre")).toBe("linear-gradient(0deg, transparent, transparent)");
    const close = screen.getByRole("button", { name: "关闭" });
    expect(close.querySelector("svg")).toBeTruthy();
    expect(close.getAttribute("title")).toBe("关闭");
  });

  it("弹窗规则不再依赖 .sf-root 祖先；token 自给；间距为 4 的倍数；无 color-mix", () => {
    const windowCssNoComments = windowStyles.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(windowCssNoComments).not.toMatch(/\.sf-root\s+[^{},]*\.sf-(?:dialog|modal)/);
    expect(windowStyles).not.toContain(".sf-root.sf-dialog-portal-root");
    // Portal panels no longer inject static atelier tokens or rebind --sf-*; they inherit the
    // derived palette variables that SfDialog/SfSelect write inline on their portal root.
    expect(windowStyles).not.toContain("--folio-fibre:url(");
    expect(windowStyles).not.toContain("--sf-ink:var(--atelier-ink)");
    expect(windowStyles).not.toContain("--sf-ink-2:var(--atelier-muted)");
    expect(windowStyles).not.toContain("--sf-ink-3:var(--atelier-muted)");
    expect(windowStyles).not.toContain("--sf-surface:var(--atelier-paper)");
    expect(windowStyles).not.toContain("--sf-zone-accent:var(--atelier-accent)");
    expect(windowStyles).toContain("background:var(--folio-fibre),var(--sf-surface);color:var(--sf-ink);border:1px solid var(--sf-border)");
    const portalVars = tokensToCssVars(resolvePalette("dark", true)) as Record<string, string>;
    expect(portalVars["--sf-surface"]).toBe("#14203b");
    expect(portalVars["--sf-ink"]).toBe("#f4f8ff");
    expect(portalVars["--sf-ink-2"]).toBe("#c9d8f7");
    expect(portalVars["--folio-fibre"]).toBe("linear-gradient(0deg, transparent, transparent)");
    expect(windowStyles).toMatch(/\.sf-modal-backdrop \.sf-modal-panel\{[^}]*display:flex[^}]*flex-direction:column[^}]*max-height:min\(860px,88vh\)/);
    expect(windowStyles).toMatch(/\.sf-modal-backdrop \.sf-modal-panel \.sf-modal-body\{[^}]*flex:1 1 auto[^}]*min-height:0[^}]*overflow:auto/);
    expect(windowStyles).toContain("--inset:24px;--flow:16px");
    expect(windowStyles).toContain("--inset:16px;--flow:12px");
    expect(windowStyles).not.toContain("16.81px");
    expect(windowStyles).not.toContain("--flow:11px");
    for (const css of [windowStyles, SURFACE_STYLES_CSS, controls, frame, HOME_CSS, ORB_CSS, PORTRAIT_CSS]) {
      expect(css).not.toContain("color-mix(");
    }
    // DSH-first primary-button declarations are gone; the derived root tokens win and
    // usage sites fall back to --sf-accent / --sf-accent-2.
    expect(windowStyles).not.toContain("--dsw-alias-button-primary-fill");
    expect(windowStyles).not.toContain("--dsw-alias-label-primary-foreground");
    expect(windowStyles).not.toContain("--dsw-alias-button-primary-hover");
    expect(controls).not.toContain("--dsw-alias-button-primary-fill");
    expect(controls).toMatch(/\.sf-btn-primary\s*\{[^}]*background:var\(--sf-btn-primary-bg, var\(--sf-accent\)\)/);
    expect(controls).toMatch(/\.sf-btn-primary:hover:not\(:disabled\)\s*\{[^}]*background:var\(--sf-btn-primary-hover-bg, var\(--sf-accent-2\)\)[^}]*color:var\(--sf-btn-primary-fg/);
    expect(HOME_CSS).toMatch(/\.sf-btn-primary:hover:not\(:disabled\)\s*\{[^}]*color:\s*var\(--sf-btn-primary-fg/);
    expect(SURFACE_STYLES_CSS).toMatch(/\.sf-dialog-close\s*\{[^}]*width:\s*30px;[^}]*height:\s*30px;[^}]*border-radius:\s*var\(--sf-r-ctrl, 8px\)/);
    expect(HOME_CSS).toContain(".sf-btn:focus-visible, .sf-chip:focus-visible");
    expect(HOME_CSS).not.toContain(".sf-input:focus-visible");
    expect(windowCssNoComments).not.toMatch(/input[^{}]*:focus-visible\{outline:2px solid/);
    expect(SURFACE_STYLES_CSS).toContain(":where(button, a, [tabindex]:not(input):not(textarea):not(select), summary):focus-visible");
  });

  it("底座 CSS/内联字号不低于 15px", () => {
    const cssSources = [
      "styles/controls.ts", "agent/styles.ts", "styles/frame.ts", "platform/surface-styles.ts",
      "atelier/windowStyles.ts", "components/ui/SfDialog.tsx",
    ].map((file) => readSource(`../src/client/${file}`));
    for (const source of cssSources) expect(smallFontDeclarations(source)).toEqual([]);
    for (const css of [windowStyles, frame, HOME_CSS, ORB_CSS, PORTRAIT_CSS]) {
      expect(smallFontDeclarations(css)).toEqual([]);
    }
    for (const file of ["components/Primitives.tsx", "components/ProvenanceDrawer.tsx"]) {
      const source = readSource(`../src/client/${file}`);
      for (const match of source.matchAll(/fontSize:\s*(\d+(?:\.\d+)?)/g)) {
        expect(Number.parseFloat(match[1])).toBeGreaterThanOrEqual(15);
      }
    }
    expect(controls).toMatch(/\.sf-btn\s*\{[^}]*font-size:15px/);
    expect(controls).toMatch(/\.sf-btn-sm\s*\{[^}]*min-height:32px[^}]*font-size:15px/);
    expect(controls).toContain(".sf-confirm-wrap,.sf-session-chip,.sf-lane-title,.sf-kpi-label,.sf-chip { font-size:15px; }");
  });
});
