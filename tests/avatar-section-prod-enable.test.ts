// @vitest-environment jsdom
/**
 * AvatarSection product-enable UI shape: member + enabled-node pickers, default-checked
 * "install/update station components" action, POST /avatars/endpoints {membershipId,nodeId,provision:true},
 * success refresh / error surfacing, and empty-candidate hints. Only global fetch is stubbed; the
 * real component and fetchSuperfish transport are exercised.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { AvatarSection } from "../src/client/pages/settings/AvatarSection.tsx";

interface FakeResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}

function jsonResponse(data: unknown, status = 200): FakeResponse {
  const ok = status >= 200 && status < 300;
  return {
    ok,
    status,
    text: async () => JSON.stringify({
      ok,
      data: ok ? data : null,
      error: ok ? null : { code: "AVATAR_PROVISION_FAILED", message: "驻点组件安装失败：注入错误" },
      meta: { ts: new Date().toISOString(), durationMs: 1 },
    }),
  };
}

const overview = {
  enabled: true,
  endpoints: [],
  bridges: [],
  pendingBridges: [],
  pendingInboxCount: 0,
};

const bindOptions = {
  enabled: true,
  memberships: [{
    membershipId: "mem_1", projectId: "prj_1", projectKey: "demo", projectName: "演示项目",
    botId: "bot_1", botName: "演示 BOT", title: "执行成员", role: "worker",
    sessionUid: "ses_1", sessionTitle: "演示会话", runtimeNodeId: null, runtimeNodeName: null,
    endpointId: null, endpointState: null,
  }],
  nodes: [{
    nodeId: "node_1", name: "演示驻点", host: "10.0.0.5", sshUser: "avatar", port: 22,
    workDir: "D:\\stations\\avatar", profile: "avatar1b", enabled: true,
  }],
};

const baseProps = {
  isActive: true,
  onOverviewChanged: () => {},
  onError: () => {},
  onNotice: () => {},
};

type FetchMock = ReturnType<typeof vi.fn>;

function stubFetch(overrides: {
  readonly options?: typeof bindOptions;
  readonly failPost?: boolean;
} = {}): { fetchMock: FetchMock; posts: Array<{ url: string; method: string; body: Record<string, unknown> }>; overviewCalls: () => number } {
  let overviewCount = 0;
  const posts: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<FakeResponse> => {
    const url = String(input);
    const method = String(init?.method ?? "GET").toUpperCase();
    if (url === "/superfish/api/avatars/overview" && method === "GET") {
      overviewCount += 1;
      return Promise.resolve(jsonResponse(overview));
    }
    if (url === "/superfish/api/avatars/bind-options" && method === "GET") {
      return Promise.resolve(jsonResponse(overrides.options ?? bindOptions));
    }
    if (url === "/superfish/api/avatars/endpoints" && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      posts.push({ url, method, body });
      if (overrides.failPost) return Promise.resolve(jsonResponse(null, 502));
      return Promise.resolve(jsonResponse({ endpoint: { endpointId: "ave_new" } }, 201));
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, posts, overviewCalls: () => overviewCount };
}

beforeEach(() => {
  clearSuperfishCache();
  sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("AvatarSection 准备驻点并绑定端点", () => {
  it("shows default-checked component install checkbox and posts {membershipId,nodeId,provision:true}, then refreshes overview", async () => {
    const { posts, overviewCalls } = stubFetch();
    const onNotice = vi.fn();
    const onError = vi.fn();
    const onOverviewChanged = vi.fn();
    render(createElement(AvatarSection, { ...baseProps, onNotice, onError, onOverviewChanged }));

    const memberTrigger = await screen.findByRole("button", { name: "选择要让哪个岗位开通远端分身" });
    const nodeTrigger = screen.getByRole("button", { name: "选择替它干活的远程电脑" });
    await waitFor(() => expect(memberTrigger.textContent ?? "").toContain("演示项目 · 演示 BOT · 执行成员"));
    expect(nodeTrigger.textContent ?? "").toBe("演示驻点");
    expect(nodeTrigger.textContent ?? "").not.toContain("10.0.0.5");
    expect(nodeTrigger.textContent ?? "").not.toContain("avatar1b");
    const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
    expect(checkbox.checked).toBe(true);
    expect(screen.getByText(/自动安装或更新这台远程电脑上的运行组件/)).toBeTruthy();

    const submit = await screen.findByRole("button", { name: "开通远端分身" }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.url).toBe("/superfish/api/avatars/endpoints");
    expect(posts[0]!.method).toBe("POST");
    expect(posts[0]!.body).toEqual({ membershipId: "mem_1", nodeId: "node_1", provision: true });
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("开通成功")));
    await waitFor(() => expect(overviewCalls()).toBeGreaterThanOrEqual(2));
    expect(onError.mock.calls.every((args) => args[0] === null)).toBe(true);
    expect(onOverviewChanged).toHaveBeenCalledTimes(1);
  });

  it("unchecking component install still sends provision:false for the legacy probe+bind path", async () => {
    const { posts } = stubFetch();
    render(createElement(AvatarSection, baseProps));
    const checkbox = await screen.findByRole("checkbox") as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(false);
    const submit = screen.getByRole("button", { name: "开通远端分身" }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]!.body).toEqual({ membershipId: "mem_1", nodeId: "node_1", provision: false });
  });

  it("surfaces the server error to onError when provisioning fails", async () => {
    const { posts } = stubFetch({ failPost: true });
    const onError = vi.fn();
    render(createElement(AvatarSection, { ...baseProps, onError }));
    const submit = await screen.findByRole("button", { name: "开通远端分身" }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(posts).toHaveLength(1));
    await waitFor(() => expect(onError).toHaveBeenCalledWith({
      code: "AVATAR_PROVISION_FAILED", message: "驻点组件安装失败：注入错误",
    }));
  });

  it("shows explicit empty-candidate hints and disables submit when no member/node is available", async () => {
    stubFetch({ options: { enabled: true, memberships: [], nodes: [] } });
    render(createElement(AvatarSection, baseProps));
    expect(await screen.findByText(/当前没有可开通的岗位/)).toBeTruthy();
    expect(screen.getByText(/当前没有可用的远程电脑/)).toBeTruthy();
    const button = screen.getByRole("button", { name: "开通远端分身" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("shows friendly project/role/device names on bound cards and hides internal ids", async () => {
    const overviewWithEndpoint = {
      ...overview,
      endpoints: [{
        endpoint: {
          endpointId: "ave_internal-secret-id", membershipId: "mem_1", projectId: "prj_1", nodeId: "stn_internal-id",
          avatarState: "idle", enabled: true, protocolVersion: 2, remoteSessionId: null, fencingToken: 1,
        },
        display: {
          projectName: "言纹", botName: "超级肥鱼", membershipTitle: "项目经理",
          membershipRole: "pm", nodeName: "船长花园五只猫会议室",
        },
        displayState: "idle", enabled: true, activeJob: null, pendingBridgeCount: 0, pendingInboxCount: 0,
      }],
    };
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<FakeResponse> => {
      const url = String(input);
      const method = String(init?.method ?? "GET").toUpperCase();
      if (url === "/superfish/api/avatars/overview" && method === "GET") return Promise.resolve(jsonResponse(overviewWithEndpoint));
      if (url === "/superfish/api/avatars/bind-options" && method === "GET") return Promise.resolve(jsonResponse(bindOptions));
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(AvatarSection, baseProps));
    expect(await screen.findByText("言纹 · 超级肥鱼（项目经理）")).toBeTruthy();
    expect(screen.getByText(/派驻设备：船长花园五只猫会议室/)).toBeTruthy();
    expect(screen.queryByText(/ave_internal-secret-id/)).toBeNull();
    expect(screen.queryByText(/stn_internal-id/)).toBeNull();
  });

  it("lets the owner search the member menu and keeps only matching options", async () => {
    const optionsWithTwo = {
      ...bindOptions,
      memberships: [
        bindOptions.memberships[0],
        {
          membershipId: "mem_2", projectId: "prj_2", projectKey: "other", projectName: "另一个项目",
          botId: "bot_2", botName: "小助手", title: "测试负责人", role: "leader",
          sessionUid: "ses_2", sessionTitle: "", runtimeNodeId: "node_1", runtimeNodeName: "演示驻点",
          endpointId: null, endpointState: null,
        },
      ],
    };
    stubFetch({ options: optionsWithTwo });
    render(createElement(AvatarSection, baseProps));
    const trigger = await screen.findByRole("button", { name: "选择要让哪个岗位开通远端分身" });
    fireEvent.click(trigger);
    const search = await screen.findByPlaceholderText("输入项目、助手或岗位名称搜索…");
    fireEvent.change(search, { target: { value: "另一个" } });
    await waitFor(() => expect(screen.queryByRole("option", { name: /演示项目/ })).toBeNull());
    expect(screen.getByRole("option", { name: /另一个项目/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /另一个项目/ }));
    await waitFor(() => expect(trigger.textContent ?? "").toContain("另一个项目 · 小助手 · 测试负责人"));
  });

  it("hides retired avatars from the main list and folds them into a closed archive section", async () => {
    const overviewWithRetired = {
      ...overview,
      endpoints: [
        {
          endpoint: {
            endpointId: "ave_active", membershipId: "mem_1", projectId: "prj_1", nodeId: "node_1",
            avatarState: "idle", enabled: true, protocolVersion: 2, remoteSessionId: null, fencingToken: 1,
          },
          display: {
            projectName: "在用项目", botName: "超级肥鱼", membershipTitle: "项目经理",
            membershipRole: "pm", nodeName: "船长花园五只猫会议室",
          },
          displayState: "idle", enabled: true, activeJob: null, pendingBridgeCount: 0, pendingInboxCount: 0,
        },
        {
          endpoint: {
            endpointId: "ave_retired", membershipId: "mem_old", projectId: "prj_old", nodeId: "node_1",
            avatarState: "retired", enabled: false, protocolVersion: 2, remoteSessionId: null, fencingToken: 1,
          },
          display: {
            projectName: "旧项目", botName: "超级肥鱼", membershipTitle: "旧岗位",
            membershipRole: "worker", nodeName: "船长花园五只猫会议室",
          },
          displayState: "retired", enabled: false, activeJob: null, pendingBridgeCount: 0, pendingInboxCount: 0,
        },
      ],
    };
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<FakeResponse> => {
      const url = String(input);
      const method = String(init?.method ?? "GET").toUpperCase();
      if (url === "/superfish/api/avatars/overview" && method === "GET") return Promise.resolve(jsonResponse(overviewWithRetired));
      if (url === "/superfish/api/avatars/bind-options" && method === "GET") return Promise.resolve(jsonResponse(bindOptions));
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(AvatarSection, baseProps));
    expect(await screen.findByText("在用项目 · 超级肥鱼（项目经理）")).toBeTruthy();
    const summary = screen.getByText(/已退役的分身（1）/);
    const details = summary.closest("details") as HTMLDetailsElement | null;
    expect(details).toBeTruthy();
    expect(details!.open).toBe(false);
    expect(screen.getByText("旧项目 · 超级肥鱼（旧岗位）").closest("details")).toBe(details);
    expect(screen.queryByText(/ave_retired/)).toBeNull();
    expect(screen.getByText(/已开通 1 个岗位/)).toBeTruthy();
  });
});
