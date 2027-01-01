/**
 * Stage N1 伙伴 BOT 页 · 职能全生命周期服务（IN-008 / IN-009）。
 *
 * 只封装对 EngineForPanel 既有职能方法的调用（不自己 new engine、不造表）：
 *  - 查询：listFunctions / getFunctionDetail / buildAvoidDraftFromMountedFunctions
 *  - 挂载：mountBotFunction / unmountBotFunction
 *  - 导出：renderFunctionAsSkillMarkdown
 *  - 导入：importFunctionPackage（强制 publishImmediately=false，只建未发布草稿）
 *  - 人门发布：publishFunctionRevision（调用方必须带 confirmed === true）
 */
import {
  buildAvoidFromDoesNotCover,
  parseFunctionPackage,
  renderFunctionAsSkillMarkdown,
  type FunctionDetailView,
  type FunctionPackage,
} from "../../domain/bots-functions.ts";
import type { CallAttributionOptions, EngineForPanel } from "../../domain/engine.ts";
import type { DomainResult } from "../../domain/types.ts";
import type {
  N1BotFunctionCard,
  N1BotFunctionCaseCounts,
  N1BotFunctionDraft,
  N1BotFunctionExport,
  N1BotFunctionOption,
  N1BotFunctionPublishResult,
  N1BotFunctionStepView,
  N1BotFunctionsView,
} from "../../shared/n1-bot-overview-contract.ts";
import { N1BotError } from "./n1-bot-overview-service.ts";

const CASE_KINDS = ["golden", "negative", "calibration", "regression"] as const;

function statusForCode(code: string): number {
  if (code.endsWith("NOT_FOUND")) return 404;
  if (code === "POLICY_DENIED" || code === "HUMAN_GATE_REQUIRED" || code === "HUMAN_GATE_VIOLATION") return 403;
  if (
    code === "REVISION_NOT_PUBLISHABLE"
    || code === "PUBLISHED_REVISION_IMMUTABLE"
    || code === "FUNCTION_NAME_CONFLICT"
  ) return 409;
  return 400;
}

function unwrap<T>(result: DomainResult<T>): T {
  if (result.ok) return result.data;
  throw new N1BotError(result.code, result.message, statusForCode(result.code));
}

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function emptyCaseCounts(): N1BotFunctionCaseCounts {
  return { golden: 0, negative: 0, calibration: 0, regression: 0 };
}

export class N1BotFunctionsService {
  constructor(private readonly engine: EngineForPanel) {}

  private requireId(value: string, code: string, message: string): string {
    const id = clean(value);
    if (!id) throw new N1BotError(code, message, 400);
    return id;
  }

  /** 该 BOT 已挂载职能详情列表（含等级、状态、边界、验收、案例计数、连续失败与熔断）。 */
  async listBotFunctions(botId: string): Promise<N1BotFunctionsView> {
    const id = this.requireId(botId, "INVALID_BOT_ID", "BOT 标识不能为空");
    const bot = unwrap(this.engine.getBotDetail(id));
    let avoidText = "";
    try {
      const avoid = this.engine.buildAvoidDraftFromMountedFunctions(id);
      if (avoid.ok) avoidText = avoid.data.avoidDraft;
    } catch {
      /* 避坑草稿只是辅助展示，缺了不影响已挂载职能的读取 */
    }
    return {
      botId: id,
      avoidText,
      functions: bot.mountedFunctions.map((brief) => this.cardFor(brief.functionId, brief)),
    };
  }

  private cardFor(
    functionId: string,
    brief?: { name?: string; summary?: string; level?: string; status?: string; revision?: number; failureStreak?: number; covers?: readonly string[]; doesNotCover?: readonly string[]; executionCount?: number; successCount?: number; updatedAt?: string },
  ): N1BotFunctionCard {
    const found = this.engine.getFunctionDetail(functionId);
    if (!found.ok) {
      return {
        functionId,
        slug: "",
        name: brief?.name ?? functionId,
        summary: brief?.summary ?? "",
        level: brief?.level ?? "",
        status: brief?.status ?? "",
        revision: brief?.revision ?? 0,
        revisionStatus: null,
        mounted: true,
        covers: brief?.covers ?? [],
        doesNotCover: brief?.doesNotCover ?? [],
        avoidText: "",
        acceptance: [],
        evidenceRequired: false,
        steps: [],
        caseCounts: emptyCaseCounts(),
        caseCount: 0,
        failureStreak: brief?.failureStreak ?? 0,
        circuitBroken: brief?.status === "blocked",
        blockedReason: null,
        executionCount: brief?.executionCount ?? 0,
        successCount: brief?.successCount ?? 0,
        updatedAt: brief?.updatedAt ?? "",
      };
    }
    const detail = found.data;
    const currentRevision =
      detail.revisions?.find((r) => r.revisionId === detail.currentRevisionId)
      ?? detail.revisions?.find((r) => r.revision === detail.revision);
    const caseCounts = emptyCaseCounts();
    const counts = caseCounts as unknown as Record<string, number>;
    for (const item of detail.cases) {
      if (item.status === "active" && (CASE_KINDS as readonly string[]).includes(item.kind)) counts[item.kind] += 1;
    }
    const steps: N1BotFunctionStepView[] = detail.steps.map((s) => ({
      ordinal: s.ordinal,
      title: s.title,
      instruction: s.instruction,
      acceptance: s.acceptance,
      evidenceRequired: s.evidenceRequired,
    }));
    return {
      functionId: detail.functionId,
      slug: detail.slug,
      name: detail.name,
      summary: detail.summary,
      level: detail.level,
      status: detail.status,
      revision: detail.revision,
      revisionStatus: currentRevision?.status ?? null,
      mounted: true,
      covers: detail.covers,
      doesNotCover: detail.doesNotCover,
      avoidText: buildAvoidFromDoesNotCover([{ name: detail.name, doesNotCover: detail.doesNotCover }], ""),
      acceptance: steps.map((s) => s.acceptance),
      evidenceRequired: steps.some((s) => s.evidenceRequired),
      steps,
      caseCounts,
      caseCount: caseCounts.golden + caseCounts.negative + caseCounts.calibration + caseCounts.regression,
      failureStreak: detail.failureStreak,
      circuitBroken: detail.status === "blocked",
      blockedReason: detail.blockedReason,
      executionCount: brief?.executionCount ?? 0,
      successCount: brief?.successCount ?? 0,
      updatedAt: detail.updatedAt,
    };
  }

  /** 可挂载职能下拉选项：只列已发布且当前修订已发布的职能（与 mountBotFunction 的硬门一致）。 */
  async listAvailableFunctions(): Promise<N1BotFunctionOption[]> {
    const listed = unwrap(this.engine.listFunctions());
    const out: N1BotFunctionOption[] = [];
    for (const brief of listed) {
      if (brief.status !== "published") continue;
      const detail = this.engine.getFunctionDetail(brief.functionId);
      if (!detail.ok || detail.data.status !== "published") continue;
      const current = detail.data.revisions?.find((r) => r.revisionId === detail.data.currentRevisionId);
      if (!current || current.status !== "published") continue;
      out.push({
        functionId: brief.functionId,
        slug: brief.slug,
        name: brief.name,
        summary: brief.summary,
        level: brief.level,
        status: brief.status,
      });
    }
    return out;
  }

  async mountFunction(
    botId: string,
    functionId: string,
    actorId: string,
    options?: CallAttributionOptions,
    note = "",
  ): Promise<{ botId: string; functionId: string }> {
    const id = this.requireId(botId, "INVALID_BOT_ID", "BOT 标识不能为空");
    const fn = this.requireId(functionId, "INVALID_FUNCTION_ID", "职能标识不能为空");
    return unwrap(this.engine.mountBotFunction(id, fn, note, actorId, options));
  }

  async unmountFunction(
    botId: string,
    functionId: string,
    actorId: string,
    options?: CallAttributionOptions,
  ): Promise<{ botId: string; functionId: string }> {
    const id = this.requireId(botId, "INVALID_BOT_ID", "BOT 标识不能为空");
    const fn = this.requireId(functionId, "INVALID_FUNCTION_ID", "职能标识不能为空");
    const result = unwrap(this.engine.unmountBotFunction(id, fn, actorId, options));
    return { botId: result.botId, functionId: result.functionId };
  }

  /** 导出标准 SKILL.md：使用引擎运行态同一渲染器（含执行步骤、验收口径、边界案例与回报指令）。 */
  async exportFunctionMarkdown(functionId: string): Promise<N1BotFunctionExport> {
    const fn = this.requireId(functionId, "INVALID_FUNCTION_ID", "职能标识不能为空");
    const detail = unwrap(this.engine.getFunctionDetail(fn));
    return { functionId: detail.functionId, name: detail.name, markdown: renderFunctionAsSkillMarkdown(detail) };
  }

  /** 导入 SKILL.md / sffunction@1 文本：强制 publishImmediately=false，只建未发布草稿。 */
  async importFunctionDraft(rawText: string, actorId: string, options?: CallAttributionOptions): Promise<N1BotFunctionDraft> {
    const text = typeof rawText === "string" ? rawText.trim() : "";
    if (!text) throw new N1BotError("INVALID_FUNCTION_PACKAGE", "导入内容不能为空", 400);
    const parsed = parseFunctionPackage(text);
    const pkg = parsed.ok ? parsed.pkg : undefined;
    let before: FunctionDetailView | undefined;
    if (pkg) {
      const prior = this.engine.getFunctionDetail(pkg.slug);
      if (prior.ok) before = prior.data;
    }
    const imported = unwrap(this.engine.importFunctionPackage(text, actorId, false, options));
    const fresh = this.engine.getFunctionDetail(imported.functionId);
    return this.draftFromDetail(fresh.ok ? fresh.data : imported, before, pkg);
  }

  private draftFromDetail(detail: FunctionDetailView, before?: FunctionDetailView, pkg?: FunctionPackage): N1BotFunctionDraft {
    const revisions = detail.revisions ?? [];
    const priorIds = new Set((before?.revisions ?? []).map((rev) => rev.revisionId));
    const priorMax = Math.max(before?.revision ?? 0, ...(before?.revisions ?? []).map((rev) => rev.revision));
    const added = revisions.filter((rev) => !priorIds.has(rev.revisionId));
    const newDraft =
      added.find((rev) => rev.status === "draft")
      ?? added[0]
      ?? [...revisions].filter((rev) => rev.revision > priorMax).sort((a, b) => b.revision - a.revision)[0];
    if (!newDraft) {
      throw new N1BotError("IMPORTED_REVISION_NOT_FOUND", "导入已返回，但未找到本次新增的草稿修订，请刷新后核对", 409);
    }
    return {
      functionId: detail.functionId,
      revisionId: newDraft.revisionId,
      name: pkg?.name ?? detail.name,
      slug: detail.slug,
      summary: pkg?.summary ?? detail.summary,
      level: pkg?.level ?? detail.level,
      status: newDraft.status,
      revision: newDraft.revision,
      revisionStatus: newDraft.status,
      acceptance: newDraft.steps.map((s) => s.acceptance),
      liveRevision: before?.status === "published" ? before.revision : null,
      liveRevisionId: before?.status === "published" ? before.currentRevisionId : null,
      functionStatus: detail.status,
    };
  }

  /**
   * 人门确认发布：confirmed 必须严格为 true，否则 400 PUBLISH_CONFIRM_REQUIRED（绝不静默发布）。
   * revision 可传修订号（FunctionDetailView.revision）或 revisionId；解析后调 publishFunctionRevision。
   */
  async publishFunctionHumanConfirmed(
    input: { readonly functionId: string; readonly revision: number | string; readonly confirmed: boolean; readonly approvalId?: string | null },
    actorId: string,
    options?: CallAttributionOptions,
  ): Promise<N1BotFunctionPublishResult> {
    if (input.confirmed !== true) {
      throw new N1BotError("PUBLISH_CONFIRM_REQUIRED", "发布职能属于人工确认门：请核对验收口径与等级并勾选确认后再发布", 400);
    }
    const functionId = this.requireId(input.functionId, "INVALID_FUNCTION_ID", "职能标识不能为空");
    const raw = String(input.revision ?? "").trim();
    if (!raw) throw new N1BotError("INVALID_REVISION", "请提供要发布的修订号", 400);
    const detail = unwrap(this.engine.getFunctionDetail(functionId));
    const rev = detail.revisions?.find((r) => r.revisionId === raw)
      ?? detail.revisions?.find((r) => String(r.revision) === raw);
    if (!rev) throw new N1BotError("REVISION_NOT_FOUND", `未找到该职能的修订：${raw || "（空）"}`, 404);
    if (rev.status === "published" || (detail.status === "published" && detail.currentRevisionId === rev.revisionId)) {
      throw new N1BotError("ALREADY_PUBLISHED", "该版本已是当前生效版本，未找到待发布的新草稿", 409);
    }
    const published = unwrap(this.engine.publishFunctionRevision(rev.revisionId, actorId, input.approvalId ?? null, options));
    const fresh = this.engine.getFunctionDetail(functionId);
    const after = fresh.ok ? fresh.data : published.detail;
    const afterRev = after.revisions?.find((r) => r.revisionId === rev.revisionId);
    if (after.currentRevisionId !== rev.revisionId || after.status !== "published" || afterRev?.status !== "published") {
      throw new N1BotError("PUBLISH_NOT_VERIFIED", "发布调用返回成功，但当前生效版本尚未切换到目标修订，请刷新后重核", 409);
    }
    return {
      functionId: after.functionId,
      name: after.name,
      level: after.level,
      status: after.status,
      revision: afterRev.revision,
      revisionId: afterRev.revisionId,
      revisionStatus: afterRev.status,
      acceptance: after.steps.map((s) => s.acceptance),
      verified: true,
    };
  }
}
