/**
 * K7 交接事实回执链存储层（Handoff Receipt Store）。
 *
 * 阶段是一条只能向前的证据链：
 *   drafted(0) -> delivered(1) -> acknowledged(2) -> settled(3)
 * new_version 只是挂在既有交接链上的后续新版本事实，不改主阶段 stage。
 *
 * 对外文案按 targetKind 派生：`draft` 目标即使已推进到 delivered，也只会显示
 * 「已放入对方草稿箱（未发送）」，绝不显示已送达、已接手或已完成。
 */
import { randomUUID } from "node:crypto";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export type HandoffStage = "drafted" | "delivered" | "acknowledged" | "settled" | "new_version";
export type HandoffStoredStage = "drafted" | "delivered" | "acknowledged" | "settled";
export type HandoffTargetKind = "session" | "peer" | "cross_tool" | "draft";
export type HandoffPublicStatusCode = "drafted" | "placed_in_draft" | "delivered" | "acknowledged" | "settled";

export interface HandoffLatestVersionArrived {
  readonly versionId: string;
  readonly createdAt: string;
}

export interface HandoffPublicStatus {
  readonly code: HandoffPublicStatusCode;
  readonly labelZh: string;
  readonly latestVersionArrived?: HandoffLatestVersionArrived;
}

export interface HandoffRecord {
  readonly handoffId: string;
  readonly idempotencyKey: string;
  readonly sourceSessionUid: string | null;
  readonly sourceLabel: string | null;
  readonly targetKind: HandoffTargetKind;
  readonly targetRef: string;
  readonly excerptText: string;
  readonly note: string | null;
  readonly stage: HandoffStoredStage;
  readonly originActor: string;
  readonly onBehalfOf: string;
  readonly recordedBy: string;
  readonly delegationRef: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deliveredAt: string | null;
  readonly acknowledgedAt: string | null;
  readonly settledAt: string | null;
}

export interface HandoffEventRecord {
  readonly eventId: string;
  readonly handoffId: string;
  readonly fromStage: string | null;
  readonly toStage: HandoffStage;
  readonly actor: string;
  readonly evidenceRef: string | null;
  readonly note: string | null;
  readonly createdAt: string;
}

export interface HandoffVersionLinkRecord {
  readonly linkId: string;
  readonly handoffId: string;
  readonly versionId: string;
  readonly artifactId: string | null;
  readonly evidenceRef: string | null;
  readonly actor: string;
  readonly createdAt: string;
}

export interface HandoffView extends HandoffRecord {
  readonly history: readonly HandoffEventRecord[];
  readonly versionLinks: readonly HandoffVersionLinkRecord[];
  readonly publicStatus: HandoffPublicStatus;
}

export type HandoffTimeInput = string | number | Date | (() => string | number | Date);

export interface CreateHandoffInput {
  readonly handoffId: string;
  readonly idempotencyKey: string;
  readonly sourceSessionUid?: string | null;
  readonly sourceLabel?: string | null;
  readonly targetKind: HandoffTargetKind;
  readonly targetRef: string;
  readonly excerptText: string;
  readonly originActor: string;
  readonly onBehalfOf: string;
  readonly delegationRef: string;
  readonly recordedBy?: string | null;
  readonly note?: string | null;
  readonly now?: HandoffTimeInput;
}

export interface AdvanceStageInput {
  readonly expectedCurrentStage?: string | null;
  readonly toStage: HandoffStage | string;
  readonly actor: string;
  readonly evidenceRef?: string | null;
  readonly note?: string | null;
  readonly verifiedBySystem?: boolean;
  readonly now?: HandoffTimeInput;
  readonly nowIso?: HandoffTimeInput;
}

export interface AddVersionArrivalInput {
  readonly versionId: string;
  readonly artifactId?: string | null;
  readonly evidenceRef?: string | null;
  readonly actor: string;
  readonly note?: string | null;
  readonly now?: HandoffTimeInput;
}

export interface HandoffListFilter {
  readonly targetKind?: HandoffTargetKind | string;
  readonly stage?: HandoffStage | string;
  readonly originSessionUid?: string;
  readonly targetRef?: string;
  readonly limit?: number;
  readonly offset?: number;
  /** 阈值毫秒。给定后，对 delivered 状态算出停留时长的条目附 awaitingAckLongerThan 数值。 */
  readonly awaitingAckLongerThan?: number;
  readonly now?: HandoffTimeInput;
}

export interface HandoffListRow extends HandoffView {
  readonly awaitingAckLongerThan?: number;
}

export interface HandoffOk {
  readonly ok: true;
  readonly view: HandoffView;
  readonly deduped?: boolean;
}

export interface HandoffFail {
  readonly ok: false;
  readonly code: string;
}

export type HandoffResult = HandoffOk | HandoffFail;

export const HANDOFF_STAGE_ORDER: readonly HandoffStoredStage[] = ["drafted", "delivered", "acknowledged", "settled"];

const TARGET_KINDS: readonly HandoffTargetKind[] = ["session", "peer", "cross_tool", "draft"];

const PUBLIC_LABELS: Readonly<Record<HandoffPublicStatusCode, string>> = {
  drafted: "草稿已保存",
  placed_in_draft: "已放入对方草稿箱（未发送）",
  delivered: "已送达（待接手确认）",
  acknowledged: "对方已接手",
  settled: "已回执结果",
};

/** 规范化摘要文本：折叠空白并去首尾，用于同键幂等比对。 */
export function normalizeHandoffExcerpt(text: string): string {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

/** 按主阶段与 targetKind 派生公开文案。绝不把 delivered 说成已接手或已完成。 */
export function deriveHandoffPublicStatus(
  stage: HandoffStage,
  targetKind: HandoffTargetKind,
  latestVersionArrived?: HandoffLatestVersionArrived,
): HandoffPublicStatus {
  let code: HandoffPublicStatusCode;
  if (stage === "delivered" && targetKind === "draft") code = "placed_in_draft";
  else if (stage === "delivered") code = "delivered";
  else if (stage === "acknowledged") code = "acknowledged";
  else if (stage === "settled") code = "settled";
  else code = "drafted";
  const status: HandoffPublicStatus = { code, labelZh: PUBLIC_LABELS[code] };
  return latestVersionArrived ? { ...status, latestVersionArrived } : status;
}

function resolveNowIso(value?: HandoffTimeInput): string {
  const v = typeof value === "function" ? value() : value;
  if (typeof v === "string" && v.trim().length > 0) return v;
  if (typeof v === "number" && Number.isFinite(v)) return new Date(v).toISOString();
  if (v instanceof Date) return v.toISOString();
  return new Date().toISOString();
}

function textOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function textOf(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

function mapHandoffRow(row: Record<string, unknown>): HandoffRecord {
  return {
    handoffId: textOf(row.handoff_id),
    idempotencyKey: textOf(row.idempotency_key),
    sourceSessionUid: textOrNull(row.source_session_uid),
    sourceLabel: textOrNull(row.source_label),
    targetKind: textOf(row.target_kind) as HandoffTargetKind,
    targetRef: textOf(row.target_ref),
    excerptText: textOf(row.excerpt_text),
    note: textOrNull(row.note),
    stage: textOf(row.stage) as HandoffStoredStage,
    originActor: textOf(row.origin_actor),
    onBehalfOf: textOf(row.on_behalf_of),
    recordedBy: textOf(row.recorded_by),
    delegationRef: textOf(row.delegation_ref),
    createdAt: textOf(row.created_at),
    updatedAt: textOf(row.updated_at),
    deliveredAt: textOrNull(row.delivered_at),
    acknowledgedAt: textOrNull(row.acknowledged_at),
    settledAt: textOrNull(row.settled_at),
  };
}

function mapEventRow(row: Record<string, unknown>): HandoffEventRecord {
  return {
    eventId: textOf(row.event_id),
    handoffId: textOf(row.handoff_id),
    fromStage: textOrNull(row.from_stage),
    toStage: textOf(row.to_stage) as HandoffStage,
    actor: textOf(row.actor),
    evidenceRef: textOrNull(row.evidence_ref),
    note: textOrNull(row.note),
    createdAt: textOf(row.created_at),
  };
}

function mapVersionLinkRow(row: Record<string, unknown>): HandoffVersionLinkRecord {
  return {
    linkId: textOf(row.link_id),
    handoffId: textOf(row.handoff_id),
    versionId: textOf(row.version_id),
    artifactId: textOrNull(row.artifact_id),
    evidenceRef: textOrNull(row.evidence_ref),
    actor: textOf(row.actor),
    createdAt: textOf(row.created_at),
  };
}

function buildView(db: SqlDatabase, row: Record<string, unknown>): HandoffView {
  const record = mapHandoffRow(row);
  const history = db
    .prepare(
      "SELECT * FROM sf_handoff_receipt_events WHERE handoff_id = ? ORDER BY created_at ASC, rowid ASC",
    )
    .all(record.handoffId)
    .map((item) => mapEventRow(item as Record<string, unknown>));
  const versionLinks = db
    .prepare(
      "SELECT * FROM sf_handoff_version_links WHERE handoff_id = ? ORDER BY created_at ASC, rowid ASC",
    )
    .all(record.handoffId)
    .map((item) => mapVersionLinkRow(item as Record<string, unknown>));
  const lastLink = versionLinks.length > 0 ? versionLinks[versionLinks.length - 1] : undefined;
  const latestVersionArrived: HandoffLatestVersionArrived | undefined = lastLink
    ? { versionId: lastLink.versionId, createdAt: lastLink.createdAt }
    : undefined;
  const publicStatus = deriveHandoffPublicStatus(record.stage, record.targetKind, latestVersionArrived);
  return { ...record, history, versionLinks, publicStatus };
}

function newEventId(): string {
  return `hre_${randomUUID()}`;
}

function newLinkId(): string {
  return `hvl_${randomUUID()}`;
}

export class HandoffReceiptStore {
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  createHandoff(input: CreateHandoffInput): HandoffResult {
    const handoffId = textOf(input?.handoffId).trim();
    const idempotencyKey = textOf(input?.idempotencyKey).trim();
    const targetKind = textOf(input?.targetKind) as HandoffTargetKind;
    const targetRef = textOf(input?.targetRef).trim();
    const excerptText = textOf(input?.excerptText);
    const originActor = textOf(input?.originActor).trim();
    const onBehalfOf = textOf(input?.onBehalfOf).trim();
    const recordedBy = textOf(input?.recordedBy).trim();
    const delegationRef = textOf(input?.delegationRef).trim();

    if (!handoffId || !idempotencyKey || !targetRef || !excerptText.trim()) {
      return { ok: false, code: "INVALID_INPUT" };
    }
    if (!TARGET_KINDS.includes(targetKind)) return { ok: false, code: "INVALID_TARGET_KIND" };
    if (!originActor || !onBehalfOf || !recordedBy || !delegationRef) {
      return { ok: false, code: "ATTRIBUTION_REQUIRED" };
    }

    const normalizedExcerpt = normalizeHandoffExcerpt(excerptText);
    const nowIso = resolveNowIso(input.now);

    return inImmediateTx(this.db, (): HandoffResult => {
      const existing = this.db
        .prepare("SELECT * FROM sf_handoff_receipts WHERE idempotency_key = ?")
        .get(idempotencyKey) as Record<string, unknown> | undefined;
      if (existing) {
        const sameTarget =
          textOf(existing.target_ref) === targetRef && textOf(existing.target_kind) === targetKind;
        const sameText = normalizeHandoffExcerpt(textOf(existing.excerpt_text)) === normalizedExcerpt;
        if (!sameTarget || !sameText) return { ok: false, code: "HANDOFF_KEY_CONFLICT" };
        return { ok: true, view: buildView(this.db, existing), deduped: true };
      }

      const byId = this.db
        .prepare("SELECT handoff_id FROM sf_handoff_receipts WHERE handoff_id = ?")
        .get(handoffId) as Record<string, unknown> | undefined;
      if (byId) return { ok: false, code: "HANDOFF_ID_CONFLICT" };

      this.db
        .prepare(
          "INSERT INTO sf_handoff_receipts (handoff_id, idempotency_key, source_session_uid, source_label, target_kind, target_ref, excerpt_text, note, stage, origin_actor, on_behalf_of, recorded_by, delegation_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'drafted', ?, ?, ?, ?, ?, ?)",
        )
        .run(
          handoffId,
          idempotencyKey,
          textOrNull(input.sourceSessionUid),
          textOrNull(input.sourceLabel),
          targetKind,
          targetRef,
          excerptText,
          textOrNull(input.note),
          originActor,
          onBehalfOf,
          recordedBy,
          delegationRef,
          nowIso,
          nowIso,
        );

      this.db
        .prepare(
          "INSERT INTO sf_handoff_receipt_events (event_id, handoff_id, from_stage, to_stage, actor, evidence_ref, note, created_at) VALUES (?, ?, NULL, 'drafted', ?, NULL, ?, ?)",
        )
        .run(newEventId(), handoffId, originActor, textOrNull(input.note), nowIso);

      const view = this.getHandoff(handoffId);
      if (!view) return { ok: false, code: "HANDOFF_NOT_FOUND" };
      return { ok: true, view };
    });
  }

  advanceStage(handoffId: string, input: AdvanceStageInput): HandoffResult {
    const toStage = textOf(input?.toStage);
    if (toStage === "new_version") return { ok: false, code: "USE_VERSION_ARRIVAL" };
    if (!HANDOFF_STAGE_ORDER.includes(toStage as HandoffStoredStage)) {
      return { ok: false, code: "INVALID_STAGE" };
    }
    const actor = textOf(input?.actor).trim();
    if (!actor) return { ok: false, code: "ACTOR_REQUIRED" };

    const evidenceRef = textOf(input?.evidenceRef).trim();
    const nowIso = resolveNowIso(input.now ?? input.nowIso);

    return inImmediateTx(this.db, (): HandoffResult => {
      const row = this.db
        .prepare("SELECT * FROM sf_handoff_receipts WHERE handoff_id = ?")
        .get(handoffId) as Record<string, unknown> | undefined;
      if (!row) return { ok: false, code: "HANDOFF_NOT_FOUND" };

      const currentStage = textOf(row.stage) as HandoffStoredStage;
      if (
        input.expectedCurrentStage !== undefined &&
        input.expectedCurrentStage !== null &&
        input.expectedCurrentStage !== currentStage
      ) {
        return { ok: false, code: "STAGE_CONFLICT" };
      }

      const fromIndex = HANDOFF_STAGE_ORDER.indexOf(currentStage);
      const toIndex = HANDOFF_STAGE_ORDER.indexOf(toStage as HandoffStoredStage);
      if (toIndex <= fromIndex) return { ok: false, code: "STAGE_REGRESSION_FORBIDDEN" };
      if (toIndex !== fromIndex + 1) return { ok: false, code: "STAGE_TRANSITION_FORBIDDEN" };

      if (!evidenceRef) return { ok: false, code: "EVIDENCE_REQUIRED" };
      if (toStage === "acknowledged") {
        const isSelfReport = actor === textOf(row.origin_actor).trim();
        if (isSelfReport && input.verifiedBySystem !== true) {
          return { ok: false, code: "SELF_ACK_FORBIDDEN" };
        }
      }

      const sets = ["stage = ?", "updated_at = ?"];
      const params: unknown[] = [toStage, nowIso];
      if (toStage === "delivered") {
        sets.push("delivered_at = ?");
        params.push(nowIso);
      } else if (toStage === "acknowledged") {
        sets.push("acknowledged_at = ?");
        params.push(nowIso);
      } else if (toStage === "settled") {
        sets.push("settled_at = ?");
        params.push(nowIso);
      }
      params.push(handoffId, currentStage);
      const updated = this.db
        .prepare(`UPDATE sf_handoff_receipts SET ${sets.join(", ")} WHERE handoff_id = ? AND stage = ?`)
        .run(...params);
      if (Number(updated.changes) !== 1) return { ok: false, code: "STAGE_CONFLICT" };

      this.db
        .prepare(
          "INSERT INTO sf_handoff_receipt_events (event_id, handoff_id, from_stage, to_stage, actor, evidence_ref, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(newEventId(), handoffId, currentStage, toStage, actor, evidenceRef, textOrNull(input.note), nowIso);

      const view = this.getHandoff(handoffId);
      if (!view) return { ok: false, code: "HANDOFF_NOT_FOUND" };
      return { ok: true, view };
    });
  }

  addVersionArrival(handoffId: string, input: AddVersionArrivalInput): HandoffResult {
    const versionId = textOf(input?.versionId).trim();
    const actor = textOf(input?.actor).trim();
    const evidenceRef = textOf(input?.evidenceRef).trim();
    if (!versionId) return { ok: false, code: "INVALID_INPUT" };
    if (!actor) return { ok: false, code: "ACTOR_REQUIRED" };
    if (!evidenceRef) return { ok: false, code: "EVIDENCE_REQUIRED" };
    const nowIso = resolveNowIso(input.now);

    return inImmediateTx(this.db, (): HandoffResult => {
      const row = this.db
        .prepare("SELECT * FROM sf_handoff_receipts WHERE handoff_id = ?")
        .get(handoffId) as Record<string, unknown> | undefined;
      if (!row) return { ok: false, code: "HANDOFF_NOT_FOUND" };

      const existingLink = this.db
        .prepare("SELECT link_id FROM sf_handoff_version_links WHERE handoff_id = ? AND version_id = ?")
        .get(handoffId, versionId) as Record<string, unknown> | undefined;
      if (existingLink) {
        const view = this.getHandoff(handoffId);
        if (!view) return { ok: false, code: "HANDOFF_NOT_FOUND" };
        return { ok: true, view, deduped: true };
      }

      this.db
        .prepare(
          "INSERT INTO sf_handoff_version_links (link_id, handoff_id, version_id, artifact_id, evidence_ref, actor, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(newLinkId(), handoffId, versionId, textOrNull(input.artifactId), evidenceRef, actor, nowIso);

      this.db
        .prepare(
          "INSERT INTO sf_handoff_receipt_events (event_id, handoff_id, from_stage, to_stage, actor, evidence_ref, note, created_at) VALUES (?, ?, ?, 'new_version', ?, ?, ?, ?)",
        )
        .run(newEventId(), handoffId, textOf(row.stage), actor, evidenceRef, textOrNull(input.note), nowIso);

      const touched = this.db
        .prepare("UPDATE sf_handoff_receipts SET updated_at = ? WHERE handoff_id = ?")
        .run(nowIso, handoffId);
      if (Number(touched.changes) !== 1) return { ok: false, code: "HANDOFF_NOT_FOUND" };

      const view = this.getHandoff(handoffId);
      if (!view) return { ok: false, code: "HANDOFF_NOT_FOUND" };
      return { ok: true, view };
    });
  }

  getHandoff(handoffId: string): HandoffView | null {
    const row = this.db
      .prepare("SELECT * FROM sf_handoff_receipts WHERE handoff_id = ?")
      .get(handoffId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return buildView(this.db, row);
  }

  getByKey(idempotencyKey: string): HandoffView | null {
    const row = this.db
      .prepare("SELECT * FROM sf_handoff_receipts WHERE idempotency_key = ?")
      .get(idempotencyKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    return buildView(this.db, row);
  }

  /** 对外的派生状态：传 handoffId 返回该条 publicStatus；也可直接传 stage 与 targetKind。 */
  toPublicStatus(handoffId: string): HandoffPublicStatus | null;
  toPublicStatus(stage: HandoffStage, targetKind: HandoffTargetKind): HandoffPublicStatus;
  toPublicStatus(handoffIdOrStage: string, targetKind?: HandoffTargetKind): HandoffPublicStatus | null {
    if (targetKind !== undefined) {
      return deriveHandoffPublicStatus(handoffIdOrStage as HandoffStage, targetKind);
    }
    const view = this.getHandoff(handoffIdOrStage);
    return view ? view.publicStatus : null;
  }

  listHandoffs(filter: HandoffListFilter = {}): HandoffListRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.targetKind) {
      where.push("target_kind = ?");
      params.push(String(filter.targetKind));
    }
    if (filter.stage) {
      where.push("stage = ?");
      params.push(String(filter.stage));
    }
    if (filter.originSessionUid) {
      where.push("source_session_uid = ?");
      params.push(String(filter.originSessionUid));
    }
    if (filter.targetRef) {
      where.push("target_ref = ?");
      params.push(String(filter.targetRef));
    }

    const rawLimit = Number(filter.limit ?? 100);
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, Math.floor(rawLimit))) : 100;
    const rawOffset = Number(filter.offset ?? 0);
    const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM sf_handoff_receipts ${clause} ORDER BY created_at DESC, handoff_id ASC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    const threshold = filter.awaitingAckLongerThan;
    const nowMs = new Date(resolveNowIso(filter.now)).getTime();
    return rows.map((row) => {
      const view = buildView(this.db, row);
      if (typeof threshold === "number" && Number.isFinite(threshold) && view.stage === "delivered" && view.deliveredAt) {
        const elapsed = nowMs - new Date(view.deliveredAt).getTime();
        if (Number.isFinite(elapsed) && elapsed >= threshold) {
          return { ...view, awaitingAckLongerThan: elapsed };
        }
      }
      return view;
    });
  }
}
