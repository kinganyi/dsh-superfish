// @vitest-environment jsdom
/**
 * R-25 / S8：外层左侧栏入口图标专项测试。
 *
 * 锁定的验收点：
 *  - 根节点直接是 <svg>，不包 <span>/inline wrapper；
 *  - 路径用 fill="currentColor" 继承宿主官方按钮颜色，无硬编码 #0F1115；
 *  - 不自行写 opacity/color，亮暗色与选中态完全交给宿主；
 *  - 默认 18px，size 透传生效，viewBox 使用预置常量；
 *  - SuperfishRailIcon 同样直接返回 <svg>，无 wrapper、无旧鲸鱼实心标志。
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SuperfishRailIcon } from "../src/client/index.tsx";
import { SuperfishNavIcon } from "../src/client/navigation/SuperfishNavIcon.tsx";
import {
  SUPERFISH_LINE_ICON_PATH,
  SUPERFISH_LINE_ICON_VIEWBOX,
} from "../src/client/navigation/superfishLineIconPath.ts";

afterEach(cleanup);

describe("SuperfishNavIcon（外层左侧栏入口线条鲸鱼）", () => {
  it("直接返回 <svg> 根节点、无 span wrapper，默认 18px 且 viewBox 来自预置常量", () => {
    const { container } = render(<SuperfishNavIcon />);
    const root = container.firstElementChild;
    expect(container.childElementCount).toBe(1);
    expect(root?.tagName.toLowerCase()).toBe("svg");
    expect(root?.querySelector("span")).toBeNull();
    expect(root?.querySelector("img")).toBeNull();
    expect(root?.getAttribute("width")).toBe("18");
    expect(root?.getAttribute("height")).toBe("18");
    expect(root?.getAttribute("viewBox")).toBe(SUPERFISH_LINE_ICON_VIEWBOX);
    expect(root?.getAttribute("aria-hidden")).toBe("true");
    expect(root?.getAttribute("focusable")).toBe("false");
    expect(root?.getAttribute("fill")).toBe("none");
    expect((root as SVGElement).style.display).toBe("block");
    expect((root as SVGElement).style.flexShrink).toBe("0");
  });

  it("内部 path 使用完整预置几何且 fill=currentColor，无硬编码 #0F1115，不设固定颜色/透明度", () => {
    const { container } = render(<SuperfishNavIcon />);
    const root = container.firstElementChild as SVGElement;
    const paths = root.querySelectorAll("path");
    expect(paths).toHaveLength(1);
    const path = paths[0]!;
    expect(path.getAttribute("d")).toBe(SUPERFISH_LINE_ICON_PATH);
    expect(path.getAttribute("fill")).toBe("currentColor");
    expect(path.getAttribute("stroke")).toBeNull();
    expect(root.outerHTML.toLowerCase()).not.toContain("#0f1115");
    expect(root.getAttribute("opacity")).toBeNull();
    expect(root.style.opacity).toBe("");
    expect(root.getAttribute("color")).toBeNull();
    expect(root.style.color).toBe("");
    expect(root.getAttribute("style")).not.toMatch(/opacity|color/i);
  });

  it("size 透传：size=24 时宽高均为 24，viewBox 不变", () => {
    const { container } = render(<SuperfishNavIcon size={24} />);
    const root = container.firstElementChild as SVGElement;
    expect(root.getAttribute("width")).toBe("24");
    expect(root.getAttribute("height")).toBe("24");
    expect(root.getAttribute("viewBox")).toBe(SUPERFISH_LINE_ICON_VIEWBOX);
  });
});

describe("SuperfishRailIcon（外层侧栏入口注册用包装）", () => {
  it("直接返回 <svg>、没有旧 span wrapper，默认 18px、路径继承 currentColor", () => {
    const { container } = render(<SuperfishRailIcon />);
    const root = container.firstElementChild;
    expect(container.childElementCount).toBe(1);
    expect(root?.tagName.toLowerCase()).toBe("svg");
    expect(root?.querySelector("span")).toBeNull();
    expect(root?.getAttribute("width")).toBe("18");
    expect(root?.getAttribute("height")).toBe("18");
    expect(root?.getAttribute("viewBox")).toBe(SUPERFISH_LINE_ICON_VIEWBOX);
    expect(root?.querySelector("path")?.getAttribute("fill")).toBe("currentColor");
    expect(root?.getAttribute("style")).not.toMatch(/opacity|color/i);
  });

  it("active 仅保留在调用签名兼容层：常态与选中态都不自行写 opacity/颜色，size 透传", () => {
    for (const active of [false, true]) {
      const { container, unmount } = render(
        <SuperfishRailIcon size={24} active={active} />,
      );
      const root = container.firstElementChild as SVGElement;
      expect(root.tagName.toLowerCase()).toBe("svg");
      expect(root.getAttribute("width")).toBe("24");
      expect(root.getAttribute("height")).toBe("24");
      expect(root.getAttribute("opacity")).toBeNull();
      expect(root.style.opacity).toBe("");
      expect(root.style.color).toBe("");
      expect(root.querySelector("path")?.getAttribute("fill")).toBe("currentColor");
      unmount();
    }
  });

  it("外层 SuperfishRailIcon 不再渲染金色实心 SuperfishBrandMark", () => {
    const { container } = render(<SuperfishRailIcon active />);
    expect(container.querySelector("span")).toBeNull();
    expect(container.querySelectorAll("svg")).toHaveLength(1);
    expect(container.querySelectorAll("path")).toHaveLength(1);
    expect(container.querySelector("img")).toBeNull();
  });
});
