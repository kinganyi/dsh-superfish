/**
 * K9 · 极简伙伴帮配 —— 一键帮配方案（recommendPlan / applyPlan）。
 *
 * recommendPlan 只读当前在线且启用的模型账本，按目标打分选一个模型，写最多 3 步人话步骤到
 * sf_runtime_assist_plans（初始 proposed，同 idempotencyKey 幂等）。
 * applyPlan 用 CAS 把 proposed -> applying，在事务外 await applyPort，再落 applied / failed。
 * 失败绝不谎报已配好：fail_message_zh 只来自 RUNTIME_ERROR_MESSAGES 的人话映射。
 */
import { randomUUID } from "node:crypto";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import { RuntimeCatalogService } from "./runtime-catalog-service.ts";
import {
  RUNTIME_ERROR_MESSAGES,
  describeRuntimeError,
  runtimeErrorCodeOf,
  type RuntimeModelRecord,
  type RuntimeNodeRecord,
} from "./runtime-catalog-service.ts";

export const ASSIST_GOALS = ["low_cost", "quality", "local_private", "fast", "auto"] as const;
export type AssistGoal = (typeof ASSIST_GOALS)[number];

export const ASSIST_PLAN_STATUSES = ["proposed", "applying", "applied", "failed", "dismissed"] as const;
export type AssistPlanStatus = (typeof ASSIST_PLAN_STATUSES)[number];

export const ASSIST_STEP_STATUSES = ["pending", "done", "skipped", "failed"] as const;
export type AssistStepStatus = (typeof ASSIST_STEP_STATUSES)[number];

export interface AssistStep {
  stepId: string;
  label: string;
  status: AssistStepStatus;
}

export interface RuntimeAssistPlan {
  planId: string;
  idempotencyKey: string;
  goal: AssistGoal;
  nodeId: string | null;
  modelKey: string | null;
  agentKind: string | null;
  targetBotId: string | null;
  steps: AssistStep[];
  score: number | null;
  status: AssistPlanStatus;
  failCode: string | null;
  failMessageZh: string | null;
  actor: string;
  onBehalfOf: string;
  delegationRef: string;
  createdAt: string;
  updatedAt: string;
  /** 界面用的方案标题（人话）。 */
  label: string;
  /** 界面用的方案状态说明（人话）。 */
  message: string;
}

export interface RecommendPlanInput {
  goal: AssistGoal;
  preferredModelKey?: string;
  targetBotId?: string;
  excludeNodeIds?: readonly string[];
  idempotencyKey?: string;
  actor?: string;
  onBehalfOf?: string;
  delegationRef?: string;
}

export interface RecommendPlanResult {
  ok: boolean;
  plan: RuntimeAssistPlan | null;
  code: string;
  messageZh: string;
  created: boolean;
}

export interface ApplyPort {
  applyDefaultModel(input: {
    nodeId: string;
    modelKey: string;
    agentKind: string;
    targetBotId?: string;
  }): Promise<{ ok: boolean; errorCode?: string }>;
}

export interface ApplyPlanResult {
  ok: boolean;
  code: string;
  messageZh: string;
  plan: RuntimeAssistPlan | null;
}

export interface PartnerAssistServiceOptions {
  now?: () => string;
  defaultActor?: string;
  defaultOnBehalfOf?: string;
  defaultDelegationRef?: string;
}

export interface AssistScoreInput {
  qualityScore: number;
  costTier: string;
  nodeKind: string;
  latencyMs: number;
  priority: number;
}

const GOAL_LABELS: Readonly<Record<string, string>> = Object.freeze({
  low_cost: "省钱优先",
  quality: "质量优先",
  local_private: "本机私密优先",
  fast: "速度优先",
  auto: "自动推荐",
});

const COST_TIER_SCORE: Readonly<Record<string, number>> = Object.freeze({
  cheap: 100,
  standard: 50,
  premium: 10,
});

function costScore(costTier: string): number {
  return COST_TIER_SCORE[costTier] ?? 30;
}

/**
 * 固定量纲的目标打分（分越高越合适）：
 *  - low_cost：cost_tier 权重为主（cheap 100 / standard 50 / premium 10），quality 做细分；
 *  - quality：quality_score 为主（*100），cost 只做极小 tie-break；
 *  - local_private：local 节点加 100000 分，保证本机优先，其次质量；
 *  - fast：节点延迟越低分越高（未测的 0 当 5000ms），节点 priority 次之；
 *  - auto：质量、成本、是否本机、延迟的综合分。
 */
export function scoreRuntimeCandidate(goal: AssistGoal, input: AssistScoreInput): number {
  const quality = Math.max(0, Math.min(100, input.qualityScore));
  const cost = costScore(input.costTier);
  const isLocal = input.nodeKind === "local";
  const latency = input.latencyMs > 0 ? input.latencyMs : 5000;
  switch (goal) {
    case "low_cost":
      return cost * 100 + quality;
    case "quality":
      return quality * 100 + cost / 10;
    case "local_private":
      return (isLocal ? 100000 : 0) + quality * 100 + cost;
    case "fast":
      return Math.max(0, 100000 - Math.min(100000, latency)) * 1000 + Math.max(0, input.priority) * 100 + quality;
    case "auto":
      return quality * 2 + cost + (isLocal ? 30 : 0) + Math.max(0, 200 - Math.min(200, latency)) / 10;
  }
}

function planLabel(goal: string): string {
  return `一键帮配方案：${GOAL_LABELS[goal] ?? "自动推荐"}`;
}

function planMessage(status: AssistPlanStatus, failMessageZh: string | null): string {
  switch (status) {
    case "proposed":
      return "方案已经准备好了，确认后才会生效";
    case "applying":
      return "正在应用这个方案，请稍等";
    case "applied":
      return "已经帮你配好了，新的任务会使用这个模型";
    case "failed":
      return failMessageZh ?? describeRuntimeError("APPLY_FAILED");
    case "dismissed":
      return "这个方案已经取消了";
  }
}

function parseSteps(raw: unknown): AssistStep[] {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? "[]"));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((step): step is Record<string, unknown> => !!step && typeof step === "object")
      .map((step) => ({
        stepId: String(step.stepId ?? ""),
        label: String(step.label ?? ""),
        status: String(step.status ?? "pending") as AssistStepStatus,
      }));
  } catch {
    return [];
  }
}

function mapPlanRow(row: Record<string, unknown>): RuntimeAssistPlan {
  const status = String(row.status) as AssistPlanStatus;
  const failMessageZh = row.fail_message_zh == null ? null : String(row.fail_message_zh);
  return {
    planId: String(row.plan_id),
    idempotencyKey: String(row.idempotency_key),
    goal: String(row.goal ?? "auto") as AssistGoal,
    nodeId: row.node_id == null ? null : String(row.node_id),
    modelKey: row.model_key == null ? null : String(row.model_key),
    agentKind: row.agent_kind == null ? null : String(row.agent_kind),
    targetBotId: row.target_bot_id == null ? null : String(row.target_bot_id),
    steps: parseSteps(row.steps_json),
    score: row.score == null ? null : Number(row.score),
    status,
    failCode: row.fail_code == null ? null : String(row.fail_code),
    failMessageZh,
    actor: String(row.actor),
    onBehalfOf: String(row.on_behalf_of),
    delegationRef: String(row.delegation_ref),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    label: planLabel(String(row.goal ?? "auto")),
    message: planMessage(status, failMessageZh),
  };
}

function buildSteps(node: RuntimeNodeRecord, model: RuntimeModelRecord, targetBotId: string | null): AssistStep[] {
  const where = node.kind === "local" ? "本机" : `设备「${node.label}」`;
  const enableLabel = node.kind === "local"
    ? `在本机启用模型 ${model.label}`
    : `在${where}启用模型 ${model.label}`;
  const defaultLabel = targetBotId
    ? `把伙伴「${targetBotId}」的新任务默认位置设为该模型（不影响正在跑的会话）`
    : "把新任务的默认位置设为该模型（不影响正在跑的会话）";
  return [
    { stepId: "enable_model", label: enableLabel, status: "pending" },
    { stepId: "set_default", label: defaultLabel, status: "pending" },
    { stepId: "connectivity_check", label: "做一次连通自检", status: "pending" },
  ];
}

interface ScoredCandidate {
  node: RuntimeNodeRecord;
  model: RuntimeModelRecord;
  score: number;
}

export class PartnerAssistService {
  private readonly db: SqlDatabase;
  private readonly now: () => string;
  private readonly defaultActor: string;
  private readonly defaultOnBehalfOf: string;
  private readonly defaultDelegationRef: string;
  private readonly catalog: RuntimeCatalogService;

  constructor(db: SqlDatabase, options: PartnerAssistServiceOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date().toISOString());
    this.defaultActor = options.defaultActor ?? "runtime-detect";
    this.defaultOnBehalfOf = options.defaultOnBehalfOf ?? "human:owner";
    this.defaultDelegationRef = options.defaultDelegationRef ?? "runtime-detect:partner-assist";
    this.catalog = new RuntimeCatalogService(db, { now: this.now });
  }

  private getPlanRow(planId: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT * FROM sf_runtime_assist_plans WHERE plan_id = ?").get(planId);
  }

  getPlan(planId: string): RuntimeAssistPlan | undefined {
    const row = this.getPlanRow(planId);
    return row ? mapPlanRow(row) : undefined;
  }

  listPlans(limit = 100): RuntimeAssistPlan[] {
    const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(500, Math.trunc(limit))) : 100;
    return this.db.prepare("SELECT * FROM sf_runtime_assist_plans ORDER BY created_at DESC, plan_id DESC LIMIT ?")
      .all(bounded)
      .map(mapPlanRow);
  }

  private candidates(goal: AssistGoal, input: RecommendPlanInput): ScoredCandidate[] {
    const excluded = new Set(input.excludeNodeIds ?? []);
    const nodesById = new Map(this.catalog.listNodes().map((node) => [node.nodeId, node]));
    let scored: ScoredCandidate[] = [];
    for (const model of this.catalog.listModels()) {
      if (!model.enabled) continue;
      const node = nodesById.get(model.nodeId);
      if (!node || node.status !== "online" || excluded.has(node.nodeId)) continue;
      scored.push({
        node,
        model,
        score: scoreRuntimeCandidate(goal, {
          qualityScore: model.qualityScore,
          costTier: model.costTier,
          nodeKind: node.kind,
          latencyMs: node.latencyMs,
          priority: node.priority,
        }),
      });
    }
    if (input.preferredModelKey) {
      const preferred = scored.filter((candidate) => candidate.model.modelKey === input.preferredModelKey);
      if (preferred.length > 0) scored = preferred;
    }
    return scored.sort((a, b) => b.score - a.score
      || b.model.qualityScore - a.model.qualityScore
      || a.node.nodeId.localeCompare(b.node.nodeId)
      || a.model.modelKey.localeCompare(b.model.modelKey));
  }

  recommendPlan(input: RecommendPlanInput): RecommendPlanResult {
    const idempotencyKey = typeof input.idempotencyKey === "string" && input.idempotencyKey.trim() !== ""
      ? input.idempotencyKey.trim()
      : randomUUID();
    const existing = this.db.prepare("SELECT * FROM sf_runtime_assist_plans WHERE idempotency_key = ?").get(idempotencyKey);
    if (existing) {
      return {
        ok: true,
        plan: mapPlanRow(existing),
        code: "IDEMPOTENT_REPLAY",
        messageZh: "已返回这个编号对应的原方案",
        created: false,
      };
    }
    if (!(ASSIST_GOALS as readonly string[]).includes(input.goal)) {
      return { ok: false, plan: null, code: "INVALID_INPUT", messageZh: describeRuntimeError("INVALID_INPUT"), created: false };
    }
    if (input.excludeNodeIds !== undefined && (!Array.isArray(input.excludeNodeIds)
      || input.excludeNodeIds.some((id) => typeof id !== "string"))) {
      return { ok: false, plan: null, code: "INVALID_INPUT", messageZh: describeRuntimeError("INVALID_INPUT"), created: false };
    }
    const ranked = this.candidates(input.goal, input);
    const chosen = ranked[0];
    if (!chosen) {
      return { ok: false, plan: null, code: "NO_AVAILABLE_MODEL", messageZh: describeRuntimeError("NO_AVAILABLE_MODEL"), created: false };
    }
    const now = this.now();
    const planId = randomUUID();
    const steps = buildSteps(chosen.node, chosen.model, input.targetBotId ?? null);
    const actor = input.actor ?? this.defaultActor;
    const onBehalfOf = input.onBehalfOf ?? this.defaultOnBehalfOf;
    const delegationRef = input.delegationRef ?? this.defaultDelegationRef;
    inImmediateTx(this.db, () => {
      this.db.prepare(
        `INSERT INTO sf_runtime_assist_plans
         (plan_id, idempotency_key, node_id, model_key, agent_kind, goal, target_bot_id, steps_json, score,
          status, fail_code, fail_message_zh, actor, on_behalf_of, delegation_ref, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', NULL, NULL, ?, ?, ?, ?, ?)`,
      ).run(
        planId, idempotencyKey, chosen.node.nodeId, chosen.model.modelKey, chosen.model.agentKind, input.goal,
        input.targetBotId ?? null, JSON.stringify(steps), chosen.score, actor, onBehalfOf, delegationRef, now, now,
      );
    });
    const plan = this.getPlan(planId) as RuntimeAssistPlan;
    return { ok: true, plan, code: "PLAN_READY", messageZh: plan.message, created: true };
  }

  /**
   * 预演 -> 应用。状态机：proposed -> applying -> applied | failed。
   * applyPort 必须在事务外 await；只有 CAS 更新 changes === 1 才算成功领到这一步。
   */
  async applyPlan(planId: string, applyPort: ApplyPort): Promise<ApplyPlanResult> {
    const before = this.getPlan(planId);
    if (!before) {
      return { ok: false, code: "PLAN_NOT_FOUND", messageZh: describeRuntimeError("PLAN_NOT_FOUND"), plan: null };
    }
    if (before.status === "applied") {
      return { ok: true, code: "ALREADY_APPLIED", messageZh: before.message, plan: before };
    }
    if (before.status === "failed") {
      return {
        ok: false,
        code: before.failCode ?? "APPLY_FAILED",
        messageZh: before.failMessageZh ?? describeRuntimeError("APPLY_FAILED"),
        plan: before,
      };
    }
    if (before.status === "dismissed") {
      return { ok: false, code: "PLAN_DISMISSED", messageZh: describeRuntimeError("PLAN_DISMISSED"), plan: before };
    }
    if (before.status === "applying") {
      return { ok: false, code: "PLAN_IN_PROGRESS", messageZh: describeRuntimeError("PLAN_IN_PROGRESS"), plan: before };
    }
    if (!before.nodeId || !before.modelKey || !before.agentKind) {
      return { ok: false, code: "PLAN_NOT_APPLICABLE", messageZh: describeRuntimeError("PLAN_NOT_APPLICABLE"), plan: before };
    }

    const claimedAt = this.now();
    const claimed = inImmediateTx(this.db, () => {
      const result = this.db.prepare(
        "UPDATE sf_runtime_assist_plans SET status = 'applying', updated_at = ? WHERE plan_id = ? AND status = 'proposed'",
      ).run(claimedAt, planId);
      return Number(result.changes) === 1;
    });
    if (!claimed) {
      const latest = this.getPlan(planId);
      return { ok: false, code: "PLAN_IN_PROGRESS", messageZh: describeRuntimeError("PLAN_IN_PROGRESS"), plan: latest ?? null };
    }

    let outcome: { ok: boolean; errorCode?: string };
    try {
      outcome = await applyPort.applyDefaultModel({
        nodeId: before.nodeId,
        modelKey: before.modelKey,
        agentKind: before.agentKind,
        ...(before.targetBotId ? { targetBotId: before.targetBotId } : {}),
      });
    } catch (error) {
      outcome = { ok: false, errorCode: runtimeErrorCodeOf(error) };
    }

    const finishedAt = this.now();
    if (outcome && outcome.ok === true) {
      const doneSteps: AssistStep[] = before.steps.map((step) => ({ ...step, status: "done" }));
      inImmediateTx(this.db, () => {
        const result = this.db.prepare(
          `UPDATE sf_runtime_assist_plans
           SET status = 'applied', fail_code = NULL, fail_message_zh = NULL, steps_json = ?, updated_at = ?
           WHERE plan_id = ? AND status = 'applying'`,
        ).run(JSON.stringify(doneSteps), finishedAt, planId);
        if (Number(result.changes) !== 1) throw new Error("ASSIST_PLAN_CAS_LOST");
      });
      const applied = this.getPlan(planId) as RuntimeAssistPlan;
      return { ok: true, code: "APPLIED", messageZh: applied.message, plan: applied };
    }

    const rawCode = typeof outcome?.errorCode === "string" ? outcome.errorCode : "";
    const code = rawCode && Object.hasOwn(RUNTIME_ERROR_MESSAGES, rawCode) ? rawCode : "APPLY_FAILED";
    const messageZh = describeRuntimeError(code);
    inImmediateTx(this.db, () => {
      const result = this.db.prepare(
        `UPDATE sf_runtime_assist_plans
         SET status = 'failed', fail_code = ?, fail_message_zh = ?, updated_at = ?
         WHERE plan_id = ? AND status = 'applying'`,
      ).run(code, messageZh, finishedAt, planId);
      if (Number(result.changes) !== 1) throw new Error("ASSIST_PLAN_CAS_LOST");
    });
    const failed = this.getPlan(planId) as RuntimeAssistPlan;
    return { ok: false, code, messageZh, plan: failed };
  }

  dismissPlan(planId: string): RuntimeAssistPlan | null {
    const before = this.getPlan(planId);
    if (!before) return null;
    if (before.status !== "proposed" && before.status !== "applying") return before;
    const now = this.now();
    inImmediateTx(this.db, () => {
      this.db.prepare(
        "UPDATE sf_runtime_assist_plans SET status = 'dismissed', updated_at = ? WHERE plan_id = ? AND status = ?",
      ).run(now, planId, before.status);
    });
    return this.getPlan(planId) ?? null;
  }
}
