/**
 * Pure seed-media name whitelist helpers.
 *
 * The HTTP media route may only read a flat file name inside the seed media directory.
 * These checks run BEFORE any filesystem path is built: no slash, no backslash, no "..",
 * no percent-encoded separator, no control characters.
 */

const SEED_MEDIA_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function isValidSeedMediaName(name: unknown): name is string {
  if (typeof name !== "string") return false;
  if (!SEED_MEDIA_NAME_RE.test(name)) return false;
  if (name.includes("..")) return false;
  if (name.includes("/") || name.includes("\\")) return false;
  if (name.includes("%")) return false;
  if (name === "." || name === "..") return false;
  return true;
}

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  mp4: "video/mp4",
  webm: "video/webm",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  zip: "application/zip",
  md: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function seedMediaContentType(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = name.slice(dot + 1).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

export function seedMediaUrl(name: string): string {
  return `/superfish/api/v3/seed-media/${name}`;
}
