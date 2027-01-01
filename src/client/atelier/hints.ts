import { acquireSurfaceStyles, releaseSurfaceStyles } from "../platform/surface-styles.ts";
import { resolvePalette, tokensToCssVars } from "../theme.ts";
import { getThemeSnapshot } from "../theme-store.ts";
import type { ThemePalettePref } from "../../shared/theme-colors.ts";

/**
 * One owner-scoped tooltip for SuperFish surfaces (shell, rail, portals, graph tips).
 *
 * - Only elements inside SuperFish-owned roots or carrying `data-sf-tip` are touched;
 *   host-native titles outside that scope are never inspected or modified.
 * - While a hint is active the native `title` is suppressed and restored on hide,
 *   close, blur, element removal or uninstall; `aria-describedby` is kept in sync.
 * - The floating box carries its own theme tokens inline (`tokensToCssVars`), so it
 *   follows the active light/dark palette on `document.body` portals and never falls
 *   back to the retired teal/paper colours.
 * - Placement stays inside the viewport, flips above/below/side when needed and
 *   never covers the host `[data-window-controls]` region.
 * - Escape, scroll, resize, pointerdown and blur dismiss it; cleanup is idempotent.
 */
export interface HintRectLike {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface HintSize {
  readonly width: number;
  readonly height: number;
}

export interface HintViewport {
  readonly width: number;
  readonly height: number;
}

export interface HintPlacement {
  readonly left: number;
  readonly top: number;
  readonly placement: "bottom" | "top" | "right" | "left";
}

/**
 * Pure placement helper (exported for deterministic tests): prefer below, then
 * above, right, left; clamp inside the viewport; avoid host window-control rects.
 */
export function computeHintPosition(
  target: HintRectLike,
  size: HintSize,
  viewport: HintViewport,
  avoid: readonly { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number }[] = [],
  gap = 8,
  margin = 8,
): HintPlacement {
  const width = Math.max(0, size.width);
  const height = Math.max(0, size.height);
  const maxLeft = Math.max(margin, viewport.width - width - margin);
  const maxTop = Math.max(margin, viewport.height - height - margin);
  const clamp = (value: number, min: number, max: number): number => Math.max(min, Math.min(max, value));
  const centeredLeft = target.left + (target.right - target.left) / 2 - width / 2;
  const centeredTop = target.top + (target.bottom - target.top) / 2 - height / 2;
  const raw: readonly HintPlacement[] = [
    { left: centeredLeft, top: target.bottom + gap, placement: "bottom" },
    { left: centeredLeft, top: target.top - height - gap, placement: "top" },
    { left: target.right + gap, top: centeredTop, placement: "right" },
    { left: target.left - width - gap, top: centeredTop, placement: "left" },
  ];
  const clamped = raw.map((item) => ({
    left: Math.round(clamp(item.left, margin, maxLeft)),
    top: Math.round(clamp(item.top, margin, maxTop)),
    placement: item.placement,
  }));
  const overlaps = (p: HintPlacement): boolean =>
    avoid.some((r) => p.left < r.right && p.left + width > r.left && p.top < r.bottom && p.top + height > r.top);
  // The primary flip axis must fit before clamping; the cross axis may slide to stay on-screen.
  const fitsPrimary = (p: HintPlacement, source: HintPlacement): boolean => {
    if (p.placement === "bottom" || p.placement === "top") {
      return source.top >= margin && source.top + height <= viewport.height - margin;
    }
    return source.left >= margin && source.left + width <= viewport.width - margin;
  };
  let chosen = clamped.find((p, i) => fitsPrimary(p, raw[i]!) && !overlaps(p));
  if (!chosen) {
    // All primary placements collide or overflow: slide vertically past the blocking rects.
    for (let i = 0; i < clamped.length && !chosen; i += 1) {
      const p = clamped[i]!;
      if (!fitsPrimary(p, raw[i]!)) continue;
      const blockers = avoid.filter((r) => p.left < r.right && p.left + width > r.left && p.top < r.bottom && p.top + height > r.top);
      const below = Math.max(...blockers.map((r) => r.bottom)) + gap;
      const above = Math.min(...blockers.map((r) => r.top)) - height - gap;
      for (const top of [below, above]) {
        const candidate = { ...p, top: Math.round(clamp(top, margin, maxTop)) };
        if (candidate.top >= margin && candidate.top + height <= viewport.height - margin && !overlaps(candidate)) {
          chosen = candidate;
          break;
        }
      }
    }
  }
  return chosen ?? clamped.find((p, i) => fitsPrimary(p, raw[i]!)) ?? clamped.find((p) => !overlaps(p)) ?? clamped[0]!;
}

const HINT_SCOPE =
  ".n1-shell,.sf-root,.sfr-root,.sfr-desk,.sf-select-popover,[data-sf-portal-root],[data-sf-tip],[class*=sf-spectate]";

function resolveHintDark(el: Element): boolean {
  const themed = el.closest("[data-theme]");
  const attr = themed?.getAttribute("data-theme");
  if (attr === "dark") return true;
  if (attr === "light") return false;
  try {
    const scheme = getComputedStyle(el).colorScheme;
    if (scheme === "dark") return true;
    if (scheme === "light") return false;
  } catch {
    // computed style unavailable in some detached/test environments
  }
  const snapshot = getThemeSnapshot();
  if (snapshot.themeMode === "dark") return true;
  if (snapshot.themeMode === "light") return false;
  return snapshot.hostDark;
}

export function installHints(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => {};
  acquireSurfaceStyles(document);
  const life = new AbortController();
  let active: Element | null = null;
  let originalTitle: string | null = null;
  let timer = 0;
  let shown = false;
  let disposed = false;

  const box = document.createElement("div");
  box.id = "sf-hint-" + Math.random().toString(36).slice(2);
  box.setAttribute("role", "tooltip");
  box.className = "sf-print-hint";
  box.setAttribute("data-sf-hint", "1");
  box.hidden = true;

  const removeAria = (): void => {
    if (!active) return;
    try {
      const ids = active.getAttribute("aria-describedby")?.split(/\s+/).filter(Boolean) ?? [];
      if (!ids.includes(box.id)) return;
      const next = ids.filter((id) => id !== box.id).join(" ");
      if (next) active.setAttribute("aria-describedby", next);
      else active.removeAttribute("aria-describedby");
    } catch {
      // element may be detached or read-only
    }
  };

  const titleObserver = new MutationObserver(() => {
    if (!active || !active.isConnected) {
      clear();
      return;
    }
    if (!active.hasAttribute("title")) return;
    const nextTitle = active.getAttribute("title");
    titleObserver.disconnect();
    active.removeAttribute("title");
    if (nextTitle !== null) {
      originalTitle = nextTitle;
      if (!active.hasAttribute("data-sf-tip") && nextTitle.trim()) box.textContent = nextTitle;
    }
    if (active?.isConnected) {
      titleObserver.observe(active, { attributes: true, attributeFilter: ["title"] });
    }
  });

  const bodyObserver = new MutationObserver(() => {
    if (active && !active.isConnected) clear();
  });

  function clear(): void {
    window.clearTimeout(timer);
    timer = 0;
    titleObserver.disconnect();
    bodyObserver.disconnect();
    if (active) {
      if (originalTitle !== null) {
        try {
          active.setAttribute("title", originalTitle);
        } catch {
          // detached/read-only node
        }
      }
      removeAria();
    }
    active = null;
    originalTitle = null;
    shown = false;
    box.remove();
    box.hidden = true;
  }

  function show(): void {
    timer = 0;
    if (!active || !active.isConnected) {
      clear();
      return;
    }
    const el = active;
    const label = (el.getAttribute("data-sf-tip") || box.textContent || "").trim();
    if (!label) {
      clear();
      return;
    }
    box.textContent = label;
    const dark = resolveHintDark(el);
    box.dataset.theme = dark ? "dark" : "light";
    box.style.colorScheme = dark ? "dark" : "light";
    const snapshot = getThemeSnapshot();
    const palette = tokensToCssVars(
      // Resolve through the single palette source; `tokensToCssVars` also emits
      // the active typography role variables for this floating box.
      resolveHintPalette(dark, snapshot),
      "warroom",
    );
    for (const [key, value] of Object.entries(palette)) {
      if (typeof value === "string") box.style.setProperty(key, value);
    }
    box.hidden = false;
    box.style.visibility = "hidden";
    box.style.left = "0px";
    box.style.top = "0px";
    document.body.append(box);
    const rect = el.getBoundingClientRect();
    const viewport = {
      width: window.innerWidth || document.documentElement.clientWidth || 0,
      height: window.innerHeight || document.documentElement.clientHeight || 0,
    };
    const avoid = Array.from(document.querySelectorAll<HTMLElement>("[data-window-controls]"))
      .map((node) => node.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0);
    const pos = computeHintPosition(
      { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.width, height: rect.height },
      { width: box.offsetWidth, height: box.offsetHeight },
      viewport,
      avoid,
    );
    box.style.left = `${pos.left}px`;
    box.style.top = `${pos.top}px`;
    box.style.visibility = "";
    shown = true;
    const ids = el.getAttribute("aria-describedby")?.split(/\s+/).filter(Boolean) ?? [];
    if (!ids.includes(box.id)) el.setAttribute("aria-describedby", [...ids, box.id].join(" "));
  }

  function enter(event: Event): void {
    if (disposed || !(event.target instanceof Element)) return;
    if (event.type === "pointerover" && (event as PointerEvent).pointerType === "touch") return;
    const target = event.target;
    if (target === box || box.contains(target)) return;
    const el = target.closest("[title],[data-sf-tip]");
    if (!el || !el.closest(HINT_SCOPE)) return;
    if (el === active) return;
    const label = (el.getAttribute("data-sf-tip") || el.getAttribute("title") || "").trim();
    if (!label) return;
    clear();
    active = el;
    originalTitle = el.getAttribute("title");
    if (originalTitle !== null) el.removeAttribute("title");
    titleObserver.observe(el, { attributes: true, attributeFilter: ["title"] });
    if (document.body) bodyObserver.observe(document.body, { childList: true, subtree: true });
    box.textContent = label;
    box.hidden = true;
    timer = window.setTimeout(() => show(), event.type === "focusin" ? 100 : 430);
  }

  function leave(event: Event): void {
    if (!active) return;
    const next = (event as FocusEvent).relatedTarget ?? (event as PointerEvent).relatedTarget;
    if (next instanceof Node && active.contains(next)) return;
    clear();
  }

  const opts = { capture: true, signal: life.signal };
  document.addEventListener("pointerover", enter, opts);
  document.addEventListener("focusin", enter, opts);
  document.addEventListener("pointerout", leave, opts);
  document.addEventListener("focusout", leave, opts);
  const dismiss = (): void => {
    if (active || shown || timer) clear();
  };
  for (const name of ["scroll", "resize", "pointerdown"]) window.addEventListener(name, dismiss, opts);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && (active || shown || timer)) clear();
  }, opts);
  window.addEventListener("blur", () => clear(), { signal: life.signal });

  return () => {
    if (disposed) return;
    disposed = true;
    life.abort();
    clear();
    releaseSurfaceStyles(document);
  };
}

function resolveHintPalette(
  dark: boolean,
  snapshot: { readonly previewPref: ThemePalettePref | null; readonly pref: ThemePalettePref },
) {
  return resolvePalette(dark ? "dark" : "light", dark, snapshot.previewPref ?? snapshot.pref);
}
