// @vitest-environment jsdom
/**
 * R-48 G4 · 项目跟进 / 项目资料库 / 成果台主题令牌统一。
 *
 * 锁定验收点：
 *  1. `project-follow/styles.ts` 不再在模块加载期从 `ATELIER_PALETTE` 烘焙颜色；
 *     所有 `--pf-*` 别名指向运行时 `--sf-*` / `--atelier-*` 令牌，暖纸/暖海浅底
 *     从普通表面上移除（天空 / 太阳 / 火漆蜡封 / 信纸红线等道具艺术色保留）。
 *  2. `libraryStyles.ts` 不再把 `--sf-*` 重绑到 atelier，也不再依赖 `--folio-fibre`。
 *  3. 成果台「跟随宿主」在亮/暗两种模式下都把 `--dl-*` 映射到 `--sf-*`（不回落到
 *     固定 paper/cinema 艺术板），而显式选择「纸质浅工作台」时艺术板仍然生效。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectStyles } from "../src/client/stage-n1/project-follow/styles.ts";
import { libraryStyles } from "../src/client/pages/projects/libraryStyles.ts";

const ROOT = process.cwd();

const PROJECT_STYLES_SRC = readFileSync(join(ROOT, "src/client/stage-n1/project-follow/styles.ts"), "utf8");
const PROJECT_STYLES = projectStyles.replace(/\s+/g, " ");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

vi.stubGlobal("fetch", vi.fn(async () => {
  throw new Error("offline theme fixture");
}));

describe("R-48 G4 project-follow 主题令牌统一", () => {
  it("1) styles.ts 不再从 ATELIER_PALETTE 烘焙颜色，也不含固定暖纸/固定青绿/暖海浅底", () => {
    expect(PROJECT_STYLES_SRC).not.toContain("atelier/colorMath");
    expect(PROJECT_STYLES_SRC).not.toContain("ATELIER_PALETTE");
    expect(PROJECT_STYLES_SRC).not.toContain("mixOpaque(");
    expect(PROJECT_STYLES_SRC).not.toContain("lightDark(");
    // 纸纹现在由 theme-store 主题根的 --folio-fibre 下发：样式只能消费，不能自行固定/关闭。
    expect(PROJECT_STYLES_SRC).not.toMatch(/--folio-fibre\s*:/);
    expect(PROJECT_STYLES).toContain(
      "background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent))",
    );
    expect(PROJECT_STYLES_SRC).not.toContain("color-mix(");
    // 旧代码误消费的未定义别名已清掉。
    expect(PROJECT_STYLES_SRC).not.toContain("--pf-accent");
    for (const banned of [
      "#fffef9", "#f5f3eb", "#f7eed7", "#e0d8c4", "#eee6cd", "#d7c9a8",
      "#fff8e4", "#fff6db", "#98714f", "#927245", "#9a8263", "#193f4d", "#cc9c5f",
      "#075c63", "rgba(7,92,99",
    ]) {
      expect(PROJECT_STYLES_SRC.toLowerCase(), `仍残留旧暖纸/固定色 ${banned}`).not.toContain(banned);
    }
  });

  it("2) --pf-* 别名全部指向运行时 --sf-* / --atelier-gold，普通表面吃 --sf-*", () => {
    for (const alias of [
      "--pf-paper:var(--sf-surface);",
      "--pf-base:var(--sf-bg);",
      "--pf-overlay:var(--sf-surface);",
      "--pf-ink:var(--sf-ink);",
      "--pf-muted:var(--sf-ink-2);",
      "--pf-brand:var(--sf-accent);",
      "--pf-line:var(--sf-border);",
      "--pf-field:var(--sf-border-strong",
      "--pf-soft:var(--sf-accent-soft",
      "--pf-error:var(--sf-danger);",
      "--pf-gold:var(--atelier-gold",
      "--pf-selection:var(--sf-zone-soft",
    ]) {
      expect(PROJECT_STYLES).toContain(alias);
    }
    expect(PROJECT_STYLES).toContain(".pf-root .pf-bar{z-index:6;position:relative;min-height:58px;background:var(--pf-paper);");
    expect(PROJECT_STYLES).toContain("--sheet:linear-gradient(180deg,var(--sky),var(--sf-surface) 82%);");
    expect(PROJECT_STYLES).toContain(".pf-root[data-harbor=true]{background:var(--folio-fibre, linear-gradient(0deg, transparent, transparent)),linear-gradient(180deg,var(--sky),var(--sf-bg) 55%)}");
    expect(PROJECT_STYLES).toContain(".pf-bench{min-width:0;min-height:0;display:flex;flex-direction:column;background:linear-gradient(0deg,var(--sf-surface-subtle),var(--pf-paper));");
    expect(PROJECT_STYLES).toContain(".pf-root [data-medium=letter] button.pf-print{background:linear-gradient(165deg,var(--sf-surface-subtle) 30%,var(--sf-surface-well))}");
    expect(PROJECT_STYLES).toContain(".pf-root .pf-compose{background:linear-gradient(145deg,var(--pf-selection),transparent 40%),var(--pf-paper)}");
    expect(PROJECT_STYLES).toContain(".pf-canvas[data-medium=video],.pf-canvas[data-medium=image] {background:var(--sf-surface-well, var(--pf-base))}");
    expect(PROJECT_STYLES).toContain("box-shadow:0 0 0 2px var(--sf-focus-halo");
    // 旧暖纸底简写不再出现；纸纹改由根 background-image 消费共享 --folio-fibre。
    expect(PROJECT_STYLES).not.toContain("background:var(--folio-fibre)");
  });

  it("3) 天空 / 太阳 / 火漆蜡封 / 信纸红线等艺术道具色按白名单保留", () => {
    expect(PROJECT_STYLES_SRC).toContain("--sky:light-dark(#a1d6db,#183d5c)");
    expect(PROJECT_STYLES_SRC).toContain("--sun:light-dark(#ffcc78,#ffc36c)");
    expect(PROJECT_STYLES_SRC).toContain("--tidal-ink:light-dark(#277c86,#134762)");
    expect(PROJECT_STYLES).toContain(".pf-wax{");
    expect(PROJECT_STYLES).toContain("background:radial-gradient(circle at 75% 10%,#df8d59,#b23723 58%,#72251a)");
    expect(PROJECT_STYLES).toContain("color:light-dark(#a43321,#ffb186);background:var(--pf-paper)");
    expect(PROJECT_STYLES).toContain("#a5493b55 24px 25px");
  });
});

describe("R-48 G4 资料库主题令牌统一", () => {
  const css = libraryStyles.replace(/\s+/g, " ");

  it("1) 去掉 --sf-* 重绑 atelier 与 --folio-fibre 暖纸依赖", () => {
    expect(libraryStyles).not.toContain("--sf-surface:var(--atelier-paper)");
    expect(libraryStyles).not.toContain("--sf-ink:var(--atelier-ink)");
    expect(libraryStyles).not.toContain("--atelier-");
    expect(libraryStyles).not.toContain("--folio-fibre");
    expect(libraryStyles).not.toContain("--dsw-alias-label-secondary");
    expect(libraryStyles).not.toContain("#075c63");
  });

  it("2) 资料库表面与边线直接吃 --sf-* 运行时令牌", () => {
    expect(css).toContain(".sf-root .sf-library,.n1k-root .sf-library{color:var(--sf-ink);border:0;border-radius:0}");
    expect(css).toContain(".sf-library .sfl-body{grid-template-rows:minmax(0,1fr);background:var(--sf-surface)}");
    expect(css).toContain(".sf-library .sfl-detail{padding:16px;gap:12px;background:var(--sf-surface)}");
    expect(css).toContain(".sf-library .sfl-link{border-left:3px solid var(--sf-accent);padding:12px}");
    expect(css).toContain("color:var(--sf-ink-2)");
    expect(css).toContain("border-color:var(--sf-btn-primary-bg, var(--sf-accent))");
    expect(css).toContain("background:var(--sf-btn-primary-bg, var(--sf-accent)); color:var(--sf-btn-primary-fg, var(--sf-ink-inv, #ffffff))");
  });
});
