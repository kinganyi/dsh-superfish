// @vitest-environment jsdom
/**
 * R-48 Phase 1 — zero-network theme store (`tests/v3-r48-theme-store.test.tsx`).
 *
 * Covers: bright custom default snapshot stability; overview hydration (old stub, saved,
 * unavailable); local theme mode with zero POST; one DOM observer; save/reset
 * only adopting 2xx saved responses; preview override and rendering consumers
 * never issuing any automatic `/settings/theme-colors` GET.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  fetchSuperfish: vi.fn(),
}));

vi.mock("../src/client/api.ts", () => ({
  fetchSuperfish: apiMock.fetchSuperfish,
  jsonRequestInit: (body: unknown, method = "POST") => ({
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }),
  superfishApi: {},
}));

import {
  DEFAULT_THEME_PALETTE,
  PRESET_ORDER,
  SLOT_KEYS,
  applyPreset,
  checkContrast,
  effectiveSlots,
  effectiveTheme,
  resolveThemePalette,
  setSlotOverride,
  type ThemePalettePref,
} from "../src/shared/theme-colors.ts";
import { DARK_TOKENS, LIGHT_TOKENS, tokensToCssVars, type ThemeMode } from "../src/client/theme.ts";
import {
  applyThemeMode,
  getThemeSnapshot,
  hydrateThemeFromOverview,
  resetThemeStoreForTests,
  resetThemeColorsToServer,
  resolveStorePalette,
  saveThemeColorsToServer,
  setThemePreview,
  subscribeThemeStore,
  useResolvedPalette,
  useThemeStore,
} from "../src/client/theme-store.ts";
import { PrefsSection } from "../src/client/pages/settings/PrefsSection.tsx";
import { SfDialog } from "../src/client/components/ui/SfDialog.tsx";
import type { SettingsOverviewDto } from "../src/client/api.ts";

type SaveResponse =
  | { ok: true; data: { saved?: boolean; pref?: ThemePalettePref; effective?: unknown }; durationMs: number; ts: string }
  | { ok: false; code: string; message: string };

function okSave(pref: ThemePalettePref): SaveResponse {
  return {
    ok: true,
    data: { saved: true, pref, effective: {} },
    durationMs: 1,
    ts: "2026-12-29T08:00:00.000Z",
  };
}

function overviewPrefs(
  pref: ThemePalettePref,
  source: "saved" | "default" | "unavailable",
  themeMode: "auto" | "light" | "dark" = "auto",
): SettingsOverviewDto["prefs"] {
  return {
    quietMode: false,
    autoAnswerQuestions: false,
    themeMode,
    themeColors: {
      pref,
      effective: {
        light: effectiveTheme(pref, "light").tokens,
        dark: effectiveTheme(pref, "dark").tokens,
      },
      source,
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  apiMock.fetchSuperfish.mockReset();
  document.body.removeAttribute("data-ds-dark-theme");
  document.documentElement.removeAttribute("data-ds-dark-theme");
  document.documentElement.removeAttribute("data-theme");
  document.body.removeAttribute("data-theme");
  document.documentElement.removeAttribute("style");
  resetThemeStoreForTests();
});

afterEach(() => {
  cleanup();
  resetThemeStoreForTests();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("R-48 theme store — initial snapshot & default identity", () => {
  it("initial state is auto + 晴海高饱和 custom default with no network and a stable frozen snapshot", () => {
    expect(apiMock.fetchSuperfish).not.toHaveBeenCalled();
    const first = getThemeSnapshot();
    expect(first.themeMode).toBe("auto");
    expect(first.hostDark).toBe(false);
    expect(first.pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(first.source).toBe("default");
    expect(first.previewPref).toBeNull();
    expect(first.hydrated).toBe(false);
    expect(getThemeSnapshot()).toBe(first);
    const palette = resolveStorePalette();
    expect(palette).toEqual(LIGHT_TOKENS);
    expect(Object.isFrozen(palette)).toBe(true);
    applyThemeMode("dark");
    expect(resolveStorePalette()).toEqual(DARK_TOKENS);
    expect(apiMock.fetchSuperfish).not.toHaveBeenCalled();
  });

  it("hydrateThemeFromOverview adopts mode/pref/source, ignores old stubs safely, and avoids duplicate notifications", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeThemeStore(listener);
    // Old overview stub: no themeColors -> keep default pref, update mode.
    hydrateThemeFromOverview({ quietMode: true, autoAnswerQuestions: false, themeMode: "dark" });
    let snapshot = getThemeSnapshot();
    expect(snapshot.themeMode).toBe("dark");
    expect(snapshot.pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(snapshot.source).toBe("default");
    expect(snapshot.hydrated).toBe(true);
    expect(resolveStorePalette().bg).toBe("#0b1326");
    expect(listener).toHaveBeenCalledTimes(1);

    const warm = applyPreset("warm");
    hydrateThemeFromOverview(overviewPrefs(warm, "saved", "dark"));
    snapshot = getThemeSnapshot();
    // 旧命名预设 warm 已退役：即使服务端标记 saved，也回落当前晴海品牌默认。
    expect(snapshot.pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(snapshot.source).toBe("saved");
    expect(snapshot.themeMode).toBe("dark");
    expect(resolveStorePalette().bg).toBe("#0b1326");
    const callsAfterWarm = listener.mock.calls.length;
    const snapshotAfterWarm = getThemeSnapshot();

    // Same payload again -> no new snapshot and no notification.
    hydrateThemeFromOverview(overviewPrefs(applyPreset("warm"), "saved", "dark"));
    expect(getThemeSnapshot()).toBe(snapshotAfterWarm);
    expect(listener).toHaveBeenCalledTimes(callsAfterWarm);

    // Unavailable keeps the existing pref and marks source unavailable.
    hydrateThemeFromOverview(overviewPrefs(DEFAULT_THEME_PALETTE, "unavailable", "light"));
    snapshot = getThemeSnapshot();
    expect(snapshot.pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(snapshot.source).toBe("unavailable");
    expect(snapshot.themeMode).toBe("light");

    // An explicit saved custom palette is still adopted (rebased on the brand slots).
    const customSaved = setSlotOverride(applyPreset("pure"), "light", "bg", "#f0f0f0");
    hydrateThemeFromOverview(overviewPrefs(customSaved, "saved", "light"));
    snapshot = getThemeSnapshot();
    expect(snapshot.pref.light).toEqual({ bg: "#f0f0f0" });
    expect(snapshot.source).toBe("saved");
    expect(resolveStorePalette().bg).toBe("#f0f0f0");
    expect(resolveStorePalette().bg).not.toBe("#ffffff");

    // Invalid mode is ignored; no throw.
    hydrateThemeFromOverview({
      quietMode: false,
      autoAnswerQuestions: false,
      themeMode: "neon" as unknown as ThemeMode,
    });
    expect(getThemeSnapshot().themeMode).toBe("light");
    unsubscribe();
  });
});

describe("R-48 theme store — single host observer", () => {
  it("follows host dark attributes while auto and updates the resolved palette", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeThemeStore(listener);
    expect(resolveStorePalette().bg).toBe("#f3f7ff");
    document.body.setAttribute("data-ds-dark-theme", "");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(listener).toHaveBeenCalled();
    expect(getThemeSnapshot().hostDark).toBe(true);
    expect(resolveStorePalette().bg).toBe("#0b1326");
    unsubscribe();
  });

  it("forced light mode ignores host dark changes until auto is restored", async () => {
    applyThemeMode("light");
    const listener = vi.fn();
    const unsubscribe = subscribeThemeStore(listener);
    listener.mockClear();
    document.body.setAttribute("data-ds-dark-theme", "");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(resolveStorePalette().bg).toBe("#f3f7ff");
    expect(getThemeSnapshot().hostDark).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    applyThemeMode("auto");
    expect(resolveStorePalette().bg).toBe("#0b1326");
    unsubscribe();
  });
});

describe("R-48 theme store — save/reset only adopt real success", () => {
  it("low-contrast draft passes local validation and saves without auto-fix; malformed draft is still rejected locally", async () => {
    const broken = setSlotOverride(applyPreset("pure"), "light", "ink", "#ffffff");
    apiMock.fetchSuperfish.mockResolvedValueOnce(okSave(resolveThemePalette(broken)));
    const res = await saveThemeColorsToServer(broken);
    expect(res.ok).toBe(true);
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    const [path, init] = apiMock.fetchSuperfish.mock.calls[0] as [string, { method: string; body: string }];
    expect(path).toBe("/settings/theme-colors");
    expect(init.method).toBe("POST");
    expect((JSON.parse(init.body) as ThemePalettePref).light.ink).toBe("#ffffff");
    expect(getThemeSnapshot().pref.light.ink).toBe("#ffffff");
    expect(resolveStorePalette().ink).toBe("#ffffff");
    expect(getThemeSnapshot().saving).toBe(false);
    expect(checkContrast(effectiveSlots(getThemeSnapshot().pref, "light"), "light").some((item) => item.status !== "pass")).toBe(true);

    // Malformed draft is still rejected locally before any request or global change.
    resetThemeStoreForTests();
    apiMock.fetchSuperfish.mockClear();
    const invalid = await saveThemeColorsToServer({ ...broken, light: { ink: "#nothex" } });
    expect(invalid.ok).toBe(false);
    expect(invalid.error?.code).toBe("INVALID_THEME_COLORS");
    const outOfRange = await saveThemeColorsToServer({ ...broken, paperGrain: 99 });
    expect(outOfRange.ok).toBe(false);
    expect(outOfRange.error?.code).toBe("INVALID_THEME_COLORS");
    expect(apiMock.fetchSuperfish).not.toHaveBeenCalled();
    expect(getThemeSnapshot().pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(getThemeSnapshot().saving).toBe(false);
  });

  it("save posts the palette with actor attribution and updates global state only after 2xx saved", async () => {
    const sea = applyPreset("sea");
    const gate = deferred<SaveResponse>();
    apiMock.fetchSuperfish.mockReturnValueOnce(gate.promise);
    const pending = saveThemeColorsToServer(sea);
    // Synchronous before the first await: saving flag is on, global pref untouched.
    expect(getThemeSnapshot().saving).toBe(true);
    expect(getThemeSnapshot().pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    const [path, init] = apiMock.fetchSuperfish.mock.calls[0] as [string, { method: string; body: string }];
    expect(path).toBe("/settings/theme-colors");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(body).toMatchObject({ ...sea, actor: "owner" });

    await act(async () => {
      gate.resolve(okSave(sea));
      await pending;
    });
    const res = await pending;
    expect(res.ok).toBe(true);
    const snapshot = getThemeSnapshot();
    // 保存的旧命名预设以规范化后的品牌默认值回写；旧 sea 不再渲染。
    expect(snapshot.pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(snapshot.source).toBe("saved");
    expect(snapshot.previewPref).toBeNull();
    expect(snapshot.hydrated).toBe(true);
    expect(snapshot.saving).toBe(false);
  });

  it("saving an explicit custom palette adopts the canonical custom palette after a real 2xx", async () => {
    const custom = setSlotOverride(applyPreset("pure"), "light", "bg", "#f0f0f0");
    apiMock.fetchSuperfish.mockResolvedValueOnce(okSave(custom));
    const res = await saveThemeColorsToServer(custom);
    expect(res.ok).toBe(true);
    const snapshot = getThemeSnapshot();
    expect(snapshot.pref.light).toEqual({ bg: "#f0f0f0" });
    expect(snapshot.pref.preset).toBe("custom");
    expect(resolveStorePalette().bg).toBe("#f0f0f0");
    expect(resolveStorePalette().zones.warroom.accent).toBe("#0956d6");
  });

  it("failed save or missing saved flag preserves the previous global palette and returns the real error", async () => {
    const warm = applyPreset("warm");
    hydrateThemeFromOverview(overviewPrefs(warm, "saved", "light"));
    apiMock.fetchSuperfish
      .mockResolvedValueOnce({ ok: false, code: "THEME_COLORS_SAVE_FAILED", message: "写入设置失败，请重试" })
      .mockResolvedValueOnce({
        ok: true,
        data: { saved: false, pref: applyPreset("sea"), effective: {} },
        durationMs: 1,
        ts: "2026-12-29T08:00:00.000Z",
      })
      .mockRejectedValueOnce(new Error("网络抖动"));

    const first = await saveThemeColorsToServer(applyPreset("sea"));
    expect(first.ok).toBe(false);
    expect(first.error).toEqual({ code: "THEME_COLORS_SAVE_FAILED", message: "写入设置失败，请重试" });
    expect(getThemeSnapshot().pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(getThemeSnapshot().saving).toBe(false);

    const second = await saveThemeColorsToServer(applyPreset("contrast"));
    expect(second.ok).toBe(false);
    expect(second.error?.code).toBe("THEME_COLORS_SAVE_FAILED");
    expect(getThemeSnapshot().pref).toEqual(DEFAULT_THEME_PALETTE);

    const third = await saveThemeColorsToServer(applyPreset("contrast"));
    expect(third.ok).toBe(false);
    expect(third.error?.message).toContain("网络抖动");
    expect(getThemeSnapshot().pref).toEqual(DEFAULT_THEME_PALETTE);
  });

  it("discards a stale earlier save response when a newer save has superseded it", async () => {
    const first = deferred<SaveResponse>();
    const second = deferred<SaveResponse>();
    apiMock.fetchSuperfish
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const pendingFirst = saveThemeColorsToServer(applyPreset("sea"));
    const pendingSecond = saveThemeColorsToServer(applyPreset("contrast"));
    expect(getThemeSnapshot().saving).toBe(true);

    first.resolve(okSave(applyPreset("sea")));
    const firstResult = await pendingFirst;
    expect(firstResult.ok).toBe(false);
    expect(firstResult.error?.code).toBe("THEME_COLORS_SAVE_STALE");
    // The stale response must not replace the default or clear the newer request's saving flag.
    expect(getThemeSnapshot().pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(getThemeSnapshot().saving).toBe(true);

    second.resolve(okSave(applyPreset("contrast")));
    const secondResult = await pendingSecond;
    expect(secondResult.ok).toBe(true);
    expect(getThemeSnapshot().pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(getThemeSnapshot().saving).toBe(false);
  });

  it("reset posts mode+actor and adopts the returned palette only on success", async () => {
    hydrateThemeFromOverview(overviewPrefs(applyPreset("amber"), "saved", "dark"));
    apiMock.fetchSuperfish
      .mockResolvedValueOnce({ ok: false, code: "THEME_COLORS_RESET_FAILED", message: "恢复失败" })
      .mockResolvedValueOnce(okSave(DEFAULT_THEME_PALETTE));
    const failed = await resetThemeColorsToServer("dark");
    expect(failed.ok).toBe(false);
    expect(failed.error?.message).toBe("恢复失败");
    expect(getThemeSnapshot().pref).toEqual(DEFAULT_THEME_PALETTE);

    const succeeded = await resetThemeColorsToServer("all");
    expect(succeeded.ok).toBe(true);
    expect(apiMock.fetchSuperfish).toHaveBeenLastCalledWith(
      "/settings/theme-colors/reset",
      expect.objectContaining({ method: "POST" }),
    );
    const lastBody = JSON.parse((apiMock.fetchSuperfish.mock.calls[1] as [string, { body: string }])[1].body);
    expect(lastBody).toEqual({ mode: "all", actor: "owner" });
    expect(getThemeSnapshot().pref).toEqual(resolveThemePalette(DEFAULT_THEME_PALETTE));
    expect(getThemeSnapshot().source).toBe("saved");
  });
});

describe("R-48 theme store — preview override and zero-fetch consumers", () => {
  it("preview overrides only the resolved palette and hook consumers re-render on change", () => {
    function Probe() {
      const palette = useResolvedPalette();
      const snapshot = useThemeStore();
      return (
        <div
          data-testid="theme-probe"
          data-bg={palette.bg}
          data-preview={snapshot.previewPref === null ? "0" : "1"}
        />
      );
    }
    render(<Probe />);
    const probe = screen.getByTestId("theme-probe");
    expect(probe.getAttribute("data-bg")).toBe("#f3f7ff");
    expect(probe.getAttribute("data-preview")).toBe("0");

    // 旧 warm 预览已退役：不能覆盖保存值，回退到当前保存色板（previewPref=null）。
    act(() => setThemePreview(applyPreset("warm")));
    expect(probe.getAttribute("data-bg")).toBe("#f3f7ff");
    expect(probe.getAttribute("data-preview")).toBe("0");
    expect(getThemeSnapshot().previewPref).toBeNull();

    // 显式自定义预览生效；清空后回退保存值。
    const previewCustom = setSlotOverride(DEFAULT_THEME_PALETTE, "light", "bg", "#f6f2e8");
    act(() => setThemePreview(previewCustom));
    expect(probe.getAttribute("data-bg")).toBe("#f6f2e8");
    expect(probe.getAttribute("data-preview")).toBe("1");
    expect(getThemeSnapshot().pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(resolveStorePalette().bg).toBe("#f6f2e8");

    act(() => setThemePreview(null));
    expect(probe.getAttribute("data-bg")).toBe("#f3f7ff");
    expect(probe.getAttribute("data-preview")).toBe("0");
    expect(apiMock.fetchSuperfish).not.toHaveBeenCalled();
  });

  it("mounting PrefsSection with CustomThemeEditor fold entry / 8-slot interactions and SfDialog never issues automatic /settings/theme-colors GET", async () => {
    apiMock.fetchSuperfish.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
      const method = String(init?.method ?? "GET").toUpperCase();
      if (path === "/settings/theme-colors" && method === "POST") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as ThemePalettePref & { actor?: string };
        const { actor: _actor, ...paletteBody } = parsed;
        return okSave(resolveThemePalette(paletteBody as ThemePalettePref));
      }
      if (path === "/settings/theme-colors/reset" && method === "POST") {
        return okSave(DEFAULT_THEME_PALETTE);
      }
      if (path === "/loading-tips") {
        return {
          ok: true,
          data: { tips: ["小提示"], defaults: ["小提示"], isCustom: false, updatedAt: null },
          durationMs: 1,
          ts: "2026-12-29T08:00:00.000Z",
        };
      }
      return { ok: false, code: "HTTP_404", message: `unexpected ${path}` };
    });
    const onNotice = vi.fn();
    const onError = vi.fn();
    const view = render(
      <PrefsSection
        prefs={null}
        themeMode="auto"
        onThemeModeChange={vi.fn()}
        onReload={vi.fn(async () => {})}
        onError={onError}
        onNotice={onNotice}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const themeColorCalls = () => apiMock.fetchSuperfish.mock.calls.filter(([path]) =>
      String(path).startsWith("/settings/theme-colors"),
    );
    const themeColorGets = () => themeColorCalls().filter(([, init]) => {
      const method = String((init as { method?: string } | undefined)?.method ?? "GET").toUpperCase();
      return method === "GET";
    });
    // 挂载即零 theme-colors 自动请求（既无 GET 也无 POST）。
    expect(themeColorCalls()).toHaveLength(0);

    // 与 v3-r48-theme-ui 一致的通过判据：明暗三态 tabs 保留，字号四档保留，旧配色编辑器/5 预设/旧锚点撤下。
    const themeList = screen.getByRole("tablist", { name: "界面主题" });
    expect(within(themeList).getAllByRole("tab").map((el) => el.textContent)).toEqual(["跟随 DSH", "浅色", "深色"]);
    expect(within(themeList).getByRole("tab", { name: "跟随 DSH" }).getAttribute("aria-selected")).toBe("true");
    expect(within(themeList).getByRole("tab", { name: "浅色" }).getAttribute("aria-selected")).toBe("false");
    expect(within(themeList).getByRole("tab", { name: "深色" }).getAttribute("aria-selected")).toBe("false");
    const sizeList = screen.getByRole("tablist", { name: "界面字号" });
    expect(within(sizeList).getAllByRole("tab").map((el) => el.textContent)).toEqual([
      "标准 15px", "舒适 16px", "大号 18px", "特大 20px",
    ]);
    expect(screen.queryByTestId("theme-color-editor")).toBeNull();
    expect(screen.queryByText("配色方案")).toBeNull();
    expect(screen.queryByText("调整配色 ▾")).toBeNull();
    expect(screen.queryByTestId(/^theme-preset-/)).toBeNull();
    expect(document.querySelector('[data-setting-anchor="prefs-palette"]')).toBeNull();

    // CustomThemeEditor 真实折叠入口：位于「界面主题」之后、「界面字号」之前，默认收起。
    const themeAnchor = document.querySelector('[data-setting-anchor="prefs-theme"]') as HTMLElement;
    const fontAnchor = document.querySelector('[data-setting-anchor="prefs-font-size"]') as HTMLElement;
    const entryRow = document.getElementById("prefs-custom-theme") as HTMLElement;
    expect(entryRow).toBeTruthy();
    expect(entryRow.getAttribute("data-custom-theme-entry")).toBe("1");
    expect(themeAnchor.compareDocumentPosition(entryRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(entryRow.compareDocumentPosition(fontAnchor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const entryBtn = within(entryRow).getByRole("button", { name: "基于晴海创建" }) as HTMLButtonElement;
    expect(entryBtn.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelector('[data-setting-anchor="prefs-custom-theme"]')).toBeNull();

    // 点击真实入口展开：8 槽亮色/暗色取色器与 hex 输入齐备，打开本身不发任何请求。
    fireEvent.click(entryBtn);
    const panel = document.querySelector('[data-setting-anchor="prefs-custom-theme"]') as HTMLElement;
    expect(panel).toBeTruthy();
    expect(screen.getByRole("button", { name: "收起编辑器" }).getAttribute("aria-expanded")).toBe("true");
    expect(themeColorCalls()).toHaveLength(0);

    expect(SLOT_KEYS).toHaveLength(8);
    expect(panel.querySelectorAll("[data-slot]")).toHaveLength(8);
    const modeTabs = within(panel).getByRole("tablist", { name: "自定义主题明暗模式" });
    expect(within(modeTabs).getAllByRole("tab").map((el) => el.textContent)).toEqual(["亮色", "暗色"]);
    expect(within(modeTabs).getByRole("tab", { name: "亮色" }).getAttribute("aria-selected")).toBe("true");

    const lightDefaults = effectiveSlots(DEFAULT_THEME_PALETTE, "light");
    for (const key of SLOT_KEYS) {
      const hex = screen.getByTestId(`custom-theme-hex-light-${key}`) as HTMLInputElement;
      expect(hex.value.toLowerCase()).toBe(lightDefaults[key]!.toLowerCase());
      expect(screen.getByTestId(`custom-theme-color-light-${key}`).getAttribute("type")).toBe("color");
    }
    fireEvent.click(within(modeTabs).getByRole("tab", { name: "暗色" }));
    const darkDefaults = effectiveSlots(DEFAULT_THEME_PALETTE, "dark");
    for (const key of SLOT_KEYS) {
      const hex = screen.getByTestId(`custom-theme-hex-dark-${key}`) as HTMLInputElement;
      expect(hex.value.toLowerCase()).toBe(darkDefaults[key]!.toLowerCase());
      expect(screen.getByTestId(`custom-theme-color-dark-${key}`).getAttribute("type")).toBe("color");
    }
    fireEvent.click(within(modeTabs).getByRole("tab", { name: "亮色" }));
    expect(themeColorGets()).toHaveLength(0);

    // 真实预览交互：hex 与原生取色器都驱动 previewPref，不改已保存 pref、不触发任何 theme-colors 请求。
    fireEvent.change(screen.getByTestId("custom-theme-hex-light-bg"), { target: { value: "#f6f2e8" } });
    expect(getThemeSnapshot().previewPref).not.toBeNull();
    expect(effectiveSlots(getThemeSnapshot().previewPref!, "light").bg).toBe("#f6f2e8");
    expect(getThemeSnapshot().pref).toEqual(DEFAULT_THEME_PALETTE);
    expect(screen.getByTestId("custom-theme-save-state").textContent).toContain("未保存");

    fireEvent.change(screen.getByTestId("custom-theme-color-light-accent"), { target: { value: "#123456" } });
    expect((screen.getByTestId("custom-theme-hex-light-accent") as HTMLInputElement).value).toBe("#123456");
    expect(effectiveSlots(getThemeSnapshot().previewPref!, "light").accent).toBe("#123456");
    expect(themeColorCalls()).toHaveLength(0);
    expect(themeColorGets()).toHaveLength(0);

    // 恢复已保存配色：清空预览、回显默认槽位、零写请求。
    fireEvent.click(within(panel).getByRole("button", { name: "恢复已保存配色" }));
    expect(getThemeSnapshot().previewPref).toBeNull();
    expect((screen.getByTestId("custom-theme-hex-light-bg") as HTMLInputElement).value.toLowerCase())
      .toBe(lightDefaults.bg!.toLowerCase());
    expect(themeColorCalls()).toHaveLength(0);

    // 低对比度只警告不阻塞：ink 接近 surface 时出现非 pass 项与建议文案，保存按钮保持可点且确实发出唯一一次 POST。
    fireEvent.change(screen.getByTestId("custom-theme-hex-light-ink"), { target: { value: "#fefefe" } });
    const contrastBox = within(panel).getByLabelText("对比度体检");
    expect(Number(contrastBox.getAttribute("data-nonpass-count"))).toBeGreaterThan(0);
    const inkSurfaceRow = contrastBox.querySelector('[data-contrast-id="ink-surface"]') as HTMLElement;
    expect(inkSurfaceRow.getAttribute("data-status")).not.toBe("pass");
    const warning = within(panel).getByTestId("custom-theme-contrast-warning");
    expect(warning.textContent).toContain("建议");
    expect(warning.textContent).toContain("不会阻塞");

    const saveBtn = within(panel).getByRole("button", { name: "保存自定义主题" }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    expect(saveBtn.hasAttribute("disabled")).toBe(false);
    fireEvent.click(saveBtn);
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("已保存")));
    const postCalls = themeColorCalls().filter(([, init]) =>
      String((init as { method?: string } | undefined)?.method ?? "GET").toUpperCase() === "POST",
    );
    expect(postCalls).toHaveLength(1);
    const postBody = JSON.parse(String((postCalls[0]![1] as { body?: string }).body)) as Record<string, unknown>;
    expect(postBody).toMatchObject({ version: 1, basePreset: "sea", preset: "custom", actor: "owner" });
    expect((postBody.light as Record<string, string>).ink).toBe("#fefefe");
    await waitFor(() => expect(getThemeSnapshot().saving).toBe(false));
    expect(effectiveSlots(getThemeSnapshot().pref, "light").ink).toBe("#fefefe");
    expect(onError).toHaveBeenLastCalledWith(null);
    // 全链路（挂载 + 展开 + 预览 + 恢复 + 低对比度保存）始终零自动 GET。
    expect(themeColorGets()).toHaveLength(0);

    // 收起编辑器：面板卸载、无未保存预览残留。
    fireEvent.click(screen.getByRole("button", { name: "收起编辑器" }));
    expect(document.querySelector('[data-setting-anchor="prefs-custom-theme"]')).toBeNull();
    expect(getThemeSnapshot().previewPref).toBeNull();
    view.unmount();

    // A custom saved palette flows into the dialog portal root variables.
    const custom = setSlotOverride(applyPreset("pure"), "dark", "bg", "#010203");
    hydrateThemeFromOverview(overviewPrefs(custom, "saved", "dark"));
    const dialogView = render(
      <SfDialog open title="配色测试弹窗" onClose={() => {}}>
        内容
      </SfDialog>,
    );
    const portal = document.body.querySelector(".sf-dialog-portal-root") as HTMLElement;
    expect(portal.getAttribute("data-theme")).toBe("dark");
    expect(portal.style.getPropertyValue("--sf-bg")).toBe("#010203");
    expect(portal.style.colorScheme).toBe("dark");
    dialogView.unmount();
    cleanup();
    expect(themeColorGets()).toHaveLength(0);
  });
});

describe("R-48 theme store — paperGrain-only custom preview / save / restore & legacy negatives", () => {
  const paperOnlyPref = (paperGrain: number): ThemePalettePref => ({
    version: 1,
    basePreset: "sea",
    preset: "custom",
    paperGrain,
    light: {},
    dark: {},
  });

  it("仅改 paperGrain 的自定义预览不被判 legacy 清空，previewPref 与全局 token/--folio-fibre 同步，null 恢复已保存", () => {
    const savedWithGrain = paperOnlyPref(24);
    hydrateThemeFromOverview(overviewPrefs(savedWithGrain, "saved", "light"));
    expect(getThemeSnapshot().pref.paperGrain).toBe(24);
    expect(resolveStorePalette().paperGrain).toBe(24);

    function Probe() {
      const tokens = useResolvedPalette("system");
      const snap = useThemeStore();
      return (
        <div
          data-testid="grain-probe"
          data-grain={tokens.paperGrain}
          data-preview={snap.previewPref === null ? "0" : "1"}
          style={tokensToCssVars(tokens, "system")}
        />
      );
    }
    render(<Probe />);
    const probe = screen.getByTestId("grain-probe");
    expect(probe.getAttribute("data-grain")).toBe("24");
    expect(probe.style.getPropertyValue("--folio-fibre")).toContain("url(");

    // 仅纸纹差（light/dark 均为空）：60 与 0 都进入 previewPref，不被清空。
    act(() => setThemePreview(paperOnlyPref(60)));
    expect(getThemeSnapshot().previewPref).not.toBeNull();
    expect(getThemeSnapshot().previewPref!.paperGrain).toBe(60);
    expect(probe.getAttribute("data-grain")).toBe("60");
    expect(probe.getAttribute("data-preview")).toBe("1");
    expect(probe.style.getPropertyValue("--folio-fibre")).toContain("data:image/svg+xml");
    expect(getThemeSnapshot().pref.paperGrain).toBe(24); // 已保存基线不被预览污染

    act(() => setThemePreview(paperOnlyPref(0)));
    expect(getThemeSnapshot().previewPref).not.toBeNull();
    expect(getThemeSnapshot().previewPref!.paperGrain).toBe(0);
    expect(probe.getAttribute("data-grain")).toBe("0");
    expect(probe.style.getPropertyValue("--folio-fibre")).toBe("linear-gradient(0deg, transparent, transparent)");

    act(() => setThemePreview(null));
    expect(getThemeSnapshot().previewPref).toBeNull();
    expect(probe.getAttribute("data-preview")).toBe("0");
    expect(probe.getAttribute("data-grain")).toBe("24");

    // 旧五套具名预设预览仍全部退役：previewPref 落回 null，不注入 warm 45 纸纹。
    for (const id of PRESET_ORDER) {
      act(() => setThemePreview(applyPreset(id)));
      expect(getThemeSnapshot().previewPref, id).toBeNull();
      expect(resolveStorePalette().paperGrain, id).toBe(24);
    }
    expect(apiMock.fetchSuperfish).not.toHaveBeenCalled();
  });

  it("仅纸纹自定义保存 0/60 往返与 hydrate 保留；非法 paperGrain 本地拒绝不上行；reset(all) 归零", async () => {
    apiMock.fetchSuperfish.mockImplementation(async (_path: string, init?: { body?: string }) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as ThemePalettePref & { actor?: string };
      const { actor: _actor, ...paletteBody } = parsed;
      return okSave(resolveThemePalette(paletteBody as ThemePalettePref));
    });

    const first = await saveThemeColorsToServer(paperOnlyPref(60));
    expect(first.ok).toBe(true);
    expect(first.pref?.paperGrain).toBe(60);
    let snap = getThemeSnapshot();
    expect(snap.pref.paperGrain).toBe(60);
    expect(snap.pref.preset).toBe("custom");
    expect(snap.pref.light).toEqual({});
    expect(snap.pref.dark).toEqual({});
    expect(snap.source).toBe("saved");
    expect(snap.previewPref).toBeNull();
    expect(resolveStorePalette().paperGrain).toBe(60);

    const second = await saveThemeColorsToServer(paperOnlyPref(0));
    expect(second.ok).toBe(true);
    expect(getThemeSnapshot().pref.paperGrain).toBe(0);
    expect(resolveStorePalette().paperGrain).toBe(0);

    const callsAfterValid = apiMock.fetchSuperfish.mock.calls.length;
    for (const bad of [-1, 61, 1.5, Number.NaN, "20" as unknown as number]) {
      const res = await saveThemeColorsToServer({ ...paperOnlyPref(20), paperGrain: bad });
      expect(res.ok).toBe(false);
      expect(res.error?.code).toBe("INVALID_THEME_COLORS");
    }
    expect(apiMock.fetchSuperfish.mock.calls.length).toBe(callsAfterValid);
    expect(getThemeSnapshot().pref.paperGrain).toBe(0);

    // overview 回显仅纸纹自定义同样保留。
    hydrateThemeFromOverview(overviewPrefs(paperOnlyPref(45), "saved", "dark"));
    snap = getThemeSnapshot();
    expect(snap.pref.paperGrain).toBe(45);
    expect(resolveStorePalette().paperGrain).toBe(45);
    expect(resolveStorePalette().dark).toBe(true);

    apiMock.fetchSuperfish.mockResolvedValueOnce(okSave(DEFAULT_THEME_PALETTE));
    const reset = await resetThemeColorsToServer("all");
    expect(reset.ok).toBe(true);
    expect(getThemeSnapshot().pref.paperGrain).toBe(0);
    expect(resolveStorePalette().paperGrain).toBe(0);
  });
});
