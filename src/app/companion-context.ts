/**
 * Deterministic, budgeted assembly for the Companion's model-facing context.
 *
 * This module is a pure projection plus an injected token counter. It does not call a model,
 * read storage, route requests, grant tools, generate summaries or change the existing
 * Companion prompt. The caller supplies the already-filtered history, evidence, allowed tool
 * schema refs and token-budget facts. Nothing here infers a provider window or tokenizer.
 *
 * Security boundary:
 * - The built-in Constitution is fixed. The active self revision contributes only its four
 *   content fields and immutable source metadata; it can never amend clauses or toolSchemaRefs.
 * - No active revision, summary, message, evidence item, origin or tool ref is executed or
 *   interpreted. Untrusted sections stay data fields inside JSON, never system wording.
 * - History is reduced only by dropping whole, adjacent user -> assistant pairs, oldest first.
 * - Optional material is never silently sliced: a summary/origin/evidence item is included
 *   whole or omitted and recorded in the manifest. Only origin has an extra character cap
 *   (default 24,000 UTF-16 code units), and an over-cap origin is omitted, never truncated.
 * - Raw text is never logged. Errors and manifests carry only section names, ids, ranges,
 *   reasons and numeric accounting.
 *
 * Budget policy (all sections share one limit):
 *   usableInputTokens = inputWindowTokens - outputReserveTokens - safetyMarginTokens
 *                       - toolSchemaReserveTokens
 *   usedTokens is the injected counter's count of the complete `serialized` JSON string.
 * The JSON wrapper and key names are therefore charged too. `bySection` counts the actual
 * section strings separately; with a non-additive counter it need not sum to usedTokens.
 * The count is an injected estimate, never claimed to be provider-exact.
 *
 * Priority when the shared limit is tight:
 *   required stable prefix (Constitution + self + tool refs + valid pinned core memory)
 *   + required volatile tail (now, delivery hint, complete question)
 *   -> newest complete history pair (must fit, else throw)
 *   -> whole optional summary -> older history pairs newest-first, contiguous suffix
 *   -> dynamic core memory -> evidence (priority desc, input order) -> whole origin.
 * Valid pinned memory is part of the required stable prefix; invalid pinned entries are
 * omitted and recorded rather than silently treated as stable facts. If the stable prefix
 * and complete question, or the newest complete pair, do not fit, assembly throws.
 */
import type { CompanionMessage, CompanionSource } from "../domain/companion.ts";
import {
  COMPANION_CONSTITUTION,
  COMPANION_CONSTITUTION_VERSION,
  COMPANION_SAFE_FALLBACK_PERSONA,
  COMPANION_SELF_FIELD_LIMITS,
  type CompanionConstitution,
  type CompanionSelfContent,
  type CompanionSelfRevision,
} from "../domain/companion-self.ts";
import { sha256Hex } from "../domain/hashing.ts";

export const CONTEXT_DEFAULT_MAX_ORIGIN_CHARS = 24_000;

export type ContextDelivery = "desktop-pet" | "home";

export type ContextConstitutionInput =
  | CompanionConstitution
  | Readonly<{ version: typeof COMPANION_CONSTITUTION_VERSION; immutable?: true }>;

/**
 * The active branch may be fed from `{ source: effective.source, revision: effective.revision }`.
 * With no active revision the caller must say so explicitly and provide the fallback version
 * label; this module then uses only the built-in neutral-safe fallback content.
 */
export type ContextSelfSelection =
  | { readonly source: "active"; readonly revision: CompanionSelfRevision }
  | {
      readonly source: "safe_fallback";
      readonly fallbackKind: "neutral-safe";
      readonly version: string | number;
    };

export interface ContextTokenBudget {
  /** Required provenance for the window size; never defaulted by this module. */
  readonly contextWindowSource: string;
  readonly inputWindowTokens: number;
  readonly outputReserveTokens: number;
  readonly safetyMarginTokens: number;
  readonly toolSchemaReserveTokens: number;
  /** Required estimate identity; counts are estimates, not provider-exact tokenizer results. */
  readonly counterId: string;
  readonly countTokens: (text: string) => number;
}

export interface ContextAssemblerLimits {
  /** Positive integer; default 24,000 UTF-16 code units. Over-cap origins are omitted whole. */
  readonly maxOriginChars?: number;
}

export interface ContextCoreMemoryItem {
  readonly id: string;
  readonly version: string | number;
  readonly text: string;
  /** Pinned/stable items go to stablePrefix; unpinned items are optional workContext material. */
  readonly pinned: boolean;
}

export interface ContextThreadSummary {
  readonly id: string;
  readonly version: string | number;
  readonly coveredRange: string;
  readonly text: string;
}

/** Minimal history shape. Extra CompanionMessage fields (model, sources, thinking, ...) are ignored. */
export interface ContextRecentMessageInput {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt?: string;
  readonly threadId?: string;
}

export type ContextHistoryMessage = CompanionMessage | ContextRecentMessageInput;

/** CompanionSource plus optional recall metadata. Only kind/id/title/excerpt/signature/revision are data. */
export interface ContextEvidenceSource extends CompanionSource {
  readonly revision?: string | number;
  /** Higher first; ties keep input order. Default 0. Never serialized into the prompt. */
  readonly priority?: number;
  /** Optional generic availability filter; `false` omits the item without treating it as a fact. */
  readonly available?: boolean;
}

export interface ContextOriginInput {
  readonly id: string;
  readonly text: string;
}

export interface ContextAssembleInput {
  readonly constitution: ContextConstitutionInput;
  readonly activeSelfRevision: ContextSelfSelection;
  /** Allowed stable schema references only; the caller owns ordering and guarantees no tokens. */
  readonly toolSchemaRefs: readonly string[];
  readonly coreMemory?: readonly ContextCoreMemoryItem[];
  readonly threadSummary?: ContextThreadSummary;
  readonly recentMessages: readonly ContextHistoryMessage[];
  readonly evidence?: readonly ContextEvidenceSource[];
  readonly delivery: ContextDelivery;
  readonly now: string;
  readonly question: string;
  readonly origin?: ContextOriginInput;
  readonly tokenBudget: ContextTokenBudget;
  readonly limits?: ContextAssemblerLimits;
}

export type ContextAssemblerErrorCode =
  | "CONTEXT_BUDGET_UNAVAILABLE"
  | "CONTEXT_INPUT_INVALID";

/** Typed, content-free failure. No assembled result is returned when this is thrown. */
export class ContextAssemblerError extends Error {
  readonly code: ContextAssemblerErrorCode;
  readonly detail: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: ContextAssemblerErrorCode,
    message: string,
    detail?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "ContextAssemblerError";
    this.code = code;
    this.detail = detail ? { ...detail } : undefined;
  }
}

export type ContextStableSelf =
  | {
      readonly source: "active";
      readonly revisionId: string;
      readonly revisionNumber: number;
      readonly version: number;
      readonly content: CompanionSelfContent;
    }
  | {
      readonly source: "safe_fallback";
      readonly fallbackKind: "neutral-safe";
      readonly version: string | number;
      readonly content: CompanionSelfContent;
    };

export interface ContextMemorySnapshot {
  readonly id: string;
  readonly version: string | number;
  readonly text: string;
}

export interface ContextStablePrefix {
  readonly constitution: CompanionConstitution;
  readonly self: ContextStableSelf;
  /** Pinned/stable core memory only. Dynamic unpinned memory lives in workContext. */
  readonly coreMemory: readonly ContextMemorySnapshot[];
  readonly toolSchemaRefs: readonly string[];
}

export interface ContextMessageSnapshot {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt?: string;
  readonly threadId?: string;
}

export interface ContextRound {
  readonly user: ContextMessageSnapshot;
  readonly assistant: ContextMessageSnapshot;
}

export interface ContextWorkContext {
  readonly threadSummary?: ContextThreadSummary;
  /** Chronological complete pairs, oldest included first; the last pair is the newest. */
  readonly recentRounds: readonly ContextRound[];
  /** Unpinned/dynamic memory items, input order. */
  readonly coreMemory: readonly ContextMemorySnapshot[];
}

export interface ContextEvidenceItem {
  readonly n: number;
  readonly kind: string;
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly signature?: string;
  readonly revision?: string | number;
}

export interface ContextEvidenceSection {
  readonly items: readonly ContextEvidenceItem[];
}

export interface ContextVolatileTail {
  readonly now: string;
  readonly delivery: ContextDelivery;
  /** Presentation hint only, never system wording. */
  readonly presentation: { readonly preferBrief: boolean };
  readonly question: string;
  /** Present only when the complete origin fit. Never a sliced excerpt. */
  readonly origin?: ContextOriginInput;
}

export type ContextDropReason = "budget" | "missing" | "invalid";
export type ContextSectionName = "stablePrefix" | "workContext" | "evidence" | "volatileTail";

export interface ContextDroppedItem {
  readonly section: ContextSectionName;
  readonly reason: ContextDropReason;
  readonly id?: string;
  readonly range?: string;
  readonly detail?: string;
}

export interface ContextStableManifest {
  readonly constitutionVersion: typeof COMPANION_CONSTITUTION_VERSION;
  readonly self:
    | {
        readonly source: "active";
        readonly revisionId: string;
        readonly revisionNumber: number;
        readonly version: number;
      }
    | {
        readonly source: "safe_fallback";
        readonly fallbackKind: "neutral-safe";
        readonly version: string | number;
      };
  readonly toolSchemaRefs: readonly string[];
  readonly pinnedCoreMemory: readonly { readonly id: string; readonly version: string | number }[];
}

export type ContextSummaryManifest =
  | { readonly included: true; readonly id: string; readonly version: string | number }
  | {
      readonly included: false;
      readonly reason: "absent" | ContextDropReason;
      readonly id?: string;
      readonly version?: string | number;
    };

export type ContextOriginManifest =
  | { readonly included: true; readonly truncated: false; readonly id: string }
  | {
      readonly included: false;
      readonly truncated: false;
      readonly id: string | null;
      readonly reason?: ContextDropReason;
    };

export interface ContextIncludedPair {
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly threadId?: string;
}

export interface ContextEvidenceMapping {
  readonly number: number;
  readonly sourceId: string;
  readonly kind: string;
  /** Caller-supplied revision, or null when absent. A signature is recorded separately. */
  readonly version: string | number | null;
  readonly signature?: string;
  readonly priority: number;
  readonly inputIndex: number;
}

export interface ContextManifest {
  readonly stable: ContextStableManifest;
  readonly summary: ContextSummaryManifest;
  readonly includedPairs: readonly ContextIncludedPair[];
  readonly includedMessageIds: readonly string[];
  readonly includedDynamicMemoryIds: readonly string[];
  readonly evidenceMapping: readonly ContextEvidenceMapping[];
  readonly origin: ContextOriginManifest;
  readonly dropped: readonly ContextDroppedItem[];
}

export interface ContextSectionTokens {
  readonly stablePrefix: number;
  readonly workContext: number;
  readonly evidence: number;
  readonly volatileTail: number;
}

export interface ContextBudgetUsage {
  readonly counterId: string;
  readonly contextWindowSource: string;
  readonly accounting: "injected-counter-estimate";
  readonly providerExact: false;
  readonly inputWindowTokens: number;
  readonly outputReserveTokens: number;
  readonly safetyMarginTokens: number;
  readonly toolSchemaReserveTokens: number;
  readonly usableInputTokens: number;
  readonly usedTokens: number;
  readonly remainingTokens: number;
  readonly bySection: ContextSectionTokens;
}

export interface AssembledContext {
  readonly stablePrefix: ContextStablePrefix;
  readonly workContext: ContextWorkContext;
  readonly evidence: ContextEvidenceSection;
  readonly volatileTail: ContextVolatileTail;
  readonly stablePrefixText: string;
  readonly workContextText: string;
  readonly evidenceText: string;
  readonly volatileTailText: string;
  /** Complete canonical JSON { stablePrefix, workContext, evidence, volatileTail }; no manifest. */
  readonly serialized: string;
  readonly stablePrefixHash: string;
  readonly stableInputsFingerprint: string;
  readonly budget: ContextBudgetUsage;
  readonly manifest: ContextManifest;
}

// ── validation helpers ──────────────────────────────────────────────────────────────────────

const STRICT_CONTROLS = /[\u0000-\u001F\u007F-\u009F\u061C\u202A-\u202E\u2066-\u2069]/u;
// Untrusted prose may contain tabs/newlines/CR; NUL, other C0/C1 controls and bidi overrides are rejected.
const PROSE_CONTROLS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u202A-\u202E\u2066-\u2069]/u;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

type CheckResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: "missing" | "invalid" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inputInvalid(field: string, reason: "missing" | "invalid" = "invalid"): never {
  throw new ContextAssemblerError("CONTEXT_INPUT_INVALID", "ContextAssembler input is invalid.", {
    field,
    reason,
  });
}

function budgetUnavailable(detail: Readonly<Record<string, unknown>>): never {
  throw new ContextAssemblerError(
    "CONTEXT_BUDGET_UNAVAILABLE",
    "Context token budget is unavailable or insufficient; no default window was assumed.",
    detail,
  );
}

function checkId(value: unknown): CheckResult<string> {
  if (typeof value !== "string") return { ok: false, reason: value == null ? "missing" : "invalid" };
  if (value.length === 0 || value.length > 256 || !value.isWellFormed() || /\s/u.test(value) || STRICT_CONTROLS.test(value)) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, value };
}

function checkLabel(value: unknown, max = 512): CheckResult<string> {
  if (typeof value !== "string") return { ok: false, reason: value == null ? "missing" : "invalid" };
  if (value.length === 0 || value.length > max || value.trim().length === 0 || !value.isWellFormed() || STRICT_CONTROLS.test(value)) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, value };
}

function checkVersion(value: unknown): CheckResult<string | number> {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0
      ? { ok: true, value: Object.is(value, -0) ? 0 : value }
      : { ok: false, reason: "invalid" };
  }
  if (typeof value === "string") {
    const label = checkLabel(value, 256);
    return label.ok ? { ok: true, value: label.value } : label;
  }
  return { ok: false, reason: value == null ? "missing" : "invalid" };
}

function checkProse(value: unknown, allowEmpty = false): CheckResult<string> {
  if (typeof value !== "string") return { ok: false, reason: value == null ? "missing" : "invalid" };
  if (!value.isWellFormed() || PROSE_CONTROLS.test(value)) return { ok: false, reason: "invalid" };
  if (!allowEmpty && value.trim().length === 0) return { ok: false, reason: "missing" };
  return { ok: true, value };
}

function checkIso(value: unknown): CheckResult<string> {
  if (typeof value !== "string") return { ok: false, reason: value == null ? "missing" : "invalid" };
  if (!ISO_TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, value };
}

function checkPositiveInteger(value: unknown, min = 0): CheckResult<number> {
  if (typeof value !== "number") return { ok: false, reason: value == null ? "missing" : "invalid" };
  if (!Number.isSafeInteger(value) || value < min) return { ok: false, reason: "invalid" };
  return { ok: true, value: Object.is(value, -0) ? 0 : value };
}

function drop(
  dropped: ContextDroppedItem[],
  entry: {
    readonly section: ContextSectionName;
    readonly reason: ContextDropReason;
    readonly id?: string;
    readonly range?: string;
    readonly detail?: string;
  },
): void {
  const record: { -readonly [K in keyof ContextDroppedItem]: ContextDroppedItem[K] } = {
    section: entry.section,
    reason: entry.reason,
  };
  if (entry.id !== undefined) record.id = entry.id;
  if (entry.range !== undefined) record.range = entry.range;
  if (entry.detail !== undefined) record.detail = entry.detail;
  dropped.push(record);
}

// ── canonical JSON ──────────────────────────────────────────────────────────────────────────

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonical JSON cannot contain non-finite numbers");
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const item = value[key];
      if (item === undefined) continue;
      sorted[key] = canonicalize(item);
    }
    return sorted;
  }
  throw new TypeError("canonical JSON cannot contain non-JSON values");
}

/** Sorted keys, no undefined object properties, stable number formatting; no whitespace. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

// ── required input parsing ──────────────────────────────────────────────────────────────────

function parseTokenBudget(raw: unknown): { readonly budget: ContextTokenBudget; readonly usableInputTokens: number } {
  if (!isRecord(raw)) budgetUnavailable({ field: "tokenBudget", reason: "missing" });
  const source = checkLabel(raw.contextWindowSource, 256);
  if (!source.ok) budgetUnavailable({ field: "contextWindowSource", reason: source.reason });
  const counterId = checkLabel(raw.counterId, 256);
  if (!counterId.ok) budgetUnavailable({ field: "counterId", reason: counterId.reason });
  if (typeof raw.countTokens !== "function") {
    budgetUnavailable({ field: "countTokens", reason: raw.countTokens == null ? "missing" : "invalid" });
  }
  const tokenField = (value: unknown, field: string, positive: boolean): number => {
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
      budgetUnavailable({ field, reason: value == null ? "missing" : "invalid" });
    }
    if (positive ? value <= 0 : value < 0) budgetUnavailable({ field, reason: "invalid" });
    return value;
  };
  const inputWindowTokens = tokenField(raw.inputWindowTokens, "inputWindowTokens", true);
  const outputReserveTokens = tokenField(raw.outputReserveTokens, "outputReserveTokens", false);
  const safetyMarginTokens = tokenField(raw.safetyMarginTokens, "safetyMarginTokens", false);
  const toolSchemaReserveTokens = tokenField(raw.toolSchemaReserveTokens, "toolSchemaReserveTokens", false);
  const usableInputTokens =
    inputWindowTokens - outputReserveTokens - safetyMarginTokens - toolSchemaReserveTokens;
  if (!Number.isSafeInteger(usableInputTokens) || usableInputTokens <= 0) {
    budgetUnavailable({
      reason: "reserves_exhaust_window",
      inputWindowTokens,
      outputReserveTokens,
      safetyMarginTokens,
      toolSchemaReserveTokens,
    });
  }
  return {
    budget: {
      contextWindowSource: source.value,
      inputWindowTokens,
      outputReserveTokens,
      safetyMarginTokens,
      toolSchemaReserveTokens,
      counterId: counterId.value,
      countTokens: raw.countTokens as (text: string) => number,
    },
    usableInputTokens,
  };
}

function parseConstitution(raw: unknown): CompanionConstitution {
  if (!isRecord(raw)) inputInvalid("constitution", "missing");
  if (raw.version !== COMPANION_CONSTITUTION_VERSION) inputInvalid("constitution.version");
  if (raw.clauses === undefined) {
    // Read-only version reference. Only version (and optionally immutable:true) are accepted.
    if (raw.immutable !== undefined && raw.immutable !== true) inputInvalid("constitution.immutable");
    if (Object.keys(raw).some((key) => key !== "version" && key !== "immutable")) {
      inputInvalid("constitution");
    }
    return COMPANION_CONSTITUTION;
  }
  if (raw.immutable !== true) inputInvalid("constitution.immutable");
  let actual: string;
  try {
    actual = canonicalJson(raw);
  } catch {
    inputInvalid("constitution");
  }
  if (actual !== canonicalJson(COMPANION_CONSTITUTION)) inputInvalid("constitution");
  return COMPANION_CONSTITUTION;
}

function parseSelfContent(raw: Record<string, unknown>): CheckResult<CompanionSelfContent> {
  const limits = COMPANION_SELF_FIELD_LIMITS;
  const fields = ["expression", "personality", "workPrinciples", "relationshipBoundaries"] as const;
  const values: Partial<Record<(typeof fields)[number], string>> = {};
  let missing = false;
  let invalid = false;
  for (const field of fields) {
    const value = raw[field];
    if (typeof value !== "string") {
      if (value == null) missing = true;
      else invalid = true;
      continue;
    }
    if (
      !value.isWellFormed()
      || STRICT_CONTROLS.test(value)
      || value.trim().length === 0
      || value.length > limits[field]
    ) {
      invalid = true;
      continue;
    }
    values[field] = value;
  }
  if (invalid) return { ok: false, reason: "invalid" };
  if (missing) return { ok: false, reason: "missing" };
  const content: CompanionSelfContent = {
    expression: values.expression!,
    personality: values.personality!,
    workPrinciples: values.workPrinciples!,
    relationshipBoundaries: values.relationshipBoundaries!,
  };
  const total = content.expression.length + content.personality.length
    + content.workPrinciples.length + content.relationshipBoundaries.length;
  if (total > limits.total) return { ok: false, reason: "invalid" };
  return { ok: true, value: content };
}

function fallbackSelfContent(): CompanionSelfContent {
  return {
    expression: COMPANION_SAFE_FALLBACK_PERSONA.expression,
    personality: COMPANION_SAFE_FALLBACK_PERSONA.personality,
    workPrinciples: COMPANION_SAFE_FALLBACK_PERSONA.workPrinciples,
    relationshipBoundaries: COMPANION_SAFE_FALLBACK_PERSONA.relationshipBoundaries,
  };
}

function parseSelfSelection(raw: unknown): ContextStableSelf {
  if (!isRecord(raw)) inputInvalid("activeSelfRevision", "missing");
  if (raw.fallbackKind !== undefined || raw.source === "safe_fallback") {
    if (raw.fallbackKind !== "neutral-safe" || raw.source !== "safe_fallback") {
      inputInvalid("activeSelfRevision.fallbackKind");
    }
    if (raw.revision !== undefined && raw.revision !== null) {
      inputInvalid("activeSelfRevision.revision");
    }
    const version = checkVersion(raw.version);
    if (!version.ok) inputInvalid("activeSelfRevision.version", version.reason);
    return {
      source: "safe_fallback",
      fallbackKind: "neutral-safe",
      version: version.value,
      content: fallbackSelfContent(),
    };
  }
  if (raw.source !== "active") inputInvalid("activeSelfRevision.source", raw.source == null ? "missing" : "invalid");
  const revision = raw.revision;
  if (!isRecord(revision)) inputInvalid("activeSelfRevision.revision", "missing");
  if (revision.status !== "active") inputInvalid("activeSelfRevision.revision.status");
  const id = checkId(revision.id);
  if (!id.ok) inputInvalid("activeSelfRevision.revision.id", id.reason);
  const revisionNumber = checkPositiveInteger(revision.revision, 1);
  if (!revisionNumber.ok) inputInvalid("activeSelfRevision.revision.revision", revisionNumber.reason);
  const version = checkPositiveInteger(revision.version, 1);
  if (!version.ok) inputInvalid("activeSelfRevision.revision.version", version.reason);
  const content = parseSelfContent(revision);
  if (!content.ok) inputInvalid("activeSelfRevision.revision.content", content.reason);
  return {
    source: "active",
    revisionId: id.value,
    revisionNumber: revisionNumber.value,
    version: version.value,
    content: content.value,
  };
}

function parseToolSchemaRefs(raw: unknown): string[] {
  if (!Array.isArray(raw)) inputInvalid("toolSchemaRefs", raw == null ? "missing" : "invalid");
  const refs: string[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const ref = checkLabel(raw[index], 8192);
    if (!ref.ok) inputInvalid(`toolSchemaRefs[${index}]`, ref.reason);
    refs.push(ref.value);
  }
  return refs;
}

function parseLimits(raw: unknown): { readonly maxOriginChars: number } {
  if (raw === undefined) return { maxOriginChars: CONTEXT_DEFAULT_MAX_ORIGIN_CHARS };
  if (!isRecord(raw)) inputInvalid("limits");
  if (raw.maxOriginChars === undefined) return { maxOriginChars: CONTEXT_DEFAULT_MAX_ORIGIN_CHARS };
  const maxOriginChars = checkPositiveInteger(raw.maxOriginChars, 1);
  if (!maxOriginChars.ok) inputInvalid("limits.maxOriginChars", maxOriginChars.reason);
  return { maxOriginChars: maxOriginChars.value };
}

// ── optional material parsing ───────────────────────────────────────────────────────────────

interface ParsedCoreMemory {
  readonly pinned: ContextMemorySnapshot[];
  readonly dynamic: ContextMemorySnapshot[];
}

function parseCoreMemory(raw: unknown, dropped: ContextDroppedItem[]): ParsedCoreMemory {
  if (raw === undefined) return { pinned: [], dynamic: [] };
  if (!Array.isArray(raw)) inputInvalid("coreMemory");
  const pinned: ContextMemorySnapshot[] = [];
  const dynamic: ContextMemorySnapshot[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const range = `coreMemory[${index}]`;
    const item = raw[index];
    if (!isRecord(item)) {
      drop(dropped, { section: "workContext", range, reason: "invalid" });
      continue;
    }
    const id = checkId(item.id);
    const version = checkVersion(item.version);
    const text = checkProse(item.text);
    let pinnedFlag: CheckResult<boolean>;
    if (typeof item.pinned === "boolean") pinnedFlag = { ok: true, value: item.pinned };
    else pinnedFlag = { ok: false, reason: item.pinned == null ? "missing" : "invalid" };
    if (!id.ok || !version.ok || !text.ok || !pinnedFlag.ok) {
      const reason: ContextDropReason = (
        (!id.ok && id.reason === "invalid")
        || (!version.ok && version.reason === "invalid")
        || (!text.ok && text.reason === "invalid")
        || (!pinnedFlag.ok && pinnedFlag.reason === "invalid")
      ) ? "invalid" : "missing";
      const pinned = item.pinned === true;
      drop(dropped, {
        section: pinned ? "stablePrefix" : "workContext",
        ...(id.ok ? { id: id.value } : {}),
        range,
        reason,
      });
      continue;
    }
    const snapshot: ContextMemorySnapshot = { id: id.value, version: version.value, text: text.value };
    if (item.pinned === true) pinned.push(snapshot);
    else dynamic.push(snapshot);
  }
  return { pinned, dynamic };
}

type ParsedSummaryState =
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly value: ContextThreadSummary }
  | {
      readonly kind: "invalid";
      readonly reason: ContextDropReason;
      readonly id?: string;
      readonly version?: string | number;
    };

function parseSummary(raw: unknown, dropped: ContextDroppedItem[]): ParsedSummaryState {
  if (raw === undefined) return { kind: "absent" };
  if (!isRecord(raw)) {
    drop(dropped, { section: "workContext", range: "threadSummary", reason: "invalid" });
    return { kind: "invalid", reason: "invalid" };
  }
  const id = checkId(raw.id);
  const version = checkVersion(raw.version);
  const coveredRange = checkProse(raw.coveredRange);
  const text = checkProse(raw.text);
  if (!id.ok || !version.ok || !coveredRange.ok || !text.ok) {
    const reason: ContextDropReason = (
      (!id.ok && id.reason === "invalid")
      || (!version.ok && version.reason === "invalid")
      || (!coveredRange.ok && coveredRange.reason === "invalid")
      || (!text.ok && text.reason === "invalid")
    ) ? "invalid" : "missing";
    drop(dropped, {
      section: "workContext",
      ...(id.ok ? { id: id.value } : {}),
      range: "threadSummary",
      reason,
    });
    return {
      kind: "invalid",
      reason,
      ...(id.ok ? { id: id.value } : {}),
      ...(version.ok ? { version: version.value } : {}),
    };
  }
  return {
    kind: "valid",
    value: {
      id: id.value,
      version: version.value,
      coveredRange: coveredRange.value,
      text: text.value,
    },
  };
}

interface ParsedPair {
  readonly userIndex: number;
  readonly assistantIndex: number;
  readonly user: ContextMessageSnapshot;
  readonly assistant: ContextMessageSnapshot;
}

type MessageToken =
  | { readonly ok: true; readonly message: ContextMessageSnapshot }
  | { readonly ok: false; readonly id?: string; readonly reason: ContextDropReason };

function parseHistoryMessage(raw: unknown): MessageToken {
  if (!isRecord(raw)) return { ok: false, reason: "invalid" };
  const id = checkId(raw.id);
  const safeId = id.ok ? id.value : undefined;
  let roleCheck: CheckResult<"user" | "assistant">;
  if (raw.role === "user" || raw.role === "assistant") roleCheck = { ok: true, value: raw.role };
  else roleCheck = { ok: false, reason: raw.role == null ? "missing" : "invalid" };
  const text = checkProse(raw.text);
  let createdAt: CheckResult<string | undefined>;
  if (raw.createdAt === undefined) createdAt = { ok: true, value: undefined };
  else createdAt = checkIso(raw.createdAt);
  let threadId: CheckResult<string | undefined>;
  if (raw.threadId === undefined) threadId = { ok: true, value: undefined };
  else {
    const checked = checkId(raw.threadId);
    threadId = checked.ok ? { ok: true, value: checked.value } : checked;
  }
  if (!id.ok || !roleCheck.ok || !text.ok || !createdAt.ok || !threadId.ok) {
    const reason: ContextDropReason = (
      (!id.ok && id.reason === "invalid")
      || (!roleCheck.ok && roleCheck.reason === "invalid")
      || (!text.ok && text.reason === "invalid")
      || (!createdAt.ok && createdAt.reason === "invalid")
      || (!threadId.ok && threadId.reason === "invalid")
    ) ? "invalid" : "missing";
    return { ok: false, ...(safeId !== undefined ? { id: safeId } : {}), reason };
  }
  // Whitelist only these fields. model/sources/proposal/thinking/lookup and any other
  // extension on CompanionMessage are deliberately not copied into model-facing JSON.
  const message: { -readonly [K in keyof ContextMessageSnapshot]: ContextMessageSnapshot[K] } = {
    id: id.value,
    role: roleCheck.value,
    text: text.value,
  };
  if (createdAt.value !== undefined) message.createdAt = createdAt.value;
  if (threadId.value !== undefined) message.threadId = threadId.value;
  return { ok: true, message };
}

function parseHistory(raw: unknown, dropped: ContextDroppedItem[]): ParsedPair[] {
  if (!Array.isArray(raw)) inputInvalid("recentMessages", raw == null ? "missing" : "invalid");
  const tokens = raw.map((item) => parseHistoryMessage(item));
  const pairs: ParsedPair[] = [];
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    const range = `recentMessages[${index}]`;
    if (!token.ok) {
      drop(dropped, {
        section: "workContext",
        ...(token.id !== undefined ? { id: token.id } : {}),
        range,
        reason: token.reason,
      });
      index += 1;
      continue;
    }
    if (token.message.role !== "user") {
      // An assistant without a directly preceding, compatible user has no complete pair.
      drop(dropped, { section: "workContext", id: token.message.id, range, reason: "missing" });
      index += 1;
      continue;
    }
    const next = tokens[index + 1];
    if (next === undefined) {
      drop(dropped, { section: "workContext", id: token.message.id, range, reason: "missing" });
      index += 1;
      continue;
    }
    if (!next.ok) {
      drop(dropped, { section: "workContext", id: token.message.id, range, reason: "missing" });
      index += 1;
      continue;
    }
    if (next.message.role !== "assistant") {
      // Keep advancing; the later user may still begin a complete adjacent pair.
      drop(dropped, { section: "workContext", id: token.message.id, range, reason: "missing" });
      index += 1;
      continue;
    }
    if ((token.message.threadId ?? null) !== (next.message.threadId ?? null)) {
      // Never mix threads or manufacture a pair across an incompatible boundary.
      drop(dropped, { section: "workContext", id: token.message.id, range, reason: "invalid" });
      index += 1;
      continue;
    }
    pairs.push({
      userIndex: index,
      assistantIndex: index + 1,
      user: token.message,
      assistant: next.message,
    });
    index += 2;
  }
  return pairs;
}

interface ParsedEvidence {
  readonly kind: string;
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly signature?: string;
  readonly revision?: string | number;
  readonly priority: number;
  readonly inputIndex: number;
}

function parseEvidence(raw: unknown, dropped: ContextDroppedItem[]): ParsedEvidence[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) inputInvalid("evidence");
  const parsed: ParsedEvidence[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const range = `evidence[${index}]`;
    const item = raw[index];
    if (!isRecord(item)) {
      drop(dropped, { section: "evidence", range, reason: "invalid" });
      continue;
    }
    const id = checkId(item.id);
    const kind = checkId(item.kind);
    const safeId = id.ok ? id.value : undefined;
    if (item.available !== undefined && typeof item.available !== "boolean") {
      drop(dropped, { section: "evidence", ...(safeId ? { id: safeId } : {}), range, reason: "invalid" });
      continue;
    }
    if (item.available === false) {
      // Generic revocation/availability filter. Unavailable data is omitted, not renumbered as a fact.
      drop(dropped, { section: "evidence", ...(safeId ? { id: safeId } : {}), range, reason: "missing" });
      continue;
    }
    const title = checkProse(item.title);
    const excerpt = checkProse(item.excerpt);
    let signature: CheckResult<string | undefined>;
    if (item.signature === undefined) signature = { ok: true, value: undefined };
    else {
      const checked = checkLabel(item.signature, 4096);
      signature = checked.ok ? { ok: true, value: checked.value } : checked;
    }
    let revision: CheckResult<string | number | undefined>;
    if (item.revision === undefined) revision = { ok: true, value: undefined };
    else revision = checkVersion(item.revision);
    let priority: CheckResult<number>;
    if (item.priority === undefined) priority = { ok: true, value: 0 };
    else if (typeof item.priority === "number" && Number.isFinite(item.priority)) {
      priority = { ok: true, value: Object.is(item.priority, -0) ? 0 : item.priority };
    } else priority = { ok: false, reason: "invalid" };
    if (!id.ok || !kind.ok || !title.ok || !excerpt.ok || !signature.ok || !revision.ok || !priority.ok) {
      const reason: ContextDropReason = (
        (!id.ok && id.reason === "invalid")
        || (!kind.ok && kind.reason === "invalid")
        || (!title.ok && title.reason === "invalid")
        || (!excerpt.ok && excerpt.reason === "invalid")
        || (!signature.ok && signature.reason === "invalid")
        || (!revision.ok && revision.reason === "invalid")
        || (!priority.ok && priority.reason === "invalid")
      ) ? "invalid" : "missing";
      drop(dropped, { section: "evidence", ...(safeId ? { id: safeId } : {}), range, reason });
      continue;
    }
    parsed.push({
      kind: kind.value,
      id: id.value,
      title: title.value,
      excerpt: excerpt.value,
      ...(signature.value !== undefined ? { signature: signature.value } : {}),
      ...(revision.value !== undefined ? { revision: revision.value } : {}),
      priority: priority.value,
      inputIndex: index,
    });
  }
  // Higher priority first; equal priorities stay in input order. Sort is stable and total.
  parsed.sort((left, right) => {
    if (left.priority !== right.priority) return left.priority > right.priority ? -1 : 1;
    return left.inputIndex - right.inputIndex;
  });
  return parsed;
}

type ParsedOriginState =
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly value: ContextOriginInput }
  | { readonly kind: "invalid"; readonly reason: ContextDropReason; readonly id: string | null };

function parseOrigin(
  raw: unknown,
  maxOriginChars: number,
  dropped: ContextDroppedItem[],
): ParsedOriginState {
  if (raw === undefined) return { kind: "absent" };
  if (!isRecord(raw)) {
    drop(dropped, { section: "volatileTail", range: "origin", reason: "invalid" });
    return { kind: "invalid", reason: "invalid", id: null };
  }
  const id = checkId(raw.id);
  const text = checkProse(raw.text);
  if (!id.ok || !text.ok) {
    const reason: ContextDropReason = (
      (!id.ok && id.reason === "invalid")
      || (!text.ok && text.reason === "invalid")
    )
      ? "invalid"
      : "missing";
    drop(dropped, {
      section: "volatileTail",
      ...(id.ok ? { id: id.value } : {}),
      range: "origin",
      reason,
    });
    return { kind: "invalid", reason, id: id.ok ? id.value : null };
  }
  if (text.value.length > maxOriginChars) {
    drop(dropped, {
      section: "volatileTail",
      id: id.value,
      range: "origin",
      reason: "invalid",
      detail: "origin_exceeds_max_chars",
    });
    return { kind: "invalid", reason: "invalid", id: id.value };
  }
  return { kind: "valid", value: { id: id.value, text: text.value } };
}

// ── assembly ────────────────────────────────────────────────────────────────────────────────

function roundSnapshot(pair: ParsedPair): ContextRound {
  return { user: pair.user, assistant: pair.assistant };
}

function serializeSections(
  stablePrefix: ContextStablePrefix,
  workContext: ContextWorkContext,
  evidenceItems: readonly ContextEvidenceItem[],
  volatileTail: ContextVolatileTail,
): string {
  return canonicalJson({
    stablePrefix,
    workContext,
    evidence: { items: evidenceItems },
    volatileTail,
  });
}

/**
 * Pure assembly function. Same input + deterministic counter -> identical result.
 * Throws ContextAssemblerError instead of returning partial output when required framing,
 * the question or the newest complete history pair cannot fit.
 */
export function assembleCompanionContext(input: ContextAssembleInput): AssembledContext {
  if (!isRecord(input)) inputInvalid("input");
  const raw = input as unknown as Record<string, unknown>;

  // Budget/counter facts are checked first so a missing/unknown window can never fall through
  // to a guessed default. All remaining validation follows before any result is returned.
  const { budget, usableInputTokens } = parseTokenBudget(raw.tokenBudget);
  const countChecked = (text: string): number => {
    if (typeof text !== "string") budgetUnavailable({ reason: "counter_input_not_string" });
    let count: unknown;
    try {
      count = budget.countTokens(text);
    } catch {
      budgetUnavailable({ reason: "counter_threw", counterId: budget.counterId });
    }
    if (
      typeof count !== "number"
      || !Number.isFinite(count)
      || !Number.isSafeInteger(count)
      || count < 0
    ) {
      budgetUnavailable({ reason: "counter_returned_invalid_count", counterId: budget.counterId });
    }
    return Object.is(count, -0) ? 0 : count;
  };

  const constitution = parseConstitution(raw.constitution);
  const self = parseSelfSelection(raw.activeSelfRevision);
  const toolSchemaRefs = parseToolSchemaRefs(raw.toolSchemaRefs);
  const nowCheck = checkIso(raw.now);
  if (!nowCheck.ok) inputInvalid("now", nowCheck.reason);
  const now = nowCheck.value;
  if (raw.delivery !== "desktop-pet" && raw.delivery !== "home") {
    inputInvalid("delivery", raw.delivery == null ? "missing" : "invalid");
  }
  const delivery: ContextDelivery = raw.delivery;
  const questionCheck = checkProse(raw.question);
  if (!questionCheck.ok) inputInvalid("question", questionCheck.reason);
  const question = questionCheck.value;
  const limits = parseLimits(raw.limits);

  const dropped: ContextDroppedItem[] = [];
  const memory = parseCoreMemory(raw.coreMemory, dropped);
  const parsedSummary = parseSummary(raw.threadSummary, dropped);
  const validPairs = parseHistory(raw.recentMessages, dropped);
  const sortedEvidence = parseEvidence(raw.evidence, dropped);
  const parsedOrigin = parseOrigin(raw.origin, limits.maxOriginChars, dropped);

  const stablePrefix: ContextStablePrefix = {
    constitution,
    self,
    coreMemory: memory.pinned,
    toolSchemaRefs,
  };
  const baseVolatileTail: ContextVolatileTail = {
    now,
    delivery,
    presentation: { preferBrief: delivery === "desktop-pet" },
    question,
  };

  // Required check 1: the complete stable prefix itself, then required framing + question.
  // Valid pinned memory is part of this required stable prefix by construction.
  const stableOnlyText = canonicalJson(stablePrefix);
  const stableOnlyTokens = countChecked(stableOnlyText);
  if (stableOnlyTokens > usableInputTokens) {
    budgetUnavailable({
      reason: "stable_prefix_exceeds_budget",
      section: "stablePrefix",
      requiredTokens: stableOnlyTokens,
      usableInputTokens,
    });
  }
  let workContext: ContextWorkContext = { recentRounds: [], coreMemory: [] };
  let evidenceItems: readonly ContextEvidenceItem[] = [];
  let volatileTail: ContextVolatileTail = baseVolatileTail;
  const mandatoryTokens = countChecked(
    serializeSections(stablePrefix, workContext, evidenceItems, volatileTail),
  );
  if (mandatoryTokens > usableInputTokens) {
    budgetUnavailable({
      reason: "required_context_exceeds_budget",
      section: "volatileTail",
      field: "question",
      requiredTokens: mandatoryTokens,
      usableInputTokens,
    });
  }

  // Required check 2: keep the newest complete pair in full, or fail closed.
  if (validPairs.length > 0) {
    const newest = validPairs[validPairs.length - 1]!;
    const withNewest: ContextWorkContext = {
      recentRounds: [roundSnapshot(newest)],
      coreMemory: [],
    };
    const newestTokens = countChecked(
      serializeSections(stablePrefix, withNewest, evidenceItems, volatileTail),
    );
    if (newestTokens > usableInputTokens) {
      budgetUnavailable({
        reason: "newest_history_pair_exceeds_budget",
        section: "workContext",
        range: `recentMessages[${newest.userIndex}..${newest.assistantIndex}]`,
        requiredTokens: newestTokens,
        usableInputTokens,
      });
    }
    workContext = withNewest;
  }

  // Optional summary is prioritized over older raw pairs, but only when the whole block fits.
  let summaryManifest: ContextSummaryManifest;
  if (parsedSummary.kind === "absent") {
    summaryManifest = { included: false, reason: "absent" };
  } else if (parsedSummary.kind === "invalid") {
    summaryManifest = {
      included: false,
      reason: parsedSummary.reason,
      ...(parsedSummary.id !== undefined ? { id: parsedSummary.id } : {}),
      ...(parsedSummary.version !== undefined ? { version: parsedSummary.version } : {}),
    };
  } else {
    const summary = parsedSummary.value;
    const withSummary: ContextWorkContext = {
      threadSummary: summary,
      recentRounds: workContext.recentRounds,
      coreMemory: [],
    };
    const summaryTokens = countChecked(
      serializeSections(stablePrefix, withSummary, evidenceItems, volatileTail),
    );
    if (summaryTokens <= usableInputTokens) {
      workContext = withSummary;
      summaryManifest = { included: true, id: summary.id, version: summary.version };
    } else {
      // Omit the whole block; never slice summary.text to make a partial "covered" range fit.
      drop(dropped, {
        section: "workContext",
        id: summary.id,
        range: "threadSummary",
        reason: "budget",
      });
      summaryManifest = { included: false, reason: "budget", id: summary.id, version: summary.version };
    }
  }

  // Older pairs: add from newest to oldest. First pair that no longer fits stops the suffix;
  // every remaining older pair is dropped whole. A lone user or lone assistant is never emitted.
  let firstPairOverBudget = -1;
  for (let pairIndex = validPairs.length - 2; pairIndex >= 0; pairIndex -= 1) {
    const pair = validPairs[pairIndex]!;
    const withOlder: ContextWorkContext = {
      ...workContext,
      recentRounds: [roundSnapshot(pair), ...workContext.recentRounds],
    };
    const olderTokens = countChecked(
      serializeSections(stablePrefix, withOlder, evidenceItems, volatileTail),
    );
    if (olderTokens <= usableInputTokens) {
      workContext = withOlder;
    } else {
      firstPairOverBudget = pairIndex;
      break;
    }
  }
  if (firstPairOverBudget >= 0) {
    for (let pairIndex = firstPairOverBudget; pairIndex >= 0; pairIndex -= 1) {
      const pair = validPairs[pairIndex]!;
      drop(dropped, {
        section: "workContext",
        range: `recentMessages[${pair.userIndex}..${pair.assistantIndex}]`,
        reason: "budget",
      });
    }
  }

  // Dynamic (unpinned) memory is optional work-context material: each whole item is attempted
  // independently in input order and omissions are recorded.
  for (const item of memory.dynamic) {
    const withMemory: ContextWorkContext = {
      ...workContext,
      coreMemory: [...workContext.coreMemory, item],
    };
    const memoryTokens = countChecked(
      serializeSections(stablePrefix, withMemory, evidenceItems, volatileTail),
    );
    if (memoryTokens <= usableInputTokens) {
      workContext = withMemory;
    } else {
      drop(dropped, { section: "workContext", id: item.id, range: "coreMemory", reason: "budget" });
    }
  }

  // Evidence order is already priority-desc/input-asc. Attempt each whole item in that order;
  // if one cannot fit, lower-priority items may still fit. Numbering is only over included items.
  const includedEvidence: ParsedEvidence[] = [];
  for (const candidate of sortedEvidence) {
    const nextNumber = includedEvidence.length + 1;
    const item: ContextEvidenceItem = {
      n: nextNumber,
      kind: candidate.kind,
      id: candidate.id,
      title: candidate.title,
      excerpt: candidate.excerpt,
      ...(candidate.signature !== undefined ? { signature: candidate.signature } : {}),
      ...(candidate.revision !== undefined ? { revision: candidate.revision } : {}),
    };
    const withEvidence = [...evidenceItems, item];
    const evidenceTokens = countChecked(
      serializeSections(stablePrefix, workContext, withEvidence, volatileTail),
    );
    if (evidenceTokens <= usableInputTokens) {
      evidenceItems = withEvidence;
      includedEvidence.push(candidate);
    } else {
      drop(dropped, { section: "evidence", id: candidate.id, reason: "budget" });
    }
  }

  // Origin is last: whole or absent. A valid-but-too-large origin is omitted with reason budget;
  // an invalid/over-cap one was already dropped by parseOrigin. Nothing is ever sliced here.
  let originManifest: ContextOriginManifest;
  if (parsedOrigin.kind === "absent") {
    originManifest = { included: false, truncated: false, id: null };
  } else if (parsedOrigin.kind === "invalid") {
    originManifest = {
      included: false,
      truncated: false,
      id: parsedOrigin.id,
      reason: parsedOrigin.reason,
    };
  } else {
    const withOrigin: ContextVolatileTail = { ...baseVolatileTail, origin: parsedOrigin.value };
    const originTokens = countChecked(
      serializeSections(stablePrefix, workContext, evidenceItems, withOrigin),
    );
    if (originTokens <= usableInputTokens) {
      volatileTail = withOrigin;
      originManifest = { included: true, truncated: false, id: parsedOrigin.value.id };
    } else {
      drop(dropped, {
        section: "volatileTail",
        id: parsedOrigin.value.id,
        range: "origin",
        reason: "budget",
      });
      originManifest = {
        included: false,
        truncated: false,
        id: parsedOrigin.value.id,
        reason: "budget",
      };
    }
  }

  const evidenceSection: ContextEvidenceSection = { items: evidenceItems };
  const stablePrefixText = canonicalJson(stablePrefix);
  const workContextText = canonicalJson(workContext);
  const evidenceText = canonicalJson(evidenceSection);
  const volatileTailText = canonicalJson(volatileTail);
  const serialized = serializeSections(stablePrefix, workContext, evidenceItems, volatileTail);

  // Final accounting is measured on the exact returned strings. bySection counts each actual
  // section string separately; usedTokens counts the complete serialized prompt.
  const bySection: ContextSectionTokens = {
    stablePrefix: countChecked(stablePrefixText),
    workContext: countChecked(workContextText),
    evidence: countChecked(evidenceText),
    volatileTail: countChecked(volatileTailText),
  };
  const usedTokens = countChecked(serialized);
  if (usedTokens > usableInputTokens) {
    // Only possible with a stateful/inconsistent injected counter; still fail closed.
    budgetUnavailable({
      reason: "final_serialization_exceeds_budget",
      requiredTokens: usedTokens,
      usableInputTokens,
    });
  }
  const stablePrefixHash = sha256Hex(stablePrefixText);
  const stableManifest: ContextStableManifest = {
    constitutionVersion: constitution.version,
    self: self.source === "active"
      ? {
          source: "active",
          revisionId: self.revisionId,
          revisionNumber: self.revisionNumber,
          version: self.version,
        }
      : { source: "safe_fallback", fallbackKind: "neutral-safe", version: self.version },
    toolSchemaRefs: [...toolSchemaRefs],
    pinnedCoreMemory: memory.pinned.map((item) => ({ id: item.id, version: item.version })),
  };
  const stableInputsFingerprint = sha256Hex(canonicalJson({ stablePrefixHash, stable: stableManifest }));

  const includedPairs: ContextIncludedPair[] = workContext.recentRounds.map((round) => ({
    userMessageId: round.user.id,
    assistantMessageId: round.assistant.id,
    ...(round.user.threadId !== undefined ? { threadId: round.user.threadId } : {}),
  }));
  const evidenceMapping: ContextEvidenceMapping[] = includedEvidence.map((entry, index) => ({
    number: index + 1,
    sourceId: entry.id,
    kind: entry.kind,
    version: entry.revision ?? null,
    ...(entry.signature !== undefined ? { signature: entry.signature } : {}),
    priority: entry.priority,
    inputIndex: entry.inputIndex,
  }));
  const manifest: ContextManifest = {
    stable: stableManifest,
    summary: summaryManifest,
    includedPairs,
    includedMessageIds: workContext.recentRounds.flatMap((round) => [round.user.id, round.assistant.id]),
    includedDynamicMemoryIds: workContext.coreMemory.map((item) => item.id),
    evidenceMapping,
    origin: originManifest,
    dropped,
  };
  const usage: ContextBudgetUsage = {
    counterId: budget.counterId,
    contextWindowSource: budget.contextWindowSource,
    accounting: "injected-counter-estimate",
    providerExact: false,
    inputWindowTokens: budget.inputWindowTokens,
    outputReserveTokens: budget.outputReserveTokens,
    safetyMarginTokens: budget.safetyMarginTokens,
    toolSchemaReserveTokens: budget.toolSchemaReserveTokens,
    usableInputTokens,
    usedTokens,
    remainingTokens: usableInputTokens - usedTokens,
    bySection,
  };

  return {
    stablePrefix,
    workContext,
    evidence: evidenceSection,
    volatileTail,
    stablePrefixText,
    workContextText,
    evidenceText,
    volatileTailText,
    serialized,
    stablePrefixHash,
    stableInputsFingerprint,
    budget: usage,
    manifest,
  };
}

/** Small state-free facade for callers that prefer an assembler object. */
export class ContextAssembler {
  assemble(input: ContextAssembleInput): AssembledContext {
    return assembleCompanionContext(input);
  }

  static assemble(input: ContextAssembleInput): AssembledContext {
    return assembleCompanionContext(input);
  }
}

/**
 * Counter identity for the helper below. The `estimate:` prefix is deliberate: this is a
 * deterministic UTF-16 code-unit length proxy, not a provider tokenizer, and every
 * ContextBudgetUsage built from it stays `accounting: "injected-counter-estimate"` with
 * `providerExact: false`.
 */
export const CONTEXT_CHAR_ESTIMATE_COUNTER_ID = "estimate:utf-16-code-units-v1" as const;

/**
 * Deterministic character-count estimate for tests and explicitly non-production callers.
 * It never supplies a window, reserve or route: the caller must still pass complete
 * ContextTokenBudget facts (contextWindowSource, window and reserves).
 */
export function createCharEstimateCounter(): Pick<ContextTokenBudget, "counterId" | "countTokens"> {
  return Object.freeze({
    counterId: CONTEXT_CHAR_ESTIMATE_COUNTER_ID,
    countTokens: (text: string): number => {
      if (typeof text !== "string") throw new TypeError("char estimate counter expects a string");
      return text.length;
    },
  });
}
