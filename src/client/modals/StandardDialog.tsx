import { useState } from "react";
import { SfDialog, type SfDialogProps } from "../components/ui/SfDialog.tsx";
import type { OverlayCloseReason } from "../platform/overlay-manager.ts";

export interface StandardDialogProps extends SfDialogProps {
  /** Unsaved edits: keep the parent mounted until the user explicitly discards them. */
  readonly dirty?: boolean;
}

export function StandardDialog(props: StandardDialogProps) {
  return props.open ? <OpenDialog {...props} /> : null;
}

function OpenDialog({ dirty, onClose, panelStyle, size = "md", dismissOnBackdrop = true, ...props }: StandardDialogProps) {
  const [pending, setPending] = useState<OverlayCloseReason | null>(null);
  return (
    <SfDialog
      {...props}
      size={size}
      panelStyle={{ maxHeight: "min(860px, 88vh)", ...panelStyle }}
      dismissOnBackdrop={dismissOnBackdrop}
      onClose={(reason) => dirty ? setPending(reason) : onClose(reason)}
    >
      {props.children}
      {pending && (
        <SfDialog layoutKind="confirm"
          open kind="confirm" size="sm" title="有未保存的修改，确定要关闭吗？"
          closeLabel="返回编辑" dismissOnBackdrop portalContainer={props.portalContainer}
          onClose={() => setPending(null)}
          footer={<>
            <button type="button" className="sf-btn" data-sf-autofocus onClick={() => setPending(null)}>继续编辑</button>
            <button type="button" className="sf-btn sf-btn-danger" onClick={() => {
              setPending(null);
              onClose(pending);
            }}>放弃并关闭</button>
          </>}
        />
      )}
    </SfDialog>
  );
}
