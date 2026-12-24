/**
 * Accessible listbox `<SfSelect>` / `<SfListbox>` (`src/client/components/ui/SfSelect.tsx`).
 *
 * - Drop-in compatible props with legacy `SfSelect` (`value`, `options`, `onChange`, `placeholder`,
 *   `disabled`, `style`, `ariaLabel`, `searchable`, `searchPlaceholder`) plus optional rich
 *   `icon`/`meta` per option and `portalContainer`.
 * - Trigger is a native `<button>` with `aria-haspopup="listbox"`, `aria-expanded`, `aria-controls`,
 *   `aria-activedescendant`; menu portals to body with `role="listbox"` and `data-sf-overlay-id`
 *   equal to the owning `<SfDialog>` overlay id (when nested inside one).
 * - Positioned from `getBoundingClientRect()` below the trigger and flipped above when space below
 *   is insufficient. Never renders raw option `value` identifiers as visible text.
 * - Keyboard: ArrowUp/Down (skipping disabled), Home/End, Enter select, Tab closes dropdown;
 *   Escape closes ONLY the open dropdown first (via OverlayManager popup registry) and returns
 *   focus to the trigger — never closing the dialog underneath on the same keypress.
 */
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { resolvePalette, tokensToCssVars } from "../../theme.ts";
import { isImeComposing } from "../../utils/keyboard.ts";
import {
  OverlayOwnerContext,
  getOverlayStackIndex,
  overlayZIndexForStackIndex,
  registerOverlayPopup,
  useOverlayStack,
} from "../../platform/overlay-manager.ts";
import { useOptionalSurfaceScope, zoneToThemeZone } from "../../platform/surface-scope.tsx";
import { SfCheckIcon, SfChevronDownIcon } from "./icons.ts";

export interface SfSelectOption<T extends string = string> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
  /** Shown with its reason but skipped by keyboard navigation. */
  readonly disabled?: boolean;
  /** Optional rich leading visual (e.g. device status icon). */
  readonly icon?: ReactNode;
  /** Optional rich trailing metadata (e.g. latency label). */
  readonly meta?: ReactNode;
}

export interface SfSelectProps<T extends string = string> {
  readonly value: T;
  readonly options: readonly SfSelectOption<T>[];
  readonly onChange: (value: T) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly style?: CSSProperties;
  readonly className?: string;
  readonly ariaLabel?: string;
  readonly ariaLabelledBy?: string;
  readonly id?: string;
  readonly name?: string;
  readonly searchable?: boolean;
  readonly searchPlaceholder?: string;
  readonly emptyText?: string;
  readonly maxMenuHeight?: number;
  readonly portalContainer?: HTMLElement | null;
}

interface MenuPosition {
  readonly left: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly minWidth: number;
  readonly maxHeight: number;
}

function stepEnabledIndex(opts: readonly SfSelectOption<never>[], from: number, delta: number): number {
  if (opts.length === 0) return -1;
  for (let step = 1; step <= opts.length; step += 1) {
    const raw = (from + delta * step) % opts.length;
    const idx = raw < 0 ? raw + opts.length : raw;
    if (!opts[idx]?.disabled) return idx;
  }
  return from;
}

function computeMenuPosition(
  trigger: HTMLButtonElement | null,
  maxMenuHeight: number,
  estimatedItemsHeight: number,
): MenuPosition {
  const vw = typeof window !== "undefined" && window.innerWidth > 0 ? window.innerWidth : 1024;
  const vh = typeof window !== "undefined" && window.innerHeight > 0 ? window.innerHeight : 800;
  const rect = trigger?.getBoundingClientRect();
  const leftRaw = rect && Number.isFinite(rect.left) ? rect.left : 8;
  const widthRaw = rect && Number.isFinite(rect.width) ? rect.width : 0;
  const topRaw = rect && Number.isFinite(rect.top) ? rect.top : 0;
  const bottomRaw = rect && Number.isFinite(rect.bottom) ? rect.bottom : topRaw + 32;

  const minWidth = Math.min(Math.max(widthRaw, 168), Math.max(120, vw - 16));
  const left = Math.max(8, Math.min(leftRaw, Math.max(8, vw - minWidth - 8)));
  const spaceBelow = vh - bottomRaw - 8;
  const spaceAbove = topRaw - 8;
  const needBelow = Math.min(maxMenuHeight, Math.max(120, estimatedItemsHeight));
  const flipUp = spaceBelow < Math.min(needBelow, 180) && spaceAbove > spaceBelow;

  const avail = flipUp ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(96, Math.min(maxMenuHeight, avail > 0 ? avail - 4 : maxMenuHeight));

  if (flipUp) {
    return { left, bottom: Math.max(8, vh - topRaw + 4), minWidth, maxHeight };
  }
  return { left, top: Math.max(8, bottomRaw + 4), minWidth, maxHeight };
}

export function SfSelect<T extends string = string>(props: SfSelectProps<T>): ReactElement {
  const ownerOverlayId = useContext(OverlayOwnerContext);
  const surfaceScope = useOptionalSurfaceScope();
  const stack = useOverlayStack();

  const baseId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const triggerDomId = props.id ?? `sf-sel-${baseId}`;
  const listboxDomId = `sf-listbox-${baseId}`;
  const popupRegId = `sf-popup-${baseId}`;
  const optionDomId = (index: number): string => `${listboxDomId}-opt-${String(index)}`;

  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [query, setQuery] = useState("");

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const portalContainer = props.portalContainer ?? null;

  const menuHostEl = useMemo(() => {
    if (!open || typeof document === "undefined") return null;
    const el = document.createElement("div");
    el.setAttribute("data-sf-portal-root", "");
    el.setAttribute("data-sf-portal-kind", "select");
    return el;
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !menuHostEl) return;
    const targetParent = portalContainer ?? menuHostEl.ownerDocument.body;
    targetParent.appendChild(menuHostEl);
    return () => {
      menuHostEl.remove();
    };
  }, [open, menuHostEl, portalContainer]);
  const activeIdxRef = useRef(activeIdx);
  activeIdxRef.current = activeIdx;
  const optionsRef = useRef(props.options);
  optionsRef.current = props.options;
  const onChangeRef = useRef(props.onChange);
  onChangeRef.current = props.onChange;
  const triggerRefCurrent = triggerRef;

  const normalizedQuery = props.searchable ? query.trim().toLowerCase() : "";
  const visibleOptions = useMemo(() => {
    if (!normalizedQuery) return props.options;
    return props.options.filter((o) =>
      `${o.label} ${o.hint ?? ""} ${o.value}`.toLowerCase().includes(normalizedQuery),
    );
  }, [props.options, normalizedQuery]);
  const visibleRef = useRef(visibleOptions);
  visibleRef.current = visibleOptions;

  const maxMenuHeight = props.maxMenuHeight ?? 260;
  const [position, setPosition] = useState<MenuPosition>(() =>
    computeMenuPosition(null, maxMenuHeight, 200),
  );

  const recomputePosition = useCallback((): void => {
    const estimated = visibleRef.current.length * 36 + (props.searchable ? 44 : 0) + 12;
    setPosition(computeMenuPosition(triggerRefCurrent.current, maxMenuHeight, estimated));
  }, [maxMenuHeight, props.searchable, triggerRefCurrent]);

  const closeMenu = useCallback((restoreFocus: boolean): void => {
    if (!openRef.current) return;
    openRef.current = false;
    setOpen(false);
    setQuery("");
    if (restoreFocus) {
      try {
        triggerRef.current?.focus({ preventScroll: true });
      } catch {
        triggerRef.current?.focus();
      }
    }
  }, []);

  const openMenu = useCallback((): void => {
    if (props.disabled || openRef.current) return;
    const opts = optionsRef.current;
    const selIdx = opts.findIndex((o) => o.value === props.value && !o.disabled);
    const firstEnabled = opts.findIndex((o) => !o.disabled);
    setQuery("");
    setActiveIdx(selIdx >= 0 ? selIdx : firstEnabled);
    recomputePosition();
    openRef.current = true;
    setOpen(true);
  }, [props.disabled, props.value, recomputePosition]);

  const chooseIndex = useCallback(
    (index: number): void => {
      const opts = visibleRef.current;
      const opt = opts[index];
      if (!opt || opt.disabled) return;
      onChangeRef.current(opt.value);
      closeMenu(true);
    },
    [closeMenu],
  );

  // Register as an open popup so OverlayManager handles Escape (dropdown first, dialog untouched).
  useEffect(() => {
    if (!open) return;
    const registration = {
      id: popupRegId,
      onEscape: () => closeMenu(true),
      onTab: () => closeMenu(false),
      el: menuRef.current,
    };
    const unregisterPopup = registerOverlayPopup(registration);
    registration.el = menuRef.current;

    const onDocPointer = (e: Event): void => {
      const target = e.target as Node | null;
      if (!target) return;
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      closeMenu(false);
    };
    const onScrollOrResize = (): void => recomputePosition();

    document.addEventListener("pointerdown", onDocPointer, true);
    document.addEventListener("mousedown", onDocPointer, true);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);

    return () => {
      unregisterPopup();
      document.removeEventListener("pointerdown", onDocPointer, true);
      document.removeEventListener("mousedown", onDocPointer, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open, closeMenu, popupRegId, recomputePosition]);

  // Focus search input when searchable dropdown opens; keep trigger focus otherwise.
  useLayoutEffect(() => {
    if (!open) return;
    if (props.searchable && searchRef.current) {
      try {
        searchRef.current.focus({ preventScroll: true });
      } catch {
        searchRef.current.focus();
      }
    }
  }, [open, props.searchable]);

  const activeOptionId =
    open && activeIdx >= 0 && activeIdx < visibleOptions.length ? optionDomId(activeIdx) : undefined;

  const handleNavKeyDown = (e: ReactKeyboardEvent, fromSearch: boolean): void => {
    if (isImeComposing(e)) return;
    if (!open) {
      if (!fromSearch && (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ")) {
        e.preventDefault();
        e.stopPropagation();
        openMenu();
      }
      return;
    }
    const opts = visibleRef.current;
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((prev) => stepEnabledIndex(opts as readonly SfSelectOption<never>[], prev, 1));
        break;
      case "ArrowUp":
        e.preventDefault();
        e.stopPropagation();
        setActiveIdx((prev) => stepEnabledIndex(opts as readonly SfSelectOption<never>[], prev, -1));
        break;
      case "Home": {
        const first = opts.findIndex((o) => !o.disabled);
        if (first >= 0) {
          e.preventDefault();
          e.stopPropagation();
          setActiveIdx(first);
        }
        break;
      }
      case "End": {
        for (let i = opts.length - 1; i >= 0; i -= 1) {
          if (!opts[i]?.disabled) {
            e.preventDefault();
            e.stopPropagation();
            setActiveIdx(i);
            break;
          }
        }
        break;
      }
      case "Enter":
        e.preventDefault();
        e.stopPropagation();
        chooseIndex(activeIdxRef.current);
        break;
      case " ":
        if (!fromSearch) {
          e.preventDefault();
          e.stopPropagation();
          chooseIndex(activeIdxRef.current);
        }
        break;
      case "Tab":
        // Outside modal trap, let native Tab move; OverlayManager handles Tab inside modals.
        closeMenu(false);
        break;
      case "Escape":
        // Fallback only — normally consumed earlier by OverlayManager window capture listener.
        e.preventDefault();
        e.stopPropagation();
        closeMenu(true);
        break;
      default:
        break;
    }
  };

  const selected = props.options.find((o) => o.value === props.value);
  const resolvedTheme = surfaceScope?.resolvedTheme ?? "light";
  const palette = resolvePalette(resolvedTheme, resolvedTheme === "dark");
  const themeVars = {
    ...tokensToCssVars(palette, zoneToThemeZone(surfaceScope?.zone ?? "home")),
    "--sf-r-panel": "8px",
    "--sf-r-ctrl": "6px",
  } as CSSProperties;

  const ownerIndex = ownerOverlayId ? getOverlayStackIndex(ownerOverlayId) : -1;
  const popoverZIndex =
    ownerIndex >= 0
      ? overlayZIndexForStackIndex(ownerIndex) + 5
      : 1400 + Math.max(0, stack.length);

  const popoverStyle: CSSProperties = {
    ...themeVars,
    position: "fixed",
    left: position.left,
    top: position.top,
    bottom: position.bottom,
    minWidth: position.minWidth,
    maxWidth: `calc(100vw - 16px)`,
    zIndex: popoverZIndex,
    padding: 4,
  };

  const renderOption = (opt: SfSelectOption<T>, index: number): ReactNode => {
    const isSelected = opt.value === props.value;
    const isActive = index === activeIdx;
    const isDisabled = opt.disabled === true;
    return (
      <button
        key={`${opt.value}-${String(index)}`}
        type="button"
        id={optionDomId(index)}
        role="option"
        tabIndex={-1}
        disabled={isDisabled}
        aria-disabled={isDisabled ? true : undefined}
        aria-selected={isSelected}
        data-option-index={index}
        data-selected={isSelected ? "true" : "false"}
        data-active={isActive ? "true" : "false"}
        className="sf-select-option"
        style={{
          justifyContent: "space-between",
          width: "100%",
          textAlign: "left",
          opacity: isDisabled ? 0.55 : 1,
          cursor: isDisabled ? "not-allowed" : "pointer",
          ...(opt.hint ? { paddingTop: 5, paddingBottom: 5 } : {}),
        }}
        onMouseEnter={() => {
          if (!isDisabled) setActiveIdx(index);
        }}
        onMouseDown={(e) => {
          e.preventDefault();
        }}
        onClick={() => {
          chooseIndex(index);
        }}
      >
        <span style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 2, minWidth: 0, flex: "1 1 auto" }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: isSelected ? 600 : 500 }}>
            {opt.icon}
            <span>{opt.label}</span>
          </span>
          {opt.hint && <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>{opt.hint}</span>}
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flex: "none" }}>
          {opt.meta}
          {isSelected && <SfCheckIcon size={14} />}
        </span>
      </button>
    );
  };

  return (
    <div
      ref={rootRef}
      className={["sf-select-wrap", "sf-select-primitive", props.className ?? ""].filter(Boolean).join(" ")}
      style={{ position: "relative", display: "inline-block", width: "100%", minWidth: 0, ...props.style }}
    >
      <button
        ref={triggerRef}
        id={triggerDomId}
        type="button"
        className="sf-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxDomId : undefined}
        aria-activedescendant={!props.searchable ? activeOptionId : undefined}
        aria-label={props.ariaLabel}
        aria-labelledby={props.ariaLabelledBy}
        disabled={props.disabled}
        onClick={() => {
          if (openRef.current) closeMenu(false);
          else openMenu();
        }}
        onKeyDown={(e) => handleNavKeyDown(e, false)}
        style={{ width: "100%", minWidth: 0 }}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textAlign: "left" }}>
          {selected ? selected.label : (props.placeholder ?? "请选择…")}
        </span>
        <SfChevronDownIcon size={14} />
      </button>
      {props.name && <input type="hidden" name={props.name} value={props.value} />}

      {open &&
        menuHostEl &&
        createPortal(
          <div
            ref={menuRef}
            className="sf-select-popover sf-root sf-surface-scope sf-atlas"
            data-theme={resolvedTheme}
            data-sf-select-popover="true"
            data-sf-listbox-open="true"
            data-sf-overlay-id={ownerOverlayId ?? `sf-select-${baseId}`}
            data-sf-select-id={`sf-select-${baseId}`}
            role="presentation"
            style={popoverStyle}
            onKeyDown={(e) => {
              // Keep listbox keys from bubbling into outer page shortcut wrappers.
              e.stopPropagation();
            }}
          >
            {props.searchable && (
              <div className="sf-select-search-row" onKeyDown={(e) => handleNavKeyDown(e, true)}>
                <input
                  ref={searchRef}
                  type="search"
                  role="combobox"
                  className="sf-input"
                  aria-expanded={true}
                  aria-controls={listboxDomId}
                  aria-autocomplete="list"
                  aria-activedescendant={activeOptionId}
                  aria-label={props.searchPlaceholder ?? "搜索选项"}
                  placeholder={props.searchPlaceholder ?? "输入关键字搜索"}
                  value={query}
                  onChange={(e) => {
                    const nextQuery = e.target.value;
                    setQuery(nextQuery);
                    const lower = nextQuery.trim().toLowerCase();
                    const nextOpts = lower
                      ? props.options.filter((o) =>
                          `${o.label} ${o.hint ?? ""} ${o.value}`.toLowerCase().includes(lower),
                        )
                      : props.options;
                    setActiveIdx(nextOpts.findIndex((o) => !o.disabled));
                  }}
                  style={{ width: "100%", fontSize: 13, padding: "4px 8px" }}
                />
              </div>
            )}
            <div
              id={listboxDomId}
              role="listbox"
              className="sf-select-menu-list"
              aria-label={props.ariaLabel ?? "可选项列表"}
              style={{
                maxHeight: position.maxHeight,
                overflowY: "auto",
              }}
            >
              {visibleOptions.map((opt, idx) => renderOption(opt, idx))}
            </div>
            {visibleOptions.length === 0 && (
              <div className="sf-select-empty" role="status">
                {props.emptyText ?? "没有找到匹配的选项"}
              </div>
            )}
          </div>,
          menuHostEl,
        )}
    </div>
  );
}

/** Rich listbox alias per `03` §4.2(3) naming. */
export { SfSelect as SfListbox };
