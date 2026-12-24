/**
 * Local structural host ports (`src/client/platform/ports.ts`).
 *
 * Zero `@deepseek-ai/*` imports (including type-only imports) and zero storage/host backend
 * imports. Every host service or slot owner shape used by shell primitives is declared here as
 * a minimal local duck-typed interface aligned with `src/client/index.tsx` and host 0.4 sources.
 *
 * Only React type imports and local client type imports are used (erased at compile time).
 */
import type { SfNavTarget, SuperfishNavigator } from "./navigator.ts";

// ──────────────────────────────────────────────────────────────────────────────
// Slots / Cordis client context shapes (aligned with src/client/index.tsx)
// ──────────────────────────────────────────────────────────────────────────────

export interface SlotsServiceLike {
  register(options: Record<string, unknown>, component: unknown): () => void;
  inject(slotName: string, factory: () => unknown): () => void;
}

/** Alias matching existing `SlotsPort` naming in `src/client/index.tsx`. */
export type SlotsPortLike = SlotsServiceLike;

export interface UiWorkspaceServiceLike {
  openSession?(target: string): void;
  startSession?(workspaceId?: string, options?: Record<string, unknown>): void;
}

export interface LayoutServiceLike {
  selectPanel?(panelId: string | null): void;
  readonly panelInfo?: unknown;
}

export interface ActionCardsServiceLike {
  register?(descriptor: {
    readonly action: string;
    readonly locale: string;
    readonly Body: unknown;
  }): () => void;
}

export interface ClientActionCardsPortLike {
  register?(descriptor: Record<string, unknown>): () => void;
}

export interface ClientContextLike {
  readonly slots: SlotsServiceLike;
  get?(name: string): unknown;
  effect?(callback: () => (() => void) | void, label?: string): void;
  inject?(deps: readonly string[], callback: (inner: ClientContextLike) => void): void;
}

// ──────────────────────────────────────────────────────────────────────────────
// Sidebar-right / conversation input / webServer / present local duck types
// ──────────────────────────────────────────────────────────────────────────────

export interface SidebarRightServiceLike {
  openContent(
    kind: string,
    content?: unknown,
    options?: { key?: string; destination?: "sidebar" | "float" },
  ): void;
  openResource(
    address: string,
    options?: {
      kind?: string;
      params?: Record<string, unknown>;
      destination?: "sidebar" | "float";
    },
  ): void;
  openTab?(id: string, options?: Record<string, unknown>): void;
}

export interface SidebarRightTabsServiceLike {
  register?(definition: Record<string, unknown>): () => void;
}

export interface ConversationInputServiceLike {
  for(ctxOrSession: unknown): { setDraft(text: string): void; getDraft?(): string };
}

export interface WebServerRouteOptionsLike {
  readonly kind: "exact" | "prefix";
  readonly path: string;
  readonly handler: (req: unknown, res: unknown, peer?: unknown) => unknown;
  readonly auth?: "anonymous" | "required" | "deny";
}

export interface WebServerServiceLike {
  register(route: WebServerRouteOptionsLike): () => void;
}

export type PresentActionLike = "open" | "reveal";

export interface PresentOutcomeLike {
  readonly kind: string;
  readonly failure?: string;
}

/** Native presented-file opening port (aligned with host presented-open controller shape). */
export interface PresentPort {
  open?(
    sessionId: string,
    seq: number,
    index: number,
    action?: PresentActionLike,
    application?: string,
  ): Promise<PresentOutcomeLike | unknown> | unknown;
  openPresented?(
    sessionId: string,
    seq: number,
    index: number,
    action?: PresentActionLike,
    application?: string,
  ): Promise<PresentOutcomeLike | unknown> | unknown;
  openUrl?(actionUrl: string, action?: PresentActionLike, application?: string): Promise<unknown> | unknown;
  presentFile?(actionUrl: string, options?: { action?: PresentActionLike; application?: string }): Promise<unknown> | unknown;
}

export type PresentServiceLike = PresentPort;

/** Owner props delivered by deliverables file action slots. */
export interface PresentedFileActionsOwnerPropsLike {
  readonly actionUrl: string;
  readonly available: boolean;
  readonly pending: boolean;
  onAction(action: string, application?: string): void;
}

export type DeliverablesFileActionsOwnerLike = PresentedFileActionsOwnerPropsLike;

// ──────────────────────────────────────────────────────────────────────────────
// Host theme subscription port (optional adapter for theme services)
// ──────────────────────────────────────────────────────────────────────────────

export type HostThemeName = "light" | "dark";
export type HostThemePreference = "light" | "dark" | "auto";

export interface HostThemeSnapshotLike {
  readonly theme?: HostThemeName;
  readonly dark?: boolean;
  readonly mode?: HostThemePreference;
}

export interface HostThemeSourceLike {
  getSnapshot?(): HostThemeSnapshotLike | undefined;
  getTheme?(): HostThemePreference | undefined;
  isDark?(): boolean | undefined;
  subscribe?(listener: (theme?: HostThemeName) => void): () => void;
  subscribeTheme?(listener: (theme: HostThemeName) => void): () => void;
}

export type ThemePortLike = HostThemeSourceLike;

// ──────────────────────────────────────────────────────────────────────────────
// Domain navigation host bridge port (`NavigatorPort`)
// ──────────────────────────────────────────────────────────────────────────────

export type SfNavigatePreferLike = "auto" | "dialog" | "float" | "main" | "sidebar-inline";

/**
 * External navigation bridge implemented over host structural services.
 * `SuperfishNavigator` (domain bus + deep-link queue) delegates host-level jumps here so
 * neither `navigator.ts` nor `ports.ts` ever imports host packages.
 */
export interface NavigatorPort {
  /** Open a native DSH conversation (`uiWorkspace.openSession`). */
  openSession?(sessionId: string): void;
  /** Select a main panel by its `main` slot key (`layout.selectPanel`). */
  selectMainPanel?(panelKey: string): void;
  /** Open right-side content docked or in a floating window (`sidebarRight.openContent`). */
  openContent?(
    kind: string,
    content?: unknown,
    options?: { key?: string; destination?: "sidebar" | "float" },
  ): void;
  /** Open a resource by address in right-side or float (`sidebarRight.openResource`). */
  openResource?(
    address: string,
    options?: { kind?: string; params?: Record<string, unknown>; destination?: "sidebar" | "float" },
  ): void;
  /** Optional direct domain navigation handler (shell/main panel controller). */
  navigate?(target: SfNavTarget, opts?: { prefer?: SfNavigatePreferLike }): void;
  /** Optional subscription to external navigation requests entering this port. */
  onNavigate?(listener: (target: SfNavTarget) => void): () => void;
  /** Optional direct bridge to a full domain navigator. */
  readonly navigator?: SuperfishNavigator;
}

/**
 * Build a `NavigatorPort` from a Cordis-like client context (`ctx.get(...)` lazy probing).
 * All lookups are lazy per call and guarded so missing optional services never throw.
 */
export function createNavigatorPortFromContext(
  ctx: { get?(name: string): unknown } | null | undefined,
  options?: { panelKey?: string },
): NavigatorPort {
  const panelKey = options?.panelKey ?? "superfish";
  const getService = (name: string): Record<string, unknown> | undefined => {
    try {
      const svc = typeof ctx?.get === "function" ? ctx.get(name) : undefined;
      return svc !== null && typeof svc === "object" ? (svc as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };

  return {
    openSession(sessionId: string): void {
      const ws = getService("uiWorkspace");
      const fn = ws?.["openSession"];
      if (typeof fn === "function") {
        try {
          fn.call(ws, sessionId);
        } catch {
          // Navigation failure must never crash the caller surface.
        }
      }
    },
    selectMainPanel(key: string): void {
      const layout = getService("layout");
      const fn = layout?.["selectPanel"];
      if (typeof fn === "function") {
        try {
          fn.call(layout, key);
        } catch {
          // Unregistered panel key must not crash the caller.
        }
      }
    },
    openContent(kind, content, opts): void {
      const sr = getService("sidebarRight");
      const fn = sr?.["openContent"];
      if (typeof fn === "function") {
        try {
          fn.call(sr, kind, content, opts);
        } catch {
          // Optional service fallback handled by caller.
        }
      }
    },
    openResource(address, opts): void {
      const sr = getService("sidebarRight");
      const fn = sr?.["openResource"];
      if (typeof fn === "function") {
        try {
          fn.call(sr, address, opts);
        } catch {
          // Optional service fallback handled by caller.
        }
      }
    },
  };
}
