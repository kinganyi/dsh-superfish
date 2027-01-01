// @vitest-environment jsdom
/**
 * WorksStage 批注框竞态回归：
 *  - 同一版本（deliveryId）内视图标题/元数据晚一拍更新、或 activeDeliveryId 同值重渲染落地时，
 *    用户刚打开的批注框与已输入草稿必须保留（旧实现会按 view.title 变化把 composer 清空）；
 *  - 只有真正切到另一个 deliveryId 的版本（或同一版本形态确实变化）才关闭旧批注框并清草稿；
 *  - 切版后新开的批注框不携带上一版草稿，草稿可真实提交当前版本的锚点。
 */
import { cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WorksStage,
  type W3PreviewPayload,
} from '../src/client/works/index.ts';
import { makeVersion } from './soul-s2-harness.tsx';

configure({ asyncUtilTimeout: 4000 });

function payload(over: Partial<W3PreviewPayload> & { readonly kind: W3PreviewPayload['kind'] }): W3PreviewPayload {
  return { previewQuality: 'native', notice: null, ...over };
}

function imageInput(title: string, summary: string, deliveryId: string) {
  return {
    preview: payload({
      kind: 'image',
      url: `/superfish/api/n1/file?deliveryId=${deliveryId}`,
      width: 1600,
      height: 1067,
      format: 'png',
    }),
    title,
    summary,
    versionLabel: deliveryId === 'v2' ? '第 2 版' : '第 1 版',
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('WorksStage 批注框目标版本竞态', () => {
  const versions = [
    makeVersion({ deliveryId: 'v1', ordinal: 1, versionLabel: '第 1 版', title: '暮色暖灯·初版', previewKind: 'image' }),
    makeVersion({ deliveryId: 'v2', ordinal: 2, versionLabel: '第 2 版', title: '暮色暖灯·诗集封面', previewKind: 'image' }),
  ];

  it('1. 切版本落盘并打开批注框后，同版本标题/元数据晚一拍更新（或同值重渲染）不得关闭批注框或清掉已输入草稿', async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const onSelectVersion = vi.fn();
    const { rerender } = render(
      <WorksStage
        input={imageInput('暮色暖灯·初版', '初稿：先铺海面与拱窗。', 'v1')}
        versions={versions}
        activeDeliveryId="v1"
        onSelectVersion={onSelectVersion}
        onSubmitAnnotation={onSubmit}
        onAcceptVersion={vi.fn()}
      />,
    );

    // 点版本材质签切到第 2 版（父组件随后把第 2 版视图落盘）。
    fireEvent.click(
      screen.getAllByTestId('sfw-version-chip').find((chip) => chip.getAttribute('data-delivery-id') === 'v2')!,
    );
    expect(onSelectVersion).toHaveBeenCalledWith('v2');
    rerender(
      <WorksStage
        input={imageInput('暮色暖灯·诗集封面', '定稿：提亮纱帘后的海雾。', 'v2')}
        versions={versions}
        activeDeliveryId="v2"
        onSelectVersion={onSelectVersion}
        onSubmitAnnotation={onSubmit}
        onAcceptVersion={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('暮色暖灯·诗集封面'));

    // 标题刚刷新出来立刻点「提修改意见」并输入草稿。
    fireEvent.click(screen.getByTestId('sfw-general-annotate'));
    expect(screen.getByTestId('sfw-composer-title').textContent).toContain('图片');
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '海面再亮一点' } });

    // 晚一拍：同一个 v2 的视图标题与说明再次更新（新对象引用、标题文案不同、deliveryId 不变）。
    rerender(
      <WorksStage
        input={imageInput('暮色暖灯·诗集封面（定稿）', '定稿：提亮纱帘后的海雾；页脚微调。', 'v2')}
        versions={versions}
        activeDeliveryId="v2"
        onSelectVersion={onSelectVersion}
        onSubmitAnnotation={onSubmit}
        onAcceptVersion={vi.fn()}
      />,
    );
    expect(screen.getByTestId('sfw-composer')).toBeTruthy();
    expect(screen.getByTestId('sfw-composer-title').textContent).toContain('图片');
    expect((screen.getByLabelText('批注内容') as HTMLTextAreaElement).value).toBe('海面再亮一点');

    // activeDeliveryId 同值重渲染落地：批注框与草稿仍在。
    rerender(
      <WorksStage
        input={imageInput('暮色暖灯·诗集封面（定稿）', '定稿：提亮纱帘后的海雾；页脚微调。', 'v2')}
        versions={versions}
        activeDeliveryId="v2"
        onSelectVersion={onSelectVersion}
        onSubmitAnnotation={onSubmit}
        onAcceptVersion={vi.fn()}
      />,
    );
    expect(screen.getByTestId('sfw-composer')).toBeTruthy();
    expect((screen.getByLabelText('批注内容') as HTMLTextAreaElement).value).toBe('海面再亮一点');

    // 草稿可正常提交（真实锚点仍是当前图片版的整图 rect）。
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0]![0]).toMatchObject({
      body: '海面再亮一点',
      anchor: { kind: 'rect', x: 0, y: 0, w: 1, h: 1 },
    });
  });

  it('2. 真正切到另一个 deliveryId 的版本：旧批注框关闭、草稿不串版；新版本重新打开草稿为空', () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <WorksStage
        input={imageInput('暮色暖灯·诗集封面', '定稿说明', 'v2')}
        versions={versions}
        activeDeliveryId="v2"
        onSubmitAnnotation={onSubmit}
        onAcceptVersion={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('sfw-general-annotate'));
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '属于第 2 版的草稿' } });
    expect(screen.getByTestId('sfw-composer')).toBeTruthy();

    // 真正切到第 1 版（不同 deliveryId）：旧批注框必须关闭。
    rerender(
      <WorksStage
        input={imageInput('暮色暖灯·初版', '初稿说明', 'v1')}
        versions={versions}
        activeDeliveryId="v1"
        onSubmitAnnotation={onSubmit}
        onAcceptVersion={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('sfw-composer')).toBeNull();
    expect(screen.getByTestId('sfw-stage-title').textContent).toBe('暮色暖灯·初版');

    // 为新版本重新打开批注框：草稿为空（上一版草稿已清）。
    fireEvent.click(screen.getByTestId('sfw-general-annotate'));
    expect((screen.getByLabelText('批注内容') as HTMLTextAreaElement).value).toBe('');
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '第 1 版的草稿' } });
    expect((screen.getByLabelText('批注内容') as HTMLTextAreaElement).value).toBe('第 1 版的草稿');
  });

  it('3. 同一 deliveryId 但视图形态确实变化（文本→图片）：旧锚点失效，旧批注框关闭并清草稿', () => {
    const textInput = {
      preview: payload({
        kind: 'text',
        text: '第一段正文。第二段正文。',
        format: 'text',
        lineCount: 1,
        byteLength: 30,
        truncated: false,
        headings: [],
      }),
      title: '方案文本',
      summary: '文本说明',
      versionLabel: '第 1 版',
    };
    const textVersion = makeVersion({ deliveryId: 't1', title: '方案文本', kind: 'text', previewKind: 'text' });
    const { rerender } = render(
      <WorksStage
        input={textInput}
        versions={[textVersion]}
        activeDeliveryId="t1"
        onSubmitAnnotation={vi.fn()}
        onAcceptVersion={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId('sfw-general-annotate'));
    expect(screen.getByTestId('sfw-composer-title').textContent).toContain('全文');
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '文本草稿' } });

    rerender(
      <WorksStage
        input={imageInput('换成图片形态的同一版本', '图片说明', 't1')}
        versions={[makeVersion({ deliveryId: 't1', title: '换成图片形态的同一版本', kind: 'image', previewKind: 'image' })]}
        activeDeliveryId="t1"
        onSubmitAnnotation={vi.fn()}
        onAcceptVersion={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('sfw-composer')).toBeNull();
    expect(screen.getByTestId('sfw-stage').getAttribute('data-mode')).toBe('image');
  });
});
