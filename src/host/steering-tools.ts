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
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import type {
  DshWorkspaceRegistryFullLike,
  SteeringDispatcher,
} from "../app/steering-dispatcher.ts";
import type { EngineForTools } from "../domain/engine.ts";
import {
  computeHopFromStats,
  MAX_STEERING_HOPS,
  resolveCallerProjectRole,
} from "../domain/project-governance.ts";
import type { QuestionAnswerItem } from "../domain/projects.ts";
import type { ChannelNotifier } from "./channel-notifier.ts";
import { buildGovernanceToolDefinitions } from "./governance-tools.ts";
import { safeService, type HostContextLike } from "./host-ctx.ts";
import { buildNotifyToolDefinitions } from "./notify-tools.ts";
import type { QuestionRouterController } from "./question-waterfall.ts";
import { buildSessionToolDefinitions } from "./session-tools.ts";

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
  readonly const?: string | number | boolean | null;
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
  readonly origin?: string;
  readonly agent?: {
    readonly id?: string;
    readonly origin?: string;
    readonly cwd?: string;
    readonly session?: {
      readonly id?: string;
      readonly cwd?: string;
      readonly header?: {
        readonly origin?: string;
        readonly cwd?: string;
      };
    };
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
export function toLosslessJsonObject(data: unknown): Record<string, unknown> {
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
  readonly steeringDispatcher?: SteeringDispatcher;
  readonly channelNotifier?: ChannelNotifier;
  readonly getWorkspaceRegistry?: () => DshWorkspaceRegistryFullLike | null;
  readonly outbox?: EffectsOutbox;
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
        const ticketId = String(args.ticketId ?? "").trim();
        const ticketRes = deps.engine.getQuestionTicket(ticketId);
        if (!ticketRes.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: ticketRes.code,
            message: ticketRes.message,
            recordedBy: "tool:superfish_answer_question",
          });
        }
        const ticket = ticketRes.data;
        if (ticket.status === "awaiting_human") {
          return toLosslessJsonObject({
            ok: false,
            error: "HUMAN_ANSWER_REQUIRED",
            message: "该提问单处于等待人类必答态（awaiting_human），禁止 BOT 代答结单",
            recordedBy: "tool:superfish_answer_question",
          });
        }
        if (
          (ticket.sourceSessionUid && actor.sessionUid && ticket.sourceSessionUid === actor.sessionUid)
          || (ticket.sourceBotId && actor.actorId === ticket.sourceBotId)
        ) {
          return toLosslessJsonObject({
            ok: false,
            error: "ROLE_PERMISSION_DENIED",
            message: "提问发起者禁止自问自答结单，请等待对应负责人或项目经理答复",
            recordedBy: "tool:superfish_answer_question",
          });
        }
        if (ticket.projectId) {
          const callerSessRes = actor.hostSessionId
            ? deps.engine.getSessionByHostId("dsh", actor.hostSessionId)
            : null;
          const callerSessionProjectId =
            callerSessRes?.ok && callerSessRes.data ? callerSessRes.data.projectId : null;

          // Cross-project boundary: host session belonging to another project NEVER answers here
          if (
            actor.hostSessionId !== null
            && callerSessionProjectId !== null
            && callerSessionProjectId !== ticket.projectId
          ) {
            return toLosslessJsonObject({
              ok: false,
              error: "ROLE_PERMISSION_DENIED",
              message: "跨项目会话禁止越权答复本项目的执行提问单",
              recordedBy: "tool:superfish_answer_question",
            });
          }

          const memRes = deps.engine.listProjectMemberships(ticket.projectId);
          const memberships = memRes.ok ? memRes.data : [];
          const projRes = deps.engine.getProjectDetail(ticket.projectId);
          const defaultBotId = projRes.ok ? projRes.data.project.defaultBotId : null;
          const claimedBotStr = typeof args.botId === "string" ? args.botId.trim() : "";

          const caller = resolveCallerProjectRole({
            memberships,
            defaultBotId,
            targetProjectId: ticket.projectId,
            callerSessionProjectId,
            actorId: actor.actorId,
            sessionUid: actor.sessionUid,
            hostSessionId: actor.hostSessionId,
            hasHostExec: exec !== undefined,
            claimedCallerBotId: claimedBotStr,
            allowUnverifiedDefaultPm: false,
          });

          const isActivePm = caller.role === "pm";
          const isStreamLeader =
            caller.role === "leader"
            && (ticket.streamId === null || caller.streamId === ticket.streamId);

          // Designated leader target: if ticket or leader slot is pinned to a specific sessionUid,
          // an unrelated casual session sharing the same botId CANNOT impersonate it.
          const isDesignatedTarget = (() => {
            if (
              ticket.leaderSessionUid !== null
              && actor.sessionUid !== null
              && ticket.leaderSessionUid === actor.sessionUid
            ) {
              return true;
            }
            if (ticket.leaderBotId !== null && ticket.leaderBotId === actor.actorId) {
              if (actor.hostSessionId !== null) {
                if (ticket.leaderSessionUid !== null && actor.sessionUid !== ticket.leaderSessionUid) {
                  return false;
                }
                const pinnedLeaderSlot = memberships.find(
                  (m) =>
                    m.status === "active"
                    && m.role === "leader"
                    && m.botId === actor.actorId
                    && (ticket.streamId === null || m.streamId === ticket.streamId)
                    && m.sessionUid !== null,
                );
                if (
                  pinnedLeaderSlot
                  && actor.sessionUid !== pinnedLeaderSlot.sessionUid
                  && callerSessionProjectId !== ticket.projectId
                ) {
                  return false;
                }
              }
              return true;
            }
            return false;
          })();

          if (ticket.status === "routed_to_leader") {
            if (!isDesignatedTarget && !isStreamLeader && !isActivePm) {
              return toLosslessJsonObject({
                ok: false,
                error: "ROLE_PERMISSION_DENIED",
                message: "仅该工单指定的工作线负责人或项目经理（PM）有权答复结单，普通执行成员或无关 BOT 禁止越权答复",
                recordedBy: "tool:superfish_answer_question",
              });
            }
          } else if (ticket.status === "escalated_to_pm") {
            if (!isActivePm) {
              return toLosslessJsonObject({
                ok: false,
                error: "ROLE_PERMISSION_DENIED",
                message: "该工单已升级至项目经理（PM），仅该项目活跃项目经理有权答复结单，跨项目/闲聊会话、工作线负责人或执行成员禁止越权答复",
                recordedBy: "tool:superfish_answer_question",
              });
            }
          }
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
          ticketId,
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
        const ticketId = String(args.ticketId ?? "").trim();
        const ticketRes = deps.engine.getQuestionTicket(ticketId);
        if (!ticketRes.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: ticketRes.code,
            message: ticketRes.message,
            recordedBy: "tool:superfish_escalate_question",
          });
        }
        const ticket = ticketRes.data;
        if (
          ticket.status === "awaiting_human"
          || ticket.status === "answered"
          || ticket.status === "aborted"
          || ticket.status === "timed_out"
        ) {
          return toLosslessJsonObject({
            ok: false,
            error: "TICKET_NOT_ESCALATABLE",
            message: `提问单当前状态为 ${ticket.status}，不可再升级或篡改`,
            recordedBy: "tool:superfish_escalate_question",
          });
        }

        const target = args.target === "pm" ? "pm" : "human";

        if (ticket.projectId) {
          const callerSessRes = actor.hostSessionId
            ? deps.engine.getSessionByHostId("dsh", actor.hostSessionId)
            : null;
          const callerSessionProjectId =
            callerSessRes?.ok && callerSessRes.data ? callerSessRes.data.projectId : null;

          if (
            actor.hostSessionId !== null
            && callerSessionProjectId !== null
            && callerSessionProjectId !== ticket.projectId
          ) {
            return toLosslessJsonObject({
              ok: false,
              error: "ROLE_PERMISSION_DENIED",
              message: "跨项目会话禁止越权升级本项目的执行提问单",
              recordedBy: "tool:superfish_escalate_question",
            });
          }

          const memRes = deps.engine.listProjectMemberships(ticket.projectId);
          const memberships = memRes.ok ? memRes.data : [];
          const projRes = deps.engine.getProjectDetail(ticket.projectId);
          const defaultBotId = projRes.ok ? projRes.data.project.defaultBotId : null;
          const claimedBotStr = typeof args.botId === "string" ? args.botId.trim() : "";

          const caller = resolveCallerProjectRole({
            memberships,
            defaultBotId,
            targetProjectId: ticket.projectId,
            callerSessionProjectId,
            actorId: actor.actorId,
            sessionUid: actor.sessionUid,
            hostSessionId: actor.hostSessionId,
            hasHostExec: exec !== undefined,
            claimedCallerBotId: claimedBotStr,
            allowUnverifiedDefaultPm: false,
          });

          const isSourceAsker =
            (ticket.sourceSessionUid !== null
              && actor.sessionUid !== null
              && ticket.sourceSessionUid === actor.sessionUid)
            || (ticket.sourceBotId !== null && ticket.sourceBotId === actor.actorId);
          const isActivePm = caller.role === "pm";
          const isStreamLeader =
            caller.role === "leader"
            && (ticket.streamId === null || caller.streamId === ticket.streamId);
          const isDesignatedLeader = (() => {
            if (isSourceAsker) return false;
            if (
              ticket.leaderSessionUid !== null
              && actor.sessionUid !== null
              && ticket.leaderSessionUid === actor.sessionUid
            ) {
              return true;
            }
            if (ticket.leaderBotId !== null && ticket.leaderBotId === actor.actorId) {
              if (actor.hostSessionId !== null) {
                if (ticket.leaderSessionUid !== null && actor.sessionUid !== ticket.leaderSessionUid) {
                  return false;
                }
                const pinnedLeaderSlot = memberships.find(
                  (m) =>
                    m.status === "active"
                    && m.role === "leader"
                    && m.botId === actor.actorId
                    && (ticket.streamId === null || m.streamId === ticket.streamId)
                    && m.sessionUid !== null,
                );
                if (
                  pinnedLeaderSlot
                  && actor.sessionUid !== pinnedLeaderSlot.sessionUid
                  && callerSessionProjectId !== ticket.projectId
                ) {
                  return false;
                }
              }
              return true;
            }
            return false;
          })();

          if (ticket.status === "routed_to_leader") {
            if (isSourceAsker || (!isDesignatedLeader && !isStreamLeader && !isActivePm)) {
              return toLosslessJsonObject({
                ok: false,
                error: "ROLE_PERMISSION_DENIED",
                message: "仅该工单目标工作线负责人或项目经理（PM）有权升级，一线执行成员或无关会话禁止越权操作",
                recordedBy: "tool:superfish_escalate_question",
              });
            }
          } else if (ticket.status === "escalated_to_pm") {
            if (target === "human") {
              if (!isActivePm) {
                return toLosslessJsonObject({
                  ok: false,
                  error: "ROLE_PERMISSION_DENIED",
                  message: "工单已处于待项目经理处理态，仅该项目活跃项目经理（PM）有权升级给人类所有者",
                  recordedBy: "tool:superfish_escalate_question",
                });
              }
            } else if (!isDesignatedLeader && !isStreamLeader && !isActivePm) {
              return toLosslessJsonObject({
                ok: false,
                error: "ROLE_PERMISSION_DENIED",
                message: "无权操作该已升级提问单",
                recordedBy: "tool:superfish_escalate_question",
              });
            }
          }
        }

        // Idempotent debounce for repeated escalation to PM
        if (ticket.status === "escalated_to_pm" && target === "pm") {
          return toLosslessJsonObject({
            ok: true,
            ...ticket,
            ticket,
            alreadyEscalated: true,
            notifiedPm: false,
            notifyReason: "工单已处于待项目经理处理状态，跳过重复唤醒",
            recordedBy: "tool:superfish_escalate_question",
            delegationRef: actor.delegationRef,
          });
        }

        if (typeof deps.questionRouter.escalateTicket === "function") {
          const esc = await deps.questionRouter.escalateTicket({
            ticketId,
            target,
            leaderContext: String(args.leaderContext ?? ""),
            recommendation: typeof args.recommendation === "string" ? args.recommendation : undefined,
            actorKind: "bot",
            actorId: actor.actorId,
          });
          return toLosslessJsonObject(
            esc.ok
              ? {
                  ok: true,
                  ...esc.ticket,
                  notifiedPm: esc.notifiedPm,
                  ...(esc.alreadyEscalated ? { alreadyEscalated: true } : {}),
                  ...(esc.notifyReason ? { notifyReason: esc.notifyReason } : {}),
                  recordedBy: "tool:superfish_escalate_question",
                  delegationRef: actor.delegationRef,
                }
              : { ok: false, error: esc.code, message: esc.message, recordedBy: "tool:superfish_escalate_question" },
          );
        }
        const res = deps.engine.escalateQuestionTicket({
          ticketId,
          target,
          leaderContext: String(args.leaderContext ?? ""),
          recommendation: typeof args.recommendation === "string" ? args.recommendation : undefined,
          actorKind: "bot",
          actorId: actor.actorId,
        });
        if (res.ok && deps.outbox && res.effects.length > 0) {
          void deps.outbox.flush(res.effects).catch(() => {});
        }
        return toLosslessJsonObject(
          res.ok
            ? { ok: true, ...res.data, recordedBy: "tool:superfish_escalate_question", delegationRef: actor.delegationRef }
            : { ok: false, error: res.code, message: res.message, recordedBy: "tool:superfish_escalate_question" },
        );
      },
    },
    {
      name: "superfish_post_steering",
      description:
        "向指定项目的「项目推进小组」发言，汇报工作线进展、提议关键成果、定向 @ 协作成员或回复已有讨论串（自动递增 hop 防循环风暴）。",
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
          mentions: {
            type: "array",
            description: "可选：定向唤醒目标列表（如 [\"all\"] / [\"role:pm\"] / [\"bot:<id>\"] / [\"stream:<id>\"] / [\"none\"]）",
            items: { type: "string" },
          },
          threadId: {
            type: "string",
            description: "可选：讨论串 ID，回复推进小组已有消息时务必携带相同 threadId",
          },
          hopCount: {
            type: "integer",
            description: "可选：流转跳数（回复已有讨论串时系统自动按最新消息递增防伪造归零）",
          },
          botId: {
            type: "string",
            description: "可选：发言 BOT ID（宿主会话自动校对防冒充）",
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
        const roomId = detail.data.steeringRoom.roomId;
        const kind = ["broadcast", "handoff", "status", "decision"].includes(String(args.kind))
          ? (String(args.kind) as "broadcast" | "handoff" | "status" | "decision")
          : "status";
        const mentions = Array.isArray(args.mentions)
          ? args.mentions.map((m) => String(m).trim()).filter((m) => m.length > 0)
          : undefined;
        const threadId =
          typeof args.threadId === "string" && args.threadId.trim().length > 0
            ? args.threadId.trim()
            : null;
        const explicitHop =
          typeof args.hopCount === "number" && Number.isFinite(args.hopCount) && args.hopCount >= 0
            ? Math.min(16, Math.floor(args.hopCount))
            : null;

        // Enforce full-room SQL-aggregated dual room-level + thread-level monotonic hop ceiling
        // (ZERO LIMIT 50 window, immune to 60+ record-only log flooding and system auto-messages!)
        const hopStatsRes = deps.engine.getRoomSteeringHopStats(roomId, threadId);
        const hopCalc = computeHopFromStats(
          hopStatsRes.ok
            ? hopStatsRes.data
            : { roomBotStreak: 0, roomMaxHop: 0, threadBotStreak: 0, threadMaxHop: 0 },
          explicitHop,
          MAX_STEERING_HOPS,
        );
        const resolvedHop = hopCalc.effectiveHop;
        const isRecordOnly = mentions?.includes("none") === true;
        const blockedByHopLimit = !isRecordOnly && hopCalc.blockedByHopLimit;
        const deliveryStatus = isRecordOnly
          ? "recorded"
          : blockedByHopLimit
            ? "skipped"
            : "pending";
        const deliveryDetail = blockedByHopLimit
          ? {
              senderOrigin: "bot",
              reason: hopCalc.reason,
              blockedByHopLimit: true,
              hopCount: resolvedHop,
              threadHop: hopCalc.threadHop,
              roomHop: hopCalc.roomHop,
              nextHop: resolvedHop + 1,
              threadId,
              targets: [],
            }
          : { senderOrigin: "bot" };

        const resolvedBotId = actor.hostSessionId
          ? actor.actorId
          : (typeof args.botId === "string" && args.botId.trim().length > 0 ? args.botId.trim() : null);

        const res = deps.engine.postRoomMessage({
          roomId,
          sessionUid: actor.sessionUid,
          botId: resolvedBotId,
          actor: String(args.actor ?? "BOT"),
          kind,
          body: String(args.body ?? ""),
          threadId,
          hopCount: resolvedHop,
          mentions,
          deliveryStatus,
          deliveryDetail,
          dispatch: !isRecordOnly && !blockedByHopLimit,
        });
        if (res.ok && deps.outbox && res.effects.length > 0) {
          void deps.outbox.flush(res.effects).catch(() => {});
        }
        return toLosslessJsonObject(
          res.ok
            ? {
                ...res.data,
                blockedByHopLimit,
                recordedBy: "tool:superfish_post_steering",
                delegationRef: actor.delegationRef,
              }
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
    ...buildGovernanceToolDefinitions({
      engine: deps.engine,
      steeringDispatcher: deps.steeringDispatcher,
      outbox: deps.outbox,
    }),
    ...buildSessionToolDefinitions({
      engine: deps.engine,
      steeringDispatcher: deps.steeringDispatcher,
      getWorkspaceRegistry: deps.getWorkspaceRegistry,
    }),
    ...buildNotifyToolDefinitions({
      engine: deps.engine,
      channelNotifier: deps.channelNotifier,
    }),
  ];
}

export function installSteeringTools(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForTools;
  readonly questionRouter: QuestionRouterController;
  readonly steeringDispatcher?: SteeringDispatcher;
  readonly channelNotifier?: ChannelNotifier;
  readonly getWorkspaceRegistry?: () => DshWorkspaceRegistryFullLike | null;
  readonly outbox?: EffectsOutbox;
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
    steeringDispatcher: deps.steeringDispatcher,
    channelNotifier: deps.channelNotifier,
    getWorkspaceRegistry: deps.getWorkspaceRegistry,
    outbox: deps.outbox,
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
