/**
 * Loads the real forwarding targets for the current host session from the real context-card API.
 * Never falls back to `SAMPLE2_DEFAULT_FORWARD_PEERS` (sample data must not appear in production).
 */
import { useEffect, useState } from "react";
import type { ForwardDialogPeer } from "../surface-dsh/sample2-types.ts";
import { loadNativeContextCard, toForwardDialogPeers } from "./sessionLink.ts";

export interface ForwardTargetsState {
  readonly peers: readonly ForwardDialogPeer[];
  readonly sessionUid: string | null;
  readonly projectKey: string | null;
  readonly loading: boolean;
}

const EMPTY_TARGETS: ForwardTargetsState = { peers: [], sessionUid: null, projectKey: null, loading: false };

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
          setState(EMPTY_TARGETS);
          return;
        }
        setState({
          peers: toForwardDialogPeers(link.data),
          sessionUid: link.sessionUid,
          projectKey: typeof link.data.projectKey === "string" ? link.data.projectKey : null,
          loading: false,
        });
      })
      .catch(() => {
        if (alive) setState(EMPTY_TARGETS);
      });
    return () => {
      alive = false;
    };
  }, [hostSessionId, enabled]);
  return state;
}
