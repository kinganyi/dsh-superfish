/**
 * 划选文本转发的轻量模块级单例状态。
 *
 * 弹窗由独立的常驻 React root（ForwardDialogHost）承载，不挂在宿主
 * `conversation.chat.selection-actions` 划选浮层的组件子树里：弹窗打开后聚焦搜索框会让
 * 宿主收起并卸载整个划选浮层，旧实现把 `<SessionForwardDialog>` 写在浮层子树中，于是
 * 弹窗一打开就被连带卸载关闭（R-05）。这里只保存「打开/关闭 + 已快照选文 + 源会话」，
 * 由 Host 通过 `useSyncExternalStore` 订阅。
 */
import { useSyncExternalStore } from "react";

export interface SelectionForwardInput {
  readonly text: string;
  readonly sessionId?: string | null;
  readonly apiBase?: string;
}

export interface SelectionForwardState {
  readonly open: boolean;
  readonly text: string;
  readonly sessionId: string | null;
  readonly apiBase?: string;
}

const CLOSED_STATE: SelectionForwardState = Object.freeze({
  open: false,
  text: "",
  sessionId: null,
});

let state: SelectionForwardState = CLOSED_STATE;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 单个订阅者异常不能阻断其余订阅者（尤其不能阻断弹窗打开）。
    }
  }
}

export function subscribeSelectionForward(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSelectionForwardSnapshot(): SelectionForwardState {
  return state;
}

/** 打开划选转发弹窗；选文为空（trim 后）时不打开，返回 false。 */
export function openSelectionForward(input: SelectionForwardInput): boolean {
  const text = typeof input?.text === "string" ? input.text.trim() : "";
  if (text.length === 0) return false;
  state = Object.freeze({
    open: true,
    text,
    sessionId: typeof input.sessionId === "string" && input.sessionId.trim().length > 0 ? input.sessionId.trim() : null,
    ...(typeof input.apiBase === "string" && input.apiBase.length > 0 ? { apiBase: input.apiBase } : {}),
  });
  emit();
  return true;
}

export function closeSelectionForward(): void {
  if (!state.open && state.text === "" && state.sessionId === null) return;
  state = CLOSED_STATE;
  emit();
}

/** React 绑定：订阅单例状态（SSR 快照同客户端）。 */
export function useSelectionForwardState(): SelectionForwardState {
  return useSyncExternalStore(subscribeSelectionForward, getSelectionForwardSnapshot, getSelectionForwardSnapshot);
}
