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
 * Rule for the Nth consecutive failed attempt (N starts at 1):
 *   wait = min(maxCooldownMs, baseCooldownMs * 2 ** (N - 1))
 * A newly discovered brewing proposal is due immediately. Once a proposal leaves
 * `brewing` (ready / decided / archived, or it vanishes from listBrewing), its record
 * is deleted and the normal `triage` inbox shows it to the owner.
 */

import type { DomainResult } from "../../domain/types.ts";

export const AUTO_BREWING_DEFAULT_INTERVAL_MS = 30_000;
export const AUTO_BREWING_DEFAULT_BASE_COOLDOWN_MS = 60_000;
export const AUTO_BREWING_DEFAULT_MAX_COOLDOWN_MS = 900_000;
export const AUTO_BREWING_DEFAULT_BATCH_SIZE = 5;

/** Only the fields the controller reads. Extra fields (a full DecisionProposalView) are fine. */
export interface AutoBrewingProposalLike {
  readonly proposalId?: string;
  /** snake_case compatibility for raw projection rows. */
  readonly proposal_id?: string;
  readonly id?: string;
  readonly readyState?: string;
  readonly ready_state?: string;
}

export interface AutoBrewingRunnerOptions {
  /** The current full set of `ready_state === 'brewing'` proposals for this tick. */
  readonly listBrewing: () => ReadonlyArray<AutoBrewingProposalLike>;
  /** Existing engine call: `engine.preflightEvolutionProposal(proposalId)`. */
  readonly preflight: (proposalId: string) => DomainResult<unknown> | Promise<DomainResult<unknown>>;
  /** Injectable clock (epoch ms) for deterministic tests. */
  readonly now?: () => number;
  /** Interval between background ticks; default 30 000 ms. */
  readonly intervalMs?: number;
  /** First retry cooldown; default 60 000 ms. */
  readonly baseCooldownMs?: number;
  /** Exponential backoff ceiling; default 900 000 ms. */
  readonly maxCooldownMs?: number;
  /** At most this many due proposals are handled in one tick; default 5. */
  readonly batchSize?: number;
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

/** Cooldown after the Nth consecutive failure (N >= 1): base, 2×base, 4×base … capped. */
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
  const setIntervalFn = options.setIntervalFn
    ?? ((callback: () => void, ms: number): unknown => setInterval(callback, ms));
  const clearIntervalFn = options.clearIntervalFn
    ?? ((handle: unknown): void => clearInterval(handle as ReturnType<typeof setInterval>));

  const tracked = new Map<string, AutoBrewingTrackedState>();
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

      const active = new Set<string>();
      for (const item of listed) {
        const state = item?.readyState ?? item?.ready_state;
        if (typeof state === "string" && state !== "brewing") continue;
        const id = readProposalId(item);
        if (id !== null) active.add(id);
      }
      // Once a proposal is no longer brewing it is no longer ours: the triage inbox owns it.
      for (const id of Array.from(tracked.keys())) {
        if (!active.has(id)) tracked.delete(id);
      }

      const at = now();
      for (const id of active) {
        if (!tracked.has(id)) tracked.set(id, { proposalId: id, failCount: 0, nextEligibleAt: at });
      }

      const due = Array.from(tracked.values())
        .filter((entry) => entry.nextEligibleAt <= at)
        .sort((a, b) => (
          a.nextEligibleAt - b.nextEligibleAt
          || (a.proposalId < b.proposalId ? -1 : a.proposalId > b.proposalId ? 1 : 0)
        ))
        .slice(0, batchSize);

      for (const entry of due) {
        if (stopped) break;
        let result: DomainResult<unknown> | undefined;
        try {
          result = await options.preflight(entry.proposalId);
        } catch {
          result = undefined;
        }
        if (stopped) break;
        const readyState = result !== undefined && result.ok === true
          ? readReadyState(result.data)
          : null;
        if (result !== undefined && result.ok === true && readyState !== null && readyState !== "brewing") {
          // It left brewing (ready / decided / archived): it will show in the triage inbox.
          tracked.delete(entry.proposalId);
        } else {
          // ok:false, thrown, still brewing, or a success payload that does not confirm ready.
          recordFailure(entry.proposalId, now());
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
 *   createEngineAutoBrewingRunner(engine)
 * `getEvolutionInbox()` is the existing engine read whose `brewing` array is exactly the
 * `ready_state='brewing'` admission list (storage `getEvolutionInbox`, LIMIT 40); there is
 * no dedicated list-brewing method in the engine or the storage port. Preflight failures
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
