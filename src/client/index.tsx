/**
 * SuperFish v2.1 Client Plugin Entrypoint (`lib/client.js`).
 *
 * Registers:
 *  - `main` keyed slot (`key: "superfish"`)
 *  - `sidebar.panellist` list slot (`id: "superfish"`, `order: 30`, `label: "SuperFish"`)
 * Wrapped in an isolated React ErrorBoundary so rendering errors never crash DSH shell.
 */
import { Component, useEffect, useState, type ReactNode } from "react";
import { detectDshDarkMode, resolvePalette, tokensToCssVars, type ThemeMode } from "./theme.ts";
import { peekSuperfishCache } from "./cache.ts";
import type { SettingsOverviewDto } from "./api.ts";
import { SuperfishBrandMark, SuperfishMainPanel } from "./App.tsx";
import { StageN1Shell } from "./stage-n1/shell/index.tsx";
import { FiveShellEvolutionPage, FiveShellSettingsPage } from "./stage-n1/shell/ShellFiveBridge.tsx";
import { SfDialog } from "./components/ui/SfDialog.tsx";
import { FeedbackLayer } from "./components/Feedback.tsx";
import { ProjectFollowPage } from "./stage-n1/project-follow/index.tsx";
import { KnowledgePage } from "./stage-n1/knowledge/index.tsx";
import { PartnerBotPage } from "./stage-n1/partner-bot/index.tsx";
import { createStageN1Clients } from "./stage-n1/api-client.ts";
import type { SessionOpenResult } from "./utils/sessionOpen.ts";
import {
  SuperfishDecisionCardBody,
  SuperfishSessionPanelSection,
  SuperfishSidebarBadge,
  type ActionCardBodyProps,
} from "./l1-slots.tsx";
import { startSessionOpenBridge } from "./companion/session-open-bridge.ts";
import { applySpectate } from "./spectate/index.tsx";
import { applySidebarRail } from "./sidebar-rail/index.tsx";
import { registerNativeSlots } from "./native-slots/index.ts";
import { registerSyncChannel } from "./sync/index.ts";
import { registerHomeOverlay } from "./agent/overlay/registerHomeOverlay.ts";
import { OneSelfHomeProduction } from "./agent/home/OneSelfHomeProduction.tsx";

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

function SuperfishRailIcon(props: { readonly size?: number; readonly active?: boolean }): ReactNode {
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        opacity: props.active ? 1 : 0.85,
      }}
    >
      <SuperfishBrandMark size={props.size ?? 18} />
    </span>
  );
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

export const CLASSIC_MODE_STORAGE_KEY = "sf.ui.classicMode";

/** Initial view choice: `?classic=1` wins, then the stored preference, otherwise the N1 three-page shell. */
export function readInitialClassicMode(search: string, getStored: () => string | null): boolean {
  try {
    if (new URLSearchParams(search).get("classic") === "1") return true;
    return getStored() === "1";
  } catch {
    return false;
  }
}

/** Build the main workspace component: single 5-tab shell (项目/记忆/BOT/进化/设置); self-home via brand egg; classic panel via settings secondary entry. */
export function createMainWithWorkspace(
  openSession: (sessionId: string) => SessionOpenResult,
): () => ReactNode {
  return function MainWithWorkspace(): ReactNode {
    const [classic, setClassic] = useState<boolean>(() => {
      if (typeof window === "undefined") return false;
      return readInitialClassicMode(window.location.search, () => {
        try { return window.localStorage.getItem(CLASSIC_MODE_STORAGE_KEY); } catch { return null; }
      });
    });
    const [eggOpen, setEggOpen] = useState<boolean>(false);
    const [themeMode, setThemeMode] = useState<ThemeMode>(() => {
      const persisted = peekSuperfishCache<SettingsOverviewDto>("/settings/overview")?.data?.prefs?.themeMode;
      return persisted === "auto" || persisted === "light" || persisted === "dark" ? persisted : "auto";
    });
    const [hostDark, setHostDark] = useState<boolean>(() => detectDshDarkMode());
    useEffect(() => {
      if (typeof document === "undefined") return;
      const sync = () => setHostDark(detectDshDarkMode());
      sync();
      const bodyObs = typeof MutationObserver !== "undefined" && document.body ? new MutationObserver(sync) : null;
      bodyObs?.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
      // N-YELLOW-2：与 App.tsx 一致同时监听 documentElement 的 data-ds-theme-source / style（detectDshDarkMode 读取它们）
      const docObs = typeof MutationObserver !== "undefined" && document.documentElement ? new MutationObserver(sync) : null;
      docObs?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-ds-theme-source", "style"] });
      const mq = typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
      mq?.addEventListener?.("change", sync);
      return () => { bodyObs?.disconnect(); docObs?.disconnect(); mq?.removeEventListener?.("change", sync); };
    }, []);
    const palette = resolvePalette(themeMode, hostDark);

    function setClassicMode(next: boolean): void {
      setClassic(next);
      try { window.localStorage.setItem(CLASSIC_MODE_STORAGE_KEY, next ? "1" : "0"); } catch { /* storage is optional */ }
      try {
        const u = new URL(window.location.href);
        if (next) u.searchParams.set("classic", "1");
        else u.searchParams.delete("classic");
        window.history.replaceState(null, "", u.toString());
      } catch { /* URL sync is optional */ }
    }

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
            {classic ? (
              <div style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%", minHeight: 0 }}>
                <div style={{ flex: "0 0 auto", display: "flex", alignItems: "center", justifyContent: "space-between", padding: "4px 16px", fontSize: 15, borderBottom: "1px solid var(--dsw-alias-border-default, transparent)" }}>
                  <span style={{ fontSize: 15 }}>经典高级设置面板（二级入口）</span>
                  <button type="button" style={{ fontSize: 15 }} onClick={() => setClassicMode(false)}>返回主界面</button>
                </div>
                <div style={{ flex: "1 1 auto", minHeight: 0 }}>
                  <SuperfishMainPanel openSession={openSession} />
                </div>
              </div>
            ) : (
              <StageN1Shell
                pages={n1Pages}
                projectClient={n1Clients.projectClient}
                knowledgeClient={n1Clients.knowledgeClient}
                botClient={n1Clients.botClient}
                openSession={(hostSessionId: string) => {
                  const res = openSession(hostSessionId);
                  if (!res.ok) throw new Error(res.message || "未能打开会话");
                }}
                evolutionPage={<FiveShellEvolutionPage isActive={true} />}
                settingsPage={<FiveShellSettingsPage isActive={true} themeMode={themeMode} onThemeModeChange={setThemeMode} onOpenSelfHome={() => setEggOpen(true)} onOpenClassic={() => setClassicMode(true)} />}
                onOpenSelfHome={() => setEggOpen(true)}
              />
            )}
            <SfDialog open={eggOpen} title="超级肥鱼 · 本体主页" width={1180} onClose={() => setEggOpen(false)}>
              <OneSelfHomeProduction apiBase="/superfish/api/v3" onOpenSession={(sessionId: string) => openSession(sessionId).ok} />
            </SfDialog>
          </FeedbackLayer>
        </div>
      </div>
    );
  };
}

export function apply(ctx: ClientContext): void {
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

  // Stage N1 (owner-approved sample direction) is the default main panel; the top view switcher
  // toggles at any time between the N1 three-page shell and the full classic workbench (persisted).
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

  // L1 Slot #2: Compact SuperFish context card in the right-hand Chat session panel
  ctx.slots.inject("conversation.session.panel.section", () =>
    ctx.slots.register(
      {
        name: "conversation.session.panel.section",
        id: "superfish-context",
        order: 40,
        label: () => "SuperFish 上下文",
      },
      wrap("SuperFish 会话上下文", SuperfishSessionPanelSection),
    ),
  );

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
