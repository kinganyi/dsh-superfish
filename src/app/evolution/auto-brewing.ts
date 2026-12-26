/**
 * Layer 3 — Background auto-preflight controller for brewing evolution proposals.
 *
 * IN-010 hides the 「酝酿与暂缓」 tab and lets its retry work run in the background.
 * This module only orchestrates existing reads and writes:
 *   - reads the existing engine view (`getEvolutionInbox().data.brewing`);
 *   - calls the existing `engine.preflightEvolutionProposal(proposalId)`.
 * It imports no HTTP route and changes no database schema.
 *
 * Cooldown state is process-local only: `mem_admissions` has no persisted preflight
 * count / last_preflight_at / next_retry_at column (only `preflight_json`, which is the
 * preflight verdict summary, not a scheduler ledger). Every proposal keeps its own
 * { failCount, nextEligibleAt } in the Map below.
 *
 * Outcome rules:
 *   - preflight ok, readyState still `brewing` → a normal "not ripe yet" pass: no
 *     failure recorded, failCount unchanged, next check after the fixed `unreadyIntervalMs`
 *     (default 30 000 ms — never doubles).
 *   - preflight ok, readyState != `brewing` → the proposal left brewing: forget it.
 *   - `DomainResult.ok === false` or an exception → a real failure: failCount += 1 and
 *     wait min(maxCooldownMs, baseCooldownMs * 2 ** (failCount - 1)).
 *
 * Snoozed proposals (`preflight.snoozed === true`) are strictly skipped — a manual
 * snooze is a human decision and `runPreflightForProposal` would overwrite it. The
 * evolution page offers an explicit "恢复暂缓提案进行预检" action which calls the
 * original `/evolution/proposals/:id/preflight` route; after that they resume here.
 *
 * Fairness: getEvolutionInbox() has a fixed `ORDER BY proposed_at DESC LIMIT 40` window.
 * A tick filters due candidates first, then takes at most `batchSize` from a round-robin
 * cursor (last picked proposalId). Tracked state is only dropped after `staleTtlMs`
 * (default 2 h) without being seen in the candidate list, so the 40-row window cannot
 * silently reset cooldowns. There is no other public engine query that can page
 * `ready_state='brewing'` (verified in the storage port: only getEvolutionInbox's 40-row
 * `brewing` array exists); proposals outside the 40 window roll in as the front matures.
 */

import type { DomainResult, Effect } from "../../domain/types.ts";

export const AUTO_BREWING_DEFAULT_INTERVAL_MS = 30_000;
export const AUTO_BREWING_DEFAULT_BASE_COOLDOWN_MS = 60_000;
export const AUTO_BREWING_DEFAULT_MAX_COOLDOWN_MS = 900_000;
export const AUTO_BREWING_DEFAULT_BATCH_SIZE = 5;
export const AUTO_BREWING_DEFAULT_UNREADY_INTERVAL_MS = 30_000;
export const AUTO_BREWING_DEFAULT_STALE_TTL_MS = 7_200_000;

/** Only the fields the controller reads. Extra fields (a full DecisionProposalView) are fine. */
export interface AutoBrewingProposalLike {
  readonly proposalId?: string;
  /** snake_case compatibility for raw projection rows. */
  readonly proposal_id?: string;
  readonly id?: string;
  readonly status?: string;
  readonly readyState?: string;
  readonly ready_state?: string;
  /** PreflightCheckSummary (object, or a JSON string from a raw row). */
  readonly preflight?: unknown;
  readonly preflight_json?: unknown;
}

export interface AutoBrewingRunnerOptions {
  /** The current full set of `ready_state === 'brewing'` proposals for this tick. */
  readonly listBrewing: () => ReadonlyArray<AutoBrewingProposalLike>;
  /** Existing engine call: `engine.preflightEvolutionProposal(proposalId)`. */
  readonly preflight: (proposalId: string) => DomainResult<unknown> | Promise<DomainResult<unknown>>;
  /**
   * MUST be supplied by the host wiring: `(effects) => outbox.flush(effects)`.
   * Every non-empty preflight `DomainResult.effects` (ok true OR ok false) is flushed
   * exactly once so `notify_proposal_ready` reaches sf_attention; a flush failure is
   * caught here (counts as a failure for that proposal) and never becomes an unhandled rejection.
   */
  readonly flushEffects?: (effects: readonly Effect[]) => void | Promise<void>;
  /** Injectable clock (epoch ms) for deterministic tests. */
  readonly now?: () => number;
  /** Interval between background ticks; default 30 000 ms. */
  readonly intervalMs?: number;
  /** First real-failure cooldown; default 60 000 ms. */
  readonly baseCooldownMs?: number;
  /** Exponential backoff ceiling; default 900 000 ms. */
  readonly maxCooldownMs?: number;
  /** At most this many due proposals are handled in one tick; default 5. */
  readonly batchSize?: number;
  /** Fixed interval after a normal "still brewing" pass; default 30 000 ms (never doubles). */
  readonly unreadyIntervalMs?: number;
  /** Drop an unseen tracked proposal only after this long; default 7 200 000 ms (2 h). */
  readonly staleTtlMs?: number;
  readonly setIntervalFn?: (callback: () => void, intervalMs: number) => unknown;
  readonly clearIntervalFn?: (handle: unknown) => void;
}

export interface AutoBrewingTrackedState {
  readonly proposalId: string;
  readonly failCount: number;
  readonly nextEligibleAt: number;
}

export interface AutoBrewingRunner {
  /** Idempotent: repeated calls while started never create a second timer. */
  start(): void;
  /** Idempotent: clears the timer and makes tick() a no-op until start() is called again. */
  stop(): void;
  /** One single-flight pass. Never throws: per-proposal errors only affect that proposal. */
  tick(): Promise<void>;
  /** Read-only copy of the in-memory cooldown ledger (ops diagnostics / tests). */
  snapshot(): readonly AutoBrewingTrackedState[];
}

/** Cooldown after the Nth consecutive real failure (N >= 1): base, 2×base, 4×base … capped. */
export function autoBrewingBackoffMs(
  failCount: number,
  baseCooldownMs: number,
  maxCooldownMs: number,
): number {
  const n = Math.max(1, Math.floor(failCount));
  return Math.min(maxCooldownMs, baseCooldownMs * 2 ** (n - 1));
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : fallback;
}

function readProposalId(item: AutoBrewingProposalLike | null | undefined): string | null {
  if (!item || typeof item !== "object") return null;
  const raw = item as { proposalId?: unknown; proposal_id?: unknown; id?: unknown };
  for (const candidate of [raw.proposalId, raw.proposal_id, raw.id]) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return null;
}

function readReadyState(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const raw = data as { readyState?: unknown; ready_state?: unknown };
  if (typeof raw.readyState === "string") return raw.readyState;
  if (typeof raw.ready_state === "string") return raw.ready_state;
  return null;
}

function readStatus(item: AutoBrewingProposalLike): string | null {
  const raw = item as { status?: unknown };
  return typeof raw.status === "string" ? raw.status : null;
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** True when preflight_json / preflight marks the proposal as manually snoozed. */
function isSnoozedProposal(item: AutoBrewingProposalLike): boolean {
  const raw = item as { preflight?: unknown; preflight_json?: unknown; snoozed?: unknown };
  for (const candidate of [raw.preflight, raw.preflight_json]) {
    const parsed = parseMaybeJson(candidate);
    if (parsed && typeof parsed === "object"
      && (parsed as Record<string, unknown>).snoozed === true) return true;
  }
  return raw.snoozed === true;
}

/**
 * Factory with every dependency injectable. A fresh runner starts un-stopped and with no
 * timer: `tick()` may be awaited manually; `start()` adds the interval and kicks one tick.
 */
export function createAutoBrewingRunner(options: AutoBrewingRunnerOptions): AutoBrewingRunner {
  const now = options.now ?? (() => Date.now());
  const intervalMs = positiveInt(options.intervalMs, AUTO_BREWING_DEFAULT_INTERVAL_MS);
  const baseCooldownMs = positiveInt(options.baseCooldownMs, AUTO_BREWING_DEFAULT_BASE_COOLDOWN_MS);
  const maxCooldownMs = Math.max(
    baseCooldownMs,
    positiveInt(options.maxCooldownMs, AUTO_BREWING_DEFAULT_MAX_COOLDOWN_MS),
  );
  const batchSize = positiveInt(options.batchSize, AUTO_BREWING_DEFAULT_BATCH_SIZE);
  const unreadyIntervalMs = positiveInt(
    options.unreadyIntervalMs,
    AUTO_BREWING_DEFAULT_UNREADY_INTERVAL_MS,
  );
  const staleTtlMs = positiveInt(options.staleTtlMs, AUTO_BREWING_DEFAULT_STALE_TTL_MS);
  const setIntervalFn = options.setIntervalFn
    ?? ((callback: () => void, ms: number): unknown => setInterval(callback, ms));
  const clearIntervalFn = options.clearIntervalFn
    ?? ((handle: unknown): void => clearInterval(handle as ReturnType<typeof setInterval>));

  const tracked = new Map<string, AutoBrewingTrackedState>();
  const lastSeenAt = new Map<string, number>();
  let cursor: string | null = null;
  let running = false;
  let stopped = false;
  let timer: unknown = null;

  const recordFailure = (proposalId: string, at: number): void => {
    const previous = tracked.get(proposalId);
    const failCount = (previous?.failCount ?? 0) + 1;
    tracked.set(proposalId, {
      proposalId,
      failCount,
      nextEligibleAt: at + autoBrewingBackoffMs(failCount, baseCooldownMs, maxCooldownMs),
    });
  };

  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      let listed: ReadonlyArray<AutoBrewingProposalLike>;
      try {
        listed = options.listBrewing();
      } catch {
        // A transient read failure must not wipe the cooldown ledger or reject the timer.
        return;
      }
      if (!Array.isArray(listed)) return;

      const at = now();
      const candidates: string[] = [];
      const candidateSet = new Set<string>();
      const observed = new Set<string>();
      for (const item of listed) {
        const id = readProposalId(item);
        if (id === null) continue;
        const state = readReadyState(item);
        const status = readStatus(item);
        // Explicitly no longer proposed/brewing -> it is gone for good, drop its ledger.
        if ((state !== null && state !== "brewing") || (status !== null && status !== "proposed")) {
          tracked.delete(id);
          lastSeenAt.delete(id);
          continue;
        }
        observed.add(id);
        // A manual snooze is a human decision: never auto-preflight it (it would wipe snoozed).
        if (isSnoozedProposal(item)) continue;
        if (!candidateSet.has(id)) {
          candidateSet.add(id);
          candidates.push(id);
        }
      }

      for (const id of observed) {
        if (tracked.has(id)) lastSeenAt.set(id, at);
      }
      // The inbox window is only the newest 40 rows: an absent id is NOT proof it left
      // brewing. Keep its ledger for staleTtlMs so a 40-window bounce cannot reset it.
      for (const id of Array.from(tracked.keys())) {
        if (observed.has(id)) continue;
        const seenAt = lastSeenAt.get(id) ?? 0;
        if (at - seenAt > staleTtlMs) {
          tracked.delete(id);
          lastSeenAt.delete(id);
        }
      }

      for (const id of candidates) {
        if (!tracked.has(id)) {
          tracked.set(id, { proposalId: id, failCount: 0, nextEligibleAt: at });
          lastSeenAt.set(id, at);
        }
      }

      // Filter due candidates FIRST, then take up to batchSize in round-robin order.
      const dueSet = new Set(candidates.filter((id) => {
        const entry = tracked.get(id);
        return entry !== undefined && entry.nextEligibleAt <= at;
      }));
      if (dueSet.size > 0 && candidates.length > 0) {
        let start = 0;
        if (cursor !== null) {
          const cursorIndex = candidates.indexOf(cursor);
          if (cursorIndex >= 0) start = (cursorIndex + 1) % candidates.length;
        }
        const chosen: string[] = [];
        for (let step = 0; step < candidates.length && chosen.length < batchSize; step += 1) {
          const id = candidates[(start + step) % candidates.length]!;
          if (dueSet.has(id)) chosen.push(id);
        }
        if (chosen.length > 0) cursor = chosen[chosen.length - 1]!;

        for (const proposalId of chosen) {
          if (stopped) break;
          let result: DomainResult<unknown> | undefined;
          try {
            result = await options.preflight(proposalId);
          } catch {
            result = undefined;
          }
          if (stopped) break;

          let flushFailed = false;
          if (result !== undefined && Array.isArray(result.effects) && result.effects.length > 0) {
            if (options.flushEffects) {
              try {
                await options.flushEffects(result.effects);
              } catch {
                flushFailed = true;
              }
            }
          }
          if (flushFailed) {
            recordFailure(proposalId, now());
            continue;
          }

          if (result !== undefined && result.ok === true) {
            const readyState = readReadyState(result.data);
            if (readyState === null || readyState === "brewing") {
              // Normal "preflight ran, still not ripe": no failure, fixed short interval.
              const previous = tracked.get(proposalId);
              tracked.set(proposalId, {
                proposalId,
                failCount: previous?.failCount ?? 0,
                nextEligibleAt: now() + unreadyIntervalMs,
              });
            } else {
              // It left brewing (ready / decided / archived): triage inbox owns it now.
              tracked.delete(proposalId);
              lastSeenAt.delete(proposalId);
            }
          } else {
            // ok:false or thrown: real failure -> exponential backoff.
            recordFailure(proposalId, now());
          }
        }
      }
    } finally {
      running = false;
    }
  };

  const start = (): void => {
    if (timer !== null) return;
    stopped = false;
    const handle = setIntervalFn(() => { void tick(); }, intervalMs);
    timer = handle;
    (handle as { unref?: () => void } | null)?.unref?.();
    void tick();
  };

  const stop = (): void => {
    stopped = true;
    if (timer !== null) {
      const handle = timer;
      timer = null;
      clearIntervalFn(handle);
    }
  };

  const snapshot = (): readonly AutoBrewingTrackedState[] => Array.from(tracked.values())
    .map((entry) => ({ ...entry }))
    .sort((a, b) => a.proposalId.localeCompare(b.proposalId));

  return { start, stop, tick, snapshot };
}

/** Narrow structural port of the real SuperfishEngine used by the adapter below. */
export interface AutoBrewingEnginePort {
  getEvolutionInbox(): DomainResult<{ readonly brewing: ReadonlyArray<AutoBrewingProposalLike> }>;
  preflightEvolutionProposal(proposalId: string): DomainResult<unknown>;
}

/**
 * One-line adapter for `src/host/index.ts`:
 *   createEngineAutoBrewingRunner(engine, { flushEffects: (effects) => outbox.flush(effects) })
 * `getEvolutionInbox()` is the existing engine read whose `brewing` array is exactly the
 * `ready_state='brewing'` admission list (storage `getEvolutionInbox`, ORDER BY proposed_at
 * DESC LIMIT 40); there is no dedicated list-brewing method in the engine or storage port.
 * PRODUCTION WIRING MUST PASS `flushEffects` (real host variable: `outbox`, created by
 * `const outbox = new EffectsOutbox()`; its `flush(effects: readonly Effect[]): Promise<void>`
 * is async): without it the `notify_proposal_ready` Effect from a brewing→ready preflight
 * is dropped (the engine has already marked it announced). Preflight failures
 * (`DomainResult.ok === false`) go through the same backoff path as a thrown error.
 */
export function createEngineAutoBrewingRunner(
  engine: AutoBrewingEnginePort,
  overrides: Omit<AutoBrewingRunnerOptions, "listBrewing" | "preflight"> = {},
): AutoBrewingRunner {
  return createAutoBrewingRunner({
    ...overrides,
    listBrewing: () => {
      const result = engine.getEvolutionInbox();
      if (!result.ok) throw new Error(result.message || result.code);
      return result.data.brewing;
    },
    preflight: (proposalId) => engine.preflightEvolutionProposal(proposalId),
  });
}
