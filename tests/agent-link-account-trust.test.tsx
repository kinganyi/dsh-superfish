// @vitest-environment jsdom
/**
 * Account-assurance policy and UI honesty contract. Synthetic catalog/binding data only;
 * no real application, account, credential, or network endpoint is touched.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { AgentLinkPanel } from "../src/client/agent-link/AgentLinkPanel.tsx";
import { AgentLinkSettings } from "../src/client/agent-link/AgentLinkSettings.tsx";
import {
  LINK_ACCOUNT_ASSURANCE,
  linkAccountAssurance,
  linkAccountNeedsConfirmation,
  type LinkApp,
  type LinkBinding,
  type LinkCapabilities,
  type LinkCatalog,
  type LinkEntry,
  type LinkTarget,
} from "../src/client/agent-link/api.ts";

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
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-29T00:00:00.000Z", durationMs: 1 } });
}
function apiFail(message: string, code = "TEST_FAIL", status = 400): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-29T00:00:00.000Z", durationMs: 1 } }, status);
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

function makeCaps(): LinkCapabilities {
  return {
    tiers: { sidebar: "available", background: "unsupported", task: "unsupported", connector: "setup" },
    create: true,
    resume: true,
    context: true,
    observe: true,
  };
}

function makeEntry(app: LinkApp, deviceId = "local", overrides: Partial<LinkEntry> = {}): LinkEntry {
  const base: LinkEntry = {
    app,
    installed: true,
    executable: `C:\\Apps\\${app}\\run.exe`,
    dataDir: `C:\\Data\\${app}`,
    detail: `合成发现：${app}`,
    version: "1.2.3",
    capabilities: makeCaps(),
    scope: { app, deviceId, profileId: `prof-${app}`, workspace: `C:\\Work\\${deviceId}\\${app}` },
    recommended: "sidebar",
  };
  return { ...base, ...overrides };
}

function defaultEntries(deviceId = "local"): LinkEntry[] {
  return [
    makeEntry("dsh", deviceId),
    makeEntry("chatgpt", deviceId),
    makeEntry("codex", deviceId),
    makeEntry("antigravity", deviceId),
    makeEntry("workbuddy", deviceId),
    makeEntry("zcode", deviceId),
  ];
}

function catalogFor(deviceId = "local"): LinkCatalog {
  return {
    devices: [
      { deviceId: "local", label: "本机", online: true },
      { deviceId: "dev-2", label: "工作室电脑", online: true },
    ],
    entries: defaultEntries(deviceId),
    directReady: true,
    commandReady: true,
  };
}

function makeBinding(overrides: Partial<LinkBinding> = {}): LinkBinding {
  return {
    app: "zcode",
    deviceId: "local",
    profileId: "prof-zcode",
    workspace: "C:\\Work\\local\\zcode",
    sessionUid: "sess-1",
    generation: 1,
    title: "未核目标",
    nativeId: "native-z",
    tier: "sidebar",
    mode: "command",
    keepContext: true,
    status: "ready",
    ...overrides,
  };
}

describe("账号核验纯策略", () => {
  it("只有 codex 已核、三款 ACP 恒未核，DSH 不适用、ChatGPT 不支持，WorkBuddy 候选禁用且池不调用 authenticate", () => {
    expect(linkAccountAssurance("codex").level).toBe("verified");
    expect(linkAccountAssurance("dsh").level).toBe("not-applicable");
    expect(linkAccountAssurance("chatgpt").level).toBe("unsupported");
    for (const app of ["antigravity", "workbuddy", "zcode"] as const) {
      const info = linkAccountAssurance(app);
      expect(info.level).toBe("unverified");
      expect(info.label).toBe("未核");
      expect(linkAccountNeedsConfirmation(app)).toBe(true);
      expect(info.warning).toContain("不能确认该应用当前登录账号");
      expect(info.warning).toContain("不能自动检测同目录换号");
      expect(info.warning).toContain("不会自动重绑或重建");
    }
    expect(LINK_ACCOUNT_ASSURANCE.workbuddy.candidate).toMatchObject({ enabled: false });
    expect(LINK_ACCOUNT_ASSURANCE.workbuddy.candidate?.source).toContain("userinfo");
    expect(LINK_ACCOUNT_ASSURANCE.workbuddy.detail).toContain("候选接口未启用");
    const poolSource = readFileSync(join(process.cwd(), "src/host/acp-prototype/PersistentAcpClientPool.ts"), "utf8");
    expect(poolSource).not.toMatch(/\.authenticate\s*\(/);
    expect(poolSource).not.toContain("codebuddy.ai/userinfo");
  });
});

describe("Settings 双行展示", () => {
  it("程序/配置域与官方账号分行；三款 ACP 未核、Codex 已核、DSH 不适用、ChatGPT 不支持；旧信任文案消失", async () => {
    installFetch(() => apiOk(catalogFor("local")));
    render(<AgentLinkSettings isActive />);
    await waitFor(() => expect(screen.getByLabelText("Antigravity 探测结果")).toBeTruthy());
    const anti = screen.getByLabelText("Antigravity 探测结果").textContent ?? "";
    expect(anti).toContain("程序/配置域：已核实（可绑定；profileId 是配置域标识，不是账号）");
    expect(anti).toContain("官方账号：未核（无公开只读账号身份接口；无法确认当前登录账号或自动检测同目录换号。）");
    for (const name of ["WorkBuddy 探测结果", "ZCode 探测结果"]) {
      const text = screen.getByLabelText(name).textContent ?? "";
      expect(text).toContain("程序/配置域：已核实（可绑定；profileId 是配置域标识，不是账号）");
      expect(text).toContain("官方账号：未核（无公开只读账号身份接口");
    }
    expect(screen.getByLabelText("WorkBuddy 探测结果").textContent).toContain("候选接口未启用");
    expect(screen.getByLabelText("DeepSeek Harness 探测结果").textContent).toContain("官方账号：不适用（本机 DeepSeek Harness 宿主，不是外部应用账号绑定。）");
    const chat = screen.getByLabelText("ChatGPT 探测结果").textContent ?? "";
    expect(chat).toContain("官方账号：不支持（普通 ChatGPT 桌面聊天无公开第三方控制接口。）");
    expect(chat).toContain("官方账号：已核（由 ChatGPT·包内 Codex 驱动返回的稳定账号摘要确认。）");
    expect(document.body.textContent).not.toContain("可信身份：已核实");
    expect(document.body.textContent).not.toContain("可信身份：账号域");
    expect(document.body.textContent).not.toContain("账号域");
  });
});

describe("会话接续面板：未核 ACP 的确认与持续警告", () => {
  it("未勾选时按钮禁用且点击零 /bind；勾选后提交，请求体无新字段，保存成功重置确认", async () => {
    let bindBody: any = null;
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor(call.search.get("deviceId") ?? "local"));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
      if (call.path.endsWith("/agent-links/bind")) {
        bindBody = call.body;
        return apiOk({
          binding: makeBinding({
            app: "zcode", deviceId: "local", profileId: "prof-zcode", workspace: "C:\\Work\\local\\zcode",
            nativeId: null, title: "未核目标", tier: "sidebar", mode: "command", generation: 1, status: "unknown",
          }),
        });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "默认指挥" }));
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    await waitFor(() => expect(screen.getByText(/官方账号：未核（无公开只读账号身份接口/)).toBeTruthy());
    expect(screen.getByText(/不能确认该应用当前登录账号/)).toBeTruthy();
    await waitFor(() => expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("sidebar"));
    fireEvent.click(screen.getByRole("button", { name: "新建目标（只保存意图）" }));
    fireEvent.change(screen.getByLabelText("会话标题"), { target: { value: "未核目标" } });
    const confirm = screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement;
    const checkbox = screen.getByLabelText("已在目标应用核对当前账号与目标会话归属") as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(confirm.disabled).toBe(true);
    fireEvent.click(confirm);
    expect(bindBody).toBeNull();
    expect(linkCalls().some((call) => call.path.endsWith("/bind"))).toBe(false);

    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(bindBody).not.toBeNull());
    expect(Object.keys(bindBody).sort()).toEqual([
      "app", "deviceId", "expectedGeneration", "keepContext", "mode", "nativeId", "profileId", "sessionUid", "tier", "title", "workspace",
    ]);
    expect(bindBody).not.toHaveProperty("accountConfirmed");
    expect(bindBody).not.toHaveProperty("accountVerified");
    expect(bindBody).not.toHaveProperty("confirmed");
    expect(bindLinkKeys()).toEqual([]);
    await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("未核目标"));
    await waitFor(() => expect((screen.getByLabelText("已在目标应用核对当前账号与目标会话归属") as HTMLInputElement).checked).toBe(false));
  });

  it("目标、模式、应用、设备切换均重置人工确认；零 /bind", async () => {
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor(call.search.get("deviceId") ?? "local"));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
      if (call.path.endsWith("/agent-links/targets")) {
        const targets: LinkTarget[] = ["z-1", "z-2"].map((nativeId, index) => ({
          app: call.body.app, deviceId: call.body.deviceId, profileId: `prof-${call.body.app}`,
          workspace: `C:\\Work\\${call.body.deviceId}\\${call.body.app}`,
          nativeId, title: index === 0 ? "目标甲" : "目标乙",
        }));
        return apiOk({ targets, complete: true });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "默认指挥" }));
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    await waitFor(() => expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("sidebar"));
    fireEvent.change(screen.getByLabelText("查找原会话"), { target: { value: "目标" } });
    fireEvent.click(screen.getByRole("button", { name: "查找目标" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /目标甲/ })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /目标甲/ }));
    const checkbox = () => screen.getByLabelText("已在目标应用核对当前账号与目标会话归属") as HTMLInputElement;
    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /目标乙/ }));
    expect(checkbox().checked).toBe(false);

    fireEvent.click(checkbox());
    fireEvent.click(screen.getByRole("radio", { name: "程序直传" }));
    expect(checkbox().checked).toBe(false);

    await waitFor(() => expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).not.toBe(""));
    fireEvent.click(checkbox());
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "workbuddy" } });
    await waitFor(() => expect(screen.getByLabelText("WorkBuddy 四档能力")).toBeTruthy());
    expect(checkbox().checked).toBe(false);

    fireEvent.click(checkbox());
    fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "dev-2" } });
    await waitFor(() => expect(linkCalls().some((call) => call.path.endsWith("/catalog") && call.search.get("deviceId") === "dev-2")).toBe(true));
    await waitFor(() => expect(checkbox().checked).toBe(false));
    expect(linkCalls().some((call) => call.path.endsWith("/bind"))).toBe(false);
  });

  it.each(["ready", "unknown", "mismatch", "deleted"] as const)(
    "旧绑定（%s）始终显示官方账号未核警告，不把配置域写成账号域",
    async (status) => {
      const binding = makeBinding({ status });
      installFetch((call) => {
        if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
        if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding });
        return undefined;
      });
      render(<AgentLinkPanel sessionUid="sess-1" />);
      await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("未核目标"));
      const card = screen.getByLabelText("当前绑定");
      expect(card.textContent).toContain("官方账号未核");
      expect(card.textContent).toContain("不能确认该应用当前登录账号");
      expect(card.textContent).not.toContain("账号域");
      expect(document.body.textContent).not.toContain("可信身份：账号域");
      expect(document.body.textContent).not.toContain("账号身份已变化");
      if (status === "ready") expect(card.textContent).toContain("在原会话继续");
      if (status === "unknown") expect(card.textContent).toContain("暂时无法核实目标状态，已暂停发送；官方账号未核，不能判断是否换号");
      if (status === "mismatch") expect(card.textContent).toContain("程序/配置域或目标不一致，已暂停发送；官方账号未核");
      if (status === "deleted") expect(card.textContent).toContain("原会话已删除；官方账号未核，需先确认账号并手动重新绑定");
    },
  );

  it("Codex 与 DSH 在面板分列：Codex 已核，DSH 不适用，均不要求 ACP 未核确认", async () => {
    installFetch((call) => {
      if (call.path.endsWith("/agent-links/catalog")) return apiOk(catalogFor("local"));
      if (call.path.endsWith("/agent-links/binding")) return apiOk({ binding: null });
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    fireEvent.click(screen.getByRole("radio", { name: "默认指挥" }));
    await waitFor(() => expect(screen.getByText(/官方账号：不适用（本机 DeepSeek Harness 宿主/)).toBeTruthy());
    expect(screen.queryByLabelText("已在目标应用核对当前账号与目标会话归属")).toBeNull();
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "chatgpt" } });
    fireEvent.click(screen.getByRole("radio", { name: "包内 Codex" }));
    await waitFor(() => expect(screen.getByText(/官方账号：已核（由 ChatGPT·包内 Codex 驱动返回的稳定账号摘要确认。/)).toBeTruthy());
    expect(screen.queryByLabelText("已在目标应用核对当前账号与目标会话归属")).toBeNull();
  });
});

function bindLinkKeys(): string[] {
  const bind = linkCalls().find((call) => call.path.endsWith("/bind"));
  return bind ? Object.keys(bind.body ?? {}).filter((key) => ["accountConfirmed", "accountVerified", "confirmed", "verified"].includes(key)) : [];
}
