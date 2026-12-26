// 旁观窗纯逻辑单测：不依赖 DOM。
import { describe, expect, it } from 'vitest';
import {
  MAX_SPECTATE_BLOCKS,
  projectEntries,
  redactSpectateText,
  SPECTATE_TRUNCATED_NOTICE_TEXT,
  truncateSpectateSummary,
} from '../src/client/spectate/reducer.ts';
import type { SpectateEntryLike } from '../src/client/spectate/types.ts';

let seq = 0;

function event(type: string, data: unknown, at?: number): SpectateEntryLike {
  seq += 1;
  return { type: 'event', event: { type, seq, time: at ?? 1_000 + seq, data } };
}

function transient(chunk: Record<string, unknown>, attemptId = 'attempt-1', turn = 1, step = 1): SpectateEntryLike {
  seq += 1;
  return {
    type: 'transient',
    event: {
      type: 'assistant/live-chunk',
      seq,
      time: 1_000 + seq,
      data: { attemptId, turn, step, chunk },
    },
  };
}

describe('projectEntries 流式投影', () => {
  it('连续 text-delta 合并为一个 streaming assistant 块，正式 assistant/message 到达后不重复', () => {
    const deltas = [
      transient({ type: 'text-delta', index: 0, text: '你' }),
      transient({ type: 'text-delta', index: 0, text: '好' }),
      transient({ type: 'text-delta', index: 0, text: '吗' }),
    ];
    const streaming = projectEntries(deltas);
    expect(streaming.blocks).toHaveLength(1);
    expect(streaming.blocks[0]).toMatchObject({ kind: 'assistant', text: '你好吗', streaming: true });
    expect(streaming.status.phase).toBe('running');
    expect(streaming.status.label).toBe('正在生成');

    const settled = projectEntries([
      ...deltas,
      event('assistant/message', {
        turn: 1,
        step: 1,
        message: { id: 'm1', content: [{ type: 'text', text: '你好吗！' }] },
      }),
    ]);
    const assistants = settled.blocks.filter((block) => block.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({ kind: 'assistant', text: '你好吗！', streaming: false });
    expect(settled.blocks.some((block) => block.streaming === true)).toBe(false);
  });

  it('reasoning-delta 归入 reasoning 块；tool/call 与 tool/result 配对为 running → ok / error', () => {
    const reasoning = projectEntries([
      transient({ type: 'reasoning-delta', index: 0, text: '先想' }),
      transient({ type: 'reasoning-delta', index: 0, text: '一下' }),
    ]);
    expect(reasoning.blocks).toHaveLength(1);
    expect(reasoning.blocks[0]).toMatchObject({ kind: 'reasoning', text: '先想一下', streaming: true });

    const call = event('tool/call', {
      turn: 1,
      step: 1,
      callId: 'call-1',
      name: 'read_file',
      arguments: '{"path":"a.txt"}',
    });
    const running = projectEntries([call]);
    const toolRunning = running.blocks.find((block) => block.kind === 'tool');
    expect(toolRunning).toMatchObject({ kind: 'tool', callId: 'call-1', name: 'read_file', status: 'running' });
    expect(running.status.phase).toBe('tool');
    expect(running.status.activeToolName).toBe('read_file');
    expect(running.status.label).toContain('正在调用工具');

    const okResult = event('tool/result', {
      turn: 1,
      step: 1,
      message: { toolCallId: 'call-1', isError: false, content: [{ type: 'text', text: '文件内容' }] },
    });
    const ok = projectEntries([call, okResult]);
    expect(ok.blocks.find((block) => block.kind === 'tool')).toMatchObject({
      status: 'ok',
      resultSummary: '文件内容',
    });
    expect(ok.status.phase).toBe('idle');

    const errResult = event('tool/result', {
      turn: 1,
      step: 1,
      message: { toolCallId: 'call-1', isError: true, content: [{ type: 'text', text: '没有这个文件' }] },
      error: { name: 'ToolError', code: 'ENOENT' },
    });
    const failed = projectEntries([call, errResult]);
    expect(failed.blocks.find((block) => block.kind === 'tool')).toMatchObject({
      status: 'error',
      resultSummary: '没有这个文件',
    });
  });

  it('status.phase 覆盖 running / tool / idle / error 与 unknown', () => {
    expect(projectEntries([]).status).toMatchObject({ phase: 'unknown', label: '暂无动态' });
    expect(projectEntries([event('turn/start', { turn: 2 })]).status).toMatchObject({
      phase: 'running',
      turn: 2,
    });
    expect(
      projectEntries([event('turn/start', { turn: 1 }), event('turn/end', { turn: 1, reason: { kind: 'completed' } })]).status,
    ).toMatchObject({ phase: 'idle', label: '本轮已完成' });
    expect(
      projectEntries([
        event('turn/start', { turn: 1 }),
        event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: '模型出错' } } }),
      ]).status,
    ).toMatchObject({ phase: 'error' });
  });

  it('user/message 区分人发消息与上下文注入', () => {
    const human = event('user/message', {
      id: 'u1',
      content: [{ type: 'text', text: '请继续' }],
      source: { kind: 'user' },
    });
    const injected = event('user/message', {
      id: 'u2',
      content: [{ type: 'text', text: '系统补充的一段很长的上下文' }],
      source: { kind: 'agent.inject' },
    });
    const projection = projectEntries([human, injected]);
    expect(projection.blocks[0]).toMatchObject({ kind: 'user', text: '请继续' });
    expect(projection.blocks[0].isContextNote).toBeUndefined();
    expect(projection.blocks[1]).toMatchObject({ kind: 'user', isContextNote: true });
  });
});

describe('redactSpectateText 脱敏', () => {
  it('遮蔽 Bearer、sk- 与 JSON 密码值，原文不出现在输出里', () => {
    const bearer = redactSpectateText('Authorization: Bearer abcdefghijk');
    expect(bearer).not.toContain('abcdefghijk');
    expect(bearer).toContain('已脱敏');

    const sk = redactSpectateText('key sk-1234567890abcdef end');
    expect(sk).not.toContain('1234567890abcdef');
    expect(sk).toContain('已脱敏');

    const json = redactSpectateText('{"password":"mypw","api_key":"api_value_123"}');
    expect(json).toContain('"password":"〔已脱敏〕"');
    expect(json.indexOf('mypw')).toBe(-1);
    expect(json.indexOf('api_value_123')).toBe(-1);

    const hex = redactSpectateText('id=0123456789abcdef0123456789abcdef');
    expect(hex).not.toContain('0123456789abcdef0123456789abcdef');
  });

  it('超长 argsSummary ≤160 字、resultSummary ≤300 字，且先脱敏再截断', () => {
    const hugeArgs = JSON.stringify({ note: 'a'.repeat(500), token: 'verysecretvalue123' });
    const call = event('tool/call', { turn: 1, step: 1, callId: 'c2', name: 'x', arguments: hugeArgs });
    const toolBlock = projectEntries([call]).blocks.find((block) => block.kind === 'tool');
    if (!toolBlock || toolBlock.kind !== 'tool') throw new Error('missing tool block');
    expect(toolBlock.argsSummary.length).toBeLessThanOrEqual(160);
    expect(toolBlock.argsSummary).not.toContain('verysecretvalue123');

    const longResult = event('tool/result', {
      turn: 1,
      step: 1,
      message: { toolCallId: 'c2', content: [{ type: 'text', text: 'r'.repeat(600) }] },
    });
    const withResult = projectEntries([call, longResult]).blocks.find((block) => block.kind === 'tool');
    if (!withResult || withResult.kind !== 'tool') throw new Error('missing tool block');
    expect(withResult.resultSummary?.length ?? 0).toBeLessThanOrEqual(300);
  });

  it('truncateSpectateSummary 保留普通文本原样、超长加省略号', () => {
    expect(truncateSpectateSummary('  a   b  ', 10)).toBe('a b');
    expect(truncateSpectateSummary('abcdef', 4)).toBe('abc…');
  });
});

describe('projectEntries 截断上限', () => {
  it('600 条以上 entries 只取尾部、blocks 不超过 201 且头部有提示 notice', () => {
    const entries: SpectateEntryLike[] = [];
    for (let i = 0; i < 700; i += 1) {
      entries.push(
        event('user/message', {
          id: `u${i}`,
          content: [{ type: 'text', text: `第 ${i} 条` }],
          source: { kind: 'user' },
        }),
      );
    }
    const projection = projectEntries(entries);
    expect(projection.blocks.length).toBeLessThanOrEqual(MAX_SPECTATE_BLOCKS + 1);
    expect(projection.blocks[0]).toMatchObject({
      kind: 'notice',
      id: 'spectate-truncated-notice',
      text: SPECTATE_TRUNCATED_NOTICE_TEXT,
    });
    expect(projection.blocks[projection.blocks.length - 1]).toMatchObject({ kind: 'user', text: '第 699 条' });
    expect(projection.blocks.some((block) => block.kind === 'user' && block.text === '第 0 条')).toBe(false);
  });

  it('恰好 600 条不触发 entry 截断提示，block 数量不超上限', () => {
    const entries = Array.from({ length: 150 }, (_, i) =>
      event('user/message', { id: `x${i}`, content: [{ type: 'text', text: `t${i}` }], source: { kind: 'user' } }),
    );
    for (let i = 0; i < 450; i += 1) entries.push(event('step/start', { turn: 1, step: i }));
    const projection = projectEntries(entries);
    expect(projection.blocks.length).toBe(150);
    expect(projection.blocks[0].kind).toBe('user');
    expect(projection.blocks.some((block) => block.id === 'spectate-truncated-notice')).toBe(false);
  });
});
