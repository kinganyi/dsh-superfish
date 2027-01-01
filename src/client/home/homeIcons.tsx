/**
 * 「超级肥鱼」主场专用内联 SVG 图标（统一 `display:block; flex:none`，随文字颜色走 `currentColor`）。
 * 所有图标均为装饰性 `aria-hidden`，按钮的可访问名称来自文字标签或 `aria-label`。
 */
import type { ReactElement } from "react";

export interface HomeIconProps {
  readonly size?: number;
}

function svgProps(size: number): {
  readonly width: number;
  readonly height: number;
  readonly viewBox: string;
  readonly fill: "none";
  readonly stroke: "currentColor";
  readonly strokeWidth: number;
  readonly strokeLinecap: "round";
  readonly strokeLinejoin: "round";
  readonly "aria-hidden": true;
  readonly focusable: "false";
  readonly style: { readonly display: "block"; readonly flex: "none" };
} {
  return {
    width: size,
    height: size,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
    focusable: "false",
    style: { display: "block", flex: "none" },
  };
}

export function HomeTabIcon({ size = 18 }: HomeIconProps): ReactElement {
  return (
    <svg {...svgProps(size)}>
      <path d="M3.5 11.5 12 4l8.5 7.5" />
      <path d="M5.5 10v10h13V10" />
      <path d="M9.8 20v-5.2h4.4V20" />
    </svg>
  );
}

export function GrowthTabIcon({ size = 18 }: HomeIconProps): ReactElement {
  return (
    <svg {...svgProps(size)}>
      <path d="M12 3.5c1.6 4.9 2.6 5.9 7.5 7.5-4.9 1.6-5.9 2.6-7.5 7.5-1.6-4.9-2.6-5.9-7.5-7.5 4.9-1.6 5.9-2.6 7.5-7.5Z" />
      <path d="M18.5 16.5c.5 1.5.8 1.8 2.3 2.3-1.5.5-1.8.8-2.3 2.3-.5-1.5-.8-1.8-2.3-2.3 1.5-.5 1.8-.8 2.3-2.3Z" />
    </svg>
  );
}

export function LearningTabIcon({ size = 18 }: HomeIconProps): ReactElement {
  return (
    <svg {...svgProps(size)}>
      <path d="M4 5.5c2.8-.8 5.4-.4 8 1.2 2.6-1.6 5.2-2 8-1.2v13c-2.8-.8-5.4-.4-8 1.2-2.6-1.6-5.2-2-8-1.2z" />
      <path d="M12 6.7v13" />
      <path d="M7 9.5c1.2-.2 2.2 0 3.2.4M7 13c1.2-.2 2.2 0 3.2.4M13.8 9.9c1-.4 2-.6 3.2-.4M13.8 13.4c1-.4 2-.6 3.2-.4" />
    </svg>
  );
}

export function GreetIcon({ size = 18 }: HomeIconProps): ReactElement {
  return (
    <svg {...svgProps(size)}>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M8.2 13.6c1 1.7 2.3 2.5 3.8 2.5s2.8-.8 3.8-2.5" />
      <path d="M8.6 9.4h.01M15.4 9.4h.01" />
    </svg>
  );
}

export function ListenIcon({ size = 18 }: HomeIconProps): ReactElement {
  return (
    <svg {...svgProps(size)}>
      <path d="M4 5.5h16a1.5 1.5 0 0 1 1.5 1.5v8.5a1.5 1.5 0 0 1-1.5 1.5h-8.2L7 20.5V17H4A1.5 1.5 0 0 1 2.5 15.5V7A1.5 1.5 0 0 1 4 5.5Z" />
      <path d="M7.5 10h.01M12 10h.01M16.5 10h.01" />
    </svg>
  );
}

export function SendIcon({ size = 18 }: HomeIconProps): ReactElement {
  return (
    <svg {...svgProps(size)}>
      <path d="M21 3.5 10.2 14.3" />
      <path d="M21 3.5l-6.6 17-4.2-6.2-6.2-4.2 17-6.6Z" />
    </svg>
  );
}

export function RefreshIcon({ size = 18 }: HomeIconProps): ReactElement {
  return (
    <svg {...svgProps(size)}>
      <path d="M20 11a8 8 0 0 0-14.6-4.2L4 8.5" />
      <path d="M4 4.5v4h4" />
      <path d="M4 13a8 8 0 0 0 14.6 4.2L20 15.5" />
      <path d="M20 19.5v-4h-4" />
    </svg>
  );
}

export function ChevronRightIcon({ size = 18 }: HomeIconProps): ReactElement {
  return (
    <svg {...svgProps(size)}>
      <path d="M9.5 6 15.5 12l-6 6" />
    </svg>
  );
}

export function ArrowDownIcon({ size = 18 }: HomeIconProps): ReactElement {
  return (
    <svg {...svgProps(size)}>
      <path d="M12 4.5v15" />
      <path d="M6.5 14 12 19.5 17.5 14" />
    </svg>
  );
}

export function CheckCircleIcon({ size = 18 }: HomeIconProps): ReactElement {
  return (
    <svg {...svgProps(size)}>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M8 12.4 10.8 15.2 16.2 9.4" />
    </svg>
  );
}
