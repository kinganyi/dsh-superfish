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

/** 外部绑定目标（如包内 Codex）经只读观察接口返回的一条对话回合。 */
export interface SpectateLinkTurn {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly eventId?: string;
}

/** 外部只读源一次 load 的结果；generation 与窗口当前代次不同 = 绑定已切换。 */
export interface SpectateLinkLoadResult {
  readonly turns: readonly SpectateLinkTurn[];
  readonly generation?: number | null;
  readonly note?: string;
}

/**
 * 旁观窗口的外部链接来源：窗口只按 load 拉取只读回合，绝不 retain 宿主会话、
 * 绝不向宿主 sessions.prompt 投递消息。pollIntervalMs 缺省约 4000；<=0 关闭自动轮询。
 */
export interface SpectateLinkSource {
  load(expectedGeneration: number | null, signal?: AbortSignal): Promise<SpectateLinkLoadResult>;
  pollIntervalMs?: number;
}

/** 窗口状态里的外部只读来源标记；缺省 = 宿主原生会话旁观。 */
export interface SpectateLinkWindowInfo {
  readonly sessionUid: string;
  readonly generation: number | null;
}

/** 小窗的加载状态机。preview = 3 秒内的被动小页预览在屏，正式实时源仍在后台接续。 */
export type SpectateLoadState = 'loading' | 'preview' | 'ready' | 'error' | 'unavailable';

/** 会话行在视口坐标系里的矩形（getBoundingClientRect 快照；供黑框锚点定位）。 */
export interface SpectateAnchorRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width?: number;
  readonly height?: number;
}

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
  /** 当前向用户展开的起始 entry 序号（默认 = 最后 12 个语义单元的起点）。 */
  readonly revealedStartIndex: number;
  /** 当前已向用户展开的语义单元数（默认 12；上滚本地展开后递增）。 */
  readonly revealedUnitCount: number;
  /** eventSource 是否还声明有更早的历史可 loadOlder。 */
  readonly hasMore: boolean;
  /** 一次 session.loadOlder() 是否在途（同会话单飞）。 */
  readonly loadingOlder: boolean;
  /** 当前 blocks 是否来自 3 秒内的被动小页预览（正式快照到达后原子替换）。 */
  readonly previewActive: boolean;
  /** 打开时所在会话行的视口矩形（锚点定位用；缺省 = 旧固定错位排布）。 */
  readonly anchorRect?: SpectateAnchorRect;
  /** 外部绑定目标的只读链接窗口标记；缺省 = 宿主原生会话旁观。 */
  readonly link?: SpectateLinkWindowInfo;
  /** 外部目标只读旁观：递句话等宿主写入动作一律拒绝。 */
  readonly readOnly?: boolean;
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
  /** 运行时可能存在的会话快照读口：openState/openError/removed/hasMore 等。 */
  getSnapshot?(): SpectateSessionSnapshotLike;
  subscribe?(listener: () => void): () => void;
  /** 会话原生上翻接口：同会话单飞由 manager 管。 */
  loadOlder?(options?: { deferConsumption?: boolean }): Promise<void>;
  consumeOlder?(): boolean;
}

/** SessionFace.getSnapshot() 的最小读取面（旧 fake 无此方法时按 ready 成功处理）。 */
export interface SpectateSessionSnapshotLike {
  readonly openState?: 'cold' | 'loading' | 'open' | 'error' | string;
  readonly openError?: unknown;
  readonly removed?: boolean;
  readonly hasMore?: boolean;
  readonly loadingOlder?: boolean;
  readonly historyLoadStatus?: unknown;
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
  /** 可选：子会话地址解析（宿主 ISessions.subagentAddress）。没有就只对普通会话地址发被动预览。 */
  subagentAddress?(id: string): unknown;
}

/** 宿主被动小页读口：ctx.remote.session.events(request, signal)。 */
export interface SpectatePassiveEventsRequest {
  readonly address: unknown;
  readonly maxMessages: number;
}
export type SpectatePassiveEventsFn = (
  request: SpectatePassiveEventsRequest,
  signal: AbortSignal,
) => Promise<unknown>;

/** applySpectate 接受的最小 ClientContext（与 src/client/index.tsx 的 ClientContext 结构兼容）。 */
export interface SpectateSlotsPort {
  inject(slot: string, callback: () => () => void): () => void;
  register(options: Record<string, unknown>, component: unknown): () => void;
}

export interface SpectateClientContext {
  slots: SpectateSlotsPort;
  /** DSH 客户端在 ctx 上直接暴露的会话服务（与 ctx.get('sessions') 同一对象）。 */
  sessions?: SpectateSessionsLike;
  /** 客户端 Remote 命名空间（可能需 ctx.get('remote') 才拿得到；不存在就静默跳过预览）。 */
  remote?: unknown;
  get?(name: string): unknown;
  effect?(callback: () => (() => void) | void, label?: string): void;
}

export interface SpectateApplyOptions {
  /** 由 PM 挂载时传入：沿用 src/client/index.tsx 现有的本地 openSession 闭包。 */
  openSession?: (sessionId: string) => void;
  /** 短时保活池开关（默认开；单测可关）。 */
  keepAlive?: boolean;
}
