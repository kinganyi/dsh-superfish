// @vitest-environment jsdom
/**
 * R-44 (IN-2026-12-29-006): the shell header's GitHub Star entry also appears at the right side of
 * the right-sidebar topbar (`<StarEntry variant="rail" />`), with the same public star count,
 * cache, invitation card copy and local-Escape behaviour as the header entry.
 *
 * Coverage:
 *  - ready-state SidebarRailView topbar renders the rail entry right of the project switcher;
 *    loading / gate / error states never render it;
 *  - the rail card is `position: fixed`, portaled to <body>, clamped into the viewport (narrow
 *    viewport / right-edge trigger / narrow rail), flips above when below does not fit, dodges
 *    `[data-window-controls]`, and repositions on resize / scroll;
 *  - one external link with honest copy, >=15px type floors, close / Escape / outside-pointerdown
 *    / focus restoration, and Escape never reaches an outer dialog;
 *  - real `stargazers_count` via one GET, cache under `sf.githubStar.cache.v1`, failure fallback to
 *    plain "Star", 4s abort timeout;
 *  - default header variant keeps its old test ids, relative root, 16px right margin and absolute card.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/client/api.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/client/api.ts")>();
  return { ...actual, fetchSuperfish: vi.fn() };
});

import { fetchSuperfish, type FetchResult } from "../src/client/api.ts";
import { StarEntry } from "../src/client/stage-n1/shell/StarEntry.tsx";
import { SidebarRailView } from "../src/client/sidebar-rail/view.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { resetLibraryStores } from "../src/client/library-core/store.ts";
import { getOverlayStack, pushOverlay, removeOverlay } from "../src/client/platform/overlay-manager.ts";
import type { RailClient, RailSessionOption } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

const REPO_URL = "https://github.com/kinganyi/dsh-superfish";
const API_URL = "https://api.github.com/repos/kinganyi/dsh-superfish";
const CACHE_KEY = "sf.githubStar.cache.v1";
const TS = "2026-12-29T00:00:00.000Z";

const railContext: RailContextDto = {
  sessionUid: "ses_1", hostSessionId: "host-1", sessionTitle: "会话一", projectId: "p1", projectName: "项目一",
  botId: "b1", botName: "小鲸", role: "worker", roleLabel: "执行", streamId: "st1", executorLabel: "本机",
  mountedFunctions: [], pendingCount: 0,
};

function railNote(): RailNoteDto {
  return {
    noteId: "n1", sessionUid: "ses_1", projectId: "p1", title: "标题", body: "原文", color: null, pinned: false,
    done: false, shareWithBot: false, libraryItemId: null, librarySync: null, baseRevision: 1, deletedAt: null,
    lastSentAt: null, lastSentStatus: null, createdAt: TS, updatedAt: TS, sourceSessionTitle: null,
  };
}

function makeRailMocks() {
  return {
    getContext: vi.fn(async () => railContext),
    getContextReceipt: vi.fn(async () => ({ basis: "current_configured_sources", note: "说明", generatedAt: TS, items: [], memorySummary: { count: 0, titles: [] } })),
    listFunctions: vi.fn(async () => ({ items: [] })),
    mountFunction: vi.fn(async () => ({ mountedFunctions: [] })),
    unmountFunction: vi.fn(async () => ({ mountedFunctions: [] })),
    listOutcomes: vi.fn(async () => ({ items: [], total: 0, filter: "review" as const })),
    listNotes: vi.fn(async () => ({ items: [railNote()], total: 1 })),
    createNote: vi.fn(async () => railNote()),
    updateNote: vi.fn(async () => railNote()),
    deleteNote: vi.fn(async () => railNote()),
    restoreNote: vi.fn(async () => railNote()),
    sendNote: vi.fn(async () => ({ note: railNote(), receipt: { state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "ses_1" } })),
    syncNotes: vi.fn(async () => ({ sessionUid: "ses_1", total: 0, synced: 0, results: [] })),
    searchMaterials: vi.fn(async () => ({ items: [], total: 0, limit: 30, query: null, kind: "all" as const })),
    getMaterialDetail: vi.fn(async () => ({})),
    authorizeMaterial: vi.fn(async () => ({ ok: true, message: "已授权本会话使用", credentialExposed: false as const })),
    deliverBasket: vi.fn(async () => ({ state: "queued" as const, message: "已投递到会话队列", targetSessionUid: "ses_1", itemCount: 1, requestId: "r", deduplicated: false })),
    listInbox: vi.fn(async () => ({ items: [], pendingCount: 0, notes: [] })),
    answerQuestion: vi.fn(async () => ({ ticketId: "t1", status: "answered" as const, unblockedLive: true })),
    decideApproval: vi.fn(async () => ({ approvalId: "a1", decision: "approved" as const, scope: "once" as const })),
    getArtifactSnapshot: vi.fn(async () => ({ snapshot: {}, drift: "current", annotations: [] })),
    captureArtifactSnapshot: vi.fn(async () => ({})),
    reviewAnnotation: vi.fn(async () => ({})),
    listProjectSessions: vi.fn(async () => []),
  };
}

function okResult<T>(data: T): FetchResult<T> {
  return { ok: true, data, durationMs: 1, ts: TS };
}

function installFetch(impl: (input: unknown, init?: RequestInit) => Promise<unknown>) {
  const mock = vi.fn(impl);
  vi.stubGlobal("fetch", mock);
  return mock;
}

function okResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

interface RectBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Mock the rail trigger's and card's geometry (jsdom does no layout). The card reports a fixed
 * height so placement can be asserted deterministically; the trigger box is read lazily so tests
 * can move it between resize / scroll events.
 */
function mockRailRects(options: {
  trigger: () => RectBox;
  cardHeight?: () => number;
  controls?: () => RectBox | null;
}) {
  return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("sf-star-entry-btn")) {
      const box = options.trigger();
      return makeRect(box.left, box.top, box.width, box.height);
    }
    if (this.classList.contains("sf-star-entry-card-rail")) {
      const height = options.cardHeight ? options.cardHeight() : 0;
      return makeRect(0, 0, 320, height);
    }
    if (this.hasAttribute("data-window-controls")) {
      const box = options.controls ? options.controls() : null;
      if (box) return makeRect(box.left, box.top, box.width, box.height);
    }
    return makeRect(0, 0, 0, 0);
  });
}

// Node 26 shadows jsdom's window.localStorage with an unavailable built-in (same shim as
// tests/v3-fb-r33-star-entry.test.tsx), so the component's cache paths need a real in-memory Storage.
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(key: string) { return data.has(key) ? (data.get(key) as string) : null; },
    key(index: number) { return Array.from(data.keys())[index] ?? null; },
    removeItem(key: string) { data.delete(key); },
    setItem(key: string, value: string) { data.set(String(key), String(value)); },
  };
}

let storage: Storage;
const cleanups: Array<() => void> = [];

function setViewport(width: number, height: number): () => void {
  const prevW = Object.getOwnPropertyDescriptor(window, "innerWidth");
  const prevH = Object.getOwnPropertyDescriptor(window, "innerHeight");
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
  return () => {
    if (prevW) Object.defineProperty(window, "innerWidth", prevW);
    else delete (window as unknown as { innerWidth?: number }).innerWidth;
    if (prevH) Object.defineProperty(window, "innerHeight", prevH);
    else delete (window as unknown as { innerHeight?: number }).innerHeight;
  };
}

beforeEach(() => {
  storage = memoryStorage();
  Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
  try {
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  } catch { /* window === globalThis */ }
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
  vi.mocked(fetchSuperfish).mockReset();
  vi.mocked(fetchSuperfish).mockImplementation((async () => okResult({ items: [], projects: [], members: [], supported: true, sources: [] })) as unknown as typeof fetchSuperfish);
});

afterEach(() => {
  cleanup();
  for (const undo of cleanups.splice(0).reverse()) {
    try { undo(); } catch { /* best-effort test cleanup */ }
  }
  for (const entry of [...getOverlayStack()]) removeOverlay(entry.id, { restoreFocus: false });
  clearRememberedViewTabs();
  resetLibraryStores();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("R-44 rail star entry in the ready-state sidebar topbar", () => {
  it("renders the rail entry to the right of the project switcher inside .sfr-topbar", async () => {
    installFetch(async () => okResponse({ stargazers_count: 321 }));
    const m = makeRailMocks();
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await store.setSessionUid("ses_1");
    render(<SidebarRailView store={store} />);

    const root = screen.getByTestId("sidebar-rail");
    const topbar = root.querySelector(".sfr-topbar") as HTMLElement;
    expect(topbar).toBeTruthy();
    const scopeButton = topbar.querySelector(".sfr-scope-button") as HTMLButtonElement;
    expect(scopeButton.textContent).toContain("项目一");

    const trigger = within(topbar).getByTestId("sf-github-star-trigger-rail");
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("type")).toBe("button");
    expect(trigger.getAttribute("aria-label")).toBe("给 SuperFish 点星");
    expect(trigger.getAttribute("title")).toBe("去 GitHub 给 SuperFish 点颗 Star");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.querySelector("svg")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();

    // Root sits at the right edge of the topbar, after the scope button, without the header's 16px margin.
    const starRoot = trigger.parentElement as HTMLElement;
    expect(starRoot.parentElement).toBe(topbar);
    expect(topbar.firstElementChild).toBe(scopeButton);
    expect(topbar.lastElementChild).toBe(starRoot);
    expect(starRoot.className).toContain("sf-star-entry-rail");
    expect(starRoot.style.marginLeft).toBe("auto");
    expect(starRoot.style.marginRight).toBe("0px");
    expect(starRoot.style.flexGrow).toBe("0");
    expect(starRoot.style.flexShrink).toBe("0");
    // Only the rail test ids exist in the sidebar; the shell header's test ids are not duplicated here.
    expect(screen.queryByTestId("sf-github-star-trigger")).toBeNull();
    expect(screen.queryByTestId("sf-github-star-card")).toBeNull();

    // Same public star count as the header entry, in the rail label (count in its own span for narrow rails).
    await waitFor(() => expect(trigger.textContent).toBe("Star 321"));
    const label = trigger.querySelector(".sf-star-entry-label") as HTMLElement;
    expect(label.style.fontSize).toBe("15px");
    expect(label.style.fontVariantNumeric).toBe("tabular-nums");
    expect(label.querySelector(".sf-star-entry-count")?.textContent).toBe(" 321");

    // The rail-only stylesheet rides with the rail root and scopes its rules above the generic .sfr-root button rules.
    const css = starRoot.querySelector("style")?.textContent ?? "";
    expect(css).toContain(".sfr-root .sf-star-entry-rail .sf-star-entry-btn");
    expect(css).toContain(".sf-star-entry-card-rail .sf-star-entry-open");
    expect(css).toContain("@container sfr (max-width:230px){.sf-star-entry-rail .sf-star-entry-label{display:none}}");
    expect(css).not.toContain("@container sfr (max-width:340px)");
  });

  it("never renders the star entry in the rail's loading, selection-gate or error states", async () => {
    // 1) loading state
    let resolveCtx!: (value: RailContextDto) => void;
    const pending = new Promise<RailContextDto>((resolve) => { resolveCtx = resolve; });
    const m1 = makeRailMocks();
    m1.getContext.mockImplementation(() => pending);
    const loadingStore = createSidebarRailStore(m1 as unknown as RailClient, { uuid: () => "r" });
    void loadingStore.setSessionUid("ses_bound");
    const loadingView = render(<SidebarRailView store={loadingStore} listSessionOptions={vi.fn(async () => [])} />);
    expect(screen.getByTestId("rail-session-loading")).toBeTruthy();
    expect(screen.queryByTestId("sf-github-star-trigger-rail")).toBeNull();
    expect(screen.queryByRole("button", { name: "给 SuperFish 点星" })).toBeNull();
    expect(loadingView.container.querySelector(".sfr-topbar")).toBeNull();
    loadingView.unmount();
    resolveCtx(railContext);
    await act(async () => { await Promise.resolve(); });

    // 2) selection gate (unbound current session)
    const m2 = makeRailMocks();
    m2.getContext.mockRejectedValue(Object.assign(new Error("找不到该会话"), { status: 404 }));
    const gateStore = createSidebarRailStore(m2 as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    const gateView = render(<SidebarRailView store={gateStore} sessionCandidate="host-current" listSessionOptions={vi.fn(async () => [])} />);
    await screen.findByTestId("rail-session-gate");
    expect(screen.queryByTestId("sf-github-star-trigger-rail")).toBeNull();
    expect(screen.queryByRole("button", { name: "给 SuperFish 点星" })).toBeNull();
    expect(gateView.container.querySelector(".sfr-topbar")).toBeNull();
    gateView.unmount();

    // 3) load-error state
    const m3 = makeRailMocks();
    m3.getContext.mockRejectedValue(new Error("找不到该会话，请刷新后重试。"));
    const errorStore = createSidebarRailStore(m3 as unknown as RailClient, { resolveSessionUid: vi.fn(async () => null) });
    await act(async () => { await errorStore.setSessionUid("ses_bad"); });
    render(<SidebarRailView store={errorStore} listSessionOptions={vi.fn(async () => [])} />);
    expect(screen.getByTestId("rail-session-error")).toBeTruthy();
    expect(screen.queryByTestId("sf-github-star-trigger-rail")).toBeNull();
    expect(screen.queryByRole("button", { name: "给 SuperFish 点星" })).toBeNull();
  });
});

describe("R-44 rail invitation card: fixed, viewport-clamped, portaled outside the rail", () => {
  it("opens a fixed card portaled to <body>, clamped inside a wide viewport, with one external link and honest copy", async () => {
    cleanups.push(setViewport(1440, 900));
    installFetch(async () => okResponse({ stargazers_count: 321 }));
    const triggerBox = { left: 1320, top: 8, width: 108, height: 32 };
    mockRailRects({ trigger: () => triggerBox, cardHeight: () => 244 });
    render(
      <div
        className="sfr-root sfr-desk"
        data-theme="light"
        data-testid="sidebar-rail"
        style={{ position: "fixed", right: 0, top: 0, width: 360, height: 600, overflow: "hidden" }}
      >
        <div className="sfr-topbar sfr-scope-bar">
          <button type="button" className="sfr-scope-button">项目一</button>
          <StarEntry variant="rail" />
        </div>
      </div>,
    );
    const trigger = screen.getByTestId("sf-github-star-trigger-rail");
    await waitFor(() => expect(trigger.textContent).toBe("Star 321"));

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const card = screen.getByTestId("sf-github-star-card-rail");
    expect(screen.getByRole("dialog", { name: "给 SuperFish 点星" })).toBe(card);

    // position: fixed + portaled to <body>, outside the clipped/contained rail box.
    expect(card.style.position).toBe("fixed");
    expect(card.parentElement).toBe(document.body);
    expect(card.closest(".sfr-root")).toBeNull();
    expect(screen.getByTestId("sidebar-rail").contains(card)).toBe(false);
    // wide 1440 viewport: width 320; right-aligned to trigger.right=1428 -> left 1108; below trigger bottom 40 + 8 = 48.
    expect(card.style.width).toBe("320px");
    expect(card.style.left).toBe("1108px");
    expect(card.style.top).toBe("48px");
    expect(card.style.right).toBe("auto");
    expect(1108).toBeGreaterThanOrEqual(8);
    expect(48).toBeGreaterThanOrEqual(8);
    expect(1108 + 320).toBeLessThanOrEqual(1440 - 8);
    expect(48 + 244).toBeLessThanOrEqual(900 - 8);

    // Escape marker, solid background, >=15px type floor, local z-index.
    expect(card.hasAttribute("data-sf-local-escape")).toBe(true);
    expect((trigger.parentElement as HTMLElement).hasAttribute("data-sf-local-escape")).toBe(true);
    expect(card.className).toContain("sf-star-entry-card-rail");
    expect(card.style.fontSize).toBe("15px");
    expect(card.style.zIndex).toBe("950");
    expect(card.style.maxHeight).toBe("calc(100vh - 16px)");
    expect(card.style.background).not.toBe("");
    expect(card.style.background).not.toContain("transparent");
    const inlineSizes = [card, ...Array.from(card.querySelectorAll<HTMLElement>("*"))]
      .map(el => el.style.fontSize)
      .filter(Boolean)
      .map(parseFloat);
    expect(inlineSizes.length).toBeGreaterThan(0);
    for (const size of inlineSizes) expect(size).toBeGreaterThanOrEqual(15);

    // The only primary action is one standard external link.
    const links = within(card).getAllByRole("link");
    expect(links).toHaveLength(1);
    const open = within(card).getByTestId("sf-github-star-open-rail");
    expect(open).toBe(links[0]);
    expect(open.tagName).toBe("A");
    expect(open.getAttribute("href")).toBe(REPO_URL);
    expect((open as HTMLAnchorElement).href).toBe(REPO_URL);
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    expect(open.textContent).toBe("去 GitHub 点亮 Star");
    expect(open.classList.contains("sf-btn-primary")).toBe(true);
    expect(card.querySelectorAll(".sf-btn-primary")).toHaveLength(1);
    expect(within(card).getAllByRole("button")).toHaveLength(1);
    const close = within(card).getByRole("button", { name: "关闭点星提示" });
    expect(close.textContent).toBe("×");
    expect(close.classList.contains("sf-btn-ghost")).toBe(true);

    const text = card.textContent ?? "";
    expect(text).toContain("给 SuperFish 点颗星");
    expect(text).toContain("SuperFish 是开源作品。如果觉得它好用，欢迎去 GitHub 点亮一颗免费 Star，让更多人看到这个项目。");
    expect(text).toContain("kinganyi/dsh-superfish · 当前 321 Stars");
    expect(text).toContain("将在默认浏览器打开仓库主页，登录 GitHub 后点击 Star 即可");
    expect(text).not.toMatch(/已点亮|已点星|点亮成功|已成功|已 Star/);
    expect(text).not.toContain("您");
    expect(text).not.toContain("Owner");

    // pointerdown inside the portaled card keeps it open; pointerdown outside closes it.
    fireEvent.pointerDown(card);
    expect(screen.queryByTestId("sf-github-star-card-rail")).toBe(card);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("sf-github-star-card-rail")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("clamps a right-edge trigger on a narrow viewport and lets the 320px card escape a 280px rail without clipping", async () => {
    // 1) narrow viewport 360x640: trigger right edge at the viewport edge -> left clamped to [8, 360-320-8=32].
    const restoreNarrow = setViewport(360, 640);
    cleanups.push(restoreNarrow);
    installFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const narrowBox = { left: 252, top: 8, width: 108, height: 32 };
    const narrowSpy = mockRailRects({ trigger: () => narrowBox, cardHeight: () => 244 });
    const first = render(<StarEntry variant="rail" />);
    fireEvent.click(screen.getByTestId("sf-github-star-trigger-rail"));
    const narrowCard = screen.getByTestId("sf-github-star-card-rail");
    expect(narrowCard.style.position).toBe("fixed");
    expect(narrowCard.style.width).toBe("320px");
    // raw left = 360 - 320 = 40 -> clamped to maxLeft = 32
    expect(narrowCard.style.left).toBe("32px");
    expect(narrowCard.style.top).toBe("48px");
    expect(32).toBeGreaterThanOrEqual(8);
    expect(32 + 320).toBeLessThanOrEqual(360 - 8);
    expect(48 + 244).toBeLessThanOrEqual(640 - 8);
    first.unmount();
    narrowSpy.mockRestore();
    restoreNarrow();

    // 2) narrow 280px rail at the right edge of a 1440 viewport: the 320px card extends 52px left of the rail
    //    and is still fully visible because it is portaled out of .sfr-root (overflow:hidden / container-type).
    cleanups.push(setViewport(1440, 900));
    const railLeft = 1440 - 280;
    const wideBox = { left: 1320, top: 8, width: 108, height: 32 };
    mockRailRects({ trigger: () => wideBox, cardHeight: () => 244 });
    render(
      <div
        className="sfr-root sfr-desk"
        data-theme="light"
        data-testid="sidebar-rail"
        style={{ position: "fixed", right: 0, top: 0, width: 280, height: 600, overflow: "hidden" }}
      >
        <div className="sfr-topbar sfr-scope-bar">
          <button type="button" className="sfr-scope-button">项目一</button>
          <StarEntry variant="rail" />
        </div>
      </div>,
    );
    fireEvent.click(screen.getByTestId("sf-github-star-trigger-rail"));
    const card = screen.getByTestId("sf-github-star-card-rail");
    expect(card.parentElement).toBe(document.body);
    expect(card.closest(".sfr-root")).toBeNull();
    expect(card.style.left).toBe("1108px");
    expect(1108).toBeLessThan(railLeft); // card spans left of the rail box ...
    expect(1108).toBeGreaterThanOrEqual(8);
    expect(1108 + 320).toBeLessThanOrEqual(1440 - 8); // ... yet stays inside the viewport
    expect(card.style.top).toBe("48px");
    expect(48 + 244).toBeLessThanOrEqual(900 - 8);
  });

  it("flips above the trigger when there is not enough room below and stays inside the viewport", async () => {
    cleanups.push(setViewport(1000, 400));
    installFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const box = { left: 880, top: 340, width: 108, height: 32 };
    mockRailRects({ trigger: () => box, cardHeight: () => 244 });
    render(<StarEntry variant="rail" />);
    fireEvent.click(screen.getByTestId("sf-github-star-trigger-rail"));
    const card = screen.getByTestId("sf-github-star-card-rail");
    // below would be 372..616 (> 400 - 8): flip to max(8, 340 - 244 - 8 = 88)
    expect(card.style.top).toBe("88px");
    // clamp(988 - 320 = 668, 8, 1000 - 320 - 8 = 672) -> 668
    expect(card.style.left).toBe("668px");
    expect(88 + 244).toBeLessThanOrEqual(400 - 8);
    expect(88).toBeGreaterThanOrEqual(8);
    expect(668 + 320).toBeLessThanOrEqual(1000 - 8);
  });

  it("keeps the fixed rail card clear of floating window controls", async () => {
    cleanups.push(setViewport(1440, 900));
    installFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const controls = document.createElement("div");
    controls.setAttribute("data-window-controls", "");
    document.body.appendChild(controls);
    const controlsBox = { left: 1300, top: 0, width: 120, height: 80 };
    const box = { left: 1240, top: 8, width: 108, height: 32 };
    mockRailRects({ trigger: () => box, cardHeight: () => 244, controls: () => controlsBox });
    render(<StarEntry variant="rail" />);
    fireEvent.click(screen.getByTestId("sf-github-star-trigger-rail"));
    const card = screen.getByTestId("sf-github-star-card-rail");
    // natural: left 1028..1348, top 48..292 overlaps controls (1300..1420 x 0..80) -> drop below them: 80 + 8 = 88
    expect(card.style.left).toBe("1028px");
    expect(card.style.top).toBe("88px");
    const cardRect = { left: 1028, top: 88, right: 1028 + 320, bottom: 88 + 244 };
    const overlaps = cardRect.left < controlsBox.left + controlsBox.width
      && cardRect.right > controlsBox.left
      && cardRect.top < controlsBox.top + controlsBox.height
      && cardRect.bottom > controlsBox.top;
    expect(overlaps).toBe(false);
    expect(cardRect.top).toBeGreaterThanOrEqual(controlsBox.top + controlsBox.height + 8);
  });

  it("recomputes the fixed placement on window resize and scroll", async () => {
    cleanups.push(setViewport(1440, 900));
    installFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const box = { left: 1320, top: 8, width: 108, height: 32 };
    mockRailRects({ trigger: () => box, cardHeight: () => 244 });
    render(<StarEntry variant="rail" />);
    fireEvent.click(screen.getByTestId("sf-github-star-trigger-rail"));
    const card = screen.getByTestId("sf-github-star-card-rail");
    expect(card.style.left).toBe("1108px");
    expect(card.style.top).toBe("48px");

    // move the trigger as a sidebar/window resize would
    box.left = 1120; box.top = 100;
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(card.style.left).toBe("908px"));
    expect(card.style.top).toBe("140px");

    // scroll moves the trigger too: the capture-phase scroll listener recomputes
    box.left = 1000; box.top = 20;
    fireEvent.scroll(document);
    await waitFor(() => expect(card.style.left).toBe("788px"));
    expect(card.style.top).toBe("60px");
  });
});

describe("R-44 rail entry shares the public star count, cache and 4s timeout", () => {
  it("shows the real public stargazers_count via one GET, caches it under sf.githubStar.cache.v1, and falls back to plain Star on failure", async () => {
    const before = Date.now();
    const fetchMock = installFetch(async () => okResponse({ stargazers_count: 321 }));
    const view = render(<StarEntry variant="rail" />);
    const trigger = screen.getByTestId("sf-github-star-trigger-rail");
    await waitFor(() => expect(trigger.textContent).toBe("Star 321"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(API_URL);
    expect(init?.method).toBe("GET");
    expect(init?.headers).toEqual({ Accept: "application/vnd.github+json" });
    expect(init?.signal).toBeInstanceOf(AbortSignal);

    const cached = JSON.parse(window.localStorage.getItem(CACHE_KEY) ?? "null") as { count?: number; at?: number };
    expect(cached.count).toBe(321);
    expect(typeof cached.at).toBe("number");
    expect(cached.at!).toBeGreaterThanOrEqual(before);
    expect(cached.at!).toBeLessThanOrEqual(Date.now());

    fireEvent.click(trigger);
    expect(screen.getByTestId("sf-github-star-card-rail").textContent).toContain("kinganyi/dsh-superfish · 当前 321 Stars");
    view.unmount();

    // failure: no invented number, plain "Star", nothing cached.
    window.localStorage.clear();
    const failing = installFetch(async () => { throw new Error("offline"); });
    render(<StarEntry variant="rail" />);
    const trigger2 = screen.getByTestId("sf-github-star-trigger-rail");
    await waitFor(() => expect(failing).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(trigger2.textContent).toBe("Star");
    expect(trigger2.textContent).not.toMatch(/\d/);
    expect(window.localStorage.getItem(CACHE_KEY)).toBeNull();
    fireEvent.click(trigger2);
    const cardText = screen.getByTestId("sf-github-star-card-rail").textContent ?? "";
    expect(cardText).not.toMatch(/当前\s*\d+\s*Stars|已点亮|已点星/);
    expect(cardText).toContain("将在默认浏览器打开仓库主页");
  });

  it("aborts the public request after 4s and on unmount, keeping the rail label honest", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const hanging = installFetch((_input, init) => {
      const signal = init?.signal as AbortSignal;
      signals.push(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });
    const view = render(<StarEntry variant="rail" />);
    const trigger = screen.getByTestId("sf-github-star-trigger-rail");
    expect(hanging).toHaveBeenCalledTimes(1);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(3_999);
      await Promise.resolve();
    });
    expect(signals[0]!.aborted).toBe(false);
    expect(trigger.textContent).toBe("Star");
    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(signals[0]!.aborted).toBe(true);
    expect(trigger.textContent).toBe("Star");
    expect(trigger.textContent).not.toMatch(/\d/);
    view.unmount();
    vi.useRealTimers();

    // unmount while a request is in flight aborts it as well
    vi.useFakeTimers();
    const signals2: AbortSignal[] = [];
    installFetch((_input, init) => {
      const signal = init?.signal as AbortSignal;
      signals2.push(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });
    const view2 = render(<StarEntry variant="rail" />);
    expect(signals2).toHaveLength(1);
    expect(signals2[0]!.aborted).toBe(false);
    view2.unmount();
    expect(signals2[0]!.aborted).toBe(true);
  });
});

describe("R-44 rail interaction: close paths, focus and local Escape", () => {
  it("closes with the close button, Escape and outside pointerdown, restoring focus to the trigger", async () => {
    installFetch(async () => { throw new Error("offline"); });
    render(<StarEntry variant="rail" />);
    const trigger = screen.getByTestId("sf-github-star-trigger-rail");

    // close button -> focus back on the trigger
    fireEvent.click(trigger);
    let card = screen.getByTestId("sf-github-star-card-rail");
    expect(document.activeElement).toBe(card);
    fireEvent.click(within(card).getByRole("button", { name: "关闭点星提示" }));
    expect(screen.queryByTestId("sf-github-star-card-rail")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    // Escape pressed on the link inside the portaled card closes it and returns focus
    fireEvent.click(trigger);
    card = screen.getByTestId("sf-github-star-card-rail");
    const link = within(card).getByTestId("sf-github-star-open-rail");
    link.focus();
    expect(document.activeElement).toBe(link);
    const linkEscapeAccepted = fireEvent.keyDown(link, { key: "Escape", bubbles: true, cancelable: true });
    expect(linkEscapeAccepted).toBe(false);
    expect(screen.queryByTestId("sf-github-star-card-rail")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    // Escape on the trigger while the card is open is local as well
    fireEvent.click(trigger);
    expect(screen.getByTestId("sf-github-star-card-rail")).toBeTruthy();
    trigger.focus();
    expect(fireEvent.keyDown(trigger, { key: "Escape", bubbles: true, cancelable: true })).toBe(false);
    expect(screen.queryByTestId("sf-github-star-card-rail")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Escape while focus fell to the body still dismisses the card and restores focus
    fireEvent.click(trigger);
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    expect(fireEvent.keyDown(document.body, { key: "Escape", bubbles: true, cancelable: true })).toBe(false);
    expect(screen.queryByTestId("sf-github-star-card-rail")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // activating the external link closes the card (navigation itself is left to the browser)
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByTestId("sf-github-star-card-rail")).getByTestId("sf-github-star-open-rail"));
    expect(screen.queryByTestId("sf-github-star-card-rail")).toBeNull();

    // outside pointerdown closes
    fireEvent.click(trigger);
    expect(screen.getByTestId("sf-github-star-card-rail")).toBeTruthy();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("sf-github-star-card-rail")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("Escape inside the rail card never reaches an outer dialog or the window guard", async () => {
    installFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const outerClose = vi.fn();
    const overlayId = pushOverlay({
      kind: "dialog",
      modal: false,
      rootEl: null,
      onRequestClose: outerClose,
      dismissOnBackdrop: false,
    });
    const windowBubble = vi.fn();
    const captureGuardHits = vi.fn();
    const captureGuard = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const target = event.target;
      if (target instanceof Element && target.closest("[data-sf-local-escape]")) return;
      captureGuardHits();
    };
    window.addEventListener("keydown", windowBubble);
    window.addEventListener("keydown", captureGuard, true);
    try {
      render(<StarEntry variant="rail" />);
      const trigger = screen.getByTestId("sf-github-star-trigger-rail");
      fireEvent.click(trigger);
      const card = screen.getByTestId("sf-github-star-card-rail");
      expect(document.activeElement).toBe(card);

      const openLink = within(card).getByTestId("sf-github-star-open-rail");
      openLink.focus();
      const accepted = fireEvent.keyDown(openLink, { key: "Escape", bubbles: true, cancelable: true });
      expect(accepted).toBe(false);
      expect(screen.queryByTestId("sf-github-star-card-rail")).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(windowBubble).not.toHaveBeenCalled();
      expect(captureGuardHits).not.toHaveBeenCalled();
      expect(outerClose).not.toHaveBeenCalled();
      expect(getOverlayStack().some(entry => entry.id === overlayId)).toBe(true);

      // Once the card is closed, Escape on the trigger reaches the real overlay manager again.
      fireEvent.keyDown(trigger, { key: "Escape", bubbles: true, cancelable: true });
      expect(outerClose).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", windowBubble);
      window.removeEventListener("keydown", captureGuard, true);
      removeOverlay(overlayId, { restoreFocus: false });
    }
  });
});

describe("R-44 header variant regression and rail stylesheet", () => {
  it("keeps the default header variant's old test ids, relative root, 16px right margin and absolute card", async () => {
    installFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const view = render(<StarEntry />);
    const trigger = screen.getByTestId("sf-github-star-trigger");
    expect(screen.queryByTestId("sf-github-star-trigger-rail")).toBeNull();
    const root = trigger.parentElement as HTMLElement;
    expect(root.className).toBe("sf-star-entry");
    expect(root.style.position).toBe("relative");
    expect(root.style.marginLeft).toBe("auto");
    expect(root.style.marginRight).toBe("16px");

    fireEvent.click(trigger);
    const card = screen.getByTestId("sf-github-star-card");
    expect(card.parentElement).toBe(root);
    expect(root.contains(card)).toBe(true);
    expect(card.style.position).toBe("absolute");
    expect(card.style.right).toBe("0px");
    expect(card.style.width).toBe("320px");
    expect(within(card).getByTestId("sf-github-star-open")).toBeTruthy();
    expect(screen.queryByTestId("sf-github-star-card-rail")).toBeNull();
    expect(document.body.querySelector("[data-sf-portal-root]")).toBeNull();
    view.unmount();

    // explicit variant="header" behaves identically to the default
    render(<StarEntry variant="header" />);
    expect(screen.getByTestId("sf-github-star-trigger")).toBeTruthy();
    expect(screen.queryByTestId("sf-github-star-trigger-rail")).toBeNull();
  });

  it("keeps every rail CSS font-size >= 15px and carries the button/label/container rules", async () => {
    installFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    render(<StarEntry variant="rail" />);
    const trigger = screen.getByTestId("sf-github-star-trigger-rail");
    const root = trigger.parentElement as HTMLElement;
    const css = root.querySelector("style")?.textContent ?? "";
    expect(css).toContain("@media (max-width:900px)");
    expect(css).toContain("@container sfr (max-width:230px){.sf-star-entry-rail .sf-star-entry-label{display:none}}");
    expect(css).toContain("@media (prefers-reduced-motion:reduce)");
    expect(css).toContain(".sfr-root .sf-star-entry-rail .sf-star-entry-btn{");
    expect(css).toContain("border-radius:9px");
    expect(css).toContain("height:32px");
    expect(css).toContain("white-space:nowrap");
    expect(css).toContain(".sfr-root .sf-star-entry-rail .sf-star-entry-btn:hover:enabled{");
    expect(css).toContain("background:var(--sf-surface)");
    expect(css).toContain("color:var(--sf-ink)");
    expect(css).toContain(".sf-star-entry-card-rail .sf-star-entry-open{");
    expect(css).not.toContain("max-width:1180px");
    expect(css).not.toContain("max-width:340px");
    expect(css).not.toContain("#fffdf8");
    expect(css).not.toContain("#163334");
    const cssSizes = Array.from(css.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)).map(match => Number(match[1]));
    expect(cssSizes.length).toBeGreaterThan(0);
    for (const size of cssSizes) expect(size).toBeGreaterThanOrEqual(15);
    const label = trigger.querySelector(".sf-star-entry-label") as HTMLElement;
    expect(label.style.fontSize).toBe("15px");
  });

  it("follows the rail dark theme through runtime tokens on the portaled card", async () => {
    installFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    render(
      <div className="sfr-root sfr-desk" data-theme="dark" data-testid="sidebar-rail">
        <div className="sfr-topbar sfr-scope-bar">
          <button type="button" className="sfr-scope-button">项目一</button>
          <StarEntry variant="rail" />
        </div>
      </div>,
    );
    const trigger = screen.getByTestId("sf-github-star-trigger-rail");
    expect(trigger.closest(".sfr-root")?.getAttribute("data-theme")).toBe("dark");
    fireEvent.click(trigger);
    const card = screen.getByTestId("sf-github-star-card-rail");
    // R-48: the portaled card carries the dark runtime variables instead of fixed hex colours.
    expect(card.style.background).toBe("var(--sf-surface)");
    expect(card.style.color).toBe("var(--sf-ink)");
    expect(card.style.getPropertyValue("--sf-surface")).toBe("#14203b");
    expect(card.style.getPropertyValue("--sf-ink")).toBe("#f4f8ff");
    expect(card.style.fontSize).toBe("15px");
  });
});
