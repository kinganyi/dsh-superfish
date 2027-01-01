// @vitest-environment jsdom
/**
 * R-42 Phase 0 — unified loading component + tips store foundation
 * (`tests/v3-fb-r42-loading-foundation.test.tsx`, jsdom).
 *
 * Covers: built-in tips sanity, `normalizeLoadingTips`, CSS invariants (15px floor,
 * reduced motion, light/dark tokens, tip motion), `SfLoading` block/inline/compact
 * shapes + accessibility attributes, store hydrate/save/reset/random-pick/failure
 * tolerance, and the mount-time GET trigger.
 *
 * Tests in the stateful groups share the module singleton in declaration order:
 * the first render hydrates the store once, then later groups exercise it.
 */
import { createElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => ({
  fetchSuperfish: vi.fn(),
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
import {
  ensureLoadingStyles,
  LOADING_STYLES_ATTR,
  loadingCss,
} from "../src/client/components/loading-styles.ts";
import {
  ensureLoadingTipsLoaded,
  getLoadingTipsDefaults,
  getLoadingTipsSnapshot,
  pickLoadingTip,
  resetLoadingTips,
  saveLoadingTips,
  subscribeLoadingTips,
} from "../src/client/components/loading-tips.ts";
import {
  BUILTIN_LOADING_TIPS,
  LOADING_TIPS_MAX_ITEMS,
  LOADING_TIPS_MAX_LENGTH,
  LOADING_TIPS_MIN_LENGTH,
  countTipVisibleChars,
  normalizeLoadingTips,
} from "../src/shared/loading-tips.ts";

type Payload = {
  tips: string[];
  defaults: string[];
  isCustom: boolean;
  updatedAt: string | null;
};
type FetchOk<T> = { ok: true; data: T; durationMs: number; ts: string };
type FetchErr = { ok: false; code: string; message: string };

function ok<T>(data: T): FetchOk<T> {
  return { ok: true, data, durationMs: 1, ts: "2026-12-29T05:00:00.000Z" };
}
function err(code: string, message: string): FetchErr {
  return { ok: false, code, message };
}
function payload(tips: readonly string[], isCustom = true): FetchOk<Payload> {
  return ok({
    tips: [...tips],
    defaults: [...BUILTIN_LOADING_TIPS],
    isCustom,
    updatedAt: "2026-12-29T05:00:00.000Z",
  });
}
function saveOk(tips: readonly string[], updatedAt = "2026-12-29T05:00:00.000Z"): FetchOk<{
  saved: boolean;
  tips: string[];
  updatedAt: string;
}> {
  return ok({ saved: true, tips: [...tips], updatedAt });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  apiMock.fetchSuperfish.mockReset();
});

afterEach(() => {
  cleanup();
  document.head.querySelectorAll(`style[${LOADING_STYLES_ATTR}]`).forEach((node) => node.remove());
});

describe("R-42 内置加载提示与 normalizeLoadingTips", () => {
  it("常量与内置列表满足契约（28 条、2–20 可见字、无重复、无您/Owner）", () => {
    expect(LOADING_TIPS_MAX_ITEMS).toBe(60);
    expect(LOADING_TIPS_MAX_LENGTH).toBe(20);
    expect(LOADING_TIPS_MIN_LENGTH).toBe(2);
    expect(BUILTIN_LOADING_TIPS).toHaveLength(28);
    expect(new Set(BUILTIN_LOADING_TIPS).size).toBe(28);
    expect(getLoadingTipsDefaults()).toBe(BUILTIN_LOADING_TIPS);
    for (const tip of BUILTIN_LOADING_TIPS) {
      const length = countTipVisibleChars(tip);
      expect(length).toBeGreaterThanOrEqual(LOADING_TIPS_MIN_LENGTH);
      expect(length).toBeLessThanOrEqual(LOADING_TIPS_MAX_LENGTH);
      // Defaults must fit one line in the narrowest spectate window.
      expect(length).toBeLessThanOrEqual(14);
      expect(tip).toBe(tip.trim());
      expect(tip).not.toMatch(/\s{2,}/);
      expect(tip).not.toMatch(/您|Owner/i);
      expect(Array.from(tip)).not.toContain("\n");
    }
  });

  it("trim、折叠连续空白/换行、丢弃空串并按首次出现去重（保序）", () => {
    const res = normalizeLoadingTips([
      "  第一句   提示\t内容 ",
      "第一句 提示 内容",
      "",
      "   ",
      "\n\t",
      "第二句\n提示",
      " 第二句  提示 ",
    ]);
    expect(res).toEqual({ ok: true, tips: ["第一句 提示 内容", "第二句 提示"] });
  });

  it("空数组 / 全空白 → EMPTY_TIPS", () => {
    for (const raw of [[], ["", "   ", "\n\t"]]) {
      expect(normalizeLoadingTips(raw)).toEqual({
        ok: false,
        code: "EMPTY_TIPS",
        message: "至少保留一条加载提示文案。",
      });
    }
  });

  it("长度边界：2 与 20 可见字通过，1 与 21 可见字 → TIP_LENGTH（空白不计、标点计）", () => {
    expect(normalizeLoadingTips(["ab"])).toEqual({ ok: true, tips: ["ab"] });
    expect(normalizeLoadingTips(["a b"])).toEqual({ ok: true, tips: ["a b"] });
    expect(normalizeLoadingTips(["字".repeat(20)])).toEqual({ ok: true, tips: ["字".repeat(20)] });
    expect(normalizeLoadingTips([`${"字".repeat(10)}    ${"字".repeat(10)}`])).toEqual({
      ok: true,
      tips: [`${"字".repeat(10)} ${"字".repeat(10)}`],
    });
    expect(normalizeLoadingTips(["。".repeat(20)])).toEqual({ ok: true, tips: ["。".repeat(20)] });
    expect(normalizeLoadingTips(["a"])).toEqual({
      ok: false,
      code: "TIP_LENGTH",
      message: "每条提示文案需要 2–20 个字（不计空格）。",
    });
    expect(normalizeLoadingTips(["字".repeat(21)])).toEqual({
      ok: false,
      code: "TIP_LENGTH",
      message: "每条提示文案需要 2–20 个字（不计空格）。",
    });
    expect(normalizeLoadingTips([`${"字".repeat(10)} ${"字".repeat(11)}`])).toEqual({
      ok: false,
      code: "TIP_LENGTH",
      message: "每条提示文案需要 2–20 个字（不计空格）。",
    });
  });

  it("条数边界：60 条通过，61 条 → TOO_MANY_TIPS", () => {
    const make = (count: number) => Array.from({ length: count }, (_, i) => `第 ${i} 条提示`);
    expect(normalizeLoadingTips(make(60))).toEqual({ ok: true, tips: make(60) });
    expect(normalizeLoadingTips(make(61))).toEqual({
      ok: false,
      code: "TOO_MANY_TIPS",
      message: "最多保存 60 条加载提示文案。",
    });
  });

  it("非数组或含非字符串项 → INVALID_TIPS", () => {
    for (const raw of [null, undefined, "字符串", 123, {}, { tips: ["合法"] }, [123], ["合法提示", null], [["嵌套"]]]) {
      expect(normalizeLoadingTips(raw)).toEqual({
        ok: false,
        code: "INVALID_TIPS",
        message: "提示文案格式不正确。",
      });
    }
  });

  it("全部错误 message 不含「您」或「Owner」", () => {
    const errors = [
      normalizeLoadingTips([]),
      normalizeLoadingTips(["a"]),
      normalizeLoadingTips(Array.from({ length: 61 }, (_, i) => `提示 ${i} 号`)),
      normalizeLoadingTips("x"),
    ];
    for (const result of errors) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).not.toMatch(/您|Owner/i);
    }
  });
});

describe("R-42 加载样式表不变量", () => {
  it("loadingCss 含 15px 字号、tip 动效、品牌变量、浅深兜底与 reduced-motion", () => {
    expect(LOADING_STYLES_ATTR).toBe("data-sf-loading-styles");
    expect(loadingCss).toContain("prefers-reduced-motion: reduce");
    expect(loadingCss).toContain("animation-delay: 0.18s");
    expect(loadingCss).toContain("max-width: min(360px, 100%)");
    // The block root fills its container instead of growing past a narrow viewport (no clipped tips).
    expect(loadingCss).toMatch(/\.sf-loading\[data-sf-loading="block"\]\s*\{[^}]*width:\s*100%[^}]*max-width:\s*100%/s);
    // Secondary tip: one fixed-height borderless line; the label is screen-reader-only.
    // Its row height / line-height / text consume the body typography role variables.
    expect(loadingCss).toMatch(/\.sf-loading-tip\s*\{[^}]*height:\s*var\(--sf-leading-body,\s*22px\)/s);
    expect(loadingCss).toMatch(/\.sf-loading-tip\s*\{[^}]*min-height:\s*var\(--sf-leading-body,\s*22px\)/s);
    expect(loadingCss).toMatch(/\.sf-loading-tip\s*\{[^}]*background:\s*transparent/s);
    expect(loadingCss).toMatch(/\.sf-loading-tip-label\s*\{[^}]*position:\s*absolute/s);
    expect(loadingCss).toContain("text-overflow: ellipsis");
    expect(loadingCss).toContain("overflow-wrap: normal");
    expect(loadingCss).toContain("line-height: var(--sf-leading-body, 22px)");
    expect(loadingCss).toContain("font-size: var(--sf-font-body, 15px)");
    expect(loadingCss).toContain("gap: 14px");
    expect(loadingCss).toContain("padding: 28px 16px");
    expect(loadingCss).toContain("2.2s");
    expect(loadingCss).toContain("2.4s");
    expect(loadingCss).toContain("3s");
    expect(loadingCss).toContain("vertical-align: middle");
    expect(loadingCss).toContain("light-dark(");
    expect(loadingCss).toContain("--dsw-alias-label-primary");
    expect(loadingCss).toContain("--dsw-alias-label-secondary");
    expect(loadingCss).toContain("--dsw-alias-bg-layer-1");
    expect(loadingCss).toContain("--dsw-alias-border-l1");
    expect(loadingCss).toContain("--sfr-ink");
    expect(loadingCss).toContain("--sfr-muted");
    expect(loadingCss).toContain(".sf-loading-tip");
    expect(loadingCss).toContain(".sf-loading-tip-label");
    expect(loadingCss).toContain(".sf-loading-inline-tip");
    expect(loadingCss).toMatch(/\.sf-loading\[data-sf-loading="block"\]/);
    expect(loadingCss).toMatch(/\.sf-loading\[data-sf-loading="inline"\]/);
    expect(loadingCss).toMatch(/\.sf-loading\[data-sf-loading="compact"\]/);
    // block label uses the title role (18/24 standard) + 600; inline + compact label uses body role + 500
    expect(loadingCss).toMatch(
      /\.sf-loading-label\s*\{[^}]*font-size:\s*var\(--sf-font-title,\s*18px\)[^}]*line-height:\s*var\(--sf-leading-title,\s*24px\)[^}]*font-weight:\s*600/s,
    );
    expect(loadingCss).toMatch(
      /\.sf-loading\[data-sf-loading="inline"\] \.sf-loading-label,\s*\.sf-loading\[data-sf-loading="compact"\] \.sf-loading-label\s*\{[^}]*font-size:\s*var\(--sf-font-body,\s*15px\)[^}]*line-height:\s*var\(--sf-leading-body,\s*22px\)[^}]*font-weight:\s*500/s,
    );
  });

  it("所有 font-size 声明走字号角色变量且回退值 >= 15px；无裸 px 字号或 font 简写", () => {
    const declarations = [...loadingCss.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1]!.trim());
    expect(declarations.length).toBeGreaterThanOrEqual(6);
    for (const value of declarations) {
      const parsed = value.match(/^var\(--sf-font-(meta|body|title|heading),\s*(\d+)px\)$/);
      expect(parsed, value).not.toBeNull();
      expect(Number(parsed![2])).toBeGreaterThanOrEqual(15);
    }
    // Every fallback matches the standard (15) typography tier table.
    const fallbacks: Record<string, number> = { meta: 15, body: 15, title: 18, heading: 22 };
    for (const match of loadingCss.matchAll(/var\(--sf-font-(meta|body|title|heading),\s*(\d+)px\)/g)) {
      expect(Number(match[2]), match[0]).toBe(fallbacks[match[1]!]);
    }
    expect(loadingCss).not.toMatch(/\bfont:\s/);
    expect(loadingCss).not.toMatch(/font-size:\s*\d+(?:\.\d+)?px/);
  });

  it("交互控件内的加载根与 label 继承控件前景色，规则位于默认 --sf-load-ink 规则之后且覆盖通用 button", () => {
    const controls = [
      "button",
      '[role="button"]',
      '[role="tab"]',
      '[role="menuitem"]',
      '[role="switch"]',
      "a",
      "summary",
      ".sf-btn",
      ".sf-btn-primary",
      ".pf-primary",
      ".pf-quiet",
      ".sf-switch",
    ];
    const scope = `:is(${controls.join(", ")})`;
    const rootRule = `${scope} .sf-loading`;
    const labelRule = `${scope} .sf-loading .sf-loading-label`;
    const block = `${rootRule},\n${labelRule} {\n  color: inherit;\n}`;
    expect(loadingCss).toContain(block);
    const blockIndex = loadingCss.indexOf(block);
    // Appended after the default color rules (and the declarations inside them).
    expect(blockIndex).toBeGreaterThan(loadingCss.indexOf(".sf-loading {\n"));
    expect(blockIndex).toBeGreaterThan(loadingCss.indexOf("color: var(--sf-load-ink);"));
    expect(blockIndex).toBeGreaterThan(loadingCss.indexOf(".sf-loading-label {"));
    // Scoped to descendants of controls: bare loaders outside buttons keep --sf-load-ink.
    expect(loadingCss).not.toMatch(/(^|\n)\.sf-loading\s*\{\s*color:\s*inherit/s);
    expect(loadingCss).not.toMatch(/(^|\n)\.sf-loading-label\s*\{\s*color:\s*inherit/s);
  });

  it("ensureLoadingStyles 只注入一次且幂等；无 head 的文档安全跳过", () => {
    ensureLoadingStyles();
    ensureLoadingStyles(document);
    ensureLoadingStyles(document);
    const styles = document.head.querySelectorAll(`style[${LOADING_STYLES_ATTR}]`);
    expect(styles).toHaveLength(1);
    expect(styles[0]!.getAttribute(LOADING_STYLES_ATTR)).toBe("v1");
    expect(styles[0]!.textContent).toBe(loadingCss);
    // A fresh ensure after removal re-injects (no sticky module flag).
    styles[0]!.remove();
    ensureLoadingStyles(document);
    expect(document.head.querySelectorAll(`style[${LOADING_STYLES_ATTR}]`)).toHaveLength(1);
    expect(() => ensureLoadingStyles({ head: null } as unknown as Document)).not.toThrow();
  });
});

describe("R-42 SfLoading 渲染与挂载行为", () => {
  it("block 默认渲染 label/status/aria、48px 金鲸、两层水波、光晕、固定 tip；挂载注入样式并只 GET 一次", async () => {
    apiMock.fetchSuperfish.mockResolvedValueOnce(payload(BUILTIN_LOADING_TIPS, false));
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(createElement(SfLoading, { tip: "固定测试提示文案", testId: "loading-block" }));
    });
    const root = view.container.firstElementChild as HTMLElement;
    expect(root.tagName).toBe("DIV");
    expect(root.className).toBe("sf-loading");
    expect(root.getAttribute("role")).toBe("status");
    expect(root.getAttribute("aria-busy")).toBe("true");
    expect(root.getAttribute("aria-live")).toBe("polite");
    expect(root.getAttribute("data-sf-loading")).toBe("block");
    expect(root.getAttribute("data-testid")).toBe("loading-block");
    expect(root.querySelector(".sf-loading-label")?.textContent).toBe("正在加载…");

    const svg = root.querySelector("svg.sf-orca-logo");
    expect(svg).not.toBeNull();
    expect(svg!.getAttribute("width")).toBe("48");
    expect(svg!.getAttribute("height")).toBe("48");
    expect(svg!.getAttribute("aria-hidden")).toBe("true");
    expect(svg!.querySelectorAll('path[fill="#FFC905"]')).toHaveLength(4);

    const stage = root.querySelector(".sf-loading-stage");
    expect(stage).not.toBeNull();
    expect(stage!.getAttribute("aria-hidden")).toBe("true");
    expect(stage!.querySelector(".sf-loading-whale")).not.toBeNull();
    expect(stage!.querySelector(".sf-loading-halo")).not.toBeNull();
    expect(stage!.querySelectorAll(".sf-loading-wave")).toHaveLength(2);

    const tip = root.querySelector(".sf-loading-tip");
    expect(tip).not.toBeNull();
    expect(tip!.querySelector(".sf-loading-tip-label")?.textContent).toBe("小提示");
    expect(tip!.querySelector(".sf-loading-tip-text")?.textContent).toBe("固定测试提示文案");

    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    expect(apiMock.fetchSuperfish.mock.calls[0]![0]).toBe("/loading-tips");
    const style = document.head.querySelector(`style[${LOADING_STYLES_ATTR}]`);
    expect(style).not.toBeNull();
    expect(style!.textContent).toBe(loadingCss);
    view.unmount();
  });

  it("block showTip=false 隐藏 tip；className/style 透传；已加载成功后再次挂载不重复 GET", async () => {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(createElement(SfLoading, {
        showTip: false,
        tip: "不应显示",
        className: "x-extra",
        style: { maxWidth: 300 },
      }));
    });
    const root = view.container.firstElementChild as HTMLElement;
    expect(root.className).toBe("sf-loading x-extra");
    expect(root.style.maxWidth).toBe("300px");
    expect(root.querySelector(".sf-loading-tip")).toBeNull();
    expect(root.querySelector(".sf-loading-label")?.textContent).toBe("正在加载…");
    expect(apiMock.fetchSuperfish).not.toHaveBeenCalled();
    view.unmount();
  });

  it("inline 根元素为 span（内部无 div/p），20px 鲸鱼 + 水波点；默认无 tip，显式 showTip 才显示内联 tip", async () => {
    const inline = render(createElement(SfLoading, { variant: "inline", label: "同步中…", tip: "行内提示文案" }));
    let root = inline.container.firstElementChild as HTMLElement;
    expect(root.tagName).toBe("SPAN");
    expect(root.getAttribute("data-sf-loading")).toBe("inline");
    expect(root.getAttribute("role")).toBe("status");
    expect(root.getAttribute("aria-busy")).toBe("true");
    expect(root.getAttribute("aria-live")).toBe("polite");
    expect(root.querySelector(".sf-loading-label")?.textContent).toBe("同步中…");
    const svg = root.querySelector("svg.sf-orca-logo");
    expect(svg!.getAttribute("width")).toBe("20");
    expect(svg!.getAttribute("height")).toBe("20");
    expect(svg!.getAttribute("aria-hidden")).toBe("true");
    expect(root.querySelector(".sf-loading-inline-dot")).not.toBeNull();
    expect(root.querySelector(".sf-loading-tip")).toBeNull();
    expect(root.querySelector(".sf-loading-inline-tip")).toBeNull();
    expect(root.querySelector("div, p")).toBeNull();
    inline.unmount();

    const withTip = render(createElement(SfLoading, { variant: "inline", label: "同步中…", showTip: true, tip: "行内提示文案" }));
    root = withTip.container.firstElementChild as HTMLElement;
    expect(root.tagName).toBe("SPAN");
    expect(root.querySelector(".sf-loading-inline-tip")?.textContent).toBe("· 行内提示文案");
    expect(root.querySelector("div, p")).toBeNull();
    withTip.unmount();

    expect(apiMock.fetchSuperfish).not.toHaveBeenCalled();
  });

  it("compact 根元素为 span、16px 鲸鱼、15px label，且即使 showTip=true 也不显示 tip", () => {
    const compact = render(createElement(SfLoading, { variant: "compact", label: "保存中…", showTip: true, tip: "绝不显示" }));
    const root = compact.container.firstElementChild as HTMLElement;
    expect(root.tagName).toBe("SPAN");
    expect(root.getAttribute("data-sf-loading")).toBe("compact");
    expect(root.getAttribute("role")).toBe("status");
    expect(root.getAttribute("aria-busy")).toBe("true");
    expect(root.getAttribute("aria-live")).toBe("polite");
    const svg = root.querySelector("svg.sf-orca-logo");
    expect(svg!.getAttribute("width")).toBe("16");
    expect(svg!.getAttribute("height")).toBe("16");
    expect(root.querySelector(".sf-loading-label")?.textContent).toBe("保存中…");
    expect(root.querySelector(".sf-loading-tip")).toBeNull();
    expect(root.querySelector(".sf-loading-inline-tip")).toBeNull();
    expect(root.textContent).not.toContain("绝不显示");
    expect(root.querySelector("div, p")).toBeNull();
    compact.unmount();
  });

  it("未传 tip 时挂载固定一条（rerender 不变）；store 列表更新且旧 tip 不在列表时自动换新", async () => {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(createElement(SfLoading, { label: "处理中…" }));
    });
    const firstTip = view.container.querySelector(".sf-loading-tip-text")?.textContent ?? "";
    expect(BUILTIN_LOADING_TIPS).toContain(firstTip);

    await act(async () => {
      view.rerender(createElement(SfLoading, { label: "仍在处理…" }));
    });
    expect(view.container.querySelector(".sf-loading-tip-text")?.textContent).toBe(firstTip);

    apiMock.fetchSuperfish.mockResolvedValueOnce(saveOk(["全新提示甲", "全新提示乙"]));
    await act(async () => {
      const saved = await saveLoadingTips(["全新提示甲", "全新提示乙"]);
      expect(saved.ok).toBe(true);
    });
    const nextTip = view.container.querySelector(".sf-loading-tip-text")?.textContent ?? "";
    expect(["全新提示甲", "全新提示乙"]).toContain(nextTip);
    expect(nextTip).not.toBe(firstTip);
    view.unmount();
  });
});

describe("R-42 loading tips store 单例", () => {
  it("resetLoadingTips：POST /loading-tips/reset {actor:'owner'}，恢复默认列表并 notify", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLoadingTips(listener);
    apiMock.fetchSuperfish.mockResolvedValueOnce(saveOk(BUILTIN_LOADING_TIPS, "2026-12-29T05:20:00.000Z"));
    const res = await resetLoadingTips();
    expect(res).toEqual(ok({ saved: true, tips: [...BUILTIN_LOADING_TIPS], updatedAt: "2026-12-29T05:20:00.000Z" }));
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    const [path, init] = apiMock.fetchSuperfish.mock.calls[0] as [string, { method: string; body: string }];
    expect(path).toBe("/loading-tips/reset");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({ actor: "owner" });
    expect(getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);
    expect(getLoadingTipsSnapshot()).not.toBe(BUILTIN_LOADING_TIPS);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("ensureLoadingTipsLoaded 失败（FetchResult 失败 / 抛错 / 非法响应）静默保留内置或现有 tips", async () => {
    expect(getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);
    apiMock.fetchSuperfish.mockResolvedValueOnce(err("NETWORK_UNREACHABLE", "无法连接本地服务，请确认 DSH 正在运行"));
    await expect(ensureLoadingTipsLoaded(true)).resolves.toBeUndefined();
    expect(getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);

    apiMock.fetchSuperfish.mockRejectedValueOnce(new Error("boom"));
    await expect(ensureLoadingTipsLoaded(true)).resolves.toBeUndefined();
    expect(getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);

    apiMock.fetchSuperfish.mockResolvedValueOnce(payload([], true));
    await expect(ensureLoadingTipsLoaded(true)).resolves.toBeUndefined();
    expect(getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(3);
  });

  it("ensureLoadingTipsLoaded 成功：GET /loading-tips，清洗后更新稳定快照并 notify；成功后非 force 不再请求", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLoadingTips(listener);
    apiMock.fetchSuperfish.mockResolvedValueOnce(ok<Payload>({
      tips: ["  自定义  提示一 ", "自定义 提示一", "自定义 提示二"],
      defaults: [...BUILTIN_LOADING_TIPS],
      isCustom: true,
      updatedAt: "2026-12-29T05:30:00.000Z",
    }));
    await ensureLoadingTipsLoaded(true);
    const snapshot = getLoadingTipsSnapshot();
    expect(snapshot).toEqual(["自定义 提示一", "自定义 提示二"]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getLoadingTipsSnapshot()).toBe(snapshot);
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    expect(apiMock.fetchSuperfish.mock.calls[0]![0]).toBe("/loading-tips");
    expect(apiMock.fetchSuperfish.mock.calls[0]!.length).toBe(1);

    await ensureLoadingTipsLoaded();
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("并发 ensureLoadingTipsLoaded 去重共享一个 GET", async () => {
    const gate = deferred<FetchOk<Payload>>();
    apiMock.fetchSuperfish.mockReturnValueOnce(gate.promise);
    const p1 = ensureLoadingTipsLoaded(true);
    const p2 = ensureLoadingTipsLoaded(true);
    const p3 = ensureLoadingTipsLoaded();
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    gate.resolve(payload(["并发提示甲", "并发提示乙"], true));
    await Promise.all([p1, p2, p3]);
    expect(getLoadingTipsSnapshot()).toEqual(["并发提示甲", "并发提示乙"]);
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
  });

  it("迟到的 GET 不会覆盖保存后的新列表（generation guard）", async () => {
    const gate = deferred<FetchOk<Payload>>();
    apiMock.fetchSuperfish.mockReturnValueOnce(gate.promise);
    const loading = ensureLoadingTipsLoaded(true);
    apiMock.fetchSuperfish.mockResolvedValueOnce(saveOk(["较新的提示甲", "较新的提示乙"]));
    const saved = await saveLoadingTips(["较新的提示甲", "较新的提示乙"]);
    expect(saved.ok).toBe(true);
    expect(getLoadingTipsSnapshot()).toEqual(["较新的提示甲", "较新的提示乙"]);
    gate.resolve(payload(["旧提示甲", "旧提示乙"], true));
    await loading;
    expect(getLoadingTipsSnapshot()).toEqual(["较新的提示甲", "较新的提示乙"]);
  });

  it("saveLoadingTips 非法输入直接返回业务码、不发请求", async () => {
    const short = await saveLoadingTips(["a"]);
    expect(short).toEqual({ ok: false, code: "TIP_LENGTH", message: "每条提示文案需要 2–20 个字（不计空格）。" });
    const empty = await saveLoadingTips([]);
    expect(empty).toEqual({ ok: false, code: "EMPTY_TIPS", message: "至少保留一条加载提示文案。" });
    const tooMany = await saveLoadingTips(Array.from({ length: 61 }, (_, i) => `提示编号 ${i} 内容`));
    expect(tooMany).toMatchObject({ ok: false, code: "TOO_MANY_TIPS", message: "最多保存 60 条加载提示文案。" });
    expect(apiMock.fetchSuperfish).not.toHaveBeenCalled();
  });

  it("saveLoadingTips 合法输入：POST /loading-tips {tips, actor:'owner'}，成功后更新快照并 notify", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLoadingTips(listener);
    apiMock.fetchSuperfish.mockResolvedValueOnce(saveOk(["保存后的提示甲", "保存后的提示乙"], "2026-12-29T05:40:00.000Z"));
    const res = await saveLoadingTips(["  保存后的提示甲 ", "保存后的提示甲", "保存后的提示乙"]);
    expect(res).toEqual(ok({ saved: true, tips: ["保存后的提示甲", "保存后的提示乙"], updatedAt: "2026-12-29T05:40:00.000Z" }));
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    const [path, init] = apiMock.fetchSuperfish.mock.calls[0] as [string, { method: string; headers: Record<string, string>; body: string }];
    expect(path).toBe("/loading-tips");
    expect(init.method).toBe("POST");
    expect(init.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({
      tips: ["保存后的提示甲", "保存后的提示乙"],
      actor: "owner",
    });
    expect(getLoadingTipsSnapshot()).toEqual(["保存后的提示甲", "保存后的提示乙"]);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("saveLoadingTips 失败原样返回错误 message，且不改动现有 tips", async () => {
    apiMock.fetchSuperfish.mockResolvedValueOnce(err("OWNER_REQUIRED", "仅机主可操作"));
    const failed = await saveLoadingTips(["不会被保存的提示"]);
    expect(failed).toEqual({ ok: false, code: "OWNER_REQUIRED", message: "仅机主可操作" });
    expect(getLoadingTipsSnapshot()).toEqual(["保存后的提示甲", "保存后的提示乙"]);
  });

  it("pickLoadingTip：随机且避开 exclude；仅剩被排除项时兜底返回它", async () => {
    expect(pickLoadingTip(undefined, () => 0)).toBe("保存后的提示甲");
    expect(pickLoadingTip(undefined, () => 0.5)).toBe("保存后的提示乙");
    expect(pickLoadingTip("保存后的提示甲", () => 0)).toBe("保存后的提示乙");
    expect(pickLoadingTip("保存后的提示乙", () => 0)).toBe("保存后的提示甲");
    // rand() === 1 must stay in range (clamped, never undefined).
    expect(pickLoadingTip("保存后的提示乙", () => 1)).toBe("保存后的提示甲");
    // Exception in rand falls back to the first candidate without throwing.
    expect(pickLoadingTip("保存后的提示甲", () => { throw new Error("bad rand"); })).toBe("保存后的提示乙");

    apiMock.fetchSuperfish.mockResolvedValueOnce(saveOk(["唯一提示文案"]));
    const only = await saveLoadingTips(["唯一提示文案"]);
    expect(only.ok).toBe(true);
    expect(pickLoadingTip("唯一提示文案", () => 0)).toBe("唯一提示文案");
    expect(pickLoadingTip("不存在的旧提示", () => 0.999)).toBe("唯一提示文案");
  });

  it("ensureLoadingTipsLoaded 遇 GET 503（LOADING_TIPS_READ_FAILED）保留当前已加载的自定义 tips", async () => {
    vi.resetModules();
    const fresh = await import("../src/client/components/loading-tips.ts");
    apiMock.fetchSuperfish.mockResolvedValueOnce(payload(["已加载提示甲", "已加载提示乙"], true));
    await fresh.ensureLoadingTipsLoaded(true);
    expect(fresh.getLoadingTipsSnapshot()).toEqual(["已加载提示甲", "已加载提示乙"]);

    // Route answers 503 + LOADING_TIPS_READ_FAILED when the setting read fails.
    apiMock.fetchSuperfish.mockResolvedValueOnce(
      err("LOADING_TIPS_READ_FAILED", "暂时无法读取加载提示文案，请稍后重试。"),
    );
    await expect(fresh.ensureLoadingTipsLoaded(true)).resolves.toBeUndefined();
    expect(fresh.getLoadingTipsSnapshot()).toEqual(["已加载提示甲", "已加载提示乙"]);
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(2);
    expect(apiMock.fetchSuperfish.mock.calls[1]![0]).toBe("/loading-tips");
  });
});

describe("R-42 loading tips attempt guard（全新模块实例）", () => {
  it("非 force 首次失败后再次非 force 不再发 GET（调用次数仍为 1）；force=true 可重试并更新", async () => {
    vi.resetModules();
    const fresh = await import("../src/client/components/loading-tips.ts");
    expect(fresh.getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);
    expect(apiMock.fetchSuperfish).not.toHaveBeenCalled();

    // ① 首次非 force 失败：唯一一次 GET，快照保持内置 tips
    apiMock.fetchSuperfish.mockResolvedValueOnce(err("NETWORK_UNREACHABLE", "无法连接本地服务，请确认 DSH 正在运行"));
    await expect(fresh.ensureLoadingTipsLoaded()).resolves.toBeUndefined();
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    expect(apiMock.fetchSuperfish.mock.calls[0]![0]).toBe("/loading-tips");
    expect(fresh.getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);

    // ② 再次非 force（模拟其它 <SfLoading> 挂载）：记住已尝试，不再请求
    await expect(fresh.ensureLoadingTipsLoaded()).resolves.toBeUndefined();
    await expect(fresh.ensureLoadingTipsLoaded(false)).resolves.toBeUndefined();
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    expect(fresh.getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);

    // ③ force=true 显式重试：再次请求并成功更新
    apiMock.fetchSuperfish.mockResolvedValueOnce(ok<Payload>({
      tips: ["重试后的提示甲", "重试后的提示乙"],
      defaults: [...BUILTIN_LOADING_TIPS],
      isCustom: true,
      updatedAt: "2026-12-29T06:35:00.000Z",
    }));
    await expect(fresh.ensureLoadingTipsLoaded(true)).resolves.toBeUndefined();
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(2);
    expect(fresh.getLoadingTipsSnapshot()).toEqual(["重试后的提示甲", "重试后的提示乙"]);

    // 成功后非 force 同样直接返回
    await expect(fresh.ensureLoadingTipsLoaded()).resolves.toBeUndefined();
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(2);
  });

  it("抛错与非法 payload 也计入已尝试；force 重试失败后仍保留当前 tips 且不再自动请求", async () => {
    vi.resetModules();
    const fresh = await import("../src/client/components/loading-tips.ts");

    apiMock.fetchSuperfish.mockRejectedValueOnce(new Error("boom"));
    await expect(fresh.ensureLoadingTipsLoaded()).resolves.toBeUndefined();
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    expect(fresh.getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);

    await expect(fresh.ensureLoadingTipsLoaded()).resolves.toBeUndefined();
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);

    // force=true 重试拿到非法 payload（空 tips）→ 保留当前 tips，attempted 仍为 true
    apiMock.fetchSuperfish.mockResolvedValueOnce(payload([], true));
    await expect(fresh.ensureLoadingTipsLoaded(true)).resolves.toBeUndefined();
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(2);
    expect(fresh.getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);

    await expect(fresh.ensureLoadingTipsLoaded()).resolves.toBeUndefined();
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(2);
    expect(fresh.getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);
  });
});
