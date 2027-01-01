/**
 * `<SfDialog>` centered portal modal (`src/client/components/ui/SfDialog.tsx`, spec `03` §4.2).
 *
 * - Portals into its own `<div data-sf-portal-root>` appended under `document.body` (or a custom
 *   `portalContainer`), outside `#root`, so background `inert` never disables the dialog itself.
 * - Registers in the singleton OverlayManager stack on mount, removes by exact id on unmount.
 * - `role="dialog"`, `aria-modal`, `aria-labelledby` (`<h2>`), optional `aria-describedby`,
 *   native `<button type="button" aria-label="关闭">` close control with inline SVG icon.
 * - Width prop maps to `--sf-dialog-w` CSS length (`${width}px` for numbers) with viewport clamp.
 * - Non-blocking: no full-viewport dim/blur backdrop, no body scroll lock and no forced Tab trap;
 *   host `[data-window-controls]` and its ancestors stay interactive (R-19).
 * - Safe-area fixed positioner: top starts below the host window controls + clearance, bottom
 *   keeps a margin; the panel clamps to the remaining height so footer actions never clip (R-21).
 * - Carries full light/dark palette CSS variables + zone accent onto the portal root.
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { resolvePalette, tokensToCssVars, type ThemeMode } from "../../theme.ts";
import {
  OverlayOwnerContext,
  collectOverlayContainers,
  collectOverlayFocusables,
  createOverlayId,
  getOverlayEntry,
  isTopOverlayEntry,
  overlayZIndexForStackIndex,
  pushOverlay,
  removeOverlay,
  useOverlayStack,
  type OverlayCloseReason,
  type OverlayKind,
} from "../../platform/overlay-manager.ts";
import {
  SurfaceScopeContext,
  useOptionalSurfaceScope,
  zoneToThemeZone,
  readHostDarkFromDom,
  type SfDensity,
  type SfSurfaceKind,
  type SfSurfaceScopeContextValue,
  type SfZone,
} from "../../platform/surface-scope.tsx";
import { acquireSurfaceStyles, releaseSurfaceStyles } from "../../platform/surface-styles.ts";
import {
  clampDialogPanelMaxHeight,
  dialogSafeInsetVars,
  getDialogSafeInsets,
  isInsideWindowControls,
  type DialogSafeInsets,
} from "../../platform/window-controls-safe.ts";
import { SfCloseIcon } from "./icons.ts";
import { useThemeStore } from "../../theme-store.ts";
import { FeedbackLayer } from "../Feedback.tsx";

const DIALOG_WIDTHS = { sm: 420, md: 640, lg: 860, xl: 1180 } as const;

/** Size follows the activity. Leave short confirmations at their natural height. */
export type DialogLayoutKind = "workspace"|"reader"|"compose"|"picker"|"confirm"|"editor"|"review";
/**
 * Frozen dialog archetypes (see the `data-sf-archetype` rules in `styles/uiPrimitives.ts`).
 * Passing one fixes the width / layout kind and ignores caller pixel-width overrides; the
 * non-blocking overlay stack, safe insets and focus return stay exactly as before.
 */
export type SfDialogArchetype = "confirm" | "form" | "inspect" | "picker";
/** Density modifier for the `form` archetype (`narrow` -> 520px). */
export type SfDialogFormDensity = "narrow";

const DIALOG_ARCHETYPE_WIDTHS: Readonly<Record<SfDialogArchetype, number>> = {
  confirm: 460,
  form: 600,
  inspect: 640,
  picker: 520,
};
const DIALOG_FORM_NARROW_WIDTH = 520;
const DIALOG_ARCHETYPE_LAYOUT: Readonly<Record<SfDialogArchetype, DialogLayoutKind>> = {
  confirm: "confirm",
  form: "compose",
  inspect: "reader",
  picker: "picker",
};
const ARCHETYPE_STRIPPED_PANEL_STYLE_KEYS: ReadonlySet<string> = new Set([
  "width",
  "maxWidth",
  "height",
  "minHeight",
  "padding",
]);

/** Keep only non-layout panel style entries (custom CSS variables etc.) when an archetype is set. */
function archetypeSafePanelStyle(style: CSSProperties | undefined): CSSProperties {
  if (!style) return {};
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(style)) {
    if (value === undefined) continue;
    if (ARCHETYPE_STRIPPED_PANEL_STYLE_KEYS.has(key)) continue;
    next[key] = value;
  }
  return next as CSSProperties;
}

/**
 * Strip caller `--sf-*` custom properties from `panelStyle` so page-local palette bridges
 * (e.g. `--sf-surface: var(--ev-surface)`) can never poison the body-portal panel surface.
 * SfDialog writes its own `--sf-dialog-w` after this filter.
 */
function withoutSharedThemeOverrides(style: CSSProperties | undefined): CSSProperties {
  if (!style) return {};
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(style)) {
    if (value === undefined) continue;
    if (key.startsWith("--sf-")) continue;
    next[key] = value;
  }
  return next as CSSProperties;
}

export interface SfDialogProps {
  readonly open: boolean;
  readonly title: ReactNode;
  readonly children?: ReactNode;
  readonly onClose: (reason: OverlayCloseReason) => void;
  /** Return false to veto the request, including Escape and the header close control. */
  readonly onRequestClose?: (reason: OverlayCloseReason) => boolean;
  readonly footer?: ReactNode;
  readonly actions?: ReactNode;
  /** Alias for `actions` (matches existing modal header action naming). */
  readonly headerActions?: ReactNode;
  readonly subtitle?: ReactNode;
  readonly description?: ReactNode;
  /** Optional short coordinate tag text (compatibility with existing modal header tag prop). */
  readonly coord?: string;
  /** Number (`560` -> `'560px'`) or CSS length string. */
  readonly width?: number | string;
  readonly size?: keyof typeof DIALOG_WIDTHS;
  /** Click backdrop to close (default false — protects form drafts). Escape always requests close. */
  readonly dismissOnBackdrop?: boolean;
  readonly modal?: boolean;
  readonly kind?: OverlayKind;
  readonly showCloseButton?: boolean;
  readonly closeLabel?: string;
  readonly ariaLabel?: string;
  readonly "data-testid"?: string;
  readonly portalContainer?: HTMLElement | null;
  readonly layoutKind?: DialogLayoutKind;
  /** Fixed-geometry archetype. When set, `width` and layout `panelStyle` keys are ignored. */
  readonly archetype?: SfDialogArchetype;
  /** Optional density modifier for the `form` archetype (`narrow` -> 520px). */
  readonly formDensity?: SfDialogFormDensity;
  readonly panelClassName?: string;
  readonly className?: string;
  /** Layout / non-`--sf-*` inline styles only; `--sf-*` custom properties are stripped (owned by the portal root). */
  readonly panelStyle?: CSSProperties;
  readonly style?: CSSProperties;
  readonly theme?: "light" | "dark";
  readonly themeMode?: ThemeMode;
  readonly density?: SfDensity;
  readonly zone?: SfZone;
  readonly initialFocusRef?: RefObject<HTMLElement | null>;
}

function normalizeDialogWidth(width: number | string | undefined): string {
  if (width === undefined || width === null) return "560px";
  if (typeof width === "number" && Number.isFinite(width)) return `${Math.round(width)}px`;
  const text = String(width).trim();
  if (/^\d+(?:\.\d+)?$/.test(text)) return `${text}px`;
  return text;
}

function isTargetInsideContainers(target: Node | null, containers: readonly HTMLElement[]): boolean {
  if (!target) return false;
  return containers.some((c) => c === target || c.contains(target));
}

function eventTargetNode(target: EventTarget | null): Node | null {
  if (!target || typeof target !== "object") return null;
  return typeof (target as Node).nodeType === "number" ? (target as Node) : null;
}

/**
 * One-shot capture shield armed when an outside pointerup dismisses a dialog. It swallows exactly
 * the click synthesized right after that pointerup so the underlying (non-inert in modal=false
 * dialogs, or inert-unsupported engines) control never activates. Removes itself on first click
 * and also has a short timeout fallback so it can never linger if no click follows.
 */
let pendingBackdropClickDisarm: (() => void) | null = null;

function clearPendingBackdropClickShield(): void {
  const disarm = pendingBackdropClickDisarm;
  pendingBackdropClickDisarm = null;
  try {
    disarm?.();
  } catch {
    // best-effort
  }
}

export function SfDialog(props: SfDialogProps): ReactElement | null {
  const inheritedScope = useOptionalSurfaceScope();
  const stack = useOverlayStack();
  const themeStore = useThemeStore();

  const [entryId] = useState(() => createOverlayId("sf-dialog"));
  const reactId = useId();
  const titleId = `sf-dlg-title-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const descId = `sf-dlg-desc-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const panelRef = useRef<HTMLDivElement | null>(null);
  const portalRootRef = useRef<HTMLDivElement | null>(null);
  const outsidePointerDownRef = useRef(false);
  const [safeInsets, setSafeInsets] = useState<DialogSafeInsets>(() => getDialogSafeInsets());
  const onCloseRef = useRef<(reason: OverlayCloseReason) => boolean>((reason) => {
    if (props.onRequestClose?.(reason) === false) return false;
    props.onClose(reason);
    return true;
  });
  onCloseRef.current = (reason) => {
    if (props.onRequestClose?.(reason) === false) return false;
    props.onClose(reason);
    return true;
  };

  const open = props.open;
  const portalContainer = props.portalContainer ?? null;

  const hostEl = useMemo(() => {
    if (!open || typeof document === "undefined") return null;
    const el = document.createElement("div");
    el.setAttribute("data-sf-portal-root", "");
    el.setAttribute("data-sf-portal-kind", "dialog");
    return el;
  }, [open]);

  const dismissOnBackdrop = props.dismissOnBackdrop === true;
  const kind: OverlayKind = props.kind ?? "dialog";
  const modal = props.modal ?? (kind === "dialog" || kind === "confirm");
  const showCloseButton = props.showCloseButton !== false;
  const closeLabel = props.closeLabel ?? "关闭";

  const liveOptionsRef = useRef({
    kind,
    modal,
    dismissOnBackdrop,
    initialFocusRef: props.initialFocusRef,
  });
  liveOptionsRef.current = {
    kind,
    modal,
    dismissOnBackdrop,
    initialFocusRef: props.initialFocusRef,
  };

  useLayoutEffect(() => {
    if (!open || !hostEl) return;
    const doc = hostEl.ownerDocument;
    const mountParent = portalContainer ?? doc.body;
    mountParent.appendChild(hostEl);
    acquireSurfaceStyles(doc);
    // A new dialog opening supersedes any one-shot click shield left over from a previous dialog.
    clearPendingBackdropClickShield();

    const optsAtOpen = liveOptionsRef.current;
    const activeAtOpen =
      optsAtOpen.initialFocusRef?.current
      ?? (doc.activeElement instanceof HTMLElement ? doc.activeElement : null);
    pushOverlay({
      id: entryId,
      kind: optsAtOpen.kind,
      modal: optsAtOpen.modal,
      rootEl: hostEl,
      returnFocusTo: activeAtOpen,
      onRequestClose: (reason) => {
        onCloseRef.current(reason);
      },
      dismissOnBackdrop: optsAtOpen.dismissOnBackdrop,
    });

    // Microtask initial focus (spec §4.2(4)): autofocus marker -> first body input -> first focusable -> panel.
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const panel = panelRef.current;
      const entry = getOverlayEntry(entryId);
      if (!panel || !panel.isConnected || !entry) return;
      const containers = collectOverlayContainers(entry);
      if (isTargetInsideContainers(doc.activeElement, containers)) return;

      const explicit = liveOptionsRef.current.initialFocusRef?.current ?? null;
      const autoMarked = panel.querySelector<HTMLElement>("[data-sf-autofocus]:not([disabled])");
      const dialogFocus = panel.querySelector<HTMLElement>("[data-dialog-focus]:not([disabled])");
      const bodyInput = panel.querySelector<HTMLElement>(
        '.sf-dialog-body input:not([disabled]):not([type="hidden"]), .sf-dialog-body textarea:not([disabled]), .sf-dialog-body select:not([disabled])',
      );
      const candidates = collectOverlayFocusables(entry);
      const target =
        (explicit && explicit.isConnected ? explicit : null)
        ?? autoMarked
        ?? dialogFocus
        ?? bodyInput
        ?? candidates[0]
        ?? panel;
      try {
        target.focus({ preventScroll: true });
      } catch {
        panel.focus();
      }
    });

    return () => {
      cancelled = true;
      removeOverlay(entryId);
      releaseSurfaceStyles(doc);
      hostEl.remove();
    };
    // Stack push/remove depends only on open lifecycle & container identity; live options use refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional stable registration per open mount
  }, [open, hostEl, entryId, portalContainer]);

  // Keep `--sf-height` populated on the portal root (portals to body do not inherit ancestor CSS vars).
  useEffect(() => {
    if (!open || !hostEl) return;
    const update = (): void => {
      const root = portalRootRef.current;
      if (!root) return;
      const h = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800;
      root.style.setProperty("--sf-height", `${Math.round(h)}px`);
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open, hostEl]);

  // Safe-area measurement below the host window controls; recomputed on every open and resize.
  useLayoutEffect(() => {
    if (!open || typeof window === "undefined") return;
    const update = (): void => {
      const next = getDialogSafeInsets(window, typeof document !== "undefined" ? document : undefined);
      setSafeInsets((prev) =>
        prev.top === next.top
        && prev.bottom === next.bottom
        && prev.left === next.left
        && prev.right === next.right
          ? prev
          : next,
      );
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open]);

  // Outside-click dismissal (`dismissOnBackdrop`) without a full-viewport backdrop element:
  // two-endpoint pointerdown/pointerup on document; window controls are never treated as outside
  // and never have their event intercepted. `onRequestClose` can still veto the close.
  useEffect(() => {
    if (!open || !hostEl) return;
    const doc = hostEl.ownerDocument;
    const isOwnedTarget = (target: EventTarget | null): boolean => {
      const node = eventTargetNode(target);
      if (!node) return false;
      const entry = getOverlayEntry(entryId);
      if (!entry) return false;
      return isTargetInsideContainers(node, collectOverlayContainers(entry));
    };
    const isDismissableOutside = (target: EventTarget | null): boolean =>
      isTopOverlayEntry(entryId)
      && liveOptionsRef.current.dismissOnBackdrop === true
      && !isInsideWindowControls(target)
      && !isOwnedTarget(target);
    const win = doc.defaultView;
    let clickShield: ((event: Event) => void) | null = null;
    let clickShieldTimer: number | null = null;
    const disarmClickShield = (): void => {
      if (clickShield) {
        doc.removeEventListener("click", clickShield, true);
        clickShield = null;
      }
      if (clickShieldTimer !== null && win) {
        win.clearTimeout(clickShieldTimer);
        clickShieldTimer = null;
      }
      if (pendingBackdropClickDisarm === disarmClickShield) pendingBackdropClickDisarm = null;
    };
    const armClickShield = (): void => {
      disarmClickShield();
      const shield = (ev: Event): void => {
        // Consume exactly the single click that follows the outside pointerup that closed us.
        ev.preventDefault();
        ev.stopPropagation();
        (ev as Event & { stopImmediatePropagation?: () => void }).stopImmediatePropagation?.();
        disarmClickShield();
      };
      clickShield = shield;
      doc.addEventListener("click", shield, true);
      if (win) clickShieldTimer = win.setTimeout(() => disarmClickShield(), 100);
      pendingBackdropClickDisarm = disarmClickShield;
    };
    const onDown = (e: Event): void => {
      outsidePointerDownRef.current = isDismissableOutside(e.target);
    };
    const onUp = (e: Event): void => {
      const armed = outsidePointerDownRef.current;
      outsidePointerDownRef.current = false;
      if (!armed || !isDismissableOutside(e.target)) return;
      if (onCloseRef.current("backdrop")) armClickShield();
    };
    const onCancel = (): void => {
      outsidePointerDownRef.current = false;
    };
    doc.addEventListener("pointerdown", onDown, true);
    doc.addEventListener("pointerup", onUp, true);
    doc.addEventListener("pointercancel", onCancel, true);
    doc.addEventListener("mousedown", onDown, true);
    doc.addEventListener("mouseup", onUp, true);
    return () => {
      doc.removeEventListener("pointerdown", onDown, true);
      doc.removeEventListener("pointerup", onUp, true);
      doc.removeEventListener("pointercancel", onCancel, true);
      doc.removeEventListener("mousedown", onDown, true);
      doc.removeEventListener("mouseup", onUp, true);
      outsidePointerDownRef.current = false;
    };
  }, [open, hostEl, entryId]);

  if (!open || !hostEl) return null;

  const stackIndex = Math.max(0, stack.findIndex((entry) => entry.id === entryId));
  const zIndex = overlayZIndexForStackIndex(stackIndex);

  const hostDark = readHostDarkFromDom(hostEl.ownerDocument);
  const resolvedTheme: "light" | "dark" =
    props.theme
    ?? inheritedScope?.resolvedTheme
    ?? (props.themeMode === "light" || props.themeMode === "dark"
      ? props.themeMode
      : themeStore.themeMode === "light" || themeStore.themeMode === "dark"
        ? themeStore.themeMode
        : themeStore.hostDark || hostDark
          ? "dark"
          : "light");
  const density: SfDensity = props.density ?? inheritedScope?.density ?? "full";
  const zone: SfZone = props.zone ?? inheritedScope?.zone ?? "home";
  const surface: SfSurfaceKind = "dialog";
  const scopeContextValue: SfSurfaceScopeContextValue = {
    density,
    zone,
    surface,
    resolvedTheme,
    themeMode: props.themeMode ?? inheritedScope?.themeMode ?? themeStore.themeMode,
  };

  const palette = resolvePalette(
    resolvedTheme,
    resolvedTheme === "dark",
    themeStore.previewPref ?? themeStore.pref,
  );
  const archetype = props.archetype;
  const archetypeWidth = archetype
    ? archetype === "form" && props.formDensity === "narrow"
      ? DIALOG_FORM_NARROW_WIDTH
      : DIALOG_ARCHETYPE_WIDTHS[archetype]
    : undefined;
  const width = archetypeWidth !== undefined
    ? `${archetypeWidth}px`
    : normalizeDialogWidth(props.width ?? (props.size && DIALOG_WIDTHS[props.size]));
  const portalVars = {
    ...tokensToCssVars(palette, zoneToThemeZone(zone)),
    "--sf-dialog-w": width,
    zIndex,
    ...(props.style ?? {}),
    // Dedicated dialog chrome tokens from concrete palette values, placed after `props.style`
    // so neither caller root style nor `panelStyle` can substitute page-local variables.
    "--sf-dialog-surface": palette.surface,
    "--sf-dialog-ink": palette.ink,
    "--sf-dialog-border": palette.border,
    "--sf-dialog-hairline": palette.hairline,
    "--sf-dialog-head-bg": palette.bg,
    "--sf-dialog-foot-bg": palette.surfaceSubtle,
    "--sf-dialog-surface-hover": palette.surfaceHover,
    ...dialogSafeInsetVars(safeInsets),
    // `light-dark()` resolves against this element's color-scheme: the body portal must carry it
    // explicitly so dark dialogs never fall back to the light system preference.
    colorScheme: resolvedTheme,
  } as CSSProperties;

  const panelBaseStyle: CSSProperties = withoutSharedThemeOverrides(
    archetype ? archetypeSafePanelStyle(props.panelStyle) : props.panelStyle,
  );
  const panelStyle = {
    ...panelBaseStyle,
    "--sf-dialog-w": width,
    // Never let a caller's inline maxHeight exceed the safe positioner (footer stays visible).
    maxHeight: clampDialogPanelMaxHeight(panelBaseStyle.maxHeight),
  } as CSSProperties;
  const layoutKind: DialogLayoutKind = archetype
    ? DIALOG_ARCHETYPE_LAYOUT[archetype]
    : (props.layoutKind ?? "editor");

  const descText = props.description ?? props.subtitle;
  const actions = props.actions ?? props.headerActions;

  const onPanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    // Inner controls handle their own keys first; panel stops further outward propagation so
    // dialog keystrokes never bubble into page-level React shortcut containers.
    e.stopPropagation();
  };

  const rootClasses = [
    "sf-dialog-portal-root",
    "sf-root",
    "sf-surface-scope",
    "sf-atlas",
    props.className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const panelClasses = ["sf-dialog-panel", props.panelClassName ?? ""].filter(Boolean).join(" ");

  return createPortal(
    <OverlayOwnerContext.Provider value={entryId}>
      <SurfaceScopeContext.Provider value={scopeContextValue}>
        <div
          ref={portalRootRef}
          className={rootClasses}
          data-theme={resolvedTheme}
          data-density={density}
          data-zone={zone}
          data-surface="dialog"
          data-sf-overlay-id={entryId}
          style={portalVars}
        >
          <div
            className="sf-dialog-backdrop"
            aria-hidden="true"
          />
          <div className="sf-dialog-positioner">
            <div
              ref={panelRef}
              role="dialog"
              aria-modal={modal ? "true" : undefined}
              aria-labelledby={titleId}
              aria-label={props.ariaLabel}
              aria-describedby={descText !== undefined && descText !== null && descText !== "" ? descId : undefined}
              tabIndex={-1}
              className={panelClasses}
              data-sf-layout={layoutKind}
              data-sf-archetype={archetype}
              data-sf-form-density={archetype === "form" && props.formDensity === "narrow" ? "narrow" : undefined}
              data-testid={props["data-testid"]}
              style={panelStyle}
              onKeyDown={onPanelKeyDown}
            >
              <FeedbackLayer>
                <header className="sf-dialog-head">
                  <div className="sf-dialog-head-text">
                    <h2 id={titleId}>
                      {props.coord ? (
                        <span className="sf-coord" data-tone="accent" style={{ marginRight: 8, fontSize: 15 }}>
                          {props.coord}
                        </span>
                      ) : null}
                      {props.title}
                    </h2>
                    {descText !== undefined && descText !== null && descText !== "" && (
                      <div id={descId} className="sf-dialog-subtitle">
                        {descText}
                      </div>
                    )}
                  </div>
                  <div className="sf-dialog-head-side">
                    {actions}
                    {showCloseButton && (
                      <button
                        type="button"
                        className="sf-dialog-close"
                        aria-label={closeLabel}
                        title={closeLabel}
                        onClick={() => onCloseRef.current("api")}
                      >
                        <SfCloseIcon size={16} />
                      </button>
                    )}
                  </div>
                </header>
                <div className="sf-dialog-body">{props.children}</div>
                {props.footer !== undefined && props.footer !== null && (
                  <footer className="sf-dialog-foot">{props.footer}</footer>
                )}
              </FeedbackLayer>
            </div>
          </div>
        </div>
      </SurfaceScopeContext.Provider>
    </OverlayOwnerContext.Provider>,
    hostEl,
  );
}
