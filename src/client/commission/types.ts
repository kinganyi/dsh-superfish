/**
 * m6 · 成果需求（N1 outcome）统一表单内核的共享类型。
 *
 * 这里只依赖 shared 契约类型，不依赖 DSH 宿主、project-follow 的 Workspace
 * 或现场页的 --fld-* 变量；现场、项目跟进与右侧栏共用同一份字段语义与回执模型。
 */
import type {
  N1AskPushInput, N1CandidateSession, N1OutcomeCreateInput, N1OutcomeItem, N1PushReceipt,
  N1SessionBindInput, N1SessionBinding,
} from '../../shared/stage-n1-contracts.ts';

/** 画幅/规格参考；空串 = 不限定（不往 spec 里写任何画幅行）。 */
export type CommissionRatio = '' | '16:9' | '1:1' | '9:16' | '2:3' | '21:9';

/** 受控表单值：由调用方持有，关闭/失败/重开都由调用方决定何时清空。 */
export interface CommissionDraft {
  name: string;
  spec: string;
  teamSessionUids: string[];
  ratio: CommissionRatio;
  refNote: string;
  /** 参考说明折叠时为 false：即使之前填过 refNote，也不写进提交的 spec。 */
  refOpen: boolean;
}

export interface CommissionFieldErrors {
  name?: string;
  spec?: string;
}

/** 内联绑定“现有会话”所需的最小回调面（由调用方绑定项目与 client）。 */
export interface CommissionBindingAdapter {
  listCandidateSessions(): Promise<N1CandidateSession[]>;
  bindProjectSessions(hostSessionIds: string[]): Promise<N1SessionBinding[]>;
  listProjectSessions(): Promise<N1SessionBinding[]>;
}

/** 现场 / 项目跟进 / 右侧栏都能直接传入的传输适配器（StageN1ProjectApiClient 结构兼容）。 */
export interface CommissionAdapter {
  createOutcome(projectId: string, input: N1OutcomeCreateInput): Promise<N1OutcomeItem>;
  pushOutcomeAsk?(outcomeId: string, input: N1AskPushInput): Promise<{ outcome: N1OutcomeItem; receipt: N1PushReceipt }>;
  listCandidateSessions?(projectId: string): Promise<N1CandidateSession[]>;
  bindProjectSessions?(projectId: string, input: N1SessionBindInput): Promise<N1SessionBinding[]>;
  listProjectSessions?(projectId: string): Promise<N1SessionBinding[]>;
}

/** n1 组对 HTTP 创建返回的非破坏扩展；旧服没有该字段。 */
export type N1OutcomeWithInitialReceipt = N1OutcomeItem & { initialReceipt?: N1PushReceipt };

export type CommissionReceiptKind =
  | 'not-delivered'      // 无收件人：仅保存记录
  | 'edit-saved'         // 编辑约定：仅保存，不投递
  | 'running'            // 全部会话已确认开跑
  | 'queued'             // 有会话已入队，暂未确认开跑
  | 'partial-failure'    // 有成功/入队也有失败
  | 'failed'             // 全部投递失败
  | 'unconfirmed';       // 旧服无回执 / 回执不完整 / 结果未确认

export type CommissionReceiptTone = 'neutral' | 'ok' | 'warn' | 'danger';

export type CommissionReceiptSessionStatus = 'running' | 'queued_unconfirmed' | 'failed' | 'unknown';

export interface CommissionReceiptLine {
  sessionUid: string;
  /** 会话展示名（botName · name）；找不到时退回 sessionUid。 */
  label: string;
  status: CommissionReceiptSessionStatus;
  statusLabel: string;
  message: string;
}

/** 统一回执视图模型：组件只按它渲染，绝不从事件文本 lastIndexOf("\n") 猜结果。 */
export interface CommissionReceiptModel {
  kind: CommissionReceiptKind;
  tone: CommissionReceiptTone;
  /** 回执所属项目：界面只在当前项目匹配时展示，切项目即失效。 */
  projectId: string | null;
  outcomeId: string | null;
  outcomeName: string;
  title: string;
  summary: string;
  lines: CommissionReceiptLine[];
  /** 允许经 /ask 重推的会话（失败或结果未确认）；已确认开跑/已入队不重推，避免重复打扰。 */
  retrySessionUids: string[];
  retryLabel: string | null;
  retryHint: string | null;
}
