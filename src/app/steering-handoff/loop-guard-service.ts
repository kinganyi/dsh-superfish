/**
 * K7 自动转述跳数护栏（Steering Loop Guard）。
 *
 * 每条自动转述链有一份 hop 预算：窗口内自动转述达到 maxAutoHops 即自动暂停并
 * 要求真人处理。真人可以签发一张 single_next_hop 的一次性放行凭证（只放行
 * 恰好一次，不改长期上限），或者显式恢复正常继续（才清零计数并解除暂停）。
 */
import { randomUUID } from "node:crypto";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";

export const DEFAULT_MAX_AUTO_HOPS = 4;
export const DEFAULT_LOOP_WINDOW_MS = 10 * 60_000;
export const DEFAULT_GRANT_TTL_MS = 10 * 60_000;

export interface SteeringLoopGuardOptions {
  readonly maxAutoHops?: number;
  readonly windowMs?: number;
  readonly now?: () => number;
}

export interface EvaluateHopInput {
  readonly chainId: string;
  readonly originActor: string;
  readonly nextActor: string;
  readonly initiatorKind: "human" | "auto";
  readonly nowIso?: string;
}

export interface EvaluateHopResult {
  readonly allow: boolean;
  readonly code: string;
  readonly hopCount: number;
  readonly reservedHopCount?: number;
  readonly requiresHumanAction?: boolean;
  readonly oneShotGrantId?: string;
}

export interface SteeringLoopGuardState {
  readonly chainId: string;
  readonly rootOriginActor: string;
  readonly hopCount: number;
  readonly maxAutoHops: number;
  readonly paused: boolean;
  readonly pauseReason: string | null;
  readonly hasUnusedOneShotGrant: boolean;
  readonly windowStartedAt: string;
  readonly updatedAt: string;
}

export interface GrantOneMoreHopOptions {
  readonly ttlMs?: number;
  readonly nowIso?: string;
}

export type GrantOneMoreHopResult =
  | { readonly ok: true; readonly grantId: string; readonly expiresAt: string }
  | { readonly ok: false; readonly code: string };

export type ResumeChainResult =
  | { readonly ok: true; readonly state: SteeringLoopGuardState }
  | { readonly ok: false; readonly code: string };

function textOf(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function isHumanActor(actor: string): boolean {
  return actor === "owner" || actor.startsWith("human:");
}

export class SteeringLoopGuard {
  private readonly db: SqlDatabase;
  private readonly maxAutoHops: number;
  private readonly windowMs: number;
  private readonly nowFn: () => number;

  constructor(db: SqlDatabase, opts: SteeringLoopGuardOptions = {}) {
    this.db = db;
    const max = Number(opts.maxAutoHops ?? DEFAULT_MAX_AUTO_HOPS);
    this.maxAutoHops = Number.isFinite(max) && max >= 1 ? Math.floor(max) : DEFAULT_MAX_AUTO_HOPS;
    const win = Number(opts.windowMs ?? DEFAULT_LOOP_WINDOW_MS);
    this.windowMs = Number.isFinite(win) && win > 0 ? Math.floor(win) : DEFAULT_LOOP_WINDOW_MS;
    this.nowFn = opts.now ?? (() => Date.now());
  }

  private clock(nowIso?: string): { iso: string; ms: number } {
    if (nowIso) {
      const parsed = Date.parse(nowIso);
      if (Number.isFinite(parsed)) return { iso: nowIso, ms: parsed };
    }
    const ms = this.nowFn();
    return { iso: new Date(ms).toISOString(), ms };
  }

  private chainRow(chainId: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT * FROM sf_loop_guard_chains WHERE chain_id = ?").get(chainId) as
      | Record<string, unknown>
      | undefined;
  }

  private ensureChain(chainId: string, originActor: string, nowIso: string): Record<string, unknown> {
    const existing = this.chainRow(chainId);
    if (existing) return existing;
    this.db
      .prepare(
        "INSERT OR IGNORE INTO sf_loop_guard_chains (chain_id, root_origin_actor, hop_count, window_started_at, paused, pause_reason, updated_at) VALUES (?, ?, 0, ?, 0, NULL, ?)",
      )
      .run(chainId, originActor, nowIso, nowIso);
    const row = this.chainRow(chainId);
    if (!row) throw new Error("LOOP_CHAIN_CREATE_FAILED");
    return row;
  }

  private findValidGrant(chainId: string, nowMs: number): Record<string, unknown> | undefined {
    const rows = this.db
      .prepare(
        "SELECT * FROM sf_loop_guard_grants WHERE chain_id = ? AND used_at IS NULL AND scope = 'single_next_hop' ORDER BY expires_at ASC, rowid ASC",
      )
      .all(chainId) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const expires = Date.parse(textOf(row.expires_at));
      if (Number.isFinite(expires) && expires > nowMs) return row;
    }
    return undefined;
  }

  evaluateHop(input: EvaluateHopInput): EvaluateHopResult {
    const chainId = textOf(input?.chainId).trim();
    const originActor = textOf(input?.originActor).trim();
    const nextActor = textOf(input?.nextActor).trim();
    if (!chainId) return { allow: false, code: "INVALID_INPUT", hopCount: 0 };
    const { iso: nowIso, ms: nowMs } = this.clock(input?.nowIso);

    if (input?.initiatorKind === "human") {
      return inImmediateTx(this.db, (): EvaluateHopResult => {
        const row = this.ensureChain(chainId, originActor, nowIso);
        const updated = this.db
          .prepare(
            "UPDATE sf_loop_guard_chains SET hop_count = 1, window_started_at = ?, paused = 0, pause_reason = NULL, updated_at = ? WHERE chain_id = ?",
          )
          .run(nowIso, nowIso, chainId);
        if (Number(updated.changes) !== 1 && !row) {
          return { allow: false, code: "CHAIN_NOT_FOUND", hopCount: 0 };
        }
        return { allow: true, code: "HUMAN_RESET", hopCount: 1, reservedHopCount: 1 };
      });
    }

    return inImmediateTx(this.db, (): EvaluateHopResult => {
      let row = this.ensureChain(chainId, originActor, nowIso);
      let hopCount = Number(row.hop_count ?? 0);
      const windowStarted = textOf(row.window_started_at);
      const windowMs = Date.parse(windowStarted);
      let windowReset = false;
      if (!Number.isFinite(windowMs) || nowMs - windowMs > this.windowMs) {
        hopCount = 0;
        windowReset = true;
      }
      const paused = Number(row.paused) === 1;

      if (paused) {
        const grant = this.findValidGrant(chainId, nowMs);
        if (grant) {
          const consumed = this.db
            .prepare("UPDATE sf_loop_guard_grants SET used_at = ? WHERE grant_id = ? AND used_at IS NULL")
            .run(nowIso, textOf(grant.grant_id));
          if (Number(consumed.changes) === 1) {
            const afterCount = Math.max(hopCount, this.maxAutoHops);
            this.db
              .prepare(
                "UPDATE sf_loop_guard_chains SET hop_count = ?, window_started_at = ?, updated_at = ?, paused = 1 WHERE chain_id = ?",
              )
              .run(afterCount, windowReset ? nowIso : windowStarted, nowIso, chainId);
            return {
              allow: true,
              code: "ONE_SHOT_GRANT_CONSUMED",
              hopCount: afterCount,
              reservedHopCount: afterCount,
              oneShotGrantId: textOf(grant.grant_id),
            };
          }
        }
        if (windowReset) {
          this.db
            .prepare("UPDATE sf_loop_guard_chains SET hop_count = 0, window_started_at = ?, updated_at = ? WHERE chain_id = ?")
            .run(nowIso, nowIso, chainId);
        }
        return { allow: false, code: "LOOP_PAUSED_AWAITING_HUMAN", hopCount: windowReset ? 0 : hopCount, requiresHumanAction: true };
      }

      if (hopCount >= this.maxAutoHops) {
        this.db
          .prepare(
            "UPDATE sf_loop_guard_chains SET paused = 1, pause_reason = 'MAX_AUTO_HOPS_REACHED', hop_count = ?, updated_at = ? WHERE chain_id = ?",
          )
          .run(hopCount, nowIso, chainId);
        return { allow: false, code: "MAX_AUTO_HOPS_REACHED", hopCount, requiresHumanAction: true };
      }

      const nextCount = hopCount + 1;
      this.db
        .prepare(
          "UPDATE sf_loop_guard_chains SET hop_count = ?, window_started_at = ?, updated_at = ? WHERE chain_id = ?",
        )
        .run(nextCount, windowReset ? nowIso : windowStarted, nowIso, chainId);
      return { allow: true, code: "AUTO_HOP_ALLOWED", hopCount: nextCount, reservedHopCount: nextCount };
    });
  }

  /** 下游确认没发出去时，退还 evaluateHop 已预占的一格计数。 */
  releaseHopReservation(
    chainId: string,
    reservation?: number | { readonly reservedHopCount?: number },
  ): { readonly ok: boolean; readonly hopCount: number; readonly code?: string } {
    const row = this.chainRow(chainId);
    if (!row) return { ok: false, hopCount: 0, code: "CHAIN_NOT_FOUND" };
    const current = Number(row.hop_count ?? 0);
    const next = Math.max(0, current - 1);
    this.db
      .prepare("UPDATE sf_loop_guard_chains SET hop_count = ?, updated_at = ? WHERE chain_id = ?")
      .run(next, new Date(this.nowFn()).toISOString(), chainId);
    void reservation;
    return { ok: true, hopCount: next };
  }

  grantOneMoreHop(chainId: string, actor: string, opts: GrantOneMoreHopOptions = {}): GrantOneMoreHopResult {
    const who = textOf(actor).trim();
    if (!isHumanActor(who)) return { ok: false, code: "HUMAN_ONLY" };
    const row = this.chainRow(chainId);
    if (!row) return { ok: false, code: "CHAIN_NOT_FOUND" };
    const { iso: nowIso, ms: nowMs } = this.clock(opts.nowIso);
    const ttl = Number(opts.ttlMs ?? DEFAULT_GRANT_TTL_MS);
    const ttlMs = Number.isFinite(ttl) && ttl > 0 ? ttl : DEFAULT_GRANT_TTL_MS;
    const grantId = `lgg_${randomUUID()}`;
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    this.db
      .prepare(
        "INSERT INTO sf_loop_guard_grants (grant_id, chain_id, granted_by, scope, used_at, used_for_handoff_id, expires_at, created_at) VALUES (?, ?, ?, 'single_next_hop', NULL, NULL, ?, ?)",
      )
      .run(grantId, chainId, who, expiresAt, nowIso);
    return { ok: true, grantId, expiresAt };
  }

  resumeChainNormally(chainId: string, actor: string): ResumeChainResult {
    const who = textOf(actor).trim();
    if (!isHumanActor(who)) return { ok: false, code: "HUMAN_ONLY" };
    const row = this.chainRow(chainId);
    if (!row) return { ok: false, code: "CHAIN_NOT_FOUND" };
    const nowIso = new Date(this.nowFn()).toISOString();
    this.db
      .prepare(
        "UPDATE sf_loop_guard_chains SET hop_count = 0, paused = 0, pause_reason = NULL, window_started_at = ?, updated_at = ? WHERE chain_id = ?",
      )
      .run(nowIso, nowIso, chainId);
    const state = this.getChainState(chainId);
    if (!state) return { ok: false, code: "CHAIN_NOT_FOUND" };
    return { ok: true, state };
  }

  recordHopUsed(chainId: string, handoffId: string): { readonly ok: boolean; readonly grantId?: string; readonly code?: string } {
    const grant = this.db
      .prepare(
        "SELECT grant_id FROM sf_loop_guard_grants WHERE chain_id = ? AND used_at IS NOT NULL AND used_for_handoff_id IS NULL ORDER BY used_at DESC, rowid DESC LIMIT 1",
      )
      .get(chainId) as Record<string, unknown> | undefined;
    if (!grant) return { ok: false, code: "NO_USED_GRANT" };
    const grantId = textOf(grant.grant_id);
    this.db
      .prepare("UPDATE sf_loop_guard_grants SET used_for_handoff_id = ? WHERE grant_id = ?")
      .run(handoffId, grantId);
    return { ok: true, grantId };
  }

  getChainState(chainId: string, nowIso?: string): SteeringLoopGuardState | null {
    const row = this.chainRow(chainId);
    if (!row) return null;
    const { ms: nowMs } = this.clock(nowIso);
    return {
      chainId: textOf(row.chain_id),
      rootOriginActor: textOf(row.root_origin_actor),
      hopCount: Number(row.hop_count ?? 0),
      maxAutoHops: this.maxAutoHops,
      paused: Number(row.paused) === 1,
      pauseReason: row.pause_reason === null || row.pause_reason === undefined ? null : String(row.pause_reason),
      hasUnusedOneShotGrant: this.findValidGrant(chainId, nowMs) !== undefined,
      windowStartedAt: textOf(row.window_started_at),
      updatedAt: textOf(row.updated_at),
    };
  }
}
