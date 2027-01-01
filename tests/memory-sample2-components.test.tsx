// @vitest-environment jsdom
/**
 * Sample 2「记忆与原话」component regression suite on live data (fetch mocked to the real
 * `/superfish/api` contract): five exact lens labels (credentials fifth, mounted on demand),
 * keyboard tabs, inline/top-level leave guard, new-doc guard & cancel, KnowledgeToolsDialog
 * Tab focus loop, zero character art, and static red-line self-check (>=15px, zero color-mix /
 * banned words, credential wording confined to the credential-lens files).
 */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryWorkspace } from "../src/client/components/memory/MemoryWorkspace.tsx";
import { createEmptyServer, createFixtureServer, type MockApiServer } from "./soul-s3-mock-api.ts";

const MEM_DIR = join(process.cwd(), "src", "client", "components", "memory");

function lensTabs(root: HTMLElement): HTMLButtonElement[] {
  const wrap = root.querySelector<HTMLElement>('[data-testid="memory-lens-tabs"]');
  return Array.from(wrap?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? []);
}
function clickLensTab(root: HTMLElement, label: string): void {
  const tab = lensTabs(root).find((b) => (b.textContent ?? "").trim() === label);
  if (!tab) throw new Error(`Lens tab not found: ${label}`);
  fireEvent.click(tab);
}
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
function clickTabIn(root: ParentNode, containerTestId: string, label: string): void {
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
function setInputValue(el: Element, value: string): void {
  fireEvent.change(el, { target: { value } });
}
function openSidePanels(root: ParentNode): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>('[data-sf-side-panel="inspect"][data-state="open"]'));
}

let server: MockApiServer | null = null;

afterEach(() => {
  cleanup();
  if (server) server.uninstall();
  server = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderKnowledgeReady(serverInstance: MockApiServer) {
  const view = render(<MemoryWorkspace />);
  const root = byId(view.container, "memory-workspace");
  clickLensTab(root, "知识库");
  await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("调色手记"));
  await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("海雾蓝要偏青灰半度。"));
  return { ...view, root };
}

/** Route the real `/library` read for keyboard coverage of the fifth lens. */
function stubEmptyGlobalLibrary(serverInstance: MockApiServer): void {
  const baseFetch = serverInstance.fetch;
  const body = JSON.stringify({
    ok: true,
    data: { items: [], projects: [], members: [], supported: true, sources: [] },
    error: null,
    meta: { ts: new Date().toISOString(), durationMs: 1 },
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, "http://localhost");
    if (url.pathname === "/superfish/api/library" && (init?.method ?? "GET").toUpperCase() === "GET") {
      return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) } as unknown as Response;
    }
    return baseFetch(input, init);
  });
}

describe("memory-sample2 components (live)", () => {
  it("1. renders the five lens labels in order with 记忆 selected by default, no native select/small", async () => {
    server = createFixtureServer().install();
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    expect(lensTabs(root).map((t) => (t.textContent ?? "").trim())).toEqual(["记忆", "知识库", "语料", "关系图谱", "密码与凭证"]);
    expect(lensTabs(root)[0]?.getAttribute("aria-selected")).toBe("true");
    expect(root.getAttribute("data-lens")).toBe("memory");
    await wf(() => expect(byId(root, "memory-exhibit-title").textContent).toBe("封面的冷暖落点"));
    expect(container.querySelector("select")).toBeNull();
    expect(container.querySelector("small")).toBeNull();
    // exactly one selected tab inside the workspace (the lens tabs)
    expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("记忆");
  });

  it("2. supports keyboard ArrowRight / ArrowLeft across all five lens tabs with labels unchanged", async () => {
    server = createFixtureServer().install();
    stubEmptyGlobalLibrary(server);
    const { container } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    fireEvent.keyDown(lensTabs(root)[0]!, { key: "ArrowRight" });
    await wf(() => expect(root.getAttribute("data-lens")).toBe("knowledge"));
    expect(maybeById(root, "knowledge-lens")).not.toBeNull();
    fireEvent.keyDown(lensTabs(root)[1]!, { key: "ArrowRight" });
    await wf(() => expect(root.getAttribute("data-lens")).toBe("corpus"));
    fireEvent.keyDown(lensTabs(root)[2]!, { key: "ArrowLeft" });
    await wf(() => expect(root.getAttribute("data-lens")).toBe("knowledge"));
    fireEvent.keyDown(lensTabs(root)[1]!, { key: "ArrowRight" });
    await wf(() => expect(root.getAttribute("data-lens")).toBe("corpus"));
    fireEvent.keyDown(lensTabs(root)[2]!, { key: "ArrowRight" });
    await wf(() => expect(root.getAttribute("data-lens")).toBe("graph"));
    fireEvent.keyDown(lensTabs(root)[3]!, { key: "ArrowRight" });
    await wf(() => expect(root.getAttribute("data-lens")).toBe("credentials"));
    expect(maybeById(root, "credential-lens")).not.toBeNull();
    fireEvent.keyDown(lensTabs(root)[4]!, { key: "ArrowLeft" });
    await wf(() => expect(root.getAttribute("data-lens")).toBe("graph"));
    expect(lensTabs(root).map((t) => (t.textContent ?? "").trim())).toEqual(["记忆", "知识库", "语料", "关系图谱", "密码与凭证"]);
  });

  it("3. inline guard on document switch: save-before-switch persists via PUT, discard keeps saved content", async () => {
    server = createFixtureServer().install();
    const { root } = await renderKnowledgeReady(server);
    clickTabIn(root, "kb-mode-tabs", "编辑");
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "保存在切换前的正文修改。" } });
    expect(byId(root, "kb-save-status").textContent).toBe("有未保存修改");

    clickById(root, "kb-doc-doc-banben");
    const guard = byId(root, "kb-unsaved-guard");
    expect(guard.textContent).toContain("放弃修改并查看");
    expect(guard.textContent).toContain("保存后查看");
    expect(guard.textContent).toContain("继续编辑");
    expect(root.querySelector('[role="dialog"]')).toBeNull();
    expect(openSidePanels(root).length).toBe(0);
    expect(byId(root, "kb-doc-title").textContent).toBe("调色手记");

    clickById(root, "kb-guard-save");
    await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("封面版本决策记录"));
    await wf(() => expect(maybeById(root, "kb-unsaved-guard")).toBeNull());
    expect(server.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose").length).toBe(1);
    clickById(root, "kb-doc-doc-tiaose");
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("保存在切换前的正文修改。"));
    expect(byId(root, "kb-version-chip").textContent).toBe("v4");

    // discard branch restores saved snapshot
    clickTabIn(root, "kb-mode-tabs", "编辑");
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "这段会被放弃，绝不能留下。" } });
    clickById(root, "kb-doc-doc-banben");
    expect(maybeById(root, "kb-unsaved-guard")).not.toBeNull();
    clickById(root, "kb-guard-discard");
    await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("封面版本决策记录"));
    clickById(root, "kb-doc-doc-tiaose");
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("保存在切换前的正文修改。"));
    expect(byId(root, "kb-reader-body").textContent).not.toContain("这段会被放弃");

    // mode switch guard: 继续编辑 keeps draft, then discard restores saved content
    clickTabIn(root, "kb-mode-tabs", "编辑");
    fireEvent.change(byId(root, "kb-body-textarea"), { target: { value: "切阅读前的临时改动。" } });
    clickTabIn(root, "kb-mode-tabs", "阅读");
    expect(maybeById(root, "kb-unsaved-guard")).not.toBeNull();
    clickById(root, "kb-guard-stay");
    expect(maybeById(root, "kb-unsaved-guard")).toBeNull();
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toBe("切阅读前的临时改动。");
    clickTabIn(root, "kb-mode-tabs", "阅读");
    expect(maybeById(root, "kb-unsaved-guard")).not.toBeNull();
    clickById(root, "kb-guard-discard");
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("保存在切换前的正文修改。"));
    expect(byId(root, "kb-reader-body").textContent).not.toContain("切阅读前的临时改动");
  });

  it("4. top-level leave guard: single alertdialog, blocks lens switch, Esc=继续编辑, Tab focus locked, save/discard work", async () => {
    server = createFixtureServer().install();
    const { container, root } = await renderKnowledgeReady(server);
    clickTabIn(root, "kb-mode-tabs", "编辑");
    setInputValue(byId(root, "kb-body-textarea"), "正文加上〔H1测试标记甲〕未保存内容。");
    expect(byId(root, "kb-save-status").getAttribute("data-dirty")).toBe("true");

    clickLensTab(root, "记忆");
    const guards = document.querySelectorAll('[data-testid="kb-leave-guard"]');
    expect(guards.length).toBe(1);
    const guard = guards[0]!;
    expect(guard.getAttribute("role")).toBe("alertdialog");
    expect(guard.getAttribute("aria-modal")).toBe("true");
    expect(root.getAttribute("data-lens")).toBe("knowledge");
    expect(container.hasAttribute("inert")).toBe(true);
    expect(document.querySelector('[data-sf-portal-kind="dialog"]')).toBeNull();
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toContain("〔H1测试标记甲〕");

    // focus trap wraps inside the three guard buttons
    const lastBtn = byId(document, "kb-leave-guard-save");
    lastBtn.focus();
    fireEvent.keyDown(byId(document, "kb-leave-guard"), { key: "Tab" });
    expect(document.activeElement).toBe(byId(document, "kb-leave-guard-continue"));
    fireEvent.keyDown(byId(document, "kb-leave-guard"), { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(lastBtn);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.querySelector('[data-testid="kb-leave-guard"]')).toBeNull();
    expect(container.hasAttribute("inert")).toBe(false);
    expect(root.getAttribute("data-lens")).toBe("knowledge");
    expect((byId(root, "kb-body-textarea") as HTMLTextAreaElement).value).toContain("〔H1测试标记甲〕");

    // 保存并离开 → real PUT, then leave; returning shows saved body & version
    clickLensTab(root, "关系图谱");
    expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull();
    fireEvent.click(byId(document, "kb-leave-guard-save"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("graph"));
    clickLensTab(root, "知识库");
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("〔H1测试标记甲〕"));
    expect(byId(root, "kb-version-chip").textContent).toBe("v4");

    // 放弃修改并离开 restores saved snapshot
    clickTabIn(root, "kb-mode-tabs", "编辑");
    setInputValue(byId(root, "kb-body-textarea"), "这段将被放弃〔H1放弃标记〕");
    clickLensTab(root, "记忆");
    expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull();
    fireEvent.click(byId(document, "kb-leave-guard-discard"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("memory"));
    clickLensTab(root, "知识库");
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("〔H1测试标记甲〕"));
    expect(byId(root, "kb-reader-body").textContent).not.toContain("〔H1放弃标记〕");
    expect(byId(root, "kb-save-status").getAttribute("data-dirty")).toBe("false");
  });

  it("5. 新建文档 while dirty is guarded with 保存并新建 / 放弃修改并新建 labels; cancel removes the fresh draft", async () => {
    server = createFixtureServer().install();
    const { root } = await renderKnowledgeReady(server);
    const countTreeDocs = () => root.querySelectorAll('[data-testid^="kb-doc-doc-"]').length;
    const originalTree = countTreeDocs();
    clickTabIn(root, "kb-mode-tabs", "编辑");
    setInputValue(byId(root, "kb-body-textarea"), "新建前未保存〔H2放弃分支〕");
    clickById(root, "kb-new-doc");

    const guard = byId(document, "kb-leave-guard");
    expect(guard.getAttribute("data-pending-kind")).toBe("new-doc");
    expect(byId(document, "kb-leave-guard-discard").textContent).toBe("放弃修改并新建");
    expect(byId(document, "kb-leave-guard-save").textContent).toBe("保存并新建");
    expect(maybeById(root, "kb-doc-doc-draft-1")).toBeNull();

    fireEvent.click(byId(document, "kb-leave-guard-discard"));
    await wf(() => expect(maybeById(root, "kb-doc-doc-draft-1")).not.toBeNull());
    expect(byId(root, "kb-title-input")).toHaveProperty("value", "未命名文档");
    expect(byId(root, "kb-save-status").textContent).toBe("未保存草稿");
    expect(byId(root, "kb-version-chip").textContent).toBe("未保存草稿");
    // no POST until explicit save
    expect(server.requestsOf("POST", "/n1/knowledge/docs").length).toBe(0);
    clickById(root, "kb-cancel-btn");
    expect(maybeById(root, "kb-doc-doc-draft-1")).toBeNull();
    expect(countTreeDocs()).toBe(originalTree);
    clickById(root, "kb-doc-doc-tiaose");
    await wf(() => expect(byId(root, "kb-version-chip").textContent).toBe("v3"));
    expect(byId(root, "kb-reader-body").textContent).not.toContain("〔H2放弃分支〕");

    // save branch: saves dirty doc then creates new temp draft; cancelling it restores the saved doc
    clickTabIn(root, "kb-mode-tabs", "编辑");
    setInputValue(byId(root, "kb-body-textarea"), "新建前先保存〔H2保存分支〕");
    clickById(root, "kb-new-doc");
    fireEvent.click(byId(document, "kb-leave-guard-save"));
    await wf(() => expect(root.querySelector('[data-testid^="kb-doc-doc-draft-"]')).not.toBeNull());
    expect(server.requestsOf("PUT", "/n1/knowledge/items/doc%3Adoc-tiaose").length).toBe(1);
    clickById(root, "kb-cancel-btn");
    await wf(() => expect(byId(root, "kb-doc-doc-tiaose").getAttribute("data-active")).toBe("true"));
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("〔H2保存分支〕"));
    expect(byId(root, "kb-version-chip").textContent).toBe("v4");
  });

  it("6. KnowledgeToolsDialog keeps Tab / Shift+Tab cycling inside its panel across the four tabs (0 escapes)", async () => {
    server = createFixtureServer().install();
    const rect = { x: 0, y: 0, width: 120, height: 28, top: 0, left: 0, right: 120, bottom: 28, toJSON: () => ({}) };
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(() => [rect] as unknown as DOMRectList);
    const { root } = await renderKnowledgeReady(server);
    clickById(root, "kb-tools-btn");
    clickById(document, "kb-menu-import");
    const panel = document.querySelector<HTMLElement>(".sf-dialog-panel");
    expect(panel).not.toBeNull();
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(1);
    const tabLabels = Array.from(byId(document, "kb-tools-tabs").querySelectorAll<HTMLButtonElement>('[role="tab"]')).map(
      (b) => (b.textContent ?? "").trim(),
    );
    expect(tabLabels).toEqual(["文件与导入", "修复断链", "检查本地文件", "回收站与断链"]);

    const focusableSelector =
      'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]';
    const listFocusables = (): HTMLElement[] =>
      Array.from(panel!.querySelectorAll<HTMLElement>(focusableSelector)).filter(
        (el) => el.tabIndex >= 0 && !el.hasAttribute("disabled") && !el.closest('[inert], [aria-hidden="true"]'),
      );
    const checkCycle = (): void => {
      const nodes = listFocusables();
      expect(nodes.length).toBeGreaterThanOrEqual(3);
      const first = nodes[0]!;
      const last = nodes[nodes.length - 1]!;
      last.focus();
      fireEvent.keyDown(last, { key: "Tab" });
      expect(document.activeElement).toBe(first);
      fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(last);
      for (let i = 0; i < nodes.length * 2 + 3; i += 1) {
        fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab" });
        expect(document.activeElement).not.toBe(document.body);
        expect(panel!.contains(document.activeElement)).toBe(true);
        expect(nodes.includes(document.activeElement as HTMLElement)).toBe(true);
      }
      for (let i = 0; i < nodes.length + 2; i += 1) {
        fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab", shiftKey: true });
        expect(document.activeElement).not.toBe(document.body);
        expect(panel!.contains(document.activeElement)).toBe(true);
      }
    };
    checkCycle();

    // Switching tabs re-queries focusables on every keypress; the loop still wraps inside the panel.
    for (const label of ["修复断链", "检查本地文件", "回收站与断链", "文件与导入"]) {
      const tab = Array.from(byId(document, "kb-tools-tabs").querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
        (b) => (b.textContent ?? "").trim() === label,
      )!;
      fireEvent.click(tab);
      checkCycle();
    }
    // once the async tab content arrives, the live query includes the newly rendered controls
    const tabRelink = Array.from(byId(document, "kb-tools-tabs").querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (b) => (b.textContent ?? "").trim() === "修复断链",
    )!;
    fireEvent.click(tabRelink);
    await wf(() => expect(maybeById(document, "broken-relink-bl1")).not.toBeNull());
    expect(listFocusables().length).toBeGreaterThanOrEqual(5);
    checkCycle();

    clickById(document, "kb-tools-close");
    await wf(() => expect(document.querySelector('[data-testid="kb-tools-body"]')).toBeNull());
    expect(document.querySelectorAll('[role="dialog"]').length).toBe(0);
  });

  it("7. zero character portraits, fifth credential lens mounts only on demand, explicit empty view & dark theme tokens", async () => {
    server = createFixtureServer().install();
    const { container, rerender } = render(<MemoryWorkspace />);
    const root = byId(container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-exhibit-title").textContent).toBe("封面的冷暖落点"));
    for (const lens of ["记忆", "知识库", "语料", "关系图谱"]) {
      clickLensTab(root, lens);
      await wf(() => expect(root.getAttribute("data-lens")).not.toBe(""));
      for (const img of Array.from(root.querySelectorAll("img"))) {
        const src = img.getAttribute("src") ?? "";
        expect(src).not.toMatch(/r2-she-|she-(loop|react|idle|stand)/i);
        expect(img.closest("[data-framed-art]")).not.toBeNull();
      }
    }
    // The fifth lens tab exists, but the credential library is never mounted while another lens is active.
    expect(lensTabs(root).map((t) => (t.textContent ?? "").trim())).toEqual(["记忆", "知识库", "语料", "关系图谱", "密码与凭证"]);
    expect(root.getAttribute("data-lens")).toBe("graph");
    expect(maybeById(root, "credential-lens")).toBeNull();
    expect(container.querySelector(".sf-library")).toBeNull();

    // Explicit empty state comes only from a genuinely empty live server (no sandbox seed
    // fallback, no fake "restore sample" switch). It is a still-life illustration, never a person.
    cleanup();
    server.uninstall();
    server = createEmptyServer().install();
    const emptyView = render(<MemoryWorkspace themeMode="dark" />);
    const ws = byId(emptyView.container, "memory-workspace");
    expect(ws.getAttribute("data-theme")).toBe("dark");
    expect(ws.hasAttribute("data-view-mode")).toBe(false);
    await wf(() => expect(maybeById(ws, "memory-empty-state")).not.toBeNull());
    const empty = byId(ws, "memory-empty-state");
    expect(empty.textContent).toContain("这里还没有收进记忆");
    const imgs = Array.from(empty.querySelectorAll("img"));
    expect(imgs.length).toBeGreaterThanOrEqual(1);
    expect(imgs.some((im) => (im.getAttribute("src") ?? "").includes("still-life"))).toBe(true);
    for (const im of imgs) {
      expect(im.closest("[data-framed-art]")).not.toBeNull();
      expect(im.getAttribute("src") ?? "").not.toMatch(/r2-she-|she-(loop|react|idle)/i);
    }
    expect(maybeById(ws, "restore-sample-btn")).toBeNull();
    expect(ws.textContent).not.toContain("封面的冷暖落点");
    expect(maybeById(ws, "proposal-empty")).not.toBeNull();
    emptyView.rerender(<MemoryWorkspace themeMode="light" />);
    expect(byId(emptyView.container, "memory-workspace").getAttribute("data-theme")).toBe("light");
    // Switching the host theme is the only theme control; there is no "empty/demo" view mode.
    emptyView.rerender(<MemoryWorkspace themeMode="dark" />);
    expect(byId(emptyView.container, "memory-workspace").getAttribute("data-theme")).toBe("dark");
  });

  it("8. static red-line self-check on all files in src/client/components/memory", () => {
    const bannedMix = new RegExp("color" + "-mix\\s*\\(", "i");
    const bannedShe = new RegExp("r2-" + "she-");
    const bannedSelectTag = new RegExp("<" + "select[\\s>]");
    const bannedSmallTag = new RegExp("<" + "small[\\s>]");
    const bannedDataImg = new RegExp("data:" + "image");
    const bannedTabNames = new RegExp("工作线|您");
    const bannedInitial = new RegExp("INITIAL_|from\\s+[\"']\\./data");
    const credentialCopyFiles = ["CredentialLens.tsx", "MemoryWorkspace.tsx", "credentialStyles.ts", "types.ts"];

    const files = readdirSync(MEM_DIR).filter((f) => /\.(?:ts|tsx)$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(14);
    for (const f of files) {
      const text = readFileSync(join(MEM_DIR, f), "utf8");
      expect(bannedMix.test(text), `${f}: banned CSS mixing`).toBe(false);
      expect(bannedShe.test(text), `${f}: character portrait`).toBe(false);
      expect(bannedSelectTag.test(text), `${f}: native select`).toBe(false);
      expect(bannedSmallTag.test(text), `${f}: small tag`).toBe(false);
      expect(bannedDataImg.test(text), `${f}: inline data image`).toBe(false);
      expect(bannedTabNames.test(text), `${f}: forbidden wording`).toBe(false);
      expect(bannedInitial.test(text), `${f}: sandbox seed data reference`).toBe(false);
      // Credential wording is allowed only in the authorized credential-lens files (never the other lenses).
      if (/密码|凭证/.test(text)) expect(credentialCopyFiles, `${f}: credential wording outside the credential lens`).toContain(f);
    }
    for (const styleFile of ["styles.ts", "credentialStyles.ts"]) {
      const css = readFileSync(join(MEM_DIR, styleFile), "utf8");
      for (const m of css.matchAll(/font-size:\s*([\d.]+)px/g)) {
        expect(Number(m[1]), `${styleFile}: font-size ${m[0]} must be >= 15px`).toBeGreaterThanOrEqual(15);
      }
    }
    // mutation self-proof: the red-line regexes would catch a real violation
    expect(bannedMix.test("color-mix(in srgb, red, blue)")).toBe(true);
    expect(bannedSmallTag.test("<small>bad</small>")).toBe(true);
  });
});
