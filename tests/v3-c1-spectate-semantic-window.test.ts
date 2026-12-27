// 旁观首屏「语义内容单元」窗口的纯函数判据（不依赖 DOM）。
import { describe, expect, it } from 'vitest';
import {
  SPECTATE_INITIAL_SEMANTIC_UNITS,
  SPECTATE_REVEAL_STEP,
  countSpectateRevealedUnits,
  expandSpectateRevealStart,
  groupSemanticUnits,
  initialSpectateRevealStart,
  projectSpectateWindow,
} from '../src/client/spectate/reducer.ts';
import type { SpectateEntryLike } from '../src/client/spectate/types.ts';

let seq = 0;
function event(type: string, data: unknown): SpectateEntryLike {
  seq += 1;
  return { type: 'event', event: { type, seq, time: 1_000 + seq, data } };
}
function delta(text: string, attemptId = 'a1'): SpectateEntryLike {
  seq += 1;
  return {
    type: 'transient',
    event: {
      type: 'assistant/live-chunk',
      seq,
      time: 1_000 + seq,
      data: { attemptId, turn: 1, step: 1, chunk: { type: 'text-delta', index: 0, text } },
    },
  };
}
function user(text: string): SpectateEntryLike {
  return event('user/message', { id: `u-${seq}-${text}`, content: [{ type: 'text', text }], source: { kind: 'user' } });
}

describe('v3-c1 旁观首屏语义内容单元', () => {
  it('601 个 delta 分片组成的单条回复首屏完整显示，绝不切碎', () => {
    const parts = Array.from({ length: 601 }, (_, i) => `片${i}|`);
    const deltas = parts.map((text) => delta(text));
    const expected = parts.join('');

    expect(groupSemanticUnits(deltas)).toHaveLength(1);
    const only = projectSpectateWindow(deltas);
    expect(only.blocks).toHaveLength(1);
    const assistant = only.blocks[0];
    expect(assistant.kind).toBe('assistant');
    if (assistant.kind === 'assistant') {
      expect(assistant.text).toBe(expected);
      expect(assistant.text.length).toBe(expected.length);
      expect(assistant.text).not.toBe(expected.slice(-12));
    }
    // 前面压 20 条旧用户消息后，最后 12 个语义单元仍包含这条 601 分片的完整回复。
    const mixed = [...Array.from({ length: 20 }, (_, i) => user(`旧${i}`)), ...deltas];
    const windowed = projectSpectateWindow(mixed);
    const full = windowed.blocks.find((block) => block.kind === 'assistant');
    expect(full && full.kind === 'assistant' ? full.text : '').toBe(expected);
    expect(windowed.revealedUnitCount).toBe(SPECTATE_INITIAL_SEMANTIC_UNITS);
    expect(windowed.totalUnitCount).toBe(21);
  });

  it('首屏 12 语义单元计数准确：turn/end 等状态标签不占名额，默认只渲染最后 12 个', () => {
    const entries: SpectateEntryLike[] = [];
    for (let i = 0; i < 20; i += 1) {
      entries.push(event('turn/start', { turn: i + 1 }));
      entries.push(user(`用户${i}`));
      entries.push(
        event('assistant/message', {
          turn: i + 1,
          step: 1,
          message: { id: `m${i}`, content: [{ type: 'text', text: `回复${i}` }] },
        }),
      );
      entries.push(event('turn/end', { turn: i + 1, reason: { kind: 'completed' } }));
    }
    const units = groupSemanticUnits(entries);
    expect(units).toHaveLength(40); // 20 用户 + 20 助手；80 个 turn/end/start 结构事件不占名额
    expect(units.every((unit) => unit.kind === 'user' || unit.kind === 'assistant')).toBe(true);

    const start = initialSpectateRevealStart(entries);
    expect(start).toBe(units[units.length - 12].startIndex);
    const windowed = projectSpectateWindow(entries);
    expect(windowed.revealedStartIndex).toBe(start);
    expect(windowed.revealedUnitCount).toBe(12);
    expect(windowed.totalUnitCount).toBe(40);
    expect(windowed.blocks.some((block) => block.kind === 'user' && block.text === '用户14')).toBe(true);
    expect(windowed.blocks.some((block) => block.kind === 'user' && block.text === '用户13')).toBe(false);
    expect(windowed.blocks.some((block) => block.kind === 'assistant' && block.text === '回复19')).toBe(true);
    expect(countSpectateRevealedUnits(entries, start)).toBe(12);
  });

  it('语义单元归类：一次助手回复（思考+正文）1 个、工具调用+结果 1 个、独立错误 1 个', () => {
    const entries: SpectateEntryLike[] = [
      user('问一句'),
      event('assistant/message', {
        turn: 1,
        step: 1,
        message: { id: 'm1', content: [{ type: 'reasoning', text: '想一下' }, { type: 'text', text: '答一句' }] },
      }),
      event('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read_file', arguments: '{}' }),
      event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: '好' }] } }),
      event('error', { error: { message: '独立错误原文' } }),
      event('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ];
    const units = groupSemanticUnits(entries);
    expect(units.map((unit) => unit.kind)).toEqual(['user', 'assistant', 'tool', 'error']);
    expect(units).toHaveLength(4);
    const projected = projectSpectateWindow(entries);
    expect(projected.revealedUnitCount).toBe(4);
    expect(projected.blocks.some((block) => block.kind === 'assistant' && block.text === '答一句')).toBe(true);
    expect(projected.blocks.some((block) => block.kind === 'reasoning' && block.text === '想一下')).toBe(true);
  });

  it('工具调用与结果按 callId 跨页合并为 1 个单元（中间夹着别的单元也不拆）', () => {
    const entries: SpectateEntryLike[] = [
      event('tool/call', { turn: 1, step: 1, callId: 'cc', name: 'grep', arguments: '{"q":"x"}' }),
    ];
    for (let i = 0; i < 13; i += 1) entries.push(user(`填${i}`));
    entries.push(event('tool/result', { turn: 1, step: 1, message: { toolCallId: 'cc', content: [{ type: 'text', text: '结果' }] } }));
    const units = groupSemanticUnits(entries);
    const tools = units.filter((unit) => unit.kind === 'tool');
    expect(tools).toHaveLength(1);
    expect(tools[0].startIndex).toBe(0);
    expect(tools[0].endIndex).toBe(entries.length);
    expect(units).toHaveLength(14);
  });

  it('本地展开按 10 个语义单元一批，展开完才回到 0', () => {
    const entries = Array.from({ length: 30 }, (_, i) => user(`第${i}条`));
    const start = initialSpectateRevealStart(entries);
    expect(projectSpectateWindow(entries, start).revealedUnitCount).toBe(12);
    const next = expandSpectateRevealStart(entries, start, SPECTATE_REVEAL_STEP);
    expect(countSpectateRevealedUnits(entries, next)).toBe(22);
    const next2 = expandSpectateRevealStart(entries, next, SPECTATE_REVEAL_STEP);
    expect(next2).toBe(0);
    expect(expandSpectateRevealStart(entries, 0)).toBe(0);
  });
});
