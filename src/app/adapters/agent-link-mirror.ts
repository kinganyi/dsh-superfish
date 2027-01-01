/**
 * Proven Agent-Link direct-send assistant mirrors.
 *
 * When a source DSH session's main request is answered by a remote agent, the relay receives the
 * successful reply and writes it back as a local `assistant/message` for that exact turn/step. The
 * source-side copy is a mirror, not an independently produced source-agent reply, so corpus capture
 * must exclude only that exact message. The target-side reply stays in the target session.
 *
 * Evidence is intentionally minimal and synchronous:
 *  - `recordMirroredAssistant` matches the relay's `onMirrored` callback shape and is called before
 *    the successful reply is explicitly returned; persistence is durable before it returns.
 *  - `isMirroredAssistant` is an exact `(hostSessionId, turn, step)` lookup. Text, title, session
 *    ancestry and whole-session state are never consulted. The host numbers both turn and step from
 *    1, so zero, negative, fractional and non-number coordinates are neither recorded nor matched.
 *  - Rows live in `sf_settings_kv` under the dedicated `agent_link_mirror:` namespace. Only SHA-256
 *    digests of the source session and request id plus non-negative integer turn/step are stored in
 *    the key; the value is a fixed marker. No message body, title, message id or raw identifier is
 *    persisted.
 *  - `clearMirroredAssistants` removes only this namespace (all rows, one host session, one request,
 *    or both) and never touches unrelated settings.
 *
 * Lookup/record/clear never throw into the caller and fail open: a storage failure must not disrupt
 * a successful relay reply or make an unproven assistant message disappear from corpus capture.
 */
import { createHash } from "node:crypto";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";

export interface AgentLinkMirroredAssistant {
  readonly hostSessionId: string;
  readonly turn: number;
  readonly step: number;
  readonly requestId: string;
}

export interface AgentLinkMirrorLookup {
  readonly hostSessionId: string;
  readonly turn: number;
  readonly step: number;
}

export interface AgentLinkMirrorClearFilter {
  readonly hostSessionId?: string;
  readonly requestId?: string;
}

/** Synchronous exact-match query consumed by DSH live extraction and historical backfill. */
export interface AgentLinkMirrorQuery {
  isMirroredAssistant(input: AgentLinkMirrorLookup): boolean;
}

export interface AgentLinkMirror extends AgentLinkMirrorQuery {
  /**
   * Persist the exact source-side assistant position of a successful relay reply.
   * Returns true only when the minimal evidence row was written. Never throws.
   */
  recordMirroredAssistant(input: AgentLinkMirroredAssistant): boolean;
  /**
   * Clear this module's namespace: no filter = every row; `hostSessionId` and/or `requestId`
   * = rows matching those exact identifiers; an empty filter object deletes nothing. Returns the
   * number of removed rows. Never throws.
   */
  clearMirroredAssistants(filter?: AgentLinkMirrorClearFilter): number;
}

export interface AgentLinkMirrorOptions {
  /** Injectable clock for deterministic tests. Defaults to the current time. */
  readonly now?: () => string | Date;
}

const NAMESPACE_PREFIX = "agent_link_mirror:";
const RECORD_PREFIX = `${NAMESPACE_PREFIX}v1:assistant:`;
const RECORD_VALUE_JSON = JSON.stringify({ v: 1, kind: "assistant_mirror" });
const RECORD_UPDATED_BY = "agent-link-mirror";
const REQUEST_DIGEST_LENGTH = 64;
const PREFIX_UPPER_BOUND = "\uffff";

function digestHostSessionId(hostSessionId: string): string {
  return createHash("sha256")
    .update(`agent-link-mirror:host-session\0${hostSessionId}`, "utf8")
    .digest("hex");
}

function digestRequestId(requestId: string): string {
  return createHash("sha256")
    .update(`agent-link-mirror:request\0${requestId}`, "utf8")
    .digest("hex");
}

function readHostSessionId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readRequestId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readCoordinate(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function hostRecordPrefix(hostDigest: string): string {
  return `${RECORD_PREFIX}${hostDigest}:`;
}

function exactRecordPrefix(hostDigest: string, turn: number, step: number): string {
  return `${hostRecordPrefix(hostDigest)}${String(turn)}:${String(step)}:`;
}

function upperBound(prefix: string): string {
  return `${prefix}${PREFIX_UPPER_BOUND}`;
}

function toIsoTimestamp(raw: string | Date): string {
  const date = raw instanceof Date ? raw : new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString();
}

/**
 * Create the shared synchronous mirror port. The assembler passes the same instance (or separate
 * instances over the same control DB) to the relay and to live/backfill extraction.
 */
export function createAgentLinkMirror(
  db: SqlDatabase,
  options: AgentLinkMirrorOptions = {},
): AgentLinkMirror {
  const now = options.now ?? (() => new Date());

  const recordMirroredAssistant = (input: AgentLinkMirroredAssistant): boolean => {
    try {
      if (!input || typeof input !== "object") return false;
      const hostSessionId = readHostSessionId(input.hostSessionId);
      const requestId = readRequestId(input.requestId);
      const turn = readCoordinate(input.turn);
      const step = readCoordinate(input.step);
      if (hostSessionId === null || requestId === null || turn === null || step === null) return false;
      const key =
        `${exactRecordPrefix(digestHostSessionId(hostSessionId), turn, step)}${digestRequestId(requestId)}`;
      let updatedAt: string;
      try {
        updatedAt = toIsoTimestamp(now());
      } catch {
        updatedAt = new Date().toISOString();
      }
      db.prepare(
        `INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
      ).run(key, RECORD_VALUE_JSON, updatedAt, RECORD_UPDATED_BY);
      return true;
    } catch {
      return false;
    }
  };

  const isMirroredAssistant = (input: AgentLinkMirrorLookup): boolean => {
    try {
      if (!input || typeof input !== "object") return false;
      const hostSessionId = readHostSessionId(input.hostSessionId);
      const turn = readCoordinate(input.turn);
      const step = readCoordinate(input.step);
      if (hostSessionId === null || turn === null || step === null) return false;
      const prefix = exactRecordPrefix(digestHostSessionId(hostSessionId), turn, step);
      const row = db
        .prepare(
          "SELECT 1 AS hit FROM sf_settings_kv WHERE key >= ? AND key < ? LIMIT 1",
        )
        .get(prefix, upperBound(prefix));
      return row !== undefined;
    } catch {
      return false;
    }
  };

  const clearMirroredAssistants = (filter?: AgentLinkMirrorClearFilter): number => {
    try {
      if (filter === undefined) {
        const result = db
          .prepare("DELETE FROM sf_settings_kv WHERE key >= ? AND key < ?")
          .run(NAMESPACE_PREFIX, upperBound(NAMESPACE_PREFIX));
        return Number(result.changes);
      }
      if (!filter || typeof filter !== "object") return 0;
      const hasHostFilter = filter.hostSessionId !== undefined;
      const hasRequestFilter = filter.requestId !== undefined;
      if (!hasHostFilter && !hasRequestFilter) return 0;

      let hostPrefix = RECORD_PREFIX;
      if (hasHostFilter) {
        const hostSessionId = readHostSessionId(filter.hostSessionId);
        if (hostSessionId === null) return 0;
        hostPrefix = hostRecordPrefix(digestHostSessionId(hostSessionId));
      }
      let requestDigest: string | null = null;
      if (hasRequestFilter) {
        const requestId = readRequestId(filter.requestId);
        if (requestId === null) return 0;
        requestDigest = digestRequestId(requestId);
      }

      const result =
        requestDigest === null
          ? db
              .prepare("DELETE FROM sf_settings_kv WHERE key >= ? AND key < ?")
              .run(hostPrefix, upperBound(hostPrefix))
          : db
              .prepare(
                `DELETE FROM sf_settings_kv
                 WHERE key >= ? AND key < ? AND substr(key, -${String(REQUEST_DIGEST_LENGTH)}) = ?`,
              )
              .run(hostPrefix, upperBound(hostPrefix), requestDigest);
      const removed = Number(result.changes);
      return Number.isFinite(removed) ? removed : 0;
    } catch {
      return 0;
    }
  };

  return { recordMirroredAssistant, isMirroredAssistant, clearMirroredAssistants };
}
