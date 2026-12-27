/**
 * `conversation.chat.selection-actions` adapter.
 *
 * The host passes `{ readText, clearSelection, dismiss }` for the current text selection.
 * Owner IN-2026-12-27-021: show ONLY a clean 「转发」 button (no character-count/content preview in the pill);
 * hand the FULL `readText()` text to ForwardDialog.
 * An empty selection shows honest guidance and makes no network request.
 */
import { useRef, useState, type ReactElement } from "react";
import { ForwardDialog } from "../forward/ForwardDialog.tsx";
import type { ForwardResult } from "../surface-dsh/sample2-types.ts";
import { forwardTargetsNotice, useForwardTargets } from "./useForwardTargets.ts";

export interface SelectionForwardSlotProps {
  readonly readText?: () => string | null;
  readonly clearSelection?: () => void;
  readonly dismiss?: () => void;
  readonly sessionId?: string;
  readonly apiBase?: string;
  readonly className?: string;
}

function readSelectedText(readText: (() => string | null) | undefined): string {
  try {
    const value = typeof readText === "function" ? readText() : null;
    return typeof value === "string" ? value.trim() : "";
  } catch {
    return "";
  }
}

export function SelectionForwardSlot(props: SelectionForwardSlotProps): ReactElement {
  const [text] = useState<string>(() => readSelectedText(props.readText));
  const [open, setOpen] = useState(false);
  const cleaned = useRef(false);
  const targets = useForwardTargets(props.sessionId, text.length > 0);

  if (text.length === 0) {
    return (
      <span data-testid="selection-forward-slot" className={props.className} style={{ fontSize: 15 }}>
        <span data-testid="selection-forward-slot-empty" role="status" style={{ fontSize: 15 }}>
          没有读到选中的文字，请重新选择一段再试
        </span>
      </span>
    );
  }

  const cleanupSelection = (): void => {
    if (cleaned.current) return;
    cleaned.current = true;
    try {
      props.clearSelection?.();
    } catch {
      /* host callback must never break our handler */
    }
    try {
      props.dismiss?.();
    } catch {
      /* host callback must never break our handler */
    }
  };

  const handleDone = (_result: ForwardResult): void => {
    setOpen(false);
    cleanupSelection();
  };

  return (
    <>
      <style>{`.sf-sel-forward-btn{background:transparent;transition:background-color 120ms ease-out;}.sf-sel-forward-btn:hover{background:var(--dsw-alias-button-floating-hover, rgba(127,127,127,0.14));}.sf-sel-forward-btn:focus-visible{background:var(--dsw-alias-button-floating-hover, rgba(127,127,127,0.14));outline:2px solid var(--dsw-alias-text-accent, #4f7cff);outline-offset:-2px;}`}</style>
      <button
        type="button"
        className={`sf-sel-forward-btn${props.className ? " " + props.className : ""}`}
        data-testid="selection-forward-slot-button"
        aria-label="转发"
        onClick={() => setOpen(true)}
        onPointerDown={(e) => e.preventDefault()}
        style={{
          fontSize: 15,
          padding: "5px 10px",
          border: 0,
          borderRadius: 0,
          color: "var(--dsw-alias-label-primary, inherit)",
          whiteSpace: "nowrap",
          cursor: "pointer",
        }}
      >
        转发
      </button>
      <ForwardDialog
        open={open}
        selectedText={text}
        sourceLabel="当前会话选段"
        sourceSessionUid={targets.sessionUid ?? undefined}
        apiBase={props.apiBase}
        peers={targets.peers}
        targetsNotice={forwardTargetsNotice(targets)}
        onClose={() => {
          setOpen(false);
          cleanupSelection();
        }}
        onDone={handleDone}
      />
    </>
  );
}
