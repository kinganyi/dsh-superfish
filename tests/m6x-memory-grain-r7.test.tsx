// @vitest-environment jsdom
/**
 * p2-memory-grain-r7 — PaperGrain 必须读取 theme-store 的真实纸纹强度
 * (`previewPref ?? pref`.paperGrain)，修复 Kimi r7 第 10 项 RED：
 *  - 0 不渲染任何 SVG / pattern / 纹理节点（不是 opacity:0 的占位）；
 *  - 非零按强度线性映射 SVG opacity（33 → 0.495、60 → 0.9），旧固定 0.5 必红；
 *  - 预览（previewPref 非 null）优先于已保存 pref；预览 0 不会被 nullish 回退吞掉；
 *  - 清空预览 / 保存 / reset 后跟随 store 真实值实时更新；
 *  - 真实 MemoryWorkspace 的空态（mem-empty-grain）与展卡（mem-exhibit-grain）复用同一个 PaperGrain；
 *  - ArtFrame / StarGlyph 原有行为保持不变。
 *
 * 旧实现反证：旧 PaperGrain 无条件渲染 SVG 且无内联 opacity（CSS 固定 0.5），
 * 本文件「0 不渲染 / 33 与 60 强度不同」断言会直接变红。
 */
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ArtFrame,
  PAPER_GRAIN_MAX,
  PaperGrain,
  StarGlyph,
  paperGrainOpacity,
} from "../src/client/components/memory/ArtFrame.tsx";
import { MemoryWorkspace } from "../src/client/components/memory/MemoryWorkspace.tsx";
import {
  DEFAULT_THEME_PALETTE,
  effectiveTheme,
  resolveThemePalette,
  type ThemePalettePref,
} from "../src/shared/theme-colors.ts";
import {
  applyThemeMode,
  getThemeSnapshot,
  hydrateThemeFromOverview,
  resetThemeColorsToServer,
  resetThemeStoreForTests,
  saveThemeColorsToServer,
  setThemePreview,
} from "../src/client/theme-store.ts";
import type { SettingsOverviewDto } from "../src/client/api.ts";
import { createEmptyServer, createFixtureServer, type MockApiServer } from "./soul-s3-mock-api.ts";

type Handler = (url: string, init?: RequestInit) => Response;

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}

function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2027-01-01T00:00:00.000Z", durationMs: 1 } });
}

function customPref(paperGrain: number): ThemePalettePref {
  return resolveThemePalette({
    version: 1,
    basePreset: "sea",
    preset: "custom",
    paperGrain,
    light: {},
    dark: {},
  });
}

function savedOverview(pref: ThemePalettePref): SettingsOverviewDto["prefs"] {
  return {
    quietMode: false,
    autoAnswerQuestions: false,
    themeMode: "light",
    themeColors: {
      pref,
      source: "saved",
      effective: {
        light: effectiveTheme(pref, "light").tokens,
        dark: effectiveTheme(pref, "dark").tokens,
      },
    },
  } as SettingsOverviewDto["prefs"];
}

let posts: Array<{ path: string; body: Record<string, unknown> }> = [];
let server: MockApiServer | null = null;
let handler: Handler = () => jsonResponse({ ok: false, data: null, error: { code: "NOT_INSTALLED" } }, 500);

function installThemeFetch(): void {
  handler = (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "POST") return jsonResponse({ ok: false, data: null, error: { code: "UNEXPECTED" } }, 404);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    posts.push({ path: url, body });
    if (url.includes("/settings/theme-colors/reset")) {
      const next = body.mode === "all" ? DEFAULT_THEME_PALETTE : resolveThemePalette({ ...getThemeSnapshot().pref, ...body });
      return apiOk({
        saved: true,
        source: body.mode === "all" ? "default" : "saved",
        pref: resolveThemePalette(next),
        effective: { light: effectiveTheme(next, "light").tokens, dark: effectiveTheme(next, "dark").tokens },
      });
    }
    if (url.includes("/settings/theme-colors")) {
      const { actor: _actor, ...palette } = body;
      const next = resolveThemePalette(palette);
      return apiOk({
        saved: true,
        source: "saved",
        pref: next,
        effective: { light: effectiveTheme(next, "light").tokens, dark: effectiveTheme(next, "dark").tokens },
      });
    }
    return jsonResponse({ ok: false, data: null, error: { code: "UNEXPECTED", message: url } }, 404);
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch,
  );
}

function grainSvg(root: ParentNode): SVGSVGElement | null {
  return root.querySelector<SVGSVGElement>("svg.mem-paper-grain");
}

beforeEach(() => {
  resetThemeStoreForTests();
  applyThemeMode("light");
  setThemePreview(null);
  posts = [];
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

describe("r7-memory-grain-1 paperGrainOpacity 强度映射", () => {
  it("0/负值/非有限值为 0；33→0.495、60→0.9；非零随强度严格递增且不是固定 0.5", () => {
    expect(PAPER_GRAIN_MAX).toBe(60);
    expect(paperGrainOpacity(0)).toBe(0);
    expect(paperGrainOpacity(-5)).toBe(0);
    expect(paperGrainOpacity(Number.NaN)).toBe(0);
    expect(paperGrainOpacity(Number.POSITIVE_INFINITY)).toBe(0);
    expect(paperGrainOpacity(33)).toBe(0.495);
    expect(paperGrainOpacity(60)).toBe(0.9);
    // 与共享调色板一致的 0–60 整数收敛。
    expect(paperGrainOpacity(999)).toBe(0.9);
    expect(paperGrainOpacity(60.4)).toBe(0.9);
    expect(paperGrainOpacity(1)).toBeLessThan(paperGrainOpacity(33));
    expect(paperGrainOpacity(33)).toBeLessThan(paperGrainOpacity(60));
    for (const g of [1, 12, 33, 45, 60]) {
      expect(paperGrainOpacity(g), `grain=${g}`).toBeGreaterThan(0);
      expect(paperGrainOpacity(g), `grain=${g}`).not.toBe(0.5);
    }
  });
});

describe("r7-memory-grain-2 PaperGrain 读 theme-store 的已保存纸纹", () => {
  it("0 不渲染任何 SVG/pattern/纹理；33、60 按强度渲染并实时更新，回到 0 即移除", () => {
    hydrateThemeFromOverview(savedOverview(customPref(0)));
    const { container, unmount } = render(<PaperGrain id="grain-saved" />);
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("pattern")).toBeNull();
    expect(container.querySelector("rect")).toBeNull();
    expect(container.innerHTML).toBe("");

    act(() => hydrateThemeFromOverview(savedOverview(customPref(33))));
    const svg33 = grainSvg(container);
    expect(svg33).not.toBeNull();
    expect(svg33!.getAttribute("data-paper-grain")).toBe("33");
    expect(Number(svg33!.style.opacity)).toBe(0.495);
    expect(svg33!.style.opacity).not.toBe("0.5");
    // 装饰性契约与图案结构保持不变。
    expect(svg33!.getAttribute("aria-hidden")).toBe("true");
    expect(svg33!.getAttribute("focusable")).toBe("false");
    expect(svg33!.getAttribute("width")).toBe("100%");
    expect(svg33!.getAttribute("height")).toBe("100%");
    expect(svg33!.querySelector("pattern")?.id).toBe("grain-saved");
    expect(svg33!.querySelector("pattern")?.getAttribute("width")).toBe("36");
    expect(svg33!.querySelector("pattern")?.getAttribute("patternUnits")).toBe("userSpaceOnUse");
    expect(svg33!.querySelectorAll("circle")).toHaveLength(4);
    expect(svg33!.querySelector("path")?.getAttribute("opacity")).toBe("0.1");
    expect(svg33!.querySelector("rect")?.getAttribute("fill")).toBe("url(#grain-saved)");
    const opacity33 = Number(svg33!.style.opacity);

    act(() => hydrateThemeFromOverview(savedOverview(customPref(60))));
    const svg60 = grainSvg(container);
    expect(svg60).not.toBeNull();
    expect(svg60!.getAttribute("data-paper-grain")).toBe("60");
    expect(Number(svg60!.style.opacity)).toBe(0.9);
    expect(Number(svg60!.style.opacity)).toBeGreaterThan(opacity33);

    act(() => hydrateThemeFromOverview(savedOverview(customPref(0))));
    expect(container.querySelector("svg")).toBeNull();
    expect(container.querySelector("pattern")).toBeNull();
    expect(container.innerHTML).toBe("");
    unmount();
  });
});

describe("r7-memory-grain-3 预览 / 清空同步", () => {
  it("previewPref 覆盖 pref：预览 60 以 0.9 渲染、预览 0 隐藏且不被 nullish 回退吞掉、清空回到已保存 33", () => {
    hydrateThemeFromOverview(savedOverview(customPref(33)));
    const { container } = render(<PaperGrain id="grain-preview" />);
    expect(grainSvg(container)?.getAttribute("data-paper-grain")).toBe("33");
    expect(Number(grainSvg(container)!.style.opacity)).toBe(0.495);

    act(() => setThemePreview(customPref(60)));
    expect(getThemeSnapshot().pref.paperGrain).toBe(33);
    expect(getThemeSnapshot().previewPref?.paperGrain).toBe(60);
    expect(grainSvg(container)?.getAttribute("data-paper-grain")).toBe("60");
    expect(Number(grainSvg(container)!.style.opacity)).toBe(0.9);

    // 预览把纸纹压到 0：DOM 中不得留下 SVG / 透明占位；已保存 33 不被预览污染。
    act(() => setThemePreview(customPref(0)));
    expect(getThemeSnapshot().previewPref?.paperGrain).toBe(0);
    expect(getThemeSnapshot().pref.paperGrain).toBe(33);
    expect(grainSvg(container)).toBeNull();
    expect(container.querySelector("pattern")).toBeNull();
    expect(container.innerHTML).toBe("");

    // 清空预览（null）：恢复已保存 33 的纹理与强度。
    act(() => setThemePreview(null));
    expect(getThemeSnapshot().previewPref).toBeNull();
    expect(grainSvg(container)?.getAttribute("data-paper-grain")).toBe("33");
    expect(Number(grainSvg(container)!.style.opacity)).toBe(0.495);

    // 已保存 0 + 预览 33：预览渲染；清空预览后重新隐藏。
    act(() => hydrateThemeFromOverview(savedOverview(customPref(0))));
    expect(grainSvg(container)).toBeNull();
    act(() => setThemePreview(customPref(33)));
    expect(grainSvg(container)?.getAttribute("data-paper-grain")).toBe("33");
    act(() => setThemePreview(customPref(60)));
    expect(Number(grainSvg(container)!.style.opacity)).toBe(0.9);
    act(() => setThemePreview(null));
    expect(grainSvg(container)).toBeNull();
    expect(container.innerHTML).toBe("");
  });
});

describe("r7-memory-grain-4 保存 / 恢复同步", () => {
  it("预览 60 → 保存 60（previewPref 清空、SVG=0.9）→ 保存 0 隐藏 → reset(all) 仍为 0", async () => {
    installThemeFetch();
    hydrateThemeFromOverview(savedOverview(customPref(33)));
    const { container } = render(<PaperGrain id="grain-save" />);
    act(() => setThemePreview(customPref(60)));
    expect(Number(grainSvg(container)!.style.opacity)).toBe(0.9);

    await act(async () => {
      const res = await saveThemeColorsToServer(customPref(60));
      expect(res.ok).toBe(true);
    });
    expect(getThemeSnapshot().previewPref).toBeNull();
    expect(getThemeSnapshot().pref.paperGrain).toBe(60);
    expect(grainSvg(container)?.getAttribute("data-paper-grain")).toBe("60");
    expect(Number(grainSvg(container)!.style.opacity)).toBe(0.9);

    await act(async () => {
      const res = await saveThemeColorsToServer(customPref(0));
      expect(res.ok).toBe(true);
    });
    expect(getThemeSnapshot().previewPref).toBeNull();
    expect(getThemeSnapshot().pref.paperGrain).toBe(0);
    expect(grainSvg(container)).toBeNull();
    expect(container.querySelector("pattern")).toBeNull();
    expect(container.innerHTML).toBe("");

    // 预览回 33 再 reset(all)：previewPref 清空、pref 回默认 0、SVG 随之隐藏。
    act(() => setThemePreview(customPref(33)));
    expect(grainSvg(container)?.getAttribute("data-paper-grain")).toBe("33");
    await act(async () => {
      const res = await resetThemeColorsToServer("all");
      expect(res.ok).toBe(true);
    });
    expect(getThemeSnapshot().previewPref).toBeNull();
    expect(getThemeSnapshot().pref.paperGrain).toBe(0);
    expect(grainSvg(container)).toBeNull();

    const savedPosts = posts.filter((p) => p.path.includes("/settings/theme-colors") && !p.path.includes("/reset"));
    expect(savedPosts).toHaveLength(2);
    expect(savedPosts[0]!.body).toMatchObject({ paperGrain: 60, actor: "owner" });
    expect(savedPosts[1]!.body).toMatchObject({ paperGrain: 0, actor: "owner" });
    expect(posts.filter((p) => p.path.includes("/settings/theme-colors/reset"))).toHaveLength(1);
  });
});

describe("r7-memory-grain-5 真实 MemoryLens 空态与展卡复用", () => {
  it("MemoryWorkspace 展卡（mem-exhibit-grain）随预览 0/33/60/清空更新；0 时不渲染 SVG", async () => {
    server = createFixtureServer().install();
    hydrateThemeFromOverview(savedOverview(customPref(0)));
    const view = render(<MemoryWorkspace />);
    const root = view.container.querySelector<HTMLElement>('[data-testid="memory-workspace"]')!;
    await waitFor(() => expect(root.querySelector('[data-testid="memory-exhibit"]')).not.toBeNull(), { timeout: 8000 });
    expect(grainSvg(root)).toBeNull();

    act(() => setThemePreview(customPref(33)));
    const svg33 = grainSvg(root);
    expect(svg33).not.toBeNull();
    expect(svg33!.querySelector("pattern")?.id).toBe("mem-exhibit-grain");
    expect(svg33!.getAttribute("data-paper-grain")).toBe("33");
    expect(Number(svg33!.style.opacity)).toBe(0.495);

    act(() => setThemePreview(customPref(60)));
    expect(grainSvg(root)?.getAttribute("data-paper-grain")).toBe("60");
    expect(Number(grainSvg(root)!.style.opacity)).toBe(0.9);
    expect(root.querySelectorAll("svg.mem-paper-grain")).toHaveLength(1);

    act(() => setThemePreview(customPref(0)));
    expect(grainSvg(root)).toBeNull();
    expect(root.querySelector("pattern#mem-exhibit-grain")).toBeNull();

    act(() => setThemePreview(null));
    expect(grainSvg(root)).toBeNull();
  });

  it("MemoryWorkspace 空态（mem-empty-grain）同样随预览 60 → 0 → 清空切换", async () => {
    server = createEmptyServer().install();
    hydrateThemeFromOverview(savedOverview(customPref(0)));
    const view = render(<MemoryWorkspace />);
    const root = view.container.querySelector<HTMLElement>('[data-testid="memory-workspace"]')!;
    await waitFor(() => expect(root.querySelector('[data-testid="memory-empty-state"]')).not.toBeNull(), {
      timeout: 8000,
    });
    expect(grainSvg(root)).toBeNull();

    act(() => setThemePreview(customPref(60)));
    const svg60 = grainSvg(root);
    expect(svg60).not.toBeNull();
    expect(svg60!.querySelector("pattern")?.id).toBe("mem-empty-grain");
    expect(svg60!.getAttribute("data-paper-grain")).toBe("60");
    expect(Number(svg60!.style.opacity)).toBe(0.9);
    expect(root.querySelectorAll("svg.mem-paper-grain")).toHaveLength(1);

    act(() => setThemePreview(customPref(0)));
    expect(grainSvg(root)).toBeNull();
    expect(root.querySelector("pattern#mem-empty-grain")).toBeNull();

    act(() => setThemePreview(customPref(33)));
    expect(grainSvg(root)?.getAttribute("data-paper-grain")).toBe("33");
    act(() => setThemePreview(null));
    expect(grainSvg(root)).toBeNull();
  });
});

describe("r7-memory-grain-6 ArtFrame / StarGlyph 行为保持", () => {
  it("图片属性、fit/position、lazy、失败降级与 aria-label 不变；ArtFrame 自身不渲染纸纹", () => {
    hydrateThemeFromOverview(savedOverview(customPref(60)));
    const view = render(
      <ArtFrame
        src="/art/still-life.webp"
        alt="静物插图"
        className="extra-frame"
        imgClassName="extra-img"
        fit="contain"
        position="center 60%"
        eager={false}
      />,
    );
    const frame = view.container.querySelector<HTMLElement>('[data-framed-art="true"]')!;
    expect(frame).not.toBeNull();
    expect(frame.className).toContain("mem-art-frame");
    expect(frame.className).toContain("extra-frame");
    expect(frame.getAttribute("data-art-fallback")).toBe("false");
    expect(frame.querySelector(".mem-art-mat")).not.toBeNull();
    expect(grainSvg(frame)).toBeNull();

    const img = frame.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("/art/still-life.webp");
    expect(img.getAttribute("alt")).toBe("静物插图");
    expect(img.className).toBe("extra-img");
    expect(img.style.objectFit).toBe("contain");
    expect(img.style.objectPosition).toBe("center 60%");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");

    fireEvent.error(img);
    expect(frame.getAttribute("data-art-fallback")).toBe("true");
    expect(frame.querySelector("img")).toBeNull();
    const fallback = frame.querySelector<HTMLElement>('[data-testid="art-fallback"]')!;
    expect(fallback.getAttribute("role")).toBe("img");
    expect(fallback.getAttribute("aria-label")).toBe("静物插图");
    expect(fallback.querySelector("svg")).not.toBeNull();
    view.unmount();

    // 默认 eager 与 cover/center 仍然成立。
    const eagerView = render(<ArtFrame src="/art/eager.webp" alt="插图二" />);
    const eagerImg = eagerView.container.querySelector("img")!;
    expect(eagerImg.getAttribute("loading")).toBe("eager");
    expect(eagerImg.style.objectFit).toBe("cover");
    expect(eagerImg.style.objectPosition).toBe("center");

    const star = render(<StarGlyph size={20} className="star-x" />);
    const starSvg = star.container.querySelector("svg")!;
    expect(starSvg.getAttribute("width")).toBe("20");
    expect(starSvg.getAttribute("height")).toBe("20");
    expect(starSvg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(starSvg.getAttribute("aria-hidden")).toBe("true");
    expect(starSvg.getAttribute("class")).toContain("star-x");
  });
});
