/**
 * 「旁观」极简暗底（官方 HoverCard 皮肤）样式常量 +
 * 官方 HoverCard 悬停黑框抑制控制器（IN-2026-12-27-002）。
 *
 * 官方 HoverCard 的会话行卡（compact）只在根 <span> 的 onPointerEnter 里启动 800ms 计时器
 * （React 经根容器代理原生 pointerover 合成）；本控制器在 window 捕获阶段把官方会话行
 * （Rows.tsx 的 data-row-key={`session:${node.id}`}）上的 pointerover 截停（只 stopPropagation，
 * 绝不 preventDefault，也不拦 pointerout / pointerdown / click / wheel），官方悬停黑框的
 * 计时器永远不会启动。
 * 另挂一条仅命中激活态属性、只对带 --dsh-hover-card- 内联样式的官方卡生效的兜底样式，
 * 遮住极端情况下残留的卡（display:none 同时把它移出无障碍树）。
 *
 * 纯 TS + 少量 DOM 逻辑，可直接在 Node / jsdom 单测。
 */

import type { SpectateAnchorRect } from './types.ts';
export type { SpectateAnchorRect } from './types.ts';

/** 激活态根属性：html[data-superfish-spectate-active="1"] 时才启用守卫。 */
export const SPECTATE_ACTIVE_ATTR = 'data-superfish-spectate-active';
/** 兜底 <style> 的标记属性名（值为 "1"）。 */
export const SPECTATE_HOVER_GUARD_ATTR = 'data-superfish-spectate-hovercard-guard';

/** 官方 compact 卡内联样式含 position-anchor: --dsh-hover-card-…，这条规则兜住极端残留卡。 */
export const SPECTATE_HOVER_GUARD_CSS =
  'html[data-superfish-spectate-active="1"] div[style*="--dsh-hover-card-"] { display: none !important; }';

/** 官方 HoverCard .card 的宿主 token 暗底配色（无边框、圆角、阴影）。 */
export const SPECTATE_DARK_BACKGROUND = 'var(--dsw-alias-hovercard-bg, #1b2736)';
export const SPECTATE_DARK_PRIMARY = 'var(--dsw-alias-hovercard-label-primary, #eef3f8)';
export const SPECTATE_DARK_SECONDARY = 'var(--dsw-alias-hovercard-label-secondary, #c3cedb)';
export const SPECTATE_DARK_TERTIARY = 'var(--dsw-alias-hovercard-label-tertiary, #9fb0c3)';
export const SPECTATE_DARK_ERROR = '#fca5a5';
export const SPECTATE_DARK_RADIUS = 'var(--dsw-radius-lg, 12px)';
export const SPECTATE_DARK_SHADOW = 'var(--dsw-shadow-lv3, 0 12px 32px rgba(0,0,0,0.35))';
/** 黑框内所有用户可读文字的字号（全局阅读文字 >= 15px 的硬底线）。 */
export const SPECTATE_FONT_SIZE = 15;
/** 黑框高度上限（外框与滚动内容区共用；短内容自然变矮）。 */
export const SPECTATE_MAX_HEIGHT_CSS = 'min(360px, 44vh)';

/** 黑框默认宽度（未保存用户自定义尺寸时的 400 宽）。 */
export const SPECTATE_WINDOW_DEFAULT_WIDTH = 400;
/** 黑框最大宽度：两侧各留 16px。 */
export const SPECTATE_WINDOW_MAX_WIDTH_CSS = 'calc(100vw - 32px)';
/** 用户自定义尺寸时的外框最大高度：上下各留 12px。 */
export const SPECTATE_WINDOW_MAX_HEIGHT_CSS = 'calc(100vh - 24px)';
/** 边缘拖拽热区的边厚（e 边 5px 让出滚动区）、角热区边长。 */
export const SPECTATE_RESIZE_EDGE_SIZE = 6;
export const SPECTATE_RESIZE_EAST_EDGE_SIZE = 5;
export const SPECTATE_RESIZE_CORNER_SIZE = 12;

/**
 * 黑框在快照 windows 中按索引的错位排布：落在左侧栏右侧的空白区，并夹紧在视口内。
 * 不再依赖旧 w.width/w.height 的大窗与标题栏拖动。
 */
export function spectateWindowPlacement(
  index: number,
  viewportWidth: number,
  viewportHeight: number,
): { left: number; top: number } {
  // 更矮的黑框：2×2 并排时行距 = 框高 + 12；前两个并排保持 24px 干净间隔（零文字残片重叠）。
  const windowWidth = 400;
  const gap = 24;
  const maxHeight = Math.min(360, Math.floor(viewportHeight * 0.44));
  const twoColumns = viewportWidth >= windowWidth * 2 + gap + 16;
  const baseLeft = twoColumns
    ? Math.min(290, Math.max(16, viewportWidth - windowWidth * 2 - gap - 16))
    : 16;
  const col = twoColumns ? index % 2 : 0;
  const row = twoColumns ? Math.floor(index / 2) : index;
  const left = baseLeft + col * (windowWidth + gap);
  const maxTop = Math.max(16, viewportHeight - maxHeight - 16);
  const baseTop = Math.min(88, maxTop);
  const top = Math.min(baseTop + row * (maxHeight + 12), maxTop);
  return { left, top };
}

/** 锚点定位的视口安全边距（与官方 HoverCard compact 的 8px 一致）。 */
export const SPECTATE_ANCHOR_VIEWPORT_MARGIN = 8;
/** 锚点定位的锚点间距（与官方 HoverCard compact 的 gap 默认 8 一致）。 */
export const SPECTATE_ANCHOR_GAP = 8;
/** 与同屏其它黑窗的重叠面积达到卡片面积该比例才算「明显遮挡」。 */
const SPECTATE_ANCHOR_AVOID_RATIO = 0.2;

type SpectateAvoidRect = { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };

function clampSpectateAnchorLeft(x: number, cardWidth: number, viewportWidth: number): number {
  const max = Math.max(SPECTATE_ANCHOR_VIEWPORT_MARGIN, viewportWidth - cardWidth - SPECTATE_ANCHOR_VIEWPORT_MARGIN);
  return Math.min(Math.max(SPECTATE_ANCHOR_VIEWPORT_MARGIN, x), max);
}

function spectateAnchorOverlapRatio(
  left: number,
  top: number,
  width: number,
  height: number,
  avoidRects: readonly SpectateAvoidRect[],
): number {
  if (width <= 0 || height <= 0 || avoidRects.length === 0) return 0;
  const area = width * height;
  let worst = 0;
  for (const rect of avoidRects) {
    const overlapWidth = Math.min(left + width, rect.right) - Math.max(left, rect.left);
    const overlapHeight = Math.min(top + height, rect.bottom) - Math.max(top, rect.top);
    if (overlapWidth > 0 && overlapHeight > 0) worst = Math.max(worst, (overlapWidth * overlapHeight) / area);
  }
  return worst;
}

/**
 * 官方 HoverCard compact 同策略的会话行锚点定位（确定性五级回退）：
 * 1. 会话行右侧、顶对齐（gap 8、视口边距 8）； 2. 右侧放不下 → 左侧、顶对齐；
 * 3. 左右都放不下 → 右侧向上收拢（`low` fallback）； 4. 下方贴行； 5. 上方贴行；
 * 6. 最后落视口右下安全角。anchor 全 0（无布局 jsdom）→ 回退旧 spectateWindowPlacement。
 * 传入 avoidRects（同屏其它黑窗矩形）时，优先选重叠面积 < 20% 的候选；首选右侧被占时
 * 先试向下偏移 min(48, 行高 + 16)（夹在视口内），仍不行再换下一候选。
 */
export function spectateAnchorPlacement(
  anchorRect: SpectateAnchorRect,
  cardWidth: number,
  cardHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  avoidRects?: readonly { left: number; top: number; right: number; bottom: number }[],
): { left: number; top: number } {
  const margin = SPECTATE_ANCHOR_VIEWPORT_MARGIN;
  const gap = SPECTATE_ANCHOR_GAP;
  const width = Math.max(0, cardWidth);
  const height = Math.max(0, cardHeight);
  const vw = Math.max(0, viewportWidth);
  const vh = Math.max(0, viewportHeight);
  const anchorWidth = anchorRect.width ?? anchorRect.right - anchorRect.left;
  const anchorHeight = anchorRect.height ?? anchorRect.bottom - anchorRect.top;
  if (anchorWidth === 0 && anchorHeight === 0) return spectateWindowPlacement(0, vw, vh);

  const rightX = anchorRect.right + gap;
  const belowX = clampSpectateAnchorLeft(anchorRect.left, width, vw);
  const candidates: Array<{ left: number; top: number }> = [];

  // 1 右侧、顶对齐
  if (rightX >= margin && rightX + width <= vw - margin && anchorRect.top + height <= vh - margin && anchorRect.top >= margin) {
    candidates.push({ left: rightX, top: anchorRect.top });
  }
  // 2 左侧、顶对齐
  const leftX = anchorRect.left - width - gap;
  if (leftX >= margin && leftX + width <= vw - margin && anchorRect.top + height <= vh - margin && anchorRect.top >= margin) {
    candidates.push({ left: leftX, top: anchorRect.top });
  }
  // 3 右侧向上收拢（还是贴在行边上；y 夹在视口内）
  if (rightX >= margin && rightX + width <= vw - margin) {
    const raisedTop = Math.max(margin, Math.min(anchorRect.top, vh - height - margin));
    candidates.push({ left: rightX, top: raisedTop });
  }
  // 4 下方贴行
  if (belowX + width <= vw - margin && anchorRect.bottom + gap + height <= vh - margin) {
    candidates.push({ left: belowX, top: anchorRect.bottom + gap });
  }
  // 5 上方贴行
  if (belowX + width <= vw - margin && anchorRect.top - height - gap >= margin) {
    candidates.push({ left: belowX, top: anchorRect.top - height - gap });
  }
  // 6 最后兜底：视口右下安全角
  const fallback = {
    left: Math.max(margin, vw - width - margin),
    top: Math.max(margin, vh - height - margin),
  };

  const avoids = avoidRects ?? [];
  if (avoids.length === 0) return candidates[0] ?? fallback;

  let best = fallback;
  let bestRatio = spectateAnchorOverlapRatio(fallback.left, fallback.top, width, height, avoids);
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    const ratio = spectateAnchorOverlapRatio(candidate.left, candidate.top, width, height, avoids);
    if (ratio < SPECTATE_ANCHOR_AVOID_RATIO) return candidate;
    if (ratio < bestRatio) {
      best = candidate;
      bestRatio = ratio;
    }
    if (i === 0) {
      // 首选右侧位置被其它黑窗占住：先在原位基础上向下挪 min(48, 行高 + 16)。
      const shift = Math.min(48, Math.max(0, anchorRect.bottom - anchorRect.top) + 16);
      const shiftedTop = Math.min(candidate.top + shift, Math.max(margin, vh - height - margin));
      if (shiftedTop !== candidate.top) {
        const shiftedRatio = spectateAnchorOverlapRatio(candidate.left, shiftedTop, width, height, avoids);
        if (shiftedRatio < SPECTATE_ANCHOR_AVOID_RATIO) return { left: candidate.left, top: shiftedTop };
        if (shiftedRatio < bestRatio) {
          best = { left: candidate.left, top: shiftedTop };
          bestRatio = shiftedRatio;
        }
      }
    }
  }
  return best;
}

export interface OfficialHoverCardSuppressor {
  setActive(active: boolean): void;
  dispose(): void;
  isActive(): boolean;
}

const GUARD_STYLE_SELECTOR = 'style[data-superfish-spectate-hovercard-guard="1"]';

/**
 * 官方 HoverCard 悬停黑框抑制控制器。
 *
 * - `setActive(true)` 幂等：重复调用只挂一个 window 捕获阶段 pointerover 监听与一个 <style>；
 *   `setActive(false)` 彻底卸掉监听、data-superfish-spectate-active 属性与 <style>，官方悬停立刻恢复。
 * - `dispose()` 立即卸掉一切（等价 setActive(false)）；之后再次 setActive(true) 还能重新工作、不抛错。
 */
export function createOfficialHoverCardSuppressor(): OfficialHoverCardSuppressor {
  let attached = false;
  let styleElement: HTMLStyleElement | null = null;

  const onPointerOverCapture = (event: PointerEvent): void => {
    if (!attached) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    // 自己的黑框里不拦：滚轮、选字复制照常。
    if (target.closest('[data-spectate-window]') !== null) return;
    // 输入框 / 可编辑区不拦（contenteditable 含裸属性 ""，排除 contenteditable="false"）；select 也放行。
    if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null) return;
    // 只拦官方会话行（data-row-key={`session:${node.id}`}）：工作区文件夹行（workspace:...）、
    // 新会话 / 搜索按钮、侧栏其他元素与账户通知区一律放行（官方 Tooltip 正常）。
    if (target.closest('[data-row-key^="session:"]') === null) return;
    // 只截停冒泡（window 捕获阶段即到此为止，到不了 document / React 根容器的事件代理），
    // 绝不 preventDefault，也不拦 pointerout / pointerdown / click / wheel。
    event.stopPropagation();
  };

  const attach = (): void => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    document.documentElement.setAttribute(SPECTATE_ACTIVE_ATTR, '1');
    const style = document.createElement('style');
    style.setAttribute(SPECTATE_HOVER_GUARD_ATTR, '1');
    style.textContent = SPECTATE_HOVER_GUARD_CSS;
    document.head.appendChild(style);
    styleElement = style;
    window.addEventListener('pointerover', onPointerOverCapture, true);
  };

  const detach = (): void => {
    if (typeof document !== 'undefined') {
      document.documentElement.removeAttribute(SPECTATE_ACTIVE_ATTR);
      if (styleElement !== null) {
        styleElement.remove();
        styleElement = null;
      }
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('pointerover', onPointerOverCapture, true);
    }
  };

  return {
    setActive(active: boolean): void {
      if (active === attached) return;
      attached = active;
      if (attached) attach();
      else detach();
    },
    dispose(): void {
      if (!attached) return;
      attached = false;
      detach();
    },
    isActive(): boolean {
      return attached;
    },
  };
}

/** 供测试直接读到兜底 <style> 的选取器（也是判定「只剩一个」的依据）。 */
export const SPECTATE_HOVER_GUARD_SELECTOR = GUARD_STYLE_SELECTOR;
