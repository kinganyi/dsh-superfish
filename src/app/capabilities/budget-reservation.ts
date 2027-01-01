/**
 * W2-B K4 — atomic in-process budget reservations for companion capability execution.
 *
 * The old `withCapabilityQueue` promise chain held a per-capability lock across the whole
 * handler `await`: one slow read-only handler blocked every later call of that capability
 * (including an already-approved ticket) until it finished. A budget check that reads only
 * committed `executed` audit rows also lets two concurrent admissions both observe a free
 * slot and oversubscribe the same budget.
 *
 * `BudgetReservationLedger` closes both gaps without any lock across the handler:
 *   - `tryReserve` runs a single synchronous check-and-claim (JavaScript is single threaded, so
 *     no `await` can interleave inside this critical section);
 *   - a successful attempt `commit`s its seat (the caller then records the real usage) or
 *     `release`s it immediately on failure/exception;
 *   - unredeemed reservations expire after a TTL and are reclaimed by the next ledger operation
 *     (and by an explicit `reapExpired` call);
 *   - the ledger keeps active and committed counts per pool across requests in the process.
 *
 * A caller may pass `used` (for example the persisted sliding-window count): the admission rule
 * is `used + activeUnits + units <= capacity`. `used` is re-read before every claim, while
 * `activeUnits` covers the not-yet-committed in-flight seats that the read cannot see.
 */

export interface BudgetReservationLedgerOptions {
  /** Millisecond clock; injectable for deterministic tests. */
  readonly now?: () => number;
  /** Default seat TTL. A reservation left behind is reclaimed after this long. */
  readonly defaultTtlMs?: number;
}

export type BudgetReservationErrorCode = "BUDGET_EXHAUSTED" | "BUDGET_INVALID";

export type BudgetReserveResult =
  | {
    readonly ok: true;
    readonly reservationId: string;
    readonly poolId: string;
    readonly units: number;
    readonly expiresAt: number;
  }
  | {
    readonly ok: false;
    readonly code: BudgetReservationErrorCode;
    readonly available: number;
    readonly activeUnits: number;
    readonly message: string;
  };

export interface BudgetReserveInput {
  readonly poolId: string;
  readonly capacity: number;
  readonly units?: number;
  /**
   * Already committed usage in the same window (for example a DB count of executed attempts).
   * When omitted the ledger's own committed count is used.
   */
  readonly used?: number;
  readonly ttlMs?: number;
  readonly nowMs?: number;
}

export interface BudgetReservationView {
  readonly reservationId: string;
  readonly poolId: string;
  readonly units: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface BudgetPoolSnapshot {
  readonly poolId: string;
  readonly capacity: number;
  readonly committed: number;
  readonly activeUnits: number;
  readonly activeCount: number;
  readonly available: number;
  readonly expiredCount: number;
  readonly reservations: readonly BudgetReservationView[];
}

export interface BudgetLedgerSnapshot {
  readonly now: number;
  readonly pools: readonly BudgetPoolSnapshot[];
  readonly activeTotal: number;
}

interface ReservationRecord extends BudgetReservationView {
  readonly sequence: number;
}

interface PoolState {
  capacity: number;
  committed: number;
  expiredCount: number;
  readonly active: Map<string, ReservationRecord>;
}

const DEFAULT_TTL_MS = 5 * 60 * 1000;

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export class BudgetReservationLedger {
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly pools = new Map<string, PoolState>();
  private readonly reservations = new Map<string, ReservationRecord>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private sequence = 0;

  constructor(options: BudgetReservationLedgerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.defaultTtlMs = isPositiveInteger(options.defaultTtlMs) ? options.defaultTtlMs : DEFAULT_TTL_MS;
  }

  /**
   * Synchronous check-and-claim. The whole body before any return is sync: two callers on the
   * same JS turn can never both observe the last slot. Returns `BUDGET_EXHAUSTED` when
   * `used + activeUnits + units > capacity`.
   */
  tryReserve(input: BudgetReserveInput): BudgetReserveResult {
    if (!input || typeof input !== "object" || typeof input.poolId !== "string"
      || input.poolId.trim().length === 0 || input.poolId.length > 200) {
      return this.invalid("预算池标识不合法");
    }
    if (!isPositiveInteger(input.capacity)) return this.invalid("预算上限不合法");
    const units = input.units === undefined ? 1 : input.units;
    if (!isPositiveInteger(units)) return this.invalid("预算预留数量不合法");
    if (input.used !== undefined && !isNonNegativeInteger(input.used)) return this.invalid("已用预算计数不合法");
    const nowMs = input.nowMs === undefined ? this.now() : input.nowMs;
    if (!Number.isFinite(nowMs)) return this.invalid("预算时钟不合法");
    const ttlMs = input.ttlMs === undefined ? this.defaultTtlMs : input.ttlMs;
    if (!isPositiveInteger(ttlMs)) return this.invalid("预算预留有效期不合法");

    this.reapExpired(nowMs);
    let state = this.pools.get(input.poolId);
    if (!state) {
      state = { capacity: input.capacity, committed: 0, expiredCount: 0, active: new Map() };
      this.pools.set(input.poolId, state);
    }
    state.capacity = input.capacity;
    const activeUnits = this.activeUnits(input.poolId);
    const used = input.used === undefined ? state.committed : input.used;
    const available = Math.max(0, input.capacity - used - activeUnits);
    if (units > available) {
      return {
        ok: false,
        code: "BUDGET_EXHAUSTED",
        available,
        activeUnits,
        message: "预算已用尽，本次未预留",
      };
    }
    const reservationId = `bres_${++this.sequence}`;
    const record: ReservationRecord = {
      reservationId,
      poolId: input.poolId,
      units,
      createdAt: nowMs,
      expiresAt: nowMs + ttlMs,
      sequence: this.sequence,
    };
    state.active.set(reservationId, record);
    this.reservations.set(reservationId, record);
    return { ok: true, reservationId, poolId: input.poolId, units, expiresAt: record.expiresAt };
  }

  /** Alias for `tryReserve` (a descriptive name for callers that only need a handle). */
  reserve(input: BudgetReserveInput): BudgetReserveResult {
    return this.tryReserve(input);
  }

  /** Converts an active reservation to committed usage. Returns false for unknown/already settled ids. */
  commit(reservationId: string): boolean {
    const record = this.reservations.get(reservationId);
    if (!record) return false;
    const state = this.pools.get(record.poolId);
    if (!state || !state.active.has(reservationId)) return false;
    state.active.delete(reservationId);
    this.reservations.delete(reservationId);
    state.committed += record.units;
    this.notify(record.poolId);
    return true;
  }

  /** Frees an active reservation immediately (handler failed / exception / admission aborted). */
  release(reservationId: string): boolean {
    const record = this.reservations.get(reservationId);
    if (!record) return false;
    const state = this.pools.get(record.poolId);
    if (!state || !state.active.delete(reservationId)) return false;
    this.reservations.delete(reservationId);
    this.notify(record.poolId);
    return true;
  }

  /** Reclaims every active reservation whose TTL has elapsed. Returns how many were reclaimed. */
  reapExpired(nowMs: number = this.now()): number {
    let count = 0;
    for (const [reservationId, record] of Array.from(this.reservations.entries())) {
      if (record.expiresAt <= nowMs) {
        const state = this.pools.get(record.poolId);
        state?.active.delete(reservationId);
        this.reservations.delete(reservationId);
        if (state) state.expiredCount += 1;
        this.notify(record.poolId);
        count += 1;
      }
    }
    return count;
  }

  activeUnits(poolId: string): number {
    const state = this.pools.get(poolId);
    if (!state) return 0;
    let sum = 0;
    for (const record of state.active.values()) sum += record.units;
    return sum;
  }

  activeCount(poolId: string): number {
    return this.pools.get(poolId)?.active.size ?? 0;
  }

  /** Read-only status query for the owner route and tests; never mutates usage. */
  snapshot(poolId?: string): BudgetLedgerSnapshot {
    const nowMs = this.now();
    const ids = poolId === undefined ? Array.from(this.pools.keys()) : [poolId];
    const pools: BudgetPoolSnapshot[] = [];
    for (const id of ids) {
      const state = this.pools.get(id);
      if (!state) continue;
      const active = Array.from(state.active.values()).map(({ sequence: _sequence, ...view }) => view);
      const activeUnits = active.reduce((sum, item) => sum + item.units, 0);
      pools.push({
        poolId: id,
        capacity: state.capacity,
        committed: state.committed,
        activeUnits,
        activeCount: active.length,
        available: Math.max(0, state.capacity - state.committed - activeUnits),
        expiredCount: state.expiredCount,
        reservations: active,
      });
    }
    return { now: nowMs, pools, activeTotal: pools.reduce((sum, pool) => sum + pool.activeUnits, 0) };
  }

  /**
   * Resolves on the next commit/release/expiry for this pool (used by a waiter that lost a
   * tight race and wants to re-check instead of immediately declaring exhaustion). A bounded
   * timer also resolves it so a waiter can never hang on a lost reservation.
   */
  waitForChange(poolId: string, timeoutMs: number = this.defaultTtlMs): Promise<void> {
    return new Promise((resolve) => {
      let resolved = false;
      const finish = (): void => {
        if (resolved) return;
        resolved = true;
        this.waiters.get(poolId)?.delete(finish);
        clearTimeout(timer);
        resolve();
      };
      let set = this.waiters.get(poolId);
      if (!set) {
        set = new Set();
        this.waiters.set(poolId, set);
      }
      set.add(finish);
      const timer = setTimeout(finish, Math.max(1, timeoutMs));
      (timer as { unref?: () => void }).unref?.();
    });
  }

  /**
   * Convenience executor: reserve → run → commit on success, release on throw. The thrown
   * error is re-thrown after the seat is returned. `granted:false` means no seat was obtained.
   */
  async withReservation<T>(
    input: BudgetReserveInput,
    task: (reservationId: string) => Promise<T> | T,
  ): Promise<{ readonly granted: true; readonly value: T; readonly reservationId: string }
    | { readonly granted: false; readonly code: BudgetReservationErrorCode; readonly available: number }> {
    const claim = this.tryReserve(input);
    if (!claim.ok) return { granted: false, code: claim.code, available: claim.available };
    try {
      const value = await task(claim.reservationId);
      this.commit(claim.reservationId);
      return { granted: true, value, reservationId: claim.reservationId };
    } catch (error) {
      this.release(claim.reservationId);
      throw error;
    }
  }

  /** Test/inspection helper: forget all pools and reservations. */
  reset(): void {
    this.pools.clear();
    this.reservations.clear();
  }

  private invalid(message: string): BudgetReserveResult {
    return { ok: false, code: "BUDGET_INVALID", available: 0, activeUnits: 0, message };
  }

  private notify(poolId: string): void {
    const set = this.waiters.get(poolId);
    if (!set) return;
    for (const wake of Array.from(set)) wake();
  }
}
