// @vitest-environment jsdom
/**
 * soul-s6: settings governance wrappers.
 * `PolicySettingsPanel` (global view reuses `PoliciesSection`; `botId` mode is a read-only
 * summary) and `CredentialSettingsPanel` (wraps the single `CredentialLibrary`).
 */
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PolicySettingsPanel } from "../src/client/components/governance/PolicySettingsPanel.tsx";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { CredentialSettingsPanel } from "../src/client/components/governance/CredentialSettingsPanel.tsx";
import { NavigatorProvider, type SuperfishNavigator } from "../src/client/platform/navigator.ts";
import { StudioContext } from "../src/client/atelier/studioContext.ts";
import type { PolicyDto } from "../src/client/api.ts";

// Async fetch-driven assertions can take several seconds under parallel test load.
// Keep every findBy*/waitFor default generous; explicit per-call timeouts still win.
configure({ asyncUtilTimeout: 8000 });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function ok(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function fail(code: string, message: string, status = 500): Response {
  return new Response(JSON.stringify({ ok: false, data: null, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type TestPolicy = PolicyDto & { readonly expiresAt?: string | null };

const POLICIES: TestPolicy[] = [
  {
    policyId: "pol-1",
    subjectKind: "bot",
    subjectId: "bot-9",
    capability: "memory.write",
    scopeKind: "global",
    scopeId: "*",
    effect: "allow",
    grantedBy: "owner",
    grantedAt: "2026-12-20T00:00:00.000Z",
    revokedAt: null,
    reason: "owner_policy_grant",
  },
  {
    policyId: "pol-2",
    subjectKind: "bot",
    subjectId: "bot-9",
    capability: "executor.outbound",
    scopeKind: "project",
    scopeId: "proj-01",
    effect: "deny",
    grantedBy: "owner",
    grantedAt: "2026-12-20T00:00:00.000Z",
    revokedAt: null,
    reason: "owner_policy_grant",
  },
  {
    policyId: "pol-3",
    subjectKind: "bot",
    subjectId: "bot-other",
    capability: "project.write",
    scopeKind: "global",
    scopeId: "*",
    effect: "allow",
    grantedBy: "owner",
    grantedAt: "2026-12-20T00:00:00.000Z",
    revokedAt: null,
    reason: null,
  },
  {
    policyId: "pol-4",
    subjectKind: "bot",
    subjectId: "bot-9",
    capability: "channel.send",
    scopeKind: "global",
    scopeId: "*",
    effect: "allow",
    grantedBy: "owner",
    grantedAt: "2026-12-20T00:00:00.000Z",
    revokedAt: "2026-12-21T00:00:00.000Z",
    reason: "owner_policy_revoke",
  },
  {
    policyId: "pol-5",
    subjectKind: "bot",
    subjectId: "bot-9",
    capability: "expired.capability",
    scopeKind: "global",
    scopeId: "*",
    effect: "allow",
    grantedBy: "owner",
    grantedAt: "2020-01-01T00:00:00.000Z",
    expiresAt: "2020-01-02T00:00:00.000Z",
    revokedAt: null,
    reason: "owner_policy_grant",
  },
  {
    policyId: "pol-6",
    subjectKind: "bot",
    subjectId: "bot-9",
    capability: "future.capability",
    scopeKind: "global",
    scopeId: "*",
    effect: "allow",
    grantedBy: "owner",
    grantedAt: "2026-12-20T00:00:00.000Z",
    expiresAt: "2099-01-01T00:00:00.000Z",
    revokedAt: null,
    reason: "owner_policy_grant",
  },
];

function makeNavigator(): SuperfishNavigator & { navigate: ReturnType<typeof vi.fn> } {
  return {
    navigate: vi.fn(),
    onNavigate: vi.fn(() => () => {}),
  } as unknown as SuperfishNavigator & { navigate: ReturnType<typeof vi.fn> };
}

function stubPolicies(handler?: (url: URL) => Response | Promise<Response> | undefined) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, "http://localhost");
    const custom = handler?.(url);
    if (custom !== undefined) return custom;
    if (url.pathname === "/superfish/api/policies") return ok(POLICIES);
    return fail("NOT_FOUND", `未模拟的接口：${url.pathname}`, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("PolicySettingsPanel", () => {
  it("不传 botId：单源挂载 PoliciesSection 并读取真实 /policies", async () => {
    const fetchMock = stubPolicies();
    render(
      <div>
        <PolicySettingsPanel className="自定义类" />
      </div>,
    );
    const panel = document.getElementById("bot-policy-panel");
    expect(panel).toBeTruthy();
    expect(panel?.className).toContain("sf-gov-policy");
    expect(panel?.className).toContain("自定义类");
    expect(document.querySelectorAll("#bot-policy-panel")).toHaveLength(1);
    expect(document.querySelector('[data-setting-anchor="bot-policy-panel"]')).toBe(panel);

    await screen.findByText("权限模拟测试");
    expect(screen.getAllByText("权限模拟测试")).toHaveLength(1);
    expect(screen.getByText("授权规则（6 条）")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalled();
    const firstUrl = fetchMock.mock.calls[0]?.[0];
    expect(String(firstUrl)).toBe("/superfish/api/policies");
  });

  it("全局策略读取失败 → role=alert + 重试，重试成功后展示真实规则", async () => {
    let failOnce = true;
    stubPolicies((url) => {
      if (url.pathname === "/superfish/api/policies" && failOnce) {
        return fail("POLICY_LIST_FAILED", "策略表暂时不可用", 500);
      }
      return undefined;
    });
    render(
      <FeedbackLayer>
        <PolicySettingsPanel />
      </FeedbackLayer>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("策略表暂时不可用");
    expect(screen.queryByText("权限模拟测试")).toBeNull();

    failOnce = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await screen.findByText("权限模拟测试");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("授权规则（6 条）")).toBeTruthy();
  });

  it("传 botId：只读摘要仅展示该伙伴生效规则（已吊销/已过期不出现），无写控件，可跳设置修改权限", async () => {
    stubPolicies();
    const nav = makeNavigator();
    render(
      <NavigatorProvider value={nav}>
        <PolicySettingsPanel botId="bot-9" />
      </NavigatorProvider>,
    );
    const panel = document.getElementById("bot-policy-panel")!;
    expect(panel.getAttribute("data-mode")).toBe("bot-summary");
    expect(document.querySelectorAll("#bot-policy-panel")).toHaveLength(1);
    expect(document.querySelector('[data-setting-anchor="bot-policy-panel"]')).toBe(panel);
    await screen.findByText("权限摘要（只读）");
    const list = await screen.findByRole("list", { name: "伙伴权限规则" });
    const rows = within(list).getAllByRole("listitem");
    // bot-9 共 5 条规则：1 条已吊销、1 条已过期 → 只展示 3 条生效规则；其它伙伴规则不出现
    expect(rows).toHaveLength(3);
    expect(within(list).getByText(/proj-01/)).toBeTruthy();
    expect(within(list).getByText(/future\.capability/)).toBeTruthy();
    expect(within(list).queryByText(/expired\.capability/)).toBeNull();
    expect(screen.queryByText(/expired\.capability/)).toBeNull();
    expect(screen.queryByText(/bot-other/)).toBeNull();
    expect(screen.queryByText("权限模拟测试")).toBeNull();
    expect(screen.queryByRole("button", { name: "添加规则" })).toBeNull();
    expect(screen.queryByRole("button", { name: "吊销" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "去设置修改权限" }));
    expect(nav.navigate).toHaveBeenCalledWith({
      type: "settings",
      section: "security",
      anchor: "bot-policy-panel",
    });
  });

  it("传 botId 但读取失败：role=alert 且不假报空规则", async () => {
    stubPolicies((url) =>
      url.pathname === "/superfish/api/policies" ? fail("POLICY_LIST_FAILED", "策略读取失败", 500) : undefined,
    );
    render(
      <FeedbackLayer>
        <PolicySettingsPanel botId="bot-9" />
      </FeedbackLayer>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("策略读取失败");
    expect(screen.queryByText("这位伙伴当前没有生效的权限规则。")).toBeNull();
  });
});

describe("CredentialSettingsPanel", () => {
  it("在 #credential-library 内挂载真实 CredentialLibrary 并读取全局凭据库", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, "http://localhost");
      if (url.pathname === "/superfish/api/library") {
        return ok({ items: [], projects: [], members: [], supported: true, sources: [] });
      }
      return fail("NOT_FOUND", `未模拟的接口：${url.pathname}`, 404);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<CredentialSettingsPanel className="凭据包装" />);
    const root = document.getElementById("credential-library");
    expect(root).toBeTruthy();
    expect(root?.className).toContain("sf-gov-credential");
    expect(root?.className).toContain("凭据包装");
    expect(document.querySelectorAll("#credential-library")).toHaveLength(1);
    expect(document.querySelector('[data-setting-anchor="credential-library"]')).toBe(root);

    // Real CredentialLibrary mounts its embedded library browser (no projectId → global credential library).
    await waitFor(() => {
      expect(root?.querySelector(".sf-library")).toBeTruthy();
    });
    await screen.findByText(/共 0 项凭证/);
    expect(screen.getByText("新增凭据")).toBeTruthy();
    expect(fetchMock.mock.calls.some((call) => String(call[0]) === "/superfish/api/library")).toBe(true);
  });

  it("壳 StudioContext(tab=settings) 下点击「查看明文」真实显示明文，不静默失败；卸载清理计时器", async () => {
    const revealSecret = "s6-demo-secret-visible";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, "http://localhost");
      if (url.pathname === "/superfish/api/library") {
        return ok({
          items: [CREDENTIAL_ITEM],
          projects: [],
          members: [],
          supported: true,
          sources: [],
        });
      }
      if (url.pathname === "/superfish/api/library/history") return ok([]);
      if (url.pathname === "/superfish/api/library/reads") return ok([]);
      if (url.pathname === "/superfish/api/library/warm") return ok({ warmed: true });
      if (url.pathname === "/superfish/api/library/reveal" && (init?.method ?? "GET").toUpperCase() === "POST") {
        return ok({ secret: revealSecret });
      }
      return fail("NOT_FOUND", `未模拟的接口：${url.pathname}`, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    const meet = vi.fn();
    const { container, unmount } = render(
      <StudioContext.Provider value={{ tab: "settings", meet }}>
        <CredentialSettingsPanel />
      </StudioContext.Provider>,
    );
    const revealButton = await screen.findByRole("button", { name: "查看明文" });
    fireEvent.click(revealButton);
    await waitFor(() => {
      expect(container.querySelector(".sfl-protected code")?.textContent).toBe(revealSecret);
    });
    const code = container.querySelector(".sfl-protected code") as HTMLElement;
    expect(code.hidden).toBe(false);
    expect(screen.getByRole("button", { name: "隐藏" })).toBeTruthy();
    expect(meet).not.toHaveBeenCalled();
    const revealCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes("/library/reveal")).length;
    expect(revealCalls).toBe(1);

    const clearSpy = vi.spyOn(window, "clearTimeout");
    unmount();
    expect(clearSpy).toHaveBeenCalled();
    expect(document.querySelector(".sfl-protected code")).toBeNull();
  });

  it("明文请求未返回时卸载组件会中止请求（AbortController 信号被 abort）", async () => {
    let revealSignal: AbortSignal | null | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, "http://localhost");
      if (url.pathname === "/superfish/api/library") {
        return ok({
          items: [CREDENTIAL_ITEM],
          projects: [],
          members: [],
          supported: true,
          sources: [],
        });
      }
      if (url.pathname === "/superfish/api/library/warm") return ok({ warmed: true });
      if (url.pathname === "/superfish/api/library/reveal") {
        return new Promise<Response>((_resolve, reject) => {
          revealSignal = init?.signal ?? null;
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        });
      }
      return fail("NOT_FOUND", `未模拟的接口：${url.pathname}`, 404);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { unmount } = render(
      <StudioContext.Provider value={{ tab: "settings", meet: vi.fn() }}>
        <CredentialSettingsPanel />
      </StudioContext.Provider>,
    );
    const revealButton = await screen.findByRole("button", { name: "查看明文" });
    fireEvent.click(revealButton);
    await waitFor(() => expect(revealSignal).toBeTruthy());
    expect(revealSignal?.aborted).toBe(false);
    unmount();
    expect(revealSignal?.aborted).toBe(true);
  });
});

const CREDENTIAL_ITEM = {
  id: "cred-s6-1",
  version: 1,
  kind: "credential" as const,
  title: "示例凭据",
  location: "example.test",
  account: "demo-account",
  environment: "",
  note: "",
  state: "active" as const,
  source: "owner" as const,
  sessionId: null,
  botId: null,
  updatedAt: "2026-12-30T00:00:00.000Z",
  links: [],
};
