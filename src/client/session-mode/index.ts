/**
 * Session mode entry: native session context-menu contribution + keyed icon + shell.overlay host.
 *
 * The menu contribution waits for the host's `contextMenus` service through the native
 * `ctx.inject(["contextMenus"], inner => inner.effect(...))` seam. ui-context-menu may activate
 * after SuperFish; the callback runs when the service is provided, and its effect withdraws the
 * contribution before a hot remount so re-registration never duplicates the contribution id.
 * Hosts without `ctx.inject` keep the synchronous lookup for compatibility; older hosts without
 * the `contextMenus` service still mount the icon and overlay host.
 *
 * Registration is completely isolated per step and returns one idempotent disposer so
 * `registerNativeSlots`'s `attemptSub` / `ctx.effect` lifecycle releases the menu contribution
 * and both slot registrations before any HMR re-registration, avoiding duplicate-id failures.
 */
import { SessionModeMenuIcon } from "./SessionModeMenuIcon.tsx";
import { SessionModeDialogHost } from "./SessionModeDialogHost.tsx";
import { openSessionModeDialog } from "./store.ts";

export const SESSION_MODE_MENU_ID = "superfish.session-mode";
export const SESSION_MODE_ICON_KEY = "superfish.session-mode";
export const SESSION_MODE_ACTION_ID = "session-mode";
export const SESSION_MODE_HOST_ID = "superfish-session-mode-host";
export const SESSION_MODE_MENU_ORDER = 700;

interface SlotsLike {
  inject?: (name: string, factory: () => unknown) => unknown;
  register?: (options: Record<string, unknown>, component: unknown) => unknown;
}

interface ContextMenuTargetLike {
  readonly sessionId?: unknown;
  readonly displayTitle?: unknown;
}

interface ContextMenuAction {
  readonly id: string;
  readonly label: string;
  readonly icon: { readonly key: string };
  readonly afterContent: true;
  readonly separatorBefore: true;
  readonly run: () => void;
}

interface ContextMenuContribution {
  readonly id: string;
  readonly target: "session";
  readonly order: number;
  readonly resolve: (target: ContextMenuTargetLike, signal?: AbortSignal) => readonly ContextMenuAction[];
}

interface ContextMenusLike {
  register?: (contribution: ContextMenuContribution) => unknown;
}

interface ContextLike {
  readonly slots?: SlotsLike;
  get?: (name: string) => unknown;
  inject?: (deps: readonly string[], callback: (inner: unknown) => unknown) => unknown;
  effect?: (callback: () => Disposer | void, label?: string) => unknown;
}

interface DisposableFiber {
  dispose?: () => unknown;
}

type Disposer = () => void;

const activeByCtx = new WeakMap<object, Disposer>();

function oneShot(fn: Disposer): Disposer {
  let called = false;
  return () => {
    if (called) return;
    called = true;
    try {
      fn();
    } catch {
      /* a disposer must never throw */
    }
  };
}

function registerSlot(
  slots: SlotsLike | undefined,
  slotName: string,
  options: Record<string, unknown>,
  component: unknown,
  disposers: Disposer[],
): void {
  if (!slots || typeof slots.inject !== "function") return;
  try {
    let inner: unknown;
    const outer = slots.inject(slotName, () => {
      try {
        if (typeof slots.register !== "function") return undefined;
        inner = slots.register(options, component);
        return inner;
      } catch {
        return undefined;
      }
    });
    const chosen = typeof outer === "function" ? outer : inner;
    if (typeof chosen === "function") disposers.push(chosen as Disposer);
  } catch {
    /* a single missing slot seat must not block the rest */
  }
}

function readContextMenus(ctx: object): ContextMenusLike | undefined {
  try {
    const getter = (ctx as { get?: (name: string) => unknown }).get;
    if (typeof getter !== "function") return undefined;
    const service = getter.call(ctx, "contextMenus");
    if (!service || typeof service !== "object") return undefined;
    return service as ContextMenusLike;
  } catch {
    return undefined;
  }
}

function createContribution(isAlive: () => boolean): ContextMenuContribution {
  return {
    id: SESSION_MODE_MENU_ID,
    target: "session",
    order: SESSION_MODE_MENU_ORDER,
    resolve: (target: ContextMenuTargetLike) => {
      // The host registry already unwraps `{ kind, value }` and passes the session value here.
      const sessionId = typeof target?.sessionId === "string" ? target.sessionId.trim() : "";
      if (!sessionId) return [];
      const displayTitle = typeof target?.displayTitle === "string" ? target.displayTitle : "";
      return [{
        id: SESSION_MODE_ACTION_ID,
        label: "会话模式",
        icon: { key: SESSION_MODE_ICON_KEY },
        afterContent: true,
        separatorBefore: true,
        run: () => {
          if (!isAlive()) return;
          openSessionModeDialog({ hostSessionId: sessionId, displayTitle });
        },
      }];
    },
  };
}

/** Attach the menu contribution to one live contextMenus service. Returns its withdrawer. */
function attachContextMenu(menuCtx: object): Disposer | null {
  const menus = readContextMenus(menuCtx);
  if (!menus || typeof menus.register !== "function") return null;
  let alive = true;
  let unregister: unknown;
  try {
    unregister = menus.register.call(menus, createContribution(() => alive));
  } catch {
    return null;
  }
  return oneShot(() => {
    alive = false;
    if (typeof unregister === "function") (unregister as Disposer)();
  });
}

export function registerSessionModeMenu(ctx: unknown): () => void {
  if (!ctx || typeof ctx !== "object") return () => {};
  const key = ctx as object;
  const existing = activeByCtx.get(key);
  if (existing) return existing;

  const disposers: Disposer[] = [];
  const ctxLike = ctx as ContextLike;
  const slots = ctxLike.slots;

  registerSlot(slots, "contextMenu.icon", { name: "contextMenu.icon", key: SESSION_MODE_ICON_KEY }, SessionModeMenuIcon, disposers);
  registerSlot(
    slots,
    "shell.overlay",
    { name: "shell.overlay", id: SESSION_MODE_HOST_ID },
    SessionModeDialogHost,
    disposers,
  );

  let disposed = false;
  const mountMenu = (menuCtx: object): Disposer | null => {
    if (disposed) return null;
    const release = attachContextMenu(menuCtx);
    if (release) disposers.push(release);
    return release;
  };

  if (typeof ctxLike.inject === "function") {
    // Native Cordis seam: wait for the service, and let the inner fiber own the contribution's
    // lifetime so withdrawing or remounting ui-context-menu cleanly withdraws and re-adds it.
    try {
      const fiber = ctxLike.inject(["contextMenus"], (inner: unknown) => {
        if (disposed) return undefined;
        const menuCtx = inner && typeof inner === "object" ? (inner as object) : key;
        const effect = (menuCtx as { effect?: ContextLike["effect"] }).effect;
        if (typeof effect === "function") {
          try {
            effect.call(menuCtx, () => mountMenu(menuCtx) ?? undefined, "dsh-superfish: session-mode context menu");
            return undefined;
          } catch {
            /* inner fiber not live: attach directly if the service is actually readable */
          }
        }
        mountMenu(menuCtx);
        return undefined;
      });
      if (typeof fiber === "function") {
        disposers.push(oneShot(fiber as Disposer));
      } else if (fiber && typeof fiber === "object" && typeof (fiber as DisposableFiber).dispose === "function") {
        const disposable = fiber as { dispose: () => unknown };
        disposers.push(() => {
          try {
            const result = disposable.dispose();
            if (result && typeof (result as PromiseLike<unknown>).then === "function") {
              void Promise.resolve(result).then(() => {}, () => {});
            }
          } catch {
            /* already disposed */
          }
        });
      }
    } catch {
      /* optional menu service: keep slots */
    }
  } else {
    // Legacy host without the Cordis inject seam: one direct lookup, exactly as before.
    mountMenu(key);
  }

  const dispose: Disposer = () => {
    if (disposed) return;
    disposed = true;
    for (const d of [...disposers].reverse()) {
      try {
        d();
      } catch {
        /* keep disposing the rest */
      }
    }
    disposers.length = 0;
    activeByCtx.delete(key);
  };
  activeByCtx.set(key, dispose);
  return dispose;
}

export { SessionModeDialogHost } from "./SessionModeDialogHost.tsx";
export { SessionModeDialog } from "./SessionModeDialog.tsx";
export { SessionModeMenuIcon } from "./SessionModeMenuIcon.tsx";
export {
  closeSessionModeDialog,
  getSessionModeRequest,
  openSessionModeDialog,
  subscribeSessionMode,
} from "./store.ts";
export type { SessionModeDialogRequest } from "./store.ts";
export {
  SESSION_MODE_MESSAGES,
  findHostSessionRow,
  resolveHostSessionForMode,
  sanitizeSessionModeError,
} from "./resolve.ts";
export type { ResolvedHostSession, SessionLedgerRow, SessionResolveOutcome } from "./resolve.ts";
