// @vitest-environment jsdom
/**
 * Live knowledge vault + one-layer tools dialog: sha256-locked save, create draft,
 * 409/500 honesty, version preview/restore, real ingest / batches / rollback,
 * AI scribe draft, reconcile + missing-file restore, broken-link relink, trash restore/purge.
 */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryWorkspace } from "../src/client/components/memory/MemoryWorkspace.tsx";
import { MemoryApiError, updateReaderItem } from "../src/client/components/memory/liveMemoryApi.ts";
import { createFixtureServer, type MockApiServer } from "./soul-s3-mock-api.ts";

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
function clickTabIn(root: ParentNode, containerTestId: string, label: string): void {
  const wrap = byId(root, containerTestId);
  const tab = Array.from(wrap.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!tab) throw new Error(`tab not found: ${label}`);
  fireEvent.click(tab);
}
function editMode(root: ParentNode): void {
  clickTabIn(root, "kb-mode-tabs", "编辑");
}
function readMode(root: ParentNode): void {
  clickTabIn(root, "kb-mode-tabs", "阅读");
}
async function wf<T>(fn: () => T | Promise<T>, timeout = 4000): Promise<T> {
  return waitFor(fn, { timeout });
}
async function openKnowledgeReady(server: MockApiServer, extraProps?: Record<string, unknown>) {
  const view = render(<MemoryWorkspace {...extraProps} />);
  const root = byId(view.container, "memory-workspace");
  clickLensTab(root, "知识库");
  await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("调色手记"));
  await wf(() => expect(byId(root, "kb-version-chip").textContent).toBe("v3"));
  await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("海雾蓝要偏青灰半度。"));
  return { ...view, root };
}

/** Trigger a real `vault.refreshDocs()` round without touching the current document itself:
 * the tools dialog restores the missing fixture doc and re-reads the shelf afterwards. */
async function triggerRefreshThroughRestoreMissing(root: ParentNode): Promise<void> {
  clickById(root, "kb-tools-btn");
  clickById(document, "kb-menu-import");
  await wf(() => expect(maybeById(document, "kb-tools-tabs")).not.toBeNull());
  clickTabIn(document, "kb-tools-tabs", "检查本地文件");
  await wf(() => expect(maybeById(document, "kb-tools-run-check")).not.toBeNull());
  clickById(document, "kb-tools-run-check");
  await wf(() => expect(maybeById(document, "kb-restore-missing-doc-missing")).not.toBeNull());
  clickById(document, "kb-restore-missing-doc-missing");
  await wf(() => expect(maybeById(document, "kb-restore-missing-notice")).not.toBeNull());
  clickById(document, "kb-tools-close");
  await wf(() => expect(maybeById(document, "kb-tools-body")).toBeNull());
}

let server: MockApiServer | null = null;

afterEach(() => {
  cleanup();
  if (server) server.uninstall();
  server = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("soul-s3 knowledge vault live", () => {
  it("loads /vault/docs + reader item, saves with sha256 lock and keeps draft + reload confirm on 409/500", async () => {
    server = createFixtureServer().install();
    const { container, root } = await openKnowledgeReady(server);
    expect(server.requestsOf("GET", "/vault/docs").length).toBeGreaterThanOrEqual(1);
    expect(server.requests.some((r) => r.method === "GET" && r.path === "/n1/knowledge/items/doc%3Adoc-tiaose")).toBe(true);
    const original = server.docs.find((d) => d.docId === "doc-tiaose")!;
    const origSha = original.versions[original.versions.length - 1]!.sha256;

    editMode(root);
    const ta = byId(root, "kb-body-textarea") as HTMLTextAreaElement;
    expect(ta.value).toContain("海雾蓝要偏青灰半度。");
    const newText = "手记修订版正文。\n\n## 新小节\n\n这是新加的一段。";
    fireEvent.change(ta, { target: { value: newText } });
    expect(byId(root, "kb-save-status").textContent).toBe("有未保存修改");
    clickById(root, "kb-save-btn");
    await wf(() => expect(server!.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose").length).toBe(1));
    const put = server.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose")[0]!;
    expect(put.body).toEqual({
      bodyMarkdown: newText,
      expectedBase: { version: 3, sha256: origSha },
    });
    await wf(() => expect(byId(root, "kb-version-chip").textContent).toBe("v4"));
    expect(byId(root, "kb-save-status").textContent).toBe("已保存");

    // 409 conflict: keep typed text, do not claim saved, offer explicit reload confirmation
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "冲突时保留的第二版修改。" } });
    server.failNext("PUT", "/n1/knowledge/items/", 409, "VAULT_CONFLICT", "这篇文档刚在别处更新过");
    clickById(root, "kb-save-btn");
    await wf(() => expect(byId(root, "kb-save-error").textContent).toContain("刚在别处更新过"));
    expect(byId(root, "kb-save-error").getAttribute("role")).toBe("alert");
    expect(byId(root, "kb-save-status").textContent).toBe("有未保存修改");
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe("冲突时保留的第二版修改。");
    clickById(root, "kb-reload-latest");
    expect(maybeById(root, "kb-reload-confirm-row")).not.toBeNull();
    clickById(root, "kb-reload-cancel");
    expect(maybeById(root, "kb-reload-confirm-row")).toBeNull();
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe("冲突时保留的第二版修改。");

    clickById(root, "kb-reload-latest");
    clickById(root, "kb-reload-confirm");
    await wf(() => expect(maybeById(root, "kb-save-error")).toBeNull());
    await wf(() => expect(byId(root, "kb-save-status").textContent).toBe("已保存"));
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("手记修订版正文。"));
    expect(maybeById(root, "kb-body-textarea")).toBeNull();
    expect(byId(root, "kb-version-chip").textContent).toBe("v4");

    // plain 500 failure: stay dirty + keep text + inline alert, no reload shortcut
    editMode(root);
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "写入失败时必须保留的草稿。" } });
    server.failNext("PUT", "/n1/knowledge/items/", 500, "VAULT_EDIT_FAILED", "磁盘写入失败");
    clickById(root, "kb-save-btn");
    await wf(() => expect(byId(root, "kb-save-error").textContent).toContain("磁盘写入失败"));
    expect(byId(root, "kb-save-status").textContent).toBe("有未保存修改");
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe("写入失败时必须保留的草稿。");
    expect(maybeById(root, "kb-reload-latest")).toBeNull();
    expect(maybeById(root, "kb-save-retry")).not.toBeNull();
    // retry succeeds
    clickById(root, "kb-save-retry");
    await wf(() => expect(byId(root, "kb-version-chip").textContent).toBe("v5"));
    expect(byId(root, "kb-save-status").textContent).toBe("已保存");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("new document stays local (no POST) until save; cancel removes draft; failure keeps draft; duplicate path prompts rename", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady(server);
    const treeDocs = () => root.querySelectorAll('[data-testid^="kb-doc-doc-"]').length;
    const beforeTree = treeDocs();

    clickById(root, "kb-new-doc");
    expect((byId(root, "kb-title-input") as HTMLInputElement).value).toBe("未命名文档");
    expect(byId(root, "kb-save-status").textContent).toBe("未保存草稿");
    expect(byId(root, "kb-version-chip").textContent).toBe("未保存草稿");
    expect(server.requestsOf("POST", "/n1/knowledge/docs").length).toBe(0);
    expect(treeDocs()).toBe(beforeTree + 1);

    // cancel removes the newly created unsaved draft and restores the previous doc
    clickById(root, "kb-cancel-btn");
    expect(maybeById(root, "kb-doc-doc-draft-1")).toBeNull();
    expect(treeDocs()).toBe(beforeTree);
    expect(byId(root, "kb-doc-title").textContent).toBe("调色手记");

    // new draft → save fails 500 → stays unsaved with text kept, no POST persists
    clickById(root, "kb-new-doc");
    fireEvent.change(byId(root, "kb-title-input"), { target: { value: "海雾笔记" } });
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "第一篇新文档正文。" } });
    server.failNext("POST", "/n1/knowledge/docs", 500, "VAULT_CREATE_FAILED", "磁盘写入失败");
    clickById(root, "kb-save-btn");
    await wf(() => expect(byId(root, "kb-save-error").textContent).toContain("磁盘写入失败"));
    expect(byId(root, "kb-save-status").textContent).toBe("未保存草稿");
    expect(byId(root, "kb-save-status").textContent).not.toContain("已保存");
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe("第一篇新文档正文。");
    expect(server.docs.some((d) => d.title === "海雾笔记")).toBe(false);

    // retry succeeds → real POST with title/relPath/bodyMarkdown
    clickById(root, "kb-save-btn");
    await wf(() => expect(server!.requestsOf("POST", "/n1/knowledge/docs").length).toBe(2));
    const okPost = server.requestsOf("POST", "/n1/knowledge/docs")[1]!;
    expect(okPost.body).toEqual({
      title: "海雾笔记",
      relPath: "vault/海光/海雾笔记.md",
      bodyMarkdown: "第一篇新文档正文。",
    });
    await wf(() => expect(byId(root, "kb-save-status").textContent).toBe("已保存"));
    expect(byId(root, "kb-version-chip").textContent).toBe("v1");
    expect(byId(root, "kb-doc-title").textContent).toBe("海雾笔记");
    expect(maybeById(root, "kb-doc-doc-draft-1")).toBeNull();
    expect(root.querySelectorAll('[data-testid^="kb-doc-doc-new-"]').length).toBe(1);
    // server-created id is now the active doc, not a fake local id
    expect(server.docs.some((d) => d.title === "海雾笔记" && d.docId.startsWith("doc-new-"))).toBe(true);

    // duplicate relPath → inline rename hint, draft preserved
    clickById(root, "kb-new-doc");
    fireEvent.change(byId(root, "kb-title-input"), { target: { value: "海雾笔记" } });
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "重复路径的正文。" } });
    server.failNext("POST", "/n1/knowledge/docs", 409, "VAULT_DOC_EXISTS", "同名路径已存在");
    clickById(root, "kb-save-btn");
    await wf(() => expect(byId(root, "kb-save-error").textContent).toContain("同名路径已存在，请修改标题或位置"));
    expect(byId(root, "kb-save-status").textContent).toBe("未保存草稿");
    expect((byId(root, "kb-title-input") as HTMLInputElement).value).toBe("海雾笔记");
    fireEvent.change(byId(root, "kb-title-input"), { target: { value: "海雾笔记二" } });
    clickById(root, "kb-save-btn");
    await wf(() => expect(byId(root, "kb-save-status").textContent).toBe("已保存"));
    expect(byId(root, "kb-doc-title").textContent).toBe("海雾笔记二");
    expect(server.docs.some((d) => d.relPath === "vault/海光/海雾笔记二.md")).toBe(true);
  });

  it("version history reads real versions via query key and restores with inline confirm + baseSha256", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady(server);
    const original = server.docs.find((d) => d.docId === "doc-tiaose")!;
    const v3Sha = original.versions[2]!.sha256;

    clickById(root, "kb-version-panel-btn");
    await wf(() => expect(server!.requestsOf("GET", "/n1/knowledge/w3/study/versions").length).toBe(1));
    expect(server.requestsOf("GET", "/n1/knowledge/w3/study/versions")[0]!.query["docId"]).toBe("doc-tiaose");
    await wf(() => expect(byId(document, "kb-version-item-3").textContent).toContain("v3（当前）"));
    expect(byId(document, "kb-version-item-2").textContent).toContain("v2");
    expect(maybeById(document, "kb-version-item-1")).not.toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    clickById(document, "kb-preview-ver-2");
    await wf(() => expect(server!.requestsOf("GET", "/n1/knowledge/w3/study/versions/content").length).toBe(1));
    expect(server.requestsOf("GET", "/n1/knowledge/w3/study/versions/content")[0]!.query).toMatchObject({
      docId: "doc-tiaose",
      version: "2",
    });
    await wf(() => expect(byId(document, "kb-version-preview-2").textContent).toContain("第二版调色手记：雾蓝偏青。"));

    // inline confirm: cancel does not POST
    clickById(document, "kb-restore-ver-2");
    expect(maybeById(document, "kb-restore-confirm-row-2")).not.toBeNull();
    clickById(document, "kb-restore-cancel-2");
    expect(maybeById(document, "kb-restore-confirm-row-2")).toBeNull();
    expect(server.requestsOf("POST", "/n1/knowledge/w3/study/versions/restore").length).toBe(0);

    clickById(document, "kb-restore-ver-2");
    clickById(document, "kb-restore-confirm-2");
    await wf(() => expect(server!.requestsOf("POST", "/n1/knowledge/w3/study/versions/restore").length).toBe(1));
    expect(server.requestsOf("POST", "/n1/knowledge/w3/study/versions/restore")[0]!.body).toEqual({
      docId: "doc-tiaose",
      targetVersion: 2,
      baseSha256: v3Sha,
    });
    await wf(() => expect(byId(root, "kb-version-chip").textContent).toBe("v4"));
    expect(byId(root, "workspace-status").textContent).toContain("已从 v2 恢复为新版本 v4");
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("第二版调色手记：雾蓝偏青。"));
    await wf(() => expect(byId(document, "kb-version-item-4").textContent).toContain("v4（当前）"));

    // restore failure is shown honestly
    server.failNext("POST", "/n1/knowledge/w3/study/versions/restore", 409, "VAULT_VERSION_CONFLICT", "版本已变化");
    clickById(document, "kb-restore-ver-1");
    clickById(document, "kb-restore-confirm-1");
    await wf(() => expect(byId(document, "kb-versions-error").textContent).toContain("版本已变化"));
    expect(byId(root, "kb-version-chip").textContent).toBe("v4");
  });

  it("tools import: real /vault/ingest for Markdown + Feishu paste, 409 overwrite prompt and batch rollback", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady(server);

    // import menu opens the real tools dialog
    clickById(root, "kb-import-btn");
    const items = Array.from(byId(root, "kb-import-menu").querySelectorAll('[role="menuitem"]')).map((b) =>
      (b.textContent ?? "").trim(),
    );
    expect(items).toEqual(["飞书文档", "Markdown 文件", "AI 整理"]);
    clickById(root, "kb-import-md");
    await wf(() => expect(document.querySelectorAll('[role="dialog"]').length).toBe(1));
    expect(byId(document, "kb-preflight-kind-md").getAttribute("aria-pressed")).toBe("true");
    expect(byId(document, "kb-preflight-honest-note").textContent).toContain("不会自动抓取");

    const fileInput = byId(document, "kb-preflight-file-input") as HTMLInputElement;
    const md = new File(["# 新笔记\n\n正文内容。"], "新笔记.md", { type: "text/markdown" });
    fireEvent.change(fileInput, { target: { files: [md] } });
    clickById(document, "kb-preflight-add");
    await wf(() => expect(server!.requestsOf("POST", "/vault/ingest").length).toBe(1));
    expect(server.requestsOf("POST", "/vault/ingest")[0]!.body).toEqual({
      sourceKind: "markdown",
      sourceLabel: "Markdown 文件导入",
      strictConflictCheck: true,
      files: [{ relPath: "imports/新笔记.md", content: "# 新笔记\n\n正文内容。" }],
    });
    await wf(() => expect(byId(document, "kb-preflight-feedback").textContent).toContain("已导入 1 个文件"));
    const createdBatchId = server.batches[0]!.batchId;
    expect(createdBatchId).toMatch(/^batch-\d+$/);
    await wf(() => expect(byId(document, "kb-batches-list").textContent).toContain(createdBatchId));
    expect(maybeById(document, "kb-batches-list")!.textContent).toContain("历史导入");

    // second import with same name triggers 409 overwrite prompt → retry with overwriteExisting:true
    server.ingestConflictOnce = true;
    const md2 = new File(["# 新笔记\n\n覆盖后的正文。"], "新笔记.md", { type: "text/markdown" });
    fireEvent.change(byId(document, "kb-preflight-file-input"), { target: { files: [md2] } });
    clickById(document, "kb-preflight-add");
    await wf(() => expect(maybeById(document, "kb-import-overwrite-box")).not.toBeNull());
    expect(byId(document, "kb-preflight-error").textContent).toContain("已存在同名文档");
    expect(server.requestsOf("POST", "/vault/ingest").length).toBe(2);
    expect(server.requestsOf("POST", "/vault/ingest")[1]!.body.overwriteExisting).toBeUndefined();
    clickById(document, "kb-import-overwrite");
    await wf(() => expect(server!.requestsOf("POST", "/vault/ingest").length).toBe(3));
    expect(server.requestsOf("POST", "/vault/ingest")[2]!.body).toMatchObject({
      sourceKind: "markdown",
      overwriteExisting: true,
      strictConflictCheck: true,
    });
    await wf(() => expect(byId(document, "kb-preflight-feedback").textContent).toContain("已导入 1 个文件"));
    const updatedDoc = server.docs.find((d) => d.relPath === "imports/新笔记.md")!;
    expect(updatedDoc.body).toBe("# 新笔记\n\n覆盖后的正文。");
    expect(updatedDoc.currentVersion).toBe(2);

    // Feishu paste → real ingest with sourceKind feishu and no automatic fetching
    clickById(document, "kb-preflight-kind-feishu");
    expect(byId(document, "kb-feishu-paste-note").textContent).toContain("不自动抓取飞书链接");
    fireEvent.change(byId(document, "kb-preflight-feishu-title"), { target: { value: "飞书手记" } });
    fireEvent.change(byId(document, "kb-preflight-feishu-text"), { target: { value: "飞书正文内容。" } });
    clickById(document, "kb-preflight-add");
    await wf(() => expect(server!.requestsOf("POST", "/vault/ingest").length).toBe(4));
    expect(server.requestsOf("POST", "/vault/ingest")[3]!.body).toMatchObject({
      sourceKind: "feishu",
      sourceLabel: "飞书粘贴导入",
      files: [{ relPath: "feishu/飞书手记.md", content: "# 飞书手记\n\n飞书正文内容。" }],
    });
    await wf(() => expect(byId(document, "kb-preflight-feedback").textContent).toContain("已导入 1 个文件"));

    // batch rollback with inline confirm
    await wf(() => expect(maybeById(document, `kb-batch-rollback-${createdBatchId}`)).not.toBeNull());
    clickById(document, `kb-batch-rollback-${createdBatchId}`);
    expect(maybeById(document, `kb-batch-rollback-box-${createdBatchId}`)).not.toBeNull();
    clickById(document, `kb-batch-rollback-confirm-${createdBatchId}`);
    await wf(() => expect(server!.requestsOf("POST", `/vault/batches/${createdBatchId}/rollback`).length).toBe(1));
    expect(server.requestsOf("POST", `/vault/batches/${createdBatchId}/rollback`)[0]!.body).toEqual({ reason: "owner_rollback" });
    await wf(() => expect(byId(document, `kb-batch-${createdBatchId}`).textContent).toContain("已撤销"));
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);

    clickById(document, "kb-tools-close");
    await wf(() => expect(document.querySelector('[data-testid="kb-tools-body"]')).toBeNull());
  });

  it("AI scribe calls real scribe-draft, previews the draft, adopts into unsaved editor draft then saves", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady(server);
    clickById(root, "kb-tools-btn");
    clickById(document, "kb-menu-import");
    clickById(document, "kb-preflight-kind-ai");
    fireEvent.change(byId(document, "kb-preflight-ai-text"), { target: { value: "整理一篇海光封面配色手记" } });
    clickById(document, "kb-ai-scribe-btn");
    await wf(() => expect(server!.requestsOf("POST", "/n1/knowledge/w3/study/scribe-draft").length).toBe(1));
    expect(server.requestsOf("POST", "/n1/knowledge/w3/study/scribe-draft")[0]!.body).toEqual({
      instruction: "整理一篇海光封面配色手记",
      mode: "draft",
    });
    await wf(() => expect(byId(document, "kb-ai-draft-result").textContent).toContain("这是模型返回的草稿内容"));
    expect(byId(document, "kb-ai-draft-result").textContent).toContain("mock-model");
    expect(server.docs.find((d) => d.docId === "doc-tiaose")!.currentVersion).toBe(3);

    clickById(document, "kb-ai-adopt-draft");
    await wf(() => expect(document.querySelector('[data-testid="kb-tools-body"]')).toBeNull());
    await wf(() => {
      const ta = byId(root, "kb-body-textarea") as HTMLTextAreaElement;
      expect(ta.value).toContain("这是模型返回的草稿内容");
    });
    expect(byId(root, "kb-save-status").textContent).toBe("有未保存修改");
    expect(byId(root, "kb-version-chip").textContent).toBe("v3");
    expect(server.requestsOf("PUT", "/n1/knowledge/items/").length).toBe(0);

    clickById(root, "kb-save-btn");
    await wf(() => expect(server!.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose").length).toBe(1));
    expect(server.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose")[0]!.body.bodyMarkdown).toContain("这是模型返回的草稿内容");
    await wf(() => expect(byId(root, "kb-version-chip").textContent).toBe("v4"));

    // polish mode passes currentText; failure keeps error visible and no draft
    clickById(root, "kb-tools-btn");
    clickById(document, "kb-menu-import");
    clickById(document, "kb-preflight-kind-ai");
    clickById(document, "kb-ai-mode-polish");
    fireEvent.change(byId(document, "kb-preflight-ai-text"), { target: { value: "润色一下，让句子更短" } });
    server.failNext("POST", "/n1/knowledge/w3/study/scribe-draft", 503, "SCRIBE_LLM_UNAVAILABLE", "模型通道未启用");
    clickById(document, "kb-ai-scribe-btn");
    await wf(() => expect(byId(document, "kb-ai-error").textContent).toContain("模型通道未启用"));
    expect(byId(document, "kb-ai-error").getAttribute("role")).toBe("alert");
    expect(maybeById(document, "kb-ai-draft-result")).toBeNull();
    clickById(document, "kb-ai-scribe-btn");
    await wf(() => expect(server!.requestsOf("POST", "/n1/knowledge/w3/study/scribe-draft").length).toBe(3));
    expect(server.requestsOf("POST", "/n1/knowledge/w3/study/scribe-draft")[2]!.body).toMatchObject({
      instruction: "润色一下，让句子更短",
      mode: "polish",
    });
    expect(server.requestsOf("POST", "/n1/knowledge/w3/study/scribe-draft")[2]!.body.currentText).toContain("这是模型返回的草稿内容");
    await wf(() => expect(byId(document, "kb-ai-draft-result")).not.toBeNull());
  });

  it("reconcile + missing docs restore and broken links relink / write-target call real routes", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady(server);
    clickById(root, "kb-tools-btn");
    clickById(document, "kb-menu-import");
    clickTabIn(document, "kb-tools-tabs", "检查本地文件");

    clickById(document, "kb-tools-run-check");
    await wf(() => expect(server!.requests.some((r) => r.method === "GET" && r.path === "/storage/reconcile" && r.query.force === "1")).toBe(true));
    expect(server.requestsOf("GET", "/n1/knowledge/w3/missing-docs").length).toBe(1);
    await wf(() => expect(byId(document, "kb-tools-check-summary").textContent).toContain("缺失文档 1 篇"));
    expect(byId(document, "kb-tools-check-summary").textContent).toContain("磁盘问题 1 项");
    expect(byId(document, "kb-tools-check-rows").querySelectorAll("li").length).toBe(1);
    expect(byId(document, "kb-tools-check-rows").textContent).toContain("磁盘上找不到对应文件");
    await wf(() => expect(maybeById(document, "kb-missing-doc-doc-missing")).not.toBeNull());

    server.failNext("POST", "/n1/knowledge/w3/missing-docs/doc-missing/restore", 500, "VAULT_RESTORE_FAILED", "写回失败");
    clickById(document, "kb-restore-missing-doc-missing");
    await wf(() => expect(byId(document, "kb-restore-missing-error-doc-missing").textContent).toContain("写回失败"));
    expect(maybeById(document, "kb-missing-doc-doc-missing")).not.toBeNull();
    clickById(document, "kb-restore-missing-doc-missing");
    await wf(() => expect(server!.requestsOf("POST", "/n1/knowledge/w3/missing-docs/doc-missing/restore").length).toBe(2));
    await wf(() => expect(byId(document, "kb-restore-missing-notice").textContent).toContain("已恢复本地文件"));
    await wf(() => expect(maybeById(document, "kb-missing-docs-empty")).not.toBeNull());

    // broken links tab: fail then relink success + write-target
    server.brokenLinks.push({
      linkId: "bl2",
      docId: "doc-banben",
      docTitle: "封面版本决策记录",
      docRelPath: "vault/海光/封面版本决策记录.md",
      lineNo: 3,
      targetRaw: "配色表",
      resolution: "missing",
      candidates: [],
    });
    clickTabIn(document, "kb-tools-tabs", "修复断链");
    await wf(() => expect(server!.requestsOf("GET", "/vault/broken-links").length).toBeGreaterThanOrEqual(1));
    await wf(() => expect(maybeById(document, "broken-link-bl1")).not.toBeNull());
    expect(byId(document, "vault-broken-links-list").textContent).toContain("旧配色表");
    expect(byId(document, "vault-broken-links-list").textContent).toContain("配色表");

    server.failNext("POST", "/n1/knowledge/w3/study/relink", 400, "INVALID_RELINK_TARGET", "目标不合法");
    clickById(document, "broken-relink-bl1");
    await wf(() => expect(byId(document, "broken-error-bl1").textContent).toContain("目标不合法"));
    expect(byId(document, "broken-error-bl1").getAttribute("role")).toBe("alert");
    expect(maybeById(document, "broken-link-bl1")).not.toBeNull();

    fireEvent.change(byId(document, "broken-new-target-bl1"), { target: { value: "vault/海光/配色表.md" } });
    const shaBefore = server.docs.find((d) => d.docId === "doc-tiaose")!.versions[2]!.sha256;
    clickById(document, "broken-relink-bl1");
    await wf(() => expect(server!.requestsOf("POST", "/n1/knowledge/w3/study/relink").length).toBe(2));
    expect(server.requestsOf("POST", "/n1/knowledge/w3/study/relink")[1]!.body).toEqual({
      action: "relink",
      docId: "doc-tiaose",
      oldTarget: "旧配色表",
      newTarget: "vault/海光/配色表.md",
      baseSha256: shaBefore,
    });
    await wf(() => expect(byId(document, "vault-broken-links-notice").textContent).toContain("已把「调色手记」里的 1 处引用改为"));
    await wf(() => expect(maybeById(document, "broken-link-bl1")).toBeNull());

    clickById(document, "broken-write-target-bl2");
    await wf(() => expect(server!.requestsOf("POST", "/n1/knowledge/w3/study/relink").length).toBe(3));
    expect(server.requestsOf("POST", "/n1/knowledge/w3/study/relink")[2]!.body).toMatchObject({
      action: "write-target",
      docId: "doc-banben",
      oldTarget: "配色表",
      newTarget: "配色表",
    });
    await wf(() => expect(byId(document, "vault-broken-links-notice").textContent).toContain("已补写目标文档"));
    expect(server.writeTargetCreated).toBe(1);
    await wf(() => expect(maybeById(document, "vault-broken-links-empty")).not.toBeNull());

    clickById(document, "kb-tools-close");
    await wf(() => expect(document.querySelector('[data-testid="kb-tools-body"]')).toBeNull());
  });

  it("maintenance recycle bin: inline purge confirm (single dialog), honest failure + restore", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady(server);
    clickById(root, "kb-tools-btn");
    clickById(document, "kb-menu-maintenance");
    await wf(() => expect(server!.requestsOf("GET", "/vault/trash").length).toBeGreaterThanOrEqual(1));
    await wf(() => expect(maybeById(document, "vault-trash-item-tr1")).not.toBeNull());
    expect(byId(document, "kb-tools-pane-maint").textContent).toContain("旧版配色笔记");
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);

    clickById(document, "trash-purge-tr1");
    await wf(() => expect(maybeById(document, "trash-purge-confirm-box-tr1")).not.toBeNull());
    // inline confirm lives inside the same dialog — no second dialog/alertdialog
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(document.querySelectorAll('[role="alertdialog"]').length).toBe(0);
    expect(byId(document, "trash-purge-warning").textContent).toContain("不可恢复");
    expect(server.requestsOf("POST", "/vault/trash/tr1/purge").length).toBe(0);

    // failure keeps item & shows role=alert
    server.failNext("POST", "/vault/trash/tr1/purge", 400, "VAULT_PURGE_FAILED", "删除失败");
    clickById(document, "trash-purge-confirm-tr1");
    await wf(() => expect(byId(document, "trash-purge-error-tr1").textContent).toContain("删除失败"));
    expect(maybeById(document, "vault-trash-item-tr1")).not.toBeNull();
    expect(server.trash.length).toBe(1);

    // success: real body { confirm:true, reason } → removed
    clickById(document, "trash-purge-confirm-tr1");
    await wf(() => expect(server!.requestsOf("POST", "/vault/trash/tr1/purge").length).toBe(2));
    expect(server.requestsOf("POST", "/vault/trash/tr1/purge")[1]!.body).toEqual({ confirm: true, reason: "owner_trash_purge" });
    await wf(() => expect(maybeById(document, "vault-trash-empty")).not.toBeNull());
    expect(server.trash.length).toBe(0);

    // restore flow with another entry
    server.trash.push({
      trashId: "tr2",
      docId: "doc-old-2",
      title: "旧版装帧笔记",
      originalRelPath: "vault/装帧/旧版装帧笔记.md",
      priorAiVisible: false,
      originalVersion: 1,
      versionCount: 1,
      deletedAt: "2026-12-29T09:30:00.000Z",
      reason: "owner_trash",
      sizeBytes: 600,
    });
    clickById(document, "vault-trash-refresh");
    await wf(() => expect(maybeById(document, "vault-trash-item-tr2")).not.toBeNull());
    clickById(document, "trash-restore-tr2");
    await wf(() => expect(server!.requestsOf("POST", "/vault/trash/tr2/restore").length).toBe(1));
    expect(server.requestsOf("POST", "/vault/trash/tr2/restore")[0]!.body).toEqual({});
    await wf(() => expect(maybeById(document, "vault-trash-item-tr2")).toBeNull());
    expect(byId(document, "vault-trash-notice").textContent).toContain("旧版装帧笔记");
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);

    clickById(document, "kb-tools-close");
    await wf(() => expect(document.querySelector('[data-testid="kb-tools-body"]')).toBeNull());
  });

  it("MemoryApiError carries backend code/message and request failures are never swallowed", async () => {
    server = createFixtureServer().install();
    server.failAlways("GET", "/vault/docs", 503, "VAULT_LIST_FAILED", "知识库暂不可用");
    const { container } = render(<MemoryWorkspace initialLens="knowledge" />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "kb-load-error").textContent).toContain("知识库暂不可用"));
    expect(byId(root, "kb-load-error").getAttribute("role")).toBe("alert");
    // retry after clearing failures loads real docs
    server.clearFailures();
    clickById(root, "kb-retry");
    await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("调色手记"));
    expect(new MemoryApiError("x", "CODE")).toMatchObject({ message: "x", code: "CODE" });
  });

  it("PII doc: read view is masked, editor uses lossless editBodyMarkdown, save sends raw and masked submission is rejected", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady(server);
    const contact = server.docs.find((d) => d.docId === "doc-contact")!;

    clickById(root, "kb-doc-doc-contact");
    await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("对接人记录"));
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("138****0000"));
    expect(byId(root, "kb-reader-body").textContent).not.toContain("13812340000");
    expect(byId(root, "kb-version-chip").textContent).toBe("v1");

    editMode(root);
    await wf(() => expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe("对接人手机号 13812340000，请妥善保存。"));
    const rawNew = "对接人手机号 13812340000，请妥善保存。已确认。";
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: rawNew } });
    clickById(root, "kb-save-btn");
    await wf(() => expect(server!.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-contact").length).toBe(1));
    const put = server.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-contact")[0]!;
    expect(put.body).toEqual({
      bodyMarkdown: rawNew,
      expectedBase: { version: 1, sha256: contact.versions[0]!.sha256 },
    });
    await wf(() => expect(byId(root, "kb-version-chip").textContent).toBe("v2"));
    await wf(() => expect(byId(root, "kb-save-status").textContent).toBe("已保存"));
    // The editor keeps the lossless draft (not the masked reader copy) after saving.
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe(rawNew);
    expect(server.docs.find((d) => d.docId === "doc-contact")!.body).toBe(rawNew);

    // Backend guard mirrored by the mock: writing a masked reader body back is refused.
    await expect(
      updateReaderItem("doc-contact", {
        bodyMarkdown: "对接人手机号 138****0000，请妥善保存。已确认。",
        expectedBase: { version: 2, sha256: contact.versions[1]!.sha256 },
      }),
    ).rejects.toMatchObject({ code: "MASKED_DOCUMENT_BODY" });

    readMode(root);
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("138****0000"));
    expect(byId(root, "kb-reader-body").textContent).not.toContain("13812340000");

    // UI branch for a real 409 MASKED_DOCUMENT_BODY: dedicated explanation + explicit reload.
    server.failNext("PUT", "/n1/knowledge/items/", 409, "MASKED_DOCUMENT_BODY", "这是脱敏后的查阅文本，请重新打开原文底稿后再编辑保存");
    editMode(root);
    await wf(() => expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe(rawNew));
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "对接人手机号 138****0000，请妥善保存。已确认。" } });
    clickById(root, "kb-save-btn");
    await wf(() => expect(maybeById(root, "kb-masked-error")).not.toBeNull());
    expect(byId(root, "kb-save-error").textContent).toContain("脱敏后的查阅文本");
    // 1 successful UI save + 1 direct masked call rejected above + 1 masked UI save rejected here
    expect(server.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-contact").length).toBe(3);
    expect(server.docs.find((d) => d.docId === "doc-contact")!.currentVersion).toBe(2);
    clickById(root, "kb-reload-latest");
    await wf(() => expect(maybeById(root, "kb-reload-confirm-row")).not.toBeNull());
    clickById(root, "kb-reload-confirm");
    await wf(() => expect(maybeById(root, "kb-save-error")).toBeNull());
    await wf(() => expect(byId(root, "kb-save-status").textContent).toBe("已保存"));
    expect(maybeById(root, "kb-body-textarea")).toBeNull();
    expect(byId(root, "kb-reader-body").textContent).toContain("138****0000");
    expect(byId(root, "kb-reader-body").textContent).not.toContain("13812340000");
    expect(byId(root, "kb-version-chip").textContent).toBe("v2");
  });

  it("doc whose disk file is missing/changing exposes no editable draft and disables editing", async () => {
    server = createFixtureServer().install();
    server.docs.find((d) => d.docId === "doc-tiaose")!.diskChanged = true;
    const { root } = await openKnowledgeReady(server);
    await wf(() => expect(maybeById(root, "kb-readonly-note")).not.toBeNull());
    expect(byId(root, "kb-readonly-note").textContent).toContain("只能阅读");
    const editTab = Array.from(byId(root, "kb-mode-tabs").querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => (b.textContent ?? "").trim() === "编辑",
    )!;
    expect(editTab.disabled).toBe(true);
  });

  it("refreshDocs (clean): externally changed doc adopts fresh body + sha instead of keeping an old draft under a new sha", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady(server);
    editMode(root);
    await wf(() => expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toContain("海雾蓝要偏青灰半度。"));
    expect(byId(root, "kb-save-status").textContent).toBe("已保存");

    const doc = server.docs.find((d) => d.docId === "doc-tiaose")!;
    (server as unknown as { bumpDocVersion(d: typeof doc, body: string): void }).bumpDocVersion(doc, "外部更新后的正文。");
    expect(doc.currentVersion).toBe(4);
    const newSha = doc.versions[3]!.sha256;

    await triggerRefreshThroughRestoreMissing(root);
    await wf(() => expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe("外部更新后的正文。"));
    expect(byId(root, "kb-version-chip").textContent).toBe("v4");
    expect(byId(root, "kb-save-status").textContent).toBe("已保存");

    clickById(root, "kb-save-btn");
    await wf(() => expect(server!.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose").length).toBe(1));
    const put = server.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose")[0]!;
    expect(put.body).toEqual({
      bodyMarkdown: "外部更新后的正文。",
      expectedBase: { version: 4, sha256: newSha },
    });
    await wf(() => expect(byId(root, "kb-save-status").textContent).toBe("已保存"));
    expect(maybeById(root, "kb-save-error")).toBeNull();
    expect(server.docs.find((d) => d.docId === "doc-tiaose")!.body).toBe("外部更新后的正文。");
  });

  it("refreshDocs (dirty): local draft keeps the old baseline, save gets a real 409, reload latest loads the external body", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady(server);
    editMode(root);
    await wf(() => expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toContain("海雾蓝要偏青灰半度。"));
    const doc = server.docs.find((d) => d.docId === "doc-tiaose")!;
    const oldSha = doc.versions[2]!.sha256;
    const draft = "我的本地草稿：雾蓝再深一点。";
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: draft } });
    expect(byId(root, "kb-save-status").textContent).toBe("有未保存修改");
    (server as unknown as { bumpDocVersion(d: typeof doc, body: string): void }).bumpDocVersion(doc, "外部更新后的正文。");
    expect(doc.currentVersion).toBe(4);

    await triggerRefreshThroughRestoreMissing(root);
    await wf(() => expect(maybeById(root, "kb-external-update")).not.toBeNull());
    expect(byId(root, "kb-external-update").textContent).toContain("这篇文档在外部有更新");
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe(draft);
    expect(byId(root, "kb-version-chip").textContent).toBe("v3");
    expect(byId(root, "kb-save-status").textContent).toBe("有未保存修改");

    clickById(root, "kb-save-btn");
    await wf(() => expect(server!.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose").length).toBe(1));
    const put = server.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose")[0]!;
    expect(put.body).toEqual({
      bodyMarkdown: draft,
      expectedBase: { version: 3, sha256: oldSha },
    });
    await wf(() => expect(maybeById(root, "kb-save-error")).not.toBeNull());
    expect(byId(root, "kb-save-error").textContent).toContain("刚在别处更新过");
    expect(byId(root, "kb-save-status").textContent).toBe("有未保存修改");
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe(draft);
    expect(server.docs.find((d) => d.docId === "doc-tiaose")!.currentVersion).toBe(4);

    clickById(root, "kb-reload-latest");
    await wf(() => expect(maybeById(root, "kb-reload-confirm-row")).not.toBeNull());
    clickById(root, "kb-reload-confirm");
    await wf(() => expect(maybeById(root, "kb-save-error")).toBeNull());
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("外部更新后的正文。"));
    expect(maybeById(root, "kb-body-textarea")).toBeNull();
    expect(maybeById(root, "kb-external-update")).toBeNull();
    expect(byId(root, "kb-version-chip").textContent).toBe("v4");
    expect(byId(root, "kb-save-status").textContent).toBe("已保存");
  });

  it("inline guard retry uses the pending action: failed save keeps guard, retry saves then opens the requested doc", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady(server);
    editMode(root);
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "要保存的草稿：暖色只留三处。" } });
    clickById(root, "kb-doc-doc-banben");
    await wf(() => expect(maybeById(root, "kb-unsaved-guard")).not.toBeNull());
    expect(byId(root, "kb-doc-title").textContent).toBe("调色手记");

    server.failNext("PUT", "/n1/knowledge/items/", 500, "VAULT_EDIT_FAILED", "写入失败一次");
    clickById(root, "kb-guard-save");
    await wf(() => expect(maybeById(root, "kb-save-error")).not.toBeNull());
    expect(byId(root, "kb-save-error").getAttribute("role")).toBe("alert");
    expect(byId(root, "kb-save-error").textContent).toContain("写入失败一次");
    expect(server.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose").length).toBe(1);
    expect(maybeById(root, "kb-unsaved-guard")).not.toBeNull();
    expect(byId(root, "kb-doc-title").textContent).toBe("调色手记");
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe("要保存的草稿：暖色只留三处。");

    clickById(root, "kb-save-retry");
    await wf(() => expect(server!.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose").length).toBe(2));
    await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("封面版本决策记录"));
    await wf(() => expect(maybeById(root, "kb-unsaved-guard")).toBeNull());
    expect(maybeById(root, "kb-save-error")).toBeNull();
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("偏暖"));
    expect(server.docs.find((d) => d.docId === "doc-tiaose")!.body).toBe("要保存的草稿：暖色只留三处。");
    expect(byId(root, "workspace-status").textContent).toContain("已保存当前修改并切换文档");
  });

  it("one modal at a time: a top-level leave guard collapses the tools dialog and locks other portals", async () => {
    server = createFixtureServer().install();
    const view = render(<MemoryWorkspace onNavTargetHandled={() => undefined} />);
    const root = byId(view.container, "memory-workspace");
    clickLensTab(root, "知识库");
    await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("调色手记"));
    await wf(() => expect(byId(root, "kb-version-chip").textContent).toBe("v3"));
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("海雾蓝要偏青灰半度。"));
    editMode(root);
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "未保存草稿，等待外部深链。" } });

    clickById(root, "kb-tools-btn");
    clickById(document, "kb-menu-import");
    await wf(() => expect(maybeById(document, "kb-tools-body")).not.toBeNull());
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    const otherPortal = document.createElement("div");
    otherPortal.setAttribute("data-testid", "dummy-other-portal");
    otherPortal.setAttribute("data-sf-portal-kind", "dialog");
    document.body.appendChild(otherPortal);

    view.rerender(
      <MemoryWorkspace navTarget={{ lens: "knowledge", docId: "doc-banben", seq: 1 }} onNavTargetHandled={() => undefined} />,
    );
    await wf(() => expect(maybeById(document, "kb-leave-guard")).not.toBeNull());
    await wf(() => expect(maybeById(document, "kb-tools-body")).toBeNull());
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(0);
    const guard = byId(document, "kb-leave-guard");
    expect(guard.getAttribute("role")).toBe("alertdialog");
    expect(guard.hasAttribute("inert")).toBe(false);
    // Another portal is locked by the guard (the guard's own portal is not).
    expect(otherPortal.hasAttribute("inert")).toBe(true);
    expect(guard.closest("[data-sf-portal-kind]")?.hasAttribute("inert") ?? false).toBe(false);
    expect(guard.contains(document.activeElement)).toBe(true);

    // Tab cycles inside the guard's three actions.
    const focusables = Array.from(guard.querySelectorAll<HTMLButtonElement>("button:not([disabled])"));
    expect(focusables.length).toBe(3);
    focusables[focusables.length - 1]!.focus();
    fireEvent.keyDown(focusables[focusables.length - 1]!, { key: "Tab" });
    expect(document.activeElement).toBe(focusables[0]);

    fireEvent.click(byId(document, "kb-leave-guard-continue"));
    await wf(() => expect(maybeById(document, "kb-leave-guard")).toBeNull());
    expect(root.getAttribute("data-lens")).toBe("knowledge");
    expect(byId(root, "kb-doc-title").textContent).toBe("调色手记");
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe("未保存草稿，等待外部深链。");
    expect(maybeById(document, "kb-tools-body")).toBeNull();
    expect(otherPortal.hasAttribute("inert")).toBe(false);
    otherPortal.remove();
  });

  it("version restore while dirty warns that the unsaved draft will be overwritten", async () => {
    server = createFixtureServer().install();
    const { root } = await openKnowledgeReady(server);
    editMode(root);
    const draft = "恢复前必须提醒的未保存草稿。";
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: draft } });
    clickById(root, "kb-version-panel-btn");
    await wf(() => expect(maybeById(document, "kb-restore-ver-2")).not.toBeNull());
    clickById(document, "kb-restore-ver-2");
    await wf(() => expect(maybeById(document, "kb-restore-confirm-row-2")).not.toBeNull());
    expect(byId(document, "kb-restore-confirm-row-2").textContent).toContain("当前有未保存的草稿，恢复后将覆盖当前未保存的修改。");
    clickById(document, "kb-restore-cancel-2");
    expect(maybeById(document, "kb-restore-confirm-row-2")).toBeNull();
    expect(server.requestsOf("POST", "/n1/knowledge/w3/study/versions/restore").length).toBe(0);
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe(draft);

    clickById(document, "kb-restore-ver-2");
    await wf(() => expect(maybeById(document, "kb-restore-confirm-row-2")).not.toBeNull());
    clickById(document, "kb-restore-confirm-2");
    await wf(() => expect(server!.requestsOf("POST", "/n1/knowledge/w3/study/versions/restore").length).toBe(1));
    await wf(() => expect(byId(root, "kb-version-chip").textContent).toBe("v4"));
    await wf(() => expect(maybeById(root, "kb-body-textarea")).toBeNull());
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("第二版调色手记：雾蓝偏青。"));
    expect(byId(root, "kb-save-status").textContent).toBe("已保存");
  });
});
