/**
 * InspectionPanel (`A3` 画卷检视侧舱) — non-blocking companion side panel.
 *
 * Fixed right side panel (no full-screen mask, never blocks host window controls,
 * `z-index: 20` below `SfDialog`), header identity bar + `SfTabs` + one scrolling
 * body + pinned footer. Enter 260ms decelerate / exit 170ms accelerate via CSS
 * keyframes completed by `animationend` (interruptible, reopen cancels leave),
 * directional 6px content transition on tab switch, Escape close (never steals Esc
 * from an open `SfDialog` or listbox), focus entry & focus return on unmount.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type AnimationEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { SfTabs, usePrefersReducedMotion } from "../ui/index.ts";
import { SfCloseIcon } from "../ui/icons.ts";
import { useSceneStyles } from "./sceneStyles.ts";

export interface InspectionTab {
  readonly id: string;
  readonly label: string;
  readonly count?: number;
}

export interface InspectionPanelProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly subtitle?: string;
  readonly avatarUrl?: string;
  readonly tabs: readonly InspectionTab[];
  readonly activeTab: string;
  readonly onTabChange: (id: string) => void;
  readonly children?: ReactNode;
  readonly footer?: ReactNode;
  readonly width?: "normal" | "wide";
}

export function InspectionPanel(props: InspectionPanelProps): ReactElement | null {
  useSceneStyles();
  const reducedMotion = usePrefersReducedMotion();
  const [mounted, setMounted] = useState<boolean>(props.open);
  const [leaving, setLeaving] = useState<boolean>(false);
  const panelRef = useRef<HTMLElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef<boolean>(props.open);

  const completeExit = useCallback((): void => {
    setMounted(false);
    setLeaving(false);
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    if (target && target.isConnected) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        // best-effort focus restore
      }
    }
  }, []);

  useEffect(() => {
    const justOpened = props.open && !wasOpenRef.current;
    wasOpenRef.current = props.open;
    if (props.open) {
      if (justOpened || !mounted) {
        const active = typeof document !== "undefined" ? document.activeElement : null;
        if (active instanceof HTMLElement && !(panelRef.current && panelRef.current.contains(active))) {
          returnFocusRef.current = active;
        }
      }
      if (!mounted) setMounted(true);
      if (leaving) setLeaving(false);
      return;
    }
    if (mounted && !leaving) {
      if (reducedMotion) {
        // Base surface styles disable all animations under reduce; close immediately.
        completeExit();
      } else {
        setLeaving(true);
      }
    }
  }, [props.open, mounted, leaving, reducedMotion, completeExit]);

  // Focus panel container on open (no loud focus outline; outline is none on root).
  useEffect(() => {
    if (!props.open || !mounted || leaving) return;
    const el = panelRef.current;
    if (!el || typeof document === "undefined") return;
    if (el.contains(document.activeElement)) return;
    try {
      el.focus({ preventScroll: true });
    } catch {
      // best-effort
    }
  }, [props.open, mounted, leaving]);

  // Escape closes this side panel unless an SfDialog or listbox popover owns the key.
  useEffect(() => {
    if (!mounted || leaving || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const doc = panelRef.current?.ownerDocument;
      if (doc?.querySelector('[data-sf-portal-kind="dialog"]')) return;
      if (doc?.querySelector('[role="listbox"], [popover]:popover-open')) return;
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
    };
    window.addEventListener("keydown", onKeyDown, false);
    return () => window.removeEventListener("keydown", onKeyDown, false);
  }, [mounted, leaving, props]);

  const handleAnimationEnd = (event: AnimationEvent<HTMLElement>): void => {
    if (event.target !== event.currentTarget) return;
    if (leaving) completeExit();
  };

  const activeIndex = Math.max(0, props.tabs.findIndex((tab) => tab.id === props.activeTab));
  const [tabMotion, setTabMotion] = useState<{ id: string; index: number; dir: "next" | "prev" }>(() => ({
    id: props.activeTab,
    index: activeIndex,
    dir: "next",
  }));
  if (tabMotion.id !== props.activeTab) {
    setTabMotion({
      id: props.activeTab,
      index: activeIndex,
      dir: activeIndex >= tabMotion.index ? "next" : "prev",
    });
  }

  if (!mounted) return null;

  const classes = [
    "sf-inspection-panel",
    props.width === "wide" ? "is-wide" : "",
    leaving ? "is-leaving" : "",
  ].filter(Boolean).join(" ");

  return (
    <section
      ref={panelRef}
      className={classes}
      data-sf-side-panel="inspect"
      data-state={leaving ? "closed" : "open"}
      data-width={props.width ?? "normal"}
      aria-label={props.title}
      tabIndex={-1}
      onAnimationEnd={handleAnimationEnd}
    >
      <header className="sf-inspection-head">
        {props.avatarUrl ? (
          <div className="sf-inspection-avatar">
            <img
              src={props.avatarUrl}
              alt=""
              className={props.avatarUrl.includes("she-golden-maid-master") || props.avatarUrl.includes("r2-she-golden-master") ? "sf-scene-face-crop" : undefined}
            />
          </div>
        ) : null}
        <div className="sf-inspection-head-text">
          <h2 className="sf-inspection-title">{props.title}</h2>
          {props.subtitle ? <div className="sf-inspection-subtitle">{props.subtitle}</div> : null}
        </div>
        <button
          type="button"
          className="sf-inspection-close"
          aria-label="关闭侧舱"
          title="关闭侧舱"
          onClick={() => props.onClose()}
        >
          <SfCloseIcon size={16} strokeWidth={1.5} />
        </button>
      </header>

      <div className="sf-inspection-tabs">
        <SfTabs
          tabs={props.tabs}
          activeId={props.activeTab}
          onChange={props.onTabChange}
          ariaLabel={`${props.title}页签`}
          variant="underline"
        />
      </div>

      <div className="sf-inspection-body">
        <div key={props.activeTab} className="sf-inspection-tab-pane" data-dir={tabMotion.dir}>
          {props.children}
        </div>
      </div>

      {props.footer !== undefined && props.footer !== null ? (
        <footer className="sf-inspection-foot">{props.footer}</footer>
      ) : null}
    </section>
  );
}
