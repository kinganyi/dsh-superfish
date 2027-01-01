// @vitest-environment jsdom
/**
 * Foundation primitives contract tests (`tests/ui-foundation-primitives.test.tsx`).
 *
 * Covers:
 *  - UI_PRIMITIVES_CSS compliance + in-memory mutation self-proof (field-sizing
 *    content / !important / raw hex / 12px type / legacy .sf-textarea / bad
 *    archetype width MUST all fail the checker).
 *  - surface-styles injection chain (attr + version "v3" unchanged, both new
 *    stylesheets appended, acquired style tag carries them).
 *  - SfDialog `archetype` widths / layout mapping / panelStyle filtering /
 *    backwards compatibility / non-blocking OverlayManager safety.
 *  - SfField + SfInput + SfTextarea auto-grow (scrollHeight, 160px cap,
 *    ResizeObserver + window-resize fallback, rows default 2).
 *  - SfButton variants/loading/success, SfSwitch anti-fake-switch contract,
 *    SfTabs sliding indicator + keyboard + direction marker.
 *  - icons.ts new linear icons (1.5px default) without disturbing old 1.8px ones;
 *    ui/index.ts barrel exports; TSX/CSS static discipline.
 */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type CSSProperties, type ReactElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SfField, SfFieldContext, useSfField } from "../src/client/components/ui/SfField.tsx";
import { SfInput } from "../src/client/components/ui/SfInput.tsx";
import { SfTextarea } from "../src/client/components/ui/SfTextarea.tsx";
import { SfButton } from "../src/client/components/ui/SfButton.tsx";
import { SfSwitch } from "../src/client/components/ui/SfSwitch.tsx";
import { SfTabs } from "../src/client/components/ui/SfTabs.tsx";
import { SfDialog } from "../src/client/components/ui/SfDialog.tsx";
import { SfPresence } from "../src/client/components/ui/motion.tsx";
import * as Ui from "../src/client/components/ui/index.ts";
import {
  SF_ICONS,
  SfBookIcon,
  SfChatIcon,
  SfCheckIcon,
  SfCloseIcon,
  SfFilterIcon,
  SfIcon,
  SfImageIcon,
  SfMoreIcon,
  SfPlayIcon,
  SfRotateIcon,
  SfSendIcon,
  SfSparkleIcon,
  SfUsersIcon,
} from "../src/client/components/ui/icons.ts";
import {
  UI_PRIMITIVES_CSS,
  isUiPrimitivesCssSafe,
  uiPrimitivesCssViolations,
} from "../src/client/styles/uiPrimitives.ts";
import { UI_MOTION_CSS } from "../src/client/styles/motion.ts";
import {
  SURFACE_STYLES_CSS,
  SURFACE_STYLE_ATTR,
  SURFACE_STYLE_SELECTOR,
  SURFACE_STYLE_VERSION,
  acquireSurfaceStyles,
  releaseSurfaceStyles,
} from "../src/client/platform/surface-styles.ts";
import { getOverlayStack } from "../src/client/platform/overlay-manager.ts";

const originalOffsetLeft = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetLeft");
const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");
const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "scrollHeight");
const originalRaf = Object.getOwnPropertyDescriptor(window, "requestAnimationFrame");
const originalCaf = Object.getOwnPropertyDescriptor(window, "cancelAnimationFrame");

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalOffsetLeft) Object.defineProperty(HTMLElement.prototype, "offsetLeft", originalOffsetLeft);
  if (originalOffsetWidth) Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalOffsetWidth);
  if (originalScrollHeight) Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", originalScrollHeight);
  if (originalRaf) Object.defineProperty(window, "requestAnimationFrame", originalRaf);
  if (originalCaf) Object.defineProperty(window, "cancelAnimationFrame", originalCaf);
  document.querySelectorAll("[data-test-window-controls]").forEach((el) => el.remove());
});

function readSrc(rel: string): string {
  return readFileSync(resolve(process.cwd(), rel), "utf8");
}

function stubSynchronousFrames(): void {
  Object.defineProperty(window, "requestAnimationFrame", {
    configurable: true,
    writable: true,
    value: (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    },
  });
  Object.defineProperty(window, "cancelAnimationFrame", {
    configurable: true,
    writable: true,
    value: () => {},
  });
}

/* -------------------------------------------------------------------------- */
/* CSS compliance + mutation self-proof                                       */
/* -------------------------------------------------------------------------- */

describe("UI_PRIMITIVES_CSS 契约与可失败自证", () => {
  it("原生 CSS 合规：无 !important/裸 hex/裸色函数；字号仅 15/16/18/20；textarea 显式 field-sizing: normal", () => {
    expect(isUiPrimitivesCssSafe(UI_PRIMITIVES_CSS)).toBe(true);
    expect(uiPrimitivesCssViolations(UI_PRIMITIVES_CSS)).toEqual([]);
    expect(UI_PRIMITIVES_CSS).not.toContain("!important");
    expect(UI_PRIMITIVES_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(UI_PRIMITIVES_CSS).not.toMatch(/\b(?:rgba?|hsla?)\s*\(/i);
    expect(UI_PRIMITIVES_CSS).not.toContain("color-mix(");
    expect(UI_PRIMITIVES_CSS).toContain("field-sizing: normal;");
    expect(UI_PRIMITIVES_CSS).not.toContain("field-sizing: content");
    // Legacy `.sf-textarea` must not be referenced anywhere (only `.sf-ui-textarea`).
    expect(UI_PRIMITIVES_CSS).not.toMatch(/(?:^|[^-\w])\.sf-textarea\b/);
    // Motion declarations stay single-sourced in motion.ts.
    expect(UI_PRIMITIVES_CSS).not.toMatch(/(?:^|[;{\s])(?:animation|transition)(?:-property|-duration|-timing-function|-delay)?\s*:/i);
    expect(UI_PRIMITIVES_CSS).not.toContain("@keyframes");
    // Type scale: only 15/16/18/20px, never < 15px.
    const sizes = [...UI_PRIMITIVES_CSS.matchAll(/font-size\s*:\s*([^;]+);/gi)].map((m) => m[1].trim());
    expect(sizes.length).toBeGreaterThanOrEqual(10);
    for (const size of sizes) {
      expect(["15px", "16px", "18px", "20px"]).toContain(size);
    }
    // Archetype rules exist with exact fixed widths and auto height.
    for (const [kind, width] of [
      ["confirm", "460px"],
      ["form", "600px"],
      ["inspect", "640px"],
      ["picker", "520px"],
    ] as const) {
      expect(UI_PRIMITIVES_CSS).toContain(`.sf-dialog-panel[data-sf-archetype="${kind}"]`);
      expect(UI_PRIMITIVES_CSS).toContain(`min(var(--sf-dialog-w, ${width}), calc(100vw - 64px))`);
    }
    expect(UI_PRIMITIVES_CSS).toContain("height: auto;");
    expect(UI_PRIMITIVES_CSS).toContain("padding: 16px 20px;");
    expect(UI_PRIMITIVES_CSS).toContain("padding: 20px 24px;");
    expect(UI_PRIMITIVES_CSS).toContain("padding: 12px 20px;");
    expect(UI_PRIMITIVES_CSS).toContain("@container sf-form");
  });

  it("内存变异自证：field-sizing: content / !important / 裸 hex / 12px / 旧 .sf-textarea / 坏宽度全部判坏", () => {
    // 1) textarea 退回 field-sizing: content
    const badTextarea = UI_PRIMITIVES_CSS.replace("field-sizing: normal;", "field-sizing: content;");
    expect(badTextarea).not.toBe(UI_PRIMITIVES_CSS);
    expect(isUiPrimitivesCssSafe(badTextarea)).toBe(false);
    expect(uiPrimitivesCssViolations(badTextarea)).toContain("textarea:field-sizing-normal-missing");
    expect(uiPrimitivesCssViolations(badTextarea)).toContain("textarea:field-sizing-content-forbidden");

    // 2) !important
    const badImportant = `${UI_PRIMITIVES_CSS}\n.sf-ui-btn { color: var(--sf-ink) !important; }\n`;
    expect(isUiPrimitivesCssSafe(badImportant)).toBe(false);
    expect(uiPrimitivesCssViolations(badImportant)).toContain("important-forbidden");

    // 3) 裸 hex
    const badHex = `${UI_PRIMITIVES_CSS}\n.sf-ui-btn { background: #ff0000; }\n`;
    expect(isUiPrimitivesCssSafe(badHex)).toBe(false);
    expect(uiPrimitivesCssViolations(badHex)).toContain("raw-hex-colour");

    // 4) 12px 字号（低于 15px 下限且不在四档内）
    const badFont = UI_PRIMITIVES_CSS.replace("font-size: 15px;", "font-size: 12px;");
    expect(badFont).not.toBe(UI_PRIMITIVES_CSS);
    expect(isUiPrimitivesCssSafe(badFont)).toBe(false);
    expect(uiPrimitivesCssViolations(badFont).some((v) => v.startsWith("font-size-out-of-scale"))).toBe(true);

    // 5) 挂回旧 .sf-textarea 类
    const badLegacy = `${UI_PRIMITIVES_CSS}\n.sf-textarea { field-sizing: content; }\n`;
    expect(isUiPrimitivesCssSafe(badLegacy)).toBe(false);
    expect(uiPrimitivesCssViolations(badLegacy)).toContain("legacy-sf-textarea-reference");

    // 6) 篡改 form 原型宽度
    const badWidth = UI_PRIMITIVES_CSS.replace(
      "min(var(--sf-dialog-w, 600px), calc(100vw - 64px))",
      "min(var(--sf-dialog-w, 600px), calc(100vw - 96px))",
    );
    expect(isUiPrimitivesCssSafe(badWidth)).toBe(false);
    expect(uiPrimitivesCssViolations(badWidth)).toContain("archetype-width:form");

    // 7) 把动效混进 primitives（必须留在 motion.ts）
    const badMotion = `${UI_PRIMITIVES_CSS}\n.sf-ui-btn { transition: transform 185ms var(--sf-ease-out); }\n`;
    expect(isUiPrimitivesCssSafe(badMotion)).toBe(false);
    expect(uiPrimitivesCssViolations(badMotion)).toContain("motion-must-live-in-motion-ts");
  });
});

/* -------------------------------------------------------------------------- */
/* surface-styles injection chain                                             */
/* -------------------------------------------------------------------------- */

describe("surface-styles 注入链接线", () => {
  it("SURFACE_STYLE_ATTR / VERSION 'v3' / SELECTOR 保持不变；最终 CSS 末尾拼入 UI_PRIMITIVES_CSS 与 UI_MOTION_CSS", () => {
    expect(SURFACE_STYLE_ATTR).toBe("data-sf-surface-styles");
    expect(SURFACE_STYLE_VERSION).toBe("v3");
    expect(SURFACE_STYLE_SELECTOR).toBe('style[data-sf-surface-styles="v3"]');
    expect(SURFACE_STYLES_CSS).toContain(UI_PRIMITIVES_CSS);
    expect(SURFACE_STYLES_CSS).toContain(UI_MOTION_CSS);
    expect(SURFACE_STYLES_CSS.endsWith(UI_MOTION_CSS)).toBe(true);
    expect(SURFACE_STYLES_CSS.indexOf(UI_PRIMITIVES_CSS)).toBeLessThan(SURFACE_STYLES_CSS.indexOf(UI_MOTION_CSS));
    expect(SURFACE_STYLES_CSS).toContain('.sf-dialog-panel[data-sf-archetype="form"]');
    expect(SURFACE_STYLES_CSS).toContain("@media (prefers-reduced-motion: reduce)");
  });

  it("acquireSurfaceStyles 注入的 style 标签同时携带原语与动效规则", () => {
    const doc = document.implementation.createHTMLDocument("styles");
    const el = acquireSurfaceStyles(doc);
    expect(el).toBeTruthy();
    expect(el?.getAttribute(SURFACE_STYLE_ATTR)).toBe("v3");
    const text = el?.textContent ?? "";
    expect(text).toContain(".sf-ui-textarea");
    expect(text).toContain("field-sizing: normal;");
    expect(text).toContain(".sf-dialog-panel[data-sf-archetype=\"confirm\"]");
    expect(text).toContain(".sf-press");
    releaseSurfaceStyles(doc);
  });
});

/* -------------------------------------------------------------------------- */
/* SfField / SfInput / SfTextarea                                             */
/* -------------------------------------------------------------------------- */

describe("SfField / SfInput / SfTextarea", () => {
  it("SfField 生成稳定 id：label htmlFor 对应控件，hint/error 进 aria-describedby，error 置 aria-invalid，required 星标可见", () => {
    render(
      <SfField label="名称" hint="最多 20 个字" error="名称不能为空" required>
        <SfInput />
      </SfField>,
    );
    const input = screen.getByRole("textbox") as HTMLInputElement;
    const label = document.querySelector("label.sf-ui-field-label") as HTMLLabelElement;
    expect(label).toBeTruthy();
    expect(label.htmlFor).toBe(input.id);
    expect(input.id).toMatch(/^sf-field-/);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-required")).toBe("true");
    const hint = document.querySelector(".sf-ui-field-hint") as HTMLElement;
    const error = document.querySelector(".sf-ui-field-error") as HTMLElement;
    expect(hint.textContent).toBe("最多 20 个字");
    expect(error.textContent).toBe("名称不能为空");
    expect(input.getAttribute("aria-describedby")).toBe(`${hint.id} ${error.id}`);
    expect(label.querySelector(".sf-ui-field-required")?.textContent).toBe("*");
    expect(label.querySelector(".sf-ui-field-required")?.getAttribute("aria-hidden")).toBe("true");
    expect(input.classList.contains("sf-ui-input")).toBe(true);
    expect(document.querySelector("small")).toBeNull();
    expect(document.querySelector(".sf-ui-field")?.getAttribute("data-layout")).toBe("stack");
  });

  it("无 error 时不设 aria-invalid；显式 props 优先于上下文，类名合并；inline 布局可切换", () => {
    render(
      <SfField label="备注" hint="可选" htmlFor="custom-control" layout="inline" className="extra-field">
        <SfInput id="explicit-id" aria-describedby="own-desc" className="extra-input" />
      </SfField>,
    );
    const input = screen.getByRole("textbox");
    expect(input.id).toBe("explicit-id");
    expect(input.className).toContain("sf-ui-input");
    expect(input.className).toContain("extra-input");
    expect(input.className).not.toContain("sf-textarea");
    expect(input.getAttribute("aria-invalid")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toContain("own-desc");
    expect(input.getAttribute("aria-describedby")).toContain("-hint");
    expect(document.querySelector("label")?.getAttribute("for")).toBe("custom-control");
    expect(document.querySelector(".sf-ui-field-hint")?.textContent).toBe("可选");
    expect(document.querySelector(".sf-ui-field-error")).toBeNull();
    const root = document.querySelector(".sf-ui-field") as HTMLElement;
    expect(root.classList.contains("extra-field")).toBe(true);
    expect(root.getAttribute("data-layout")).toBe("inline");
    expect(root.getAttribute("data-has-error")).toBeNull();
  });

  it("SfFieldContext 暴露 controlId/describedById/hasError 供自定义控件消费", () => {
    let seen: ReturnType<typeof useSfField> = null;
    function Probe(): ReactElement {
      seen = useSfField();
      return <span data-testid="probe" />;
    }
    render(
      <SfField label="自定义" hint="说明" error="错误">
        <Probe />
      </SfField>,
    );
    expect(SfFieldContext).toBeTruthy();
    expect(seen).not.toBeNull();
    expect(seen?.controlId).toMatch(/^sf-field-/);
    expect(seen?.hasError).toBe(true);
    expect(seen?.describedById).toContain("-hint");
    expect(seen?.describedById).toContain("-error");
  });

  it("SfTextarea 默认 rows=2、className 合并 sf-ui-textarea 且绝不挂旧 sf-textarea；显式 rows 与 minRows 回退正确", () => {
    const first = render(<SfTextarea className="extra-class" />);
    const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(textarea.getAttribute("rows")).toBe("2");
    expect(textarea.classList.contains("sf-ui-textarea")).toBe(true);
    expect(textarea.classList.contains("extra-class")).toBe(true);
    expect(textarea.classList.contains("sf-textarea")).toBe(false);
    expect(textarea.className).not.toMatch(/(^|\s)sf-textarea(\s|$)/);
    first.unmount();

    const second = render(<SfTextarea rows={5} />);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).getAttribute("rows")).toBe("5");
    second.unmount();

    render(<SfTextarea minRows={3} />);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).getAttribute("rows")).toBe("3");
  });

  it("SfTextarea 按 scrollHeight 计算高度：上限默认 160px、超限内部滚动；受控 value 变化触发重算", () => {
    Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLTextAreaElement) {
        return (this as HTMLTextAreaElement & { __testScrollHeight?: number }).__testScrollHeight ?? 80;
      },
    });
    const { rerender } = render(<SfTextarea value="一行" onChange={() => {}} />);
    const el = screen.getByRole("textbox") as HTMLTextAreaElement & { __testScrollHeight?: number };
    expect(el.style.height).toBe("80px");
    expect(el.style.overflowY).toBe("hidden");
    expect(screen.getByRole("textbox").getAttribute("aria-invalid")).toBeNull();

    el.__testScrollHeight = 240;
    rerender(<SfTextarea value="两行内容" onChange={() => {}} />);
    expect(el.style.height).toBe("160px");
    expect(el.style.overflowY).toBe("auto");

    el.__testScrollHeight = 40;
    rerender(<SfTextarea value="短" onChange={() => {}} />);
    expect(el.style.height).toBe("40px");
    expect(el.style.overflowY).toBe("hidden");
  });

  it("SfTextarea 尊重 maxAutoHeight，并在 ResizeObserver 缺失时由 window resize 重算", () => {
    stubSynchronousFrames();
    Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLTextAreaElement) {
        return (this as HTMLTextAreaElement & { __testScrollHeight?: number }).__testScrollHeight ?? 60;
      },
    });
    render(<SfTextarea maxAutoHeight={100} />);
    const el = screen.getByRole("textbox") as HTMLTextAreaElement & { __testScrollHeight?: number };
    expect(el.style.height).toBe("60px");
    expect(el.style.overflowY).toBe("hidden");

    el.__testScrollHeight = 150;
    fireEvent(window, new Event("resize"));
    expect(el.style.height).toBe("100px");
    expect(el.style.overflowY).toBe("auto");
  });

  it("SfTextarea 在 ResizeObserver 可用时监听宽度变化并重算", () => {
    stubSynchronousFrames();
    const instances: FakeResizeObserver[] = [];
    class FakeResizeObserver {
      readonly observed: Element[] = [];
      constructor(readonly callback: ResizeObserverCallback) {
        instances.push(this);
      }
      observe(el: Element): void {
        this.observed.push(el);
      }
      unobserve(): void {}
      disconnect(): void {}
      fire(width: number): void {
        this.callback([{ contentRect: { width } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLTextAreaElement) {
        return (this as HTMLTextAreaElement & { __testScrollHeight?: number }).__testScrollHeight ?? 50;
      },
    });
    render(<SfTextarea />);
    const el = screen.getByRole("textbox") as HTMLTextAreaElement & { __testScrollHeight?: number };
    expect(instances).toHaveLength(1);
    expect(instances[0].observed[0]).toBe(el);
    el.__testScrollHeight = 130;
    act(() => {
      instances[0].fire(240);
    });
    expect(el.style.height).toBe("130px");
    expect(el.style.overflowY).toBe("hidden");
  });

  it("SfTextarea 位于 SfField 内时自动继承 id/aria-describedby/aria-invalid", () => {
    render(
      <SfField label="描述" error="至少写一句">
        <SfTextarea />
      </SfField>,
    );
    const textarea = screen.getByRole("textbox");
    const label = document.querySelector("label") as HTMLLabelElement;
    expect(textarea.id).toBe(label.htmlFor);
    expect(textarea.getAttribute("aria-invalid")).toBe("true");
    expect(textarea.getAttribute("aria-describedby")).toBe(document.querySelector(".sf-ui-field-error")?.id);
  });
});

/* -------------------------------------------------------------------------- */
/* SfButton                                                                   */
/* -------------------------------------------------------------------------- */

describe("SfButton", () => {
  it("默认 type=button / variant=secondary / size=md，挂 sf-ui-btn 与 sf-press，点击触发回调", () => {
    const onClick = vi.fn();
    render(<SfButton onClick={onClick}>保存</SfButton>);
    const button = screen.getByRole("button", { name: "保存" }) as HTMLButtonElement;
    expect(button.type).toBe("button");
    expect(button.className).toContain("sf-ui-btn");
    expect(button.className).toContain("sf-press");
    expect(button.className).toContain("sf-ui-btn-secondary");
    expect(button.className).toContain("sf-ui-btn-md");
    expect(button.getAttribute("data-variant")).toBe("secondary");
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("支持 primary / ghost / danger、sm 与 type=submit 透传", () => {
    const { rerender } = render(<SfButton variant="primary" size="sm" type="submit">提交</SfButton>);
    const button = screen.getByRole("button", { name: "提交" }) as HTMLButtonElement;
    expect(button.type).toBe("submit");
    expect(button.className).toContain("sf-ui-btn-primary");
    expect(button.className).toContain("sf-ui-btn-sm");
    for (const variant of ["ghost", "danger"] as const) {
      rerender(<SfButton variant={variant}>{variant}</SfButton>);
      expect(screen.getByRole("button", { name: variant }).className).toContain(`sf-ui-btn-${variant}`);
    }
  });

  it("loading 显示小型 spinner、aria-busy、禁用交互；不渲染勾号", () => {
    const onClick = vi.fn();
    render(<SfButton loading onClick={onClick}>保存中</SfButton>);
    const button = screen.getByRole("button", { name: "保存中" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(button.querySelector(".sf-ui-spinner")).toBeTruthy();
    expect(button.querySelector(".sf-check-pop")).toBeNull();
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it("success 渲染内联 SVG 勾号 class=sf-check-pop；icon 透传；disabled 不触发", () => {
    const onClick = vi.fn();
    const { rerender } = render(<SfButton success onClick={onClick}>已保存</SfButton>);
    const button = screen.getByRole("button", { name: "已保存" });
    const check = button.querySelector("svg.sf-check-pop");
    expect(check).toBeTruthy();
    expect(check?.getAttribute("aria-hidden")).toBe("true");
    expect(button.getAttribute("aria-busy")).toBeNull();
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(<SfButton icon={<span data-testid="lead-icon">+</span>}>新建伙伴</SfButton>);
    expect(screen.getByTestId("lead-icon")).toBeTruthy();
    expect(screen.getByRole("button", { name: "新建伙伴" }).querySelector(".sf-ui-btn-icon")).toBeTruthy();

    rerender(<SfButton disabled onClick={onClick}>取消</SfButton>);
    const disabled = screen.getByRole("button", { name: "取消" }) as HTMLButtonElement;
    expect(disabled.disabled).toBe(true);
    fireEvent.click(disabled);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

/* -------------------------------------------------------------------------- */
/* SfSwitch                                                                   */
/* -------------------------------------------------------------------------- */

describe("SfSwitch 物理防假开关", () => {
  it("严格受控：点击调用 onChange(!checked)，父级不改 checked 时 aria-checked 绝不自演", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <SfSwitch checked={false} onChange={onChange} label="开启通知" description="有新进展时提醒" />,
    );
    const sw = screen.getByRole("switch", { name: /开启通知/ }) as HTMLButtonElement;
    expect(sw.getAttribute("aria-checked")).toBe("false");
    expect(sw.disabled).toBe(false);
    expect(sw.querySelector(".sf-ui-switch-track")).toBeTruthy();
    expect(sw.querySelector(".sf-ui-switch-thumb")).toBeTruthy();
    expect(screen.getByText("有新进展时提醒")).toBeTruthy();

    fireEvent.click(sw);
    expect(onChange).toHaveBeenCalledWith(true);
    expect(sw.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(sw);
    expect(onChange).toHaveBeenLastCalledWith(true);
    expect(onChange).toHaveBeenCalledTimes(2);

    rerender(<SfSwitch checked onChange={onChange} label="开启通知" />);
    const checkedSwitch = screen.getByRole("switch") as HTMLButtonElement;
    expect(checkedSwitch.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(checkedSwitch);
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it("键盘 Space / Enter 调用 onChange 并阻止默认激活；重复键与其他键忽略", () => {
    const onChange = vi.fn();
    render(<SfSwitch checked={false} onChange={onChange} label="键盘开关" />);
    const sw = screen.getByRole("switch") as HTMLButtonElement;
    const space = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
    fireEvent(sw, space);
    expect(space.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenCalledWith(true);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    fireEvent(sw, enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(2);
    const other = new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true });
    fireEvent(sw, other);
    expect(other.defaultPrevented).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);
    const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    fireEvent(sw, repeat);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("既无 onChange 也无 readOnlyReason：开发态 console.error，渲染为 disabled，点击/键盘无效", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    render(<SfSwitch checked={false} label="假开关" />);
    const sw = screen.getByRole("switch", { name: "假开关" }) as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(errorSpy.mock.calls.some((call) => String(call[0]).includes("SfSwitch"))).toBe(true);
    fireEvent.click(sw);
    fireEvent.keyDown(sw, { key: "Enter" });
    expect(sw.getAttribute("aria-checked")).toBe("false");
  });

  it("传 readOnlyReason 时在开关旁显示原因并禁用交互（即使传了 onChange）", () => {
    const onChange = vi.fn();
    render(
      <SfSwitch checked onChange={onChange} label="只读开关" readOnlyReason="当前角色不可修改" />,
    );
    const sw = screen.getByRole("switch") as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    const reason = screen.getByText("当前角色不可修改");
    expect(reason.className).toContain("sf-ui-switch-reason");
    expect(sw.getAttribute("aria-describedby")).toContain(reason.id);
    expect(document.querySelector(".sf-ui-switch")?.getAttribute("data-readonly")).toBe("true");
    fireEvent.click(sw);
    fireEvent.keyDown(sw, { key: "Enter" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("disabled / loading 禁用并标记 aria-busy", () => {
    const onChange = vi.fn();
    const { rerender } = render(<SfSwitch checked={false} onChange={onChange} label="加载开关" loading />);
    let sw = screen.getByRole("switch") as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    expect(sw.getAttribute("aria-busy")).toBe("true");
    rerender(<SfSwitch checked={false} onChange={onChange} label="加载开关" disabled />);
    sw = screen.getByRole("switch") as HTMLButtonElement;
    expect(sw.disabled).toBe(true);
    fireEvent.click(sw);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("样式契约：轨道 36x20、滑块 18px 用 transform 平移 16px、200ms 轻弹曲线、轨道 150ms 过渡", () => {
    expect(UI_PRIMITIVES_CSS).toMatch(/\.sf-ui-switch-track\s*\{[^}]*width:\s*36px;[^}]*height:\s*20px;/);
    expect(UI_PRIMITIVES_CSS).toMatch(/\.sf-ui-switch-thumb\s*\{[^}]*width:\s*18px;[^}]*height:\s*18px;/);
    expect(UI_PRIMITIVES_CSS).toContain("transform: translateX(16px);");
    expect(UI_MOTION_CSS).toContain("transition: transform 200ms var(--sf-ease-spring-soft);");
    expect(UI_MOTION_CSS).toContain("transition: background-color 150ms var(--sf-ease-out);");
  });
});

/* -------------------------------------------------------------------------- */
/* SfTabs                                                                     */
/* -------------------------------------------------------------------------- */

const TAB_ITEMS = [
  { id: "a", label: "概览", count: 2 },
  { id: "b", label: "成员", count: 0 },
  { id: "c", label: "设置", disabled: true },
  { id: "d", label: "记录" },
] as const;

function TabsHarness(props: { readonly initial?: string; readonly onChange?: (id: string) => void; readonly variant?: "underline" | "pill" }): ReactElement {
  const [active, setActive] = useState(props.initial ?? "a");
  return (
    <SfTabs
      ariaLabel="分段"
      activeId={active}
      variant={props.variant}
      onChange={(id) => {
        props.onChange?.(id);
        setActive(id);
      }}
      tabs={TAB_ITEMS}
    />
  );
}

describe("SfTabs", () => {
  it("role=tablist/tab、aria-selected、count 徽标；点击命中 onChange 并切换选中；禁用页签不可选", () => {
    const onChange = vi.fn();
    render(<TabsHarness onChange={onChange} />);
    expect(screen.getByRole("tablist", { name: "分段" })).toBeTruthy();
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false"]);
    expect(tabs[0].getAttribute("tabindex")).toBe("0");
    expect(tabs[1].getAttribute("tabindex")).toBe("-1");
    expect(tabs[0].textContent).toContain("概览");
    expect(tabs[0].querySelector(".sf-ui-tab-count")?.textContent).toBe("2");

    fireEvent.click(tabs[1]);
    expect(onChange).toHaveBeenCalledWith("b");
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    expect(tabs[0].getAttribute("aria-selected")).toBe("false");

    fireEvent.click(tabs[2]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(tabs[2].getAttribute("aria-selected")).toBe("false");
  });

  it("左右方向键在可用页签间移动焦点并选中（跳过禁用、循环）；Home/End 跳首尾", () => {
    const onChange = vi.fn();
    render(<TabsHarness onChange={onChange} />);
    const tabs = screen.getAllByRole("tab") as HTMLButtonElement[];
    tabs[0].focus();
    fireEvent.keyDown(tabs[0], { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("b");
    expect(document.activeElement).toBe(tabs[1]);
    fireEvent.keyDown(tabs[1], { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("d");
    expect(document.activeElement).toBe(tabs[3]);
    fireEvent.keyDown(tabs[3], { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("a");
    expect(document.activeElement).toBe(tabs[0]);
    fireEvent.keyDown(tabs[0], { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith("d");
    expect(document.activeElement).toBe(tabs[3]);
    fireEvent.keyDown(tabs[3], { key: "Home" });
    expect(onChange).toHaveBeenLastCalledWith("a");
    fireEvent.keyDown(tabs[0], { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith("d");
  });

  it("data-dir 按新旧 activeIndex 方向标记 next/prev", () => {
    render(<TabsHarness />);
    const root = document.querySelector(".sf-ui-tabs") as HTMLElement;
    const tabs = screen.getAllByRole("tab");
    fireEvent.click(tabs[3]);
    expect(root.getAttribute("data-dir")).toBe("next");
    fireEvent.click(tabs[0]);
    expect(root.getAttribute("data-dir")).toBe("prev");
  });

  it("滑动指示器测量 offsetLeft/offsetWidth：首次挂载直接落位并临时禁过渡，一帧后移除；切换/ResizeObserver 重测", () => {
    const frames: FrameRequestCallback[] = [];
    Object.defineProperty(window, "requestAnimationFrame", {
      configurable: true,
      writable: true,
      value: (cb: FrameRequestCallback) => {
        frames.push(cb);
        return frames.length;
      },
    });
    Object.defineProperty(window, "cancelAnimationFrame", {
      configurable: true,
      writable: true,
      value: () => {},
    });
    const geom: Array<[number, number]> = [[0, 80], [80, 90], [170, 70], [240, 76]];
    function tabIndex(el: HTMLElement): number {
      if (!el.classList?.contains("sf-ui-tab")) return -1;
      return Array.from(el.parentElement?.querySelectorAll(".sf-ui-tab") ?? []).indexOf(el);
    }
    Object.defineProperty(HTMLElement.prototype, "offsetLeft", {
      configurable: true,
      get(this: HTMLElement) {
        const index = tabIndex(this);
        return index >= 0 ? geom[index][0] : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        const index = tabIndex(this);
        return index >= 0 ? geom[index][1] : 0;
      },
    });
    const flushFrames = (): void => {
      act(() => {
        const pending = frames.splice(0, frames.length);
        for (const cb of pending) cb(0);
      });
    };

    render(<TabsHarness />);
    const indicator = document.querySelector(".sf-ui-tab-indicator") as HTMLElement;
    expect(indicator.style.transform).toBe("translateX(0px)");
    expect(indicator.style.width).toBe("80px");
    expect(indicator.classList.contains("sf-tabs-no-motion")).toBe(true);
    expect(indicator.classList.contains("sf-no-motion")).toBe(true);
    flushFrames();
    expect(indicator.classList.contains("sf-tabs-no-motion")).toBe(false);
    expect(indicator.classList.contains("sf-no-motion")).toBe(false);

    // Switching tab glides to the newly measured geometry.
    const tabs = screen.getAllByRole("tab");
    fireEvent.click(tabs[1]);
    expect(indicator.style.transform).toBe("translateX(80px)");
    expect(indicator.style.width).toBe("90px");
    expect(indicator.classList.contains("sf-tabs-no-motion")).toBe(false);

    // Resize snaps without animating: no-motion class is applied then removed next frame.
    geom[1] = [88, 100];
    fireEvent(window, new Event("resize"));
    expect(indicator.style.transform).toBe("translateX(88px)");
    expect(indicator.style.width).toBe("100px");
    expect(indicator.classList.contains("sf-tabs-no-motion")).toBe(true);
    flushFrames();
    expect(indicator.classList.contains("sf-tabs-no-motion")).toBe(false);
  });

  it("variant=pill 标记；activeId 不存在时指示器归零且首个可用页签可聚焦", () => {
    render(<TabsHarness variant="pill" />);
    const root = document.querySelector(".sf-ui-tabs") as HTMLElement;
    expect(root.classList.contains("sf-ui-tabs-pill")).toBe(true);
    cleanup();

    Object.defineProperty(HTMLElement.prototype, "offsetLeft", { configurable: true, get: () => 0 });
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 50 });
    render(
      <SfTabs
        tabs={[{ id: "x", label: "甲", disabled: true }, { id: "y", label: "乙" }]}
        activeId="missing"
        onChange={() => {}}
      />,
    );
    const tabs = screen.getAllByRole("tab");
    expect(tabs[0].getAttribute("tabindex")).toBe("-1");
    expect(tabs[1].getAttribute("tabindex")).toBe("0");
    const indicator = document.querySelector(".sf-ui-tab-indicator") as HTMLElement;
    expect(indicator.style.width).toBe("0px");
    expect(indicator.style.transform).toBe("translateX(0px)");
  });

  it("CSS 仅允许极小指示器做 transform+width 的 200ms 过渡，首屏防长出的禁过渡类存在", () => {
    expect(UI_MOTION_CSS).toContain(".sf-ui-tab-indicator {");
    expect(UI_MOTION_CSS).toContain("transition-property: transform, width;");
    expect(UI_MOTION_CSS).toContain("transition-duration: 200ms;");
    expect(UI_MOTION_CSS).toContain(".sf-ui-tab-indicator.sf-tabs-no-motion");
    expect(UI_MOTION_CSS).toContain("transition: none;");
  });
});

/* -------------------------------------------------------------------------- */
/* SfDialog archetype + backwards compatibility + non-blocking safety         */
/* -------------------------------------------------------------------------- */

describe("SfDialog archetype 扩展与向后兼容", () => {
  it("archetype 固定宽度并映射 data-sf-layout，忽略 props.width / layoutKind", () => {
    const cases = [
      ["confirm", "460px", "confirm"],
      ["form", "600px", "compose"],
      ["inspect", "640px", "reader"],
      ["picker", "520px", "picker"],
    ] as const;
    for (const [archetype, width, layout] of cases) {
      const { unmount } = render(
        <SfDialog open title="原型" archetype={archetype} width={999} layoutKind="editor" onClose={() => {}}>
          正文
        </SfDialog>,
      );
      const panel = screen.getByRole("dialog");
      expect(panel.getAttribute("data-sf-archetype")).toBe(archetype);
      expect(panel.getAttribute("data-sf-layout")).toBe(layout);
      expect(panel.style.getPropertyValue("--sf-dialog-w")).toBe(width);
      expect(panel.getAttribute("aria-modal")).toBe("true");
      unmount();
    }
  });

  it("form + formDensity=narrow → 520px 并带 data-sf-form-density", () => {
    render(
      <SfDialog open title="窄表单" archetype="form" formDensity="narrow" width={999} onClose={() => {}}>
        正文
      </SfDialog>,
    );
    const panel = screen.getByRole("dialog");
    expect(panel.style.getPropertyValue("--sf-dialog-w")).toBe("520px");
    expect(panel.getAttribute("data-sf-form-density")).toBe("narrow");
    expect(panel.getAttribute("data-sf-archetype")).toBe("form");
  });

  it("archetype 过滤 panelStyle 布局键（width/maxWidth/height/minHeight/padding），保留自定义变量与安全属性，maxHeight 仍被 clamp", () => {
    const panelStyle = {
      width: 999,
      maxWidth: 999,
      height: "70vh",
      minHeight: 420,
      padding: 48,
      maxHeight: 500,
      borderRadius: 4,
      "--zone-tint": "var(--sf-accent-soft)",
    } as CSSProperties;
    render(
      <SfDialog open title="过滤" archetype="inspect" panelStyle={panelStyle} onClose={() => {}}>
        正文
      </SfDialog>,
    );
    const panel = screen.getByRole("dialog");
    expect(panel.style.width).toBe("");
    expect(panel.style.maxWidth).toBe("");
    expect(panel.style.height).toBe("");
    expect(panel.style.minHeight).toBe("");
    expect(panel.style.padding).toBe("");
    expect(panel.style.borderRadius).toBe("4px");
    expect(panel.style.getPropertyValue("--zone-tint")).toBe("var(--sf-accent-soft)");
    expect(panel.style.maxHeight).toBe("min(500px, 100%)");
    expect(panel.style.getPropertyValue("--sf-dialog-w")).toBe("640px");
  });

  it("未传 archetype：width/layoutKind/panelStyle 与旧行为逐项一致，无 data-sf-archetype", () => {
    render(
      <SfDialog
        open
        title="旧弹窗"
        size="sm"
        width={500}
        layoutKind="reader"
        panelStyle={{ width: 480, maxWidth: 520, padding: 18, maxHeight: 400 }}
        onClose={() => {}}
      >
        正文
      </SfDialog>,
    );
    const panel = screen.getByRole("dialog");
    expect(panel.hasAttribute("data-sf-archetype")).toBe(false);
    expect(panel.hasAttribute("data-sf-form-density")).toBe(false);
    expect(panel.getAttribute("data-sf-layout")).toBe("reader");
    expect(panel.style.getPropertyValue("--sf-dialog-w")).toBe("500px");
    expect(panel.style.width).toBe("480px");
    expect(panel.style.maxWidth).toBe("520px");
    expect(panel.style.padding).toBe("18px");
    expect(panel.style.maxHeight).toBe("min(400px, 100%)");
    cleanup();

    render(<SfDialog open title="默认" size="sm" onClose={() => {}}>正文</SfDialog>);
    const fallback = screen.getByRole("dialog");
    expect(fallback.hasAttribute("data-sf-archetype")).toBe(false);
    expect(fallback.getAttribute("data-sf-layout")).toBe("editor");
    expect(fallback.style.getPropertyValue("--sf-dialog-w")).toBe("420px");
  });

  it("传 archetype 时仍走 OverlayManager 栈、portal 到 body、无全屏阻断遮罩、不遮宿主窗控，Esc 仍按栈关闭", async () => {
    const controls = document.createElement("div");
    controls.setAttribute("data-test-window-controls", "");
    controls.setAttribute("data-window-controls", "");
    const wcButton = document.createElement("button");
    wcButton.type = "button";
    wcButton.textContent = "关闭窗口";
    controls.appendChild(wcButton);
    document.body.appendChild(controls);

    const onClose = vi.fn();
    const { unmount } = render(
      <SfDialog open title="表单" archetype="form" onClose={onClose}>
        <p>正文</p>
      </SfDialog>,
    );
    const panel = screen.getByRole("dialog");
    const root = panel.closest(".sf-dialog-portal-root") as HTMLElement;
    expect(root).toBeTruthy();
    const host = root.closest("[data-sf-portal-root]") as HTMLElement;
    expect(host).toBeTruthy();
    expect(host.parentElement).toBe(document.body);
    const overlayId = root.getAttribute("data-sf-overlay-id");
    expect(overlayId).toBeTruthy();
    expect(getOverlayStack().some((entry) => entry.id === overlayId)).toBe(true);

    // Non-blocking: hidden backdrop, host window controls never inert/aria-hidden.
    const backdrop = root.querySelector(".sf-dialog-backdrop") as HTMLElement;
    expect(backdrop.getAttribute("aria-hidden")).toBe("true");
    expect(controls.hasAttribute("inert")).toBe(false);
    expect(wcButton.hasAttribute("inert")).toBe(false);
    expect(wcButton.getAttribute("aria-hidden")).not.toBe("true");
    expect(document.body.hasAttribute("inert")).toBe(false);
    expect(document.body.style.overflow).toBe("");
    expect(SURFACE_STYLES_CSS).toMatch(/\.sf-dialog-backdrop\s*\{[^}]*display:\s*none;[^}]*pointer-events:\s*none;/);

    // Clicking the window controls never dismisses the dialog.
    fireEvent.pointerDown(wcButton);
    fireEvent.pointerUp(wcButton);
    fireEvent.click(wcButton);
    expect(onClose).not.toHaveBeenCalled();

    // Escape still closes through the shared overlay stack.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledWith("escape");

    unmount();
    expect(document.querySelector(".sf-dialog-portal-root")).toBeNull();
    expect(getOverlayStack().some((entry) => entry.id === overlayId)).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Icons + barrel                                                             */
/* -------------------------------------------------------------------------- */

describe("icons.ts 线性图标扩充", () => {
  it("新增 10 个图标：24 网格、currentColor、默认 1.5 线宽、圆角端点/连接;label 可访问", () => {
    const icons = {
      SfImageIcon,
      SfBookIcon,
      SfUsersIcon,
      SfChatIcon,
      SfPlayIcon,
      SfSparkleIcon,
      SfSendIcon,
      SfMoreIcon,
      SfFilterIcon,
      SfRotateIcon,
    };
    expect(Object.keys(icons)).toHaveLength(10);
    for (const [name, Icon] of Object.entries(icons)) {
      const { container, unmount } = render(<Icon label={name} />);
      const svg = container.querySelector("svg") as SVGSVGElement;
      expect(svg, name).toBeTruthy();
      expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
      expect(svg.getAttribute("stroke")).toBe("currentColor");
      expect(svg.getAttribute("fill")).toBe("none");
      expect(svg.getAttribute("stroke-width")).toBe("1.5");
      expect(svg.getAttribute("stroke-linecap")).toBe("round");
      expect(svg.getAttribute("stroke-linejoin")).toBe("round");
      expect(svg.getAttribute("role")).toBe("img");
      expect(svg.getAttribute("aria-label")).toBe(name);
      expect(svg.children.length).toBeGreaterThan(0);
      unmount();
    }
  });

  it("现有图标默认线宽仍为 1.8；strokeWidth 可覆盖；SF_ICONS 注册新名称且 SfIcon 可用", () => {
    const { container: oldIcon } = render(<SfCloseIcon />);
    expect(oldIcon.querySelector("svg")?.getAttribute("stroke-width")).toBe("1.8");
    const { container: styled } = render(<SfCheckIcon strokeWidth={2.2} />);
    expect(styled.querySelector("svg")?.getAttribute("stroke-width")).toBe("2.2");
    for (const key of ["image", "book", "users", "chat", "play", "sparkle", "send", "more", "filter", "rotate"] as const) {
      expect(SF_ICONS[key], key).toBeTruthy();
    }
    const { container: viaSfIcon } = render(<SfIcon name="book" label="记忆" />);
    expect(viaSfIcon.querySelector("svg")?.getAttribute("aria-label")).toBe("记忆");
    expect(viaSfIcon.querySelector("svg")?.getAttribute("stroke-width")).toBe("1.5");
    const { container: hidden } = render(<SfBookIcon />);
    expect(hidden.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(hidden.querySelector("svg")?.getAttribute("stroke")).toBe("currentColor");
  });
});

describe("ui/index.ts 导出补齐", () => {
  it("导出全部新组件、hooks 与图标（运行时引用一致）", () => {
    for (const name of [
      "SfDialog",
      "SfField",
      "SfFieldContext",
      "useSfField",
      "SfInput",
      "SfTextarea",
      "SfButton",
      "SfSwitch",
      "SfTabs",
      "SfPresence",
      "SfFocusCorners",
      "usePrefersReducedMotion",
      "useFirstEnter",
      "SfImageIcon",
      "SfBookIcon",
      "SfUsersIcon",
      "SfChatIcon",
      "SfPlayIcon",
      "SfSparkleIcon",
      "SfSendIcon",
      "SfMoreIcon",
      "SfFilterIcon",
      "SfRotateIcon",
      "SfIcon",
      "SF_ICONS",
    ] as const) {
      expect((Ui as Record<string, unknown>)[name], name).toBeTruthy();
    }
    expect(Ui.SfDialog).toBe(SfDialog);
    expect(Ui.SfField).toBe(SfField);
    expect(Ui.SfFieldContext).toBe(SfFieldContext);
    expect(Ui.SfInput).toBe(SfInput);
    expect(Ui.SfTextarea).toBe(SfTextarea);
    expect(Ui.SfButton).toBe(SfButton);
    expect(Ui.SfSwitch).toBe(SfSwitch);
    expect(Ui.SfTabs).toBe(SfTabs);
    expect(Ui.SfPresence).toBe(SfPresence);
  });
});

/* -------------------------------------------------------------------------- */
/* Static discipline                                                          */
/* -------------------------------------------------------------------------- */

describe("源码静态纪律", () => {
  const uiFiles = [
    "SfField.tsx",
    "SfInput.tsx",
    "SfTextarea.tsx",
    "SfButton.tsx",
    "SfSwitch.tsx",
    "SfTabs.tsx",
    "motion.tsx",
    "SfDialog.tsx",
    "icons.ts",
    "index.ts",
  ] as const;

  it("无 <small>、无 !important、无「您」/Owner/废止词", () => {
    for (const file of uiFiles) {
      const src = readSrc(`src/client/components/ui/${file}`);
      expect(src, file).not.toMatch(/<small[\s>]/i);
      expect(src, file).not.toContain("!important");
      expect(src, file).not.toContain("您");
      // Word boundary: existing symbols such as OverlayOwnerContext are fine; bare `Owner` copy is not.
      expect(src, file).not.toMatch(/\bOwner\b/);
      expect(src, file).not.toContain("书房");
      expect(src, file).not.toContain("海底");
    }
    for (const rel of ["src/client/styles/uiPrimitives.ts", "src/client/styles/motion.ts"]) {
      const src = readSrc(rel);
      expect(src, rel).not.toContain("您");
      expect(src, rel).not.toContain("书房");
      expect(src, rel).not.toContain("海底");
    }
    // The emitted stylesheets themselves never carry important overrides (the checker code may mention the token).
    expect(UI_PRIMITIVES_CSS).not.toContain("!important");
    expect(UI_MOTION_CSS).not.toContain("!important");
  });

  it("SfTextarea 绝不附加旧 sf-textarea 类；实现 scrollHeight/maxAutoHeight/useLayoutEffect/ResizeObserver/rAF", () => {
    const src = readSrc("src/client/components/ui/SfTextarea.tsx");
    expect(src).toContain('"sf-ui-textarea"');
    expect(src).not.toMatch(/["'`]sf-textarea["'`]/);
    expect(src).not.toMatch(/sf-ui-textarea\s+sf-textarea|sf-textarea\s+sf-ui-textarea/);
    expect(src).toContain("scrollHeight");
    expect(src).toContain("maxAutoHeight");
    expect(src).toContain("useLayoutEffect");
    expect(src).toContain("ResizeObserver");
    expect(src).toContain("requestAnimationFrame");
    expect(src).toContain("rows ?? minRows ?? 2");
    expect(src).toContain('el.style.overflowY = el.scrollHeight > limit ? "auto" : "hidden"');
  });

  it("SfSwitch 无内部 useState 自演；存在缺少回调的 disabled/console.error 分支与 readOnlyReason", () => {
    const src = readSrc("src/client/components/ui/SfSwitch.tsx");
    expect(src).not.toContain("useState");
    expect(src).toContain("missingHandler");
    expect(src).toContain("readOnlyReason");
    expect(src).toContain("console.error");
    expect(src).toContain('aria-checked={props.checked}');
    expect(src).toContain("disabled={!interactive}");
    expect(src).toContain('event.key === " "');
    expect(src).toContain('event.key !== "Enter"');
  });

  it("SfTabs 含 sf-tabs-no-motion/ResizeObserver/offsetLeft/offsetWidth/useLayoutEffect 与方向标记", () => {
    const src = readSrc("src/client/components/ui/SfTabs.tsx");
    expect(src).toContain("sf-tabs-no-motion");
    expect(src).toContain("ResizeObserver");
    expect(src).toContain("offsetLeft");
    expect(src).toContain("offsetWidth");
    expect(src).toContain("useLayoutEffect");
    expect(src).toContain('setDir(activeIndex > previous ? "next" : "prev")');
    expect(src).toContain('role="tablist"');
    expect(src).toContain('role="tab"');
  });

  it("SfDialog 保留 OverlayManager/窗控安全/焦点归还逻辑且不含 body 锁滚或遮罩写法", () => {
    const src = readSrc("src/client/components/ui/SfDialog.tsx");
    for (const needle of [
      "pushOverlay",
      "removeOverlay",
      "isTopOverlayEntry",
      "collectOverlayFocusables",
      "isInsideWindowControls",
      "clampDialogPanelMaxHeight",
      "data-sf-archetype",
      "archetypeSafePanelStyle",
      "returnFocusTo",
    ]) {
      expect(src, needle).toContain(needle);
    }
    expect(src).not.toContain("document.body.style");
    expect(src).not.toContain('setAttribute("inert"');
    expect(src).not.toContain("backdrop-filter");
  });

  it("SfButton 注释写明一窗体仅一个 primary；SfField 用 span 承载文字", () => {
    const btn = readSrc("src/client/components/ui/SfButton.tsx");
    expect(btn).toContain("Only ONE");
    expect(btn).toContain("sf-check-pop");
    expect(btn).toContain("aria-busy");
    expect(btn).toContain("sf-press");
    const field = readSrc("src/client/components/ui/SfField.tsx");
    expect(field).toContain("SfFieldContext");
    expect(field).toContain("sf-ui-field-label");
    expect(field).not.toMatch(/<small[\s>]/);
  });
});
