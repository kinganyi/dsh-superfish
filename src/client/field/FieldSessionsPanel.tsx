/**
 * Adapter that mounts the verified project-follow 「项目会话」 panel inside 「现场 · 项目设置」
 * (`src/client/field/FieldSessionsPanel.tsx`).
 *
 * Reuse (read-only import) instead of a simplified re-implementation — contract 17 §一.3 /
 * §五.6 and contract 14:
 *   - `panels['项目会话']` = `Sessions` + `BindSessions` + `SessionEditor` + `SessionLinkForm`
 *     (advanced mode, unchanged-self / error honesty) + `QuickSessionDialog` (一步新建并绑定会话)
 *     + W2 two-step unbind / real rebind + R-08 executor catalog / `deliveryReady` honesty /
 *     "刷新连接" real probe.
 * The adapter only supplies a real `Workspace` (project-follow api-client + page data) and routes
 * `patch` back into the field page's space data.
 */
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { useCommand, useLoad, type Workspace } from "../stage-n1/project-follow/common.tsx";
import { panels } from "../stage-n1/project-follow/panels.tsx";
import { projectStyles } from "../stage-n1/project-follow/styles.ts";
import { createStageN1Clients } from "../stage-n1/api-client.ts";
import type {
  N1BotOption,
  N1OutcomeItem,
  N1ProjectDetail,
  N1ProjectSettings,
  N1SessionBinding,
} from "./types.ts";

type SessionsPanelComponent = (
  props: Workspace & { bots: ReturnType<typeof useLoad<N1BotOption[]>>; initialBotId?: string },
) => ReactElement;

const SessionsPanel = panels["项目会话"] as unknown as SessionsPanelComponent;

export interface FieldSessionsPatch {
  readonly detail?: N1ProjectDetail;
  readonly sessions?: N1SessionBinding[];
  readonly settings?: N1ProjectSettings;
  readonly outcomes?: N1OutcomeItem[];
}

export interface FieldSessionsPanelProps {
  readonly project: N1ProjectDetail;
  readonly sessions: readonly N1SessionBinding[];
  readonly settings: N1ProjectSettings;
  readonly outcomes: readonly N1OutcomeItem[];
  readonly bots: readonly N1BotOption[];
  readonly initialBotId?: string | null;
  readonly openSession?: (sessionIdOrUid: string) => void;
  readonly onPatchData: (patch: FieldSessionsPatch) => void;
  /** 进入会话归属时向服务端重验整张名册（清掉幽灵行、同步归档态）。 */
  readonly onRefreshSessions?: () => void | Promise<void>;
}

export function FieldSessionsPanel(props: FieldSessionsPanelProps): ReactElement {
  const { project, sessions, settings, outcomes, bots, initialBotId } = props;
  // Same local semantics as project-follow's original closePanel: the inline SessionEditor cancel
  // button closes this panel locally (no request, draft dropped) and it can be reopened below.
  const [collapsed, setCollapsed] = useState(false);
  const refreshSessions = props.onRefreshSessions;

  // 每次挂载（进入「会话归属」子页）都向服务端重验一次名册。
  useEffect(() => {
    if (!refreshSessions) return;
    void refreshSessions();
  }, [refreshSessions]);

  // Real project-follow api client (its own tag-cache scope; talks to /superfish/api/n1/*).
  const stageClients = useMemo(() => createStageN1Clients(), []);
  const client = stageClients.projectClient;
  const command = useCommand();
  // Bots were already loaded by the page with the real `/n1/bots/options` route; mirror them into
  // the `useLoad` handle shape the reused panel expects.
  const botsLoad = useLoad<N1BotOption[]>(() => Promise.resolve([...bots]), "伙伴列表");

  const workspace: Workspace = {
    client,
    data: { project, sessions: [...sessions], settings, outcomes: [...outcomes] },
    patch: (next) => {
      props.onPatchData({
        ...(next.project ? { detail: next.project } : {}),
        ...(next.sessions ? { sessions: [...next.sessions] } : {}),
        ...(next.settings ? { settings: next.settings } : {}),
        ...(next.outcomes ? { outcomes: [...next.outcomes] } : {}),
      });
    },
    busy: command.busy,
    run: command.run,
    openSession: props.openSession,
    footerMount: null,
    closeDialog: () => setCollapsed(true),
    openQuickCreate: undefined,
  };

  if (collapsed) {
    return (
      <div className="pf-root sf-field-sessions-reused sf-field-sessions-collapsed" data-testid="field-sessions-collapsed">
        <style>{projectStyles}</style>
        <h2 className="sf-field-sessions-collapsed-title">会话归属</h2>
        <p className="pf-hint">会话设置面板已收起，尚未保存的修改没有提交。</p>
        <button type="button" className="sf-btn sf-btn-sm" data-testid="field-sessions-reopen" onClick={() => setCollapsed(false)}>
          打开会话设置
        </button>
      </div>
    );
  }

  return (
    <div className="pf-root sf-field-sessions-reused" data-testid="field-sessions-panel" data-sf-cap="proj.session.attribution">
      <style>{projectStyles}</style>
      {command.alert}
      <SessionsPanel {...workspace} bots={botsLoad} initialBotId={initialBotId ?? undefined} />
    </div>
  );
}
