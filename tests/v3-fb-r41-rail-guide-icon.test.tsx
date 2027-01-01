// @vitest-environment jsdom
/**
 * R-41（IN-2026-12-29-003）：右侧栏开始页「SuperFish 项目助手」入口显示自家小鲸鱼图标。
 *
 * 根因：宿主 `GuideBody.tsx` 的 EntryBox 取 `const Icon = entry.icon ?? CubeGlyph`，
 * 我们的 `sidebarRightTabs.register` guide 条目缺 `icon` 字段，就被画成默认方块占位。
 * 锁定的验收点：
 *  - guide[0] 保留原 `id`/`order`/`title`/`description` 四字段，并携带 `icon` 函数；
 *  - 按宿主 EntryBox 的实际传参（有 description 时 `size=26`，无 description 时 `size=22`）
 *    渲染该图标，产出透明底金黄小鲸鱼 SVG（4 条 #FFC905 + 2 条 #FEF5E6），而不是占位方块；
 *  - 图标接受宿主 IconProps 的 `{ size, className }`：显式 26 / 22 与缺省 22 均正确，透传 className。
 */
import { createElement, type ComponentType } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applySidebarRail } from "../src/client/sidebar-rail/index.tsx";
import type { RailClient } from "../src/client/sidebar-rail/client.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.querySelectorAll("style[data-superfish-siderail]").forEach((node) => node.remove());
});

type GuideIconComponent = ComponentType<{ size?: number; className?: string }>;

interface GuideEntryDef {
  id: string;
  order: number;
  title: () => string;
  description?: () => string;
  icon?: GuideIconComponent;
}

interface TabDefinition {
  id?: string;
  kind?: string;
  guide?: GuideEntryDef[];
}

/** 最小 ctx：只捕获 sidebarRightTabs.register 的实参；slots 注入按宿主行为返回 disposer。 */
function mountRail(): { dispose: () => void; tabDef: TabDefinition; tabRegister: ReturnType<typeof vi.fn> } {
  const tabRegister = vi.fn((_definition: Record<string, unknown>) => () => {});
  const unreg = vi.fn();
  const register = vi.fn((_options: Record<string, unknown>, _component: unknown) => unreg);
  const inject = vi.fn((_name: string, cb: () => () => void) => {
    const inner = cb();
    return () => { if (typeof inner === "function") inner(); };
  });
  const ctx = {
    slots: { inject, register },
    effect: vi.fn(),
    get: vi.fn((name: string) => (name === "sidebarRightTabs" ? { register: tabRegister } : undefined)),
  };
  // 最小 mock：挂载期只构造 store，不调用 RailClient 的任何方法。
  const client = {} as RailClient;
  const dispose = applySidebarRail(ctx as never, { client });
  expect(tabRegister).toHaveBeenCalledTimes(1);
  const tabDef = tabRegister.mock.calls[0]![0] as TabDefinition;
  return { dispose, tabDef, tabRegister };
}

describe("R-41 · 右侧栏指南条目小鲸鱼图标", () => {
  it("guide[0] 保留 open / order 35 / 原标题与描述，并新增 icon 函数", () => {
    const { dispose, tabDef } = mountRail();
    try {
      expect(tabDef.id).toBe("superfish-rail");
      expect(tabDef.kind).toBe("superfish-rail");
      const guide = tabDef.guide ?? [];
      expect(guide).toHaveLength(1);
      const entry = guide[0]!;
      expect(entry.id).toBe("open");
      expect(entry.order).toBe(35);
      expect(entry.title()).toBe("SuperFish 项目助手");
      expect(entry.description?.()).toBe("项目资料、提示词便签、项目成果");
      expect(typeof entry.icon).toBe("function");
    } finally {
      dispose();
    }
  });

  it("宿主有 description 时传 size=26：渲染出 26×26 透明底金黄小鲸鱼 SVG，不是方块占位", () => {
    const { dispose, tabDef } = mountRail();
    try {
      const Icon = tabDef.guide![0]!.icon!;
      const { container } = render(createElement(Icon, { size: 26 }));
      const svg = container.querySelector("svg");
      expect(svg).not.toBeNull();
      expect(svg!.getAttribute("width")).toBe("26");
      expect(svg!.getAttribute("height")).toBe("26");
      expect(svg!.getAttribute("viewBox")).toBe("0 0 319 263");
      expect(svg!.getAttribute("aria-hidden")).toBe("true");
      expect(svg!.querySelectorAll('path[fill="#FFC905"]')).toHaveLength(4);
      expect(svg!.querySelectorAll('path[fill="#FEF5E6"]')).toHaveLength(2);
      // 宿主 CubeGlyph 占位是 currentColor 描边图形；小鲸鱼是纯填充路径，无占位方块、无深色底板。
      expect(svg!.getAttribute("fill")).toBeNull();
      expect(svg!.getAttribute("stroke")).toBeNull();
      expect(container.querySelector("rect")).toBeNull();
      expect(svg!.querySelectorAll("path")).toHaveLength(6);
      // 外层是居中包装 span，而不是带 placeholderInk 的占位元素。
      const wrapper = container.firstElementChild as HTMLElement;
      expect(wrapper.tagName).toBe("SPAN");
      expect(wrapper.style.display).toBe("inline-flex");
      expect(wrapper.style.alignItems).toBe("center");
      expect(wrapper.style.justifyContent).toBe("center");
      expect(wrapper.className).toBe("");
    } finally {
      dispose();
    }
  });

  it("无 description 的 size=22 与缺省尺寸都渲染为 22px 小鲸鱼，均不抛错", () => {
    const { dispose, tabDef } = mountRail();
    try {
      const Icon = tabDef.guide![0]!.icon!;
      const sized = render(createElement(Icon, { size: 22 }));
      const svg22 = sized.container.querySelector("svg");
      expect(svg22).not.toBeNull();
      expect(svg22!.getAttribute("width")).toBe("22");
      expect(svg22!.getAttribute("height")).toBe("22");
      expect(svg22!.querySelector('path[fill="#FFC905"]')).not.toBeNull();
      sized.unmount();
      const bare = render(createElement(Icon, {}));
      const svgDefault = bare.container.querySelector("svg");
      expect(svgDefault).not.toBeNull();
      expect(svgDefault!.getAttribute("width")).toBe("22");
      expect(svgDefault!.getAttribute("height")).toBe("22");
      expect(svgDefault!.querySelectorAll('path[fill="#FFC905"]')).toHaveLength(4);
    } finally {
      dispose();
    }
  });

  it("透传宿主 className：注册图标时保留宿主传入的类名并保持居中包装", () => {
    const { dispose, tabDef } = mountRail();
    try {
      const Icon = tabDef.guide![0]!.icon!;
      const { container } = render(createElement(Icon, { size: 26, className: "hostGlyphClass" }));
      const wrapper = container.firstElementChild as HTMLElement;
      expect(wrapper.tagName).toBe("SPAN");
      expect(wrapper.className).toBe("hostGlyphClass");
      expect(wrapper.querySelector("svg")?.getAttribute("width")).toBe("26");
      expect(wrapper.querySelectorAll('path[fill="#FFC905"]')).toHaveLength(4);
    } finally {
      dispose();
    }
  });
});
