// @vitest-environment jsdom
/**
 * AvatarSection interaction rules after owner feedback:
 *  - the existing runtime-placement choice (member already assigned to a remote station) is the
 *    single authorization; no manual member/node picker and no extra "avatar.use" grant UI;
 *  - a remote-placed member without persistent conversation gets one plain "开启持续对话" action
 *    that posts the existing endpoint provision flow using that already-chosen station;
 *  - names are friendly (project / bot / role / device), internal ids stay hidden;
 *  - retired records are folded into a closed archive section and excluded from the active count.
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
    ok, status,
    text: async () => JSON.stringify({
      ok, data: ok ? data : null,
      error: ok ? null : { code: "AVATAR_PROVISION_FAILED", message: "注入错误" },
      meta: { ts: new Date().toISOString(), durationMs: 1 },
    }),
  };
}

const emptyOverview = {
  enabled: true, endpoints: [], bridges: [], pendingBridges: [], pendingInboxCount: 0,
};

const emptyOptions = { enabled: true, memberships: [], nodes: [] };

const baseProps = {
  isActive: true,
  onOverviewChanged: () => {},
  onError: () => {},
  onNotice: () => {},
};

describe("AvatarSection 远端执行交互", () => {
  beforeEach(() => { clearSuperfishCache(); sessionStorage.clear(); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });

  it("shows friendly names, hides internal ids, folds retired records, and offers no manual bind/authorize controls", async () => {
    const overviewWithEndpoints = {
      ...emptyOverview,
      endpoints: [
        {
          endpoint: {
            endpointId: "ave_internal-secret-id", membershipId: "mem_1", projectId: "prj_1", nodeId: "stn_internal-id",
            avatarState: "idle", enabled: true, protocolVersion: 2, remoteSessionId: null, fencingToken: 1,
          },
          display: {
            projectName: "船长花园FDE", botName: "超级肥鱼", membershipTitle: "生产设备开发负责人",
            membershipRole: "leader", nodeName: "船长花园五只猫会议室",
          },
          displayState: "idle", enabled: true, activeJob: null, pendingBridgeCount: 0, pendingInboxCount: 0,
        },
        {
          endpoint: {
            endpointId: "ave_retired", membershipId: "mem_old", projectId: "prj_old", nodeId: "stn_internal-id",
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
      if (url === "/superfish/api/avatars/overview" && method === "GET") return Promise.resolve(jsonResponse(overviewWithEndpoints));
      if (url === "/superfish/api/avatars/bind-options" && method === "GET") return Promise.resolve(jsonResponse(emptyOptions));
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(createElement(AvatarSection, baseProps));

    expect(await screen.findByText("船长花园FDE · 超级肥鱼（生产设备开发负责人）")).toBeTruthy();
    expect(document.body.textContent ?? "").toContain("所在远程电脑：船长花园五只猫会议室");
    expect(screen.getByText(/已启用 1 个岗位/)).toBeTruthy();
    expect(screen.queryByText(/ave_internal-secret-id/)).toBeNull();
    expect(screen.queryByText(/stn_internal-id/)).toBeNull();
    // No member/node picker, no bind button and no extra "allow avatar use" authorization control.
    expect(screen.queryByRole("button", { name: /开通远端分身|准备驻点|绑定端点|允许.*使用|授权/ })).toBeNull();
    expect(screen.getByText(/不需要再在这里选择成员、绑定或额外授权/)).toBeTruthy();
    const summary = screen.getByText(/已退役记录（1）/);
    const details = summary.closest("details") as HTMLDetailsElement | null;
    expect(details).toBeTruthy();
    expect(details!.open).toBe(false);
    expect(screen.getByText("旧项目 · 超级肥鱼（旧岗位）").closest("details")).toBe(details);
  });

  it("only offers 开启持续对话 for members already placed at a remote station without persistent conversation", async () => {
    const options = {
      enabled: true,
      memberships: [
        {
          membershipId: "mem_remote", projectId: "prj_1", projectKey: "demo1", projectName: "演示项目",
          botId: "bot_1", botName: "演示 BOT", title: "执行成员", role: "worker",
          sessionUid: "ses_1", sessionTitle: "", runtimeNodeId: "node_1", runtimeNodeName: "演示驻点",
          endpointId: null, endpointState: null,
        },
        {
          membershipId: "mem_local", projectId: "prj_2", projectKey: "demo2", projectName: "本地岗位项目",
          botId: "bot_2", botName: "本地助手", title: "本地成员", role: "worker",
          sessionUid: "ses_2", sessionTitle: "", runtimeNodeId: null, runtimeNodeName: null,
          endpointId: null, endpointState: null,
        },
      ],
      nodes: [{
        nodeId: "node_1", name: "演示驻点", host: "10.0.0.5", sshUser: "avatar", port: 22,
        workDir: "D:\\stations\\avatar", profile: "avatar1b", enabled: true,
      }],
    };
    const posts: Array<Record<string, unknown>> = [];
    let overviewCalls = 0;
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<FakeResponse> => {
      const url = String(input);
      const method = String(init?.method ?? "GET").toUpperCase();
      if (url === "/superfish/api/avatars/overview" && method === "GET") {
        overviewCalls += 1;
        return Promise.resolve(jsonResponse(emptyOverview));
      }
      if (url === "/superfish/api/avatars/bind-options" && method === "GET") return Promise.resolve(jsonResponse(options));
      if (url === "/superfish/api/avatars/endpoints" && method === "POST") {
        posts.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Promise.resolve(jsonResponse({ endpoint: { endpointId: "ave_new" } }, 201));
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const onNotice = vi.fn();
    const onOverviewChanged = vi.fn();
    render(createElement(AvatarSection, { ...baseProps, onNotice, onOverviewChanged }));

    const start = await screen.findByRole("button", { name: "开启持续对话" }) as HTMLButtonElement;
    expect(screen.getByText(/演示项目 · 演示 BOT（执行成员） · 演示驻点/)).toBeTruthy();
    expect(screen.queryByText(/本地岗位项目/)).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({ membershipId: "mem_remote", nodeId: "node_1", provision: true });
    await waitFor(() => expect(onNotice).toHaveBeenCalledWith(expect.stringContaining("开启持续对话")));
    await waitFor(() => expect(overviewCalls).toBeGreaterThanOrEqual(2));
    expect(onOverviewChanged).toHaveBeenCalledTimes(1);
  });
});
