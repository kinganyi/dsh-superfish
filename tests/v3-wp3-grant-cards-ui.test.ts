// @vitest-environment jsdom
/**
 * SEC-T11 (P0-12) — CapabilityGrantRequests UI regressions (jsdom, real render).
 *
 * Reproduces the two P0-12 front-end defects and proves the fixes:
 *  - `capabilities={[]}` used to leave the capability name map empty, so every row showed the
 *    same wrong fallback name "超级肥鱼运行状态（只读）". The component now fetches the real
 *    registry list itself and shows three distinct human names.
 *  - with ONE pending request the old 1s interval stopped polling (`if (!hasPendingRef.current)`),
 *    so a second request that arrived later never showed. The new cadence is 2s while pending
 *    (15s idle heartbeat), pauses while the document is hidden, and refreshes immediately when
 *    visible again.
 *
 * Only `globalThis.fetch` is mocked; the real client and component code runs.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import {
  CAPABILITY_GRANT_IDLE_POLL_MS,
  CAPABILITY_GRANT_NAME_UNKNOWN_TEXT,
  CAPABILITY_GRANT_PENDING_POLL_MS,
  CAPABILITY_GRANT_REGISTRY_ERROR_TEXT,
  CapabilityGrantRequestsSection,
  CapabilityGrantRequestsView,
  capabilityGrantPollDelayMs,
  clearCapabilityGrantRegistryCache,
} from "../src/client/companion/CapabilityGrantRequests.tsx";
import type {
  ToolCapabilitiesLimitsDto,
  ToolCapabilitiesSnapshotDto,
  ToolCapabilityDto,
  ToolCapabilityGrantRequestDto,
} from "../src/client/companion/tool-capabilities-client.ts";

const CAP_PATH = "/superfish/api/companion/tool-capabilities";
const REQUESTS_PATH = `${CAP_PATH}/owner/requests`;

const META = { ts: "2026-12-24T00:00:00.000Z", durationMs: 1 } as const;
const LIMITS: ToolCapabilitiesLimitsDto = {
  maxScopes: 32, scopeMaxChars: 128, maxCallsPerWindow: 1000, windowSecondsMax: 86400,
  noteMaxChars: 500, pageDefaultLimit: 20, pageMaxLimit: 50,
};

interface FakeResult { readonly status: number; readonly body: unknown }
interface CapturedRequest { readonly url: string; readonly method: string }

function envelope(data: unknown): unknown {
  return { ok: true, data, error: null, meta: META };
}
function okReply(data: unknown): FakeResult {
  return { status: 200, body: envelope(data) };
}
function failReply(status: number, code: string): FakeResult {
  return { status, body: { ok: false, data: null, error: { code, message: code }, meta: META } };
}

function makeCapability(id: string, displayName: string, displayNameZh?: string): ToolCapabilityDto {
  return {
    id,
    stableKey: `fixture:${id}`,
    displayName,
    ...(displayNameZh === undefined ? {} : { displayNameZh }),
    description: `${displayName} 的用途说明`,
    source: "plugin",
    sourceRef: "fixture://cap",
    riskClass: "read",
    effectKind: "none_read",
    idempotent: true,
    productionReady: true,
    manifestEnabled: true,
    riskFloor: "owner_confirm",
    registeredAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    ownerConfig: null,
  };
}

function makeRequest(
  n: number,
  capabilityId: string,
  overrides: Partial<ToolCapabilityGrantRequestDto> = {},
): ToolCapabilityGrantRequestDto {
  const now = Date.now();
  return {
    requestId: `crq_p0_ui_${n}`,
    capabilityId,
    scope: `fixture:${capabilityId}:read`,
    callId: `call-p0-${n}`,
    agentId: `agent-p0-${n}`,
    sessionId: `sess-p0-${n}`,
    requestedAt: new Date(now - 1_000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    state: "pending",
    decidedAt: null,
    grantExpiresAt: null,
    consumedAt: null,
    ...overrides,
  };
}

const CAPS: ToolCapabilityDto[] = [
  makeCapability("cp_p0_alpha", "project_list", "查看项目清单"),
  makeCapability("cp_p0_beta", "读取笔记内容"),
  makeCapability("cp_p0_gamma", "发送日程邀请"),
];

const env = {
  calls: [] as CapturedRequest[],
  snapshot: ((): FakeResult => okReply({ capabilities: CAPS, limits: LIMITS })) as () => FakeResult,
  requests: ((): FakeResult => okReply({ pendingCount: 0, items: [] })) as () => FakeResult,
};

function pathOf(url: string): string {
  return new URL(url, "http://127.0.0.1").pathname;
}
function countCalls(method: string, path: string): number {
  return env.calls.filter((call) => call.method === method && pathOf(call.url) === path).length;
}

// Production mounts the section under a root FeedbackLayer (src/client/index.tsx) and SfDialog
// supplies its own layer inside dialogs. FeedbackCard only portals its alert/status card into an
// existing layer host (Feedback.tsx:147), so mount the bare section/view inside the real layer —
// no fake layer and no Feedback mock; UI-4 then gets the real error card, alert role and retry.
function renderWithFeedbackLayer(element: ReactElement) {
  return render(createElement(FeedbackLayer, null, element));
}

function installFetch(): void {
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    env.calls.push({ url, method });
    let result: FakeResult;
    if (pathOf(url) === CAP_PATH && method === "GET") result = env.snapshot();
    else if (pathOf(url) === REQUESTS_PATH && method === "GET") result = env.requests();
    else result = failReply(404, "TEST_UNHANDLED");
    const text = JSON.stringify(result.body);
    return { ok: result.status >= 200 && result.status < 300, status: result.status, text: async () => text } as unknown as Response;
  });
  vi.stubGlobal("fetch", fake);
}

beforeEach(() => {
  clearCapabilityGrantRegistryCache();
  env.calls = [];
  env.snapshot = () => okReply({ capabilities: CAPS, limits: LIMITS });
  env.requests = () => okReply({ pendingCount: 0, items: [] });
  installFetch();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearCapabilityGrantRegistryCache();
  delete (document as unknown as Record<string, unknown>)["visibilityState"];
});

describe("SEC-T11 CapabilityGrantRequests UI", () => {
  it("UI-1: capabilities={[]} → component self-fetches the registry → all 3 pending rows show 3 distinct real human names", async () => {
    const requests = [
      makeRequest(1, "cp_p0_alpha"),
      makeRequest(2, "cp_p0_beta"),
      makeRequest(3, "cp_p0_gamma"),
    ];
    env.requests = () => okReply({ pendingCount: 3, items: requests });

    const { container } = renderWithFeedbackLayer(createElement(CapabilityGrantRequestsSection, {
      capabilities: [],
      onNotice: () => {},
    }));

    await screen.findByText("待你确认的一次性工具授权（3）");
    await waitFor(() => expect(screen.getByText("查看项目清单")).toBeTruthy());
    expect(screen.getByText("读取笔记内容")).toBeTruthy();
    expect(screen.getByText("发送日程邀请")).toBeTruthy();
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByText("超级肥鱼运行状态（只读）")).toBeNull();
    expect(container.textContent).not.to.match(/sessionId|callId/);
    expect(container.textContent).not.toContain("sess-p0");
    expect(countCalls("GET", CAP_PATH)).toBeGreaterThanOrEqual(1);
    expect(countCalls("GET", REQUESTS_PATH)).toBeGreaterThanOrEqual(1);
  });

  it("UI-2: one pending does NOT stop polling — a second request arriving later is still fetched and shown", async () => {
    const first = makeRequest(1, "cp_p0_alpha");
    const second = makeRequest(2, "cp_p0_beta");
    let requestCalls = 0;
    env.requests = () => {
      requestCalls += 1;
      if (requestCalls === 1) return okReply({ pendingCount: 1, items: [first] });
      return okReply({ pendingCount: 2, items: [first, second] });
    };

    renderWithFeedbackLayer(createElement(CapabilityGrantRequestsSection, { capabilities: [], onNotice: () => {} }));
    await screen.findByText("查看项目清单");
    expect(screen.queryByText("读取笔记内容")).toBeNull();

    await waitFor(() => expect(screen.getByText("读取笔记内容")).toBeTruthy(), { timeout: 4_500 });
    expect(requestCalls).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("UI-3: document.hidden pauses polling; becoming visible again fetches immediately", async () => {
    env.requests = () => okReply({ pendingCount: 1, items: [makeRequest(1, "cp_p0_alpha")] });
    renderWithFeedbackLayer(createElement(CapabilityGrantRequestsSection, { capabilities: [], onNotice: () => {} }));
    await screen.findByText("查看项目清单");
    const before = countCalls("GET", REQUESTS_PATH);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((resolve) => setTimeout(resolve, 2_300));
    expect(countCalls("GET", REQUESTS_PATH)).toBe(before);

    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(countCalls("GET", REQUESTS_PATH)).toBeGreaterThan(before), { timeout: 2_000 });
  });

  it("UI-4: a failed registry fetch shows an honest error + retry, never a wrong capability name", async () => {
    env.requests = () => okReply({ pendingCount: 1, items: [makeRequest(1, "cp_p0_alpha")] });
    env.snapshot = () => failReply(500, "TRANSIENT");
    renderWithFeedbackLayer(createElement(CapabilityGrantRequestsSection, { capabilities: [], onNotice: () => {} }));

    await screen.findByText(CAPABILITY_GRANT_REGISTRY_ERROR_TEXT);
    expect(screen.getByRole("alert").textContent).toContain(CAPABILITY_GRANT_REGISTRY_ERROR_TEXT);
    expect(screen.getByText(CAPABILITY_GRANT_NAME_UNKNOWN_TEXT)).toBeTruthy();
    expect(screen.queryByText("超级肥鱼运行状态（只读）")).toBeNull();

    env.snapshot = () => okReply({ capabilities: CAPS, limits: LIMITS });
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("查看项目清单");
  });

  it("UI-5: CapabilityGrantRequestsView exports density full/compact and the poll cadence constants", async () => {
    env.requests = () => okReply({ pendingCount: 1, items: [makeRequest(1, "cp_p0_alpha")] });
    const { container } = renderWithFeedbackLayer(createElement(CapabilityGrantRequestsView, { density: "compact", capabilities: CAPS }));
    await screen.findByText("查看项目清单");
    const section = container.querySelector('[data-testid="capability-grant-requests-section"]');
    expect(section?.getAttribute("data-density")).toBe("compact");
    expect(capabilityGrantPollDelayMs(1)).toBe(CAPABILITY_GRANT_PENDING_POLL_MS);
    expect(capabilityGrantPollDelayMs(0)).toBe(CAPABILITY_GRANT_IDLE_POLL_MS);
    expect(CAPABILITY_GRANT_PENDING_POLL_MS).toBe(2000);
    expect(CAPABILITY_GRANT_IDLE_POLL_MS).toBe(15000);
  });
});
