// @vitest-environment jsdom
/**
 * Phase II P2 — ThreadSummarySheet opt-in auto-policy UI (jsdom evidence).
 *
 * Mounts the real sheet and stubs `globalThis.fetch` only. Verifies the fold is closed/disabled
 * by default, enabling requires an explicit second confirmation, cancel sends zero POST, save
 * sends only the strict four-field body, errors keep drafts and show fixed safe copy, policy
 * load failures only disable the opt-in section, and manual summary semantics stay unchanged.
 * No real model, host, production config or network is used.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadSummarySheet } from "../src/client/companion/ThreadSummarySheet.tsx";
import {
  THREAD_SUMMARY_AUTO_POLICY_CONFIRM_TEXT,
  THREAD_SUMMARY_AUTO_POLICY_UNAVAILABLE_TEXT,
  THREAD_SUMMARY_EMPTY_TEXT,
  THREAD_SUMMARY_MODEL_NOTICE,
  threadSummaryAutoPolicyErrorMessage,
  type ThreadSummaryAutoPolicyDto,
  type ThreadSummaryRefreshResultDto,
  type ThreadSummarySnapshotDto,
  type ThreadSummaryViewDto,
} from "../src/client/companion/thread-summary-client.ts";

const THREAD_ID = "ct_auto_fixture";
const SUMMARY_PATH = "/superfish/api/companion/thread-summary";
const REFRESH_PATH = "/superfish/api/companion/thread-summary/refresh";
const AUTO_PATH = "/superfish/api/companion/thread-summary/auto-policy";
const META = { ts: "2026-12-22T00:00:00.000Z", durationMs: 1 } as const;
const LIMITS = { textMaxChars: 4000, maxSourceMessages: 200, historyDefaultLimit: 10, historyMaxLimit: 20 } as const;

interface FakeResult {
  readonly status: number;
  readonly body: unknown;
}
interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal | null | undefined;
}

function envelope(data: unknown): unknown {
  return { ok: true, data, error: null, meta: META };
}
function errorEnvelope(code: string, message: string): unknown {
  return { ok: false, data: null, error: { code, message }, meta: META };
}
function okReply(data: unknown): FakeResult {
  return { status: 200, body: envelope(data) };
}
function failReply(status: number, code: string, message = "raw-provider-error-secret"): FakeResult {
  return { status, body: errorEnvelope(code, message) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function makePolicy(overrides: Partial<ThreadSummaryAutoPolicyDto> = {}): ThreadSummaryAutoPolicyDto {
  return { enabled: false, minNewMessages: 8, cooldownSeconds: 300, version: 0, ...overrides };
}

function emptySnapshot(): ThreadSummarySnapshotDto {
  return {
    threadId: THREAD_ID, active: null, staleReason: null, current: null,
    history: { items: [], limit: 10, offset: 0, hasMore: false }, limits: LIMITS,
  };
}

function makeSummary(overrides: Partial<ThreadSummaryViewDto> = {}): ThreadSummaryViewDto {
  return {
    id: "cts_auto_v1", threadId: THREAD_ID, version: 1, coveredStartSeq: 1, coveredEndSeq: 2,
    sourceMessageIds: ["cm_auto_1", "cm_auto_2"], text: "手动生成的摘要正文。",
    status: "active", generationKind: "trusted_model_summary", modelRunId: null,
    createdAt: "2026-12-22T09:00:00.000Z", activatedAt: "2026-12-22T09:00:00.000Z",
    retiredAt: null, staleReason: null, ...overrides,
  };
}

type Handler = (req: CapturedRequest, body: Record<string, unknown>) => FakeResult | Promise<FakeResult>;

const env = {
  calls: [] as CapturedRequest[],
  summary: (() => okReply(emptySnapshot())) as Handler,
  refresh: (() => failReply(500, "UNEXPECTED_REFRESH")) as Handler,
  policyGet: (() => okReply(makePolicy())) as Handler,
  policyPost: (() => failReply(500, "UNEXPECTED_POLICY_POST")) as Handler,
};

function installFetch(): void {
  env.calls = [];
  env.summary = () => okReply(emptySnapshot());
  env.refresh = () => failReply(500, "UNEXPECTED_REFRESH");
  env.policyGet = () => okReply(makePolicy());
  env.policyPost = () => failReply(500, "UNEXPECTED_POLICY_POST");
  const fake = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    let parsedBody: unknown;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
    }
    const record: CapturedRequest = {
      url, method, body: parsedBody,
      headers: init?.headers ? { ...(init.headers as Record<string, string>) } : {},
      signal: init?.signal,
    };
    env.calls.push(record);
    const parsed = new URL(url, "http://127.0.0.1");
    let result: FakeResult;
    if (parsed.pathname === SUMMARY_PATH && method === "GET") {
      result = await env.summary(record, {});
    } else if (parsed.pathname === REFRESH_PATH && method === "POST") {
      result = await env.refresh(record, (parsedBody as Record<string, unknown> | undefined) ?? {});
    } else if (parsed.pathname === AUTO_PATH && method === "GET") {
      result = await env.policyGet(record, {});
    } else if (parsed.pathname === AUTO_PATH && method === "POST") {
      result = await env.policyPost(record, (parsedBody as Record<string, unknown> | undefined) ?? {});
    } else {
      result = failReply(404, "TEST_UNHANDLED", "unexpected fetch " + url);
    }
    const text = typeof result.body === "string" ? result.body : JSON.stringify(result.body);
    return { ok: result.status >= 200 && result.status < 300, status: result.status, text: async () => text } as unknown as Response;
  });
  vi.stubGlobal("fetch", fake);
}

function pathOf(url: string): string {
  return new URL(url, "http://127.0.0.1").pathname;
}
function summaryGets(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "GET" && pathOf(call.url) === SUMMARY_PATH);
}
function refreshPosts(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "POST" && pathOf(call.url) === REFRESH_PATH);
}
function autoGets(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "GET" && pathOf(call.url) === AUTO_PATH);
}
function autoPosts(): CapturedRequest[] {
  return env.calls.filter((call) => call.method === "POST" && pathOf(call.url) === AUTO_PATH);
}

function renderSheet() {
  return render(createElement(ThreadSummarySheet, { threadId: THREAD_ID, onClose: () => {} }));
}
function checkbox(): HTMLInputElement {
  return screen.getByRole("checkbox") as HTMLInputElement;
}
function minInput(): HTMLInputElement {
  return screen.getByLabelText("新增消息条数阈值") as HTMLInputElement;
}
function cooldownInput(): HTMLInputElement {
  return screen.getByLabelText("冷却秒数") as HTMLInputElement;
}
function savedLine(): string {
  return screen.getByTestId("thread-summary-panel").querySelector(".sf-ts-auto-current")?.textContent ?? "";
}
function statusText(): string {
  return screen.getByTestId("thread-summary-auto-policy").querySelector(".sf-ts-auto-status")?.textContent?.trim() ?? "";
}
async function waitForPolicyAndSummary(): Promise<void> {
  await screen.findByText(THREAD_SUMMARY_EMPTY_TEXT);
  await screen.findByRole("checkbox");
}
function setDraft(enabled: boolean, min: string, cooldown: string): void {
  const box = checkbox();
  if (box.checked !== enabled) fireEvent.click(box);
  fireEvent.change(minInput(), { target: { value: min } });
  fireEvent.change(cooldownInput(), { target: { value: cooldown } });
}

beforeEach(() => {
  installFetch();
  window.requestAnimationFrame = ((cb: FrameRequestCallback) => { cb(0); return 1; }) as typeof window.requestAnimationFrame;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("ThreadSummarySheet — 自动摘要（实验）折叠区", () => {
  it("U1: default policy is disabled v0; details is collapsed by default, GET is read-only and manual action remains", async () => {
    renderSheet();
    await waitForPolicyAndSummary();
    const details = screen.getByTestId("thread-summary-auto-policy") as HTMLDetailsElement;
    expect(details.tagName).toBe("DETAILS");
    expect(details.open).toBe(false);
    expect(screen.getByText("自动摘要（实验）")).toBeTruthy();
    expect(statusText()).toBe("已关闭");
    expect(savedLine()).toContain("已保存状态：已关闭");
    expect(savedLine()).toContain("8");
    expect(savedLine()).toContain("300");
    expect(savedLine()).toContain("v0");
    expect(checkbox().checked).toBe(false);
    expect(minInput().value).toBe("8");
    expect(cooldownInput().value).toBe("300");
    expect(((details.querySelector("summary input")) as HTMLInputElement | null)).toBeNull();
    expect(autoGets()).toHaveLength(1);
    expect(autoGets()[0]!.method).toBe("GET");
    expect(autoGets()[0]!.url).toBe(AUTO_PATH);
    expect(autoGets()[0]!.body).toBeUndefined();
    expect(autoGets()[0]!.headers.authorization).toBeUndefined();
    expect(autoPosts()).toHaveLength(0);
    expect(refreshPosts()).toHaveLength(0);
    expect(summaryGets()).toHaveLength(1);
    expect(screen.getByRole("button", { name: "生成摘要" })).toBeTruthy();
    expect(screen.getByText(THREAD_SUMMARY_MODEL_NOTICE)).toBeTruthy();
  });

  it("U2: enabling requires second confirmation; cancel sends 0 POST and restores saved drafts/state", async () => {
    renderSheet();
    await waitForPolicyAndSummary();
    setDraft(true, "12", "90");
    fireEvent.click(screen.getByRole("button", { name: "保存自动摘要设置" }));
    const confirm = await screen.findByTestId("thread-summary-auto-confirm");
    expect(autoPosts()).toHaveLength(0);
    expect(within(confirm).getByText(THREAD_SUMMARY_AUTO_POLICY_CONFIRM_TEXT)).toBeTruthy();
    expect(screen.getAllByText(THREAD_SUMMARY_AUTO_POLICY_CONFIRM_TEXT)).toHaveLength(1);
    expect(checkbox().checked).toBe(true);
    fireEvent.click(within(confirm).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByTestId("thread-summary-auto-confirm")).toBeNull());
    expect(autoPosts()).toHaveLength(0);
    expect(checkbox().checked).toBe(false);
    expect(minInput().value).toBe("8");
    expect(cooldownInput().value).toBe("300");
    expect(statusText()).toBe("已关闭");
    expect(refreshPosts()).toHaveLength(0);
  });

  it("U3: confirming enable sends exactly one strict four-field POST and updates saved status/thresholds/version", async () => {
    env.policyPost = (req, body) => okReply(makePolicy({
      enabled: body.enabled === true,
      minNewMessages: Number(body.minNewMessages),
      cooldownSeconds: Number(body.cooldownSeconds),
      version: 1,
      updatedAt: "2026-12-22T10:00:00.000Z",
    }));
    renderSheet();
    await waitForPolicyAndSummary();
    setDraft(true, "12", "90");
    fireEvent.click(screen.getByRole("button", { name: "保存自动摘要设置" }));
    expect(autoPosts()).toHaveLength(0);
    fireEvent.click(await screen.findByRole("button", { name: "确认开启" }));
    await screen.findByText("自动摘要已开启。");
    expect(autoPosts()).toHaveLength(1);
    const post = autoPosts()[0]!;
    expect(post.url).toBe(AUTO_PATH);
    expect(post.method).toBe("POST");
    expect(post.body).toEqual({ enabled: true, minNewMessages: 12, cooldownSeconds: 90, expectedVersion: 0 });
    expect(JSON.stringify(post.body)).toBe('{"enabled":true,"minNewMessages":12,"cooldownSeconds":90,"expectedVersion":0}');
    expect(String(post.headers["content-type"] ?? "")).toContain("application/json");
    expect(checkbox().checked).toBe(true);
    expect(minInput().value).toBe("12");
    expect(cooldownInput().value).toBe("90");
    expect(statusText()).toBe("已开启");
    expect(savedLine()).toContain("已保存状态：已开启");
    expect(savedLine()).toContain("12");
    expect(savedLine()).toContain("90");
    expect(savedLine()).toContain("v1");
    expect(screen.queryByTestId("thread-summary-auto-confirm")).toBeNull();
    expect(autoGets()).toHaveLength(1);
    expect(refreshPosts()).toHaveLength(0);
    expect(summaryGets()).toHaveLength(1);
  });

  it("U4: saving state disables inputs/buttons and duplicate clicks never send a second POST", async () => {
    const pending = deferred<FakeResult>();
    env.policyPost = () => pending.promise;
    renderSheet();
    await waitForPolicyAndSummary();
    setDraft(true, "10", "120");
    fireEvent.click(screen.getByRole("button", { name: "保存自动摘要设置" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认开启" }));
    await waitFor(() => expect(autoPosts()).toHaveLength(1));
    const saving = screen.getByRole("button", { name: "正在保存…" }) as HTMLButtonElement;
    expect(saving.disabled).toBe(true);
    expect(saving.getAttribute("aria-busy")).toBe("true");
    expect(checkbox().disabled).toBe(true);
    expect(minInput().disabled).toBe(true);
    expect(cooldownInput().disabled).toBe(true);
    expect((screen.getByRole("button", { name: "取消" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(saving);
    fireEvent.click(checkbox());
    expect(autoPosts()).toHaveLength(1);

    await act(async () => {
      pending.resolve(okReply(makePolicy({
        enabled: true, minNewMessages: 10, cooldownSeconds: 120, version: 1,
        updatedAt: "2026-12-22T10:00:00.000Z",
      })));
    });
    await screen.findByText("自动摘要已开启。");
    expect(autoPosts()).toHaveLength(1);
    expect(checkbox().disabled).toBe(false);
    expect(minInput().disabled).toBe(false);
    expect(screen.getByRole("button", { name: "保存自动摘要设置" })).toBeTruthy();
  });

  it("U5: disabling saves immediately without second confirmation and preserves thresholds/version CAS", async () => {
    env.policyGet = () => okReply(makePolicy({ enabled: true, minNewMessages: 10, cooldownSeconds: 60, version: 3, updatedAt: "2026-12-22T08:00:00.000Z" }));
    env.policyPost = () => okReply(makePolicy({ enabled: false, minNewMessages: 10, cooldownSeconds: 60, version: 4, updatedAt: "2026-12-22T10:00:00.000Z" }));
    renderSheet();
    await waitForPolicyAndSummary();
    expect(checkbox().checked).toBe(true);
    expect(statusText()).toBe("已开启");
    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "保存自动摘要设置" }));
    await screen.findByText("自动摘要已关闭。");
    expect(screen.queryByTestId("thread-summary-auto-confirm")).toBeNull();
    expect(autoPosts()).toHaveLength(1);
    expect(autoPosts()[0]!.body).toEqual({ enabled: false, minNewMessages: 10, cooldownSeconds: 60, expectedVersion: 3 });
    expect(statusText()).toBe("已关闭");
    expect(savedLine()).toContain("已保存状态：已关闭");
    expect(savedLine()).toContain("v4");
    expect(refreshPosts()).toHaveLength(0);
  });

  it("U6: client-side out-of-range/non-integer validation blocks save and confirm with 0 POST", async () => {
    renderSheet();
    await waitForPolicyAndSummary();
    const invalidPairs: Array<[string, string]> = [["0", "300"], ["51", "300"], ["1.5", "300"], ["", "300"], ["8", "29"], ["8", "86401"], ["8", "30.5"], ["8", "abc"]];
    for (const [min, cooldown] of invalidPairs) {
      fireEvent.change(minInput(), { target: { value: min } });
      fireEvent.change(cooldownInput(), { target: { value: cooldown } });
      fireEvent.click(screen.getByRole("button", { name: "保存自动摘要设置" }));
      expect(autoPosts()).toHaveLength(0);
      expect(screen.queryByTestId("thread-summary-auto-confirm")).toBeNull();
      expect(screen.getByText(/请填写有效的新增消息条数/)).toBeTruthy();
    }
    expect(autoPosts()).toHaveLength(0);
    expect(savedLine()).toContain("已保存状态：已关闭");
    fireEvent.change(minInput(), { target: { value: "8" } });
    fireEvent.change(cooldownInput(), { target: { value: "300" } });
    fireEvent.click(checkbox());
    fireEvent.click(screen.getByRole("button", { name: "保存自动摘要设置" }));
    await screen.findByTestId("thread-summary-auto-confirm");
    expect(autoPosts()).toHaveLength(0);
  });

  it("U7: 409 save failure keeps drafts, shows fixed safe error without raw server text, and retry works", async () => {
    const rawSecret = "RAW_SERVER_SECRET_MARKER_456";
    let attempt = 0;
    env.policyPost = () => {
      attempt += 1;
      if (attempt === 1) return failReply(409, "POLICY_CONFLICT", rawSecret);
      return okReply(makePolicy({ enabled: true, minNewMessages: 12, cooldownSeconds: 90, version: 1, updatedAt: "2026-12-22T10:00:00.000Z" }));
    };
    renderSheet();
    await waitForPolicyAndSummary();
    setDraft(true, "12", "90");
    fireEvent.click(screen.getByRole("button", { name: "保存自动摘要设置" }));
    fireEvent.click(await screen.findByRole("button", { name: "确认开启" }));
    const error = await screen.findByText("自动摘要设置已变化，请刷新后重试。");
    expect(error.textContent).not.toContain(rawSecret);
    expect(screen.getByRole("dialog", { name: "对话摘要" }).textContent).not.toContain(rawSecret);
    expect(autoPosts()).toHaveLength(1);
    expect(checkbox().checked).toBe(true);
    expect(minInput().value).toBe("12");
    expect(cooldownInput().value).toBe("90");
    expect(savedLine()).toContain("已保存状态：已关闭");
    expect(statusText()).toBe("已关闭");
    expect(screen.queryByText("自动摘要已开启。")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "确认开启" }));
    await screen.findByText("自动摘要已开启。");
    expect(autoPosts()).toHaveLength(2);
    expect(savedLine()).toContain("已保存状态：已开启");
    expect(statusText()).toBe("已开启");
  });

  it("U8: policy GET 404/403 safely shows 自动摘要不可用 and does not break manual summary generation", async () => {
    for (const failure of [failReply(404, "COMPANION_SUMMARY_AUTO_POLICY_DISABLED", "raw-404-secret"), failReply(403, "OWNER_REQUIRED", "raw-403-secret")]) {
      installFetch();
      env.policyGet = () => failure;
      const generatedSummary = makeSummary({ text: "仍可手动生成的摘要。" });
      let summaryReads = 0;
      env.summary = () => {
        summaryReads += 1;
        return okReply(summaryReads === 1 ? emptySnapshot() : {
          ...emptySnapshot(),
          active: generatedSummary,
          current: generatedSummary,
          history: { items: [generatedSummary], limit: 10, offset: 0, hasMore: false },
        });
      };
      env.refresh = () => okReply({ summary: generatedSummary, generated: true } satisfies ThreadSummaryRefreshResultDto);
      renderSheet();
      await screen.findByText(THREAD_SUMMARY_AUTO_POLICY_UNAVAILABLE_TEXT);
      const details = screen.getByTestId("thread-summary-auto-policy") as HTMLDetailsElement;
      expect(details.open).toBe(false);
      expect(statusText()).toBe("不可用");
      expect(screen.queryByRole("checkbox")).toBeNull();
      expect(screen.getByRole("dialog", { name: "对话摘要" }).textContent).not.toContain("raw-404-secret");
      expect(screen.getByRole("dialog", { name: "对话摘要" }).textContent).not.toContain("raw-403-secret");
      expect(screen.getByRole("button", { name: "生成摘要" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "生成摘要" }));
      await screen.findByText("仍可手动生成的摘要。");
      expect(refreshPosts()).toHaveLength(1);
      expect(autoPosts()).toHaveLength(0);
      cleanup();
    }
  });

  it("U9: malformed policy payload is treated as unavailable and manual summary remains intact", async () => {
    env.policyGet = () => okReply({ enabled: "false", minNewMessages: 8, cooldownSeconds: 300, version: 0 });
    renderSheet();
    await screen.findByText(THREAD_SUMMARY_AUTO_POLICY_UNAVAILABLE_TEXT);
    expect(statusText()).toBe("不可用");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByRole("button", { name: "生成摘要" })).toBeTruthy();
    expect(autoPosts()).toHaveLength(0);
    expect(refreshPosts()).toHaveLength(0);
  });

  it("U10: manual summary button semantics are unchanged with an enabled auto policy (only refresh POST with force:false)", async () => {
    env.policyGet = () => okReply(makePolicy({ enabled: true, minNewMessages: 8, cooldownSeconds: 300, version: 2 }));
    const generatedSummary = makeSummary({ text: "手动摘要正文。" });
    let summaryReads = 0;
    env.summary = () => {
      summaryReads += 1;
      return okReply(summaryReads === 1 ? emptySnapshot() : {
        ...emptySnapshot(),
        active: generatedSummary,
        current: generatedSummary,
        history: { items: [generatedSummary], limit: 10, offset: 0, hasMore: false },
      });
    };
    env.refresh = () => okReply({ summary: generatedSummary, generated: true } satisfies ThreadSummaryRefreshResultDto);
    renderSheet();
    await waitForPolicyAndSummary();
    expect(checkbox().checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "生成摘要" }));
    await screen.findByText("手动摘要正文。");
    await screen.findByText("已生成新的对话摘要（版本 v1）。");
    expect(refreshPosts()).toHaveLength(1);
    expect(refreshPosts()[0]!.body).toEqual({ threadId: THREAD_ID, force: false });
    expect(autoPosts()).toHaveLength(0);
    expect(autoGets()).toHaveLength(1);
    expect(statusText()).toBe("已开启");
    expect(screen.getByRole("button", { name: "更新摘要" })).toBeTruthy();
  });

  it("U11: sheet performs no polling/timer auto-generation over 120s, even with saved policy enabled", async () => {
    env.policyGet = () => okReply(makePolicy({ enabled: true, minNewMessages: 2, cooldownSeconds: 30, version: 1 }));
    vi.useFakeTimers();
    try {
      renderSheet();
      for (let i = 0; i < 10; i += 1) {
        await act(async () => { await Promise.resolve(); });
      }
      expect(autoGets()).toHaveLength(1);
      expect(autoPosts()).toHaveLength(0);
      expect(refreshPosts()).toHaveLength(0);
      const before = env.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(env.calls.length).toBe(before);
      expect(autoGets()).toHaveLength(1);
      expect(autoPosts()).toHaveLength(0);
      expect(refreshPosts()).toHaveLength(0);
      expect(statusText()).toBe("已开启");
    } finally {
      vi.useRealTimers();
    }
  });

  it("U12: auto-policy error copy helper never echoes unknown server codes/messages", () => {
    expect(threadSummaryAutoPolicyErrorMessage("POLICY_INVALID")).toContain("自动摘要设置无效");
    expect(threadSummaryAutoPolicyErrorMessage("POLICY_CONFLICT")).toContain("已变化");
    expect(threadSummaryAutoPolicyErrorMessage("HTTP_404")).toBe("自动摘要不可用。");
    expect(threadSummaryAutoPolicyErrorMessage("HTTP_403")).toBe("仅限主人设置自动摘要。");
    expect(threadSummaryAutoPolicyErrorMessage("TIMEOUT")).toContain("超时");
    const unknown = threadSummaryAutoPolicyErrorMessage("RAW_PROVIDER_SECRET_TOKEN");
    expect(unknown).not.toContain("RAW_PROVIDER_SECRET_TOKEN");
    expect(unknown.length).toBeGreaterThan(0);
  });
});
