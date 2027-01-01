/**
 * Single top-level knowledge leave guard (`role="alertdialog"`).
 * - Portaled to document.body so background (`#root` / body app containers) can be `inert`
 *   without disabling the guard itself.
 * - Focus moves inside guard BEFORE background inert/aria-hidden is applied (no Chrome focus warning),
 *   Tab / Shift+Tab cycle strictly inside the three actions, Esc behaves as「继续编辑」.
 * - Exactly one guard is ever mounted; never stacked over SfDialog or InspectionPanel.
 */
import { useLayoutEffect, useRef, type CSSProperties, type ReactElement, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { SfButton } from "../ui/index.ts";
import { FocusCorners } from "../scenes/index.ts";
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

interface LockSnapshot {
  readonly hadInert: boolean;
  readonly inertAttr: string | null;
  readonly inertProp: boolean;
  readonly hadAria: boolean;
  readonly ariaAttr: string | null;
}

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "LINK", "META", "NOSCRIPT", "TEMPLATE"]);

export function KnowledgeGuardDialog(props: KnowledgeGuardDialogProps): ReactElement | null {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const continueRef = useRef<HTMLButtonElement | null>(null);
  const handlersRef = useRef({ onContinue: props.onContinue });
  handlersRef.current = { onContinue: props.onContinue };

  const action = props.action;
  const isNewDoc = action?.kind === "new-doc";

  useLayoutEffect(() => {
    if (!props.open || typeof document === "undefined") return;
    const doc = document;
    const panel = panelRef.current;
    const previousFocus = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;

    // 1. Move focus into guard FIRST so background never retains focus under aria-hidden.
    try {
      continueRef.current?.focus({ preventScroll: true });
    } catch {
      panel?.focus();
    }

    // 2. Lock background containers outside the guard (root app + any non-portal wrappers).
    const snapshots = new Map<HTMLElement, LockSnapshot>();
    for (const child of Array.from(doc.body.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (SKIP_TAGS.has(child.tagName)) continue;
      if (child.hasAttribute("data-window-controls")) continue;
      // Only the guard's own portal container (the ancestor chain that contains the panel) is
      // exempt; every other portal (e.g. an open tools dialog) is locked underneath the guard.
      if (panel && (child === panel || child.contains(panel))) continue;
      snapshots.set(child, {
        hadInert: child.hasAttribute("inert"),
        inertAttr: child.getAttribute("inert"),
        inertProp: Boolean((child as HTMLElement & { inert?: boolean }).inert),
        hadAria: child.hasAttribute("aria-hidden"),
        ariaAttr: child.getAttribute("aria-hidden"),
      });
      (child as HTMLElement & { inert?: boolean }).inert = true;
      child.setAttribute("inert", "");
      child.setAttribute("aria-hidden", "true");
    }

    const onKeyDownCapture = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        handlersRef.current.onContinue();
      }
    };
    const onFocusIn = (event: FocusEvent): void => {
      const p = panelRef.current;
      if (!p) return;
      const target = event.target as Node | null;
      if (target && !p.contains(target)) {
        try { continueRef.current?.focus({ preventScroll: true }); } catch {}
      }
    };
    window.addEventListener("keydown", onKeyDownCapture, true);
    document.addEventListener("focusin", onFocusIn, true);

    return () => {
      window.removeEventListener("keydown", onKeyDownCapture, true);
      document.removeEventListener("focusin", onFocusIn, true);
      for (const [el, snap] of snapshots.entries()) {
        (el as HTMLElement & { inert?: boolean }).inert = snap.inertProp;
        if (snap.hadInert) el.setAttribute("inert", snap.inertAttr ?? "");
        else el.removeAttribute("inert");
        if (snap.hadAria) el.setAttribute("aria-hidden", snap.ariaAttr ?? "");
        else el.removeAttribute("aria-hidden");
      }
      if (previousFocus && previousFocus.isConnected) {
        try { previousFocus.focus({ preventScroll: true }); } catch {}
      }
    };
  }, [props.open]);

  if (!props.open || !action || typeof document === "undefined") return null;

  const handleTrapKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "Tab" || !panelRef.current) return;
    const focusables = Array.from(
      panelRef.current.querySelectorAll<HTMLButtonElement>("button:not([disabled])"),
    );
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const active = document.activeElement;
    if (event.shiftKey && (active === first || !panelRef.current.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || !panelRef.current.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  };

  const node = (
    <div
      className="mem-leave-guard-shield"
      data-theme={props.themeMode}
      data-sf-portal-kind="guard"
      style={props.themeVars}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) e.preventDefault();
      }}
    >
      <div
        ref={panelRef}
        className="mem-leave-guard-panel"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="kb-leave-guard-title"
        aria-describedby="kb-leave-guard-desc"
        data-testid="kb-leave-guard"
        data-sf-leave-guard="single"
        data-pending-kind={action.kind}
        tabIndex={-1}
        onKeyDown={handleTrapKeyDown}
      >
        <FocusCorners active inset={8} />
        <h2 id="kb-leave-guard-title" className="mem-leave-guard-title">
          {props.title ?? "这篇文档还有没保存的修改"}
        </h2>
        <p id="kb-leave-guard-desc" className="mem-leave-guard-desc" data-testid="kb-leave-guard-desc">
          {props.description ??
            `「${props.docTitle}」当前草稿已写 ${props.draftChars} 字（当前已保存版本 ${props.versionLabel}）。确认前不会离开当前位置。`}
        </p>
        {props.listItems ? (
          <ul className="mem-leave-guard-list">
            {props.listItems.map((item, idx) => (
              <li key={idx}>
                <strong>{item.title}</strong>：{item.text}
              </li>
            ))}
          </ul>
        ) : (
          <ul className="mem-leave-guard-list">
            <li><strong>保存并{isNewDoc ? "新建" : "离开"}</strong>：先把当前修改保存到知识库，成功后才继续。</li>
            <li><strong>放弃修改并{isNewDoc ? "新建" : "离开"}</strong>：丢弃本次未保存修改，恢复上次保存内容。</li>
            <li><strong>继续编辑</strong>：留在原处，草稿原样保留（按 Esc 同此选项）。</li>
          </ul>
        )}
        {props.error ? (
          <div className="mem-inline-error" role="alert" data-testid="kb-leave-guard-error">
            {props.error}
          </div>
        ) : null}
        <div className="mem-leave-guard-actions">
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
            {props.discardLabel ?? (isNewDoc ? "放弃修改并新建" : "放弃修改并离开")}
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
      </div>
    </div>
  );

  return createPortal(node, document.body);
}
