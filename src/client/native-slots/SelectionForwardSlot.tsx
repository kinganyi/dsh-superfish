/**
 * `conversation.chat.selection-actions` adapter —「转发文本」按钮（样式逐字对齐官方「引用文本」）。
 * Owner IN-2026-12-28-009 / 013 / 014 + R-05 根治：
 * - 只渲染一个与官方「引用文本」一致的按钮，不显示选文预览，也不在划选浮层子树内渲染弹窗；
 * - 点击时快照选文并交给独立常驻的 ForwardDialogHost（document.body 下的独立 React root），
 *   再主动收起宿主划选浮层；浮层卸载不会连带关闭弹窗。
 */
import { useState, type ReactElement } from "react";
import { openSelectionForward } from "../forward/selectionForwardBus.ts";
import { ensureSelectionForwardHostMounted, isSelectionForwardHostMounted } from "../forward/ForwardDialogHost.tsx";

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
  const [text, setText] = useState<string>(() => readSelectedText(props.readText));

  // The persistent dialog host lifecycle belongs to registerNativeSlots (the only disposer owner).
  // No eager ensure here: this slot is unmounted while the dialog must stay open (R-05).

  if (text.length === 0) {
    return (
      <span data-testid="selection-forward-slot" className={props.className} style={{ font: "var(--dsw-font-xs-13)" }}>
        <span data-testid="selection-forward-slot-empty" role="status" style={{ font: "var(--dsw-font-xs-13)" }}>
          没有读到选中的文字，请重新选择一段再试
        </span>
      </span>
    );
  }

  const handleOpen = (): void => {
    const snapshot = readSelectedText(props.readText);
    if (snapshot.length === 0) {
      setText("");
      return;
    }
    setText(snapshot);
    try {
      // Fallback only when the host was not pre-mounted (e.g. isolated slot mounting); never add
      // another reference while registerNativeSlots already owns the mounted host.
      if (!isSelectionForwardHostMounted()) ensureSelectionForwardHostMounted();
    } catch {
      /* host mount is best-effort; open below closes over the singleton anyway */
    }
    const opened = openSelectionForward({ text: snapshot, sessionId: props.sessionId ?? null, apiBase: props.apiBase });
    if (!opened) return;
    // Snapshot is already stored in the dialog bus, so collapsing the host selection pill is safe.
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

  return (
    <>
      {/* 宿主原生域（IN-2026-12-31-015）：与官方「引用文本」同一套官方令牌，不写死字号覆盖宿主调整。
          官方 QuoteSelection.module.css：font:var(--dsw-font-xs-13)（默认 13px/20px/400，随宿主令牌变化）、
          padding:5px 10px、透明底、label-primary、hover/focus-visible 用 button-floating-hover。 */}
      <style>{`.sf-sel-forward-btn{padding:5px 10px;border:0;border-radius:0;background:transparent;color:var(--dsw-alias-label-primary);font:var(--dsw-font-xs-13);white-space:nowrap;cursor:pointer;}.sf-sel-forward-btn:focus-visible{background:var(--dsw-alias-button-floating-hover);}@media (hover: hover){.sf-sel-forward-btn:hover{background:var(--dsw-alias-button-floating-hover);}}`}</style>
      <button
        type="button"
        className={`sf-sel-forward-btn${props.className ? " " + props.className : ""}`}
        data-testid="selection-forward-slot-button"
        aria-label="转发文本"
        onPointerDown={(e) => e.preventDefault()}
        onClick={handleOpen}
      >
        转发文本
      </button>
    </>
  );
}
