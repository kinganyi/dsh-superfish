// @vitest-environment node
/**
 * p2-project-partner-theme-r7 — 项目跟进 / 伙伴根作用域接入全局 theme-store 令牌与纸纹。
 *
 * 覆盖：
 *  1. 源码红线：`projectStyles` 与 `PARTNERS_STYLES_CSS` 不再声明任何 `--sf-*`
 *     品牌覆盖；`.pf-root` 与 `.sfp-root/.sfp-she-home` 根规则用 `--folio-fibre`
 *     绘制共享纸纹；pf/sfp 专属视觉变量（天空/太阳/海雾/蜡封、伙伴金线与角色色板）
 *     与排版保留。旧实现把固定品牌色重新写在根上，本组断言会直接变红。
 *  2. `FieldSessionsPanel` 继续只读复用 `projectStyles` 与
 *     `.pf-root.sf-field-sessions-reused`，因此自动获得同一主题令牌与纸纹。
 *  3. 真 Edge computed style：用 theme-store 同一解析链（resolvePalette /
 *     effectiveTheme → tokensToCssVars）把令牌与 `--folio-fibre` 注入外层主题根，
 *     自定义 bg / surface / accent 必须穿透 `.pf-root`、FieldSessionsPanel 复用根、
 *     `.sfp-root` 及其卡片/链接/主按钮；paperGrain=0 时根背景图无纸纹 URL（透明层），
 *     >0 时为 `data:image/svg+xml`；亮/暗与 harbor 构图、伙伴专属金色令牌均保留。
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { projectStyles } from "../src/client/stage-n1/project-follow/styles.ts";
import { PARTNERS_STYLES_CSS } from "../src/client/components/partners/partnersStyles.ts";
import { controls } from "../src/client/styles/controls.ts";
import {
  DEFAULT_THEME_PALETTE,
  effectiveTheme,
  paperFibreCss,
  resolveThemePalette,
  type ThemePalettePref,
} from "../src/shared/theme-colors.ts";
import { tokensToCssVars } from "../src/client/theme.ts";
import { dshRootCandidates } from "../scripts/toolchain.mjs";

const PREVIEW_PREF: ThemePalettePref = resolveThemePalette({
  version: 1,
  basePreset: "sea",
  preset: "custom",
  paperGrain: 42,
  light: { bg: "#e6f4ea", surface: "#fdf7ff", accent: "#7a3cff" },
  dark: { bg: "#221b2e", surface: "#2e2540", accent: "#ff7ad9" },
});

const SAVED_PREF: ThemePalettePref = resolveThemePalette({
  version: 1,
  basePreset: "sea",
  preset: "custom",
  paperGrain: 18,
  light: { bg: "#f7f3e8", surface: "#fffcf5", accent: "#0f8a5f" },
  dark: { bg: "#1c1826", surface: "#282234", accent: "#f29d52" },
});

describe("r7-project-partner 1 · 源码红线与专属视觉保留", () => {
  it("根作用域不再声明任何 --sf-* 品牌覆盖，项目根食 --pf-* 别名与共享纸纹", () => {
    // 旧实现在 .pf-root 里用 light-dark(...) 重绑 --sf-bg/--sf-accent/...；一条都不允许。
    expect(projectStyles, "projectStyles 不得再声明 --sf-* 令牌").not.toMatch(/--sf-[a-z0-9-]+\s*:/);
    expect(PARTNERS_STYLES_CSS, "PARTNERS_STYLES_CSS 不得再声明 --sf-* 令牌").not.toMatch(
      /--sf-[a-z0-9-]+\s*:/,
    );
    expect(projectStyles).not.toContain("--sf-accent:light-dark(#0956D6,#5BA0FF)");
    expect(projectStyles).not.toContain("--sf-bg:light-dark(#F3F7FF,#0B1326)");
    expect(PARTNERS_STYLES_CSS).not.toContain("--sf-accent: #0956D6");
    expect(PARTNERS_STYLES_CSS).not.toContain("--sf-bg: #F3F7FF");

    const projectRoot = /\.pf-root\s*\{([^}]*)\}/.exec(projectStyles)?.[1] ?? "";
    expect(projectRoot).toContain("--pf-paper:var(--sf-surface);");
    expect(projectRoot).toContain("--pf-base:var(--sf-bg);");
    expect(projectRoot).toContain("--pf-brand:var(--sf-accent);");
    expect(projectRoot).toContain("background-color:var(--pf-base)");
    expect(projectRoot).toContain(
      "background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent))",
    );
    // harbor 道具背景保留天空渐变，同时把共享纸纹叠在最上层。
    const harborRule = /\.pf-root\[data-harbor=true\]\{([^}]*)\}/.exec(projectStyles)?.[1] ?? "";
    expect(harborRule).toContain(
      "background:var(--folio-fibre, linear-gradient(0deg, transparent, transparent)),linear-gradient(180deg,var(--sky),var(--sf-bg) 55%)",
    );

    // pf 专属视觉变量（天空/太阳/潮汐墨/蜡封）不被全局令牌替换。
    expect(projectStyles).toContain("--tidal-ink:light-dark(#277c86,#134762)");
    expect(projectStyles).toContain("--wave-light:light-dark(#f3fff7,#66bfc3)");
    expect(projectStyles).toContain("--sun:light-dark(#ffcc78,#ffc36c)");
    expect(projectStyles).toContain("--sky:light-dark(#a1d6db,#183d5c)");
    expect(projectStyles).toContain("--sheet:linear-gradient(180deg,var(--sky),var(--sf-surface) 82%)");
    expect(projectStyles).toContain(".pf-wax{");
    // 旧暖纸/固定青绿仍被禁止。
    for (const banned of ["#f5f3eb", "#fffef9", "#075c63", "var(--folio-fibre:none)"]) {
      expect(projectStyles.toLowerCase()).not.toContain(banned);
    }
  });

  it("伙伴根只留 --sfp-* 专属变量，根背景在径向氛围层之上叠共享纸纹", () => {
    const partnerRoot = /\.sfp-root,\s*\.sfp-she-home\s*\{([^}]*)\}/.exec(PARTNERS_STYLES_CSS)?.[1] ?? "";
    expect(partnerRoot).toContain("--sfp-gold-1: #F59E0B;");
    expect(partnerRoot).toContain("--sfp-gold-text: #7a5313;");
    expect(partnerRoot).toContain("background-color: var(--sf-bg, #F3F7FF);");
    expect(partnerRoot).toContain("var(--folio-fibre, linear-gradient(0deg, transparent, transparent)),");
    expect(partnerRoot).toContain("radial-gradient(58% 42% at 100% 0%, var(--sfp-wash-1) 0%");
    expect(partnerRoot).toContain("radial-gradient(52% 36% at 0% 100%, var(--sfp-wash-2) 0%");
    expect(partnerRoot).not.toContain("--sf-btn-primary-bg:");
    expect(partnerRoot).not.toContain("--sf-focus-halo:");
    // 首页根的后置规则原以 background 简写盖掉根图；现改为同源底色 + 共享纸纹。
    expect(PARTNERS_STYLES_CSS).toContain(
      ".sfp-she-home { flex: 1 1 auto; min-height: 0; position: relative; overflow: hidden; display: flex; flex-direction: column; background-color: var(--sf-bg); background-image: var(--folio-fibre, linear-gradient(0deg, transparent, transparent)); color: var(--sf-ink); }",
    );
    // 暗色块只切伙伴金线/晕染，不再重绑 --sf-*。
    const darkRoot =
      /\[data-theme="dark"\] \.sfp-root,\s*\[data-theme="dark"\] \.sfp-she-home,\s*\.sfp-root\[data-theme="dark"\],\s*\.sfp-scope\[data-theme="dark"\]\s*\{([^}]*)\}/.exec(
        PARTNERS_STYLES_CSS,
      )?.[1] ?? "";
    expect(darkRoot.length).toBeGreaterThan(0);
    expect(darkRoot).toContain("--sfp-gold-text: #e9c27f;");
    expect(darkRoot).not.toMatch(/--sf-[a-z0-9-]+\s*:/);
    // 伙伴角色色板与金色对比度配对保持原样。
    expect(PARTNERS_STYLES_CSS).toContain(".sfp-part-architect { --sfp-c1: #0956D6;");
    expect(PARTNERS_STYLES_CSS).toContain("--sfp-gold-text: #e9c27f");
    expect(PARTNERS_STYLES_CSS).toContain("--sfp-gold-text: #7a5313");
    expect(PARTNERS_STYLES_CSS).toContain(".sfp-art-seal {");
    expect(PARTNERS_STYLES_CSS).toContain("font-size: 15px;");
  });

  it("FieldSessionsPanel 只读复用 projectStyles 与 .pf-root 复用根", () => {
    const panelSrc = readFileSync(
      join(process.cwd(), "src/client/field/FieldSessionsPanel.tsx"),
      "utf8",
    );
    expect(panelSrc).toContain('import { projectStyles } from "../stage-n1/project-follow/styles.ts";');
    expect(panelSrc).toContain('className="pf-root sf-field-sessions-reused"');
    expect(panelSrc).toContain("<style>{projectStyles}</style>");
    // 复用根没有另外声明 --sf-* 局部覆盖（业务组件不得绕过统一主题）。
    expect(panelSrc).not.toMatch(/--sf-(?:bg|surface|accent)\s*:/);
  });
});

/* ------------------------------------------------------------------------------------------------ */
/* 真 Edge computed style：生产 css + theme-store 同源令牌与 --folio-fibre                            */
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
  '<div id="pfTheme" data-theme="light">',
  '  <div id="pfroot" class="pf-root" data-testid="project-root">',
  '    <header id="pfbar" class="pf-bar">',
  '      <a id="pflink" href="#">项目链接</a>',
  '      <button id="pfbtn" class="pf-primary" type="button">主操作</button>',
  "    </header>",
  '    <div id="pfspread" class="pf-spread">正文</div>',
  "  </div>",
  "</div>",
  '<div id="pfHarborTheme" data-theme="light">',
  '  <div id="pfharbor" class="pf-root" data-harbor="true">',
  '    <div class="pf-harbor"><div class="pf-air">港湾</div></div>',
  "  </div>",
  "</div>",
  '<div id="fieldTheme" data-theme="light">',
  '  <div id="fieldroot" class="sf-field-root">',
  '    <div id="fspanel" class="pf-root sf-field-sessions-reused">',
  '      <header id="fsbar" class="pf-bar">',
  '        <a id="fslink" href="#">会话链接</a>',
  '        <button id="fsbtn" class="pf-primary" type="button">保存</button>',
  "      </header>",
  '      <div id="fscard" class="pf-spread">会话归属</div>',
  "    </div>",
  "  </div>",
  "</div>",
  '<div id="sfpTheme" data-theme="light">',
  '  <div id="sfproot" class="sfp-root">',
  '    <div id="sfpcard" class="sfp-card"><span id="sfpstepno" class="sfp-step-no">01</span></div>',
  '    <button id="sfplink" class="sfp-link-btn" type="button">链接</button>',
  '    <button id="sfpbtn" class="sf-btn sf-btn-primary" type="button">主操作</button>',
  '    <span id="sfpgold" class="sfp-card-index">01</span>',
  "  </div>",
  "</div>",
  '<div id="sfpSheTheme" data-theme="light">',
  '  <div id="sfpshe" class="sfp-she-home"><div id="sfpshecard" class="sfp-card">本体</div></div>',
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

interface Picked {
  backgroundColor: string;
  backgroundImage: string;
  color: string;
  bg: string;
  surface: string;
  accent: string;
  fibre: string;
  goldText: string;
}

describe("r7-project-partner 2 · 真浏览器 computed backgroundColor/backgroundImage", () => {
  let browser: any = null;
  let page: any = null;

  beforeAll(async () => {
    const edge = EDGE_CANDIDATES.find((candidate) => existsSync(candidate));
    if (!edge) throw new Error("本机找不到 Microsoft Edge，无法执行 computed style 取证");
    const { chromium } = loadPlaywright();
    browser = await chromium.launch({ executablePath: edge, headless: true, args: ["--no-sandbox"] });
    page = await browser.newPage();
    await page.setContent(PAGE_HTML);
    await page.addStyleTag({ content: [controls, projectStyles, PARTNERS_STYLES_CSS].join("\n") });
    await page.addStyleTag({ content: "*,*::before,*::after{transition:none!important;animation:none!important}" });
  }, 120000);

  afterAll(async () => {
    if (browser) await browser.close();
    browser = null;
    page = null;
  });

  async function paint(tokens: ReturnType<typeof effectiveTheme>["tokens"], mode: "light" | "dark"): Promise<void> {
    const shared = plainStyle(tokensToCssVars(tokens, "warroom"));
    await page.evaluate(
      (p: { shared: Record<string, string>; mode: string; ids: string[] }) => {
        for (const id of p.ids) {
          const el = document.getElementById(id);
          if (!el) throw new Error(`missing #${id}`);
          el.removeAttribute("style");
          el.setAttribute("data-theme", p.mode);
          for (const [k, v] of Object.entries(p.shared)) {
            if (k.startsWith("--")) el.style.setProperty(k, v);
            else (el.style as unknown as Record<string, string>)[k] = v;
          }
        }
      },
      {
        shared,
        mode,
        ids: ["pfTheme", "pfHarborTheme", "fieldTheme", "sfpTheme", "sfpSheTheme"],
      },
    );
  }

  async function computed(): Promise<Record<string, Picked>> {
    return page.evaluate(() => {
      const pick = (id: string) => {
        const el = document.getElementById(id);
        if (!el) throw new Error(`missing #${id}`);
        const cs = getComputedStyle(el);
        return {
          backgroundColor: cs.backgroundColor,
          backgroundImage: cs.backgroundImage,
          color: cs.color,
          bg: cs.getPropertyValue("--sf-bg").trim(),
          surface: cs.getPropertyValue("--sf-surface").trim(),
          accent: cs.getPropertyValue("--sf-accent").trim(),
          fibre: cs.getPropertyValue("--folio-fibre").trim(),
          goldText: cs.getPropertyValue("--sfp-gold-text").trim(),
        };
      };
      const ids = [
        "pfroot",
        "pfbar",
        "pflink",
        "pfbtn",
        "pfspread",
        "pfharbor",
        "fspanel",
        "fsbar",
        "fslink",
        "fsbtn",
        "fscard",
        "sfproot",
        "sfpcard",
        "sfplink",
        "sfpbtn",
        "sfpstepno",
        "sfpgold",
        "sfpshe",
        "sfpshecard",
      ];
      const out: Record<string, ReturnType<typeof pick>> = {};
      for (const id of ids) out[id] = pick(id);
      return out;
    });
  }

  it("默认纸纹 0：根背景无纸纹 URL；项目/复用根/伙伴的自定义 bg/surface/accent 全部未定色", async () => {
    const zeroTokens = effectiveTheme(DEFAULT_THEME_PALETTE, "light").tokens;
    expect(paperFibreCss(0)).toBe("linear-gradient(0deg, transparent, transparent)");
    await paint(zeroTokens, "light");
    const zero = await computed();
    for (const id of ["pfroot", "pfharbor", "fspanel", "sfproot", "sfpshe"] as const) {
      expect(zero[id]!.backgroundImage, `${id} 在纸纹 0 时不应含纸纹 URL`).not.toContain("url(");
      expect(zero[id]!.backgroundImage, `${id} 仍保留透明层/专属构图`).toMatch(/linear-gradient|radial-gradient/);
    }
    // 专属构图保留：harbor 的天空渐变仍在；伙伴径向晕染仍在。
    expect(zero.pfharbor!.backgroundImage).toContain("linear-gradient");
    expect(zero.sfproot!.backgroundImage).toContain("radial-gradient");

    // 自定义预览色（paperGrain=42）与保存色（paperGrain=18）都要穿透，且不得等于旧固定晴海色。
    const previewTokens = effectiveTheme(PREVIEW_PREF, "light").tokens;
    expect(previewTokens.bg.toLowerCase()).toBe("#e6f4ea");
    expect(previewTokens.surface.toLowerCase()).toBe("#fdf7ff");
    expect(previewTokens.zones.warroom.accent.toLowerCase()).toBe("#7a3cff");
    await paint(previewTokens, "light");
    const light = await computed();

    // 1) 项目跟进根：自定义 bg + 共享纸纹；卡片/链接/主按钮食自定义 surface/accent。
    expect(light.pfroot!.backgroundColor).toBe("rgb(230, 244, 234)");
    expect(light.pfroot!.backgroundImage).toContain("data:image/svg+xml");
    expect(light.pfroot!.backgroundImage).not.toBe(zero.pfroot!.backgroundImage);
    expect(light.pfroot!.bg).toBe("#e6f4ea");
    expect(light.pfroot!.surface).toBe("#fdf7ff");
    expect(light.pfroot!.accent).toBe("#7a3cff");
    expect(light.pfroot!.fibre).toContain("data:image/svg+xml");
    expect(light.pfroot!.fibre).toBe(paperFibreCss(42));
    expect(light.pfbar!.backgroundColor).toBe("rgb(253, 247, 255)");
    expect(light.pfspread!.backgroundColor).toBe("rgb(253, 247, 255)");
    expect(light.pflink!.color).toBe("rgb(122, 60, 255)");
    expect(light.pfbtn!.backgroundColor).toBe("rgb(122, 60, 255)");
    expect(light.pfbtn!.backgroundColor).not.toBe("rgb(11, 99, 246)");

    // 2) harbor 根：专属天空渐变仍在，纸纹 URL 叠在第一层，--sf-bg 来自自定义令牌。
    expect(light.pfharbor!.backgroundImage).toContain("data:image/svg+xml");
    expect(light.pfharbor!.backgroundImage).toContain("linear-gradient");
    expect(light.pfharbor!.backgroundImage).not.toContain("rgb(243, 247, 255)");

    // 3) FieldSessionsPanel 复用根（嵌套在承载全局令牌的现场根内）：同一套自定义令牌与纸纹穿透。
    expect(light.fspanel!.backgroundColor).toBe("rgb(230, 244, 234)");
    expect(light.fspanel!.backgroundImage).toContain("data:image/svg+xml");
    expect(light.fspanel!.fibre).toBe(paperFibreCss(42));
    expect(light.fsbar!.backgroundColor).toBe("rgb(253, 247, 255)");
    expect(light.fscard!.backgroundColor).toBe("rgb(253, 247, 255)");
    expect(light.fslink!.color).toBe("rgb(122, 60, 255)");
    expect(light.fsbtn!.backgroundColor).toBe("rgb(122, 60, 255)");

    // 4) 伙伴根与卡片/链接/主按钮：不再被固定的 #F3F7FF/#FFFFFF/#0956D6/#0B63F6 盖掉。
    expect(light.sfproot!.backgroundColor).toBe("rgb(230, 244, 234)");
    expect(light.sfproot!.backgroundImage).toContain("data:image/svg+xml");
    expect(light.sfproot!.backgroundImage).toContain("radial-gradient");
    expect(light.sfproot!.backgroundImage).not.toBe(zero.sfproot!.backgroundImage);
    expect(light.sfproot!.surface).toBe("#fdf7ff");
    expect(light.sfproot!.accent).toBe("#7a3cff");
    expect(light.sfproot!.fibre).toBe(paperFibreCss(42));
    expect(light.sfpcard!.backgroundColor).toBe("rgb(253, 247, 255)");
    expect(light.sfplink!.color).toBe("rgb(122, 60, 255)");
    expect(light.sfpbtn!.backgroundColor).toBe("rgb(122, 60, 255)");
    expect(light.sfpstepno!.color).toBe("rgb(122, 60, 255)");
    expect(light.sfpgold!.color).toBe("rgb(122, 83, 19)"); // 伙伴专属金色文字保留
    expect(light.sfpshe!.backgroundColor).toBe("rgb(230, 244, 234)");
    expect(light.sfpshe!.backgroundImage).toContain("data:image/svg+xml");
    expect(light.sfpshecard!.backgroundColor).toBe("rgb(253, 247, 255)");

    // 5) 保存色（grain=18）同样生效，且纸纹强度与预览 42 不同。
    const savedTokens = effectiveTheme(SAVED_PREF, "light").tokens;
    expect(paperFibreCss(18)).not.toBe(paperFibreCss(42));
    await paint(savedTokens, "light");
    const saved = await computed();
    expect(saved.pfroot!.backgroundColor).toBe("rgb(247, 243, 232)");
    expect(saved.pfroot!.surface).toBe("#fffcf5");
    expect(saved.pfroot!.accent).toBe("#0f8a5f");
    expect(saved.pfroot!.fibre).toBe(paperFibreCss(18));
    expect(saved.pfroot!.backgroundImage).toContain("data:image/svg+xml");
    expect(saved.sfproot!.backgroundColor).toBe("rgb(247, 243, 232)");
    expect(saved.sfproot!.backgroundImage).toContain("data:image/svg+xml");
    expect(saved.sfpbtn!.backgroundColor).toBe("rgb(15, 138, 95)");
    expect(saved.fspanel!.backgroundColor).toBe("rgb(247, 243, 232)");
  }, 120000);

  it("暗色预览：根不再用固定暗色覆盖，自定义暗色 bg/surface/accent 与纸纹穿透，伙伴暗色金线保留", async () => {
    const darkTokens = effectiveTheme(PREVIEW_PREF, "dark").tokens;
    expect(darkTokens.dark).toBe(true);
    expect(darkTokens.bg.toLowerCase()).toBe("#221b2e");
    expect(darkTokens.surface.toLowerCase()).toBe("#2e2540");
    expect(darkTokens.zones.warroom.accent.toLowerCase()).toBe("#ff7ad9");
    await paint(darkTokens, "dark");
    const dark = await computed();

    for (const id of ["pfroot", "fspanel", "sfproot", "sfpshe"] as const) {
      expect(dark[id]!.backgroundColor, `${id} 暗色应食自定义 bg`).toBe("rgb(34, 27, 46)");
      expect(dark[id]!.backgroundImage, `${id} 暗色仍绘共享纸纹`).toContain("data:image/svg+xml");
    }
    expect(dark.pfroot!.bg).toBe("#221b2e");
    expect(dark.pfroot!.surface).toBe("#2e2540");
    expect(dark.pfroot!.accent).toBe("#ff7ad9");
    expect(dark.pfroot!.fibre).toBe(paperFibreCss(42));
    expect(dark.pfbar!.backgroundColor).toBe("rgb(46, 37, 64)");
    expect(dark.pflink!.color).toBe("rgb(255, 122, 217)");
    expect(dark.pfbtn!.backgroundColor).toBe("rgb(255, 122, 217)");
    expect(dark.fsbar!.backgroundColor).toBe("rgb(46, 37, 64)");
    expect(dark.fsbtn!.backgroundColor).toBe("rgb(255, 122, 217)");
    expect(dark.sfpcard!.backgroundColor).toBe("rgb(46, 37, 64)");
    expect(dark.sfplink!.color).toBe("rgb(255, 122, 217)");
    expect(dark.sfpbtn!.backgroundColor).toBe("rgb(255, 122, 217)");
    expect(dark.sfpshecard!.backgroundColor).toBe("rgb(46, 37, 64)");
    // 伙伴暗色专属金线/金色文字仍由自己的暗色块切换，未丢失。
    expect(dark.sfproot!.goldText).toBe("#e9c27f");
    expect(dark.sfpgold!.color).toBe("rgb(233, 194, 127)");
  }, 120000);
});
