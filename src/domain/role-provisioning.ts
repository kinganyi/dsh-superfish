/**
 * SuperFish v3.1 — Pure Role Provisioning & Bot Naming Validation (`src/domain/role-provisioning.ts`).
 *
 * Zero side effects, zero external/node dependencies. Shared by every AI tool, HTTP route and
 * engine entry that provisions a project role (Bot + session title + role must all be explicit).
 */
import type { ProjectMemberRole } from "./project-governance.ts";

export const MAX_SESSION_TITLE_UTF8_BYTES = 80;
export const MAX_BOT_NAME_UTF8_BYTES = 80;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const VALID_ROLES: readonly ProjectMemberRole[] = ["pm", "leader", "worker"];

/** Counts UTF-8 bytes without relying on Buffer (works in the browser bundle too). */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return bytes;
}

/** Truncates to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function truncateUtf8ToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;
  let out = "";
  let used = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

export type SessionTitleValidation =
  | { readonly ok: true; readonly title: string; readonly bytes: number }
  | {
      readonly ok: false;
      readonly code: "SESSION_TITLE_REQUIRED" | "INVALID_SESSION_TITLE";
      readonly message: string;
    };

/**
 * Normalizes & validates an explicit session title (会话名).
 *  - required (missing / blank => SESSION_TITLE_REQUIRED)
 *  - trimmed, no newlines/tabs/control characters
 *  - at most 80 UTF-8 bytes (never silently truncated)
 */
export function normalizeSessionTitle(raw: unknown): SessionTitleValidation {
  if (typeof raw !== "string") {
    return {
      ok: false,
      code: "SESSION_TITLE_REQUIRED",
      message: "会话名必填：请明确填写该岗位会话的标题（不能为空，≤80 个 UTF-8 字节）",
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: "SESSION_TITLE_REQUIRED",
      message: "会话名必填：请明确填写该岗位会话的标题（不能为空，≤80 个 UTF-8 字节）",
    };
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return {
      ok: false,
      code: "INVALID_SESSION_TITLE",
      message: "会话名不能包含换行、制表符或其他控制字符",
    };
  }
  const bytes = utf8ByteLength(trimmed);
  if (bytes > MAX_SESSION_TITLE_UTF8_BYTES) {
    return {
      ok: false,
      code: "INVALID_SESSION_TITLE",
      message: `会话名不能超过 ${MAX_SESSION_TITLE_UTF8_BYTES} 个 UTF-8 字节（当前 ${bytes} 字节）`,
    };
  }
  return { ok: true, title: trimmed, bytes };
}

export type BotNameValidation =
  | { readonly ok: true; readonly name: string }
  | { readonly ok: false; readonly code: "BOT_NAME_REQUIRED" | "INVALID_BOT_NAME"; readonly message: string };

/** Normalizes & validates a BOT display name (owner-only rename). */
export function normalizeBotName(raw: unknown): BotNameValidation {
  if (typeof raw !== "string") {
    return { ok: false, code: "BOT_NAME_REQUIRED", message: "BOT 名称不能为空" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, code: "BOT_NAME_REQUIRED", message: "BOT 名称不能为空" };
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return { ok: false, code: "INVALID_BOT_NAME", message: "BOT 名称不能包含换行、制表符或其他控制字符" };
  }
  const bytes = utf8ByteLength(trimmed);
  if (bytes > MAX_BOT_NAME_UTF8_BYTES) {
    return {
      ok: false,
      code: "INVALID_BOT_NAME",
      message: `BOT 名称不能超过 ${MAX_BOT_NAME_UTF8_BYTES} 个 UTF-8 字节（当前 ${bytes} 字节）`,
    };
  }
  return { ok: true, name: trimmed };
}

/**
 * Replaces every occurrence of the old BOT name inside an active session title and keeps the
 * DSH 80-byte ceiling. Returns `{ changed: false }` when the old name is absent.
 */
export function replaceBotNameInTitle(
  title: string,
  oldName: string,
  newName: string,
): { readonly changed: boolean; readonly title: string; readonly truncated: boolean } {
  if (!oldName || typeof title !== "string" || !title.includes(oldName)) {
    return { changed: false, title, truncated: false };
  }
  const replaced = title.split(oldName).join(newName);
  const truncatedTitle = truncateUtf8ToBytes(replaced, MAX_SESSION_TITLE_UTF8_BYTES);
  return { changed: truncatedTitle !== title, title: truncatedTitle, truncated: truncatedTitle.length < replaced.length };
}

export interface NormalizedProjectRoleProvision {
  readonly botId: string;
  readonly role: ProjectMemberRole;
  readonly streamId: string | null;
  readonly sessionTitle: string;
  readonly sessionUid: string | null;
}

export type ProjectRoleProvisionValidation =
  | { readonly ok: true; readonly value: NormalizedProjectRoleProvision }
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * Validates the mandatory three-factor provisioning contract (Bot + session title + role,
 * leader also needs a stream). Unknown/extra keys are ignored. Does not touch storage.
 */
export function validateProjectRoleProvisionDraft(input: {
  readonly botId?: unknown;
  readonly role?: unknown;
  readonly streamId?: unknown;
  readonly sessionTitle?: unknown;
  readonly sessionUid?: unknown;
}): ProjectRoleProvisionValidation {
  const roleRaw = typeof input.role === "string" ? input.role.trim() : "";
  if (!roleRaw) {
    return {
      ok: false,
      code: "ROLE_REQUIRED",
      message: "岗位角色必填：必须同时提供 Bot、会话名和角色（pm / leader / worker）",
    };
  }
  if (!VALID_ROLES.includes(roleRaw as ProjectMemberRole)) {
    return {
      ok: false,
      code: "INVALID_ROLE",
      message: `不支持的项目岗位角色：${roleRaw}（仅支持 pm / leader / worker）`,
    };
  }
  const role = roleRaw as ProjectMemberRole;

  const botId = typeof input.botId === "string" ? input.botId.trim() : "";
  if (!botId) {
    return {
      ok: false,
      code: "BOT_REQUIRED",
      message: "BOT 必填：必须同时提供 Bot、会话名和角色，不能省略 BOT",
    };
  }

  const streamIdRaw = typeof input.streamId === "string" ? input.streamId.trim() : "";
  if (role === "leader" && !streamIdRaw) {
    return {
      ok: false,
      code: "STREAM_REQUIRED",
      message: "指派工作线负责人（leader）必须指定 streamId（工作线必填）",
    };
  }
  const streamId = role === "pm" ? null : (streamIdRaw || null);

  const titleCheck = normalizeSessionTitle(input.sessionTitle);
  if (!titleCheck.ok) {
    return { ok: false, code: titleCheck.code, message: titleCheck.message };
  }

  const sessionUidRaw = typeof input.sessionUid === "string" ? input.sessionUid.trim() : "";
  return {
    ok: true,
    value: {
      botId,
      role,
      streamId,
      sessionTitle: titleCheck.title,
      sessionUid: sessionUidRaw || null,
    },
  };
}
