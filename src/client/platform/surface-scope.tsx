/**
 * `<SfSurfaceScope>` dual-shape container (`src/client/platform/surface-scope.tsx`).
 *
 * Spec `03` §3.2:
 *  - Root classes `sf-root sf-surface-scope sf-atlas` (+ `sf-app-shell` only when `appShell`).
 *  - `container-name: sf; container-type: inline-size` (never `size`), `height: auto` unless app shell.
 *  - `--sf-height` updated via ResizeObserver (`800px` default before measurement).
 *  - Theme resolved from `theme` prop, three-state `themeMode`, or host DOM (`data-theme`, `class`,
 *    `data-ds-dark-theme`, `data-ds-theme-source`, `colorScheme`, `matchMedia`) via MutationObserver,
 *    carried by CSS variables (`tokensToCssVars`) so sidebars, portals and `shell.overlay` all turn dark.
 *  - Idempotent single `<style data-sf-surface-styles="v3">` injection (ref-counted, reused).
 *  - Provides surface density/zone/container context and `NavigatorProvider` to deep children.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
  type Ref,
} from "react";
import {
  resolvePalette,
  tokensToCssVars,
  type ThemeMode,
  type ZoneId,
} from "../theme.ts";
import type { HostThemeSourceLike } from "./ports.ts";
import { acquireSurfaceStyles, releaseSurfaceStyles } from "./surface-styles.ts";
import { NavigatorProvider, useSuperfishNavigator, type SuperfishNavigator } from "./navigator.ts";

export type SfDensity = "full" | "compact";
export type SfZone = "home" | "projects" | "library" | "bots" | "evolution" | "settings";
export type SfSurfaceKind = "panel" | "card" | "overlay" | "dialog";

export interface SfSurfaceScopeProps {
  /** `full` = wide L2 multi-column view; `compact` = narrow sidebar/right-pane view. Default `'full'`. */
  readonly density?: SfDensity;
  /** Accent zone (`home` / `projects` / `library` / `bots` / `evolution` / `settings`). Default `'home'`. */
  readonly zone?: SfZone;
  /** Explicit resolved light/dark override; omitted follows `themeMode` and host DOM theme. */
  readonly theme?: "light" | "dark";
  /** Optional three-state setting override (`auto` follows host dark detection). */
  readonly themeMode?: ThemeMode;
  /** Only `true` enables `height: 100%; overflow: hidden` application-shell behavior. */
  readonly appShell?: boolean;
  /** Container kind for inner primitives (`panel` | `card` | `overlay` | `dialog`). Default `'panel'`. */
  readonly surface?: SfSurfaceKind;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly ref?: Ref<HTMLDivElement>;
  /** Optional host theme port (`ports.ts` structural subscription) for `auto` theme mode. */
  readonly themePort?: HostThemeSourceLike | null;
  /** Optional domain navigator injected into children via `NavigatorProvider`. */
  readonly navigator?: SuperfishNavigator;
  readonly children: ReactNode;
}

export interface SfSurfaceScopeContextValue {
  readonly density: SfDensity;
  readonly zone: SfZone;
  readonly surface: SfSurfaceKind;
  readonly resolvedTheme: "light" | "dark";
  readonly themeMode: ThemeMode;
}

export const SurfaceScopeContext = createContext<SfSurfaceScopeContextValue | null>(null);

export const DEFAULT_SURFACE_SCOPE_CONTEXT: SfSurfaceScopeContextValue = Object.freeze({
  density: "full",
  zone: "home",
  surface: "panel",
  resolvedTheme: "light",
  themeMode: "auto",
});

/** Nearest surface scope context, or `null` when rendered outside any scope. */
export function useOptionalSurfaceScope(): SfSurfaceScopeContextValue | null {
  return useContext(SurfaceScopeContext);
}

/** Nearest surface scope context (falls back to sensible defaults outside a scope). */
export function useSurfaceScope(): SfSurfaceScopeContextValue {
  return useContext(SurfaceScopeContext) ?? DEFAULT_SURFACE_SCOPE_CONTEXT;
}

/** Map `SfZone` (`home`/`library` extended) onto the five legacy palette accent families. */
export function zoneToThemeZone(zone: SfZone): ZoneId {
  switch (zone) {
    case "projects":
      return "warroom";
    case "library":
      return "brain";
    case "bots":
      return "beings";
    case "evolution":
      return "evolution";
    case "settings":
      return "system";
    case "home":
    default:
      return "warroom";
  }
}

/** Detect DSH host dark mode from DOM attributes, classes and media query (SSR-safe). */
export function readHostDarkFromDom(doc?: Document | null): boolean {
  const d = doc ?? (typeof document !== "undefined" ? document : null);
  if (!d) return false;
  const docEl = d.documentElement;
  const body = d.body;

  const docTheme = docEl?.getAttribute("data-theme");
  if (docTheme === "light") return false;
  if (docTheme === "dark") return true;

  const bodyTheme = body?.getAttribute("data-theme");
  if (bodyTheme === "light") return false;
  if (bodyTheme === "dark") return true;

  if (docEl?.classList.contains("dark")) return true;
  if (body?.classList.contains("dark")) return true;
  if (docEl?.classList.contains("light") || body?.classList.contains("light")) {
    const src = docEl?.getAttribute("data-ds-theme-source");
    if (src !== "dark" && !body?.hasAttribute("data-ds-dark-theme")) return false;
  }

  const dsSource = docEl?.getAttribute("data-ds-theme-source");
  if (dsSource === "light" || dsSource === "dark") {
    if (dsSource === "light") return false;
    if (dsSource === "dark") return true;
  }
  const colorScheme = docEl?.style?.colorScheme;
  if (colorScheme === "light") return false;
  if (colorScheme === "dark") return true;
  if (body?.hasAttribute("data-ds-dark-theme")) return true;

  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    try {
      return window.matchMedia("(prefers-color-scheme: dark)").matches;
    } catch {
      return false;
    }
  }
  return false;
}

function readThemePortTheme(port: HostThemeSourceLike | null | undefined): "light" | "dark" | null {
  if (!port) return null;
  try {
    const snap = port.getSnapshot?.();
    if (snap?.theme === "light" || snap?.theme === "dark") return snap.theme;
    if (typeof snap?.dark === "boolean") return snap.dark ? "dark" : "light";
    const theme = port.getTheme?.();
    if (theme === "light" || theme === "dark") return theme;
    const isDark = port.isDark?.();
    if (typeof isDark === "boolean") return isDark ? "dark" : "light";
  } catch {
    return null;
  }
  return null;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
  } else {
    (ref as { current: T | null }).current = value;
  }
}

export function SfSurfaceScope(props: SfSurfaceScopeProps): ReactElement {
  const inherited = useContext(SurfaceScopeContext);
  const inheritedNavigator = useSuperfishNavigator();

  const density: SfDensity = props.density ?? inherited?.density ?? "full";
  const zone: SfZone = props.zone ?? inherited?.zone ?? "home";
  const surface: SfSurfaceKind = props.surface ?? (props.appShell ? "panel" : inherited?.surface ?? "panel");
  const themeMode: ThemeMode = props.themeMode ?? inherited?.themeMode ?? "auto";
  const themePort = props.themePort ?? null;
  const explicitTheme = props.theme ?? null;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [domDark, setDomDark] = useState<boolean>(() => readHostDarkFromDom());
  const [portTheme, setPortTheme] = useState<"light" | "dark" | null>(() => readThemePortTheme(themePort));

  // 1. Idempotent ref-counted `<style data-sf-surface-styles="v3">` injection.
  useEffect(() => {
    const doc = typeof document !== "undefined" ? document : null;
    acquireSurfaceStyles(doc);
    return () => releaseSurfaceStyles(doc);
  }, []);

  // 2. Host theme observation (documentElement data-theme/class, body attributes, media query, theme port).
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = (): void => {
      setDomDark(readHostDarkFromDom(document));
      setPortTheme(readThemePortTheme(themePort));
    };
    sync();

    let bodyObs: MutationObserver | null = null;
    let docObs: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      if (document.documentElement) {
        docObs = new MutationObserver(sync);
        docObs.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ["data-theme", "class", "data-ds-theme-source", "style"],
        });
      }
      if (document.body) {
        bodyObs = new MutationObserver(sync);
        bodyObs.observe(document.body, {
          attributes: true,
          attributeFilter: ["data-ds-dark-theme", "data-theme", "class"],
        });
      }
    }

    let mq: MediaQueryList | null = null;
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      try {
        mq = window.matchMedia("(prefers-color-scheme: dark)");
      } catch {
        mq = null;
      }
    }
    if (mq) {
      if (typeof mq.addEventListener === "function") mq.addEventListener("change", sync);
      else if (typeof mq.addListener === "function") mq.addListener(sync);
    }

    let unsubscribePort: (() => void) | undefined;
    if (themePort) {
      const fn = themePort.subscribe ?? themePort.subscribeTheme;
      if (typeof fn === "function") {
        try {
          const unsub = fn.call(themePort, () => {
            setPortTheme(readThemePortTheme(themePort));
          });
          if (typeof unsub === "function") unsubscribePort = unsub;
        } catch {
          unsubscribePort = undefined;
        }
      }
    }

    return () => {
      docObs?.disconnect();
      bodyObs?.disconnect();
      if (mq) {
        if (typeof mq.removeEventListener === "function") mq.removeEventListener("change", sync);
        else if (typeof mq.removeListener === "function") mq.removeListener(sync);
      }
      unsubscribePort?.();
    };
  }, [themePort]);

  // 3. `--sf-height` measurement via ResizeObserver (with window resize fallback).
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const writeHeight = (height: number): void => {
      if (Number.isFinite(height) && height > 0) {
        el.style.setProperty("--sf-height", `${Math.round(height)}px`);
      }
    };
    writeHeight(el.getBoundingClientRect().height);

    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver((entries) => {
        const first = entries[0];
        writeHeight(first ? first.contentRect.height : el.getBoundingClientRect().height);
      });
      observer.observe(el);
    }
    const onWindowResize = (): void => writeHeight(el.getBoundingClientRect().height);
    window.addEventListener("resize", onWindowResize);

    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", onWindowResize);
    };
  }, []);

  const resolvedTheme: "light" | "dark" =
    explicitTheme
    ?? (themeMode === "light" ? "light" : themeMode === "dark" ? "dark" : portTheme ?? (domDark ? "dark" : "light"));

  const palette = useMemo(() => resolvePalette(resolvedTheme, resolvedTheme === "dark"), [resolvedTheme]);
  const mergedStyle = useMemo<CSSProperties>(
    () =>
      ({
        ...tokensToCssVars(palette, zoneToThemeZone(zone)),
        "--sf-r-panel": "8px",
        "--sf-r-ctrl": "6px",
        "--sf-height": "800px",
        ...(props.style ?? {}),
      }) as CSSProperties,
    [palette, zone, props.style],
  );

  const contextValue = useMemo<SfSurfaceScopeContextValue>(
    () => ({ density, zone, surface, resolvedTheme, themeMode }),
    [density, zone, surface, resolvedTheme, themeMode],
  );

  const setRefs = useCallback(
    (node: HTMLDivElement | null): void => {
      rootRef.current = node;
      assignRef(props.ref, node);
    },
    [props.ref],
  );

  const className = [
    "sf-root",
    "sf-surface-scope",
    "sf-atlas",
    props.appShell ? "sf-app-shell" : "",
    props.className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const navigatorValue = props.navigator ?? inheritedNavigator;

  return (
    <SurfaceScopeContext.Provider value={contextValue}>
      <NavigatorProvider value={navigatorValue}>
        <div
          ref={setRefs}
          className={className}
          data-density={density}
          data-zone={zone}
          data-surface={surface}
          data-theme={resolvedTheme}
          data-compact={density === "compact" ? "true" : undefined}
          style={mergedStyle}
        >
          {props.children}
        </div>
      </NavigatorProvider>
    </SurfaceScopeContext.Provider>
  );
}
