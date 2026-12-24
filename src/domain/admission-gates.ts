/**
 * Admission gates — deterministic four-gate evaluator (`src/domain/admission-gates.ts`).
 *
 * v2.7 A2: this module is the TypeScript realisation of the gate semantics that previously existed
 * ONLY in the frozen legacy repo, reference `legacy superfish/memory/admission.py:39-129`.
 * In the new repo `gates_json` was a column that got written and read but never judged, so
 * "四门记分卡" had no executable at all.
 *
 * Semantics are aligned to the legacy authority on purpose — do not invent new rules here:
 *
 *   structure     kind must be a known memory kind; title 1–200 chars; body 1–16 KiB (procedure up to
 *                 32 KiB); and NO unredacted credential content (detected via `redact.ts` rules).
 *   size          per-kind byte ceiling plus the per-scope quota check.
 *   replay        EVIDENCE-BASED. "Passed" means the replay command's stdout digest matched
 *                 byte-for-byte. This module cannot run a replay itself; without evidence the gate
 *                 reports `not_run` — it never pretends to pass.
 *   no_regression EVIDENCE-BASED, and the baseline is THE CURRENTLY LIVE revision — not the previous
 *                 proposal. Mixing those up lets through a candidate that beats the last proposal but
 *                 regresses the live version, i.e. a negative optimisation.
 *
 * Layer discipline: pure domain, zero `@deepseek-ai/*` imports, no I/O, no clock, fully unit-testable.
 */
import { containsUnredactedCredential, redactCorpusText } from "./redact.ts";

/** Outcome of one gate. `not_run` is a first-class state — never fold it into `pass`. */
export type GateStatus = "pass" | "fail" | "not_run";

export interface GateResult {
  readonly status: GateStatus;
  readonly detail?: string;
  /** replay only — the command that was replayed. */
  readonly command?: string;
  /** replay only — replay process exit code. */
  readonly exit_code?: number;
  /** replay only — SHA-256 of the replay stdout. */
  readonly output_digest?: string;
  /** no_regression only — locator of the live baseline this candidate was compared against. */
  readonly baseline?: string;
  /** no_regression only — regression cases that passed / failed against that baseline. */
  readonly passed?: number;
  readonly failed?: number;
  /**
   * replay only (optional) — how the replay evidence was produced. v2.9 uses
   * `deterministic_text_contract_replay` to disclose that the replay is a deterministic
   * text-contract match over the active cases, NOT real command execution. Legacy evidence
   * has no method.
   */
  readonly method?: string;
}

export interface GatesResult {
  readonly structure: GateResult;
  readonly size: GateResult;
  readonly replay: GateResult;
  readonly no_regression: GateResult;
  /** `pass` only when every gate passes; otherwise the worst status wins (`fail` > `not_run`). */
  readonly overall: GateStatus;
}

/** Canonical gate order, mirrored from the legacy `GATE_ORDER`. */
export const GATE_ORDER = ["structure", "size", "replay", "no_regression"] as const;
export type GateName = (typeof GATE_ORDER)[number];

/** Memory kinds that may pass the structure gate. */
export const ADMISSION_KINDS = ["rule", "lesson", "procedure", "preference", "identity", "fact", "artifact"] as const;
export type AdmissionKind = (typeof ADMISSION_KINDS)[number];

/** Body ceilings in bytes, aligned with the legacy S6A split. */
export const DEFAULT_BODY_LIMIT_BYTES = 16_384;
export const PROCEDURE_BODY_LIMIT_BYTES = 32_768;

export const TITLE_MIN_CHARS = 1;
export const TITLE_MAX_CHARS = 200;

/** Default per-scope memory quota, aligned with the legacy `memory_quota["role"]`. */
export const DEFAULT_SCOPE_QUOTA = 500;

/**
 * Active-write helper for callers that prefer auto-redacting text before persisting.
 * Pure function: never mutates inputs and preserves surrounding non-secret prose.
 * The structure gate itself rejects unredacted credentials via `containsUnredactedCredential`,
 * keeping the original rejection reason while no longer false-positiving on `sk-learn` or hashes.
 */
export function redactMemoryTextForWrite(text: string): string {
  if (typeof text !== "string" || text.length === 0) return "";
  return redactCorpusText(text, 0).storedText;
}

function bodyLimitFor(kind: string): number {
  return kind === "procedure" ? PROCEDURE_BODY_LIMIT_BYTES : DEFAULT_BODY_LIMIT_BYTES;
}

/** UTF-8 byte length without pulling in a Node Buffer dependency (domain layer stays portable). */
function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      // surrogate pair -> 4 bytes, consume the low surrogate
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * structure gate — kind / title / body size / credential-shaped content.
 * Mirrors legacy `_structure_gate`.
 */
export function evaluateStructureGate(params: {
  readonly kind: string;
  readonly title: string;
  readonly body: string;
}): GateResult {
  const kind = params.kind.trim();
  if (!(ADMISSION_KINDS as readonly string[]).includes(kind)) {
    return { status: "fail", detail: "不支持的内容类型，请重新选择" };
  }

  const title = params.title;
  if (title.length < TITLE_MIN_CHARS || title.length > TITLE_MAX_CHARS) {
    return { status: "fail", detail: `标题长度需在 ${String(TITLE_MIN_CHARS)}–${String(TITLE_MAX_CHARS)} 字之间（当前 ${String(title.length)} 字）` };
  }

  const bodyBytes = utf8Bytes(params.body);
  const limit = bodyLimitFor(kind);
  if (bodyBytes < 1 || bodyBytes > limit) {
    return { status: "fail", detail: `正文长度需在 1–${String(limit)} 字节之间（当前 ${String(bodyBytes)} 字节）` };
  }

  if (containsUnredactedCredential(params.body) || containsUnredactedCredential(title)) {
    return { status: "fail", detail: "疑似凭证：内容包含密钥或访问令牌，请删除后再试" };
  }

  return { status: "pass", detail: "结构检查通过" };
}

/**
 * size gate — per-kind byte ceiling plus the per-scope quota.
 * Mirrors legacy `_size_gate`. `usedInScope` is supplied by the caller (this layer does no I/O).
 */
export function evaluateSizeGate(params: {
  readonly kind: string;
  readonly body: string;
  readonly usedInScope?: number;
  readonly scopeQuota?: number;
}): GateResult {
  const bodyBytes = utf8Bytes(params.body);
  const limit = bodyLimitFor(params.kind.trim());
  if (bodyBytes > limit) {
    return { status: "fail", detail: `正文超过上限（${String(limit)} 字节）` };
  }

  // Quota is only meaningful when the caller knows the current usage; absent that, size is
  // satisfied by the byte ceiling alone rather than inventing a usage number.
  if (params.usedInScope !== undefined) {
    const quota = params.scopeQuota ?? DEFAULT_SCOPE_QUOTA;
    if (quota > 0 && params.usedInScope >= quota) {
      return { status: "fail", detail: `该范围已满（${String(params.usedInScope)}/${String(quota)}）` };
    }
    return { status: "pass", detail: `大小检查通过：${String(bodyBytes)}/${String(limit)} 字节，使用量 ${String(params.usedInScope)}/${String(quota)}` };
  }

  return { status: "pass", detail: `大小检查通过：${String(bodyBytes)}/${String(limit)} 字节` };
}

/**
 * replay gate — evidence based. Mirrors legacy `_replay_gate`.
 * "Passed" requires `status === "pass"` AND `exit_code === 0`; a byte-for-byte stdout digest match
 * is what the evidence's `output_digest` represents. Without evidence this returns `not_run`.
 */
export function evaluateReplayGate(evidence: unknown): GateResult {
  const value = evidence as { status?: unknown; exit_code?: unknown; command?: unknown; output_digest?: unknown; reason?: unknown } | undefined;
  if (value === undefined || value === null || typeof value !== "object") {
    return {
      status: "not_run",
      detail: "缺少用例回放结果，无法确认是否通过",
    };
  }
  if (String(value.status) === "not_run") {
    return { status: "not_run", detail: String(value.reason ?? "尚未进行用例回放") };
  }
  const exitCode = Number(value.exit_code ?? -1);
  if (String(value.status) === "pass" && exitCode === 0) {
    return {
      status: "pass",
      command: typeof value.command === "string" ? value.command : "",
      exit_code: 0,
      output_digest: typeof value.output_digest === "string" ? value.output_digest : "",
    };
  }
  return { status: "fail", detail: "用例回放未通过（回放失败或结果不匹配）" };
}

/**
 * no_regression gate — evidence based. Mirrors legacy `_no_regression_gate`.
 * The baseline in the evidence MUST be the currently live revision; `failed === 0` is required.
 */
export function evaluateNoRegressionGate(evidence: unknown): GateResult {
  const value = evidence as { status?: unknown; failed?: unknown; passed?: unknown; baseline?: unknown; reason?: unknown } | undefined;
  if (value === undefined || value === null || typeof value !== "object") {
    return {
      status: "not_run",
      detail: "缺少历史回归结果，无法确认是否退化",
    };
  }
  if (String(value.status) === "not_run") {
    return { status: "not_run", detail: String(value.reason ?? "尚未进行历史回归对比") };
  }
  const failed = Number(value.failed ?? -1);
  if (String(value.status) === "pass" && failed === 0) {
    return {
      status: "pass",
      baseline: typeof value.baseline === "string" ? value.baseline : "",
      passed: Number(value.passed ?? 0),
      failed: 0,
    };
  }
  return {
    status: "fail",
    detail: `历史回归未通过：${Number.isFinite(failed) ? `${String(failed)} 条用例失败` : "存在失败用例"}，基线应为当前已发布版本`,
  };
}

/** Aggregate: `pass` only when every gate passes; `fail` outranks `not_run`. */
export function aggregateGateStatus(results: readonly GateResult[]): GateStatus {
  if (results.some((r) => r.status === "fail")) return "fail";
  if (results.some((r) => r.status === "not_run")) return "not_run";
  return "pass";
}

/**
 * Evaluate all four gates.
 *
 * `requireEvidence` is the difference between the two lifecycle steps:
 *   - submit  (`false`): only structure + size are decidable without external evidence, so those two
 *                        must pass; replay / no_regression are reported but not blocking.
 *   - publish (`true`):  all four must pass. A missing replay / no_regression baseline is a real
 *                        blocker, not a formality — silently widening it would reintroduce exactly
 *                        the "记分卡只有数字没有判定" hole this module exists to close.
 */
export function evaluateGates(
  input: {
    readonly kind: string;
    readonly title: string;
    readonly body: string;
    readonly usedInScope?: number;
    readonly scopeQuota?: number;
    readonly replayEvidence?: unknown;
    readonly noRegressionEvidence?: unknown;
  },
  options: { readonly requireEvidence?: boolean } = {},
): GatesResult {
  const structure = evaluateStructureGate({ kind: input.kind, title: input.title, body: input.body });
  const size = evaluateSizeGate({
    kind: input.kind,
    body: input.body,
    ...(input.usedInScope === undefined ? {} : { usedInScope: input.usedInScope }),
    ...(input.scopeQuota === undefined ? {} : { scopeQuota: input.scopeQuota }),
  });
  const replay = evaluateReplayGate(input.replayEvidence);
  const no_regression = evaluateNoRegressionGate(input.noRegressionEvidence);

  const mandatory = options.requireEvidence === true ? [structure, size, replay, no_regression] : [structure, size];
  return { structure, size, replay, no_regression, overall: aggregateGateStatus(mandatory) };
}

/** Human-readable one-liner for a gate bundle, for error messages and audit rows. */
export function describeGates(result: GatesResult): string {
  const gateLabel: Readonly<Record<GateName, string>> = {
    structure: "结构检查",
    size: "大小检查",
    replay: "用例回放",
    no_regression: "历史回归",
  };
  const statusLabel: Readonly<Record<GateStatus, string>> = {
    pass: "通过",
    fail: "未通过",
    not_run: "未完成",
  };
  return `发布检查：${GATE_ORDER.map((name) => `${gateLabel[name]}${statusLabel[result[name].status]}`).join("、")}`;
}

/** Read a gate bundle back out of a stored `gates_json` payload, tolerating legacy / empty shapes. */
export function parseStoredGates(raw: unknown): GatesResult | null {
  if (raw === null || raw === undefined || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const pick = (name: GateName): GateResult => {
    const entry = obj[name];
    if (entry === null || entry === undefined || typeof entry !== "object") return { status: "not_run" };
    const rec = entry as Record<string, unknown>;
    const status = String(rec.status ?? "not_run");
    return {
      status: status === "pass" || status === "fail" ? status : "not_run",
      ...(typeof rec.detail === "string" ? { detail: rec.detail } : {}),
      ...(typeof rec.command === "string" ? { command: rec.command } : {}),
      ...(typeof rec.exit_code === "number" ? { exit_code: rec.exit_code } : {}),
      ...(typeof rec.output_digest === "string" ? { output_digest: rec.output_digest } : {}),
      ...(typeof rec.baseline === "string" ? { baseline: rec.baseline } : {}),
      ...(typeof rec.passed === "number" ? { passed: rec.passed } : {}),
      ...(typeof rec.failed === "number" ? { failed: rec.failed } : {}),
      ...(typeof rec.method === "string" ? { method: rec.method } : {}),
    };
  };
  const result: GatesResult = {
    structure: pick("structure"),
    size: pick("size"),
    replay: pick("replay"),
    no_regression: pick("no_regression"),
    overall: "not_run",
  };
  return {
    ...result,
    overall: aggregateGateStatus([result.structure, result.size, result.replay, result.no_regression]),
  };
}
