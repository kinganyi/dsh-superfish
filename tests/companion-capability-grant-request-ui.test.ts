// @vitest-environment jsdom
/**
 * Phase II P3 owner-approval UI (jsdom): 「待你确认的一次性工具授权（N）」 in the 工具能力 page.
 *
 * Mounts the real CapabilityCenter (real fetchSuperfish client, real URLs/JSON bodies) and only
 * fakes `globalThis.fetch`. Fixtures are synthetic; no real capability, grant or handler exists.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CapabilityCenter } from "../src/client/companion/CapabilityCenter.tsx";
import {
  CAPABILITY_GRANT_ALLOWED_NOTICE,
  CAPABILITY_GRANT_ALLOW_CONFIRM_TEXT,
  CAPABILITY_GRANT_CANCELLED_NOTICE,
  CAPABILITY_GRANT_DENIED_NOTICE,
  CAPABILITY_GRANT_LOAD_ERROR_TEXT,
  capabilityGrantRequestErrorText,
  grantRequestRemainingSeconds,
  pickToolCapabilityGrantRequest,
} from "../src/client/companion/CapabilityGrantRequests.tsx";
import type {
  ToolCapabilitiesLimitsDto,
  ToolCapabilitiesSnapshotDto,
  ToolCapabilityDto,
  ToolCapabilityGrantRequestDto,
} from "../src/client/companion/tool-capabilities-client.ts";

const CAP_PATH = "/superfish/api/companion/tool-capabilities";
const REQUESTS_PATH = `${CAP_PATH}/owner/requests`;
const TOOL_LOOP_CONFIG_PATH = `${CAP_PATH}/tool-loop-config`;
const RUNTIME_CONFIG_PATH = `${CAP_PATH}/runtime-config`;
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
const META = { ts: "2026-12-23T00:00:00.000Z", durationMs: 1 } as const;

const LIMITS: ToolCapabilitiesLimitsDto = {
  maxScopes: 32, scopeMaxChars: 128, maxCallsPerWindow: 1000, windowSecondsMax: 86400,
  noteMaxChars: 500, pageDefaultLimit: 20, pageMaxLimit: 50,
};

const READ_CAP: ToolCapabilityDto = {
  id: "cp_readnotes", stableKey: "fixture.read:list_notes", displayName: "只读笔记",
  description: "读取示例笔记。", source: "plugin", sourceRef: "fixture://read",
  riskClass: "read", effectKind: "none_read", idempotent: true, productionReady: true,
  manifestEnabled: true, riskFloor: "owner_confirm",
  registeredAt: "2026-12-21T00:00:00.000Z", updatedAt: "2026-12-21T00:00:00.000Z",
  ownerConfig: {
    capabilityId: "cp_readnotes", configVersion: 1, enabled: true, allowAuto: false,
    allowedScopes: ["notes:read"], budget: null, expiresAt: null, note: null,
    configuredAt: "2026-12-21T01:00:00.000Z", updatedAt: "2026-12-21T01:00:00.000Z", configuredBy: "owner",
  },
};

function snapshotWith(...capabilities: ToolCapabilityDto[]): ToolCapabilitiesSnapshotDto {
  return { capabilities, limits: LIMITS };
}

interface FakeResult { readonly status: number; readonly body: unknown; }
interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
}
type GrantRequestsHandler = (query: URLSearchParams) => FakeResult | Promise<FakeResult>;
type GrantActionHandler = (requestId: string, action: string) => FakeResult | Promise<FakeResult>;

function envelope(data: unknown): unknown {
  return { ok: true, data, error: null, meta: META };
}
function okReply(data: unknown): FakeResult {
  return { status: 200, body: envelope(data) };
}
function failReply(status: number, code: string, message = "raw-provider-error-secret"): FakeResult {
  return { status, body: { ok: false, data: null, error: { code, message }, meta: META } };
}

function makeGrantRequest(overrides: Partial<ToolCapabilityGrantRequestDto> = {}): ToolCapabilityGrantRequestDto {
  const now = Date.now();
  return {
    requestId: "crq_ui_request_0001",
    capabilityId: "cp_readnotes",
    scope: "notes:read",
    callId: "call-1",
    agentId: "agent-1",
    sessionId: "sess-1",
    requestedAt: new Date(now - 1_000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    state: "pending",
    decidedAt: null,
    grantExpiresAt: null,
    consumedAt: null,
    ...overrides,
  };
}

const env = {
  calls: [] as CapturedRequest[],
  snapshot: (() => okReply(snapshotWith(READ_CAP))) as () => FakeResult | Promise<FakeResult>,
  requests: ((_query: URLSearchParams) => okReply({ pendingCount: 0, items: [] })) as GrantRequestsHandler,
  action: ((_requestId: string, _action: string) => failReply(500, "UNEXPECTED_GRANT_ACTION")) as GrantActionHandler,
};

function installFetch(): void {
  env.calls = [];
  env.snapshot = () => okReply(snapshotWith(READ_CAP));
  env.requests = () => okReply({ pendingCount: 0, items: [] });
  env.action = () => failReply(500, "UNEXPECTED_GRANT_ACTION");
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
    }
    const record: CapturedRequest = { url, method, body: parsedBody };
    env.calls.push(record);
    const parsed = new URL(url, "http://127.0.0.1");
    let result: FakeResult;
    if (parsed.pathname === CAP_PATH && method === "GET") {
      result = await env.snapshot();
    } else if (parsed.pathname === REQUESTS_PATH && method === "GET") {
      result = await env.requests(parsed.searchParams);
    } else if (parsed.pathname.startsWith(`${REQUESTS_PATH}/`) && method === "POST") {
      const rest = parsed.pathname.slice(REQUESTS_PATH.length + 1).split("/");
      result = await env.action(decodeURIComponent(rest[0] ?? ""), rest[1] ?? "");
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
    const text = JSON.stringify(result.body);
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
function actionCalls(action: string): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "POST" && pathOf(call.url).endsWith(`/${action}`));
}
function postCount(): number {
  return env.calls.filter((call) => call.method === "POST").length;
}

function renderCenter() {
  return render(createElement(CapabilityCenter, { onClose: () => {} }));
}
async function openCenter(): Promise<HTMLElement> {
  return screen.findByRole("dialog", { name: "工具能力" });
}
function sectionOf(dialog: HTMLElement): HTMLElement {
  const section = dialog.querySelector('[data-testid="capability-grant-requests-section"]');
  expect(section).toBeTruthy();
  return section as HTMLElement;
}
function rowOf(section: HTMLElement, requestId: string): HTMLElement {
  const row = section.querySelector(`[data-request-id="${requestId}"]`);
  expect(row).toBeTruthy();
  return row as HTMLElement;
}

beforeEach(() => {
  installFetch();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
  delete (window as unknown as Record<string, unknown>).__grantPwned;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("CapabilityCenter — 待你确认的一次性工具授权", () => {
  it("G01: GET pending renders the count, capability name, exact scope, callId, agent/session and a countdown; no secret/token is rendered", async () => {
    env.requests = () => okReply({
      pendingCount: 2,
      items: [
        { ...makeGrantRequest(), token: "sk-ui-secret", grantId: "grt_secret_123", secret: "raw-secret" },
        makeGrantRequest({ requestId: "crq_ui_request_0002", scope: "notes:write", callId: "call-2", agentId: "agent-2", sessionId: "sess-2" }),
      ],
    });
    const { container } = renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("待你确认的一次性工具授权（2）");
    const section = sectionOf(dialog);
    expect(within(section).getAllByRole("listitem")).toHaveLength(2);
    const first = rowOf(section, "crq_ui_request_0001");
    expect(within(first).getByText("只读笔记")).toBeTruthy();
    // P0-12 授权卡文案：人话能力名是正文主标题，裸内部 ID 只留在 title 诊断信息里（可排查）。
    expect(within(first).queryByText("cp_readnotes")).toBeNull();
    expect(within(first).getByText("只读笔记").getAttribute("title")).toContain("capabilityId=cp_readnotes");
    expect(within(first).getByRole("button", { name: "复制诊断信息" }).getAttribute("title")).toContain("capabilityId=cp_readnotes");
    expect(first.textContent).toContain("notes:read");
    const firstDiag = within(first).getByRole("button", { name: "复制诊断信息" }).getAttribute("title") ?? "";
    expect(firstDiag).toContain("callId=call-1");
    expect(firstDiag).toContain("agentId=agent-1");
    expect(firstDiag).toContain("sessionId=sess-1");
    expect(within(first).getByTestId("capability-grant-countdown-crq_ui_request_0001").textContent).toMatch(/剩余 \d+ 秒/);
    expect(dialog.textContent).not.toContain("sk-ui-secret");
    expect(dialog.textContent).not.toContain("grt_secret_123");
    expect(dialog.textContent).not.toContain("raw-secret");
    expect(container.querySelector("script")).toBeNull();
    const firstGet = callsTo("GET", REQUESTS_PATH)[0]!;
    expect(new URL(firstGet.url, "http://127.0.0.1").searchParams.get("state")).toBe("pending");
    expect(new URL(firstGet.url, "http://127.0.0.1").searchParams.get("limit")).toBe("50");
    expect(postCount()).toBe(0);
  });

  it("G02: pendingCount 0 hides the whole section (no title, no buttons, no POST)", async () => {
    env.requests = () => okReply({ pendingCount: 0, items: [] });
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("只读笔记");
    await waitFor(() => expect(callsTo("GET", REQUESTS_PATH)).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(within(dialog).queryByText(/待你确认的一次性工具授权/)).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "允许一次" })).toBeNull();
    expect(within(dialog).queryByTestId("capability-grant-requests-section")).toBeNull();
    expect(postCount()).toBe(0);
  });

  it("G03: 允许一次 needs a local second confirmation — cancel → 0 POST; confirm → exactly one POST {confirm:true} and the grant-issued notice", async () => {
    const req = makeGrantRequest();
    env.requests = () => okReply({ pendingCount: 1, items: [req] });
    env.action = (_requestId, action) => action === "allow"
      ? okReply({ ...req, state: "allowed", decidedAt: new Date().toISOString(), grantExpiresAt: new Date(Date.now() + 30_000).toISOString() })
      : failReply(500, "UNEXPECTED_ACTION");
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("待你确认的一次性工具授权（1）");
    const section = sectionOf(dialog);
    const row = rowOf(section, req.requestId);

    fireEvent.click(within(row).getByRole("button", { name: "允许一次" }));
    expect(within(row).getByText(CAPABILITY_GRANT_ALLOW_CONFIRM_TEXT)).toBeTruthy();
    expect(postCount()).toBe(0);
    fireEvent.click(within(row).getByRole("button", { name: "取消确认" }));
    expect(within(row).queryByText(CAPABILITY_GRANT_ALLOW_CONFIRM_TEXT)).toBeNull();
    expect(postCount()).toBe(0);

    fireEvent.click(within(row).getByRole("button", { name: "允许一次" }));
    fireEvent.click(within(row).getByRole("button", { name: "确认允许一次" }));
    await waitFor(() => expect(actionCalls("allow")).toHaveLength(1));
    const post = actionCalls("allow")[0]!;
    expect(pathOf(post.url)).toBe(`${REQUESTS_PATH}/${req.requestId}/allow`);
    expect(post.body).toEqual({ confirm: true });
    expect(Object.keys(post.body as object)).toEqual(["confirm"]);
    await within(dialog).findByText(CAPABILITY_GRANT_ALLOWED_NOTICE);
    await waitFor(() => expect(screen.queryByTestId("capability-grant-requests-section")).toBeNull());
    expect(callsTo("GET", REQUESTS_PATH)).toHaveLength(1);
    expect(actionCalls("deny")).toHaveLength(0);
    expect(actionCalls("cancel")).toHaveLength(0);
  });

  it("G04: 拒绝 posts exactly one {confirm:true} to /deny, shows the denied notice and removes the row", async () => {
    const req = makeGrantRequest();
    env.requests = () => okReply({ pendingCount: 1, items: [req] });
    env.action = (_requestId, action) => action === "deny" ? okReply({ ...req, state: "denied", decidedAt: new Date().toISOString() }) : failReply(500, "UNEXPECTED_ACTION");
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("待你确认的一次性工具授权（1）");
    const row = rowOf(sectionOf(dialog), req.requestId);
    fireEvent.click(within(row).getByRole("button", { name: "拒绝" }));
    await waitFor(() => expect(actionCalls("deny")).toHaveLength(1));
    expect(actionCalls("deny")[0]!.body).toEqual({ confirm: true });
    await within(dialog).findByText(CAPABILITY_GRANT_DENIED_NOTICE);
    await waitFor(() => expect(screen.queryByTestId("capability-grant-requests-section")).toBeNull());
    expect(actionCalls("allow")).toHaveLength(0);
    expect(actionCalls("cancel")).toHaveLength(0);
  });

  it("G05: 取消 posts exactly one {confirm:true} to /cancel, shows the cancelled notice and removes the row", async () => {
    const req = makeGrantRequest();
    env.requests = () => okReply({ pendingCount: 1, items: [req] });
    env.action = (_requestId, action) => action === "cancel" ? okReply({ ...req, state: "cancelled", decidedAt: new Date().toISOString() }) : failReply(500, "UNEXPECTED_ACTION");
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("待你确认的一次性工具授权（1）");
    const row = rowOf(sectionOf(dialog), req.requestId);
    fireEvent.click(within(row).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(actionCalls("cancel")).toHaveLength(1));
    expect(actionCalls("cancel")[0]!.body).toEqual({ confirm: true });
    await within(dialog).findByText(CAPABILITY_GRANT_CANCELLED_NOTICE);
    await waitFor(() => expect(screen.queryByTestId("capability-grant-requests-section")).toBeNull());
    expect(actionCalls("allow")).toHaveLength(0);
    expect(actionCalls("deny")).toHaveLength(0);
  });

  it("G06: the local countdown reaching zero hides the row/section without any POST or additional GET (server TTL is authority)", async () => {
    const req = makeGrantRequest({ expiresAt: new Date(Date.now() + 900).toISOString() });
    env.requests = () => okReply({ pendingCount: 1, items: [req] });
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("待你确认的一次性工具授权（1）");
    expect(within(sectionOf(dialog)).getByTestId(`capability-grant-countdown-${req.requestId}`).textContent).toMatch(/剩余 \d+ 秒/);
    await waitFor(() => expect(screen.queryByTestId("capability-grant-requests-section")).toBeNull(), { timeout: 4000 });
    expect(postCount()).toBe(0);
    expect(callsTo("GET", REQUESTS_PATH)).toHaveLength(1);
    expect(grantRequestRemainingSeconds("2026-01-01T00:00:00.000Z", Date.parse("2025-12-31T23:59:58.500Z"))).toBe(2);
    expect(grantRequestRemainingSeconds("not-a-date")).toBe(0);
    expect(grantRequestRemainingSeconds("2026-01-01T00:00:00.000Z", Date.parse("2026-01-01T00:00:00.000Z"))).toBe(0);
  });

  it("G07: a failed allow shows fixed inline error copy, no modal and no raw server text; the confirmation and row stay", async () => {
    const req = makeGrantRequest();
    env.requests = () => okReply({ pendingCount: 1, items: [req] });
    env.action = () => failReply(410, "GRANT_REQUEST_EXPIRED", "raw-provider-error <script>window.__grantPwned=1</script>");
    const { container } = renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("待你确认的一次性工具授权（1）");
    const row = rowOf(sectionOf(dialog), req.requestId);
    fireEvent.click(within(row).getByRole("button", { name: "允许一次" }));
    fireEvent.click(within(row).getByRole("button", { name: "确认允许一次" }));
    await within(dialog).findByText("这个能力授权申请已过期。");
    expect(dialog.textContent).not.toContain("raw-provider-error");
    expect(container.querySelector("script")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__grantPwned).toBeUndefined();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(within(dialog).getByRole("alert").textContent).toContain("这个能力授权申请已过期。");
    expect(within(row).getByText(CAPABILITY_GRANT_ALLOW_CONFIRM_TEXT)).toBeTruthy();
    expect(capabilityGrantRequestErrorText("GRANT_REQUEST_NOT_PENDING")).toBe("这个能力授权申请已不在待确认状态。");
    expect(capabilityGrantRequestErrorText("SOME_UNKNOWN")).toBe("能力授权申请操作未完成，请稍后重试。");
  });

  it("G08: idle time never auto-posts and never polls — no auto approval, no auto grant", async () => {
    env.requests = () => okReply({ pendingCount: 1, items: [makeGrantRequest()] });
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("待你确认的一次性工具授权（1）");
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(postCount()).toBe(0);
    expect(callsTo("GET", REQUESTS_PATH)).toHaveLength(1);
    expect(callsTo("GET", CAP_PATH)).toHaveLength(1);
    fireEvent.click(within(sectionOf(dialog)).getByRole("button", { name: "允许一次" }));
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(postCount()).toBe(0);
  });

  it("G09: pending-list load failure shows fixed inline copy (no modal) while the capability page still loads; 重试 only re-GETs", async () => {
    let attempts = 0;
    env.requests = () => {
      attempts += 1;
      return attempts === 1 ? failReply(500, "GRANT_REQUEST_STORAGE_FAILED", "raw-secret-load-error") : okReply({ pendingCount: 0, items: [] });
    };
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText(CAPABILITY_GRANT_LOAD_ERROR_TEXT);
    expect(dialog.textContent).not.toContain("raw-secret-load-error");
    expect(within(dialog).getByText("只读笔记")).toBeTruthy();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "重试" }));
    await waitFor(() => expect(callsTo("GET", REQUESTS_PATH)).toHaveLength(2));
    expect(postCount()).toBe(0);
    expect(screen.queryByText(CAPABILITY_GRANT_LOAD_ERROR_TEXT)).toBeNull();
  });

  it("G10: malformed list payload is a fixed load error; the whitelist picker drops every unknown secret field", async () => {
    env.requests = () => okReply({ pendingCount: 1, items: [{ requestId: "crq_bad_only" }] });
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText(CAPABILITY_GRANT_LOAD_ERROR_TEXT);
    expect(within(dialog).queryByTestId("capability-grant-requests-section")).toBeNull();
    const picked = pickToolCapabilityGrantRequest({ ...makeGrantRequest(), token: "sk-x", grantId: "grt_x" });
    expect(picked).not.toBeNull();
    expect(Object.keys(picked!).sort()).toEqual([
      "agentId", "callId", "capabilityId", "consumedAt", "decidedAt", "expiresAt", "grantExpiresAt",
      "requestId", "requestedAt", "scope", "sessionId", "state",
    ]);
    expect(JSON.stringify(picked)).not.toContain("sk-x");
    expect(JSON.stringify(picked)).not.toContain("grt_x");
    expect(pickToolCapabilityGrantRequest({ requestId: "crq_x" })).toBeNull();
  });

  it("G11: deciding one of two rows only removes that row and the visible count becomes 1", async () => {
    const a = makeGrantRequest();
    const b = makeGrantRequest({ requestId: "crq_ui_request_0002", callId: "call-2" });
    env.requests = () => okReply({ pendingCount: 2, items: [a, b] });
    env.action = (_requestId, action) => action === "allow" ? okReply({ ...a, state: "allowed", decidedAt: new Date().toISOString() }) : failReply(500, "UNEXPECTED_ACTION");
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("待你确认的一次性工具授权（2）");
    const section = sectionOf(dialog);
    const row = rowOf(section, a.requestId);
    fireEvent.click(within(row).getByRole("button", { name: "允许一次" }));
    fireEvent.click(within(row).getByRole("button", { name: "确认允许一次" }));
    await within(dialog).findByText("待你确认的一次性工具授权（1）");
    expect(screen.getByTestId("capability-grant-requests-section").querySelector(`[data-request-id="${a.requestId}"]`)).toBeNull();
    expect(screen.getByTestId("capability-grant-requests-section").querySelector(`[data-request-id="${b.requestId}"]`)).toBeTruthy();
  });

  it("G12: the in-flight guard sends only one POST for repeated confirm clicks and disables the buttons while busy", async () => {
    const req = makeGrantRequest();
    env.requests = () => okReply({ pendingCount: 1, items: [req] });
    let resolveAction: (value: FakeResult) => void = () => {};
    const pending = new Promise<FakeResult>((resolve) => { resolveAction = resolve; });
    env.action = () => pending;
    renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("待你确认的一次性工具授权（1）");
    const row = rowOf(sectionOf(dialog), req.requestId);
    fireEvent.click(within(row).getByRole("button", { name: "允许一次" }));
    fireEvent.click(within(row).getByRole("button", { name: "确认允许一次" }));
    await waitFor(() => expect(actionCalls("allow")).toHaveLength(1));
    const confirmButton = within(row).getByRole("button", { name: "确认允许一次" });
    expect(confirmButton.hasAttribute("disabled")).toBe(true);
    fireEvent.click(confirmButton);
    fireEvent.click(confirmButton);
    expect(actionCalls("allow")).toHaveLength(1);
    resolveAction(okReply({ ...req, state: "allowed", decidedAt: new Date().toISOString() }));
    await within(dialog).findByText(CAPABILITY_GRANT_ALLOWED_NOTICE);
  });

  it("G13: hostile strings in view fields render as literal text (no HTML execution)", async () => {
    const hostile = '<img src=x onerror="window.__grantPwned=1">';
    const req = makeGrantRequest({ scope: hostile, callId: "call-<b>x</b>" });
    env.requests = () => okReply({ pendingCount: 1, items: [req] });
    const { container } = renderCenter();
    const dialog = await openCenter();
    await within(dialog).findByText("待你确认的一次性工具授权（1）");
    const row = rowOf(sectionOf(dialog), req.requestId);
    expect(row.textContent).toContain(hostile);
    expect(container.querySelector("img")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__grantPwned).toBeUndefined();
  });
});
