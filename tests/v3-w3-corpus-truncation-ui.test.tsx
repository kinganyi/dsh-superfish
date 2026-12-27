// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CorpusReader } from '../src/client/stage-n1/knowledge/CorpusReader.tsx';

afterEach(() => cleanup());

const session = {
  host: 'dsh', sessionId: 's1', volumeId: 'v1', sessionUid: null, title: '截断测试', workspace: '',
  projectId: null, botId: null, botName: null, lastEventAt: null, segmentCount: 1,
};
const seg = (extra: Record<string, unknown>) => ({
  id: 1, loc: 'l1', role: 'user', recordKind: 'dialogue' as const, occurredAt: '2026-01-01T00:00:00.000Z',
  text: '短文本', truncated: false, ...extra,
});

function clientWith(segments: unknown[]) {
  return {
    getCorpusTranscript: vi.fn(async () => ({ session, segments, hasMoreBefore: false, hasMoreAfter: false })),
    getCorpusSegment: vi.fn(async () => { throw new Error('no-detail'); }),
    excerptCorpusToMemory: vi.fn(async () => ({ memoryId: 'm1', status: 'pending' })),
    proposeCorpusResource: vi.fn(async () => ({ id: 'r1', status: 'pending' })),
  };
}

it('G3-Y2 前端：sourceTruncated 为真显示入库截断提示（≥15px）', async () => {
  const client = clientWith([seg({ sourceTruncated: true, sourceOriginalChars: 200000, previewTruncated: false, textFormat: 'plain_text' })]);
  render(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's1', volumeId: 'v1' } }} />);
  const note = await screen.findByText('本段入库时因超长已被截断，仅展示留存部分');
  expect(note).toBeTruthy();
  expect(parseFloat((note as HTMLElement).style.fontSize)).toBeGreaterThanOrEqual(15);
});

it('G3-Y2 前端：窗口预览截断显示“本窗口还有后续内容，继续加载”', async () => {
  const client = clientWith([seg({ text: '预览到一半的长文', truncated: true, previewTruncated: true, sourceTruncated: false })]);
  render(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's1', volumeId: 'v1' } }} />);
  const note = await screen.findByText('本窗口还有后续内容，继续加载');
  expect(note).toBeTruthy();
  expect(parseFloat((note as HTMLElement).style.fontSize)).toBeGreaterThanOrEqual(15);
  expect(screen.getByRole('button', { name: '展开完整段' })).toBeTruthy();
});

it('G3-Y2 前端：sourceTruncated=false/null 不显示入库截断提示', async () => {
  const client = clientWith([seg({ sourceTruncated: null })]);
  render(<CorpusReader client={client as never} openSession={vi.fn()} selection={{ ref: { host: 'dsh', sessionId: 's1', volumeId: 'v1' } }} />);
  await screen.findByText('短文本');
  expect(screen.queryByText('本段入库时因超长已被截断，仅展示留存部分')).toBeNull();
});
