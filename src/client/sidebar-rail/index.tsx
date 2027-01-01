import { SuperfishBrandMark } from "../components/Icons.tsx";
/**
 * Sidebar Rail public entry: applySidebarRail(ctx, options?) mounts the official
 * DSH right-sidebar slots (guide entry, pane tab, pane tab title) for this plugin.
 */
import type { ReactNode } from "react";
import { createRailClient, findRailSessionUidByHostSession, listBoundRailSessions, type RailClient, type RailSessionOption } from "./client.ts";
import { createSidebarRailStore } from "./store.ts";
import type { SidebarRailStore } from "./store-types.ts";
import { ensureSidebarRailStyle } from "./styles.ts";
import { SidebarRailView } from "./view.tsx";
import { flushRailUiMemory } from "./ui-memory.ts";

/** Guide 条目小鲸鱼图标：接受宿主 IconProps 的 {size, className}。 */
function RailGuideIcon({ size = 22, className }: { size?: number; className?: string }): ReactNode {
  return (
    <span className={className} style={{ display: "inline-flex", alignItems: "center", justifyContent: "center" }}>
      <SuperfishBrandMark size={size} />
    </span>
  );
}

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
  /** Deprecated: kept for caller compatibility. Note cards now use the unified 「转发」 dialog (SessionForwardDialog). */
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
    if (typeof window !== "undefined") {
      const onFlush = (): void => { flushRailUiMemory(); };
      window.addEventListener("pagehide", onFlush);
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", onFlush);
      remember(() => {
        window.removeEventListener("pagehide", onFlush);
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onFlush);
        flushRailUiMemory();
      });
    }
  } catch { /* lifecycle flush is best-effort */ }
  try {
    const locale = ctx.get?.("locale") as { register?: (ns: string, dict: Record<string, string>) => () => void } | undefined;
    remember(locale?.register?.(LOCALE_NS, { title: "SuperFish 项目助手" }));
  } catch { /* locale is optional */ }
  try {
    const tabs = ctx.get?.("sidebarRightTabs") as { register?: (definition: Record<string, unknown>) => () => void } | undefined;
    remember(tabs?.register?.({
      id: SIDEBAR_RAIL_TAB_KEY, kind: SIDEBAR_RAIL_TAB_KIND, title: () => "SuperFish 项目助手",
      guide: [{ id: "open", order: 35, title: () => "SuperFish 项目助手", description: () => "项目资料、提示词便签、项目成果", icon: RailGuideIcon }],
    }));
  } catch { /* tab type registration is optional for unit tests */ }

  const candidateFor = (sessionId: unknown): string | null => {
    try { const fromOption = getSessionUid(); if (fromOption) return fromOption; } catch { /* ignore */ }
    return typeof sessionId === "string" && sessionId ? sessionId : null;
  };
  function RailTabBody(props: { sessionId?: unknown }): ReactNode {
    return <SidebarRailView store={store} sessionCandidate={candidateFor(props.sessionId)} insertDraft={options.insertDraft}
      listSessionOptions={listSessionOptions} />;
  }
  function RailTabTitle(): ReactNode {
    return <span style={{display:"inline-flex",gap:8,alignItems:"center"}}><SuperfishBrandMark size={19}/>SuperFish</span>;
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

  // IN-2026-12-28-011：不注册 sidebar.right.tab.guide.entry 自定义覆盖组件，交给官方 GuideBody 的 fallback EntryBox 标准卡片渲染（与官方圆角卡片样式、图标与点击行为一致）。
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
export type { SidebarRailState, RailViewTab, PaneProps, RailBasketItem, RailMaterialsState, RailOutcomesState, RailNotesState, RailBasketState, RailSnapshotState } from "./state.ts";
export { RAIL_UI_MEMORY_KEY, clearRailUiMemory, flushRailUiMemory, patchRailUiProject, patchRailUiSession, readRailUiLastView, readRailUiMemory, readRailUiProject, readRailUiSession } from "./ui-memory.ts";
export type { RailUiLastView, RailUiMemoryV1, SessionRailUiMemory, ProjectRailUiMemory, RailUiTab } from "./ui-memory.ts";
export { SidebarRailView } from "./view.tsx";
export { sidebarRailCss, ensureSidebarRailStyle } from "./styles.ts";
