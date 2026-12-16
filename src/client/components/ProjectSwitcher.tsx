/**
 * ProjectSwitcher — searchable project menu (`src/client/components/ProjectSwitcher.tsx`).
 *
 * - Tall scrollable menu (~360–420px target, auto shrinks/flips when viewport space is tight).
 * - Search box filters by project name / hint; empty state when nothing matches.
 * - Keyboard: ArrowUp / ArrowDown / Enter / Esc / Tab; IME composition safe.
 * - Fixed footer action 「＋新建项目」 (closes the menu, then opens the create drawer).
 * - Closes on outside click; narrow/compact layouts never overflow the viewport.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useFloatingPopover } from "../hooks/useFloatingPopover.ts";
import { CheckMarkIcon, ChevronDownIcon } from "./Icons.tsx";

export interface ProjectSwitcherOption {
  readonly value: string;
  readonly label: string;
  readonly hint?: string;
}

export function filterProjectOptions<T extends ProjectSwitcherOption>(
  options: readonly T[],
  query: string,
): readonly T[] {
  const q = query.trim().toLowerCase();
  if (!q) return options;
  return options.filter(
    (o) =>
      o.label.toLowerCase().includes(q) ||
      (o.hint ?? "").toLowerCase().includes(q),
  );
}

const projectSwitcherCss = `
.sf-psw-wrap { position:relative; display:inline-block; max-width:100%; min-width:0; }
.sf-psw-trigger { min-width:0; max-width:100%; }
.sf-psw-trigger > span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sf-project .sf-title .sf-psw-trigger { display:inline-flex; align-items:center; gap:9px; max-width:100%; }
.sf-psw-menu { display:flex; flex-direction:column; overflow:hidden; padding:0; }
.sf-psw-search { flex:none; padding:8px; border-bottom:1px solid var(--sf-hairline); }
.sf-psw-search input { width:100%; box-sizing:border-box; }
.sf-psw-list { flex:1 1 auto; min-height:0; overflow:auto; padding:5px; overscroll-behavior:contain; }
.sf-psw-option { align-items:flex-start; }
.sf-psw-option .sf-psw-main { display:flex; flex-direction:column; align-items:flex-start; gap:1px; min-width:0; }
.sf-psw-option .sf-psw-label { white-space:normal; word-break:break-word; }
.sf-psw-option .sf-psw-hint { font-size:12px; color:var(--sf-ink-3); white-space:normal; }
.sf-psw-empty { padding:18px 10px; text-align:center; font-size:13px; color:var(--sf-ink-3); }
.sf-psw-footer { flex:none; padding:6px; border-top:1px solid var(--sf-hairline); background:var(--sf-surface); }
.sf-psw-create { width:100%; justify-content:flex-start; color:var(--sf-zone-accent); font-weight:600; }
@media (max-width:560px) {
  .sf-psw-trigger { max-width:100%; }
  .sf-psw-menu { font-size:13px; }
}
`;

export function ProjectSwitcher(props: {
  readonly value: string;
  readonly options: readonly ProjectSwitcherOption[];
  readonly onChange: (value: string) => void;
  readonly onCreate: () => void;
  readonly placeholder?: string;
  readonly ariaLabel?: string;
  readonly disabled?: boolean;
  readonly style?: CSSProperties;
  readonly menuMaxHeight?: number;
  readonly menuMinHeight?: number;
}): ReactNode {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const optionsRef = useRef(props.options);
  optionsRef.current = props.options;
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const onCreateRef = useRef(props.onCreate);
  onCreateRef.current = props.onCreate;
  const queryRef = useRef(query);
  queryRef.current = query;

  const filtered = useMemo(() => filterProjectOptions(props.options, query), [props.options, query]);
  const filteredRef = useRef(filtered);
  filteredRef.current = filtered;
  const activeIdxRef = useRef(activeIdx);
  activeIdxRef.current = activeIdx;

  const selected = props.options.find((o) => o.value === props.value);

  const closeMenu = useCallback(() => {
    setOpen(false);
    setQuery("");
  }, []);

  const pick = useCallback((value: string) => {
    onChangeRef.current(value);
    setOpen(false);
    setQuery("");
    triggerRef.current?.focus();
  }, []);

  const handleKeyDown = useCallback((e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setQuery("");
      triggerRef.current?.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
      setQuery("");
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      const len = filteredRef.current.length;
      if (len > 0) setActiveIdx((i) => Math.min(len - 1, i < 0 ? 0 : i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      const cur = activeIdxRef.current;
      const opt = filteredRef.current[cur];
      if (opt) {
        e.preventDefault();
        e.stopPropagation();
        pick(opt.value);
      }
    }
  }, [pick]);

  const { coords, recompute } = useFloatingPopover({
    open,
    onClose: closeMenu,
    rootRef,
    triggerRef,
    menuRef,
    minWidth: 220,
    clampWidthToViewport: true,
    flipThreshold: 240,
    minHeight: props.menuMinHeight ?? 220,
    maxHeight: props.menuMaxHeight ?? 420,
    onKeyDown: handleKeyDown,
  });

  const openMenu = useCallback(() => {
    if (props.disabled) return;
    recompute();
    setQuery("");
    const idx = optionsRef.current.findIndex((o) => o.value === props.value);
    setActiveIdx(idx >= 0 ? idx : 0);
    setOpen(true);
  }, [props.disabled, props.value, recompute]);

  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  // Reset active highlight when the query changes (keep it on the selected row when possible).
  useEffect(() => {
    if (!open) return;
    const idx = filtered.findIndex((o) => o.value === props.value);
    setActiveIdx(idx >= 0 ? idx : filtered.length > 0 ? 0 : -1);
  }, [query, open, filtered, props.value]);

  useEffect(() => {
    if (!open) return;
    const el = optionRefs.current[activeIdx];
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [open, activeIdx, query]);

  const menuWidth = (() => {
    if (!coords || typeof window === "undefined") return 300;
    const maxW = Math.max(160, window.innerWidth - coords.left - 8);
    return Math.min(Math.max(coords.width, 300), 460, maxW);
  })();

  return (
    <div ref={rootRef} className="sf-psw-wrap" style={props.style}>
      <style>{projectSwitcherCss}</style>
      <button
        ref={triggerRef}
        type="button"
        className="sf-select-trigger sf-psw-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${id}-menu` : undefined}
        aria-label={props.ariaLabel ?? "切换项目"}
        disabled={props.disabled}
        onClick={() => {
          if (open) closeMenu();
          else openMenu();
        }}
        onKeyDown={(e) => {
          if (props.disabled) return;
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            openMenu();
          }
        }}
      >
        <span>{selected ? selected.label : (props.placeholder ?? "选择项目")}</span>
        <ChevronDownIcon rotated={open} />
      </button>

      {open && coords && (
        <div
          ref={menuRef}
          id={`${id}-menu`}
          className="sf-select-menu sf-psw-menu"
          style={{
            position: "fixed",
            left: coords.left,
            width: menuWidth,
            minWidth: Math.min(menuWidth, 220),
            maxWidth: "calc(100vw - 16px)",
            maxHeight: coords.maxHeight,
            ...(coords.top !== undefined ? { top: coords.top } : {}),
            ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
          }}
        >
          <div className="sf-psw-search">
            <input
              ref={inputRef}
              type="search"
              className="sf-input"
              role="combobox"
              aria-expanded={open}
              aria-controls={`${id}-list`}
              aria-autocomplete="list"
              aria-activedescendant={
                open && activeIdx >= 0 && activeIdx < filtered.length ? `${id}-opt-${activeIdx}` : undefined
              }
              aria-label="搜索项目"
              autoComplete="off"
              placeholder="搜索项目名称或提示…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={() => {
                /* keyboard handled by the shared capture-phase popover listener (IME-safe) */
              }}
            />
          </div>
          <div
            id={`${id}-list`}
            className="sf-psw-list"
            role="listbox"
            aria-label={props.ariaLabel ?? "切换项目"}
          >
            {filtered.length === 0 ? (
              <div className="sf-psw-empty" role="status">没有匹配的项目</div>
            ) : (
              filtered.map((opt, idx) => {
                const isSelected = opt.value === props.value;
                const isActive = idx === activeIdx;
                return (
                  <button
                    key={opt.value}
                    ref={(el) => {
                      optionRefs.current[idx] = el;
                    }}
                    type="button"
                    id={`${id}-opt-${idx}`}
                    role="option"
                    aria-selected={isSelected}
                    className="sf-select-option sf-psw-option"
                    data-selected={isSelected ? "true" : "false"}
                    data-active={isActive ? "true" : "false"}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => pick(opt.value)}
                  >
                    <div className="sf-psw-main">
                      <span className="sf-psw-label" style={{ fontWeight: isSelected ? 600 : 450 }}>{opt.label}</span>
                      {opt.hint && <span className="sf-psw-hint">{opt.hint}</span>}
                    </div>
                    {isSelected && <CheckMarkIcon />}
                  </button>
                );
              })
            )}
          </div>
          <div className="sf-psw-footer">
            <button
              type="button"
              className="sf-btn sf-btn-sm sf-btn-ghost sf-psw-create"
              onClick={() => {
                closeMenu();
                onCreateRef.current();
              }}
            >
              ＋ 新建项目
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
