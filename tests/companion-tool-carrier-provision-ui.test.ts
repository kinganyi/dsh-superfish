// @vitest-environment jsdom
/**
 * 「工具能力」页「工具载体（只读）」区 (jsdom): mounts the real section / CapabilityCenter
 * and fakes only globalThis.fetch so the real client, URLs and JSON bodies are exercised.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ToolCarrierProvisionSection,
  TOOL_CARRIER_PROVISION_TITLE,
  TOOL_CARRIER_PROVISION_CONFIRM_TEXT,
  toolCarrierProvisionErrorText,
} from "../src/client/companion/ToolCarrierProvisionSection.tsx";
import { CapabilityCenter } from "../src/client/companion/CapabilityCenter.tsx";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import type {
  ToolCarrierProvisionConfirmDto,
  ToolCarrierProvisionPreviewDto,
} from "../src/client/companion/tool-capabilities-client.ts";

const CAP_PATH = "/superfish/api/companion/tool-capabilities";
const PROVISION_PATH = "/superfish/api/companion/tool-carrier/provision";
const RUNTIME_CONFIG_PATH = `${CAP_PATH}/runtime-config`;
const TOOL_LOOP_PATH = `${CAP_PATH}/tool-loop-config`;
const META = { ts: "2026-12-23T00:00:00.000Z", durationMs: 1 } as const;

interface FakeResult { readonly status: number; readonly body: unknown; }
interface CapturedRequest { readonly url: string; readonly method: string; readonly body: unknown; }

function okReply(data: unknown): FakeResult {
  return { status: 200, body: { ok: true, data, error: null, meta: META } };
}
function failReply(status: number, code: string, message = "raw-provider-error-secret"): FakeResult {
  return { status, body: { ok: false, data: null, error: { code, message }, meta: META } };
}

const PRESET = { tools: ["system.health", "project.summary"], scopes: ["system:read", "project:read"] };
const CARRIER = { botId: "bot_carrier_ui_1", name: "工具载体", kind: "tool_carrier" as const, status: "active" };

const ABSENT_PREVIEW: ToolCarrierProvisionPreviewDto = {
  state: "absent", canProvision: true, reason: null, carrier: null,
  preset: PRESET, presetGrantActive: false,
  gray: { enabled: false, state: "disabled", reasons: [] },
  configError: null,
  confirm: { field: "confirm", value: true },
};
const PROVISIONED_PREVIEW: ToolCarrierProvisionPreviewDto = {
  ...ABSENT_PREVIEW, state: "provisioned", canProvision: false, reason: "ALREADY_PROVISIONED",
  carrier: CARRIER, presetGrantActive: true,
};
const CONFIRM_CREATED: ToolCarrierProvisionConfirmDto = {
  created: true, granted: true, alreadyProvisioned: false, carrier: CARRIER,
  grant: { grantId: "tg_fixture_1", version: 1, expiresAt: 1798761600000, tools: PRESET.tools, scopes: PRESET.scopes },
  preset: PRESET, auditId: "aud_fixture_1",
};
const CONFIRM_ALREADY: ToolCarrierProvisionConfirmDto = {
  created: false, granted: false, alreadyProvisioned: true, carrier: CARRIER,
  grant: null, preset: PRESET, auditId: null,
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
const TOOL_LOOP_SNAPSHOT = { enabled: false, editable: true, companionV2: "enabled", code: null, reloadRequired: false };
const LIMITS = {
  maxScopes: 32, scopeMaxChars: 128, maxCallsPerWindow: 1000, windowSecondsMax: 86400,
  noteMaxChars: 500, pageDefaultLimit: 20, pageMaxLimit: 50,
};

const env = {
  calls: [] as CapturedRequest[],
  preview: (() => okReply(ABSENT_PREVIEW)) as () => FakeResult | Promise<FakeResult>,
  confirm: ((_body: unknown) => failReply(500, "UNEXPECTED_TOOL_CARRIER_PROVISION")) as
    (body: unknown) => FakeResult | Promise<FakeResult>,
};

function installFetch(): void {
  env.calls = [];
  env.preview = () => okReply(ABSENT_PREVIEW);
  env.confirm = () => failReply(500, "UNEXPECTED_TOOL_CARRIER_PROVISION");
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
    if (parsed.pathname === PROVISION_PATH && method === "GET") {
      result = await env.preview();
    } else if (parsed.pathname === PROVISION_PATH && method === "POST") {
      result = await env.confirm(parsedBody);
    } else if (parsed.pathname === RUNTIME_CONFIG_PATH && method === "GET") {
      result = okReply(RUNTIME_CONFIG_SNAPSHOT);
    } else if (parsed.pathname === TOOL_LOOP_PATH && method === "GET") {
      result = okReply(TOOL_LOOP_SNAPSHOT);
    } else if (parsed.pathname === CAP_PATH && method === "GET") {
      result = okReply({ capabilities: [], limits: LIMITS });
    } else if (parsed.pathname === `${CAP_PATH}/owner/requests` && method === "GET") {
      result = okReply({ pendingCount: 0, items: [] });
    } else {
      result = failReply(404, "TEST_UNHANDLED", "unexpected fetch " + url);
    }
    const text = JSON.stringify(result.body);
    return { ok: result.status >= 200 && result.status < 300, status: result.status, text: async () => text } as unknown as Response;
  });
  vi.stubGlobal("fetch", fake);
}

// Production mounts the section under a root FeedbackLayer (src/client/index.tsx:240) and
// SfDialog supplies its own layer inside dialogs (SfDialog.tsx:539). FeedbackCard only portals
// its alert/status card into an existing layer host (Feedback.tsx:147), so wrap the bare
// section in the real layer — no fake layer, no Feedback mock; TCPUI15 gets the dialog layer.
function renderSection() {
  return render(createElement(FeedbackLayer, null, createElement(ToolCarrierProvisionSection)));
}
function provisionGets(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "GET" && new URL(call.url, "http://x").pathname === PROVISION_PATH);
}
function posts(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "POST");
}
async function waitForAbsentState(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId("tool-carrier-provision-state").textContent).toContain("未创建（absent）"));
}

beforeEach(() => {
  installFetch();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
  delete (window as unknown as Record<string, unknown>).__carrierPwned;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("工具载体（只读）区 — preview", () => {
  it("TCPUI01: absent preview shows 未创建 / 是否已存在 否 / 可创建 是, loads once with no POST and never polls", async () => {
    renderSection();
    await waitForAbsentState();
    expect(screen.getByText(TOOL_CARRIER_PROVISION_TITLE)).toBeTruthy();
    expect(screen.getByTestId("tool-carrier-provision-exists").textContent).toBe("否");
    expect(screen.getByTestId("tool-carrier-provision-can-provision").textContent).toBe("是");
    expect(screen.getByTestId("tool-carrier-provision-grant-active").textContent).toBe("未生效");
    expect(screen.getByTestId("tool-carrier-provision-preset-tools").textContent).toContain("system.health");
    expect(screen.getByTestId("tool-carrier-provision-preset-scopes").textContent).toContain("system:read");
    expect(screen.getByRole("button", { name: "创建只读工具载体" })).toBeTruthy();
    expect(screen.queryByTestId("tool-carrier-provision-carrier")).toBeNull();
    expect(provisionGets()).toHaveLength(1);
    expect(posts()).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(provisionGets()).toHaveLength(1);
    expect(posts()).toHaveLength(0);
  });

  it("TCPUI02: provisioned preview shows 已存在 + carrier id + preset grant active and offers no create button", async () => {
    env.preview = () => okReply(PROVISIONED_PREVIEW);
    renderSection();
    await waitFor(() => expect(screen.getByTestId("tool-carrier-provision-state").textContent).toContain("已存在（provisioned）"));
    expect(screen.getByTestId("tool-carrier-provision-exists").textContent).toBe("是");
    expect(screen.getByTestId("tool-carrier-provision-can-provision").textContent).toBe("否");
    expect(screen.getByTestId("tool-carrier-provision-grant-active").textContent).toBe("已生效");
    expect(screen.getByTestId("tool-carrier-provision-carrier").textContent).toContain("bot_carrier_ui_1");
    expect(screen.queryByRole("button", { name: "创建只读工具载体" })).toBeNull();
  });

  it("TCPUI03: cannot-provide preview (GRAY_GATE_BLOCKED) shows the fixed reason and no create button", async () => {
    env.preview = () => okReply({
      ...ABSENT_PREVIEW, canProvision: false, reason: "GRAY_GATE_BLOCKED",
      gray: { enabled: true, state: "observing", reasons: ["OBSERVATION_WINDOW_TOO_SHORT"] },
    });
    renderSection();
    await waitForAbsentState();
    expect(screen.getByTestId("tool-carrier-provision-can-provision").textContent).toBe("否");
    expect(screen.getByTestId("tool-carrier-provision-reason").textContent).toContain("灰度门未通过");
    expect(screen.queryByRole("button", { name: "创建只读工具载体" })).toBeNull();
  });

  it("TCPUI04: the gray gate state from preview is displayed with its state label and reasons", async () => {
    env.preview = () => okReply({
      ...ABSENT_PREVIEW, canProvision: false, reason: "GRAY_GATE_BLOCKED",
      gray: { enabled: true, state: "observing", reasons: ["OBSERVATION_WINDOW_TOO_SHORT", "SUCCESS_COUNT_TOO_LOW"] },
    });
    renderSection();
    await waitForAbsentState();
    const gray = screen.getByTestId("tool-carrier-provision-gray").textContent ?? "";
    expect(gray).toContain("灰度门：已启用");
    expect(gray).toContain("观察中");
    expect(gray).toContain("OBSERVATION_WINDOW_TOO_SHORT");
    expect(gray).toContain("SUCCESS_COUNT_TOO_LOW");
  });

  it("TCPUI05: a config-invalid preview shows the config error code and paused gray gate without a create button", async () => {
    env.preview = () => okReply({
      ...ABSENT_PREVIEW, canProvision: false, reason: "CONFIG_INVALID",
      configError: "TOOL_CARRIER_PROVISION_CONFIG_INVALID",
      gray: { enabled: true, state: "paused", reasons: ["CONFIG_INVALID"] },
    });
    renderSection();
    await waitForAbsentState();
    expect(screen.getByTestId("tool-carrier-provision-config-error").textContent).toContain("TOOL_CARRIER_PROVISION_CONFIG_INVALID");
    expect(screen.getByTestId("tool-carrier-provision-gray").textContent).toContain("已暂停");
    expect(screen.getByTestId("tool-carrier-provision-reason").textContent).toContain("配置无效");
    expect(screen.queryByRole("button", { name: "创建只读工具载体" })).toBeNull();
  });
});

describe("工具载体（只读）区 — local second confirmation and confirm", () => {
  it("TCPUI06: clicking 创建只读工具载体 opens a local confirmation naming tool_carrier BOT + 预设只读授权 24 小时 — no POST yet", async () => {
    renderSection();
    await waitForAbsentState();
    fireEvent.click(screen.getByRole("button", { name: "创建只读工具载体" }));
    const group = screen.getByRole("group", { name: "确认创建只读工具载体" });
    expect(group.textContent).toContain(TOOL_CARRIER_PROVISION_CONFIRM_TEXT);
    expect(group.textContent).toContain("tool_carrier BOT");
    expect(group.textContent).toContain("预设只读授权");
    expect(group.textContent).toContain("24 小时");
    expect(posts()).toHaveLength(0);
    expect(screen.getByTestId("tool-carrier-provision-state").textContent).toContain("未创建（absent）");
  });

  it("TCPUI07: cancelling the local confirmation closes it without any POST", async () => {
    renderSection();
    await waitForAbsentState();
    fireEvent.click(screen.getByRole("button", { name: "创建只读工具载体" }));
    fireEvent.click(screen.getByRole("button", { name: "取消创建只读工具载体" }));
    expect(screen.queryByRole("group", { name: "确认创建只读工具载体" })).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it("TCPUI08: confirming sends exactly one POST whose body is strictly {confirm:true} and shows carrier id + 已创建", async () => {
    env.confirm = () => okReply(CONFIRM_CREATED);
    renderSection();
    await waitForAbsentState();
    fireEvent.click(screen.getByRole("button", { name: "创建只读工具载体" }));
    fireEvent.click(screen.getByRole("button", { name: "确认创建只读工具载体" }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(new URL(posts()[0]!.url, "http://x").pathname).toBe(PROVISION_PATH);
    expect(posts()[0]!.body).toEqual({ confirm: true });
    expect(Object.keys(posts()[0]!.body as Record<string, unknown>)).toEqual(["confirm"]);
    await waitFor(() => expect(screen.getByTestId("tool-carrier-provision-result")).toBeTruthy());
    expect(screen.getByTestId("tool-carrier-provision-carrier-id").textContent).toContain("bot_carrier_ui_1");
    expect(screen.getByTestId("tool-carrier-provision-result").textContent).toContain("已创建");
    expect(screen.getByTestId("tool-carrier-provision-state").textContent).toContain("已存在（provisioned）");
    expect(screen.queryByRole("button", { name: "创建只读工具载体" })).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(provisionGets()).toHaveLength(1);
    expect(posts()).toHaveLength(1);
  });

  it("TCPUI09: an idempotent already-provisioned success shows carrier id and 未重复创建 (no new 已创建 claim)", async () => {
    env.confirm = () => okReply(CONFIRM_ALREADY);
    renderSection();
    await waitForAbsentState();
    fireEvent.click(screen.getByRole("button", { name: "创建只读工具载体" }));
    fireEvent.click(screen.getByRole("button", { name: "确认创建只读工具载体" }));
    await waitFor(() => expect(screen.getByTestId("tool-carrier-provision-result")).toBeTruthy());
    const result = screen.getByTestId("tool-carrier-provision-result").textContent ?? "";
    expect(result).toContain("bot_carrier_ui_1");
    expect(result).toContain("未重复创建");
    expect(result).not.toContain("只读工具载体已创建");
  });

  it("TCPUI10: a grant-only success shows 已授权 / 补齐预设只读授权 and the carrier id", async () => {
    env.confirm = () => okReply({ ...CONFIRM_ALREADY, granted: true, grant: CONFIRM_CREATED.grant });
    renderSection();
    await waitForAbsentState();
    fireEvent.click(screen.getByRole("button", { name: "创建只读工具载体" }));
    fireEvent.click(screen.getByRole("button", { name: "确认创建只读工具载体" }));
    await waitFor(() => expect(screen.getByTestId("tool-carrier-provision-result")).toBeTruthy());
    const result = screen.getByTestId("tool-carrier-provision-result").textContent ?? "";
    expect(result).toContain("已授权");
    expect(result).toContain("补齐预设只读授权");
    expect(result).toContain("bot_carrier_ui_1");
  });

  it("TCPUI11: a failed POST shows the fixed safe code copy, never the raw server text, and keeps state unchanged", async () => {
    env.confirm = () => failReply(409, "TOOL_CARRIER_PROVISION_GRAY_GATE_BLOCKED", "<script>window.__carrierPwned=1</script>");
    renderSection();
    await waitForAbsentState();
    fireEvent.click(screen.getByRole("button", { name: "创建只读工具载体" }));
    fireEvent.click(screen.getByRole("button", { name: "确认创建只读工具载体" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("灰度门未通过"));
    expect(screen.getByRole("alert").textContent).not.toContain("__carrierPwned");
    expect((window as unknown as Record<string, unknown>).__carrierPwned).toBeUndefined();
    expect(screen.getByTestId("tool-carrier-provision-state").textContent).toContain("未创建（absent）");
    expect(toolCarrierProvisionErrorText("SOME_UNKNOWN_CODE")).toBe("工具载体开通未完成，请稍后重试。");
  });

  it("TCPUI12: double-clicking the confirm button while busy sends at most one POST", async () => {
    let release!: (value: FakeResult) => void;
    env.confirm = () => new Promise<FakeResult>((resolve) => { release = resolve; });
    renderSection();
    await waitForAbsentState();
    fireEvent.click(screen.getByRole("button", { name: "创建只读工具载体" }));
    const confirm = screen.getByRole("button", { name: "确认创建只读工具载体" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()).toHaveLength(1);
    release(okReply(CONFIRM_CREATED));
    await waitFor(() => expect(screen.getByTestId("tool-carrier-provision-result")).toBeTruthy());
    expect(posts()).toHaveLength(1);
  });

  it("TCPUI13: a GET failure shows a safe error and a retry button re-GETs the preview", async () => {
    let attempts = 0;
    env.preview = () => {
      attempts += 1;
      return attempts === 1 ? failReply(500, "TOOL_CARRIER_PROVISION_UNAVAILABLE") : okReply(ABSENT_PREVIEW);
    };
    renderSection();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("工具载体开通服务暂不可用"));
    fireEvent.click(screen.getByRole("button", { name: "重试读取工具载体状态" }));
    await waitForAbsentState();
    expect(provisionGets()).toHaveLength(2);
    expect(posts()).toHaveLength(0);
  });

  it("TCPUI14: hostile extra preview fields are never rendered and hostile text is escaped", async () => {
    const hostile = "<img src=x onerror=\"window.__carrierPwned=1\">";
    env.preview = () => okReply({
      ...PROVISIONED_PREVIEW,
      carrier: { ...CARRIER, name: hostile },
      token: "sk-secret-carrier-token",
      note: hostile,
    });
    const { container } = renderSection();
    await waitFor(() => expect(screen.getByTestId("tool-carrier-provision-state").textContent).toContain("已存在"));
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).not.toContain("sk-secret-carrier-token");
    expect((window as unknown as Record<string, unknown>).__carrierPwned).toBeUndefined();
  });

  it("TCPUI15: CapabilityCenter mounts the 工具载体（只读） section inside the 工具能力 dialog and calls the preview GET once", async () => {
    render(createElement(CapabilityCenter, { onClose: () => {} }));
    const dialog = await screen.findByRole("dialog", { name: "工具能力" });
    const section = await within(dialog).findByTestId("tool-carrier-provision-section");
    expect(within(section).getByText(TOOL_CARRIER_PROVISION_TITLE)).toBeTruthy();
    await waitFor(() => expect(within(section).getByTestId("tool-carrier-provision-state").textContent).toContain("未创建（absent）"));
    expect(provisionGets()).toHaveLength(1);
    expect(posts()).toHaveLength(0);
  });

  it("TCPUI16: after a successful confirm there is no automatic retry or polling (still one GET, one POST)", async () => {
    env.confirm = () => okReply(CONFIRM_CREATED);
    renderSection();
    await waitForAbsentState();
    fireEvent.click(screen.getByRole("button", { name: "创建只读工具载体" }));
    fireEvent.click(screen.getByRole("button", { name: "确认创建只读工具载体" }));
    await waitFor(() => expect(screen.getByTestId("tool-carrier-provision-result")).toBeTruthy());
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(provisionGets()).toHaveLength(1);
    expect(posts()).toHaveLength(1);
  });
});
