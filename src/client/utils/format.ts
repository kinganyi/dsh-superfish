/**
 * Shared client formatting utilities (`src/client/utils/format.ts`).
 * Unifies ISO timestamp slicing and byte-size humanization across all pages.
 */

export const BYTES_PER_MB = 1024 * 1024;

export type IsoFormatStyle = "datetime" | "minute" | "short" | "date" | "time";

const TZ_SUFFIX_RE = /(?:[zZ]|[+-]\d{2}:?\d{2})$/;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Format an ISO-8601 timestamp string into a compact local-readable display string.
 * Strings carrying timezone info (`Z` or `±HH:MM` / `±HHMM` offset) are parsed to a real
 * instant and formatted with the operator's local getters; naive strings keep slicing.
 *  - `datetime`: `YYYY-MM-DD HH:MM:SS`
 *  - `minute`:   `YYYY-MM-DD HH:MM`
 *  - `short`:    `MM-DD HH:MM`
 *  - `date`:     `YYYY-MM-DD`
 *  - `time`:     `HH:MM:SS`
 */
export function formatIso(
  iso: string | null | undefined,
  style: IsoFormatStyle = "datetime",
  fallback = "—",
): string {
  if (!iso) return fallback;
  const raw = iso.trim();
  if (!raw) return fallback;

  if (TZ_SUFFIX_RE.test(raw)) {
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) return fallback;
    const d = new Date(ms);
    const datePart = `${String(d.getFullYear()).padStart(4, "0")}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
    const timePart = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    switch (style) {
      case "datetime":
        return `${datePart} ${timePart}`;
      case "minute":
        return `${datePart} ${timePart.slice(0, 5)}`;
      case "short":
        return `${datePart.slice(5)} ${timePart.slice(0, 5)}`;
      case "date":
        return datePart;
      case "time":
        return timePart;
    }
  }

  switch (style) {
    case "datetime":
      return raw.slice(0, 19).replace("T", " ");
    case "minute":
      return raw.slice(0, 16).replace("T", " ");
    case "short":
      return raw.length >= 16 ? raw.slice(5, 16).replace("T", " ") : raw;
    case "date":
      return raw.slice(0, 10);
    case "time":
      return raw.length >= 19 ? raw.slice(11, 19) : raw.length >= 16 ? raw.slice(11, 16) : raw;
  }
}

/** Display an event instant in the operator's local time zone. */
export function formatLocalTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Date(ms).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

export function formatBytes(bytes: number, options?: { mbDecimals?: 1 | 2; fallback?: string }): string {
  if (!Number.isFinite(bytes) || bytes < 0) return options?.fallback ?? "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < BYTES_PER_MB) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < BYTES_PER_MB * 1024) return `${(bytes / BYTES_PER_MB).toFixed(options?.mbDecimals ?? 2)} MB`;
  return `${(bytes / (BYTES_PER_MB * 1024)).toFixed(2)} GB`;
}

/** Compact navigation labels normalize separators. Probe labels retain unshortened commands verbatim. */
export function tailPath(path: unknown, keep = 2, prefixEllipsis = false): string {
  if (typeof path !== "string" || !path.trim() || !Number.isInteger(keep) || keep < 1) return "—";
  const parts = path.split(/[\\/]+/).filter(Boolean);
  if (prefixEllipsis && parts.length <= keep) return path;
  if (!parts.length) return "—";
  return (prefixEllipsis ? "…/" : "") + parts.slice(-keep).join("/");
}
