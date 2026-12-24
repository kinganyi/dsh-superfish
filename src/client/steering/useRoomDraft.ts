/**
 * Per-room draft store for the steering composer.
 *
 * Key = `projectKey:roomId`. The store lives at module scope (plus a subscriber list) so a tab
 * switch, a room switch or a focus dialog never loses the typed text and pasted image list.
 */
import { useEffect, useState } from "react";

export interface RoomDraftAttachment {
  readonly id: string;
  readonly name: string;
  readonly dataUrl: string;
  readonly sizeText: string;
}

export interface RoomDraft {
  readonly text: string;
  readonly attachments: readonly RoomDraftAttachment[];
}

export interface RoomDraftController {
  readonly text: string;
  readonly attachments: readonly RoomDraftAttachment[];
  setText(text: string): void;
  addAttachment(attachment: RoomDraftAttachment): void;
  updateAttachment(id: string, patch: Partial<RoomDraftAttachment>): void;
  removeAttachment(id: string): void;
  reset(): void;
}

const DRAFT_STORE = new Map<string, RoomDraft>();
const SUBSCRIBERS = new Set<() => void>();
const EMPTY_DRAFT: RoomDraft = { text: "", attachments: [] };

export function roomDraftKey(projectKey: string, roomId: string): string {
  return `${projectKey}:${roomId}`;
}

export function peekRoomDraft(projectKey: string, roomId: string): RoomDraft {
  return DRAFT_STORE.get(roomDraftKey(projectKey, roomId)) ?? EMPTY_DRAFT;
}

export function clearRoomDrafts(): void {
  DRAFT_STORE.clear();
  for (const listener of Array.from(SUBSCRIBERS)) listener();
}

function writeRoomDraft(key: string, draft: RoomDraft): void {
  DRAFT_STORE.set(key, draft);
  for (const listener of Array.from(SUBSCRIBERS)) listener();
}

export function useRoomDraft(projectKey: string, roomId: string): RoomDraftController {
  const [, setRevision] = useState(0);
  const key = roomDraftKey(projectKey, roomId);

  useEffect(() => {
    const listener = (): void => setRevision((n) => n + 1);
    SUBSCRIBERS.add(listener);
    return () => {
      SUBSCRIBERS.delete(listener);
    };
  }, []);

  const draft = DRAFT_STORE.get(key) ?? EMPTY_DRAFT;

  const commit = (next: RoomDraft): void => {
    writeRoomDraft(key, next);
  };

  return {
    text: draft.text,
    attachments: draft.attachments,
    setText(text: string): void {
      const current = DRAFT_STORE.get(key) ?? EMPTY_DRAFT;
      commit({ ...current, text });
    },
    addAttachment(attachment: RoomDraftAttachment): void {
      const current = DRAFT_STORE.get(key) ?? EMPTY_DRAFT;
      commit({ ...current, attachments: [...current.attachments, attachment] });
    },
    updateAttachment(id: string, patch: Partial<RoomDraftAttachment>): void {
      const current = DRAFT_STORE.get(key) ?? EMPTY_DRAFT;
      commit({
        ...current,
        attachments: current.attachments.map((item) => (item.id === id ? { ...item, ...patch } : item)),
      });
    },
    removeAttachment(id: string): void {
      const current = DRAFT_STORE.get(key) ?? EMPTY_DRAFT;
      commit({ ...current, attachments: current.attachments.filter((item) => item.id !== id) });
    },
    reset(): void {
      commit(EMPTY_DRAFT);
    },
  };
}
