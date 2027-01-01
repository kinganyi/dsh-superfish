// @vitest-environment jsdom
/**
 * 「工具能力」页「SuperFish 运行配置」区 (jsdom): mounts the real section / CapabilityCenter and
 * fakes only globalThis.fetch so the real client, URLs and JSON bodies are exercised.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CompanionRuntimeConfigSection,
  RUNTIME_CONFIG_CONFIRM_TEXT,
  RUNTIME_CONFIG_ENABLE_CONFIRM_TEXT,
  RUNTIME_CONFIG_TITLE,
  parseRuntimeConfigForm,
  runtimeConfigFormFromSnapshot,
} from "../src/client/companion/CompanionRuntimeConfigSection.tsx";
import { CapabilityCenter } from "../src/client/companion/CapabilityCenter.tsx";
import type {
  CompanionRuntimeConfigContextDto,
  CompanionRuntimeConfigSnapshotDto,
} from "../src/client/companion/tool-capabilities-client.ts";

const CAP_PATH = "/superfish/api/companion/tool-capabilities";
const RUNTIME_CONFIG_PATH = `${CAP_PATH}/runtime-config`;
const TOOL_LOOP_PATH = `${CAP_PATH}/tool-loop-config`;
const TOOL_CARRIER_PROVISION_PATH = "/superfish/api/companion/tool-carrier/provision";
const TOOL_CARRIER_PREVIEW_SNAPSHOT = {
  state: "absent", canProvision: true, reason: null, carrier: null,
  preset: { tools: ["system.health", "project.summary"], scopes: ["system:read", "project:read"] },
  presetGrantActive: false,
  gray: { enabled: false, state: "disabled", reasons: [] },
  configError: null,
  confirm: { field: "confirm", value: true },
};
const META = { ts: "2026-12-23T00:00:00.000Z", durationMs: 1 } as const;

interface FakeResult { readonly status: number; readonly body: unknown; }
interface CapturedRequest { readonly url: string; readonly method: string; readonly body: unknown; }

function okReply(data: unknown): FakeResult {
  return { status: 200, body: { ok: true, data, error: null, meta: META } };
}
function failReply(status: number, code: string, message = "raw-provider-error-secret"): FakeResult {
  return { status, body: { ok: false, data: null, error: { code, message }, meta: META } };
}

const DEFAULT_SNAPSHOT: CompanionRuntimeConfigSnapshotDto = {
  state: "enabled",
  code: null,
  editable: true,
  reloadRequired: false,
  enabled: true,
  attempt: true,
  context: {
    inputWindowTokens: 4096,
    outputReserveTokens: 512,
    safetyMarginTokens: 128,
    toolSchemaReserveTokens: 256,
    counterId: "estimate:utf-16-code-units-v1",
    stream: false,
    windowSource: "owner-config:companion-v2.json",
  },
  toolLoopEnabled: true,
  limits: {
    inputWindowTokensMin: 512,
    outputReserveTokensMin: 1,
    safetyMarginTokensMin: 0,
    toolSchemaReserveTokensMin: 0,
    maxWindowSourceChars: 256,
    maxConfigBytes: 65536,
    defaultWindowSource: "owner-config:companion-v2.json",
    counterId: "estimate:utf-16-code-units-v1",
  },
};

function makeSnap(
  overrides: Partial<CompanionRuntimeConfigSnapshotDto> = {},
  context: Partial<CompanionRuntimeConfigContextDto> = {},
): CompanionRuntimeConfigSnapshotDto {
  return {
    ...DEFAULT_SNAPSHOT,
    ...overrides,
    context: { ...DEFAULT_SNAPSHOT.context, ...context },
  };
}

const TOOL_LOOP_SNAPSHOT = { enabled: false, editable: true, companionV2: "enabled", code: null, reloadRequired: false };
const EMPTY_LIMITS = {
  maxScopes: 32, scopeMaxChars: 128, maxCallsPerWindow: 1000, windowSecondsMax: 86400,
  noteMaxChars: 500, pageDefaultLimit: 20, pageMaxLimit: 50,
};

const env = {
  calls: [] as CapturedRequest[],
  get: (() => okReply(DEFAULT_SNAPSHOT)) as () => FakeResult | Promise<FakeResult>,
  post: ((_body: unknown) => failReply(500, "UNEXPECTED_RUNTIME_CONFIG_SAVE")) as
    (body: unknown) => FakeResult | Promise<FakeResult>,
  toolLoopPost: ((_body: unknown) => failReply(500, "UNEXPECTED_TOOL_LOOP_SAVE")) as
    (body: unknown) => FakeResult | Promise<FakeResult>,
};

function installFetch(): void {
  env.calls = [];
  env.get = () => okReply(DEFAULT_SNAPSHOT);
  env.post = () => failReply(500, "UNEXPECTED_RUNTIME_CONFIG_SAVE");
  env.toolLoopPost = () => failReply(500, "UNEXPECTED_TOOL_LOOP_SAVE");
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
    if (parsed.pathname === RUNTIME_CONFIG_PATH && method === "GET") {
      result = await env.get();
    } else if (parsed.pathname === RUNTIME_CONFIG_PATH && method === "POST") {
      result = await env.post(parsedBody);
    } else if (parsed.pathname === TOOL_LOOP_PATH && method === "GET") {
      result = okReply(TOOL_LOOP_SNAPSHOT);
    } else if (parsed.pathname === TOOL_LOOP_PATH && method === "POST") {
      result = await env.toolLoopPost(parsedBody);
    } else if (parsed.pathname === CAP_PATH && method === "GET") {
      result = okReply({ capabilities: [], limits: EMPTY_LIMITS });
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
  return render(createElement(CompanionRuntimeConfigSection));
}
function posts(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "POST" && new URL(call.url, "http://x").pathname === RUNTIME_CONFIG_PATH);
}
function runtimeGets(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "GET" && new URL(call.url, "http://x").pathname === RUNTIME_CONFIG_PATH);
}
function toolLoopGets(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "GET" && new URL(call.url, "http://x").pathname === TOOL_LOOP_PATH);
}
function input(testId: string): HTMLInputElement {
  return screen.getByTestId(testId) as HTMLInputElement;
}
function setValue(testId: string, value: string): void {
  fireEvent.change(input(testId), { target: { value } });
}
async function loaded(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId("runtime-config-state").textContent).not.toBe("正在读取…"));
}

// Formal mount chain: CapabilityCenter (non-embedded) hosts both config sections inside SfDialog
// (CapabilityCenter.tsx:713-770) with onNotice wired to the center's single Feedback card; SfDialog
// itself supplies the inner FeedbackLayer (SfDialog.tsx:539) inside the dialog DOM. Section errors
// still render the section's own <Feedback tone="danger"> into that same dialog-owned layer.
async function renderCenter(): Promise<HTMLElement> {
  render(createElement(CapabilityCenter, { onClose: () => {} }));
  const dialog = await screen.findByRole("dialog", { name: "工具能力" });
  await within(dialog).findByTestId("runtime-config-section");
  return dialog;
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

describe("SuperFish 运行配置区 — 展示与只读事实", () => {
  it("RUI01: shows title/state and prefills every field from the GET snapshot; read-only counterId and toolLoop are labelled; one GET, no POST, no polling", async () => {
    renderSection();
    await screen.findByText(RUNTIME_CONFIG_TITLE);
    await loaded();
    expect(screen.getByTestId("runtime-config-state").textContent).toBe("已启用");
    expect(input("runtime-config-input-window").value).toBe("4096");
    expect(input("runtime-config-output-reserve").value).toBe("512");
    expect(input("runtime-config-safety-margin").value).toBe("128");
    expect(input("runtime-config-tool-schema-reserve").value).toBe("256");
    expect(input("runtime-config-window-source").value).toBe("owner-config:companion-v2.json");
    expect(input("runtime-config-enabled").checked).toBe(true);
    expect(input("runtime-config-attempt").checked).toBe(true);
    expect(input("runtime-config-stream").checked).toBe(false);
    expect(screen.getByTestId("runtime-config-counter").textContent).toContain("estimate:utf-16-code-units-v1");
    expect(screen.getByTestId("runtime-config-counter").textContent).toContain("固定，只读");
    expect(screen.getByTestId("runtime-config-toolloop").textContent).toContain("true（已开启）");
    expect(screen.getByTestId("runtime-config-toolloop").textContent).toContain("对话工具循环（实验）");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(runtimeGets()).toHaveLength(1);
    expect(posts()).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runtimeGets()).toHaveLength(1);
  });

  it("RUI02: a missing companion-v2.json shows a default-off explanation with blank numeric fields and the default windowSource", async () => {
    env.get = () => okReply(makeSnap(
      { state: "missing", enabled: false, attempt: false, toolLoopEnabled: false },
      {
        inputWindowTokens: null, outputReserveTokens: null, safetyMarginTokens: null,
        toolSchemaReserveTokens: null, stream: false, windowSource: null,
      },
    ));
    renderSection();
    await loaded();
    expect(screen.getByTestId("runtime-config-state").textContent).toBe("未找到配置文件（默认关闭）");
    expect(screen.getByTestId("runtime-config-missing").textContent).toContain("不会创建或改动任何文件");
    expect(input("runtime-config-input-window").value).toBe("");
    expect(input("runtime-config-output-reserve").value).toBe("");
    expect(input("runtime-config-window-source").value).toBe("owner-config:companion-v2.json");
    expect(input("runtime-config-enabled").checked).toBe(false);
    expect(screen.getByTestId("runtime-config-save")).toBeTruthy();
    expect(screen.getByTestId("runtime-config-counter").textContent).toContain("固定，只读");
  });

  it("RUI03: an invalid snapshot is not editable — fixed unavailable text with only the content-free code, no inputs/save button", async () => {
    env.get = () => okReply(makeSnap({ state: "invalid", editable: false, code: "reserves_exhaust_window", enabled: false }));
    renderSection();
    await loaded();
    expect(screen.getByTestId("runtime-config-state").textContent).toBe("配置无效");
    const unavailable = screen.getByTestId("runtime-config-unavailable");
    expect(unavailable.textContent).toContain("reserves_exhaust_window");
    expect(unavailable.textContent).toContain("fail-closed");
    expect(screen.queryByTestId("runtime-config-save")).toBeNull();
    expect(screen.queryByTestId("runtime-config-enabled")).toBeNull();
    expect(screen.getByRole("button", { name: "重新读取运行配置" })).toBeTruthy();
  });

  it("RUI04: a disabled document is prefilled with its readable values and shows the disabled explanation", async () => {
    env.get = () => okReply(makeSnap(
      { state: "disabled", enabled: false, attempt: true, toolLoopEnabled: false },
      { inputWindowTokens: 3000, outputReserveTokens: 400, safetyMarginTokens: 50, toolSchemaReserveTokens: 100, windowSource: "legacy:window" },
    ));
    renderSection();
    await loaded();
    expect(screen.getByTestId("runtime-config-state").textContent).toBe("已关闭");
    expect(screen.getByTestId("runtime-config-disabled").textContent).toContain("enabled 不是 true");
    expect(input("runtime-config-input-window").value).toBe("3000");
    expect(input("runtime-config-attempt").checked).toBe(true);
    expect(input("runtime-config-enabled").checked).toBe(false);
    expect(input("runtime-config-window-source").value).toBe("legacy:window");
  });

  it("RUI05: reloadRequired from GET shows the restart/reload notice", async () => {
    env.get = () => okReply(makeSnap({ reloadRequired: true }));
    renderSection();
    await screen.findByTestId("runtime-config-reload");
    expect(screen.getByTestId("runtime-config-reload").textContent).toContain("重启或重新加载 SuperFish 宿主后生效");
  });
});

describe("SuperFish 运行配置区 — 二次确认与保存", () => {
  it("RUI06: editing a value then clicking save opens a local confirmation with the pending summary — no POST; cancel closes it", async () => {
    env.get = () => okReply(makeSnap({ state: "disabled", enabled: false, attempt: false, toolLoopEnabled: false }));
    renderSection();
    await loaded();
    setValue("runtime-config-input-window", "8192");
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    const group = screen.getByRole("group", { name: "确认保存 SuperFish 运行配置" });
    expect(group.textContent).toContain(RUNTIME_CONFIG_CONFIRM_TEXT);
    expect(screen.getByTestId("runtime-config-confirm-summary").textContent).toContain("inputWindowTokens=8192");
    expect(posts()).toHaveLength(0);
    fireEvent.click(within(group).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("group", { name: "确认保存 SuperFish 运行配置" })).toBeNull();
    expect(posts()).toHaveLength(0);
    expect(screen.getByTestId("runtime-config-state").textContent).toBe("已关闭");
  });

  it("RUI07: confirming sends one POST with the complete edited context + confirm:true and shows saved notice + reload note", async () => {
    env.post = (body) => okReply(makeSnap(
      { reloadRequired: true, enabled: true, attempt: true, toolLoopEnabled: true },
      { inputWindowTokens: 8192, stream: true, windowSource: "ui:confirmed-window" },
    ));
    const dialog = await renderCenter();
    await loaded();
    setValue("runtime-config-input-window", "8192");
    fireEvent.click(input("runtime-config-stream"));
    setValue("runtime-config-window-source", "  ui:confirmed-window  ");
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    fireEvent.click(within(dialog).getByRole("button", { name: "确认保存运行配置" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toEqual({
      enabled: true,
      attempt: true,
      context: {
        inputWindowTokens: 8192,
        outputReserveTokens: 512,
        safetyMarginTokens: 128,
        toolSchemaReserveTokens: 256,
        stream: true,
        windowSource: "ui:confirmed-window",
      },
      confirm: true,
    });
    const card = await findFloatingCard("SuperFish 运行配置已保存", "ok");
    expect(card.querySelector('[role="status"]')?.textContent).toContain("已保存");
    assertDialogCardReachable(dialog, card);
    expect(document.querySelector('[data-testid="runtime-config-notice"]')).toBeNull();
    expect(screen.getByTestId("runtime-config-reload").textContent).toContain("重新加载 SuperFish 宿主后生效");
    expect(input("runtime-config-input-window").value).toBe("8192");
    expect(screen.getByTestId("runtime-config-state").textContent).toBe("已启用");
    expect(posts()).toHaveLength(1);
  });

  it("RUI08: enabling a disabled config shows the enable-specific confirmation naming Companion V2, then POSTs enabled:true + confirm:true", async () => {
    env.get = () => okReply(makeSnap({ state: "disabled", enabled: false, attempt: false, toolLoopEnabled: false }));
    env.post = () => okReply(makeSnap({ enabled: true, reloadRequired: true }));
    const dialog = await renderCenter();
    await loaded();
    fireEvent.click(input("runtime-config-enabled"));
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    const group = within(dialog).getByRole("group", { name: "确认保存 SuperFish 运行配置" });
    expect(group.textContent).toContain(RUNTIME_CONFIG_ENABLE_CONFIRM_TEXT);
    expect(group.textContent).toContain("启用 Companion V2");
    expect(posts()).toHaveLength(0);
    fireEvent.click(within(group).getByRole("button", { name: "确认保存运行配置" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).toMatchObject({ enabled: true, confirm: true, attempt: false });
    await waitFor(() => expect(screen.getByTestId("runtime-config-state").textContent).toBe("已启用"));
    const card = await findFloatingCard("SuperFish 运行配置已保存", "ok");
    expect(card.textContent).toContain("重新加载 SuperFish 宿主后生效");
    expect(card.querySelector('[role="status"]')).toBeTruthy();
    assertDialogCardReachable(dialog, card);
    expect(document.querySelector('[data-testid="runtime-config-notice"]')).toBeNull();
    expect(screen.getByTestId("runtime-config-reload").textContent).toContain("重新加载 SuperFish 宿主后生效");
  });

  it("RUI09: a failed POST shows fixed safe error copy (never the raw server message) and keeps the saved state", async () => {
    env.post = () => failReply(409, "RUNTIME_CONFIG_UNAVAILABLE", "<script>window.__runtimePwned=1</script>");
    const dialog = await renderCenter();
    await loaded();
    setValue("runtime-config-output-reserve", "256");
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    fireEvent.click(within(dialog).getByRole("button", { name: "确认保存运行配置" }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const card = await findFloatingCard("fail-closed", "danger");
      expect(card.querySelector('[role="alert"]')?.textContent).toContain("fail-closed");
      expect(card.textContent).not.toContain("__runtimePwned");
      expect(card.textContent).not.toContain("raw-provider-error-secret");
      expect(card.querySelector("script")).toBeNull();
      assertDialogCardReachable(dialog, card);
      expect(screen.queryByTestId("runtime-config-error")).toBeNull();
      expect(screen.getByTestId("runtime-config-state").textContent).toBe("已启用");
      expect(input("runtime-config-output-reserve").value).toBe("256");
      await act(async () => { await vi.advanceTimersByTimeAsync(12_100); });
      expect(card.isConnected).toBe(true);
      expect(posts()).toHaveLength(1);
      const closeBtn = within(card).getByRole("button", { name: "关闭提示" }) as HTMLButtonElement;
      assertDialogControlReachable(dialog, closeBtn);
      fireEvent.click(closeBtn);
      expect(card.isConnected).toBe(false);
      expect(posts()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("RUI10: double-clicking the confirm button while busy sends at most one POST", async () => {
    let release: ((value: FakeResult) => void) | null = null;
    env.post = () => new Promise<FakeResult>((resolve) => { release = resolve; });
    const dialog = await renderCenter();
    await loaded();
    setValue("runtime-config-output-reserve", "256");
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    const confirm = within(dialog).getByRole("button", { name: "确认保存运行配置" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(release).not.toBeNull());
    expect(posts()).toHaveLength(1);
    expect(document.querySelector('.sf-feedback[data-tone="ok"]')).toBeNull();
    release!(okReply(makeSnap({ enabled: true, reloadRequired: true })));
    const card = await findFloatingCard("SuperFish 运行配置已保存", "ok");
    expect(card.querySelector('[role="status"]')?.textContent).toContain("已保存");
    assertDialogCardReachable(dialog, card);
    expect(posts()).toHaveLength(1);
  });

  it("RUI11: client-side validation blocks save with a fixed message — non-integer, below min, reserves exhausted, stream without attempt, empty windowSource", async () => {
    renderSection();
    await loaded();
    for (const bad of ["abc", "511"]) {
      setValue("runtime-config-input-window", bad);
      fireEvent.click(screen.getByTestId("runtime-config-save"));
      expect(screen.getByTestId("runtime-config-error").textContent).toContain("不小于 512");
      expect(screen.queryByRole("group", { name: "确认保存 SuperFish 运行配置" })).toBeNull();
      expect(posts()).toHaveLength(0);
    }
    // Reset window, then exercise zero output reserve.
    setValue("runtime-config-input-window", "4096");
    setValue("runtime-config-output-reserve", "0");
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    expect(screen.getByTestId("runtime-config-error").textContent).toContain("不小于 1");
    expect(posts()).toHaveLength(0);
    // Reserves exhaust: 800 - 512 - 128 - 256 <= 0.
    setValue("runtime-config-output-reserve", "512");
    setValue("runtime-config-input-window", "800");
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    expect(screen.getByTestId("runtime-config-error").textContent).toContain("至少保留 1 token");
    expect(posts()).toHaveLength(0);
    // stream requires attempt.
    setValue("runtime-config-input-window", "4096");
    fireEvent.click(input("runtime-config-attempt")); // attempt: true -> false
    fireEvent.click(input("runtime-config-stream")); // stream true
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    expect(screen.getByTestId("runtime-config-error").textContent).toContain("attempt");
    expect(posts()).toHaveLength(0);
    // windowSource empty.
    fireEvent.click(input("runtime-config-stream")); // back to false
    setValue("runtime-config-window-source", "   ");
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    expect(screen.getByTestId("runtime-config-error").textContent).toContain("windowSource");
    expect(posts()).toHaveLength(0);
    expect(screen.queryByRole("group", { name: "确认保存 SuperFish 运行配置" })).toBeNull();
  });

  it("RUI12: a GET failure shows a safe error and the retry button re-GETs the snapshot", async () => {
    let attempts = 0;
    env.get = () => {
      attempts += 1;
      return attempts === 1 ? failReply(500, "RUNTIME_CONFIG_WRITE_FAILED") : okReply(DEFAULT_SNAPSHOT);
    };
    const dialog = await renderCenter();
    const card = await findFloatingCard("运行配置没有保存", "danger");
    expect(card.getAttribute("data-tone")).toBe("danger");
    expect(card.querySelector('[role="alert"]')?.textContent).toContain("运行配置没有保存");
    assertDialogCardReachable(dialog, card);
    expect(screen.queryByTestId("runtime-config-error")).toBeNull();
    expect(runtimeGets()).toHaveLength(1);
    const retryBtn = within(dialog).getByRole("button", { name: "重试读取运行配置" }) as HTMLButtonElement;
    assertDialogControlReachable(dialog, retryBtn);
    fireEvent.click(retryBtn);
    await waitFor(() => expect(screen.getByTestId("runtime-config-state").textContent).toBe("已启用"));
    expect(runtimeGets()).toHaveLength(2);
    await waitFor(() => expect(document.querySelectorAll('.sf-feedback[data-tone="danger"]')).toHaveLength(0));
    expect(screen.queryByTestId("runtime-config-error")).toBeNull();
  });

  it("RUI13: editing the form after opening the confirmation closes it so stale pending values are never sent", async () => {
    renderSection();
    await loaded();
    setValue("runtime-config-input-window", "8192");
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    expect(screen.getByRole("group", { name: "确认保存 SuperFish 运行配置" })).toBeTruthy();
    setValue("runtime-config-input-window", "9216");
    expect(screen.queryByRole("group", { name: "确认保存 SuperFish 运行配置" })).toBeNull();
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    expect(screen.getByTestId("runtime-config-confirm-summary").textContent).toContain("inputWindowTokens=9216");
    expect(posts()).toHaveLength(0);
  });

  it("RUI14: hostile extra snapshot fields are never rendered and a hostile invalid code is escaped as text", async () => {
    env.get = () => okReply({
      ...makeSnap({ state: "invalid", editable: false, enabled: false, code: "invalid_tool_loop<img src=x onerror=window.__runtimePwned=2>" }),
      token: "sk-secret-runtime",
      extra: "never-render-this",
    });
    const { container } = renderSection();
    await loaded();
    expect(screen.getByTestId("runtime-config-unavailable").textContent).toContain("invalid_tool_loop");
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).not.toContain("sk-secret-runtime");
    expect(container.textContent).not.toContain("never-render-this");
    expect((window as unknown as Record<string, unknown>).__runtimePwned).toBeUndefined();
  });
});

describe("SuperFish 运行配置区 — CapabilityCenter 集成与工具循环共存", () => {
  it("RUI15: CapabilityCenter mounts the runtime section above the tool-loop section; both GET once and no POST happens", async () => {
    render(createElement(CapabilityCenter, { onClose: () => {} }));
    const dialog = await screen.findByRole("dialog", { name: "工具能力" });
    const runtime = await within(dialog).findByTestId("runtime-config-section");
    expect(within(runtime).getByText(RUNTIME_CONFIG_TITLE)).toBeTruthy();
    await waitFor(() => expect(within(runtime).getByTestId("runtime-config-state").textContent).toBe("已启用"));
    const loop = await within(dialog).findByTestId("tool-loop-config-section");
    expect(loop).toBeTruthy();
    expect(runtimeGets()).toHaveLength(1);
    expect(toolLoopGets()).toHaveLength(1);
    expect(posts()).toHaveLength(0);
    const position = runtime.compareDocumentPosition(loop);
    expect(position & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("RUI16: after a runtime-config save the tool-loop section re-reads its snapshot (it may have become editable)", async () => {
    env.get = () => okReply(makeSnap({ state: "disabled", enabled: false, attempt: false, toolLoopEnabled: false }));
    env.post = () => okReply(makeSnap({ enabled: true, reloadRequired: true }));
    render(createElement(CapabilityCenter, { onClose: () => {} }));
    const dialog = await screen.findByRole("dialog", { name: "工具能力" });
    await within(dialog).findByTestId("runtime-config-section");
    await waitFor(() => expect(within(dialog).getByTestId("runtime-config-state").textContent).toBe("已关闭"));
    await waitFor(() => expect(toolLoopGets()).toHaveLength(1));
    fireEvent.click(input("runtime-config-enabled"));
    fireEvent.click(screen.getByTestId("runtime-config-save"));
    fireEvent.click(screen.getByRole("button", { name: "确认保存运行配置" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    await waitFor(() => expect(toolLoopGets()).toHaveLength(2));
    expect(runtimeGets()).toHaveLength(1);
  });

  it("RUI17: the existing tool-loop switch still works independently in the center (its own confirm + POST)", async () => {
    env.toolLoopPost = (body) => okReply(
      body && (body as { enabled?: boolean }).enabled === true
        ? { ...TOOL_LOOP_SNAPSHOT, enabled: true }
        : TOOL_LOOP_SNAPSHOT,
    );
    render(createElement(CapabilityCenter, { onClose: () => {} }));
    const dialog = await screen.findByRole("dialog", { name: "工具能力" });
    const loop = await within(dialog).findByTestId("tool-loop-config-section");
    await waitFor(() => expect(within(loop).getByTestId("tool-loop-config-state").textContent).toBe("已关闭（默认）"));
    fireEvent.click(within(loop).getByRole("switch", { name: "对话工具循环（实验）开关" }));
    fireEvent.click(within(loop).getByRole("button", { name: /确认开启/ }));
    await waitFor(() => expect(within(loop).getByTestId("tool-loop-config-state").textContent).toBe("已开启"));
    expect(posts()).toHaveLength(0); // runtime-config route untouched
    const loopPosts = env.calls.filter((call) => call.method === "POST" && new URL(call.url, "http://x").pathname === TOOL_LOOP_PATH);
    expect(loopPosts).toHaveLength(1);
    expect(loopPosts[0]!.body).toEqual({ enabled: true, confirm: true });
  });

  it("RUI18: parseRuntimeConfigForm mirrors the host ranges and normalizes the windowSource label", () => {
    const form = runtimeConfigFormFromSnapshot(DEFAULT_SNAPSHOT);
    const ok = parseRuntimeConfigForm({ ...form, windowSource: "  label  " }, DEFAULT_SNAPSHOT.limits);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.context.windowSource).toBe("label");
    expect(parseRuntimeConfigForm({ ...form, inputWindowTokens: "512", outputReserveTokens: "512" }, DEFAULT_SNAPSHOT.limits).ok)
      .toBe(false);
    expect(parseRuntimeConfigForm({ ...form, stream: true, attempt: false }, DEFAULT_SNAPSHOT.limits).ok).toBe(false);
    expect(parseRuntimeConfigForm({ ...form, windowSource: "x".repeat(257) }, DEFAULT_SNAPSHOT.limits).ok).toBe(false);
  });
});
