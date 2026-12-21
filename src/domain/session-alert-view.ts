/**
 * Owner-panel view of the in-memory DSH session alerts (`src/domain/session-alert-view.ts`).
 *
 * This is the only shape the host HTTP route is allowed to emit and the only shape the
 * SuperFish Home panel reads. It deliberately carries just enough to label a reminder and
 * open its DSH session: never cwd, questions, error text, toolName, reason, pendingRef,
 * turn, origin, status tombstones or free-form history.
 *
 * Pure domain layer: safe to import from both the host route and the browser bundle. Credential
 * and path redaction deliberately stays on the host (`redactPresenceText` pulls Node crypto),
 * so this browser-safe module only flattens/limits text and rebuilds whitelist fields.
 */

export const SESSION_ALERT_VIEW_KINDS = Object.freeze([
  "completed",
  "error",
  "interrupted",
  "waiting_answer",
  "waiting_approval",
] as const);

export type SessionAlertViewKind = (typeof SESSION_ALERT_VIEW_KINDS)[number];

/** Whitelist DTO served at `GET /superfish/api/companion/session-alerts`. */
export interface SessionAlertView {
  readonly id: string;
  readonly kind: SessionAlertViewKind;
  readonly hostSessionId: string;
  readonly title?: string;
  readonly priority: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revision: number;
}

export const MAX_SESSION_ALERT_VIEWS = 50;
export const MAX_SESSION_ALERT_VIEW_TITLE_CHARS = 120;
const MAX_SESSION_ALERT_VIEW_ID_CHARS = 512;
const MAX_SESSION_ALERT_VIEW_SESSION_ID_CHARS = 1024;

/**
 * DSH session ids are opaque tokens (generated ids look like `session-<uuid>`). The panel
 * passes them only as an argument to the native open-session handler — never into a URL,
 * HTML, selector or storage — and validates this shape before doing even that.
 */
export const SAFE_HOST_SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;

export function isSafeHostSessionId(value: unknown): value is string {
  return typeof value === "string" && SAFE_HOST_SESSION_ID_RE.test(value);
}

export function isSessionAlertViewKind(value: unknown): value is SessionAlertViewKind {
  return typeof value === "string"
    && (SESSION_ALERT_VIEW_KINDS as readonly string[]).includes(value);
}

/**
 * Display-title cleaning shared by the route and the browser normalizer: one line, no C0/C1
 * control characters, capped by Unicode code points. The host route additionally runs
 * `redactPresenceText` before this (credential/path masking). Returns `undefined` for an
 * absent or visually empty title (the UI shows "未命名会话").
 */
export function sanitizeSessionAlertTitle(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const flattened = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (flattened.length === 0) return undefined;
  const chars = Array.from(flattened);
  return chars.length > MAX_SESSION_ALERT_VIEW_TITLE_CHARS
    ? chars.slice(0, MAX_SESSION_ALERT_VIEW_TITLE_CHARS).join("")
    : flattened;
}

/** Smaller priority number = more urgent; then oldest first; then id (same order as the tracker). */
export function compareSessionAlertViews(a: SessionAlertView, b: SessionAlertView): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Rebuilds the whitelist field-by-field from an untrusted array, drops malformed entries and
 * duplicate ids, sorts deterministically and caps the list. Both the host route and the
 * client call this, so neither side ever forwards arbitrary upstream fields.
 */
export function normalizeSessionAlertViews(raw: unknown): readonly SessionAlertView[] {
  if (!Array.isArray(raw)) return Object.freeze([]);
  const out: SessionAlertView[] = [];
  const seen = new Set<string>();
  for (const candidate of raw) {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    try {
      const item = candidate as Record<string, unknown>;
      const id = item.id;
      if (typeof id !== "string" || id.length === 0 || id.length > MAX_SESSION_ALERT_VIEW_ID_CHARS) continue;
      if (!isSessionAlertViewKind(item.kind)) continue;
      if (typeof item.hostSessionId !== "string" || item.hostSessionId.length > MAX_SESSION_ALERT_VIEW_SESSION_ID_CHARS) {
        continue;
      }
      const { priority, createdAt, updatedAt, revision } = item;
      if (typeof priority !== "number" || !Number.isFinite(priority)) continue;
      if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) continue;
      if (typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) continue;
      if (typeof revision !== "number" || !Number.isFinite(revision) || revision < 0) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      const title = sanitizeSessionAlertTitle(item.title);
      out.push(Object.freeze({
        id,
        kind: item.kind,
        hostSessionId: item.hostSessionId,
        ...(title !== undefined ? { title } : {}),
        priority,
        createdAt,
        updatedAt,
        revision,
      }));
    } catch {
      // Hostile getters or exotic objects never break the whole list.
    }
  }
  out.sort(compareSessionAlertViews);
  return Object.freeze(out.slice(0, MAX_SESSION_ALERT_VIEWS));
}
