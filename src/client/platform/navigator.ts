/**
 * Domain navigation port & event bus (`src/client/platform/navigator.ts`, spec `03` §5).
 *
 * SuperFish has no browser URL router; navigation is expressed as typed `SfNavTarget` domain
 * coordinates delivered through a typed `SuperfishNavigator` (`navigate` + `onNavigate`),
 * broadcast over a module `EventTarget` (`sf:navigate` CustomEvent with `detail: target`),
 * and retained in a deep-link queue for KeepAlive or late-mounting pages to consume and ack.
 *
 * Pure TypeScript (`createElement` for the React context provider) — zero host package imports.
 */
import { createContext, createElement, useContext, useEffect, useMemo, type ReactElement, type ReactNode } from "react";
import type { NavigatorPort } from "./ports.ts";

export type SfNavTarget =
  | { type: "home"; focus?: "inbox" | "chat" | "projects"; inboxTab?: string }
  | { type: "project"; key: string; view?: "results" | "workstreams" | "materials" | "sessions" | "goal" | "settings"; krId?: string; botId?: string; workId?: string; versionId?: string; libraryItemId?: string; libraryItemTitle?: string }
  | { type: "artifact"; artifactId: string; versionId?: string; annotationId?: string }
  | { type: "delivery"; projectKey: string; krId: string; deliveryId?: string }
  | { type: "vault-doc"; docId: string; version?: number; line?: number }
  | { type: "memory"; entryId: string }
  | { type: "library-shelf"; segment: "docs" | "memories"; q?: string }
  | { type: "bot"; botId: string; tab?: "overview" | "sessions" | "functions" | "permissions" }
  | { type: "proposal"; proposalId: string; tab?: "evolution" | "self" }
  | { type: "settings"; section: string; anchor?: string }
  | { type: "onboarding-run"; runId: string }
  | { type: "analysis"; groupKind?: string }
  | { type: "session"; sessionId: string; seq?: number };

export type SfNavTargetType = SfNavTarget["type"];

export interface SfNavigateOptions {
  readonly prefer?: "auto" | "dialog" | "float" | "main" | "sidebar-inline";
}

export interface SuperfishNavigator {
  navigate(target: SfNavTarget, opts?: { prefer?: "auto" | "dialog" | "float" | "main" | "sidebar-inline" }): void;
  onNavigate(listener: (target: SfNavTarget) => void): () => void;
}

export type SfNavigatorSurface = "main" | "sidebar" | "right" | "float";

export const SF_NAVIGATE_EVENT = "sf:navigate";
export const SF_MAIN_PANEL_KEY = "superfish";

/** Module-level `EventTarget` broadcasting `sf:navigate` CustomEvents (`detail: target`). */
export const sfNavEventTarget: EventTarget = new EventTarget();

function makeNavigateEvent(target: SfNavTarget): Event {
  if (typeof CustomEvent === "function") {
    return new CustomEvent(SF_NAVIGATE_EVENT, { detail: target });
  }
  const evt = new Event(SF_NAVIGATE_EVENT);
  Object.defineProperty(evt, "detail", { value: target, enumerable: true });
  return evt;
}

/** Subscribe to the global `sf:navigate` CustomEvent bus; returns an unsubscribe function. */
export function onSfNavigateEvent(listener: (target: SfNavTarget) => void): () => void {
  const handler = (evt: Event): void => {
    const detail = (evt as CustomEvent<SfNavTarget>).detail;
    if (detail && typeof detail === "object" && typeof detail.type === "string") listener(detail);
  };
  sfNavEventTarget.addEventListener(SF_NAVIGATE_EVENT, handler);
  return () => sfNavEventTarget.removeEventListener(SF_NAVIGATE_EVENT, handler);
}

function broadcastGlobalNavigate(target: SfNavTarget): void {
  try {
    sfNavEventTarget.dispatchEvent(makeNavigateEvent(target));
  } catch {
    // Event bus dispatch must never break navigation callers.
  }
  if (typeof window !== "undefined" && window !== (sfNavEventTarget as unknown as Window)) {
    try {
      window.dispatchEvent(makeNavigateEvent(target));
    } catch {
      // Window event bridge is optional best-effort fan-out.
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Deep-link pending queue (spec `03` §5.2: read `getPendingDeepLink` then ack clear)
// ──────────────────────────────────────────────────────────────────────────────

const DEEP_LINK_QUEUE_LIMIT = 50;
let deepLinkQueue: SfNavTarget[] = [];
const deepLinkQueueListeners = new Set<() => void>();

function notifyDeepLinkQueue(): void {
  for (const listener of [...deepLinkQueueListeners]) {
    try {
      listener();
    } catch {
      // Subscribers never break queue bookkeeping.
    }
  }
}

export function enqueueDeepLink(target: SfNavTarget): void {
  deepLinkQueue = [...deepLinkQueue.slice(-(DEEP_LINK_QUEUE_LIMIT - 1)), target];
  notifyDeepLinkQueue();
}

export function peekDeepLinkQueue(): readonly SfNavTarget[] {
  return deepLinkQueue;
}

export function getDeepLinkQueueSnapshot(): readonly SfNavTarget[] {
  return deepLinkQueue;
}

export function subscribeDeepLinkQueue(listener: () => void): () => void {
  deepLinkQueueListeners.add(listener);
  return () => {
    deepLinkQueueListeners.delete(listener);
  };
}

/** Peek first pending target of `type` (or overall first when omitted) without removing it. */
export function getPendingDeepLink(type?: SfNavTargetType): SfNavTarget | undefined {
  if (type === undefined) return deepLinkQueue[0];
  return deepLinkQueue.find((item) => item.type === type);
}

/** Acknowledge and clear the first queued item matching `target` (by identity) or `type`. */
export function ackPendingDeepLink(targetOrType: SfNavTarget | SfNavTargetType): void {
  const idx =
    typeof targetOrType === "string"
      ? deepLinkQueue.findIndex((item) => item.type === targetOrType)
      : deepLinkQueue.indexOf(targetOrType);
  if (idx < 0) return;
  deepLinkQueue = [...deepLinkQueue.slice(0, idx), ...deepLinkQueue.slice(idx + 1)];
  notifyDeepLinkQueue();
}

/** Atomically read and remove the first matching pending deep link. */
export function consumePendingDeepLink(type?: SfNavTargetType): SfNavTarget | undefined {
  const target = getPendingDeepLink(type);
  if (target !== undefined) ackPendingDeepLink(target);
  return target;
}

export function clearDeepLinkQueue(): void {
  if (deepLinkQueue.length === 0) return;
  deepLinkQueue = [];
  notifyDeepLinkQueue();
}

// ──────────────────────────────────────────────────────────────────────────────
// Host bridging helpers
// ──────────────────────────────────────────────────────────────────────────────

/** Right-pane content kind string for a domain target (used for `destination: 'float'`). */
export function navTargetToContentKind(target: SfNavTarget): string {
  switch (target.type) {
    case "artifact":
    case "delivery":
      return "superfish-delivery-reader";
    case "home":
      return target.focus === "chat" ? "superfish-one-self" : "superfish-main";
    case "project":
      return target.view === "workstreams" ? "superfish-project-steering" : "superfish-main";
    case "analysis":
      return "superfish-main";
    default:
      return "superfish-main";
  }
}

function contentParamsForTarget(target: SfNavTarget): Record<string, unknown> {
  return { sfNavTarget: target, kind: target.type };
}

function contentKeyForTarget(target: SfNavTarget): string {
  switch (target.type) {
    case "artifact":
      return target.artifactId;
    case "delivery":
      return `${target.projectKey}:${target.krId}:${target.deliveryId ?? ""}`;
    case "project":
      return target.key;
    case "session":
      return target.sessionId;
    case "bot":
      return target.botId;
    default:
      return target.type;
  }
}

function targetNeedsWideMainSurface(target: SfNavTarget): boolean {
  switch (target.type) {
    case "vault-doc":
    case "library-shelf":
    case "onboarding-run":
      return true;
    default:
      return false;
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Default `SuperfishNavigator` implementation bridging `NavigatorPort`
// ──────────────────────────────────────────────────────────────────────────────

export interface CreateSuperfishNavigatorOptions {
  /** Host bridge port (external jumps go through this structural port, never host imports). */
  readonly port?: NavigatorPort;
  /** Container role of this navigator instance (default `'main'`). */
  readonly surface?: SfNavigatorSurface;
  /** Main panel slot key to select when opening in main panel (default `'superfish'`). */
  readonly panelKey?: string;
  /** Shell-level domain handler (e.g. main panel tab switching or inline dialog opening). */
  readonly onNavigate?: (target: SfNavTarget, opts?: SfNavigateOptions) => void;
  /** Queue non-session targets for late-mounting views (default true). */
  readonly enqueueDeepLink?: boolean;
}

export class DefaultSuperfishNavigator implements SuperfishNavigator {
  readonly #listeners = new Set<(target: SfNavTarget) => void>();
  readonly #options: CreateSuperfishNavigatorOptions;
  readonly #panelKey: string;
  #unsubscribePort: (() => void) | null = null;
  #disposed = false;

  constructor(options: CreateSuperfishNavigatorOptions = {}) {
    this.#options = options;
    this.#panelKey = options.panelKey ?? SF_MAIN_PANEL_KEY;
    const port = options.port;
    if (port && typeof port.onNavigate === "function") {
      this.#unsubscribePort = port.onNavigate((target) => {
        if (!this.#disposed) this.#emitLocal(target);
      });
    }
  }

  navigate(
    target: SfNavTarget,
    opts?: { prefer?: "auto" | "dialog" | "float" | "main" | "sidebar-inline" },
  ): void {
    if (this.#disposed) return;
    const prefer = opts?.prefer ?? "auto";
    const port = this.#options.port;
    const surface = this.#options.surface ?? "main";

    try {
      this.#options.onNavigate?.(target, opts);
    } catch {
      // Caller-provided handler failures never break bus fan-out.
    }

    if (port) {
      if (target.type === "session") {
        try {
          port.openSession?.(target.sessionId);
        } catch {
          // External bridge failure must not crash the view.
        }
      } else if (prefer === "float" && typeof port.openContent === "function") {
        const kind = navTargetToContentKind(target);
        try {
          port.openContent(
            kind,
            contentParamsForTarget(target),
            { key: `${kind}:${contentKeyForTarget(target)}`, destination: "float" },
          );
        } catch {
          // Fall through to domain broadcast below.
        }
      } else if (
        prefer === "main"
        || (surface !== "main" && prefer === "auto" && targetNeedsWideMainSurface(target))
      ) {
        try {
          port.selectMainPanel?.(this.#panelKey);
        } catch {
          // Selecting main panel is best-effort.
        }
      }

      if (typeof port.navigate === "function") {
        try {
          port.navigate(target, opts);
        } catch {
          // Bridge navigate failures must not break local subscribers.
        }
      }
    }

    this.#emitLocal(target);
  }

  onNavigate(listener: (target: SfNavTarget) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (this.#unsubscribePort) {
      try {
        this.#unsubscribePort();
      } catch {
        // Unsubscribe is idempotent best-effort.
      }
      this.#unsubscribePort = null;
    }
    this.#listeners.clear();
  }

  #emitLocal(target: SfNavTarget): void {
    if (target.type !== "session" && this.#options.enqueueDeepLink !== false) {
      enqueueDeepLink(target);
    }
    for (const listener of [...this.#listeners]) {
      try {
        listener(target);
      } catch {
        // One listener must never block remaining listeners.
      }
    }
    broadcastGlobalNavigate(target);
  }
}

export function createSuperfishNavigator(options: CreateSuperfishNavigatorOptions = {}): DefaultSuperfishNavigator {
  return new DefaultSuperfishNavigator(options);
}

/** Bridge factory taking `NavigatorPort` directly (Mandate item 4). */
export function createBridgeSuperfishNavigator(
  port: NavigatorPort,
  options?: Omit<CreateSuperfishNavigatorOptions, "port">,
): DefaultSuperfishNavigator {
  return new DefaultSuperfishNavigator({ ...(options ?? {}), port });
}

// ──────────────────────────────────────────────────────────────────────────────
// Default no-op / dev-warning navigator used when no Provider is above
// ──────────────────────────────────────────────────────────────────────────────

export const noopSuperfishNavigator: SuperfishNavigator = Object.freeze({
  navigate(): void {
    // Intentional no-op.
  },
  onNavigate(): () => void {
    return () => {};
  },
});

const warnedFallbackTypes = new Set<string>();

/**
 * Fallback used by `useSuperfishNavigator()` outside any `NavigatorProvider`: never crashes,
 * warns once per target type in non-production runs, and still forwards to the global
 * `sf:navigate` bus and deep-link queue so navigation requests are discoverable.
 */
export const fallbackSuperfishNavigator: SuperfishNavigator = {
  navigate(target: SfNavTarget): void {
    try {
      const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.NODE_ENV;
      if (env !== "production" && !warnedFallbackTypes.has(target.type)) {
        warnedFallbackTypes.add(target.type);
        // eslint-disable-next-line no-console -- intentional one-time development warning
        console.warn(`[SuperFish] NavigatorProvider 未挂载，${target.type} 导航已转发到全局导航事件`);
      }
    } catch {
      // Never throw from diagnostic path.
    }
    if (target.type !== "session") enqueueDeepLink(target);
    broadcastGlobalNavigate(target);
  },
  onNavigate(listener: (target: SfNavTarget) => void): () => void {
    return onSfNavigateEvent(listener);
  },
};

export const NavigatorContext = createContext<SuperfishNavigator>(fallbackSuperfishNavigator);

export function useSuperfishNavigator(): SuperfishNavigator {
  return useContext(NavigatorContext);
}

export interface NavigatorProviderProps {
  /** Direct navigator instance (`<NavigatorProvider value={nav}>`). */
  readonly value?: SuperfishNavigator;
  /** Alias for `value` (`<NavigatorProvider navigator={nav}>`). */
  readonly navigator?: SuperfishNavigator;
  /** Build a domain navigator bridging this external `NavigatorPort`. */
  readonly port?: NavigatorPort;
  readonly surface?: SfNavigatorSurface;
  readonly panelKey?: string;
  readonly children?: ReactNode;
}

export function NavigatorProvider(props: NavigatorProviderProps): ReactElement {
  const inherited = useContext(NavigatorContext);
  const direct = props.value ?? props.navigator;
  const port = props.port;
  const surface = props.surface;
  const panelKey = props.panelKey;

  const bridged = useMemo(() => {
    if (direct || !port) return null;
    return createSuperfishNavigator({ port, surface, panelKey });
  }, [direct, port, surface, panelKey]);

  useEffect(() => {
    return () => {
      bridged?.dispose();
    };
  }, [bridged]);

  const resolved: SuperfishNavigator = direct ?? bridged ?? inherited;
  return createElement(NavigatorContext.Provider, { value: resolved }, props.children ?? null);
}
