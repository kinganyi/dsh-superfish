/**
 * SuperFish v2 Unified UI Primitives & Global Interaction Grammar.
 *
 * Crisp micro-chamfer precision radii (`2px`–`4px`), zero side drawers:
 *  - `SfGlassModal` (aliased as `SfGlassDrawer` for compatibility): Centered optical frosted-glass modal.
 *  - `SfInlineEdit`: Click-to-edit inline rename with IME guard, Enter commit, Esc cancel.
 *  - `SfConfirmAction`: Two-step destructive confirmation with 4s auto-revert countdown bar.
 *  - `ElectronicTrack4`: 4-segment optical progress gauge with 20% precision tick marks & live scan.
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { isImeComposing } from "../utils/keyboard.ts";
import { OverlayPortal } from "./OverlayHost.tsx";

export type Tone = "neutral" | "accent" | "ok" | "warn" | "danger";

const TONE_STYLES: Readonly<Record<Tone, { color: string; bg: string; border: string }>> = {
  neutral: { color: "var(--sf-ink-2)", bg: "var(--sf-surface-well)", border: "var(--sf-hairline)" },
  accent: { color: "var(--sf-zone-accent)", bg: "var(--sf-zone-soft)", border: "var(--sf-zone-line)" },
  ok: { color: "var(--sf-ok)", bg: "var(--sf-ok-soft)", border: "var(--sf-ok-border)" },
  warn: { color: "var(--sf-warn)", bg: "var(--sf-warn-soft)", border: "var(--sf-warn-border)" },
  danger: { color: "var(--sf-danger)", bg: "var(--sf-danger-soft)", border: "var(--sf-danger-border)" },
};

export function Badge(props: {
  readonly tone?: Tone;
  readonly children: ReactNode;
}): ReactNode {
  const s = TONE_STYLES[props.tone ?? "neutral"];
  return (
    <span
      className="sf-num"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        padding: "1px 6px",
        borderRadius: 2,
        fontSize: 16,
        fontWeight: 600,
        color: s.color,
        background: s.bg,
        border: `1px solid ${s.border}`,
        lineHeight: 1.48,
        whiteSpace: "nowrap",
      }}
    >
      {props.children}
    </span>
  );
}

export function StatusDot(props: { readonly tone: Tone }): ReactNode {
  const mapped = props.tone === "accent" ? "live" : props.tone === "neutral" ? undefined : props.tone;
  return <span className="sf-led" data-tone={mapped} aria-hidden="true" />;
}

export function CoordTag(props: {
  readonly children: string;
  readonly tone?: "neutral" | "accent";
  readonly title?: string;
}): ReactNode {
  return (
    <span className="sf-coord" data-tone={props.tone} title={props.title ?? props.children}>
      {props.children}
    </span>
  );
}

export function ElectronicTrack4(props: {
  readonly done: number;
  readonly active: number;
  readonly blocked: number;
  readonly total: number;
  readonly height?: number;
  readonly label?: string;
}): ReactNode {
  const pending = Math.max(0, props.total - props.done - props.active - props.blocked);
  return (
    <div
      className="sf-track-4"
      style={props.height ? { height: props.height } : undefined}
      role="progressbar"
      aria-label={props.label ?? "任务进度"}
      aria-valuemin={0}
      aria-valuemax={Math.max(1, props.total)}
      aria-valuenow={props.done}
    >
      {props.total > 0 && (
        <>
          {props.done > 0 && <div className="sf-track-seg" data-state="done" style={{ flexGrow: props.done }} />}
          {props.active > 0 && <div className="sf-track-seg" data-state="active" style={{ flexGrow: props.active }} />}
          {props.blocked > 0 && <div className="sf-track-seg" data-state="blocked" style={{ flexGrow: props.blocked }} />}
          {pending > 0 && <div className="sf-track-seg" data-state="pending" style={{ flexGrow: pending }} />}
        </>
      )}
    </div>
  );
}

/** Global unified inline rename/edit interaction (click -> glass input -> Enter commit / Esc cancel). */
export function SfInlineEdit(props: {
  readonly value: string;
  readonly onCommit: (next: string) => Promise<void> | void;
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly title?: string;
  readonly style?: CSSProperties;
}): ReactNode {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(props.value);

  useEffect(() => {
    setDraft(props.value);
  }, [props.value]);

  const commit = (): void => {
    const clean = draft.trim();
    setEditing(false);
    if (clean && clean !== props.value) {
      void props.onCommit(clean);
    } else {
      setDraft(props.value);
    }
  };

  if (!editing) {
    return (
      <button
        type="button"
        className="sf-inline-edit-btn"
        style={props.style}
        disabled={props.disabled}
        title={props.title ?? "点击行内编辑（Enter 保存 / Esc 取消）"}
        onClick={() => !props.disabled && setEditing(true)}
      >
        <span>{props.value}</span>
      </button>
    );
  }

  return (
    <input
      className="sf-input"
      value={draft}
      autoFocus
      placeholder={props.placeholder}
      style={{ padding: "3px 8px", fontWeight: 600, minWidth: 160, ...props.style }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return;
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          setDraft(props.value);
          setEditing(false);
        }
      }}
    />
  );
}

/** Global unified two-step destructive confirmation (4s auto-revert countdown bar). */
export function SfConfirmAction(props: {
  readonly label: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly busyLabel?: string;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly onConfirm: () => Promise<void> | void;
  readonly timeoutMs?: number;
  readonly buttonStyle?: CSSProperties;
}): ReactNode {
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const timer = window.setTimeout(() => setArmed(false), props.timeoutMs ?? 4000);
    return () => window.clearTimeout(timer);
  }, [armed, props.timeoutMs]);

  if (!armed) {
    return (
      <button
        type="button"
        className="sf-btn sf-btn-sm"
        style={props.buttonStyle}
        disabled={props.disabled || props.busy}
        onClick={() => setArmed(true)}
      >
        {props.label}
      </button>
    );
  }

  return (
    <span className="sf-confirm-wrap">
      <button
        type="button"
        className="sf-btn sf-btn-danger sf-btn-sm"
        style={props.buttonStyle}
        disabled={props.busy}
        onClick={() => {
          setArmed(false);
          void props.onConfirm();
        }}
      >
        {props.busy ? (props.busyLabel ?? "处理中…") : (props.confirmLabel ?? "确认执行")}
      </button>
      <button
        type="button"
        className="sf-btn sf-btn-ghost sf-btn-sm"
        disabled={props.busy}
        onClick={() => setArmed(false)}
      >
        {props.cancelLabel ?? "取消"}
      </button>
      <span className="sf-confirm-bar" aria-hidden="true" />
    </span>
  );
}

/** Global unified centered Optical Liquid Glass Modal (no side-sliding drawers). */
export function SfGlassModal(props: {
  readonly open: boolean;
  readonly title: string;
  readonly coord?: string;
  readonly subtitle?: string;
  readonly headerActions?: ReactNode;
  readonly onClose: () => void;
  readonly footer?: ReactNode;
  readonly width?: number;
  readonly children: ReactNode;
}): ReactNode {
  useEffect(() => {
    if (!props.open || typeof window === "undefined") return;
    const onKey = (e: KeyboardEvent): void => {
      if (isImeComposing(e)) return;
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [props.open, props.onClose]);

  if (!props.open) return null;

  return (
    /*
     * Portalled into `.sf-overlay-host` (a direct child of `.sf-root`, z-index 100):
     * rendered inside `.sf-main` the backdrop would live in that pane's `z-index: 1`
     * stacking context and could never dim the `z-index: 15` status rail.
     * `position: absolute; inset: 0` then covers the whole panel, status bar included.
     */
    <OverlayPortal>
      <div
        className="sf-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-label={props.title}
        onClick={(e) => {
          if (e.target === e.currentTarget) props.onClose();
        }}
      >
        <div
          className="sf-modal-panel"
          style={props.width ? { width: `min(${props.width}px, 94vw)` } : undefined}
        >
          <header className="sf-modal-head">
            <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                {props.coord && <CoordTag tone="accent">{props.coord}</CoordTag>}
                <strong style={{ fontSize: 18, fontWeight: 700, color: "var(--sf-ink)" }}>{props.title}</strong>
              </div>
              {props.subtitle && (
                <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>{props.subtitle}</span>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              {props.headerActions}
              <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm" onClick={props.onClose}>
                关闭 <span className="sf-mono" style={{ fontSize: 16, opacity: 0.7 }}>ESC</span>
              </button>
            </div>
          </header>
          <div className="sf-modal-body sf-pane-scroll">{props.children}</div>
          {props.footer && <footer className="sf-modal-foot">{props.footer}</footer>}
        </div>
      </div>
    </OverlayPortal>
  );
}

/** Compatibility alias — routes all drawer calls to the centered Optical Glass Modal. */
export const SfGlassDrawer = SfGlassModal;

export function MetricCard(props: {
  readonly label: string;
  readonly value: string | number;
  readonly hint?: string;
  readonly tone?: Tone;
}): ReactNode {
  return (
    <div className="sf-well" style={{ padding: "9px 11px", display: "flex", flexDirection: "column", gap: 3 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <span style={{ fontSize: 16, color: "var(--sf-ink-3)", fontWeight: 500 }}>{props.label}</span>
        {props.tone && props.tone !== "neutral" && <StatusDot tone={props.tone} />}
      </div>
      <div
        className="sf-mono"
        style={{
          fontSize: 26,
          fontWeight: 700,
          letterSpacing: "-0.02em",
          color: "var(--sf-ink)",
          lineHeight: 1.15,
        }}
      >
        {props.value}
      </div>
      {props.hint && <div style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>{props.hint}</div>}
    </div>
  );
}

export function SectionHeader(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly actions?: ReactNode;
}): ReactNode {
  return (
    <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
      <div>
        <h2 style={{ margin: 0, fontSize: 20, fontWeight: 700, letterSpacing: "-0.015em", color: "var(--sf-ink)" }}>
          {props.title}
        </h2>
        {props.subtitle && (
          <p style={{ margin: "2px 0 0", fontSize: 16, color: "var(--sf-ink-3)" }}>{props.subtitle}</p>
        )}
      </div>
      {props.actions && <div style={{ display: "flex", alignItems: "center", gap: 7 }}>{props.actions}</div>}
    </div>
  );
}

function errorBannerHeading(code: string): string {
  const upper = code.toUpperCase();
  if (
    upper === "NETWORK_UNREACHABLE" ||
    upper === "TIMEOUT" ||
    upper === "FETCH_ERROR" ||
    upper === "HTTP_502" ||
    upper === "HTTP_503" ||
    upper === "HTTP_504" ||
    upper === "RUNNER_UNAVAILABLE"
  ) {
    return "连接异常";
  }
  if (
    upper === "FORBIDDEN" ||
    upper === "UNAUTHORIZED" ||
    upper === "POLICY_DENIED" ||
    upper === "HUMAN_GATE_REQUIRED" ||
    upper === "OWNER_REQUIRED" ||
    upper === "HTTP_401" ||
    upper === "HTTP_403"
  ) {
    return "权限或审批未通过";
  }
  if (upper === "NOT_FOUND" || upper === "HTTP_404" || upper.endsWith("_NOT_FOUND")) {
    return "未找到目标对象";
  }
  return "操作未通过";
}

export function ErrorBanner(props: {
  readonly code: string;
  readonly message: string;
  readonly onRetry?: () => void;
}): ReactNode {
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
        padding: "8px 12px",
        borderRadius: 3,
        background: "var(--sf-danger-soft)",
        border: "1px solid var(--sf-danger-border)",
        color: "var(--sf-danger)",
      }}
    >
      <div>
        <div style={{ fontWeight: 600, fontSize: 16 }} title={props.code}>
          {errorBannerHeading(props.code)}
        </div>
        <div style={{ fontSize: 16, marginTop: 1 }}>{props.message}</div>
      </div>
      {props.onRetry && (
        <button type="button" className="sf-btn sf-btn-sm" onClick={props.onRetry}>
          重试
        </button>
      )}
    </div>
  );
}

export function NoticeBanner(props: {
  readonly message: string;
  readonly onDismiss: () => void;
  readonly dismissLabel?: string;
}): ReactNode {
  return (
    <div
      role="status"
      style={{
        padding: "7px 12px",
        borderRadius: 3,
        background: "var(--sf-ok-soft)",
        border: "1px solid var(--sf-ok-border)",
        color: "var(--sf-ok)",
        fontSize: 16,
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        gap: 10,
      }}
    >
      <span>{props.message}</span>
      <button type="button" className="sf-btn sf-btn-sm" onClick={props.onDismiss}>
        {props.dismissLabel ?? "关闭"}
      </button>
    </div>
  );
}

export function LinearProgressBar(props: {
  readonly percent: number;
  readonly height?: number;
  readonly minPercent?: number;
  readonly tone?: Tone;
}): ReactNode {
  const minPct = props.minPercent ?? 0;
  const clamped = Math.min(100, Math.max(minPct, Math.round(props.percent)));
  const bg =
    props.tone === "ok"
      ? "var(--sf-ok)"
      : props.tone === "warn"
        ? "var(--sf-warn)"
        : props.tone === "danger"
          ? "var(--sf-danger)"
          : "linear-gradient(90deg, var(--sf-zone-accent), var(--sf-zone-accent-2))";
  return (
    <div
      style={{
        width: "100%",
        height: props.height ?? 5,
        borderRadius: 2,
        background: "var(--sf-surface-well)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          width: `${clamped}%`,
          height: "100%",
          background: bg,
          borderRadius: 1,
          transition: "width var(--sf-dur-slow) var(--sf-ease)",
        }}
      />
    </div>
  );
}

export function InlineConfirmButton(props: {
  readonly label: string;
  readonly confirmLabel: string;
  readonly cancelLabel?: string;
  readonly busyLabel?: string;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly confirming?: boolean;
  readonly onConfirmingChange?: (next: boolean) => void;
  readonly onConfirm: () => Promise<void> | void;
  readonly buttonStyle?: CSSProperties;
}): ReactNode {
  const [localConfirming, setLocalConfirming] = useState(false);
  const controlled = props.confirming !== undefined;
  const isConfirming = controlled ? props.confirming : localConfirming;

  const setConfirming = (next: boolean): void => {
    if (!controlled) setLocalConfirming(next);
    props.onConfirmingChange?.(next);
  };

  if (isConfirming) {
    return (
      <span className="sf-confirm-wrap">
        <button
          type="button"
          className="sf-btn sf-btn-danger sf-btn-sm"
          style={props.buttonStyle}
          disabled={props.busy}
          onClick={() => {
            void Promise.resolve(props.onConfirm()).finally(() => {
              if (!controlled) setLocalConfirming(false);
            });
          }}
        >
          {props.busy ? (props.busyLabel ?? "处理中…") : props.confirmLabel}
        </button>
        <button
          type="button"
          className="sf-btn sf-btn-ghost sf-btn-sm"
          style={props.buttonStyle}
          disabled={props.busy}
          onClick={() => setConfirming(false)}
        >
          {props.cancelLabel ?? "取消"}
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      className="sf-btn sf-btn-sm"
      style={props.buttonStyle}
      disabled={props.disabled || props.busy}
      onClick={() => setConfirming(true)}
    >
      {props.label}
    </button>
  );
}

export function CopyButton(props: {
  readonly text: string;
  readonly label?: string;
  readonly copiedLabel?: string;
  readonly primary?: boolean;
  readonly style?: CSSProperties;
  readonly onFallback?: () => void;
}): ReactNode {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [props.text]);

  const handleCopy = async (): Promise<void> => {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(props.text);
        setCopied(true);
        return;
      }
    } catch {
      // Clipboard API unavailable
    }
    props.onFallback?.();
  };

  return (
    <button
      type="button"
      className={`sf-btn sf-btn-sm ${props.primary ? "sf-btn-primary" : ""}`}
      style={props.style}
      onClick={() => void handleCopy()}
    >
      {copied ? (props.copiedLabel ?? "已复制") : (props.label ?? "复制")}
    </button>
  );
}
