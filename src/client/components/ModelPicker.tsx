/**
 * DSH-Style Provider-Grouped Model Picker (`src/client/components/ModelPicker.tsx`).
 *
 * Design & compatibility disciplines:
 *  - Zero browser native dropdown controls and zero dynamic CSS color-mixing functions.
 *  - Fixed-position popover with automatic viewport clamping / flip-above so it is never clipped.
 *  - Top quick search box (IME-safe) filtering by model name, provider name, or model ID.
 *  - Top pinned presets: "跟随 DSH 当前默认模型" (`model:dsh-default`) & "内置程序规则（不调模型）" (`impl:builtin`).
 *  - Provider-grouped model catalog with selected checkmark & secondary ID hint.
 *  - Collapsible bottom "手动输入自定义模型标识" escape hatch for uncommon overrides.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { LlmModelsCatalogDto } from "../api.ts";

export interface ResolvedModelDisplay {
  readonly label: string;
  readonly providerBadge?: string;
  readonly subLabel?: string;
}

const DEFAULT_MODEL_REFS = new Set(["", "model:dsh-default", "dsh-default", "default", "auto"]);

export function resolveModelDisplayInfo(
  rawRef: string,
  catalog: LlmModelsCatalogDto | null,
): ResolvedModelDisplay {
  const ref = rawRef.trim();
  const lower = ref.toLowerCase();

  if (DEFAULT_MODEL_REFS.has(lower)) {
    const def = catalog?.defaultSelection;
    if (def) {
      const prov = catalog?.providers.find((p) => p.id === def.provider);
      const mod = prov?.models.find((m) => m.id === def.model);
      return {
        label: `跟随 DSH 默认模型（${mod?.name ?? def.model}）`,
        providerBadge: prov?.name ?? def.provider,
        subLabel: `${def.provider}/${def.model}`,
      };
    }
    return {
      label: "跟随 DSH 当前默认模型",
      providerBadge: "默认",
    };
  }

  if (lower === "impl:builtin" || lower === "builtin") {
    return {
      label: "内置程序规则（不调模型）",
      providerBadge: "内置",
      subLabel: "impl:builtin",
    };
  }

  if (lower.startsWith("impl:")) {
    return {
      label: `内置实现 · ${ref.slice(5)}`,
      providerBadge: "内置",
      subLabel: ref,
    };
  }

  const normalized = lower.startsWith("model:") ? ref.slice(6).trim() : ref;
  if (catalog) {
    for (const p of catalog.providers) {
      for (const m of p.models) {
        if (m.ref === ref || `${p.id}/${m.id}` === normalized || m.id === normalized) {
          return {
            label: m.name,
            providerBadge: p.name,
            subLabel: `${p.id}/${m.id}`,
          };
        }
      }
    }
  }

  const slash = normalized.indexOf("/");
  if (slash > 0 && slash < normalized.length - 1) {
    return {
      label: normalized.slice(slash + 1),
      providerBadge: normalized.slice(0, slash),
      subLabel: ref,
    };
  }
  return {
    label: normalized || "未指定模型",
    subLabel: ref !== normalized ? ref : undefined,
  };
}

interface PopoverCoords {
  readonly left: number;
  readonly width: number;
  readonly maxHeight: number;
  readonly top?: number;
  readonly bottom?: number;
}

function computePopoverCoords(el: HTMLElement): PopoverCoords {
  const rect = el.getBoundingClientRect();
  const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const width = Math.min(vw - 16, Math.max(rect.width, 340));
  const left = Math.max(8, Math.min(rect.left, vw - width - 8));
  const spaceBelow = vh - rect.bottom - 12;
  const spaceAbove = rect.top - 12;

  if (spaceBelow < 240 && spaceAbove > spaceBelow) {
    return {
      left,
      width,
      bottom: vh - rect.top + 4,
      maxHeight: Math.min(400, Math.max(180, spaceAbove)),
    };
  }
  return {
    left,
    width,
    top: rect.bottom + 4,
    maxHeight: Math.min(400, Math.max(180, spaceBelow)),
  };
}

export function ModelPicker(props: {
  readonly value: string;
  readonly catalog: LlmModelsCatalogDto | null;
  readonly loading?: boolean;
  readonly onChange: (ref: string) => void;
  readonly disabled?: boolean;
  readonly style?: CSSProperties;
  readonly ariaLabel?: string;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const [query, setQuery] = useState("");
  const [showCustom, setShowCustom] = useState(false);
  const [customDraft, setCustomDraft] = useState("");

  const rootRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const currentInfo = useMemo(
    () => resolveModelDisplayInfo(props.value, props.catalog),
    [props.value, props.catalog],
  );

  const openMenu = useCallback(() => {
    if (props.disabled) return;
    if (triggerRef.current) {
      setCoords(computePopoverCoords(triggerRef.current));
    }
    setQuery("");
    setCustomDraft(props.value);
    setOpen(true);
  }, [props.disabled, props.value]);

  const toggleOpen = useCallback(() => {
    if (props.disabled) return;
    if (open) setOpen(false);
    else openMenu();
  }, [open, openMenu, props.disabled]);

  const pickValue = useCallback(
    (nextRef: string) => {
      props.onChange(nextRef);
      setOpen(false);
      setShowCustom(false);
    },
    [props],
  );

  useEffect(() => {
    if (!open) return;
    const focusTimer = setTimeout(() => {
      searchInputRef.current?.focus();
    }, 10);

    const updatePosition = (): void => {
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        setOpen(false);
        return;
      }
      setCoords(computePopoverCoords(trigger));
    };

    const onDocDown = (e: MouseEvent): void => {
      const target = e.target as Node | null;
      if (
        target
        && ((rootRef.current && rootRef.current.contains(target))
          || (menuRef.current && menuRef.current.contains(target)))
      ) {
        return;
      }
      setOpen(false);
    };

    const onKey = (e: KeyboardEvent): void => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };

    const onScroll = (e: Event): void => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) {
        return;
      }
      updatePosition();
    };

    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      clearTimeout(focusTimer);
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open]);

  const filteredProviders = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = props.catalog?.providers ?? [];
    if (!q) return list;
    return list
      .map((p) => {
        const providerHit = p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q);
        const models = providerHit
          ? p.models
          : p.models.filter(
              (m) =>
                m.name.toLowerCase().includes(q)
                || m.id.toLowerCase().includes(q)
                || (m.description?.toLowerCase().includes(q) ?? false),
            );
        return { ...p, models };
      })
      .filter((p) => p.models.length > 0);
  }, [props.catalog?.providers, query]);

  const defaultSelected = DEFAULT_MODEL_REFS.has(props.value.trim().toLowerCase());
  const builtinSelected =
    props.value.trim().toLowerCase() === "impl:builtin" || props.value.trim().toLowerCase() === "builtin";

  const defSelectionText = props.catalog?.defaultSelection
    ? (() => {
        const sel = props.catalog.defaultSelection;
        const prov = props.catalog.providers.find((p) => p.id === sel.provider);
        const mod = prov?.models.find((m) => m.id === sel.model);
        return `${prov?.name ?? sel.provider} · ${mod?.name ?? sel.model}`;
      })()
    : "自动跟随当前 DSH 主模型";

  const showQuickPresets =
    !query.trim()
    || "跟随默认模型default".includes(query.trim().toLowerCase())
    || "内置程序规则builtin".includes(query.trim().toLowerCase());

  return (
    <div
      ref={rootRef}
      className="sf-select-wrap"
      style={{ position: "relative", display: "inline-block", ...props.style }}
    >
      <button
        ref={triggerRef}
        type="button"
        className="sf-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={props.ariaLabel ?? "选择后台模型"}
        disabled={props.disabled}
        onClick={toggleOpen}
        style={{ width: "100%", justifyContent: "space-between" }}
      >
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            minWidth: 0,
            overflow: "hidden",
          }}
        >
          {currentInfo.providerBadge && (
            <span
              style={{
                fontSize: 11,
                fontWeight: 500,
                padding: "1px 6px",
                borderRadius: 5,
                background: "var(--sf-accent-soft)",
                border: "1px solid var(--sf-accent-border)",
                color: "var(--sf-accent)",
                whiteSpace: "nowrap",
                flexShrink: 0,
              }}
            >
              {currentInfo.providerBadge}
            </span>
          )}
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {currentInfo.label}
          </span>
        </span>
        <svg
          width={14}
          height={14}
          viewBox="0 0 20 20"
          fill="none"
          aria-hidden="true"
          style={{
            flexShrink: 0,
            color: "var(--sf-ink-3)",
            transform: open ? "rotate(180deg)" : "none",
            transition: "transform 140ms ease",
          }}
        >
          <path
            d="M5.5 7.75L10 12.25L14.5 7.75"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open && coords && (
        <div
          ref={menuRef}
          role="listbox"
          className="sf-select-menu"
          style={{
            position: "fixed",
            left: coords.left,
            width: coords.width,
            maxHeight: coords.maxHeight,
            ...(coords.top !== undefined ? { top: coords.top } : {}),
            ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
            padding: 8,
            gap: 6,
            overflow: "hidden",
            display: "flex",
            flexDirection: "column",
          }}
        >
          {/* Search Bar */}
          <input
            ref={searchInputRef}
            className="sf-input"
            style={{ width: "100%", fontSize: 12.5, padding: "5px 9px" }}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setOpen(false);
                triggerRef.current?.focus();
              }
            }}
            placeholder="搜索模型名称、供应商或模型 ID…"
          />

          {/* Scrollable Groups */}
          <div
            className="sf-pane-scroll"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 3,
              flex: 1,
              minHeight: 0,
              paddingRight: 2,
            }}
          >
            {showQuickPresets && (
              <div style={{ display: "flex", flexDirection: "column", gap: 2, paddingBottom: 4, borderBottom: "1px solid var(--sf-border)" }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: "var(--sf-ink-3)", padding: "2px 8px" }}>
                  快捷预设
                </div>
                <button
                  type="button"
                  role="option"
                  aria-selected={defaultSelected}
                  className="sf-select-option"
                  data-selected={defaultSelected ? "true" : "false"}
                  onClick={() => pickValue("model:dsh-default")}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
                    <span style={{ fontWeight: defaultSelected ? 600 : 500, fontSize: 12.5 }}>
                      跟随 DSH 当前默认模型
                    </span>
                    <span style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>{defSelectionText}</span>
                  </div>
                  {defaultSelected && <CheckMark />}
                </button>
                <button
                  type="button"
                  role="option"
                  aria-selected={builtinSelected}
                  className="sf-select-option"
                  data-selected={builtinSelected ? "true" : "false"}
                  onClick={() => pickValue("impl:builtin")}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
                    <span style={{ fontWeight: builtinSelected ? 600 : 500, fontSize: 12.5 }}>
                      内置程序规则（不调模型）
                    </span>
                    <span style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>
                      零模型消耗，仅走确定性本地规则
                    </span>
                  </div>
                  {builtinSelected && <CheckMark />}
                </button>
              </div>
            )}

            {props.loading ? (
              <div style={{ padding: "12px 8px", fontSize: 12, color: "var(--sf-ink-3)", textAlign: "center" }}>
                正在读取 DSH 已配置模型目录…
              </div>
            ) : filteredProviders.length === 0 ? (
              <div style={{ padding: "12px 8px", fontSize: 12, color: "var(--sf-ink-3)", textAlign: "center" }}>
                {query.trim()
                  ? `未找到匹配「${query.trim()}」的模型`
                  : "当前宿主未枚举到已登录模型，可选择「跟随 DSH 默认模型」或下方手动输入。"}
              </div>
            ) : (
              filteredProviders.map((prov) => (
                <div key={prov.id} style={{ display: "flex", flexDirection: "column", gap: 2, paddingTop: 4 }}>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      fontSize: 11,
                      fontWeight: 600,
                      color: "var(--sf-ink-3)",
                      padding: "2px 8px",
                    }}
                  >
                    <span>{prov.name}</span>
                    <span className="sf-mono" style={{ fontSize: 10.5 }}>{prov.models.length}</span>
                  </div>
                  {prov.models.map((m) => {
                    const isSelected = props.value === m.ref || props.value === `${prov.id}/${m.id}`;
                    return (
                      <button
                        key={m.ref}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className="sf-select-option"
                        data-selected={isSelected ? "true" : "false"}
                        onClick={() => pickValue(m.ref)}
                      >
                        <div style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0, flex: 1 }}>
                          <span
                            style={{
                              fontWeight: isSelected ? 600 : 450,
                              fontSize: 12.5,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {m.name}
                          </span>
                          <span
                            className="sf-mono"
                            style={{
                              fontSize: 10.5,
                              color: "var(--sf-ink-3)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {m.description ? `${m.id} · ${m.description}` : m.id}
                          </span>
                        </div>
                        {isSelected && <CheckMark />}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>

          {/* Collapsible Manual Custom Input Fallback */}
          <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 6, display: "flex", flexDirection: "column", gap: 6 }}>
            <button
              type="button"
              onClick={() => setShowCustom((v) => !v)}
              style={{
                appearance: "none",
                border: "none",
                background: "transparent",
                color: "var(--sf-ink-3)",
                fontSize: 11.5,
                cursor: "pointer",
                textAlign: "left",
                padding: "2px 4px",
              }}
            >
              {showCustom ? "▾ 收起自定义模型标识" : "▸ 手动输入自定义模型标识"}
            </button>
            {showCustom && (
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input
                  className="sf-input sf-mono"
                  style={{ flex: 1, fontSize: 12, padding: "4px 8px" }}
                  value={customDraft}
                  onChange={(e) => setCustomDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter" && customDraft.trim()) {
                      e.preventDefault();
                      pickValue(customDraft.trim());
                    }
                  }}
                  placeholder="如 model:provider/model-id"
                />
                <button
                  type="button"
                  className="sf-btn sf-btn-primary"
                  style={{ padding: "4px 9px", fontSize: 12 }}
                  disabled={!customDraft.trim()}
                  onClick={() => pickValue(customDraft.trim())}
                >
                  应用
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function CheckMark(): ReactNode {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0, color: "var(--sf-accent)" }}
    >
      <path
        d="M4.5 10.5L8.2 14.2L15.5 6.5"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
