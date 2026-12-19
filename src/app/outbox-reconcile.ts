/**
 * Layer 3 — startup reconciliation for durable outbox signals (`src/app/outbox-reconcile.ts`).
 *
 * `EffectsOutbox` is an in-memory post-commit dispatcher: effects produced by a SQLite transaction
 * are flushed right after commit. A host crash in the window between commit and flush loses that
 * dispatch (e.g. a room message stays `delivery_status='pending'` forever).
 *
 * `reconcilePendingRoomMessages` re-drives the durable signal once per boot:
 *  - Only rows that are still `pending` AND were created before this host booted (`createdBefore`)
 *    are candidates. Messages created by the current process are owned by the normal route +
 *    outbox path and are never double-dispatched by the reconciler.
 *  - Each row is handled independently: one failure is logged and never blocks the rest.
 *  - `dispatchSteeringMessage` persists a terminal delivery status, so a successful pass removes
 *    the row from the next scan (idempotent across restarts).
 *  - Honest delivery semantics remain at-least-once for the narrow crash-after-accept window.
 */
import type { RoomMessageView } from "../domain/projects.ts";
import type { DomainResult } from "../domain/types.ts";

export interface OutboxReconcileDeps {
  readonly listPendingMessages?: (
    limit?: number,
    createdBefore?: string,
  ) => DomainResult<readonly RoomMessageView[]>;
  readonly getRoomById: (
    roomId: string,
  ) => DomainResult<{ readonly projectId: string | null } | null>;
  readonly dispatchSteeringMessage: (params: {
    readonly roomId: string;
    readonly messageId: string;
    readonly projectId: string | null;
  }) => Promise<unknown>;
  readonly logger?: { readonly warn?: (...args: unknown[]) => void };
  readonly limit?: number;
  /** ISO timestamp captured at host boot; rows created at/after it belong to this process. */
  readonly createdBefore: string;
  readonly isDisposed?: () => boolean;
}

export interface OutboxReconcileResult {
  readonly candidates: number;
  readonly attempted: number;
  readonly failed: number;
  readonly skipped: number;
}

export async function reconcilePendingRoomMessages(
  deps: OutboxReconcileDeps,
): Promise<OutboxReconcileResult> {
  let candidates = 0;
  let attempted = 0;
  let failed = 0;
  const warn = (message: string): void => {
    try {
      deps.logger?.warn?.(message);
    } catch {
      // logging must never break reconciliation
    }
  };

  if (typeof deps.listPendingMessages !== "function") {
    return { candidates: 0, attempted: 0, failed: 0, skipped: 0 };
  }
  const limit =
    typeof deps.limit === "number" && Number.isFinite(deps.limit) && deps.limit >= 1
      ? Math.floor(deps.limit)
      : 20;
  let listed: DomainResult<readonly RoomMessageView[]>;
  try {
    listed = deps.listPendingMessages(limit, deps.createdBefore);
  } catch (err) {
    warn(`[outbox-reconcile] pending message scan failed: ${err instanceof Error ? err.message : String(err)}`);
    return { candidates: 0, attempted: 0, failed: 0, skipped: 0 };
  }
  if (!listed.ok) {
    warn(`[outbox-reconcile] pending message scan failed (${listed.code}): ${listed.message}`);
    return { candidates: 0, attempted: 0, failed: 0, skipped: 0 };
  }

  // Defense-in-depth: never trust a broad scan; only stale pending rows created by a prior boot.
  const pending = listed.data.filter(
    (msg) =>
      msg
      && msg.deliveryStatus === "pending"
      && typeof msg.createdAt === "string"
      && msg.createdAt < deps.createdBefore,
  );
  candidates = pending.length;

  for (const msg of pending) {
    if (deps.isDisposed?.() === true) break;
    let projectId: string | null = null;
    try {
      const room = deps.getRoomById(msg.roomId);
      if (room.ok && room.data) projectId = room.data.projectId ?? null;
    } catch {
      // A lookup failure must not drop the durable signal; dispatch will resolve the room again.
    }
    attempted += 1;
    try {
      await deps.dispatchSteeringMessage({
        roomId: msg.roomId,
        messageId: msg.messageId,
        projectId,
      });
    } catch (err) {
      failed += 1;
      warn(
        `[outbox-reconcile] redispatch failed for message ${msg.messageId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { candidates, attempted, failed, skipped: Math.max(0, candidates - attempted) };
}
