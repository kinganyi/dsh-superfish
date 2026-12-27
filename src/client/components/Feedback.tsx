import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Glyph } from "./Icons.tsx";
import { feedback } from "../styles/feedback.ts";

const Target = createContext<HTMLElement | null>(null);
const Visible = createContext(true);

/** A modal owns its own layer so its actions stay in the dialog's tab order. */
export function FeedbackLayer({ children }: { children: ReactNode }): ReactNode {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  return (
    <Target.Provider value={host}>
      <style>{feedback}</style>
      {children}
      <div className="sf-feedback-stack" ref={setHost} />
    </Target.Provider>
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

/** Each workspace owns its latest outcome. A new successful action supersedes
 * its error, while clearing a loading error never erases a pending notice. */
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
    if (!active && notice) show(null);
  }, [active, notice]);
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
}

export function Feedback(props: FeedbackProps): ReactNode {
  return <FeedbackCard key={props.tone + props.code + props.message} {...props} />;
}

function FeedbackCard({ message, tone, heading, code, onDismiss, dismissLabel = "关闭提示", children, persistent }: FeedbackProps): ReactNode {
  const host = useContext(Target);
  const active = useContext(Visible);
  const [closed, setClosed] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const close = useRef(onDismiss);
  close.current = onDismiss;
  const origin = useRef<HTMLElement | null>(null);
  const timed = tone === "ok" && !persistent && !children;
  const visible = active && !closed && !!host;
  useEffect(() => {
    if (!visible || !timed || hovered || focused) return;
    let timer: number;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(() => {
        setClosed(true);
        close.current?.();
      }, Math.min(12000, Math.max(4200, message.length * 120)));
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [visible, timed, message, hovered, focused]);

  if (!visible || !host) return null;
  function dismiss() {
    setClosed(true);
    onDismiss?.();
    if (origin.current?.isConnected) origin.current.focus({ preventScroll: true });
  }
  return createPortal(
    <div className="sf-feedback" data-tone={tone}
      onClick={e => e.stopPropagation()}
      onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}
      onFocus={e => {
        if (e.relatedTarget instanceof HTMLElement && !e.currentTarget.contains(e.relatedTarget)) origin.current = e.relatedTarget;
        setFocused(true);
      }}
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false); }}
      onKeyDown={e => {
        if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        dismiss();
      }}>
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9.3" />
        <path d={tone === "ok" ? "m7.8 12.3 2.8 2.8 5.8-6.1" : "M12 7.4v5.5M12 16.6v.1"} />
      </svg>
      <div className="sf-feedback-body">
        <div role={tone === "ok" ? "status" : "alert"} aria-atomic="true">
          {heading && <strong title={code}>{heading}</strong>}
          {message}
        </div>
        {children && <div className="sf-feedback-actions">{children}</div>}
      </div>
      <button className="sf-feedback-close" type="button" aria-label={dismissLabel} title={dismissLabel} onClick={dismiss}>
        <Glyph name="close" size={16}/>
      </button>
    </div>, host
  );
}
