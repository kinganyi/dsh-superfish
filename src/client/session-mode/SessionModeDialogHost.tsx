/**
 * Platform-wide host for the session mode dialog. Registered on `shell.overlay` so it survives
 * the closing of the context menu that opened it. Renders nothing when no request is active.
 */
import { useSyncExternalStore, type ReactElement } from "react";
import {
  closeSessionModeDialog,
  getSessionModeRequest,
  subscribeSessionMode,
} from "./store.ts";
import { SessionModeDialog } from "./SessionModeDialog.tsx";

export function SessionModeDialogHost(): ReactElement | null {
  const request = useSyncExternalStore(subscribeSessionMode, getSessionModeRequest, getSessionModeRequest);
  if (!request) return null;
  return (
    <SessionModeDialog
      key={`${request.hostSessionId}:${request.seq}`}
      hostSessionId={request.hostSessionId}
      displayTitle={request.displayTitle}
      onClose={closeSessionModeDialog}
    />
  );
}
