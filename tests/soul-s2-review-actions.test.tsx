// @vitest-environment jsdom
/**
 * S2 深链、保活、快照自动补建与刷新诚实性测试：
 *  - navTarget 深链只在新 seq 到达时处理一次（选中作品/版本或原地滑出侧舱，找不到给「清除筛选查看全部」）；
 *  - K-01：未生成快照的内联文本版本，提交批注前自动补建快照；若后端仍回 409 SNAPSHOT_REQUIRED 自动补建并重试一次；
 *    快照补建失败时给出清晰原因、保留草稿并给「打开来源会话把意见发给伙伴」出路；
 *  - K-09：isActive=false→true 不卸载子树、未提交批注草稿仍在；切走时视频暂停；
 *  - 静默刷新失败保留旧作品并 role="alert" 真实报错。
 */
import { cleanup, configure, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorksPage } from '../src/client/works/index.ts';
import { buildGalleryState, installFetch, renderWithNav } from './soul-s2-harness.tsx';

configure({ asyncUtilTimeout: 4000 });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function cardByOutcome(outcomeId: string): HTMLElement {
  const card = screen
    .getAllByTestId('sfw-work-card')
    .find((item) => item.getAttribute('data-outcome-id') === outcomeId);
  if (!card) throw new Error(`未找到成果卡 ${outcomeId}`);
  return card;
}

describe('深链 navTarget', () => {
  it('1. 新 seq 只处理一次：选中成果/版本进主审片；同 seq 重渲染不重放、切回画廊不被拽回；新 seq 再次定位', async () => {
    installFetch(buildGalleryState());
    const handled = vi.fn();
    const { navigate, rerenderUi } = renderWithNav(
      <WorksPage navTarget={{ artifactId: 'o-img', seq: 1 }} onNavTargetHandled={handled} />,
    );
    await waitFor(() => expect(screen.getByTestId('sfw-review')).toBeTruthy());
    await waitFor(() => expect(handled).toHaveBeenCalledWith(1));
    expect(handled).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('暮色暖灯·诗集封面'));

    // 父级尚未清空 navTarget 时重渲染（同 seq）：不得重放，也不得把用户从画廊拽回审片。
    fireEvent.click(screen.getByTestId('sfw-back-to-gallery'));
    expect(screen.getByTestId('sfw-gallery-wall')).toBeTruthy();
    rerenderUi(<WorksPage navTarget={{ artifactId: 'o-img', seq: 1 }} onNavTargetHandled={handled} />);
    expect(screen.getByTestId('sfw-gallery-wall')).toBeTruthy();
    expect(screen.queryByTestId('sfw-review')).toBeNull();
    expect(handled).toHaveBeenCalledTimes(1);

    // 新 seq 带版本：直接选中该版本。
    rerenderUi(<WorksPage navTarget={{ artifactId: 'o-img', versionId: 'v1', seq: 2 }} onNavTargetHandled={handled} />);
    await waitFor(() => expect(handled).toHaveBeenCalledWith(2));
    await waitFor(() => expect(screen.getByTestId('sfw-review')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('暮色暖灯·初版'));
    const v1Chip = screen
      .getAllByTestId('sfw-version-chip')
      .find((chip) => chip.getAttribute('data-delivery-id') === 'v1')!;
    expect(v1Chip.getAttribute('aria-pressed')).toBe('true');

    // originPanel：留在画廊并原地滑出该作品的来路侧舱。
    rerenderUi(
      <WorksPage navTarget={{ artifactId: 'o-text', seq: 3, originPanel: true }} onNavTargetHandled={handled} />,
    );
    await waitFor(() => expect(handled).toHaveBeenCalledWith(3));
    await waitFor(() =>
      expect(document.querySelector('[data-sf-side-panel="inspect"][data-state="open"]')).toBeTruthy(),
    );
    expect(screen.queryByTestId('sfw-review')).toBeNull();
    expect(screen.getByTestId('sfw-gallery-wall')).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('sfw-origin-summary-note').textContent).toContain('发布文案第一版，先给两段正文。'),
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it('2. 全量找不到目标才提示「未找到该作品」；被筛选挡住时自动清除筛选并打开目标作品', async () => {
    const state = buildGalleryState();
    installFetch(state);
    const handled = vi.fn();
    const { rerenderUi } = renderWithNav(<WorksPage navTarget={{ artifactId: 'o-missing', seq: 1 }} onNavTargetHandled={handled} />);
    await screen.findAllByTestId('sfw-work-card');
    await waitFor(() => expect(handled).toHaveBeenCalledWith(1));
    expect(screen.getByTestId('sfw-nav-notice').textContent).toContain('未找到该作品，可能不在当前筛选范围');
    expect(screen.queryByTestId('sfw-review')).toBeNull();

    // 先按来源「文案现场」+ 类型「文本与方案」筛到只剩 o-text，深链指向被筛掉的 o-img
    // → 新契约：全量 works 里找到它，自动重置两道筛选并直接打开主审片（不再报未找到）。
    cleanup();
    installFetch(buildGalleryState());
    const handled2 = vi.fn();
    const viewer = renderWithNav(<WorksPage onNavTargetHandled={handled2} />);
    await screen.findAllByTestId('sfw-work-card');
    fireEvent.click(
      screen.getAllByTestId('sfw-origin-chip').find((chip) => chip.getAttribute('data-origin') === 'p-copy')!,
    );
    await waitFor(() => expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(1));
    fireEvent.click(
      screen.getAllByTestId('sfw-type-chip').find((chip) => chip.getAttribute('data-type') === 'text')!,
    );
    await waitFor(() => expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(1));
    expect(
      screen.getAllByTestId('sfw-origin-chip').find((chip) => chip.getAttribute('data-origin') === 'p-copy')!.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      screen.getAllByTestId('sfw-type-chip').find((chip) => chip.getAttribute('data-type') === 'text')!.getAttribute('aria-pressed'),
    ).toBe('true');

    viewer.rerenderUi(<WorksPage navTarget={{ artifactId: 'o-img', seq: 5 }} onNavTargetHandled={handled2} />);
    await waitFor(() => expect(handled2).toHaveBeenCalledWith(5));
    await waitFor(() => expect(screen.getByTestId('sfw-review')).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('暮色暖灯·诗集封面'));
    expect(screen.queryByTestId('sfw-nav-notice')).toBeNull();
    expect(
      screen.getAllByTestId('sfw-origin-chip').find((chip) => chip.getAttribute('data-origin') === 'all')!.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      screen.getAllByTestId('sfw-type-chip').find((chip) => chip.getAttribute('data-type') === 'all')!.getAttribute('aria-pressed'),
    ).toBe('true');
    expect(handled2).toHaveBeenCalledTimes(1);
  });
});

describe('K-01 内联文本无快照批注', () => {
  function textWithoutSnapshot() {
    const state = buildGalleryState();
    state.views.t1 = { ...state.views.t1!, snapshot: null, annotations: [] };
    const outcome = state.outcomes['p-copy']![0]!;
    outcome.versions = [{ ...outcome.versions[0]!, snapshot: null, previewKind: 'text' }];
    state.requireSnapshot = true;
    return state;
  }

  it('3. 文本版本无快照：顶部诚实提示 + 提交批注前自动补建快照再发批注（顺序与 body 真断言）', async () => {
    const state = textWithoutSnapshot();
    installFetch(state);
    renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    fireEvent.click(within(cardByOutcome('o-text')).getByTestId('sfw-card-open'));
    const stage = await screen.findByTestId('sfw-stage');
    await waitFor(() => expect(stage.getAttribute('data-mode')).toBe('text'));
    await waitFor(() => expect(screen.getByTestId('sfw-snapshot-bar')).toBeTruthy());
    expect(screen.getByTestId('sfw-snapshot-bar').textContent).toContain('还没有生成不可变快照');

    fireEvent.click(screen.getByTestId('sfw-general-annotate'));
    expect(screen.getByTestId('sfw-composer-title').textContent).toContain('全文');
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '这段正文再收一点' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() => expect(screen.getByTestId('sfw-submit-ok').textContent).toContain('意见已提交'));

    expect(state.snapshots).toEqual(['p-copy:t1']);
    expect(state.annotations).toHaveLength(1);
    expect(state.annotations[0]!.projectId).toBe('p-copy');
    expect(state.annotations[0]!.deliveryId).toBe('t1');
    expect(state.annotations[0]!.body).toBe('这段正文再收一点');
    const anchor = state.annotations[0]!.anchor as { kind: string; start: number; end: number };
    expect(anchor.kind).toBe('text');
    expect(anchor.start).toBe(0);
    expect(anchor.end).toBeGreaterThan(0);

    // 调用顺序：先 POST artifact-snapshots，再 POST artifact-annotations。
    const snapshotIndex = state.calls.findIndex(
      (call) => call.method === 'POST' && call.url === '/superfish/api/n1/projects/p-copy/artifact-snapshots',
    );
    const annotationIndex = state.calls.findIndex(
      (call) => call.method === 'POST' && call.url === '/superfish/api/n1/projects/p-copy/artifact-annotations',
    );
    expect(snapshotIndex).toBeGreaterThanOrEqual(0);
    expect(annotationIndex).toBeGreaterThan(snapshotIndex);
    expect(state.calls[snapshotIndex]!.body).toEqual({ deliveryId: 't1' });
    expect(state.calls[annotationIndex]!.body).toMatchObject({
      deliveryId: 't1',
      body: '这段正文再收一点',
      anchor: { kind: 'text', start: 0 },
    });
    // 刷新后真实视图已有快照：快照条收起，批注进入侧栏。
    await waitFor(() => expect(screen.queryByTestId('sfw-snapshot-bar')).toBeNull());
    expect(screen.getByTestId('sfw-annotations').textContent).toContain('这段正文再收一点');
  });

  it('4. 页面以为已有快照但后端回 409 SNAPSHOT_REQUIRED：自动补建快照并重试批注一次成功', async () => {
    const state = buildGalleryState();
    state.requireSnapshot = true;
    installFetch(state);
    renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    fireEvent.click(within(cardByOutcome('o-text')).getByTestId('sfw-card-open'));
    await screen.findByTestId('sfw-stage');
    expect(screen.queryByTestId('sfw-snapshot-bar')).toBeNull();
    // 模拟服务端快照丢失（前端手里的视图仍是旧的非空快照）。
    state.views.t1 = { ...state.views.t1!, snapshot: null, annotations: [] };

    fireEvent.click(screen.getByTestId('sfw-general-annotate'));
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '冲突后重试成功' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() => expect(screen.getByTestId('sfw-submit-ok').textContent).toContain('意见已提交'));
    expect(state.snapshots).toEqual(['p-copy:t1']);
    const annotationPosts = state.calls.filter(
      (call) => call.method === 'POST' && call.url.endsWith('/artifact-annotations'),
    );
    expect(annotationPosts).toHaveLength(2);
    expect(state.annotations).toHaveLength(1);
    expect(state.annotations[0]!.body).toBe('冲突后重试成功');
    expect(screen.getByTestId('sfw-annotations').textContent).toContain('冲突后重试成功');
  });

  it('5. 快照补建失败：role=alert 清晰原因 + 保留草稿 + 可打开来源会话把意见发给伙伴，不假报已提交', async () => {
    const state = textWithoutSnapshot();
    state.snapshotError = '内联记录暂不支持生成快照';
    installFetch(state);
    const onOpenSession = vi.fn();
    renderWithNav(<WorksPage openSession={onOpenSession} />);
    await screen.findAllByTestId('sfw-work-card');
    fireEvent.click(within(cardByOutcome('o-text')).getByTestId('sfw-card-open'));
    await screen.findByTestId('sfw-stage');
    await waitFor(() => expect(screen.getByTestId('sfw-snapshot-bar')).toBeTruthy());
    fireEvent.click(screen.getByTestId('sfw-general-annotate'));
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '保留这段草稿' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('sfw-composer-error').textContent).toContain('内联记录暂不支持生成快照'),
    );
    const error = screen.getByTestId('sfw-composer-error');
    expect(error.getAttribute('role')).toBe('alert');
    expect(error.textContent).toContain('快照没有生成成功');
    expect(screen.queryByTestId('sfw-submit-ok')).toBeNull();
    expect(state.annotations).toHaveLength(0);
    expect((screen.getByLabelText('批注内容') as HTMLTextAreaElement).value).toBe('保留这段草稿');
    fireEvent.click(screen.getByTestId('sfw-composer-open-session'));
    expect(onOpenSession).toHaveBeenCalledWith('sess-copy');
  });
});

describe('K-09 保活与静默刷新', () => {
  it('6. isActive=false→true 保持子树挂载：未提交批注草稿原样保留，切回后仍在当前审片', async () => {
    const state = buildGalleryState();
    installFetch(state);
    const { rerenderUi } = renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    fireEvent.click(within(cardByOutcome('o-text')).getByTestId('sfw-card-open'));
    await screen.findByTestId('sfw-stage');
    fireEvent.click(screen.getByTestId('sfw-general-annotate'));
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '写到一半的批注' } });
    expect((screen.getByLabelText('批注内容') as HTMLTextAreaElement).value).toBe('写到一半的批注');

    rerenderUi(<WorksPage isActive={false} />);
    expect(screen.getByTestId('sfw-root').getAttribute('data-inactive')).toBe('true');
    expect((screen.getByLabelText('批注内容') as HTMLTextAreaElement).value).toBe('写到一半的批注');

    rerenderUi(<WorksPage isActive />);
    await waitFor(() => expect(screen.getByTestId('sfw-root').getAttribute('data-inactive')).toBeNull());
    expect(screen.getByTestId('sfw-stage-title').textContent).toBe('发布文案正文');
    expect((screen.getByLabelText('批注内容') as HTMLTextAreaElement).value).toBe('写到一半的批注');
  });

  it('7. isActive=false 时视频暂停但子树不卸载', async () => {
    installFetch(buildGalleryState());
    const { rerenderUi } = renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    fireEvent.click(within(cardByOutcome('o-video')).getByTestId('sfw-card-open'));
    await screen.findByTestId('sfw-stage');
    const video = screen.getByTestId('sfw-video') as HTMLVideoElement;
    const pause = vi.fn();
    Object.defineProperty(video, 'pause', { value: pause, configurable: true, writable: true });
    rerenderUi(<WorksPage isActive={false} />);
    await waitFor(() => expect(pause).toHaveBeenCalled());
    expect(screen.getByTestId('sfw-video')).toBeTruthy();
    expect(screen.getByTestId('sfw-root').getAttribute('data-inactive')).toBe('true');
  });

  it('8. 静默刷新失败：role=alert 展示真实原因，旧作品继续可读不白屏；重试成功后提示消失', async () => {
    const state = buildGalleryState();
    installFetch(state);
    renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');

    state.failProjects = '服务暂时不可用';
    fireEvent.click(screen.getByTestId('sfw-refresh'));
    await waitFor(() => expect(screen.getByTestId('sfw-refresh-error')).toBeTruthy());
    const alert = screen.getByTestId('sfw-refresh-error');
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toContain('服务暂时不可用');
    expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(3);

    state.failProjects = null;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    await waitFor(() => expect(screen.queryByTestId('sfw-refresh-error')).toBeNull());
    expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(3);
  });
});

describe('盲审 R1 小修回归（侧舱错误态 / 原话刷新 / 卡片版本一致）', () => {
  it('9. 侧舱说明读取失败：role=alert 真实原因 + 可点重试（不卡在正在读取…）；重试成功显示真实说明', async () => {
    const state = buildGalleryState();
    state.failViewFor = { vv1: '预览服务暂时不可用' };
    installFetch(state);
    renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    fireEvent.click(within(cardByOutcome('o-video')).getByTestId('sfw-card-origin-btn'));
    const panel = document.querySelector<HTMLElement>('[data-sf-side-panel="inspect"][data-state="open"]');
    expect(panel).toBeTruthy();

    const errorBox = await within(panel!).findByTestId('sfw-origin-summary-error');
    expect(errorBox.getAttribute('role')).toBe('alert');
    expect(errorBox.textContent).toContain('预览服务暂时不可用');
    expect(within(panel!).queryByTestId('sfw-origin-summary-loading')).toBeNull();
    expect(within(panel!).queryByTestId('sfw-origin-summary-note')).toBeNull();
    expect(within(panel!).getByText('这一版的说明没有读取成功，暂时无法确认来源会话；请先重试上面的读取。')).toBeTruthy();
    const retry = within(panel!).getByTestId('sfw-origin-view-retry');
    expect(retry.textContent).toContain('重试');

    // 接口恢复 200 后点「重试」：真实重新拉取，说明内容显示、错误条收起。
    state.failViewFor = {};
    fireEvent.click(retry);
    await waitFor(() =>
      expect(within(panel!).getByTestId('sfw-origin-summary-note').textContent).toContain('片头第一版，节拍还在收。'),
    );
    expect(within(panel!).queryByTestId('sfw-origin-summary-error')).toBeNull();
    expect(within(panel!).queryByTestId('sfw-origin-summary-loading')).toBeNull();
    expect(
      state.calls.filter((call) => call.method === 'GET' && call.url.endsWith('/artifact-view/vv1')).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('10. 往来原话可刷新：关闭再重开侧舱自动重拉最新 events[]；侧舱「刷新原话」按钮也能拉到新原话', async () => {
    const state = buildGalleryState();
    installFetch(state);
    renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    const outcomeCalls = (): number =>
      state.calls.filter(
        (call) => call.method === 'GET' && call.url === '/superfish/api/n1/projects/p-sea/outcomes',
      ).length;

    fireEvent.click(within(cardByOutcome('o-img')).getByTestId('sfw-card-origin-btn'));
    await waitFor(() => expect(screen.getAllByTestId('sfw-origin-quote')).toHaveLength(2));
    expect(outcomeCalls()).toBe(1);

    // 服务端新增一条追问原话。
    const seaRecords = state.events['p-sea'] as Array<{
      id: string;
      events: Array<Record<string, unknown>>;
    }>;
    const imgRecord = seaRecords.find((record) => record.id === 'o-img')!;
    imgRecord.events.push({
      id: 'ev-new-1',
      outcomeId: 'o-img',
      kind: 'ask',
      text: '页脚的落款再小一点',
      timecodeSec: null,
      isRevision: true,
      targetSessionUids: ['sess-sea'],
      targetLabels: ['小鲸'],
      deliveryId: null,
      createdAt: '2026-12-30T09:30:00.000Z',
    });

    // 关闭侧舱再重开 → 真正重新 GET /outcomes 并展示新原话。
    const panel = document.querySelector<HTMLElement>('[data-sf-side-panel="inspect"][data-state="open"]')!;
    fireEvent.click(within(panel).getByRole('button', { name: '关闭侧舱' }));
    fireEvent.click(within(cardByOutcome('o-img')).getByTestId('sfw-card-origin-btn'));
    await waitFor(() => expect(outcomeCalls()).toBe(2));
    await waitFor(() => expect(screen.getAllByTestId('sfw-origin-quote')).toHaveLength(3));
    expect(screen.getAllByTestId('sfw-origin-quote')[2]!.textContent).toContain('页脚的落款再小一点');

    // 不关侧舱，直接点「刷新原话」也能拿到最新一条。
    imgRecord.events.push({
      id: 'ev-new-2',
      outcomeId: 'o-img',
      kind: 'requirement',
      text: '灯罩换成暖橙色',
      timecodeSec: null,
      isRevision: null,
      targetSessionUids: [],
      targetLabels: [],
      deliveryId: null,
      createdAt: '2026-12-30T10:00:00.000Z',
    });
    const refreshButton = screen.getByTestId('sfw-origin-outcomes-refresh');
    expect(refreshButton.textContent).toContain('刷新原话');
    fireEvent.click(refreshButton);
    await waitFor(() => expect(outcomeCalls()).toBe(3));
    await waitFor(() => expect(screen.getAllByTestId('sfw-origin-quote')).toHaveLength(4));
    expect(screen.getByTestId('sfw-origin-quotes').textContent).toContain('灯罩换成暖橙色');
  });

  it('11. 拉回现场版本一致：卡片按卡面展示版本、侧舱按侧舱选中版本、主审片按当前舞台版本；关舱不留陈旧选版', async () => {
    installFetch(buildGalleryState());
    const onPull = vi.fn();
    const { navigate } = renderWithNav(<WorksPage onPullToField={onPull} />);
    await screen.findAllByTestId('sfw-work-card');
    const card = cardByOutcome('o-img');
    expect(within(card).getByTestId('sfw-card-version').textContent).toBe('第 2 版');

    // 1) 打开侧舱 → 版本记录里切到 V1 → 侧舱底栏「拉回现场」按侧舱当前选中版本 V1。
    fireEvent.click(within(card).getByTestId('sfw-card-origin-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('sfw-origin-summary-note').textContent).toContain('定稿：提亮纱帘后的海雾。'),
    );
    const panel = document.querySelector<HTMLElement>('[data-sf-side-panel="inspect"][data-state="open"]')!;
    fireEvent.click(within(panel).getByRole('tab', { name: '版本记录' }));
    fireEvent.click(
      within(panel)
        .getAllByTestId('sfw-origin-version-btn')
        .find((button) => button.getAttribute('data-delivery-id') === 'v1')!,
    );
    fireEvent.click(within(panel).getByTestId('sfw-origin-pull'));
    expect(onPull).toHaveBeenNthCalledWith(1, {
      projectKey: 'proj-sea',
      artifactId: 'o-img',
      versionId: 'v1',
    });

    // 2) 关闭侧舱后卡面仍是 V2；点卡片「拉回现场」必须拉回卡面展示的 V2（不是侧舱遗留的 V1）。
    expect(within(card).getByTestId('sfw-card-version').textContent).toBe('第 2 版');
    expect(within(card).getByTestId('sfw-card-title').textContent).toBe('暮色暖灯·诗集封面');
    fireEvent.click(within(card).getByTestId('sfw-card-pull'));
    expect(onPull).toHaveBeenNthCalledWith(2, {
      projectKey: 'proj-sea',
      artifactId: 'o-img',
      versionId: 'v2',
    });
    expect(navigate).not.toHaveBeenCalled();

    // 3) 关闭侧舱后主审片不再残留临时 V1 选择：从卡面展示版本 V2 打开；舞台切到 V1 后「拉回现场」按舞台当前版本 V1。
    fireEvent.click(within(card).getByTestId('sfw-card-open'));
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('暮色暖灯·诗集封面'));
    fireEvent.click(
      screen
        .getAllByTestId('sfw-version-chip')
        .find((chip) => chip.getAttribute('data-delivery-id') === 'v1')!,
    );
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('暮色暖灯·初版'));
    fireEvent.click(screen.getByTestId('sfw-review-pull'));
    expect(onPull).toHaveBeenNthCalledWith(3, {
      projectKey: 'proj-sea',
      artifactId: 'o-img',
      versionId: 'v1',
    });
    expect(navigate).not.toHaveBeenCalled();
  });
});
