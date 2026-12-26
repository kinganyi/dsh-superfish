/**
 * 「旁观」窗前端模块的窄接口与 ViewModel 类型。
 *
 * 这里只声明本模块真正读取的最小宿主面（结构化兼容），不依赖宿主深层类型路径：
 * - SessionsLike：ctx.get('sessions') 返回的会话服务（retain → SessionReference）。
 * - EventSourceLike：binding.eventSource 的事件窗口快照（含 durable event 与 transient live chunk）。
 *
 * 所有状态都由 reducer.ts 的纯函数从 entries 投影而来，视图层不推导业务含义。
 */

/** 一条宿主会话事件的窄视图（字段按需读取，其余透传忽略）。 */
export interface SpectateEventLike {
  readonly type: string;
  readonly seq?: number;
  readonly time?: number;
  readonly data?: unknown;
}

/** eventSource.getSnapshot().entries 的元素：持久 event 或 transient live chunk。 */
export interface SpectateEntryLike {
  readonly type: string;
  readonly event: SpectateEventLike;
}

export interface SpectateUserBlock {
  kind: 'user';
  id: string;
  text: string;
  time?: number;
  /** true = 上下文注入 / 系统消息（折叠成一行小字），false/缺省 = 人发的消息 */
  isContextNote?: boolean;
}

export interface SpectateAssistantBlock {
  kind: 'assistant';
  id: string;
  text: string;
  streaming: boolean;
  /** 由流式草稿聚合而来：即使 streaming 已收口为 false，尾裁也必须保护它。 */
  fromDraft?: boolean;
  time?: number;
  turn?: number;
  step?: number;
}

export interface SpectateReasoningBlock {
  kind: 'reasoning';
  id: string;
  text: string;
  streaming: boolean;
  /** 由流式草稿聚合而来：即使 streaming 已收口为 false，尾裁也必须保护它。 */
  fromDraft?: boolean;
  turn?: number;
  step?: number;
}

export interface SpectateToolBlock {
  kind: 'tool';
  id: string;
  callId: string;
  name: string;
  argsSummary: string;
  status: 'running' | 'ok' | 'error';
  resultSummary?: string;
  time?: number;
}

export interface SpectateNoticeBlock {
  kind: 'notice';
  id: string;
  text: string;
  tone: 'info' | 'warn';
}

export type SpectateBlock =
  | SpectateUserBlock
  | SpectateAssistantBlock
  | SpectateReasoningBlock
  | SpectateToolBlock
  | SpectateNoticeBlock;

export type SpectatePhase = 'running' | 'tool' | 'idle' | 'error' | 'unknown';

export interface SpectateStatus {
  phase: SpectatePhase;
  label: string;
  activeToolName?: string;
  turn?: number;
  lastEventTime?: number;
}

export interface SpectateProjection {
  blocks: SpectateBlock[];
  status: SpectateStatus;
}

/** 小窗的加载状态机。 */
export type SpectateLoadState = 'loading' | 'ready' | 'error' | 'unavailable';

/** 单个旁观小窗的完整 ViewModel（Manager 快照里的只读项）。 */
export interface SpectateWindowState {
  readonly sessionId: string;
  readonly title: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly z: number;
  readonly collapsed: boolean;
  readonly pinned: boolean;
  readonly follow: boolean;
  readonly loadState: SpectateLoadState;
  readonly errorMessage: string | null;
  readonly blocks: readonly SpectateBlock[];
  readonly status: SpectateStatus;
  readonly revision: number;
  readonly sending: boolean;
  readonly sendReceipt: string | null;
  readonly sendReceiptOk: boolean | null;
}

export interface SpectateManagerSnapshot {
  readonly windows: readonly SpectateWindowState[];
}

/** eventSource.getSnapshot() 的最小面。 */
export interface SpectateEventSourceLike {
  getSnapshot(): {
    readonly entries: readonly SpectateEntryLike[];
    readonly revision: number;
    readonly hasMore?: boolean;
    readonly change?: unknown;
  };
  subscribe(listener: () => void): () => void;
}

export interface SpectatePromptPart {
  readonly type: 'text';
  readonly text: string;
}

/** SessionBinding.session 的最小面（只读旁观之外唯一可用的「递句话」动作）。 */
export interface SpectateSessionLike {
  prompt(
    content: readonly SpectatePromptPart[],
    mode: 'queue' | 'steer',
    signal?: AbortSignal,
    requestId?: string,
  ): Promise<unknown>;
}

export interface SpectateBindingLike {
  readonly sessionId: string;
  readonly eventSource: SpectateEventSourceLike;
  readonly session: SpectateSessionLike;
}

export interface SpectateReferenceLike {
  readonly ready: Promise<SpectateBindingLike>;
  readonly binding?: SpectateBindingLike;
  release(): void;
}

export interface SpectateSessionsLike {
  retain(target: string, options: { source: string }): SpectateReferenceLike;
}

/** applySpectate 接受的最小 ClientContext（与 src/client/index.tsx 的 ClientContext 结构兼容）。 */
export interface SpectateSlotsPort {
  inject(slot: string, callback: () => () => void): () => void;
  register(options: Record<string, unknown>, component: unknown): () => void;
}

export interface SpectateClientContext {
  slots: SpectateSlotsPort;
  /** DSH 客户端在 ctx 上直接暴露的会话服务（与 ctx.get('sessions') 同一对象）。 */
  sessions?: SpectateSessionsLike;
  get?(name: string): unknown;
  effect?(callback: () => (() => void) | void, label?: string): void;
}

export interface SpectateApplyOptions {
  /** 由 PM 挂载时传入：沿用 src/client/index.tsx 现有的本地 openSession 闭包。 */
  openSession?: (sessionId: string) => void;
}
