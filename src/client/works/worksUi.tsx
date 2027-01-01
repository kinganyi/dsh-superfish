/**
 * 作品页内部小控件：统一按钮（`.sfw-btn`）与图标尺寸常量。
 * 按钮容器 inline-flex 居中、gap 6、line-height 1.2；图标用内联 SVG 且 display:block。
 */
import type { CSSProperties, ReactElement, ReactNode } from 'react';

export const ICON_STYLE: CSSProperties = { display: 'block', flex: 'none' };

/** 直接展开到内联 SVG 图标组件上的统一尺寸/样式。 */
export const ICON_PROPS = { size: 16, style: ICON_STYLE } as const;

export type WorksButtonVariant = 'primary' | 'secondary' | 'soft' | 'ghost' | 'danger';

export interface WorksButtonProps {
  readonly variant?: WorksButtonVariant;
  readonly size?: 'md' | 'sm';
  readonly icon?: ReactNode;
  readonly loading?: boolean;
  readonly disabled?: boolean;
  readonly onClick?: () => void;
  readonly title?: string;
  readonly ariaLabel?: string;
  readonly testId?: string;
  readonly className?: string;
  readonly children?: ReactNode;
}

export function WorksButton(props: WorksButtonProps): ReactElement {
  const variant = props.variant ?? 'secondary';
  const size = props.size ?? 'md';
  const disabled = props.disabled === true || props.loading === true;
  const classes = ['sfw-btn', `sfw-btn-${variant}`, size === 'sm' ? 'sfw-btn-sm' : '', props.className ?? '']
    .filter(Boolean)
    .join(' ');
  return (
    <button
      type="button"
      className={classes}
      onClick={props.onClick}
      disabled={disabled}
      title={props.title}
      aria-label={props.ariaLabel}
      aria-busy={props.loading === true ? true : undefined}
      data-testid={props.testId}
      data-loading={props.loading === true ? 'true' : undefined}
      data-variant={variant}
    >
      {props.loading === true ? (
        <span className="sfw-spinner" aria-hidden="true" />
      ) : props.icon !== undefined && props.icon !== null ? (
        props.icon
      ) : null}
      {props.children !== undefined && props.children !== null ? (
        <span className="sfw-btn-label">{props.children}</span>
      ) : null}
    </button>
  );
}
