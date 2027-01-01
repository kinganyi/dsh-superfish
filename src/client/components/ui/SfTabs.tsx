/**
 * `<SfTabs>` tabs with a sliding indicator (`src/client/components/ui/SfTabs.tsx`).
 *
 * - Roving `tabIndex` with `role="tablist"` / `role="tab"` / `aria-selected`;
 *   Left/Right arrows move focus and selection across enabled tabs (Home/End
 *   jump to the first/last enabled tab).
 * - The indicator (a tiny element) is measured from the active button's
 *   `offsetLeft` / `offsetWidth` in `useLayoutEffect`; normal switches animate
 *   `transform` + `width` over 200ms. First mount, resizes (`ResizeObserver`,
 *   falling back to `window` resize) and font loading snap directly by adding
 *   the temporary `sf-tabs-no-motion` class, which is removed on the next frame
 *   so the indicator never grows out from zero width on first paint.
 * - `data-dir="next" | "prev"` on the root records the direction of the last
 *   change for content transitions.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface SfTabItem {
  readonly id: string;
  readonly label: ReactNode;
  readonly count?: number;
  readonly disabled?: boolean;
}

export interface SfTabsProps {
  readonly tabs: readonly SfTabItem[];
  readonly activeId: string;
  readonly onChange: (id: string) => void;
  readonly ariaLabel?: string;
  readonly variant?: "underline" | "pill";
  readonly className?: string;
  readonly id?: string;
}

type FrameScheduler = {
  readonly win: Window | null;
  readonly request: (cb: FrameRequestCallback) => number;
  readonly cancel: (id: number) => void;
};

function frameScheduler(win: Window | null): FrameScheduler {
  if (win && typeof win.requestAnimationFrame === "function") {
    return {
      win,
      request: (cb) => win.requestAnimationFrame(cb),
      cancel: (id) => {
        if (typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(id);
      },
    };
  }
  return {
    win,
    request: (cb) => setTimeout(() => cb(0), 16) as unknown as number,
    cancel: (id) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
  };
}

export function SfTabs(props: SfTabsProps) {
  const variant = props.variant ?? "underline";
  const reactId = useId();
  const baseId = `sf-tabs-${reactId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const trackRef = useRef<HTMLDivElement | null>(null);
  const indicatorRef = useRef<HTMLSpanElement | null>(null);
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const frameRef = useRef<number | null>(null);
  const snapRef = useRef<() => void>(() => {});
  const activeIndex = props.tabs.findIndex((tab) => tab.id === props.activeId);
  const firstEnabledIndex = props.tabs.findIndex((tab) => tab.disabled !== true);

  // Track the direction of the latest active change for content containers.
  const [dir, setDir] = useState<"next" | "prev">("next");
  const previousIndexRef = useRef(activeIndex);
  useEffect(() => {
    const previous = previousIndexRef.current;
    if (activeIndex >= 0 && previous >= 0 && activeIndex !== previous) {
      setDir(activeIndex > previous ? "next" : "prev");
    }
    previousIndexRef.current = activeIndex;
  }, [activeIndex]);

  const applyPosition = useCallback((): boolean => {
    const indicator = indicatorRef.current;
    if (!indicator) return false;
    const activeButton = activeIndex >= 0 ? buttonRefs.current[activeIndex] ?? null : null;
    if (!activeButton || activeButton.disabled) {
      indicator.style.width = "0px";
      indicator.style.transform = "translateX(0px)";
      return false;
    }
    indicator.style.transform = `translateX(${activeButton.offsetLeft}px)`;
    indicator.style.width = `${activeButton.offsetWidth}px`;
    return true;
  }, [activeIndex]);

  const snap = useCallback((): void => {
    const indicator = indicatorRef.current;
    if (!indicator) return;
    const win = indicator.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : null);
    const scheduler = frameScheduler(win);
    if (frameRef.current !== null) {
      scheduler.cancel(frameRef.current);
      frameRef.current = null;
    }
    indicator.classList.add("sf-tabs-no-motion", "sf-no-motion");
    applyPosition();
    frameRef.current = scheduler.request(() => {
      frameRef.current = null;
      indicator.classList.remove("sf-tabs-no-motion", "sf-no-motion");
    });
  }, [applyPosition]);
  snapRef.current = snap;

  // First layout, variant/tab changes and active switches: snap once on mount,
  // otherwise glide to the measured target.
  const mountedRef = useRef(false);
  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined") return;
    if (!mountedRef.current) {
      mountedRef.current = true;
      snap();
      return;
    }
    applyPosition();
  }, [applyPosition, snap, variant, props.tabs]);

  // Resize / font-loading re-measure: snap directly (never animate from stale geometry).
  useEffect(() => {
    if (typeof window === "undefined") return;
    const track = trackRef.current;
    if (!track) return;
    const win = track.ownerDocument?.defaultView ?? window;
    let observer: ResizeObserver | null = null;
    let cancelled = false;
    const onResize = (): void => {
      snapRef.current();
    };
    const ResizeObserverCtor: typeof ResizeObserver | undefined =
      typeof ResizeObserver !== "undefined"
        ? ResizeObserver
        : typeof win.ResizeObserver === "function"
          ? win.ResizeObserver
          : undefined;
    if (typeof ResizeObserverCtor === "function") {
      observer = new ResizeObserverCtor(() => {
        snapRef.current();
      });
      observer.observe(track);
    } else {
      win.addEventListener("resize", onResize);
    }
    const fonts = track.ownerDocument?.fonts;
    if (fonts && typeof fonts.ready?.then === "function") {
      fonts.ready.then(() => {
        if (!cancelled) snapRef.current();
      }).catch(() => {
        // font loading is best-effort only
      });
    }
    return () => {
      cancelled = true;
      observer?.disconnect();
      win.removeEventListener("resize", onResize);
      if (frameRef.current !== null) {
        frameScheduler(win).cancel(frameRef.current);
        frameRef.current = null;
      }
    };
  }, []);

  const focusAndSelect = (index: number): void => {
    const tab = props.tabs[index];
    const button = buttonRefs.current[index];
    if (!tab || tab.disabled === true || !button) return;
    button.focus();
    if (tab.id !== props.activeId) props.onChange(tab.id);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    const count = props.tabs.length;
    if (count === 0) return;
    let direction = 0;
    let target = -1;
    if (event.key === "ArrowRight") direction = 1;
    else if (event.key === "ArrowLeft") direction = -1;
    else if (event.key === "Home") target = firstEnabledIndex;
    else if (event.key === "End") {
      for (let i = count - 1; i >= 0; i -= 1) {
        if (props.tabs[i]?.disabled !== true) {
          target = i;
          break;
        }
      }
    } else return;
    event.preventDefault();
    if (direction !== 0) {
      for (let step = 1; step <= count; step += 1) {
        const candidate = ((index + direction * step) % count + count) % count;
        if (props.tabs[candidate]?.disabled !== true) {
          target = candidate;
          break;
        }
      }
    }
    if (target >= 0) focusAndSelect(target);
  };

  const className = ["sf-ui-tabs", `sf-ui-tabs-${variant}`, props.className].filter(Boolean).join(" ");

  return (
    <div className={className} id={props.id} data-variant={variant} data-dir={dir}>
      <div
        ref={trackRef}
        className="sf-ui-tabs-track"
        role="tablist"
        aria-label={props.ariaLabel}
        aria-orientation="horizontal"
      >
        {props.tabs.map((tab, index) => {
          const selected = tab.id === props.activeId;
          const tabbable = activeIndex >= 0 ? selected : index === firstEnabledIndex;
          return (
            <button
              key={tab.id}
              ref={(node) => {
                buttonRefs.current[index] = node;
              }}
              type="button"
              role="tab"
              id={`${baseId}-tab-${tab.id}`}
              aria-selected={selected}
              tabIndex={tabbable ? 0 : -1}
              disabled={tab.disabled === true}
              className="sf-ui-tab"
              data-active={selected ? "true" : undefined}
              onClick={() => {
                if (tab.disabled !== true && tab.id !== props.activeId) props.onChange(tab.id);
              }}
              onKeyDown={(event) => handleKeyDown(event, index)}
            >
              <span className="sf-ui-tab-label">{tab.label}</span>
              {tab.count !== undefined ? <span className="sf-ui-tab-count">{tab.count}</span> : null}
            </button>
          );
        })}
        <span ref={indicatorRef} className="sf-ui-tab-indicator" aria-hidden="true" />
      </div>
    </div>
  );
}
