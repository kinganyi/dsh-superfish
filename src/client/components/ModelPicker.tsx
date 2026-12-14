/**
 * DSH-Style Provider-Grouped Model Picker (`src/client/components/ModelPicker.tsx`).
 *
 * Design & compatibility disciplines:
 *  - Zero browser native dropdown controls and zero dynamic CSS color-mixing functions.
 *  - Portalled popover (`OverlayPortal` into `.sf-overlay-host`) positioned `absolute`
 *    against the host box, with automatic flip-above / clamping so it is never clipped
 *    and never re-anchored by a frosted (`backdrop-filter`) ancestor card.
 *  - Top quick search box (IME-safe) filtering by model name, provider name, or model ID.
 *  - Top pinned presets: "跟随 DSH 当前默认模型" (`model:dsh-default`) & "内置程序规则（不调模型）" (`impl:builtin`).
 *  - Provider-grouped model catalog with selected checkmark & secondary ID hint.
 *  - Collapsible bottom "手动输入自定义模型标识" escape hatch for uncommon overrides.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { LlmModelsCatalogDto } from "../api.ts";
import { useFloatingPopover } from "../hooks/useFloatingPopover.ts";
import { createEnterHandler, isImeComposing } from "../utils/keyboard.ts";
import { CheckMarkIcon, ChevronDownIcon } from "./Icons.tsx";
import { OverlayPortal } from "./OverlayHost.tsx";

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

  const closeMenu = useCallback(() => setOpen(false), []);

  const { coords, recompute } = useFloatingPopover({
    open,
    onClose: closeMenu,
    rootRef,
    triggerRef,
    menuRef,
    minWidth: 340,
    clampWidthToViewport: true,
    flipThreshold: 240,
    minHeight: 180,
    maxHeight: 400,
  });

  const openMenu = useCallback(() => {
    if (props.disabled) return;
    recompute();
    setQuery("");
    setCustomDraft(props.value);
    setOpen(true);
  }, [props.disabled, props.value, recompute]);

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
    return () => {
      clearTimeout(focusTimer);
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
                fontSize: 16,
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
        <ChevronDownIcon rotated={open} />
      </button>

      {open && coords && (
        <OverlayPortal>
        <div
          ref={menuRef}
          role="listbox"
          className="sf-select-menu"
          style={{
            // Coordinates are measured against the overlay host box, not the viewport.
            position: "absolute",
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
            style={{ width: "100%", fontSize: 16, padding: "5px 9px" }}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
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
                <div style={{ fontSize: 16, fontWeight: 600, color: "var(--sf-ink-3)", padding: "2px 8px" }}>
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
                    <span style={{ fontWeight: defaultSelected ? 600 : 500, fontSize: 16 }}>
                      跟随 DSH 当前默认模型
                    </span>
                    <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>{defSelectionText}</span>
                  </div>
                  {defaultSelected && <CheckMarkIcon />}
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
                    <span style={{ fontWeight: builtinSelected ? 600 : 500, fontSize: 16 }}>
                      内置程序规则（不调模型）
                    </span>
                    <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                      零模型消耗，仅走确定性本地规则
                    </span>
                  </div>
                  {builtinSelected && <CheckMarkIcon />}
                </button>
              </div>
            )}

            {props.loading ? (
              <div style={{ padding: "12px 8px", fontSize: 16, color: "var(--sf-ink-3)", textAlign: "center" }}>
                正在读取 DSH 已配置模型目录…
              </div>
            ) : filteredProviders.length === 0 ? (
              <div style={{ padding: "12px 8px", fontSize: 16, color: "var(--sf-ink-3)", textAlign: "center" }}>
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
                      fontSize: 16,
                      fontWeight: 600,
                      color: "var(--sf-ink-3)",
                      padding: "2px 8px",
                    }}
                  >
                    <span>{prov.name}</span>
                    <span className="sf-mono" style={{ fontSize: 16 }}>{prov.models.length}</span>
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
                              fontSize: 16,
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
                              fontSize: 16,
                              color: "var(--sf-ink-3)",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {m.description ? `${m.id} · ${m.description}` : m.id}
                          </span>
                        </div>
                        {isSelected && <CheckMarkIcon />}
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
                fontSize: 16,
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
                  style={{ flex: 1, fontSize: 16, padding: "4px 8px" }}
                  value={customDraft}
                  onChange={(e) => setCustomDraft(e.target.value)}
                  onKeyDown={createEnterHandler(
                    () => pickValue(customDraft.trim()),
                    { guard: () => Boolean(customDraft.trim()) },
                  )}
                  placeholder="如 model:provider/model-id"
                />
                <button
                  type="button"
                  className="sf-btn sf-btn-primary"
                  style={{ padding: "4px 9px", fontSize: 16 }}
                  disabled={!customDraft.trim()}
                  onClick={() => pickValue(customDraft.trim())}
                >
                  应用
                </button>
              </div>
            )}
          </div>
        </div>
        </OverlayPortal>
      )}
    </div>
  );
}
