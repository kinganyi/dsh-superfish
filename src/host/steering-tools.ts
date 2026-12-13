/**
 * DSH 0.3.0-alpha.1 Native Tools for PM & Team Leader BOTs (`src/host/steering-tools.ts`).
 *
 * Strictly conforms to DSH 0.3.0-alpha.1 `assertToolDefinition` & `assertSupportedJsonSchema`:
 *  - `parameters`: standard JSON Schema (`{ type: "object", properties: {...}, required?: [...] }`)
 *    using ONLY supported subset keywords (`type/oneOf/properties/required/additionalProperties/items/enum/const` + annotations).
 *  - `output`: mandatory `{ schema: { type: "object" }, render(args, value): ContentBlock[] }`.
 *  - `execute(args)`: returns a plain lossless JSON object (never `{ content: [...] }` wrapper).
 *  - Consumes `EngineForTools` (compile-time narrowed + runtime Proxy isolated) + `QuestionRouterController`.
 *  - Injects 4-slot attribution (`recordedBy: "tool:<toolName>"`) on every audited write path.
 *  - Never silently swallows registration errors: collects `registrationErrors` & logs warnings.
 */
import type { EngineForTools } from "../domain/engine.ts";
import type { QuestionAnswerItem } from "../domain/projects.ts";
import { safeService, type HostContextLike } from "./host-ctx.ts";
import type { QuestionRouterController } from "./question-waterfall.ts";

export interface DshTextContentBlock {
  readonly type: "text";
  readonly text: string;
}

export interface DshJsonSchemaNode {
  readonly type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  readonly properties?: Readonly<Record<string, DshJsonSchemaNode>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
  readonly items?: DshJsonSchemaNode;
  readonly enum?: ReadonlyArray<string | number | boolean | null>;
  readonly description?: string;
}

export interface DshToolDefinitionLike {
  readonly name: string;
  readonly description: string;
  readonly parameters: DshJsonSchemaNode & { readonly type: "object" };
  readonly output: {
    readonly schema: DshJsonSchemaNode & { readonly type: "object" };
    readonly render: (args: unknown, value: unknown) => DshTextContentBlock[];
  };
  readonly execute: (
    args: Record<string, unknown>,
    exec?: DshToolExecContextLike,
  ) => Promise<Record<string, unknown>>;
}

export interface DshToolExecContextLike {
  readonly callId?: string;
  readonly agent?: {
    readonly id?: string;
    readonly session?: { readonly id?: string };
  };
}

type TrustedToolActorResult =
  | {
      readonly ok: true;
      readonly actorId: string;
      readonly sessionUid: string | null;
      readonly hostSessionId: string | null;
      readonly delegationRef: string;
    }
  | {
      readonly ok: false;
      readonly error: "ACTOR_SPOOFING_DENIED";
      readonly message: string;
    };

const HUMAN_SPOOF_RE = /^human(?::|$)/i;

/**
 * Resolves the authoritative tool caller identity from host-injected `exec.agent`
 * and rejects any mismatch against caller-supplied `claimedBotId` (recording an immutable deny audit).
 */
export function resolveTrustedToolActor(
  engine: EngineForTools,
  exec: DshToolExecContextLike | undefined,
  claimedBotId: unknown,
  toolName: string,
  options?: {
    readonly sensitive?: boolean;
    readonly defaultFallback?: string;
  },
): TrustedToolActorResult {
  const claimed = typeof claimedBotId === "string" ? claimedBotId.trim() : "";
  const callId = typeof exec?.callId === "string" ? exec.callId.trim() : "";
  const hostSessionId =
    (typeof exec?.agent?.id === "string" ? exec.agent.id.trim() : "")
    || (typeof exec?.agent?.session?.id === "string" ? exec.agent.session.id.trim() : "");

  if (claimed && HUMAN_SPOOF_RE.test(claimed)) {
    engine.recordToolSpoofAudit({
      toolName,
      hostSessionId: hostSessionId || null,
      claimedBotId: claimed,
      delegationRef: callId || hostSessionId || "unverified-local-call",
      reason: `工具 ${toolName} 禁止调用方声明或冒充人类身份（claimed=${claimed}）`,
    });
    return {
      ok: false,
      error: "ACTOR_SPOOFING_DENIED",
      message: "调用方声明的 BOT 身份与当前宿主会话归属不一致，禁止冒充他人权限",
    };
  }

  if (exec !== undefined && !hostSessionId) {
    if (options?.sensitive) {
      engine.recordToolSpoofAudit({
        toolName,
        claimedBotId: claimed || null,
        delegationRef: callId || null,
        reason: `敏感工具 ${toolName} 收到宿主 exec 上下文但缺失有效 agent.id，按默认拒绝拦截`,
      });
      return {
        ok: false,
        error: "ACTOR_SPOOFING_DENIED",
        message: "宿主调用上下文缺失有效会话归属，禁止执行敏感权限操作",
      };
    }
    return {
      ok: true,
      actorId: claimed || options?.defaultFallback || "bot",
      sessionUid: null,
      hostSessionId: null,
      delegationRef: callId || "unverified-local-call",
    };
  }

  if (hostSessionId) {
    const sessRes = engine.getSessionByHostId("dsh", hostSessionId);
    const boundBotId = sessRes.ok && sessRes.data?.botId ? sessRes.data.botId.trim() : "";
    const sessionUid = sessRes.ok && sessRes.data?.sessionUid ? sessRes.data.sessionUid : null;
    const authoritativeActorId = boundBotId || `session:${hostSessionId}`;
    const delegationRef = callId || hostSessionId;

    if (claimed && claimed !== authoritativeActorId) {
      engine.recordToolSpoofAudit({
        toolName,
        hostSessionId,
        actualBotId: authoritativeActorId,
        claimedBotId: claimed,
        delegationRef,
        reason: `宿主会话 ${hostSessionId} 真实归属为 ${authoritativeActorId}，拒绝冒充 claimedBotId=${claimed}`,
      });
      return {
        ok: false,
        error: "ACTOR_SPOOFING_DENIED",
        message: "调用方声明的 BOT 身份与当前宿主会话归属不一致，禁止冒充他人权限",
      };
    }

    return {
      ok: true,
      actorId: authoritativeActorId,
      sessionUid,
      hostSessionId,
      delegationRef,
    };
  }

  // Offline / local call without host `exec` context: preserve explicit claimedBotId for local tests
  // while tagging `delegationRef: "unverified-local-call"` (human spoofing already blocked above).
  return {
    ok: true,
    actorId: claimed || options?.defaultFallback || "bot",
    sessionUid: null,
    hostSessionId: null,
    delegationRef: "unverified-local-call",
  };
}

interface ToolsRegisterLike {
  register?(tool: DshToolDefinitionLike): () => void;
}

export type SteeringToolsDisposer = (() => void) & {
  readonly registrationErrors: readonly string[];
};

const OBJECT_OUTPUT_SCHEMA: DshJsonSchemaNode & { readonly type: "object" } = {
  type: "object",
};

function renderJsonText(_args: unknown, value: unknown): DshTextContentBlock[] {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

/**
 * Strips `undefined` values, normalizes `-0` / non-finite numbers, and guarantees
 * a plain lossless-JSON object accepted by DSH's `validateJsonSchemaValue` & `isJsonValue`.
 */
function toLosslessJsonObject(data: unknown): Record<string, unknown> {
  if (data === null || data === undefined || typeof data !== "object" || Array.isArray(data)) {
    return { result: data === undefined ? null : data };
  }
  const serialized = JSON.stringify(data, (_key, val: unknown) => {
    if (typeof val === "number") {
      if (!Number.isFinite(val)) return null;
      if (Object.is(val, -0)) return 0;
    }
    return val;
  });
  if (!serialized) return {};
  const parsed = JSON.parse(serialized) as unknown;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return { result: parsed };
}

export function buildSteeringToolDefinitions(deps: {
  readonly engine: EngineForTools;
  readonly questionRouter: QuestionRouterController;
}): readonly DshToolDefinitionLike[] {
  const defaultOutput = {
    schema: OBJECT_OUTPUT_SCHEMA,
    render: renderJsonText,
  };

  return [
    {
      name: "superfish_patrol_project",
      description: "巡视指定 SuperFish 项目的全部工作线时间线进度、阻塞任务、关键成果达成态与待处理执行提问。",
      parameters: {
        type: "object",
        properties: {
          projectKey: { type: "string", description: "项目标识或项目 ID" },
        },
        required: ["projectKey"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, _exec?: DshToolExecContextLike) {
        const res = deps.engine.patrolProject(String(args.projectKey ?? ""));
        return toLosslessJsonObject(res.ok ? res.data : { error: res.code, message: res.message });
      },
    },
    {
      name: "superfish_bind_project_root",
      description: "为 SuperFish 项目或指定工作线新增关联本地工作目录（受 6 层安全策略 `project.root.bind` 保护并记入审计）。",
      parameters: {
        type: "object",
        properties: {
          projectKey: { type: "string", description: "项目标识或项目 ID" },
          path: { type: "string", description: "本地目录绝对路径" },
          label: { type: "string", description: "目录用途备注（如 前端仓库 / 素材目录）" },
          streamId: { type: "string", description: "可选：细粒度绑定到某条工作线 ID" },
          botId: { type: "string", description: "发起绑定的 BOT ID" },
        },
        required: ["projectKey", "path", "botId"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_bind_project_root",
          { sensitive: true, defaultFallback: "" },
        );
        if (!actor.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: actor.error,
            message: actor.message,
            recordedBy: "tool:superfish_bind_project_root",
          });
        }
        const res = deps.engine.addProjectRoot({
          projectKey: String(args.projectKey ?? ""),
          path: String(args.path ?? ""),
          label: typeof args.label === "string" ? args.label : undefined,
          streamId: typeof args.streamId === "string" ? args.streamId : null,
          actorKind: "bot",
          actorId: actor.actorId,
          attribution: {
            actorKind: "bot",
            actorId: actor.actorId,
            onBehalfOf: null,
            recordedBy: "tool:superfish_bind_project_root",
            delegationRef: actor.delegationRef,
          },
        });
        return toLosslessJsonObject(res.ok ? res.data : { error: res.code, message: res.message });
      },
    },
    {
      name: "superfish_answer_question",
      description: "由团队 Leader 或项目经理 BOT 直接答复下级执行会话被拦截的提问，立即解除执行阻塞。",
      parameters: {
        type: "object",
        properties: {
          ticketId: { type: "string", description: "提问单号（qtk_...）" },
          botId: { type: "string", description: "答复 BOT ID" },
          answers: {
            type: "array",
            description: "答复数组 [{ id, selected: [], custom }]",
            items: {
              type: "object",
              properties: {
                id: { type: "string", description: "问题条目 ID" },
                selected: {
                  type: "array",
                  description: "选中项标签列表",
                  items: { type: "string" },
                },
                custom: { type: "string", description: "可选自定义回答文本" },
              },
              required: ["id"],
            },
          },
        },
        required: ["ticketId", "botId", "answers"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_answer_question",
          { sensitive: true, defaultFallback: "leader_bot" },
        );
        if (!actor.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: actor.error,
            message: actor.message,
            recordedBy: "tool:superfish_answer_question",
          });
        }
        const raw = Array.isArray(args.answers) ? args.answers : [];
        const answers: QuestionAnswerItem[] = raw
          .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object"))
          .map((a) => ({
            id: typeof a.id === "string" ? a.id : "",
            selected: Array.isArray(a.selected) ? a.selected.map(String) : [],
            ...(typeof a.custom === "string" ? { custom: a.custom } : {}),
          }));
        const out = deps.questionRouter.answerTicket({
          ticketId: String(args.ticketId ?? ""),
          answers,
          actorKind: "bot",
          actorId: actor.actorId,
          recordedBy: "tool:superfish_answer_question",
          delegationRef: actor.delegationRef,
        });
        return toLosslessJsonObject(out);
      },
    },
    {
      name: "superfish_escalate_question",
      description: "当团队 Leader 无法单独拍板或涉及总目标/关键成果调整时，将执行提问升级至项目经理或项目推进小组等待人类必答。",
      parameters: {
        type: "object",
        properties: {
          ticketId: { type: "string", description: "提问单号（qtk_...）" },
          target: {
            type: "string",
            enum: ["pm", "human"],
            description: "升级目标：pm 或 human",
          },
          leaderContext: { type: "string", description: "自然语言背景说明，帮助人类快速理解上下文" },
          recommendation: { type: "string", description: "负责人的建议方案" },
          botId: { type: "string", description: "发起升级的 BOT ID" },
        },
        required: ["ticketId", "target", "leaderContext", "botId"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_escalate_question",
          { sensitive: true, defaultFallback: "leader_bot" },
        );
        if (!actor.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: actor.error,
            message: actor.message,
            recordedBy: "tool:superfish_escalate_question",
          });
        }
        const res = deps.engine.escalateQuestionTicket({
          ticketId: String(args.ticketId ?? ""),
          target: args.target === "pm" ? "pm" : "human",
          leaderContext: String(args.leaderContext ?? ""),
          recommendation: typeof args.recommendation === "string" ? args.recommendation : undefined,
          actorKind: "bot",
          actorId: actor.actorId,
        });
        return toLosslessJsonObject(
          res.ok
            ? { ...res.data, recordedBy: "tool:superfish_escalate_question", delegationRef: actor.delegationRef }
            : { error: res.code, message: res.message, recordedBy: "tool:superfish_escalate_question" },
        );
      },
    },
    {
      name: "superfish_post_steering",
      description: "向指定项目的「项目推进小组」发言，汇报工作线进展、提议关键成果或发起对齐讨论。",
      parameters: {
        type: "object",
        properties: {
          projectKey: { type: "string", description: "项目标识或项目 ID" },
          actor: { type: "string", description: "发言成员名" },
          body: { type: "string", description: "自然语言正文" },
          kind: {
            type: "string",
            enum: ["broadcast", "handoff", "status", "decision"],
            description: "消息类型：broadcast | handoff | status | decision",
          },
        },
        required: ["projectKey", "actor", "body"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_post_steering",
          { defaultFallback: "BOT" },
        );
        if (!actor.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: actor.error,
            message: actor.message,
            recordedBy: "tool:superfish_post_steering",
          });
        }
        const detail = deps.engine.getProjectDetail(String(args.projectKey ?? ""));
        if (!detail.ok || !detail.data.steeringRoom) {
          return toLosslessJsonObject({
            error: "STEERING_ROOM_NOT_FOUND",
            message: "未找到项目推进小组",
            recordedBy: "tool:superfish_post_steering",
          });
        }
        const kind = ["broadcast", "handoff", "status", "decision"].includes(String(args.kind))
          ? (String(args.kind) as "broadcast" | "handoff" | "status" | "decision")
          : "status";
        const res = deps.engine.postRoomMessage({
          roomId: detail.data.steeringRoom.roomId,
          sessionUid: actor.sessionUid,
          botId: actor.hostSessionId ? actor.actorId : null,
          actor: String(args.actor ?? "BOT"),
          kind,
          body: String(args.body ?? ""),
        });
        return toLosslessJsonObject(
          res.ok
            ? { ...res.data, recordedBy: "tool:superfish_post_steering", delegationRef: actor.delegationRef }
            : { error: res.code, message: res.message, recordedBy: "tool:superfish_post_steering" },
        );
      },
    },
    {
      name: "superfish_pull_analysis_batch",
      description: "为「知识库分析组」或「语料分析组」拉取下一批断点可续的只读样本（自动标记当前分析会话防递归，绝不修改原始档案库）。",
      parameters: {
        type: "object",
        properties: {
          groupKind: {
            type: "string",
            enum: ["vault_analysis", "corpus_triage", "corpus_distill"],
            description: "vault_analysis（知识库分类与提炼）| corpus_triage（语料一阶粗筛）| corpus_distill（高价值二阶深炼）",
          },
          batchSize: { type: "integer", description: "单批样本数量（知识库建议 10，语料粗筛建议 50）" },
          analystSessionUid: { type: "string", description: "当前分析者会话 ID，系统将自动标记防递归" },
        },
        required: ["groupKind"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_pull_analysis_batch",
          { defaultFallback: "analyst_bot" },
        );
        if (!actor.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: actor.error,
            message: actor.message,
            recordedBy: "tool:superfish_pull_analysis_batch",
          });
        }
        const gk = ["vault_analysis", "corpus_triage", "corpus_distill"].includes(String(args.groupKind))
          ? (String(args.groupKind) as "vault_analysis" | "corpus_triage" | "corpus_distill")
          : "vault_analysis";
        const resolvedAnalystUid =
          typeof args.analystSessionUid === "string" && args.analystSessionUid.trim().length > 0
            ? args.analystSessionUid.trim()
            : (actor.sessionUid ?? actor.hostSessionId);
        const res = deps.engine.pullNextAnalysisBatch({
          groupKind: gk,
          batchSize: typeof args.batchSize === "number" ? args.batchSize : undefined,
          analystSessionUid: resolvedAnalystUid,
        });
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
            description: "提炼候选提案 [{ scopeId, kind: rule|lesson|procedure|preference, title, body }]",
            items: {
              type: "object",
              properties: {
                scopeId: { type: "string" },
                kind: { type: "string", enum: ["rule", "lesson", "procedure", "preference"] },
                title: { type: "string" },
                body: { type: "string" },
              },
              required: ["title", "body"],
            },
          },
          actorId: { type: "string", description: "执行分析的 BOT 标识" },
        },
        required: ["batchId"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.actorId,
          "superfish_report_analysis_batch",
          { defaultFallback: "analyst_bot" },
        );
        if (!actor.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: actor.error,
            message: actor.message,
            recordedBy: "tool:superfish_report_analysis_batch",
          });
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
              .map((x) => ({
                scopeId: String(x.scopeId ?? "general"),
                kind: (["rule", "lesson", "procedure", "preference"].includes(String(x.kind))
                  ? String(x.kind)
                  : "lesson") as "rule" | "lesson" | "procedure" | "preference",
                title: String(x.title ?? ""),
                body: String(x.body ?? ""),
              }))
          : undefined;
        const res = deps.engine.reportAnalysisBatch({
          batchId: String(args.batchId ?? ""),
          classifications,
          triageVerdicts,
          proposals,
          actorId: actor.actorId,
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

export function installSteeringTools(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForTools;
  readonly questionRouter: QuestionRouterController;
}): SteeringToolsDisposer {
  const registrationErrors: string[] = [];
  const tools = safeService<ToolsRegisterLike>(deps.ctx, "tools");
  const disposers: Array<() => void> = [];

  if (!tools || typeof tools.register !== "function") {
    const noop = (() => {}) as SteeringToolsDisposer;
    Object.defineProperty(noop, "registrationErrors", {
      value: registrationErrors,
      enumerable: true,
    });
    return noop;
  }

  const definitions = buildSteeringToolDefinitions({
    engine: deps.engine,
    questionRouter: deps.questionRouter,
  });

  for (const def of definitions) {
    try {
      const off = tools.register(def);
      if (typeof off === "function") disposers.push(off);
    } catch (err) {
      const msg = `[dsh-superfish] failed to register tool "${def.name}": ${err instanceof Error ? err.message : String(err)}`;
      registrationErrors.push(msg);
      if (typeof deps.ctx.logger?.warn === "function") {
        deps.ctx.logger.warn(msg);
      } else {
        console.warn(msg);
      }
    }
  }

  const dispose = (() => {
    for (const off of disposers.reverse()) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
  }) as SteeringToolsDisposer;

  Object.defineProperty(dispose, "registrationErrors", {
    value: registrationErrors,
    enumerable: true,
  });
  return dispose;
}
