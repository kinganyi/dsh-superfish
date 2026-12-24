/**
 * Sample 2 Backend — project seat provisioning for the quick-create saga (`join_roster` step).
 *
 * Seat rules enforced here:
 *  - a new partner is given its own fresh `worker` seat — no existing seat is ever replaced;
 *  - the PM seat (`role = 'pm'` active membership) is read-only for this module and can never be
 *    displaced (the unique active-PM index stays intact);
 *  - if the project is out of seat capacity (or the seat key is taken by another bot) the caller
 *    receives a retryable `SEAT_SLOT_CONFLICT` instead of a silent overwrite.
 */
import { stableSampleKey } from "../domain/bot-provisioning.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export const SAMPLE2_SEAT_CAPACITY = 12;

export interface SeatAllocateInput {
  readonly projectId: string;
  readonly botId: string;
  readonly sessionUid: string;
  readonly membershipId?: string;
  readonly responsibility?: string;
}

export interface SeatAllocation {
  readonly membershipId: string;
  readonly assignmentId: string;
  readonly seatKey: string;
}

export type SeatOutcome<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string; readonly message: string };

export class SeatProvisioningStore {
  private readonly db: SqlDatabase;
  private readonly now: () => string;

  constructor(db: SqlDatabase, options?: { readonly now?: () => string }) {
    this.db = db;
    this.now = options?.now ?? (() => new Date().toISOString());
  }

  countActiveSeats(projectId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM sf_s2_seat_assignments WHERE project_id = ? AND status = 'active'`)
      .get(projectId) as { n?: number | bigint } | undefined;
    return Number(row?.n ?? 0);
  }

  /** Read the single active PM seat. This module never updates or deletes it. */
  getPmSeat(projectId: string): { readonly membershipId: string; readonly botId: string } | null {
    const row = this.db
      .prepare(`SELECT membership_id, bot_id FROM sf_project_memberships WHERE project_id = ? AND role = 'pm' AND status = 'active' LIMIT 1`)
      .get(projectId) as { membership_id?: string; bot_id?: string } | undefined;
    if (!row) return null;
    return { membershipId: String(row.membership_id), botId: String(row.bot_id) };
  }

  findExistingForBot(projectId: string, botId: string): { readonly membershipId: string } | null {
    const row = this.db
      .prepare(`SELECT membership_id FROM sf_project_memberships WHERE project_id = ? AND bot_id = ? AND role = 'worker' AND status = 'active' LIMIT 1`)
      .get(projectId, botId) as { membership_id?: string } | undefined;
    return row ? { membershipId: String(row.membership_id) } : null;
  }

  /**
   * Allocate an independent worker seat for a newly created partner and add the roster membership.
   * Idempotent for the same bot: an existing active worker seat is returned unchanged.
   */
  allocateWorkerSeat(input: SeatAllocateInput): SeatOutcome<SeatAllocation> {
    const projectId = input.projectId.trim();
    const botId = input.botId.trim();
    const sessionUid = input.sessionUid.trim();
    if (projectId.length === 0 || botId.length === 0 || sessionUid.length === 0) {
      return { ok: false, code: "SEAT_INPUT_INVALID", message: "席位分配信息不完整" };
    }
    const existing = this.findExistingForBot(projectId, botId);
    if (existing) {
      const assignment = this.db
        .prepare(`SELECT assignment_id, seat_key FROM sf_s2_seat_assignments WHERE project_id = ? AND bot_id = ? AND status = 'active' LIMIT 1`)
        .get(projectId, botId) as { assignment_id?: string; seat_key?: string } | undefined;
      return {
        ok: true,
        data: {
          membershipId: existing.membershipId,
          assignmentId: String(assignment?.assignment_id ?? ""),
          seatKey: String(assignment?.seat_key ?? `worker:${botId}`),
        },
      };
    }
    if (this.countActiveSeats(projectId) >= SAMPLE2_SEAT_CAPACITY) {
      return { ok: false, code: "SEAT_SLOT_CONFLICT", message: "项目席位已满，请先释放一个席位后重试" };
    }
    const seatKey = `worker:${botId}`;
    const taken = this.db
      .prepare(`SELECT bot_id FROM sf_s2_seat_assignments WHERE project_id = ? AND seat_key = ? AND status = 'active'`)
      .get(projectId, seatKey) as { bot_id?: string } | undefined;
    if (taken && String(taken.bot_id) !== botId) {
      return { ok: false, code: "SEAT_SLOT_CONFLICT", message: "目标席位已被占用，请稍后重试" };
    }
    const key = stableSampleKey(`sample2:seat:${projectId}:${botId}`);
    const membershipId = input.membershipId ?? `pmb_quick_${key}`;
    const assignmentId = `seat_quick_${key}`;
    const now = this.now();
    inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO sf_project_memberships
             (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at)
           VALUES (?, ?, NULL, ?, 'worker', ?, 'standard', ?, 'active', 'sample2-quick-create', ?, ?)`,
        )
        .run(membershipId, projectId, botId, sessionUid, input.responsibility ?? "项目成员", now, now);
      this.db
        .prepare(
          `INSERT INTO sf_s2_seat_assignments
             (assignment_id, project_id, bot_id, session_uid, membership_id, seat_key, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        )
        .run(assignmentId, projectId, botId, sessionUid, membershipId, seatKey, now, now);
    });
    return { ok: true, data: { membershipId, assignmentId, seatKey } };
  }
}
