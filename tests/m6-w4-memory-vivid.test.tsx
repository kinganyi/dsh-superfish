// @vitest-environment jsdom
/**
 * W4 记忆明亮高饱和视觉验收（m6）：
 *  - MEMORY_PALETTE_PREF 浅/暗色板已切换为「晴海高饱和」，浅底不再米黄；
 *  - 所有主要前景/背景组合用 WCAG 2.1 公式实算 >= 4.5:1（含暗色软底成对），并做变异自证；
 *  - 真实知识/记忆页图谱标签与节点配色在亮/暗两主题均 >= 4.5:1，且 CSS 已改用主题变量；
 *  - 沙箱与真实页的裸字符加号已替换为内联 SVG 图标，按钮 flex 居中对齐；
 *  - KnowledgeToolsDialog 的 Tab / Shift+Tab 焦点循环仍留在弹层内（0 逃逸到 BODY）。
 */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEMORY_PALETTE_PREF, memoryThemeVars } from "../src/client/components/memory/palette.ts";
import { MemoryWorkspace } from "../src/client/components/memory/MemoryWorkspace.tsx";
import { GRAPH_THEME_PALETTE, GRAPH_THEME_CSS } from "../src/client/stage-n1/knowledge/GraphExtras.tsx";
import { knowledgeCss } from "../src/client/stage-n1/knowledge/styles.ts";
import { createFixtureServer, type MockApiServer } from "./soul-s3-mock-api.ts";

let server: MockApiServer | null = null;

type Vars = Record<string, string>;
type Pair = readonly [string, readonly string[]];

function varsOf(mode: "light" | "dark"): Vars {
  return memoryThemeVars(mode) as unknown as Vars;
}

function hex(v: string | undefined): string {
  return (v ?? "").toUpperCase();
}

function hexToRgb(hex: string): [number, number, number] {
  const body = hex.replace("#", "");
  const full = body.length === 3 ? body.split("").map((c) => c + c).join("") : body;
  return [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
}

function luminance(hex: string): number {
  const lin = (v: number): number => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = hexToRgb(hex).map(lin);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function chromaRatio(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  return max === 0 ? 0 : (max - min) / max;
}

/** Bright sea-blue-white background: cool (B clearly above R), very light, never warm beige. */
function isBrightSeaBackground(hex: string): boolean {
  const [r, , b] = hexToRgb(hex);
  return b - r >= 8 && contrastRatio(hex, "#FFFFFF") < 1.35 && luminance(hex) > 0.8;
}

function contrastFailures(vars: Vars, pairs: readonly Pair[]): string[] {
  const failures: string[] = [];
  for (const [fgVar, bgVars] of pairs) {
    const fg = vars[fgVar];
    if (!fg) {
      failures.push(`${fgVar} missing`);
      continue;
    }
    for (const bgVar of bgVars) {
      const bg = vars[bgVar];
      if (!bg) {
        failures.push(`${bgVar} missing`);
        continue;
      }
      const ratio = contrastRatio(fg, bg);
      if (ratio < 4.5) failures.push(`${fgVar} ${fg} on ${bgVar} ${bg}: ${ratio.toFixed(2)} < 4.5`);
    }
  }
  return failures;
}

const LIGHT_PAIRS: readonly Pair[] = [
  ["--sf-ink", ["--sf-bg", "--sf-surface", "--sf-sidebar", "--sf-surface-subtle", "--sf-surface-hover", "--mem-paper", "--mem-paper-warm", "--mem-selected-bg", "--mem-gold-soft", "--mem-blue-node-soft", "--mem-node-circle-fill", "--mem-node-work-fill", "--mem-node-quote-fill"]],
  ["--sf-ink-2", ["--sf-bg", "--sf-surface", "--sf-sidebar", "--sf-surface-subtle", "--mem-paper-warm", "--mem-gold-soft", "--mem-selected-bg"]],
  ["--sf-ink-3", ["--sf-bg", "--sf-surface", "--sf-sidebar", "--mem-paper-warm"]],
  ["--sf-accent", ["--sf-bg", "--sf-surface", "--sf-sidebar", "--sf-accent-soft", "--sf-surface-subtle", "--mem-selected-bg"]],
  ["--sf-btn-primary-fg", ["--sf-btn-primary-bg", "--sf-btn-primary-hover-bg"]],
  ["--mem-gold", ["--sf-bg", "--sf-surface", "--mem-gold-soft", "--mem-paper-warm"]],
  ["--mem-blue-node", ["--sf-bg", "--sf-surface", "--mem-blue-node-soft"]],
  ["--sf-ok", ["--sf-ok-soft", "--sf-surface", "--sf-bg"]],
  ["--sf-warn", ["--sf-warn-soft", "--sf-surface", "--sf-bg"]],
  ["--sf-danger", ["--sf-danger-soft", "--sf-surface", "--sf-bg"]],
];

const DARK_PAIRS: readonly Pair[] = [
  ["--sf-ink", ["--sf-bg", "--sf-surface", "--sf-sidebar", "--sf-surface-subtle", "--sf-surface-hover", "--mem-paper", "--mem-paper-warm", "--mem-selected-bg", "--mem-gold-soft", "--mem-blue-node-soft", "--mem-node-circle-fill", "--mem-node-work-fill", "--mem-node-quote-fill"]],
  ["--sf-ink-2", ["--sf-bg", "--sf-surface", "--sf-sidebar", "--sf-surface-subtle", "--mem-paper-warm", "--mem-gold-soft", "--mem-selected-bg"]],
  ["--sf-ink-3", ["--sf-bg", "--sf-surface", "--sf-sidebar", "--mem-paper-warm"]],
  ["--sf-accent", ["--sf-bg", "--sf-surface", "--sf-sidebar", "--sf-accent-soft", "--sf-surface-subtle", "--mem-selected-bg"]],
  ["--sf-btn-primary-fg", ["--sf-btn-primary-bg", "--sf-btn-primary-hover-bg"]],
  ["--mem-gold", ["--sf-bg", "--sf-surface", "--mem-gold-soft", "--mem-paper-warm"]],
  ["--mem-blue-node", ["--sf-bg", "--sf-surface", "--mem-blue-node-soft"]],
  ["--sf-ok", ["--sf-ok-soft", "--sf-surface", "--sf-bg"]],
  ["--sf-warn", ["--sf-warn-soft", "--sf-surface", "--sf-bg"]],
  ["--sf-danger", ["--sf-danger-soft", "--sf-surface", "--sf-bg"]],
];

function source(rel: string): string {
  return readFileSync(join(process.cwd(), rel), "utf8");
}

function lensTabs(root: HTMLElement): HTMLButtonElement[] {
  const wrap = root.querySelector<HTMLElement>('[data-testid="memory-lens-tabs"]');
  return Array.from(wrap?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
}

function clickLens(root: HTMLElement, label: string): void {
  const tab = lensTabs(root).find((b) => (b.textContent ?? "").trim() === label);
  if (!tab) throw new Error(`Lens tab not found: ${label}`);
  fireEvent.click(tab);
}

afterEach(() => {
  cleanup();
  if (server) server.uninstall();
  server = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("m6 W4 sandbox memory vivid sea palette", () => {
  it("switches light/dark slots to the bright sea plate (light bg is no longer warm beige)", () => {
    expect(MEMORY_PALETTE_PREF.light).toMatchObject({
      bg: "#F3F7FF",
      surface: "#FFFFFF",
      sidebar: "#EAF1FF",
      ink: "#101B33",
      ink2: "#34476B",
      accent: "#0B63F6",
      border: "#B7CCF2",
      hairline: "#DCE8FB",
    });
    expect(MEMORY_PALETTE_PREF.dark).toMatchObject({
      bg: "#0B1326",
      surface: "#14203B",
      sidebar: "#0F1930",
      ink: "#F4F8FF",
      ink2: "#C9D8F7",
      accent: "#5BA0FF",
      border: "#2D4370",
      hairline: "#1E315A",
    });

    const light = varsOf("light");
    const dark = varsOf("dark");
    expect(hex(light["--sf-bg"])).toBe("#F3F7FF");
    expect(hex(light["--sf-surface"])).toBe("#FFFFFF");
    expect(hex(light["--sf-sidebar"])).toBe("#EAF1FF");
    expect(hex(light["--sf-ink"])).toBe("#101B33");
    expect(hex(light["--sf-ink-2"])).toBe("#34476B");
    expect(hex(light["--sf-ink-3"])).toBe("#4E628A");
    expect(hex(light["--sf-border"])).toBe("#B7CCF2");
    expect(hex(light["--sf-hairline"])).toBe("#DCE8FB");
    expect(hex(light["--sf-accent"])).toBe("#0956D6");
    expect(hex(light["--sf-btn-primary-bg"])).toBe("#0B63F6");
    expect(hex(light["--sf-btn-primary-fg"])).toBe("#FFFFFF");
    expect(hex(light["--mem-gold"])).toBe("#9A5B00");
    expect(hex(light["--mem-gold-soft"])).toBe("#FFF6DC");
    expect(hex(light["--mem-paper-warm"])).toBe("#F5F8FF");
    expect(hex(light["--mem-selected-bg"])).toBe("#E6F0FF");

    expect(hex(dark["--sf-bg"])).toBe("#0B1326");
    expect(hex(dark["--sf-surface"])).toBe("#14203B");
    expect(hex(dark["--sf-sidebar"])).toBe("#0F1930");
    expect(hex(dark["--sf-ink"])).toBe("#F4F8FF");
    expect(hex(dark["--sf-ink-2"])).toBe("#C9D8F7");
    expect(hex(dark["--sf-ink-3"])).toBe("#A3BBEB");
    expect(hex(dark["--sf-border"])).toBe("#2D4370");
    expect(hex(dark["--sf-hairline"])).toBe("#1E315A");
    expect(hex(dark["--sf-accent"])).toBe("#5BA0FF");
    expect(hex(dark["--sf-btn-primary-bg"])).toBe("#1E6BFF");
    expect(hex(dark["--sf-btn-primary-fg"])).toBe("#FFFFFF");

    // Vividness / hue checks with mutation proof against the retired beige/teal plate.
    expect(isBrightSeaBackground(light["--sf-bg"])).toBe(true);
    expect(isBrightSeaBackground("#F7F4EC")).toBe(false);
    expect(chromaRatio(MEMORY_PALETTE_PREF.light.accent)).toBeGreaterThanOrEqual(0.9);
    expect(chromaRatio("#0E6B72")).toBeLessThan(0.9);
  });

  it("keeps every readable foreground/background pair at WCAG >= 4.5:1 in light and dark themes (with mutation self-proof)", () => {
    const light = varsOf("light");
    const dark = varsOf("dark");
    expect(contrastFailures(light, LIGHT_PAIRS)).toEqual([]);
    expect(contrastFailures(dark, DARK_PAIRS)).toEqual([]);

    // Mutation self-proof: a deliberately washed-out ink must make the audit fail loudly.
    const mutatedLight = { ...light, "--sf-ink-3": "#E9EEF7" };
    const lightFailures = contrastFailures(mutatedLight, LIGHT_PAIRS);
    expect(lightFailures.some((f) => f.startsWith("--sf-ink-3"))).toBe(true);
    // Mutation self-proof dark: dropping accent contrast against the dark soft plate must fail.
    const mutatedDark = { ...dark, "--sf-accent": "#1B2B4D" };
    const darkFailures = contrastFailures(mutatedDark, DARK_PAIRS);
    expect(darkFailures.some((f) => f.startsWith("--sf-accent"))).toBe(true);
  });

  it("wires theme-store preview tokens onto the rendered workspace, maps local aliases to var(--sf-*) and keeps light/dark distinct", async () => {
    server = createFixtureServer().install();
    const [{ act }, themeStore, themeMod, colorsMod] = await Promise.all([
      import("react"),
      import("../src/client/theme-store.ts"),
      import("../src/client/theme.ts"),
      import("../src/shared/theme-colors.ts"),
    ]);
    themeStore.resetThemeStoreForTests();
    themeStore.applyThemeMode("light");
    try {
      const { container, rerender } = render(<MemoryWorkspace />);
      const baseLight = themeMod.resolvePalette("light", false, themeStore.getThemeSnapshot().pref);
      const lightRoot = container.querySelector<HTMLElement>('[data-testid="memory-workspace"]')!;
      // 默认（无预览）：根上来自 theme-store 默认令牌；--mem-selected-bg 等局部别名只引用 --sf-*。
      expect(hex(lightRoot.style.getPropertyValue("--sf-bg"))).toBe(hex(baseLight.bg));
      expect(hex(lightRoot.style.getPropertyValue("--sf-btn-primary-bg"))).toBe(hex(baseLight.btnPrimaryBg));
      expect(lightRoot.style.getPropertyValue("--mem-selected-bg")).toBe("var(--sf-accent-soft)");

      // 自定义预览（明暗不同 8 槽 + 纸纹 33）：根实时吃预览解析令牌，别名仍只指向共享 --sf-*。
      const customPref = colorsMod.resolveThemePalette({
        version: 1,
        basePreset: "sea",
        preset: "custom",
        paperGrain: 33,
        light: { bg: "#e6f4ea", surface: "#fdf7ff", accent: "#7a3cff" },
        dark: { bg: "#1a1424", surface: "#251c33", accent: "#ffb25c" },
      });
      act(() => themeStore.setThemePreview(customPref));
      expect(themeStore.getThemeSnapshot().previewPref).not.toBeNull();
      const expectLight = themeMod.resolvePalette("light", false, customPref);
      expect(hex(lightRoot.style.getPropertyValue("--sf-bg"))).toBe(hex(expectLight.bg));
      expect(hex(lightRoot.style.getPropertyValue("--sf-surface"))).toBe(hex(expectLight.surface));
      expect(hex(lightRoot.style.getPropertyValue("--sf-accent"))).toBe(hex(expectLight.zones.brain.accent));
      // 旧硬编码调色板路径会回落到 #F3F7FF / #0956D6，直接判红。
      expect(hex(lightRoot.style.getPropertyValue("--sf-bg"))).not.toBe("#F3F7FF");
      expect(hex(lightRoot.style.getPropertyValue("--sf-accent"))).not.toBe("#0956D6");
      expect(lightRoot.style.getPropertyValue("--folio-fibre")).toBe(colorsMod.paperFibreCss(33));
      expect(lightRoot.style.getPropertyValue("--folio-fibre")).toContain("data:image/svg+xml");
      expect(lightRoot.style.getPropertyValue("--folio-fibre")).not.toBe("none");
      expect(lightRoot.style.backgroundImage).toBe("var(--folio-fibre)");
      const assertMemoryAliases = (el: HTMLElement): void => {
        const memProps: string[] = [];
        for (let i = 0; i < el.style.length; i += 1) {
          const name = el.style.item(i);
          if (name.startsWith("--mem-")) memProps.push(name);
        }
        expect(memProps.length).toBeGreaterThanOrEqual(20);
        for (const name of memProps) {
          expect(el.style.getPropertyValue(name), `${name} 必须只引用共享 --sf-* 令牌`).toMatch(/^var\(--sf-[a-z0-9-]+\)$/);
        }
        expect(el.style.getPropertyValue("--mem-selected-bg")).toBe("var(--sf-accent-soft)");
        expect(el.style.getPropertyValue("--mem-paper")).toBe("var(--sf-surface)");
      };
      assertMemoryAliases(lightRoot);

      // 暗色槽位独立：切到 dark 时根上变暗色自定义令牌，不退回固定深靛 #0B1326 / #5BA0FF。
      rerender(<MemoryWorkspace themeMode="dark" />);
      const darkRoot = container.querySelector<HTMLElement>('[data-testid="memory-workspace"]')!;
      expect(darkRoot.getAttribute("data-theme")).toBe("dark");
      expect(darkRoot.style.colorScheme).toBe("dark");
      const expectDark = themeMod.resolvePalette("dark", true, customPref);
      expect(hex(darkRoot.style.getPropertyValue("--sf-bg"))).toBe(hex(expectDark.bg));
      expect(hex(darkRoot.style.getPropertyValue("--sf-bg"))).not.toBe("#0B1326");
      expect(hex(darkRoot.style.getPropertyValue("--sf-accent"))).toBe(hex(expectDark.zones.brain.accent));
      expect(hex(darkRoot.style.getPropertyValue("--sf-accent"))).not.toBe("#5BA0FF");
      expect(hex(darkRoot.style.getPropertyValue("--sf-btn-primary-bg"))).toBe(hex(expectDark.btnPrimaryBg));
      expect(hex(darkRoot.style.getPropertyValue("--sf-bg"))).not.toBe(hex(expectLight.bg));
      assertMemoryAliases(darkRoot);

      // 清除预览回到已保存/默认令牌，证明根不是一次性烘焙。
      act(() => themeStore.setThemePreview(null));
      rerender(<MemoryWorkspace />);
      const restoredRoot = container.querySelector<HTMLElement>('[data-testid="memory-workspace"]')!;
      expect(hex(restoredRoot.style.getPropertyValue("--sf-bg"))).toBe(hex(baseLight.bg));
      expect(hex(restoredRoot.style.getPropertyValue("--sf-accent"))).toBe(hex(baseLight.zones.brain.accent));
    } finally {
      themeStore.setThemePreview(null);
      themeStore.resetThemeStoreForTests();
    }
  });
});

describe("m6 W4 real knowledge page bright study & graph label clarity", () => {
  it("real graph paper/abyss palettes keep node labels, headers and accents >= 4.5:1", () => {
    for (const [name, p] of Object.entries(GRAPH_THEME_PALETTE)) {
      const pairs: readonly (readonly [string, string])[] = [
        [`${name}.labelFg/labelBg`, `${p.labelFg}/${p.labelBg}`],
        [`${name}.text/background`, `${p.text}/${p.background}`],
        [`${name}.text/surface`, `${p.text}/${p.surface}`],
        [`${name}.strong/background`, `${p.strong}/${p.background}`],
        [`${name}.strong/surface`, `${p.strong}/${p.surface}`],
        [`${name}.sub/background`, `${p.sub}/${p.background}`],
        [`${name}.sub/surface`, `${p.sub}/${p.surface}`],
        [`${name}.muted/background`, `${p.muted}/${p.background}`],
        [`${name}.muted/surface`, `${p.muted}/${p.surface}`],
        [`${name}.knowledge/background`, `${p.knowledge}/${p.background}`],
        [`${name}.knowledge/surface`, `${p.knowledge}/${p.surface}`],
        [`${name}.memory/background`, `${p.memory}/${p.background}`],
        [`${name}.memory/surface`, `${p.memory}/${p.surface}`],
        [`${name}.accent/background`, `${p.accent}/${p.background}`],
        [`${name}.accentInk/knowledge`, `${p.accentInk}/${p.knowledge}`],
        [`${name}.accentInk/memory`, `${p.accentInk}/${p.memory}`],
      ];
      for (const [id, combo] of pairs) {
        const [fg, bg] = combo.split("/");
        const ratio = contrastRatio(fg!, bg!);
        expect(ratio, `${id} ${combo} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    // Bright paper background and deep-ink labels (never white-on-light).
    expect(GRAPH_THEME_PALETTE.paper.background).toBe("#F3F7FF");
    expect(GRAPH_THEME_PALETTE.paper.labelBg).toBe("#FFFFFF");
    expect(GRAPH_THEME_PALETTE.paper.labelFg).toBe("#101B33");
    expect(GRAPH_THEME_PALETTE.abyss.labelBg).toBe("#14203B");
    expect(GRAPH_THEME_PALETTE.abyss.labelFg).toBe("#F4F8FF");
    // CSS uses theme vars for labels and no longer force dark label colours on the light theme.
    expect(GRAPH_THEME_CSS).not.toContain("--n1k-g-label-bg:#001c29");
    expect(GRAPH_THEME_CSS).toContain("fill:var(--n1k-g-label-fg)");
    expect(knowledgeCss).toContain("fill:var(--n1k-g-label-bg,#FFFFFF)");
    expect(knowledgeCss).toContain("fill:var(--n1k-g-label-fg,#101B33)");
    // Mutation proof: the retired white label on a light board would fail the audit.
    expect(contrastRatio("#FFFFFF", GRAPH_THEME_PALETTE.paper.labelBg)).toBeLessThan(1.2);
  });

  it("real knowledge styles layer the bright sea skin (light + dark) at the source", () => {
    expect(knowledgeCss).toContain("--sea-bg:#F3F7FF");
    expect(knowledgeCss).toContain("--sea-surface:#FFFFFF");
    expect(knowledgeCss).toContain("--sea-sidebar:#EAF1FF");
    expect(knowledgeCss).toContain("--sea-border:#B7CCF2");
    expect(knowledgeCss).toContain("--sea-ink:#101B33");
    expect(knowledgeCss).toContain("--sea-ink2:#34476B");
    expect(knowledgeCss).toContain("--sea-accent:#0956D6");
    expect(knowledgeCss).toContain("--sf-btn-primary-bg:var(--sea-accent-fill)");
    expect(knowledgeCss).toContain("--sea-accent-fill:#0B63F6");
    expect(knowledgeCss).toContain(".n1-shell[data-theme=\"dark\"] .n1k-root");
    expect(knowledgeCss).toContain("--sea-bg:#0B1326");
    expect(knowledgeCss).toContain("--sea-surface:#14203B");
    expect(knowledgeCss).toContain("--sea-accent:#5BA0FF");
    expect(knowledgeCss).toContain("--sf-btn-primary-bg:#1E6BFF");
    // R-48 derivation contract stays intact in the first root rule.
    const rootRule = knowledgeCss.match(/\.n1k-root\s*\{([^}]+)\}/)?.[1] ?? "";
    expect(rootRule).toContain("--ink:var(--sf-ink");
    expect(rootRule).toContain("--page:var(--sf-bg");
    expect(rootRule).toContain("--base:var(--sf-surface");
  });

  it("replaces bare + glyph icons with inline SVG and centers button icons", () => {
    const sandboxGraph = source("src/client/components/memory/RelationGraphLens.tsx");
    expect(sandboxGraph).toContain("SfPlusIcon");
    expect(sandboxGraph).not.toMatch(/>\s*＋\s*</);
    expect(sandboxGraph).not.toMatch(/>\s*－\s*</);

    const reader = source("src/client/stage-n1/knowledge/Reader.tsx");
    const vaultTree = source("src/client/stage-n1/knowledge/VaultTree.tsx");
    const realGraph = source("src/client/stage-n1/knowledge/Graph.tsx");
    for (const file of [reader, vaultTree, realGraph]) {
      expect(file).toContain("SfPlusIcon");
      expect(file).not.toMatch(/>\s*＋/);
      expect(file).not.toMatch(/>\s*\+\s*</);
    }
    expect(reader).not.toContain("＋ {currentSide");
    expect(vaultTree).not.toContain("＋ 新建");
    expect(realGraph).toContain("ZoomGlyph");

    const memoryStyles = source("src/client/components/memory/styles.ts");
    expect(memoryStyles).toMatch(/\.mem-workspace \.sf-ui-btn\s*\{[^}]*display:\s*inline-flex[^}]*align-items:\s*center/s);
    expect(memoryStyles).toMatch(/\.mem-workspace \.sf-ui-btn svg[\s\S]{0,80}display:\s*block;\s*flex:\s*none/);
    expect(knowledgeCss).toMatch(/\.n1k-root \.sf-btn\s*\{[^}]*display:inline-flex;[^}]*align-items:center;[^}]*gap:6px/s);
    expect(knowledgeCss).toContain(".n1k-root .sf-btn svg { display:block; flex:none }");
  });
});

describe("m6 W4 KnowledgeToolsDialog focus loop", () => {
  it("keeps Tab and Shift+Tab cycling inside the tools dialog with zero escapes to BODY", () => {
    server = createFixtureServer().install();
    const rect = { x: 0, y: 0, width: 120, height: 28, top: 0, left: 0, right: 120, bottom: 28, toJSON: () => ({}) };
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(
      () => [rect] as unknown as DOMRectList,
    );
    const { container } = render(<MemoryWorkspace />);
    const workspace = container.querySelector<HTMLElement>('[data-testid="memory-workspace"]')!;
    clickLens(workspace, "知识库");
    let toolsBtn: HTMLElement | null = null;
    return waitFor(() => {
      toolsBtn = container.querySelector<HTMLElement>('[data-testid="kb-tools-btn"]');
      expect(toolsBtn).not.toBeNull();
    }).then(() => {
    fireEvent.click(toolsBtn);
    fireEvent.click(document.querySelector('[data-testid="kb-menu-import"]')!);
    const panel = document.querySelector<HTMLElement>(".sf-dialog-panel");
    expect(panel).not.toBeNull();
    const focusableSelector = 'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]';
    const listFocusables = (): HTMLElement[] =>
      Array.from(panel!.querySelectorAll<HTMLElement>(focusableSelector)).filter(
        (el) => el.tabIndex >= 0 && !el.hasAttribute("disabled") && !el.closest('[inert], [aria-hidden="true"]'),
      );
    const nodes = listFocusables();
    expect(nodes.length).toBeGreaterThanOrEqual(4);
    const first = nodes[0]!;
    const last = nodes[nodes.length - 1]!;

    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);

    for (let i = 0; i < nodes.length * 2 + 3; i += 1) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab" });
      expect(document.activeElement).not.toBe(document.body);
      expect(panel!.contains(document.activeElement)).toBe(true);
      expect(nodes.includes(document.activeElement as HTMLElement)).toBe(true);
    }
    for (let i = 0; i < nodes.length + 2; i += 1) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab", shiftKey: true });
      expect(document.activeElement).not.toBe(document.body);
      expect(panel!.contains(document.activeElement)).toBe(true);
    }

    // Switching tabs re-queries focusables on every keypress; the loop still wraps inside the panel.
    const relinkTab = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="kb-tools-tabs"] [role="tab"]'))
      .find((b) => (b.textContent ?? "").trim() === "修复断链")!;
    fireEvent.click(relinkTab);
    const nextNodes = listFocusables();
    expect(nextNodes.length).toBeGreaterThanOrEqual(3);
    const nextFirst = nextNodes[0]!;
    const nextLast = nextNodes[nextNodes.length - 1]!;
    nextLast.focus();
    fireEvent.keyDown(nextLast, { key: "Tab" });
    expect(document.activeElement).toBe(nextFirst);
    fireEvent.keyDown(nextFirst, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(nextLast);
    for (let i = 0; i < nextNodes.length + 3; i += 1) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab" });
      expect(document.activeElement).not.toBe(document.body);
      expect(panel!.contains(document.activeElement)).toBe(true);
    }
    const maintenanceTab = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="kb-tools-tabs"] [role="tab"]'))
      .find((b) => (b.textContent ?? "").trim() === "回收站与断链")!;
    fireEvent.click(maintenanceTab);
    const maintNodes = listFocusables();
    expect(maintNodes.length).toBeGreaterThanOrEqual(3);
    const maintLast = maintNodes[maintNodes.length - 1]!;
    maintLast.focus();
    fireEvent.keyDown(maintLast, { key: "Tab" });
    expect(document.activeElement).toBe(maintNodes[0]!);
    for (let i = 0; i < maintNodes.length + 3; i += 1) {
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab" });
      expect(document.activeElement).not.toBe(document.body);
      expect(panel!.contains(document.activeElement)).toBe(true);
    }
    });
  });
});
