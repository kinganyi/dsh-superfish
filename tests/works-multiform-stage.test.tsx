// @vitest-environment jsdom
/**
 * W5 作品多形态默认预设测试：
 * - `resolveWorkPresentation` 覆盖全部 11 种真实 W3PreviewKind + metadata_fallback 无 notice 兜底 +
 *   裸链接字符串（单 URL / 独立标题区分）；
 * - `WorksStage` 的默认交互：非原生 notice 原样显著展示、裸链接紧凑卡片结构内聚、
 *   网址卡无 iframe 且 target/rel 正确、复制未点不显示已复制且 resolve 才显示、
 *   视频先暂停再按 currentTime 四舍五入到秒生成 time 锚点、音频时间锚点、
 *   图片框选 rect 锚点 / Esc 取消 / 适配与 100% 切换、文本未选中与选中批注、
 *   空快照无假按钮 / 有真实回调才调用并展示错误、PDF 外部地址不内嵌 / 同源可展开、
 *   表格切换、压缩包目录、已有批注状态标签、统一批注回调无回调时的诚实提示。
 */
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WorksStage,
  resolveWorkPresentation,
  type W3AnnotationView,
  type W3ArtifactVersionRow,
  type W3PreviewKind,
  type W3PreviewPayload,
} from '../src/client/works/index.ts';

// 高负载（并行构建/其它测试同时跑）时放宽异步查询等待，避免 1s 默认值造成偶发抖动。
configure({ asyncUtilTimeout: 4000 });

function payload(
  over: Partial<W3PreviewPayload> & { readonly kind: W3PreviewKind },
): W3PreviewPayload {
  return { previewQuality: 'native', notice: null, ...over };
}

function makeAnnotation(over: Partial<W3AnnotationView> = {}): W3AnnotationView {
  return {
    annotationId: 'ann-1',
    deliveryId: 'd1',
    snapshotSha256: 'a'.repeat(64),
    anchor: { kind: 'time', seconds: 12 },
    body: '这里的节奏可以再快一点',
    actor: 'owner',
    createdAt: '2026-12-30T08:00:00.000Z',
    verdict: 'pending',
    verdictNote: null,
    reviewedBy: null,
    reviewedAt: null,
    adoptedInDeliveryId: null,
    attribution: null,
    adoption: { state: 'open', label: '待处理', adoptedVersionLabel: null },
    ...over,
  };
}

function makeVersion(over: Partial<W3ArtifactVersionRow> = {}): W3ArtifactVersionRow {
  return {
    deliveryId: 'd1',
    groupId: 'g1',
    versionLabel: '第 1 版',
    kind: 'link',
    title: '参考链接',
    createdAt: '2026-12-30T08:00:00.000Z',
    byBotName: '小鲸',
    bySessionUid: null,
    ordinal: 1,
    accepted: false,
    snapshot: null,
    previewKind: 'link',
    ...over,
  };
}

function stubClipboard(writeText: ReturnType<typeof vi.fn>): void {
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true,
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('resolveWorkPresentation 多形态默认预设', () => {
  it('1. 对全部 11 种真实 W3PreviewKind 给出正确 mode', () => {
    const cases: Array<[W3PreviewPayload, string]> = [
      [payload({ kind: 'text', text: '一段普通正文' }), 'text'],
      [payload({ kind: 'image', url: '/x.webp', width: 800, height: 600, format: 'webp' }), 'image'],
      [payload({ kind: 'video', url: '/x.mp4', durationSeconds: 5, format: 'mp4' }), 'video'],
      [payload({ kind: 'audio', url: '/x.mp3', durationSeconds: 9, format: 'mp3' }), 'audio'],
      [payload({ kind: 'spreadsheet', sheets: [{ name: 'Sheet1', cells: [{ ref: 'A1', value: 'x' }] }] }), 'spreadsheet'],
      [payload({ kind: 'pdf', url: '/x.pdf', pageCount: 3, title: '报告' }), 'pdf'],
      [payload({ kind: 'archive', entryCount: 2, tree: [{ name: 'a.txt', size: 10 }] }), 'archive'],
      [payload({ kind: 'link', url: 'https://example.com/x', host: 'example.com', origin: 'https://example.com', protocol: 'https:' }), 'link'],
      [payload({ kind: 'office', paragraphs: ['第一段'], note: '正文预览（排版以 Office 打开为准）' }), 'office'],
      [payload({
        kind: 'fallback',
        previewQuality: 'metadata_fallback',
        notice: '基础预览（元信息兜底）：该文件没有原生渲染，仅展示文件元信息，不是完整内容预览。',
        fileName: 'model.bin',
        sizeBytes: 2048,
        sha256: 'a'.repeat(64),
      }), 'metadata-fallback'],
      [payload({ kind: 'none', previewQuality: 'none', notice: '该版本还没有不可变快照，请先生成快照再预览。' }), 'empty-snapshot'],
    ];
    for (const [preview, mode] of cases) {
      expect(resolveWorkPresentation({ preview, title: '我的作品' }).mode).toBe(mode);
    }
    expect(cases).toHaveLength(11);
  });

  it('2. previewQuality 优先：metadata_fallback 无 notice 时给出诚实兜底说明，none 落空快照', () => {
    const noNotice = resolveWorkPresentation({
      preview: payload({
        kind: 'fallback',
        previewQuality: 'metadata_fallback',
        notice: null,
        fileName: 'x.bin',
        sizeBytes: 10,
      }),
    });
    expect(noNotice.mode).toBe('metadata-fallback');
    if (noNotice.mode === 'metadata-fallback') {
      expect(noNotice.notice).toContain('基础预览（元信息兜底）');
      expect(noNotice.notice).toContain('不是完整内容预览');
      expect(noNotice.notice.length).toBeGreaterThan(10);
    }
    // 声明成原生 kind，但 previewQuality 是兜底 → 仍必须按 metadata-fallback 处理。
    const forcedFallback = resolveWorkPresentation({
      preview: payload({
        kind: 'image',
        previewQuality: 'metadata_fallback',
        notice: '自定义兜底说明',
        url: '/x.png',
      }),
    });
    expect(forcedFallback.mode).toBe('metadata-fallback');
    if (forcedFallback.mode === 'metadata-fallback') {
      expect(forcedFallback.notice).toBe('自定义兜底说明');
    }
    const forcedNone = resolveWorkPresentation({
      preview: payload({ kind: 'video', previewQuality: 'none', notice: null }),
    });
    expect(forcedNone.mode).toBe('empty-snapshot');
    if (forcedNone.mode === 'empty-snapshot') {
      expect(forcedNone.notice).toContain('还没有不可变快照');
    }
    // 直接把真实 W3PreviewPayload 传进来也要识别（notice / 元数据字段都不丢）。
    const rawDirect = resolveWorkPresentation(payload({
      kind: 'fallback',
      previewQuality: 'metadata_fallback',
      notice: '直接传入预览对象的兜底说明',
      fileName: 'direct.bin',
      sizeBytes: 1024,
      sha256: 'f'.repeat(64),
    }));
    expect(rawDirect.mode).toBe('metadata-fallback');
    if (rawDirect.mode === 'metadata-fallback') {
      expect(rawDirect.notice).toBe('直接传入预览对象的兜底说明');
      expect(rawDirect.fileName).toBe('direct.bin');
      expect(rawDirect.sizeBytes).toBe(1024);
    }
  });

  it('3. 裸链接：单 URL 字符串（text/link 且无独立标题）→ bare-link；带独立标题 → link；散文里的 URL 仍是 text', () => {
    const fromText = resolveWorkPresentation({ kind: 'text', text: '  https://example.com/a/b?x=1  ' });
    expect(fromText.mode).toBe('bare-link');
    if (fromText.mode === 'bare-link') {
      expect(fromText.url).toBe('https://example.com/a/b?x=1');
      expect(fromText.host).toBe('example.com');
      expect(fromText.pathSummary).toBe('/a/b?x=1');
      expect(fromText.kindLabel).toBe('链接');
    }
    const fromPayload = resolveWorkPresentation({
      preview: payload({ kind: 'text', text: 'https://example.com/a/b?x=1' }),
    });
    expect(fromPayload.mode).toBe('bare-link');
    const fromLink = resolveWorkPresentation({
      kind: 'link',
      url: 'https://example.com/plain',
      title: '',
    });
    expect(fromLink.mode).toBe('bare-link');
    const titled = resolveWorkPresentation({
      preview: payload({ kind: 'text', text: 'https://example.com/a' }),
      title: '参考链接',
    });
    expect(titled.mode).toBe('link');
    if (titled.mode === 'link') {
      expect(titled.title).toBe('参考链接');
      expect(titled.host).toBe('example.com');
    }
    const prose = resolveWorkPresentation({
      preview: payload({ kind: 'text', text: '看看这个 https://example.com/a 不错' }),
    });
    expect(prose.mode).toBe('text');
    const titledLink = resolveWorkPresentation({
      preview: payload({
        kind: 'link',
        url: 'https://example.com/x',
        host: 'example.com',
        origin: 'https://example.com',
        protocol: 'https:',
      }),
      title: '参考链接',
    });
    expect(titledLink.mode).toBe('link');
  });
});

describe('WorksStage 非原生与网址形态', () => {
  it('4. 元数据兜底：notice 原文显著展示，元数据卡真实字段 + 哈希缩略 title + 原文件外跳，不假装原生渲染', () => {
    const notice = '基础预览（元信息兜底）：该文件没有原生渲染，仅展示文件元信息，不是完整内容预览。';
    const fullSha = '0123456789abcdef'.repeat(4);
    const { container } = render(
      <WorksStage
        input={{
          preview: payload({
            kind: 'fallback',
            previewQuality: 'metadata_fallback',
            notice,
            fileName: 'model-weights.bin',
            format: 'bin',
            sizeBytes: 2048,
            sha256: fullSha,
          }),
          title: '模型权重文件',
          url: '/superfish/api/n1/file?deliveryId=d9',
          author: '小鲸',
          createdAt: '2026-12-30T08:00:00.000Z',
        }}
      />,
    );
    expect(screen.getByTestId('sfw-stage').getAttribute('data-mode')).toBe('metadata-fallback');
    const banner = screen.getByTestId('sfw-notice');
    expect(banner.textContent).toBe(notice);
    expect(banner.className).toContain('sfw-notice');
    expect(screen.getByTestId('sfw-fallback-name').textContent).toBe('model-weights.bin');
    expect(screen.getByTestId('sfw-fallback-size').textContent).toBe('2.0 KB');
    const hash = screen.getByTestId('sfw-fallback-hash');
    expect(hash.textContent).toContain('0123456789ab');
    expect(hash.getAttribute('title')).toBe(fullSha);
    expect(screen.getByTestId('sfw-fallback-author').textContent).toBe('小鲸');
    const open = screen.getByTestId('sfw-fallback-open');
    expect(open.tagName).toBe('A');
    expect(open.getAttribute('href')).toBe('/superfish/api/n1/file?deliveryId=d9');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toContain('noopener');
    // 绝不假装渲染原生画面。
    expect(container.querySelector('img, video, audio, canvas, iframe')).toBeNull();
  });

  it('5. 裸链接：紧凑卡片结构内聚（host + action 同卡紧邻），无大画布占位，无 iframe', () => {
    const { container } = render(
      <WorksStage input={{ kind: 'text', text: 'https://example.com/a/b?x=1' }} />,
    );
    expect(screen.getByTestId('sfw-stage').getAttribute('data-mode')).toBe('bare-link');
    const card = screen.getByTestId('sfw-bare-card');
    const host = screen.getByTestId('sfw-bare-host');
    const actions = screen.getByTestId('sfw-bare-actions');
    expect(host.textContent).toBe('example.com');
    expect(card.contains(host)).toBe(true);
    expect(card.contains(actions)).toBe(true);
    // 操作组与链接文字同处卡片内、紧随其后（不甩到远端）。
    expect(actions.parentElement).toBe(card);
    expect(Array.from(card.children).indexOf(actions) > Array.from(card.children).indexOf(host.parentElement!.parentElement!)).toBe(true);
    expect(host.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const open = within(actions).getByTestId('sfw-bare-open');
    expect(open.tagName).toBe('A');
    expect(open.getAttribute('href')).toBe('https://example.com/a/b?x=1');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toContain('noopener');
    // 没有大画布/视频舞台/iframe 占位。
    expect(container.querySelector('.sfw-image-canvas, .sfw-video-stage, iframe, img, video')).toBeNull();
    expect(container.querySelector('[data-testid="sfw-big-canvas"]')).toBeNull();
    expect(within(actions).getByTestId('sfw-copy-link').textContent).toContain('复制链接');
    expect(within(actions).getByTestId('sfw-annotate-link').textContent).toContain('提意见');
  });

  it('6. 网址信息卡：http 暖金非加密 / https 翠绿加密，外跳 target+rel，默认不嵌 iframe', () => {
    const { container, rerender } = render(
      <WorksStage input={{ preview: payload({
        kind: 'link',
        url: 'http://example.com/plain',
        host: 'example.com',
        origin: 'http://example.com',
        protocol: 'http:',
      }), title: '旧站参考' }} />,
    );
    expect(screen.getByTestId('sfw-stage').getAttribute('data-mode')).toBe('link');
    expect(screen.getByTestId('sfw-link-host').textContent).toContain('example.com');
    expect(screen.getByTestId('sfw-link-security').textContent).toBe('非加密 http 连接');
    expect(screen.getByTestId('sfw-link-url').textContent).toBe('http://example.com/plain');
    const open = screen.getByTestId('sfw-link-open');
    expect(open.tagName).toBe('A');
    expect(open.getAttribute('href')).toBe('http://example.com/plain');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toContain('noopener');
    expect(container.querySelector('iframe')).toBeNull();

    rerender(
      <WorksStage input={{ preview: payload({
        kind: 'link',
        url: 'https://example.com/safe',
        host: 'example.com',
        origin: 'https://example.com',
        protocol: 'https:',
      }), title: '安全站点' }} />,
    );
    expect(screen.getByTestId('sfw-link-security').textContent).toBe('https 加密连接');
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('7. 复制链接：未点击不显示「已复制」，clipboard resolve 后才显示；失败显示手动复制输入框且不报已复制', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    render(
      <WorksStage input={{ preview: payload({
        kind: 'link',
        url: 'https://example.com/x',
        host: 'example.com',
        origin: 'https://example.com',
        protocol: 'https:',
      }), title: '参考' }} />,
    );
    expect(screen.queryByText(/已复制/)).toBeNull();
    expect(screen.queryByTestId('sfw-copy-status')).toBeNull();
    fireEvent.click(screen.getByTestId('sfw-copy-link'));
    expect(writeText).toHaveBeenCalledWith('https://example.com/x');
    await waitFor(() => expect(screen.getByTestId('sfw-copy-status').textContent).toContain('已复制'));
    expect(screen.queryByTestId('sfw-copy-fallback')).toBeNull();

    cleanup();
    const denying = vi.fn().mockRejectedValue(new Error('clipboard denied'));
    stubClipboard(denying);
    render(<WorksStage input={{ kind: 'link', url: 'https://example.com/fail', title: '' }} />);
    expect(screen.queryByText(/已复制/)).toBeNull();
    fireEvent.click(screen.getByTestId('sfw-copy-link'));
    await waitFor(() => expect(screen.getByTestId('sfw-copy-fallback')).toBeTruthy());
    expect(screen.queryByText(/已复制/)).toBeNull();
    const input = screen.getByLabelText('手动复制链接') as HTMLInputElement;
    expect(input.value).toBe('https://example.com/fail');
    expect(input.readOnly).toBe(true);
    expect(screen.getByTestId('sfw-copy-fallback').textContent).toContain('复制失败');
  });
});

describe('WorksStage 图片 / 视频 / 音频 / 文本默认交互', () => {
  it('8. 图片：框选拖拽生成 rect 锚点并提交；Esc 取消框选；适配窗口 / 实际尺寸 100% 切换', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <WorksStage
        input={{
          preview: payload({
            kind: 'image',
            url: '/superfish/api/n1/file?deliveryId=i1',
            width: 1000,
            height: 500,
            format: 'png',
          }),
          title: '主视觉',
          versionLabel: '第 1 版',
        }}
        onSubmitAnnotation={onSubmit}
      />,
    );
    const img = screen.getByTestId('sfw-image') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/superfish/api/n1/file?deliveryId=i1');
    expect(img.className).toContain('sfw-image-img');
    const canvas = screen.getByTestId('sfw-image-canvas');
    expect(canvas.getAttribute('data-fit')).toBe('fit');
    fireEvent.click(screen.getByTestId('sfw-image-fit-actual'));
    expect(canvas.getAttribute('data-fit')).toBe('actual');
    expect(img.style.width).toBe('1000px');
    fireEvent.click(screen.getByTestId('sfw-image-fit-window'));
    expect(canvas.getAttribute('data-fit')).toBe('fit');
    expect(img.style.width).toBe('auto');

    const frame = screen.getByTestId('sfw-image-frame');
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
      x: 100, y: 100, left: 100, top: 100, right: 500, bottom: 300, width: 400, height: 200,
      toJSON: () => ({}),
    } as DOMRect);
    // Esc 取消
    const toggle = screen.getByTestId('sfw-image-rect-toggle');
    fireEvent.click(toggle);
    expect(toggle.textContent).toContain('退出框选');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(toggle.textContent).toContain('框选一处提意见');
    expect(screen.getByTestId('sfw-image-tip').textContent).toContain('已取消框选');

    // 重新进入框选并拖拽
    fireEvent.click(toggle);
    fireEvent.mouseDown(frame, { clientX: 140, clientY: 120, button: 0 });
    fireEvent.mouseMove(frame, { clientX: 300, clientY: 220, button: 0 });
    expect(screen.getByTestId('sfw-rect-overlay')).toBeTruthy();
    fireEvent.mouseUp(frame, { clientX: 300, clientY: 220, button: 0 });
    const composer = screen.getByTestId('sfw-composer');
    expect(composer.textContent).toContain('框选区域');
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '这里太暗了' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].body).toBe('这里太暗了');
    expect(onSubmit.mock.calls[0]![0].anchor).toEqual({ kind: 'rect', x: 0.1, y: 0.1, w: 0.4, h: 0.5 });
    await waitFor(() => expect(screen.getByTestId('sfw-submit-ok').textContent).toContain('意见已提交'));
  });

  it('9. 视频：倍速改 playbackRate；「按当前时刻提意见」先 pause 再读 currentTime 四舍五入到秒并携带 time 锚点', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <WorksStage
        input={{
          preview: payload({
            kind: 'video',
            url: '/superfish/api/n1/file?deliveryId=v1',
            durationSeconds: 12,
            format: 'mp4',
          }),
          title: '演示片',
        }}
        onSubmitAnnotation={onSubmit}
      />,
    );
    const video = screen.getByTestId('sfw-video') as HTMLVideoElement;
    expect(screen.getByTestId('sfw-video-duration').textContent).toContain('00:12');
    const pause = vi.fn();
    Object.defineProperty(video, 'pause', { value: pause, configurable: true, writable: true });
    Object.defineProperty(video, 'currentTime', { value: 12.4, configurable: true, writable: true });
    Object.defineProperty(video, 'playbackRate', { value: 1, configurable: true, writable: true });
    fireEvent.click(screen.getByRole('button', { name: '1.25x' }));
    expect(video.playbackRate).toBe(1.25);
    fireEvent.click(screen.getByRole('button', { name: '1.5x' }));
    expect(video.playbackRate).toBe(1.5);
    fireEvent.click(screen.getByRole('button', { name: '1x' }));
    expect(video.playbackRate).toBe(1);

    fireEvent.click(screen.getByTestId('sfw-video-annotate'));
    expect(pause).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('sfw-composer-title').textContent).toBe('对 00:12 处的画面/节奏提意见');
    expect(screen.getByTestId('sfw-composer-anchor').textContent).toContain('12');
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '节奏再快半秒' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].anchor).toEqual({ kind: 'time', seconds: 12 });
    expect(onSubmit.mock.calls[0]![0].body).toBe('节奏再快半秒');
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it('10. 音频：读取 currentTime 生成 time 锚点；批注提交失败时如实显示错误、不提示已提交', async () => {
    const onSubmit = vi.fn().mockRejectedValue(new Error('批注内容必填且不超过 4000 字'));
    render(
      <WorksStage
        input={{
          preview: payload({
            kind: 'audio',
            url: '/superfish/api/n1/file?deliveryId=a1',
            durationSeconds: 9,
            format: 'mp3',
          }),
          title: '配音小样',
        }}
        onSubmitAnnotation={onSubmit}
      />,
    );
    const audio = screen.getByTestId('sfw-audio') as HTMLAudioElement;
    expect(screen.getByTestId('sfw-audio-duration').textContent).toContain('00:09');
    const pause = vi.fn();
    Object.defineProperty(audio, 'pause', { value: pause, configurable: true, writable: true });
    Object.defineProperty(audio, 'currentTime', { value: 7.2, configurable: true, writable: true });
    fireEvent.click(screen.getByTestId('sfw-audio-annotate'));
    expect(pause).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('sfw-composer-title').textContent).toBe('对 00:07 处的音频提意见');
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '这里换气声太重' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() => expect(screen.getByTestId('sfw-composer-error').textContent).toContain('批注内容必填且不超过 4000 字'));
    expect(screen.queryByTestId('sfw-submit-ok')).toBeNull();
    expect(screen.getByLabelText('批注内容')).toBeTruthy();
    // K-03 修正：夹在片长内并保留两位小数（7.2 秒不再被四舍五入成 7 或越界）。
    expect(onSubmit.mock.calls[0]![0].anchor).toEqual({ kind: 'time', seconds: 7.2 });
  });

  it('11. 文本：未选中点提意见给轻提示；鼠标选中后显示字数并携带选区摘要与字节锚点提交', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const text = '第一段文字内容。第二段要重点修改。第三段结束。';
    render(
      <WorksStage
        input={{
          preview: payload({
            kind: 'text',
            text,
            format: 'text',
            lineCount: 1,
            byteLength: 87,
            truncated: false,
            headings: [],
          }),
          title: '方案文本',
        }}
        onSubmitAnnotation={onSubmit}
      />,
    );
    const paper = screen.getByTestId('sfw-text-body');
    expect(paper.className).toContain('sfw-text-paper');
    expect(paper.textContent).toBe(text);
    const styleEl = document.querySelector('style[data-sf-works-styles="v1"]');
    expect(styleEl?.textContent).toContain('font-size: 16px');
    expect(styleEl?.textContent).toContain('line-height: 1.7');
    expect(screen.getByTestId('sfw-text-linecount').textContent).toContain('共 1 行');

    const annotate = screen.getByTestId('sfw-text-annotate-selection');
    expect(screen.getByTestId('sfw-selection-empty').textContent).toBe('未选中文字');
    fireEvent.click(annotate);
    expect(screen.getByTestId('sfw-text-hint').textContent).toBe('请先用鼠标选中一段文字');
    expect(screen.queryByTestId('sfw-composer')).toBeNull();

    // 选中「第二段要重点修改」8 个字。
    const node = paper.firstChild as Text;
    const startChar = text.indexOf('第二段');
    const range = document.createRange();
    range.setStart(node, startChar);
    range.setEnd(node, startChar + '第二段要重点修改'.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    fireEvent.mouseUp(paper);
    expect(screen.getByTestId('sfw-selection-count').textContent).toBe('已选中 8 字');
    expect(screen.queryByTestId('sfw-text-hint')).toBeNull();
    fireEvent.click(annotate);
    expect(screen.getByTestId('sfw-composer-title').textContent).toContain('已选 8 字');
    expect(screen.getByTestId('sfw-composer').textContent).toContain('第二段要重点修改');
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '这段再精简一下' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const draft = onSubmit.mock.calls[0]![0] as { body: string; anchor: { kind: string; start: number; end: number; quote?: string } };
    expect(draft.body).toBe('这段再精简一下');
    expect(draft.anchor.kind).toBe('text');
    expect(draft.anchor.start).toBe(24);
    expect(draft.anchor.end).toBe(48);
    expect(draft.anchor.quote).toBe('第二段要重点修改');
  });

  it('12. 文本：复制全文未点不显示已复制，clipboard resolve 后才显示；截断提示 + 下载链接 + 大纲', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    stubClipboard(writeText);
    const text = '# 一周进展\n\n正文第一段。\n\n## 下周要做\n\n正文第二段。';
    render(
      <WorksStage
        input={{
          preview: payload({
            kind: 'text',
            text,
            format: 'markdown',
            lineCount: 7,
            byteLength: 1000,
            truncated: true,
            headings: [
              { depth: 1, title: '一周进展' },
              { depth: 2, title: '下周要做' },
            ],
          }),
          title: '长文预览',
          url: '/superfish/api/n1/file?deliveryId=t1',
        }}
      />,
    );
    expect(screen.queryByText(/已复制/)).toBeNull();
    fireEvent.click(screen.getByTestId('sfw-copy-all'));
    expect(writeText).toHaveBeenCalledWith(text);
    await waitFor(() => expect(screen.getByTestId('sfw-copy-status').textContent).toContain('已复制'));
    expect(screen.getByTestId('sfw-text-truncated').textContent).toContain('内容过长已截断预览');
    const download = within(screen.getByTestId('sfw-text-truncated')).getByRole('link');
    expect(download.getAttribute('href')).toBe('/superfish/api/n1/file?deliveryId=t1');
    expect(download.getAttribute('target')).toBe('_blank');
    expect(download.getAttribute('rel')).toContain('noopener');
    const outline = screen.getByTestId('sfw-text-outline');
    expect(within(outline).getAllByTestId('sfw-outline-item').map((item) => item.textContent)).toEqual(['一周进展', '下周要做']);
    fireEvent.click(within(outline).getAllByTestId('sfw-outline-item')[1]!);
    expect(within(outline).getAllByTestId('sfw-outline-item')[1]!.getAttribute('data-active')).toBe('true');
  });

  it('13. 文本：复制失败时提示手动复制、不显示已复制，并选中全文', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    stubClipboard(writeText);
    render(
      <WorksStage
        input={{ preview: payload({ kind: 'text', text: '全文内容', lineCount: 1, byteLength: 12 }), title: '文本' }}
      />,
    );
    fireEvent.click(screen.getByTestId('sfw-copy-all'));
    await waitFor(() => expect(screen.getByTestId('sfw-copy-status').textContent).toContain('复制失败'));
    expect(screen.queryByText(/已复制/)).toBeNull();
    expect(screen.getByTestId('sfw-copy-status').textContent).toContain('请手动复制');
    expect(window.getSelection()?.toString()).toBe('全文内容');
  });
});

describe('WorksStage 空快照 / 其它原生形态 / 批注与验收', () => {
  it('14. 空快照：原样显示 notice；无回调不渲染生成快照按钮；有回调才真实调用并展示 loading 与错误', async () => {
    const notice = '该版本还没有不可变快照，请先生成快照再预览。';
    const input = {
      preview: payload({ kind: 'none', previewQuality: 'none', notice }),
      title: '待快照交付',
    };
    const { rerender } = render(<WorksStage input={input} />);
    expect(screen.getByTestId('sfw-stage').getAttribute('data-mode')).toBe('empty-snapshot');
    expect(screen.getByTestId('sfw-notice').textContent).toBe(notice);
    expect(screen.queryByTestId('sfw-generate-snapshot')).toBeNull();
    expect(screen.queryByRole('button', { name: /生成快照/ })).toBeNull();

    const onGenerate = vi.fn().mockResolvedValue(undefined);
    rerender(<WorksStage input={input} onGenerateSnapshot={onGenerate} />);
    fireEvent.click(screen.getByTestId('sfw-generate-snapshot'));
    await waitFor(() => expect(onGenerate).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('sfw-snapshot-error')).toBeNull();

    const failing = vi.fn().mockRejectedValue(new Error('该版本的原件无法读取，未能生成不可变快照'));
    rerender(<WorksStage input={input} onGenerateSnapshot={failing} />);
    fireEvent.click(screen.getByTestId('sfw-generate-snapshot'));
    await waitFor(() =>
      expect(screen.getByTestId('sfw-snapshot-error').textContent).toContain('原件无法读取，未能生成不可变快照'),
    );
  });

  it('15. PDF：外部地址不内嵌、只给新窗口打开；同源地址可展开/收起 iframe；页面与页数正确', () => {
    const external = render(
      <WorksStage
        input={{
          preview: payload({ kind: 'pdf', url: 'https://cdn.example.com/report.pdf', pageCount: 5, title: '年度报告' }),
          title: '年度报告 PDF',
        }}
      />,
    );
    expect(screen.getByTestId('sfw-stage').getAttribute('data-mode')).toBe('pdf');
    expect(screen.getByTestId('sfw-pdf-title').textContent).toBe('年度报告');
    expect(screen.getByTestId('sfw-pdf-pages').textContent).toContain('共 5 页');
    const open = screen.getByTestId('sfw-pdf-open');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toContain('noopener');
    expect(screen.queryByTestId('sfw-pdf-toggle')).toBeNull();
    expect(screen.getByTestId('sfw-pdf-external-note').textContent).toContain('外部地址不内嵌预览');
    expect(external.container.querySelector('iframe')).toBeNull();
    cleanup();

    render(
      <WorksStage
        input={{
          preview: payload({ kind: 'pdf', url: '/superfish/api/n1/file?deliveryId=p1', pageCount: 2, title: '同源 PDF' }),
          title: '同源 PDF',
        }}
      />,
    );
    expect(screen.queryByTestId('sfw-pdf-frame')).toBeNull();
    fireEvent.click(screen.getByTestId('sfw-pdf-toggle'));
    const frame = screen.getByTestId('sfw-pdf-frame');
    expect(frame.tagName).toBe('IFRAME');
    expect(frame.getAttribute('src')).toBe('/superfish/api/n1/file?deliveryId=p1');
    fireEvent.click(screen.getByTestId('sfw-pdf-toggle'));
    expect(screen.queryByTestId('sfw-pdf-frame')).toBeNull();
  });

  it('16. 文档 / 表格 / 压缩包：各自默认预设可读且不白屏', () => {
    const office = render(
      <WorksStage
        input={{
          preview: payload({
            kind: 'office',
            paragraphs: ['第一段正文', '第二段正文'],
            note: '正文预览（排版以 Office 打开为准）',
            truncated: true,
            format: 'docx',
          }),
          title: '项目方案',
        }}
      />,
    );
    expect(screen.getByTestId('sfw-office-note').textContent).toBe('正文预览（排版以 Office 打开为准）');
    expect(screen.getByTestId('sfw-office-truncated').textContent).toContain('内容过长已截断预览');
    expect(screen.getByTestId('sfw-office-body').textContent).toContain('第一段正文');
    office.unmount();

    const sheet = render(
      <WorksStage
        input={{
          preview: payload({
            kind: 'spreadsheet',
            sheets: [
              { name: '汇总', cells: [{ ref: 'A1', value: '指标' }, { ref: 'B1', value: 42 }] },
              { name: '明细', cells: [{ ref: 'A1', value: '明细一' }] },
            ],
          }),
          title: '数据表',
        }}
      />,
    );
    const tabs = screen.getAllByTestId('sfw-sheet-tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['汇总', '明细']);
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByTestId('sfw-sheet-table').textContent).toContain('42');
    fireEvent.click(tabs[1]!);
    expect(screen.getByTestId('sfw-sheet-table').textContent).toContain('明细一');
    expect(screen.getByTestId('sfw-sheet-table').textContent).not.toContain('42');
    sheet.unmount();

    render(
      <WorksStage
        input={{
          preview: payload({
            kind: 'archive',
            entryCount: 3,
            tree: [{ name: '根目录', size: 2048, children: [{ name: '说明.txt', size: 12 }] }, { name: '封面.png', size: 1024 }],
          }),
          title: '打包文件',
        }}
      />,
    );
    expect(screen.getByTestId('sfw-archive-count').textContent).toContain('共 3 个条目');
    expect(screen.getByTestId('sfw-archive-note').textContent).toBe('压缩包仅展示目录，不直接解压预览');
    expect(screen.getByTestId('sfw-archive-tree').textContent).toContain('根目录');
    expect(screen.getByTestId('sfw-archive-tree').textContent).toContain('说明.txt');
    expect(screen.getByTestId('sfw-archive-tree').textContent).toContain('封面.png');
  });

  it('17. 已有批注列表显示真实状态标签；为空时不显示空列表噪音', () => {
    const annotations: W3AnnotationView[] = [
      makeAnnotation({ annotationId: 'a1', verdict: 'pending', body: '节奏再快一点' }),
      makeAnnotation({
        annotationId: 'a2',
        verdict: 'iterate',
        body: '把第二版的开头重做',
        anchor: { kind: 'rect', x: 0.1, y: 0.1, w: 0.2, h: 0.2 },
        adoption: { state: 'iterate', label: '要修改', adoptedVersionLabel: null },
      }),
      makeAnnotation({
        annotationId: 'a3',
        verdict: 'adopted',
        body: '已经改好',
        adoptedInDeliveryId: 'd2',
        adoption: { state: 'adopted', label: '已采纳进 第 2 版', adoptedVersionLabel: '第 2 版' },
      }),
    ];
    const { rerender } = render(
      <WorksStage
        input={{ preview: payload({ kind: 'video', url: '/v.mp4', durationSeconds: 5 }), title: '片子' }}
        annotations={annotations}
      />,
    );
    const list = screen.getByTestId('sfw-annotations');
    expect(list.textContent).toContain('已有批注（3）');
    expect(screen.getAllByTestId('sfw-ann-status').map((item) => item.textContent)).toEqual([
      '待确认',
      '继续修改',
      '已采纳进 第 2 版',
    ]);
    expect(screen.getAllByTestId('sfw-ann-anchor').map((item) => item.textContent)).toEqual([
      '时间点 00:12',
      '框选区域',
      '时间点 00:12',
    ]);
    rerender(
      <WorksStage
        input={{ preview: payload({ kind: 'video', url: '/v.mp4', durationSeconds: 5 }), title: '片子' }}
        annotations={[]}
      />,
    );
    expect(screen.queryByTestId('sfw-annotations')).toBeNull();
  });

  it('18. 无批注回调时明确提示诚实文案，不渲染提交按钮也不假报已保存', () => {
    render(<WorksStage input={{ preview: payload({ kind: 'link', url: 'https://example.com/x', host: 'example.com', origin: 'https://example.com', protocol: 'https:' }), title: '参考' }} />);
    fireEvent.click(screen.getByTestId('sfw-annotate-link'));
    expect(screen.getByTestId('sfw-annotation-unavailable').textContent).toBe('当前仅预览展示，批注请在作品验收面板提交');
    expect(screen.queryByTestId('sfw-composer-submit')).toBeNull();
    expect(screen.queryByTestId('sfw-submit-ok')).toBeNull();
    expect(screen.queryByTestId('sfw-accept-version')).toBeNull();
  });

  it('19. 收下这一版：真实回调失败显示错误且不显示成功；成功后才由父级确认态接管；版本切换调用真实 onSelectVersion', async () => {
    const onAccept = vi
      .fn()
      .mockRejectedValueOnce(new Error('该版本不存在或已被替换'))
      .mockResolvedValueOnce(undefined);
    const onSelect = vi.fn();
    const versions = [
      makeVersion({ deliveryId: 'd1', versionLabel: '第 1 版', ordinal: 1 }),
      makeVersion({ deliveryId: 'd2', versionLabel: '第 2 版', ordinal: 2, accepted: true }),
    ];
    const { rerender } = render(
      <WorksStage
        input={{ preview: payload({ kind: 'image', url: '/x.png', width: 100, height: 100 }), title: '主视觉', versionLabel: '第 1 版' }}
        versions={versions}
        activeDeliveryId="d1"
        onSelectVersion={onSelect}
        onAcceptVersion={onAccept}
      />,
    );
    const versionChips = screen.getAllByTestId('sfw-version-chip');
    const secondChip = versionChips.find((chip) => chip.getAttribute('data-delivery-id') === 'd2');
    expect(secondChip).toBeTruthy();
    fireEvent.click(secondChip!);
    expect(onSelect).toHaveBeenCalledWith('d2');
    fireEvent.click(screen.getByTestId('sfw-accept-version'));
    await waitFor(() => expect(screen.getByTestId('sfw-accept-error').textContent).toContain('该版本不存在或已被替换'));
    expect(screen.getByTestId('sfw-accept-version')).toBeTruthy();
    fireEvent.click(screen.getByTestId('sfw-accept-version'));
    await waitFor(() => expect(onAccept).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId('sfw-accept-error')).toBeNull());
    // 成功只代表真实回调 resolve；定稿标记由父级（真实接口刷新后）传入 isAccepted 才显示。
    expect(screen.queryByTestId('sfw-accepted-tag')).toBeNull();
    rerender(
      <WorksStage
        input={{ preview: payload({ kind: 'image', url: '/x.png', width: 100, height: 100 }), title: '主视觉', versionLabel: '第 1 版' }}
        versions={versions}
        activeDeliveryId="d1"
        onSelectVersion={onSelect}
        onAcceptVersion={onAccept}
        isAccepted
      />,
    );
    expect(screen.getByTestId('sfw-accepted-tag').textContent).toContain('已收下');
    expect(screen.queryByTestId('sfw-accept-version')).toBeNull();
    // 没有 onAcceptVersion 但有 onGoField 时诚实跳现场
    cleanup();
    const onGoField = vi.fn();
    render(
      <WorksStage
        input={{ preview: payload({ kind: 'image', url: '/x.png', width: 100, height: 100 }), title: '主视觉' }}
        onGoField={onGoField}
      />,
    );
    fireEvent.click(screen.getByTestId('sfw-go-field-accept'));
    expect(onGoField).toHaveBeenCalledTimes(1);
  });
});
