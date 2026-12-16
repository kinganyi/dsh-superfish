/**
 * DSH 0.3.0-alpha.1 Native `ctx.skills` Provider Bridge (`src/host/skills-provider.ts`).
 *
 * Dynamically projects every valid `status === 'published'` SuperFish `sf_functions` entry
 * into DSH's native `SkillRegistry` (`ctx.skills.registerProvider`), and wires
 * `EffectsOutbox('invalidate_skills')` -> `control.invalidate()` so publishing,
 * updating, or circuit-breaking a function updates DSH's skill catalog live!
 *
 * Hard DSH 0.3.0-alpha.1 Resilience Guard (`packages/skill/skill/src/index.ts:627-642`):
 *   Host `validateCandidate` runs OUTSIDE the provider `try/catch`, so a single invalid
 *   candidate would crash the entire host `ctx.skills.list()`. Therefore we strictly filter
 *   out any non-kebab-case `slug` and enforce a guaranteed non-empty `description`.
 */
import type { EffectsOutbox } from "../app/effects-outbox.ts";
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

export const SUPERFISH_SKILL_PROVIDER_NAME = "superfish-functions";
export const SUPERFISH_SKILL_RANK = 350;
export const VALID_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function safeSkillDescription(fn: Pick<FunctionDetailView, "summary" | "name" | "slug">): string {
  const s = typeof fn.summary === "string" ? fn.summary.trim() : "";
  if (s.length > 0) return s;
  const n = typeof fn.name === "string" ? fn.name.trim() : "";
  if (n.length > 0) return n;
  return fn.slug.trim();
}

export function installSuperfishSkillsProvider(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForRuntime;
  readonly outbox: EffectsOutbox;
}): () => void {
  const skills = safeService<DshSkillsServiceLike>(deps.ctx, "skills");
  if (!skills || typeof skills.registerProvider !== "function") {
    return () => {};
  }

  let invalidateFn: (() => void) | null = null;

  const undoProvider = skills.registerProvider((control) => {
    invalidateFn = control.invalidate;
    return {
      name: SUPERFISH_SKILL_PROVIDER_NAME,
      async list(): Promise<readonly DshSkillCandidate[]> {
        if (control.signal.aborted) return [];
        const res = deps.engine.listPublishedFunctionsForSkills();
        if (!res.ok) return [];
        const candidates: DshSkillCandidate[] = [];
        for (const fn of res.data) {
          const slug = typeof fn.slug === "string" ? fn.slug.trim() : "";
          if (!VALID_SKILL_NAME_RE.test(slug)) continue;
          const description = safeSkillDescription(fn);
          if (description.length === 0) continue;
          const whenToUse = fn.covers.length > 0 ? `适用于：${fn.covers.join("、")}` : undefined;
          candidates.push({
            name: slug,
            description,
            ...(whenToUse ? { whenToUse } : {}),
            invocation: { modelInvocable: true, userInvocable: true },
            source: "custom",
            provider: SUPERFISH_SKILL_PROVIDER_NAME,
            rank: SUPERFISH_SKILL_RANK,
            locator: { functionId: fn.functionId, revision: fn.revision, revisionId: fn.currentRevisionId },
            metadata: {
              functionId: fn.functionId,
              revisionId: fn.currentRevisionId,
              level: fn.level,
              revision: fn.revision,
              stepCount: fn.steps.length,
            },
          });
        }
        return candidates;
      },
      async get(candidate: DshSkillCandidate): Promise<DshSkillDefinition | undefined> {
        if (control.signal.aborted) return undefined;
        const loc = candidate.locator as { readonly functionId?: string } | null;
        const key = loc?.functionId ?? candidate.name;
        const res = deps.engine.getFunctionDetail(key);
        if (!res.ok || res.data.status !== "published") return undefined;
        const fn = res.data;
        const slug = typeof fn.slug === "string" ? fn.slug.trim() : "";
        if (!VALID_SKILL_NAME_RE.test(slug)) return undefined;
        const description = safeSkillDescription(fn);
        if (description.length === 0) return undefined;
        const whenToUse = fn.covers.length > 0 ? `适用于：${fn.covers.join("、")}` : undefined;
        return {
          name: slug,
          description,
          ...(whenToUse ? { whenToUse } : {}),
          invocation: { modelInvocable: true, userInvocable: true },
          source: "custom",
          provider: SUPERFISH_SKILL_PROVIDER_NAME,
          content: renderFunctionAsSkillMarkdown(fn),
          metadata: {
            functionId: fn.functionId,
            revisionId: fn.currentRevisionId,
            level: fn.level,
            revision: fn.revision,
            stepCount: fn.steps.length,
          },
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
