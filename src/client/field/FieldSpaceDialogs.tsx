/**
 * Space-level dialogs for 「现场」 (`src/client/field/FieldSpaceDialogs.tsx`).
 * All are single-layer `SfDialog` shells (one modal at a time, never stacking).
 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import { SfButton, SfDialog, SfInput, SfTextarea } from "../components/ui/index.ts";
import { SfPlusIcon, SfSparkleIcon } from "../components/ui/icons.ts";
import { createN1Project, fieldErrorText, setProjectArchived } from "./fieldApi.ts";
import type { FieldProject, N1ProjectDetail } from "./types.ts";

export interface NewProjectDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onCreated: (project: N1ProjectDetail) => void | Promise<void>;
}

export function NewProjectDialog(props: NewProjectDialogProps): ReactElement {
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasOpenRef = useRef(props.open);

  useEffect(() => {
    if (props.open && !wasOpenRef.current) {
      setName("");
      setGoal("");
      setError(null);
      setBusy(false);
    }
    wasOpenRef.current = props.open;
  }, [props.open]);

  const close = (): void => {
    if (busy) return;
    props.onClose();
  };

  const submit = async (): Promise<void> => {
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError("请填写现场名字。");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await createN1Project({ name: trimmed, ...(goal.trim() ? { goal: goal.trim() } : {}) });
      await props.onCreated(created);
    } catch (cause) {
      setError(fieldErrorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SfDialog
      open={props.open}
      title="新建现场"
      subtitle="创建后会直接进入新现场；初始目标以后随时可以修改。"
      width={600}
      layoutKind="editor"
      onClose={close}
      onRequestClose={() => !busy}
      panelStyle={{ maxHeight: "min(860px, 88vh)" }}
      footer={
        <>
          <SfButton variant="secondary" disabled={busy} onClick={close}>
            取消
          </SfButton>
          <SfButton
            variant="primary"
            loading={busy}
            disabled={busy}
            icon={<SfPlusIcon size={16} strokeWidth={1.5} />}
            onClick={() => void submit()}
          >
            创建现场
          </SfButton>
        </>
      }
    >
      <form
        className="sf-field-dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="sf-field-form-field">
          <label className="sf-field-label" htmlFor="field-new-project-name">
            现场名字（必填）
          </label>
          <SfInput
            id="field-new-project-name"
            aria-label="现场名字"
            value={name}
            maxLength={200}
            disabled={busy}
            placeholder="比如：第三集短片"
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="sf-field-form-field">
          <label className="sf-field-label" htmlFor="field-new-project-goal">
            初始目标（可选）
          </label>
          <SfTextarea
            id="field-new-project-goal"
            aria-label="初始目标（可选）"
            value={goal}
            rows={3}
            maxAutoHeight={160}
            disabled={busy}
            placeholder="写一句这个现场要达成什么，之后可以在「目标文档」里修改。"
            onChange={(event) => setGoal(event.target.value)}
          />
        </div>
        {error ? (
          <div className="sf-field-alert" role="alert" data-testid="field-new-project-error">
            {error}
          </div>
        ) : null}
      </form>
    </SfDialog>
  );
}

export interface SpacePickerDialogProps {
  readonly open: boolean;
  readonly projects: readonly FieldProject[];
  readonly activeId: string | null;
  readonly onClose: () => void;
  readonly onSelect: (id: string) => void;
  readonly onNew: () => void;
  readonly onRefreshProjects: () => Promise<void>;
  readonly onNotice: (tone: "ok" | "error", message: string) => void;
}

export function SpacePickerDialog(props: SpacePickerDialogProps): ReactElement {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ readonly id: string; readonly message: string } | null>(null);

  useEffect(() => {
    if (props.open) {
      setRowError(null);
      setBusyId(null);
    }
  }, [props.open]);

  const ordered = [...props.projects].sort((a, b) => {
    if (a.archived !== b.archived) return a.archived ? 1 : -1;
    return 0;
  });

  const toggleArchive = async (p: FieldProject): Promise<void> => {
    if (busyId) return;
    setBusyId(p.id);
    setRowError(null);
    try {
      await setProjectArchived(p.id, !p.archived);
      await props.onRefreshProjects();
      props.onNotice("ok", p.archived ? `已恢复现场「${p.name}」。` : `已归档现场「${p.name}」，可随时恢复。`);
    } catch (cause) {
      setRowError({ id: p.id, message: fieldErrorText(cause) });
      props.onNotice("error", fieldErrorText(cause));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <SfDialog
      open={props.open}
      title="全部现场"
      subtitle="每个现场各自独立：成果、资料、会话与设置都不混在一起。"
      width={680}
      layoutKind="picker"
      onClose={props.onClose}
      onRequestClose={() => busyId === null}
      panelStyle={{ maxHeight: "min(860px, 88vh)" }}
      footer={
        <>
          <SfButton variant="secondary" disabled={busyId !== null} onClick={props.onClose}>
            关闭
          </SfButton>
          <SfButton
            variant="primary"
            disabled={busyId !== null}
            icon={<SfPlusIcon size={16} strokeWidth={1.5} />}
            onClick={props.onNew}
          >
            新建现场
          </SfButton>
        </>
      }
    >
      <div className="sf-field-dialog-form">
        {ordered.length === 0 ? <p className="sf-field-dialog-meta">还没有现场。点右下角「新建现场」开第一个。</p> : null}
        <div className="sf-field-dialog-list">
          {ordered.map((p) => {
            const isActive = p.id === props.activeId;
            const total = p.outcomeCounts.pending + p.outcomeCounts.running + p.outcomeCounts.review + p.outcomeCounts.blocked + p.outcomeCounts.done;
            const err = rowError && rowError.id === p.id ? rowError.message : null;
            return (
              <div key={p.id} className="sf-field-dialog-row" data-space-row={p.id}>
                <div className="sf-field-dialog-info">
                  <span className="sf-field-dialog-name">
                    {p.name}
                    {isActive ? "（当前所在）" : ""}
                  </span>
                  <span className="sf-field-dialog-meta">
                    {p.archived ? "已归档" : p.classicStatus === "paused" ? "已暂停" : "进行中"} · 成果 {total} 件
                    {p.outcomeCounts.review > 0 ? ` · 待你审片 ${p.outcomeCounts.review}` : ""}
                    {p.sessionCount > 0 ? ` · 已绑定 ${p.sessionCount} 个会话` : " · 尚未绑定会话"}
                  </span>
                  {err ? (
                    <span className="sf-field-alert" role="alert">
                      {err}
                    </span>
                  ) : null}
                </div>
                <div className="sf-field-row">
                  <SfButton
                    size="sm"
                    variant="secondary"
                    disabled={busyId !== null || isActive}
                    onClick={() => {
                      props.onSelect(p.id);
                    }}
                  >
                    {isActive ? "当前现场" : "进入"}
                  </SfButton>
                  <SfButton
                    size="sm"
                    variant="ghost"
                    loading={busyId === p.id}
                    disabled={busyId !== null}
                    onClick={() => void toggleArchive(p)}
                  >
                    {p.archived ? "恢复" : "归档"}
                  </SfButton>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </SfDialog>
  );
}

export interface LeaveConfirmDialogProps {
  readonly open: boolean;
  /** internal = in-page tab/space/deep-link switch (drafts stay per-space); external = leaving the page. */
  readonly mode?: "internal" | "external";
  readonly reason?: string;
  /** True when at least one draft (goal text / project params) can be saved through a real API right now. */
  readonly canSave?: boolean;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onContinue: () => void;
  readonly onDiscard: () => void;
  readonly onSaveAndLeave?: () => void;
}

export function LeaveConfirmDialog(props: LeaveConfirmDialogProps): ReactElement {
  const internal = (props.mode ?? "external") === "internal";
  const busy = props.busy === true;
  const canSave = props.canSave === true && typeof props.onSaveAndLeave === "function";
  return (
    <SfDialog
      open={props.open}
      title="还有没提交的草稿"
      subtitle={props.reason && props.reason.trim() ? props.reason : "当前现场里还留着没提交的修改。"}
      width={560}
      layoutKind="confirm"
      onClose={() => {
        if (!busy) props.onContinue();
      }}
      onRequestClose={() => {
        if (busy) return false;
        props.onContinue();
        return true;
      }}
      panelStyle={{ maxHeight: "min(860px, 88vh)" }}
      footer={
        <>
          <SfButton variant="secondary" disabled={busy} onClick={props.onContinue}>
            继续编辑
          </SfButton>
          <SfButton variant="danger" disabled={busy} onClick={props.onDiscard}>
            {internal ? "保留草稿并离开" : "放弃修改并离开"}
          </SfButton>
          {canSave && props.onSaveAndLeave ? (
            <SfButton variant="primary" loading={busy} disabled={busy} onClick={props.onSaveAndLeave}>
              保存并离开
            </SfButton>
          ) : null}
        </>
      }
    >
      <div className="sf-field-dialog-form">
        <p className="sf-field-dialog-meta">
          {internal
            ? "当前现场还有没提交的草稿。离开后草稿会按现场原样保留，切回即可继续编辑；也可以选择先保存能保存的目标或参数修改再离开。"
            : canSave
              ? "当前现场还有没提交的草稿。可以直接保存能落库的目标或参数修改后离开，或放弃这些未提交的内容。"
              : "当前现场还有没提交的草稿（例如还没提交的想法、批注、授权勾选或委托草稿），它们暂时没有独立保存接口。继续编辑可以保留它们；离开则放弃这些未提交的内容。"}
        </p>
        <div className="sf-field-soft-card">
          <span className="sf-field-label">离开会丢掉哪些内容？</span>
          <span>
            {internal
              ? "选择「保留草稿并离开」不会丢弃任何草稿；已经保存的目标、资料、想法记录都会保留。"
              : "只会丢掉还没提交的草稿；已经保存的目标、资料、已提交的想法与已创建成果都会保留。"}
          </span>
        </div>
        {props.error ? (
          <div className="sf-field-alert" role="alert" data-testid="field-leave-error">
            {props.error}
          </div>
        ) : null}
      </div>
    </SfDialog>
  );
}
/** Small styled callout reused by the first-run screen when creation fails. */
export function FirstRunError(props: { readonly message: string }): ReactElement {
  return (
    <div className="sf-field-alert" role="alert" data-testid="field-firstrun-error">
      <SfSparkleIcon size={16} />
      <span>{props.message}</span>
    </div>
  );
}
