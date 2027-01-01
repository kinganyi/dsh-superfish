// @vitest-environment jsdom
/**
 * agent-link-basic · 项目会话基本模式：
 * - 正式服务：真实项目/会话绑定仍走 SteeringDispatcher.provisionProjectRole；默认伙伴、模型预检、
 *   会话级执行配置、智能体备注（共享便签）与部分失败诚实回执。
 * - 界面：可选伙伴/默认模型/工作区/备注、明确确认前无写入、错误保留草稿、成功/部分失败后防重复提交、
 *   多选查找绑定与“查不到就用输入名称新建”、高级模式入口（独立树无组件时如实报不可用）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { SessionNotesService } from '../src/app/sidebar-rail/session-notes-service.ts';
import {
  quickCreateProjectWithSession, quickCreateSession, type W3QuickSessionDeps,
} from '../src/app/projects/w3-quick-session-service.ts';
import { handleW3ProjectRoutes } from '../src/host/routes/w3-project-routes.ts';
import { QuickSessionDialog } from '../src/client/stage-n1/project-follow/quick-session.tsx';
import { BindSessions } from '../src/client/stage-n1/project-follow/panels.tsx';
import ProjectFollowPage from '../src/client/stage-n1/project-follow/index.tsx';
import type {
  N1BotOption, N1CandidateSession, N1ExecutorOption, N1ProjectDetail, N1SessionBinding,
} from '../src/shared/stage-n1-contracts.ts';

// Static SessionLinkForm module mock: the basic-mode tree test only checks the advanced-mode entry
// wiring and that it never nests inside the role form; the real form has its own test suite.
vi.mock('../src/client/agent-link/SessionLinkForm.tsx', async () => {
  const React = await import('react');
  const MockSessionLinkForm = React.forwardRef(function MockSessionLinkForm(props: { sessionUid?: string }, ref: any) {
    React.useImperativeHandle(ref, () => ({
      submit: async () => ({ ok: true, linkStatus: 'unchanged-self', binding: null, reason: null, message: 'mock ok' }),
      evaluate: () => ({ ok: true, reason: null, effectiveLinkMode: 'self', isNoop: true, resolvedTier: '' }),
      reload: async () => {},
    }));
    return React.createElement('div', { 'data-testid': 'mock-agent-link-panel', className: 'sfal-panel' }, `高级编辑会话：${props.sessionUid}`);
  });
  return { SessionLinkForm: MockSessionLinkForm, default: MockSessionLinkForm };
});

const originalFetch = globalThis.fetch;
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanup();
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* best-effort test cleanup */ }
  }
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ATTRIBUTION = {
  actorKind: 'human' as const,
  humanApprovalVerified: true,
  attribution: {
    actorKind: 'human' as const, actorId: 'owner', onBehalfOf: 'human:owner',
    recordedBy: 'panel:http', delegationRef: 'human_gate:owner_panel',
  },
};

type ProvisionInput = Record<string, unknown> & { projectKey?: string; botId?: string; role?: string; streamId?: string | null; sessionTitle?: string; cwd?: string | null; initialPrompt?: string | null };

function serviceFixture(options: { projectDefaultBot?: boolean; globalDefaultBot?: boolean; delivery?: any } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-link-basic-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  ensureMigrations(storage.controlDb, 'control');
  const engine = new SuperfishEngine(storage);
  const botAResult = engine.createBot({ name: '项目默认伙伴' }, 'owner');
  const botBResult = engine.createBot({ name: '系统默认伙伴' }, 'owner');
  if (!botAResult.ok || !botBResult.ok) throw new Error('无法创建测试伙伴');
  const botA = botAResult.data.botId;
  const botB = botBResult.data.botId;
  const created = engine.createProject({ name: '现有项目', type: 'mixed' }, 'owner');
  if (!created.ok) throw new Error(created.message);
  const projectId = created.data.projectId;
  if (options.projectDefaultBot) {
    storage.controlDb.prepare('UPDATE sf_projects SET default_bot_id=? WHERE project_id=?').run(botA, projectId);
  }
  if (options.globalDefaultBot) storage.setSetting('default_bot', { botId: botB, name: '系统默认伙伴' }, 'test');

  const calls: ProvisionInput[] = [];
  const state = { failNext: false, skipUpsert: false, delivery: options.delivery, seq: 0 };
  const dispatcher = {
    async provisionProjectRole(raw: ProvisionInput) {
      calls.push(raw);
      if (state.failNext) {
        state.failNext = false;
        return { ok: false, code: 'ROLE_SLOT_CONFLICT', message: '该岗位已被占用' } as never;
      }
      const input = raw as ProvisionInput & { projectKey: string; botId: string; sessionTitle: string };
      if (state.skipUpsert) {
        const hostSessionId = 'host-missing';
        return {
          ok: true, mode: 'spawn', membership: { membershipId: 'mem-missing' }, membershipId: 'mem-missing',
          sessionUid: 'su-missing', hostSessionId, title: input.sessionTitle, hostRenamed: true,
          presetId: 'standard', presetFallbackFrom: null, workspaceId: null, cwd: input.cwd ?? null,
          ...(input.initialPrompt ? { initialPromptDelivery: state.delivery ?? { ok: true, status: 'queued', requestId: 'req-missing', hostSessionId } } : {}),
        } as never;
      }
      state.seq += 1;
      const hostSessionId = `host-${state.seq}`;
      const upserted = engine.upsertSession({
        host: 'dsh', sessionId: hostSessionId, botId: input.botId, projectId: input.projectKey,
        streamId: input.streamId ?? null, title: input.sessionTitle, cwd: input.cwd ?? null,
        status: 'idle', skipAutoMatch: true,
      });
      if (!upserted.ok) throw new Error(upserted.message);
      return {
        ok: true, mode: 'spawn', membership: { membershipId: `mem-${state.seq}` }, membershipId: `mem-${state.seq}`,
        sessionUid: upserted.data.sessionUid, hostSessionId, title: input.sessionTitle, hostRenamed: true,
        presetId: 'standard', presetFallbackFrom: null, workspaceId: null, cwd: input.cwd ?? null,
        ...(input.initialPrompt ? { initialPromptDelivery: state.delivery ?? { ok: true, status: 'queued', requestId: `req-${state.seq}`, hostSessionId } } : {}),
      } as never;
    },
  };
  const deps: W3QuickSessionDeps = {
    engine: engine as never, dispatcher: dispatcher as never, attribution: ATTRIBUTION,
    controlDb: storage.controlDb,
  };
  function call(method: string, path: string, body?: unknown, owner = true) {
    const replies: any[] = [];
    const [pathname, query = ''] = path.split('?');
    const rctx = {
      method, subpath: pathname, seg: pathname!.split('/').filter(Boolean), sp: new URLSearchParams(query), isOwner: owner,
      deps: { controlDb: storage.controlDb, dataDir: dir, engine, steeringDispatcher: dispatcher },
      panelAttribution: () => ATTRIBUTION,
      requireOwner: () => owner,
      readJsonBodyOrReply: async () => ({ body: body as Record<string, unknown>, rawText: '' }),
      sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => replies.push({ status, ok, data, error }),
    } as never;
    return handleW3ProjectRoutes(rctx).then(matched => ({ matched, reply: replies[0], replies }));
  }
  return { dir, db: storage.controlDb, storage, engine, calls, state, deps, projectId, call, botA, botB };
}

describe('基本模式 · 正式服务', () => {
  it('默认伙伴沿用项目/系统默认值；模型只写本会话执行配置；备注进共享便签且不拼进初始任务', async () => {
    const f = serviceFixture({ projectDefaultBot: true, globalDefaultBot: true });
    const note = '仅给智能体的提醒\n第二行，保留语气';
    const result = await quickCreateSession(f.deps, f.projectId, {
      title: '  新会话  ', role: 'worker', cwd: 'D:/work/space',
      initialPrompt: '先写提纲', model: '对话一号', note,
    });
    expect(result.warnings).toBeUndefined();
    expect(result).toMatchObject({
      title: '新会话', role: 'worker', streamId: null, model: '对话一号',
      modelSaved: true, noteSaved: true, initialPrompt: 'queued',
    });
    expect(result.warnings).toBeUndefined();
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({
      projectKey: f.projectId, botId: f.botA, role: 'worker',
      sessionTitle: '新会话', cwd: 'D:/work/space', initialPrompt: '先写提纲',
      actorId: 'owner', actorKind: 'human',
    });
    expect(f.calls[0]!.attribution).toMatchObject({ actorId: 'owner', onBehalfOf: 'human:owner', recordedBy: 'panel:http' });
    expect(String(f.calls[0]!.initialPrompt)).not.toContain('仅给智能体的提醒');
    expect(String(f.calls[0]!.initialPrompt)).not.toContain('第二行');

    const config = f.db.prepare('SELECT location_group, executor_kind, executor_model FROM sf_n1_session_exec_config WHERE project_id=? AND session_uid=?')
      .get(f.projectId, result.sessionUid) as Record<string, unknown> | undefined;
    expect(config).toEqual({ location_group: 'default', executor_kind: 'dsh', executor_model: '对话一号' });
    expect(f.storage.getSetting('default_bot')).toMatchObject({ botId: f.botB });
    expect((f.db.prepare('SELECT default_bot_id FROM sf_projects WHERE project_id=?').get(f.projectId) as any)?.default_bot_id).toBe(f.botA);
    expect(f.db.prepare("SELECT value_json FROM sf_settings_kv WHERE key LIKE '%model%'").all()).toHaveLength(0);

    const notes = new SessionNotesService({ db: f.storage.controlDb }).listNotes({ sessionUid: result.sessionUid });
    expect(notes.items).toHaveLength(1);
    expect(notes.items[0]).toMatchObject({
      sessionUid: result.sessionUid, body: note, shareWithBot: true, syncToLibrary: false, libraryItemId: null,
    });
  });

  it('新项目沿用系统 default_bot；缺默认/非法备注/非法模型/非法岗位都在任何写入前拒绝', async () => {
    const f = serviceFixture({ globalDefaultBot: true });
    const projectsBefore = Number((f.db.prepare('SELECT COUNT(*) AS n FROM sf_projects').get() as any).n);
    const created = await quickCreateProjectWithSession(f.deps, {
      name: '新项目', title: '根会话', role: 'worker', initialPrompt: '开始', note: '项目备注',
    });
    expect(created.session).toMatchObject({ title: '根会话', noteSaved: true, initialPrompt: 'queued' });
    expect(f.calls[0]).toMatchObject({ botId: f.botB, sessionTitle: '根会话', initialPrompt: '开始' });
    expect(Number((f.db.prepare('SELECT COUNT(*) AS n FROM sf_projects').get() as any).n)).toBe(projectsBefore + 1);
    expect(new SessionNotesService({ db: f.storage.controlDb }).listNotes({ sessionUid: created.session!.sessionUid }).items[0]).toMatchObject({
      body: '项目备注', shareWithBot: true, syncToLibrary: false,
    });

    const bare = serviceFixture();
    const before = Number((bare.db.prepare('SELECT COUNT(*) AS n FROM sf_projects').get() as any).n);
    await expect(quickCreateProjectWithSession(bare.deps, { name: '无默认伙伴', title: 'x', role: 'worker' }))
      .rejects.toMatchObject({ code: 'BOT_REQUIRED', status: 400 });
    await expect(quickCreateProjectWithSession(bare.deps, { name: '坏备注', title: 'x', botId: bare.botA, role: 'worker', note: '字'.repeat(20001) }))
      .rejects.toMatchObject({ code: 'INVALID_NOTE', status: 400 });
    await expect(quickCreateProjectWithSession(bare.deps, { name: '坏模型', title: 'x', botId: bare.botA, role: 'worker', model: 'bad\nmodel' }))
      .rejects.toMatchObject({ code: 'INVALID_MODEL', status: 400 });
    await expect(quickCreateSession(bare.deps, bare.projectId, { title: 'x', botId: bare.botA, role: 'boss' }))
      .rejects.toMatchObject({ code: 'INVALID_ROLE', status: 400 });
    await expect(quickCreateSession(bare.deps, bare.projectId, { title: 'x', botId: bare.botA, role: 'leader' }))
      .rejects.toMatchObject({ code: 'STREAM_REQUIRED', status: 400 });
    await expect(quickCreateSession(bare.deps, bare.projectId, { title: '   ', botId: bare.botA, role: 'worker' }))
      .rejects.toMatchObject({ status: 400 });
    expect(Number((bare.db.prepare('SELECT COUNT(*) AS n FROM sf_projects').get() as any).n)).toBe(before);
    expect(bare.calls).toHaveLength(0);
  });

  it('部分失败：会话已建后备注/初始任务失败如实告警；缺少控制库时不发起创建', async () => {
    const f = serviceFixture({ projectDefaultBot: true });
    f.state.skipUpsert = true;
    const noteFailed = await quickCreateSession(f.deps, f.projectId, { title: '已建会话', role: 'worker', note: '保存不了的备注' });
    expect(noteFailed.sessionUid).toBe('su-missing');
    expect(noteFailed.noteSaved).toBe(false);
    expect(noteFailed.warnings?.join('')).toContain('备注未保存');
    expect(noteFailed.warnings?.join('')).toContain('不要重复创建会话');

    f.state.skipUpsert = false;
    f.state.delivery = { ok: false, status: 'failed', code: 'PROMPT_REJECTED', reason: '宿主拒绝', hostSessionId: 'x' };
    const promptFailed = await quickCreateSession(f.deps, f.projectId, { title: '投递失败', role: 'worker', initialPrompt: '开始吧' });
    expect(promptFailed.initialPrompt).toBe('failed');
    expect(promptFailed.warnings?.join('')).toContain('初始任务未投递');
    expect(promptFailed.warnings?.join('')).toContain('不要重复创建会话');

    f.state.delivery = undefined;
    f.state.failNext = true;
    const projectsBefore = Number((f.db.prepare('SELECT COUNT(*) AS n FROM sf_projects').get() as any).n);
    const partial = await quickCreateProjectWithSession(f.deps, { name: '只成一半', title: '失败的会话', botId: f.botA, role: 'worker' });
    expect(partial.project.name).toBe('只成一半');
    expect(partial.session).toBeNull();
    expect(partial.sessionError).toMatchObject({ code: 'ROLE_SLOT_CONFLICT' });
    expect(Number((f.db.prepare('SELECT COUNT(*) AS n FROM sf_projects').get() as any).n)).toBe(projectsBefore + 1);

    const callsBefore = f.calls.length;
    const noDbDeps: W3QuickSessionDeps = { ...f.deps, controlDb: undefined };
    await expect(quickCreateSession(noDbDeps, f.projectId, { title: '缺控制库', botId: f.botA, role: 'worker', model: '对话一号' }))
      .rejects.toMatchObject({ code: 'CONTROL_UNAVAILABLE', status: 503 });
    expect(f.calls.length).toBe(callsBefore);
    const route = await f.call('POST', `/n1/projects/${f.projectId}/session-quick-create`, {
      title: '路由会话', botId: f.botA, role: 'worker', model: '对话二号', note: '路由备注',
    });
    expect(route.reply).toMatchObject({ status: 200, ok: true });
    expect(route.reply.data.session).toMatchObject({ model: '对话二号', modelSaved: true, noteSaved: true });
    expect(route.reply.data.session.noteSaved).toBe(true);
    expect(f.db.prepare('SELECT executor_model FROM sf_n1_session_exec_config WHERE project_id=? AND session_uid=?')
      .get(f.projectId, route.reply.data.session.sessionUid)).toMatchObject({ executor_model: '对话二号' });
  });

  it('保持正式岗位事务与权限：服务源码不直接改工单表', () => {
    const service = readFileSync('src/app/projects/w3-quick-session-service.ts', 'utf8');
    expect(service).not.toMatch(/INSERT\s+INTO\s+sf_project_memberships/i);
    expect(service).not.toMatch(/UPDATE\s+sf_project_memberships/i);
    expect(service).toMatch(/provisionProjectRole\(/);
    const panels = readFileSync('src/client/stage-n1/project-follow/panels.tsx', 'utf8');
    expect(panels).toMatch(/import\s*\{\s*SessionLinkForm/);
    expect(panels).not.toContain('import.meta.glob');
    expect(panels).toContain('SessionLinkForm');
    const dialog = readFileSync('src/client/stage-n1/project-follow/quick-session.tsx', 'utf8');
    expect(dialog).toContain('SfDialog');
    expect(dialog).toContain('min(860px, 88vh)');
    for (const file of ['panels.tsx', 'quick-session.tsx']) {
      const source = readFileSync(`src/client/stage-n1/project-follow/${file}`, 'utf8');
      expect(source).not.toMatch(/font-size:\s*(?:[1-9]|1[0-4])px/);
      expect(source).not.toMatch(/fontSize:\s*(?:[1-9]|1[0-4])(?!\d)/);
    }
  });
});

const NOW = '2026-12-28T00:00:00.000Z';
const PROJECT = {
  id: 'p', name: '项目一', description: '', rootPaths: [], archived: false, updatedAt: NOW, sessionCount: 0,
  outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, goalContent: null, goalVersion: null,
  streams: [{ streamId: 's1', name: '线一', status: 'active' }],
} as unknown as N1ProjectDetail;
const BOTS: N1BotOption[] = [
  { botId: 'b1', name: '伙伴一', description: null, avatarUrl: null },
  { botId: 'b2', name: '伙伴二', description: null, avatarUrl: null },
];
const CATALOG = [{
  group: 'local', label: '本设备', deviceId: null, online: true,
  executors: [{ kind: 'dsh', label: 'DSH 原生', models: ['对话一号', 'deepseek-chat'], available: true }] as N1ExecutorOption[],
}];

function envelope(data: unknown, status = 200): Response {
  const text = JSON.stringify({ ok: status >= 200 && status < 300, data, error: null, meta: { ts: NOW, durationMs: 1 } });
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) } as unknown as Response;
}
function failure(message: string, status = 500): Response {
  const text = JSON.stringify({ ok: false, data: null, error: { code: 'TEST_FAIL', message }, meta: { ts: NOW, durationMs: 1 } });
  return { ok: false, status, text: async () => text, json: async () => JSON.parse(text) } as unknown as Response;
}

describe('基本模式 · 新建会话界面', () => {
  it('伙伴可沿用默认；模型只为本会话；备注不拼进初始任务；确认前无写入且成功后不可重复提交', async () => {
    const quickCreateSessionMock = vi.fn(async (_pid: string, input: any) => ({
      session: {
        sessionUid: 'su1', hostSessionId: 'host-1', title: input.title, role: input.role, streamId: input.streamId ?? null,
        membershipId: 'm1', presetId: null, model: input.model ?? null,
        noteSaved: input.note ? true : null, initialPrompt: input.initialPrompt ? 'queued' : null,
      },
    }));
    const quickCreateProjectMock = vi.fn();
    const client = {
      quickCreateSession: quickCreateSessionMock,
      quickCreateProjectWithSession: quickCreateProjectMock,
      listExecutorCatalog: vi.fn(async () => CATALOG),
    };
    render(<QuickSessionDialog open onClose={() => {}} project={PROJECT} bots={BOTS} client={client as never} />);
    await waitFor(() => expect((screen.getByLabelText('模型预设') as HTMLSelectElement).options.length).toBe(3));
    expect(screen.getByText('沿用默认伙伴（可不手选）')).toBeTruthy();
    expect(quickCreateSessionMock).not.toHaveBeenCalled();
    expect(quickCreateProjectMock).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '新会话一' } });
    expect((screen.getByLabelText('伙伴 BOT') as HTMLSelectElement).value).toBe('');
    expect((screen.getByRole('button', { name: '一键建会话' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('模型预设'), { target: { value: '对话一号' } });
    fireEvent.change(screen.getByLabelText('工作区'), { target: { value: 'D:/work/space' } });
    fireEvent.change(screen.getByLabelText('给智能体的备注'), { target: { value: '仅给智能体可见\n第二行' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '先写提纲' } });
    expect(quickCreateSessionMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await screen.findByText(/会话已创建：/);
    expect(quickCreateSessionMock).toHaveBeenCalledTimes(1);
    const [pid, input] = quickCreateSessionMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(pid).toBe('p');
    expect(input).toEqual({
      title: '新会话一', role: 'worker', streamId: null, cwd: 'D:/work/space',
      initialPrompt: '先写提纲', model: '对话一号', note: '仅给智能体可见\n第二行',
    });
    expect(input).not.toHaveProperty('botId');
    expect(String(input.initialPrompt)).not.toContain('仅给智能体可见');
    expect(screen.getByText(/执行模型仅用于本会话：对话一号/)).toBeTruthy();
    expect(screen.getByText(/仅本会话共享便签，未拼入初始任务/)).toBeTruthy();
    expect(screen.getByText(/初始任务已加入会话队列/)).toBeTruthy();
    const done = screen.getByRole('button', { name: '已创建，请勿重复提交' }) as HTMLButtonElement;
    expect(done.disabled).toBe(true);
    fireEvent.click(done);
    expect(quickCreateSessionMock).toHaveBeenCalledTimes(1);
  });

  it('错误输入保留草稿并可重试；Leader 仍必须选择工作线；模型目录不可用时不编造选项', async () => {
    const quickCreateSessionMock = vi.fn()
      .mockRejectedValueOnce(new Error('岗位已被占用'))
      .mockResolvedValueOnce({ session: {
        sessionUid: 'su2', hostSessionId: 'host-2', title: '重试会话', role: 'worker', streamId: null,
        membershipId: 'm2', presetId: null, warnings: [],
      } });
    const client = {
      quickCreateSession: quickCreateSessionMock,
      quickCreateProjectWithSession: vi.fn(),
    };
    render(<QuickSessionDialog open onClose={() => {}} project={PROJECT} bots={BOTS} client={client as never} />);
    expect(screen.getByText('暂时读不到可用模型，将沿用默认模型。')).toBeTruthy();
    const modelSelect = screen.getByLabelText('模型预设') as HTMLSelectElement;
    expect(Array.from(modelSelect.options).map(o => o.textContent)).toEqual(['跟随默认模型']);
    expect(modelSelect.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '重试会话' } });
    fireEvent.change(screen.getByLabelText('给智能体的备注'), { target: { value: '草稿备注' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '草稿任务' } });
    fireEvent.change(screen.getByLabelText('项目岗位'), { target: { value: 'leader' } });
    expect((screen.getByRole('button', { name: '一键建会话' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('负责分组'), { target: { value: 's1' } });
    expect((screen.getByRole('button', { name: '一键建会话' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('项目岗位'), { target: { value: 'worker' } });

    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await screen.findByText('岗位已被占用');
    expect((screen.getByLabelText('会话名称') as HTMLInputElement).value).toBe('重试会话');
    expect((screen.getByLabelText('给智能体的备注') as HTMLTextAreaElement).value).toBe('草稿备注');
    expect((screen.getByLabelText('初始任务') as HTMLTextAreaElement).value).toBe('草稿任务');
    expect((screen.getByRole('button', { name: '一键建会话' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await screen.findByText(/会话已创建：/);
    expect(quickCreateSessionMock).toHaveBeenCalledTimes(2);
    expect((quickCreateSessionMock.mock.calls[1] as any)[1]).toMatchObject({
      title: '重试会话', role: 'worker', streamId: null, note: '草稿备注', initialPrompt: '草稿任务',
    });
  });

  it('部分成功后展示告警并禁用再次提交；新项目只成一半同样不鼓励重建', async () => {
    const warning = '会话已创建，但智能体备注未保存（服务暂时不可用）。请到该会话的便签中补记，不要重复创建会话。';
    const quickCreateSessionMock = vi.fn(async () => ({ session: {
      sessionUid: 'su3', hostSessionId: 'host-3', title: '已建会话', role: 'worker', streamId: null,
      membershipId: 'm3', presetId: null, noteSaved: false, warnings: [warning],
    } }));
    const client = {
      quickCreateSession: quickCreateSessionMock,
      quickCreateProjectWithSession: vi.fn(),
      listExecutorCatalog: vi.fn(async () => CATALOG),
    };
    render(<QuickSessionDialog open onClose={() => {}} project={PROJECT} bots={BOTS} client={client as never} />);
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '已建会话' } });
    fireEvent.change(screen.getByLabelText('给智能体的备注'), { target: { value: '保存不了的备注' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await screen.findByText(warning);
    expect(screen.getByText('会话已经创建，请不要再次提交创建。')).toBeTruthy();
    const blocked = screen.getByRole('button', { name: '已创建，请勿重复提交' }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    fireEvent.click(blocked);
    expect(quickCreateSessionMock).toHaveBeenCalledTimes(1);

    cleanup();
    const quickCreateProjectMock = vi.fn(async () => ({
      project: { id: 'np', name: '新项目' }, session: null,
      sessionError: { code: 'ROLE_SLOT_CONFLICT', message: '会话没建成' },
    }));
    render(<QuickSessionDialog open onClose={() => {}} bots={BOTS} client={{ quickCreateProjectWithSession: quickCreateProjectMock, quickCreateSession: vi.fn() } as never} />);
    fireEvent.click(screen.getByRole('tab', { name: '新建项目并建会话' }));
    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '新项目' } });
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '新项目会话' } });
    fireEvent.click(screen.getByRole('button', { name: '新建项目并建会话' }));
    await screen.findByText('项目已建好，但会话没有建成：会话没建成（ROLE_SLOT_CONFLICT）');
    expect(screen.getByText(/请不要再次提交「新建项目并建会话」/)).toBeTruthy();
    const blockedProject = screen.getByRole('button', { name: '已创建，请勿重复提交' }) as HTMLButtonElement;
    expect(blockedProject.disabled).toBe(true);
    fireEvent.click(blockedProject);
    expect(quickCreateProjectMock).toHaveBeenCalledTimes(1);
  });
});

function binding(sessionUid: string, hostSessionId: string, name: string): N1SessionBinding {
  return {
    sessionUid, hostSessionId, name, status: 'idle', botId: 'b1', botName: '伙伴一',
    roleKey: 'worker', roleLabel: '执行成员', roleTitle: '执行成员', streamId: null, streamName: null,
    locationGroup: 'local', deviceId: null, executorKind: 'dsh', executorModel: '对话一号', shareRule: 'confirm_each',
    membershipId: `m-${sessionUid}`,
  };
}

describe('基本模式 · 项目会话面板', () => {
  it('多选查找、模型/备注绑定；查不到时沿用输入名称新建并仍由用户确认', async () => {
    const calls: Array<{ url: string; body: any }> = [];
    const candidates: N1CandidateSession[] = [
      { hostSessionId: 'h1', title: '已有甲', cwd: 'D:/work/a', updatedAt: null },
      { hostSessionId: 'h2', title: '已有乙', cwd: 'D:/work/b', updatedAt: null },
    ];
    const boundA = binding('u1', 'h1', '已有甲');
    const boundB = binding('u2', 'h2', '已有乙');
    const newBinding = binding('su-new', 'host-new', '全新的会话');
    // 内存服务端名册：绑定、解绑与新建都会更新名册，listProjectSessions 始终返回当前真实名册快照。
    let roster: N1SessionBinding[] = [];
    const upsertRoster = (items: N1SessionBinding[]) => {
      const next = [...roster];
      for (const item of items) {
        const idx = next.findIndex(s => s.sessionUid === item.sessionUid);
        if (idx >= 0) next[idx] = item;
        else next.push(item);
      }
      roster = next;
    };
    const rosterSnapshot = () => roster.map(s => ({ ...s }));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, body });
      if (url.includes('/rail/notes')) return envelope({ note: { noteId: 'n1' } });
      if (url.includes('/executor-catalog')) return envelope(CATALOG);
      if (url.includes('/session-quick-create')) {
        upsertRoster([{ ...newBinding, name: body.title }]);
        return envelope({ session: {
          sessionUid: 'su-new', hostSessionId: 'host-new', title: body.title, role: body.role,
          streamId: body.streamId ?? null, membershipId: 'm-new', presetId: null, noteSaved: true,
        } });
      }
      return failure('没有这个接口', 404);
    }));
    const bindProjectSessions = vi.fn(async (pid: string, input: { hostSessionIds: string[]; executorModel?: string }) => {
      expect(pid).toBe('p');
      const known = new Map([
        [boundA.hostSessionId, boundA],
        [boundB.hostSessionId, boundB],
        [newBinding.hostSessionId, newBinding],
      ]);
      const bound = input.hostSessionIds.map(hostSessionId => {
        const base = known.get(hostSessionId) ?? binding(`u-${hostSessionId}`, hostSessionId, hostSessionId);
        return {
          ...base,
          ...(input.executorModel ? { executorModel: input.executorModel } : {}),
        };
      });
      upsertRoster(bound);
      // 真实服务 bindProjectSessions 返回最新 listProjectSessions(pid)。
      return rosterSnapshot();
    });
    const listedRosters: N1SessionBinding[][] = [];
    const listProjectSessions = vi.fn(async (pid: string) => {
      expect(pid).toBe('p');
      const snapshot = rosterSnapshot();
      listedRosters.push(snapshot);
      return snapshot;
    });
    const unbindProjectSession = vi.fn(async (pid: string, sessionUid: string) => {
      expect(pid).toBe('p');
      roster = roster.filter(s => s.sessionUid !== sessionUid);
      return { unbound: true };
    });
    const workspaceClient = {
      listCandidateSessions: vi.fn(async () => candidates),
      getExecutorCatalog: vi.fn(async () => CATALOG),
      bindProjectSessions,
      listProjectSessions,
      updateProjectSession: vi.fn(),
      unbindProjectSession,
    };
    const patch = vi.fn();
    const close = vi.fn();
    const run = vi.fn(async (work: () => Promise<void>) => { await work(); });
    render(<BindSessions {...({
      client: workspaceClient as never, data: { project: PROJECT, sessions: [], settings: { managerSessionUid: null, maxNudgeRounds: 2 }, outcomes: [] },
      patch, busy: false, run, close, bots: BOTS,
    } as never)} />);
    await screen.findByLabelText('搜索可绑定会话');
    await screen.findByText('已有甲');
    expect(screen.getByText('已有乙')).toBeTruthy();

    // 多选查找：按目录过滤，清空后仍可多选。
    fireEvent.change(screen.getByLabelText('搜索可绑定会话'), { target: { value: 'work/b' } });
    expect(screen.queryByText('已有甲')).toBeNull();
    expect(screen.getByText('已有乙')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('搜索可绑定会话'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /已有甲/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /已有乙/ }));
    await waitFor(() => expect((screen.getByLabelText('执行模型（可选）') as HTMLSelectElement).options.length).toBeGreaterThan(1));
    fireEvent.change(screen.getByLabelText('执行模型（可选）'), { target: { value: '对话一号' } });
    fireEvent.change(screen.getByLabelText('给智能体的备注'), { target: { value: '绑定后备注' } });
    expect(bindProjectSessions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '绑定所选会话' }));
    await waitFor(() => expect(bindProjectSessions).toHaveBeenCalledTimes(1));
    expect(bindProjectSessions).toHaveBeenCalledWith('p', { hostSessionIds: ['h1', 'h2'], executorModel: '对话一号' });
    await waitFor(() => expect(calls.filter(c => c.url.includes('/rail/notes'))).toHaveLength(2));
    const noteBodies = calls.filter(c => c.url.includes('/rail/notes')).map(c => c.body);
    expect(noteBodies).toEqual([
      { sessionUid: 'u1', title: '给智能体的备注', body: '绑定后备注', shareWithBot: true, syncToLibrary: false },
      { sessionUid: 'u2', title: '给智能体的备注', body: '绑定后备注', shareWithBot: true, syncToLibrary: false },
    ]);
    expect(patch).toHaveBeenCalledWith({ sessions: [boundA, boundB] });
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    // 写后名册以服务端 listProjectSessions 为准：patch 收到的就是本次重取返回的名册快照（非空、非仅绑定返回值）。
    expect(listProjectSessions).toHaveBeenCalledWith('p');
    expect(listedRosters.length).toBeGreaterThan(0);
    expect(listedRosters.at(-1)!.map(s => s.sessionUid)).toEqual(['u1', 'u2']);
    expect(patch.mock.calls.at(-1)?.[0].sessions).toBe(listedRosters.at(-1));

    // 查不到：沿用输入名称打开新建对话框；打开本身不创建，确认后只调用新建接口。
    const quickCallsBefore = calls.filter(c => c.url.includes('/session-quick-create')).length;
    const listCallsBeforeCreate = listProjectSessions.mock.calls.length;
    fireEvent.change(screen.getByLabelText('搜索可绑定会话'), { target: { value: '全新的会话' } });
    fireEvent.click(await screen.findByRole('button', { name: '用「全新的会话」新建并绑定会话' }));
    await screen.findByText('一步新建并绑定项目会话');
    expect((screen.getByLabelText('会话名称') as HTMLInputElement).value).toBe('全新的会话');
    expect(calls.filter(c => c.url.includes('/session-quick-create')).length).toBe(quickCallsBefore);
    fireEvent.change(screen.getByLabelText('给智能体的备注'), { target: { value: '新会话备注' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '开始工作' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await waitFor(() => expect(calls.some(c => c.url.includes('/session-quick-create'))).toBe(true));
    const createCall = calls.find(c => c.url.includes('/session-quick-create'))!;
    expect(createCall.body).toMatchObject({
      title: '全新的会话', role: 'worker', streamId: null, cwd: null,
      initialPrompt: '开始工作', note: '新会话备注',
    });
    expect(createCall.body).not.toHaveProperty('botId');
    await waitFor(() => expect(listProjectSessions).toHaveBeenCalledWith('p'));
    await waitFor(() => expect(listProjectSessions.mock.calls.length).toBeGreaterThan(listCallsBeforeCreate));
    expect(patch).toHaveBeenLastCalledWith({ sessions: [boundA, boundB, newBinding] });
    expect(patch.mock.calls.at(-1)?.[0].sessions).toBe(listedRosters.at(-1));
    expect(bindProjectSessions).toHaveBeenCalledTimes(1);
    fireEvent.click(await screen.findByRole('button', { name: '完成' }));
    await waitFor(() => expect(close).toHaveBeenCalledTimes(2));
  });

  it('高级模式入口在独立编辑器内；静态接入的 SessionLinkForm 正常呈现且不嵌套表单', async () => {
    const p = { ...PROJECT, streams: [{ streamId: 's1', name: '线一', status: 'active' }] } as N1ProjectDetail;
    const s = binding('s1', 'host-s1', '剪辑间');
    const client = {
      listProjects: vi.fn(async () => [p]), getProject: vi.fn(async () => p),
      listProjectSessions: vi.fn(async () => [s]), listOutcomes: vi.fn(async () => []),
      listBots: vi.fn(async () => BOTS), listCandidateSessions: vi.fn(async () => []),
      getProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
      getExecutorCatalog: vi.fn(async () => CATALOG),
    };
    render(<ProjectFollowPage client={client as never} />);
    fireEvent.click(await screen.findByRole('button', { name: '项目会话' }));
    await screen.findByLabelText(/位置与执行代理/);
    const toggle = screen.getByRole('button', { name: '高级模式' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    const panel = await screen.findByTestId('mock-agent-link-panel');
    expect(panel.textContent).toContain('高级编辑会话：s1');
    const region = screen.getByRole('region', { name: '高级模式' });
    expect(region.closest('form')).toBeNull();
    expect(region.contains(panel)).toBe(true);
    expect((screen.getByLabelText(/位置与执行代理/) as HTMLSelectElement).value).not.toBe('');
    expect(screen.getByRole('button', { name: '保存会话设置' })).toBeTruthy();
  });
});
