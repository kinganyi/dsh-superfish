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
  const id = useId();
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);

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

  const handleMenuKeyDown = useCallback((e: KeyboardEvent): void => {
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
  }, []);

  useEffect(()=>{
    if (open) menuRef.current?.children[activeIdx]?.scrollIntoView({block:"nearest"});
  }, [open, activeIdx]);

  const closeMenu = useCallback(() => setOpen(false), []);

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
    recompute();
    const idx = optionsRef.current.findIndex((o) => o.value === props.value);
    setActiveIdx(idx >= 0 ? idx : 0);
    setOpen(true);
  }, [props.disabled, props.value, recompute]);

  const toggleOpen = useCallback(() => {
    if (props.disabled) return;
    if (open) {
      setOpen(false);
    } else {
      openMenu();
    }
  }, [open, openMenu, props.disabled]);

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
          {props.options.map((opt, idx) => {
            const isSelected = opt.value === props.value;
            const isActive = idx === activeIdx;
            return (
              <button
                key={opt.value}
                type="button"
                id={id+"-"+idx}
                role="option"
                aria-selected={isSelected}
                className="sf-select-option"
                data-selected={isSelected ? "true" : "false"}
                data-active={isActive ? "true" : "false"}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  props.onChange(opt.value);
                  triggerRef.current?.focus();
                  setOpen(false);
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
