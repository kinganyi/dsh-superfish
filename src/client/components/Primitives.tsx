/**
 * Self-contained SuperFish UI primitives (zero `@deepseek-ai/dsh-client-ui-primitives` imports).
 */
import type { ReactNode } from "react";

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

export function StatusDot(props: { readonly tone: "ok" | "warn" | "danger" | "neutral" }): ReactNode {
  const colorMap = {
    ok: "var(--sf-ok)",
    warn: "var(--sf-warn)",
    danger: "var(--sf-danger)",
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
        {props.tone && props.tone !== "neutral" && <StatusDot tone={props.tone === "accent" ? "neutral" : props.tone} />}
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
        gap: 12,
        padding: "12px 16px",
        borderRadius: 10,
        background: "var(--sf-danger-soft)",
        border: "1px solid var(--sf-danger-border)",
        color: "var(--sf-danger)",
      }}
    >
      <div>
        <div style={{ fontWeight: 650, fontSize: 13 }}>连接异常（{props.code}）</div>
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
