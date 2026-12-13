/**
 * DSH 0.3.0-alpha.1 `ctx.systemPrompt.context` integration for Project Role Context (`src/host/project-role-context.ts`).
 *
 * Verified DSH 0.3.0-alpha.1 host contract:
 *  - `name: "superfish:project-role"`, explicit numeric `order: 530` (follows `520` `superfish:bot-shared`,
 *    avoids `500` `dsh-hive` and never calls `getContextOrder()` with custom names).
 *  - `required: false`, `interpolate: false` (prevents `{{...}}` in steering messages or goal docs from crashing turns).
 *  - KV-Cache stability iron rule: ZERO dynamic timestamps (`nowIso()` / `Date.now()`) or random IDs in output;
 *    identical state produces byte-for-byte identical text; non-project sessions receive `""` (zero noise).
 */
import type { EngineForRuntime } from "../domain/engine.ts";
import type { ProjectMemberRole, ProjectMembershipView } from "../domain/project-governance.ts";
import { safeService, type CordisDisposerLike, type HostContextLike } from "./host-ctx.ts";
import type {
  DshSystemPromptServiceLike,
  SystemPromptAssembleContextLike,
} from "./shared-memory-context.ts";

export const PROJECT_ROLE_CONTEXT_NAME = "superfish:project-role";
export const PROJECT_ROLE_CONTEXT_ORDER = 530;

const MAX_GOAL_SUMMARY_CHARS = 400;
const MAX_MESSAGE_SNIPPET_CHARS = 140;
const MAX_RECENT_STEERING_MESSAGES = 5;

export interface ProjectRoleContextLoggerLike {
  warn?(...args: unknown[]): void;
}

export interface InstallProjectRoleContextOptions {
  readonly ctx: HostContextLike;
  readonly engine: Pick<
    EngineForRuntime,
    | "getSessionByHostId"
    | "findMembershipsBySessionUid"
    | "listProjectMemberships"
    | "getProjectDetail"
    | "listRoomMessages"
  >;
  readonly logger?: ProjectRoleContextLoggerLike | null;
}

function disposeCordisHandle(handle: CordisDisposerLike): void {
  if (typeof handle === "function") {
    handle();
  } else if (handle && typeof handle === "object" && typeof handle.dispose === "function") {
    handle.dispose();
  }
}

function extractHostSessionId(context: unknown): string | null {
  if (!context || typeof context !== "object") return null;
  const rec = context as SystemPromptAssembleContextLike;
  const candidates = [rec.session?.id, rec.agent?.id, rec.agent?.session?.id];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

function roleLabelZh(role: ProjectMemberRole): string {
  if (role === "pm") return "项目经理（PM）";
  if (role === "leader") return "工作线负责人（Leader）";
  return "一线执行成员（Worker）";
}

function roleResponsibilityAndTools(role: ProjectMemberRole): string {
  if (role === "pm") {
    return (
      "职权范围：统筹项目总目标与多条工作线进度，可创建工作线、调权重、建 KR、绑目录、任命工作线负责人、拉起负责人/执行会话、代答升级问题并起草项目总目标更新草案（总目标正式生效须人类所有者确认）。\n"
      + "常用治理工具：superfish_get_project_roster、superfish_assign_project_role、superfish_manage_project、superfish_spawn_project_session、superfish_propose_goal_change、superfish_read_steering、superfish_post_steering、superfish_patrol_project、superfish_answer_question、superfish_escalate_question。"
    );
  }
  if (role === "leader") {
    return (
      "职权范围：负责本工作线任务推进与交付把关，可在本工作线内维护 KR、绑定目录、拉起本线执行成员会话、现场代答本线执行成员提问；涉及总目标或跨工作线决策时请升级至 PM。\n"
      + "常用治理工具：superfish_get_project_roster、superfish_manage_project（仅本工作线）、superfish_spawn_project_session（仅本工作线 Worker）、superfish_read_steering、superfish_post_steering、superfish_answer_question、superfish_escalate_question。"
    );
  }
  return (
    "职权范围：专注本工作线一线执行与交付，默认不在顶层推进小组刷屏；遇阻塞提问由本线负责人或 PM 优先响应处理。\n"
    + "常用只读工具：superfish_get_project_roster、superfish_read_steering。"
  );
}

function compactText(raw: string, maxChars: number): string {
  const clean = raw.replace(/\r\n/g, "\n").replace(/\n+/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

function renderRoleContext(
  engine: InstallProjectRoleContextOptions["engine"],
  hostSessionId: string,
): string {
  const sessRes = engine.getSessionByHostId("dsh", hostSessionId);
  if (!sessRes || !sessRes.ok || !sessRes.data) {
    return "";
  }
  const sess = sessRes.data;

  // Prefer exact active membership bound to this session_uid
  let activeMembership: ProjectMembershipView | null = null;
  const bySessRes = engine.findMembershipsBySessionUid(sess.sessionUid);
  if (bySessRes && bySessRes.ok && bySessRes.data.length > 0) {
    activeMembership = bySessRes.data[0] ?? null;
  }

  // Fallback: if session belongs to a project, match active membership by botId + streamId
  if (!activeMembership && sess.projectId) {
    const projMemRes = engine.listProjectMemberships(sess.projectId);
    if (projMemRes && projMemRes.ok && projMemRes.data.length > 0) {
      activeMembership =
        projMemRes.data.find(
          (m) => m.status === "active" && m.botId === sess.botId && m.streamId === sess.streamId,
        )
        ?? projMemRes.data.find(
          (m) => m.status === "active" && m.botId === sess.botId && m.role === "pm",
        )
        ?? null;
    }
  }

  if (!activeMembership || activeMembership.status !== "active") {
    return "";
  }

  const detailRes = engine.getProjectDetail(activeMembership.projectId);
  if (!detailRes || !detailRes.ok || !detailRes.data) {
    return "";
  }
  const detail = detailRes.data;
  const rosterRes = engine.listProjectMemberships(detail.project.projectId);
  const roster = rosterRes.ok ? rosterRes.data : (detail.memberships ?? []);

  const lines: string[] = [
    "【SuperFish 项目岗位上下文】",
    `项目：${detail.project.name}（标识：${detail.project.key}）`,
    `你的岗位：${roleLabelZh(activeMembership.role)}${activeMembership.streamName ? `｜工作线：${activeMembership.streamName}` : ""}｜BOT：${activeMembership.botName}`,
    roleResponsibilityAndTools(activeMembership.role),
  ];

  if (roster.length > 0) {
    const rosterLines = roster.map((m) => {
      const streamPart = m.streamName ? `（${m.streamName}）` : "";
      return `- ${roleLabelZh(m.role)}：${m.botName}${streamPart}`;
    });
    lines.push("当前项目活跃岗位花名册：\n" + rosterLines.join("\n"));
  }

  if (detail.goalDoc && detail.goalDoc.content.trim().length > 0) {
    lines.push(
      `项目最新总目标（v${detail.goalDoc.version} · ${detail.goalDoc.title}）：${compactText(detail.goalDoc.content, MAX_GOAL_SUMMARY_CHARS)}`,
    );
  } else {
    lines.push("项目最新总目标：尚未设定。");
  }

  if (detail.steeringRoom) {
    const msgRes = engine.listRoomMessages(detail.steeringRoom.roomId, MAX_RECENT_STEERING_MESSAGES);
    if (msgRes.ok && msgRes.data.length > 0) {
      const msgLines = msgRes.data.map((m) => {
        const threadTag = m.threadId ? ` [thread:${m.threadId}]` : "";
        return `- [${m.kind}] ${m.actor}${threadTag}：${compactText(m.body, MAX_MESSAGE_SNIPPET_CHARS)}`;
      });
      lines.push("推进小组近期关键消息：\n" + msgLines.join("\n"));
    }
  }

  return lines.join("\n");
}

export function installProjectRoleContext(
  options: InstallProjectRoleContextOptions,
): () => void {
  const logger = options.logger ?? options.ctx.logger ?? null;
  const warn = (message: string): void => {
    try {
      logger?.warn?.(`[dsh-superfish] ${message}`);
    } catch {
      /* ignore */
    }
  };

  let disposed = false;
  let activeCleanup: (() => void) | null = null;
  let injectHandle: CordisDisposerLike = undefined;

  const runCleanup = (): void => {
    if (!activeCleanup) return;
    const fn = activeCleanup;
    activeCleanup = null;
    try {
      fn();
    } catch {
      /* ignore */
    }
  };

  const mount = (targetCtx: HostContextLike): (() => void) => {
    const systemPrompt = safeService<DshSystemPromptServiceLike>(targetCtx, "systemPrompt");
    if (!systemPrompt || typeof systemPrompt.context !== "function") {
      return () => {};
    }

    const off = systemPrompt.context({
      name: PROJECT_ROLE_CONTEXT_NAME,
      order: PROJECT_ROLE_CONTEXT_ORDER,
      required: false,
      interpolate: false,
      text(context?: SystemPromptAssembleContextLike): string {
        try {
          const hostSessionId = extractHostSessionId(context);
          if (!hostSessionId) return "";
          return renderRoleContext(options.engine, hostSessionId);
        } catch (err) {
          warn(
            `project-role context threw unexpected error: ${err instanceof Error ? err.message : String(err)}`,
          );
          return "";
        }
      },
    });

    return () => {
      disposeCordisHandle(off as CordisDisposerLike);
    };
  };

  if (typeof options.ctx.inject === "function") {
    injectHandle = options.ctx.inject(["systemPrompt"], (subCtx: HostContextLike) => {
      if (disposed) return;
      runCleanup();
      activeCleanup = mount(subCtx);
      if (typeof subCtx.effect === "function") {
        subCtx.effect(() => () => {
          runCleanup();
        });
      }
      return () => {
        runCleanup();
      };
    });
  } else if (safeService(options.ctx, "systemPrompt") !== null) {
    activeCleanup = mount(options.ctx);
  }

  return () => {
    disposed = true;
    runCleanup();
    if (injectHandle) {
      const h = injectHandle;
      injectHandle = undefined;
      try {
        disposeCordisHandle(h);
      } catch {
        /* ignore */
      }
    }
  };
}
