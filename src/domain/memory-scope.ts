/**
 * Pure domain scope resolution for BOT-shared memory (`src/domain/memory-scope.ts`).
 *
 * Single source of truth for memory ownership rules:
 *  1. Explicit `scopeKind === "session"` -> writes session-private memory (`scopeId || sessionUid`).
 *  2. Explicit `scopeKind === "project"` (or legacy `"role"`) -> requires non-empty `scopeId`.
 *  3. Otherwise (omitted or `"bot"`):
 *     - If explicit `scopeKind === "bot"` with non-empty `scopeId`, preserves `scopeId` so
 *       SQLite's `mem_entries` CHECK constraint rejects cross-BOT spoofing.
 *     - Else if `botId` is non-empty -> defaults to `scopeKind: "bot", scopeId: botId`.
 *     - Else -> fails loudly with `MEMORY_SCOPE_UNRESOLVED` (zero silent writes).
 */

export type MemoryScopeKind = "project" | "role" | "bot" | "session";
export type InjectContextMode = "bot-only" | "full";

export interface ResolveMemoryScopeInput {
  readonly scopeKind?: MemoryScopeKind | null;
  readonly scopeId?: string | null;
  readonly botId?: string | null;
  readonly sessionUid?: string | null;
}

export type ResolveMemoryScopeResult =
  | {
      readonly ok: true;
      readonly scopeKind: MemoryScopeKind;
      readonly scopeId: string;
    }
  | {
      readonly ok: false;
      readonly code: "MEMORY_SCOPE_UNRESOLVED";
      readonly message: string;
    };

function trimNonEmpty(value?: string | null): string {
  return typeof value === "string" ? value.trim() : "";
}

export function resolveMemoryScope(input: ResolveMemoryScopeInput): ResolveMemoryScopeResult {
  const scopeKind = input.scopeKind ?? undefined;
  const rawScopeId = trimNonEmpty(input.scopeId);
  const rawBotId = trimNonEmpty(input.botId);
  const rawSessionUid = trimNonEmpty(input.sessionUid);

  if (scopeKind === "session") {
    const resolvedSessionId = rawScopeId || rawSessionUid;
    if (resolvedSessionId.length > 0) {
      return { ok: true, scopeKind: "session", scopeId: resolvedSessionId };
    }
    return {
      ok: false,
      code: "MEMORY_SCOPE_UNRESOLVED",
      message: "无法确定会话级记忆归属域：显式指定 scopeKind='session' 时必须提供有效的 scopeId 或 sessionUid",
    };
  }

  if (scopeKind === "project" || scopeKind === "role") {
    if (rawScopeId.length > 0) {
      return { ok: true, scopeKind, scopeId: rawScopeId };
    }
    return {
      ok: false,
      code: "MEMORY_SCOPE_UNRESOLVED",
      message: `无法确定记忆归属域：显式指定 scopeKind='${scopeKind}' 时必须提供有效的 scopeId`,
    };
  }

  if (scopeKind === "bot" && rawScopeId.length > 0) {
    return { ok: true, scopeKind: "bot", scopeId: rawScopeId };
  }

  if (rawBotId.length > 0) {
    return { ok: true, scopeKind: "bot", scopeId: rawBotId };
  }

  return {
    ok: false,
    code: "MEMORY_SCOPE_UNRESOLVED",
    message: "无法确定记忆归属域：未提供有效的 botId 或显式 scopeKind/scopeId",
  };
}
