import { useLayoutEffect, useRef } from "react";
import { isImeComposing } from "../utils/keyboard.ts";
import { isInsideWindowControls } from "../platform/window-controls-safe.ts";

const dialogs: HTMLElement[] = [];
const focusable = 'input:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], summary, [tabindex="0"]';

/**
 * @deprecated Legacy dialog side-effects hook (self-managed stack/outside-click). `CommandPalette`
 * and `ProvenanceDrawer` now render through the unified `<SfDialog>` base (single OverlayManager
 * stack + one-shot backdrop click shield); this module is kept only for out-of-tree compatibility.
 *
 * Non-blocking dialog side effects shared by legacy `.sf-modal-backdrop` surfaces
 * (`CommandPalette`, `ProvenanceDrawer`):
 * - Escape closes only the topmost panel (IME composition and already-consumed keys are respected).
 * - One-shot initial focus (`[data-sf-autofocus]` / `[data-dialog-focus]`), then natural focus.
 * - No global Tab trap and no body scroll lock: keyboard focus may leave the dialog freely.
 * - Clicking outside the panel still dismisses (two-endpoint pointerdown/pointerup, matching the
 *   old backdrop click semantics) unless the click lands inside `[data-window-controls]` or in
 *   another portaled overlay/popup (`[data-sf-portal-root]`, `.sf-dialog-portal-root`, listbox).
 */
export function useDialog(open: boolean, onClose: () => void) {
  const element = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const panel = element.current;
    if (!open || !panel) return;
    const doc = panel.ownerDocument ?? document;
    const origin = doc.activeElement;
    dialogs.push(panel);
    panel.style.zIndex = String(900 + dialogs.length * 5);
    const visible = () => Array.from(panel.querySelectorAll<HTMLElement>(focusable))
      .filter(el => el.getClientRects().length && !el.closest("[inert]"));
    if (!panel.contains(doc.activeElement)) {
      (panel.querySelector<HTMLElement>("[data-sf-autofocus]:not([disabled]), [data-dialog-focus]:not(:disabled)") ?? visible()[0] ?? panel).focus({preventScroll:true});
    }
    const onKey = (e: KeyboardEvent) => {
      if (dialogs.at(-1) !== panel || isImeComposing(e) || e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close.current();
      }
    };
    let outsideDown = false;
    const isOwnedTarget = (target: EventTarget | null): boolean => {
      const node = target && typeof (target as Node).nodeType === "number" ? (target as Node) : null;
      if (!node) return false;
      if (panel.contains(node)) return true;
      const el: Element | null = node.nodeType === 1 ? (node as Element) : node.parentElement;
      if (!el || typeof el.closest !== "function") return false;
      // Popovers and nested overlays live outside the root element in the body.
      return el.closest("[data-sf-portal-root], .sf-dialog-portal-root, [role='listbox']") !== null;
    };
    const onDown = (e: Event): void => {
      outsideDown = dialogs.at(-1) === panel && !isInsideWindowControls(e.target) && !isOwnedTarget(e.target);
    };
    const onUp = (e: Event): void => {
      const armed = outsideDown;
      outsideDown = false;
      if (!armed || dialogs.at(-1) !== panel) return;
      if (isInsideWindowControls(e.target) || isOwnedTarget(e.target)) return;
      close.current();
    };
    const onCancel = (): void => {
      outsideDown = false;
    };
    doc.addEventListener("keydown", onKey);
    doc.addEventListener("pointerdown", onDown, true);
    doc.addEventListener("pointerup", onUp, true);
    doc.addEventListener("pointercancel", onCancel, true);
    doc.addEventListener("mousedown", onDown, true);
    doc.addEventListener("mouseup", onUp, true);
    return () => {
      doc.removeEventListener("keydown", onKey);
      doc.removeEventListener("pointerdown", onDown, true);
      doc.removeEventListener("pointerup", onUp, true);
      doc.removeEventListener("pointercancel", onCancel, true);
      doc.removeEventListener("mousedown", onDown, true);
      doc.removeEventListener("mouseup", onUp, true);
      const top = dialogs.at(-1) === panel;
      const idx = dialogs.indexOf(panel);
      if (idx >= 0) dialogs.splice(idx, 1);
      if (top && origin instanceof HTMLElement && origin.isConnected) origin.focus({preventScroll:true});
    };
  }, [open]);
  return element;
}
