// @vitest-environment jsdom
/**
 * WorkBuddy local connector panel contract tests (synthetic fetch mocks only; no real accounts,
 * chats, filesystem or desktop apps). Covers the owner-approved two-step self-config wizard:
 * explicit click gating, exact POST bodies, copy buttons (never automatic), the three-state lamp,
 * the manual "检查连接状态" click (never on a timer), clipboard behavior, reset on
 * app/device/session changes, stale pending responses and the no-form / type=button invariants.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import {
  AGENT_LINK_PANEL_CSS,
  AgentLinkPanel,
  classifyWorkbuddyConnectorState,
} from "../src/client/agent-link/AgentLinkPanel.tsx";
import type {
  LinkApp,
  LinkCapabilities,
  LinkCatalog,
  LinkDevice,
  LinkEntry,
  LinkEvidence,
  LinkSessionBridgeGuide,
  LinkWorkbuddyPairing,
} from "../src/client/agent-link/api.ts";

const originalFetch = globalThis.fetch;
let calls: Call[] = [];

interface Call {
  readonly method: string;
  readonly path: string;
  readonly search: URLSearchParams;
  readonly body: any;
}

beforeEach(() => {
  calls = [];
  clearSuperfishCache();
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  clearSuperfishCache();
});

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}
function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-29T00:00:00.000Z", durationMs: 1 } });
}
function apiFail(message: string, code = "TEST_FAIL", status = 400): Response {
  return jsonResponse(
    { ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-29T00:00:00.000Z", durationMs: 1 } },
    status,
  );
}
function installFetch(handler: (call: Call) => Response | Promise<Response> | undefined): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const url = new URL(raw, "http://localhost");
    let body: any = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const call: Call = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      search: url.searchParams,
      body,
    };
    calls.push(call);
    return handler(call) ?? apiFail(`unhandled ${call.method} ${url.pathname}`, "NOT_FOUND", 404);
  }) as unknown as typeof fetch;
}
function linkCalls(): Call[] {
  return calls.filter((call) => call.path.startsWith("/superfish/api/agent-links/"));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const DEVICES: readonly LinkDevice[] = [
  { deviceId: "local", label: "本机", online: true },
  { deviceId: "dev-2", label: "工作室电脑", online: true },
];

function makeCaps(overrides: Partial<LinkCapabilities> = {}): LinkCapabilities {
  return {
    tiers: { sidebar: "available", background: "available", task: "available", connector: "available" },
    create: true,
    resume: true,
    context: true,
    observe: true,
    models: ["synthetic-model"],
    ...overrides,
  };
}

function makeEntry(app: LinkApp, overrides: Partial<LinkEntry> = {}): LinkEntry {
  return {
    app,
    installed: true,
    executable: `C:\\Apps\\${app}\\run.exe`,
    dataDir: `C:\\Data\\${app}`,
    detail: "可信驱动已读取",
    version: "1.2.3",
    capabilities: makeCaps(),
    scope: { app, deviceId: "local", profileId: `prof-${app}`, workspace: `C:\\Work\\local\\${app}` },
    recommended: "connector",
    ...overrides,
  };
}

/** Catalog fixture; the WorkBuddy connector tier is selectable so tests can start unpaired. */
function catalogFor(workbuddyConnector: LinkEvidence = "unknown"): LinkCatalog {
  return {
    devices: DEVICES,
    entries: [
      makeEntry("dsh"),
      makeEntry("workbuddy", {
        capabilities: makeCaps({
          tiers: { sidebar: "unsupported", background: "unsupported", task: "unsupported", connector: workbuddyConnector },
        }),
      }),
      makeEntry("zcode"),
    ],
    directReady: true,
    commandReady: true,
  };
}

const PAIRING_CODE = "PAIR-CODE-0001";
const PAIRING_ARGS = [
  "C:\\Apps\\SuperFish\\src\\host\\assets\\workbuddy-link.mjs",
  "--root",
  "C:\\Data\\SF\\agent-link\\workbuddy",
  "--workspace",
  "C:\\Work\\demo",
];
const PAIRING_MCP_CONFIG_PATH = "C:\\Users\\synthetic\\.workbuddy\\mcp.json";
const PAIRING_PAIR_PROMPT = `合成配对接单口令：请调用 workbuddy_pair，参数 code 填 "${PAIRING_CODE}"（仅此一次），然后循环调用 workbuddy_claim（waitSeconds 设为 60）。`;
const PAIRING_SETUP_PROMPT = `合成配置指令：把 superfish-link 写进 ${PAIRING_MCP_CONFIG_PATH}（mcp.json 不带点），改前备份并保留其它已有服务，由你本人去点「信任」。当前会话不要调用 workbuddy_pair 或 workbuddy_claim。\n\n\`\`\`text\n${PAIRING_PAIR_PROMPT}\n\`\`\``;
const PAIRING_RECONNECT_PROMPT = "合成继续接单口令：请立即调用 workbuddy_claim 工具并进入持续接单循环（waitSeconds 设为 60）。";
const PAIRING_MCP_JSON = JSON.stringify(
  { mcpServers: { "superfish-link": { type: "stdio", command: "node", args: [...PAIRING_ARGS] } } },
  null,
  2,
);
const PAIRING: LinkWorkbuddyPairing = {
  code: PAIRING_CODE,
  expiresAt: 4_102_444_800_000,
  command: "node",
  args: [...PAIRING_ARGS],
  root: "C:\\Data\\SF\\agent-link\\workbuddy",
  workspace: "C:\\Work\\demo",
  mcpJson: PAIRING_MCP_JSON,
  mcpConfigPath: PAIRING_MCP_CONFIG_PATH,
  setupPrompt: PAIRING_SETUP_PROMPT,
  pairRunPrompt: PAIRING_PAIR_PROMPT,
  reconnectPrompt: PAIRING_RECONNECT_PROMPT,
};
const PAIRING_PATH = "/superfish/api/agent-links/workbuddy-pairing";
const PROBE_PATH = "/superfish/api/agent-links/probe";
const PAIRED_IDLE_MESSAGE =
  "已配对，但 WorkBuddy 专用会话当前没有在领取等待，暂不可接单。请先在专用会话调用 workbuddy_claim 后再探测。";
const ONLINE_CLAIMING_MESSAGE = "WorkBuddy 专用会话正在领取等待（可接单），不能生成新配对码。";

function askPanel(
  handler?: (call: Call) => Response | Promise<Response> | undefined,
  options: { readonly workbuddyConnector?: LinkEvidence } = {},
): void {
  installFetch((call) => {
    if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor(options.workbuddyConnector ?? "unknown"));
    if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
    return handler?.(call);
  });
}

async function renderReadyPanel() {
  const view = render(<AgentLinkPanel sessionUid="sess-1" />);
  await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
  return view;
}

function toWorkbuddy(): void {
  fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "workbuddy" } });
}

function statusNode(): HTMLElement {
  const node = document.querySelector(".sfal-wb-status");
  expect(node).not.toBeNull();
  return node as HTMLElement;
}

function pairingCalls(): Call[] {
  return linkCalls().filter((call) => call.path === PAIRING_PATH);
}

function probeCalls(): Call[] {
  return linkCalls().filter((call) => call.path === PROBE_PATH);
}

function mockClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

/** CSS rules whose selector list mentions one of the WorkBuddy selectors. */
function workbuddyCssRules(): string[] {
  const rules = AGENT_LINK_PANEL_CSS.match(/[^{}]+\{[^{}]*\}/g) ?? [];
  return rules.filter((rule) => /\.sfal-wb-(?:pair|status|manual)/.test(rule.split("{")[0] ?? ""));
}

describe("classifyWorkbuddyConnectorState（纯函数三态灯）", () => {
  const available = makeEntry("workbuddy");
  const unknown = makeEntry("workbuddy", {
    capabilities: makeCaps({
      tiers: { sidebar: "unsupported", background: "unsupported", task: "unsupported", connector: "unknown" },
    }),
  });

  it("ready 只在未失败探测且 connector=available 时成立；失败结果永不报绿", () => {
    expect(classifyWorkbuddyConnectorState(available, null)).toBe("ready");
    expect(classifyWorkbuddyConnectorState(available, { ok: true })).toBe("ready");
    expect(classifyWorkbuddyConnectorState(null, null)).toBe("unpaired");
    expect(classifyWorkbuddyConnectorState(unknown, null)).toBe("unpaired");
    expect(classifyWorkbuddyConnectorState(unknown, { ok: true })).toBe("unpaired");
    // A stale available entry can never override a failed probe.
    expect(classifyWorkbuddyConnectorState(available, { ok: false, message: PAIRED_IDLE_MESSAGE })).toBe("paired-idle");
    // "配对已确认…尚未开始领取等待" does not contain the contract's "已配对" marker → unpaired.
    expect(
      classifyWorkbuddyConnectorState(available, {
        ok: false,
        message: "配对已确认，但 WorkBuddy 专用会话尚未开始领取等待，暂不可接单。请在专用会话调用 workbuddy_claim 后再探测。",
      }),
    ).toBe("unpaired");
    expect(classifyWorkbuddyConnectorState(null, { ok: false, message: "握手后未能保持可用状态" })).toBe("paired-idle");
    expect(
      classifyWorkbuddyConnectorState(available, {
        ok: false,
        message: "尚未配对。请由本人在 SuperFish 点击生成配对码，再在 WorkBuddy 专用会话中调用 workbuddy_pair。",
      }),
    ).toBe("unpaired");
    expect(classifyWorkbuddyConnectorState(available, { ok: false, message: "配对请求无效或已过期。" })).toBe("unpaired");
    expect(classifyWorkbuddyConnectorState(available, { ok: false })).toBe("unpaired");
    expect(classifyWorkbuddyConnectorState(unknown, { ok: false, message: PAIRED_IDLE_MESSAGE })).toBe("paired-idle");
  });
});

describe("WorkBuddy 本机连接器两步向导", () => {
  it("默认 dsh 不出现按钮/区域且不自动 POST；切到 WorkBuddy 显示两步向导与生成按钮，仍不自动 POST/探测", async () => {
    askPanel();
    await renderReadyPanel();
    expect(screen.queryByLabelText("WorkBuddy 本机连接器")).toBeNull();
    expect(screen.queryByRole("button", { name: "生成接入指令" })).toBeNull();
    expect(screen.queryByRole("button", { name: "检查连接状态" })).toBeNull();
    expect(linkCalls().every((call) => call.method === "GET")).toBe(true);
    expect(linkCalls().some((call) => call.method === "POST")).toBe(false);

    toWorkbuddy();
    expect(screen.getByRole("heading", { name: "连接 WorkBuddy（本机连接器）" })).toBeTruthy();
    const block = screen.getByLabelText("WorkBuddy 本机连接器");
    expect(block.textContent).toContain("配置由 WorkBuddy 自己写入");
    expect(block.textContent).toContain("复制第 1 步指令让它配置并点「信任」");
    expect(block.textContent).toContain("再在它的新会话里发第 2 步口令");
    expect(block.textContent).toContain("SuperFish 不会替你改 WorkBuddy 文件");
    expect(block.textContent).toContain("也不会在你绑定前发任何消息");
    expect(block.textContent).toContain("第 1 步 · 配置并点「信任」");
    expect(block.textContent).toContain("第 2 步 · 新会话配对接单并检查状态");
    expect(block.textContent).toContain("先完成第 1 步点「生成接入指令」，再复制配对接单口令");
    expect(statusNode().getAttribute("data-wb-state")).toBe("unpaired");
    expect(statusNode().textContent).toContain("状态：待配对接单");
    expect(statusNode().textContent).toContain("完成第 1、2 步并等 WorkBuddy 回复已开始接单后");

    const generate = screen.getByRole("button", { name: "生成接入指令" }) as HTMLButtonElement;
    expect(generate.type).toBe("button");
    expect(generate.disabled).toBe(false);
    const check = screen.getByRole("button", { name: "检查连接状态" }) as HTMLButtonElement;
    expect(check.type).toBe("button");
    expect(check.disabled).toBe(false);
    const copyPair = screen.getByRole("button", { name: "复制配对接单口令（第 2 步）" }) as HTMLButtonElement;
    expect(copyPair.type).toBe("button");
    expect(copyPair.disabled).toBe(true);
    expect(document.querySelector("details.sfal-wb-manual")).toBeNull();
    // No automatic POST: only the explicit click may trigger workbuddy-pairing / probe.
    expect(linkCalls().some((call) => call.method === "POST")).toBe(false);
  });

  it("初始已是绿灯的已配对用户直接看到 ready 状态灯与禁用说明，无生成按钮、无自动 POST", async () => {
    askPanel(undefined, { workbuddyConnector: "available" });
    await renderReadyPanel();
    toWorkbuddy();
    expect(statusNode().getAttribute("data-wb-state")).toBe("ready");
    expect(statusNode().textContent).toContain("状态：已连接，WorkBuddy 正在接单");
    expect(screen.queryByRole("button", { name: "生成接入指令" })).toBeNull();
    expect(linkCalls().some((call) => call.method === "POST")).toBe(false);
  });

  it("点击后只 POST 一次 workbuddy-pairing，body 恰为 {sessionUid}；渲染两步按钮、状态灯与默认收起的备用区；不自动复制/落盘/改 URL", async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const writeText = vi.fn(async () => {});
    mockClipboard(writeText);
    askPanel((call) => {
      if (call.path === PAIRING_PATH) return apiOk(PAIRING);
      return undefined;
    });
    await renderReadyPanel();
    toWorkbuddy();
    const hrefBefore = window.location.href;
    const button = screen.getByRole("button", { name: "生成接入指令" }) as HTMLButtonElement;
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole("button", { name: "复制配置指令（第 1 步）" })).toBeTruthy());

    const pairing = pairingCalls();
    expect(pairing).toHaveLength(1);
    expect(pairing[0]!.method).toBe("POST");
    expect(pairing[0]!.body).toEqual({ sessionUid: "sess-1" });
    expect(Object.keys(pairing[0]!.body)).toEqual(["sessionUid"]);
    expect(probeCalls()).toHaveLength(0);

    const copySetup = screen.getByRole("button", { name: "复制配置指令（第 1 步）" }) as HTMLButtonElement;
    const copyPair = screen.getByRole("button", { name: "复制配对接单口令（第 2 步）" }) as HTMLButtonElement;
    expect(copySetup.type).toBe("button");
    expect(copyPair.type).toBe("button");
    expect(copyPair.disabled).toBe(false);
    expect(statusNode().getAttribute("data-wb-state")).toBe("unpaired");
    expect(statusNode().textContent).toContain("状态：待配对接单");

    const text = document.body.textContent ?? "";
    expect(text).toContain("第 1 步 · 配置并点「信任」");
    expect(text).toContain("第 2 步 · 新会话配对接单并检查状态");
    expect(text).toContain("有效期至");
    expect(text).toContain(new Date(PAIRING.expiresAt).toLocaleTimeString());
    expect(text).toContain("剩余约");
    expect(text).toContain("配对码 10 分钟内有效；未配对前重复生成配对码不变。");
    expect(document.body.textContent).toContain("这一步只能你本人点，AI 代替不了");
    expect(document.body.textContent).toContain("专家 · 技能 · 连接器 → 连接器 → 自定义连接器");
    expect(document.body.textContent).toContain("把配置指令发给 WorkBuddy 里任意一个现有会话，让它写入配置。");
    expect(document.body.textContent).toContain("点完「信任」后新建一个 WorkBuddy 会话，进入第 2 步。");

    // Backup details: collapsed by default, carries code, config path, mcp JSON and copy buttons.
    const details = document.querySelector("details.sfal-wb-manual") as HTMLDetailsElement | null;
    expect(details).not.toBeNull();
    expect(details!.hasAttribute("open")).toBe(false);
    expect(details!.querySelector("summary")?.textContent).toBe("手动查看配置与配对码（备用）");
    const codeEl = screen.getByText(PAIRING.code);
    expect(codeEl.tagName).toBe("CODE");
    expect(details!.contains(codeEl)).toBe(true);
    expect(details!.textContent).toContain(PAIRING.mcpConfigPath);
    expect(details!.textContent).toContain("mcp.json");
    expect(details!.textContent).toContain("不带点");
    expect(details!.textContent).toContain("来源工作区");
    expect(details!.textContent).toContain(PAIRING.workspace);
    expect(details!.textContent).toContain("复制配对码");
    expect(details!.textContent).toContain("复制 MCP JSON");
    expect(details!.textContent).toContain("保留其它已有服务");
    expect(details!.textContent).toContain("保存后仍需你本人点「信任」");
    const pre = document.querySelector("pre.sfal-code");
    expect(pre).not.toBeNull();
    expect(pre!.textContent).toBe(PAIRING.mcpJson);
    expect(pre!.textContent).toContain("workbuddy-link.mjs");
    expect(JSON.parse(pre!.textContent ?? "null")).toEqual({
      mcpServers: { "superfish-link": { type: "stdio", command: "node", args: [...PAIRING_ARGS] } },
    });

    const css = Array.from(document.querySelectorAll("style"))
      .map((style) => style.textContent ?? "")
      .join("\n");
    expect(css).toMatch(/\.sfal-code\s*\{[^}]*font-size\s*:\s*15px/);
    expect(css).toMatch(/\.sfal-code\s*\{[^}]*white-space\s*:\s*pre-wrap/);

    // Never auto-copy, never persist, never place the code in the URL.
    expect(writeText).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(window.location.href).toBe(hrefBefore);
    expect(window.location.href).not.toContain(PAIRING.code);
    for (let index = 0; index < sessionStorage.length; index += 1) {
      const key = sessionStorage.key(index);
      expect(sessionStorage.getItem(key ?? "") ?? "").not.toContain(PAIRING.code);
    }
  });

  it("剪贴板：只在按钮点击时写入；第 1 步=setupPrompt，第 2 步=pairRunPrompt，备用区复制码/MCP JSON，逐字一致", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    mockClipboard(writeText);
    askPanel((call) => {
      if (call.path === PAIRING_PATH) return apiOk(PAIRING);
      return undefined;
    });
    await renderReadyPanel();
    toWorkbuddy();
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制配置指令（第 1 步）" })).toBeTruthy());
    // Generating and rendering the wizard must never auto-copy anything.
    expect(writeText).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "复制配置指令（第 1 步）" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]![0]).toBe(PAIRING.setupPrompt);

    fireEvent.click(screen.getByRole("button", { name: "复制配对接单口令（第 2 步）" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText.mock.calls[1]![0]).toBe(PAIRING.pairRunPrompt);
    expect(writeText.mock.calls[1]![0]).not.toBe(PAIRING.setupPrompt);

    const details = document.querySelector("details.sfal-wb-manual") as HTMLDetailsElement;
    details.open = true;
    fireEvent.click(screen.getByRole("button", { name: "复制配对码" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(3));
    expect(writeText.mock.calls[2]![0]).toBe(PAIRING.code);

    fireEvent.click(screen.getByRole("button", { name: "复制 MCP JSON" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(4));
    expect(writeText.mock.calls[3]![0]).toBe(PAIRING.mcpJson);
    expect(writeText.mock.calls[3]![0]).not.toContain(PAIRING.code);

    // localStorage must never hold the code and the URL must stay clean.
    let storedValues = "";
    try {
      const storage = window.localStorage;
      const parts: string[] = [];
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        parts.push(storage.getItem(key ?? "") ?? "");
      }
      storedValues = parts.join("\n");
    } catch {
      storedValues = "";
    }
    expect(storedValues).not.toContain(PAIRING.code);
    expect(window.location.href).not.toContain(PAIRING.code);
  });

  it("剪贴板失败时如实显示「复制失败，请手动选中复制」而不是「已复制」", async () => {
    const writeText = vi.fn(async (_text: string) => { throw new Error("synthetic clipboard denial"); });
    mockClipboard(writeText);
    askPanel((call) => {
      if (call.path === PAIRING_PATH) return apiOk(PAIRING);
      return undefined;
    });
    await renderReadyPanel();
    toWorkbuddy();
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制配置指令（第 1 步）" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "复制配置指令（第 1 步）" }));
    await waitFor(() => expect(screen.getByText("复制失败，请手动选中复制")).toBeTruthy());
    expect(screen.queryByText("已复制")).toBeNull();
    expect(screen.getByText("复制失败，请手动选中复制").getAttribute("role")).toBe("alert");
  });

  it("黄灯：显式点击「检查连接状态」后才探测；显示已配对未接单、可复制不含码的继续接单口令；不重发配对 POST、不清空表单", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    mockClipboard(writeText);
    askPanel((call) => {
      if (call.path === PAIRING_PATH) return apiOk(PAIRING);
      if (call.path === PROBE_PATH) return apiFail(PAIRED_IDLE_MESSAGE, "AGENT_LINK_UNSUPPORTED", 409);
      return undefined;
    });
    await renderReadyPanel();
    toWorkbuddy();
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制配置指令（第 1 步）" })).toBeTruthy());
    expect(probeCalls()).toHaveLength(0);

    // Fill a user-entered title before checking: the manual status check must not reset the form.
    fireEvent.click(screen.getByRole("button", { name: "新建目标（只保存意图）" }));
    const titleInput = (await screen.findByLabelText("会话标题")) as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "用户已填标题" } });
    expect(titleInput.value).toBe("用户已填标题");

    const check = screen.getByRole("button", { name: "检查连接状态" }) as HTMLButtonElement;
    expect(check.type).toBe("button");
    fireEvent.click(check);
    await waitFor(() => expect(statusNode().getAttribute("data-wb-state")).toBe("paired-idle"));
    expect(statusNode().textContent).toContain("状态：已配对，但专用会话当前没在接单");
    expect(statusNode().textContent).toContain("把下面这段口令发回已配对的那个 WorkBuddy 会话");
    expect(probeCalls()).toHaveLength(1);
    expect(probeCalls()[0]!.method).toBe("POST");
    expect(probeCalls()[0]!.body).toEqual({ deviceId: "local", sessionUid: "sess-1", app: "workbuddy" });
    // The explicit status check must not rotate or request a new pairing code.
    expect(pairingCalls()).toHaveLength(1);
    // Business state text is shown by the lamp, not as a red error box.
    expect(screen.queryByRole("alert")).toBeNull();
    // The user-entered title survives the status check.
    expect((screen.getByLabelText("会话标题") as HTMLInputElement).value).toBe("用户已填标题");

    const reconnect = screen.getByRole("button", { name: "复制继续接单口令" }) as HTMLButtonElement;
    expect(reconnect.type).toBe("button");
    fireEvent.click(reconnect);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]![0]).toBe(PAIRING.reconnectPrompt);
    expect(writeText.mock.calls[0]![0]).not.toContain(PAIRING.code);
    expect(pairingCalls()).toHaveLength(1);
    expect(probeCalls()).toHaveLength(1);
  });

  it("绿灯：探测成功且返回 workbuddy entry connector=available → ready 状态、无生成按钮、不触发额外配对 POST", async () => {
    askPanel((call) => {
      if (call.path === PAIRING_PATH) return apiOk(PAIRING);
      if (call.path === PROBE_PATH) return apiOk(catalogFor("available"));
      return undefined;
    });
    await renderReadyPanel();
    toWorkbuddy();
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制配置指令（第 1 步）" })).toBeTruthy());
    expect(statusNode().getAttribute("data-wb-state")).toBe("unpaired");

    fireEvent.click(screen.getByRole("button", { name: "检查连接状态" }));
    await waitFor(() => expect(statusNode().getAttribute("data-wb-state")).toBe("ready"));
    expect(statusNode().textContent).toContain("状态：已连接，WorkBuddy 正在接单");
    expect(statusNode().textContent).toContain("现在可以在下方选择连接器目标并绑定发送任务");
    expect(probeCalls()).toHaveLength(1);
    expect(probeCalls()[0]!.body).toEqual({ deviceId: "local", sessionUid: "sess-1", app: "workbuddy" });
    expect(pairingCalls()).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "生成接入指令" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    // The probed catalog entry is merged in so the connector tier below becomes selectable.
    const tierSelect = screen.getByLabelText("接续档位") as HTMLSelectElement;
    expect(Array.from(tierSelect.options).find((option) => option.value === "connector")?.disabled).toBe(false);
  });

  it("生成时遇到「正在领取等待（可接单）」：不显示配对红框，提示已在线接单并自动检查状态", async () => {
    askPanel((call) => {
      if (call.path === PAIRING_PATH) return apiFail(ONLINE_CLAIMING_MESSAGE, "AGENT_LINK_FAILED", 500);
      if (call.path === PROBE_PATH) return apiOk(catalogFor("available"));
      return undefined;
    });
    await renderReadyPanel();
    toWorkbuddy();
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(statusNode().getAttribute("data-wb-state")).toBe("ready"));
    expect(screen.getByText(/WorkBuddy 专用会话当前已在线接单/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).not.toContain("不能生成新配对码");
    expect(pairingCalls()).toHaveLength(1);
    expect(probeCalls()).toHaveLength(1);
    expect(probeCalls()[0]!.body).toEqual({ deviceId: "local", sessionUid: "sess-1", app: "workbuddy" });
    expect(screen.queryByRole("button", { name: "生成接入指令" })).toBeNull();
  });

  it("生成失败（其他错误）显示返回的 message（role=alert/.sfal-alert），不显示成功配置", async () => {
    const failure = "生成接入指令失败：本机连接通道暂不可用";
    askPanel((call) => {
      if (call.path === PAIRING_PATH) return apiFail(failure, "AGENT_LINK_UNAVAILABLE", 503);
      if (call.path === PROBE_PATH) return apiFail("unexpected probe", "UNEXPECTED", 500);
      return undefined;
    });
    await renderReadyPanel();
    toWorkbuddy();
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(failure));
    expect(screen.getByRole("alert").className).toContain("sfal-alert");
    expect(document.querySelector("pre.sfal-code")).toBeNull();
    expect(document.querySelector("details.sfal-wb-manual")).toBeNull();
    expect(screen.queryByText(PAIRING.code)).toBeNull();
    expect(statusNode().getAttribute("data-wb-state")).toBe("unpaired");
    expect(probeCalls()).toHaveLength(0);
    expect(screen.getByRole("button", { name: "生成接入指令" }) instanceof HTMLButtonElement).toBe(true);
  });

  it("切换应用与切换设备后旧码与旧配置消失；切回不复活", async () => {
    askPanel((call) => {
      if (call.path === PAIRING_PATH) return apiOk(PAIRING);
      return undefined;
    });
    await renderReadyPanel();
    toWorkbuddy();
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(screen.getByText(PAIRING.code)).toBeTruthy());
    expect(document.querySelector("pre.sfal-code")).not.toBeNull();
    expect(document.querySelector("details.sfal-wb-manual")).not.toBeNull();

    // Switch app away and back: old code/config/details must not survive.
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "dsh" } });
    expect(document.body.textContent).not.toContain(PAIRING.code);
    expect(document.querySelector("pre.sfal-code")).toBeNull();
    expect(screen.queryByLabelText("WorkBuddy 本机连接器")).toBeNull();
    toWorkbuddy();
    expect(screen.getByRole("button", { name: "生成接入指令" })).toBeTruthy();
    expect(document.body.textContent).not.toContain(PAIRING.code);
    expect(document.querySelector("pre.sfal-code")).toBeNull();
    expect(document.querySelector("details.sfal-wb-manual")).toBeNull();
    expect(statusNode().getAttribute("data-wb-state")).toBe("unpaired");

    // Pair again, then switch device: old code/config must not survive on the other device either.
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(screen.getByText(PAIRING.code)).toBeTruthy());
    fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "dev-2" } });
    await waitFor(() => expect(document.body.textContent).not.toContain(PAIRING.code));
    expect(document.querySelector("pre.sfal-code")).toBeNull();
    expect(document.querySelector("details.sfal-wb-manual")).toBeNull();
    fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "local" } });
    await waitFor(() => expect((screen.getByLabelText("目标设备") as HTMLSelectElement).value).toBe("local"));
    expect(document.body.textContent).not.toContain(PAIRING.code);
    expect(document.querySelector("pre.sfal-code")).toBeNull();
  });

  it("会话变更与卸载清除配对状态、探测状态与备用区；在途响应作废且不崩溃", async () => {
    const gates: Array<ReturnType<typeof deferred<Response>>> = [];
    askPanel((call) => {
      if (call.path === PAIRING_PATH) {
        const gate = deferred<Response>();
        gates.push(gate);
        return gate.promise;
      }
      return undefined;
    });
    const view = await renderReadyPanel();
    toWorkbuddy();
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(gates).toHaveLength(1));
    await act(async () => { gates[0]!.resolve(apiOk(PAIRING)); });
    await waitFor(() => expect(screen.getByText(PAIRING.code)).toBeTruthy());

    // Session change clears the old pairing code, details and probe state.
    view.rerender(<AgentLinkPanel sessionUid="sess-2" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    expect(document.body.textContent).not.toContain(PAIRING.code);
    expect(document.querySelector("pre.sfal-code")).toBeNull();
    expect(document.querySelector("details.sfal-wb-manual")).toBeNull();
    expect(pairingCalls()).toHaveLength(1);

    // Start a pending request for sess-2, then unmount before it resolves.
    toWorkbuddy();
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(gates).toHaveLength(2));
    view.unmount();
    await act(async () => { gates[1]!.resolve(apiOk({ ...PAIRING, code: "PAIR-CODE-0002" })); });
    expect(document.body.textContent ?? "").not.toContain("PAIR-CODE-0002");
    expect(document.querySelector(".sfal-panel")).toBeNull();
    expect(document.body.textContent ?? "").not.toContain("连接 WorkBuddy");
  });

  it("pending 响应在切应用后才返回：不得显示旧码，回到 WorkBuddy 也不出现", async () => {
    const gate = deferred<Response>();
    askPanel((call) => {
      if (call.path === PAIRING_PATH) return gate.promise;
      return undefined;
    });
    await renderReadyPanel();
    toWorkbuddy();
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "正在生成接入指令…" })).toBeTruthy());
    const pendingButton = screen.getByRole("button", { name: "正在生成接入指令…" }) as HTMLButtonElement;
    expect(pendingButton.disabled).toBe(true);
    const appSelect = screen.getByLabelText("目标应用") as HTMLSelectElement;
    expect(appSelect.disabled).toBe(false);

    fireEvent.change(appSelect, { target: { value: "dsh" } });
    expect((screen.getByLabelText("目标应用") as HTMLSelectElement).value).toBe("dsh");
    expect(screen.queryByLabelText("WorkBuddy 本机连接器")).toBeNull();

    await act(async () => { gate.resolve(apiOk(PAIRING)); });
    await waitFor(() => expect(document.body.textContent ?? "").not.toContain(PAIRING.code));
    toWorkbuddy();
    await waitFor(() => expect(screen.getByRole("button", { name: "生成接入指令" })).toBeTruthy());
    expect((screen.getByRole("button", { name: "生成接入指令" }) as HTMLButtonElement).disabled).toBe(false);
    expect(document.body.textContent).not.toContain(PAIRING.code);
    expect(document.querySelector("pre.sfal-code")).toBeNull();
    expect(document.querySelector("details.sfal-wb-manual")).toBeNull();
  });

  it("备用区与卡片样式：相关规则全部 ≥15px，字号规则显式声明", () => {
    const rules = workbuddyCssRules();
    expect(rules.length).toBeGreaterThan(0);
    for (const selector of [".sfal-wb-pair", ".sfal-wb-status", ".sfal-wb-manual"]) {
      expect(rules.some((rule) => (rule.split("{")[0] ?? "").includes(selector)), selector).toBe(true);
    }
    for (const rule of rules) {
      for (const match of rule.match(/font-size\s*:\s*([0-9.]+)px/g) ?? []) {
        const px = Number(/([0-9.]+)px/.exec(match)?.[1]);
        expect(px, rule).toBeGreaterThanOrEqual(15);
      }
    }
    expect(AGENT_LINK_PANEL_CSS).toMatch(/\.sfal-wb-pair\s*\{[^}]*font-size\s*:\s*15px/);
    expect(AGENT_LINK_PANEL_CSS).toMatch(/\.sfal-wb-status\s*\{[^}]*font-size\s*:\s*15px/);
    expect(AGENT_LINK_PANEL_CSS).toMatch(/\.sfal-wb-manual\s*\{[^}]*font-size\s*:\s*15px/);
    expect(AGENT_LINK_PANEL_CSS).toMatch(/\.sfal-wb-manual summary\s*\{[^}]*font-size\s*:\s*15px/);
    expect(AGENT_LINK_PANEL_CSS).toMatch(/\.sfal-wb-pair li,\s*\.sfal-wb-pair p,\s*\.sfal-wb-pair button,\s*\.sfal-wb-pair summary\s*\{[^}]*font-size\s*:\s*15px/);
    expect(AGENT_LINK_PANEL_CSS).not.toMatch(/\.sfal-wb-(?:pair|status|manual)[^{}]*\{[^}]*font-size\s*:\s*(?:[0-9]|1[0-4])(?:\.[0-9]+)?px/);
  });

  it("组件内无 form，全部按钮 type=button；检查连接状态只由点击触发（无定时器自动 POST）", async () => {
    askPanel((call) => {
      if (call.path === PAIRING_PATH) return apiOk(PAIRING);
      if (call.path === PROBE_PATH) return apiOk(catalogFor("available"));
      return undefined;
    });
    await renderReadyPanel();
    toWorkbuddy();
    fireEvent.click(screen.getByRole("button", { name: "生成接入指令" }));
    await waitFor(() => expect(screen.getByText(PAIRING.code)).toBeTruthy());
    expect(document.querySelectorAll("form").length).toBe(0);
    const buttons = Array.from(document.querySelectorAll("button"));
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.getAttribute("type")).toBe("button");
    }
    // No timer-driven probe: without a click there are still zero probe POSTs.
    expect(probeCalls()).toHaveLength(0);
    const source = readFileSync(join(process.cwd(), "src/client/agent-link/AgentLinkPanel.tsx"), "utf8");
    expect(source).not.toContain("<form");
    expect(source).not.toContain("setInterval");
    // The status check call is only wired from the explicit button click handler.
    expect(source).toContain("onClick={() => void checkWorkbuddyStatus()}");
    expect(source).toContain('app: "workbuddy"');
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Opt-in MCP self-config session bridge card (Antigravity / ZCode)                           */
/* ----------------------------------------------------------------------------------------- */

const BRIDGE_GUIDE_PATH = "/superfish/api/agent-links/session-bridge-guide";
const BRIDGE_STATUS_PATH = "/superfish/api/agent-links/session-bridge-status";
const BRIDGE_SEND_PATH = "/superfish/api/agent-links/session-bridge-send";
const BRIDGE_RESET_PATH = "/superfish/api/agent-links/session-bridge-reset";
const BRIDGE_CODE = "BRIDGE-0001-SYNTH";
const BRIDGE_WORKSPACE = "C:\\Work\\demo";
const BRIDGE_ARGS = [
  "C:\\Apps\\SuperFish\\src\\host\\assets\\agent-session-bridge.mjs",
  "--app",
  "zcode",
  "--root",
  "C:\\Data\\SF\\agent-link\\session-bridge\\zcode\\lane",
  "--workspace",
  BRIDGE_WORKSPACE,
];
const BRIDGE_MCP_CONFIG_PATH = "C:\\Users\\synthetic\\.zcode\\cli\\config.json";
const BRIDGE_PAIR_PROMPT = `合成配对接单口令：请调用 bridge_pair，参数 code 填 "${BRIDGE_CODE}"（仅此一次），然后循环调用 bridge_claim（waitSeconds 设为 60）。`;
const BRIDGE_SETUP_PROMPT = `合成接入指令：把 superfish-bridge 写进 ${BRIDGE_MCP_CONFIG_PATH}（mcp.servers 下），改前备份并保留其它已有服务。\n\n\`\`\`text\n${BRIDGE_PAIR_PROMPT}\n\`\`\``;
const BRIDGE_RESUME_PROMPT = "合成继续接单口令：请立即调用 bridge_claim 工具并进入持续接单循环（waitSeconds 设为 60）。";
const BRIDGE_MCP_JSON = JSON.stringify(
  {
    mcp: {
      servers: {
        "superfish-bridge": { type: "stdio", command: "node", args: [...BRIDGE_ARGS], enabled: true },
      },
    },
  },
  null,
  2,
);

function bridgeGuideFixture(app: "antigravity" | "zcode" = "zcode"): LinkSessionBridgeGuide {
  return {
    app,
    workspace: BRIDGE_WORKSPACE,
    mcpName: "superfish-bridge",
    command: "node",
    args: [...BRIDGE_ARGS],
    mcpConfigPath: BRIDGE_MCP_CONFIG_PATH,
    uiEntry: "设置 → MCP（用户级配置在 config.json 的 mcp.servers 下）",
    activationNote: "ZCode 修改配置文件后必须重启会话或客户端，新工具以 mcp__<名字>__ 前缀出现后才会生效。",
    mcpJson: BRIDGE_MCP_JSON,
    code: BRIDGE_CODE,
    expiresAt: 4_102_444_800_000,
    setupPrompt: BRIDGE_SETUP_PROMPT,
    pairRunPrompt: BRIDGE_PAIR_PROMPT,
    resumePrompt: BRIDGE_RESUME_PROMPT,
  };
}

function bridgeFallback(): HTMLDetailsElement {
  const node = document.querySelector('details[data-testid="session-bridge-fallback"]');
  expect(node).not.toBeNull();
  return node as HTMLDetailsElement;
}

function openBridgeFallback(): HTMLDetailsElement {
  const node = bridgeFallback();
  node.open = true;
  return node;
}

function bridgeStatusNode(): HTMLElement {
  const node = document.querySelector(".sfal-bridge-status");
  expect(node).not.toBeNull();
  return node as HTMLElement;
}

function bridgeCalls(path: string): Call[] {
  return linkCalls().filter((call) => call.path === path);
}

/** CSS rules whose selector list mentions one of the bridge selectors. */
function bridgeCssRules(): string[] {
  const rules = AGENT_LINK_PANEL_CSS.match(/[^{}]+\{[^{}]*\}/g) ?? [];
  return rules.filter((rule) => /\.sfal-bridge-(?:card|step|status|manual|result|copy)/.test(rule.split("{")[0] ?? ""));
}

describe("MCP 桥接备选卡片（Antigravity / ZCode 外部模式）", () => {
  it("antigravity/zcode 外部模式显示默认收起卡片；workbuddy 与 codex 不显示；展开不发 POST、不写剪贴板", async () => {
    const writeText = vi.fn(async () => {});
    mockClipboard(writeText);
    askPanel();
    await renderReadyPanel();
    expect(document.querySelector('[data-testid="session-bridge-fallback"]')).toBeNull();

    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "antigravity" } });
    const details = bridgeFallback();
    expect(details.hasAttribute("open")).toBe(false);
    const summary = details.querySelector("summary");
    expect(summary?.textContent).toBe("备选：让当前会话自己配置 MCP 接单");
    const callsBefore = linkCalls().length;
    details.open = true;
    fireEvent.click(summary as HTMLElement);
    expect(linkCalls().length).toBe(callsBefore);
    expect(writeText).not.toHaveBeenCalled();
    expect(linkCalls().some((call) => call.method === "POST")).toBe(false);
    expect(details.textContent).toContain("平时推荐用上面的直接连接（不用装东西）");
    expect(details.textContent).toContain("正在聊的这个会话自己接单干活");
    expect(details.textContent).toContain("第 1 步 · 生成并复制接入指令");
    expect(details.textContent).toContain("第 2 步 · 配对接单并检查状态");
    expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("unpaired");
    expect(bridgeStatusNode().textContent).toContain("状态：待配对接单");

    // WorkBuddy and Codex never show the fallback card.
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "workbuddy" } });
    expect(document.querySelector('[data-testid="session-bridge-fallback"]')).toBeNull();
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "chatgpt" } });
    fireEvent.click(screen.getByLabelText("包内 Codex"));
    expect(document.querySelector('[data-testid="session-bridge-fallback"]')).toBeNull();
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    expect(bridgeFallback().hasAttribute("open")).toBe(false);
    expect(linkCalls().some((call) => call.method === "POST")).toBe(false);
  });

  it("点击生成只 POST 一次 guide；渲染两步按钮、状态灯与默认收起的手动区；复制逐字一致且无自动复制", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    mockClipboard(writeText);
    const guide = bridgeGuideFixture("zcode");
    askPanel((call) => {
      if (call.path === BRIDGE_GUIDE_PATH) return apiOk(guide);
      if (call.path === BRIDGE_RESET_PATH) return apiOk({ app: "zcode", reset: true });
      return undefined;
    });
    await renderReadyPanel();
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    openBridgeFallback();
    const hrefBefore = window.location.href;
    const generate = screen.getByRole("button", { name: "生成 MCP 接入指令" }) as HTMLButtonElement;
    expect(generate.type).toBe("button");
    expect(generate.disabled).toBe(false);
    fireEvent.click(generate);
    fireEvent.click(generate);
    await waitFor(() => expect(screen.getByRole("button", { name: "复制接入指令（第 1 步）" })).toBeTruthy());

    const guideCalls = bridgeCalls(BRIDGE_GUIDE_PATH);
    expect(guideCalls).toHaveLength(1);
    expect(guideCalls[0]!.method).toBe("POST");
    expect(guideCalls[0]!.body).toEqual({ sessionUid: "sess-1", app: "zcode", deviceId: "local" });
    expect(writeText).not.toHaveBeenCalled();
    expect(bridgeCalls(BRIDGE_STATUS_PATH)).toHaveLength(0);
    expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("unpaired");
    expect(bridgeStatusNode().textContent).toContain("状态：待配对接单");

    const copySetup = screen.getByRole("button", { name: "复制接入指令（第 1 步）" }) as HTMLButtonElement;
    const copyPair = screen.getByRole("button", { name: "复制配对接单口令（第 2 步）" }) as HTMLButtonElement;
    expect(copySetup.type).toBe("button");
    expect(copyPair.type).toBe("button");
    expect(copyPair.disabled).toBe(false);
    const text = document.body.textContent ?? "";
    expect(text).toContain("有效期至");
    expect(text).toContain(new Date(guide.expiresAt).toLocaleTimeString());
    expect(text).toContain("剩余约");
    expect(text).toContain("配对码 10 分钟内有效；未配对前重复生成配对码不变。");
    expect(text).toContain(guide.uiEntry);
    expect(text).toContain(guide.activationNote);
    expect(text).toContain("状态变绿后才能发送任务");

    const manual = document.querySelector("details.sfal-bridge-manual") as HTMLDetailsElement | null;
    expect(manual).not.toBeNull();
    expect(manual!.hasAttribute("open")).toBe(false);
    expect(manual!.textContent).toContain(guide.code);
    expect(manual!.textContent).toContain(guide.mcpConfigPath);
    expect(manual!.textContent).toContain("复制配对码");
    expect(manual!.textContent).toContain("复制 MCP JSON");
    expect(manual!.textContent).toContain(guide.workspace);
    const pre = manual!.querySelector("pre.sfal-code");
    expect(pre).not.toBeNull();
    expect(pre!.textContent).toBe(guide.mcpJson);
    expect(JSON.parse(pre!.textContent ?? "null").mcp.servers["superfish-bridge"].enabled).toBe(true);

    // Copy buttons only write on explicit clicks, verbatim.
    fireEvent.click(copySetup);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]![0]).toBe(guide.setupPrompt);
    fireEvent.click(copyPair);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText.mock.calls[1]![0]).toBe(guide.pairRunPrompt);
    manual!.open = true;
    fireEvent.click(screen.getByRole("button", { name: "复制配对码" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(3));
    expect(writeText.mock.calls[2]![0]).toBe(guide.code);
    fireEvent.click(screen.getByRole("button", { name: "复制 MCP JSON" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(4));
    expect(writeText.mock.calls[3]![0]).toBe(guide.mcpJson);
    expect(writeText.mock.calls[3]![0]).not.toContain(guide.code);

    // The task box keeps user input; the send button stays disabled until the lamp is green.
    const textarea = screen.getByLabelText("MCP 桥接任务内容") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "保留的任务草稿" } });
    expect((screen.getByRole("button", { name: "发送任务到当前会话" }) as HTMLButtonElement).disabled).toBe(true);
    expect(textarea.value).toBe("保留的任务草稿");

    // Explicit reset clears the guide and returns the lamp to unpaired.
    fireEvent.click(screen.getByRole("button", { name: "重置此桥接配对" }));
    await waitFor(() => expect(screen.getByText("已重置此桥接配对。")).toBeTruthy());
    const resetCalls = bridgeCalls(BRIDGE_RESET_PATH);
    expect(resetCalls).toHaveLength(1);
    expect(resetCalls[0]!.body).toEqual({ sessionUid: "sess-1", app: "zcode", deviceId: "local" });
    expect(document.body.textContent).not.toContain(guide.code);
    expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("unpaired");
    expect(window.location.href).toBe(hrefBefore);
    expect(window.location.href).not.toContain(guide.code);
    let stored = "";
    try {
      const storage = window.localStorage;
      for (let index = 0; index < storage.length; index += 1) {
        stored += storage.getItem(storage.key(index) ?? "") ?? "";
      }
    } catch {
      stored = "";
    }
    expect(stored).not.toContain(guide.code);
  });

  it("显式点击检查连接状态后绿灯；填任务点击发送 1 次 POST send 并显示回复原文与外部回复提示", async () => {
    mockClipboard(vi.fn(async () => {}));
    const guide = bridgeGuideFixture("zcode");
    const statusOnline = {
      app: "zcode",
      workspace: guide.workspace,
      state: "online",
      detail: "已配对，专用会话正在循环接单。",
    };
    askPanel((call) => {
      if (call.path === BRIDGE_GUIDE_PATH) return apiOk(guide);
      if (call.path === BRIDGE_STATUS_PATH) return apiOk(statusOnline);
      if (call.path === BRIDGE_SEND_PATH) return apiOk({ status: "completed", reply: "来自目标会话的真实回复-OK" });
      return undefined;
    });
    await renderReadyPanel();
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    openBridgeFallback();
    fireEvent.click(screen.getByRole("button", { name: "生成 MCP 接入指令" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制接入指令（第 1 步）" })).toBeTruthy());
    expect(bridgeCalls(BRIDGE_STATUS_PATH)).toHaveLength(0);
    expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("unpaired");

    fireEvent.click(screen.getByRole("button", { name: "检查连接状态" }));
    await waitFor(() => expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("online"));
    expect(bridgeStatusNode().textContent).toContain("状态：已连接，专用会话正在接单");
    expect(bridgeStatusNode().textContent).toContain("已配对，专用会话正在循环接单。");
    const statusCalls = bridgeCalls(BRIDGE_STATUS_PATH);
    expect(statusCalls).toHaveLength(1);
    expect(statusCalls[0]!.method).toBe("POST");
    expect(statusCalls[0]!.body).toEqual({ sessionUid: "sess-1", app: "zcode", deviceId: "local" });
    expect(screen.queryByRole("button", { name: "生成 MCP 接入指令" })).toBeNull();

    const sendButton = screen.getByRole("button", { name: "发送任务到当前会话" }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);
    const textarea = screen.getByLabelText("MCP 桥接任务内容") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "帮我核对这份清单" } });
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    await waitFor(() => expect(document.body.textContent).toContain("来自目标会话的真实回复-OK"));
    const sendCalls = bridgeCalls(BRIDGE_SEND_PATH);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0]!.method).toBe("POST");
    expect(Object.keys(sendCalls[0]!.body).sort()).toEqual(["app", "deviceId", "requestId", "sessionUid", "text"]);
    expect(sendCalls[0]!.body.sessionUid).toBe("sess-1");
    expect(sendCalls[0]!.body.app).toBe("zcode");
    expect(sendCalls[0]!.body.deviceId).toBe("local");
    expect(sendCalls[0]!.body.text).toBe("帮我核对这份清单");
    expect(typeof sendCalls[0]!.body.requestId).toBe("string");
    expect(sendCalls[0]!.body.requestId.length).toBeGreaterThan(0);
    expect(document.body.textContent).toContain("来自目标会话的外部回复，请核对后使用；系统不会自动重发。");
    expect(document.querySelector(".sfal-bridge-result pre.sfal-code")?.textContent).toBe("来自目标会话的真实回复-OK");
    // The user's draft stays in place after the round-trip.
    expect(textarea.value).toBe("帮我核对这份清单");
    expect(bridgeCalls(BRIDGE_GUIDE_PATH)).toHaveLength(1);
  });

  it("黄灯显示复制继续接单口令：复制内容是不含 code 的 resumePrompt；不重发配对、不清空草稿", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    mockClipboard(writeText);
    const guide = bridgeGuideFixture("zcode");
    askPanel((call) => {
      if (call.path === BRIDGE_GUIDE_PATH) return apiOk(guide);
      if (call.path === BRIDGE_STATUS_PATH) {
        return apiOk({
          app: "zcode",
          workspace: guide.workspace,
          state: "paired-idle",
          detail: "已配对，但专用会话当前没有在循环接单（租约只在领取调用期间有效）。请复制继续接单口令发回该会话。",
        });
      }
      return undefined;
    });
    await renderReadyPanel();
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    openBridgeFallback();
    fireEvent.click(screen.getByRole("button", { name: "生成 MCP 接入指令" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制接入指令（第 1 步）" })).toBeTruthy());
    const textarea = screen.getByLabelText("MCP 桥接任务内容") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "黄灯时保留的草稿" } });

    fireEvent.click(screen.getByRole("button", { name: "检查连接状态" }));
    await waitFor(() => expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("paired-idle"));
    expect(bridgeStatusNode().textContent).toContain("状态：已配对，但专用会话当前没在接单");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(bridgeCalls(BRIDGE_GUIDE_PATH)).toHaveLength(1);
    expect(bridgeCalls(BRIDGE_STATUS_PATH)).toHaveLength(1);
    expect(textarea.value).toBe("黄灯时保留的草稿");
    expect((screen.getByRole("button", { name: "发送任务到当前会话" }) as HTMLButtonElement).disabled).toBe(true);

    const resume = screen.getByRole("button", { name: "复制继续接单口令" }) as HTMLButtonElement;
    expect(resume.type).toBe("button");
    expect(resume.disabled).toBe(false);
    fireEvent.click(resume);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]![0]).toBe(guide.resumePrompt);
    expect(writeText.mock.calls[0]![0]).not.toContain(guide.code);
  });

  it("发送返回 timeout：显示请勿重复发送提示，只发 1 次 POST send，没有自动重发", async () => {
    mockClipboard(vi.fn(async () => {}));
    const guide = bridgeGuideFixture("zcode");
    askPanel((call) => {
      if (call.path === BRIDGE_GUIDE_PATH) return apiOk(guide);
      if (call.path === BRIDGE_STATUS_PATH) {
        return apiOk({ app: "zcode", workspace: guide.workspace, state: "online", detail: "已配对，专用会话正在循环接单。" });
      }
      if (call.path === BRIDGE_SEND_PATH) return apiOk({ status: "timeout", reason: "reply-timeout" });
      return undefined;
    });
    await renderReadyPanel();
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    openBridgeFallback();
    fireEvent.click(screen.getByRole("button", { name: "生成 MCP 接入指令" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制接入指令（第 1 步）" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "检查连接状态" }));
    await waitFor(() => expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("online"));
    fireEvent.change(screen.getByLabelText("MCP 桥接任务内容"), { target: { value: "可能超时的任务" } });
    fireEvent.click(screen.getByRole("button", { name: "发送任务到当前会话" }));
    await waitFor(() => expect(document.body.textContent).toContain("请勿重复发送相同任务"));
    expect(document.body.textContent).toContain("等待回复超时，结果未确认");
    expect(bridgeCalls(BRIDGE_SEND_PATH)).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(bridgeCalls(BRIDGE_SEND_PATH)).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("传输失败显示结果未知且同文本重试复用同一 requestId；完成后同文本再发是新 requestId", async () => {
    mockClipboard(vi.fn(async () => {}));
    const guide = bridgeGuideFixture("zcode");
    const statusOnline = {
      app: "zcode",
      workspace: guide.workspace,
      state: "online",
      detail: "已配对，专用会话正在循环接单。",
    };
    let sendAttempt = 0;
    askPanel((call) => {
      if (call.path === BRIDGE_GUIDE_PATH) return apiOk(guide);
      if (call.path === BRIDGE_STATUS_PATH) return apiOk(statusOnline);
      if (call.path === BRIDGE_SEND_PATH) {
        sendAttempt += 1;
        if (sendAttempt === 1) return Promise.reject(new TypeError("synthetic network down"));
        if (sendAttempt === 2) return apiOk({ status: "completed", reply: "第二次发送的真实回复-OK" });
        return apiOk({ status: "completed", reply: "第三次发送的真实回复-NEW" });
      }
      return undefined;
    });
    await renderReadyPanel();
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    openBridgeFallback();
    fireEvent.click(screen.getByRole("button", { name: "生成 MCP 接入指令" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制接入指令（第 1 步）" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "检查连接状态" }));
    await waitFor(() => expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("online"));
    const textarea = screen.getByLabelText("MCP 桥接任务内容") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "同一段待发送文本" } });
    fireEvent.click(screen.getByRole("button", { name: "发送任务到当前会话" }));

    // Transport failure (fetch reject -> NETWORK_UNREACHABLE): honest unknown-outcome guidance,
    // never a bare "timeout, retry" hint that would invite a fresh requestId.
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("发送结果未知"));
    const alertText = screen.getByRole("alert").textContent ?? "";
    expect(alertText).toContain("结果未知");
    expect(alertText).toContain("核对目标会话");
    expect(alertText).toContain("复用同一请求编号");
    expect(alertText).toContain("不会重复派单");
    expect(alertText).toContain("请求超时或连接中断");
    expect(alertText).toContain("无法连接本地服务");
    expect(bridgeCalls(BRIDGE_SEND_PATH)).toHaveLength(1);
    const firstId = bridgeCalls(BRIDGE_SEND_PATH)[0]!.body.requestId;
    expect(typeof firstId).toBe("string");
    expect(firstId.length).toBeGreaterThan(0);
    expect(bridgeCalls(BRIDGE_SEND_PATH)[0]!.body.deviceId).toBe("local");
    // The draft is kept so the owner can resend exactly the same text.
    expect(textarea.value).toBe("同一段待发送文本");

    // Second click with identical text reuses the same requestId and completes for real.
    fireEvent.click(screen.getByRole("button", { name: "发送任务到当前会话" }));
    await waitFor(() => expect(document.body.textContent).toContain("第二次发送的真实回复-OK"));
    const sendCalls = bridgeCalls(BRIDGE_SEND_PATH);
    expect(sendCalls).toHaveLength(2);
    expect(sendCalls[1]!.body.requestId).toBe(firstId);
    expect(sendCalls[1]!.body.text).toBe("同一段待发送文本");
    expect(sendCalls[1]!.body.deviceId).toBe("local");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(document.body.textContent).toContain("来自目标会话的外部回复，请核对后使用；系统不会自动重发。");

    // Completed clears the pending attempt: the next same-text click is a normal new task.
    fireEvent.click(screen.getByRole("button", { name: "发送任务到当前会话" }));
    await waitFor(() => expect(document.body.textContent).toContain("第三次发送的真实回复-NEW"));
    const allCalls = bridgeCalls(BRIDGE_SEND_PATH);
    expect(allCalls).toHaveLength(3);
    expect(allCalls[2]!.body.requestId).not.toBe(firstId);
    expect(typeof allCalls[2]!.body.requestId).toBe("string");
    expect(allCalls[2]!.body.requestId.length).toBeGreaterThan(0);
    expect(allCalls[2]!.body.text).toBe("同一段待发送文本");
    expect(allCalls[2]!.body.deviceId).toBe("local");
  });

  it("切到远端设备后兜底卡片消失且不产生桥接 POST；切回本机为全新未配对状态", async () => {
    mockClipboard(vi.fn(async () => {}));
    const guide = bridgeGuideFixture("zcode");
    const statusOnline = {
      app: "zcode",
      workspace: guide.workspace,
      state: "online",
      detail: "已配对，专用会话正在循环接单。",
    };
    askPanel((call) => {
      if (call.path === BRIDGE_GUIDE_PATH) return apiOk(guide);
      if (call.path === BRIDGE_STATUS_PATH) return apiOk(statusOnline);
      return undefined;
    });
    await renderReadyPanel();
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    openBridgeFallback();
    fireEvent.click(screen.getByRole("button", { name: "生成 MCP 接入指令" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制接入指令（第 1 步）" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "检查连接状态" }));
    await waitFor(() => expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("online"));
    expect(document.body.textContent).toContain(guide.code);
    const bridgePosts = () => linkCalls().filter(
      (call) => call.method === "POST" && call.path.startsWith("/superfish/api/agent-links/session-bridge-"),
    );
    expect(bridgePosts()).toHaveLength(2);

    // Switching to a remote device hides the local-only fallback completely and sends no bridge POST.
    fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "dev-2" } });
    await waitFor(() => expect(document.querySelector('[data-testid="session-bridge-fallback"]')).toBeNull());
    expect(document.body.textContent).not.toContain(guide.code);
    expect(screen.queryByText("状态：已连接，专用会话正在接单")).toBeNull();
    expect(bridgePosts()).toHaveLength(2);

    // Switching back to local shows a brand-new unpaired card with no stale guide / status / result.
    fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "local" } });
    await waitFor(() => expect((screen.getByLabelText("目标设备") as HTMLSelectElement).value).toBe("local"));
    await waitFor(() => expect(document.querySelector('[data-testid="session-bridge-fallback"]')).not.toBeNull());
    const card = bridgeFallback();
    expect(card.textContent).not.toContain(guide.code);
    expect(card.textContent).not.toContain("复制接入指令（第 1 步）");
    expect(card.textContent).not.toContain(guide.workspace);
    expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("unpaired");
    expect(bridgeStatusNode().textContent).toContain("状态：待配对接单");
    expect(bridgeStatusNode().textContent).not.toContain("已配对，专用会话正在循环接单。");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(bridgePosts()).toHaveLength(2);
  });

  it("重置失败显示错误且保留 guide 与在线状态灯；不显示成功提示", async () => {
    mockClipboard(vi.fn(async () => {}));
    const guide = bridgeGuideFixture("zcode");
    const statusOnline = {
      app: "zcode",
      workspace: guide.workspace,
      state: "online",
      detail: "已配对，专用会话正在循环接单。",
    };
    askPanel((call) => {
      if (call.path === BRIDGE_GUIDE_PATH) return apiOk(guide);
      if (call.path === BRIDGE_STATUS_PATH) return apiOk(statusOnline);
      if (call.path === BRIDGE_RESET_PATH) {
        return apiFail("重置本机桥接配对失败，请稍后重试。", "AGENT_LINK_UNAVAILABLE", 503);
      }
      return undefined;
    });
    await renderReadyPanel();
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    openBridgeFallback();
    fireEvent.click(screen.getByRole("button", { name: "生成 MCP 接入指令" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "复制接入指令（第 1 步）" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "检查连接状态" }));
    await waitFor(() => expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("online"));

    fireEvent.click(screen.getByRole("button", { name: "重置此桥接配对" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("重置本机桥接配对失败，请稍后重试。"));
    expect(document.body.textContent).not.toContain("已重置此桥接配对。");
    expect(document.body.textContent).toContain(guide.code);
    expect(bridgeStatusNode().getAttribute("data-sb-state")).toBe("online");
    expect(bridgeStatusNode().textContent).toContain("已配对，专用会话正在循环接单。");
    const resetCalls = bridgeCalls(BRIDGE_RESET_PATH);
    expect(resetCalls).toHaveLength(1);
    expect(resetCalls[0]!.body).toEqual({ sessionUid: "sess-1", app: "zcode", deviceId: "local" });
  });

  it("备选卡片样式：相关规则字号全部 ≥15px，关键选择器显式声明", () => {
    const rules = bridgeCssRules();
    expect(rules.length).toBeGreaterThan(0);
    for (const selector of [".sfal-bridge-card", ".sfal-bridge-status", ".sfal-bridge-manual"]) {
      expect(rules.some((rule) => (rule.split("{")[0] ?? "").includes(selector)), selector).toBe(true);
    }
    for (const rule of rules) {
      for (const match of rule.match(/font-size\s*:\s*([0-9.]+)px/g) ?? []) {
        const px = Number(/([0-9.]+)px/.exec(match)?.[1]);
        expect(px, rule).toBeGreaterThanOrEqual(15);
      }
    }
    expect(AGENT_LINK_PANEL_CSS).toMatch(
      /\.sfal-bridge-card,\s*\.sfal-bridge-card summary,\s*\.sfal-bridge-card button,\s*\.sfal-bridge-card li,\s*\.sfal-bridge-card p,\s*\.sfal-bridge-card textarea\s*\{[^}]*font-size\s*:\s*15px/,
    );
    expect(AGENT_LINK_PANEL_CSS).toMatch(/\.sfal-bridge-card textarea\s*\{[^}]*font-size\s*:\s*15px/);
    expect(AGENT_LINK_PANEL_CSS).toMatch(/\.sfal-bridge-status\s*\{[^}]*font-size\s*:\s*15px/);
    expect(AGENT_LINK_PANEL_CSS).toMatch(/\.sfal-bridge-manual\s*\{[^}]*font-size\s*:\s*15px/);
    expect(AGENT_LINK_PANEL_CSS).toMatch(/\.sfal-bridge-manual summary\s*\{[^}]*font-size\s*:\s*15px/);
    expect(AGENT_LINK_PANEL_CSS).not.toMatch(
      /\.sfal-bridge-[^{}]*\{[^}]*font-size\s*:\s*(?:[0-9]|1[0-4])(?:\.[0-9]+)?px/,
    );
  });
});
