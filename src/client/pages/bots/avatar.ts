import { useSyncExternalStore } from "react";

// The BOT API has no avatar field. Keep thumbnails out of persona documents,
// server requests and the shared DTO cache. A null preference follows the role.
export type AvatarChoice = number | string | null;
export const SUIT_NAMES = ["蓝绿", "暖橘", "星紫", "深蓝", "草绿", "珊瑚", "冰蓝", "琥珀", "丁香", "鲸船长", "六角螈", "海獭", "海豹", "章鱼", "海鹦"] as const;
export interface RobotAvatarStyle {
  readonly index: number;
  readonly fin: number;
  readonly eyes: number;
}
/** Encode an explicitly chosen robot look so it survives reload without touching server records. */
export function robotAvatarValue(index: number, fin: number, eyes: number): string {
  return `suit:${index}:${fin}:${eyes}`;
}
export function parseRobotAvatar(value: string): RobotAvatarStyle | null {
  const match = /^suit:([0-8]):([0-4]):([0-3])$/.exec(value);
  if (!match) return null;
  return { index: Number(match[1]), fin: Number(match[2]), eyes: Number(match[3]) };
}
/** 18 built-in robot looks: two antenna/eye styles for each of the nine suit colours. */
export const ROBOT_AVATAR_STYLES: readonly RobotAvatarStyle[] = Array.from({ length: 18 }, (_, order) => {
  const index = Math.floor(order / 2);
  const variant = order % 2;
  return { index, fin: 1 + ((index + variant * 2) % 4), eyes: (index + variant * 2) % 4 };
});
const avatarKey = (botId: string) => `dsh-superfish:avatar:v1:${botId}`;
const updated = "dsh-superfish:avatar-changed";

function parseStoredAvatar(raw: string): AvatarChoice | null {
  if (/^(?:\d|1\d)$/.test(raw) && Number(raw) < SUIT_NAMES.length) return Number(raw);
  if (parseRobotAvatar(raw)) return raw;
  if (raw.length <= 240_000 && /^data:image\/(webp|png);base64,[A-Za-z0-9+/]+=*$/.test(raw)) return raw;
  return null;
}

/** Single whitelist shared by read and write paths (null clears; number 0..14; suit:...; small webp/png data URI). */
export function isValidAvatarValue(value: AvatarChoice): boolean {
  if (value === null) return true;
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 && value < SUIT_NAMES.length && parseStoredAvatar(String(value)) !== null;
  }
  if (typeof value === "string") return parseStoredAvatar(value) !== null;
  return false;
}

export function readAvatar(botId: string): AvatarChoice {
  try {
    const raw = localStorage.getItem(avatarKey(botId));
    if (!raw) return null;
    const parsed = parseStoredAvatar(raw);
    if (parsed !== null) return parsed;
  } catch {
    // Some embedded WebViews block local storage. Always keep the roster usable.
  }
  return null;
}

export function saveAvatar(botId: string, value: AvatarChoice): string | null {
  if (!isValidAvatarValue(value)) return "头像格式或大小不符合保存要求，请重新选择。";
  try {
    if (value === null) localStorage.removeItem(avatarKey(botId));
    else localStorage.setItem(avatarKey(botId), String(value));
  } catch {
    return "头像保存失败，请检查浏览器存储空间。";
  }
  // The native storage event only reaches other documents.
  window.dispatchEvent(new Event(updated));
  return null;
}

function subscribe(refresh: () => void) {
  window.addEventListener(updated, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(updated, refresh);
    window.removeEventListener("storage", refresh);
  };
}

export function useAvatar(botId: string): AvatarChoice {
  return useSyncExternalStore(subscribe, () => readAvatar(botId), () => null);
}
