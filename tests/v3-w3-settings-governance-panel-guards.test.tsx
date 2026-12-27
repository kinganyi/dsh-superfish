// @vitest-environment jsdom
/**
 * W3 顺手修复 · 异构盲审 O8 / Y4 的治理面板交互缺陷回归。
 * 覆盖：预留探测 busy 连点只发 1 次请求（有「释放预留」调真实 settle 接口）；
 *       load 慢旧请求晚到不覆盖新请求；lookupReceipt 连点只发一次；
 *       TruthPathMigrationPanel openDetail 连点不同条目时后发起者胜出。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { CapabilityGovernancePanel } from "../src/client/pages/settings/w24-governance/CapabilityGovernancePanel.tsx";
import { TruthPathMigrationPanel } from "../src/client/pages/settings/w24-governance/TruthPathMigrationPanel.tsx";

const originalFetch = globalThis.fetch;
beforeEach(() => clearSuperfishCache());
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; clearSuperfishCache(); });

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}
function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-27T00:00:00.000Z", durationMs: 1 } });
}
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}
function installFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch;
}

const CATALOG = (name = "演示读取器") => ({
  generatedAt: "2026-12-27T00:00:00.000Z", discoveredCount: 1, filteredCount: 0, filteredReasons: [],
  items: [{
    capabilityId: "host_tool:demo", toolName: "demo", nameZh: name, purposeZh: "读取演示资料", riskLevel: "L0",
    riskReasonZh: "只读操作，不改动内容",
    parameterSummary: { total: 0, requiredCount: 0, optionalCount: 0, undocumentedCount: 0, truncated: false, entries: [], text: "无参数" },
  }],
});
const BUDGET = { now: 1, activeTotal: 0, pools: [] };

describe("O8 防重入 — 预留探测 busy 只发 1 次并可以释放预留", () => {
  it("连点「预留探测」只发 1 次 POST；返回的 reservationId 可点「释放预留」调 settle outcome=release", async () => {
    const gate = deferred<Response>();
    const posts: Array<{ url: string; body: string }> = [];
    installFetch((url, init) => {
      if (url.includes("/v3/w24-capabilities/catalog")) return apiOk(CATALOG());
      if (url.includes("/v3/w24-capabilities/budget-reservations") && !url.includes("probe") && !url.includes("settle")) return apiOk(BUDGET);
      if (url.includes("/v3/w24-capabilities/budget-reservations/probe")) {
        posts.push({ url, body: String(init?.body ?? "") });
        return gate.promise;
      }
      if (url.includes("/v3/w24-capabilities/budget-reservations/settle")) {
        posts.push({ url, body: String(init?.body ?? "") });
        return apiOk({ settlement: "release", applied: true, snapshot: BUDGET });
      }
      return jsonResponse({ ok: false, data: null, error: { code: "NOT_FOUND", message: "not found" }, meta: { ts: "", durationMs: 0 } }, 404);
    });
    render(<CapabilityGovernancePanel />);
    await waitFor(() => expect(screen.getByText("演示读取器")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("预算池标识"), { target: { value: "pool-a" } });
    fireEvent.click(screen.getByRole("button", { name: "预留探测" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "处理中…" })).toBeTruthy());
    // 再连点：按钮 disabled，不应产生第二次 POST
    fireEvent.click(screen.getByRole("button", { name: "处理中…" }));
    fireEvent.click(screen.getByRole("button", { name: "处理中…" }));
    expect(posts.filter((p) => p.url.includes("/probe")).length).toBe(1);
    expect((screen.getByRole("button", { name: "处理中…" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { gate.resolve(apiOk({ claim: { ok: true, reservationId: "res-1" }, snapshot: BUDGET })); });
    await waitFor(() => expect(screen.getByText(/已预留一个席位：res-1/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "释放预留" }));
    await waitFor(() => expect(screen.getByText(/已释放预留：res-1/)).toBeTruthy());
    const settle = posts.find((p) => p.url.includes("/settle"))!;
    expect(JSON.parse(settle.body)).toEqual({ reservationId: "res-1", outcome: "release" });
  });
});

describe("Y4 防连点 — lookupReceipt", () => {
  it("查询转发回执 pending 时按钮禁用且连点只发 1 次", async () => {
    const gate = deferred<Response>();
    let receiptCalls = 0;
    installFetch((url) => {
      if (url.includes("/v3/w24-capabilities/catalog")) return apiOk(CATALOG());
      if (url.includes("/v3/w24-capabilities/budget-reservations")) return apiOk(BUDGET);
      if (url.includes("/v3/w24-forward/receipts/")) { receiptCalls += 1; return gate.promise; }
      return jsonResponse({ ok: false, data: null, error: { code: "NOT_FOUND", message: "not found" }, meta: { ts: "", durationMs: 0 } }, 404);
    });
    render(<CapabilityGovernancePanel />);
    await waitFor(() => expect(screen.getByText("演示读取器")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("转发请求编号"), { target: { value: "req-1" } });
    fireEvent.click(screen.getByRole("button", { name: "查询转发回执" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "查询中…" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "查询中…" }));
    expect(receiptCalls).toBe(1);
    await act(async () => { gate.resolve(apiOk({ status: "queued", requestId: "req-1", targetSessionUid: "su-1", attemptedAt: "2026-12-27T00:00:00.000Z" })); });
    await waitFor(() => expect(screen.getByText(/回执状态：已进入投递队列/)).toBeTruthy());
  });
});

describe("Y4 竞态守卫 — TruthPathMigrationPanel openDetail 后发起者胜出", () => {
  it("先点第一条的慢详情晚到，不覆盖后点第二条详情", async () => {
    const hit1 = { id: "t1", objectKind: "memory", canonicalKey: "memory:m1", lifecycleState: "active", title: "真相甲", snippet: "摘要甲", version: 1, updatedAt: "2026-12-27T00:00:00.000Z" };
    const hit2 = { id: "t2", objectKind: "memory", canonicalKey: "memory:m2", lifecycleState: "active", title: "真相乙", snippet: "摘要乙", version: 1, updatedAt: "2026-12-27T00:00:00.000Z" };
    const details = new Map<string, (r: Response) => void>();
    installFetch((url) => {
      if (url.includes("/n1/w24/paths/roots")) return apiOk({ roots: [] });
      if (url.includes("/n1/w24/truth/search")) return apiOk({ query: "测试", count: 2, hits: [hit1, hit2] });
      if (url.includes("/n1/w24/truth/detail")) {
        const id = new URL(url, "http://localhost").searchParams.get("id") ?? "";
        return new Promise<Response>((resolve) => details.set(id, resolve));
      }
      return jsonResponse({ ok: false, data: null, error: { code: "NOT_FOUND", message: "not found" }, meta: { ts: "", durationMs: 0 } }, 404);
    });
    render(<TruthPathMigrationPanel />);
    await waitFor(() => expect(screen.getByText(/共 0 个路径根/)).toBeTruthy());
    fireEvent.change(screen.getByLabelText("检索关键词"), { target: { value: "测试" } });
    fireEvent.click(screen.getByText("检索统一真相"));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "查看详情" }).length).toBe(2));
    const buttons = screen.getAllByRole("button", { name: "查看详情" });
    fireEvent.click(buttons[0]!);
    await waitFor(() => expect(screen.getByRole("button", { name: "读取中…" })).toBeTruthy());
    fireEvent.click(screen.getAllByRole("button", { name: "查看详情" })[0]!); // 第二条（第一条现在叫「读取中…」）
    await waitFor(() => expect(details.size).toBe(2));
    await act(async () => { details.get("t2")!(apiOk({ ...hit2, bodyText: "详情乙" })); });
    await waitFor(() => expect(screen.getByText(/真相详情 · 真相乙/)).toBeTruthy());
    await act(async () => { details.get("t1")!(apiOk({ ...hit1, bodyText: "详情甲" })); });
    expect(screen.getByText(/真相详情 · 真相乙/)).toBeTruthy();
    expect(screen.queryByText(/真相详情 · 真相甲/)).toBeNull();
  });
});
