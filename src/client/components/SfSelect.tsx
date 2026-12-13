/**
 * Custom Theme-Aware Dropdown (`<SfSelect>`).
 * Replaces browser native dropdown controls across the entire SuperFish Console
 * with a keyboard-accessible, Light/Dark synced, fixed-positioned popover menu
 * that never gets clipped inside `.sf-pane-scroll` containers.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";

export interface SfSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
}

interface MenuCoords {
  readonly left: number;
  readonly minWidth: number;
  readonly maxHeight: number;
  readonly top?: number;
  readonly bottom?: number;
}

function computeMenuCoords(el: HTMLElement): MenuCoords {
  const rect = el.getBoundingClientRect();
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const minWidth = Math.max(rect.width, 132);
  const left = Math.max(8, Math.min(rect.left, vw - minWidth - 8));
  const spaceBelow = vh - rect.bottom - 12;
  const spaceAbove = rect.top - 12;

  if (spaceBelow < 180 && spaceAbove > spaceBelow) {
    return {
      left,
      minWidth,
      bottom: vh - rect.top + 4,
      maxHeight: Math.min(260, Math.max(110, spaceAbove)),
    };
  }
  return {
    left,
    minWidth,
    top: rect.bottom + 4,
    maxHeight: Math.min(260, Math.max(110, spaceBelow)),
  };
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
  const [coords, setCoords] = useState<MenuCoords | null>(null);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Refs keep document listeners stable without churning on every parent re-render
  const optionsRef = useRef(props.options);
  optionsRef.current = props.options;
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const activeIdxRef = useRef(activeIdx);
  activeIdxRef.current = activeIdx;

  const selected = props.options.find((o) => o.value === props.value);

  const openMenu = useCallback(() => {
    if (props.disabled) return;
    if (triggerRef.current) {
      setCoords(computeMenuCoords(triggerRef.current));
    }
    const idx = optionsRef.current.findIndex((o) => o.value === props.value);
    setActiveIdx(idx >= 0 ? idx : 0);
    setOpen(true);
  }, [props.disabled, props.value]);

  const toggleOpen = useCallback(() => {
    if (props.disabled) return;
    if (open) {
      setOpen(false);
    } else {
      openMenu();
    }
  }, [open, openMenu, props.disabled]);

  useEffect(() => {
    if (!open) return;

    const updatePosition = (): void => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        setOpen(false);
        return;
      }
      setCoords(computeMenuCoords(trigger));
    };

    const onDocDown = (e: MouseEvent): void => {
      const target = e.target as Node | null;
      if (
        target
        && ((rootRef.current && rootRef.current.contains(target))
          || (menuRef.current && menuRef.current.contains(target)))
      ) {
        return;
      }
      setOpen(false);
    };

    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing || e.keyCode === 229) return;
      const opts = optionsRef.current;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === "Tab") {
        setOpen(false);
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((i) => Math.min(Math.max(opts.length - 1, 0), i + 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((i) => Math.max(0, i - 1));
      } else if (e.key === "Enter") {
        const cur = activeIdxRef.current;
        if (cur >= 0 && opts[cur]) {
          e.preventDefault();
          e.stopPropagation();
          onChangeRef.current(opts[cur]!.value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };

    const onScroll = (e: Event): void => {
      // Ignore scrolling inside the dropdown menu itself
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      updatePosition();
    };

    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  return (
    <div
      ref={rootRef}
      className="sf-select-wrap"
      style={{ position: "relative", display: "inline-block", ...props.style }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="sf-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={props.ariaLabel}
        disabled={props.disabled}
        onClick={toggleOpen}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            openMenu();
          }
        }}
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

      {open && coords && (
        <div
          ref={menuRef}
          role="listbox"
          className="sf-select-menu"
          style={{
            position: "fixed",
            left: coords.left,
            minWidth: coords.minWidth,
            maxHeight: coords.maxHeight,
            ...(coords.top !== undefined ? { top: coords.top } : {}),
            ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
          }}
        >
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
