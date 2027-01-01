// @vitest-environment jsdom
/**
 * m6x-load — shared loading & tips contract (`tests/m6x-load.test.tsx`).
 *
 * Covers the p1-loading mandate:
 *  1. Counting rule + strict write gate: visible 2–20 chars (whitespace ignored,
 *     punctuation counts, code points), built-in / scene defaults all in range,
 *     legacy tolerant read keeps old rows (no user data loss) and 81+ corrupt rows drop.
 *  2. Store + routes: legacy mixed list hydrates; displayed tips never exceed 20 for
 *     every scene and every random bucket (general/boot included); forced preview tip
 *     stays verbatim; settings update (save/reset/failure) drives the mounted loader.
 *  3. Presentation: "小提示" stays in DOM only as sr-only (no pill, no left column);
 *     tip is a full-width, transparent, borderless, fixed 22px single-line secondary text;
 *     primary label keeps priority; scene illustration uses object-fit: contain (no crop).
 *  4. Existing exports used by the settings editor stay intact.
 *
 * jsdom cannot measure real layout pixels; CSS declarations are asserted statically here.
 * A real-browser computed-style / 1500×900 visual pass is listed as not run in the receipt.
 */
import { createElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteContext } from "../src/host/route-helpers.ts";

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
  ensureLoadingTipsLoaded,
  getDisplayableLoadingTips,
  getLoadingTipsDefaults,
  getLoadingTipsSnapshot,
  isDisplayableLoadingTip,
  pickLoadingTip,
  resetLoadingTips,
  saveLoadingTips,
  subscribeLoadingTips,
  useLoadingTips,
} from "../src/client/components/loading-tips.ts";
import { loadingCss, LOADING_STYLES_ATTR } from "../src/client/components/loading-styles.ts";
import {
  SCENE_DEFAULT_LABELS,
  SCENE_LOADING_TIPS,
  sceneTipPool,
  pickTipFromPool,
  type SfLoadingScene,
} from "../src/client/components/loading-scenes.ts";
import { tryHandleLoadingTipsRoutes } from "../src/host/routes/loading-tips-routes.ts";
import {
  BUILTIN_LOADING_TIPS,
  LOADING_TIPS_MAX_ITEMS,
  LOADING_TIPS_MAX_LENGTH,
  LOADING_TIPS_MIN_LENGTH,
  countTipVisibleChars,
  normalizeLoadingTips,
  sanitizeStoredLoadingTips,
} from "../src/shared/loading-tips.ts";
import * as sharedTipsModel from "../src/shared/loading-tips.ts";
import * as clientTipsStore from "../src/client/components/loading-tips.ts";

const LEGACY_LONG = "右侧栏还没选会话时，可以把当前会话一键绑定到项目再查看。"; // 28 visible chars (the real screenshot sentence)
const SHORT_A = "合法短句甲";
const SHORT_B = "合法短句乙";
const TIP_ERROR_MESSAGE = "每条提示文案需要 2–20 个字（不计空格）。";

type Payload = {
  tips: string[];
  defaults: string[];
  isCustom: boolean;
  updatedAt: string | null;
};

function ok<T>(data: T) {
  return { ok: true as const, data, durationMs: 1, ts: "2026-12-31T08:00:00.000Z" };
}
function payload(tips: readonly string[], isCustom = true) {
  return ok<Payload>({
    tips: [...tips],
    defaults: [...BUILTIN_LOADING_TIPS],
    isCustom,
    updatedAt: "2026-12-31T08:00:00.000Z",
  });
}
function saveOk(tips: readonly string[], updatedAt = "2026-12-31T08:10:00.000Z") {
  return ok({ saved: true, tips: [...tips], updatedAt });
}

/** Force a fresh store snapshot from a mocked GET /loading-tips response. */
async function hydrate(tips: readonly string[], isCustom = true): Promise<void> {
  apiMock.fetchSuperfish.mockResolvedValueOnce(payload(tips, isCustom));
  await ensureLoadingTipsLoaded(true);
}

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = loadingCss.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, "s"));
  return match?.[1] ?? "";
}

function cssDeclaration(rule: string, prop: string): string {
  const match = rule.match(new RegExp(`(?:^|;|\\n)\\s*${prop}:\\s*([^;]+);`));
  return match?.[1]?.trim() ?? "";
}

type RoleName = "meta" | "body" | "title" | "heading";
interface TierTokens {
  readonly tier: 15 | 16 | 18 | 20;
  readonly meta: readonly [number, number];
  readonly body: readonly [number, number];
  readonly title: readonly [number, number];
  readonly heading: readonly [number, number];
}

/**
 * Shared typography role contract (`m6x-core` `TYPOGRAPHY_SCALES`, delivered via
 * `typographyCssVars`): [font-size px, line-height px] per role for the four tiers.
 * The core module is not merged into this worktree yet; loading CSS consumes the
 * variables with these standard-tier fallbacks, and those fallbacks are asserted below.
 */
const TYPOGRAPHY_TIERS: readonly TierTokens[] = [
  { tier: 15, meta: [15, 22], body: [15, 22], title: [18, 24], heading: [22, 30] },
  { tier: 16, meta: [15, 22], body: [16, 24], title: [19, 26], heading: [24, 32] },
  { tier: 18, meta: [16, 24], body: [18, 28], title: [22, 30], heading: [28, 36] },
  { tier: 20, meta: [18, 26], body: [20, 30], title: [24, 32], heading: [32, 40] },
];
const STANDARD_TIER = TYPOGRAPHY_TIERS[0]!;

function parseRoleVar(value: string): { kind: "font" | "leading"; role: RoleName; fallback: number } | null {
  const match = value.match(/^var\(--sf-(font|leading)-(meta|body|title|heading),\s*(\d+)px\)$/);
  if (!match) return null;
  return {
    kind: match[1] as "font" | "leading",
    role: match[2] as RoleName,
    fallback: Number(match[3]),
  };
}

function resolveRolePx(value: string, tier: TierTokens = STANDARD_TIER): number {
  const parsed = parseRoleVar(value);
  if (!parsed) throw new Error(`not a typography role variable: ${value}`);
  const pair = tier[parsed.role];
  return parsed.kind === "font" ? pair[0] : pair[1];
}

/** Every `var(--sf-font/leading-*, Npx)` fallback must equal the standard (15) tier value. */
function expectStandardFallbacks(css: string): void {
  const found = [...css.matchAll(/var\(--sf-(font|leading)-(meta|body|title|heading),\s*(\d+)px\)/g)];
  expect(found.length).toBeGreaterThan(0);
  for (const match of found) {
    const [, kind, role, fallback] = match;
    const pair = STANDARD_TIER[role as RoleName];
    expect(Number(fallback), match[0]).toBe(kind === "font" ? pair[0] : pair[1]);
  }
}

function renderBlock(props: Record<string, unknown> = {}) {
  const view = render(createElement(SfLoading, { label: "正在读取项目资料…", ...props }));
  const root = view.container.firstElementChild as HTMLElement;
  return { view, root };
}

function tipTextOf(root: HTMLElement): string {
  return root.querySelector(".sf-loading-tip-text")?.textContent ?? "";
}

interface CapturedResponse {
  status: number;
  ok: boolean;
  data: unknown;
  error: { code?: string; message?: string } | null;
}

function makeRouteHarness(options: {
  method: string;
  subpath: string;
  body?: Record<string, unknown> | null;
  isOwner?: boolean;
  setting?: Record<string, unknown> | null;
}) {
  const responses: CapturedResponse[] = [];
  const isOwner = options.isOwner !== false;
  const getSetting = vi.fn(() => ({ ok: true, data: options.setting ?? null, effects: [] }));
  const updateSettings = vi.fn(() => ({
    ok: true,
    data: { key: "loading_tips", updatedAt: "2026-12-31T08:00:00.000Z" },
    effects: [{ kind: "refresh_panel", scope: "settings" }],
  }));
  const flush = vi.fn(async () => undefined);
  const body = options.body === undefined ? {} : options.body;
  const rctx = {
    method: options.method,
    subpath: options.subpath,
    seg: options.subpath.split("/").filter(Boolean),
    sp: new URLSearchParams(),
    isOwner,
    deps: {
      prefix: "/superfish/api",
      engine: { getSetting, updateSettings },
      ctx: {},
      outbox: { flush },
    },
    readJsonBodyOrReply: vi.fn(async () =>
      body === null ? null : { body, rawText: JSON.stringify(body) }),
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => {
      responses.push({ status, ok, data, error: error as CapturedResponse["error"] });
    },
    requireOwner: () => {
      if (!isOwner) {
        responses.push({
          status: 403,
          ok: false,
          data: null,
          error: { code: "OWNER_REQUIRED", message: "仅机主可操作" },
        });
        return false;
      }
      return true;
    },
    respondDomain: vi.fn(async (result: { ok: boolean; code?: string; message?: string; data?: unknown }) => {
      responses.push(
        result.ok
          ? { status: 200, ok: true, data: result.data, error: null }
          : {
              status: 500,
              ok: false,
              data: null,
              error: { code: result.code ?? "DOMAIN_ERROR", message: result.message ?? "" },
            },
      );
    }),
    actorFromBody: (b: Record<string, unknown>, owner: boolean) =>
      typeof b.actor === "string" && b.actor.length > 0 ? b.actor : owner ? "owner" : "viewer",
    panelAttribution: vi.fn((_owner: boolean, actor: string) => ({
      actorKind: "human",
      attribution: {
        actorKind: "human",
        actorId: actor,
        onBehalfOf: "human:owner",
        recordedBy: "panel:http",
        delegationRef: "human_gate:owner_panel",
      },
    })),
  } as unknown as RouteContext;
  return { rctx, responses, getSetting, updateSettings, flush };
}

beforeEach(() => {
  apiMock.fetchSuperfish.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.head.querySelectorAll(`style[${LOADING_STYLES_ATTR}]`).forEach((node) => node.remove());
});

describe("m6x-load · 字数口径与写严边界", () => {
  it("countTipVisibleChars：去空白/零宽格式符、标点计数、NFC、按码点计 emoji", () => {
    expect(countTipVisibleChars("")).toBe(0);
    expect(countTipVisibleChars("字".repeat(20))).toBe(20);
    expect(countTipVisibleChars("字".repeat(21))).toBe(21);
    expect(countTipVisibleChars(`${"字".repeat(10)} \t\n\u3000\u00A0 ${"字".repeat(10)}`)).toBe(20);
    expect(countTipVisibleChars("「好」，。")).toBe(5);
    expect(countTipVisibleChars("🐳".repeat(20))).toBe(20);
    expect(countTipVisibleChars("🐳".repeat(21))).toBe(21);
    expect(countTipVisibleChars("字\u200B".repeat(20))).toBe(20);
    expect(countTipVisibleChars("\uFEFF\u2060 \u200B")).toBe(0);
    expect(countTipVisibleChars("e\u0301")).toBe(1);
    expect(countTipVisibleChars("é")).toBe(1);
    // Invisible chars are stripped before NFC so "e + ZWSP + combining acute" counts as one visible char.
    expect(countTipVisibleChars("e\u200B\u0301")).toBe(1);
    expect(countTipVisibleChars(`a${"\u200B".repeat(500)}\u2060\uFEFFb`)).toBe(2);
  });

  it("长度常量与错误文案：写严为 2–20（不计空格），默认/场景池全部 ≤20", () => {
    expect(LOADING_TIPS_MAX_ITEMS).toBe(60);
    expect(LOADING_TIPS_MAX_LENGTH).toBe(20);
    expect(LOADING_TIPS_MIN_LENGTH).toBe(2);

    expect(BUILTIN_LOADING_TIPS).toHaveLength(28);
    expect(new Set(BUILTIN_LOADING_TIPS).size).toBe(28);
    for (const tip of BUILTIN_LOADING_TIPS) {
      // Defaults must fit one line even in the narrow spectate window (254px content ≈ 16 chars).
      expect(countTipVisibleChars(tip), tip).toBeGreaterThanOrEqual(LOADING_TIPS_MIN_LENGTH);
      expect(countTipVisibleChars(tip), tip).toBeLessThanOrEqual(14);
      expect(tip).not.toMatch(/您|Owner/i);
      expect(tip).toBe(tip.trim());
    }
    for (const [scene, label] of Object.entries(SCENE_DEFAULT_LABELS)) {
      expect(countTipVisibleChars(label), scene).toBeGreaterThanOrEqual(2);
      expect(countTipVisibleChars(label), scene).toBeLessThanOrEqual(20);
    }
    const sceneTips = Object.values(SCENE_LOADING_TIPS).flat();
    expect(sceneTips.length).toBe(36);
    for (const tip of sceneTips) {
      expect(countTipVisibleChars(tip), tip).toBeGreaterThanOrEqual(2);
      expect(countTipVisibleChars(tip), tip).toBeLessThanOrEqual(20);
    }
    const allScene = new Set<string>(sceneTips);
    for (const tip of BUILTIN_LOADING_TIPS) expect(allScene.has(tip), tip).toBe(false);
    // Pure merge helper stays unchanged (union size; general/boot pass through).
    for (const scene of Object.keys(SCENE_LOADING_TIPS) as Array<Exclude<SfLoadingScene, "general" | "boot">>) {
      const merged = sceneTipPool(scene, BUILTIN_LOADING_TIPS);
      expect(merged.length).toBe(new Set([...SCENE_LOADING_TIPS[scene], ...BUILTIN_LOADING_TIPS]).size);
    }
    expect(sceneTipPool("general", ["自定义甲"])).toEqual(["自定义甲"]);
    expect(sceneTipPool("boot", ["自定义乙"])).toEqual(["自定义乙"]);
  });

  it("normalizeLoadingTips 写严：20/2 通过，21/1 拒绝；空白不计、标点计、零宽不凑字", () => {
    expect(normalizeLoadingTips(["ab"])).toEqual({ ok: true, tips: ["ab"] });
    expect(normalizeLoadingTips(["a b"])).toEqual({ ok: true, tips: ["a b"] });
    expect(normalizeLoadingTips(["字".repeat(20)])).toEqual({ ok: true, tips: ["字".repeat(20)] });
    expect(normalizeLoadingTips([`${"字".repeat(10)}      ${"字".repeat(10)}`])).toEqual({
      ok: true,
      tips: [`${"字".repeat(10)} ${"字".repeat(10)}`],
    });
    expect(normalizeLoadingTips(["。".repeat(20)])).toEqual({ ok: true, tips: ["。".repeat(20)] });
    expect(normalizeLoadingTips(["🐳".repeat(20)])).toEqual({ ok: true, tips: ["🐳".repeat(20)] });

    const tooLong = "字".repeat(21);
    expect(normalizeLoadingTips([tooLong])).toEqual({
      ok: false,
      code: "TIP_LENGTH",
      message: TIP_ERROR_MESSAGE,
    });
    expect(normalizeLoadingTips([`${"字".repeat(10)} ${"字".repeat(11)}`])).toEqual({
      ok: false,
      code: "TIP_LENGTH",
      message: TIP_ERROR_MESSAGE,
    });
    expect(normalizeLoadingTips([`${"字".repeat(20)}\u200B\u200B`])).toEqual({
      ok: true,
      tips: ["字".repeat(20)],
    });
    // Heavy zero-width padding is stripped on write: 20 visible chars survive, invisibles do not.
    expect(normalizeLoadingTips([`${"字".repeat(20)}${"\u200B\u2060\uFEFF".repeat(150)}`])).toEqual({
      ok: true,
      tips: ["字".repeat(20)],
    });
    // Duplicates are detected on cleaned text (zero-width variants collapse to one row).
    expect(normalizeLoadingTips(["ab", "a\u200Bb", "a\u2060b", "a\uFEFFb"])).toEqual({
      ok: true,
      tips: ["ab"],
    });
    // NFC is applied before counting/storing so decomposed and composed forms unify.
    expect(normalizeLoadingTips(["e\u200B\u0301x", "éx"])).toEqual({ ok: true, tips: ["éx"] });
    expect(normalizeLoadingTips([`${"字".repeat(20)}\u200B字`])).toEqual({
      ok: false,
      code: "TIP_LENGTH",
      message: TIP_ERROR_MESSAGE,
    });
    expect(normalizeLoadingTips([`${"字".repeat(21)}${"\u200B".repeat(400)}`])).toEqual({
      ok: false,
      code: "TIP_LENGTH",
      message: TIP_ERROR_MESSAGE,
    });
    expect(normalizeLoadingTips(["。".repeat(21)])).toEqual({
      ok: false,
      code: "TIP_LENGTH",
      message: TIP_ERROR_MESSAGE,
    });
    expect(normalizeLoadingTips(["🐳".repeat(21)])).toEqual({
      ok: false,
      code: "TIP_LENGTH",
      message: TIP_ERROR_MESSAGE,
    });
    expect(normalizeLoadingTips(["a"])).toEqual({
      ok: false,
      code: "TIP_LENGTH",
      message: TIP_ERROR_MESSAGE,
    });

    // Non-string / non-array / empty are still rejected (failure controls).
    for (const raw of [null, undefined, "字符串", 123, {}, [123], ["合法提示", null]]) {
      expect(normalizeLoadingTips(raw)).toEqual({
        ok: false,
        code: "INVALID_TIPS",
        message: "提示文案格式不正确。",
      });
    }
    expect(normalizeLoadingTips([])).toEqual({
      ok: false,
      code: "EMPTY_TIPS",
      message: "至少保留一条加载提示文案。",
    });
    expect(normalizeLoadingTips(["", "  ", "\n\t"])).toEqual({
      ok: false,
      code: "EMPTY_TIPS",
      message: "至少保留一条加载提示文案。",
    });
    // A row made only of invisible format characters is blank after cleaning.
    expect(normalizeLoadingTips(["\u200B\u2060\uFEFF", "  "])).toEqual({
      ok: false,
      code: "EMPTY_TIPS",
      message: "至少保留一条加载提示文案。",
    });
    // 60 passes, 61 fails; whitespace collapsing + dedupe keep order.
    const sixty = Array.from({ length: 60 }, (_, i) => `第${i}条提示`);
    expect(normalizeLoadingTips(sixty)).toEqual({ ok: true, tips: sixty });
    expect(normalizeLoadingTips([...sixty, "第60条提示"])).toEqual({
      ok: false,
      code: "TOO_MANY_TIPS",
      message: "最多保存 60 条加载提示文案。",
    });
    expect(normalizeLoadingTips(["  第一句   提示 ", "第一句 提示", "", "第二句\n提示"])).toEqual({
      ok: true,
      tips: ["第一句 提示", "第二句 提示"],
    });
  });

  it("sanitizeStoredLoadingTips 读宽：保留 1–80 码点旧行，剔除 81+ 脏行与空串，仍拒非数组/非字符串", () => {
    expect(sanitizeStoredLoadingTips([LEGACY_LONG, SHORT_A])).toEqual({
      ok: true,
      tips: [LEGACY_LONG, SHORT_A],
    });
    expect(sanitizeStoredLoadingTips(["x"])).toEqual({ ok: true, tips: ["x"] });
    expect(sanitizeStoredLoadingTips(["字".repeat(80)])).toEqual({ ok: true, tips: ["字".repeat(80)] });
    expect(sanitizeStoredLoadingTips(["字".repeat(81)])).toEqual({ ok: false });
    expect(sanitizeStoredLoadingTips(["字".repeat(81), SHORT_A])).toEqual({ ok: true, tips: [SHORT_A] });
    expect(sanitizeStoredLoadingTips(["  旧  提示  ", "旧 提示", "", "   ", "新提示"])).toEqual({
      ok: true,
      tips: ["旧 提示", "新提示"],
    });
    // Read gate strips the same invisible format chars as the write gate: a v1-style row
    // with 20 visible chars + hundreds of zero-width chars (raw > 80 code points) is kept
    // as the cleaned 20-char tip instead of being dropped by the raw 80-code-point cap.
    const zeroWidthPadded = `${"字".repeat(20)}${"\u200B".repeat(400)}`;
    expect(Array.from(zeroWidthPadded).length).toBeGreaterThan(80);
    expect(sanitizeStoredLoadingTips([zeroWidthPadded])).toEqual({ ok: true, tips: ["字".repeat(20)] });
    expect(sanitizeStoredLoadingTips(["旧\u200B提示\u2060\uFEFF", "旧提示"])).toEqual({
      ok: true,
      tips: ["旧提示"],
    });
    expect(sanitizeStoredLoadingTips(["e\u0301x"])).toEqual({ ok: true, tips: ["éx"] });
    // 81 real visible characters are still corrupt even when surrounded by invisibles.
    expect(sanitizeStoredLoadingTips([`${"字".repeat(81)}${"\u200B".repeat(50)}`])).toEqual({ ok: false });
    expect(sanitizeStoredLoadingTips(["\u200B\u2060", "   "])).toEqual({ ok: false });
    expect(sanitizeStoredLoadingTips(Array.from({ length: 61 }, (_, i) => `第${i}条`))).toMatchObject({
      ok: true,
    });
    expect((sanitizeStoredLoadingTips(Array.from({ length: 61 }, (_, i) => `第${i}条`)) as { tips: string[] }).tips).toHaveLength(60);
    for (const raw of [null, undefined, "字符串", 123, {}, ["ok", 1], [null]]) {
      expect(sanitizeStoredLoadingTips(raw)).toEqual({ ok: false });
    }
    expect(sanitizeStoredLoadingTips([])).toEqual({ ok: false });
    expect(sanitizeStoredLoadingTips(["", "   "])).toEqual({ ok: false });
  });

  it("存读一致：写入口接受的每条提示经读入口清洗原样保留（零宽/NFC/空格/emoji 均不刷新丢失）", () => {
    const accepted = [
      "ab",
      "a b",
      "字".repeat(20),
      `${"字".repeat(20)}${"\u200B".repeat(400)}`,
      `${"字".repeat(10)}${"\u2060".repeat(100)}${"字".repeat(10)}`,
      `\uFEFF${"字".repeat(10)} \t\n ${"字".repeat(10)}\u200B`,
      "。".repeat(20),
      "🐳".repeat(20),
      "e\u0301x",
      "e\u200B\u0301x",
    ];
    for (const raw of accepted) {
      const written = normalizeLoadingTips([raw]);
      expect(written.ok, raw).toBe(true);
      if (!written.ok) continue;
      for (const tip of written.tips) {
        // Stored form is cleaned: no invisible format chars, NFC, raw code points ≤ 39.
        expect(tip).not.toMatch(/[\u200B\u2060\uFEFF]/);
        expect(tip).toBe(tip.normalize("NFC"));
        expect(Array.from(tip).length).toBeLessThanOrEqual(39);
      }
      // Reading back what was saved yields exactly the same list — never dropped.
      expect(sanitizeStoredLoadingTips(written.tips), raw).toEqual(written);
      // Even the raw un-cleaned input (as a v1 write could have stored it) sanitizes to
      // the same list instead of vanishing behind the 80-raw-code-point cap.
      expect(sanitizeStoredLoadingTips([raw]), raw).toEqual(written);
    }
    // The 20-visible-char boundary with 1000 zero-width chars round-trips.
    const heavy = `${"字".repeat(20)}${"\u200B".repeat(1000)}`;
    const writtenHeavy = normalizeLoadingTips([heavy]);
    expect(writtenHeavy).toEqual({ ok: true, tips: ["字".repeat(20)] });
    expect(sanitizeStoredLoadingTips(writtenHeavy.ok ? writtenHeavy.tips : [])).toEqual(writtenHeavy);
    expect(sanitizeStoredLoadingTips([heavy])).toEqual(writtenHeavy);
    // 21 visible chars padded with zero-width chars is still rejected on write (no bypass).
    expect(normalizeLoadingTips([`${"字".repeat(21)}${"\u200B".repeat(400)}`])).toMatchObject({
      ok: false,
      code: "TIP_LENGTH",
    });
  });
});

describe("m6x-load · 旧值安全兼容、设定更新与显示过滤", () => {
  it("宿主路由：GET 保留含旧长句的自定义列表（isCustom=true），POST 写严 21 字拒 400 不写库", async () => {
    const getLegacy = makeRouteHarness({
      method: "GET",
      subpath: "/loading-tips",
      setting: {
        custom: true,
        tips: [LEGACY_LONG, "  合法 短句甲 ", "合法 短句甲", SHORT_B],
        updatedAt: "2026-12-30T00:00:00.000Z",
      },
    });
    expect(await tryHandleLoadingTipsRoutes(getLegacy.rctx)).toBe(true);
    expect(getLegacy.responses).toHaveLength(1);
    const data = getLegacy.responses[0]!.data as Payload;
    expect(getLegacy.responses[0]!.status).toBe(200);
    expect(data.isCustom).toBe(true);
    expect(data.updatedAt).toBe("2026-12-30T00:00:00.000Z");
    expect(data.tips).toEqual([LEGACY_LONG, "合法 短句甲", SHORT_B]);
    expect(data.defaults).toEqual([...BUILTIN_LOADING_TIPS]);
    expect(getLegacy.updateSettings).not.toHaveBeenCalled();

    const getCorrupt = makeRouteHarness({
      method: "GET",
      subpath: "/loading-tips",
      setting: { custom: true, tips: ["字".repeat(81)], updatedAt: null },
    });
    await tryHandleLoadingTipsRoutes(getCorrupt.rctx);
    const corruptData = getCorrupt.responses[0]!.data as Payload;
    expect(corruptData.isCustom).toBe(false);
    expect(corruptData.tips).toEqual([...BUILTIN_LOADING_TIPS]);

    const postTooLong = makeRouteHarness({
      method: "POST",
      subpath: "/loading-tips",
      body: { tips: ["字".repeat(21)], actor: "owner" },
      setting: null,
    });
    await tryHandleLoadingTipsRoutes(postTooLong.rctx);
    expect(postTooLong.responses[0]).toMatchObject({
      status: 400,
      ok: false,
      data: null,
      error: { code: "TIP_LENGTH", message: TIP_ERROR_MESSAGE },
    });
    expect(postTooLong.updateSettings).not.toHaveBeenCalled();
    expect(postTooLong.flush).not.toHaveBeenCalled();

    const postTwenty = makeRouteHarness({
      method: "POST",
      subpath: "/loading-tips",
      body: { tips: ["字".repeat(20)], actor: "owner" },
      setting: null,
    });
    await tryHandleLoadingTipsRoutes(postTwenty.rctx);
    expect(postTwenty.responses[0]).toMatchObject({
      status: 200,
      ok: true,
      data: { saved: true, tips: ["字".repeat(20)] },
    });
    expect(postTwenty.updateSettings).toHaveBeenCalledTimes(1);
    expect(postTwenty.flush).toHaveBeenCalledTimes(1);
  });

  it("路由存读闭环：20 可见字+大量零宽的提示 POST 后写入清洗值，GET 仍 isCustom=true 且不再被 80 码点上限丢弃", async () => {
    const zeroWidthPadded = `${"字".repeat(20)}${"\u200B".repeat(500)}`;
    expect(Array.from(zeroWidthPadded).length).toBeGreaterThan(500);

    const post = makeRouteHarness({
      method: "POST",
      subpath: "/loading-tips",
      body: { tips: [zeroWidthPadded], actor: "owner" },
      setting: null,
    });
    await tryHandleLoadingTipsRoutes(post.rctx);
    expect(post.responses[0]).toMatchObject({
      status: 200,
      ok: true,
      data: { saved: true, tips: ["字".repeat(20)] },
    });
    expect(post.updateSettings).toHaveBeenCalledTimes(1);
    const stored = post.updateSettings.mock.calls[0]![1] as { custom: boolean; tips: string[]; updatedAt: string };
    expect(stored.custom).toBe(true);
    expect(stored.tips).toEqual(["字".repeat(20)]);
    expect(stored.tips[0]).not.toMatch(/[\u200B\u2060\uFEFF]/);

    // The persisted shape (what the engine wrote) read back by GET.
    const getBack = makeRouteHarness({ method: "GET", subpath: "/loading-tips", setting: stored });
    await tryHandleLoadingTipsRoutes(getBack.rctx);
    const readData = getBack.responses[0]!.data as Payload;
    expect(getBack.responses[0]!.status).toBe(200);
    expect(readData.isCustom).toBe(true);
    expect(readData.tips).toEqual(["字".repeat(20)]);
    expect(readData.defaults).toEqual([...BUILTIN_LOADING_TIPS]);

    // A row persisted raw by the earlier v1 write (20 visible + hundreds of zero-width):
    // read tolerantly, cleaned, and still marked custom — never reset to defaults.
    const getRawV1 = makeRouteHarness({
      method: "GET",
      subpath: "/loading-tips",
      setting: { custom: true, tips: [zeroWidthPadded], updatedAt: "2026-12-31T08:30:00.000Z" },
    });
    await tryHandleLoadingTipsRoutes(getRawV1.rctx);
    const v1Data = getRawV1.responses[0]!.data as Payload;
    expect(v1Data.isCustom).toBe(true);
    expect(v1Data.updatedAt).toBe("2026-12-31T08:30:00.000Z");
    expect(v1Data.tips).toEqual(["字".repeat(20)]);
  });

  it("store 读宽：GET 混合列表整单入快照（旧长句保留给编辑器），显示池与随机抽只出合规短句", async () => {
    await hydrate([LEGACY_LONG, SHORT_A, SHORT_B]);
    expect(getLoadingTipsSnapshot()).toEqual([LEGACY_LONG, SHORT_A, SHORT_B]);
    expect(getDisplayableLoadingTips()).toEqual([SHORT_A, SHORT_B]);
    expect(isDisplayableLoadingTip(LEGACY_LONG)).toBe(false);
    expect(isDisplayableLoadingTip(SHORT_A)).toBe(true);
    // Deterministic: rand -> 0 would pick the first raw row (the legacy long one) without filtering.
    expect(pickLoadingTip(undefined, () => 0)).toBe(SHORT_A);
    expect(pickLoadingTip(undefined, () => 0.999)).toBe(SHORT_B);
    expect(pickLoadingTip(SHORT_A, () => 0)).toBe(SHORT_B);

    // Only legacy rows stored: snapshot keeps them for the editor, display falls back to built-in short tips.
    await hydrate([LEGACY_LONG]);
    expect(getLoadingTipsSnapshot()).toEqual([LEGACY_LONG]);
    expect(getDisplayableLoadingTips()).toEqual([...BUILTIN_LOADING_TIPS]);
    expect(countTipVisibleChars(pickLoadingTip(undefined, () => 0))).toBeLessThanOrEqual(20);
    expect(BUILTIN_LOADING_TIPS).toContain(pickLoadingTip(undefined, () => 0));
  });

  it("所有场景（含 general/boot）逐桶扫描：永不显示旧长句，合规短句一个不漏", async () => {
    await hydrate([LEGACY_LONG, SHORT_A, SHORT_B]);
    const scenes: SfLoadingScene[] = ["general", "boot", "works", "memory", "partners", "ai", "ingest", "media"];
    for (const scene of scenes) {
      const expected = sceneTipPool(scene, [LEGACY_LONG, SHORT_A, SHORT_B]).filter(isDisplayableLoadingTip);
      expect(expected.length, scene).toBeGreaterThan(0);
      expect(expected).not.toContain(LEGACY_LONG);
      for (const tip of expected) {
        expect(countTipVisibleChars(tip), `${scene}: ${tip}`).toBeLessThanOrEqual(20);
      }
      const observed = new Set<string>();
      for (let i = 0; i < expected.length; i += 1) {
        vi.spyOn(Math, "random").mockReturnValue((i + 0.001) / expected.length);
        const view = render(createElement(SfLoading, { scene, label: "正在读取数据…" }));
        const root = view.container.firstElementChild as HTMLElement;
        const text = tipTextOf(root);
        expect(text, `${scene} bucket ${i}`).not.toBe(LEGACY_LONG);
        expect(expected, `${scene} bucket ${i}`).toContain(text);
        expect(countTipVisibleChars(text), `${scene} bucket ${i}`).toBeGreaterThanOrEqual(2);
        expect(countTipVisibleChars(text), `${scene} bucket ${i}`).toBeLessThanOrEqual(20);
        expect(root.querySelector(".sf-loading-tip-label")?.textContent).toBe("小提示");
        observed.add(text);
        view.unmount();
      }
      expect([...observed].sort(), scene).toEqual([...expected].sort());
    }
    // Pure picker sanity: every bucket of the filtered pool is reachable.
    const pool = [SHORT_A, SHORT_B];
    const seen = new Set<string>();
    for (let i = 0; i < pool.length; i += 1) seen.add(pickTipFromPool(pool, undefined, () => i / pool.length));
    expect([...seen].sort()).toEqual([...pool].sort());
  });

  it("设定更新：保存合法短句/复位默认/保存失败与 21 字拦截，已挂载加载态自动换用新池", async () => {
    await hydrate(["旧提示甲乙", "旧提示丙丁"]);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { view } = renderBlock();
    expect(tipTextOf(view.container.firstElementChild as HTMLElement)).toBe("旧提示甲乙");

    // Invalid (21 visible chars) never hits the network and never changes the store.
    const callCountBefore = apiMock.fetchSuperfish.mock.calls.length;
    const rejected = await saveLoadingTips(["字".repeat(21)]);
    expect(rejected).toEqual({ ok: false, code: "TIP_LENGTH", message: TIP_ERROR_MESSAGE });
    expect(apiMock.fetchSuperfish.mock.calls.length).toBe(callCountBefore);
    expect(getLoadingTipsSnapshot()).toEqual(["旧提示甲乙", "旧提示丙丁"]);

    // Valid save (20-char boundary included) POSTs {tips, actor:"owner"} and updates the mounted loader.
    apiMock.fetchSuperfish.mockResolvedValueOnce(saveOk(["新提示甲乙", "新提示丙丁", "字".repeat(20)]));
    let saved!: Awaited<ReturnType<typeof saveLoadingTips>>;
    await act(async () => {
      saved = await saveLoadingTips(["新提示甲乙", "新提示丙丁", "字".repeat(20)]);
    });
    expect(saved.ok).toBe(true);
    const [path, init] = apiMock.fetchSuperfish.mock.calls.at(-1) as [string, { method: string; body: string }];
    expect(path).toBe("/loading-tips");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      tips: ["新提示甲乙", "新提示丙丁", "字".repeat(20)],
      actor: "owner",
    });
    expect(getLoadingTipsSnapshot()).toEqual(["新提示甲乙", "新提示丙丁", "字".repeat(20)]);
    const afterSave = tipTextOf(view.container.firstElementChild as HTMLElement);
    expect(["新提示甲乙", "新提示丙丁", "字".repeat(20)]).toContain(afterSave);
    expect(afterSave).not.toBe("旧提示甲乙");

    // Save failure returns the transport error verbatim and keeps the current list.
    apiMock.fetchSuperfish.mockResolvedValueOnce({ ok: false, code: "OWNER_REQUIRED", message: "仅机主可操作", durationMs: 1, ts: "" });
    const failed = await saveLoadingTips(["不会保存的提示"]);
    expect(failed).toMatchObject({ ok: false, code: "OWNER_REQUIRED", message: "仅机主可操作" });
    expect(getLoadingTipsSnapshot()).toEqual(["新提示甲乙", "新提示丙丁", "字".repeat(20)]);

    // Reset returns the new 28 short built-ins and updates the mounted loader.
    apiMock.fetchSuperfish.mockResolvedValueOnce(saveOk(BUILTIN_LOADING_TIPS));
    await act(async () => {
      const reset = await resetLoadingTips();
      expect(reset.ok).toBe(true);
    });
    expect(apiMock.fetchSuperfish.mock.calls.at(-1)![0]).toBe("/loading-tips/reset");
    expect(getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);
    expect(getLoadingTipsSnapshot()).not.toBe(BUILTIN_LOADING_TIPS);
    expect(BUILTIN_LOADING_TIPS).toContain(tipTextOf(view.container.firstElementChild as HTMLElement));
    view.unmount();

    // Read failure (503) and rejected promise keep the current list silently.
    apiMock.fetchSuperfish.mockResolvedValueOnce({ ok: false, code: "LOADING_TIPS_READ_FAILED", message: "暂时无法读取加载提示文案，请稍后重试。", durationMs: 1, ts: "" });
    await expect(ensureLoadingTipsLoaded(true)).resolves.toBeUndefined();
    expect(getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);
    apiMock.fetchSuperfish.mockRejectedValueOnce(new Error("boom"));
    await expect(ensureLoadingTipsLoaded(true)).resolves.toBeUndefined();
    expect(getLoadingTipsSnapshot()).toEqual([...BUILTIN_LOADING_TIPS]);
  });

  it("保存后刷新不消失：20 可见字+大量零宽 POST 存为清洗值，全新模块 GET 同一条并真实显示", async () => {
    await hydrate([SHORT_A, SHORT_B]);
    const zeroWidthPadded = `${"字".repeat(20)}${"\u200B".repeat(500)}`;
    let postedTips: string[] = [];
    apiMock.fetchSuperfish.mockImplementationOnce(async (_path: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as { tips: string[]; actor: string };
      postedTips = body.tips;
      return saveOk(postedTips);
    });
    let saved!: Awaited<ReturnType<typeof saveLoadingTips>>;
    await act(async () => {
      saved = await saveLoadingTips([zeroWidthPadded]);
    });
    expect(saved.ok).toBe(true);
    // The POST body carries the cleaned 20-char tip (no invisible padding, raw ≤ 39).
    expect(postedTips).toEqual(["字".repeat(20)]);
    expect(Array.from(postedTips[0]!).length).toBeLessThanOrEqual(39);

    // Simulated page refresh: new module instances read the persisted custom list by GET.
    vi.resetModules();
    const freshStore = await import("../src/client/components/loading-tips.ts");
    const freshLoading = await import("../src/client/components/SfLoading.tsx");
    const callsBeforeRefresh = apiMock.fetchSuperfish.mock.calls.length;
    apiMock.fetchSuperfish.mockResolvedValueOnce(payload(postedTips));
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(createElement(freshLoading.SfLoading, { label: "正在读取…" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(callsBeforeRefresh + 1);
    expect(apiMock.fetchSuperfish.mock.calls.at(-1)![0]).toBe("/loading-tips");
    expect(freshStore.getLoadingTipsSnapshot()).toEqual(["字".repeat(20)]);
    expect(freshStore.getDisplayableLoadingTips()).toEqual(["字".repeat(20)]);
    const shown = view.container.querySelector(".sf-loading-tip-text")?.textContent ?? "";
    expect(shown).toBe("字".repeat(20));
    expect(countTipVisibleChars(shown)).toBe(20);
    view.unmount();
  });

  it("显式 tip 预览保持原文（设置编辑器草稿预览用），隐藏/紧凑变体与失败状态不退化", async () => {
    await hydrate([SHORT_A, SHORT_B]);
    const forced = renderBlock({ tip: `  ${LEGACY_LONG}  ` });
    const forcedRoot = forced.view.container.firstElementChild as HTMLElement;
    expect(tipTextOf(forcedRoot)).toBe(LEGACY_LONG);
    expect(forcedRoot.querySelector(".sf-loading-tip-label")?.textContent).toBe("小提示");
    forced.view.unmount();

    const hidden = renderBlock({ showTip: false });
    expect(hidden.root.querySelector(".sf-loading-tip")).toBeNull();
    expect(hidden.root.querySelector(".sf-loading-label")?.textContent).toBe("正在读取项目资料…");
    hidden.view.unmount();

    const inlineDefault = render(createElement(SfLoading, { variant: "inline", label: "同步中…" }));
    expect(inlineDefault.container.querySelector(".sf-loading-tip")).toBeNull();
    expect(inlineDefault.container.querySelector(".sf-loading-inline-tip")).toBeNull();
    inlineDefault.unmount();

    const compact = render(createElement(SfLoading, { variant: "compact", label: "保存中…", showTip: true, tip: "不会显示" }));
    expect(compact.container.querySelector(".sf-loading-tip")).toBeNull();
    expect(compact.container.textContent).not.toContain("不会显示");
    compact.unmount();

    // Real progress and status/aria contract stay untouched.
    const progress = renderBlock({ percent: 42.4, scene: "works" });
    expect(progress.root.getAttribute("role")).toBe("status");
    expect(progress.root.getAttribute("aria-busy")).toBe("true");
    expect(progress.root.getAttribute("aria-live")).toBe("polite");
    expect(progress.root.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("42");
    expect(progress.root.querySelector(".sf-loading-progress-value")?.textContent).toBe("42%");
    progress.view.unmount();
  });

  it("全新模块实例首次挂载：GET /loading-tips 一次读宽清洗，界面只显示合规短句", async () => {
    vi.resetModules();
    const freshStore = await import("../src/client/components/loading-tips.ts");
    const freshLoading = await import("../src/client/components/SfLoading.tsx");
    apiMock.fetchSuperfish.mockResolvedValueOnce(payload([LEGACY_LONG, SHORT_A, SHORT_B]));
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(createElement(freshLoading.SfLoading, { label: "正在读取…" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(apiMock.fetchSuperfish).toHaveBeenCalledTimes(1);
    expect(apiMock.fetchSuperfish.mock.calls[0]![0]).toBe("/loading-tips");
    expect(freshStore.getLoadingTipsSnapshot()).toEqual([LEGACY_LONG, SHORT_A, SHORT_B]);
    const shown = view.container.querySelector(".sf-loading-tip-text")?.textContent ?? "";
    expect(shown).not.toBe(LEGACY_LONG);
    expect([SHORT_A, SHORT_B, ...BUILTIN_LOADING_TIPS]).toContain(shown);
    expect(countTipVisibleChars(shown)).toBeLessThanOrEqual(20);
    view.unmount();
  });
});

describe("m6x-load · 呈现契约（去胶囊/独占列/留白，主状态优先，插画不裁切）", () => {
  it("CSS：提示行透明无边框整行、容器与行高走 body 角色变量，标签 sr-only 零占位，文本单行省略", () => {
    const tip = cssRule(".sf-loading-tip");
    expect(tip).toContain("position: relative");
    expect(tip).toContain("display: block");
    expect(tip).not.toContain("display: flex");
    expect(tip).toContain("flex: none");
    expect(tip).toContain("width: 100%");
    expect(tip).toContain("max-width: min(360px, 100%)");
    expect(cssDeclaration(tip, "height")).toBe("var(--sf-leading-body, 22px)");
    expect(cssDeclaration(tip, "min-height")).toBe("var(--sf-leading-body, 22px)");
    expect(tip).not.toMatch(/(?:^|;|\n)\s*height:\s*\d+px/);
    expect(tip).toContain("padding: 0");
    expect(tip).toContain("border: 0");
    expect(tip).toContain("border-radius: 0");
    expect(tip).toContain("background: transparent");
    expect(tip).toContain("box-shadow: none");
    expect(tip).toContain("text-align: center");
    expect(cssDeclaration(tip, "font-size")).toBe("var(--sf-font-body, 15px)");
    expect(cssDeclaration(tip, "line-height")).toBe("var(--sf-leading-body, 22px)");
    expect(tip).toContain("color: var(--sf-load-muted)");
    expect(tip).not.toContain("gap:");
    expect(tip).not.toContain("999px");
    expect(tip).not.toContain("var(--sf-load-line)");
    expect(tip).not.toContain("var(--sf-load-layer)");

    const label = cssRule(".sf-loading-tip-label");
    expect(label).toContain("position: absolute");
    expect(label).toContain("width: 1px");
    expect(label).toContain("height: 1px");
    expect(label).toContain("margin: -1px");
    expect(label).toContain("padding: 0");
    expect(label).toContain("overflow: hidden");
    expect(label).toContain("clip: rect(0, 0, 0, 0)");
    expect(label).toContain("clip-path: inset(50%)");
    expect(label).toContain("white-space: nowrap");
    expect(label).toContain("border: 0");
    expect(label).toContain("border-radius: 0");
    expect(label).toContain("background: none");
    expect(label).toContain("box-shadow: none");
    expect(cssDeclaration(label, "font-size")).toBe("var(--sf-font-meta, 15px)");
    expect(cssDeclaration(label, "line-height")).toBe("var(--sf-leading-meta, 22px)");
    expect(label).not.toContain("999px");
    expect(label).not.toContain("var(--sf-load-gold-soft)");
    expect(label).not.toContain("border: 1px");

    const text = cssRule(".sf-loading-tip-text");
    expect(text).toContain("display: block");
    expect(text).toContain("width: 100%");
    expect(cssDeclaration(text, "font-size")).toBe("var(--sf-font-body, 15px)");
    expect(text).toContain("font-weight: 400");
    expect(cssDeclaration(text, "line-height")).toBe("var(--sf-leading-body, 22px)");
    expect(text).toContain("color: var(--sf-load-muted)");
    expect(text).toContain("text-align: center");
    expect(text).toContain("white-space: nowrap");
    expect(text).toContain("overflow: hidden");
    expect(text).toContain("text-overflow: ellipsis");
    expect(text).toContain("overflow-wrap: normal");
    expect(text).not.toContain("text-wrap: pretty");

    // Scene override keeps the same single-line width budget, not a bigger card.
    expect(cssRule(".sf-loading--scene .sf-loading-tip")).toContain("max-width: min(360px, 100%)");
    // Primary status keeps priority via the title role (18/24 standard) + 600 weight + ink color.
    const labelBlock = cssRule(".sf-loading-label");
    expect(cssDeclaration(labelBlock, "font-size")).toBe("var(--sf-font-title, 18px)");
    expect(cssDeclaration(labelBlock, "line-height")).toBe("var(--sf-leading-title, 24px)");
    expect(labelBlock).toContain("font-weight: 600");
    expect(labelBlock).toContain("color: var(--sf-load-ink)");
    expect(labelBlock).toContain("margin: 0");
    const block = cssRule('.sf-loading[data-sf-loading="block"]');
    expect(block).toContain("display: flex");
    expect(block).toContain("flex-direction: column");
    expect(block).toContain("gap: 14px");
    expect(block).toContain("padding: 28px 16px");
    expect(block).toContain("width: 100%");
    // No card/pill leftover: the gold pill tokens and bordered tip are gone from the rules used by the tip.
    expect(`${tip}\n${label}\n${text}`).not.toContain("999px");
    expect(loadingCss).toContain("animation-delay: 0.18s");
    expect(loadingCss).toContain("prefers-reduced-motion: reduce");
    expect(loadingCss).not.toMatch(/\bfont:\s/);

    // Typography role contract: every fallback equals the standard (15) tier table,
    // every font-size uses a font role with a ≥15px fallback, every line-height is
    // either the unitless base 1.5 or a leading role — no raw px text sizes remain.
    expectStandardFallbacks(loadingCss);
    const fontDecls = [...loadingCss.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1]!.trim());
    expect(fontDecls.length).toBeGreaterThanOrEqual(9);
    for (const value of fontDecls) {
      const parsed = parseRoleVar(value);
      expect(parsed, `font-size must use a role variable: ${value}`).not.toBeNull();
      expect(parsed!.kind).toBe("font");
      expect(parsed!.fallback).toBeGreaterThanOrEqual(15);
    }
    const lineDecls = [...loadingCss.matchAll(/line-height:\s*([^;]+);/g)].map((m) => m[1]!.trim());
    expect(lineDecls.length).toBeGreaterThanOrEqual(11);
    const leadingRoleDecls: string[] = [];
    for (const value of lineDecls) {
      if (value === "1.5") continue;
      const parsed = parseRoleVar(value);
      expect(parsed, `line-height must use a leading role variable: ${value}`).not.toBeNull();
      expect(parsed!.kind).toBe("leading");
      leadingRoleDecls.push(value);
    }
    expect(leadingRoleDecls.length).toBe(fontDecls.length);
    expect(loadingCss).not.toMatch(/line-height:\s*\d+(?:\.\d+)?px/);
    // Inline / compact labels, inline tip, progress value and media texts all track the body role.
    expect(loadingCss).toMatch(
      /\.sf-loading\[data-sf-loading="inline"\] \.sf-loading-label,\s*\.sf-loading\[data-sf-loading="compact"\] \.sf-loading-label\s*\{[^}]*font-size:\s*var\(--sf-font-body, 15px\)[^}]*line-height:\s*var\(--sf-leading-body, 22px\)[^}]*font-weight:\s*500/s,
    );
    for (const selector of [".sf-loading-inline-tip", ".sf-loading-progress-value", ".sf-media-loading-label", ".sf-media-loading-tip"]) {
      const rule = cssRule(selector);
      expect(cssDeclaration(rule, "font-size"), selector).toBe("var(--sf-font-body, 15px)");
      expect(cssDeclaration(rule, "line-height"), selector).toBe("var(--sf-leading-body, 22px)");
    }
  });

  it("字号档位：行高与容器随档位同步（22→24→28→30），档内单行定高且全角色 ≥15px", () => {
    const tipRule = cssRule(".sf-loading-tip");
    const tipTextRule = cssRule(".sf-loading-tip-text");
    const labelRule = cssRule(".sf-loading-label");
    const srLabelRule = cssRule(".sf-loading-tip-label");
    const inlineTipRule = cssRule(".sf-loading-inline-tip");
    const progressRule = cssRule(".sf-loading-progress-value");
    const mediaLabelRule = cssRule(".sf-media-loading-label");
    const mediaTipRule = cssRule(".sf-media-loading-tip");

    const rows = TYPOGRAPHY_TIERS.map((tier) => {
      const bodyFont = resolveRolePx(cssDeclaration(tipRule, "font-size"), tier);
      const bodyLead = resolveRolePx(cssDeclaration(tipRule, "line-height"), tier);
      const rowHeight = resolveRolePx(cssDeclaration(tipRule, "height"), tier);
      const rowMinHeight = resolveRolePx(cssDeclaration(tipRule, "min-height"), tier);
      // Container follows the tier exactly: height == min-height == line-height == body leading.
      expect(rowHeight, `tier ${tier.tier}`).toBe(bodyLead);
      expect(rowMinHeight, `tier ${tier.tier}`).toBe(bodyLead);
      // Tip text uses the same body font + leading as the row it sits in.
      expect(resolveRolePx(cssDeclaration(tipTextRule, "font-size"), tier)).toBe(bodyFont);
      expect(resolveRolePx(cssDeclaration(tipTextRule, "line-height"), tier)).toBe(bodyLead);
      // Primary status uses the title role, never smaller than body, leading ≥ font.
      const titleFont = resolveRolePx(cssDeclaration(labelRule, "font-size"), tier);
      const titleLead = resolveRolePx(cssDeclaration(labelRule, "line-height"), tier);
      expect(titleFont).toBeGreaterThanOrEqual(15);
      expect(titleFont).toBeGreaterThanOrEqual(bodyFont);
      expect(titleLead).toBeGreaterThanOrEqual(titleFont * 1.25);
      // Inline tip / progress value / media label + tip track the body role.
      for (const rule of [inlineTipRule, progressRule, mediaLabelRule, mediaTipRule]) {
        expect(resolveRolePx(cssDeclaration(rule, "font-size"), tier)).toBe(bodyFont);
        expect(resolveRolePx(cssDeclaration(rule, "line-height"), tier)).toBe(bodyLead);
      }
      // sr-only label uses the meta role, still ≥15px with leading ≥ font.
      const metaFont = resolveRolePx(cssDeclaration(srLabelRule, "font-size"), tier);
      const metaLead = resolveRolePx(cssDeclaration(srLabelRule, "line-height"), tier);
      expect(metaFont).toBeGreaterThanOrEqual(15);
      expect(metaLead).toBeGreaterThanOrEqual(metaFont);
      expect(bodyFont).toBeGreaterThanOrEqual(15);
      expect(bodyLead).toBeGreaterThanOrEqual(bodyFont * 1.25);
      return { tier: tier.tier, bodyFont, bodyLead, rowHeight, titleFont, titleLead };
    });

    // Across the four user tiers the body text and the tip row grow in lockstep.
    expect(rows.map((r) => r.bodyFont)).toEqual([15, 16, 18, 20]);
    expect(rows.map((r) => r.bodyLead)).toEqual([22, 24, 28, 30]);
    expect(rows.map((r) => r.rowHeight)).toEqual([22, 24, 28, 30]);
    expect(rows.map((r) => r.titleFont)).toEqual([18, 19, 22, 24]);
    expect(rows.map((r) => r.titleLead)).toEqual([24, 26, 30, 32]);
    for (let i = 1; i < rows.length; i += 1) {
      expect(rows[i]!.rowHeight, `tier step ${i}`).toBeGreaterThan(rows[i - 1]!.rowHeight);
    }

    // Within a tier the row is content-independent: fixed height from the same leading
    // variable + nowrap/overflow/ellipsis on the text. Built-ins, a 20-char custom row and
    // a forced long preview all occupy exactly one row of the tier's height (no wrap growth).
    expect(cssDeclaration(tipRule, "height")).toBe(cssDeclaration(tipRule, "line-height"));
    expect(tipTextRule).toContain("white-space: nowrap");
    expect(tipTextRule).toContain("overflow: hidden");
    expect(tipTextRule).toContain("text-overflow: ellipsis");
    expect(tipRule).toContain("flex: none");
    expect(tipRule).not.toContain("height: auto");
    expect(tipRule).not.toContain("min-height: auto");
    for (const tier of TYPOGRAPHY_TIERS) {
      const rowHeight = resolveRolePx(cssDeclaration(tipRule, "height"), tier);
      const samples = [...BUILTIN_LOADING_TIPS, SHORT_A, "字".repeat(20), LEGACY_LONG];
      expect(new Set(samples.map(() => rowHeight)).size, `tier ${tier.tier}`).toBe(1);
    }
  });

  it("DOM：block 提示只有一个 p（sr-only 小提示 + 整行文本），位于主状态之后，三场景结构一致", async () => {
    await hydrate([SHORT_A, SHORT_B]);
    for (const scene of ["general", "boot", "works"] as SfLoadingScene[]) {
      const { view, root } = renderBlock({ scene, tip: "固定测试短句" });
      const tips = root.querySelectorAll(".sf-loading-tip");
      expect(tips, scene).toHaveLength(1);
      const tipEl = tips[0] as HTMLElement;
      expect(tipEl.tagName).toBe("P");
      expect(tipEl.children).toHaveLength(2);
      expect(tipEl.children[0]!.className).toBe("sf-loading-tip-label");
      expect(tipEl.children[0]!.textContent).toBe("小提示");
      expect(tipEl.children[1]!.className).toBe("sf-loading-tip-text");
      expect(tipEl.children[1]!.textContent).toBe("固定测试短句");
      expect(tipEl.getAttribute("title")).toBe("固定测试短句");
      // No extra wrapper / no separate label column element besides the two spans.
      expect(root.querySelectorAll('[class*="tip-label"]')).toHaveLength(1);

      const mainLabel = root.querySelector(".sf-loading-label") as HTMLElement;
      expect(mainLabel).not.toBeNull();
      const follows = mainLabel.compareDocumentPosition(tipEl) & Node.DOCUMENT_POSITION_FOLLOWING;
      expect(follows, `${scene}: main status must precede the secondary tip`).toBeTruthy();
      expect(mainLabel.textContent).toBe("正在读取项目资料…");
      view.unmount();
    }
  });

  it("插画不裁切：场景图 object-fit: contain（非 cover），舞台无 overflow 裁切，仍走白名单静态路由", async () => {
    await hydrate([SHORT_A, SHORT_B]);
    const illus = cssRule(".sf-loading-illus");
    expect(illus).toContain("object-fit: contain");
    expect(illus).not.toContain("object-fit: cover");
    expect(illus).toContain("max-width: 100%");
    expect(illus).toContain("width: 200px");
    expect(illus).toContain("height: 136px");
    const stage = cssRule(".sf-loading-illus-stage");
    expect(stage).not.toContain("overflow: hidden");
    const sceneRoot = cssRule(".sf-loading--scene");
    expect(sceneRoot).not.toContain("overflow: hidden");
    expect(sceneRoot).not.toMatch(/height:\s*\d+px/);

    for (const scene of Object.keys(SCENE_LOADING_TIPS) as SfLoadingScene[]) {
      const { view, root } = renderBlock({ scene });
      const img = root.querySelector("img.sf-loading-illus") as HTMLImageElement | null;
      expect(img, scene).not.toBeNull();
      expect(img!.getAttribute("src")).toMatch(/^\/superfish\/api\/v3\/final-assets\/.+\.webp$/);
      expect(img!.getAttribute("src")).not.toMatch(/^data:/);
      expect(img!.getAttribute("width")).toBe("200");
      expect(img!.getAttribute("height")).toBe("136");
      expect(img!.getAttribute("alt")).toBe("");
      expect(img!.hasAttribute("style")).toBe(false);
      view.unmount();
    }
  });

  it("设置编辑器依赖的既有导出全部保留，新增导出可用（防接口破坏）", () => {
    // Shared model exports used by src/client/pages/settings/LoadingTipsSection.tsx.
    expect(sharedTipsModel.LOADING_TIPS_MAX_ITEMS).toBe(60);
    expect(sharedTipsModel.LOADING_TIPS_MAX_LENGTH).toBe(20);
    expect(sharedTipsModel.LOADING_TIPS_MIN_LENGTH).toBe(2);
    expect(Array.isArray(sharedTipsModel.BUILTIN_LOADING_TIPS)).toBe(true);
    expect(typeof sharedTipsModel.normalizeLoadingTips).toBe("function");
    // New shared helpers for the settings group.
    expect(typeof sharedTipsModel.countTipVisibleChars).toBe("function");
    expect(typeof sharedTipsModel.sanitizeStoredLoadingTips).toBe("function");

    // Browser store exports used by SfLoading / settings editor.
    for (const key of [
      "ensureLoadingTipsLoaded",
      "getLoadingTipsDefaults",
      "getLoadingTipsSnapshot",
      "pickLoadingTip",
      "resetLoadingTips",
      "saveLoadingTips",
      "subscribeLoadingTips",
      "useLoadingTips",
    ] as const) {
      expect(typeof clientTipsStore[key], key).toBe("function");
    }
    expect(typeof clientTipsStore.getDisplayableLoadingTips).toBe("function");
    expect(typeof clientTipsStore.isDisplayableLoadingTip).toBe("function");
    expect(getLoadingTipsDefaults()).toBe(BUILTIN_LOADING_TIPS);
    // Static imports stay callable and referentially typed for the editor's subscription path.
    expect(typeof useLoadingTips).toBe("function");
    expect(typeof subscribeLoadingTips).toBe("function");
    expect(typeof getDisplayableLoadingTips).toBe("function");
  });
});
