/**
 * Loads the real forwarding targets for the current host session from the real context-card API.
 * Never falls back to `SAMPLE2_DEFAULT_FORWARD_PEERS` (sample data must not appear in production).
 */
import { useEffect, useState } from "react";
import type { ForwardDialogPeer } from "../surface-dsh/sample2-types.ts";
import { contextCardProjectId, loadNativeContextCard, toForwardDialogPeers } from "./sessionLink.ts";

export interface ForwardTargetsState {
  readonly peers: readonly ForwardDialogPeer[];
  readonly sessionUid: string | null;
  readonly projectKey: string | null;
  /** W4 M2 FE O2: real sf_projects.project_id (the id /library and /artifacts accept). */
  readonly projectId: string | null;
  readonly loading: boolean;
  readonly unbound: boolean;
  readonly error: string | null;
}

const EMPTY_TARGETS: ForwardTargetsState = {
  peers: [],
  sessionUid: null,
  projectKey: null,
  projectId: null,
  loading: false,
  unbound: false,
  error: null,
};

export function useForwardTargets(hostSessionId: string | undefined, enabled: boolean): ForwardTargetsState {
  const [state, setState] = useState<ForwardTargetsState>(EMPTY_TARGETS);
  useEffect(() => {
    let alive = true;
    if (!enabled || !hostSessionId) {
      setState(EMPTY_TARGETS);
      return;
    }
    setState({ ...EMPTY_TARGETS, loading: true });
    loadNativeContextCard(hostSessionId)
      .then((link) => {
        if (!alive) return;
        if (!link) {
          setState({ ...EMPTY_TARGETS, unbound: true });
          return;
        }
        setState({
          peers: toForwardDialogPeers(link.data),
          sessionUid: link.sessionUid,
          projectKey: typeof link.data.projectKey === "string" ? link.data.projectKey : null,
          projectId: contextCardProjectId(link.data) ?? (typeof link.data.projectKey === "string" ? link.data.projectKey : null),
          loading: false,
          unbound: false,
          error: null,
        });
      })
      .catch(() => {
        if (alive) setState({ ...EMPTY_TARGETS, error: "转发目标读取失败，请稍后重试" });
      });
    return () => {
      alive = false;
    };
  }, [hostSessionId, enabled]);
  return state;
}

/** Honest in-dialog note: loading / unbound guidance / load failure (never a silent empty list). */
export function forwardTargetsNotice(state: ForwardTargetsState): string | null {
  if (state.loading) return "正在读取转发目标…";
  if (state.error) return state.error;
  if (state.unbound) return "当前会话尚未绑定项目，暂时没有可用的转发目标";
  return null;
}
