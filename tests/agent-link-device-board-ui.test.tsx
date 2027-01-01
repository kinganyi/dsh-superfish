// @vitest-environment jsdom
/**
 * DeviceAgentBoard + DeviceConfigDialog UI tests (synthetic data + mocked fetch).
 * Covers: open-only GET, anchors, explicit probe POST, WorkBuddy pairing flow, add-device rollback
 * and success semantics, AI prompt copy, session-free settings panels, MCP bridge prompts,
 * location input cleanup, and >= 15px font sizes.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { DeviceAgentBoard } from "../src/client/agent-link/DeviceAgentBoard.tsx";
import { DeviceConfigDialog } from "../src/client/agent-link/DeviceConfigDialog.tsx";
import type {
  LinkApp,
  LinkCapabilities,
  LinkCatalog,
  LinkEntry,
  LinkWorkbuddyPairing,
} from "../src/client/agent-link/api.ts";
import type { SessionDto, StationDto } from "../src/client/api.ts";

const originalFetch = globalThis.fetch;

interface Call {
  readonly method: string;
  readonly path: string;
  readonly search: URLSearchParams;
  readonly body: any;
}

let calls: Call[] = [];
let writeText: ReturnType<typeof vi.fn>;
let stationCreateCount = 0;
let addProbeReady = false;
let stationsState: StationDto[] = [];
/** 可控钩子（每个用例 beforeEach 重置）：用于构造迟到/回滚失败/存量重测等场景。 */
let catalogByDevice: Record<string, LinkCatalog> | null = null;
let stationProbeOverride: ((nodeId: string) => Response | Promise<Response>) | null = null;
let existingStationProbeOverride: ((nodeId: string) => Response | Promise<Response>) | null = null;
let stationDeleteOverride: ((nodeId: string) => Response | Promise<Response>) | null = null;
let linkProbeOverride: ((body: any) => Response | Promise<Response>) | null = null;
let workbuddyPairingOverride: ((body: any) => Response | Promise<Response>) | null = null;
let bridgeGuideOverride: ((body: any) => Response | Promise<Response>) | null = null;
let bridgeStatusOverride: ((body: any) => Response | Promise<Response>) | null = null;
let sessionsList: SessionDto[] = [];
let sessionsSyncOverride: (() => Promise<Response> | Response) | null = null;
let catalogGetOverride: ((deviceId: string) => Promise<Response> | Response) | null = null;
let sessionsGetOverride: ((callNo: number) => Promise<Response> | Response) | null = null;
let sessionsGetCount = 0;

const WS = "D:\\sample\\ws";

function makeEntry(app: LinkApp, overrides: Partial<LinkEntry> = {}): LinkEntry {
  const capabilities: LinkCapabilities = {
    tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
    create: true,
    resume: true,
    context: true,
    observe: true,
    models: [],
  };
  return {
    app,
    installed: true,
    executable: `D:\\sample\\${app}\\run.exe`,
    dataDir: `D:\\sample\\${app}-data`,
    detail: `${app} 合成发现`,
    capabilities,
    scope: { app, deviceId: "local", profileId: `prof-${app}`, workspace: WS },
    recommended: null,
    ...overrides,
  };
}

const CATALOG: LinkCatalog = {
  devices: [{ deviceId: "local", label: "本机", online: true }],
  entries: [
    makeEntry("dsh", { detail: "本机侧栏原生发现" }),
    makeEntry("codex", {
      detail: "Codex 合成发现",
      capabilities: {
        tiers: { sidebar: "unsupported", background: "available", task: "unknown", connector: "setup" },
        create: true,
        resume: true,
        context: true,
        observe: true,
        models: ["codex-1"],
      },
      recommended: "background",
    }),
    makeEntry("antigravity", {
      scope: null,
      detail: "已识别到 Antigravity，等待核验",
    }),
    makeEntry("workbuddy", {
      detail: "WorkBuddy 合成发现",
      capabilities: {
        tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
        create: false,
        resume: false,
        context: false,
        observe: false,
        models: [],
      },
      recommended: null,
    }),
    makeEntry("zcode", {
      detail: "ZCode 合成发现",
      capabilities: {
        tiers: { sidebar: "available", background: "unknown", task: "unsupported", connector: "setup" },
        create: true,
        resume: true,
        context: true,
        observe: true,
        models: ["zc-1"],
      },
      recommended: "sidebar",
    }),
    makeEntry("chatgpt", {
      installed: false,
      scope: null,
      executable: null,
      dataDir: null,
      detail: "未找到 ChatGPT 安装",
    }),
  ],
  directReady: true,
  commandReady: true,
};

function withWorkbuddyReady(): LinkCatalog {
  return {
    ...CATALOG,
    entries: CATALOG.entries.map((entry) => entry.app === "workbuddy"
      ? {
          ...entry,
          capabilities: {
            ...entry.capabilities,
            tiers: { ...entry.capabilities.tiers, connector: "available" },
          },
        }
      : entry),
  };
}

const NODE_READY_CATALOG: LinkCatalog = {
  ...CATALOG,
  entries: [
    makeEntry("dsh", { detail: "远端 DSH 已就绪" }),
    makeEntry("codex", { detail: "远端 Codex 已就绪" }),
  ],
};

const SESSIONS: SessionDto[] = [
  {
    sessionUid: "ses_real_1",
    host: "dsh",
    sessionId: "host-s1",
    botId: "botAlpha",
    botName: "伙伴甲",
    projectId: null,
    projectKey: null,
    streamId: null,
    parentSessionUid: null,
    cwd: WS,
    title: "发布准备会话",
    status: "active",
    timelineSummary: null,
    openedAt: "2026-12-29T09:00:00.000Z",
    lastSeenAt: null,
    closedAt: null,
  },
  {
    sessionUid: "ses_real_2",
    host: "dsh",
    sessionId: "host-s2",
    botId: "botBeta",
    botName: "伙伴乙",
    projectId: null,
    projectKey: null,
    streamId: null,
    parentSessionUid: null,
    cwd: WS,
    title: "晨会纪要",
    status: "idle",
    timelineSummary: null,
    openedAt: "2026-12-29T08:00:00.000Z",
    lastSeenAt: null,
    closedAt: null,
  },
];

const BOTS = [{ botId: "botAlpha", name: "伙伴甲", description: null, avatarUrl: null }];

const STATIONS: StationDto[] = [
  {
    nodeId: "node-remote-1",
    name: "工作室节点",
    host: "192.168.1.50",
    sshUser: "devuser",
    port: 22,
    workDir: "",
    enabled: true,
    lastProbeStatus: "ready",
    lastProbeAt: "2026-12-29T10:00:00.000Z",
    lastProbeDetail: "合成握手记录",
  },
];

const RUNTIME_STATE = { nodes: [], models: [], probeRuns: [], environment: null, executors: [] };

const PAIRING: LinkWorkbuddyPairing = {
  code: "pair-demo-001",
  expiresAt: Date.now() + 600000,
  command: "node",
  args: ["bridge.mjs"],
  root: "D:\\sample\\workbuddy",
  workspace: WS,
  mcpJson: "{\"mcpServers\":{\"superfish-link\":{}}}",
  mcpConfigPath: "D:\\sample\\workbuddy\\mcp.json",
  setupPrompt: "第 1 步合成提示词：把 superfish-link 写入 mcp.json（不带点）并点击信任。",
  pairRunPrompt: "第 2 步合成口令：一次性配对码 pair-demo-001。",
  reconnectPrompt: "继续接单合成口令：不要携带配对码。",
};

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => payload,
  } as unknown as Response;
}

function apiOk(data: unknown, status = 200): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-29T00:00:00.000Z", durationMs: 1 } }, status);
}

function apiFail(message: string, code = "TEST_FAIL", status = 400): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-29T00:00:00.000Z", durationMs: 1 } }, status);
}

function installFetch(): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const url = new URL(raw, "http://localhost");
    let body: any = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const method = (init?.method ?? "GET").toUpperCase();
    const pathname = url.pathname;
    calls.push({ method, path: pathname, search: url.searchParams, body });

    if (method === "GET" && pathname === "/superfish/api/agent-links/catalog") {
      const deviceId = url.searchParams.get("deviceId") ?? "local";
      if (catalogGetOverride) return await catalogGetOverride(deviceId);
      if (catalogByDevice && catalogByDevice[deviceId]) return apiOk(catalogByDevice[deviceId]);
      return apiOk(CATALOG);
    }
    if (method === "GET" && pathname === "/superfish/api/agent-links/binding") return apiOk({ binding: null });
    if (method === "GET" && pathname === "/superfish/api/stations") return apiOk(stationsState);
    if (method === "GET" && pathname === "/superfish/api/n1/bots/options") return apiOk(BOTS);
    if (method === "GET" && pathname === "/superfish/api/sessions") {
      sessionsGetCount += 1;
      if (sessionsGetOverride) return await sessionsGetOverride(sessionsGetCount);
      return apiOk(sessionsList);
    }
    if (method === "POST" && pathname === "/superfish/api/sessions/sync") {
      if (sessionsSyncOverride) return await sessionsSyncOverride();
      return apiOk({ synced: 0 });
    }
    if (method === "GET" && pathname === "/superfish/api/w3/storage/runtime/state") return apiOk(RUNTIME_STATE);

    if (method === "POST" && pathname === "/superfish/api/agent-links/probe") {
      if (linkProbeOverride) return await linkProbeOverride(body);
      if (body?.app === "workbuddy") return apiOk(withWorkbuddyReady());
      const deviceId = body?.deviceId;
      if (typeof deviceId === "string" && deviceId.startsWith("node-")) return apiOk(NODE_READY_CATALOG);
      return apiOk(CATALOG);
    }
    if (method === "POST" && pathname === "/superfish/api/agent-links/workbuddy-pairing") {
      if (workbuddyPairingOverride) return await workbuddyPairingOverride(body);
      return apiOk(PAIRING);
    }
    if (method === "POST" && pathname === "/superfish/api/agent-links/session-bridge-guide") {
      if (bridgeGuideOverride) return await bridgeGuideOverride(body);
      return apiFail("unexpected bridge guide call", "NOT_FOUND", 404);
    }
    if (method === "POST" && pathname === "/superfish/api/agent-links/session-bridge-status") {
      if (bridgeStatusOverride) return await bridgeStatusOverride(body);
      return apiOk({
        app: body?.app === "antigravity" ? "antigravity" : "zcode",
        workspace: WS,
        state: "unpaired",
        detail: "合成桥接状态",
      });
    }

    if (method === "POST" && pathname === "/superfish/api/stations") {
      stationCreateCount += 1;
      const nodeId = `node-new-${stationCreateCount}`;
      const created: StationDto = {
        nodeId,
        name: body?.name ?? "",
        host: body?.host ?? "",
        sshUser: body?.sshUser ?? "",
        port: body?.port ?? 22,
        workDir: body?.workDir ?? "",
        enabled: true,
        lastProbeStatus: "unknown",
        lastProbeAt: null,
        lastProbeDetail: "",
      };
      stationsState = [...stationsState, created];
      return apiOk(created, 201);
    }
    const stationProbe = /^\/superfish\/api\/stations\/([^/]+)\/probe$/.exec(pathname);
    if (method === "POST" && stationProbe) {
      const nodeId = decodeURIComponent(stationProbe[1]!);
      if (nodeId.startsWith("node-new-")) {
        if (stationProbeOverride) return await stationProbeOverride(nodeId);
        return apiOk({
          status: addProbeReady ? "ready" : "offline",
          detail: addProbeReady ? "合成握手成功" : "SSH 握手超时",
          probedAt: "2026-12-29T10:05:00.000Z",
        });
      }
      if (existingStationProbeOverride) return await existingStationProbeOverride(nodeId);
      return apiOk({ status: "ready", detail: "合成握手成功", probedAt: "2026-12-29T10:05:00.000Z" });
    }
    const stationDelete = /^\/superfish\/api\/stations\/([^/]+)$/.exec(pathname);
    if (method === "DELETE" && stationDelete) {
      const nodeId = decodeURIComponent(stationDelete[1]!);
      if (stationDeleteOverride) {
        const res = await stationDeleteOverride(nodeId);
        if (res.ok) stationsState = stationsState.filter((station) => station.nodeId !== nodeId);
        return res;
      }
      stationsState = stationsState.filter((station) => station.nodeId !== nodeId);
      return apiOk({ deleted: true, nodeId });
    }
    return apiFail(`unhandled ${method} ${pathname}`, "NOT_FOUND", 404);
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  calls = [];
  stationCreateCount = 0;
  addProbeReady = false;
  stationsState = STATIONS.map((station) => ({ ...station }));
  catalogByDevice = null;
  stationProbeOverride = null;
  existingStationProbeOverride = null;
  stationDeleteOverride = null;
  linkProbeOverride = null;
  workbuddyPairingOverride = null;
  bridgeGuideOverride = null;
  bridgeStatusOverride = null;
  sessionsList = SESSIONS.map((session) => ({ ...session }));
  sessionsSyncOverride = null;
  catalogGetOverride = null;
  sessionsGetOverride = null;
  sessionsGetCount = 0;
  clearSuperfishCache();
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

function findAgentRow(labelPart: string): HTMLButtonElement {
  const btn = Array.from(document.querySelectorAll<HTMLButtonElement>(".sf-dab-list button.sf-dab-agent-row"))
    .find((el) => (el.textContent ?? "").includes(labelPart));
  expect(btn, `未找到 Agent 行：${labelPart}`).toBeTruthy();
  return btn!;
}

/** 直接点左侧 Agent 列表中的应用行（真实 <button class="sf-dab-agent-row" aria-pressed> 控件）。 */
function clickAgentRow(labelPart: string): HTMLButtonElement {
  const btn = findAgentRow(labelPart);
  fireEvent.click(btn);
  expect(btn.getAttribute("aria-pressed")).toBe("true");
  return btn;
}

/** 新看板以设备空间为主：点左侧「选择设备空间」组内真实空间按钮（替代旧「当前设备」原生 select）。 */
function clickDeviceSpace(namePart: string): HTMLButtonElement {
  const group = screen.getByRole("group", { name: "选择设备空间" });
  const btn = within(group).getAllByRole("button")
    .find((el) => (el.textContent ?? "").includes(namePart));
  expect(btn, `未找到设备空间按钮：${namePart}`).toBeTruthy();
  fireEvent.click(btn!);
  expect(btn!.getAttribute("aria-pressed")).toBe("true");
  return btn!;
}

/** 当前设备目录 GET 提交完成并渲染出全部 6 个 Agent 行（替代旧「已就绪（N）」分组汇总文案）。 */
async function waitForBoardAgents(): Promise<void> {
  await waitFor(() => {
    expect(document.querySelectorAll(".sf-dab-list .sf-dab-agent-row")).toHaveLength(6);
    expect(screen.queryByText("正在读取已有探测结果…")).toBeNull();
  });
}

/** 通过真实 SfSelect 触发按钮与 role=option 选择「本机应用」，并核验触发器显示值已更新。 */
async function chooseLocalApp(dialog: HTMLElement, optionLabel: string): Promise<void> {
  const trigger = within(dialog).getByRole("button", { name: "本机应用" });
  fireEvent.click(trigger);
  const option = await within(dialog).findByRole("option", { name: optionLabel });
  fireEvent.click(option);
  await waitFor(() => expect(trigger.textContent).toContain(optionLabel));
}

function detailPanel(): HTMLElement {
  const panel = document.querySelector<HTMLElement>(".sf-dab-detail");
  expect(panel).toBeTruthy();
  return panel!;
}

/** 按 CSS Custom Properties 规范代入 var(--x, fallback)：jsdom 的 computed fontSize 原样保留 var() 字符串，须显式代入后再判数值。 */
function substituteCssVars(input: string, el: HTMLElement, depth = 0): string {
  if (depth > 10) throw new Error(`font-size var() 嵌套过深：${input}`);
  let out = "";
  let i = 0;
  while (i < input.length) {
    if (input.startsWith("var(", i)) {
      let paren = 1;
      let j = i + 4;
      for (; j < input.length && paren > 0; j += 1) {
        if (input[j] === "(") paren += 1;
        else if (input[j] === ")") paren -= 1;
      }
      if (paren !== 0) throw new Error(`非法 var() 表达式：${input}`);
      const inner = input.slice(i + 4, j - 1);
      let commaIdx = -1;
      let innerParen = 0;
      for (let k = 0; k < inner.length; k += 1) {
        if (inner[k] === "(") innerParen += 1;
        else if (inner[k] === ")") innerParen -= 1;
        else if (inner[k] === "," && innerParen === 0) { commaIdx = k; break; }
      }
      const varName = (commaIdx >= 0 ? inner.slice(0, commaIdx) : inner).trim();
      const fallback = commaIdx >= 0 ? inner.slice(commaIdx + 1).trim() : "";
      const defined = getComputedStyle(el).getPropertyValue(varName).trim();
      const replacement = defined && defined !== "initial" ? defined : fallback;
      if (!replacement) throw new Error(`CSS 变量未定义且无回退（拒绝按未知字号放行）：${varName}，font-size=${input}`);
      out += substituteCssVars(replacement, el, depth + 1);
      i = j;
    } else {
      out += input[i];
      i += 1;
    }
  }
  return out.trim();
}

function declaredFontSizeOf(el: HTMLElement): string {
  const computed = getComputedStyle(el).fontSize;
  if (computed && computed.trim()) return computed.trim();
  if (el.style.fontSize) return el.style.fontSize.trim();
  let ruleValue = "";
  for (const sheet of Array.from(el.ownerDocument.styleSheets)) {
    let rules: CSSRuleList;
    try { rules = sheet.cssRules; } catch { continue; }
    if (!rules) continue;
    for (const rule of Array.from(rules)) {
      const styleRule = rule as CSSStyleRule;
      if (styleRule.selectorText && styleRule.style?.fontSize) {
        try { if (el.matches(styleRule.selectorText)) ruleValue = styleRule.style.fontSize; } catch { /* 忽略伪元素等选择器 */ }
      }
    }
  }
  if (ruleValue) return ruleValue.trim();
  if (el.parentElement) return declaredFontSizeOf(el.parentElement);
  throw new Error(`无法确定元素 font-size：${el.outerHTML.slice(0, 120)}`);
}

/** 计算元素真实 px 字号；任何无法解析的值都响亮报错，绝不因 NaN 或空字符串静默放行。 */
function computedFontPx(el: HTMLElement): number {
  const raw = declaredFontSizeOf(el);
  const resolved = substituteCssVars(raw, el);
  const match = /^([0-9]*\.?[0-9]+)(px|pt|rem)?$/.exec(resolved);
  if (!match) throw new Error(`无法解析的字号（非确定 px 值）：resolved=${resolved}，raw=${raw}，元素=${el.outerHTML.slice(0, 120)}`);
  const num = Number.parseFloat(match[1]!);
  if (!Number.isFinite(num)) throw new Error(`字号非有限数值：${resolved}`);
  if (match[2] === "pt") return (num * 4) / 3;
  if (match[2] === "rem") return num * 16;
  return num;
}

/** 校验面板内所有直接含文字节点的元素计算字号均 >= 15px（含 CSS var() 代入后的真实值）。 */
function expectReadableFontsAtLeast15(root: HTMLElement): void {
  const elements = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))];
  let checked = 0;
  for (const el of elements) {
    const hasOwnText = Array.from(el.childNodes).some((node) => node.nodeType === 3 && (node.textContent ?? "").trim().length > 0);
    if (!hasOwnText) continue;
    checked += 1;
    expect(
      computedFontPx(el),
      `文字字号须 >=15px：${el.tagName}.${String(el.className)} "${(el.textContent ?? "").trim().slice(0, 24)}"`,
    ).toBeGreaterThanOrEqual(15);
  }
  expect(checked).toBeGreaterThan(0);
}

const BRIDGE_GUIDE_BASE = {
  workspace: WS,
  mcpName: "superfish-link",
  command: "node",
  args: ["bridge.mjs"],
  mcpConfigPath: "D:\\sample\\bridge\\mcp.json",
  uiEntry: "设置 → MCP",
  activationNote: "保存后重启会话",
  mcpJson: "{}",
  code: "sb-code-001",
  setupPrompt: "MCP 桥接第 1 步合成提示词文本",
  pairRunPrompt: "MCP 桥接第 2 步合成口令文本",
  resumePrompt: "继续接单合成口令",
};

/** 构造后端真实 200 catalog 形状：workbuddy scope=null、connector=unknown、失败原因写在 entry.detail。 */
function catalogWithWorkbuddyDetail(detail: string, connector: "unknown" | "available" = "unknown"): LinkCatalog {
  return {
    ...CATALOG,
    entries: CATALOG.entries.map((entry) => entry.app === "workbuddy"
      ? makeEntry("workbuddy", {
          installed: true,
          scope: null,
          detail,
          capabilities: {
            tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector },
            create: false,
            resume: false,
            context: false,
            observe: false,
            models: [],
          },
        })
      : entry),
  };
}

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  clearSuperfishCache();
});

describe("DeviceAgentBoard", () => {
  it("打开只发 GET、无自动 POST；两个锚点存在；点探测才发一次 POST /agent-links/probe", async () => {
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();

    expect(document.querySelector('[data-setting-anchor="probe-runtime"]')).toBeTruthy();
    expect(document.querySelector('[data-setting-anchor="probe-agents"]')).toBeTruthy();
    await waitFor(() => {
      expect(calls.some((call) => call.method === "GET" && call.path === "/superfish/api/agent-links/catalog")).toBe(true);
      expect(calls.some((call) => call.method === "GET" && call.path === "/superfish/api/stations")).toBe(true);
      expect(calls.some((call) => call.method === "GET" && call.path === "/superfish/api/sessions")).toBe(true);
    });
    // P2-9：看板不再发无用的 /n1/bots/options GET。
    expect(calls.some((call) => call.path === "/superfish/api/n1/bots/options")).toBe(false);
    expect(calls.some((call) => call.method !== "GET")).toBe(false);
    expect(calls.some((call) => call.path.includes("workbuddy-pairing"))).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "检测全部" }));
    await waitFor(() => {
      expect(calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/probe")).toHaveLength(1);
    });
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
    expect(calls.find((call) => call.method === "POST")?.body).toEqual({ deviceId: "local" });
  });

  it("WorkBuddy 免选会话：无会话选择器与绑定入口，显式点击生成后按内部锚点发一次 pairing 并支持复制", async () => {
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();

    const wbRow = clickAgentRow("WorkBuddy");
    fireEvent.click(wbRow);
    await screen.findByText("WorkBuddy 接入引导");
    expect(screen.queryByText("选择用于接收配对的会话")).toBeNull();
    expect(screen.queryByRole("combobox", { name: /会话/ })).toBeNull();
    expect(screen.queryByText(/配对口令与这个会话绑定/)).toBeNull();
    expect(screen.queryByText(/请先选择接收任务的会话/)).toBeNull();
    expect(screen.queryByRole("button", { name: "绑定到会话" })).toBeNull();
    expect(calls.filter((call) => call.path === "/superfish/api/agent-links/workbuddy-pairing")).toHaveLength(0);

    const generate = screen.getByRole("button", { name: "生成接入提示词" }) as HTMLButtonElement;
    expect(generate.disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "复制第 1 步提示词" })).toBeNull();

    fireEvent.click(generate);
    await waitFor(() => {
      expect(calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/workbuddy-pairing")).toHaveLength(1);
    });
    const pairingCall = calls.find((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/workbuddy-pairing")!;
    expect(pairingCall.body).toEqual({ sessionUid: "ses_real_1" });
    expect(calls.some((call) => call.path === "/superfish/api/sessions/sync")).toBe(false);

    expect(await screen.findByText(/第 1 步合成提示词/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制第 1 步提示词" })).toBeTruthy();
    expect(screen.getAllByText(/第 2 步合成口令/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "复制第 2 步口令" })).toBeTruthy();
    expect(screen.getByText(`本次接入使用的工作目录：${WS}`)).toBeTruthy();
    expect(screen.getAllByText(/mcp\.json（不带点）/).length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "复制第 1 步提示词" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PAIRING.setupPrompt));
    fireEvent.click(screen.getByRole("button", { name: "复制第 2 步口令" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PAIRING.pairRunPrompt));

    // 抽样检查字号 >= 15px
    const statusLamp = document.querySelector<HTMLElement>('[data-wb-state="unpaired"] strong');
    expect(statusLamp?.textContent).toBe("待配对");
    for (const element of [generate, statusLamp!, wbRow, screen.getByRole("button", { name: "复制第 1 步提示词" })]) {
      expect(computedFontPx(element)).toBeGreaterThanOrEqual(15);
    }
  });

  it("配置设备弹窗：失败回滚 DELETE 并如实报错；重试 ready 不发 DELETE，完成后切到新设备并关闭弹窗", async () => {
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();

    fireEvent.click(screen.getByRole("button", { name: "添加设备" }));
    await screen.findByRole("dialog");
    await waitFor(() => expect(screen.getByRole("tab", { name: "添加设备" }).getAttribute("aria-selected")).toBe("true"));
    fireEvent.change(screen.getByLabelText("设备主机地址"), { target: { value: "192.168.1.60" } });
    fireEvent.change(screen.getByLabelText("设备登录用户名"), { target: { value: "devuser" } });
    fireEvent.click(screen.getByRole("button", { name: "测试并添加设备" }));

    await waitFor(() => {
      expect(calls.some((call) => call.method === "DELETE" && call.path === "/superfish/api/stations/node-new-1")).toBe(true);
    });
    expect(screen.getByText(/连接未通过：SSH 握手超时/)).toBeTruthy();
    expect(screen.queryByText("添加成功")).toBeNull();
    expect(screen.queryByRole("button", { name: "完成并选择这台设备" })).toBeNull();
    const createCall = calls.find((call) => call.method === "POST" && call.path === "/superfish/api/stations")!;
    expect(createCall.body).toEqual({
      name: "devuser@192.168.1.60",
      host: "192.168.1.60",
      sshUser: "devuser",
      port: 22,
    });

    // 第二次重试：probe ready → 不清理、出现单一完成主按钮。
    addProbeReady = true;
    fireEvent.click(screen.getByRole("button", { name: "重试测试连接" }));
    const finish = await screen.findByRole("button", { name: "完成并选择这台设备" });
    expect(screen.getAllByRole("button", { name: "完成并选择这台设备" })).toHaveLength(1);
    expect(calls.some((call) => call.method === "DELETE" && call.path === "/superfish/api/stations/node-new-2")).toBe(false);
    expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
    expect(screen.getByText(/握手成功并已保留设备；已识别到 2 个可用 Agent/)).toBeTruthy();

    fireEvent.click(finish);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => {
      const activeSpaces = document.querySelectorAll<HTMLButtonElement>('.sf-dab-space[aria-pressed="true"]');
      expect(activeSpaces).toHaveLength(1);
      expect(activeSpaces[0]?.textContent).toContain("devuser@192.168.1.60");
    });
    await waitFor(() => {
      expect(calls.some((call) => call.method === "GET" && call.path === "/superfish/api/agent-links/catalog" && call.search.get("deviceId") === "node-new-2")).toBe(true);
    });
  });

  it("AI 代配 tab：显示两份提示词；点击复制调用 clipboard.writeText 并显示已复制", async () => {
    installFetch();
    render(<DeviceConfigDialog open initialTab="add" initialDeviceId="local" onClose={vi.fn()} />);
    await screen.findByRole("dialog");
    fireEvent.click(screen.getByRole("button", { name: "复制提示词让 AI 帮我配" }));

    expect(screen.getByText("给本机 AI 的提示词")).toBeTruthy();
    expect(screen.getByText("给另一台电脑 AI 的提示词")).toBeTruthy();
    expect(screen.getByText(/配置文件名是 mcp\.json（不带点）/)).toBeTruthy();
    const copyButtons = screen.getAllByRole("button", { name: "复制提示词" });
    expect(copyButtons).toHaveLength(2);

    fireEvent.click(copyButtons[0]!);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(String(writeText.mock.calls[0]?.[0])).toContain("mcp.json");
    await screen.findByText("已复制");

    fireEvent.click(copyButtons[1]!);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(String(writeText.mock.calls[1]?.[0])).toContain("OpenSSH");
  });

  it("DeviceConfigDialog 完成后以 newNodeId 回调 onDevicesChanged 并关闭", async () => {
    addProbeReady = true;
    installFetch();
    const onClose = vi.fn();
    const onDevicesChanged = vi.fn();
    render(
      <DeviceConfigDialog
        open
        initialTab="add"
        initialDeviceId="local"
        onClose={onClose}
        onDevicesChanged={onDevicesChanged}
      />,
    );
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText("设备主机地址"), { target: { value: "192.168.1.61" } });
    fireEvent.change(screen.getByLabelText("设备登录用户名"), { target: { value: "devuser" } });
    fireEvent.change(screen.getByLabelText("设备名称"), { target: { value: "书房电脑" } });
    fireEvent.click(screen.getByRole("button", { name: "测试并添加设备" }));

    const finish = await screen.findByRole("button", { name: "完成并选择这台设备" });
    expect(calls.some((call) => call.method === "DELETE")).toBe(false);
    fireEvent.click(finish);
    expect(onDevicesChanged).toHaveBeenCalledWith("node-new-1");
    expect(onClose).toHaveBeenCalled();
  });

  it("设置页所有应用（含已就绪 codex）均无「绑定到会话」按钮或 SessionLinkForm，全程无绑定请求", async () => {
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();

    const labels = ["DeepSeek Harness", "包内 Codex", "Antigravity", "WorkBuddy", "ZCode", "普通聊天"];
    for (const label of labels) {
      clickAgentRow(label);
      expect(screen.queryByRole("button", { name: "绑定到会话" })).toBeNull();
      expect(screen.queryByRole("button", { name: "确认绑定" })).toBeNull();
      expect(detailPanel().textContent).not.toContain("绑定到会话");
      expect(screen.queryAllByRole("combobox")).toHaveLength(0);
      expect(document.querySelectorAll(".sf-dab-root select")).toHaveLength(0);
    }

    expect(calls.some((call) => call.path === "/superfish/api/agent-links/bind")).toBe(false);
    expect(calls.some((call) => call.path === "/superfish/api/agent-links/unbind")).toBe(false);
    expect(calls.some((call) => call.path === "/superfish/api/agent-links/binding")).toBe(false);
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("WB 配对迟滞：生成提示词途中切换应用并切回 → 迟到响应不展示，按钮复位可用", async () => {
    installFetch();
    let releasePairing: (() => void) | null = null;
    let pairingStarted = 0;
    workbuddyPairingOverride = async () => {
      pairingStarted += 1;
      await new Promise<void>((resolve) => { releasePairing = resolve; });
      return apiOk(PAIRING);
    };
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();

    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");
    const generate = screen.getByRole("button", { name: "生成接入提示词" }) as HTMLButtonElement;
    expect(generate.disabled).toBe(false);
    fireEvent.click(generate);
    await waitFor(() => expect(pairingStarted).toBe(1));
    expect((screen.getByRole("button", { name: "正在生成接入提示词…" }) as HTMLButtonElement).disabled).toBe(true);

    // 响应未回之前切到其它应用再切回 WorkBuddy
    clickAgentRow("包内 Codex");
    await screen.findByText(/直连应用，无需提示词/);
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");
    expect((screen.getByRole("button", { name: "生成接入提示词" }) as HTMLButtonElement).disabled).toBe(false);

    // 旧在途响应迟到返回 → 必须被丢弃，绝不展示
    await act(async () => {
      releasePairing?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole("button", { name: "复制第 1 步提示词" })).toBeNull();
    expect(screen.queryByText(/第 1 步合成提示词/)).toBeNull();
    expect(screen.queryByText(/pair-demo-001/)).toBeNull();
    expect((screen.getByRole("button", { name: "生成接入提示词" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("SB 接入提示词迟滞：生成途中切换应用 → 迟到提示词不展示且新应用按钮复位", async () => {
    installFetch();
    let releaseGuide: (() => void) | null = null;
    let guideStarted = 0;
    const GUIDE = {
      ...BRIDGE_GUIDE_BASE,
      app: "zcode",
      expiresAt: Date.now() + 600000,
      setupPrompt: "ZCode 桥接合成提示词文本",
      pairRunPrompt: "ZCode 桥接合成口令文本",
    };
    bridgeGuideOverride = async () => {
      guideStarted += 1;
      await new Promise<void>((resolve) => { releaseGuide = resolve; });
      return apiOk(GUIDE);
    };
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    clickAgentRow("ZCode");
    await screen.findByText("备选：通过 MCP 提示词让应用里的会话自己接单");
    const generate = screen.getByRole("button", { name: "生成 MCP 接入提示词" }) as HTMLButtonElement;
    expect(generate.disabled).toBe(false);
    fireEvent.click(generate);
    await waitFor(() => expect(guideStarted).toBe(1));
    expect((screen.getByRole("button", { name: "正在生成接入提示词…" }) as HTMLButtonElement).disabled).toBe(true);

    clickAgentRow("Antigravity");
    await waitFor(() => expect((screen.getByRole("button", { name: "生成 MCP 接入提示词" }) as HTMLButtonElement).disabled).toBe(false));

    await act(async () => {
      releaseGuide?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByText("ZCode 桥接合成提示词文本")).toBeNull();
    expect(screen.queryByText("ZCode 桥接合成口令文本")).toBeNull();
    expect(screen.queryByRole("button", { name: "复制第 1 步提示词" })).toBeNull();
    expect((screen.getByRole("button", { name: "生成 MCP 接入提示词" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("设备 probe 竞态：切到设备 B 后旧设备 A 的迟到探测不覆盖 B 目录（已就绪 2 而非 4）", async () => {
    installFetch();
    catalogByDevice = { "node-remote-1": NODE_READY_CATALOG };
    let releaseProbe: (() => void) | null = null;
    let probedDevice: string | null = null;
    linkProbeOverride = async (body) => {
      probedDevice = typeof body?.deviceId === "string" ? body.deviceId : null;
      if (body?.deviceId === "local") {
        await new Promise<void>((resolve) => { releaseProbe = resolve; });
        return apiOk(CATALOG);
      }
      if (body?.deviceId === "node-remote-1") return apiOk(NODE_READY_CATALOG);
      return apiOk(CATALOG);
    };
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();

    fireEvent.click(screen.getByRole("button", { name: "检测全部" }));
    await waitFor(() => expect(probedDevice).toBe("local"));
    const detectAllBtn = screen.getByRole("button", { name: "检测全部" }) as HTMLButtonElement;
    expect(detectAllBtn.disabled).toBe(true);
    expect(detectAllBtn.getAttribute("aria-busy")).toBe("true");

    // 在途时切到远端设备空间 node-remote-1 → GET catalog 返回 NODE_READY_CATALOG（dsh 已核验、codex 可连接，无本机原生已连接）
    clickDeviceSpace("工作室节点");
    await waitFor(() => {
      expect(findAgentRow("DeepSeek Harness").textContent).toContain("已核验");
      expect(findAgentRow("包内 Codex").textContent).toContain("可连接");
    });
    expect(document.querySelector('[data-setting-anchor="probe-runtime"]')).toBeNull();
    expect(document.querySelector('.sf-dab-space[aria-pressed="true"]')?.textContent).toContain("工作室节点");

    // 旧设备 A 的迟到 probe（返回本机目录）settle → 必须被丢弃，远端目录不被覆盖
    await act(async () => {
      releaseProbe?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(findAgentRow("DeepSeek Harness").textContent).toContain("已核验");
    expect(findAgentRow("DeepSeek Harness").textContent).not.toContain("原生已连接");
    expect(findAgentRow("ZCode").textContent).toContain("尚未探测");
    expect(document.querySelector('[data-setting-anchor="probe-runtime"]')).toBeNull();
    expect(document.querySelector('.sf-dab-space[aria-pressed="true"]')?.textContent).toContain("工作室节点");
    const detectAllAfter = screen.getByRole("button", { name: "检测全部" }) as HTMLButtonElement;
    expect(detectAllAfter.disabled).toBe(false);
    expect(detectAllAfter.getAttribute("aria-busy")).not.toBe("true");
  });
});

describe("DeviceConfigDialog 盲审整改回归（锁、回滚与迟到响应）", () => {
  function renderAdd() {
    const onClose = vi.fn();
    const onDevicesChanged = vi.fn();
    const view = render(
      <DeviceConfigDialog open initialTab="add" initialDeviceId="local" onClose={onClose} onDevicesChanged={onDevicesChanged} />,
    );
    return { ...view, onClose, onDevicesChanged };
  }
  function fillInputsAndClickAdd(): void {
    fireEvent.change(screen.getByLabelText("设备主机地址"), { target: { value: "192.168.1.60" } });
    fireEvent.change(screen.getByLabelText("设备登录用户名"), { target: { value: "devuser" } });
    fireEvent.click(screen.getByRole("button", { name: "测试并添加设备" }));
  }
  /** 底部「关闭」按钮（SfDialog 右上角另有一个图标关闭按钮，同名「关闭」）。 */
  function footerCloseButton(): HTMLButtonElement {
    const found = screen.getAllByRole("button", { name: "关闭" })
      .find((button) => (button.textContent ?? "").trim() === "关闭");
    expect(found).toBeTruthy();
    return found as HTMLButtonElement;
  }

  it("同步双击「测试并添加设备」只发 1 次 POST /stations", async () => {
    installFetch();
    renderAdd();
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText("设备主机地址"), { target: { value: "192.168.1.60" } });
    fireEvent.change(screen.getByLabelText("设备登录用户名"), { target: { value: "devuser" } });
    const btn = screen.getByRole("button", { name: "测试并添加设备" });
    act(() => {
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "DELETE" && c.path === "/superfish/api/stations/node-new-1")).toHaveLength(1);
    });
    await screen.findByText(/连接未通过：SSH 握手超时/);
    expect(calls.filter((c) => c.method === "POST" && c.path === "/superfish/api/stations")).toHaveLength(1);
  });

  it("probe 未完成时 open 变 false：迟到响应不写 UI，但已建设备仍执行 DELETE 回滚；重开为干净 idle", async () => {
    installFetch();
    let releaseProbe: (() => void) | null = null;
    let probeStarted = 0;
    stationProbeOverride = (_nodeId) => {
      probeStarted += 1;
      return new Promise<Response>((resolve) => {
        releaseProbe = () => resolve(apiOk({ status: "offline", detail: "关窗后迟到的离线结论", probedAt: "2026-12-29T10:05:00.000Z" }));
      });
    };
    const onClose = vi.fn();
    const { rerender } = render(<DeviceConfigDialog open initialTab="add" initialDeviceId="local" onClose={onClose} />);
    await screen.findByRole("dialog");
    fillInputsAndClickAdd();
    await waitFor(() => expect(probeStarted).toBe(1));
    expect((screen.getByRole("button", { name: "正在握手并探测…" }) as HTMLButtonElement).disabled).toBe(true);

    // 模拟用户关窗（组件未卸载，open=false）
    rerender(<DeviceConfigDialog open={false} initialTab="add" initialDeviceId="local" onClose={onClose} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    // 这时旧 probe 才返回离线
    await act(async () => {
      releaseProbe?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // 关窗也必须回滚未验证节点
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "DELETE" && c.path === "/superfish/api/stations/node-new-1")).toHaveLength(1);
    });
    expect(screen.queryByText(/关窗后迟到的离线结论/)).toBeNull();

    // 重新打开：全新 idle，无错误残留，未多发 POST
    rerender(<DeviceConfigDialog open initialTab="add" initialDeviceId="local" onClose={onClose} />);
    await screen.findByRole("dialog");
    const freshBtn = screen.getByRole("button", { name: "测试并添加设备" }) as HTMLButtonElement;
    expect(freshBtn.disabled).toBe(false);
    expect(screen.queryByText(/连接未通过/)).toBeNull();
    expect(screen.queryByText(/关窗后迟到的离线结论/)).toBeNull();
    expect(calls.filter((c) => c.method === "POST" && c.path === "/superfish/api/stations")).toHaveLength(1);
  });

  it("关窗重开后第 2 次测试在途：第 1 次迟到 settle 不清新锁（关闭按钮仍禁用、Escape 仍被否决），旧节点仍回滚", async () => {
    installFetch();
    const releases: Record<string, () => void> = {};
    const started: string[] = [];
    stationProbeOverride = (nodeId) => {
      started.push(nodeId);
      return new Promise<Response>((resolve) => {
        releases[nodeId] = () => resolve(apiOk({ status: "offline", detail: `离线结论-${nodeId}`, probedAt: "2026-12-29T10:05:00.000Z" }));
      });
    };
    const onClose = vi.fn();
    const { rerender } = render(<DeviceConfigDialog open initialTab="add" initialDeviceId="local" onClose={onClose} />);
    await screen.findByRole("dialog");
    fillInputsAndClickAdd();
    await waitFor(() => expect(started).toEqual(["node-new-1"]));

    rerender(<DeviceConfigDialog open={false} initialTab="add" initialDeviceId="local" onClose={onClose} />);
    rerender(<DeviceConfigDialog open initialTab="add" initialDeviceId="local" onClose={onClose} />);
    await screen.findByRole("dialog");
    fillInputsAndClickAdd();
    await waitFor(() => expect(started).toEqual(["node-new-1", "node-new-2"]));
    expect(calls.filter((c) => c.method === "POST" && c.path === "/superfish/api/stations")).toHaveLength(2);

    // 第 1 次迟到 settle（离线）→ 回滚 node-new-1，但绝不能清掉第 2 次的锁（busyRef/testingRef）
    await act(async () => {
      releases["node-new-1"]?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "DELETE" && c.path === "/superfish/api/stations/node-new-1")).toHaveLength(1);
    });
    const secondBtn = screen.getByRole("button", { name: "正在握手并探测…" }) as HTMLButtonElement;
    expect(secondBtn.disabled).toBe(true);
    // 若旧 finally 误清新锁：busy 会变 false → 关闭按钮可点、Escape 会关闭弹窗。这里必须仍被锁住。
    expect(footerCloseButton().disabled).toBe(true);
    act(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeTruthy();
    // 再次尝试点击（禁用按钮 + 直接原生派发）都不能发第 3 次 POST /stations
    act(() => {
      secondBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    fireEvent.click(secondBtn);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls.filter((c) => c.method === "POST" && c.path === "/superfish/api/stations")).toHaveLength(2);

    // 第 2 次迟到 settle → 回滚 node-new-2，UI 正常显示第 2 次结论
    await act(async () => {
      releases["node-new-2"]?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await screen.findByText(/连接未通过：离线结论-node-new-2/);
    await waitFor(() => {
      expect(calls.filter((c) => c.method === "DELETE" && c.path === "/superfish/api/stations/node-new-2")).toHaveLength(1);
    });
    expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
    expect(screen.queryByText(/离线结论-node-new-1/)).toBeNull();
    expect(screen.getByRole("button", { name: "重试测试连接" })).toBeTruthy();
    expect(footerCloseButton().disabled).toBe(false);
  });

  it("DELETE 回滚失败：文案含「自动清理未完成节点失败」与节点编号，绝不含「已自动清理未完成节点」矛盾句", async () => {
    installFetch();
    stationDeleteOverride = () => apiFail("合成删除失败", "DELETE_FAIL", 500);
    renderAdd();
    await screen.findByRole("dialog");
    fillInputsAndClickAdd();
    const alert = await screen.findByText(/自动清理未完成节点失败/);
    const text = alert.textContent ?? "";
    expect(text).toContain("连接未通过：SSH 握手超时");
    expect(text).toContain("（编号 node-new-1）");
    expect(text).toContain("请到「当前设备配置」中手动移除");
    expect(text).not.toContain("已自动清理未完成节点");
    expect(text).not.toContain("未保留该设备");
    expect(screen.queryByRole("button", { name: "完成并选择这台设备" })).toBeNull();
  });

  it("握手 probe ready 但 Agent 扫描失败：不发 DELETE、保留设备并如实提示，可完成添加", async () => {
    addProbeReady = true;
    installFetch();
    linkProbeOverride = (body) => {
      if (typeof body?.deviceId === "string" && body.deviceId.startsWith("node-new-")) {
        return apiFail("Agent 扫描暂不可用", "SCAN_FAIL", 500);
      }
      return apiOk(CATALOG);
    };
    renderAdd();
    await screen.findByRole("dialog");
    fillInputsAndClickAdd();
    const notice = await screen.findByText(/设备连接已打通并已保留；设备内 Agent 扫描暂未返回结果：Agent 扫描暂不可用/);
    expect(notice.textContent).toContain("可稍后在设备页点「探测」重试");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(screen.getByRole("button", { name: "完成并选择这台设备" })).toBeTruthy();
    expect(screen.queryByText(/连接未通过/)).toBeNull();
  });

  it("存量远端设备重新测试失败：不发 DELETE、保留记录并如实报错", async () => {
    installFetch();
    existingStationProbeOverride = () => apiFail("存量设备合成握手失败", "TEST_FAIL", 500);
    render(<DeviceConfigDialog open initialDeviceId="node-remote-1" onClose={vi.fn()} />);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.textContent).toContain("设备空间：工作室节点"));
    expect(dialog.textContent).toContain("远端设备：工作室节点");
    expect(within(dialog).queryByLabelText("要配置的设备")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "重新测试连接" }));
    const alert = await screen.findByText(/连接测试未通过：存量设备合成握手失败/);
    expect(alert.getAttribute("role")).toBe("alert");
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(stationsState.some((s) => s.nodeId === "node-remote-1")).toBe(true);
    expect(screen.getByRole("button", { name: "重新测试连接" })).toBeTruthy();
  });

  it("打开配置弹窗后未点位置保存时，「校验并保存位置」按钮不显示「正在校验并保存…」", async () => {
    installFetch();
    render(<DeviceConfigDialog open initialLocationOpen initialDeviceId="local" onClose={vi.fn()} />);
    await screen.findByRole("dialog");
    const locBtn = screen.getByRole("button", { name: "校验并保存位置" }) as HTMLButtonElement;
    expect(locBtn.textContent).toBe("校验并保存位置");
    expect(screen.queryByRole("button", { name: "正在校验并保存…" })).toBeNull();
    // 未填位置时禁用，但文案必须是静默态
    expect(locBtn.disabled).toBe(true);
  });
});

describe("DeviceAgentBoard 方案 A 新契约", () => {
  const wbPairingPosts = (): Call[] => calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/workbuddy-pairing");
  const probePosts = (): Call[] => calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/probe");

  it("本机 dsh 在 scope=null、四档 unknown 时左侧归原生已连接，右侧显示原生说明且无待配置/待核验/不支持/绑定字样", async () => {
    catalogByDevice = {
      local: {
        ...CATALOG,
        entries: CATALOG.entries.map((entry) => entry.app === "dsh"
          ? makeEntry("dsh", {
              scope: null,
              detail: "已识别到该应用，尚未核验位置或可用档位",
              capabilities: {
                tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
                create: false,
                resume: false,
                context: false,
                observe: false,
                models: [],
              },
            })
          : entry),
      },
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitFor(() => expect(document.querySelectorAll(".sf-dab-list button").length).toBe(6));

    const dshRow = Array.from(document.querySelectorAll<HTMLButtonElement>(".sf-dab-list button"))
      .find((el) => (el.textContent ?? "").includes("DeepSeek Harness"))!;
    expect(dshRow.textContent).toContain("原生已连接");
    expect(dshRow.textContent).not.toContain("待核验");
    expect(dshRow.textContent).not.toContain("待配置");

    const panel = detailPanel();
    expect(panel.textContent).toContain("本机 DeepSeek Harness 原生已连接，可直接使用，无需任何配置或接入提示词。");
    expect(panel.textContent).toContain("侧栏会话");
    for (const forbidden of ["待配置", "待核验位置", "不支持", "新建：不支持", "绑定到会话", "校正本机程序位置"]) {
      expect(panel.textContent).not.toContain(forbidden);
    }
    expect(screen.queryByRole("button", { name: "绑定到会话" })).toBeNull();
    expect(screen.queryByRole("button", { name: "校正本机程序位置" })).toBeNull();
    expect(panel.querySelector(".sf-dab-chip")?.textContent).toBe("原生已连接");
    expectReadableFontsAtLeast15(panel);
  });

  it("远端设备 dsh（scope=null）左侧不标原生已连接，右侧显示未核验/已核验与检测连接且无绑定或新建不支持", async () => {
    const remoteBase = makeEntry("dsh", {
      scope: null,
      detail: "远端 DeepSeek Harness 已识别待核验",
      capabilities: {
        tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
        create: false,
        resume: false,
        context: false,
        observe: false,
        models: [],
      },
    });
    const remoteUnverified: LinkCatalog = {
      devices: [{ deviceId: "node-remote-1", label: "工作室节点", online: true, onlineState: "online" }],
      entries: [remoteBase, makeEntry("codex")],
      directReady: false,
      commandReady: false,
    };
    const remoteVerified: LinkCatalog = {
      ...remoteUnverified,
      entries: [
        makeEntry("dsh", { scope: { app: "dsh", deviceId: "node-remote-1", profileId: "prof-remote-dsh", workspace: WS }, detail: "远端 DeepSeek Harness 已核验" }),
        makeEntry("codex"),
      ],
    };
    catalogByDevice = { local: CATALOG, "node-remote-1": remoteUnverified };
    linkProbeOverride = (body) => {
      if (body?.deviceId === "node-remote-1" && body?.app === "dsh") return apiOk(remoteVerified);
      return apiOk(remoteUnverified);
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();

    clickDeviceSpace("工作室节点");
    // 远端只有 codex 带 scope 进 ready；dsh 在 scope=null 且非本机时归 setup，不进 ready。
    await waitFor(() => {
      expect(findAgentRow("DeepSeek Harness").textContent).toContain("未核验");
      expect(findAgentRow("包内 Codex").textContent).toContain("可连接");
    });
    clickAgentRow("DeepSeek Harness");
    await screen.findByText("远端设备上的 DeepSeek Harness 需通过跨设备连接核验后使用；未核验前不会按已连接处理。");

    const agentBoard = document.querySelector<HTMLElement>('[data-setting-anchor="probe-agents"]')!;
    expect(agentBoard.textContent).not.toContain("原生已连接");
    const panel = detailPanel();
    expect(panel.textContent).toContain("未核验");
    expect(panel.textContent).not.toContain("已核验");
    for (const forbidden of ["原生已连接", "绑定到会话", "新建：不支持", "新建：", "不支持"]) {
      expect(panel.textContent).not.toContain(forbidden);
    }
    const dshRow = Array.from(document.querySelectorAll<HTMLButtonElement>(".sf-dab-list button"))
      .find((el) => (el.textContent ?? "").includes("DeepSeek Harness"))!;
    expect(dshRow.textContent).toContain("未核验");
    expect(dshRow.textContent).not.toContain("原生已连接");
    expectReadableFontsAtLeast15(panel);

    const detectBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>("button"))
      .find((btn) => (btn.textContent ?? "").trim() === "检测连接") as HTMLButtonElement;
    expect(detectBtn).toBeTruthy();
    expect(detectBtn.disabled).toBe(false);
    fireEvent.click(detectBtn);
    const dshProbes = () => probePosts().filter((call) => call.body?.deviceId === "node-remote-1" && call.body?.app === "dsh");
    await waitFor(() => expect(dshProbes()).toHaveLength(1));
    expect(dshProbes()[0]?.body).toEqual({ deviceId: "node-remote-1", app: "dsh" });

    // 核验通过后右侧徽记变「已核验」（旧「未核验」徽记消失）、左侧行唯一状态词同步为「已核验」，仍绝不显示「原生已连接」。
    await waitFor(() => expect(panel.querySelector(".sf-dab-chip")?.textContent).toBe("已核验"));
    expect(agentBoard.textContent).not.toContain("原生已连接");
    const updatedDshRow = findAgentRow("DeepSeek Harness");
    expect(updatedDshRow.textContent).toContain("已核验");
    expect(updatedDshRow.textContent).not.toContain("未核验");
    expect(updatedDshRow.textContent).not.toContain("原生已连接");
  });

  it("chatgpt 右侧只显示无公开接口说明与重新探测按钮，不显示待配置/绑定/位置校正/能力布尔清单", async () => {
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    clickAgentRow("普通聊天");
    const panel = detailPanel();
    expect(panel.textContent).toContain("普通 ChatGPT 桌面版没有公开第三方控制接口，无法自动收发消息；如需使用 ChatGPT 系模型能力，请使用「包内 Codex」。");
    expect(panel.querySelector(".sf-dab-chip")?.textContent).toBe("不支持自动控制");
    expect(panel.querySelector(".sf-dab-chip")?.getAttribute("data-tone")).toBe("muted");
    for (const forbidden of ["待配置", "绑定到会话", "校正本机程序位置", "新建：", "接续原会话", "附加保留上下文", "只读旁观", "四档能力", "能力说明"]) {
      expect(panel.textContent).not.toContain(forbidden);
    }
    fireEvent.click(screen.getByRole("button", { name: "重新探测本机" }));
    await waitFor(() => expect(probePosts()).toHaveLength(1));
    expect(probePosts()[0]?.body.deviceId).toBe("local");
  });

  it.each([false, null] as const)("WorkBuddy 在 missing 桶（installed=%s）时仍完整渲染接入面板与提示词生成/复制按钮", async (installedFlag) => {
    catalogByDevice = {
      local: {
        ...CATALOG,
        entries: CATALOG.entries.map((entry) => entry.app === "workbuddy"
          ? makeEntry("workbuddy", {
              installed: installedFlag,
              scope: null,
              executable: null,
              dataDir: null,
              detail: "未找到 WorkBuddy 安装",
              capabilities: {
                tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
                create: false,
                resume: false,
                context: false,
                observe: false,
                models: [],
              },
            })
          : entry),
      },
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitFor(() => expect(document.querySelectorAll(".sf-dab-list button").length).toBe(6));
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");
    expect(detailPanel().textContent).not.toContain("校正本机程序位置");
    expect(detailPanel().textContent).not.toContain("新建：不支持");
    expect(detailPanel().textContent).toContain("提示词只按工作目录生成，不会绑定或改动你在本页之外的任何会话。");

    const generate = screen.getByRole("button", { name: "生成接入提示词" }) as HTMLButtonElement;
    expect(generate.disabled).toBe(false);
    fireEvent.click(generate);
    await waitFor(() => expect(wbPairingPosts()).toHaveLength(1));
    const copy1 = (await screen.findByRole("button", { name: "复制第 1 步提示词" })) as HTMLButtonElement;
    expect(screen.getByRole("button", { name: "复制第 2 步口令" })).toBeTruthy();
    fireEvent.click(copy1);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PAIRING.setupPrompt));
    expectReadableFontsAtLeast15(detailPanel());
  });

  it.each([
    ["codex", "包内 Codex"],
    ["antigravity", "Antigravity"],
    ["zcode", "ZCode"],
  ] as const)("scope=null 的 %s 不渲染「新建：不支持」布尔清单，点「检测连接」发一次对应 app 的 probe POST", async (app, rowLabel) => {
    catalogByDevice = {
      local: {
        ...CATALOG,
        entries: CATALOG.entries.map((entry) => (entry.app === app
          ? makeEntry(app, {
              scope: null,
              detail: `${app} 已识别待核验`,
              capabilities: {
                tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
                create: false,
                resume: false,
                context: false,
                observe: false,
                models: [],
              },
            })
          : entry)),
      },
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitFor(() => expect(document.querySelectorAll(".sf-dab-list button").length).toBe(6));
    clickAgentRow(rowLabel);

    const panel = detailPanel();
    await waitFor(() => expect(panel.textContent).toContain("尚未完成本次连接核验"));
    expect(panel.textContent).not.toContain("新建：不支持");
    expect(panel.textContent).not.toContain("接续原会话：不支持");
    expect(panel.textContent).not.toContain("待验证：尚未获得可信证据");
    expect(panel.textContent).not.toContain("绑定到会话");
    if (app === "antigravity" || app === "zcode") expect(panel.textContent).toContain("直接连接（推荐）");
    expectReadableFontsAtLeast15(panel);

    const before = probePosts().length;
    const detectBtn = Array.from(panel.querySelectorAll<HTMLButtonElement>("button"))
      .find((btn) => (btn.textContent ?? "").trim() === "检测连接")!;
    expect(detectBtn).toBeTruthy();
    expect(detectBtn.disabled).toBe(false);
    fireEvent.click(detectBtn);
    await waitFor(() => expect(probePosts().length).toBe(before + 1));
    await waitFor(() => expect(detectBtn.disabled).toBe(false));
    expect(probePosts()[before]?.body).toEqual({ deviceId: "local", app });
  });

  it.each(["antigravity", "zcode"] as const)("%s 的 MCP 接入提示词区默认平铺可见、无会话下拉，生成与检查状态使用同一内部锚点", async (app) => {
    bridgeGuideOverride = async (body) => apiOk({
      ...BRIDGE_GUIDE_BASE,
      app: body?.app === "antigravity" ? "antigravity" : "zcode",
      expiresAt: Date.now() + 600000,
    });
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    clickAgentRow(app === "antigravity" ? "Antigravity" : "ZCode");
    await screen.findByText("备选：通过 MCP 提示词让应用里的会话自己接单");

    const bridge = document.querySelector<HTMLElement>(".sf-dab-bridge")!;
    expect(bridge).toBeTruthy();
    expect(bridge.tagName).toBe("DIV");
    expect(bridge.closest("details")).toBeNull();
    expect(screen.queryByText("用于接单的本机会话")).toBeNull();
    expect(screen.queryByText(/请先选择用于接单/)).toBeNull();
    expect(screen.queryAllByRole("combobox")).toHaveLength(0);
    expectReadableFontsAtLeast15(detailPanel());

    const generate = screen.getByRole("button", { name: "生成 MCP 接入提示词" }) as HTMLButtonElement;
    expect(generate.disabled).toBe(false);
    fireEvent.click(generate);
    const guideCalls = () => calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/session-bridge-guide");
    await waitFor(() => expect(guideCalls()).toHaveLength(1));
    expect(guideCalls()[0]?.body).toEqual({ sessionUid: "ses_real_1", app, deviceId: "local" });

    await screen.findByText("MCP 桥接第 1 步合成提示词文本");
    expect(screen.getByText("MCP 桥接第 2 步合成口令文本")).toBeTruthy();
    expect(screen.getByText(/有效期至 /)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "复制第 1 步提示词" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(BRIDGE_GUIDE_BASE.setupPrompt));
    fireEvent.click(screen.getByRole("button", { name: "复制配对口令（第 2 步）" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(BRIDGE_GUIDE_BASE.pairRunPrompt));

    fireEvent.click(screen.getByRole("button", { name: "检查状态" }));
    const statusCalls = () => calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/session-bridge-status");
    await waitFor(() => expect(statusCalls()).toHaveLength(1));
    expect(statusCalls()[0]?.body.sessionUid).toBe(guideCalls()[0]?.body.sessionUid);
    expect(statusCalls()[0]?.body).toEqual({ sessionUid: guideCalls()[0]?.body.sessionUid, app, deviceId: "local" });
  });

  const setupBridgePairedIdle = async (): Promise<() => Call[]> => {
    bridgeStatusOverride = () => apiOk({ app: "antigravity", workspace: WS, state: "paired-idle", detail: "已配对，当前未接单" });
    bridgeGuideOverride = async (body) => apiOk({
      ...BRIDGE_GUIDE_BASE,
      app: body?.app === "antigravity" ? "antigravity" : "zcode",
      expiresAt: Date.now() + 600000,
    });
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    clickAgentRow("Antigravity");
    fireEvent.click(screen.getByRole("button", { name: "检查状态" }));
    await screen.findByText(/状态：已配对未接单/);
    return () => calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/session-bridge-guide");
  };

  it("桥接 paired-idle 防顶号：重新生成第一次只展开确认、取消不发请求，确认后才发 guide POST", async () => {
    const guidePosts = await setupBridgePairedIdle();
    expect(guidePosts()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "生成 MCP 接入提示词" }));
    expect(screen.getByRole("button", { name: "确认重新生成" })).toBeTruthy();
    expect(guidePosts()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("button", { name: "确认重新生成" })).toBeNull();
    expect(guidePosts()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "生成 MCP 接入提示词" }));
    fireEvent.click(screen.getByRole("button", { name: "确认重新生成" }));
    await waitFor(() => expect(guidePosts()).toHaveLength(1));
  });

  it("P1-3：桥接确认区打开时原「生成 MCP 接入提示词」主按钮隐藏，二次点击/旧节点重派 click 仍 0 POST，只有确认才 1 POST", async () => {
    const guidePosts = await setupBridgePairedIdle();
    const mainBtn = screen.getByRole("button", { name: "生成 MCP 接入提示词" }) as HTMLButtonElement;
    fireEvent.click(mainBtn);
    expect(screen.getByRole("button", { name: "确认重新生成" })).toBeTruthy();
    // 原触发按钮在确认态已从 DOM 移除，无法被再次点击绕过确认。
    expect(screen.queryByRole("button", { name: "生成 MCP 接入提示词" })).toBeNull();
    // 即便模拟脚本持有旧 DOM 节点引用连续重派原生 click（模拟极快双击残余事件），也不能发出 guide POST。
    fireEvent.click(mainBtn);
    act(() => {
      mainBtn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    expect(guidePosts()).toHaveLength(0);
    expect(screen.queryByText("MCP 桥接第 1 步合成提示词文本")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("button", { name: "生成 MCP 接入提示词" })).toBeTruthy();
    expect(guidePosts()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "生成 MCP 接入提示词" }));
    expect(screen.queryByRole("button", { name: "生成 MCP 接入提示词" })).toBeNull();
    expect(guidePosts()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "确认重新生成" }));
    await waitFor(() => expect(guidePosts()).toHaveLength(1));
  });

  const expectWbPairedIdleConfirmFlow = async (reasonLine: string): Promise<void> => {
    const pausedCatalog = catalogWithWorkbuddyDetail(`已在系统当前登记中找到程序；核验失败：${reasonLine}`);
    linkProbeOverride = (body) => {
      // 真实后端形状：runProbe 逐 app 捕获失败写进 catalog entry.detail，路由仍返回 HTTP 200 成功 envelope。
      if (body?.app === "workbuddy") return apiOk(pausedCatalog);
      return apiOk(CATALOG);
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");
    expect(document.querySelector('[data-wb-state="unpaired"]')).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "检查连接状态" }));
    await waitFor(() => expect(document.querySelector('[data-wb-state="paired-idle"]')).toBeTruthy());
    expect(document.querySelector<HTMLElement>('[data-wb-state="paired-idle"] strong')?.textContent).toBe("已配对待接单");
    await screen.findByText(/当前已配对但暂停接单/);
    // 关键防顶号断言：不能停留在 unpaired 暴露无确认的「生成接入提示词」按钮。
    expect(screen.queryByRole("button", { name: "生成接入提示词" })).toBeNull();
    expect(wbPairingPosts()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "重新生成配对码" }));
    expect(screen.getByRole("button", { name: "确认重新生成" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重新生成配对码" })).toBeNull();
    expect(wbPairingPosts()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("button", { name: "确认重新生成" })).toBeNull();
    expect(wbPairingPosts()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "重新生成配对码" }));
    expect(wbPairingPosts()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "确认重新生成" }));
    await waitFor(() => expect(wbPairingPosts()).toHaveLength(1));
    expect(wbPairingPosts()[0]?.body).toEqual({ sessionUid: "ses_real_1" });
    await screen.findByText(/第 1 步合成提示词/);
  };

  it("P1-1/P1-2：WorkBuddy paired-idle 防顶号确认走真实后端 200 catalog detail 路径（已配对…没有在领取等待），未确认/取消 0 POST、确认才 1 POST", async () => {
    await expectWbPairedIdleConfirmFlow("已配对，但 WorkBuddy 专用会话当前没有在领取等待，暂不可接单。请在专用会话调用 workbuddy_claim 后再探测。");
  });

  it("P1-1/P1-2：WorkBuddy「配对已确认但尚未开始领取等待」（不含「已配对」三字）真实 200 detail 也进 paired-idle 防顶号确认", async () => {
    await expectWbPairedIdleConfirmFlow("配对已确认，但 WorkBuddy 专用会话尚未开始领取等待，暂不可接单。请在专用会话调用 workbuddy_claim 后再探测。");
  });

  it("WorkBuddy ready 态：已有本地缓存提示词时直接展示并提供复制继续接单口令，不重新发配对码", async () => {
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");

    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    await waitFor(() => expect(wbPairingPosts()).toHaveLength(1));
    await screen.findByText(/第 1 步合成提示词/);

    fireEvent.click(screen.getByRole("button", { name: "检查连接状态" }));
    await waitFor(() => expect(document.querySelector('[data-wb-state="ready"]')).toBeTruthy());
    expect(document.querySelector<HTMLElement>('[data-wb-state="ready"] strong')?.textContent).toBe("已接入可接单");
    const copyResume = screen.getByRole("button", { name: "复制继续接单口令" });
    fireEvent.click(copyResume);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(PAIRING.reconnectPrompt));
    expect(wbPairingPosts()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "生成接入提示词" })).toBeNull();
    expect(screen.getByText(/第 1 步合成提示词/)).toBeTruthy();
  });

  it("锚点兜底：本地会话列表为空时点击生成先 POST /sessions/sync 再 GET /sessions，拿到锚点后生成提示词", async () => {
    sessionsList = [];
    sessionsSyncOverride = () => {
      sessionsList = SESSIONS.map((session) => ({ ...session }));
      return apiOk({ synced: SESSIONS.length });
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");

    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    await waitFor(() => expect(wbPairingPosts()).toHaveLength(1));
    const syncIdx = calls.findIndex((call) => call.method === "POST" && call.path === "/superfish/api/sessions/sync");
    const pairIdx = calls.findIndex((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/workbuddy-pairing");
    expect(syncIdx).toBeGreaterThanOrEqual(0);
    expect(pairIdx).toBeGreaterThan(syncIdx);
    expect(calls.slice(syncIdx + 1, pairIdx).some((call) => call.method === "GET" && call.path === "/superfish/api/sessions")).toBe(true);
    expect(wbPairingPosts()[0]?.body).toEqual({ sessionUid: "ses_real_1" });
    await screen.findByText(/第 1 步合成提示词/);
  });

  it("锚点兜底仍无会话（sync 失败）时中文如实提示，不发 pairing/workbuddy probe POST 且按钮不卡死", async () => {
    sessionsList = [];
    sessionsSyncOverride = () => apiFail("同步暂不可用", "SYNC_FAIL", 500);
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");

    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    await waitFor(() => expect(screen.getAllByText(/还没有可用的本机工作目录记录/).length).toBeGreaterThan(0));
    expect(wbPairingPosts()).toHaveLength(0);
    expect((screen.getByRole("button", { name: "生成接入提示词" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "检查连接状态" }));
    await waitFor(() => expect(screen.getAllByText(/还没有可用的本机工作目录记录/).length).toBeGreaterThanOrEqual(2));
    expect(probePosts().filter((call) => call.body?.app === "workbuddy")).toHaveLength(0);
    expect((screen.getByRole("button", { name: "检查连接状态" }) as HTMLButtonElement).disabled).toBe(false);
    expect(wbPairingPosts()).toHaveLength(0);
  });

  it("P1-4：切到远端设备后 catalog GET 延迟与失败期间均不串用旧本机核验目录，且 loading 释放后刷新可恢复", async () => {
    const remoteVerifiedCatalog: LinkCatalog = {
      devices: [{ deviceId: "node-remote-1", label: "工作室节点", online: true }],
      entries: [makeEntry("dsh", {
        scope: { app: "dsh", deviceId: "node-remote-1", profileId: "p-r", workspace: WS },
        detail: "远端 DSH 已核验",
      })],
      directReady: false,
      commandReady: false,
    };
    let releaseRemoteGet: (() => void) | null = null;
    let mode: "defer-fail" | "ok" = "defer-fail";
    catalogGetOverride = (deviceId) => {
      if (deviceId !== "node-remote-1") return apiOk(CATALOG);
      if (mode === "defer-fail") {
        return new Promise<Response>((resolve) => {
          releaseRemoteGet = () => resolve(apiFail("合成远端目录读取失败", "REMOTE_FAIL", 500));
        });
      }
      return apiOk(remoteVerifiedCatalog);
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    expect(detailPanel().textContent).toContain("原生已连接");

    clickDeviceSpace("工作室节点");
    await waitFor(() => expect(releaseRemoteGet).not.toBeNull());
    const agentBoard = document.querySelector<HTMLElement>('[data-setting-anchor="probe-agents"]')!;
    // GET 未返回前：旧本机左侧分组/行全部消失，远端 dsh 绝不显示「已核验」。
    expect(document.querySelectorAll(".sf-dab-list button")).toHaveLength(0);
    expect(agentBoard.textContent).not.toContain("原生已连接");
    expect(screen.queryByText("正在读取已有探测结果…")).toBeTruthy();
    expect(screen.queryByText("已核验")).toBeNull();
    expect(detailPanel().textContent).toContain("尚未探测");
    expect(detailPanel().textContent).not.toContain("已核验");
    expect(detailPanel().textContent).not.toContain("原生已连接");

    await act(async () => {
      releaseRemoteGet?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await screen.findByText(/读取 Agent 列表失败：合成远端目录读取失败/);
    // GET 失败后：仍不显示旧本机状态，且「刷新」（重新 GET 当前设备目录）未卡在 catalogLoading。
    expect(screen.queryByText("已核验")).toBeNull();
    expect(document.querySelectorAll(".sf-dab-list button")).toHaveLength(0);
    const refreshBtn = screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement;
    expect(refreshBtn.disabled).toBe(false);
    expect(refreshBtn.getAttribute("data-loading")).not.toBe("true");

    mode = "ok";
    fireEvent.click(refreshBtn);
    await waitFor(() => expect(detailPanel().querySelector(".sf-dab-chip")?.textContent).toBe("已核验"));
    expect(detailPanel().textContent).toContain("远端设备上的 DeepSeek Harness 需通过跨设备连接核验后使用");
  });

  it("P2-4：在途 catalog 刷新被探测抢占且探测失败后，旧 GET 迟到不覆盖结果且刷新按钮不卡在永久 loading", async () => {
    let releaseStaleGet: (() => void) | null = null;
    let blockLocal = false;
    catalogGetOverride = (deviceId) => {
      if (deviceId === "local" && blockLocal) {
        return new Promise<Response>((resolve) => {
          releaseStaleGet = () => resolve(apiOk(NODE_READY_CATALOG));
        });
      }
      return apiOk(CATALOG);
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();

    blockLocal = true;
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => {
      const rb = screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement;
      expect(rb.getAttribute("data-loading")).toBe("true");
      expect(rb.getAttribute("aria-busy")).toBe("true");
      expect(rb.disabled).toBe(true);
    });
    expect(releaseStaleGet).not.toBeNull();

    linkProbeOverride = () => apiFail("合成探测失败详情", "PROBE_FAIL", 500);
    fireEvent.click(screen.getByRole("button", { name: "检测全部" }));
    await screen.findByText(/探测失败：合成探测失败详情/);
    expect((screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement).getAttribute("data-loading")).not.toBe("true");

    await act(async () => {
      releaseStaleGet?.();
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    // 迟到的旧 GET（若覆盖会变成 NODE_READY_CATALOG）不得覆盖当前本机 CATALOG
    expect(findAgentRow("ZCode").textContent).toContain("可连接");
    expect(findAgentRow("Antigravity").textContent).toContain("已找到程序 · 待检测");
    expect(findAgentRow("ZCode").textContent).not.toContain("尚未探测");
    expect((screen.getByRole("button", { name: "刷新" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("P1-5：远端设备选中 WorkBuddy 只显示仅本机支持说明与探测按钮，点击任何按钮都不发 pairing/桥接 POST 也不显示本机工作目录", async () => {
    catalogByDevice = {
      "node-remote-1": {
        ...CATALOG,
        devices: [{ deviceId: "node-remote-1", label: "工作室节点", online: true }],
      },
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    clickDeviceSpace("工作室节点");
    await waitFor(() => expect(document.querySelector('[data-setting-anchor="probe-runtime"]')).toBeNull());
    await waitForBoardAgents();
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");

    expect(detailPanel().textContent).toContain("WorkBuddy 的 MCP 接入提示词与本机连接器配对目前仅支持本机设备");
    expect(screen.queryByRole("button", { name: "生成接入提示词" })).toBeNull();
    expect(screen.queryByRole("button", { name: "检查连接状态" })).toBeNull();
    expect(detailPanel().querySelector("[data-wb-state]")).toBeNull();
    expect(detailPanel().textContent).not.toContain("本次接入使用的工作目录");
    expectReadableFontsAtLeast15(detailPanel());

    const probeBtn = screen.getByRole("button", { name: "重新探测此设备" }) as HTMLButtonElement;
    fireEvent.click(probeBtn);
    await waitFor(() => expect(probePosts().some((call) => call.body?.deviceId === "node-remote-1" && call.body?.app === "workbuddy")).toBe(true));
    await waitFor(() => expect((screen.getByRole("button", { name: "重新探测此设备" }) as HTMLButtonElement).disabled).toBe(false));
    expect(wbPairingPosts()).toHaveLength(0);
    expect(calls.filter((call) => call.method === "POST" && call.path.includes("session-bridge"))).toHaveLength(0);
    expect(detailPanel().textContent).not.toContain("本次接入使用的工作目录");
    expect(screen.queryByText(/第 1 步合成提示词/)).toBeNull();
  });

  it("P2-3：检查 WorkBuddy 状态只合并 workbuddy 条目，session 作用域 probe 返回里 codex.scope=null 不会把已核验 codex 降级", async () => {
    const sessionScopedResult: LinkCatalog = {
      ...catalogWithWorkbuddyDetail("核验失败：已配对，但 WorkBuddy 专用会话当前没有在领取等待，暂不可接单。"),
      entries: catalogWithWorkbuddyDetail("核验失败：已配对，但 WorkBuddy 专用会话当前没有在领取等待，暂不可接单。").entries.map((entry) =>
        entry.app === "codex"
          ? makeEntry("codex", {
              scope: null,
              capabilities: {
                tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
                create: false,
                resume: false,
                context: false,
                observe: false,
                models: [],
              },
            })
          : entry),
    };
    linkProbeOverride = (body) => (body?.app === "workbuddy" ? apiOk(sessionScopedResult) : apiOk(CATALOG));
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();

    clickAgentRow("包内 Codex");
    expect(detailPanel().textContent).toContain("能力说明");
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");
    fireEvent.click(screen.getByRole("button", { name: "检查连接状态" }));
    await waitFor(() => expect(document.querySelector('[data-wb-state="paired-idle"]')).toBeTruthy());

    // workbuddy 的 detail 已更新为配对暂停（进入 paired-idle），而 codex 的 scope/已就绪不被清掉。
    clickAgentRow("包内 Codex");
    const codexRow = findAgentRow("包内 Codex");
    expect(codexRow.querySelector(".sf-dab-chip")?.textContent).toBe("可连接");
    expect(codexRow.querySelector(".sf-dab-chip")?.getAttribute("data-tone")).toBe("ok");
    expect(codexRow.textContent).not.toContain("尚未探测");
    expect(codexRow.textContent).not.toContain("已找到程序 · 待检测");
    expect(detailPanel().textContent).toContain("能力说明");
    expect(detailPanel().textContent).not.toContain("尚未完成本次连接核验");
  });

  it("P2-2：WorkBuddy ready 且无本地缓存 wbPairing 时不给必失败的直接获取按钮，重新配对需内联确认且后端拒发时如实报错", async () => {
    catalogByDevice = { local: withWorkbuddyReady() };
    workbuddyPairingOverride = () => apiFail("WorkBuddy 专用会话正在领取等待（可接单），不能生成新配对码。", "CONFLICT", 409);
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");
    await waitFor(() => expect(document.querySelector('[data-wb-state="ready"]')).toBeTruthy());

    expect(screen.queryByRole("button", { name: "获取接单口令 / 接入提示词" })).toBeNull();
    expect(screen.queryByRole("button", { name: "复制继续接单口令" })).toBeNull();
    expect(detailPanel().textContent).toContain("当前连接已配对并正在接单；继续接单口令在生成接入提示词时已一并给出");
    expect(detailPanel().textContent).not.toContain("本次接入使用的工作目录");

    fireEvent.click(screen.getByRole("button", { name: "重新生成配对提示词（替换现有配对）" }));
    expect(screen.getByRole("button", { name: "确认重新生成" })).toBeTruthy();
    expect(wbPairingPosts()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(wbPairingPosts()).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "重新生成配对提示词（替换现有配对）" }));
    fireEvent.click(screen.getByRole("button", { name: "确认重新生成" }));
    await waitFor(() => expect(wbPairingPosts()).toHaveLength(1));
    await screen.findByText(/不能生成新配对码/);
    expect(screen.queryByText(/第 1 步合成提示词/)).toBeNull();
    expect(detailPanel().textContent).not.toContain("本次接入使用的工作目录");
  });

  it.each(["no-entry", "installed-false"] as const)("P2-6：本机 dsh 在 %s 时左侧与右侧一致显示原生已连接/已连接，无「未识别」或「待配置」", async (mode) => {
    const entries = mode === "no-entry"
      ? CATALOG.entries.filter((entry) => entry.app !== "dsh")
      : CATALOG.entries.map((entry) => (entry.app === "dsh" ? { ...entry, installed: false } : entry));
    catalogByDevice = { local: { ...CATALOG, entries } };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();

    const dshRow = Array.from(document.querySelectorAll<HTMLButtonElement>(".sf-dab-list button"))
      .find((el) => (el.textContent ?? "").includes("DeepSeek Harness"))!;
    expect(dshRow.textContent).toContain("原生已连接");
    expect(dshRow.textContent).not.toContain("未识别");
    expect(dshRow.textContent).not.toContain("待配置");
    const panel = detailPanel();
    expect(panel.textContent).toContain("已连接");
    expect(panel.textContent).toContain("本机 DeepSeek Harness 原生已连接，可直接使用");
    expect(panel.textContent).not.toContain("未识别");
    expect(panel.textContent).not.toContain("待配置");
    expect(findAgentRow("DeepSeek Harness").querySelector(".sf-dab-chip")?.textContent).toBe("原生已连接");
    expect(panel.querySelector(".sf-dab-chip")?.textContent).toBe("原生已连接");
  });

  it("P1-7：第一条会话 cwd 为 null 时自动跳过，用第二条有有效 cwd 的本机会话作为内部锚点发 pairing", async () => {
    sessionsList = [
      { ...SESSIONS[0]!, sessionUid: "ses_null_cwd", host: "dsh", status: "active", cwd: null },
      { ...SESSIONS[1]!, sessionUid: "ses_with_cwd_2", host: "dsh", status: "idle", cwd: WS },
    ];
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");

    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    await waitFor(() => expect(wbPairingPosts()).toHaveLength(1));
    expect(wbPairingPosts()[0]?.body).toEqual({ sessionUid: "ses_with_cwd_2" });
    expect(calls.some((call) => call.path === "/superfish/api/sessions/sync")).toBe(false);
    await screen.findByText(/第 1 步合成提示词/);
  });

  it("P1-7 wire：真实路由 AGENT_LINK_INVALID_INPUT（通用文案「请求参数不符合要求。」）触发黑名单并换锚点，重试只用下一条候选且不额外发 POST", async () => {
    workbuddyPairingOverride = (body) => {
      if (body?.sessionUid === "ses_real_1") return apiFail("请求参数不符合要求。", "AGENT_LINK_INVALID_INPUT", 400);
      return apiOk(PAIRING);
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");

    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    const alert = await screen.findByText(/已跳过这条工作目录失效或不可用的会话记录/);
    expect(alert.textContent).toContain("请求参数不符合要求。");
    expect(alert.textContent).not.toContain("AGENT_LINK_INVALID_INPUT");
    expect(wbPairingPosts().map((call) => call.body?.sessionUid)).toEqual(["ses_real_1"]);
    expect(screen.queryByText(/第 1 步合成提示词/)).toBeNull();
    // 首次失败只发 1 次 pairing POST（会话已就绪无需 sync），绝不自动重发。
    expect(calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/sessions/sync")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    await screen.findByText(/第 1 步合成提示词/);
    expect(wbPairingPosts().map((call) => call.body?.sessionUid)).toEqual(["ses_real_1", "ses_real_2"]);
    expect(wbPairingPosts()[1]?.body).toEqual({ sessionUid: "ses_real_2" });
    expect(calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/sessions/sync")).toHaveLength(0);
    expect(calls.filter((call) => call.path.includes("bind"))).toHaveLength(0);
  });

  it.each([
    ["AGENT_LINK_UNSUPPORTED", "当前目标不支持此操作。"],
    ["AGENT_LINK_UNAVAILABLE", "智能体接入服务暂不可用。"],
  ] as const)("P1-7 防误拉黑：非 AGENT_LINK_INVALID_INPUT 错误（%s）不误判为坏锚点、不清空锚点", async (code, message) => {
    let failFirst = true;
    workbuddyPairingOverride = () => {
      if (failFirst) {
        failFirst = false;
        return apiFail(message, code, code === "AGENT_LINK_UNAVAILABLE" ? 503 : 409);
      }
      return apiOk(PAIRING);
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");

    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    const alert = await screen.findByText(message);
    expect(alert.textContent).not.toContain("已跳过这条工作目录失效");
    expect(wbPairingPosts()).toHaveLength(1);

    // 未拉黑：再次点击仍复用同一锚点 ses_real_1，而不是被强制换到 ses_real_2。
    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    await screen.findByText(/第 1 步合成提示词/);
    expect(wbPairingPosts().map((call) => call.body?.sessionUid)).toEqual(["ses_real_1", "ses_real_1"]);
    expect(calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/sessions/sync")).toHaveLength(0);
  });

  it("P1-7 黑名单全满兜底：所有可用候选均被拉黑且无新会话时，sync 后清空一次黑名单重挑，不永久卡死", async () => {
    sessionsList = [SESSIONS[0]!];
    let failFirst = true;
    workbuddyPairingOverride = () => {
      if (failFirst) {
        failFirst = false;
        return apiFail("请求参数不符合要求。", "AGENT_LINK_INVALID_INPUT", 400);
      }
      return apiOk(PAIRING);
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");

    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    await screen.findByText(/已跳过这条工作目录失效或不可用的会话记录/);
    expect(wbPairingPosts()).toHaveLength(1);
    expect(screen.queryByText(/第 1 步合成提示词/)).toBeNull();

    // 唯一候选已被拉黑：第二次点击先走 sync + GET /sessions 仍无未拉黑候选 → 清空黑名单重挑后成功。
    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    await screen.findByText(/第 1 步合成提示词/);
    expect(wbPairingPosts().map((call) => call.body?.sessionUid)).toEqual(["ses_real_1", "ses_real_1"]);
    expect(wbPairingPosts()).toHaveLength(2);
    expect(calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/sessions/sync")).toHaveLength(1);
  });

  it("P2-5：锚点解析 await 期间切换应用后，迟到的 sync/GET 结果不写回 sessions 或锚点、不发 pairing POST", async () => {
    sessionsList = [];
    let releaseLateSessions: (() => void) | null = null;
    sessionsGetOverride = (callNo) => {
      if (callNo === 2) {
        return new Promise<Response>((resolve) => {
          releaseLateSessions = () => resolve(apiOk([SESSIONS[0]!]));
        });
      }
      return apiOk([]);
    };
    installFetch();
    render(<DeviceAgentBoard isActive />);
    await waitForBoardAgents();
    await waitFor(() => expect(sessionsGetCount).toBe(1));

    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");
    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    await waitFor(() => expect(sessionsGetCount).toBe(2));
    expect(releaseLateSessions).not.toBeNull();

    // await 期间切到 Codex → seq 递增、锚点清空；随后旧解析才拿到 sessionA。
    clickAgentRow("包内 Codex");
    await screen.findByText(/直连应用，无需提示词/);
    await act(async () => {
      releaseLateSessions?.();
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    expect(wbPairingPosts()).toHaveLength(0);

    // 若旧解析污染了 sessions/锚点，切回 WorkBuddy 再点生成会直接拿旧锚点发 pairing 而不再 sync。
    clickAgentRow("WorkBuddy");
    await screen.findByText("WorkBuddy 接入引导");
    fireEvent.click(screen.getByRole("button", { name: "生成接入提示词" }));
    await waitFor(() => expect(screen.getAllByText(/还没有可用的本机工作目录记录/).length).toBeGreaterThan(0));
    expect(calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/sessions/sync")).toHaveLength(2);
    expect(wbPairingPosts()).toHaveLength(0);
  });
});

describe("DeviceConfigDialog 本机位置校正人话化", () => {
  function echoCatalog(app: LinkApp, executable: string, dataDir: string): LinkCatalog {
    return {
      devices: [{ deviceId: "local", label: "本机", online: true }],
      entries: [
        makeEntry(app, {
          installed: true,
          executable,
          dataDir,
          scope: { app, deviceId: "local", profileId: `prof-${app}`, workspace: WS },
        }),
      ],
      directReady: false,
      commandReady: false,
    };
  }

  it("两个占位符显示单反斜杠、绝不含双反斜杠，原生 select 清零且本机应用改用 SfSelect", async () => {
    installFetch();
    render(<DeviceConfigDialog open initialLocationOpen initialDeviceId="local" onClose={vi.fn()} />);
    const dialog = await screen.findByRole("dialog");
    const execInput = screen.getByLabelText("程序位置") as HTMLInputElement;
    const dataInput = screen.getByLabelText("数据目录") as HTMLInputElement;
    expect(execInput.placeholder).toBe("例如 C:\\Apps\\App\\app.exe");
    expect(dataInput.placeholder).toBe("例如 C:\\Demo\\AppData\\App");
    expect(execInput.placeholder.includes("\\\\")).toBe(false);
    expect(dataInput.placeholder.includes("\\\\")).toBe(false);
    expect(dialog.querySelectorAll("select")).toHaveLength(0);
    expect(within(dialog).getByRole("button", { name: "本机应用" })).toBeTruthy();
    expect(within(dialog).queryByLabelText("要配置的设备")).toBeNull();
  });

  it.each(["workbuddy", "zcode"] as const)("本机应用选 %s 时隐藏「程序位置」输入框、显示提示词说明并保留数据目录与 0 个原生 select", async (app) => {
    installFetch();
    render(<DeviceConfigDialog open initialLocationOpen initialDeviceId="local" onClose={vi.fn()} />);
    const dialog = await screen.findByRole("dialog");
    await chooseLocalApp(dialog, app === "workbuddy" ? "WorkBuddy" : "ZCode");
    expect(screen.queryByLabelText("程序位置")).toBeNull();
    expect(dialog.textContent).toContain("该应用通过「设备与 Agent」页的接入提示词自动完成连接配置，无需手填 .exe 程序路径");
    expect(dialog.textContent).toContain("本机连接通道也不接受手输程序路径");
    expect(screen.getByLabelText("数据目录")).toBeTruthy();
    expect(dialog.querySelectorAll("select")).toHaveLength(0);
    expect(within(dialog).getByRole("button", { name: "本机应用" })).toBeTruthy();

    await chooseLocalApp(dialog, "ChatGPT · 包内 Codex");
    expect(screen.getByLabelText("程序位置")).toBeTruthy();
  });

  it("非本机通道应用输入带直/弯混排引号的目录路径，提交体 executable 剥引号并补官方 .exe 且成功清空输入框", async () => {
    let submitted: any = null;
    linkProbeOverride = (body) => {
      submitted = body;
      return apiOk(echoCatalog(body?.app as LinkApp, String(body?.executable ?? ""), String(body?.dataDir ?? "")));
    };
    installFetch();
    render(<DeviceConfigDialog open initialLocationOpen initialDeviceId="local" onClose={vi.fn()} />);
    const dialog = await screen.findByRole("dialog");
    await chooseLocalApp(dialog, "Antigravity");
    const execInput = screen.getByLabelText("程序位置") as HTMLInputElement;
    fireEvent.change(execInput, { target: { value: '"C:\\DemoTools\\Antigravity”' } });
    fireEvent.click(screen.getByRole("button", { name: "校验并保存位置" }));
    await screen.findByText("已校验并保存位置");
    expect(submitted).toBeTruthy();
    expect(submitted.executable).toBe("C:\\DemoTools\\Antigravity\\Antigravity.exe");
    expect(execInput.value).toBe("");
  });

  it("后端返回含「参数 executable」与叠层前缀的报错时，界面只显示一层中文且不出现 executable 子串", async () => {
    linkProbeOverride = () => apiFail(
      "本机位置校验未通过：安装位置或数据目录校验未通过：参数 executable 必须是合法的本机可执行文件路径。",
      "BAD_EXEC",
      400,
    );
    installFetch();
    render(<DeviceConfigDialog open initialLocationOpen initialDeviceId="local" onClose={vi.fn()} />);
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText("本机应用"), { target: { value: "codex" } });
    fireEvent.change(screen.getByLabelText("程序位置"), { target: { value: "C:\\DemoTools\\Codex" } });
    fireEvent.click(screen.getByRole("button", { name: "校验并保存位置" }));

    await waitFor(() => {
      expect(screen.getAllByRole("alert").some((el) => (el.textContent ?? "").includes("本机位置校验未通过"))).toBe(true);
    });
    const alert = screen.getAllByRole("alert").find((el) => (el.textContent ?? "").includes("本机位置校验未通过"))!;
    const text = alert.textContent ?? "";
    expect(text).not.toContain("executable");
    expect(text).not.toContain("dataDir");
    expect(text.match(/校验未通过：/g)).toHaveLength(1);
    expect(text).toContain("程序位置");
    expect(text).toContain("安装文件夹");
    expect(text).toContain(".exe");
  });
});
