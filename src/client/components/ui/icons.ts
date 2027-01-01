/**
 * Original minimal linear SVG icons (`src/client/components/ui/icons.ts`).
 *
 * Every path below is hand-composed from basic geometry primitives (lines, polylines, circles,
 * rectangles and simple rounded arcs) for this project — no third-party icon path data and no
 * external image/font assets or base64 blobs. Rendered via `createElement` (`.ts` safe).
 */
import { createElement, type CSSProperties, type ReactElement, type ReactNode } from "react";

export interface SfIconProps {
  readonly size?: number;
  readonly className?: string;
  readonly strokeWidth?: number;
  readonly label?: string;
  readonly style?: CSSProperties;
}

export type IconChild =
  | { readonly kind: "path"; readonly d: string }
  | { readonly kind: "circle"; readonly cx: number; readonly cy: number; readonly r: number }
  | { readonly kind: "rect"; readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly rx?: number }
  | { readonly kind: "polyline"; readonly points: string }
  | { readonly kind: "line"; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number };

function renderChild(node: IconChild, index: number): ReactNode {
  switch (node.kind) {
    case "path":
      return createElement("path", { key: index, d: node.d });
    case "circle":
      return createElement("circle", { key: index, cx: node.cx, cy: node.cy, r: node.r });
    case "rect":
      return createElement("rect", { key: index, x: node.x, y: node.y, width: node.width, height: node.height, rx: node.rx });
    case "polyline":
      return createElement("polyline", { key: index, points: node.points });
    case "line":
      return createElement("line", { key: index, x1: node.x1, y1: node.y1, x2: node.x2, y2: node.y2 });
  }
}

function makeIcon(children: readonly IconChild[], defaultStrokeWidth = 1.8): (props?: SfIconProps) => ReactElement {
  const shapeNodes = children.map((node) => node);
  return function SfLineIcon(props: SfIconProps = {}): ReactElement {
    const size = props.size ?? 16;
    const label = props.label;
    return createElement(
      "svg",
      {
        viewBox: "0 0 24 24",
        width: size,
        height: size,
        fill: "none",
        stroke: "currentColor",
        strokeWidth: props.strokeWidth ?? defaultStrokeWidth,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        focusable: "false",
        "aria-hidden": label ? undefined : true,
        role: label ? "img" : undefined,
        "aria-label": label,
        className: props.className,
        style: props.style,
      },
      ...shapeNodes.map((node, idx) => renderChild(node, idx)),
    );
  };
}

const p = (d: string): IconChild => ({ kind: "path", d });
const poly = (points: string): IconChild => ({ kind: "polyline", points });
const line = (x1: number, y1: number, x2: number, y2: number): IconChild => ({ kind: "line", x1, y1, x2, y2 });
const circle = (cx: number, cy: number, r: number): IconChild => ({ kind: "circle", cx, cy, r });
const rect = (x: number, y: number, width: number, height: number, rx = 2): IconChild => ({
  kind: "rect",
  x,
  y,
  width,
  height,
  rx,
});

export const SfCloseIcon = makeIcon([line(6, 6, 18, 18), line(18, 6, 6, 18)]);
export const SfSearchIcon = makeIcon([circle(10.5, 10.5, 6), line(15.5, 15.5, 20, 20)]);
export const SfChevronDownIcon = makeIcon([poly("7 10 12 15 17 10")]);
export const SfChevronUpIcon = makeIcon([poly("7 14 12 9 17 14")]);
export const SfChevronLeftIcon = makeIcon([poly("14.5 6 8.5 12 14.5 18")]);
export const SfChevronRightIcon = makeIcon([poly("9.5 6 15.5 12 9.5 18")]);
export const SfArrowLeftIcon = makeIcon([line(19, 12, 5, 12), poly("10 7 5 12 10 17")]);
export const SfArrowRightIcon = makeIcon([line(5, 12, 19, 12), poly("14 7 19 12 14 17")]);
export const SfExternalLinkIcon = makeIcon([
  poly("14 4 20 4 20 10"),
  line(20, 4, 11, 13),
  p("M18 13.5V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4.5"),
]);
export const SfCheckIcon = makeIcon([poly("5 12.5 9.5 17 19 7")]);
export const SfAlertIcon = makeIcon([
  p("M12 3.8 21 19.5H3L12 3.8Z"),
  line(12, 9.5, 12, 14),
  line(12, 16.8, 12, 16.9),
]);
export const SfInfoIcon = makeIcon([circle(12, 12, 8.5), line(12, 11, 12, 16), line(12, 7.8, 12, 7.9)]);
export const SfPlusIcon = makeIcon([line(12, 5, 12, 19), line(5, 12, 19, 12)]);
export const SfMenuIcon = makeIcon([line(4, 7, 20, 7), line(4, 12, 20, 12), line(4, 17, 20, 17)]);
export const SfCopyIcon = makeIcon([rect(9, 9, 11, 11, 2), p("M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1")]);
export const SfClockIcon = makeIcon([circle(12, 12, 8.5), poly("12 7.5 12 12 15.5 14")]);
export const SfFileIcon = makeIcon([p("M6.5 3.5H14l4 4v13H6.5z"), poly("14 3.5 14 7.5 18 7.5")]);
export const SfFolderIcon = makeIcon([p("M3 8a1.5 1.5 0 0 1 1.5-1.5h4.2l2 2H19.5A1.5 1.5 0 0 1 21 10v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18z")]);
export const SfSettingsIcon = makeIcon([
  line(3.5, 7, 20.5, 7),
  circle(9, 7, 2),
  line(3.5, 12, 20.5, 12),
  circle(15, 12, 2),
  line(3.5, 17, 20.5, 17),
  circle(8, 17, 2),
]);
export const SfHomeIcon = makeIcon([poly("3.5 11.5 12 4 20.5 11.5"), p("M5.5 10v10h13V10")]);
export const SfLayersIcon = makeIcon([poly("12 3.5 20.5 8 12 12.5 3.5 8 12 3.5"), poly("3.5 12 12 16.5 20.5 12"), poly("3.5 16 12 20.5 20.5 16")]);
export const SfLinkIcon = makeIcon([
  p("M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"),
  p("M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"),
]);
export const SfRefreshIcon = makeIcon([
  p("M20 11a8 8 0 0 0-14.2-4.6L4 8.5"),
  poly("4 4.5 4 8.5 8 8.5"),
  p("M4 13a8 8 0 0 0 14.2 4.6L20 15.5"),
  poly("20 19.5 20 15.5 16 15.5"),
]);
export const SfLockIcon = makeIcon([rect(5, 10.5, 14, 10, 2), p("M8 10.5V7a4 4 0 0 1 8 0v3.5")]);
export const SfTrashIcon = makeIcon([
  line(4, 6.5, 20, 6.5),
  p("M9 6.5V4.5h6v2"),
  p("M6.5 6.5 7.5 19.5h9l1-13"),
  line(10, 10.5, 10, 15.5),
  line(14, 10.5, 14, 15.5),
]);
export const SfEditIcon = makeIcon([p("M14.5 4.5 19.5 9.5 8 21H3v-5z"), line(12.5, 6.5, 17.5, 11.5)]);

/* --- Additional linear icons: 24px grid, currentColor, 1.5px stroke, round caps/joins. --- */
const NEW_ICON_STROKE = 1.5;
/** Artwork / works. */
export const SfImageIcon = makeIcon([
  rect(3.5, 4.5, 17, 15, 2.5),
  circle(8.5, 9.5, 1.5),
  poly("4.5 16.5 9.5 12 13 15 16 12.5 20 16.5"),
], NEW_ICON_STROKE);
/** Memory / book. */
export const SfBookIcon = makeIcon([
  p("M12 6.5C10.2 5 7.8 4.5 4.5 5v13c3.3-.5 5.7 0 7.5 1.5 1.8-1.5 4.2-2 7.5-1.5V5c-3.3-.5-5.7 0-7.5 1.5z"),
  line(12, 6.5, 12, 19.5),
], NEW_ICON_STROKE);
/** Partners / people. */
export const SfUsersIcon = makeIcon([
  circle(9, 8.5, 3.2),
  p("M3.5 19.5c.4-3.4 2.6-5.5 5.5-5.5s5.1 2.1 5.5 5.5"),
  p("M15.5 5.8a3.2 3.2 0 0 1 0 5.4"),
  p("M16.8 14.4c2.1.6 3.5 2.4 3.8 5.1"),
], NEW_ICON_STROKE);
/** Live session / chat. */
export const SfChatIcon = makeIcon([
  p("M20 6.5A2.5 2.5 0 0 0 17.5 4H7A2.5 2.5 0 0 0 4.5 6.5v8A2.5 2.5 0 0 0 7 17h.5v3.5L12 17h5.5a2.5 2.5 0 0 0 2.5-2.5z"),
  line(8.5, 10.5, 15.5, 10.5),
  line(8.5, 13.5, 13, 13.5),
], NEW_ICON_STROKE);
export const SfPlayIcon = makeIcon([
  p("M8.5 5.8v12.4a.8.8 0 0 0 1.2.7l9.5-6.2a.8.8 0 0 0 0-1.4L9.7 5.1a.8.8 0 0 0-1.2.7z"),
], NEW_ICON_STROKE);
export const SfSparkleIcon = makeIcon([
  p("M11 3.5c.6 4.2 2.2 5.8 6.4 6.4-4.2.6-5.8 2.2-6.4 6.4-.6-4.2-2.2-5.8-6.4-6.4 4.2-.6 5.8-2.2 6.4-6.4z"),
  p("M18.3 14.2c.3 1.7.9 2.3 2.6 2.6-1.7.3-2.3.9-2.6 2.6-.3-1.7-.9-2.3-2.6-2.6 1.7-.3 2.3-.9 2.6-2.6z"),
], NEW_ICON_STROKE);
export const SfSendIcon = makeIcon([
  p("M20.5 3.5 3.8 10.2l6.5 3.1 3.1 6.5z"),
  p("M20.5 3.5 10.3 13.3"),
], NEW_ICON_STROKE);
export const SfMoreIcon = makeIcon([
  circle(5.5, 12, 1.2),
  circle(12, 12, 1.2),
  circle(18.5, 12, 1.2),
], NEW_ICON_STROKE);
export const SfFilterIcon = makeIcon([
  p("M4 5.5h16l-6.2 7.4v5.6l-3.6-1.8v-3.8z"),
], NEW_ICON_STROKE);
export const SfRotateIcon = makeIcon([
  p("M20 11.5a8 8 0 1 1-2.6-5.9"),
  poly("15.5 4.5 20 4.5 20 9"),
], NEW_ICON_STROKE);

export const SF_ICONS = Object.freeze({
  close: SfCloseIcon,
  search: SfSearchIcon,
  chevronDown: SfChevronDownIcon,
  chevronUp: SfChevronUpIcon,
  chevronLeft: SfChevronLeftIcon,
  chevronRight: SfChevronRightIcon,
  arrowLeft: SfArrowLeftIcon,
  arrowRight: SfArrowRightIcon,
  externalLink: SfExternalLinkIcon,
  check: SfCheckIcon,
  alert: SfAlertIcon,
  info: SfInfoIcon,
  plus: SfPlusIcon,
  menu: SfMenuIcon,
  copy: SfCopyIcon,
  clock: SfClockIcon,
  file: SfFileIcon,
  folder: SfFolderIcon,
  settings: SfSettingsIcon,
  home: SfHomeIcon,
  layers: SfLayersIcon,
  link: SfLinkIcon,
  refresh: SfRefreshIcon,
  lock: SfLockIcon,
  trash: SfTrashIcon,
  edit: SfEditIcon,
  image: SfImageIcon,
  book: SfBookIcon,
  users: SfUsersIcon,
  chat: SfChatIcon,
  play: SfPlayIcon,
  sparkle: SfSparkleIcon,
  send: SfSendIcon,
  more: SfMoreIcon,
  filter: SfFilterIcon,
  rotate: SfRotateIcon,
});

export type SfIconName = keyof typeof SF_ICONS;

export function SfIcon(props: SfIconProps & { readonly name: SfIconName }): ReactElement {
  const Icon = (SF_ICONS[props.name] ?? SfInfoIcon) as (p: SfIconProps) => ReactElement;
  return createElement(Icon, {
    size: props.size,
    className: props.className,
    strokeWidth: props.strokeWidth,
    label: props.label,
    style: props.style,
  });
}

// Short aliases for callers preferring concise icon names.
export const CloseIcon = SfCloseIcon;
export const SearchIcon = SfSearchIcon;
export const ChevronDownIcon = SfChevronDownIcon;
export const ChevronUpIcon = SfChevronUpIcon;
export const ChevronLeftIcon = SfChevronLeftIcon;
export const ChevronRightIcon = SfChevronRightIcon;
export const ExternalLinkIcon = SfExternalLinkIcon;
export const CheckIcon = SfCheckIcon;
export const ImageIcon = SfImageIcon;
export const BookIcon = SfBookIcon;
export const UsersIcon = SfUsersIcon;
export const ChatIcon = SfChatIcon;
export const PlayIcon = SfPlayIcon;
export const SparkleIcon = SfSparkleIcon;
export const SendIcon = SfSendIcon;
export const MoreIcon = SfMoreIcon;
export const FilterIcon = SfFilterIcon;
export const RotateIcon = SfRotateIcon;
