import { useLayoutEffect, useRef } from "react";
import { isImeComposing } from "../utils/keyboard.ts";

const dialogs: HTMLElement[] = [];
const focusable = 'input:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], summary, [tabindex="0"]';

/** Only the top panel consumes Escape. A nested listbox gets the capture phase first. */
export function useDialog(open: boolean, onClose: () => void) {
  const element = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const panel = element.current;
    if (!open || !panel) return;
    const origin = document.activeElement;
    dialogs.push(panel);
    panel.style.zIndex = String(900 + dialogs.length * 5);
    const visible = () => Array.from(panel.querySelectorAll<HTMLElement>(focusable))
      .filter(el => el.getClientRects().length && !el.closest("[inert]"));
    if (!panel.contains(document.activeElement)) {
      (panel.querySelector<HTMLElement>("[data-dialog-focus]:not(:disabled)") ?? visible()[0] ?? panel).focus({preventScroll:true});
    }
    const onKey = (e: KeyboardEvent) => {
      if (dialogs.at(-1) !== panel || isImeComposing(e) || e.defaultPrevented) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close.current();
      }
      if (e.key !== "Tab") return;
      const items = visible();
      const first = items[0] ?? panel;
      const last = items.at(-1) ?? panel;
      if (!panel.contains(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      const top = dialogs.at(-1) === panel;
      dialogs.splice(dialogs.indexOf(panel), 1);
      if (top && origin instanceof HTMLElement && origin.isConnected) origin.focus({preventScroll:true});
    };
  }, [open]);
  return element;
}
