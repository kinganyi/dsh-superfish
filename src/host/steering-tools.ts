/**
 * DSH 0.3.0-alpha.1 Native Steering Tools (`src/host/steering-tools.ts`).
 *
 * Houses the 5 core steering/patrol/question tools:
 *  1. `superfish_patrol_project`
 *  2. `superfish_bind_project_root`
 *  3. `superfish_answer_question`
 *  4. `superfish_escalate_question`
 *  5. `superfish_post_steering`
 *
 * Also retains backward-compatible exports (`buildSteeringToolDefinitions`, `installSteeringTools`,
 * `resolveTrustedToolActor`, `toLosslessJsonObject`, `SteeringToolsDeps`, `SteeringToolsDisposer`,
 * etc.) without any circular dependency (`tool-primitives.ts` is the acyclic leaf).
 */
import type { CorpusIngestClient } from "../app/corpus-ingest-client.ts";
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
import { buildAnalysisToolDefinitions } from "./analysis-tools.ts";
import type { ChannelNotifier } from "./channel-notifier.ts";
import { buildCorpusToolDefinitions } from "./corpus-tools.ts";
import { buildGovernanceToolDefinitions } from "./governance-tools.ts";
import type { HostContextLike } from "./host-ctx.ts";
import { buildMemoryToolDefinitions } from "./memory-tools.ts";
import { buildNotifyToolDefinitions } from "./notify-tools.ts";
import type { QuestionRouterController } from "./question-waterfall.ts";
import { buildSessionToolDefinitions } from "./session-tools.ts";
import {
  DEFAULT_TOOL_OUTPUT,
  HUMAN_SPOOF_RE,
  registerToolDefinitions,
  resolveTrustedToolActor,
  toLosslessJsonObject,
  toolErrorResponse,
  type DshJsonSchemaNode,
  type DshTextContentBlock,
  type DshToolDefinitionLike,
  type DshToolExecContextLike,
  type SteeringToolsDisposer,
} from "./tool-primitives.ts";

export {
  DEFAULT_TOOL_OUTPUT,
  resolveTrustedToolActor,
  toLosslessJsonObject,
  toolErrorResponse,
  type DshJsonSchemaNode,
  type DshTextContentBlock,
  type DshToolDefinitionLike,
  type DshToolExecContextLike,
  type SteeringToolsDisposer,
};

export interface SteeringCoreToolsDeps {
  readonly engine: EngineForTools;
  readonly questionRouter: QuestionRouterController;
  readonly outbox?: EffectsOutbox;
}

export interface SteeringToolsDeps extends SteeringCoreToolsDeps {
  readonly steeringDispatcher?: SteeringDispatcher;
  readonly channelNotifier?: ChannelNotifier;
  readonly getWorkspaceRegistry?: () => DshWorkspaceRegistryFullLike | null;
  readonly corpusIngestClient?: CorpusIngestClient;
  readonly onAnalystSessionMarked?: (info: {
    readonly host: string;
    readonly sessionId: string;
    readonly sessionUid: string | null;
  }) => void;
  readonly canReadOwnerPrivateCorpus?: (actorId: string) => boolean;
}

export function buildSteeringCoreToolDefinitions(
  deps: SteeringCoreToolsDeps,
): readonly DshToolDefinitionLike[] {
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
      output: DEFAULT_TOOL_OUTPUT,
      async execute(args: Record<string, unknown>, _exec?: DshToolExecContextLike) {
        const res = deps.engine.patrolProject(String(args.projectKey ?? ""));
        return toLosslessJsonObject(res.ok ? res.data : { error: res.code, message: res.message });
      },
    },
    {
      name: "superfish_bind_project_root",
      description: "为 SuperFish 项目或指定工作线新增关联本地工作目录（受 6 层安全策略 `project.root.bind` 保护并记入审计）。人类 owner 默认可用；BOT 必须由 owner 授予 project.root.bind allow 策略，花名册岗位不等于授权。调用前先用 superfish_get_project_roster 查看 roots：owner 已在面板绑定的目录直接使用即可，不要重复绑定。POLICY_DENIED 只表示 BOT 没有该调用授权，不代表目录未绑定。",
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
      output: DEFAULT_TOOL_OUTPUT,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_bind_project_root",
          { sensitive: true, defaultFallback: "" },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_bind_project_root", actor.error, actor.message);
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
        if (!res.ok) {
          return toLosslessJsonObject({
            error: res.code,
            message: res.message,
            ...(res.code === "POLICY_DENIED"
              ? {
                  hint: "project.root.bind 是六层策略能力，BOT 默认无授权；花名册岗位不等于授权。若 owner 已在面板绑定目录，请用 superfish_get_project_roster 查看 roots 后直接使用，无需再次调用本工具。若确需 BOT 本人绑定或修改目录，请 owner 在 设置→权限策略与留痕 为本 BOT/本项目添加 project.root.bind 的 allow 策略。",
                }
              : {}),
          });
        }
        return toLosslessJsonObject(res.data);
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
      output: DEFAULT_TOOL_OUTPUT,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_answer_question",
          { sensitive: true, defaultFallback: "leader_bot" },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_answer_question", actor.error, actor.message);
        }
        const ticketId = String(args.ticketId ?? "").trim();
        const ticketRes = deps.engine.getQuestionTicket(ticketId);
        if (!ticketRes.ok) {
          return toolErrorResponse("superfish_answer_question", ticketRes.code, ticketRes.message);
        }
        const ticket = ticketRes.data;
        if (ticket.status === "awaiting_human") {
          return toolErrorResponse(
            "superfish_answer_question",
            "HUMAN_ANSWER_REQUIRED",
            "该提问单处于等待人类必答态（awaiting_human），禁止 BOT 代答结单",
          );
        }
        if (
          (ticket.sourceSessionUid && actor.sessionUid && ticket.sourceSessionUid === actor.sessionUid)
          || (ticket.sourceBotId && actor.actorId === ticket.sourceBotId)
        ) {
          return toolErrorResponse(
            "superfish_answer_question",
            "ROLE_PERMISSION_DENIED",
            "提问发起者禁止自问自答结单，请等待对应负责人或项目经理答复",
          );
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
            return toolErrorResponse(
              "superfish_answer_question",
              "ROLE_PERMISSION_DENIED",
              "跨项目会话禁止越权答复本项目的执行提问单",
            );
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
              return toolErrorResponse(
                "superfish_answer_question",
                "ROLE_PERMISSION_DENIED",
                "仅该工单指定的工作线负责人或项目经理（PM）有权答复结单，普通执行成员或无关 BOT 禁止越权答复",
              );
            }
          } else if (ticket.status === "escalated_to_pm") {
            if (!isActivePm) {
              return toolErrorResponse(
                "superfish_answer_question",
                "ROLE_PERMISSION_DENIED",
                "该工单已升级至项目经理（PM），仅该项目活跃项目经理有权答复结单，跨项目/闲聊会话、工作线负责人或执行成员禁止越权答复",
              );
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
      output: DEFAULT_TOOL_OUTPUT,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_escalate_question",
          { sensitive: true, defaultFallback: "leader_bot" },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_escalate_question", actor.error, actor.message);
        }
        const ticketId = String(args.ticketId ?? "").trim();
        const ticketRes = deps.engine.getQuestionTicket(ticketId);
        if (!ticketRes.ok) {
          return toolErrorResponse("superfish_escalate_question", ticketRes.code, ticketRes.message);
        }
        const ticket = ticketRes.data;
        if (
          ticket.status === "awaiting_human"
          || ticket.status === "answered"
          || ticket.status === "aborted"
          || ticket.status === "timed_out"
        ) {
          return toolErrorResponse(
            "superfish_escalate_question",
            "TICKET_NOT_ESCALATABLE",
            `提问单当前状态为 ${ticket.status}，不可再升级或篡改`,
          );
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
            return toolErrorResponse(
              "superfish_escalate_question",
              "ROLE_PERMISSION_DENIED",
              "跨项目会话禁止越权升级本项目的执行提问单",
            );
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
              return toolErrorResponse(
                "superfish_escalate_question",
                "ROLE_PERMISSION_DENIED",
                "仅该工单目标工作线负责人或项目经理（PM）有权升级，一线执行成员或无关会话禁止越权操作",
              );
            }
          } else if (ticket.status === "escalated_to_pm") {
            if (target === "human") {
              if (!isActivePm) {
                return toolErrorResponse(
                  "superfish_escalate_question",
                  "ROLE_PERMISSION_DENIED",
                  "工单已处于待项目经理处理态，仅该项目活跃项目经理（PM）有权升级给人类所有者",
                );
              }
            } else if (!isDesignatedLeader && !isStreamLeader && !isActivePm) {
              return toolErrorResponse(
                "superfish_escalate_question",
                "ROLE_PERMISSION_DENIED",
                "无权操作该已升级提问单",
              );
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
      output: DEFAULT_TOOL_OUTPUT,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_post_steering",
          { defaultFallback: "BOT" },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_post_steering", actor.error, actor.message);
        }
        const claimedActor = typeof args.actor === "string" ? args.actor.trim() : "";
        if (claimedActor && HUMAN_SPOOF_RE.test(claimedActor)) {
          deps.engine.recordToolSpoofAudit({
            toolName: "superfish_post_steering",
            hostSessionId: actor.hostSessionId,
            actualBotId: actor.actorId,
            claimedBotId: claimedActor,
            delegationRef: actor.delegationRef,
            reason: `superfish_post_steering 禁止发言人冒充人类身份（actor=${claimedActor}）`,
          });
          return toolErrorResponse(
            "superfish_post_steering",
            "ACTOR_SPOOFING_DENIED",
            "禁止冒充人类身份（human:*）向项目推进小组发言",
          );
        }

        const botsRes = deps.engine.listBots();
        const registeredBots = botsRes.ok ? botsRes.data : [];
        const trustedBot = registeredBots.find((b) => b.botId === actor.actorId) ?? null;
        if (actor.hostSessionId && claimedActor) {
          const impersonated = registeredBots.find(
            (b) =>
              b.botId !== actor.actorId
              && (b.botId === claimedActor || b.name.trim().toLowerCase() === claimedActor.toLowerCase()),
          );
          if (impersonated) {
            deps.engine.recordToolSpoofAudit({
              toolName: "superfish_post_steering",
              hostSessionId: actor.hostSessionId,
              actualBotId: actor.actorId,
              claimedBotId: claimedActor,
              delegationRef: actor.delegationRef,
              reason: `宿主会话 ${actor.hostSessionId} 真实归属 ${actor.actorId}，拒绝冒充已登记 BOT「${impersonated.name}」(${impersonated.botId})发言`,
            });
            return toolErrorResponse(
              "superfish_post_steering",
              "ACTOR_SPOOFING_DENIED",
              `禁止冒充其他已登记 BOT（${impersonated.name}）在项目推进小组发言`,
            );
          }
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

        const res = deps.engine.postRoomMessage({
          roomId,
          sessionUid: actor.sessionUid,
          botId: trustedBot ? trustedBot.botId : null,
          actor: claimedActor || trustedBot?.name || actor.actorId || "BOT",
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
  ];
}

/**
 * Backward-compatible composite builder returning all 21 built-in SuperFish tools.
 * New code should prefer `buildAllSuperfishToolDefinitions` in `src/host/tool-registry.ts`.
 */
export function buildSteeringToolDefinitions(deps: SteeringToolsDeps): readonly DshToolDefinitionLike[] {
  return [
    ...buildSteeringCoreToolDefinitions({
      engine: deps.engine,
      questionRouter: deps.questionRouter,
      outbox: deps.outbox,
    }),
    ...buildAnalysisToolDefinitions({
      engine: deps.engine,
      onAnalystSessionMarked: deps.onAnalystSessionMarked,
    }),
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
    ...buildCorpusToolDefinitions({
      engine: deps.engine,
      corpusIngestClient: deps.corpusIngestClient,
      canReadOwnerPrivateCorpus: deps.canReadOwnerPrivateCorpus,
    }),
    ...buildMemoryToolDefinitions({
      engine: deps.engine,
      outbox: deps.outbox,
    }),
  ];
}

/**
 * Backward-compatible installer; delegates to `registerToolDefinitions`.
 */
export function installSteeringTools(
  deps: SteeringToolsDeps & { readonly ctx: HostContextLike },
): SteeringToolsDisposer {
  return registerToolDefinitions(deps.ctx, buildSteeringToolDefinitions(deps));
}
