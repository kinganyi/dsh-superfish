/**
 * Pure floating-popover viewport geometry (`src/client/utils/floatingGeometry.ts`).
 * Extracted from `useFloatingPopover` so the shrink/flip math is unit-testable without React.
 */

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
  readonly maxWidth?: number;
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
  const cappedWidth =
    geometry.maxWidth !== undefined && Number.isFinite(geometry.maxWidth) && geometry.maxWidth > 0
      ? Math.min(rawWidth, geometry.maxWidth)
      : rawWidth;
  const width = geometry.clampWidthToViewport ? Math.min(vw - 16, cappedWidth) : cappedWidth;
  const left = Math.max(8, Math.min(rect.left, vw - width - 8));
  const spaceBelow = vh - rect.bottom - 12;
  const spaceAbove = rect.top - 12;
  const flipThreshold = geometry.flipThreshold ?? 180;
  const minHeight = geometry.minHeight ?? 110;
  const maxHeight = geometry.maxHeight ?? 260;

  const placeAbove = spaceBelow < flipThreshold && spaceAbove > spaceBelow;
  const available = Math.max(0, placeAbove ? spaceAbove : spaceBelow);
  // Never let the menu overflow the viewport: when there is not enough room the cap shrinks
  // to the actually available space (the menu body scrolls), rather than forcing minHeight.
  const cappedHeight = Math.min(maxHeight, Math.max(minHeight, available), available);
  if (placeAbove) {
    return {
      left,
      width,
      minWidth: width,
      bottom: vh - rect.top + 4,
      maxHeight: cappedHeight,
    };
  }
  return {
    left,
    width,
    minWidth: width,
    top: rect.bottom + 4,
    maxHeight: cappedHeight,
  };
}
