// @vitest-environment jsdom
/**
 * p2-field-theme-r7 — 现场 FieldSpacePage 真实消费 theme-store 主题与纸纹（IN-2026-12-31-026）。
 *
 * 覆盖：
 *  1. field/palette.ts 的 `fieldAliasVars` / `fieldTokensVars` 只输出真实令牌映射：
 *     所有 --fld-* 都是指向真实存在 --sf-* 令牌的 var() 引用，不写 --folio-fibre:none；
 *  2. 真实挂载 `FieldSpacePage`：保存色板 → 全站预览 → 清除预览恢复保存色板 → 暗色切换，
 *     根上 --sf-bg/--sf-surface/--sf-accent/--folio-fibre 与局部别名随之变化；
 *     标题切换器 portal 菜单（body 下）继承同一套令牌与纸纹，弹窗 SfDialog portal 同样吃同一主题；
 *  3. 真 Edge 浏览器 computed backgroundColor / backgroundImage：根、标题浮层、弹窗面板与底栏
 *     纸纹 0 为透明渐变、>0 为 SVG data URL，自定义 bg/surface 与主按钮 accent 穿透；
 *  4. 生产源码不再调用固定 `fieldThemeVars`；把根回退到 `fieldThemeVars` 后本测试直接变红。
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { act } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FieldSpacePage } from "../src/client/field/index.ts";
import { FIELD_CSS } from "../src/client/field/styles.ts";
import {
  fieldAliasVars,
  fieldTokensVars,
  fieldThemeVars,
} from "../src/client/field/palette.ts";
import {
  DEFAULT_THEME_PALETTE,
  effectiveTheme,
  paperFibreCss,
  resolveThemePalette,
  type ThemePalettePref,
} from "../src/shared/theme-colors.ts";
import { resolvePalette, tokensToCssVars } from "../src/client/theme.ts";
import {
  applyThemeMode,
  getThemeSnapshot,
  hydrateThemeFromOverview,
  resetThemeStoreForTests,
  setThemePreview,
} from "../src/client/theme-store.ts";
import { windowStyles } from "../src/client/atelier/windowStyles.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import type { SettingsOverviewDto } from "../src/client/api.ts";
import { makeBackend, LAST_SPACE_KEY } from "./soul-s1-mock-backend.ts";
import { dshRootCandidates } from "../scripts/toolchain.mjs";

const SAVED_PREF: ThemePalettePref = resolveThemePalette({
  version: 1,
  basePreset: "sea",
  preset: "custom",
  paperGrain: 18,
  light: { bg: "#f7f3e8", surface: "#fffcf5", accent: "#0f8a5f" },
  dark: { bg: "#1c1826", surface: "#282234", accent: "#f29d52" },
});

const PREVIEW_PREF: ThemePalettePref = resolveThemePalette({
  version: 1,
  basePreset: "sea",
  preset: "custom",
  paperGrain: 42,
  light: { bg: "#e6f4ea", surface: "#fdf7ff", accent: "#7a3cff" },
  dark: { bg: "#221b2e", surface: "#2e2540", accent: "#ff7ad9" },
});

function savedOverviewPrefs(): SettingsOverviewDto["prefs"] {
  return {
    quietMode: false,
    autoAnswerQuestions: false,
    themeMode: "light",
    themeColors: {
      pref: SAVED_PREF,
      source: "saved",
      effective: {
        light: effectiveTheme(SAVED_PREF, "light").tokens,
        dark: effectiveTheme(SAVED_PREF, "dark").tokens,
      },
    },
  } as SettingsOverviewDto["prefs"];
}

function reducedMotionMatchMedia(query: string): MediaQueryList {
  return {
    matches: /prefers-reduced-motion/i.test(query),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  } as unknown as MediaQueryList;
}

beforeEach(() => {
  clearSuperfishCache();
  window.sessionStorage.clear();
  resetThemeStoreForTests();
  setThemePreview(null);
  applyThemeMode("light");
  vi.stubGlobal("matchMedia", reducedMotionMatchMedia);
});

afterEach(() => {
  cleanup();
  setThemePreview(null);
  resetThemeStoreForTests();
  vi.unstubAllGlobals();
  clearSuperfishCache();
  window.sessionStorage.clear();
});

function readFieldStyleVars(el: HTMLElement): string[] {
  const names: string[] = [];
  for (let i = 0; i < el.style.length; i += 1) {
    const key = el.style.item(i);
    if (key.startsWith("--fld-")) names.push(key);
  }
  return names;
}

function expectAliasesOnly(el: HTMLElement): void {
  const names = readFieldStyleVars(el);
  expect(names.length).toBeGreaterThanOrEqual(30);
  for (const name of names) {
    expect(el.style.getPropertyValue(name), `${name} must be a shared var(--sf-*) alias`).toMatch(
      /^var\(--sf-[a-z0-9-]+\)$/,
    );
  }
}

describe("r7-field 1 · field/palette.ts 从真实 ThemeTokens 生成现场变量", () => {
  it("fieldAliasVars 全为 var(--sf-*) 且引用的目标令牌真实存在；不覆写 --folio-fibre", () => {
    const aliases = fieldAliasVars() as unknown as Record<string, string>;
    const entries = Object.entries(aliases);
    expect(entries.length).toBeGreaterThanOrEqual(30);
    const realVarNames = new Set(Object.keys(tokensToCssVars(resolvePalette("light", false, null), "warroom") as unknown as Record<string, unknown>));
    for (const [key, value] of entries) {
      expect(key.startsWith("--fld-"), key).toBe(true);
      expect(value, key).toMatch(/^var\(--sf-[a-z0-9-]+\)$/);
      const ref = /^var\((--sf-[a-z0-9-]+)\)$/.exec(value)![1]!;
      expect(realVarNames.has(ref), `${key} 引用了不存在的令牌 ${ref}`).toBe(true);
      expect(value).not.toMatch(/#[0-9a-f]{3,8}|rgba?\(|hsla?\(/i);
    }
    expect(aliases).not.toHaveProperty("--folio-fibre");
    expect(aliases["--fld-bg"]).toBe("var(--sf-bg)");
    expect(aliases["--fld-paper"]).toBe("var(--sf-surface)");
    expect(aliases["--fld-blue"]).toBe("var(--sf-accent)");
    expect(aliases["--fld-primary"]).toBe("var(--sf-btn-primary-bg)");
    expect(aliases["--fld-primary-fg"]).toBe("var(--sf-btn-primary-fg)");
  });

  it("fieldTokensVars(自定义 tokens) 直接携带自定义槽与纸纹，不回落固定 #0B63F6 / #0956D6", () => {
    const tokens = effectiveTheme(PREVIEW_PREF, "light").tokens;
    const vars = fieldTokensVars(tokens) as unknown as Record<string, string>;
    expect(vars["--sf-bg"]).toBe("#e6f4ea");
    expect(vars["--sf-surface"]).toBe("#fdf7ff");
    expect(vars["--sf-accent"]).toBe("#7a3cff");
    expect(vars["--sf-btn-primary-bg"]).toBe("#7a3cff");
    expect(vars["--sf-accent"]).not.toBe("#0956D6");
    expect(vars["--sf-btn-primary-bg"]).not.toBe("#0B63F6");
    expect(vars["--folio-fibre"]).toBe(paperFibreCss(42));
    expect(vars["--folio-fibre"]).toContain("data:image/svg+xml");
    expect(vars["--folio-fibre"]).not.toBe("none");
    expect(vars.backgroundImage).toBe("var(--folio-fibre)");
    expect(vars["--fld-paper"]).toBe("var(--sf-surface)");
    expect(vars["--fld-primary"]).toBe("var(--sf-btn-primary-bg)");
    // 对照旧沙箱固定调色板：其 accent 固定在 #0956D6，显然不同于自定义预览。
    const legacy = fieldThemeVars("light") as unknown as Record<string, string>;
    expect(legacy["--sf-accent"].toLowerCase()).not.toBe("#7a3cff");
  });
});

describe("r7-field 2 · 真实挂载 FieldSpacePage：保存/预览/暗色与 portal 同源", () => {
  async function mountField(): Promise<HTMLElement> {
    const backend = makeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(<FieldSpacePage />);
    await screen.findByTestId("field-project-title");
    await waitFor(() => expect(screen.getByTestId("field-project-title").textContent?.length ?? 0).toBeGreaterThan(0));
    const root = document.querySelector<HTMLElement>('[data-testid="sf-field-root"]');
    expect(root).toBeTruthy();
    return root!;
  }

  it("保存色板 → 预览 → 恢复保存色板 → 暗色：根、标题浮层与弹窗全吃同一套 store 令牌与纸纹", async () => {
    act(() => hydrateThemeFromOverview(savedOverviewPrefs()));
    const root = await mountField();

    // A. 已保存色板：根吃保存的自定义色与纸纹 18。
    expect(root.style.getPropertyValue("--sf-bg")).toBe("#f7f3e8");
    expect(root.style.getPropertyValue("--sf-surface")).toBe("#fffcf5");
    expect(root.style.getPropertyValue("--sf-accent")).toBe("#0f8a5f");
    expect(root.style.getPropertyValue("--folio-fibre")).toBe(paperFibreCss(18));
    expect(root.style.getPropertyValue("--folio-fibre")).not.toBe("none");
    expect(root.style.backgroundImage).toBe("var(--folio-fibre)");
    expectAliasesOnly(root);

    // B. 全站预览：不改保存值，根立即切到预览色与纸纹 42。
    act(() => setThemePreview(PREVIEW_PREF));
    expect(getThemeSnapshot().previewPref).not.toBeNull();
    expect(root.getAttribute("data-theme")).toBe("light");
    expect(root.style.getPropertyValue("--sf-bg")).toBe("#e6f4ea");
    expect(root.style.getPropertyValue("--sf-surface")).toBe("#fdf7ff");
    expect(root.style.getPropertyValue("--sf-accent")).toBe("#7a3cff");
    expect(root.style.getPropertyValue("--sf-btn-primary-bg")).toBe("#7a3cff");
    expect(root.style.getPropertyValue("--folio-fibre")).toBe(paperFibreCss(42));
    expect(root.style.getPropertyValue("--folio-fibre")).toContain("url(");
    expectAliasesOnly(root);

    // C. 标题切换器 portal 菜单（挂在 body 下）：直接由 rootStyle(themeStyle) 自给自定义令牌与纸纹。
    fireEvent.click(document.getElementById("field-space-title-btn")!);
    const menu = await screen.findByTestId("field-space-menu");
    expect(menu.parentElement).toBe(document.body);
    expect(menu.style.getPropertyValue("--sf-bg")).toBe("#e6f4ea");
    expect(menu.style.getPropertyValue("--sf-surface")).toBe("#fdf7ff");
    expect(menu.style.getPropertyValue("--sf-accent")).toBe("#7a3cff");
    expect(menu.style.getPropertyValue("--folio-fibre")).toContain("data:image/svg+xml");
    expect(menu.style.getPropertyValue("--fld-paper")).toBe("var(--sf-surface)");

    // D. 现场弹窗（NewProjectDialog → SfDialog）：portal 根继承同一全局预览令牌与纸纹，不另写固定品牌色。
    fireEvent.click(within(menu).getByRole("button", { name: /新建现场/ }));
    const dialog = await screen.findByRole("dialog", { name: "新建现场" });
    const portal = dialog.closest<HTMLElement>(".sf-dialog-portal-root");
    expect(portal).toBeTruthy();
    expect(portal!.style.getPropertyValue("--sf-bg")).toBe("#e6f4ea");
    expect(portal!.style.getPropertyValue("--sf-surface")).toBe("#fdf7ff");
    expect(portal!.style.getPropertyValue("--sf-accent")).toBe("#7a3cff");
    expect(portal!.style.getPropertyValue("--folio-fibre")).toBe(paperFibreCss(42));
    expect(portal!.style.getPropertyValue("--folio-fibre")).toContain("url(");
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建现场" })).toBeNull());

    // E. 暗色：预览下暗色槽位同样生效（根 data-theme 与 --sf-* 一起切）。
    act(() => applyThemeMode("dark"));
    expect(root.getAttribute("data-theme")).toBe("dark");
    expect(root.style.getPropertyValue("--sf-bg")).toBe("#221b2e");
    expect(root.style.getPropertyValue("--sf-surface")).toBe("#2e2540");
    expect(root.style.getPropertyValue("--sf-accent")).toBe("#ff7ad9");
    expect(root.style.getPropertyValue("--folio-fibre")).toBe(paperFibreCss(42));

    // F. 清除预览回到已保存色板（暗色保存槽），证明没有内联固定品牌调色板残留。
    act(() => setThemePreview(null));
    expect(getThemeSnapshot().previewPref).toBeNull();
    expect(root.style.getPropertyValue("--sf-bg")).toBe("#1c1826");
    expect(root.style.getPropertyValue("--sf-surface")).toBe("#282234");
    expect(root.style.getPropertyValue("--sf-accent")).toBe("#f29d52");
    expect(root.style.getPropertyValue("--folio-fibre")).toBe(paperFibreCss(18));

    act(() => applyThemeMode("light"));
    expect(root.getAttribute("data-theme")).toBe("light");
    expect(root.style.getPropertyValue("--sf-bg")).toBe("#f7f3e8");
    expect(root.style.getPropertyValue("--sf-accent")).toBe("#0f8a5f");

    // 生产源码红线：FieldSpacePage 不再调用固定 fieldThemeVars。
    const pageSrc = readFileSync(join(process.cwd(), "src/client/field/FieldSpacePage.tsx"), "utf8");
    expect(pageSrc).not.toMatch(/fieldThemeVars\s*\(/);
    expect(pageSrc).toContain("fieldTokensVars(");
  }, 60000);
});

/* ------------------------------------------------------------------------------------------------ */
/* 真 Edge computed style：生产 FIELD_CSS + windowStyles + fieldTokensVars                           */
/* ------------------------------------------------------------------------------------------------ */

const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];

function loadPlaywright(): { chromium: { launch: (options: Record<string, unknown>) => Promise<any> } } {
  for (const { root } of dshRootCandidates() as Array<{ root: string }>) {
    const pnpm = join(root, "node_modules", ".pnpm");
    if (!existsSync(pnpm)) continue;
    const entry = readdirSync(pnpm).find((name) => /^playwright@\d/.test(name) && !name.includes("alpha"));
    if (!entry) continue;
    const req = createRequire(join(pnpm, entry, "node_modules", "playwright", "package.json"));
    return req("playwright");
  }
  throw new Error("DSH pnpm store 中找不到可用的 playwright");
}

const PAGE_HTML = [
  "<!doctype html><html><body>",
  '<div id="fldroot" class="sf-field-root" data-theme="light">',
  '  <div class="sf-field-shell"><header class="sf-field-head">',
  '    <button id="fldtitle" class="sf-field-title-btn">项目</button>',
  '    <button id="fldbtn" class="sf-ui-btn sf-ui-btn-primary">提出成果需求</button>',
  "  </header>",
  '  <div class="sf-field-card">卡片</div>',
  "  </div>",
  "</div>",
  '<div id="fldmenu" class="sf-field-space-menu">浮层</div>',
  '<div id="dlgroot" class="sf-dialog-portal-root sf-root" data-theme="light">',
  '  <div id="dlgpanel" class="sf-dialog-panel">',
  '    <header class="sf-dialog-head">新建现场</header>',
  '    <div class="sf-dialog-body">内容</div>',
  '    <footer id="dlgfoot" class="sf-dialog-foot">底部</footer>',
  "  </div>",
  "</div>",
  "</body></html>",
].join("\n");

function plainStyle(style: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(style as Record<string, unknown>)) {
    if (typeof v === "string" || typeof v === "number") out[k] = String(v);
  }
  return out;
}

describe("r7-field 3 · 真浏览器 computed backgroundColor/backgroundImage", () => {
  let browser: any = null;
  let page: any = null;

  beforeAll(async () => {
    const edge = EDGE_CANDIDATES.find((candidate) => existsSync(candidate));
    if (!edge) throw new Error("本机找不到 Microsoft Edge，无法执行 computed style 取证");
    const { chromium } = loadPlaywright();
    browser = await chromium.launch({ executablePath: edge, headless: true, args: ["--no-sandbox"] });
    page = await browser.newPage();
    await page.setContent(PAGE_HTML);
    await page.addStyleTag({ content: [windowStyles, FIELD_CSS].join("\n") });
    await page.addStyleTag({ content: "*,*::before,*::after{transition:none!important;animation:none!important}" });
  }, 120000);

  afterAll(async () => {
    if (browser) await browser.close();
    browser = null;
    page = null;
  });

  async function paint(tokens: ReturnType<typeof effectiveTheme>["tokens"]): Promise<void> {
    const field = plainStyle(fieldTokensVars(tokens));
    const shared = plainStyle(tokensToCssVars(tokens, "warroom"));
    await page.evaluate((p: { shared: Record<string, string>; field: Record<string, string> }) => {
      const apply = (id: string, style: Record<string, string>) => {
        const el = document.getElementById(id);
        if (!el) throw new Error(`missing #${id}`);
        el.removeAttribute("style");
        for (const [k, v] of Object.entries(style)) {
          if (k.startsWith("--")) el.style.setProperty(k, v);
          else (el.style as unknown as Record<string, string>)[k] = v;
        }
      };
      apply("fldroot", p.field);
      apply("fldmenu", p.field);
      apply("dlgroot", p.shared);
    }, { shared, field });
  }

  async function computed(): Promise<Record<string, { backgroundColor: string; backgroundImage: string }>> {
    return page.evaluate(() => {
      const pick = (id: string) => {
        const cs = getComputedStyle(document.getElementById(id)!);
        return { backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage };
      };
      return { root: pick("fldroot"), title: pick("fldtitle"), menu: pick("fldmenu"), btn: pick("fldbtn"), panel: pick("dlgpanel"), foot: pick("dlgfoot") };
    });
  }

  it("纸纹 0 为透明、>0 为纸纹 URL；自定义 bg/surface/accent 与浮层、弹窗 computed 一致", async () => {
    await paint(effectiveTheme(DEFAULT_THEME_PALETTE, "light").tokens);
    const zero = await computed();
    for (const id of ["root", "menu", "panel", "foot"] as const) {
      expect(zero[id]!.backgroundImage, id).toMatch(/^linear-gradient\(/);
      expect(zero[id]!.backgroundImage, id).not.toContain("url(");
    }

    await paint(effectiveTheme(PREVIEW_PREF, "light").tokens);
    const c = await computed();
    for (const id of ["root", "menu", "panel", "foot"] as const) {
      expect(c[id].backgroundImage, id).toContain("data:image/svg+xml");
      expect(c[id].backgroundImage).not.toBe(zero[id].backgroundImage);
    }
    expect(c.root.backgroundColor).toBe("rgb(230, 244, 234)"); // #e6f4ea
    expect(c.menu.backgroundColor).toBe("rgb(253, 247, 255)"); // surface #fdf7ff
    expect(c.btn.backgroundColor).toBe("rgb(122, 60, 255)"); // accent #7a3cff on primary button
  }, 120000);
});
