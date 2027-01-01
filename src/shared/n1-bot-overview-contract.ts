/**
 * Stage N1 伙伴 BOT 页深化契约（IN-008 / IN-009）。
 *
 * 伙伴页的「三类记忆分桶」与「职能全生命周期」独立契约。所有 DTO 只在这里定义，
 * 不改动 stage-n1-contracts.ts 的既有页面契约（旧接口保持向后兼容）。
 */

export interface N1BotMemoryBucketItem {
  readonly entryId: string;
  readonly title: string;
  readonly excerpt: string;
  readonly kind: string;
  readonly kindLabel: string;
  readonly updatedAt: string;
  readonly pinned: boolean;
}

export interface N1BotMemoryBucketGroup {
  readonly projectId: string;
  readonly projectName: string;
  readonly items: readonly N1BotMemoryBucketItem[];
}

export interface N1BotMemoryBuckets {
  readonly botId: string;
  /** ① 自身长期记忆：scope_kind = 'bot' AND scope_id = botId */
  readonly longTerm: readonly N1BotMemoryBucketItem[];
  /** ② 该 BOT 有活跃岗位席位的项目的 project 共享记忆（按项目分桶） */
  readonly projectShared: readonly N1BotMemoryBucketGroup[];
  /** ③ 该 BOT 在项目内的个人项目记忆；当前数据模型无法区分，各桶 items 恒为空数组 */
  readonly projectPersonal: readonly N1BotMemoryBucketGroup[];
  /** 当前记忆库是否已能区分「项目内个人记忆」与「项目全员共享记忆」：当前为 false（恒诚实空） */
  readonly personalMemoryModelSupported: boolean;
  /** 给界面看的诚实说明 */
  readonly personalMemoryModelNote: string;
  /** 项目共享查询可能被 listMemories 单次上限截断时为 true（引擎不支持按 scopeId 过滤） */
  readonly truncated: boolean;
  /** 自身长期记忆达到单次读取上限（200 条）可能还有未显示条目时为 true */
  readonly longTermTruncated?: boolean;
  /** 当前计数的口径说明 */
  readonly countNote: string;
}

export interface N1BotFunctionStepView {
  readonly ordinal: number;
  readonly title: string;
  readonly instruction: string;
  readonly acceptance: string;
  readonly evidenceRequired: boolean;
}

export interface N1BotFunctionCaseCounts {
  readonly golden: number;
  readonly negative: number;
  readonly calibration: number;
  readonly regression: number;
}

export interface N1BotFunctionCard {
  readonly functionId: string;
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level: string;
  readonly status: string;
  readonly revision: number;
  readonly revisionStatus: string | null;
  readonly mounted: boolean;
  readonly covers: readonly string[];
  readonly doesNotCover: readonly string[];
  readonly avoidText: string;
  readonly acceptance: readonly string[];
  readonly evidenceRequired: boolean;
  readonly steps: readonly N1BotFunctionStepView[];
  readonly caseCounts: N1BotFunctionCaseCounts;
  readonly caseCount: number;
  readonly failureStreak: number;
  readonly circuitBroken: boolean;
  readonly blockedReason: string | null;
  readonly executionCount: number;
  readonly successCount: number;
  readonly updatedAt: string;
}

export interface N1BotFunctionsView {
  readonly botId: string;
  readonly avoidText: string;
  readonly functions: readonly N1BotFunctionCard[];
}

export interface N1BotFunctionOption {
  readonly functionId: string;
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level: string;
  readonly status: string;
}

export interface N1BotFunctionExport {
  readonly functionId: string;
  readonly name: string;
  readonly markdown: string;
}

export interface N1BotFunctionDraft {
  readonly functionId: string;
  readonly revisionId: string;
  readonly name: string;
  readonly slug: string;
  readonly summary: string;
  readonly level: string;
  readonly status: string;
  readonly revision: number;
  readonly revisionStatus: string | null;
  readonly acceptance: readonly string[];
  /** 导入前当前生效的版本号（新 slug 无生效版本时为 null） */
  readonly liveRevision: number | null;
  readonly liveRevisionId: string | null;
  /** 导入后 sf_functions.status（如 review/published），不等于草稿修订状态 */
  readonly functionStatus: string;
}

export interface N1BotFunctionPublishResult {
  readonly functionId: string;
  readonly name: string;
  readonly level: string;
  readonly status: string;
  readonly revision: number;
  readonly revisionId: string;
  readonly revisionStatus: string | null;
  readonly acceptance: readonly string[];
  readonly verified: boolean;
}

export interface N1BotFunctionMountResult {
  readonly botId: string;
  readonly functionId: string;
}

/**
 * 伙伴页深化独立 fetch 客户端接口（可注入 mock）。组件通过可选属性 `enhancementsClient` 接收；
 * 不传时使用 createBotEnhancementsClient() 的真实 fetch 实现。
 */
export interface BotEnhancementsClient {
  getBotMemoryBuckets(botId: string): Promise<N1BotMemoryBuckets>;
  listBotFunctions(botId: string): Promise<N1BotFunctionsView>;
  listAvailableFunctions(): Promise<readonly N1BotFunctionOption[]>;
  mountBotFunction(botId: string, functionId: string): Promise<N1BotFunctionMountResult>;
  unmountBotFunction(botId: string, functionId: string): Promise<N1BotFunctionMountResult>;
  exportFunctionMarkdown(functionId: string): Promise<N1BotFunctionExport>;
  importFunctionDraft(text: string): Promise<N1BotFunctionDraft>;
  publishFunctionRevision(input: {
    readonly functionId: string;
    readonly revision: number;
    readonly confirmed: boolean;
  }): Promise<N1BotFunctionPublishResult>;
}
