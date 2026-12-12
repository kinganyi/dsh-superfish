/**
 * SuperFish v2.1 Client Plugin Entrypoint (`lib/client.js`).
 *
 * Registers:
 *  - `main` keyed slot (`key: "superfish"`)
 *  - `sidebar.panellist` list slot (`id: "superfish"`, `order: 30`, `label: "SuperFish"`)
 * Wrapped in an isolated React ErrorBoundary so rendering errors never crash DSH shell.
 */
import { Component, type ReactNode } from "react";
import { SuperfishBrandMark, SuperfishMainPanel } from "./App.tsx";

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

export interface ClientContext {
  slots: SlotsPort;
  get?(name: string): unknown;
}

interface BoundaryProps {
  readonly label: string;
  readonly children: ReactNode;
}

interface BoundaryState {
  readonly errorMessage: string | null;
}

class PanelErrorBoundary extends Component<BoundaryProps, BoundaryState> {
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
            border: "1px solid #fecaca",
            background: "#fef2f2",
            color: "#b42318",
            fontSize: 13,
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

function wrap(
  label: string,
  Inner: (props: { size?: number; active?: boolean }) => ReactNode,
): (props: { size?: number; active?: boolean }) => ReactNode {
  return function Wrapped(props: { size?: number; active?: boolean }): ReactNode {
    return (
      <PanelErrorBoundary label={`${label}（${PANEL_ID}）`}>
        <Inner {...props} />
      </PanelErrorBoundary>
    );
  };
}

export function apply(ctx: ClientContext): void {
  // Strictly lazy lookup of optional `uiWorkspace` — never blocks panel activation if absent!
  const openSession = (sessionId: string): void => {
    try {
      const ws = typeof ctx.get === "function"
        ? (ctx.get("uiWorkspace") as UiWorkspacePort | undefined)
        : undefined;
      if (ws && typeof ws.openSession === "function") {
        ws.openSession(sessionId);
      }
    } catch {
      // Ignore if host workspace navigation is unavailable
    }
  };

  const MainWithWorkspace = (): ReactNode => <SuperfishMainPanel openSession={openSession} />;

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
}
