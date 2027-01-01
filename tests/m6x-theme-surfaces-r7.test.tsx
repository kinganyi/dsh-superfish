// @vitest-environment jsdom
/**
 * p2-theme-surfaces-r7 — IN-2026-12-31-026「全站主题预览与纸纹真实消费」。
 *
 * 覆盖（真实组件挂载 + 真实 Edge computed style 双证）：
 *  1. 记忆 palette 的局部 --mem-* 别名只引用共享 --sf-* 令牌，不再内联固定晴海色 / no-paper；
 *  2. 真实 MemoryWorkspace 在 theme-store 自定义预览下根上即带用户 accent/bg/surface 与纸纹；
 *  3. 真实 KnowledgeToolsDialog 的 SfDialog 面板不再覆写 --sf-* / --folio-fibre，只加别名；
 *  4. 真浏览器（Playwright + 本机 Edge）用实际 shellStyles / printStyles / windowStyles /
 *     sidebarRailCss / MEMORY_STYLES_CSS 计算 computed backgroundColor / backgroundImage / color：
 *     纸纹 0 为透明渐变、>0 为 SVG data URL；自定义 accent/bg/surface 穿透到主壳、顶栏、右栏根、
 *     资料行、记忆卡与知识工具弹窗面板/底栏。
 *
 * 旧实现反证：旧内联 palette（--sf-accent:#0956D6 / --sf-bg:#F3F7FF / --folio-fibre:none）
 * 与旧不透明背景覆盖会在本文件第 2/3/4 组断言处直接变红。
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import {
  DEFAULT_THEME_PALETTE,
  effectiveTheme,
  paperFibreCss,
  resolveThemePalette,
  type ThemePalettePref,
} from "../src/shared/theme-colors.ts";
import {
  applyThemeMode,
  resetThemeStoreForTests,
  setThemePreview,
} from "../src/client/theme-store.ts";
import { tokensToCssVars } from "../src/client/theme.ts";
import {
  memoryAliasVars,
  memoryTokensVars,
} from "../src/client/components/memory/palette.ts";
import { MemoryWorkspace } from "../src/client/components/memory/MemoryWorkspace.tsx";
import { KnowledgeToolsDialog } from "../src/client/components/memory/KnowledgeToolsDialog.tsx";
import type { KnowledgeVault } from "../src/client/components/memory/useKnowledgeVault.ts";
import { MEMORY_STYLES_CSS } from "../src/client/components/memory/styles.ts";
import { shellStyles } from "../src/client/stage-n1/shell/shellStyles.ts";
import { printStyles } from "../src/client/atelier/printStyles.ts";
import { windowStyles } from "../src/client/atelier/windowStyles.ts";
import { sidebarRailCss } from "../src/client/sidebar-rail/styles.ts";
import { createFixtureServer, type MockApiServer } from "./soul-s3-mock-api.ts";
import { dshRootCandidates } from "../scripts/toolchain.mjs";

const CUSTOM_PREF: ThemePalettePref = resolveThemePalette({
  version: 1,
  basePreset: "sea",
  preset: "custom",
  paperGrain: 42,
  light: {
    bg: "#f1eadf",
    surface: "#fff7ec",
    accent: "#aa2200",
    ink: "#2a2118",
  },
  dark: {},
});

let server: MockApiServer | null = null;

function stubFetchFail() {
  const envelope = {
    ok: false,
    data: null,
    error: { code: "M6X_R7_OFFLINE", message: "offline theme surface fixture" },
    meta: { ts: "2027-01-01T00:00:00.000Z", durationMs: 1 },
  };
  const text = JSON.stringify(envelope);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: false,
      status: 404,
      text: async () => text,
      json: async () => envelope,
    })) as unknown as typeof fetch,
  );
}

beforeEach(() => {
  resetThemeStoreForTests();
  applyThemeMode("light");
  setThemePreview(null);
});

afterEach(() => {
  cleanup();
  setThemePreview(null);
  resetThemeStoreForTests();
  if (server) server.uninstall();
  server = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("r7-1 记忆局部别名只映射共享全局令牌", () => {
  it("memoryAliasVars 的每个值都是 var(--sf-*)，不含 hex/rgb/url/folio-fibre 覆写", () => {
    const aliases = memoryAliasVars() as unknown as Record<string, string>;
    const entries = Object.entries(aliases);
    expect(entries.length).toBeGreaterThanOrEqual(20);
    for (const [key, value] of entries) {
      expect(key.startsWith("--mem-"), key).toBe(true);
      expect(value, key).toMatch(/^var\(--sf-[a-z0-9-]+\)$/);
      expect(value, key).not.toMatch(/#[0-9a-f]{3,8}|rgba?\(|hsla?\(|url\(/i);
    }
    expect(aliases).not.toHaveProperty("--folio-fibre");
    // 实际被记忆样式消费的别名都映射到对应共享令牌。
    expect(aliases["--mem-paper"]).toBe("var(--sf-surface)");
    expect(aliases["--mem-paper-warm"]).toBe("var(--sf-surface-subtle)");
    expect(aliases["--mem-gold"]).toBe("var(--sf-warn)");
    expect(aliases["--mem-gold-soft"]).toBe("var(--sf-warn-soft)");
    expect(aliases["--mem-blue-node"]).toBe("var(--sf-accent)");
    expect(aliases["--mem-quote-line"]).toBe("var(--sf-accent)");
    expect(aliases["--mem-highlight-ink"]).toBe("var(--sf-ink)");
    expect(aliases["--mem-coral"]).toBe("var(--sf-danger)");
  });

  it("memoryTokensVars(自定义 tokens) 携带用户 8 槽与纸纹，--folio-fibre 不再为 none", () => {
    const tokens = effectiveTheme(CUSTOM_PREF, "light").tokens;
    const vars = memoryTokensVars(tokens) as unknown as Record<string, string>;
    expect(vars["--sf-accent"]).toBe("#aa2200");
    expect(vars["--sf-bg"]).toBe("#f1eadf");
    expect(vars["--sf-surface"]).toBe("#fff7ec");
    expect(vars["--folio-fibre"]).toBe(paperFibreCss(42));
    expect(vars["--folio-fibre"]).not.toBe("none");
    expect(vars["--folio-fibre"]).toContain("url(");
    expect(vars["--mem-paper"]).toBe("var(--sf-surface)");
    expect(vars["--mem-gold"]).toBe("var(--sf-warn)");
    expect(vars.colorScheme).toBe("light");
  });
});

describe("r7-2 真实 MemoryWorkspace 跟随 theme-store 自定义预览", () => {
  it("根 style 的 --sf-accent/--sf-bg/--sf-surface/--folio-fibre 来自预览，记忆别名只指向共享令牌", () => {
    server = createFixtureServer().install();
    act(() => setThemePreview(CUSTOM_PREF));
    const { container } = render(<MemoryWorkspace />);
    const root = container.querySelector<HTMLElement>('[data-testid="memory-workspace"]');
    expect(root).toBeTruthy();
    expect(root!.style.getPropertyValue("--sf-accent")).toBe("#aa2200");
    expect(root!.style.getPropertyValue("--sf-bg")).toBe("#f1eadf");
    expect(root!.style.getPropertyValue("--sf-surface")).toBe("#fff7ec");
    // 旧实现固定晴海值，这两条会直接变红。
    expect(root!.style.getPropertyValue("--sf-accent")).not.toBe("#0956D6");
    expect(root!.style.getPropertyValue("--sf-bg")).not.toBe("#F3F7FF");
    // 局部别名必须是引用而非重新烘焙的十六进制色。
    expect(root!.style.getPropertyValue("--mem-paper")).toBe("var(--sf-surface)");
    expect(root!.style.getPropertyValue("--mem-gold")).toBe("var(--sf-warn)");
    expect(root!.style.getPropertyValue("--mem-selected-bg")).toBe("var(--sf-accent-soft)");
    // 纸纹继承全局，不再被 --folio-fibre:none 盖掉；根表面真实消费它。
    expect(root!.style.getPropertyValue("--folio-fibre")).toBe(paperFibreCss(42));
    expect(root!.style.getPropertyValue("--folio-fibre")).toContain("url(");
    expect(root!.style.getPropertyValue("--folio-fibre")).not.toBe("none");
    expect(root!.style.backgroundImage).toBe("var(--folio-fibre)");
  });

  it("记忆展卡 PaperGrain 跟随预览纸纹 42/60/0 与清空：0 不渲染 SVG，非零按强度更新 opacity", async () => {
    server = createFixtureServer().install();
    act(() => setThemePreview(CUSTOM_PREF));
    const { container } = render(<MemoryWorkspace />);
    const root = container.querySelector<HTMLElement>('[data-testid="memory-workspace"]');
    expect(root).toBeTruthy();
    await waitFor(() => expect(root!.querySelector('[data-testid="memory-exhibit"]')).not.toBeNull(), {
      timeout: 8000,
    });
    const svg42 = root!.querySelector<SVGSVGElement>("svg.mem-paper-grain");
    expect(svg42).not.toBeNull();
    expect(svg42!.getAttribute("data-paper-grain")).toBe("42");
    expect(Number(svg42!.style.opacity)).toBeCloseTo(0.63, 3);
    expect(svg42!.style.opacity).not.toBe("0.5");
    expect(svg42!.querySelector("pattern")?.id).toBe("mem-exhibit-grain");
    expect(svg42!.getAttribute("aria-hidden")).toBe("true");

    act(() => setThemePreview(resolveThemePalette({ ...CUSTOM_PREF, paperGrain: 60 })));
    const svg60 = root!.querySelector<SVGSVGElement>("svg.mem-paper-grain");
    expect(svg60).not.toBeNull();
    expect(svg60!.getAttribute("data-paper-grain")).toBe("60");
    expect(Number(svg60!.style.opacity)).toBe(0.9);

    act(() => setThemePreview(resolveThemePalette({ ...CUSTOM_PREF, paperGrain: 0 })));
    expect(root!.querySelector("svg.mem-paper-grain")).toBeNull();
    expect(root!.querySelector("pattern#mem-exhibit-grain")).toBeNull();

    act(() => setThemePreview(CUSTOM_PREF));
    expect(root!.querySelector<SVGSVGElement>("svg.mem-paper-grain")?.getAttribute("data-paper-grain")).toBe("42");

    // 本文件 beforeEach 已把已保存主题重置为默认 0：清空预览后不得残留旧纸纹 SVG。
    act(() => setThemePreview(null));
    expect(root!.querySelector("svg.mem-paper-grain")).toBeNull();
  });
});

describe("r7-3 真实 KnowledgeToolsDialog 面板不再覆写共享主题/纸纹", () => {
  it("panel 只注入 --mem-* 别名；--sf-* 与 --folio-fibre 继承 portal 根的预览值", () => {
    stubFetchFail();
    act(() => setThemePreview(CUSTOM_PREF));
    render(
      <KnowledgeToolsDialog
        open
        onClose={() => {}}
        vault={{ currentDoc: null } as unknown as KnowledgeVault}
        themeMode="light"
      />,
    );
    const panel = document.querySelector<HTMLElement>('[data-testid="kb-tools-dialog"]');
    const portal = panel?.closest<HTMLElement>(".sf-dialog-portal-root");
    expect(panel).toBeTruthy();
    expect(portal).toBeTruthy();
    // portal 根由 SfDialog 用 theme-store 预览解析出的共享令牌自给。
    expect(portal!.style.getPropertyValue("--sf-accent")).toBe("#aa2200");
    expect(portal!.style.getPropertyValue("--sf-bg")).toBe("#f1eadf");
    expect(portal!.style.getPropertyValue("--sf-surface")).toBe("#fff7ec");
    expect(portal!.style.getPropertyValue("--folio-fibre")).toBe(paperFibreCss(42));
    // panel 不得再内联旧晴海调色板或 --folio-fibre:none。
    expect(panel!.style.getPropertyValue("--sf-accent")).toBe("");
    expect(panel!.style.getPropertyValue("--sf-bg")).toBe("");
    expect(panel!.style.getPropertyValue("--folio-fibre")).toBe("");
    // 面板仅获得指向共享令牌的记忆别名。
    expect(panel!.style.getPropertyValue("--mem-paper")).toBe("var(--sf-surface)");
    expect(panel!.style.getPropertyValue("--mem-gold")).toBe("var(--sf-warn)");
    expect(panel!.style.getPropertyValue("--mem-selected-bg")).toBe("var(--sf-accent-soft)");
  });
});

/* --------------------------------------------------------------------------------------------- */
/* 真浏览器 computed style：直接加载生产样式源字符串，在 Edge 里计算实际 color / background     */
/* --------------------------------------------------------------------------------------------- */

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
  '<div id="shell" class="n1-shell sf-soul-shell" data-theme="light">',
  '  <header id="topbar" class="n1-shell-bar sf-soul-topbar">',
  '    <button id="shellbrand" class="sf-soul-brand n1-shell-brand">鱼</button>',
  '    <nav class="sf-soul-main-tabs n1-shell-tabs"><button id="shelltab" class="sf-soul-tab" aria-selected="true">记忆</button></nav>',
  "  </header>",
  '  <div class="sf-soul-panel"><div class="sf-soul-panel-stage">',
  '    <div id="mem" class="sf-root sf-surface-scope mem-workspace" data-theme="light" data-testid="memory-workspace">',
  '      <span id="memaccent" class="mem-source-pill">来源</span>',
  '      <div id="memcard" class="mem-exhibit-card"><div class="mem-exhibit-inner">纸页</div></div>',
  "    </div>",
  "  </div></div>",
  "</div>",
  '<section id="rail" class="sfr-root sfr-desk" data-theme="light">',
  '  <div id="railtop" class="sfr-topbar sfr-scope-bar"><button class="sfr-scope-button sfr-place"><b>项目</b></button></div>',
  '  <div id="railtabs" class="sfr-tabs"><button id="railtab" class="sfr-tab" aria-pressed="true">资料</button></div>',
  '  <div id="railbody" class="sfr-root sfr-materials-workbench">',
  '    <div id="railrow" class="sfr-material sfr-material-row"><div class="sfr-material-head">条目</div></div>',
  "  </div>",
  "</section>",
  '<div id="dlgroot" class="sf-dialog-portal-root sf-root sf-surface-scope" data-theme="light">',
  '  <div id="dlgpanel" class="sf-dialog-panel mem-tools-dialog-panel">',
  '    <header class="sf-dialog-head"><h2>导入与来源工具</h2></header>',
  '    <div class="sf-dialog-body">内容</div>',
  '    <footer id="dlgfoot" class="sf-dialog-foot">底部</footer>',
  "  </div>",
  "</div>",
  "</body></html>",
].join("\n");

const PAGE_CSS = [windowStyles, printStyles, shellStyles, sidebarRailCss, MEMORY_STYLES_CSS].join("\n");

function plainStyle(style: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(style as Record<string, unknown>)) {
    if (typeof value === "string" || typeof value === "number") out[key] = String(value);
  }
  return out;
}

interface ComputedProbe {
  backgroundColor: string;
  backgroundImage: string;
  color: string;
  sfAccent: string;
  sfBg: string;
  sfSurface: string;
  memPaper: string;
}

describe("r7-4 真浏览器 computed backgroundColor/backgroundImage（Edge + 生产样式源）", () => {
  let browser: any = null;
  let page: any = null;

  beforeAll(async () => {
    const edge = EDGE_CANDIDATES.find((candidate) => existsSync(candidate));
    if (!edge) throw new Error("本机找不到 Microsoft Edge，可执行真实 computed style 验收");
    const { chromium } = loadPlaywright();
    browser = await chromium.launch({ executablePath: edge, headless: true, args: ["--no-sandbox"] });
    page = await browser.newPage();
    await page.setContent(PAGE_HTML);
    await page.addStyleTag({ content: PAGE_CSS });
    // Harness only: sample final computed values, not mid-transition colours.
    await page.addStyleTag({
      content: "*,*::before,*::after{transition:none!important;animation:none!important}",
    });
  }, 120000);

  afterAll(async () => {
    if (browser) await browser.close();
    browser = null;
    page = null;
  });

  async function paint(tokens: ReturnType<typeof effectiveTheme>["tokens"]): Promise<void> {
    const shared = plainStyle(tokensToCssVars(tokens, "warroom"));
    const memory = plainStyle({
      ...memoryTokensVars(tokens),
      backgroundImage: "var(--folio-fibre)",
    });
    const aliases = plainStyle(memoryAliasVars());
    const payload = { shared, memory, aliases };
    await page.evaluate((p: typeof payload) => {
      const apply = (id: string, style: Record<string, string>) => {
        const el = document.getElementById(id);
        if (!el) throw new Error(`missing #${id}`);
        el.removeAttribute("style");
        for (const [key, value] of Object.entries(style)) {
          if (key.startsWith("--")) el.style.setProperty(key, value);
          else (el.style as unknown as Record<string, string>)[key] = value;
        }
      };
      apply("shell", p.shared);
      apply("rail", p.shared);
      apply("dlgroot", p.shared);
      apply("mem", p.memory);
      apply("dlgpanel", p.aliases);
    }, payload);
  }

  async function computed(): Promise<Record<string, ComputedProbe>> {
    return page.evaluate(() => {
      const pick = (id: string): ComputedProbe => {
        const el = document.getElementById(id);
        if (!el) throw new Error(`missing #${id}`);
        const cs = getComputedStyle(el);
        return {
          backgroundColor: cs.backgroundColor,
          backgroundImage: cs.backgroundImage,
          color: cs.color,
          sfAccent: cs.getPropertyValue("--sf-accent").trim(),
          sfBg: cs.getPropertyValue("--sf-bg").trim(),
          sfSurface: cs.getPropertyValue("--sf-surface").trim(),
          memPaper: cs.getPropertyValue("--mem-paper").trim(),
        };
      };
      return {
        shell: pick("shell"),
        topbar: pick("topbar"),
        shelltab: pick("shelltab"),
        mem: pick("mem"),
        memaccent: pick("memaccent"),
        memcard: pick("memcard"),
        rail: pick("rail"),
        railtop: pick("railtop"),
        railtabs: pick("railtabs"),
        railtab: pick("railtab"),
        railbody: pick("railbody"),
        railrow: pick("railrow"),
        dlgroot: pick("dlgroot"),
        dlgpanel: pick("dlgpanel"),
        dlgfoot: pick("dlgfoot"),
      };
    });
  }

  it("纸纹 0 vs 42：主壳/顶栏/右栏根/资料行/记忆根/弹窗面板与底栏的 computed backgroundImage 可辨", async () => {
    await paint(effectiveTheme(DEFAULT_THEME_PALETTE, "light").tokens);
    const plain = await computed();
    for (const id of [
      "shell",
      "topbar",
      "mem",
      "rail",
      "railtop",
      "railtabs",
      "railbody",
      "railrow",
      "dlgpanel",
      "dlgfoot",
    ]) {
      expect(plain[id]!.backgroundImage, `${id} grain=0`).toMatch(/^linear-gradient\(/);
      expect(plain[id]!.backgroundImage, `${id} grain=0`).not.toContain("url(");
    }

    await paint(effectiveTheme(CUSTOM_PREF, "light").tokens);
    const grain = await computed();
    for (const id of [
      "shell",
      "topbar",
      "mem",
      "rail",
      "railtop",
      "railtabs",
      "railbody",
      "railrow",
      "dlgpanel",
      "dlgfoot",
    ]) {
      expect(grain[id]!.backgroundImage, `${id} grain=42`).toContain("data:image/svg+xml");
      expect(grain[id]!.backgroundImage, `${id} grain=42`).not.toBe(plain[id]!.backgroundImage);
    }
  }, 120000);

  it("自定义 bg/surface/accent 穿透 computed 颜色：主壳、顶栏、右栏根、资料行、记忆卡、弹窗面板与文字强调", async () => {
    await paint(effectiveTheme(CUSTOM_PREF, "light").tokens);
    const c = await computed();
    const customBg = "rgb(241, 234, 223)"; // #f1eadf
    const customSurface = "rgb(255, 247, 236)"; // #fff7ec
    const customAccent = "rgb(170, 34, 0)"; // #aa2200
    expect(c.shell!.backgroundColor).toBe(customBg);
    expect(c.mem!.backgroundColor).toBe(customBg);
    expect(c.topbar!.backgroundColor).toBe(customSurface);
    expect(c.rail!.backgroundColor).toBe(customSurface);
    expect(c.railtop!.backgroundColor).toBe(customSurface);
    expect(c.railbody!.backgroundColor).toBe(customSurface);
    expect(c.railrow!.backgroundColor).toBe(customSurface);
    // --mem-paper → var(--sf-surface) 在真实浏览器里解析为自定义 surface。
    expect(c.memcard!.backgroundColor).toBe(customSurface);
    expect(c.dlgroot!.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(c.dlgpanel!.backgroundColor).toBe(customSurface);
    expect(c.dlgfoot!.backgroundColor).toBe(customSurface);
    // 共享 accent 令牌穿透到记忆/壳/右栏的文字强调。
    expect(c.shell!.sfAccent).toBe("#aa2200");
    expect(c.shell!.sfBg).toBe("#f1eadf");
    expect(c.shell!.sfSurface).toBe("#fff7ec");
    expect(c.rail!.sfAccent).toBe("#aa2200");
    expect(c.dlgroot!.sfAccent).toBe("#aa2200");
    expect(c.mem!.sfAccent).toBe("#aa2200");
    // 浏览器 computed custom property 已完成 var() 代换：--mem-paper 落到自定义 surface。
    expect(c.mem!.memPaper).toBe("#fff7ec");
    expect(c.memaccent!.color).toBe(customAccent);
    expect(c.shelltab!.sfAccent).toBe("#aa2200");
    expect(c.shelltab!.color).toBe(customAccent);
    expect(c.railtab!.color).toBe(customAccent);
  }, 120000);
});
