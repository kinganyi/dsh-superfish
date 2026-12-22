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
 *  - The service is always called with `{force:false}`; this module never creates messages,
 *    records, model-run ledger rows or attempts. `modelRunId` accounting is explicitly out of
 *    scope for this slice.
 *  - Results contain only safe codes/counts/ids/versions — never message text, summary text,
 *    prompts, provider errors or thrown exception text.
 */
import type { CompanionSummaryAutoPolicy } from "../domain/companion-summary-auto-policy.ts";
import type { DomainResult } from "../domain/types.ts";
import type { CompanionThreadSummaryRunResult } from "./companion-thread-summary-service.ts";
import type { CompanionThreadSummaryThreadState } from "../storage/companion-thread-summary-store.ts";

export const COMPANION_SUMMARY_AUTO_DEFAULT_COOLDOWN_SECONDS = 300 as const;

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
  | "up_to_date"
  | "failed";

export interface CompanionSummaryAutoTickResult {
  /** Number of generation attempts started in this tick (0 or 1). */
  readonly modelCalls: 0 | 1;
  /** Null only when a summary was generated; otherwise a fixed safe skip/failure token. */
  readonly skipped: CompanionSummaryAutoSkipReason | null;
  /** Safe identity/version only; summary text is never part of the scheduler result. */
  readonly generated?: { readonly threadId: string; readonly version: number };
  /** Count of safe internal failures; raw exception/storage text is never included. */
  readonly errors?: number;
}

export interface CompanionSummaryAutoSchedulerOptions {
  readonly policyStore: { get(): CompanionSummaryAutoPolicy };
  readonly threadSummaryStore: { readThreadState(threadId: string): CompanionThreadSummaryThreadState };
  readonly summaryService?: {
    summarizeThread(
      threadId: string,
      options?: { readonly force?: boolean },
    ): Promise<DomainResult<CompanionThreadSummaryRunResult>>;
  };
  /** Optional direct generator seam for tests; wins over `summaryService` when supplied. */
  readonly generate?: (
    threadId: string,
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
}

type GenerationRunner = (threadId: string) => Promise<DomainResult<CompanionThreadSummaryRunResult>>;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value;
}

function safeFailure(modelCalls: 0 | 1, errors = 1): CompanionSummaryAutoTickResult {
  return { modelCalls, skipped: "failed", errors };
}

export class CompanionSummaryAutoScheduler {
  private readonly policyStore: CompanionSummaryAutoSchedulerOptions["policyStore"];
  private readonly threadSummaryStore: CompanionSummaryAutoSchedulerOptions["threadSummaryStore"];
  private readonly listThreads: CompanionSummaryAutoSchedulerOptions["listThreads"];
  private readonly profile: CompanionSummaryAutoSchedulerOptions["profile"];
  private readonly now: (() => number) | undefined;
  private readonly runner: GenerationRunner | null;
  private readonly lastAttemptAt = new Map<string, number>();
  private running = false;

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
    if (options.generate) {
      const generate = options.generate;
      this.runner = (threadId) => generate(threadId);
    } else if (options.summaryService) {
      const service = options.summaryService;
      // Always non-forced: an up-to-date active summary is a no-op; no full rebuild is forced.
      this.runner = (threadId) => service.summarizeThread(threadId, { force: false });
    } else {
      this.runner = null;
    }
  }

  /** Read-only diagnostic view for tests/ops; does not affect scheduling. */
  pendingCooldownThreads(nowMs: number, cooldownSeconds: number): readonly string[] {
    const cooldownMs = cooldownSeconds * 1000;
    const out: string[] = [];
    for (const [threadId, at] of this.lastAttemptAt) {
      if (nowMs - at < cooldownMs) out.push(threadId);
    }
    return out;
  }

  async tick(nowOverride?: number): Promise<CompanionSummaryAutoTickResult> {
    if (this.running) return { modelCalls: 0, skipped: "busy" };
    this.running = true;
    try {
      return await this.runTick(nowOverride);
    } catch {
      // Never let a scheduler bug/read failure escape as raw text into host logs/results.
      return safeFailure(0);
    } finally {
      this.running = false;
    }
  }

  private async runTick(nowOverride?: number): Promise<CompanionSummaryAutoTickResult> {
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
    const seen = new Set<string>();
    const eligible: Array<{ readonly id: string; readonly updatedAt: string }> = [];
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
      eligible.push({ id, updatedAt });
    }

    if (eligible.length === 0) {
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
    let outcome: DomainResult<CompanionThreadSummaryRunResult>;
    try {
      outcome = await runner(chosen.id);
    } catch {
      return { modelCalls: 1, skipped: "failed", errors: 1 + stateErrors };
    }
    if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") {
      return { modelCalls: 1, skipped: "failed", errors: 1 + stateErrors };
    }
    if (!outcome.ok) {
      return { modelCalls: 1, skipped: "failed", errors: 1 + stateErrors };
    }
    const data = outcome.data;
    if (data && typeof data === "object" && data.generated === true) {
      const version = data.summary && typeof data.summary === "object" ? data.summary.version : undefined;
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
        return { modelCalls: 1, skipped: "failed", errors: 1 + stateErrors };
      }
      return {
        modelCalls: 1,
        skipped: null,
        generated: { threadId: chosen.id, version },
        ...(stateErrors > 0 ? { errors: stateErrors } : {}),
      };
    }
    if (data && typeof data === "object" && data.generated === false) {
      // Service found the summary up-to-date and did not generate (no new version written).
      return { modelCalls: 0, skipped: "up_to_date", ...(stateErrors > 0 ? { errors: stateErrors } : {}) };
    }
    return { modelCalls: 1, skipped: "failed", errors: 1 + stateErrors };
  }
}
