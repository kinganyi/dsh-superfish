/**
 * Unified Overlay Host (`src/client/components/OverlayHost.tsx`).
 *
 * One portal target for every floating surface in the console, so that the three
 * cross-page overlay defects can never come back:
 *
 *  1. **Never leaves the panel** — the host is a direct child of `.sf-root`
 *     (`position: absolute; inset: 0`), so its rect is *by construction* the panel
 *     rect. A popover positioned `absolute` against it cannot drift into the DSH
 *     shell's sidebar the way a `position: fixed` popover did.
 *  2. **Never hijacked by a glass ancestor** — `backdrop-filter` / `filter` /
 *     `contain: paint` turn an ancestor into the containing block of `fixed`
 *     descendants. Portalling the overlay out of every frosted card removes that
 *     whole class of offset bugs; coordinates are measured against the host rect.
 *  3. **Never caged by a lower stacking context** — `.sf-main` is `z-index: 1`,
 *     so a backdrop rendered inside it can never dim `.sf-statusbar` (z-index 15),
 *     which is a direct child of `.sf-root`. The host sits at `z-index: 100`,
 *     above the status rail and below the navigation popover (900).
 *
 * Layering is intentionally trivial inside the host: the modal backdrop is `1`
 * and dropdown menus are `2`, so an open dropdown always wins over a backdrop and
 * a backdrop always wins over the whole page + status rail.
 *
 * `OverlayPortal` degrades to in-place rendering when no host is mounted yet
 * (first paint order, isolated component tests, storybook-style harnesses), so
 * every consumer keeps working without a provider.
 */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

/** The overlay host's rect — the coordinate origin for every portalled overlay. */
export interface OverlayHostRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

interface OverlayHostContextValue {
  readonly host: HTMLElement | null;
  readonly setHost: (element: HTMLElement | null) => void;
}

const OverlayHostContext = createContext<OverlayHostContextValue>({
  host: null,
  setHost: () => {},
});

/** Owns the host DOM node; must wrap the whole `.sf-root` subtree. */
export function OverlayHostProvider(props: { readonly children: ReactNode }): ReactNode {
  const [host, setHostState] = useState<HTMLElement | null>(null);
  const setHost = useCallback((element: HTMLElement | null): void => {
    setHostState(element);
  }, []);
  const value = useMemo<OverlayHostContextValue>(() => ({ host, setHost }), [host, setHost]);
  return <OverlayHostContext.Provider value={value}>{props.children}</OverlayHostContext.Provider>;
}

/** The host element, or `null` before it has mounted. */
export function useOverlayHost(): HTMLElement | null {
  return useContext(OverlayHostContext).host;
}

/** Stable ref callback for the host node itself. */
export function useOverlayHostSetter(): (element: HTMLElement | null) => void {
  return useContext(OverlayHostContext).setHost;
}

/**
 * Measure the host as a coordinate origin. Returns `null` when the host is absent
 * or not laid out yet (zero box), which makes callers fall back to viewport math.
 */
export function readOverlayHostRect(host: HTMLElement | null): OverlayHostRect | null {
  if (!host) return null;
  const rect = host.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
}

/**
 * The single overlay mount point. Must be a **direct child of `.sf-root`** and a
 * sibling of `.sf-main` / `.sf-statusbar` (never inside `.sf-main`, whose
 * `z-index: 1` stacking context would cage it again).
 */
export function OverlayHost(): ReactNode {
  const setHost = useOverlayHostSetter();
  return <div className="sf-overlay-host" data-sf-overlay-host="true" ref={setHost} />;
}

/** Renders children into the host; falls back to in-place rendering without one. */
export function OverlayPortal(props: { readonly children: ReactNode }): ReactNode {
  const host = useOverlayHost();
  if (!host) return <>{props.children}</>;
  return createPortal(props.children, host);
}
