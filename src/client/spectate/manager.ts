/**
 * 「旁观」窗窗口状态管理器：纯 TS、无 DOM 依赖，可直接在 Node 单测。
 *
 * - 窗口最多 4 个；重复 open 只提到最前，绝不重复 retain / 不重复开窗。
 * - 每次 open/retry 重新解析最新的 sessions 服务（可为 ctx.sessions 或 ctx.get('sessions')）。
 * - 每次 retain 是一个独立的 attempt：迟到的 ready 只碰自己的 ref，绝不影响新 attempt。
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
  /** 每次 open/retry 时调用，返回当时最新的会话服务（可应对延迟就绪或服务替换）。 */
  readonly resolveSessions?: () => SpectateSessionsLike | undefined;
  readonly viewport?: () => SpectateViewport;
  readonly now?: () => number;
}

export interface SpectateSendResult {
  readonly ok: boolean;
  readonly message: string;
}

/** 一次 sessions.retain 的独立所有权记录：旧 attempt 的迟到回调碰不到新 attempt。 */
interface RetentionAttempt {
  readonly token: number;
  readonly ref: SpectateReferenceLike;
  released: boolean;
  binding?: SpectateBindingLike;
  unsubscribe?: () => void;
}

interface WindowRecord {
  state: SpectateWindowState;
  attempt?: RetentionAttempt;
  closed: boolean;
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

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function detailText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.message === 'string' && record.message.length > 0) return record.message;
    try {
      const text = JSON.stringify(value, null, 2);
      if (typeof text === 'string' && text.length > 0 && text !== '{}') return text;
    } catch {
      // fall through to scalar fields
    }
    if (typeof record.reason === 'string' && record.reason.length > 0) return record.reason;
    if (typeof record.code === 'string' && record.code.length > 0) return record.code;
  }
  return '';
}

function firstDetail(...values: unknown[]): string {
  for (const value of values) {
    const text = detailText(value);
    if (text.length > 0) return text;
  }
  return '';
}

/**
 * 解释 sessions.prompt() 的返回值。只有内层 value.accepted === true 才算投递成功；
 * 其余所有分支都尝试原样提取 value.reason / value.error / value.message / 顶层 error，
 * 有则并入失败回执，无则给出通用「发送未获确认回执」。
 */
export function interpretSpectatePromptResult(result: unknown, mode: 'queue' | 'steer'): SpectateSendResult {
  const success = mode === 'queue' ? '已投递给伙伴（排队发送）' : '已投递给伙伴（插话提示）';
  if (result !== null && typeof result === 'object') {
    const record = result as Record<string, unknown>;
    const value = asRecord(record.value);
    if (record.ok === true && value.accepted === true) return { ok: true, message: success };
    const detail = firstDetail(
      value.reason,
      value.error,
      value.message,
      record.reason,
      record.error,
      record.message,
    );
    return detail.length > 0
      ? { ok: false, message: `发送未获确认回执：${detail}` }
      : { ok: false, message: '发送未获确认回执' };
  }
  return { ok: false, message: '发送未获确认回执' };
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

  /** 每次 open/retry 都重新解析：不缓存启动时的 undefined 或旧服务引用。 */
  private currentSessions(): SpectateSessionsLike | undefined {
    try {
      const resolved = this.options.resolveSessions?.();
      if (resolved && typeof (resolved as { retain?: unknown }).retain === 'function') return resolved;
    } catch {
      // fall through to the static option
    }
    const direct = this.options.sessions;
    return direct && typeof (direct as { retain?: unknown }).retain === 'function' ? direct : undefined;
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

  private releaseAttempt(attempt: RetentionAttempt): void {
    if (attempt.released) return;
    attempt.released = true;
    attempt.binding = undefined;
    try {
      attempt.ref.release();
    } catch {
      // Release is best effort; the window is already gone from the user's view.
    }
  }

  private detachAttempt(attempt: RetentionAttempt | undefined): void {
    if (!attempt) return;
    if (attempt.unsubscribe) {
      try {
        attempt.unsubscribe();
      } catch {
        // ignore a host subscription already torn down
      }
      attempt.unsubscribe = undefined;
    }
    attempt.binding = undefined;
    this.releaseAttempt(attempt);
  }

  private isCurrentAttempt(record: WindowRecord, attempt: RetentionAttempt): boolean {
    return !record.closed && this.records.get(record.state.sessionId) === record && record.attempt === attempt;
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
    const sessionsReady = this.currentSessions() !== undefined;
    const initialStatus: SpectateStatus = sessionsReady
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
        loadState: sessionsReady ? 'loading' : 'unavailable',
        errorMessage: sessionsReady ? null : '会话观察服务尚未就绪，请稍后重试',
        blocks: [],
        status: initialStatus,
        revision: 0,
        sending: false,
        sendReceipt: null,
        sendReceiptOk: null,
      },
      closed: false,
    };
    this.records.set(sessionId, record);
    this.emit();
    this.attach(record);
    return true;
  }

  private attach(record: WindowRecord): void {
    const sessions = this.currentSessions();
    if (!sessions) {
      this.update(record, {
        loadState: 'unavailable',
        errorMessage: '会话观察服务尚未就绪，请稍后重试',
        status: { phase: 'unknown', label: '会话观察服务尚未就绪' },
      });
      return;
    }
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
    const attempt: RetentionAttempt = { token: ++this.tokenSeq, ref, released: false };
    record.attempt = attempt;
    try {
      void Promise.resolve(ref.ready).then(
        (binding) => this.handleReady(record, attempt, binding),
        (error) => this.handleReadyError(record, attempt, error),
      );
    } catch (error) {
      this.handleReadyError(record, attempt, error);
    }
  }

  private handleReady(record: WindowRecord, attempt: RetentionAttempt, binding: SpectateBindingLike): void {
    if (!this.isCurrentAttempt(record, attempt)) {
      this.detachAttempt(attempt);
      return;
    }
    try {
      attempt.binding = binding;
      const source = binding.eventSource;
      attempt.unsubscribe = source.subscribe(() => this.refresh(record, attempt));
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
      this.detachAttempt(attempt);
      this.handleReadyError(record, attempt, error);
    }
  }

  private handleReadyError(record: WindowRecord, attempt: RetentionAttempt, error: unknown): void {
    if (!this.isCurrentAttempt(record, attempt)) {
      this.detachAttempt(attempt);
      return;
    }
    this.detachAttempt(attempt);
    this.update(record, {
      loadState: 'error',
      errorMessage: `读取会话失败：${errorText(error)}`,
      status: { phase: 'error', label: '读取失败' },
    });
  }

  private refresh(record: WindowRecord, attempt: RetentionAttempt): void {
    if (record.closed || record.attempt !== attempt || this.records.get(record.state.sessionId) !== record) return;
    try {
      const snapshot = attempt.binding?.eventSource.getSnapshot();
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

  /** 读取失败 / 服务未就绪后的重试：先彻底断开旧 attempt，再按最新服务重新 retain。 */
  retry(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    this.detachAttempt(record.attempt);
    record.attempt = undefined;
    const sessionsReady = this.currentSessions() !== undefined;
    record.state = {
      ...record.state,
      loadState: sessionsReady ? 'loading' : 'unavailable',
      errorMessage: sessionsReady ? null : '会话观察服务尚未就绪，请稍后重试',
      status: { phase: 'unknown', label: sessionsReady ? '正在读取…' : '会话观察服务尚未就绪' },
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
    this.detachAttempt(record.attempt);
    record.attempt = undefined;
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

  private failSend(record: WindowRecord, message: string): SpectateSendResult {
    this.update(record, { sendReceipt: message, sendReceiptOk: false });
    return { ok: false, message };
  }

  /** 「递句话」：同一窗口同时只允许一个在途发送，防双击连发。 */
  async sendNote(sessionId: string, text: string, mode: 'queue' | 'steer' = 'queue'): Promise<SpectateSendResult> {
    const record = this.records.get(sessionId);
    if (!record) return { ok: false, message: '这个旁观窗口已经关闭了' };
    const trimmed = text.trim();
    if (trimmed.length === 0) return this.failSend(record, '先写一句想递的话');
    if (trimmed.length > 2000) return this.failSend(record, '一次最多 2000 字，请精简后再发');
    if (record.state.sending) return this.failSend(record, '上一条还在投递中，请稍候');
    if (record.state.loadState !== 'ready' || !record.attempt?.binding) {
      return this.failSend(record, '会话还在连接，稍后再试');
    }
    this.update(record, { sending: true, sendReceipt: null, sendReceiptOk: null });
    let outcome: SpectateSendResult;
    try {
      const suffix = Math.random().toString(36).slice(2, 8);
      const requestId = `spectate-${this.options.now ? this.options.now() : Date.now()}-${suffix}`;
      const result = await record.attempt.binding.session.prompt(
        [{ type: 'text', text: trimmed }],
        mode,
        undefined,
        requestId,
      );
      outcome = interpretSpectatePromptResult(result, mode);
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
      this.detachAttempt(record.attempt);
      record.attempt = undefined;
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
