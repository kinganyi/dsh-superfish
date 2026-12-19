/**
 * M5 Storage Delegate — Attention Queue & Downgrade State (`sf_attention`, `sf_attention_states`).
 *
 * Uses existing `0001_v21_control.sql` tables (zero new migrations required):
 *  - `sf_attention`: pending/delivered/acked/dismissed/suppressed notification queue with 24h dedup
 *  - `sf_attention_states`: per-(target_kind, target_id, topic_key) consecutive dismissal tracker
 *    driving automatic downgrade (`consecutive_dismissals >= 2 -> level 1 / digest`,
 *    `>= 4 -> level 2 / silent + suppressed`).
 */
import { sha256Hex } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import type {
  AttentionDeliveryMode,
  AttentionItemView,
  AttentionKind,
  AttentionStateView,
  AttentionStatus,
  AttentionTargetKind,
  EnqueueAttentionInput,
  EnqueueAttentionResult,
  ListAttentionFilter,
  UpdateAttentionStatusPatch,
} from "../domain/storage-port.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { strOrNull } from "./store-helpers.ts";

export type {
  AttentionDeliveryMode,
  AttentionItemView,
  AttentionKind,
  AttentionStateView,
  AttentionStatus,
  AttentionTargetKind,
  EnqueueAttentionInput,
  EnqueueAttentionResult,
  ListAttentionFilter,
  UpdateAttentionStatusPatch,
};

const DEDUP_WINDOW_MS = 24 * 60 * 60 * 1000;

function mapAttentionRow(r: Record<string, unknown>): AttentionItemView {
  return {
    attentionId: String(r.attention_id),
    kind: String(r.kind) as AttentionKind,
    targetKind: String(r.target_kind) as AttentionTargetKind,
    targetId: String(r.target_id),
    sourceKind: String(r.source_kind ?? "source"),
    sourceId: String(r.source_id ?? ""),
    projectId: strOrNull(r.project_id),
    priority: Number(r.priority ?? 100),
    status: String(r.status) as AttentionStatus,
    deliveryMode: String(r.delivery_mode) as AttentionDeliveryMode,
    reason: String(r.reason ?? ""),
    dedupKey: String(r.dedup_key),
    dedupCount: Number(r.dedup_count ?? 1),
    topicKey: String(r.topic_key ?? ""),
    createdAt: String(r.created_at),
    dueAt: strOrNull(r.due_at),
    deliveredAt: strOrNull(r.delivered_at),
    ackedAt: strOrNull(r.acked_at),
    expiresAt: strOrNull(r.expires_at),
    digestId: strOrNull(r.digest_id),
  };
}

function mapAttentionStateRow(r: Record<string, unknown>): AttentionStateView {
  return {
    targetKind: String(r.target_kind) as AttentionTargetKind,
    targetId: String(r.target_id),
    topicKey: String(r.topic_key),
    consecutiveDismissals: Number(r.consecutive_dismissals ?? 0),
    lastDismissedAt: strOrNull(r.last_dismissed_at),
    downgradeLevel: Number(r.downgrade_level ?? 0),
    updatedAt: String(r.updated_at),
  };
}

function computeDefaultDedupKey(input: {
  readonly targetKind: string;
  readonly targetId: string;
  readonly topicKey: string;
  readonly kind: string;
  readonly reason: string;
}): string {
  const raw = `${input.targetKind}|${input.targetId}|${input.topicKey}|${input.kind}|${input.reason}`;
  return sha256Hex(raw).slice(0, 32);
}

export class M5AttentionStore {
  private readonly controlDb: SqlDatabase;

  constructor(controlDb: SqlDatabase) {
    this.controlDb = controlDb;
  }

  getAttentionItem(attentionId: string): AttentionItemView | null {
    const row = this.controlDb
      .prepare("SELECT * FROM sf_attention WHERE attention_id = ?")
      .get(attentionId);
    return row ? mapAttentionRow(row) : null;
  }

  getAttentionState(
    targetKind: AttentionTargetKind,
    targetId: string,
    topicKey: string,
  ): AttentionStateView | null {
    const cleanTopic = topicKey.trim();
    const row = this.controlDb
      .prepare(
        `SELECT * FROM sf_attention_states
         WHERE target_kind = ? AND target_id = ? AND topic_key = ?`,
      )
      .get(targetKind, targetId.trim(), cleanTopic);
    return row ? mapAttentionStateRow(row) : null;
  }

  enqueueAttention(input: EnqueueAttentionInput): EnqueueAttentionResult {
    const targetId = input.targetId.trim();
    if (!targetId) {
      throw new Error("enqueueAttention: targetId must be non-empty");
    }
    const topicKey = (input.topicKey ?? "default").trim() || "default";
    const reason = input.reason.trim();
    const dedupKey =
      typeof input.dedupKey === "string" && input.dedupKey.trim().length > 0
        ? input.dedupKey.trim()
        : computeDefaultDedupKey({
            targetKind: input.targetKind,
            targetId,
            topicKey,
            kind: input.kind,
            reason,
          });
    const priority =
      typeof input.priority === "number" && Number.isFinite(input.priority)
        ? Math.floor(input.priority)
        : 100;
    const projectId =
      typeof input.projectId === "string" && input.projectId.trim().length > 0
        ? input.projectId.trim()
        : null;
    const sourceKind = (input.sourceKind ?? "source").trim() || "source";
    const sourceId = (input.sourceId ?? "").trim();

    return inImmediateTx(this.controlDb, () => {
      const stateRow = this.controlDb
        .prepare(
          `SELECT downgrade_level FROM sf_attention_states
           WHERE target_kind = ? AND target_id = ? AND topic_key = ?`,
        )
        .get(input.targetKind, targetId, topicKey);
      const downgradeLevel = stateRow ? Number(stateRow.downgrade_level ?? 0) : 0;

      // 24h deduplication for open / delivered items sharing the same dedup_key
      const cutoffIso = new Date(Date.now() - DEDUP_WINDOW_MS).toISOString();
      const existing = this.controlDb
        .prepare(
          `SELECT * FROM sf_attention
           WHERE dedup_key = ? AND status IN ('open', 'delivered') AND created_at >= ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(dedupKey, cutoffIso);

      if (existing) {
        const existingId = String(existing.attention_id);
        this.controlDb
          .prepare("UPDATE sf_attention SET dedup_count = dedup_count + 1 WHERE attention_id = ?")
          .run(existingId);
        const updated = this.getAttentionItem(existingId)!;
        return {
          item: updated,
          downgradeLevel,
          deduplicated: true,
        };
      }

      let deliveryMode: AttentionDeliveryMode = input.deliveryMode ?? "immediate";
      let status: AttentionStatus = "open";
      if (downgradeLevel >= 2) {
        deliveryMode = "silent";
        status = "suppressed";
      } else if (downgradeLevel === 1 && deliveryMode === "immediate") {
        deliveryMode = "digest";
      }

      const attentionId = nextId("attention");
      const now = nowIso();
      this.controlDb
        .prepare(
          `INSERT INTO sf_attention
           (attention_id, kind, target_kind, target_id, source_kind, source_id, project_id,
            priority, status, delivery_mode, reason, dedup_key, dedup_count, topic_key,
            created_at, due_at, delivered_at, acked_at, expires_at, digest_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL, NULL, ?, NULL)`,
        )
        .run(
          attentionId,
          input.kind,
          input.targetKind,
          targetId,
          sourceKind,
          sourceId,
          projectId,
          priority,
          status,
          deliveryMode,
          reason,
          dedupKey,
          topicKey,
          now,
          input.dueAt ?? null,
          input.expiresAt ?? null,
        );

      return {
        item: this.getAttentionItem(attentionId)!,
        downgradeLevel,
        deduplicated: false,
      };
    });
  }

  updateAttentionStatus(
    attentionId: string,
    status: AttentionStatus,
    patch?: UpdateAttentionStatusPatch,
  ): { readonly item: AttentionItemView; readonly downgradeLevel: number } | null {
    const cleanId = attentionId.trim();
    if (!cleanId) return null;

    return inImmediateTx(this.controlDb, () => {
      const existing = this.controlDb
        .prepare("SELECT * FROM sf_attention WHERE attention_id = ?")
        .get(cleanId);
      if (!existing) return null;

      const now = nowIso();
      const targetKind = String(existing.target_kind) as AttentionTargetKind;
      const targetId = String(existing.target_id);
      const topicKey = String(existing.topic_key ?? "");
      const wasDismissed = String(existing.status) === "dismissed";

      const nextDeliveredAt =
        status === "delivered" ? now : strOrNull(existing.delivered_at);
      const nextAckedAt =
        status === "acked" ? now : strOrNull(existing.acked_at);
      const nextReason =
        patch?.reason !== undefined ? patch.reason : String(existing.reason ?? "");
      const nextDeliveryMode =
        patch?.deliveryMode !== undefined
          ? patch.deliveryMode
          : (String(existing.delivery_mode) as AttentionDeliveryMode);
      const nextDigestId =
        patch?.digestId !== undefined ? patch.digestId : strOrNull(existing.digest_id);

      this.controlDb
        .prepare(
          `UPDATE sf_attention
           SET status = ?, delivery_mode = ?, reason = ?, delivered_at = ?, acked_at = ?, digest_id = ?
           WHERE attention_id = ?`,
        )
        .run(
          status,
          nextDeliveryMode,
          nextReason,
          nextDeliveredAt,
          nextAckedAt,
          nextDigestId,
          cleanId,
        );

      const stateRow = this.controlDb
        .prepare(
          `SELECT consecutive_dismissals, downgrade_level FROM sf_attention_states
           WHERE target_kind = ? AND target_id = ? AND topic_key = ?`,
        )
        .get(targetKind, targetId, topicKey);

      let downgradeLevel = stateRow ? Number(stateRow.downgrade_level ?? 0) : 0;

      if (status === "dismissed") {
        // Dismissal is idempotent per item: replayed/duplicated dismiss requests on an already
        // dismissed row must not keep incrementing the shared topic streak (4 clicks on ONE item
        // used to silence every future alert of that topic). Only a fresh dismissal counts.
        if (!wasDismissed) {
          const nextDismissals = (stateRow ? Number(stateRow.consecutive_dismissals ?? 0) : 0) + 1;
          const computedDowngrade = nextDismissals >= 4 ? 2 : nextDismissals >= 2 ? 1 : 0;
          downgradeLevel = Math.max(downgradeLevel, computedDowngrade);
          this.controlDb
            .prepare(
              `INSERT INTO sf_attention_states
               (target_kind, target_id, topic_key, consecutive_dismissals, last_dismissed_at, downgrade_level, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(target_kind, target_id, topic_key) DO UPDATE SET
                 consecutive_dismissals = excluded.consecutive_dismissals,
                 last_dismissed_at = excluded.last_dismissed_at,
                 downgrade_level = excluded.downgrade_level,
                 updated_at = excluded.updated_at`,
            )
            .run(targetKind, targetId, topicKey, nextDismissals, now, downgradeLevel, now);
        }
      } else if (status === "acked" && stateRow) {
        // Explicit human acknowledgement breaks the consecutive dismissal streak
        downgradeLevel = 0;
        this.controlDb
          .prepare(
            `UPDATE sf_attention_states
             SET consecutive_dismissals = 0, downgrade_level = 0, updated_at = ?
             WHERE target_kind = ? AND target_id = ? AND topic_key = ?`,
          )
          .run(now, targetKind, targetId, topicKey);
      }

      return {
        item: this.getAttentionItem(cleanId)!,
        downgradeLevel,
      };
    });
  }

  listAttentionItems(filter?: ListAttentionFilter): readonly AttentionItemView[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter?.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter?.targetKind) {
      clauses.push("target_kind = ?");
      params.push(filter.targetKind);
    }
    if (filter?.targetId) {
      clauses.push("target_id = ?");
      params.push(filter.targetId);
    }
    if (filter?.topicKey) {
      clauses.push("topic_key = ?");
      params.push(filter.topicKey);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(200, Math.floor(filter?.limit ?? 50)));
    const rows = this.controlDb
      .prepare(
        `SELECT * FROM sf_attention ${where} ORDER BY created_at DESC, attention_id DESC LIMIT ?`,
      )
      .all(...params, limit);
    return rows.map((r) => mapAttentionRow(r));
  }
}
