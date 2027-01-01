/**
 * LeaveGuardDialog — single-layer SfDialog guard for unsaved revision drafts.
 *
 * Three real choices: keep editing, save the draft through the real backend
 * command and leave after success, or discard unsaved edits back to the saved
 * snapshot and leave. The shared
 * SfDialog registers as a modal overlay (background inert) and restores focus.
 */
import { useRef, type ReactElement } from "react";
import { SfButton, SfDialog } from "../ui/index.ts";
import { trapTabKey } from "./focusUtils.ts";

export interface LeaveGuardDialogProps {
  readonly open: boolean;
  readonly reason: string;
  readonly partnerName: string;
  readonly functionName: string;
  readonly onCancel: () => void;
  readonly onSaveAndLeave: () => void;
  readonly onDiscardAndLeave: () => void;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly saveLabel?: string;
  readonly hint?: string;
}

export function LeaveGuardDialog(props: LeaveGuardDialogProps): ReactElement {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const actionsRef = useRef<HTMLDivElement | null>(null);
  return (
    <SfDialog
      open={props.open}
      title="离开当前修订草稿？"
      subtitle={`${props.reason} · ${props.partnerName} / ${props.functionName}`}
      width={640}
      layoutKind="confirm"
      data-testid="leave-guard-dialog"
      initialFocusRef={cancelRef}
      onClose={() => {
        if (!props.busy) props.onCancel();
      }}
      footer={
        <div
          ref={actionsRef}
          className="sfp-leave-guard-actions"
          onKeyDown={(event) => trapTabKey(event, actionsRef.current)}
        >
          <SfButton
            ref={cancelRef}
            variant="secondary"
            disabled={props.busy === true}
            data-testid="leave-guard-cancel"
            onClick={props.onCancel}
          >
            继续编辑
          </SfButton>
          <SfButton
            variant="secondary"
            disabled={props.busy === true}
            data-testid="leave-guard-save"
            onClick={props.onSaveAndLeave}
          >
            {props.busy ? "正在保存…" : props.saveLabel ?? "保存草稿并离开"}
          </SfButton>
          <SfButton
            variant="danger"
            disabled={props.busy === true}
            data-testid="leave-guard-discard"
            onClick={props.onDiscardAndLeave}
          >
            放弃修改并离开
          </SfButton>
        </div>
      }
    >
      <div className="sfp-leave-guard-body">
        <p>当前草稿有未保存的修改，直接离开会丢失这些改动。</p>
        <p className="sfp-muted-hint">
          {props.hint ??
            "「保存草稿并离开」会先把当前草稿保存到真实职能修订（草稿，不影响线上），保存成功后才离开；「放弃修改并离开」会回到最近一次已保存草稿的状态。"}
        </p>
        {props.error ? (
          <p className="sfp-inline-error" role="alert" data-testid="leave-guard-error">
            {props.error}
          </p>
        ) : null}
      </div>
    </SfDialog>
  );
}
