// @vitest-environment jsdom
/**
 * 自定义主题编辑器定向验收（tree-e27239807914b8c0/p1-custom-theme-ui@v1 · m6x-theme-ui）。
 *
 * 依据 owner IN-2026-12-31-026：
 * 「官方主题先只保留这一套，同时允许用户自己创建主题并自由设置（提供预览，但不对低对比度阻塞用户确定）」。
 *
 * 使用真实 PrefsSection + CustomThemeEditor + theme-store 底层渲染与保存，
 * 拦截 globalThis.fetch（参照 tests/m6x-settings.test.tsx 的 installFetch 模式），不打真实网络。
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache, uiMemory } from "../src/client/cache.ts";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { PrefsSection } from "../src/client/pages/settings/PrefsSection.tsx";
import {
  findSettingItemByAnchor,
  searchSettingItems,
} from "../src/client/pages/settings/settingsItemIndex.ts";
import {
  DEFAULT_THEME_PALETTE,
  SLOT_KEYS,
  applyPreset,
  contrastRatio,
  effectiveSlots,
  effectiveTheme,
  paperFibreCss,
  resolveThemePalette,
  type PaletteMode,
  type ThemePalettePref,
} from "../src/shared/theme-colors.ts";
import {
  applyThemeMode,
  getThemeSnapshot,
  hydrateThemeFromOverview,
  resetThemeStoreForTests,
  setThemePreview,
  useResolvedPalette,
} from "../src/client/theme-store.ts";
import { tokensToCssVars } from "../src/client/theme.ts";
import { resetTypographySizeForTests } from "../src/client/typography-tokens.ts";
import type { SettingsOverviewDto, ThemeColorsSummaryDto } from "../src/client/api.ts";
import type { CSSProperties, ReactElement } from "react";

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;
const originalFetch = globalThis.fetch;
let handler: Handler = () => apiFail("not found");

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}
function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-31T10:00:00.000Z", durationMs: 1 } });
}
function apiFail(message: string, code = "M6X_FAIL", status = 404): Response {
  return jsonResponse(
    { ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-31T10:00:00.000Z", durationMs: 1 } },
    status,
  );
}

const TIPS = {
  tips: ["合法提示甲", "合法提示乙"],
  defaults: ["合法提示甲", "合法提示乙"],
  isCustom: true,
  updatedAt: "2026-12-31T10:00:00.000Z",
};

let posts: Array<{ path: string; body: Record<string, unknown> }> = [];
let currentPrefs: SettingsOverviewDto["prefs"] = {
  quietMode: false,
  autoAnswerQuestions: false,
  themeMode: "light",
};
let saveBehavior: "ok" | "fail-owner" | "saved-false" = "ok";

function summaryOf(pref: ThemePalettePref, source: "saved" | "default"): ThemeColorsSummaryDto {
  const resolved = resolveThemePalette(pref);
  return {
    pref: resolved,
    source,
    effective: {
      light: effectiveTheme(resolved, "light").tokens,
      dark: effectiveTheme(resolved, "dark").tokens,
    },
  };
}

function prefsWithCustom(pref: ThemePalettePref, source: "saved" | "default" = "saved"): SettingsOverviewDto["prefs"] {
  return {
    quietMode: false,
    autoAnswerQuestions: false,
    themeMode: "light",
    themeColors: summaryOf(pref, source),
  };
}

function overviewPayload() {
  return {
    executors: [],
    budgets: [],
    deciders: [],
    policies: [],
    audits: [],
    backups: [],
    prefs: currentPrefs,
  };
}

function themeColorPosts() {
  return posts.filter((p) => p.path.includes("/settings/theme-colors") && !p.path.includes("/reset"));
}
function themeResetPosts() {
  return posts.filter((p) => p.path.includes("/settings/theme-colors/reset"));
}

function defaultHandler(url: string, init?: RequestInit): Response {
  const method = (init?.method ?? "GET").toUpperCase();
  let body: Record<string, unknown> = {};
  if (method === "POST") {
    body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    posts.push({ path: url, body });
  }
  if (url.includes("/settings/overview")) return apiOk(overviewPayload());
  if (url.includes("/settings/prefs") && method === "POST") return apiOk({ saved: true });
  if (url.includes("/settings/theme-colors/reset") && method === "POST") {
    const mode = body.mode as "light" | "dark" | "all";
    const base = getThemeSnapshot().pref;
    const nextPref: ThemePalettePref =
      mode === "all"
        ? DEFAULT_THEME_PALETTE
        : resolveThemePalette({
            ...base,
            version: 1,
            basePreset: "sea",
            preset: "custom",
            light: mode === "light" ? {} : base.light,
            dark: mode === "dark" ? {} : base.dark,
          });
    return apiOk({
      saved: true,
      source: mode === "all" ? "default" : "saved",
      pref: resolveThemePalette(nextPref),
      effective: summaryOf(nextPref, "default").effective,
      updatedAt: "2026-12-31T10:10:00.000Z",
    });
  }
  if (url.includes("/settings/theme-colors") && method === "POST") {
    if (saveBehavior === "fail-owner") return apiFail("仅机主可保存配色", "OWNER_REQUIRED", 403);
    const { actor: _actor, ...paletteBody } = body;
    if (saveBehavior === "saved-false") {
      return apiOk({ saved: false, pref: paletteBody });
    }
    const savedPref = resolveThemePalette(paletteBody);
    return apiOk({
      saved: true,
      source: "saved",
      pref: savedPref,
      effective: summaryOf(savedPref, "saved").effective,
      updatedAt: "2026-12-31T10:05:00.000Z",
    });
  }
  if (url.includes("/loading-tips") && method === "GET") return apiOk(TIPS);
  if (url.includes("/loading-tips") && method === "POST") {
    return apiOk({ saved: true, tips: body.tips ?? TIPS.tips, updatedAt: TIPS.updatedAt });
  }
  return apiFail(`unexpected ${method} ${url}`);
}

beforeEach(() => {
  clearSuperfishCache();
  resetThemeStoreForTests();
  applyThemeMode("light");
  uiMemory.lastSettingsGroup = "prefs";
  resetTypographySizeForTests();
  posts = [];
  saveBehavior = "ok";
  currentPrefs = { quietMode: false, autoAnswerQuestions: false, themeMode: "light" };
  handler = defaultHandler;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  ) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  setThemePreview(null);
  resetThemeStoreForTests();
  globalThis.fetch = originalFetch;
  clearSuperfishCache();
  resetTypographySizeForTests();
});

/** Live consumer of the global theme store (same hook the app root uses to paint CSS vars). */
function GlobalPaletteProbe(): ReactElement {
  const tokens = useResolvedPalette("system");
  return (
    <div
      data-testid="global-palette-probe"
      data-bg={tokens.bg}
      data-ink={tokens.ink}
      data-accent={tokens.accent}
      data-grain={tokens.paperGrain}
      style={tokensToCssVars(tokens, "system") as CSSProperties}
    />
  );
}

function renderPrefs(over: Partial<Parameters<typeof PrefsSection>[0]> = {}) {
  const onThemeModeChange = over.onThemeModeChange ?? vi.fn();
  const onNotice = over.onNotice ?? vi.fn();
  const onError = over.onError ?? vi.fn();
  const onReload = over.onReload ?? vi.fn(async () => {});
  const prefs = "prefs" in over ? over.prefs! : currentPrefs;
  if (prefs) hydrateThemeFromOverview(prefs); // Same hydration SettingsPage performs on overview load.
  render(
    <FeedbackLayer>
      <GlobalPaletteProbe />
      <PrefsSection
        prefs={prefs}
        themeMode="light"
        onThemeModeChange={onThemeModeChange}
        onReload={onReload}
        onError={onError}
        onNotice={onNotice}
      />
    </FeedbackLayer>,
  );
  return { onThemeModeChange, onNotice, onError, onReload };
}

async function waitTipsReady(): Promise<void> {
  await waitFor(() => expect(screen.getAllByLabelText(/^提示文案 \d+$/)).toHaveLength(2));
}

function openEditorViaEntry(): HTMLElement {
  const entryBtn = screen.getByRole("button", { name: /基于晴海创建|编辑自定义主题/ });
  fireEvent.click(entryBtn);
  const panel = document.querySelector<HTMLElement>('[data-setting-anchor="prefs-custom-theme"]');
  expect(panel).toBeTruthy();
  return panel!;
}

function hexInput(mode: PaletteMode, slot: string): HTMLInputElement {
  const map: Record<string, string> = {
    bg: "页面背景",
    surface: "卡片底",
    ink: "主文字",
    ink2: "次要文字",
    accent: "强调色",
    border: "边框",
    hairline: "细线",
    sidebar: "侧栏",
  };
  const modeLabel = mode === "light" ? "亮色" : "暗色";
  return screen.getByLabelText(`${modeLabel}${map[slot]}色值`) as HTMLInputElement;
}

describe("m6x-custom-theme-ui · 自定义主题编辑器（IN-2026-12-31-026）", () => {
  it("入口位于界面主题之后、搜索索引可定位；展开后提供亮色/暗色 8 槽原生取色器与 hex 输入且不自动联网", async () => {
    renderPrefs();
    await waitTipsReady();

    // task-34 初始锚点序列完全不变（未展开时仅有 #prefs-custom-theme 入口行 id，供搜索深链定位）
    const initialAnchors = [...document.querySelectorAll("[data-setting-anchor]")].map((el) =>
      el.getAttribute("data-setting-anchor"),
    );
    expect(initialAnchors).toEqual([
      "prefs-theme",
      "prefs-font-size",
      "prefs-quiet",
      "prefs-auto-answer",
      "prefs-companion-orb",
      "prefs-loading-tips",
    ]);
    const themeAnchor = document.querySelector('[data-setting-anchor="prefs-theme"]')!;
    const fontAnchor = document.querySelector('[data-setting-anchor="prefs-font-size"]')!;
    const entryRow = document.getElementById("prefs-custom-theme")!;
    expect(themeAnchor.compareDocumentPosition(entryRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(entryRow.compareDocumentPosition(fontAnchor) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("button", { name: "基于晴海创建" })).toBeTruthy();

    // 搜索索引包含自定义主题，旧配色词仍然 0 命中
    expect(findSettingItemByAnchor("prefs-custom-theme")).toMatchObject({
      id: "prefs-custom-theme",
      group: "prefs",
      title: "自定义主题",
      anchor: "prefs-custom-theme",
    });
    expect(searchSettingItems("自定义主题").some((item) => item.id === "prefs-custom-theme")).toBe(true);
    expect(searchSettingItems("配色方案")).toHaveLength(0);
    expect(searchSettingItems("配色 预设")).toHaveLength(0);

    const postsBefore = posts.length;
    const panel = openEditorViaEntry();
    expect(posts.length).toBe(postsBefore); // 打开编辑器不自动发请求
    expect(themeAnchor.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(getThemeSnapshot().previewPref).toBeNull();

    const lightDefaults = effectiveSlots(DEFAULT_THEME_PALETTE, "light");
    for (const key of SLOT_KEYS) {
      const input = hexInput("light", key);
      expect(input.value.toLowerCase()).toBe(lightDefaults[key]!.toLowerCase());
      const picker = panel.querySelector<HTMLInputElement>(`[data-testid="custom-theme-color-light-${key}"]`)!;
      expect(picker.getAttribute("type")).toBe("color");
    }
    // 不使用原生 select 下拉（与 native-select 白名单纪律一致）
    expect(panel.querySelectorAll("select")).toHaveLength(0);

    fireEvent.click(screen.getByRole("tab", { name: "暗色" }));
    const darkDefaults = effectiveSlots(DEFAULT_THEME_PALETTE, "dark");
    for (const key of SLOT_KEYS) {
      expect(hexInput("dark", key).value.toLowerCase()).toBe(darkDefaults[key]!.toLowerCase());
    }
  });

  it("a) 改一槽颜色后 setThemePreview 生效：previewPref 与全局解析变量同步变化，且不持久化、不污染已保存 pref", async () => {
    renderPrefs();
    await waitTipsReady();
    openEditorViaEntry();
    const probe = screen.getByTestId("global-palette-probe");
    const previewCard = screen.getByTestId("custom-theme-preview");

    expect(probe.style.getPropertyValue("--sf-bg").toLowerCase()).toBe(
      effectiveSlots(DEFAULT_THEME_PALETTE, "light").bg!.toLowerCase(),
    );

    fireEvent.change(hexInput("light", "bg"), { target: { value: "#ffeedd" } });
    let snap = getThemeSnapshot();
    expect(snap.previewPref).not.toBeNull();
    expect(effectiveSlots(snap.previewPref!, "light").bg).toBe("#ffeedd");
    // 全局预览状态与 CSS 自定义属性同步变化
    expect(probe.getAttribute("data-bg")).toBe("#ffeedd");
    expect(probe.style.getPropertyValue("--sf-bg").toLowerCase()).toBe("#ffeedd");
    expect((previewCard as HTMLElement).style.backgroundColor.replace(/\s/g, "")).toMatch(/#ffeedd|rgb\(255,238,221\)/i);
    expect(screen.getByTestId("custom-theme-save-state").textContent).toContain("未保存");

    // 原生取色器改动同样回显到 hex 输入并进入全局预览
    fireEvent.change(screen.getByTestId("custom-theme-color-light-accent"), { target: { value: "#123456" } });
    expect(hexInput("light", "accent").value.toLowerCase()).toBe("#123456");
    snap = getThemeSnapshot();
    expect(effectiveSlots(snap.previewPref!, "light").accent).toBe("#123456");
    expect(probe.style.getPropertyValue("--sf-accent").toLowerCase()).toBe("#123456");

    // 暗色槽位与亮色相互独立
    fireEvent.click(screen.getByRole("tab", { name: "暗色" }));
    fireEvent.change(hexInput("dark", "bg"), { target: { value: "#101820" } });
    snap = getThemeSnapshot();
    expect(effectiveSlots(snap.previewPref!, "dark").bg).toBe("#101820");
    expect(effectiveSlots(snap.previewPref!, "light").bg).toBe("#ffeedd");

    // 未点保存绝不写入服务端，也不改动 store 的已保存 pref
    expect(themeColorPosts()).toHaveLength(0);
    expect(effectiveSlots(snap.pref, "light").bg).toBe(effectiveSlots(DEFAULT_THEME_PALETTE, "light").bg);
  });

  it("b) 低对比度不阻塞铁证：ink 接近 surface 时显示警告与各项 ratio/状态，保存按钮始终可点且确实保存成功", async () => {
    const { onNotice, onError, onReload } = renderPrefs();
    await waitTipsReady();
    openEditorViaEntry();

    // surface 默认 #ffffff，将 ink 设为极接近的 #fefefe（对比度约 1.02:1）
    fireEvent.change(hexInput("light", "ink"), { target: { value: "#fefefe" } });
    expect(hexInput("light", "ink").value).toBe("#fefefe");

    const panel = document.querySelector<HTMLElement>('[data-setting-anchor="prefs-custom-theme"]')!;
    const contrastBox = within(panel).getByLabelText("对比度体检");
    const inkSurfaceRow = contrastBox.querySelector('[data-contrast-id="ink-surface"]') as HTMLElement;
    expect(inkSurfaceRow).toBeTruthy();
    expect(inkSurfaceRow.getAttribute("data-status")).not.toBe("pass");
    expect(inkSurfaceRow.textContent).toMatch(/1\.\d+:1/); // 展示实际 ratio

    const warning = within(panel).getByTestId("custom-theme-contrast-warning");
    expect(warning.textContent).toContain("建议");
    expect(warning.textContent).toMatch(/不(会)?阻塞/);
    expect(contrastRatio(effectiveSlots(getThemeSnapshot().previewPref!, "light").ink!, "#ffffff")).toBeLessThan(2);

    const saveBtn = within(panel).getByRole("button", { name: "保存自定义主题" }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    expect(saveBtn.hasAttribute("disabled")).toBe(false);

    fireEvent.click(saveBtn);
    await waitFor(() => expect(themeColorPosts()).toHaveLength(1));
    const body = themeColorPosts()[0]!.body;
    expect(body.version).toBe(1);
    expect(body.basePreset).toBe("sea");
    expect(body.preset).toBe("custom");
    expect(body.actor).toBe("owner");
    expect((body.light as Record<string, string>).ink).toBe("#fefefe");

    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("已保存")));
    expect(onReload).toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalledWith(expect.objectContaining({ code: "OWNER_REQUIRED" }));

    // 底层保存成功后自动清空预览并应用返回值
    await waitFor(() => expect(getThemeSnapshot().previewPref).toBeNull());
    expect(getThemeSnapshot().source).toBe("saved");
    expect(effectiveSlots(getThemeSnapshot().pref, "light").ink).toBe("#fefefe");
  });

  it("c) 非法 hex 输入给出明确错误提示且不发出保存请求，改回合法 hex 后可正常保存", async () => {
    const { onError } = renderPrefs();
    await waitTipsReady();
    const panel = openEditorViaEntry();

    fireEvent.change(hexInput("light", "bg"), { target: { value: "#zzzzzz" } });
    fireEvent.change(hexInput("light", "ink"), { target: { value: "#12345" } });

    expect(hexInput("light", "bg").getAttribute("aria-invalid")).toBe("true");
    expect(hexInput("light", "ink").getAttribute("aria-invalid")).toBe("true");
    expect(within(panel).getByTestId("custom-theme-error-light-bg").textContent).toContain("颜色格式不正确");
    expect(within(panel).getByTestId("custom-theme-error-light-ink").textContent).toContain("#RRGGBB");

    const saveBtn = within(panel).getByRole("button", { name: "保存自定义主题" }) as HTMLButtonElement;
    fireEvent.click(saveBtn);

    expect(themeColorPosts()).toHaveLength(0); // 绝不发出保存请求
    const alertBox = within(panel).getByRole("alert");
    expect(alertBox.textContent).toMatch(/颜色(值)?格式不正确/);
    expect(onError).toHaveBeenLastCalledWith(expect.objectContaining({ code: "INVALID_THEME_COLOR_HEX" }));

    // 只修正其中一处仍无效、仍不发请求；全部合法后才允许保存
    fireEvent.change(hexInput("light", "ink"), { target: { value: "#112233" } });
    expect(within(panel).queryByTestId("custom-theme-error-light-ink")).toBeNull();
    fireEvent.click(saveBtn);
    expect(themeColorPosts()).toHaveLength(0);

    fireEvent.change(hexInput("light", "bg"), { target: { value: "#a1b2c3" } });
    expect(hexInput("light", "bg").getAttribute("aria-invalid")).toBeNull();
    fireEvent.click(saveBtn);
    await waitFor(() => expect(themeColorPosts()).toHaveLength(1));
    expect((themeColorPosts()[0]!.body.light as Record<string, string>).bg).toBe("#a1b2c3");
  });

  it("d) 恢复已保存配色：调用 setThemePreview(null) 回到已保存状态，草稿与输入同步还原且不写存储", async () => {
    const customPref = resolveThemePalette({
      version: 1,
      basePreset: "sea",
      preset: "custom",
      paperGrain: 0,
      light: { accent: "#aa2200" },
      dark: {},
    });
    currentPrefs = prefsWithCustom(customPref, "saved");
    const { onNotice } = renderPrefs({ prefs: currentPrefs });
    await waitTipsReady();

    const entry = screen.getByRole("button", { name: "编辑自定义主题" });
    fireEvent.click(entry);
    const panel = document.querySelector<HTMLElement>('[data-setting-anchor="prefs-custom-theme"]')!;
    expect(hexInput("light", "accent").value).toBe("#aa2200");

    fireEvent.change(hexInput("light", "accent"), { target: { value: "#00aa44" } });
    expect(getThemeSnapshot().previewPref).not.toBeNull();
    expect(effectiveSlots(getThemeSnapshot().previewPref!, "light").accent).toBe("#00aa44");
    expect(hexInput("light", "accent").value).toBe("#00aa44");

    fireEvent.click(within(panel).getByRole("button", { name: "恢复已保存配色" }));
    expect(getThemeSnapshot().previewPref).toBeNull();
    expect(hexInput("light", "accent").value).toBe("#aa2200");
    expect(effectiveSlots(getThemeSnapshot().pref, "light").accent).toBe("#aa2200");
    expect(themeColorPosts()).toHaveLength(0);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("已恢复已保存配色"));
  });

  it("e) 保存失败展示真实错误且草稿未清空（含 saved:false 兜底），重试可成功", async () => {
    saveBehavior = "fail-owner";
    const { onError, onNotice } = renderPrefs();
    await waitTipsReady();
    const panel = openEditorViaEntry();

    fireEvent.change(hexInput("light", "accent"), { target: { value: "#7a3cff" } });
    const saveBtn = within(panel).getByRole("button", { name: "保存自定义主题" });

    fireEvent.click(saveBtn);
    const alertBox = await within(panel).findByRole("alert");
    expect(alertBox.textContent).toContain("保存失败");
    expect(alertBox.textContent).toContain("仅机主可保存配色");
    expect(onError).toHaveBeenLastCalledWith({ code: "OWNER_REQUIRED", message: "仅机主可保存配色" });
    expect(hexInput("light", "accent").value).toBe("#7a3cff"); // 草稿未清空
    expect(effectiveSlots(getThemeSnapshot().previewPref!, "light").accent).toBe("#7a3cff");
    expect(themeColorPosts()).toHaveLength(1);
    expect(onNotice).not.toHaveBeenCalledWith(expect.stringContaining("已保存"));

    // saved !== true 响应同样视为未生效并保留草稿
    saveBehavior = "saved-false";
    fireEvent.click(saveBtn);
    await waitFor(() => expect(themeColorPosts()).toHaveLength(2));
    await waitFor(() => expect(within(panel).getByRole("alert").textContent).toContain("未生效"));
    expect(hexInput("light", "accent").value).toBe("#7a3cff");

    // 服务恢复后重试成功
    saveBehavior = "ok";
    fireEvent.click(saveBtn);
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("已保存")));
    expect(themeColorPosts()).toHaveLength(3);
    await waitFor(() => expect(getThemeSnapshot().previewPref).toBeNull());
  });

  it("恢复晴海默认支持 light/dark/all，必须二次确认范围后才调用 resetThemeColorsToServer", async () => {
    const customPref = resolveThemePalette({
      version: 1,
      basePreset: "sea",
      preset: "custom",
      paperGrain: 0,
      light: { accent: "#aa2200" },
      dark: { accent: "#123456" },
    });
    currentPrefs = prefsWithCustom(customPref, "saved");
    const { onNotice } = renderPrefs({ prefs: currentPrefs });
    await waitTipsReady();
    const panel = openEditorViaEntry();

    const scopeTabs = screen.getByRole("tablist", { name: "恢复晴海默认范围" });
    fireEvent.click(within(scopeTabs).getByRole("tab", { name: "仅暗色" }));
    fireEvent.click(within(panel).getByRole("button", { name: "恢复晴海默认" }));

    // 只展开确认框，未确认前绝不 POST
    const confirmBox = within(panel).getByTestId("custom-theme-reset-confirm");
    expect(confirmBox.textContent).toContain("暗色");
    expect(themeResetPosts()).toHaveLength(0);

    fireEvent.click(within(confirmBox).getByRole("button", { name: "确认恢复晴海默认" }));
    await waitFor(() => expect(themeResetPosts()).toHaveLength(1));
    expect(themeResetPosts()[0]!.body).toEqual({ mode: "dark", actor: "owner" });
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("晴海默认")));
    await waitFor(() => expect(getThemeSnapshot().pref.dark).toEqual({}));
    expect(hexInput("light", "accent").value).toBe("#aa2200"); // 仅恢复暗色时亮色保留

    // 全部范围恢复：light/dark 均回到晴海 vivid 默认
    fireEvent.click(within(scopeTabs).getByRole("tab", { name: "亮色+暗色" }));
    fireEvent.click(within(panel).getByRole("button", { name: "恢复晴海默认" }));
    fireEvent.click(within(panel).getByRole("button", { name: "确认恢复晴海默认" }));
    await waitFor(() => expect(themeResetPosts()).toHaveLength(2));
    expect(themeResetPosts()[1]!.body).toEqual({ mode: "all", actor: "owner" });
    await waitFor(() =>
      expect(hexInput("light", "accent").value.toLowerCase()).toBe(
        effectiveSlots(DEFAULT_THEME_PALETTE, "light").accent!.toLowerCase(),
      ),
    );
    fireEvent.click(screen.getByRole("tab", { name: "暗色" }));
    expect(hexInput("dark", "accent").value.toLowerCase()).toBe(
      effectiveSlots(DEFAULT_THEME_PALETTE, "dark").accent!.toLowerCase(),
    );
  });

  it("一键优化对比度仅在显式点击时调用并展示 changes；收起编辑器自动取消未保存预览", async () => {
    renderPrefs();
    await waitTipsReady();
    const panel = openEditorViaEntry();

    fireEvent.change(hexInput("light", "ink"), { target: { value: "#fefefe" } });
    // 未显式点击前绝不自动调 autoFixDraft
    expect(hexInput("light", "ink").value).toBe("#fefefe");
    expect(within(panel).queryByTestId("custom-theme-fix-changes")).toBeNull();

    fireEvent.click(within(panel).getByRole("button", { name: "一键优化对比度" }));
    const changesBox = within(panel).getByTestId("custom-theme-fix-changes");
    expect(changesBox.textContent).toContain("已把");
    const optimizedInk = hexInput("light", "ink").value;
    expect(optimizedInk.toLowerCase()).not.toBe("#fefefe");
    expect(contrastRatio(optimizedInk, effectiveSlots(getThemeSnapshot().previewPref!, "light").surface!)).toBeGreaterThanOrEqual(4.5);
    // 优化结果也立即进入实时预览
    expect(effectiveSlots(getThemeSnapshot().previewPref!, "light").ink).toBe(optimizedInk);

    expect(getThemeSnapshot().previewPref).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "收起编辑器" }));
    expect(document.querySelector('[data-setting-anchor="prefs-custom-theme"]')).toBeNull();
    expect(getThemeSnapshot().previewPref).toBeNull();
  });
});

describe("p2-theme-paper-grain · 纸纹调节控件与全链路预览/保存/恢复", () => {
  function grainSlider(): HTMLInputElement {
    return screen.getByTestId("custom-theme-paper-grain") as HTMLInputElement;
  }

  it("纸纹控件为 0–60 step=1 整数滑块、标签与当前值均 15px；仅调纸纹实时全站预览、0/60 边界与恢复已保存", async () => {
    const customPref = resolveThemePalette({
      version: 1,
      basePreset: "sea",
      preset: "custom",
      paperGrain: 18,
      light: { accent: "#aa2200" },
      dark: {},
    });
    currentPrefs = prefsWithCustom(customPref, "saved");
    const { onNotice } = renderPrefs({ prefs: currentPrefs });
    await waitTipsReady();

    expect(screen.getByTestId("global-palette-probe").getAttribute("data-grain")).toBe("18");
    fireEvent.click(screen.getByRole("button", { name: "编辑自定义主题" }));
    const panel = document.querySelector<HTMLElement>('[data-setting-anchor="prefs-custom-theme"]')!;

    const slider = grainSlider();
    expect(slider.getAttribute("type")).toBe("range");
    expect(slider.min).toBe("0");
    expect(slider.max).toBe("60");
    expect(slider.step).toBe("1");
    expect(slider.value).toBe("18");

    const label = panel.querySelector(`label[for="${slider.id}"]`) as HTMLLabelElement;
    expect(label).toBeTruthy();
    expect(label.textContent).toBe("纸纹强度");
    expect(label.style.fontSize).toBe("15px");
    expect(window.getComputedStyle(label).fontSize).toBe("15px");
    expect(screen.getByLabelText("纸纹强度")).toBe(slider);

    const valueEl = within(panel).getByTestId("custom-theme-paper-grain-value");
    expect(valueEl.textContent).toBe("18");
    expect(valueEl.style.fontSize).toBe("15px");
    expect(window.getComputedStyle(valueEl).fontSize).toBe("15px");

    // 8 槽与原生 select 纪律不变。
    expect(panel.querySelectorAll("[data-slot]")).toHaveLength(8);
    expect(SLOT_KEYS).toHaveLength(8);
    expect(panel.querySelectorAll("select")).toHaveLength(0);

    const probe = screen.getByTestId("global-palette-probe");
    const postsBefore = themeColorPosts().length;

    // 仅把纸纹从已保存 18 调到 0：预览保留（previewPref 非 null）、全局纸纹变量归零，已保存值不动。
    fireEvent.change(slider, { target: { value: "0" } });
    let snap = getThemeSnapshot();
    expect(snap.previewPref).not.toBeNull();
    expect(snap.previewPref!.paperGrain).toBe(0);
    expect(snap.pref.paperGrain).toBe(18);
    expect(valueEl.textContent).toBe("0");
    expect(slider.getAttribute("aria-valuenow")).toBe("0");
    expect(probe.getAttribute("data-grain")).toBe("0");
    expect(probe.style.getPropertyValue("--folio-fibre")).toBe(paperFibreCss(0));
    expect(within(panel).getByTestId("custom-theme-save-state").textContent).toContain("未保存");
    expect(themeColorPosts()).toHaveLength(postsBefore);

    // 调到 60：全局 --folio-fibre 实时切为 SVG 纸纹，草稿原有 hex 色不受影响。
    fireEvent.change(grainSlider(), { target: { value: "60" } });
    snap = getThemeSnapshot();
    expect(snap.previewPref).not.toBeNull();
    expect(snap.previewPref!.paperGrain).toBe(60);
    expect(valueEl.textContent).toBe("60");
    expect(probe.getAttribute("data-grain")).toBe("60");
    expect(probe.style.getPropertyValue("--folio-fibre")).toBe(paperFibreCss(60));
    expect(probe.style.getPropertyValue("--folio-fibre")).toContain("data:image/svg+xml");
    expect(hexInput("light", "accent").value.toLowerCase()).toBe("#aa2200");

    // 随后改颜色槽也不丢已调纸纹。
    fireEvent.change(hexInput("light", "bg"), { target: { value: "#101820" } });
    snap = getThemeSnapshot();
    expect(snap.previewPref!.paperGrain).toBe(60);
    expect(snap.previewPref!.light.bg).toBe("#101820");
    expect(probe.getAttribute("data-grain")).toBe("60");

    // 越界输入经控件收敛到 0/60 整数边界。
    fireEvent.change(grainSlider(), { target: { value: "999" } });
    expect(getThemeSnapshot().previewPref!.paperGrain).toBe(60);
    fireEvent.change(grainSlider(), { target: { value: "-5" } });
    expect(getThemeSnapshot().previewPref!.paperGrain).toBe(0);

    // 恢复已保存配色：previewPref=null，草稿/滑块/全局纸纹一起回到已保存 18，不发任何写请求。
    fireEvent.click(within(panel).getByRole("button", { name: "恢复已保存配色" }));
    snap = getThemeSnapshot();
    expect(snap.previewPref).toBeNull();
    expect(grainSlider().value).toBe("18");
    expect(valueEl.textContent).toBe("18");
    expect(probe.getAttribute("data-grain")).toBe("18");
    expect(probe.style.getPropertyValue("--folio-fibre")).toBe(paperFibreCss(18));
    expect(hexInput("light", "accent").value.toLowerCase()).toBe("#aa2200");
    expect(themeColorPosts()).toHaveLength(postsBefore);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("已恢复已保存配色"));
  });

  it("仅纸纹差保存 60→重开水合→恢复仍保留，0 再保存生效；一键优化保留纸纹；低对比度不阻塞；legacy 预览仍退役", async () => {
    const { onNotice, onReload } = renderPrefs();
    await waitTipsReady();
    openEditorViaEntry();
    const probe = screen.getByTestId("global-palette-probe");
    expect(grainSlider().value).toBe("0");

    // 完全不碰 8 槽，只调纸纹到 60 后保存（上行严格校验后 light/dark 稀疏化为 {}）。
    fireEvent.change(grainSlider(), { target: { value: "60" } });
    expect(getThemeSnapshot().previewPref?.paperGrain).toBe(60);
    expect(probe.getAttribute("data-grain")).toBe("60");

    const panel = document.querySelector<HTMLElement>('[data-setting-anchor="prefs-custom-theme"]')!;
    fireEvent.click(within(panel).getByRole("button", { name: "保存自定义主题" }));
    await waitFor(() => expect(themeColorPosts()).toHaveLength(1));
    const body = themeColorPosts()[0]!.body;
    expect(body).toMatchObject({ version: 1, basePreset: "sea", preset: "custom", paperGrain: 60, actor: "owner" });
    expect(body.light).toEqual({});
    expect(body.dark).toEqual({});

    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("已保存")));
    expect(onReload).toHaveBeenCalled();
    await waitFor(() => expect(getThemeSnapshot().previewPref).toBeNull());
    expect(getThemeSnapshot().pref.paperGrain).toBe(60);
    expect(probe.getAttribute("data-grain")).toBe("60");
    expect(probe.style.getPropertyValue("--folio-fibre")).toBe(paperFibreCss(60));
    expect(grainSlider().value).toBe("60");

    // 改草稿再恢复已保存配色 → 回到已保存的 60。
    fireEvent.change(grainSlider(), { target: { value: "10" } });
    expect(probe.getAttribute("data-grain")).toBe("10");
    fireEvent.click(within(panel).getByRole("button", { name: "恢复已保存配色" }));
    expect(grainSlider().value).toBe("60");
    expect(probe.getAttribute("data-grain")).toBe("60");

    // 模拟重新进入页面：从服务端已保存 pref 重新水合并挂载编辑器，纸纹 60 仍在。
    const savedCanonical = getThemeSnapshot().pref;
    cleanup();
    resetThemeStoreForTests();
    currentPrefs = prefsWithCustom(savedCanonical, "saved");
    const secondRender = renderPrefs({ prefs: currentPrefs });
    await waitTipsReady();
    fireEvent.click(screen.getByRole("button", { name: "编辑自定义主题" }));
    const panel2 = document.querySelector<HTMLElement>('[data-setting-anchor="prefs-custom-theme"]')!;
    expect(grainSlider().value).toBe("60");
    expect(screen.getByTestId("global-palette-probe").getAttribute("data-grain")).toBe("60");

    // 低对比度只提醒不阻塞，与纸纹 37 一起调整/优化均保留纸纹。
    fireEvent.change(hexInput("light", "ink"), { target: { value: "#fefefe" } });
    fireEvent.change(grainSlider(), { target: { value: "37" } });
    const contrastBox = within(panel2).getByLabelText("对比度体检");
    expect(Number(contrastBox.getAttribute("data-nonpass-count"))).toBeGreaterThan(0);
    fireEvent.click(within(panel2).getByRole("button", { name: "一键优化对比度" }));
    expect(grainSlider().value).toBe("37");
    expect(getThemeSnapshot().previewPref?.paperGrain).toBe(37);
    expect(hexInput("light", "ink").value).not.toBe("#fefefe");
    expect(within(panel2).getByTestId("custom-theme-fix-changes").textContent).toContain("已把");

    const saveBtn = within(panel2).getByRole("button", { name: "保存自定义主题" }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
    // 恢复已保存后默认颜色直接一键优化（无颜色改动）也不丢纸纹 60。
    fireEvent.click(within(panel2).getByRole("button", { name: "恢复已保存配色" }));
    expect(getThemeSnapshot().previewPref).toBeNull();
    fireEvent.click(within(panel2).getByRole("button", { name: "一键优化对比度" }));
    expect(grainSlider().value).toBe("60");
    expect(getThemeSnapshot().previewPref?.paperGrain).toBe(60);
    expect(within(panel2).getByTestId("custom-theme-fix-changes").textContent).toContain("无需调整");

    // legacy warm 预览仍被拒绝（previewPref=null），已保存自定义纸纹 60 不受影响、不会冒出 warm 的 45。
    act(() => setThemePreview(applyPreset("warm")));
    expect(getThemeSnapshot().previewPref).toBeNull();
    expect(screen.getByTestId("global-palette-probe").getAttribute("data-grain")).toBe("60");
    act(() => setThemePreview(null));

    // 纸纹调回 0 保存，服务端与全局同步回到无纸纹。
    fireEvent.change(grainSlider(), { target: { value: "0" } });
    fireEvent.click(saveBtn);
    await waitFor(() => expect(themeColorPosts()).toHaveLength(2));
    expect(themeColorPosts()[1]!.body.paperGrain).toBe(0);
    await waitFor(() => expect(secondRender.onNotice).toHaveBeenCalledWith(expect.stringContaining("已保存")));
    await waitFor(() => expect(getThemeSnapshot().previewPref).toBeNull());
    expect(getThemeSnapshot().pref.paperGrain).toBe(0);
    expect(screen.getByTestId("global-palette-probe").getAttribute("data-grain")).toBe("0");
    expect(grainSlider().value).toBe("0");
  });
});
