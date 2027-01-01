/**
 * Shared view helpers for the 3.0 library-core data layer.
 * Re-exports the single source of truth in pages/projects/libraryView.ts (never a second copy)
 * and adds the four-state counter + the session-note predicate used by both the modal and rail.
 */
import type { LibraryItem } from "../../domain/library.ts";
import { categories } from "../pages/projects/libraryView.ts";

export {
  categories, kindOptions, sourceLabels, stateLabels, originLabels, referenceDraft, editDraft, matchesLibraryItem,
} from "../pages/projects/libraryView.ts";
export type { LibraryDraft, LibrarySource, LibraryState } from "../pages/projects/libraryView.ts";

export interface LibraryStateCounts {
  readonly all: number;
  readonly active: number;
  readonly pending: number;
  readonly archived: number;
  readonly ignored: number;
}

/** Counts for the four states plus the all-state total; pure over a snapshot's items. */
export function stateCounts(items: readonly LibraryItem[]): LibraryStateCounts {
  const out = { all: items.length, active: 0, pending: 0, archived: 0, ignored: 0 };
  for (const item of items) {
    if (item.state === "active") out.active += 1;
    else if (item.state === "pending") out.pending += 1;
    else if (item.state === "archived") out.archived += 1;
    else if (item.state === "ignored") out.ignored += 1;
  }
  return out;
}

/** 会话便签 = a note-kind library item synced from a session note. */
export function isSessionNote(item: Pick<LibraryItem, "kind" | "environment">): boolean {
  return item.kind === "note" && item.environment === "会话便签";
}

/** The human label for a kind, taken from the one shared category table. */
export function kindLabel(kind: keyof typeof categories): string {
  return categories[kind].label;
}
