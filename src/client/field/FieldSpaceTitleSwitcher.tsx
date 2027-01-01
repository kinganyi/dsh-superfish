/**
 * 左上角现场标题切换器（`src/client/field/FieldSpaceTitleSwitcher.tsx`）。
 *
 * 把原外置「空间胶囊行」收进标题下拉：搜索（多词 AND、IME 安全回车）、切换
 * （统一走 `onRequestSwitch` → 未保存草稿确认）、行内重命名（真实 PATCH）、
 * `进行中 / 已归档` 分段、归档/恢复（行内二次确认）与固定底部「＋新建现场」。
 * 浮层用共享 `useFloatingPopover` 定位到 body，不铺满视口、不遮右上角窗控。
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import { SfButton, SfInput } from "../components/ui/index.ts";
import {
  SfCheckIcon,
  SfChevronDownIcon,
  SfEditIcon,
  SfPlusIcon,
  SfSearchIcon,
} from "../components/ui/icons.ts";
import { useFloatingPopover } from "../hooks/useFloatingPopover.ts";
import { isImeComposing } from "../utils/keyboard.ts";
import { fieldErrorText } from "./fieldApi.ts";
import type { FieldProject } from "./types.ts";

export interface FieldSpaceTitleSwitcherProps {
  readonly current: FieldProject | null;
  readonly projects: readonly FieldProject[];
  /** 统一走页面级 requestSwitchSpace → 未保存草稿确认。 */
  readonly onRequestSwitch: (id: string) => void;
  /** 真实重命名；成功后 resolve，失败必须 reject（错误留在行内，不假改标题）。 */
  readonly onRename: (id: string, name: string) => Promise<void>;
  /** 真实归档 / 恢复；成功后 resolve，失败 reject。 */
  readonly onSetArchived: (id: string, archived: boolean) => Promise<void>;
  readonly onNew: () => void;
  /** 次级管理入口（全部现场与归档管理弹窗）。 */
  readonly onManageAll: () => void;
  /** 页面级 --fld-* 主题变量：菜单 portal 到 body 后仍沿用同一套颜色与明暗。 */
  readonly themeStyle?: CSSProperties;
}

type Segment = "active" | "archived";

export function FieldSpaceTitleSwitcher(props: FieldSpaceTitleSwitcherProps): ReactElement {
  const { current, projects, onRequestSwitch, onRename, onSetArchived, onNew, onManageAll, themeStyle } = props;
  const [open, setOpen] = useState(false);
  const [segment, setSegment] = useState<Segment>(current?.archived ? "archived" : "active");
  const [term, setTerm] = useState("");
  const [editing, setEditing] = useState<{ readonly id: string; readonly name: string } | null>(null);
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ readonly id: string; readonly archived: boolean } | null>(null);
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ readonly id: string; readonly message: string } | null>(null);
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const menuId = `${useId().replace(/[^a-zA-Z0-9_-]/g, "")}-space-menu`;

  const close = (): void => {
    setOpen(false);
  };

  // 打开时回到当前空间所在的真实分段，清掉上一次的行内状态。
  useEffect(() => {
    if (!open) return;
    setSegment(current?.archived ? "archived" : "active");
    setTerm("");
    setEditing(null);
    setEditError(null);
    setConfirm(null);
    setRowError(null);
  }, [open, current?.id, current?.archived]);

  const matches = useMemo(() => {
    const parts = term.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const rows = projects.filter((p) => Boolean(p.archived) === (segment === "archived"));
    const matched = parts.length === 0
      ? rows
      : rows.filter((p) => {
          const hay = `${p.name} ${p.key}`.toLowerCase();
          return parts.every((part) => hay.includes(part));
        });
    // 当前空间置顶，其余保持列表原顺序。
    return [...matched].sort((a, b) => Number(b.id === current?.id) - Number(a.id === current?.id));
  }, [projects, term, segment, current?.id]);

  const activeCount = projects.filter((p) => !p.archived).length;
  const archivedCount = projects.filter((p) => p.archived).length;

  const focusFirstPick = (): void => {
    window.setTimeout(() => {
      const first = menuRef.current?.querySelector<HTMLButtonElement>("[data-space-pick]");
      first?.focus();
    }, 0);
  };

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (editing) {
        setEditing(null);
        setEditError(null);
        return;
      }
      if (confirm) {
        setConfirm(null);
        return;
      }
      close();
      triggerRef.current?.focus();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const target = event.target as HTMLElement | null;
    if (target && target.closest("input, textarea")) return;
    const rows = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("[data-space-pick]") ?? []);
    if (rows.length === 0) return;
    event.preventDefault();
    const index = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next = index < 0 ? 0 : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
    rows[next]?.focus();
  };

  const { coords } = useFloatingPopover({
    open,
    onClose: close,
    rootRef,
    triggerRef,
    menuRef,
    minWidth: 380,
    clampWidthToViewport: true,
    flipThreshold: 320,
    minHeight: 240,
    maxHeight: 540,
    onKeyDown: (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (editing) {
          setEditing(null);
          setEditError(null);
        } else if (confirm) {
          setConfirm(null);
        } else {
          close();
          triggerRef.current?.focus();
        }
      }
    },
  });

  const submitRename = (event?: FormEvent): void => {
    event?.preventDefault();
    if (!editing || editBusy) return;
    const name = editing.name.trim();
    if (!name) {
      setEditError("请填写现场名称。");
      return;
    }
    setEditBusy(true);
    setEditError(null);
    void (async () => {
      try {
        await onRename(editing.id, name);
        setEditing(null);
      } catch (cause) {
        setEditError(fieldErrorText(cause));
      } finally {
        setEditBusy(false);
      }
    })();
  };

  const runArchive = (): void => {
    if (!confirm || rowBusyId) return;
    const target = confirm;
    setRowBusyId(target.id);
    setRowError(null);
    void (async () => {
      try {
        await onSetArchived(target.id, target.archived);
        setConfirm(null);
      } catch (cause) {
        setRowError({ id: target.id, message: fieldErrorText(cause) });
      } finally {
        setRowBusyId(null);
      }
    })();
  };

  const selectSpace = (id: string): void => {
    if (id === current?.id) {
      close();
      return;
    }
    close();
    onRequestSwitch(id);
  };

  const currentTitleName = current?.name ?? "现场";

  return (
    <span className="sf-field-title-switcher" ref={rootRef}>
      <h1 className="sf-field-title">
        <button
          ref={triggerRef}
          id="field-space-title-btn"
          type="button"
          className="sf-field-title-btn"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          aria-label={`${currentTitleName} · 点击切换、重命名或管理现场`}
          title={currentTitleName}
          onClick={() => setOpen((value) => !value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" && !open) {
              event.preventDefault();
              setOpen(true);
            }
          }}
        >
          <span className="sf-field-title-text" data-testid="field-project-title" title={currentTitleName}>
            {currentTitleName}
          </span>
          <SfChevronDownIcon size={16} strokeWidth={1.8} aria-hidden="true" />
        </button>
      </h1>

      {open && coords
        ? createPortal(
            <div
              ref={menuRef}
              id={menuId}
              className="sf-field-space-menu"
              role="dialog"
              aria-label="现场空间"
              data-testid="field-space-menu"
              style={{
                ...(themeStyle ?? {}),
                position: "fixed",
                left: coords.left,
                ...(coords.top !== undefined ? { top: coords.top } : {}),
                ...(coords.bottom !== undefined ? { bottom: coords.bottom } : {}),
                width: coords.width,
                minWidth: coords.minWidth,
                maxHeight: coords.maxHeight,
                zIndex: 900,
              }}
              onKeyDown={onMenuKeyDown}
            >
              <div className="sf-field-space-search">
                <SfSearchIcon size={16} strokeWidth={1.6} aria-hidden="true" />
                <SfInput
                  ref={searchRef}
                  type="search"
                  aria-label="搜索现场"
                  placeholder="搜索现场…"
                  value={term}
                  autoFocus
                  onChange={(event) => setTerm(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" || isImeComposing(event)) return;
                    event.preventDefault();
                    const first = matches.find((p) => p.id !== current?.id);
                    if (first) selectSpace(first.id);
                  }}
                />
              </div>

              <div className="sf-field-space-segments" role="group" aria-label="现场状态">
                <button
                  type="button"
                  className="sf-field-space-segment"
                  data-active={segment === "active" ? "true" : "false"}
                  aria-pressed={segment === "active"}
                  onClick={() => {
                    setSegment("active");
                    setConfirm(null);
                    setRowError(null);
                    setEditing(null);
                    focusFirstPick();
                  }}
                >
                  进行中（{activeCount}）
                </button>
                <button
                  type="button"
                  className="sf-field-space-segment"
                  data-active={segment === "archived" ? "true" : "false"}
                  aria-pressed={segment === "archived"}
                  onClick={() => {
                    setSegment("archived");
                    setConfirm(null);
                    setRowError(null);
                    setEditing(null);
                    focusFirstPick();
                  }}
                >
                  已归档（{archivedCount}）
                </button>
              </div>

              <div className="sf-field-space-list" aria-label={segment === "archived" ? "已归档的现场" : "进行中的现场"}>
                {matches.length === 0 ? (
                  <p className="sf-field-space-empty" role="status">
                    {term.trim()
                      ? "没有匹配的现场。"
                      : segment === "archived"
                        ? "没有已归档的现场。"
                        : "还没有进行中的现场。"}
                  </p>
                ) : (
                  matches.map((p) => {
                    const isCurrent = p.id === current?.id;
                    const isEditing = editing?.id === p.id;
                    const confirming = confirm?.id === p.id;
                    const rowBusy = rowBusyId === p.id;
                    const failure = rowError?.id === p.id ? rowError.message : "";
                    return (
                      <div
                        key={p.id}
                        className="sf-field-space-row"
                        data-space-row={p.id}
                        data-current={isCurrent ? "true" : "false"}
                      >
                        {isEditing ? (
                          <form className="sf-field-space-edit" onSubmit={submitRename}>
                            <SfInput
                              aria-label="修改现场名称"
                              value={editing.name}
                              maxLength={200}
                              autoFocus
                              disabled={editBusy}
                              onChange={(event) => setEditing({ id: p.id, name: event.target.value })}
                            />
                            <SfButton type="submit" size="sm" variant="primary" loading={editBusy} disabled={editBusy || !editing.name.trim()}>
                              保存
                            </SfButton>
                            <SfButton
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={editBusy}
                              onClick={() => {
                                setEditing(null);
                                setEditError(null);
                              }}
                            >
                              取消
                            </SfButton>
                            {editError ? (
                              <span className="sf-field-space-error" role="alert" data-testid="field-space-rename-error">
                                {editError}
                              </span>
                            ) : null}
                          </form>
                        ) : (
                          <>
                            <button
                              type="button"
                              id={`field-space-chip-${p.id}`}
                              className="sf-field-space-pick"
                              data-space-pick="true"
                              data-space-id={p.id}
                              aria-current={isCurrent ? "true" : undefined}
                              title={p.name}
                              onClick={() => selectSpace(p.id)}
                            >
                              <span className="sf-field-space-name">{p.name}</span>
                              {p.outcomeCounts.review > 0 ? (
                                <span className="sf-field-space-count" aria-label={`${p.outcomeCounts.review} 件待你审片`}>
                                  {p.outcomeCounts.review}
                                </span>
                              ) : null}
                              {isCurrent ? (
                                <span className="sf-field-space-current">
                                  <SfCheckIcon size={15} strokeWidth={1.8} aria-hidden="true" />
                                  当前
                                </span>
                              ) : null}
                            </button>
                            <span className="sf-field-space-row-actions">
                              <button
                                type="button"
                                className="sf-field-space-iconbtn"
                                aria-label={`重命名 ${p.name}`}
                                title="重命名现场"
                                onClick={() => {
                                  setEditing({ id: p.id, name: p.name });
                                  setEditError(null);
                                  setConfirm(null);
                                  setRowError(null);
                                }}
                              >
                                <SfEditIcon size={15} strokeWidth={1.6} aria-hidden="true" />
                              </button>
                              <button
                                type="button"
                                className="sf-field-space-rowbtn"
                                disabled={rowBusy}
                                aria-expanded={confirming}
                                onClick={() => {
                                  setConfirm(confirming ? null : { id: p.id, archived: !p.archived });
                                  setRowError(null);
                                  setEditing(null);
                                }}
                              >
                                {p.archived ? "恢复" : "归档"}
                              </button>
                            </span>
                          </>
                        )}
                        {confirming ? (
                          <div className="sf-field-space-confirm">
                            <span>
                              {confirm.archived
                                ? `确认归档「${p.name}」？归档后仍可在「已归档」里找到并恢复。`
                                : `确认恢复「${p.name}」到进行中？`}
                            </span>
                            {failure ? (
                              <span className="sf-field-space-error" role="alert" data-testid="field-space-archive-error">
                                {failure}
                              </span>
                            ) : null}
                            <div className="sf-field-row">
                              <SfButton
                                size="sm"
                                variant={confirm.archived ? "secondary" : "primary"}
                                loading={rowBusy}
                                disabled={rowBusy}
                                onClick={runArchive}
                              >
                                {confirm.archived ? "确认归档" : "确认恢复"}
                              </SfButton>
                              <SfButton size="sm" variant="ghost" disabled={rowBusy} onClick={() => setConfirm(null)}>
                                取消
                              </SfButton>
                            </div>
                          </div>
                        ) : null}
                      </div>
                    );
                  })
                )}
              </div>

              <div className="sf-field-space-foot">
                <SfButton
                  id="field-space-new"
                  type="button"
                  size="sm"
                  variant="primary"
                  icon={<SfPlusIcon size={16} strokeWidth={1.5} aria-hidden="true" />}
                  onClick={() => {
                    close();
                    onNew();
                  }}
                >
                  新建现场
                </SfButton>
                <button
                  type="button"
                  id="field-space-more"
                  className="sf-field-space-manage"
                  onClick={() => {
                    close();
                    onManageAll();
                  }}
                >
                  全部现场管理…
                </button>
              </div>
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}
