/**
 * DSH 0.3.0-alpha.1 Project Governance Native Tools (`src/host/governance-tools.ts`).
 *
 * Encapsulates the 6 v2.4 Project Role & Steering Room governance tools:
 *  1. `superfish_get_project_roster`
 *  2. `superfish_assign_project_role`
 *  3. `superfish_manage_project`
 *  4. `superfish_spawn_project_session`
 *  5. `superfish_propose_goal_change` (draft-only; ZERO approve/reject tools!)
 *  6. `superfish_read_steering`
 *
 * Strictly obeys:
 *  - DSH 0.3.0-alpha.1 `assertSupportedJsonSchema` (ONLY `type`, `properties`, `required`,
 *    `additionalProperties`, `items`, `enum`, `const`, `description`).
 *  - `EngineForTools` narrow port (zero `approve`/`reject` methods).
 *  - `assertRoleCanPerformGovernance` role authorization gate.
 */
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import type { SteeringDispatcher } from "../app/steering-dispatcher.ts";
import type { EngineForTools } from "../domain/engine.ts";
import {
  assertRoleCanPerformGovernance,
  resolveCallerProjectRole,
  type GovernanceAction,
  type ProjectMemberRole,
} from "../domain/project-governance.ts";
import {
  DEFAULT_TOOL_OUTPUT,
  resolveTrustedToolActor,
  toLosslessJsonObject,
  toolErrorResponse,
  type DshToolDefinitionLike,
  type DshToolExecContextLike,
} from "./tool-primitives.ts";

export interface GovernanceToolsDeps {
  readonly engine: EngineForTools;
  readonly steeringDispatcher?: SteeringDispatcher;
  readonly outbox?: EffectsOutbox;
}

export function checkGovernancePermission(params: {
  readonly engine: EngineForTools;
  readonly projectKey: string;
  readonly action: GovernanceAction;
  readonly targetStreamId?: string | null;
  readonly exec: DshToolExecContextLike | undefined;
  readonly claimedCallerBotId: unknown;
  readonly toolName: string;
}):
  | {
      readonly ok: true;
      readonly projectId: string;
      readonly projectKey: string;
      readonly projectName: string;
      readonly steeringRoomId: string | null;
      readonly actorId: string;
      readonly sessionUid: string | null;
      readonly hostSessionId: string | null;
      readonly delegationRef: string;
      readonly callerRole: ProjectMemberRole;
      readonly callerStreamId: string | null;
    }
  | {
      readonly ok: false;
      readonly response: Record<string, unknown>;
    } {
  const actor = resolveTrustedToolActor(
    params.engine,
    params.exec,
    params.claimedCallerBotId,
    params.toolName,
    { sensitive: true, defaultFallback: "pm_bot" },
  );
  if (!actor.ok) {
    return {
      ok: false,
      response: toolErrorResponse(params.toolName, actor.error, actor.message),
    };
  }

  const detailRes = params.engine.getProjectDetail(params.projectKey);
  if (!detailRes.ok) {
    return {
      ok: false,
      response: toLosslessJsonObject({
        ok: false,
        error: detailRes.code,
        message: detailRes.message,
        recordedBy: `tool:${params.toolName}`,
      }),
    };
  }

  const memRes = params.engine.listProjectMemberships(detailRes.data.project.projectId);
  const memberships = memRes.ok ? memRes.data : (detailRes.data.memberships ?? []);
  const claimedStr = typeof params.claimedCallerBotId === "string" ? params.claimedCallerBotId.trim() : "";
  const callerSessRes = actor.hostSessionId
    ? params.engine.getSessionByHostId("dsh", actor.hostSessionId)
    : null;
  const callerSessionProjectId = callerSessRes?.ok && callerSessRes.data ? callerSessRes.data.projectId : null;

  const caller = resolveCallerProjectRole({
    memberships,
    defaultBotId: detailRes.data.project.defaultBotId,
    targetProjectId: detailRes.data.project.projectId,
    callerSessionProjectId,
    actorId: actor.actorId,
    sessionUid: actor.sessionUid,
    hostSessionId: actor.hostSessionId,
    hasHostExec: params.exec !== undefined,
    claimedCallerBotId: claimedStr,
  });

  const perm = assertRoleCanPerformGovernance(
    caller.role,
    params.action,
    caller.streamId,
    params.targetStreamId ?? null,
  );
  if (!perm.allowed) {
    return {
      ok: false,
      response: toLosslessJsonObject({
        ok: false,
        error: perm.code,
        message: perm.message,
        callerRole: caller.role,
        recordedBy: `tool:${params.toolName}`,
      }),
    };
  }

  return {
    ok: true,
    projectId: detailRes.data.project.projectId,
    projectKey: detailRes.data.project.key,
    projectName: detailRes.data.project.name,
    steeringRoomId: detailRes.data.steeringRoom?.roomId ?? null,
    actorId: actor.actorId,
    sessionUid: actor.sessionUid,
    hostSessionId: actor.hostSessionId,
    delegationRef: actor.delegationRef,
    callerRole: caller.role!,
    callerStreamId: caller.streamId,
  };
}

export function buildGovernanceToolDefinitions(
  deps: GovernanceToolsDeps,
): readonly DshToolDefinitionLike[] {
  const defaultOutput = DEFAULT_TOOL_OUTPUT;

  return [
    {
      name: "superfish_get_project_roster",
      description:
        "查看 SuperFish 项目的岗位花名册（PM / 工作线负责人 / 执行成员）、活跃工作线、已绑定根目录 roots（含 path/label/addedBy/purpose）、artifacts 证据根 artifactRoots（Owner 额外配置或会话工作区已物化的真实根）、当前项目总目标摘要、待人类确认的总目标草案列表，以及 KR 事实：keyResults（lifecycle/version/交付要求/验收事实）、krProposals（含待审 pendingKrProposals）、krDeliveries（证据与重验状态）、krNudgeCandidates（no_delivery/acceptance_waiting/rework 后端催办候选事实）。文件路径证据默认可用本项目各会话自己的工作区，无需 Owner 预先绑定成果区；也可使用 Owner 额外配置的成果区目录。绑定目录前先看 roots：owner 已绑定的目录直接使用即可，无需再调用 bind_root；AI 只能提议 KR 与提交交付，不能认可/验收。",
      parameters: {
        type: "object",
        properties: {
          projectKey: { type: "string", description: "项目标识或项目 ID" },
          includeInactive: { type: "boolean", description: "可选：是否包含已停用的历史岗位记录" },
        },
        required: ["projectKey"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>) {
        const projectKey = String(args.projectKey ?? "").trim();
        const detailRes = deps.engine.getProjectDetail(projectKey);
        if (!detailRes.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: detailRes.code,
            message: detailRes.message,
          });
        }
        const detail = detailRes.data;
        const memRes = deps.engine.listProjectMemberships(detail.project.projectId, {
          includeInactive: args.includeInactive === true,
        });
        const propRes = deps.engine.listGoalProposals(detail.project.projectId, "proposed");
        const krPropRes = deps.engine.listKeyResultProposals(detail.project.projectId, "proposed");
        const krNudgeRes = deps.engine.listKeyResultNudgeCandidates(detail.project.projectId);
        const goalSummary = detail.goalDoc
          ? {
              docId: detail.goalDoc.docId,
              version: detail.goalDoc.version,
              title: detail.goalDoc.title,
              excerpt: detail.goalDoc.content.slice(0, 400),
            }
          : null;

        return toLosslessJsonObject({
          ok: true,
          project: {
            projectId: detail.project.projectId,
            key: detail.project.key,
            name: detail.project.name,
            type: detail.project.type,
            status: detail.project.status,
          },
          memberships: memRes.ok ? memRes.data : (detail.memberships ?? []),
          streams: detail.streams,
          roots: detail.roots,
          artifactRoots: detail.artifactRoots ?? detail.roots.filter((r) => r.purpose === "artifacts"),
          keyResults: detail.keyResults,
          krProposals: detail.krProposals ?? [],
          krDeliveries: detail.krDeliveries ?? [],
          pendingKrProposals: krPropRes.ok ? krPropRes.data : [],
          krNudgeCandidates: krNudgeRes.ok ? krNudgeRes.data : [],
          goalSummary,
          pendingGoalProposals: propRes.ok ? propRes.data : [],
          steeringRoom: detail.steeringRoom,
        });
      },
    },

    {
      name: "superfish_assign_project_role",
      description:
        "在 SuperFish 项目中指派或调整岗位（pm / leader / worker）。三要素强校验：必须同时提供 botId（Bot）+ sessionTitle（会话名，≤80 UTF-8 字节、无换行）+ role（角色），leader 还需 streamId；缺一不写库。传入 sessionUid 时绑定已有会话并把其标题更新为 sessionTitle；不传 sessionUid 时由系统按 sessionTitle 拉起新的原生根会话并绑定。仅项目 PM 可指派 PM/Leader；工作线负责人仅可在本工作线内指派 Worker；Worker 无权执行。任命 leader 会自动同步工作线负责人并纳入项目推进组。",
      parameters: {
        type: "object",
        properties: {
          projectKey: { type: "string", description: "项目标识或项目 ID" },
          botId: { type: "string", description: "被指派的 BOT ID" },
          role: {
            type: "string",
            enum: ["pm", "leader", "worker"],
            description: "岗位角色：pm（项目经理）| leader（工作线负责人）| worker（一线执行成员）",
          },
          streamId: { type: "string", description: "工作线 ID（role=leader 时必填，worker 可选）" },
          sessionTitle: { type: "string", description: "必填：会话名（岗位绑定的原生会话标题；≤80 UTF-8 字节，无换行/控制字符）" },
          title: { type: "string", description: "可选：岗位显示称谓" },
          presetId: { type: "string", description: "可选：会话预设 ID（默认 pm/leader 用 super-agent-pm，worker 用 standard）" },
          sessionUid: { type: "string", description: "可选：绑定已有 SuperFish 会话 UID（提供时不再新建会话）" },
          callerBotId: { type: "string", description: "可选：发起调用的 BOT ID（宿主会自动校对防冒充）" },
        },
        required: ["projectKey", "botId", "role", "sessionTitle"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const projectKey = String(args.projectKey ?? "").trim();
        const roleRaw = String(args.role ?? "");
        if (!roleRaw.trim()) {
          return toLosslessJsonObject({
            ok: false,
            error: "ROLE_REQUIRED",
            message: "岗位角色必填：必须同时提供 Bot、会话名和角色（pm / leader / worker）",
            recordedBy: "tool:superfish_assign_project_role",
          });
        }
        if (roleRaw !== "pm" && roleRaw !== "leader" && roleRaw !== "worker") {
          return toLosslessJsonObject({
            ok: false,
            error: "INVALID_ROLE",
            message: `不支持的项目岗位角色：${roleRaw}`,
          });
        }
        const role: ProjectMemberRole = roleRaw;
        const streamId = typeof args.streamId === "string" && args.streamId.trim() ? args.streamId.trim() : null;
        const requiredAction: GovernanceAction = role === "worker" ? "spawn_worker" : "assign_leader";

        const gate = checkGovernancePermission({
          engine: deps.engine,
          projectKey,
          action: requiredAction,
          targetStreamId: streamId,
          exec,
          claimedCallerBotId: args.callerBotId,
          toolName: "superfish_assign_project_role",
        });
        if (!gate.ok) return gate.response;

        if (!deps.steeringDispatcher) {
          return toLosslessJsonObject({
            ok: false,
            error: "DISPATCHER_UNAVAILABLE",
            message: "宿主会话编排器（SteeringDispatcher）未挂载，无法完成三要素校验与原生会话绑定",
            recordedBy: "tool:superfish_assign_project_role",
          });
        }
        const res = await deps.steeringDispatcher.provisionProjectRole({
          projectKey: gate.projectKey,
          botId: String(args.botId ?? "").trim(),
          role,
          streamId,
          sessionTitle: typeof args.sessionTitle === "string" ? args.sessionTitle : null,
          sessionUid: typeof args.sessionUid === "string" && args.sessionUid.trim() ? args.sessionUid.trim() : null,
          presetId: typeof args.presetId === "string" && args.presetId.trim() ? args.presetId.trim() : undefined,
          title: typeof args.title === "string" ? args.title : undefined,
          actorId: gate.actorId,
          actorKind: "bot",
          attribution: {
            actorKind: "bot",
            actorId: gate.actorId,
            onBehalfOf: null,
            recordedBy: "tool:superfish_assign_project_role",
            delegationRef: gate.delegationRef,
          },
        });
        return toLosslessJsonObject(
          res.ok
            ? {
                ok: true,
                membership: res.membership,
                membershipId: res.membership.membershipId,
                mode: res.mode,
                sessionUid: res.sessionUid,
                hostSessionId: res.hostSessionId,
                title: res.title,
                hostRenamed: res.hostRenamed,
                presetId: res.presetId,
                ...(res.presetFallbackFrom !== undefined ? { presetFallbackFrom: res.presetFallbackFrom } : {}),
                ...(res.initialPromptDelivery ? { initialPromptDelivery: res.initialPromptDelivery } : {}),
                recordedBy: "tool:superfish_assign_project_role",
                delegationRef: gate.delegationRef,
              }
            : {
                ok: false,
                error: res.code,
                message: res.message,
                recordedBy: "tool:superfish_assign_project_role",
              },
        );
      },
    },

    {
      name: "superfish_manage_project",
      description:
        "在项目推进组讨论中直接配置项目结构：create_stream（建工作线）、update_stream_weight（调工作线权重）、bind_root（绑定本地工作目录，仅 workspace 根）。PM 可全项目操作；Leader 仅可在本工作线内 bind_root；Worker 无权操作。upsert_kr 已废弃（调用返回 DEPRECATED_ACTION）：AI 不能直接创建/修改生效 KR 或自填 status/progressPct；KR 请用 superfish_propose_key_result 提议（Owner 认可/编辑后才生效），交付证据用 superfish_submit_kr_delivery，最终仅 Owner 验收才算达成。注意 bind_root 额外受六层策略能力 project.root.bind 管控：owner 通过人类身份校验可用，BOT 必须由 owner 显式授予匹配的 allow 策略（花名册里的 PM/Leader 岗位只给角色，不等于授权）；artifacts 成果区是 Owner 可在面板额外配置的目录，文件路径证据默认也可用本项目各会话自己的工作区，无需预先绑定成果区。调用前先用 superfish_get_project_roster 查看 roots；若目录已由 owner 在面板绑定，直接使用现有根目录继续，不要重复调用 bind_root。POLICY_DENIED 只表示 BOT 没有 project.root.bind 授权，不代表目录未绑定。",
      parameters: {
        type: "object",
        properties: {
          projectKey: { type: "string", description: "项目标识或项目 ID" },
          action: {
            type: "string",
            enum: ["create_stream", "update_stream_weight", "upsert_kr", "bind_root"],
            description: "操作类型：create_stream | update_stream_weight | upsert_kr（已废弃，返回 DEPRECATED_ACTION）| bind_root",
          },
          streamId: { type: "string", description: "工作线 ID（update_stream_weight 必填；Leader 操作时须为本工作线 ID）" },
          name: { type: "string", description: "create_stream：工作线名称" },
          description: { type: "string", description: "create_stream：工作线说明" },
          leaderBotId: { type: "string", description: "create_stream 可选：工作线负责人 BOT ID（提供时 leaderSessionTitle 必填，由系统按会话名拉起并绑定负责人会话）" },
          leaderSessionTitle: { type: "string", description: "create_stream 带 leaderBotId 时必填：负责人会话名（≤80 UTF-8 字节）" },
          leaderSessionUid: { type: "string", description: "create_stream 带 leaderBotId 时可选：绑定已有会话 UID（提供时仍需 leaderSessionTitle）" },
          weight: { type: "number", description: "create_stream / update_stream_weight：展示权重（0-1000）" },
          krId: { type: "string", description: "upsert_kr 可选：已有 KR ID（不传则新建）" },
          title: { type: "string", description: "upsert_kr：关键成果标题" },
          acceptance: { type: "string", description: "upsert_kr 可选：验收标准" },
          status: {
            type: "string",
            enum: ["pending", "in_progress", "at_risk", "achieved"],
            description: "upsert_kr 可选：达成状态",
          },
          ownerBotId: { type: "string", description: "upsert_kr 可选：负责 BOT ID" },
          progressPct: { type: "number", description: "upsert_kr 可选：进度百分比" },
          path: { type: "string", description: "bind_root：本地工作目录绝对路径（若 owner 已在面板用「项目设置 / 目录管理」绑定，可改用 superfish_get_project_roster 读取 roots，无需本动作）" },
          label: { type: "string", description: "bind_root 可选：目录用途备注" },
          callerBotId: { type: "string", description: "可选：发起调用的 BOT ID" },
        },
        required: ["projectKey", "action"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const projectKey = String(args.projectKey ?? "").trim();
        const actionRaw = String(args.action ?? "");
        const streamId = typeof args.streamId === "string" && args.streamId.trim() ? args.streamId.trim() : null;

        let govAction: GovernanceAction;
        if (actionRaw === "create_stream" || actionRaw === "update_stream_weight") {
          govAction = "manage_stream";
        } else if (actionRaw === "upsert_kr") {
          govAction = "manage_kr";
        } else if (actionRaw === "bind_root") {
          govAction = "bind_root";
        } else {
          return toLosslessJsonObject({
            ok: false,
            error: "INVALID_ACTION",
            message: `不支持的治理动作：${actionRaw}`,
          });
        }

        const gate = checkGovernancePermission({
          engine: deps.engine,
          projectKey,
          action: govAction,
          targetStreamId: streamId,
          exec,
          claimedCallerBotId: args.callerBotId,
          toolName: "superfish_manage_project",
        });
        if (!gate.ok) return gate.response;

        const attribution = {
          actorKind: "bot" as const,
          actorId: gate.actorId,
          onBehalfOf: null,
          recordedBy: "tool:superfish_manage_project",
          delegationRef: gate.delegationRef,
        };

        if (actionRaw === "create_stream") {
          const leaderBotId =
            typeof args.leaderBotId === "string" && args.leaderBotId.trim() ? args.leaderBotId.trim() : null;
          if (leaderBotId) {
            if (!deps.steeringDispatcher) {
              return toLosslessJsonObject({
                ok: false,
                error: "DISPATCHER_UNAVAILABLE",
                message: "宿主会话编排器（SteeringDispatcher）未挂载，无法在创建负责人的同时拉起/校验原生会话",
                recordedBy: "tool:superfish_manage_project",
              });
            }
            const provisioned = await deps.steeringDispatcher.provisionStream({
              projectKey: gate.projectKey,
              name: String(args.name ?? ""),
              description: typeof args.description === "string" ? args.description : undefined,
              weight: typeof args.weight === "number" ? args.weight : undefined,
              leaderBotId,
              leaderSessionTitle:
                typeof args.leaderSessionTitle === "string"
                  ? args.leaderSessionTitle
                  : typeof args.sessionTitle === "string"
                    ? args.sessionTitle
                    : null,
              leaderSessionUid:
                typeof args.leaderSessionUid === "string" && args.leaderSessionUid.trim()
                  ? args.leaderSessionUid.trim()
                  : null,
              actorId: gate.actorId,
              actorKind: "bot",
              attribution,
            });
            return toLosslessJsonObject(
              provisioned.ok
                ? {
                    ok: true,
                    action: actionRaw,
                    stream: provisioned.stream,
                    ...(provisioned.leader ? { leader: provisioned.leader } : {}),
                  }
                : { ok: false, error: provisioned.code, message: provisioned.message },
            );
          }
          const res = deps.engine.createStream({
            projectKey: gate.projectKey,
            name: String(args.name ?? ""),
            description: typeof args.description === "string" ? args.description : undefined,
            leaderBotId: null,
            weight: typeof args.weight === "number" ? args.weight : undefined,
            actorKind: "bot",
            actorId: gate.actorId,
            attribution,
          });
          if (res.ok && deps.outbox && res.effects.length > 0) void deps.outbox.flush(res.effects).catch(() => {});
          return toLosslessJsonObject(
            res.ok
              ? { ok: true, action: actionRaw, stream: res.data }
              : { ok: false, error: res.code, message: res.message },
          );
        }

        if (actionRaw === "update_stream_weight") {
          if (!streamId) {
            return toLosslessJsonObject({ ok: false, error: "STREAM_REQUIRED", message: "调整权重必须提供 streamId" });
          }
          const res = deps.engine.updateStreamWeight(
            gate.projectKey,
            streamId,
            Number(args.weight),
            gate.actorId,
            { actorKind: "bot", attribution },
          );
          if (res.ok && deps.outbox && res.effects.length > 0) void deps.outbox.flush(res.effects).catch(() => {});
          return toLosslessJsonObject(
            res.ok
              ? { ok: true, action: actionRaw, result: res.data }
              : { ok: false, error: res.code, message: res.message },
          );
        }

        if (actionRaw === "upsert_kr") {
          const requestedKrId = typeof args.krId === "string" && args.krId.trim() ? args.krId.trim() : undefined;
          if (requestedKrId && gate.callerRole !== "pm") {
            const detailRes = deps.engine.getProjectDetail(gate.projectKey);
            if (detailRes.ok) {
              const existingKr = detailRes.data.keyResults.find((k) => k.krId === requestedKrId);
              if (existingKr && existingKr.streamId !== gate.callerStreamId) {
                return toLosslessJsonObject({
                  ok: false,
                  error: "ROLE_PERMISSION_DENIED",
                  message: "工作线负责人仅可修改本工作线内的关键成果，禁止跨工作线篡改或迁移既有关键成果",
                  callerRole: gate.callerRole,
                  recordedBy: "tool:superfish_manage_project",
                });
              }
            }
          }
          // v3.1: direct AI upsert of effective Key Results / status / progress is permanently retired.
          return toLosslessJsonObject({
            ok: false,
            error: "DEPRECATED_ACTION",
            message:
              "upsert_kr 已废弃：AI/工具不能直接创建或修改生效 KR，也不能填写 status / progressPct / achieved。"
              + "请改用 superfish_propose_key_result 提交 KR 定义草案（四要素 + requiredKinds 必填）由 Owner 认可/编辑；"
              + "交付证据请用 superfish_submit_kr_delivery；最终仅 Owner 验收交付才算达成。",
            recordedBy: "tool:superfish_manage_project",
          });
        }

        // bind_root
        const res = deps.engine.addProjectRoot({
          projectKey: gate.projectKey,
          path: String(args.path ?? ""),
          label: typeof args.label === "string" ? args.label : undefined,
          streamId,
          actorKind: "bot",
          actorId: gate.actorId,
          attribution,
        });
        if (res.ok && deps.outbox && res.effects.length > 0) void deps.outbox.flush(res.effects).catch(() => {});
        return toLosslessJsonObject(
          res.ok
            ? { ok: true, action: actionRaw, root: res.data }
            : {
                ok: false,
                error: res.code,
                message: res.message,
                ...(res.code === "POLICY_DENIED"
                  ? {
                      hint: "project.root.bind 是六层策略能力，BOT 默认无授权；花名册岗位不等于授权。若 owner 已在面板绑定目录，请用 superfish_get_project_roster 查看 roots 后直接使用，无需再次调用 bind_root。若确需 BOT 本人绑定或修改目录，请 owner 在 设置→权限策略与留痕 为本 BOT/本项目添加 project.root.bind 的 allow 策略。",
                    }
                  : {}),
              },
        );
      },
    },

    {
      name: "superfish_spawn_project_session",
      description:
        "按项目岗位拉起一个新的 DSH 原生根会话并自动绑定到岗位（pm/leader 默认使用 super-agent-pm 预设，worker 使用 standard 预设）。三要素强校验：必须同时提供 botId（Bot）+ sessionTitle（会话名，≤80 UTF-8 字节、无换行）+ role（角色），leader 还需 streamId；缺一不写库。PM 可拉起 leader/worker；Leader 仅可在本工作线内拉起 worker。",
      parameters: {
        type: "object",
        properties: {
          projectKey: { type: "string", description: "项目标识或项目 ID" },
          role: {
            type: "string",
            enum: ["pm", "leader", "worker"],
            description: "岗位角色：pm | leader | worker",
          },
          botId: { type: "string", description: "该会话归属的 BOT ID" },
          streamId: { type: "string", description: "工作线 ID（leader 必填，worker 可选）" },
          sessionTitle: { type: "string", description: "必填：会话名（新建原生会话的标题；≤80 UTF-8 字节，无换行/控制字符）" },
          cwd: { type: "string", description: "可选：工作目录路径（缺省取工作线或项目首个绑定目录）" },
          initialPrompt: { type: "string", description: "可选：拉起后立即投递的首条任务指令" },
          callerBotId: { type: "string", description: "可选：发起调用的 BOT ID" },
        },
        required: ["projectKey", "role", "botId", "sessionTitle"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const projectKey = String(args.projectKey ?? "").trim();
        const roleRaw = String(args.role ?? "");
        if (!roleRaw.trim()) {
          return toLosslessJsonObject({
            ok: false,
            error: "ROLE_REQUIRED",
            message: "岗位角色必填：必须同时提供 Bot、会话名和角色（pm / leader / worker）",
            recordedBy: "tool:superfish_spawn_project_session",
          });
        }
        if (roleRaw !== "pm" && roleRaw !== "leader" && roleRaw !== "worker") {
          return toLosslessJsonObject({
            ok: false,
            error: "INVALID_ROLE",
            message: `不支持的项目岗位角色：${roleRaw}`,
          });
        }
        const role: ProjectMemberRole = roleRaw;
        const streamId = typeof args.streamId === "string" && args.streamId.trim() ? args.streamId.trim() : null;
        const requiredAction: GovernanceAction = role === "worker" ? "spawn_worker" : "spawn_leader";

        const gate = checkGovernancePermission({
          engine: deps.engine,
          projectKey,
          action: requiredAction,
          targetStreamId: streamId,
          exec,
          claimedCallerBotId: args.callerBotId,
          toolName: "superfish_spawn_project_session",
        });
        if (!gate.ok) return gate.response;

        if (!deps.steeringDispatcher) {
          return toLosslessJsonObject({
            ok: false,
            error: "DISPATCHER_UNAVAILABLE",
            message: "宿主会话编排器（SteeringDispatcher）未挂载，无法拉起原生会话",
            recordedBy: "tool:superfish_spawn_project_session",
          });
        }

        const spawned = await deps.steeringDispatcher.provisionProjectRole({
          projectKey: gate.projectKey,
          botId: String(args.botId ?? "").trim(),
          role,
          streamId,
          sessionTitle: typeof args.sessionTitle === "string" ? args.sessionTitle : null,
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          initialPrompt: typeof args.initialPrompt === "string" ? args.initialPrompt : undefined,
          actorId: gate.actorId,
          actorKind: "bot",
          attribution: {
            actorKind: "bot",
            actorId: gate.actorId,
            onBehalfOf: null,
            recordedBy: "tool:superfish_spawn_project_session",
            delegationRef: gate.delegationRef,
          },
        });

        return toLosslessJsonObject(
          spawned.ok
            ? {
                ...spawned,
                membershipId: spawned.membership.membershipId,
                title: spawned.title,
                recordedBy: "tool:superfish_spawn_project_session",
                delegationRef: gate.delegationRef,
              }
            : {
                ok: false,
                error: spawned.code,
                message: spawned.message,
                recordedBy: "tool:superfish_spawn_project_session",
              },
        );
      },
    },

    {
      name: "superfish_propose_goal_change",
      description:
        "由项目经理（PM）起草项目总目标变更草案并提交至人门待审队列，同时播报至项目推进组供人类所有者一键确认。绝不直接覆盖总目标文档（正式生效仅限人类在面板确认）。",
      parameters: {
        type: "object",
        properties: {
          projectKey: { type: "string", description: "项目标识或项目 ID" },
          title: { type: "string", description: "新版总目标标题" },
          proposedContent: { type: "string", description: "提议的新版总目标完整 Markdown 正文" },
          rationale: { type: "string", description: "可选：变更原因与讨论依据说明" },
          sourceMessageId: { type: "string", description: "可选：关联的项目推进组讨论消息 ID" },
          callerBotId: { type: "string", description: "可选：发起起草的 PM BOT ID" },
        },
        required: ["projectKey", "title", "proposedContent"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const projectKey = String(args.projectKey ?? "").trim();
        const gate = checkGovernancePermission({
          engine: deps.engine,
          projectKey,
          action: "propose_goal",
          targetStreamId: null,
          exec,
          claimedCallerBotId: args.callerBotId,
          toolName: "superfish_propose_goal_change",
        });
        if (!gate.ok) return gate.response;

        const res = deps.engine.proposeGoalChange({
          projectKey: gate.projectKey,
          title: String(args.title ?? ""),
          proposedContent: String(args.proposedContent ?? ""),
          rationale: typeof args.rationale === "string" ? args.rationale : undefined,
          sourceMessageId: typeof args.sourceMessageId === "string" && args.sourceMessageId.trim()
            ? args.sourceMessageId.trim()
            : null,
          proposedByKind: "bot",
          proposedById: gate.actorId,
          actorKind: "bot",
          attribution: {
            actorKind: "bot",
            actorId: gate.actorId,
            onBehalfOf: null,
            recordedBy: "tool:superfish_propose_goal_change",
            delegationRef: gate.delegationRef,
          },
        });
        if (!res.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: res.code,
            message: res.message,
            recordedBy: "tool:superfish_propose_goal_change",
          });
        }

        // Automatically announce the draft in Steering Room (recorded-only, mentions=["none"]) for human owner review
        let announcedMessageId: string | null = null;
        if (gate.steeringRoomId) {
          const rationaleLine = res.data.rationale ? `\n变更依据：${res.data.rationale}` : "";
          const postRes = deps.engine.postRoomMessage({
            roomId: gate.steeringRoomId,
            sessionUid: gate.sessionUid,
            botId: gate.hostSessionId ? gate.actorId : null,
            actor: gate.actorId,
            kind: "decision",
            body: `【待确认 · 项目总目标变更草案】《${res.data.title}》（草案号 ${res.data.proposalId}，基于 v${res.data.baseVersion}）${rationaleLine}\n请人类所有者在项目推进组顶部审阅并点击「确认生效」或「退回」。`,
            refs: [res.data.proposalId],
            mentions: ["none"],
            deliveryStatus: "recorded",
            deliveryDetail: { senderOrigin: "system" },
            dispatch: false,
          });
          if (postRes.ok) {
            announcedMessageId = postRes.data.messageId;
          }
        }

        if (deps.outbox && res.effects.length > 0) {
          void deps.outbox.flush(res.effects).catch(() => {});
        }

        return toLosslessJsonObject({
          ok: true,
          proposal: res.data,
          announcedMessageId,
          recordedBy: "tool:superfish_propose_goal_change",
          delegationRef: gate.delegationRef,
        });
      },
    },

    {
      name: "superfish_propose_key_result",
      description:
        "提议关键成果（KR）定义草案（仅提议，不生效）。权限：项目 PM 可提议全项目 KR；工作线负责人（Leader）只能提议本工作线 KR；Worker 无权。"
        + "【提议前必须先向 Owner 问清】要交付什么？最终想看到什么（页面/文件/视频/链接）？怎样算完成？交付文件放哪里（默认可用本项目各会话自己的工作区，也可由 Owner 额外配置成果区目录）？"
        + "用 ask_user_question 或推进组提问；未问清时把问题写入 openQuestions，先别凭空创建 KR。工具无法证明你问过；真正强制的是四必填业务字段 title/deliverable/visibleOutcome/acceptance + requiredKinds（至少一种 link/path）+ 仅 Owner 可认可/编辑采纳的人门。"
        + "可选 krId + baseVersion 提议修订已有 KR（旧 KR 须 Owner 逐条补审）；草案进入待审列表并公告推进组，Owner 认可/编辑后生效，AI 不能自行生效或填 status/progressPct。",
      parameters: {
        type: "object",
        properties: {
          projectKey: { type: "string", description: "项目标识或项目 ID" },
          title: { type: "string", description: "必填：关键成果标题（要达成什么）" },
          deliverable: { type: "string", description: "必填：要交付什么（具体交付物）" },
          visibleOutcome: { type: "string", description: "必填：最终要看到什么（页面 / 文件 / 视频 / 链接）" },
          acceptance: { type: "string", description: "必填：怎样算完成（验收标准）" },
          requiredKinds: {
            type: "array",
            items: { type: "string", enum: ["link", "path"] },
            description: "必填：要求的交付证据类型（至少一种）：link=http/https 链接；path=成果文件路径（默认可用本项目各会话自己的工作区，或 Owner 额外配置的成果区目录）",
          },
          krId: { type: "string", description: "可选：修订已有 KR（或旧 legacy KR 补审）时提供目标 KR ID" },
          baseVersion: { type: "integer", description: "可选：修订已有 KR 时基于的版本号（乐观锁；不一致会冲突）" },
          streamId: { type: "string", description: "Leader 必填本线 streamId；PM 可选（缺省 null=项目级；修订时缺省继承原 KR）" },
          ownerBotId: { type: "string", description: "可选：建议的 KR 负责 BOT ID" },
          dueAt: { type: "string", description: "可选：到期时间（ISO8601；空=不自动计时）" },
          rationale: { type: "string", description: "可选：提议依据/与 Owner 讨论摘要" },
          sourceMessageId: { type: "string", description: "可选：关联的项目推进组消息 ID" },
          openQuestions: {
            type: "array",
            items: { type: "string" },
            description: "可选：尚未向 Owner 问清、需要补充确认的问题（未问清不确定时请先问再提议）",
          },
          callerBotId: { type: "string", description: "可选：发起提议的 BOT ID（宿主会自动校对防冒充）" },
        },
        required: ["projectKey", "title", "deliverable", "visibleOutcome", "acceptance", "requiredKinds"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const projectKey = String(args.projectKey ?? "").trim();
        const krId = typeof args.krId === "string" && args.krId.trim() ? args.krId.trim() : null;
        const streamIdArg = typeof args.streamId === "string" && args.streamId.trim() ? args.streamId.trim() : null;
        const existingDetail = deps.engine.getProjectDetail(projectKey);
        if (!existingDetail.ok) {
          return toLosslessJsonObject({ ok: false, error: existingDetail.code, message: existingDetail.message });
        }
        const existingKr = krId ? existingDetail.data.keyResults.find((k) => k.krId === krId) : undefined;
        const targetStreamId = streamIdArg ?? existingKr?.streamId ?? null;
        const gate = checkGovernancePermission({
          engine: deps.engine,
          projectKey,
          action: "manage_kr",
          targetStreamId,
          exec,
          claimedCallerBotId: args.callerBotId,
          toolName: "superfish_propose_key_result",
        });
        if (!gate.ok) return gate.response;
        if (krId && gate.callerRole !== "pm") {
          if (!existingKr || existingKr.streamId !== gate.callerStreamId) {
            return toLosslessJsonObject({
              ok: false,
              error: "ROLE_PERMISSION_DENIED",
              message: "工作线负责人仅可提议本工作线内的关键成果修订，禁止跨工作线或改动项目级 KR",
              callerRole: gate.callerRole,
              recordedBy: "tool:superfish_propose_key_result",
            });
          }
        }
        const res = deps.engine.proposeKeyResult({
          projectKey: gate.projectKey,
          krId,
          baseVersion: typeof args.baseVersion === "number" ? args.baseVersion : undefined,
          title: String(args.title ?? ""),
          deliverable: String(args.deliverable ?? ""),
          visibleOutcome: String(args.visibleOutcome ?? ""),
          acceptance: String(args.acceptance ?? ""),
          requiredKinds: args.requiredKinds,
          streamId: streamIdArg ?? (krId ? undefined : null),
          ownerBotId: typeof args.ownerBotId === "string" && args.ownerBotId.trim()
            ? args.ownerBotId.trim()
            : (krId ? undefined : null),
          dueAt: typeof args.dueAt === "string" ? args.dueAt : undefined,
          rationale: typeof args.rationale === "string" ? args.rationale : undefined,
          sourceMessageId: typeof args.sourceMessageId === "string" ? args.sourceMessageId : null,
          openQuestions: Array.isArray(args.openQuestions) ? args.openQuestions.map(String) : [],
          proposedByKind: "bot",
          proposedById: gate.actorId,
          actorKind: "bot",
          actorId: gate.actorId,
          attribution: {
            actorKind: "bot",
            actorId: gate.actorId,
            onBehalfOf: null,
            recordedBy: "tool:superfish_propose_key_result",
            delegationRef: gate.delegationRef,
          },
        });
        if (!res.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: res.code,
            message: res.message,
            recordedBy: "tool:superfish_propose_key_result",
          });
        }
        // Record-only announcement in the steering room for Owner review (never wakes bots).
        let announcedMessageId: string | null = null;
        if (gate.steeringRoomId) {
          const openQuestionsLine = res.data.openQuestions.length > 0
            ? `\n待 Owner 确认的问题：${res.data.openQuestions.join("；")}`
            : "";
          const postRes = deps.engine.postRoomMessage({
            roomId: gate.steeringRoomId,
            sessionUid: gate.sessionUid,
            botId: gate.hostSessionId ? gate.actorId : null,
            actor: gate.actorId,
            kind: "status",
            body:
              `【待 Owner 认可 · KR 草案】《${res.data.title}》（${res.data.kind}，草案号 ${res.data.proposalId}）\n`
              + `要交付：${res.data.deliverable}\n最终看到：${res.data.visibleOutcome}\n验收标准：${res.data.acceptance}\n`
              + `证据要求：${res.data.requiredKinds.map((k) => (k === "path" ? "成果文件路径(path)" : "http/https 链接(link)")).join(" + ")}`
              + `${openQuestionsLine}\n仅 Owner 可在项目中认可/编辑或退回；AI 不能自行生效。`,
            refs: [res.data.proposalId],
            mentions: ["none"],
            deliveryStatus: "recorded",
            deliveryDetail: { senderOrigin: "system" },
            dispatch: false,
          });
          if (postRes.ok) announcedMessageId = postRes.data.messageId;
        }
        if (deps.outbox && res.effects.length > 0) {
          void deps.outbox.flush(res.effects).catch(() => {});
        }
        return toLosslessJsonObject({
          ok: true,
          proposal: res.data,
          announcedMessageId,
          recordedBy: "tool:superfish_propose_key_result",
          delegationRef: gate.delegationRef,
        });
      },
    },

    {
      name: "superfish_submit_kr_delivery",
      description:
        "为已由 Owner 认可（active / pending_acceptance / rework）的关键成果提交一条交付证据（仅提交证据，不代表验收）。"
        + "权限：项目 PM 可提交本项目任意 KR；工作线负责人仅可提交本线 KR；KR 负责 BOT（owner_bot_id）须为项目活跃成员；Worker 默认不可；Owner 不走本工具（面板提交）。"
        + "kind=link 仅接受 http/https URL（≤2048，拒内嵌凭据/javascript/file/data/UNC，服务端不抓取）；kind=path 必须是本项目某会话自己的工作区或 Owner 额外配置的成果区目录内的真实非空文件（无需预先绑定成果区；防 symlink/junction 逃逸，≤100MiB 可配），系统记录 size+SHA-256，验收前会重验。"
        + "提交 actor 由宿主会话归属校对，冒充他人或人类会被拒绝并记 deny 审计。最终达成仅由 Owner 验收交付（accept）产生，AI 不能验收。",
      parameters: {
        type: "object",
        properties: {
          projectKey: { type: "string", description: "项目标识或项目 ID" },
          krId: { type: "string", description: "关键成果 KR ID" },
          kind: { type: "string", enum: ["link", "path"], description: "证据类型：link=http/https 链接；path=成果文件路径（默认可用本项目各会话自己的工作区，或已配置的成果区目录）" },
          target: { type: "string", description: "link：http/https URL；path：相对于某个可用根（会话工作区或成果区）的路径，或范围内的绝对路径（不能含 ..）" },
          note: { type: "string", description: "可选：交付说明 / 变更说明" },
          callerBotId: { type: "string", description: "可选：发起提交的 BOT ID（宿主会自动校对防冒充）" },
        },
        required: ["projectKey", "krId", "kind", "target"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const projectKey = String(args.projectKey ?? "").trim();
        const actor = resolveTrustedToolActor(deps.engine, exec, args.callerBotId, "superfish_submit_kr_delivery", {
          sensitive: true,
          defaultFallback: "pm_bot",
        });
        if (!actor.ok) {
          return toolErrorResponse("superfish_submit_kr_delivery", actor.error, actor.message);
        }
        const detailRes = deps.engine.getProjectDetail(projectKey);
        if (!detailRes.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: detailRes.code,
            message: detailRes.message,
            recordedBy: "tool:superfish_submit_kr_delivery",
          });
        }
        const detail = detailRes.data;
        const memberships = detail.memberships ?? [];
        const claimedStr = typeof args.callerBotId === "string" ? args.callerBotId.trim() : "";
        const callerSessRes = actor.hostSessionId ? deps.engine.getSessionByHostId("dsh", actor.hostSessionId) : null;
        const callerSessionProjectId = callerSessRes && callerSessRes.ok && callerSessRes.data ? callerSessRes.data.projectId : null;
        const caller = resolveCallerProjectRole({
          memberships,
          defaultBotId: detail.project.defaultBotId,
          targetProjectId: detail.project.projectId,
          callerSessionProjectId,
          actorId: actor.actorId,
          sessionUid: actor.sessionUid,
          hostSessionId: actor.hostSessionId,
          hasHostExec: exec !== undefined,
          claimedCallerBotId: claimedStr,
        });
        const callerIsActiveMember = memberships.some((m) => m.status === "active" && m.botId === actor.actorId);
        const res = deps.engine.submitKeyResultDelivery({
          projectKey: detail.project.key,
          krId: String(args.krId ?? "").trim(),
          kind: String(args.kind ?? ""),
          target: String(args.target ?? ""),
          note: typeof args.note === "string" ? args.note : undefined,
          actorId: actor.actorId,
          actorKind: "bot",
          attribution: {
            actorKind: "bot",
            actorId: actor.actorId,
            onBehalfOf: null,
            recordedBy: "tool:superfish_submit_kr_delivery",
            delegationRef: actor.delegationRef,
          },
          callerRole: caller.role,
          callerStreamId: caller.streamId,
          callerIsActiveMember,
        });
        if (res.ok && deps.outbox && res.effects.length > 0) {
          void deps.outbox.flush(res.effects).catch(() => {});
        }
        return toLosslessJsonObject(
          res.ok
            ? {
                ok: true,
                delivery: res.data.delivery,
                keyResult: res.data.keyResult,
                recordedBy: "tool:superfish_submit_kr_delivery",
                delegationRef: actor.delegationRef,
              }
            : {
                ok: false,
                error: res.code,
                message: res.message,
                recordedBy: "tool:superfish_submit_kr_delivery",
              },
        );
      },
    },

    {
      name: "superfish_respond_patrol_followup",
      description:
        "专属回应巡检催办项（仅被催办的本线 active 负责人；指派给 PM 的项仅项目 active PM 可回应；worker/跨线/无关 bot/冒充拒绝）。"
        + " outcome=goal_formed：须先通过 KR 人审流程提交/更新本线关键成果 KR 提案（proposed），或引用本线已认可 KR（active/rework/pending_acceptance 等）；"
        + "携带 goalRef（本线 KR 或 KR 提案 ID）且该成果/提案必须新于催办创建。此时催办项进入「已形成目标（待 Owner 认可）」。"
        + " outcome=no_goal：必须填写非空 explanation，说明当前为何不存在这方面目标；系统会在同一 thread 写入负责人回复并 @role:pm 通知 PM（PM 无会话/不可达时如实记录为未送达）。"
        + " 本工具不能创建/催办/关闭催办项；关闭仅由 Owner 在面板操作，回应不等于关闭。",
      parameters: {
        type: "object",
        properties: {
          followupId: { type: "string", description: "巡检催办项 ID（followupId）" },
          outcome: { type: "string", enum: ["goal_formed", "no_goal"], description: "goal_formed=已形成/更新本线 KR 目标（待 Owner 认可）；no_goal=说明当前无目标" },
          explanation: { type: "string", description: "outcome=no_goal 时必填：非空说明（为何当前没有这方面目标）" },
          goalRef: {
            type: "object",
            properties: {
              kind: { type: "string", enum: ["key_result"], description: "目标引用类型：key_result（本线 KR 或 KR 提案）" },
              id: { type: "string", description: "本线 KR ID 或 KR 提案 ID" },
              krId: { type: "string", description: "可选：KR ID 简写（同 id）" },
            },
          },
          krId: { type: "string", description: "可选：goalRef.id 的顶层简写（本线 KR 或 KR 提案 ID）" },
          callerBotId: { type: "string", description: "可选：发起回应的 BOT ID（宿主会话自动校对防冒充）" },
        },
        required: ["followupId", "outcome"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.callerBotId,
          "superfish_respond_patrol_followup",
          { sensitive: true },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_respond_patrol_followup", actor.error, actor.message);
        }
        const res = deps.engine.respondPatrolFollowup({
          followupId: String(args.followupId ?? ""),
          outcome: String(args.outcome ?? ""),
          explanation: args.explanation,
          goalRef: args.goalRef,
          krId: args.krId,
          actorId: actor.actorId,
          actorSessionUid: actor.sessionUid,
          hostSessionId: actor.hostSessionId,
          delegationRef: actor.delegationRef,
          recordedBy: "tool:superfish_respond_patrol_followup",
        });
        if (!res.ok) {
          return toolErrorResponse("superfish_respond_patrol_followup", res.code, res.message, {
            delegationRef: actor.delegationRef,
          });
        }
        if (res.effects.length > 0 && deps.outbox) {
          try {
            await deps.outbox.flush(res.effects);
          } catch {
            /* delivery state below is read from persisted message/row, never assumed */
          }
        }
        let followup = res.data.followup;
        if (
          followup.lastDeliveryStatus === "pending"
          && followup.messageId
          && followup.roomId
          && deps.steeringDispatcher
        ) {
          try {
            await deps.steeringDispatcher.dispatchSteeringMessage({
              roomId: followup.roomId,
              messageId: followup.messageId,
              projectId: followup.projectId,
            });
          } catch {
            /* keep pending + lastError */
          }
        }
        const freshRes = deps.engine.getPatrolFollowup(followup.followupId);
        if (freshRes.ok) followup = freshRes.data;
        const msgId = res.data.message?.messageId ?? null;
        const msgRes = msgId ? deps.engine.getRoomMessage(msgId) : null;
        const message = msgRes && msgRes.ok ? msgRes.data : res.data.message;
        return toLosslessJsonObject({
          ok: true,
          outcome: res.data.outcome,
          followup,
          status: followup.status,
          goalRef: followup.goalRef,
          explanation: followup.explanation,
          responseMessageId: followup.responseMessageId,
          lastDeliveryStatus: followup.lastDeliveryStatus,
          lastError: followup.lastError,
          message,
          recordedBy: "tool:superfish_respond_patrol_followup",
          delegationRef: actor.delegationRef,
        });
      },
    },

    {
      name: "superfish_read_steering",
      description:
        "读取指定 SuperFish 项目「项目推进组」的最新消息记录（可按 threadId 过滤讨论串，最多 50 条），获取上下文与 threadId 后再发言跟进。",
      parameters: {
        type: "object",
        properties: {
          projectKey: { type: "string", description: "项目标识或项目 ID" },
          threadId: { type: "string", description: "可选：仅查看该讨论串（threadId）内的消息" },
          limit: { type: "integer", description: "可选：最多返回条数（1-50，默认 20）" },
        },
        required: ["projectKey"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>) {
        const projectKey = String(args.projectKey ?? "").trim();
        const detailRes = deps.engine.getProjectDetail(projectKey);
        if (!detailRes.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: detailRes.code,
            message: detailRes.message,
          });
        }
        const room = detailRes.data.steeringRoom;
        if (!room) {
          return toLosslessJsonObject({
            ok: false,
            error: "STEERING_ROOM_NOT_FOUND",
            message: "该项目尚未初始化项目推进组房间",
          });
        }
        const rawLimit = typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20;
        const limit = Math.max(1, Math.min(50, rawLimit));
        const threadId = typeof args.threadId === "string" && args.threadId.trim() ? args.threadId.trim() : null;
        const msgRes = deps.engine.listRoomMessages(room.roomId, limit, { threadId });
        if (!msgRes.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: msgRes.code,
            message: msgRes.message,
          });
        }
        return toLosslessJsonObject({
          ok: true,
          projectId: detailRes.data.project.projectId,
          projectName: detailRes.data.project.name,
          roomId: room.roomId,
          threadId,
          messages: msgRes.data,
        });
      },
    },
  ];
}
