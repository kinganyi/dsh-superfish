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
import { createNavigatorPortFromContext, type NavigatorPort } from "../../platform/ports.ts";
import { createSuperfishNavigator, SF_MAIN_PANEL_KEY, type SfNavTarget } from "../../platform/navigator.ts";
import { getActiveHostDraftWriter, getHostSessionOpener } from "../../forward/hostDraftWriter.ts";
import { CompanionOrb, SelfSideTabView, resolveCompanionSourceTarget } from "./CompanionOrb.tsx";
import { useOrbVisible } from "./orbVisibility.ts";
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

export interface CompanionSourceDefaultDeps {
  /** Returns true when the host session was actually opened; false triggers the fallback opener. */
  readonly openSessionInHost?: (sessionId: string) => boolean;
  readonly openExternalUrl?: (url: string) => void;
}

function broadcastAndRevealTarget(target: SfNavTarget, hostPort: NavigatorPort): void {
  // Step 1: emit domain navigation (enqueues deep link when no shell consumes it + broadcasts on bus).
  const nav = createSuperfishNavigator({ surface: "main" });
  try {
    nav.navigate(target);
  } finally {
    nav.dispose();
  }
  // Step 2: select main panel so a not-yet-mounted shell mounts and drains the pending deep link.
  hostPort.selectMainPanel?.(SF_MAIN_PANEL_KEY);
}

/**
 * Production default source opener for the shell.overlay companion orb (and the self side tab).
 * Works without `src/client/index.tsx` passing options: native session via `uiWorkspace.openSession`,
 * project/artifact/home via deep-link + broadcast then `layout.selectPanel("superfish")`, external URL via window.open.
 */
export function openCompanionSourceByDefault(
  src: PortableSourceRef,
  hostPort: NavigatorPort,
  deps?: CompanionSourceDefaultDeps,
): void {
  const target = resolveCompanionSourceTarget(src);
  if (target.kind === "session") {
    let opened = false;
    if (deps?.openSessionInHost) {
      try { opened = deps.openSessionInHost(target.sessionId) === true; } catch { opened = false; }
    } else {
      hostPort.openSession?.(target.sessionId);
      opened = true;
    }
    if (!opened) {
      const opener = getHostSessionOpener(getActiveHostDraftWriter());
      if (opener) {
        try { opener(target.sessionId); } catch { /* best-effort fallback opener */ }
      }
    }
    return;
  }

  const extra = src as PortableSourceRef & { artifactId?: unknown; workId?: unknown; outcomeId?: unknown };
  const artifactId = typeof extra.artifactId === "string" ? extra.artifactId.trim() : "";
  if (artifactId) {
    broadcastAndRevealTarget({ type: "artifact", artifactId }, hostPort);
    return;
  }

  if (target.kind === "project") {
    const projectTarget: Extract<SfNavTarget, { type: "project" }> = { type: "project", key: target.key };
    const mutable = projectTarget as { view?: "results" | "workstreams" | "materials" | "sessions" | "goal" | "settings"; workId?: string; versionId?: string; krId?: string };
    let workId = typeof extra.workId === "string" ? extra.workId.trim() : "";
    let versionId = typeof extra.outcomeId === "string" ? extra.outcomeId.trim() : "";
    let krId = "";
    const rawUrl = (src.jumpUrl || src.url || "").trim();
    if (rawUrl) {
      try {
        const u = new URL(rawUrl, "http://sf-local.invalid");
        if (!workId) workId = (u.searchParams.get("workId") ?? "").trim();
        if (!versionId) versionId = (u.searchParams.get("versionId") ?? u.searchParams.get("outcomeId") ?? "").trim();
        krId = (u.searchParams.get("krId") ?? "").trim();
        if (u.searchParams.get("view") === "results") mutable.view = "results";
      } catch { /* non-URL jump string: keep base project target */ }
    }
    if (workId) { mutable.workId = workId; if (!mutable.view) mutable.view = "results"; }
    if (versionId) mutable.versionId = versionId;
    if (krId) mutable.krId = krId;
    broadcastAndRevealTarget(projectTarget, hostPort);
    return;
  }

  if (target.kind === "url") {
    const openUrl = deps?.openExternalUrl ?? ((url: string) => {
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    });
    openUrl(target.url);
    return;
  }

  broadcastAndRevealTarget({ type: "home", focus: "chat" }, hostPort);
}

function buildComponents(ctx?: HomeOverlayContextLike | null, options?: RegisterHomeOverlayOptions): {
  OrbOverlay: () => ReactElement | null;
  SideTabBody: () => ReactElement;
  SideTabTitle: () => ReactElement;
} {
  const hostPort = createNavigatorPortFromContext(ctx, { panelKey: SF_MAIN_PANEL_KEY });

  const openSessionInHost = (sessionId: string): boolean => {
    try {
      const ws = typeof ctx?.get === "function"
        ? (ctx.get("uiWorkspace") as { openSession?: unknown } | null | undefined)
        : undefined;
      if (ws && typeof ws.openSession === "function") {
        hostPort.openSession?.(sessionId);
        return true;
      }
    } catch { /* fall through to registered host session opener */ }
    const opener = getHostSessionOpener(getActiveHostDraftWriter());
    if (opener) {
      try { return opener(sessionId) === true; } catch { return false; }
    }
    return false;
  };

  const openSessionDefault = (sessionId: string): void => {
    if (openSessionInHost(sessionId)) return;
    hostPort.openSession?.(sessionId);
  };

  const onOpenSourceDefault = (src: PortableSourceRef): void => {
    openCompanionSourceByDefault(src, hostPort, { openSessionInHost });
  };

  const onOpenHomeDefault = (): void => {
    const nav = createSuperfishNavigator({ surface: "main" });
    try {
      nav.navigate({ type: "home" });
    } finally {
      nav.dispose();
    }
    hostPort.selectMainPanel?.(SF_MAIN_PANEL_KEY);
  };

  const OrbOverlay = (): ReactElement | null => {
    const visible = useOrbVisible();
    if (!visible) return null;
    return createElement(SfSurfaceScope, {
      density: "compact",
      zone: "home",
      surface: "overlay",
      children: createElement(CompanionOrb, {
        apiBase: options?.apiBase,
        containerMode: "fixed",
        onOpenSource: options?.onOpenSource ?? onOpenSourceDefault,
        onOpenSession: options?.openSession ?? openSessionDefault,
      }),
    });
  };

  const SideTabBody = (): ReactElement =>
    createElement(SfSurfaceScope, {
      density: "compact",
      zone: "home",
      surface: "panel",
      children: createElement(SelfSideTabView, {
        apiBase: options?.apiBase,
        onOpenSource: options?.onOpenSource ?? onOpenSourceDefault,
        onOpenHome: options?.onOpenHome ?? onOpenHomeDefault,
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

  const { OrbOverlay, SideTabBody, SideTabTitle } = buildComponents(ctx, options);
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
