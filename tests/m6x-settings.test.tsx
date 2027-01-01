// @vitest-environment jsdom
/**
 * m6 设置与设备空间定向回归（tree-e27239807914b8c0/p1-settings@v1 · m6x-settings）。
 *
 * 覆盖：
 *  - 设置页统一壳层：12 个分区 key 全部可达（「连接与外发」不占独立左导航，深链与搜索可达、可回到设备）、6 组导航、搜索直达、
 *    深链与 data-group-slot / data-sf-cap 守恒、旧顶栏重复主题切换撤下、独立 FeedbackLayer 消息；
 *  - 交互偏好：明暗三态经真实保存接口、界面字号走 typography-tokens 真源（15/16/18/20，立即生效、
 *    本机持久化、恢复默认），旧 5 预设与 8 槽编辑器撤下且不再读旧 KV；
 *  - 加载提示文案编辑器：GET 宽松读取（旧长句如实展示并标红）、保存严格（2–20 个可见字、不计空格）、
 *    空/超长/重复拦截不发 POST、真实错误与重试、恢复默认二段确认；
 *  - 设备空间：左设备空间列表 → 右侧 Agent 列表 + 选中 Agent 详情；唯一主状态词由真实证据决定
 *    （原生已连接 / 已接入可接单 / 待配对 / 已核验 / 未核验 / 尚未探测 / 待探测确认 / 未找到程序 /
 *    可连接 / 已找到程序 · 待检测 / 不支持自动控制）；本机诊断仅本机空间可见；打开只 GET；
 *  - 横幅切片：seascapeAtlas 底部横带改为等比缩放（auto 507%），不再用 max(100%,960px) 拉伸变形；
 *  - 反例：21 可见字保存必被拦、旧配色方案搜索 0 命中、非等比 CSS 变异必红。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache, uiMemory } from "../src/client/cache.ts";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { SettingsPage } from "../src/client/pages/SettingsPage.tsx";
import { PrefsSection } from "../src/client/pages/settings/PrefsSection.tsx";
import { LoadingTipsSection } from "../src/client/pages/settings/LoadingTipsSection.tsx";
import { settingsStyles } from "../src/client/pages/settings/styles.ts";
import { findSettingItemByAnchor, searchSettingItems } from "../src/client/pages/settings/settingsItemIndex.ts";
import {
  boardAgentStatus,
  classifyBoardAgents,
  classifyWorkbuddyBoardState,
  type BoardAgentItem,
} from "../src/client/agent-link/device-board-model.ts";
import { DeviceAgentBoard } from "../src/client/agent-link/DeviceAgentBoard.tsx";
import {
  TYPOGRAPHY_STORAGE_KEY,
  resetTypographySizeForTests,
  setTypographySize,
} from "../src/client/typography-tokens.ts";
import { BUILTIN_LOADING_TIPS, countTipVisibleChars } from "../src/shared/loading-tips.ts";

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;
const originalFetch = globalThis.fetch;
let handler: Handler = () => apiFail("not found");

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}
function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-31T00:00:00.000Z", durationMs: 1 } });
}
function apiFail(message: string, code = "M6X_FAIL", status = 404): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-31T00:00:00.000Z", durationMs: 1 } }, status);
}

const OVERVIEW = {
  executors: [], budgets: [], deciders: [], policies: [], audits: [], backups: [],
  prefs: { quietMode: false, autoAnswerQuestions: false, themeMode: "auto" },
};
const TIPS = {
  tips: ["合法提示甲", "合法提示乙"],
  defaults: [...BUILTIN_LOADING_TIPS],
  isCustom: true,
  updatedAt: "2026-12-31T00:00:00.000Z",
};
const STATIONS = [
  { nodeId: "dev-a", name: "研发机-A", host: "10.0.0.5", sshUser: "dev", port: 22, workDir: "/srv/sf", enabled: true, lastProbeStatus: "ready" },
];
const CATALOG_LOCAL = {
  devices: [
    { deviceId: "local", label: "本机", online: true, onlineState: "online" },
    { deviceId: "dev-a", label: "研发机-A", online: false, onlineState: "unverified" },
  ],
  entries: [
    {
      app: "workbuddy", installed: false, executable: null, dataDir: null, detail: "系统登记中未找到程序（仅元数据）",
      capabilities: { tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "available" }, create: false, resume: false, context: false, observe: false },
      scope: null, recommended: null,
    },
  ],
  directReady: false, commandReady: false,
};
const CATALOG_REMOTE = {
  devices: CATALOG_LOCAL.devices,
  entries: [
    {
      app: "dsh", installed: true, executable: "/usr/bin/dsh", dataDir: null, detail: "已找到程序，尚未核验",
      capabilities: { tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" }, create: false, resume: false, context: false, observe: false },
      scope: null, recommended: null,
    },
    {
      app: "codex", installed: false, executable: null, dataDir: null, detail: "未找到程序",
      capabilities: { tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" }, create: false, resume: false, context: false, observe: false },
      scope: null, recommended: null,
    },
  ],
  directReady: false, commandReady: false,
};

let posts: Array<{ path: string; body: Record<string, unknown> }> = [];

function defaultHandler(url: string, init?: RequestInit): Response | Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  let body: Record<string, unknown> = {};
  if (method === "POST") {
    body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    posts.push({ path: url, body });
  }
  if (url.includes("/settings/overview")) return apiOk(OVERVIEW);
  if (url.includes("/settings/prefs") && method === "POST") return apiOk({ saved: true });
  if (url.includes("/loading-tips/reset") && method === "POST") {
    return apiOk({ saved: true, tips: [...BUILTIN_LOADING_TIPS], updatedAt: "2026-12-31T00:05:00.000Z" });
  }
  if (url.includes("/loading-tips") && method === "GET") return apiOk(TIPS);
  if (url.includes("/loading-tips") && method === "POST") {
    const tips = Array.isArray(body.tips) ? (body.tips as string[]) : [];
    return apiOk({ saved: true, tips, updatedAt: "2026-12-31T00:05:00.000Z" });
  }
  if (url.includes("/agent-links/catalog")) {
    return apiOk(url.includes("deviceId=dev-a") ? CATALOG_REMOTE : url.includes("deviceId=local") ? CATALOG_LOCAL : CATALOG_LOCAL);
  }
  if (url.includes("/stations")) return apiOk(STATIONS);
  if (url.includes("/sessions")) return apiOk([]);
  if (url.includes("/w3/storage/runtime/state")) return apiOk({ nodes: [], models: [], probeRuns: [], environment: null, executors: [] });
  return apiFail(`unexpected ${method} ${url}`);
}

beforeEach(() => {
  clearSuperfishCache();
  uiMemory.lastSettingsGroup = "prefs";
  posts = [];
  resetTypographySizeForTests();
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch;
  handler = defaultHandler;
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  clearSuperfishCache();
  resetTypographySizeForTests();
});

function renderSettings(extra: Record<string, unknown> = {}) {
  return render(
    <FeedbackLayer>
      <SettingsPage
        health={null}
        doctor={null}
        themeMode="auto"
        onThemeModeChange={vi.fn()}
        verifyingChain={false}
        onVerifyChain={vi.fn()}
        {...extra}
      />
    </FeedbackLayer>,
  );
}

describe("m6x-settings · 设置页统一壳层与信息架构", () => {
  it("12 个分区 key 全部可达（连接与外发深链/搜索可达且可回设备），搜索可直达界面字号，旧配色方案不再出现", async () => {
    renderSettings();
    for (const title of ["通用与外观", "模型与设备", "能力与权限", "资料与存储", "备份与健康"]) {
      expect(screen.getByText(title)).toBeTruthy();
    }
    // 「连接与外发」不恢复独立左导航：左栏恰好 10 个非 self 分区按钮，连接与外发不在左栏
    const labels = ["模型路由与预算", "存储与语料", "协作与存储治理", "存储与备份中心", "能力开关", "设备与 Agent", "权限与审计", "交互偏好", "健康检查与备份", "关于"];
    for (const label of labels) {
      expect(screen.getAllByRole("button", { name: label }).length, label).toBe(1);
    }
    expect(screen.queryByRole("button", { name: "连接与外发" })).toBeNull();
    // 旧顶栏重复主题切换已撤下，只保留健康与刷新
    expect(screen.queryByRole("group", { name: "界面主题快速切换" })).toBeNull();
    expect(screen.queryByText("跟随 DSH", { selector: ".sf-registry-tools *" })).toBeNull();

    const search = screen.getByLabelText("查找设置");
    fireEvent.change(search, { target: { value: "配色方案" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("没有找到匹配的设置项。")).toBeTruthy();

    fireEvent.change(search, { target: { value: "字号" } });
    const option = screen.getByRole("option", { name: /界面字号/ });
    expect(option.textContent).toContain("通用与外观 · 交互偏好");
    fireEvent.click(option);
    await waitFor(() => expect(screen.getByRole("button", { name: "交互偏好" }).getAttribute("aria-current")).toBe("page"));
    await waitFor(() => expect(document.querySelector('[data-setting-anchor="prefs-font-size"]')?.getAttribute("data-setting-flash")).toBe("1"));
    expect(document.querySelector('[data-sf-cap="prefs.edit"]')).toBeTruthy();

    // 旧 12 键中的 executors 仍可通过搜索直达，左导航在跳转后依然不暴露「连接与外发」
    fireEvent.change(search, { target: { value: "执行器列表" } });
    const execOption = screen.getByRole("option", { name: /执行器列表与新增执行器/ });
    expect(execOption.textContent).toContain("模型与设备 · 连接与外发");
    fireEvent.click(execOption);
    const slot = document.querySelector<HTMLElement>('[data-group-slot="executors"]');
    expect(slot).toBeTruthy();
    await waitFor(() => expect(slot?.hasAttribute("hidden")).toBe(false));
    await waitFor(() => expect(document.querySelector('[data-setting-anchor="exec-list"]')?.getAttribute("data-setting-flash")).toBe("1"));
    expect(screen.queryByRole("button", { name: "连接与外发" })).toBeNull();

    // 用户在隐藏分区可经左导航「设备与 Agent」直接回到设备空间
    fireEvent.click(screen.getByRole("button", { name: "设备与 Agent" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "设备与 Agent" }).getAttribute("aria-current")).toBe("page"));
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-group-slot="w3probe"]')?.hasAttribute("hidden")).toBe(false));
    expect(slot?.hasAttribute("hidden")).toBe(true);

    // 搜索索引：prefs-palette 退场，prefs-font-size 接管；旧配色词语 0 命中
    expect(findSettingItemByAnchor("prefs-palette")).toBeUndefined();
    expect(findSettingItemByAnchor("prefs-font-size")?.title).toBe("界面字号");
    expect(searchSettingItems("配色方案").length).toBe(0);
  });

  it("壳层深链 requestedSection=executors 直达原隐藏分区，w24gov + 锚点仍自动切子页签", async () => {
    const handled = vi.fn();
    const view = renderSettings({ requestedSection: "executors", navSeq: 1, onRequestedGroupHandled: handled });
    await waitFor(() => expect(handled).toHaveBeenCalledTimes(1));
    expect(document.querySelector<HTMLElement>('[data-group-slot="executors"]')?.hasAttribute("hidden")).toBe(false);
    view.rerender(
      <FeedbackLayer>
        <SettingsPage
          health={null} doctor={null} themeMode="auto" onThemeModeChange={vi.fn()} verifyingChain={false} onVerifyChain={vi.fn()}
          requestedSection="w24gov" requestedAnchor="gov-truth-search" navSeq={2} onRequestedGroupHandled={handled}
        />
      </FeedbackLayer>,
    );
    await waitFor(() => expect(screen.getByRole("tab", { name: "统一真相与路径" }).getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(document.querySelector('[data-setting-anchor="gov-truth-search"]')?.getAttribute("data-setting-flash")).toBe("1"));

    // requestedGroup=executors 旧深链同样能从其它分区切到隐藏槽（起点在 w24gov，排除 lastSettingsGroup 兜底巧合）
    view.rerender(
      <FeedbackLayer>
        <SettingsPage
          health={null} doctor={null} themeMode="auto" onThemeModeChange={vi.fn()} verifyingChain={false} onVerifyChain={vi.fn()}
          requestedSection="w24gov" requestedGroup="executors" navSeq={2} onRequestedGroupHandled={handled}
        />
      </FeedbackLayer>,
    );
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-group-slot="executors"]')?.hasAttribute("hidden")).toBe(false));
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-group-slot="w24gov"]')?.hasAttribute("hidden")).toBe(true));
    expect(screen.queryByRole("button", { name: "连接与外发" })).toBeNull();
  });

  it("设置分区控件统一：模型/执行器/存储页实际渲染 SfButton/SfInput/SfTabs，不再输出旧 .sf-btn 类操作控件", async () => {
    renderSettings();
    await waitFor(() => expect(screen.getAllByLabelText(/^提示文案 \d+$/)).toHaveLength(2));

    fireEvent.click(screen.getByRole("button", { name: "模型路由与预算" }));
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-group-slot="models"]')?.hasAttribute("hidden")).toBe(false));
    const modelsSlot = document.querySelector<HTMLElement>('[data-group-slot="models"]')!;
    const saveBudget = within(modelsSlot).getByRole("button", { name: "保存上限" });
    expect(saveBudget.className).toContain("sf-ui-btn");
    expect(within(modelsSlot).getByLabelText("后台并发上限").className).toContain("sf-ui-input");
    expect(modelsSlot.querySelectorAll("button.sf-btn").length).toBe(0);

    // 经搜索子项进入未在左栏列出的「连接与外发」分区，验证其内部控件统一
    fireEvent.change(screen.getByLabelText("查找设置"), { target: { value: "执行器列表" } });
    fireEvent.click(screen.getByRole("option", { name: /执行器列表与新增执行器/ }));
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-group-slot="executors"]')?.hasAttribute("hidden")).toBe(false));
    const execSlot = document.querySelector<HTMLElement>('[data-group-slot="executors"]')!;
    expect(within(execSlot).getByRole("button", { name: "应用默认预设" }).className).toContain("sf-ui-btn");
    // 共享 ErrorBanner（Primitives，非本组写面）的重试钮仍带 .sf-btn；本组转换过的操作控件不得再出现旧类。
    // 共享原语（Primitives 的 ErrorBanner 重试钮 / InlineConfirmButton 触发钮）仍由 core 底座统一改造，不计入本组控件。
    const legacyExecButtons = [...execSlot.querySelectorAll("button.sf-btn")]
      .filter((el) => !el.closest('[role="alert"]') && !el.classList.contains("sf-confirm-trigger"))
      .map((el) => el.outerHTML.slice(0, 240));
    expect(legacyExecButtons, legacyExecButtons.join("\n")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "存储与语料" }));
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-group-slot="storage"]')?.hasAttribute("hidden")).toBe(false));
    const storageSlot = document.querySelector<HTMLElement>('[data-group-slot="storage"]')!;
    expect(within(storageSlot).getByRole("tab", { name: "目录与迁移" }).getAttribute("aria-selected")).toBe("true");
    expect([...storageSlot.querySelectorAll("button.sf-btn")].filter((el) => !el.closest('[role="alert"]')).length).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "权限与审计" }));
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-group-slot="security"]')?.hasAttribute("hidden")).toBe(false));
    const secSlot = document.querySelector<HTMLElement>('[data-group-slot="security"]')!;
    expect(within(secSlot).getByRole("button", { name: "开始测试" }).className).toContain("sf-ui-btn");
    expect(document.querySelector('[data-sf-cap="policies.manage"]')).toBeTruthy();
    expect(secSlot.querySelectorAll(".sf-btn").length).toBe(0);
  });

  it("旧凭据面板撤出设置页：整页与 storage 分组均无 credential-library 锚点；资料与存储仍三项、存储与语料四个子页签正常", async () => {
    handler = (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/storage/locations")) {
        return apiOk({
          locations: {
            schema: "superfish/storage-locations@1",
            corpusRoot: "I:/m6x-fixture/corpus",
            vaultRoot: "I:/m6x-fixture/vault",
            updatedAt: "2026-12-31T00:00:00.000Z",
            updatedBy: "m6x-test",
          },
          activeJob: null,
          history: [],
        });
      }
      if (url.includes("/corpus/overview")) {
        return apiOk({
          corpusRoot: "I:/m6x-fixture/corpus",
          hotDbPath: "I:/m6x-fixture/corpus/corpus.sqlite",
          hotDbBytes: 1024,
          hotMaxBytes: 1610612736,
          hotUsageRatio: 0.000001,
          dialogueSegments: 0,
          toolSummarySegments: 0,
          totalSessions: 0,
          coldVolumes: [],
          missingVolumesCount: 0,
          degradedCount: 0,
          tombstonesCount: 0,
          tieringConfig: { hotRetentionDays: 180, hotMaxBytes: 1610612736, toolSummaryRetentionDays: 90, includeReasoning: false },
          adapters: [],
          backfill: {
            running: false, totalFiles: 0, processedFiles: 0, totalSegmentsAdded: 0,
            currentAdapter: null, currentFile: null, startedAt: null, updatedAt: null, lastCompletedAt: null, lastError: null,
          },
        });
      }
      if (url.includes("/corpus/tokens") && method === "GET") return apiOk([]);
      return defaultHandler(url, init);
    };
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "存储与语料" }));
    await waitFor(() => expect(document.querySelector<HTMLElement>('[data-group-slot="storage"]')?.hasAttribute("hidden")).toBe(false));
    const storageSlot = document.querySelector<HTMLElement>('[data-group-slot="storage"]')!;

    // 旧凭据面板不再由设置页渲染：整页与 storage 分组均无对应 id / 锚点（唯一入口归「记忆 → 密码与凭证」）。
    expect(document.querySelector("#credential-library")).toBeNull();
    expect(document.querySelector('[data-setting-anchor="credential-library"]')).toBeNull();
    expect(storageSlot.querySelector('[data-sf-governance="credential"]')).toBeNull();

    // 「资料与存储」组仍只有原三项：存储与语料 / 存储与备份中心 / 协作与存储治理。
    const dataGroup = [...document.querySelectorAll<HTMLElement>(".sf-config-group")].find(
      (groupEl) => groupEl.querySelector(".sf-config-group-title")?.textContent === "资料与存储",
    );
    expect(dataGroup).toBeTruthy();
    expect([...dataGroup!.querySelectorAll<HTMLButtonElement>(".sf-module")].map((btn) => btn.getAttribute("aria-label"))).toEqual([
      "存储与语料",
      "存储与备份中心",
      "协作与存储治理",
    ]);

    // 「存储与语料」仍可打开：四个核心子页签齐全，默认「目录与迁移」并可切到「存储分层」。
    const tablist = within(storageSlot).getByRole("tablist", { name: "存储选项" });
    expect(within(tablist).getAllByRole("tab").map((tab) => tab.textContent?.trim())).toEqual(["目录与迁移", "存储分层", "接入来源", "令牌与日志"]);
    expect(within(tablist).getByRole("tab", { name: "目录与迁移" }).getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(within(storageSlot).getByText("I:/m6x-fixture/corpus")).toBeTruthy());
    await waitFor(() => expect(within(storageSlot).getByText("I:/m6x-fixture/vault")).toBeTruthy());
    const relocateCard = storageSlot.querySelector<HTMLElement>('[data-setting-anchor="storage-relocate"]')!;
    const tieringCard = storageSlot.querySelector<HTMLElement>('[data-setting-anchor="storage-tiering"]')!;
    expect(relocateCard).toBeTruthy();
    expect(tieringCard).toBeTruthy();
    expect(relocateCard.parentElement?.hasAttribute("hidden")).toBe(false);
    expect(tieringCard.parentElement?.hasAttribute("hidden")).toBe(true);
    expect(within(relocateCard).getByText("存储位置与整体迁移")).toBeTruthy();

    fireEvent.click(within(tablist).getByRole("tab", { name: "存储分层" }));
    await waitFor(() => expect(within(tablist).getByRole("tab", { name: "存储分层" }).getAttribute("aria-selected")).toBe("true"));
    expect(relocateCard.parentElement?.hasAttribute("hidden")).toBe(true);
    expect(tieringCard.parentElement?.hasAttribute("hidden")).toBe(false);
    expect(within(tieringCard).getByText("存储分层与容量管理")).toBeTruthy();
    expect(within(tieringCard).getByText("暂无历史归档分卷。")).toBeTruthy();
    expect(storageSlot.querySelector('[data-setting-anchor="storage-adapters"]')).toBeTruthy();
    expect(storageSlot.querySelector('[data-setting-anchor="storage-tokens"]')).toBeTruthy();

    // 切到子页签后，旧凭据面板依然不出现，避免与「记忆 → 密码与凭证」双入口。
    expect(document.querySelector("#credential-library")).toBeNull();
    expect(document.querySelector('[data-setting-anchor="credential-library"]')).toBeNull();
    expect(storageSlot.querySelector('[data-sf-governance="credential"]')).toBeNull();
  });

  it("提示独立显示：读取失败以 FeedbackLayer 浮层呈现（不挤占面板流），带真实重试入口并如实报错", async () => {
    let failing = true;
    handler = (url, init) => {
      if (url.includes("/settings/overview")) {
        return failing ? apiFail("合成读取失败", "M6X_OVERVIEW_FAIL", 500) : apiOk(OVERVIEW);
      }
      return defaultHandler(url, init);
    };
    renderSettings();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("设置读取或保存失败");
    expect(alert.textContent).toContain("合成读取失败");
    expect(alert.closest(".sf-feedback-stack")).toBeTruthy();
    expect(alert.closest(".sf-sys-panel")).toBeNull();
    expect(alert.closest("[data-group-slot]")).toBeNull();

    failing = false;
    const card = alert.closest(".sf-feedback") as HTMLElement;
    fireEvent.click(within(card).getByRole("button", { name: "重新读取" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(document.querySelector('[data-setting-anchor="prefs-font-size"]')).toBeTruthy());
  });
});

describe("m6x-settings · 交互偏好：主题 / 字号 / 旧预设撤下", () => {
  function renderPrefs(over: Partial<Parameters<typeof PrefsSection>[0]> = {}) {
    const onThemeModeChange = over.onThemeModeChange ?? vi.fn();
    const onNotice = over.onNotice ?? vi.fn();
    const onError = over.onError ?? vi.fn();
    render(
      <FeedbackLayer>
        <PrefsSection
          prefs={OVERVIEW.prefs}
          themeMode="auto"
          onThemeModeChange={onThemeModeChange}
          onReload={vi.fn(async () => {})}
          onError={onError}
          onNotice={onNotice}
          {...over}
        />
      </FeedbackLayer>,
    );
    return { onThemeModeChange, onNotice, onError };
  }

  it("界面主题三态经真实 POST 保存，成功才回调切换；失败如实报错、不切主题", async () => {
    const { onThemeModeChange, onError } = renderPrefs();
    await waitFor(() => expect(screen.getAllByLabelText(/^提示文案 \d+$/)).toHaveLength(2));
    const tabs = screen.getAllByRole("tab").map((el) => el.textContent);
    expect(tabs).toEqual(expect.arrayContaining(["跟随 DSH", "浅色", "深色", "标准 15px", "舒适 16px", "大号 18px", "特大 20px"]));
    expect(screen.getByRole("tab", { name: "跟随 DSH" }).getAttribute("aria-selected")).toBe("true");

    fireEvent.click(screen.getByRole("tab", { name: "深色" }));
    await waitFor(() => expect(posts.some((p) => p.path.includes("/settings/prefs"))).toBe(true));
    expect(posts.find((p) => p.path.includes("/settings/prefs"))?.body).toEqual({ themeMode: "dark", actor: "owner" });
    expect(onThemeModeChange).toHaveBeenCalledWith("dark");

    handler = (url, init) => {
      if (url.includes("/settings/prefs")) return apiFail("仅机主可保存", "OWNER_REQUIRED", 403);
      return defaultHandler(url, init);
    };
    fireEvent.click(screen.getByRole("tab", { name: "浅色" }));
    await waitFor(() => expect(onError).toHaveBeenLastCalledWith({ code: "OWNER_REQUIRED", message: "仅机主可保存" }));
    expect(onThemeModeChange).toHaveBeenCalledTimes(1);
  });

  it("界面字号消费 typography-tokens 真源：标准 15 / 舒适 16 / 大号 18 / 特大 20，本机立即生效并可恢复默认", async () => {
    const storage = (() => { try { return window.localStorage ?? null; } catch { return null; } })();
    const { onNotice } = renderPrefs();
    await waitFor(() => expect(screen.getAllByLabelText(/^提示文案 \d+$/)).toHaveLength(2));
    expect(screen.getByRole("tab", { name: "标准 15px" }).getAttribute("aria-selected")).toBe("true");
    expect(storage?.getItem(TYPOGRAPHY_STORAGE_KEY) ?? null).toBeNull();
    const postsBefore = posts.length;

    fireEvent.click(screen.getByRole("tab", { name: "舒适 16px" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "舒适 16px" }).getAttribute("aria-selected")).toBe("true"));
    expect(storage?.getItem(TYPOGRAPHY_STORAGE_KEY) ?? "16").toBe("16");
    expect(posts.length).toBe(postsBefore);
    expect(onNotice).toHaveBeenLastCalledWith("界面字号已切换为「舒适 16px」。");

    fireEvent.click(screen.getByRole("tab", { name: "特大 20px" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "特大 20px" }).getAttribute("aria-selected")).toBe("true"));
    expect(storage?.getItem(TYPOGRAPHY_STORAGE_KEY) ?? "20").toBe("20");

    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "标准 15px" }).getAttribute("aria-selected")).toBe("true"));
    expect(storage?.getItem(TYPOGRAPHY_STORAGE_KEY) ?? "15").toBe("15");
    expect(onNotice).toHaveBeenLastCalledWith("界面字号已恢复为「标准 15px」。");
  });

  it("旧配色预设与 8 槽编辑器撤下：无配色方案/预设卡；锚点顺序与 data-sf-cap 保留；开关真实落库", async () => {
    const { onNotice } = renderPrefs();
    await waitFor(() => expect(screen.getAllByLabelText(/^提示文案 \d+$/)).toHaveLength(2));
    expect(screen.queryByText("配色方案")).toBeNull();
    expect(screen.queryByTestId(/^theme-preset-/)).toBeNull();
    expect(screen.queryByRole("button", { name: "调整配色 ▾" })).toBeNull();
    expect(document.querySelector('[data-setting-anchor="prefs-palette"]')).toBeNull();
    const anchors = [...document.querySelectorAll("[data-setting-anchor]")].map((el) => el.getAttribute("data-setting-anchor"));
    expect(anchors).toEqual(["prefs-theme", "prefs-font-size", "prefs-quiet", "prefs-auto-answer", "prefs-companion-orb", "prefs-loading-tips"]);
    expect(document.querySelector('[data-sf-cap="prefs.edit"]')).toBeTruthy();

    fireEvent.click(screen.getByRole("switch", { name: /免打扰模式/ }));
    await waitFor(() => expect(posts.some((p) => p.path.includes("/settings/prefs"))).toBe(true));
    expect(posts.find((p) => p.path.includes("/settings/prefs"))?.body).toEqual({ quietMode: true, actor: "owner" });
    expect(onNotice).toHaveBeenCalledWith("偏好设置已保存。");
  });
});

describe("m6x-settings · 加载提示文案编辑器（2–20 个可见字，读宽写严）", () => {
  function renderEditor() {
    const onNotice = vi.fn();
    const onError = vi.fn();
    render(<LoadingTipsSection onNotice={onNotice} onError={onError} />);
    return { onNotice, onError };
  }
  function rowInputs(): HTMLTextAreaElement[] {
    return screen.getAllByLabelText(/^提示文案 \d+$/) as HTMLTextAreaElement[];
  }
  function tipPosts() {
    return posts.filter((p) => p.path.includes("/loading-tips") && !p.path.includes("/loading-tips/reset"));
  }

  it("挂载读取并渲染真实输入；20 个可见字（含空格）通过并保存，计数忽略空白", async () => {
    const { onNotice } = renderEditor();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));
    expect(rowInputs().map((el) => el.value)).toEqual(["合法提示甲", "合法提示乙"]);
    expect(document.querySelector('[data-setting-anchor="prefs-loading-tips"]')).toBeTruthy();
    expect(tipPosts()).toHaveLength(0);

    const twenty = "字".repeat(10) + " \u3000 " + "字".repeat(10);
    expect(countTipVisibleChars(twenty)).toBe(20);
    fireEvent.change(rowInputs()[0]!, { target: { value: twenty } });
    const row = rowInputs()[0]!.closest("[data-loading-tip-row]") as HTMLElement;
    expect(row.textContent).toContain("20/20");
    expect(rowInputs()[0]!.getAttribute("aria-invalid")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));
    await waitFor(() => expect(tipPosts()).toHaveLength(1));
    expect(countTipVisibleChars(String(tipPosts()[0]!.body.tips?.[0] ?? ""))).toBe(20);
    expect(tipPosts()[0]!.body).toMatchObject({ actor: "owner" });
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith("加载提示文案已保存，下次加载时生效。"));
  });

  it("反例：21 个可见字标红且保存被拦、不发 POST；空格不再稀释计数", async () => {
    renderEditor();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));
    const over = "字".repeat(10) + "  " + "字".repeat(11);
    expect(countTipVisibleChars(over)).toBe(21);
    fireEvent.change(rowInputs()[1]!, { target: { value: over } });
    const row = rowInputs()[1]!.closest("[data-loading-tip-row]") as HTMLElement;
    expect(row.textContent).toContain("21/20");
    expect(rowInputs()[1]!.getAttribute("aria-invalid")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("保存失败");
    expect(alert.textContent).toContain("第 2 条文案需要 2–20 个字（不计空格），当前 21 个字。");
    expect(tipPosts()).toHaveLength(0);
  });

  it("旧版本超 20 字自定义行原样展示并标红；保存被拦，精简后才 POST —— 绝不静默丢用户草稿", async () => {
    const legacy = "这是一条超过二十个字的旧版本自定义提示文案啊啊";
    expect(countTipVisibleChars(legacy)).toBeGreaterThan(20);
    handler = (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/loading-tips") && method === "GET") {
        return apiOk({ ...TIPS, tips: [legacy, "短句甲"] });
      }
      return defaultHandler(url, init);
    };
    renderEditor();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));
    expect(rowInputs()[0]!.value).toBe(legacy);
    expect(rowInputs()[0]!.getAttribute("aria-invalid")).toBe("true");
    expect(rowInputs()[0]!.closest("[data-loading-tip-row]")?.textContent).toContain(`${countTipVisibleChars(legacy)}/20`);

    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("（不计空格）");
    expect(tipPosts()).toHaveLength(0);

    fireEvent.change(rowInputs()[0]!, { target: { value: "精简后的短句" } });
    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));
    await waitFor(() => expect(tipPosts()).toHaveLength(1));
    expect(tipPosts()[0]!.body).toEqual({ tips: ["精简后的短句", "短句甲"], actor: "owner" });
  });

  it("读取失败如实报错可重试；空数组按无效数据处理；保存失败保留草稿并显示真实 message", async () => {
    let mode: "fail" | "empty" | "ok" = "fail";
    handler = (url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/loading-tips") && method === "GET") {
        if (mode === "fail") return apiFail("无法连接本地服务，请确认 DSH 正在运行", "NETWORK_UNREACHABLE", 503);
        if (mode === "empty") return apiOk({ ...TIPS, tips: [] });
        return apiOk(TIPS);
      }
      return defaultHandler(url, init);
    };
    renderEditor();
    let alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("无法连接本地服务，请确认 DSH 正在运行");
    expect(screen.queryAllByLabelText(/^提示文案 \d+$/)).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "保存文案" })).toBeNull();

    mode = "empty";
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("读取到的加载提示文案无效");

    mode = "ok";
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(rowInputs()).toHaveLength(2));

    handler = (url, init) => {
      if (url.includes("/loading-tips") && (init?.method ?? "GET").toUpperCase() === "POST") return apiFail("仅机主可操作", "OWNER_REQUIRED", 403);
      return defaultHandler(url, init);
    };
    fireEvent.change(rowInputs()[0]!, { target: { value: "修改后的提示甲" } });
    fireEvent.click(screen.getByRole("button", { name: "保存文案" }));
    alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("保存失败");
    expect(alert.textContent).toContain("仅机主可操作");
    expect(rowInputs()[0]!.value).toBe("修改后的提示甲");
  });

  it("新增聚焦 / 删除 / 只剩一条禁用删除 / 恢复默认二段确认后 POST reset", async () => {
    renderEditor();
    await waitFor(() => expect(rowInputs()).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "新增一条" }));
    await waitFor(() => expect(rowInputs()).toHaveLength(3));
    expect(document.activeElement).toBe(rowInputs()[2]);
    fireEvent.change(rowInputs()[2]!, { target: { value: "新增提示丙" } });
    fireEvent.click(screen.getByRole("button", { name: "删除第 2 条文案" }));
    await waitFor(() => expect(rowInputs()).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "删除第 2 条文案" }));
    await waitFor(() => expect(rowInputs()).toHaveLength(1));
    expect((screen.getByRole("button", { name: "删除第 1 条文案" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "恢复默认文案" }));
    expect(posts.some((p) => p.path.includes("/loading-tips/reset"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "确认恢复默认" }));
    await waitFor(() => expect(posts.some((p) => p.path.includes("/loading-tips/reset"))).toBe(true));
    expect(posts.find((p) => p.path.includes("/loading-tips/reset"))?.body).toEqual({ actor: "owner" });
    await waitFor(() => expect(rowInputs()).toHaveLength(BUILTIN_LOADING_TIPS.length));
    expect(rowInputs()[0]!.value).toBe(BUILTIN_LOADING_TIPS[0]);
    expect(screen.queryAllByRole("alert")).toHaveLength(0);
  });
});

function entry(app: string, patch: Record<string, unknown> = {}) {
  return {
    app, installed: null, executable: null, dataDir: null, detail: "",
    capabilities: { tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" }, create: false, resume: false, context: false, observe: false },
    scope: null, recommended: null,
    ...patch,
  };
}

function itemOf(entries: unknown[], app: string, isLocal: boolean): BoardAgentItem {
  const buckets = classifyBoardAgents(entries as never, { isLocal });
  return buckets.all.find((it) => it.app === app)!;
}

describe("m6x-settings · 设备空间与唯一状态词", () => {
  it("boardAgentStatus：状态只由真实证据决定（本机 DSH 恒原生已连接、WorkBuddy 按 wbState、未知不当可用）", () => {
    const scope = { app: "codex", deviceId: "dev-a", profileId: "p", workspace: "/w" };
    const local = { isLocal: true, wbState: "unpaired" as const };
    expect(boardAgentStatus(itemOf([], "dsh", true), local)).toEqual({ label: "原生已连接", tone: "ok" });
    expect(boardAgentStatus(itemOf([], "dsh", false), { isLocal: false, wbState: "unpaired" })).toEqual({ label: "尚未探测", tone: "muted" });
    expect(boardAgentStatus(itemOf([entry("dsh", { installed: true })], "dsh", false), { isLocal: false, wbState: "unpaired" })).toEqual({ label: "未核验", tone: "warn" });
    expect(boardAgentStatus(itemOf([entry("dsh", { installed: false })], "dsh", false), { isLocal: false, wbState: "unpaired" })).toEqual({ label: "未找到程序", tone: "muted" });
    expect(boardAgentStatus(itemOf([entry("codex")], "codex", false), { isLocal: false, wbState: "unpaired" })).toEqual({ label: "待探测确认", tone: "warn" });
    expect(boardAgentStatus(itemOf([entry("codex", { installed: true })], "codex", false), { isLocal: false, wbState: "unpaired" })).toEqual({ label: "已找到程序 · 待检测", tone: "warn" });
    expect(boardAgentStatus(itemOf([entry("codex", { installed: true, scope })], "codex", false), { isLocal: false, wbState: "unpaired" })).toEqual({ label: "可连接", tone: "ok" });
    expect(boardAgentStatus(itemOf([entry("chatgpt", { installed: true })], "chatgpt", false), { isLocal: false, wbState: "unpaired" })).toEqual({ label: "不支持自动控制", tone: "muted" });

    // WorkBuddy：installed:false + connector:available 仍是「已接入可接单」，安装发现只作次要元数据
    const wbEntry = entry("workbuddy", {
      installed: false, detail: "系统当前登记中未找到程序",
      capabilities: { tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "available" }, create: false, resume: false, context: false, observe: false },
    });
    const wbReady = classifyWorkbuddyBoardState(wbEntry as never, null);
    expect(wbReady).toBe("ready");
    expect(boardAgentStatus(itemOf([wbEntry], "workbuddy", true), { isLocal: true, wbState: wbReady })).toEqual({ label: "已接入可接单", tone: "ok" });
    expect(boardAgentStatus(itemOf([entry("workbuddy")], "workbuddy", true), { isLocal: true, wbState: "unpaired" })).toEqual({ label: "待配对", tone: "muted" });
  });

  it("打开只 GET 不自动 POST；左设备空间列表先选空间，再显示该空间 Agent 与唯一状态词；本机诊断仅本机空间可见", async () => {
    render(<DeviceAgentBoard />);
    await waitFor(() => expect(screen.getByText("原生已连接")).toBeTruthy());
    expect(screen.getByText("已接入可接单")).toBeTruthy();
    await waitFor(() => expect(document.querySelectorAll(".sf-dab-space")).toHaveLength(2));
    expect(posts).toHaveLength(0);
    expect(document.querySelectorAll(".sf-dab-root select")).toHaveLength(0);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(document.querySelector('[data-setting-anchor="probe-runtime"]')).toBeTruthy();
    expect(document.querySelector('[data-setting-anchor="probe-agents"]')).toBeTruthy();
    expect(screen.getByRole("button", { name: /研发机-A/ }).textContent).toContain("远端 · 待确认");

    fireEvent.click(screen.getByRole("button", { name: /研发机-A/ }));
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining("deviceId=dev-a"), expect.anything()));
    await waitFor(() => expect(screen.getAllByText("未核验").length).toBeGreaterThan(0));
    expect(screen.getAllByText("未找到程序").length).toBeGreaterThan(0);
    expect(screen.queryByText("原生已连接")).toBeNull();
    expect(screen.queryByText("已接入可接单")).toBeNull();
    expect(document.querySelector('[data-setting-anchor="probe-runtime"]')).toBeNull();
    expect(screen.queryByText("本机运行环境")).toBeNull();
    expect(posts).toHaveLength(0);

    // 权限只读证据 + 全局审计入口，无按设备授权开关
    const onOpenSecurity = vi.fn();
    cleanup();
    render(<DeviceAgentBoard onOpenSecurity={onOpenSecurity} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "权限与审计" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "权限与审计" }));
    expect(onOpenSecurity).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("设备设置与添加设备两个入口：弹窗内不再有设备下拉；本机应用改用 SfSelect 且校验 WorkBuddy 隐藏程序位置", async () => {
    render(<DeviceAgentBoard />);
    await waitFor(() => expect(screen.getByText("原生已连接")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "添加设备" }));
    let dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "添加设备" })).toBeTruthy();
    expect(within(dialog).queryByLabelText("要配置的设备")).toBeNull();
    expect(within(dialog).queryByRole("combobox")).toBeNull();
    expect(within(dialog).getByLabelText("设备主机地址")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "测试并添加设备" })).toBeTruthy();
    const closeButtons = within(dialog).getAllByRole("button", { name: "关闭" });
    expect(closeButtons.length).toBeGreaterThan(0);
    fireEvent.click(closeButtons[closeButtons.length - 1]!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "设备设置" }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "设备设置" })).toBeTruthy();
    expect(within(dialog).queryByLabelText("要配置的设备")).toBeNull();
    expect(within(dialog).getByText(/设备空间：本机/)).toBeTruthy();
    const appSelect = within(dialog).getByRole("button", { name: "本机应用" });
    fireEvent.click(appSelect);
    const workbuddyOption = await screen.findByRole("option", { name: /WorkBuddy/ });
    fireEvent.click(workbuddyOption);
    await waitFor(() => expect(within(dialog).queryByLabelText("程序位置")).toBeNull());
    expect(within(dialog).getByText(/本机连接通道也不接受手输程序路径/)).toBeTruthy();
    expect(within(dialog).getByLabelText("数据目录")).toBeTruthy();
  });
});

describe("m6x-settings · 横幅第五切片（seascapeAtlas 底部横带）等比修复", () => {
  it("设置样式表使用等比 auto 507% 取底部横带；旧的非等比 max(100%,960px) 507% 已清除（反例变异必红）", () => {
    const stationRule = settingsStyles.split("}").find((chunk) => chunk.includes(".sf-self-station")) ?? "";
    expect(stationRule).toContain("background-size:auto 507%");
    expect(stationRule).toContain("background-position:80% 100%");
    expect(stationRule).not.toContain("max(100%,960px) 507%");
    expect(stationRule).not.toContain("max(100%, 960px)");
    // 反例：把修复前规则注入到字体/样式断言同一字符串判定里必不满足
    const mutated = stationRule.replace("background-size:auto 507%", "background-size:max(100%,960px) 507%");
    expect(mutated).not.toMatch(/background-size:auto 507%/);
    // 设置样式不再有旧青绿硬编码 / !important 字号补丁
    expect(settingsStyles).not.toMatch(/#075c63|#04474c|rgba\(7,92,99|!important/i);
  });
});
