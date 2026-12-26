/**
 * 「旁观」窗窗口状态管理器：纯 TS、无 DOM 依赖，可直接在 Node 单测。
 *
 * - 窗口最多 4 个；重复 open 只提到最前，绝不重复 retain / 不重复开窗。
 * - sessions.retain(...) → reference.ready → binding.eventSource.subscribe(...)
 * - 未 ready 就 close：随后 then 到达也会立即（且恰好一次）release，绝不订阅。
 * - 任何窗口操作都产出新的不可变 snapshot，供 React useSyncExternalStore 消费。
 */
import { projectEntries } from './reducer.ts';
import type {
  SpectateBlock,
  SpectateBindingLike,
  SpectateManagerSnapshot,
  SpectateReferenceLike,
  SpectateSessionsLike,
  SpectateStatus,
  SpectateWindowState,
} from './types.ts';

export const MAX_SPECTATE_WINDOWS = 4;
export const SPECTATE_WINDOW_WIDTH = 480;
export const SPECTATE_WINDOW_HEIGHT = 560;
export const SPECTATE_COLLAPSED_WIDTH = 320;
export const SPECTATE_COLLAPSED_HEIGHT = 52;

export interface SpectateViewport {
  readonly width: number;
  readonly height: number;
}

export interface SpectateManagerOptions {
  readonly sessions?: SpectateSessionsLike;
  readonly viewport?: () => SpectateViewport;
  readonly now?: () => number;
}

export interface SpectateSendResult {
  readonly ok: boolean;
  readonly message: string;
}

interface WindowRecord {
  state: SpectateWindowState;
  ref?: SpectateReferenceLike;
  binding?: SpectateBindingLike;
  unsubscribe?: () => void;
  released: boolean;
  closed: boolean;
  token: number;
}

function defaultViewport(): SpectateViewport {
  const host = globalThis as unknown as { innerWidth?: number; innerHeight?: number };
  return {
    width: typeof host.innerWidth === 'number' ? host.innerWidth : 1280,
    height: typeof host.innerHeight === 'number' ? host.innerHeight : 800,
  };
}

function errorText(error: unknown): string {
  if (typeof error === 'string' && error.length > 0) return error;
  if (error && typeof error === 'object') {
    const record = error as { message?: unknown; code?: unknown; reason?: unknown };
    if (typeof record.message === 'string' && record.message.length > 0) return record.message;
    if (typeof record.reason === 'string' && record.reason.length > 0) return record.reason;
    if (typeof record.code === 'string' && record.code.length > 0) return record.code;
  }
  return '未知错误';
}

function failedPromptMessage(result: unknown): string | null {
  if (result === null || result === undefined || typeof result !== 'object') return null;
  const record = result as { ok?: unknown; error?: unknown };
  if (record.ok === false || (record.error !== undefined && record.error !== null && record.error !== '')) {
    const detail = record.error === undefined ? '' : errorText(record.error);
    return detail && detail !== '未知错误' ? `投递失败：${detail}` : '投递失败，请稍后再试';
  }
  return null;
}

export class SpectateManager {
  private readonly records = new Map<string, WindowRecord>();
  private readonly listeners = new Set<() => void>();
  private snapshot: SpectateManagerSnapshot = { windows: [] };
  private readonly options: SpectateManagerOptions;
  private readonly viewport: () => SpectateViewport;
  private zSeq = 0;
  private tokenSeq = 0;
  private openSeq = 0;
  private disposed = false;

  constructor(options: SpectateManagerOptions = {}) {
    this.options = options;
    this.viewport = options.viewport ?? defaultViewport;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): SpectateManagerSnapshot => this.snapshot;

  getWindow(sessionId: string): SpectateWindowState | undefined {
    return this.records.get(sessionId)?.state;
  }

  private emit(): void {
    const windows = [...this.records.values()]
      .map((record) => record.state)
      .sort((left, right) => left.z - right.z);
    this.snapshot = { windows };
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A subscriber must never break the manager or other subscribers.
      }
    }
  }

  private update(record: WindowRecord, patch: Partial<SpectateWindowState>): void {
    if (record.closed) return;
    record.state = { ...record.state, ...patch };
    this.emit();
  }

  private releaseRecord(record: WindowRecord): void {
    if (record.released) return;
    record.released = true;
    try {
      record.ref?.release();
    } catch {
      // Release is best effort; the window is already gone from the user's view.
    }
    record.ref = undefined;
  }

  private clampPosition(x: number, y: number, width: number, height: number): { x: number; y: number } {
    const view = this.viewport();
    const maxX = Math.max(0, view.width - width);
    const maxY = Math.max(0, view.height - height);
    return {
      x: Math.min(Math.max(0, x), maxX),
      y: Math.min(Math.max(0, y), maxY),
    };
  }

  /** 打开（或把已有窗口提到最前）。返回是否得到/保留了该窗口。 */
  open(sessionId: string, title = '未命名会话'): boolean {
    if (this.disposed || typeof sessionId !== 'string' || sessionId.length === 0) return false;
    const existing = this.records.get(sessionId);
    if (existing) {
      this.update(existing, { z: ++this.zSeq, collapsed: false });
      return true;
    }
    if (this.records.size >= MAX_SPECTATE_WINDOWS) {
      const evictable = [...this.records.values()].find((record) => !record.state.pinned);
      if (evictable === undefined) return false; // 4 个全置顶：拒绝新开，保留现有窗口（见单测）
      this.close(evictable.state.sessionId);
    }
    const slot = this.openSeq % 4;
    this.openSeq += 1;
    const position = this.clampPosition(120 + slot * 36, 100 + slot * 36, SPECTATE_WINDOW_WIDTH, SPECTATE_WINDOW_HEIGHT);
    const initialStatus: SpectateStatus = this.options.sessions
      ? { phase: 'unknown', label: '正在读取…' }
      : { phase: 'unknown', label: '会话观察服务尚未就绪' };
    const record: WindowRecord = {
      state: {
        sessionId,
        title: title.trim() || '未命名会话',
        x: position.x,
        y: position.y,
        width: SPECTATE_WINDOW_WIDTH,
        height: SPECTATE_WINDOW_HEIGHT,
        z: ++this.zSeq,
        collapsed: false,
        pinned: false,
        follow: true,
        loadState: this.options.sessions ? 'loading' : 'unavailable',
        errorMessage: this.options.sessions ? null : '会话观察服务尚未就绪，请稍后重试',
        blocks: [],
        status: initialStatus,
        revision: 0,
        sending: false,
        sendReceipt: null,
        sendReceiptOk: null,
      },
      released: false,
      closed: false,
      token: 0,
    };
    this.records.set(sessionId, record);
    this.emit();
    this.attach(record);
    return true;
  }

  private attach(record: WindowRecord): void {
    const sessions = this.options.sessions;
    if (!sessions) {
      this.update(record, {
        loadState: 'unavailable',
        errorMessage: '会话观察服务尚未就绪，请稍后重试',
        status: { phase: 'unknown', label: '会话观察服务尚未就绪' },
      });
      return;
    }
    const token = ++this.tokenSeq;
    record.token = token;
    let ref: SpectateReferenceLike;
    try {
      ref = sessions.retain(record.state.sessionId, { source: 'superfishSpectate' });
    } catch (error) {
      this.update(record, {
        loadState: 'error',
        errorMessage: `读取会话失败：${errorText(error)}`,
        status: { phase: 'error', label: '读取失败' },
      });
      return;
    }
    record.ref = ref;
    record.released = false;
    try {
      void Promise.resolve(ref.ready).then(
        (binding) => this.handleReady(record, token, binding),
        (error) => this.handleReadyError(record, token, error),
      );
    } catch (error) {
      record.released = false;
      this.handleReadyError(record, token, error);
    }
  }

  private handleReady(record: WindowRecord, token: number, binding: SpectateBindingLike): void {
    if (record.closed || record.token !== token || this.records.get(record.state.sessionId) !== record) {
      this.releaseRecord(record);
      return;
    }
    try {
      record.binding = binding;
      const source = binding.eventSource;
      record.unsubscribe = source.subscribe(() => this.refresh(record, token));
      const projection = projectEntries(source.getSnapshot().entries);
      record.state = {
        ...record.state,
        loadState: 'ready',
        errorMessage: null,
        blocks: projection.blocks,
        status: projection.status,
        revision: record.state.revision + 1,
      };
      this.emit();
    } catch (error) {
      this.handleReadyError(record, token, error);
    }
  }

  private handleReadyError(record: WindowRecord, token: number, error: unknown): void {
    if (record.closed || record.token !== token || this.records.get(record.state.sessionId) !== record) {
      this.releaseRecord(record);
      return;
    }
    this.releaseRecord(record);
    this.update(record, {
      loadState: 'error',
      errorMessage: `读取会话失败：${errorText(error)}`,
      status: { phase: 'error', label: '读取失败' },
    });
  }

  private refresh(record: WindowRecord, token: number): void {
    if (record.closed || record.token !== token) return;
    try {
      const snapshot = record.binding?.eventSource.getSnapshot();
      if (!snapshot) return;
      const projection = projectEntries(snapshot.entries);
      record.state = {
        ...record.state,
        blocks: projection.blocks,
        status: projection.status,
        revision: record.state.revision + 1,
      };
      this.emit();
    } catch {
      // A transient read failure must not tear down an already visible window.
    }
  }

  /** 读取失败 / 服务未就绪后的重试。 */
  retry(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    if (record.unsubscribe) {
      try {
        record.unsubscribe();
      } catch {
        // ignore
      }
      record.unsubscribe = undefined;
    }
    this.releaseRecord(record);
    record.binding = undefined;
    record.released = false;
    record.state = {
      ...record.state,
      loadState: this.options.sessions ? 'loading' : 'unavailable',
      errorMessage: this.options.sessions ? null : '会话观察服务尚未就绪，请稍后重试',
      status: { phase: 'unknown', label: this.options.sessions ? '正在读取…' : '会话观察服务尚未就绪' },
      revision: record.state.revision + 1,
    };
    this.emit();
    this.attach(record);
  }

  close(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    this.records.delete(sessionId);
    record.closed = true;
    if (record.unsubscribe) {
      try {
        record.unsubscribe();
      } catch {
        // ignore
      }
      record.unsubscribe = undefined;
    }
    this.releaseRecord(record);
    this.emit();
  }

  setCollapsed(sessionId: string, collapsed: boolean): void {
    const record = this.records.get(sessionId);
    if (record) this.update(record, { collapsed });
  }

  setPinned(sessionId: string, pinned: boolean): void {
    const record = this.records.get(sessionId);
    if (record) this.update(record, { pinned });
  }

  move(sessionId: string, x: number, y: number): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    const width = record.state.collapsed ? SPECTATE_COLLAPSED_WIDTH : record.state.width;
    const height = record.state.collapsed ? SPECTATE_COLLAPSED_HEIGHT : record.state.height;
    const next = this.clampPosition(x, y, width, height);
    this.update(record, { x: next.x, y: next.y });
  }

  bringToFront(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (record) this.update(record, { z: ++this.zSeq });
  }

  toggleFollow(sessionId: string, follow?: boolean): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    this.update(record, { follow: follow === undefined ? !record.state.follow : follow });
  }

  /** 「递句话」：同一窗口同时只允许一个在途发送，防双击连发。 */
  async sendNote(sessionId: string, text: string, mode: 'queue' | 'steer' = 'queue'): Promise<SpectateSendResult> {
    const record = this.records.get(sessionId);
    if (!record) return { ok: false, message: '这个旁观窗口已经关闭了' };
    const trimmed = text.trim();
    if (trimmed.length === 0) return { ok: false, message: '先写一句想递的话' };
    if (trimmed.length > 2000) return { ok: false, message: '一次最多 2000 字，请精简后再发' };
    if (record.state.sending) return { ok: false, message: '上一条还在投递中，请稍候' };
    if (record.state.loadState !== 'ready' || !record.binding) {
      return { ok: false, message: '会话还在连接，稍后再试' };
    }
    this.update(record, { sending: true, sendReceipt: null, sendReceiptOk: null });
    let outcome: SpectateSendResult;
    try {
      const suffix = Math.random().toString(36).slice(2, 8);
      const requestId = `spectate-${this.options.now ? this.options.now() : Date.now()}-${suffix}`;
      const result = await record.binding.session.prompt(
        [{ type: 'text', text: trimmed }],
        mode,
        undefined,
        requestId,
      );
      const failure = failedPromptMessage(result);
      outcome = failure
        ? { ok: false, message: failure }
        : { ok: true, message: mode === 'queue' ? '已投递给伙伴（排队发送）' : '已投递给伙伴（插话提示）' };
    } catch (error) {
      outcome = { ok: false, message: `投递没有成功：${errorText(error)}` };
    }
    if (!record.closed && this.records.get(sessionId) === record) {
      this.update(record, {
        sending: false,
        sendReceipt: outcome.message,
        sendReceiptOk: outcome.ok,
      });
    }
    return outcome;
  }

  /** 插件卸载时清理全部订阅、引用与窗口。 */
  disposeAll(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const record of this.records.values()) {
      record.closed = true;
      if (record.unsubscribe) {
        try {
          record.unsubscribe();
        } catch {
          // ignore
        }
        record.unsubscribe = undefined;
      }
      this.releaseRecord(record);
    }
    this.records.clear();
    this.emit();
    this.listeners.clear();
  }
}

export function createSpectateManager(options: SpectateManagerOptions = {}): SpectateManager {
  return new SpectateManager(options);
}

export type { SpectateBlock };
