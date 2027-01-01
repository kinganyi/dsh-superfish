// @vitest-environment jsdom
/**
 * soul-rail-redesign 第 0 门禁（IN-055 零 hex / 主题色实时联动）+ IN-057 StarEntry + 纯函数契约测试。
 * 本文件为全新测试，不修改任何既有测试文件。
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SidebarRailView } from "../src/client/sidebar-rail/view.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs, createInitialRailState } from "../src/client/sidebar-rail/state.ts";
import { resetLibraryStores } from "../src/client/library-core/store.ts";
import { OutcomesPane, formatOutcomeTime, outcomeKindLabel } from "../src/client/sidebar-rail/tabs-outcomes.tsx";
import { CompanionOrb, clampOrbDragOffset, resolveCompanionSourceTarget } from "../src/client/agent/overlay/CompanionOrb.tsx";
import { sidebarRailCss } from "../src/client/sidebar-rail/styles.ts";
import { railPrint } from "../src/client/sidebar-rail/railPrint.ts";
import { SessionForwardDialog } from "../src/client/forward/SessionForwardDialog.tsx";
import { StarEntry } from "../src/client/stage-n1/shell/StarEntry.tsx";
import { resolvePalette } from "../src/client/theme.ts";
import {
  applyThemeMode,
  resetThemeStoreToDefaults,
  setThemePreview,
} from "../src/client/theme-store.ts";
import { DEFAULT_THEME_PALETTE, setSlotOverride } from "../src/shared/theme-colors.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto } from "../src/shared/sidebar-rail-contract.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** 15 个白名单/租约生产源文件（含 railPrint.ts 与 registerHomeOverlay.ts），全部要求零 hex、零彩色 rgba/rgb/hsl。 */
export const WHITELIST_SOURCE_FILES = [
  "src/client/sidebar-rail/view.tsx",
  "src/client/sidebar-rail/styles.ts",
  "src/client/sidebar-rail/tabs-outcomes.tsx",
  "src/client/sidebar-rail/tabs-inbox-materials.tsx",
  "src/client/sidebar-rail/notes-pane.tsx",
  "src/client/sidebar-rail/materials-workbench.tsx",
  "src/client/sidebar-rail/OutcomeRequestDialog.tsx",
  "src/client/sidebar-rail/railPrint.ts",
  "src/client/agent/overlay/CompanionOrb.tsx",
  "src/client/agent/overlay/orbStyles.ts",
  "src/client/agent/overlay/registerHomeOverlay.ts",
  "src/client/forward/SessionForwardDialog.tsx",
  "src/client/native-slots/SelectionForwardSlot.tsx",
  "src/client/native-slots/MessageForwardAction.tsx",
  "src/client/stage-n1/shell/StarEntry.tsx",
] as const;

const HEX_LITERAL_RE = /(?:^|[^0-9a-zA-Z])#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9a-zA-Z])/gm;
const COLOR_FUNC_RE = /\b(rgba?|hsla?)\s*\([^)]*\)/gi;

/** 纯检查函数：检出 3/4/6/8 位 hex 与有色 rgb/rgba/hsl（中性黑 r=g=b=0 阴影与 CSS 变量插值放行）。 */
export function findHardcodedColorViolations(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(HEX_LITERAL_RE)) {
    const hex = m[0].match(/#[0-9a-fA-F]+/)?.[0] ?? m[0];
    out.push(`hex:${hex}`);
  }
  for (const m of source.matchAll(COLOR_FUNC_RE)) {
    const raw = m[0];
    if (raw.toLowerCase().startsWith("hsl")) {
      out.push(`hsl:${raw}`);
      continue;
    }
    const inner = raw.slice(raw.indexOf("(") + 1, raw.lastIndexOf(")"));
    if (inner.includes("var(")) continue;
    const parts = inner.split(/[,/\s]+/).map(p => p.trim()).filter(Boolean);
    const isNeutralBlack = parts.length >= 3 && parts[0] === "0" && parts[1] === "0" && parts[2] === "0";
    if (!isNeutralBlack) {
      out.push(`colored-rgba:${raw}`);
    }
  }
  return out;
}

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key) { return data.has(key) ? (data.get(key) as string) : null; },
    key(index) { return Array.from(data.keys())[index] ?? null; },
    removeItem(key) { data.delete(key); },
    setItem(key, value) { data.set(String(key), String(value)); },
  };
}

/**
 * 真实显式自定义浅色预览（bg + accent 双槽位覆盖）：不再依赖已退役的命名预设（amber 等），
 * 走设置编辑器同一条 setSlotOverride 链路；在当前单树与合并后的新主题（旧命名预设退役、
 * 显式自定义保留）下都能驱动全链预览，并用 setThemePreview(null) 验证清除回退。
 */
const EXPLICIT_CUSTOM_PREVIEW = setSlotOverride(
  setSlotOverride(DEFAULT_THEME_PALETTE, "light", "bg", "#EEF2FF"),
  "light", "accent", "#7C3AED",
);

const context: RailContextDto = {
  sessionUid: "s1", hostSessionId: "h1", sessionTitle: "会话一", projectId: "p1", projectName: "海岸画册视觉",
  botId: "b1", botName: "伙伴甲", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};

const FWD_SESSIONS = [
  { sessionId: "host-a", sessionUid: "u-a", title: "画册主视觉与交互走查", botName: "产品经理", projectKey: "coast", status: "active", lastSeenAt: "2026-12-30T11:00:00.000Z" },
  { sessionId: "host-b", sessionUid: "u-b", title: "印厂打样与材质核对", botName: "印前伙伴", projectKey: "coast", status: "active", lastSeenAt: "2026-12-30T10:00:00.000Z" },
];

function makeRailMocks(over: Record<string, unknown> = {}) {
  return {
    getContext: vi.fn(async () => context),
    getContextReceipt: vi.fn(async () => ({})),
    listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(), unmountFunction: vi.fn(),
    listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [], total: 0 })),
    createNote: vi.fn(), updateNote: vi.fn(), deleteNote: vi.fn(), restoreNote: vi.fn(), sendNote: vi.fn(),
    syncNotes: vi.fn(), searchMaterials: vi.fn(), getMaterialDetail: vi.fn(), authorizeMaterial: vi.fn(),
    deliverBasket: vi.fn(), listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })),
    answerQuestion: vi.fn(), decideApproval: vi.fn(),
    getArtifactSnapshot: vi.fn(), captureArtifactSnapshot: vi.fn(), reviewAnnotation: vi.fn(),
    listProjectSessions: vi.fn(async () => []),
    ...over,
  };
}

function installFetchMock() {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes("api.github.com")) {
      return { ok: true, status: 200, json: async () => ({ stargazers_count: 321 }) } as unknown as Response;
    }
    if (url.includes("/sessions")) {
      return { ok: true, status: 200, json: async () => ({ ok: true, data: FWD_SESSIONS }) } as unknown as Response;
    }
    return { ok: true, status: 200, json: async () => ({ ok: true, data: { items: [], messages: [], settings: {} } }) } as unknown as Response;
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

beforeEach(() => {
  const storage = memoryStorage();
  Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
  try { Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true }); } catch { /* same ref */ }
  localStorage.clear();
  resetThemeStoreToDefaults(false);
  applyThemeMode("light");
  setThemePreview(null);
});

afterEach(() => {
  cleanup();
  clearRememberedViewTabs();
  resetLibraryStores();
  resetThemeStoreToDefaults(true);
  setThemePreview(null);
  applyThemeMode("light");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("IN-055 第 0 门禁：源码零 hex / 零有色 rgba 静态扫描 + 变异自证", () => {
  it("15 个租约/白名单生产源文件与生效 sidebarRailCss 均 0 hex、0 有色 rgb/rgba/hsl", () => {
    for (const rel of WHITELIST_SOURCE_FILES) {
      const text = readFileSync(join(ROOT, rel), "utf8");
      expect(findHardcodedColorViolations(text), `${rel} 存在硬编码色值`).toEqual([]);
      expect(text, `${rel} 出现 color-mix`).not.toContain("color-mix");
      if (rel === "src/client/forward/SessionForwardDialog.tsx") {
        expect(text).not.toContain("--dsw-alias-");
      }
      for (const m of text.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)(px|em|rem|%)/g)) {
        expect(m[2], `${rel} 字号单位非 px: ${m[0]}`).toBe("px");
        expect(Number(m[1])).toBeGreaterThanOrEqual(15);
      }
      for (const m of text.matchAll(/fontSize:\s*(\d+(?:\.\d+)?)/g)) {
        expect(Number(m[1])).toBeGreaterThanOrEqual(15);
      }
    }
    // railPrint 拼接进 styles 后真实进入生产 DOM 的完整样式表也零 hex、零有色 rgba
    expect(findHardcodedColorViolations(railPrint)).toEqual([]);
    expect(findHardcodedColorViolations(sidebarRailCss)).toEqual([]);
    expect(railPrint).toContain("background:var(--sf-btn-primary-bg, var(--sf-accent))");
    expect(sidebarRailCss).toContain(".sfr-desk[data-theme=dark]{color-scheme:dark}");
    expect(sidebarRailCss).toContain(".sfr-desk .sfr-root{color-scheme:inherit}");
  });

  it("变异自证：3/4/6/8 位 hex 与有色 rgb/rgba/hsl 全部检出，中性黑阴影与 var() 不误报", () => {
    const cleanSample = ".a { color: var(--sf-ink); background: var(--sf-surface); box-shadow: 0 2px 6px rgba(0,0,0,.12), 0 2px 6px rgba(0, 0, 0, 0.08); }";
    expect(findHardcodedColorViolations(cleanSample)).toEqual([]);
    expect(findHardcodedColorViolations("box-shadow: 0 8px 20px rgba(0,0,0,.12); color: var(--sf-btn-primary-fg);")).toEqual([]);
    const fiveBadSamples = ["color: #fff", "border-color: #ffff", "background: #0b63f6", "box-shadow: 0 8px 20px #122f4538", "box-shadow: 0 8px 20px rgba(18,47,69,.14)"];
    for (const bad of fiveBadSamples) {
      const found = findHardcodedColorViolations(bad);
      expect(found.length, `应检出坏色值样本：${bad}`).toBeGreaterThan(0);
    }
    expect(findHardcodedColorViolations("color: rgb(9, 86, 214)").length).toBeGreaterThan(0);
    expect(findHardcodedColorViolations("border-color: hsl(210, 90%, 50%)").some(x => x.startsWith("hsl:"))).toBe(true);
    // 长串相邻不同 8 位与 4 位也各自可检出
    expect(findHardcodedColorViolations("a:#11223344; b:#abcd;")).toEqual(["hex:#11223344", "hex:#abcd"]);
  });
});

describe("IN-055 主题设置实时联动：右栏根、转发下拉 portal、随身球层", () => {
  it("右栏 SidebarRailView 根 --sf-* 变量随暗色模式与显式自定义预览实时变化，清除预览后回退", async () => {
    installFetchMock();
    const lib = {
      snapshot: vi.fn(async () => ({ items: [], projects: [], members: [], supported: true, sources: [] })),
      mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
      source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
      authorizeForSession: vi.fn(),
    };
    resetLibraryStores();
    const { getLibraryStore } = await import("../src/client/library-core/store.ts");
    getLibraryStore("p1", { client: lib as never });
    const store = createSidebarRailStore(makeRailMocks() as unknown as RailClient, { uuid: () => "r1" });
    await store.setSessionUid("s1");

    render(<SidebarRailView store={store} />);
    const rail = await screen.findByTestId("sidebar-rail");
    await waitFor(() => expect(getComputedStyle(rail).getPropertyValue("--sf-surface")).not.toBe(""));
    const lightSurface = getComputedStyle(rail).getPropertyValue("--sf-surface");
    const lightBg = getComputedStyle(rail).getPropertyValue("--sf-bg");
    const lightAccent = getComputedStyle(rail).getPropertyValue("--sf-accent");
    const lightBtnBg = getComputedStyle(rail).getPropertyValue("--sf-btn-primary-bg");
    expect(lightSurface).not.toBe("");
    expect(lightAccent).not.toBe("");
    expect(rail.getAttribute("data-theme")).toBe("light");

    act(() => { applyThemeMode("dark"); });
    const expectedDarkSurface = resolvePalette("dark", true, DEFAULT_THEME_PALETTE).surface;
    await waitFor(() => expect(rail.getAttribute("data-theme")).toBe("dark"));
    await waitFor(() => expect(getComputedStyle(rail).getPropertyValue("--sf-surface")).toBe(expectedDarkSurface));
    expect(getComputedStyle(rail).getPropertyValue("--sf-surface")).not.toBe(lightSurface);

    act(() => { applyThemeMode("light"); setThemePreview(EXPLICIT_CUSTOM_PREVIEW); });
    await waitFor(() => expect(rail.getAttribute("data-theme")).toBe("light"));
    await waitFor(() => expect(getComputedStyle(rail).getPropertyValue("--sf-accent")).not.toBe(lightAccent));
    await waitFor(() => expect(getComputedStyle(rail).getPropertyValue("--sf-btn-primary-bg")).not.toBe(lightBtnBg));
    expect(getComputedStyle(rail).getPropertyValue("--sf-bg")).not.toBe(lightBg);
    // 清除预览：全链回到已保存调色板，不残留自定义值。
    act(() => { setThemePreview(null); });
    await waitFor(() => expect(getComputedStyle(rail).getPropertyValue("--sf-accent")).toBe(lightAccent));
    await waitFor(() => expect(getComputedStyle(rail).getPropertyValue("--sf-btn-primary-bg")).toBe(lightBtnBg));
    await waitFor(() => expect(getComputedStyle(rail).getPropertyValue("--sf-bg")).toBe(lightBg));
    await waitFor(() => expect(getComputedStyle(rail).getPropertyValue("--sf-surface")).toBe(lightSurface));
  });

  it("SessionForwardDialog dropdownPortal 打开时切暗色与显式自定义预览并清除，--sf-surface/--sf-accent 与 colorScheme 实时联动", async () => {
    installFetchMock();
    render(
      <SessionForwardDialog
        open selectedText="留白够" sourceLabel="当前会话选段" currentHostSessionId="sess-self"
        onClose={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByTestId("session-forward-trigger"));
    const dropdown = screen.getByTestId("session-forward-dropdown");
    expect(dropdown.hasAttribute("hidden")).toBe(false);
    expect(dropdown.style.colorScheme).toBe("light");
    await waitFor(() => expect(getComputedStyle(dropdown).getPropertyValue("--sf-surface")).not.toBe(""));
    const lightSurface = getComputedStyle(dropdown).getPropertyValue("--sf-surface");
    const lightAccent = getComputedStyle(dropdown).getPropertyValue("--sf-accent");
    const lightBg = getComputedStyle(dropdown).getPropertyValue("--sf-bg");
    expect(lightSurface).not.toBe("");
    expect(lightAccent).not.toBe("");
    expect(lightBg).not.toBe("");

    act(() => { applyThemeMode("dark"); });
    await waitFor(() => expect(dropdown.getAttribute("data-theme")).toBe("dark"));
    expect(dropdown.style.colorScheme).toBe("dark");
    await waitFor(() => expect(getComputedStyle(dropdown).getPropertyValue("--sf-surface")).not.toBe(lightSurface));
    expect(dropdown.hasAttribute("hidden")).toBe(false);

    act(() => { applyThemeMode("light"); setThemePreview(EXPLICIT_CUSTOM_PREVIEW); });
    await waitFor(() => expect(getComputedStyle(dropdown).getPropertyValue("--sf-accent")).not.toBe(lightAccent));
    await waitFor(() => expect(getComputedStyle(dropdown).getPropertyValue("--sf-bg")).not.toBe(lightBg));
    // 清除预览：下拉 portal 同步回到已保存调色板。
    act(() => { setThemePreview(null); });
    await waitFor(() => expect(getComputedStyle(dropdown).getPropertyValue("--sf-accent")).toBe(lightAccent));
    await waitFor(() => expect(getComputedStyle(dropdown).getPropertyValue("--sf-bg")).toBe(lightBg));
    await waitFor(() => expect(getComputedStyle(dropdown).getPropertyValue("--sf-surface")).toBe(lightSurface));
  });

  it("CompanionOrb 球层与 SelfSideTabView 活令牌随暗色切换更新；默认收起时 0 个 role=dialog", async () => {
    installFetchMock();
    const { container } = render(<CompanionOrb containerMode="fixed" />);
    const layer = screen.getByTestId("companion-orb-layer");
    expect(layer.style.pointerEvents).toBe("none");
    expect(container.querySelectorAll('[role="dialog"]')).toHaveLength(0);
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(0);
    await waitFor(() => expect(getComputedStyle(layer).getPropertyValue("--sf-surface")).not.toBe(""));
    const lightSurface = getComputedStyle(layer).getPropertyValue("--sf-surface");
    expect(lightSurface).not.toBe("");
    act(() => { applyThemeMode("dark"); });
    await waitFor(() => expect(layer.getAttribute("data-theme")).toBe("dark"));
    await waitFor(() => expect(getComputedStyle(layer).getPropertyValue("--sf-surface")).not.toBe(lightSurface));
  });
});

describe("IN-057 StarEntry：Octocat + 五角星 + Star N，右栏顶栏首尾结构不变", () => {
  it("非 rail 与 rail 触发按钮都含 github-mark 与 star-mark SVG，textContent 精确 Star 321", async () => {
    installFetchMock();
    render(
      <div>
        <StarEntry />
        <StarEntry variant="rail" />
      </div>,
    );
    const headerTrigger = screen.getByTestId("sf-github-star-trigger");
    const railTrigger = screen.getByTestId("sf-github-star-trigger-rail");
    for (const trigger of [headerTrigger, railTrigger]) {
      expect(trigger.getAttribute("aria-label")).toBe("给 SuperFish 点星");
      await waitFor(() => expect(trigger.textContent).toBe("Star 321"));
      expect(trigger.querySelector('[data-icon="github-mark"]')).toBeTruthy();
      expect(trigger.querySelector('[data-icon="star-mark"]')).toBeTruthy();
      const label = trigger.querySelector(".sf-star-entry-label") as HTMLElement;
      expect(label.style.fontSize).toBe("15px");
    }
  });

  it("右栏 .sfr-topbar 首尾子元素仍为 scope 按钮与 StarEntry 根节点，Star 卡片主按钮唯一", async () => {
    installFetchMock();
    const lib = {
      snapshot: vi.fn(async () => ({ items: [], projects: [], members: [], supported: true, sources: [] })),
      mutate: vi.fn(async () => ({ saved: true as const, id: "x" })),
      source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
      authorizeForSession: vi.fn(),
    };
    resetLibraryStores();
    const { getLibraryStore } = await import("../src/client/library-core/store.ts");
    getLibraryStore("p1", { client: lib as never });
    const store = createSidebarRailStore(makeRailMocks() as unknown as RailClient, { uuid: () => "r2" });
    await store.setSessionUid("s1");

    render(<SidebarRailView store={store} />);
    await screen.findByLabelText("资料分段");
    const topbar = document.querySelector(".sfr-topbar") as HTMLElement;
    expect(topbar).toBeTruthy();
    expect(topbar.firstElementChild).toBe(topbar.querySelector(".sfr-scope-button"));
    const starRoot = topbar.lastElementChild as HTMLElement;
    expect(starRoot.className).toContain("sf-star-entry-rail");
    expect(starRoot.parentElement).toBe(topbar);
    const trigger = starRoot.querySelector('[data-testid="sf-github-star-trigger-rail"]') as HTMLButtonElement;
    expect(trigger.querySelector('[data-icon="github-mark"]')).toBeTruthy();
    expect(trigger.querySelector('[data-icon="star-mark"]')).toBeTruthy();

    fireEvent.click(trigger);
    const card = await screen.findByTestId("sf-github-star-card-rail");
    expect(card.querySelectorAll(".sf-btn-primary")).toHaveLength(1);
    expect(card.querySelector(".sf-star-entry-close")?.textContent).toBe("×");
  });
});

describe("纯函数单测：中文类型、友好时间、来源导航解析与拖拽边界收敛", () => {
  it("outcomeKindLabel 把英文 kind 映射为中文类型且不泄露未知 ASCII key", () => {
    expect(outcomeKindLabel("image")).toBe("插画");
    expect(outcomeKindLabel("text")).toBe("文案");
    expect(outcomeKindLabel("video")).toBe("视频");
    expect(outcomeKindLabel("audio")).toBe("音频");
    expect(outcomeKindLabel("document")).toBe("文档");
    expect(outcomeKindLabel("unknown-xyz-kind")).toBe("作品");
    expect(outcomeKindLabel("手绘草图")).toBe("手绘草图");
  });

  it("formatOutcomeTime 输出今天/昨天/今年月日/跨年全格式，非法与空值安全处理", () => {
    const now = new Date(2026, 11, 30, 20, 0, 0);
    expect(formatOutcomeTime(new Date(2026, 11, 30, 11, 48).toISOString(), now)).toBe("今天 11:48");
    expect(formatOutcomeTime(new Date(2026, 11, 29, 9, 5).toISOString(), now)).toBe("昨天 09:05");
    expect(formatOutcomeTime(new Date(2026, 11, 12, 15, 30).toISOString(), now)).toBe("12月12日 15:30");
    expect(formatOutcomeTime(new Date(2025, 0, 3, 8, 7).toISOString(), now)).toBe("2025年1月3日 08:07");
    expect(formatOutcomeTime("not-a-date", now)).toBe("not-a-date");
    expect(formatOutcomeTime("", now)).toBe("");
  });

  it("成果展开渲染中文类型与 <time> 友好时间（保留 dateTime/title 原始时间），不出现 ISO 原文", async () => {
    installFetchMock();
    const version = {
      deliveryId: "dl-1", versionLabel: "v3.0", title: "暖金定稿候选", kind: "image",
      uri: "", summary: "收敛海雾边缘杂色", createdAt: "2026-12-30T11:48:00+08:00", previewKind: "text",
    };
    const state = createInitialRailState();
    state.outcomes = {
      ...state.outcomes,
      filter: "review",
      loading: false,
      items: [{ outcomeId: "o1", name: "晨雾蓝鲸主视觉插画", status: "review", updatedAt: version.createdAt, versions: [version] }] as never,
    };
    render(<OutcomesPane store={{} as never} state={state} />);
    fireEvent.click(document.querySelector(".sfr-outcome-row") as HTMLButtonElement);
    await waitFor(() => expect(document.querySelector("time")?.getAttribute("datetime")).toBe(version.createdAt));
    const timeEl = document.querySelector(".sfr-outcome-kind-time time") as HTMLTimeElement;
    expect(timeEl.getAttribute("title")).toBe(version.createdAt);
    expect(timeEl.textContent).not.toContain("2026-12-30T11:48");
    expect(timeEl.parentElement?.textContent).toContain("插画");
    expect(timeEl.parentElement?.textContent).not.toContain("类型：image");
  });

  it("resolveCompanionSourceTarget 解析 sessionId/superfish 深链/项目路径/外链/空兜底", () => {
    expect(resolveCompanionSourceTarget({ sessionId: "sess-9" })).toEqual({ kind: "session", sessionId: "sess-9" });
    expect(resolveCompanionSourceTarget({ jumpUrl: "superfish://session/sess_abc" })).toEqual({ kind: "session", sessionId: "sess_abc" });
    expect(resolveCompanionSourceTarget({ jumpUrl: "/superfish/v3/projects/yanwen-ep3?workline=poster" }))
      .toEqual({ kind: "project", key: "yanwen-ep3" });
    expect(resolveCompanionSourceTarget({ jumpUrl: "https://example.local/source/poster" }))
      .toEqual({ kind: "url", url: "https://example.local/source/poster" });
    expect(resolveCompanionSourceTarget({ sourceLabel: "仅标签" })).toEqual({ kind: "home" });
  });

  it("clampOrbDragOffset 保留正常拖拽位移并把极端拖拽收敛在视口内", () => {
    expect(clampOrbDragOffset(10, 20, 1024, 768)).toEqual({ x: 10, y: 20 });
    const farBottomRight = clampOrbDragOffset(99999, 99999, 1024, 768);
    expect(farBottomRight.x).toBeLessThanOrEqual(16);
    expect(farBottomRight.y).toBeLessThanOrEqual(124);
    const farTopLeft = clampOrbDragOffset(-99999, -99999, 1024, 768);
    expect(farTopLeft.x).toBeGreaterThanOrEqual(-(1024 - 80));
    expect(farTopLeft.y).toBeGreaterThanOrEqual(-(768 - 188));
  });
});
