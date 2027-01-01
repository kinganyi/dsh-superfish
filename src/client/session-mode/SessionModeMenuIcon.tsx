/**
 * Leading menu icon for the session context-menu "会话模式" action.
 *
 * Shipped inline on purpose: the client bundle must not import the host UI primitives package
 * (boundary gate), and the host menu renders this component through the keyed `contextMenu.icon`
 * slot. Geometry follows the host product icon grid: 16px viewBox and the official regular
 * weight (ICON_REGULAR_STROKE = 1 in DSH ui-primitives), currentColor, no fill.
 */
import type { ReactElement } from "react";

export interface SessionModeMenuIconProps {
  readonly size?: number;
  readonly className?: string;
  readonly icon?: unknown;
}

export function SessionModeMenuIcon(props: SessionModeMenuIconProps = {}): ReactElement {
  const size = typeof props.size === "number" && Number.isFinite(props.size) && props.size > 0 ? props.size : 16;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={props.className}
      data-icon="superfish.session-mode"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M2.25 4.5h1.95" />
      <circle cx="5.8" cy="4.5" r="1.6" />
      <path d="M7.4 4.5h6.35" />
      <path d="M2.25 8h6.65" />
      <circle cx="10.5" cy="8" r="1.6" />
      <path d="M12.1 8h1.65" />
      <path d="M2.25 11.5h1.6" />
      <circle cx="5.5" cy="11.5" r="1.6" />
      <path d="M7.1 11.5h6.65" />
    </svg>
  );
}
