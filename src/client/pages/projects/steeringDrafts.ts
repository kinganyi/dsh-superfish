/**
 * Per-project, per-room draft memory for the project steering composer.
 *
 * DSH mounts the SuperFish panel from a keyed host slot, so switching conversations
 * unmounts the whole React tree; switching SuperFish tabs can also release a page.
 * A module-scope map survives for the renderer lifetime, and sessionStorage keeps the
 * same draft across a window reload. Entries are keyed by project + room so switching
 * projects never cross-contaminates drafts; a successful send clears the entry.
 */
import type { ChatDraft } from "./ChatComposer.tsx";

const STORAGE_PREFIX = "superfish.steeringDraft.v2:";
const memory = new Map<string, ChatDraft>();
const listeners = new Set<(projectKey: string, roomId: string) => void>();

function notifyDraftChange(projectKey: string, roomId: string): void {
  for (const listener of [...listeners]) {
    try {
      listener(projectKey, roomId);
    } catch {
      // A listener must never break the persistence path.
    }
  }
}

/**
 * Subscribe to durable draft writes/clears (including those made by another
 * mounted SteeringConsole instance for the same project). This keeps a
 * remounted composer in sync when an in-flight send started before a project
 * switch resolves and clears the stored draft.
 */
export function subscribeSteeringDraftChanges(
  listener: (projectKey: string, roomId: string) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function storageKey(projectKey: string, roomId: string): string {
  return STORAGE_PREFIX + projectKey + ":" + roomId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDraft(raw: unknown): ChatDraft | null {
  if (!isRecord(raw) || typeof raw.body !== "string") return null;
  const attachments: ChatDraft["attachments"] = Array.isArray(raw.attachments)
    ? raw.attachments.filter(isRecord).flatMap((att) => {
        if (typeof att.dataUrl !== "string" || typeof att.name !== "string") return [];
        return [{
          id: typeof att.id === "string" ? att.id : "",
          name: att.name,
          mime: typeof att.mime === "string" ? att.mime : "image/png",
          size: typeof att.size === "number" && Number.isFinite(att.size) ? att.size : 0,
          dataUrl: att.dataUrl,
        }];
      })
    : [];
  const reply = isRecord(raw.reply) && typeof raw.reply.threadId === "string"
    ? { threadId: raw.reply.threadId, snippet: typeof raw.reply.snippet === "string" ? raw.reply.snippet : "" }
    : null;
  return {
    body: raw.body,
    recipient: typeof raw.recipient === "string" && raw.recipient.length > 0 ? raw.recipient : "default",
    attachments,
    reply,
    error: typeof raw.error === "string" ? raw.error : "",
  };
}

export function hasSteeringDraftContent(draft: ChatDraft | undefined): boolean {
  return Boolean(draft && (draft.body.length > 0 || draft.attachments.length > 0 || draft.reply !== null || draft.error.length > 0));
}

export function loadSteeringDraft(projectKey: string, roomId: string): ChatDraft | undefined {
  if (!projectKey || !roomId) return undefined;
  const key = storageKey(projectKey, roomId);
  const cached = memory.get(key);
  if (cached) return cached;
  try {
    if (typeof sessionStorage === "undefined") return undefined;
    const raw = sessionStorage.getItem(key);
    if (!raw) return undefined;
    const parsed = parseDraft(JSON.parse(raw));
    if (parsed) memory.set(key, parsed);
    return parsed ?? undefined;
  } catch {
    return undefined;
  }
}

export function saveSteeringDraft(projectKey: string, roomId: string, draft: ChatDraft): void {
  if (!projectKey || !roomId) return;
  const key = storageKey(projectKey, roomId);
  if (!draft.body && draft.attachments.length === 0 && !draft.reply) {
    clearSteeringDraft(projectKey, roomId);
    return;
  }
  memory.set(key, draft);
  try {
    if (typeof sessionStorage === "undefined") return;
    try {
      sessionStorage.setItem(key, JSON.stringify(draft));
    } catch {
      // Large pasted images can exceed the session quota; keep the typed text/reply/choices.
      sessionStorage.setItem(key, JSON.stringify({ ...draft, attachments: [] }));
    }
  } catch {
    // Module memory still restores the draft across panel/tab unmounts in this renderer.
  }
  notifyDraftChange(projectKey, roomId);
}

/** Remove a persisted draft from both module memory and sessionStorage. */
export function clearSteeringDraft(projectKey: string, roomId: string): void {
  if (!projectKey || !roomId) return;
  const key = storageKey(projectKey, roomId);
  memory.delete(key);
  try {
    if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(key);
  } catch {
    // Storage may be unavailable (private mode/quota); the in-memory copy is already cleared.
  }
  notifyDraftChange(projectKey, roomId);
}
