/**
 * Shared self-contained SVG icon primitives (`src/client/components/Icons.tsx`).
 * Pure inline SVG paths — zero decorative Unicode glyphs and zero external icon dependencies.
 */
import type { CSSProperties, ReactNode } from "react";

export function SuperfishBrandMark(props: { readonly size?: number }): ReactNode {
  const s = props.size ?? 18;
  return (
    <svg width={s} height={s} viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M1 16Q8 3 22 9L31 4l-3 11-9 3 5-5Q12 9 1 16Zm1 2q11-5 16-3l-6 6 17-5Q21 32 2 18Zm6 0a1.6 1.6 0 1 0 3.2 0 1.6 1.6 0 1 0-3.2 0Z"/>
    </svg>
  );
}

const paths = {
  home: "M3 10 12 3l9 7v10h-6v-6H9v6H3ZM5 8V4h3",
  history: "M3 12a9 9 0 1 0 2.2-5.9L3 8M3 3v5h5M12 7v5l3 2",
  book: "M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14",
  done: "M4 12l5 5L20 6",
  back: "M10 5l-7 7 7 7M3 12h18",
  compact: "M4 2h16M4 22h16M8 6l4 4 4-4M8 18l4-4 4 4",
  expand: "M4 2h16M4 22h16M8 10l4-4 4 4M8 14l4 4 4-4",
  "projects": "M4 6h16v14H4z M8 6V3h8v3 M8 11h8 M8 15h5",
  "memory": "M12 2 1.8 7 12 12 22.2 7Z M2 12l10 5 10-5 M2 17l10 5 10-5",
  "bots": "M12 2v4 M7 6h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4v-6a4 4 0 0 1 4-4 M8 12v2 M16 12v2 M1 12v2 M23 12v2",
  "evolution": "M12 2c0 6-4 10-10 10 6 0 10 4 10 10 0-6 4-10 10-10-6 0-10-4-10-10Z M18 3v4 M16 5h4",
  "settings": "M3 6h4m4 0h10M3 12h10m4 0h4M3 18h3m4 0h11M7 4v4h4V4ZM13 10v4h4v-4ZM6 16v4h4v-4Z",
  "search": "M17 10A7 7 0 1 1 3 10a7 7 0 1 1 14 0ZM15 15l6 6",
  "plus": "M5 12h14M12 5v14",
  "chat": "M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-7l-6 3v-3H4a2 2 0 0 1-2-2V8a4 4 0 0 1 4-4ZM7 9h9M7 13h6",
  "users": "M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 20a7 6 0 0 1 14 0 M17 5a3 3 0 0 1 0 6 M18 14q4 1 4 6",
  "pulse": "M2 12h5l3-9 5 18 3-9h4",
  "target": "M20 12a8 8 0 1 1-8-8 M15 12a3 3 0 1 1-3-3 M12 12l5-5 M17 7V4l3-2v3h3l-3 3Z",
  "branch": "M6 3v12 M6 15a3 3 0 1 1 0 6 3 3 0 1 1 0-6ZM18 3a3 3 0 1 1 0 6 3 3 0 1 1 0-6Z M18 9q0 7-10 8",
  "go": "M6 18 18 6M7 6h11v11",
  "reply": "M10 6l-6 6 6 6 M4 12h10q6 0 6 6",
  "send": "M3 3l19 9-19 9 3-9ZM6 12h15",
  "prefs": "M5 4h14v16H5z M9 8h6 M9 12h3",
  "executors": "M3 4h18v16H3z M7 9l3 3-3 3 M13 15h4",
  "storage": "M3 6a9 3 0 1 1 18 0 9 3 0 1 1-18 0Z M3 6v12a9 3 0 0 0 18 0V6M3 12a9 3 0 0 0 18 0",
  "security": "M12 2 3 6q0 12 9 16 9-4 9-16Z M8 12l3 3 5-6",
  "about": "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 8v.2 M11 11h1v5h1",
  "close": "M6 6l12 12M18 6 6 18",
  "refresh": "M4 10a8 8 0 0 1 15-2l2 3m0-6v6h-6 M20 14A8 8 0 0 1 5 16l-2-3m0 6v-6h6",
  "link": "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2",
  "folder": "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"
} as const;

export function Glyph({ name, size = 16 }: { name: keyof typeof paths; size?: number }): ReactNode {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true">
    <path d={paths[name]} />
  </svg>;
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
