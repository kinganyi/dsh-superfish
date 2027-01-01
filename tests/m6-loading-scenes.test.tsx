// @vitest-environment jsdom
/**
 * M6 loading scenes + progress/delay/rotation + SfMediaLoading (`tests/m6-loading-scenes.test.tsx`).
 *
 * Locks:
 * - Default `SfLoading` (no new props) renders the exact legacy DOM (no illustration,
 *   no progressbar, no `data-scene`, className "sf-loading", 48px whale, 2 waves, stable tip).
 * - Non-general scenes render whitelisted non-character watercolor `.webp` illustrations,
 *   28px mini whale badge, scene default labels and "小提示" tip, never `r2-she-`.
 * - `delayMs` defers DOM via timers (0 stays synchronous); `percent` renders real progress
 *   only (never fakes % text when omitted); `rotateTips` rotates every 4.5s only when
 *   enabled and not `prefers-reduced-motion: reduce`.
 * - `SfMediaLoading` renders soft placeholder when `loaded` is not true and `null` when true.
 */
import { createElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  fetchSuperfish: vi.fn(() => new Promise<never>(() => {})),
}));

vi.mock("../src/client/api.ts", () => ({
  fetchSuperfish: apiMock.fetchSuperfish,
  jsonRequestInit: (body: unknown, method = "POST") => ({
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }),
}));

import { SfLoading } from "../src/client/components/SfLoading.tsx";
import { SfMediaLoading } from "../src/client/components/SfMediaLoading.tsx";
import { loadingCss } from "../src/client/components/loading-styles.ts";
import {
  SCENE_ILLUSTRATIONS,
  SCENE_LOADING_TIPS,
  sceneTipPool,
  type SfLoadingScene,
} from "../src/client/components/loading-scenes.ts";
import { BUILTIN_LOADING_TIPS, countTipVisibleChars } from "../src/shared/loading-tips.ts";

const originalMatchMedia = window.matchMedia;

function stubMatchMedia(reducedMotion: boolean): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: reducedMotion && query.includes("prefers-reduced-motion: reduce"),
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })),
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
  document.head.querySelectorAll("style[data-sf-loading-styles]").forEach((node) => node.remove());
});

describe("M6 默认兼容（不传任何新 props）", () => {
  it("默认 block 与旧 DOM 100% 一致：无插画、无进度条、无 data-scene，48px 金鲸与双水波与固定 tip", () => {
    const view = render(createElement(SfLoading));
    const root = view.container.firstElementChild as HTMLElement;
    expect(root.tagName).toBe("DIV");
    expect(root.className).toBe("sf-loading");
    expect(root.getAttribute("role")).toBe("status");
    expect(root.getAttribute("aria-busy")).toBe("true");
    expect(root.getAttribute("aria-live")).toBe("polite");
    expect(root.getAttribute("data-sf-loading")).toBe("block");
    expect(root.hasAttribute("data-scene")).toBe(false);
    expect(root.querySelector(".sf-loading-illus")).toBeNull();
    expect(root.querySelector(".sf-loading-illus-stage")).toBeNull();
    expect(root.querySelector('[role="progressbar"]')).toBeNull();
    expect(root.querySelector(".sf-loading-progress")).toBeNull();
    expect(root.textContent ?? "").not.toMatch(/\d+%/);

    const stage = root.querySelector(".sf-loading-stage") as HTMLElement;
    expect(stage).not.toBeNull();
    expect(stage.getAttribute("aria-hidden")).toBe("true");
    expect(stage.querySelector(".sf-loading-halo")).not.toBeNull();
    expect(stage.querySelectorAll(".sf-loading-wave")).toHaveLength(2);
    const whaleSvg = stage.querySelector("svg.sf-orca-logo") as SVGElement;
    expect(whaleSvg.getAttribute("width")).toBe("48");
    expect(whaleSvg.getAttribute("height")).toBe("48");
    expect(root.querySelector(".sf-loading-label")?.textContent).toBe("正在加载…");
    expect(root.querySelector(".sf-loading-tip-label")?.textContent).toBe("小提示");

    const tipBefore = root.querySelector(".sf-loading-tip-text")?.textContent;
    expect(BUILTIN_LOADING_TIPS).toContain(tipBefore);
    view.rerender(createElement(SfLoading));
    expect(view.container.querySelector(".sf-loading-tip-text")?.textContent).toBe(tipBefore);
  });

  it("delayMs 默认 0 同步立即渲染（无需推进定时器或 effect）", () => {
    vi.useFakeTimers();
    const view = render(createElement(SfLoading, { label: "同步出现" }));
    expect(view.container.querySelector('[role="status"]')).not.toBeNull();
    expect(view.container.querySelector(".sf-loading-label")?.textContent).toBe("同步出现");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("M6 场景插画与场景数据池", () => {
  const cases: ReadonlyArray<readonly [SfLoadingScene, string, string]> = [
    ["works", "/superfish/api/v3/final-assets/r2-artwork-whale-v1.webp", "正在取回作品…"],
    ["memory", "/superfish/api/v3/final-assets/r2-still-life-artbook.webp", "正在翻开书房…"],
    ["partners", "/superfish/api/v3/final-assets/r2-artwork-whale-v2.webp", "正在清点伙伴…"],
    ["ai", "/superfish/api/v3/final-assets/r2-studio-seaside-bg.webp", "她正在认真思考…"],
    ["ingest", "/superfish/api/v3/final-assets/r2-still-life-artbook.webp", "正在整理这批资料…"],
    ["media", "/superfish/api/v3/final-assets/r2-artwork-whale-v2.webp", "画面准备中…"],
  ];

  for (const [scene, expectedSrc, defaultLabel] of cases) {
    it(`scene="${scene}" block 渲染白名单插画 + 28px 金鲸徽章 + 场景默认 label + 小提示，且无人物立绘`, () => {
      const view = render(createElement(SfLoading, { scene }));
      const root = view.container.firstElementChild as HTMLElement;
      expect(root.tagName).toBe("DIV");
      expect(root.getAttribute("role")).toBe("status");
      expect(root.getAttribute("aria-busy")).toBe("true");
      expect(root.getAttribute("aria-live")).toBe("polite");
      expect(root.getAttribute("data-sf-loading")).toBe("block");
      expect(root.getAttribute("data-scene")).toBe(scene);
      expect(root.classList.contains("sf-loading")).toBe(true);
      expect(root.classList.contains("sf-loading--scene")).toBe(true);
      expect(root.classList.contains(`sf-loading--scene-${scene}`)).toBe(true);

      const img = root.querySelector("img.sf-loading-illus") as HTMLImageElement;
      expect(img).not.toBeNull();
      expect(img.getAttribute("src")).toBe(expectedSrc);
      expect(SCENE_ILLUSTRATIONS[scene]).toBe(expectedSrc);
      expect(img.getAttribute("src")?.startsWith("/superfish/api/v3/final-assets/")).toBe(true);
      expect(img.getAttribute("src")?.startsWith("data:")).toBe(false);
      expect(img.getAttribute("alt")).toBe("");
      expect(img.getAttribute("width")).toBe("200");
      expect(img.getAttribute("height")).toBe("136");
      expect(root.querySelector(".sf-loading-sheen")).not.toBeNull();

      const miniWhale = root.querySelector(".sf-loading-mini-whale") as HTMLElement;
      expect(miniWhale).not.toBeNull();
      expect(miniWhale.querySelector("svg.sf-orca-logo")?.getAttribute("width")).toBe("22");
      expect(loadingCss).toMatch(/\.sf-loading-mini-whale\s*\{[^}]*width:\s*28px[^}]*height:\s*28px/s);

      expect(root.querySelector(".sf-loading-label")?.textContent).toBe(defaultLabel);
      expect(root.querySelector(".sf-loading-tip-label")?.textContent).toBe("小提示");
      const shownTip = root.querySelector(".sf-loading-tip-text")?.textContent ?? "";
      expect(shownTip.trim().length).toBeGreaterThan(0);
      expect(countTipVisibleChars(shownTip)).toBeGreaterThanOrEqual(2);
      expect(countTipVisibleChars(shownTip)).toBeLessThanOrEqual(20);
      expect(root.innerHTML).not.toContain("r2-she-");
      expect(root.querySelector(".sf-loading-whale")).toBeNull();
      expect(root.querySelector('[role="progressbar"]')).toBeNull();
      expect(root.textContent ?? "").not.toMatch(/\d+%/);
    });
  }

  it("显式 label 与 className 优先并透传，tip prop 强制指定优先于场景池", () => {
    const view = render(createElement(SfLoading, {
      scene: "works",
      label: "自定义场景加载中",
      tip: "  强制指定的小提示  ",
      className: "extra-cls",
      testId: "scene-custom",
      showTip: true,
    }));
    const root = view.container.firstElementChild as HTMLElement;
    expect(root.getAttribute("data-testid")).toBe("scene-custom");
    expect(root.className).toBe("sf-loading sf-loading--scene sf-loading--scene-works extra-cls");
    expect(root.querySelector(".sf-loading-label")?.textContent).toBe("自定义场景加载中");
    expect(root.querySelector(".sf-loading-tip-text")?.textContent).toBe("强制指定的小提示");
  });

  it("boot 场景不用插画，沿用 48px 金鲸舞台 + 柔光呼吸圈与默认文案", () => {
    const view = render(createElement(SfLoading, { scene: "boot" }));
    const root = view.container.firstElementChild as HTMLElement;
    expect(root.getAttribute("data-scene")).toBe("boot");
    expect(root.querySelector(".sf-loading-illus")).toBeNull();
    expect(root.querySelector(".sf-loading-whale svg.sf-orca-logo")?.getAttribute("width")).toBe("48");
    expect(root.querySelector(".sf-loading-boot-ring")).not.toBeNull();
    expect(root.querySelector(".sf-loading-label")?.textContent).toBe("正在唤醒超级肥鱼…");
  });

  it("inline / compact 即使传 scene 与 percent 也保持原 span 结构、不塞插画与进度条", () => {
    const inline = render(createElement(SfLoading, { variant: "inline", scene: "works", percent: 50 }));
    const iRoot = inline.container.firstElementChild as HTMLElement;
    expect(iRoot.tagName).toBe("SPAN");
    expect(iRoot.getAttribute("data-sf-loading")).toBe("inline");
    expect(iRoot.getAttribute("data-scene")).toBe("works");
    expect(iRoot.querySelector("div, p, img, [role='progressbar']")).toBeNull();
    expect(iRoot.querySelector("svg.sf-orca-logo")?.getAttribute("width")).toBe("20");
    expect(iRoot.querySelector(".sf-loading-tip")).toBeNull();
    expect(iRoot.querySelector(".sf-loading-inline-tip")).toBeNull();
    inline.unmount();

    const compact = render(createElement(SfLoading, {
      variant: "compact",
      scene: "memory",
      showTip: true,
      percent: 60,
    }));
    const cRoot = compact.container.firstElementChild as HTMLElement;
    expect(cRoot.tagName).toBe("SPAN");
    expect(cRoot.getAttribute("data-sf-loading")).toBe("compact");
    expect(cRoot.querySelector("div, p, img, [role='progressbar'], .sf-loading-tip")).toBeNull();
    expect(cRoot.querySelector("svg.sf-orca-logo")?.getAttribute("width")).toBe("16");
    expect(cRoot.textContent).toBe("正在翻开书房…");
  });

  it("SCENE_LOADING_TIPS 每个场景 5–6 条、2–20 可见字、零您/Owner/工作线/禁词/假百分比，合并池去重", () => {
    for (const [scene, tips] of Object.entries(SCENE_LOADING_TIPS)) {
      expect(tips.length, scene).toBeGreaterThanOrEqual(5);
      expect(tips.length, scene).toBeLessThanOrEqual(6);
      expect(new Set(tips).size).toBe(tips.length);
      for (const tip of tips) {
        expect(countTipVisibleChars(tip), tip).toBeGreaterThanOrEqual(2);
        expect(countTipVisibleChars(tip), tip).toBeLessThanOrEqual(20);
        expect(tip).not.toMatch(/您|Owner/i);
        expect(tip).not.toContain("工作线");
        expect(tip).not.toContain("主脑");
        expect(tip).not.toContain("呈批");
        expect(tip).not.toContain("%");
      }
      const merged = sceneTipPool(scene as SfLoadingScene, BUILTIN_LOADING_TIPS);
      expect(merged.length).toBe(new Set([...tips, ...BUILTIN_LOADING_TIPS]).size);
    }
    expect(sceneTipPool("general", ["用户自定义甲"])).toEqual(["用户自定义甲"]);
    expect(sceneTipPool("boot", ["用户自定义乙"])).toEqual(["用户自定义乙"]);
  });
});

describe("M6 delayMs 与真实进度 percent", () => {
  it("delayMs=150：149ms 前返回 null，150ms 后出现 role=status；卸载清理定时器", () => {
    vi.useFakeTimers();
    const view = render(createElement(SfLoading, { scene: "works", delayMs: 150 }));
    expect(view.container.firstChild).toBeNull();
    act(() => {
      vi.advanceTimersByTime(149);
    });
    expect(view.container.firstChild).toBeNull();
    expect(view.container.querySelector('[role="status"]')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    const root = view.container.querySelector('[role="status"]') as HTMLElement;
    expect(root).not.toBeNull();
    expect(root.getAttribute("data-sf-loading")).toBe("block");

    const second = render(createElement(SfLoading, { delayMs: 200 }));
    act(() => {
      vi.advanceTimersByTime(50);
    });
    second.unmount();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(second.container.firstChild).toBeNull();
  });

  it("未传 percent 或 percent 非有限/null 时不渲染进度条且无 \\d+% 文本", () => {
    for (const props of [{}, { percent: null }, { percent: Number.NaN }, { percent: Number.POSITIVE_INFINITY }]) {
      const view = render(createElement(SfLoading, { scene: "works", ...props }));
      expect(view.container.querySelector('[role="progressbar"]')).toBeNull();
      expect(view.container.textContent ?? "").not.toMatch(/\d+%/);
      view.unmount();
    }
  });

  it("percent=42.4 渲染 progressbar aria-valuenow=42、42% 文本与夹取后的填充宽度；越界值夹取 0..100", () => {
    const view = render(createElement(SfLoading, { percent: 42.4 }));
    const bar = view.container.querySelector('[role="progressbar"]') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(bar.classList.contains("sf-loading-progress")).toBe(true);
    expect(bar.getAttribute("aria-valuemin")).toBe("0");
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
    expect(bar.getAttribute("aria-valuenow")).toBe("42");
    expect(bar.textContent).toContain("42%");
    const fill = bar.querySelector(".sf-loading-progress-bar") as HTMLElement;
    expect(fill).not.toBeNull();
    expect(fill.style.width).toBe("42.4%");

    view.rerender(createElement(SfLoading, { percent: 140 }));
    expect(view.container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("100");
    expect(view.container.querySelector(".sf-loading-progress-value")?.textContent).toBe("100%");

    view.rerender(createElement(SfLoading, { percent: -12 }));
    expect(view.container.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("0");
    expect(view.container.querySelector(".sf-loading-progress-value")?.textContent).toBe("0%");
  });
});

describe("M6 rotateTips 轮换与 reduced-motion 门禁", () => {
  it("rotateTips 默认 false：推进 10s 提示文字不变", () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const view = render(createElement(SfLoading, { scene: "works", tip: undefined }));
    const before = view.container.querySelector(".sf-loading-tip-text")?.textContent;
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(view.container.querySelector(".sf-loading-tip-text")?.textContent).toBe(before);
  });

  it("scene=works + rotateTips + 非 reduced-motion：推进 4.6s 换成另一条池内提示，卸载清理定时器", () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const view = render(createElement(SfLoading, { scene: "works", rotateTips: true }));
    const before = view.container.querySelector(".sf-loading-tip-text")?.textContent ?? "";
    expect(before.length).toBeGreaterThan(0);
    act(() => {
      vi.advanceTimersByTime(4600);
    });
    const after = view.container.querySelector(".sf-loading-tip-text")?.textContent ?? "";
    expect(after).not.toBe(before);
    const allowed = sceneTipPool("works", BUILTIN_LOADING_TIPS);
    expect(allowed).toContain(after);

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("matchMedia 返回 reduce：推进 10s 提示不变且不启动轮换定时器", () => {
    vi.useFakeTimers();
    stubMatchMedia(true);
    const view = render(createElement(SfLoading, { scene: "works", rotateTips: true }));
    const before = view.container.querySelector(".sf-loading-tip-text")?.textContent;
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(view.container.querySelector(".sf-loading-tip-text")?.textContent).toBe(before);
  });

  it("传了 tip prop 或 general 场景时 rotateTips 不轮换", () => {
    vi.useFakeTimers();
    stubMatchMedia(false);
    const forced = render(createElement(SfLoading, { scene: "works", rotateTips: true, tip: "始终这条" }));
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(forced.container.querySelector(".sf-loading-tip-text")?.textContent).toBe("始终这条");
    forced.unmount();

    const general = render(createElement(SfLoading, { rotateTips: true, scene: "general" }));
    const gBefore = general.container.querySelector(".sf-loading-tip-text")?.textContent;
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(general.container.querySelector(".sf-loading-tip-text")?.textContent).toBe(gBefore);
  });
});

describe("M6 SfMediaLoading 柔和首帧占位与样式契约", () => {
  it("loaded=false 渲染 role=status、32px 金鲸、15px 提示文案与小提示；loaded=true 返回 null", () => {
    const view = render(createElement(SfMediaLoading, { loaded: false, testId: "media-ph" }));
    const root = view.container.firstElementChild as HTMLElement;
    expect(root.tagName).toBe("DIV");
    expect(root.getAttribute("role")).toBe("status");
    expect(root.getAttribute("aria-busy")).toBe("true");
    expect(root.getAttribute("data-testid")).toBe("media-ph");
    expect(root.querySelector(".sf-media-loading-label")?.textContent).toBe("画面加载中…");
    expect(root.querySelector("svg.sf-orca-logo")?.getAttribute("width")).toBe("32");
    const tip = root.querySelector(".sf-media-loading-tip") as HTMLElement;
    expect(tip).not.toBeNull();
    expect(tip.textContent?.trim().length ?? 0).toBeGreaterThan(0);
    expect(loadingCss).toMatch(/\.sf-media-loading-tip\s*\{[^}]*font-size:\s*var\(--sf-font-body,\s*15px\)/s);
    expect(loadingCss).toMatch(/\.sf-media-loading-label\s*\{[^}]*font-size:\s*var\(--sf-font-body,\s*15px\)/s);
    expect(loadingCss).toMatch(/\.sf-media-loading-tip\s*\{[^}]*line-height:\s*var\(--sf-leading-body,\s*22px\)/s);
    expect(loadingCss).toMatch(/\.sf-media-loading-label\s*\{[^}]*line-height:\s*var\(--sf-leading-body,\s*22px\)/s);
    expect(loadingCss).toMatch(/\.sf-media-loading\s*\{[^}]*pointer-events:\s*none/s);

    view.rerender(createElement(SfMediaLoading, { loaded: false, label: "作品原片加载中…", tip: "指定媒体提示" }));
    expect(view.container.querySelector(".sf-media-loading-label")?.textContent).toBe("作品原片加载中…");
    expect(view.container.querySelector(".sf-media-loading-tip")?.textContent).toBe("指定媒体提示");

    view.rerender(createElement(SfMediaLoading, { loaded: true }));
    expect(view.container.firstChild).toBeNull();
  });

  it("默认 loaded 未传时也显示占位；aspectRatio 透传；新增 CSS 无 color-mix / transition: all / <15px", () => {
    const view = render(createElement(SfMediaLoading, { aspectRatio: "16 / 9" }));
    const root = view.container.firstElementChild as HTMLElement;
    expect(root.getAttribute("role")).toBe("status");
    expect(root.style.aspectRatio).toBe("16 / 9");

    expect(loadingCss).not.toContain("color-mix(");
    expect(loadingCss).not.toContain("transition: all");
    expect(loadingCss).not.toContain("rotate(360deg)");
    // Every text size consumes a typography role variable whose standard fallback is ≥15px.
    const fontDecls = [...loadingCss.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1]!.trim());
    expect(fontDecls.length).toBeGreaterThanOrEqual(6);
    for (const value of fontDecls) {
      const role = value.match(/^var\(--sf-font-(meta|body|title|heading),\s*(\d+)px\)$/);
      expect(role, value).not.toBeNull();
      expect(Number(role![2])).toBeGreaterThanOrEqual(15);
    }
    expect(loadingCss).not.toMatch(/font-size:\s*\d+(?:\.\d+)?px/);
    expect(loadingCss).toContain(".sf-loading-illus");
    expect(loadingCss).toContain(".sf-loading-sheen");
    expect(loadingCss).toContain(".sf-loading-progress");
    expect(loadingCss).toMatch(/\.sf-loading \.sf-loading-sheen::before[\s\S]*animation:\s*none !important/);
    expect(loadingCss).toMatch(/\.sf-media-loading \.sf-media-loading-whale[\s\S]*animation:\s*none !important/);
  });
});
