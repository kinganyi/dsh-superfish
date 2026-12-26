// 旁观窗纯逻辑单测：不依赖 DOM。
import { describe, expect, it } from 'vitest';
import {
  MAX_SPECTATE_BLOCKS,
  projectEntries,
  SPECTATE_TRUNCATED_NOTICE_TEXT,
} from '../src/client/spectate/reducer.ts';
import type { SpectateBlock, SpectateEntryLike } from '../src/client/spectate/types.ts';

const isStreamingBlock = (block: SpectateBlock): boolean =>
  (block.kind === 'assistant' || block.kind === 'reasoning') && block.streaming;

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
    expect(settled.blocks.some(isStreamingBlock)).toBe(false);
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
    expect(projection.blocks[0]).not.toHaveProperty('isContextNote');
    expect(projection.blocks[1]).toMatchObject({ kind: 'user', isContextNote: true });
  });

  it('O4 同 turn/step 的 assistant/message 之后迟到的 transient 分片被过滤，不重复正文', () => {
    const message = event('assistant/message', {
      turn: 1,
      step: 1,
      message: { id: 'm-late', content: [{ type: 'text', text: '正式正文' }] },
    });
    const projection = projectEntries([message, transient({ type: 'text-delta', index: 0, text: '迟到的分片' }, 'late-attempt')]);
    const assistants = projection.blocks.filter((block) => block.kind === 'assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({ kind: 'assistant', text: '正式正文', streaming: false });
    expect(JSON.stringify(projection.blocks)).not.toContain('迟到的分片');

    const afterEnd = projectEntries([
      event('turn/start', { turn: 1 }),
      message,
      event('turn/end', { turn: 1, reason: { kind: 'completed' } }),
      transient({ type: 'text-delta', index: 0, text: '收尾后的迟到分片' }, 'late-attempt-2'),
    ]);
    expect(afterEnd.blocks.filter((block) => block.kind === 'assistant')).toHaveLength(1);
    expect(JSON.stringify(afterEnd.blocks)).not.toContain('收尾后的迟到分片');
  });

  it('Y3 tool-call-delta 的「正在准备」提示在正式 tool/call 或回合结束时清除', () => {
    const prep = transient(
      { type: 'tool-call-delta', index: 0, id: 'call-y3', name: 'read_file', argumentsDelta: '{"path":"a"}' },
      'prep-attempt',
    );
    const whilePrep = projectEntries([prep]);
    expect(whilePrep.status.phase).toBe('tool');
    expect(JSON.stringify(whilePrep.blocks)).toContain('正在准备工具调用');

    const afterCall = projectEntries([
      prep,
      event('tool/call', { turn: 1, step: 1, callId: 'call-y3', name: 'read_file', arguments: '{"path":"a"}' }),
    ]);
    expect(JSON.stringify(afterCall.blocks)).not.toContain('正在准备工具调用');
    expect(afterCall.blocks.some((block) => block.kind === 'tool' && block.status === 'running')).toBe(true);

    const afterEnd = projectEntries([prep, event('turn/end', { turn: 1, reason: { kind: 'completed' } })]);
    expect(JSON.stringify(afterEnd.blocks)).not.toContain('正在准备工具调用');
    expect(afterEnd.status.phase).toBe('idle');
  });
});

describe('展示原文保真（owner IN-018）', () => {
  it('含 password / sk- / Bearer / JSON secret 的工具参数与结果逐字原样保留', () => {
    const rawArgs = '{"password":"abc","token":"sk-1234567890abcdef","note":"Bearer abcdefghijk"}';
    const call = event('tool/call', { turn: 1, step: 1, callId: 'c-fidelity', name: 'x', arguments: rawArgs });
    const toolBlock = projectEntries([call]).blocks.find((block) => block.kind === 'tool');
    if (!toolBlock || toolBlock.kind !== 'tool') throw new Error('missing tool block');
    expect(toolBlock.argsSummary).toBe(rawArgs);
    expect(toolBlock.argsSummary).toContain('"password":"abc"');
    expect(toolBlock.argsSummary).toContain('sk-1234567890abcdef');
    expect(toolBlock.argsSummary).toContain('Bearer abcdefghijk');

    const rawResult = '工具返回 password="abc" 且 sk-1234567890abcdef 与 Bearer abcdefghijk';
    const result = event('tool/result', {
      turn: 1,
      step: 1,
      message: { toolCallId: 'c-fidelity', content: [{ type: 'text', text: rawResult }] },
    });
    const withResult = projectEntries([call, result]).blocks.find((block) => block.kind === 'tool');
    if (!withResult || withResult.kind !== 'tool') throw new Error('missing result block');
    expect(withResult.resultSummary).toBe(rawResult);
  });

  it('流式正文（含跨 chunk 拼接）、思考、正式消息、用户消息、错误详情逐字保真', () => {
    const streamed = projectEntries([
      transient({ type: 'text-delta', index: 0, text: '前缀 sk-12345' }),
      transient({ type: 'text-delta', index: 0, text: '67890abcdef 后缀' }),
    ]);
    const assistant = streamed.blocks.find((block) => block.kind === 'assistant');
    expect(assistant && assistant.kind === 'assistant' ? assistant.text : '').toBe('前缀 sk-1234567890abcdef 后缀');

    const reasoned = projectEntries([transient({ type: 'reasoning-delta', index: 0, text: '思考 Bearer abcdefghijk 原文' })]);
    const reasoningBlock = reasoned.blocks.find((block) => block.kind === 'reasoning');
    expect(reasoningBlock && reasoningBlock.kind === 'reasoning' ? reasoningBlock.text : '').toBe('思考 Bearer abcdefghijk 原文');

    const formalText = '正式回复 api_key="formal_secret_value" password="abc"';
    const formal = projectEntries([
      event('assistant/message', { turn: 1, step: 1, message: { id: 'mr', content: [{ type: 'text', text: formalText }] } }),
    ]);
    const formalBlock = formal.blocks.find((block) => block.kind === 'assistant');
    expect(formalBlock && formalBlock.kind === 'assistant' ? formalBlock.text : '').toBe(formalText);

    const errorDetail = "请求失败 token='supersecret' password=\"abc\"";
    const errored = projectEntries([event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: errorDetail } } })]);
    const erroredNotice = errored.blocks.find((block) => block.kind === 'notice');
    expect(erroredNotice && erroredNotice.kind === 'notice' ? erroredNotice.text : '').toContain(errorDetail);

    const userText = 'password="userpass" sk-1234567890abcdef';
    const userBlock = projectEntries([
      event('user/message', { id: 'u9', content: [{ type: 'text', text: userText }], source: { kind: 'user' } }),
    ]).blocks[0];
    expect(userBlock.kind === 'user' ? userBlock.text : '').toBe(userText);
  });

  it('N1/N3 数据层不截断不压缩：2000+ 字工具结果、500+ 字错误详情、多行正文均与输入全等', () => {
    const longResult = '开头\n\n   缩进两格\t制表\n' + '甲乙丙'.repeat(800) + '\n末尾 password="abc"';
    const call = event('tool/call', { turn: 1, step: 1, callId: 'c-long', name: 'x', arguments: '{}' });
    const longResultEvent = event('tool/result', {
      turn: 1,
      step: 1,
      message: { toolCallId: 'c-long', content: [{ type: 'text', text: longResult }] },
    });
    const withLongResult = projectEntries([call, longResultEvent]).blocks.find((block) => block.kind === 'tool');
    if (!withLongResult || withLongResult.kind !== 'tool') throw new Error('missing long result block');
    expect(withLongResult.resultSummary).toBe(longResult);
    expect(withLongResult.resultSummary?.length).toBe(longResult.length);

    const longArgs = 'a'.repeat(2000) + ' password="abc"';
    const longCall = event('tool/call', { turn: 1, step: 1, callId: 'c-longargs', name: 'x', arguments: longArgs });
    const longArgsBlock = projectEntries([longCall]).blocks.find((block) => block.kind === 'tool');
    if (!longArgsBlock || longArgsBlock.kind !== 'tool') throw new Error('missing long args block');
    expect(longArgsBlock.argsSummary).toBe(longArgs);
    expect(longArgsBlock.argsSummary.length).toBe(longArgs.length);

    const objectArgs = { password: 'abc', nested: { note: '多行\n原文' } };
    const objCall = event('tool/call', { turn: 1, step: 1, callId: 'c-obj', name: 'x', arguments: objectArgs });
    const objBlock = projectEntries([objCall]).blocks.find((block) => block.kind === 'tool');
    if (!objBlock || objBlock.kind !== 'tool') throw new Error('missing object args block');
    expect(objBlock.argsSummary).toBe(JSON.stringify(objectArgs, null, 2));

    const longError = '错误首行\n' + '错'.repeat(500) + '\npassword="abc"';
    const errored = projectEntries([
      event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: longError } } }),
    ]);
    const errNotice = errored.blocks.find((block) => block.kind === 'notice');
    if (!errNotice || errNotice.kind !== 'notice') throw new Error('missing error notice');
    expect(errNotice.text).toBe(`本轮出错：${longError}`);

    const messy = '\n\n  第一行\n\n\n    第二行  \n';
    const asst = projectEntries([
      event('assistant/message', { turn: 1, step: 1, message: { id: 'messy', content: [{ type: 'text', text: messy }] } }),
    ]);
    const asstBlock = asst.blocks.find((block) => block.kind === 'assistant');
    if (!asstBlock || asstBlock.kind !== 'assistant') throw new Error('missing messy block');
    expect(asstBlock.text).toBe(messy);
  });

  it('N2 超 600 个流式 chunk 的单个长回复从第一字到最后一个字完整保留', () => {
    const parts = Array.from({ length: 900 }, (_, i) => `片${i}|`);
    const projection = projectEntries(parts.map((text) => transient({ type: 'text-delta', index: 0, text })));
    const assistantBlocks = projection.blocks.filter((block) => block.kind === 'assistant');
    expect(assistantBlocks).toHaveLength(1);
    const only = assistantBlocks[0];
    if (only.kind !== 'assistant') throw new Error('missing long stream block');
    expect(only.text).toBe(parts.join(''));
    expect(only.text.startsWith('片0|')).toBe(true);
    expect(only.text.endsWith('片899|')).toBe(true);
    expect(only.text.length).toBe(parts.join('').length);
    expect(projection.status.phase).toBe('running');
  });

  it('N4 turn/end error / aborted / error 事件把 streaming 置 false，文本保留且状态离开正在生成', () => {
    const deltas = [transient({ type: 'text-delta', index: 0, text: '一半正文' })];
    const err = projectEntries([
      ...deltas,
      event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'boom' } } }),
    ]);
    const errBlock = err.blocks.find((block) => block.kind === 'assistant');
    if (!errBlock || errBlock.kind !== 'assistant') throw new Error('missing error stream block');
    expect(errBlock.text).toBe('一半正文');
    expect(errBlock.streaming).toBe(false);
    expect(err.status.phase).toBe('error');

    const abort = projectEntries([...deltas, event('turn/end', { turn: 1, reason: { kind: 'aborted' } })]);
    const abortBlock = abort.blocks.find((block) => block.kind === 'assistant');
    if (!abortBlock || abortBlock.kind !== 'assistant') throw new Error('missing abort block');
    expect(abortBlock.text).toBe('一半正文');
    expect(abortBlock.streaming).toBe(false);
    expect(abort.status.phase).toBe('idle');
    expect(abort.status.label).toBe('本轮已中止');

    const generic = projectEntries([...deltas, event('error', { message: '直接错误' })]);
    const genericBlock = generic.blocks.find((block) => block.kind === 'assistant');
    if (!genericBlock || genericBlock.kind !== 'assistant') throw new Error('missing generic block');
    expect(genericBlock.streaming).toBe(false);
    expect(generic.status.phase).toBe('error');

    const prep = transient({ type: 'tool-call-delta', index: 0, name: 'read_file', argumentsDelta: '{}' }, 'prep-n4');
    const afterPrepError = projectEntries([prep, event('error', { message: '直接错误' })]);
    expect(JSON.stringify(afterPrepError.blocks)).not.toContain('正在准备工具调用');
    expect(afterPrepError.status.phase).toBe('error');
    const afterPrepAbort = projectEntries([prep, event('aborted', {})]);
    expect(JSON.stringify(afterPrepAbort.blocks)).not.toContain('正在准备工具调用');
  });

  it('N2 尾裁 200 块保护活动草稿：250 个其他已完成块后草稿仍在且后续 chunk 可追加', () => {
    const first = transient({ type: 'text-delta', index: 0, text: '草稿开头一段' });
    const others = Array.from({ length: 250 }, (_, i) =>
      event('user/message', { id: `k${i}`, content: [{ type: 'text', text: `完成${i}` }], source: { kind: 'user' } }),
    );
    const before = projectEntries([first, ...others]);
    const draft = before.blocks.find((block) => block.kind === 'assistant');
    if (!draft || draft.kind !== 'assistant') throw new Error('streaming draft was trimmed away');
    expect(draft.text).toBe('草稿开头一段');
    expect(draft.streaming).toBe(true);
    expect(before.blocks.length).toBeLessThanOrEqual(MAX_SPECTATE_BLOCKS + 1);

    const after = projectEntries([first, ...others, transient({ type: 'text-delta', index: 0, text: '，继续追加' })]);
    const draftAfter = after.blocks.find((block) => block.kind === 'assistant');
    if (!draftAfter || draftAfter.kind !== 'assistant') throw new Error('streaming draft lost after more chunks');
    expect(draftAfter.text).toBe('草稿开头一段，继续追加');
    expect(draftAfter.streaming).toBe(true);
  });

  it('第4轮边界：草稿后恰 199 块时 error 取消 streaming 并追加第 201 块仍不裁掉草稿', () => {
    const draftText = '草稿D-全文\n第二行';
    const chunks = [
      transient({ type: 'text-delta', index: 0, text: '草稿D-' }),
      transient({ type: 'text-delta', index: 0, text: '全文\n第二行' }),
    ];
    const others = Array.from({ length: 199 }, (_, i) =>
      event('user/message', { id: `q${i}`, content: [{ type: 'text', text: `其他${i}` }], source: { kind: 'user' } }),
    );
    const before = projectEntries([...chunks, ...others]);
    expect(before.blocks.length).toBe(200);

    const errorText = '错误原文 E：' + '错'.repeat(300) + '\n第二行';
    const afterError = projectEntries([...chunks, ...others, event('error', { error: { message: errorText } })]);
    const draftBlock = afterError.blocks.find((block) => block.kind === 'assistant');
    if (!draftBlock || draftBlock.kind !== 'assistant') throw new Error('草稿被尾裁误删');
    expect(draftBlock.text).toBe(draftText);
    expect(draftBlock.fromDraft).toBe(true);
    expect(draftBlock.streaming).toBe(false);
    expect(afterError.blocks.some((block) => block.kind === 'notice' && block.tone === 'warn' && block.text === `本轮出错：${errorText}`)).toBe(true);

    const afterAbort = projectEntries([...chunks, ...others, event('aborted', {})]);
    const abortDraft = afterAbort.blocks.find((block) => block.kind === 'assistant');
    if (!abortDraft || abortDraft.kind !== 'assistant') throw new Error('abort 场景草稿被尾裁误删');
    expect(abortDraft.text).toBe(draftText);

    const afterTurnError = projectEntries([
      ...chunks,
      ...others,
      event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'E2' } } }),
    ]);
    const turnErrorDraft = afterTurnError.blocks.find((block) => block.kind === 'assistant');
    if (!turnErrorDraft || turnErrorDraft.kind !== 'assistant') throw new Error('turn/end error 场景草稿被尾裁误删');
    expect(turnErrorDraft.text).toBe(draftText);
  });

  it('N1 独立 error / turn/error 事件带完整错误原文，草稿正文保留，长文本不截断不压缩', () => {
    const detail = '错误第一行\n    缩进行\twith tab\n' + '详'.repeat(500) + '\npassword="abc"';
    for (const type of ['error', 'turn/error']) {
      const projection = projectEntries([
        transient({ type: 'text-delta', index: 0, text: '草稿正文保留' }),
        event(type, { error: { message: detail } }),
      ]);
      const draft = projection.blocks.find((block) => block.kind === 'assistant');
      if (!draft || draft.kind !== 'assistant') throw new Error('draft lost on error event');
      expect(draft.text).toBe('草稿正文保留');
      expect(draft.streaming).toBe(false);
      const alert = projection.blocks.find((block) => block.kind === 'notice' && block.tone === 'warn');
      if (!alert || alert.kind !== 'notice') throw new Error('missing error notice');
      expect(alert.text).toBe(`本轮出错：${detail}`);
      expect(alert.text.length).toBe('本轮出错：'.length + detail.length);
      expect(projection.status.phase).toBe('error');
    }

    const errorObject = { code: 'E_BOOM', name: 'BoomError', detail: '对象错误详情' };
    const fromObject = projectEntries([event('error', { error: errorObject })]);
    const fromObjectNotice = fromObject.blocks.find((block) => block.kind === 'notice');
    if (!fromObjectNotice || fromObjectNotice.kind !== 'notice') throw new Error('missing object error notice');
    expect(fromObjectNotice.text).toContain(JSON.stringify(errorObject, null, 2));
    expect(JSON.stringify(projectEntries([event('error', { error: '纯文本错误' })]).blocks)).toContain('纯文本错误');
    expect(JSON.stringify(projectEntries([event('error', { message: 'message 原文' })]).blocks)).toContain('message 原文');
  });
});

describe('projectEntries 截断上限', () => {
  it('700 条历史完成消息超 block 上限时保留尾部 200 块并加提示 notice', () => {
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

  it('恰好 600 条小历史不触发提示，block 数量不超上限', () => {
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
