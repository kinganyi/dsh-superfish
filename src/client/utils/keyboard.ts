/**
 * Shared IME-safe keyboard utilities (`src/client/utils/keyboard.ts`).
 * Guarantees 100% IME composition guard coverage on every Enter / shortcut handler.
 */

export interface KeyboardEventLike {
  readonly key: string;
  readonly keyCode?: number;
  readonly isComposing?: boolean;
  readonly shiftKey?: boolean;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly nativeEvent?: {
    readonly isComposing?: boolean;
    readonly keyCode?: number;
  };
  preventDefault(): void;
  stopPropagation(): void;
}

export function isImeComposing(
  e: Pick<KeyboardEventLike, "isComposing" | "keyCode" | "nativeEvent">,
): boolean {
  return Boolean(
    e.isComposing
    || e.nativeEvent?.isComposing
    || e.keyCode === 229
    || e.nativeEvent?.keyCode === 229,
  );
}

export interface CreateEnterHandlerOptions {
  /** When true, Shift+Enter inserts a newline instead of triggering `onEnter`. */
  readonly allowShiftNewline?: boolean;
  /** Optional predicate; `onEnter` runs only when this returns true. */
  readonly guard?: () => boolean;
  /** Defaults to true. */
  readonly preventDefault?: boolean;
}

export function createEnterHandler<E extends KeyboardEventLike>(
  onEnter: (e: E) => void,
  options?: CreateEnterHandlerOptions,
): (e: E) => void {
  return (e: E): void => {
    if (isImeComposing(e)) return;
    if (e.key !== "Enter") return;
    if (options?.allowShiftNewline && e.shiftKey) return;
    if (options?.guard && !options.guard()) return;
    if (options?.preventDefault !== false) {
      e.preventDefault();
    }
    onEnter(e);
  };
}
