/**
 * Window-controls safe-area helpers for non-blocking dialogs (`src/client/platform/window-controls-safe.ts`).
 *
 * Owner red line R-19 / R-21: plugin dialogs must never cover or steal interaction from the
 * host window controls (minimize / maximize / close) in the top-right corner. The host marks
 * its window-controls container with `data-window-controls`. These helpers are pure/DOM-read
 * only so they can be unit tested with injected window/document mocks.
 */
export const WINDOW_CONTROLS_SELECTOR = "[data-window-controls]";
export const DIALOG_SAFE_TOP_VAR = "--sf-dialog-safe-top";
export const DIALOG_SAFE_BOTTOM_VAR = "--sf-dialog-safe-bottom";
export const DIALOG_SAFE_LEFT_VAR = "--sf-dialog-safe-left";
export const DIALOG_SAFE_RIGHT_VAR = "--sf-dialog-safe-right";

export const DEFAULT_DIALOG_SAFE_TOP = 48;
export const DEFAULT_DIALOG_SAFE_BOTTOM = 24;
export const DEFAULT_DIALOG_SAFE_SIDE = 16;
export const MIN_DIALOG_SAFE_TOP = 16;
export const WINDOW_CONTROLS_CLEARANCE = 12;

export interface DialogSafeInsets {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/**
 * Compute the safe inset box (px) for a viewport-fixed dialog:
 * - `top`: bottom edge of the host `[data-window-controls]` container + 12px clearance
 *   (falls back to 48px when the host has no visible window-controls marker).
 * - `bottom` / `left` / `right`: comfortable viewport margins so the card and its footer
 *   always stay fully visible.
 * Injected mocks are supported: `getDialogSafeInsets(mockWin, mockDoc)`.
 */
export function getDialogSafeInsets(
  win?: Window | null,
  doc?: Document | null,
): DialogSafeInsets {
  const scopeDocument: Document | null =
    doc ?? (typeof document !== "undefined" ? document : null);
  const scopeWindow: Window | null =
    win
    ?? (scopeDocument as (Document & { defaultView?: Window | null }) | null)?.defaultView
    ?? (typeof window !== "undefined" ? window : null);

  const viewportHeight = Math.max(0, finiteOr(scopeWindow?.innerHeight, 0));
  let top = DEFAULT_DIALOG_SAFE_TOP;

  if (scopeDocument && typeof scopeDocument.querySelectorAll === "function") {
    try {
      const controls = Array.from(
        scopeDocument.querySelectorAll<HTMLElement>(WINDOW_CONTROLS_SELECTOR),
      );
      let lowestBottom = 0;
      for (const el of controls) {
        if (!el || typeof el.getBoundingClientRect !== "function") continue;
        const rect = el.getBoundingClientRect();
        if (!rect) continue;
        const height =
          finiteOr(rect.height, 0) > 0
            ? finiteOr(rect.height, 0)
            : Math.max(0, finiteOr(rect.bottom, 0) - finiteOr(rect.top, 0));
        const width =
          finiteOr(rect.width, 0) > 0
            ? finiteOr(rect.width, 0)
            : Math.max(0, finiteOr(rect.right, 0) - finiteOr(rect.left, 0));
        // Ignore collapsed / hidden control instances (e.g. an inactive window chrome).
        if (height <= 0 || width <= 0) continue;
        const rectTop = finiteOr(rect.top, 0);
        const rectBottom = finiteOr(rect.bottom, rectTop + height);
        if (viewportHeight > 0 && (rectBottom <= 0 || rectTop >= viewportHeight)) continue;
        if (Number.isFinite(rectBottom)) lowestBottom = Math.max(lowestBottom, rectBottom);
      }
      if (lowestBottom > 0) {
        top = Math.max(MIN_DIALOG_SAFE_TOP, Math.ceil(lowestBottom + WINDOW_CONTROLS_CLEARANCE));
      }
    } catch {
      top = DEFAULT_DIALOG_SAFE_TOP;
    }
  }

  if (viewportHeight > 0) {
    // Never let a large/incorrect controls rect consume the whole viewport; keep usable room.
    const maxTop = Math.max(
      MIN_DIALOG_SAFE_TOP,
      viewportHeight - 160 - DEFAULT_DIALOG_SAFE_BOTTOM,
    );
    top = Math.min(top, maxTop);
  }

  return {
    top: Math.max(MIN_DIALOG_SAFE_TOP, Math.round(finiteOr(top, DEFAULT_DIALOG_SAFE_TOP))),
    bottom: DEFAULT_DIALOG_SAFE_BOTTOM,
    left: DEFAULT_DIALOG_SAFE_SIDE,
    right: DEFAULT_DIALOG_SAFE_SIDE,
  };
}

/** True when the event target lives inside the host's `[data-window-controls]` container. */
export function isInsideWindowControls(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") return false;
  const candidate = target as Node;
  if (typeof candidate.nodeType !== "number") return false;
  const node: Node | null = candidate.nodeType === 1 ? candidate : candidate.parentNode;
  if (!node || node.nodeType !== 1) return false;
  const el = node as Element;
  if (typeof el.closest !== "function") return false;
  try {
    return el.closest(WINDOW_CONTROLS_SELECTOR) !== null;
  } catch {
    return false;
  }
}

/**
 * Clamp a caller-supplied `maxHeight` so the panel can never exceed the safe positioner
 * (100% of the available safe area). Default keeps the visual ceiling `min(860px, 88vh)`
 * while also honoring the safe-area height.
 */
export function clampDialogPanelMaxHeight(value?: string | number | null): string {
  if (value === undefined || value === null || value === "") return "min(860px, 88vh, 100%)";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "100%";
    return `min(${Math.max(0, Math.round(value))}px, 100%)`;
  }
  const text = String(value).trim();
  if (!text || /^(none|initial|unset|inherit|revert|revert-layer|auto)$/i.test(text)) {
    return "100%";
  }
  return `min(${text}, 100%)`;
}

/** CSS custom properties carrying the safe inset box onto a portal root. */
export function dialogSafeInsetVars(insets: DialogSafeInsets): Record<string, string> {
  return {
    [DIALOG_SAFE_TOP_VAR]: `${Math.max(0, Math.round(insets.top))}px`,
    [DIALOG_SAFE_BOTTOM_VAR]: `${Math.max(0, Math.round(insets.bottom))}px`,
    [DIALOG_SAFE_LEFT_VAR]: `${Math.max(0, Math.round(insets.left))}px`,
    [DIALOG_SAFE_RIGHT_VAR]: `${Math.max(0, Math.round(insets.right))}px`,
  };
}
