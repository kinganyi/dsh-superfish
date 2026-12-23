// @vitest-environment jsdom
/**
 * Phase II P3 owner "工具能力" center (jsdom): mounts the real CapabilityCenter / Home and only
 * fakes the HTTP boundary (`globalThis.fetch`) so the real fetchSuperfish client, URLs and JSON
 * payloads are exercised. Fixtures are synthetic; no real tool is registered, called or executed.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HomeSnapshot } from "../src/domain/home.ts";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { Home } from "../src/client/companion/Home.tsx";
import {
  CAPABILITY_EMPTY_TEXT,
  CAPABILITY_DIALOG_NOTICE,
  CAPABILITY_HIGH_RISK_TEST_NOTE,
  CAPABILITY_READONLY_CONFIRM_TEXT,
  CapabilityCenter,
  capabilityReadonlyErrorText,
  capabilityReadonlyTestEligible,
  parseCapabilityScopes,
  pickSafeReadonlyOutput,
} from "../src/client/companion/CapabilityCenter.tsx";
import { toolCapabilitiesStyles } from "../src/client/companion/tool-capabilities-styles.ts";
import type {
  ToolCapabilitiesLimitsDto,
  ToolCapabilitiesSnapshotDto,
  ToolCapabilityAuditDto,
  ToolCapabilityHistoryPageDto,
  ToolCapabilityOwnerConfigDto,
  ToolCapabilityDto,
} from "../src/client/companion/tool-capabilities-client.ts";

const CAP_PATH = "/superfish/api/companion/tool-capabilities";
const CONFIGURE_PATH = `${CAP_PATH}/owner/configure`;
const INVOKE_PATH = `${CAP_PATH}/owner/invoke-readonly`;
const HISTORY_PATH = `${CAP_PATH}/history`;
const AUDIT_PATH = `${CAP_PATH}/audit`;
const GRANT_REQUESTS_PATH = `${CAP_PATH}/owner/requests`;
const TOOL_LOOP_CONFIG_PATH = `${CAP_PATH}/tool-loop-config`;
const RUNTIME_CONFIG_PATH = `${CAP_PATH}/runtime-config`;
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
const TOOL_CARRIER_PROVISION_PATH = "/superfish/api/companion/tool-carrier/provision";
const TOOL_CARRIER_PREVIEW_SNAPSHOT = {
  state: "absent", canProvision: true, reason: null, carrier: null,
  preset: { tools: ["system.health", "project.summary"], scopes: ["system:read", "project:read"] },
  presetGrantActive: false,
  gray: { enabled: false, state: "disabled", reasons: [] },
  configError: null,
  confirm: { field: "confirm", value: true },
};
const META = { ts: "2026-12-21T00:00:02.000Z", durationMs: 1 } as const;

const LIMITS: ToolCapabilitiesLimitsDto = {
  maxScopes: 32, scopeMaxChars: 128, maxCallsPerWindow: 1000, windowSecondsMax: 86400,
  noteMaxChars: 500, pageDefaultLimit: 20, pageMaxLimit: 50,
};

function makeOwnerConfig(overrides: Partial<ToolCapabilityOwnerConfigDto> = {}): ToolCapabilityOwnerConfigDto {
  return {
    capabilityId: "cp_readnotes", configVersion: 2, enabled: true, allowAuto: false,
    allowedScopes: ["notes:read"], budget: { maxCallsPerWindow: 5, windowSeconds: 60 },
    expiresAt: "2030-01-01T00:00:00.000Z", note: "既有备注",
    configuredAt: "2026-12-21T01:00:00.000Z", updatedAt: "2026-12-21T01:00:00.000Z", configuredBy: "owner",
    ...overrides,
  };
}

const READ_CAP: ToolCapabilityDto = {
  id: "cp_readnotes", stableKey: "fixture.read:list_notes", displayName: "只读笔记",
  description: "读取示例笔记。\n第二行描述。", source: "plugin", sourceRef: "fixture://read",
  riskClass: "read", effectKind: "none_read", idempotent: true, productionReady: true,
  manifestEnabled: true, riskFloor: "auto_allowed_candidate",
  registeredAt: "2026-12-21T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z",
  ownerConfig: makeOwnerConfig(),
};

const WRITE_CAP: ToolCapabilityDto = {
  id: "cp_writenote", stableKey: "fixture.write:update_note", displayName: "写入笔记",
  description: "改写示例笔记。", source: "mcp", sourceRef: "fixture://write",
  riskClass: "write", effectKind: "local_write", idempotent: false, productionReady: false,
  manifestEnabled: true, riskFloor: "owner_confirm",
  registeredAt: "2026-12-21T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z",
  ownerConfig: null,
};

const EMPTY_SNAPSHOT: ToolCapabilitiesSnapshotDto = { capabilities: [], limits: LIMITS };

function snapshotWith(...capabilities: ToolCapabilityDto[]): ToolCapabilitiesSnapshotDto {
  return { capabilities, limits: LIMITS };
}

interface FakeResult { readonly status: number; readonly body: unknown; }
interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
}
type ConfigureHandler = (req: CapturedRequest, body: Record<string, unknown>) => FakeResult | Promise<FakeResult>;
type HistoryHandler = (req: CapturedRequest, query: URLSearchParams) => FakeResult | Promise<FakeResult>;
type AuditHandler = (req: CapturedRequest, query: URLSearchParams) => FakeResult | Promise<FakeResult>;
type InvokeHandler = (req: CapturedRequest, body: Record<string, unknown>) => FakeResult | Promise<FakeResult>;
type GrantRequestsHandler = (req: CapturedRequest, query: URLSearchParams) => FakeResult | Promise<FakeResult>;

function envelope(data: unknown): unknown {
  return { ok: true, data, error: null, meta: META };
}
function errorEnvelope(code: string, message: string): unknown {
  return { ok: false, data: null, error: { code, message }, meta: META };
}
function okReply(data: unknown): FakeResult {
  return { status: 200, body: envelope(data) };
}
function failReply(status: number, code: string, message = "raw-provider-error-secret"): FakeResult {
  return { status, body: errorEnvelope(code, message) };
}

function homeSnapshot(): HomeSnapshot {
  return {
    profile: {
      id: "sf_fixture_owner", createdAt: "2026-12-20T00:00:00.000Z", modelRef: "test/one", quiet: false, allowContext: true,
    },
    defaultRef: "test/one", hasRuntime: true, quietMode: false,
    recent: [{ id: "ct_fixture_tides", title: "潮汐观测计划", createdAt: "2026-12-21T07:00:00.000Z", updatedAt: "2026-12-21T08:00:00.000Z" }],
    upcoming: [], due: [], pendingProposals: [], projects: [], ready: null,
  };
}

const env = {
  calls: [] as CapturedRequest[],
  home: (() => homeSnapshot()) as () => HomeSnapshot,
  capabilities: (() => okReply(EMPTY_SNAPSHOT)) as () => FakeResult | Promise<FakeResult>,
  configure: ((_req, _body) => failReply(500, "UNEXPECTED_CONFIGURE")) as ConfigureHandler,
  invoke: ((_req, _body) => failReply(500, "UNEXPECTED_INVOKE")) as InvokeHandler,
  history: ((_req, query) => okReply({
    capabilityId: query.get("capabilityId") ?? "cp_readnotes",
    items: [], limit: Number(query.get("limit") ?? "10"), offset: Number(query.get("offset") ?? "0"), hasMore: false,
  })) as HistoryHandler,
  audit: ((_req, query) => okReply({
    capabilityId: null, items: [], limit: Number(query.get("limit") ?? "10"), offset: Number(query.get("offset") ?? "0"), hasMore: false,
  })) as AuditHandler,
  grantRequests: ((_req, _query) => okReply({ pendingCount: 0, items: [] })) as GrantRequestsHandler,
};

function installFetch(): void {
  env.calls = [];
  env.home = () => homeSnapshot();
  env.capabilities = () => okReply(EMPTY_SNAPSHOT);
  env.configure = () => failReply(500, "UNEXPECTED_CONFIGURE");
  env.invoke = () => failReply(500, "UNEXPECTED_INVOKE");
  env.history = (_req, query) => okReply({
    capabilityId: query.get("capabilityId") ?? "cp_readnotes",
    items: [], limit: Number(query.get("limit") ?? "10"), offset: Number(query.get("offset") ?? "0"), hasMore: false,
  });
  env.audit = (_req, query) => okReply({
    capabilityId: null, items: [], limit: Number(query.get("limit") ?? "10"), offset: Number(query.get("offset") ?? "0"), hasMore: false,
  });
  env.grantRequests = () => okReply({ pendingCount: 0, items: [] });
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
    }
    const record: CapturedRequest = {
      url, method, body: parsedBody,
      headers: init?.headers ? { ...(init.headers as Record<string, string>) } : {},
    };
    env.calls.push(record);
    const parsed = new URL(url, "http://127.0.0.1");
    let result: FakeResult;
    if (parsed.pathname === "/superfish/api/companion" && method === "GET") {
      result = okReply(env.home());
    } else if (parsed.pathname === "/superfish/api/companion/messages" && method === "GET") {
      result = okReply([
        { id: "cm_fixture_1", threadId: "ct_fixture_tides", role: "user", createdAt: "2026-12-21T07:59:00.000Z", text: "潮汐航标在哪里？" },
        { id: "cm_fixture_2", threadId: "ct_fixture_tides", role: "assistant", createdAt: "2026-12-21T08:00:00.000Z", text: "东岸的潮汐航标。", model: "test/one" },
      ]);
    } else if (parsed.pathname === CAP_PATH && method === "GET") {
      result = await env.capabilities();
    } else if (parsed.pathname === CONFIGURE_PATH && method === "POST") {
      result = await env.configure(record, (parsedBody as Record<string, unknown> | undefined) ?? {});
    } else if (parsed.pathname === INVOKE_PATH && method === "POST") {
      result = await env.invoke(record, (parsedBody as Record<string, unknown> | undefined) ?? {});
    } else if (parsed.pathname === HISTORY_PATH && method === "GET") {
      result = await env.history(record, parsed.searchParams);
    } else if (parsed.pathname === AUDIT_PATH && method === "GET") {
      result = await env.audit(record, parsed.searchParams);
    } else if (parsed.pathname === GRANT_REQUESTS_PATH && method === "GET") {
      result = await env.grantRequests(record, parsed.searchParams);
    } else if (parsed.pathname === TOOL_LOOP_CONFIG_PATH && method === "GET") {
      result = okReply({ enabled: false, editable: true, companionV2: "enabled", code: null, reloadRequired: false });
    } else if (parsed.pathname === TOOL_LOOP_CONFIG_PATH && method === "POST") {
      result = failReply(500, "UNEXPECTED_TOOL_LOOP_SAVE");
    } else if (parsed.pathname === RUNTIME_CONFIG_PATH && method === "GET") {
      result = okReply(RUNTIME_CONFIG_SNAPSHOT);
    } else if (parsed.pathname === RUNTIME_CONFIG_PATH && method === "POST") {
      result = failReply(500, "UNEXPECTED_RUNTIME_CONFIG_SAVE");
    } else if (parsed.pathname === TOOL_CARRIER_PROVISION_PATH && method === "GET") {
      result = okReply(TOOL_CARRIER_PREVIEW_SNAPSHOT);
    } else if (parsed.pathname === TOOL_CARRIER_PROVISION_PATH && method === "POST") {
      result = failReply(500, "UNEXPECTED_TOOL_CARRIER_PROVISION");
    } else {
      result = failReply(404, "TEST_UNHANDLED", "unexpected fetch " + url);
    }
    const text = typeof result.body === "string" ? result.body : JSON.stringify(result.body);
    return { ok: result.status >= 200 && result.status < 300, status: result.status, text: async () => text } as unknown as Response;
  });
  vi.stubGlobal("fetch", fake);
}

function pathOf(url: string): string {
  return new URL(url, "http://127.0.0.1").pathname;
}
function callsTo(method: string, path: string): CapturedRequest[] {
  return env.calls.filter((call) => call.method === method && pathOf(call.url) === path);
}
function searchOf(call: CapturedRequest): URLSearchParams {
  return new URL(call.url, "http://127.0.0.1").searchParams;
}

function renderCenter() {
  return render(createElement(CapabilityCenter, { onClose: () => {} }));
}
async function openCenter(): Promise<HTMLElement> {
  return screen.findByRole("dialog", { name: "工具能力" });
}
function cardFor(container: HTMLElement, id: string): HTMLElement {
  const card = container.querySelector(`[data-capability-id="${id}"]`);
  expect(card).toBeTruthy();
  return card as HTMLElement;
}

beforeEach(() => {
  installFetch();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
  delete (window as unknown as Record<string, unknown>).__pwned;
  delete (window as unknown as Record<string, unknown>).__pwned2;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CapabilityCenter — empty state and safe rendering", () => {
  it("U01: empty registry shows the fixed empty-state copy, sends only one GET, has no add/run button and never polls", async () => {
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText(CAPABILITY_EMPTY_TEXT);
    expect(within(dialog).getByText("尚未接入")).toBeTruthy();
    expect(within(dialog).queryByText(CAPABILITY_DIALOG_NOTICE)).toBeNull();
    expect(within(dialog).queryByTestId("capability-dialog-notice")).toBeNull();
    expect(within(dialog).queryByRole("button", { name: /添加|新增|运行|执行|测试/ })).toBeNull();
    expect(callsTo("GET", CAP_PATH)).toHaveLength(1);
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(callsTo("GET", CAP_PATH)).toHaveLength(1);
    expect(env.calls.every((call) => call.method === "GET")).toBe(true);
    expect(toolCapabilitiesStyles).toContain("white-space:pre-wrap");
  });

  it("U02: cards show name/description/source/risk/effect/idempotence/risk floor; allowAuto is selectable only for an auto-eligible read capability", async () => {
    env.capabilities = () => okReply(snapshotWith(READ_CAP, WRITE_CAP));
    const { container } = renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    const readCard = cardFor(container, "cp_readnotes");
    const writeCard = cardFor(container, "cp_writenote");

    expect(within(dialog).getByTestId("capability-dialog-notice").textContent).toBe(CAPABILITY_DIALOG_NOTICE);
    expect(within(dialog).getByText(CAPABILITY_DIALOG_NOTICE)).toBeTruthy();
    expect(within(dialog).getAllByText("仅宿主只读通道 · 对话未接入").length).toBeGreaterThanOrEqual(2);
    expect(within(dialog).queryByRole("button", { name: /运行|执行|调用|测试工具/ })).toBeNull();

    expect(within(readCard).getByText("读取示例笔记。 第二行描述。")).toBeTruthy();
    expect(within(readCard).getByText("插件 · fixture://read")).toBeTruthy();
    expect(within(readCard).getByText("fixture.read:list_notes")).toBeTruthy();
    expect(within(readCard).getByText("只读")).toBeTruthy();
    expect(within(readCard).getByText("无副作用（只读）")).toBeTruthy();
    expect(within(readCard).getByText("可配置自动放行")).toBeTruthy();
    expect(within(readCard).getByText("已启用")).toBeTruthy();
    expect(within(readCard).getByText(/v2 · 更新于/)).toBeTruthy();
    const readAuto = within(readCard).getByLabelText("允许自动放行：只读笔记") as HTMLInputElement;
    expect(readAuto.disabled).toBe(false);

    expect(within(writeCard).getByText("写入")).toBeTruthy();
    expect(within(writeCard).getByText("本地写入")).toBeTruthy();
    expect(within(writeCard).getByText("未配置 · 默认停用")).toBeTruthy();
    expect(within(writeCard).getByText("尚未生产就绪")).toBeTruthy();
    expect(within(writeCard).getAllByText("每次需主人确认").length).toBeGreaterThanOrEqual(1);
    const writeAuto = within(writeCard).getByLabelText("允许自动放行：写入笔记") as HTMLInputElement;
    expect(writeAuto.disabled).toBe(true);
    expect(writeAuto.checked).toBe(false);
    expect(within(dialog).queryByRole("button", { name: /运行工具|执行工具|添加假工具|添加工具/ })).toBeNull();
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(0);
  });

  it("U03: description and note render as literal text (no HTML/script execution)", async () => {
    const hostile = '<img src=x onerror="window.__pwned=1"> <script>window.__pwned2=2</script>';
    env.capabilities = () => okReply(snapshotWith({
      ...READ_CAP,
      description: hostile,
      ownerConfig: makeOwnerConfig({ note: hostile }),
    }));
    const { container } = renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    expect(within(dialog).getAllByText(hostile).length).toBeGreaterThanOrEqual(1);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    expect((window as unknown as Record<string, unknown>).__pwned2).toBeUndefined();
    expect(parseCapabilityScopes(" notes:read, notes:write，notes:read\n")).toEqual(["notes:read", "notes:write"]);
  });

  it("U04: load failure shows the fixed server error and a retry button re-GETs only", async () => {
    let attempts = 0;
    env.capabilities = () => {
      attempts += 1;
      return attempts === 1
        ? failReply(500, "CAPABILITY_STORAGE_FAILED", "工具能力配置保存失败，未写入。")
        : okReply(EMPTY_SNAPSHOT);
    };
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("工具能力配置保存失败，未写入。");
    fireEvent.click(within(dialog).getByRole("button", { name: "重试" }));
    await within(dialog).findByText(CAPABILITY_EMPTY_TEXT);
    expect(callsTo("GET", CAP_PATH)).toHaveLength(2);
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(0);
  });
});

describe("CapabilityCenter — owner configuration form", () => {
  it("U05: saving sends the strict payload with CAS expectedConfigVersion, refreshes on success and shows notice", async () => {
    env.capabilities = () => okReply(snapshotWith(READ_CAP));
    let nextConfig: ToolCapabilityOwnerConfigDto | null = null;
    env.configure = (req, body) => {
      expect(pathOf(req.url)).toBe(CONFIGURE_PATH);
      expect(req.headers["content-type"]).toContain("application/json");
      nextConfig = makeOwnerConfig({
        configVersion: 3,
        enabled: body.enabled as boolean,
        allowAuto: body.allowAuto as boolean,
        allowedScopes: body.allowedScopes as string[],
        budget: body.budget as { maxCallsPerWindow: number; windowSeconds: number } | null,
        expiresAt: body.expiresAt as string | null,
        note: body.note as string | null,
      });
      const capability: ToolCapabilityDto = { ...READ_CAP, ownerConfig: nextConfig };
      env.capabilities = () => okReply(snapshotWith(capability));
      return okReply({ capability, ownerConfig: nextConfig });
    };
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    fireEvent.click(screen.getByLabelText("允许自动放行：只读笔记"));
    fireEvent.change(screen.getByLabelText("允许的 scope（逗号分隔）：只读笔记"), {
      target: { value: "notes:read, notes:write, notes:read" },
    });
    fireEvent.change(screen.getByLabelText("预算最大调用次数：只读笔记"), { target: { value: "9" } });
    fireEvent.change(screen.getByLabelText("预算窗口秒数：只读笔记"), { target: { value: "120" } });
    fireEvent.change(screen.getByLabelText("到期时间：只读笔记"), { target: { value: "2030-01-02T03:04" } });
    fireEvent.change(screen.getByLabelText("配置备注：只读笔记"), { target: { value: "  新备注  " } });
    fireEvent.click(screen.getByRole("button", { name: "保存工具能力配置：只读笔记" }));

    await waitFor(() => expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(1));
    const body = callsTo("POST", CONFIGURE_PATH)[0]!.body as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "allowAuto", "allowedScopes", "budget", "capabilityId", "enabled", "expectedConfigVersion",
      "expiresAt", "note",
    ]);
    expect(body).toEqual({
      capabilityId: "cp_readnotes",
      enabled: true,
      allowAuto: true,
      allowedScopes: ["notes:read", "notes:write"],
      budget: { maxCallsPerWindow: 9, windowSeconds: 120 },
      expiresAt: new Date("2030-01-02T03:04").toISOString(),
      note: "新备注",
      expectedConfigVersion: 2,
    });
    await within(dialog).findByText("已保存工具能力配置。");
    await waitFor(() => expect(callsTo("GET", CAP_PATH)).toHaveLength(2));
    await within(dialog).findByText(/v3 · 更新于/);
    expect((screen.getByLabelText("允许自动放行：只读笔记") as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("允许的 scope（逗号分隔）：只读笔记") as HTMLInputElement).value).toBe("notes:read, notes:write");
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(1);
  });

  it("U06: 409 conflict shows the fixed retry hint, keeps the edited form, does not auto-reload, and the refresh button re-GETs latest", async () => {
    env.capabilities = () => okReply(snapshotWith(READ_CAP));
    env.configure = () => failReply(409, "CAPABILITY_CONFLICT", "配置版本已变化，请刷新后重试。");
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    fireEvent.change(screen.getByLabelText("允许的 scope（逗号分隔）：只读笔记"), { target: { value: "notes:write" } });
    fireEvent.click(screen.getByRole("button", { name: "保存工具能力配置：只读笔记" }));
    await within(dialog).findByText("配置版本已变化，请刷新后重试。");
    const body = callsTo("POST", CONFIGURE_PATH)[0]!.body as Record<string, unknown>;
    expect(body.expectedConfigVersion).toBe(2);
    expect((screen.getByLabelText("允许的 scope（逗号分隔）：只读笔记") as HTMLInputElement).value).toBe("notes:write");
    expect(within(dialog).getByText("已启用")).toBeTruthy();
    expect(callsTo("GET", CAP_PATH)).toHaveLength(1);
    const refresh = within(dialog).getByRole("button", { name: "刷新最新配置：只读笔记" });
    const refreshedConfig = makeOwnerConfig({ configVersion: 3, allowedScopes: ["notes:write"] });
    env.capabilities = () => okReply(snapshotWith({ ...READ_CAP, ownerConfig: refreshedConfig }));
    fireEvent.click(refresh);
    await waitFor(() => expect(callsTo("GET", CAP_PATH)).toHaveLength(2));
    await within(dialog).findByText(/v3 · 更新于/);
    expect((screen.getByLabelText("允许的 scope（逗号分隔）：只读笔记") as HTMLInputElement).value).toBe("notes:write");
    expect(within(dialog).queryByText("配置版本已变化，请刷新后重试。")).toBeNull();
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(1);
  });

  it("U07: risk-ceiling rejection shows the fixed message and keeps the edited form (no success refresh)", async () => {
    env.capabilities = () => okReply(snapshotWith(READ_CAP));
    env.configure = () => failReply(403, "CAPABILITY_RISK_CEILING", "该能力的风险下限不允许自动放行，每次都需要主人确认。");
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    fireEvent.click(screen.getByLabelText("允许自动放行：只读笔记"));
    fireEvent.change(screen.getByLabelText("配置备注：只读笔记"), { target: { value: "保留我" } });
    fireEvent.click(screen.getByRole("button", { name: "保存工具能力配置：只读笔记" }));
    await within(dialog).findByText("该能力的风险下限不允许自动放行，每次都需要主人确认。");
    expect((screen.getByLabelText("配置备注：只读笔记") as HTMLTextAreaElement).value).toBe("保留我");
    expect((screen.getByLabelText("允许自动放行：只读笔记") as HTMLInputElement).checked).toBe(true);
    expect(callsTo("GET", CAP_PATH)).toHaveLength(1);
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(1);
  });

  it("U08: a non-eligible capability can never send allowAuto=true from the form (checkbox disabled, payload forced false)", async () => {
    env.capabilities = () => okReply(snapshotWith(WRITE_CAP));
    env.configure = () => okReply({
      capability: { ...WRITE_CAP, ownerConfig: makeOwnerConfig({ capabilityId: WRITE_CAP.id, enabled: true, allowAuto: false, allowedScopes: [] }) },
      ownerConfig: makeOwnerConfig({ capabilityId: WRITE_CAP.id, enabled: true, allowAuto: false, allowedScopes: [] }),
    });
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("写入笔记");
    const auto = screen.getByLabelText("允许自动放行：写入笔记") as HTMLInputElement;
    expect(auto.disabled).toBe(true);
    fireEvent.click(auto);
    expect(auto.checked).toBe(false);
    fireEvent.click(screen.getByLabelText("启用工具能力：写入笔记"));
    fireEvent.click(screen.getByRole("button", { name: "保存工具能力配置：写入笔记" }));
    await waitFor(() => expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(1));
    const body = callsTo("POST", CONFIGURE_PATH)[0]!.body as Record<string, unknown>;
    expect(body.enabled).toBe(true);
    expect(body.allowAuto).toBe(false);
    expect(body.allowedScopes).toEqual([]);
    expect(body.budget).toBeNull();
    expect(body.expiresAt).toBeNull();
    expect(body.note).toBeNull();
    expect(body.expectedConfigVersion).toBe(0);
  });
});

describe("CapabilityCenter — read-only history and audit", () => {
  it("U09: configuration history is loaded lazily by GET only, paginates with offset/limit and shows version details", async () => {
    env.capabilities = () => okReply(snapshotWith(READ_CAP));
    const v2 = makeOwnerConfig();
    const v1 = makeOwnerConfig({ configVersion: 1, enabled: false, allowAuto: false, allowedScopes: [], budget: null, expiresAt: null, note: null });
    env.history = (_req, query) => {
      const offset = Number(query.get("offset") ?? "0");
      const data: ToolCapabilityHistoryPageDto = offset === 0
        ? { capabilityId: "cp_readnotes", items: [v2, v1], limit: 10, offset: 0, hasMore: true }
        : { capabilityId: "cp_readnotes", items: [v1], limit: 10, offset: 10, hasMore: false };
      return okReply(data);
    };
    const { container } = renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    expect(callsTo("GET", HISTORY_PATH)).toHaveLength(0);
    const readCard = cardFor(container, "cp_readnotes");
    fireEvent.click(within(readCard).getByText("配置历史（只读）"));
    fireEvent.click(within(readCard).getByRole("button", { name: "加载配置历史：cp_readnotes" }));
    await waitFor(() => expect(callsTo("GET", HISTORY_PATH)).toHaveLength(1));
    const first = callsTo("GET", HISTORY_PATH)[0]!;
    expect(searchOf(first).get("capabilityId")).toBe("cp_readnotes");
    expect(searchOf(first).get("limit")).toBe("10");
    expect(searchOf(first).get("offset")).toBe("0");
    await within(readCard).findByText("版本 v2");
    expect(within(readCard).getByText("版本 v1")).toBeTruthy();
    expect(within(readCard).getByText(/允许的 scope：notes:read/)).toBeTruthy();
    expect(within(readCard).getByText(/预算：5 次 \/ 60 秒/)).toBeTruthy();
    expect(within(readCard).getByText("备注：既有备注")).toBeTruthy();
    expect(within(readCard).getByText(/无（不放行任何 scope）/)).toBeTruthy();
    const list = within(readCard).getByRole("list", { name: "配置历史：cp_readnotes" });
    expect(within(list).queryByRole("textbox")).toBeNull();
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(0);

    fireEvent.click(within(readCard).getByRole("button", { name: "下一页配置历史：cp_readnotes" }));
    await waitFor(() => expect(callsTo("GET", HISTORY_PATH)).toHaveLength(2));
    expect(searchOf(callsTo("GET", HISTORY_PATH)[1]!).get("offset")).toBe("10");
    await waitFor(() => expect(within(readCard).getByRole("button", { name: "下一页配置历史：cp_readnotes" }).hasAttribute("disabled")).toBe(true));
    expect(within(readCard).getByRole("button", { name: "上一页配置历史：cp_readnotes" }).hasAttribute("disabled")).toBe(false);
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(0);
  });

  it("U10: audit is loaded lazily by GET only, shows register/configure actors and target versions, and paginates", async () => {
    env.capabilities = () => okReply(snapshotWith(READ_CAP));
    const rows: ToolCapabilityAuditDto[] = [
      { id: "2", actor: { kind: "owner", id: "owner" }, action: "configure", targetId: "cp_readnotes", configVersion: 2, reason: "既有备注", created_at: "2026-12-21T01:00:00.000Z" },
      { id: "1", actor: { kind: "host", id: "registry" }, action: "register", targetId: "cp_readnotes", configVersion: 1, reason: null, created_at: "2026-12-21T00:00:00.000Z" },
    ];
    env.audit = (_req, query) => {
      const offset = Number(query.get("offset") ?? "0");
      return okReply({ capabilityId: null, items: offset === 0 ? rows : [rows[1]], limit: 10, offset, hasMore: offset === 0 });
    };
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    expect(callsTo("GET", AUDIT_PATH)).toHaveLength(0);
    fireEvent.click(within(dialog).getByText("审计记录（只读）"));
    fireEvent.click(within(dialog).getByRole("button", { name: "加载审计记录" }));
    await waitFor(() => expect(callsTo("GET", AUDIT_PATH)).toHaveLength(1));
    expect(searchOf(callsTo("GET", AUDIT_PATH)[0]!).get("limit")).toBe("10");
    expect(searchOf(callsTo("GET", AUDIT_PATH)[0]!).get("offset")).toBe("0");
    await within(dialog).findByText("目标：cp_readnotes · 版本 v2");
    expect(within(dialog).getByText("配置")).toBeTruthy();
    expect(within(dialog).getByText("注册")).toBeTruthy();
    expect(within(dialog).getByText("主人")).toBeTruthy();
    expect(within(dialog).getByText("宿主")).toBeTruthy();
    expect(within(dialog).getByText("备注：既有备注")).toBeTruthy();
    const list = within(dialog).getByRole("list", { name: "审计记录列表" });
    expect(within(list).queryByRole("textbox")).toBeNull();
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "下一页" }));
    await waitFor(() => expect(callsTo("GET", AUDIT_PATH)).toHaveLength(2));
    expect(searchOf(callsTo("GET", AUDIT_PATH)[1]!).get("offset")).toBe("10");
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(0);
  });
});

describe("Home integration — 工具能力 entry and legacy buttons", () => {
  it("U11: 工具能力 sits after 核心记忆, opens the center with GET only, and 对话摘要 keeps its thread-only tail position", async () => {
    env.capabilities = () => okReply(snapshotWith(READ_CAP));
    render(createElement(FeedbackLayer, null, createElement(Home, {
      active: true, quick: false, onClose: () => {}, onTheme: () => {}, onNavigate: () => {}, onSource: () => {},
    })));
    await screen.findByText("最近对话");
    const homeTools = screen.getByRole("button", { name: "历史对话" }).parentElement as HTMLElement;
    expect(within(homeTools).getAllByRole("button").map((b) => b.textContent?.trim()))
      .toEqual(["历史对话", "记录", "主页对话设置", "她的自我", "核心记忆", "工具能力", "审计账本"]);
    expect(screen.getByRole("button", { name: "她的自我" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "核心记忆" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "对话摘要" })).toBeNull();
    expect(callsTo("GET", CAP_PATH)).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "工具能力" }));
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    expect(callsTo("GET", CAP_PATH)).toHaveLength(1);
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(0);
    expect(within(dialog).queryByRole("button", { name: /运行工具|执行工具|添加工具/ })).toBeNull();

    fireEvent.click(within(dialog).getByRole("button", { name: /关闭/ }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "工具能力" })).toBeNull());

    fireEvent.click(await screen.findByRole("button", { name: /潮汐观测计划/ }));
    await screen.findByRole("log", { name: "与 SuperFish 的对话" });
    const summaryButton = await screen.findByRole("button", { name: "对话摘要" });
    const threadTools = summaryButton.parentElement as HTMLElement;
    expect(within(threadTools).getAllByRole("button").map((b) => b.textContent?.trim()))
      .toEqual(["历史对话", "记录", "主页对话设置", "她的自我", "核心记忆", "工具能力", "审计账本", "对话摘要"]);
    expect(screen.getByRole("button", { name: "工具能力" })).toBeTruthy();
    expect(callsTo("GET", CAP_PATH)).toHaveLength(1);
  });
});

describe("CapabilityCenter — owner-confirmed single read-only test", () => {
  it("U12: only production-ready safe read capabilities with an enabled, unexpired config get 测试只读读取; write/unconfigured/disabled/expired get none", async () => {
    const disabledRead: ToolCapabilityDto = {
      ...READ_CAP, id: "cp_readdisabled", displayName: "只读禁用",
      ownerConfig: makeOwnerConfig({ capabilityId: "cp_readdisabled", enabled: false }),
    };
    const expiredRead: ToolCapabilityDto = {
      ...READ_CAP, id: "cp_readexpired", displayName: "只读过期",
      ownerConfig: makeOwnerConfig({ capabilityId: "cp_readexpired", expiresAt: "2020-01-01T00:00:00.000Z" }),
    };
    const unconfiguredRead: ToolCapabilityDto = {
      ...READ_CAP, id: "cp_readunconf", displayName: "只读未配置", ownerConfig: null,
    };
    const notReadyRead: ToolCapabilityDto = {
      ...READ_CAP, id: "cp_readnotready", displayName: "只读未就绪", productionReady: false,
    };
    env.capabilities = () => okReply(snapshotWith(
      READ_CAP, WRITE_CAP, disabledRead, expiredRead, unconfiguredRead, notReadyRead,
    ));
    const { container } = renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    const readCard = cardFor(container, READ_CAP.id);
    expect(within(readCard).getByRole("button", { name: "测试只读读取：只读笔记" })).toBeTruthy();
    for (const id of [WRITE_CAP.id, disabledRead.id, expiredRead.id, unconfiguredRead.id, notReadyRead.id]) {
      const card = cardFor(container, id);
      expect(within(card).queryByRole("button", { name: /测试只读读取/ }), id).toBeNull();
      expect(within(card).queryByLabelText(/只读测试 scope/), id).toBeNull();
    }
    expect(within(cardFor(container, WRITE_CAP.id)).getByText(CAPABILITY_HIGH_RISK_TEST_NOTE, { exact: false })).toBeTruthy();
    expect(within(dialog).queryByText(CAPABILITY_READONLY_CONFIRM_TEXT)).toBeNull();
    expect(callsTo("POST", INVOKE_PATH)).toHaveLength(0);
    const fixedNow = Date.parse("2026-01-01T00:00:00.000Z");
    expect(capabilityReadonlyTestEligible(READ_CAP, fixedNow)).toBe(true);
    expect(capabilityReadonlyTestEligible(WRITE_CAP, fixedNow)).toBe(false);
    expect(capabilityReadonlyTestEligible(disabledRead, fixedNow)).toBe(false);
    expect(capabilityReadonlyTestEligible(expiredRead, fixedNow)).toBe(false);
    expect(capabilityReadonlyTestEligible(unconfiguredRead, fixedNow)).toBe(false);
    expect(capabilityReadonlyTestEligible(notReadyRead, fixedNow)).toBe(false);
  });

  it("U13: 测试只读读取 opens an inline second confirmation; cancel sends 0 POST; the first allowed scope is prefilled and editable; a wrong scope is blocked locally", async () => {
    const multi: ToolCapabilityDto = {
      ...READ_CAP, ownerConfig: makeOwnerConfig({ allowedScopes: ["notes:read", "notes:write"] }),
    };
    env.capabilities = () => okReply(snapshotWith(multi));
    const { container } = renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    const readCard = cardFor(container, READ_CAP.id);
    expect(within(dialog).getByText(CAPABILITY_DIALOG_NOTICE)).toBeTruthy();
    expect(callsTo("POST", INVOKE_PATH)).toHaveLength(0);

    fireEvent.click(within(readCard).getByRole("button", { name: "测试只读读取：只读笔记" }));
    expect(within(readCard).getByText(CAPABILITY_READONLY_CONFIRM_TEXT)).toBeTruthy();
    expect(within(dialog).getByText(CAPABILITY_DIALOG_NOTICE)).toBeTruthy();
    const scopeInput = within(readCard).getByLabelText("只读测试 scope：只读笔记") as HTMLInputElement;
    expect(scopeInput.value).toBe("notes:read");
    expect(within(readCard).getByRole("button", { name: "确认执行一次只读读取：只读笔记" })).toBeTruthy();
    expect(callsTo("POST", INVOKE_PATH)).toHaveLength(0);

    fireEvent.click(within(readCard).getByRole("button", { name: "取消只读读取：只读笔记" }));
    expect(within(readCard).queryByText(CAPABILITY_READONLY_CONFIRM_TEXT)).toBeNull();
    expect(within(readCard).queryByLabelText("只读测试 scope：只读笔记")).toBeNull();
    expect(callsTo("POST", INVOKE_PATH)).toHaveLength(0);

    fireEvent.click(within(readCard).getByRole("button", { name: "测试只读读取：只读笔记" }));
    const reopened = within(readCard).getByLabelText("只读测试 scope：只读笔记") as HTMLInputElement;
    expect(reopened.value).toBe("notes:read");
    fireEvent.change(reopened, { target: { value: "global:read" } });
    fireEvent.click(within(readCard).getByRole("button", { name: "确认执行一次只读读取：只读笔记" }));
    await within(readCard).findByText("只读测试的 scope 必须是当前配置允许的精确值，未发送请求。");
    expect(callsTo("POST", INVOKE_PATH)).toHaveLength(0);
    expect(within(readCard).getByText(CAPABILITY_READONLY_CONFIRM_TEXT)).toBeTruthy();
    expect((within(readCard).getByLabelText("只读测试 scope：只读笔记") as HTMLInputElement).value).toBe("global:read");
    expect(callsTo("GET", CAP_PATH)).toHaveLength(1);
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(0);
  });

  it("U14: confirm sends exactly one POST {capabilityId,scope,confirm:true}, shows busy, blocks duplicates, renders only whitelisted output safely and shows a notice", async () => {
    const multi: ToolCapabilityDto = {
      ...READ_CAP, ownerConfig: makeOwnerConfig({ allowedScopes: ["notes:read", "notes:write"] }),
    };
    env.capabilities = () => okReply(snapshotWith(multi));
    let resolveInvoke: (value: FakeResult) => void = () => {};
    const pending = new Promise<FakeResult>((resolve) => { resolveInvoke = resolve; });
    let invokeBodies: Array<Record<string, unknown>> = [];
    env.invoke = (_req, body) => { invokeBodies.push(body); return pending; };
    const { container } = renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    const readCard = cardFor(container, READ_CAP.id);
    fireEvent.click(within(readCard).getByRole("button", { name: "测试只读读取：只读笔记" }));
    fireEvent.change(within(readCard).getByLabelText("只读测试 scope：只读笔记"), { target: { value: "notes:write" } });
    fireEvent.click(within(readCard).getByRole("button", { name: "确认执行一次只读读取：只读笔记" }));

    await waitFor(() => expect(callsTo("POST", INVOKE_PATH)).toHaveLength(1));
    expect(invokeBodies).toEqual([{ capabilityId: "cp_readnotes", scope: "notes:write", confirm: true }]);
    expect(Object.keys(callsTo("POST", INVOKE_PATH)[0]!.body as object).sort()).toEqual(["capabilityId", "confirm", "scope"]);
    const post = callsTo("POST", INVOKE_PATH)[0]!;
    expect(post.headers["content-type"]).toContain("application/json");

    const busyBtn = within(readCard).getByRole("button", { name: "确认执行一次只读读取：只读笔记" });
    expect(busyBtn.hasAttribute("disabled")).toBe(true);
    expect(busyBtn.textContent).toContain("正在执行只读读取");
    expect(within(readCard).getByRole("button", { name: "取消只读读取：只读笔记" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(busyBtn);
    fireEvent.click(busyBtn);
    expect(callsTo("POST", INVOKE_PATH)).toHaveLength(1);

    const hostile = '<img src=x onerror="window.__capPwned=1">';
    resolveInvoke(okReply({
      outcome: "executed",
      output: {
        service: "superfish", companion: hostile, readOnly: true,
        token: "sk-secret-ui", html: "<script>window.__capPwned2=2</script>",
      },
      auditId: "ci_ui_audit_1", durationMs: 7, executedVia: "owner_confirmed",
    }));
    const resultRegion = await within(readCard).findByRole("region", { name: "只读读取结果：只读笔记" });
    expect(resultRegion.textContent).toContain("主人确认（owner_confirmed）");
    expect(resultRegion.textContent).toContain("ci_ui_audit_1");
    expect(resultRegion.textContent).toContain("耗时 7 ms");
    expect(resultRegion.textContent).toContain('"companion": "<img src=x onerror=');
    expect(resultRegion.textContent).toContain("window.__capPwned=1");
    expect(resultRegion.textContent).not.toContain("sk-secret-ui");
    expect(resultRegion.textContent).not.toContain('"token"');
    expect(resultRegion.textContent).not.toContain('"html"');
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__capPwned).toBeUndefined();
    expect((window as unknown as Record<string, unknown>).__capPwned2).toBeUndefined();

    await within(dialog).findByText("已由主人确认执行一次只读读取。");
    expect(within(dialog).getByText(CAPABILITY_DIALOG_NOTICE)).toBeTruthy();
    expect(within(readCard).queryByText(CAPABILITY_READONLY_CONFIRM_TEXT)).toBeNull();
    await waitFor(() => expect(within(readCard).getByRole("button", { name: "测试只读读取：只读笔记" }).hasAttribute("disabled")).toBe(false));
    expect(callsTo("POST", INVOKE_PATH)).toHaveLength(1);
    expect(callsTo("GET", CAP_PATH)).toHaveLength(1);
    expect(callsTo("POST", CONFIGURE_PATH)).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(callsTo("POST", INVOKE_PATH)).toHaveLength(1);
  });

  it("U15: a failed invoke shows a fixed safe message, keeps the confirmation and edited scope, and does not retry or refetch", async () => {
    const multi: ToolCapabilityDto = {
      ...READ_CAP, ownerConfig: makeOwnerConfig({ allowedScopes: ["notes:read", "notes:write"] }),
    };
    env.capabilities = () => okReply(snapshotWith(multi));
    let invokeCount = 0;
    env.invoke = () => {
      invokeCount += 1;
      if (invokeCount === 1) {
        return okReply({
          outcome: "executed",
          output: { service: "superfish", companion: "online", readOnly: true },
          auditId: "ci_prior_success", durationMs: 2, executedVia: "owner_confirmed",
        });
      }
      return failReply(429, "CAPABILITY_BUDGET_EXCEEDED", "raw-provider-error-secret <script>window.__failPwned=1</script>");
    };
    const { container } = renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    const readCard = cardFor(container, READ_CAP.id);
    fireEvent.click(within(readCard).getByRole("button", { name: "测试只读读取：只读笔记" }));
    fireEvent.change(within(readCard).getByLabelText("只读测试 scope：只读笔记"), { target: { value: "notes:write" } });
    fireEvent.click(within(readCard).getByRole("button", { name: "确认执行一次只读读取：只读笔记" }));
    await within(readCard).findByTestId("capability-readonly-result");
    expect(within(readCard).getByText("ci_prior_success", { exact: false })).toBeTruthy();
    expect(callsTo("POST", INVOKE_PATH)).toHaveLength(1);

    // A second attempt that fails must clear the previous success summary and keep the form.
    fireEvent.click(within(readCard).getByRole("button", { name: "测试只读读取：只读笔记" }));
    fireEvent.change(within(readCard).getByLabelText("只读测试 scope：只读笔记"), { target: { value: "notes:write" } });
    fireEvent.click(within(readCard).getByRole("button", { name: "确认执行一次只读读取：只读笔记" }));
    await within(readCard).findByText("该能力的调用预算已用尽，请稍后再试。");
    expect(within(readCard).queryByText(/raw-provider-error-secret/)).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__failPwned).toBeUndefined();
    expect(within(readCard).getByText(CAPABILITY_READONLY_CONFIRM_TEXT)).toBeTruthy();
    expect((within(readCard).getByLabelText("只读测试 scope：只读笔记") as HTMLInputElement).value).toBe("notes:write");
    expect(within(readCard).queryByTestId("capability-readonly-result")).toBeNull();
    expect(within(readCard).queryByText("ci_prior_success", { exact: false })).toBeNull();
    await waitFor(() => expect(within(readCard).getByRole("button", { name: "确认执行一次只读读取：只读笔记" }).hasAttribute("disabled")).toBe(false));
    expect(callsTo("POST", INVOKE_PATH)).toHaveLength(2);
    expect(callsTo("GET", CAP_PATH)).toHaveLength(1);
    expect(capabilityReadonlyErrorText("CAPABILITY_BUDGET_EXCEEDED")).toBe("该能力的调用预算已用尽，请稍后再试。");
    expect(capabilityReadonlyErrorText("SOME_UNKNOWN_CODE")).toBe("只读测试未完成，请稍后重试。");
  });

  it("U16: a response whose output fails the client whitelist is hidden with a fixed error, keeps the confirmation and never renders unknown fields", async () => {
    env.capabilities = () => okReply(snapshotWith(READ_CAP));
    env.invoke = () => okReply({
      outcome: "executed",
      output: { service: "superfish", readOnly: true, status: 123, secret: "sk-secret-ui", html: "<b>x</b>" },
      auditId: "ci_bad_output", durationMs: 1, executedVia: "owner_confirmed",
    });
    const { container } = renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    const readCard = cardFor(container, READ_CAP.id);
    fireEvent.click(within(readCard).getByRole("button", { name: "测试只读读取：只读笔记" }));
    fireEvent.click(within(readCard).getByRole("button", { name: "确认执行一次只读读取：只读笔记" }));
    await within(readCard).findByText("只读测试返回结果不符合安全约束，已隐藏。");
    expect(within(readCard).queryByTestId("capability-readonly-result")).toBeNull();
    expect(within(readCard).getByText(CAPABILITY_READONLY_CONFIRM_TEXT)).toBeTruthy();
    expect(within(dialog).queryByText(/sk-secret-ui|ci_bad_output/)).toBeNull();
    expect(callsTo("POST", INVOKE_PATH)).toHaveLength(1);
    expect(pickSafeReadonlyOutput({ service: "other", readOnly: true })).toBeNull();
    expect(pickSafeReadonlyOutput({ service: "superfish", readOnly: true, extra: "x" }))
      .toEqual({ service: "superfish", readOnly: true });
    expect(pickSafeReadonlyOutput({ service: "superfish", readOnly: true, companion: "online" }))
      .toEqual({ service: "superfish", readOnly: true, companion: "online" });
  });
});
