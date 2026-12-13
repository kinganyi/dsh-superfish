/**
 * Pure domain scope resolution for BOT-shared memory (`src/domain/memory-scope.ts`).
 *
 * Single source of truth for memory ownership rules:
 *  1. Explicit `scopeKind === "session"` -> writes session-private memory (`scopeId || sessionUid`).
 *  2. Explicit `scopeKind === "project"` (or legacy `"role"`) -> requires non-empty `scopeId`.
 *  3. Otherwise (omitted or `"bot"`):
 *     - `session:*` identifiers are NEVER accepted as a `bot` scopeId or `botId`.
 *     - If `botId` is non-empty:
 *       * explicit `scopeKind === "bot"` with non-empty `scopeId` preserves `scopeId` (so callers
 *         and SQLite's `mem_entries` CHECK constraint can enforce cross-BOT isolation).
 *       * otherwise resolves to `scopeKind: "bot", scopeId: botId`.
 *     - If `botId` is empty, explicit `scopeKind === "bot"` is REJECTED with `MEMORY_SCOPE_UNRESOLVED`
 *       unless `allowExplicitBotScope === true` is explicitly granted for a verified owner admin path.
 *     - Else -> fails loudly with `MEMORY_SCOPE_UNRESOLVED` (zero silent writes).
 */

export type MemoryScopeKind = "project" | "role" | "bot" | "session";
export type InjectContextMode = "bot-only" | "full";
export type MemoryDecayClass = "permanent" | "slow" | "fast";

/**
 * Allowed memory kinds for AI-initiated `superfish_remember` writes (Decision B: 1+3).
 * `episode` is intentionally excluded (belongs to host session work logs, not AI knowledge base);
 * `fact` is allowed only when explicitly specified for verified stable conclusions.
 */
export const AI_REMEMBER_ALLOWED_KINDS = [
  "rule",
  "lesson",
  "procedure",
  "preference",
  "identity",
  "artifact",
  "fact",
] as const;

export type AiRememberAllowedKind = (typeof AI_REMEMBER_ALLOWED_KINDS)[number];

const AI_REMEMBER_ALLOWED_KIND_SET: ReadonlySet<string> = new Set(AI_REMEMBER_ALLOWED_KINDS);

export function isAiRememberAllowedKind(kind: string): kind is AiRememberAllowedKind {
  return AI_REMEMBER_ALLOWED_KIND_SET.has(kind);
}

/**
 * Default decay class per memory kind (Decision B):
 *  - `rule` / `identity` / `procedure` -> `permanent` (durable cognitive rules & procedures)
 *  - `episode` -> `fast` (short-lived event log semantics)
 *  - all other kinds (`lesson`, `preference`, `artifact`, `fact`) -> `slow`
 */
export function defaultDecayClassForMemoryKind(kind: string): MemoryDecayClass {
  const normalized = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  if (normalized === "rule" || normalized === "identity" || normalized === "procedure") {
    return "permanent";
  }
  if (normalized === "episode") {
    return "fast";
  }
  return "slow";
}

export interface ResolveMemoryScopeInput {
  readonly scopeKind?: MemoryScopeKind | null;
  readonly scopeId?: string | null;
  readonly botId?: string | null;
  readonly sessionUid?: string | null;
  /**
   * Explicit opt-in ONLY for verified human/owner administrative write paths (e.g. panel POST /memories)
   * targeting a BOT scope without a bound session `botId`. Defaults to `false` (fail-closed).
   */
  readonly allowExplicitBotScope?: boolean;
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

function isSessionPlaceholderId(value: string): boolean {
  return /^session:/i.test(value);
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

  if (rawScopeId.length > 0 && isSessionPlaceholderId(rawScopeId)) {
    return {
      ok: false,
      code: "MEMORY_SCOPE_UNRESOLVED",
      message: "无法确定 BOT 记忆归属域：严禁使用 session: 会话占位标识冒充 BOT 作用域",
    };
  }

  if (rawBotId.length > 0 && isSessionPlaceholderId(rawBotId)) {
    return {
      ok: false,
      code: "MEMORY_SCOPE_UNRESOLVED",
      message: "无法确定 BOT 记忆归属域：当前会话未绑定真实 BOT（仅存在 session: 占位标识）",
    };
  }

  if (scopeKind === "bot" && rawScopeId.length > 0) {
    if (rawBotId.length > 0 || input.allowExplicitBotScope === true) {
      return { ok: true, scopeKind: "bot", scopeId: rawScopeId };
    }
    return {
      ok: false,
      code: "MEMORY_SCOPE_UNRESOLVED",
      message: "无法确定 BOT 记忆归属域：当前会话未绑定真实 BOT，禁止写入 bot 作用域",
    };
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
