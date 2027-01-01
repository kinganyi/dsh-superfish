// @vitest-environment jsdom
/**
 * 设置 → 交互偏好「加载提示文案」可视化编辑入口
 * (`tests/v3-fb-r42-loading-tips-editor.test.tsx`, jsdom).
 *
 * m6x 迁移（p1-settings@v1）：提示上限改为 2–20 个可见字（不计空白、标点计入，
 * countTipVisibleChars 唯一口径）；读取宽松（旧 21–80 字自定义行原样展示并标红，绝不静默丢弃），
 * 保存严格；控件统一 SfTextarea / SfButton（恢复默认二段确认在同体系内）。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
  superfishApi: {},
}));

import { LoadingTipsSection } from "../src/client/pages/settings/LoadingTipsSection.tsx";
import { PrefsSection } from "../src/client/pages/settings/PrefsSection.tsx";
import { SettingsPage } from "../src/client/pages/SettingsPage.tsx";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import {
  SETTING_SEARCH_ITEMS,
  findSettingItemByAnchor,
  searchSettingItems,
} from "../src/client/pages/settings/settingsItemIndex.ts";
import { LOADING_STYLES_ATTR } from "../src/client/components/loading-styles.ts";
import { resetTypographySizeForTests } from "../src/client/typography-tokens.ts";
import {
  BUILTIN_LOADING_TIPS,
  LOADING_TIPS_MAX_ITEMS,
  LOADING_TIPS_MAX_LENGTH,
  countTipVisibleChars,
} from "../src/shared/loading-tips.ts";

type Payload = { tips: string[]; defaults: string[]; isCustom: boolean; updatedAt: string | null };
type SaveData = { saved: boolean; tips: string[]; updatedAt: string };
type ApiResult<T> =
  | { ok: true; data: T; durationMs: number; ts: string }
  | { ok: false; code: string; message: string };

function ok<T>(data: T): ApiResult<T> {
  return { ok: true, data, durationMs: 1, ts: "2026-12-31T06:00:00.000Z" };
}
function fail(code: string, message: string): ApiResult<never> {
  return { ok: false, code, message };
}
function payload(tips: readonly string[], isCustom = true): ApiResult<Payload> {
  return ok({ tips: [...tips], defaults: [...BUILTIN_LOADING_TIPS], isCustom, updatedAt: "2026-12-31T06:00:00.000Z" });
}
function saveOk(tips: readonly string[]): ApiResult<SaveData> {
  return ok({ saved: true, tips: [...tips], updatedAt: "2026-12-31T06:05:00.000Z" });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

interface ApiHandlers {
  readonly get?: () => ApiResult<Payload> | Promise<ApiResult<Payload>>;
  readonly post?: (body: { tips?: unknown; actor?: unknown } | null) => ApiResult<SaveData> | Promise<ApiResult<SaveData>>;
  readonly reset?: () => ApiResult<SaveData> | Promise<ApiResult<SaveData>>;
}

function installApi(handlers: ApiHandlers = {}): void {
  apiMock.fetchSuperfish.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (path === "/settings/overview" && method === "GET") {
      return ok({ executors: [], budgets: [], deciders: [], policies: [], audits: [], backups: [], prefs: { quietMode: false, themeMode: "auto" } });
    }
    if (path === "/loading-tips" && method === "GET") {
      return handlers.get ? handlers.get() : payload(["自定义提示甲", "自定义提示乙"]);
    }
    if (path === "/loading-tips" && method === "POST") {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { tips?: unknown; actor?: unknown }) : null;
      if (handlers.post) return handlers.post(body);
      return saveOk(Array.isArray(body?.tips) ? body.tips.map(String) : []);
    }
    if (path === "/loading-tips/reset" && method === "POST") {
      return handlers.reset ? handlers.reset() : saveOk(BUILTIN_LOADING_TIPS);
    }
    return fail("HTTP_404", `unexpected ${method} ${path}`);
  });
}

function postCalls(): Array<{ path: string; body: Record<string, unknown> }> {
  return apiMock.fetchSuperfish.mock.calls
    .filter((call) => String((call[1] as { method?: string } | undefined)?.method ?? "GET").toUpperCase() === "POST")
    .map((call) => ({
      path: String(call[0]),
      body: JSON.parse(String((call[1] as { body?: string } | undefined)?.body ?? "null")) as Record<string, unknown>,
    }));
}

function rowInputs(): HTMLTextAreaElement[] {
  return screen.getAllByLabelText(/^提示文案 \d+$/) as HTMLTextAreaElement[];
}

function previewTipText(): string {
  return document.querySelector('[data-testid="loading-tips-preview"] .sf-loading-tip-text')?.textContent ?? "";
}

function renderSection(over: { onNotice?: ReturnType<typeof vi.fn>; onError?: ReturnType<typeof vi.fn> } = {}) {
  const onNotice = over.onNotice ?? vi.fn();
  const onError = over.onError ?? vi.fn();
  const view = render(<LoadingTipsSection onNotice={onNotice} onError={onError} />);
  return { view, onNotice, onError };
}

beforeEach(() => {
  apiMock.fetchSuperfish.mockReset();
  resetTypographySizeForTests();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetTypographySizeForTests();
  document.head.querySelectorAll(`style[${LOADING_STYLES_ATTR}]`).forEach((node) => node.remove());
});

describe("m6x 加载提示文案编辑器 · 加载、预览与保存", () => {
  it("挂载即 GET /loading-tips：读取中显示统一 inline 加载态，成功后把保存的文案渲染到 SfTextarea", async () => {
    const gate = deferred<ApiResult<Payload>>();
    installApi({ get: () => gate.promise });
    renderSection();

    const loading = document.querySelector('[data-sf-loading="inline"]');
    expect(loading).toBeTruthy();
    expect(loading?.textContent).toContain("正在读取加载提示文案…");
    expect(screen.queryAllByLabelText(/^提示文案 \d+$/)).toHaveLength(0);
    expect(apiMock.fetchSuperfish.mock.calls.map((call) => call[0])).toEqual(["/loading-tips", "/loading-tips"]);
    expect(postCalls()).toHaveLength(0);

    await act(async () => {
      gate.resolve(payload(["保存的提示甲", "保存的提示乙", "保存的提示丙"]));
      await gate.promise;
    });
    await waitFor(() => expect(screen.getAllByLabelText(/^提示文案 \d+$/)).toHaveLength(3));
    expect(rowInputs().map((el) => el.value)).toEqual(["保存的提示甲", "保存的提示乙", "保存的提示丙"]);
    expect(rowInputs()[0]!.className).toContain("sf-ui-textarea");
    expect(document.querySelector('[data-sf-loading="inline"]')).toBeNull();
    expect(document.querySelector('[data-setting-anchor="prefs-loading-tips"]')).toBeTruthy();
    expect(document.querySelector('[data-setting-anchor="prefs-loading-tips"]')?.textContent).toContain("加载提示文案");
    expect(document.querySelector('[data-setting-anchor="prefs-loading-tips"]')?.textContent).toContain("每条最多 20 个可见字");
  });

  it("预览区是真实 SfLoading（block 金鲸 + 小提示），点「换一句」立即换成另一条", async () => {
    installApi({ get: () => payload(["预览提示甲", "预览提示乙", "预览提示丙"]) });
    renderSection();
    await waitFor(() => expect(rowInputs()).toHaveLength(3));

    const preview = document.querySelector('[data-testid="loading-tips-preview"]') as HTMLElement | null;
    expect(preview).toBeTruthy();
    expect(preview!.getAttribute("data-sf-loading")).toBe("block");
    expect(preview!.querySelector("svg.sf-orca-logo")).not.toBeNull();
    expect(preview!.querySelector(".sf-loading-label")?.textContent).toBe("正在加载…");
    expect(preview!.querySelector(".sf-loading-tip-label")?.textContent).toBe("小提示");
    const first = previewTipText();
    expect(["预览提示甲", "预览提示乙", "预览提示丙"]).toContain(first);

    fireEvent.click(screen.getByRole("button", { name: "换一句" }));
    const second = previewTipText();
    expect(second).not.toBe(first);
    let previous = second;
    for (let i = 0; i < 6; i += 1) {
      fireEvent.click(screen.getByRole("button", { name: "换一句" }));
      const now = previewTipText();
      expect(["预览提示甲", "预览提示乙", "预览提示丙"]).toContain(now);
      expect(now).not.toBe(previous);
      previous = now;
    }
  });

  it("编辑第 1 条并保存：POST /loading-tips 带 actor owner 与编辑后的 tips，保存中禁用，成功后提示并回填归一化文案", async () => {
    installApi({ get: () => payload(["原标题甲", "原标题乙"]) });
    const { onNotice, onError } = renderSection();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));

    expect(previewTipText()).toBe("原标题甲");
    fireEvent.change(rowInputs()[0]!, { target: { value: "  改后的第一条   提示 " } });
    expect(previewTipText()).toBe("改后的第一条 提示");

    const gate = deferred<ApiResult<SaveData>>();
    installApi({ post: () => gate.promise });
    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));

    const saveButton = screen.getByTestId("loading-tips-save") as HTMLButtonElement;
    await waitFor(() => expect(saveButton.disabled).toBe(true));
    expect(saveButton.getAttribute("aria-busy")).toBe("true");
    expect(saveButton.textContent).toContain("正在保存…");
    expect(rowInputs()[0]!.disabled).toBe(true);
    let posts = postCalls();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe("/loading-tips");
    expect(posts[0]!.body).toEqual({ tips: ["改后的第一条 提示", "原标题乙"], actor: "owner" });

    await act(async () => {
      gate.resolve(saveOk(["改后的第一条 提示", "原标题乙"]));
      await gate.promise;
    });
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("加载提示文案已保存，下次加载时生效。"));
    expect(onNotice).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenLastCalledWith(null);
    expect(rowInputs().map((el) => el.value)).toEqual(["改后的第一条 提示", "原标题乙"]);
    expect(saveButton.disabled).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("后端保存失败：如实显示后端 message（role=alert），不报成功、不改草稿", async () => {
    installApi({
      get: () => payload(["保留提示甲", "保留提示乙"]),
      post: () => fail("OWNER_REQUIRED", "仅机主可操作"),
    });
    const { onNotice, onError } = renderSection();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));
    fireEvent.change(rowInputs()[0]!, { target: { value: "修改后的提示甲" } });
    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("保存失败");
    expect(alert.textContent).toContain("仅机主可操作");
    expect(onNotice).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith({ code: "OWNER_REQUIRED", message: "仅机主可操作" });
    expect(rowInputs()[0]!.value).toBe("修改后的提示甲");
    expect((screen.getByTestId("loading-tips-save") as HTMLButtonElement).disabled).toBe(false);
  });

  it("新增空条目 / 超 20 个可见字 / 空格稀释 / 重复文案：保存被拦且不发 POST；改正后才 POST", async () => {
    expect(LOADING_TIPS_MAX_LENGTH).toBe(20);
    installApi({ get: () => payload(["合法提示甲", "合法提示乙"]) });
    const { onNotice } = renderSection();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));

    fireEvent.click(screen.getByRole("button", { name: "新增一条" }));
    await waitFor(() => expect(rowInputs()).toHaveLength(3));
    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));
    let alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("第 3 条文案还是空的");
    expect(postCalls()).toHaveLength(0);

    // 20 个可见字夹空格仍按 20 计（通过）；21 个可见字夹空格必须被拦（反例）。
    const twentyWithSpace = "字".repeat(10) + "  " + "字".repeat(10);
    expect(countTipVisibleChars(twentyWithSpace)).toBe(20);
    fireEvent.change(rowInputs()[2]!, { target: { value: twentyWithSpace } });
    expect(rowInputs()[2]!.closest("[data-loading-tip-row]")?.textContent).toContain("20/20");
    expect(rowInputs()[2]!.getAttribute("aria-invalid")).toBeNull();

    const over = "字".repeat(10) + "  " + "字".repeat(11);
    fireEvent.change(rowInputs()[2]!, { target: { value: over } });
    const rowText = rowInputs()[2]!.closest("[data-loading-tip-row]")?.textContent ?? "";
    expect(rowText).toContain("21/20");
    expect(rowInputs()[2]!.getAttribute("aria-invalid")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));
    alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("第 3 条文案需要 2–20 个字（不计空格），当前 21 个字。");
    expect(postCalls()).toHaveLength(0);

    fireEvent.change(rowInputs()[2]!, { target: { value: "合法提示甲" } });
    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));
    alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("第 3 条与第 1 条文案重复");
    expect(postCalls()).toHaveLength(0);

    fireEvent.change(rowInputs()[2]!, { target: { value: "新增的合法提示丙" } });
    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    expect(postCalls()[0]!.body).toEqual({
      tips: ["合法提示甲", "合法提示乙", "新增的合法提示丙"],
      actor: "owner",
    });
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("加载提示文案已保存，下次加载时生效。"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("读取宽松：存量 25 字自定义行原样展示、标红且保存被拦；精简后才 POST —— 不静默丢用户数据", async () => {
    const legacy = "这是一条超过二十个字的旧版本自定义提示文案啊啊";
    expect(countTipVisibleChars(legacy)).toBeGreaterThan(20);
    expect(countTipVisibleChars(legacy)).toBeLessThanOrEqual(80);
    installApi({ get: () => payload([legacy, "短句甲"]) });
    const { onNotice } = renderSection();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));
    expect(rowInputs()[0]!.value).toBe(legacy);
    expect(rowInputs()[0]!.getAttribute("aria-invalid")).toBe("true");
    expect(rowInputs()[0]!.closest("[data-loading-tip-row]")?.textContent).toContain(`${countTipVisibleChars(legacy)}/20`);

    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("2–20 个字（不计空格）");
    expect(postCalls()).toHaveLength(0);

    fireEvent.change(rowInputs()[0]!, { target: { value: "精简后的短句" } });
    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    expect(postCalls()[0]!.body).toEqual({ tips: ["精简后的短句", "短句甲"], actor: "owner" });
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("加载提示文案已保存，下次加载时生效。"));
  });

  it("新增一条追加空输入框并把焦点移过去；删除后列表减少；只剩 1 条时删除按钮禁用", async () => {
    installApi({ get: () => payload(["甲乙提示", "丙丁提示"]) });
    renderSection();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));

    fireEvent.click(screen.getByRole("button", { name: "新增一条" }));
    await waitFor(() => expect(rowInputs()).toHaveLength(3));
    const added = screen.getByLabelText("提示文案 3") as HTMLTextAreaElement;
    expect(added.value).toBe("");
    expect(document.activeElement).toBe(added);
    fireEvent.change(added, { target: { value: "戊己提示" } });

    fireEvent.click(screen.getByRole("button", { name: "删除第 2 条文案" }));
    await waitFor(() => expect(rowInputs()).toHaveLength(2));
    expect(rowInputs().map((el) => el.value)).toEqual(["甲乙提示", "戊己提示"]);

    fireEvent.click(screen.getByRole("button", { name: "删除第 2 条文案" }));
    await waitFor(() => expect(rowInputs()).toHaveLength(1));
    const lastDelete = screen.getByRole("button", { name: "删除第 1 条文案" }) as HTMLButtonElement;
    expect(lastDelete.disabled).toBe(true);
    fireEvent.click(lastDelete);
    expect(rowInputs()).toHaveLength(1);
  });

  it("已有 60 条时：新增按钮禁用并显示上限提示，末尾一条仍可编辑", async () => {
    const sixty = Array.from({ length: LOADING_TIPS_MAX_ITEMS }, (_, i) => `第 ${i + 1} 条测试提示`);
    installApi({ get: () => payload(sixty) });
    renderSection();
    await waitFor(() => expect(rowInputs()).toHaveLength(LOADING_TIPS_MAX_ITEMS));
    const add = screen.getByTestId("loading-tips-add") as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    expect(screen.getByText(/已达到 60 条上限/)).toBeTruthy();
    expect(rowInputs()[LOADING_TIPS_MAX_ITEMS - 1]!.disabled).toBe(false);
  });
});

describe("m6x 加载提示文案编辑器 · 恢复默认与加载失败", () => {
  it("恢复默认文案：同体系二段确认后 POST /loading-tips/reset {actor:'owner'}，草稿回到默认列表并提示", async () => {
    installApi({ get: () => payload(["自定义甲", "自定义乙"]), reset: () => saveOk(BUILTIN_LOADING_TIPS) });
    const { onNotice, onError } = renderSection();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));

    const trigger = screen.getByRole("button", { name: "恢复默认文案" });
    fireEvent.click(trigger);
    expect(postCalls()).toHaveLength(0);
    const confirm = screen.getByRole("button", { name: "确认恢复默认" });
    expect(postCalls()).toHaveLength(0);
    expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
    fireEvent.click(confirm);

    await waitFor(() => expect(postCalls()).toHaveLength(1));
    expect(postCalls()[0]!.path).toBe("/loading-tips/reset");
    expect(postCalls()[0]!.body).toEqual({ actor: "owner" });
    await waitFor(() => expect(rowInputs()).toHaveLength(BUILTIN_LOADING_TIPS.length));
    expect(rowInputs()[0]!.value).toBe(BUILTIN_LOADING_TIPS[0]);
    expect(rowInputs()[BUILTIN_LOADING_TIPS.length - 1]!.value).toBe(BUILTIN_LOADING_TIPS[BUILTIN_LOADING_TIPS.length - 1]);
    expect(previewTipText()).toBe(BUILTIN_LOADING_TIPS[0]);
    expect(onNotice).toHaveBeenCalledWith("已恢复默认加载提示文案。");
    expect(onError).toHaveBeenLastCalledWith(null);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("恢复默认失败：如实显示后端 message（role=alert），草稿保持不变、不报成功", async () => {
    installApi({
      get: () => payload(["自定义甲", "自定义乙"]),
      reset: () => fail("OWNER_REQUIRED", "仅机主可操作"),
    });
    const { onNotice, onError } = renderSection();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));

    fireEvent.click(screen.getByRole("button", { name: "恢复默认文案" }));
    fireEvent.click(screen.getByRole("button", { name: "确认恢复默认" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("恢复默认失败");
    expect(alert.textContent).toContain("仅机主可操作");
    expect(onNotice).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith({ code: "OWNER_REQUIRED", message: "仅机主可操作" });
    expect(rowInputs().map((el) => el.value)).toEqual(["自定义甲", "自定义乙"]);
  });

  it("加载失败显示真实错误与「重试」，不把空数组当成功；重试成功后渲染文案", async () => {
    let mode: "fail" | "ok" = "fail";
    installApi({
      get: () => mode === "fail" ? fail("NETWORK_UNREACHABLE", "无法连接本地服务，请确认 DSH 正在运行") : payload(["重试后的提示甲", "重试后的提示乙"]),
    });
    renderSection();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("无法连接本地服务，请确认 DSH 正在运行");
    expect(screen.queryAllByLabelText(/^提示文案 \d+$/)).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "保存文案" })).toBeNull();
    const retry = screen.getByRole("button", { name: "重试" });

    mode = "ok";
    fireEvent.click(retry);
    expect(document.querySelector('[data-sf-loading="inline"]')).toBeTruthy();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));
    expect(rowInputs().map((el) => el.value)).toEqual(["重试后的提示甲", "重试后的提示乙"]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "保存文案" })).toBeTruthy();
  });

  it("200 但 tips 为空数组：按无效数据处理为错误态 + 重试，不把空数组当成功", async () => {
    installApi({ get: () => payload([], true) });
    renderSection();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("读取到的加载提示文案无效");
    expect(screen.queryAllByLabelText(/^提示文案 \d+$/)).toHaveLength(0);
    expect(screen.getByRole("button", { name: "重试" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "保存文案" })).toBeNull();
  });
});

describe("m6x 设置入口 · 搜索索引与 PrefsSection 定位", () => {
  it("搜索「加载提示」「tips」「文案」等词命中 prefs-loading-tips（交互偏好），anchor 指向卡片", () => {
    for (const query of ["加载提示", "加载 动画 提示", "tips", "文案 编辑", "恢复默认", "加载中"]) {
      const hits = searchSettingItems(query);
      expect(hits.some((item) => item.id === "prefs-loading-tips"), query).toBe(true);
    }
    const item = SETTING_SEARCH_ITEMS.find((entry) => entry.id === "prefs-loading-tips");
    expect(item).toMatchObject({
      group: "prefs",
      title: "加载提示文案",
      keywords: "加载 动画 提示 tips 文案 修改 编辑 增删 恢复默认 加载中",
      anchor: "prefs-loading-tips",
    });
    expect(findSettingItemByAnchor("prefs-loading-tips")?.id).toBe("prefs-loading-tips");
  });

  it("PrefsSection 保留原有四行与锚点 / data-sf-cap；prefs-palette 撤下，新增 prefs-font-size，并追加可定位的加载提示文案卡片", async () => {
    installApi({ get: () => payload(["卡片提示甲", "卡片提示乙"]) });
    render(
      <PrefsSection
        prefs={null}
        themeMode="auto"
        onThemeModeChange={vi.fn()}
        onReload={vi.fn(async () => {})}
        onError={vi.fn()}
        onNotice={vi.fn()}
      />,
    );
    expect(document.querySelector('[data-sf-cap="prefs.edit"]')).toBeTruthy();
    for (const anchor of ["prefs-theme", "prefs-font-size", "prefs-quiet", "prefs-auto-answer", "prefs-companion-orb", "prefs-loading-tips"]) {
      expect(document.querySelector(`[data-setting-anchor="${anchor}"]`), anchor).toBeTruthy();
    }
    expect(document.querySelector('[data-setting-anchor="prefs-palette"]')).toBeNull();
    const anchors = [...document.querySelectorAll("[data-setting-anchor]")].map((el) => el.getAttribute("data-setting-anchor"));
    expect(anchors).toEqual(["prefs-theme", "prefs-font-size", "prefs-quiet", "prefs-auto-answer", "prefs-companion-orb", "prefs-loading-tips"]);
    expect(document.querySelector('[data-setting-anchor="prefs-loading-tips"]')?.textContent).toContain("加载提示文案");
    await waitFor(() => expect(rowInputs()).toHaveLength(2));
  });

  it("在设置页搜「加载提示」点结果：切到交互偏好、滚到并高亮 prefs-loading-tips 卡片，真实文案随后渲染", async () => {
    installApi({ get: () => payload(["设置页提示甲", "设置页提示乙"]) });
    const scrolled: Element[] = [];
    const originalScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) {
      scrolled.push(this);
    }) as unknown as typeof Element.prototype.scrollIntoView;
    try {
      render(
        <FeedbackLayer>
          <SettingsPage
            health={null}
            doctor={null}
            themeMode="auto"
            onThemeModeChange={vi.fn()}
            verifyingChain={false}
            onVerifyChain={vi.fn()}
          />
        </FeedbackLayer>,
      );
      fireEvent.change(screen.getByLabelText("查找设置"), { target: { value: "加载提示" } });
      const option = screen.getByRole("option", { name: /加载提示文案/ });
      expect(option.textContent).toContain("通用与外观 · 交互偏好");
      fireEvent.click(option);
      await waitFor(() => expect(screen.getByRole("button", { name: "交互偏好" }).getAttribute("aria-current")).toBe("page"));
      await waitFor(() =>
        expect(document.querySelector('[data-setting-anchor="prefs-loading-tips"]')?.getAttribute("data-setting-flash")).toBe("1"),
      );
      const anchor = document.querySelector('[data-setting-anchor="prefs-loading-tips"]') as HTMLElement;
      expect(anchor.closest("[hidden]")).toBeNull();
      expect(scrolled).toContain(anchor);
      await waitFor(() => expect(screen.getAllByLabelText(/^提示文案 \d+$/)).toHaveLength(2));
    } finally {
      Element.prototype.scrollIntoView = originalScrollIntoView as typeof Element.prototype.scrollIntoView;
    }
  });
});
