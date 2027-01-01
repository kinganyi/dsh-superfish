// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StarEntry } from "../src/client/stage-n1/shell/StarEntry.tsx";
import { getOverlayStack, pushOverlay, removeOverlay } from "../src/client/platform/overlay-manager.ts";

const REPO_URL = "https://github.com/kinganyi/dsh-superfish";
const CACHE_KEY = "sf.githubStar.cache.v1";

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

// Node 26 shadows jsdom's window.localStorage with an unavailable built-in (same shim as
// tests/v3-fb-r27-orb.test.tsx), so the component's cache paths need a real in-memory Storage.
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
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
});

afterEach(() => {
  cleanup();
  for (const entry of [...getOverlayStack()]) removeOverlay(entry.id, { restoreFocus: false });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  document.body.innerHTML = "";
});

describe("R-33 GitHub star entry (IN-2026-12-28-052)", () => {
  it("renders a collapsed, right-aligned star trigger in the header slot and issues one public GET", async () => {
    const fetchMock = installFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    render(<StarEntry />);

    const trigger = screen.getByTestId("sf-github-star-trigger");
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.getAttribute("type")).toBe("button");
    expect(screen.getByRole("button", { name: "给 SuperFish 点星" })).toBe(trigger);
    expect(trigger.getAttribute("title")).toBe("去 GitHub 给 SuperFish 点颗 Star");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger.querySelector("svg")).toBeTruthy();
    expect(trigger.textContent).toBe("Star");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByTestId("sf-github-star-card")).toBeNull();

    const root = trigger.parentElement;
    expect(root?.className).toBe("sf-star-entry");
    expect(root?.style.position).toBe("relative");
    expect(root?.style.marginLeft).toBe("auto");
    // `flex: none` is normalized by the CSSOM to `0 0 auto`
    expect(root?.style.flexGrow).toBe("0");
    expect(root?.style.flexShrink).toBe("0");
    expect(root?.style.flexBasis).toBe("auto");
    expect(root?.style.marginRight).toBe("16px");

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.github.com/repos/kinganyi/dsh-superfish");
    expect(init?.method).toBe("GET");
    expect(init?.headers).toEqual({ Accept: "application/vnd.github+json" });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("shows the real public stargazers_count and caches it under sf.githubStar.cache.v1", async () => {
    const before = Date.now();
    const fetchMock = installFetch(async () => okResponse({ stargazers_count: 321 }));
    render(<StarEntry />);

    const trigger = screen.getByTestId("sf-github-star-trigger");
    await waitFor(() => expect(trigger.textContent).toBe("Star 321"));
    const label = trigger.querySelector(".sf-star-entry-label") as HTMLElement;
    expect(label.textContent).toBe("Star 321");
    expect(label.style.fontSize).toBe("15px");
    expect(label.style.fontVariantNumeric).toBe("tabular-nums");

    const cached = JSON.parse(window.localStorage.getItem(CACHE_KEY) ?? "null") as { count?: number; at?: number };
    expect(cached.count).toBe(321);
    expect(typeof cached.at).toBe("number");
    expect(cached.at!).toBeGreaterThanOrEqual(before);
    expect(cached.at!).toBeLessThanOrEqual(Date.now());
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    const card = screen.getByTestId("sf-github-star-card");
    expect(card.textContent).toContain("kinganyi/dsh-superfish · 当前 321 Stars");
  });

  it("falls back to plain 'Star' with no invented number on failure, non-2xx or malformed payloads", async () => {
    const cases: Array<{ name: string; impl: (input: unknown, init?: RequestInit) => Promise<unknown> }> = [
      { name: "network reject", impl: async () => { throw new Error("offline"); } },
      { name: "non-2xx", impl: async () => ({ ok: false, status: 500, json: async () => ({ stargazers_count: 999 }) }) },
      { name: "malformed payload", impl: async () => okResponse({ stargazers_count: "321" }) },
      { name: "negative count", impl: async () => okResponse({ stargazers_count: -1 }) },
      { name: "non-finite count", impl: async () => okResponse({ stargazers_count: Number.NaN }) },
      { name: "invalid JSON", impl: async () => ({ ok: true, status: 200, json: async () => { throw new Error("bad json"); } }) },
    ];
    for (const scenario of cases) {
      window.localStorage.clear();
      const fetchMock = installFetch(scenario.impl);
      const view = render(<StarEntry />);
      const trigger = screen.getByTestId("sf-github-star-trigger");
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(trigger.textContent, scenario.name).toBe("Star");
      expect(trigger.textContent, scenario.name).not.toMatch(/\d/);
      expect(window.localStorage.getItem(CACHE_KEY), scenario.name).toBeNull();
      fireEvent.click(trigger);
      const cardText = screen.getByTestId("sf-github-star-card").textContent ?? "";
      expect(cardText, scenario.name).not.toMatch(/当前\s*\d+\s*Stars|已点亮|已点星/);
      expect(cardText, scenario.name).toContain("将在默认浏览器打开仓库主页");
      view.unmount();
    }
  });

  it("uses a fresh cache immediately, ignores stale or malformed cache entries, and never crashes on storage errors", async () => {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ count: 88, at: Date.now() - 1_000 }));
    let resolvePending: ((value: unknown) => void) | undefined;
    const pending = installFetch(() => new Promise((resolve) => { resolvePending = resolve; }));
    const first = render(<StarEntry />);
    const trigger = screen.getByTestId("sf-github-star-trigger");
    await waitFor(() => expect(trigger.textContent).toBe("Star 88"));
    expect(pending).toHaveBeenCalledTimes(1);
    first.unmount();
    resolvePending?.({ ok: false, status: 503, json: async () => ({}) });

    // stale cache (> 1h) is ignored and refreshed from the API
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ count: 5, at: Date.now() - 3_600_001 }));
    installFetch(async () => okResponse({ stargazers_count: 42 }));
    render(<StarEntry />);
    const trigger2 = screen.getByTestId("sf-github-star-trigger");
    await waitFor(() => expect(trigger2.textContent).toBe("Star 42"));
    const refreshed = JSON.parse(window.localStorage.getItem(CACHE_KEY) ?? "null") as { count?: number };
    expect(refreshed.count).toBe(42);

    cleanup();
    const malformed = [
      "not-json",
      JSON.stringify({ count: -3, at: Date.now() }),
      JSON.stringify({ count: 1.5, at: Date.now() }),
      JSON.stringify({ count: 10, at: "today" }),
      JSON.stringify({ count: "12", at: Date.now() }),
    ];
    for (const raw of malformed) {
      window.localStorage.setItem(CACHE_KEY, raw);
      const rejected = installFetch(async () => { throw new Error("offline"); });
      const view = render(<StarEntry />);
      const trigger3 = screen.getByTestId("sf-github-star-trigger");
      await waitFor(() => expect(rejected).toHaveBeenCalledTimes(1));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(trigger3.textContent).toBe("Star");
      view.unmount();
    }

    // Storage access that throws must stay silent (no error UI, plain Star).
    cleanup();
    const getItemSpy = vi.spyOn(storage, "getItem").mockImplementation(() => { throw new Error("denied"); });
    const setItemSpy = vi.spyOn(storage, "setItem").mockImplementation(() => { throw new Error("denied"); });
    installFetch(async () => okResponse({ stargazers_count: 7 }));
    render(<StarEntry />);
    const trigger4 = screen.getByTestId("sf-github-star-trigger");
    await waitFor(() => expect(trigger4.textContent).toBe("Star 7"));
    expect(screen.queryByRole("alert")).toBeNull();
    getItemSpy.mockRestore();
    setItemSpy.mockRestore();
  });

  it("opens a lightweight inline invitation card with exactly one external primary link, honest copy and >=15px text", async () => {
    const fetchMock = installFetch(async () => okResponse({ stargazers_count: 321 }));
    render(<StarEntry />);
    const trigger = screen.getByTestId("sf-github-star-trigger");
    await waitFor(() => expect(trigger.textContent).toBe("Star 321"));

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const card = screen.getByTestId("sf-github-star-card");
    expect(screen.getByRole("dialog", { name: "给 SuperFish 点星" })).toBe(card);
    expect(card.hasAttribute("data-sf-local-escape")).toBe(true);
    const root = trigger.parentElement as HTMLElement;
    expect(root.contains(card)).toBe(true);
    expect(root.hasAttribute("data-sf-local-escape")).toBe(true);
    expect(document.querySelector("[data-sf-portal-root]")).toBeNull();
    expect(document.querySelector(".sf-modal-backdrop, .sf-dialog-backdrop")).toBeNull();

    // inline, solid, below-trigger positioning
    expect(card.style.position).toBe("absolute");
    expect(card.style.zIndex).toBe("80");
    expect(card.style.width).toBe("320px");
    expect(card.style.background).not.toBe("");
    expect(card.style.background).not.toContain("transparent");
    expect(card.style.fontSize).toBe("15px");
    expect(card.textContent).toBeTruthy();

    // the only primary action is a standard external link
    const open = within(card).getByTestId("sf-github-star-open");
    expect(open.tagName).toBe("A");
    expect(open.getAttribute("href")).toBe(REPO_URL);
    expect((open as HTMLAnchorElement).href).toBe(REPO_URL);
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    expect(open.classList.contains("sf-btn-primary")).toBe(true);
    expect(document.querySelectorAll(".sf-btn-primary").length).toBe(1);
    expect(card.querySelectorAll(".sf-btn-primary").length).toBe(1);
    expect(open.textContent).toBe("去 GitHub 点亮 Star");

    const close = within(card).getByRole("button", { name: "关闭点星提示" });
    expect(close.textContent).toBe("×");
    expect(close.classList.contains("sf-btn-primary")).toBe(false);
    expect(close.classList.contains("sf-btn-ghost")).toBe(true);
    expect(within(card).getAllByRole("button").length).toBe(1);

    const text = card.textContent ?? "";
    expect(text).toContain("给 SuperFish 点颗星");
    expect(text).toContain("SuperFish 是开源作品。如果觉得它好用，欢迎去 GitHub 点亮一颗免费 Star，让更多人看到这个项目。");
    expect(text).toContain("kinganyi/dsh-superfish · 当前 321 Stars");
    expect(text).toContain("将在默认浏览器打开仓库主页，登录 GitHub 后点击 Star 即可");
    expect(text).not.toMatch(/已点亮|已点星|点亮成功|已成功|已 Star/);
    expect(text).not.toContain("您");
    expect(text).not.toContain("Owner");

    // every inline font size and every font-size declared by the component stylesheet is >= 15px
    const inlineSizes = [card, ...Array.from(card.querySelectorAll<HTMLElement>("*"))]
      .map(el => el.style.fontSize)
      .filter(Boolean)
      .map(parseFloat);
    expect(inlineSizes.length).toBeGreaterThan(0);
    for (const size of inlineSizes) expect(size).toBeGreaterThanOrEqual(15);
    const css = root.querySelector("style")?.textContent ?? "";
    expect(css).toContain("@media (max-width:900px)");
    expect(css).toContain("@media (prefers-reduced-motion:reduce)");
    expect(css).not.toContain(".sf-star-entry-label{display:none}");
    expect(css).not.toContain("max-width:1180px");
    const cssSizes = Array.from(css.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/g)).map(match => Number(match[1]));
    expect(cssSizes.length).toBeGreaterThan(0);
    for (const size of cssSizes) expect(size).toBeGreaterThanOrEqual(15);

    // pointerdown inside stays open; outside closes; close button restores focus
    fireEvent.pointerDown(card);
    expect(screen.queryByTestId("sf-github-star-card")).toBe(card);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("sf-github-star-card")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByTestId("sf-github-star-card")).getByRole("button", { name: "关闭点星提示" }));
    expect(screen.queryByTestId("sf-github-star-card")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // opening / closing never POSTs: the only request is the single public GET
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(init?.method ?? "GET").toBe("GET");
    expect(String(init?.method ?? "GET")).not.toContain("POST");
  });

  it("Escape closes only the star card: native propagation stops, focus returns, and the real overlay manager keeps the outer dialog open", async () => {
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
      render(<StarEntry />);
      const trigger = screen.getByTestId("sf-github-star-trigger");
      fireEvent.click(trigger);
      const card = screen.getByTestId("sf-github-star-card");
      expect(document.activeElement).toBe(card);

      // Escape pressed on the primary link inside the card
      const openLink = within(card).getByTestId("sf-github-star-open");
      openLink.focus();
      expect(document.activeElement).toBe(openLink);
      const linkEscapeAccepted = fireEvent.keyDown(openLink, { key: "Escape", bubbles: true, cancelable: true });
      expect(linkEscapeAccepted).toBe(false); // preventDefault was called
      expect(screen.queryByTestId("sf-github-star-card")).toBeNull();
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement).toBe(trigger);
      expect(windowBubble).not.toHaveBeenCalled();
      expect(captureGuardHits).not.toHaveBeenCalled();
      expect(outerClose).not.toHaveBeenCalled();
      expect(getOverlayStack().some(entry => entry.id === overlayId)).toBe(true);

      // Escape on the trigger while the card is open is also local (root marker covers the trigger)
      fireEvent.click(trigger);
      expect(screen.getByTestId("sf-github-star-card")).toBeTruthy();
      trigger.focus();
      const triggerEscapeAccepted = fireEvent.keyDown(trigger, { key: "Escape", bubbles: true, cancelable: true });
      expect(triggerEscapeAccepted).toBe(false);
      expect(screen.queryByTestId("sf-github-star-card")).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(outerClose).not.toHaveBeenCalled();
      expect(windowBubble).not.toHaveBeenCalled();

      // Once the card is closed, Escape on the trigger reaches the real overlay manager again
      fireEvent.keyDown(trigger, { key: "Escape", bubbles: true, cancelable: true });
      expect(outerClose).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", windowBubble);
      window.removeEventListener("keydown", captureGuard, true);
      removeOverlay(overlayId, { restoreFocus: false });
    }
  });

  it("Escape dismisses the card even if focus fell to the body, and restores focus to the trigger", async () => {
    installFetch(async () => { throw new Error("offline"); });
    render(<StarEntry />);
    const trigger = screen.getByTestId("sf-github-star-trigger");
    fireEvent.click(trigger);
    expect(screen.getByTestId("sf-github-star-card")).toBeTruthy();
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    const accepted = fireEvent.keyDown(document.body, { key: "Escape", bubbles: true, cancelable: true });
    expect(accepted).toBe(false);
    expect(screen.queryByTestId("sf-github-star-card")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("removes the outside-pointerdown listener when unmounted", async () => {
    installFetch(async () => { throw new Error("offline"); });
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const view = render(<StarEntry />);
    fireEvent.click(screen.getByTestId("sf-github-star-trigger"));
    const pointerAdd = addSpy.mock.calls.find(call => call[0] === "pointerdown");
    expect(pointerAdd).toBeTruthy();
    const handler = pointerAdd![1];
    view.unmount();
    expect(removeSpy.mock.calls.some(call => call[0] === "pointerdown" && call[1] === handler)).toBe(true);
  });

  it("pushes the trigger left so it never overlaps window controls, and falls back to 16px without controls", async () => {
    installFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));

    // no measurable controls: default 16px allowance
    const first = render(<StarEntry />);
    expect((screen.getByTestId("sf-github-star-trigger").parentElement as HTMLElement).style.marginRight).toBe("16px");
    first.unmount();

    const controls = document.createElement("div");
    controls.setAttribute("data-window-controls", "");
    document.body.appendChild(controls);
    const ctrlRect = makeRect(1800, 0, 138, 36);
    const baseBtn = { left: 1720, top: 16, right: 1850, bottom: 48, width: 130, height: 32 };
    const buttonRect = (el: HTMLElement): DOMRect => {
      const root = el.parentElement as HTMLElement | null;
      const margin = root ? Number.parseFloat(root.style.marginRight || "0") || 0 : 16;
      const shift = Math.max(0, margin - 16);
      return {
        x: baseBtn.left - shift,
        y: baseBtn.top,
        left: baseBtn.left - shift,
        right: baseBtn.right - shift,
        top: baseBtn.top,
        bottom: baseBtn.bottom,
        width: baseBtn.width,
        height: baseBtn.height,
        toJSON: () => ({}),
      } as DOMRect;
    };
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === controls) return ctrlRect;
      if (this.classList.contains("sf-star-entry-btn")) return buttonRect(this);
      return makeRect(0, 0, 0, 0);
    });
    try {
      render(<StarEntry />);
      const trigger = screen.getByTestId("sf-github-star-trigger");
      const root = trigger.parentElement as HTMLElement;
      // base right 1850 vs. controls left 1800: needs 62px more than the default 16px margin
      await waitFor(() => expect(root.style.marginRight).toBe("78px"));
      const shifted = trigger.getBoundingClientRect();
      // shifted right = 1850 - (78 - 16) = 1788 = controls.left - 12
      expect(shifted.right).toBe(1788);
      expect(shifted.right).toBeLessThanOrEqual(ctrlRect.left - 12);
      const c = controls.getBoundingClientRect();
      expect(shifted.right <= c.left || shifted.bottom <= c.top || shifted.top >= c.bottom).toBe(true);

      // resize after the controls disappear: back to the default 16px margin
      controls.remove();
      fireEvent(window, new Event("resize"));
      await waitFor(() => expect(root.style.marginRight).toBe("16px"));
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("drops the card below floating window controls and pulls it left so its right edge stays in the viewport", async () => {
    installFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const widthDescriptor = Object.getOwnPropertyDescriptor(window, "innerWidth");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1920 });
    const controls = document.createElement("div");
    controls.setAttribute("data-window-controls", "");
    document.body.appendChild(controls);
    const ctrlRect = makeRect(1800, 0, 138, 36);
    // Natural card rect (top 10, right 1840) overlaps the controls (left 1800, bottom 36).
    const natural = { left: 1520, top: 10, width: 320, height: 240 };
    const cardRect = (el: HTMLElement): DOMRect => {
      const mt = Number.parseFloat(el.style.marginTop || "0") || 0;
      const dxMatch = /translateX\((-?\d+(?:\.\d+)?)px\)/.exec(el.style.transform || "");
      const dx = dxMatch ? Number(dxMatch[1]) : 0;
      return makeRect(natural.left + dx, natural.top + mt, natural.width, natural.height);
    };
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === controls) return ctrlRect;
      if (this.classList.contains("sf-star-entry-card")) return cardRect(this);
      return makeRect(0, 0, 0, 0);
    });
    try {
      render(<StarEntry />);
      fireEvent.click(screen.getByTestId("sf-github-star-trigger"));
      const card = screen.getByTestId("sf-github-star-card");
      // card top 10 < controls bottom 36 and overlaps horizontally -> drop to 36 + 8 = 44 (marginTop 34)
      await waitFor(() => expect(card.style.marginTop).toBe("34px"));
      const shifted = card.getBoundingClientRect();
      expect(shifted.top).toBeGreaterThanOrEqual(ctrlRect.bottom + 8);
      expect(shifted.top).toBe(44);
      expect(shifted.right).toBeLessThanOrEqual(1920 - 8);

      // A card whose natural right edge (2040) overflows the 1920px viewport gets translated left.
      natural.left = 1720;
      fireEvent(window, new Event("resize"));
      await waitFor(() => expect(card.style.transform).toBe("translateX(-128px)"));
      // top was already shifted to 44, so it is below the controls and no longer needs an extra drop
      expect(card.getBoundingClientRect().right).toBe(1920 - 8);
      expect(card.getBoundingClientRect().top).toBe(44);
    } finally {
      rectSpy.mockRestore();
      controls.remove();
      if (widthDescriptor) Object.defineProperty(window, "innerWidth", widthDescriptor);
      else delete (window as unknown as { innerWidth?: number }).innerWidth;
    }
  });

  it("aborts the public request after 4s and on unmount, keeping the label honest", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const hanging = installFetch((_input, init) => {
      const signal = init?.signal as AbortSignal;
      signals.push(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });
    const view = render(<StarEntry />);
    const trigger = screen.getByTestId("sf-github-star-trigger");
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
    const view2 = render(<StarEntry />);
    expect(signals2).toHaveLength(1);
    expect(signals2[0]!.aborted).toBe(false);
    view2.unmount();
    expect(signals2[0]!.aborted).toBe(true);
  });

  it("does not open a real Node/undici socket from a jsdom shell test when fetch was left unstubbed", async () => {
    expect(navigator.userAgent).toMatch(/jsdom/i);
    const calls: unknown[] = [];
    function nativeLikeFetch(input: unknown, _init?: RequestInit): Promise<unknown> {
      // undiciModule (marker matching Node's real global fetch source)
      calls.push(input);
      return Promise.resolve({ ok: false, status: 503, json: async () => ({}) });
    }
    vi.stubGlobal("fetch", nativeLikeFetch);
    window.localStorage.setItem(CACHE_KEY, JSON.stringify({ count: 9, at: Date.now() }));
    render(<StarEntry />);
    const trigger = screen.getByTestId("sf-github-star-trigger");
    await waitFor(() => expect(trigger.textContent).toBe("Star 9"));
    await act(async () => { await Promise.resolve(); });
    expect(calls).toEqual([]);
  });

  it("uses the shared --sf-focus-ring fallback chain and leaves no undefined --sf-star-cta token", () => {
    const source = readFileSync(join(process.cwd(), "src/client/stage-n1/shell/StarEntry.tsx"), "utf8");
    expect(source).not.toContain("--sf-star-cta");
    const chain = "var(--sf-focus-ring, var(--sf-btn-primary-bg, var(--sf-accent)))";
    expect(source).not.toContain("#075c63");
    expect(source).toContain(chain);
    const focusRules = Array.from(source.matchAll(/[^\n]*:focus-visible\{[^\n]*\}/g)).map(match => match[0]);
    const closeRule = focusRules.find(rule => rule.includes(".sf-star-entry-close:focus-visible"));
    expect(closeRule).toBeTruthy();
    expect(closeRule).toContain(`outline:2px solid ${chain}`);
    const openRule = focusRules.find(rule => rule.includes(".sf-star-entry-card-rail .sf-star-entry-open:focus-visible"));
    expect(openRule).toContain(`outline:2px solid ${chain}`);
    const triggerRule = focusRules.find(rule => rule.includes(".sf-star-entry-btn:focus-visible"));
    expect(triggerRule).toContain(`outline:2px solid ${chain}`);
    expect(focusRules.filter(rule => rule.includes(chain)).length).toBeGreaterThanOrEqual(3);
  });
});
