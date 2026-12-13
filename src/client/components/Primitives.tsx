/**
 * Self-contained SuperFish UI primitives (zero external DSH UI primitive package imports).
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";

export type Tone = "neutral" | "accent" | "ok" | "warn" | "danger";

const TONE_STYLES: Readonly<Record<Tone, { color: string; bg: string; border: string }>> = {
  neutral: { color: "var(--sf-ink-2)", bg: "var(--sf-bg)", border: "var(--sf-border)" },
  accent: { color: "var(--sf-accent)", bg: "var(--sf-accent-soft)", border: "var(--sf-accent-border)" },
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
        gap: 5,
        padding: "2px 8px",
        borderRadius: 999,
        fontSize: 11.5,
        fontWeight: 600,
        color: s.color,
        background: s.bg,
        border: `1px solid ${s.border}`,
        lineHeight: 1.4,
        whiteSpace: "nowrap",
      }}
    >
      {props.children}
    </span>
  );
}

export function StatusDot(props: { readonly tone: Tone }): ReactNode {
  const colorMap: Readonly<Record<Tone, string>> = {
    ok: "var(--sf-ok)",
    warn: "var(--sf-warn)",
    danger: "var(--sf-danger)",
    accent: "var(--sf-accent)",
    neutral: "var(--sf-ink-3)",
  };
  return (
    <span
      aria-hidden="true"
      style={{
        display: "inline-block",
        width: 7.5,
        height: 7.5,
        borderRadius: "50%",
        background: colorMap[props.tone],
        flexShrink: 0,
      }}
    />
  );
}

export function MetricCard(props: {
  readonly label: string;
  readonly value: string | number;
  readonly hint?: string;
  readonly tone?: Tone;
}): ReactNode {
  return (
    <div className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={{ fontSize: 12.5, color: "var(--sf-ink-2)", fontWeight: 500 }}>{props.label}</span>
        {props.tone && props.tone !== "neutral" && <StatusDot tone={props.tone} />}
      </div>
      <div
        className="sf-num"
        style={{
          fontSize: 26,
          fontWeight: 700,
          letterSpacing: "-0.025em",
          color: "var(--sf-ink)",
          lineHeight: 1.15,
        }}
      >
        {props.value}
      </div>
      {props.hint && (
        <div style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>{props.hint}</div>
      )}
    </div>
  );
}

export function SectionHeader(props: {
  readonly title: string;
  readonly subtitle?: string;
  readonly actions?: ReactNode;
}): ReactNode {
  return (
    <div
      style={{
        display: "flex",
        alignItems: "flex-end",
        justifyContent: "space-between",
        gap: 12,
        flexWrap: "wrap",
      }}
    >
      <div>
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: "-0.015em", color: "var(--sf-ink)" }}>
          {props.title}
        </h2>
        {props.subtitle && (
          <p style={{ margin: "3px 0 0", fontSize: 13, color: "var(--sf-ink-2)" }}>{props.subtitle}</p>
        )}
      </div>
      {props.actions && <div style={{ display: "flex", alignItems: "center", gap: 8 }}>{props.actions}</div>}
    </div>
  );
}

function errorBannerHeading(code: string): string {
  const upper = code.toUpperCase();
  if (
    upper === "NETWORK_UNREACHABLE"
    || upper === "TIMEOUT"
    || upper === "FETCH_ERROR"
    || upper === "HTTP_502"
    || upper === "HTTP_503"
    || upper === "HTTP_504"
    || upper === "RUNNER_UNAVAILABLE"
  ) {
    return "连接异常";
  }
  if (
    upper === "FORBIDDEN"
    || upper === "UNAUTHORIZED"
    || upper === "POLICY_DENIED"
    || upper === "HUMAN_GATE_REQUIRED"
    || upper === "OWNER_REQUIRED"
    || upper === "HTTP_401"
    || upper === "HTTP_403"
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
  const heading = errorBannerHeading(props.code);
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
        padding: "12px 16px",
        borderRadius: 10,
        background: "var(--sf-danger-soft)",
        border: "1px solid var(--sf-danger-border)",
        color: "var(--sf-danger)",
      }}
    >
      <div>
        <div style={{ fontWeight: 650, fontSize: 13 }} title={props.code}>{heading}</div>
        <div style={{ fontSize: 12.5, marginTop: 2 }}>{props.message}</div>
      </div>
      {props.onRetry && (
        <button type="button" className="sf-btn" onClick={props.onRetry}>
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
        padding: "8px 12px",
        borderRadius: 8,
        background: "var(--sf-ok-soft)",
        border: "1px solid var(--sf-ok-border)",
        color: "var(--sf-ok)",
        fontSize: 12.5,
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
        gap: 10,
      }}
    >
      <span>{props.message}</span>
      <button type="button" className="sf-btn" onClick={props.onDismiss}>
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
  const fillMap: Readonly<Record<Tone, string>> = {
    accent: "var(--sf-accent)",
    ok: "var(--sf-ok)",
    warn: "var(--sf-warn)",
    danger: "var(--sf-danger)",
    neutral: "var(--sf-ink-3)",
  };
  return (
    <div
      style={{
        height: props.height ?? 6,
        borderRadius: 999,
        background: "var(--sf-border)",
        overflow: "hidden",
      }}
    >
      <div
        style={{
          height: "100%",
          width: `${clamped}%`,
          borderRadius: 999,
          background: fillMap[props.tone ?? "accent"],
          transition: "width 240ms ease",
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
      <span style={{ display: "inline-flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <button
          type="button"
          className="sf-btn sf-btn-danger"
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
          className="sf-btn"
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
      className="sf-btn"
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
      // Clipboard API unavailable or blocked; fall back to caller notice
    }
    props.onFallback?.();
  };

  return (
    <button
      type="button"
      className={`sf-btn ${props.primary ? "sf-btn-primary" : ""}`}
      style={props.style}
      onClick={() => void handleCopy()}
    >
      {copied ? (props.copiedLabel ?? "已复制") : (props.label ?? "复制")}
    </button>
  );
}
