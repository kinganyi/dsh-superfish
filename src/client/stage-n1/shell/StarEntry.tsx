import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import { Stamp } from "../../atelier/Print.tsx";
import { resolvePalette, tokensToCssVars } from "../../theme.ts";
import { useResolvedPalette, useThemeStore } from "../../theme-store.ts";

/** Public repository the star invitation leads to (the user signs in and stars it themselves). */
const REPO_URL = "https://github.com/kinganyi/dsh-superfish";
const REPO_API_URL = "https://api.github.com/repos/kinganyi/dsh-superfish";
const STAR_CACHE_KEY = "sf.githubStar.cache.v1";
const STAR_CACHE_TTL_MS = 3_600_000;
const STAR_FETCH_TIMEOUT_MS = 4_000;
const WINDOW_CONTROLS_SELECTOR = "[data-window-controls]";
const WINDOW_CONTROLS_CLEARANCE = 12;
const DEFAULT_MARGIN_RIGHT = 16;
/** Fallback card height used until the rail card has been laid out (real height is measured after mount). */
const RAIL_CARD_FALLBACK_HEIGHT = 248;
const RAIL_CARD_MAX_WIDTH = 320;
const RAIL_CARD_VIEWPORT_MARGIN = 8;
const RAIL_CARD_GAP = 8;
const RAIL_CARD_Z_INDEX = 950;

const STAR_ENTRY_CSS = `
.sf-star-entry-btn{box-sizing:border-box;height:32px;min-height:32px;padding:0 10px;border-radius:9px;border:1px solid var(--sf-hairline,var(--sf-border));background:var(--sf-surface);color:var(--sf-ink);display:inline-flex;align-items:center;gap:6px;font-family:inherit;font-size:15px;line-height:22px;font-weight:500;white-space:nowrap;cursor:pointer;flex:none;appearance:none;box-shadow:none;transition:background-color .16s ease,border-color .16s ease,color .16s ease}
.sf-star-entry-btn svg{flex:none;display:block}
.sf-star-entry-btn:hover{border-color:var(--sf-accent);background:var(--sf-surface-hover)}
.sf-star-entry-btn:focus-visible{outline:2px solid var(--sf-focus-ring, var(--sf-btn-primary-bg, var(--sf-accent)));outline-offset:2px}
.sf-star-entry-label{font-size:15px;font-variant-numeric:tabular-nums;white-space:nowrap}
.sf-star-entry-card:focus{outline:none}
.sf-star-entry-close{flex:none;font-size:16px;line-height:1;min-height:32px;min-width:32px;padding:4px 8px}
.sf-star-entry-open{display:inline-flex;align-items:center;justify-content:center;width:100%;min-height:36px;font-size:15px;text-decoration:none;box-sizing:border-box}
@media (max-width:1100px){.sf-star-entry-btn{padding:0 8px;gap:4px;min-width:34px;justify-content:center}}
@media (max-width:900px){.sf-star-entry-btn{padding:0 8px;gap:4px}}
@media (prefers-reduced-motion:reduce){.sf-star-entry-btn{transition:none}}
`;

/**
 * R-44 rail variant styles. Scoped under `.sfr-root` so they outrank the generic
 * `.sfr-root button` rules (border-radius / padding / background / hover); the portaled card
 * lives under <body>, so its own rules are scoped to `.sf-star-entry-card-rail` instead.
 */
const STAR_ENTRY_RAIL_CSS = `
.sfr-root .sf-star-entry-rail{flex:none;margin-left:auto;margin-right:0;max-width:100%}
.sfr-root .sf-star-entry-rail .sf-star-entry-btn{box-sizing:border-box;height:32px;min-height:32px;padding:0 9px;border-radius:9px;border:1px solid var(--sf-hairline,var(--sf-border));background:var(--sf-surface);color:var(--sf-ink);display:inline-flex;align-items:center;gap:6px;font-family:inherit;font-size:15px;line-height:22px;font-weight:500;white-space:nowrap;cursor:pointer;flex:none;appearance:none;max-width:100%;box-shadow:none;transition:background-color .16s ease,border-color .16s ease,color .16s ease}
.sfr-root .sf-star-entry-rail .sf-star-entry-btn:hover:enabled{border-color:var(--sf-accent);background:var(--sf-surface-hover);color:var(--sf-ink)}
.sfr-root .sf-star-entry-rail .sf-star-entry-btn:active:enabled{opacity:.86}
.sfr-root .sf-star-entry-rail .sf-star-entry-btn:focus-visible{outline:2px solid var(--sf-focus-ring, var(--sf-btn-primary-bg, var(--sf-accent)));outline-offset:2px}
.sf-star-entry-card-rail{font-family:var(--sf-font-sans,var(--dsw-font-family,'Microsoft YaHei UI','PingFang SC',system-ui,sans-serif))}
.sf-star-entry-card-rail .sf-star-entry-open{display:inline-flex;align-items:center;justify-content:center;width:100%;min-height:36px;padding:6px 14px;border:0;border-radius:9px;background:var(--sf-btn-primary-bg,var(--sf-accent));color:var(--sf-btn-primary-fg);font-family:inherit;font-size:15px;line-height:22px;font-weight:600;text-decoration:none;cursor:pointer;box-sizing:border-box;box-shadow:none}
.sf-star-entry-card-rail .sf-star-entry-open:hover{background:var(--sf-btn-primary-hover-bg,var(--sf-accent-2));color:var(--sf-btn-primary-fg)}
.sf-star-entry-card-rail .sf-star-entry-open:focus-visible{outline:2px solid var(--sf-focus-ring, var(--sf-btn-primary-bg, var(--sf-accent)));outline-offset:2px}
.sf-star-entry-card-rail .sf-star-entry-close{display:inline-flex;align-items:center;justify-content:center;flex:none;font-size:18px;line-height:1;min-height:32px;min-width:32px;padding:4px 8px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--sf-ink-2);font-family:inherit;cursor:pointer;box-sizing:border-box;box-shadow:none}
.sf-star-entry-card-rail .sf-star-entry-close:hover{background:var(--sf-surface-hover);color:var(--sf-ink)}
.sf-star-entry-card-rail .sf-star-entry-close:focus-visible{outline:2px solid var(--sf-focus-ring, var(--sf-btn-primary-bg, var(--sf-accent)));outline-offset:2px}
@container sfr (max-width:230px){.sf-star-entry-rail .sf-star-entry-label{display:none}}
@media (prefers-reduced-motion:reduce){.sfr-root .sf-star-entry-rail .sf-star-entry-btn{transition:none}}
`;

interface VisibleRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

function isVisibleRect(rect: VisibleRect): boolean {
  return (
    Number.isFinite(rect.left)
    && Number.isFinite(rect.top)
    && Number.isFinite(rect.right)
    && Number.isFinite(rect.bottom)
    && rect.width > 0
    && rect.height > 0
  );
}

function readWindowControlsRect(doc: Document): VisibleRect | null {
  const el = doc.querySelector<HTMLElement>(WINDOW_CONTROLS_SELECTOR);
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const rect = el.getBoundingClientRect();
  return isVisibleRect(rect) ? rect : null;
}

interface RailPlacement {
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

function readViewportSize(win: Window): { width: number; height: number } {
  let width = 0;
  let height = 0;
  try {
    const docEl = win.document?.documentElement;
    width = Number.isFinite(win.innerWidth) && win.innerWidth > 0 ? win.innerWidth : (docEl ? docEl.clientWidth : 0);
    height = Number.isFinite(win.innerHeight) && win.innerHeight > 0 ? win.innerHeight : (docEl ? docEl.clientHeight : 0);
  } catch { /* ignore: callers fall back to a nominal viewport */ }
  return { width, height };
}

/**
 * Viewport-space placement for the rail card (position: fixed, rendered in a body portal so the
 * narrow sidebar's overflow/containment cannot clip it). Right-aligned to the trigger, clamped to
 * the viewport; flips above the trigger when below would overflow; then dodges window controls.
 */
function computeRailPlacement(
  triggerRect: VisibleRect,
  cardHeight: number,
  viewport: { width: number; height: number },
  controls: VisibleRect | null,
): RailPlacement {
  const vw = viewport.width > 0 ? viewport.width : 360;
  const vh = viewport.height > 0 ? viewport.height : 640;
  const margin = RAIL_CARD_VIEWPORT_MARGIN;
  const width = Math.max(0, Math.min(RAIL_CARD_MAX_WIDTH, vw - margin * 2));
  const maxLeft = Math.max(margin, vw - width - margin);
  let left = Math.min(Math.max(triggerRect.right - width, margin), maxLeft);
  const height = cardHeight > 0 ? cardHeight : RAIL_CARD_FALLBACK_HEIGHT;
  const maxTop = Math.max(margin, vh - height - margin);
  let top = triggerRect.bottom + RAIL_CARD_GAP;
  if (top + height > vh - margin) {
    // Not enough room below the trigger: flip above it, clamped to the viewport.
    top = Math.max(margin, triggerRect.top - height - RAIL_CARD_GAP);
  }
  if (top > maxTop) top = maxTop;
  if (top < margin) top = margin;
  if (controls && isVisibleRect(controls)) {
    const bottom = top + height;
    const right = left + width;
    if (top < controls.bottom && bottom > controls.top && left < controls.right && right > controls.left) {
      const belowControls = Math.ceil(controls.bottom + 8);
      if (belowControls <= maxTop) {
        top = Math.max(top, belowControls);
      } else {
        const leftOfControls = Math.floor(controls.left - margin - width);
        if (leftOfControls >= margin) left = Math.min(left, leftOfControls);
        else top = Math.min(Math.max(margin, belowControls), maxTop);
      }
    }
  }
  return { left: Math.round(left), top: Math.round(top), width: Math.round(width) };
}

/** Read a fresh, well-formed cached star count. Any storage/parse failure stays silent. */
function readStarCache(now: number): number | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(STAR_CACHE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const count = (parsed as { count?: unknown }).count;
    const at = (parsed as { at?: unknown }).at;
    if (typeof count !== "number" || !Number.isFinite(count) || !Number.isInteger(count) || count < 0) return null;
    if (typeof at !== "number" || !Number.isFinite(at)) return null;
    if (!(now - at < STAR_CACHE_TTL_MS)) return null;
    return count;
  } catch {
    return null;
  }
}

function writeStarCache(count: number, now: number): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STAR_CACHE_KEY, JSON.stringify({ count, at: now }));
  } catch {
    /* localStorage unavailable: the count simply stays in memory. */
  }
}

/**
 * Unrelated unit tests render the whole shell in jsdom, where the global `fetch` is Node's
 * real undici implementation unless that test stubs it. A background star-count refresh
 * must never open real sockets from those tests, so skip only this exact combination:
 * jsdom user agent + unstubbed Node/undici fetch. Mocked fetch and every real browser
 * (including the Electron renderer and the web GUI) behave unchanged.
 */
function isUnstubbedNodeFetchInTestDom(): boolean {
  try {
    if (typeof fetch !== "function" || typeof navigator === "undefined") return false;
    if (!/jsdom/i.test(navigator.userAgent || "")) return false;
    const source = Function.prototype.toString.call(fetch);
    return source.includes("undiciModule") || source.includes("node:internal/deps/undici");
  } catch {
    return false;
  }
}

export type StarEntryVariant = "header" | "rail";

export interface StarEntryProps {
  /**
   * `header` (default) is the original R-33 shell-header entry, unchanged. `rail` is the compact
   * right-sidebar topbar entry: zero right margin, `-rail` test ids, and a `position: fixed`
   * invitation card portaled to <body> so the sidebar's clipped/contained box cannot cut it off.
   */
  variant?: StarEntryVariant;
}

/**
 * GitHub star entry for the shell header (and, with `variant="rail"`, the right-sidebar topbar).
 *
 * GitHub requires the signed-in user to star a repository themselves, so this entry never
 * fakes a "starred" state or uses local git credentials. It opens a lightweight invitation
 * card whose primary action is a plain external link to the public repository; the public
 * `stargazers_count` (when reachable) is shown as a read-only, cached number.
 */
export function StarEntry({ variant = "header" }: StarEntryProps = {}) {
  const isRail = variant === "rail";
  const themeStore = useThemeStore();
  const storePalette = useResolvedPalette("warroom");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState<number | null>(null);

  // Keep the trigger clear of the host's window controls (minimize / maximize / close).
  const [marginRight, setMarginRight] = useState(DEFAULT_MARGIN_RIGHT);
  const marginRightRef = useRef(DEFAULT_MARGIN_RIGHT);
  const measureTriggerClearance = useCallback(() => {
    const root = rootRef.current;
    const trigger = triggerRef.current;
    if (!root || !trigger) return;
    let next = DEFAULT_MARGIN_RIGHT;
    try {
      const ctrl = readWindowControlsRect(root.ownerDocument);
      const btn = trigger.getBoundingClientRect();
      if (ctrl && isVisibleRect(btn)) {
        const verticallyOverlaps = btn.top < ctrl.bottom && btn.bottom > ctrl.top;
        // `marginRight` moves the trigger left 1:1, so recover the natural (16px) right edge
        // from the current layout and compute an absolute margin instead of accumulating deltas.
        const naturalRight = btn.right + (marginRightRef.current - DEFAULT_MARGIN_RIGHT);
        const naturalGap = ctrl.left - naturalRight;
        if (verticallyOverlaps && naturalGap < WINDOW_CONTROLS_CLEARANCE) {
          next = DEFAULT_MARGIN_RIGHT + Math.ceil(WINDOW_CONTROLS_CLEARANCE - naturalGap);
        }
      }
    } catch {
      next = DEFAULT_MARGIN_RIGHT;
    }
    marginRightRef.current = next;
    setMarginRight(prev => (prev === next ? prev : next));
  }, []);

  useLayoutEffect(() => {
    if (isRail) return;
    measureTriggerClearance();
    const win = rootRef.current?.ownerDocument.defaultView ?? (typeof window !== "undefined" ? window : null);
    if (!win) return;
    win.addEventListener("resize", measureTriggerClearance);
    return () => win.removeEventListener("resize", measureTriggerClearance);
  }, [isRail, measureTriggerClearance]);

  // Last-resort positioning for the card: if it would overlap floating window controls,
  // drop it below them; always keep its right edge inside the viewport.
  const [cardShift, setCardShift] = useState<{ dy: number; dx: number }>({ dy: 0, dx: 0 });
  const cardShiftRef = useRef<{ dy: number; dx: number }>({ dy: 0, dx: 0 });
  const measureCardSafeArea = useCallback(() => {
    const card = cardRef.current;
    if (!card) return;
    const current = cardShiftRef.current;
    let next = { dy: 0, dx: 0 };
    try {
      const rect = card.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const rawTop = rect.top - current.dy;
        const rawLeft = rect.left - current.dx;
        const rawRight = rect.right - current.dx;
        const ctrl = readWindowControlsRect(card.ownerDocument);
        if (ctrl && rawTop < ctrl.bottom && rawRight > ctrl.left && rawLeft < ctrl.right) {
          next.dy = Math.max(0, Math.ceil(ctrl.bottom + 8 - rawTop));
        }
        const win = card.ownerDocument.defaultView;
        const docEl = card.ownerDocument.documentElement;
        const viewportWidth = win && Number.isFinite(win.innerWidth) && win.innerWidth > 0
          ? win.innerWidth
          : (docEl ? docEl.clientWidth : 0);
        if (viewportWidth > 0 && rawRight > viewportWidth - 8) {
          next.dx = -Math.ceil(rawRight - (viewportWidth - 8));
        } else if (viewportWidth > 0 && rawLeft < 8) {
          next.dx = Math.ceil(8 - rawLeft);
        }
      }
    } catch {
      next = { dy: 0, dx: 0 };
    }
    if (next.dy !== current.dy || next.dx !== current.dx) {
      cardShiftRef.current = next;
      setCardShift(next);
    }
  }, []);

  // Rail variant: viewport-space placement for the portaled fixed card.
  const [railPlacement, setRailPlacement] = useState<RailPlacement | null>(null);
  const railPlacementRef = useRef<RailPlacement | null>(null);
  const applyRailPlacement = useCallback((next: RailPlacement | null) => {
    const current = railPlacementRef.current;
    if (current === next) return;
    if (current && next && current.left === next.left && current.top === next.top && current.width === next.width) return;
    railPlacementRef.current = next;
    setRailPlacement(next);
  }, []);
  const measureRailPlacement = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const win = trigger.ownerDocument.defaultView ?? (typeof window !== "undefined" ? window : null);
    if (!win) return;
    let next: RailPlacement;
    try {
      const card = cardRef.current;
      let cardHeight = 0;
      if (card) {
        const cardRect = card.getBoundingClientRect();
        if (Number.isFinite(cardRect.height) && cardRect.height > 0) cardHeight = cardRect.height;
      }
      next = computeRailPlacement(
        trigger.getBoundingClientRect(),
        cardHeight,
        readViewportSize(win),
        readWindowControlsRect(trigger.ownerDocument),
      );
    } catch {
      return;
    }
    applyRailPlacement(next);
  }, [applyRailPlacement]);

  useLayoutEffect(() => {
    if (!open) {
      if (!isRail && (cardShiftRef.current.dy !== 0 || cardShiftRef.current.dx !== 0)) {
        cardShiftRef.current = { dy: 0, dx: 0 };
        setCardShift({ dy: 0, dx: 0 });
      }
      if (isRail) applyRailPlacement(null);
      return;
    }
    if (isRail) measureRailPlacement();
    else measureCardSafeArea();
    const card = cardRef.current;
    if (card && typeof card.focus === "function") {
      try {
        // Focus lives inside the exempt `[data-sf-local-escape]` subtree while the card is open,
        // so Escape targets the card rather than an outer overlay.
        card.focus({ preventScroll: true });
      } catch {
        /* focus is best-effort */
      }
    }
    const win = card?.ownerDocument.defaultView ?? (typeof window !== "undefined" ? window : null);
    if (!win) return;
    const handleViewportChange = () => { if (isRail) measureRailPlacement(); else measureCardSafeArea(); };
    win.addEventListener("resize", handleViewportChange);
    if (isRail) win.addEventListener("scroll", handleViewportChange, true);
    return () => {
      win.removeEventListener("resize", handleViewportChange);
      if (isRail) win.removeEventListener("scroll", handleViewportChange, true);
    };
  }, [open, isRail, measureCardSafeArea, measureRailPlacement, applyRailPlacement]);

  // Public GitHub stargazers count: cached first, then refreshed in the background.
  useEffect(() => {
    let alive = true;
    setCount(readStarCache(Date.now()));
    if (typeof fetch !== "function" || isUnstubbedNodeFetchInTestDom()) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      alive = false;
      controller.abort();
    }, STAR_FETCH_TIMEOUT_MS);
    void (async () => {
      try {
        const response = await fetch(REPO_API_URL, {
          method: "GET",
          headers: { Accept: "application/vnd.github+json" },
          signal: controller.signal,
        });
        if (!alive || !response || response.ok !== true) return;
        const data: unknown = await response.json();
        if (!alive || typeof data !== "object" || data === null) return;
        const raw = (data as { stargazers_count?: unknown }).stargazers_count;
        if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return;
        const next = Math.floor(raw);
        setCount(next);
        writeStarCache(next, Date.now());
      } catch {
        /* Offline / timeout / non-2xx / bad JSON / storage errors: no error UI, no invented count. */
      } finally {
        clearTimeout(timer);
      }
    })();
    return () => {
      alive = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, []);

  const closeAndRestoreFocus = useCallback(() => {
    setOpen(false);
    const trigger = triggerRef.current;
    if (trigger && typeof trigger.focus === "function") trigger.focus();
  }, []);

  // Close when clicking anywhere outside this entry (listen on pointerdown, do not interfere with it).
  useEffect(() => {
    if (!open) return;
    const doc = rootRef.current?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    if (!doc) return;
    const handlePointerDown = (event: Event) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) return;
      // Rail cards live in a body portal (outside the root), so clicks inside the card are local too.
      const card = cardRef.current;
      if (card && event.target instanceof Node && card.contains(event.target)) return;
      setOpen(false);
    };
    doc.addEventListener("pointerdown", handlePointerDown);
    return () => doc.removeEventListener("pointerdown", handlePointerDown);
  }, [open]);

  // Safety net: if focus sits on <body> while the card is open, Escape still dismisses only the card.
  // (Bubble phase, so the local handlers below have already handled in-card presses.)
  useEffect(() => {
    if (!open) return;
    const doc = rootRef.current?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    if (!doc) return;
    const handleDocumentEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
    };
    doc.addEventListener("keydown", handleDocumentEscape);
    return () => doc.removeEventListener("keydown", handleDocumentEscape);
  }, [open, closeAndRestoreFocus]);

  const handleTriggerClick = () => {
    if (open) {
      setOpen(false);
      return;
    }
    if (isRail) measureRailPlacement();
    else measureTriggerClearance();
    setOpen(true);
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "Escape" || !open) return;
    event.preventDefault();
    event.stopPropagation();
    closeAndRestoreFocus();
  };

  const handleCardKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeAndRestoreFocus();
  };

  // Rail cards are portaled to <body>, so they must carry the resolved palette
  // variables themselves. An explicit nearest-root data-theme (used by isolated
  // rail renders) still wins; otherwise the shared store decides the mode.
  const scopedRootTheme = isRail && open
    ? (rootRef.current?.closest(".sfr-root")?.getAttribute("data-theme") ?? null)
    : null;
  const portalPalette = useMemo(() => {
    if (!isRail || !open) return storePalette;
    if (scopedRootTheme === "dark" || scopedRootTheme === "light") {
      return resolvePalette(
        scopedRootTheme,
        scopedRootTheme === "dark",
        themeStore.previewPref ?? themeStore.pref,
      );
    }
    return storePalette;
  }, [isRail, open, scopedRootTheme, storePalette, themeStore.previewPref, themeStore.pref]);
  const portalTheme = portalPalette.dark ? "dark" : "light";
  const portalVars = isRail && open ? tokensToCssVars(portalPalette, "warroom") : {};
  const cardStyle: CSSProperties = isRail
    ? ({
        position: "fixed",
        top: railPlacement?.top ?? RAIL_CARD_VIEWPORT_MARGIN,
        left: railPlacement?.left ?? RAIL_CARD_VIEWPORT_MARGIN,
        right: "auto",
        width: railPlacement?.width ?? RAIL_CARD_MAX_WIDTH,
        maxWidth: "calc(100vw - 16px)",
        maxHeight: "calc(100vh - 16px)",
        overflowY: "auto",
        zIndex: RAIL_CARD_Z_INDEX,
        background: "var(--sf-surface)",
        color: "var(--sf-ink)",
        border: "1px solid var(--sf-border)",
        borderRadius: 12,
        boxShadow: "var(--sf-shadow-md)",
        padding: 16,
        textAlign: "left",
        fontSize: 15,
        lineHeight: 1.55,
        boxSizing: "border-box",
        outline: "none",
        fontFamily: "var(--sf-font-sans, var(--dsw-font-family, 'Microsoft YaHei UI','PingFang SC',system-ui,sans-serif))",
        visibility: railPlacement ? "visible" : "hidden",
        colorScheme: portalTheme,
        ...portalVars,
      } as CSSProperties)
    : {
        position: "absolute",
        top: "calc(100% + 8px)",
        right: 0,
        width: 320,
        maxWidth: "calc(100vw - 32px)",
        zIndex: 80,
        background: "var(--sf-surface)",
        color: "var(--sf-ink)",
        border: "1px solid var(--sf-border)",
        borderRadius: 12,
        boxShadow: "var(--sf-shadow-md)",
        padding: 16,
        textAlign: "left",
        fontSize: 15,
        lineHeight: 1.55,
        boxSizing: "border-box",
        outline: "none",
        marginTop: cardShift.dy > 0 ? cardShift.dy : undefined,
        transform: cardShift.dx !== 0 ? `translateX(${cardShift.dx}px)` : undefined,
      };

  const cardNode = open ? (
    <div
      ref={cardRef}
      role="dialog"
      aria-label="给 SuperFish 点星"
      data-testid={isRail ? "sf-github-star-card-rail" : "sf-github-star-card"}
      data-sf-local-escape=""
      tabIndex={-1}
      className={isRail ? "sf-star-entry-card sf-star-entry-card-rail" : "sf-star-entry-card"}
      onKeyDown={handleCardKeyDown}
      style={cardStyle}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <Stamp name="star" size={16} />
          <strong style={{ fontSize: 16, lineHeight: 1.4 }}>给 SuperFish 点颗星</strong>
        </div>
        <button
          type="button"
          className="sf-btn sf-btn-ghost sf-btn-sm sf-star-entry-close"
          aria-label="关闭点星提示"
          style={{ fontSize: 16, lineHeight: 1, minHeight: 32, minWidth: 32, padding: "4px 8px", flex: "none" }}
          onClick={closeAndRestoreFocus}
        >×</button>
      </div>
      <p style={{ margin: "8px 0", fontSize: 15 }}>
        SuperFish 是开源作品。如果觉得它好用，欢迎去 GitHub 点亮一颗免费 Star，让更多人看到这个项目。
      </p>
      <p
        style={{
          margin: "8px 0 12px",
          fontSize: 15,
          color: "var(--sf-ink-2)",
          overflowWrap: "anywhere",
        }}
      >kinganyi/dsh-superfish{count !== null ? ` · 当前 ${count} Stars` : ""}</p>
      <a
        href={REPO_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="sf-btn sf-btn-primary sf-star-entry-open"
        data-testid={isRail ? "sf-github-star-open-rail" : "sf-github-star-open"}
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: "100%",
          minHeight: 36,
          fontSize: 15,
          textDecoration: "none",
          boxSizing: "border-box",
        }}
        onClick={() => setOpen(false)}
      >去 GitHub 点亮 Star</a>
      <p style={{ margin: "8px 0 0", fontSize: 15, color: "var(--sf-ink-2)" }}>
        将在默认浏览器打开仓库主页，登录 GitHub 后点击 Star 即可
      </p>
    </div>
  ) : null;

  const labelText = count !== null ? `Star ${count}` : "Star";

  return (
    <div
      ref={rootRef}
      className={isRail ? "sf-star-entry sf-star-entry-rail" : "sf-star-entry"}
      data-sf-local-escape={open ? "" : undefined}
      style={isRail
        ? { position: "relative", marginLeft: "auto", flex: "none", display: "flex", alignItems: "center", marginRight: 0 }
        : {
            position: "relative",
            marginLeft: "auto",
            flex: "none",
            display: "flex",
            alignItems: "center",
            marginRight: `${marginRight}px`,
          }}
    >
      <style>{isRail ? `${STAR_ENTRY_CSS}\n${STAR_ENTRY_RAIL_CSS}` : STAR_ENTRY_CSS}</style>
      <button
        ref={triggerRef}
        type="button"
        className="sf-star-entry-btn"
        data-testid={isRail ? "sf-github-star-trigger-rail" : "sf-github-star-trigger"}
        aria-label="给 SuperFish 点星"
        title="去 GitHub 给 SuperFish 点颗 Star"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      >
        <span aria-hidden="true" style={{ display: "inline-flex", alignItems: "center", gap: 3, flex: "none" }}>
          <svg width={16} height={16} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" data-icon="github-mark">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
          </svg>
          <svg width={14} height={14} viewBox="0 0 24 24" fill="var(--sf-accent)" aria-hidden="true" data-icon="star-mark">
            <path d="M12 2.6l2.86 5.8 6.4.93-4.63 4.51 1.09 6.37L12 17.2l-5.72 3.01 1.09-6.37L2.74 9.33l6.4-.93L12 2.6z" />
          </svg>
        </span>
        <span
          className="sf-star-entry-label"
          style={{ fontSize: 15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}
        >{isRail
          ? <>Star{count !== null && <span className="sf-star-entry-count">{" "}{count}</span>}</>
          : labelText}</span>
      </button>
      {isRail
        ? (cardNode && typeof document !== "undefined" ? createPortal(cardNode, document.body) : null)
        : cardNode}
    </div>
  );
}
