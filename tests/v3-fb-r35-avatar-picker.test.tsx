// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AvatarPicker } from "../src/client/pages/bots/AvatarPicker.tsx";
import { SUIT_NAMES } from "../src/client/pages/bots/avatar.ts";
import { partnerStyles } from "../src/client/stage-n1/partner-bot/styles.ts";

const bot = { botId: "r35-verify-bot", name: "云杉" };

afterEach(cleanup);

function renderPicker() {
  const onChange = vi.fn();
  const onBusy = vi.fn();
  const view = render(
    <AvatarPicker bot={bot} value={2} onChange={onChange} busy={false} onBusy={onBusy} />,
  );
  return { ...view, onChange, onBusy };
}

describe("R-35 更换头像弹窗：头像格子结构与居中契约", () => {
  it("内置头像的每个选项都是可访问的 radio，点击触发对应 onChange", () => {
    const { onChange } = renderPicker();
    const group = screen.getByRole("radiogroup", { name: "内置头像" });
    expect(SUIT_NAMES).toHaveLength(15);
    expect(within(group).getAllByRole("radio")).toHaveLength(SUIT_NAMES.length);

    SUIT_NAMES.forEach((name, index) => {
      const radio = within(group).getByRole("radio", { name }) as HTMLInputElement;
      expect(radio.value).toBe(String(index));
      expect(radio.checked).toBe(index === 2);
    });

    const ice = within(group).getByRole("radio", { name: "冰蓝" }) as HTMLInputElement;
    fireEvent.click(ice);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith(SUIT_NAMES.indexOf("冰蓝"));
  });

  it("每个格子使用专用类名的三层结构，选中角标不参与 flex 布局", () => {
    const { container } = renderPicker();
    const labels = Array.from(container.querySelectorAll<HTMLLabelElement>(".sf-avatar-suits > label"));
    expect(labels).toHaveLength(SUIT_NAMES.length);

    labels.forEach((label, index) => {
      expect(label.classList.contains("sf-avatar-option")).toBe(true);
      expect(label.getAttribute("data-selected")).toBe(String(index === 2));
      expect(label.textContent?.trim()).toBe(SUIT_NAMES[index]);

      const radio = label.querySelector<HTMLInputElement>(":scope > input.sf-avatar-radio");
      expect(radio?.type).toBe("radio");
      expect(radio?.name).toBeTruthy();

      const icon = label.querySelector<HTMLElement>(":scope > .sf-avatar-icon");
      expect(icon).not.toBeNull();
      expect(icon?.getAttribute("aria-hidden")).toBe("true");
      expect(icon?.children).toHaveLength(1);

      const name = label.querySelector<HTMLElement>(":scope > .sf-avatar-name");
      expect(name?.textContent).toBe(SUIT_NAMES[index]);

      const check = label.querySelector<HTMLElement>(":scope > .sf-avatar-check");
      if (index === 2) {
        expect(check).not.toBeNull();
        expect(check?.getAttribute("aria-hidden")).toBe("true");
        expect(check?.querySelector("svg")).not.toBeNull();
      } else {
        expect(check).toBeNull();
      }
    });

    // 机器人 SVG 与 Plate 人物插画都必须进入固定的图标容器，不能再被当成直接 span 节点误判。
    expect(labels[0]?.querySelector(".sf-avatar-icon > svg.sf-crew-diver")).not.toBeNull();
    expect(labels[9]?.querySelector(".sf-avatar-icon > .folio-actor")).not.toBeNull();
  });

  it("两套样式统一为收窄后的专用类选择器，不含裸 span 误伤与 hover 位移动画", () => {
    const sources = [
      { name: "partner-bot/styles", css: partnerStyles },
    ];

    for (const { name, css } of sources) {
      const normalized = css.replace(/\s+/g, " ");
      const compact = normalized.replace(/\s+/g, "");

      // 误伤 Plate 根 span 与普通 span 的裸选择器必须消失；专用类不能匹配该模式。
      expect(normalized, `${name}: bare direct span selector`).not.toMatch(
        /\.sf-avatar-suits\s+label\s*>\s*span(?![-\w])/,
      );
      expect(normalized, `${name}: direct folio-actor selector`).not.toMatch(
        /\.sf-avatar-suits\s+label\s*>\s*\.folio-actor\b/,
      );
      // 格子内部禁止横向切换或 hover 上下位移。
      expect(normalized, `${name}: row layout`).not.toMatch(
        /\.sf-avatar-suits[^{}]*\{[^{}]*flex-direction\s*:\s*row\b/,
      );
      expect(normalized, `${name}: hover translate`).not.toMatch(
        /\.sf-avatar-suits[^{}]*(?::hover|\[data-selected=true\])[^{}]*\{[^{}]*translateY/,
      );

      expect(compact).toContain("repeat(5,minmax(0,1fr))");
      expect(compact).toContain("min-height:92px");
      expect(compact).toContain("flex-direction:column;align-items:center;justify-content:center;gap:6px");
      expect(compact).toContain("border:1.5pxsolidtransparent;border-radius:10px");
      expect(compact).toContain("container:sf-avatar/inline-size");
      for (const className of [
        "sf-avatar-option", "sf-avatar-radio", "sf-avatar-icon", "sf-avatar-name", "sf-avatar-check",
      ]) {
        expect(compact, `${name}: missing .${className}`).toContain(`.${className}`);
      }
    }

    // 弹窗内保留 380px 窄容器的三列回退，且保持纵向居中。
    expect(partnerStyles).toContain("@container sf-avatar (max-width:438px)");
    expect(partnerStyles).toMatch(/@container sf-avatar \(max-width:438px\)\{[\s\S]*?\.n1b-modal \.sf-avatar-suits\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)\}/);
  });
});
