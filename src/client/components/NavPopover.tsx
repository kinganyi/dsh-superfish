/**
 * 浮层导航（Popover Nav）—— 留在 `.sf-root` 内，用 `position: absolute` 贴面板左边缘展开。
 *
 * 为什么不用 portal：`portal` 到 `document.body` 会让浮层脱离 `.sf-root`，
 * `--sf-glass-*` 等主题变量继承不到，浮层立刻退化成一张纯白卡片。
 *
 * 为什么是 absolute 而不是 fixed：`fixed` 的包含块是**浏览器视口**，而插件面板从 DSH
 * 外壳侧边栏右侧才开始（真机约 355px），于是浮层会落在别人的侧边栏上；同时任何带
 * `backdrop-filter` / `filter` / `contain: paint` 的祖先都会把 fixed 的包含块劫持成
 * 自己那块玻璃。改为相对 `.sf-root` 的 absolute 之后，浮层始终留在面板内，并靠
 * `.sf-root { overflow: hidden }` 自然裁剪。
 *
 * 触发方式：界面左侧热区悬停自动展开（由外壳负责延时），Esc / 点击外部 / 选中项后收起。
 *
 * 版式（对齐原型的分组语义）：
 *  - 主面板：竖排三个核心工作域（项目跟进 / 知识记忆 / BOT 角色）；
 *  - 工具条：主面板下方独立的一条横向胶囊（设置 / 进化）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { isImeComposing } from "../utils/keyboard.ts";

const STROKE = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.6,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

function Glyph(props: { readonly children: ReactNode }): ReactNode {
  return (
    <span className="sf-navpop-glyph" aria-hidden="true">
      <svg viewBox="0 0 20 20" width="18" height="18" style={STROKE}>
        {props.children}
      </svg>
    </span>
  );
}

/** 项目跟进：四宫格仪表盘。 */
export function IconProjects(): ReactNode {
  return (
    <Glyph>
      <rect x="3" y="3" width="6" height="6" />
      <rect x="11" y="3" width="6" height="4.5" />
      <rect x="3" y="11" width="6" height="6" />
      <rect x="11" y="9.5" width="6" height="7.5" />
    </Glyph>
  );
}

/** 知识记忆：层叠的知识面。 */
export function IconMemory(): ReactNode {
  return (
    <Glyph>
      <path d="M10 3 17 6.5 10 10 3 6.5Z" />
      <path d="M3 10.2 10 13.7 17 10.2" />
      <path d="M3 13.9 10 17.4 17 13.9" />
    </Glyph>
  );
}

/** BOT 角色：个体实体。 */
export function IconBots(): ReactNode {
  return (
    <Glyph>
      <circle cx="10" cy="7" r="3.2" />
      <path d="M4 17c0-3.1 2.7-5.2 6-5.2s6 2.1 6 5.2" />
    </Glyph>
  );
}

/** 进化：自我更新回路。 */
export function IconEvolution(): ReactNode {
  return (
    <Glyph>
      <path d="M16.4 9.2A6.5 6.5 0 0 0 5 6.1" />
      <path d="M4.6 3.6v3.2h3.2" />
      <path d="M3.6 10.8A6.5 6.5 0 0 0 15 13.9" />
      <path d="M15.4 16.4v-3.2h-3.2" />
    </Glyph>
  );
}

/** 设置：内核滑杆。 */
export function IconSettings(): ReactNode {
  return (
    <Glyph>
      <path d="M4 6.2h12" />
      <path d="M4 13.8h12" />
      <circle cx="8" cy="6.2" r="1.9" fill="currentColor" stroke="none" />
      <circle cx="13" cy="13.8" r="1.9" fill="currentColor" stroke="none" />
    </Glyph>
  );
}

export interface NavPopoverItem {
  readonly id: string;
  readonly label: string;
  readonly badge?: number;
  readonly icon: ReactNode;
}

export interface NavPopoverProps {
  readonly open: boolean;
  /** 主面板竖排项（核心工作域）。 */
  readonly mainItems: readonly NavPopoverItem[];
  /** 主面板下方工具条项（设置 / 进化）。 */
  readonly toolItems: readonly NavPopoverItem[];
  readonly current: string;
  readonly onSelect: (id: string) => void;
  readonly onClose: () => void;
  /** 鼠标进入浮层：取消外壳的收起倒计时。 */
  readonly onHoverStart?: () => void;
  /** 鼠标离开浮层：交给外壳安排收起倒计时。 */
  readonly onHoverEnd?: () => void;
}

export function NavPopover(props: NavPopoverProps): ReactNode {
  const { open, mainItems, toolItems, current, onSelect, onClose, onHoverStart, onHoverEnd } = props;
  const stackRef = useRef<HTMLDivElement | null>(null);
  const [activeIndex, setActiveIndex] = useState<number>(0);
  /**
   * 退场靠一个短促的 mounted 尾门：`open` 落下后再保留 90ms，让收起动画跑完。
   * 收比开更快（150ms → 90ms），手感上「干脆利落」，不是缓慢淡出。
   */
  const [mounted, setMounted] = useState<boolean>(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const id = window.setTimeout(() => setMounted(false), 90);
    return () => window.clearTimeout(id);
  }, [open]);

  /** 主面板与工具条合成一条连续键盘序列，↑↓ 可以跨面板走。 */
  const flatItems = useMemo(() => [...mainItems, ...toolItems], [mainItems, toolItems]);
  const currentIndex = useMemo(() => flatItems.findIndex((item) => item.id === current), [flatItems, current]);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(currentIndex >= 0 ? currentIndex : 0);
    const id = window.setTimeout(() => stackRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, [open, currentIndex]);

  const commit = useCallback(
    (id: string): void => {
      onSelect(id);
      onClose();
    },
    [onSelect, onClose],
  );

  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as (Node & { closest?: (sel: string) => Element | null }) | null;
      if (!target) return;
      if (stackRef.current?.contains(target)) return;
      if (typeof target.closest === "function" && target.closest("[data-sf-nav-trigger]")) return;
      onClose();
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setActiveIndex((prev) => {
          const total = flatItems.length;
          if (total === 0) return 0;
          return event.key === "ArrowDown" ? (prev + 1) % total : (prev - 1 + total) % total;
        });
        return;
      }
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        const picked = flatItems[activeIndex];
        if (picked) commit(picked.id);
        return;
      }
      if (event.key === "Tab") onClose();
    };

    document.addEventListener("mousedown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, flatItems, activeIndex, commit, onClose]);

  if (!mounted) return null;
  const closing = !open;

  const renderItem = (item: NavPopoverItem, index: number, variant: "row" | "tool"): ReactNode => {
    const isCurrent = item.id === current;
    return (
      <button
        key={item.id}
        type="button"
        role="menuitem"
        aria-current={isCurrent ? "page" : undefined}
        data-active={activeIndex === index ? "true" : undefined}
        data-current={isCurrent ? "true" : undefined}
        className={variant === "row" ? "sf-navpop-item" : "sf-navpop-tool"}
        onMouseEnter={() => setActiveIndex(index)}
        onClick={() => commit(item.id)}
      >
        {item.icon}
        <span className="sf-navpop-label">{item.label}</span>
        {typeof item.badge === "number" && item.badge > 0 && (
          <span className="sf-navpop-badge">{item.badge}</span>
        )}
      </button>
    );
  };

  return (
    <div
      ref={stackRef}
      className="sf-navpop-stack"
      data-closing={closing ? "true" : undefined}
      role="menu"
      aria-label="SuperFish 主导航"
      tabIndex={-1}
      aria-hidden={closing ? true : undefined}
      onMouseEnter={closing ? undefined : onHoverStart}
      onMouseLeave={closing ? undefined : onHoverEnd}
    >
      <div className="sf-navpop">
        {mainItems.map((item, index) => renderItem(item, index, "row"))}
      </div>
      {toolItems.length > 0 && (
        <div className="sf-navpop-tools">
          {toolItems.map((item, index) => renderItem(item, mainItems.length + index, "tool"))}
        </div>
      )}
    </div>
  );
}
