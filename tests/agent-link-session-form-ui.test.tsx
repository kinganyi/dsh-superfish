// @vitest-environment jsdom
/**
 * SessionLinkForm UI tests (synthetic catalog/binding + mocked fetch).
 * Covers: open-only GET, accessibility labels, tier prefill (never auto-downgrade), 4-tier list,
 * verified candidates, target search & bind body, modelStale guard, embedded ref.submit(),
 * unchanged external binding idempotency, own session selector, and button type/no form submit.
 */
import { createRef } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { QuickSessionDialog } from "../src/client/stage-n1/project-follow/quick-session.tsx";
import { panels } from "../src/client/stage-n1/project-follow/panels.tsx";
import {
  SessionLinkForm,
  type SessionLinkFormHandle,
  type SessionLinkFormProps,
} from "../src/client/agent-link/SessionLinkForm.tsx";
import type { UnifiedLinkSubmitResult } from "../src/client/agent-link/session-link-submit.ts";
import type {
  LinkApp,
  LinkBinding,
  LinkCapabilities,
  LinkCatalog,
  LinkEntry,
  LinkTarget,
} from "../src/client/agent-link/api.ts";
import type { SessionDto } from "../src/client/api.ts";

const originalFetch = globalThis.fetch;
const WS = "D:\\sample\\ws";
const UID = "ses_test_1";

interface Call {
  readonly method: string;
  readonly path: string;
  readonly search: URLSearchParams;
  readonly body: any;
}

let calls: Call[] = [];
let catalog: LinkCatalog;
let binding: LinkBinding | null = null;
let probeCatalog: LinkCatalog | null = null;
let bindResponder: ((body: any) => Response) | null = null;

function makeCaps(tiers: LinkCapabilities["tiers"], models: string[]): LinkCapabilities {
  return { tiers, create: true, resume: true, context: true, observe: true, models };
}

function makeEntry(app: LinkApp, overrides: Partial<LinkEntry> = {}): LinkEntry {
  return {
    app,
    installed: true,
    executable: `D:\\sample\\${app}\\run.exe`,
    dataDir: `D:\\sample\\${app}-data`,
    detail: `${app} 合成发现`,
    capabilities: makeCaps({ sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" }, []),
    scope: { app, deviceId: "local", profileId: `prof-${app}`, workspace: WS },
    recommended: null,
    ...overrides,
  };
}

function defaultCatalog(options: { codexModels?: string[] } = {}): LinkCatalog {
  const codexModels = options.codexModels ?? ["codex-1", "codex-2"];
  return {
    devices: [
      { deviceId: "local", label: "本机", online: true },
      { deviceId: "dev-off", label: "远端离线机", online: false },
    ],
    entries: [
      makeEntry("dsh", {
        capabilities: makeCaps({ sidebar: "available", background: "unknown", task: "unknown", connector: "setup" }, []),
        recommended: "sidebar",
      }),
      makeEntry("codex", {
        detail: "Codex 合成发现",
        capabilities: makeCaps({ sidebar: "unsupported", background: "available", task: "unknown", connector: "setup" }, codexModels),
        recommended: "background",
      }),
      makeEntry("chatgpt", {
        capabilities: makeCaps({ sidebar: "unsupported", background: "unsupported", task: "unknown", connector: "setup" }, []),
        recommended: null,
      }),
      makeEntry("antigravity", {
        capabilities: makeCaps({ sidebar: "available", background: "unsupported", task: "unknown", connector: "setup" }, ["agy-1"]),
        recommended: "sidebar",
      }),
      makeEntry("workbuddy", {
        capabilities: makeCaps({ sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" }, []),
        recommended: null,
      }),
      makeEntry("zcode", {
        capabilities: makeCaps({ sidebar: "available", background: "unknown", task: "unsupported", connector: "setup" }, ["zc-1", "zc-2"]),
        recommended: "connector",
      }),
    ],
    commandReady: true,
    directReady: false,
  };
}

function makeBinding(overrides: Partial<LinkBinding> = {}): LinkBinding {
  return {
    sessionUid: UID,
    generation: 5,
    deviceId: "local",
    app: "codex",
    profileId: "prof-codex",
    workspace: WS,
    nativeId: null,
    title: "接续会话A",
    tier: "background",
    mode: "command",
    model: "codex-1",
    keepContext: true,
    status: "ready",
    ...overrides,
  };
}

const TARGETS: readonly LinkTarget[] = [
  { app: "codex", deviceId: "local", profileId: "prof-codex", workspace: WS, nativeId: "nat-1", title: "旧会话" },
];

const SESSIONS: SessionDto[] = [
  {
    sessionUid: "ses_real_1",
    host: "dsh",
    sessionId: "host-s1",
    botId: "botAlpha",
    botName: "伙伴甲",
    projectId: null,
    projectKey: null,
    streamId: null,
    parentSessionUid: null,
    cwd: WS,
    title: "发布准备会话",
    status: "active",
    timelineSummary: null,
    openedAt: "2026-12-29T09:00:00.000Z",
    lastSeenAt: null,
    closedAt: null,
  },
];

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => payload,
  } as unknown as Response;
}

function apiOk(data: unknown, status = 200): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-29T00:00:00.000Z", durationMs: 1 } }, status);
}

function apiFail(message: string, code = "TEST_FAIL", status = 400): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-29T00:00:00.000Z", durationMs: 1 } }, status);
}

function installFetch(): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const url = new URL(raw, "http://localhost");
    let body: any = null;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const method = (init?.method ?? "GET").toUpperCase();
    const pathname = url.pathname;
    calls.push({ method, path: pathname, search: url.searchParams, body });

    if (method === "GET" && pathname === "/superfish/api/agent-links/catalog") return apiOk(catalog);
    if (method === "GET" && pathname === "/superfish/api/agent-links/binding") return apiOk({ binding });
    if (method === "GET" && pathname === "/superfish/api/sessions") return apiOk(SESSIONS);
    if (method === "POST" && pathname === "/superfish/api/agent-links/probe") {
      return apiOk(probeCatalog ?? catalog);
    }
    if (method === "POST" && pathname === "/superfish/api/agent-links/targets") {
      const targets: readonly LinkTarget[] = body?.app === "antigravity"
        ? [{ app: "antigravity", deviceId: "local", profileId: "prof-antigravity", workspace: WS, nativeId: "nat-agy", title: "已有绑定标题" }]
        : TARGETS;
      return apiOk({ targets, complete: true });
    }
    if (method === "POST" && pathname === "/superfish/api/agent-links/bind") {
      if (bindResponder) return bindResponder(body);
      const saved = makeBinding({
        generation: 3,
        app: body.app,
        deviceId: body.deviceId,
        profileId: body.profileId,
        workspace: body.workspace,
        nativeId: body.nativeId,
        title: body.title,
        tier: body.tier,
        mode: body.mode,
        ...(typeof body.model === "string" ? { model: body.model } : {}),
        keepContext: body.keepContext,
      });
      return apiOk({ binding: saved });
    }
    return apiFail(`unhandled ${method} ${pathname}`, "NOT_FOUND", 404);
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  calls = [];
  catalog = defaultCatalog();
  binding = null;
  probeCatalog = null;
  bindResponder = null;
  clearSuperfishCache();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  clearSuperfishCache();
});

function section(): HTMLElement {
  const el = document.querySelector('section[aria-label="智能体接续"]');
  expect(el).toBeTruthy();
  return el as HTMLElement;
}

describe("SessionLinkForm", () => {
  it("挂载只发 GET；默认显示当前为本机本体；无障碍标签齐全；刷新绑定只发 GET /binding 且不触发外层表单", async () => {
    installFetch();
    const outerSpy = vi.fn();
    const ref = createRef<SessionLinkFormHandle>();
    render(
      <form onSubmit={(event) => { event.preventDefault(); outerSpy(); }}>
        <SessionLinkForm ref={ref} sessionUid={UID} />
      </form>,
    );

    const root = section();
    expect(root.className).toContain("sf-slf-root");
    expect(root.className).toContain("sfal-panel");
    expect(screen.getByText("当前为本机本体")).toBeTruthy();
    expect(screen.getByText("选择接续目标")).toBeTruthy();
    expect(screen.getByLabelText("接续设备")).toBeTruthy();
    expect(screen.getByLabelText("目标应用")).toBeTruthy();
    const selfRadio = screen.getByRole("radio", { name: "本体" }) as HTMLInputElement;
    expect(selfRadio.checked).toBe(true);
    expect(screen.getByRole("radio", { name: "指挥" })).toBeTruthy();
    const directRadio = screen.getByRole("radio", { name: "程序穿透" }) as HTMLInputElement;
    expect(directRadio.disabled).toBe(true);

    await waitFor(() => {
      expect(calls.some((call) => call.method === "GET" && call.path === "/superfish/api/agent-links/catalog")).toBe(true);
      expect(calls.some((call) => call.method === "GET" && call.path === "/superfish/api/agent-links/binding")).toBe(true);
    });
    await waitFor(() => {
      expect((screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement).disabled).toBe(false);
    });
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();

    // 所有按钮都是 type="button"（无表单提交按钮）
    for (const button of root.querySelectorAll("button")) {
      expect(button.getAttribute("type")).toBe("button");
    }

    const bindingCallsBefore = calls.filter((call) => call.method === "GET" && call.path === "/superfish/api/agent-links/binding").length;
    fireEvent.click(screen.getByRole("button", { name: "刷新绑定" }));
    await waitFor(() => {
      const bindingCallsAfter = calls.filter((call) => call.method === "GET" && call.path === "/superfish/api/agent-links/binding").length;
      expect(bindingCallsAfter).toBe(bindingCallsBefore + 1);
    });
    expect(outerSpy).not.toHaveBeenCalled();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("切到 Antigravity 预填推荐可用档位并呈现四档能力；切到 ZCode 推荐不可用时不自动降档并显示提示", async () => {
    installFetch();
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} initialApp="codex" initialMode="command" />);

    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标"));
    expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("background");
    expect(screen.getByText("程序/配置域：已核实")).toBeTruthy();
    const modelSelect = screen.getByLabelText("目标模型") as HTMLSelectElement;
    expect(Array.from(modelSelect.options).map((option) => option.value)).toEqual(["", "codex-1", "codex-2"]);

    // Antigravity：推荐档位 sidebar 可用 → 预填；四档能力文案与已验证候选。
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "antigravity" } });
    expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("sidebar");
    const agyTierList = screen.getByLabelText("Antigravity 四档能力");
    expect(agyTierList.querySelectorAll("li")).toHaveLength(4);
    expect(agyTierList.textContent).toContain("侧栏接续：可用");
    expect(agyTierList.textContent).toContain("后台对话：不支持：目标未提供这项能力");
    expect(agyTierList.textContent).toContain("连接器：需要安装或配置：需要先安装或配置对应组件/连接器");
    expect(screen.getByLabelText("Antigravity 已验证档位候选").textContent).toBe("已验证候选：侧栏接续（可手动选择）");
    expect(screen.getByRole("checkbox", { name: "已在目标应用核对当前账号与目标会话归属" })).toBeTruthy();
    expect(Array.from((screen.getByLabelText("目标模型") as HTMLSelectElement).options).map((option) => option.value)).toEqual(["", "agy-1"]);

    // ZCode：推荐档位 connector 证据为 setup → 不自动降档到 sidebar，档位留空并显示 rec.note。
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("");
    expect(screen.getByLabelText("ZCode 已验证档位候选").textContent).toBe("已验证候选：侧栏接续（可手动选择）");
    expect(screen.getByText("建议档位「连接器」当前为「需要安装或配置」（需要先安装或配置对应组件/连接器），不会自动改用下一档，请手动选择已验证的能力。")).toBeTruthy();
    expect(Array.from((screen.getByLabelText("目标模型") as HTMLSelectElement).options).map((option) => option.value)).toEqual(["", "zc-1", "zc-2"]);
    expect(screen.getByText("程序穿透")).toBeTruthy();
    expect(ref.current!.evaluate().ok).toBe(false);
    expect(ref.current!.evaluate().reason).toBe("请选择已验证可用的档位");

    // 手动选择一个已验证可用的档位后，仍需选择目标会话（existing 默认模式）。
    fireEvent.change(screen.getByLabelText("接续档位"), { target: { value: "sidebar" } });
    expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标");
    // 切到新建目标（标题自动填默认值），此时才轮到 ZCode 未核账号确认守卫。
    fireEvent.click(screen.getByRole("button", { name: "新建目标" }));
    expect((screen.getByLabelText("目标会话名称") as HTMLInputElement).value).toBe("新目标会话");
    expect(ref.current!.evaluate().reason).toBe("请先勾选确认已在目标应用核对当前账号与目标会话归属");
  });

  it("指挥模式：查找目标并绑定；POST body 正确；成功后只显示单一结论", async () => {
    installFetch();
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} initialApp="codex" initialMode="command" />);
    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标"));

    fireEvent.change(screen.getByLabelText("查找原会话"), { target: { value: "旧" } });
    fireEvent.click(screen.getByRole("button", { name: "查找目标" }));
    const targetButton = await screen.findByRole("button", { name: "旧会话" });
    const firstTargetCall = calls.find((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/targets");
    expect(firstTargetCall?.body).toEqual({ sessionUid: UID, deviceId: "local", app: "codex", query: "旧" });
    fireEvent.click(targetButton);
    expect((screen.getByRole("button", { name: "旧会话" }) as HTMLButtonElement).getAttribute("aria-pressed")).toBe("true");
    expect(ref.current!.evaluate().ok).toBe(true);

    let res: UnifiedLinkSubmitResult | undefined;
    await act(async () => {
      res = await ref.current!.submit();
    });
    expect(res?.ok).toBe(true);
    expect(res?.linkStatus).toBe("bound");
    const bindCalls = calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/bind");
    expect(bindCalls).toHaveLength(1);
    expect(bindCalls[0]!.body).toEqual({
      sessionUid: UID,
      expectedGeneration: null,
      deviceId: "local",
      app: "codex",
      profileId: "prof-codex",
      workspace: WS,
      nativeId: "nat-1",
      title: "旧会话",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    // 成功反馈只出现一条明确结论。
    const matchedStatuses = screen.getAllByRole("status").filter((el) => (el.textContent ?? "").includes("已保存绑定（代次 3），不会自动发送测试消息。"));
    expect(matchedStatuses).toHaveLength(1);
  });

  it("modelStale 守卫：目录刷新移除已选模型后 evaluate 失败、submit 不发 bind、界面提示重新选择", async () => {
    installFetch();
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} initialApp="codex" initialMode="command" />);
    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标"));

    const modelSelect = screen.getByLabelText("目标模型") as HTMLSelectElement;
    fireEvent.change(modelSelect, { target: { value: "codex-1" } });
    expect(modelSelect.value).toBe("codex-1");

    probeCatalog = defaultCatalog({ codexModels: ["codex-2"] });
    fireEvent.click(screen.getByRole("button", { name: "探测当前设备应用" }));
    await screen.findByText("目标模型「codex-1」已失效，请重新选择目标模型，或选择「由目标应用决定」");
    // 哨兵 option：select 的实际值不是 ""，而是失效哨兵（防止「显示为空却仍把旧模型视为有效/已清」）
    const staleSelect = screen.getByLabelText("目标模型") as HTMLSelectElement;
    expect(staleSelect.value).toBe("__sf_stale_model__");
    const staleOption = Array.from(staleSelect.options).find((option) => option.value === "__sf_stale_model__");
    expect(staleOption?.disabled).toBe(true);
    expect(staleOption?.textContent).toContain("请重新选择目标模型（原「codex-1」已失效）");
    expect(Array.from(staleSelect.options).find((option) => option.value === "")?.textContent).toBe("明确选择：由目标应用决定");
    const ev = ref.current!.evaluate();
    expect(ev.ok).toBe(false);
    expect(ev.reason).toBe("目标模型已失效，请重新选择目标模型，或明确选择「由目标应用决定」");
    expect((screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement).disabled).toBe(true);

    let res: UnifiedLinkSubmitResult | undefined;
    await act(async () => {
      res = await ref.current!.submit();
    });
    expect(res?.ok).toBe(false);
    expect(res?.reason).toBe("目标模型已失效，请重新选择目标模型，或明确选择「由目标应用决定」");
    expect(calls.some((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/bind")).toBe(false);

    // 探测请求不带 app 字段（保持契约）。
    const probeCall = calls.find((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/probe");
    expect(probeCall?.body).toEqual({ deviceId: "local", sessionUid: UID });
    // 探测成功提示与失败后按钮文案的状态机。
    expect(screen.getByText("当前设备探测已完成（仅核实能力证据，不会自动保存绑定或发送消息）。")).toBeTruthy();
  });

  it("切换设备触发 GET 目录刷新且模型被移除：同样触发 modelStale 守卫并阻断提交", async () => {
    installFetch();
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} initialApp="codex" initialMode="command" />);
    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标"));
    fireEvent.change(screen.getByLabelText("目标模型"), { target: { value: "codex-1" } });
    expect((screen.getByLabelText("目标模型") as HTMLSelectElement).value).toBe("codex-1");

    // 下一台设备的目录不再提供 codex-1（由 GET catalog 刷新触发）。
    catalog = defaultCatalog({ codexModels: ["codex-2"] });
    fireEvent.change(screen.getByLabelText("接续设备"), { target: { value: "dev-off" } });
    await waitFor(() => {
      expect(calls.some((call) => call.method === "GET"
        && call.path === "/superfish/api/agent-links/catalog"
        && call.search.get("deviceId") === "dev-off")).toBe(true);
    });
    await screen.findByText("目标模型「codex-1」已失效，请重新选择目标模型，或选择「由目标应用决定」");
    expect(ref.current!.evaluate().ok).toBe(false);
    expect(ref.current!.evaluate().reason).toBe("目标模型已失效，请重新选择目标模型，或明确选择「由目标应用决定」");
    expect((screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement).disabled).toBe(true);
    let res: UnifiedLinkSubmitResult | undefined;
    await act(async () => {
      res = await ref.current!.submit();
    });
    expect(res?.ok).toBe(false);
    expect(calls.some((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/bind")).toBe(false);
  });

  it("探测失败时 role=alert 显示原因并把按钮改为重新探测", async () => {
    catalog = defaultCatalog();
    installFetch();
    const originalFetchImpl = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
      const url = new URL(raw, "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.pathname === "/superfish/api/agent-links/probe") {
        return apiFail("合成探测失败原因", "PROBE_TIMEOUT", 500);
      }
      return originalFetchImpl(input, init);
    }) as unknown as typeof fetch;

    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} initialApp="codex" initialMode="command" />);
    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标"));
    fireEvent.click(screen.getByRole("button", { name: "探测当前设备应用" }));
    await screen.findByText("探测当前设备失败：合成探测失败原因");
    expect(screen.getByRole("button", { name: "重新探测" })).toBeTruthy();
  });

  it("embedded=true 不渲染底部按钮，外层 ref.submit() 正常返回结果", async () => {
    installFetch();
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} embedded />);
    await waitFor(() => expect(ref.current!.evaluate().ok).toBe(true));
    expect(screen.queryByRole("button", { name: "确认绑定" })).toBeNull();
    let res: UnifiedLinkSubmitResult | undefined;
    await act(async () => {
      res = await ref.current!.submit();
    });
    expect(res).toEqual({
      ok: true,
      linkStatus: "unchanged-self",
      binding: null,
      reason: null,
      message: "当前为本机本体，无需变更接续设置",
    });
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });

  it("已有外部绑定与草稿完全一致：ref.submit() 幂等 unchanged-self 且 bind 0 次；改模型后 bind 1 次并携带当前代次", async () => {
    binding = makeBinding({ model: "codex-1", nativeId: null, title: "接续会话A", generation: 5 });
    installFetch();
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} embedded />);
    await waitFor(() => expect(ref.current!.evaluate().ok).toBe(true));
    const initialEval = ref.current!.evaluate();
    expect(initialEval.isNoop).toBe(true);
    expect(initialEval.unchangedBinding).toBe(true);
    expect((screen.getByLabelText("目标会话名称") as HTMLInputElement).value).toBe("接续会话A");
    expect((screen.getByLabelText("目标模型") as HTMLSelectElement).value).toBe("codex-1");

    let first: UnifiedLinkSubmitResult | undefined;
    await act(async () => {
      first = await ref.current!.submit();
    });
    expect(first?.ok).toBe(true);
    expect(first?.linkStatus).toBe("unchanged-self");
    expect(first?.message).toBe("接续绑定保持不变");
    expect(first?.binding?.generation).toBe(5);
    expect(calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/bind")).toHaveLength(0);

    // 改模型 → 恢复变更，submit 调用 bind 1 次并携带当前代次 5。
    fireEvent.change(screen.getByLabelText("目标模型"), { target: { value: "codex-2" } });
    await waitFor(() => expect(ref.current!.evaluate().ok).toBe(true));
    expect(ref.current!.evaluate().isNoop).toBe(false);
    let second: UnifiedLinkSubmitResult | undefined;
    await act(async () => {
      second = await ref.current!.submit();
    });
    expect(second?.ok).toBe(true);
    expect(second?.linkStatus).toBe("bound");
    const bindCalls = calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/bind");
    expect(bindCalls).toHaveLength(1);
    expect(bindCalls[0]!.body).toMatchObject({
      sessionUid: UID,
      expectedGeneration: 5,
      app: "codex",
      deviceId: "local",
      tier: "background",
      mode: "command",
      model: "codex-2",
      nativeId: null,
      title: "接续会话A",
      keepContext: true,
    });
  });

  it("已有外部绑定时改 targetTitle 也会恢复调用 bind 并携带当前代次", async () => {
    binding = makeBinding({ model: "codex-1", nativeId: null, title: "接续会话A", generation: 8 });
    installFetch();
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} embedded />);
    await waitFor(() => expect(ref.current!.evaluate().ok).toBe(true));
    fireEvent.change(screen.getByLabelText("目标会话名称"), { target: { value: "接续会话B" } });
    await waitFor(() => expect(ref.current!.evaluate().ok).toBe(true));
    expect(ref.current!.evaluate().isNoop).toBe(false);
    let res: UnifiedLinkSubmitResult | undefined;
    await act(async () => {
      res = await ref.current!.submit();
    });
    expect(res?.ok).toBe(true);
    const bindCalls = calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/bind");
    expect(bindCalls).toHaveLength(1);
    expect(bindCalls[0]!.body).toMatchObject({ expectedGeneration: 8, title: "接续会话B" });
  });

  it("未传 sessionUid：顶部侧栏会话下拉来自 GET /sessions；未选时不能保存并提示，选定后可正常提交", async () => {
    installFetch();
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} />);
    expect(await screen.findByText("当前为本机本体")).toBeTruthy();
    const combo = await screen.findByRole("combobox", { name: "侧栏会话" });
    await waitFor(() => {
      expect(calls.some((call) => call.method === "GET" && call.path === "/superfish/api/sessions")).toBe(true);
    });

    expect(ref.current!.evaluate().ok).toBe(false);
    expect(ref.current!.evaluate().reason).toBe("请先选择要接续的会话");
    expect(screen.getByText("请先选择要接续的会话")).toBeTruthy();
    const save = screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    let blocked: UnifiedLinkSubmitResult | undefined;
    await act(async () => {
      blocked = await ref.current!.submit();
    });
    expect(blocked?.ok).toBe(false);
    expect(blocked?.message).toBe("请先选择要接续的会话");
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    fireEvent.change(combo, { target: { value: "发布准备" } });
    const option = await screen.findByRole("option", { name: /发布准备会话/ });
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    await waitFor(() => {
      expect(calls.some((call) => call.method === "GET"
        && call.path === "/superfish/api/agent-links/binding"
        && call.search.get("sessionUid") === "ses_real_1")).toBe(true);
    });
    await waitFor(() => expect(ref.current!.evaluate().ok).toBe(true));
    expect((screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "确认绑定" }));
    await screen.findByText("当前为本机本体，无需变更接续设置");
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("已有绑定（Antigravity）：当前绑定元素、四档能力、已验证候选、账号确认与按钮不触发表单提交", async () => {
    binding = makeBinding({
      app: "antigravity",
      mode: "command",
      tier: "sidebar",
      model: "agy-1",
      nativeId: "nat-agy",
      title: "已有绑定标题",
      generation: 2,
      profileId: "prof-antigravity",
      workspace: WS,
    });
    installFetch();
    const outerSpy = vi.fn();
    const ref = createRef<SessionLinkFormHandle>();
    render(
      <form onSubmit={(event) => { event.preventDefault(); outerSpy(); }}>
        <SessionLinkForm ref={ref} sessionUid={UID} embedded />
      </form>,
    );

    // P1-3：已绑定的外部会话未改任何字段（scope 已核实并与 binding 一致）→ 初始即纯 noop，不要求重勾账号确认。
    await waitFor(() => {
      const ev = ref.current!.evaluate();
      expect(ev.ok).toBe(true);
      expect(ev.isNoop).toBe(true);
      expect(ev.unchangedBinding).toBe(true);
    });
    const currentBinding = screen.getByLabelText("当前绑定");
    expect(currentBinding.textContent).toContain("已有绑定标题");
    expect(currentBinding.textContent).toContain("在原会话继续");
    expect(screen.getByText("程序/配置域：已核实")).toBeTruthy();
    const commandRadio = screen.getByRole("radio", { name: "指挥" }) as HTMLInputElement;
    expect(commandRadio.checked).toBe(true);
    expect((screen.getByRole("radio", { name: "本体" }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByRole("radio", { name: "程序穿透" })).toBeTruthy();
    expect((screen.getByLabelText("接续档位") as HTMLSelectElement).value).toBe("sidebar");
    expect(screen.getByLabelText("Antigravity 四档能力").querySelectorAll("li")).toHaveLength(4);
    expect(screen.getByLabelText("Antigravity 四档能力").textContent).toContain("侧栏接续：可用");
    expect(screen.getByLabelText("Antigravity 已验证档位候选").textContent).toBe("已验证候选：侧栏接续（可手动选择）");
    expect((screen.getByLabelText("目标模型") as HTMLSelectElement).value).toBe("agy-1");

    const root = section();
    for (const button of root.querySelectorAll("button")) {
      expect(button.getAttribute("type")).toBe("button");
    }

    // 刷新绑定、查找目标都不应触发外层表单提交。
    fireEvent.click(screen.getByRole("button", { name: "刷新绑定" }));
    fireEvent.change(screen.getByLabelText("查找原会话"), { target: { value: "旧" } });
    fireEvent.click(screen.getByRole("button", { name: "查找目标" }));
    await waitFor(() => {
      expect(calls.some((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/targets")).toBe(true);
    });
    expect(outerSpy).not.toHaveBeenCalled();
    // 仅查找候选（子集含当前 nativeId）不改字段 → 仍为 noop
    expect(ref.current!.evaluate().isNoop).toBe(true);

    // 字段真正改动（改为新建目标）→ 未核账号守卫恢复拦截。
    fireEvent.click(screen.getByRole("button", { name: "新建目标" }));
    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请先勾选确认已在目标应用核对当前账号与目标会话归属"));
    expect(ref.current!.evaluate().ok).toBe(false);
    expect(ref.current!.evaluate().isNoop).toBe(false);

    // 勾选账号确认后评估通过。
    const confirmBox = screen.getByRole("checkbox", { name: "已在目标应用核对当前账号与目标会话归属" });
    fireEvent.click(confirmBox);
    await waitFor(() => expect(ref.current!.evaluate().ok).toBe(true));
    expect(ref.current!.evaluate().isNoop).toBe(false);
  });

  it("standalone 下拉点选后手动改字：提示重新点选、effectiveUid 清空、submit 零 bind/unbind；重新点选恢复正常", async () => {
    installFetch();
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} initialApp="codex" initialMode="command" />);
    expect(await screen.findByText("当前为本机本体")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏会话列表" }));
    const option = await screen.findByRole("option", { name: /发布准备会话/ });
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    await waitFor(() => {
      expect(calls.some((call) => call.method === "GET" && call.path === "/superfish/api/agent-links/binding"
        && call.search.get("sessionUid") === "ses_real_1")).toBe(true);
    });
    // 点选顺序：onChange(label) 先清、onSelect(option) 后设 → 最终 effectiveUid 仍是选中项（等该会话目录/绑定加载完成）。
    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标"));
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    // 手动改字：已点选的目标 uid 立即失效（防「显示 A 实际绑 B」）
    const combo = screen.getByRole("combobox", { name: "侧栏会话" }) as HTMLInputElement;
    fireEvent.change(combo, { target: { value: "晨会" } });
    expect(screen.getByText("文字已修改，请从下拉点选要接续的会话")).toBeTruthy();
    expect(ref.current!.evaluate().ok).toBe(false);
    expect(ref.current!.evaluate().reason).toBe("请先选择要接续的会话");
    let blocked: UnifiedLinkSubmitResult | undefined;
    await act(async () => {
      blocked = await ref.current!.submit();
    });
    expect(blocked?.ok).toBe(false);
    expect(blocked?.reason).toBe("请先选择要接续的会话");
    expect(calls.some((call) => call.method === "POST"
      && (call.path === "/superfish/api/agent-links/bind" || call.path === "/superfish/api/agent-links/unbind"))).toBe(false);

    // 关菜单清过滤词后重新点选恢复
    fireEvent.keyDown(combo, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏会话列表" }));
    const again = await screen.findByRole("option", { name: /发布准备会话/ });
    fireEvent.mouseDown(again);
    fireEvent.click(again);
    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标"));
    expect(screen.queryByText("文字已修改，请从下拉点选要接续的会话")).toBeNull();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
  });

  it("modelStale 恢复路径：select 值为哨兵；选「明确选择：由目标应用决定」清空失效态并按不带 model 提交", async () => {
    installFetch();
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} initialApp="codex" initialMode="command" />);
    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标"));
    const modelSelect = screen.getByLabelText("目标模型") as HTMLSelectElement;
    fireEvent.change(modelSelect, { target: { value: "codex-1" } });
    fireEvent.click(screen.getByRole("button", { name: "新建目标" }));
    expect((screen.getByLabelText("目标会话名称") as HTMLInputElement).value).toBe("新目标会话");
    expect(ref.current!.evaluate().ok).toBe(true);

    probeCatalog = defaultCatalog({ codexModels: ["codex-2"] });
    fireEvent.click(screen.getByRole("button", { name: "探测当前设备应用" }));
    await screen.findByText("目标模型「codex-1」已失效，请重新选择目标模型，或选择「由目标应用决定」");
    const staleSelect = screen.getByLabelText("目标模型") as HTMLSelectElement;
    expect(staleSelect.value).toBe("__sf_stale_model__");
    const staleOption = Array.from(staleSelect.options).find((option) => option.value === "__sf_stale_model__");
    expect(staleOption?.disabled).toBe(true);
    expect(staleOption?.textContent).toContain("请重新选择目标模型（原「codex-1」已失效）");
    const decideOption = Array.from(staleSelect.options).find((option) => option.value === "");
    expect(decideOption?.textContent).toBe("明确选择：由目标应用决定");
    expect(ref.current!.evaluate().ok).toBe(false);
    expect((screen.getByRole("button", { name: "确认绑定" }) as HTMLButtonElement).disabled).toBe(true);

    // 显式选「由目标应用决定」：modelStale 清空、选择恢复有效、可提交
    fireEvent.change(staleSelect, { target: { value: "" } });
    expect(screen.queryByText("目标模型「codex-1」已失效，请重新选择目标模型，或选择「由目标应用决定」")).toBeNull();
    expect((screen.getByLabelText("目标模型") as HTMLSelectElement).value).toBe("");
    expect(ref.current!.evaluate().ok).toBe(true);
    expect(ref.current!.evaluate().isNoop).toBe(false);

    let res: UnifiedLinkSubmitResult | undefined;
    await act(async () => {
      res = await ref.current!.submit();
    });
    expect(res?.ok).toBe(true);
    expect(res?.linkStatus).toBe("bound");
    const bindCalls = calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/bind");
    expect(bindCalls).toHaveLength(1);
    expect("model" in bindCalls[0]!.body).toBe(false);
    expect(bindCalls[0]!.body).toMatchObject({
      sessionUid: UID,
      app: "codex",
      tier: "background",
      mode: "command",
      nativeId: null,
      title: "新目标会话",
    });
  });

  it("切换协作模式（指挥 ↔ 程序穿透 ↔ 本体）保留已选 nativeId 与目标标题，不强迫重查目标", async () => {
    catalog = { ...defaultCatalog(), directReady: true };
    installFetch();
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} initialApp="codex" initialMode="command" />);
    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标"));
    fireEvent.change(screen.getByLabelText("查找原会话"), { target: { value: "旧" } });
    fireEvent.click(screen.getByRole("button", { name: "查找目标" }));
    const targetButton = await screen.findByRole("button", { name: "旧会话" });
    fireEvent.click(targetButton);
    expect(ref.current!.evaluate().ok).toBe(true);

    // command → direct：保留已选目标
    fireEvent.click(screen.getByRole("radio", { name: "程序穿透" }));
    expect((screen.getByRole("button", { name: "旧会话" }) as HTMLButtonElement).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(ref.current!.evaluate().ok).toBe(true));
    expect(ref.current!.evaluate().effectiveLinkMode).toBe("direct");

    // direct → self：外部区隐藏；→ command：已选目标仍在
    fireEvent.click(screen.getByRole("radio", { name: "本体" }));
    expect(screen.queryByRole("button", { name: "旧会话" })).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "指挥" }));
    const restored = screen.getByRole("button", { name: "旧会话" }) as HTMLButtonElement;
    expect(restored.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("已选目标会话：旧会话")).toBeTruthy();
    await waitFor(() => expect(ref.current!.evaluate().ok).toBe(true));
    expect(ref.current!.evaluate().effectiveLinkMode).toBe("command");
    // 全程没有重新查找目标
    expect(calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/targets")).toHaveLength(1);
  });

  it("切换目标应用后，旧应用迟到的查找目标响应被丢弃，不覆盖新应用", async () => {
    installFetch();
    const baseFetch = globalThis.fetch;
    let releaseTargets: (() => void) | null = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
      const url = new URL(raw, "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.pathname === "/superfish/api/agent-links/targets") {
        await new Promise<void>((resolve) => { releaseTargets = resolve; });
      }
      return baseFetch(input, init);
    }) as unknown as typeof fetch;
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} initialApp="codex" initialMode="command" />);
    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标"));

    fireEvent.change(screen.getByLabelText("查找原会话"), { target: { value: "旧" } });
    fireEvent.click(screen.getByRole("button", { name: "查找目标" }));
    expect((screen.getByRole("button", { name: "正在查找…" }) as HTMLButtonElement).disabled).toBe(true);

    // 切到另一个应用（zcode），旧 codex 查找仍在途
    fireEvent.change(screen.getByLabelText("目标应用"), { target: { value: "zcode" } });
    expect(screen.queryByRole("button", { name: "旧会话" })).toBeNull();
    // 查找按钮已复位（旧请求不再让新应用处于加载态）
    expect((screen.getByRole("button", { name: "查找目标" }) as HTMLButtonElement).disabled).toBe(false);

    // 解析旧响应（TARGETS 含「旧会话」）→ 必须被丢弃
    await act(async () => {
      releaseTargets?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole("button", { name: "旧会话" })).toBeNull();
    expect(screen.getByRole("button", { name: "查找目标" })).toBeTruthy();
  });

  it("切设备后旧设备的迟到 probe 不覆盖新设备目录，也不卡住探测按钮", async () => {
    installFetch();
    const baseFetch = globalThis.fetch;
    let releaseProbe: (() => void) | null = null;
    let probedDevice: string | null = null;
    const remoteCatalog = defaultCatalog({ codexModels: ["codex-9"] });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
      const url = new URL(raw, "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === "/superfish/api/agent-links/catalog" && url.searchParams.get("deviceId") === "dev-off") {
        return apiOk(remoteCatalog);
      }
      if (method === "POST" && url.pathname === "/superfish/api/agent-links/probe") {
        const parsed = typeof init?.body === "string" ? JSON.parse(init.body) : null;
        probedDevice = parsed?.deviceId ?? null;
        await new Promise<void>((resolve) => { releaseProbe = resolve; });
        return apiOk(defaultCatalog({ codexModels: ["codex-old"] }));
      }
      return baseFetch(input, init);
    }) as unknown as typeof fetch;
    const ref = createRef<SessionLinkFormHandle>();
    render(<SessionLinkForm ref={ref} sessionUid={UID} initialApp="codex" initialMode="command" />);
    await waitFor(() => expect(ref.current!.evaluate().reason).toBe("请选择原会话，或明确选择新建目标"));

    fireEvent.click(screen.getByRole("button", { name: "探测当前设备应用" }));
    expect((screen.getByRole("button", { name: "正在探测…" }) as HTMLButtonElement).disabled).toBe(true);

    // 设备 local 的 probe 在途，切换到另一台设备 → 立即恢复可用并拉取 B 目录
    fireEvent.change(screen.getByLabelText("接续设备"), { target: { value: "dev-off" } });
    expect((screen.getByRole("button", { name: "探测当前设备应用" }) as HTMLButtonElement).disabled).toBe(false);
    await waitFor(() => {
      const opts = Array.from((screen.getByLabelText("目标模型") as HTMLSelectElement).options).map((option) => option.value);
      expect(opts).toContain("codex-9");
    });
    // 旧 probe 迟滞：即使它在 B 目录之后才 settle，也必须丢弃
    await act(async () => {
      releaseProbe?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(probedDevice).toBe("local");
    const optsAfter = Array.from((screen.getByLabelText("目标模型") as HTMLSelectElement).options).map((option) => option.value);
    expect(optsAfter).toContain("codex-9");
    expect(optsAfter).not.toContain("codex-old");
    expect(screen.getByRole("button", { name: "探测当前设备应用" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "正在探测…" })).toBeNull();
  });
});

describe("panels 项目会话 · SessionEditor 外层统一保存集成", () => {
  const PANEL_SESSION = {
    sessionUid: "s1", name: "剪辑间", botName: "伙伴一", hostSessionId: "host-s1", botId: "b1", roleTitle: "制作",
    status: "idle", roleKey: "worker", locationGroup: "local", deviceId: null, executorKind: "dsh",
    executorModel: "对话一号", shareRule: "confirm_each", membershipId: null,
  } as never;
  const PANEL_PROJECT = {
    id: "p1", name: "项目甲", description: "", rootPaths: [], archived: false, updatedAt: "2026-12-29T00:00:00.000Z",
    sessionCount: 1, outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 },
    goalContent: null, goalVersion: null, streams: [{ streamId: "stream-1", name: "分组一", status: "active" }],
  } as never;
  const PANEL_BOTS = [{ botId: "b1", name: "伙伴一", description: null, avatarUrl: null }];
  const N1_CATALOG = [
    {
      group: "local", deviceId: null, label: "本设备", online: true, executors: [
        { kind: "dsh", label: "原生", models: ["对话一号", "对话二号"], available: true },
        { kind: "codex", label: "代码助手", models: ["开发一号"], available: true },
      ],
    },
  ] as never;

  function mountSessions() {
    const Sessions = panels.项目会话;
    const updateProjectSession = vi.fn(async (_pid: string, _id: string, patchData: any) => ({ ...(PANEL_SESSION as any), ...patchData }));
    const client = {
      getExecutorCatalog: vi.fn(async () => N1_CATALOG),
      updateProjectSession,
      listCandidateSessions: vi.fn(async () => []),
      bindProjectSessions: vi.fn(async () => []),
      unbindProjectSession: vi.fn(async () => {}),
      listBots: vi.fn(async () => PANEL_BOTS),
    };
    const closeDialog = vi.fn();
    const patched = vi.fn();
    const props = {
      client,
      data: {
        project: PANEL_PROJECT,
        sessions: [PANEL_SESSION],
        settings: { managerSessionUid: null, maxNudgeRounds: 2 },
        outcomes: [],
      },
      patch: patched,
      busy: false,
      run: (work: () => Promise<void>) => { void work(); },
      closeDialog,
      openSession: vi.fn(),
      bots: { value: PANEL_BOTS, setValue: () => {}, pending: null },
    } as never;
    render(<Sessions {...(props as any)} />);
    return { updateProjectSession, closeDialog, patched };
  }

  it("未展开高级模式：保存只走 updateProjectSession，不挂载接续表单、不发任何 bind，提示正常", async () => {
    installFetch();
    const { updateProjectSession, closeDialog } = mountSessions();
    const saveBtn = await screen.findByRole("button", { name: "保存会话设置" });
    expect(screen.queryByLabelText("智能体接续")).toBeNull();
    fireEvent.click(saveBtn);
    await waitFor(() => expect(updateProjectSession).toHaveBeenCalledTimes(1));
    expect(updateProjectSession).toHaveBeenCalledWith("p1", "s1", { botId: "b1", role: "worker", streamId: null });
    const status = await screen.findByText(/会话设置已保存/);
    expect(status.closest('[role="status"]') ?? status).toBeTruthy();
    expect(calls.some((call) => call.method === "POST" && call.path.startsWith("/superfish/api/agent-links/"))).toBe(false);
    expect(closeDialog).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("展开高级模式：外部接续未生效如实提示并保留表单；探测核验后重试成功，未改字段为 noop 零 bind", async () => {
    // 初始目录：codex entry scope 未核实
    const base = defaultCatalog();
    catalog = {
      ...base,
      entries: base.entries.map((entry) => entry.app === "codex"
        ? makeEntry("codex", {
          scope: null,
          capabilities: makeCaps({ sidebar: "unsupported", background: "available", task: "unknown", connector: "setup" }, ["codex-1", "codex-2"]),
          recommended: "background",
        })
        : entry),
    };
    binding = makeBinding({
      sessionUid: "s1", generation: 2, app: "codex", profileId: "prof-codex", workspace: WS,
      nativeId: "nat-1", title: "旧会话", tier: "background", mode: "command", model: "codex-1", keepContext: true, status: "ready",
    });
    installFetch();
    const { updateProjectSession, closeDialog } = mountSessions();
    await screen.findByRole("button", { name: "保存会话设置" });
    fireEvent.click(screen.getByRole("button", { name: "高级模式" }));
    expect(await screen.findByLabelText("智能体接续")).toBeTruthy();
    await waitFor(() => {
      expect((screen.getByLabelText("目标模型") as HTMLSelectElement).value).toBe("codex-1");
      expect(screen.getByText("程序/配置域：未核实")).toBeTruthy();
    });

    // 第一次保存：上方设置已保存；外部接续因 scope 未核实而未生效 → role=alert 带原因；不关闭、仍可重试
    fireEvent.click(screen.getByRole("button", { name: "保存会话设置" }));
    await waitFor(() => expect(updateProjectSession).toHaveBeenCalledTimes(1));
    const alert = await screen.findByText(/外部接续未生效/);
    expect(alert.textContent).toContain("上方岗位与伙伴设置已保存");
    expect(alert.textContent).toContain("尚未完成程序/配置域核验，无法绑定");
    expect(alert.textContent).toContain("表单已保留");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(closeDialog).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "保存会话设置" })).toBeTruthy();
    expect(calls.some((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/bind")).toBe(false);

    // 探测当前设备应用 → 返回已核验 scope 的目录
    probeCatalog = defaultCatalog();
    fireEvent.click(screen.getByRole("button", { name: "探测当前设备应用" }));
    await waitFor(() => expect(screen.getByText("程序/配置域：已核实")).toBeTruthy());

    // 第二次保存：属主字段未改且 scope 已核实 → 纯 noop 零 bind；提示保存成功
    fireEvent.click(screen.getByRole("button", { name: "保存会话设置" }));
    await waitFor(() => expect(updateProjectSession).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText(/外部接续未生效/)).toBeNull());
    const saved = await screen.findByText(/会话设置已保存/);
    expect(saved.closest('[role="status"]') ?? saved).toBeTruthy();
    expect(closeDialog).not.toHaveBeenCalled();
    expect(calls.some((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/bind")).toBe(false);
    expect(calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/probe")).toHaveLength(1);
  });
});

// keep type usage for props import check
export type _SessionLinkFormPropsCheck = SessionLinkFormProps;

const QS_PROJECT = {
  id: "project-alpha",
  name: "项目甲",
  description: "",
  rootPaths: [],
  archived: false,
  updatedAt: "2026-12-29T00:00:00.000Z",
  sessionCount: 0,
  outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 },
  goalContent: null,
  goalVersion: null,
  streams: [{ streamId: "stream-1", name: "分组一", status: "active" }],
} as never;
const QS_BOTS = [{ botId: "botAlpha", name: "伙伴甲", description: null, avatarUrl: null }] as never;

function qsQuickCreateMock() {
  return vi.fn(async (_pid: string, input: any) => ({
    session: {
      sessionUid: "ses_new_ext",
      hostSessionId: "host-ext",
      title: input.title,
      role: input.role,
      streamId: input.streamId ?? null,
      membershipId: "membership-1",
      presetId: null,
      model: input.model ?? null,
      noteSaved: input.note ? true : null,
      initialPrompt: input.initialPrompt ? "queued" : null,
    },
  }));
}

function qsExternalCatalog(): LinkCatalog {
  return {
    devices: [{ deviceId: "local", label: "本机", online: true }],
    entries: [
      makeEntry("codex", {
        capabilities: makeCaps({ sidebar: "unsupported", background: "available", task: "unknown", connector: "setup" }, ["codex-1", "codex-2"]),
        recommended: "background",
      }),
      makeEntry("zcode", {
        capabilities: makeCaps({ sidebar: "available", background: "unknown", task: "unsupported", connector: "setup" }, ["zc-1", "zc-2"]),
        recommended: "sidebar",
      }),
    ],
    commandReady: true,
    directReady: true,
  };
}

describe("QuickSessionDialog 一次确定与侧栏会话下拉", () => {
  it("场景 A（安全守卫）：zcode 等未核账号应用即使其余就绪也不会被一次确定静默绑定，只发 GET 并进入就地面板等待人工确认", async () => {
    catalog = qsExternalCatalog();
    binding = null;
    installFetch();
    const quickCreateSession = qsQuickCreateMock();
    const client = { quickCreateSession, quickCreateProjectWithSession: vi.fn() };
    render(<QuickSessionDialog open onClose={() => {}} project={QS_PROJECT} bots={QS_BOTS} client={client as never} />);

    fireEvent.change(screen.getByLabelText("创建后接续"), { target: { value: "zcode" } });
    expect((screen.getByLabelText("创建后协作模式") as HTMLSelectElement).value).toBe("command");
    fireEvent.change(screen.getByLabelText("会话名称"), { target: { value: "ZCode 自动尝试会话" } });
    expect((screen.getByLabelText("会话名称") as HTMLInputElement).value).toBe("ZCode 自动尝试会话");
    fireEvent.change(screen.getByLabelText("初始任务"), { target: { value: "保留未发送的首任务" } });
    fireEvent.click(screen.getByRole("button", { name: "一键建会话" }));

    await screen.findByLabelText("智能体接续");
    await waitFor(() => expect(screen.getByText("请选择原会话，或明确选择新建目标")).toBeTruthy());
    // 选新建目标后仍被账号确认守卫阻断（不替用户勾选未核账号）。
    fireEvent.click(screen.getByRole("button", { name: "新建目标" }));
    await waitFor(() => expect(screen.getByText("请先勾选确认已在目标应用核对当前账号与目标会话归属")).toBeTruthy());
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    const createInput = quickCreateSession.mock.calls[0]![1] as any;
    expect(createInput.initialPrompt ?? null).toBeNull();
    expect(JSON.stringify(createInput)).not.toContain("保留未发送的首任务");
    const linkPosts = calls.filter((call) => call.method === "POST" && call.path.startsWith("/superfish/api/agent-links/"));
    expect(linkPosts).toHaveLength(0);
    expect(calls.some((call) => call.method === "GET" && call.path === "/superfish/api/agent-links/catalog" && call.search.get("sessionUid") === "ses_new_ext")).toBe(true);
    expect(calls.some((call) => call.method === "GET" && call.path === "/superfish/api/agent-links/binding" && call.search.get("sessionUid") === "ses_new_ext")).toBe(true);
    expect(screen.getByText(/外部接续尚未保存。完成下方确认后绑定才会生效/)).toBeTruthy();
    const draft = screen.getByLabelText("首任务草稿（未发送）") as HTMLTextAreaElement;
    expect(draft.value).toBe("保留未发送的首任务");
    expect(draft.readOnly).toBe(true);
    // 未核账号应用的账号确认 checkbox 仍需用户本人勾选。
    expect(screen.getByRole("checkbox", { name: "已在目标应用核对当前账号与目标会话归属" })).toBeTruthy();
  });

  it("场景 A'（一次确定自动绑定）：codex 已核验 scope、commandReady、推荐档位可用且无需账号确认 → 自动 bind 1 次并显示完成接续绑定结论，草稿保留", async () => {
    catalog = qsExternalCatalog();
    binding = null;
    installFetch();
    const quickCreateSession = qsQuickCreateMock();
    const client = { quickCreateSession, quickCreateProjectWithSession: vi.fn() };
    render(<QuickSessionDialog open onClose={() => {}} project={QS_PROJECT} bots={QS_BOTS} client={client as never} />);

    fireEvent.change(screen.getByLabelText("创建后接续"), { target: { value: "codex" } });
    expect((screen.getByLabelText("创建后协作模式") as HTMLSelectElement).value).toBe("command");
    fireEvent.change(screen.getByLabelText("会话名称"), { target: { value: "自动接续会话" } });
    fireEvent.change(screen.getByLabelText("初始任务"), { target: { value: "未发送草稿文本" } });
    fireEvent.click(screen.getByRole("button", { name: "一键建会话" }));

    await screen.findByText(/已创建会话并完成接续绑定（第 3 代），未发送测试消息/);
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    const createInput = quickCreateSession.mock.calls[0]![1] as any;
    expect(createInput.initialPrompt ?? null).toBeNull();
    expect(JSON.stringify(createInput)).not.toContain("未发送草稿文本");
    const bindPosts = calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/bind");
    expect(bindPosts).toHaveLength(1);
    expect(bindPosts[0]!.body).toEqual({
      sessionUid: "ses_new_ext",
      expectedGeneration: null,
      deviceId: "local",
      app: "codex",
      profileId: "prof-codex",
      workspace: WS,
      nativeId: null,
      title: "自动接续会话",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    // 成功结果页：唯一结论、防重复提交、首任务草稿仍未发送、面板已收起。
    expect(screen.getByRole("button", { name: "已创建，请勿重复提交" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "已创建，请勿重复提交" }) as HTMLButtonElement).disabled).toBe(true);
    const draft = screen.getByLabelText("首任务草稿（未发送）") as HTMLTextAreaElement;
    expect(draft.value).toBe("未发送草稿文本");
    expect(draft.readOnly).toBe(true);
    await waitFor(() => expect(screen.queryByLabelText("智能体接续")).toBeNull());
    expect(screen.getByRole("button", { name: "立即打开会话" })).toBeTruthy();
    // 创建回执不被绑定结论改写。
    expect(screen.getByLabelText("会话创建结果").textContent).not.toContain("已保存绑定");

    // P2-5：自动绑定成功后的按钮文案为「查看/调整接续设置」，点入接续视图后结论是「接续绑定已生效」，
    // 绝不出现误导性的「外部接续尚未保存」。
    const adjust = screen.getByRole("button", { name: "查看/调整接续设置" });
    fireEvent.click(adjust);
    await screen.findByText(/接续绑定已生效（第 3 代），不会自动发送首任务草稿/);
    expect(screen.queryByText(/外部接续尚未保存/)).toBeNull();
    expect(screen.queryByText(/已创建会话并完成接续绑定/)).toBeNull();
    expect(screen.getByLabelText("智能体接续")).toBeTruthy();
    // 进入接续设置不产生额外绑定写请求。
    expect(calls.filter((call) => call.method === "POST" && call.path === "/superfish/api/agent-links/bind")).toHaveLength(1);
  });

  it("场景 B（侧栏会话下拉认领已有）：点箭头展开并鼠标点选已有会话 → 一键建会话不新建而是认领该 hostSessionId", async () => {
    catalog = qsExternalCatalog();
    binding = null;
    installFetch();
    const candidate = { hostSessionId: "host-cand-1", title: "分镜审核长标题会话", cwd: WS, updatedAt: "2026-12-29T08:00:00.000Z" };
    const listCandidateSessions = vi.fn(async () => [candidate]);
    const bindProjectSessions = vi.fn(async () => [{
      sessionUid: "ses_claimed_1",
      hostSessionId: "host-cand-1",
      name: "分镜审核长标题会话",
      status: "active",
      botId: "botAlpha",
      botName: "伙伴甲",
      roleKey: "worker",
      roleLabel: "执行成员",
      roleTitle: "执行成员",
      streamId: null,
      streamName: null,
      locationGroup: "local",
      deviceId: null,
      executorKind: "dsh",
      executorModel: "dsh-model",
      shareRule: "confirm_each",
      membershipId: "membership-9",
    }]);
    const addSessionNote = vi.fn(async () => ({ note: {} }));
    const quickCreateSession = vi.fn();
    const client = {
      quickCreateSession,
      quickCreateProjectWithSession: vi.fn(),
      listCandidateSessions,
      bindProjectSessions,
      addSessionNote,
    };
    render(<QuickSessionDialog open onClose={() => {}} project={QS_PROJECT} bots={QS_BOTS} client={client as never} />);
    await waitFor(() => expect(listCandidateSessions).toHaveBeenCalledWith("project-alpha"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "展开会话名称列表" })).toBeTruthy());

    // 全程零打字：点下拉箭头展开全部候选，再鼠标点选。
    fireEvent.click(screen.getByRole("button", { name: "展开会话名称列表" }));
    const option = await screen.findByRole("option", { name: /分镜审核长标题会话/ });
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    const nameInput = screen.getByLabelText("会话名称") as HTMLInputElement;
    expect(nameInput.value).toBe("分镜审核长标题会话");
    expect(screen.getByText("已选中侧栏已有会话，点确定将直接接续并认领进当前项目（不重复新建）")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("给智能体的备注"), { target: { value: "认领备注" } });
    fireEvent.change(screen.getByLabelText("初始任务"), { target: { value: "认领草稿不发送" } });

    fireEvent.click(screen.getByRole("button", { name: "一键建会话" }));
    await screen.findByText(/已接续侧栏已有会话：/);
    expect(quickCreateSession).not.toHaveBeenCalled();
    expect(bindProjectSessions).toHaveBeenCalledTimes(1);
    expect(bindProjectSessions).toHaveBeenCalledWith("project-alpha", {
      hostSessionIds: ["host-cand-1"],
      role: "worker",
      streamId: null,
    });
    expect(addSessionNote).toHaveBeenCalledTimes(1);
    expect(addSessionNote).toHaveBeenCalledWith({
      sessionUid: "ses_claimed_1",
      title: "给智能体的备注",
      body: "认领备注",
      shareWithBot: true,
      syncToLibrary: false,
    });
    const claimedText = screen.getByText(/已接续侧栏已有会话：/).textContent ?? "";
    expect(claimedText).toContain("分镜审核长标题会话");
    expect(screen.getAllByText(/认领已有会话不会自动发送首任务草稿，草稿已保留可稍后发送/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "已创建，请勿重复提交" })).toBeTruthy();
    expect(calls.some((call) => call.method === "POST" && call.path.startsWith("/superfish/api/agent-links/"))).toBe(false);
  });

  it("认领返回列表不含所选 hostSessionId：明确报错，绝不拿 rows[0] 当成功或自动绑定", async () => {
    catalog = qsExternalCatalog();
    binding = null;
    installFetch();
    const candidate = { hostSessionId: "host-cand-1", title: "分镜审核长标题会话", cwd: WS, updatedAt: "2026-12-29T08:00:00.000Z" };
    const listCandidateSessions = vi.fn(async () => [candidate]);
    const bindProjectSessions = vi.fn(async () => [{
      sessionUid: "ses_unrelated",
      hostSessionId: "host-other",
      name: "无关成员会话",
      status: "active",
      botId: null,
      botName: null,
      roleKey: "worker",
      roleLabel: "执行成员",
      roleTitle: "执行成员",
      streamId: null,
      streamName: null,
      locationGroup: "local",
      deviceId: "local",
      executorKind: "dsh",
      executorModel: "dsh-model",
      shareRule: "confirm_each",
      membershipId: "membership-x",
    }]);
    const quickCreateSession = vi.fn();
    const client = { quickCreateSession, quickCreateProjectWithSession: vi.fn(), listCandidateSessions, bindProjectSessions };
    render(<QuickSessionDialog open onClose={() => {}} project={QS_PROJECT} bots={QS_BOTS} client={client as never} />);
    await waitFor(() => expect(listCandidateSessions).toHaveBeenCalledWith("project-alpha"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "展开会话名称列表" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "展开会话名称列表" }));
    const option = await screen.findByRole("option", { name: /分镜审核长标题会话/ });
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    fireEvent.click(screen.getByRole("button", { name: "一键建会话" }));

    const alertText = await screen.findByText(/已提交认领但未在返回列表匹配到该宿主会话/);
    expect(alertText.closest('[role="alert"]')).toBeTruthy();
    expect(screen.queryByText(/已接续侧栏已有会话：/)).toBeNull();
    expect(screen.queryByText(/无关成员会话/)).toBeNull();
    expect(screen.queryByText("ses_unrelated")).toBeNull();
    expect(quickCreateSession).not.toHaveBeenCalled();
    expect(bindProjectSessions).toHaveBeenCalledTimes(1);
    expect(calls.some((call) => call.method === "POST" && call.path.startsWith("/superfish/api/agent-links/"))).toBe(false);
    expect(screen.queryByRole("button", { name: "已创建，请勿重复提交" })).toBeNull();
  });

  it("点选候选后手动改名：pickedCandidate 清除，提交走新建而不认领原候选", async () => {
    catalog = qsExternalCatalog();
    binding = null;
    installFetch();
    const candidate = { hostSessionId: "host-cand-1", title: "分镜审核长标题会话", cwd: WS, updatedAt: "2026-12-29T08:00:00.000Z" };
    const listCandidateSessions = vi.fn(async () => [candidate]);
    const bindProjectSessions = vi.fn();
    const quickCreateSession = qsQuickCreateMock();
    const client = { quickCreateSession, quickCreateProjectWithSession: vi.fn(), listCandidateSessions, bindProjectSessions };
    render(<QuickSessionDialog open onClose={() => {}} project={QS_PROJECT} bots={QS_BOTS} client={client as never} />);
    await waitFor(() => expect(listCandidateSessions).toHaveBeenCalledWith("project-alpha"));
    await waitFor(() => expect(screen.queryByRole("button", { name: "展开会话名称列表" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "展开会话名称列表" }));
    const option = await screen.findByRole("option", { name: /分镜审核长标题会话/ });
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    const nameInput = screen.getByLabelText("会话名称") as HTMLInputElement;
    expect(nameInput.value).toBe("分镜审核长标题会话");
    expect(screen.getByText("已选中侧栏已有会话，点确定将直接接续并认领进当前项目（不重复新建）")).toBeTruthy();

    fireEvent.change(nameInput, { target: { value: "改名后的新会话" } });
    expect(nameInput.value).toBe("改名后的新会话");
    expect(screen.queryByText("已选中侧栏已有会话，点确定将直接接续并认领进当前项目（不重复新建）")).toBeNull();
    expect(screen.getByText("将新建名为「改名后的新会话」的会话")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "一键建会话" }));
    await screen.findByText(/会话已创建：/);
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    expect((quickCreateSession.mock.calls[0]![1] as any).title).toBe("改名后的新会话");
    expect(bindProjectSessions).not.toHaveBeenCalled();
    expect(calls.some((call) => call.method === "POST" && call.path.startsWith("/superfish/api/agent-links/"))).toBe(false);
  });
});
