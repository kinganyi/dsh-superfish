/**
 * `<NarrowStack>` narrow-container push view stack & vertical stack layout
 * (`src/client/components/ui/NarrowStack.tsx`, spec `02` D1.8 / `03` §5.2).
 *
 * - Renders ONLY the active view (root when depth 0, top pushed item otherwise) — never hides
 *   complex interactive subtrees with `display: none` (spec `03` §1 rule 2).
 * - Top bar with native `<button>` back control and optional title when depth > 0.
 * - Deep buttons can call `useNarrowStack().push(...)` without prop drilling; parent can also
 *   control `stack` / `onStackChange` or pass an imperative `ref` (`NarrowStackHandle`).
 */
import {
  createContext,
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import { useOptionalSurfaceScope, type SfDensity } from "../../platform/surface-scope.tsx";
import { SfChevronLeftIcon } from "./icons.ts";

export interface NarrowStackRenderContext {
  readonly pop: () => void;
  readonly push: (item: NarrowStackItem) => void;
  readonly reset: () => void;
  readonly depth: number;
}

export interface NarrowStackItem {
  readonly key: string;
  readonly title?: ReactNode;
  readonly render?: (ctx: NarrowStackRenderContext) => ReactNode;
  readonly node?: ReactNode;
}

export interface NarrowStackHandle {
  push(item: NarrowStackItem): void;
  pop(): boolean;
  reset(): void;
  getDepth(): number;
}

export interface NarrowStackContextValue {
  readonly depth: number;
  readonly canPop: boolean;
  push(item: NarrowStackItem): void;
  pop(): boolean;
  reset(): void;
}

const defaultContextValue: NarrowStackContextValue = {
  depth: 0,
  canPop: false,
  push: () => {},
  pop: () => false,
  reset: () => {},
};

export const NarrowStackContext = createContext<NarrowStackContextValue>(defaultContextValue);

export function useNarrowStack(): NarrowStackContextValue {
  return useContext(NarrowStackContext);
}

export interface NarrowStackProps {
  readonly children?: ReactNode;
  readonly root?: ReactNode | ((ctx: NarrowStackRenderContext) => ReactNode);
  readonly stack?: readonly NarrowStackItem[];
  readonly defaultStack?: readonly NarrowStackItem[];
  readonly onStackChange?: (stack: readonly NarrowStackItem[]) => void;
  readonly header?: ReactNode;
  readonly backLabel?: string;
  readonly backAriaLabel?: string;
  readonly showBack?: boolean;
  readonly gap?: number;
  readonly density?: SfDensity;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly ref?: Ref<NarrowStackHandle>;
}

const ROOT_STACK_KEY = "__root__";

export function NarrowStack(props: NarrowStackProps): ReactElement {
  const scope = useOptionalSurfaceScope();
  const density: SfDensity = props.density ?? scope?.density ?? "compact";
  const [internalStack, setInternalStack] = useState<readonly NarrowStackItem[]>(() => props.defaultStack ?? []);
  const effectiveStack = props.stack ?? internalStack;
  const depth = effectiveStack.length;
  const canPop = depth > 0;

  const effectiveRef = useRef(effectiveStack);
  effectiveRef.current = effectiveStack;
  const onStackChangeRef = useRef(props.onStackChange);
  onStackChangeRef.current = props.onStackChange;

  const viewRef = useRef<HTMLDivElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const mountedOnceRef = useRef(false);
  const lastActionRef = useRef<"push" | "pop" | "reset" | null>(null);

  const commitStack = useCallback((next: readonly NarrowStackItem[]): void => {
    setInternalStack(next);
    onStackChangeRef.current?.(next);
  }, []);

  const push = useCallback(
    (item: NarrowStackItem): void => {
      lastActionRef.current = "push";
      commitStack([...effectiveRef.current, item]);
    },
    [commitStack],
  );

  const pop = useCallback((): boolean => {
    if (effectiveRef.current.length === 0) return false;
    lastActionRef.current = "pop";
    commitStack(effectiveRef.current.slice(0, -1));
    return true;
  }, [commitStack]);

  const reset = useCallback((): void => {
    if (effectiveRef.current.length === 0) return;
    lastActionRef.current = "reset";
    commitStack([]);
  }, [commitStack]);

  const contextValue = useMemo<NarrowStackContextValue>(
    () => ({ depth, canPop, push, pop, reset }),
    [depth, canPop, push, pop, reset],
  );

  useImperativeHandle(
    props.ref,
    () => ({ push, pop, reset, getDepth: () => effectiveRef.current.length }),
    [push, pop, reset],
  );

  const renderCtx: NarrowStackRenderContext = useMemo(
    () => ({ pop, push, reset, depth }),
    [pop, push, reset, depth],
  );

  const top = canPop ? effectiveStack[depth - 1] : undefined;
  const activeKey = top ? top.key : ROOT_STACK_KEY;

  // Focus handoff after stack transitions: never leave focus stranded on unmounted nodes.
  useLayoutEffect(() => {
    if (!mountedOnceRef.current) {
      mountedOnceRef.current = true;
      return;
    }
    const action = lastActionRef.current;
    lastActionRef.current = null;
    if (!action || typeof document === "undefined") return;

    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) {
      if (viewRef.current?.contains(active) || barRef.current?.contains(active)) return;
    }
    const rootEl = viewRef.current?.parentElement ?? viewRef.current;
    if (action === "push") {
      const backBtn = barRef.current?.querySelector<HTMLButtonElement>(".sf-narrow-stack-back");
      if (backBtn) {
        backBtn.focus({ preventScroll: true });
        return;
      }
    }
    const firstInView = rootEl?.querySelector<HTMLElement>(
      'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    (firstInView ?? viewRef.current)?.focus({ preventScroll: true });
  }, [activeKey]);

  let body: ReactNode = null;
  if (top) {
    if (top.render) body = top.render(renderCtx);
    else body = top.node ?? null;
  } else if (typeof props.root === "function") {
    body = props.root(renderCtx);
  } else {
    body = props.root !== undefined ? props.root : props.children;
  }

  const showBack = canPop && props.showBack !== false;
  const gap = props.gap ?? 10;

  return (
    <NarrowStackContext.Provider value={contextValue}>
    <div
      className={["sf-narrow-stack", props.className ?? ""].filter(Boolean).join(" ")}
      data-density={density}
      data-stack-depth={depth}
      style={{ display: "flex", flexDirection: "column", gap, width: "100%", minWidth: 0, ...props.style }}
    >
      {props.header}
      {showBack && (
        <div ref={barRef} className="sf-narrow-stack-bar">
          <button
            type="button"
            className="sf-narrow-stack-back"
            aria-label={props.backAriaLabel ?? "返回上一视图"}
            onClick={pop}
          >
            <SfChevronLeftIcon size={14} />
            <span>{props.backLabel ?? "返回"}</span>
          </button>
          {top?.title !== undefined && top.title !== null && (
            <div className="sf-narrow-stack-title">{top.title}</div>
          )}
        </div>
      )}
      <div
        ref={viewRef}
        className="sf-narrow-stack-view"
        data-stack-key={activeKey}
        style={{ display: "flex", flexDirection: "column", gap }}
        tabIndex={-1}
      >
        {body}
      </div>
    </div>
    </NarrowStackContext.Provider>
  );
}

/** Simple narrow vertical stacking container (flex column, minWidth 0). */
export function NarrowStackList(props: {
  readonly children: ReactNode;
  readonly gap?: number;
  readonly className?: string;
  readonly style?: CSSProperties;
}): ReactElement {
  return (
    <div
      className={["sf-narrow-stack-list", props.className ?? ""].filter(Boolean).join(" ")}
      style={{ display: "flex", flexDirection: "column", gap: props.gap ?? 10, minWidth: 0, width: "100%", ...props.style }}
    >
      {props.children}
    </div>
  );
}
