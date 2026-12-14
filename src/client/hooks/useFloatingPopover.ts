/**
 * Shared floating-popover positioning & global dismissal hook
 * (`src/client/hooks/useFloatingPopover.ts`).
 *
 * Unifies placement math and document/window listeners across `SfSelect` and
 * `ModelPicker`.
 *
 * **Coordinate system.** Overlays are portalled into the unified `.sf-overlay-host`
 * (`components/OverlayHost.tsx`), so their CSS is `position: absolute` and their
 * coordinates must be measured against the *host* box, not the browser viewport.
 * `computeFloatingCoords` therefore takes an optional `origin` (the host rect) and,
 * when it is supplied:
 *
 *   left   = rect.left - origin.left
 *   top    = rect.bottom - origin.top + 4
 *   bottom = origin.height - (rect.top - origin.top) + 4
 *
 * and flips / clamps inside `origin.width` × `origin.height` with an 8px inset.
 * Without an origin every formula collapses back to the historical viewport math,
 * so callers outside a provider (or during the first paint before the host node
 * exists) keep their exact previous behaviour.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { readOverlayHostRect, useOverlayHost } from "../components/OverlayHost.tsx";
import { isImeComposing } from "../utils/keyboard.ts";

export interface FloatingPopoverCoords {
  readonly left: number;
  readonly width: number;
  readonly minWidth: number;
  readonly maxHeight: number;
  readonly top?: number;
  readonly bottom?: number;
}

/** The overlay host box: the origin every portalled overlay is positioned in. */
export interface FloatingPopoverOrigin {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface FloatingPopoverGeometry {
  readonly minWidth?: number;
  readonly clampWidthToViewport?: boolean;
  readonly flipThreshold?: number;
  readonly minHeight?: number;
  readonly maxHeight?: number;
  /** Optional coordinate origin; the explicit `origin` argument wins when both are given. */
  readonly origin?: FloatingPopoverOrigin | null;
}

export function computeFloatingCoords(
  el: HTMLElement,
  geometry: FloatingPopoverGeometry = {},
  origin?: FloatingPopoverOrigin | null,
): FloatingPopoverCoords {
  const rect = el.getBoundingClientRect();
  const box = origin ?? geometry.origin ?? null;

  // Available box: the overlay host when portalled, the viewport otherwise.
  const boxLeft = box ? box.left : 0;
  const boxTop = box ? box.top : 0;
  const vw = box ? box.width : (typeof window !== "undefined" ? window.innerWidth : 1280);
  const vh = box ? box.height : (typeof window !== "undefined" ? window.innerHeight : 800);

  const baseMinWidth = geometry.minWidth ?? 132;
  const rawWidth = Math.max(rect.width, baseMinWidth);
  const width = geometry.clampWidthToViewport ? Math.min(vw - 16, rawWidth) : rawWidth;
  const left = Math.max(8, Math.min(rect.left - boxLeft, vw - width - 8));

  // Trigger edges expressed inside the box, so the same math serves both systems.
  const edgeBottom = rect.bottom - boxTop;
  const edgeTop = rect.top - boxTop;

  const spaceBelow = vh - edgeBottom - 12;
  const spaceAbove = edgeTop - 12;
  const flipThreshold = geometry.flipThreshold ?? 180;
  const minHeight = geometry.minHeight ?? 110;
  const maxHeight = geometry.maxHeight ?? 260;

  if (spaceBelow < flipThreshold && spaceAbove > spaceBelow) {
    return {
      left,
      width,
      minWidth: width,
      // Distance from the box's bottom edge up to 4px above the trigger.
      bottom: vh - edgeTop + 4,
      maxHeight: Math.min(maxHeight, Math.max(minHeight, spaceAbove)),
    };
  }
  return {
    left,
    width,
    minWidth: width,
    top: edgeBottom + 4,
    maxHeight: Math.min(maxHeight, Math.max(minHeight, spaceBelow)),
  };
}

export interface UseFloatingPopoverOptions extends FloatingPopoverGeometry {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly rootRef: RefObject<HTMLElement | null>;
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly menuRef: RefObject<HTMLElement | null>;
  /** Optional custom capture-phase keydown handler (called only when NOT IME composing). */
  readonly onKeyDown?: (e: KeyboardEvent) => void;
}

export function useFloatingPopover(options: UseFloatingPopoverOptions): {
  readonly coords: FloatingPopoverCoords | null;
  readonly recompute: () => void;
} {
  const {
    open,
    onClose,
    rootRef,
    triggerRef,
    menuRef,
    minWidth,
    clampWidthToViewport,
    flipThreshold,
    minHeight,
    maxHeight,
    onKeyDown,
  } = options;

  const [coords, setCoords] = useState<FloatingPopoverCoords | null>(null);

  // Portal origin: the unified overlay host box (null → historical viewport math).
  const host = useOverlayHost();

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onKeyDownRef = useRef(onKeyDown);
  onKeyDownRef.current = onKeyDown;

  const recompute = useCallback((): void => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    setCoords(
      computeFloatingCoords(
        trigger,
        {
          minWidth,
          clampWidthToViewport,
          flipThreshold,
          minHeight,
          maxHeight,
        },
        readOverlayHostRect(host),
      ),
    );
  }, [triggerRef, minWidth, clampWidthToViewport, flipThreshold, minHeight, maxHeight, host]);

  useEffect(() => {
    if (!open) return;

    const updatePosition = (): void => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        onCloseRef.current();
        return;
      }
      setCoords(
        computeFloatingCoords(
          trigger,
          {
            minWidth,
            clampWidthToViewport,
            flipThreshold,
            minHeight,
            maxHeight,
          },
          readOverlayHostRect(host),
        ),
      );
    };

    const onDocDown = (e: MouseEvent): void => {
      const target = e.target as Node | null;
      if (
        target
        && ((rootRef.current && rootRef.current.contains(target))
          || (menuRef.current && menuRef.current.contains(target)))
      ) {
        return;
      }
      onCloseRef.current();
    };

    const onKey = (e: KeyboardEvent): void => {
      if (isImeComposing(e)) return;
      if (onKeyDownRef.current) {
        onKeyDownRef.current(e);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        triggerRef.current?.focus();
      }
    };

    const onScroll = (e: Event): void => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      updatePosition();
    };

    updatePosition();
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", updatePosition);
    // Capture-phase scroll covers `.sf-pane-scroll` panes and any other scroller,
    // so a portalled menu keeps tracking its trigger inside the panel.
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [
    open,
    rootRef,
    triggerRef,
    menuRef,
    minWidth,
    clampWidthToViewport,
    flipThreshold,
    minHeight,
    maxHeight,
    host,
  ]);

  return { coords, recompute };
}
