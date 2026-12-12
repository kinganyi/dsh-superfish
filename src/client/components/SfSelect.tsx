/**
 * Custom Theme-Aware Dropdown (`<SfSelect>`).
 * Replaces ugly OS/browser native `<select>` elements across the entire SuperFish Console
 * with a clean, keyboard-accessible, Light/Dark synced popover menu.
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

export interface SfSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
}

export function SfSelect<T extends string = string>(props: {
  readonly value: T;
  readonly options: readonly SfSelectOption<T>[];
  readonly onChange: (value: T) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly style?: CSSProperties;
  readonly ariaLabel?: string;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const selected = props.options.find((o) => o.value === props.value);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        setOpen(false);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((i) => Math.min(props.options.length - 1, i + 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((i) => Math.max(0, i - 1));
      } else if (e.key === "Enter" && activeIdx >= 0 && props.options[activeIdx]) {
        e.preventDefault();
        props.onChange(props.options[activeIdx]!.value);
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [activeIdx, open, props]);

  const toggleOpen = (): void => {
    if (props.disabled) return;
    setOpen((prev) => {
      const next = !prev;
      if (next) {
        const idx = props.options.findIndex((o) => o.value === props.value);
        setActiveIdx(idx >= 0 ? idx : 0);
      }
      return next;
    });
  };

  return (
    <div
      ref={rootRef}
      className="sf-select-wrap"
      style={{ position: "relative", display: "inline-block", ...props.style }}
    >
      <button
        type="button"
        className="sf-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={props.ariaLabel}
        disabled={props.disabled}
        onClick={toggleOpen}
        style={{ width: "100%" }}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {selected ? selected.label : (props.placeholder ?? "请选择…")}
        </span>
        <svg
          width={14}
          height={14}
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
          style={{
            flexShrink: 0,
            color: "var(--sf-ink-3)",
            transform: open ? "rotate(180deg)" : "none",
            transition: "transform 140ms ease",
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
      </button>

      {open && (
        <div role="listbox" className="sf-select-menu">
          {props.options.map((opt, idx) => {
            const isSelected = opt.value === props.value;
            const isActive = idx === activeIdx;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className="sf-select-option"
                data-selected={isSelected ? "true" : "false"}
                data-active={isActive ? "true" : "false"}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  props.onChange(opt.value);
                  setOpen(false);
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 1, minWidth: 0 }}>
                  <span style={{ fontWeight: isSelected ? 600 : 450, whiteSpace: "nowrap" }}>{opt.label}</span>
                  {opt.hint && (
                    <span style={{ fontSize: 11, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>{opt.hint}</span>
                  )}
                </div>
                {isSelected && (
                  <svg width={14} height={14} viewBox="0 0 20 20" fill="none" aria-hidden="true" style={{ flexShrink: 0, color: "var(--sf-accent)" }}>
                    <path d="M4.5 10.5L8.2 14.2L15.5 6.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
