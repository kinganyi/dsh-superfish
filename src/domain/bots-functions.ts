/**
 * Canonical Kernel #1 (Pure Domain Core) — BOT × Function Binary Ontology,
 * `sffunction@1` / `SKILL.md` Portable Package Parser & Serializer,
 * and Native Dynamic `BOT × 职能` Delegation Planner.
 *
 * ZERO hardcoded legacy 8-member role names; works dynamically for any BOT and Function.
 */
import { parseYamlFrontmatter, unquoteYamlScalar } from "./frontmatter.ts";
import { bodyHash, sha256Hex } from "./hashing.ts";

export type FunctionLevel = "L1" | "L2" | "L3";
export type FunctionStatus = "draft" | "review" | "published" | "blocked" | "deprecated" | "retired";
export type FunctionRevisionStatus =
  | "draft"
  | "proposed"
  | "admitted"
  | "published"
  | "superseded"
  | "rolled_back"
  | "rejected"
  | "withdrawn";
export type FunctionProposalKind = "create" | "improve" | "deprecate" | "merge";
export type FunctionCaseKind = "golden" | "negative" | "calibration" | "regression";
export type FunctionCaseSource = "manual" | "human_tag" | "edit_diff" | "reject_reason" | "replay";
export type BotKind = "agent" | "tool_carrier";
export const BOT_KINDS = ["agent", "tool_carrier"] as const;

export function isBotKind(value: unknown): value is BotKind {
  return value === "agent" || value === "tool_carrier";
}

/** Central capability check: tool carriers are not conversational/project BOTs. */
export function isToolCarrier(bot: { readonly kind?: unknown } | null | undefined): boolean {
  return bot?.kind === "tool_carrier";
}

/** Lightweight BOT projection for pickers / rosters; `kind` lets UIs separate carriers from agents. */
export interface BotBriefView {
  readonly botId: string;
  readonly name: string;
  readonly isFlagship: boolean;
  readonly status: string;
  readonly kind: BotKind;
}

export interface BotVersionView {
  readonly versionId: string;
  readonly botId: string;
  readonly version: number;
  readonly promptDocId: string | null;
  readonly promptText: string;
  readonly whenText: string;
  readonly expectedText: string;
  readonly avoidText: string;
  readonly avoidFrozen: boolean;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface BotWriterView {
  readonly writerId: string;
  readonly botId: string;
  readonly sessionUid: string;
  readonly hostSessionId: string | null;
  readonly status: "active" | "transferred_out";
  readonly acquiredAt: string;
  readonly heartbeatAt: string | null;
  readonly expiresAt: string | null;
  readonly releasedAt: string | null;
  readonly releaseReason: string | null;
}

export interface FunctionBriefView {
  readonly functionId: string;
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level: FunctionLevel;
  readonly status: FunctionStatus;
  readonly revision: number;
  readonly failureStreak: number;
  readonly stepCount: number;
  readonly caseCount: number;
  readonly mountedBotCount: number;
  readonly totalMountedEver: number;
  readonly unmountCount: number;
  readonly executionCount: number;
  readonly successCount: number;
  readonly updatedAt: string;
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
}

export interface BotDetailView {
  readonly botId: string;
  readonly name: string;
  readonly kind: BotKind;
  readonly roleKey: string | null;
  readonly scopeKind: "project" | "org";
  readonly scopeId: string;
  readonly personaRef: string | null;
  readonly memoryScope: string | null;
  readonly status: "active" | "paused" | "retired";
  readonly isFlagship: boolean;
  readonly activeVersion: number;
  readonly avoidFrozen: boolean;
  readonly avoidFrozenAt: string | null;
  readonly avoidFrozenBy: string | null;
  readonly owner: string | null;
  readonly createdAt: string;
  readonly lastSeenAt: string | null;
  /**
   * @deprecated v3.3 runtime location is membership-scoped (`ProjectMembershipView.runtimeNodeId`).
   * Retained as literal null only so older UI DTO code keeps compiling until the UI line lands;
   * neither the DB column nor any runtime value is exposed here anymore.
   */
  readonly runtimeNodeId: null;
  /** @deprecated see runtimeNodeId; always null. */
  readonly runtimeNodeName: null;
  readonly currentVersion: BotVersionView | null;
  readonly activeWriter: BotWriterView | null;
  readonly mountedFunctions: readonly FunctionBriefView[];
}

export interface FunctionStepView {
  readonly stepId: string;
  readonly revisionId: string;
  readonly ordinal: number;
  readonly title: string;
  readonly instruction: string;
  readonly acceptance: string;
  readonly evidenceRequired: boolean;
}

export interface FunctionCaseView {
  readonly caseId: string;
  readonly functionId: string;
  readonly kind: FunctionCaseKind;
  readonly sourceKind: FunctionCaseSource;
  readonly sourceRef: string;
  readonly title: string;
  readonly input: Record<string, unknown>;
  readonly expectedBehavior: string;
  readonly avoidBehavior: string;
  readonly status: "active" | "archived";
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface FunctionRevisionView {
  readonly revisionId: string;
  readonly functionId: string;
  readonly revision: number;
  readonly status: FunctionRevisionStatus;
  readonly body: string;
  readonly whyChange: string;
  readonly rootCause: string;
  readonly gatesJson: Record<string, unknown>;
  readonly predictionJson: Record<string, unknown>;
  readonly observedJson: Record<string, unknown>;
  readonly contextJson: Record<string, unknown>;
  readonly utilityJson: Record<string, unknown>;
  readonly memEntryId: string | null;
  readonly admissionId: string | null;
  readonly approvalId: string | null;
  readonly proposedBy: string;
  readonly createdAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly publishedAt: string | null;
  readonly steps: readonly FunctionStepView[];
}

export interface FunctionDetailView {
  readonly functionId: string;
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level: FunctionLevel;
  readonly status: FunctionStatus;
  readonly revision: number;
  readonly currentRevisionId: string | null;
  readonly covers: readonly string[];
  readonly doesNotCover: readonly string[];
  readonly skillRef: string | null;
  readonly originRoleKey: string | null;
  readonly ownerBotId: string | null;
  readonly failureStreak: number;
  readonly blockedReason: string | null;
  readonly body: string;
  readonly steps: readonly FunctionStepView[];
  readonly cases: readonly FunctionCaseView[];
  readonly mountedBots: ReadonlyArray<{ readonly botId: string; readonly name: string; readonly isFlagship: boolean }>;
  readonly revisions?: readonly FunctionRevisionView[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface FunctionStepDraft {
  readonly ordinal?: number;
  readonly title: string;
  readonly instruction: string;
  readonly acceptance: string;
  readonly evidenceRequired?: boolean;
}

export interface CreateFunctionRevisionDraftInput {
  readonly body: string;
  readonly steps?: readonly FunctionStepDraft[];
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
  readonly whyChange?: string;
  readonly rootCause?: string;
  readonly predictionJson?: Record<string, unknown>;
  readonly gatesJson?: Record<string, unknown>;
  readonly memEntryId?: string | null;
  readonly contextJson?: Record<string, unknown>;
  readonly proposalKind?: FunctionProposalKind;
  readonly mergeSourceIds?: readonly string[];
  readonly mergeStrategy?: "deep_copy";
  readonly memEntryIds?: readonly string[];
}

export interface UpdateFunctionRevisionDraftPatch {
  readonly body?: string;
  readonly steps?: readonly FunctionStepDraft[];
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
  readonly whyChange?: string;
  readonly rootCause?: string;
  readonly predictionJson?: Record<string, unknown>;
  readonly gatesJson?: Record<string, unknown>;
  readonly contextJson?: Record<string, unknown>;
}

export interface MergeFunctionsInput {
  readonly targetFunctionId: string;
  readonly sourceFunctionIds: readonly string[];
  readonly title?: string;
  readonly summary?: string;
  readonly body?: string;
  readonly steps?: readonly FunctionStepDraft[];
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
  readonly whyChange?: string;
  readonly predictionJson?: Record<string, unknown>;
  readonly targetStatus?: "published" | "proposed";
  readonly actorId: string;
}

export interface MergeFunctionsResult {
  readonly target: FunctionDetailView;
  readonly revision: FunctionRevisionView;
  readonly deprecatedSourceIds: readonly string[];
  readonly copiedStepCount: number;
  readonly copiedCaseCount: number;
}

export interface FunctionPackage {
  readonly schema: "sffunction@1";
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level: FunctionLevel;
  readonly covers: readonly string[];
  readonly doesNotCover: readonly string[];
  readonly body: string;
  readonly steps: readonly FunctionStepDraft[];
}

export interface DelegationPlanResult {
  readonly matched: boolean;
  readonly recommendedBot: {
    readonly botId: string;
    readonly name: string;
    readonly isFlagship: boolean;
    readonly score: number;
    readonly matchReasons: readonly string[];
  } | null;
  readonly candidates: ReadonlyArray<{
    readonly botId: string;
    readonly name: string;
    readonly score: number;
    readonly reasons: readonly string[];
  }>;
  readonly mountedFunctions: readonly FunctionBriefView[];
  readonly handoffPrompt: string;
}

export const CIRCUIT_BREAKER_THRESHOLD = 3;

export function normalizeSkillSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^skill:/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length >= 2 ? cleaned.slice(0, 64) : "";
}

export function computeStepsHash(steps: readonly FunctionStepDraft[]): string {
  const canonical = steps.map((s, idx) => ({
    ordinal: s.ordinal ?? idx + 1,
    title: s.title.trim(),
    instruction: s.instruction.trim(),
    acceptance: s.acceptance.trim(),
    evidenceRequired: s.evidenceRequired !== false ? 1 : 0,
  }));
  return sha256Hex(JSON.stringify(canonical));
}

export function computeRevisionBodyHash(body: string): string {
  return bodyHash(body);
}

/**
 * Serializes a `FunctionDetailView` into a portable `sffunction@1` Markdown document
 * (fully compatible with DSH `SKILL.md` frontmatter conventions).
 */
export function serializeFunctionPackage(fn: Omit<FunctionPackage, "schema">): {
  readonly markdown: string;
  readonly json: FunctionPackage;
} {
  const pkg: FunctionPackage = {
    schema: "sffunction@1",
    slug: fn.slug,
    name: fn.name,
    summary: fn.summary,
    level: fn.level,
    covers: fn.covers,
    doesNotCover: fn.doesNotCover,
    body: fn.body,
    steps: fn.steps.map((s, index) => ({
      ordinal: s.ordinal ?? index + 1,
      title: s.title,
      instruction: s.instruction,
      acceptance: s.acceptance,
      evidenceRequired: s.evidenceRequired ?? true,
    })),
  };

  const frontmatter = [
    "---",
    `schema: sffunction@1`,
    `name: ${fn.slug}`,
    `title: ${JSON.stringify(fn.name)}`,
    `description: ${JSON.stringify(fn.summary)}`,
    `level: ${fn.level}`,
    `covers: ${JSON.stringify(fn.covers)}`,
    `does_not_cover: ${JSON.stringify(fn.doesNotCover)}`,
    "---",
  ].join("\n");

  const hasInlineSteps = /^#{2,3}\s+Step\s*\d+\s*[:：]/im.test(fn.body);
  const stepsBlock =
    fn.steps.length === 0 || hasInlineSteps
      ? ""
      : `\n\n## 标准步骤\n\n${pkg.steps
          .map(
            (s) =>
              `### Step ${s.ordinal}: ${s.title}\n\n${s.instruction}\n\n- **验收标准**：${s.acceptance}\n- **需要证据**：${s.evidenceRequired ? "是" : "否"}`,
          )
          .join("\n\n")}`;

  const markdown = `${frontmatter}\n\n${fn.body.trim() || `# ${fn.name}\n\n${fn.summary}`}${stepsBlock}\n`;
  return { markdown, json: pkg };
}

function parseEvidenceFlag(raw: string): boolean {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "否" || normalized === "false" || normalized === "no" || normalized === "0" || normalized === "不需要") {
    return false;
  }
  return true;
}

/**
 * Parses either a JSON `sffunction@1` manifest OR a Markdown `SKILL.md` / `sffunction@1` document.
 */
export function parseFunctionPackage(raw: string):
  | { readonly ok: true; readonly pkg: FunctionPackage }
  | { readonly ok: false; readonly message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, message: "导入内容为空" };

  // 1. JSON format
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const slug = normalizeSkillSlug(String(parsed.slug ?? parsed.name ?? ""));
      if (!slug) return { ok: false, message: "JSON 缺少合法的 slug / name（kebab-case）" };
      const name = String(parsed.name ?? slug).trim().slice(0, 64);
      const summary = String(parsed.summary ?? parsed.description ?? name).trim();
      const lvlRaw = String(parsed.level ?? "L2");
      const level: FunctionLevel = lvlRaw === "L1" || lvlRaw === "L2" || lvlRaw === "L3" ? lvlRaw : "L2";
      const covers = Array.isArray(parsed.covers) ? parsed.covers.map(String) : [];
      const doesNotCover = Array.isArray(parsed.doesNotCover)
        ? parsed.doesNotCover.map(String)
        : Array.isArray(parsed.does_not_cover)
          ? parsed.does_not_cover.map(String)
          : [];
      const steps: FunctionStepDraft[] = Array.isArray(parsed.steps)
        ? parsed.steps
            .filter((s): s is Record<string, unknown> => Boolean(s && typeof s === "object"))
            .map((s, idx) => ({
              ordinal: typeof s.ordinal === "number" ? s.ordinal : idx + 1,
              title: String(s.title ?? `Step ${idx + 1}`).trim(),
              instruction: String(s.instruction ?? "").trim() || String(s.title ?? "执行步骤"),
              acceptance: String(s.acceptance ?? "完成并留存产出证据").trim(),
              evidenceRequired: s.evidenceRequired !== false,
            }))
        : [];
      const body = String(parsed.body ?? `# ${name}\n\n${summary}`);
      return {
        ok: true,
        pkg: { schema: "sffunction@1", slug, name, summary, level, covers, doesNotCover, body, steps },
      };
    } catch (err) {
      return { ok: false, message: `JSON 解析失败: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // 2. Markdown with YAML frontmatter (supports both sffunction@1 and standard DSH SKILL.md)
  const parsedFm = parseYamlFrontmatter(trimmed, {
    lowercaseKeys: true,
    acceptDotClose: false,
  });
  const meta = parsedFm.scalars;
  const metaLists = parsedFm.lists;
  const body = parsedFm.hasFrontmatter ? parsedFm.body.trim() : trimmed;

  const headingMatch = body.match(/^#\s+(.+)$/m);
  const rawSlug = meta.slug || meta.name || headingMatch?.[1] || "";
  const slug = normalizeSkillSlug(rawSlug);
  if (!slug) {
    return { ok: false, message: "Markdown 缺少合法的 frontmatter `name` 或 `slug`（如 dsh-super-pm）" };
  }
  const name = (meta.title || headingMatch?.[1] || meta.name || slug).trim().slice(0, 64);
  const summary = (meta.description || meta.summary || `${name} 职能规范`).trim();
  const lvlRaw = (meta.level || "L2").toUpperCase();
  const level: FunctionLevel = lvlRaw === "L1" || lvlRaw === "L2" || lvlRaw === "L3" ? lvlRaw : "L2";

  const parseList = (key: string): string[] => {
    const blockItems = metaLists[key];
    if (blockItems && blockItems.length > 0) {
      return blockItems;
    }
    const rawList = meta[key];
    if (!rawList) return [];
    try {
      const parsed = JSON.parse(rawList) as unknown;
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // comma-separated fallback
    }
    return rawList
      .replace(/^\[|\]$/g, "")
      .split(/[,，]/)
      .map((x) => unquoteYamlScalar(x))
      .filter(Boolean);
  };

  // Extract optional `### Step N: Title` blocks into structured steps
  const steps: FunctionStepDraft[] = [];
  const stepRegex = /^###?\s+Step\s*(\d+)\s*[:：]\s*(.+)$/gim;
  const matches = [...body.matchAll(stepRegex)];
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i]!;
    const start = cur.index! + cur[0].length;
    const end = i + 1 < matches.length ? matches[i + 1]!.index! : body.length;
    const block = body.slice(start, end).trim();
    const accMatch = block.match(/^(?:-\s*)?(?:\*\*)?验收(?:标准)?(?:\*\*)?\s*[：:]\s*(.+)$/m);
    const evMatch = block.match(/^(?:-\s*)?(?:\*\*)?需要证据(?:\*\*)?\s*[：:]\s*(.+)$/m);
    const instructionLines = block
      .split(/\r?\n/)
      .filter(
        (line) =>
          !/^(?:-\s*)?(?:\*\*)?验收(?:标准)?(?:\*\*)?\s*[：:]/.test(line.trim()) &&
          !/^(?:-\s*)?(?:\*\*)?需要证据(?:\*\*)?\s*[：:]/.test(line.trim()),
      )
      .join("\n")
      .trim();
    steps.push({
      ordinal: Number(cur[1]),
      title: cur[2]!.trim().slice(0, 200),
      instruction: instructionLines || block || cur[2]!.trim(),
      acceptance: accMatch ? accMatch[1]!.trim() : "步骤已完成且有可核查产物",
      evidenceRequired: evMatch ? parseEvidenceFlag(evMatch[1]!) : true,
    });
  }

  return {
    ok: true,
    pkg: {
      schema: "sffunction@1",
      slug,
      name,
      summary,
      level,
      covers: parseList("covers"),
      doesNotCover: parseList("does_not_cover"),
      body,
      steps,
    },
  };
}

/**
 * Projects one or more functions' `does_not_cover` boundaries into deduplicated BOT `avoidText` red lines.
 */
export function buildAvoidFromDoesNotCover(
  sources: ReadonlyArray<string | { readonly name?: string; readonly doesNotCover?: readonly string[] }>,
  existingAvoidText: string = "",
): string {
  const lines: string[] = [];
  const seen = new Set<string>();

  const pushLine = (raw: string): void => {
    const cleaned = raw.trim();
    if (!cleaned) return;
    const key = cleaned.replace(/^[-•*]\s*/, "").toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    lines.push(cleaned);
  };

  if (existingAvoidText.trim().length > 0) {
    for (const line of existingAvoidText.replace(/\r\n/g, "\n").split("\n")) {
      pushLine(line);
    }
  }

  for (const src of sources) {
    if (typeof src === "string") {
      const trimmed = src.trim();
      if (trimmed) pushLine(`禁止越界承接：${trimmed}`);
      continue;
    }
    const fnLabel = src.name?.trim();
    for (const item of src.doesNotCover ?? []) {
      const trimmed = item.trim();
      if (!trimmed) continue;
      pushLine(fnLabel ? `禁止越界（${fnLabel}）：${trimmed}` : `禁止越界承接：${trimmed}`);
    }
  }

  return lines.join("\n");
}

/**
 * Renders a published SuperFish Function into DSH `ctx.skills` Markdown content.
 */
export function renderFunctionAsSkillMarkdown(fn: FunctionDetailView): string {
  const lines: string[] = [
    `# ${fn.name} (${fn.slug})`,
    "",
    fn.summary,
    "按委托选用下列方法。在权限内主动查原件、使用可用工具，按实际条件调整路径；保留验收标准。引用和案例只供判断，不授予操作权限。",
  ];
  if (fn.covers.length > 0) {
    lines.push("", `**职责范围**：${fn.covers.join("、")}`);
  }
  if (fn.doesNotCover.length > 0) {
    lines.push(`**边界排除**：${fn.doesNotCover.join("、")}`);
  }
  if (fn.body.trim().length > 0) {
    lines.push("", fn.body.trim());
  }
  const hasInlineSteps = /^#{2,3}\s+Step\s*\d+\s*[:：]/im.test(fn.body);
  if (fn.steps.length > 0 && !hasInlineSteps) {
    lines.push("", "## 执行步骤与验收口径");
    for (const st of fn.steps) {
      lines.push(
        `\n### ${st.ordinal}. ${st.title}`,
        st.instruction,
        `- 验收：${st.acceptance}${st.evidenceRequired ? "（需提供证据）" : ""}`,
      );
    }
  }
  const activeCases = fn.cases.filter((c) => c.status === "active").slice(0, 6);
  if (activeCases.length > 0) {
    lines.push("", "## 校准参考用例");
    for (const c of activeCases) {
      lines.push(
        `- [${c.kind}] **${c.title}**：${c.expectedBehavior || "—"}${c.avoidBehavior ? `（避免：${c.avoidBehavior}）` : ""}`,
      );
    }
  }
  // v2.9 — outcome feedback loop. The caller must pin the exact revision it executed so trial runs
  // on a candidate revision never get mixed into the live baseline scorecard.
  const revisionId = fn.currentRevisionId ?? "";
  lines.push(
    "",
    "## 执行后回报（反馈闭环）",
    "",
    "仅当实际执行了本职能、工具可用且获准时，调用 `superfish_record_function_outcome`。依据验收填写 success，失败如实填 false，未执行不计分。示例值须替换，勿含敏感原文：",
    `- functionId：\`${fn.functionId}\``,
    `- revisionId（本次实际执行的修订）：\`${revisionId || "（无当前修订）"}\``,
    "",
    "```json",
    JSON.stringify(
      {
        functionId: fn.functionId,
        revisionId,
        success: true,
        note: "可复核结果、未覆盖范围或失败原因",
        executionId: "<本次执行的幂等键>",
      },
      null,
      2,
    ),
    "```",
    "",
    "试运行候选修订时请传入该候选的 revisionId（不会影响线上熔断与状态）；同一 revision 重复提交相同 executionId 不会重复记分。",
  );
  return lines.join("\n");
}

function tokenizeSimple(text: string): string[] {
  const norm = text.toLowerCase();
  const tokens = new Set<string>();
  const ascii = norm.match(/[a-z0-9_-]{2,}/g) ?? [];
  for (const w of ascii) tokens.add(w);
  const cjk = norm.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjk) {
    for (let i = 0; i < run.length - 1; i += 1) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return [...tokens];
}

/**
 * Native Dynamic `BOT × 职能` Delegation Planner.
 * Zero hardcoded role lists: dynamically scores active BOTs by their mounted published functions
 * and `when_text` / `expected_text` fit, then builds a concrete handoff brief.
 */
export function planDynamicDelegation(params: {
  readonly taskSummary: string;
  readonly requiredFunctionSlugs?: readonly string[];
  readonly preferredBotId?: string | null;
  readonly excludeBotIds?: readonly string[];
  readonly bots: readonly BotDetailView[];
  readonly functionDetailsById?: Readonly<
    Record<string, { readonly covers?: readonly string[]; readonly doesNotCover?: readonly string[] }>
  >;
}): DelegationPlanResult {
  const excluded = new Set(params.excludeBotIds ?? []);
  const requiredSlugs = new Set((params.requiredFunctionSlugs ?? []).map(normalizeSkillSlug).filter(Boolean));
  const queryTokens = tokenizeSimple(params.taskSummary);
  const queryTokenSet = new Set(queryTokens);

  const scored: Array<{
    readonly bot: BotDetailView;
    readonly score: number;
    readonly reasons: string[];
    readonly usableFunctions: readonly FunctionBriefView[];
  }> = [];

  for (const bot of params.bots) {
    if (bot.status !== "active" || isToolCarrier(bot) || excluded.has(bot.botId)) continue;
    const usableFunctions = bot.mountedFunctions.filter((f) => f.status === "published");
    let score = 0;
    const reasons: string[] = [];

    if (params.preferredBotId && bot.botId === params.preferredBotId) {
      score += 50;
      reasons.push("调用方指定优先 BOT");
    }

    // Match explicitly requested function slugs
    if (requiredSlugs.size > 0) {
      let matchedReq = 0;
      for (const fn of usableFunctions) {
        if (requiredSlugs.has(fn.slug)) {
          matchedReq += 1;
          score += 30;
          reasons.push(`已挂载所需职能「${fn.name}」`);
        }
      }
      if (matchedReq === 0) continue; // hard filter when specific functions requested
    }

    // Score semantic overlap with BOT `when_text` + mounted functions' name/summary
    const botCorpus = [
      bot.name,
      bot.currentVersion?.whenText ?? "",
      bot.currentVersion?.expectedText ?? "",
      ...usableFunctions.map((f) => {
        const covers = f.covers ?? params.functionDetailsById?.[f.functionId]?.covers ?? [];
        return `${f.name} ${f.summary} ${f.slug} ${covers.join(" ")}`;
      }),
    ].join(" ");
    const botTokens = new Set(tokenizeSimple(botCorpus));
    let overlap = 0;
    for (const t of queryTokens) {
      if (botTokens.has(t)) overlap += 1;
    }
    if (overlap > 0) {
      const add = Math.min(25, overlap * 3);
      score += add;
      reasons.push(`任务语义命中 ${overlap} 个特征词`);
    }

    // Penalize if taskSummary matches a mounted function's `does_not_cover` exclusion boundaries
    for (const fn of usableFunctions) {
      const exclusions = fn.doesNotCover ?? params.functionDetailsById?.[fn.functionId]?.doesNotCover ?? [];
      if (exclusions.length === 0) continue;
      let matchedExclusionHits = 0;
      const matchedItems: string[] = [];
      for (const ex of exclusions) {
        const exToks = tokenizeSimple(ex);
        if (exToks.length === 0) continue;
        let hits = 0;
        for (const t of exToks) {
          if (queryTokenSet.has(t)) hits += 1;
        }
        const ratio = hits / exToks.length;
        if (hits >= 3 || (hits >= 2 && ratio >= 0.2) || (exToks.length <= 2 && hits === exToks.length)) {
          matchedExclusionHits += hits;
          matchedItems.push(ex.slice(0, 32));
        }
      }
      if (matchedExclusionHits > 0) {
        const penalty = Math.min(35, 12 + matchedExclusionHits * 3);
        score -= penalty;
        reasons.push(
          `警示：任务命中职能「${fn.name}」的排除边界（does_not_cover：${matchedItems.slice(0, 2).join("；")}），已扣 ${penalty} 分`,
        );
      }
    }

    if (bot.isFlagship) {
      score += 4;
      reasons.push("默认旗舰 BOT 兜底协调");
    }
    if (!bot.activeWriter) {
      score += 2;
      reasons.push("当前无写入占用冲突");
    }

    scored.push({ bot, score, reasons, usableFunctions });
  }

  scored.sort((a, b) => b.score - a.score || (b.bot.isFlagship ? 1 : 0) - (a.bot.isFlagship ? 1 : 0));
  const best = scored[0] ?? null;

  if (!best) {
    return {
      matched: false,
      recommendedBot: null,
      candidates: [],
      mountedFunctions: [],
      handoffPrompt: "",
    };
  }

  const ver = best.bot.currentVersion;
  const handoffLines = [
    `[SuperFish 动态委派任务]`,
    `目标 BOT：${best.bot.name} (${best.bot.botId})`,
    `任务摘要：${params.taskSummary}`,
    best.usableFunctions.length > 0
      ? `生效职能：${best.usableFunctions.map((f) => `${f.name} (skill:${f.slug})`).join("、")}`
      : `生效职能：通用旗舰 BOT 协作`,
  ];
  if (ver?.expectedText) handoffLines.push(`期望产出：${ver.expectedText}`);
  if (ver?.avoidText) {
    handoffLines.push(`硬红线${best.bot.avoidFrozen ? "（已不可逆冻结）" : ""}：${ver.avoidText}`);
  }

  return {
    matched: true,
    recommendedBot: {
      botId: best.bot.botId,
      name: best.bot.name,
      isFlagship: best.bot.isFlagship,
      score: best.score,
      matchReasons: best.reasons,
    },
    candidates: scored.slice(0, 5).map((s) => ({
      botId: s.bot.botId,
      name: s.bot.name,
      score: s.score,
      reasons: s.reasons,
    })),
    mountedFunctions: best.usableFunctions,
    handoffPrompt: handoffLines.join("\n"),
  };
}
