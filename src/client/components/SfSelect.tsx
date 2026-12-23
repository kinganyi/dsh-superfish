/**
 * Custom Theme-Aware Dropdown (`<SfSelect>`).
 * Replaces browser native dropdown controls across the entire SuperFish Console
 * with a keyboard-accessible, Light/Dark synced, fixed-positioned popover menu
 * that never gets clipped inside `.sf-pane-scroll` containers.
 */
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useFloatingPopover } from "../hooks/useFloatingPopover.ts";
import { isImeComposing } from "../utils/keyboard.ts";
import { CheckMarkIcon, ChevronDownIcon } from "./Icons.tsx";

export interface SfSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
  /** Shown with its reason but cannot be picked (skipped by keyboard navigation). */
  readonly disabled?: boolean;
}

export function SfSelect<T extends string = string>(props: {
  readonly value: T;
  readonly options: readonly SfSelectOption<T>[];
  readonly onChange: (value: T) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly style?: CSSProperties;
  readonly ariaLabel?: string;
  /** Optional in-menu keyword filter (matches label, hint and value). */
  readonly searchable?: boolean;
  readonly searchPlaceholder?: string;
}): ReactNode {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [query, setQuery] = useState("");

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  // Refs keep document listeners stable without churning on every parent re-render
  const optionsRef = useRef(props.options);
  optionsRef.current = props.options;
  const normalizedQuery = props.searchable ? query.trim().toLowerCase() : "";
  const visibleOptions = normalizedQuery
    ? props.options.filter((o) => `${o.label} ${o.hint ?? ""} ${o.value}`.toLowerCase().includes(normalizedQuery))
    : props.options;
  const visibleRef = useRef(visibleOptions);
  visibleRef.current = visibleOptions;
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const activeIdxRef = useRef(activeIdx);
  activeIdxRef.current = activeIdx;

  const selected = props.options.find((o) => o.value === props.value);

  const handleMenuKeyDown = useCallback((e: KeyboardEvent): void => {
    const opts = visibleRef.current;
    const step = (from: number, delta: number): number => {
      for (let i = from + delta; i >= 0 && i < opts.length; i += delta) {
        if (!opts[i]?.disabled) return i;
      }
      return from;
    };
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => step(i, 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => step(i, -1));
    } else if (e.key === "Enter") {
      const cur = activeIdxRef.current;
      if (cur >= 0 && opts[cur] && !opts[cur].disabled) {
        e.preventDefault();
        e.stopPropagation();
        onChangeRef.current(opts[cur]!.value);
        setOpen(false);
        triggerRef.current?.focus();
      }
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const el = menuRef.current?.querySelector(`[data-option-idx="${activeIdx}"]`);
    if (el && typeof (el as HTMLElement).scrollIntoView === "function") {
      (el as HTMLElement).scrollIntoView({ block: "nearest" });
    }
  }, [open, activeIdx]);

  // While searching, keep keyboard selection on the first selectable match.
  useEffect(() => {
    if (!open || !props.searchable) return;
    const first = visibleRef.current.findIndex((o) => !o.disabled);
    setActiveIdx(first);
  }, [open, props.searchable, query]);

  const closeMenu = useCallback(() => {
    setOpen(false);
    setQuery("");
  }, []);

  const { coords, recompute } = useFloatingPopover({
    open,
    onClose: closeMenu,
    rootRef,
    triggerRef,
    menuRef,
    minWidth: 176,
    clampWidthToViewport:true,
    flipThreshold: 180,
    minHeight: 110,
    maxHeight: 260,
    onKeyDown: handleMenuKeyDown,
  });

  const openMenu = useCallback(() => {
    if (props.disabled) return;
    setQuery("");
    recompute();
    const selectedIdx = optionsRef.current.findIndex((o) => o.value === props.value && !o.disabled);
    const firstEnabled = optionsRef.current.findIndex((o) => !o.disabled);
    setActiveIdx(selectedIdx >= 0 ? selectedIdx : firstEnabled);
    setOpen(true);
  }, [props.disabled, props.value, recompute]);

  useEffect(() => {
    if (open && props.searchable) searchRef.current?.focus();
  }, [open, props.searchable]);

  const toggleOpen = useCallback(() => {
    if (props.disabled) return;
    if (open) {
      closeMenu();
    } else {
      openMenu();
    }
  }, [open, openMenu, closeMenu, props.disabled]);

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
        aria-controls={open?id:undefined}
        aria-activedescendant={open && activeIdx>=0 ? id+"-"+activeIdx : undefined}
        aria-expanded={open}
        aria-label={props.ariaLabel}
        disabled={props.disabled}
        onClick={toggleOpen}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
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
        <ChevronDownIcon rotated={open} />
      </button>

      {open && coords && (
        <div
          ref={menuRef}
          id={id}
          role="listbox"
          className="sf-select-menu"
          style={{
            position: "fixed",
            left: coords.left,
            minWidth: coords.minWidth,
            maxWidth: Math.max(coords.minWidth,Math.min(420,window.innerWidth - coords.left - 10)),
            maxHeight: coords.maxHeight,
            ...(coords.top !== undefined ? { top: coords.top } : {}),
            ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
          }}
        >
          {props.searchable && (
            <div style={{ padding: "6px 6px 4px" }}>
              <input
                ref={searchRef}
                type="search"
                className="sf-input"
                aria-label={props.searchPlaceholder ?? "搜索选项"}
                placeholder={props.searchPlaceholder ?? "输入关键字搜索…"}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  e.stopPropagation();
                  const opts = visibleRef.current;
                  if (e.key === "Tab") {
                    setOpen(false);
                    setQuery("");
                  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    const from = activeIdxRef.current;
                    const delta = e.key === "ArrowDown" ? 1 : -1;
                    for (let i = from + delta; i >= 0 && i < opts.length; i += delta) {
                      if (!opts[i]?.disabled) { setActiveIdx(i); break; }
                    }
                  } else if (e.key === "Enter") {
                    const cur = activeIdxRef.current;
                    if (cur >= 0 && opts[cur] && !opts[cur].disabled) {
                      e.preventDefault();
                      onChangeRef.current(opts[cur]!.value);
                      setOpen(false);
                      setQuery("");
                      triggerRef.current?.focus();
                    }
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setOpen(false);
                    setQuery("");
                    triggerRef.current?.focus();
                  }
                }}
              />
            </div>
          )}
          {visibleOptions.length === 0 && (
            <div style={{ padding: "8px 10px", fontSize: 13, color: "var(--sf-ink-3)" }}>没有找到匹配的选项</div>
          )}
          {visibleOptions.map((opt, idx) => {
            const isSelected = opt.value === props.value;
            const isActive = idx === activeIdx;
            const isDisabled = opt.disabled === true;
            return (
              <button
                key={opt.value}
                type="button"
                id={id+"-"+idx}
                role="option"
                data-option-idx={idx}
                aria-selected={isSelected}
                disabled={isDisabled}
                aria-disabled={isDisabled || undefined}
                className="sf-select-option"
                data-selected={isSelected ? "true" : "false"}
                data-active={isActive ? "true" : "false"}
                data-disabled={isDisabled ? "true" : undefined}
                style={isDisabled ? { opacity: 0.55, cursor: "not-allowed" } : undefined}
                onMouseEnter={() => { if (!isDisabled) setActiveIdx(idx); }}
                onClick={() => {
                  if (isDisabled) return;
                  props.onChange(opt.value);
                  triggerRef.current?.focus();
                  setOpen(false);
                  setQuery("");
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 1, minWidth: 0 }}>
                  <span style={{ fontWeight: isSelected ? 600 : 450, whiteSpace: "normal" }}>{opt.label}</span>
                  {opt.hint && (
                    <span style={{ fontSize: 13, color: "var(--sf-ink-3)", whiteSpace: "normal" }}>{opt.hint}</span>
                  )}
                </div>
                {isSelected && <CheckMarkIcon />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
