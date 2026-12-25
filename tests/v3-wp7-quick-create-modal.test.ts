// @vitest-environment jsdom
/**
 * SAMPLE-2 front-end — QuickCreateBotModal + RuntimePicker tests.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QuickCreateBotModal } from "../src/client/bots/index.ts";
import { RuntimePicker } from "../src/client/runtime-picker/index.ts";
import { SAMPLE2_DEFAULT_RUNTIME_OPTIONS } from "../src/client/surface-dsh/sample2-defaults.ts";
import type { BotRuntimeRow } from "../src/client/surface-dsh/sample2-types.ts";

const CREATED_BOT: BotRuntimeRow = {
  botId: "bot_poster_alan",
  name: "海报设计师阿蓝",
  helmetColor: "#0ea5e9",
  sessionUid: "sess_poster_alan",
  deviceLabel: "远端工作站 WIN-STUDIO-02",
  agentLabel: "Codex CLI",
  modelLabel: "gpt-5.2-codex",
  status: "idle",
  currentTaskText: "等待新任务",
  runtimeSource: "explicit",
  runtimeSourceLabel: "会话显式设置",
  locationHint: "远端工作站",
};

function jsonReply(data: unknown): unknown {
  return {
    ok: true,
    status: 200,
    json: async () => ({ ok: true, data }),
    text: async () => JSON.stringify({ ok: true, data }),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("QuickCreateBotModal", () => {
  it("Q01: main surface has only 3 field groups; advanced inputs are not rendered before expanding", () => {
    render(
      createElement(QuickCreateBotModal, {
        open: true,
        onClose: () => {},
        projectKey: "proj_yanwen_ep3",
        initialOptions: SAMPLE2_DEFAULT_RUNTIME_OPTIONS,
      }),
    );
    expect(screen.getByLabelText("伙伴名字")).toBeTruthy();
    expect(screen.getByLabelText("一句话职责")).toBeTruthy();
    expect(screen.getByTestId("runtime-picker")).toBeTruthy();
    expect(within(screen.getByTestId("runtime-picker")).getAllByRole("combobox").length).toBe(3);
    expect(document.querySelectorAll("input").length).toBe(2);
    expect(screen.queryByLabelText("工作目录")).toBeNull();
    expect(screen.queryByLabelText("人格")).toBeNull();
    expect(screen.queryByLabelText("职能挂载")).toBeNull();

    const toggle = screen.getByTestId("quick-create-advanced-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(screen.getByLabelText("工作目录")).toBeTruthy();
    expect(screen.getByLabelText("人格")).toBeTruthy();
    expect(screen.getByLabelText("职能挂载")).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByLabelText("工作目录")).toBeNull();
  });

  it("Q02: choosing WIN-STUDIO-02 filters Agents to Codex CLI only and selects it; model list has follow-default", () => {
    render(
      createElement(QuickCreateBotModal, {
        open: true,
        onClose: () => {},
        projectKey: "proj_yanwen_ep3",
        initialOptions: SAMPLE2_DEFAULT_RUNTIME_OPTIONS,
      }),
    );
    const device = screen.getByTestId("runtime-device-select") as HTMLSelectElement;
    expect(Array.from(device.options).some((o) => (o.textContent ?? "").includes("WIN-STUDIO-02"))).toBe(true);
    fireEvent.change(device, { target: { value: "win_studio_02" } });
    const agent = screen.getByTestId("runtime-agent-select") as HTMLSelectElement;
    expect(Array.from(agent.options).map((o) => o.textContent)).toEqual(["Codex CLI"]);
    expect(agent.value).toBe("codex_cli");
    const model = screen.getByTestId("runtime-model-select") as HTMLSelectElement;
    const labels = Array.from(model.options).map((o) => o.textContent);
    expect(labels).toContain("跟随该 Agent 默认（可改）");
    expect(labels).toContain("gpt-5.2-codex");
  });

  it("Q03: create shows three-step progress, calls onCreated, and retry keeps the same clientRequestId", async () => {
    const postBodies: Record<string, unknown>[] = [];
    const onCreated = vi.fn();
    let statusCalls = 0;
    const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const parsed = new URL(typeof input === "string" ? input : input.toString(), "http://127.0.0.1");
      if (parsed.pathname.endsWith("/bots/quick-create")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postBodies.push(body);
        if (postBodies.length === 1) throw new Error("network down");
        return jsonReply({
          clientRequestId: body.clientRequestId,
          status: "running",
          steps: [
            { key: "create_profile", label: "建伙伴档案", state: "done" },
            { key: "bind_session", label: "绑定/拉起会话", state: "running" },
            { key: "join_roster", label: "加入项目花名册", state: "pending" },
          ],
        });
      }
      if (parsed.pathname.endsWith("/bots/quick-create-status")) {
        statusCalls += 1;
        return jsonReply({
          clientRequestId: postBodies[0]?.clientRequestId,
          status: "succeeded",
          steps: [
            { key: "create_profile", label: "建伙伴档案", state: "done" },
            { key: "bind_session", label: "绑定/拉起会话", state: "done" },
            { key: "join_roster", label: "加入项目花名册", state: "done" },
          ],
          bot: CREATED_BOT,
        });
      }
      throw new Error("unexpected url " + parsed.pathname);
    });
    vi.stubGlobal("fetch", fake);

    render(
      createElement(QuickCreateBotModal, {
        open: true,
        onClose: () => {},
        projectKey: "proj_yanwen_ep3",
        initialOptions: SAMPLE2_DEFAULT_RUNTIME_OPTIONS,
        pollIntervalMs: 5,
        onCreated,
      }),
    );
    fireEvent.change(screen.getByLabelText("伙伴名字"), { target: { value: "海报设计师阿蓝" } });
    fireEvent.change(screen.getByLabelText("一句话职责"), { target: { value: "负责第 3 集宣传海报与封面图设计" } });
    fireEvent.change(screen.getByTestId("runtime-device-select"), { target: { value: "win_studio_02" } });
    await waitFor(() => expect((screen.getByTestId("runtime-agent-select") as HTMLSelectElement).value).toBe("codex_cli"));

    fireEvent.click(screen.getByTestId("quick-create-submit"));
    await waitFor(() => expect(screen.getByTestId("quick-create-error")).toBeTruthy());
    expect(screen.getByTestId("quick-create-steps")).toBeTruthy();
    expect(screen.getByTestId("quick-create-step-create_profile")).toBeTruthy();
    expect(screen.getByTestId("quick-create-step-bind_session")).toBeTruthy();
    expect(screen.getByTestId("quick-create-step-join_roster")).toBeTruthy();

    fireEvent.click(screen.getByTestId("quick-create-submit"));
    await waitFor(() => expect(postBodies.length).toBe(2));
    expect(postBodies[0].clientRequestId).toBe(postBodies[1].clientRequestId);
    expect(postBodies[1].name).toBe("海报设计师阿蓝");
    expect(postBodies[1].responsibility).toBe("负责第 3 集宣传海报与封面图设计");
    expect(postBodies[1].deviceId).toBe("win_studio_02");
    expect(postBodies[1].agentId).toBe("codex_cli");
    expect(postBodies[1].projectKey).toBe("proj_yanwen_ep3");
    expect(typeof postBodies[1].clientRequestId).toBe("string");
    expect((postBodies[1].clientRequestId as string).length).toBeGreaterThan(4);

    await waitFor(() => {
      expect(screen.getByTestId("quick-create-success")).toBeTruthy();
      expect(onCreated).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId("quick-create-success").textContent).toContain("已绑定到项目受管席位");
    expect(onCreated.mock.calls[0][0].name).toBe("海报设计师阿蓝");
    expect(statusCalls).toBeGreaterThan(0);
    await waitFor(() =>
      expect(screen.getByTestId("quick-create-step-join_roster").getAttribute("data-state")).toBe("done"),
    );
  });
});

describe("RuntimePicker", () => {
  it("Q04: source label switches between inherited and explicit; options load from GET /runtime-options", async () => {
    const fetchMock = vi.fn(async () => jsonReply({ options: SAMPLE2_DEFAULT_RUNTIME_OPTIONS }));
    vi.stubGlobal("fetch", fetchMock);
    const view = render(createElement(RuntimePicker, { source: "inherited", apiBase: "/superfish/api/v3" }));
    await waitFor(() =>
      expect(screen.getByTestId("runtime-device-select").querySelectorAll("option").length).toBeGreaterThan(0),
    );
    expect(screen.getByTestId("runtime-source-label").textContent).toBe("继承自会话设置");
    const calledUrl = String(fetchMock.mock.calls[0]?.[0] ?? "");
    expect(calledUrl).toContain("/superfish/api/v3/runtime-options");
    view.rerender(createElement(RuntimePicker, { source: "explicit", apiBase: "/superfish/api/v3" }));
    expect(screen.getByTestId("runtime-source-label").textContent).toBe("显式指定（覆盖伙伴默认偏好）");
  });
});
