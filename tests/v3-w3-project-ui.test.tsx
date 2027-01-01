// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArtifactReviewDialog, anchorForLines, anchorLabel } from '../src/client/stage-n1/project-follow/artifact-review.tsx';
import { QuickSessionDialog } from '../src/client/stage-n1/project-follow/quick-session.tsx';
import type { W3AnnotationView, W3ArtifactView, W3OutcomeVersions } from '../src/client/stage-n1/project-follow/w3-client.ts';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const SHA = 'a'.repeat(64);
const VIEW: W3ArtifactView = {
  deliveryId: 'd1', outcomeId: 'o', outcomeName: '成果甲', groupId: 'g1', versionLabel: '第 1 版', kind: 'file', title: '文本稿',
  summary: '', createdAt: '2026-01-01T00:00:00Z', byBotName: null, bySessionUid: 'su1', accepted: true, acceptedVersionId: 'd1',
  snapshot: { snapshotSha256: SHA, originalSha256: SHA, sizeBytes: 42, mtimeMs: 1, summary: {} }, drift: 'current',
  preview: { kind: 'text', previewQuality: 'native', notice: null, format: 'markdown', text: '# 标题\n第一行内容', lineStarts: [0, 7], lineCount: 2, byteLength: 42, truncated: false },
  annotations: [], adoptedFrom: [],
};
const ANN: W3AnnotationView = {
  annotationId: 'an1', deliveryId: 'd1', snapshotSha256: SHA, anchor: { kind: 'text', start: 0, end: 7 }, body: '第一行改短',
  actor: 'owner', createdAt: '2026-01-01T00:00:00Z', verdict: 'pending', verdictNote: null, reviewedBy: null, reviewedAt: null,
  adoptedInDeliveryId: null, attribution: null, adoption: { state: 'open', label: '待处理', adoptedVersionLabel: null },
};
const LIST: W3OutcomeVersions[] = [{
  outcomeId: 'o', outcomeName: '成果甲', acceptedVersionId: 'd1',
  versions: [
    { deliveryId: 'd1', groupId: 'g1', versionLabel: '第 1 版', kind: 'file', title: '文本稿', createdAt: '', byBotName: null, bySessionUid: 'su1', ordinal: 1, accepted: true, snapshot: { snapshotSha256: SHA, sizeBytes: 42 }, previewKind: 'text' },
    { deliveryId: 'd2', groupId: 'g1', versionLabel: '第 2 版', kind: 'file', title: '文本稿二', createdAt: '', byBotName: null, bySessionUid: 'su1', ordinal: 2, accepted: false, snapshot: null, previewKind: 'text' },
  ],
}];

function ws(over: Record<string, unknown> = {}) {
  return {
    client: { pushOutcomeAsk: vi.fn(async () => ({ outcome: { id: 'o' }, receipt: { requestedCount: 1, confirmedRunningCount: 1, queuedUnconfirmedCount: 0, failedCount: 0, perSession: [], honestSummary: '1 个已开跑' } })) },
    data: { outcomes: [{ id: 'o' }] }, patch: vi.fn(), busy: false, run: async (f: () => Promise<void>) => { await f(); }, ...over,
  } as never;
}
function w3client(view: W3ArtifactView = VIEW) {
  const c = {
    listArtifactVersions: vi.fn(async () => ({ outcomes: LIST })),
    getArtifactView: vi.fn(async () => view),
    captureArtifactSnapshot: vi.fn(async () => ({ created: true })),
    addArtifactAnnotation: vi.fn(async () => ({ item: ANN })),
    reviewArtifactAnnotation: vi.fn(async () => ({ item: ANN })),
  };
  return c;
}

describe('W3 成果审阅弹窗 UI：8+2 诚实标注与版内批注', () => {
  it('renders the text preview, line anchor form and sends the exact anchor on add', async () => {
    const client = w3client();
    render(<ArtifactReviewDialog open onClose={() => {}} projectId="p" outcomes={[]} initialDeliveryId="d1" workspace={ws()} client={client as never} />);
    await screen.findByText(/成果甲 · 第 1 版 · 文本稿/);
    expect(screen.getByText('Markdown 安全渲染')).toBeTruthy();
    expect(screen.getByText('定稿版本')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '这段要改' } });
    fireEvent.click(screen.getByRole('button', { name: '添加批注' }));
    await waitFor(() => expect(client.addArtifactAnnotation).toHaveBeenCalledWith('p', 'd1', { kind: 'text', start: 0, end: 7 }, '这段要改'));
  });

  it('exposes verdict + adoption-to-next-version + send-back receipt and shows adoptedFrom', async () => {
    const client = w3client({ ...VIEW, annotations: [ANN] });
    const w = ws();
    render(<ArtifactReviewDialog open onClose={() => {}} projectId="p" outcomes={[]} initialDeliveryId="d1" workspace={w as never} client={client as never} />);
    await screen.findAllByText(/成果甲/);
    fireEvent.change(screen.getByLabelText(/采纳到下一版目标 an1/), { target: { value: 'd2' } });
    fireEvent.click(screen.getByRole('button', { name: '采纳进下一版' }));
    await waitFor(() => expect(client.reviewArtifactAnnotation).toHaveBeenCalledWith('p', 'an1', { verdict: 'adopted', adoptedInDeliveryId: 'd2' }));
    fireEvent.click(screen.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(client.reviewArtifactAnnotation).toHaveBeenCalledWith('p', 'an1', { verdict: 'confirmed' }));

    const confirmed = { ...ANN, verdict: 'confirmed' as const, adoption: { state: 'confirmed' as const, label: '已确认', adoptedVersionLabel: null } };
    const c2 = w3client({ ...VIEW, annotations: [confirmed] });
    cleanup();
    render(<ArtifactReviewDialog open onClose={() => {}} projectId="p" outcomes={[]} initialDeliveryId="d1" workspace={w as never} client={c2 as never} />);
    await screen.findAllByText(/成果甲/);
    fireEvent.click(screen.getByRole('button', { name: '把确认意见发回原席位' }));
    await waitFor(() => expect((w as any).client.pushOutcomeAsk).toHaveBeenCalled());
    const call = (w as any).client.pushOutcomeAsk.mock.calls.at(-1);
    expect(call[0]).toBe('o');
    expect(call[1]).toMatchObject({ targetSessionUids: ['su1'], isRevision: true });
    expect(call[1].text).toContain('第一行改短');
    expect(await screen.findByText(/投递回执：1 个已开跑/)).toBeTruthy();
  });

  it('labels metadata fallback honestly and offers the original-file link (never as native)', async () => {
    const fallback = { ...VIEW, preview: { kind: 'fallback' as const, previewQuality: 'metadata_fallback' as const,
      notice: '基础预览（元信息兜底）：该文件没有原生渲染，仅展示文件元信息，不是完整内容预览。', reason: 'unsupported', fileName: 'blob.bin', sizeBytes: 5, sha256: SHA, mime: null } };
    const client = w3client(fallback);
    render(<ArtifactReviewDialog open onClose={() => {}} projectId="p" outcomes={[]} initialDeliveryId="d1" workspace={ws()} client={client as never} />);
    await screen.findByText(/基础预览（元信息兜底）/);
    expect(screen.getByRole('link', { name: '下载 / 打开原文件' }).getAttribute('href')).toContain('/superfish/api/n1/file?deliveryId=d1');
  });

  it('keeps every user-readable font size ≥15px and uses the shared SfDialog with min(860px, 88vh)', () => {
    for (const f of ['artifact-review.tsx', 'quick-session.tsx']) {
      const source = readFileSync(`src/client/stage-n1/project-follow/${f}`, 'utf8');
      expect(source).not.toMatch(/font-size:\s*(?:[1-9]|1[0-4])px/);
      expect(source).toContain("min(860px, 88vh)");
      expect(source).toContain('SfDialog');
    }
    const index = readFileSync('src/client/stage-n1/project-follow/index.tsx', 'utf8');
    expect(index).toContain('一步建项目会话');
    expect(index).toContain('成果审阅');
    expect(index).toContain('管理项目资料（全量）');
    expect(index).toContain('LibraryManagerModal');
  });

  it('computes line anchors from byte line starts and prints readable anchor labels', () => {
    expect(anchorForLines([0, 7], 42, 1, 1)).toEqual({ kind: 'text', start: 0, end: 7 });
    expect(anchorForLines([0, 7], 42, 2, 2)).toEqual({ kind: 'text', start: 7, end: 42 });
    expect(anchorForLines([0, 7], 42, 0, 1)).toBeNull();
    expect(anchorLabel({ kind: 'time', seconds: 42, endSeconds: 45 })).toContain('时间段');
    expect(anchorLabel({ kind: 'point', x: 0.5, y: 0.25 })).toContain('0.50');
  });
});

describe('W3 一步建项目会话弹窗', () => {
  const project = { id: 'p', name: '项目一', description: '', rootPaths: [], archived: false, updatedAt: '', sessionCount: 0,
    outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, goalContent: null, goalVersion: null,
    streams: [{ streamId: 's1', name: '线一', status: 'active' }] };
  const bots = [{ botId: 'b1', name: '伙伴一', description: null, avatarUrl: null }];

  it('existing project: one click calls quickCreateSession, shows real title + ID and opens via onOpenSession', async () => {
    const client = { quickCreateSession: vi.fn(async () => ({ session: { sessionUid: 'su1', hostSessionId: 'host-1', title: '新会话一', role: 'worker' as const, streamId: null, membershipId: 'm1', presetId: null } })),
      quickCreateProjectWithSession: vi.fn() };
    const onOpen = vi.fn();
    render(<QuickSessionDialog open onClose={() => {}} project={project as never} bots={bots as never} onOpenSession={onOpen} client={client as never} />);
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '新会话一' } });
    fireEvent.change(screen.getByLabelText('伙伴 BOT'), { target: { value: 'b1' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await screen.findByText(/会话已创建：/);
    expect(client.quickCreateSession).toHaveBeenCalledWith('p', expect.objectContaining({ title: '新会话一', botId: 'b1', role: 'worker' }));
    const receipt = screen.getByText(/会话已创建：/).closest('[role="status"]') as HTMLElement;
    expect(receipt).toBeTruthy();
    expect(within(receipt).getByText('新会话一')).toBeTruthy();
    expect(within(receipt).getByText(/host-1/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '立即打开会话' }));
    expect(onOpen).toHaveBeenCalledWith('host-1');
  });

  it('new project: uses quickCreateProjectWithSession and reports a partial failure honestly', async () => {
    const client = { quickCreateSession: vi.fn(), quickCreateProjectWithSession: vi.fn(async () => ({
      project: { id: 'np', name: '新项目' }, session: null, sessionError: { code: 'ROLE_SLOT_CONFLICT', message: '会话没建成' },
    })) };
    render(<QuickSessionDialog open onClose={() => {}} bots={bots as never} client={client as never} />);
    fireEvent.click(screen.getByRole('tab', { name: '新建项目并建会话' }));
    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '新项目' } });
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '新项目会话' } });
    fireEvent.change(screen.getByLabelText('伙伴 BOT'), { target: { value: 'b1' } });
    fireEvent.click(screen.getByRole('button', { name: '新建项目并建会话' }));
    await screen.findByText(/项目已建好，但会话没有建成：会话没建成/);
    expect(client.quickCreateProjectWithSession).toHaveBeenCalledWith(expect.objectContaining({ name: '新项目', title: '新项目会话', botId: 'b1' }));
    expect(screen.queryByText(/会话已创建/)).toBeNull();
  });
});
