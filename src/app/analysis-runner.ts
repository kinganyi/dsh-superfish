/**
 * Layer 3 — 3-Stage Lock-Free `AnalysisRunner` (`src/app/analysis-runner.ts`).
 *
 * Drives real background DSH `ctx.llm.stream` execution for resumable analysis groups
 * (`vault_analysis`, `corpus_triage`, `corpus_distill`, plus Phase C `memory_consolidate`
 * via the `AnalysisGroupHandler` strategy registry):
 *  - Stage 1 (sync short DB tx): reap stale orphaned `running` batches + prepare optional context + mark label/model.
 *  - Stage 2 (async LLM OUTSIDE SQLite): delegate streaming to `llm-runtime-helper.ts` (`streamLlmText`)
 *    with per-call timeout, `withoutInitiator`, and self-healing auto-halving on `max-tokens`/truncated JSON.
 *  - Stage 3 (sync short DB tx): incrementally commit chunk results via `handler.commitChunk` and finalize
 *    `status='done'` via `reportAnalysisBatch`.
 *
 * Strictly read-only on `corpus.sqlite`; zero mutation of source archives; zero lateral import of `ai-task-worker.ts`.
 */
import type { AnalysisBatchView } from "../domain/decision-evolution.ts";
import type { EngineForWorker } from "../domain/engine.ts";
import { nowIso } from "../domain/ids.ts";
import type { EffectsOutbox } from "./effects-outbox.ts";
import {
  extractJsonObject,
  normalizeScopeIdZh,
  resolveLlmRoute,
  streamLlmText,
  type DshAgentDefaultModelLike,
  type DshAgentsRuntimeLike,
  type DshLlmRuntimeLike,
} from "./llm-runtime-helper.ts";

export interface AnalysisRunOutcome {
  readonly batchId: string;
  readonly status: "done" | "failed" | "aborted";
  readonly processedCount: number;
  readonly modelUsed: string;
  readonly errorMessage: string | null;
}

export interface AnalysisAbortResult {
  readonly ok: boolean;
  readonly abortedLive: boolean;
  readonly batch?: AnalysisBatchView;
  readonly message?: string;
}

export interface AnalysisChunkPrompt {
  readonly system: string;
  readonly prompt: string;
  readonly maxTokens: number;
}

export interface AnalysisGroupHandler<TContext = unknown, TAcc = unknown> {
  readonly groupKind: string;
  readonly preferredModelKinds: readonly string[];
  readonly defaultChunkSize: number;
  formatItemLabel(chunk: ReadonlyArray<Record<string, unknown>>): string;
  prepareContext?(engine: EngineForWorker, batch: AnalysisBatchView): TContext;
  createAccumulator?(): TAcc;
  buildPrompt(
    chunk: ReadonlyArray<Record<string, unknown>>,
    context: TContext,
  ): AnalysisChunkPrompt;
  commitChunk(params: {
    readonly engine: EngineForWorker;
    readonly batchId: string;
    readonly chunk: ReadonlyArray<Record<string, unknown>>;
    readonly parsedObj: Record<string, unknown>;
    readonly processedCount: number;
    readonly totalItems: number;
    readonly currentLabel: string;
    readonly modelUsed: string;
    readonly acc: TAcc;
  }): ReturnType<EngineForWorker["updateAnalysisBatchProgress"]>;
  finalizeArgs?(acc: TAcc): Partial<Parameters<EngineForWorker["reportAnalysisBatch"]>[0]>;
}

const DEFAULT_ANALYSIS_TIMEOUT_MS = 60_000;
const STALE_RUNNING_MS = 10 * 60_000;

const VAULT_SYSTEM_PROMPT =
  "你是 SuperFish 个人知识库分析助手。请基于提供的 Markdown 文档摘要，为每篇文档输出简洁中文主题分类（如「AI漫剧」「软件研发」「产品方法论」「生活笔记」「运营复盘」等）和一句话中文核心摘要；仅当文档中包含高度可复用、明确可执行的长期方法论/规则/避坑经验时，才附带 0–1 条候选经验提案（宁缺毋滥）。" +
  "提案的 scopeId 必须使用简洁中文领域名（如「通用经验」「AI漫剧」「软件研发」「内容运营」「个人偏好」），严禁输出英文 general。" +
  "必须仅输出严格 JSON（不要输出解释性文字）：" +
  '{"classifications":[{"docId":"...","category":"中文分类","summary":"一句话中文摘要"}],"proposals":[{"scopeId":"通用经验","kind":"rule"|"lesson"|"procedure"|"preference","title":"标题","body":"具体可执行正文"}]}';

const CORPUS_TRIAGE_SYSTEM_PROMPT =
  "你是 SuperFish 历史语料一阶粗筛助手。请判断每条历史对话片段是否值得沉淀长期经验：" +
  "high_value=包含明确决策、踩坑教训、方法论、工作偏好或可复用流程；junk=纯寒暄、确认词（如好的/收到/ok）、工具噪音或无信息量碎片；skip=普通上下文背景无需沉淀。" +
  "每条 reason 必须精炼，严格控制在 25 字以内。" +
  "必须仅输出严格 JSON（不要输出额外说明）：" +
  '{"triageVerdicts":[{"segmentId":123,"verdict":"high_value"|"junk"|"skip","reason":"25字以内中文理由"}]}';

const CORPUS_DISTILL_SYSTEM_PROMPT =
  "你是 SuperFish 高价值语料二阶深炼助手。请将输入的高价值对话片段提炼为清晰、可验证、可直接复用的中文候选经验提案（规则/教训/流程/偏好），严禁编造片段中不存在的事实；若片段不足以提炼稳定经验则 proposals 返回空数组。" +
  "每条提案必须附带 segmentIds 数组（例如 [123]），严格引用本批输入片段中支撑该提案的真实 segmentId，严禁编造或遗漏 segmentIds。" +
  "提案的 scopeId 必须使用简洁中文领域名（如「通用经验」「AI漫剧」「软件研发」「内容运营」「个人偏好」），严禁输出英文 general。" +
  "必须仅输出严格 JSON（不要输出额外说明）：" +
  '{"proposals":[{"scopeId":"通用经验","kind":"rule"|"lesson"|"procedure"|"preference","title":"一句话标题","body":"具体做法、边界与依据","segmentIds":[123]}]}';

type ProposalKind = "rule" | "lesson" | "procedure" | "preference";

interface NormalizedProposalBase {
  readonly scopeId: string;
  readonly kind: ProposalKind;
  readonly title: string;
  readonly body: string;
}

function normalizeProposalBase(obj: Record<string, unknown>): NormalizedProposalBase | null {
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  const body = typeof obj.body === "string" ? obj.body.trim() : "";
  if (title.length < 2 || body.length < 8) return null;
  const rawKind = typeof obj.kind === "string" ? obj.kind.trim() : "lesson";
  const kind = (["rule", "lesson", "procedure", "preference"].includes(rawKind)
    ? rawKind
    : "lesson") as ProposalKind;
  return {
    scopeId: normalizeScopeIdZh(obj.scopeId),
    kind,
    title: title.slice(0, 120),
    body: body.slice(0, 4000),
  };
}

function sanitizeProposals(
  raw: unknown,
  fallbackSourceRefs?: readonly unknown[],
): ReadonlyArray<NormalizedProposalBase & { readonly sourceRefs?: readonly unknown[] }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<NormalizedProposalBase & { readonly sourceRefs?: readonly unknown[] }> = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const base = normalizeProposalBase(item as Record<string, unknown>);
    if (!base) continue;
    out.push({
      ...base,
      ...(fallbackSourceRefs && fallbackSourceRefs.length > 0 ? { sourceRefs: fallbackSourceRefs } : {}),
    });
  }
  return out;
}

interface CorpusDistillProposal extends NormalizedProposalBase {
  readonly segmentIds: readonly number[];
  readonly sourceRefs: ReadonlyArray<{
    readonly kind: "corpus_segment";
    readonly id: string;
    readonly pointer: string;
  }>;
}

function buildCorpusPointer(host: string, sessionId: string, loc: string, part?: number): string {
  const cleanHost = host.trim() || "unknown";
  const cleanSid = sessionId.trim() || "unknown";
  const cleanLoc = loc.trim() || "L0";
  const suffix = part != null && Number.isInteger(part) && part > 0 ? `.${String(part)}` : "";
  return `corpus:${cleanHost}:${cleanSid}#${cleanLoc}${suffix}`;
}

/**
 * Strictly validates `corpus_distill` proposals: every proposal MUST cite at least one
 * genuine `segmentId` belonging to the current chunk, and attaches canonical `sourceRefs`
 * (`corpus:<host>:<sessionId>#<loc>`) for 2-hop provenance.
 */
function sanitizeDistillProposals(
  raw: unknown,
  chunk: ReadonlyArray<Record<string, unknown>>,
): readonly CorpusDistillProposal[] {
  if (!Array.isArray(raw)) return [];
  const chunkBySegId = new Map<
    number,
    { readonly segmentId: number; readonly host: string; readonly sessionId: string; readonly loc: string; readonly part: number; readonly pointer: string }
  >();
  for (const it of chunk) {
    const segId = Number(it.segmentId);
    if (!Number.isInteger(segId) || segId <= 0) continue;
    const host = typeof it.host === "string" ? it.host.trim() : "";
    const sessionId = typeof it.sessionId === "string" ? it.sessionId.trim() : "";
    const loc = typeof it.loc === "string" && it.loc.trim().length > 0 ? it.loc.trim() : `seg=${segId}`;
    const part = Number.isInteger(Number(it.part)) ? Number(it.part) : 0;
    const pointer =
      typeof it.pointer === "string" && it.pointer.trim().startsWith("corpus:")
        ? it.pointer.trim()
        : buildCorpusPointer(host, sessionId, loc, part);
    chunkBySegId.set(segId, { segmentId: segId, host, sessionId, loc, part, pointer });
  }
  if (chunkBySegId.size === 0) return [];

  const out: CorpusDistillProposal[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const base = normalizeProposalBase(obj);
    if (!base) continue;

    const rawSegIds: unknown[] = Array.isArray(obj.segmentIds)
      ? obj.segmentIds
      : obj.segmentId !== undefined
        ? [obj.segmentId]
        : [];
    const validSegIds: number[] = [];
    const seenSeg = new Set<number>();
    for (const candidate of rawSegIds) {
      const n = Number(candidate);
      if (!Number.isInteger(n) || !chunkBySegId.has(n) || seenSeg.has(n)) continue;
      seenSeg.add(n);
      validSegIds.push(n);
    }
    // Strict provenance guard: reject proposals without any real in-chunk `segmentId`!
    if (validSegIds.length === 0) continue;

    const sourceRefs = validSegIds.map((segId) => {
      const info = chunkBySegId.get(segId)!;
      return {
        kind: "corpus_segment" as const,
        id: String(segId),
        pointer: info.pointer,
      };
    });
    out.push({
      ...base,
      segmentIds: validSegIds,
      sourceRefs,
    });
  }
  return out;
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const safeSize = Math.max(1, Math.floor(size));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    chunks.push(items.slice(i, i + safeSize));
  }
  return chunks;
}

function formatCorpusItemLabel(chunk: ReadonlyArray<Record<string, unknown>>): string {
  const first = chunk[0];
  if (!first) return "正在准备分析样本…";
  const segId = first.segmentId !== undefined ? `#${String(first.segmentId)}` : "语料段";
  const excerpt = typeof first.excerpt === "string" ? first.excerpt.replace(/\s+/g, " ").trim().slice(0, 32) : "";
  const prefix = excerpt ? `${segId}「${excerpt}${excerpt.length >= 32 ? "…" : ""}」` : segId;
  return chunk.length > 1 ? `${prefix} 等 ${chunk.length} 段语料` : prefix;
}

function normalizeClassifications(
  raw: unknown,
  chunk: ReadonlyArray<Record<string, unknown>>,
): ReadonlyArray<{ readonly docId: string; readonly category: string; readonly summary: string }> {
  const validDocIds = new Set(chunk.map((it) => String(it.docId ?? "")).filter(Boolean));
  const byDocId = new Map<string, { readonly docId: string; readonly category: string; readonly summary: string }>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const docId = typeof obj.docId === "string" ? obj.docId.trim() : "";
      if (!docId || !validDocIds.has(docId)) continue;
      const category = typeof obj.category === "string" && obj.category.trim() ? obj.category.trim().slice(0, 40) : "未分类";
      const summary = typeof obj.summary === "string" ? obj.summary.trim().slice(0, 260) : "";
      byDocId.set(docId, { docId, category, summary });
    }
  }
  // Ensure every doc in chunk gets a meta entry so cursor/resumption never stalls on an omitted doc
  for (const it of chunk) {
    const docId = String(it.docId ?? "");
    if (docId && !byDocId.has(docId)) {
      byDocId.set(docId, {
        docId,
        category: "未分类",
        summary: typeof it.title === "string" ? it.title.slice(0, 120) : "",
      });
    }
  }
  return [...byDocId.values()];
}

function normalizeTriageVerdicts(
  raw: unknown,
  chunk: ReadonlyArray<Record<string, unknown>>,
): ReadonlyArray<{
  readonly segmentId: number;
  readonly verdict: "high_value" | "junk" | "skip";
  readonly reason: string;
}> {
  const validSegIds = new Set(chunk.map((it) => Number(it.segmentId)).filter((n) => Number.isFinite(n)));
  const bySegId = new Map<
    number,
    { readonly segmentId: number; readonly verdict: "high_value" | "junk" | "skip"; readonly reason: string }
  >();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const segId = Number(obj.segmentId);
      if (!Number.isFinite(segId) || !validSegIds.has(segId)) continue;
      const rawVerdict = typeof obj.verdict === "string" ? obj.verdict.trim() : "skip";
      const verdict = (rawVerdict === "high_value" || rawVerdict === "junk" ? rawVerdict : "skip") as
        | "high_value"
        | "junk"
        | "skip";
      const reason = typeof obj.reason === "string" ? obj.reason.trim().slice(0, 200) : "";
      bySegId.set(segId, { segmentId: Math.floor(segId), verdict, reason });
    }
  }
  for (const it of chunk) {
    const segId = Number(it.segmentId);
    if (Number.isFinite(segId) && !bySegId.has(segId)) {
      bySegId.set(segId, { segmentId: Math.floor(segId), verdict: "skip", reason: "模型未返回明确判定，默认跳过" });
    }
  }
  return [...bySegId.values()];
}

const VAULT_ANALYSIS_HANDLER: AnalysisGroupHandler<void, void> = {
  groupKind: "vault_analysis",
  preferredModelKinds: ["distill", "extract", "review"],
  defaultChunkSize: 2,
  formatItemLabel(chunk) {
    const first = chunk[0];
    if (!first) return "正在准备分析样本…";
    const rel = typeof first.relPath === "string" && first.relPath.trim() ? first.relPath.trim() : "";
    const title = typeof first.title === "string" && first.title.trim() ? first.title.trim() : "";
    const head = rel || title || String(first.docId ?? "文档");
    return chunk.length > 1 ? `${head} 等 ${chunk.length} 篇文档` : head;
  },
  buildPrompt(chunk) {
    const docsPayload = chunk.map((it) => ({
      docId: String(it.docId ?? ""),
      relPath: String(it.relPath ?? ""),
      title: String(it.title ?? ""),
      excerpt: String(it.excerpt ?? "").slice(0, 1100),
    }));
    return {
      system: VAULT_SYSTEM_PROMPT,
      prompt: `请分析以下 ${docsPayload.length} 篇个人知识库文档，严格按 JSON 格式返回每篇的 docId/category/summary 及可选高价值 proposals：\n${JSON.stringify(docsPayload, null, 2)}`,
      maxTokens: 4096,
    };
  },
  commitChunk({ engine, batchId, chunk, parsedObj, processedCount, totalItems, currentLabel, modelUsed }) {
    const classifications = normalizeClassifications(parsedObj.classifications, chunk);
    const chunkDocRefs = chunk
      .map((it) => String(it.docId ?? "").trim())
      .filter(Boolean)
      .map((docId) => ({ kind: "vault_doc" as const, id: docId }));
    const proposals = sanitizeProposals(parsedObj.proposals, chunkDocRefs);
    return engine.updateAnalysisBatchProgress(batchId, {
      processedCount,
      phase: processedCount >= totalItems ? "reporting" : "running_llm",
      currentLabel: processedCount >= totalItems ? "正在汇总批次结果…" : currentLabel,
      modelUsed,
      classifications,
      proposals,
    });
  },
};

const CORPUS_TRIAGE_HANDLER: AnalysisGroupHandler<void, void> = {
  groupKind: "corpus_triage",
  preferredModelKinds: ["extract", "review"],
  defaultChunkSize: 6,
  formatItemLabel: formatCorpusItemLabel,
  buildPrompt(chunk) {
    const segsPayload = chunk.map((it) => ({
      segmentId: Number(it.segmentId),
      role: String(it.role ?? ""),
      occurredAt: String(it.occurredAt ?? ""),
      excerpt: String(it.excerpt ?? "").slice(0, 360),
    }));
    return {
      system: CORPUS_TRIAGE_SYSTEM_PROMPT,
      prompt: `请对以下 ${segsPayload.length} 条历史对话片段执行一阶粗筛，严格按 JSON 格式为每条 segmentId 输出 verdict (high_value|junk|skip) 与 25 字以内中文 reason：\n${JSON.stringify(segsPayload, null, 2)}`,
      maxTokens: 4096,
    };
  },
  commitChunk({ engine, batchId, chunk, parsedObj, processedCount, totalItems, currentLabel, modelUsed }) {
    const triageVerdicts = normalizeTriageVerdicts(parsedObj.triageVerdicts, chunk);
    return engine.updateAnalysisBatchProgress(batchId, {
      processedCount,
      phase: processedCount >= totalItems ? "reporting" : "running_llm",
      currentLabel: processedCount >= totalItems ? "正在汇总批次结果…" : currentLabel,
      modelUsed,
      triageVerdicts,
    });
  },
};

const CORPUS_DISTILL_HANDLER: AnalysisGroupHandler<void, CorpusDistillProposal[]> = {
  groupKind: "corpus_distill",
  preferredModelKinds: ["distill", "extract", "review"],
  defaultChunkSize: 4,
  formatItemLabel: formatCorpusItemLabel,
  createAccumulator: () => [],
  buildPrompt(chunk) {
    const distillPayload = chunk.map((it) => ({
      segmentId: Number(it.segmentId),
      host: String(it.host ?? ""),
      sessionId: String(it.sessionId ?? ""),
      loc: String(it.loc ?? ""),
      role: String(it.role ?? ""),
      occurredAt: String(it.occurredAt ?? ""),
      triageReason: String(it.triageReason ?? ""),
      excerpt: String(it.text ?? it.excerpt ?? "").slice(0, 1000),
    }));
    return {
      system: CORPUS_DISTILL_SYSTEM_PROMPT,
      prompt: `请对以下 ${distillPayload.length} 条高价值历史对话片段进行二阶深炼，提炼真正可复用的候选经验提案（每条必须附带 segmentIds 数组引用真实输入 segmentId）：\n${JSON.stringify(distillPayload, null, 2)}`,
      maxTokens: 4096,
    };
  },
  commitChunk({ engine, batchId, chunk, parsedObj, processedCount, totalItems, currentLabel, modelUsed, acc }) {
    const validatedDistill = sanitizeDistillProposals(parsedObj.proposals, chunk);
    acc.push(...validatedDistill);
    return engine.updateAnalysisBatchProgress(batchId, {
      processedCount,
      phase: processedCount >= totalItems ? "reporting" : "running_llm",
      currentLabel: processedCount >= totalItems ? "正在汇总批次结果…" : currentLabel,
      modelUsed,
    });
  },
  finalizeArgs(acc) {
    return acc.length > 0 ? { proposals: acc } : {};
  },
};

export class AnalysisRunner {
  private readonly engine: EngineForWorker;
  private readonly llm: DshLlmRuntimeLike | null;
  private readonly agents: DshAgentsRuntimeLike | null;
  private readonly agentDefaultModel: DshAgentDefaultModelLike | null;
  private readonly outbox: EffectsOutbox;
  private readonly streamTimeoutMs: number;
  private readonly staleMs: number;
  private readonly handlers = new Map<string, AnalysisGroupHandler<unknown, unknown>>();
  private readonly activeRuns = new Map<
    string,
    { readonly controller: AbortController; readonly promise: Promise<AnalysisRunOutcome> }
  >();
  private disposed = false;

  constructor(deps: {
    readonly engine: EngineForWorker;
    readonly llm: DshLlmRuntimeLike | null;
    readonly agents?: DshAgentsRuntimeLike | null;
    readonly agentDefaultModel?: DshAgentDefaultModelLike | null;
    readonly outbox: EffectsOutbox;
    readonly streamTimeoutMs?: number;
    readonly staleMs?: number;
    readonly handlers?: readonly AnalysisGroupHandler<unknown, unknown>[];
  }) {
    this.engine = deps.engine;
    this.llm = deps.llm;
    this.agents = deps.agents ?? null;
    this.agentDefaultModel = deps.agentDefaultModel ?? null;
    this.outbox = deps.outbox;
    this.streamTimeoutMs =
      typeof deps.streamTimeoutMs === "number" && Number.isFinite(deps.streamTimeoutMs) && deps.streamTimeoutMs > 0
        ? deps.streamTimeoutMs
        : DEFAULT_ANALYSIS_TIMEOUT_MS;
    this.staleMs =
      typeof deps.staleMs === "number" && Number.isFinite(deps.staleMs) && deps.staleMs > 0
        ? deps.staleMs
        : STALE_RUNNING_MS;

    // Built-in strategy table (Phase C `memory_consolidate` plugs in via `registerHandler` or `deps.handlers`)
    this.registerHandler(VAULT_ANALYSIS_HANDLER as AnalysisGroupHandler<unknown, unknown>);
    this.registerHandler(CORPUS_TRIAGE_HANDLER as AnalysisGroupHandler<unknown, unknown>);
    this.registerHandler(CORPUS_DISTILL_HANDLER as AnalysisGroupHandler<unknown, unknown>);
    if (deps.handlers) {
      for (const h of deps.handlers) {
        this.registerHandler(h);
      }
    }
  }

  registerHandler(handler: AnalysisGroupHandler<unknown, unknown>): void {
    this.handlers.set(handler.groupKind, handler);
  }

  private resolveHandler(groupKind: string): AnalysisGroupHandler<unknown, unknown> {
    return (
      this.handlers.get(groupKind)
      ?? (CORPUS_DISTILL_HANDLER as AnalysisGroupHandler<unknown, unknown>)
    );
  }

  getActiveBatchIds(): ReadonlySet<string> {
    return new Set(this.activeRuns.keys());
  }

  reapStaleRunningBatches(staleMsOverride?: number): number {
    if (this.disposed) return 0;
    const res = this.engine.reapStaleAnalysisBatches(
      this.getActiveBatchIds(),
      staleMsOverride ?? this.staleMs,
    );
    return res.ok ? res.data : 0;
  }

  /**
   * Starts executing a pulled analysis batch in the background without blocking HTTP responses.
   */
  startBatch(
    batch: AnalysisBatchView,
    items: ReadonlyArray<Record<string, unknown>>,
  ): boolean {
    if (this.disposed || items.length === 0) return false;
    if (this.activeRuns.has(batch.batchId)) return true;
    void this.runBatch(batch, items).catch(() => {});
    return true;
  }

  /**
   * Awaitable execution entry point (also used directly by automated verification tests).
   */
  runBatch(
    batch: AnalysisBatchView,
    items: ReadonlyArray<Record<string, unknown>>,
  ): Promise<AnalysisRunOutcome> {
    const existing = this.activeRuns.get(batch.batchId);
    if (existing) return existing.promise;

    const controller = new AbortController();
    const promise = this.executeBatchInternal(batch, items, controller).finally(() => {
      const cur = this.activeRuns.get(batch.batchId);
      if (cur && cur.controller === controller) {
        this.activeRuns.delete(batch.batchId);
      }
    });
    this.activeRuns.set(batch.batchId, { controller, promise });
    return promise;
  }

  abortBatch(batchId: string): AnalysisAbortResult {
    const cleanId = batchId.trim();
    if (!cleanId) {
      return { ok: false, abortedLive: false, message: "批次编号不能为空" };
    }
    const active = this.activeRuns.get(cleanId);
    if (active) {
      active.controller.abort(new Error("USER_ABORTED"));
      const failed = this.engine.failAnalysisBatch(cleanId, "已由用户手动中止", undefined, "aborted");
      return {
        ok: true,
        abortedLive: true,
        batch: failed.ok ? failed.data : undefined,
      };
    }
    const failed = this.engine.failAnalysisBatch(cleanId, "已由用户手动中止", undefined, "aborted");
    if (!failed.ok) {
      return { ok: false, abortedLive: false, message: failed.message };
    }
    return { ok: true, abortedLive: false, batch: failed.data };
  }

  async waitForAll(): Promise<void> {
    const list = [...this.activeRuns.values()].map((entry) => entry.promise);
    if (list.length === 0) return;
    await Promise.allSettled(list);
  }

  /**
   * Synchronously marks every in-flight running batch owned by this runner as `aborted`
   * in SQLite and releases all still-claimed `sf_analysis_batch_items` so host restarts
   * resume immediately without waiting for stale timeout.
   */
  interruptRunningBatchesOnDispose(): number {
    const activeIds = new Set(this.activeRuns.keys());
    if (activeIds.size === 0) return 0;
    const reason = "宿主退出或插件卸载，分析批次已安全中止并释放未完成样本";
    const maybeExtended = this.engine as EngineForWorker & {
      readonly interruptRunningBatchesOnDispose?: (
        ids?: ReadonlySet<string>,
        reason?: string,
      ) => unknown;
    };
    if (typeof maybeExtended.interruptRunningBatchesOnDispose === "function") {
      try {
        const res = maybeExtended.interruptRunningBatchesOnDispose(activeIds, reason);
        if (typeof res === "number") return res;
        if (res && typeof res === "object" && "ok" in res && (res as { ok: boolean }).ok) {
          const data = (res as { data?: unknown }).data;
          if (typeof data === "number") return data;
        }
      } catch {
        // Fall through to per-batch failAnalysisBatch cleanup
      }
    }
    let count = 0;
    for (const batchId of activeIds) {
      try {
        const res = this.engine.failAnalysisBatch(batchId, reason, undefined, "aborted");
        if (res.ok) count += 1;
      } catch {
        // Best-effort cleanup if storage is already closing
      }
    }
    return count;
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.activeRuns.values()) {
      try {
        entry.controller.abort(new Error("RUNNER_DISPOSED"));
      } catch {
        // ignore
      }
    }
    this.interruptRunningBatchesOnDispose();
    this.activeRuns.clear();
  }

  private async executeBatchInternal(
    batch: AnalysisBatchView,
    items: ReadonlyArray<Record<string, unknown>>,
    controller: AbortController,
  ): Promise<AnalysisRunOutcome> {
    const batchId = batch.batchId;

    // Step 0: clean up any previously orphaned stale running batches
    this.reapStaleRunningBatches();

    if (items.length === 0) {
      const rep = this.engine.reportAnalysisBatch({ batchId, actorId: "analysis-runner" });
      if (rep.ok && rep.effects.length > 0 && !this.disposed) {
        await this.outbox.flush(rep.effects);
      }
      return { batchId, status: "done", processedCount: 0, modelUsed: "", errorMessage: null };
    }

    if (!this.llm || typeof this.llm.stream !== "function") {
      const msg = "未检测到可用 DSH 模型路由，请在「设置 → 模型与预算」配置或登录模型";
      this.engine.failAnalysisBatch(batchId, msg, 0, "failed");
      return { batchId, status: "failed", processedCount: 0, modelUsed: "", errorMessage: msg };
    }

    const handler = this.resolveHandler(batch.groupKind);
    // Stage 1 optional cognitive context prefetch BEFORE leaving SQLite (Phase C slot)
    const context = handler.prepareContext ? handler.prepareContext(this.engine, batch) : undefined;
    const acc = handler.createAccumulator ? handler.createAccumulator() : undefined;

    const route = await resolveLlmRoute({
      engine: this.engine,
      llm: this.llm,
      agentDefaultModel: this.agentDefaultModel,
      preferredKinds: handler.preferredModelKinds,
    });
    if (this.disposed || controller.signal.aborted) {
      const msg = this.disposed ? "插件已卸载，分析批次已中止" : "已由用户手动中止";
      if (!this.disposed) this.engine.failAnalysisBatch(batchId, msg, 0, "aborted");
      return { batchId, status: "aborted", processedCount: 0, modelUsed: "", errorMessage: msg };
    }
    if (!route) {
      const msg = "未检测到可用 DSH 模型路由，请在「设置 → 模型与预算」配置或登录模型";
      this.engine.failAnalysisBatch(batchId, msg, 0, "failed");
      return { batchId, status: "failed", processedCount: 0, modelUsed: "", errorMessage: msg };
    }

    const modelUsed = `${route.provider}/${route.model}`;
    const startedAt = batch.startedAt ?? nowIso();
    const queue = chunkArray(items, handler.defaultChunkSize);
    let processedCount = 0;

    while (queue.length > 0) {
      const chunk = queue.shift()!;
      if (this.disposed || controller.signal.aborted) {
        const msg = this.disposed ? "插件已卸载，分析批次已中止" : "已由用户手动中止";
        if (!this.disposed) this.engine.failAnalysisBatch(batchId, msg, processedCount, "aborted");
        return { batchId, status: "aborted", processedCount, modelUsed, errorMessage: msg };
      }

      const currentLabel = handler.formatItemLabel(chunk);
      // Stage 1: short sync progress update BEFORE leaving SQLite
      const progStart = this.engine.updateAnalysisBatchProgress(batchId, {
        processedCount,
        phase: "running_llm",
        currentLabel,
        modelUsed,
        startedAt,
        errorMessage: null,
      });
      if (progStart.ok && progStart.data.status !== "running") {
        return {
          batchId,
          status: progStart.data.phase === "aborted" ? "aborted" : "failed",
          processedCount,
          modelUsed,
          errorMessage: progStart.data.errorMessage ?? "分析批次已被外部中止",
        };
      }
      if (progStart.ok && progStart.effects.length > 0 && !this.disposed) {
        await this.outbox.flush(progStart.effects);
      }

      // Stage 2: async LLM streaming OUTSIDE SQLite
      const { system, prompt, maxTokens } = handler.buildPrompt(chunk, context);
      const streamRes = await streamLlmText(
        { llm: this.llm, agents: this.agents },
        {
          provider: route.provider,
          model: route.model,
          system,
          prompt,
          signal: controller.signal,
          timeoutMs: this.streamTimeoutMs,
          maxTokens,
          defaultFinishErrorMsg: "模型返回错误终止",
          defaultStreamErrorMsg: "模型流式响应异常",
        },
      );

      if (this.disposed || controller.signal.aborted || streamRes.finishKind === "aborted") {
        const msg = this.disposed ? "插件已卸载，分析批次已中止" : "已由用户手动中止";
        if (!this.disposed) this.engine.failAnalysisBatch(batchId, msg, processedCount, "aborted");
        return { batchId, status: "aborted", processedCount, modelUsed, errorMessage: msg };
      }

      const parsedObj = streamRes.ok ? extractJsonObject(streamRes.text) : null;
      const hitMaxTokens = !streamRes.ok && streamRes.finishKind === "max-tokens";
      const hitTruncatedJson = streamRes.ok && !parsedObj;

      // Self-healing auto-halving retry: when multi-item chunk hits max-tokens or truncated JSON,
      // split into left + right halves (e.g. 6 -> 3+3 -> 2+1 -> 1) instead of failing the whole batch!
      if ((hitMaxTokens || hitTruncatedJson) && chunk.length > 1) {
        const mid = Math.ceil(chunk.length / 2);
        const left = chunk.slice(0, mid);
        const right = chunk.slice(mid);
        queue.unshift(left, right);
        if (this.disposed || controller.signal.aborted) {
          const msg = this.disposed ? "插件已卸载，分析批次已中止" : "已由用户手动中止";
          if (!this.disposed) this.engine.failAnalysisBatch(batchId, msg, processedCount, "aborted");
          return { batchId, status: "aborted", processedCount, modelUsed, errorMessage: msg };
        }
        const splitProg = this.engine.updateAnalysisBatchProgress(batchId, {
          processedCount,
          phase: "running_llm",
          currentLabel: `单组输出偏长，已自动拆小重试（${left.length}+${right.length}）…`,
          modelUsed,
          errorMessage: null,
        });
        if (splitProg.ok && splitProg.effects.length > 0 && !this.disposed) {
          await this.outbox.flush(splitProg.effects);
        }
        continue;
      }

      if (!streamRes.ok) {
        if (this.disposed || controller.signal.aborted) {
          const msg = this.disposed ? "插件已卸载，分析批次已中止" : "已由用户手动中止";
          if (!this.disposed) this.engine.failAnalysisBatch(batchId, msg, processedCount, "aborted");
          return { batchId, status: "aborted", processedCount, modelUsed, errorMessage: msg };
        }
        const errDetail = streamRes.timedOut
          ? `模型调用超时（>${Math.round(this.streamTimeoutMs / 1000)} 秒）`
          : (streamRes.errorMsg ?? streamRes.finishKind);
        const errText = hitMaxTokens
          ? `单条样本模型输出仍达上限（${modelUsed}，maxTokens=${maxTokens}），建议在「设置 → 模型与预算」为该用途切换非长思考快速模型`
          : `模型调用失败（${modelUsed}）：${errDetail}`;
        this.engine.failAnalysisBatch(batchId, errText, processedCount, "failed");
        return { batchId, status: "failed", processedCount, modelUsed, errorMessage: errText };
      }

      if (!parsedObj) {
        if (this.disposed || controller.signal.aborted) {
          const msg = this.disposed ? "插件已卸载，分析批次已中止" : "已由用户手动中止";
          if (!this.disposed) this.engine.failAnalysisBatch(batchId, msg, processedCount, "aborted");
          return { batchId, status: "aborted", processedCount, modelUsed, errorMessage: msg };
        }
        const errText = `模型输出无法解析为结构化 JSON（${modelUsed}），已保留前 ${processedCount} 条进度，请重试或切换模型`;
        this.engine.failAnalysisBatch(batchId, errText, processedCount, "failed");
        return { batchId, status: "failed", processedCount, modelUsed, errorMessage: errText };
      }

      // Stage 3: incremental sync DB commit for this chunk (re-check abort before writing!)
      if (this.disposed || controller.signal.aborted) {
        const msg = this.disposed ? "插件已卸载，分析批次已中止" : "已由用户手动中止";
        if (!this.disposed) this.engine.failAnalysisBatch(batchId, msg, processedCount, "aborted");
        return { batchId, status: "aborted", processedCount, modelUsed, errorMessage: msg };
      }

      processedCount += chunk.length;
      const progRes = handler.commitChunk({
        engine: this.engine,
        batchId,
        chunk,
        parsedObj,
        processedCount,
        totalItems: items.length,
        currentLabel,
        modelUsed,
        acc,
      });
      if (progRes.ok && progRes.data.status !== "running") {
        return {
          batchId,
          status: progRes.data.phase === "aborted" ? "aborted" : "failed",
          processedCount,
          modelUsed,
          errorMessage: progRes.data.errorMessage ?? "分析批次已被中止",
        };
      }
      if (progRes.ok && progRes.effects.length > 0 && !this.disposed) {
        await this.outbox.flush(progRes.effects);
      }
    }

    // Final race guard right before committing `status='done'` via `reportAnalysisBatch`!
    if (this.disposed || controller.signal.aborted) {
      const msg = this.disposed ? "插件已卸载，分析批次已中止" : "已由用户手动中止";
      if (!this.disposed) this.engine.failAnalysisBatch(batchId, msg, processedCount, "aborted");
      return { batchId, status: "aborted", processedCount, modelUsed, errorMessage: msg };
    }

    // Finalize batch status -> 'done' and emit `analysis.batch_reported` event
    const extraFinalize = handler.finalizeArgs ? handler.finalizeArgs(acc) : {};
    const finalized = this.engine.reportAnalysisBatch({
      batchId,
      ...extraFinalize,
      actorId: `analysis-runner:${modelUsed}`,
    });
    if (!finalized.ok) {
      if (finalized.code === "BATCH_STATE_CONFLICT") {
        return {
          batchId,
          status: controller.signal.aborted || this.disposed ? "aborted" : "failed",
          processedCount,
          modelUsed,
          errorMessage: finalized.message,
        };
      }
      this.engine.failAnalysisBatch(batchId, finalized.message, processedCount, "failed");
      return { batchId, status: "failed", processedCount, modelUsed, errorMessage: finalized.message };
    }
    if (finalized.effects.length > 0 && !this.disposed) {
      await this.outbox.flush(finalized.effects);
    }
    return { batchId, status: "done", processedCount, modelUsed, errorMessage: null };
  }
}
