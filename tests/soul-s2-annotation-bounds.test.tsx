// @vitest-environment jsdom
/**
 * K-03 / K-04 批注边界修复与作品模块静态红线自检：
 *  - 音视频时间锚点：夹在片长内、保留两位小数、片尾绝不进位越界；时长未知不生成时间锚点并禁用按钮；
 *  - 图片框选：端点先收敛到 [0,1] 四位小数格点再算宽高，x+w<=1、y+h<=1；边界拖到右/下缘不再 400；
 *  - 源码红线：零 color-mix、零「您」、零「工作线」、零 <small>、零 <select>、零 dangerouslySetInnerHTML、
 *    零假数据模块引用、全部字号 >=15px、暗色主按钮 hover 与浅色危险文字对比度修正存在。
 */
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  WorksStage,
  rectAnchorFromPoints,
  timeAnchorSeconds,
  type W3PreviewPayload,
} from '../src/client/works/index.ts';

configure({ asyncUtilTimeout: 4000 });

function payload(over: Partial<W3PreviewPayload> & { readonly kind: W3PreviewPayload['kind'] }): W3PreviewPayload {
  return { previewQuality: 'native', notice: null, ...over };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('K-03 音视频时间点锚点精度与边界', () => {
  it('1. timeAnchorSeconds：夹在片长内、保留两位小数、片尾绝不进位越界、未知时长返回 null', () => {
    expect(timeAnchorSeconds(12.55, 12.56)).toBe(12.55);
    expect(timeAnchorSeconds(12.56, 12.56)).toBe(12.56);
    // 12.555 在两位小数下四舍五入会变成 12.56 > 12.555（片长）：必须向下收，绝不越界。
    expect(timeAnchorSeconds(12.555, 12.555)).toBe(12.55);
    expect(timeAnchorSeconds(10.5, 10.5)).toBe(10.5);
    expect(timeAnchorSeconds(99, 12)).toBe(12);
    expect(timeAnchorSeconds(-3, 12)).toBe(0);
    expect(timeAnchorSeconds(Number.NaN, 12)).toBe(0);
    expect(timeAnchorSeconds(12.345, 12.56)).toBe(12.35);
    expect(timeAnchorSeconds(5, null)).toBeNull();
    expect(timeAnchorSeconds(5, undefined)).toBeNull();
    expect(timeAnchorSeconds(5, 0)).toBeNull();
    expect(timeAnchorSeconds(5, -1)).toBeNull();
    for (const [raw, duration] of [
      [12.555, 12.555],
      [10.5, 10.5],
      [7.999, 8],
      [0.005, 0.004],
      [30, 29.99],
      [1.005, 1.005],
    ] as const) {
      const value = timeAnchorSeconds(raw, duration);
      expect(value).not.toBeNull();
      expect(value!).toBeLessThanOrEqual(duration);
      expect(value!).toBeGreaterThanOrEqual(0);
      expect(Math.round(value! * 100) / 100).toBe(value);
    }
  });

  it('2. 视频片尾 10.5s 落在 10.5s：提交的 time anchor 不过界；渲染组件拿到真实 currentTime 不越界', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <WorksStage
        input={{
          preview: payload({
            kind: 'video',
            url: '/superfish/api/n1/file?deliveryId=vv-edge',
            durationSeconds: 10.5,
            format: 'mp4',
          }),
          title: '片尾边界片',
        }}
        onSubmitAnnotation={onSubmit}
      />,
    );
    const video = screen.getByTestId('sfw-video') as HTMLVideoElement;
    const pause = vi.fn();
    Object.defineProperty(video, 'pause', { value: pause, configurable: true, writable: true });
    Object.defineProperty(video, 'currentTime', { value: 10.5, configurable: true, writable: true });
    fireEvent.click(screen.getByTestId('sfw-video-annotate'));
    expect(pause).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '片尾收一下' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0].anchor).toEqual({ kind: 'time', seconds: 10.5 });
  });

  it('3. 时长缺失（null）：禁用时间点批注按钮并如实说明，不生成越界锚点', () => {
    render(
      <WorksStage
        input={{
          preview: payload({ kind: 'video', url: '/superfish/api/n1/file?deliveryId=vv-nodur', format: 'mp4' }),
          title: '缺时长的片子',
        }}
      />,
    );
    const button = screen.getByTestId('sfw-video-annotate') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId('sfw-video-noduration').textContent).toContain('缺少时长信息');
    fireEvent.click(button);
    expect(screen.queryByTestId('sfw-composer')).toBeNull();
  });
});

describe('K-04 图片框选锚点边界', () => {
  it('4. rectAnchorFromPoints：端点先收敛到四位小数格点，x+w<=1、y+h<=1（含 0.33335→1.0 边界）', () => {
    const edge = rectAnchorFromPoints(0.33335, 0.1, 1, 0.6);
    expect(edge).not.toBeNull();
    expect(edge!).toEqual({ kind: 'rect', x: 0.3334, y: 0.1, w: 0.6666, h: 0.5 });
    expect(edge!.x + edge!.w).toBeLessThanOrEqual(1);
    expect(edge!.y + edge!.h).toBeLessThanOrEqual(1);

    const corner = rectAnchorFromPoints(0.00005, 0.00005, 1, 1);
    expect(corner!.x + corner!.w).toBeLessThanOrEqual(1);
    expect(corner!.y + corner!.h).toBeLessThanOrEqual(1);

    const reverse = rectAnchorFromPoints(0.8, 0.9, 0.2, 0.3);
    expect(reverse).toEqual({ kind: 'rect', x: 0.2, y: 0.3, w: 0.6, h: 0.6 });

    const rightEdge = rectAnchorFromPoints(1, 1, 1, 1);
    expect(rightEdge).not.toBeNull();
    expect(rightEdge!.w).toBeGreaterThan(0);
    expect(rightEdge!.h).toBeGreaterThan(0);
    expect(rightEdge!.x + rightEdge!.w).toBeLessThanOrEqual(1);
    expect(rightEdge!.y + rightEdge!.h).toBeLessThanOrEqual(1);

    // 遍历多位边界值：任何输入都保证落在 [0,1] 且宽高为正、和不越界。
    const samples = [0, 0.00005, 0.0001, 0.33335, 0.3334, 0.5, 0.66665, 0.9999, 0.99995, 1];
    for (const x0 of samples) {
      for (const x1 of samples) {
        for (const y0 of [0.00005, 0.33335, 0.5, 0.99995, 1]) {
          const anchor = rectAnchorFromPoints(x0, y0, x1, 0.1);
          expect(anchor).not.toBeNull();
          expect(anchor!.x).toBeGreaterThanOrEqual(0);
          expect(anchor!.y).toBeGreaterThanOrEqual(0);
          expect(anchor!.w).toBeGreaterThan(0);
          expect(anchor!.h).toBeGreaterThan(0);
          expect(anchor!.x + anchor!.w).toBeLessThanOrEqual(1);
          expect(anchor!.y + anchor!.h).toBeLessThanOrEqual(1);
          // 浮点表示可能略小于整 1e-4，按同一四位小数格点比较。
          expect(Math.round(anchor!.w * 10000)).toBeLessThanOrEqual(Math.round((1 - anchor!.x) * 10000));
          expect(Math.round(anchor!.h * 10000)).toBeLessThanOrEqual(Math.round((1 - anchor!.y) * 10000));
        }
      }
    }
  });

  it('5. 图片画布拖到右缘（0.33335 → 1.0）：提交的 rect 锚点 x+w<=1 且保留四位小数', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(
      <WorksStage
        input={{
          preview: payload({
            kind: 'image',
            url: '/superfish/api/n1/file?deliveryId=img-edge',
            width: 1000,
            height: 500,
            format: 'png',
          }),
          title: '边界主视觉',
        }}
        onSubmitAnnotation={onSubmit}
      />,
    );
    const frame = screen.getByTestId('sfw-image-frame');
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue({
      x: 100, y: 100, left: 100, top: 100, right: 500, bottom: 300, width: 400, height: 200,
      toJSON: () => ({}),
    } as DOMRect);
    fireEvent.click(screen.getByTestId('sfw-image-rect-toggle'));
    // x0 = (233.34 - 100) / 400 = 0.33335；x1 = 1.0（最右缘），y 从 0.1 到 0.6。
    fireEvent.mouseDown(frame, { clientX: 233.34, clientY: 120, button: 0 });
    fireEvent.mouseMove(frame, { clientX: 500, clientY: 220, button: 0 });
    fireEvent.mouseUp(frame, { clientX: 500, clientY: 220, button: 0 });
    expect(screen.getByTestId('sfw-composer')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '右缘这里收干净' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const anchor = onSubmit.mock.calls[0]![0].anchor as {
      kind: string;
      x: number;
      y: number;
      w: number;
      h: number;
    };
    expect(anchor).toEqual({ kind: 'rect', x: 0.3334, y: 0.1, w: 0.6666, h: 0.5 });
    expect(anchor.x + anchor.w).toBeLessThanOrEqual(1);
    expect(anchor.y + anchor.h).toBeLessThanOrEqual(1);
    expect(onSubmit.mock.calls[0]![0].body).toBe('右缘这里收干净');
  });
});

describe('作品模块静态红线自检', () => {
  const DIR = join(process.cwd(), 'src', 'client', 'works');
  const files = readdirSync(DIR).filter((name) => /\.(ts|tsx)$/.test(name));
  const texts = files.map((name) => ({ name, text: readFileSync(join(DIR, name), 'utf8') }));

  it('6. 零禁用词/危险写法/原生 select/小字/假数据模块；色板修正值在位', () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
    expect(existsSync(join(DIR, 'worksSamples.ts'))).toBe(false);
    const all = texts.map((file) => file.text).join('\n');
    expect(all).not.toContain('color-mix(');
    expect(all).not.toContain('您');
    expect(all).not.toContain('工作线');
    expect(all).not.toContain('<small');
    expect(all).not.toContain('<select');
    expect(all).not.toContain('dangerouslySetInnerHTML');
    expect(all).not.toContain('worksSamples');
    expect(all).not.toContain('DEMO_SAMPLES');
    expect(all).not.toContain('data:image');
    expect(all).not.toMatch(/from\s+['"][^'"]*data\.ts['"]/);
    // 批注输入框统一用 SfTextarea 底座，不再手写原生 <textarea>。
    expect(all).not.toMatch(/<textarea\b/);
    expect(all).toContain('SfTextarea');

    // 所有 CSS font-size 与内联 fontSize 都 >= 15px。
    const css = readFileSync(join(DIR, 'worksStyles.ts'), 'utf8');
    const sizes = Array.from(css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)).map((match) => Number(match[1]));
    expect(sizes.length).toBeGreaterThan(80);
    for (const size of sizes) expect(size).toBeGreaterThanOrEqual(15);
    for (const match of all.matchAll(/fontSize:\s*(\d+)/g)) {
      expect(Number(match[1])).toBeGreaterThanOrEqual(15);
    }
    // 旧 hover 白字压 #3380FF 与浅色危险字 #D92D20 压软底已修正。
    expect(css).not.toContain('--sfw-primary-hover: #3380FF');
    expect(css).not.toContain('--sfw-danger: #D92D20');
    expect(css).toContain('--sfw-primary-hover: #1A5CE0');
    expect(css).toContain('--sfw-danger: #B42318');
    expect(css).toContain('--sfw-accent-soft: rgba(91, 160, 255, 0.14)');
    // 真瀑布流：外层 grid 的每一格是一列竖向 flex 容器（列内独立增高，不受隔壁列高卡片影响），
    // 不再用多列平衡/按行等高自动填充，也绝不使用 CSS columns / column-count。
    const wallRule = /\.sfw-gallery-wall\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(wallRule).toContain('display: grid');
    expect(wallRule).toContain('grid-template-columns: repeat(var(--sfw-cols, 4), minmax(0, 1fr))');
    expect(wallRule).toContain('gap: 22px');
    expect(wallRule).toContain('align-items: start');
    const colRule = /\.sfw-gallery-col\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(colRule).toContain('display: flex');
    expect(colRule).toContain('flex-direction: column');
    expect(colRule).toContain('gap: 22px');
    expect(colRule).toContain('min-width: 0');
    expect(css).not.toContain('column-width');
    expect(css).not.toContain('column-gap');
    expect(css).not.toContain('column-fill');
    expect(css).not.toContain('column-count');
    expect(css).not.toMatch(/(^|\n)\s*columns\s*:/);
    const cardRule = /\.sfw-card\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(cardRule).toContain('display: flex');
    expect(cardRule).not.toContain('break-inside');
    expect(cardRule).not.toContain('column-break');
    expect(cardRule).not.toContain('vertical-align');
    // 音频带标题：内层文本容器 flex:1 + min-width:0 + text-wrap: balance，声波限宽让位，防孤字折行。
    const bandTextRule = /\.sfw-cover-band-text\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(bandTextRule).toContain('flex: 1 1 auto');
    expect(bandTextRule).toContain('min-width: 0');
    expect(bandTextRule).toContain('text-wrap: balance');
    const bandLabelRule = /\.sfw-cover-band-label\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(bandLabelRule).toContain('text-wrap: balance');
    const waveRule = /\.sfw-cover-wave\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(waveRule).toContain('max-width: 56px');
    expect(waveRule).toContain('min-width: 32px');
    // 文本/文档弹性纸面框：line-clamp 10 + min-height 260，不再是死板 3:4 固定高。
    expect(css).toContain('-webkit-line-clamp: 10');
    const paperRule = /\.sfw-card-cover\.is-paper\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(paperRule).toContain('min-height: 260px');
    expect(paperRule).toContain('height: auto');
    expect(css).toContain('.sfw-card-cover.is-paper .sfw-cover-text');
    // 作用域前缀：新增样式都限定在 .sfw-root 下（不存在裸标签全局规则污染）。
    expect(css).not.toMatch(/\n\s*body\s*\{/);
    expect(css).not.toMatch(/\n\s*\*\s*\{/);
  });
});
