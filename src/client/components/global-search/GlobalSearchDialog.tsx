/**
 * Shell-level global search palette (`GlobalSearchDialog`).
 *
 * Built on the unified `SfDialog` base (portal, overlay stack, Escape ordering, focus
 * return and window-controls safe placement). Supports multi-source search across
 * projects, active partners, functions, memories, vault docs, corpus hits and library
 * items; opening a result sends the real object's `SfNavTarget` or the corpus callback.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { Badge, ErrorBanner } from "../Primitives.tsx";
import { Glyph } from "../Icons.tsx";
import { SfDialog } from "../ui/SfDialog.tsx";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import { isTopOverlayEntry } from "../../platform/overlay-manager.ts";
import { isImeComposing } from "../../utils/keyboard.ts";
import { useGlobalSearch } from "./useGlobalSearch.ts";
import type { GlobalSearchEntry } from "./searchData.ts";
import { GLOBAL_SEARCH_STYLES } from "./styles.ts";

export interface GlobalSearchDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onOpenSession?: (sessionIdOrUid: string) => void;
  readonly onOpenCorpusSearch?: (query: string) => void;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

function collectPanelFocusables(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.hasAttribute("hidden") || el.closest("[hidden]")) return false;
    if (el.style.display === "none" || el.style.visibility === "hidden") return false;
    return true;
  });
}

export function GlobalSearchDialog(props: GlobalSearchDialogProps): ReactElement | null {
  const { open, onClose, onOpenSession, onOpenCorpusSearch } = props;
  const navigator = useSuperfishNavigator();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const openingRef = useRef(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [openingKey, setOpeningKey] = useState<string | null>(null);

  const search = useGlobalSearch(open, { corpusFallback: onOpenCorpusSearch === undefined });
  const {
    query,
    setQuery,
    groups,
    flatEntries,
    projectCount,
    botCount,
    functionCount,
    searching,
    preloading,
    errorText,
    retry,
    clearError,
    resolveFunctionBot,
  } = search;

  useEffect(() => {
    openingRef.current = false;
    setActionError(null);
    setOpeningKey(null);
    setActiveIndex(0);
  }, [open]);

  useEffect(() => {
    setActionError(null);
    setActiveIndex(0);
  }, [query]);

  const safeIndex = flatEntries.length === 0
    ? -1
    : Math.max(0, Math.min(activeIndex, flatEntries.length - 1));
  const activeEntry = safeIndex >= 0 ? flatEntries[safeIndex] : undefined;

  // Keep the highlighted option visible inside the scrollable results pane.
  useEffect(() => {
    if (!open || safeIndex < 0) return;
    const node = document.getElementById(`sf-gsearch-opt-${safeIndex}`);
    if (node && typeof node.scrollIntoView === "function") {
      try {
        node.scrollIntoView({ block: "nearest" });
      } catch {
        /* best-effort scroll */
      }
    }
  }, [open, safeIndex, activeEntry]);

  // SfDialog performs no Tab trap of its own (it stays non-blocking for the host), so the
  // search palette keeps Tab / Shift+Tab inside its panel only while it is the topmost overlay.
  useEffect(() => {
    if (!open || typeof document === "undefined") return undefined;
    const handleTab = (event: KeyboardEvent): void => {
      if (event.key !== "Tab" || event.defaultPrevented) return;
      const root = rootRef.current;
      if (!root) return;
      const overlayId = root.closest<HTMLElement>("[data-sf-overlay-id]")?.getAttribute("data-sf-overlay-id");
      if (!overlayId || !isTopOverlayEntry(overlayId)) return;
      const panel = root.closest<HTMLElement>('[role="dialog"]') ?? root;
      const focusables = collectPanelFocusables(panel);
      if (focusables.length === 0) return;
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const current = document.activeElement;
      const inside = current instanceof HTMLElement && panel.contains(current);
      if (!inside) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey) {
        if (current === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (current === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleTab, true);
    return () => {
      document.removeEventListener("keydown", handleTab, true);
    };
  }, [open]);

  const openEntry = useCallback((entry: GlobalSearchEntry): void => {
    if (openingRef.current) return;
    setActionError(null);

    if (entry.kind === "session") {
      const sessionId = entry.sessionId ?? "";
      if (!sessionId) {
        setActionError("没有可打开的会话编号");
        return;
      }
      onClose();
      if (onOpenSession) {
        onOpenSession(sessionId);
      } else {
        navigator.navigate({ type: "session", sessionId });
      }
      return;
    }

    if (entry.kind === "corpus") {
      const keyword = entry.corpusQuery ?? query.trim();
      onClose();
      if (onOpenCorpusSearch) {
        onOpenCorpusSearch(keyword);
      } else {
        navigator.navigate({ type: "library-shelf", segment: "docs", q: keyword });
      }
      return;
    }

    if (entry.kind === "function") {
      const functionId = entry.functionId;
      if (!functionId) return;
      openingRef.current = true;
      setOpeningKey(entry.key);
      void resolveFunctionBot(functionId).then((result) => {
        openingRef.current = false;
        if (!openRef.current) return;
        setOpeningKey(null);
        if (!result.ok) {
          setActionError(`读取职能详情失败：${result.message}`);
          return;
        }
        if (!result.botId) {
          setActionError("该职能暂未关联到具体伙伴");
          return;
        }
        onClose();
        navigator.navigate({ type: "bot", botId: result.botId, tab: "functions", functionId } as Parameters<typeof navigator.navigate>[0]);
      });
      return;
    }

    if (entry.target) {
      onClose();
      navigator.navigate(entry.target);
    }
  }, [query, onClose, onOpenSession, onOpenCorpusSearch, navigator, resolveFunctionBot]);

  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(event)) return;
    if (event.key === "ArrowDown") {
      if (flatEntries.length === 0) return;
      event.preventDefault();
      setActiveIndex((prev) => {
        const current = Math.max(0, Math.min(prev, flatEntries.length - 1));
        return (current + 1) % flatEntries.length;
      });
    } else if (event.key === "ArrowUp") {
      if (flatEntries.length === 0) return;
      event.preventDefault();
      setActiveIndex((prev) => {
        const current = Math.max(0, Math.min(prev, flatEntries.length - 1));
        return (current - 1 + flatEntries.length) % flatEntries.length;
      });
    } else if (event.key === "Enter") {
      if (!activeEntry) return;
      event.preventDefault();
      openEntry(activeEntry);
    }
  };

  if (!open) return null;

  const trimmedQuery = query.trim();
  const busy = searching || preloading;
  const showEmpty = trimmedQuery.length > 0 && !busy && !errorText && flatEntries.length === 0;
  const indexByKey = new Map<string, number>();
  flatEntries.forEach((entry, index) => {
    if (!indexByKey.has(entry.key)) indexByKey.set(entry.key, index);
  });

  const footer = (
    <div className="sf-gsearch-foot">
      <span className="sf-gsearch-foot-item">
        <kbd className="sf-gsearch-kbd">↑</kbd>
        <kbd className="sf-gsearch-kbd">↓</kbd>
        选择
      </span>
      <span className="sf-gsearch-foot-item">
        <kbd className="sf-gsearch-kbd">Enter</kbd>
        打开
      </span>
      <span className="sf-gsearch-foot-item">
        <kbd className="sf-gsearch-kbd">Esc</kbd>
        关闭
      </span>
      <span className="sf-gsearch-foot-item sf-gsearch-foot-tail">Ctrl / Cmd + K 唤起</span>
    </div>
  );

  return (
    <SfDialog
      open={open}
      title="全局搜索"
      width="min(720px, 90vw)"
      dismissOnBackdrop
      onClose={() => onClose()}
      panelClassName="sf-gsearch-panel"
      className="sf-gsearch-dialog-root"
      footer={footer}
    >
      <style>{GLOBAL_SEARCH_STYLES}</style>
      <div className="sf-gsearch" ref={rootRef} data-sf-cap="library.m31.command-palette">
        <div className="sf-gsearch-searchbar">
          <Glyph name="search" size={20} />
          <input
            ref={inputRef}
            data-sf-autofocus=""
            className="sf-gsearch-input"
            type="text"
            value={query}
            onChange={(event) => {
              setActionError(null);
              setQuery(event.target.value);
            }}
            onKeyDown={onInputKeyDown}
            placeholder="搜索现场、伙伴、职能、记忆、文档与项目资料…"
            aria-label="全局搜索"
            role="combobox"
            aria-expanded={flatEntries.length > 0}
            aria-controls="sf-gsearch-listbox"
            aria-autocomplete="list"
            aria-activedescendant={safeIndex >= 0 ? `sf-gsearch-opt-${safeIndex}` : undefined}
            autoComplete="off"
            spellCheck={false}
          />
          {query.length > 0 && (
            <button
              type="button"
              className="sf-gsearch-clear"
              aria-label="清空搜索"
              onClick={() => {
                setActionError(null);
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              清空
            </button>
          )}
        </div>

        {/* Operation errors are floating cards in the dialog's own FeedbackLayer, never
            inline blocks that push the result list down. Persistent hints stay above. */}
        {errorText && (
          <ErrorBanner
            code="SEARCH_FAILED"
            message={errorText}
            onRetry={retry}
            onDismiss={clearError}
          />
        )}
        {actionError && (
          <ErrorBanner
            code="SEARCH_OPEN_FAILED"
            message={actionError}
            onDismiss={() => setActionError(null)}
          />
        )}

        <div className="sf-gsearch-results" id="sf-gsearch-listbox" role="listbox" aria-label="搜索结果">
          {!trimmedQuery ? (
            <div className="sf-gsearch-hint" role="note">
              <p className="sf-gsearch-hint-title">输入关键词开始搜索</p>
              <p>支持搜索现场、伙伴、职能、记忆、文档、原话语料与项目资料。</p>
              {preloading ? (
                <p className="sf-gsearch-hint-stats" role="status">正在读取可搜索范围…</p>
              ) : !errorText ? (
                <p className="sf-gsearch-hint-stats">
                  已就绪：{projectCount} 个现场 · {botCount} 位伙伴 · {functionCount} 项职能
                </p>
              ) : null}
            </div>
          ) : (
            <>
              {busy && (
                <div className="sf-gsearch-status" role="status">正在检索…</div>
              )}
              {groups.map((group) => (
                <div
                  className="sf-gsearch-group"
                  role="group"
                  key={group.kind}
                  aria-labelledby={`sf-gsearch-group-${group.kind}`}
                >
                  <div
                    className="sf-gsearch-group-title"
                    id={`sf-gsearch-group-${group.kind}`}
                    role="presentation"
                  >
                    <span>{group.title}</span>
                    <span className="sf-gsearch-group-count">{group.entries.length} 条</span>
                  </div>
                  {group.entries.map((entry) => {
                    const index = indexByKey.get(entry.key) ?? 0;
                    const isActive = index === safeIndex;
                    return (
                      <button
                        key={entry.key}
                        id={`sf-gsearch-opt-${index}`}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        data-active={isActive ? "true" : "false"}
                        data-sf-kind={entry.kind}
                        aria-busy={openingKey === entry.key || undefined}
                        className="sf-gsearch-option"
                        onMouseEnter={() => setActiveIndex(index)}
                        onFocus={() => setActiveIndex(index)}
                        onClick={() => openEntry(entry)}
                      >
                        <span className="sf-gsearch-option-top">
                          <span className="sf-gsearch-option-title">{entry.title}</span>
                          <span className="sf-gsearch-badges">
                            {entry.badges.map((badge) => (
                              <Badge key={badge.label} tone={badge.tone}>{badge.label}</Badge>
                            ))}
                          </span>
                        </span>
                        {(entry.context || entry.meta) && (
                          <span className="sf-gsearch-option-sub">
                            <span className="sf-gsearch-option-context">{entry.context}</span>
                            {entry.meta ? (
                              <span className="sf-gsearch-option-meta" title={entry.meta}>{entry.meta}</span>
                            ) : null}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              ))}
              {showEmpty && (
                <div className="sf-gsearch-status" role="status">
                  没有找到与「{trimmedQuery}」相关的内容
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </SfDialog>
  );
}
