// @vitest-environment jsdom
/**
 * m6x p2-field-progress-r8 regressions（纯函数 + 真实 SQLite/引擎 + 真实组件）:
 *  1) 全 pending 集合（done=0 且 active=0）判 not_started，不把未启动叶子当主分母；
 *  2) 两条等权线一完成一全 pending：主值只算完成线，未启动 1 条；真实 SQLite 投影一致；
 *  3) syncTimelineTree 存储修复更新项目 updated_at，进度抽屉显示同一次 render 的同一快照时间；
 *  4) 现场失败提示指向真实「重新投递原需求」动作，/ask 带 redelivery 且不改稿；普通留言仍只改稿/追问。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { measureAll } from "../src/domain/timeline.ts";
import { computeHonestProgress, computeWeightedStreamProgress } from "../src/domain/projects.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { mergeProjects } from "../src/client/field/fieldApi.ts";
import { FieldReviewLens } from "../src/client/field/FieldReviewLens.tsx";
import { FieldSpacePage } from "../src/client/field/index.ts";
import { formatDateTime } from "../src/client/field/fieldModel.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { makeBackend, LAST_SPACE_KEY } from "./soul-s1-mock-backend.ts";

configure({ asyncUtilTimeout: 8000 });

function reducedMotionMatchMedia(query: string): MediaQueryList {
  return {
    matches: /prefers-reduced-motion/i.test(query),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  } as unknown as MediaQueryList;
}

beforeEach(() => {
  clearSuperfishCache();
  window.sessionStorage.clear();
  vi.stubGlobal("matchMedia", reducedMotionMatchMedia);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  clearSuperfishCache();
  window.sessionStorage.clear();
});

function feedbackEl(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".sf-field-root .sf-feedback");
}

function lensProps(project: any, over: Record<string, unknown> = {}): any {
  return {
    project,
    detail: {
      id: project.id,
      key: project.key,
      name: project.name,
      archived: false,
      updatedAt: project.updatedAt,
      sessionCount: 0,
      outcomeCounts: project.outcomeCounts,
      goalContent: "# 真实进度时间",
    },
    outcomes: [],
    sessions: [],
    artifacts: [],
    keyResults: [],
    local: {
      selectedOutcomeId: null,
      selectedVersionByOutcome: {},
      noteModes: {},
      noteDrafts: {},
      annotationDrafts: {},
      noteTargetsByOutcome: {},
    },
    registry: { views: {}, errors: {}, loading: {} },
    actions: {
      patchLocal: vi.fn(),
      guardedPatchLocal: vi.fn(),
      setNotice: vi.fn(),
      replaceOutcome: vi.fn(),
      refreshSpace: vi.fn(async () => {}),
      ensureView: vi.fn(async () => null),
      setAskReceipt: vi.fn(),
    },
    askReceipts: {},
    isActive: true,
    onOpenCommission: () => {},
    ...over,
  };
}

describe("m6x field progress r8 · 开工口径", () => {
  it("真实 measureAll 的全 pending 树：done=0 且 active=0 → computeHonestProgress 判尚未启动、fraction=null", () => {
    const measure = measureAll([
      { id: "todo-a", title: "待办 A", status: "pending" },
      { id: "todo-b", title: "待办 B", status: "pending" },
    ]).get(null)!;
    expect(measure.status).toBe("pending");
    expect(measure.parts.done.leaves).toBe(0);
    expect(measure.parts.active.leaves).toBe(0);
    expect(measure.parts.pending.leaves).toBe(2);
    expect(measure.totalLeaves).toBe(2);

    const progress = computeHonestProgress([{ metrics: measure }]);
    expect(progress).toEqual({
      state: "not_started",
      label: "— 尚未启动",
      fraction: null,
      totalLeaves: 2,
      doneLeaves: 0,
      activeLeaves: 0,
      blockedLeaves: 0,
    });
  });

  it("两条等权线一完成一全 pending：主值只算完成线（startedFraction=1），未启动 1 条", () => {
    const done = measureAll([{ id: "done-leaf", title: "已完成项", status: "done" }]).get(null)!;
    const pending = measureAll([{ id: "pending-leaf", title: "待办项", status: "pending" }]).get(null)!;
    const doneProgress = computeHonestProgress([{ metrics: done }]);
    const pendingProgress = computeHonestProgress([{ metrics: pending }]);
    expect(doneProgress.state).toBe("done");
    expect(doneProgress.fraction).toBe(1);
    expect(pendingProgress.state).toBe("not_started");
    expect(pendingProgress.fraction).toBeNull();

    const result = computeWeightedStreamProgress(
      [
        { status: "active", progressWeight: 1, progress: doneProgress },
        { status: "active", progressWeight: 1, progress: pendingProgress },
      ],
      [],
    );
    expect(result.startedFraction).toBe(1);
    expect(result.unstartedCount).toBe(1);
    expect(result.doneLeaves).toBe(1);
    expect(result.totalLeaves).toBe(2);
    expect(result.state).not.toBe("done");
  });
});

describe("m6x field progress r8 · 时间线时间同源（真实 SQLite + 真实组件）", () => {
  it("syncTimelineTree 在存储事务内更新项目 updated_at；抽屉同一次 render 展示新进度与新时间", () => {
    const dir = mkdtempSync(join(tmpdir(), "m6x-r8-timeline-time-"));
    let storage: SqliteStorage | null = null;
    try {
      storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
      const engine = new SuperfishEngine(storage);
      const project = storage.createProject({
        key: `r8-timeline-${Date.now()}`,
        name: "时间线时间核验",
        type: "code",
      });
      const doneStream = storage.createStream({
        projectKey: project.key, name: "已完成线", weight: 1, actorId: "owner",
      });
      const pendingStream = storage.createStream({
        projectKey: project.key, name: "全待办线", weight: 1, actorId: "owner",
      });
      expect(doneStream).not.toBeNull();
      expect(pendingStream).not.toBeNull();

      const doneSession = storage.upsertSession({
        host: "dsh", sessionId: "hs-r8-done", status: "active", title: "完成线会话",
      });
      const pendingSession = storage.upsertSession({
        host: "dsh", sessionId: "hs-r8-pending", status: "active", title: "待办线会话",
      });
      expect(storage.claimSessionToProject(doneSession.sessionUid, project.projectId, doneStream!.streamId)).not.toBeNull();
      expect(storage.claimSessionToProject(pendingSession.sessionUid, project.projectId, pendingStream!.streamId)).not.toBeNull();

      // 临时库里把项目时间回拨，模拟“时间线已更新但项目时间仍旧”的旧缺陷。
      const staleIso = "2026-12-01T00:00:00.000Z";
      storage.controlDb.prepare("UPDATE sf_projects SET updated_at = ? WHERE project_id = ?").run(staleIso, project.projectId);
      const before = storage.getProjectDetail(project.key)!.project;
      expect(before.updatedAt).toBe(staleIso);

      const syncedDone = engine.syncTimelineTree({
        dshSessionId: "hs-r8-done",
        dshTreeId: "tree-r8-done",
        treeTitle: "已完成树",
        treeUpdatedAt: "2026-11-01T00:00:00.000Z",
        tasks: [{ id: "r8-done-leaf", title: "已完成项", status: "done" }],
      });
      expect(syncedDone.ok).toBe(true);
      const syncedPending = engine.syncTimelineTree({
        dshSessionId: "hs-r8-pending",
        dshTreeId: "tree-r8-pending",
        treeTitle: "全待办树",
        treeUpdatedAt: "2026-11-02T00:00:00.000Z",
        tasks: [{ id: "r8-pending-leaf", title: "待办项", status: "pending" }],
      });
      expect(syncedPending.ok).toBe(true);

      const detail = storage.getProjectDetail(project.key)!;
      const updatedAt = detail.project.updatedAt;
      expect(updatedAt).not.toBe(staleIso);
      expect(updatedAt > staleIso).toBe(true);
      expect(detail.project.progress.startedFraction).toBe(1);
      expect(detail.project.progress.unstartedCount).toBe(1);
      expect(detail.streams.find((stream) => stream.streamId === doneStream!.streamId)!.progress.state).toBe("done");
      expect(detail.streams.find((stream) => stream.streamId === pendingStream!.streamId)!.progress).toMatchObject({
        state: "not_started",
        fraction: null,
        totalLeaves: 1,
        doneLeaves: 0,
        activeLeaves: 0,
      });

      const fieldProject = mergeProjects(
        [{
          id: detail.project.projectId,
          key: detail.project.key,
          name: detail.project.name,
          description: "",
          archived: false,
          updatedAt,
          sessionCount: 2,
          outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 },
        }],
        [detail.project as any],
      )[0]!;
      expect(fieldProject.updatedAt).toBe(updatedAt);

      render(createElement(FieldReviewLens, lensProps(fieldProject)));
      expect(screen.getByTestId("field-progress-pct").textContent).toContain("已启动工作线加权 100%");
      fireEvent.click(document.getElementById("field-progress-strip")!);
      expect(screen.getByTestId("field-progress-drawer-main").textContent).toBe("已启动工作线加权 100%");
      expect(screen.getByTestId("field-progress-drawer-unstarted").textContent).toBe("未启动 1 条");
      expect(screen.getByTestId("field-progress-updated-at").textContent).toBe(`进度数据更新于 ${formatDateTime(updatedAt)}`);
      expect(screen.getByTestId("field-progress-updated-at").textContent).not.toContain(formatDateTime(staleIso));
    } finally {
      if (storage) storage.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});

describe("m6x field progress r8 · 失败重投指引与真实动作", () => {
  it("失败提示指向真实 redelivery；点击只走 /ask 且不改稿，普通留言语义仍为改稿/追问", async () => {
    const backend = makeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    window.sessionStorage.setItem(LAST_SPACE_KEY, "p-a");
    render(createElement(FieldSpacePage));
    await screen.findByRole("heading", { level: 2, name: "晨光短片主视觉" });

    fireEvent.click(document.getElementById("field-open-commission")!);
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("成果名称"), { target: { value: "重投验收成果" } });
    fireEvent.change(within(dialog).getByLabelText("交付要求与验收约定"), { target: { value: "确认原需求能真实重投" } });
    const targetBox = (within(dialog).getAllByRole("checkbox") as HTMLInputElement[]).find((box) =>
      !box.disabled && (box.closest("label")?.textContent ?? "").includes("画面组"))!;
    fireEvent.click(targetBox);
    fireEvent.click(within(dialog).getByRole("button", { name: "创建需求" }));
    const receipt = await within(dialog).findByTestId("commission-receipt");
    expect(receipt.getAttribute("data-kind")).toBe("unconfirmed");
    fireEvent.click(within(dialog).getByRole("button", { name: "完成" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await waitFor(() => expect(feedbackEl()?.getAttribute("data-tone")).toBe("warn"));
    const warning = feedbackEl()?.textContent ?? "";
    expect(warning).toContain("重新投递原需求");
    expect(warning).toContain("「给伙伴留言」只用于改稿或追问");
    expect(warning).not.toContain("给伙伴留言」重新投递");
    const createCalls = () => backend.callsTo("POST", "/superfish/api/n1/projects/p-a/outcomes");
    const askCalls = () => backend.calls.filter((call) =>
      call.method === "POST" && call.path.includes("/superfish/api/n1/outcomes/") && call.path.endsWith("/ask"));
    expect(createCalls()).toHaveLength(1);

    await waitFor(() => expect(document.getElementById("field-redeliver-outcome")).toBeTruthy());
    backend.flags.askMode = "running";
    fireEvent.click(document.getElementById("field-redeliver-outcome")!);
    await waitFor(() => expect(askCalls()).toHaveLength(1));
    const redeliveryBody = askCalls()[0]!.body;
    expect(redeliveryBody.targetSessionUids).toEqual(["s-a-work"]);
    expect(redeliveryBody.isRevision).toBe(false);
    expect(redeliveryBody.intent).toBe("redelivery");
    expect(redeliveryBody.text).toContain("重新投递原需求");
    expect(createCalls()).toHaveLength(1);
    await waitFor(() => expect(screen.queryByTestId("field-redelivery")).toBeNull());

    // 留言仍是普通改稿/追问：不带 redelivery intent，也不被当成重投按钮。
    const noteBox = screen.getByLabelText("修改想法") as HTMLTextAreaElement;
    fireEvent.change(noteBox, { target: { value: "只改稿不重投" } });
    fireEvent.click(screen.getByRole("button", { name: "提交修改想法" }));
    await waitFor(() => expect(askCalls()).toHaveLength(2));
    const noteBody = askCalls()[1]!.body;
    expect(noteBody.isRevision).toBe(true);
    expect(noteBody.intent).toBeUndefined();
    expect(noteBody.text).toBe("只改稿不重投");
    expect(createCalls()).toHaveLength(1);
  });
});
