import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Glyph } from "./Icons.tsx";
import { feedback } from "../styles/feedback.ts";

interface FeedbackLayerValue {
  readonly host: HTMLElement | null;
  readonly register: () => () => void;
}

const Layer = createContext<FeedbackLayerValue | null>(null);
const Visible = createContext(true);

/**
 * A workspace or dialog owns its own floating feedback layer. The stack node is
 * mounted lazily only while at least one Feedback is registered, so an unused
 * dialog/workspace carries no leftover `.sf-feedback-stack` DOM. The public
 * interface stays `<FeedbackLayer>{children}</FeedbackLayer>` (backwards compatible).
 */
export function FeedbackLayer({ children }: { children: ReactNode }): ReactNode {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [count, setCount] = useState(0);
  const register = useCallback(() => {
    setCount((value) => value + 1);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      setCount((value) => Math.max(0, value - 1));
    };
  }, []);
  const value = useMemo<FeedbackLayerValue>(() => ({ host, register }), [host, register]);
  return (
    <Layer.Provider value={value}>
      <style>{feedback}</style>
      {children}
      {count > 0 ? <div className="sf-feedback-stack" ref={setHost} /> : null}
    </Layer.Provider>
  );
}

/** Portals bypass display:none. Keep inactive workspaces mounted, but silent. */
export function WorkspaceView({ active, children }: { active: boolean; children: ReactNode }): ReactNode {
  return (
    <Visible.Provider value={active}>
      <div className="sf-view" style={{ display: active ? "block" : "none" }}>{children}</div>
    </Visible.Provider>
  );
}

interface Notice {
  readonly id: number;
  readonly message: string;
}

interface Failure {
  readonly code: string;
  readonly message: string;
}

/**
 * Each workspace owns its latest outcome. A new successful action supersedes
 * its error, while clearing a loading error never erases a pending notice.
 * Deactivating the workspace (switching project/session/tab) clears both so an
 * old notice or error never resurfaces when the workspace becomes active again.
 */
export function useFeedback() {
  const [notice, show] = useState<Notice | null>(null);
  const [error, fail] = useState<Failure | null>(null);
  const serial = useRef(0);
  const active = useContext(Visible);
  const setNotice = useCallback((message: string | null) => {
    if (message) fail(null);
    show(message ? { id: ++serial.current, message } : null);
  }, []);
  const setError = useCallback((next: Failure | null) => {
    if (next) show(null);
    fail(next);
  }, []);
  useEffect(() => {
    if (!active) {
      show(null);
      fail(null);
    }
  }, [active]);
  return { notice, setNotice, error, setError };
}

interface FeedbackProps {
  readonly message: string;
  readonly tone: "ok" | "warn" | "danger";
  readonly heading?: string;
  readonly code?: string;
  readonly onDismiss?: () => void;
  readonly dismissLabel?: string;
  readonly children?: ReactNode;
  readonly persistent?: boolean;
  /** Optional identity (e.g. notice.id): repeating the same message re-arms a fresh timer. */
  readonly id?: string | number;
  /** Extra class(es) appended to the outer `.sf-feedback` card (omitted by default). */
  readonly className?: string;
  /** Put status/alert on the outer card and omit the inner role; defaults keep the legacy inner-role DOM. */
  readonly roleOnCard?: boolean;
}

export function Feedback(props: FeedbackProps): ReactNode {
  const identity =
    props.id !== undefined
      ? `${props.tone}:${String(props.id)}`
      : `${props.tone}:${props.code ?? ""}:${props.message}`;
  return <FeedbackCard key={identity} {...props} />;
}

function FeedbackCard({
  message,
  tone,
  heading,
  code,
  onDismiss,
  dismissLabel = "关闭提示",
  children,
  persistent,
  className,
  roleOnCard,
}: FeedbackProps): ReactNode {
  const layer = useContext(Layer);
  const active = useContext(Visible);
  const [closed, setClosed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pageVisible, setPageVisible] = useState(() => (typeof document === "undefined" ? true : !document.hidden));
  const close = useRef(onDismiss);
  close.current = onDismiss;
  const origin = useRef<HTMLElement | null>(null);
  const timed = tone === "ok" && !persistent && !children;
  const host = layer?.host ?? null;
  const register = layer?.register;
  const visible = active && !closed && !!host;

  // Register while the card can actually be shown; closing or deactivation
  // unregisters and removes the local stack node (no DOM residue).
  useEffect(() => {
    if (!register || !active || closed) return;
    return register();
  }, [register, active, closed]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = (): void => setPageVisible(!document.hidden);
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  const duration = useMemo(
    () => Math.min(12000, Math.max(4200, Array.from(message).length * 120)),
    [message],
  );
  const remaining = useRef(duration);
  useEffect(() => {
    remaining.current = duration;
  }, [duration, timed]);

  // Auto-dismiss only visible, non-persistent success cards without action
  // children. Hover, keyboard focus and a hidden page pause the remaining time
  // (rather than restarting it); cleanup clears the timer on every pause/unmount.
  useEffect(() => {
    if (!visible || !timed || hovered || focused || !pageVisible) return;
    const startedAt = Date.now();
    const timer = window.setTimeout(() => {
      remaining.current = 0;
      setClosed(true);
      close.current?.();
    }, Math.max(0, remaining.current));
    return () => {
      window.clearTimeout(timer);
      const elapsed = Date.now() - startedAt;
      remaining.current = Math.max(0, remaining.current - elapsed);
    };
  }, [visible, timed, hovered, focused, pageVisible, message]);

  if (!visible || !host) return null;
  function dismiss() {
    setClosed(true);
    onDismiss?.();
    if (origin.current?.isConnected) origin.current.focus({ preventScroll: true });
  }
  return createPortal(
    <div
      className={className ? `sf-feedback ${className}` : "sf-feedback"}
      role={roleOnCard ? (tone === "ok" ? "status" : "alert") : undefined}
      data-tone={tone}
      onClick={(e) => e.stopPropagation()}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onFocus={(e) => {
        if (e.relatedTarget instanceof HTMLElement && !e.currentTarget.contains(e.relatedTarget)) origin.current = e.relatedTarget;
        setFocused(true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      }}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        dismiss();
      }}
    >
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9.3" />
        <path d={tone === "ok" ? "m7.8 12.3 2.8 2.8 5.8-6.1" : "M12 7.4v5.5M12 16.6v.1"} />
      </svg>
      <div className="sf-feedback-body">
        <div role={roleOnCard ? undefined : tone === "ok" ? "status" : "alert"} aria-atomic="true">
          {heading && <strong title={code}>{heading}</strong>}
          {message}
        </div>
        {children && <div className="sf-feedback-actions">{children}</div>}
      </div>
      <button className="sf-feedback-close" type="button" aria-label={dismissLabel} title={dismissLabel} onClick={dismiss}>
        <Glyph name="close" size={16} />
      </button>
    </div>,
    host,
  );
}
