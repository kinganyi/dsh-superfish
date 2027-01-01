// @vitest-environment jsdom
/**
 * Night-PA blind-review fix (FIX-PA-BR) — dedicated tests for the PRIVATE fixes:
 *  - O3: dialog-hosted library feedback must render inside the SfDialog DOM (never the outer
 *        FeedbackLayer stack that sits under the z-index:1200 dialog backdrop); works without FeedbackLayer.
 *  - Y2: choosing a reference source sets dirty=true before the confirm form (Esc/× must guard).
 *  - Y5: suggestTitleFromLocation boundaries + clearing a hand-typed title restores auto-suggestions.
 *  - Y6: an unsubmitted artifact annotation draft survives unmount/remount, isolated per delivery,
 *        cleared after a successful submit.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeedbackLayer } from "../src/client/components/Feedback.tsx";
import { LibraryManagerModal } from "../src/client/library-core/LibraryManagerModal.tsx";
import { resetLibraryStores } from "../src/client/library-core/store.ts";
import { CredentialLibrary } from "../src/client/pages/projects/ProjectLibrary.tsx";
import { LibraryEditor } from "../src/client/pages/projects/LibraryEditor.tsx";
import { suggestTitleFromLocation } from "../src/client/pages/projects/libraryView.ts";
import { ArtifactReviewDialog } from "../src/client/stage-n1/project-follow/artifact-review.tsx";
import type { W3ArtifactView } from "../src/client/stage-n1/project-follow/w3-client.ts";

afterEach(() => {
  cleanup();
  resetLibraryStores();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const TS = "2026-12-28T00:00:00.000Z";

function baseItem(id: string, title: string, location: string, over: Record<string, unknown> = {}) {
  return {
    id, kind: "document", title, location, state: "active",
    account: "", note: "", environment: "", version: 1, source: "owner", sessionId: null, botId: null,
    updatedAt: TS, links: [], ...over,
  };
}

function librarySnapshot() {
  return {
    projects: [{ projectId: "p1", name: "项目一" }],
    members: [],
    supported: true,
    sources: [{ kind: "vault" as const, id: "v1", title: "来源甲目录", location: "D:/素材/来源甲", visible: true }],
    items: [baseItem("m1", "测试资料", "docs/a.md")],
  };
}

function envelope(data: unknown) {
  return JSON.stringify({ ok: true, data, error: null, meta: { ts: "", durationMs: 0 } });
}

function errorEnvelope(code: string, message: string) {
  return JSON.stringify({ ok: false, data: null, error: { code, message }, meta: { ts: "", durationMs: 0 } });
}

function stubSaveFailure(status: number, code: string, message: string) {
  let posts = 0;
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if ((init?.method ?? "GET").toUpperCase() === "POST") {
      posts++;
      return { ok: false, status, text: async () => errorEnvelope(code, message) };
    }
    return { ok: true, status: 200, text: async () => envelope(librarySnapshot()) };
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, posts: () => posts };
}

function fillNewItem(title: string, location = "D:/作品/未保存草稿.md") {
  fireEvent.change(screen.getByPlaceholderText("写一个容易找到的名字"), { target: { value: title } });
  fireEvent.change(screen.getByPlaceholderText("本地目录或远程文件路径"), { target: { value: location } });
  return screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
}

/** Ancestor that would make a feedback card/control unreachable; tests never remove inert/aria-hidden. */
function blockedAncestor(node: HTMLElement): string | null {
  for (let cur: Element | null = node; cur && cur !== document.documentElement; cur = cur.parentElement) {
    if (cur.hasAttribute("inert")) return `[inert] on <${cur.tagName.toLowerCase()}>`;
    if (cur.getAttribute("aria-hidden") === "true") return `[aria-hidden=true] on <${cur.tagName.toLowerCase()}>`;
    if (cur.hasAttribute("hidden")) return `[hidden] on <${cur.tagName.toLowerCase()}>`;
    if (cur instanceof HTMLElement && (cur.style.display === "none" || cur.style.visibility === "hidden")) {
      return `inline hidden style on <${cur.tagName.toLowerCase()}>`;
    }
  }
  return null;
}

/**
 * SfDialog supplies its own inner FeedbackLayer inside the panel (SfDialog.tsx:539), so floating cards
 * portal into the dialog's own .sf-feedback-stack (inside role=dialog), never into the modal-locked
 * outer page layer. Proves real modal lock is active, card is inside this dialog, and has no
 * inert/aria-hidden/hidden ancestor (nothing unlocked or removed by the test).
 */
function assertDialogCardReachable(dialog: HTMLElement, card: HTMLElement): void {
  expect(document.body.getAttribute("data-sf-modal-open")).toBe("true");
  const portalRoot = card.closest("[data-sf-portal-root]");
  expect(portalRoot, "card must be portaled into the dialog portal root").toBeTruthy();
  const backgroundLocked = Array.from(document.body.children).some(
    (el) => el !== portalRoot && el.hasAttribute("inert") && el.getAttribute("aria-hidden") === "true",
  );
  expect(backgroundLocked, "modal background must remain inert + aria-hidden").toBe(true);
  expect(dialog.contains(card)).toBe(true);
  const stack = card.closest(".sf-feedback-stack");
  expect(stack).toBeTruthy();
  expect(stack!.closest('[role="dialog"]')).toBe(dialog);
  expect(blockedAncestor(card)).toBeNull();
  for (const s of Array.from(document.querySelectorAll<HTMLElement>(".sf-feedback-stack"))) {
    if (!dialog.contains(s)) expect(s.querySelector(".sf-feedback")).toBeNull();
  }
}

function assertDialogControlReachable(dialog: HTMLElement, control: HTMLButtonElement): void {
  expect(dialog.contains(control)).toBe(true);
  expect(blockedAncestor(control)).toBeNull();
  expect(control.tagName).toBe("BUTTON");
  expect(control.disabled).toBe(false);
  expect(control.tabIndex).toBeGreaterThanOrEqual(0);
  control.focus();
  expect(document.activeElement).toBe(control);
}

describe("BR-PA-O3 dialog-hosted library feedback stays inside the dialog DOM", () => {
  it("HTTP 409 VERSION_CONFLICT shows the backend message as an inline alert inside the dialog, keeps the draft and does not retry", async () => {
    const { posts } = stubSaveFailure(409, "VERSION_CONFLICT", "资料版本冲突请刷新");
    const onClose = vi.fn();
    render(<FeedbackLayer>
      <LibraryManagerModal open projectId="p1" projectName="项目一" initialNew onClose={onClose} />
    </FeedbackLayer>);
    await screen.findAllByText("测试资料");
    const save = fillNewItem("未保存草稿名");
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    const dialog = await screen.findByRole("dialog");
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("资料版本冲突请刷新");
    // Draft survives, dialog stays open, no automatic retry.
    expect((screen.getByPlaceholderText("写一个容易找到的名字") as HTMLInputElement).value).toBe("未保存草稿名");
    expect((screen.getByPlaceholderText("本地目录或远程文件路径") as HTMLInputElement).value).toBe("D:/作品/未保存草稿.md");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(posts()).toBe(1));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(posts()).toBe(1);
    // Floating danger card in the dialog's OWN FeedbackLayer stack — never in the modal-inert outer page stack.
    const card = alert.closest(".sf-feedback") as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.getAttribute("data-tone")).toBe("danger");
    assertDialogCardReachable(dialog, card);
    expect(document.querySelector(".sf-library-inline-notice")).toBeNull();
    expect(card.closest(".sf-dialog-body")).toBeNull();
    // Failure card does not vanish on its own; user closes it via a real, focusable button inside the dialog.
    const closeBtn = within(card).getByRole("button", { name: "关闭提示" }) as HTMLButtonElement;
    assertDialogControlReachable(dialog, closeBtn);
    fireEvent.click(closeBtn);
    await waitFor(() => expect(document.querySelector(".sf-feedback")).toBeNull());
    expect(document.querySelector(".sf-feedback-stack")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(posts()).toBe(1);
  });

  it("HTTP 500 DB_WRITE_FAILED is visible inside the dialog even without any FeedbackLayer ancestor", async () => {
    const { posts } = stubSaveFailure(500, "DB_WRITE_FAILED", "磁盘写入失败未保存");
    render(<LibraryManagerModal open projectId="p1" projectName="项目一" initialNew onClose={vi.fn()} />);
    await screen.findAllByText("测试资料");
    expect(document.querySelector(".sf-feedback-stack")).toBeNull();
    const save = fillNewItem("未保存草稿名");
    fireEvent.click(save);
    const dialog = screen.getByRole("dialog");
    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("磁盘写入失败未保存");
    expect((screen.getByPlaceholderText("写一个容易找到的名字") as HTMLInputElement).value).toBe("未保存草稿名");
    expect(dialog.textContent).toContain("新增项目资料");
    expect(posts()).toBe(1);
    // Works without an outer FeedbackLayer because SfDialog provides its own inner layer: all stacks
    // (and the alert card) are inside the dialog, and no inline banner pushes the editor layout.
    const card = alert.closest(".sf-feedback") as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.getAttribute("data-tone")).toBe("danger");
    assertDialogCardReachable(dialog, card);
    const stacks = Array.from(document.querySelectorAll<HTMLElement>(".sf-feedback-stack"));
    expect(stacks.length).toBeGreaterThan(0);
    for (const s of stacks) expect(dialog.contains(s)).toBe(true);
    expect(document.querySelector(".sf-library-inline-notice")).toBeNull();
    expect(card.closest(".sf-dialog-body")).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(document.querySelector(".sf-feedback")).toBe(card);
    expect(posts()).toBe(1);
  });

  it("a successful POST {saved:true,id} shows 已保存 as an inline status inside the dialog and restores the list actions", async () => {
    const saved = baseItem("m-new", "新资料", "D:/作品/新资料.md");
    let posts = 0;
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        posts++;
        expect(JSON.parse(String(init?.body))).toMatchObject({ action: "save", projectId: "p1", input: { title: "新资料" } });
        return { ok: true, status: 200, text: async () => envelope({ saved: true, id: "m-new" }) };
      }
      return { ok: true, status: 200, text: async () => envelope({ ...librarySnapshot(), items: [baseItem("m1", "测试资料", "docs/a.md"), saved] }) };
    }));
    render(<LibraryManagerModal open projectId="p1" projectName="项目一" initialNew onClose={vi.fn()} />);
    await screen.findAllByText("测试资料");
    const save = fillNewItem("新资料", "D:/作品/新资料.md");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fireEvent.click(save);
      const dialog = await screen.findByRole("dialog");
      const notice = await within(dialog).findByText("已保存");
      expect(notice.closest('[role="status"]')).toBeTruthy();
      const card = notice.closest(".sf-feedback") as HTMLElement;
      expect(card).toBeTruthy();
      expect(card.getAttribute("data-tone")).toBe("ok");
      assertDialogCardReachable(dialog, card);
      expect(document.querySelector(".sf-library-inline-notice")).toBeNull();
      expect(card.closest(".sf-dialog-body")).toBeNull();
      expect(posts).toBe(1);
      // Editor closed after the real saved shape; save button left the footer and the list is usable again.
      await waitFor(() => expect(screen.queryByRole("button", { name: "保存" })).toBeNull());
      const add = await within(dialog).findByRole("button", { name: /新增资料/ }) as HTMLButtonElement;
      expect(add.disabled).toBe(false);
      expect(dialog.textContent).toContain("新资料");
      // Transient success auto-dismiss (4.2s–12s window) with clean lazy-stack removal; dialog/list stay.
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(card.isConnected).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(12_100); });
      expect(document.querySelector(".sf-feedback")).toBeNull();
      expect(document.querySelector(".sf-feedback-stack")).toBeNull();
      expect(dialog.isConnected).toBe(true);
      expect(posts).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("non-modal embedded CredentialLibrary keeps using the page FeedbackLayer stack for its alert", async () => {
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      // R-42: SfLoading 挂载时会静默 GET /loading-tips，与资料接口分开路由，不消耗资料请求计数。
      if (String(input).includes("/loading-tips")) {
        return { ok: false, status: 404, text: async () => errorEnvelope("NOT_FOUND", "not found") };
      }
      calls++;
      if (calls === 1) return { ok: true, status: 200, text: async () => envelope(librarySnapshot()) };
      return { ok: false, status: 500, text: async () => errorEnvelope("DB_READ_FAILED", "读取资料失败") };
    }));
    render(<FeedbackLayer><CredentialLibrary /></FeedbackLayer>);
    await screen.findAllByText("测试资料");
    fireEvent.click(screen.getByRole("button", { name: "刷新资料" }));
    await waitFor(() => expect(document.querySelector(".sf-feedback-stack [role='alert']")?.textContent).toContain("读取资料失败"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("BR-PA-Y2 choosing a reference source sets dirty before the confirm form", () => {
  it("Esc and × on the confirm-reference form ask to discard instead of silently closing the library dialog", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") throw new Error("unexpected POST during Y2 guard test");
      return { ok: true, status: 200, text: async () => envelope(librarySnapshot()) };
    }));
    const onClose = vi.fn();
    render(<LibraryManagerModal open projectId="p1" projectName="项目一" onClose={onClose} />);
    await screen.findAllByText("测试资料");
    fireEvent.click(screen.getByRole("button", { name: /引用已有/ }));
    fireEvent.click(await screen.findByRole("button", { name: /来源甲目录/ }));
    const title = await screen.findByPlaceholderText("写一个容易找到的名字") as HTMLInputElement;
    expect(title.value).toBe("来源甲目录");
    expect(document.querySelector(".sfl-back-list")).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    await screen.findByText("放弃未保存的修改？");
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getAllByRole("dialog")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
    expect((screen.getByPlaceholderText("写一个容易找到的名字") as HTMLInputElement).value).toBe("来源甲目录");

    // The dialog's × goes through the same dirty guard.
    const closeButton = document.querySelector(".sf-dialog-close") as HTMLElement;
    fireEvent.click(closeButton);
    await screen.findByText("放弃未保存的修改？");
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
    expect((screen.getByPlaceholderText("写一个容易找到的名字") as HTMLInputElement).value).toBe("来源甲目录");
  });
});

describe("BR-PA-Y5 title suggestion boundaries and clearing the hand-typed title", () => {
  it("strips query/hash on local paths, ignores dot segments and names drive roots safely", () => {
    expect(suggestTitleFromLocation("D:/a/b?x=1")).toBe("b");
    expect(suggestTitleFromLocation("D:/a/b.md#frag")).toBe("b");
    expect(suggestTitleFromLocation("D:/a/..")).toBe("a");
    expect(suggestTitleFromLocation("D:/a/./")).toBe("a");
    expect(suggestTitleFromLocation("D:/..")).toBe("D盘");
    expect(suggestTitleFromLocation(".")).toBe("");
    expect(suggestTitleFromLocation("..")).toBe("");
    expect(suggestTitleFromLocation("C:\\")).toBe("C盘");
    expect(suggestTitleFromLocation("C:")).toBe("C盘");
  });

  it("keeps the already-correct cases intact", () => {
    expect(suggestTitleFromLocation("D:/作品/")).toBe("作品");
    expect(suggestTitleFromLocation("\\\\server\\share\\")).toBe("share");
    expect(suggestTitleFromLocation("https://example.com/a%20b.pdf?x=1#frag")).toBe("a b");
    expect(suggestTitleFromLocation("%E4%B8%AD%E6%96%87.md")).toBe("中文");
    expect(suggestTitleFromLocation("D:/.gitignore")).toBe(".gitignore");
    expect(suggestTitleFromLocation("")).toBe("");
    expect(Array.from(suggestTitleFromLocation("D:/" + "长".repeat(120) + ".txt")).length).toBeLessThanOrEqual(80);
  });

  it("clearing (or blanking) a hand-typed title lets later location edits suggest the title again", () => {
    render(<LibraryEditor mode={{ type: "new" }} projectId="p1" projectName="项目一"
      data={librarySnapshot() as never} busy={false} error={null} cancel={() => {}} submit={vi.fn()} inlineFooter />);
    const name = screen.getByPlaceholderText("写一个容易找到的名字") as HTMLInputElement;
    const location = screen.getByPlaceholderText("本地目录或远程文件路径") as HTMLInputElement;
    fireEvent.change(location, { target: { value: "D:/作品/封面海报-v3.psd" } });
    expect(name.value).toBe("封面海报-v3");
    // A non-blank hand-typed title stays protected.
    fireEvent.change(name, { target: { value: "主视觉定稿" } });
    fireEvent.change(location, { target: { value: "D:/作品/封面海报-v4.psd" } });
    expect(name.value).toBe("主视觉定稿");
    // Blanking the title returns to automatic suggestions.
    fireEvent.change(name, { target: { value: "   " } });
    fireEvent.change(location, { target: { value: "D:/作品/封面海报-v5.psd" } });
    expect(name.value).toBe("封面海报-v5");
    // Clearing to empty works the same way.
    fireEvent.change(name, { target: { value: "" } });
    fireEvent.change(location, { target: { value: "D:/作品/封面海报-v6.psd" } });
    expect(name.value).toBe("封面海报-v6");
  });
});

const SHA = "b".repeat(64);

function artifactView(deliveryId: string, title: string): W3ArtifactView {
  return {
    deliveryId, outcomeId: "o-y6", outcomeName: "成果审阅样本", groupId: "g-y6", versionLabel: "第 1 版",
    kind: "file", title, summary: "", createdAt: "2026-01-01T00:00:00Z", byBotName: null, bySessionUid: "su1",
    accepted: true, acceptedVersionId: deliveryId,
    snapshot: { snapshotSha256: SHA, originalSha256: SHA, sizeBytes: 42, mtimeMs: 1, summary: {} }, drift: "current",
    preview: {
      kind: "text", previewQuality: "native", notice: null, format: "markdown", text: "# 标题\n正文",
      lineStarts: [0, 7], lineCount: 2, byteLength: 42, truncated: false,
    },
    annotations: [], adoptedFrom: [],
  };
}

function artifactClient(views: Record<string, W3ArtifactView>) {
  return {
    listArtifactVersions: vi.fn(async () => ({
      outcomes: [{
        outcomeId: "o-y6", outcomeName: "成果审阅样本", acceptedVersionId: Object.keys(views)[0],
        versions: Object.entries(views).map(([deliveryId, view], i) => ({
          deliveryId, groupId: "g-y6", versionLabel: `第 ${i + 1} 版`, kind: "file", title: view.title,
          createdAt: "", byBotName: null, bySessionUid: "su1", ordinal: i + 1, accepted: i === 0,
          snapshot: { snapshotSha256: SHA, sizeBytes: 42 }, previewKind: "text",
        })),
      }],
    })),
    getArtifactView: vi.fn(async (_projectId: string, deliveryId: string) => views[deliveryId]!),
    captureArtifactSnapshot: vi.fn(async () => ({ created: true })),
    addArtifactAnnotation: vi.fn(async () => ({ item: {} })),
    reviewArtifactAnnotation: vi.fn(async () => ({ item: {} })),
  };
}

function workspaceStub() {
  return {
    client: {}, data: { outcomes: [] }, patch: vi.fn(), busy: false,
    run: async (work: () => Promise<void>) => { await work(); },
  } as never;
}

describe("BR-PA-Y6 artifact annotation draft survives unmount per delivery", () => {
  it("restores an unsubmitted draft for the same delivery, never leaks to another, and clears it after submit", async () => {
    const projectId = "p-y6";
    const d1 = "y6-delivery-a";
    const d2 = "y6-delivery-b";
    const views = { [d1]: artifactView(d1, "文本稿一"), [d2]: artifactView(d2, "文本稿二") };
    const client = artifactClient(views);
    const draftText = "写到一半的批注：第二段需要补数据";
    const openDialog = (deliveryId: string) => render(
      <ArtifactReviewDialog open onClose={() => {}} projectId={projectId} outcomes={[]} initialDeliveryId={deliveryId}
        workspace={workspaceStub()} client={client as never} />,
    );

    // 1. Type an unsubmitted draft, then unmount (showView closes the dialog).
    const first = openDialog(d1);
    const textarea = await screen.findByLabelText("批注内容") as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: draftText } });
    expect(textarea.value).toBe(draftText);
    first.unmount();

    // 2. Remount the same delivery: the draft is restored.
    const second = openDialog(d1);
    const restored = await screen.findByLabelText("批注内容") as HTMLTextAreaElement;
    expect(restored.value).toBe(draftText);
    second.unmount();

    // 3. Another delivery must not inherit the draft.
    const third = openDialog(d2);
    const other = await screen.findByLabelText("批注内容") as HTMLTextAreaElement;
    await waitFor(() => expect(client.getArtifactView).toHaveBeenCalledWith(projectId, d2));
    expect(other.value).toBe("");
    third.unmount();

    // 4. Remount d1, submit the restored draft successfully, then remount: the draft must not resurrect.
    const fourth = openDialog(d1);
    const pending = await screen.findByLabelText("批注内容") as HTMLTextAreaElement;
    expect(pending.value).toBe(draftText);
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));
    await waitFor(() => expect(client.addArtifactAnnotation).toHaveBeenCalledWith(projectId, d1, expect.any(Object), draftText));
    await waitFor(() => expect((screen.getByLabelText("批注内容") as HTMLTextAreaElement).value).toBe(""));
    fourth.unmount();

    openDialog(d1);
    const afterSubmit = await screen.findByLabelText("批注内容") as HTMLTextAreaElement;
    expect(afterSubmit.value).toBe("");
  });
});
