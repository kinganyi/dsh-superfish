/**
 * 划选转发弹窗的常驻宿主（R-05）。
 *
 * 独立挂在 `document.body` 下的 `<div data-sf-selection-forward-host>` + 独立 React root，
 * 生命周期跟随插件注册，不随宿主划选浮层（`conversation.chat.selection-actions`）卸载。
 */
import { createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SessionForwardDialog } from "./SessionForwardDialog.tsx";
import { closeSelectionForward, useSelectionForwardState } from "./selectionForwardBus.ts";

export const SELECTION_FORWARD_HOST_SELECTOR = "[data-sf-selection-forward-host]";
export const SELECTION_FORWARD_HOST_ATTR = "data-sf-selection-forward-host";
export const SELECTION_FORWARD_SOURCE_LABEL = "当前会话选段";
const SUPERSEDED_HOST_ATTR = "data-sf-selection-forward-host-superseded";

/** 常驻弹窗宿主组件：订阅单例，把快照选文交给通用「转到会话」弹窗。 */
export function ForwardDialogHost(): ReactElement {
  const state = useSelectionForwardState();
  return (
    <SessionForwardDialog
      open={state.open}
      selectedText={state.text}
      sourceLabel={SELECTION_FORWARD_SOURCE_LABEL}
      currentHostSessionId={state.sessionId}
      apiBase={state.apiBase}
      onClose={closeSelectionForward}
    />
  );
}

interface MountedHost {
  readonly container: HTMLElement;
  readonly root: Root;
}

let mountedHost: MountedHost | null = null;
let mountRefCount = 0;

function detachHost(host: MountedHost): void {
  try {
    host.root.unmount();
  } catch {
    /* root may already be unmounted by the host runtime */
  }
  try {
    host.container.remove();
  } catch {
    /* container may already be detached */
  }
}

function mountHost(): MountedHost {
  // Cross-module HMR can reset module state while an older host container is still under body.
  // Mark it superseded (so its late disposer never clears the shared dialog bus) and remove it,
  // keeping exactly one host DOM in the document at all times.
  for (const stale of Array.from(document.querySelectorAll<HTMLElement>(SELECTION_FORWARD_HOST_SELECTOR))) {
    try {
      stale.setAttribute(SUPERSEDED_HOST_ATTR, "");
      stale.remove();
    } catch {
      /* best-effort */
    }
  }
  const container = document.createElement("div");
  container.setAttribute(SELECTION_FORWARD_HOST_ATTR, "");
  document.body.appendChild(container);
  const root = createRoot(container);
  const host: MountedHost = { container, root };
  root.render(createElement(ForwardDialogHost));
  return host;
}

function unmountHost(host: MountedHost): void {
  // A superseded host was already replaced by a newer module instance: never clear the shared
  // selection-forward singleton from its late disposer (that would close the live dialog).
  const superseded = host.container.hasAttribute(SUPERSEDED_HOST_ATTR);
  detachHost(host);
  if (superseded) return;
  // A disposed host must never leave a stale open dialog in the singleton for a future remount.
  closeSelectionForward();
}

/**
 * 幂等确保常驻宿主已挂载（引用计数：同一时刻只创建一个独立 root）。
 * 每次调用 +1 引用；返回的幂等 dispose 只使引用 -1，归零时才真正卸载宿主并清理单例。
 * 弹窗关闭不卸载宿主本身；registerNativeSlots 持有唯一生命周期 disposer。
 */
export function ensureSelectionForwardHostMounted(): () => void {
  if (typeof document === "undefined" || !document.body) return () => {};
  if (!mountedHost || !mountedHost.container.isConnected) {
    if (mountedHost) {
      const stale = mountedHost;
      mountedHost = null;
      mountRefCount = 0;
      unmountHost(stale);
    }
    mountedHost = mountHost();
  }
  mountRefCount += 1;
  const host = mountedHost;
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (mountedHost !== host) return;
    mountRefCount = Math.max(0, mountRefCount - 1);
    if (mountRefCount > 0) return;
    mountedHost = null;
    unmountHost(host);
  };
}

/** 测试/宿主卸载用：立即卸载当前常驻宿主（关掉其上可能打开的弹窗）并清空单例状态。 */
export function disposeSelectionForwardHost(): void {
  const host = mountedHost;
  mountedHost = null;
  mountRefCount = 0;
  if (host) unmountHost(host);
  else closeSelectionForward();
}

export function isSelectionForwardHostMounted(): boolean {
  return mountedHost !== null && mountedHost.container.isConnected;
}
