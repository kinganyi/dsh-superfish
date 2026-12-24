/**
 * 样板 1 纯逻辑工具：时间码格式化/解析、批注当前帧命中判定、归一化选框计算、URL 安全白名单。
 * 不依赖 DOM 或网络，便于独立验证。
 */
import type { Annotation, RegionBox } from "../delivery/types.ts";

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** `12.5` -> `'00:12.5'`，`24` -> `'00:24.0'`，`75.25` -> `'01:15.3'`（四舍五入到 0.1 秒并进位安全）。 */
export function formatTimecode(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const tenthsTotal = Math.round(safe * 10);
  const minutes = Math.floor(tenthsTotal / 600);
  const remTenths = tenthsTotal - minutes * 600;
  const wholeSec = Math.floor(remTenths / 10);
  const tenth = remTenths % 10;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(wholeSec).padStart(2, "0");
  return `${mm}:${ss}.${tenth}`;
}

/** 支持 `'12.5'`、`'00:12.5'`、`'1:02.5'`，非法输入返回 `null`。 */
export function parseTimeInput(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) && n >= 0 ? n : null;
  }
  const m = /^(\d+):([0-5]?\d(?:\.\d+)?)$/.exec(text);
  if (!m) return null;
  const min = Number(m[1]);
  const sec = Number(m[2]);
  if (!Number.isFinite(min) || !Number.isFinite(sec)) return null;
  return min * 60 + sec;
}

/**
 * 当前播放秒是否落在批注覆盖区间：
 * - 有 `endSec`（框选/选段）：`startSec <= t <= endSec`；
 * - 仅 `startSec`（时间点）：`startSec - 0.25 <= t <= startSec + 1.0`；
 * - 整片/文本批注无时间锚：不随播放高亮（点击列表项仍可定位）。
 */
export function isAnnotationActiveAt(a: Annotation, currentSec: number): boolean {
  if (typeof a.startSec !== "number" || !Number.isFinite(a.startSec)) return false;
  if (typeof a.endSec === "number" && Number.isFinite(a.endSec)) {
    return currentSec >= a.startSec - 0.05 && currentSec <= a.endSec + 0.05;
  }
  return currentSec >= a.startSec - 0.25 && currentSec <= a.startSec + 1.0;
}

export function formatAnnotationTimeLabel(a: Annotation): string | null {
  if (typeof a.startSec !== "number" || !Number.isFinite(a.startSec)) return null;
  if (typeof a.endSec === "number" && Number.isFinite(a.endSec)) {
    return `${formatTimecode(a.startSec)}–${formatTimecode(a.endSec)}`;
  }
  return formatTimecode(a.startSec);
}

export function formatAnnotationAnchorLabel(a: Annotation): string {
  const timeLabel = formatAnnotationTimeLabel(a);
  if (timeLabel !== null) return timeLabel;
  if (a.sheet || a.cell) {
    return [a.sheet, a.cell].filter(Boolean).join(" · ");
  }
  if (a.region) return "画面选框";
  if (a.kind === "point") return "画面位置";
  return "整片意见";
}

/** 任意方向拖拽起止点转归一化 0..1 选框（相对图片元素 rect，已天然消除 scale 与 pan 影响）。 */
export function normalizeRegionFromPoints(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rect: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
): RegionBox | null {
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height) || rect.width <= 0 || rect.height <= 0) {
    return null;
  }
  const nx1 = clampNumber((x1 - rect.left) / rect.width, 0, 1);
  const ny1 = clampNumber((y1 - rect.top) / rect.height, 0, 1);
  const nx2 = clampNumber((x2 - rect.left) / rect.width, 0, 1);
  const ny2 = clampNumber((y2 - rect.top) / rect.height, 0, 1);
  const x = Math.min(nx1, nx2);
  const y = Math.min(ny1, ny2);
  const w = Math.max(nx1, nx2) - x;
  const h = Math.max(ny1, ny2) - y;
  if (w < 0.004 || h < 0.004) return null;
  return {
    x: Math.round(x * 10000) / 10000,
    y: Math.round(y * 10000) / 10000,
    w: Math.round(w * 10000) / 10000,
    h: Math.round(h * 10000) / 10000,
  };
}

/** 列序号 0 -> A, 1 -> B（Excel A1 记号）。 */
export function columnLetter(index: number): string {
  let n = Math.max(0, Math.floor(index)) + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * 图片 src 白名单：仅允许同源相对路径（`/` 开头但非 `//`、`./`、`../` 或无协议相对路径）、
 * `/superfish/api/`、`blob:`、常见位图 `data:image/*;base64,`。
 * 明确拒绝 `javascript:`、`vbscript:`、`data:text/html` 与协议相对外部地址。
 */
export function isSafeImageSrc(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const value = raw.trim();
  if (!value) return false;
  if (/^[\s]*javascript:/i.test(value) || /^[\s]*vbscript:/i.test(value)) return false;
  if (/^[\s]*data:/i.test(value)) {
    return /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(value);
  }
  if (/^[\s]*blob:/i.test(value)) {
    return /^blob:[a-zA-Z0-9.:/_-]+$/.test(value) && !/\s/.test(value);
  }
  if (value.startsWith("//")) return false;
  if (value.startsWith("/")) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  return /^[A-Za-z0-9_./%\-()]+$/.test(value);
}

/** 链接 href 白名单：允许 http(s)、mailto、锚点与相对路径；拒绝 javascript:/data: 等危险协议。 */
export function isSafeLinkHref(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const value = raw.trim();
  if (!value || value.startsWith("//")) return false;
  if (/^(?:javascript|vbscript|data)\s*:/i.test(value)) return false;
  if (value.startsWith("#") || value.startsWith("/")) return true;
  if (/^https?:\/\//i.test(value) || /^mailto:[^\s@]+@[^\s@]+$/i.test(value)) return true;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  return !value.startsWith("\\");
}

/** 从提及 chip 文本提取纯名字（如 `'@混音负责人'` -> `'混音负责人'`）。 */
export function mentionNameFromToken(token: string): string {
  return token.replace(/^@+/, "").trim();
}
