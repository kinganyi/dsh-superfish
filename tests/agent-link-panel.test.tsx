// @vitest-environment jsdom
/**
 * Agent Link panel contract tests (all fixtures are synthetic; no real accounts, chats or desktop).
 * Covers the real /superfish/api/agent-links/* network envelope, explicit-action gating, stale
 * response disposal, capability evidence rendering and failure/negative paths.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { AgentLinkPanel } from "../src/client/agent-link/AgentLinkPanel.tsx";
import { AgentLinkSettings } from "../src/client/agent-link/AgentLinkSettings.tsx";
import type {
  LinkApp,
  LinkBinding,
  LinkCapabilities,
  LinkEntry,
  LinkTarget,
} from "../src/client/agent-link/api.ts";
import type { LinkCatalog, LinkDevice } from "../src/client/agent-link/api.ts";
import { RuntimeProbePanel } from "../src/client/pages/settings/w3-storage/RuntimeProbePanel.tsx";
import { SidebarRailView } from "../src/client/sidebar-rail/view.tsx";
import { createInitialRailState, type SidebarRailState } from "../src/client/sidebar-rail/state.ts";
import type { SidebarRailStore } from "../src/client/sidebar-rail/store-types.ts";

const originalFetch = globalThis.fetch;
let calls: Call[] = [];

interface Call {
  readonly method: string;
  readonly path: string;
  readonly search: URLSearchParams;
  readonly body: any;
}

beforeEach(() => {
  calls = [];
  clearSuperfishCache();
});
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  clearSuperfishCache();
});

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}
function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-28T00:00:00.000Z", durationMs: 1 } });
}
function apiFail(message: string, code = "TEST_FAIL", status = 400): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-28T00:00:00.000Z", durationMs: 1 } }, status);
}
function installFetch(handler: (call: Call) => Response | Promise<Response> | undefined): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const url = new URL(raw, "http://localhost");
    let body: any = null;
    if (typeof init?.body === "string") {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const call: Call = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      search: url.searchParams,
      body,
    };
    calls.push(call);
    return handler(call) ?? apiFail(`unhandled ${call.method} ${url.pathname}`, "NOT_FOUND", 404);
  }) as unknown as typeof fetch;
}
function linkCalls(): Call[] {
  return calls.filter((call) => call.path.startsWith("/superfish/api/agent-links/"));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const DEVICES: readonly LinkDevice[] = [
  { deviceId: "local", label: "本机", online: true },
  { deviceId: "dev-2", label: "工作室电脑", online: true },
  { deviceId: "dev-off", label: "离线电脑", online: false },
];

function makeCaps(overrides: Partial<LinkCapabilities> = {}): LinkCapabilities {
  return {
    tiers: { sidebar: "available", background: "unsupported", task: "unknown", connector: "setup" },
    create: true,
    resume: true,
    context: true,
    observe: true,
    models: ["gpt-5", "gpt-5-mini"],
    ...overrides,
  };
}

function makeEntry(app: LinkApp, overrides: Partial<LinkEntry> & { readonly deviceId?: string } = {}): LinkEntry {
  const { deviceId = "local", ...rest } = overrides;
  const base: LinkEntry = {
    app,
    installed: true,
    executable: `C:\\Apps\\${app}\\run.exe`,
    dataDir: `C:\\Data\\${app}`,
    detail: "可信驱动已读取",
    version: "1.2.3",
    capabilities: makeCaps(),
    scope: { app, deviceId, profileId: `prof-${app}`, workspace: `C:\\Work\\${deviceId}\\${app}` },
    recommended: "sidebar",
  };
  return { ...base, ...rest };
}

function defaultEntries(deviceId = "local"): LinkEntry[] {
  return [
    makeEntry("dsh", { deviceId }),
    makeEntry("chatgpt", { deviceId }),
    makeEntry("codex", {
      deviceId,
      capabilities: makeCaps({
        tiers: { sidebar: "unsupported", background: "available", task: "available", connector: "setup" },
        models: ["codex-1"],
      }),
      recommended: "background",
    }),
    makeEntry("antigravity", { deviceId, installed: false, executable: null, dataDir: null, detail: "未找到安装位置", scope: null }),
    makeEntry("workbuddy", {
      deviceId,
      capabilities: makeCaps({ tiers: { sidebar: "unknown", background: "available", task: "unsupported", connector: "unknown" } }),
      recommended: "sidebar",
    }),
    makeEntry("zcode", {
      deviceId,
      capabilities: makeCaps({ tiers: { sidebar: "available", background: "unknown", task: "available", connector: "setup" } }),
      recommended: "connector",
    }),
  ];
}

function catalogFor(deviceId = "local", overrides: Partial<LinkCatalog> = {}): LinkCatalog {
  return {
    devices: DEVICES,
    entries: defaultEntries(deviceId),
    directReady: true,
    commandReady: true,
    ...overrides,
  };
}

function makeBinding(overrides: Partial<LinkBinding> = {}): LinkBinding {
  return {
    app: "chatgpt",
    deviceId: "local",
    profileId: "prof-chatgpt",
    workspace: "C:\\Work\\local\\chatgpt",
    sessionUid: "sess-1",
    generation: 7,
    title: "方案评审",
    nativeId: "native-abc",
    tier: "sidebar",
    mode: "command",
    keepContext: true,
    status: "ready",
    ...overrides,
  };
}

function askPanel(sessionUid: string, binding: LinkBinding | null = null, catalog: LinkCatalog = catalogFor("local")): ReturnType<typeof installFetch> {
  installFetch((call) => {
    if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalog);
    if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding });
    return undefined;
  });
}

describe("AgentLinkSettings 本机发现", () => {
  it("进入只 GET catalog（无 POST）；应用层只列 5 款，ChatGPT 分列子能力，四档证据与不可用原因可见", async () => {
    installFetch((call) => {
      if (call.path === "/superfish/api/agent-links/catalog") return apiOk(catalogFor("local"));
      return undefined;
    });
    render(<AgentLinkSettings isActive />);
    await waitFor(() => expect(screen.getByLabelText("ChatGPT 探测结果")).toBeTruthy());

    // Exactly five application-level cards; Codex is a ChatGPT sub-capability, not a sixth app.
    expect(document.querySelectorAll('[aria-label$=" 探测结果"]').length).toBe(5);
    for (const name of ["DeepSeek Harness", "ChatGPT", "Antigravity", "WorkBuddy", "ZCode"]) {
      expect(screen.getByLabelText(`${name} 探测结果`)).toBeTruthy();
    }
    expect(screen.queryByLabelText("Codex 探测结果")).toBeNull();
    const chatgpt = screen.getByLabelText("ChatGPT 探测结果");
    expect(within(chatgpt).getByText("普通聊天")).toBeTruthy();
    expect(within(chatgpt).getByText("包内 Codex")).toBeTruthy();

    const dsh = screen.getByLabelText("DeepSeek Harness 探测结果");
    for (const tier of ["侧栏接续", "后台对话", "后台任务分派", "连接器"]) {
      expect(dsh.textContent).toContain(tier);
    }
    expect(dsh.textContent).toContain("不支持（目标未提供这项能力）");
    expect(dsh.textContent).toContain("待验证（尚未获得可信证据）");
    expect(dsh.textContent).toContain("需要安装或配置（需要先安装或配置对应组件/连接器）");
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).toContain("不会自动改用下一档");
    expect(screen.getByLabelText("Antigravity 探测结果").textContent).toContain("未核实（不可绑定）");

    expect(document.body.textContent).not.toContain("已授权");
    expect(linkCalls().every((call) => call.method === "GET")).toBe(true);
    expect(linkCalls().some((call) => call.method === "POST")).toBe(false);
    expect(linkCalls().find((call) => call.path.endsWith("/catalog"))?.search.get("deviceId")).toBe("local");
    expect(linkCalls().find((call) => call.path.endsWith("/catalog"))?.search.has("sessionUid")).toBe(false);
  });

  it("探测必须显式点击：连点只发一次 POST /probe；失败保留旧结果并报错，成功才更新", async () => {
    const initialCatalog = catalogFor("local", {
      entries: defaultEntries().map((entry) => (
        entry.app === "dsh"
          ? makeEntry("dsh", { installed: false, executable: null, dataDir: null, detail: "未发现", scope: null })
          : entry
      )),
    });
    let probeCalls = 0;
    let resolveProbe!: (response: Response) => void;
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(initialCatalog);
      if (call.path.endsWith("/agent-links/probe")) {
        probeCalls += 1;
        return new Promise<Response>((resolve) => { resolveProbe = resolve; });
      }
      return undefined;
    });
    render(<AgentLinkSettings isActive />);
    await waitFor(() => expect(screen.getByLabelText("DeepSeek Harness 探测结果").textContent).toContain("未发现"));
    const probe = screen.getByRole("button", { name: "探测本机应用" });
    fireEvent.click(probe);
    fireEvent.click(probe);
    await waitFor(() => expect(screen.getByRole("button", { name: "正在探测本机应用…" })).toBeTruthy());
    expect((screen.getByRole("button", { name: "正在探测本机应用…" }) as HTMLButtonElement).disabled).toBe(true);
    expect(probeCalls).toBe(1);
    expect(linkCalls().find((call) => call.method === "POST")?.body).toEqual({ deviceId: "local" });

    await act(async () => { resolveProbe(apiFail("本机探测失败", "PROBE_FAILED", 500)); });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("探测本机应用失败：本机探测失败"));
    expect(screen.getByLabelText("DeepSeek Harness 探测结果").textContent).toContain("未发现");
    expect(screen.queryByText(/本机探测已完成/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "探测本机应用" }));
    await waitFor(() => expect(probeCalls).toBe(2));
    await act(async () => { resolveProbe(apiOk(catalogFor("local"))); });
    await waitFor(() => expect(screen.getByLabelText("DeepSeek Harness 探测结果").textContent).toContain("已发现"));
    expect(screen.getByRole("status").textContent).toContain("本机探测已完成");
  });

  it("只校正本机位置：空值不可提交；失败不报成功；成功才更新位置结果", async () => {
    const probeBodies: any[] = [];
    let mode: "fail" | "ok" = "fail";
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
      if (call.path.endsWith("/agent-links/probe")) {
        probeBodies.push(call.body);
        if (mode === "fail") return apiFail("路径校验未通过", "LINK_PATH_UNVERIFIED", 400);
        return apiOk(catalogFor("local", {
          entries: defaultEntries().map((entry) => (
            entry.app === "workbuddy"
              ? makeEntry("workbuddy", {
                  executable: "D:\\Tools\\WorkBuddy\\app.exe",
                  dataDir: "D:\\Tools\\WorkBuddy\\data",
                  detail: "可信位置已校正",
                })
              : entry
          )),
        }));
      }
      return undefined;
    });
    render(<AgentLinkSettings isActive />);
    await waitFor(() => expect(screen.getByLabelText("WorkBuddy 探测结果")).toBeTruthy());
    const save = screen.getByRole("button", { name: "校验并保存位置" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("本机应用"), { target: { value: "workbuddy" } });
    fireEvent.change(screen.getByLabelText("程序位置（本机）"), { target: { value: " D:\\Tools\\WorkBuddy\\app.exe " } });
    fireEvent.change(screen.getByLabelText("数据目录（本机）"), { target: { value: "D:\\Tools\\WorkBuddy\\data" } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(probeBodies.length).toBe(1));
    expect(probeBodies[0]).toEqual({
      deviceId: "local",
      app: "workbuddy",
      executable: "D:\\Tools\\WorkBuddy\\app.exe",
      dataDir: "D:\\Tools\\WorkBuddy\\data",
    });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("本机位置校验未通过：路径校验未通过"));
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).not.toContain("可信位置已校正");
    expect(screen.queryByText(/位置已通过校验并保存/)).toBeNull();

    mode = "ok";
    fireEvent.click(screen.getByRole("button", { name: "校验并保存位置" }));
    await waitFor(() => expect(probeBodies.length).toBe(2));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("本机位置已通过校验并保存"));
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).toContain("可信位置已校正");
    expect(linkCalls().filter((call) => call.method === "POST").every((call) => (
      call.path.endsWith("/probe") && call.body.deviceId === "local"
    ))).toBe(true);
  });
});

describe("AgentLinkPanel 绑定、旁观与切换", () => {
  it("进入只 GET catalog/binding，默认本机本体；实际绑定身份可见，只按显式状态显示「在原会话继续」", async () => {
    const binding = makeBinding({ title: "方案评审", nativeId: "native-abc", generation: 7, status: "ready" });
    askPanel("sess-1", binding);
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("方案评审"));

    expect((screen.getByRole("radio", { name: "本体" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("目标设备") as HTMLSelectElement).value).toBe("local");
    expect((screen.getByLabelText("目标应用") as HTMLSelectElement).value).toBe("dsh");
    const card = screen.getByLabelText("当前绑定");
    expect(card.textContent).toContain("在原会话继续");
    expect(card.textContent).toContain("native-abc");
    expect(card.textContent).toContain("prof-chatgpt");
    expect(card.textContent).toContain("C:\\Work\\local\\chatgpt");
    expect(card.querySelector("dl")?.textContent).toContain("代次7");
    expect(screen.getByText(/外部接续需要先显式探测/)).toBeTruthy();

    const bindingCall = linkCalls().find((call) => call.path.endsWith("/binding"));
    expect(bindingCall?.method).toBe("GET");
    expect(bindingCall?.search.get("sessionUid")).toBe("sess-1");
    const catalogCall = linkCalls().find((call) => call.path.endsWith("/catalog"));
    expect(catalogCall?.method).toBe("GET");
    expect(catalogCall?.search.get("deviceId")).toBe("local");
    expect(catalogCall?.search.get("sessionUid")).toBe("sess-1");
    expect(linkCalls().some((call) => call.method === "POST")).toBe(false);
  });

  it.each([
    ["ready", "在原会话继续"],
    ["deleted", "原会话已删除，下次发送时新建并接续"],
    ["unknown", "暂时无法核实，已暂停发送"],
  ] as const)("绑定状态 %s 只显示对应语义 %s", async (status, expected) => {
    askPanel("sess-1", makeBinding({ status }));
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain(expected));
    const cardText = screen.getByLabelText("当前绑定").textContent;
    if (status !== "ready") expect(cardText).not.toContain("在原会话继续");
    if (status !== "deleted") expect(cardText).not.toContain("原会话已删除，下次发送时新建并接续");
    if (status !== "unknown") expect(cardText).not.toContain("暂时无法核实，已暂停发送");
  });

  it("未识别的绑定状态只显示原值，不伪装成三种已确认语义", async () => {
    askPanel("sess-1", makeBinding({ status: "paused-weird", title: "未知状态绑定" }));
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("未知状态绑定"));
    const cardText = screen.getByLabelText("当前绑定").textContent;
    expect(cardText).toContain("paused-weird");
    expect(cardText).toContain("尚未确认发送状态");
    expect(cardText).not.toContain("在原会话继续");
    expect(cardText).not.toContain("原会话已删除，下次发送时新建并接续");
    expect(cardText).not.toContain("暂时无法核实，已暂停发送");
  });

  it("未知/未就绪推荐档位不自动降档；默认指挥不可用时需用户明确选直传；已验证可用档位才可保存", async () => {
    askPanel("sess-1", null, catalogFor("local", { commandReady: false, directReady: true }));
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "workbuddy" } });
    const command = screen.getByRole("radio", { name: "默认指挥" }) as HTMLInputElement;
    expect(command.checked).toBe(true);
    expect(command.disabled).toBe(true);
    await waitFor(() => expect(screen.getByLabelText("WorkBuddy 四档能力")).toBeTruthy());
    const tierSelect = screen.getByLabelText("接续档位") as HTMLSelectElement;
    expect(tierSelect.value).toBe("");
    const options = Array.from(tierSelect.options).map((option) => ({ value: option.value, disabled: option.disabled }));
    expect(options.find((option) => option.value === "sidebar")?.disabled).toBe(true);
    expect(options.find((option) => option.value === "background")?.disabled).toBe(false);
    expect(screen.getByText(/建议档位「侧栏接续」当前为「待验证」/)).toBeTruthy();
    expect(screen.getByText(/不会自动改用下一档/)).toBeTruthy();
    expect(screen.getByLabelText("WorkBuddy 四档能力").textContent).toContain("不支持：目标未提供这项能力");
    expect((screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("默认指挥当前未确认可用")).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: "程序直传" }));
    expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("");

    // recommended connector is setup; available sidebar/task must not be auto-picked either.
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    await waitFor(() => expect(screen.getByLabelText("ZCode 四档能力")).toBeTruthy());
    expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("");
    expect(screen.getByText(/建议档位「连接器」当前为「需要安装或配置」/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("接续档位"), { target: { value: "sidebar" } });
    expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("sidebar");
  });

  it("高级编辑器内主动探测：POST /probe 带 deviceId 与 sessionUid；缺 scope 时就地探测成功后才可绑定，失败不放开", async () => {
    const unscopedEntries = defaultEntries().map((entry) => (
      entry.app === "dsh" ? makeEntry("dsh", { scope: null, detail: "尚未按会话核实" }) : entry
    ));
    const probeBodies: any[] = [];
    let probeMode: "fail" | "ok" = "fail";
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local", { entries: unscopedEntries }));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
      if (call.path.endsWith("/agent-links/probe")) {
        probeBodies.push(call.body);
        return probeMode === "fail"
          ? apiFail("可信驱动未就绪", "PROBE_FAILED", 503)
          : apiOk(catalogFor("local"));
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    expect(linkCalls().some((call) => call.path.endsWith("/probe"))).toBe(false);
    fireEvent.click(screen.getByRole("radio", { name: "默认指挥" }));
    await waitFor(() => expect(screen.getByText("尚未完成程序/配置域核验，无法绑定")).toBeTruthy());
    expect((screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "探测当前设备应用" }));
    await waitFor(() => expect(probeBodies.length).toBe(1));
    expect(probeBodies[0]).toEqual({ deviceId: "local", sessionUid: "sess-1" });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("探测当前设备失败：可信驱动未就绪"));
    expect(screen.getByText("尚未完成程序/配置域核验，无法绑定")).toBeTruthy();
    expect(screen.queryByText(/程序\/配置域：已核实/)).toBeNull();

    probeMode = "ok";
    fireEvent.click(screen.getByRole("button", { name: "探测当前设备应用" }));
    await waitFor(() => expect(probeBodies.length).toBe(2));
    await waitFor(() => expect(screen.getByText(/程序\/配置域：已核实/)).toBeTruthy());
    expect(screen.queryByText("尚未完成程序/配置域核验，无法绑定")).toBeNull();
    expect(screen.getByText(/程序\/配置域：已核实/).textContent).toContain("prof-dsh");
    expect(screen.getByText(/程序\/配置域：已核实/).textContent).toContain("C:\\Work\\local\\dsh");
    await waitFor(() => expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("sidebar"));
    expect(screen.getByRole("status").textContent).toContain("当前设备探测已完成");
    expect(linkCalls().filter((call) => call.method === "POST").every((call) => call.path.endsWith("/probe"))).toBe(true);
  });

  it("查找目标必须显式点击；选中目标后确认绑定提交契约字段，仅以服务端成功为准", async () => {
    const target: LinkTarget = {
      app: "dsh", deviceId: "local", profileId: "prof-dsh", workspace: "C:\\Work\\local\\dsh",
      nativeId: "native-dsh-1", title: "方案讨论",
    };
    let bindBody: any = null;
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
      if (call.path.endsWith("/agent-links/targets")) return apiOk({ targets: [target], complete: false });
      if (call.path.endsWith("/agent-links/bind")) {
        bindBody = call.body;
        return apiOk({
          binding: makeBinding({
            app: "dsh", deviceId: "local", profileId: "prof-dsh", workspace: "C:\\Work\\local\\dsh",
            nativeId: "native-dsh-1", title: "方案讨论", tier: "sidebar", mode: "command",
            generation: 11, keepContext: true, status: "ready",
          }),
        });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "默认指挥" }));
    await waitFor(() => expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("sidebar"));
    expect(linkCalls().some((call) => call.path.endsWith("/targets") || call.path.endsWith("/bind"))).toBe(false);

    const search = screen.getByLabelText("查找原会话") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "方案" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(screen.getByRole("button", { name: /方案讨论/ })).toBeTruthy());
    const targetCall = linkCalls().find((call) => call.path.endsWith("/targets"))!;
    expect(targetCall.method).toBe("POST");
    expect(targetCall.body).toEqual({ sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "方案" });
    expect(screen.getByText(/列表不完整/)).toBeTruthy();
    expect(screen.getByText(/列表缺项不能说明会话已删除/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("请选择原会话，或明确选择新建目标")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /方案讨论/ }));
    expect((screen.getByLabelText("会话标题") as HTMLInputElement).value).toBe("方案讨论");
    const confirm = screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(bindBody).toBeTruthy());
    expect(bindBody).toEqual({
      sessionUid: "sess-1", expectedGeneration: null, deviceId: "local", app: "dsh",
      profileId: "prof-dsh", workspace: "C:\\Work\\local\\dsh", nativeId: "native-dsh-1", title: "方案讨论",
      tier: "sidebar", mode: "command", keepContext: true,
    });
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("方案讨论"));
    expect(screen.getByRole("status").textContent).toContain("已保存绑定（代次 11）");
    expect(screen.getByRole("status").textContent).toContain("不会自动发送测试消息");
    expect(linkCalls().filter((call) => call.method === "POST").map((call) => call.path.split("/").pop())).toEqual(["targets", "bind"]);
  });

  it("空列表不自动新建；明确选择新建只保存 nativeId=null 的意图，不发送测试消息", async () => {
    let bindBody: any = null;
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
      if (call.path.endsWith("/agent-links/targets")) return apiOk({ targets: [], complete: true });
      if (call.path.endsWith("/agent-links/bind")) {
        bindBody = call.body;
        return apiOk({
          binding: makeBinding({
            app: "dsh", deviceId: "local", profileId: "prof-dsh", workspace: "C:\\Work\\local\\dsh",
            nativeId: null, title: "新的接续", tier: "sidebar", mode: "command", generation: 9, status: "unknown",
          }),
        });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "默认指挥" }));
    await waitFor(() => expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("sidebar"));
    fireEvent.change(screen.getByLabelText("查找原会话"), { target: { value: "新的讨论" } });
    fireEvent.click(screen.getByRole("button", { name: "查找目标" }));
    await waitFor(() => expect(screen.getByText(/没有匹配的原会话/)).toBeTruthy());
    expect(linkCalls().some((call) => call.path.endsWith("/bind"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "新建目标（只保存意图）" }));
    expect((screen.getByLabelText("会话标题") as HTMLInputElement).value).toBe("新的讨论");
    fireEvent.change(screen.getByLabelText("会话标题"), { target: { value: "新的接续" } });
    fireEvent.click(screen.getByRole("button", { name: "确认绑定" }));
    await waitFor(() => expect(bindBody).toBeTruthy());
    expect(bindBody).toMatchObject({
      sessionUid: "sess-1", expectedGeneration: null, deviceId: "local", app: "dsh",
      profileId: "prof-dsh", workspace: "C:\\Work\\local\\dsh", nativeId: null, title: "新的接续",
      tier: "sidebar", mode: "command", keepContext: true,
    });
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("尚未创建（发送时创建）"));
    expect(screen.getByLabelText("当前绑定").textContent).toContain("暂时无法核实，已暂停发送");
    expect((screen.getByRole("button", { name: "只读查看原会话近况" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/尚未创建原端会话，暂只能保存接续意图/)).toBeTruthy();
    expect(linkCalls().filter((call) => call.method === "POST").map((call) => call.path.split("/").pop())).toEqual(["targets", "bind"]);
  });

  it("嵌入外层表单时不误发草稿：按钮全部 type=button，查找与标题输入回车不会提交外层表单或绑定", async () => {
    const onSubmit = vi.fn();
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
      if (call.path.endsWith("/agent-links/targets")) return apiOk({ targets: [], complete: true });
      return undefined;
    });
    render(
      <form onSubmit={(event) => { event.preventDefault(); onSubmit(); }}>
        <input aria-label="外层草稿" defaultValue="尚未发送的草稿" />
        <AgentLinkPanel sessionUid="sess-1" />
      </form>,
    );
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    for (const button of screen.getAllByRole("button")) {
      expect(button.getAttribute("type")).toBe("button");
    }
    fireEvent.click(screen.getByRole("radio", { name: "默认指挥" }));
    await waitFor(() => expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("sidebar"));
    const search = screen.getByLabelText("查找原会话");
    fireEvent.change(search, { target: { value: "标题" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(screen.getByText(/没有匹配的原会话/)).toBeTruthy());
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "新建目标（只保存意图）" }));
    const title = screen.getByLabelText("会话标题");
    fireEvent.change(title, { target: { value: "不会误发的标题" } });
    fireEvent.keyDown(title, { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(linkCalls().some((call) => call.path.endsWith("/bind"))).toBe(false);
    expect(linkCalls().filter((call) => call.method === "POST").map((call) => call.path.split("/").pop())).toEqual(["targets"]);
    expect((screen.getByLabelText("外层草稿") as HTMLInputElement).value).toBe("尚未发送的草稿");
  });

  it("已有绑定切换带 expectedGeneration；提交时锁定控件并防连点；失败保留旧绑定，刷新后的新代次用于下次提交", async () => {
    const oldBinding = makeBinding({
      app: "dsh", deviceId: "local", profileId: "prof-dsh", workspace: "C:\\Work\\local\\dsh",
      nativeId: "native-old", title: "旧绑定", tier: "sidebar", mode: "command", generation: 5, status: "ready",
    });
    const newTarget: LinkTarget = {
      app: "codex", deviceId: "local", profileId: "prof-codex", workspace: "C:\\Work\\local\\codex",
      nativeId: "native-codex", title: "Codex 方案",
    };
    const bindBodies: any[] = [];
    const bindGates: Array<ReturnType<typeof deferred<Response>>> = [];
    let bindingFetchCount = 0;
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
      if (call.path.endsWith("/agent-links/binding")) {
        bindingFetchCount += 1;
        return apiOk({ binding: bindingFetchCount === 1 ? oldBinding : { ...oldBinding, generation: 6, status: "ready" } });
      }
      if (call.path.endsWith("/agent-links/targets")) return apiOk({ targets: [newTarget], complete: true });
      if (call.path.endsWith("/agent-links/bind")) {
        bindBodies.push(call.body);
        const gate = deferred<Response>();
        bindGates.push(gate);
        return gate.promise;
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("旧绑定"));
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "chatgpt" } });
    fireEvent.click(screen.getByRole("radio", { name: "包内 Codex" }));
    await waitFor(() => expect(screen.getByLabelText("ChatGPT · 包内 Codex 四档能力")).toBeTruthy());
    await waitFor(() => expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("background"));
    fireEvent.click(screen.getByRole("radio", { name: "程序直传" }));
    fireEvent.change(screen.getByLabelText("查找原会话"), { target: { value: "Codex" } });
    fireEvent.click(screen.getByRole("button", { name: "查找目标" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Codex 方案/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Codex 方案/ }));
    fireEvent.change(screen.getByLabelText("会话标题"), { target: { value: "Codex 新标题" } });
    const confirm = screen.getByRole("button", { name: "确认切换并保存" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(bindBodies.length).toBe(1));
    expect((screen.getByRole("button", { name: "正在保存绑定…" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("目标应用") as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByLabelText("查找原会话") as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "正在保存绑定…" }));
    expect(bindBodies.length).toBe(1);
    expect(bindBodies[0]).toEqual({
      sessionUid: "sess-1", expectedGeneration: 5, deviceId: "local", app: "codex",
      profileId: "prof-codex", workspace: "C:\\Work\\local\\codex", nativeId: "native-codex",
      title: "Codex 新标题", tier: "background", mode: "direct", keepContext: true,
    });

    await act(async () => { bindGates[0]!.resolve(apiFail("代次已变化，请刷新后重试", "LINK_GENERATION_CONFLICT", 409)); });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("代次已变化"));
    expect(screen.getByLabelText("当前绑定").textContent).toContain("旧绑定");
    expect(screen.getByLabelText("当前绑定").querySelector("dl")?.textContent).toContain("代次5");

    fireEvent.click(screen.getByRole("button", { name: "刷新绑定" }));
    await waitFor(() => expect(bindingFetchCount).toBe(2));
    await waitFor(() => expect(screen.getByLabelText("当前绑定").querySelector("dl")?.textContent).toContain("代次6"));
    const confirmAgain = screen.getByRole("button", { name: "确认切换并保存" }) as HTMLButtonElement;
    expect(confirmAgain.disabled).toBe(false);
    fireEvent.click(confirmAgain);
    await waitFor(() => expect(bindBodies.length).toBe(2));
    expect(bindBodies[1].expectedGeneration).toBe(6);
    await act(async () => {
      bindGates[1]!.resolve(apiOk({
        binding: makeBinding({
          app: "codex", deviceId: "local", profileId: "prof-codex", workspace: "C:\\Work\\local\\codex",
          nativeId: "native-codex", title: "Codex 新标题", tier: "background", mode: "direct",
          generation: 7, keepContext: true, status: "ready",
        }),
      }));
    });
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("Codex 新标题"));
    expect(screen.getByRole("status").textContent).toContain("已保存绑定（代次 7）");
  });

  it("只读旁观必须显式点击：带代次只发一次；真实展示回流；刷新绑定清除旧旁观；失败不保留假内容", async () => {
    const binding = makeBinding({
      generation: 3, nativeId: "native-observe", app: "dsh", profileId: "prof-dsh", workspace: "C:\\Work\\local\\dsh",
    });
    const observeBodies: any[] = [];
    let resolveObserve!: (response: Response) => void;
    let bindingFetchCount = 0;
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
      if (call.path.endsWith("/agent-links/binding")) {
        bindingFetchCount += 1;
        return apiOk({ binding: bindingFetchCount === 1 ? binding : { ...binding, generation: 4 } });
      }
      if (call.path.endsWith("/agent-links/observe")) {
        observeBodies.push(call.body);
        return new Promise<Response>((resolve) => { resolveObserve = resolve; });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("native-observe"));
    expect(linkCalls().some((call) => call.path.endsWith("/observe"))).toBe(false);

    const observe = screen.getByRole("button", { name: "只读查看原会话近况" });
    fireEvent.click(observe);
    fireEvent.click(observe);
    await waitFor(() => expect(observeBodies.length).toBe(1));
    expect((screen.getByRole("button", { name: "正在读取原会话…" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      resolveObserve(apiOk({
        turns: [
          { role: "user", text: "你好", eventId: "e1" },
          { role: "assistant", text: "收到，继续核对", eventId: "e2" },
        ],
      }));
    });
    await waitFor(() => expect(screen.getByLabelText("原会话近况（只读）").textContent).toContain("收到，继续核对"));
    expect(observeBodies[0]).toEqual({ sessionUid: "sess-1", expectedGeneration: 3 });
    const observeBox = screen.getByLabelText("原会话近况（只读）");
    expect(observeBox.textContent).toContain("用户");
    expect(observeBox.textContent).toContain("助手");
    expect(screen.queryByRole("button", { name: /发送|重放/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "刷新绑定" }));
    await waitFor(() => expect(bindingFetchCount).toBe(2));
    await waitFor(() => expect(screen.queryByLabelText("原会话近况（只读）")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "只读查看原会话近况" }));
    await waitFor(() => expect(observeBodies.length).toBe(2));
    expect(observeBodies[1]).toEqual({ sessionUid: "sess-1", expectedGeneration: 4 });
    await act(async () => { resolveObserve(apiFail("目标离线，无法读取", "LINK_OFFLINE", 503)); });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("目标离线，无法读取"));
    expect(screen.queryByLabelText("原会话近况（只读）")).toBeNull();
    expect(screen.queryByText("收到，继续核对")).toBeNull();
  });

  it("解除与清除都要二次确认并携带代次；Esc 可取消；失败保留绑定；可恢复范围有明确说明", async () => {
    let binding: LinkBinding | null = makeBinding({ generation: 8, nativeId: "native-8", title: "待解除", status: "ready" });
    const unbindBodies: any[] = [];
    const clearBodies: any[] = [];
    let unbindFail = true;
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding });
      if (call.path.endsWith("/agent-links/unbind")) {
        unbindBodies.push(call.body);
        if (unbindFail) return apiFail("解除失败：服务不可用", "TEST_FAIL", 503);
        binding = null;
        return apiOk({ binding: null });
      }
      if (call.path.endsWith("/agent-links/clear")) {
        clearBodies.push(call.body);
        binding = binding ? { ...binding, keepContext: false } : binding;
        return apiOk({ binding });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("待解除"));
    const cardText = screen.getByLabelText("当前绑定").textContent;
    expect(cardText).toContain("清除后不可恢复");
    expect(cardText).toContain("不会删除原会话");
    expect(cardText).toContain("也不影响项目岗位");
    expect(cardText).toContain("目标配置保留");
    expect(cardText).toContain("解除绑定才会断开对应关系并回到本体");

    fireEvent.click(screen.getByRole("button", { name: "清除留存内容" }));
    expect(screen.getByRole("button", { name: "确认清除" })).toBeTruthy();
    expect(clearBodies.length).toBe(0);
    fireEvent.keyDown(screen.getByRole("group", { name: "确认清除留存内容" }), { key: "Escape" });
    expect(screen.queryByRole("button", { name: "确认清除" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "清除留存内容" }));
    fireEvent.click(screen.getByRole("button", { name: "确认清除" }));
    await waitFor(() => expect(clearBodies.length).toBe(1));
    expect(clearBodies[0]).toEqual({ sessionUid: "sess-1", expectedGeneration: 8 });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("已清除 SuperFish 留存内容并关闭留存，目标配置保留"));
    expect(screen.getByLabelText("当前绑定").textContent).toContain("待解除");
    expect(screen.getByLabelText("当前绑定").querySelector("dl")?.textContent).toContain("保留上下文否");

    fireEvent.click(screen.getByRole("button", { name: "解除绑定" }));
    fireEvent.click(screen.getByRole("button", { name: "确认解除" }));
    await waitFor(() => expect(unbindBodies.length).toBe(1));
    expect(unbindBodies[0]).toEqual({ sessionUid: "sess-1", expectedGeneration: 8 });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("解除失败：服务不可用"));
    expect(screen.getByLabelText("当前绑定").textContent).toContain("待解除");

    unbindFail = false;
    fireEvent.click(screen.getByRole("button", { name: "解除绑定" }));
    fireEvent.click(screen.getByRole("button", { name: "确认解除" }));
    await waitFor(() => expect(unbindBodies.length).toBe(2));
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    expect(screen.getByRole("status").textContent).toContain("已返回本体，外部绑定已解除");
  });

  it("默认本体模式下已有外部绑定时，「返回本体」走 /unbind 并携带实际代次（不假设新绑定代次为 0）", async () => {
    const binding = makeBinding({ generation: 42, title: "待返回本体", nativeId: "native-42" });
    const unbindBodies: any[] = [];
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding });
      if (call.path.endsWith("/agent-links/unbind")) {
        unbindBodies.push(call.body);
        return apiOk({ binding: null });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("待返回本体"));
    fireEvent.click(screen.getByRole("button", { name: "返回本体（解除外部绑定）" }));
    await waitFor(() => expect(unbindBodies.length).toBe(1));
    expect(unbindBodies[0]).toEqual({ sessionUid: "sess-1", expectedGeneration: 42 });
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
  });

  it("新建意图态按 nativeId=null 识别；generation 只做代次校验（0 也原样回传，不当作未绑定）", async () => {
    const binding = makeBinding({ generation: 0, nativeId: null, title: "意图态绑定", status: "unknown" });
    const unbindBodies: any[] = [];
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding });
      if (call.path.endsWith("/agent-links/unbind")) {
        unbindBodies.push(call.body);
        return apiOk({ binding: null });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("意图态绑定"));
    expect(screen.getByLabelText("当前绑定").textContent).toContain("尚未创建（发送时创建）");
    expect(screen.getByLabelText("当前绑定").querySelector("dl")?.textContent).toContain("代次0");
    expect((screen.getByRole("button", { name: "只读查看原会话近况" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "解除绑定" }));
    fireEvent.click(screen.getByRole("button", { name: "确认解除" }));
    await waitFor(() => expect(unbindBodies.length).toBe(1));
    expect(unbindBodies[0]).toEqual({ sessionUid: "sess-1", expectedGeneration: 0 });
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
  });

  it("切换会话时丢弃旧会话晚到的绑定/目录响应，状态重置为本机本体", async () => {
    const bindingResolvers: Record<string, (response: Response) => void> = {};
    const catalogResolvers: Record<string, (response: Response) => void> = {};
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/binding")) {
        const sid = call.search.get("sessionUid") ?? "";
        return new Promise<Response>((resolve) => { bindingResolvers[sid] = resolve; });
      }
      if (call.path.endsWith("/agent-links/catalog")) {
        const sid = call.search.get("sessionUid") ?? "";
        return new Promise<Response>((resolve) => { catalogResolvers[sid] = resolve; });
      }
      return undefined;
    });
    const view = render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(bindingResolvers["sess-1"]).toBeTruthy());
    expect(catalogResolvers["sess-1"]).toBeTruthy();
    view.rerender(<AgentLinkPanel sessionUid="sess-2" />);
    await waitFor(() => expect(bindingResolvers["sess-2"]).toBeTruthy());
    expect(catalogResolvers["sess-2"]).toBeTruthy();

    await act(async () => {
      catalogResolvers["sess-2"]!(apiOk(catalogFor("local")));
      bindingResolvers["sess-2"]!(apiOk({ binding: makeBinding({ sessionUid: "sess-2", title: "新会话绑定" }) }));
    });
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("新会话绑定"));

    await act(async () => {
      catalogResolvers["sess-1"]!(apiOk(catalogFor("local")));
      bindingResolvers["sess-1"]!(apiOk({ binding: makeBinding({ sessionUid: "sess-1", title: "旧会话绑定" }) }));
    });
    expect(screen.queryByText("旧会话绑定")).toBeNull();
    expect(screen.getByLabelText("当前绑定").textContent).toContain("新会话绑定");
    expect((screen.getByRole("radio", { name: "本体" }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText("目标设备") as HTMLSelectElement).value).toBe("local");
  });

  it("远端设备区分待核验/在线/离线：待核验可选且只在显式点击后探测，真实离线禁用", async () => {
    const devices: readonly LinkDevice[] = [
      { deviceId: "local", label: "本机", online: true },
      { deviceId: "dev-pending", label: "待核验远端", online: false, onlineState: "unverified" },
      { deviceId: "dev-online", label: "在线远端", online: true, onlineState: "online" },
      { deviceId: "dev-off", label: "离线远端", online: false, onlineState: "offline" },
    ];
    const probeBodies: any[] = [];
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local", { devices }));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
      if (call.path.endsWith("/agent-links/probe")) {
        probeBodies.push(call.body);
        return apiOk(catalogFor("dev-pending", { devices }));
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    const select = screen.getByLabelText("目标设备") as HTMLSelectElement;
    const pendingOption = Array.from(select.options).find((option) => option.value === "dev-pending")!;
    const onlineOption = Array.from(select.options).find((option) => option.value === "dev-online")!;
    const offlineOption = Array.from(select.options).find((option) => option.value === "dev-off")!;
    expect(pendingOption.disabled).toBe(false);
    expect(pendingOption.textContent).toContain("待核验");
    expect(onlineOption.disabled).toBe(false);
    expect(onlineOption.textContent).toContain("在线");
    expect(offlineOption.disabled).toBe(true);
    expect(offlineOption.textContent).toContain("离线");

    fireEvent.change(select, { target: { value: "dev-pending" } });
    await waitFor(() => expect((screen.getByLabelText("目标设备") as HTMLSelectElement).value).toBe("dev-pending"));
    await waitFor(() => expect(linkCalls().some((call) => call.path.endsWith("/catalog") && call.search.get("deviceId") === "dev-pending")).toBe(true));
    expect(linkCalls().some((call) => call.path.endsWith("/probe"))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "探测当前设备应用" }));
    await waitFor(() => expect(probeBodies.length).toBe(1));
    expect(probeBodies[0]).toEqual({ deviceId: "dev-pending", sessionUid: "sess-1" });
  });

  it("探测成功后迟到的 catalog 响应不得覆盖成功提示与最新数据，也不得留下加载态", async () => {
    const oldCatalog = catalogFor("local", {
      entries: defaultEntries("local").map((entry) => entry.app === "dsh"
        ? { ...entry, detail: "旧目录证据" }
        : entry),
    });
    const freshCatalog = catalogFor("local", {
      entries: defaultEntries("local").map((entry) => entry.app === "dsh"
        ? { ...entry, detail: "探测后的新证据", scope: { ...entry.scope!, profileId: "prof-fresh" } }
        : entry),
      devices: [
        { deviceId: "local", label: "本机", online: true },
        { deviceId: "dev-fresh", label: "新证据设备", online: true, onlineState: "online" },
      ],
    });
    const catalogResolvers: Array<(response: Response) => void> = [];
    let probeBody: any = null;
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) {
        return new Promise<Response>((resolve) => { catalogResolvers.push(resolve); });
      }
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
      if (call.path.endsWith("/agent-links/probe")) {
        probeBody = call.body;
        return apiOk(freshCatalog);
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(catalogResolvers.length).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "探测当前设备应用" }));
    await waitFor(() => expect(probeBody).toEqual({ deviceId: "local", sessionUid: "sess-1" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("当前设备探测已完成"));
    await waitFor(() => expect(screen.getByText(/新证据设备/)).toBeTruthy());

    await act(async () => { catalogResolvers[0]!(apiOk(oldCatalog)); });
    expect(screen.getByRole("status").textContent).toContain("当前设备探测已完成");
    expect(screen.getByText(/新证据设备/)).toBeTruthy();
    expect(screen.queryByText(/工作室电脑/)).toBeNull();
    expect(screen.queryByText("正在读取应用证据…")).toBeNull();
  });

  it("换设备立即清除旧目标与旧选择；新设备查找使用新设备身份提交绑定", async () => {
    let bindBody: any = null;
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor(call.search.get("deviceId") ?? "local"));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
      if (call.path.endsWith("/agent-links/targets")) {
        const deviceId = call.body.deviceId;
        return apiOk({
          targets: [{
            app: "dsh", deviceId, profileId: "prof-dsh", workspace: `C:\\Work\\${deviceId}\\dsh`,
            nativeId: deviceId === "local" ? "native-local" : "native-dev2",
            title: deviceId === "local" ? "本机目标" : "工作室目标",
          }],
          complete: true,
        });
      }
      if (call.path.endsWith("/agent-links/bind")) {
        bindBody = call.body;
        return apiOk({
          binding: makeBinding({
            app: "dsh", deviceId: "dev-2", profileId: "prof-dsh", workspace: "C:\\Work\\dev-2\\dsh",
            nativeId: "native-dev2", title: "工作室目标", tier: "sidebar", mode: "command", generation: 30, status: "ready",
          }),
        });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "默认指挥" }));
    await waitFor(() => expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("sidebar"));
    fireEvent.change(screen.getByLabelText("查找原会话"), { target: { value: "旧" } });
    fireEvent.click(screen.getByRole("button", { name: "查找目标" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /本机目标/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /本机目标/ }));
    expect((screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "dev-2" } });
    await waitFor(() => expect(linkCalls().some((call) => call.path.endsWith("/catalog") && call.search.get("deviceId") === "dev-2")).toBe(true));
    await waitFor(() => expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("sidebar"));
    expect((screen.getByLabelText("查找原会话") as HTMLInputElement).value).toBe("");
    expect(screen.queryByRole("button", { name: /本机目标/ })).toBeNull();
    expect((screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("请选择原会话，或明确选择新建目标")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("查找原会话"), { target: { value: "新" } });
    fireEvent.click(screen.getByRole("button", { name: "查找目标" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /工作室目标/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /工作室目标/ }));
    fireEvent.click(screen.getByRole("button", { name: "确认绑定" }));
    await waitFor(() => expect(bindBody).toBeTruthy());
    expect(bindBody).toMatchObject({
      deviceId: "dev-2", app: "dsh", profileId: "prof-dsh", workspace: "C:\\Work\\dev-2\\dsh",
      nativeId: "native-dev2", title: "工作室目标", tier: "sidebar", mode: "command", expectedGeneration: null,
    });
  });

  it("读取绑定或应用失败可重试；绑定未读到时禁止保存，避免代次冲突", async () => {
    let bindingAttempts = 0;
    let catalogAttempts = 0;
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/binding")) {
        bindingAttempts += 1;
        return bindingAttempts === 1
          ? apiFail("绑定服务暂不可用", "TEST_FAIL", 503)
          : apiOk({ binding: makeBinding({ title: "重试成功绑定", generation: 12 }) });
      }
      if (call.path.endsWith("/agent-links/catalog")) {
        catalogAttempts += 1;
        return catalogAttempts === 1 ? apiFail("探测读取失败", "TEST_FAIL", 500) : apiOk(catalogFor("local"));
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/读取绑定失败：绑定服务暂不可用/)).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/读取应用失败：探测读取失败/)).toBeTruthy());
    expect(screen.getByText(/读取绑定失败/).textContent).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "重新读取应用" }));
    await waitFor(() => expect(catalogAttempts).toBe(2));
    await waitFor(() => expect(screen.queryByText(/读取应用失败/)).toBeNull());

    fireEvent.click(screen.getByRole("radio", { name: "默认指挥" }));
    await waitFor(() => expect(screen.getByLabelText("接续档位")).toBeTruthy());
    expect((screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("尚未读取到当前绑定，暂不能保存")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "解除绑定" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "重新读取绑定" }));
    await waitFor(() => expect(bindingAttempts).toBe(2));
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("重试成功绑定"));
    expect(screen.queryByText(/读取绑定失败/)).toBeNull();

    fireEvent.change(screen.getByLabelText("查找原会话"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "查找目标" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("查找原会话失败"));
    expect(screen.getByRole("button", { name: "重新查找" })).toBeTruthy();
  });
});

describe("真实入口接线", () => {
  it("设置「设备与 Agent」中的 RuntimeProbePanel 渲染智能体接续；探测仍只在显式点击后 POST /probe", async () => {
    const probeBodies: any[] = [];
    installFetch((call) => {
      if (call.path === "/superfish/api/w3/storage/runtime/state") {
        return apiOk({ environment: null, nodes: [], probeRuns: [], executors: [] });
      }
      if (call.path === "/superfish/api/agent-links/catalog") return apiOk(catalogFor("local"));
      if (call.path === "/superfish/api/agent-links/probe") {
        probeBodies.push(call.body);
        return apiOk(catalogFor("local"));
      }
      return undefined;
    });
    render(<RuntimeProbePanel isActive />);
    await waitFor(() => expect(screen.getByText("智能体接续（本机发现）")).toBeTruthy());
    await waitFor(() => expect(screen.getByLabelText("DeepSeek Harness 探测结果")).toBeTruthy());
    expect(screen.getByText("设备和执行器")).toBeTruthy();
    expect(probeBodies.length).toBe(0);
    expect(linkCalls().filter((call) => call.method === "POST").length).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "探测本机应用" }));
    await waitFor(() => expect(probeBodies.length).toBe(1));
    expect(probeBodies[0]).toEqual({ deviceId: "local" });
  });

  it("右栏保留原有三页签并新增第 4 页签「会话模式」打开当前会话的 AgentLinkPanel，切回原分段后卸载", async () => {
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
      if (call.path.endsWith("/agent-links/binding")) {
        return apiOk({ binding: makeBinding({ sessionUid: call.search.get("sessionUid") ?? "", title: "右栏绑定" }) });
      }
      return undefined;
    });
    const container = document.createElement("div");
    document.body.appendChild(container);
    render(<SidebarRailView store={makeRailStore()} />, { container });
    expect(container.querySelectorAll(".sfr-tabs .sfr-tab").length).toBe(4);
    const entry = screen.getByRole("button", { name: "会话模式" });
    expect(screen.queryByRole("button", { name: "会话接续" })).toBeNull();
    expect(container.querySelector(".sfr-link-entry")).toBeNull();
    expect(entry.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(entry);
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("右栏绑定"));
    expect(entry.getAttribute("aria-pressed")).toBe("true");
    expect(linkCalls().find((call) => call.path.endsWith("/binding"))?.search.get("sessionUid")).toBe("sess-1");
    expect(container.querySelectorAll(".sfr-tabs .sfr-tab").length).toBe(4);
    // The topbar remains the compact project-scope bar (no restored session/bot names).
    // Mainline R-44/R-48 adds the rail StarEntry (which carries an inline <style>), so assert
    // visible semantics instead of exact textContent.
    const topbar = container.querySelector(".sfr-topbar") as HTMLElement;
    expect(topbar.textContent).toContain("项目甲");
    expect(topbar.textContent).not.toContain("会话甲");
    expect(within(topbar).queryByText("会话甲")).toBeNull();
    fireEvent.click(within(container).getByRole("button", { name: /^提示词便签/ }));
    expect(screen.queryByLabelText("当前绑定")).toBeNull();
    expect(entry.getAttribute("aria-pressed")).toBe("false");
  });
});

function makeRailStore(): SidebarRailStore {
  const initial = createInitialRailState();
  let state: SidebarRailState = {
    ...initial,
    sessionUid: "sess-1",
    viewTab: "notes",
    context: {
      sessionUid: "sess-1",
      hostSessionId: "host-1",
      sessionTitle: "会话甲",
      projectId: "proj-1",
      projectName: "项目甲",
      botId: null,
      botName: null,
      role: null,
      roleLabel: "",
      streamId: null,
      executorLabel: "",
      mountedFunctions: [],
      pendingCount: 0,
    },
    notes: { ...initial.notes, loading: false, error: null, items: [] },
  };
  const listeners = new Set<() => void>();
  const emit = (): void => { for (const listener of listeners) listener(); };
  const noop = async (): Promise<void> => {};
  return {
    getState: () => state,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    setViewTab: (tab) => { state = { ...state, viewTab: tab }; emit(); },
    setSessionUid: async (sessionUid) => { state = { ...state, sessionUid }; emit(); },
    refreshAll: noop,
    loadContext: noop,
    loadContextReceipt: noop,
    loadFunctions: noop,
    mountFunction: noop,
    unmountFunction: noop,
    loadInbox: noop,
    setInboxScope: noop,
    answerQuestion: noop,
    decideApproval: noop,
    searchMaterials: noop,
    loadMaterialDetail: noop,
    authorizeMaterial: noop,
    loadOutcomes: noop,
    setOutcomeFilter: noop,
    loadSnapshot: noop,
    captureSnapshot: noop,
    reviewAnnotation: noop,
    loadNotes: noop,
    reloadNotes: noop,
    setNotesScope: noop,
    setNotesShowDeleted: noop,
    createNote: async () => null,
    editNoteLocal: () => {},
    saveNote: noop,
    deleteNote: noop,
    restoreNote: noop,
    sendNote: noop,
    addToBasket: () => {},
    removeFromBasket: () => {},
    updateBasketItemNote: () => {},
    clearBasket: () => {},
    setBasketOpen: () => {},
    deliverBasket: noop,
    loadSeatOptions: noop,
  } as unknown as SidebarRailStore;
}
