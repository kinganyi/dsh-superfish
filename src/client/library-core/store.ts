/**
 * Shared library-core store: one snapshot store per projectId, consumed by both the sidebar
 * materials workbench and any 3.0 surface. Uses a generation counter so a slow old response
 * can never overwrite a newer one (project switch or repeated refresh).
 */
import type { LibraryMutation, LibrarySnapshot } from "../../domain/library.ts";
import { defaultLibraryClient, type LibraryClient } from "./client.ts";

export interface LibrarySourceState {
  readonly id: string | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly text: string;
  readonly truncated: boolean;
}

export interface LibraryCoreState {
  readonly projectId: string;
  readonly snapshot: LibrarySnapshot | null;
  readonly loading: boolean;
  readonly loaded: boolean;
  readonly error: string | null;
  /** Monotonic commit counter: increments only when a newer snapshot is committed. */
  readonly revision: number;
  readonly busy: boolean;
  readonly message: string | null;
  readonly source: LibrarySourceState;
}

export interface LibraryStore {
  readonly projectId: string;
  subscribe(listener: () => void): () => void;
  getState(): LibraryCoreState;
  refresh(): Promise<void>;
  ensureLoaded(): Promise<void>;
  mutate(body: LibraryMutation): Promise<boolean>;
  loadSource(id: string): Promise<void>;
  authorizeForSession(itemId: string, sessionUid: string): Promise<boolean>;
  setMessage(message: string | null): void;
}

const EMPTY_SOURCE: LibrarySourceState = { id: null, loading: false, error: null, text: "", truncated: false };

const ACTION_MESSAGE: Record<string, string> = {
  save: "已保存", accept: "已收录", ignore: "已移至已忽略", restore: "已恢复",
  archive: "已归档", link: "已关联项目", unlink: "已解除引用", share: "已更新访问权限",
  grant: "已更新授权会话", rotate: "已更新原凭据", delete: "已删除凭据",
};

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "资料服务暂时不可用，请稍后重试";
}

class LibraryStoreImpl implements LibraryStore {
  readonly projectId: string;
  private readonly client: LibraryClient;
  private state: LibraryCoreState;
  private readonly listeners = new Set<() => void>();
  private refreshGen = 0;
  private sourceGen = 0;

  constructor(projectId: string, client: LibraryClient) {
    this.projectId = projectId;
    this.client = client;
    this.state = {
      projectId, snapshot: null, loading: false, loaded: false, error: null, revision: 0,
      busy: false, message: null, source: EMPTY_SOURCE,
    };
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getState = (): LibraryCoreState => this.state;

  private set(partial: Partial<LibraryCoreState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* listener errors are isolated */ }
    }
  }

  async refresh(): Promise<void> {
    const gen = ++this.refreshGen;
    this.set({ loading: true, error: null });
    try {
      const snapshot = await this.client.snapshot(this.projectId);
      if (gen !== this.refreshGen) return;
      this.set({ snapshot, loaded: true, loading: false, error: null, revision: this.state.revision + 1 });
    } catch (error) {
      if (gen !== this.refreshGen) return;
      this.set({ loading: false, error: messageOf(error) });
    }
  }

  async ensureLoaded(): Promise<void> {
    if (this.state.loaded || this.state.loading) return;
    await this.refresh();
  }

  async mutate(body: LibraryMutation): Promise<boolean> {
    if (this.state.busy) return false;
    this.set({ busy: true, error: null, message: null });
    try {
      await this.client.mutate(body);
      this.set({ busy: false, message: ACTION_MESSAGE[body.action] ?? "已保存" });
      await this.refresh();
      return true;
    } catch (error) {
      this.set({ busy: false, error: messageOf(error) });
      return false;
    }
  }

  async loadSource(id: string): Promise<void> {
    const gen = ++this.sourceGen;
    this.set({ source: { id, loading: true, error: null, text: "", truncated: false } });
    try {
      const result = await this.client.source(id);
      if (gen !== this.sourceGen) return;
      this.set({ source: { id, loading: false, error: null, text: result.text, truncated: result.truncated } });
    } catch (error) {
      if (gen !== this.sourceGen) return;
      this.set({ source: { id, loading: false, error: messageOf(error), text: "", truncated: false } });
    }
  }

  async authorizeForSession(itemId: string, sessionUid: string): Promise<boolean> {
    if (this.state.busy) return false;
    this.set({ busy: true, error: null, message: null });
    try {
      const result = await this.client.authorizeForSession(itemId, sessionUid);
      this.set({ busy: false, message: result.message });
      await this.refresh();
      return true;
    } catch (error) {
      this.set({ busy: false, error: messageOf(error) });
      return false;
    }
  }

  setMessage(message: string | null): void { this.set({ message }); }
}

const stores = new Map<string, LibraryStoreImpl>();

export function getLibraryStore(projectId: string, options?: { client?: LibraryClient }): LibraryStore {
  let store = stores.get(projectId);
  if (!store) {
    store = new LibraryStoreImpl(projectId, options?.client ?? defaultLibraryClient());
    stores.set(projectId, store);
  }
  return store;
}

/** Test helper: drop every cached per-project store (never called in production). */
export function resetLibraryStores(): void { stores.clear(); }
