// @vitest-environment jsdom
/**
 * SessionModeDialog integration tests: real agent-link api.ts + real session-link-submit guards,
 * only the global fetch transport is stubbed with `/superfish/api` envelopes.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionModeDialog } from "../../src/client/session-mode/SessionModeDialog.tsx";
import type {
  LinkApp,
  LinkBinding,
  LinkCatalog,
  LinkEntry,
  LinkScope,
  LinkTarget,
} from "../../src/client/agent-link/api.ts";
import { closeSessionModeDialog } from "../../src/client/session-mode/store.ts";
import { typographyCssVars } from "../../src/client/typography-tokens.ts";

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly body: Record<string, unknown> | null;
}

function okResponse(data: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify({
      ok: true,
      data,
      error: null,
      meta: { ts: "2026-12-31T00:00:00.000Z", durationMs: 1 },
    }),
  } as unknown as Response;
}

function errResponse(status: number, code: string, message: string): Response {
  return {
    ok: false,
    status,
    text: async () => JSON.stringify({
      ok: false,
      data: null,
      error: { code, message },
      meta: { ts: "2026-12-31T00:00:00.000Z", durationMs: 1 },
    }),
  } as unknown as Response;
}

function installFetch(handler: (url: string, method: string, body: Record<string, unknown> | null) => Promise<Response> | Response): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { body = JSON.parse(init.body) as Record<string, unknown>; } catch { body = null; }
    }
    calls.push({ url, method, body });
    return handler(url, method, body);
  }));
  return calls;
}

/**
 * jsdom 29 不替换 computed font-size 里的 var()（原样返回 "var(--sf-font-meta, 15px)"），
 * 但它会按继承计算 custom property（getComputedStyle(el).getPropertyValue('--sf-font-meta') === '15px'）。
 * 夹具按产品唯一字号真源 typographyCssVars() 向根注入真实令牌，再把 var() 等价解析为 px；
 * 只有真实计算值 >=15px 才能通过，绝不放宽阈值或跳过可见文本。
 */
const SF_TYPOGRAPHY_TOKENS = typographyCssVars();
const NON_RENDERED_TAGS = new Set(["STYLE", "SCRIPT", "HEAD", "META", "LINK", "TITLE", "NOSCRIPT", "TEMPLATE", "BASE"]);

function ensureTypographyTokens(): void {
  if (document.querySelector('style[data-test-sf-typography-tokens]')) return;
  const style = document.createElement("style");
  style.setAttribute("data-test-sf-typography-tokens", "");
  style.textContent = `:root{${Object.entries(SF_TYPOGRAPHY_TOKENS).map(([name, value]) => `${name}:${value}`).join(";")}}`;
  document.head.appendChild(style);
}

function resolveCssVars(raw: string, read: (name: string) => string, depth = 0): string {
  if (depth > 8) return "";
  let out = "";
  let cursor = 0;
  for (;;) {
    const start = raw.indexOf("var(", cursor);
    if (start === -1) return `${out}${raw.slice(cursor)}`.trim();
    out += raw.slice(cursor, start);
    let level = 0;
    let end = start + 3;
    for (; end < raw.length; end += 1) {
      if (raw[end] === "(") level += 1;
      else if (raw[end] === ")") {
        level -= 1;
        if (level === 0) break;
      }
    }
    if (end >= raw.length) return `${out}${raw.slice(start)}`.trim();
    const inner = raw.slice(start + 4, end);
    let comma = -1;
    let innerLevel = 0;
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === "(") innerLevel += 1;
      else if (inner[i] === ")") innerLevel -= 1;
      else if (inner[i] === "," && innerLevel === 0) {
        comma = i;
        break;
      }
    }
    const name = (comma === -1 ? inner : inner.slice(0, comma)).trim();
    const fallback = comma === -1 ? "" : inner.slice(comma + 1).trim();
    const replacement = read(name) || fallback;
    out += resolveCssVars(replacement, read, depth + 1);
    cursor = end + 1;
  }
}

/** 真实 px 字号：直出 px 直接用，var(...) 用 jsdom 已计算的 custom property 解析。 */
function resolvedFontPx(el: HTMLElement): number {
  ensureTypographyTokens();
  const computed = window.getComputedStyle(el);
  const raw = (computed.fontSize || el.style.fontSize || "").trim();
  const resolved = resolveCssVars(raw, (name) => computed.getPropertyValue(name).trim());
  const px = /^(\d+(?:\.\d+)?)px$/.exec(resolved);
  return px ? Number.parseFloat(px[1]!) : Number.NaN;
}

const SESSION_ROW = {
  sessionUid: "su-1",
  host: "dsh",
  sessionId: "s-1",
  botId: "bot-1",
  botName: "本机",
  projectId: null,
  projectKey: null,
  streamId: null,
  parentSessionUid: null,
  cwd: "D:\\synthetic-workspace",
  title: "测试会话",
  status: "active",
  timelineSummary: null,
  openedAt: "2026-12-31T00:00:00.000Z",
  lastSeenAt: null,
  closedAt: null,
};

function makeScope(app: LinkApp): LinkScope {
  return {
    app,
    deviceId: "local",
    profileId: `prof-${app}`,
    workspace: "D:\\synthetic-workspace",
  };
}

function makeEntry(app: LinkApp, overrides: Partial<LinkEntry> = {}): LinkEntry {
  return {
    app,
    installed: true,
    executable: null,
    dataDir: null,
    detail: "已核验的应用",
    capabilities: {
      tiers: { sidebar: "available", background: "available", task: "available", connector: "available" },
      create: true,
      resume: true,
      context: true,
      observe: true,
      models: ["model-a"],
    },
    scope: makeScope(app),
    recommended: "sidebar",
    ...overrides,
  };
}

const CODEX_ENTRY = makeEntry("codex");
const ZCODE_ENTRY = makeEntry("zcode");

function makeCatalog(overrides: Partial<LinkCatalog> = {}): LinkCatalog {
  return {
    devices: [{ deviceId: "local", label: "本机", online: true }],
    entries: [CODEX_ENTRY],
    directReady: true,
    commandReady: true,
    ...overrides,
  };
}

function makeBinding(overrides: Partial<LinkBinding> = {}): LinkBinding {
  return {
    sessionUid: "su-1",
    generation: 2,
    deviceId: "local",
    app: "codex",
    profileId: "prof-codex",
    workspace: "D:\\synthetic-workspace",
    nativeId: null,
    title: "测试会话",
    tier: "background",
    mode: "command",
    keepContext: true,
    status: "ready",
    ...overrides,
  };
}

interface HarnessOptions {
  readonly bindingReads?: readonly (LinkBinding | null)[];
  readonly catalog?: LinkCatalog;
  readonly bindResponse?: (body: Record<string, unknown> | null) => Response;
  readonly unbindResponse?: (body: Record<string, unknown> | null) => Response;
  readonly targetList?: readonly LinkTarget[];
}

function installHarness(options: HarnessOptions = {}): RecordedCall[] {
  const bindingSequence = options.bindingReads ?? [null];
  let bindingIndex = 0;
  return installFetch((url, method, body) => {
    if (url === "/superfish/api/sessions/sync" && method === "POST") {
      return okResponse({ synced: 1, skippedArchived: 0, skippedSubagentOrBlank: 0 });
    }
    if (url === "/superfish/api/sessions" || url === "/superfish/api/sessions?unassigned=1") {
      return okResponse([SESSION_ROW]);
    }
    if (url.startsWith("/superfish/api/agent-links/binding") && method === "GET") {
      const value = bindingSequence[Math.min(bindingIndex, bindingSequence.length - 1)] ?? null;
      bindingIndex += 1;
      return okResponse({ binding: value });
    }
    if (url.startsWith("/superfish/api/agent-links/catalog") && method === "GET") {
      return okResponse(options.catalog ?? makeCatalog());
    }
    if (url === "/superfish/api/agent-links/bind" && method === "POST") {
      if (options.bindResponse) return options.bindResponse(body);
      return okResponse({ binding: makeBinding({ generation: 5, mode: "direct", ...(typeof body?.app === "string" ? { app: body.app as LinkApp } : {}) }) });
    }
    if (url === "/superfish/api/agent-links/unbind" && method === "POST") {
      if (options.unbindResponse) return options.unbindResponse(body);
      return okResponse({ binding: null });
    }
    if (url === "/superfish/api/agent-links/targets" && method === "POST") {
      return okResponse({ targets: options.targetList ?? [], complete: true });
    }
    if (url === "/superfish/api/agent-links/probe" && method === "POST") {
      return okResponse(options.catalog ?? makeCatalog());
    }
    throw new Error(`unexpected request ${method} ${url}`);
  });
}

function renderDialog(onClose: () => void = () => {}) {
  return render(createElement(SessionModeDialog, {
    hostSessionId: "s-1",
    displayTitle: "测试会话",
    onClose,
  }));
}

async function waitForBooted(): Promise<void> {
  await waitFor(() => expect(screen.getByTestId("sm-current-status").textContent).not.toContain("正在读取"));
  await waitFor(() => expect(screen.getByTestId("sm-device")).toBeTruthy());
}

afterEach(() => {
  cleanup();
  closeSessionModeDialog();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SessionModeDialog — open reads and current state", () => {
  it("opens with explicit ledger sync + GET reads only (no agent-link POST, probe, targets, bind, unbind or clear)", async () => {
    const calls = installHarness({ bindingReads: [null] });
    renderDialog();
    await waitForBooted();
    await waitFor(() => expect(screen.getByTestId("sm-current-status").textContent).toContain("本机会话直接处理（未绑定外部 Agent）"));
    expect(screen.getByTestId("sm-current-title").textContent).toBe("测试会话");
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.url)).toEqual(["/superfish/api/sessions/sync"]);
    expect(calls.some((call) => call.url === "/superfish/api/agent-links/bind")).toBe(false);
    expect(calls.some((call) => call.url === "/superfish/api/agent-links/unbind")).toBe(false);
    expect(calls.some((call) => call.url === "/superfish/api/agent-links/clear")).toBe(false);
    expect(calls.some((call) => call.url === "/superfish/api/agent-links/probe")).toBe(false);
    expect(calls.some((call) => call.url === "/superfish/api/agent-links/targets")).toBe(false);
    expect(calls.filter((call) => call.url.includes("/agent-links/") && call.method !== "GET")).toEqual([]);
  });

  it("shows the current binding (Agent, device, mode, status), selects and all three mode descriptions", async () => {
    installHarness({ bindingReads: [makeBinding({ generation: 3, mode: "command", status: "ready" })] });
    renderDialog();
    await waitForBooted();
    const current = screen.getByTestId("sm-current-status").textContent ?? "";
    expect(current).toContain("ChatGPT · 包内 Codex");
    expect(current).toContain("本机");
    expect(current).toContain("下指令让它干");
    expect(current).toContain("在原会话继续");

    const device = screen.getByTestId("sm-device") as HTMLSelectElement;
    expect(device.value).toBe("local");
    expect(Array.from(device.options).map((option) => option.textContent)).toContain("本机");

    const app = screen.getByTestId("sm-app") as HTMLSelectElement;
    expect(app.value).toBe("codex");
    expect(Array.from(app.options).map((option) => option.textContent)).toContain("ChatGPT · 包内 Codex（已核验）");

    const modes = screen.getByTestId("sm-mode");
    expect(modes.getAttribute("role")).toBe("radiogroup");
    expect(modes.getAttribute("aria-label")).toBe("协作模式");
    expect(modes.textContent).toContain("本机直接处理");
    expect(modes.textContent).toContain("下指令让它干");
    expect(modes.textContent).toContain("对话直通");
    expect(modes.textContent).toContain("你在这里交代任务，委托给选中的 Agent 执行，结果带回来。");
    expect(modes.textContent).toContain("你在这里输入的话直接发给选中的 Agent，它的回复同步回来。");
  });

  it("honestly disables command/direct when their delivery channels are not ready", async () => {
    installHarness({
      bindingReads: [null],
      catalog: makeCatalog({ commandReady: false, directReady: false }),
    });
    renderDialog();
    await waitForBooted();
    const commandRadio = screen.getByTestId("sm-mode-command").querySelector("input[type=radio]") as HTMLInputElement;
    const directRadio = screen.getByTestId("sm-mode-direct").querySelector("input[type=radio]") as HTMLInputElement;
    const selfRadio = screen.getByTestId("sm-mode-self").querySelector("input[type=radio]") as HTMLInputElement;
    expect(commandRadio.disabled).toBe(true);
    expect(directRadio.disabled).toBe(true);
    expect(selfRadio.disabled).toBe(false);
    expect(screen.getByTestId("sm-mode").textContent).toContain("指挥投递通道未就绪");
    expect(screen.getByTestId("sm-mode").textContent).toContain("对话直通通道未就绪");
  });

  it("shows the empty device app state and only probes after the explicit probe click", async () => {
    const calls = installHarness({ bindingReads: [null], catalog: makeCatalog({ entries: [] }) });
    renderDialog();
    await waitForBooted();
    expect(screen.getByTestId("sm-agent-empty").textContent).toContain("暂未在该设备发现可用 Agent 应用");
    expect(calls.some((call) => call.url.includes("/agent-links/probe"))).toBe(false);
    const probe = screen.getByTestId("sm-probe");
    fireEvent.click(probe);
    await waitFor(() => expect(calls.filter((call) => call.url.includes("/agent-links/probe")).length).toBe(1));
    expect(calls.find((call) => call.url.includes("/agent-links/probe"))?.body).toMatchObject({ deviceId: "local", sessionUid: "su-1" });
  });

  it("shows the account confirmation checkbox for unverified-account apps and blocks save until checked", async () => {
    const catalog = makeCatalog({ entries: [ZCODE_ENTRY] });
    installHarness({ bindingReads: [null], catalog });
    renderDialog();
    await waitForBooted();
    const directRadio = screen.getByTestId("sm-mode-direct").querySelector("input[type=radio]") as HTMLInputElement;
    fireEvent.click(directRadio);
    await waitFor(() => expect(screen.getByTestId("sm-account-confirm")).toBeTruthy());
    expect((screen.getByTestId("sm-save") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("sm-block-reason").textContent).toContain("请先勾选确认");
    fireEvent.click(screen.getByTestId("sm-account-confirm"));
    await waitFor(() => expect((screen.getByTestId("sm-save") as HTMLButtonElement).disabled).toBe(false));
  });
});

describe("SessionModeDialog — save, generation CAS and conflict refresh", () => {
  it("re-reads binding before saving and posts expectedGeneration from the latest generation (not the stale form state)", async () => {
    const calls = installHarness({
      bindingReads: [
        makeBinding({ generation: 2, mode: "command" }),
        makeBinding({ generation: 4, mode: "command" }),
      ],
      bindResponse: (body) => okResponse({
        binding: makeBinding({
          generation: 5,
          mode: "direct",
          ...(typeof body?.app === "string" ? { app: body.app as LinkApp } : {}),
        }),
      }),
    });
    renderDialog();
    await waitForBooted();
    await waitFor(() => expect((screen.getByTestId("sm-app") as HTMLSelectElement).value).toBe("codex"));
    fireEvent.click(screen.getByTestId("sm-mode-direct").querySelector("input[type=radio]")!);
    await waitFor(() => expect((screen.getByTestId("sm-mode-direct").querySelector("input[type=radio]") as HTMLInputElement).checked).toBe(true));
    fireEvent.click(screen.getByTestId("sm-save"));
    await waitFor(() => expect(screen.getByTestId("sm-save-notice").textContent).toContain("会话模式已保存"));

    const bindingGets = calls.filter((call) => call.url.startsWith("/superfish/api/agent-links/binding") && call.method === "GET");
    expect(bindingGets).toHaveLength(2);
    const bindPosts = calls.filter((call) => call.url === "/superfish/api/agent-links/bind" && call.method === "POST");
    expect(bindPosts).toHaveLength(1);
    expect(bindPosts[0]!.body).toMatchObject({
      sessionUid: "su-1",
      expectedGeneration: 4,
      deviceId: "local",
      app: "codex",
      profileId: "prof-codex",
      workspace: "D:\\synthetic-workspace",
      nativeId: null,
      title: "测试会话",
      tier: "background",
      mode: "direct",
      keepContext: true,
    });
    expect(screen.getByTestId("sm-current-status").textContent).toContain("对话直通");
  });

  it("treats an unchanged binding as a no-op and sends no bind request", async () => {
    const calls = installHarness({
      bindingReads: [
        makeBinding({ generation: 2, mode: "command" }),
        makeBinding({ generation: 2, mode: "command" }),
      ],
    });
    renderDialog();
    await waitForBooted();
    await waitFor(() => expect((screen.getByTestId("sm-app") as HTMLSelectElement).value).toBe("codex"));
    await waitFor(() => expect((screen.getByTestId("sm-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("sm-save"));
    await waitFor(() => expect(screen.getByTestId("sm-save-notice").textContent).toContain("无需重复保存"));
    expect(calls.some((call) => call.url === "/superfish/api/agent-links/bind")).toBe(false);
    expect(calls.filter((call) => call.url.startsWith("/superfish/api/agent-links/binding"))).toHaveLength(2);
  });

  it("on 409 conflict refreshes latest binding and catalog, shows the alert and never auto-retries the write", async () => {
    const calls = installHarness({
      bindingReads: [
        makeBinding({ generation: 2, mode: "command", status: "ready" }),
        makeBinding({ generation: 4, mode: "command", status: "ready" }),
        makeBinding({ generation: 5, mode: "command", status: "unknown" }),
      ],
      bindResponse: () => errResponse(409, "AGENT_LINK_STALE_BINDING", "绑定已发生变化，请刷新后重试。"),
    });
    renderDialog();
    await waitForBooted();
    await waitFor(() => expect((screen.getByTestId("sm-app") as HTMLSelectElement).value).toBe("codex"));
    fireEvent.click(screen.getByTestId("sm-mode-direct").querySelector("input[type=radio]")!);
    fireEvent.click(screen.getByTestId("sm-save"));
    await waitFor(() => expect(screen.getByTestId("sm-save-error").textContent).toContain("已在别处更新"));
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("已为你刷新到最新状态");
    expect(alert.textContent).toContain("请确认后再保存");

    const bindPosts = calls.filter((call) => call.url === "/superfish/api/agent-links/bind" && call.method === "POST");
    expect(bindPosts).toHaveLength(1);
    const bindingGets = calls.filter((call) => call.url.startsWith("/superfish/api/agent-links/binding") && call.method === "GET");
    expect(bindingGets.length).toBe(3);
    const catalogGets = calls.filter((call) => call.url.startsWith("/superfish/api/agent-links/catalog") && call.method === "GET");
    expect(catalogGets.length).toBe(2);
    await waitFor(() => expect(screen.getByTestId("sm-current-status").textContent).toContain("暂时无法核实"));
    expect((screen.getByTestId("sm-save") as HTMLButtonElement).disabled).toBe(false);
  });

  it("returning to local sends only /agent-links/unbind with the refreshed generation, never /clear or bind(mode=self)", async () => {
    const calls = installHarness({
      bindingReads: [
        makeBinding({ generation: 3, mode: "command" }),
        makeBinding({ generation: 5, mode: "command" }),
      ],
    });
    renderDialog();
    await waitForBooted();
    await waitFor(() => expect((screen.getByTestId("sm-app") as HTMLSelectElement).value).toBe("codex"));
    fireEvent.click(screen.getByTestId("sm-mode-self").querySelector("input[type=radio]")!);
    await waitFor(() => expect((screen.getByTestId("sm-mode-self").querySelector("input[type=radio]") as HTMLInputElement).checked).toBe(true));
    fireEvent.click(screen.getByTestId("sm-save"));
    await waitFor(() => expect(screen.getByTestId("sm-save-notice").textContent).toContain("已切回本机处理"));

    expect(calls.some((call) => call.url.includes("/agent-links/clear"))).toBe(false);
    expect(calls.some((call) => call.url === "/superfish/api/agent-links/bind")).toBe(false);
    const unbindPosts = calls.filter((call) => call.url === "/superfish/api/agent-links/unbind");
    expect(unbindPosts).toHaveLength(1);
    expect(unbindPosts[0]!.body).toEqual({ sessionUid: "su-1", expectedGeneration: 5 });
    expect(unbindPosts[0]!.body && "mode" in unbindPosts[0]!.body).toBe(false);
    await waitFor(() => expect(screen.getByTestId("sm-current-status").textContent).toContain("本机会话直接处理（未绑定外部 Agent）"));
  });

  it("target search only runs on explicit click and selected nativeId/title reach the bind body", async () => {
    const target: LinkTarget = {
      app: "codex",
      deviceId: "local",
      profileId: "prof-codex",
      workspace: "D:\\synthetic-workspace",
      nativeId: "native-old-1",
      title: "已有目标会话",
    };
    const calls = installHarness({
      bindingReads: [null],
      targetList: [target],
    });
    renderDialog();
    await waitForBooted();
    await waitFor(() => expect((screen.getByTestId("sm-app") as HTMLSelectElement).value).toBe("codex"));
    fireEvent.click(screen.getByTestId("sm-mode-command").querySelector("input[type=radio]")!);
    await waitFor(() => expect((screen.getByTestId("sm-mode-command").querySelector("input[type=radio]") as HTMLInputElement).checked).toBe(true));
    expect(calls.some((call) => call.url.includes("/agent-links/targets"))).toBe(false);
    fireEvent.change(screen.getByTestId("sm-target-query"), { target: { value: "目标" } });
    fireEvent.click(screen.getByTestId("sm-find-targets"));
    await waitFor(() => expect(calls.filter((call) => call.url.includes("/agent-links/targets")).length).toBe(1));
    expect(calls.find((call) => call.url.includes("/agent-links/targets"))?.body).toMatchObject({
      sessionUid: "su-1",
      deviceId: "local",
      app: "codex",
      query: "目标",
    });
    const select = screen.getByTestId("sm-target-native") as HTMLSelectElement;
    expect(Array.from(select.options).map((option) => option.textContent)).toContain("已有目标会话");
    fireEvent.change(select, { target: { value: "native-old-1" } });
    await waitFor(() => expect((screen.getByTestId("sm-target-title") as HTMLInputElement).value).toBe("已有目标会话"));
    await waitFor(() => expect((screen.getByTestId("sm-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("sm-save"));
    await waitFor(() => expect(calls.filter((call) => call.url === "/superfish/api/agent-links/bind").length).toBe(1));
    expect(calls.find((call) => call.url === "/superfish/api/agent-links/bind")?.body).toMatchObject({
      sessionUid: "su-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "codex",
      nativeId: "native-old-1",
      title: "已有目标会话",
      tier: "sidebar",
      mode: "command",
    });
  });

  it("sanitizes local drive paths out of backend error messages", async () => {
    installHarness({
      bindingReads: [null],
      bindResponse: () => errResponse(400, "AGENT_LINK_INVALID_INPUT", "工作区目录不可用：C:\\Users\\secret\\project 不存在"),
    });
    renderDialog();
    await waitForBooted();
    fireEvent.click(screen.getByTestId("sm-mode-direct").querySelector("input[type=radio]")!);
    await waitFor(() => expect((screen.getByTestId("sm-save") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("sm-save"));
    await waitFor(() => expect(screen.getByTestId("sm-save-error")).toBeTruthy());
    const text = screen.getByTestId("sm-save-error").textContent ?? "";
    expect(text).not.toContain("C:\\Users");
    expect(text).not.toContain("secret");
    expect(text).toContain("工作区目录不可用");
  });
});

describe("SessionModeDialog — close paths and readability constraints", () => {
  it("cancel, Escape and the header close button close without any write request", async () => {
    let closed = 0;
    const calls = installHarness({ bindingReads: [null] });
    renderDialog(() => { closed += 1; });
    await waitForBooted();
    fireEvent.click(screen.getByTestId("sm-cancel"));
    expect(closed).toBe(1);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(closed).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(closed).toBe(3);
    expect(calls.filter((call) => call.method === "POST" && call.url.includes("/agent-links/"))).toEqual([]);
  });

  it("all visible leaf text and controls are >=15px, no color-mix(), and copy has neither banned pronoun word", async () => {
    installHarness({ bindingReads: [makeBinding({ generation: 2, mode: "command" })] });
    renderDialog();
    await waitForBooted();
    await waitFor(() => expect((screen.getByTestId("sm-app") as HTMLSelectElement).value).toBe("codex"));
    const dialog = screen.getByTestId("session-mode-dialog");

    expect(dialog.textContent).not.toContain("\u60a8");
    expect(dialog.textContent).not.toContain("\u5de5\u4f5c\u7ebf");
    expect(dialog.innerHTML.toLowerCase()).not.toContain("color-mix(");
    const styleTags = Array.from(dialog.querySelectorAll("style"));
    for (const style of styleTags) {
      expect((style.textContent ?? "").toLowerCase()).not.toContain("color-mix(");
    }

    ensureTypographyTokens();
    const nodes = [dialog, ...Array.from(dialog.querySelectorAll("*"))];
    const textLeaves = nodes.filter((node) => {
      const tag = node.tagName.toUpperCase();
      if (NON_RENDERED_TAGS.has(tag)) return false;
      const ownText = Array.from(node.childNodes)
        .filter((child) => child.nodeType === Node.TEXT_NODE)
        .map((child) => child.textContent ?? "")
        .join("")
        .trim();
      return ownText.length > 0;
    });
    expect(textLeaves.length).toBeGreaterThan(10);
    for (const node of textLeaves) {
      const size = resolvedFontPx(node as HTMLElement);
      expect(size, `${node.tagName} "${(node.textContent ?? "").trim().slice(0, 30)}"`).toBeGreaterThanOrEqual(15);
    }
    const controls = Array.from(dialog.querySelectorAll("button, select, input, option, textarea, label"));
    for (const control of controls) {
      const size = resolvedFontPx(control as HTMLElement);
      expect(size, `${control.tagName} control`).toBeGreaterThanOrEqual(15);
    }
  });
});
