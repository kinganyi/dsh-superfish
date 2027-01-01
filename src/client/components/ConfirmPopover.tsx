import { useId, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { isImeComposing } from "../utils/keyboard.ts";

/** Keep the trigger in flow, including when the second step has a much longer label.
 * The native top layer escapes scroll clipping while retaining the modal's focus order. */
export function ConfirmPopover(props: {
  readonly label: string;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly busyLabel?: string;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly timeoutMs?: number;
  readonly buttonStyle?: CSSProperties;
  readonly capKind?: "fn.publish" | "bot.writer.takeover";
  readonly open: boolean;
  readonly onOpenChange: (next: boolean) => void;
  readonly onConfirm: () => Promise<void> | void;
}): ReactNode {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLSpanElement>(null);
  const current = useRef(props);
  current.current = props;

  useLayoutEffect(() => {
    const trigger = triggerRef.current;
    const panel = panelRef.current;
    if (!props.open || !trigger || !panel) return;
    const root = trigger.closest(".sf-root") ?? document.documentElement;
    const dismiss = () => {
      if (!current.current.busy) current.current.onOpenChange(false);
    };
    const place = () => {
      const anchor = trigger.getBoundingClientRect();
      const box = root.getBoundingClientRect();
      const left = Math.max(0, box.left) + 8;
      const right = Math.min(window.innerWidth, box.right) - 8;
      const top = Math.max(0, box.top) + 8;
      const bottom = Math.min(window.innerHeight, box.bottom) - 8;
      if (!anchor.width || anchor.bottom < top || anchor.top > bottom) {
        dismiss();
        return;
      }
      panel.style.maxWidth = Math.max(0, right - left) + "px";
      panel.style.maxHeight = Math.max(0, bottom - top) + "px";
      const { width, height } = panel.getBoundingClientRect();
      const x = anchor.left + (anchor.width - width) / 2;
      const y = anchor.bottom + 6 + height <= bottom ? anchor.bottom + 6 : anchor.top - 6 - height;
      panel.style.left = Math.max(left, Math.min(x, right - width)) + "px";
      panel.style.top = Math.max(top, Math.min(y, bottom - height)) + "px";
    };
    const outside = (event: Event) => {
      const target = event.target as Node | null;
      if (!trigger.contains(target) && !panel.contains(target)) dismiss();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    };

    panel.showPopover?.();
    place();
    // Enter twice must never accidentally confirm a destructive action.
    panel.querySelector("button")?.focus({ preventScroll: true });
    const resize = new ResizeObserver(place);
    for (const element of [root, trigger, panel]) resize.observe(element);
    const visibility = new IntersectionObserver(([entry]) => { if (!entry?.isIntersecting) dismiss(); });
    visibility.observe(trigger);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      resize.disconnect();
      visibility.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      // React may have removed the conditional panel before this cleanup runs.
      // Only restore focus if the user has not already moved to a different control.
      if (trigger.isConnected && (panel.contains(document.activeElement) || document.activeElement === document.body)) {
        trigger.focus({ preventScroll: true });
      }
      if (panel.isConnected) panel.hidePopover?.();
    };
  }, [props.open]);

  const sharedTrigger = {
    type: "button" as const,
    ref: triggerRef,
    className: "sf-btn sf-btn-sm sf-confirm-trigger",
    "aria-haspopup": "dialog" as const,
    "aria-expanded": props.open,
    "aria-controls": props.open ? id : undefined,
    style: props.buttonStyle,
    disabled: props.busy || props.disabled,
    // While the confirmation panel is open, Escape belongs to the popover (not the parent dialog).
    // Closed trigger keeps no marker so Escape on it still closes the parent dialog normally.
    "data-sf-local-escape": props.open ? "" : undefined,
    onClick: () => props.onOpenChange(!props.open),
  };
  return (
    <>
      {props.capKind === "fn.publish" ? (
        <button {...sharedTrigger} data-sf-cap="fn.publish">{props.label}</button>
      ) : props.capKind === "bot.writer.takeover" ? (
        <button {...sharedTrigger} data-sf-cap="bot.writer.takeover">{props.label}</button>
      ) : (
        <button {...sharedTrigger}>{props.label}</button>
      )}
      {props.open && (
        <span ref={panelRef} id={id} role="dialog" aria-label={props.label} popover="manual" data-sf-local-escape=""
          className="sf-confirm-wrap">
          <button type="button" className="sf-btn sf-btn-sm" style={props.buttonStyle}
            disabled={props.busy} onClick={() => props.onOpenChange(false)}>
            {props.cancelLabel ?? "取消"}
          </button>
          <button type="button" className="sf-btn sf-btn-danger sf-btn-sm" style={props.buttonStyle}
            disabled={props.busy || props.disabled} onClick={() => void props.onConfirm()}>
            {props.busy ? (props.busyLabel ?? "处理中…") : (props.confirmLabel ?? "确认")}
          </button>
          {props.timeoutMs !== undefined && (
            <span className="sf-confirm-bar" aria-hidden="true" style={{ animationDuration: props.timeoutMs + "ms" }} />
          )}
        </span>
      )}
    </>
  );
}
