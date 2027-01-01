// @vitest-environment jsdom
/**
 * m6 · W2 现场设置真实一致性回归（R4-5 / R4-7 / R4-8）。
 *
 * 覆盖：
 *  - 会话归属行内「解绑」紧跟信息簇（行宽上限 920、动作 margin-left 内聚、无 space-between），两步原位确认、取消零请求、在途 loading、失败保留现场可重试；
 *  - 解绑成功才移除会话；「重新绑定」只认真实 bindProjectSessions 成功，失败/未返回目标会话如实报错，绝不本地假撤销；
 *  - 花名册只显示真实岗位标签（项目经理 / 负责人 / 执行成员）与真实负责分组，无假切换胶囊；改岗位走 updateProjectSession，负责人必选活跃分组、转项目经理需交接二次确认；
 *  - 催收与设置只有真实字段（saveProjectSettings），无本地假开关；失败如实报错且不沿用上次「已保存」；
 *  - 添加/新建按钮使用 SVG 加号并 flex 居中对齐（无裸文本 +；挂载真实 UI_PRIMITIVES_CSS / acquireSurfaceStyles 后读 getComputedStyle）；
 *  - 根作用域晴海高饱和 token、无 color-mix、零「工作线」、quick-session 跨端约束保持。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProjectFollowPage from '../src/client/stage-n1/project-follow/index.tsx';
import { SfButton } from '../src/client/components/ui/SfButton.tsx';
import { SfPlusIcon } from '../src/client/components/ui/icons.ts';
import { UI_PRIMITIVES_CSS } from '../src/client/styles/uiPrimitives.ts';
import { acquireSurfaceStyles, releaseSurfaceStyles } from '../src/client/platform/surface-styles.ts';
import type { N1BotOption, N1DeviceGroup, N1ProjectDetail, N1SessionBinding } from '../src/shared/stage-n1-contracts.ts';

const NOW = '2026-12-30T08:00:00Z';

function binding(overrides: Partial<N1SessionBinding> = {}): N1SessionBinding {
  return {
    sessionUid: 's-mix', hostSessionId: 'host-mix', name: '混音间', status: 'idle', botId: 'bot-mix', botName: '录音伙伴',
    roleKey: 'worker', roleLabel: '执行成员', roleTitle: '执行成员', streamId: null, streamName: null,
    locationGroup: 'local', deviceId: null, executorKind: 'dsh', executorModel: '对话一号', shareRule: 'confirm_each',
    membershipId: 'm-mix', ...overrides,
  };
}

const PM = binding({
  sessionUid: 's-pm', hostSessionId: 'host-pm', name: '统筹间', botId: 'bot-pm', botName: '制片',
  roleKey: 'pm', roleLabel: '项目经理', roleTitle: '项目经理', membershipId: 'm-pm',
});
// 真实接口对 leader 的 roleLabel 仍是旧称谓；UI 必须按 roleKey 映射为「负责人」并显示真实分组名。
const LEADER = binding({
  sessionUid: 's-lead', hostSessionId: 'host-lead', name: '设计组', botId: 'bot-lead', botName: '视觉伙伴',
  roleKey: 'leader', roleLabel: '工作线负责人', roleTitle: '工作线负责人', streamId: 'st', streamName: '设计线', membershipId: 'm-lead',
});
const MIX = binding();

function project(): N1ProjectDetail {
  return {
    id: 'p', name: '放映周', description: '', rootPaths: [], archived: false, updatedAt: NOW, sessionCount: 3,
    outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, goalContent: '完成影展提案', goalVersion: 1,
    streams: [{ streamId: 'st', name: '设计线', status: 'active' }, { streamId: 'arch', name: '归档线', status: 'archived' }],
  };
}

const BOTS: N1BotOption[] = [
  { botId: 'bot-mix', name: '录音伙伴', description: null, avatarUrl: null },
  { botId: 'bot-pm', name: '制片', description: null, avatarUrl: null },
  { botId: 'bot-lead', name: '视觉伙伴', description: null, avatarUrl: null },
];

const CATALOG: N1DeviceGroup[] = [{
  group: 'local', deviceId: null, label: '本设备', online: true,
  executors: [{ kind: 'dsh', label: '原生', models: ['对话一号'], available: true }],
}];

function makeClient(options: { sessions?: N1SessionBinding[] } = {}) {
  const all = [...(options.sessions ?? [PM, LEADER, MIX])];
  const state = { sessions: [...all] };
  const p = project();
  const client = {
    listProjects: vi.fn(async () => [p]),
    getProject: vi.fn(async () => p),
    renameProject: vi.fn(async (_id: string, name: string) => ({ ...p, name })),
    archiveProject: vi.fn(async () => {}),
    deleteProject: vi.fn(async () => {}),
    createProject: vi.fn(async (input: { name: string }) => ({ ...p, id: 'new', name: input.name })),
    saveProjectGoal: vi.fn(async () => ({ version: 2 })),
    listProjectResources: vi.fn(async () => []),
    listProjectSessions: vi.fn(async () => state.sessions),
    getExecutorCatalog: vi.fn(async () => CATALOG),
    listBots: vi.fn(async () => BOTS),
    listCandidateSessions: vi.fn(async () => []),
    bindProjectSessions: vi.fn(async (_pid: string, input: { hostSessionIds: string[] }) => {
      const found = all.find(s => s.hostSessionId === input.hostSessionIds[0]);
      if (!found) return [];
      if (!state.sessions.some(s => s.sessionUid === found.sessionUid)) state.sessions = [...state.sessions, found];
      return [found];
    }),
    updateProjectSession: vi.fn(async (_pid: string, uid: string, patch: Partial<N1SessionBinding>) => {
      const base = state.sessions.find(s => s.sessionUid === uid) ?? binding();
      return { ...base, ...patch } as N1SessionBinding;
    }),
    unbindProjectSession: vi.fn(async (_pid: string, uid: string) => {
      state.sessions = state.sessions.filter(s => s.sessionUid !== uid);
    }),
    getProjectSettings: vi.fn(async () => ({ managerSessionUid: 's-pm', maxNudgeRounds: 2 })),
    saveProjectSettings: vi.fn(async (_pid: string, input: { managerSessionUid: string | null; maxNudgeRounds: number }) => input),
    listOutcomes: vi.fn(async () => []),
    createOutcome: vi.fn(),
    updateOutcomeRequirement: vi.fn(),
    pushOutcomeAsk: vi.fn(),
    acceptOutcomeVersion: vi.fn(),
    intakeOutcomeVersion: vi.fn(),
    organizeOutcomeGroups: vi.fn(),
  };
  return { client, state };
}

async function openSessionsDialog(client: ReturnType<typeof makeClient>['client']) {
  render(<ProjectFollowPage client={client as never} />);
  const entry = await screen.findByRole('button', { name: '项目会话' }, { timeout: 15000 });
  fireEvent.click(entry);
  const roster = await screen.findByRole('list', { name: '本现场会话归属' }, { timeout: 15000 });
  return roster;
}

function assertPlusButton(button: HTMLElement, label: string) {
  // 必须在真实挂载位置读取 computed style（脱离 DOM 的元素计算样式会退化为默认值）。
  expect(button.isConnected).toBe(true);
  expect(button.textContent).toBe(label);
  expect(button.textContent).not.toContain('+');
  const svg = button.querySelector('svg');
  expect(svg).toBeTruthy();
  expect(svg!.getAttribute('aria-hidden')).toBe('true');
  const svgStyle = getComputedStyle(svg!);
  expect(svgStyle.display).toBe('block');
  // jsdom 把 flex:none 规范化成 0 0 auto（与浏览器 computed 一致）。
  expect(['none', '0 0 auto']).toContain(svgStyle.flex);

  // 文字必须单独包在 <span> 中且不含 SVG，button 直接子节点里不得有裸文本 label。
  const labelSpan = Array.from(button.querySelectorAll('span')).find(
    el => el.textContent === label && !el.querySelector('svg'),
  );
  expect(labelSpan, `${label} 的文字应单独包裹在 span 中`).toBeTruthy();
  expect(labelSpan!.textContent).toBe(label);
  const bareText = Array.from(button.childNodes)
    .filter(node => node.nodeType === Node.TEXT_NODE)
    .map(node => (node.textContent ?? '').trim())
    .join('');
  expect(bareText).toBe('');

  // 改读挂载真实样式后的 getComputedStyle，不再要求 SfButton 补内联 display/gap/fontSize。
  const style = getComputedStyle(button);
  expect(style.display).toBe('inline-flex');
  expect(style.alignItems).toBe('center');
  expect(style.justifyContent).toBe('center');
  // UI_PRIMITIVES_CSS / 加号专用类给 6px；.pf-root button 容器规则给 8px。均为 ≥6px 的明确 flex 间距。
  expect(['6px', '8px']).toContain(style.gap);
  // 字号遵守 ≥15px 铁律（jsdom 下解析 var() 回退与 --sf-font-* 自定义属性）。
  const fontPx = computedFontSizePx(button);
  expect(Number.isFinite(fontPx)).toBe(true);
  expect(fontPx).toBeGreaterThanOrEqual(15);
}

function computedFontSizePx(el: HTMLElement): number {
  const raw = getComputedStyle(el).fontSize.trim();
  if (raw.endsWith('px')) return Number.parseFloat(raw);
  const varMatch = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)$/.exec(raw);
  if (varMatch) {
    const fromToken = getComputedStyle(el).getPropertyValue(varMatch[1]).trim();
    const candidate = (fromToken || (varMatch[2] ?? '').trim());
    if (candidate.endsWith('px')) return Number.parseFloat(candidate);
  }
  return Number.NaN;
}

beforeEach(() => {
  acquireSurfaceStyles(document);
  const primitivesTag = document.createElement('style');
  primitivesTag.setAttribute('data-test-ui-primitives', '1');
  primitivesTag.textContent = UI_PRIMITIVES_CSS;
  document.head.appendChild(primitivesTag);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  document.querySelectorAll('style[data-test-ui-primitives="1"]').forEach(el => el.remove());
  releaseSurfaceStyles(document);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('m6 W2 · 会话归属与解绑接近性', () => {
  it('信息簇与解绑同排内聚（行宽 ≤920、动作紧随其后），岗位为只读标签而非假胶囊，绑定按钮用 SVG 加号', async () => {
    const { client } = makeClient();
    const roster = await openSessionsDialog(client);
    const rows = within(roster).getAllByRole('listitem');
    expect(rows).toHaveLength(3);
    const mixRow = within(roster).getByText('混音间').closest('li')!;
    // 同一行里既有会话信息（标题 + 真实伙伴名 + 岗位标签），也有贴近的「解绑」动作。
    expect(within(mixRow).getByText('执行成员')).toBeTruthy();
    expect(within(mixRow).getByText(/录音伙伴/)).toBeTruthy();
    expect(within(mixRow).getByRole('button', { name: '解绑' })).toBeTruthy();
    // 成员行没有任何「点一下就改岗位」的假胶囊按钮：岗位只是只读标签。
    for (const label of ['项目经理', '负责人', '执行成员']) {
      expect(within(roster).queryByRole('button', { name: label })).toBeNull();
    }
    expect(within(roster).getAllByRole('button', { name: '解绑' })).toHaveLength(3);
    // 负责人行显示真实负责分组名（来自项目真实分组表），且不出现旧称谓。
    const leadRow = within(roster).getByText('设计组').closest('li')!;
    expect(within(leadRow).getByText('负责人')).toBeTruthy();
    expect(within(leadRow).getByText(/负责分组：设计线/)).toBeTruthy();
    expect(screen.getByRole('dialog').textContent).not.toContain('工作线');
    // 风格契约：内聚而不是把解绑甩到长行最右。
    const css = readFileSync(join(process.cwd(), 'src/client/stage-n1/project-follow/styles.ts'), 'utf8');
    const lineRule = css.match(/\.pf-root \.pf-roster-line\{([^}]*)\}/)?.[1] ?? '';
    const rowRule = css.match(/\.pf-root \.pf-roster-row\{([^}]*)\}/)?.[1] ?? '';
    const actionRule = css.match(/\.pf-root \.pf-roster-actions\{([^}]*)\}/)?.[1] ?? '';
    expect(rowRule).toContain('max-width:920px');
    expect(lineRule).not.toMatch(/justify-content\s*:\s*space-between/);
    expect(actionRule).toContain('flex:none');
    expect(actionRule).toContain('margin-left:8px');
    expect(actionRule).not.toContain('margin-left:auto');
    // 面板上的「绑定会话」按钮：SVG 加号 + 文字居中，无裸文本 +。
    assertPlusButton(screen.getByRole('button', { name: '绑定会话' }), '绑定会话');
  });

  it('点解绑不立即发请求：原地展开行内确认条（不叠新弹窗），取消零调用；确认走真实 unbindProjectSession，在途禁用并显示正在解绑，成功后才移除并可重新绑定', async () => {
    const { client, state } = makeClient();
    const roster = await openSessionsDialog(client);
    const mixRow = within(roster).getByText('混音间').closest('li')!;
    const dialogsBefore = screen.getAllByRole('dialog').length;

    fireEvent.click(within(mixRow).getByRole('button', { name: '解绑' }));
    expect(client.unbindProjectSession).not.toHaveBeenCalled();
    expect(screen.getAllByRole('dialog')).toHaveLength(dialogsBefore);
    expect(within(mixRow).getByText('解除「混音间」与本现场的绑定？解绑后可重新添加绑定。')).toBeTruthy();
    expect(within(mixRow).getByRole('button', { name: '确认解绑' })).toBeTruthy();

    // 取消：零请求，确认条收起，列表原样。
    fireEvent.click(within(mixRow).getByRole('button', { name: '取消' }));
    expect(screen.queryByText(/解除「混音间」与本现场的绑定？/)).toBeNull();
    expect(client.unbindProjectSession).not.toHaveBeenCalled();
    expect(within(roster).getByText('混音间')).toBeTruthy();

    let releaseUnbind!: () => void;
    const unbindGate = new Promise<void>(resolve => { releaseUnbind = resolve; });
    (client.unbindProjectSession as ReturnType<typeof vi.fn>).mockImplementationOnce(async (_pid: string, uid: string) => {
      await unbindGate;
      // 真实后端在 gate 放行后才删除绑定；mock 必须同样更新服务端名册，写后整表重取才看得到真实结果。
      state.sessions = state.sessions.filter(s => s.sessionUid !== uid);
    });
    fireEvent.click(within(mixRow).getByRole('button', { name: '解绑' }));
    fireEvent.click(within(mixRow).getByRole('button', { name: '确认解绑' }));
    await waitFor(() => expect(client.unbindProjectSession).toHaveBeenCalledWith('p', 's-mix'));
    const busyButton = await within(mixRow).findByRole('button', { name: /正在解绑/ }) as HTMLButtonElement;
    expect(busyButton.disabled).toBe(true);
    // 成功返回前绝不先移除现场。
    expect(within(roster).getByText('混音间')).toBeTruthy();
    releaseUnbind();
    await waitFor(() => expect(within(roster).queryByText('混音间')).toBeNull());
    expect(within(roster).getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText(/已解除「混音间」与本现场的绑定/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '重新绑定' })).toBeTruthy();

    // 重新绑定：真实 bindProjectSessions 在途禁用并显示加载，成功后才提示「已重新绑定」并回到列表。
    let releaseBind!: () => void;
    const bindGate = new Promise<void>(resolve => { releaseBind = resolve; });
    (client.bindProjectSessions as ReturnType<typeof vi.fn>).mockImplementationOnce(async (_pid: string, input: { hostSessionIds: string[] }) => {
      await bindGate;
      const bound = [MIX].filter(s => input.hostSessionIds.includes(s.hostSessionId ?? ''));
      // 真实绑定接口会在 gate 放行后把绑定写入服务端名册；写后整表重取必须能看到它。
      for (const row of bound) {
        if (!state.sessions.some(s => s.sessionUid === row.sessionUid)) state.sessions = [...state.sessions, row];
      }
      return bound;
    });
    fireEvent.click(screen.getByRole('button', { name: '重新绑定' }));
    expect((await screen.findByRole('button', { name: /正在重新绑定/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText(/已重新绑定/)).toBeNull();
    releaseBind();
    await waitFor(() => expect(screen.getByText('已重新绑定「混音间」与本现场的归属。')).toBeTruthy());
    expect(client.bindProjectSessions).toHaveBeenCalledWith('p', { hostSessionIds: ['host-mix'] });
    expect(within(roster).getByText('混音间')).toBeTruthy();
  });

  it('解绑失败如实报错并保留现场可重试；重新绑定失败或未返回目标会话时绝不显示已重新绑定；无宿主编号时不放假入口', async () => {
    const { client } = makeClient();
    const roster = await openSessionsDialog(client);
    const mixRow = () => within(roster).getByText('混音间').closest('li')!;
    (client.unbindProjectSession as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('服务暂不可用'));
    fireEvent.click(within(mixRow()).getByRole('button', { name: '解绑' }));
    fireEvent.click(within(mixRow()).getByRole('button', { name: '确认解绑' }));
    const alert = await within(mixRow()).findByRole('alert');
    expect(alert.textContent).toContain('解绑失败');
    expect(alert.textContent).toContain('服务暂不可用');
    expect(within(roster).getByText('混音间')).toBeTruthy();
    expect(screen.queryByText(/已解除「混音间」/)).toBeNull();
    expect(within(mixRow()).getByRole('button', { name: '确认解绑' })).toBeTruthy();
    // 重试成功。
    fireEvent.click(within(mixRow()).getByRole('button', { name: '确认解绑' }));
    await waitFor(() => expect(within(roster).queryByText('混音间')).toBeNull());
    expect(screen.getByText(/已解除「混音间」与本现场的绑定/)).toBeTruthy();

    (client.bindProjectSessions as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('绑定服务不可用'));
    fireEvent.click(screen.getByRole('button', { name: '重新绑定' }));
    const rebindAlert = await screen.findByRole('alert');
    expect(rebindAlert.textContent).toContain('重新绑定失败');
    expect(rebindAlert.textContent).toContain('绑定服务不可用');
    expect(screen.queryByText(/已重新绑定/)).toBeNull();
    expect(within(roster).queryByText('混音间')).toBeNull();

    (client.bindProjectSessions as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      binding({ sessionUid: 's-other', hostSessionId: 'host-other', name: '别的会话' }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: '重新绑定' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('没有找到这个会话'));
    expect(screen.queryByText(/已重新绑定/)).toBeNull();
    expect(within(roster).queryByText('混音间')).toBeNull();

    // 真实接口成功返回目标会话后才提示已重新绑定。
    fireEvent.click(screen.getByRole('button', { name: '重新绑定' }));
    await waitFor(() => expect(screen.getByText('已重新绑定「混音间」与本现场的归属。')).toBeTruthy());
    expect(within(roster).getByText('混音间')).toBeTruthy();

    cleanup();
    const noHost = binding({ sessionUid: 's-nohost', hostSessionId: null, name: '无编号会话', membershipId: 'm-nh' });
    const second = makeClient({ sessions: [PM, noHost] });
    const secondRoster = await openSessionsDialog(second.client);
    const noHostRow = within(secondRoster).getByText('无编号会话').closest('li')!;
    fireEvent.click(within(noHostRow).getByRole('button', { name: '解绑' }));
    fireEvent.click(within(noHostRow).getByRole('button', { name: '确认解绑' }));
    await waitFor(() => expect(within(secondRoster).queryByText('无编号会话')).toBeNull());
    expect(screen.getByText(/已解除「无编号会话」与本现场的绑定/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: '重新绑定' })).toBeNull();
    expect(screen.getByText(/没有可用的宿主会话编号/)).toBeTruthy();
  });
});

describe('m6 W2 · 花名册与设置真实一致性', () => {
  it('花名册改岗位走真实 updateProjectSession：固定三选一岗位，负责人必选活跃负责分组，转项目经理必须交接二次确认', async () => {
    const { client } = makeClient();
    const roster = await openSessionsDialog(client);
    fireEvent.click(within(roster).getByRole('button', { name: /混音间/ }));
    const role = await screen.findByLabelText('项目岗位') as HTMLSelectElement;
    expect(Array.from(role.options).map(o => o.value)).toEqual(['pm', 'leader', 'worker']);
    expect(Array.from(role.options).map(o => o.textContent)).toEqual(['项目经理', '负责人', '执行成员']);
    fireEvent.change(role, { target: { value: 'leader' } });
    expect(screen.getByText(/负责人：负责所选分组的分工、协调与交付推进/)).toBeTruthy();
    const stream = screen.getByLabelText('负责分组') as HTMLSelectElement;
    expect(Array.from(stream.options).map(o => o.textContent)).toContain('设计线');
    expect(Array.from(stream.options).map(o => o.textContent)).not.toContain('归档线');
    const save = screen.getByRole('button', { name: '保存会话设置' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(stream, { target: { value: 'st' } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledWith('p', 's-mix', expect.objectContaining({ role: 'leader', streamId: 'st' })));

    // 全现场已有现任项目经理「统筹间」：转 pm 必须先确认交接，不能本地伪造双 PM。
    fireEvent.change(role, { target: { value: 'pm' } });
    fireEvent.click(screen.getByRole('button', { name: '保存会话设置' }));
    expect(screen.getByText('当前项目经理是「统筹间」，确认交接给该成员？')).toBeTruthy();
    expect(client.updateProjectSession).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '确认交接并保存' }));
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenLastCalledWith(
      'p', 's-mix', expect.objectContaining({ role: 'pm', confirmPmHandover: true }),
    ));
  });

  it('催收与设置只保留真实字段与真实接口，没有本地假开关；保存失败如实报错且不沿用上次「已保存」', async () => {
    const { client } = makeClient();
    render(<ProjectFollowPage client={client as never} />);
    await screen.findByRole('button', { name: '项目会话' }, { timeout: 15000 });
    fireEvent.click(screen.getByText('催收与设置', { selector: 'button' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryAllByRole('checkbox')).toHaveLength(0);
    expect(within(dialog).queryAllByRole('switch')).toHaveLength(0);
    const text = dialog.textContent ?? '';
    expect(text).not.toContain('重要进展提醒我');
    expect(text).not.toContain('自动整理原话进候选资料');
    expect(text).not.toContain('分级授权');
    const manager = within(dialog).getByLabelText(/项目经理兜底会话/) as HTMLSelectElement;
    const rounds = within(dialog).getByLabelText(/自动催收轮数/) as HTMLSelectElement;
    expect(manager.value).toBe('s-pm');
    expect(rounds.value).toBe('2');
    fireEvent.change(rounds, { target: { value: '0' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存设置' }));
    await waitFor(() => expect(client.saveProjectSettings).toHaveBeenCalledWith('p', { managerSessionUid: 's-pm', maxNudgeRounds: 0 }));
    await within(dialog).findByText('催收设置已保存。');
    (client.saveProjectSettings as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('保存服务不可用'));
    fireEvent.click(within(dialog).getByRole('button', { name: '保存设置' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('保存服务不可用');
    expect(within(dialog).queryByText('催收设置已保存。')).toBeNull();
  });

  it('添加/新建按钮使用 SVG 加号并把文字单独包裹：无裸文本 +，图标与文字 flex 居中', async () => {
    const { client } = makeClient();
    render(<ProjectFollowPage client={client as never} />);
    const create = await screen.findByRole('button', { name: '提出成果需求' }, { timeout: 15000 });
    assertPlusButton(create, '提出成果需求');
    fireEvent.click(create);
    const bindExisting = await screen.findByRole('button', { name: '绑定现有会话' });
    const createNew = screen.getByRole('button', { name: '新建会话' });
    assertPlusButton(bindExisting, '绑定现有会话');
    assertPlusButton(createNew, '新建会话');
    // 表单提示也不再出现裸「+ 新建会话」写法。
    expect(screen.queryByText(/\+ 新建会话/)).toBeNull();

    // SfButton 原语精确契约实证：不补任何内联 display/gap/fontSize，仅靠真实挂载的
    // UI_PRIMITIVES_CSS / acquireSurfaceStyles（脱离 .pf-root 容器覆盖）即获得 inline-flex/center/gap:6px/15px。
    const probeHost = document.createElement('div');
    document.body.appendChild(probeHost);
    const probeView = render(
      <SfButton variant="secondary" size="sm" icon={<SfPlusIcon size={16} />}>表面加号原语</SfButton>,
      { container: probeHost },
    );
    const primitiveBtn = probeHost.querySelector('button') as HTMLElement;
    expect(primitiveBtn.style.display).toBe('');
    expect(primitiveBtn.style.fontSize).toBe('');
    expect(primitiveBtn.style.gap).toBe('');
    const primitiveCs = getComputedStyle(primitiveBtn);
    expect(primitiveCs.display).toBe('inline-flex');
    expect(primitiveCs.alignItems).toBe('center');
    expect(primitiveCs.justifyContent).toBe('center');
    expect(primitiveCs.gap).toBe('6px');
    expect(primitiveCs.fontSize).toBe('15px');
    expect(getComputedStyle(primitiveBtn.querySelector('svg')!).display).toBe('block');
    probeView.unmount();
    probeHost.remove();
  });

  it('项目跟进根作用域消费全局 --sf-* 与纸纹、不再固定品牌覆盖；无 color-mix；前台文案零「工作线」；quick-session 跨端约束保持', () => {
    const dir = join(process.cwd(), 'src/client/stage-n1/project-follow');
    const styles = readFileSync(join(dir, 'styles.ts'), 'utf8');
    // 旧断言锁的是写死在 .pf-root 的晴海高饱和覆盖；它们会盖住 theme-store 的自定义主题。
    // 现迁移为全局令牌 + 共享纸纹契约：根只保留 pf 专属视觉变量，不再重绑任何 --sf-*。
    expect(styles).not.toMatch(/--sf-[a-z0-9-]+\s*:/);
    for (const token of [
      '--pf-paper:var(--sf-surface);',
      '--pf-base:var(--sf-bg);',
      '--pf-ink:var(--sf-ink);',
      '--pf-brand:var(--sf-accent);',
      '--pf-line:var(--sf-border);',
      'background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent))',
      '.pf-root[data-harbor=true]{background:var(--folio-fibre, linear-gradient(0deg, transparent, transparent)),linear-gradient(180deg,var(--sky),var(--sf-bg) 55%)}',
    ]) expect(styles).toContain(token);
    // pf 专属艺术色（天空/太阳/潮汐墨/暖纸红线）保留，不随品牌令牌清理误删。
    for (const art of [
      '--tidal-ink:light-dark(#277c86,#134762)',
      '--sun:light-dark(#ffcc78,#ffc36c)',
      '--sky:light-dark(#a1d6db,#183d5c)',
      '--sheet:linear-gradient(180deg,var(--sky),var(--sf-surface) 82%)',
      '.pf-wax{',
      '#a5493b55 24px 25px',
    ]) expect(styles).toContain(art);
    // 旧晴海固定所有权重已退出，不能以注释/字符串残留蒙混。
    for (const fixed of [
      '--sf-bg:light-dark(#F3F7FF,#0B1326)',
      '--sf-accent:light-dark(#0956D6,#5BA0FF)',
      '--sf-btn-primary-bg:light-dark(#0B63F6,#1E6BFF)',
    ]) expect(styles).not.toContain(fixed);
    expect(styles).not.toContain('color-mix(');
    for (const file of ['panels.tsx', 'overview.tsx', 'common.tsx', 'quick-session.tsx', 'index.tsx', 'follow.tsx', 'styles.ts']) {
      const source = readFileSync(join(dir, file), 'utf8');
      expect(source, `${file} 不应出现旧岗位称谓`).not.toContain('工作线');
    }
    for (const file of ['panels.tsx', 'overview.tsx', 'common.tsx', 'quick-session.tsx', 'index.tsx']) {
      const source = readFileSync(join(dir, file), 'utf8');
      expect(source, `${file} 不应出现 <15px 字号`).not.toMatch(/font-size:\s*(?:[1-9]|1[0-4])px/);
      expect(source, `${file} 不应出现 <15px 内联字号`).not.toMatch(/fontSize:\s*(?:[1-9]|1[0-4])(?!\d)/);
    }
    const quick = readFileSync(join(dir, 'quick-session.tsx'), 'utf8');
    expect(quick).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(quick).not.toContain('sfal-panel');
    expect(quick).not.toMatch(/<form[\s>]/);
    expect(quick).toContain('SfDialog');
    expect(quick).toContain('min(860px, 88vh)');
  });
});
