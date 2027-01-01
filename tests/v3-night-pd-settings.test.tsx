// @vitest-environment jsdom
/**
 * S08 / S09 设置页交互：
 * - 12 原分区 key 归入 6 大语义组（左栏组标题只做视觉归类，不改 key、旧深链仍通）
 * - 「查找设置」按子项关键词直达：切分区 → 切二级子页签 → 滚动并高亮（data-setting-anchor）
 * - requestedSection / requestedAnchor / navSeq 壳层深链只处理一次，重复派发能再次触发
 * - 立绘/头像诚实引导到伙伴详情，不误跳「远端执行」
 * - 存储备份中心「统一真相与路径」按钮把 subTab=truth 传给上层
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache, uiMemory } from "../src/client/cache.ts";
import { SettingsPage } from "../src/client/pages/SettingsPage.tsx";
import { StorageCenterSection } from "../src/client/pages/settings/w3-storage/StorageCenterSection.tsx";

const originalFetch = globalThis.fetch;
let originalScrollIntoView: typeof Element.prototype.scrollIntoView | undefined;

beforeEach(() => {
  clearSuperfishCache();
  uiMemory.lastSettingsGroup = "executors";
  originalScrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = vi.fn() as unknown as typeof Element.prototype.scrollIntoView;
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  clearSuperfishCache();
  Element.prototype.scrollIntoView = originalScrollIntoView as typeof Element.prototype.scrollIntoView;
});

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}
function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-27T00:00:00.000Z", durationMs: 1 } });
}
function apiFail(message: string, code = "PD_TEST_FAIL", status = 404): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-27T00:00:00.000Z", durationMs: 1 } }, status);
}
function installFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch;
}

const OVERVIEW = {
  executors: [], budgets: [], deciders: [], policies: [], audits: [], backups: [],
  prefs: { quietMode: false, themeMode: "auto" },
};

function baseProps() {
  return {
    health: null, doctor: null, themeMode: "auto" as const, onThemeModeChange: () => {},
    verifyingChain: false, onVerifyChain: () => {},
  };
}

function renderSettings(extra: Record<string, unknown> = {}) {
  return render(<SettingsPage {...baseProps()} {...extra} />);
}

describe("S08 设置 6 大语义组归类（不改原 key）", () => {
  it("左栏渲染 6 个组标题，「连接与外发」导航隐藏，其余 10 个非 self 分区 key 仍各出现一次且点击仍切换 aria-current", async () => {
    installFetch((url) => {
      if (url.includes("/settings/overview")) return apiOk(OVERVIEW);
      if (url.includes("/agent-links/catalog")) {
        return apiOk({ devices: [{ deviceId: "local", label: "本机", online: true }], entries: [], directReady: false, commandReady: false });
      }
      if (url.includes("/agent-links/binding")) return apiOk({ binding: null });
      if (url.includes("/stations")) return apiOk([]);
      if (url.includes("/n1/bots/options")) return apiOk([]);
      if (url.includes("/sessions")) return apiOk([]);
      if (url.includes("/w3/storage/runtime/state")) return apiOk({ nodes: [], models: [], probeRuns: [], environment: null, executors: [] });
      return apiFail("not found");
    });
    renderSettings();
    for (const title of ["通用与外观", "模型与设备", "能力与权限", "资料与存储", "备份与健康"]) {
      expect(screen.getByText(title)).toBeTruthy();
    }
    // 没有 companion 时不渲染 self 分区（也不渲染空组标题「超级肥鱼与伙伴」）
    expect(screen.queryByText("超级肥鱼与伙伴")).toBeNull();
    expect(screen.queryByRole("button", { name: "超级肥鱼" })).toBeNull();
    // 导航已隐藏「连接与外发」，其余 10 个非 self 分区各恰好一次
    expect(screen.queryByRole("button", { name: "连接与外发" })).toBeNull();
    const labels = ["模型路由与预算", "存储与语料", "协作与存储治理", "存储与备份中心", "能力开关", "设备与 Agent", "权限与审计", "交互偏好", "健康检查与备份", "关于"];
    for (const label of labels) {
      expect(screen.getAllByRole("button", { name: label }).length, label).toBe(1);
    }
    const storage = screen.getByRole("button", { name: "存储与语料" });
    fireEvent.click(storage);
    await waitFor(() => expect(storage.getAttribute("aria-current")).toBe("page"));
    const prefs = screen.getByRole("button", { name: "交互偏好" });
    fireEvent.click(prefs);
    await waitFor(() => expect(prefs.getAttribute("aria-current")).toBe("page"));
    expect(storage.getAttribute("aria-current")).toBeNull();
    const devices = screen.getByRole("button", { name: "设备与 Agent" });
    fireEvent.click(devices);
    await waitFor(() => expect(devices.getAttribute("aria-current")).toBe("page"));
  });

  it("隐藏「连接与外发」导航后底层数据仍保留：requestedGroup=executors 深链仍挂载 executors 槽且可见", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    renderSettings({ requestedGroup: "executors" });
    await waitFor(() => expect(document.querySelector('[data-group-slot="executors"]')).toBeTruthy());
    const slot = document.querySelector<HTMLElement>('[data-group-slot="executors"]');
    expect(slot?.hasAttribute("hidden")).toBe(false);
    expect(screen.queryByRole("button", { name: "连接与外发" })).toBeNull();
  });

  it("传入 companion 时显示「超级肥鱼与伙伴」组与原 self 分区", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    renderSettings({ companion: <div>伴侣内容占位</div> });
    expect(screen.getByText("超级肥鱼与伙伴")).toBeTruthy();
    const selfBtn = screen.getByRole("button", { name: "超级肥鱼" });
    fireEvent.click(selfBtn);
    await waitFor(() => expect(screen.getByText("伴侣内容占位")).toBeTruthy());
    expect(document.querySelector('[data-setting-anchor="self-config"]')?.textContent).toContain("伴侣内容占位");
  });
});

describe("S09 查找设置 · 子项关键词直达", () => {
  it("搜「令牌」列出子项结果，点击切到 存储与语料 → 令牌与日志 子页签 → 滚动到 storage-tokens 并高亮", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    renderSettings();
    const input = screen.getByLabelText("查找设置");
    fireEvent.change(input, { target: { value: "令牌" } });
    const option = screen.getByRole("option", { name: /外部接入令牌与访问日志/ });
    expect(option.textContent).toContain("资料与存储 · 存储与语料");
    fireEvent.click(option);
    await waitFor(() => expect(screen.getByRole("button", { name: "存储与语料" }).getAttribute("aria-current")).toBe("page"));
    await waitFor(() => expect(screen.getByRole("tab", { name: "令牌与日志" }).getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => {
      const anchor = document.querySelector('[data-setting-anchor="storage-tokens"]');
      expect(anchor).toBeTruthy();
      expect(anchor?.getAttribute("data-setting-flash")).toBe("1");
    });
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    // 点击后结果列表收起但搜索词保留，方便换词再搜
    expect((input as HTMLInputElement).value).toBe("令牌");
    expect(screen.queryByRole("option", { name: /外部接入令牌与访问日志/ })).toBeNull();
  });

  it("搜「L0」点击 L0 只读快速开关：切到 能力开关 分区并高亮 cap-l0 卡片", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    renderSettings();
    fireEvent.change(screen.getByLabelText("查找设置"), { target: { value: "L0" } });
    fireEvent.click(screen.getByRole("option", { name: /L0 只读快速开关/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "能力开关" }).getAttribute("aria-current")).toBe("page"));
    await waitFor(() => {
      const slot = document.querySelector('[data-group-slot="w3cap"]');
      expect(slot).toBeTruthy();
      const anchor = slot?.querySelector('[data-setting-anchor="cap-l0"]');
      expect(anchor?.getAttribute("data-setting-flash")).toBe("1");
    });
    expect(screen.getByRole("tab", { name: /L0 只读快速开关/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("O1：先挂载隐藏的 w24gov 同名 cap-l0 副本，再搜 L0 仍只滚亮可见 w3cap 槽内的目标", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    renderSettings();
    // 1) 访问「协作与存储治理 → 三层开关」，让保活的 w24gov 槽里也挂上 cap-l0 副本。
    fireEvent.click(screen.getByRole("button", { name: "协作与存储治理" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "协作与存储治理" }).getAttribute("aria-current")).toBe("page"));
    fireEvent.click(screen.getByRole("tab", { name: "三层开关" }));
    await waitFor(() => expect(document.querySelector('[data-group-slot="w24gov"] [data-setting-anchor="cap-l0"]')).toBeTruthy());
    // 2) 搜索 L0 并点击：目标分组 w3cap 的可见槽应该被滚动高亮，而不是隐藏的 w24gov 副本。
    fireEvent.change(screen.getByLabelText("查找设置"), { target: { value: "L0" } });
    fireEvent.click(screen.getByRole("option", { name: /L0 只读快速开关/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "能力开关" }).getAttribute("aria-current")).toBe("page"));
    const govSlot = document.querySelector<HTMLElement>('[data-group-slot="w24gov"]');
    const capSlot = document.querySelector<HTMLElement>('[data-group-slot="w3cap"]');
    expect(govSlot).toBeTruthy();
    expect(capSlot).toBeTruthy();
    await waitFor(() => expect(capSlot!.querySelector('[data-setting-anchor="cap-l0"]')?.getAttribute("data-setting-flash")).toBe("1"));
    expect(govSlot!.hasAttribute("hidden")).toBe(true);
    expect(capSlot!.hasAttribute("hidden")).toBe(false);
    expect(govSlot!.querySelector('[data-setting-anchor="cap-l0"]')).toBeTruthy();
    expect(govSlot!.querySelector('[data-setting-anchor="cap-l0"]')?.getAttribute("data-setting-flash")).toBeNull();
    const flashed = document.querySelector<HTMLElement>('[data-setting-flash="1"]');
    expect(flashed).toBeTruthy();
    expect(capSlot!.contains(flashed)).toBe(true);
    expect(govSlot!.contains(flashed)).toBe(false);
    expect(flashed!.closest("[hidden]")).toBeNull();
  });

  it("搜「备份」同时列出真备份（w3center）与旧版备份（health）两个不同子项", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    renderSettings();
    fireEvent.change(screen.getByLabelText("查找设置"), { target: { value: "备份" } });
    const trueBackup = screen.getByRole("option", { name: /三判据真备份与隔离恢复演练/ });
    const legacy = screen.getByRole("option", { name: /旧版快速备份与全量备份/ });
    expect(trueBackup.textContent).toContain("资料与存储 · 存储与备份中心");
    expect(legacy.textContent).toContain("备份与健康 · 健康检查与备份");
  });

  it("搜「立绘」给出诚实引导：不显示任何伪造设置项，按钮是「前往伙伴页」而非远端执行", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    renderSettings();
    fireEvent.change(screen.getByLabelText("查找设置"), { target: { value: "立绘" } });
    expect(screen.getByText("头像与立绘不在系统设置里，在伙伴详情中设置。")).toBeTruthy();
    expect(screen.getByRole("button", { name: "前往伙伴页" })).toBeTruthy();
    expect(screen.queryByRole("option")).toBeNull();
    const guide = document.querySelector(".sf-setting-guide");
    expect(guide?.textContent).toContain("伙伴详情");
    expect(guide?.textContent).not.toContain("远端执行");
    // 没有五页壳页签时回退到导航总线，不抛错
    fireEvent.click(screen.getByRole("button", { name: "前往伙伴页" }));
  });

  it("按 Enter 选第一条匹配子项；Esc 清空搜索并恢复 6 组导航", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    renderSettings();
    const input = screen.getByLabelText("查找设置");
    fireEvent.change(input, { target: { value: "免打扰" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(screen.getByRole("button", { name: "交互偏好" }).getAttribute("aria-current")).toBe("page"));
    await waitFor(() => expect(document.querySelector('[data-setting-anchor="prefs-quiet"]')?.getAttribute("data-setting-flash")).toBe("1"));
    expect((input as HTMLInputElement).value).toBe("免打扰");
    fireEvent.keyDown(input, { key: "Escape" });
    expect((input as HTMLInputElement).value).toBe("");
    expect(screen.getByText("模型与设备")).toBeTruthy();
  });
});

describe("S08/S09 壳层深链 requestedSection / requestedAnchor / navSeq", () => {
  it("requestedSection=w24gov（模块 key）切分区；同一 navSeq 不重复触发，新 navSeq 再次触发", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    const handled = vi.fn();
    const props = { ...baseProps(), requestedSection: "w24gov", navSeq: 11, onRequestedGroupHandled: handled };
    const view = render(<SettingsPage {...props} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "协作与存储治理" }).getAttribute("aria-current")).toBe("page"));
    await waitFor(() => expect(screen.getByRole("tab", { name: "能力治理" })).toBeTruthy());
    expect(handled).toHaveBeenCalledTimes(1);
    view.rerender(<SettingsPage {...props} />);
    expect(handled).toHaveBeenCalledTimes(1);
    view.rerender(<SettingsPage {...props} navSeq={12} />);
    await waitFor(() => expect(handled).toHaveBeenCalledTimes(2));
  });

  it("requestedSection=group-general（6 大组 key）落到组内第一个分区 prefs", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    renderSettings({ requestedSection: "group-general", navSeq: 21 });
    await waitFor(() => expect(screen.getByRole("button", { name: "交互偏好" }).getAttribute("aria-current")).toBe("page"));
    expect(screen.getByRole("button", { name: "交互偏好" }).getAttribute("style") ?? "").not.toContain("13px");
  });

  it("requestedSection=w24gov + requestedAnchor=gov-truth-search 自动切到「统一真相与路径」子页签并高亮锚点", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    const handled = vi.fn();
    renderSettings({ requestedSection: "w24gov", requestedAnchor: "gov-truth-search", navSeq: 31, onRequestedGroupHandled: handled });
    await waitFor(() => expect(screen.getByRole("tab", { name: "统一真相与路径" }).getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(document.querySelector('[data-setting-anchor="gov-truth-search"]')?.getAttribute("data-setting-flash")).toBe("1"));
    expect(screen.getByRole("tab", { name: "能力治理" }).getAttribute("aria-selected")).toBe("false");
    expect(handled).toHaveBeenCalledTimes(1);
  });

  it("requestedSection=storage + requestedAnchor=storage-tiering 切到「存储分层」子页签（storageSection=1）并高亮", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    renderSettings({ requestedSection: "storage", requestedAnchor: "storage-tiering", navSeq: 41 });
    await waitFor(() => expect(screen.getByRole("tab", { name: "存储分层" }).getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(document.querySelector('[data-setting-anchor="storage-tiering"]')?.getAttribute("data-setting-flash")).toBe("1"));
  });

  it("Y2：纯分区深链（无 anchor）跨分区与同分区都回到分区顶部，不保留旧 scrollTop", async () => {
    installFetch((url) => url.includes("/settings/overview") ? apiOk(OVERVIEW) : apiFail("not found"));
    const handled = vi.fn();
    const view = render(<SettingsPage {...baseProps()} requestedSection="executors" navSeq={51} onRequestedGroupHandled={handled} />);
    await waitFor(() => expect(handled).toHaveBeenCalledTimes(1));
    const panel = document.querySelector<HTMLElement>(".sf-sys-panel");
    expect(panel).toBeTruthy();
    panel!.scrollTop = 640;
    // 跨分区：group 变化触发回顶 effect。
    view.rerender(<SettingsPage {...baseProps()} requestedSection="prefs" navSeq={52} onRequestedGroupHandled={handled} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "交互偏好" }).getAttribute("aria-current")).toBe("page"));
    await waitFor(() => expect(panel!.scrollTop).toBe(0));
    // 同分区：group 不变不重跑 [group] effect，applySection 仍须把当前滚动容器归零。
    panel!.scrollTop = 480;
    view.rerender(<SettingsPage {...baseProps()} requestedSection="prefs" navSeq={53} onRequestedGroupHandled={handled} />);
    await waitFor(() => expect(handled).toHaveBeenCalledTimes(3));
    expect(panel!.scrollTop).toBe(0);
  });
});

describe("S08 跨分区互跳带二级子页签", () => {
  it("存储备份中心的「统一真相与路径」入口把 subTab=truth 传给上层（不再只落在默认 capability）", async () => {
    const overview = {
      generatedAt: "2026-12-27T12:00:00.000Z", storageRoot: "C:\\data", backupRoot: "C:\\data\\backups", sandboxRoot: "C:\\data\\sandbox",
      usage: {
        generatedAt: "2026-12-27T12:00:00.000Z", dataDir: "C:\\data", entries: [], totalBytes: 0, dataDirBytes: 0, dataDirTruncated: false,
        scannedEntries: 0, truncated: false, scanMs: 1, disk: { availableBytes: 1000, totalBytes: 2000, probed: true },
        limits: { maxDepth: 4, maxEntries: 20000 },
      },
      externalRoots: [],
    };
    installFetch((url) => {
      if (url.includes("/w3/storage/overview")) return apiOk(overview);
      if (url.includes("/w3/storage/backup/list")) return apiOk({ root: "C:\\data\\backups", count: 0, backups: [] });
      return apiFail("not found");
    });
    const onOpenGroup = vi.fn();
    render(<StorageCenterSection isActive onOpenGroup={onOpenGroup} />);
    const entry = await screen.findByRole("button", { name: "前往「协作与存储治理 → 统一真相与路径」" });
    fireEvent.click(entry);
    expect(onOpenGroup).toHaveBeenCalledWith("w24gov", "truth");
    const storageEntry = screen.getByRole("button", { name: "前往「存储与语料」管理" });
    expect(storageEntry).toBeTruthy();
  });

  it("SettingsPage 里点「前往协作与存储治理 → 统一真相与路径」会直接打开 truth 子页签", async () => {
    installFetch((url) => {
      if (url.includes("/settings/overview")) return apiOk(OVERVIEW);
      if (url.includes("/w3/storage/overview")) {
        return apiOk({
          generatedAt: "2026-12-27T12:00:00.000Z", storageRoot: "C:\\data", backupRoot: "C:\\data\\backups", sandboxRoot: "C:\\data\\sandbox",
          usage: {
            generatedAt: "2026-12-27T12:00:00.000Z", dataDir: "C:\\data", entries: [], totalBytes: 0, dataDirBytes: 0, dataDirTruncated: false,
            scannedEntries: 0, truncated: false, scanMs: 1, disk: { availableBytes: 1000, totalBytes: 2000, probed: true },
            limits: { maxDepth: 4, maxEntries: 20000 },
          },
          externalRoots: [],
        });
      }
      if (url.includes("/w3/storage/backup/list")) return apiOk({ root: "C:\\data\\backups", count: 0, backups: [] });
      return apiFail("not found");
    });
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "存储与备份中心" }));
    const entry = await screen.findByRole("button", { name: "前往「协作与存储治理 → 统一真相与路径」" });
    await act(async () => { fireEvent.click(entry); });
    await waitFor(() => expect(screen.getByRole("button", { name: "协作与存储治理" }).getAttribute("aria-current")).toBe("page"));
    await waitFor(() => expect(screen.getByRole("tab", { name: "统一真相与路径" }).getAttribute("aria-selected")).toBe("true"));
  });

  it("O3：慢 overview 未返回时「外部目录纳管」锚点已挂载并滚亮真正的外部目录容器，数据到达后原位填充", async () => {
    const overview = {
      generatedAt: "2026-12-27T12:00:00.000Z", storageRoot: "C:\\data", backupRoot: "C:\\data\\backups", sandboxRoot: "C:\\data\\sandbox",
      usage: {
        generatedAt: "2026-12-27T12:00:00.000Z", dataDir: "C:\\data", entries: [], totalBytes: 0, dataDirBytes: 0, dataDirTruncated: false,
        scannedEntries: 0, truncated: false, scanMs: 1, disk: { availableBytes: 1000, totalBytes: 2000, probed: true },
        limits: { maxDepth: 4, maxEntries: 20000 },
      },
      externalRoots: [],
    };
    let overviewResolve: ((response: Response) => void) | undefined;
    const slowOverview = new Promise<Response>((resolve) => { overviewResolve = resolve; });
    installFetch((url) => {
      if (url.includes("/settings/overview")) return apiOk(OVERVIEW);
      if (url.includes("/w3/storage/overview")) return slowOverview;
      if (url.includes("/w3/storage/backup/list")) return apiOk({ root: "C:\\data\\backups", count: 0, backups: [] });
      return apiFail("not found");
    });
    const scrolled: Element[] = [];
    Element.prototype.scrollIntoView = vi.fn(function (this: Element) { scrolled.push(this); }) as unknown as typeof Element.prototype.scrollIntoView;
    renderSettings();
    fireEvent.change(screen.getByLabelText("查找设置"), { target: { value: "外部目录" } });
    fireEvent.click(screen.getByRole("option", { name: /外部目录纳管/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "存储与备份中心" }).getAttribute("aria-current")).toBe("page"));
    const slot = document.querySelector<HTMLElement>('[data-group-slot="w3center"]');
    expect(slot).toBeTruthy();
    await waitFor(() => expect(slot!.querySelector('[data-setting-anchor="center-external"]')).toBeTruthy());
    const anchor = slot!.querySelector<HTMLElement>('[data-setting-anchor="center-external"]')!;
    await waitFor(() => expect(anchor.getAttribute("data-setting-flash")).toBe("1"));
    // 接口尚未返回：锚点已在真正的「外部目录纳管」容器上（loading 文案），不是「当前存储根」文本块。
    expect(anchor.textContent).toContain("正在读取外部目录");
    expect(anchor.textContent).not.toContain("当前存储根");
    expect(anchor.closest("[hidden]")).toBeNull();
    expect(scrolled).toContain(anchor);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    // 慢接口稍后返回：同一个容器原位填充真实内容，不再需要等 30 帧重试窗口。
    await act(async () => {
      overviewResolve!(apiOk(overview));
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await waitFor(() => expect(anchor.textContent).toContain("外部目录纳管："));
    expect(anchor.textContent).toContain("尚未纳管外部目录。");
    expect(slot!.querySelector('[data-setting-anchor="center-external"]')).toBe(anchor);
    expect(slot!.textContent).toContain("当前存储根");
    expect(anchor.textContent).not.toContain("当前存储根");
  });
});
