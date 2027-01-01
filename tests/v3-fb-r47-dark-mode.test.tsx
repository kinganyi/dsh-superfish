// @vitest-environment jsdom
/**
 * R-47 dark-mode regressions.
 *
 * - Sidebar rail: every tab content container renders a nested `.sfr-root` inside the outer
 *   `section.sfr-desk[data-theme]`; the nested root must inherit the desk's `color-scheme`
 *   (otherwise `.sfr-root{color-scheme:light}` makes every `light-dark()` paper token resolve
 *   to its light half, producing pure-white buttons and unreadable ink in dark mode).
 * - Header StarEntry: the light-only button background and the `#fffdf8` floating card must
 *   follow `.n1-shell[data-theme=dark]` with readable dark ink and secondary text.
 * - SfSelect / SessionForwardDialog: body-portaled popovers rendered outside a SurfaceScope
 *   must fall back to the real host DOM dark state (`body[data-ds-dark-theme]`), not "light".
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sidebarRailCss } from "../src/client/sidebar-rail/styles.ts";
import { railPrint } from "../src/client/sidebar-rail/railPrint.ts";
import { SidebarRailView } from "../src/client/sidebar-rail/view.tsx";
import { createSidebarRailStore } from "../src/client/sidebar-rail/store.ts";
import { StarEntry } from "../src/client/stage-n1/shell/StarEntry.tsx";
import { SfSelect } from "../src/client/components/ui/SfSelect.tsx";
import { SessionForwardDialog } from "../src/client/forward/SessionForwardDialog.tsx";
import { readHostDarkFromDom } from "../src/client/platform/surface-scope.tsx";
import { resetLibraryStores } from "../src/client/library-core/store.ts";
import { clearRememberedViewTabs } from "../src/client/sidebar-rail/state.ts";
import { resolvePalette, tokensToCssVars } from "../src/client/theme.ts";
import { getOverlayStack, removeOverlay } from "../src/client/platform/overlay-manager.ts";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";
import type { RailContextDto, RailNoteDto } from "../src/shared/sidebar-rail-contract.ts";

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

/** WCAG 2.x relative luminance contrast ratio between two `#rrggbb` colours. */
function contrastRatio(foreground: string, background: string): number {
  const lum = (hex: string): number => {
    const raw = hex.replace("#", "");
    const channels = [0, 2, 4].map((offset) => Number.parseInt(raw.slice(offset, offset + 2), 16) / 255);
    const linear = channels.map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
    return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
  };
  const a = lum(foreground);
  const b = lum(background);
  const lighter = Math.max(a, b);
  const darker = Math.min(a, b);
  return (lighter + 0.05) / (darker + 0.05);
}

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

beforeEach(() => {
  storage = memoryStorage();
  Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
  try {
    Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  } catch { /* window === globalThis */ }
});

afterEach(() => {
  cleanup();
  document.body.removeAttribute("data-ds-dark-theme");
  document.body.innerHTML = "";
  for (const entry of [...getOverlayStack()]) removeOverlay(entry.id, { restoreFocus: false });
  clearRememberedViewTabs();
  resetLibraryStores();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("R-47 rail dark tokens: nested .sfr-root inherits the desk color-scheme", () => {
  it("emits the inherit rule after the dark desk rule (and after the generic light .sfr-root rule)", () => {
    const darkRule = ".sfr-desk[data-theme=dark]{color-scheme:dark}";
    const inheritRule = ".sfr-desk .sfr-root{color-scheme:inherit}";
    // railPrint owns the fix: outer dark rule stays, nested root inherits after it.
    expect(railPrint).toContain(darkRule);
    expect(railPrint).toContain(inheritRule);
    expect(railPrint.indexOf(inheritRule)).toBeGreaterThan(railPrint.indexOf(darkRule));
    // Full sidebar stylesheet: generic `.sfr-root{...color-scheme:light...}` comes earlier, and
    // the two-class `.sfr-desk .sfr-root` rule (higher specificity) wins for nested roots.
    const lightGeneric = sidebarRailCss.indexOf("color-scheme:light");
    expect(lightGeneric).toBeGreaterThanOrEqual(0);
    expect(sidebarRailCss.indexOf(inheritRule)).toBeGreaterThan(lightGeneric);
    expect(sidebarRailCss.indexOf(darkRule)).toBeGreaterThan(lightGeneric);
    // The fix's selector has higher specificity than `.sfr-root` and `.sfr-root[data-theme=dark]`.
    expect(inheritRule).toContain(".sfr-desk .sfr-root");
  });

  it("renders the real SidebarRailView with data-theme=dark and the nested .sfr-root content container", async () => {
    document.body.setAttribute("data-ds-dark-theme", "");
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("api.github.com")) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ ok: true, data: { items: [] } }) };
    }));
    const m = makeRailMocks();
    const store = createSidebarRailStore(m as unknown as RailClient, { uuid: () => "r" });
    await act(async () => { await store.setSessionUid("ses_1"); });
    render(<SidebarRailView store={store} />);
    const rail = screen.getByTestId("sidebar-rail");
    expect(rail.getAttribute("data-theme")).toBe("dark");
    expect(rail.classList.contains("sfr-desk")).toBe(true);
    expect(rail.classList.contains("sfr-root")).toBe(true);
    // The materials tab body is the real nested `.sfr-root` container that must inherit dark.
    const inner = rail.querySelector(".sfr-materials-workbench") as HTMLElement;
    expect(inner).toBeTruthy();
    expect(inner.classList.contains("sfr-root")).toBe(true);
    expect(inner.hasAttribute("data-theme")).toBe(false);
    expect(inner.parentElement).toBe(rail);
    // The guide button ("提示词") and kind chips are rendered from the real component.
    const guide = rail.querySelector(".sfr-materials-guide") as HTMLButtonElement;
    expect(guide).toBeTruthy();
    expect(guide.textContent).toBe("提示词");
    expect(rail.querySelector(".sfr-plus")?.textContent).toContain("＋ 新增");
    // The stylesheet that ships with the rail contains the inherit rule (injected via ensureSidebarRailStyle
    // only in real hosts; the static export is what this regression locks).
    expect(sidebarRailCss).toContain(".sfr-desk .sfr-root{color-scheme:inherit}");
  });
});

describe("R-47 header StarEntry dark theme", () => {
  const darkPalette = resolvePalette("dark", true);
  const lightPalette = resolvePalette("light", false);

  it("uses runtime tokens so the header trigger and card follow .n1-shell[data-theme=dark] without hardcoded branches", () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
    const view = render(
      <div className="n1-shell" data-theme="dark" style={tokensToCssVars(darkPalette)}>
        <StarEntry />
      </div>,
    );
    const trigger = screen.getByTestId("sf-github-star-trigger");
    const css = view.container.querySelector("style")?.textContent ?? "";
    expect(css).toContain(".sf-star-entry-btn{");
    expect(css).toContain("background:var(--sf-surface)");
    expect(css).toContain("color:var(--sf-ink)");
    expect(css).toContain(".sf-star-entry-btn:hover{");
    expect(css).toContain("background:var(--sf-surface-hover)");
    // R-48: hardcoded dark/light branches are gone; the shell's inline tokens decide.
    expect(css).not.toContain(".n1-shell[data-theme=dark] .sf-star-entry-btn");
    expect(css).not.toContain("#1b2127");
    expect(css).not.toContain("#29343b");
    expect(css).not.toContain("rgba(255,253,248,0.75)");

    fireEvent.click(trigger);
    const card = screen.getByTestId("sf-github-star-card");
    expect(card.style.background).toBe("var(--sf-surface)");
    expect(card.style.color).toBe("var(--sf-ink)");
    expect(card.style.border).toContain("var(--sf-border)");
    // Secondary text (repo/count line + bottom hint) follows the shell secondary ink.
    const paragraphs = Array.from(card.querySelectorAll("p")) as HTMLElement[];
    const muted = paragraphs.filter((p) => p.style.color);
    expect(muted.length).toBeGreaterThanOrEqual(2);
    for (const p of muted) expect(p.style.color).toContain("var(--sf-ink-2)");
    const shell = view.container.firstElementChild as HTMLElement;
    expect(shell.style.getPropertyValue("--sf-surface")).toBe("#14203b");
    expect(shell.style.getPropertyValue("--sf-ink")).toBe("#f4f8ff");
    expect(contrastRatio(darkPalette.ink, darkPalette.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkPalette.ink2, darkPalette.surface)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps the light header card on runtime tokens outside a dark shell", () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
    render(
      <div className="n1-shell" data-theme="light" style={tokensToCssVars(lightPalette)}>
        <StarEntry />
      </div>,
    );
    fireEvent.click(screen.getByTestId("sf-github-star-trigger"));
    const card = screen.getByTestId("sf-github-star-card");
    expect(card.style.background).toBe("var(--sf-surface)");
    expect(card.style.color).toBe("var(--sf-ink)");
    expect(card.style.border).toContain("var(--sf-border)");
  });
});

describe("R-47 SfSelect host dark fallback without SurfaceScope", () => {
  it("detects body[data-ds-dark-theme], marks the popover dark and sets colorScheme + dark tokens", () => {
    document.body.setAttribute("data-ds-dark-theme", "");
    expect(readHostDarkFromDom()).toBe(true);
    render(
      <SfSelect
        value="a"
        ariaLabel="测试下拉"
        options={[{ value: "a", label: "选项甲" }, { value: "b", label: "选项乙" }]}
        onChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "测试下拉" }));
    const popover = document.body.querySelector('[data-sf-select-popover="true"]') as HTMLElement;
    expect(popover).toBeTruthy();
    expect(popover.getAttribute("data-theme")).toBe("dark");
    expect(popover.style.colorScheme).toBe("dark");
    expect(popover.style.getPropertyValue("--sf-surface")).toBe("#14203b");
    expect(popover.style.getPropertyValue("--sf-ink")).toBe("#f4f8ff");
    expect(popover.style.getPropertyValue("--sf-ink-2")).toBe("#c9d8f7");
    expect(contrastRatio(popover.style.getPropertyValue("--sf-ink"), popover.style.getPropertyValue("--sf-surface"))).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(popover.style.getPropertyValue("--sf-ink-2"), popover.style.getPropertyValue("--sf-surface"))).toBeGreaterThanOrEqual(3);
  });

  it("keeps the light fallback when the host DOM is not dark", () => {
    render(
      <SfSelect
        value="a"
        ariaLabel="测试下拉"
        options={[{ value: "a", label: "选项甲" }]}
        onChange={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "测试下拉" }));
    const popover = document.body.querySelector('[data-sf-select-popover="true"]') as HTMLElement;
    expect(popover.getAttribute("data-theme")).toBe("light");
    expect(popover.style.colorScheme).toBe("light");
    expect(popover.style.getPropertyValue("--sf-surface")).toBe("#ffffff");
  });
});

describe("R-47 SessionForwardDialog host dark fallback without SurfaceScope", () => {
  const SESSIONS = [
    { sessionId: "sess-self", sessionUid: "u_self", host: "dsh", title: "当前会话自己", status: "active", lastSeenAt: "2026-12-29T05:00:00.000Z" },
    { sessionId: "sess-recent", sessionUid: "u_recent", host: "dsh", title: "最近的写作会话", botName: "超级肥鱼", cwd: "I:\\work\\novel", status: "active", lastSeenAt: "2026-12-29T04:00:00.000Z" },
  ];

  it("portals a data-theme=dark dropdown with colorScheme=dark and dark tokens when body is dark", async () => {
    document.body.setAttribute("data-ds-dark-theme", "");
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/sessions")) {
        return { ok: true, status: 200, json: async () => ({ ok: true, data: SESSIONS, error: null }) };
      }
      return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: "NOT_FOUND" } }) };
    }));
    render(
      <SessionForwardDialog
        open
        selectedText="一段正文"
        sourceLabel="当前会话选段"
        currentHostSessionId="sess-self"
        onClose={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getAllByTestId("session-forward-item").length).toBeGreaterThan(0));
    fireEvent.click(screen.getByTestId("session-forward-trigger"));
    const dropdown = screen.getByTestId("session-forward-dropdown");
    expect(dropdown.getAttribute("data-theme")).toBe("dark");
    expect(dropdown.style.colorScheme).toBe("dark");
    expect(dropdown.style.getPropertyValue("--sf-surface")).toBe("#14203b");
    expect(dropdown.style.getPropertyValue("--sf-ink")).toBe("#f4f8ff");
    expect(dropdown.style.getPropertyValue("--sf-ink-2")).toBe("#c9d8f7");
    expect(contrastRatio(dropdown.style.getPropertyValue("--sf-ink"), dropdown.style.getPropertyValue("--sf-surface"))).toBeGreaterThanOrEqual(4.5);
  });

});
