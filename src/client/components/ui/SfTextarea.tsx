/**
 * `<SfTextarea>` auto-growing textarea (`src/client/components/ui/SfTextarea.tsx`).
 *
 * - Uses the isolated `.sf-ui-textarea` class only (never the legacy
 *   textarea class, whose `field-sizing: content` would fight the JS sizing).
 * - Height is computed from `scrollHeight` in `useLayoutEffect` on value /
 *   rows / maxAutoHeight changes and on width changes (`ResizeObserver` when
 *   available, otherwise a `window` resize listener); capped at
 *   `maxAutoHeight` (default 160px), beyond which the element scrolls.
 * - `rows` defaults to 2 when neither `rows` nor `minRows` is given.
 * - SSR-safe: effects only run in a browser; no `window` access at import time.
 */
import {
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  type ChangeEvent,
  type TextareaHTMLAttributes,
} from "react";
import { SfFieldContext } from "./SfField.tsx";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export interface SfTextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  /** Maximum auto-grown height in px before the textarea starts scrolling. */
  readonly maxAutoHeight?: number;
  /** Fallback row count when `rows` is omitted (default 2). */
  readonly minRows?: number;
}

export const SfTextarea = forwardRef<HTMLTextAreaElement, SfTextareaProps>(function SfTextarea(
  {
    className,
    id,
    rows,
    style,
    value,
    defaultValue,
    onChange,
    maxAutoHeight = 160,
    minRows,
    "aria-describedby": ariaDescribedBy,
    "aria-invalid": ariaInvalid,
    "aria-required": ariaRequired,
    ...rest
  },
  ref,
) {
  const field = useContext(SfFieldContext);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const frameRef = useRef<number | null>(null);
  const rowCount = rows ?? minRows ?? 2;
  const limit = Number.isFinite(maxAutoHeight) && maxAutoHeight > 0 ? maxAutoHeight : 160;

  const setRefs = useCallback((node: HTMLTextAreaElement | null): void => {
    textareaRef.current = node;
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [ref]);

  const grow = useCallback((): void => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    const next = Math.min(el.scrollHeight, limit);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > limit ? "auto" : "hidden";
  }, [limit]);

  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined") return;
    const el = textareaRef.current;
    if (!el) return;
    grow();

    let frame: number | null = null;
    const win = el.ownerDocument?.defaultView ?? window;
    const run = (): void => {
      frame = null;
      frameRef.current = null;
      grow();
    };
    const schedule = (): void => {
      if (typeof win.requestAnimationFrame === "function") {
        if (frame !== null && typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(frame);
        frame = win.requestAnimationFrame(run);
        frameRef.current = frame;
      } else {
        run();
      }
    };

    let observer: ResizeObserver | null = null;
    let lastWidth = -1;
    try {
      lastWidth = el.getBoundingClientRect().width;
    } catch {
      lastWidth = -1;
    }
    const ResizeObserverCtor: typeof ResizeObserver | undefined =
      typeof ResizeObserver !== "undefined"
        ? ResizeObserver
        : typeof win.ResizeObserver === "function"
          ? win.ResizeObserver
          : undefined;
    if (typeof ResizeObserverCtor === "function") {
      observer = new ResizeObserverCtor((entries) => {
        const width = entries[0]?.contentRect?.width ?? lastWidth;
        if (width !== lastWidth) {
          lastWidth = width;
          schedule();
        }
      });
      observer.observe(el);
    } else {
      win.addEventListener("resize", schedule);
    }

    let cancelled = false;
    const fonts = el.ownerDocument?.fonts;
    if (fonts && typeof fonts.ready?.then === "function") {
      fonts.ready.then(() => {
        if (!cancelled) grow();
      }).catch(() => {
        // font loading is best-effort only
      });
    }

    return () => {
      cancelled = true;
      observer?.disconnect();
      win.removeEventListener("resize", schedule);
      const pending = frame ?? frameRef.current;
      if (pending !== null && typeof win.cancelAnimationFrame === "function") win.cancelAnimationFrame(pending);
      frameRef.current = null;
    };
  }, [grow, value, rowCount, defaultValue]);

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>): void => {
    onChange?.(event);
    grow();
  };

  const resolvedId = id ?? field?.controlId;
  const describedBy = [ariaDescribedBy, field?.describedById]
    .filter((entry): entry is string => typeof entry === "string" && entry !== "")
    .join(" ") || undefined;
  const invalid = ariaInvalid ?? (field?.hasError ? true : undefined);
  const required = ariaRequired ?? (field?.required ? true : undefined);
  // Never attach the legacy textarea class: only the isolated `.sf-ui-textarea`.
  const mergedClassName = ["sf-ui-textarea", className].filter(Boolean).join(" ");

  return (
    <textarea
      {...rest}
      ref={setRefs}
      id={resolvedId}
      rows={rowCount}
      className={mergedClassName}
      style={style}
      value={value}
      defaultValue={defaultValue}
      onChange={handleChange}
      aria-describedby={describedBy}
      aria-invalid={invalid}
      aria-required={required}
    />
  );
});

SfTextarea.displayName = "SfTextarea";
