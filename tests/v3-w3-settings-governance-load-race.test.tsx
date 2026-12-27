// @vitest-environment jsdom
/**
 * W3 顺手修复 · Y4 load 竞态守卫（直接替换 fetchSuperfish，绕开 SWR 同请求去重）。
 * 场景：第一次 load 的慢响应在第二次 load 之后返回 → 旧数据必须被丢弃，保留新的结果。
 */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";

const mockState = vi.hoisted(() => ({
  impl: null as null | ((path: string, init?: unknown) => Promise<unknown>),
}));

vi.mock("../src/client/api.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/api.ts")>();
  return { ...actual, fetchSuperfish: (path: string, init?: unknown) => mockState.impl!(path, init) };
});

import { CapabilityGovernancePanel } from "../src/client/pages/settings/w24-governance/CapabilityGovernancePanel.tsx";

function catalogWith(name: string) {
  return {
    generatedAt: "2026-12-27T00:00:00.000Z", discoveredCount: 1, filteredCount: 0, filteredReasons: [],
    items: [{
      capabilityId: "host_tool:demo", toolName: "demo", nameZh: name, purposeZh: "读取演示资料", riskLevel: "L0",
      riskReasonZh: "只读操作，不改动内容",
      parameterSummary: { total: 0, requiredCount: 0, optionalCount: 0, undocumentedCount: 0, truncated: false, entries: [], text: "无参数" },
    }],
  };
}

afterEach(() => { cleanup(); clearSuperfishCache(); });

describe("Y4 竞态守卫 — load 慢旧请求晚到不覆盖新请求", () => {
  it("第一次 load 的慢响应在第二次 load 之后返回，仍保留第二次的新结果", async () => {
    const pendingCatalog: Array<(value: unknown) => void> = [];
    mockState.impl = (path: string) => {
      if (path.includes("/v3/w24-capabilities/catalog")) {
        return new Promise((resolve) => pendingCatalog.push(resolve));
      }
      if (path.includes("/v3/w24-capabilities/budget-reservations")) {
        return Promise.resolve({ ok: true, data: { now: 1, activeTotal: 0, pools: [] }, durationMs: 0, ts: "" });
      }
      return Promise.resolve({ ok: false, code: "NOT_FOUND", message: "not found" });
    };
    const view = render(<CapabilityGovernancePanel isActive />);
    await waitFor(() => expect(pendingCatalog.length).toBe(1));
    view.rerender(<CapabilityGovernancePanel isActive={false} />);
    view.rerender(<CapabilityGovernancePanel isActive />);
    await waitFor(() => expect(pendingCatalog.length).toBe(2));
    await act(async () => { pendingCatalog[1]!({ ok: true, data: catalogWith("新能力"), durationMs: 0, ts: "" }); });
    await waitFor(() => expect(screen.getByText("新能力")).toBeTruthy());
    await act(async () => { pendingCatalog[0]!({ ok: true, data: catalogWith("旧能力"), durationMs: 0, ts: "" }); });
    expect(screen.queryByText("旧能力")).toBeNull();
    expect(screen.getByText("新能力")).toBeTruthy();
  });
});
