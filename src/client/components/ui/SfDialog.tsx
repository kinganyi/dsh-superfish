/**
 * `<SfDialog>` centered portal modal (`src/client/components/ui/SfDialog.tsx`, spec `03` §4.2).
 *
 * - Portals into its own `<div data-sf-portal-root>` appended under `document.body` (or a custom
 *   `portalContainer`), outside `#root`, so background `inert` never disables the dialog itself.
 * - Registers in the singleton OverlayManager stack on mount, removes by exact id on unmount.
 * - `role="dialog"`, `aria-modal`, `aria-labelledby` (`<h2>`), optional `aria-describedby`,
 *   native `<button type="button" aria-label="关闭">` close control with inline SVG icon.
 * - Width prop maps to `--sf-dialog-w` CSS length (`${width}px` for numbers) with viewport clamp.
 * - Tab trapping includes owned portaled children (`data-sf-overlay-id` via `OverlayOwnerContext`).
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
import { SfCloseIcon } from "./icons.ts";

const DIALOG_WIDTHS = { sm: 420, md: 640, lg: 860, xl: 1180 } as const;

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
  readonly panelClassName?: string;
  readonly className?: string;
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

export function SfDialog(props: SfDialogProps): ReactElement | null {
  const inheritedScope = useOptionalSurfaceScope();
  const stack = useOverlayStack();

  const [entryId] = useState(() => createOverlayId("sf-dialog"));
  const reactId = useId();
  const titleId = `sf-dlg-title-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const descId = `sf-dlg-desc-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const panelRef = useRef<HTMLDivElement | null>(null);
  const portalRootRef = useRef<HTMLDivElement | null>(null);
  const backdropDownRef = useRef(false);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = (reason) => {
    if (props.onRequestClose?.(reason) !== false) props.onClose(reason);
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
      const bodyInput = panel.querySelector<HTMLElement>(
        '.sf-dialog-body input:not([disabled]):not([type="hidden"]), .sf-dialog-body textarea:not([disabled]), .sf-dialog-body select:not([disabled])',
      );
      const candidates = collectOverlayFocusables(entry);
      const target =
        (explicit && explicit.isConnected ? explicit : null)
        ?? autoMarked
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

  if (!open || !hostEl) return null;

  const stackIndex = Math.max(0, stack.findIndex((entry) => entry.id === entryId));
  const zIndex = overlayZIndexForStackIndex(stackIndex);

  const hostDark = readHostDarkFromDom(hostEl.ownerDocument);
  const resolvedTheme: "light" | "dark" =
    props.theme
    ?? inheritedScope?.resolvedTheme
    ?? (props.themeMode === "light" ? "light" : props.themeMode === "dark" ? "dark" : hostDark ? "dark" : "light");
  const density: SfDensity = props.density ?? inheritedScope?.density ?? "full";
  const zone: SfZone = props.zone ?? inheritedScope?.zone ?? "home";
  const surface: SfSurfaceKind = "dialog";
  const scopeContextValue: SfSurfaceScopeContextValue = {
    density,
    zone,
    surface,
    resolvedTheme,
    themeMode: props.themeMode ?? inheritedScope?.themeMode ?? "auto",
  };

  const palette = resolvePalette(resolvedTheme, resolvedTheme === "dark");
  const width = normalizeDialogWidth(props.width ?? (props.size && DIALOG_WIDTHS[props.size]));
  const portalVars = {
    ...tokensToCssVars(palette, zoneToThemeZone(zone)),
    "--sf-r-panel": "8px",
    "--sf-r-ctrl": "6px",
    "--sf-dialog-w": width,
    zIndex,
    ...(props.style ?? {}),
  } as CSSProperties;

  const panelStyle = {
    "--sf-dialog-w": width,
    ...props.panelStyle,
  } as CSSProperties;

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
            onMouseDown={(e) => {
              backdropDownRef.current = e.target === e.currentTarget;
            }}
            onMouseUp={(e) => {
              const bothOnBackdrop = backdropDownRef.current && e.target === e.currentTarget;
              backdropDownRef.current = false;
              if (bothOnBackdrop && dismissOnBackdrop && isTopOverlayEntry(entryId)) {
                onCloseRef.current("backdrop");
              }
            }}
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
              data-testid={props["data-testid"]}
              style={panelStyle}
              onKeyDown={onPanelKeyDown}
            >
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
                      <SfCloseIcon size={15} />
                    </button>
                  )}
                </div>
              </header>
              <div className="sf-dialog-body">{props.children}</div>
              {props.footer !== undefined && props.footer !== null && (
                <footer className="sf-dialog-foot">{props.footer}</footer>
              )}
            </div>
          </div>
        </div>
      </SurfaceScopeContext.Provider>
    </OverlayOwnerContext.Provider>,
    hostEl,
  );
}
