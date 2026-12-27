/**
 * `conversation.chat.selection-actions` adapter.
 *
 * The host passes `{ readText, clearSelection, dismiss }` for the current text selection.
 * We show a short truncated preview but hand the FULL `readText()` text to ForwardDialog.
 * An empty selection shows honest guidance and makes no network request.
 */
import { useRef, useState, type ReactElement } from "react";
import { ForwardDialog } from "../forward/ForwardDialog.tsx";
import type { ForwardResult } from "../surface-dsh/sample2-types.ts";
import { useForwardTargets } from "./useForwardTargets.ts";

export interface SelectionForwardSlotProps {
  readonly readText?: () => string | null;
  readonly clearSelection?: () => void;
  readonly dismiss?: () => void;
  readonly sessionId?: string;
  readonly apiBase?: string;
  readonly className?: string;
}

const PREVIEW_LIMIT = 48;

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

  const preview = text.length > PREVIEW_LIMIT ? `${text.slice(0, PREVIEW_LIMIT)}…` : text;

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
    cleanupSelection();
  };

  return (
    <span data-testid="selection-forward-slot" className={props.className} style={{ fontSize: 15 }}>
      <span data-testid="selection-forward-slot-preview" style={{ fontSize: 15 }}>
        {preview}
      </span>
      <button
        type="button"
        data-testid="selection-forward-slot-button"
        onClick={() => setOpen(true)}
        style={{ fontSize: 15, padding: "2px 8px", marginLeft: 4 }}
      >
        转发这段
      </button>
      <ForwardDialog
        open={open}
        selectedText={text}
        sourceLabel="当前会话选段"
        sourceSessionUid={targets.sessionUid ?? undefined}
        apiBase={props.apiBase}
        peers={targets.peers}
        onClose={() => {
          setOpen(false);
          cleanupSelection();
        }}
        onDone={handleDone}
      />
    </span>
  );
}
