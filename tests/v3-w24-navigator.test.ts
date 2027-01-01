import { describe, expect, it, vi } from "vitest";
import type { SuperfishNavigator } from "../src/client/platform/navigator.ts";
import {
  createObjectNavigator,
  type ObjectRef,
  type ObjectNavigatorDeps,
} from "../src/client/navigation/object-navigator.ts";

function fakeNavigator() {
  const navigate = vi.fn();
  return {
    navigate,
    onNavigate: () => () => {},
  } as unknown as SuperfishNavigator & { navigate: ReturnType<typeof vi.fn> };
}

describe("ObjectNavigator · 按 kind 的直达分发", () => {
  it("project → openProject 回调；缺回调时回落 SuperfishNavigator.navigate", async () => {
    const openProject = vi.fn(() => true);
    const nav = createObjectNavigator({ openProject });
    const ref: ObjectRef = { kind: "project", id: "p1", view: "results", krId: "kr1" };
    expect(await nav.openObject(ref)).toBe(true);
    expect(openProject).toHaveBeenCalledWith(ref);

    const n = fakeNavigator();
    const fallback = createObjectNavigator({ navigator: n });
    expect(await fallback.openObject({ kind: "project", id: "p1", view: "workstreams" })).toBe(true);
    expect(n.navigate).toHaveBeenCalledWith({ type: "project", key: "p1", view: "workstreams" });
  });

  it("libraryItem → openLibraryItem({projectId,itemId})（对齐 LibraryManagerModal 的 itemId 参数）", async () => {
    const openLibraryItem = vi.fn(() => true);
    const nav = createObjectNavigator({ openLibraryItem });
    expect(await nav.openObject({ kind: "libraryItem", id: "item-9", projectId: "p1" })).toBe(true);
    expect(openLibraryItem).toHaveBeenCalledWith({ projectId: "p1", itemId: "item-9" });
    expect(await createObjectNavigator().openObject({ kind: "libraryItem", id: "i", projectId: "p1" })).toBe(false);
  });

  it("knowledgeDoc → openKnowledgeDoc(readerRef + 文档编号 + version + line)；缺回调回落 vault-doc target", async () => {
    const openKnowledgeDoc = vi.fn(() => true);
    const nav = createObjectNavigator({ openKnowledgeDoc });
    await nav.openObject({ kind: "knowledgeDoc", id: "doc-1", readerRef: "doc:doc-1", version: 3, line: 12 });
    expect(openKnowledgeDoc).toHaveBeenCalledWith({
      readerRef: "doc:doc-1",
      docId: "doc-1",
      version: 3,
      line: 12,
    });

    const n = fakeNavigator();
    const fallback = createObjectNavigator({ navigator: n });
    await fallback.openObject({ kind: "knowledgeDoc", id: "doc-1", version: 2, line: 5 });
    expect(n.navigate).toHaveBeenCalledWith({ type: "vault-doc", docId: "doc-1", version: 2, line: 5 });
  });

  it("memory / session / bot / delivery / artifact / proposal 都各有回调与 navigator 回落", async () => {
    const openMemory = vi.fn(() => true);
    const openSession = vi.fn(() => true);
    const openBot = vi.fn(() => true);
    const openDelivery = vi.fn(() => true);
    const openArtifact = vi.fn(() => true);
    const openProposal = vi.fn(() => true);
    const deps: ObjectNavigatorDeps = { openMemory, openSession, openBot, openDelivery, openArtifact, openProposal };
    const nav = createObjectNavigator(deps);
    await nav.openObject({ kind: "memory", id: "m1", readerRef: "mem:m1" });
    expect(openMemory).toHaveBeenCalledWith({ entryId: "m1", readerRef: "mem:m1" });
    await nav.openObject({ kind: "session", id: "s1", seq: 4 });
    expect(openSession).toHaveBeenCalledWith("s1", { seq: 4 });
    await nav.openObject({ kind: "bot", id: "b1", tab: "functions" });
    expect(openBot).toHaveBeenCalledWith({ botId: "b1", tab: "functions" });
    await nav.openObject({ kind: "delivery", id: "d1", projectId: "p1", krId: "k1" });
    expect(openDelivery).toHaveBeenCalledWith({ deliveryId: "d1", projectId: "p1", krId: "k1" });
    await nav.openObject({ kind: "artifact", id: "a1", versionId: "v2" });
    expect(openArtifact).toHaveBeenCalledWith({ artifactId: "a1", versionId: "v2" });
    await nav.openObject({ kind: "proposal", id: "pr1", tab: "evolution" });
    expect(openProposal).toHaveBeenCalledWith({ proposalId: "pr1", tab: "evolution" });

    const n = fakeNavigator();
    const fallback = createObjectNavigator({ navigator: n });
    await fallback.openObject({ kind: "memory", id: "m1" });
    await fallback.openObject({ kind: "session", id: "s1", seq: 2 });
    await fallback.openObject({ kind: "bot", id: "b1", tab: "overview" });
    await fallback.openObject({ kind: "delivery", id: "d1", projectId: "p1", krId: "k1" });
    await fallback.openObject({ kind: "artifact", id: "a1", versionId: "v2" });
    await fallback.openObject({ kind: "proposal", id: "pr1" });
    expect(n.navigate).toHaveBeenNthCalledWith(1, { type: "memory", entryId: "m1" });
    expect(n.navigate).toHaveBeenNthCalledWith(2, { type: "session", sessionId: "s1", seq: 2 });
    expect(n.navigate).toHaveBeenNthCalledWith(3, { type: "bot", botId: "b1", tab: "overview" });
    expect(n.navigate).toHaveBeenNthCalledWith(4, { type: "delivery", projectKey: "p1", krId: "k1", deliveryId: "d1" });
    expect(n.navigate).toHaveBeenNthCalledWith(5, { type: "artifact", artifactId: "a1", versionId: "v2" });
    expect(n.navigate).toHaveBeenNthCalledWith(6, { type: "proposal", proposalId: "pr1" });
  });

  it("outcome → 必须 openOutcome 回调（无 navigator target，无回调返回 false）", async () => {
    const openOutcome = vi.fn(() => true);
    const nav = createObjectNavigator({ openOutcome });
    expect(await nav.openObject({ kind: "outcome", id: "o1", projectId: "p1" })).toBe(true);
    expect(openOutcome).toHaveBeenCalledWith({ outcomeId: "o1", projectId: "p1" });
    expect(await createObjectNavigator().openObject({ kind: "outcome", id: "o1" })).toBe(false);
  });

  it("所有 kind 缺依赖回调时返回 false，不瞎跳", async () => {
    const nav = createObjectNavigator();
    const refs: ObjectRef[] = [
      { kind: "project", id: "p1" },
      { kind: "libraryItem", id: "i1", projectId: "p1" },
      { kind: "knowledgeDoc", id: "d1" },
      { kind: "memory", id: "m1" },
      { kind: "session", id: "s1" },
      { kind: "outcome", id: "o1" },
      { kind: "bot", id: "b1" },
      { kind: "delivery", id: "d1", projectId: "p1", krId: "k1" },
      { kind: "artifact", id: "a1" },
      { kind: "proposal", id: "pr1" },
    ];
    for (const ref of refs) expect(await nav.openObject(ref)).toBe(false);
  });
});

describe("ObjectNavigator · 返回现场栈", () => {
  it("多级前进与后退：每次 openObject 前压入 captureCurrent，goBack 逐级弹栈恢复，栈空 false", async () => {
    let current: ObjectRef = { kind: "project", id: "A" };
    const visited: string[] = [];
    const nav = createObjectNavigator({
      captureCurrent: async () => current,
      openProject: (ref) => {
        visited.push(ref.id);
        current = ref;
        return true;
      },
    });

    await nav.openObject({ kind: "project", id: "B" });
    await nav.openObject({ kind: "project", id: "C" });
    expect(nav.getHistory().map((ref) => ref.id)).toEqual(["A", "B"]);
    expect(nav.canGoBack()).toBe(true);

    expect(await nav.goBack()).toBe(true);
    expect(current.id).toBe("B");
    expect(nav.getHistory().map((ref) => ref.id)).toEqual(["A"]);
    expect(await nav.goBack()).toBe(true);
    expect(current.id).toBe("A");
    expect(nav.getHistory()).toEqual([]);
    expect(await nav.goBack()).toBe(false);
    expect(visited).toEqual(["B", "C", "B", "A"]);
  });

  it("无 captureCurrent 时不压栈，goBack 返回 false", async () => {
    const nav = createObjectNavigator({ openProject: () => true });
    expect(await nav.openObject({ kind: "project", id: "p1" })).toBe(true);
    expect(nav.getHistory()).toEqual([]);
    expect(await nav.goBack()).toBe(false);
  });

  it("失败与异常不污染返回栈（回调 false / throw 都返回 false）", async () => {
    const nav = createObjectNavigator({
      captureCurrent: () => ({ kind: "project", id: "A" }),
      openProject: () => false,
    });
    expect(await nav.openObject({ kind: "project", id: "B" })).toBe(false);
    expect(nav.getHistory()).toEqual([]);

    const throwing = createObjectNavigator({
      captureCurrent: () => ({ kind: "project", id: "A" }),
      openProject: () => {
        throw new Error("boom");
      },
    });
    expect(await throwing.openObject({ kind: "project", id: "B" })).toBe(false);
    expect(throwing.getHistory()).toEqual([]);
  });

  it("clearHistory 清空；同对象不压栈；非法 ref 返回 false", async () => {
    let current: ObjectRef = { kind: "project", id: "A" };
    const nav = createObjectNavigator({
      captureCurrent: () => current,
      openProject: (ref) => {
        current = ref;
        return true;
      },
    });
    await nav.openObject({ kind: "project", id: "B" });
    expect(nav.getHistory()).toHaveLength(1);
    nav.clearHistory();
    expect(nav.getHistory()).toEqual([]);

    await nav.openObject({ kind: "project", id: "B" }); // current 已是 B → 同对象不压栈
    expect(nav.getHistory()).toEqual([]);
    expect(await nav.openObject({ kind: "project", id: "" } as ObjectRef)).toBe(false);
  });
});
