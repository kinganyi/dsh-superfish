// @vitest-environment jsdom
/**
 * Remote-station Settings UI regressions (audit-wave4 station ops):
 *  - worker_state_json now carries real worker fields (state/version/heartbeatAt/checkedAt/workspace);
 *    summarizeWorkerState must render them and mark stale snapshots from heartbeatAt TTL, never
 *    by pretending lastProbeAt is a live heartbeat.
 *  - workspace snapshot over-limit must be visibly flagged (task still runs, artifacts skipped).
 *  - replied tasks carrying artifactsWarning must not look like a plain green success in the task row.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearSuperfishCache } from "../src/client/cache.ts";
import {
  isWorkerStateStale,
  StationsSection,
  summarizeWorkerState,
  workspaceSummaryText,
  workspaceWarningFromState,
} from "../src/client/pages/settings/StationsSection.tsx";

const NOW = Date.parse("2026-12-20T05:00:00.000Z");

const FRESH_STATE = {
  exists: true,
  alive: true,
  fresh: true,
  stale: false,
  pid: 4321,
  version: "1.1.0",
  state: "idle",
  heartbeatAt: "2026-12-20T04:59:30.000Z",
  checkedAt: "2026-12-20T04:59:35.000Z",
  workspace: {
    count: 12,
    limit: 2000,
    overLimit: false,
    truncated: false,
    ignoredDirs: ["node_modules"],
    checkedAt: "2026-12-20T04:59:35.000Z",
  },
};

function jsonResponse(data: unknown, status = 200): { ok: boolean; status: number; text: () => Promise<string> } {
  const ok = status >= 200 && status < 300;
  return {
    ok,
    status,
    text: async () => JSON.stringify({
      ok,
      data: ok ? data : null,
      error: ok ? null : { code: "TEST_FAILURE", message: "stub failure" },
      meta: { ts: new Date().toISOString(), durationMs: 1 },
    }),
  };
}

beforeEach(() => {
  clearSuperfishCache();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("station worker state summary (real fields + stale TTL)", () => {
  it("renders version, heartbeat and snapshot time from worker_state_json", () => {
    const text = summarizeWorkerState(FRESH_STATE, NOW);
    expect(text).toContain("驻点程序：空闲");
    expect(text).toContain("版本 1.1.0");
    expect(text).toContain("心跳 12-20 04:59");
    expect(text).toContain("状态快照 12-20 04:59");
    expect(text).not.toContain("过期");
    expect(isWorkerStateStale(FRESH_STATE, NOW)).toBe(false);
    expect(workspaceSummaryText(FRESH_STATE)).toContain("工作区普通文件：12/2000");
    expect(workspaceWarningFromState(FRESH_STATE)).toBe("");
  });

  it("marks the frozen 12-19 initialization snapshot as stale even though fresh=true was persisted", () => {
    const old = {
      exists: true,
      alive: true,
      fresh: true,
      stale: false,
      version: "1.0.1",
      state: "idle",
      heartbeatAt: "2026-12-19T06:32:09.117Z",
      checkedAt: "2026-12-19T06:32:10.363Z",
    };
    expect(isWorkerStateStale(old, NOW)).toBe(true);
    const text = summarizeWorkerState(old, NOW);
    expect(text).toContain("版本 1.0.1");
    expect(text).toContain("心跳已过期");
    expect(text).toContain("状态快照已过期");
    // A fresh checkedAt cannot rescue an old heartbeat (heartbeat TTL is checked independently).
    expect(isWorkerStateStale({ ...FRESH_STATE, heartbeatAt: "2026-12-20T04:50:00.000Z" }, NOW)).toBe(true);
    // Empty/unknown cache is not labelled stale.
    expect(isWorkerStateStale({}, NOW)).toBe(false);
    expect(summarizeWorkerState({}, NOW)).toBe("");
    expect(summarizeWorkerState("{}", NOW)).toBe("");
  });

  it("flags near/over workspace snapshot limit and shows the truncated lower bound", () => {
    const over = {
      ...FRESH_STATE,
      workspace: { count: 2001, limit: 2000, overLimit: true, truncated: true, checkedAt: FRESH_STATE.checkedAt },
    };
    expect(workspaceWarningFromState(over)).toContain("超过快照上限");
    expect(workspaceWarningFromState(over)).toContain("≥2001/2000");
    expect(workspaceWarningFromState(over)).toContain("不会生成/回传产物清单");
    expect(workspaceSummaryText(over)).toContain("≥2001/2000");
    const near = {
      ...FRESH_STATE,
      workspace: { count: 1800, limit: 2000, overLimit: false, truncated: false },
    };
    expect(workspaceWarningFromState(near)).toContain("接近快照上限");
  });
});

describe("StationsSection task rows + station card warnings", () => {
  it("shows stale worker snapshot, over-limit workspace and replied-with-warning task rows distinctly", async () => {
    const now = Date.now();
    const staleAt = new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString();
    const station = {
      nodeId: "stn_ui_warning_1",
      name: "UI告警驻点",
      host: "100.64.0.10",
      sshUser: "owner",
      workDir: "D:\\app\\ui-station",
      enabled: true,
      lastProbeStatus: "ready",
      lastProbeDetail: "已就绪：探测时运行正常",
      lastProbeAt: staleAt,
      lastInitAt: staleAt,
      workerState: {
        exists: true,
        alive: true,
        fresh: true,
        stale: false,
        version: "1.1.0",
        state: "idle",
        heartbeatAt: staleAt,
        checkedAt: staleAt,
        workspace: { count: 2001, limit: 2000, overLimit: true, truncated: true, ignoredDirs: ["node_modules"], checkedAt: staleAt },
      },
      pendingTaskCount: 0,
      runningTaskCount: 0,
      activeTaskCount: 1,
      boundMembershipCount: 1,
    };
    const warning = "产物清单未生成：工作区文件数量超过上限";
    const tasks = [
      {
        taskId: "stask_ui_warn_0001",
        status: "replied",
        botName: "告警BOT",
        updatedAt: staleAt,
        createdAt: staleAt,
        artifactsWarning: warning,
        resultJson: { artifactsWarning: warning, artifactCount: 0 },
      },
      {
        taskId: "stask_ui_ok_0001",
        status: "replied",
        botName: "正常BOT",
        updatedAt: staleAt,
        createdAt: staleAt,
        resultJson: { artifactCount: 1 },
      },
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/superfish/api/stations") return jsonResponse([station]);
      if (url.includes("/stations/stn_ui_warning_1/tasks")) return jsonResponse(tasks);
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(createElement(StationsSection, { isActive: true, onError: () => {}, onNotice: () => {} }));
    await screen.findByText("UI告警驻点");
    // lastProbeAt stays the "最近探测" line; staleness comes from the worker snapshot timestamps.
    expect(screen.getByText(/最近探测/)).toBeTruthy();
    const staleLine = await screen.findByText(/心跳已过期/);
    expect(staleLine.textContent).toContain("状态快照已过期");
    expect(screen.getByText(/工作区文件数已超过快照上限/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /查看任务/ }));
    await screen.findByText("已回复 · 无产物清单");
    expect(screen.getByText("正常BOT")).toBeTruthy();
    expect(screen.getByText("已回复原会话")).toBeTruthy();
    expect(screen.getByText(/产物清单未生成：工作区文件数量超过上限/)).toBeTruthy();
    expect(screen.getByText(/任务答复已回传/)).toBeTruthy();
  });
});
