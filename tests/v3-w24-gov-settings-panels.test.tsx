// @vitest-environment jsdom
/**
 * W24-M2 governance settings panels — three new panels under the classic SettingsPage group:
 * loading / data / error-retry behaviour and the >=15px rule (every text, button, input, option).
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { CapabilityGovernancePanel } from "../src/client/pages/settings/w24-governance/CapabilityGovernancePanel.tsx";
import { TruthPathMigrationPanel } from "../src/client/pages/settings/w24-governance/TruthPathMigrationPanel.tsx";
import { MaterialPatrolPanel } from "../src/client/pages/settings/w24-governance/MaterialPatrolPanel.tsx";
import { SettingsPage } from "../src/client/pages/SettingsPage.tsx";

const originalFetch = globalThis.fetch;

beforeEach(() => {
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
  return jsonResponse({ ok: true, data, error: null, meta: { ts: "2026-12-27T00:00:00.000Z", durationMs: 1 } });
}

function apiFail(message: string, code = "W24_TEST_FAIL", status = 500): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: "2026-12-27T00:00:00.000Z", durationMs: 1 } }, status);
}

function installFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init)) as unknown as typeof fetch;
}

/** Every element with direct text inside the W24 governance root must be >= 15px. */
function assertTextAtLeast15(root: HTMLElement): void {
  const nodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))];
  let checked = 0;
  for (const el of nodes) {
    const direct = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? "").trim().length > 0);
    if (!direct) continue;
    checked += 1;
    const computed = Number.parseFloat(globalThis.getComputedStyle(el).fontSize || "");
    const inline = Number.parseFloat(el.style.fontSize || "");
    const size = Number.isFinite(computed) && computed > 0 ? computed : inline;
    expect(size, `${el.tagName}「${(el.textContent ?? "").slice(0, 24)}」`).toBeGreaterThanOrEqual(15);
  }
  expect(checked).toBeGreaterThan(3);
}

const CATALOG = {
  generatedAt: "2026-12-27T00:00:00.000Z",
  discoveredCount: 2,
  filteredCount: 1,
  filteredReasons: ["internal"],
  items: [
    {
      capabilityId: "host_tool:demo_reader",
      toolName: "demo_reader",
      nameZh: "演示读取器",
      purposeZh: "读取演示资料",
      riskLevel: "L0",
      riskReasonZh: "只读操作，不改动内容",
      parameterSummary: {
        total: 1,
        requiredCount: 1,
        optionalCount: 0,
        undocumentedCount: 0,
        truncated: false,
        entries: [{ name: "q", labelZh: "查询词", typeZh: "文字", required: true, descriptionZh: "要搜索的词" }],
        text: "共 1 个参数，其中必填 1 个：查询词（必填）",
      },
    },
  ],
};

const BUDGET = {
  now: 1735000000000,
  activeTotal: 1,
  pools: [{ poolId: "demo", capacity: 5, committed: 2, activeUnits: 1, activeCount: 1, available: 2, expiredCount: 0 }],
};

describe("W24 governance — CapabilityGovernancePanel", () => {
  it("shows loading, then the real catalog / budget snapshot / receipt query; opens a SfDialog parameter detail", async () => {
    const calls: string[] = [];
    installFetch((url) => {
      calls.push(url);
      if (url.includes("/v3/w24-capabilities/catalog")) return apiOk(CATALOG);
      if (url.includes("/v3/w24-capabilities/budget-reservations")) return apiOk(BUDGET);
      if (url.includes("/v3/w24-forward/receipts/req-1")) {
        return apiOk({ status: "queued", requestId: "req-1", targetSessionUid: "su-1", attemptedAt: "2026-12-27T00:00:00.000Z", message: "已进入投递队列" });
      }
      return apiFail("没有这个接口", "NOT_FOUND", 404);
    });

    const { container } = render(<CapabilityGovernancePanel />);
    expect(screen.getByText("正在读取能力治理数据…")).toBeTruthy();

    await waitFor(() => expect(screen.getByText("演示读取器")).toBeTruthy());
    expect(screen.getByText(/发现 2 项能力/)).toBeTruthy();
    expect(screen.getByText(/预算池 demo/)).toBeTruthy();
    expect(screen.getByText(/活跃预留合计 1 个/)).toBeTruthy();
    expect(calls.some((x) => x.includes("/v3/w24-capabilities/catalog?limit=200"))).toBe(true);

    fireEvent.click(screen.getByText("查看参数说明（1 项）"));
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
    expect(screen.getByText("查询词")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("转发请求编号"), { target: { value: "req-1" } });
    fireEvent.click(screen.getByText("查询转发回执"));
    await waitFor(() => expect(screen.getByText(/回执状态：已进入投递队列/)).toBeTruthy());

    assertTextAtLeast15(container.querySelector("section.w24-gov-root") as HTMLElement);
  });

  it("shows a Chinese error with a retry button and recovers after retry", async () => {
    let failing = true;
    installFetch((url) => {
      if (url.includes("/v3/w24-capabilities/")) return failing ? apiFail("服务暂时不可用") : apiOk(url.includes("catalog") ? CATALOG : BUDGET);
      return apiFail("not found", "NOT_FOUND", 404);
    });
    render(<CapabilityGovernancePanel />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain("能力目录读取失败：服务暂时不可用");
    const retry = screen.getByRole("button", { name: "重试" });
    expect(retry).toBeTruthy();

    failing = false;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByText("演示读取器")).toBeTruthy());
  });
});

describe("W24 governance — TruthPathMigrationPanel", () => {
  const ROOTS = {
    roots: [
      { alias: "data", kind: "data", absPath: "C:\\data", health: { status: "ok", drift: false, message: "根目录可用。" } },
      { alias: "vault", kind: "vault", absPath: "C:\\vault", health: { status: "missing", drift: false, message: "根目录不存在。" } },
    ],
  };
  const HIT = {
    id: "t1", objectKind: "memory", canonicalKey: "memory:m1", lifecycleState: "active",
    title: "真相甲", snippet: "统一真相的摘要", version: 1, updatedAt: "2026-12-27T00:00:00.000Z",
  };
  const PLAN = {
    dryRun: true, planId: "plan-1", sourceRoot: "C:\\src", targetRoot: "C:\\dst",
    files: [{ rel: "a.txt", size: 3, sha256: "abc" }], totalFiles: 1, totalBytes: 3, createdAt: "2026-12-27T00:00:00.000Z",
  };

  it("loads the path root registry, searches truth, and shows the real dry-run plan JSON", async () => {
    installFetch((url) => {
      if (url.includes("/n1/w24/paths/roots")) return apiOk(ROOTS);
      if (url.includes("/n1/w24/truth/search")) return apiOk({ query: "测试", count: 1, hits: [HIT] });
      if (url.includes("/n1/w24/truth/detail")) return apiOk({ ...HIT, bodyText: "统一真相正文" });
      if (url.includes("/n1/w24/paths/plan")) return apiOk(PLAN);
      return apiFail("not found", "NOT_FOUND", 404);
    });
    const { container } = render(<TruthPathMigrationPanel />);
    await waitFor(() => expect(screen.getByText(/共 2 个路径根/)).toBeTruthy());
    expect(screen.getByText("data")).toBeTruthy();
    expect(screen.getByText(/目录不存在/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("检索关键词"), { target: { value: "测试" } });
    fireEvent.click(screen.getByText("检索统一真相"));
    await waitFor(() => expect(screen.getByText(/命中 1 条/)).toBeTruthy());
    expect(screen.getByText("真相甲")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("源目录"), { target: { value: "C:\\src" } });
    fireEvent.change(screen.getByLabelText("目标目录"), { target: { value: "C:\\dst" } });
    fireEvent.click(screen.getByText("生成迁移预演"));
    await waitFor(() => expect(screen.getByText(/预演编号 plan-1/)).toBeTruthy());
    expect(screen.getByText(/"dryRun": true/)).toBeTruthy();

    assertTextAtLeast15(container.querySelector("section.w24-gov-root") as HTMLElement);
  });

  it("roots-load failure yields Chinese error + retry", async () => {
    let fail = true;
    installFetch((url) => {
      if (url.includes("/n1/w24/paths/roots")) return fail ? apiFail("存储读取失败") : apiOk(ROOTS);
      return apiFail("not found", "NOT_FOUND", 404);
    });
    render(<TruthPathMigrationPanel />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toContain("路径根注册表读取失败：存储读取失败");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByText(/共 2 个路径根/)).toBeTruthy());
  });
});

describe("W24 governance — MaterialPatrolPanel", () => {
  const PACKET = {
    projectId: "proj-1",
    existingDigest: "document:设计说明 ; workspace:项目目录",
    existingCount: 2,
    pendingCount: 1,
    canPropose: true,
    instructions: "先对照现有摘要查重，只沉淀长期可复用的资料。",
    allowedKinds: ["document", "workspace"],
  };

  it("requires a project id, then shows the real patrol packet and its allowed kinds reasons", async () => {
    installFetch((url) => {
      if (url.includes("/n1/w24/library-patrol/preview")) return apiOk(PACKET);
      return apiFail("not found", "NOT_FOUND", 404);
    });
    const { container } = render(<MaterialPatrolPanel />);
    fireEvent.click(screen.getByText("刷新巡检提示"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("请先填写项目标识"));

    fireEvent.change(screen.getByLabelText("项目标识"), { target: { value: "proj-1" } });
    fireEvent.click(screen.getByText("刷新巡检提示"));
    await waitFor(() => expect(screen.getByText(/现有资料 2 条/)).toBeTruthy());
    expect(screen.getByText(/当前可以提议/)).toBeTruthy();
    expect(screen.getByText("巡检建议条目与理由（可提议类别）")).toBeTruthy();
    expect(screen.getByText("文档")).toBeTruthy();
    expect(container.textContent).toContain("可长期复用的重要文档");
    expect(screen.getByText(/先对照现有摘要查重/)).toBeTruthy();

    assertTextAtLeast15(container.querySelector("section.w24-gov-root") as HTMLElement);
  });

  it("shows a Chinese error and can retry after a failed preview call", async () => {
    let fail = true;
    installFetch((url) => url.includes("/n1/w24/library-patrol/preview")
      ? (fail ? apiFail("巡检服务暂不可用") : apiOk(PACKET))
      : apiFail("not found", "NOT_FOUND", 404));
    render(<MaterialPatrolPanel />);
    fireEvent.change(screen.getByLabelText("项目标识"), { target: { value: "proj-1" } });
    fireEvent.click(screen.getByText("刷新巡检提示"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("巡检提示读取失败：巡检服务暂不可用"));
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.getByText(/现有资料 2 条/)).toBeTruthy());
  });
});

describe("W24 governance — SettingsPage new group entry", () => {
  it("renders the 协作与存储治理 entry in the classic settings index and opens the GovernanceSection", async () => {
    installFetch((url) => {
      if (url.includes("/settings/overview")) {
        return apiOk({
          executors: [], budgets: [], deciders: [], policies: [], audits: [], backups: [],
          prefs: { quietMode: false, themeMode: "auto" },
        });
      }
      if (url.includes("/v3/w24-capabilities/catalog")) return apiOk({ ...CATALOG, items: [] });
      if (url.includes("/v3/w24-capabilities/budget-reservations")) return apiOk({ now: 0, pools: [], activeTotal: 0 });
      return apiFail("not found", "NOT_FOUND", 404);
    });
    render(
      <SettingsPage
        health={null}
        doctor={null}
        themeMode="auto"
        onThemeModeChange={() => {}}
        verifyingChain={false}
        onVerifyChain={() => {}}
      />,
    );
    const entry = screen.getByText("协作与存储治理");
    expect(entry).toBeTruthy();
    const button = entry.closest("button") as HTMLElement;
    expect(button).toBeTruthy();
    expect(button.style.fontSize).toBe("15px");

    fireEvent.click(button);
    await waitFor(() => expect(screen.getByRole("tab", { name: "能力治理" })).toBeTruthy());
    expect(screen.getByRole("tab", { name: "统一真相与路径" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "主动资料巡检" })).toBeTruthy();
  });
});
