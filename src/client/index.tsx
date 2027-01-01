import { installHints } from "./atelier/hints.ts";
/**
 * SuperFish v2.1 Client Plugin Entrypoint (`lib/client.js`).
 *
 * Registers:
 *  - `main` keyed slot (`key: "superfish"`)
 *  - `sidebar.panellist` list slot (`id: "superfish"`, `order: 30`, `label: "SuperFish"`)
 * Wrapped in an isolated React ErrorBoundary so rendering errors never crash DSH shell.
 */
import { Component, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { tokensToCssVars, type ThemeMode } from "./theme.ts";
import {
  applyThemeMode,
  getThemeSnapshot,
  hydrateThemeFromOverview,
  resetThemeStoreToDefaults,
  useResolvedPalette,
  useThemeStore,
} from "./theme-store.ts";
import { peekSuperfishCache } from "./cache.ts";
import { createSuperfishNavigator, NavigatorProvider } from "./platform/navigator.ts";
import type { SettingsOverviewDto } from "./api.ts";
import { useSwrSuperfish } from "./hooks/useSwrSuperfish.ts";
import { SuperfishNavIcon } from "./navigation/SuperfishNavIcon.tsx";
import { AppearanceProvider } from "./stage-n1/shell/Appearance.tsx";
import { StageN1Shell } from "./stage-n1/shell/index.tsx";
import { FiveShellSettingsPage } from "./stage-n1/shell/ShellFiveBridge.tsx";
import { FeedbackLayer } from "./components/Feedback.tsx";
import { ProjectFollowPage } from "./stage-n1/project-follow/index.tsx";
import { KnowledgePage } from "./stage-n1/knowledge/index.tsx";
import { PartnerBotPage } from "./stage-n1/partner-bot/index.tsx";
import { createStageN1Clients } from "./stage-n1/api-client.ts";
import type { SessionOpenResult } from "./utils/sessionOpen.ts";
import {
  SuperfishDecisionCardBody,
  SuperfishSidebarBadge,
  type ActionCardBodyProps,
} from "./l1-slots.tsx";
import { startSessionOpenBridge } from "./companion/session-open-bridge.ts";
import { applySpectate } from "./spectate/index.tsx";
import { applySidebarRail } from "./sidebar-rail/index.tsx";
import { registerNativeSlots } from "./native-slots/index.ts";
import { registerSyncChannel } from "./sync/index.ts";
import { registerHomeOverlay } from "./agent/overlay/registerHomeOverlay.ts";

const n1Clients = createStageN1Clients({ baseUrl: "/superfish/api" });
const n1Pages = { ProjectPage: ProjectFollowPage, KnowledgePage: KnowledgePage, BotPage: PartnerBotPage };

export const name = "dsh-superfish";
export const inject: readonly string[] = ["slots"];

export const PANEL_ID = "superfish";
export const PANEL_RAIL_ORDER = 30;
export const PANEL_LABEL = "SuperFish";

export interface SlotsPort {
  inject(slot: string, callback: () => () => void): () => void;
  register(options: Record<string, unknown>, component: unknown): () => void;
}

export interface UiWorkspacePort {
  openSession?(sessionId: string): void;
}

export interface ClientActionCardsPort {
  register?(descriptor: {
    readonly action: string;
    readonly locale: string;
    readonly Body: (props: ActionCardBodyProps) => ReactNode;
  }): () => void;
}

export interface ClientContext {
  slots: SlotsPort;
  get?(name: string): unknown;
  effect?(callback: () => (() => void) | void, label?: string): void;
  inject?(deps: readonly string[], callback: (inner: ClientContext) => void): void;
}

interface BoundaryProps {
  readonly label: string;
  readonly children: ReactNode;
}

interface BoundaryState {
  readonly errorMessage: string | null;
}

export class PanelErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { errorMessage: null };

  static getDerivedStateFromError(error: unknown): BoundaryState {
    return {
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  override render(): ReactNode {
    if (this.state.errorMessage !== null) {
      return (
        <div
          role="alert"
          style={{
            padding: 16,
            margin: 12,
            borderRadius: 10,
            border: "1px solid rgba(220, 38, 38, 0.42)",
            background: "rgba(220, 38, 38, 0.12)",
            color: "inherit",
            fontSize: 15,
          }}
        >
          <strong>{this.props.label} 渲染失败</strong>
          <div style={{ marginTop: 4 }}>{this.state.errorMessage}</div>
        </div>
      );
    }
    return this.props.children;
  }
}

export function SuperfishRailIcon(props: { readonly size?: number; readonly active?: boolean }): ReactNode {
  return <SuperfishNavIcon size={props.size} />;
}

function wrap<P extends object>(
  label: string,
  Inner: (props: P) => ReactNode,
): (props: P) => ReactNode {
  return function Wrapped(props: P): ReactNode {
    return (
      <PanelErrorBoundary label={`${label}（${PANEL_ID}）`}>
        <Inner {...props} />
      </PanelErrorBoundary>
    );
  };
}

function readInitialTab(search: string) {
  const tab = new URLSearchParams(search).get("tab");
  return tab === "works" || tab === "knowledge" || tab === "bot" || tab === "evolution" || tab === "settings" ? tab : "project";
}

function isThemeMode(value: unknown): value is ThemeMode {
  return value === "auto" || value === "light" || value === "dark";
}

/**
 * Build the main workspace component: single 2A soul shell (现场/作品/记忆/伙伴/超级肥鱼/设置).
 * The brand mark and the settings wake banner are routed to 日常总控 by the shell; the host only
 * keeps theme/settings wiring and no longer mounts the retired self-home egg dialog here.
 */
export function createMainWithWorkspace(
  openSession: (sessionId: string) => SessionOpenResult,
): () => ReactNode {
  return function MainWithWorkspace(): ReactNode {
    const cachedPrefs = peekSuperfishCache<SettingsOverviewDto>("/settings/overview")?.data?.prefs;
    const bootHydratedRef = useRef(false);
    if (!bootHydratedRef.current) {
      bootHydratedRef.current = true;
      if (cachedPrefs) hydrateThemeFromOverview(cachedPrefs);
      else {
        const bootSnapshot = getThemeSnapshot();
        if (bootSnapshot.hydrated && bootSnapshot.source === "default" && bootSnapshot.previewPref === null) {
          resetThemeStoreToDefaults(false);
        }
      }
    }
    const themeState = useThemeStore();
    const themeMode = themeState.themeMode;
    const palette = useResolvedPalette("system");
    // O-4：外层 App 是主题单一来源。同一个 `/settings/overview` 查询在这里水合外层 themeMode，
    // 同时把配色存入模块 theme store；受控 mode 传给 AppearanceProvider，消除内外壳双源撕裂。
    const settingsThemeQuery = useSwrSuperfish<SettingsOverviewDto>("/settings/overview", {
      staleTimeMs: 30_000,
    });
    const persistedPrefs = settingsThemeQuery.data?.prefs;
    const persistedThemeMode = persistedPrefs?.themeMode;
    const persistedThemeRef = useRef<ThemeMode | undefined>(undefined);
    persistedThemeRef.current = isThemeMode(persistedThemeMode) ? persistedThemeMode : undefined;
    /** 本地主动选择的主题：持久化写回前，较旧的 SWR 响应不得把它回滚。 */
    const userThemeChoiceRef = useRef<{ mode: ThemeMode; at: number } | null>(null);
    const themeModeRef = useRef<ThemeMode>(themeMode);
    themeModeRef.current = themeMode;
    useEffect(() => {
      if (!persistedPrefs) return;
      const choice = userThemeChoiceRef.current;
      // 8s TTL: never let a local choice ref permanently block external/persisted theme sync when SWR fails or races.
      if (choice !== null && Date.now() - choice.at > 8000) {
        userThemeChoiceRef.current = null;
      }
      let allowMode = true;
      const persisted = persistedPrefs.themeMode;
      if (isThemeMode(persisted)) {
        const activeChoice = userThemeChoiceRef.current;
        if (activeChoice !== null && activeChoice.mode !== persisted) allowMode = false;
        else if (activeChoice !== null && activeChoice.mode === persisted) userThemeChoiceRef.current = null;
      }
      if (allowMode) hydrateThemeFromOverview(persistedPrefs);
      else hydrateThemeFromOverview({ ...persistedPrefs, themeMode: choice?.mode ?? themeModeRef.current });
    }, [persistedPrefs, settingsThemeQuery.fetchedAt]);
    // Real-time TTL expiry even when `persistedThemeMode` reference itself does not change afterwards.
    useEffect(() => {
      const choice = userThemeChoiceRef.current;
      if (choice === null) return;
      const delay = Math.max(0, 8000 - (Date.now() - choice.at)) + 20;
      const timer = window.setTimeout(() => {
        if (userThemeChoiceRef.current !== choice) return;
        userThemeChoiceRef.current = null;
        const persisted = persistedThemeRef.current;
        if (persisted) applyThemeMode(persisted);
      }, delay);
      return () => window.clearTimeout(timer);
    }, [persistedThemeMode, themeMode]);
    const handleThemeModeChange = useCallback((mode: ThemeMode) => {
      // 与已持久的旧值相同 = 读盘水合（SettingsPage 的首次回灌），不记为本地主动选择；
      // 不同 = 用户刚切换/保存的新选择，记下来挡住迟到的旧 SWR 响应。
      if (mode !== persistedThemeRef.current) userThemeChoiceRef.current = { mode, at: Date.now() };
      applyThemeMode(mode);
    }, []);
    // Single main-surface navigator without host `port`: child navigate() only emits #emitLocal
    // (enqueues non-session targets once and broadcasts sf:navigate once); never self-calls port.openSession.
    const navInstance = useMemo(() => createSuperfishNavigator({ surface: "main" }), []);

    return (
      <div
        className="sf-root"
        data-theme={palette.dark ? "dark" : "light"}
        style={{
          display: "flex",
          flexDirection: "column",
          width: "100%",
          height: "100%",
          minHeight: 0,
          ...tokensToCssVars(palette, "system"),
          colorScheme: palette.dark ? "dark" : "light",
        }}
      >
        <div style={{ flex: "1 1 auto", minHeight: 0, minWidth: 0, position: "relative" }}>
          <FeedbackLayer>
            <AppearanceProvider mode={themeMode} onModeChange={handleThemeModeChange}>
              <NavigatorProvider value={navInstance}>
                <StageN1Shell
                  initialTab={readInitialTab(typeof window === "undefined" ? "" : window.location.search)}
                  pages={n1Pages}
                  projectClient={n1Clients.projectClient}
                  knowledgeClient={n1Clients.knowledgeClient}
                  botClient={n1Clients.botClient}
                  openSession={(hostSessionId: string) => {
                    const res = openSession(hostSessionId);
                    if (!res.ok) throw new Error(res.message || "未能打开会话");
                  }}
                  settingsPage={<FiveShellSettingsPage isActive={true} themeMode={themeMode} onThemeModeChange={handleThemeModeChange} />}
                />
              </NavigatorProvider>
            </AppearanceProvider>
          </FeedbackLayer>
        </div>
      </div>
    );
  };
}

export function apply(ctx: ClientContext): void {
  if(typeof ctx.effect==="function") ctx.effect(installHints, "dsh-superfish: contextual hints");
  else installHints();
  // Strictly lazy lookup of optional `uiWorkspace` — never blocks panel activation if absent!
  const openSession = (sessionId: string): SessionOpenResult => {
    try {
      const ws = typeof ctx.get === "function"
        ? (ctx.get("uiWorkspace") as UiWorkspacePort | undefined)
        : undefined;
      if (!ws || typeof ws.openSession !== "function") {
        return { ok: false, message: "当前环境不支持打开对话" };
      }
      ws.openSession(sessionId);
      return { ok: true };
    } catch (err) {
      // Never throw into the panel; tell the caller why navigation failed instead of silently swallowing it.
      const detail = err instanceof Error && err.message ? err.message : "";
      return { ok: false, message: detail && /[\u4e00-\u9fff]/.test(detail) ? detail : "该会话不存在或已归档" };
    }
  };

  // Spectate floating windows: session row hover action (order 150) + non-modal live stream overlay.
  // Optional capability: failures here must never block the main SuperFish panel.
  try {
    applySpectate(ctx, { openSession: (sessionId) => { openSession(sessionId); } });
  } catch {
    // Ignore optional spectate activation failure.
  }

  // W24 M2 W2-D native slots: session context card, selection/message forwarding,
  // official deliverable file actions, /sf-ingest and /sf-init. Every seat is optional and
  // individually isolated inside registerNativeSlots; the disposer rides ctx.effect.
  try {
    if (typeof ctx.effect === "function") {
      ctx.effect(() => registerNativeSlots(ctx), "dsh-superfish: native slots");
    } else {
      registerNativeSlots(ctx);
    }
  } catch {
    // Optional native slots failure must stay isolated.
  }

  // W24 M2 W2-A shared incremental sync channel: one long-poll loop per tab. It binds its own
  // disposer through ctx.effect when present; the default cache bridge invalidates the existing
  // N3 tag/prefix caches for each received topic.
  try {
    registerSyncChannel(ctx);
  } catch {
    // The sync channel is optional; never let it break the SuperFish panel.
  }

  // W3 Self: Companion orb on shell.overlay + her right-side tab (disposer via ctx.effect).
  try {
    if (typeof ctx.effect === "function") {
      ctx.effect(() => registerHomeOverlay(ctx as any), "dsh-superfish: home overlay");
    } else {
      registerHomeOverlay(ctx as any);
    }
  } catch {
    // Optional home overlay failure must never block panel activation.
  }

  // Right-sidebar "SuperFish 项目助手" (IN-013/IN-014): wait for official sidebarRightTabs service via Cordis inject.
  try {
    if (typeof ctx.inject === "function") {
      ctx.inject(["sidebarRightTabs"], (railCtx) => {
        try {
          applySidebarRail(railCtx);
        } catch {
          // Right rail optional failure must stay isolated.
        }
      });
    } else {
      applySidebarRail(ctx);
    }
  } catch {
    // Never block main client activation.
  }

  // The five workspaces share a single DSH main slot.
  const MainWithWorkspace = createMainWithWorkspace(openSession);

  ctx.slots.inject("main", () =>
    ctx.slots.register(
      { name: "main", key: PANEL_ID },
      wrap("SuperFish 主面板", MainWithWorkspace),
    ),
  );

  ctx.slots.inject("sidebar.panellist", () =>
    ctx.slots.register(
      { name: "sidebar.panellist", id: PANEL_ID, order: PANEL_RAIL_ORDER, label: PANEL_LABEL },
      wrap("SuperFish 侧栏图标", SuperfishRailIcon),
    ),
  );

  // L1 Slot #1: Quiet ready-decision counter on the sidebar rail entry (shows only when > 0)
  ctx.slots.inject("sidebar.panellist.trailing", () =>
    ctx.slots.register(
      { name: "sidebar.panellist.trailing", id: PANEL_ID },
      wrap("SuperFish 侧栏徽标", SuperfishSidebarBadge),
    ),
  );

  // L1 Slot #2（会话上下文弹层的「SuperFish 上下文」摘要卡）按 owner IN-2026-12-28-006 暂时下线隐藏：
  // 内容尚未经过设计打磨；组件源码保留在 l1-slots.tsx 备后续重新设计后再恢复注册。

  // L1 Slot #3（回复下方「好案例 / 反例」按钮）按 owner IN-016 决定下线，不再注册到会话操作区。

  // L1 Slot #4: Optional client ActionCard body for `superfish.decision` (lazy when `actionCards` plugin loads)
  const fallbackCardDisposers = new WeakMap<object, () => void>();
  const registerDecisionCardBody = (targetCtx: ClientContext): void => {
    try {
      const cards = typeof targetCtx.get === "function"
        ? (targetCtx.get("actionCards") as ClientActionCardsPort | undefined)
        : undefined;
      if (!cards || typeof cards.register !== "function") return;
      const WrappedBody = wrap("SuperFish 决策卡", SuperfishDecisionCardBody);
      const register = (): (() => void) =>
        cards.register!({
          action: "superfish.decision",
          locale: "actionCards",
          Body: WrappedBody,
        });
      if (typeof targetCtx.effect === "function") {
        targetCtx.effect(register, "dsh-superfish: action-card body");
      } else {
        // Fallback environments without ctx.effect: dispose any previous registration for this ctx first.
        fallbackCardDisposers.get(targetCtx)?.();
        const disposeCard = register();
        if (typeof disposeCard === "function") fallbackCardDisposers.set(targetCtx, disposeCard);
      }
    } catch {
      // Never block SuperFish client activation if optional action-cards client service is unavailable
    }
  };

  if (typeof ctx.inject === "function") {
    ctx.inject(["actionCards"], (inner) => registerDecisionCardBody(inner));
  } else {
    registerDecisionCardBody(ctx);
  }

  // Phase II P4: DSH renderer half of the session-open bridge. A non-blocking long-poll that
  // receives one pending open request at a time, verifies it against the session list, calls
  // the existing uiWorkspace.openSession() and reports one fixed outcome. Started only here
  // (the client plugin is loaded in the same owner page); failures never block panel activation.
  try {
    if (typeof ctx.effect === "function") {
      ctx.effect(() => startSessionOpenBridge(ctx), "dsh-superfish: session-open bridge");
    } else {
      startSessionOpenBridge(ctx);
    }
  } catch {
    // The bridge is optional; never let it break the SuperFish panel.
  }
}
