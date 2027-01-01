// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProjectFollowPage, { ProjectFollowPage as NamedPage } from '../src/client/stage-n1/project-follow/index.tsx';
import type {
  N1DeviceGroup, N1OutcomeItem, N1OutcomeVersion, N1ProjectDetail, N1SessionBinding,
  N1PushReceipt, StageN1ProjectApiClient,
} from '../src/shared/stage-n1-contracts.ts';

const now = '2026-01-02T12:30:00Z';
function project(id: string, name: string): N1ProjectDetail {
  return { id, name, description: '', rootPaths: [], archived: false, updatedAt: now, sessionCount: 2,
    outcomeCounts: { review: 1, pending: 0, running: 0, blocked: 1, done: 0 }, goalContent: '完成影展提案', goalVersion: 3 };
}
function session(id: string, name: string, botName: string): N1SessionBinding {
  return { sessionUid: id, name, botName, hostSessionId: `host-${id}`, botId: `bot-${id}`, roleTitle: '制作',
    status: 'idle', roleKey: 'worker', locationGroup: 'local', deviceId: null, executorKind: 'dsh',
    executorModel: '对话一号', shareRule: 'confirm_each', membershipId: null };
}
const sessions = [session('pm', '统筹间', '制片'), session('author', '剪辑间', '导演')];
const catalog: N1DeviceGroup[] = [
  { group: 'default', deviceId: null, label: '默认', online: true, executors: [{ kind: 'dsh', label: '原生', models: ['默认模型'], available: true }] },
  { group: 'local', deviceId: null, label: '本设备', online: true, executors: [
    { kind: 'dsh', label: '原生', models: ['对话一号', '对话二号'], available: true },
    { kind: 'codex', label: '代码助手', models: ['开发一号'], available: true },
  ] },
  { group: 'device', deviceId: 'studio', label: '剪辑工作站', online: true, executors: [
    { kind: 'custom', label: '远端助手', models: ['剪辑一号', '剪辑二号'], available: true },
  ] },
];
function version(id: string, overrides: Partial<N1OutcomeVersion> = {}): N1OutcomeVersion {
  return { id, groupId: id, versionLabel: '', title: `文件 ${id}`, summary: '已更新片头', createdAt: now,
    bySessionUid: 'author', byBotName: '导演', byHostSessionId: 'host-author', kind: 'text', uri: `幕起 ${id}`,
    ...overrides };
}
function outcome(overrides: Partial<N1OutcomeItem> = {}): N1OutcomeItem {
  return { id: 'film', projectId: 'p', name: '开场影片', spec: '横屏高清', status: 'review', teamSessionUids: ['author'],
    versions: [version('a')], events: [], deliveryCount: 1, nudgeCount: 0, maxNudgeRounds: 2,
    blockReason: null, progressNote: null, updatedAt: now, ...overrides };
}
const blocked = outcome({ id: 'other', name: '节目单', spec: '折页', status: 'blocked', versions: [], deliveryCount: 0,
  blockReason: '缺排期表', nudgeCount: 2, teamSessionUids: ['author', 'pm'] });
const receipt: N1PushReceipt = {
  requestedCount: 1, confirmedRunningCount: 0, queuedUnconfirmedCount: 1, failedCount: 0,
  perSession: [{ sessionUid: 'author', status: 'queued_unconfirmed', message: '已入队' }], honestSummary: '已送达，暂未确认开跑',
};
function fake(first = outcome()): StageN1ProjectApiClient {
  const p = project('p', '放映周');
  const other = project('q', '沙龙');
  const settings = { managerSessionUid: 'pm', maxNudgeRounds: 2 };
  // 模拟服务端真实名册：绑定/解绑写接口同步更新名册，供写后 listProjectSessions 整表重读取服务端真相。
  let roster = sessions;
  return {
    listProjects: vi.fn(async () => [p, other]), getProject: vi.fn(async id => id === 'p' ? p : other),
    renameProject: vi.fn(async (_, name) => ({ ...p, name })), archiveProject: vi.fn(async () => {}), deleteProject: vi.fn(async () => {}),
    createProject: vi.fn(async input => project('new', input.name)), saveProjectGoal: vi.fn(async () => ({ version: 4 })),
    listProjectResources: vi.fn(async () => [{ id: 'r', kind: '链接', title: '影展说明', location: 'https://example.org/details', note: '资料' }]),
    listProjectSessions: vi.fn(async () => roster), getExecutorCatalog: vi.fn(async () => catalog),
    listBots: vi.fn(async () => sessions.map(s => ({ botId: s.botId!, name: s.botName!, description: null, avatarUrl: null }))),
    listCandidateSessions: vi.fn(async () => ['甲', '乙'].map(title => ({ hostSessionId: title, title, cwd: '', updatedAt: null }))),
    bindProjectSessions: vi.fn(async (_pid, input) => {
      const bound = input.hostSessionIds.length ? [session('added', '混音间', '录音')] : [];
      roster = [...roster.filter(s => s.sessionUid !== 'added'), ...bound];
      return bound;
    }),
    updateProjectSession: vi.fn(async (_, id, patch) => ({ ...sessions.find(s => s.sessionUid === id)!, ...patch })),
    unbindProjectSession: vi.fn(async (_pid, uid) => { roster = roster.filter(s => s.sessionUid !== uid); }),
    getProjectSettings: vi.fn(async () => settings),
    saveProjectSettings: vi.fn(async (_, input) => input), listOutcomes: vi.fn(async id => id === 'p' ? [first, blocked] : []),
    createOutcome: vi.fn(async (_, input) => outcome({ id: 'new', versions: [], ...input })),
    updateOutcomeRequirement: vi.fn(async (_, input) => ({ ...first, ...input })),
    pushOutcomeAsk: vi.fn(async () => ({ outcome: first, receipt })),
    acceptOutcomeVersion: vi.fn(async () => ({ ...first, status: 'done' as const })),
    intakeOutcomeVersion: vi.fn(async (_, input) => ({ ...first, versions: [...first.versions, version('new', { title: input.title, uri: input.content })] })),
    organizeOutcomeGroups: vi.fn(async () => first),
  };
}
// Use the literal action on plain text buttons; reserve full role/name queries
// for composite buttons (icons, counts, hidden siblings and accessible labels).
function button(name: string | RegExp) {
  if (typeof name === 'string') {
    const found = screen.queryAllByText(name, { selector: 'button' }).filter(el => !el.closest('[hidden]'));
    if (found.length === 1) return found[0];
  }
  return screen.getByRole('button', { name });
}
const click = (name: string | RegExp) => fireEvent.click(button(name));
const field = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement;
const fill = (label: string | RegExp, value: string) => fireEvent.change(field(label), { target: { value } });
const ask = (text: string) => fill('问题或修改意见', text);
const check = (name: string | RegExp) => {
  const picker = name instanceof RegExp ? screen.queryByRole('button', { name: /^选择收件人/ }) : null;
  if (picker && name instanceof RegExp && picker.getAttribute("aria-expanded") === "false") fireEvent.click(picker);
  return screen.getByRole('checkbox', { name }) as HTMLInputElement;
};
async function mount(client = fake()) {
  render(<ProjectFollowPage client={client} />);
  await screen.findByText('开场影片', undefined, { timeout: 15000 });
  return client;
}
async function follow(first = outcome()) {
  const client = await mount(fake(first));
  click(/跟进 开场影片/);
  return client;
}
async function editSession() {
  const client = await mount();
  click('项目会话');
  click(/剪辑间/);
  await screen.findByLabelText(/位置与执行代理/);
  return client;
}
function chooseRoute(text: string) {
  const option = screen.getByRole('option', { name: text }) as HTMLOptionElement;
  fill(/位置与执行代理/, option.value);
}
beforeEach(() => {
  // jsdom does not implement media playback; keep mount/unmount pause() silent and deterministic.
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('项目跟进 · 总览优先', () => {
  it('默认读取全项目，不自动进入单件预览；展示作品、等待态与受阻原因', async () => {
    const client = await mount();
    expect(ProjectFollowPage).toBe(NamedPage);
    expect(client.listOutcomes).toHaveBeenCalledWith('p');
    expect(screen.getByText('幕起 a')).toBeTruthy();
    expect(screen.getByText('等待首次交付')).toBeTruthy();
    expect(screen.getByText('缺排期表')).toBeTruthy();
    expect(screen.queryByLabelText('问题或修改意见')).toBeNull();
    expect(button(/待你看 1/)).toBeTruthy();
  });
  it('筛选和搜索共同生效，返回总览时保留现场', async () => {
    await mount(); click(/^受阻/); fill('搜索成果', '横屏');
    expect(screen.queryByRole('button', { name: /跟进 / })).toBeNull();
    fill('搜索成果', '折页'); click(/跟进 节目单/);
    expect(screen.getByText('已自动催收 2 / 2 次')).toBeTruthy();
    expect(check(/导演/).checked && check(/制片/).checked).toBe(true);
    click('返回成果总览');
    expect(field('搜索成果').value).toBe('折页');
    expect(screen.queryByRole('button', { name: /跟进 开场影片/ })).toBeNull();
  });
  it('创建需求只提交勾选的负责会话', async () => {
    const client = await mount(); click('提出成果需求'); fill('成果名称', ' 场刊 '); fill('交付要求与验收约定', '印刷版');
    fireEvent.click(check(/导演/)); click('创建需求');
    await screen.findByText('场刊');
    expect(button(/跟进 场刊/)).toBeTruthy();
    expect(client.createOutcome).toHaveBeenCalledWith('p', { name: '场刊', spec: '印刷版', teamSessionUids: ['author'] });
  });
  it('指定初始项目，切换项目不沿用前一个项目的数据', async () => {
    const client = fake(); render(<ProjectFollowPage client={client} initialProjectId="q" />);
    await screen.findByText('还没有成果需求'); click('切换项目'); fill('搜索项目', '放映'); click('放映周');
    await screen.findByText('开场影片', undefined, { timeout: 15000 });
    expect(button(/跟进 开场影片/)).toBeTruthy();
    expect(client.listOutcomes).toHaveBeenNthCalledWith(1, 'q'); expect(client.listOutcomes).toHaveBeenNthCalledWith(2, 'p');
  });
  it('进入项目不静默访问第三方图片，主动预览后才取图', async () => {
    const uri='https://example.org/exhibition.webp';
    await mount(fake(outcome({versions:[version('art',{kind:'image',uri})]})));
    const remote=()=>document.querySelector('img[src="'+uri+'"]');
    expect(remote()).toBeNull();
    click(/预览 开场影片/);
    expect(remote()?.getAttribute('referrerpolicy')).toBe('no-referrer');
  });
  it('在工坊翻看并列交付，进入跟进时沿用正在看的版本和收件人', async () => {
    await mount(fake(outcome({versions:[version('a'),version('b',{groupId:'a',bySessionUid:'pm'})]})));
    click(/预览 开场影片/);
    fill('预览交付版本','a');
    click('追问与定稿');
    expect(check(/导演/).checked).toBe(true);
    expect(check(/制片/).checked).toBe(false);
    expect(screen.getByText('关于 【第 1 版 · 方案 A · 文件 a】')).toBeTruthy();
    click('返回成果总览');
    expect(field('预览交付版本').value).toBe('a');
    fireEvent.keyDown(button(/预览 开场影片/), {key:'Escape'});
    expect(screen.queryByLabelText('预览交付版本')).toBeNull();
  });
  it('置顶并不切走当前工作，下一次优先进入置顶项目', async () => {
    const memory=new Map<string,string>();
    vi.stubGlobal('localStorage', {
      getItem: (key:string)=>memory.get(key) ?? null,
      setItem: (key:string,value:string)=>memory.set(key,value),
      removeItem: (key:string)=>memory.delete(key),
    });
    try {
      const client=await mount();
      click('切换项目'); click('置顶 沙龙');
      expect(button(/跟进 开场影片/)).toBeTruthy();
      cleanup();
      render(<ProjectFollowPage client={client}/>);
      await screen.findByText('还没有成果需求');
      expect(client.listOutcomes).toHaveBeenLastCalledWith('q');
    } finally {localStorage.removeItem('sf3.project.pins');}
  });
  it('读取失败可重试，空项目列表可创建首个项目', async () => {
    const client = fake(); vi.mocked(client.listProjects).mockRejectedValueOnce(new Error('读取超时')).mockResolvedValueOnce([]);
    render(<ProjectFollowPage client={client} />);
    await screen.findByRole('alert'); click('重试'); await screen.findByText('还没有进行中的项目');
    click('新建项目'); fill('项目名称', '新展览'); click('创建项目');
    await waitFor(() => expect(client.getProject).toHaveBeenCalledWith('new'));
    expect(client.createProject).toHaveBeenCalledWith({ name: '新展览' });
  });
  it('改名、归档、恢复与删除使用各自项目编号且删除前确认', async () => {
    const client = await mount(); click('切换项目'); click('重命名 放映周'); fill('修改项目名称', '放映月'); click('保存');
    await screen.findByRole("button",{name:"重命名 放映月"}); expect(client.renameProject).toHaveBeenCalledWith('p', '放映月');
    fill('搜索项目', '沙龙'); click('归档'); click('确认归档');
    await screen.findByText('没有匹配的项目。'); click('已归档'); click('恢复'); click('确认恢复');
    await screen.findByText('还没有成果需求'); expect(client.archiveProject).toHaveBeenLastCalledWith('q', false);
    click('切换项目'); fill('搜索项目', '沙龙'); click('删除');
    expect(screen.getByText(/不删除会话和文件/)).toBeTruthy(); expect(client.deleteProject).not.toHaveBeenCalled(); click('确认删除');
    await screen.findByText('开场影片', undefined, { timeout: 15000 });
    expect(button(/跟进 开场影片/)).toBeTruthy(); expect(client.deleteProject).toHaveBeenCalledWith('q');
  });
});

describe('作品与常驻追问', () => {
  it('默认勾选交付会话，允许只问进展，不以入队代替开跑', async () => {
    const client = await follow();
    expect(screen.queryByRole('dialog')).toBeNull(); expect(screen.getByRole('article')).toBeTruthy();
    expect(check(/导演/).checked).toBe(true); expect(check(/制片/).checked).toBe(false);
    expect(check('要求交出新一版').checked).toBe(true); fireEvent.click(check('要求交出新一版'));
    ask('进展如何？'); click('推送'); await screen.findByText(receipt.honestSummary);
    expect(client.pushOutcomeAsk).toHaveBeenCalledWith('film', { text: '进展如何？', targetSessionUids: ['author'], isRevision: false });
    expect(button('定稿这版')).toBeTruthy();
  });
  it('原作者已解绑时只选项目经理；无正文或无收件人不可推送', async () => {
    await follow(outcome({ versions: [version('a', { bySessionUid: 'former' })] }));
    expect(check(/制片/).checked).toBe(true); expect(check(/导演/).checked).toBe(false);
    expect(button('推送').hasAttribute('disabled')).toBe(true); ask('请重做'); fireEvent.click(check(/制片/));
    expect(button('推送').hasAttribute('disabled')).toBe(true);
  });
  it('要求新版可加选收件人；部分失败只向失败会话保留待发草稿', async () => {
    const client = await follow();
    vi.mocked(client.pushOutcomeAsk).mockResolvedValueOnce({ outcome: outcome({ status: 'running' }), receipt: { ...receipt,
      requestedCount: 2, failedCount: 1, honestSummary: '一份入队，一份投递失败',
      perSession: [...receipt.perSession, { sessionUid: 'pm', status: 'failed', message: '失败' }],
    } });
    ask('加上片名'); fireEvent.click(check(/制片/)); click('推送'); await screen.findByText('一份入队，一份投递失败');
    expect(client.pushOutcomeAsk).toHaveBeenCalledWith('film', { text: '加上片名', targetSessionUids: ['author', 'pm'], isRevision: true });
    expect(check(/制片/).checked).toBe(true); expect(check(/导演/).checked).toBe(false);
    expect(field('问题或修改意见').value).toBe('加上片名');
  });
  it.each(['video', 'audio'] as const)('读取 %s 点击当下的真实播放位置，并随追问提交', async kind => {
    const client = await follow(outcome({ versions: [version('v', { kind, uri: 'https://example.org/clip' })] }));
    const player = (await screen.findByLabelText('文件 v', undefined, { timeout: 15000 })) as HTMLMediaElement;
    expect(player.controls).toBe(true); player.currentTime = 18.4; fireEvent.timeUpdate(player);
    click(/带上当前播放位置/); player.currentTime = 41; fireEvent.timeUpdate(player);
    expect(button('移除时间标记').textContent).toContain('18.4'); ask('这里节奏慢一些'); click('推送');
    await screen.findByText(receipt.honestSummary, undefined, { timeout: 15000 });
    expect(client.pushOutcomeAsk).toHaveBeenCalledWith('film', expect.objectContaining({ timecodeSec: 18.4 }));
  });
  it('已接入预览流的本地媒体路径可正常加载播放并支持时间标记', async () => {
    await follow(outcome({ versions: [version('local', { kind: 'video', uri: 'C:\\art\\clip.mp4' })] }));
    const player = (await screen.findByLabelText('文件 local', undefined, { timeout: 15000 })) as HTMLMediaElement;
    expect(player.getAttribute('src')).toContain('/superfish/api/n1/file?path=');
    expect(player.controls).toBe(true);
    expect(button(/带上当前播放位置/).hasAttribute('disabled')).toBe(false);
  });
  it('非标准地址不冒充可访问网址并保留复制回退', async () => {
    await follow(outcome({ versions: [version('bad', { kind: 'video', uri: 'not-a-valid-path-or-url' })] }));
    expect(button('复制地址')).toBeTruthy();
    expect(screen.queryByText(/带上当前播放位置/)).toBeNull();
  });
  it('追问较早方案时，发送界面已明示的版本、方案与文件名', async () => {
    const client = await follow(outcome({ versions: [version('a'), version('b', { groupId: 'a' }), version('c')] }));
    click('第 1 版'); click('方案 B'); ask('保留这一版');
    expect(screen.getByText('关于 【第 1 版 · 方案 B · 文件 b】')).toBeTruthy();
    click('推送'); await screen.findByText(receipt.honestSummary);
    expect(client.pushOutcomeAsk).toHaveBeenCalledWith('film', {
      text: '【第 1 版 · 方案 B · 文件 b】\n保留这一版', targetSessionUids: ['author'], isRevision: true,
    });
  });
  it('按首次出现的组分版，方案并列，草稿按单份交付隔离并保留', async () => {
    const client = await follow(outcome({ versions: [version('a'), version('b'), version('c', { groupId: 'b', bySessionUid: 'pm' })] }));
    ask('只改结尾'); click('方案 A'); expect(field('问题或修改意见').value).toBe(''); expect(check(/导演/).checked).toBe(true);
    ask('补入镜头'); click('并排对比'); expect(screen.getAllByRole('article')).toHaveLength(2);
    click('方案 B'); expect(field('问题或修改意见').value).toBe('只改结尾'); expect(check(/制片/).checked).toBe(true);
    click('第 1 版'); expect(screen.getByRole('article').textContent).toBe('幕起 a');
    click('第 2 版'); expect(field('问题或修改意见').value).toBe('补入镜头');
    click('按先后顺序排'); await waitFor(() => expect(button('并排作方案对比').hasAttribute('disabled')).toBe(false));
    click('并排作方案对比'); await waitFor(() => expect(client.organizeOutcomeGroups).toHaveBeenLastCalledWith('film', { mode: 'parallel' }));
    expect(client.organizeOutcomeGroups).toHaveBeenNthCalledWith(1, 'film', { mode: 'linear' });
  });
  it('从交付记录回到对应版本并定稿，不误选最新交付', async () => {
    const client = await follow(outcome({ versions: [version('a'), version('b')], events: [{ id: 'event', kind: 'delivery', outcomeId: 'film',
      deliveryId: 'a', text: '送审', createdAt: now, timecodeSec: null, isRevision: null, targetLabels: ['剪辑间'], targetSessionUids: ['author'] }] }));
    fireEvent.click(screen.getByText(/跟进记录/)); click('查看第 1 版'); click('定稿这版');
    await waitFor(() => expect(screen.queryByRole('button', { name: '定稿这版' })).toBeNull());
    expect(client.acceptOutcomeVersion).toHaveBeenCalledWith('film', 'a');
  });
  it('可就地改需求并手动收录文稿，收录后选中新版', async () => {
    const client = await follow(); click('编辑需求'); fill('交付要求与验收约定', '竖屏'); click('保存需求');
    await screen.findByText('竖屏'); expect(client.updateOutcomeRequirement).toHaveBeenCalledWith('film', expect.objectContaining({ spec: '竖屏' }));
    click('收进成果'); fill('交付标题', '旁白'); fill('正文、链接或路径', '开场致辞'); fill(/来源会话/, 'pm'); click('确认收进');
    await waitFor(() => expect(screen.getByRole('article').textContent).toBe('开场致辞'));
    expect(client.intakeOutcomeVersion).toHaveBeenCalledWith('film', { title: '旁白', kind: 'text', content: '开场致辞', fromSessionUid: 'pm' });
  });
  it('推送失败保留草稿，禁止自动重发', async () => {
    const client = await follow(); vi.mocked(client.pushOutcomeAsk).mockRejectedValueOnce(new Error('服务暂不可用'));
    ask('替换尾帧'); click('推送'); await screen.findByRole('alert');
    expect(field('问题或修改意见').value).toBe('替换尾帧'); expect(client.pushOutcomeAsk).toHaveBeenCalledTimes(1);
  });
  it('支持图片放大与关闭，路径不冒充可访问的网址', async () => {
    await follow(outcome({ versions: [version('a', { kind: 'file', uri: 'C:\\art\\clip.mp4' }), version('b', { kind: 'image', uri: 'https://example.org/art.png' })] }));
    const zoom = screen.getByRole('button', { name: '放大查看 文件 b' });
    click(/放大查看/);
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('img')).toBeTruthy();
    click('关闭大图');
    // 关闭后焦点归还触发按钮，且隐藏浮卡里的图片节点不常驻 DOM。
    expect(document.activeElement).toBe(zoom);
    expect(dialog.querySelector('img')).toBeNull();
    expect(dialog.hasAttribute('open')).toBe(false);
    click('第 1 版');
    expect(screen.getByText('C:\\art\\clip.mp4')).toBeTruthy(); expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('项目侧栏', () => {
  it('目标直接保存并显示版本，项目资料改为打开资料管理弹窗（不再读旧 Resources）', async () => {
    const client = await mount(); click('项目目标'); fill('目标正文', '制作影集'); click('保存目标');
    await screen.findByText('第 4 版已生效'); expect(client.saveProjectGoal).toHaveBeenCalledWith('p', '制作影集');
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200,
      text: async () => JSON.stringify({ ok: true, data: { items: [], projects: [], members: [], supported: true, sources: [] }, error: null, meta: { ts: '', durationMs: 0 } }) })));
    click('项目资料'); expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.getByRole('dialog').textContent).toContain('项目资料');
    expect(client.listProjectResources).not.toHaveBeenCalled();
  });
  it('位置分组与执行模型联动，切换代理不保留无效模型', async () => {
    await editSession();
    const options = field(/位置与执行代理/).querySelectorAll('optgroup');
    expect(Array.from(options).map(o => o.label)).toEqual(['默认', '本设备', '剪辑工作站']);
    expect(screen.queryByLabelText(/远端可用资料/)).toBeNull(); chooseRoute('本设备 · 代码助手');
    expect(field(/^执行模型/).value).toBe('开发一号'); expect(screen.queryByRole('option', { name: '对话一号' })).toBeNull();
  });
  it('仅远端显示三级授权，切换设备重置授权，保存真实四件套', async () => {
    const client = await editSession(); chooseRoute('剪辑工作站 · 远端助手');
    expect(within(field(/远端可用资料/)).getAllByRole('option')).toHaveLength(3);
    fill(/远端可用资料/, 'selected_only'); chooseRoute('本设备 · 原生'); expect(screen.queryByLabelText(/远端可用资料/)).toBeNull();
    chooseRoute('剪辑工作站 · 远端助手'); expect(field(/远端可用资料/).value).toBe('confirm_each');
    expect(screen.queryByLabelText('角色头衔')).toBeNull();
    expect(screen.getByLabelText('项目岗位')).toBeTruthy();
    fill(/^执行模型/, '剪辑二号'); fill(/远端可用资料/, 'none'); fill(/伙伴 BOT/, 'bot-pm'); fill(/项目岗位/, 'worker'); click('保存会话设置');
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledWith('p', 'author', {
      locationGroup: 'device', deviceId: 'studio', executorKind: 'custom', executorModel: '剪辑二号', shareRule: 'none', botId: 'bot-pm',
      role: 'worker', streamId: null,
    }));
  });
  it('候选多选绑定，解绑需再次确认', async () => {
    const client = await mount(); click('项目会话'); click('绑定会话'); await screen.findByText('甲');
    // 新候选提交前搜索交互：按搜索词过滤候选列表，清空搜索后恢复多选。
    const candidateSearch = screen.getByLabelText('搜索可绑定会话') as HTMLInputElement;
    fireEvent.change(candidateSearch, { target: { value: '甲' } });
    expect(check('甲')).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: '乙' })).toBeNull();
    fireEvent.change(candidateSearch, { target: { value: '' } });
    expect(check('乙')).toBeTruthy();
    // 保留原候选多选与精确绑定参数断言。
    fireEvent.click(check('甲')); fireEvent.click(check('乙')); click('绑定所选会话'); await screen.findByText('混音间');
    expect(client.bindProjectSessions).toHaveBeenCalledWith('p', { hostSessionIds: ['甲', '乙'] });
    // 新名册搜索交互实测：搜索「混音」筛出刚绑定的「混音间」，清空后回完整名册做解绑确认。
    const rosterSearch = screen.getByLabelText('搜索项目会话') as HTMLInputElement;
    fireEvent.change(rosterSearch, { target: { value: '混音' } });
    const roster = screen.getByRole('list', { name: '本现场会话归属' });
    expect(within(roster).getByText('混音间')).toBeTruthy();
    expect(within(roster).queryByText('统筹间')).toBeNull();
    fireEvent.change(rosterSearch, { target: { value: '' } });
    const addedRow = within(roster).getByText('混音间').closest('li')!;
    fireEvent.click(within(addedRow).getByRole('button', { name: '解绑' }));
    expect(client.unbindProjectSession).not.toHaveBeenCalled();
    expect(within(addedRow).getByText('解除「混音间」与本现场的绑定？解绑后可重新添加绑定。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认解绑' }));
    await waitFor(() => expect(screen.queryByText('混音间')).toBeNull());
    expect(client.unbindProjectSession).toHaveBeenCalledWith('p', 'added');
    expect(screen.getByRole('button', { name: '重新绑定' })).toBeTruthy();
  });
  it('催收可关闭，兜底会话和轮数一起保存', async () => {
    const client = fake();
    vi.mocked(client.listProjectSessions).mockResolvedValue(sessions.map(s => s.sessionUid === 'author'
      ? { ...s, roleKey: 'pm', roleLabel: '项目经理', roleTitle: '项目经理' } : s));
    await mount(client); click('催收与设置');
    expect(screen.getByText(/仅可选现任项目经理/)).toBeTruthy();
    fill(/项目经理兜底会话/, 'author'); fill(/自动催收轮数/, '0'); click('保存设置');
    await screen.findByText('催收设置已保存。'); expect(client.saveProjectSettings).toHaveBeenCalledWith('p', { managerSessionUid: 'author', maxNudgeRounds: 0 });
  });
});
