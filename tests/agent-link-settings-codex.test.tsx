// @vitest-environment jsdom
/**
 * Agent Link settings location-correction tests (all fixtures are synthetic; no real files,
 * accounts or desktop processes are used). Covers that codex is a selectable application id on its
 * own (never rewritten to chatgpt) and that the settings root declares a 15px base font size even
 * when mounted outside the production container.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { AgentLinkSettings } from "../src/client/agent-link/AgentLinkSettings.tsx";

const originalFetch = globalThis.fetch;
const SYNTHETIC_CODEX_EXE = "D:\\synthetic\\codex\\codex.exe";

interface RecordedCall {
  readonly method: string;
  readonly path: string;
  readonly body: Record<string, unknown> | null;
}

let calls: RecordedCall[] = [];

const EMPTY_CATALOG = {
  devices: [{ deviceId: "local", label: "本机", online: true }],
  entries: [],
  directReady: false,
  commandReady: false,
};

// Successful probe response: the verified local Codex entry echoes the synthetic candidate path
// and scope. The initial GET above intentionally keeps the empty discovery list.
const PROBE_OK_CATALOG = {
  devices: [{ deviceId: "local", label: "本机", online: true }],
  entries: [
    {
      app: "codex",
      installed: true,
      executable: SYNTHETIC_CODEX_EXE,
      dataDir: "D:\\synthetic\\codex-home",
      detail: "合成位置校验通过",
      capabilities: {
        tiers: { sidebar: "unsupported", background: "available", task: "available", connector: "setup" },
        create: false,
        resume: false,
        context: false,
        observe: true,
        models: ["codex-synthetic"],
      },
      scope: {
        app: "codex",
        deviceId: "local",
        profileId: "codex-local-synthetic",
        workspace: "D:\\synthetic\\workspace",
      },
      recommended: "background",
    },
  ],
  directReady: false,
  commandReady: false,
};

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

function installFetch(): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const url = new URL(raw, "http://localhost");
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === "string") {
      try {
        const parsed: unknown = JSON.parse(init.body);
        body = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : null;
      } catch {
        body = null;
      }
    }
    const call: RecordedCall = {
      method: (init?.method ?? "GET").toUpperCase(),
      path: url.pathname,
      body,
    };
    calls.push(call);
    if (url.pathname === "/superfish/api/agent-links/catalog") return apiOk(EMPTY_CATALOG);
    if (url.pathname === "/superfish/api/agent-links/probe") return apiOk(PROBE_OK_CATALOG);
    return apiFail(`unhandled ${call.method} ${url.pathname}`, "NOT_FOUND", 404);
  }) as unknown as typeof fetch;
}

async function renderSettings(): Promise<void> {
  render(<AgentLinkSettings isActive />);
  await waitFor(() => expect(screen.getByLabelText("本机发现说明")).toBeTruthy());
}

describe("AgentLinkSettings 位置校正", () => {
  it("位置校正下拉列出 6 个应用，codex 独立于 chatgpt 且原有项与标签保留", async () => {
    installFetch();
    await renderSettings();

    const select = screen.getByLabelText("本机应用") as HTMLSelectElement;
    expect(select.value).toBe("dsh");
    const options = Array.from(select.options);
    expect(options.map((option) => option.value)).toEqual([
      "dsh",
      "chatgpt",
      "codex",
      "antigravity",
      "workbuddy",
      "zcode",
    ]);

    const labels = new Map(options.map((option) => [option.value, option.textContent ?? ""]));
    expect(labels.get("dsh")).toBe("DeepSeek Harness");
    expect(labels.get("chatgpt")).toBe("ChatGPT");
    expect(labels.get("codex")).toContain("Codex");
    expect(labels.get("codex")).not.toBe(labels.get("chatgpt"));
    expect(labels.get("antigravity")).toBe("Antigravity");
    expect(labels.get("workbuddy")).toBe("WorkBuddy");
    expect(labels.get("zcode")).toBe("ZCode");
  });

  it("选中 codex 提交程序位置时，探针请求携带 app=codex 与合成路径，空数据目录不提交", async () => {
    installFetch();
    await renderSettings();

    const select = screen.getByLabelText("本机应用") as HTMLSelectElement;
    const executable = screen.getByLabelText("程序位置（本机）") as HTMLInputElement;
    const save = screen.getByRole("button", { name: "校验并保存位置" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    fireEvent.change(select, { target: { value: "codex" } });
    expect(select.value).toBe("codex");
    fireEvent.change(executable, { target: { value: SYNTHETIC_CODEX_EXE } });
    expect(save.disabled).toBe(false);
    expect((screen.getByLabelText("数据目录（本机）") as HTMLInputElement).value).toBe("");

    fireEvent.click(save);
    await waitFor(() => expect(calls.filter((call) => call.method === "POST").length).toBe(1));
    const probe = calls.find((call) => call.method === "POST");
    expect(probe?.path).toBe("/superfish/api/agent-links/probe");
    expect(probe?.body).toEqual({
      deviceId: "local",
      app: "codex",
      executable: SYNTHETIC_CODEX_EXE,
    });
    expect(probe?.body?.app).not.toBe("chatgpt");
    expect(probe?.body).not.toHaveProperty("dataDir");
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("本机位置已通过校验并保存"));
  });

  it("单独挂载时根容器显式声明 15px 基础字号", async () => {
    installFetch();
    await renderSettings();

    const root = document.querySelector(".sfals-root");
    expect(root).toBeTruthy();
    const styleText = Array.from(document.querySelectorAll("style"))
      .map((style) => style.textContent ?? "")
      .join("\n");
    expect(styleText).toMatch(/\.sfals-root\s*\{[^}]*font-size:\s*15px/);
    expect(window.getComputedStyle(root as Element).fontSize).toBe("15px");
  });
});
