import { describe, expect, it } from "vitest";
import {
  DEFAULT_THEME_PALETTE,
  PRESET_META,
  PRESET_ORDER,
  PRESET_PALETTES,
  SLOT_KEYS,
  applyPreset,
  autoFixDraft,
  bestOn,
  checkContrast,
  contrastRatio,
  deriveTheme,
  effectiveSlots,
  effectiveTheme,
  ensureButtonAccent,
  ensureContrastPair,
  luminance,
  matchPreset,
  mixOpaque,
  normalizeHex,
  paperFibreCss,
  resetMode,
  resolveThemePalette,
  setSlotOverride,
  themeVarsFromTokens,
  validateThemePaletteInput,
  withAlpha,
} from "../src/shared/theme-colors.ts";
import {
  DARK_TOKENS,
  LIGHT_TOKENS,
  resolvePalette,
  tokensToCssVars,
} from "../src/client/theme.ts";
import { windowStyles } from "../src/client/atelier/windowStyles.ts";
import { printStyles, printTokens } from "../src/client/atelier/printStyles.ts";
import { controls } from "../src/client/styles/controls.ts";
import { frame } from "../src/client/styles/frame.ts";
import { shellStyles } from "../src/client/stage-n1/shell/shellStyles.ts";
import { railPrint } from "../src/client/sidebar-rail/railPrint.ts";
import { sidebarRailCss } from "../src/client/sidebar-rail/styles.ts";
import { loadingCss } from "../src/client/components/loading-styles.ts";

describe("R-48 Phase 0 晴海高饱和默认与冻结同一性", () => {
  it("默认亮/暗为晴海高饱和（custom）精确色值，且 tokens 与 zones 均冻结", () => {
    expect(LIGHT_TOKENS.bg).toBe("#f3f7ff");
    expect(LIGHT_TOKENS.surface).toBe("#ffffff");
    expect(LIGHT_TOKENS.sidebar).toBe("#eaf1ff");
    expect(LIGHT_TOKENS.paperGrain).toBe(0);
    expect(LIGHT_TOKENS.ink).toBe("#101b33");
    expect(LIGHT_TOKENS.ink2).toBe("#34476b");
    expect(LIGHT_TOKENS.ink3).toBe("#506180");
    expect(LIGHT_TOKENS.borderStrong).toBe("#5f88df");
    expect(LIGHT_TOKENS.border).toBe("#a7beed");
    expect(LIGHT_TOKENS.hairline).toBe("#dce8fb");
    expect(LIGHT_TOKENS.btnPrimaryBg).toBe("#0b63f6");
    expect(LIGHT_TOKENS.btnPrimaryFg).toBe("#ffffff");
    expect(LIGHT_TOKENS.btnPrimaryHoverBg).toBe("#004fdb");
    expect(LIGHT_TOKENS.ok).toBe("#067a4f");
    expect(LIGHT_TOKENS.okSoft).toBe("#e4fbf1");
    expect(LIGHT_TOKENS.okBorder).toBe("#7ce3b8");
    expect(LIGHT_TOKENS.warn).toBe("#9a5b00");
    expect(LIGHT_TOKENS.warnSoft).toBe("#fff6dc");
    expect(LIGHT_TOKENS.danger).toBe("#d02b1f");
    expect(LIGHT_TOKENS.dangerSoft).toBe("#feeceb");

    expect(DARK_TOKENS.bg).toBe("#0b1326");
    expect(DARK_TOKENS.surface).toBe("#14203b");
    expect(DARK_TOKENS.sidebar).toBe("#0f1930");
    expect(DARK_TOKENS.ink).toBe("#f4f8ff");
    expect(DARK_TOKENS.ink2).toBe("#c9d8f7");
    expect(DARK_TOKENS.ink3).toBe("#b0bedd");
    expect(DARK_TOKENS.borderStrong).toBe("#4c70b6");
    expect(DARK_TOKENS.border).toBe("#334c7f");
    expect(DARK_TOKENS.hairline).toBe("#1e315a");
    expect(DARK_TOKENS.okSoft).toBe("#1d3749");
    expect(DARK_TOKENS.btnPrimaryBg).toBe("#1e6bff");
    expect(DARK_TOKENS.btnPrimaryFg).toBe("#ffffff");
    expect(DARK_TOKENS.btnPrimaryHoverBg).toBe("#1a5ce0");

    expect(Object.isFrozen(LIGHT_TOKENS)).toBe(true);
    expect(Object.isFrozen(DARK_TOKENS)).toBe(true);
    expect(Object.isFrozen(LIGHT_TOKENS.zones)).toBe(true);
    expect(Object.isFrozen(LIGHT_TOKENS.zones.warroom)).toBe(true);
    // 五区共用主题强调色（文字强调蓝，与实心主按钮色分离），code 标签保持既有值。
    for (const zone of ["warroom", "brain", "beings", "evolution", "system"] as const) {
      expect(LIGHT_TOKENS.zones[zone].accent).toBe("#0956d6");
      expect(DARK_TOKENS.zones[zone].accent).toBe("#5ba0ff");
      expect(LIGHT_TOKENS.zones[zone].code).toMatch(/^[A-Z]+$/);
    }
    expect(LIGHT_TOKENS.zones.evolution.code).toBe("EVOLUTION");
  });

  it("无 pref 时 resolvePalette 返回默认 frozen 引用；旧命名预设退役回落当前品牌，显式自定义保留在品牌底上", () => {
    expect(resolvePalette("light", true)).toBe(LIGHT_TOKENS);
    expect(resolvePalette("dark", false)).toBe(DARK_TOKENS);
    expect(resolvePalette("auto", false)).toBe(LIGHT_TOKENS);
    expect(resolvePalette("auto", true)).toBe(DARK_TOKENS);
    expect(resolvePalette("light", false, null)).toBe(LIGHT_TOKENS);
    expect(resolvePalette("dark", true, DEFAULT_THEME_PALETTE)).toEqual(DARK_TOKENS);
    expect(resolvePalette("dark", true, DEFAULT_THEME_PALETTE)).not.toBe(DARK_TOKENS);
    // 旧 pure 预设退役：不再渲染纯白深青，统一回落当前晴海品牌默认；输入对象不被改写。
    const purePreset = applyPreset("pure");
    const pureSnapshot = JSON.stringify(purePreset);
    const pureResolved = resolvePalette("light", false, purePreset);
    expect(pureResolved).toEqual(deriveTheme(effectiveSlots(purePreset, "light"), "light", 0).tokens);
    expect(pureResolved.bg).toBe("#f3f7ff");
    expect(pureResolved.zones.warroom.accent).toBe("#0956d6");
    expect(pureResolved).not.toBe(LIGHT_TOKENS);
    expect(resolvePalette("dark", false, purePreset)).toEqual(deriveTheme(effectiveSlots(purePreset, "dark"), "dark", 0).tokens);
    expect(resolvePalette("dark", false, purePreset).bg).toBe("#0b1326");
    expect(JSON.stringify(purePreset)).toBe(pureSnapshot);

    const custom = setSlotOverride(applyPreset("pure"), "light", "bg", "#f0f0f0");
    const derived = resolvePalette("light", false, custom);
    expect(derived).not.toBe(LIGHT_TOKENS);
    expect(derived.bg).toBe("#f0f0f0");
    expect(derived.ink).toBe("#101b33");
    expect(derived.zones.warroom.accent).toBe("#0956d6");

    // 旧 warm 的自带纸纹与暖底同样退役；显式自定义保留其覆盖值在品牌底上。
    const warm = resolvePalette("dark", false, applyPreset("warm"));
    expect(warm).toEqual(DARK_TOKENS);
    expect(warm.bg).toBe("#0b1326");
    expect(warm.paperGrain).toBe(0);
    const warmCustom = resolvePalette("light", false, setSlotOverride(applyPreset("warm"), "light", "bg", "#f0ede5"));
    expect(warmCustom.bg).toBe("#f0ede5");
    expect(warmCustom.paperGrain).toBe(0);
  });
});

describe("R-48 派生变量与预设", () => {
  it("tokensToCssVars 输出全量变量：sf/atelier/sfr 别名一致、按钮与焦点来自派生", () => {
    const lightVars = tokensToCssVars(LIGHT_TOKENS) as Record<string, string>;
    const darkVars = tokensToCssVars(DARK_TOKENS) as Record<string, string>;
    const required = [
      "--sf-bg", "--sf-surface", "--sf-surface-subtle", "--sf-surface-hover", "--sf-surface-well",
      "--sf-code-well", "--sf-border", "--sf-border-strong", "--sf-hairline", "--sf-ink", "--sf-ink-2",
      "--sf-ink-3", "--sf-ink-inv", "--sf-ok", "--sf-ok-soft", "--sf-ok-border", "--sf-warn", "--sf-warn-soft",
      "--sf-warn-border", "--sf-danger", "--sf-danger-soft", "--sf-danger-border", "--sf-accent", "--sf-accent-2",
      "--sf-accent-soft", "--sf-accent-border", "--sf-zone-accent", "--sf-zone-accent-2", "--sf-zone-soft",
      "--sf-zone-line", "--sf-zone-rgb", "--sf-focus-halo", "--sf-focus-ring", "--sf-sidebar",
      "--sf-btn-primary-bg", "--sf-btn-primary-fg", "--sf-btn-primary-hover-bg", "--sf-shadow-sm", "--sf-shadow-md",
      "--atelier-base", "--atelier-paper", "--atelier-ink", "--atelier-muted", "--atelier-accent",
      "--atelier-line", "--atelier-gold", "--brass", "--atelier-brass-11", "--atelier-brass-12",
      "--atelier-brass-14", "--atelier-brass-18", "--atelier-brass-45", "--atelier-brass-60",
      "--atelier-accent-8", "--atelier-accent-10", "--atelier-accent-24", "--atelier-accent-25",
      "--atelier-accent-8-paper", "--atelier-option-mix", "--atelier-danger", "--atelier-warning",
      "--atelier-caution", "--folio-fibre", "--atelier-serif", "--sfr-bg", "--sfr-layer", "--sfr-sidebar",
      "--sfr-soft", "--sfr-overlay", "--sfr-line", "--sfr-field", "--sfr-ink", "--sfr-muted", "--sfr-brand",
      "--sfr-error", "--sfr-warn", "--sfr-success", "--sf-r-panel", "--sf-r-ctrl", "--sf-r-micro",
      "--sf-font-sans", "--sf-font-mono", "--sf-dur-fast", "--sf-dur", "--sf-dur-slow", "--sf-ease", "--sf-spring",
    ];
    for (const vars of [lightVars, darkVars]) {
      for (const key of required) expect(typeof vars[key], `${key} should be emitted`).toBe("string");
      expect(Object.values(vars).every((value) => value.trim().length > 0)).toBe(true);
      expect(Object.values(vars).join("\n")).not.toContain("color-mix(");
    }
    for (const [vars, tokens] of [[lightVars, LIGHT_TOKENS], [darkVars, DARK_TOKENS]] as const) {
      expect(vars["--atelier-base"]).toBe(vars["--sf-bg"]);
      expect(vars["--atelier-paper"]).toBe(vars["--sf-surface"]);
      expect(vars["--atelier-ink"]).toBe(vars["--sf-ink"]);
      expect(vars["--atelier-muted"]).toBe(vars["--sf-ink-2"]);
      expect(vars["--atelier-accent"]).toBe(vars["--sf-accent"]);
      expect(vars["--atelier-line"]).toBe(vars["--sf-border"]);
      expect(vars["--brass"]).toBe(vars["--atelier-gold"]);
      expect(vars["--sf-btn-primary-bg"]).toBe(tokens.btnPrimaryBg);
      expect(vars["--sf-accent"]).toBe(tokens.zones.warroom.accent);
      expect(vars["--sf-btn-primary-fg"]).toBe(tokens.btnPrimaryFg);
      expect(vars["--sf-btn-primary-hover-bg"]).toBe(tokens.btnPrimaryHoverBg);
      expect(vars["--sf-focus-ring"]).toBe(vars["--sf-accent"]);
      expect(vars["--sfr-brand"]).toBe(vars["--sf-accent"]);
      expect(vars["--sfr-bg"]).toBe(vars["--sf-bg"]);
      expect(vars["--sfr-layer"]).toBe(vars["--sf-surface"]);
      expect(vars["--sfr-sidebar"]).toBe(vars["--sf-sidebar"]);
      expect(vars["--sfr-field"]).toBe(vars["--sf-border-strong"]);
      expect(vars["--sfr-ink"]).toBe(vars["--sf-ink"]);
      expect(vars["--sfr-muted"]).toBe(vars["--sf-ink-2"]);
      expect(vars["--sfr-warn"]).toBe(vars["--sf-warn"]);
      expect(vars["--sfr-error"]).toBe(vars["--sf-danger"]);
      expect(vars["--sfr-success"]).toBe(vars["--sf-ok"]);
      expect(vars["--atelier-brass-12"]).toBe(withAlpha(vars["--brass"]!, 12));
      expect(vars["--atelier-accent-24"]).toBe(withAlpha(vars["--sf-accent"]!, 24));
      expect(vars["--atelier-accent-8-paper"]).toBe(mixOpaque(vars["--sf-accent"]!, 8, vars["--sf-surface"]!));
      expect(vars["--sf-r-panel"]).toBe("12px");
      expect(vars["--sf-r-ctrl"]).toBe("8px");
      expect(vars["--sf-dur"]).toBe("185ms");
    }
    expect(lightVars["--sf-focus-halo"]).toMatch(/^rgba\(9, 86, 214, 0\.3\)$/);
    expect(darkVars["--sf-focus-halo"]).toMatch(/^rgba\(91, 160, 255, 0\.45\)$/);

    // 默认 --folio-fibre 为透明渐变，不含棕噪 SVG。
    for (const vars of [lightVars, darkVars]) {
      expect(vars["--folio-fibre"]).toBe("linear-gradient(0deg, transparent, transparent)");
      expect(vars["--folio-fibre"]).not.toContain("#");
      expect(vars["--folio-fibre"]).not.toContain("url(");
      expect(vars["--folio-fibre"]).not.toContain("svg");
    }
    // 区域参数只切换 zone 组变量；五区同色，code 保持固定。
    const brainVars = tokensToCssVars(LIGHT_TOKENS, "brain");
    expect(brainVars["--sf-zone-accent"]).toBe(lightVars["--sf-accent"]);
    expect(LIGHT_TOKENS.zones.brain.code).toBe("MEMORY");
  });

  it("五套旧预设标识仍可被内容识别/校验，但渲染层全部回落晴海品牌默认；旧 warm 纸纹不再注入", () => {
    for (const preset of PRESET_ORDER) {
      expect(PRESET_META[preset].name.length).toBeGreaterThan(0);
      const pref = applyPreset(preset);
      expect(pref.paperGrain).toBe(PRESET_PALETTES[preset].paperGrain);
      expect(matchPreset(pref)).toBe(preset);
      for (const mode of ["light", "dark"] as const) {
        const theme = effectiveTheme(pref, mode);
        const t = theme.tokens;
        const accent = t.zones.warroom.accent;
        const tag = `${preset}/${mode}`;
        expect(contrastRatio(t.ink, t.surface), `${tag} ink/surface`).toBeGreaterThanOrEqual(7);
        expect(contrastRatio(t.ink, t.bg), `${tag} ink/bg`).toBeGreaterThanOrEqual(7);
        expect(contrastRatio(t.ink2, t.surface), `${tag} ink2/surface`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(t.ink2, t.bg), `${tag} ink2/bg`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(t.ink3, t.surface), `${tag} ink3/surface`).toBeGreaterThanOrEqual(4.5);
        // 实心主按钮的实际配对：前景对按钮填充色/悬停填充色（暗色 vivid 下 accent 是文字蓝，不等于按钮底色）。
        expect(contrastRatio(t.btnPrimaryFg, t.btnPrimaryBg), `${tag} btnFg/btnBg`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(t.btnPrimaryFg, t.btnPrimaryHoverBg), `${tag} btnFg/hover`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(t.borderStrong, t.surface), `${tag} borderStrong/surface`).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(t.borderStrong, t.bg), `${tag} borderStrong/bg`).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(t.ok, t.surface), `${tag} ok/surface`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(t.warn, t.surface), `${tag} warn/surface`).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(t.danger, t.surface), `${tag} danger/surface`).toBeGreaterThanOrEqual(4.5);

        const checks = checkContrast(effectiveSlots(pref, mode), mode);
        expect(checks).toHaveLength(12);
        expect(checks.filter((item) => item.status === "fail"), `${tag} no fail`).toEqual([]);
        for (const item of checks) {
          expect(item.status, `${tag} ${item.id} status=pass`).toBe("pass");
        }
        const byId = Object.fromEntries(checks.map((item) => [item.id, item]));
        for (const id of ["ink-surface", "ink-bg", "ink2-surface", "btnfg-accent", "ink2-bg", "ink3-surface", "accent-surface", "btnfg-accentHover", "semantic-surface"]) {
          expect(byId[id]!.status, `${tag} ${id}`).toBe("pass");
        }
        expect(byId["borderStrong-surface"]!.status, `${tag} borderStrong-surface`).toBe("pass");

        const vars = theme.vars;
        expect(theme.tokens.paperGrain, `${tag} retired grain`).toBe(0);
        expect(vars["--folio-fibre"], `${tag} transparent fibre`).toBe("linear-gradient(0deg, transparent, transparent)");
        expect(vars["--folio-fibre"]).not.toContain('url("data:image/svg+xml,');
        expect(vars["--folio-fibre"]).not.toContain("0.1125");
        expect(theme.tokens.bg, `${tag} brand bg`).toBe(mode === "light" ? "#f3f7ff" : "#0b1326");
        expect(theme.tokens.surface).toBe(mode === "light" ? "#ffffff" : "#14203b");
      }
    }
    for (const preset of PRESET_ORDER) {
      expect(resolveThemePalette(applyPreset(preset))).toEqual(DEFAULT_THEME_PALETTE);
      expect(matchPreset(applyPreset(preset))).toBe(preset);
    }
  });

  it("paperFibreCss：0/负值透明渐变，正值按 grain/100 缩放原 SVG alpha", () => {
    expect(paperFibreCss(0)).toBe("linear-gradient(0deg, transparent, transparent)");
    expect(paperFibreCss(-10)).toBe("linear-gradient(0deg, transparent, transparent)");
    const medium = paperFibreCss(45);
    expect(medium).toMatch(/^url\("data:image\/svg\+xml,/);
    expect(medium).toContain("0.1125");
    expect(medium).toContain("-0.045");
    expect(medium).toContain("feTurbulence");
    const full = paperFibreCss(60);
    expect(full).toContain("0.15");
    expect(full).toContain("-0.06");
  });
});

describe("R-48 输入规整、校验、预设编辑与自动调清", () => {
  it("normalizeHex 接受 #rgb/#rrggbb 并拒绝 alpha、CSS 函数、非法串", () => {
    expect(normalizeHex("#fff")).toBe("#ffffff");
    expect(normalizeHex("#AbCdEf")).toBe("#abcdef");
    expect(normalizeHex("  #123  ")).toBe("#112233");
    for (const bad of [
      "#ffff", "#ffffff80", "#ffffffff", "rgba(0,0,0,0.5)", "rgb(0,0,0)", "red",
      "ffffff", "#12", "#1234567", "", null, undefined, 123, {}, ["#fff"],
    ]) {
      expect(normalizeHex(bad), `reject ${String(bad)}`).toBeNull();
    }
  });

  it("validateThemePaletteInput：严格键集、preset 一致性、低对比度非阻塞可保存与非法输入仍拒绝", () => {
    const sea = validateThemePaletteInput(applyPreset("sea"));
    expect(sea.ok).toBe(true);
    if (sea.ok) expect(sea.value.preset).toBe("sea");

    const custom = setSlotOverride(applyPreset("pure"), "light", "ink2", "#46575a");
    const customValid = validateThemePaletteInput(custom);
    expect(customValid.ok).toBe(true);
    if (customValid.ok) {
      expect(customValid.value.preset).toBe("custom");
      expect(customValid.value.light.ink2).toBe("#46575a");
    }

    const unknownTop = validateThemePaletteInput({ ...applyPreset("pure"), foo: 1 });
    expect(unknownTop.ok).toBe(false);
    if (!unknownTop.ok) expect(unknownTop.code).toBe("INVALID_THEME_COLORS");

    const unknownSlot = validateThemePaletteInput({ ...applyPreset("pure"), light: { bg: "#ffffff", nope: "#000000" } });
    expect(unknownSlot.ok).toBe(false);
    if (!unknownSlot.ok) expect(unknownSlot.code).toBe("INVALID_THEME_COLORS");

    const alpha = validateThemePaletteInput({ ...applyPreset("pure"), light: { bg: "#ffffff80" } });
    expect(alpha.ok).toBe(false);
    if (!alpha.ok) expect(alpha.code).toBe("INVALID_THEME_COLORS");

    const fnValue = validateThemePaletteInput({ ...applyPreset("pure"), light: { bg: "color-mix(in srgb, #fff, #000)" } });
    expect(fnValue.ok).toBe(false);

    const mismatch = validateThemePaletteInput({ ...applyPreset("pure"), preset: "warm" });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.code).toBe("INVALID_THEME_COLORS");

    const grainOut = validateThemePaletteInput({ ...applyPreset("pure"), paperGrain: 61 });
    expect(grainOut.ok).toBe(false);
    const grainFloat = validateThemePaletteInput({ ...applyPreset("pure"), paperGrain: 1.5 });
    expect(grainFloat.ok).toBe(false);
    const grainStr = validateThemePaletteInput({ ...applyPreset("pure"), paperGrain: "20" });
    expect(grainStr.ok).toBe(false);

    // 低对比度不再硬拒绝（IN-2026-12-31-026）：亮色正文接近白底仍 ok:true，且 checkContrast 继续报告低对比度。
    const lowLight = validateThemePaletteInput({
      ...applyPreset("pure"), basePreset: "sea", preset: "custom", paperGrain: 0, light: { ink: "#eeeeee" }, dark: {},
    });
    expect(lowLight.ok).toBe(true);
    if (lowLight.ok) {
      expect(effectiveSlots(lowLight.value, "light").ink).toBe("#eeeeee");
      expect(checkContrast(effectiveSlots(lowLight.value, "light"), "light").find((item) => item.id === "ink-surface")?.status).toBe("fail");
    }
    // 暗色正文压到近黑 → 同样 ok:true 可保存，体检仍非阻塞报告。
    const lowDark = validateThemePaletteInput({
      ...applyPreset("pure"), basePreset: "sea", preset: "custom", paperGrain: 0, light: {}, dark: { ink: "#111111" },
    });
    expect(lowDark.ok).toBe(true);
    if (lowDark.ok) {
      expect(effectiveSlots(lowDark.value, "dark").ink).toBe("#111111");
      expect(checkContrast(effectiveSlots(lowDark.value, "dark"), "dark").find((item) => item.id === "ink-surface")?.status).not.toBe("pass");
    }

    // 2.0~4.5 允许保存（由界面二次确认），例如 #777777 正文对白底约 4.48:1。
    const warnOnly = validateThemePaletteInput({
      ...applyPreset("pure"), preset: "custom", paperGrain: 0, light: { ink: "#777777" }, dark: {},
    });
    expect(warnOnly.ok).toBe(true);
    if (warnOnly.ok) expect(contrastRatio("#777777", "#ffffff")).toBeLessThan(4.5);
  });

  it("applyPreset / setSlotOverride / resetMode / matchPreset 行为闭环", () => {
    expect(applyPreset("sea")).toEqual({
      version: 1, basePreset: "sea", preset: "sea", paperGrain: 0, light: {}, dark: {},
    });
    // 旧 sea/warm 不再作为渲染底：effectiveSlots 一律以当前品牌 vivid 为底。
    expect(effectiveSlots(applyPreset("sea"), "light").bg).toBe("#f3f7ff");
    expect(effectiveSlots(applyPreset("sea"), "dark").surface).toBe("#14203b");
    expect(applyPreset("warm").paperGrain).toBe(45);
    expect(effectiveSlots(applyPreset("warm"), "light").bg).toBe("#f3f7ff");

    for (const preset of PRESET_ORDER) expect(matchPreset(applyPreset(preset))).toBe(preset);

    const base = applyPreset("pure");
    const withLight = setSlotOverride(base, "light", "ink", "#46575a");
    expect(withLight.basePreset).toBe("sea");
    expect(withLight.preset).toBe("custom");
    expect(withLight.light.ink).toBe("#46575a");
    expect(withLight.dark).toEqual({});
    expect(effectiveSlots(withLight, "light").ink).toBe("#46575a");
    expect(effectiveSlots(withLight, "light").surface).toBe("#ffffff");

    const withBoth = setSlotOverride(withLight, "dark", "accent", "#33aa99");
    expect(withBoth.preset).toBe("custom");
    expect(withBoth.dark.accent).toBe("#33aa99");
    expect(matchPreset(withBoth)).toBe("custom");
    expect(effectiveSlots(withBoth, "dark").accent).toBe("#33aa99");
    expect(effectiveSlots(withBoth, "light").ink).toBe("#46575a");

    // 覆盖值等于旧 pure 基值也仍是显式自定义；回到当前品牌基值才删除覆盖。
    const restored = setSlotOverride(withLight, "light", "ink", "#0F1115");
    expect(restored.light.ink).toBe("#0f1115");
    expect(restored.preset).toBe("custom");
    const cleared = setSlotOverride(withLight, "light", "ink", "#101b33");
    expect(cleared).toEqual(DEFAULT_THEME_PALETTE);
    // null 删除覆盖。
    expect(setSlotOverride(withBoth, "dark", "accent", null).dark).toEqual({});
    expect(effectiveSlots(setSlotOverride(withBoth, "dark", "accent", null), "dark").accent).toBe("#5ba0ff");

    // sidebar 覆盖参与 matchPreset。
    const withSidebar = setSlotOverride(base, "light", "sidebar", "#123456");
    expect(withSidebar.preset).toBe("custom");
    expect(effectiveSlots(withSidebar, "light").sidebar).toBe("#123456");
    expect(setSlotOverride(base, "light", "sidebar", "#f8f8f8").preset).toBe("custom");

    // resetMode(mode) 只清该模式覆盖到当前品牌底；all 回到 DEFAULT 常量。
    const lightReset = resetMode(withBoth, "light");
    expect(lightReset.light).toEqual({});
    expect(lightReset.dark.accent).toBe("#33aa99");
    expect(lightReset.preset).toBe("custom");
    const darkReset = resetMode(withBoth, "dark");
    expect(darkReset.dark).toEqual({});
    expect(darkReset.light.ink).toBe("#46575a");
    expect(darkReset.preset).toBe("custom");
    expect(resetMode(withBoth, "all")).toBe(DEFAULT_THEME_PALETTE);
    const warmEdited = setSlotOverride(applyPreset("warm"), "light", "bg", "#f0ece0");
    expect(warmEdited.preset).toBe("custom");
    expect(warmEdited.paperGrain).toBe(0);
    expect(resetMode(warmEdited, "light")).toEqual(DEFAULT_THEME_PALETTE);
    expect(resetMode(warmEdited, "light").dark).toEqual(DEFAULT_THEME_PALETTE.dark);

    // 内容变化影响 matchPreset：纸纹偏离也判 custom。
    expect(matchPreset({ ...applyPreset("pure"), paperGrain: 45 })).toBe("custom");
    expect(resolveThemePalette({ basePreset: "sea", paperGrain: 999, light: { bg: "#f0f0f0" }, dark: {} }).paperGrain).toBe(60);
    expect(resolveThemePalette({ basePreset: "nope", light: { bg: "red", ink: "#123" } }).light).toEqual({ ink: "#112233" });
    expect(resolveThemePalette("not-a-palette")).toBe(DEFAULT_THEME_PALETTE);
    expect(resolveThemePalette({ unrelated: true })).toBe(DEFAULT_THEME_PALETTE);
    expect(resolveThemePalette({ basePreset: "warm" }).paperGrain).toBe(0);
  });

  it("autoFixDraft 恢复低对比草稿到达标且 changes 非空，只改目标模式显式覆盖", () => {
    const draft = setSlotOverride(applyPreset("pure"), "light", "ink2", "#dddddd");
    expect(checkContrast(effectiveSlots(draft, "light"), "light").some((item) => item.status !== "pass")).toBe(true);
    const { fixed, changes } = autoFixDraft(draft, "light");
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.join("；")).toContain("次要说明文字");
    expect(fixed.basePreset).toBe("sea");
    expect(fixed.preset).toBe("custom");
    expect(fixed.paperGrain).toBe(draft.paperGrain);
    expect(fixed.dark).toEqual(draft.dark);
    expect(fixed.light.ink2).not.toBe("#dddddd");
    expect(effectiveSlots(fixed, "light").ink2).not.toBe("#dddddd");
    const checks = checkContrast(effectiveSlots(fixed, "light"), "light");
    expect(checks.filter((item) => item.status !== "pass")).toEqual([]);
    expect(validateThemePaletteInput(fixed).ok).toBe(true);
    // 已达标（当前品牌默认）为无改动空操作，返回品牌默认常量。
    const stable = autoFixDraft(applyPreset("pure"), "light");
    expect(stable.changes).toEqual([]);
    expect(stable.fixed).toEqual(DEFAULT_THEME_PALETTE);
    expect(effectiveSlots(stable.fixed, "light")).toEqual(effectiveSlots(DEFAULT_THEME_PALETTE, "light"));
    // 背景自身过暗无法承载正文时也会被最小改动推亮。
    // This background also makes the derived border fail the new all-checks gate,
    // so it is used directly as an auto-fix draft rather than a saveable input.
    const darkish = {
      ...applyPreset("pure"), preset: "custom" as const, paperGrain: 0, light: { bg: "#909090" }, dark: {},
    };
    const darkishValidation = validateThemePaletteInput(darkish);
    expect(darkishValidation.ok).toBe(true);
    if (darkishValidation.ok) expect(effectiveSlots(darkishValidation.value, "light").bg).toBe("#909090");
    const fixDarkish = autoFixDraft(darkish, "light");
    expect(fixDarkish.changes.length).toBeGreaterThan(0);
    expect(checkContrast(effectiveSlots(fixDarkish.fixed, "light"), "light").every((item) => item.status === "pass")).toBe(true);
    // 暗色草稿同理。
    const draftDark = setSlotOverride(applyPreset("pure"), "dark", "ink", "#555555");
    expect(validateThemePaletteInput(draftDark).ok).toBe(true);
    const fixedDark = autoFixDraft(draftDark, "dark");
    expect(fixedDark.changes.length).toBeGreaterThan(0);
    expect(checkContrast(effectiveSlots(fixedDark.fixed, "dark"), "dark").every((item) => item.status === "pass")).toBe(true);
    expect(fixedDark.fixed.light).toEqual(draftDark.light);
  });

  it("对比度工具：luminance、contrastRatio、bestOn、ensureContrastPair、ensureButtonAccent", () => {
    expect(luminance("#ffffff")).toBeCloseTo(1, 5);
    expect(luminance("#000000")).toBeCloseTo(0, 5);
    expect(contrastRatio("#ffffff", "#000000")).toBeCloseTo(21, 3);
    expect(contrastRatio("#000000", "#ffffff")).toBeCloseTo(contrastRatio("#ffffff", "#000000"), 6);
    expect(bestOn("#0b6c74")).toBe("#FFFFFF");
    expect(bestOn("#4fd1c5")).toBe("#0F1115");
    expect(ensureContrastPair("#777777", ["#ffffff"], "light", 4.5)).not.toBe("#777777");
    expect(contrastRatio(ensureContrastPair("#777777", ["#ffffff"], "light", 4.5), "#ffffff")).toBeGreaterThanOrEqual(4.5);
    const btn = ensureButtonAccent("#777777", 4.5);
    expect(btn.fg).toBe("#FFFFFF");
    expect(contrastRatio(btn.fg, btn.accent)).toBeGreaterThanOrEqual(4.5);
    expect(btn.k).toBeGreaterThan(0);
    expect(ensureButtonAccent("#0b6c74", 4.5).k).toBe(0);
    // 预设组合固定：五套预设的 SLOT_KEYS 子集完整（sidebar 可省略）。
    for (const preset of PRESET_ORDER) {
      for (const mode of ["light", "dark"] as const) {
        const slots = PRESET_PALETTES[preset][mode] as unknown as Record<string, unknown>;
        for (const key of SLOT_KEYS) {
          if (key === "sidebar") expect(slots.sidebar).toBeUndefined();
          else expect(normalizeHex(slots[key]), `${preset}/${mode}/${key}`).not.toBeNull();
        }
      }
    }
  });
});

describe("R-48 Phase 0 样式基座收敛静态契约", () => {
  it("样式源不再出现 color-mix；windowStyles 去掉静态 atelier/fibre 注入与 DSW 优先", () => {
    const sheets: Array<[string, string]> = [
      ["windowStyles", windowStyles],
      ["controls", controls],
      ["shellStyles", shellStyles],
      ["printStyles", printStyles],
      ["railPrint", railPrint],
      ["sidebarRailCss", sidebarRailCss],
      ["loadingCss", loadingCss],
    ];
    for (const [name, css] of sheets) {
      expect(css, name).not.toContain("color-mix(");
    }
    expect(windowStyles).not.toContain("--folio-fibre:url(");
    expect(windowStyles).not.toContain("printTokens");
    expect(windowStyles).not.toContain("--dsw-alias-button-primary-fill");
    expect(windowStyles).not.toContain("--dsw-alias-label-primary-foreground");
    expect(windowStyles).not.toContain("--dsw-alias-button-primary-hover");
    expect(windowStyles).not.toContain("--sf-ink:var(--atelier-ink)");
    expect(windowStyles).not.toContain("--sf-ink-2:var(--atelier-muted)");
    expect(windowStyles).not.toContain("--sf-ink-3:var(--atelier-muted)");
    expect(windowStyles).not.toContain("--sf-border:var(--atelier-line)");
    expect(windowStyles).not.toContain("--sf-surface:var(--atelier-paper)");
    expect(windowStyles).not.toContain("--sf-bg:var(--atelier-base)");
    expect(windowStyles).not.toContain("--sf-zone-accent:var(--atelier-accent)");
    expect(windowStyles).not.toContain("--atelier-danger:light-dark");
    // 布局几何保留。
    expect(windowStyles).toContain("--inset:24px;--flow:16px");
    expect(windowStyles).toContain("--inset:16px;--flow:12px");
    expect(windowStyles).toContain("@media(max-width:600px),(max-height:620px){");
    expect(windowStyles).toMatch(/\.sf-dialog-panel \.sf-dialog-close,[\s\S]*?width:30px;height:30px;min-width:30px;min-height:30px/);
    expect(windowStyles).toMatch(/\.sf-dialog-panel \.sf-dialog-close,[\s\S]*?border-radius:var\(--sf-r-ctrl,8px\)/);
    // 面板消费派生根变量（不再由自身重绑）。
    expect(windowStyles).toContain("background:var(--folio-fibre),var(--sf-surface);color:var(--sf-ink);border:1px solid var(--sf-border)");
    expect(windowStyles).toContain("color-scheme:dark");
    expect(windowStyles).toContain("color-scheme:light");
  });

  it("controls / frame / shellStyles：主按钮、焦点环与导航色全部来自 --sf-* 派生", () => {
    expect(controls).not.toContain("--dsw-alias-button-primary-fill");
    expect(controls).toMatch(/\.sf-btn-primary\s*\{[^}]*background:var\(--sf-btn-primary-bg, var\(--sf-accent\)\)/);
    expect(controls).toMatch(/\.sf-btn-primary\s*\{[^}]*color:var\(--sf-btn-primary-fg, #ffffff\)/);
    expect(controls).toMatch(/\.sf-btn-primary:hover:not\(:disabled\)\s*\{[^}]*background:var\(--sf-btn-primary-hover-bg, var\(--sf-accent-2\)\)[^}]*color:var\(--sf-btn-primary-fg/);
    expect(controls).toMatch(/box-shadow:0 0 0 2px var\(--sf-focus-halo/);
    expect(controls).not.toContain("rgba(7, 92, 99, 0.22)");
    expect(controls).toContain("var(--sf-focus-halo");
    // frame.ts 不再有固定活动路由色或 --sf-signal。
    expect(frame).not.toContain("--sf-signal");
    expect(frame).not.toContain("#17232a");
    expect(frame).not.toContain("#35434b");
    expect(frame).toContain(".sf-route[aria-current=page] { background:var(--sf-accent); color:var(--sf-btn-primary-fg); }");
    expect(frame).toContain(".sf-route[aria-current=page] svg { color:var(--sf-btn-primary-fg); }");
    // shellStyles：无重复 atelier 静态定义、无 !important 重绑、别名指向 sf。
    expect(shellStyles).not.toContain("!important");
    expect(shellStyles).not.toContain("--atelier-ink:");
    expect(shellStyles).not.toContain("--atelier-paper:");
    expect(shellStyles).not.toContain("--atelier-base:");
    expect(shellStyles).not.toContain("light-dark(");
    expect(shellStyles).toContain("--n1-accent:var(--sf-accent);--n1-ink:var(--sf-ink)");
    expect(shellStyles).toContain("background:var(--sf-bg);color:var(--sf-ink)");
  });

  it("printStyles / railPrint / rail styles / loading：静态烘焙清除且保留测试锁定的兜底", () => {
    expect(printTokens).toContain("--atelier-serif");
    expect(printTokens).not.toContain("--atelier-base");
    expect(printTokens).not.toContain("--atelier-paper");
    expect(printTokens).not.toContain("--atelier-ink");
    expect(printTokens).not.toContain("--atelier-accent");
    expect(printTokens).not.toContain("--brass");
    expect(printTokens).not.toContain("--folio-fibre");
    expect(printTokens).not.toContain("light-dark(");
    expect(printStyles).toContain("var(--atelier-brass-12)");
    expect(printStyles).not.toContain("light-dark(");

    expect(railPrint).not.toContain("printTokens");
    expect(railPrint).not.toContain("light-dark(");
    expect(railPrint).not.toContain("#faf0cc");
    expect(railPrint).not.toContain("#fcf9ec");
    expect(railPrint).not.toContain("#25383c");
    expect(railPrint).not.toContain("rgba(7,92,99");
    expect(railPrint).not.toContain("#dfebde");
    expect(railPrint).not.toContain("#1b2127");
    expect(railPrint).toContain(".sfr-desk[data-theme=dark]{color-scheme:dark}");
    expect(railPrint).toContain(".sfr-desk .sfr-root{color-scheme:inherit}");
    expect(railPrint.indexOf(".sfr-desk .sfr-root{color-scheme:inherit}")).toBeGreaterThan(
      railPrint.indexOf(".sfr-desk[data-theme=dark]{color-scheme:dark}"),
    );
    expect(railPrint).toContain("background:var(--folio-fibre),var(--sf-surface)");
    expect(railPrint).toContain("box-shadow:0 0 0 2px var(--sf-focus-halo)");
    expect(railPrint).toContain("background:var(--sf-btn-primary-bg, var(--sf-accent))");
    expect(railPrint).toContain("background:var(--sf-surface-subtle)");

    // 保留 r37-r38 锁定的 foreign hint 变量用法。
    const bannerRule = sidebarRailCss.match(/\.sfr-foreign-hint\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(bannerRule).toMatch(/border:1px solid var\(--sfr-line\)/);
    expect(bannerRule).toMatch(/background:var\(--sfr-soft\)/);
    const backRule = sidebarRailCss.match(/\.sfr-foreign-hint button\.sfr-foreign-back\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(backRule).toMatch(/border:1px solid var\(--sfr-field\)/);
    expect(backRule).toMatch(/background:var\(--sfr-layer\)/);
    expect(sidebarRailCss).not.toContain("--brass:light-dark(");
    expect(sidebarRailCss).toContain("background:var(--sf-btn-primary-bg, var(--sf-accent))");

    // loading-styles：--sf-* 优先，保留 light-dark/dsw/sfr 字面兜底。
    expect(loadingCss).toContain("--sf-load-ink: var(--sf-ink, var(--sfr-ink,");
    expect(loadingCss).toContain("--sf-load-muted: var(--sf-ink-2, var(--sfr-muted,");
    expect(loadingCss).toContain("--sf-load-layer: var(--sf-surface, var(--sfr-layer,");
    expect(loadingCss).toContain("light-dark(");
    expect(loadingCss).toContain("--dsw-alias-label-primary");
    expect(loadingCss).toContain("--dsw-alias-label-secondary");
    expect(loadingCss).toContain("--dsw-alias-bg-layer-1");
    expect(loadingCss).toContain("--dsw-alias-border-l1");
    expect(loadingCss).toContain("--sfr-ink");
    expect(loadingCss).toContain("--sfr-muted");
  });
});
