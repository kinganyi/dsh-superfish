/**
 * `<OnboardingFirstRunCard>` — first-run intro as a non-modal floating card (portal).
 *
 * - Auto-shows once: after the backend preferences GET resolves, when the current version has
 *   not been seen and the document is actually visible, the card appears. A successful first
 *   display persists `guide_intro_seen` for the backend-provided current version through the
 *   existing `/onboarding/guide-preferences/card` route (the HTTP contract only accepts
 *   `dismiss | complete`; `dismiss` marks intro seen). Later mounts stay hidden; the card can
 *   only be reopened manually.
 * - Late preference responses are inert after user intent: if the guide dialog was opened or the
 *   card was manually reopened/closed before the GET resolves, that late response never pops the
 *   card again and never writes seen on the user's behalf.
 * - Background/hidden document: never auto-show and never mark seen while `document.hidden`
 *   (or `visibilityState === "hidden"`); auto-show waits for the next visible `visibilitychange`.
 * - Manual reopen ("重看首次提示") is local-only: it never writes preferences/timestamps and
 *   never consumes the first-run intro. Any manual interaction suppresses auto-show for this mount.
 * - Save failure never fakes success: the card stays visible with `role="alert"` and an explicit
 *   retry action; the user may still close it locally for this mount (nothing is persisted, so a
 *   later mount auto-shows again). An in-flight response from a previous open never closes, opens
 *   or injects an error into the next open.
 * - No layout footprint: the card is portaled to `document.body` as a single `position:fixed`
 *   element. It creates no full-viewport wrapper, never sets inert on the host and never covers
 *   `[data-window-controls]` (placement starts below the host window-controls safe area).
 * - Auto display never steals focus. A manual reopen focuses the card; closing returns focus to
 *   the trigger when it still exists.
 * - Opening 新手指引 (from here or the header) hides this card; the two surfaces never stack.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import { SfButton } from "../components/ui/SfButton.tsx";
import { FINAL_ONBOARDING_ILLUSTRATION_URL } from "../agent/home/portrait/assets/manifest.ts";
import { resolvePalette, tokensToCssVars } from "../theme.ts";
import { useThemeStore } from "../theme-store.ts";
import { acquireSurfaceStyles, releaseSurfaceStyles } from "../platform/surface-styles.ts";
import { getDialogSafeInsets, isInsideWindowControls } from "../platform/window-controls-safe.ts";
import {
  GUIDE_PREFERENCE_VERSION,
  dispatchGuideOpenEvent,
  fetchGuidePreferences,
  isGuideCardHiddenForVersion,
  saveGuideCardAction,
  subscribeGuideIntroOpenEvent,
  subscribeGuideOpenEvent,
} from "./guide-defaults/preferences.ts";
import { ONBOARDING_FIRST_RUN_CSS } from "./guide-defaults/styles.ts";

export interface OnboardingFirstRunCardProps {
  readonly apiBase?: string;
}

export { ONBOARDING_FIRST_RUN_CSS } from "./guide-defaults/styles.ts";

/** Below the overlay stack base (1200): a real SfDialog always opens above this float. */
const FLOAT_Z_INDEX = 950;
const FLOAT_MAX_WIDTH = 604;
const FLOAT_VIEWPORT_MARGIN = 12;
const FLOAT_TOPBAR_GAP = 10;
const GUIDE_DIALOG_SELECTOR = '[data-testid="onboarding-guide-dialog"]';

interface FloatPlacement {
  readonly top: number;
  readonly right: number;
  readonly width: number;
  readonly maxHeight: number;
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function readRect(el: Element | null): { top: number; bottom: number; left: number; right: number; width: number; height: number } | null {
  if (!el || typeof el.getBoundingClientRect !== "function") return null;
  const rect = el.getBoundingClientRect();
  if (!rect) return null;
  return {
    top: finiteNumber(rect.top, 0),
    bottom: finiteNumber(rect.bottom, 0),
    left: finiteNumber(rect.left, 0),
    right: finiteNumber(rect.right, 0),
    width: finiteNumber(rect.width, 0),
    height: finiteNumber(rect.height, 0),
  };
}

/** True only when the document is actually visible to the user (not backgrounded/minimized). */
function isDocumentVisible(): boolean {
  if (typeof document === "undefined") return true;
  if (document.visibilityState === "hidden") return false;
  if (document.hidden === true) return false;
  return true;
}

/**
 * Viewport-space placement for the float: top starts below the host window-controls safe area
 * (and below the SuperFish topbar when present), right-aligned with a margin, clamped so the
 * card always remains fully reachable inside the viewport.
 */
function computeFloatPlacement(win: Window, doc: Document): FloatPlacement {
  const viewportWidth = Math.max(
    320,
    finiteNumber(win.innerWidth, 0) > 0 ? finiteNumber(win.innerWidth, 0) : finiteNumber(doc.documentElement?.clientWidth, 1280),
  );
  const viewportHeight = Math.max(
    320,
    finiteNumber(win.innerHeight, 0) > 0 ? finiteNumber(win.innerHeight, 0) : finiteNumber(doc.documentElement?.clientHeight, 800),
  );
  const insets = getDialogSafeInsets(win, doc);
  const topbar = readRect(doc.querySelector(".sf-soul-topbar"));
  let top = Math.max(insets.top, topbar && topbar.bottom > 0 ? topbar.bottom + FLOAT_TOPBAR_GAP : 0);
  const controls = readRect(doc.querySelector("[data-window-controls]"));
  if (controls && controls.width > 0 && controls.height > 0 && controls.bottom > 0) {
    // The float is right-aligned, so it shares the window-controls band: always stay below it.
    top = Math.max(top, Math.ceil(controls.bottom + 12));
  }
  top = Math.min(top, Math.max(16, viewportHeight - 200));
  const width = Math.min(FLOAT_MAX_WIDTH, Math.max(320, viewportWidth - FLOAT_VIEWPORT_MARGIN * 2));
  return {
    top: Math.round(top),
    right: FLOAT_VIEWPORT_MARGIN,
    width: Math.round(width),
    maxHeight: Math.max(180, Math.floor(viewportHeight - top - FLOAT_VIEWPORT_MARGIN)),
  };
}

export function OnboardingFirstRunCard(props: OnboardingFirstRunCardProps = {}): ReactElement | null {
  const apiBase = props.apiBase;
  const [visible, setVisible] = useState(false);
  const [manual, setManual] = useState(false);
  const [version, setVersion] = useState<string>(GUIDE_PREFERENCE_VERSION);
  const [persisting, setPersisting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [placement, setPlacement] = useState<FloatPlacement | null>(null);

  const cardRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const versionRef = useRef(version);
  versionRef.current = version;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const manualRef = useRef(manual);
  manualRef.current = manual;

  /** Monotonic "current open" generation: late responses only touch the open they belong to. */
  const openSeqRef = useRef(0);
  const persistedVersionRef = useRef<string | null>(null);
  const persistPromiseRef = useRef<Promise<boolean> | null>(null);
  const prefsLoadedRef = useRef(false);
  const prefsEligibleRef = useRef(false);
  const autoShownRef = useRef(false);
  const autoPersistStartedRef = useRef(false);
  const autoSuppressedRef = useRef(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const themeStore = useThemeStore();
  const resolvedTheme: "light" | "dark" =
    themeStore.themeMode === "light" || themeStore.themeMode === "dark"
      ? themeStore.themeMode
      : themeStore.hostDark
        ? "dark"
        : "light";
  const palette = resolvePalette(resolvedTheme, resolvedTheme === "dark", themeStore.previewPref ?? themeStore.pref);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /**
   * Persist "intro seen" for the current version (existing card route, action `dismiss`).
   * Called ONLY by the visible auto-show path and by an explicit retry click — never by manual
   * reopen, close, Escape or outside-click.
   */
  const persistSeen = useCallback(async (): Promise<boolean> => {
    const targetVersion = versionRef.current;
    if (persistedVersionRef.current === targetVersion) return true;
    if (persistPromiseRef.current) return persistPromiseRef.current;
    const attemptSeq = openSeqRef.current;
    const isCurrentOpen = (): boolean => mountedRef.current && attemptSeq === openSeqRef.current;
    if (isCurrentOpen()) {
      setPersisting(true);
      setError(null);
    }
    const task = (async () => {
      const res = await saveGuideCardAction("dismiss", targetVersion, apiBase);
      if (res.ok) {
        // Real server truth: remember it regardless of which open is current.
        persistedVersionRef.current = targetVersion;
        if (isCurrentOpen()) setError(null);
        return true;
      }
      // A late failure from an earlier open must never inject an error into the next open.
      if (isCurrentOpen()) {
        setError(res.message || "没有保存成功，请稍后重试。");
      }
      return false;
    })();
    persistPromiseRef.current = task;
    try {
      return await task;
    } finally {
      if (persistPromiseRef.current === task) persistPromiseRef.current = null;
      if (isCurrentOpen()) setPersisting(false);
    }
  }, [apiBase]);

  /** Auto-show only when prefs allowed it, nothing user-driven suppressed it, and the page is visible. */
  const maybeAutoShow = useCallback((): void => {
    if (!mountedRef.current) return;
    if (!prefsLoadedRef.current || !prefsEligibleRef.current) return;
    if (autoShownRef.current || autoSuppressedRef.current) return;
    if (visibleRef.current || manualRef.current) return;
    if (typeof document !== "undefined" && document.querySelector(GUIDE_DIALOG_SELECTOR)) {
      // The guide dialog is already open (possibly mounted after it opened): never stack.
      autoSuppressedRef.current = true;
      return;
    }
    if (!isDocumentVisible()) return; // background/hidden: never show or mark seen early
    autoShownRef.current = true;
    prefsEligibleRef.current = false;
    openSeqRef.current += 1;
    setPersisting(false);
    setManual(false);
    setVisible(true);
  }, []);

  // Persist only after the auto-shown card has actually rendered (committed) and while the
  // document is still visible — never from manual reopen/close and never while backgrounded.
  useEffect(() => {
    if (!visible || manual) return;
    if (!autoShownRef.current || autoPersistStartedRef.current) return;
    if (!isDocumentVisible()) return;
    autoPersistStartedRef.current = true;
    void persistSeen();
  }, [visible, manual, persistSeen]);

  // Load preferences once. Read failure stays silent (no flash, no fake saved state).
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const res = await fetchGuidePreferences(apiBase);
      if (cancelled || !mountedRef.current) return;
      if (!res.ok) return;
      prefsLoadedRef.current = true;
      const currentVersion = res.data.currentVersion || GUIDE_PREFERENCE_VERSION;
      versionRef.current = currentVersion;
      setVersion(currentVersion);
      if (isGuideCardHiddenForVersion(res.data.preferences, currentVersion)) {
        persistedVersionRef.current = currentVersion;
        prefsEligibleRef.current = false;
        return;
      }
      // Any prior user intent (guide opened, manual reopen/close, or the card already showing)
      // makes a late preference response inert: no pop, no write on the user's behalf.
      if (autoSuppressedRef.current || autoShownRef.current || visibleRef.current || manualRef.current) {
        prefsEligibleRef.current = false;
        return;
      }
      prefsEligibleRef.current = true;
      maybeAutoShow();
    })();
    return () => {
      cancelled = true;
    };
  }, [apiBase, maybeAutoShow]);

  // When the document becomes visible again, a still-pending first-run auto-show may proceed.
  // (Nothing was shown or persisted while hidden.)
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibilityChange = (): void => {
      if (!isDocumentVisible()) return;
      if (autoShownRef.current && visibleRef.current && !manualRef.current) {
        if (!autoPersistStartedRef.current) {
          autoPersistStartedRef.current = true;
          void persistSeen();
        }
        return;
      }
      maybeAutoShow();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [maybeAutoShow, persistSeen]);

  const restoreFocus = useCallback((): void => {
    const previous = previousFocusRef.current;
    previousFocusRef.current = null;
    if (previous && previous.isConnected) {
      try {
        previous.focus({ preventScroll: true });
        return;
      } catch {
        // fall through to the guide trigger
      }
    }
    const trigger = document.querySelector<HTMLElement>('[data-testid="onboarding-guide-trigger"]');
    if (trigger && trigger.isConnected) {
      try {
        trigger.focus({ preventScroll: true });
      } catch {
        trigger.focus();
      }
    }
  }, []);

  /**
   * Close for this mount only. Never persists anything; a failed auto-save stays failed in the
   * backend (so a later mount auto-shows again), and any in-flight response is detached by the
   * generation bump. Focusing is restored only for a manual reopen.
   */
  const hideCard = useCallback(
    (returnFocus: boolean): void => {
      openSeqRef.current += 1;
      setVisible(false);
      setManual(false);
      setPersisting(false);
      if (returnFocus) restoreFocus();
    },
    [restoreFocus],
  );

  /** Manual reopen ("重看首次提示"): local-only view; never persists or consumes the intro. */
  const openManual = useCallback((): void => {
    autoSuppressedRef.current = true;
    if (typeof document !== "undefined") {
      const active = document.activeElement;
      previousFocusRef.current = active instanceof HTMLElement ? active : null;
    }
    openSeqRef.current += 1;
    setPersisting(false);
    setManual(true);
    setVisible(true);
  }, []);

  // The guide dialog opening always makes this float step aside (never stack) and suppresses
  // any late auto-show for this mount.
  useEffect(
    () =>
      subscribeGuideOpenEvent(() => {
        autoSuppressedRef.current = true;
        hideCard(false);
      }),
    [hideCard],
  );

  // Manual reopen only ("重看首次提示"): focus moves to the float and returns on close.
  useEffect(() => subscribeGuideIntroOpenEvent(() => openManual()), [openManual]);

  // Auto display never focuses. Manual reopen focuses the float for keyboard users.
  useEffect(() => {
    if (!visible || !manual) return;
    const panel = cardRef.current;
    if (!panel) return;
    try {
      panel.focus({ preventScroll: true });
    } catch {
      panel.focus();
    }
  }, [visible, manual]);

  // Placement is measured on open and on resize.
  useLayoutEffect(() => {
    if (!visible || typeof window === "undefined") return;
    const update = (): void => setPlacement(computeFloatPlacement(window, document));
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [visible]);

  // SfButton relies on the shared surface stylesheet; acquire them for this portal when needed.
  useEffect(() => {
    if (!visible || typeof document === "undefined") return;
    acquireSurfaceStyles(document);
    return () => releaseSurfaceStyles(document);
  }, [visible]);

  // Passive outside pointer close (never prevents the host click). Window controls are ignored so
  // clicking minimize / maximize / close never gets intercepted or hidden by this float.
  useEffect(() => {
    if (!visible || typeof document === "undefined") return;
    const onPointerDown = (event: Event): void => {
      const target = event.target as Node | null;
      const card = cardRef.current;
      if (card && target && (target === card || card.contains(target))) return;
      if (isInsideWindowControls(target)) return;
      hideCard(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("mousedown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("mousedown", onPointerDown, true);
    };
  }, [visible, hideCard]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    hideCard(manual);
  };

  const handleOpenGuide = (): void => {
    autoSuppressedRef.current = true;
    hideCard(false);
    dispatchGuideOpenEvent();
  };

  if (!visible) return null;

  const style = {
    ...tokensToCssVars(palette, "warroom"),
    position: "fixed",
    top: placement?.top ?? 64,
    right: placement?.right ?? FLOAT_VIEWPORT_MARGIN,
    width: placement?.width ?? FLOAT_MAX_WIDTH,
    maxWidth: `calc(100vw - ${FLOAT_VIEWPORT_MARGIN * 2}px)`,
    maxHeight: placement?.maxHeight ?? "calc(100dvh - 80px)",
    overflowY: "auto",
    zIndex: FLOAT_Z_INDEX,
    colorScheme: resolvedTheme,
  } as CSSProperties;

  const node = (
    <section
      ref={cardRef}
      className="sfg-first-run"
      data-testid="onboarding-first-run-card"
      data-sf-portal-root=""
      data-theme={resolvedTheme}
      role="dialog"
      aria-label="新手提示"
      data-sf-local-escape=""
      tabIndex={-1}
      style={style}
      onKeyDown={handleKeyDown}
    >
      <style>{ONBOARDING_FIRST_RUN_CSS}</style>
      <div className="sfg-first-run-main">
        <img
          className="sfg-first-run-art"
          src={FINAL_ONBOARDING_ILLUSTRATION_URL}
          alt=""
          width={92}
          height={92}
          decoding="async"
        />
        <div className="sfg-first-run-copy">
          <h2>第一次用 SuperFish？</h2>
          <p>三步上手：创建项目、录入记忆、录入语料，按需开始；未确认前不会扫描目录或调用模型。</p>
        </div>
      </div>
      {error ? (
        <div className="sfg-first-run-error" role="alert">
          <span>{error}</span>
          <SfButton variant="secondary" size="sm" loading={persisting} onClick={() => void persistSeen()}>
            重试保存
          </SfButton>
        </div>
      ) : null}
      <div className="sfg-first-run-actions">
        <SfButton variant="secondary" onClick={() => hideCard(manual)}>
          知道了
        </SfButton>
        <SfButton variant="primary" onClick={handleOpenGuide}>
          打开新手指引
        </SfButton>
      </div>
    </section>
  );

  return typeof document !== "undefined" ? createPortal(node, document.body) : null;
}
