/**
 * 「旁观」窗窗口状态管理器：纯 TS、无 DOM 依赖，可直接在 Node 单测。
 *
 * - 单实例：全局同时只存在一个旁观窗（最多 1 个）；点另一个会话时旧窗先收尾再只保留最后打开的
 *   那一个（pinned 不阻挡替换）；重复 open 同一会话只提到最前，绝不重复 retain / 不重复开窗。
 * - 每次 open/retry 重新解析最新的 sessions 服务（可为 ctx.sessions 或 ctx.get('sessions')）。
 * - 每次 retain 是一个独立的 attempt：迟到的 ready 只碰自己的 ref，绝不影响新 attempt。
 * - 未 ready 就 close：随后 then 到达也会立即（且恰好一次）release，绝不订阅。
 * - 任何窗口操作都产出新的不可变 snapshot，供 React useSyncExternalStore 消费。
 * - 短时保活池（最多 2 个、20 秒）：正常关闭已加载的小窗口后，把 ref 放进内存池；20 秒内
 *   再开同一会话直接移交。每个 ref 恰好 release 一次。
 * - 被动预热：仅在「旁观」按钮悬停 ≥250ms 或键盘 focus 时，经 ctx.remote.session.events
 *   取一页 ≤12 条的被动小页预览（TTL 3 秒、≤256KiB、仅内存）。
 */
import {
  SPECTATE_INITIAL_SEMANTIC_UNITS,
  SPECTATE_REVEAL_STEP,
  expandSpectateRevealStart,
  initialSpectateRevealStart,
  projectSpectateWindow,
} from './reducer.ts';
import { clampSpectateSize } from './size-prefs.ts';
import type {
  SpectateAnchorRect,
  SpectateBlock,
  SpectateBindingLike,
  SpectateEntryLike,
  SpectateLinkLoadResult,
  SpectateLinkSource,
  SpectateLinkTurn,
  SpectateManagerSnapshot,
  SpectatePassiveEventsFn,
  SpectateReferenceLike,
  SpectateSessionLike,
  SpectateSessionSnapshotLike,
  SpectateSessionsLike,
  SpectateStatus,
  SpectateWindowState,
} from './types.ts';

/** 单实例：全局同时只存在一个旁观窗（保留导出名兼容既有引用）。 */
export const MAX_SPECTATE_WINDOWS = 1;
export const SPECTATE_WINDOW_WIDTH = 400;
export const SPECTATE_WINDOW_HEIGHT = 360;
export const SPECTATE_COLLAPSED_WIDTH = 320;
export const SPECTATE_COLLAPSED_HEIGHT = 52;

/** 短时保活池：最多 2 个、保留 20 秒。 */
export const SPECTATE_KEEPALIVE_MAX = 2;
export const SPECTATE_KEEPALIVE_TTL_MS = 20_000;
/** 已加载 entries 超过这个数的窗口不进保活池。 */
export const SPECTATE_KEEPALIVE_MAX_ENTRIES = 600;
/** 被动小页预览 TTL / JSON 大小上限。 */
export const SPECTATE_PREVIEW_TTL_MS = 3_000;
export const SPECTATE_PREVIEW_MAX_BYTES = 256 * 1024;
/** 悬停持续多久才算「明确悬停意图」。 */
export const SPECTATE_PREFETCH_HOVER_MS = 250;
/** 外部绑定目标只读链接窗口默认轮询间隔（毫秒）；source.pollIntervalMs 可覆盖，<=0 关闭自动轮询。 */
export const SPECTATE_LINK_DEFAULT_POLL_MS = 4_000;
/** 外部只读链接窗口顶部 notice 块的固定 id。 */
export const SPECTATE_LINK_NOTICE_ID = 'spectate-link-notice';
/** 外部只读链接窗口的只读拒绝文案。 */
export const SPECTATE_LINK_READONLY_MESSAGE = '外部目标请在绑定面板确认后发送';
/** 外部只读链接窗口默认标题。 */
export const SPECTATE_LINK_DEFAULT_TITLE = '外部绑定目标';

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
  /** 短时保活池开关（默认开；单测可关）。 */
  readonly keepAlive?: boolean;
  readonly keepAliveTtlMs?: number;
  readonly keepAliveMax?: number;
  readonly keepAliveMaxEntries?: number;
  /** 运行时能力：ctx.remote.session.events（拿不到就静默跳过，直接走点击主链）。 */
  readonly resolvePassiveEvents?: () => SpectatePassiveEventsFn | undefined;
  /** 被动预览的 address 构造（普通会话 {kind:'session', sessionId}）。 */
  readonly resolvePassiveAddress?: (sessionId: string) => unknown;
  readonly hoverDelayMs?: number;
  readonly previewTtlMs?: number;
  readonly previewMaxBytes?: number;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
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
  /** 已交回短时保活池（所有权转到 keepAlivePool，不再按 attempt 释放）。 */
  parked?: boolean;
  binding?: SpectateBindingLike;
  unsubscribe?: () => void;
  /** 已处理到的 eventSource snapshot revision（按 revision 去重，不重复投影）。 */
  lastRevision?: number;
}

interface WindowRecord {
  state: SpectateWindowState;
  attempt?: RetentionAttempt;
  /** 外部绑定目标的只读链接来源句柄；缺省 = 宿主原生会话旁观。 */
  linkSource?: LinkRuntime;
  closed: boolean;
  /** loadOlder 连续无进展后停止自动请求。 */
  olderStopped?: boolean;
  olderNoProgress?: number;
}

/** 外部只读链接窗口的运行时句柄（不持有任何宿主会话引用）。 */
interface LinkRuntime {
  readonly sessionUid: string;
  readonly source: SpectateLinkSource;
  readonly title: string;
  readonly pollIntervalMs: number;
  generation: number | null;
  timer?: unknown;
  controller?: AbortController;
  inflight: boolean;
  /** 每次 load 递增；晚到的旧响应 / 关闭后的响应一律丢弃。 */
  seq: number;
  /** 已加载的全部对话块（不含顶部 notice），供 reveal 末尾语义单元与本地展开。 */
  blocks: SpectateBlock[];
  /** 当前 reveal 起点（blocks 索引）。 */
  revealStart: number;
  /** 是否至少成功加载过一次（区分首次失败与刷新中途失败）。 */
  hasLoaded: boolean;
  /** 观察到的代次切换提示（切换到新代次后保持，换源/关闭才清除）。 */
  switchNote?: string;
  /** 来源附注（如上下文裁剪提示）。 */
  note?: string;
  noticeTone: 'info' | 'warn';
  noticeText: string;
}

interface KeepAliveEntry {
  readonly sessionId: string;
  readonly title: string;
  readonly ref: SpectateReferenceLike;
  readonly binding: SpectateBindingLike;
  /** 关闭那一刻的窗口状态（含 blocks/status/revealedStartIndex，重开直接显示缓存尾部）。 */
  readonly state: SpectateWindowState;
  readonly savedAt: number;
  timer?: unknown;
  released: boolean;
}

interface PreviewEntry {
  readonly entries: readonly SpectateEntryLike[];
  readonly at: number;
}

interface ActivePrefetch {
  readonly sessionId: string;
  readonly controller: AbortController;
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

/** 读可选 SessionFace 快照（旧 fake 没有 getSnapshot 时返回 undefined，按老路径走 ready）。 */
function readSessionSnapshot(session: SpectateSessionLike | undefined): SpectateSessionSnapshotLike | undefined {
  if (!session || typeof session.getSnapshot !== 'function') return undefined;
  try {
    const snapshot = session.getSnapshot();
    return snapshot && typeof snapshot === 'object' ? snapshot : undefined;
  } catch {
    return undefined;
  }
}

/** SessionFace 的 openState === 'error' 不能因为 ready resolve 就被当成空列表。 */
function sessionFailure(session: SpectateSessionLike | undefined): string | undefined {
  const snapshot = readSessionSnapshot(session);
  if (!snapshot) return undefined;
  if (snapshot.openState === 'error') {
    const text = detailText(snapshot.openError);
    return text.length > 0 ? text : '会话打开失败';
  }
  return undefined;
}

/** 从 ctx.remote.session.events 的返回值（RemoteResult<SessionEventsPage>）里取 records。 */
export function previewEntriesFromResult(result: unknown): readonly SpectateEntryLike[] | undefined {
  if (result === null || result === undefined) return undefined;
  let value: unknown = result;
  if (typeof result === 'object') {
    const record = result as Record<string, unknown>;
    if (typeof record.ok === 'boolean') {
      if (!record.ok) return undefined;
      value = record.value;
    }
  }
  if (!value || typeof value !== 'object') return undefined;
  const page = value as Record<string, unknown>;
  const candidate = Array.isArray(page.records) ? page.records : page.entries;
  if (!Array.isArray(candidate)) return undefined;
  return candidate as readonly SpectateEntryLike[];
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

/** 外部绑定目标的窗口 key：始终带 `agent-link:` 前缀，绝不与宿主原生 sessionId 冲突。 */
export function agentLinkWindowKey(sessionUid: string): string {
  return `agent-link:${sessionUid}`;
}

/**
 * 外部只读观察接口返回的回合 → 旁观渲染块。纯函数、不依赖 reducer 事件猜测：
 * user → SpectateUserBlock，assistant → SpectateAssistantBlock（streaming:false）。
 * eventId 存在时用 `link-<role>-<eventId>` 作为稳定 id，缺省退回序号；重复 id 自动加后缀。
 */
export function agentLinkTurnsToBlocks(turns: readonly SpectateLinkTurn[]): SpectateBlock[] {
  const list: readonly unknown[] = Array.isArray(turns) ? turns : [];
  const blocks: SpectateBlock[] = [];
  const usedIds = new Map<string, number>();
  for (let index = 0; index < list.length; index += 1) {
    const turn = list[index];
    if (!turn || typeof turn !== 'object') continue;
    const record = turn as { role?: unknown; text?: unknown; eventId?: unknown };
    if (record.role !== 'user' && record.role !== 'assistant') continue;
    const text = typeof record.text === 'string' ? record.text : '';
    const eventId =
      typeof record.eventId === 'string' && record.eventId.length > 0 ? record.eventId : undefined;
    const base =
      eventId !== undefined ? `link-${record.role}-${eventId}` : `link-${record.role}-${index}`;
    const seen = (usedIds.get(base) ?? 0) + 1;
    usedIds.set(base, seen);
    const id = seen === 1 ? base : `${base}-${seen}`;
    if (record.role === 'user') {
      blocks.push({ kind: 'user', id, text });
    } else {
      blocks.push({ kind: 'assistant', id, text, streaming: false });
    }
  }
  return blocks;
}

/**
 * 是否代次/陈旧绑定类错误（STALE / GENERATION，含 code、message 或 reason）。
 * 命中时窗口只提示用户在绑定面板确认，绝不盲目改源或改期望代次。
 */
export function isAgentLinkGenerationError(error: unknown): boolean {
  const parts: string[] = [];
  if (typeof error === 'string') parts.push(error);
  else if (error && typeof error === 'object') {
    const record = error as { code?: unknown; message?: unknown; reason?: unknown };
    for (const value of [record.code, record.message, record.reason]) {
      if (typeof value === 'string') parts.push(value);
    }
  }
  const text = parts.join(' ').toUpperCase();
  return text.includes('STALE') || text.includes('GENERATION');
}

export class SpectateManager {
  private readonly records = new Map<string, WindowRecord>();
  private readonly listeners = new Set<() => void>();
  private snapshot: SpectateManagerSnapshot = { windows: [] };
  private readonly options: SpectateManagerOptions;
  private readonly viewport: () => SpectateViewport;
  private zSeq = 0;
  private tokenSeq = 0;
  private disposed = false;

  /** 短时保活池（Map 插入序 = LRU 先后）。 */
  private readonly keepAlivePool = new Map<string, KeepAliveEntry>();
  /** 3 秒内的被动小页预览（只存内存）。 */
  private readonly previews = new Map<string, PreviewEntry>();
  /** noteRowHover 顺带带来的会话行锚点：open 未显式给 anchorRect 时补用。 */
  private readonly hoverAnchors = new Map<string, SpectateAnchorRect>();
  /** 悬停≥250ms 的计时器。 */
  private readonly hoverTimers = new Map<string, unknown>();
  /** 当前唯一在途的被动预取（最多 1 路）。 */
  private prefetch?: ActivePrefetch;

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

  private now(): number {
    try {
      return this.options.now ? this.options.now() : Date.now();
    } catch {
      return Date.now();
    }
  }

  private setTimer(callback: () => void, ms: number): unknown {
    if (this.options.setTimer) return this.options.setTimer(callback, ms);
    return globalThis.setTimeout(callback, ms);
  }

  private clearTimer(handle: unknown): void {
    if (handle === undefined || handle === null) return;
    if (this.options.clearTimer) {
      this.options.clearTimer(handle);
      return;
    }
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  }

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

  /* -------------------------------------------------------------------- *
   * 短时保活池（最多 2 个 / 20 秒 / 每个 ref 恰好 release 一次）
   * -------------------------------------------------------------------- */

  private keepAliveEnabled(): boolean {
    return this.options.keepAlive !== false;
  }

  private canKeepAlive(record: WindowRecord, attempt: RetentionAttempt | undefined): boolean {
    if (!this.keepAliveEnabled()) return false;
    if (!attempt || attempt.released || attempt.parked) return false;
    if (!attempt.binding) return false;
    if (record.state.loadState !== 'ready' || record.state.errorMessage !== null) return false;
    if (record.state.previewActive) return false;
    if (record.state.loadingOlder) return false;
    try {
      const count = attempt.binding.eventSource.getSnapshot().entries.length;
      if (count > (this.options.keepAliveMaxEntries ?? SPECTATE_KEEPALIVE_MAX_ENTRIES)) return false;
      const sessionSnapshot = readSessionSnapshot(attempt.binding.session);
      if (sessionSnapshot?.removed === true) return false;
    } catch {
      return false;
    }
    return true;
  }

  private parkKeepAlive(record: WindowRecord, attempt: RetentionAttempt): void {
    const binding = attempt.binding as SpectateBindingLike;
    // 立即退订视图：池中不做投影重算、不触发渲染。
    if (attempt.unsubscribe) {
      try {
        attempt.unsubscribe();
      } catch {
        // ignore
      }
      attempt.unsubscribe = undefined;
    }
    attempt.parked = true;
    attempt.released = true;
    attempt.binding = undefined;

    const existing = this.keepAlivePool.get(record.state.sessionId);
    if (existing) this.expireKeepAlive(record.state.sessionId, existing);

    const entry: KeepAliveEntry = {
      sessionId: record.state.sessionId,
      title: record.state.title,
      ref: attempt.ref,
      binding,
      state: record.state,
      savedAt: this.now(),
      released: false,
    };
    this.keepAlivePool.set(entry.sessionId, entry);
    entry.timer = this.setTimer(
      () => this.expireKeepAlive(entry.sessionId, entry),
      this.options.keepAliveTtlMs ?? SPECTATE_KEEPALIVE_TTL_MS,
    );

    while (this.keepAlivePool.size > (this.options.keepAliveMax ?? SPECTATE_KEEPALIVE_MAX)) {
      const oldest = this.keepAlivePool.keys().next();
      if (oldest.done) break;
      this.expireKeepAlive(oldest.value);
    }
  }

  /** 过期 / 驱逐 / 卸载：同一个 entry 只 release 一次。 */
  private expireKeepAlive(sessionId: string, only?: KeepAliveEntry): void {
    const entry = this.keepAlivePool.get(sessionId);
    if (!entry) return;
    if (only !== undefined && entry !== only) return;
    this.keepAlivePool.delete(sessionId);
    if (entry.timer !== undefined) {
      this.clearTimer(entry.timer);
      entry.timer = undefined;
    }
    if (entry.released) return;
    entry.released = true;
    try {
      entry.ref.release();
    } catch {
      // already gone
    }
  }

  private takeKeepAlive(sessionId: string): KeepAliveEntry | undefined {
    const entry = this.keepAlivePool.get(sessionId);
    if (!entry) return undefined;
    this.keepAlivePool.delete(sessionId);
    if (entry.timer !== undefined) {
      this.clearTimer(entry.timer);
      entry.timer = undefined;
    }
    const ttl = this.options.keepAliveTtlMs ?? SPECTATE_KEEPALIVE_TTL_MS;
    if (entry.released || this.now() - entry.savedAt >= ttl) {
      if (!entry.released) {
        entry.released = true;
        try {
          entry.ref.release();
        } catch {
          // already gone
        }
      }
      return undefined;
    }
    return entry;
  }

  /** 会话移除 / 外部失效：把保活池里的该会话立即清掉（release 恰好一次）。 */
  invalidateKeepAlive(sessionId: string): void {
    this.expireKeepAlive(sessionId);
  }

  /** 测试用：按注入时钟清掉已到期的保活条目。 */
  sweepKeepAlive(): void {
    const ttl = this.options.keepAliveTtlMs ?? SPECTATE_KEEPALIVE_TTL_MS;
    for (const [sessionId, entry] of [...this.keepAlivePool.entries()]) {
      if (this.now() - entry.savedAt >= ttl) this.expireKeepAlive(sessionId, entry);
    }
  }

  /** 只读：当前保活池里的会话数（测试/诊断）。 */
  keepAliveCount(): number {
    return this.keepAlivePool.size;
  }

  /* -------------------------------------------------------------------- *
   * 被动小页预览（仅悬停≥250ms / 键盘 focus 才发起；最多 1 路）
   * -------------------------------------------------------------------- */

  private resolvePassiveEvents(): SpectatePassiveEventsFn | undefined {
    try {
      const fn = this.options.resolvePassiveEvents?.();
      return typeof fn === 'function' ? fn : undefined;
    } catch {
      return undefined;
    }
  }

  private passiveAddress(sessionId: string): unknown {
    try {
      const fromOption = this.options.resolvePassiveAddress?.(sessionId);
      if (fromOption !== undefined) return fromOption;
    } catch {
      // fall through to the plain session address
    }
    return { kind: 'session', sessionId };
  }

  private storePreview(sessionId: string, entries: readonly SpectateEntryLike[]): void {
    let json: string;
    try {
      json = JSON.stringify(entries);
    } catch {
      return;
    }
    if (typeof json !== 'string') return;
    const bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(json).byteLength : json.length;
    if (bytes > (this.options.previewMaxBytes ?? SPECTATE_PREVIEW_MAX_BYTES)) return;
    this.previews.set(sessionId, { entries, at: this.now() });
  }

  private freshPreview(sessionId: string): PreviewEntry | undefined {
    const preview = this.previews.get(sessionId);
    if (!preview) return undefined;
    if (this.now() - preview.at > (this.options.previewTtlMs ?? SPECTATE_PREVIEW_TTL_MS)) {
      this.previews.delete(sessionId);
      return undefined;
    }
    return preview;
  }

  /** 只读：是否有 TTL 内的被动预览（测试用）。 */
  hasFreshPreview(sessionId: string): boolean {
    return this.freshPreview(sessionId) !== undefined;
  }

  private startPassivePrefetch(sessionId: string): void {
    if (this.disposed) return;
    if (this.records.has(sessionId)) return;
    if (this.keepAlivePool.has(sessionId)) return; // 保活池中的会话不再预热
    if (this.prefetch) return; // 最多 1 路
    const events = this.resolvePassiveEvents();
    if (typeof events !== 'function') return; // 不支持就静默跳过
    const controller = new AbortController();
    this.prefetch = { sessionId, controller };
    try {
      const request = { address: this.passiveAddress(sessionId), maxMessages: 12 };
      void Promise.resolve(events(request, controller.signal))
        .then((result) => {
          if (controller.signal.aborted) return;
          const entries = previewEntriesFromResult(result);
          if (entries) this.storePreview(sessionId, entries);
        })
        .catch(() => {
          // 被动预览失败：静默，不影响主链
        })
        .finally(() => {
          if (this.prefetch?.controller === controller) this.prefetch = undefined;
        });
    } catch {
      this.prefetch = undefined;
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }
  }

  private cancelPrefetchFor(sessionId: string): void {
    if (this.prefetch?.sessionId === sessionId) {
      try {
        this.prefetch.controller.abort();
      } catch {
        // ignore
      }
      this.prefetch = undefined;
    }
  }

  /** 悬停意图：必须持续 ≥250ms 才发起被动小页预取。 */
  noteRowHover(sessionId: string, anchorRect?: SpectateAnchorRect): void {
    if (this.disposed) return;
    if (anchorRect !== undefined) this.hoverAnchors.set(sessionId, anchorRect);
    if (this.records.has(sessionId) || this.keepAlivePool.has(sessionId)) return;
    if (this.hoverTimers.has(sessionId)) return;
    const delay = this.options.hoverDelayMs ?? SPECTATE_PREFETCH_HOVER_MS;
    const timer = this.setTimer(() => {
      this.hoverTimers.delete(sessionId);
      this.startPassivePrefetch(sessionId);
    }, delay);
    this.hoverTimers.set(sessionId, timer);
  }

  noteRowLeave(sessionId: string): void {
    const timer = this.hoverTimers.get(sessionId);
    if (timer !== undefined) {
      this.clearTimer(timer);
      this.hoverTimers.delete(sessionId);
    }
    this.cancelPrefetchFor(sessionId);
  }

  /** 键盘 focus：无需等待 250ms，直接视为明确意图。 */
  noteRowFocus(sessionId: string, anchorRect?: SpectateAnchorRect): void {
    if (this.disposed) return;
    if (anchorRect !== undefined) this.hoverAnchors.set(sessionId, anchorRect);
    if (this.records.has(sessionId) || this.keepAlivePool.has(sessionId)) return;
    const timer = this.hoverTimers.get(sessionId);
    if (timer !== undefined) {
      this.clearTimer(timer);
      this.hoverTimers.delete(sessionId);
    }
    this.startPassivePrefetch(sessionId);
  }

  noteRowBlur(sessionId: string): void {
    this.noteRowLeave(sessionId);
  }

  /* -------------------------------------------------------------------- *
   * 窗口生命周期
   * -------------------------------------------------------------------- */

  /**
   * 单实例收尾：把 records 中除 keepSessionId 外的窗口全部移除并关闭（不各自 emit）。
   * 由 open 在建立/聚焦唯一窗口后统一 emit 一次，切换途中不会出现空屏闪烁。
   */
  private closeOtherRecords(keepSessionId?: string): void {
    for (const record of [...this.records.values()]) {
      if (keepSessionId !== undefined && record.state.sessionId === keepSessionId) continue;
      this.records.delete(record.state.sessionId);
      record.closed = true;
      this.closeRecord(record);
    }
  }

  /**
   * 打开（或把已有窗口提到最前）。单实例：全局同时只存在一个旁观窗；
   * 点另一个会话时旧窗先按普通 close 语义收尾（可进保活池），只保留最后打开的那一个。
   * 返回是否得到/保留了该窗口。
   */
  open(sessionId: string, title = '未命名会话', options?: { anchorRect?: SpectateAnchorRect }): boolean {
    if (this.disposed || typeof sessionId !== 'string' || sessionId.length === 0) return false;
    const anchorRect = options?.anchorRect ?? this.hoverAnchors.get(sessionId);
    if (anchorRect !== undefined) this.hoverAnchors.delete(sessionId);
    const existing = this.records.get(sessionId);
    if (existing) {
      // 单实例兜底：正常路径下 records 只会有这一条；若历史状态残留其它窗口一并收尾。
      this.closeOtherRecords(sessionId);
      this.update(existing, {
        z: ++this.zSeq,
        collapsed: false,
        ...(anchorRect !== undefined ? { anchorRect } : {}),
      });
      return true;
    }
    // 单实例原子切换：旧窗先全部收尾（closeRecord 正常回收/保活，不逐个 emit），
    // 新窗建立后只 emit 一次；pinned 不阻止被新的点击替换（owner：只出现最后点的那一个）。
    this.closeOtherRecords();
    const position = this.clampPosition(120, 100, SPECTATE_WINDOW_WIDTH, SPECTATE_WINDOW_HEIGHT);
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
        revealedStartIndex: 0,
        revealedUnitCount: 0,
        hasMore: false,
        loadingOlder: false,
        previewActive: false,
        ...(anchorRect !== undefined ? { anchorRect } : {}),
      },
      closed: false,
    };

    // 3 秒内的有效预览：立即用预览事件投影渲染首屏（不显示「加载中」空白卡）。
    if (sessionsReady) {
      const preview = this.freshPreview(sessionId);
      if (preview) {
        try {
          const projected = projectSpectateWindow(preview.entries);
          record.state = {
            ...record.state,
            loadState: 'preview',
            blocks: projected.blocks,
            status: projected.status,
            revealedStartIndex: projected.revealedStartIndex,
            revealedUnitCount: projected.revealedUnitCount,
            previewActive: true,
          };
          this.previews.delete(sessionId);
        } catch {
          // bad preview shape: discard, fall through to the normal loading state
          this.previews.delete(sessionId);
        }
      }
    }

    // 20 秒内 / 2 个以内的保活池：直接移交已有 ref 立即显示缓存尾部。
    if (sessionsReady) {
      const kept = this.takeKeepAlive(sessionId);
      if (kept) {
        record.state = {
          ...kept.state,
          z: record.state.z,
          collapsed: false,
          ...(anchorRect !== undefined ? { anchorRect } : {}),
        };
        this.records.set(sessionId, record);
        this.emit();
        this.attachKept(record, kept);
        return true;
      }
    }

    this.records.set(sessionId, record);
    this.emit();
    this.attach(record);
    return true;
  }

  private attachKept(record: WindowRecord, kept: KeepAliveEntry): void {
    const attempt: RetentionAttempt = { token: ++this.tokenSeq, ref: kept.ref, released: false };
    record.attempt = attempt;
    try {
      attempt.binding = kept.binding;
      const source = kept.binding.eventSource;
      attempt.unsubscribe = source.subscribe(() => this.refresh(record, attempt));
      const snapshot = source.getSnapshot();
      attempt.lastRevision = snapshot.revision;
      // 缓存的 blocks 已经立即可见；这里只补一次 snapshot 同步（若有新 revision）。
      this.applySnapshot(record, attempt, snapshot, { markReady: true });
      this.emit();
    } catch (error) {
      this.failAttempt(record, attempt, errorText(error));
    }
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
      // 同一会话的实时连接已存在或正在打开：先持有自己的 ref 并订阅快照（先订阅后取快照）。
      this.tryEarlyBind(record, attempt);
      void Promise.resolve(ref.ready).then(
        (binding) => this.handleReady(record, attempt, binding),
        (error) => this.handleReadyError(record, attempt, error),
      );
    } catch (error) {
      this.handleReadyError(record, attempt, error);
    }
  }

  /**
   * 若 SessionFace 快照口存在且已有共享 binding：订阅（先）→ 取快照（后）→ 看 session
   * openState。openState 为 error 时立即按错误显示，绝不当空列表；为 open 时立刻可读。
   * 旧 fake（没有 getSnapshot）不走这条，仍等 ready 再订阅。
   */
  private tryEarlyBind(record: WindowRecord, attempt: RetentionAttempt): void {
    let binding: SpectateBindingLike | undefined;
    try {
      binding = (attempt.ref as { binding?: SpectateBindingLike }).binding;
    } catch {
      return;
    }
    if (!binding) return;
    const sessionSnapshot = readSessionSnapshot(binding.session);
    if (!sessionSnapshot) return;
    try {
      attempt.binding = binding;
      attempt.unsubscribe = binding.eventSource.subscribe(() => this.refresh(record, attempt));
      const snapshot = binding.eventSource.getSnapshot();
      attempt.lastRevision = snapshot.revision;
      const failure = sessionFailure(binding.session);
      if (failure !== undefined) {
        this.failAttempt(record, attempt, failure);
        return;
      }
      if (sessionSnapshot.openState === 'open' || sessionSnapshot.openState === undefined) {
        this.applySnapshot(record, attempt, snapshot, { markReady: true });
        this.emit();
      } else if (snapshot.entries.length > 0) {
        this.applySnapshot(record, attempt, snapshot, {});
        this.emit();
      }
    } catch {
      // early path is best-effort: ready promise still handles the normal path.
    }
  }

  private handleReady(record: WindowRecord, attempt: RetentionAttempt, binding: SpectateBindingLike): void {
    if (attempt.parked || attempt.released) return;
    if (!this.isCurrentAttempt(record, attempt)) {
      this.detachAttempt(attempt);
      return;
    }
    try {
      if (attempt.binding !== binding) attempt.binding = binding;
      if (!attempt.unsubscribe) {
        attempt.unsubscribe = binding.eventSource.subscribe(() => this.refresh(record, attempt));
      }
      // 订阅之后先看 binding.session 的 openState：ready resolve 不等于没有远端错误。
      const failure = sessionFailure(binding.session);
      if (failure !== undefined) {
        this.failAttempt(record, attempt, failure);
        return;
      }
      const snapshot = binding.eventSource.getSnapshot();
      const same = attempt.lastRevision === snapshot.revision && record.state.loadState === 'ready';
      attempt.lastRevision = snapshot.revision;
      if (!same) {
        this.applySnapshot(record, attempt, snapshot, { markReady: true });
        this.emit();
      }
    } catch (error) {
      this.detachAttempt(attempt);
      this.failAttempt(record, attempt, errorText(error));
    }
  }

  private failAttempt(record: WindowRecord, attempt: RetentionAttempt, detail: string): void {
    this.detachAttempt(attempt);
    if (record.closed) return;
    record.state = {
      ...record.state,
      loadState: 'error',
      errorMessage: `读取会话失败：${detail}`,
      status: { phase: 'error', label: '读取失败' },
      blocks: [],
      revealedStartIndex: 0,
      revealedUnitCount: 0,
      previewActive: false,
      loadingOlder: false,
    };
    this.emit();
  }

  private handleReadyError(record: WindowRecord, attempt: RetentionAttempt, error: unknown): void {
    if (attempt.parked || attempt.released) return;
    if (!this.isCurrentAttempt(record, attempt)) {
      this.detachAttempt(attempt);
      return;
    }
    this.detachAttempt(attempt);
    this.update(record, {
      loadState: 'error',
      errorMessage: `读取会话失败：${errorText(error)}`,
      status: { phase: 'error', label: '读取失败' },
      blocks: [],
      previewActive: false,
      revealedStartIndex: 0,
      revealedUnitCount: 0,
      loadingOlder: false,
    });
  }

  /**
   * 从 eventSource snapshot 重写可见窗口。窗口化的核心：只投影
   * `entries.slice(revealedStartIndex)` 的完整语义单元范围，其余 entry 驻留内存不渲染。
   */
  private applySnapshot(
    record: WindowRecord,
    attempt: RetentionAttempt,
    snapshot: { entries: readonly SpectateEntryLike[]; revision?: number; hasMore?: boolean; change?: unknown },
    options: { markReady?: boolean } = {},
  ): void {
    const entries = snapshot.entries;
    const old = record.state;
    const changeKind =
      snapshot.change && typeof snapshot.change === 'object'
        ? (snapshot.change as { kind?: unknown }).kind
        : undefined;

    let start = old.revealedStartIndex;
    if (options.markReady === true) start = initialSpectateRevealStart(entries);
    else if (changeKind === 'prepend') start = 0;
    else if (changeKind === 'replace') start = initialSpectateRevealStart(entries);

    const projected = projectSpectateWindow(entries, start);
    record.state = {
      ...old,
      ...(options.markReady === true ? { loadState: 'ready' as const, errorMessage: null, previewActive: false } : {}),
      blocks: projected.blocks,
      status: projected.status,
      revision: old.revision + 1,
      revealedStartIndex: projected.revealedStartIndex,
      revealedUnitCount: projected.revealedUnitCount,
      hasMore: snapshot.hasMore === true,
    };
  }

  private refresh(record: WindowRecord, attempt: RetentionAttempt): void {
    if (record.closed || record.attempt !== attempt || this.records.get(record.state.sessionId) !== record) return;
    if (attempt.parked || attempt.released) return;
    try {
      const binding = attempt.binding;
      if (!binding) return;
      const snapshot = binding.eventSource.getSnapshot();
      if (snapshot.revision === attempt.lastRevision) return;
      attempt.lastRevision = snapshot.revision;
      const failure = sessionFailure(binding.session);
      if (failure !== undefined) {
        this.failAttempt(record, attempt, failure);
        return;
      }
      const sessionSnapshot = readSessionSnapshot(binding.session);
      const opening = record.state.loadState === 'loading' || record.state.loadState === 'preview';
      const markReady = opening && (sessionSnapshot === undefined || sessionSnapshot.openState === 'open');
      this.applySnapshot(record, attempt, snapshot, markReady ? { markReady: true } : {});
      this.emit();
    } catch {
      // A transient read failure must not tear down an already visible window.
    }
  }

  /** 读取失败 / 服务未就绪后的重试：先彻底断开旧 attempt，再按最新服务重新 retain。 */
  retry(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    if (record.linkSource) {
      // 外部只读链接窗口：retry 只触发一次立即刷新（复用单飞与序号保护），绝不 retain 宿主会话。
      this.refreshLinkNow(record, record.linkSource);
      return;
    }
    this.detachAttempt(record.attempt);
    record.attempt = undefined;
    record.olderStopped = false;
    record.olderNoProgress = 0;
    const sessionsReady = this.currentSessions() !== undefined;
    record.state = {
      ...record.state,
      loadState: sessionsReady ? 'loading' : 'unavailable',
      errorMessage: sessionsReady ? null : '会话观察服务尚未就绪，请稍后重试',
      status: { phase: 'unknown', label: sessionsReady ? '正在读取…' : '会话观察服务尚未就绪' },
      revision: record.state.revision + 1,
      revealedStartIndex: 0,
      revealedUnitCount: 0,
      previewActive: false,
      loadingOlder: false,
    };
    this.emit();
    this.attach(record);
  }

  /* -------------------------------------------------------------------- *
   * 外部绑定目标只读链接窗口（包内 Codex 等；绝不 retain / prompt 宿主会话）
   * -------------------------------------------------------------------- */

  private createLinkRuntime(
    sessionUid: string,
    title: string,
    generation: number | null,
    source: SpectateLinkSource,
  ): LinkRuntime {
    const rawInterval = source.pollIntervalMs;
    const pollIntervalMs =
      rawInterval === undefined
        ? SPECTATE_LINK_DEFAULT_POLL_MS
        : typeof rawInterval === 'number' && Number.isFinite(rawInterval)
          ? rawInterval > 0
            ? Math.max(1, Math.floor(rawInterval))
            : 0
          : SPECTATE_LINK_DEFAULT_POLL_MS;
    return {
      sessionUid,
      source,
      title,
      generation,
      pollIntervalMs,
      inflight: false,
      seq: 0,
      blocks: [],
      revealStart: 0,
      hasLoaded: false,
      noticeTone: 'info',
      noticeText: `外部目标只读旁观 · ${title}`,
    };
  }

  private linkNoticeText(link: LinkRuntime): string {
    const parts = [`外部目标只读旁观 · ${link.title}`];
    if (link.switchNote !== undefined) parts.push(link.switchNote);
    if (link.note !== undefined) parts.push(link.note);
    return parts.join(' · ');
  }

  private linkWindowBlocks(link: LinkRuntime): SpectateBlock[] {
    return [
      {
        kind: 'notice',
        id: SPECTATE_LINK_NOTICE_ID,
        text: link.noticeText,
        tone: link.noticeTone,
      },
      ...link.blocks.slice(link.revealStart),
    ];
  }

  private isCurrentLink(record: WindowRecord, link: LinkRuntime, seq: number, controller: AbortController): boolean {
    return (
      !this.disposed &&
      !record.closed &&
      this.records.get(record.state.sessionId) === record &&
      record.linkSource === link &&
      link.seq === seq &&
      !controller.signal.aborted
    );
  }

  /** 外部只读窗口单飞拉取：上一请求未回绝不并发；每次递增 seq 并绑定独立 AbortController。 */
  private startLinkLoad(record: WindowRecord, link: LinkRuntime): void {
    if (this.disposed || record.closed || this.records.get(record.state.sessionId) !== record) return;
    if (record.linkSource !== link || link.inflight) return;
    const seq = ++link.seq;
    const controller = new AbortController();
    link.controller = controller;
    link.inflight = true;
    const expectedGeneration = link.generation;
    let pending: Promise<SpectateLinkLoadResult>;
    try {
      pending = Promise.resolve(link.source.load(expectedGeneration, controller.signal));
    } catch (error) {
      pending = Promise.reject(error);
    }
    void pending.then(
      (result) => {
        link.inflight = false;
        if (link.controller === controller) link.controller = undefined;
        if (!this.isCurrentLink(record, link, seq, controller)) return;
        if (
          !result ||
          typeof result !== 'object' ||
          !Array.isArray((result as { turns?: unknown }).turns)
        ) {
          this.applyLinkFailure(record, link, new Error('外部目标返回了无法识别的对话'));
          this.scheduleLinkPoll(record, link);
          return;
        }
        this.applyLinkResult(record, link, result);
        this.scheduleLinkPoll(record, link);
      },
      (error) => {
        link.inflight = false;
        if (link.controller === controller) link.controller = undefined;
        if (!this.isCurrentLink(record, link, seq, controller)) return;
        this.applyLinkFailure(record, link, error);
        this.scheduleLinkPoll(record, link);
      },
    );
  }

  private scheduleLinkPoll(record: WindowRecord, link: LinkRuntime): void {
    if (this.disposed || record.closed || this.records.get(record.state.sessionId) !== record) return;
    if (record.linkSource !== link) return;
    if (link.pollIntervalMs <= 0) return;
    if (link.timer !== undefined) {
      this.clearTimer(link.timer);
      link.timer = undefined;
    }
    link.timer = this.setTimer(() => {
      link.timer = undefined;
      if (this.disposed || record.closed || this.records.get(record.state.sessionId) !== record) return;
      if (record.linkSource !== link) return;
      this.startLinkLoad(record, link);
    }, link.pollIntervalMs);
  }

  /** retry / 显式刷新：清掉等待中的轮询定时器并立即发起一次单飞 load。 */
  private refreshLinkNow(record: WindowRecord, link: LinkRuntime): void {
    if (this.disposed || record.closed || this.records.get(record.state.sessionId) !== record) return;
    if (record.linkSource !== link) return;
    if (link.inflight) return;
    if (link.timer !== undefined) {
      this.clearTimer(link.timer);
      link.timer = undefined;
    }
    if (record.state.loadState === 'error') {
      record.state = {
        ...record.state,
        loadState: 'loading',
        errorMessage: null,
        status: { phase: 'unknown', label: '正在读取外部目标对话…' },
        revision: record.state.revision + 1,
      };
      this.emit();
    }
    this.startLinkLoad(record, link);
  }

  /** 一次成功的只读拉取：整块替换 blocks/status，reveal 末尾语义单元；代次变化整块替换并提示。 */
  private applyLinkResult(record: WindowRecord, link: LinkRuntime, result: SpectateLinkLoadResult): void {
    const previousGeneration = link.generation;
    const reportedGeneration = result.generation;
    if (typeof reportedGeneration === 'number' && Number.isFinite(reportedGeneration)) {
      if (previousGeneration !== null && previousGeneration !== reportedGeneration) {
        link.switchNote = `目标绑定已切换（代次 ${previousGeneration} → ${reportedGeneration}）`;
      }
      link.generation = reportedGeneration;
    }
    link.note = typeof result.note === 'string' && result.note.length > 0 ? result.note : undefined;
    link.blocks = agentLinkTurnsToBlocks(result.turns);
    link.revealStart = Math.max(0, link.blocks.length - SPECTATE_INITIAL_SEMANTIC_UNITS);
    link.hasLoaded = true;
    link.noticeTone = 'info';
    link.noticeText = this.linkNoticeText(link);
    record.state = {
      ...record.state,
      title: link.title,
      loadState: 'ready',
      errorMessage: null,
      blocks: this.linkWindowBlocks(link),
      status: {
        phase: 'idle',
        label: link.blocks.length > 0 ? '外部目标只读 · 已同步' : '外部目标只读 · 暂无对话',
      },
      revision: record.state.revision + 1,
      revealedStartIndex: link.revealStart,
      revealedUnitCount: link.blocks.length - link.revealStart,
      hasMore: link.revealStart > 0,
      loadingOlder: false,
      previewActive: false,
      sending: false,
      link: { sessionUid: link.sessionUid, generation: link.generation },
      readOnly: true,
    };
    this.emit();
  }

  /** 拉取失败：首次失败置 error；已有内容时保留旧块，只用 notice/status 提示暂时未刷新。 */
  private applyLinkFailure(record: WindowRecord, link: LinkRuntime, error: unknown): void {
    const stale = isAgentLinkGenerationError(error);
    const detail = errorText(error);
    const friendly = stale
      ? '目标绑定已切换，请在绑定面板确认后重试'
      : `读取外部目标失败：${detail}`;
    link.noticeTone = 'warn';
    const keepBlocks = link.hasLoaded || link.blocks.length > 0;
    if (!keepBlocks) {
      link.noticeText = this.linkNoticeText(link);
      record.state = {
        ...record.state,
        loadState: 'error',
        errorMessage: friendly,
        blocks: [],
        status: { phase: 'error', label: stale ? '目标绑定已切换' : '读取外部目标失败' },
        revision: record.state.revision + 1,
        revealedStartIndex: 0,
        revealedUnitCount: 0,
        hasMore: false,
        loadingOlder: false,
        previewActive: false,
        sending: false,
        link: { sessionUid: link.sessionUid, generation: link.generation },
        readOnly: true,
      };
      this.emit();
      return;
    }
    link.noticeText = `${this.linkNoticeText(link)} · ${
      stale ? '目标绑定可能已切换，请在绑定面板确认（暂时未刷新）' : '暂时未刷新，显示上次内容'
    }`;
    record.state = {
      ...record.state,
      loadState: 'ready',
      errorMessage: null,
      blocks: this.linkWindowBlocks(link),
      status: {
        phase: 'error',
        label: stale ? '目标绑定可能已切换，暂时未刷新' : '暂时未刷新，显示上次内容',
      },
      revision: record.state.revision + 1,
      revealedStartIndex: link.revealStart,
      revealedUnitCount: link.blocks.length - link.revealStart,
      hasMore: link.revealStart > 0,
      loadingOlder: false,
      previewActive: false,
      link: { sessionUid: link.sessionUid, generation: link.generation },
      readOnly: true,
    };
    this.emit();
  }

  /** 清理链接窗口的定时器 / 在途请求控制器 / 引用；晚到响应因 seq 与 linkSource 校验被丢弃。 */
  private teardownLink(record: WindowRecord, link: LinkRuntime): void {
    if (link.timer !== undefined) {
      this.clearTimer(link.timer);
      link.timer = undefined;
    }
    link.seq += 1;
    link.inflight = false;
    const controller = link.controller;
    link.controller = undefined;
    if (record.linkSource === link) record.linkSource = undefined;
    if (controller) {
      try {
        controller.abort();
      } catch {
        // ignore an already-aborted controller
      }
    }
  }

  /**
   * 打开（或置顶）外部绑定目标的只读旁观窗口。返回窗口 key（`agent-link:<sessionUid>`）；
   * 被拒绝（已销毁 / 参数非法）时返回空串。与宿主旁观共用全局单实例策略：
   * 打开或切换目标时旧窗按普通 close 语义收尾，只保留最后打开的那一个。
   * - 同 sessionUid 重复打开只置顶、不叠窗；同一个 source 重复打开不重复拉取。
   * - 换了新 source（或显式换了期望代次）时刷新窗口来源并重新拉取。
   * - 打开后立即 load，随后按 source.pollIntervalMs（缺省 4000，<=0 关闭）单飞轮询。
   */
  openAgentLink(input: {
    sessionUid: string;
    generation?: number | null;
    title: string;
    source: SpectateLinkSource;
  }): string {
    if (this.disposed) return '';
    if (!input || typeof input !== 'object') return '';
    const sessionUid = typeof input.sessionUid === 'string' ? input.sessionUid.trim() : '';
    if (sessionUid.length === 0) return '';
    const source = input.source;
    if (!source || typeof source.load !== 'function') return '';
    const title = (typeof input.title === 'string' ? input.title.trim() : '') || SPECTATE_LINK_DEFAULT_TITLE;
    const explicitGeneration: number | null | undefined =
      input.generation === undefined
        ? undefined
        : typeof input.generation === 'number' && Number.isFinite(input.generation)
          ? input.generation
          : null;
    const key = agentLinkWindowKey(sessionUid);
    const existing = this.records.get(key);
    if (existing) {
      const current = existing.linkSource;
      if (
        current &&
        current.source === source &&
        (explicitGeneration === undefined || explicitGeneration === current.generation)
      ) {
        this.closeOtherRecords(key);
        this.update(existing, { z: ++this.zSeq, collapsed: false });
        return key;
      }
      const nextGeneration =
        explicitGeneration !== undefined ? explicitGeneration : current ? current.generation : null;
      this.closeOtherRecords(key);
      if (current) this.teardownLink(existing, current);
      if (existing.attempt) {
        this.detachAttempt(existing.attempt);
        existing.attempt = undefined;
      }
      const next = this.createLinkRuntime(sessionUid, title, nextGeneration, source);
      existing.linkSource = next;
      existing.closed = false;
      existing.olderStopped = false;
      existing.olderNoProgress = 0;
      existing.state = {
        ...existing.state,
        title,
        loadState: 'loading',
        errorMessage: null,
        blocks: [],
        status: { phase: 'unknown', label: '正在读取外部目标对话…' },
        revision: existing.state.revision + 1,
        sending: false,
        sendReceipt: null,
        sendReceiptOk: null,
        revealedStartIndex: 0,
        revealedUnitCount: 0,
        hasMore: false,
        loadingOlder: false,
        previewActive: false,
        link: { sessionUid, generation: next.generation },
        readOnly: true,
      };
      this.emit();
      this.startLinkLoad(existing, next);
      return key;
    }
    // 单实例原子切换：旧窗先全部收尾（含外部目标窗的定时器/请求），新窗建立后只 emit 一次。
    this.closeOtherRecords();
    const position = this.clampPosition(
      120,
      100,
      SPECTATE_WINDOW_WIDTH,
      SPECTATE_WINDOW_HEIGHT,
    );
    const link = this.createLinkRuntime(sessionUid, title, explicitGeneration ?? null, source);
    const record: WindowRecord = {
      state: {
        sessionId: key,
        title,
        x: position.x,
        y: position.y,
        width: SPECTATE_WINDOW_WIDTH,
        height: SPECTATE_WINDOW_HEIGHT,
        z: ++this.zSeq,
        collapsed: false,
        pinned: false,
        follow: true,
        loadState: 'loading',
        errorMessage: null,
        blocks: [],
        status: { phase: 'unknown', label: '正在读取外部目标对话…' },
        revision: 0,
        sending: false,
        sendReceipt: null,
        sendReceiptOk: null,
        revealedStartIndex: 0,
        revealedUnitCount: 0,
        hasMore: false,
        loadingOlder: false,
        previewActive: false,
        link: { sessionUid, generation: link.generation },
        readOnly: true,
      },
      linkSource: link,
      closed: false,
    };
    this.records.set(key, record);
    this.emit();
    this.startLinkLoad(record, link);
    return key;
  }

  /** 把一条记录的关闭收尾（park 或 release，均恰好一次）。不 emit。 */
  private closeRecord(record: WindowRecord): void {
    const link = record.linkSource;
    if (link) this.teardownLink(record, link);
    const attempt = record.attempt;
    record.attempt = undefined;
    if (attempt && this.canKeepAlive(record, attempt)) this.parkKeepAlive(record, attempt);
    else this.detachAttempt(attempt);
  }

  close(sessionId: string): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    this.records.delete(sessionId);
    record.closed = true;
    this.closeRecord(record);
    this.emit();
  }

  /**
   * 一次关闭当前所有黑窗，单次状态变更 emit。
   * 用的是普通 close 语义（仍可再点开、可进保活池），不是 disposeAll。
   */
  closeAll(): void {
    if (this.records.size === 0) return;
    for (const record of [...this.records.values()]) {
      this.records.delete(record.state.sessionId);
      record.closed = true;
      this.closeRecord(record);
    }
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

  /** 用户拖拽外框松手：夹紧到安全尺寸并把外框收回视口内，单次 update + emit。 */
  resize(sessionId: string, width: number, height: number): void {
    const record = this.records.get(sessionId);
    if (!record) return;
    const view = this.viewport();
    const next = clampSpectateSize(width, height, view.width, view.height);
    const pos = this.clampPosition(record.state.x, record.state.y, next.width, next.height);
    this.update(record, { width: next.width, height: next.height, x: pos.x, y: pos.y });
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

  /* -------------------------------------------------------------------- *
   * 上滚：先展开本地驻留的 10 个语义单元；耗尽且 hasMore 才 loadOlder（单飞）
   * -------------------------------------------------------------------- */

  /**
   * 用户主动上滚。返回是否产生了本地展开或发起了 loadOlder。
   * - revealedStartIndex>0：本地再展开 10 个语义单元，不发网络请求。
   * - 本地已全展开 + hasMore：调 session.loadOlder()，同会话单飞。
   */
  requestOlder(sessionId: string): boolean {
    const record = this.records.get(sessionId);
    if (!record || record.closed) return false;
    if (record.linkSource) {
      // 外部只读链接窗口：所有回合已在内存，只在本地展开更早的语义块，绝不访问宿主。
      const link = record.linkSource;
      if (link.revealStart <= 0) return false;
      link.revealStart = Math.max(0, link.revealStart - SPECTATE_REVEAL_STEP);
      record.state = {
        ...record.state,
        blocks: this.linkWindowBlocks(link),
        revealedStartIndex: link.revealStart,
        revealedUnitCount: link.blocks.length - link.revealStart,
        hasMore: link.revealStart > 0,
        revision: record.state.revision + 1,
      };
      this.emit();
      return true;
    }
    const attempt = record.attempt;
    if (!attempt || !attempt.binding) return false;

    if (record.state.revealedStartIndex > 0) {
      const snapshot = attempt.binding.eventSource.getSnapshot();
      const nextStart = expandSpectateRevealStart(snapshot.entries, record.state.revealedStartIndex);
      if (nextStart < record.state.revealedStartIndex) {
        const projected = projectSpectateWindow(snapshot.entries, nextStart);
        record.state = {
          ...record.state,
          blocks: projected.blocks,
          status: projected.status,
          revealedStartIndex: projected.revealedStartIndex,
          revealedUnitCount: projected.revealedUnitCount,
          revision: record.state.revision + 1,
        };
        this.emit();
        return true;
      }
    }

    if (record.state.loadingOlder) return false; // 单飞：上一次未返回前绝不重复调用
    if (record.olderStopped) return false;
    if (!record.state.hasMore) return false;
    const session = attempt.binding.session;
    if (typeof session.loadOlder !== 'function') return false;

    record.state = { ...record.state, loadingOlder: true };
    this.emit();
    void this.runLoadOlder(record, attempt, session);
    return true;
  }

  private async runLoadOlder(
    record: WindowRecord,
    attempt: RetentionAttempt,
    session: SpectateSessionLike,
  ): Promise<void> {
    let beforeCount = 0;
    try {
      beforeCount = attempt.binding?.eventSource.getSnapshot().entries.length ?? 0;
    } catch {
      beforeCount = 0;
    }
    try {
      const loadOlder = session.loadOlder;
      if (typeof loadOlder !== 'function') return;
      await loadOlder.call(session);
    } catch {
      if (record.closed || record.attempt !== attempt) return;
      record.state = { ...record.state, loadingOlder: false };
      this.emit();
      return;
    }
    if (record.closed || record.attempt !== attempt) return;
    try {
      const after = attempt.binding?.eventSource.getSnapshot();
      if (after) {
        if (after.revision !== attempt.lastRevision) {
          attempt.lastRevision = after.revision;
          this.applySnapshot(record, attempt, after, {});
        }
        if (after.entries.length <= beforeCount) {
          record.olderNoProgress = (record.olderNoProgress ?? 0) + 1;
          // 连续空页 / 无进展：停止自动请求（用户再次主动上滚也不再追）。
          if (record.olderNoProgress >= 1) record.olderStopped = true;
        } else {
          record.olderNoProgress = 0;
        }
      }
    } catch {
      // snapshot read failure: keep the existing text, allow a retry later
    }
    record.state = { ...record.state, loadingOlder: false };
    this.emit();
  }

  private failSend(record: WindowRecord, message: string): SpectateSendResult {
    this.update(record, { sendReceipt: message, sendReceiptOk: false });
    return { ok: false, message };
  }

  /** 「递句话」：同一窗口同时只允许一个在途发送，防双击连发。 */
  async sendNote(sessionId: string, text: string, mode: 'queue' | 'steer' = 'queue'): Promise<SpectateSendResult> {
    const record = this.records.get(sessionId);
    if (!record) return { ok: false, message: '这个旁观窗口已经关闭了' };
    if (record.linkSource || record.state.link !== undefined || record.state.readOnly === true) {
      // 外部绑定目标只读旁观：一律拒绝，绝不调用宿主 sessions.retain 或 binding.session.prompt。
      return this.failSend(record, SPECTATE_LINK_READONLY_MESSAGE);
    }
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
      const link = record.linkSource;
      if (link) this.teardownLink(record, link);
      this.detachAttempt(record.attempt);
      record.attempt = undefined;
    }
    this.records.clear();
    for (const [sessionId, entry] of [...this.keepAlivePool.entries()]) this.expireKeepAlive(sessionId, entry);
    for (const timer of this.hoverTimers.values()) this.clearTimer(timer);
    this.hoverTimers.clear();
    if (this.prefetch) {
      try {
        this.prefetch.controller.abort();
      } catch {
        // ignore
      }
      this.prefetch = undefined;
    }
    this.previews.clear();
    this.hoverAnchors.clear();
    this.emit();
    this.listeners.clear();
  }
}

export function createSpectateManager(options: SpectateManagerOptions = {}): SpectateManager {
  return new SpectateManager(options);
}

export type { SpectateBlock };
