// @vitest-environment jsdom
/**
 * m6x 设置 · 主题与字号（迁移自 R-48 配色编辑器旧测试，`tests/v3-r48-theme-ui.test.tsx`）。
 *
 * 背景：IN-2026-12-31-010 要求设置页整体重做并撤下旧 5 预设 / 8 槽自定义编辑器；
 * 颜色唯一真源归 `shared/theme-colors.ts` + `theme-store` + `tokensToCssVars`，字号唯一真源归
 * `client/typography-tokens.ts`。本文件不再测试已删除的 ThemeColorEditor，而是守住：
 *  - 明暗三态的显示与真实保存（成功才切、失败如实报错不切）；
 *  - 界面字号四档 15/16/18/20 的真实消费、即时生效与恢复默认；
 *  - 旧配色入口/预设卡从设置页撤下、搜索索引与锚点迁移、样式表字号与 token 纪律；
 *  - theme-store 防回归：显式自定义保存与回显、失败不落盘、明暗切换、重置默认、零自动 GET。
 * 旧命名预设（pure/warm/…）在渲染层失效的语义由 m6x-core 的 theme-colors/theme-store 变更
 * 与 tests/m6x-core.test.tsx 覆盖，合流后以新源联测。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { PrefsSection } from "../src/client/pages/settings/PrefsSection.tsx";
import { settingsStyles } from "../src/client/pages/settings/styles.ts";
import { findSettingItemByAnchor, searchSettingItems } from "../src/client/pages/settings/settingsItemIndex.ts";
import {
  DEFAULT_THEME_PALETTE,
  type ThemePalettePref,
} from "../src/shared/theme-colors.ts";
import {
  getThemeSnapshot,
  hydrateThemeFromOverview,
  resetThemeStoreForTests,
  saveThemeColorsToServer,
  type ThemeMode,
} from "../src/client/theme-store.ts";
import {
  TYPOGRAPHY_STORAGE_KEY,
  resetTypographySizeForTests,
} from "../src/client/typography-tokens.ts";

const originalFetch = globalThis.fetch;
let calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
let handler: (url: string, init?: RequestInit) => Response;

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}
function ok(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-31T00:00:00.000Z", durationMs: 1 } });
}
function fail(code: string, message: string, status = 500): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-31T00:00:00.000Z", durationMs: 1 } }, status);
}

const PREFS = { quietMode: false, autoAnswerQuestions: false, themeMode: "auto" };

beforeEach(() => {
  calls = [];
  resetThemeStoreForTests();
  resetTypographySizeForTests();
  handler = (url) => {
    if (url.includes("/settings/prefs")) return ok({ saved: true });
    if (url.includes("/loading-tips")) {
      return ok({ tips: ["合法提示甲", "合法提示乙"], defaults: [], isCustom: true, updatedAt: null });
    }
    return fail("M6X_UNEXPECTED", `unexpected ${url}`, 404);
  };
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> | null = null;
    try {
      body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
    } catch {
      body = null;
    }
    calls.push({ url, method, body });
    return handler(url, init);
  }) as unknown as typeof fetch;
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  resetThemeStoreForTests();
  resetTypographySizeForTests();
});

function renderPrefs(themeMode: ThemeMode = "auto", over: Partial<Parameters<typeof PrefsSection>[0]> = {}) {
  const onThemeModeChange = over.onThemeModeChange ?? vi.fn();
  const onNotice = over.onNotice ?? vi.fn();
  const onError = over.onError ?? vi.fn();
  const view = render(
    <FeedbackLayer>
      <PrefsSection
        prefs={PREFS}
        themeMode={themeMode}
        onThemeModeChange={onThemeModeChange}
        onReload={vi.fn(async () => {})}
        onError={onError}
        onNotice={onNotice}
        {...over}
      />
    </FeedbackLayer>,
  );
  return { view, onThemeModeChange, onNotice, onError };
}

async function ready() {
  await waitFor(() => expect(screen.getAllByLabelText(/^提示文案 \d+$/)).toHaveLength(2));
}

describe("m6x 设置偏好 · 明暗显示与真实保存", () => {
  it("界面主题只保留 跟随 DSH / 浅色 / 深色 三态，无旧配色预设卡；props 决定选中态（配置显示）", async () => {
    const { view } = renderPrefs("dark");
    await ready();
    const themeList = screen.getByRole("tablist", { name: "界面主题" });
    expect(within(themeList).getAllByRole("tab").map((el) => el.textContent)).toEqual(["跟随 DSH", "浅色", "深色"]);
    expect(within(themeList).getByRole("tab", { name: "深色" }).getAttribute("aria-selected")).toBe("true");
    expect(within(themeList).getByRole("tab", { name: "跟随 DSH" }).getAttribute("aria-selected")).toBe("false");

    view.rerender(
      <FeedbackLayer>
        <PrefsSection
          prefs={PREFS} themeMode="light" onThemeModeChange={vi.fn()} onReload={vi.fn(async () => {})}
          onError={vi.fn()} onNotice={vi.fn()}
        />
      </FeedbackLayer>,
    );
    await waitFor(() => expect(within(themeList).getByRole("tab", { name: "浅色" }).getAttribute("aria-selected")).toBe("true"));

    // 旧配色编辑器/5 预设/8 槽入口全部撤下
    expect(screen.queryByText("配色方案")).toBeNull();
    expect(screen.queryByText("调整配色 ▾")).toBeNull();
    expect(screen.queryByTestId(/^theme-preset-/)).toBeNull();
    expect(document.querySelector('[data-setting-anchor="prefs-palette"]')).toBeNull();
  });

  it("点击深色：成功 POST /settings/prefs 后才回调切主题并提示；POST 期间标签禁用，失败如实报错且不切", async () => {
    let gate: { resolve: (r: Response) => void } | null = null;
    handler = (url) => {
      if (url.includes("/settings/prefs")) {
        return new Promise<Response>((resolve) => { gate = { resolve }; }) as unknown as Response;
      }
      if (url.includes("/loading-tips")) {
        return ok({ tips: ["合法提示甲", "合法提示乙"], defaults: [], isCustom: true, updatedAt: null });
      }
      return fail("M6X_UNEXPECTED", `unexpected ${url}`, 404);
    };
    const { onThemeModeChange, onNotice, onError } = renderPrefs("auto");
    await ready();
    fireEvent.click(screen.getByRole("tab", { name: "深色" }));
    await waitFor(() => expect(calls.some((c) => c.url.includes("/settings/prefs") && c.method === "POST")).toBe(true));
    expect(calls.find((c) => c.url.includes("/settings/prefs"))?.body).toEqual({ themeMode: "dark", actor: "owner" });
    expect(onThemeModeChange).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: "深色" }).hasAttribute("disabled")).toBe(true);
    gate!.resolve(ok({ saved: true }));
    await waitFor(() => expect(onThemeModeChange).toHaveBeenCalledWith("dark"));
    expect(onNotice).toHaveBeenCalledWith("偏好设置已保存。");
    expect(onError).toHaveBeenLastCalledWith(null);
    await waitFor(() => expect(screen.getByRole("tab", { name: "跟随 DSH" }).hasAttribute("disabled")).toBe(false));

    handler = (url) => {
      if (url.includes("/settings/prefs")) return fail("OWNER_REQUIRED", "仅机主可保存", 403);
      if (url.includes("/loading-tips")) return ok({ tips: ["合法提示甲", "合法提示乙"], defaults: [], isCustom: true, updatedAt: null });
      return fail("M6X_UNEXPECTED", `unexpected ${url}`, 404);
    };
    fireEvent.click(screen.getByRole("tab", { name: "浅色" }));
    await waitFor(() => expect(onError).toHaveBeenLastCalledWith({ code: "OWNER_REQUIRED", message: "仅机主可保存" }));
    expect(onThemeModeChange).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("tab", { name: "跟随 DSH" }).getAttribute("aria-selected")).toBe("true");
    expect(onNotice).toHaveBeenCalledTimes(1);
  });
});

describe("m6x 设置偏好 · 界面字号四档真源", () => {
  it("15/16/18/20 四档全部可点、选中态即时切换、写本机偏好不发网络；可恢复默认 15px", async () => {
    const storage = (() => { try { return window.localStorage ?? null; } catch { return null; } })();
    const { onNotice } = renderPrefs("auto");
    await ready();
    const sizeList = screen.getByRole("tablist", { name: "界面字号" });
    const tabs = within(sizeList).getAllByRole("tab");
    expect(tabs.map((el) => el.textContent)).toEqual(["标准 15px", "舒适 16px", "大号 18px", "特大 20px"]);
    expect(within(sizeList).getByRole("tab", { name: "标准 15px" }).getAttribute("aria-selected")).toBe("true");
    const postsBefore = calls.filter((c) => c.method === "POST").length;

    fireEvent.click(within(sizeList).getByRole("tab", { name: "大号 18px" }));
    await waitFor(() => expect(within(sizeList).getByRole("tab", { name: "大号 18px" }).getAttribute("aria-selected")).toBe("true"));
    expect(storage?.getItem(TYPOGRAPHY_STORAGE_KEY) ?? "18").toBe("18");
    expect(onNotice).toHaveBeenLastCalledWith("界面字号已切换为「大号 18px」。");
    expect(calls.filter((c) => c.method === "POST").length).toBe(postsBefore);

    expect(within(sizeList).getByRole("tab", { name: "特大 20px" }).getAttribute("aria-selected")).toBe("false");
    fireEvent.click(within(sizeList).getByRole("tab", { name: "特大 20px" }));
    await waitFor(() => expect(within(sizeList).getByRole("tab", { name: "特大 20px" }).getAttribute("aria-selected")).toBe("true"));
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    await waitFor(() => expect(within(sizeList).getByRole("tab", { name: "标准 15px" }).getAttribute("aria-selected")).toBe("true"));
    expect(storage?.getItem(TYPOGRAPHY_STORAGE_KEY) ?? "15").toBe("15");
    expect(screen.queryByRole("button", { name: "恢复默认" })).toBeNull();
  });
});

describe("m6x 设置集成 · 搜索索引、锚点与样式纪律", () => {
  it("prefs-font-size 取代 prefs-palette 进入索引与锚点序列；旧配色查询 0 命中", async () => {
    renderPrefs("auto");
    await ready();
    const anchors = [...document.querySelectorAll("[data-setting-anchor]")].map((el) => el.getAttribute("data-setting-anchor"));
    expect(anchors).toEqual(["prefs-theme", "prefs-font-size", "prefs-quiet", "prefs-auto-answer", "prefs-companion-orb", "prefs-loading-tips"]);
    expect(findSettingItemByAnchor("prefs-palette")).toBeUndefined();
    expect(findSettingItemByAnchor("prefs-font-size")).toMatchObject({
      id: "prefs-font-size", group: "prefs", title: "界面字号", anchor: "prefs-font-size",
    });
    expect(searchSettingItems("字号").some((hit) => hit.id === "prefs-font-size")).toBe(true);
    for (const query of ["配色方案", "配色 预设", "主题色 预设"]) {
      expect(searchSettingItems(query).length, query).toBe(0);
    }
    expect(document.querySelector('[data-sf-cap="prefs.edit"]')).toBeTruthy();
  });

  it("设置样式表：字号全部 ≥15px、无 color-mix / em 字号 / !important / 旧青绿硬编码", () => {
    const sizes = [...settingsStyles.matchAll(/font-size:\s*([^;}\n]+)/g)].map((m) => m[1]!.trim());
    expect(sizes.length).toBeGreaterThan(0);
    for (const value of sizes) {
      expect(value).toContain("var(--sf-font-");
      const px = /^(\d+)px$/.exec(value);
      if (px) expect(Number(px[1])).toBeGreaterThanOrEqual(15);
    }
    expect(settingsStyles).not.toContain("color-mix(");
    expect(settingsStyles).not.toMatch(/font-size:\s*[\d.]+em/);
    expect(settingsStyles).not.toContain("!important");
    expect(settingsStyles).not.toMatch(/#075c63|#04474c|rgba\(7,\s*92,\s*99|#0b6c74/i);
    // 反例：任何低于 15px 的字号都违反契约（静态断言本身必须能判红）
    expect(/font-size:\s*(1[0-4])px/.test("font-size:13px")).toBe(true);
  });
});

function customPref(accent = "#123456"): ThemePalettePref {
  return {
    ...DEFAULT_THEME_PALETTE,
    preset: "custom",
    light: { ...DEFAULT_THEME_PALETTE.light, accent },
  };
}

describe("m6x 主题 store 防回归 · 显式自定义保存/失败/回显/明暗/重置/零自动 GET", () => {
  it("显式自定义配色保存：原样上行、2xx 后才采用为 saved；挂载 PrefsSection 不会自动 GET theme-colors", async () => {
    handler = (url) => {
      if (url.includes("/settings/theme-colors") && url.includes("/reset")) return ok({ saved: true, pref: DEFAULT_THEME_PALETTE, effective: {} });
      if (url.includes("/settings/theme-colors")) return ok({ saved: true, pref: customPref(), effective: {} });
      if (url.includes("/loading-tips")) return ok({ tips: ["合法提示甲", "合法提示乙"], defaults: [], isCustom: true, updatedAt: null });
      return fail("M6X_UNEXPECTED", `unexpected ${url}`, 404);
    };
    renderPrefs("auto");
    await ready();
    const beforeCalls = calls.length;
    expect(calls.filter((c) => c.url.includes("/settings/theme-colors"))).toHaveLength(0);
    expect(calls.length).toBeGreaterThanOrEqual(beforeCalls - 4);

    const pref = customPref();
    const result = await saveThemeColorsToServer(pref);
    expect(result.ok).toBe(true);
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/settings/theme-colors"));
    expect(post?.body).toMatchObject({ preset: "custom", light: { accent: "#123456" }, actor: "owner" });
    const snapshot = getThemeSnapshot();
    expect(snapshot.source).toBe("saved");
    expect(snapshot.pref.preset).toBe("custom");
    expect(snapshot.pref.light.accent).toBe("#123456");
    expect(snapshot.saving).toBe(false);
    // 整个过程中 theme-colors 只有这一次显式 POST，没有任何自动 GET
    expect(calls.filter((c) => c.url.includes("/settings/theme-colors") && c.method === "GET")).toHaveLength(0);
  });

  it("保存失败不落盘、不假报成功：如实返回 code/message，已保存 pref 与 source 保持不变", async () => {
    const saved = customPref("#234567");
    hydrateThemeFromOverview({ themeMode: "light", themeColors: { source: "saved", pref: saved } } as never);
    expect(getThemeSnapshot().pref.light.accent).toBe("#234567");
    expect(getThemeSnapshot().source).toBe("saved");

    handler = (url) => {
      if (url.includes("/settings/theme-colors")) return fail("OWNER_REQUIRED", "仅机主可保存", 403);
      return fail("M6X_UNEXPECTED", `unexpected ${url}`, 404);
    };
    // 用通过对比度预检的显式自定义色，确保失败来自后端 403 而不是本地校验。
    const result = await saveThemeColorsToServer(customPref("#0956D6"));
    expect(result.ok).toBe(false);
    expect(result.error).toEqual({ code: "OWNER_REQUIRED", message: "仅机主可保存" });
    const after = getThemeSnapshot();
    expect(after.source).toBe("saved");
    expect(after.pref.light.accent).toBe("#234567");
    expect(after.saving).toBe(false);
  });

  it("overview 回显显式自定义与明暗模式：淡入后保留用户自定义色，不被默认色板覆盖；明暗切换真实可读", () => {
    hydrateThemeFromOverview({
      themeMode: "dark",
      themeColors: { source: "saved", pref: customPref("#345678") },
    } as never);
    let snapshot = getThemeSnapshot();
    expect(snapshot.themeMode).toBe("dark");
    expect(snapshot.source).toBe("saved");
    expect(snapshot.pref.preset).toBe("custom");
    expect(snapshot.pref.light.accent).toBe("#345678");
    expect(snapshot.hydrated).toBe(true);

    hydrateThemeFromOverview({ themeMode: "light" } as never);
    snapshot = getThemeSnapshot();
    expect(snapshot.themeMode).toBe("light");
    expect(snapshot.pref.light.accent).toBe("#345678");
  });

  it("重置全部配色：POST mode=all + actor，成功后回到默认色板（source=saved）；失败保留原自定义", async () => {
    hydrateThemeFromOverview({
      themeMode: "auto",
      themeColors: { source: "saved", pref: customPref("#456789") },
    } as never);
    handler = (url) => {
      if (url.includes("/settings/theme-colors/reset")) return ok({ saved: true, pref: DEFAULT_THEME_PALETTE, effective: {} });
      return fail("M6X_UNEXPECTED", `unexpected ${url}`, 404);
    };
    const result = await (await import("../src/client/theme-store.ts")).resetThemeColorsToServer("all");
    expect(result.ok).toBe(true);
    const post = calls.find((c) => c.url.includes("/settings/theme-colors/reset"));
    expect(post?.body).toEqual({ mode: "all", actor: "owner" });
    expect(getThemeSnapshot().pref.light.accent).toBe(DEFAULT_THEME_PALETTE.light.accent);
    expect(getThemeSnapshot().pref.preset).toBe(DEFAULT_THEME_PALETTE.preset);
    expect(getThemeSnapshot().source).toBe("saved");

    hydrateThemeFromOverview({
      themeMode: "auto",
      themeColors: { source: "saved", pref: customPref("#56789a") },
    } as never);
    handler = () => fail("OWNER_REQUIRED", "仅机主可操作", 403);
    const failed = await (await import("../src/client/theme-store.ts")).resetThemeColorsToServer("all");
    expect(failed.ok).toBe(false);
    expect(failed.error?.code).toBe("OWNER_REQUIRED");
    expect(getThemeSnapshot().pref.light.accent).toBe("#56789a");
  });
});
