// @vitest-environment jsdom
/**
 * Phase 3 (contract 05 #1): global search results must jump to the concrete object,
 * never just switch a top-level tab. Covers searchData targets, soulNavMapper bot/functionId
 * pass-through, and the real LivePartnersPage deep link opening the function revision workbench.
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildGlobalSearchGroups, flattenGlobalSearchGroups } from "../src/client/components/global-search/searchData.ts";
import { mapSoulNavTarget } from "../src/client/stage-n1/shell/soulNavMapper.ts";
import { LivePartnersPage } from "../src/client/components/partners/index.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import type { SfNavTarget } from "../src/client/platform/navigator.ts";
import { createMockServer } from "./soul-s4-fixtures.ts";

class MemStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}

vi.stubGlobal("localStorage", new MemStorage());

const noop = (): void => undefined;

beforeEach(() => {
  localStorage.clear();
  clearSuperfishCache();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("localStorage", new MemStorage());
  document.querySelectorAll("[data-sf-portal-root]").forEach((el) => el.remove());
});

describe("Phase 3 · global search object-level targets (#1)", () => {
  it("every search kind carries a concrete object identifier in its target", () => {
    const groups = buildGlobalSearchGroups("测试", {
      projects: [{ projectId: "proj-1", key: "morning", name: "测试现场", status: "active" }],
      bots: [{ botId: "bot-1", name: "测试伙伴", status: "active" }],
      functions: [{
        functionId: "fn-1",
        slug: "fn-one",
        name: "测试职能",
        summary: "说明",
        level: "L2",
        status: "published",
        revision: 1,
        failureStreak: 0,
        stepCount: 1,
        caseCount: 0,
        mountedBotCount: 1,
        totalMountedEver: 1,
        unmountCount: 0,
        executionCount: 0,
        successCount: 0,
        updatedAt: "2026-12-20T00:00:00Z",
      }],
      hits: [
        {
          source: "memory",
          authoritative: true,
          id: "mem-1",
          title: "测试记忆",
          snippet: "片段",
          scopeLabel: "全局记忆",
          aiVisible: true,
          score: 1,
          provenanceKind: "memory",
        },
        {
          source: "vault",
          authoritative: true,
          id: "doc-1",
          title: "测试文档",
          snippet: "片段",
          scopeLabel: "知识库",
          aiVisible: true,
          score: 1,
          provenanceKind: "vault",
        },
      ],
      hitsQuery: "测试",
      libraryHits: [{ id: "lib-1", projectKey: "morning", title: "测试资料", projectName: "测试现场", location: "docs/a.md" }],
      corpusFallback: false,
    });
    const entries = flattenGlobalSearchGroups(groups);
    const byKind = Object.fromEntries(entries.map((entry) => [entry.kind, entry]));
    expect(byKind.project?.target).toMatchObject({ type: "project", key: "proj-1", view: "results" });
    expect(byKind.bot?.target).toMatchObject({ type: "bot", botId: "bot-1" });
    expect(byKind.function?.functionId).toBe("fn-1");
    expect(byKind.memory?.target).toMatchObject({ type: "memory", entryId: "mem-1" });
    expect(byKind["vault-doc"]?.target).toMatchObject({ type: "vault-doc", docId: "doc-1" });
    expect(byKind.library?.target).toMatchObject({ type: "project", key: "morning", view: "materials" });
    // No entry is a bare tab switch without an object coordinate.
    for (const entry of entries) {
      if (entry.kind === "function") expect(entry.functionId).toBeTruthy();
      else expect(entry.target && entry.target.type !== "settings").toBeTruthy();
    }
  });

  it("soulNavMapper carries functionId into partnersNav (object-level deep link)", () => {
    const target = { type: "bot", botId: "bot_designer", tab: "functions", functionId: "fn-design" } as SfNavTarget;
    const dispatch = mapSoulNavTarget(target, 7);
    expect(dispatch.tab).toBe("bot");
    expect(dispatch.partnersNav).toEqual({
      botId: "bot_designer",
      tab: "functions",
      functionId: "fn-design",
      seq: 7,
    });
    const plain = mapSoulNavTarget({ type: "bot", botId: "bot_designer" }, 8);
    expect(plain.partnersNav).toEqual({ botId: "bot_designer", seq: 8 });
    const memory = mapSoulNavTarget({ type: "memory", entryId: "mem-9" }, 9);
    expect(memory.memoryNav).toMatchObject({ lens: "memory", entryId: "mem-9" });
    const doc = mapSoulNavTarget({ type: "vault-doc", docId: "doc-9" }, 10);
    expect(doc.memoryNav).toMatchObject({ lens: "knowledge", docId: "doc-9" });
  });

  it("LivePartnersPage navTarget with functionId opens that function's revision workbench directly", async () => {
    const { install } = createMockServer();
    install();
    const handled = vi.fn();
    render(
      <LivePartnersPage
        onOpenSheHome={noop}
        navTarget={{ botId: "bot_designer", tab: "functions", functionId: "fn-design", seq: 1 }}
        onNavTargetHandled={handled}
      />,
    );
    await screen.findByTestId("revision-workshop");
    expect(screen.getByTestId("revision-workshop").textContent).toContain("交互与视觉设计");
    await waitFor(() => expect(handled).toHaveBeenCalledWith(1));
  });

  it("unknown functionId falls back honestly to partner detail with a visible notice", async () => {
    const { install } = createMockServer();
    install();
    const handled = vi.fn();
    render(
      <LivePartnersPage
        onOpenSheHome={noop}
        navTarget={{ botId: "bot_designer", tab: "functions", functionId: "fn-does-not-exist", seq: 2 }}
        onNavTargetHandled={handled}
      />,
    );
    await screen.findByTestId("lens-detail-view");
    expect(screen.getByTestId("nav-notice").textContent).toContain("未找到对应职能");
    await waitFor(() => expect(handled).toHaveBeenCalledWith(2));
    expect(screen.queryByTestId("revision-workshop")).toBeNull();
  });
});
