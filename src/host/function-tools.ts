/**
 * Function Outcome Native Tool (`src/host/function-tools.ts`).
 *
 * Exposes `superfish_record_function_outcome` (the 22nd built-in tool): after executing a
 * SuperFish Function (live or a candidate revision trial), the executing BOT reports the real
 * outcome so the observed scorecard / no-regression gate / circuit breaker consume real evidence.
 *
 * Security invariants:
 *  - strict JSON-schema whitelist (only type / properties / required / additionalProperties / description)
 *  - authoritative actor from `resolveTrustedToolActor(..., { sensitive: true })` (anti-spoofing)
 *  - NEVER exposes publish / rollback / approval / standard-editing methods
 *  - four-slot attribution: actorKind "bot", onBehalfOf null, recordedBy tool:<name>,
 *    delegationRef = actor.delegationRef
 */
import type { EngineForTools } from "../domain/engine.ts";
import {
  DEFAULT_TOOL_OUTPUT,
  resolveTrustedToolActor,
  toLosslessJsonObject,
  toolErrorResponse,
  type DshToolDefinitionLike,
  type DshToolExecContextLike,
} from "./tool-primitives.ts";

export interface FunctionToolsDeps {
  readonly engine: EngineForTools;
}

const RECORD_OUTCOME_TOOL = "superfish_record_function_outcome";

export function buildFunctionToolDefinitions(
  deps: FunctionToolsDeps,
): readonly DshToolDefinitionLike[] {
  return [
    {
      name: RECORD_OUTCOME_TOOL,
      description:
        "执行完某项 SuperFish 职能后回报本次执行结果（成功/失败 + 可选备注），用于观测记分、连续失败熔断保护与后续修订的实测证据。" +
        "候选修订试运行时请传该候选的 revisionId（不会改变线上 failure_streak/status）；" +
        "同一 revision 重复提交相同 executionId 幂等、不重复记分。",
      parameters: {
        type: "object",
        properties: {
          functionId: {
            type: "string",
            description: "实际执行的职能 ID（functionId）",
          },
          revisionId: {
            type: "string",
            description: "可选：本次实际执行的修订版本 ID（试运行候选修订时必填，用于与线上基线区分）",
          },
          success: {
            type: "boolean",
            description: "本次执行是否成功（true=成功，false=失败）",
          },
          note: {
            type: "string",
            description: "可选：本次执行结果摘要或失败原因（截断至 200 字）",
          },
          executionId: {
            type: "string",
            description: "可选：本次执行的幂等键；同一 revision 重复提交相同 executionId 不重复记分",
          },
        },
        required: ["functionId", "success"],
        additionalProperties: false,
      },
      output: DEFAULT_TOOL_OUTPUT,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(deps.engine, exec, undefined, RECORD_OUTCOME_TOOL, {
          sensitive: true,
          defaultFallback: "",
        });
        if (!actor.ok) {
          return toolErrorResponse(RECORD_OUTCOME_TOOL, actor.error, actor.message);
        }

        const functionId = typeof args.functionId === "string" ? args.functionId.trim() : "";
        if (!functionId) {
          return toolErrorResponse(RECORD_OUTCOME_TOOL, "INVALID_FUNCTION_ID", "functionId 不能为空");
        }
        if (typeof args.success !== "boolean") {
          return toolErrorResponse(RECORD_OUTCOME_TOOL, "INVALID_OUTCOME", "success 必须为布尔值");
        }
        const note = typeof args.note === "string" ? args.note : "";
        const revisionId =
          typeof args.revisionId === "string" && args.revisionId.trim().length > 0
            ? args.revisionId.trim()
            : undefined;
        const executionId =
          typeof args.executionId === "string" && args.executionId.trim().length > 0
            ? args.executionId.trim()
            : undefined;

        const recordedBy = `tool:${RECORD_OUTCOME_TOOL}`;
        const res = deps.engine.recordFunctionOutcome(functionId, args.success, note, actor.actorId, {
          actorKind: "bot",
          attribution: {
            actorKind: "bot",
            actorId: actor.actorId,
            onBehalfOf: null,
            recordedBy,
            delegationRef: actor.delegationRef,
          },
          revisionId,
          executionId,
          source: "tool",
        });
        if (!res.ok) {
          return toolErrorResponse(RECORD_OUTCOME_TOOL, res.code, res.message, {
            delegationRef: actor.delegationRef,
          });
        }
        return toLosslessJsonObject({
          ok: true,
          functionId,
          revisionId: res.data.revisionId,
          trial: res.data.trial,
          deduplicated: res.data.deduplicated,
          circuitBroken: res.data.circuitBroken,
          observed: res.data.observed,
          utility: res.data.utility,
          recordedBy,
          delegationRef: actor.delegationRef,
        });
      },
    },
  ];
}
