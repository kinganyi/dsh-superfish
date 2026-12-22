/**
 * Companion automatic-summary scheduler (Phase II P2 opt-in policy).
 *
 * Pure, dependency-injected, single-flight orchestration over the explicit owner policy. It is
 * NOT a model tool and it never writes summaries itself: the only writer remains the injected
 * `CompanionThreadSummaryService` (or test fake) -> existing `CompanionThreadSummaryStore`.
 *
 * Guarantees:
 *  - Disabled policy (the default with no row) returns immediately with zero model calls, zero
 *    `summaryService.summarizeThread` calls and without even listing threads.
 *  - Enabled policy is still gated on the live owner profile BEFORE any thread listing or model
 *    work: `profile.allowContext !== true` -> skipped `context_disabled`; `profile.quiet === true`
 *    -> skipped `quiet`. A missing/throwing profile fails closed with zero calls and no listing.
 *  - A tick generates AT MOST ONE summary. Overlapping ticks return `{skipped:"busy"}`; there is
 *    no queue and no automatic retry/loop over all eligible threads.
 *  - Eligibility: non-empty thread, remaining new messages >= `minNewMessages`, no usable fresh
 *    active summary covering the latest seq, and per-thread in-memory cooldown elapsed. The
 *    cooldown map is not persisted; a failed/throwing generation attempt still starts cooldown
 *    to prevent storming, and a restart forgets it (one fresh attempt may be made).
 *  - `modelCalls` counts generator invocations, not mere attempts: a service result that never
 *    reached `generate` (e.g. `SUMMARY_ROLLUP_REQUIRED` / `SUMMARY_INPUT_TOO_LARGE`) is
 *    `modelCalls:0`. `didCallModel` from the service result is authoritative; unknown legacy
 *    shapes fall back to the pre-model error-code set.
 *  - Deterministic pre-model failures block that thread longer (cooldown * BLOCK_FACTOR, in
 *    memory only) and yield `skipped:"blocked"` until the block expires or the thread's latest
 *    seq changes (a new message clears the block so the thread can be retried); success clears
 *    the block. Ordinary errors use the normal per-thread cooldown.
 *  - Optional `tick({signal, timeoutMs})`: the automatic path passes a per-tick AbortSignal to
 *    `summarizeThread` and bounds the await (default 120s); a hung provider cannot pin `running`
 *    forever. Timeout/abort return safe tokens and never reject.
 *  - The service is always called with `{force:false}`; this module never creates messages,
 *    records, model-run ledger rows or attempts. `modelRunId` accounting is explicitly out of
 *    scope for this slice.
 *  - Results contain only safe codes/counts/ids/versions — never message text, summary text,
 *    prompts, provider errors or thrown exception text. `stats()` exposes in-memory counters and
 *    a bounded (last 50) content-free audit ring; optional `logger` receives the same tuples.
 */
import type { CompanionSummaryAutoPolicy } from "../domain/companion-summary-auto-policy.ts";
import type { DomainResult } from "../domain/types.ts";
import type { CompanionThreadSummaryRunResult } from "./companion-thread-summary-service.ts";
import type { CompanionThreadSummaryThreadState } from "../storage/companion-thread-summary-store.ts";

export const COMPANION_SUMMARY_AUTO_DEFAULT_COOLDOWN_SECONDS = 300 as const;

/** Default upper bound for one automatic `summarizeThread` await (milliseconds). */
export const COMPANION_SUMMARY_AUTO_DEFAULT_TIMEOUT_MS = 120_000 as const;

/** Multiplier applied to the policy cooldown for deterministic pre-model failures. */
export const COMPANION_SUMMARY_AUTO_DETERMINISTIC_BLOCK_FACTOR = 6 as const;

/**
 * Pre-model failures that cannot succeed by retrying the same thread state. They get a longer
 * in-memory block instead of being retried every cooldown window; a changed latest seq clears it.
 */
export const COMPANION_SUMMARY_AUTO_BLOCKED_FAILURE_CODES = Object.freeze([
  "SUMMARY_ROLLUP_REQUIRED",
  "SUMMARY_SOURCE_INCOMPLETE",
  "SUMMARY_SOURCE_FORGOTTEN",
  "SUMMARY_SOURCE_LIMIT_EXCEEDED",
  "SUMMARY_INPUT_TOO_LARGE",
  "SUMMARY_THREAD_NOT_FOUND",
  "SUMMARY_EMPTY_THREAD",
  "SUMMARY_INVALID",
] as const);

const BLOCKED_FAILURE_CODE_SET: ReadonlySet<string> = new Set(COMPANION_SUMMARY_AUTO_BLOCKED_FAILURE_CODES);

export interface CompanionSummaryAutoThreadRef {
  readonly id: string;
  readonly updatedAt?: string;
}

export type CompanionSummaryAutoSkipReason =
  | "disabled"
  | "context_disabled"
  | "quiet"
  | "busy"
  | "no_candidate"
  | "cooldown"
  | "blocked"
  | "up_to_date"
  | "failed"
  | "timeout"
  | "aborted";

export interface CompanionSummaryAutoTickResult {
  /** Actual model invocations in this tick (0 or 1); pre-model failures report 0. */
  readonly modelCalls: 0 | 1;
  /** Null only when a summary was generated; otherwise a fixed safe skip/failure token. */
  readonly skipped: CompanionSummaryAutoSkipReason | null;
  /** Safe identity/version only; summary text is never part of the scheduler result. */
  readonly generated?: { readonly threadId: string; readonly version: number };
  /** Count of safe internal failures; raw exception/storage text is never included. */
  readonly errors?: number;
  /** Fixed safe service error code for a failed outcome (never raw text); optional diagnostic. */
  readonly errorCode?: string;
}

/** Optional per-tick controls. `tick(nowOverride?: number)` remains supported. */
export interface CompanionSummaryAutoTickOptions {
  /** Caller abort signal (e.g. host dispose). An aborted tick starts no new work. */
  readonly signal?: AbortSignal;
  /** Upper bound for the chosen `summarizeThread` await; defaults to 120_000 ms. */
  readonly timeoutMs?: number;
  /** Epoch milliseconds override (same as the first positional argument). */
  readonly now?: number;
}

/** One content-free in-memory audit tuple (never includes message or summary text). */
export interface CompanionSummaryAutoAuditEntry {
  /** Epoch milliseconds of the tick's clock reading. */
  readonly at: number;
  /** Chosen thread id for this tick, or null when no thread was chosen. */
  readonly threadId: string | null;
  /** Safe outcome token: a skipped value, or "generated". */
  readonly outcome: string;
  /** Result-reported model invocation count for this tick. */
  readonly modelCalls: 0 | 1;
  /** Fixed safe error code of the failure, or null. */
  readonly errorCode: string | null;
}

export interface CompanionSummaryAutoSchedulerStats {
  readonly ticks: number;
  readonly modelCalls: number;
  readonly successes: number;
  readonly errors: number;
  readonly lastOutcomeCode: string | null;
  /** Last at most 50 content-free audit tuples, oldest first (a copy). */
  readonly recent: readonly CompanionSummaryAutoAuditEntry[];
}

export interface CompanionSummaryAutoSchedulerOptions {
  readonly policyStore: { get(): CompanionSummaryAutoPolicy };
  readonly threadSummaryStore: { readThreadState(threadId: string): CompanionThreadSummaryThreadState };
  readonly summaryService?: {
    summarizeThread(
      threadId: string,
      options?: { readonly force?: boolean; readonly signal?: AbortSignal; readonly sourceKind?: "summary_manual" | "summary_auto" },
    ): Promise<DomainResult<CompanionThreadSummaryRunResult>>;
  };
  /** Optional direct generator seam for tests; wins over `summaryService` when supplied. */
  readonly generate?: (
    threadId: string,
    context?: { readonly signal?: AbortSignal },
  ) => Promise<DomainResult<CompanionThreadSummaryRunResult>>;
  /** Thread listing seam (host passes `CompanionStore.threads`). Called only when enabled. */
  readonly listThreads: () => readonly CompanionSummaryAutoThreadRef[];
  /**
   * Live owner privacy switches (host passes `CompanionStore.profile`). Required for any model
   * access: a missing provider, a throw or a non-object result fails closed before listing.
   */
  readonly profile?: () => { readonly allowContext?: unknown; readonly quiet?: unknown } | null;
  /** Epoch milliseconds clock; `tick(now)` overrides it. */
  readonly now?: () => number;
  /** Optional audit sink; receives only the content-free tuple recorded in `stats().recent`. */
  readonly logger?: (entry: CompanionSummaryAutoAuditEntry) => void;
}

type GenerationRunner = (
  threadId: string,
  signal?: AbortSignal,
) => Promise<DomainResult<CompanionThreadSummaryRunResult>>;

type RunnerAttempt =
  | { readonly kind: "outcome"; readonly outcome: DomainResult<CompanionThreadSummaryRunResult> }
  | { readonly kind: "threw" }
  | { readonly kind: "timeout" }
  | { readonly kind: "aborted"; readonly started: boolean };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value;
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  if (typeof value !== "object" || value === null) return false;
  const signal = value as Partial<AbortSignal>;
  return typeof signal.aborted === "boolean"
    && typeof signal.addEventListener === "function"
    && typeof signal.removeEventListener === "function";
}

function safeFailure(modelCalls: 0 | 1, errors = 1): CompanionSummaryAutoTickResult {
  return { modelCalls, skipped: "failed", errors };
}

/**
 * Did this outcome invoke the generator? Prefer the service's explicit `didCallModel` (success
 * result field, or the fixed `detail.didCallModel` flag on an error result). For legacy fake
 * results that predate the field: generated=true means yes, and a known pre-model error code
 * means no; everything else stays conservatively 1.
 */
function didCallModelForOutcome(outcome: DomainResult<CompanionThreadSummaryRunResult>): boolean {
  if (outcome.ok) {
    const data = outcome.data as unknown;
    if (data && typeof data === "object" && typeof (data as { didCallModel?: unknown }).didCallModel === "boolean") {
      return (data as { didCallModel: boolean }).didCallModel;
    }
    return data !== null && typeof data === "object" && (data as { generated?: unknown }).generated === true;
  }
  const detail = outcome.detail as Readonly<Record<string, unknown>> | undefined;
  if (detail && typeof detail.didCallModel === "boolean") return detail.didCallModel;
  return !BLOCKED_FAILURE_CODE_SET.has(outcome.code);
}

export class CompanionSummaryAutoScheduler {
  private readonly policyStore: CompanionSummaryAutoSchedulerOptions["policyStore"];
  private readonly threadSummaryStore: CompanionSummaryAutoSchedulerOptions["threadSummaryStore"];
  private readonly listThreads: CompanionSummaryAutoSchedulerOptions["listThreads"];
  private readonly profile: CompanionSummaryAutoSchedulerOptions["profile"];
  private readonly now: (() => number) | undefined;
  private readonly logger: CompanionSummaryAutoSchedulerOptions["logger"];
  private readonly runner: GenerationRunner | null;
  private readonly lastAttemptAt = new Map<string, number>();
  /** In-memory deterministic-failure block: until epoch ms + the latest seq it applied to. */
  private readonly blockedUntil = new Map<string, { readonly until: number; readonly seq: number }>();
  private running = false;

  // In-memory audit only (never persisted; reset with the process). Content-free counters.
  private totalTicks = 0;
  private totalModelCalls = 0;
  private totalSuccesses = 0;
  private totalErrors = 0;
  private lastOutcomeCode: string | null = null;
  private readonly recent: CompanionSummaryAutoAuditEntry[] = [];
  private auditThreadId: string | null = null;
  private auditErrorCode: string | null = null;
  private auditAt = 0;

  constructor(options: CompanionSummaryAutoSchedulerOptions) {
    if (typeof options !== "object" || options === null) {
      throw new TypeError("CompanionSummaryAutoScheduler options 缺失");
    }
    if (!options.policyStore || typeof options.policyStore.get !== "function") {
      throw new TypeError("CompanionSummaryAutoScheduler 需要 policyStore.get");
    }
    if (!options.threadSummaryStore || typeof options.threadSummaryStore.readThreadState !== "function") {
      throw new TypeError("CompanionSummaryAutoScheduler 需要 threadSummaryStore.readThreadState");
    }
    if (typeof options.listThreads !== "function") {
      throw new TypeError("CompanionSummaryAutoScheduler 需要 listThreads");
    }
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new TypeError("CompanionSummaryAutoScheduler now 必须为函数");
    }
    if (options.profile !== undefined && typeof options.profile !== "function") {
      throw new TypeError("CompanionSummaryAutoScheduler profile 必须为函数");
    }
    if (options.generate !== undefined && typeof options.generate !== "function") {
      throw new TypeError("CompanionSummaryAutoScheduler generate 必须为函数");
    }
    if (options.logger !== undefined && typeof options.logger !== "function") {
      throw new TypeError("CompanionSummaryAutoScheduler logger 必须为函数");
    }
    if (
      options.summaryService !== undefined
      && (typeof options.summaryService !== "object" || options.summaryService === null
        || typeof options.summaryService.summarizeThread !== "function")
    ) {
      throw new TypeError("CompanionSummaryAutoScheduler summaryService 无效");
    }
    this.policyStore = options.policyStore;
    this.threadSummaryStore = options.threadSummaryStore;
    this.listThreads = options.listThreads;
    this.profile = options.profile;
    this.now = options.now;
    this.logger = options.logger;
    if (options.generate) {
      const generate = options.generate;
      this.runner = (threadId, signal) => generate(threadId, signal === undefined ? undefined : { signal });
    } else if (options.summaryService) {
      const service = options.summaryService;
      // Always non-forced: an up-to-date active summary is a no-op; no full rebuild is forced.
      // The signal is always supplied so a timeout can abort the in-flight generator stream.
      this.runner = (threadId, signal) => service.summarizeThread(threadId, {
        force: false,
        sourceKind: "summary_auto",
        ...(signal === undefined ? {} : { signal }),
      });
    } else {
      this.runner = null;
    }
  }

  /** In-memory content-free audit counters (process-local; nothing persisted). */
  stats(): CompanionSummaryAutoSchedulerStats {
    return {
      ticks: this.totalTicks,
      modelCalls: this.totalModelCalls,
      successes: this.totalSuccesses,
      errors: this.totalErrors,
      lastOutcomeCode: this.lastOutcomeCode,
      recent: this.recent.map((entry) => ({ ...entry })),
    };
  }

  /** Last at most 50 audit tuples (newest last), a copy. */
  recentAudit(): readonly CompanionSummaryAutoAuditEntry[] {
    return this.recent.map((entry) => ({ ...entry }));
  }

  /** Read-only diagnostic view for tests/ops; does not affect scheduling. */
  pendingCooldownThreads(nowMs: number, cooldownSeconds: number): readonly string[] {
    const cooldownMs = cooldownSeconds * 1000;
    const out = new Set<string>();
    for (const [threadId, at] of this.lastAttemptAt) {
      if (nowMs - at < cooldownMs) out.add(threadId);
    }
    for (const [threadId, block] of this.blockedUntil) {
      if (nowMs < block.until) out.add(threadId);
    }
    return [...out];
  }

  async tick(
    nowOverrideOrOptions?: number | CompanionSummaryAutoTickOptions,
    maybeOptions?: CompanionSummaryAutoTickOptions,
  ): Promise<CompanionSummaryAutoTickResult> {
    const options: CompanionSummaryAutoTickOptions =
      typeof nowOverrideOrOptions === "number"
        ? (maybeOptions ?? {})
        : (nowOverrideOrOptions ?? maybeOptions ?? {});
    const nowOverride = typeof nowOverrideOrOptions === "number" ? nowOverrideOrOptions : options.now;
    this.totalTicks += 1;
    this.auditThreadId = null;
    this.auditErrorCode = null;
    this.auditAt = typeof nowOverride === "number" ? nowOverride : 0;
    if (this.running) return this.finishTick({ modelCalls: 0, skipped: "busy" });
    if (options.signal !== undefined && !isAbortSignalLike(options.signal)) return this.finishTick(safeFailure(0));
    if (
      options.timeoutMs !== undefined
      && (typeof options.timeoutMs !== "number" || !Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
    ) return this.finishTick(safeFailure(0));
    if (options.signal?.aborted === true) return this.finishTick({ modelCalls: 0, skipped: "aborted" });
    this.running = true;
    let result: CompanionSummaryAutoTickResult;
    try {
      result = await this.runTick(nowOverride, options);
    } catch {
      // Never let a scheduler bug/read failure escape as raw text into host logs/results.
      result = safeFailure(0);
    } finally {
      this.running = false;
    }
    this.finishTick(result);
    return result;
  }

  private finishTick(result: CompanionSummaryAutoTickResult): CompanionSummaryAutoTickResult {
    this.totalModelCalls += result.modelCalls;
    if (result.skipped === null && result.generated !== undefined) this.totalSuccesses += 1;
    this.totalErrors += result.errors ?? 0;
    const outcome = result.skipped === null ? "generated" : result.skipped;
    this.lastOutcomeCode = outcome;
    const entry: CompanionSummaryAutoAuditEntry = {
      at: this.auditAt > 0 ? this.auditAt : Date.now(),
      threadId: this.auditThreadId,
      outcome,
      modelCalls: result.modelCalls,
      errorCode: this.auditErrorCode,
    };
    this.recent.push(entry);
    if (this.recent.length > 50) this.recent.shift();
    if (this.logger) {
      try {
        this.logger({ ...entry });
      } catch {
        /* an audit sink must never change scheduling */
      }
    }
    return result;
  }

  private async runTick(
    nowOverride?: number,
    tickOptions: CompanionSummaryAutoTickOptions = {},
  ): Promise<CompanionSummaryAutoTickResult> {
    let policy: CompanionSummaryAutoPolicy;
    try {
      policy = this.policyStore.get();
    } catch {
      return safeFailure(0);
    }
    // Default OFF: absent row -> disabled defaults. No listThreads/generator/service access.
    if (!policy || policy.enabled !== true) return { modelCalls: 0, skipped: "disabled" };
    if (
      !Number.isSafeInteger(policy.minNewMessages) || policy.minNewMessages < 1 || policy.minNewMessages > 50
      || !Number.isSafeInteger(policy.cooldownSeconds) || policy.cooldownSeconds < 30 || policy.cooldownSeconds > 86_400
    ) return safeFailure(0);

    // Owner privacy gate: the same `allowContext` / `quiet` switches that gate model-facing
    // recall also gate automatic summaries. Checked before clock/listThreads/state/model work,
    // on every tick (switching either off takes effect immediately, without a restart).
    if (typeof this.profile !== "function") return { modelCalls: 0, skipped: "context_disabled" };
    let profile: unknown;
    try {
      profile = this.profile();
    } catch {
      return safeFailure(0);
    }
    if (typeof profile !== "object" || profile === null) return safeFailure(0);
    const switches = profile as { readonly allowContext?: unknown; readonly quiet?: unknown };
    if (switches.allowContext !== true) return { modelCalls: 0, skipped: "context_disabled" };
    if (switches.quiet === true) return { modelCalls: 0, skipped: "quiet" };

    let nowMs: number;
    try {
      nowMs = nowOverride !== undefined ? nowOverride : (this.now ? this.now() : Date.now());
    } catch {
      return safeFailure(0);
    }
    if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return safeFailure(0);
    this.auditAt = nowMs;
    const cooldownMs = policy.cooldownSeconds * 1000;

    let listed: readonly CompanionSummaryAutoThreadRef[];
    try {
      listed = this.listThreads();
    } catch {
      return safeFailure(0);
    }
    if (!Array.isArray(listed)) return safeFailure(0);

    let stateErrors = 0;
    let sawCooling = false;
    let sawBlocked = false;
    const seen = new Set<string>();
    const eligible: Array<{ readonly id: string; readonly updatedAt: string; readonly latestSeq: number }> = [];
    for (const ref of listed as readonly unknown[]) {
      if (typeof ref !== "object" || ref === null) continue;
      const id = (ref as { readonly id?: unknown }).id;
      if (!isNonEmptyString(id) || seen.has(id)) continue;
      seen.add(id);
      let state: CompanionThreadSummaryThreadState;
      try {
        state = this.threadSummaryStore.readThreadState(id);
      } catch {
        stateErrors += 1;
        continue;
      }
      if (!state || typeof state !== "object") {
        stateErrors += 1;
        continue;
      }
      const latestSeq = Number(state.latestSeq);
      if (!Number.isSafeInteger(latestSeq) || latestSeq <= 0) continue; // empty/unknown thread
      // A usable active summary already covers the latest seq: nothing new to summarize.
      if (
        state.activeVersion !== null
        && typeof state.activeCoveredEndSeq === "number"
        && state.activeCoveredEndSeq >= latestSeq
      ) continue;
      const blocked = this.blockedUntil.get(id);
      if (blocked !== undefined) {
        if (blocked.seq !== latestSeq) {
          // A new message (seq advanced) invalidates the deterministic block: retry allowed.
          this.blockedUntil.delete(id);
          this.lastAttemptAt.delete(id);
        } else if (nowMs < blocked.until) {
          sawBlocked = true;
          continue;
        } else {
          this.blockedUntil.delete(id);
        }
      }
      const baseline = typeof state.previousCoveredEndSeq === "number" && Number.isSafeInteger(state.previousCoveredEndSeq)
        ? Math.max(0, state.previousCoveredEndSeq)
        : 0;
      const pending = latestSeq - baseline;
      if (pending < policy.minNewMessages) continue;
      const last = this.lastAttemptAt.get(id);
      if (last !== undefined && nowMs - last < cooldownMs) {
        sawCooling = true;
        continue;
      }
      const updatedAt = typeof (ref as { readonly updatedAt?: unknown }).updatedAt === "string"
        ? String((ref as { readonly updatedAt?: unknown }).updatedAt)
        : "";
      eligible.push({ id, updatedAt, latestSeq });
    }

    if (eligible.length === 0) {
      if (sawBlocked) return { modelCalls: 0, skipped: "blocked", ...(stateErrors > 0 ? { errors: stateErrors } : {}) };
      if (sawCooling) return { modelCalls: 0, skipped: "cooldown", ...(stateErrors > 0 ? { errors: stateErrors } : {}) };
      if (stateErrors > 0) return safeFailure(0, stateErrors);
      return { modelCalls: 0, skipped: "no_candidate" };
    }

    // Least-recently attempted first (never attempted = -Infinity), then oldest updatedAt, id.
    eligible.sort((a, b) => {
      const la = this.lastAttemptAt.get(a.id);
      const lb = this.lastAttemptAt.get(b.id);
      const va = la === undefined ? Number.NEGATIVE_INFINITY : la;
      const vb = lb === undefined ? Number.NEGATIVE_INFINITY : lb;
      if (va !== vb) return va < vb ? -1 : 1;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? -1 : 1;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
    const chosen = eligible[0]!;
    const runner = this.runner;
    if (!runner) return safeFailure(0, stateErrors + 1);

    // Record before awaiting: a failing/throwing attempt consumes cooldown and overlap protection
    // is enforced by `running`. No retry loop, only this single chosen thread is attempted.
    this.lastAttemptAt.set(chosen.id, nowMs);
    this.auditThreadId = chosen.id;
    const timeoutMs = tickOptions.timeoutMs ?? COMPANION_SUMMARY_AUTO_DEFAULT_TIMEOUT_MS;
    let attempt: RunnerAttempt;
    try {
      attempt = await this.awaitRunner(chosen.id, timeoutMs, tickOptions.signal);
    } catch {
      attempt = { kind: "threw" };
    }
    if (attempt.kind === "timeout") {
      this.auditErrorCode = "timeout";
      return { modelCalls: 1, skipped: "timeout", errors: 1 + stateErrors };
    }
    if (attempt.kind === "aborted") {
      this.auditErrorCode = "aborted";
      return { modelCalls: attempt.started ? 1 : 0, skipped: "aborted", errors: (attempt.started ? 1 : 0) + stateErrors };
    }
    if (attempt.kind === "threw") {
      return { modelCalls: 1, skipped: "failed", errors: 1 + stateErrors };
    }
    const outcome = attempt.outcome;
    if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") {
      return { modelCalls: 1, skipped: "failed", errors: 1 + stateErrors };
    }
    if (!outcome.ok) {
      const called = didCallModelForOutcome(outcome);
      this.auditErrorCode = outcome.code;
      if (!called && BLOCKED_FAILURE_CODE_SET.has(outcome.code)) {
        this.blockedUntil.set(chosen.id, {
          until: nowMs + cooldownMs * COMPANION_SUMMARY_AUTO_DETERMINISTIC_BLOCK_FACTOR,
          seq: chosen.latestSeq,
        });
      }
      return { modelCalls: called ? 1 : 0, skipped: "failed", errors: 1 + stateErrors, errorCode: outcome.code };
    }
    const data = outcome.data;
    if (data && typeof data === "object" && data.generated === true) {
      const version = data.summary && typeof data.summary === "object" ? data.summary.version : undefined;
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
        return { modelCalls: 1, skipped: "failed", errors: 1 + stateErrors };
      }
      this.blockedUntil.delete(chosen.id);
      return {
        modelCalls: 1,
        skipped: null,
        generated: { threadId: chosen.id, version },
        ...(stateErrors > 0 ? { errors: stateErrors } : {}),
      };
    }
    if (data && typeof data === "object" && data.generated === false) {
      // Service found the summary up-to-date and did not generate (no new version written).
      this.blockedUntil.delete(chosen.id);
      return { modelCalls: 0, skipped: "up_to_date", ...(stateErrors > 0 ? { errors: stateErrors } : {}) };
    }
    return { modelCalls: didCallModelForOutcome(outcome) ? 1 : 0, skipped: "failed", errors: 1 + stateErrors };
  }

  /**
   * Await the chosen runner with an optional caller signal and a hard timeout. The timeout
   * aborts the internal controller (passed as the service signal) and wins the race even if a
   * fake/buggy runner ignores the signal. Late settlement is absorbed so it can never become an
   * unhandled rejection.
   */
  private async awaitRunner(
    threadId: string,
    timeoutMs: number,
    external: AbortSignal | undefined,
  ): Promise<RunnerAttempt> {
    if (external?.aborted === true) return { kind: "aborted", started: false };
    const runner = this.runner;
    if (!runner) return { kind: "threw" };
    const controller = new AbortController();
    let started = false;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    return await new Promise<RunnerAttempt>((resolve) => {
      const finish = (attempt: RunnerAttempt): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        if (external !== undefined) external.removeEventListener("abort", onExternalAbort);
        resolve(attempt);
      };
      const onExternalAbort = (): void => {
        try { controller.abort(); } catch { /* ignore */ }
        finish({ kind: "aborted", started });
      };
      if (external !== undefined) external.addEventListener("abort", onExternalAbort, { once: true });
      timer = setTimeout(() => {
        try { controller.abort(); } catch { /* ignore */ }
        finish({ kind: "timeout" });
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      started = true;
      let pending: Promise<DomainResult<CompanionThreadSummaryRunResult>>;
      try {
        pending = runner(threadId, controller.signal);
      } catch {
        finish({ kind: "threw" });
        return;
      }
      Promise.resolve(pending).then(
        (outcome) => finish({ kind: "outcome", outcome }),
        () => finish({ kind: "threw" }),
      );
    });
  }
}
