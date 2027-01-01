// @vitest-environment jsdom
/**
 * 「工具能力」页「对话工具循环（实验）」配置区 (jsdom): mounts the real section/CapabilityCenter
 * and fakes only globalThis.fetch so the real client, URLs and JSON bodies are exercised.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

// Formal mount chain: CapabilityCenter (non-embedded) renders inside SfDialog "工具能力" and passes
// onNotice to CompanionToolLoopConfigSection (CapabilityCenter.tsx:717-718); SfDialog supplies the
// inner FeedbackLayer inside the dialog DOM (SfDialog.tsx:539).
async function renderCenter(): Promise<{ dialog: HTMLElement; section: HTMLElement }> {
  render(createElement(CapabilityCenter, { onClose: () => {} }));
  const dialog = await screen.findByRole("dialog", { name: "工具能力" });
  const section = await within(dialog).findByTestId("tool-loop-config-section");
  return { dialog, section };
}

function blockedAncestor(node: HTMLElement): string | null {
  for (let cur: Element | null = node; cur && cur !== document.documentElement; cur = cur.parentElement) {
    if (cur.hasAttribute("inert")) return `[inert] on <${cur.tagName.toLowerCase()}>`;
    if (cur.getAttribute("aria-hidden") === "true") return `[aria-hidden=true] on <${cur.tagName.toLowerCase()}>`;
    if (cur.hasAttribute("hidden")) return `[hidden] on <${cur.tagName.toLowerCase()}>`;
    if (cur instanceof HTMLElement && (cur.style.display === "none" || cur.style.visibility === "hidden")) {
      return `inline hidden style on <${cur.tagName.toLowerCase()}>`;
    }
  }
  return null;
}

function feedbackCards(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(".sf-feedback-stack .sf-feedback"));
}

async function findFloatingCard(text: string, tone: "ok" | "danger"): Promise<HTMLElement> {
  let found: HTMLElement | undefined;
  await waitFor(() => {
    found = feedbackCards().find((card) =>
      card.getAttribute("data-tone") === tone && (card.textContent ?? "").includes(text));
    expect(found, `floating ${tone} feedback card containing「${text}」`).toBeTruthy();
  });
  expect(blockedAncestor(found!)).toBeNull();
  return found!;
}

function assertDialogCardReachable(dialog: HTMLElement, card: HTMLElement): void {
  expect(document.body.getAttribute("data-sf-modal-open")).toBe("true");
  const portalRoot = card.closest("[data-sf-portal-root]");
  expect(portalRoot).toBeTruthy();
  const backgroundLocked = Array.from(document.body.children).some(
    (el) => el !== portalRoot && el.hasAttribute("inert") && el.getAttribute("aria-hidden") === "true",
  );
  expect(backgroundLocked, "modal background must remain inert + aria-hidden").toBe(true);
  expect(dialog.contains(card)).toBe(true);
  const stack = card.closest(".sf-feedback-stack");
  expect(stack).toBeTruthy();
  expect(stack!.closest('[role="dialog"]')).toBe(dialog);
  expect(blockedAncestor(card)).toBeNull();
}

function assertDialogControlReachable(dialog: HTMLElement, control: HTMLButtonElement): void {
  expect(dialog.contains(control)).toBe(true);
  expect(blockedAncestor(control)).toBeNull();
  expect(control.tagName).toBe("BUTTON");
  expect(control.disabled).toBe(false);
  expect(control.tabIndex).toBeGreaterThanOrEqual(0);
  control.focus();
  expect(document.activeElement).toBe(control);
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
    const { dialog, section } = await renderCenter();
    await waitFor(() => expect(within(section).getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    // The success notice arms its auto-dismiss timer when it mounts. Fake timers must be
    // installed *before* the confirming click triggers that mount: installing them afterwards
    // leaves the real timer pending outside the fake clock, so fake time can never dismiss it.
    vi.useFakeTimers();
    try {
      fireEvent.click(within(section).getByRole("switch", { name: "对话工具循环（实验）开关" }));
      fireEvent.click(within(section).getByRole("button", { name: /确认开启/ }));
      // Flush the POST response + React commit without moving the clock, so the notice timer
      // stays armed and all assertions below are driven by exact fake-time advances.
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(posts()).toHaveLength(1);
      expect(posts()[0]!.body).toEqual({ enabled: true, confirm: true });
      expect(within(section).getByTestId("tool-loop-config-state").textContent).toBe("已开启");
      expect(within(section).getByTestId("tool-loop-config-reload").textContent).toContain("重新加载 SuperFish 宿主后生效");
      const card = feedbackCards().find((candidate) => candidate.getAttribute("data-tone") === "ok"
        && (candidate.textContent ?? "").includes("对话工具循环（实验）已开启"));
      expect(card, "floating ok feedback card containing「对话工具循环（实验）已开启」").toBeTruthy();
      expect(blockedAncestor(card!)).toBeNull();
      expect(card!.querySelector('[role="status"]')?.textContent).toContain("已开启");
      assertDialogCardReachable(dialog, card!);
      expect(document.querySelector('[data-testid="tool-loop-config-notice"]')).toBeNull();
      expect(within(section).getByRole("switch", { name: "对话工具循环（实验）开关" })).toBeTruthy();
      // Requirement: a success notice auto-dismisses between 4.2s and 12s (nothing hovers,
      // focuses or hides the page here, so no legal pause applies).
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(card!.isConnected).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_199); });
      expect(card!.isConnected).toBe(true); // 4.199s: below the 4.2s floor, must still be shown
      await act(async () => { await vi.advanceTimersByTimeAsync(7_801); });
      expect(card!.isConnected).toBe(false); // 12.0s: at the ceiling it must be gone
      expect(document.querySelector('.sf-feedback[data-tone="ok"]')).toBeNull();
      expect(posts()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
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
    const { dialog, section } = await renderCenter();
    await waitFor(() => expect(within(section).getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    fireEvent.click(within(section).getByRole("switch", { name: "对话工具循环（实验）开关" }));
    fireEvent.click(within(section).getByRole("button", { name: /确认开启/ }));
    const card = await findFloatingCard("Companion V2 配置未启用", "danger");
    expect(card.getAttribute("data-tone")).toBe("danger");
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("Companion V2 配置未启用");
    expect(card.textContent).not.toContain("__loopPwned");
    expect(card.textContent).not.toContain("raw-provider-error-secret");
    expect(card.querySelector("script")).toBeNull();
    assertDialogCardReachable(dialog, card);
    expect(within(section).getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）");
    expect((within(section).getByRole("switch", { name: "对话工具循环（实验）开关" }) as HTMLInputElement).checked).toBe(false);
    expect(posts()).toHaveLength(1);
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
    const { dialog, section } = await renderCenter();
    const card = await findFloatingCard("对话工具循环设置没有完成", "danger");
    expect(card.getAttribute("data-tone")).toBe("danger");
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("对话工具循环设置没有完成");
    assertDialogCardReachable(dialog, card);
    expect(toolLoopGets()).toHaveLength(1);
    const retryBtn = within(section).getByRole("button", { name: "重试读取对话工具循环设置" }) as HTMLButtonElement;
    assertDialogControlReachable(dialog, retryBtn);
    fireEvent.click(retryBtn);
    await waitFor(() => expect(within(section).getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    expect(toolLoopGets()).toHaveLength(2);
    await waitFor(() => expect(document.querySelectorAll('.sf-feedback[data-tone="danger"]')).toHaveLength(0));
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
