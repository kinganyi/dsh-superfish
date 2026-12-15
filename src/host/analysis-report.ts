/**
 * Shared transport parser for panel and native-tool analysis reports.
 * Return only the item payload. The adapters own batch / actor / session binding, plus
 * their different historical scope conventions. Never merge caller-supplied keys.
 */
import {
  ANALYSIS_GROUP_KINDS,
  parseEvolutionProposalKind,
  type AnalysisBatchItems,
  type AnalysisGroupKind,
} from "../domain/decision-evolution.ts";

export function parseAnalysisGroupKind(raw: unknown): AnalysisGroupKind {
  const value = String(raw ?? "");
  return ANALYSIS_GROUP_KINDS.find((kind) => kind === value) ?? "vault_analysis";
}

function records(raw: unknown): Record<string, unknown>[] | undefined {
  return Array.isArray(raw)
    ? raw.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
    : undefined;
}

export function parseAnalysisBatchItems(
  input: Record<string, unknown>,
  resolveScope: (raw: unknown) => string,
): AnalysisBatchItems {
  return {
    classifications: records(input.classifications)?.map((x) => ({
      docId: String(x.docId ?? ""),
      category: String(x.category ?? ""),
      summary: typeof x.summary === "string" ? x.summary : "",
    })),
    triageVerdicts: records(input.triageVerdicts)?.map((x) => ({
      segmentId: Number(x.segmentId),
      verdict: x.verdict === "high_value" || x.verdict === "junk" ? x.verdict : "skip",
      reason: typeof x.reason === "string" ? x.reason : "",
      botId: typeof x.botId === "string" ? x.botId : null,
    })),
    proposals: records(input.proposals)?.map((x) => {
      // External reports preserve duplicates. Only generated / role-memory tags are deduplicated.
      const tags = Array.isArray(x.tags)
        ? x.tags
            .filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
            .map((tag) => tag.trim().slice(0, 48))
        : undefined;
      const supersedesEntryId = typeof x.supersedesEntryId === "string" ? x.supersedesEntryId.trim() : "";
      const sourceRefs = Array.isArray(x.sourceRefs)
        ? x.sourceRefs.filter((r) => r !== null && r !== undefined && String(r).trim().length > 0)
        : undefined;
      return {
        scopeId: resolveScope(x.scopeId),
        kind: parseEvolutionProposalKind(String(x.kind)),
        title: String(x.title ?? ""),
        body: String(x.body ?? ""),
        ...(tags?.length ? { tags } : {}),
        ...(supersedesEntryId ? { supersedesEntryId } : {}),
        ...(sourceRefs?.length ? { sourceRefs } : {}),
      };
    }),
  };
}
