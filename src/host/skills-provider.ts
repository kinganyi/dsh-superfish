/**
 * DSH 0.4 Native `ctx.skills` Provider Bridge (`src/host/skills-provider.ts`).
 *
 * Dynamically projects every valid, effectively-published SuperFish `sf_functions` entry into
 * DSH's native `SkillRegistry` (`ctx.skills.registerProvider`), SCOPED TO THE CALLING SESSION'S
 * BOT (P0-10 / SEC-T09):
 *
 *   - `list(options)` / `get(candidate, options)` resolve the current session from the borrowed
 *     DSH `SkillViewOptions` (`options.scope` is the live Agent; `scope.session.id` / `scope.id`
 *     is the DSH session id — the DSH contract has no `sessionId` option field).
 *   - session → `sf_sessions.bot_id` → active mounts ∩ published functions (+ published current
 *     revision) → only those function ids/slugs are exposed.
 *   - unbound session / no session row → active flagship agent BOT's mounts ONLY; no flagship →
 *     empty (never "all published functions").
 *   - `get` re-checks the same allowance, so naming an unmounted function directly is refused.
 *   - `deps.controlDb` (optional) enables the exact SQLite bot-skill-filter read port; without
 *     it the same pure filter runs on an engine-backed read port (both paths share the logic in
 *     `src/app/bot-skill-filter.ts`).
 *   - `deps.resolveSessionBotId` remains an optional override (options → bot id) for hosts/tests.
 *
 * `EffectsOutbox('invalidate_skills')` -> `control.invalidate()` so publishing, updating, mounting,
 * unmounting or circuit-breaking a function clears DSH's collect cache live.
 *
 * Hard DSH resilience guard (`packages/skill/skill/src/index.ts` `validateCandidate`):
 *   Host `validateCandidate` runs OUTSIDE the provider `try/catch`, so a single invalid
 *   candidate would crash the entire host `ctx.skills.list()`. Therefore we strictly filter
 *   out any non-kebab-case `slug` and enforce a guaranteed non-empty `description`, and keep
 *   `VALID_SKILL_NAME_RE` exported/unchanged.
 */
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import {
  createBotSkillFilter,
  createSqliteBotSkillReadPort,
  emptyBotSkillAllowance,
  type BotSkillAllowance,
  type BotSkillFilterDb,
  type BotSkillIdentity,
  type BotSkillReadPort,
  type SkillMountRow,
} from "../app/bot-skill-filter.ts";
import {
  renderFunctionAsSkillMarkdown,
  type FunctionDetailView,
} from "../domain/bots-functions.ts";
import type { EngineForRuntime } from "../domain/engine.ts";
import { safeService, type HostContextLike } from "./host-ctx.ts";

export interface DshSkillCandidate {
  readonly name: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
  readonly source: string;
  readonly provider: string;
  readonly rank: number;
  readonly locator: unknown;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DshSkillDefinition {
  readonly name: string;
  readonly description: string;
  readonly whenToUse?: string;
  readonly invocation: { readonly modelInvocable: boolean; readonly userInvocable: boolean };
  readonly source: string;
  readonly provider: string;
  readonly content: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface DshSkillProviderControl {
  readonly signal: AbortSignal;
  readonly invalidate: () => void;
}

export interface DshSkillsServiceLike {
  registerProvider?(
    create: (control: DshSkillProviderControl) => {
      readonly name: string;
      readonly list: (options?: unknown) => Promise<readonly DshSkillCandidate[]>;
      readonly get: (candidate: DshSkillCandidate, options?: unknown) => Promise<DshSkillDefinition | undefined>;
    },
  ): () => void;
}

export interface SuperfishSkillsProviderDeps {
  readonly ctx: HostContextLike;
  readonly engine: EngineForRuntime;
  readonly outbox: EffectsOutbox;
  /**
   * Optional narrow read-only control DB. When supplied the provider resolves sessions, BOTs and
   * mount publication state through `createSqliteBotSkillReadPort`; otherwise it uses the
   * engine-backed read port below with identical filter semantics.
   */
  readonly controlDb?: BotSkillFilterDb;
  /**
   * Optional override mapping borrowed DSH `SkillViewOptions` to a BOT id. `null` falls back to
   * the flagship-default rule; a thrown error fails closed (empty list). Omit to use the default
   * bot-skill-filter resolution.
   */
  readonly resolveSessionBotId?: (options: unknown) => string | null | Promise<string | null>;
}

export const SUPERFISH_SKILL_PROVIDER_NAME = "superfish-functions";
export const SUPERFISH_SKILL_RANK = 350;
export const VALID_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function skillUsageHint(fn: Pick<FunctionDetailView, "covers" | "doesNotCover">): string | undefined {
  const compact = (items: readonly string[]) => {
    const text = items.join("、").replace(/\s+/g, " ").trim();
    const points = Array.from(text);
    return points.length > 160 ? points.slice(0, 159).join("") + "…" : text;
  };
  return [
    fn.covers?.length ? `适用于：${compact(fn.covers)}` : "",
    fn.doesNotCover?.length ? `不含：${compact(fn.doesNotCover)}` : "",
  ].filter(Boolean).join("。") || undefined;
}

function safeSkillDescription(fn: Pick<FunctionDetailView, "summary" | "name" | "slug">): string {
  const s = typeof fn.summary === "string" ? fn.summary.trim() : "";
  if (s.length > 0) return s;
  const n = typeof fn.name === "string" ? fn.name.trim() : "";
  if (n.length > 0) return n;
  return fn.slug.trim();
}

/**
 * Engine-backed `BotSkillReadPort` (default when no `controlDb` is injected).
 * Only uses methods available on `EngineForRuntime`:
 *   - `getSessionByHostId` (root sessions 'dsh', spawned children 'subagent'),
 *   - `listBots` / `getBotDetail` (active mounts incl. `status`),
 *   - `listPublishedFunctionsForSkills` (published details + revisions for current-revision status).
 * A missing BOT / failed engine call yields null/[] — the filter then fails closed.
 */
export function createEngineBotSkillReadPort(engine: EngineForRuntime): BotSkillReadPort {
  return {
    lookupSessionBotId(hostSessionId: string): string | null {
      const id = typeof hostSessionId === "string" ? hostSessionId.trim() : "";
      if (!id) return null;
      for (const host of ["dsh", "subagent"] as const) {
        try {
          const res = engine.getSessionByHostId(host, id);
          if (res.ok && res.data && typeof res.data.botId === "string" && res.data.botId.trim().length > 0) {
            return res.data.botId.trim();
          }
        } catch {
          /* try the next host; a failed lookup must not degrade to global exposure */
        }
      }
      return null;
    },
    lookupFlagshipBotId(): string | null {
      try {
        const res = engine.listBots();
        if (!res.ok) return null;
        const flagship = res.data.find((b) => b.isFlagship && b.status === "active" && b.kind === "agent");
        return flagship ? flagship.botId : null;
      } catch {
        return null;
      }
    },
    lookupBot(botId: string): BotSkillIdentity | null {
      try {
        const res = engine.getBotDetail(botId);
        if (!res.ok || !res.data) return null;
        const b = res.data;
        return { botId: b.botId, name: b.name, status: b.status, kind: b.kind, isFlagship: b.isFlagship };
      } catch {
        return null;
      }
    },
    listActiveMounts(botId: string): readonly SkillMountRow[] {
      try {
        const botRes = engine.getBotDetail(botId);
        if (!botRes.ok || !botRes.data) return [];
        const publishedRes = engine.listPublishedFunctionsForSkills();
        const published = publishedRes.ok ? publishedRes.data : [];
        const detailById = new Map(published.map((fn) => [fn.functionId, fn]));
        const rows: SkillMountRow[] = [];
        for (const m of botRes.data.mountedFunctions) {
          const detail = detailById.get(m.functionId);
          let revisionStatus: string | null = null;
          let currentRevisionId: string | null = null;
          if (detail) {
            currentRevisionId = detail.currentRevisionId ?? null;
            const rev = (detail.revisions ?? []).find((r) => r.revisionId === currentRevisionId);
            revisionStatus = rev ? rev.status : null;
          }
          rows.push({
            functionId: m.functionId,
            slug: m.slug,
            functionStatus: m.status,
            currentRevisionId,
            revisionStatus,
            revision: m.revision,
          });
        }
        return rows;
      } catch {
        return [];
      }
    },
  };
}

/** True only when the detail's status AND its current revision are both `published`. */
function detailEffectivelyPublished(fn: FunctionDetailView): boolean {
  if (fn.status !== "published") return false;
  const currentRevisionId = typeof fn.currentRevisionId === "string" ? fn.currentRevisionId.trim() : "";
  if (currentRevisionId.length === 0) return false;
  const current = (fn.revisions ?? []).find((r) => r.revisionId === currentRevisionId);
  return current?.status === "published";
}

export function installSuperfishSkillsProvider(deps: SuperfishSkillsProviderDeps): () => void {
  const skills = safeService<DshSkillsServiceLike>(deps.ctx, "skills");
  if (!skills || typeof skills.registerProvider !== "function") {
    return () => {};
  }

  const readPort: BotSkillReadPort = deps.controlDb
    ? createSqliteBotSkillReadPort(deps.controlDb)
    : createEngineBotSkillReadPort(deps.engine);
  const botFilter = createBotSkillFilter({
    port: readPort,
    ...(deps.resolveSessionBotId ? { resolveSessionBotId: deps.resolveSessionBotId } : {}),
  });

  let invalidateFn: (() => void) | null = null;

  const undoProvider = skills.registerProvider((control) => {
    invalidateFn = control.invalidate;

    const allowanceFor = async (options: unknown): Promise<BotSkillAllowance> => {
      try {
        return await botFilter.allowanceForOptions(options);
      } catch {
        // Any filter failure is fail-closed: no SuperFish custom skills rather than a global dump.
        return emptyBotSkillAllowance(null, null, "none");
      }
    };

    const candidateMetadata = (
      fn: FunctionDetailView,
      allowance: BotSkillAllowance,
    ): Readonly<Record<string, unknown>> => ({
      functionId: fn.functionId,
      revisionId: fn.currentRevisionId,
      level: fn.level,
      revision: fn.revision,
      stepCount: fn.steps.length,
      // Per-partner cache partition inputs: A's filtered result can never be reused for B.
      botId: allowance.botId,
      mountVersion: allowance.mountVersion,
      cacheKey: allowance.cacheKey,
    });

    return {
      name: SUPERFISH_SKILL_PROVIDER_NAME,
      async list(options?: unknown): Promise<readonly DshSkillCandidate[]> {
        if (control.signal.aborted) return [];
        const allowance = await allowanceFor(options);
        if (allowance.allowedFunctionIds.length === 0) return [];
        const res = deps.engine.listPublishedFunctionsForSkills();
        if (!res.ok) return [];
        const allowed = new Set(allowance.allowedFunctionIds);
        const candidates: DshSkillCandidate[] = [];
        for (const fn of res.data) {
          // Per-partner mount filter: only functions effectively mounted to the session's BOT.
          if (!allowed.has(fn.functionId)) continue;
          if (!detailEffectivelyPublished(fn)) continue;
          const slug = typeof fn.slug === "string" ? fn.slug.trim() : "";
          if (!VALID_SKILL_NAME_RE.test(slug)) continue;
          const description = safeSkillDescription(fn);
          if (description.length === 0) continue;
          const whenToUse = skillUsageHint(fn);
          candidates.push({
            name: slug,
            description,
            ...(whenToUse ? { whenToUse } : {}),
            invocation: { modelInvocable: true, userInvocable: true },
            source: "custom",
            provider: SUPERFISH_SKILL_PROVIDER_NAME,
            rank: SUPERFISH_SKILL_RANK,
            locator: { functionId: fn.functionId, revision: fn.revision, revisionId: fn.currentRevisionId },
            metadata: candidateMetadata(fn, allowance),
          });
        }
        return candidates;
      },
      async get(candidate: DshSkillCandidate, options?: unknown): Promise<DshSkillDefinition | undefined> {
        if (control.signal.aborted) return undefined;
        if (candidate === null || typeof candidate !== "object") return undefined;
        const loc = (candidate as { readonly locator?: unknown }).locator;
        const locFunctionId =
          loc !== null && typeof loc === "object" && typeof (loc as { readonly functionId?: unknown }).functionId === "string"
            ? ((loc as { readonly functionId: string }).functionId).trim()
            : "";
        const candidateName = typeof candidate.name === "string" ? candidate.name.trim() : "";
        const key = locFunctionId.length > 0 ? locFunctionId : candidateName;
        if (!key) return undefined;

        const allowance = await allowanceFor(options);
        if (allowance.allowedFunctionIds.length === 0) return undefined;
        const res = deps.engine.getFunctionDetail(key);
        if (!res.ok) return undefined;
        const fn = res.data;
        if (fn.status !== "published" || !detailEffectivelyPublished(fn)) return undefined;
        // Re-verify the mounting BOT's allowance against the resolved function id (never trust a
        // forged candidate locator/name to load a function that is not mounted to this partner).
        if (!allowance.allowedFunctionIds.includes(fn.functionId)) return undefined;
        const slug = typeof fn.slug === "string" ? fn.slug.trim() : "";
        if (!VALID_SKILL_NAME_RE.test(slug)) return undefined;
        const description = safeSkillDescription(fn);
        if (description.length === 0) return undefined;
        const whenToUse = skillUsageHint(fn);
        return {
          name: slug,
          description,
          ...(whenToUse ? { whenToUse } : {}),
          invocation: { modelInvocable: true, userInvocable: true },
          source: "custom",
          provider: SUPERFISH_SKILL_PROVIDER_NAME,
          content: renderFunctionAsSkillMarkdown(fn),
          metadata: candidateMetadata(fn, allowance),
        };
      },
    };
  });

  const undoOutbox = deps.outbox.on("invalidate_skills", () => {
    if (invalidateFn) invalidateFn();
  });

  return () => {
    invalidateFn = null;
    try {
      undoOutbox();
    } catch {
      /* ignore */
    }
    try {
      undoProvider();
    } catch {
      /* ignore */
    }
  };
}
