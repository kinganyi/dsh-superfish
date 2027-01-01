/**
 * Pure DTO <-> view-model mappers for the live partners / functions workshop.
 *
 * Backend truth (api-partners-functions.json):
 *  - steps only carry { ordinal, title, instruction, acceptance, evidenceRequired };
 *  - function-level criteria lives in predictionJson.criteriaSummary, prediction in
 *    predictionJson.summary;
 *  - covers / doesNotCover of a revision live in revision.contextJson;
 *  - PATCH steps rebuilds the whole table, so diff pairing aligns by ordinal.
 */
import type {
  ApiBot,
  ApiFunctionBrief,
  ApiFunctionCase,
  ApiFunctionDetail,
  ApiFunctionRevision,
  ApiFunctionStep,
  ApiPolicy,
} from "./livePartnersApi.ts";
import {
  FLAGSHIP,
  cloneDraftState,
  normalizedLines,
  snapshotFromDraft,
  type FunctionDef,
  type FunctionDraftState,
  type FunctionRevisionInfo,
  type FunctionSnapshot,
  type FunctionStatus,
  type FunctionStep,
  type FunctionTest,
  type PartnerDef,
  type PermissionState,
  type RoleId,
  type ScoreRow,
  type SealKind,
  type StepType,
} from "./model.ts";
import { FLAGSHIP_BACKDROP_FILE, ROLE_BACKDROP_FILE } from "./partnerBackdrop.ts";

export const PREDICTION_FALLBACK = "见各步骤完成标准";

interface RolePresentation {
  readonly craft: string;
  readonly seal: SealKind;
  readonly art: { readonly file: string; readonly position: string; readonly zoom: number; readonly alt: string };
  readonly defaultRole: RoleId;
}

const ART_WHALE = { file: "r2-artwork-whale-v1.webp", position: "30% 42%", zoom: 1.16, alt: "晨雾海面与蓝鲸的宽幅水彩" };
const ART_SEASIDE = { file: "r2-studio-seaside-bg.webp", position: "67% 66%", zoom: 1.2, alt: "临海书桌静物水彩" };
const ART_BOOK = { file: "r2-still-life-artbook.webp", position: "50% 45%", zoom: 1.2, alt: "书页与墨水瓶静物水彩" };

const ROLE_PRESENTATION: Readonly<Record<string, RolePresentation>> = {
  "product-manager": { craft: "罗盘与航线图", seal: "compass", art: ART_WHALE, defaultRole: "pm" },
  designer: { craft: "调色盘与棱镜", seal: "prism", art: ART_SEASIDE, defaultRole: "worker" },
  architect: { craft: "蓝图与拱桥", seal: "gear", art: ART_BOOK, defaultRole: "leader" },
  engineer: { craft: "齿轮与扳手", seal: "gear", art: ART_BOOK, defaultRole: "worker" },
  qa: { craft: "放大镜与量尺", seal: "reticle", art: ART_SEASIDE, defaultRole: "worker" },
  reviewer: { craft: "朱批与书签", seal: "quill", art: ART_BOOK, defaultRole: "worker" },
  security: { craft: "盾牌与钥匙", seal: "reticle", art: ART_WHALE, defaultRole: "worker" },
  release: { craft: "灯塔与航标", seal: "compass", art: ART_SEASIDE, defaultRole: "worker" },
  retro: { craft: "沙漏与笔记", seal: "quill", art: ART_BOOK, defaultRole: "worker" },
};

const DEFAULT_PRESENTATION: RolePresentation = {
  craft: "水彩画片与工作札记",
  seal: "compass",
  art: ART_WHALE,
  defaultRole: "worker",
};

export function rolePresentationFor(roleKey: string | null | undefined): RolePresentation {
  return (roleKey ? ROLE_PRESENTATION[roleKey] : undefined) ?? DEFAULT_PRESENTATION;
}

function shorten(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** Map one active BotDetailView to the view model. Never used for retired bots. */
export function mapBotToPartner(bot: ApiBot): PartnerDef {
  const roleKey = typeof bot.roleKey === "string" && bot.roleKey.length > 0 ? bot.roleKey : null;
  const presentation = rolePresentationFor(roleKey);
  const version = bot.currentVersion ?? null;
  const bio = (version?.profileBio ?? "").trim();
  const whenText = (version?.whenText ?? "").trim();
  const expectedText = (version?.expectedText ?? "").trim();
  const avoidText = (version?.avoidText ?? "").trim();
  const promptText = (version?.promptText ?? "").trim();
  const introSource = bio || whenText || expectedText || "这位伙伴还没有填写职责简介。";
  const taglineSource = whenText || bio || `由「${bot.name}」承担对应职责`;
  const artFile = roleKey
    ? ROLE_BACKDROP_FILE[roleKey] ?? presentation.art.file
    : bot.isFlagship
      ? FLAGSHIP_BACKDROP_FILE
      : presentation.art.file;
  return {
    id: roleKey ?? bot.botId,
    botId: bot.botId,
    name: bot.name,
    craft: presentation.craft,
    tagline: shorten(taglineSource, 60),
    intro: shorten(introSource, 180),
    focusLine: bot.isFlagship ? FLAGSHIP.functionName : "",
    seal: presentation.seal,
    art: { ...presentation.art, file: artFile },
    defaultRole: presentation.defaultRole,
    principles: [],
    memory: { habit: [], preference: [], lesson: [] },
    permissions: [],
    roleKey,
    isFlagship: bot.isFlagship === true,
    status: bot.status,
    whenText,
    expectedText,
    avoidText,
    avoidFrozen: bot.avoidFrozen === true || version?.avoidFrozen === true,
    promptText,
    bio,
  };
}

// ---------------------------------------------------------------------------
// predictionJson <-> prediction + overall criteria
// ---------------------------------------------------------------------------

function stringValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function readPredictionSummary(predictionJson: Readonly<Record<string, unknown>> | undefined): string {
  if (!predictionJson || typeof predictionJson !== "object") return "";
  // When `summary` exists it is authoritative (even when empty), so clearing
  // the input never resurrects a legacy goal/target/note value.
  if (Object.prototype.hasOwnProperty.call(predictionJson, "summary")) {
    const value = stringValue(predictionJson.summary);
    if (!value.trim() || value.trim() === PREDICTION_FALLBACK) return "";
    return value;
  }
  for (const key of ["goal", "expectedImprovement", "target", "note"]) {
    const value = stringValue(predictionJson[key]);
    if (value.trim()) return value;
  }
  return "";
}

export function readCriteriaSummary(predictionJson: Readonly<Record<string, unknown>> | undefined): string {
  if (!predictionJson || typeof predictionJson !== "object") return "";
  return stringValue(predictionJson.criteriaSummary);
}

/**
 * Build the JSON object sent as `predictionJson`. Existing keys are preserved
 * (so legacy goal/expectedImprovement values are never destroyed); summary and
 * criteriaSummary are always rewritten from the two editable fields.
 */
export function buildPredictionJson(
  draft: Pick<FunctionDraftState, "prediction" | "criteria">,
  existing?: Readonly<Record<string, unknown>> | null,
): Record<string, unknown> {
  const base: Record<string, unknown> = existing && typeof existing === "object" ? { ...existing } : {};
  // Legacy text keys are folded into the two authoritative fields; remove them
  // so an explicit clear cannot be undone by an old goal/target/note value.
  for (const legacy of ["goal", "expectedImprovement", "target", "note"]) delete base[legacy];
  const summary = draft.prediction;
  const criteria = draft.criteria;
  if (summary.trim()) base.summary = summary;
  else delete base.summary;
  if (criteria.trim()) base.criteriaSummary = criteria;
  else delete base.criteriaSummary;
  if (Object.keys(base).length === 0) return { summary: PREDICTION_FALLBACK };
  return base;
}

/** Round-trip convenience: read both editable fields back from a predictionJson object. */
export function readPredictionFields(
  predictionJson: Readonly<Record<string, unknown>> | undefined,
): { readonly prediction: string; readonly criteria: string } {
  return {
    prediction: readPredictionSummary(predictionJson),
    criteria: readCriteriaSummary(predictionJson),
  };
}

// ---------------------------------------------------------------------------
// steps + revision payloads
// ---------------------------------------------------------------------------

export interface FunctionStepInput {
  readonly ordinal: number;
  readonly title: string;
  readonly instruction: string;
  readonly acceptance: string;
  readonly evidenceRequired: boolean;
}

/** Only the five backend step fields — parseFunctionStepsInput drops everything else. */
export function stepsToBackend(state: FunctionDraftState): FunctionStepInput[] {
  return state.steps.map((step, index) => ({
    ordinal: index + 1,
    // Keep the user's text verbatim (no pre-trim); the backend validates and
    // trims its own stored copy, and only empty values need a fallback here.
    title: step.name.trim() ? step.name : `步骤 ${index + 1}`,
    instruction: step.prompt.trim() ? step.prompt : step.name.trim() ? step.name : `步骤 ${index + 1}`,
    acceptance: step.criteria.trim() ? step.criteria : "步骤已完成且有可核查产物",
    evidenceRequired: step.evidenceRequired !== false,
  }));
}

function normalizeReference(text: string | undefined): string {
  return typeof text === "string" ? text : "";
}

function mapBackendStep(step: ApiFunctionStep, index: number, localId: string): FunctionStep {
  const type: StepType = "理解与提取";
  return {
    id: localId,
    name: normalizeReference(step.title) || `步骤 ${index + 1}`,
    type,
    prompt: normalizeReference(step.instruction),
    references: [],
    criteria: normalizeReference(step.acceptance),
    evidenceRequired: step.evidenceRequired !== false,
  };
}

function stepIdOf(step: ApiFunctionStep, prefix: string, index: number): string {
  return step.stepId && step.stepId.trim() ? step.stepId : `${prefix}-${step.ordinal ?? index + 1}-${index}`;
}

function formatCaseInput(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") return input;
  if (typeof input === "object") {
    const values = Object.values(input as Record<string, unknown>).filter((v) => v !== null && v !== undefined);
    if (values.length === 0) return "";
    if (values.every((v) => typeof v === "string")) return values.join("\n");
    try {
      return JSON.stringify(input, null, 2);
    } catch {
      return String(input);
    }
  }
  return String(input);
}

export function mapCasesToTests(cases: readonly ApiFunctionCase[] | undefined): FunctionTest[] {
  return (cases ?? [])
    .filter((item) => (item.status ?? "active") !== "archived")
    .map((item, index) => {
      const kind = item.kind === "negative" ? "negative" : "golden";
      const expected = (item.expectedBehavior ?? "").trim();
      const avoid = (item.avoidBehavior ?? "").trim();
      const parts: string[] = [];
      if (expected) parts.push(`期望：${expected}`);
      if (avoid) parts.push(`避免：${avoid}`);
      return {
        id: item.caseId || `case-${index}`,
        kind,
        name: (item.title ?? "").trim() || `测试题 ${index + 1}`,
        input: formatCaseInput(item.input),
        output: parts.join("\n") || "这条测试题还没有填写期望行为与要避免的行为。",
        oldResult: "untested" as const,
        draftResult: "untested" as const,
        expectedBehavior: expected,
        avoidBehavior: avoid,
        status: item.status ?? "active",
      };
    });
}

function exampleCounts(tests: readonly FunctionTest[]): { golden: number; negative: number } {
  return {
    golden: tests.filter((t) => t.kind === "golden").length,
    negative: tests.filter((t) => t.kind === "negative").length,
  };
}

function readBoundary(
  revision: ApiFunctionRevision | undefined,
  field: "covers" | "doesNotCover",
  fallback: readonly string[] | undefined,
): string[] {
  const direct = (revision as unknown as Record<string, unknown> | undefined)?.[field];
  if (Array.isArray(direct)) return direct.map(String);
  const ctx = revision?.contextJson;
  const fromCtx = ctx && typeof ctx === "object" ? ctx[field] : undefined;
  if (Array.isArray(fromCtx)) return fromCtx.map(String);
  return Array.isArray(fallback) ? fallback.map(String) : [];
}

function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Real observed/utility comparison between the live revision and the candidate. */
export function mapScorecard(
  liveRev: ApiFunctionRevision | undefined,
  candidateRev: ApiFunctionRevision | undefined,
): ScoreRow[] {
  if (!liveRev || !candidateRev || liveRev.revisionId === candidateRev.revisionId) return [];
  const liveUtility = liveRev.utilityJson ?? {};
  const candUtility = candidateRev.utilityJson ?? {};
  const liveObserved = liveRev.observedJson ?? {};
  const candObserved = candidateRev.observedJson ?? {};
  const liveSamples = numberValue(liveUtility.samples) ?? numberValue(liveObserved.samples) ?? 0;
  const candSamples = numberValue(candUtility.samples) ?? numberValue(candObserved.samples) ?? 0;
  if (liveSamples <= 0 || candSamples <= 0) return [];
  const rows: ScoreRow[] = [];
  const liveRate = numberValue(liveUtility.successRate);
  const candRate = numberValue(candUtility.successRate);
  if (liveRate !== null && candRate !== null) {
    const before = Math.round(liveRate * 1000) / 10;
    const after = Math.round(candRate * 1000) / 10;
    rows.push({
      label: "试用成功率",
      before: `${before}%`,
      after: `${after}%`,
      trend: after >= before ? "up" : "down",
    });
  }
  // Sample count is informational only; fewer samples is not a capability
  // regression (the backend no-regression gate compares success rates).
  const liveScore = numberValue(liveUtility.score);
  const candScore = numberValue(candUtility.score);
  if (liveScore !== null && candScore !== null) {
    rows.push({
      label: "效用分",
      before: liveScore.toFixed(2),
      after: candScore.toFixed(2),
      trend: candScore >= liveScore ? "up" : "down",
    });
  }
  return rows;
}

export function mapRevisionInfo(
  revisions: readonly ApiFunctionRevision[] | undefined,
  currentRevisionId: string | null | undefined,
): FunctionRevisionInfo[] {
  const effectiveLive =
    (revisions ?? []).find((rev) => rev.revisionId === currentRevisionId && rev.status === "published") ??
    (revisions ?? []).find((rev) => rev.status === "published") ??
    null;
  return (revisions ?? []).map((rev) => {
    const predictionJson = rev.predictionJson ?? {};
    const fields = readPredictionFields(predictionJson);
    const steps = (rev.steps ?? []).map((step, index) =>
      mapBackendStep(step, index, stepIdOf(step, `hist-${rev.revisionId}`, index)),
    );
    return {
      revisionId: rev.revisionId,
      revision: rev.revision,
      status: rev.status,
      publishedAt: rev.publishedAt ?? null,
      whyChange: rev.whyChange ?? "",
      isCurrentLive: Boolean(effectiveLive && effectiveLive.revisionId === rev.revisionId),
      canRollback: rev.status === "superseded" && Boolean(rev.publishedAt),
      decidedBy: rev.decidedBy ?? null,
      decidedAt: rev.decidedAt ?? null,
      approvalId: rev.approvalId ?? null,
      gates: rev.gatesJson ?? {},
      observed: rev.observedJson ?? {},
      utility: rev.utilityJson ?? {},
      body: rev.body ?? "",
      steps,
      prediction: fields.prediction,
      criteria: fields.criteria,
      covers: Array.isArray(rev.contextJson?.covers) ? (rev.contextJson!.covers as unknown[]).map(String) : [],
      doesNotCover: Array.isArray(rev.contextJson?.doesNotCover)
        ? (rev.contextJson!.doesNotCover as unknown[]).map(String)
        : [],
    };
  });
}

export interface MappedFunctionDetail {
  readonly func: FunctionDef;
  readonly draftState: FunctionDraftState;
  readonly snapshot: FunctionSnapshot | null;
  readonly draftRevisionId: string | null;
  readonly draftRevisionStatus: "draft" | "proposed" | "none";
  readonly currentRevisionId: string | null;
  readonly liveRevision: ApiFunctionRevision | null;
  readonly draftRevision: ApiFunctionRevision | null;
}

function pickLatest(
  revisions: readonly ApiFunctionRevision[],
  status: string,
): ApiFunctionRevision | null {
  const list = revisions.filter((rev) => rev.status === status).sort((a, b) => b.revision - a.revision);
  return list[0] ?? null;
}

function buildStateFromRevision(
  revision: ApiFunctionRevision,
  detail: ApiFunctionDetail,
  tests: readonly FunctionTest[],
  existingPrediction: Readonly<Record<string, unknown>> | undefined,
  idPrefix: string,
  alignedIds?: readonly string[],
): FunctionDraftState {
  const revisionSteps = revision.steps ?? [];
  const steps: FunctionStep[] = revisionSteps.map((step, index) => {
    const id = alignedIds && alignedIds[index] ? alignedIds[index]! : stepIdOf(step, `${idPrefix}-${revision.revisionId}`, index);
    return mapBackendStep(step, index, id);
  });
  const predictionJson = revision.predictionJson ?? existingPrediction ?? {};
  const fields = readPredictionFields(predictionJson);
  return {
    steps,
    criteria: fields.criteria,
    body: revision.body ?? detail.body ?? "",
    covers: readBoundary(revision, "covers", detail.covers),
    doesNotCover: readBoundary(revision, "doesNotCover", detail.doesNotCover),
    whyChange: revision.whyChange ?? "",
    prediction: fields.prediction,
    tests: tests.map((test) => ({ ...test })),
  };
}

function stepFingerprint(step: ApiFunctionStep): string {
  return `${normalizeReference(step.title)}\u0001${normalizeReference(step.instruction)}`;
}

function normalizedChars(step: ApiFunctionStep): string {
  return `${normalizeReference(step.title)}${normalizeReference(step.instruction)}`.replace(/\s+/g, "").toLowerCase();
}

function bigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = (text: string): Map<string, number> => {
    const map = new Map<string, number>();
    for (let i = 0; i < text.length - 1; i += 1) {
      const gram = text.slice(i, i + 2);
      map.set(gram, (map.get(gram) ?? 0) + 1);
    }
    return map;
  };
  const ga = grams(a);
  const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let overlap = 0;
  for (const [gram, count] of ga) overlap += Math.min(count, gb.get(gram) ?? 0);
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

/**
 * Give candidate steps their own stable local ids while pairing equivalent
 * steps with the live snapshot ids so diff / human-gate criteria never
 * mis-attribute an old step to a newly inserted or reordered one.
 *
 *  1) exact title+instruction matches keep their live id even when moved;
 *  2) remaining steps are paired by text similarity when counts differ
 *     (insert + edit case), otherwise by order (equal length edit-all case);
 *  3) unmatched candidate steps get fresh local ids that never collide.
 */
function alignCandidateStepIds(
  candidateSteps: readonly ApiFunctionStep[],
  liveSteps: readonly ApiFunctionStep[],
  liveIds: readonly string[],
  revisionId: string,
): string[] {
  const assigned: Array<string | null> = candidateSteps.map(() => null);
  const usedLive = new Set<number>();
  const usedDraft = new Set<number>();
  candidateSteps.forEach((step, draftIndex) => {
    const fp = stepFingerprint(step);
    for (let liveIndex = 0; liveIndex < liveSteps.length; liveIndex += 1) {
      if (usedLive.has(liveIndex)) continue;
      if (stepFingerprint(liveSteps[liveIndex]!) === fp) {
        assigned[draftIndex] = liveIds[liveIndex] ?? null;
        usedLive.add(liveIndex);
        usedDraft.add(draftIndex);
        break;
      }
    }
  });
  const remainingDraft = candidateSteps.map((_, index) => index).filter((index) => !usedDraft.has(index));
  const remainingLive = liveSteps.map((_, index) => index).filter((index) => !usedLive.has(index));
  if (remainingDraft.length > 0 && remainingLive.length > 0) {
    if (remainingDraft.length !== remainingLive.length) {
      // Greedy best-similarity pairing for an inserted step plus an edited step.
      const candidates: Array<{ readonly draftIndex: number; readonly liveIndex: number; readonly score: number }> = [];
      for (const draftIndex of remainingDraft) {
        for (const liveIndex of remainingLive) {
          candidates.push({
            draftIndex,
            liveIndex,
            score: bigramSimilarity(normalizedChars(candidateSteps[draftIndex]!), normalizedChars(liveSteps[liveIndex]!)),
          });
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      for (const candidate of candidates) {
        if (candidate.score < 0.5) continue;
        if (assigned[candidate.draftIndex] != null || usedLive.has(candidate.liveIndex)) continue;
        assigned[candidate.draftIndex] = liveIds[candidate.liveIndex] ?? null;
        usedLive.add(candidate.liveIndex);
        usedDraft.add(candidate.draftIndex);
      }
    }
    const leftDraft = candidateSteps.map((_, index) => index).filter((index) => !usedDraft.has(index));
    const leftLive = liveSteps.map((_, index) => index).filter((index) => !usedLive.has(index));
    if (leftDraft.length > 0 && leftDraft.length === leftLive.length) {
      leftDraft.forEach((draftIndex, order) => {
        assigned[draftIndex] = liveIds[leftLive[order]!] ?? null;
        usedLive.add(leftLive[order]!);
        usedDraft.add(draftIndex);
      });
    }
  }
  const usedIds = new Set<string>(liveIds);
  for (const id of assigned) if (id) usedIds.add(id);
  let sequence = 0;
  return assigned.map((id, index) => {
    if (id) return id;
    let local = `local-${revisionId}-${index}-${sequence}`;
    while (usedIds.has(local)) {
      sequence += 1;
      local = `local-${revisionId}-${index}-${sequence}`;
    }
    usedIds.add(local);
    return local;
  });
}

/**
 * Map a FunctionDetailView into the page view model. The live snapshot always
 * comes from the revision pointed to by currentRevisionId; the editable state is
 * the latest draft, else the latest proposed (read-only), else the live snapshot.
 */
export function mapFunctionDetail(
  detail: ApiFunctionDetail,
  partnerId: string,
  opts?: { readonly unmounted?: boolean },
): MappedFunctionDetail {
  const revisions = [...(detail.revisions ?? [])].sort((a, b) => b.revision - a.revision);
  const tests = mapCasesToTests(detail.cases);
  const examples = exampleCounts(tests);
  const currentRevisionId = detail.currentRevisionId ?? null;
  // Only a revision whose own status is `published` is the live baseline.
  // `current_revision_id` may point at a draft (createFunction does exactly
  // that) or fall back to the latest revision when null — never treat those
  // as an online published version.
  const liveRevision =
    (currentRevisionId
      ? revisions.find((rev) => rev.revisionId === currentRevisionId && rev.status === "published")
      : undefined) ??
    revisions.find((rev) => rev.status === "published") ??
    null;
  const draftRevision = pickLatest(revisions, "draft");
  const proposedRevision = pickLatest(revisions, "proposed");
  // The newest open revision wins: AI draft / merge can add a newer proposed
  // revision while an older draft still exists; the page then shows proposed read-only.
  const candidate =
    draftRevision && proposedRevision
      ? draftRevision.revision >= proposedRevision.revision
        ? draftRevision
        : proposedRevision
      : draftRevision ?? proposedRevision;

  // 1) Published snapshot (clean, never the dirty draft).
  let snapshot: FunctionSnapshot | null = null;
  let liveStepIds: string[] = [];
  let liveBackendSteps: readonly ApiFunctionStep[] = [];
  if (liveRevision) {
    liveBackendSteps =
      liveRevision.steps && liveRevision.steps.length > 0 ? liveRevision.steps : detail.steps ?? [];
    const liveStates = buildStateFromRevision(
      {
        ...liveRevision,
        body: liveRevision.body ?? detail.body ?? "",
        steps: liveBackendSteps,
        predictionJson: liveRevision.predictionJson,
      },
      detail,
      tests,
      liveRevision.predictionJson,
      "live",
    );
    liveStepIds = liveStates.steps.map((step) => step.id);
    snapshot = snapshotFromDraft(liveStates, {
      version: liveRevision.revision,
      scorecard: [],
      examples,
    });
  }

  // 2) Editable draft state: draft > proposed > live snapshot.
  let draftState: FunctionDraftState;
  let draftRevisionStatus: "draft" | "proposed" | "none";
  if (candidate) {
    draftRevisionStatus = candidate.status === "draft" ? "draft" : "proposed";
    const candidateSteps =
      candidate.steps && candidate.steps.length > 0 ? candidate.steps : detail.steps ?? [];
    const alignedIds =
      liveRevision && liveBackendSteps.length >= 0
        ? alignCandidateStepIds(candidateSteps, liveBackendSteps, liveStepIds, candidate.revisionId)
        : undefined;
    draftState = buildStateFromRevision(
      {
        ...candidate,
        body: candidate.body ?? detail.body ?? "",
        steps: candidateSteps,
      },
      detail,
      tests,
      candidate.predictionJson,
      "draft",
      alignedIds,
    );
  } else if (snapshot) {
    draftState = cloneDraftState(snapshot);
    draftRevisionStatus = "none";
  } else {
    draftRevisionStatus = "none";
    const steps = (detail.steps ?? []).map((step, index) =>
      mapBackendStep(step, index, stepIdOf(step, `local-${detail.functionId}`, index)),
    );
    draftState = {
      steps: steps.length > 0 ? steps : [
        {
          id: `local-${detail.functionId}-0-0`,
          name: "第一步",
          type: "理解与提取",
          prompt: "",
          references: [],
          criteria: "",
          evidenceRequired: true,
        },
      ],
      criteria: "",
      body: detail.body ?? "",
      covers: detail.covers ?? [],
      doesNotCover: detail.doesNotCover ?? [],
      whyChange: "",
      prediction: "",
      tests,
    };
  }

  // 3) Status / versions.
  const backendStatus = detail.status ?? "draft";
  let status: FunctionStatus;
  if (candidate && candidate.status === "proposed") status = "review";
  else if (backendStatus === "published") status = "published";
  else if (backendStatus === "review") status = "review";
  else status = "draft";

  const publishedVersion = liveRevision?.revision ?? 0;
  const maxRevision = revisions.reduce((max, rev) => Math.max(max, rev.revision ?? 0), 0);
  const draftVersion = candidate?.revision ?? (maxRevision >= publishedVersion ? maxRevision + 1 : publishedVersion + 1);
  const sourcePredictionJson = candidate?.predictionJson ?? liveRevision?.predictionJson ?? {};
  const sourceMemoryId = candidate?.memEntryId ?? liveRevision?.memEntryId ?? null;
  const scorecard = mapScorecard(liveRevision ?? undefined, candidate ?? undefined);
  const revisionsInfo = mapRevisionInfo(revisions, currentRevisionId);

  const func: FunctionDef = {
    id: detail.functionId,
    partnerId,
    name: detail.name,
    summary: detail.summary ?? "",
    level: detail.level,
    slug: detail.slug,
    status,
    publishedVersion,
    draftVersion,
    examples,
    scorecard,
    steps: draftState.steps,
    criteria: draftState.criteria,
    tests,
    diffs: [],
    body: draftState.body,
    covers: draftState.covers,
    doesNotCover: draftState.doesNotCover,
    whyChange: draftState.whyChange,
    prediction: draftState.prediction,
    publishedSnapshot: snapshot,
    sourceMemory: sourceMemoryId
      ? {
          id: sourceMemoryId,
          title: "来源记忆",
          summary: "该修订记录关联了来源记忆指针，可在记忆页查看完整内容。",
        }
      : null,
    botId: detail.ownerBotId ?? detail.mountedBots?.[0]?.botId,
    backendStatus,
    currentRevisionId,
    publishedRevisionId: liveRevision?.revisionId ?? null,
    draftRevisionId: candidate?.revisionId ?? null,
    draftRevisionStatus,
    predictionJson: sourcePredictionJson,
    revisions: revisionsInfo,
    // Real mount relation: the detail's active mountedBots list is authoritative.
    unmounted:
      Array.isArray(detail.mountedBots)
        ? detail.mountedBots.length === 0
        : opts?.unmounted === true,
    stepCount: detail.steps?.length ?? draftState.steps.length,
    caseCount: tests.length,
    mountedBotCount: detail.mountedBots?.length ?? 0,
    mountedBots: (detail.mountedBots ?? []).map((bot) => ({
      botId: bot.botId,
      ...(bot.name ? { name: bot.name } : {}),
      isFlagship: bot.isFlagship === true,
    })),
    ownerBotId: detail.ownerBotId ?? null,
    updatedAt: detail.updatedAt ?? "",
    detailLoaded: true,
  };

  return {
    func,
    draftState,
    snapshot,
    draftRevisionId: candidate?.revisionId ?? null,
    draftRevisionStatus,
    currentRevisionId,
    liveRevision,
    draftRevision: candidate,
  };
}

/** Minimal view model for functions that only appear in GET /functions (merge candidates). */
export function mapFunctionBrief(brief: ApiFunctionBrief, partnerId: string): FunctionDef {
  const backendStatus = brief.status ?? "draft";
  const status: FunctionStatus = backendStatus === "published" ? "published" : backendStatus === "review" ? "review" : "draft";
  const revision = brief.revision ?? 0;
  return {
    id: brief.functionId,
    partnerId,
    name: brief.name,
    summary: brief.summary ?? "",
    level: brief.level,
    slug: brief.slug,
    status,
    publishedVersion: backendStatus === "published" ? revision : 0,
    draftVersion: revision,
    examples: { golden: 0, negative: 0 },
    scorecard: [],
    steps: [],
    criteria: "",
    tests: [],
    diffs: [],
    body: "",
    covers: [],
    doesNotCover: [],
    whyChange: "",
    prediction: "",
    publishedSnapshot: null,
    sourceMemory: null,
    backendStatus,
    stepCount: brief.stepCount ?? 0,
    caseCount: brief.caseCount ?? 0,
    mountedBotCount: brief.mountedBotCount ?? 0,
    mountedBots: [],
    ownerBotId: null,
    updatedAt: brief.updatedAt ?? "",
    detailLoaded: false,
  };
}

/** Map raw PolicyView rows to the read-only summary used by PartnerDetail. */
export function mapPoliciesForBot(policies: readonly ApiPolicy[], botId: string): PermissionRowWithMeta[] {
  const now = Date.now();
  return policies
    .filter((policy) => policy.subjectKind === "bot" && policy.subjectId === botId)
    .map((policy) => {
      const expiresMs = policy.expiresAt ? Date.parse(policy.expiresAt) : Number.NaN;
      const expired = Number.isFinite(expiresMs) && expiresMs <= now;
      return {
        policyId: policy.policyId,
        capability: policy.capability,
        scopeKind: policy.scopeKind ?? "",
        scopeId: policy.scopeId ?? "",
        rawEffect: policy.effect,
        effect: policy.effect === "allow" ? "allow" : policy.effect === "deny" ? "deny" : "approval",
        revoked: Boolean(policy.revokedAt),
        expired,
        expiresAt: policy.expiresAt ?? null,
        reason: policy.reason ?? "",
      };
    });
}

export interface PermissionRowWithMeta {
  readonly policyId?: string;
  readonly capability: string;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly rawEffect: string;
  readonly effect: PermissionState;
  readonly revoked: boolean;
  readonly expired?: boolean;
  readonly expiresAt?: string | null;
  readonly reason: string;
}

export function scopeLabel(kind: string): string {
  switch (kind) {
    case "project":
      return "项目范围";
    case "org":
    case "org_default":
    case "global":
      return "全局范围";
    case "memory_scope":
    case "memory":
      return "记忆范围";
    case "bot":
      return "伙伴范围";
    case "stream":
    case "role":
      return "岗位范围";
    case "repo":
      return "代码仓库范围";
    case "worktree":
      return "隔离工作副本范围";
    case "doc":
      return "文档范围";
    case "session":
      return "会话范围";
    case "channel":
      return "消息渠道范围";
    case "host":
      return "主机范围";
    default:
      return kind ? kind : "未限定范围";
  }
}
