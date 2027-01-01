// @vitest-environment jsdom
/**
 * Live data tests for「记忆」lens, admission proposals, AI visibility, edit-as-new-version,
 * deep links / seq dedupe and the host leave-guard registration.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryWorkspace } from "../src/client/components/memory/MemoryWorkspace.tsx";
import { createEmptyServer, createFixtureServer, type MockApiServer } from "./soul-s3-mock-api.ts";

const MEM_DIR = join(process.cwd(), "src", "client", "components", "memory");

function byId(root: ParentNode, testId: string): HTMLElement {
  const el = root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`testid not found: ${testId}`);
  return el;
}
function maybeById(root: ParentNode, testId: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}
function clickById(root: ParentNode, testId: string): void {
  fireEvent.click(byId(root, testId));
}
function clickLensTab(root: ParentNode, label: string): void {
  const wrap = byId(root, "memory-lens-tabs");
  const tab = Array.from(wrap.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!tab) throw new Error(`lens tab not found: ${label}`);
  fireEvent.click(tab);
}
function clickTabInRoot(root: ParentNode, containerTestId: string, label: string): void {
  const wrap = byId(root, containerTestId);
  const tab = Array.from(wrap.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!tab) throw new Error(`tab not found: ${label}`);
  fireEvent.click(tab);
}
async function wf<T>(fn: () => T | Promise<T>, timeout = 4000): Promise<T> {
  return waitFor(fn, { timeout });
}

let server: MockApiServer | null = null;

afterEach(() => {
  cleanup();
  if (server) server.uninstall();
  server = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("soul-s3 memory live data", () => {
  it("production memory sources contain zero data.ts imports / INITIAL_ seed references", () => {
    expect(existsSync(join(MEM_DIR, "data.ts"))).toBe(false);
    const files = readdirSync(MEM_DIR).filter((f) => /\.(ts|tsx)$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(14);
    for (const file of files) {
      const text = readFileSync(join(MEM_DIR, file), "utf8");
      expect(text, `${file} imports data.ts`).not.toMatch(/from\s+["']\.\/data(?:\.ts)?["']/);
      expect(text, `${file} references INITIAL_`).not.toContain("INITIAL_");
    }
  });

  it("empty backend: renders honest empty state and NEVER shows sandbox seed memory titles", async () => {
    server = createEmptyServer().install();
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-empty-state")).toBeTruthy());
    await wf(() => expect(byId(root, "proposal-empty")).toBeTruthy());
    expect(byId(root, "memory-count-badge").textContent).toBe("0");
    expect(byId(root, "proposal-pending-count").textContent).toBe("0");
    for (const fake of [
      "封面的冷暖落点",
      "清晨画面的留白上限与底色",
      "把抽象形容落成具体色名",
      "窗口再开大一点时的构图顺序",
      "发布前先跑一次检查",
    ]) {
      expect(screen.queryByText(fake)).toBeNull();
    }
    expect(maybeById(root, "memory-exhibit")).toBeNull();
    expect(container.textContent).not.toContain("本页为本地原型预览");
    expect(server.requestsOf("GET", "/memories").length).toBeGreaterThanOrEqual(1);
    expect(server.requestsOf("GET", "/evolution/inbox").length).toBeGreaterThanOrEqual(1);
  });

  it("loads memories from /memories, renders dynamic kind chips and filters by real kind labels", async () => {
    server = createFixtureServer().install();
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-exhibit-title").textContent).toBe("封面的冷暖落点"));
    expect(byId(root, "memory-count-badge").textContent).toBe("3");
    expect(byId(root, "lens-summary").textContent).toContain("共 3 条记忆");
    // category chips come from real kinds
    expect(byId(root, "memory-cat-all").textContent).toContain("全部");
    expect(byId(root, "memory-cat-preference").textContent).toContain("个人偏好");
    expect(byId(root, "memory-cat-procedure").textContent).toContain("标准流程");
    expect(byId(root, "memory-cat-lesson").textContent).toContain("实战教训");
    // no sandbox archive button / archived toggle
    expect(maybeById(root, "memory-archive-btn")).toBeNull();
    expect(maybeById(root, "memory-archived-toggle")).toBeNull();

    clickById(root, "memory-cat-procedure");
    expect(maybeById(root, "memory-tag-m1")).toBeNull();
    expect(maybeById(root, "memory-tag-m2")).not.toBeNull();
    clickById(root, "memory-cat-all");
    fireEvent.change(byId(root, "memory-search-input"), { target: { value: "发布" } });
    expect(maybeById(root, "memory-tag-m3")).not.toBeNull();
    expect(maybeById(root, "memory-tag-m1")).toBeNull();
    fireEvent.change(byId(root, "memory-search-input"), { target: { value: "完全不存在XYZ" } });
    expect(byId(root, "memory-cluster-empty").textContent).toContain("没有符合当前筛选的记忆");
    clickById(root, "memory-clear-filter");
    expect((byId(root, "memory-search-input") as HTMLInputElement).value).toBe("");
  });

  it("AI visibility switch sends PATCH and rolls back with role=alert on failure", async () => {
    server = createFixtureServer().install();
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-exhibit-title").textContent).toBe("封面的冷暖落点"));
    const sw = container.querySelector<HTMLButtonElement>('#memory-ai-switch[role="switch"]')!;
    expect(sw.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(sw);
    await wf(() => expect(server!.requestsOf("PATCH", "/memories/m1/visibility").length).toBe(1));
    const req = server.requestsOf("PATCH", "/memories/m1/visibility")[0]!;
    expect(req.body).toEqual({ aiVisible: false });
    await wf(() => expect(sw.getAttribute("aria-checked")).toBe("false"));
    expect(sw.textContent).toContain("对 AI 隐藏");
    await wf(() => expect(byId(root, "workspace-status").textContent).toContain("已设为对 AI 隐藏"));
    expect(byId(root, "stat-ai-hidden").textContent).toBe("2");

    server.failNext("PATCH", "/memories/m1/visibility", 500, "MEMORY_VISIBILITY_FAILED", "存储写入失败");
    fireEvent.click(sw);
    await wf(() => expect(byId(root, "memory-action-error").textContent).toContain("存储写入失败"));
    expect(byId(root, "memory-action-error").getAttribute("role")).toBe("alert");
    await wf(() => expect(sw.getAttribute("aria-checked")).toBe("false"));
    expect(sw.textContent).toContain("对 AI 隐藏");
    // server state was not flipped by failed PATCH
    expect(server.memories.find((m) => m.entryId === "m1")!.aiVisible).toBe(false);
  });

  it("edits memory via POST /memories + supersedesEntryId, selects new entryId and keeps draft on failure", async () => {
    server = createFixtureServer().install();
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-exhibit-title").textContent).toBe("封面的冷暖落点"));
    clickById(root, "memory-edit-btn");
    const ta = byId(root, "memory-edit-textarea") as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: "改后的封面配色正文：雾蓝偏青灰，暖色只点三处。" } });
    clickById(root, "memory-edit-save");

    await wf(() => expect(server!.requestsOf("POST", "/memories").length).toBe(1));
    const post = server.requestsOf("POST", "/memories")[0]!;
    expect(post.body).toMatchObject({
      scopeKind: "project",
      scopeId: "proj-1",
      kind: "preference",
      title: "封面的冷暖落点",
      body: "改后的封面配色正文：雾蓝偏青灰，暖色只点三处。",
      tags: ["配色", "封面", "海光"],
      sourceRefs: [{ kind: "corpus_segment", id: "101" }],
      supersedesEntryId: "m1",
    });
    await wf(() => {
      const id = byId(root, "memory-exhibit").getAttribute("data-memory-id") ?? "";
      expect(id).toMatch(/^m-new-/);
    });
    const newId = byId(root, "memory-exhibit").getAttribute("data-memory-id")!;
    expect(byId(root, "memory-exhibit-body").textContent).toBe("改后的封面配色正文：雾蓝偏青灰，暖色只点三处。");
    expect(byId(root, "workspace-status").textContent).toContain("已保存为新版本（旧版本可追溯）");
    expect(maybeById(root, "memory-edit-textarea")).toBeNull();
    expect(server.memories.find((m) => m.entryId === "m1")!.status).toBe("superseded");
    expect(maybeById(root, "memory-tag-m1")).toBeNull();
    expect(maybeById(root, "memory-tag-" + newId)).not.toBeNull();
    expect(byId(root, "memory-count-badge").textContent).toBe("3");

    // Failure: stay in edit mode, keep typed text, show alert, do not add a new version.
    server.failNext("POST", "/memories", 400, "INVALID_MEMORY_BODY", "正文不合规");
    clickById(root, "memory-edit-btn");
    const ta2 = byId(root, "memory-edit-textarea") as HTMLTextAreaElement;
    fireEvent.change(ta2, { target: { value: "这次保存会失败，但草稿必须保留。" } });
    clickById(root, "memory-edit-save");
    await wf(() => expect(byId(root, "memory-edit-error").textContent).toContain("正文不合规"));
    expect(byId(root, "memory-edit-error").getAttribute("role")).toBe("alert");
    expect(byId(root, "memory-edit-textarea")).toBe(ta2);
    expect(ta2.value).toBe("这次保存会失败，但草稿必须保留。");
    expect(maybeById(root, "memory-exhibit-body")).toBeNull();
    expect(server.requestsOf("POST", "/memories").length).toBe(2);
    expect(server.activeMemories().length).toBe(3);
  });

  it("proposal 收进记忆: POST adopt, refreshes memories+inbox and selects real publishedEntryId", async () => {
    server = createFixtureServer().install();
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "proposal-card-prop-1")).toBeTruthy());
    expect(byId(root, "proposal-pending-count").textContent).toBe("3");
    // /evolution/inbox only contains mem_admissions; a linked-function provenance is still a
    // real memory proposal and must be shown (never filtered out).
    expect(byId(root, "proposal-card-prop-fn").textContent).toContain("关联职能的发布检查提案");
    expect(byId(root, "proposal-card-prop-fn").getAttribute("data-status")).toBe("pending");
    expect(byId(root, "proposal-card-prop-3").getAttribute("data-status")).toBe("deferred");
    expect(byId(root, "proposal-card-prop-3").textContent).toContain("已搁置");

    const inboxBefore = server.requestsOf("GET", "/evolution/inbox").length;
    const memBefore = server.requestsOf("GET", "/memories").length;
    clickById(root, "proposal-accept-prop-1");
    await wf(() => expect(server!.requestsOf("POST", "/evolution/proposals/prop-1/adopt").length).toBe(1));
    const adopt = server.requestsOf("POST", "/evolution/proposals/prop-1/adopt")[0]!;
    expect(adopt.body).toEqual({ note: "direct_adopt" });
    // Accepted cards leave the pending queue (never re-pinned to the top); the next card moves up.
    await wf(() => expect(maybeById(root, "proposal-card-prop-1")).toBeNull());
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-1"));
    expect(maybeById(root, "proposal-accepted-badge-prop-1")).toBeNull();
    expect(maybeById(root, "proposal-view-memory-prop-1")).toBeNull();
    expect(byId(root, "memory-exhibit-title").textContent).toBe("清晨画面的留白上限与底色");
    expect(byId(root, "memory-count-badge").textContent).toBe("4");
    expect(byId(root, "proposal-pending-count").textContent).toBe("2");
    expect(byId(root, "lens-summary").textContent).toContain("共 4 条记忆");
    expect(maybeById(root, "memory-tag-m-adopted-prop-1")).not.toBeNull();
    expect(server.requestsOf("GET", "/memories").length).toBeGreaterThan(memBefore);
    expect(server.requestsOf("GET", "/evolution/inbox").length).toBeGreaterThan(inboxBefore);
    expect(byId(root, "workspace-status").textContent).toContain("已收进记忆");

    // The accepted memory stays reachable through the footer receipt instead of a pinned card.
    clickById(root, "status-view-accepted");
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-1"));
  });

  it("proposal 改一句再收 sends edited title/body to adopt and reflects edited text", async () => {
    server = createFixtureServer().install();
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "proposal-card-prop-2")).toBeTruthy());

    clickById(root, "proposal-edit-prop-2");
    const titleInput = byId(root, "proposal-edit-title-prop-2") as HTMLInputElement;
    const bodyInput = byId(root, "proposal-edit-textarea-prop-2") as HTMLTextAreaElement;
    expect(titleInput.value).toBe("窗口再开大一点时的构图顺序");
    expect(bodyInput.value).toBe("先定窗框位置，再安排灯光与人物剪影。");
    fireEvent.change(titleInput, { target: { value: "改后的窗口构图顺序" } });
    fireEvent.change(bodyInput, { target: { value: "先定背景，再排灯光和剪影。" } });
    clickById(root, "proposal-save-edit-prop-2");

    await wf(() => expect(server!.requestsOf("POST", "/evolution/proposals/prop-2/adopt").length).toBe(1));
    expect(server.requestsOf("POST", "/evolution/proposals/prop-2/adopt")[0]!.body).toEqual({
      title: "改后的窗口构图顺序",
      body: "先定背景，再排灯光和剪影。",
      note: "inline_edit_adopt",
    });
    await wf(() => expect(maybeById(root, "proposal-card-prop-2")).toBeNull());
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-2"));
    expect(byId(root, "memory-exhibit-title").textContent).toBe("改后的窗口构图顺序");
    expect(byId(root, "memory-exhibit-body").textContent).toBe("先定背景，再排灯光和剪影。");
    expect(maybeById(root, "proposal-accepted-badge-prop-2")).toBeNull();
    expect(byId(root, "proposal-pending-count").textContent).toBe("2");
    expect(byId(root, "workspace-status").textContent).toContain("按你改过的文字收进记忆");
  });

  it("proposal failures (400/500) keep pending state, never add a memory, and show role=alert", async () => {
    server = createFixtureServer().install();
    server.failNext("POST", "/evolution/proposals/prop-1/adopt", 400, "PROPOSAL_NOT_READY", "提案尚未就绪，请先运行预检");
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "proposal-card-prop-1")).toBeTruthy());
    const memPostsBefore = server.requestsOf("POST", "/memories").length;

    clickById(root, "proposal-accept-prop-1");
    await wf(() => expect(byId(root, "memory-action-error").textContent).toContain("提案尚未就绪"));
    expect(byId(root, "memory-action-error").getAttribute("role")).toBe("alert");
    expect(byId(root, "proposal-card-prop-1").getAttribute("data-status")).toBe("pending");
    expect(maybeById(root, "proposal-accepted-badge-prop-1")).toBeNull();
    expect(byId(root, "memory-count-badge").textContent).toBe("3");
    expect(byId(root, "proposal-pending-count").textContent).toBe("3");
    expect(maybeById(root, "memory-tag-m-adopted-prop-1")).toBeNull();
    expect(server.requestsOf("POST", "/memories").length).toBe(memPostsBefore);

    // defer failure keeps pending
    server.failNext("POST", "/evolution/proposals/prop-2/snooze", 500, "PROPOSAL_SNOOZE_FAILED", "暂缓失败");
    clickById(root, "proposal-defer-prop-2");
    await wf(() => expect(byId(root, "memory-action-error").textContent).toContain("暂缓失败"));
    expect(byId(root, "proposal-card-prop-2").getAttribute("data-status")).toBe("pending");
    expect(byId(root, "proposal-pending-count").textContent).toBe("3");

    // dismiss alert
    clickById(root, "memory-action-error-dismiss");
    expect(maybeById(root, "memory-action-error")).toBeNull();
  });

  it("proposal defer → restore via preflight; evidence loads real provenance excerpts on demand", async () => {
    server = createFixtureServer().install();
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "proposal-card-prop-1")).toBeTruthy());

    // evidence is NOT fetched until expanded
    expect(server.requestsOf("GET", "/provenance/admission/prop-1").length).toBe(0);
    clickById(root, "proposal-evidence-btn-prop-1");
    await wf(() => expect(byId(root, "proposal-evidence-list-prop-1").querySelectorAll("li").length).toBe(3));
    expect(server.requestsOf("GET", "/provenance/admission/prop-1").length).toBe(1);
    expect(byId(root, "proposal-evidence-list-prop-1").textContent).toContain("窗户再开大一点");
    await wf(() => expect(byId(root, "proposal-evidence-btn-prop-1").textContent).toContain("依据原话 3 段"));
    clickById(root, "proposal-evidence-btn-prop-1");
    expect(maybeById(root, "proposal-evidence-list-prop-1")).toBeNull();

    clickById(root, "proposal-defer-prop-2");
    await wf(() => expect(server!.requestsOf("POST", "/evolution/proposals/prop-2/snooze").length).toBe(1));
    expect(server.requestsOf("POST", "/evolution/proposals/prop-2/snooze")[0]!.body).toEqual({ reason: "先放一放，稍后处理" });
    await wf(() => expect(byId(root, "proposal-card-prop-2").getAttribute("data-status")).toBe("deferred"));
    expect(byId(root, "proposal-card-prop-2").textContent).toContain("已搁置，可在稍后处理");
    expect(byId(root, "proposal-pending-count").textContent).toBe("2");

    clickById(root, "proposal-undo-prop-2");
    await wf(() => expect(server!.requestsOf("POST", "/evolution/proposals/prop-2/preflight").length).toBe(1));
    expect(server.requestsOf("POST", "/evolution/proposals/prop-2/preflight")[0]!.body).toEqual({});
    await wf(() => expect(byId(root, "proposal-card-prop-2").getAttribute("data-status")).toBe("pending"));
    expect(maybeById(root, "proposal-accept-prop-2")).not.toBeNull();
    expect(byId(root, "proposal-pending-count").textContent).toBe("3");
  });

  it("memory context side panel lazy-loads real provenance (quote + 2 before + 2 after) and opens source session", async () => {
    server = createFixtureServer().install();
    const openSession = vi.fn();
    const { container } = render(<MemoryWorkspace openSession={openSession} />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-exhibit-title").textContent).toBe("封面的冷暖落点"));
    expect(byId(root, "memory-exhibit-quote-hint").textContent).toContain("查看上下文");

    clickById(root, "memory-open-context");
    await wf(() => expect(server!.requestsOf("GET", "/provenance/memory/m1").length).toBe(1));
    await wf(() => expect(byId(container, "memory-context-timeline").querySelectorAll(".mem-timeline-item").length).toBe(5));
    expect(byId(container, "memory-context-timeline").textContent).toContain("窗户再开大一点，我想看见清晨的光落在海面上。");
    expect(byId(container, "memory-context-timeline").textContent).toContain("封面现在有点闷。");
    expect(container.textContent).toContain("来源会话：海光诗集·封面讨论");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    // the exhibit quote now shows the real source excerpt
    await wf(() => expect(byId(root, "memory-exhibit-quote").textContent).toContain("窗户再开大一点"));
    clickById(root, "memory-open-session");
    expect(openSession).toHaveBeenCalledWith("sess-1");
  });

  it("deep link navTarget: seq dedupe, manual selection is not snapped back, query and corpus lens supported", async () => {
    server = createFixtureServer().install();
    const handled: number[] = [];
    const onHandled = (seq: number) => handled.push(seq);
    const { container, rerender } = render(
      <MemoryWorkspace navTarget={{ lens: "memory", entryId: "m2", seq: 1 }} onNavTargetHandled={onHandled} />,
    );
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m2"));
    expect(handled).toEqual([1]);

    // manual selection then same seq rerender must NOT jump back
    clickById(root, "memory-tag-m1");
    expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m1");
    rerender(
      <MemoryWorkspace navTarget={{ lens: "memory", entryId: "m2", seq: 1 }} onNavTargetHandled={onHandled} />,
    );
    expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m1");
    expect(handled).toEqual([1]);

    // new seq → new jump
    rerender(
      <MemoryWorkspace navTarget={{ lens: "memory", entryId: "m3", seq: 2 }} onNavTargetHandled={onHandled} />,
    );
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m3"));
    expect(handled).toEqual([1, 2]);

    // memory query deep link filters the cluster
    rerender(
      <MemoryWorkspace navTarget={{ lens: "memory", query: "发布", seq: 3 }} onNavTargetHandled={onHandled} />,
    );
    await wf(() => expect((byId(root, "memory-search-input") as HTMLInputElement).value).toBe("发布"));
    expect(maybeById(root, "memory-tag-m3")).not.toBeNull();
    expect(maybeById(root, "memory-tag-m1")).toBeNull();

    // knowledge query deep link
    rerender(
      <MemoryWorkspace navTarget={{ lens: "knowledge", query: "手记", seq: 4 }} onNavTargetHandled={onHandled} />,
    );
    await wf(() => expect(root.getAttribute("data-lens")).toBe("knowledge"));
    await wf(() => expect(byId(root, "kb-doc-search")).toHaveProperty("value", "手记"));
    await wf(() => expect(maybeById(root, "kb-doc-doc-tiaose")).not.toBeNull());
    expect(maybeById(root, "kb-doc-doc-fengye")).toBeNull();
    expect(byId(root, "kb-doc-doc-tiaose").getAttribute("data-active")).toBe("true");

    // knowledge doc deep link opens doc + version side panel + highlights line
    rerender(
      <MemoryWorkspace
        navTarget={{ lens: "knowledge", docId: "doc-fengye", version: 1, line: 1, seq: 5 }}
        onNavTargetHandled={onHandled}
      />,
    );
    await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("扉页装帧规范"));
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("扉页留白要干净。"));
    await wf(() => expect(maybeById(root, "kb-version-preview-1")).not.toBeNull());
    await wf(() => expect(byId(root, "kb-version-preview-1").textContent).toContain("初版扉页规范。"));
    await wf(() => expect(byId(root, "kb-version-item-2").getAttribute("data-current")).toBe("true"));
    expect(byId(root, "kb-version-item-1").getAttribute("data-current")).toBe("false");
    expect(handled).toEqual([1, 2, 3, 4, 5]);

    // corpus query deep link
    rerender(
      <MemoryWorkspace navTarget={{ lens: "corpus", query: "海雾", seq: 6 }} onNavTargetHandled={onHandled} />,
    );
    await wf(() => expect(root.getAttribute("data-lens")).toBe("corpus"));
    await wf(() => expect((byId(root, "corpus-search-input") as HTMLInputElement).value).toBe("海雾"));
    await wf(() => expect(maybeById(root, "corpus-segment-list")).not.toBeNull());
    await wf(() =>
      expect(server!.requestsOf("GET", "/n1/knowledge/corpus/search").some((r) => r.query.q === "海雾")).toBe(true),
    );
    expect(handled).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("registerLeaveGuard intercepts host leave; save failure keeps guard open, success proceeds", async () => {
    server = createFixtureServer().install();
    let guard: ((proceed: () => void, reason?: string) => void) | null = null;
    const register = (g: (proceed: () => void, reason?: string) => void) => {
      guard = g;
      return () => {
        guard = null;
      };
    };
    const { container } = render(<MemoryWorkspace registerLeaveGuard={register} />);
    const root = byId(container, "memory-workspace");
    clickLensTab(root, "知识库");
    await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("调色手记"));
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("海雾蓝要偏青灰半度。"));
    const modeTabs = byId(root, "kb-mode-tabs");
    fireEvent.click(Array.from(modeTabs.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((b) => b.textContent === "编辑")!);
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "还没保存的新正文，用来测试离开守卫。" } });
    expect(byId(root, "kb-save-status").getAttribute("data-dirty")).toBe("true");

    const proceeded = vi.fn();
    act(() => {
      guard!(() => proceeded(), "离开前请先保存");
    });
    const dialog = document.querySelector<HTMLElement>('[data-testid="kb-leave-guard"]')!;
    expect(dialog).not.toBeNull();
    expect(proceeded).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[data-testid="kb-leave-guard"]').length).toBe(1);
    // continue keeps draft
    fireEvent.click(byId(document, "kb-leave-guard-continue"));
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).toBeNull());
    expect(proceeded).not.toHaveBeenCalled();
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toContain("还没保存的新正文");

    // save failure keeps guard open + error + draft, does not proceed
    server.failNext("PUT", "/n1/knowledge/items/", 500, "VAULT_EDIT_FAILED", "磁盘忙，暂时写不进去");
    act(() => {
      guard!(() => proceeded(), "离开前请先保存");
    });
    fireEvent.click(byId(document, "kb-leave-guard-save"));
    await wf(() => expect(byId(document, "kb-leave-guard-error").textContent).toContain("磁盘忙"));
    expect(proceeded).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull();
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toContain("还没保存的新正文");
    expect(byId(root, "kb-save-status").textContent).not.toBe("已保存");

    // retry save succeeds → proceeds
    fireEvent.click(byId(document, "kb-leave-guard-save"));
    await wf(() => expect(proceeded).toHaveBeenCalledTimes(1));
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).toBeNull());
    expect(byId(root, "kb-save-status").textContent).toBe("已保存");
  });

  it("navTarget arriving while knowledge draft is dirty is guarded; discard proceeds to target", async () => {
    server = createFixtureServer().install();
    const handled: number[] = [];
    const { container, rerender } = render(<MemoryWorkspace onNavTargetHandled={(n) => handled.push(n)} />);
    const root = byId(container, "memory-workspace");
    clickLensTab(root, "知识库");
    await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("调色手记"));
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("海雾蓝要偏青灰半度。"));
    const modeTabs = byId(root, "kb-mode-tabs");
    fireEvent.click(Array.from(modeTabs.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((b) => b.textContent === "编辑")!);
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "未保存草稿，深链必须被拦截。" } });

    rerender(<MemoryWorkspace navTarget={{ lens: "memory", entryId: "m2", seq: 1 }} onNavTargetHandled={(n) => handled.push(n)} />);
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull());
    expect(root.getAttribute("data-lens")).toBe("knowledge");
    expect(handled).toEqual([]);
    fireEvent.click(byId(document, "kb-leave-guard-discard"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("memory"));
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m2"));
    expect(handled).toEqual([1]);
  });

  it("editing a memory sends real sourceRefs, the new version inherits them, and origin count + quotes come from direct provenance", async () => {
    server = createFixtureServer().install();
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-exhibit-title").textContent).toBe("封面的冷暖落点"));
    clickById(root, "memory-edit-btn");
    fireEvent.change(byId(root, "memory-edit-textarea"), { target: { value: "编辑后的正文：雾蓝偏青灰，暖色只点三处。" } });
    clickById(root, "memory-edit-save");
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toMatch(/^m-new-/));
    const newId = byId(root, "memory-exhibit").getAttribute("data-memory-id")!;
    const created = server.memories.find((m) => m.entryId === newId)!;
    // Real contract: POST forwards the predecessor's sourceRefs; the new version inherits them.
    expect(server.requestsOf("POST", "/memories")[0]!.body.sourceRefs).toEqual([{ kind: "corpus_segment", id: "101" }]);
    expect(created.sourceRefs).toEqual([{ kind: "corpus_segment", id: "101" }]);
    expect(created.supersedesEntryId).toBe("m1");
    expect(created.tags).toEqual(["配色", "封面", "海光"]);

    // Second consecutive edit still carries the same real sourceRefs.
    clickById(root, "memory-edit-btn");
    fireEvent.change(byId(root, "memory-edit-textarea"), { target: { value: "第二次编辑：暖色只留窗灯。" } });
    clickById(root, "memory-edit-save");
    await wf(() => {
      const id = byId(root, "memory-exhibit").getAttribute("data-memory-id") ?? "";
      expect(id).toMatch(/^m-new-/);
      expect(id).not.toBe(newId);
    });
    const newId2 = byId(root, "memory-exhibit").getAttribute("data-memory-id")!;
    const created2 = server.memories.find((m) => m.entryId === newId2)!;
    expect(created2.supersedesEntryId).toBe(newId);
    expect(created2.sourceRefs).toEqual([{ kind: "corpus_segment", id: "101" }]);
    expect(server.requestsOf("POST", "/memories")[1]!.body.sourceRefs).toEqual([{ kind: "corpus_segment", id: "101" }]);

    // Provenance: direct hop1 source_ref edge supplies the 5-item quote context; no hop2 corpus_segment fake.
    const dynamic = (
      server as unknown as {
        provenanceMemoryDynamic(id: string): {
          root?: { meta?: Record<string, unknown> };
          hop1: Array<{ rel: string; node?: { kind?: string; id?: string } }>;
          hop2: unknown[];
        };
      }
    ).provenanceMemoryDynamic(newId2);
    // Mock memory provenance nodes mirror the real backend meta exactly: { scope, kind, aiVisible }.
    expect(dynamic.root?.meta).toEqual({ scope: "project:proj-1", kind: "preference", aiVisible: true });
    expect(Object.keys(dynamic.root?.meta ?? {}).sort()).toEqual(["aiVisible", "kind", "scope"]);
    expect(server.memoryProvenance.m1.root.meta).toEqual({ scope: "project:proj-1", kind: "preference", aiVisible: true });
    expect(server.memoryProvenance.m2.root.meta).toEqual({ scope: "project:proj-1", kind: "procedure", aiVisible: true });
    expect(dynamic.hop1.some((e) => e.rel === "source_ref" && e.node?.kind === "corpus_segment" && e.node?.id === "101")).toBe(true);
    expect(dynamic.hop2.some((e: any) => e?.node?.kind === "corpus_segment")).toBe(false);

    clickById(root, "memory-open-context");
    await wf(() => expect(server!.requestsOf("GET", `/provenance/memory/${newId2}`).length).toBe(1));
    await wf(() => expect(byId(container, "memory-context-timeline").querySelectorAll(".mem-timeline-item").length).toBe(5));
    const timeline = byId(container, "memory-context-timeline").textContent ?? "";
    expect(timeline).toContain("窗户再开大一点，我想看见清晨的光落在海面上。");
    expect(timeline).toContain("封面现在有点闷。");
    await wf(() => expect(byId(root, "memory-exhibit-quote").textContent).toContain("窗户再开大一点"));
    const originTab = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => (b.textContent ?? "").trim() === "来源说明",
    )!;
    fireEvent.click(originTab);
    await wf(() => expect(maybeById(document, "memory-origin-card")).not.toBeNull());
    const originText = byId(document, "memory-origin-card").textContent ?? "";
    expect(originText).toContain("来源引用 1 条");
    expect(originText).toContain("来自「海光诗集·封面讨论」");
    expect(originText).not.toContain("来源引用 0 条");
    // Exactly one truthful source count even though two UI blocks used to append their own labels.
    expect(originText.match(/来源引用 \d+ 条/g) ?? []).toEqual(["来源引用 1 条"]);
    expect((document.body.textContent ?? "").match(/来源引用 \d+ 条/g) ?? []).toEqual(["来源引用 1 条"]);
    expect(server.memoryProvenance[newId2]).toBeUndefined(); // resolved dynamically from real sourceRefs
  });

  it("shows a function-linked memory admission proposal and lets the user edit-then-adopt it", async () => {
    server = createFixtureServer().install();
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "proposal-card-prop-fn")).toBeTruthy());
    expect(byId(root, "proposal-card-prop-fn").textContent).toContain("关联职能");
    expect(byId(root, "proposal-pending-count").textContent).toBe("3");
    clickById(root, "proposal-edit-prop-fn");
    fireEvent.change(byId(root, "proposal-edit-textarea-prop-fn"), {
      target: { value: "发布前先确认配色检查职能已经更新并复核过。",  },
    });
    fireEvent.change(byId(root, "proposal-edit-title-prop-fn"), {
      target: { value: "关联职能的发布检查（改）" },
    });
    clickById(root, "proposal-save-edit-prop-fn");
    await wf(() => expect(server!.requestsOf("POST", "/evolution/proposals/prop-fn/adopt").length).toBe(1));
    expect(server.requestsOf("POST", "/evolution/proposals/prop-fn/adopt")[0]!.body).toEqual({
      title: "关联职能的发布检查（改）",
      body: "发布前先确认配色检查职能已经更新并复核过。",
      note: "inline_edit_adopt",
    });
    await wf(() => expect(maybeById(root, "proposal-card-prop-fn")).toBeNull());
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-fn"));
    expect(byId(root, "memory-exhibit-title").textContent).toBe("关联职能的发布检查（改）");
  });

  it("K-S3-03: dirty knowledge + deep link doc target — discard opens target, save opens target, save failure never clears the link", async () => {
    // ① discard → target doc really opens & handled fires only after success
    server = createFixtureServer().install();
    const handled1: number[] = [];
    const v1 = render(<MemoryWorkspace onNavTargetHandled={(n) => handled1.push(n)} />);
    const root1 = byId(v1.container, "memory-workspace");
    clickLensTab(root1, "知识库");
    await wf(() => expect(byId(root1, "kb-doc-title").textContent).toBe("调色手记"));
    await wf(() => expect(byId(root1, "kb-reader-body").textContent).toContain("海雾蓝要偏青灰半度。"));
    clickTabInRoot(root1, "kb-mode-tabs", "编辑");
    fireEvent.change(byId(root1, "kb-body-textarea"), { target: { value: "这段草稿会被放弃。" } });
    v1.rerender(<MemoryWorkspace navTarget={{ lens: "knowledge", docId: "doc-banben", seq: 1 }} onNavTargetHandled={(n) => handled1.push(n)} />);
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull());
    expect(handled1).toEqual([]);
    fireEvent.click(byId(document, "kb-leave-guard-discard"));
    await wf(() => expect(byId(root1, "kb-doc-title").textContent).toBe("封面版本决策记录"));
    await wf(() => expect(byId(root1, "kb-reader-body").textContent).toContain("V1 偏暖；V2 改成青灰雾蓝。"));
    await wf(() => expect(handled1).toEqual([1]));
    expect(server.requestsOf("PUT", "/n1/knowledge/items/").length).toBe(0);
    v1.unmount();
    cleanup();

    // ② save success → PUT happens then target opens
    server.clearFailures();
    const handled2: number[] = [];
    const v2 = render(<MemoryWorkspace onNavTargetHandled={(n) => handled2.push(n)} />);
    const root2 = byId(v2.container, "memory-workspace");
    clickLensTab(root2, "知识库");
    await wf(() => expect(byId(root2, "kb-doc-title").textContent).toBe("调色手记"));
    await wf(() => expect(byId(root2, "kb-reader-body").textContent).toContain("海雾蓝要偏青灰半度。"));
    clickTabInRoot(root2, "kb-mode-tabs", "编辑");
    fireEvent.change(byId(root2, "kb-body-textarea"), { target: { value: "保存后离开，然后打开目标文档。" } });
    v2.rerender(<MemoryWorkspace navTarget={{ lens: "knowledge", docId: "doc-banben", seq: 2 }} onNavTargetHandled={(n) => handled2.push(n)} />);
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull());
    fireEvent.click(byId(document, "kb-leave-guard-save"));
    await wf(() => expect(byId(root2, "kb-doc-title").textContent).toBe("封面版本决策记录"));
    await wf(() => expect(byId(root2, "kb-reader-body").textContent).toContain("V1 偏暖；V2 改成青灰雾蓝。"));
    await wf(() => expect(handled2).toEqual([2]));
    const savedPut = server.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose");
    expect(savedPut.length).toBe(1);
    expect(savedPut[0]!.body.bodyMarkdown).toBe("保存后离开，然后打开目标文档。");
    v2.unmount();
    cleanup();

    // ③ save failure (409) → stay on old doc, guard + error visible, target link NOT acknowledged
    const handled3: number[] = [];
    const v3 = render(<MemoryWorkspace onNavTargetHandled={(n) => handled3.push(n)} />);
    const root3 = byId(v3.container, "memory-workspace");
    clickLensTab(root3, "知识库");
    await wf(() => expect(byId(root3, "kb-doc-title").textContent).toBe("调色手记"));
    // ② already saved a new v4 body to the same fixture doc; this fresh mount reads that live version.
    await wf(() => expect(byId(root3, "kb-reader-body").textContent).toContain("保存后离开，然后打开目标文档。"));
    expect(byId(root3, "kb-version-chip").textContent).toBe("v4");
    clickTabInRoot(root3, "kb-mode-tabs", "编辑");
    fireEvent.change(byId(root3, "kb-body-textarea"), { target: { value: "这次保存会冲突，不能离开。" } });
    server.failNext("PUT", "/n1/knowledge/items/", 409, "VAULT_CONFLICT", "这篇文档刚在别处更新过");
    v3.rerender(<MemoryWorkspace navTarget={{ lens: "knowledge", docId: "doc-banben", seq: 3 }} onNavTargetHandled={(n) => handled3.push(n)} />);
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull());
    fireEvent.click(byId(document, "kb-leave-guard-save"));
    await wf(() => expect(byId(document, "kb-leave-guard-error").textContent).toContain("刚在别处更新过"));
    expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull();
    expect(root3.getAttribute("data-lens")).toBe("knowledge");
    expect(byId(root3, "kb-doc-title").textContent).toBe("调色手记");
    expect((byId(root3, "kb-body-textarea") as HTMLTextAreaElement).value).toBe("这次保存会冲突，不能离开。");
    expect(handled3).toEqual([]);
    // retry after failure consumed → save succeeds, then target opens and link is acknowledged
    fireEvent.click(byId(document, "kb-leave-guard-save"));
    await wf(() => expect(byId(root3, "kb-doc-title").textContent).toBe("封面版本决策记录"));
    await wf(() => expect(handled3).toEqual([3]));
  });

  it("K-S3-08: memory body & proposal inline drafts survive lens switches behind the single draft guard; save & discard both work", async () => {
    server = createFixtureServer().install();
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-exhibit-title").textContent).toBe("封面的冷暖落点"));

    // memory body draft: leave attempt opens the single-layer draft guard
    clickById(root, "memory-edit-btn");
    const ta = byId(root, "memory-edit-textarea") as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: "未保存的记忆正文草稿，切换镜头后必须还在。" } });
    clickLensTab(root, "知识库");
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')?.textContent).toContain("还有未保存的草稿"));
    expect(root.getAttribute("data-lens")).toBe("memory");
    fireEvent.click(byId(document, "kb-leave-guard-continue"));
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).toBeNull());
    expect((byId(root, "memory-edit-textarea") as HTMLTextAreaElement).value).toBe("未保存的记忆正文草稿，切换镜头后必须还在。");

    // discard leaves memory without saving and clears the draft
    clickLensTab(root, "知识库");
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull());
    fireEvent.click(byId(document, "kb-leave-guard-discard"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("knowledge"));
    expect(server.requestsOf("POST", "/memories").length).toBe(0);
    clickLensTab(root, "记忆");
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m1"));
    expect(maybeById(root, "memory-edit-textarea")).toBeNull();
    expect(byId(root, "memory-exhibit-body").textContent).toContain("海雾蓝要偏青灰半度；暖色只落在窗灯");

    // save & leave persists the memory draft via a new version, then leaves
    clickById(root, "memory-edit-btn");
    fireEvent.change(byId(root, "memory-edit-textarea"), { target: { value: "保存并离开的新记忆正文。" } });
    clickLensTab(root, "知识库");
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull());
    fireEvent.click(byId(document, "kb-leave-guard-save"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("knowledge"));
    await wf(() => expect(server!.requestsOf("POST", "/memories").length).toBe(1));
    expect(server.requestsOf("POST", "/memories")[0]!.body.body).toBe("保存并离开的新记忆正文。");
    clickLensTab(root, "记忆");
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toMatch(/^m-new-/));
    expect(byId(root, "memory-exhibit-body").textContent).toBe("保存并离开的新记忆正文。");

    // proposal inline edit draft also survives and is guarded on leave
    await wf(() => expect(maybeById(root, "proposal-card-prop-2")).not.toBeNull());
    clickById(root, "proposal-edit-prop-2");
    fireEvent.change(byId(root, "proposal-edit-textarea-prop-2"), { target: { value: "提案内联草稿，切走再回来仍应保留。" } });
    clickLensTab(root, "关系图谱");
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')?.textContent).toContain("还有未保存的草稿"));
    expect(root.getAttribute("data-lens")).toBe("memory");
    fireEvent.click(byId(document, "kb-leave-guard-continue"));
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).toBeNull());
    expect((byId(root, "proposal-edit-textarea-prop-2") as HTMLTextAreaElement).value).toBe("提案内联草稿，切走再回来仍应保留。");
    clickLensTab(root, "语料");
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull());
    fireEvent.click(byId(document, "kb-leave-guard-discard"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("corpus"));
    clickLensTab(root, "记忆");
    await wf(() => expect(maybeById(root, "proposal-card-prop-2")).not.toBeNull());
    expect(maybeById(root, "proposal-edit-textarea-prop-2")).toBeNull();
    clickById(root, "proposal-edit-prop-2");
    expect((byId(root, "proposal-edit-textarea-prop-2") as HTMLTextAreaElement).value).toBe("先定窗框位置，再安排灯光与人物剪影。");
  });

  it("K-S3-08: registerLeaveGuard also intercepts host leave while a memory draft is dirty", async () => {
    server = createFixtureServer().install();
    let guard: ((proceed: () => void, reason?: string) => void) | null = null;
    const register = (g: (proceed: () => void, reason?: string) => void) => {
      guard = g;
      return () => {
        guard = null;
      };
    };
    const { container } = render(<MemoryWorkspace registerLeaveGuard={register} />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-exhibit-title").textContent).toBe("封面的冷暖落点"));
    clickById(root, "memory-edit-btn");
    fireEvent.change(byId(root, "memory-edit-textarea"), { target: { value: "宿主离开前应被草稿守卫拦住。" } });
    const proceeded = vi.fn();
    act(() => {
      guard!(() => proceeded(), "请先保存草稿");
    });
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull());
    expect(proceeded).not.toHaveBeenCalled();
    fireEvent.click(byId(document, "kb-leave-guard-continue"));
    expect(proceeded).not.toHaveBeenCalled();
    act(() => {
      guard!(() => proceeded(), "请先保存草稿");
    });
    fireEvent.click(byId(document, "kb-leave-guard-discard"));
    await wf(() => expect(proceeded).toHaveBeenCalledTimes(1));
    expect(root.getAttribute("data-lens")).toBe("memory");
  });

  it("K-S3-12: reports the 200-memory cap honestly and explains when a target is outside the loaded window", async () => {
    const bulk = Array.from({ length: 205 }, (_, idx) => ({
      entryId: `mem-bulk-${idx + 1}`,
      scopeKind: "project",
      scopeId: "proj-bulk",
      scopeDisplayName: "批量现场",
      kind: "fact",
      title: `批量记忆 ${idx + 1}`,
      body: `批量正文 ${idx + 1}`,
      tags: [],
      aiVisible: true,
      status: "active",
      createdAt: "2026-12-29T10:00:00.000Z",
      updatedAt: "2026-12-29T10:00:00.000Z",
    }));
    server = createEmptyServer({ memories: bulk }).install();
    const handled: number[] = [];
    const { container } = render(
      <MemoryWorkspace navTarget={{ lens: "memory", entryId: "mem-missing", seq: 1 }} onNavTargetHandled={(n) => handled.push(n)} />,
    );
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-count-badge").textContent).toBe("200"));
    expect(maybeById(root, "memory-cap-note")).not.toBeNull();
    expect(byId(root, "memory-cap-note").textContent).toContain("仅加载最新 200 条记忆");
    await wf(() => expect(byId(root, "workspace-status").textContent).toContain("不在当前加载的最新 200 条中"));
    expect(handled).toEqual([]);
  });
});
