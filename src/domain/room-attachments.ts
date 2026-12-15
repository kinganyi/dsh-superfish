// Shared wire limits. Only the host can validate inbound data.
export const ROOM_MESSAGE_ATTACHMENT_MAX_COUNT = 4;
export const ROOM_MESSAGE_ATTACHMENT_MAX_DATA_URL_LENGTH = 2_000_000;
export const ROOM_MESSAGE_ATTACHMENT_MIMES: readonly string[] = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
];
