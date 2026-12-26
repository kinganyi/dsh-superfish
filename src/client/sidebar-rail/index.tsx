/**
 * Sidebar Rail public entry: applySidebarRail(ctx, options?) mounts the official
 * DSH right-sidebar slots (guide entry, pane tab, pane tab title) for this plugin.
 */
import { useSyncExternalStore, type ReactNode } from "react";
import { createRailClient, findRailSessionUidByHostSession, listBoundRailSessions, type RailClient, type RailSessionOption } from "./client.ts";
import { createSidebarRailStore } from "./store.ts";
import type { SidebarRailStore } from "./store-types.ts";
import { ensureSidebarRailStyle } from "./styles.ts";
import { SidebarRailView } from "./view.tsx";

export const SIDEBAR_RAIL_TAB_KEY = "superfish-rail";
export const SIDEBAR_RAIL_TAB_KIND = "superfish-rail";
const LOCALE_NS = "superfishRail";

export interface SidebarRailSlotsPort {
  inject(slot: string, callback: () => () => void): () => void;
  register(options: Record<string, unknown>, component: unknown): () => void;
}

/** Structurally identical to the `ClientContext` declared in src/client/index.tsx (PM 集成兼容). */
export interface SidebarRailContext {
  slots: SidebarRailSlotsPort;
  get?(name: string): unknown;
  effect?(callback: () => (() => void) | void, label?: string): void;
  inject?(deps: readonly string[], callback: (inner: SidebarRailContext) => void): void;
}

interface ActiveRailMount { count: number; dispose: () => void }
const activeRailMounts = new Map<SidebarRailContext, ActiveRailMount>();
function releaseRailMount(ctx: SidebarRailContext): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const entry = activeRailMounts.get(ctx);
    if (!entry) return;
    entry.count -= 1;
    if (entry.count <= 0) { activeRailMounts.delete(ctx); entry.dispose(); }
  };
}

export interface SidebarRailOptions {
  /** Override the fetch client (tests / custom transport). */
  client?: RailClient;
  /** Override the store (tests / pre-wired state). */
  store?: SidebarRailStore;
  /** Override how the current host session id is read (default: sidebarRight.mounted or uiSession current). */
  getSessionUid?: () => string | null;
  /** Map a host session id to a rail sessionUid when GET /context returns 404. */
  resolveSessionUid?: (candidate: string) => Promise<string | null>;
  /** 可选：已绑定项目会话的可选列表读取器（缺省走真实 listBoundRailSessions）。 */
  listSessionOptions?: () => Promise<RailSessionOption[]>;
  /** Optional callback for the note card's "放进输入框" button (not shown when omitted). */
  insertDraft?: (text: string) => void;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  uuid?: () => string;
}

function readSnapshot(getter: unknown): unknown {
  if (typeof getter === "function") return (getter as () => unknown)();
  if (getter !== null && typeof getter === "object" && typeof (getter as { getSnapshot?: unknown }).getSnapshot === "function") {
    return (getter as { getSnapshot: () => unknown }).getSnapshot();
  }
  return undefined;
}

/** Best-effort real host session read: sidebarRight.mounted (on-screen) then uiSession current. */
export function defaultGetSessionUid(ctx: SidebarRailContext): () => string | null {
  return () => {
    try {
      const right = ctx.get?.("sidebarRight") as { mounted?: unknown } | undefined;
      const mounted = readSnapshot(right?.mounted);
      if (typeof mounted === "string" && mounted) return mounted;
      const ui = ctx.get?.("uiSession") as { adapter?: { current?: unknown } } | undefined;
      const current = readSnapshot(ui?.adapter?.current);
      if (current !== null && typeof current === "object") {
        const key = (current as { key?: unknown }).key;
        if (typeof key === "string" && key) return key;
      }
      const sessions = ctx.get?.("sessions") as { list?: unknown } | undefined;
      const list = readSnapshot(sessions?.list);
      if (list !== null && typeof list === "object") {
        const rec = list as Record<string, unknown>;
        for (const name of ["activeId", "selectedSessionId", "currentId"]) {
          if (typeof rec[name] === "string" && rec[name]) return rec[name] as string;
        }
      }
    } catch { /* the manual session UID field stays available */ }
    return null;
  };
}

export function applySidebarRail(ctx: SidebarRailContext, options: SidebarRailOptions = {}): () => void {
  const existing = activeRailMounts.get(ctx);
  if (existing) { existing.count += 1; return releaseRailMount(ctx); }
  const apiBase = options.apiBaseUrl ?? "/superfish/api";
  const client = options.client ?? createRailClient({ apiBaseUrl: apiBase, fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs });
  const store = options.store ?? createSidebarRailStore(client, {
    now: options.now, uuid: options.uuid,
    resolveSessionUid: options.resolveSessionUid ?? (candidate =>
      findRailSessionUidByHostSession(candidate, { apiBaseUrl: apiBase, fetchImpl: options.fetchImpl })),
  });
  const getSessionUid = options.getSessionUid ?? defaultGetSessionUid(ctx);
  const listSessionOptions = options.listSessionOptions
    ?? (() => listBoundRailSessions({ apiBaseUrl: apiBase, fetchImpl: options.fetchImpl }));

  const disposers: Array<() => void> = [];
  const remember = (disposer: unknown): void => {
    if (typeof disposer === "function") disposers.push(disposer as () => void);
  };
  let disposed = false;
  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    for (const disposer of disposers.splice(0).reverse()) { try { disposer(); } catch { /* keep disposing */ } }
  };

  remember(ensureSidebarRailStyle());
  try {
    const locale = ctx.get?.("locale") as { register?: (ns: string, dict: Record<string, string>) => () => void } | undefined;
    remember(locale?.register?.(LOCALE_NS, { title: "SuperFish 项目助手" }));
  } catch { /* locale is optional */ }
  try {
    const tabs = ctx.get?.("sidebarRightTabs") as { register?: (definition: Record<string, unknown>) => () => void } | undefined;
    remember(tabs?.register?.({
      id: SIDEBAR_RAIL_TAB_KEY, kind: SIDEBAR_RAIL_TAB_KIND, title: () => "SuperFish 项目助手",
      guide: [{ id: "open", order: 35, title: () => "SuperFish 项目助手", description: () => "待办、资料、成果和便签" }],
    }));
  } catch { /* tab type registration is optional for unit tests */ }

  const candidateFor = (sessionId: unknown): string | null => {
    try { const fromOption = getSessionUid(); if (fromOption) return fromOption; } catch { /* ignore */ }
    return typeof sessionId === "string" && sessionId ? sessionId : null;
  };
  const openRailTab = (): void => {
    try {
      const right = ctx.get?.("sidebarRight") as { openTab?: (kind: string, options?: Record<string, unknown>) => void } | undefined;
      right?.openTab?.(SIDEBAR_RAIL_TAB_KIND, {});
    } catch { /* guide stays usable even without the controller in tests */ }
  };

  function RailTabBody(props: { sessionId?: unknown }): ReactNode {
    return <SidebarRailView store={store} sessionCandidate={candidateFor(props.sessionId)} insertDraft={options.insertDraft}
      listSessionOptions={listSessionOptions} />;
  }
  function RailTabTitle(): ReactNode {
    const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
    const pending = state.inbox?.pendingCount ?? state.context?.pendingCount ?? 0;
    return <span>SuperFish{pending > 0 ? ` ${pending}` : ""}</span>;
  }
  type GuideTabActions = { openTab?: (kind: string, options?: { replaceTab?: boolean }) => void; close?: () => void };
  type GuideEntryProps = { useTabInfo?: () => { tab?: { actions?: GuideTabActions } } };
  function GuideCardButton({ pending, onClick }: { pending: number; onClick: () => void }): ReactNode {
    return (
      <button type="button" onClick={onClick} style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", fontSize: 15 }}>
        <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12a8 8 0 1 1 16 0 8 8 0 0 1-16 0Zm4-1h8M8 15h5" fill="none" stroke="currentColor" strokeWidth="2" /></svg>
        <span>SuperFish 项目助手</span>
        {pending > 0 && <span className="sfr-badge">{pending}</span>}
      </button>
    );
  }
  function RailGuideEntryBody(props: GuideEntryProps & { useTabInfo: () => { tab?: { actions?: GuideTabActions } }; pending: number }): ReactNode {
    const tabInfo = props.useTabInfo();
    const actions = tabInfo?.tab?.actions;
    const pick = (): void => {
      if (typeof actions?.openTab === "function") {
        actions.openTab(SIDEBAR_RAIL_TAB_KIND, { replaceTab: true });
        return;
      }
      openRailTab();
      try { actions?.close?.(); } catch { /* optional owner prop */ }
    };
    return <GuideCardButton pending={props.pending} onClick={pick} />;
  }
  function RailGuideEntryFallback({ pending }: { pending: number }): ReactNode {
    return <GuideCardButton pending={pending} onClick={openRailTab} />;
  }
  function RailGuideEntry(props: GuideEntryProps): ReactNode {
    const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
    const pending = state.inbox?.pendingCount ?? state.context?.pendingCount ?? 0;
    return typeof props.useTabInfo === "function"
      ? <RailGuideEntryBody useTabInfo={props.useTabInfo} pending={pending} />
      : <RailGuideEntryFallback pending={pending} />;
  }

  const registerSlot = (name: string, slotOptions: Record<string, unknown>, component: unknown): void => {
    try {
      let inner: (() => void) | undefined;
      const outer = ctx.slots.inject(name, () => {
        const disposer = ctx.slots.register(slotOptions, component);
        if (typeof disposer === "function") inner = disposer;
        return disposer;
      });
      if (typeof outer === "function") remember(outer);
      else if (inner) remember(inner);
    } catch { /* a repeated mount must never throw into the host */ }
  };

  registerSlot("sidebar.right.tab.guide.entry", { name: "sidebar.right.tab.guide.entry", key: SIDEBAR_RAIL_TAB_KEY, locale: LOCALE_NS }, RailGuideEntry);
  registerSlot("sidebar.right.pane.tab", { name: "sidebar.right.pane.tab", key: SIDEBAR_RAIL_TAB_KEY, locale: LOCALE_NS }, RailTabBody);
  registerSlot("sidebar.right.pane.tab.title", { name: "sidebar.right.pane.tab.title", key: SIDEBAR_RAIL_TAB_KEY, locale: LOCALE_NS }, RailTabTitle);

  const release = releaseRailMount(ctx);
  activeRailMounts.set(ctx, { count: 1, dispose: cleanup });
  if (typeof ctx.effect === "function") { try { ctx.effect(() => release, "SuperFish 侧栏: 槽位与样式"); } catch { /* optional */ } }
  return release;
}

export { createRailClient, buildSnapshotStreamUrl, findRailSessionUidByHostSession, listBoundRailSessions, RailRequestError } from "./client.ts";
export type { RailClient, RailClientOptions, RailArtifactAnnotation, RailArtifactSnapshotView, RailSeatOption, RailSessionOption } from "./client.ts";
export { createSidebarRailStore } from "./store.ts";
export type { SidebarRailStore, SidebarRailStoreOptions } from "./store-types.ts";
export { createInitialRailState } from "./state.ts";
export type { SidebarRailState, RailViewTab, RailBasketItem, RailMaterialsState, RailOutcomesState, RailNotesState, RailBasketState, RailSnapshotState } from "./state.ts";
export { SidebarRailView, PartnerCard } from "./view.tsx";
export { sidebarRailCss, ensureSidebarRailStyle } from "./styles.ts";
