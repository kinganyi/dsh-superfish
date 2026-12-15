import { useSyncExternalStore } from "react";

// The BOT API has no avatar field. Keep thumbnails out of persona documents,
// server requests and the shared DTO cache. A null preference follows the role.
export type AvatarChoice = number | string | null;
export const SUIT_NAMES = ["潮汐", "暖橘", "星紫", "深蓝", "海藻", "珊瑚", "冰川", "琥珀", "丁香"] as const;
const avatarKey = (botId: string) => `dsh-superfish:avatar:v1:${botId}`;
const updated = "dsh-superfish:avatar-changed";

export function readAvatar(botId: string): AvatarChoice {
  try {
    const raw = localStorage.getItem(avatarKey(botId));
    if (!raw) return null;
    if (/^\d$/.test(raw) && Number(raw) < SUIT_NAMES.length) return Number(raw);
    if (raw.length <= 240_000 && /^data:image\/(webp|png);base64,[A-Za-z0-9+/]+=*$/.test(raw)) return raw;
  } catch {
    // Some embedded WebViews block local storage. Always keep the roster usable.
  }
  return null;
}

export function saveAvatar(botId: string, value: AvatarChoice): string | null {
  try {
    if (value === null) localStorage.removeItem(avatarKey(botId));
    else localStorage.setItem(avatarKey(botId), String(value));
  } catch {
    return "头像未保存，请检查本地存储权限和剩余空间。";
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
