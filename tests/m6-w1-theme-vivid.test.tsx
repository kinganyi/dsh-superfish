// @vitest-environment jsdom
/**
 * W1 · m6「晴海高饱和」bright default palette, button icon alignment and
 * scene soft-tone table (`tests/m6-w1-theme-vivid.test.tsx`).
 *
 * The contrast checks below recompute WCAG relative luminance locally instead of
 * trusting the production helper, and every gate is paired with a mutation
 * self-proof that makes it fail loudly on known-bad input.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_THEME_PALETTE,
  PRESET_ORDER,
  PRESET_PALETTES,
  checkContrast,
  effectiveSlots,
  matchPreset,
  resolveThemePalette,
  themeVarsFromTokens,
  validateThemePaletteInput,
  type ThemeTokens,
} from "../src/shared/theme-colors.ts";
import { DARK_TOKENS, LIGHT_TOKENS, resolvePalette } from "../src/client/theme.ts";
import { UI_PRIMITIVES_CSS, uiPrimitivesCssViolations } from "../src/client/styles/uiPrimitives.ts";
import * as Ui from "../src/client/components/ui/index.ts";
import { SF_ICONS, SfButton, SfPlusIcon } from "../src/client/components/ui/index.ts";
import { SCENE_STYLES_CSS } from "../src/client/components/scenes/sceneStyles.ts";
import { CommissionSheet } from "../src/client/components/scenes/CommissionSheet.tsx";

const OLD_BEIGE = "#f6f2e8";
const OLD_TEAL_ACCENT = "#0b6c74";
const OLD_DARK_ACCENT = "#4fd1c5";

function rgbOf(hex: string): [number, number, number] {
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!match) throw new Error(`expected #rrggbb, got ${hex}`);
  const body = match[1]!;
  return [
    Number.parseInt(body.slice(0, 2), 16),
    Number.parseInt(body.slice(2, 4), 16),
    Number.parseInt(body.slice(4, 6), 16),
  ];
}

/** Independent WCAG 2.x relative luminance (sRGB → linear). */
function wcagLuminance(hex: string): number {
  const [r, g, b] = rgbOf(hex).map((channel) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function wcagContrast(a: string, b: string): number {
  const la = wcagLuminance(a);
  const lb = wcagLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function hueSaturation(hex: string): { readonly h: number; readonly s: number } {
  const [r, g, b] = rgbOf(hex).map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const l = (max + min) / 2;
  if (delta === 0) return { h: 0, s: 0 };
  const s = delta / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = 60 * (((g - b) / delta) % 6);
  else if (max === g) h = 60 * ((b - r) / delta + 2);
  else h = 60 * ((r - g) / delta + 4);
  if (h < 0) h += 360;
  return { h, s };
}

/** A vivid blue: high chroma and hue on the blue ramp (not grey, not dark teal). */
function isVividBlue(hex: string): boolean {
  const { h, s } = hueSaturation(hex);
  return s >= 0.75 && h >= 200 && h <= 235;
}

/** Every text/background pair that the bright default palette must clear. */
function themeTextViolations(tokens: ThemeTokens): string[] {
  const out: string[] = [];
  for (const fgKey of ["ink", "ink2", "ink3"] as const) {
    for (const bgKey of ["bg", "surface", "surfaceSubtle"] as const) {
      const ratio = wcagContrast(tokens[fgKey], tokens[bgKey]);
      if (ratio < 4.5) out.push(`${fgKey}/${bgKey}=${ratio.toFixed(2)}`);
    }
  }
  for (const bgKey of ["btnPrimaryBg", "btnPrimaryHoverBg"] as const) {
    const ratio = wcagContrast(tokens.btnPrimaryFg, tokens[bgKey]);
    if (ratio < 4.5) out.push(`btnPrimaryFg/${bgKey}=${ratio.toFixed(2)}`);
  }
  for (const [fgKey, softKey] of [
    ["ok", "okSoft"],
    ["warn", "warnSoft"],
    ["danger", "dangerSoft"],
  ] as const) {
    const onSurface = wcagContrast(tokens[fgKey], tokens.surface);
    if (onSurface < 4.5) out.push(`${fgKey}/surface=${onSurface.toFixed(2)}`);
    const onSoft = wcagContrast(tokens[fgKey], tokens[softKey]);
    if (onSoft < 4.5) out.push(`${fgKey}/${softKey}=${onSoft.toFixed(2)}`);
  }
  return out;
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("m6 W1 晴海高饱和默认色板（源头 DEFAULT_THEME_PALETTE）", () => {
  it("默认是 custom（sea 基座、纸纹 0），五套具名预设字典原样保留", () => {
    expect(DEFAULT_THEME_PALETTE.version).toBe(1);
    expect(DEFAULT_THEME_PALETTE.preset).toBe("custom");
    expect(["sea", "pure"]).toContain(DEFAULT_THEME_PALETTE.basePreset);
    expect(DEFAULT_THEME_PALETTE.paperGrain).toBe(0);
    expect(matchPreset(DEFAULT_THEME_PALETTE)).toBe("custom");
    const resolved = resolveThemePalette(DEFAULT_THEME_PALETTE);
    expect(resolved.preset).toBe("custom");
    for (const mode of ["light", "dark"] as const) {
      expect(effectiveSlots(resolved, mode)).toEqual(effectiveSlots(DEFAULT_THEME_PALETTE, mode));
    }
    expect(PRESET_ORDER).toEqual(["pure", "warm", "contrast", "sea", "amber"]);
    expect(PRESET_PALETTES.sea.light.bg.toLowerCase()).toBe("#eef5f7");
    expect(PRESET_PALETTES.warm.light.bg.toLowerCase()).toBe(OLD_BEIGE);
    expect(PRESET_PALETTES.pure.light.accent.toLowerCase()).toBe(OLD_TEAL_ACCENT);
    expect(PRESET_PALETTES.pure.dark.accent.toLowerCase()).toBe(OLD_DARK_ACCENT);
    expect(PRESET_PALETTES.sea.light.border.toLowerCase()).toBe("#6f8894");
  });

  it("提亮提饱和：bg 不再是米黄，强调/主按钮落在高饱和亮蓝（可失败性质）", () => {
    const light = resolvePalette("light", false, DEFAULT_THEME_PALETTE);
    const dark = resolvePalette("dark", false, DEFAULT_THEME_PALETTE);
    expect(light.bg).not.toBe(OLD_BEIGE);
    expect(hueSaturation(light.bg).s).toBeGreaterThan(hueSaturation(OLD_BEIGE).s);
    expect(wcagLuminance(light.bg)).toBeGreaterThan(0.85);
    expect(isVividBlue(light.zones.warroom.accent)).toBe(true);
    expect(isVividBlue(light.btnPrimaryBg)).toBe(true);
    expect(isVividBlue(dark.zones.warroom.accent)).toBe(true);
    expect(isVividBlue(dark.btnPrimaryBg)).toBe(true);
    expect(hueSaturation(light.btnPrimaryBg).s).toBeGreaterThan(hueSaturation(OLD_TEAL_ACCENT).s);
    expect(hueSaturation(dark.btnPrimaryBg).s).toBeGreaterThan(hueSaturation(OLD_DARK_ACCENT).s);
    // 主按钮实心与文字 accent 分离：accent #0956d6 做文字，实心用更亮的 #0b63f6。
    expect(light.btnPrimaryBg).not.toBe(light.zones.warroom.accent);
    expect(light.btnPrimaryFg).toBe("#ffffff");
    expect(dark.btnPrimaryFg).toBe("#ffffff");
    // 深色是深靛蓝底而不是灰黑。
    expect(dark.dark).toBe(true);
    expect(wcagLuminance(dark.bg)).toBeLessThan(0.02);
    expect(hueSaturation(dark.bg).h).toBeGreaterThan(200);
    // 旧青绿强调不满足亮蓝判据；浅色旧米黄也不满足饱和度比较——谓词会响亮变红。
    expect(isVividBlue(OLD_TEAL_ACCENT)).toBe(false);
    expect(isVividBlue("#0b6e83")).toBe(false);
    expect(hueSaturation("#eef5f7").s).toBeLessThan(hueSaturation(light.bg).s);
  });

  it("双主题真实 WCAG 计算：文字/按钮/三态对 bg、surface、surfaceSubtle 与各自软底 ≥4.5:1", () => {
    for (const mode of ["light", "dark"] as const) {
      const tokens = resolvePalette(mode, false, DEFAULT_THEME_PALETTE);
      expect(themeTextViolations(tokens), `${mode} text contrast`).toEqual([]);
      expect(wcagContrast(tokens.ink, tokens.surface)).toBeGreaterThanOrEqual(7);
      expect(wcagContrast(tokens.ink2, tokens.bg)).toBeGreaterThanOrEqual(7);
      expect(wcagContrast(tokens.btnPrimaryFg, tokens.btnPrimaryBg)).toBeGreaterThanOrEqual(4.5);
      expect(wcagContrast(tokens.btnPrimaryFg, tokens.btnPrimaryHoverBg)).toBeGreaterThanOrEqual(4.5);
      // 白字对主按钮的实测门槛（不锁死某个 hex，但亮度口径可复核）。
      expect(wcagContrast("#ffffff", tokens.btnPrimaryBg) >= 4.5).toBe(true);
      const checks = checkContrast(effectiveSlots(DEFAULT_THEME_PALETTE, mode), mode);
      expect(checks).toHaveLength(12);
      expect(checks.filter((item) => item.status !== "pass"), `${mode} checkContrast`).toEqual([]);
      const failRows = checks.filter((item) => item.status === "fail");
      expect(failRows).toEqual([]);
    }
    expect(resolvePalette("light", false, DEFAULT_THEME_PALETTE)).toEqual(LIGHT_TOKENS);
    expect(resolvePalette("dark", false, DEFAULT_THEME_PALETTE)).toEqual(DARK_TOKENS);
    expect(resolvePalette("auto", false).bg).not.toBe(OLD_BEIGE);
    expect(validateThemePaletteInput(DEFAULT_THEME_PALETTE).ok).toBe(true);
  });

  it("变异自证：前景改浅灰 / 主按钮前景改弱 / 暗色前景压暗，对比度断言必红", () => {
    const light = resolvePalette("light", false, DEFAULT_THEME_PALETTE);
    const dark = resolvePalette("dark", false, DEFAULT_THEME_PALETTE);
    const baselineLight = themeTextViolations(light);
    const baselineDark = themeTextViolations(dark);
    expect(baselineLight).toEqual([]);
    expect(baselineDark).toEqual([]);

    const paleForegroundLight: ThemeTokens = { ...light, ink: "#e8eef8", ink2: "#aab7d0", ink3: "#dfe6f5" };
    const lightViolations = themeTextViolations(paleForegroundLight);
    expect(lightViolations.some((v) => v.startsWith("ink/bg="))).toBe(true);
    expect(lightViolations.some((v) => v.startsWith("ink2/surface="))).toBe(true);
    expect(lightViolations.some((v) => v.startsWith("ink3/surface="))).toBe(true);

    const weakButton: ThemeTokens = { ...light, btnPrimaryFg: "#9fc0ff" };
    expect(themeTextViolations(weakButton).some((v) => v.startsWith("btnPrimaryFg/btnPrimaryBg="))).toBe(true);

    const dullDark: ThemeTokens = { ...dark, ink: "#3a4660", ink2: "#3f4b66", ink3: "#44506b" };
    const darkViolations = themeTextViolations(dullDark);
    expect(darkViolations.some((v) => v.startsWith("ink/surface="))).toBe(true);
    const darkState: ThemeTokens = { ...dark, danger: "#4a5670" };
    expect(themeTextViolations(darkState).some((v) => v.startsWith("danger/dangerSoft="))).toBe(true);
  });

  it("主题变量：--sf-btn-primary-bg 取 btnPrimaryBg，accent 保持文字蓝，零 color-mix", () => {
    const light = resolvePalette("light", false, DEFAULT_THEME_PALETTE);
    const dark = resolvePalette("dark", false, DEFAULT_THEME_PALETTE);
    for (const tokens of [light, dark]) {
      const vars = themeVarsFromTokens(tokens) as Record<string, string>;
      expect(vars["--sf-btn-primary-bg"]).toBe(tokens.btnPrimaryBg);
      expect(vars["--sf-btn-primary-fg"]).toBe(tokens.btnPrimaryFg);
      expect(vars["--sf-btn-primary-hover-bg"]).toBe(tokens.btnPrimaryHoverBg);
      expect(vars["--sf-accent"]).toBe(tokens.zones.warroom.accent);
      expect(vars["--sf-ink"]).toBe(tokens.ink);
      expect(Object.values(vars).join("\n")).not.toContain("color-mix");
    }
    expect(light.btnPrimaryBg).toMatch(/^#[0-9a-f]{6}$/);
    expect(wcagContrast(light.btnPrimaryFg, light.btnPrimaryBg)).toBeGreaterThanOrEqual(4.5);
  });
});

describe("m6 W1 按钮底座对齐与图标", () => {
  it("SfButton flex 居中规则、svg display:block flex:none、label inline-flex 居中", () => {
    expect(uiPrimitivesCssViolations(UI_PRIMITIVES_CSS)).toEqual([]);
    expect(UI_PRIMITIVES_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(UI_PRIMITIVES_CSS).not.toContain("color-mix");
    const btnRule = /\.sf-ui-btn\s*\{([^}]*)\}/.exec(UI_PRIMITIVES_CSS)?.[1] ?? "";
    expect(btnRule).toMatch(/display:\s*inline-flex/);
    expect(btnRule).toMatch(/align-items:\s*center/);
    expect(btnRule).toMatch(/justify-content:\s*center/);
    expect(btnRule).toMatch(/gap:\s*6px/);
    expect(btnRule).toMatch(/line-height:\s*1\.2/);
    expect(btnRule).toMatch(/vertical-align:\s*middle/);
    expect(UI_PRIMITIVES_CSS).toMatch(/\.sf-ui-btn svg,[\s\S]*?\{[^}]*display:\s*block;[^}]*flex:\s*none;/);
    const labelRule = /\.sf-ui-btn-label\s*\{([^}]*)\}/.exec(UI_PRIMITIVES_CSS)?.[1] ?? "";
    expect(labelRule).toMatch(/display:\s*inline-flex/);
    expect(labelRule).toMatch(/align-items:\s*center/);
    expect(labelRule).toMatch(/line-height:\s*1\.2/);
    const iconRule = /\.sf-ui-btn-icon\s*\{([^}]*)\}/.exec(UI_PRIMITIVES_CSS)?.[1] ?? "";
    expect(iconRule).toMatch(/align-items:\s*center/);
    expect(iconRule).toMatch(/flex:\s*none/);
    // 字号不退化：SfButton 仍为 15px。
    expect(btnRule).toMatch(/font-size:\s*15px/);
  });

  it("加号图标准确导出名 SfPlusIcon（桶导出 + SF_ICONS.plus），SfButton icon 渲染为居中图标 + 文字 span", () => {
    expect(typeof SfPlusIcon).toBe("function");
    expect(SF_ICONS.plus).toBe(SfPlusIcon);
    expect((Ui as Record<string, unknown>).SfPlusIcon).toBe(SfPlusIcon);
    expect(typeof (Ui as Record<string, unknown>).SfExternalLinkIcon).toBe("function");
    render(
      createElement(
        SfButton,
        { icon: createElement(SfPlusIcon, { size: 16 }), variant: "primary" },
        "新建伙伴",
      ),
    );
    const button = screen.getByRole("button", { name: "新建伙伴" });
    const iconWrap = button.querySelector(".sf-ui-btn-icon");
    const labelWrap = button.querySelector(".sf-ui-btn-label");
    const svg = iconWrap?.querySelector("svg");
    expect(iconWrap).toBeTruthy();
    expect(labelWrap?.textContent).toBe("新建伙伴");
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute("width")).toBe("16");
    expect(svg?.getAttribute("height")).toBe("16");
    expect(button.textContent ?? "").not.toContain("+");
    expect(button.querySelector("svg line")).toBeTruthy();
  });
});

describe("m6 W1 三样板场景样式（--sc-01..60）明亮高饱和", () => {
  const rootStart = SCENE_STYLES_CSS.indexOf(":root {");
  const darkStart = SCENE_STYLES_CSS.indexOf('[data-theme="dark"] {');
  const darkEnd = SCENE_STYLES_CSS.indexOf("\n}", darkStart);
  const rootBlock = SCENE_STYLES_CSS.slice(rootStart, darkStart);
  const darkBlock = SCENE_STYLES_CSS.slice(darkStart, darkEnd + 2);
  const tokenValue = (block: string, n: number): string =>
    (new RegExp(`--sc-${String(n).padStart(2, "0")}:\\s*([^;]+);`).exec(block)?.[1] ?? "").trim();
  const rgbTriplet = (value: string): [number, number, number] => {
    const match = /^rgb\((\d+)\s+(\d+)\s+(\d+)\)$/.exec(value);
    if (!match) throw new Error(`expected rgb(r g b), got ${value}`);
    return [Number(match[1]), Number(match[2]), Number(match[3])];
  };

  it("变量名与个数不变（亮/暗各 60 个），零 hex、零 color-mix、零 important", () => {
    expect(rootStart).toBeGreaterThanOrEqual(0);
    expect(darkStart).toBeGreaterThan(rootStart);
    for (const [label, block] of [["light", rootBlock], ["dark", darkBlock]] as const) {
      expect(block.match(/--sc-\d{2}:/g)?.length, `${label} count`).toBe(60);
      for (let n = 1; n <= 60; n += 1) {
        const key = `--sc-${String(n).padStart(2, "0")}:`;
        expect(block.split(key).length - 1, `${label} ${key}`).toBe(1);
        expect(tokenValue(block, n), `${label} sc-${n}`).not.toBe("");
      }
    }
    expect(SCENE_STYLES_CSS).not.toContain("color-mix");
    expect(SCENE_STYLES_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(SCENE_STYLES_CSS).not.toContain("!important");
    // 旧灰青/暖米预计算值已整体退役（可失败：任一旧值残留即红）。
    expect(SCENE_STYLES_CSS).not.toContain("rgb(11.88 87.98 95.1)");
    expect(SCENE_STYLES_CSS).not.toContain("rgb(240.36 246.18 246.66)");
    expect(SCENE_STYLES_CSS).not.toContain("rgb(244.7 237.9 229.5)");
    expect(SCENE_STYLES_CSS).not.toContain("rgb(27.8 55.4 56.2)");
  });

  it("亮色为清透蓝软底 + 暖金/珊瑚点缀，暗色为深靛蓝；字体 ≥15px、reduced-motion 保留", () => {
    // 软底/选中底是明亮偏蓝的清透色（蓝通道显著高于红通道）。
    const lightSoft = rgbTriplet(tokenValue(rootBlock, 2));
    expect(lightSoft[2] - lightSoft[0]).toBeGreaterThanOrEqual(15);
    expect(Math.min(...lightSoft)).toBeGreaterThanOrEqual(220);
    const lightSelected = rgbTriplet(tokenValue(rootBlock, 29));
    expect(lightSelected[2]).toBeGreaterThan(lightSelected[0]);
    expect(Math.min(...lightSelected)).toBeGreaterThanOrEqual(220);
    // 高饱和暖金/珊瑚点缀。
    const gold = rgbTriplet(tokenValue(rootBlock, 22));
    expect(gold[0]).toBeGreaterThan(gold[1]);
    expect(gold[1]).toBeGreaterThan(gold[2]);
    const spark = rgbTriplet(tokenValue(rootBlock, 43));
    expect(spark[0]).toBeGreaterThan(spark[2]);
    expect(tokenValue(rootBlock, 23).startsWith("rgba(")).toBe(true);
    expect(tokenValue(rootBlock, 42).startsWith("rgba(")).toBe(true);
    // 暗色是深靛蓝而不是灰绿（蓝通道 > 红通道，亮度低）。
    const darkSurface = rgbTriplet(tokenValue(darkBlock, 45));
    expect(darkSurface[2]).toBeGreaterThan(darkSurface[0]);
    expect(darkSurface[2] > darkSurface[1]).toBe(true);
    const darkAccent = rgbTriplet(tokenValue(darkBlock, 1));
    expect(darkAccent[2]).toBeGreaterThan(darkAccent[0]);
    const darkSoft = rgbTriplet(tokenValue(darkBlock, 2));
    expect(Math.max(...darkSoft)).toBeLessThan(80);
    // 字号严格 ≥15px，reduced-motion 保留。
    const fontSizes = [...SCENE_STYLES_CSS.matchAll(/font-size\s*:\s*([^;]+);/g)].map((m) => Number.parseFloat(m[1]!));
    expect(fontSizes.length).toBeGreaterThan(20);
    expect(fontSizes.every((size) => size >= 15), "all scene font sizes >= 15px").toBe(true);
    expect(SCENE_STYLES_CSS).toContain("@media (prefers-reduced-motion: reduce)");
    expect(SCENE_STYLES_CSS).toContain("animation: none;");
    expect(SCENE_STYLES_CSS).toContain("transform: none;");
  });
});

describe("m6 W1 CommissionSheet 参考原话按钮加号改 SVG", () => {
  it("裸文本 + 已移除，折叠态渲染 SfPlusIcon 的 16px SVG 且与文字同按钮", () => {
    render(
      createElement(CommissionSheet, {
        open: true,
        onClose: () => {},
        onSubmit: () => {},
        targets: [{ id: "she", name: "超级肥鱼", role: "你的主理人搭档" }],
      }),
    );
    const toggle = screen.getByRole("button", { name: /附上一句参考原话/ });
    expect(toggle.textContent ?? "").not.toContain("+");
    expect(toggle.textContent ?? "").not.toContain("＋");
    const svg = toggle.querySelector("svg");
    expect(svg).toBeTruthy();
    expect(svg?.getAttribute("width")).toBe("16");
    expect(svg?.getAttribute("height")).toBe("16");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
  });
});
