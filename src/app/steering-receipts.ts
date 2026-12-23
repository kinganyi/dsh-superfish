/**
 * Layer 3 — Shared steering delivery receipts (`src/app/steering-receipts.ts`).
 *
 * Extracted from `SteeringDispatcher` so both the dispatcher (local + remote targets in one
 * message) and the remote `StationRelay` (asynchronous progress / terminal receipt updates)
 * merge through ONE read-modify-write helper.
 *
 * Invariants:
 *  - `status` stays inside the historical five-value `TargetDeliveryStatus`; remote-only progress
 *    is carried by additive `remoteState` / `taskId` / `nodeId` / `nodeName` fields.
 *  - Every receipt write reads the LATEST `room_message.deliveryDetail`, patches only matching
 *    targets, preserves all other targets and detail fields, recomputes the aggregate status, and
 *    writes the whole detail back (`updateRoomMessageDelivery` replaces deliveryDetail).
 *  - For local-only dispatches the targets written are exactly the receipts produced by the
 *    existing local flow (zero behaviour change).
 */
import { nowIso } from "../domain/ids.ts";
import type { EngineForRuntime } from "../domain/engine.ts";
import type { ProjectMemberRole } from "../domain/project-governance.ts";
import type { RoomMessageDeliveryStatus } from "../domain/projects.ts";
import type { StationTaskStatus } from "../domain/runtime-stations.ts";

export type TargetDeliveryStatus = "queued" | "delivered" | "unavailable" | "failed" | "skipped";

export interface TargetDispatchReceipt {
  readonly membershipId: string;
  readonly botId: string;
  readonly botName: string;
  readonly role: ProjectMemberRole;
  readonly hostSessionId: string | null;
  readonly autoSpawned: boolean;
  readonly status: TargetDeliveryStatus;
  readonly code?: string;
  readonly reason?: string;
  readonly requestId?: string;
  /** ISO time when the host accepted the prompt into the Session inbox. */
  readonly acceptedAt?: string;
  /** ISO time when SuperFish observed the target Session consume/finish or fail the turn. */
  readonly confirmedAt?: string;
  /** Observed run stage: accepted -> consumed (user/message entered turn) -> completed | error. */
  readonly runStage?: "accepted" | "consumed" | "completed" | "error";
  /** v3.2 remote-station additive fields (local BOT targets omit them). */
  readonly taskId?: string;
  readonly nodeId?: string;
  readonly nodeName?: string;
  readonly remoteState?: StationTaskStatus;
  /** Additive: task reply carried an artifacts warning (e.g. workspace snapshot skipped). */
  readonly artifactsWarning?: string;
}

export type SteeringReceiptEnginePort = Pick<EngineForRuntime, "getRoomMessage" | "updateRoomMessageDelivery">;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asTargets(value: unknown): TargetDispatchReceipt[] {
  if (!Array.isArray(value)) return [];
  const out: TargetDispatchReceipt[] = [];
  for (const item of value) {
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      out.push({ ...(item as Record<string, unknown>) } as unknown as TargetDispatchReceipt);
    }
  }
  return out;
}

/**
 * Aggregates per-target receipts into the room-level status. `delivered` is only returned when
 * every target was CONFIRMED processed; pure inbox admission stays `queued`; an all-unavailable
 * room is `unavailable`; mixed accepted/failed outcomes are `partial`.
 */
export function aggregateSteeringDeliveryStatus(
  receipts: readonly TargetDispatchReceipt[],
): RoomMessageDeliveryStatus {
  if (receipts.length === 0) return "skipped";
  const first = receipts[0]!.status;
  if (receipts.every((r) => r.status === first)) return first;
  const hasPositive = receipts.some((r) => r.status === "queued" || r.status === "delivered");
  if (hasPositive) return "partial";
  if (receipts.every((r) => r.status === "unavailable")) return "unavailable";
  if (receipts.some((r) => r.status === "failed")) return "failed";
  if (receipts.some((r) => r.status === "unavailable")) return "unavailable";
  return "skipped";
}

export function aggregateDeliveryReason(
  receipts: readonly TargetDispatchReceipt[],
  status: RoomMessageDeliveryStatus,
): string | null {
  if (status === "queued" || status === "delivered") return null;
  const parts: string[] = [];
  for (const r of receipts) {
    if (r.status === "queued" || r.status === "delivered") continue;
    const text = r.reason ? `${r.botName}：${r.reason}` : r.code ? `${r.botName}：${r.code}` : "";
    if (text && !parts.includes(text)) parts.push(text);
  }
  return parts.length > 0 ? parts.join("；") : null;
}

export function isRemoteTargetReceipt(receipt: Pick<TargetDispatchReceipt, "taskId" | "nodeId" | "remoteState">): boolean {
  return Boolean(receipt.taskId || receipt.nodeId || receipt.remoteState);
}

export interface ReceiptTargetMatch {
  readonly taskId?: string | null;
  readonly botId: string;
  readonly membershipId?: string | null;
  readonly requestId?: string | null;
}

function targetRecord(item: TargetDispatchReceipt): Record<string, unknown> {
  return item as unknown as Record<string, unknown>;
}

/**
 * Matches a stored target by explicit taskId; else by requestId (local in-flight confirmation);
 * else by botId + membershipId (relay recovery where the receipt lacks taskId yet).
 */
export function receiptMatchesTarget(item: TargetDispatchReceipt, match: ReceiptTargetMatch): boolean {
  const rec = targetRecord(item);
  if (match.taskId) {
    // Relay-side receipt repair/update is strictly keyed by taskId: never fall back to botId or
    // membershipId (a local target for the same bot has no taskId and must never be touched).
    if (typeof rec.taskId !== "string" || rec.taskId !== match.taskId) return false;
    // When both sides carry a membershipId, the same taskId can only belong to that same seat.
    if (match.membershipId && typeof rec.membershipId === "string" && rec.membershipId.length > 0 && rec.membershipId !== match.membershipId) {
      return false;
    }
    return true;
  }
  if (match.requestId) {
    if (typeof rec.requestId === "string" && rec.requestId !== match.requestId) return false;
    if (typeof rec.requestId === "string" && rec.requestId === match.requestId) {
      return !match.membershipId || rec.membershipId === match.membershipId;
    }
  }
  if (!match.botId || rec.botId !== match.botId) return false;
  if (match.membershipId) return rec.membershipId === match.membershipId;
  return true;
}

export interface PersistTargetReceiptResult {
  readonly updated: boolean;
  readonly matched: boolean;
  readonly status?: RoomMessageDeliveryStatus;
  readonly reason?: string | null;
  readonly targets?: readonly TargetDispatchReceipt[];
  readonly code?: string;
  readonly message?: string;
}

/**
 * Relay-side receipt write: patch the matching target in the latest deliveryDetail (or append a
 * full receipt when the dispatcher crashed after creating the task but before persisting targets),
 * recompute aggregate status/reason, and persist via `updateRoomMessageDelivery`.
 */
export function persistTargetReceipt(
  engine: SteeringReceiptEnginePort,
  messageId: string,
  match: ReceiptTargetMatch,
  patch: Partial<TargetDispatchReceipt>,
  options?: {
    readonly appendIfMissing?: TargetDispatchReceipt;
    readonly extraDetail?: Record<string, unknown>;
  },
): PersistTargetReceiptResult {
  const msgRes = engine.getRoomMessage(messageId);
  if (!msgRes.ok || !msgRes.data) {
    return {
      updated: false,
      matched: false,
      code: msgRes.ok ? "MESSAGE_NOT_FOUND" : msgRes.code,
      message: msgRes.ok ? "message not found" : msgRes.message,
    };
  }
  const currentDetail = asRecord(msgRes.data.deliveryDetail);
  const targets = asTargets(currentDetail.targets);
  let matched = false;
  const nextTargets: TargetDispatchReceipt[] = targets.map((item) => {
    if (!matched && receiptMatchesTarget(item, match)) {
      matched = true;
      return { ...(item as unknown as Record<string, unknown>), ...(patch as unknown as Record<string, unknown>) } as unknown as TargetDispatchReceipt;
    }
    return item;
  });
  if (!matched && options?.appendIfMissing) {
    matched = true;
    nextTargets.push({
      ...(options.appendIfMissing as unknown as Record<string, unknown>),
      ...(patch as unknown as Record<string, unknown>),
    } as unknown as TargetDispatchReceipt);
  }
  if (!matched) return { updated: false, matched: false };
  const status = aggregateSteeringDeliveryStatus(nextTargets);
  const reason = aggregateDeliveryReason(nextTargets, status);
  const detail: Record<string, unknown> = {
    ...currentDetail,
    ...(options?.extraDetail ?? {}),
    targets: nextTargets,
    reason,
    outcomeUpdatedAt: nowIso(),
  };
  const res = engine.updateRoomMessageDelivery(messageId, status, detail);
  if (!res.ok) {
    return { updated: false, matched: true, code: res.code, message: res.message, status, reason, targets: nextTargets };
  }
  return { updated: true, matched: true, status, reason, targets: nextTargets };
}

export interface PersistDispatchReceiptsResult {
  readonly updated: boolean;
  readonly status: RoomMessageDeliveryStatus;
  readonly reason: string | null;
  readonly targets: readonly TargetDispatchReceipt[];
}

/**
 * Dispatcher final write. Reads the latest deliveryDetail first so a relay that already advanced a
 * remote target during the local prompt await is never overwritten with a stale `queued` receipt.
 *
 * - Local-only messages keep the historical behaviour: targets are exactly `receipts`.
 * - Messages that involve a remote target merge by taskId (remote) / requestId or
 *   membershipId+botId (local), preserving targets + additive fields written by the relay.
 */
export function persistDispatchReceipts(
  engine: SteeringReceiptEnginePort,
  messageId: string,
  receipts: readonly TargetDispatchReceipt[],
  detailPatch: Record<string, unknown>,
): PersistDispatchReceiptsResult {
  const msgRes = engine.getRoomMessage(messageId);
  const latestDetail = msgRes.ok && msgRes.data ? asRecord(msgRes.data.deliveryDetail) : {};
  const latestTargets = asTargets(latestDetail.targets);
  const hasRemoteInvolved =
    receipts.some((r) => isRemoteTargetReceipt(r)) || latestTargets.some((r) => isRemoteTargetReceipt(r));

  let targets: TargetDispatchReceipt[];
  if (!hasRemoteInvolved) {
    targets = [...receipts];
  } else {
    targets = [];
    const matchedReceiptIndexes = new Set<number>();
    const receiptIndexForLatest = (latest: TargetDispatchReceipt): number => {
      if (latest.taskId) {
        const byTask = receipts.findIndex((r) => r.taskId === latest.taskId);
        if (byTask >= 0) return byTask;
      }
      return receipts.findIndex(
        (r) =>
          !r.taskId
          && r.botId === latest.botId
          && (r.membershipId === latest.membershipId || (!!r.requestId && r.requestId === latest.requestId)),
      );
    };
    for (const latest of latestTargets) {
      const idx = receiptIndexForLatest(latest);
      if (idx < 0) {
        targets.push(latest);
        continue;
      }
      matchedReceiptIndexes.add(idx);
      const own = receipts[idx]!;
      if (latest.taskId || own.taskId) {
        targets.push({
          ...(own as unknown as Record<string, unknown>),
          ...(latest as unknown as Record<string, unknown>),
        } as unknown as TargetDispatchReceipt);
      } else {
        targets.push(own);
      }
    }
    for (let idx = 0; idx < receipts.length; idx += 1) {
      if (matchedReceiptIndexes.has(idx)) continue;
      const receipt = receipts[idx]!;
      const already = receipt.taskId
        ? targets.some((t) => t.taskId === receipt.taskId)
        : receipt.requestId
          ? targets.some((t) => t.requestId === receipt.requestId && t.botId === receipt.botId)
          : false;
      if (!already) targets.push(receipt);
    }
  }

  const status = aggregateSteeringDeliveryStatus(targets);
  const reason = aggregateDeliveryReason(targets, status);
  const detail: Record<string, unknown> = {
    ...latestDetail,
    ...detailPatch,
    targets,
    reason,
  };
  const res = engine.updateRoomMessageDelivery(messageId, status, detail);
  return { updated: res.ok, status, reason, targets };
}
