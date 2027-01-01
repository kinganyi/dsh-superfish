/**
 * 可搜索下拉组合框：侧栏会话选择。
 *
 * 纯受控：父级持有输入文字（value）；组件内部只维护菜单开合、过滤词与当前高亮项。
 * 体验要点：点击输入框或右侧箭头打开时清空过滤词，立刻展示全部选项（不拿当前长名字把自己筛空）；
 * 关闭菜单即清空过滤词，重新打开时默认展示全量候选；键入文字只重渲染菜单，不重挂载输入框，焦点与光标不丢。
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";

export interface SidebarSessionOption {
  readonly value: string;
  readonly label: string;
  readonly hint?: string;
  readonly sessionUid?: string;
  readonly hostSessionId?: string;
}

export interface SidebarSessionComboboxProps {
  value: string;
  options: readonly SidebarSessionOption[];
  onChange: (text: string) => void;
  onSelect?: (option: SidebarSessionOption | null) => void;
  onCreateNew?: (name: string) => void;
  allowCreate?: boolean;
  loading?: boolean;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  id?: string;
  hintText?: string;
  className?: string;
}

const F15: CSSProperties = { fontSize: 15 };
const MUTED = "var(--sf-ink-2, #5b6070)";
const INK = "var(--sf-ink, #1a1a1a)";
const BORDER = "var(--sf-border, #c9ccd4)";
const SURFACE = "var(--sf-surface, #ffffff)";
const SOFT = "var(--sf-surface-subtle, #f3f4f6)";
const ACTIVE_BG = "var(--sf-accent-soft, #e8f0ff)";

export function SidebarSessionCombobox(props: SidebarSessionComboboxProps): ReactNode {
  const {
    value,
    options,
    onChange,
    onSelect,
    onCreateNew,
    allowCreate = true,
    loading = false,
    disabled = false,
    placeholder,
    ariaLabel = "侧栏会话",
    id,
    hintText,
    className,
  } = props;

  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const baseId = id ?? `sf-scombo-${reactId}`;
  const listboxId = `${baseId}-listbox`;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [filterText, setFilterText] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const trimmedValue = value.trim();
  const effectiveOptions = Array.isArray(options) ? options : [];
  const visible = useMemo(() => {
    const needle = filterText.trim().toLowerCase();
    if (needle.length === 0) return effectiveOptions;
    return effectiveOptions.filter((option) => {
      if (!option) return false;
      const label = typeof option.label === "string" ? option.label.toLowerCase() : "";
      const hint = typeof option.hint === "string" ? option.hint.toLowerCase() : "";
      return label.includes(needle) || hint.includes(needle);
    });
  }, [effectiveOptions, filterText]);

  const exactLabelExists = visible.some((option) => option.label.trim() === trimmedValue);
  const showCreate = allowCreate !== false
    && trimmedValue.length > 0
    && !exactLabelExists
    && !loading;
  const totalItems = loading ? 0 : visible.length + (showCreate ? 1 : 0);
  const safeActive = totalItems > 0 ? Math.min(Math.max(activeIndex, 0), totalItems - 1) : -1;
  const optionDomId = (index: number): string => `${listboxId}-opt-${index}`;

  // 关闭或禁用时收起菜单；组件卸载清理外部点击监听（下方 effect 的清理函数）。
  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
      setFilterText("");
      setActiveIndex(0);
    }
  }, [disabled, open]);

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const handleOutside = (event: MouseEvent): void => {
      const root = rootRef.current;
      const target = event.target;
      if (root && target instanceof Node && root.contains(target)) return;
      setOpen(false);
      setFilterText("");
      setActiveIndex(0);
    };
    document.addEventListener("mousedown", handleOutside, true);
    return () => {
      document.removeEventListener("mousedown", handleOutside, true);
    };
  }, [open]);

  const close = (): void => {
    setOpen(false);
    setFilterText("");
    setActiveIndex(0);
  };

  /** 箭头按钮：打开时清空过滤词立即看到全部选项；已打开时点击收起。 */
  const toggleFromPointer = (): void => {
    if (disabled) return;
    if (open) {
      close();
      return;
    }
    setFilterText("");
    setActiveIndex(0);
    setOpen(true);
  };

  /** 点击输入框：未打开则展开；已打开保持展开，方便移动光标编辑文字（收起只走箭头/Escape/外部点击/选中）。 */
  const openFromInputClick = (): void => {
    if (disabled || open) return;
    setFilterText("");
    setActiveIndex(0);
    setOpen(true);
  };

  const selectOption = (option: SidebarSessionOption): void => {
    onChange(option.label);
    onSelect?.(option);
    close();
  };

  const selectCreate = (): void => {
    const name = trimmedValue;
    if (name.length === 0) return;
    if (onCreateNew) onCreateNew(name);
    else onChange(name);
    onSelect?.(null);
    close();
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const text = event.target.value;
    setFilterText(text);
    setOpen(true);
    setActiveIndex(0);
    onChange(text);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (disabled) return;
    // 中文输入法组词期间不拦截 Enter / Escape，避免组词确认误触发选中或关菜单。
    const native = event.nativeEvent as unknown as { isComposing?: boolean } | undefined;
    if (native?.isComposing) return;
    const key = event.key;
    if (key === "ArrowDown" || key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setFilterText("");
        setOpen(true);
        const count = loading ? 0 : visible.length + (showCreate ? 1 : 0);
        setActiveIndex(count > 0 ? (key === "ArrowDown" ? 0 : count - 1) : 0);
        return;
      }
      if (totalItems === 0) return;
      const delta = key === "ArrowDown" ? 1 : -1;
      setActiveIndex((safeActive + delta + totalItems) % totalItems);
      return;
    }
    if (key === "Enter") {
      // 仅在菜单打开时拦截：防止误触外层表单提交；菜单关闭时让 Enter 自然冒泡。
      if (!open) return;
      event.preventDefault();
      if (safeActive >= 0) {
        if (safeActive < visible.length) {
          const option = visible[safeActive];
          if (option) selectOption(option);
        } else if (showCreate) {
          selectCreate();
        }
      }
      close();
      return;
    }
    if (key === "Escape") {
      // 仅在菜单打开时拦截并阻止冒泡，避免连带关闭外层 SfDialog。
      if (!open) return;
      event.stopPropagation();
      close();
    }
  };

  return (
    <div
      ref={rootRef}
      data-sf-local-escape={open ? "" : undefined}
      className={["sf-scombo", className ?? ""].filter(Boolean).join(" ")}
      style={{ position: "relative", width: "100%", fontSize: 15 }}
    >
      <div className="sf-scombo-row" style={{ display: "flex", alignItems: "stretch", width: "100%" }}>
        <input
          id={baseId}
          role="combobox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-activedescendant={open && safeActive >= 0 ? optionDomId(safeActive) : undefined}
          aria-label={ariaLabel}
          className="sf-scombo-input"
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          autoComplete="off"
          onClick={openFromInputClick}
          onChange={handleInputChange}
          onKeyDown={handleKeyDown}
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: 15,
            padding: "6px 10px",
            border: `1px solid ${BORDER}`,
            borderRadius: 8,
            background: SURFACE,
            color: INK,
            ...(disabled ? { opacity: 0.6, cursor: "not-allowed" } : {}),
          }}
        />
        <button
          type="button"
          className="sf-scombo-toggle"
          aria-label={`展开${ariaLabel}列表`}
          disabled={disabled}
          onClick={toggleFromPointer}
          style={{
            width: 36,
            minWidth: 36,
            fontSize: 15,
            marginLeft: 4,
            border: `1px solid ${BORDER}`,
            borderRadius: 8,
            background: SOFT,
            color: INK,
            cursor: disabled ? "not-allowed" : "pointer",
            ...(disabled ? { opacity: 0.6 } : {}),
          }}
        >
          ▾
        </button>
      </div>
      {hintText ? (
        <p className="sf-scombo-hint" style={{ fontSize: 15, margin: "4px 0 0", color: MUTED }}>
          {hintText}
        </p>
      ) : null}
      {open && (
        <ul
          role="listbox"
          id={listboxId}
          className="sf-scombo-listbox"
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: "calc(100% + 4px)",
            zIndex: 60,
            maxHeight: 260,
            overflowY: "auto",
            margin: 0,
            padding: 4,
            listStyle: "none",
            background: SURFACE,
            color: INK,
            border: `1px solid ${BORDER}`,
            borderRadius: 8,
            boxShadow: "0 6px 18px rgba(0, 0, 0, 0.12)",
          }}
        >
          {loading ? (
            <li role="presentation" className="sf-scombo-state" style={{ ...F15, padding: "6px 8px", color: MUTED }}>
              正在加载会话列表…
            </li>
          ) : visible.length === 0 && !showCreate ? (
            <li role="presentation" className="sf-scombo-state" style={{ ...F15, padding: "6px 8px", color: MUTED }}>
              没有匹配的会话
            </li>
          ) : (
            <>
              {visible.map((option, index) => {
                const active = index === safeActive;
                const selected = option.label === value || active;
                return (
                  <li
                    key={`${option.value}-${index}`}
                    role="option"
                    id={optionDomId(index)}
                    aria-selected={selected}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => selectOption(option)}
                    style={{
                      padding: "6px 8px",
                      borderRadius: 6,
                      cursor: "pointer",
                      fontSize: 15,
                      background: active ? ACTIVE_BG : "transparent",
                    }}
                  >
                    <span style={{ display: "block", fontSize: 15, fontWeight: 500 }}>{option.label}</span>
                    {option.hint ? (
                      <span style={{ display: "block", fontSize: 15, color: MUTED }}>{option.hint}</span>
                    ) : null}
                  </li>
                );
              })}
              {showCreate ? (
                <li
                  role="option"
                  id={optionDomId(visible.length)}
                  data-testid="sidebar-combo-create"
                  aria-selected={safeActive === visible.length}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(visible.length)}
                  onClick={selectCreate}
                  style={{
                    padding: "6px 8px",
                    borderRadius: 6,
                    cursor: "pointer",
                    fontSize: 15,
                    fontWeight: 600,
                    color: "var(--sf-accent, #1f4fd8)",
                    background: safeActive === visible.length ? ACTIVE_BG : "transparent",
                  }}
                >
                  {`＋ 新建会话「${trimmedValue}」`}
                </li>
              ) : null}
            </>
          )}
        </ul>
      )}
    </div>
  );
}

export default SidebarSessionCombobox;
