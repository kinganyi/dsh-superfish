/** W24 library-core: per-project singleton store, generation guard, view helpers. */
import { describe, expect, it, vi } from "vitest";
import { getLibraryStore, resetLibraryStores, type LibraryStore } from "../src/client/library-core/store.ts";
import { stateCounts, isSessionNote, matchesLibraryItem, categories } from "../src/client/library-core/view.ts";
import type { LibrarySnapshot } from "../src/domain/library.ts";

const TS = "2026-12-27T10:00:00.000Z";
function snap(items: unknown[] = []): LibrarySnapshot {
  return { items, projects: [], members: [], supported: true, sources: [] } as unknown as LibrarySnapshot;
}
function item(patch: Record<string, unknown> = {}) {
  return { id: "i1", kind: "document", title: "资料", location: "", account: "", note: "", environment: "",
    state: "active", version: 1, source: "owner", sessionId: null, botId: null, updatedAt: TS, links: [], ...patch };
}
function client(over: Record<string, unknown> = {}) {
  return { snapshot: vi.fn(async () => snap()), mutate: vi.fn(async () => ({ saved: true as const, id: "i1" })),
    source: vi.fn(async () => ({ title: "", text: "", truncated: false })),
    authorizeForSession: vi.fn(async () => ({ ok: true, message: "已授权本会话使用该凭据。", credentialExposed: false as const })), ...over };
}

describe("library-core store", () => {
  it("per-project isolated singletons and shared subscribe state", async () => {
    resetLibraryStores();
    const c1 = client({ snapshot: vi.fn(async () => snap([item({ id: "a", title: "甲" })])) });
    const s1 = getLibraryStore("p1", { client: c1 as never });
    expect(getLibraryStore("p1")).toBe(s1);
    await s1.refresh();
    expect(s1.getState().snapshot?.items[0]?.title).toBe("甲");
    expect(getLibraryStore("p2").getState().snapshot).toBeNull();
  });

  it("generation guard: a slow old refresh never overwrites a newer snapshot", async () => {
    resetLibraryStores();
    let resolveFirst!: (v: LibrarySnapshot) => void;
    let resolveSecond!: (v: LibrarySnapshot) => void;
    const snapshot = vi.fn()
      .mockImplementationOnce(() => new Promise<LibrarySnapshot>(r => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise<LibrarySnapshot>(r => { resolveSecond = r; }));
    const s = getLibraryStore("p1", { client: client({ snapshot }) as never });
    const first = s.refresh();
    const second = s.refresh();
    resolveSecond(snap([item({ id: "new", title: "新" })]));
    await second;
    expect(s.getState().snapshot?.items[0]?.title).toBe("新");
    resolveFirst(snap([item({ id: "old", title: "旧" })]));
    await first;
    expect(s.getState().snapshot?.items[0]?.title).toBe("新");
    expect(s.getState().revision).toBe(1);
  });

  it("mutate refreshes snapshot and loadSource / authorizeForSession call the library client", async () => {
    resetLibraryStores();
    const c = client();
    const s = getLibraryStore("p1", { client: c as never });
    await s.mutate({ action: "accept", id: "i1", version: 1 });
    // IN-013：右栏调用缺省 projectId 时由 library-core store 补当前项目；调用方原对象不改写。
    expect(c.mutate).toHaveBeenCalledWith({ action: "accept", id: "i1", version: 1, projectId: "p1" });
    expect(s.getState().message).toBe("已收录");
    await s.loadSource("i1");
    expect(c.source).toHaveBeenCalledWith("i1");
    await s.authorizeForSession("c1", "s1");
    expect(c.authorizeForSession).toHaveBeenCalledWith("c1", "s1");
  });

  it("view helpers: stateCounts, isSessionNote, shared matchesLibraryItem (multi-term AND)", () => {
    const items = [item({ state: "pending" }), item({ state: "active" }), item({ state: "archived" }), item({ state: "ignored" })];
    expect(stateCounts(items)).toEqual({ all: 4, active: 1, pending: 1, archived: 1, ignored: 1 });
    expect(isSessionNote(item({ kind: "note", environment: "会话便签" }))).toBe(true);
    expect(isSessionNote(item({ kind: "note", environment: "" }))).toBe(false);
    const row = item({ title: "项目规范 上册", note: "设计说明" });
    expect(matchesLibraryItem(row, "项目 上册")).toBe(true);
    expect(matchesLibraryItem(row, "项目 下册")).toBe(false);
    expect(categories.document.label).toBe("文档与记忆");
  });
});
