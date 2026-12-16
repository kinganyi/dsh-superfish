/**
 * Steering-room message image attachment validation (`src/host/room-attachment-validation.ts`).
 *
 * Shared by `POST /projects/:key/steering/post` and `POST /rooms/:id/messages` so both write
 * paths enforce the same limits before anything reaches the storage layer:
 *   - at most 4 images per message;
 *   - mime must be PNG / JPEG / WebP / GIF (`image/png|jpeg|webp|gif`);
 *   - `dataUrl` must be a `data:image/` URL and at most 2,000,000 characters (~1.5 MB image).
 */
import type { RoomMessageAttachment } from "../domain/projects.ts";

import { ROOM_MESSAGE_ATTACHMENT_MAX_COUNT, ROOM_MESSAGE_ATTACHMENT_MAX_DATA_URL_LENGTH, ROOM_MESSAGE_ATTACHMENT_MIMES } from "../domain/room-attachments.ts";
export { ROOM_MESSAGE_ATTACHMENT_MAX_COUNT, ROOM_MESSAGE_ATTACHMENT_MAX_DATA_URL_LENGTH, ROOM_MESSAGE_ATTACHMENT_MIMES };
/**
 * The default JSON body cap is 1 MiB, which is smaller than one valid image data URL.
 * Steering-room post endpoints therefore opt into this cap: 4 × 2,000,000-char data URLs plus
 * JSON metadata, with headroom (10 MiB). All other routes keep the 1 MiB default.
 */
export const ROOM_MESSAGE_ATTACHMENT_MAX_BODY_BYTES = 10 * 1024 * 1024;

export type RoomAttachmentValidationResult =
  | { readonly ok: true; readonly attachments: readonly RoomMessageAttachment[] }
  | { readonly ok: false; readonly message: string };

export function validateRoomMessageAttachments(raw: unknown): RoomAttachmentValidationResult {
  if (raw === undefined || raw === null) return { ok: true, attachments: [] };
  if (!Array.isArray(raw)) {
    return { ok: false, message: "attachments 必须是数组（最多 4 张图片）" };
  }
  if (raw.length > ROOM_MESSAGE_ATTACHMENT_MAX_COUNT) {
    return {
      ok: false,
      message: `最多只能附加 ${ROOM_MESSAGE_ATTACHMENT_MAX_COUNT} 张图片（当前 ${raw.length} 张）`,
    };
  }

  const allowed = new Set(ROOM_MESSAGE_ATTACHMENT_MIMES);
  const attachments: RoomMessageAttachment[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const label = `第 ${i + 1} 张图片`;
    const item: unknown = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, message: `${label}格式不合法` };
    }
    const rec = item as Record<string, unknown>;

    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (id.length === 0) {
      return { ok: false, message: `${label}缺少 id` };
    }
    const mime = typeof rec.mime === "string" ? rec.mime.trim().toLowerCase() : "";
    if (!allowed.has(mime)) {
      return {
        ok: false,
        message: `${label}的 mime 不受支持（${mime || "未知"}）：仅支持 PNG / JPEG / WebP / GIF`,
      };
    }
    const dataUrl = rec.dataUrl;
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) {
      return { ok: false, message: `${label}的 dataUrl 必须以 data:image/ 开头` };
    }
    if (dataUrl.length > ROOM_MESSAGE_ATTACHMENT_MAX_DATA_URL_LENGTH) {
      return {
        ok: false,
        message: `${label}过大（dataUrl ${dataUrl.length} 字符，上限 ${ROOM_MESSAGE_ATTACHMENT_MAX_DATA_URL_LENGTH}）`,
      };
    }
    const size = typeof rec.size === "number" && Number.isFinite(rec.size) && rec.size >= 0
      ? Math.floor(rec.size)
      : Number.NaN;
    if (!Number.isFinite(size)) {
      return { ok: false, message: `${label}缺少有效的 size` };
    }
    const name = typeof rec.name === "string" && rec.name.trim().length > 0
      ? rec.name.trim()
      : `image-${i + 1}`;

    attachments.push({ id, name, mime, size, dataUrl });
  }
  return { ok: true, attachments };
}
