/**
 * Shared short-lived plaintext primitive (`src/client/components/ProtectedValue.tsx`).
 *
 * Plaintext is written straight into an uncontrolled DOM node and is never stored in
 * React state, props, SWR or module scope. It is wiped on timeout, blur, outside
 * pointer/focus, visibility change, Keep-Alive deactivation, node detach and unmount.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefCallback,
  type RefObject,
} from "react";

export type ProtectedValuePhase = "hidden" | "loading" | "visible";

export interface ProtectedValueOptions {
  /** Auto-hide delay for a visible value. Defaults to 15 seconds. */
  readonly timeoutMs?: number;
  /** Keep-Alive gate: when false, pending reads abort and displayed plaintext is wiped. */
  readonly active?: boolean;
}

export interface ProtectedValueController {
  /** Attach to the plaintext element (an initially empty `<code>`). Detach clears its text. */
  readonly secretRef: RefCallback<HTMLElement>;
  /** Attach to the region that counts as inside for outside pointer/focus hiding. */
  readonly areaRef: RefObject<HTMLDivElement | null>;
  readonly phase: ProtectedValuePhase;
  /** Start a reveal; returns null while another reveal is already pending. */
  readonly begin: () => AbortController | null;
  /** Write plaintext straight into the uncontrolled node. Refuses while inactive or detached. */
  readonly show: (plaintext: string) => boolean;
  /** Abort a pending reveal, wipe plaintext and return to hidden. */
  readonly hide: () => void;
  /** Copy the currently visible plaintext from the DOM, then wipe it on success. */
  readonly copy: (onResult?: (copied: boolean) => void) => Promise<void>;
}

export function useProtectedValue(options: ProtectedValueOptions = {}): ProtectedValueController {
  const { timeoutMs = 15000, active = true } = options;
  const [phase, setPhase] = useState<ProtectedValuePhase>("hidden");
  const nodeRef = useRef<HTMLElement | null>(null);
  const areaRef = useRef<HTMLDivElement | null>(null);
  const pendingRef = useRef<AbortController | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  const secretRef = useCallback<RefCallback<HTMLElement>>((node) => {
    if (nodeRef.current && nodeRef.current !== node) nodeRef.current.textContent = "";
    nodeRef.current = node;
  }, []);

  const hide = useCallback(() => {
    pendingRef.current?.abort();
    pendingRef.current = null;
    if (nodeRef.current) nodeRef.current.textContent = "";
    setPhase("hidden");
  }, []);

  const begin = useCallback(() => {
    if (pendingRef.current) return null;
    const controller = new AbortController();
    pendingRef.current = controller;
    setPhase("loading");
    return controller;
  }, []);

  const show = useCallback((plaintext: string) => {
    const node = nodeRef.current;
    if (!activeRef.current || !plaintext || !node) return false;
    pendingRef.current = null;
    node.textContent = plaintext;
    setPhase("visible");
    return true;
  }, []);

  const copy = useCallback(async (onResult?: (copied: boolean) => void) => {
    const text = nodeRef.current?.textContent ?? "";
    if (!text) return;
    try {
      if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(text);
      hide();
      onResult?.(true);
    } catch {
      onResult?.(false);
    }
  }, [hide]);

  // Keep-Alive/visibility deactivation clears before the next paint.
  useLayoutEffect(() => {
    if (!active) hide();
  }, [active, hide]);

  useEffect(() => {
    if (phase === "hidden") return;
    const timer = phase === "visible" ? window.setTimeout(hide, timeoutMs) : undefined;
    const outside = (event: Event) => {
      if (!areaRef.current?.contains(event.target as Node)) hide();
    };
    document.addEventListener("visibilitychange", hide);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("blur", hide);
    window.addEventListener("pagehide", hide);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", hide);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("blur", hide);
      window.removeEventListener("pagehide", hide);
    };
  }, [phase, hide, timeoutMs]);

  useEffect(() => () => {
    pendingRef.current?.abort();
    pendingRef.current = null;
    if (nodeRef.current) nodeRef.current.textContent = "";
  }, []);

  return { secretRef, areaRef, phase, begin, show, hide, copy };
}
