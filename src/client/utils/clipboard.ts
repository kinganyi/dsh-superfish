/**
 * Clipboard helper (`src/client/utils/clipboard.ts`).
 *
 * One exception-safe entry point for copying text:
 *  - prefers the async Clipboard API (`navigator.clipboard.writeText`),
 *  - optionally falls back to a hidden textarea + `document.execCommand("copy")` for hosts
 *    where the async API is missing or rejects,
 *  - never throws and never reports success unless one of the two mechanisms really succeeded.
 *
 * UI state (labels, timers, request ids) stays with the caller.
 */

export interface CopyTextOptions {
  /** Enable the legacy `document.execCommand("copy")` fallback. */
  readonly fallback?: "execCommand";
}

function copyWithExecCommand(text: string): boolean {
  if (typeof document === "undefined" || typeof document.createElement !== "function") return false;
  const doc = document;
  const body = doc.body;
  if (!body || typeof body.appendChild !== "function") return false;
  const previousFocus = doc.activeElement;
  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = doc.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.setAttribute("aria-hidden", "true");
    textarea.setAttribute("tabindex", "-1");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    body.appendChild(textarea);
    if (typeof textarea.focus === "function") textarea.focus({ preventScroll: true });
    if (typeof textarea.select === "function") textarea.select();
    if (typeof textarea.setSelectionRange === "function") textarea.setSelectionRange(0, text.length);
    if (typeof doc.execCommand !== "function") return false;
    return doc.execCommand("copy") === true;
  } catch {
    return false;
  } finally {
    try {
      if (textarea && textarea.parentNode) textarea.parentNode.removeChild(textarea);
    } catch {
      // Cleanup must never turn a copy attempt into an exception.
    }
    try {
      if (
        previousFocus
        && previousFocus !== body
        && typeof (previousFocus as HTMLElement).focus === "function"
        && previousFocus.isConnected
      ) {
        (previousFocus as HTMLElement).focus({ preventScroll: true });
      }
    } catch {
      // Focus restoration is best-effort.
    }
  }
}

/**
 * Copy `text` to the system clipboard. Resolves `true` only when the Clipboard API or the
 * requested legacy fallback reported success; all errors resolve `false` instead of throwing.
 */
export async function copyText(text: string, options: CopyTextOptions = {}): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied / insecure context / host policy: try the optional legacy fallback.
  }
  if (options.fallback === "execCommand") return copyWithExecCommand(text);
  return false;
}
