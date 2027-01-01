/**
 * CommissionSheet (`A2` 作品委托笺) — creation commission lens container.
 *
 * Built on `SfDialog` for safe-area, overlay stack, Esc & focus return, but its
 * material and interaction are a scene lens: recipient identity band (golden-eye
 * portrait + listening smile crossfade), central commission canvas with a sea-light
 * focus line, visual film-ratio chips, target capsules and an inline reference quote.
 *
 * Close requests (Esc / header × / outside click) all flow through `onRequestClose`:
 * - dirty draft -> inline footer confirmation (Esc again or "继续编辑" collapses it);
 * - clean draft -> 170ms CSS exit animation before notifying `props.onClose()`;
 * - during flight -> manual close cancels the timer and closes immediately.
 * Submit runs business `props.onSubmit` immediately, then plays the 360ms "微光托付"
 * light flight (1 primary mote + 3 staggered satellites) into the recipient portrait.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import { SfButton, SfDialog, SfInput, SfTextarea, usePrefersReducedMotion } from "../ui/index.ts";
import { SfAlertIcon, SfBookIcon, SfPlusIcon } from "../ui/icons.ts";
import type { OverlayCloseReason } from "../../platform/overlay-manager.ts";
import { useSceneStyles } from "./sceneStyles.ts";

export interface CommissionTarget {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly avatarUrl?: string;
  readonly accentDot?: string;
}

export interface CommissionSubmitInput {
  readonly text: string;
  readonly ratio: string;
  readonly targetId: string;
  readonly refNote?: string;
}

export interface CommissionDraftSnapshot {
  readonly text: string;
  readonly refNote: string;
  readonly ratio: string;
  readonly targetId: string;
}

export interface CommissionSheetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (input: CommissionSubmitInput) => void;
  readonly targets: readonly CommissionTarget[];
  readonly defaultTargetId?: string;
  readonly defaultRatio?: string;
  readonly prefillText?: string;
  /** Optional snapshot restored on open (e.g. per-space unsent draft). */
  readonly initialDraft?: CommissionDraftSnapshot | null;
  /** Live draft reporting so callers can persist unsent drafts per space. */
  readonly onDraftChange?: (draft: CommissionDraftSnapshot) => void;
  /** Explicit discard via inline confirm "放弃". */
  readonly onDiscard?: () => void;
}

const RATIO_OPTIONS = [
  { value: "16:9", label: "横画幅", w: 28, h: 16, scene: "适合封面与横向场景" },
  { value: "1:1", label: "方画幅", w: 20, h: 20, scene: "适合方卡与焦点插画" },
  { value: "2:3", label: "立绘", w: 15, h: 21, scene: "适合立绘与角色海报" },
  { value: "21:9", label: "银幕", w: 32, h: 14, scene: "适合横幅与宽银幕镜头" },
] as const;

const SENDING_CLOSE_MS = 360;

interface FlightState {
  readonly key: number;
  readonly startX: number;
  readonly startY: number;
  readonly dx: number;
  readonly dy: number;
  readonly arc: number;
}

function isGoldenMaster(url?: string): url is string {
  return typeof url === "string" && (url.includes("r2-she-golden-master") || url.includes("she-golden-maid-master"));
}

function smileUrlFor(masterUrl: string): string {
  if (masterUrl.includes("r2-she-golden-master")) {
    return masterUrl.replace("r2-she-golden-master", "r2-she-golden-smile");
  }
  return masterUrl.replace("she-golden-maid-master", "she-golden-smile");
}

function resolveInitialTargetId(targets: readonly CommissionTarget[], preferred?: string): string {
  if (preferred && targets.some((t) => t.id === preferred)) return preferred;
  return targets[0]?.id ?? "";
}

export function CommissionSheet(props: CommissionSheetProps): ReactElement {
  useSceneStyles();
  const reducedMotion = usePrefersReducedMotion();

  const [text, setText] = useState(props.initialDraft?.text ?? props.prefillText ?? "");
  const [ratio, setRatio] = useState(props.initialDraft?.ratio ?? props.defaultRatio ?? "16:9");
  const [targetId, setTargetId] = useState(() => resolveInitialTargetId(props.targets, props.initialDraft?.targetId ?? props.defaultTargetId));
  const [refNote, setRefNote] = useState(props.initialDraft?.refNote ?? "");
  const [refOpen, setRefOpen] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [sending, setSending] = useState(false);
  const [closing, setClosing] = useState(false);
  const [canvasFocused, setCanvasFocused] = useState(false);
  const [flight, setFlight] = useState<FlightState | null>(null);
  const [prevTarget, setPrevTarget] = useState<CommissionTarget | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const submitBtnRef = useRef<HTMLButtonElement | null>(null);
  const keepBtnRef = useRef<HTMLButtonElement | null>(null);
  const refToggleRef = useRef<HTMLButtonElement | null>(null);
  const refInputRef = useRef<HTMLInputElement | null>(null);
  const avatarWrapRef = useRef<HTMLDivElement | null>(null);
  const bodyWrapRef = useRef<HTMLDivElement | null>(null);
  const sendTimerRef = useRef<number | null>(null);
  const closeFallbackRef = useRef<number | null>(null);
  const closingRef = useRef(false);

  const fallbackTarget: CommissionTarget = { id: targetId, name: targetId || "伙伴", role: "现场协作伙伴" };
  const activeTarget = props.targets.find((t) => t.id === targetId) ?? props.targets[0] ?? fallbackTarget;
  const isShe = activeTarget.id === "she";
  const ratioMeta = RATIO_OPTIONS.find((item) => item.value === ratio) ?? RATIO_OPTIONS[0];
  const isDirty = text.trim() !== "" || refNote.trim() !== "";
  const canSubmit = text.trim().length > 0 && !sending && !closing;
  const listening = isShe && (canvasFocused || sending);

  const clearSendTimer = useCallback((): void => {
    if (sendTimerRef.current !== null) {
      window.clearTimeout(sendTimerRef.current);
      sendTimerRef.current = null;
    }
  }, []);

  const clearCloseFallback = useCallback((): void => {
    if (closeFallbackRef.current !== null) {
      window.clearTimeout(closeFallbackRef.current);
      closeFallbackRef.current = null;
    }
  }, []);

  const latestPropsRef = useRef(props);
  latestPropsRef.current = props;

  // Reset/restore draft only on closed -> open transition (never on parent re-render while open).
  const wasOpenRef = useRef(props.open);
  useEffect(() => {
    const justOpened = props.open && !wasOpenRef.current;
    wasOpenRef.current = props.open;
    if (justOpened) {
      const p = latestPropsRef.current;
      clearSendTimer();
      clearCloseFallback();
      closingRef.current = false;
      setClosing(false);
      setSending(false);
      setText(p.initialDraft?.text ?? p.prefillText ?? "");
      setRefNote(p.initialDraft?.refNote ?? "");
      setRatio(p.initialDraft?.ratio ?? p.defaultRatio ?? "16:9");
      setTargetId(resolveInitialTargetId(p.targets, p.initialDraft?.targetId ?? p.defaultTargetId));
      setRefOpen(Boolean(p.initialDraft?.refNote));
      setConfirmDiscard(false);
      setFlight(null);
      setPrevTarget(null);
    }
    if (!props.open) {
      clearSendTimer();
      clearCloseFallback();
      closingRef.current = false;
      setSending(false);
      setClosing(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- open-edge only snapshot restore
  }, [props.open, clearSendTimer, clearCloseFallback]);

  // Report draft changes while open (caller keeps per-space drafts isolated).
  const onDraftChangeRef = useRef(props.onDraftChange);
  onDraftChangeRef.current = props.onDraftChange;
  useEffect(() => {
    if (!props.open || sending) return;
    onDraftChangeRef.current?.({ text, refNote, ratio, targetId });
  }, [text, refNote, ratio, targetId, props.open, sending]);

  // Unmount cleanup for every timer.
  useEffect(() => {
    return () => {
      if (sendTimerRef.current !== null) window.clearTimeout(sendTimerRef.current);
      if (closeFallbackRef.current !== null) window.clearTimeout(closeFallbackRef.current);
    };
  }, []);

  const finishClose = useCallback((): void => {
    clearCloseFallback();
    closingRef.current = false;
    setClosing(false);
    props.onClose();
  }, [clearCloseFallback, props]);

  useEffect(() => {
    if (!closing) return;
    if (reducedMotion) {
      finishClose();
      return undefined;
    }
    const panel = bodyWrapRef.current?.closest<HTMLElement>(".sf-dialog-panel") ?? null;
    const onAnimationEnd = (event: AnimationEvent): void => {
      const target = event.target;
      if (target === panel || (target instanceof Element && target.classList.contains("sf-commission-exit-sentinel"))) {
        finishClose();
      }
    };
    panel?.addEventListener("animationend", onAnimationEnd);
    closeFallbackRef.current = window.setTimeout(() => {
      closeFallbackRef.current = null;
      finishClose();
    }, 2400);
    return () => {
      panel?.removeEventListener("animationend", onAnimationEnd);
      clearCloseFallback();
    };
  }, [closing, finishClose, clearCloseFallback, reducedMotion]);

  // Focus "继续编辑" when inline confirm appears so Enter continues the draft.
  useEffect(() => {
    if (confirmDiscard) {
      queueMicrotask(() => {
        try {
          keepBtnRef.current?.focus({ preventScroll: true });
        } catch {
          // best-effort focus
        }
      });
    }
  }, [confirmDiscard]);

  // Collapsing the reference quote while its input is focused returns focus to the toggle
  // (the input is disabled + aria-hidden once collapsed and must no longer hold focus).
  const prevRefOpenRef = useRef(refOpen);
  useEffect(() => {
    const wasOpen = prevRefOpenRef.current;
    prevRefOpenRef.current = refOpen;
    if (wasOpen && !refOpen && typeof document !== "undefined" && document.activeElement === refInputRef.current) {
      refToggleRef.current?.focus({ preventScroll: true });
    }
  }, [refOpen]);

  // Keep Tab / Shift+Tab focus cycling inside the modal sheet (listbox popups keep their own Tab handling).
  useEffect(() => {
    if (!props.open || typeof document === "undefined") return undefined;
    const doc = document;
    const onTabKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Tab" || event.defaultPrevented || event.isComposing) return;
      if (doc.querySelector('[role="listbox"]')) return;
      const panel = bodyWrapRef.current?.closest<HTMLElement>(".sf-dialog-panel") ?? null;
      if (!panel) return;
      const nodes = Array.from(
        panel.querySelectorAll<HTMLElement>(
          'button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        (el) =>
          el.tabIndex >= 0
          && !el.hasAttribute("disabled")
          && !el.closest('[inert], [aria-hidden="true"]')
          && el.getClientRects().length > 0
          && getComputedStyle(el).visibility !== "hidden",
      );
      if (nodes.length === 0) {
        event.preventDefault();
        return;
      }
      const active = doc.activeElement instanceof HTMLElement ? doc.activeElement : null;
      const idx = active ? nodes.indexOf(active) : -1;
      const dir = event.shiftKey ? -1 : 1;
      const next = idx === -1
        ? nodes[event.shiftKey ? nodes.length - 1 : 0]!
        : nodes[(idx + dir + nodes.length) % nodes.length]!;
      event.preventDefault();
      next.focus({ preventScroll: true });
    };
    doc.addEventListener("keydown", onTabKeyDown, true);
    return () => doc.removeEventListener("keydown", onTabKeyDown, true);
  }, [props.open]);

  const handleTargetChange = (nextId: string): void => {
    if (nextId === targetId) return;
    setPrevTarget(activeTarget);
    setTargetId(nextId);
  };

  const handleRequestClose = useCallback((_reason: OverlayCloseReason): boolean => {
    if (closingRef.current || closing) return false;
    if (sending) {
      // Manual close mid-flight cancels timer and closes immediately.
      clearSendTimer();
      setSending(false);
      props.onClose();
      return false;
    }
    if (confirmDiscard) {
      setConfirmDiscard(false);
      queueMicrotask(() => textareaRef.current?.focus({ preventScroll: true }));
      return false;
    }
    if (isDirty) {
      setConfirmDiscard(true);
      return false;
    }
    if (reducedMotion) {
      props.onClose();
      return false;
    }
    closingRef.current = true;
    setClosing(true);
    return false;
  }, [closing, sending, confirmDiscard, isDirty, reducedMotion, clearSendTimer, props]);

  const startSubmit = useCallback((): void => {
    if (sending || closing) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    // A collapsed (hidden) reference quote never leaks into the submitted message.
    const cleanRef = refOpen ? refNote.trim() : "";

    // Business state updates immediately — never wait for the animation.
    props.onSubmit({
      text: trimmed,
      ratio,
      targetId: activeTarget.id,
      ...(cleanRef ? { refNote: cleanRef } : {}),
    });

    if (reducedMotion) {
      props.onClose();
      return;
    }

    // Compute parabolic flight endpoints from viewport rects (fixed coordinates).
    const btn = submitBtnRef.current;
    const avatar = avatarWrapRef.current;
    if (btn && avatar) {
      const br = btn.getBoundingClientRect();
      const ar = avatar.getBoundingClientRect();
      const startX = br.left + br.width * 0.42;
      const startY = br.top + br.height * 0.5;
      const endX = ar.left + ar.width * 0.5;
      const endY = ar.top + ar.height * 0.5;
      setFlight({
        key: Date.now(),
        startX,
        startY,
        dx: endX - startX,
        dy: endY - startY,
        arc: -Math.min(120, Math.max(48, Math.abs(endX - startX) * 0.2)),
      });
    }
    setSending(true);
    clearSendTimer();
    sendTimerRef.current = window.setTimeout(() => {
      sendTimerRef.current = null;
      setSending(false);
      closingRef.current = false;
      setClosing(false);
      props.onClose();
    }, SENDING_CLOSE_MS);
  }, [sending, closing, text, refNote, refOpen, ratio, activeTarget.id, reducedMotion, props, clearSendTimer]);

  // Submit timer follows open lifecycle; cancel if dialog closed externally.
  useEffect(() => {
    if (!props.open && sendTimerRef.current !== null) {
      clearSendTimer();
      setSending(false);
    }
  }, [props.open, clearSendTimer]);

  const handleTextareaKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      startSubmit();
    }
  };

  const title = isShe ? "把想法交给我" : `交给${activeTarget.name}`;
  const primaryLabel = isShe
    ? (sending ? "已交给她" : "交给她")
    : activeTarget.name.length <= 4
      ? (sending ? "已交给" : `交给${activeTarget.name}`)
      : (sending ? "已交给" : "交给伙伴");

  const avatarInner = (url?: string, fallbackName?: string): ReactElement => {
    if (url) {
      return (
        <img
          src={url}
          alt={fallbackName ? `${fallbackName}立绘头像` : ""}
          className={`sf-commission-avatar-img${isGoldenMaster(url) ? " sf-scene-face-crop" : ""}`}
        />
      );
    }
    return (
      <div className="sf-commission-avatar-fallback">
        <span>{(fallbackName ?? activeTarget.name).slice(0, 1)}</span>
        {activeTarget.accentDot ? (
          <span className="sf-commission-dot-badge" style={{ background: activeTarget.accentDot }} />
        ) : null}
      </div>
    );
  };

  const footerNode = (
    <div className="sf-commission-foot">
      {confirmDiscard && !sending ? (
        <div className="sf-commission-foot-confirm" role="status" aria-live="polite">
          <span className="sf-commission-foot-confirm-text">
            <SfAlertIcon size={16} strokeWidth={1.5} />
            放弃这段还没写完的想法？
          </span>
          <span className="sf-commission-foot-btns">
            <SfButton
              ref={keepBtnRef}
              size="sm"
              variant="secondary"
              onClick={() => {
                setConfirmDiscard(false);
                queueMicrotask(() => textareaRef.current?.focus({ preventScroll: true }));
              }}
            >
              继续编辑
            </SfButton>
            <SfButton
              size="sm"
              variant="ghost"
              className="sf-commission-discard-btn"
              onClick={() => {
                clearSendTimer();
                clearCloseFallback();
                closingRef.current = false;
                setClosing(false);
                setSending(false);
                props.onDiscard?.();
                props.onClose();
              }}
            >
              放弃
            </SfButton>
          </span>
        </div>
      ) : (
        <div className="sf-commission-foot-normal">
          <span className="sf-commission-foot-hint">Enter 换行 · Ctrl + Enter 发送</span>
          <SfButton
            ref={submitBtnRef}
            variant="primary"
            className={`sf-commission-submit-btn${sending ? " is-sending" : ""}`}
            success={sending}
            disabled={!sending && text.trim().length === 0}
            aria-disabled={sending ? true : undefined}
            onClick={startSubmit}
          >
            {primaryLabel}
          </SfButton>
        </div>
      )}
    </div>
  );

  return (
    <>
      <SfDialog
        open={props.open}
        title={title}
        layoutKind="compose"
        panelClassName={`sf-scene-commission${closing ? " is-leaving" : ""}${sending ? " is-sending" : ""}`}
        className="sf-scene-commission-portal"
        modal={true}
        dismissOnBackdrop
        closeLabel="关闭"
        onClose={() => {
          // Defensive guard: a dirty draft can only close via explicit discard or after submit.
          if (isDirty && !sending && !closingRef.current) {
            setConfirmDiscard(true);
            return;
          }
          props.onClose();
        }}
        onRequestClose={handleRequestClose}
        footer={footerNode}
      >
        <div ref={bodyWrapRef} className="sf-commission-body-inner">
          <span className="sf-commission-exit-sentinel" aria-hidden="true" />

          {/* 1. Recipient identity lens band */}
          <div className="sf-commission-identity">
            <div
              ref={avatarWrapRef}
              className={`sf-commission-avatar-wrap${listening ? " is-listening" : ""}${sending ? " is-sending" : ""}`}
            >
              <span className="sf-commission-avatar-halo" aria-hidden="true" />
              <div className="sf-commission-avatar-frame">
                <div key={activeTarget.id} style={{ position: "absolute", inset: 0, animation: "sf-scene-fade-only-in 180ms ease-out" }}>
                  {avatarInner(activeTarget.avatarUrl, activeTarget.name)}
                </div>
                {prevTarget ? (
                  <div
                    key={`prev-${prevTarget.id}`}
                    style={{ position: "absolute", inset: 0, pointerEvents: "none", animation: "sf-scene-fade-only-out 180ms linear forwards" }}
                    onAnimationEnd={() => setPrevTarget(null)}
                  >
                    {prevTarget.avatarUrl ? (
                      <img
                        src={prevTarget.avatarUrl}
                        alt=""
                        className={`sf-commission-avatar-img${isGoldenMaster(prevTarget.avatarUrl) ? " sf-scene-face-crop" : ""}`}
                      />
                    ) : (
                      <div className="sf-commission-avatar-fallback">{prevTarget.name.slice(0, 1)}</div>
                    )}
                  </div>
                ) : null}
                {isGoldenMaster(activeTarget.avatarUrl) ? (
                  <img
                    src={smileUrlFor(activeTarget.avatarUrl)}
                    alt=""
                    aria-hidden="true"
                    className={`sf-commission-avatar-smile sf-scene-face-crop${listening ? " is-visible" : ""}`}
                  />
                ) : null}
              </div>
            </div>

            <div className="sf-commission-identity-text">
              <div className="sf-commission-name-row">
                <div key={`name-${activeTarget.id}`} className="sf-commission-name-current">
                  {activeTarget.name}
                </div>
              </div>
              <div className="sf-commission-role-line">{activeTarget.role}</div>
            </div>

            <div className="sf-commission-identity-note">
              <span className="sf-commission-mood-pill">
                <span className="sf-commission-mood-dot" aria-hidden="true" />
                {sending ? "正在听你说" : listening ? "她正在听你说" : isShe ? "等你写下想法" : "伙伴可以接手"}
              </span>
              <span className="sf-commission-mood-sub">
                {isShe ? "想到哪说到哪，她来整理成画面" : "会连同参考原话一起带给伙伴"}
              </span>
            </div>
          </div>

          {/* 2. Hero commission canvas */}
          <div className="sf-commission-canvas">
            <SfTextarea
              ref={textareaRef}
              className="sf-commission-canvas-text"
              value={text}
              rows={3}
              maxAutoHeight={210}
              placeholder={isShe ? "写下你想要的画面、故事，或者希望我怎么改…" : "写下你想要的画面、故事，或者希望伙伴怎么改…"}
              aria-label="委托内容"
              onChange={(event) => setText(event.target.value)}
              onFocus={() => setCanvasFocused(true)}
              onBlur={() => setCanvasFocused(false)}
              onKeyDown={handleTextareaKeyDown}
            />
            <div className="sf-commission-canvas-meta">
              <span className="sf-commission-canvas-ratio">{ratio} · {ratioMeta.label}</span>
              <span className="sf-commission-kbd">Ctrl + Enter 发送</span>
            </div>
            <span className="sf-commission-sea-line" aria-hidden="true" />
          </div>

          {/* 3. Film ratio chips */}
          <div className="sf-commission-section">
            <div className="sf-commission-section-head">
              <span className="sf-commission-section-title">画幅比例</span>
              <span className="sf-commission-section-hint">{ratioMeta.label} · {ratioMeta.scene}</span>
            </div>
            <div className="sf-commission-ratio-grid" role="radiogroup" aria-label="画幅比例选择">
              {RATIO_OPTIONS.map((item) => {
                const selected = item.value === ratio;
                return (
                  <button
                    key={item.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-selected={selected ? "true" : "false"}
                    className="sf-commission-ratio-chip"
                    data-ratio={item.value}
                    onClick={() => setRatio(item.value)}
                  >
                    <span className="sf-commission-ratio-preview">
                      <span className="sf-commission-ratio-shape" style={{ width: item.w, height: item.h }} />
                    </span>
                    <span className="sf-commission-ratio-text">
                      <span className="sf-commission-ratio-value">{item.value}</span>
                      <span className="sf-commission-ratio-name">{item.label}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 4. Target chips */}
          <div className="sf-commission-target-row" role="group" aria-label="选择承接人">
            <span className="sf-commission-target-label">交给</span>
            {props.targets.map((target) => {
              const selected = target.id === activeTarget.id;
              return (
                <button
                  key={target.id}
                  type="button"
                  className="sf-commission-target-chip"
                  data-selected={selected ? "true" : "false"}
                  aria-pressed={selected}
                  onClick={() => handleTargetChange(target.id)}
                >
                  <span className="sf-commission-chip-avatar">
                    {target.avatarUrl ? (
                      <img
                        src={target.avatarUrl}
                        alt=""
                        className={isGoldenMaster(target.avatarUrl) ? "sf-scene-face-crop" : "sf-commission-avatar-img"}
                        style={isGoldenMaster(target.avatarUrl) ? undefined : { width: "100%", height: "100%", objectFit: "cover", objectPosition: "center 20%" }}
                      />
                    ) : (
                      <span>{target.name.slice(0, 1)}</span>
                    )}
                  </span>
                  <span>{target.name}</span>
                </button>
              );
            })}
          </div>

          {/* 5. Inline reference original-words quote */}
          <div className="sf-commission-ref">
            <button
              ref={refToggleRef}
              type="button"
              className="sf-commission-ref-toggle"
              aria-expanded={refOpen}
              onClick={() => {
                if (refOpen && typeof document !== "undefined" && document.activeElement === refInputRef.current) {
                  refToggleRef.current?.focus({ preventScroll: true });
                }
                setRefOpen((prev) => !prev);
              }}
            >
              {refOpen ? (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
                  <circle cx="7.2" cy="9" r="1.9" fill="currentColor" stroke="none" />
                  <path d="M7.2 10.8c0 1.8-.7 2.9-2 3.5" />
                  <circle cx="14.4" cy="9" r="1.9" fill="currentColor" stroke="none" />
                  <path d="M14.4 10.8c0 1.8-.7 2.9-2 3.5" />
                </svg>
              ) : (
                <SfPlusIcon size={16} strokeWidth={1.8} />
              )}
              <span>{refOpen ? "收起参考原话" : "附上一句参考原话"}</span>
            </button>
            <div className={`sf-commission-ref-collapse${refOpen ? " is-open" : ""}`}>
              <div className="sf-commission-ref-inner" aria-hidden={!refOpen}>
                <div className="sf-commission-ref-box">
                  <SfBookIcon size={16} strokeWidth={1.5} style={{ color: "var(--sf-accent)", flex: "none" }} />
                  <SfInput
                    ref={refInputRef}
                    className="sf-commission-ref-input"
                    value={refNote}
                    disabled={!refOpen}
                    tabIndex={refOpen ? 0 : -1}
                    placeholder="粘贴一句你之前说过的话，让我更懂你的意思"
                    aria-label="参考原话"
                    onChange={(event) => setRefNote(event.target.value)}
                    onKeyDown={(event) => {
                      if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                        event.preventDefault();
                        startSubmit();
                      }
                    }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </SfDialog>

      {flight && typeof document !== "undefined" && !reducedMotion
        ? createPortal(
            <div className="sf-commission-flight-layer" aria-hidden="true">
              <span
                className="sf-commission-spark is-main"
                onAnimationEnd={(event) => {
                  if (event.target !== event.currentTarget) return;
                  setFlight((cur) => (cur && cur.key === flight.key ? null : cur));
                }}
                style={{
                  left: flight.startX,
                  top: flight.startY,
                  "--sf-fly-dx": `${flight.dx}px`,
                  "--sf-fly-dy": `${flight.dy}px`,
                  "--sf-fly-arc": `${flight.arc}px`,
                } as CSSProperties}
              />
              {[40, 80, 120].map((delay, idx) => (
                <span
                  key={`${flight.key}-${delay}`}
                  className="sf-commission-spark is-sat"
                  style={{
                    left: flight.startX + (idx - 1) * 5,
                    top: flight.startY + (idx - 1) * 3,
                    "--sf-fly-dx": `${flight.dx + (idx - 1) * 14}px`,
                    "--sf-fly-dy": `${flight.dy + (idx - 1) * 8}px`,
                    "--sf-fly-arc": `${flight.arc}px`,
                    "--sf-fly-delay": `${delay}ms`,
                  } as CSSProperties}
                />
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
