// @vitest-environment jsdom
/**
 * W3 设置与备份中心 · 前端三块新面板交互测试
 * - SettingsPage 主导航有「存储与备份中心」「能力开关」「设备与 Agent」入口
 * - TrueBackupPanel：执行三判据真备份 → 三判据报告逐项通过（失败如实红）
 * - CapabilityTierPanel：L0 开关 / L0 批量确认 / L1 保存策略 / L2 矩阵逐行走真实接口
 * - RuntimeProbePanel：打开只读 state，不自动 POST；点击才探测并显示「未检测到」
 * - 所有可读文字计算字号 ≥15px
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { typographyCssVars } from "../src/client/typography-tokens.ts";
import { SettingsPage } from "../src/client/pages/SettingsPage.tsx";
import { TrueBackupPanel } from "../src/client/pages/settings/w3-storage/TrueBackupPanel.tsx";
import { CapabilityTierPanel } from "../src/client/pages/settings/w3-storage/CapabilityTierPanel.tsx";
import { RuntimeProbePanel } from "../src/client/pages/settings/w3-storage/RuntimeProbePanel.tsx";

const originalFetch = globalThis.fetch;

beforeEach(() => { clearSuperfishCache(); });
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; clearSuperfishCache(); });

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}
function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-27T00:00:00.000Z", durationMs: 1 } });
}
function apiFail(message: string, status = 500): Response {
  return jsonResponse({ ok: false, data: null, error: { code: "W3_TEST_FAIL", message }, meta: { ts: "2026-12-27T00:00:00.000Z", durationMs: 1 } }, status);
}
function installFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch;
}

/**
 * jsdom 29 不替换 computed font-size 里的 var()（原样返回 "var(--sf-font-body, 15px)"），
 * 但它会按继承计算 custom property（getComputedStyle(el).getPropertyValue('--sf-font-body') === '15px'）。
 * 夹具按产品唯一字号真源 typographyCssVars() 向根注入真实令牌，再把 var() 等价解析为 px；
 * 只有真实计算值 >=15px 才能通过，绝不放宽阈值或跳过可见文本。
 */
const SF_TYPOGRAPHY_TOKENS = typographyCssVars();
const NON_RENDERED_TAGS = new Set(["STYLE", "SCRIPT", "HEAD", "META", "LINK", "TITLE", "NOSCRIPT", "TEMPLATE", "BASE"]);

function ensureTypographyTokens(): void {
  if (document.querySelector('style[data-test-sf-typography-tokens]')) return;
  const style = document.createElement("style");
  style.setAttribute("data-test-sf-typography-tokens", "");
  style.textContent = `:root{${Object.entries(SF_TYPOGRAPHY_TOKENS).map(([name, value]) => `${name}:${value}`).join(";")}}`;
  document.head.appendChild(style);
}

function resolveCssVars(raw: string, read: (name: string) => string, depth = 0): string {
  if (depth > 8) return "";
  let out = "";
  let cursor = 0;
  for (;;) {
    const start = raw.indexOf("var(", cursor);
    if (start === -1) return `${out}${raw.slice(cursor)}`.trim();
    out += raw.slice(cursor, start);
    let level = 0;
    let end = start + 3;
    for (; end < raw.length; end += 1) {
      if (raw[end] === "(") level += 1;
      else if (raw[end] === ")") {
        level -= 1;
        if (level === 0) break;
      }
    }
    if (end >= raw.length) return `${out}${raw.slice(start)}`.trim();
    const inner = raw.slice(start + 4, end);
    let comma = -1;
    let innerLevel = 0;
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === "(") innerLevel += 1;
      else if (inner[i] === ")") innerLevel -= 1;
      else if (inner[i] === "," && innerLevel === 0) {
        comma = i;
        break;
      }
    }
    const name = (comma === -1 ? inner : inner.slice(0, comma)).trim();
    const fallback = comma === -1 ? "" : inner.slice(comma + 1).trim();
    const replacement = read(name) || fallback;
    out += resolveCssVars(replacement, read, depth + 1);
    cursor = end + 1;
  }
}

/** 真实 px 字号：直出 px 直接用，var(...) 用 jsdom 已计算的 custom property 解析。 */
function resolvedFontPx(el: HTMLElement): number {
  ensureTypographyTokens();
  const computed = globalThis.getComputedStyle(el);
  const raw = (computed.fontSize || el.style.fontSize || "").trim();
  const resolved = resolveCssVars(raw, (name) => computed.getPropertyValue(name).trim());
  const px = /^(\d+(?:\.\d+)?)px$/.exec(resolved);
  return px ? Number.parseFloat(px[1]!) : Number.NaN;
}

function assertTextAtLeast15(root: HTMLElement): void {
  ensureTypographyTokens();
  const nodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))];
  let checked = 0;
  for (const el of nodes) {
    if (NON_RENDERED_TAGS.has(el.tagName)) continue;
    const direct = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0);
    if (!direct) continue;
    checked += 1;
    expect(resolvedFontPx(el), `${el.tagName}「${(el.textContent ?? "").slice(0, 24)}」`).toBeGreaterThanOrEqual(15);
  }
  for (const control of Array.from(root.querySelectorAll<HTMLElement>('button, input:not([type="hidden"]), select, textarea'))) {
    checked += 1;
    const label = control.getAttribute("aria-label") ?? (control.textContent ?? "").trim().slice(0, 24);
    expect(resolvedFontPx(control), `${control.tagName}控件「${label}」`).toBeGreaterThanOrEqual(15);
  }
  expect(checked).toBeGreaterThan(3);
}

const BK_ID = "bk-20261227-120000-abcdef1234";
const BACKUP_ROW = {
  backupId: BK_ID, createdAt: "2026-12-27T12:00:00.000Z", label: null, fileCount: 4, totalBytes: 2048,
  databaseSizes: { control: 100, memory: 50, corpus: 60 }, manifestSha256: "a".repeat(64), verified: true,
  mismatches: [], warnings: [],
};
const DRILL = {
  drillId: "drill-1", backupId: BK_ID, at: "2026-12-27T12:00:01.000Z", ok: true, code: null, replayed: true,
  durationMs: 15, mismatches: [], warnings: [], sandboxCleaned: true, sandboxDir: "C:\\x",
  criteria: [
    { criterion: 1, label: "文件与哈希完整核对", status: "pass", ok: true, detailZh: "ok" },
    { criterion: 2, label: "事件哈希链完整性", status: "pass", ok: true, detailZh: "ok" },
    { criterion: 3, label: "核心业务回读冒烟", status: "pass", ok: true, detailZh: "ok" },
  ],
};
const OVERVIEW = {
  generatedAt: "2026-12-27T12:00:00.000Z", storageRoot: "C:\\data", backupRoot: "C:\\data\\backups", sandboxRoot: "C:\\data\\backup-sandboxes",
  usage: {
    generatedAt: "2026-12-27T12:00:00.000Z", dataDir: "C:\\data",
    entries: [{ key: "control", label: "控制库 control.sqlite", path: "C:\\data\\control.sqlite", kind: "file", exists: true, bytes: 1024, files: 1, truncated: false }],
    totalBytes: 1024, dataDirBytes: 1024, dataDirTruncated: false, scannedEntries: 2, truncated: false, scanMs: 1,
    disk: { availableBytes: 1000, totalBytes: 2000, probed: true }, limits: { maxDepth: 4, maxEntries: 20000 },
  },
  externalRoots: [],
};

describe("W3 设置与备份中心 · HealthBackup / TrueBackupPanel", () => {
  it("渲染备份列表；点「执行三判据真备份」走新接口并展示结果；点「隔离恢复演练」展示三判据逐项报告", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    installFetch((url, init) => {
      calls.push({ url, init });
      if (url.includes("/w3/storage/backup/list")) return apiOk({ root: "C:\\data\\backups", count: 1, backups: [BACKUP_ROW] });
      if (url.includes("/w3/storage/backup/run")) return apiOk({
        ok: true, backupId: BK_ID, backupDir: "C:\\data\\backups\\" + BK_ID, manifestSha256: "b".repeat(64),
        createdAt: "2026-12-27T12:00:00.000Z", durationMs: 12, fileCount: 4, totalBytes: 2048,
        databaseSizes: { control: 100, memory: 50, corpus: 60 }, warnings: [], manifest: { files: [] },
      });
      if (url.includes("/w3/storage/backup/restore-drill")) return apiOk(DRILL);
      return apiFail("not found", 404);
    });
    const { container } = render(<TrueBackupPanel isActive />);
    await waitFor(() => expect(screen.getByText(BK_ID)).toBeTruthy());
    fireEvent.click(screen.getByText("执行三判据真备份"));
    await waitFor(() => expect(screen.getByText("最近一次真备份结果")).toBeTruthy());
    expect(calls.some((c) => c.url.includes("/w3/storage/backup/run"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/w3/storage/backup/list?verify=1"))).toBe(true);

    fireEvent.click(screen.getByText("隔离恢复演练"));
    await waitFor(() => expect(screen.getByTestId("w3-drill-report")).toBeTruthy());
    expect(screen.getByText("三判据逐项结果")).toBeTruthy();
    expect(screen.getAllByText(/通过/).length).toBeGreaterThanOrEqual(3);
    assertTextAtLeast15(container.querySelector("section.w3s-root") as HTMLElement);
  });

  it("演练返回 ok:false 时如实显示未通过与失败原因，不涂绿", async () => {
    installFetch((url) => {
      if (url.includes("/w3/storage/backup/list")) return apiOk({ root: "x", count: 1, backups: [BACKUP_ROW] });
      if (url.includes("/w3/storage/backup/restore-drill")) return apiOk({
        ...DRILL, ok: false, code: "VERIFY_FAILED",
        criteria: [
          { criterion: 1, label: "文件与哈希完整核对", status: "fail", ok: false, detailZh: "sha256_mismatch:corpus" },
          { criterion: 2, label: "事件哈希链完整性", status: "fail", ok: false, detailZh: "未通过前置校验" },
          { criterion: 3, label: "核心业务回读冒烟", status: "fail", ok: false, detailZh: "前置校验未通过，未执行回读" },
        ],
      });
      return apiFail("not found", 404);
    });
    render(<TrueBackupPanel isActive />);
    await waitFor(() => expect(screen.getByText(BK_ID)).toBeTruthy());
    fireEvent.click(screen.getByText("隔离恢复演练"));
    await waitFor(() => expect(screen.getByTestId("w3-drill-report")).toBeTruthy());
    expect(screen.getByText(/演练未通过/)).toBeTruthy();
    expect(screen.getByText(/sha256_mismatch:corpus/)).toBeTruthy();
  });
});

const ITEM_L0 = { capabilityId: "host_tool:demo_reader", toolName: "demo_reader", nameZh: "演示读取器", purposeZh: "读取演示资料", riskLevel: "L0", riskReasonZh: "只读操作，不改动内容", enabled: true, defaultPolicy: "deny", activeRuleId: null, activeEffect: null };
const ITEM_L1 = { capabilityId: "host_tool:demo_writer", toolName: "demo_writer", nameZh: "演示写入器", purposeZh: "写入演示资料", riskLevel: "L1", riskReasonZh: "未声明只读，按可能改动内容处理", enabled: true, defaultPolicy: "deny", activeRuleId: null, activeEffect: null };
const ITEM_L2 = { capabilityId: "host_tool:demo_danger", toolName: "demo_danger", nameZh: "演示外部执行", purposeZh: "外部执行能力", riskLevel: "L2", riskReasonZh: "标记为危险或外部执行器，需要人工确认", enabled: true, defaultPolicy: "require_approval", activeRuleId: null, activeEffect: null };
const LAYERS = {
  generatedAt: "2026-12-27T12:00:00.000Z", counts: { total: 3, L0: 1, L1: 1, L2: 1 },
  layers: { L0: { label: "L0", items: [ITEM_L0] }, L1: { label: "L1", items: [ITEM_L1] }, L2: { label: "L2", items: [ITEM_L2] } },
  rules: [],
};

describe("W3 设置与备份中心 · 全能力三层开关面板", () => {
  it("三层 tab 切换；L0 单开调 toggle；本组全关走确认 SfDialog 后调 batch；L1 保存策略调 policy-rule", async () => {
    const calls: string[] = [];
    installFetch((url, init) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/w3/storage/capabilities/layers")) return apiOk(LAYERS);
      if (url.includes("/w3/storage/capabilities/toggle")) return apiOk({ capabilityId: "host_tool:demo_reader", enabled: false });
      if (url.includes("/w3/storage/capabilities/batch-toggle")) return apiOk({ updated: 1, total: 1, failed: [] });
      if (url.includes("/w3/storage/capabilities/policy-rule")) return apiOk({ ruleId: "w3-1", capabilityId: "host_tool:demo_writer", effect: "require_approval", saved: true });
      return apiFail("not found", 404);
    });
    const { container } = render(<CapabilityTierPanel isActive />);
    await waitFor(() => expect(screen.getByText(/L0 只读快速开关（1）/)).toBeTruthy());
    expect(screen.getByText("演示读取器")).toBeTruthy();

    fireEvent.click(screen.getByText("关闭"));
    await waitFor(() => expect(calls.some((c) => c.includes("capabilities/toggle"))).toBe(true));

    fireEvent.click(screen.getByText("本组全关"));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
    fireEvent.click(screen.getByText("确认"));
    await waitFor(() => expect(calls.some((c) => c.includes("capabilities/batch-toggle"))).toBe(true));

    fireEvent.click(screen.getByRole("tab", { name: /L1 可写能力 AI 帮配/ }));
    await waitFor(() => expect(screen.getByText("L1 可写能力 · AI 帮配策略")).toBeTruthy());
    fireEvent.click(screen.getByText("保存策略"));
    await waitFor(() => expect(calls.some((c) => c.includes("capabilities/policy-rule"))).toBe(true));

    fireEvent.click(screen.getByRole("tab", { name: /L2 人工确认矩阵/ }));
    await waitFor(() => expect(screen.getByText("L2 危险 / 外部执行 · 人工确认矩阵")).toBeTruthy());
    assertTextAtLeast15(container.querySelector("section.w3s-root") as HTMLElement);
  });
});

describe("W3 设置与备份中心 · 设备与执行器探测帮配面板", () => {
  it("打开只读 state 不发 POST；点击「探测本机运行环境」才发 environment/probe 与 runtime/probe，并显示未检测到", async () => {
    const calls: string[] = [];
    let probed = false;
    const envData = {
      probedAt: "2026-12-27T12:00:00.000Z", platform: "win32", arch: "x64", missingCount: 1,
      items: [
        { id: "node", name: "Node.js", kind: "runtime", available: true, version: "v24.22.3", path: "C:\\node.exe", detail: "ok" },
        { id: "python", name: "Python", kind: "runtime", available: false, version: null, path: null, detail: "未检测到" },
      ],
      suggestions: [{ id: "python-missing", tone: "warn", text: "未检测到 Python：请安装后重试。" }],
    };
    installFetch((url, init) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/w3/storage/runtime/state")) return apiOk({ nodes: [], models: [], probeRuns: [], environment: probed ? envData : null, executors: [] });
      if (url.includes("/w3/storage/runtime/environment/probe")) { probed = true; return apiOk(envData); }
      if (url.includes("/w3/storage/runtime/probe")) return apiOk({ probeId: "p1", status: "completed", summary: { messageZh: "探测完成" } });
      return apiFail("not found", 404);
    });
    const { container } = render(<RuntimeProbePanel isActive />);
    await waitFor(() => expect(screen.getByText(/尚未探测/)).toBeTruthy());
    expect(calls.some((c) => c.startsWith("POST"))).toBe(false);

    fireEvent.click(screen.getByText("探测本机运行环境"));
    await waitFor(() => expect(screen.getByText("v24.22.3")).toBeTruthy());
    expect(screen.getAllByText(/未检测到/).length).toBeGreaterThanOrEqual(1);
    expect(calls.filter((c) => c.startsWith("POST")).length).toBe(2);
    expect(calls.some((c) => c.includes("/w3/storage/runtime/environment/probe"))).toBe(true);
    expect(calls.some((c) => c.includes("/w3/storage/runtime/probe"))).toBe(true);
    assertTextAtLeast15(container.querySelector("section.w3s-root") as HTMLElement);
  });
});

describe("W3 设置与备份中心 · SettingsPage 主导航入口", () => {
  it("左侧主导航列出「存储与备份中心」「能力开关」「设备与 Agent」三入口", async () => {
    installFetch((url) => {
      if (url.includes("/settings/overview")) {
        return apiOk({ executors: [], budgets: [], deciders: [], policies: [], audits: [], backups: [], prefs: { quietMode: false, themeMode: "auto" } });
      }
      if (url.includes("/w3/storage/capabilities/layers")) return apiOk(LAYERS);
      return apiFail("not found", 404);
    });
    render(<SettingsPage health={null} doctor={null} themeMode="auto" onThemeModeChange={() => {}} verifyingChain={false} onVerifyChain={() => {}} />);
    expect(screen.getByText("存储与备份中心")).toBeTruthy();
    expect(screen.getByText("能力开关")).toBeTruthy();
    expect(screen.getByText("设备与 Agent")).toBeTruthy();
    fireEvent.click(screen.getByText("能力开关"));
    await waitFor(() => expect(screen.getByText(/L0 只读快速开关（1）/)).toBeTruthy());
  });
});

describe("字号扫描自证（变异）", () => {
  it("把任一可见文本设为 13px 必判红；15px 对照组通过", () => {
    const root = document.createElement("div");
    root.innerHTML = '<div style="font-size:15px">可见文字一<span>可见文字二</span><button type="button">按钮</button></div>';
    document.body.appendChild(root);
    expect(() => assertTextAtLeast15(root)).not.toThrow();
    // 变异：仅把其中一个真实可见文本节点（span）设为 13px，同一判据必须响亮判红。
    (root.querySelector("span") as HTMLElement).style.fontSize = "13px";
    expect(() => assertTextAtLeast15(root)).toThrow();
    root.remove();
  });
});
