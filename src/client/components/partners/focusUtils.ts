/**
 * Small keyboard helpers for inline gate panels and single-layer dialogs.
 */
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

export function collectFocusables(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return [...container.querySelectorAll<HTMLElement>(
    'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter(
    (el) =>
      el.getAttribute("aria-hidden") !== "true" &&
      el.tabIndex >= 0 &&
      !(el as HTMLButtonElement).disabled,
  );
}

type TrapTabEvent = {
  readonly key: string;
  readonly shiftKey: boolean;
  preventDefault(): void;
  readonly currentTarget?: EventTarget | null;
};

/** Keep Tab / Shift+Tab cycling inside the given container (never falls to BODY). */
export function trapTabKey(
  event: ReactKeyboardEvent<HTMLElement> | TrapTabEvent,
  container: HTMLElement | null,
): void {
  if (event.key !== "Tab") return;
  const focusables = collectFocusables(container);
  if (focusables.length === 0) return;
  const first = focusables[0]!;
  const last = focusables[focusables.length - 1]!;
  const doc =
    container?.ownerDocument ??
    ((event.currentTarget as unknown as { readonly ownerDocument?: Document } | null)?.ownerDocument ?? null);
  const active = doc && doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
  // Drive the full cycle explicitly (not only the first/last boundary): this
  // keeps keyboard order deterministic across webviews/jsdom and guarantees
  // every visible control, including footer actions, is reachable.
  event.preventDefault();
  const index = active ? focusables.indexOf(active) : -1;
  if (index < 0) {
    (event.shiftKey ? last : first).focus();
    return;
  }
  const nextIndex = (index + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length;
  focusables[nextIndex]!.focus();
}
