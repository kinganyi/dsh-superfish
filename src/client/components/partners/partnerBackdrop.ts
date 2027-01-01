/**
 * Partner backdrop preference (local-only, per real botId).
 *
 * Priority: 1) user custom (preset file or uploaded image stored in this
 * browser), 2) deterministic one-artwork-per-role default, 3) a light
 * watercolor paper wash. No server API exists for backdrops.
 */
import { useEffect, useState } from "react";
import { assetUrl } from "./model.ts";

export type PartnerBackdropChoice =
  | { readonly kind: "preset"; readonly file: string }
  | { readonly kind: "custom"; readonly dataUrl: string };

export interface BackdropPreset {
  readonly file: string;
  readonly label: string;
}

/** Bright watercolor pool: the 10 pure-watercolor artworks, each with a plain visual name. */
export const PARTNER_BACKDROP_PRESETS: readonly BackdropPreset[] = [
  { file: "r2-artwork-whale-v1.webp", label: "晨雾蓝鲸" },
  { file: "r2-artwork-whale-v2.webp", label: "晨光蓝鲸近景" },
  { file: "r2-studio-seaside-bg.webp", label: "临海书桌" },
  { file: "r2-still-life-artbook.webp", label: "书页静物" },
  { file: "c4-watercolor-arched-bridge.webp", label: "晨雾石桥" },
  { file: "c4-watercolor-workshop.webp", label: "木作工坊" },
  { file: "c4-watercolor-field-notes.webp", label: "笔记麦穗" },
  { file: "c4-watercolor-lighthouse.webp", label: "海港灯塔" },
  { file: "c4-watercolor-sailboat.webp", label: "浅滩白帆" },
  { file: "c4-watercolor-window-tea.webp", label: "窗台清茶" },
];

/** The flagship (roleKey null, is_flagship=1) owns the second whale composition. */
export const FLAGSHIP_BACKDROP_FILE = "r2-artwork-whale-v2.webp";

/**
 * Deterministic mapping for the 10 real active partners: 9 real roleKey values
 * from the formal control DB + the flagship (roleKey null, handled separately).
 * All 10 assigned files are unique pure watercolors (no portraits, no CG).
 */
export const ROLE_BACKDROP_FILE: Readonly<Record<string, string>> = {
  "product-manager": "r2-artwork-whale-v1.webp",
  designer: "r2-studio-seaside-bg.webp",
  architect: "c4-watercolor-arched-bridge.webp",
  engineer: "c4-watercolor-workshop.webp",
  qa: "c4-watercolor-field-notes.webp",
  reviewer: "r2-still-life-artbook.webp",
  security: "c4-watercolor-lighthouse.webp",
  release: "c4-watercolor-sailboat.webp",
  retro: "c4-watercolor-window-tea.webp",
};

const PRESET_FILES = new Set(PARTNER_BACKDROP_PRESETS.map((item) => item.file));
const BACKDROP_KEY = (botId: string): string => `dsh-superfish:partner-bg:v1:${botId}`;
const CHANGE_EVENT = "sf-partner-bg-change";
const DATA_URL_PATTERN = /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+=*$/;
export const MAX_BACKDROP_DATA_URL = 360_000;
export const MAX_BACKDROP_PIXEL_WIDTH = 960;
export const MAX_BACKDROP_PIXEL_HEIGHT = 400;

export function isValidBackdropChoice(value: unknown): value is PartnerBackdropChoice {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.kind === "preset") return typeof record.file === "string" && PRESET_FILES.has(record.file);
  if (record.kind === "custom") {
    return (
      typeof record.dataUrl === "string" &&
      record.dataUrl.length <= MAX_BACKDROP_DATA_URL &&
      DATA_URL_PATTERN.test(record.dataUrl)
    );
  }
  return false;
}

export function readPartnerBackdrop(botId: string): PartnerBackdropChoice | null {
  try {
    const raw = localStorage.getItem(BACKDROP_KEY(botId));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValidBackdropChoice(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Returns null on success, a user-facing error string on failure. */
export function savePartnerBackdrop(botId: string, value: PartnerBackdropChoice | null): string | null {
  try {
    if (value === null) {
      localStorage.removeItem(BACKDROP_KEY(botId));
    } else {
      if (!isValidBackdropChoice(value)) return "背景格式或大小不符合保存要求，请重新选择。";
      localStorage.setItem(BACKDROP_KEY(botId), JSON.stringify(value));
    }
  } catch {
    return "本机存储空间已满，未能保存这张背景图（原有背景保持不变）。";
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { botId } }));
  }
  return null;
}

export function usePartnerBackdrop(botId: string): PartnerBackdropChoice | null {
  const [value, setValue] = useState<PartnerBackdropChoice | null>(() => readPartnerBackdrop(botId));
  useEffect(() => {
    const refresh = (): void => setValue(readPartnerBackdrop(botId));
    refresh();
    window.addEventListener(CHANGE_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(CHANGE_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [botId]);
  return value;
}

/** Priority-2 default artwork for a real role (null when unassigned/custom). */
export function defaultBackdropFileFor(partner: {
  readonly roleKey?: string | null;
  readonly isFlagship?: boolean;
}): string | null {
  if (partner.isFlagship === true) return FLAGSHIP_BACKDROP_FILE;
  if (partner.roleKey && ROLE_BACKDROP_FILE[partner.roleKey]) return ROLE_BACKDROP_FILE[partner.roleKey];
  return null;
}

/** Stable tone index (0..9) for the light watercolor paper wash fallback. */
export function backdropWashIndex(key: string): number {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return hash % 10;
}

export interface ResolvedBackdrop {
  readonly layer: "custom" | "preset" | "default" | "wash";
  readonly src: string | null;
  readonly washIndex: number;
  readonly file: string | null;
}

export function resolvePartnerBackdrop(partner: {
  readonly botId: string;
  readonly roleKey?: string | null;
  readonly isFlagship?: boolean;
}, choice: PartnerBackdropChoice | null): ResolvedBackdrop {
  // The fallback palette (also used when an image fails to load) follows the
  // real botId, never a user-supplied roleKey, so each custom partner keeps a
  // stable light paper-wash tone across sessions and devices.
  const washIndex = backdropWashIndex(partner.botId);
  if (choice?.kind === "custom") {
    return { layer: "custom", src: choice.dataUrl, washIndex, file: null };
  }
  if (choice?.kind === "preset") {
    return { layer: "preset", src: assetUrl(choice.file), washIndex, file: choice.file };
  }
  const file = defaultBackdropFileFor(partner);
  if (file) return { layer: "default", src: assetUrl(file), washIndex, file };
  return { layer: "wash", src: null, washIndex, file: null };
}

export type BackdropUploadResult =
  | { readonly ok: true; readonly dataUrl: string }
  | { readonly ok: false; readonly error: string };

function loadImageElement(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("decode_failed"));
    img.src = dataUrl;
  });
}

/**
 * Decode a local PNG/JPG/WebP upload, scale it to <= 960x400 on a canvas and
 * compress to WebP (quality 0.76, retry 0.62 once when > ~350k chars).
 */
export async function prepareBackdropUpload(file: File): Promise<BackdropUploadResult> {
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
    return { ok: false, error: "请选择 PNG、JPG 或 WebP 图片" };
  }
  try {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(new Error("read_failed"));
      reader.readAsDataURL(file);
    });
    if (!dataUrl) return { ok: false, error: "请选择 PNG、JPG 或 WebP 图片" };
    const img = await loadImageElement(dataUrl);
    const naturalWidth = img.naturalWidth || img.width;
    const naturalHeight = img.naturalHeight || img.height;
    if (!naturalWidth || !naturalHeight) return { ok: false, error: "请选择 PNG、JPG 或 WebP 图片" };
    const scale = Math.min(1, MAX_BACKDROP_PIXEL_WIDTH / naturalWidth, MAX_BACKDROP_PIXEL_HEIGHT / naturalHeight);
    const width = Math.max(1, Math.round(naturalWidth * scale));
    const height = Math.max(1, Math.round(naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { ok: false, error: "当前浏览器无法处理图片，请换一张或稍后再试" };
    ctx.drawImage(img, 0, 0, width, height);
    let output = canvas.toDataURL("image/webp", 0.76);
    if (!output || !DATA_URL_PATTERN.test(output)) {
      return { ok: false, error: "请选择 PNG、JPG 或 WebP 图片" };
    }
    if (output.length > 350_000) output = canvas.toDataURL("image/webp", 0.62);
    if (output.length > 350_000 || output.length > MAX_BACKDROP_DATA_URL) {
      return { ok: false, error: "图片太大，请换一张或先裁剪后再传" };
    }
    return { ok: true, dataUrl: output };
  } catch {
    return { ok: false, error: "请选择 PNG、JPG 或 WebP 图片" };
  }
}
