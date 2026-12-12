/**
 * DSH Native Tools for PM & Team Leader BOTs (`src/host/steering-tools.ts`).
 *
 * Strictly consumes `EngineForTools` (compile-time narrowed!) + `QuestionRouterController`.
 * Exposes safe, policy-audited governance primitives to authorized BOTs:
 *  - `superfish_patrol_project`: inspect all streams' timeline progress, blocked tasks, KR status & open questions
 *  - `superfish_bind_project_root`: add a multi-directory project/stream root (verified via 6-layer policy!)
 *  - `superfish_answer_question`: Team Leader / PM answers an intercepted execution BOT question (unblocking it!)
 *  - `superfish_escalate_question`: Team Leader escalates to PM or Human Steering Group (`awaiting_human`)
 *  - `superfish_post_steering`: post status/KR/goal alignment update to the Project Steering Group
 */
import type { EngineForTools } from "../domain/engine.ts";
import type { QuestionAnswerItem } from "../domain/projects.ts";
import { safeService, type HostContextLike } from "./host-ctx.ts";
import type { QuestionRouterController } from "./question-waterfall.ts";

interface ToolsRegisterLike {
  register?(tool: Record<string, unknown>): () => void;
}

function asTextResult(data: unknown): { readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

export function installSteeringTools(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForTools;
  readonly questionRouter: QuestionRouterController;
}): () => void {
  const tools = safeService<ToolsRegisterLike>(deps.ctx, "tools");
  if (!tools || typeof tools.register !== "function") {
    return () => {};
  }

  const disposers: Array<() => void> = [];
  const register = (def: Record<string, unknown>): void => {
    try {
      const off = tools.register!(def);
      if (typeof off === "function") disposers.push(off);
    } catch {
      // Never block plugin boot if a tool name collides or host rejects registration
    }
  };

  register({
    name: "superfish_patrol_project",
    description: "巡视指定 SuperFish 项目的全部工作线时间线进度、阻塞任务、关键成果达成态与待处理执行提问。",
    parameters: {
      projectKey: { type: "string", required: true, description: "项目标识或项目 ID" },
    },
    async execute(args: Record<string, unknown>) {
      const res = deps.engine.patrolProject(String(args.projectKey ?? ""));
      return asTextResult(res.ok ? res.data : { error: res.code, message: res.message });
    },
  });

  register({
    name: "superfish_bind_project_root",
    description: "为 SuperFish 项目或指定工作线新增关联本地工作目录（受 6 层安全策略 `project.root.bind` 保护并记入审计）。",
    parameters: {
      projectKey: { type: "string", required: true, description: "项目标识或项目 ID" },
      path: { type: "string", required: true, description: "本地目录绝对路径" },
      label: { type: "string", description: "目录用途备注（如 前端仓库 / 素材目录）" },
      streamId: { type: "string", description: "可选：细粒度绑定到某条工作线 ID" },
      botId: { type: "string", required: true, description: "发起绑定的 BOT ID" },
    },
    async execute(args: Record<string, unknown>) {
      const res = deps.engine.addProjectRoot({
        projectKey: String(args.projectKey ?? ""),
        path: String(args.path ?? ""),
        label: typeof args.label === "string" ? args.label : undefined,
        streamId: typeof args.streamId === "string" ? args.streamId : null,
        actorKind: "bot",
        actorId: String(args.botId ?? ""),
      });
      return asTextResult(res.ok ? res.data : { error: res.code, message: res.message });
    },
  });

  register({
    name: "superfish_answer_question",
    description: "由团队 Leader 或项目经理 BOT 直接答复下级执行会话被拦截的提问，立即解除执行阻塞。",
    parameters: {
      ticketId: { type: "string", required: true, description: "提问单号（qtk_...）" },
      botId: { type: "string", required: true, description: "答复 BOT ID" },
      answers: { type: "array", required: true, description: "答复数组 [{ id, selected: [], custom }]" },
    },
    async execute(args: Record<string, unknown>) {
      const raw = Array.isArray(args.answers) ? args.answers : [];
      const answers: QuestionAnswerItem[] = raw
        .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object"))
        .map((a) => ({
          id: String(a.id ?? "q1"),
          selected: Array.isArray(a.selected) ? a.selected.map(String) : [],
          ...(typeof a.custom === "string" ? { custom: a.custom } : {}),
        }));
      const out = deps.questionRouter.answerTicket({
        ticketId: String(args.ticketId ?? ""),
        answers,
        actorKind: "bot",
        actorId: String(args.botId ?? "leader_bot"),
      });
      return asTextResult(out);
    },
  });

  register({
    name: "superfish_escalate_question",
    description: "当团队 Leader 无法单独拍板或涉及总目标/关键成果调整时，将执行提问升级至项目经理或项目推进小组等待人类必答。",
    parameters: {
      ticketId: { type: "string", required: true, description: "提问单号（qtk_...）" },
      target: { type: "string", required: true, description: "升级目标：pm 或 human" },
      leaderContext: { type: "string", required: true, description: "自然语言背景说明，帮助人类快速理解上下文" },
      recommendation: { type: "string", description: "负责人的建议方案" },
      botId: { type: "string", required: true, description: "发起升级的 BOT ID" },
    },
    async execute(args: Record<string, unknown>) {
      const res = deps.engine.escalateQuestionTicket({
        ticketId: String(args.ticketId ?? ""),
        target: args.target === "pm" ? "pm" : "human",
        leaderContext: String(args.leaderContext ?? ""),
        recommendation: typeof args.recommendation === "string" ? args.recommendation : undefined,
        actorKind: "bot",
        actorId: String(args.botId ?? "leader_bot"),
      });
      return asTextResult(res.ok ? res.data : { error: res.code, message: res.message });
    },
  });

  register({
    name: "superfish_post_steering",
    description: "向指定项目的「项目推进小组」发言，汇报工作线进展、提议关键成果或发起对齐讨论。",
    parameters: {
      projectKey: { type: "string", required: true, description: "项目标识或项目 ID" },
      actor: { type: "string", required: true, description: "发言成员名" },
      body: { type: "string", required: true, description: "自然语言正文" },
      kind: { type: "string", description: "broadcast | handoff | status | decision" },
    },
    async execute(args: Record<string, unknown>) {
      const detail = deps.engine.getProjectDetail(String(args.projectKey ?? ""));
      if (!detail.ok || !detail.data.steeringRoom) {
        return asTextResult({ error: "STEERING_ROOM_NOT_FOUND", message: "未找到项目推进小组" });
      }
      const kind = ["broadcast", "handoff", "status", "decision"].includes(String(args.kind))
        ? (String(args.kind) as "broadcast" | "handoff" | "status" | "decision")
        : "status";
      const res = deps.engine.postRoomMessage({
        roomId: detail.data.steeringRoom.roomId,
        actor: String(args.actor ?? "BOT"),
        kind,
        body: String(args.body ?? ""),
      });
      return asTextResult(res.ok ? res.data : { error: res.code, message: res.message });
    },
  });

  register({
    name: "superfish_pull_analysis_batch",
    description: "为「知识库分析组」或「语料分析组」拉取下一批断点可续的只读样本（自动标记当前分析会话防递归，绝不修改原始档案库）。",
    parameters: {
      groupKind: { type: "string", required: true, description: "vault_analysis（知识库分类与提炼）| corpus_triage（语料一阶粗筛）| corpus_distill（高价值二阶深炼）" },
      batchSize: { type: "number", description: "单批样本数量（知识库建议 10，语料粗筛建议 50）" },
      analystSessionUid: { type: "string", description: "当前分析者会话 ID，系统将自动标记防递归" },
    },
    async execute(args: Record<string, unknown>) {
      const gk = ["vault_analysis", "corpus_triage", "corpus_distill"].includes(String(args.groupKind))
        ? (String(args.groupKind) as "vault_analysis" | "corpus_triage" | "corpus_distill")
        : "vault_analysis";
      const res = deps.engine.pullNextAnalysisBatch({
        groupKind: gk,
        batchSize: typeof args.batchSize === "number" ? args.batchSize : undefined,
        analystSessionUid: typeof args.analystSessionUid === "string" ? args.analystSessionUid : null,
      });
      return asTextResult(res.ok ? res.data : { error: res.code, message: res.message });
    },
  });

  register({
    name: "superfish_report_analysis_batch",
    description: "回传分析批次结果：知识库分类落表、语料判定记入档案外侧账本、候选记忆/规则一律走就绪态预检提案箱。",
    parameters: {
      batchId: { type: "string", required: true, description: "批次号（anb_...）" },
      classifications: { type: "array", description: "知识库分类 [{ docId, category, summary }]" },
      triageVerdicts: { type: "array", description: "语料粗筛判定 [{ segmentId, verdict: high_value|junk|skip, reason, botId }]" },
      proposals: { type: "array", description: "提炼候选提案 [{ scopeId, kind: rule|lesson|procedure|preference, title, body }]" },
      actorId: { type: "string", description: "执行分析的 BOT 标识" },
    },
    async execute(args: Record<string, unknown>) {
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
              verdict: (x.verdict === "high_value" || x.verdict === "junk" ? x.verdict : "skip") as "high_value" | "junk" | "skip",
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
        actorId: String(args.actorId ?? "analyst_bot"),
      });
      return asTextResult(res.ok ? res.data : { error: res.code, message: res.message });
    },
  });

  return () => {
    for (const off of disposers.reverse()) {
      try { off(); } catch { /* ignore */ }
    }
  };
}
