/** React binding for the per-project library-core store (useSyncExternalStore, no second store). */
import { useSyncExternalStore } from "react";
import { getLibraryStore, type LibraryCoreState, type LibraryStore } from "./store.ts";

const EMPTY: LibraryCoreState = {
  projectId: "", snapshot: null, loading: false, loaded: false, error: null, revision: 0,
  busy: false, message: null, source: { id: null, loading: false, error: null, text: "", truncated: false },
};

const noopSubscribe = (): (() => void) => () => {};
const noopSnapshot = (): LibraryCoreState => EMPTY;

export function useLibraryStore(projectId: string | null | undefined): LibraryStore | null {
  return projectId ? getLibraryStore(projectId) : null;
}

export function useLibraryCoreState(projectId: string | null | undefined): LibraryCoreState {
  const store = useLibraryStore(projectId);
  return useSyncExternalStore(store ? store.subscribe : noopSubscribe, store ? store.getState : noopSnapshot, store ? store.getState : noopSnapshot);
}
