/**
 * DSH 0.3.0-alpha.1 Native `ctx.skills` Provider Bridge (`src/host/skills-provider.ts`).
 *
 * Dynamically projects every `status === 'published'` SuperFish `sf_functions` entry
 * into DSH's native `SkillRegistry` (`ctx.skills.registerProvider`), and wires
 * `EffectsOutbox('invalidate_skills')` -> `control.invalidate()` so publishing,
 * updating, or circuit-breaking a function updates DSH's skill catalog live!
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
        return res.data.map((fn: FunctionDetailView): DshSkillCandidate => ({
          name: fn.slug,
          description: fn.summary,
          whenToUse: fn.covers.length > 0 ? `适用于：${fn.covers.join("、")}` : undefined,
          invocation: { modelInvocable: true, userInvocable: true },
          source: "custom",
          provider: SUPERFISH_SKILL_PROVIDER_NAME,
          rank: SUPERFISH_SKILL_RANK,
          locator: { functionId: fn.functionId, revision: fn.revision },
          metadata: {
            functionId: fn.functionId,
            level: fn.level,
            revision: fn.revision,
            stepCount: fn.steps.length,
          },
        }));
      },
      async get(candidate: DshSkillCandidate): Promise<DshSkillDefinition | undefined> {
        if (control.signal.aborted) return undefined;
        const loc = candidate.locator as { readonly functionId?: string } | null;
        const key = loc?.functionId ?? candidate.name;
        const res = deps.engine.getFunctionDetail(key);
        if (!res.ok || res.data.status !== "published") return undefined;
        const fn = res.data;
        return {
          name: fn.slug,
          description: fn.summary,
          whenToUse: fn.covers.length > 0 ? `适用于：${fn.covers.join("、")}` : undefined,
          invocation: { modelInvocable: true, userInvocable: true },
          source: "custom",
          provider: SUPERFISH_SKILL_PROVIDER_NAME,
          content: renderFunctionAsSkillMarkdown(fn),
          metadata: {
            functionId: fn.functionId,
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
    try { undoOutbox(); } catch { /* ignore */ }
    try { undoProvider(); } catch { /* ignore */ }
  };
}
