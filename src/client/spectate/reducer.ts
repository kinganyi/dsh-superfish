/**
 * 「旁观」窗纯函数投影：entries → SpectateBlock[] + SpectateStatus。
 * 展示原文保真：正文/工具参数/错误详情一律原样呈现，不做任何替换。零 React/DOM 依赖。
 */
import type {
  SpectateBlock,
  SpectateEntryLike,
  SpectateEventLike,
  SpectatePhase,
  SpectateProjection,
  SpectateStatus,
} from './types.ts';

export const MAX_SPECTATE_BLOCKS = 200;
export const SPECTATE_TRUNCATED_NOTICE_ID = 'spectate-truncated-notice';
export const SPECTATE_TRUNCATED_NOTICE_TEXT = '仅显示最近片段，查看完整对话请点击右上角打开会话';

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** 独立 error 事件：取 error.message ?? error ?? message ?? reason 的完整原文（对象无 message 时 JSON 美化，不截断）。 */
function errorEventDetail(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  const data = record(payload);
  const errorValue = data.error;
  if (typeof errorValue === 'string' && errorValue.length > 0) return errorValue;
  if (errorValue && typeof errorValue === 'object') {
    const errorObject = record(errorValue);
    if (typeof errorObject.message === 'string' && errorObject.message.length > 0) return errorObject.message;
    try {
      const text = JSON.stringify(errorValue, null, 2);
      if (typeof text === 'string' && text.length > 0 && text !== '{}') return text;
    } catch {
      // fall through to message / reason
    }
  }
  for (const candidate of [data.message, data.reason]) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
    if (candidate && typeof candidate === 'object') {
      const object = record(candidate);
      if (typeof object.message === 'string' && object.message.length > 0) return object.message;
    }
  }
  return '';
}

function jsonText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try {
    const text = JSON.stringify(value, null, 2);
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

/** 从 ContentBlock[] 提取可显示正文：text 块拼接，图片/文件以占位符示意。 */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
      continue;
    }
    const block = record(item);
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'image') parts.push('〔图片〕');
    else if (block.type === 'file') parts.push('〔文件〕');
  }
  return parts.join('\n');
}

/** 从 ContentBlock[] 提取 reasoning/thinking 文本。 */
function contentReasoning(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    const block = record(item);
    if (block.type === 'reasoning' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

type StreamingSpectateBlock = Extract<SpectateBlock, { kind: 'assistant' }> | Extract<SpectateBlock, { kind: 'reasoning' }>;

function isStreamingBlock(block: SpectateBlock): block is StreamingSpectateBlock {
  return (block.kind === 'assistant' || block.kind === 'reasoning') && block.streaming === true;
}

/** 尾裁永不裁：仍 streaming 的草稿、已收口但来自流式草稿的正文块、告警错误提示块。 */
function isTrimProtectedBlock(block: SpectateBlock): boolean {
  if (block.kind === 'assistant' || block.kind === 'reasoning') {
    return block.streaming === true || block.fromDraft === true;
  }
  return block.kind === 'notice' && block.tone === 'warn';
}

/** 终态来到时把仍带 streaming 的草稿块收口为普通正文（文本原样保留，不丢）。 */
function settleStreamingBlocks(blocks: SpectateBlock[]): void {
  for (const block of blocks) {
    if (isStreamingBlock(block)) block.streaming = false;
  }
}

/** 工具调用一经正式出现（或回合/步骤收尾）就清掉「正在准备工具调用…」临时提示。 */
function clearToolPrepNotices(blocks: SpectateBlock[]): void {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block.kind === 'notice' && block.id.startsWith('toolprep-')) blocks.splice(i, 1);
  }
}

type StreamAcc = {
  assistant?: Extract<SpectateBlock, { kind: 'assistant' }>;
  reasoning?: Extract<SpectateBlock, { kind: 'reasoning' }>;
  toolPrep?: Extract<SpectateBlock, { kind: 'notice' }>;
  toolName?: string;
};

function digestStreamChunk(
  acc: StreamAcc,
  chunk: Record<string, unknown>,
  ev: SpectateEventLike,
  turn: number | undefined,
  step: number | undefined,
  blocks: SpectateBlock[],
): void {
  const type = str(chunk.type);
  if (type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
    if (!acc.assistant) {
      acc.assistant = {
        kind: 'assistant',
        id: `stream-${ev.seq ?? 'n'}-assistant`,
        text: '',
        streaming: true,
        fromDraft: true,
        time: ev.time,
        turn,
        step,
      };
      blocks.push(acc.assistant);
    }
    acc.assistant.text += chunk.text;
    return;
  }
  if (type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
    if (!acc.reasoning) {
      acc.reasoning = {
        kind: 'reasoning',
        id: `stream-${ev.seq ?? 'n'}-reasoning`,
        text: '',
        streaming: true,
        fromDraft: true,
        turn,
        step,
      };
      blocks.push(acc.reasoning);
    }
    acc.reasoning.text += chunk.text;
    return;
  }
  if (type === 'tool-call-delta') {
    const name = str(chunk.name);
    if (name) acc.toolName = name;
    if (!acc.toolPrep) {
      acc.toolPrep = { kind: 'notice', id: `toolprep-${ev.seq ?? 'n'}`, text: '', tone: 'info' };
      blocks.push(acc.toolPrep);
    }
    acc.toolPrep.text = acc.toolName ? `正在准备工具调用…（${acc.toolName}）` : '正在准备工具调用…';
  }
}

/**
 * 把 eventSource 的 entries 投影为渲染块与状态。
 * 不预裁 entries：流式草稿要从第一条 chunk 起完整合并（无论多少个 chunk 不丢开头）；
 * 仅在输出超过 MAX_SPECTATE_BLOCKS 块时保留尾部并加一条提示块。
 */
export function projectEntries(entries: readonly SpectateEntryLike[]): SpectateProjection {
  const slice = entries;
  const blocks: SpectateBlock[] = [];
  const streams = new Map<string, StreamAcc>();
  const completedSteps = new Set<string>();
  let turn: number | undefined;
  let lastEventTime: number | undefined;
  let openTurn = false;
  let openStep = false;
  let sawAny = false;
  let sawTurnEnd = false;
  let lastTurnEndKind: string | undefined;

  for (let index = 0; index < slice.length; index += 1) {
    const entry = slice[index];
    const ev: SpectateEventLike | undefined = entry?.event;
    if (!ev || typeof ev !== 'object') continue;
    sawAny = true;
    if (typeof ev.time === 'number') lastEventTime = ev.time;
    const data = record(ev.data);
    const dataTurn = num(data.turn);
    if (dataTurn !== undefined) turn = dataTurn;
    const type = str(ev.type);

    if (entry.type === 'transient') {
      const stepNo = num(data.step);
      // 已完成（assistant/message 已落盘）的步骤之后迟到的分片一律丢弃，绝不重复正文。
      if (dataTurn !== undefined && stepNo !== undefined && completedSteps.has(`${dataTurn}:${stepNo}`)) continue;
      const key = str(data.attemptId) || `seq-${String(ev.seq ?? index)}`;
      let acc = streams.get(key);
      if (!acc) {
        acc = {};
        streams.set(key, acc);
      }
      digestStreamChunk(acc, record(data.chunk), ev, dataTurn, stepNo, blocks);
      continue;
    }

    switch (type) {
      case 'turn/start':
        openTurn = true;
        openStep = false;
        lastTurnEndKind = undefined;
        clearToolPrepNotices(blocks);
        break;
      case 'turn/end': {
        openTurn = false;
        openStep = false;
        sawTurnEnd = true;
        settleStreamingBlocks(blocks);
        clearToolPrepNotices(blocks);
        streams.clear();
        const reason = record(data.reason);
        lastTurnEndKind = str(reason.kind) || (typeof data.reason === 'string' ? data.reason : 'completed');
        const isError = lastTurnEndKind === 'error';
        const noticeId = `turn-end-${String(ev.seq ?? index)}`;
        if (lastTurnEndKind === 'aborted') {
          blocks.push({ kind: 'notice', id: noticeId, text: '本轮已中止', tone: 'info' });
        } else if (isError) {
          const detail = str(record(reason.error).message);
          blocks.push({
            kind: 'notice',
            id: noticeId,
            text: detail ? `本轮出错：${detail}` : '本轮出错',
            tone: 'warn',
          });
        } else {
          blocks.push({ kind: 'notice', id: noticeId, text: '本轮已结束', tone: 'info' });
        }
        break;
      }
      case 'step/start':
        openStep = true;
        break;
      case 'step/end':
        openStep = false;
        clearToolPrepNotices(blocks);
        break;
      case 'user/message': {
        const text = contentText(data.content);
        if (text.length === 0) break;
        const source = record(data.source);
        const sourceKind = str(source.kind);
        const isContextNote = sourceKind.length > 0 && sourceKind !== 'user';
        blocks.push({
          kind: 'user',
          id: str(data.id) ? `user-${str(data.id)}` : `user-${String(ev.seq ?? index)}`,
          text,
          time: ev.time,
          ...(isContextNote ? { isContextNote: true } : {}),
        });
        break;
      }
      case 'assistant/message': {
        const message = record(data.message);
        const text = contentText(message.content);
        const reasoning = contentReasoning(message.content);
        clearToolPrepNotices(blocks);
        if (dataTurn !== undefined && num(data.step) !== undefined) {
          completedSteps.add(`${dataTurn}:${num(data.step)}`);
        }
        // 若同 turn/step 的流式草稿还留在 entries（例如测试手工喂了重复序列），
        // 用正式消息替换它，绝不并列显示两条。
        for (let k = blocks.length - 1; k >= 0; k -= 1) {
          const block = blocks[k];
          if (block.kind !== 'assistant' && block.kind !== 'reasoning') continue;
          if (!block.streaming) continue;
          const sameTurn = dataTurn !== undefined && block.turn === dataTurn && block.step === num(data.step);
          const isPrefix = block.kind === 'assistant' && block.text.length > 0 && text.startsWith(block.text);
          if (sameTurn || isPrefix) blocks.splice(k, 1);
        }
        if (reasoning.length > 0) {
          blocks.push({
            kind: 'reasoning',
            id: `reasoning-${String(ev.seq ?? index)}`,
            text: reasoning,
            streaming: false,
            turn: dataTurn,
            step: num(data.step),
          });
        }
        if (text.length > 0) {
          blocks.push({
            kind: 'assistant',
            id: `assistant-${String(ev.seq ?? index)}`,
            text,
            streaming: false,
            time: ev.time,
            turn: dataTurn,
            step: num(data.step),
          });
        }
        break;
      }
      case 'assistant/attempt':
        settleStreamingBlocks(blocks);
        blocks.push({
          kind: 'notice',
          id: `attempt-${String(ev.seq ?? index)}`,
          text: '有一条生成尝试未产出回复',
          tone: 'warn',
        });
        break;
      case 'tool/call': {
        clearToolPrepNotices(blocks);
        const callId = str(data.callId) || `call-${String(ev.seq ?? index)}`;
        const rawArgs = jsonText(data.arguments);
        blocks.push({
          kind: 'tool',
          id: `tool-${callId}`,
          callId,
          name: str(data.name) || '未知工具',
          argsSummary: rawArgs,
          status: 'running',
          time: ev.time,
        });
        break;
      }
      case 'tool/result': {
        const message = record(data.message);
        const callId = str(message.toolCallId) || str(data.callId);
        const isError = message.isError === true || data.error !== undefined;
        const summary = contentText(message.content);
        let found = false;
        for (let k = blocks.length - 1; k >= 0; k -= 1) {
          const block = blocks[k];
          if (block.kind === 'tool' && block.callId === callId) {
            block.status = isError ? 'error' : 'ok';
            block.resultSummary = summary;
            found = true;
            break;
          }
        }
        if (!found) {
          blocks.push({
            kind: 'tool',
            id: `tool-result-${String(ev.seq ?? index)}`,
            callId,
            name: '工具',
            argsSummary: '',
            status: isError ? 'error' : 'ok',
            resultSummary: summary,
            time: ev.time,
          });
        }
        break;
      }
      case 'error':
      case 'turn/error':
      case 'aborted':
      case 'abort':
      case 'turn/aborted': {
        settleStreamingBlocks(blocks);
        clearToolPrepNotices(blocks);
        openTurn = false;
        openStep = false;
        sawTurnEnd = true;
        const terminalIsError = type === 'error' || type === 'turn/error';
        lastTurnEndKind = terminalIsError ? 'error' : 'aborted';
        const terminalDetail = terminalIsError ? errorEventDetail(ev.data) : '';
        blocks.push({
          kind: 'notice',
          id: `terminal-${String(ev.seq ?? index)}`,
          text: terminalIsError
            ? (terminalDetail.length > 0 ? `本轮出错：${terminalDetail}` : '本轮出错')
            : '本轮已中止',
          tone: terminalIsError ? 'warn' : 'info',
        });
        break;
      }
      default:
        break;
    }
  }

  let out = blocks;
  let cut = false;
  if (out.length > MAX_SPECTATE_BLOCKS) {
    // 保护所有活动 streaming 草稿：只裁最旧的已完成块，绝不按位置把还在写的草稿切掉。
    const protectedBlocks = out.filter(isTrimProtectedBlock);
    const completedBlocks = out.filter((block) => !isTrimProtectedBlock(block));
    const room = Math.max(0, MAX_SPECTATE_BLOCKS - protectedBlocks.length);
    const keptCompleted = room > 0 ? completedBlocks.slice(completedBlocks.length - room) : [];
    const kept = new Set(keptCompleted);
    out = out.filter((block) => isTrimProtectedBlock(block) || kept.has(block));
    cut = true;
  }
  if (cut && out[0]?.id !== SPECTATE_TRUNCATED_NOTICE_ID) {
    out = [
      {
        kind: 'notice',
        id: SPECTATE_TRUNCATED_NOTICE_ID,
        text: SPECTATE_TRUNCATED_NOTICE_TEXT,
        tone: 'info',
      },
      ...out,
    ];
  }

  let phase: SpectatePhase = 'unknown';
  let label = '暂无动态';
  let activeToolName: string | undefined;
  if (sawAny) {
    const runningTool = [...out].reverse().find(
      (block): block is Extract<SpectateBlock, { kind: 'tool' }> => block.kind === 'tool' && block.status === 'running',
    );
    const prep = [...out].reverse().find(
      (block): block is Extract<SpectateBlock, { kind: 'notice' }> => block.kind === 'notice' && block.id.startsWith('toolprep-'),
    );
    const streaming = out.some((block) => isStreamingBlock(block));
    if (runningTool) {
      phase = 'tool';
      activeToolName = runningTool.name;
      label = `正在调用工具 · ${runningTool.name}`;
    } else if (prep) {
      phase = 'tool';
      const match = /（(.+)）/.exec(prep.text);
      activeToolName = match?.[1];
      label = activeToolName ? `正在准备工具调用 · ${activeToolName}` : '正在准备工具调用';
    } else if (streaming) {
      phase = 'running';
      label = '正在生成';
    } else if (lastTurnEndKind === 'error') {
      phase = 'error';
      label = '本轮出错';
    } else if (openTurn || openStep) {
      phase = 'running';
      label = '正在生成';
    } else if (sawTurnEnd) {
      phase = 'idle';
      label = lastTurnEndKind === 'aborted' ? '本轮已中止' : '本轮已完成';
    } else {
      phase = 'idle';
      label = '空闲';
    }
  }

  const status: SpectateStatus = {
    phase,
    label,
    ...(activeToolName === undefined ? {} : { activeToolName }),
    ...(turn === undefined ? {} : { turn }),
    ...(lastEventTime === undefined ? {} : { lastEventTime }),
  };
  return { blocks: out, status };
}

/* --------------------------------------------------------------------------
 * 语义内容单元（首屏最后 12 条完整内容 + 上滚再展开更早）
 *
 * 绝不能裸切投影数组或 entries 的最后 12 个元素：一条回复可能是 601 个
 * same-attempt delta 分片，裸切只剩 12 个字。这里从尾部按「语义内容单元」
 * 归组——1 条用户消息 / 同 attempt 的一次完整助手回复（全部流式思考+正文
 * delta 合并为一个单元）/ 一次工具调用与对应结果（按 callId 跨页配对）/
 * 一条独立错误各算 1 个单元；分页提示与系统状态标签（turn/end 完成的
 * 「本轮已结束」等）不占 12 条名额。
 * -------------------------------------------------------------------------- */

/** 首屏默认展开的语义内容单元数。 */
export const SPECTATE_INITIAL_SEMANTIC_UNITS = 12;
/** 每次上滚本地再展开的语义内容单元数。 */
export const SPECTATE_REVEAL_STEP = 10;

export interface SpectateSemanticUnit {
  readonly kind: 'user' | 'assistant' | 'tool' | 'error' | 'attempt';
  /** 该单元覆盖的 entry 起点（含）。 */
  readonly startIndex: number;
  /** 该单元覆盖的 entry 终点（不含）。 */
  readonly endIndex: number;
}

/**
 * 从 entries 按语义边界归组。纯函数、无副作用。
 * - transient delta 按 attemptId 合并（缺 attemptId 时退化为 seq 键），turn/step 同键的
 *   assistant/message 也并入同一单元（流式草稿与正式消息是同一回复）。
 * - tool/call 与 tool/result 按 callId 合并（跨分页相遇也能配成 1 个单元）。
 * - error / turn/error / aborted 系列与 assistant/attempt 各算 1 个单元。
 */
export function groupSemanticUnits(entries: readonly SpectateEntryLike[]): SpectateSemanticUnit[] {
  type MutableUnit = { kind: SpectateSemanticUnit['kind']; startIndex: number; endIndex: number };
  const units: MutableUnit[] = [];
  const byAttempt = new Map<string, MutableUnit>();
  const byTurnStep = new Map<string, MutableUnit>();
  const byCallId = new Map<string, MutableUnit>();

  const grow = (unit: MutableUnit, index: number): void => {
    if (index < unit.startIndex) unit.startIndex = index;
    if (index + 1 > unit.endIndex) unit.endIndex = index + 1;
  };

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const ev = entry?.event;
    if (!ev || typeof ev !== 'object') continue;
    const type = str(ev.type);
    const data = record(ev.data);

    if (entry.type === 'transient') {
      const attemptId = str(data.attemptId) || `seq-${String(ev.seq ?? index)}`;
      let unit = byAttempt.get(attemptId);
      if (!unit) {
        unit = { kind: 'assistant', startIndex: index, endIndex: index + 1 };
        units.push(unit);
        byAttempt.set(attemptId, unit);
      } else grow(unit, index);
      const turn = num(data.turn);
      const step = num(data.step);
      if (turn !== undefined && step !== undefined) byTurnStep.set(`${turn}:${step}`, unit);
      continue;
    }

    switch (type) {
      case 'user/message':
        units.push({ kind: 'user', startIndex: index, endIndex: index + 1 });
        break;
      case 'assistant/message': {
        const turn = num(data.turn);
        const step = num(data.step);
        const key = turn !== undefined && step !== undefined ? `${turn}:${step}` : '';
        let unit = key ? byTurnStep.get(key) : undefined;
        if (!unit) {
          unit = { kind: 'assistant', startIndex: index, endIndex: index + 1 };
          units.push(unit);
        } else grow(unit, index);
        if (key) byTurnStep.delete(key);
        break;
      }
      case 'tool/call':
      case 'tool/result': {
        const message = record(data.message);
        const callId =
          type === 'tool/call'
            ? str(data.callId) || `call-${String(ev.seq ?? index)}`
            : str(message.toolCallId) || str(data.callId) || `call-${String(ev.seq ?? index)}`;
        let unit = byCallId.get(callId);
        if (!unit) {
          unit = { kind: 'tool', startIndex: index, endIndex: index + 1 };
          units.push(unit);
          byCallId.set(callId, unit);
        } else grow(unit, index);
        break;
      }
      case 'error':
      case 'turn/error':
      case 'aborted':
      case 'abort':
      case 'turn/aborted':
        units.push({ kind: 'error', startIndex: index, endIndex: index + 1 });
        break;
      case 'assistant/attempt':
        units.push({ kind: 'attempt', startIndex: index, endIndex: index + 1 });
        break;
      default:
        // turn/start、turn/end、step/start、step/end 等是结构/状态标签，不占 12 条名额。
        break;
    }
  }

  return units.sort((left, right) => left.startIndex - right.startIndex);
}

/** 首屏默认向用户展开的起点：最后 12 个语义单元的起始 entry 序号（不足 12 条时为 0）。 */
export function initialSpectateRevealStart(
  entries: readonly SpectateEntryLike[],
  limit: number = SPECTATE_INITIAL_SEMANTIC_UNITS,
): number {
  const units = groupSemanticUnits(entries);
  if (units.length <= limit) return 0;
  return units[units.length - limit].startIndex;
}

/** 已展开的语义单元数（从 revealStart 到末尾覆盖了几个单元）。 */
export function countSpectateRevealedUnits(entries: readonly SpectateEntryLike[], revealStart: number): number {
  return groupSemanticUnits(entries).filter((unit) => unit.endIndex > revealStart).length;
}

/**
 * 本地再展开下一批（默认 10 个语义单元）后的新起点。
 * 返回 currentStart 表示已到顶（没有更多本地驻留）。
 */
export function expandSpectateRevealStart(
  entries: readonly SpectateEntryLike[],
  currentStart: number,
  step: number = SPECTATE_REVEAL_STEP,
): number {
  if (currentStart <= 0) return 0;
  const units = groupSemanticUnits(entries);
  const before = units.filter((unit) => unit.startIndex < currentStart);
  if (before.length === 0) return 0;
  return before[Math.max(0, before.length - step)].startIndex;
}

/** 首屏窗口投影：只投影已展开的完整语义单元范围，其余驻留内存、不渲染。 */
export interface SpectateWindowProjection extends SpectateProjection {
  readonly revealedStartIndex: number;
  readonly revealedUnitCount: number;
  readonly totalUnitCount: number;
}

export function projectSpectateWindow(
  entries: readonly SpectateEntryLike[],
  revealedStartIndex?: number,
): SpectateWindowProjection {
  const units = groupSemanticUnits(entries);
  let start =
    revealedStartIndex === undefined ? initialSpectateRevealStart(entries) : Math.max(0, Math.floor(revealedStartIndex));
  if (start > entries.length) start = entries.length;
  // 调用方给的起点若落在某个语义单元内部，回退到这个单元的起点：绝不切半个单元。
  const covering = units.find((unit) => unit.startIndex <= start && start < unit.endIndex);
  if (covering !== undefined && covering.startIndex < start) start = covering.startIndex;
  if (start < 0) start = 0;
  const projection = projectEntries(entries.slice(start));
  return {
    ...projection,
    revealedStartIndex: start,
    revealedUnitCount: units.filter((unit) => unit.endIndex > start).length,
    totalUnitCount: units.length,
  };
}
