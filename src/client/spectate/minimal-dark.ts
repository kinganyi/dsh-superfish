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
