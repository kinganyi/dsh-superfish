/**
 * 项目「对话直达」窄端口注入式桥接服务（`src/app/projects/project-conversation-service.ts`）。
 *
 * 目标：把「找到/复用真实会话 → 投递一句话 → 确认对方真的开跑」做成可独立测试、可一行适配到
 * `SteeringDispatcher` 的纯服务。本文件不 import 宿主类、不碰数据库、不新建任何表/路由，只依赖
 * 构造函数注入的 `ProjectConversationPorts`。
 *
 * 明确不依赖的三条假路径（审计 B 实证）：样板 `quick-create`、`/v3/orchestration/sessions/open`、
 * `sf_session_ledger` 账本孤岛——它们不创建真实原生会话或只写账本，严禁接到本服务上。
 *
 * ── 未来宿主接线适配点（仅注释说明，不在本单接线） ──────────────────────────────
 *  · listBoundSessions：查花名册 `sf_project_memberships.session_uid` + 主链路正式会话表 `sf_sessions`
 *    （`session_uid` 主键、`session_id` 原生 ID、`host`、`status`），或复用 `M1GovernanceStore.
 *    listProjectMemberships(projectKey)` 返回的 `sessionUid` / `hostSessionId` / `sessionStatus`；
 *    每条必须带 `host`，只有 `host === 'dsh'` 的行是真实原生会话（样板 2 会写 `host='superfish-managed'`
 *    的假行，本服务严格过滤）。
 *  · provision：对接 `SteeringDispatcher.provisionProjectRole` / `spawnRoleSession`（先校验 Bot +
 *    显式会话名 + 角色；传了已有 `sessionUid` 走 bind 不新建，未传才 spawn）。本端口的 `agentPreset`
 *    对应宿主参数 `presetId`（preset 字段名映射为宿主 `agentPreset`/`presetId`）；返回值必须是
 *    原生会话 ID `hostSessionId`（`sf_sessions.session_id`，形如 `session-...`）与内部 `sessionUid`。
 *  · prompt：对接 `SteeringDispatcher.promptSession({ hostSessionId, text, mode: 'queue' })`
 *    ——注意 `promptSession` 要求的是原生会话 ID（`hostSessionId`），不是内部 `sessionUid`；
 *    宿主返回 `ok:true, status:'queued'` 只代表收件箱已接收（`accepted:true`），不等于已开跑。
 *  · isDeliveryStarted：宿主接线时查询已有投递认领状态表 `sf_delivery_claims`
 *    （`host_request_id = requestId`）是否已进入 `running`（`markDeliveryConsumed` 写入）或消费观测
 *    `runStage === 'consumed'` 记录（`SteeringDispatcher.pendingOutcomes` / 会话事件 `user/message`
 *    的 `data.source.rpcId` 匹配已发出的 requestId），证明对方已开始处理；只有该观测为 true 才算开跑。
 */

export interface ProjectBoundSessionRow {
  /** 宿主原生会话 ID（`sf_sessions.session_id`）；可能缺失/为空。 */
  readonly hostSessionId?: string | null;
  /** 内部会话主键（`sf_sessions.session_uid`）。 */
  readonly sessionUid: string;
  readonly botId?: string | null;
  /** 会话所属宿主；只有 `'dsh'` 才是真实原生会话。 */
  readonly host: string;
  readonly status?: string | null;
}

export interface ProjectConversationListInput {
  readonly projectKey: string;
  readonly botId?: string;
}

export interface ProjectConversationProvisionInput {
  readonly projectKey: string;
  readonly role: string;
  readonly botId?: string;
  readonly hostSessionUid?: string;
  readonly cwd?: string;
  readonly agentPreset?: string;
}

export interface ProjectConversationProvisionResult {
  readonly hostSessionId: string;
  readonly sessionUid: string;
}

export interface ProjectConversationPromptInput {
  readonly hostSessionId: string;
  readonly text: string;
}

export interface ProjectConversationPromptResult {
  readonly requestId?: string | null;
  readonly accepted: boolean;
}

export interface ProjectConversationDeliveryObservation {
  readonly requestId?: string | null;
  readonly hostSessionId: string;
}

/**
 * 窄端口接口：宿主在接线层实现这四个方法（见文件头映射），本服务只编排、不直接依赖宿主实现。
 */
export interface ProjectConversationPorts {
  /**
   * 列出该项目（可按 botId 收窄）已绑定的会话。宿主接线：查花名册 `session_uid`/`hostSessionId`
   * 或主链路正式会话表 `sf_sessions`，返回带 `host` 标识以便本服务过滤 `host !== 'dsh'` 的假行。
   */
  listBoundSessions(input: ProjectConversationListInput): Promise<ProjectBoundSessionRow[]>;
  /**
   * 拉起/绑定原生会话。宿主接线对接 `SteeringDispatcher.provisionProjectRole` / `spawnRoleSession`；
   * preset 字段映射为宿主 `agentPreset`；返回值必须是原生会话 ID `hostSessionId`。
   */
  provision(input: ProjectConversationProvisionInput): Promise<ProjectConversationProvisionResult>;
  /**
   * 投递一句话。宿主接线对接 `SteeringDispatcher.promptSession`；必须传原生 `hostSessionId`。
   * `accepted: true` 只代表宿主收件箱已接收（queued），不代表对方已开跑。
   */
  prompt(input: ProjectConversationPromptInput): Promise<ProjectConversationPromptResult>;
  /**
   * 对方是否已开始处理这条消息。宿主接线：查 `sf_delivery_claims` 是否进入 `running`（或已推进到
   * `delivered`），或消费观测 `runStage === 'consumed'` 记录（`user/message` 已消费）。
   */
  isDeliveryStarted(input: ProjectConversationDeliveryObservation): Promise<boolean>;
}

export interface ConversationSummary {
  /** 宿主原生会话 ID（`sf_sessions.session_id`），可直接交给前端 `uiWorkspace.openSession`。 */
  readonly hostSessionId: string;
  /** 内部会话主键 `session_uid`；与 `hostSessionId` 严格区分，绝不互相冒充。 */
  readonly sessionUid: string;
  readonly botId: string | null;
  readonly host: "dsh";
  readonly status: string | null;
}

export interface FindConversationResult {
  readonly found: boolean;
  readonly conversation: ConversationSummary | null;
  readonly ignored: {
    /** `host !== 'dsh'` 被过滤掉的假会话行数量（如 `superfish-managed`）。 */
    readonly nonDsh: number;
    /** host 为 dsh 但缺原生 `hostSessionId` 或内部 `sessionUid` 的行数量。 */
    readonly missingNativeId: number;
    /** host 为 dsh 且有原生 ID，但状态为 closed/lost 等不可复用状态的行数量。 */
    readonly unusableStatus: number;
  };
}

export interface EnsureConversationInput {
  readonly projectKey: string;
  readonly botId?: string;
  readonly role?: string;
  readonly cwd?: string;
  readonly agentPreset?: string;
}

export interface EnsureConversationResult {
  readonly hostSessionId: string;
  readonly sessionUid: string;
  readonly reused: boolean;
}

export interface PromptAndConfirmRunningInput {
  readonly hostSessionId: string;
  readonly text: string;
  /** 总超时（毫秒），默认 15000。 */
  readonly timeoutMs?: number;
  /** 轮询间隔（毫秒），默认 200。 */
  readonly pollIntervalMs?: number;
}

export type PromptAndConfirmRunningStatus = "running" | "queued_unconfirmed" | "failed";

export interface PromptAndConfirmRunningResult {
  readonly confirmed: boolean;
  readonly status: PromptAndConfirmRunningStatus;
  readonly message: string;
}

/**
 * 可复用会话状态排序：与主链路活跃判定一致（active / opening / idle），其中明确 `active` 最优先，
 * 其次 `opening`、`idle`；`closed` / `lost` 不可复用；缺失/未知状态排在明确活跃之后兜底。
 */
const CONVERSATION_STATUS_RANK: Readonly<Record<string, number>> = { active: 0, opening: 1, idle: 2 };
const CONVERSATION_UNKNOWN_STATUS_RANK = 3;

function conversationStatusRank(status: string | null): number {
  if (status === null) return CONVERSATION_UNKNOWN_STATUS_RANK;
  if (status === "closed" || status === "lost") return -1;
  return CONVERSATION_STATUS_RANK[status] ?? CONVERSATION_UNKNOWN_STATUS_RANK;
}

const DEFAULT_PROVISION_ROLE = "worker";
const DEFAULT_CONFIRM_TIMEOUT_MS = 15_000;
const DEFAULT_CONFIRM_POLL_INTERVAL_MS = 200;

const MESSAGE_RUNNING = "对方已开始处理";
const MESSAGE_QUEUED_UNCONFIRMED = "消息已送入会话，暂未确认对方已开始处理";

function normalizeDuration(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class ProjectConversationService {
  private readonly ports: ProjectConversationPorts;

  constructor(ports: ProjectConversationPorts) {
    if (!ports) throw new Error("PROJECT_CONVERSATION_PORTS_REQUIRED: 缺少会话端口注入");
    this.ports = ports;
  }

  /**
   * 找该项目/伙伴当前已绑定的真实会话：严格过滤 `host !== 'dsh'` 的假会话行；只返回带原生
   * `hostSessionId` 的 dsh 行，并按状态优先选活跃行（active > opening > idle）；状态未知(null/undefined
   * 或未识别状态)的 dsh 行排在明确活跃行之后作为兜底；closed/lost 不可复用，不参与候选。
   * 绝不把内部 `sessionUid` 冒充原生 `hostSessionId`。
   */
  async findConversation(input: { projectKey: string; botId?: string }): Promise<FindConversationResult> {
    const listInput: ProjectConversationListInput = input.botId !== undefined
      ? { projectKey: input.projectKey, botId: input.botId }
      : { projectKey: input.projectKey };
    const rows = await this.ports.listBoundSessions(listInput);
    const ignored = { nonDsh: 0, missingNativeId: 0, unusableStatus: 0 };
    const candidates: Array<{ readonly conversation: ConversationSummary; readonly rank: number; readonly index: number }> = [];

    (Array.isArray(rows) ? rows : []).forEach((row, index) => {
      const host = typeof row?.host === "string" ? row.host : "";
      if (host !== "dsh") {
        ignored.nonDsh += 1;
        return;
      }
      const hostSessionId = typeof row.hostSessionId === "string" ? row.hostSessionId.trim() : "";
      const sessionUid = typeof row.sessionUid === "string" ? row.sessionUid.trim() : "";
      if (hostSessionId.length === 0 || sessionUid.length === 0) {
        ignored.missingNativeId += 1;
        return;
      }
      const status = typeof row.status === "string" && row.status.trim().length > 0 ? row.status.trim() : null;
      const rank = conversationStatusRank(status);
      if (rank < 0) {
        ignored.unusableStatus += 1;
        return;
      }
      candidates.push({
        conversation: {
          hostSessionId,
          sessionUid,
          botId: typeof row.botId === "string" && row.botId.length > 0 ? row.botId : null,
          host: "dsh",
          status,
        },
        rank,
        index,
      });
    });

    candidates.sort((a, b) => (a.rank - b.rank) || (a.index - b.index));
    const best = candidates[0]?.conversation ?? null;
    return { found: best !== null, conversation: best, ignored };
  }

  /**
   * 复用已有真实会话；找不到可用会话才调 `provision` 一次（绝不重复拉起新会话）。
   * `role` 未指定时按最小权限默认 `'worker'` 传给端口（避免在已有活跃 PM 的项目上撞 PM 唯一槽）；
   * 要直达负责人时调用方应显式传 `role: 'pm'` 等岗位。
   */
  async ensureConversation(input: EnsureConversationInput): Promise<EnsureConversationResult> {
    const found = await this.findConversation(
      input.botId !== undefined ? { projectKey: input.projectKey, botId: input.botId } : { projectKey: input.projectKey },
    );
    if (found.found && found.conversation) {
      return {
        hostSessionId: found.conversation.hostSessionId,
        sessionUid: found.conversation.sessionUid,
        reused: true,
      };
    }
    const role = typeof input.role === "string" && input.role.trim().length > 0 ? input.role.trim() : DEFAULT_PROVISION_ROLE;
    const provisionInput: ProjectConversationProvisionInput = {
      projectKey: input.projectKey,
      role,
      ...(input.botId !== undefined ? { botId: input.botId } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.agentPreset !== undefined ? { agentPreset: input.agentPreset } : {}),
    };
    const created = await this.ports.provision(provisionInput);
    const hostSessionId = typeof created?.hostSessionId === "string" ? created.hostSessionId.trim() : "";
    const sessionUid = typeof created?.sessionUid === "string" ? created.sessionUid.trim() : "";
    if (hostSessionId.length === 0 || sessionUid.length === 0) {
      throw new Error("PROVISION_RESULT_INVALID: 拉起会话的端口必须返回原生 hostSessionId 与内部 sessionUid");
    }
    return { hostSessionId, sessionUid, reused: false };
  }

  /**
   * 投递一句话并确认对方真正开跑：
   *  - `prompt` 未被接受（`accepted !== true`）或抛错 → 立即 `failed`，`confirmed: false`；
   *  - 被接受后按 `pollIntervalMs`（默认 200ms）轮询 `isDeliveryStarted`，总超时 `timeoutMs`（默认 15s）；
   *    一旦观测到已开跑 → `{ confirmed: true, status: 'running', message: '对方已开始处理' }`；
   *  - 超时仍未观测到开跑 → 诚实返回 `{ confirmed: false, status: 'queued_unconfirmed',
   *    message: '消息已送入会话，暂未确认对方已开始处理' }`，绝不把入队说成已运行。
   * 观测器抛错不视为已开跑（按未确认继续轮询直到超时）。
   */
  async promptAndConfirmRunning(input: PromptAndConfirmRunningInput): Promise<PromptAndConfirmRunningResult> {
    const timeoutMs = normalizeDuration(input.timeoutMs, DEFAULT_CONFIRM_TIMEOUT_MS, 0, 10 * 60_000);
    const pollIntervalMs = normalizeDuration(input.pollIntervalMs, DEFAULT_CONFIRM_POLL_INTERVAL_MS, 1, 60_000);

    let admitted: ProjectConversationPromptResult;
    try {
      admitted = await this.ports.prompt({ hostSessionId: input.hostSessionId, text: input.text });
    } catch {
      return { confirmed: false, status: "failed", message: "投递失败：消息未能送入会话" };
    }
    if (!admitted || admitted.accepted !== true) {
      return { confirmed: false, status: "failed", message: "投递未被接受，消息未送入会话" };
    }

    const requestId = typeof admitted.requestId === "string" && admitted.requestId.length > 0 ? admitted.requestId : null;
    const startedAt = Date.now();
    for (;;) {
      let started = false;
      try {
        started = (await this.ports.isDeliveryStarted({ requestId, hostSessionId: input.hostSessionId })) === true;
      } catch {
        started = false;
      }
      if (started) return { confirmed: true, status: "running", message: MESSAGE_RUNNING };
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs) break;
      await sleep(Math.min(pollIntervalMs, timeoutMs - elapsed));
    }
    return { confirmed: false, status: "queued_unconfirmed", message: MESSAGE_QUEUED_UNCONFIRMED };
  }
}
