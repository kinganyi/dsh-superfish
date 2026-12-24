/**
 * `<SelectionForwardToolbar>` — the small floating "转发给…" bar shown near a text selection.
 *
 * Two trigger paths: window.getSelection() after `mouseup` inside the given container, or a
 * directly supplied `selectedText` prop (useful in previews and jsdom tests).
 */
import { useEffect, useState } from "react";
import type { CSSProperties, ReactElement, RefObject } from "react";
import { ForwardDialog } from "./ForwardDialog.tsx";
import type { ForwardDialogPeer, ForwardResult } from "../surface-dsh/sample2-types.ts";

export interface SelectionForwardToolbarProps {
  readonly containerRef?: RefObject<HTMLElement | null> | null;
  readonly selectedText?: string;
  readonly sourceLabel?: string;
  readonly sourceSessionUid?: string;
  readonly apiBase?: string;
  readonly peers?: readonly ForwardDialogPeer[];
  readonly onOpen?: (text: string) => void;
  readonly onDone?: (result: ForwardResult) => void;
}

export function readWindowSelectionText(): string {
  try {
    if (typeof window === "undefined" || typeof window.getSelection !== "function") return "";
    const selection = window.getSelection();
    if (!selection) return "";
    const text = typeof selection.toString === "function" ? selection.toString() : String(selection);
    return (text ?? "").trim();
  } catch {
    return "";
  }
}

export function SelectionForwardToolbar(props: SelectionForwardToolbarProps): ReactElement {
  const [text, setText] = useState<string>(props.selectedText?.trim() ?? "");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setText(props.selectedText?.trim() ?? "");
  }, [props.selectedText]);

  useEffect(() => {
    const host: EventTarget | null =
      props.containerRef?.current ?? (typeof document !== "undefined" ? document : null);
    if (!host) return;
    const handleMouseUp = (): void => {
      const next = readWindowSelectionText();
      if (next.length > 0) setText(next);
      else if (!props.selectedText) setText("");
    };
    host.addEventListener("mouseup", handleMouseUp);
    return () => host.removeEventListener("mouseup", handleMouseUp);
  }, [props.containerRef, props.selectedText]);

  const toolbarStyle: CSSProperties = {
    position: "fixed",
    zIndex: 999,
    display: "inline-flex",
    gap: 4,
    background: "#ffffff",
    border: "1px solid #d1d5db",
    borderRadius: 6,
    padding: "2px 4px",
  };

  return (
    <>
      {text.length > 0 ? (
        <div data-testid="selection-forward-toolbar" style={toolbarStyle}>
          <button
            type="button"
            data-testid="selection-forward-button"
            onClick={() => {
              setOpen(true);
              props.onOpen?.(text);
            }}
          >
            转发给…
          </button>
        </div>
      ) : null}
      <ForwardDialog
        open={open}
        selectedText={text}
        sourceLabel={props.sourceLabel ?? "当前会话"}
        sourceSessionUid={props.sourceSessionUid}
        apiBase={props.apiBase}
        peers={props.peers}
        onClose={() => setOpen(false)}
        onDone={props.onDone}
      />
    </>
  );
}
