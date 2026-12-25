// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { IngestService } from "../src/app/onboarding/ingest-runner.ts";
import { OnboardingDraftService } from "../src/app/onboarding/drafts-service.ts";
import { IngestProgressCard } from "../src/client/onboarding/IngestProgressCard.tsx";
import { OnboardingWizard } from "../src/client/onboarding/OnboardingWizard.tsx";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import {
  ensureSelfAndOnboardingSchema, listCreatedProjects, listIngestedDocs, listIngestedMemories,
} from "../src/storage/onboarding-store.ts";

const attribution = { actor: "owner", onBehalfOf: "human:owner", recordedBy: "test", delegationRef: "D-06" };
const runId = "d06";
const note = { id: "n1", title: "预算", sourceFile: "预算.md", sourceExcerpt: "预算清单", tags: [], folder: "家装", selected: true };
const memory = { id: "m1", text: "喜欢浅色", scopeLabel: "仅你可见", selected: true };

function fixture() {
  const db = openSqlite(":memory:");
  const ingest = new IngestService({ db, dataDir: "", autoStart: false });
  const drafts = new OnboardingDraftService({ db });
  onTestFinished(() => { ingest.dispose(); db.close(); });
  ensureSelfAndOnboardingSchema(db);
  db.prepare(`INSERT INTO sf_ingest_runs
    (run_id, directory_name, directory_path, status, created_at, updated_at, notes_json, memory_json)
    VALUES (?, '家装', '', 'ready_for_confirm', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, ?, ?)`)
    .run(runId, JSON.stringify([note]), JSON.stringify([memory]));
  db.prepare(`INSERT INTO sf_ob3_scan_runs (run_id, mode, state, created_at, updated_at)
    VALUES (?, 'synthetic', 'done', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`).run(runId);
  return {
    db, ingest, drafts,
    confirm: (notes: string[], memories: string[]) => ingest.confirm(runId, notes, memories, attribution),
    commit: (selectedDraftIds: string[]) => drafts.commit({ runId, selectedDraftIds, attribution }),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("D-06 · 知识初建确认", () => {
  it("主动空选照常结束，不报错、不写入、不标为失效", () => {
    const { confirm, db, ingest } = fixture();
    const result = confirm([], []);
    expect(result).toMatchObject({ status: "completed", importedDocsCount: 0, importedMemoryCount: 0, rejected: [] });
    expect(result.skippedStaleIds ?? []).toEqual([]);
    expect(ingest.getStatus(runId)).toMatchObject({ status: "completed", stageLabel: "已入书房" });
    expect(listIngestedDocs(db)).toEqual([]);
    expect(listIngestedMemories(db)).toEqual([]);
  });

  it("部分失效仍导入有效的知识和记忆，回读摘要包含实际数量", () => {
    const { confirm, db, ingest } = fixture();
    const result = confirm([note.id, "expired"], [memory.id]);
    expect(result).toMatchObject({ importedDocsCount: 1, importedMemoryCount: 1, rejected: [], skippedStaleIds: ["expired"] });
    expect(listIngestedDocs(db, result.importBatchId).map((d) => d.doc_id)).toEqual([note.id]);
    expect(listIngestedMemories(db, result.importBatchId).map((m) => m.memory_id)).toEqual([memory.id]);
    expect(ingest.getStatus(runId).stageLabel).toMatch(/已导入 1 篇知识与 1 条记忆，另有 1 项已失效.*跳过/);
  });

  it("非空但全失效，按类别匹配并合并去重、稳定排序，不伪装成主动空选", () => {
    const { confirm, ingest, db } = fixture();
    const result = confirm([memory.id, "a", "a"], ["a"]);
    expect(result).toMatchObject({ importedDocsCount: 0, importedMemoryCount: 0, rejected: [], skippedStaleIds: ["a", memory.id] });
    expect(ingest.getStatus(runId).stageLabel).toMatch(/所选 2 项均已失效.*未导入/);
    expect(listIngestedDocs(db)).toEqual([]);
    expect(listIngestedMemories(db)).toEqual([]);
  });

  it("纯有效选择返回空列表，重复勾选只导入一次", () => {
    const { confirm } = fixture();
    expect(confirm([note.id, note.id], [memory.id])).toMatchObject({
      importedDocsCount: 1, importedMemoryCount: 1, skippedStaleIds: [], rejected: [],
    });
  });

  it("命中内容限制的有效项仍归入 rejected，不能因导入为零误判为全失效", () => {
    const { db, confirm, ingest } = fixture();
    db.prepare("UPDATE sf_ingest_runs SET memory_json = ? WHERE run_id = ?")
      .run(JSON.stringify([{ ...memory, text: "长".repeat(1001) }]), runId);
    const result = confirm(["expired"], [memory.id]);
    expect(result.rejected).toEqual([{ id: memory.id, reason: expect.stringContaining("过长") }]);
    expect(result.skippedStaleIds).toEqual(["expired"]);
    expect(ingest.getStatus(runId).stageLabel).toContain("另有 1 项已失效");
  });
});

describe("D-06 · 冷启动项目创建", () => {
  it("混选只创建有效项目，失效草案单独列出，不打乱勾选顺序", () => {
    const { db, drafts, commit } = fixture();
    const [a, b] = drafts.generateDrafts({ runId }).drafts;
    const result = commit([b!.draftId, "expired", a!.draftId, "expired"]);
    expect(result.createdProjects.map((p) => p.title)).toEqual([b!.name, a!.name]);
    expect(listCreatedProjects(db, result.batchId).map((p) => p.draftId)).toEqual([b!.draftId, a!.draftId]);
    expect(result.skippedStaleIds).toEqual(["expired"]);
    expect(result.message).toMatch(/另有 1 项已失效.*跳过/);
  });

  it("有效草案保留原成功文案", () => {
    const { drafts, commit } = fixture();
    const result = commit([drafts.generateDrafts({ runId }).drafts[0]!.draftId]);
    expect(result.message).toBe("已经为你建好啦！");
    expect(result.skippedStaleIds ?? []).toEqual([]);
  });

  it.each([
    { ids: [], code: "NO_DRAFT_SELECTED", status: 400 },
    { ids: ["old-a", "old-b"], code: "DRAFT_NOT_FOUND", status: 404 },
  ])("$code 仍返回 $status 且不创建批次", ({ ids, code, status }) => {
    const { db, drafts, commit } = fixture();
    drafts.generateDrafts({ runId });
    expect(() => commit(ids)).toThrowError(expect.objectContaining({ code, status }));
    expect(db.prepare("SELECT count(*) AS n FROM sf_ob3_commit_batches").get()?.n).toBe(0);
    expect(listCreatedProjects(db)).toEqual([]);
  });
});

function mockApi(result: object) {
  vi.stubGlobal("fetch", async (url: string) => {
    const data = url.includes("/ingest/runs/status?")
      ? { runId, status: "ready_for_confirm", notesPreview: [note], memoryPreview: [memory] }
      : result;
    return { ok: true, status: 200, json: async () => ({ ok: true, data, error: null }) };
  });
}

async function ingestBox(result: object) {
  mockApi(result);
  render(createElement(IngestProgressCard, { runId }));
  fireEvent.click(await screen.findByTestId("ingest-open-preview-btn"));
  fireEvent.click(await screen.findByTestId("confirm-ingest-btn"));
  return screen.findByTestId("ingest-completed-box");
}

async function projectBox(stale: string[] | undefined) {
  const initialDrafts = ["a", "b"].map((draftId) => ({
    draftId, name: draftId, selected: true, goalText: "完成样例", worklines: [], recommendedBots: [], sessions: [],
  }));
  mockApi({
    batchId: "batch", createdProjects: [{ projectKey: "p", title: "a" }], skippedStaleIds: stale,
    message: stale?.length ? "已创建 1 个项目，另有 1 项已失效，已跳过。" : "已经为你建好啦！",
  });
  render(createElement(OnboardingWizard, { initialStep: 3, initialRunId: runId, initialDrafts }));
  fireEvent.click(screen.getByTestId("open-commit-confirm"));
  fireEvent.click(await screen.findByTestId("confirm-commit-submit"));
  return screen.findByTestId("onboarding-step-4");
}

function expectNotice(box: HTMLElement, pattern: RegExp) {
  const notice = within(box).getByText(pattern);
  expect(parseFloat(getComputedStyle(notice).fontSize)).toBeGreaterThanOrEqual(15);
  expect(box.textContent?.match(/已失效/g)).toHaveLength(1);
}

describe("D-06 · 两处确认结果", () => {
  it("知识初建只渲染一次有数量的跳过提示，不覆盖实际导入数", async () => {
    const box = await ingestBox({ importedDocsCount: 1, importedMemoryCount: 0, skippedStaleIds: [memory.id] });
    expect(box.textContent).toContain("1 篇知识已入书房");
    expectNotice(box, /另有 1 项.*已失效.*跳过.*未导入/);
  });

  it("所选全部失效时明确没有导入", async () => {
    const box = await ingestBox({ importedDocsCount: 0, importedMemoryCount: 0, rejected: [], skippedStaleIds: [note.id, memory.id] });
    expectNotice(box, /所选 2 项均已失效.*未导入/);
  });

  it("有效项被拒时不误称全部失效", async () => {
    const box = await ingestBox({ importedDocsCount: 0, importedMemoryCount: 0, rejected: [{ id: note.id }], skippedStaleIds: [memory.id] });
    expectNotice(box, /另有 1 项.*已失效.*跳过/);
  });

  it("确认前已发出的状态查询迟到，不覆盖已完成结果和失效提示", async () => {
    const pending = Promise.withResolvers<void>();
    let polls = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      const isPoll = url.includes("/ingest/runs/status?");
      if (isPoll && ++polls > 1) await pending.promise;
      const data = isPoll
        ? { runId, status: "ready_for_confirm", stageLabel: "预览已就绪", notesPreview: [note], memoryPreview: [memory] }
        : { importedDocsCount: 1, importedMemoryCount: 0, skippedStaleIds: [memory.id] };
      return { ok: true, json: async () => ({ ok: true, data }) };
    });
    render(createElement(IngestProgressCard, { runId, initialPollMs: 100 }));
    fireEvent.click(await screen.findByTestId("ingest-open-preview-btn"));
    await waitFor(() => expect(polls).toBe(2));
    fireEvent.click(screen.getByTestId("confirm-ingest-btn"));
    await screen.findByTestId("ingest-skipped-stale");
    await act(async () => { pending.resolve(); });
    expect(screen.getByTestId("ingest-skipped-stale").textContent).toContain("另有 1 项已失效");
    expect(screen.getByTestId("ingest-stage-label").textContent).not.toContain("预览已就绪");
  });

  it("冷启动仅列出实际创建的项目，跳过提示与服务端消息不重复", async () => {
    const box = await projectBox(["b"]);
    expect(within(box).getByTestId("commit-success-heading").textContent).toBe("已创建 1 个项目");
    expect(within(box).getAllByRole("link")).toHaveLength(1);
    expectNotice(box, /另有 1 个项目草案已失效.*跳过.*未创建/);
  });

  it.each([{ stale: undefined }, { stale: [] }])("字段缺省或空数组（$stale）不渲染失效提示", async ({ stale }) => {
    const box = await ingestBox({ importedDocsCount: 1, importedMemoryCount: 1, skippedStaleIds: stale });
    expect(within(box).queryByTestId("ingest-skipped-stale")).toBeNull();
    expect(within(box).queryByText(/失效/)).toBeNull();
    const projects = await projectBox(stale);
    expect(within(projects).queryByTestId("commit-skipped-stale")).toBeNull();
    expect(within(projects).queryByText(/失效/)).toBeNull();
  });
});
