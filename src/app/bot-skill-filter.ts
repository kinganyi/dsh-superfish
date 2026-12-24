/**
 * P0-10 (SEC-T09) — per-partner dynamic skill exposure filter (`src/app/bot-skill-filter.ts`).
 *
 * DSH 0.4 resolves a session's skill catalog with `ctx.skills.list({ scope: agent, ... })` /
 * `ctx.skills.get(name, { scope: agent, ... })`. A provider receives that borrowed
 * `SkillViewOptions` object unchanged, so the live `Agent` is available at `options.scope`;
 * the DSH session id is `scope.session.id` (and the public `Agent.id` face is the same id).
 * The DSH contract has NO `sessionId` field on lookup options — the scope handle is the only
 * session identity a provider can read (packages/skill/skill/src/index.ts 110-138 + 594-599).
 *
 * This module turns "session → bound BOT → active mounts ∩ published functions" into a
 * deterministic, read-only decision shared by the SuperFish `ctx.skills` provider, the
 * SEC-T09 verification script and the unit tests. It never writes.
 *
 * Resolution rules (fail closed — never degrade to "all published functions"):
 *  - A session row bound to a BOT → that BOT's active mounts (`unmounted_at IS NULL`).
 *  - No session row / unbound BOT id / missing BOT row → the ACTIVE flagship agent BOT only
 *    (`is_flagship = 1 AND status = 'active' AND kind = 'agent'`). Unlike `getFlagshipBot()` this
 *    deliberately does NOT fall back to "first active agent BOT".
 *  - No active flagship agent BOT → the empty set (no SuperFish custom skills are exposed).
 *  - A mount is effective only when BOTH `sf_functions.status = 'published'` AND the current
 *    revision (`sf_functions.current_revision_id` → `sf_function_revisions.status`) is
 *    `'published'`. Legacy non-published mount rows are kept for history/views/fingerprinting
 *    but are never exposed through `ctx.skills`.
 *  - `PUBLIC_SKILL_ALLOWLIST` is the explicit allowlist for skills that are public regardless of
 *    mounts. It is intentionally EMPTY in P0: DSH built-ins are served by DSH's own providers and
 *    no SuperFish custom skill is declared public today (keeping it empty preserves fail-closed).
 *
 * Caching note (DSH `SkillRegistry.collect`, packages/skill/skill/src/index.ts:552-584):
 * DSH's collect cache key is `{cwd, scopes: scopeChain ids, revision}` — each live Agent scope
 * object gets its own cache entry, so partner A's filtered list is never served to partner B.
 * Unscoped lookups (no `scope`, e.g. the global layer) always resolve to the flagship-default
 * allowance above, never to a session's list. Every mount/unmount/publish/unpublish through the
 * engine emits `invalidate_skills` → `control.invalidate()` clears that cache. The candidate
 * metadata additionally carries `botId` / `mountVersion` / `cacheKey` so any outer cache layer
 * can partition by `botId + mountVersion`.
 */
import { sha256Hex } from "../domain/hashing.ts";

/** Explicit public allowlist reserved for mount-independent public SuperFish skills. Empty = fail closed. */
export const PUBLIC_SKILL_ALLOWLIST: readonly string[] = Object.freeze([]);

/** One active mount row of a BOT, joined with the Function + its current-revision publication state. */
export interface SkillMountRow {
  readonly functionId: string;
  readonly slug: string;
  readonly functionStatus: string;
  readonly currentRevisionId: string | null;
  readonly revisionStatus: string | null;
  readonly revision: number;
}

/** Minimal BOT identity read by the filter. */
export interface BotSkillIdentity {
  readonly botId: string;
  readonly name: string;
  readonly status: string;
  readonly kind: string;
  readonly isFlagship: boolean;
}

/** Narrow read-only lookup port consumed by the filter (SQLite or engine-backed implementation). */
export interface BotSkillReadPort {
  /** DSH host session id (`scope.session.id` / `scope.id`) → bound bot id, or null when unknown. */
  lookupSessionBotId(hostSessionId: string): string | null;
  /** Active flagship agent BOT id, or null when there is none (never "first active bot"). */
  lookupFlagshipBotId(): string | null;
  /** BOT identity row, or null when the id does not exist. */
  lookupBot(botId: string): BotSkillIdentity | null;
  /** Active mounts of a BOT joined with the Function + current-revision publication state. */
  listActiveMounts(botId: string): readonly SkillMountRow[];
}

/** Narrow read-only SQLite shape (SqliteStorage.controlDb / node:sqlite DatabaseSync compatible). */
export interface BotSkillFilterDb {
  prepare(sql: string): {
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Array<Record<string, unknown>>;
  };
}

export type BotSkillResolution = "session" | "flagship_fallback" | "none";

/** Result of resolving the skill allowance for one lookup. Pure data, safe to inspect in tests/logs. */
export interface BotSkillAllowance {
  /** Effective BOT id, or null when nothing may be exposed. */
  readonly botId: string | null;
  readonly botName: string | null;
  readonly botStatus: string | null;
  /** How the effective BOT was chosen. */
  readonly resolution: BotSkillResolution;
  /** Whether a session row (not the flagship fallback) supplied the BOT. */
  readonly sessionMatched: boolean;
  /** Function ids allowed through the SuperFish skills provider (active mount + published function + published current revision). */
  readonly allowedFunctionIds: readonly string[];
  /** Slugs paired with allowedFunctionIds (same order). */
  readonly allowedSlugs: readonly string[];
  /** Every active mount of the effective BOT including non-published legacy rows (diagnostics + fingerprint). */
  readonly mounts: readonly SkillMountRow[];
  /** Deterministic fingerprint over all active mounts + publication state (changes on mount/unmount/publish/unpublish/revision switch). */
  readonly mountVersion: string;
  /** Cache key combining BOT identity and mount version — never share across partners. */
  readonly cacheKey: string;
}

function cleanText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const EMPTY_MOUNT_VERSION = "empty";

/** Pure: a mount is exposed iff both the Function and its current revision are published. */
export function isEffectiveSkillMount(
  row: Pick<SkillMountRow, "functionStatus" | "revisionStatus">,
): boolean {
  return row.functionStatus === "published" && row.revisionStatus === "published";
}

/** Pure: deterministic fingerprint over sorted active mounts (publication state + current revision included). */
export function computeMountVersion(rows: readonly SkillMountRow[]): string {
  const canonical = [...rows]
    .map((row) =>
      [
        row.functionId,
        row.slug,
        row.functionStatus,
        row.currentRevisionId ?? "",
        row.revisionStatus ?? "",
        String(row.revision),
      ].join("|"),
    )
    .sort((a, b) => a.localeCompare(b))
    .join("\n");
  return sha256Hex(`sf-bot-skill-mounts/v1\n${canonical}`).slice(0, 16);
}

/** Pure: cache key carrying BOT identity + mount version so two partners can never share a cache entry. */
export function buildSkillCacheKey(botId: string | null, mountVersion: string): string {
  return `sf-skills/v1:${botId ?? "none"}:${mountVersion || EMPTY_MOUNT_VERSION}`;
}

/** Pure: empty, fail-closed allowance. */
export function emptyBotSkillAllowance(
  botId: string | null = null,
  botName: string | null = null,
  resolution: BotSkillResolution = "none",
): BotSkillAllowance {
  return {
    botId,
    botName,
    botStatus: null,
    resolution,
    sessionMatched: false,
    allowedFunctionIds: [],
    allowedSlugs: [],
    mounts: [],
    mountVersion: EMPTY_MOUNT_VERSION,
    cacheKey: buildSkillCacheKey(botId, EMPTY_MOUNT_VERSION),
  };
}

/** Pure: assemble an allowance from the effective BOT identity + its active mount rows. */
export function buildBotSkillAllowance(input: {
  readonly botId: string | null;
  readonly botName?: string | null;
  readonly botStatus?: string | null;
  readonly resolution?: BotSkillResolution;
  readonly sessionMatched?: boolean;
  readonly mounts: readonly SkillMountRow[];
}): BotSkillAllowance {
  const botId = cleanText(input.botId);
  if (!botId) return emptyBotSkillAllowance(null, null, "none");
  const rows = [...input.mounts].sort((a, b) => a.functionId.localeCompare(b.functionId));
  const effective = rows.filter(isEffectiveSkillMount);
  const mountVersion = computeMountVersion(rows);
  const allowedFunctionIds: string[] = [];
  const allowedSlugs: string[] = [];
  const seenIds = new Set<string>();
  for (const row of effective) {
    if (seenIds.has(row.functionId)) continue;
    seenIds.add(row.functionId);
    allowedFunctionIds.push(row.functionId);
    allowedSlugs.push(row.slug);
  }
  return {
    botId,
    botName: cleanText(input.botName),
    botStatus: cleanText(input.botStatus),
    resolution: input.resolution ?? "session",
    sessionMatched: input.sessionMatched === true,
    allowedFunctionIds,
    allowedSlugs,
    mounts: rows,
    mountVersion,
    cacheKey: buildSkillCacheKey(botId, mountVersion),
  };
}

/**
 * Pure: extract the DSH session id from the borrowed `SkillViewOptions`.
 * DSH 0.4 `SkillViewOptions.scope` is the live Agent (`scope.session.id`; public `scope.id` is the
 * same SessionId). Unknown / absent shapes return null (fail closed — unbound lookups then use
 * only the flagship-default rule, never a global dump).
 */
export function extractHostSessionIdFromSkillOptions(options: unknown): string | null {
  if (options === null || typeof options !== "object") return null;
  const scope = (options as { readonly scope?: unknown }).scope;
  if (scope === null || typeof scope !== "object") return null;
  const session = (scope as { readonly session?: unknown }).session;
  if (session !== null && typeof session === "object") {
    const id = cleanText((session as { readonly id?: unknown }).id);
    if (id) return id;
  }
  return cleanText((scope as { readonly id?: unknown }).id);
}

/** SQLite-backed read port for the filter (production control DB + verification sandbox DBs). */
export function createSqliteBotSkillReadPort(db: BotSkillFilterDb): BotSkillReadPort {
  return {
    lookupSessionBotId(hostSessionId: string): string | null {
      const key = cleanText(hostSessionId);
      if (!key) return null;
      // session_id is unique per (host, session_id): root sessions are 'dsh', spawned children 'subagent'.
      const row = db
        .prepare(
          `SELECT bot_id FROM sf_sessions
            WHERE session_id = ?
            ORDER BY CASE host WHEN 'dsh' THEN 0 WHEN 'subagent' THEN 1 ELSE 2 END,
                     COALESCE(last_seen_at, opened_at) DESC
            LIMIT 1`,
        )
        .get(key);
      return row ? cleanText(row.bot_id) : null;
    },
    lookupFlagshipBotId(): string | null {
      const row = db
        .prepare(
          "SELECT bot_id FROM sf_bots WHERE is_flagship = 1 AND status = 'active' AND kind = 'agent' LIMIT 1",
        )
        .get();
      return row ? cleanText(row.bot_id) : null;
    },
    lookupBot(botId: string): BotSkillIdentity | null {
      const key = cleanText(botId);
      if (!key) return null;
      const row = db
        .prepare("SELECT bot_id, name, status, kind, is_flagship FROM sf_bots WHERE bot_id = ?")
        .get(key);
      if (!row) return null;
      return {
        botId: String(row.bot_id),
        name: String(row.name ?? ""),
        status: String(row.status ?? ""),
        kind: String(row.kind ?? ""),
        isFlagship: Number(row.is_flagship ?? 0) === 1,
      };
    },
    listActiveMounts(botId: string): readonly SkillMountRow[] {
      const key = cleanText(botId);
      if (!key) return [];
      const rows = db
        .prepare(
          `SELECT bf.function_id AS function_id,
                  f.slug AS slug,
                  f.status AS function_status,
                  f.current_revision_id AS current_revision_id,
                  f.revision AS revision,
                  r.status AS revision_status
             FROM sf_bot_functions bf
             JOIN sf_functions f ON f.function_id = bf.function_id
             LEFT JOIN sf_function_revisions r ON r.revision_id = f.current_revision_id
            WHERE bf.bot_id = ? AND bf.unmounted_at IS NULL
            ORDER BY bf.function_id ASC`,
        )
        .all(key);
      return rows.map((row) => ({
        functionId: String(row.function_id),
        slug: String(row.slug ?? ""),
        functionStatus: String(row.function_status ?? ""),
        currentRevisionId: cleanText(row.current_revision_id),
        revisionStatus: cleanText(row.revision_status),
        revision: Number(row.revision ?? 0),
      }));
    },
  };
}

export interface BotSkillFilter {
  readonly port: BotSkillReadPort;
  /** Allowance for an explicitly named BOT (null/unknown BOT → fail-closed empty). */
  allowanceForBot(
    botId: string | null | undefined,
    extra?: { readonly resolution?: BotSkillResolution; readonly sessionMatched?: boolean },
  ): BotSkillAllowance;
  /** Allowance for a DSH host session id; unknown session falls back to the flagship default only. */
  allowanceForSession(hostSessionId: string | null | undefined): BotSkillAllowance;
  /** Resolve the effective BOT identity for borrowed DSH SkillViewOptions. */
  resolveEffectiveBot(options: unknown): Promise<{
    readonly botId: string | null;
    readonly botName: string | null;
    readonly resolution: BotSkillResolution;
    readonly sessionMatched: boolean;
  }>;
  /** Full allowance for borrowed DSH SkillViewOptions. */
  allowanceForOptions(options: unknown): Promise<BotSkillAllowance>;
  /** `(options: unknown) => Promise<string | null>` resolver compatible with `installSuperfishSkillsProvider` deps. */
  resolveSessionBotId(options: unknown): Promise<string | null>;
}

/**
 * Factory for the per-partner skill filter.
 *
 * `resolveSessionBotId` is an optional host-injected override mapping the borrowed DSH
 * `SkillViewOptions` to a BOT id (`null` → normal flagship fallback; throw → fail-closed empty).
 */
export function createBotSkillFilter(options: {
  readonly port: BotSkillReadPort;
  readonly resolveSessionBotId?: (options: unknown) => string | null | Promise<string | null>;
}): BotSkillFilter {
  const port = options.port;
  const override = options.resolveSessionBotId;

  const allowanceForBot = (
    botId: string | null | undefined,
    extra?: { readonly resolution?: BotSkillResolution; readonly sessionMatched?: boolean },
  ): BotSkillAllowance => {
    const id = cleanText(botId);
    if (!id) return emptyBotSkillAllowance(null, null, "none");
    const bot = port.lookupBot(id);
    if (!bot) {
      // Bound id that does not resolve to an existing BOT: fail closed, keep identity for diagnostics.
      return {
        ...emptyBotSkillAllowance(id, null, extra?.resolution ?? "session"),
        sessionMatched: extra?.sessionMatched === true,
      };
    }
    return buildBotSkillAllowance({
      botId: id,
      botName: bot.name,
      botStatus: bot.status,
      resolution: extra?.resolution ?? "session",
      sessionMatched: extra?.sessionMatched === true,
      mounts: port.listActiveMounts(id),
    });
  };

  const allowanceForSession = (hostSessionId: string | null | undefined): BotSkillAllowance => {
    const sid = cleanText(hostSessionId);
    const bound = sid ? port.lookupSessionBotId(sid) : null;
    if (bound) return allowanceForBot(bound, { resolution: "session", sessionMatched: true });
    const flagshipId = port.lookupFlagshipBotId();
    if (flagshipId) {
      return allowanceForBot(flagshipId, { resolution: "flagship_fallback", sessionMatched: false });
    }
    return emptyBotSkillAllowance(null, null, "none");
  };

  const resolveEffectiveBot = async (opts: unknown) => {
    if (override) {
      let overrideId: string | null = null;
      try {
        overrideId = cleanText(await override(opts));
      } catch {
        // A failing resolver is not "unbound": fail closed with the empty set.
        return { botId: null, botName: null, resolution: "none" as BotSkillResolution, sessionMatched: false };
      }
      if (overrideId) {
        const bot = port.lookupBot(overrideId);
        return {
          botId: overrideId,
          botName: bot?.name ?? null,
          resolution: "session" as BotSkillResolution,
          sessionMatched: true,
        };
      }
      const flagshipId = port.lookupFlagshipBotId();
      if (flagshipId) {
        const bot = port.lookupBot(flagshipId);
        return {
          botId: flagshipId,
          botName: bot?.name ?? null,
          resolution: "flagship_fallback" as BotSkillResolution,
          sessionMatched: false,
        };
      }
      return { botId: null, botName: null, resolution: "none" as BotSkillResolution, sessionMatched: false };
    }

    const sid = extractHostSessionIdFromSkillOptions(opts);
    const bound = sid ? port.lookupSessionBotId(sid) : null;
    if (bound) {
      const bot = port.lookupBot(bound);
      return {
        botId: bound,
        botName: bot?.name ?? null,
        resolution: "session" as BotSkillResolution,
        sessionMatched: true,
      };
    }
    const flagshipId = port.lookupFlagshipBotId();
    if (flagshipId) {
      const bot = port.lookupBot(flagshipId);
      return {
        botId: flagshipId,
        botName: bot?.name ?? null,
        resolution: "flagship_fallback" as BotSkillResolution,
        sessionMatched: false,
      };
    }
    return { botId: null, botName: null, resolution: "none" as BotSkillResolution, sessionMatched: false };
  };

  const allowanceForOptions = async (opts: unknown): Promise<BotSkillAllowance> => {
    const eff = await resolveEffectiveBot(opts);
    if (!eff.botId) return emptyBotSkillAllowance(null, null, "none");
    return allowanceForBot(eff.botId, { resolution: eff.resolution, sessionMatched: eff.sessionMatched });
  };

  return {
    port,
    allowanceForBot,
    allowanceForSession,
    resolveEffectiveBot,
    allowanceForOptions,
    resolveSessionBotId: async (opts: unknown) => (await resolveEffectiveBot(opts)).botId,
  };
}
