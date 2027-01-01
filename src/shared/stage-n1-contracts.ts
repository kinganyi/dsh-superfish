import type { ComponentType, ReactNode } from 'react';
import type { ProjectRole } from './project-role.ts';
import { PROJECT_ROLE_LABELS } from './project-role.ts';

/**
 * Stage N1 · 核心三页（项目跟进 / 知识记忆 / 伙伴 BOT）共享类型契约（冻结基线 v1）。
 *
 * 本文件为纯类型与少量字面量常量，无任何副作用与运行时依赖，供后端路由与服务、
 * 前端三页组件及壳/预览客户端共同 import。
 * 修改纪律：仅由 PM 在集成窗口统一修订并同步所有在跑线，严禁各线私自改字段名或语义。
 */

// ---------------------------------------------------------------------------
// 通用与项目
// ---------------------------------------------------------------------------

export type N1LocationGroup = 'default' | 'local' | 'device';
export type N1ExecutorKind = 'dsh' | 'codex' | 'claude' | 'custom';
export type N1ShareRule = 'confirm_each' | 'selected_only' | 'none';
export type N1RoleKey = ProjectRole;
export const N1_ROLE_LABELS: Record<N1RoleKey, string> = { ...PROJECT_ROLE_LABELS };
export type N1OutcomeStatus = 'pending' | 'running' | 'review' | 'blocked' | 'done';

export const N1_OUTCOME_STATUS_LABELS: Record<N1OutcomeStatus, string> = {
  pending: '待开工',
  running: '在做',
  review: '待你看',
  blocked: '受阻',
  done: '已定稿',
};

export interface N1ProjectSummary {
  id: string;
  /** 业务项目 key（sf_projects.key）。注意：N1 `/n1/projects` 列表仅按 project_id 查询且默认只回 id，不保证下发本字段。 */
  key?: string;
  name: string;
  description: string;
  archived: boolean;
  updatedAt: string | null;
  sessionCount: number;
  outcomeCounts: Record<N1OutcomeStatus, number>;
}

export interface N1ProjectDetail extends N1ProjectSummary {
  rootPaths: string[];
  goalContent: string | null;
  pendingGoalProposals?:number;
  goalVersion: number | null;
  /** 该项目的工作线（前端岗位选择器只列 status === 'active' 的选项）。 */
  streams?: N1ProjectStreamOption[];
}

export interface N1ProjectStreamOption {
  streamId: string;
  name: string;
  status: string;
}

export interface N1ProjectResourceItem {
  id: string;
  title: string;
  kind: string;
  location: string;
  note: string;
}

// ---------------------------------------------------------------------------
// 执行位置 / 代理 / 模型目录 与 项目会话四件套
// ---------------------------------------------------------------------------

export interface N1BotOption {
  botId: string;
  name: string;
  description: string | null;
  avatarUrl: string | null;
}

export interface N1ExecutorOption {
  kind: N1ExecutorKind;
  label: string;
  models: readonly string[];
  available: boolean;
  note?: string;
  /** R-08：该执行位置的真实委托投递通道是否已接通；false 时只保存配置，不会自动投递执行。 */
  deliveryReady?: boolean;
  /** R-08：投递通道未接通时的只读原因说明。 */
  deliveryNote?: string;
}

export interface N1DeviceGroup {
  group: N1LocationGroup;
  label: string;
  deviceId: string | null;
  online: boolean;
  executors: readonly N1ExecutorOption[];
}

export interface N1SessionBinding {
  sessionUid: string;
  hostSessionId: string | null;
  name: string;
  status: string;
  /**
   * 宿主已归档的真实信号（数据库镜像 / 宿主归档集合）。
   * 归档只是历史绑定事实：不等于解绑，不自动撤销岗位，仍可显式解绑。
   */
  hostArchived?: boolean;
  botId: string | null;
  botName: string | null;
  /** 正式项目岗位：pm 项目经理 / leader 工作线负责人 / worker 执行成员。 */
  roleKey: N1RoleKey;
  /** 岗位中文名（只读，由 roleKey 派生）。 */
  roleLabel: string;
  /** 兼容旧字段：等同于 roleLabel，只读派生，绝不作为岗位判定或输入依据。 */
  roleTitle: string;
  /** 所属工作线（leader 必有；worker 可空；pm 为空）。 */
  streamId: string | null;
  streamName: string | null;
  locationGroup: N1LocationGroup;
  deviceId: string | null;
  executorKind: N1ExecutorKind;
  executorModel: string;
  shareRule: N1ShareRule;
  membershipId: string | null;
}

export interface N1CandidateSession {
  hostSessionId: string;
  title: string;
  cwd: string;
  updatedAt: string | null;
}

export interface N1SessionBindInput {
  hostSessionIds: string[];
  botId?: string;
  /** 绑定后的项目岗位，缺省 worker 执行成员。 */
  role?: N1RoleKey;
  streamId?: string | null;
  confirmPmHandover?: boolean;
  locationGroup?: N1LocationGroup;
  deviceId?: string | null;
  executorKind?: N1ExecutorKind;
  executorModel?: string;
  shareRule?: N1ShareRule;
}

export interface N1SessionBindingPatch {
  botId?: string;
  /** 项目岗位（三选一）：pm 项目经理 / leader 工作线负责人 / worker 执行成员。 */
  role?: N1RoleKey;
  /** 所属工作线：leader 必填；worker 可选项。不传保持原值，显式 null 清空。 */
  streamId?: string | null;
  /** 把另一位现任项目经理的席位交接给本会话时，必须显式确认。 */
  confirmPmHandover?: boolean;
  locationGroup?: N1LocationGroup;
  deviceId?: string | null;
  executorKind?: N1ExecutorKind;
  executorModel?: string;
  shareRule?: N1ShareRule;
}

export interface N1ProjectSettings {
  managerSessionUid: string | null;
  /** 自动催收最大轮数（0 = 关闭自动催收），范围 0..10，默认 2。 */
  maxNudgeRounds: number;
}

// ---------------------------------------------------------------------------
// 成果需求、交付版本分组、追问与推送
// ---------------------------------------------------------------------------

export type N1DeliverableKind = 'image' | 'video' | 'audio' | 'text' | 'link' | 'file';

export interface N1OutcomeVersion {
  id: string;
  /** 分组标识：同 groupId 内的多条记录属于同一轮的并列对比方案，跨 groupId 属于新旧版本迭代。 */
  groupId: string;
  versionLabel: string;
  kind: N1DeliverableKind;
  title: string;
  /** 文件绝对路径 / 可预览 URL / 链接；当 kind === 'text' 时存放文稿正文。 */
  uri: string;
  summary: string;
  bySessionUid: string | null;
  byHostSessionId: string | null;
  byBotName: string | null;
  createdAt: string;
}

export type N1FollowEventKind =
  | 'requirement'
  | 'delivery'
  | 'ask'
  | 'progress'
  | 'nudge'
  | 'blocked'
  | 'accept'
  | 'pm_sort';

export interface N1FollowEvent {
  id: string;
  outcomeId: string;
  kind: N1FollowEventKind;
  text: string;
  timecodeSec: number | null;
  isRevision: boolean | null;
  targetSessionUids: string[];
  targetLabels: string[];
  deliveryId: string | null;
  createdAt: string;
}

export interface N1OutcomeItem {
  id: string;
  projectId: string;
  name: string;
  spec: string;
  status: N1OutcomeStatus;
  teamSessionUids: string[];
  versions: N1OutcomeVersion[];
  events: N1FollowEvent[];
  deliveryCount: number;
  nudgeCount: number;
  maxNudgeRounds: number;
  blockReason: string | null;
  progressNote: string | null;
  updatedAt: string;
  /**
   * 仅创建当次实际尝试投递时的真实回执；只随 createOutcome 返回值回传，不落库，
   * 后续 list/get 不会回填。无收件人（仅保存）时不存在。
   */
  initialReceipt?: N1PushReceipt;
}

export interface N1OutcomeCreateInput {
  name: string;
  spec: string;
  teamSessionUids: string[];
}

export interface N1AskPushInput {
  text: string;
  targetSessionUids: string[];
  /** true = 要求交新版；false = 只追问/了解进展。 */
  isRevision: boolean;
  timecodeSec?: number | null;
}

export interface N1PushPerSession {
  sessionUid: string;
  status: 'running' | 'queued_unconfirmed' | 'failed';
  message: string;
}

export interface N1PushReceipt {
  requestedCount: number;
  confirmedRunningCount: number;
  queuedUnconfirmedCount: number;
  failedCount: number;
  perSession: N1PushPerSession[];
  honestSummary: string;
}

// ---------------------------------------------------------------------------
// 知识记忆页：双图谱与查阅
// ---------------------------------------------------------------------------

export interface N1GraphNode {
  id: string;
  side: 'knowledge' | 'memory';
  kind: 'doc' | 'folder' | 'memory' | 'skill';
  title: string;
  subtitle: string;
  preview: string;
  /** 与种子节点的跳数；前 N 层包含 layer ≤ N 的全部节点。 */
  layer: 1 | 2 | 3;
  /** 视觉聚类键（同组节点前端聚到同一簇/水母触手位置），由后端按真实归属给出。 */
  clusterKey: string;
  pendingCheck: boolean;
  tags: string[];
  /** 指向阅读器条目 id（getReaderItem 的参数）。 */
  readerRef: string;
}

export interface N1GraphEdge {
  id: string;
  side: 'knowledge' | 'memory';
  from: string;
  to: string;
}

export interface N1KnowledgeGraphPayload {
  knowledgeCount: { docs: number; links: number };
  memoryCount: { memories: number; skills: number };
  nodes: N1GraphNode[];
  edges: N1GraphEdge[];
}

export interface N1ReaderItem {
  id: string;
  side: 'knowledge' | 'memory';
  title: string;
  category: string;
  versionLabel: string;
  directory: string;
  bodyMarkdown: string;
  relatedIds: string[];
  relatedTitles: string[];
  tags: string[];
  sourceFilePath: string | null;
  sourceSessionId: string | null;
  sourceSessionTitle: string | null;
  provenanceText: string | null;
  updatedAt: string;
  canEdit: boolean;
  version?: number;
  sha256?: string;
  mtimeMs?: number | null;
  aiVisible?: boolean;
  scopeKind?: string;
  scopeId?: string;
  status?: string;
  /** 正文配图内置资产枚举（仅 artworkV1 / artworkV2；非法值与任意 URL 由后端忽略、不下发）。 */
  figureAsset?: "artworkV1" | "artworkV2";
  /** 正文配图图注（普通字符串，后端已做长度限制）。 */
  figureCaption?: string;
}

export interface N1KnowledgeFilter {
  category?: 'all' | 'vault' | 'feishu' | 'memory' | 'function';
  scopeKind?: string;
  status?: string;
  tag?: string;
  query?: string;
}
export interface N1KnowledgeEntry {
  /** 可直接传给 getReaderItem；目录不包含正文。 */
  id: string; title: string; directory: string; tags: string[];
  category: Exclude<N1KnowledgeFilter['category'], undefined | 'all'>;
  status: string; scopeKind?: string; scopeId?: string; aiVisible?: boolean; updatedAt: string;
}
export interface N1KnowledgeTreeNode {
  path: string; name: string; children: N1KnowledgeTreeNode[]; docCount: number;
  /** 直属条目，不重复收录子目录的条目。 */
  itemIds: string[];
}
export interface N1KnowledgeTree {
  nodes: N1KnowledgeTreeNode[]; items: N1KnowledgeEntry[];
  stats: Record<NonNullable<N1KnowledgeFilter['category']>, number>;
  tags: string[]; scopeKinds: string[]; statuses: string[];
}
export interface N1KnowledgeBatch {
  batchId: string; sourceKind: string; sourceLabel: string; status: 'committed' | 'rolled_back';
  docIds: readonly string[]; files: readonly string[]; createdAt: string; rolledBackAt: string | null;
}
export interface N1TrashDoc {
  trashId: string; docId: string; title: string; originalRelPath: string; deletedAt: string; sizeBytes: number;
}
export interface N1BrokenLink {
  docId: string; docTitle: string; docRelPath: string; lineNo: number; targetRaw: string;
  resolution: 'missing' | 'ambiguous'; candidates: readonly string[];
}
export interface N1KnowledgeMemoryInput {
  title: string; body: string; scopeKind?: string; scopeId?: string; tags?: string[];
}
export interface N1DocumentBase { version?: number; sha256?: string }

export interface N1CorpusFacets {
  projects: { id: string; name: string }[];
  hosts: { host: string; count: number }[];
  bots: { id: string; name: string }[];
  volumes: { volumeId: string; label: string; status: string; sessionCount: number }[];
  warnings: string[];
}
export interface N1CorpusQuery {
  projectId?: string; host?: string; botId?: string;
  /** 时间按本地日历划分；显式时间区间左闭右开。 */
  timeBucket?: 'today' | '7d' | '30d' | `month:${string}`;
  from?: string; to?: string;
  /** 会话命中任意对应段即归入该类；未提炼指还没有提炼记录。 */
  verdict?: 'all' | 'high_value' | 'distilled' | 'undistilled';
  includeAnalyst?: boolean; includeSubagents?: boolean; includeCold?: boolean;
  cursor?: string | null; limit?: number;
}
export interface N1CorpusPage<T> { items: T[]; nextCursor: string | null; warnings: string[] }
export interface N1CorpusSessionRef { host: string; sessionId: string; volumeId?: string }
export interface N1CorpusSession extends Required<N1CorpusSessionRef> {
  sessionUid: string | null; title: string; workspace: string; projectId: string | null;
  botId: string | null; botName: string | null; lastEventAt: string | null; segmentCount: number;
}
export interface N1CorpusHit {
  segmentId: number; volumeId: string; loc: string; role: string; occurredAt: string;
  /** 纯文本，按字面量高亮，禁止当作网页片段插入。 */
  snippet: string;
}
/** 按每个会话最新命中段倒序翻页；hitCount 为全组命中数，hits 仅含最近三条预览。 */
export interface N1CorpusGroup extends N1CorpusSession { hitCount: number; hits: N1CorpusHit[] }
export interface N1CorpusWindow extends N1CorpusSessionRef {
  /** 当前窗口首/末段编号或跳转段编号，三者互斥。 */
  before?: number; after?: number; anchorSegmentId?: number; limit?: number;
  /** 默认保留工具占位，设为 true 载入窗口内工具正文；单条展开建议使用 getCorpusSegment。 */
  includeTools?: boolean;
}
export interface N1CorpusSegment {
  id: number; loc: string; role: string; recordKind: 'dialogue' | 'tool_summary';
  occurredAt: string; text: string; truncated: boolean;
  /** 折叠时 text 为单行摘要，以所在卷 volumeId 和本段 id 获取详情。 */
  toolName?: string; toolStatus?: string; collapsed?: boolean;
  /** 正文窗口中可用，单条全文不计算相邻段。 */
  hasMoreBefore?: boolean; hasMoreAfter?: boolean;
}
export interface N1CorpusTranscript {
  session: N1CorpusSession; segments: N1CorpusSegment[]; hasMoreBefore: boolean; hasMoreAfter: boolean;
}
export interface N1CorpusSegmentRef { segmentId: number; volumeId?: string }
export interface N1CorpusExcerpt extends N1CorpusSegmentRef { title?: string; text?: string }
export interface N1CorpusResource extends N1CorpusSegmentRef {
  /** 关联文档的固定路径或链接（必须出现在原话中）；不填时尝试使用归档来源路径。 */
  location?: string; title?: string;
}

export interface KnowledgeApiClient {
  getKnowledgeGraph(): Promise<N1KnowledgeGraphPayload>;
  getKnowledgeTree(input?: N1KnowledgeFilter): Promise<N1KnowledgeTree>;
  listKnowledgeTags(): Promise<string[]>;
  listReaderItems(input?: N1KnowledgeFilter & { side?: 'knowledge' | 'memory'; directory?: string }): Promise<N1ReaderItem[]>;
  createKnowledgeDoc(input: { title: string; relPath: string; bodyMarkdown: string }): Promise<N1ReaderItem>;
  createKnowledgeMemory(input: N1KnowledgeMemoryInput): Promise<N1ReaderItem>;
  setDocumentAiVisible(id: string, visible: boolean): Promise<void>;
  listTrashDocs(): Promise<readonly N1TrashDoc[]>;
  restoreTrashedDoc(trashId: string): Promise<N1ReaderItem>;
  /** 界面应二次确认后再调用，传入的是回收记录编号。 */
  purgeTrashedDoc(trashId: string): Promise<void>;
  checkKnowledgeBrokenLinks(): Promise<readonly N1BrokenLink[]>;
  listKnowledgeBatches(): Promise<readonly N1KnowledgeBatch[]>;
  rollbackKnowledgeBatch(batchId: string): Promise<N1KnowledgeBatch>;
  /** 重建知识图谱中的记忆关联（对应现行 /graph/build-links，刷新 mem_links 关系）；文档 [[双链]] 与断链由新建/编辑/导入/恢复等写事务自动刷新，无需手动调用。 */
  rebuildGraphLinks(): Promise<{ entriesScanned: number; createdTotal: number }>;
  backfillKnowledgeTags(): Promise<{ docsScanned: number; tagsInserted: number }>;
  getCorpusFacets(input?: Pick<N1CorpusQuery, 'includeAnalyst' | 'includeSubagents' | 'includeCold'>): Promise<N1CorpusFacets>;
  listCorpusSessions(input?: N1CorpusQuery): Promise<N1CorpusPage<N1CorpusSession>>;
  searchCorpus(input: N1CorpusQuery & { q: string }): Promise<N1CorpusPage<N1CorpusGroup>>;
  getCorpusTranscript(input: N1CorpusWindow): Promise<N1CorpusTranscript>;
  getCorpusSegment(input: N1CorpusSegmentRef): Promise<N1CorpusSegment>;
  excerptCorpusToMemory(input: N1CorpusExcerpt): Promise<{ memoryId: string; status: 'pending' }>;
  proposeCorpusResource(input: N1CorpusResource): Promise<{ id: string; status: 'pending' }>;
  getReaderItem(id: string): Promise<N1ReaderItem>;
  getItemProvenance(id: string): Promise<{ title: string; body: string }>;
  excerptToMemory(input: { sourceId: string; text: string; title?: string }): Promise<{ memoryId: string }>;
  reviewMemoryItem(input: { memoryId: string; action: 'approve' | 'reject' }): Promise<void>;
  /** 原始版本基线（version 或 sha256 至少一项），服务端强制比对，缺失或不符返回 400/409 */
  updateReaderDocument(id: string, bodyMarkdown: string, expectedBase: N1DocumentBase): Promise<N1ReaderItem>;
  trashReaderItem(id: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// 伙伴 BOT 页（纯职能与记忆载体）
// ---------------------------------------------------------------------------

export interface N1BotSummary {
  botId: string;
  name: string;
  tagline: string;
  avatarUrl: string | null;
  skillCount: number;
  memoryCount: number;
}

export interface N1BotSkillItem {
  skillId: string;
  title: string;
  summary: string;
  version: string;
  enabled: boolean;
}

export interface N1BotMemoryItem {
  id: string;
  scopeLabel: string;
  projectId: string | null;
  kindLabel: string;
  body: string;
  updatedAt: string;
  pinned: boolean;
}

export interface N1BotActiveSession {
  projectId: string | null;
  projectName: string | null;
  sessionUid: string;
  hostSessionId: string | null;
  sessionTitle: string;
  roleTitle: string;
  status: string;
}

export interface N1BotDetail {
  botId: string;
  name: string;
  tagline: string;
  bio: string;
  avatarUrl: string | null;
  skills: N1BotSkillItem[];
  longTermMemories: N1BotMemoryItem[];
  projectMemories: N1BotMemoryItem[];
  activeSessions: N1BotActiveSession[];
}

export interface BotPageApiClient {
  listBotSummaries(): Promise<N1BotSummary[]>;
  getBotDetail(botId: string): Promise<N1BotDetail>;
  updateBotProfile(botId: string, input: { name?: string; bio?: string }): Promise<N1BotDetail>;
  forgetBotMemory(botId: string, memoryId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// 项目跟进页专用接口
// ---------------------------------------------------------------------------

export interface StageN1ProjectApiClient {
  listProjects(): Promise<N1ProjectSummary[]>;
  /** `opts.force === true` 时绕过短期标签读缓存发起真实 GET，并把新响应写回标签缓存供后续普通读取使用。 */
  getProject(projectId: string, opts?: { readonly force?: boolean }): Promise<N1ProjectDetail>;
  renameProject(projectId: string, name: string): Promise<N1ProjectDetail>;
  archiveProject(projectId: string, archived: boolean): Promise<void>;
  deleteProject(projectId: string): Promise<void>;
  createProject(input: { name: string; goal?: string }): Promise<N1ProjectDetail>;
  saveProjectGoal(projectId: string, content: string): Promise<{ version: number | null }>;
  listProjectResources(projectId: string): Promise<N1ProjectResourceItem[]>;

  getExecutorCatalog(): Promise<N1DeviceGroup[]>;
  listBots(): Promise<N1BotOption[]>;
  listProjectSessions(projectId: string): Promise<N1SessionBinding[]>;
  listCandidateSessions(projectId: string): Promise<N1CandidateSession[]>;
  bindProjectSessions(projectId: string, input: N1SessionBindInput): Promise<N1SessionBinding[]>;
  updateProjectSession(projectId: string, sessionUid: string, patch: N1SessionBindingPatch): Promise<N1SessionBinding>;
  unbindProjectSession(projectId: string, sessionUid: string): Promise<void>;
  getProjectSettings(projectId: string): Promise<N1ProjectSettings>;
  saveProjectSettings(projectId: string, settings: N1ProjectSettings): Promise<N1ProjectSettings>;

  listOutcomes(projectId: string): Promise<N1OutcomeItem[]>;
  createOutcome(projectId: string, input: N1OutcomeCreateInput): Promise<N1OutcomeItem>;
  updateOutcomeRequirement(outcomeId: string, input: N1OutcomeCreateInput): Promise<N1OutcomeItem>;
  pushOutcomeAsk(outcomeId: string, input: N1AskPushInput): Promise<{ outcome: N1OutcomeItem; receipt: N1PushReceipt }>;
  acceptOutcomeVersion(outcomeId: string, versionId: string): Promise<N1OutcomeItem>;
  intakeOutcomeVersion(
    outcomeId: string,
    input: { title: string; content: string; kind?: N1DeliverableKind; fromSessionUid?: string | null },
  ): Promise<N1OutcomeItem>;
  organizeOutcomeGroups(outcomeId: string, input: { mode: 'linear' | 'parallel'; reason?: string }): Promise<N1OutcomeItem>;
}

// ---------------------------------------------------------------------------
// 三页根组件统一 Props 契约（壳通过依赖注入挂载三页，互不硬 import）
// ---------------------------------------------------------------------------

/**
 * 壳层下发的项目跳转意图；同一目标连续点击时 seq 递增，项目域用 effect 响应而不是靠 key 重挂载。
 * `key` 接受项目 `project_id` 或业务 `sf_projects.key`（下游 `project-follow` 双匹配：
 * 先匹配列表 `p.id`/`p.key`，未命中再通过经典 `/projects` 的 `key ↔ projectId` 映射解析为 `project_id`）。
 * 特殊意图：`key === ""` 且 `view === "sessions"` 且携带 `botId` 时表示「在当前项目会话面板中为该伙伴分配/绑定会话」，
 * 下游保持在当前选中项目并打开项目会话面板、透传 `botId` 作为绑定预填。
 */
export interface StageN1ProjectNavTarget {
  readonly key: string;
  readonly view?: "results" | "workstreams" | "materials" | "sessions" | "goal" | "settings";
  readonly botId?: string;
  readonly krId?: string;
  /** 调用方原始传入的业务 key 备份（当下游把 `key` 归一为 project_id 时仍保留原始 key 供核对）。 */
  readonly projectKey?: string;
  readonly seq: number;
}

export interface StageN1ProjectPageProps {
  client: StageN1ProjectApiClient;
  initialProjectId?: string;
  /** S01 跨页导航：由 StageN1Shell 注入，仅含跳转意图（不改变 `initialProjectId` 的原有语义）。 */
  navTarget?: StageN1ProjectNavTarget;
  /** 一次性导航意图被消费（或因用户取消切换而终止）后回调；壳据此清空 `navTarget`，防止陈旧 `botId`/面板常驻重放。 */
  onNavTargetHandled?: (seq: number) => void;
  openSession?: (hostSessionId: string) => void;
}

export interface StageN1KnowledgePageProps {
  client: KnowledgeApiClient;
  openSession: (hostSessionId: string) => void;
  /** 壳层下发的书房跳转意图：落到查阅（reader）模式、指定文档/记忆侧与可选搜索词；seq 防重放。 */
  navTarget?: {
    readonly segment: "docs" | "memories";
    readonly q?: string;
    readonly docId?: string;
    readonly entryId?: string;
    readonly seq: number;
  };
}

export interface StageN1BotPageProps {
  client: BotPageApiClient;
  openSession: (hostSessionId: string) => void;
}

export interface StageN1PagesBundle {
  ProjectPage: ComponentType<StageN1ProjectPageProps>;
  KnowledgePage: ComponentType<StageN1KnowledgePageProps>;
  BotPage: ComponentType<StageN1BotPageProps>;
}

export interface StageN1ShellProps {
  /** Legacy dependency-injected pages (Phase 2 soul shell mounts S1–S5 soul pages directly; kept optional for compatibility). */
  pages?: StageN1PagesBundle;
  projectClient?: StageN1ProjectApiClient;
  knowledgeClient?: KnowledgeApiClient;
  botClient?: BotPageApiClient;
  openSession?: (hostSessionId: string) => void;
  initialTab?: 'project' | 'works' | 'knowledge' | 'bot' | 'evolution' | 'settings';
  /** Legacy evolution node override (Phase 2 soul shell renders SheHomePage directly). */
  evolutionPage?: ReactNode;
  /** 5 页壳：设置页节点（由外层装配真实 SettingsPage 与本体收纳设置；壳注入 isActive/requestedSection/requestedAnchor/navSeq） */
  settingsPage?: ReactNode;
  /** 彩蛋入口：点击面板内品牌小鲸鱼标唤醒本体主页 */
  onOpenSelfHome?: () => void;
  /** 可选：proposal 深链在 SheHomePage 定位后的结果回报（供壳外观察/测试断言）。 */
  onProposalNavResult?: (seq: number, found: boolean) => void;
}
