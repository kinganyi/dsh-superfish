/**
 * Accessible listbox `<SfSelect>` / `<SfListbox>` (`src/client/components/ui/SfSelect.tsx`).
 *
 * - Drop-in compatible props with legacy `SfSelect` (`value`, `options`, `onChange`, `placeholder`,
 *   `disabled`, `style`, `ariaLabel`, `searchable`, `searchPlaceholder`) plus optional rich
 *   `icon`/`meta` per option and `portalContainer`.
 * - Trigger is a native `<button>` with `aria-haspopup="listbox"`, `aria-expanded`, `aria-controls`,
 *   `aria-activedescendant`; menu portals to body with `role="listbox"` and `data-sf-overlay-id`
 *   equal to the owning `<SfDialog>` overlay id (when nested inside one).
 * - Positioned via the shared `computeFloatingCoords` geometry (`utils/floatingGeometry.ts`): below
 *   the trigger, flipped above when space below is insufficient, clamped to the viewport and never
 *   laid over the host `[data-window-controls]`. Never renders raw option `value` identifiers.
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
import { readHostDarkFromDom, useOptionalSurfaceScope, zoneToThemeZone } from "../../platform/surface-scope.tsx";
import { acquireSurfaceStyles, releaseSurfaceStyles } from "../../platform/surface-styles.ts";
import { WINDOW_CONTROLS_SELECTOR } from "../../platform/window-controls-safe.ts";
import {
  computeFloatingCoords,
  type FloatingPopoverCoords,
  type FloatingPopoverGeometry,
} from "../../utils/floatingGeometry.ts";
import { SfCheckIcon, SfChevronDownIcon } from "./icons.ts";
import { useThemeStore } from "../../theme-store.ts";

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
  readonly menuMaxWidth?: number;
  readonly portalContainer?: HTMLElement | null;
}

interface MenuPosition {
  readonly left: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly minWidth: number;
  readonly width?: number;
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

/** Legacy-compatible popover geometry: follow the trigger width, flip above when below is tight. */
const SELECT_GEOMETRY: Omit<FloatingPopoverGeometry, "maxHeight"> = {
  minWidth: 176,
  clampWidthToViewport: true,
  flipThreshold: 180,
  minHeight: 110,
};

const WINDOW_CONTROLS_GAP = 8;

function fallbackMenuPosition(maxMenuHeight: number, menuMaxWidth?: number): MenuPosition {
  const w = menuMaxWidth !== undefined && menuMaxWidth > 0 ? Math.min(176, menuMaxWidth) : 176;
  return {
    left: 8,
    top: 36,
    minWidth: w,
    ...(menuMaxWidth !== undefined ? { width: w } : {}),
    maxHeight: Math.max(96, Math.min(maxMenuHeight, 260)),
  };
}

/**
 * Nudge the popover away from the host window controls (`[data-window-controls]`): slide it left
 * when there is room, otherwise clamp its vertical span. Geometry-only; pointer safety for the
 * controls themselves stays with the host's top layer.
 */
function avoidWindowControls(position: MenuPosition, menuWidth: number, trigger: HTMLButtonElement | null): MenuPosition {
  const doc = trigger?.ownerDocument;
  if (!doc || typeof doc.querySelectorAll !== "function" || typeof window === "undefined") return position;
  const vw = window.innerWidth > 0 ? window.innerWidth : 1024;
  const vh = window.innerHeight > 0 ? window.innerHeight : 800;
  let controlsLeft = 0;
  let controlsTop = 0;
  let controlsRight = 0;
  let controlsBottom = 0;
  let found = false;
  try {
    const controls = Array.from(doc.querySelectorAll<HTMLElement>(WINDOW_CONTROLS_SELECTOR));
    for (const el of controls) {
      if (!el || typeof el.getBoundingClientRect !== "function") continue;
      const rect = el.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) continue;
      if (rect.bottom <= 0 || rect.top >= vh) continue;
      if (!found) {
        controlsLeft = rect.left;
        controlsTop = rect.top;
        controlsRight = rect.right;
        controlsBottom = rect.bottom;
        found = true;
      } else {
        controlsLeft = Math.min(controlsLeft, rect.left);
        controlsTop = Math.min(controlsTop, rect.top);
        controlsRight = Math.max(controlsRight, rect.right);
        controlsBottom = Math.max(controlsBottom, rect.bottom);
      }
    }
  } catch {
    return position;
  }
  if (!found) return position;
  const menuRight = position.left + menuWidth;
  if (menuRight <= controlsLeft - WINDOW_CONTROLS_GAP || position.left >= controlsRight + WINDOW_CONTROLS_GAP) {
    return position;
  }
  const menuTop = position.top ?? (position.bottom !== undefined ? vh - position.bottom - position.maxHeight : 0);
  const menuBottom = menuTop + position.maxHeight;
  if (menuBottom <= controlsTop - WINDOW_CONTROLS_GAP || menuTop >= controlsBottom + WINDOW_CONTROLS_GAP) {
    return position;
  }
  const slideLeft = controlsLeft - WINDOW_CONTROLS_GAP - menuWidth;
  if (slideLeft >= 8) return { ...position, left: Math.min(position.left, slideLeft) };
  if (position.top !== undefined) {
    const nextTop = Math.min(
      Math.max(position.top, controlsBottom + WINDOW_CONTROLS_GAP),
      Math.max(8, vh - 96 - WINDOW_CONTROLS_GAP),
    );
    return {
      ...position,
      top: nextTop,
      maxHeight: Math.max(0, Math.min(position.maxHeight, vh - nextTop - WINDOW_CONTROLS_GAP)),
    };
  }
  const bottomEdge = vh - (position.bottom ?? 0);
  const nextMaxHeight = Math.max(0, Math.min(position.maxHeight, bottomEdge - (controlsBottom + WINDOW_CONTROLS_GAP)));
  return { ...position, maxHeight: nextMaxHeight };
}

function computeMenuPosition(
  trigger: HTMLButtonElement | null,
  maxMenuHeight: number,
  menuMaxWidth?: number,
): MenuPosition {
  if (!trigger || typeof trigger.getBoundingClientRect !== "function") {
    return fallbackMenuPosition(maxMenuHeight, menuMaxWidth);
  }
  const coords: FloatingPopoverCoords = computeFloatingCoords(trigger, {
    ...SELECT_GEOMETRY,
    maxHeight: maxMenuHeight,
    ...(menuMaxWidth !== undefined ? { maxWidth: menuMaxWidth } : {}),
  });
  const position: MenuPosition = {
    left: coords.left,
    ...(coords.top !== undefined ? { top: coords.top } : {}),
    ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
    width: menuMaxWidth !== undefined ? Math.min(coords.width, menuMaxWidth) : coords.width,
    minWidth: menuMaxWidth !== undefined ? Math.min(coords.width, menuMaxWidth) : coords.width,
    maxHeight: coords.maxHeight,
  };
  return avoidWindowControls(position, coords.width, trigger);
}

export function SfSelect<T extends string = string>(props: SfSelectProps<T>): ReactElement {
  const ownerOverlayId = useContext(OverlayOwnerContext);
  const surfaceScope = useOptionalSurfaceScope();
  const stack = useOverlayStack();
  const themeStore = useThemeStore();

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
    // Keep the popover in the owning dialog's DOM when the trigger lives inside one (SfDialog):
    // existing dialogs/tests scope option queries to the dialog element
    // and the overlay root already carries the right stacking/inert exemptions. Standalone
    // selects still portal to <body>. Position is fixed either way.
    const trigger = triggerRef.current;
    const owningDialog = trigger && typeof trigger.closest === "function"
      ? trigger.closest<HTMLElement>('[role="dialog"]')
      : null;
    const targetParent = portalContainer ?? owningDialog ?? menuHostEl.ownerDocument.body;
    targetParent.appendChild(menuHostEl);
    return () => {
      menuHostEl.remove();
    };
  }, [open, menuHostEl, portalContainer]);

  // Legacy callers may render outside <SfSurfaceScope>; keep the popover's shared stylesheet
  // mounted while the portal exists (ref-counted, removed with the popover).
  useEffect(() => {
    if (!open || !menuHostEl) return;
    const doc = menuHostEl.ownerDocument;
    acquireSurfaceStyles(doc);
    return () => {
      releaseSurfaceStyles(doc);
    };
  }, [open, menuHostEl]);

  // Keep the keyboard-active option visible inside the scrollable list.
  useEffect(() => {
    if (!open || activeIdx < 0) return;
    const el = menuRef.current?.querySelector<HTMLElement>(`[data-option-index="${String(activeIdx)}"]`);
    if (el && typeof el.scrollIntoView === "function") {
      try {
        el.scrollIntoView({ block: "nearest" });
      } catch {
        // Optional scrolling affordance only.
      }
    }
  }, [open, activeIdx]);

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
  const menuMaxWidth = props.menuMaxWidth;
  const [position, setPosition] = useState<MenuPosition>(() =>
    computeMenuPosition(null, maxMenuHeight, menuMaxWidth),
  );

  const recomputePosition = useCallback((): void => {
    setPosition(computeMenuPosition(triggerRefCurrent.current, maxMenuHeight, menuMaxWidth));
  }, [maxMenuHeight, menuMaxWidth, triggerRefCurrent]);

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
  const resolvedTheme: "light" | "dark" =
    surfaceScope?.resolvedTheme
    ?? (themeStore.themeMode === "light" || themeStore.themeMode === "dark"
      ? themeStore.themeMode
      : themeStore.hostDark || readHostDarkFromDom()
        ? "dark"
        : "light");
  const palette = resolvePalette(
    resolvedTheme,
    resolvedTheme === "dark",
    themeStore.previewPref ?? themeStore.pref,
  );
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
    colorScheme: resolvedTheme,
    minWidth: position.minWidth,
    ...(position.width !== undefined
      ? { width: position.width, maxWidth: position.width }
      : { maxWidth: `calc(100vw - 16px)` }),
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
          flexShrink: 0,
          height: "auto",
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
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontWeight: isSelected ? 600 : 500 }}>
            {opt.icon}
            <span>{opt.label}</span>
          </span>
          {opt.hint && <span style={{ fontSize: 15, color: "var(--sf-ink-2)" }}>{opt.hint}</span>}
        </span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8, flex: "none" }}>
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
      style={{ position: "relative", display: "inline-block", width: "100%", minWidth: 0, maxWidth: "100%", ...props.style }}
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
            // `sf-select-menu` is kept as a compatibility marker for legacy page-level guards
            // (e.g. EvolutionPage shortcuts / AmbientWhale interactive-target detection).
            className="sf-select-popover sf-select-menu sf-root sf-surface-scope sf-atlas"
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
                  style={{ width: "100%", fontSize: 15, padding: "6px 12px", outline: "none" }}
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
