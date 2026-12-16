/**
 * DSH 0.3.0-alpha.1 General Root-Session Orchestration Native Tools (`src/host/session-tools.ts`).
 *
 * Replaces `dsh-hive` `de_session` with 4 clean, lineage-backed native tools built directly on
 * DSH `ctx.sessionController` + `sf_sessions` (zero JSON state files):
 *  1. `superfish_session_spawn`  — launch an independent DSH root session with hard preset whitelist
 *                                  validation, mandatory `parent_session_uid` lineage persistence,
 *                                  and strict subagent recursion blocking.
 *  2. `superfish_session_wake`   — wake an existing idle/offline root session via `promptSession`
 *                                  (archived pre-check, mandatory AbortSignal, no self-wake/subagent).
 *  3. `superfish_session_list`   — list/search SuperFish-managed sessions with live archived flags.
 *  4. `superfish_session_status` — inspect one session (by sessionUid or hostSessionId) and
 *                                  optionally rename it via `sessionController.rename`.
 *
 * Strictly obeys:
 *  - DSH 0.3.0-alpha.1 `assertSupportedJsonSchema` keyword whitelist.
 *  - `EngineForTools` narrow port (zero `approve`/`reject` methods).
 *  - Root-only guard on `spawn` & `wake` (`ROOT_SESSION_REQUIRED` + audit on subagent calls).
 */
import {
  isSubagentExecContext,
  readArchivedSessionSet,
} from "../app/host-session-identity.ts";
import type {
  DshWorkspaceRegistryFullLike,
  SteeringDispatcher,
} from "../app/steering-dispatcher.ts";
import { truncateUtf8Bytes } from "../app/steering-dispatcher.ts";
import type { EngineForTools } from "../domain/engine.ts";
import type { SessionView } from "../domain/projects.ts";
import { normalizeSessionTitle } from "../domain/role-provisioning.ts";
import { checkGovernancePermission } from "./governance-tools.ts";
import {
  DEFAULT_TOOL_OUTPUT,
  resolveTrustedToolActor,
  toLosslessJsonObject,
  toolErrorResponse,
  type DshToolDefinitionLike,
  type DshToolExecContextLike,
} from "./tool-primitives.ts";

export interface SessionToolsDeps {
  readonly engine: EngineForTools;
  readonly steeringDispatcher?: SteeringDispatcher;
  readonly getWorkspaceRegistry?: () => DshWorkspaceRegistryFullLike | null;
}

const VALID_SESSION_STATUSES: ReadonlySet<string> = new Set([
  "opening",
  "active",
  "idle",
  "closed",
  "lost",
]);

function extractExecCwd(exec: DshToolExecContextLike | undefined): string | null {
  const candidates = [
    exec?.agent?.cwd,
    exec?.agent?.session?.cwd,
    exec?.agent?.session?.header?.cwd,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) return c.trim();
  }
  return null;
}

function readArchivedSet(deps: SessionToolsDeps): ReadonlySet<string> {
  if (deps.steeringDispatcher) {
    return deps.steeringDispatcher.getArchivedSessionIds();
  }
  return readArchivedSessionSet(deps.getWorkspaceRegistry?.());
}

function formatSessionSummary(s: SessionView, archivedSet: ReadonlySet<string>): Record<string, unknown> {
  return {
    sessionUid: s.sessionUid,
    hostSessionId: s.sessionId,
    host: s.host,
    parentSessionUid: s.parentSessionUid,
    botId: s.botId,
    botName: s.botName,
    projectId: s.projectId,
    projectKey: s.projectKey,
    streamId: s.streamId,
    title: s.title,
    cwd: s.cwd,
    status: s.status,
    archived: archivedSet.has(s.sessionId),
    openedAt: s.openedAt,
    lastSeenAt: s.lastSeenAt,
    closedAt: s.closedAt,
  };
}

function lookupSessionByAnyId(engine: EngineForTools, rawId: string): SessionView | null {
  const clean = rawId.trim();
  if (!clean) return null;
  const byHost = engine.getSessionByHostId("dsh", clean);
  if (byHost.ok && byHost.data) return byHost.data;
  const bySubagent = engine.getSessionByHostId("subagent", clean);
  if (bySubagent.ok && bySubagent.data) return bySubagent.data;
  const byUid = engine.getSessionByUid(clean);
  if (byUid.ok && byUid.data) return byUid.data;
  const listed = engine.listSessions();
  if (listed.ok && Array.isArray(listed.data)) {
    const matched = listed.data.find((s) => s.sessionUid === clean || s.sessionId === clean);
    if (matched) return matched;
  }
  return null;
}

export function buildSessionToolDefinitions(
  deps: SessionToolsDeps,
): readonly DshToolDefinitionLike[] {
  const defaultOutput = DEFAULT_TOOL_OUTPUT;

  return [
    {
      name: "superfish_session_spawn",
      description:
        "拉起一个新的 DSH 原生独立根会话执行长任务（替代 de_session spawn）：严格校验 agentPreset 白名单、强制写入 sf_sessions 父子血缘（parent_session_uid），仅根会话可调用，禁止子代理递归拉起。独立会话（不带 projectKey）只需 prompt；一旦带 projectKey 就必须同时提供 botId（Bot）+ sessionTitle（或 title，会话名）+ role（角色），leader 还需 streamId，缺一不写库、不建会话，并走统一角色 provisioning 绑定花名册。",
      parameters: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description: "投递给新根会话的完整首条任务指令",
          },
          title: {
            type: "string",
            description: "独立会话可选：会话标题；带 projectKey 时作为 sessionTitle 的别名必填（≤80 UTF-8 字节、无换行）",
          },
          sessionTitle: {
            type: "string",
            description: "带 projectKey 时必填：会话名（≤80 UTF-8 字节、无换行/控制字符）",
          },
          role: {
            type: "string",
            enum: ["pm", "leader", "worker"],
            description: "带 projectKey 时必填：项目岗位角色（pm | leader | worker）",
          },
          streamId: {
            type: "string",
            description: "带 projectKey 且 role=leader 时必填：工作线 ID",
          },
          cwd: {
            type: "string",
            description:
              "可选：工作目录绝对路径（单项目内省略以继承当前会话工作目录；跨工作区须传已存在的目录路径，不会静默新建）",
          },
          agentPreset: {
            type: "string",
            description: "可选：Agent 预设 ID（缺省 standard；须匹配白名单并在宿主或 .agent-presets 中存在）",
          },
          projectKey: {
            type: "string",
            description: "可选：关联 SuperFish 项目标识或项目 ID",
          },
          botId: {
            type: "string",
            description: "可选：新会话归属的 BOT ID",
          },
        },
        required: ["prompt"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          undefined,
          "superfish_session_spawn",
          { sensitive: true, defaultFallback: "root_session" },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_session_spawn", actor.error, actor.message);
        }

        // Hard subagent recursion guard (Plan §3.2)
        if (isSubagentExecContext(exec)) {
          deps.engine.recordToolSpoofAudit({
            toolName: "superfish_session_spawn",
            hostSessionId: actor.hostSessionId,
            actualBotId: actor.actorId,
            delegationRef: actor.delegationRef,
            reason: "检测到子代理（origin=subagent）尝试调用 superfish_session_spawn，已按根会话权限边界拒绝",
          });
          return toLosslessJsonObject({
            ok: false,
            error: "ROOT_SESSION_REQUIRED",
            message: "仅根会话允许拉起独立根会话，禁止子代理递归 spawn",
            recordedBy: "tool:superfish_session_spawn",
          });
        }

        const callerSess = actor.hostSessionId
          ? deps.engine.getSessionByHostId("dsh", actor.hostSessionId)
          : null;
        const callerSessionView = callerSess?.ok ? callerSess.data : null;

        if (callerSessionView && callerSessionView.parentSessionUid !== null) {
          deps.engine.recordToolSpoofAudit({
            toolName: "superfish_session_spawn",
            hostSessionId: actor.hostSessionId,
            actualBotId: actor.actorId,
            delegationRef: actor.delegationRef,
            reason: `会话 ${callerSessionView.sessionUid} 已有 parent_session_uid=${callerSessionView.parentSessionUid}，禁止嵌套递归拉起独立根会话`,
          });
          return toLosslessJsonObject({
            ok: false,
            error: "ROOT_SESSION_REQUIRED",
            message: "仅根会话允许拉起独立根会话，禁止子代理递归 spawn",
            recordedBy: "tool:superfish_session_spawn",
          });
        }

        const prompt = String(args.prompt ?? "").trim();
        if (!prompt) {
          return toLosslessJsonObject({
            ok: false,
            error: "EMPTY_PROMPT",
            message: "启动新会话的 prompt 指令不能为空",
            recordedBy: "tool:superfish_session_spawn",
          });
        }

        if (!deps.steeringDispatcher) {
          return toLosslessJsonObject({
            ok: false,
            error: "DISPATCHER_UNAVAILABLE",
            message: "宿主会话编排器（SteeringDispatcher）未挂载，无法拉起独立根会话",
            recordedBy: "tool:superfish_session_spawn",
          });
        }

        // v3.1 — project-bound spawn is a role provisioning entry: Bot + session title + role are mandatory.
        const projectKeyArg =
          typeof args.projectKey === "string" && args.projectKey.trim().length > 0 ? args.projectKey.trim() : "";
        if (projectKeyArg) {
          const roleRaw = String(args.role ?? "").trim();
          if (!roleRaw) {
            return toLosslessJsonObject({
              ok: false,
              error: "ROLE_REQUIRED",
              message: "带 projectKey 拉起会话必须同时提供 Bot + 会话名 + 角色（role 必填：pm / leader / worker）",
              recordedBy: "tool:superfish_session_spawn",
            });
          }
          if (roleRaw !== "pm" && roleRaw !== "leader" && roleRaw !== "worker") {
            return toLosslessJsonObject({
              ok: false,
              error: "INVALID_ROLE",
              message: `不支持的项目岗位角色：${roleRaw}`,
              recordedBy: "tool:superfish_session_spawn",
            });
          }
          const targetBotId =
            typeof args.botId === "string" && args.botId.trim().length > 0 ? args.botId.trim() : "";
          if (!targetBotId) {
            return toLosslessJsonObject({
              ok: false,
              error: "BOT_REQUIRED",
              message: "带 projectKey 拉起会话必须同时提供 Bot + 会话名 + 角色（botId 必填）",
              recordedBy: "tool:superfish_session_spawn",
            });
          }
          const rawSessionTitle =
            typeof args.sessionTitle === "string"
              ? args.sessionTitle
              : typeof args.title === "string"
                ? args.title
                : "";
          const titleCheck = normalizeSessionTitle(rawSessionTitle);
          if (!titleCheck.ok) {
            return toLosslessJsonObject({
              ok: false,
              error: titleCheck.code,
              message: titleCheck.message,
              recordedBy: "tool:superfish_session_spawn",
            });
          }
          const streamIdArg =
            typeof args.streamId === "string" && args.streamId.trim().length > 0 ? args.streamId.trim() : null;
          const role = roleRaw as "pm" | "leader" | "worker";
          const requiredAction = role === "worker" ? "spawn_worker" : role === "leader" ? "spawn_leader" : "assign_leader";
          const gate = checkGovernancePermission({
            engine: deps.engine,
            projectKey: projectKeyArg,
            action: requiredAction,
            targetStreamId: streamIdArg,
            exec,
            claimedCallerBotId: args.callerBotId,
            toolName: "superfish_session_spawn",
          });
          if (!gate.ok) return gate.response;
          const provisioned = await deps.steeringDispatcher.provisionProjectRole({
            projectKey: gate.projectKey,
            botId: targetBotId,
            role,
            streamId: streamIdArg,
            sessionTitle: titleCheck.title,
            cwd: extractExecCwd(exec) ?? undefined,
            initialPrompt: prompt,
            actorId: gate.actorId,
            actorKind: "bot",
            attribution: {
              actorKind: "bot",
              actorId: gate.actorId,
              onBehalfOf: null,
              recordedBy: "tool:superfish_session_spawn",
              delegationRef: gate.delegationRef,
            },
          });
          return toLosslessJsonObject(
            provisioned.ok
              ? {
                  ...provisioned,
                  membershipId: provisioned.membership.membershipId,
                  recordedBy: "tool:superfish_session_spawn",
                  delegationRef: gate.delegationRef,
                }
              : {
                  ok: false,
                  error: provisioned.code,
                  message: provisioned.message,
                  recordedBy: "tool:superfish_session_spawn",
                },
          );
        }

        const parentCwd = callerSessionView?.cwd ?? extractExecCwd(exec);
        const explicitCwd =
          typeof args.cwd === "string" && args.cwd.trim().length > 0 ? args.cwd.trim() : null;
        const targetBotId =
          typeof args.botId === "string" && args.botId.trim().length > 0
            ? args.botId.trim()
            : undefined;

        const spawned = await deps.steeringDispatcher.spawnGeneralSession({
          parentSessionUid: callerSessionView?.sessionUid ?? actor.sessionUid,
          parentHostSessionId: actor.hostSessionId,
          parentCwd,
          parentBotId: callerSessionView?.botId ?? null,
          botId: targetBotId,
          projectKey:
            typeof args.projectKey === "string" && args.projectKey.trim().length > 0
              ? args.projectKey.trim()
              : undefined,
          title:
            typeof args.title === "string"
              ? args.title
              : typeof args.sessionTitle === "string"
                ? args.sessionTitle
                : undefined,
          cwd: explicitCwd,
          agentPreset:
            typeof args.agentPreset === "string" && args.agentPreset.trim().length > 0
              ? args.agentPreset.trim()
              : "standard",
          initialPrompt: prompt,
        });

        return toLosslessJsonObject(
          spawned.ok
            ? {
                ...spawned,
                recordedBy: "tool:superfish_session_spawn",
                delegationRef: actor.delegationRef,
              }
            : {
                ok: false,
                error: spawned.code,
                message: spawned.message,
                ...(spawned.availablePresets ? { availablePresets: spawned.availablePresets } : {}),
                recordedBy: "tool:superfish_session_spawn",
              },
        );
      },
    },

    {
      name: "superfish_session_wake",
      description:
        "唤醒已有闲置/离线独立根会话并投递指令（替代 de_session wake）：自动校验归档拦截、防自唤醒与子代理调用。",
      parameters: {
        type: "object",
        properties: {
          sessionId: {
            type: "string",
            description: "目标会话 ID（支持 DSH 宿主 sessionId 或 SuperFish sessionUid）",
          },
          prompt: {
            type: "string",
            description: "投递给目标会话的指令正文",
          },
          mode: {
            type: "string",
            enum: ["queue", "steer"],
            description: "可选：投递模式 queue（排队，默认）| steer（引导插入）",
          },
        },
        required: ["sessionId", "prompt"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          undefined,
          "superfish_session_wake",
          { sensitive: true, defaultFallback: "root_session" },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_session_wake", actor.error, actor.message);
        }

        if (isSubagentExecContext(exec)) {
          deps.engine.recordToolSpoofAudit({
            toolName: "superfish_session_wake",
            hostSessionId: actor.hostSessionId,
            actualBotId: actor.actorId,
            delegationRef: actor.delegationRef,
            reason: "检测到子代理（origin=subagent）尝试调用 superfish_session_wake，已按根会话权限边界拒绝",
          });
          return toLosslessJsonObject({
            ok: false,
            error: "ROOT_SESSION_REQUIRED",
            message: "仅根会话允许唤醒其他独立根会话，禁止子代理跨会话投递",
            recordedBy: "tool:superfish_session_wake",
          });
        }

        const rawTargetId = String(args.sessionId ?? "").trim();
        const prompt = String(args.prompt ?? "").trim();
        if (!rawTargetId) {
          return toLosslessJsonObject({
            ok: false,
            error: "INVALID_SESSION_ID",
            message: "目标 sessionId 不能为空",
            recordedBy: "tool:superfish_session_wake",
          });
        }
        if (!prompt) {
          return toLosslessJsonObject({
            ok: false,
            error: "EMPTY_PROMPT",
            message: "唤醒指令 prompt 不能为空",
            recordedBy: "tool:superfish_session_wake",
          });
        }

        if (!deps.steeringDispatcher) {
          return toLosslessJsonObject({
            ok: false,
            error: "DISPATCHER_UNAVAILABLE",
            message: "宿主会话编排器（SteeringDispatcher）未挂载，无法唤醒会话",
            recordedBy: "tool:superfish_session_wake",
          });
        }

        const targetSess = lookupSessionByAnyId(deps.engine, rawTargetId);
        const targetHostSessionId = targetSess ? targetSess.sessionId : rawTargetId;
        const shadowSubRes =
          targetSess && targetSess.host !== "subagent"
            ? deps.engine.getSessionByHostId("subagent", targetHostSessionId)
            : null;
        if (
          (targetSess && targetSess.host === "subagent")
          || (shadowSubRes?.ok && Boolean(shadowSubRes.data))
        ) {
          deps.engine.recordToolSpoofAudit({
            toolName: "superfish_session_wake",
            hostSessionId: actor.hostSessionId,
            actualBotId: actor.actorId,
            delegationRef: actor.delegationRef,
            reason: `检测到目标会话（sf_sessions host=subagent, target=${targetHostSessionId}）属于子代理，拒绝唤醒投递`,
          });
          return toLosslessJsonObject({
            ok: false,
            error: "SUBAGENT_TARGET_DENIED",
            message: "禁止通过 superfish_session_wake 向子代理会话投递消息",
            recordedBy: "tool:superfish_session_wake",
          });
        }

        const originInfo = await deps.steeringDispatcher.inspectTargetSessionOrigin(targetHostSessionId);
        if (originInfo.isSubagent) {
          deps.engine.recordToolSpoofAudit({
            toolName: "superfish_session_wake",
            hostSessionId: actor.hostSessionId,
            actualBotId: actor.actorId,
            delegationRef: actor.delegationRef,
            reason: `宿主实时探针判定目标会话为子代理（source=${originInfo.source}, origin=${originInfo.origin ?? "subagent"}, target=${targetHostSessionId}），拒绝唤醒投递`,
          });
          return toLosslessJsonObject({
            ok: false,
            error: "SUBAGENT_TARGET_DENIED",
            message: "禁止通过 superfish_session_wake 向子代理会话投递消息",
            recordedBy: "tool:superfish_session_wake",
          });
        }

        if (
          (actor.hostSessionId && targetHostSessionId === actor.hostSessionId)
          || (actor.sessionUid && targetSess && targetSess.sessionUid === actor.sessionUid)
        ) {
          return toLosslessJsonObject({
            ok: false,
            error: "SELF_WAKE_DENIED",
            message: "禁止自唤醒当前会话，请直接在本回合继续执行",
            recordedBy: "tool:superfish_session_wake",
          });
        }

        const mode = args.mode === "steer" ? "steer" : "queue";
        const delivered = await deps.steeringDispatcher.promptSession({
          hostSessionId: targetHostSessionId,
          text: prompt,
          mode,
        });

        return toLosslessJsonObject(
          delivered.ok
            ? {
                ok: true,
                status: delivered.status,
                requestId: delivered.requestId,
                hostSessionId: delivered.hostSessionId,
                sessionUid: targetSess?.sessionUid ?? null,
                mode,
                recordedBy: "tool:superfish_session_wake",
                delegationRef: actor.delegationRef,
              }
            : {
                ok: false,
                error: delivered.code,
                status: delivered.status,
                message: delivered.reason,
                hostSessionId: delivered.hostSessionId,
                recordedBy: "tool:superfish_session_wake",
              },
        );
      },
    },

    {
      name: "superfish_session_list",
      description:
        "列出或按关键字检索 SuperFish 纳管的会话台账（替代 de_session list / find），附带血缘 parentSessionUid、实时归档态、归属 BOT、标题、cwd 与最后活动时间。",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "可选：按标题 / 会话 ID / BOT 名称 / cwd 大小写不敏感子串过滤",
          },
          projectKey: {
            type: "string",
            description: "可选：仅查看指定项目标识或项目 ID 下的会话",
          },
          status: {
            type: "string",
            enum: ["opening", "active", "idle", "closed", "lost"],
            description: "可选：按会话状态过滤",
          },
          limit: {
            type: "integer",
            description: "可选：最多返回条数（1-100，默认 30）",
          },
        },
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>) {
        let projectId: string | null | undefined;
        const projectKey = typeof args.projectKey === "string" ? args.projectKey.trim() : "";
        if (projectKey) {
          const detailRes = deps.engine.getProjectDetail(projectKey);
          if (!detailRes.ok) {
            return toLosslessJsonObject({
              ok: false,
              error: detailRes.code,
              message: detailRes.message,
            });
          }
          projectId = detailRes.data.project.projectId;
        }

        const listRes = deps.engine.listSessions(projectId ? { projectId } : undefined);
        if (!listRes.ok) {
          return toLosslessJsonObject({
            ok: false,
            error: listRes.code,
            message: listRes.message,
          });
        }

        const statusFilter =
          typeof args.status === "string" && VALID_SESSION_STATUSES.has(args.status.trim())
            ? args.status.trim()
            : null;
        const query =
          typeof args.query === "string" && args.query.trim().length > 0
            ? args.query.trim().toLowerCase()
            : null;
        const rawLimit =
          typeof args.limit === "number" && Number.isFinite(args.limit) ? Math.floor(args.limit) : 30;
        const limit = Math.max(1, Math.min(100, rawLimit));

        const archivedSet = readArchivedSet(deps);
        const filtered = listRes.data.filter((s) => {
          if (statusFilter && s.status !== statusFilter) return false;
          if (query) {
            const haystack = [
              s.title ?? "",
              s.sessionId,
              s.sessionUid,
              s.botName,
              s.botId,
              s.cwd ?? "",
              s.projectKey ?? "",
            ]
              .join("\n")
              .toLowerCase();
            if (!haystack.includes(query)) return false;
          }
          return true;
        });

        const sessions = filtered.slice(0, limit).map((s) => formatSessionSummary(s, archivedSet));
        return toLosslessJsonObject({
          ok: true,
          total: filtered.length,
          returned: sessions.length,
          sessions,
        });
      },
    },

    {
      name: "superfish_session_status",
      description:
        "查询单个 SuperFish 纳管会话的精确状态与血缘信息（支持 sessionUid 或 hostSessionId），并可选通过 newTitle 调用宿主改名并同步落库。",
      parameters: {
        type: "object",
        properties: {
          sessionId: {
            type: "string",
            description: "目标会话 ID（支持 DSH 宿主 sessionId 或 SuperFish sessionUid）",
          },
          newTitle: {
            type: "string",
            description: "可选：为该会话设置新标题（自动按 UTF-8 <= 80 字节截断并同步宿主与 sf_sessions）",
          },
        },
        required: ["sessionId"],
      },
      output: defaultOutput,
      async execute(args: Record<string, unknown>) {
        const rawId = String(args.sessionId ?? "").trim();
        if (!rawId) {
          return toLosslessJsonObject({
            ok: false,
            error: "INVALID_SESSION_ID",
            message: "sessionId 不能为空",
          });
        }

        let sess = lookupSessionByAnyId(deps.engine, rawId);
        if (!sess) {
          return toLosslessJsonObject({
            ok: false,
            error: "SESSION_NOT_FOUND",
            message: `未找到会话：${rawId}`,
          });
        }

        let renamed = false;
        let hostRenamed = false;
        const rawNewTitle = typeof args.newTitle === "string" ? args.newTitle.trim() : "";
        if (rawNewTitle) {
          if (deps.steeringDispatcher) {
            const renameRes = await deps.steeringDispatcher.renameSession(sess.sessionId, rawNewTitle);
            if (!renameRes.ok) {
              return toLosslessJsonObject({
                ok: false,
                error: renameRes.code,
                message: renameRes.message,
              });
            }
            renamed = true;
            hostRenamed = renameRes.hostRenamed;
          } else {
            const safeTitle = truncateUtf8Bytes(rawNewTitle);
            const upRes = deps.engine.upsertSession({
              host: "dsh",
              sessionId: sess.sessionId,
              title: safeTitle,
              skipAutoMatch: true,
            });
            if (!upRes.ok) {
              return toLosslessJsonObject({
                ok: false,
                error: upRes.code,
                message: upRes.message,
              });
            }
            renamed = true;
          }
          sess = lookupSessionByAnyId(deps.engine, sess.sessionUid) ?? sess;
        }

        const archivedSet = readArchivedSet(deps);
        return toLosslessJsonObject({
          ok: true,
          session: formatSessionSummary(sess, archivedSet),
          archived: archivedSet.has(sess.sessionId),
          ...(renamed ? { renamed: true, hostRenamed } : {}),
        });
      },
    },
  ];
}
