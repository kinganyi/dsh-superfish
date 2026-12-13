/**
 * Shared self-contained SVG icon primitives (`src/client/components/Icons.tsx`).
 * Pure inline SVG paths — zero decorative Unicode glyphs and zero external icon dependencies.
 */
import type { CSSProperties, ReactNode } from "react";

export function SuperfishBrandMark(props: { readonly size?: number }): ReactNode {
  const s = props.size ?? 18;
  return (
    <svg width={s} height={s} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M3.5 12C5.8 7.5 10.2 5.5 15 6.3C17.4 6.7 19.6 8.2 21 10.1L18.6 12L21 13.9C19.6 15.8 17.4 17.3 15 17.7C10.2 18.5 5.8 16.5 3.5 12Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <circle cx="9.2" cy="11.2" r="1.35" fill="currentColor" />
    </svg>
  );
}

export function ChevronDownIcon(props: {
  readonly size?: number;
  readonly rotated?: boolean;
  readonly style?: CSSProperties;
}): ReactNode {
  const size = props.size ?? 14;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      style={{
        flexShrink: 0,
        color: "var(--sf-ink-3)",
        transform: props.rotated ? "rotate(180deg)" : "none",
        transition: "transform 140ms ease",
        ...props.style,
      }}
    >
      <path
        d="M5.5 7.75L10 12.25L14.5 7.75"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function ChevronRightIcon(props: {
  readonly size?: number;
  readonly rotated?: boolean;
  readonly style?: CSSProperties;
}): ReactNode {
  const size = props.size ?? 12;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{
        flexShrink: 0,
        color: "var(--sf-ink-3)",
        transform: props.rotated ? "rotate(90deg)" : "none",
        transition: "transform 110ms ease",
        ...props.style,
      }}
    >
      <path
        d="M6 3.5L10.5 8L6 12.5"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function CheckMarkIcon(props: {
  readonly size?: number;
  readonly style?: CSSProperties;
}): ReactNode {
  const size = props.size ?? 14;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0, color: "var(--sf-accent)", ...props.style }}
    >
      <path
        d="M4.5 10.5L8.2 14.2L15.5 6.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function FolderIcon(props: {
  readonly size?: number;
  readonly style?: CSSProperties;
}): ReactNode {
  const size = props.size ?? 14;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0, color: "var(--sf-accent)", ...props.style }}
    >
      <path
        d="M2.5 5.5A1.5 1.5 0 0 1 4 4h3.4l1.8 2H16a1.5 1.5 0 0 1 1.5 1.5v7A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5v-9Z"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  );
}
