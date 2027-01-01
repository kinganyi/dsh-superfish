/**
 * `<SfButton>` the single button primitive (`src/client/components/ui/SfButton.tsx`).
 *
 * - One button system for the whole shell. Only ONE `variant="primary"` solid
 *   call-to-action is allowed per form/dialog; everything else uses
 *   `secondary` (default), `ghost` or `danger`.
 * - `type` defaults to `"button"` so it never submits a form accidentally.
 * - `loading` shows a small CSS spinner (a static ring under reduced motion),
 *   disables interaction and sets `aria-busy`.
 * - `success` renders an inline SVG check (`.sf-check-pop`) whose
 *   `stroke-dashoffset` draws it once, with a small badge pop (<= 1.12).
 * - Carries `.sf-press` for the shared 80ms press / 185ms release feedback.
 */
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";

export type SfButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type SfButtonSize = "md" | "sm";

export interface SfButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
  readonly variant?: SfButtonVariant;
  readonly size?: SfButtonSize;
  readonly loading?: boolean;
  readonly success?: boolean;
  readonly icon?: ReactNode;
  readonly type?: "button" | "submit";
}

function SfButtonCheck(): ReactNode {
  return (
    <svg
      className="sf-check-pop"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5 12.5 9.5 17 19 7" pathLength={24} />
    </svg>
  );
}

export const SfButton = forwardRef<HTMLButtonElement, SfButtonProps>(function SfButton(
  {
    variant = "secondary",
    size = "md",
    loading = false,
    success = false,
    icon,
    type = "button",
    className,
    disabled,
    children,
    ...rest
  },
  ref,
) {
  const mergedClassName = [
    "sf-ui-btn",
    "sf-press",
    `sf-ui-btn-${variant}`,
    `sf-ui-btn-${size}`,
    loading ? "is-loading" : "",
    success ? "is-success" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");
  const isDisabled = disabled === true || loading;

  return (
    <button
      {...rest}
      ref={ref}
      type={type}
      className={mergedClassName}
      disabled={isDisabled}
      aria-busy={loading ? true : undefined}
      data-variant={variant}
      data-loading={loading ? "true" : undefined}
      data-success={success ? "true" : undefined}
    >
      {loading ? (
        <span className="sf-ui-spinner" aria-hidden="true" />
      ) : success ? (
        <span className="sf-ui-btn-icon"><SfButtonCheck /></span>
      ) : icon ? (
        <span className="sf-ui-btn-icon" aria-hidden="true">{icon}</span>
      ) : null}
      {children !== undefined && children !== null ? (
        <span className="sf-ui-btn-label">{children}</span>
      ) : null}
    </button>
  );
});

SfButton.displayName = "SfButton";
