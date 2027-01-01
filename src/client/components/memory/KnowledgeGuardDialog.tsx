/**
 * Knowledge leave guard built on the shared `SfDialog` confirm surface.
 * - Uses SfDialog's OverlayManager stack, safe positioner and focus return — never draws a
 *   full-screen rgba shield, never runs a manual body-wide `inert` pass and never hardcodes z-index.
 * - Host `[data-window-controls]` and all its ancestors stay untouched and clickable.
 * - Esc / close acts as「继续编辑」.
 */
import { useRef, type CSSProperties, type ReactElement } from "react";
import { SfButton } from "../ui/index.ts";
import { SfDialog } from "../ui/SfDialog.tsx";
import { memoryAliasVars } from "./palette.ts";
import type { PendingKnowledgeAction } from "./useKnowledgeVault.ts";

export interface KnowledgeGuardDialogProps {
  readonly open: boolean;
  readonly action: PendingKnowledgeAction | null;
  readonly docTitle: string;
  readonly draftChars: number;
  readonly versionLabel: string;
  readonly themeMode: "light" | "dark";
  readonly themeVars: CSSProperties;
  readonly onContinue: () => void;
  readonly onSave: () => void;
  readonly onDiscard: () => void;
  readonly busy?: boolean;
  readonly error?: string | null;
  /** Optional copy overrides so the same single-layer guard can also protect memory drafts. */
  readonly title?: string;
  readonly description?: string;
  readonly listItems?: readonly { readonly title: string; readonly text: string }[];
  readonly saveLabel?: string;
  readonly discardLabel?: string;
  readonly continueLabel?: string;
  readonly hideSave?: boolean;
}

export function KnowledgeGuardDialog(props: KnowledgeGuardDialogProps): ReactElement | null {
  const continueRef = useRef<HTMLButtonElement | null>(null);
  const action = props.action;
  const isNewDoc = action?.kind === "new-doc";

  if (!props.open || !action) return null;

  return (
    <SfDialog
      open
      kind="confirm"
      layoutKind="confirm"
      width={480}
      theme={props.themeMode}
      title={props.title ?? "有未保存的修改"}
      dismissOnBackdrop={false}
      showCloseButton
      data-testid="kb-leave-guard"
      panelClassName="mem-leave-guard-dialog"
      panelStyle={memoryAliasVars()}
      initialFocusRef={continueRef}
      onRequestClose={() => !props.busy}
      onClose={() => {
        if (!props.busy) props.onContinue();
      }}
      footer={
        <div className="mem-leave-guard-foot" style={{ display: "flex", justifyContent: "flex-end", flexWrap: "wrap", gap: 8, width: "100%" }}>
          <SfButton
            ref={continueRef}
            variant="secondary"
            data-testid="kb-leave-guard-continue"
            data-action="continue"
            disabled={props.busy}
            onClick={props.onContinue}
          >
            {props.continueLabel ?? "继续编辑"}
          </SfButton>
          <SfButton
            variant="secondary"
            data-testid="kb-leave-guard-discard"
            data-action="discard"
            disabled={props.busy}
            onClick={props.onDiscard}
          >
            {props.discardLabel ?? (isNewDoc ? "放弃并新建" : "放弃并离开")}
          </SfButton>
          {props.hideSave ? null : (
            <SfButton
              variant="primary"
              data-testid="kb-leave-guard-save"
              data-action="save"
              disabled={props.busy}
              onClick={props.onSave}
            >
              {props.busy ? "保存中…" : props.saveLabel ?? (isNewDoc ? "保存并新建" : "保存并离开")}
            </SfButton>
          )}
        </div>
      }
    >
      <div
        className="mem-guard-body"
        data-sf-leave-guard="single"
        data-pending-kind={action.kind}
        style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 15 }}
      >
        <p
          id="kb-leave-guard-desc"
          data-testid="kb-leave-guard-desc"
          style={{ margin: 0, fontSize: 15, lineHeight: 1.6, color: "var(--sf-ink-2)" }}
        >
          {props.description ??
            `「${props.docTitle}」有未保存修改，选择保存或放弃后再离开。`}
        </p>
        {props.listItems && props.listItems.length > 0 ? (
          <ul className="mem-guard-list" style={{ margin: 0, paddingLeft: 22, fontSize: 15, color: "var(--sf-ink-2)" }}>
            {props.listItems.map((item, idx) => (
              <li key={idx} style={{ fontSize: 15 }}>
                <strong>{item.title}</strong>：{item.text}
              </li>
            ))}
          </ul>
        ) : null}
        {props.error ? (
          <div className="mem-inline-error" role="alert" data-testid="kb-leave-guard-error">
            {props.error}
          </div>
        ) : null}
      </div>
    </SfDialog>
  );
}
