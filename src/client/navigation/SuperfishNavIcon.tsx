/**
 * 外层左侧栏入口专用的线条鲸鱼图标（R-25 / IN-2026-12-28-045、IN-2026-12-28-046）。
 *
 * 几何常量预置在 superfishLineIconPath.ts：路径是线条轮廓，必须用 fill="currentColor"
 * 填充（不要改成 stroke，密集折线会糊）。颜色与透明度全部继承宿主官方侧栏按钮，
 * 亮暗色与常态/选中态自动跟随，因此不在此处写任何固定色值或 opacity。
 * 直接返回 <svg>、不包 <span>，与官方 PluginsPanelIcon / TaskManagerIcon 写法一致，
 * 避免 inline wrapper 成为行内基线导致图标相对文字上移。
 */
import type { ReactNode } from "react";
import {
  SUPERFISH_LINE_ICON_PATH,
  SUPERFISH_LINE_ICON_VIEWBOX,
} from "./superfishLineIconPath.ts";

export function SuperfishNavIcon(props: { readonly size?: number }): ReactNode {
  const size = props.size ?? 18;
  return (
    <svg
      width={size}
      height={size}
      viewBox={SUPERFISH_LINE_ICON_VIEWBOX}
      xmlns="http://www.w3.org/2000/svg"
      fill="none"
      aria-hidden="true"
      focusable="false"
      style={{ display: "block", flexShrink: 0 }}
    >
      <path d={SUPERFISH_LINE_ICON_PATH} fill="currentColor" />
    </svg>
  );
}
