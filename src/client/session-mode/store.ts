/**
 * Modal request store for the native session context-menu "会话模式" entry.
 *
 * The menu action and the shell.overlay host live in different registrations, so the request
 * travels through this tiny external store (useSyncExternalStore compatible). `seq` gives every
 * open a fresh React key even when the same session is reopened immediately.
 */
export interface SessionModeDialogRequest {
  readonly hostSessionId: string;
  readonly displayTitle: string;
  readonly seq: number;
}

let current: SessionModeDialogRequest | null = null;
let nextSeq = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* one listener must not stop the rest */
    }
  }
}

export function getSessionModeRequest(): SessionModeDialogRequest | null {
  return current;
}

export function subscribeSessionMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function openSessionModeDialog(input: {
  readonly hostSessionId: string;
  readonly displayTitle?: string | null;
}): SessionModeDialogRequest {
  nextSeq += 1;
  current = {
    hostSessionId: typeof input.hostSessionId === "string" ? input.hostSessionId.trim() : "",
    displayTitle: typeof input.displayTitle === "string" ? input.displayTitle : "",
    seq: nextSeq,
  };
  notify();
  return current;
}

export function closeSessionModeDialog(): void {
  if (current === null) return;
  current = null;
  notify();
}
