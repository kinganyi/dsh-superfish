// @vitest-environment jsdom
/**
 * PM integration regression guards — closeout of cross-family re-review findings (Yellow N1/N2/N3 + token order).
 * Mutation-proven in scripts/.tmp/verify_pm_yellow_guards.py (revert fix -> these tests must go red).
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LibraryManagerModal } from "../src/client/library-core/LibraryManagerModal.tsx";
import { resetLibraryStores } from "../src/client/library-core/store.ts";
import { LibraryEditor } from "../src/client/pages/projects/LibraryEditor.tsx";
import ProjectFollowPage from "../src/client/stage-n1/project-follow/index.tsx";
import { ArtifactReviewDialog } from "../src/client/stage-n1/project-follow/artifact-review.tsx";
import { InlineConfirmButton, SfConfirmAction } from "../src/client/components/Primitives.tsx";
import type { W3ArtifactView } from "../src/client/stage-n1/project-follow/w3-client.ts";

if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
if (typeof globalThis.IntersectionObserver === "undefined") {
  globalThis.IntersectionObserver = class {
    readonly root = null;
    readonly rootMargin = "0px";
    readonly thresholds = [0];
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  } as unknown as typeof IntersectionObserver;
}

afterEach(() => {
  cleanup();
  resetLibraryStores();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const TS = "2026-12-28T00:00:00.000Z";
const SHA = "b".repeat(64);

function baseItem(id: string, title: string, location: string, over: Record<string, unknown> = {}) {
  return {
    id, kind: "document", title, location, state: "active",
    account: "", note: "", environment: "", version: 1, source: "owner", sessionId: null, botId: null,
    updatedAt: TS, links: [], ...over,
  };
}

function librarySnapshot(extraItems: Record<string, unknown>[] = []) {
  return {
    projects: [{ projectId: "p1", name: "项目一" }],
    members: [],
    supported: true,
    sources: [{ kind: "vault" as const, id: "v1", title: "来源甲目录", location: "D:/素材/来源甲", visible: true }],
    items: [baseItem("m1", "测试资料", "docs/a.md"), ...extraItems],
  };
}

function envelope(data: unknown) {
  return JSON.stringify({ ok: true, data, error: null, meta: { ts: "", durationMs: 0 } });
}

function artifactView(deliveryId: string): W3ArtifactView {
  return {
    deliveryId, outcomeId: "o-g", outcomeName: "审阅目标", groupId: "g-g", versionLabel: "第 1 版",
    kind: "file", title: "文本稿", summary: "", createdAt: "2026-01-01T00:00:00Z", byBotName: null, bySessionUid: "su1",
    accepted: true, acceptedVersionId: deliveryId,
    snapshot: { snapshotSha256: SHA, originalSha256: SHA, sizeBytes: 42, mtimeMs: 1, summary: {} }, drift: "current",
    preview: {
      kind: "text", previewQuality: "native", notice: null, format: "markdown", text: "# 标题\n正文",
      lineStarts: [0, 7], lineCount: 2, byteLength: 42, truncated: false,
    },
    annotations: [], adoptedFrom: [],
  };
}

function artifactClient(deliveryId: string, addFn?: () => Promise<unknown>) {
  return {
    listArtifactVersions: vi.fn(async () => ({
      outcomes: [{
        outcomeId: "o-g", outcomeName: "审阅目标", acceptedVersionId: deliveryId,
        versions: [{
          deliveryId, groupId: "g-g", versionLabel: "第 1 版", kind: "file", title: "文本稿",
          createdAt: "", byBotName: null, bySessionUid: "su1", ordinal: 1, accepted: true,
          snapshot: { snapshotSha256: SHA, sizeBytes: 42 }, previewKind: "text",
        }],
      }],
    })),
    getArtifactView: vi.fn(async () => artifactView(deliveryId)),
    captureArtifactSnapshot: vi.fn(async () => ({ created: true })),
    addArtifactAnnotation: vi.fn(addFn ?? (async () => ({ item: {} }))),
    reviewArtifactAnnotation: vi.fn(async () => ({ item: {} })),
  };
}

const workspaceStub = () => ({
  client: {}, data: { outcomes: [] }, patch: vi.fn(), busy: false,
  run: async (work: () => Promise<void>) => { await work(); },
}) as never;

describe("PM integration closeout guards", () => {
  it("N1: confirm-reference form keeps 重新选择 button clickable after source selection sets dirty", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_i: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") throw new Error("no POST expected");
      return { ok: true, status: 200, text: async () => envelope(librarySnapshot()) };
    }));
    render(<LibraryManagerModal open projectId="p1" projectName="项目一" onClose={() => {}} />);
    await screen.findAllByText("测试资料");
    fireEvent.click(screen.getByRole("button", { name: /引用已有/ }));
    fireEvent.click(await screen.findByRole("button", { name: /来源甲目录/ }));

    expect(await screen.findByPlaceholderText("写一个容易找到的名字")).toBeTruthy();
    const reselect = screen.getByRole("button", { name: "重新选择" });
    fireEvent.click(reselect);
    // Picker reopens and choosing again works
    fireEvent.click(await screen.findByRole("button", { name: /来源甲目录/ }));
    const title = await screen.findByPlaceholderText("写一个容易找到的名字") as HTMLInputElement;
    expect(title.value).toBe("来源甲目录");
  });

  it("N2: credential direct-link card does not set form dirty, so backing out and Esc/list-close does not false-confirm discard", async () => {
    const cred = baseItem("cred-1", "生产数据库密钥", "https://vault/secret", { kind: "credential", account: "app_svc", environment: "prod", links: [] });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => envelope(librarySnapshot([cred])) })));
    const handleRef: { current: import("../src/client/pages/projects/LibraryEditor.tsx").LibraryEditorHandle | null } = { current: null };
    const cancel = vi.fn();
    render(<LibraryEditor mode={{ type: "reference" }} projectId="p1" projectName="项目一"
      data={librarySnapshot() as never} busy={false} error={null} cancel={cancel} submit={() => {}} handleRef={handleRef} />);

    fireEvent.click(screen.getByRole("button", { name: "凭据库" }));
    fireEvent.click(await screen.findByRole("button", { name: /生产数据库密钥/ }));
    expect(await screen.findByRole("button", { name: "引用到当前项目" })).toBeTruthy();

    // Back out of credential confirmation card to picker list
    fireEvent.click(screen.getByRole("button", { name: "重新选择" }));
    await screen.findByRole("button", { name: /生产数据库密钥/ });

    // dirty must be false and requestClose("list") must NOT open discard confirm
    expect(handleRef.current?.dirty).toBe(false);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByText("放弃未保存的修改？")).toBeNull();
  });

  it("N3: annotation POST in-flight compare-and-clear keeps extra characters typed while saving, and clears unchanged draft", async () => {
    const d1 = "deliv-n3";
    // Part A: user types more while POST is in flight -> extra text must survive
    let releaseFirst!: (v: unknown) => void;
    const clientA = artifactClient(d1, () => new Promise((resolve) => { releaseFirst = resolve; }));
    const first = render(<ArtifactReviewDialog open onClose={() => {}} projectId="p-n3" outcomes={[]} initialDeliveryId={d1}
      workspace={workspaceStub()} client={clientA as never} />);
    const ta1 = await screen.findByLabelText("批注内容") as HTMLTextAreaElement;
    fireEvent.change(ta1, { target: { value: "第一段意见" } });
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));
    await waitFor(() => expect(clientA.addArtifactAnnotation).toHaveBeenCalledTimes(1));

    fireEvent.change(ta1, { target: { value: "第一段意见；再补充一句在途新内容" } });
    await act(async () => {
      releaseFirst({ item: {} });
      await new Promise(r => setTimeout(r, 30));
    });
    expect((screen.getByLabelText("批注内容") as HTMLTextAreaElement).value).toBe("第一段意见；再补充一句在途新内容");
    first.unmount();

    // Remount must restore the unsaved extra text from cache
    const clientB = artifactClient(d1);
    const second = render(<ArtifactReviewDialog open onClose={() => {}} projectId="p-n3" outcomes={[]} initialDeliveryId={d1}
      workspace={workspaceStub()} client={clientB as never} />);
    const ta2 = await screen.findByLabelText("批注内容") as HTMLTextAreaElement;
    expect(ta2.value).toBe("第一段意见；再补充一句在途新内容");

    // Part B: submit with no extra typing during flight -> textarea and cache clear normally
    fireEvent.click(screen.getByRole("button", { name: "添加批注" }));
    await waitFor(() => expect(clientB.addArtifactAnnotation).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByLabelText("批注内容") as HTMLTextAreaElement).value).toBe(""));
    second.unmount();
  });

});

describe("O-5 data-sf-cap lives directly on clickable trigger buttons", () => {
  beforeEach(() => {
    // jsdom default getBoundingClientRect returns width:0 which triggers ConfirmPopover's out-of-view auto-dismiss guard.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      x: 100, y: 100, width: 140, height: 32, top: 100, left: 100, bottom: 132, right: 240, toJSON() { return {}; },
    } as DOMRect);
  });

  it("fn.publish cap element itself is a <button> and clicking the node directly opens and runs publish confirm", async () => {
    const onPublish = vi.fn(async () => {});
    render(<InlineConfirmButton capKind="fn.publish" label="发布此版本" confirmLabel="确认发布" onConfirm={onPublish} />);
    const capNode = document.querySelector('[data-sf-cap="fn.publish"]') as HTMLButtonElement | null;
    expect(capNode).not.toBeNull();
    expect(capNode!.tagName).toBe("BUTTON");
    expect(capNode!.textContent).toBe("发布此版本");
    fireEvent.click(capNode!);
    expect(capNode!.getAttribute("aria-expanded")).toBe("true");
    // ConfirmPopover uses native <span popover="manual"> which jsdom treats as hidden to getByRole without showPopover top-layer
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    fireEvent.click(screen.getByText("确认发布", { selector: "button" }));
    await waitFor(() => expect(onPublish).toHaveBeenCalledTimes(1));
  });

  it("bot.writer.takeover cap element itself is a <button> and clicking the node directly opens takeover confirm", async () => {
    const onTakeover = vi.fn(async () => {});
    render(<SfConfirmAction capKind="bot.writer.takeover" label="接管编辑权限" confirmLabel="确认接管" onConfirm={onTakeover} />);
    const capNode = document.querySelector('[data-sf-cap="bot.writer.takeover"]') as HTMLButtonElement | null;
    expect(capNode).not.toBeNull();
    expect(capNode!.tagName).toBe("BUTTON");
    expect(capNode!.textContent).toBe("接管编辑权限");
    fireEvent.click(capNode!);
    expect(capNode!.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    fireEvent.click(screen.getByText("确认接管", { selector: "button" }));
    await waitFor(() => expect(onTakeover).toHaveBeenCalledTimes(1));
  });

});

describe("PM O-7 project dialogs put primary action in SfDialog footer with <=1 primary", () => {
  function pfClient() {
    return {
      listProjects: vi.fn(async () => [{ id: "p1", name: "封版项目", description: "", rootPaths: [], archived: false, updatedAt: TS, sessionCount: 1,
        outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 }, goalContent: "旧目标", goalVersion: 2 }]),
      getProject: vi.fn(async () => ({ id: "p1", name: "封版项目", description: "", rootPaths: [], archived: false, updatedAt: TS, sessionCount: 1,
        outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 }, goalContent: "旧目标", goalVersion: 2 })),
      listProjectSessions: vi.fn(async () => [{ sessionUid: "s1", name: "统筹会话", botName: "制片", hostSessionId: "h1", botId: "b1", roleTitle: "制作",
        status: "idle", roleKey: "worker", locationGroup: "local", deviceId: null, executorKind: "dsh", executorModel: "m1",
        shareRule: "confirm_each", membershipId: "mm1" }]),
      getProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
      listOutcomes: vi.fn(async () => []),
      listBots: vi.fn(async () => [{ botId: "b1", name: "制片", description: null, avatarUrl: null }]),
      listCandidateSessions: vi.fn(async () => [{ hostSessionId: "c1", title: "候选", cwd: "D:/c1" }]),
      getExecutorCatalog: vi.fn(async () => [{ group: "local", deviceId: null, label: "本设备", online: true, executors: [{ kind: "dsh", label: "原生", models: ["m1"], available: true }] }]),
      saveProjectGoal: vi.fn(async () => ({ version: 3 })),
      saveProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
      updateProjectSession: vi.fn(async () => ({})),
      bindProjectSessions: vi.fn(async () => []),
      unbindProjectSession: vi.fn(async () => ({})),
    };
  }

  it("项目目标 footer contains 保存目标 (<=1 primary) and clicking it saves edited goal via form association", async () => {
    const client = pfClient();
    render(<ProjectFollowPage client={client as never} />);
    await screen.findByRole("button", { name: "项目目标" });
    fireEvent.click(screen.getByRole("button", { name: "项目目标" }));
    const dialog = await screen.findByRole("dialog");
    const foot = dialog.querySelector("footer.sf-dialog-foot") as HTMLElement | null;
    expect(foot).not.toBeNull();
    const saveBtn = within(foot!).getByRole("button", { name: "保存目标" });
    expect(foot!.contains(saveBtn)).toBe(true);
    expect(dialog.querySelectorAll(".sf-btn-primary, .pf-primary").length).toBeLessThanOrEqual(1);
    fireEvent.change(screen.getByLabelText(/目标正文/), { target: { value: "总装后的新目标正文" } });
    await waitFor(() => expect((saveBtn as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(saveBtn);
    await waitFor(() => expect(client.saveProjectGoal).toHaveBeenCalledWith("p1", "总装后的新目标正文"));
  });

  it("项目会话 footer contains session save button in editor mode and <=1 primary", async () => {
    const client = pfClient();
    render(<ProjectFollowPage client={client as never} />);
    fireEvent.click(await screen.findByRole("button", { name: "项目会话" }));
    const dialog = await screen.findByRole("dialog");
    // Switch to a specific session row so editor shows instead of binding panel
    const editorEntry = await within(dialog).findByLabelText(/位置与执行代理/, undefined, { timeout: 5000 });
    expect(editorEntry).toBeTruthy();
    const foot = dialog.querySelector("footer.sf-dialog-foot") as HTMLElement | null;
    expect(foot).not.toBeNull();
    expect(foot!.contains(within(foot!).getByRole("button", { name: "保存会话设置" }))).toBe(true);
    expect(dialog.querySelectorAll(".sf-btn-primary, .pf-primary").length).toBeLessThanOrEqual(1);
  });
});
