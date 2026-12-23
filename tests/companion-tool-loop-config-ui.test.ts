// @vitest-environment jsdom
/**
 * 「工具能力」页「对话工具循环（实验）」配置区 (jsdom): mounts the real section/CapabilityCenter
 * and fakes only globalThis.fetch so the real client, URLs and JSON bodies are exercised.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CompanionToolLoopConfigSection,
  TOOL_LOOP_CONFIG_CONFIRM_TEXT,
  TOOL_LOOP_CONFIG_TITLE,
} from "../src/client/companion/CompanionToolLoopConfigSection.tsx";
import { CapabilityCenter } from "../src/client/companion/CapabilityCenter.tsx";
import type { CompanionToolLoopConfigSnapshotDto } from "../src/client/companion/tool-capabilities-client.ts";

const TOOL_LOOP_PATH = "/superfish/api/companion/tool-capabilities/tool-loop-config";
const RUNTIME_CONFIG_PATH = "/superfish/api/companion/tool-capabilities/runtime-config";
const TOOL_CARRIER_PROVISION_PATH = "/superfish/api/companion/tool-carrier/provision";
const TOOL_CARRIER_PREVIEW_SNAPSHOT = {
  state: "absent", canProvision: true, reason: null, carrier: null,
  preset: { tools: ["system.health", "project.summary"], scopes: ["system:read", "project:read"] },
  presetGrantActive: false,
  gray: { enabled: false, state: "disabled", reasons: [] },
  configError: null,
  confirm: { field: "confirm", value: true },
};
const RUNTIME_CONFIG_SNAPSHOT = {
  state: "missing", code: null, editable: true, reloadRequired: false, enabled: false, attempt: false,
  context: { inputWindowTokens: null, outputReserveTokens: null, safetyMarginTokens: null,
    toolSchemaReserveTokens: null, counterId: "estimate:utf-16-code-units-v1", stream: false,
    windowSource: null },
  toolLoopEnabled: false,
  limits: { inputWindowTokensMin: 512, outputReserveTokensMin: 1, safetyMarginTokensMin: 0,
    toolSchemaReserveTokensMin: 0, maxWindowSourceChars: 256, maxConfigBytes: 65536,
    defaultWindowSource: "owner-config:companion-v2.json", counterId: "estimate:utf-16-code-units-v1" },
};
const CAP_PATH = "/superfish/api/companion/tool-capabilities";
const META = { ts: "2026-12-23T00:00:00.000Z", durationMs: 1 } as const;

interface FakeResult { readonly status: number; readonly body: unknown; }
interface CapturedRequest { readonly url: string; readonly method: string; readonly body: unknown; }

function okReply(data: unknown): FakeResult {
  return { status: 200, body: { ok: true, data, error: null, meta: META } };
}
function failReply(status: number, code: string, message = "raw-provider-error-secret"): FakeResult {
  return { status, body: { ok: false, data: null, error: { code, message }, meta: META } };
}

const DEFAULT_SNAPSHOT: CompanionToolLoopConfigSnapshotDto = {
  enabled: false, editable: true, companionV2: "enabled", code: null, reloadRequired: false,
};

const env = {
  calls: [] as CapturedRequest[],
  get: (() => okReply(DEFAULT_SNAPSHOT)) as () => FakeResult | Promise<FakeResult>,
  post: ((_body: unknown) => failReply(500, "UNEXPECTED_TOOL_LOOP_SAVE")) as (body: unknown) => FakeResult | Promise<FakeResult>,
};

function installFetch(): void {
  env.calls = [];
  env.get = () => okReply(DEFAULT_SNAPSHOT);
  env.post = () => failReply(500, "UNEXPECTED_TOOL_LOOP_SAVE");
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
    }
    env.calls.push({ url, method, body: parsedBody });
    const parsed = new URL(url, "http://127.0.0.1");
    let result: FakeResult;
    if (parsed.pathname === TOOL_LOOP_PATH && method === "GET") {
      result = await env.get();
    } else if (parsed.pathname === TOOL_LOOP_PATH && method === "POST") {
      result = await env.post(parsedBody);
    } else if (parsed.pathname === RUNTIME_CONFIG_PATH && method === "GET") {
      result = okReply(RUNTIME_CONFIG_SNAPSHOT);
    } else if (parsed.pathname === RUNTIME_CONFIG_PATH && method === "POST") {
      result = failReply(500, "UNEXPECTED_RUNTIME_CONFIG_SAVE");
    } else if (parsed.pathname === CAP_PATH && method === "GET") {
      result = okReply({
        capabilities: [],
        limits: { maxScopes: 32, scopeMaxChars: 128, maxCallsPerWindow: 1000, windowSecondsMax: 86400,
          noteMaxChars: 500, pageDefaultLimit: 20, pageMaxLimit: 50 },
      });
    } else if (parsed.pathname === `${CAP_PATH}/owner/requests` && method === "GET") {
      result = okReply({ pendingCount: 0, items: [] });
    } else if (parsed.pathname === TOOL_CARRIER_PROVISION_PATH && method === "GET") {
      result = okReply(TOOL_CARRIER_PREVIEW_SNAPSHOT);
    } else if (parsed.pathname === TOOL_CARRIER_PROVISION_PATH && method === "POST") {
      result = failReply(500, "UNEXPECTED_TOOL_CARRIER_PROVISION");
    } else {
      result = failReply(404, "TEST_UNHANDLED", "unexpected fetch " + url);
    }
    const text = JSON.stringify(result.body);
    return { ok: result.status >= 200 && result.status < 300, status: result.status, text: async () => text } as unknown as Response;
  });
  vi.stubGlobal("fetch", fake);
}

function renderSection() {
  return render(createElement(CompanionToolLoopConfigSection));
}
function posts(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "POST");
}
function toolLoopGets(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "GET" && new URL(call.url, "http://x").pathname === TOOL_LOOP_PATH);
}

beforeEach(() => {
  installFetch();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("对话工具循环（实验）配置区 — read-only status", () => {
  it("TLU01: shows the section title and the default-off toolLoop.enabled status after one GET, no POST and no polling", async () => {
    renderSection();
    await screen.findByText(TOOL_LOOP_CONFIG_TITLE);
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    expect(screen.getByTestId("tool-loop-config-fact").textContent).toContain("toolLoop.enabled：false");
    const toggle = screen.getByRole("switch", { name: "对话工具循环（实验）开关" }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(toolLoopGets()).toHaveLength(1);
    expect(posts()).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(toolLoopGets()).toHaveLength(1);
  });

  it("TLU02: an enabled snapshot shows 已开启 with the checkbox checked", async () => {
    env.get = () => okReply({ ...DEFAULT_SNAPSHOT, enabled: true });
    renderSection();
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已开启"));
    expect(screen.getByTestId("tool-loop-config-fact").textContent).toContain("toolLoop.enabled：true");
    expect((screen.getByRole("switch", { name: "对话工具循环（实验）开关" }) as HTMLInputElement).checked).toBe(true);
  });

  it("TLU03: a missing companion-v2.json is not editable: no switch, fixed unavailable text", async () => {
    env.get = () => okReply({ ...DEFAULT_SNAPSHOT, editable: false, companionV2: "missing" });
    renderSection();
    await screen.findByTestId("tool-loop-config-unavailable");
    expect(screen.getByTestId("tool-loop-config-unavailable").textContent).toContain("未找到 companion-v2.json");
    expect(screen.queryByRole("switch", { name: "对话工具循环（实验）开关" })).toBeNull();
    expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）");
  });

  it("TLU04: disabled and invalid documents are not editable and show only fixed content-free reasons", async () => {
    env.get = () => okReply({ ...DEFAULT_SNAPSHOT, editable: false, companionV2: "disabled" });
    const first = renderSection();
    await screen.findByTestId("tool-loop-config-unavailable");
    expect(screen.getByTestId("tool-loop-config-unavailable").textContent).toContain("enabled 不是 true");
    first.unmount();
    env.get = () => okReply({ ...DEFAULT_SNAPSHOT, editable: false, companionV2: "invalid", code: "invalid_tool_loop" });
    renderSection();
    await screen.findByTestId("tool-loop-config-unavailable");
    expect(screen.getByTestId("tool-loop-config-unavailable").textContent).toContain("invalid_tool_loop");
    expect(screen.queryByRole("switch", { name: "对话工具循环（实验）开关" })).toBeNull();
  });
});

describe("对话工具循环（实验）配置区 — second confirmation and save", () => {
  it("TLU05: toggling an off switch opens a local confirmation naming 模型工具调用 and 消耗模型调用额度 — no POST yet", async () => {
    renderSection();
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    fireEvent.click(screen.getByRole("switch", { name: "对话工具循环（实验）开关" }));
    const group = screen.getByRole("group", { name: "确认开启对话工具循环（实验）" });
    expect(group.textContent).toContain(TOOL_LOOP_CONFIG_CONFIRM_TEXT);
    expect(group.textContent).toContain("模型工具调用");
    expect(group.textContent).toContain("消耗模型调用额度");
    expect(posts()).toHaveLength(0);
    expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）");
  });

  it("TLU06: confirming sends exactly one POST {enabled:true,confirm:true} and shows the saved state + reload note", async () => {
    env.post = (body) => okReply({ ...DEFAULT_SNAPSHOT, enabled: true, reloadRequired: true });
    renderSection();
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    fireEvent.click(screen.getByRole("switch", { name: "对话工具循环（实验）开关" }));
    fireEvent.click(screen.getByRole("button", { name: /确认开启/ }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toEqual({ enabled: true, confirm: true });
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已开启"));
    expect(screen.getByTestId("tool-loop-config-reload").textContent).toContain("重新加载 SuperFish 宿主后生效");
    expect(screen.getByTestId("tool-loop-config-notice").textContent).toContain("已开启");
    expect(screen.getByRole("switch", { name: "对话工具循环（实验）开关" })).toBeTruthy();
  });

  it("TLU07: cancelling the confirmation closes it without any POST", async () => {
    renderSection();
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    fireEvent.click(screen.getByRole("switch", { name: "对话工具循环（实验）开关" }));
    expect(screen.getByRole("group", { name: "确认开启对话工具循环（实验）" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("group", { name: "确认开启对话工具循环（实验）" })).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it("TLU08: clicking an on switch turns it off with POST {enabled:false} only (no confirmation)", async () => {
    env.get = () => okReply({ ...DEFAULT_SNAPSHOT, enabled: true });
    env.post = () => okReply({ ...DEFAULT_SNAPSHOT, enabled: false });
    renderSection();
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已开启"));
    const toggle = screen.getByRole("switch", { name: "对话工具循环（实验）开关" }) as HTMLInputElement;
    fireEvent.click(toggle);
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toEqual({ enabled: false });
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    expect(screen.queryByRole("group", { name: "确认开启对话工具循环（实验）" })).toBeNull();
  });

  it("TLU09: a failed POST shows the fixed safe error, not the raw server text, and does not change status", async () => {
    env.post = () => failReply(409, "TOOL_LOOP_CONFIG_UNAVAILABLE", "<script>window.__loopPwned=1</script>");
    renderSection();
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    fireEvent.click(screen.getByRole("switch", { name: "对话工具循环（实验）开关" }));
    fireEvent.click(screen.getByRole("button", { name: /确认开启/ }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Companion V2 配置未启用"));
    expect(screen.getByRole("alert").textContent).not.toContain("__loopPwned");
    expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）");
  });

  it("TLU10: double-clicking the confirm button while busy sends at most one POST", async () => {
    env.post = () => okReply({ ...DEFAULT_SNAPSHOT, enabled: true });
    renderSection();
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    fireEvent.click(screen.getByRole("switch", { name: "对话工具循环（实验）开关" }));
    const confirm = screen.getByRole("button", { name: /确认开启/ });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已开启"));
    expect(posts()).toHaveLength(1);
  });

  it("TLU11: a GET failure shows a safe error and a retry button re-GETs the snapshot", async () => {
    let attempts = 0;
    env.get = () => {
      attempts += 1;
      return attempts === 1 ? failReply(500, "TOOL_LOOP_CONFIG_WRITE_FAILED") : okReply(DEFAULT_SNAPSHOT);
    };
    renderSection();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("对话工具循环设置没有完成"));
    fireEvent.click(screen.getByRole("button", { name: "重试读取对话工具循环设置" }));
    await waitFor(() => expect(screen.getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    expect(toolLoopGets()).toHaveLength(2);
  });

  it("TLU12: a saved value still differing from the startup value shows the reload-required notice from GET", async () => {
    env.get = () => okReply({ ...DEFAULT_SNAPSHOT, enabled: true, reloadRequired: true });
    renderSection();
    await screen.findByTestId("tool-loop-config-reload");
    expect(screen.getByTestId("tool-loop-config-reload").textContent).toContain("重启或重新加载 SuperFish 宿主后生效");
  });

  it("TLU13: hostile extra snapshot fields are never rendered and a hostile code is escaped as text", async () => {
    env.get = () => okReply({
      ...DEFAULT_SNAPSHOT, editable: false, companionV2: "invalid", code: "invalid_tool_loop<img src=x onerror=window.__loopPwned=2>",
      token: "sk-secret-loop",
    });
    const { container } = renderSection();
    await screen.findByTestId("tool-loop-config-unavailable");
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).not.toContain("sk-secret-loop");
    expect((window as unknown as Record<string, unknown>).__loopPwned).toBeUndefined();
  });

  it("TLU14: CapabilityCenter mounts the section inside the 工具能力 dialog and calls the config GET once", async () => {
    render(createElement(CapabilityCenter, { onClose: () => {} }));
    const dialog = await screen.findByRole("dialog", { name: "工具能力" });
    const section = await within(dialog).findByTestId("tool-loop-config-section");
    expect(within(section).getByText(TOOL_LOOP_CONFIG_TITLE)).toBeTruthy();
    await waitFor(() => expect(within(section).getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    expect(toolLoopGets()).toHaveLength(1);
    expect(posts()).toHaveLength(0);
  });
});
