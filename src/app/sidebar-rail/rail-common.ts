/** Shared helpers for the sidebar-rail service module (errors, session lookups, prompt port). */
import { redactErrorTextForDisplay } from "../../domain/presence-redact.ts";
import type { PromptSessionResult } from "../steering-dispatcher.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { RailLibrarySyncState, RailNoteColor, RailNoteDto, RailRole } from "../../shared/sidebar-rail-contract.ts";
import { RAIL_NOTE_COLORS } from "../../shared/sidebar-rail-contract.ts";

export class RailServiceError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "RailServiceError";
    this.code = code;
    this.status = status;
  }
}

const RAIL_ERROR_TEXT_MAX = 240;
const RAIL_CREDENTIAL_PLACEHOLDER = "〔已脱敏〕";
const RAIL_PATH_PLACEHOLDER = "〔路径已省略〕";
const RAIL_URL_PARAM_PLACEHOLDER = "〔参数已脱敏〕";

/**
 * Sanitize an upstream error text before it can reach an HTTP response or a stored receipt.
 * Reuses the shared display-redaction rules in `domain/presence-redact.ts` (credential rule set,
 * Authorization/Bearer/short-`sk-` values, absolute filesystem paths, secret URL query parameters)
 * with the rail's existing visible placeholders, keeps per-rule `〔已脱敏:<rule>〕` markers, then
 * collapses whitespace and caps length. Never returns the raw exception text.
 */
export function sanitizeRailErrorText(value: unknown): string {
  const raw = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  if (!raw) return "";
  let text = redactErrorTextForDisplay(raw, {
    credentialPlaceholder: RAIL_CREDENTIAL_PLACEHOLDER,
    pathPlaceholder: RAIL_PATH_PLACEHOLDER,
    urlParamPlaceholder: RAIL_URL_PARAM_PLACEHOLDER,
    keepCredentialRuleMarkers: true,
  });
  text = text.replace(/\s+/g, " ").trim();
  return text.length > RAIL_ERROR_TEXT_MAX ? `${text.slice(0, RAIL_ERROR_TEXT_MAX)}…` : text;
}

let railErrorSeq = 0;

/** Write a sanitized, traceId-tagged server log for an internal failure (details never go to the client). */
export function logRailError(scope: string, error: unknown): void {
  try {
    railErrorSeq += 1;
    const traceId = `rail-${Date.now().toString(36)}-${railErrorSeq.toString(36)}`;
    console.warn(`[sidebar-rail] ${scope} traceId=${traceId} ${sanitizeRailErrorText(error)}`);
  } catch { /* logging must never break a request */ }
}

/** Stable, user-facing Chinese text for a host prompt failure code (never echoes the raw reason). */
export function railPromptFailureMessage(code: string): string {
  switch (code) {
    case "MODEL_UNAVAILABLE": return "目标会话没有可用模型，消息未发送。";
    case "SESSION_NOT_FOUND": return "目标会话不存在，消息未发送。";
    case "SESSION_UNREACHABLE": return "目标会话暂时不可达，消息未发送。";
    case "PROMPT_REJECTED": return "目标会话拒绝接收该消息。";
    case "PROMPT_FAILED": return "会话未能接收消息。";
    default: {
      const safeCode = /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : "PROMPT_FAILED";
      return `会话未能接收消息（错误码：${safeCode}）。`;
    }
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export interface RailSessionRecord {
  readonly sessionUid: string;
  readonly hostSessionId: string;
  readonly projectId: string | null;
  readonly botId: string | null;
  readonly streamId: string | null;
  readonly sessionTitle: string;
  readonly status: string;
  readonly botName: string | null;
  readonly projectName: string | null;
}

export function loadRailSession(db: SqlDatabase, sessionUid: string): RailSessionRecord | null {
  const row = db.prepare(
    `SELECT s.session_uid AS sessionUid, s.session_id AS hostSessionId, s.project_id AS projectId,
            s.bot_id AS botId, s.stream_id AS streamId, COALESCE(s.title, '') AS sessionTitle, s.status AS status,
            b.name AS botName, p.name AS projectName
       FROM sf_sessions s
       LEFT JOIN sf_bots b ON b.bot_id = s.bot_id
       LEFT JOIN sf_projects p ON p.project_id = s.project_id
      WHERE s.session_uid = ? LIMIT 1`,
  ).get(sessionUid);
  if (!row) return null;
  return {
    sessionUid: String(row.sessionUid),
    hostSessionId: String(row.hostSessionId),
    projectId: row.projectId === null || row.projectId === undefined ? null : String(row.projectId),
    botId: row.botId === null || row.botId === undefined ? null : String(row.botId),
    streamId: row.streamId === null || row.streamId === undefined ? null : String(row.streamId),
    sessionTitle: String(row.sessionTitle ?? ""),
    status: String(row.status ?? ""),
    botName: row.botName === null || row.botName === undefined ? null : String(row.botName),
    projectName: row.projectName === null || row.projectName === undefined ? null : String(row.projectName),
  };
}

export function requireRailSession(db: SqlDatabase, sessionUid: string): RailSessionRecord {
  const uid = trimmed(sessionUid);
  if (!uid) throw new RailServiceError("RAIL_SESSION_UID_REQUIRED", "请提供会话标识。", 400);
  const session = loadRailSession(db, uid);
  if (!session) throw new RailServiceError("RAIL_SESSION_NOT_FOUND", "找不到该会话，请刷新后重试。", 404);
  return session;
}

export interface RailMembershipRecord {
  readonly membershipId: string;
  readonly role: RailRole;
  readonly streamId: string | null;
  readonly botId: string;
  readonly runtimeNodeName: string | null;
}

export function loadRailMembership(db: SqlDatabase, sessionUid: string, projectId?: string | null): RailMembershipRecord | null {
  const row = db.prepare(
    `SELECT m.membership_id AS membershipId, m.role AS role, m.stream_id AS streamId, m.bot_id AS botId,
            rn.name AS runtimeNodeName
       FROM sf_project_memberships m LEFT JOIN sf_runtime_nodes rn ON rn.node_id = m.runtime_node_id
      WHERE m.session_uid = ? AND m.status = 'active'
        AND (? IS NULL OR m.project_id = ?)
      ORDER BY CASE m.role WHEN 'pm' THEN 0 WHEN 'leader' THEN 1 ELSE 2 END LIMIT 1`,
  ).get(sessionUid, projectId ?? null, projectId ?? null);
  if (!row) return null;
  return {
    membershipId: String(row.membershipId),
    role: String(row.role) as RailRole,
    streamId: row.streamId === null || row.streamId === undefined ? null : String(row.streamId),
    botId: String(row.botId),
    runtimeNodeName: row.runtimeNodeName === null || row.runtimeNodeName === undefined ? null : String(row.runtimeNodeName),
  };
}

export function isActiveRailMember(db: SqlDatabase, sessionUid: string, projectId: string): boolean {
  const row = db.prepare(
    `SELECT 1 AS ok FROM sf_project_memberships WHERE session_uid = ? AND project_id = ? AND status = 'active' LIMIT 1`,
  ).get(sessionUid, projectId);
  return Boolean(row);
}

/**
 * Prompt 投递结果与 `steering-dispatcher.ts` 的 `PromptSessionResult` 为同一契约。
 * 这里只用 `import type` 复用，保留原导出别名，不引入任何运行时依赖。
 */
export type RailPromptResult = PromptSessionResult;

export interface RailPromptPort {
  promptSession(params: {
    readonly hostSessionId: string;
    readonly text: string;
    readonly requestId?: string;
    readonly mode?: "queue" | "steer";
  }): Promise<RailPromptResult>;
}

/** One `sf_rail_session_notes` row (snake_case, as stored). */
function noteTags(raw: unknown): string[] {
  try {
    const tags:unknown=JSON.parse(String(raw??"[]"));
    return Array.isArray(tags)?tags.filter((v):v is string=>typeof v==="string"):[];
  } catch { return []; }
}
export interface RailNoteRow {
  tags?:string[];cross_project?:boolean;
  note_id: string; session_uid: string; project_id: string | null; title: string; body: string; color: string | null;
  pinned: number; done: number; share_with_bot: number; library_item_id: string | null; base_revision: number;
  deleted_at: string | null; last_sent_at: string | null; last_sent_status: string | null; created_at: string; updated_at: string;
}

export function mapRailNoteRow(r: Record<string, unknown>): RailNoteRow {
  const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return {
    tags:noteTags(r.tags_json),cross_project:Number(r.cross_project)===1,
    note_id: String(r.note_id), session_uid: String(r.session_uid), project_id: str(r.project_id),
    title: String(r.title), body: String(r.body), color: str(r.color),
    pinned: Number(r.pinned) === 1 ? 1 : 0, done: Number(r.done) === 1 ? 1 : 0,
    share_with_bot: Number(r.share_with_bot) === 1 ? 1 : 0, library_item_id: str(r.library_item_id),
    base_revision: Number(r.base_revision), deleted_at: str(r.deleted_at), last_sent_at: str(r.last_sent_at),
    last_sent_status: str(r.last_sent_status), created_at: String(r.created_at), updated_at: String(r.updated_at),
  };
}

export function railNoteToDto(row: RailNoteRow, librarySync: RailLibrarySyncState | null = null, sourceSessionTitle: string | null = null, librarySyncError: string | null = null, syncToLibrary: boolean = true): RailNoteDto {
  const status = row.last_sent_status === "queued" || row.last_sent_status === "failed" ? row.last_sent_status : null;
  const color = row.color && (RAIL_NOTE_COLORS as readonly string[]).includes(row.color) ? (row.color as RailNoteColor) : null;
  return {
    tags:row.tags??[],crossProject:row.cross_project??false,
    noteId: row.note_id, sessionUid: row.session_uid, projectId: row.project_id, title: row.title, body: row.body,
    color, pinned: row.pinned === 1, done: row.done === 1, shareWithBot: row.share_with_bot === 1, syncToLibrary,
    libraryItemId: row.library_item_id, librarySync, baseRevision: row.base_revision, deletedAt: row.deleted_at,
    lastSentAt: row.last_sent_at, lastSentStatus: status, createdAt: row.created_at, updatedAt: row.updated_at,
    librarySyncError, sourceSessionTitle,
  };
}

export function hasOwn(o: object, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, k);
}
