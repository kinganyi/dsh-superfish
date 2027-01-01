// @vitest-environment jsdom
/**
 * Phase 3 blind-review Medium fixes (P3-A1-01 / P3-A1-02 / P3-D1-01 covered by whitelist test).
 *  - Unmounted functions in navTarget fall back to allFunctions / reloadFunctionCommand and open
 *    revision-workshop for the owning partner (never falsely reported as "not found").
 *  - Project library search items carry libraryItemId into fieldNav and FieldSpacePage opens the
 *    FieldLibraryLens detail panel for that exact item.
 */
import { cleanup, configure, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PartnersStudio } from "../src/client/components/partners/PartnersStudio.tsx";
import { LivePartnersPage } from "../src/client/components/partners/index.ts";
import { INITIAL_FUNCTIONS, INITIAL_PARTNERS, type FunctionDef, type PartnerDef } from "../src/client/components/partners/model.ts";
import { buildGlobalSearchGroups } from "../src/client/components/global-search/searchData.ts";
import { mapSoulNavTarget } from "../src/client/stage-n1/shell/soulNavMapper.ts";
import type { SfNavTarget } from "../src/client/platform/navigator.ts";
import { FieldSpacePage } from "../src/client/field/index.ts";
import { clearSuperfishCache } from "../src/client/cache.ts";
import { makeBackend, type MockBackend } from "./soul-s1-mock-backend.ts";
import { createMockServer, makeDetail, makeRevision, makeStep } from "./soul-s4-fixtures.ts";

configure({ asyncUtilTimeout: 8000 });

class MemStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(key: string) { return this.map.get(key) ?? null; }
  key(index: number) { return [...this.map.keys()][index] ?? null; }
  removeItem(key: string) { this.map.delete(key); }
  setItem(key: string, value: string) { this.map.set(key, String(value)); }
}
vi.stubGlobal("localStorage", new MemStorage());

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

function designer(): PartnerDef {
  return INITIAL_PARTNERS.find((p) => p.id === "designer")!;
}

function unmountedFunctionDef(): FunctionDef {
  return {
    ...INITIAL_FUNCTIONS[0]!,
    id: "fn-unmounted-x",
    partnerId: "designer",
    name: "未挂载职能甲",
    unmounted: true,
  };
}

let backend: MockBackend | null = null;

beforeEach(() => {
  localStorage.clear();
  window.sessionStorage.clear();
  clearSuperfishCache();
  vi.stubGlobal("matchMedia", reducedMotionMatchMedia);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal("localStorage", new MemStorage());
  clearSuperfishCache();
  window.sessionStorage.clear();
  document.querySelectorAll("[data-sf-portal-root]").forEach((el) => el.remove());
});

describe("P3-A1-01 · unmounted function search deep link opens revision-workshop", () => {
  it("PartnersStudio with functionId only in allFunctions opens that function's revision workbench (allFunctions fallback)", async () => {
    const fn = unmountedFunctionDef();
    const partner = designer();
    const onNavTargetHandled = vi.fn();
    render(
      <PartnersStudio
        partners={[partner]}
        functions={[]}
        allFunctions={[fn]}
        loading={false}
        onOpenSheHome={() => undefined}
        navTarget={{ botId: partner.botId, tab: "functions", functionId: fn.id, seq: 1 }}
        onNavTargetHandled={onNavTargetHandled}
      />,
    );
    const workshop = await screen.findByTestId("revision-workshop");
    expect(workshop.textContent).toContain("未挂载职能甲");
    expect(screen.queryByTestId("nav-notice")).toBeNull();
    await waitFor(() => expect(onNavTargetHandled).toHaveBeenCalledWith(1));
  });

  it("PartnersStudio can also lazy-load via reloadFunctionCommand when functionId is not in functions or allFunctions props", async () => {
    const fn = unmountedFunctionDef();
    const partner = designer();
    const reloadFunctionCommand = vi.fn(async () => fn);
    render(
      <PartnersStudio
        partners={[partner]}
        functions={[]}
        allFunctions={[]}
        loading={false}
        reloadFunctionCommand={reloadFunctionCommand}
        onOpenSheHome={() => undefined}
        navTarget={{ botId: partner.botId, tab: "functions", functionId: fn.id, seq: 2 }}
      />,
    );
    const workshop = await screen.findByTestId("revision-workshop");
    expect(workshop.textContent).toContain("未挂载职能甲");
    expect(reloadFunctionCommand).toHaveBeenCalledWith("fn-unmounted-x");
  });

  it("LivePartnersPage real chain loads an existing unmounted function into its owner's revision workshop", async () => {
    const { state, install } = createMockServer();
    const rev = makeRevision({
      revisionId: "rev-unm-1",
      functionId: "fn-unm-live",
      revision: 1,
      status: "draft",
      body: "未挂载职能正文",
      steps: [makeStep({ stepId: "st-unm-1", title: "未挂载第一步", ordinal: 1 })],
      whyChange: "未挂载职能草稿",
    });
    const detail = makeDetail({
      functionId: "fn-unm-live",
      name: "未挂载审校职能",
      status: "draft",
      currentRevisionId: "rev-unm-1",
      body: "未挂载职能正文",
      steps: [makeStep({ stepId: "st-unm-1", title: "未挂载第一步", ordinal: 1 })],
      revisions: [rev],
    });
    detail.ownerBotId = "bot_designer";
    detail.mountedBots = [];
    state.details["fn-unm-live"] = detail;
    install();
    const handled = vi.fn();
    render(
      <LivePartnersPage
        onOpenSheHome={() => undefined}
        navTarget={{ botId: "bot_designer", tab: "functions", functionId: "fn-unm-live", seq: 11 }}
        onNavTargetHandled={handled}
      />,
    );
    const workshop = await screen.findByTestId("revision-workshop");
    expect(workshop.textContent).toContain("未挂载审校职能");
    expect(screen.queryByTestId("nav-notice")).toBeNull();
    await waitFor(() => expect(handled).toHaveBeenCalledWith(11));
  });

  it("a truly unknown functionId reports honest not-associated wording and never opens a wrong workshop", async () => {
    const { install } = createMockServer();
    install();
    render(
      <LivePartnersPage
        onOpenSheHome={() => undefined}
        navTarget={{ botId: "bot_designer", tab: "functions", functionId: "fn-totally-absent", seq: 12 }}
      />,
    );
    await screen.findByTestId("lens-detail-view");
    expect(screen.getByTestId("nav-notice").textContent).toContain("该职能暂未关联到具体伙伴");
    expect(screen.queryByTestId("revision-workshop")).toBeNull();
  });
});

describe("P3-A1-02 · project library search deep link opens exact item detail", () => {
  it("libraryEntry carries libraryItemId and soulNavMapper passes it into fieldNav (even without projectKey)", () => {
    const groups = buildGlobalSearchGroups("资料", {
      projects: [],
      bots: [],
      functions: [],
      hits: [],
      hitsQuery: "资料",
      libraryHits: [
        { id: "lib-item-1", projectKey: "ka", title: "分镜脚本", projectName: "晨光短片", location: "docs/a.md" },
        { id: "lib-item-2", projectKey: "", title: "外部参考图", projectName: "", location: "refs/b.png" },
      ],
      corpusFallback: false,
    });
    const entries = groups.flatMap((g) => g.entries);
    const withKey = entries.find((e) => e.key.includes("lib-item-1"))!;
    expect(withKey.target?.type).toBe("project");
    expect((withKey.target as (SfNavTarget & { libraryItemId?: string }) | undefined)?.libraryItemId).toBe("lib-item-1");
    const withoutKey = entries.find((e) => e.key.includes("lib-item-2"))!;
    expect(withoutKey.target?.type).toBe("project");
    expect((withoutKey.target as (SfNavTarget & { libraryItemId?: string }) | undefined)?.libraryItemId).toBe("lib-item-2");

    const nav = mapSoulNavTarget({ type: "project", key: "ka", view: "materials", libraryItemId: "lib-item-1" } as SfNavTarget, 5);
    expect(nav.tab).toBe("project");
    expect(nav.fieldNav).toMatchObject({ key: "ka", view: "materials", libraryItemId: "lib-item-1", seq: 5 });
    const navNoKey = mapSoulNavTarget({ type: "project", key: "", view: "materials", libraryItemId: "lib-item-1" } as SfNavTarget, 6);
    expect(navNoKey.fieldNav).toMatchObject({ key: "", view: "materials", libraryItemId: "lib-item-1", seq: 6 });
  });

  it("FieldSpacePage opens the FieldLibraryLens detail panel for the targeted library item id", async () => {
    backend = makeBackend();
    vi.stubGlobal("fetch", backend.fetchMock);
    render(
      <FieldSpacePage
        navTarget={{ key: "ka", view: "materials", libraryItemId: "lib-doc", seq: 1 }}
      />,
    );
    await waitFor(() => expect(document.getElementById("field-tab-files")?.getAttribute("aria-selected")).toBe("true"));
    await waitFor(() => expect(document.querySelector('[data-library-panel="lib-doc"]')).not.toBeNull(), { timeout: 8000 });
    expect(document.querySelector('[data-library-panel="lib-doc"]')?.textContent).toContain("docs/storyboard.md");
  });
});
