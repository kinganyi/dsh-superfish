// @vitest-environment jsdom
/**
 * SidebarSessionCombobox tests (synthetic options only): controlled value, pointer-open shows all
 * options even with a long current value, live filtering keeps input focus, keyboard & mouse
 * selection, create-new item gating, Escape/Enter containment, and >= 15px font sizes.
 */
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SfDialog } from "../src/client/components/ui/SfDialog.tsx";
import {
  SidebarSessionCombobox,
  type SidebarSessionOption,
} from "../src/client/agent-link/SidebarSessionCombobox.tsx";

afterEach(() => {
  cleanup();
});

const OPTIONS: readonly SidebarSessionOption[] = [
  { value: "uid-1", label: "Kimi 调研会话", hint: "伙伴甲", sessionUid: "uid-1" },
  { value: "uid-2", label: "Kimi 发布准备", hint: "伙伴乙", sessionUid: "uid-2" },
  { value: "uid-3", label: "季度复盘", hint: "伙伴丙", sessionUid: "uid-3" },
];

interface ControlledProps {
  initialValue?: string;
  options?: readonly SidebarSessionOption[];
  allowCreate?: boolean;
  loading?: boolean;
  onChange?: (text: string) => void;
  onSelect?: (option: SidebarSessionOption | null) => void;
  onCreateNew?: (name: string) => void;
  hintText?: string;
}

function Controlled(props: ControlledProps) {
  const [value, setValue] = useState(props.initialValue ?? "");
  return (
    <SidebarSessionCombobox
      value={value}
      options={props.options ?? OPTIONS}
      allowCreate={props.allowCreate}
      loading={props.loading}
      ariaLabel="侧栏会话"
      hintText={props.hintText}
      onChange={(text) => {
        setValue(text);
        props.onChange?.(text);
      }}
      onSelect={props.onSelect}
      onCreateNew={props.onCreateNew}
    />
  );
}

describe("SidebarSessionCombobox", () => {
  it("初始只显示受控 value 不弹菜单；点击箭头立刻展开全部选项（长名字不把自己筛空）", () => {
    render(<Controlled initialValue="Kimi 调研会话" />);
    const input = screen.getByRole("combobox", { name: "侧栏会话" }) as HTMLInputElement;
    expect(input.value).toBe("Kimi 调研会话");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "展开侧栏会话列表" }));
    expect(input.getAttribute("aria-expanded")).toBe("true");
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options[0]?.textContent).toContain("Kimi 调研会话");
    expect(options[1]?.textContent).toContain("Kimi 发布准备");
    expect(options[2]?.textContent).toContain("季度复盘");
    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("输入过滤词并关闭菜单后再点箭头：清空过滤词展开全部选项（长名字/残留过滤词都不把自己筛空）", () => {
    render(<Controlled initialValue="Kimi 调研会话" allowCreate={false} />);
    const input = screen.getByRole("combobox", { name: "侧栏会话" }) as HTMLInputElement;
    input.focus();
    fireEvent.change(input, { target: { value: "季度" } });
    expect(screen.getAllByRole("option")).toHaveLength(1);
    // Escape 只关闭菜单，不清空内部过滤词。
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    // 再点箭头：必须清空过滤词，看到全部 3 个选项，而不是只剩 1 个。
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏会话列表" }));
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options.some((option) => (option.textContent ?? "").includes("季度复盘"))).toBe(true);
    expect(options.some((option) => (option.textContent ?? "").includes("Kimi 调研会话"))).toBe(true);
  });

  it("点击 input 展开菜单；已展开时再次点击 input 保持展开（方便移动光标编辑），点箭头才收起", () => {
    render(<Controlled />);
    const input = screen.getByRole("combobox", { name: "侧栏会话" });
    fireEvent.click(input);
    expect(screen.getAllByRole("option")).toHaveLength(3);
    // 再次点击 input：保持展开，不收起
    fireEvent.click(input);
    expect(screen.getAllByRole("option")).toHaveLength(3);
    // 点箭头收起
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏会话列表" }));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("用过滤词（命中 hint）点选后按 ArrowDown 重开：过滤词已清空，展示全部 3 项", () => {
    render(<Controlled allowCreate={false} />);
    const input = screen.getByRole("combobox", { name: "侧栏会话" }) as HTMLInputElement;
    input.focus();
    fireEvent.change(input, { target: { value: "伙伴丙" } });
    const filtered = screen.getAllByRole("option");
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.textContent).toContain("季度复盘");
    fireEvent.mouseDown(filtered[0]!);
    fireEvent.click(filtered[0]!);
    expect(input.value).toBe("季度复盘");
    expect(screen.queryByRole("listbox")).toBeNull();
    // 再次按 ArrowDown 打开：不能残留「伙伴丙」过滤词
    fireEvent.keyDown(input, { key: "ArrowDown" });
    const reopened = screen.getAllByRole("option");
    expect(reopened).toHaveLength(3);
    expect(reopened.map((option) => option.textContent ?? "").join("|")).toContain("Kimi 调研会话");
    expect(reopened.map((option) => option.textContent ?? "").join("|")).toContain("Kimi 发布准备");
    expect(reopened.map((option) => option.textContent ?? "").join("|")).toContain("季度复盘");
  });

  it("真实 SfDialog + OverlayManager：第一次 Escape 只关菜单（不触发 onRequestClose），第二次 Escape 才关外层弹窗", () => {
    const onRequestClose = vi.fn(() => false);
    const onClose = vi.fn();
    render(
      <SfDialog open title="外层弹窗" onRequestClose={onRequestClose} onClose={onClose}>
        <Controlled initialValue="Kimi 调研会话" />
      </SfDialog>,
    );
    const input = screen.getByRole("combobox", { name: "侧栏会话" }) as HTMLInputElement;
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏会话列表" }));
    expect(screen.getByRole("listbox")).toBeTruthy();
    // 用原生 dispatchEvent 走完整 capture + bubble 链路（window capture 监听在 SfDialog 的 OverlayManager 上）
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onRequestClose).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    // 菜单已关：再按 Escape 由 OverlayManager 收到并请求关闭外层弹窗（返回 false 被否决）
    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onRequestClose).toHaveBeenCalledTimes(1);
    expect(onRequestClose).toHaveBeenCalledWith("escape");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("中文输入法组词（isComposing=true）期间 Escape 不关菜单、Enter 不选中", () => {
    const onSelect = vi.fn();
    render(<Controlled initialValue="Kimi 调研会话" onSelect={onSelect} />);
    const input = screen.getByRole("combobox", { name: "侧栏会话" }) as HTMLInputElement;
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏会话列表" }));
    expect(screen.getByRole("listbox")).toBeTruthy();
    const composingKey = (key: string): KeyboardEvent => {
      const ev = new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true });
      if (!ev.isComposing) Object.defineProperty(ev, "isComposing", { value: true });
      return ev;
    };
    act(() => {
      input.dispatchEvent(composingKey("Escape"));
    });
    expect(screen.getByRole("listbox")).toBeTruthy();
    act(() => {
      input.dispatchEvent(composingKey("Enter"));
    });
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole("listbox")).toBeTruthy();
    // 组词结束后 Enter 正常选中
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(OPTIONS[0]);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("输入 Kimi 实时过滤，输入框仍保持焦点；hint 也能参与过滤", () => {
    render(<Controlled allowCreate={false} />);
    const input = screen.getByRole("combobox", { name: "侧栏会话" }) as HTMLInputElement;
    input.focus();
    fireEvent.change(input, { target: { value: "Kimi" } });
    expect(input.value).toBe("Kimi");
    expect(document.activeElement).toBe(input);
    const filtered = screen.getAllByRole("option");
    expect(filtered).toHaveLength(2);
    expect(filtered.every((option) => (option.textContent ?? "").includes("Kimi"))).toBe(true);

    fireEvent.change(input, { target: { value: "伙伴丙" } });
    expect(document.activeElement).toBe(input);
    const byHint = screen.getAllByRole("option");
    expect(byHint).toHaveLength(1);
    expect(byHint[0]?.textContent).toContain("季度复盘");
  });

  it("键盘 ArrowDown 移到第 2 项后 Enter 选中，菜单关闭且 aria-expanded 为 false", () => {
    const onChange = vi.fn();
    const onSelect = vi.fn();
    render(<Controlled onChange={onChange} onSelect={onSelect} />);
    const input = screen.getByRole("combobox", { name: "侧栏会话" });
    input.focus();
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onChange).toHaveBeenCalledWith("Kimi 发布准备");
    expect(onSelect).toHaveBeenCalledWith(OPTIONS[1]);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect((input as HTMLInputElement).value).toBe("Kimi 发布准备");
  });

  it("菜单打开时 Enter 不触发外层 form submit；菜单关闭时 Escape 正常冒泡，打开时 Escape 只关菜单并阻止冒泡", () => {
    const formSpy = vi.fn();
    const outerKeySpy = vi.fn();
    render(
      <div onKeyDown={outerKeySpy}>
        <form onSubmit={(event) => { event.preventDefault(); formSpy(); }}>
          <Controlled initialValue="季度复盘" />
        </form>
      </div>,
    );
    const input = screen.getByRole("combobox", { name: "侧栏会话" });
    input.focus();

    // 菜单关闭：Escape 不拦截，正常冒泡到外层。
    fireEvent.keyDown(input, { key: "Escape" });
    expect(outerKeySpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("listbox")).toBeNull();

    // 打开菜单后按 Enter：只选中，不提交外层表单。
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("listbox")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(formSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();

    // 打开菜单后按 Escape：关闭菜单且不再冒泡。
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getByRole("listbox")).toBeTruthy();
    const callsBeforeEscape = outerKeySpy.mock.calls.length;
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(outerKeySpy).toHaveBeenCalledTimes(callsBeforeEscape);
  });

  it("鼠标点击选项选中填入 label、触发 onSelect 并关闭菜单", () => {
    const onChange = vi.fn();
    const onSelect = vi.fn();
    render(<Controlled onChange={onChange} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏会话列表" }));
    const option = screen.getByRole("option", { name: /季度复盘/ });
    fireEvent.mouseDown(option);
    fireEvent.click(option);
    expect(onChange).toHaveBeenCalledWith("季度复盘");
    expect(onSelect).toHaveBeenCalledWith(OPTIONS[2]);
    expect(screen.queryByRole("listbox")).toBeNull();
    expect((screen.getByRole("combobox", { name: "侧栏会话" }) as HTMLInputElement).value).toBe("季度复盘");
  });

  it("输入新名字出现新建项并可点击；精确同名不出现；allowCreate=false 时不出现", () => {
    const onCreateNew = vi.fn();
    const onSelect = vi.fn();
    render(<Controlled onCreateNew={onCreateNew} onSelect={onSelect} />);
    const input = screen.getByRole("combobox", { name: "侧栏会话" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "全新会话" } });
    const create = screen.getByTestId("sidebar-combo-create");
    expect(create.textContent).toContain("＋ 新建会话「全新会话」");
    expect(create.getAttribute("role")).toBe("option");
    fireEvent.click(create);
    expect(onCreateNew).toHaveBeenCalledWith("全新会话");
    expect(onSelect).toHaveBeenCalledWith(null);
    expect(screen.queryByRole("listbox")).toBeNull();

    cleanup();

    // 受控值已是精确同名（长名字）：点箭头展开全部选项时也不显示新建项。
    render(<Controlled initialValue="季度复盘" />);
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏会话列表" }));
    expect(screen.getAllByRole("option")).toHaveLength(3);
    expect(screen.queryByTestId("sidebar-combo-create")).toBeNull();
    cleanup();

    // allowCreate=false：新名字也不出现新建项，并显示没有匹配的会话。
    render(<Controlled allowCreate={false} />);
    fireEvent.change(screen.getByRole("combobox", { name: "侧栏会话" }), { target: { value: "不会新建的名字" } });
    expect(screen.queryByTestId("sidebar-combo-create")).toBeNull();
    expect(screen.getByText("没有匹配的会话")).toBeTruthy();
  });

  it("loading 时菜单内显示正在加载会话列表…", () => {
    render(<Controlled loading />);
    fireEvent.click(screen.getByRole("button", { name: "展开侧栏会话列表" }));
    expect(screen.getByText("正在加载会话列表…")).toBeTruthy();
    expect(screen.queryAllByRole("option")).toHaveLength(0);
  });

  it("渲染出的 input、箭头按钮与 option 文本字号均 >= 15px", () => {
    render(<Controlled initialValue="Kimi 调研会话" />);
    const input = screen.getByRole("combobox", { name: "侧栏会话" });
    const toggle = screen.getByRole("button", { name: "展开侧栏会话列表" });
    fireEvent.click(toggle);
    const option = screen.getAllByRole("option")[0]!;
    const labelSpan = option.querySelector("span");
    expect(input.style.fontSize).toBe("15px");
    expect(toggle.style.fontSize).toBe("15px");
    expect(option.style.fontSize).toBe("15px");
    expect(labelSpan?.style.fontSize).toBe("15px");
    expect(Number.parseFloat(getComputedStyle(input).fontSize)).toBeGreaterThanOrEqual(15);
    expect(Number.parseFloat(getComputedStyle(toggle).fontSize)).toBeGreaterThanOrEqual(15);
    expect(Number.parseFloat(getComputedStyle(option).fontSize)).toBeGreaterThanOrEqual(15);
  });
});
