/**
 * Shell-level Ctrl/Cmd+K shortcut hook (`useGlobalSearchHotkey`).
 *
 * Registers exactly one `window` keydown listener while enabled and removes it when
 * disabled or unmounted. Only Ctrl/Cmd+K is intercepted: plain single letters (even when
 * an input is focused) and every other chord are left to the host page untouched.
 */
import { useEffect, useRef } from "react";

export function useGlobalSearchHotkey(onOpen: () => void, enabled?: boolean): void {
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const active = enabled !== false;

  useEffect(() => {
    if (!active || typeof window === "undefined") return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey)) return;
      if (typeof event.key !== "string" || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      onOpenRef.current();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [active]);
}
