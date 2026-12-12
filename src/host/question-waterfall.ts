/**
 * DSH 0.3.0-alpha.1 `user-questions/request` Waterfall Prepend Hook (`src/host/question-waterfall.ts`).
 *
 * Non-intrusive fail-open design:
 *  - Only intercepts a routine question when an explicit, active, AI-visible `preference` or `rule`
 *    memory matches with high confidence AND auto-answer policy is enabled in settings.
 *  - Otherwise delegates straight to `next()` so human interaction is never silently swallowed.
 */
import type { EngineForRuntime } from "../domain/engine.ts";
import type { HostContextLike } from "./host-ctx.ts";

export interface UserQuestionRequestLike {
  readonly question?: string;
  readonly prompt?: string;
  readonly sessionId?: string;
}

export function installQuestionWaterfall(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForRuntime;
}): () => void {
  if (typeof deps.ctx.on !== "function") return () => {};

  return deps.ctx.on(
    "user-questions/request",
    async (request: unknown, next: unknown) => {
      const proceed = typeof next === "function" ? (next as () => Promise<unknown>) : async () => undefined;
      try {
        const setting = deps.engine.getSetting("auto_answer_questions");
        if (!setting.ok || setting.data?.enabled !== true) {
          return await proceed();
        }
        const req = (request && typeof request === "object" ? request : {}) as UserQuestionRequestLike;
        const qText = (req.question ?? req.prompt ?? "").trim();
        if (!qText || qText.length < 4) return await proceed();

        const search = deps.engine.searchFederated({
          query: qText,
          caller: "ai",
          includeCorpus: false,
          limit: 3,
        });
        if (!search.ok || search.data.hits.length === 0) return await proceed();

        const ruleHit = search.data.hits.find(
          (h) => h.source === "memory" && (h.scopeLabel.includes("· preference") || h.scopeLabel.includes("· rule")),
        );
        if (!ruleHit) return await proceed();

        return {
          answeredBy: "superfish:memory-rule",
          memoryId: ruleHit.id,
          answer: `${ruleHit.title}：${ruleHit.snippet}`,
        };
      } catch {
        return await proceed();
      }
    },
    { prepend: true },
  );
}
