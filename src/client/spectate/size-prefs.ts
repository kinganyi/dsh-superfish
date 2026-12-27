/**
 * 「旁观」黑框的用户自定义尺寸偏好（localStorage）。
 *
 * 纯函数模块：读写都在 try/catch 内完成，任何坏数据 / 存储不可用都按「没有偏好」处理，
 * 绝不打断拖拽或渲染。缺省（无偏好）时视图层保持原样：400 宽 + min(360px, 44vh) 自适应矮窗。
 */

export const SPECTATE_USER_SIZE_STORAGE_KEY = 'superfish.spectate.user-size.v1';
export const SPECTATE_MIN_WIDTH = 280;
export const SPECTATE_MIN_HEIGHT = 160;
export const SPECTATE_MAX_WIDTH_CAP = 1100;
export const SPECTATE_MAX_HEIGHT_CAP = 1000;

export interface SpectateUserSize {
  readonly width: number;
  readonly height: number;
}

const FALLBACK_VIEWPORT_WIDTH = 1280;
const FALLBACK_VIEWPORT_HEIGHT = 800;

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function resolveViewportValue(explicit: number | undefined, windowValue: unknown, fallback: number): number {
  if (explicit !== undefined) return isPositiveFinite(explicit) ? explicit : fallback;
  if (isPositiveFinite(windowValue)) return windowValue;
  return fallback;
}

/**
 * 把任意宽高夹进安全范围：[280, min(1100, 视口宽 - 24)] × [160, min(1000, 视口高 - 32)]。
 * 视口缺省取 window.innerWidth / innerHeight；非浏览器或非法值回退 1280 / 800。返回整数。
 */
export function clampSpectateSize(
  width: number,
  height: number,
  viewportWidth?: number,
  viewportHeight?: number,
): SpectateUserSize {
  const host = typeof window !== 'undefined' ? window : undefined;
  const usableWidth = resolveViewportValue(viewportWidth, host?.innerWidth, FALLBACK_VIEWPORT_WIDTH);
  const usableHeight = resolveViewportValue(viewportHeight, host?.innerHeight, FALLBACK_VIEWPORT_HEIGHT);
  const maxWidth = Math.max(SPECTATE_MIN_WIDTH, Math.min(SPECTATE_MAX_WIDTH_CAP, usableWidth - 24));
  const maxHeight = Math.max(SPECTATE_MIN_HEIGHT, Math.min(SPECTATE_MAX_HEIGHT_CAP, usableHeight - 32));
  const safeWidth = typeof width === 'number' && !Number.isNaN(width) ? width : SPECTATE_MIN_WIDTH;
  const safeHeight = typeof height === 'number' && !Number.isNaN(height) ? height : SPECTATE_MIN_HEIGHT;
  return {
    width: Math.round(Math.min(Math.max(safeWidth, SPECTATE_MIN_WIDTH), maxWidth)),
    height: Math.round(Math.min(Math.max(safeHeight, SPECTATE_MIN_HEIGHT), maxHeight)),
  };
}

/** 读已保存的用户尺寸：坏 JSON / 非对象 / 非正数字段 / storage 抛错一律返回 null，绝不抛异常。 */
export function readSpectateUserSize(storage?: Pick<Storage, 'getItem'> | null): SpectateUserSize | null {
  let target: Pick<Storage, 'getItem'> | null;
  if (storage === undefined) {
    if (typeof window === 'undefined') return null;
    try {
      target = window.localStorage;
    } catch {
      return null;
    }
  } else {
    target = storage;
  }
  if (!target) return null;
  try {
    const raw = target.getItem(SPECTATE_USER_SIZE_STORAGE_KEY);
    if (typeof raw !== 'string' || raw.length === 0) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as { width?: unknown; height?: unknown };
    if (!isPositiveFinite(record.width) || !isPositiveFinite(record.height)) return null;
    return clampSpectateSize(record.width, record.height);
  } catch {
    return null;
  }
}

/** 夹紧后写 JSON 字符串；quota / 隐私模式异常全部吞掉（不打断拖拽）。 */
export function writeSpectateUserSize(size: SpectateUserSize, storage?: Pick<Storage, 'setItem'> | null): void {
  try {
    const target = storage === undefined ? (typeof window === 'undefined' ? null : window.localStorage) : storage;
    if (!target) return;
    const clamped = clampSpectateSize(size.width, size.height);
    target.setItem(SPECTATE_USER_SIZE_STORAGE_KEY, JSON.stringify({ width: clamped.width, height: clamped.height }));
  } catch {
    // quota exceeded / privacy mode: the in-memory shared size still applies this session.
  }
}

/** 移除该键（双击热区恢复默认）；try/catch 保护。 */
export function clearSpectateUserSize(storage?: Pick<Storage, 'removeItem'> | null): void {
  try {
    const target = storage === undefined ? (typeof window === 'undefined' ? null : window.localStorage) : storage;
    if (!target) return;
    target.removeItem(SPECTATE_USER_SIZE_STORAGE_KEY);
  } catch {
    // storage unavailable: nothing to clear.
  }
}
