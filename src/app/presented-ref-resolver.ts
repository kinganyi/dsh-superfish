/**
 * Sample 2 Backend — safe resolver for DSH deliverable `actionUrl` references.
 *
 * DSH `ui-deliverables` builds these relative action URLs:
 *   - presented file:  `api/present.open?sessionId=<id>&seq=<n>&index=<n>`
 *   - changed file:    `api/changes.open?sessionId=<id>&seq=<n>&index=<n>`
 *
 * The backend must never trust a client-supplied path: it only accepts a relative in-app route
 * for one of those two endpoint forms, validates the numeric coordinates strictly, then reads
 * the file list from the session event record via the injected lookup (sessionId + seq) and
 * checks the returned path stays a relative, traversal-free path.
 */

export const PRESENTED_OPEN_ROUTE = "api/present.open" as const;
export const CHANGES_OPEN_ROUTE = "api/changes.open" as const;

export type PresentedRefKind = "presented" | "changed";

export interface PresentedRefCoordinates {
  readonly kind: PresentedRefKind;
  readonly sessionId: string;
  readonly seq: number;
  readonly index: number;
}

export interface PresentedRefCandidate {
  readonly path?: string;
  readonly description?: string;
}

export type PresentedRefLookup = (
  coordinates: PresentedRefCoordinates,
) => readonly PresentedRefCandidate[] | null | undefined;

export type PresentedRefParseResult =
  | { readonly ok: true; readonly value: PresentedRefCoordinates }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type PresentedRefResolveResult =
  | {
      readonly ok: true;
      readonly value: PresentedRefCoordinates & { readonly path?: string; readonly description?: string };
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_COORDINATE = 1_000_000;

function parseCoordinate(raw: string | null): number | null {
  if (raw === null || !/^\d{1,9}$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_COORDINATE) return null;
  return value;
}

/** Parse and validate one `api/present.open|api/changes.open` relative action URL. */
export function parsePresentedRefUrl(raw: unknown): PresentedRefParseResult {
  if (typeof raw !== "string") {
    return { ok: false, code: "PRESENTED_REF_INVALID", message: "转发来源地址格式不对" };
  }
  const input = raw.trim();
  if (input.length === 0 || input.length > 2048 || input.includes("\0")) {
    return { ok: false, code: "PRESENTED_REF_INVALID", message: "转发来源地址格式不对" };
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input) || input.startsWith("//") || input.includes("\\")) {
    return { ok: false, code: "PRESENTED_REF_ORIGIN_REJECTED", message: "只接受站内的相对来源地址" };
  }
  const hashless = input.split("#")[0] ?? "";
  const qIndex = hashless.indexOf("?");
  if (qIndex < 0) {
    return { ok: false, code: "PRESENTED_REF_INVALID", message: "转发来源地址缺少参数" };
  }
  const rawPath = hashless.slice(0, qIndex).replace(/^\.?\//, "");
  let kind: PresentedRefKind;
  if (rawPath === PRESENTED_OPEN_ROUTE) kind = "presented";
  else if (rawPath === CHANGES_OPEN_ROUTE) kind = "changed";
  else return { ok: false, code: "PRESENTED_REF_ROUTE_REJECTED", message: "不是受支持的来源地址" };

  const sp = new URLSearchParams(hashless.slice(qIndex + 1));
  const sessionIds = sp.getAll("sessionId");
  const seqs = sp.getAll("seq");
  const indexes = sp.getAll("index");
  if (sessionIds.length !== 1 || seqs.length !== 1 || indexes.length !== 1) {
    return { ok: false, code: "PRESENTED_REF_INVALID", message: "转发来源地址参数不完整" };
  }
  const sessionId = sessionIds[0] ?? "";
  if (!SESSION_ID_RE.test(sessionId) || sessionId.includes("..") || sessionId === ".") {
    return { ok: false, code: "PRESENTED_REF_SESSION_REJECTED", message: "转发来源地址的会话标识不合法" };
  }
  const seq = parseCoordinate(seqs[0] ?? null);
  const index = parseCoordinate(indexes[0] ?? null);
  if (seq === null || index === null) {
    return { ok: false, code: "PRESENTED_REF_INVALID", message: "转发来源地址的定位数字不合法" };
  }
  return { ok: true, value: { kind, sessionId, seq, index } };
}

/** A resolved file path must stay relative and traversal-free (no absolute path is accepted). */
export function isSafePresentedPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const path = value.trim();
  if (path.length === 0 || path.length > 1024 || path.includes("\0")) return false;
  if (path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:/.test(path)) return false;
  if (path.includes("\\")) return false;
  return path.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/**
 * Full resolve: parse the action URL, then (when a lookup is given) read the session event's
 * file list by `(sessionId, seq)` and take `files[index]`. The returned path must be relative.
 */
export function resolvePresentedRef(raw: unknown, lookup?: PresentedRefLookup): PresentedRefResolveResult {
  const parsed = parsePresentedRefUrl(raw);
  if (!parsed.ok) return parsed;
  const coordinates = parsed.value;
  if (!lookup) return { ok: true, value: { ...coordinates } };
  const files = lookup(coordinates);
  if (!files || !Array.isArray(files) || coordinates.index >= files.length) {
    return { ok: false, code: "PRESENTED_REF_NOT_FOUND", message: "这条来源记录里没有找到对应的文件" };
  }
  const candidate = files[coordinates.index];
  if (!candidate || typeof candidate !== "object") {
    return { ok: false, code: "PRESENTED_REF_NOT_FOUND", message: "这条来源记录里没有找到对应的文件" };
  }
  if (!isSafePresentedPath(candidate.path)) {
    return { ok: false, code: "PRESENTED_REF_PATH_UNSAFE", message: "来源文件路径没有通过安全校验" };
  }
  return {
    ok: true,
    value: {
      ...coordinates,
      path: candidate.path.trim(),
      ...(typeof candidate.description === "string" ? { description: candidate.description } : {}),
    },
  };
}

/** Backwards-friendly alias used by route code naming. */
export const resolvePresentedRefSafe = resolvePresentedRef;
