/**
 * m6 · 成果需求投递回执的统一视图模型（纯函数，无 React / 无宿主依赖）。
 *
 * 回执只读后端真实返回的结构化 `N1PushReceipt`（创建返回体顶层可选 initialReceipt）。
 * 旧服务没有 initialReceipt 时：记录已保存，但投递结果只能标为“未确认”，绝不亮成功、
 * 绝不从事件文本 lastIndexOf("\n") 猜回执。重试只走 /ask，不重复创建需求记录。
 */
import type { N1OutcomeItem, N1PushReceipt, N1SessionBinding } from '../../shared/stage-n1-contracts.ts';
import { sessionDisplayLabel } from './draft.ts';
import type {
  CommissionReceiptLine, CommissionReceiptModel, CommissionReceiptSessionStatus, N1OutcomeWithInitialReceipt,
} from './types.ts';

const PUSH_STATUS = new Set(['running', 'queued_unconfirmed', 'failed']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** 运行时校验：字段缺失/类型错误/未知状态一律不当成成功回执。 */
export function isPushReceipt(value: unknown): value is N1PushReceipt {
  if (!isRecord(value)) return false;
  if (!isCount(value.requestedCount) || !isCount(value.confirmedRunningCount)
    || !isCount(value.queuedUnconfirmedCount) || !isCount(value.failedCount)) return false;
  if (typeof value.honestSummary !== 'string' || !Array.isArray(value.perSession)) return false;
  for (const entry of value.perSession) {
    if (!isRecord(entry)) return false;
    if (typeof entry.sessionUid !== 'string' || !entry.sessionUid) return false;
    if (typeof entry.status !== 'string' || !PUSH_STATUS.has(entry.status)) return false;
    if (typeof entry.message !== 'string') return false;
  }
  return true;
}

/** 读取创建返回的初次回执：旧服没有该字段 / 字段不合法 → undefined（未确认，不假成功）。 */
export function initialReceiptOf(item: N1OutcomeItem | null | undefined): N1PushReceipt | undefined {
  if (!item) return undefined;
  const raw = (item as N1OutcomeWithInitialReceipt).initialReceipt;
  return isPushReceipt(raw) ? raw : undefined;
}

function unique(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function labelFor(uid: string, sessions: readonly N1SessionBinding[]): string {
  const session = sessions.find(candidate => candidate.sessionUid === uid);
  return session ? sessionDisplayLabel(session) : uid;
}

const STATUS_LABELS: Readonly<Record<CommissionReceiptSessionStatus, string>> = Object.freeze({
  running: '已确认开跑',
  queued_unconfirmed: '已入队，暂未确认开跑',
  failed: '投递失败',
  unknown: '未确认',
});

const STATUS_FALLBACK: Readonly<Record<CommissionReceiptSessionStatus, string>> = Object.freeze({
  running: '会话已确认开跑',
  queued_unconfirmed: '已入队，暂未确认开跑',
  failed: '投递失败，未返回原因',
  unknown: '投递结果未确认',
});

function makeLine(
  uid: string,
  status: CommissionReceiptSessionStatus,
  message: string,
  sessions: readonly N1SessionBinding[],
): CommissionReceiptLine {
  const clean = typeof message === 'string' ? message.trim() : '';
  return {
    sessionUid: uid,
    label: labelFor(uid, sessions),
    status,
    statusLabel: STATUS_LABELS[status],
    message: clean || STATUS_FALLBACK[status],
  };
}

function linesFromReceipt(
  receipt: N1PushReceipt,
  requestedUids: readonly string[],
  sessions: readonly N1SessionBinding[],
): CommissionReceiptLine[] {
  const requested = unique(requestedUids);
  const byUid = new Map<string, CommissionReceiptLine>();
  for (const entry of receipt.perSession) {
    if (!PUSH_STATUS.has(entry.status)) continue;
    byUid.set(entry.sessionUid, makeLine(entry.sessionUid, entry.status as CommissionReceiptSessionStatus, entry.message, sessions));
  }
  const ordered: CommissionReceiptLine[] = [];
  for (const uid of requested) {
    ordered.push(byUid.get(uid) ?? makeLine(uid, 'unknown', '回执未包含该会话的投递结果', sessions));
    byUid.delete(uid);
  }
  // 回执里出现但本次请求没选的会话也如实展示，不静默丢弃。
  for (const line of byUid.values()) ordered.push(line);
  return ordered;
}

function summarizeLines(
  base: { projectId: string | null; outcomeId: string | null; outcomeName: string },
  lines: readonly CommissionReceiptLine[],
): CommissionReceiptModel {
  const running = lines.filter(line => line.status === 'running').length;
  const queued = lines.filter(line => line.status === 'queued_unconfirmed').length;
  const failed = lines.filter(line => line.status === 'failed').length;
  const unknown = lines.filter(line => line.status === 'unknown').length;
  const name = base.outcomeName;
  const clauses: string[] = [];
  if (running) clauses.push(`${running} 个已确认开跑`);
  if (queued) clauses.push(`${queued} 个已入队，暂未确认开跑`);
  if (failed) clauses.push(`${failed} 个投递失败`);
  if (unknown) clauses.push(`${unknown} 个结果未确认`);
  const detail = clauses.join('，');

  const failedAndUnknownUids = lines.filter(line => line.status === 'failed' || line.status === 'unknown').map(line => line.sessionUid);
  const unknownUids = lines.filter(line => line.status === 'unknown').map(line => line.sessionUid);
  const failureRetry: Pick<CommissionReceiptModel, 'retrySessionUids' | 'retryLabel' | 'retryHint'> = {
    retrySessionUids: failedAndUnknownUids,
    retryLabel: unknown > 0 ? '重试失败或未确认会话' : '重试失败会话',
    retryHint: failedAndUnknownUids.length > 0
      ? '重试只走重新投递（/ask），不会新建第二条需求记录；可能重复提醒已收到的会话。' : null,
  };

  if (failed > 0) {
    const kind = running + queued > 0 ? 'partial-failure' : 'failed';
    return {
      ...base,
      kind,
      tone: 'danger',
      title: `需求已保存，${failed} 个会话投递失败`,
      summary: `已创建成果需求《${name}》：${detail}。`,
      lines: [...lines],
      ...failureRetry,
    };
  }
  if (unknown > 0) {
    return {
      ...base,
      kind: 'unconfirmed',
      tone: 'warn',
      title: running + queued > 0 ? '需求已保存，部分投递结果未确认' : '需求已保存，投递结果未确认',
      summary: `已创建成果需求《${name}》：${detail}。`,
      lines: [...lines],
      retrySessionUids: unknownUids,
      retryLabel: '重新推送并获取回执',
      retryHint: '重试只走重新投递（/ask），不会新建第二条需求记录；可能重复提醒已收到的会话。',
    };
  }
  if (queued > 0) {
    return {
      ...base,
      kind: 'queued',
      tone: 'warn',
      title: `需求已保存，${queued} 个会话已入队，暂未确认开跑`,
      summary: `已创建成果需求《${name}》：${detail}。`,
      lines: [...lines],
      retrySessionUids: [],
      retryLabel: null,
      retryHint: null,
    };
  }
  if (running > 0 && running === lines.length) {
    return {
      ...base,
      kind: 'running',
      tone: 'ok',
      title: `需求已保存，${running} 个会话已确认开跑`,
      summary: `已创建成果需求《${name}》，所选会话均已确认开跑。`,
      lines: [...lines],
      retrySessionUids: [],
      retryLabel: null,
      retryHint: null,
    };
  }
  return {
    ...base,
    kind: 'unconfirmed',
    tone: 'warn',
    title: '需求已保存，投递结果未确认',
    summary: `已创建成果需求《${name}》，记录已保存，但无法确认投递结果。`,
    lines: [...lines],
    retrySessionUids: [],
    retryLabel: null,
    retryHint: null,
  };
}

/**
 * 创建成功后的统一回执：
 *  - 未选会话 → 仅保存、未投递；
 *  - 选了会话但旧服无 initialReceipt（或字段不合法）→ 未确认，逐会话标“未确认”，不假成功；
 *  - 有合法回执 → 按 perSession 逐项展示 running / queued_unconfirmed / failed（含失败原因原文）。
 */
export function describeInitialReceipt(
  item: N1OutcomeItem,
  targets: readonly string[],
  sessions: readonly N1SessionBinding[] = [],
): CommissionReceiptModel {
  const base = {
    projectId: typeof item.projectId === 'string' && item.projectId ? item.projectId : null,
    outcomeId: typeof item.id === 'string' && item.id ? item.id : null,
    outcomeName: item.name || item.id || '未命名成果',
  };
  const requested = unique(targets);
  if (requested.length === 0) {
    return {
      ...base,
      kind: 'not-delivered',
      tone: 'neutral',
      title: '已保存需求记录（未投递）',
      summary: `已创建成果需求《${base.outcomeName}》，未选择承接会话，本次仅保存记录，未投递。`,
      lines: [],
      retrySessionUids: [],
      retryLabel: null,
      retryHint: null,
    };
  }
  const receipt = initialReceiptOf(item);
  if (!receipt) {
    return {
      ...base,
      kind: 'unconfirmed',
      tone: 'warn',
      title: '需求已保存，投递结果未确认',
      summary: `已创建成果需求《${base.outcomeName}》，记录已保存；当前服务未返回投递回执，无法确认所选会话是否已收到，不能视为投递成功。`,
      lines: requested.map(uid => makeLine(uid, 'unknown', '当前服务未返回该会话的投递结果', sessions)),
      retrySessionUids: requested,
      retryLabel: '重新推送并获取回执',
      retryHint: '重试只走重新投递（/ask），不会新建第二条需求记录；可能重复提醒已收到的会话。',
    };
  }
  return summarizeLines(base, linesFromReceipt(receipt, requested, sessions));
}

/** 编辑已有需求只保存约定；绝不产生投递回执或新建记录。 */
export function describeEditReceipt(item: Pick<N1OutcomeItem, 'id' | 'name' | 'projectId'>): CommissionReceiptModel {
  const name = item.name || item.id || '未命名成果';
  return {
    kind: 'edit-saved',
    tone: 'neutral',
    projectId: item.projectId || null,
    outcomeId: item.id || null,
    outcomeName: name,
    title: '需求约定已保存',
    summary: `已更新成果需求《${name}》的名称、说明与负责会话；仅保存约定，不会重新投递，也不会新建需求记录。`,
    lines: [],
    retrySessionUids: [],
    retryLabel: null,
    retryHint: null,
  };
}

/**
 * /ask 重推后的合并回执：只替换本次重推会话的状态，其余会话保留上次结果；
 * 回执缺失/不合法时把本次重推会话标为未确认，不假成功。
 */
export function describeRetryReceipt(
  previous: CommissionReceiptModel,
  receipt: N1PushReceipt | null | undefined,
  retriedUids: readonly string[],
  sessions: readonly N1SessionBinding[] = [],
): CommissionReceiptModel {
  const retried = unique(retriedUids);
  const base = { projectId: previous.projectId, outcomeId: previous.outcomeId, outcomeName: previous.outcomeName };
  const fresh = isPushReceipt(receipt) ? receipt : null;
  const freshByUid = new Map<string, CommissionReceiptLine>();
  if (fresh) {
    for (const entry of fresh.perSession) {
      if (!PUSH_STATUS.has(entry.status)) continue;
      freshByUid.set(entry.sessionUid, makeLine(entry.sessionUid, entry.status as CommissionReceiptSessionStatus, entry.message, sessions));
    }
  }
  const merged: CommissionReceiptLine[] = [];
  const seen = new Set<string>();
  for (const line of previous.lines) {
    if (!retried.includes(line.sessionUid)) {
      merged.push(line);
      seen.add(line.sessionUid);
      continue;
    }
    merged.push(freshByUid.get(line.sessionUid) ?? makeLine(line.sessionUid, 'unknown',
      fresh ? '本次重试回执未包含该会话' : '服务未返回本次重试的回执', sessions));
    seen.add(line.sessionUid);
  }
  for (const uid of retried) {
    if (seen.has(uid)) continue;
    merged.push(freshByUid.get(uid) ?? makeLine(uid, 'unknown',
      fresh ? '本次重试回执未包含该会话' : '服务未返回本次重试的回执', sessions));
  }
  return summarizeLines(base, merged);
}

/**
 * 重推走 /ask 时的正文；服务端按 intent='redelivery' 走原需求重投提示并自带成果要求/编号，
 * 这里只写清“重新投递原需求、不是新增或追问”的意图（旧服务忽略 intent 时仍按旧行为兼容）。
 */
export function retryAskText(outcome: Pick<N1OutcomeItem, 'id' | 'name'>): string {
  const name = outcome.name || outcome.id || '成果需求';
  return `请查收并按要求完成成果需求《${name}》：本次只重新投递原需求，不新增或修改需求，请按原成果要求完成并交付。`;
}
