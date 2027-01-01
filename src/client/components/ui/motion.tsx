/**
 * Motion hooks + lightweight animation primitives (`src/client/components/ui/motion.tsx`).
 *
 * - `usePrefersReducedMotion()`: live `(prefers-reduced-motion: reduce)` state.
 * - `useFirstEnter<T>()`: sets `data-entered="true"` on the referenced element
 *   after the first animation frame (StrictMode-safe, plays once).
 * - `<SfPresence>`: enter/exit container. Exit listens for the target's
 *   `transitionend` (`opacity` / `transform`) and keeps a single cancellable
 *   fallback timer capped at 300ms; reopening cancels the pending finish so
 *   rapid toggles never unmount the content mid-flight.
 * - `<SfFocusCorners>`: four-corner focus frame + soft breathing halo that only
 *   animates `opacity` (no scale/shape deformation).
 */
import {
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
  type RefObject,
  type TransitionEvent as ReactTransitionEvent,
} from "react";
import { SF_MOTION } from "../../styles/motion.ts";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function reducedMotionQuery(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null;
  try {
    return window.matchMedia(REDUCED_MOTION_QUERY);
  } catch {
    return null;
  }
}

/** Live boolean for `prefers-reduced-motion: reduce` (false when unsupported / SSR). */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => reducedMotionQuery()?.matches ?? false);
  useEffect(() => {
    const mql = reducedMotionQuery();
    if (!mql) return;
    setReduced(mql.matches);
    const handleChange = (event: MediaQueryListEvent): void => {
      setReduced(event.matches);
    };
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", handleChange);
      return () => mql.removeEventListener("change", handleChange);
    }
    if (typeof mql.addListener === "function") {
      mql.addListener(handleChange);
      return () => mql.removeListener(handleChange);
    }
    return undefined;
  }, []);
  return reduced;
}

/**
 * Returns a ref for a `.sf-stagger-in` container. On the first animation frame
 * after mount the element receives `data-entered="true"`. Safe under
 * StrictMode's double effect invocation: the flag is only latched when the
 * scheduled frame actually runs, so a cancelled first frame is retried by the
 * remounted effect and the attribute is never set twice.
 */
export function useFirstEnter<T extends HTMLElement>(): RefObject<T | null> {
  const ref = useRef<T | null>(null);
  const enteredRef = useRef(false);
  useEffect(() => {
    const el = ref.current;
    if (!el || enteredRef.current) return;
    const win = typeof window !== "undefined" ? window : null;
    let frame = 0;
    if (win && typeof win.requestAnimationFrame === "function") {
      frame = win.requestAnimationFrame(() => {
        if (enteredRef.current) return;
        enteredRef.current = true;
        el.setAttribute("data-entered", "true");
      });
      return () => {
        if (typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(frame);
      };
    }
    frame = setTimeout(() => {
      if (enteredRef.current) return;
      enteredRef.current = true;
      el.setAttribute("data-entered", "true");
    }, 16) as unknown as number;
    return () => clearTimeout(frame as unknown as ReturnType<typeof setTimeout>);
  }, []);
  return ref;
}

export interface SfPresenceProps {
  readonly open: boolean;
  /** Expected exit duration in ms; the fallback timer is capped at 300ms. */
  readonly duration?: number;
  readonly className?: string;
  readonly children?: ReactNode;
}

/**
 * Lightweight enter/exit wrapper.
 * - `open` mounts children with `.sf-layer-in` (200ms ease-out entrance).
 * - Closing flips `data-state="closed"` and keeps children mounted until the
 *   target's own `transitionend` for `opacity` or `transform` fires, or until a
 *   single cancellable fallback timer (<= 300ms) elapses.
 * - Setting `open` back to true cancels any pending finish immediately.
 */
export function SfPresence(props: SfPresenceProps): ReactElement | null {
  const { open, duration = SF_MOTION.layerMs, className, children } = props;
  const [mounted, setMounted] = useState(open);
  const [leaving, setLeaving] = useState(!open);
  const mountedRef = useRef(open);
  const timerRef = useRef<number | null>(null);
  const finishRef = useRef<(() => void) | null>(null);
  const tokenRef = useRef(0);

  useEffect(() => {
    const token = ++tokenRef.current;
    const clearTimer = (): void => {
      if (timerRef.current !== null) {
        if (typeof window !== "undefined" && typeof window.clearTimeout === "function") {
          window.clearTimeout(timerRef.current);
        } else {
          clearTimeout(timerRef.current as unknown as ReturnType<typeof setTimeout>);
        }
        timerRef.current = null;
      }
    };
    clearTimer();
    finishRef.current = null;

    if (open) {
      if (!mountedRef.current) {
        mountedRef.current = true;
        setMounted(true);
      }
      setLeaving(false);
      return () => {
        clearTimer();
        finishRef.current = null;
      };
    }

    if (!mountedRef.current) return undefined;
    setLeaving(true);
    const finish = (): void => {
      if (tokenRef.current !== token) return;
      clearTimer();
      finishRef.current = null;
      mountedRef.current = false;
      setMounted(false);
    };
    finishRef.current = finish;
    const cap = Math.max(0, Math.min(duration, SF_MOTION.presenceCapMs));
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      timerRef.current = window.setTimeout(finish, cap);
    } else {
      timerRef.current = setTimeout(finish, cap) as unknown as number;
    }
    return () => {
      clearTimer();
      finishRef.current = null;
    };
  }, [open, duration]);

  const handleTransitionEnd = (event: ReactTransitionEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return;
    if (event.propertyName !== "opacity" && event.propertyName !== "transform") return;
    if (open) return;
    const finish = finishRef.current;
    finishRef.current = null;
    finish?.();
  };

  if (!mounted) return null;
  const classes = ["sf-ui-presence", "sf-layer-in", leaving ? "is-leaving" : "", className]
    .filter(Boolean)
    .join(" ");
  return (
    <div
      className={classes}
      data-state={leaving ? "closed" : "open"}
      onTransitionEnd={handleTransitionEnd}
    >
      {children}
    </div>
  );
}

export interface SfFocusCornersProps {
  readonly active?: boolean;
  readonly className?: string;
}

/** Four-corner focus frame with a soft breathing halo (CSS `.sf-focus-corners`). */
export function SfFocusCorners({ active = false, className }: SfFocusCornersProps): ReactElement {
  const classes = ["sf-focus-corners", active ? "is-active" : "", className].filter(Boolean).join(" ");
  return (
    <span className={classes} data-active={active ? "true" : undefined} aria-hidden="true">
      <span className="sf-focus-corner sf-focus-corner-tl" />
      <span className="sf-focus-corner sf-focus-corner-tr" />
      <span className="sf-focus-corner sf-focus-corner-bl" />
      <span className="sf-focus-corner sf-focus-corner-br" />
    </span>
  );
}
