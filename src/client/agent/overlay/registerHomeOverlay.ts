/**
 * Slot registration entry for the One Self companion orb (`shell.overlay`) and
 * right-sidebar 「她」 tab (`sidebar.right.pane.tab` + `sidebar.right.pane.tab.title`
 * + `sidebarRightTabs.register`).
 *
 * Zero module-level side effects: runs ONLY when `registerHomeOverlay(ctx)` is called by PM.
 * Every `ctx.slots.inject` callback body is wrapped in `try/catch` and returns an idempotent disposer.
 */
import { createElement, type ReactElement } from "react";
import { SfSurfaceScope } from "../../platform/surface-scope.tsx";
import { CompanionOrb, SelfSideTabView } from "./CompanionOrb.tsx";
import type { PortableSourceRef } from "../types.ts";

interface SlotsLike {
  inject?(name: string, factory: () => unknown): unknown;
  register?(options: Record<string, unknown>, component: unknown): unknown;
}

export interface HomeOverlayContextLike {
  readonly slots?: SlotsLike;
  get?(name: string): unknown;
  effect?(fn: () => (() => void) | void, label?: string): void;
}

export interface RegisterHomeOverlayOptions {
  readonly apiBase?: string;
  readonly onOpenSource?: (source: PortableSourceRef) => void;
  readonly openSession?: (sessionId: string) => void;
  readonly onOpenHome?: () => void;
}

export const COMPANION_OVERLAY_ID = "superfish.companion-orb";
export const SELF_SIDE_TAB_ID = "superfish-one-self";
export const SELF_SIDE_TAB_KIND = "superfish-self";

function safeCall(fn: () => unknown): unknown {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function makeIdempotentDisposer(raw: unknown): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (typeof raw === "function") {
      safeCall(() => (raw as () => unknown)());
    }
  };
}

function safeInject(
  slots: SlotsLike | undefined,
  slotName: string,
  registerOptions: Record<string, unknown>,
  component: unknown,
  track: (d: () => void) => void,
): void {
  if (!slots || typeof slots.inject !== "function") return;
  try {
    const outer = slots.inject(slotName, () => {
      try {
        if (typeof slots.register !== "function") return () => {};
        if (!registerOptions || typeof registerOptions !== "object") return () => {};
        const inner = slots.register(registerOptions, component);
        return makeIdempotentDisposer(inner);
      } catch {
        return () => {};
      }
    });
    track(makeIdempotentDisposer(outer));
  } catch {
    // Host does not declare this seat — no-op.
  }
}

function buildComponents(options?: RegisterHomeOverlayOptions): {
  OrbOverlay: () => ReactElement;
  SideTabBody: () => ReactElement;
  SideTabTitle: () => ReactElement;
} {
  const openSessionFallback = (sessionId: string): void => {
    if (options?.openSession) {
      options.openSession(sessionId);
    }
  };

  const OrbOverlay = (): ReactElement =>
    createElement(SfSurfaceScope, {
      density: "compact",
      zone: "home",
      surface: "overlay",
      children: createElement(CompanionOrb, {
        apiBase: options?.apiBase,
        containerMode: "fixed",
        onOpenSource: options?.onOpenSource,
        onOpenSession: openSessionFallback,
      }),
    });

  const SideTabBody = (): ReactElement =>
    createElement(SfSurfaceScope, {
      density: "compact",
      zone: "home",
      surface: "panel",
      children: createElement(SelfSideTabView, {
        apiBase: options?.apiBase,
        onOpenSource: options?.onOpenSource,
        onOpenHome: options?.onOpenHome,
      }),
    });

  const SideTabTitle = (): ReactElement => createElement("span", null, "她");

  return { OrbOverlay, SideTabBody, SideTabTitle };
}

export function registerHomeOverlay(
  ctx: HomeOverlayContextLike | null | undefined,
  options?: RegisterHomeOverlayOptions,
): () => void {
  const disposers: Array<() => void> = [];
  let disposed = false;

  const disposeAll = makeIdempotentDisposer(() => {
    if (disposed) return;
    disposed = true;
    for (const d of [...disposers].reverse()) {
      try {
        d();
      } catch {
        // Never throw from disposer.
      }
    }
    disposers.length = 0;
  });
  const track = (d: () => void): void => {
    if (disposed) d();
    else disposers.push(d);
  };

  if (!ctx || typeof ctx !== "object") return disposeAll;

  const { OrbOverlay, SideTabBody, SideTabTitle } = buildComponents(options);
  const slots = ctx.slots;

  // 1. `shell.overlay` — companion orb floating over viewport.
  safeInject(
    slots,
    "shell.overlay",
    { name: "shell.overlay", id: COMPANION_OVERLAY_ID },
    OrbOverlay,
    track,
  );

  // 2. Right-sidebar 「她」 tab type + body + title seats.
  const tabsRegistry = (() => {
    const direct = (ctx as Record<string, unknown>)["sidebarRightTabs"];
    if (direct && typeof direct === "object") return direct as Record<string, unknown>;
    if (typeof ctx.get === "function") {
      const got = safeCall(() => ctx.get!("sidebarRightTabs"));
      if (got && typeof got === "object") return got as Record<string, unknown>;
    }
    return undefined;
  })();

  if (tabsRegistry && typeof tabsRegistry["register"] === "function") {
    const regFn = tabsRegistry["register"] as (def: Record<string, unknown>) => unknown;
    const raw = safeCall(() =>
      regFn.call(tabsRegistry, {
        id: SELF_SIDE_TAB_ID,
        kind: SELF_SIDE_TAB_KIND,
        title: () => "她",
        keepMounted: true,
        guide: [
          {
            id: SELF_SIDE_TAB_ID,
            order: 5,
            title: () => "她",
            description: () => "和超级肥鱼随身短聊，查看她在做什么",
          },
        ],
      }),
    );
    track(makeIdempotentDisposer(raw));
  }

  safeInject(
    slots,
    "sidebar.right.pane.tab",
    { name: "sidebar.right.pane.tab", key: SELF_SIDE_TAB_ID },
    SideTabBody,
    track,
  );

  safeInject(
    slots,
    "sidebar.right.pane.tab.title",
    { name: "sidebar.right.pane.tab.title", key: SELF_SIDE_TAB_ID },
    SideTabTitle,
    track,
  );

  return disposeAll;
}
