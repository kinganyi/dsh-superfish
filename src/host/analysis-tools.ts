/**
 * DSH 0.3.0-alpha.1 Analysis Group Native Tools (`src/host/analysis-tools.ts`).
 *
 * Encapsulates:
 *  - `superfish_pull_analysis_batch`
 *  - `superfish_report_analysis_batch`
 */
import type { AnalysisGroupKind } from "../domain/decision-evolution.ts";
import type { EngineForTools } from "../domain/engine.ts";
import {
  DEFAULT_TOOL_OUTPUT,
  resolveTrustedToolActor,
  toLosslessJsonObject,
  toolErrorResponse,
  type DshToolDefinitionLike,
  type DshToolExecContextLike,
} from "./tool-primitives.ts";

export interface AnalysisToolsDeps {
  readonly engine: EngineForTools;
  readonly onAnalystSessionMarked?: (info: {
    readonly host: string;
    readonly sessionId: string;
    readonly sessionUid: string | null;
  }) => void;
}

const VALID_TOOL_ANALYSIS_GROUPS: readonly AnalysisGroupKind[] = [
  "vault_analysis",
  "corpus_triage",
  "corpus_distill",
  "memory_consolidate",
];

export function buildAnalysisToolDefinitions(
  deps: AnalysisToolsDeps,
): readonly DshToolDefinitionLike[] {
  return [
    {
      name: "superfish_pull_analysis_batch",
      description:
        "为「知识库分析组」「语料分析组」或「记忆整理与职能打磨组」拉取下一批断点可续的只读样本（自动标记当前分析会话防递归，绝不修改原始档案库）。",
      parameters: {
        type: "object",
        properties: {
          groupKind: {
            type: "string",
            enum: ["vault_analysis", "corpus_triage", "corpus_distill", "memory_consolidate"],
            description:
              "vault_analysis（知识库分类与提炼）| corpus_triage（语料一阶粗筛）| corpus_distill（高价值二阶深炼）| memory_consolidate（记忆整理与职能打磨）",
          },
          batchSize: { type: "integer", description: "单批样本数量（知识库建议 10，语料粗筛建议 50）" },
          analystSessionUid: { type: "string", description: "当前分析者会话 ID，系统将自动标记防递归" },
          order: {
            type: "string",
            enum: ["newest", "oldest"],
            description: "可选：语料拉取排序（newest=最新优先，默认；oldest=最旧优先）",
          },
          includeSubagents: {
            type: "boolean",
            description: "可选：是否包含子代理会话片段（默认 false）",
          },
        },
        required: ["groupKind"],
      },
      output: DEFAULT_TOOL_OUTPUT,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_pull_analysis_batch",
          { defaultFallback: "analyst_bot" },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_pull_analysis_batch", actor.error, actor.message);
        }
        const rawGk = String(args.groupKind ?? "");
        const gk: AnalysisGroupKind = VALID_TOOL_ANALYSIS_GROUPS.includes(rawGk as AnalysisGroupKind)
          ? (rawGk as AnalysisGroupKind)
          : "vault_analysis";
        // Security invariant: when host context provides a trusted session, FORCE bind to it!
        // Never trust caller-supplied `analystSessionUid` to poison another normal session with `is_analyst=1`.
        const trustedHostSid = actor.sessionUid ?? actor.hostSessionId;
        const claimedAnalystSid =
          typeof args.analystSessionUid === "string" && args.analystSessionUid.trim().length > 0
            ? args.analystSessionUid.trim()
            : null;
        if (
          trustedHostSid
          && claimedAnalystSid
          && claimedAnalystSid !== actor.sessionUid
          && claimedAnalystSid !== actor.hostSessionId
        ) {
          deps.engine.recordToolSpoofAudit({
            toolName: "superfish_pull_analysis_batch",
            hostSessionId: actor.hostSessionId,
            actualBotId: actor.actorId,
            claimedBotId: claimedAnalystSid,
            delegationRef: actor.delegationRef,
            reason: `忽略伪造的 analystSessionUid=${claimedAnalystSid}，强制绑定宿主真实会话 ${trustedHostSid}`,
          });
        }
        const resolvedAnalystUid = trustedHostSid ?? claimedAnalystSid;

        const order = args.order === "oldest" ? "oldest" : "newest";
        const includeSubagents = args.includeSubagents === true;
        const res = deps.engine.pullNextAnalysisBatch({
          groupKind: gk,
          batchSize: typeof args.batchSize === "number" ? args.batchSize : undefined,
          analystSessionUid: resolvedAnalystUid,
          order,
          includeSubagents,
          source: "external_bot",
        });
        if (res.ok) {
          if (resolvedAnalystUid) {
            const markRes = deps.engine.markSessionAnalyst(resolvedAnalystUid, {
              host: "dsh",
              botId: actor.actorId,
            });
            const hostSidToMirror =
              (markRes.ok ? markRes.data.sessionId : null) ?? actor.hostSessionId ?? resolvedAnalystUid;
            deps.onAnalystSessionMarked?.({
              host: markRes.ok ? markRes.data.host : "dsh",
              sessionId: hostSidToMirror,
              sessionUid: markRes.ok ? markRes.data.sessionUid : actor.sessionUid,
            });
          }
          if (gk === "corpus_triage" || gk === "corpus_distill") {
            deps.engine.recordCorpusAccess({
              actorKind: "bot",
              actorId: actor.actorId,
              botId: actor.actorId,
              sessionUid: resolvedAnalystUid,
              action: gk === "corpus_triage" ? "triage_pull" : "distill_pull",
              targetKind: "analysis_batch",
              targetRef: res.data.batch.batchId,
              privacyTier: "owner_private",
              decision: "allow",
              reason: `tool_pull(items=${String(res.data.items.length)},order=${order},subagents=${String(includeSubagents)})`,
            });
          }
        }
        return toLosslessJsonObject(
          res.ok
            ? { ...res.data, recordedBy: "tool:superfish_pull_analysis_batch", delegationRef: actor.delegationRef }
            : { error: res.code, message: res.message, recordedBy: "tool:superfish_pull_analysis_batch" },
        );
      },
    },
    {
      name: "superfish_report_analysis_batch",
      description: "回传分析批次结果：知识库分类落表、语料判定记入档案外侧账本、候选记忆/规则一律走就绪态预检提案箱。",
      parameters: {
        type: "object",
        properties: {
          batchId: { type: "string", description: "批次号（anb_...）" },
          classifications: {
            type: "array",
            description: "知识库分类 [{ docId, category, summary }]",
            items: {
              type: "object",
              properties: {
                docId: { type: "string" },
                category: { type: "string" },
                summary: { type: "string" },
              },
              required: ["docId", "category"],
            },
          },
          triageVerdicts: {
            type: "array",
            description: "语料粗筛判定 [{ segmentId, verdict: high_value|junk|skip, reason, botId }]",
            items: {
              type: "object",
              properties: {
                segmentId: { type: "integer" },
                verdict: { type: "string", enum: ["high_value", "junk", "skip"] },
                reason: { type: "string" },
                botId: { type: "string" },
              },
              required: ["segmentId", "verdict"],
            },
          },
          proposals: {
            type: "array",
            description:
              "提炼候选提案 [{ scopeId, kind: rule|lesson|procedure|preference, title, body, tags?, supersedesEntryId?, sourceRefs? }]",
            items: {
              type: "object",
              properties: {
                scopeId: { type: "string" },
                kind: { type: "string", enum: ["rule", "lesson", "procedure", "preference"] },
                title: { type: "string" },
                body: { type: "string" },
                tags: {
                  type: "array",
                  description: "可选：标签数组",
                  items: { type: "string" },
                },
                supersedesEntryId: {
                  type: "string",
                  description: "可选：被该提案修订/取代的既有记忆 ID",
                },
                sourceRefs: {
                  type: "array",
                  description: "可选：溯源引用列表",
                  items: { type: "string" },
                },
              },
              required: ["title", "body"],
            },
          },
          actorId: { type: "string", description: "执行分析的 BOT 标识" },
        },
        required: ["batchId"],
      },
      output: DEFAULT_TOOL_OUTPUT,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.actorId,
          "superfish_report_analysis_batch",
          { defaultFallback: "analyst_bot" },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_report_analysis_batch", actor.error, actor.message);
        }
        const classifications = Array.isArray(args.classifications)
          ? args.classifications
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
              .map((x) => ({
                docId: String(x.docId ?? ""),
                category: String(x.category ?? ""),
                summary: typeof x.summary === "string" ? x.summary : "",
              }))
          : undefined;
        const triageVerdicts = Array.isArray(args.triageVerdicts)
          ? args.triageVerdicts
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
              .map((x) => ({
                segmentId: Number(x.segmentId),
                verdict: (x.verdict === "high_value" || x.verdict === "junk" ? x.verdict : "skip") as
                  | "high_value"
                  | "junk"
                  | "skip",
                reason: typeof x.reason === "string" ? x.reason : "",
                botId: typeof x.botId === "string" ? x.botId : null,
              }))
          : undefined;
        const proposals = Array.isArray(args.proposals)
          ? args.proposals
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
              .map((x) => {
                const tags = Array.isArray(x.tags)
                  ? x.tags
                      .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
                      .map((t) => t.trim().slice(0, 48))
                  : undefined;
                const supersedesEntryId =
                  typeof x.supersedesEntryId === "string" && x.supersedesEntryId.trim().length > 0
                    ? x.supersedesEntryId.trim()
                    : undefined;
                const sourceRefs = Array.isArray(x.sourceRefs)
                  ? x.sourceRefs.filter((r) => r !== null && r !== undefined && String(r).trim().length > 0)
                  : undefined;
                return {
                  scopeId:
                    typeof x.scopeId === "string" && x.scopeId.trim().length > 0
                      ? x.scopeId.trim()
                      : "通用经验",
                  kind: (["rule", "lesson", "procedure", "preference"].includes(String(x.kind))
                    ? String(x.kind)
                    : "lesson") as "rule" | "lesson" | "procedure" | "preference",
                  title: String(x.title ?? ""),
                  body: String(x.body ?? ""),
                  ...(tags && tags.length > 0 ? { tags } : {}),
                  ...(supersedesEntryId ? { supersedesEntryId } : {}),
                  ...(sourceRefs && sourceRefs.length > 0 ? { sourceRefs } : {}),
                };
              })
          : undefined;
        const res = deps.engine.reportAnalysisBatch({
          batchId: String(args.batchId ?? ""),
          classifications,
          triageVerdicts,
          proposals,
          actorId: actor.actorId,
          expectedSessionUid: actor.sessionUid,
          expectedHostSessionId: actor.hostSessionId,
        });
        return toLosslessJsonObject(
          res.ok
            ? { ...res.data, recordedBy: "tool:superfish_report_analysis_batch", delegationRef: actor.delegationRef }
            : { error: res.code, message: res.message, recordedBy: "tool:superfish_report_analysis_batch" },
        );
      },
    },
  ];
}
