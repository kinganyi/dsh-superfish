/**
 * Shared fixed-position floating popover positioning & global dismissal hook
 * (`src/client/hooks/useFloatingPopover.ts`).
 * Unifies viewport flip/clamp math and document/window listeners across `SfSelect` and `ModelPicker`.
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { isImeComposing } from "../utils/keyboard.ts";

export interface FloatingPopoverCoords {
  readonly left: number;
  readonly width: number;
  readonly minWidth: number;
  readonly maxHeight: number;
  readonly top?: number;
  readonly bottom?: number;
}

export interface FloatingPopoverGeometry {
  readonly minWidth?: number;
  readonly clampWidthToViewport?: boolean;
  readonly flipThreshold?: number;
  readonly minHeight?: number;
  readonly maxHeight?: number;
}

export function computeFloatingCoords(
  el: HTMLElement,
  geometry: FloatingPopoverGeometry = {},
): FloatingPopoverCoords {
  const rect = el.getBoundingClientRect();
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const baseMinWidth = geometry.minWidth ?? 132;
  const rawWidth = Math.max(rect.width, baseMinWidth);
  const width = geometry.clampWidthToViewport ? Math.min(vw - 16, rawWidth) : rawWidth;
  const left = Math.max(8, Math.min(rect.left, vw - width - 8));
  const spaceBelow = vh - rect.bottom - 12;
  const spaceAbove = rect.top - 12;
  const flipThreshold = geometry.flipThreshold ?? 180;
  const minHeight = geometry.minHeight ?? 110;
  const maxHeight = geometry.maxHeight ?? 260;

  if (spaceBelow < flipThreshold && spaceAbove > spaceBelow) {
    return {
      left,
      width,
      minWidth: width,
      bottom: vh - rect.top + 4,
      maxHeight: Math.min(maxHeight, Math.max(minHeight, spaceAbove)),
    };
  }
  return {
    left,
    width,
    minWidth: width,
    top: rect.bottom + 4,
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

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onKeyDownRef = useRef(onKeyDown);
  onKeyDownRef.current = onKeyDown;

  const recompute = useCallback((): void => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    setCoords(
      computeFloatingCoords(trigger, {
        minWidth,
        clampWidthToViewport,
        flipThreshold,
        minHeight,
        maxHeight,
      }),
    );
  }, [triggerRef, minWidth, clampWidthToViewport, flipThreshold, minHeight, maxHeight]);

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
        computeFloatingCoords(trigger, {
          minWidth,
          clampWidthToViewport,
          flipThreshold,
          minHeight,
          maxHeight,
        }),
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
  ]);

  return { coords, recompute };
}
