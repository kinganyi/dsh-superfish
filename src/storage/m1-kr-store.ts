/**
 * M1 KR Governance Storage Delegate (`src/storage/m1-kr-store.ts`).
 *
 * Persists KR definition proposals, Owner-approved KR definitions, delivery evidence references
 * (never file copies, never physical delete of deliveries) and delivery lifecycle transitions.
 * Uses `SqlDatabase` passed from `SqliteStorage` (never imports `node:sqlite`).
 * All mutations run inside the engine's `runControlTx` transaction; this store never opens its own.
 */
import { nextId, nowIso } from "../domain/ids.ts";
import {
  DEFAULT_KR_STALE_AFTER_HOURS,
  KR_ACHIEVED_REOPEN_REQUIRED,
  evaluateKrEvidenceAcceptance,
  krLifecycleAllowsSubmission,
  normalizeDueAt,
  parseDeliverableSpec,
  parseStoredDeliverableSpec,
  serializeDeliverableSpec,
  validateKrDefinitionFields,
  deriveKrNudgeReason,
  type KrAcceptDeliveryStoreResult,
  type KrAdoptLegacyStoreInput,
  type KrCreateStoreInput,
  type KrDeliverableSpec,
  type KrDeliveryKind,
  type KrDeliveryLifecycle,
  type KrDeliverySubmitStoreInput,
  type KrDeliveryView,
  type KrDeliveryVerifyResult,
  type KrLifecycle,
  type KrNudgeCandidateView,
  type KrProposalStatus,
  type KrProposalCreateInput,
  type KrProposalEdits,
  type KrProposalView,
  type KrProposedByKind,
  type KrSettleProposalStoreResult,
  type KrUpdateDefinitionStoreInput,
  type KrValidationStatus,
} from "../domain/kr-governance.ts";
import type { ProjectKeyResultView } from "../domain/projects.ts";
import { KR_SELECT_SQL, mapKeyResultRow, type M1ProjectsStore } from "./m1-projects-store.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { parseJsonSafe, strOrNull } from "./store-helpers.ts";

function krErr(code: string, message: string): Error & { readonly code: string } {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function mapProposalRow(r: Record<string, unknown>): KrProposalView {
  const spec = parseStoredDeliverableSpec(r.deliverable_spec_json);
  const rawSnapshot = strOrNull(r.adopted_snapshot_json);
  let adoptedSnapshot: Record<string, unknown> | null = null;
  if (rawSnapshot) {
    const parsed = parseJsonSafe<unknown>(rawSnapshot, null);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) adoptedSnapshot = parsed as Record<string, unknown>;
  }
  return {
    proposalId: String(r.proposal_id),
    projectId: String(r.project_id),
    krId: strOrNull(r.kr_id),
    baseVersion: Number(r.base_version ?? 0),
    kind: String(r.kind) as KrProposalView["kind"],
    title: String(r.title),
    deliverable: String(r.deliverable),
    visibleOutcome: String(r.visible_outcome),
    acceptance: String(r.acceptance),
    requiredKinds: spec.requiredKinds,
    deliverableSpec: spec,
    streamId: strOrNull(r.stream_id),
    streamName: strOrNull(r.stream_name),
    ownerBotId: strOrNull(r.owner_bot_id),
    ownerBotName: strOrNull(r.owner_bot_name),
    dueAt: strOrNull(r.due_at),
    rationale: String(r.rationale ?? ""),
    openQuestions: parseJsonSafe<string[]>(r.open_questions_json, []).filter((x) => typeof x === "string"),
    sourceMessageId: strOrNull(r.source_message_id),
    proposedByKind: String(r.proposed_by_kind) as KrProposedByKind,
    proposedById: String(r.proposed_by_id),
    status: String(r.status) as KrProposalStatus,
    appliedKrId: strOrNull(r.applied_kr_id),
    appliedVersion: r.applied_version === null || r.applied_version === undefined ? null : Number(r.applied_version),
    editedByOwner: Number(r.edited_by_owner ?? 0) === 1,
    adoptedSnapshot,
    decidedBy: strOrNull(r.decided_by),
    decidedAt: strOrNull(r.decided_at),
    decisionNote: String(r.decision_note ?? ""),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function mapDeliveryRow(r: Record<string, unknown>): KrDeliveryView {
  const validation = parseJsonSafe<Record<string, unknown>>(r.validation_json, {});
  const sha = strOrNull(r.sha256);
  return {
    deliveryId: String(r.delivery_id),
    krId: String(r.kr_id),
    projectId: String(r.project_id),
    kind: String(r.kind) as KrDeliveryKind,
    targetText: String(r.target_text ?? ""),
    targetUrl: strOrNull(r.target_url),
    rootId: strOrNull(r.root_id),
    relPath: strOrNull(r.rel_path),
    absPath: strOrNull(r.abs_path),
    sha256: sha,
    sizeBytes: r.size_bytes === null || r.size_bytes === undefined ? null : Number(r.size_bytes),
    mtimeMs: r.mtime_ms === null || r.mtime_ms === undefined ? null : Number(r.mtime_ms),
    validationStatus: String(r.validation_status) as KrValidationStatus,
    validation: validation && typeof validation === "object" && !Array.isArray(validation) ? validation : {},
    lastCheckedAt: strOrNull(r.last_checked_at),
    lifecycle: String(r.lifecycle) as KrDeliveryLifecycle,
    supersedesDeliveryId: strOrNull(r.supersedes_delivery_id),
    submittedByKind: String(r.submitted_by_kind) as KrProposedByKind,
    submittedById: String(r.submitted_by_id),
    note: String(r.note ?? ""),
    decidedBy: strOrNull(r.decided_by),
    decidedAt: strOrNull(r.decided_at),
    decisionNote: String(r.decision_note ?? ""),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    evidenceChanged: validation?.changed === true || validation?.evidenceChanged === true,
    shortSha: sha ? sha.slice(0, 12) : null,
  };
}

const PROPOSAL_SELECT = `
  SELECT p.*, s.name AS stream_name, b.name AS owner_bot_name
  FROM sf_kr_proposals p
  LEFT JOIN sf_streams s ON s.stream_id = p.stream_id
  LEFT JOIN sf_bots b ON b.bot_id = p.owner_bot_id
`;

export class M1KrStore {
  private readonly db: SqlDatabase;
  private readonly m1: M1ProjectsStore;

  constructor(db: SqlDatabase, m1: M1ProjectsStore) {
    this.db = db;
    this.m1 = m1;
  }

  private resolveProject(projectKeyOrId: string): { readonly projectId: string; readonly key: string; readonly name: string } | null {
    const row = this.db
      .prepare("SELECT project_id, key, name FROM sf_projects WHERE key = ? OR project_id = ?")
      .get(projectKeyOrId, projectKeyOrId);
    if (!row) return null;
    return { projectId: String(row.project_id), key: String(row.key), name: String(row.name) };
  }

  private assertStreamInProject(streamId: string | null, projectId: string): void {
    if (streamId === null) return;
    const row = this.db.prepare("SELECT stream_id FROM sf_streams WHERE stream_id = ? AND project_id = ?").get(streamId, projectId);
    if (!row) throw krErr("STREAM_NOT_FOUND", `工作线 ${streamId} 不属于该项目`);
  }

  private assertOwnerBot(ownerBotId: string | null): void {
    if (ownerBotId === null) return;
    const row = this.db.prepare("SELECT bot_id FROM sf_bots WHERE bot_id = ? AND status <> 'retired'").get(ownerBotId);
    if (!row) throw krErr("BOT_NOT_FOUND", `负责 BOT ${ownerBotId} 不存在或已停用`);
  }

  getKeyResult(krId: string): ProjectKeyResultView | null {
    const row = this.db.prepare(`${KR_SELECT_SQL} WHERE kr.kr_id = ?`).get(krId);
    return row ? mapKeyResultRow(row) : null;
  }

  private listProposalsBy(whereSql: string, args: readonly unknown[]): readonly KrProposalView[] {
    const rows = this.db
      .prepare(`${PROPOSAL_SELECT} ${whereSql} ORDER BY CASE p.status WHEN 'proposed' THEN 0 ELSE 1 END, p.created_at DESC`)
      .all(...args);
    return rows.map(mapProposalRow);
  }

  listKrProposals(projectKeyOrId: string, status?: KrProposalStatus): readonly KrProposalView[] {
    const proj = this.resolveProject(projectKeyOrId);
    if (!proj) return [];
    if (status) return this.listProposalsBy("WHERE p.project_id = ? AND p.status = ?", [proj.projectId, status]);
    return this.listProposalsBy("WHERE p.project_id = ?", [proj.projectId]);
  }

  listKrProposalsByProject(projectId: string): readonly KrProposalView[] {
    return this.listProposalsBy("WHERE p.project_id = ?", [projectId]);
  }

  getKrProposal(proposalId: string): KrProposalView | null {
    const row = this.db.prepare(`${PROPOSAL_SELECT} WHERE p.proposal_id = ?`).get(proposalId);
    return row ? mapProposalRow(row) : null;
  }

  /** Returns the KR id referenced by a projection helper if proposal status is pending. */
  private getProposalRow(proposalId: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT * FROM sf_kr_proposals WHERE proposal_id = ?").get(proposalId);
  }

  createKrProposal(params: KrProposalCreateInput): KrProposalView | null {
    const proj = this.resolveProject(params.projectKey);
    if (!proj) return null;
    const now = nowIso();
    let kind: "create" | "revise" | "adopt_legacy" = "create";
    let krId: string | null = null;
    let baseVersion = 0;
    let streamId: string | null = params.streamId === undefined ? null : params.streamId;
    let ownerBotId: string | null = params.ownerBotId === undefined ? null : params.ownerBotId;
    let dueAt: string | null = params.dueAt === undefined ? null : params.dueAt;

    if (params.krId) {
      const kr = this.getKeyResult(params.krId);
      if (!kr || kr.projectId !== proj.projectId) {
        throw krErr("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      }
      if (kr.lifecycle === "retired") {
        throw krErr("KR_STATE_CONFLICT", "已退役的关键成果不可再提议修改（请先由 Owner 重新开启）");
      }
      if (kr.lifecycle === "achieved") {
        throw krErr(
          KR_ACHIEVED_REOPEN_REQUIRED,
          "已达成 KR 需先重新开启再修改（请先由 Owner 执行 reopenKeyResult 后再提交修订提案）",
        );
      }
      krId = kr.krId;
      kind = kr.lifecycle === "legacy_unreviewed" ? "adopt_legacy" : "revise";
      if (params.baseVersion !== undefined) {
        if (!Number.isInteger(params.baseVersion) || params.baseVersion !== kr.version) {
          throw krErr("KR_VERSION_CONFLICT", `关键成果已被修改（当前 v${kr.version}，提议基于 v${String(params.baseVersion)}）`);
        }
        baseVersion = params.baseVersion;
      } else {
        baseVersion = kr.version;
      }
      if (params.streamId === undefined) streamId = kr.streamId;
      if (params.ownerBotId === undefined) ownerBotId = kr.ownerBotId;
      if (params.dueAt === undefined) dueAt = kr.dueAt;
    } else if (params.baseVersion !== undefined && params.baseVersion !== 0) {
      throw krErr("KR_VERSION_CONFLICT", "新建 KR 提案的 baseVersion 必须为 0 或省略");
    }

    this.assertStreamInProject(streamId, proj.projectId);
    this.assertOwnerBot(ownerBotId);
    const due = normalizeDueAt(dueAt);
    if (!due.ok) throw krErr(due.code, due.message);
    dueAt = due.value;

    let sourceMessageId: string | null = null;
    if (params.sourceMessageId && params.sourceMessageId.trim().length > 0) {
      const msg = this.db.prepare("SELECT message_id FROM sf_room_messages WHERE message_id = ?").get(params.sourceMessageId.trim());
      if (msg) sourceMessageId = String(msg.message_id);
    }

    const proposalId = nextId("krProposal");
    this.db
      .prepare(
        `INSERT INTO sf_kr_proposals
         (proposal_id, project_id, kr_id, base_version, kind, title, deliverable, visible_outcome, acceptance,
          deliverable_spec_json, stream_id, owner_bot_id, due_at, rationale, open_questions_json,
          source_message_id, proposed_by_kind, proposed_by_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`,
      )
      .run(
        proposalId,
        proj.projectId,
        krId,
        baseVersion,
        kind,
        params.title.trim(),
        params.deliverable.trim(),
        params.visibleOutcome.trim(),
        params.acceptance.trim(),
        serializeDeliverableSpec(params.spec),
        streamId,
        ownerBotId,
        dueAt,
        params.rationale.trim(),
        JSON.stringify(params.openQuestions),
        sourceMessageId,
        params.proposedByKind,
        params.proposedById.trim(),
        now,
        now,
      );
    return this.getKrProposal(proposalId);
  }

  rejectKrProposal(proposalId: string, actorId: string, note: string): KrProposalView | null {
    const now = nowIso();
    return inImmediateTx(this.db, () => {
      const row = this.getProposalRow(proposalId);
      if (!row) return null;
      if (String(row.status) !== "proposed") {
        throw krErr("PROPOSAL_NOT_PENDING", `该 KR 提案当前状态为 ${String(row.status)}，不可重复裁决`);
      }
      this.db
        .prepare(
          `UPDATE sf_kr_proposals SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
           WHERE proposal_id = ?`,
        )
        .run(actorId, now, note.trim(), now, proposalId);
      return this.getKrProposal(proposalId);
    });
  }

  /**
   * Owner approves a proposal, optionally applying Owner `edits`. Kind create → new active v1 KR;
   * kind revise → KR definition updated (version+1); kind adopt_legacy → legacy becomes active.
   * Same-KR other `proposed` proposals are superseded. Original proposal fields stay intact.
   */
  settleKrProposalApproval(
    proposalId: string,
    actorId: string,
    edits: KrProposalEdits | null,
    note: string,
  ): KrSettleProposalStoreResult | null {
    const now = nowIso();
    return inImmediateTx(this.db, () => {
      const row = this.getProposalRow(proposalId);
      if (!row) return null;
      if (String(row.status) !== "proposed") {
        throw krErr("PROPOSAL_NOT_PENDING", `该 KR 提案当前状态为 ${String(row.status)}，不可重复裁决`);
      }
      const projectId = String(row.project_id);
      const proj = this.db.prepare("SELECT project_id, key FROM sf_projects WHERE project_id = ?").get(projectId);
      if (!proj) throw krErr("PROJECT_NOT_FOUND", `关联项目 ${projectId} 不存在`);
      const edit = edits ?? {};
      const hasEdits = edits !== null && Object.keys(edits).length > 0;

      const kind = String(row.kind) as KrProposalView["kind"];
      const existingKr = row.kr_id ? this.getKeyResult(String(row.kr_id)) : null;

      const fields = validateKrDefinitionFields({
        title: edit.title !== undefined ? edit.title : row.title,
        deliverable: edit.deliverable !== undefined ? edit.deliverable : row.deliverable,
        visibleOutcome: edit.visibleOutcome !== undefined ? edit.visibleOutcome : row.visible_outcome,
        acceptance: edit.acceptance !== undefined ? edit.acceptance : row.acceptance,
      });
      if (!fields.ok) throw krErr(fields.code, fields.message);

      let spec: KrDeliverableSpec;
      if (edit.deliverableSpec !== undefined || edit.requiredKinds !== undefined) {
        const parsed = parseDeliverableSpec(edit.deliverableSpec !== undefined ? edit.deliverableSpec : edit.requiredKinds);
        if (!parsed.ok) throw krErr(parsed.code, parsed.message);
        spec = parsed.spec;
      } else {
        spec = parseStoredDeliverableSpec(row.deliverable_spec_json);
      }

      const streamId = edit.streamId !== undefined ? edit.streamId : strOrNull(row.stream_id);
      const ownerBotId = edit.ownerBotId !== undefined ? edit.ownerBotId : strOrNull(row.owner_bot_id);
      const due = normalizeDueAt(edit.dueAt !== undefined ? edit.dueAt : strOrNull(row.due_at));
      if (!due.ok) throw krErr(due.code, due.message);
      this.assertStreamInProject(streamId, projectId);
      this.assertOwnerBot(ownerBotId);

      let appliedKrId: string;
      let appliedVersion: number;
      let lifecycle: KrLifecycle;

      if (kind === "create") {
        appliedKrId = nextId("keyResult");
        appliedVersion = 1;
        lifecycle = "active";
        this.db
          .prepare(
            `INSERT INTO sf_project_key_results
             (kr_id, project_id, stream_id, title, acceptance, status, owner_bot_id, progress_pct, updated_by, created_at, updated_at,
              lifecycle, version, deliverable, visible_outcome, deliverable_spec_json, approved_by, approved_at, due_at, source_proposal_id)
             VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            appliedKrId,
            projectId,
            streamId,
            fields.value.title,
            fields.value.acceptance,
            ownerBotId,
            actorId,
            now,
            now,
            fields.value.deliverable,
            fields.value.visibleOutcome,
            serializeDeliverableSpec(spec),
            actorId,
            now,
            due.value,
            proposalId,
          );
      } else {
        if (!existingKr) throw krErr("KR_NOT_FOUND", "提案关联的关键成果不存在");
        if (kind === "adopt_legacy") {
          if (existingKr.lifecycle !== "legacy_unreviewed") {
            throw krErr("KR_STATE_CONFLICT", "仅 legacy_unreviewed 的旧关键成果可走补审采纳");
          }
        } else if (kind === "revise") {
          if (existingKr.lifecycle === "legacy_unreviewed" || existingKr.lifecycle === "retired") {
            throw krErr("KR_STATE_CONFLICT", `当前生命周期 ${existingKr.lifecycle} 不可通过 revise 提案修改`);
          }
          if (existingKr.lifecycle === "achieved") {
            throw krErr(
              KR_ACHIEVED_REOPEN_REQUIRED,
              "已达成 KR 需先重新开启再修改（请先由 Owner 执行 reopenKeyResult 后再通过修订提案）",
            );
          }
        }
        if (existingKr.version !== Number(row.base_version ?? 0)) {
          throw krErr("KR_VERSION_CONFLICT", `关键成果已被修改（当前 v${existingKr.version}，提案基于 v${String(row.base_version)}）`);
        }
        appliedKrId = existingKr.krId;
        appliedVersion = existingKr.version + 1;
        lifecycle = kind === "adopt_legacy" ? "active" : existingKr.lifecycle;
        this.db
          .prepare(
            `UPDATE sf_project_key_results
             SET stream_id = ?, title = ?, acceptance = ?, owner_bot_id = ?, version = ?, approved_by = ?, approved_at = ?,
                 updated_by = ?, updated_at = ?, deliverable = ?, visible_outcome = ?, deliverable_spec_json = ?,
                 due_at = ?, lifecycle = ?, source_proposal_id = COALESCE(source_proposal_id, ?)
             WHERE kr_id = ?`,
          )
          .run(
            streamId,
            fields.value.title,
            fields.value.acceptance,
            ownerBotId,
            appliedVersion,
            actorId,
            now,
            actorId,
            now,
            fields.value.deliverable,
            fields.value.visibleOutcome,
            serializeDeliverableSpec(spec),
            due.value,
            lifecycle,
            proposalId,
            appliedKrId,
          );
      }

      const snapshot = {
        krId: appliedKrId,
        version: appliedVersion,
        lifecycle,
        title: fields.value.title,
        deliverable: fields.value.deliverable,
        visibleOutcome: fields.value.visibleOutcome,
        acceptance: fields.value.acceptance,
        requiredKinds: [...spec.requiredKinds],
        minValidDeliveries: spec.minValidDeliveries,
        streamId,
        ownerBotId,
        dueAt: due.value,
        approvedBy: actorId,
        approvedAt: now,
      };

      this.db
        .prepare(
          `UPDATE sf_kr_proposals
           SET status = 'approved', applied_kr_id = ?, applied_version = ?, edited_by_owner = ?, adopted_snapshot_json = ?,
               decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
           WHERE proposal_id = ?`,
        )
        .run(
          appliedKrId,
          appliedVersion,
          hasEdits ? 1 : 0,
          JSON.stringify(snapshot),
          actorId,
          now,
          note.trim(),
          now,
          proposalId,
        );

      const supersededProposalIds: string[] = [];
      if (row.kr_id) {
        const peers = this.db
          .prepare("SELECT proposal_id FROM sf_kr_proposals WHERE kr_id = ? AND status = 'proposed' AND proposal_id <> ?")
          .all(String(row.kr_id), proposalId);
        for (const peer of peers) {
          supersededProposalIds.push(String(peer.proposal_id));
        }
        if (supersededProposalIds.length > 0) {
          this.db
            .prepare(
              "UPDATE sf_kr_proposals SET status = 'superseded', updated_at = ? WHERE kr_id = ? AND status = 'proposed' AND proposal_id <> ?",
            )
            .run(now, String(row.kr_id), proposalId);
        }
      }

      return {
        proposal: this.getKrProposal(proposalId)!,
        keyResult: this.getKeyResult(appliedKrId)!,
        supersededProposalIds,
      };
    });
  }

  createKr(params: KrCreateStoreInput): ProjectKeyResultView | null {
    const proj = this.resolveProject(params.projectKey);
    if (!proj) return null;
    this.assertStreamInProject(params.streamId, proj.projectId);
    this.assertOwnerBot(params.ownerBotId);
    const due = normalizeDueAt(params.dueAt);
    if (!due.ok) throw krErr(due.code, due.message);
    const now = nowIso();
    const krId = nextId("keyResult");
    this.db
      .prepare(
        `INSERT INTO sf_project_key_results
         (kr_id, project_id, stream_id, title, acceptance, status, owner_bot_id, progress_pct, updated_by, created_at, updated_at,
          lifecycle, version, deliverable, visible_outcome, deliverable_spec_json, approved_by, approved_at, due_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?, ?, 'active', 1, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        krId,
        proj.projectId,
        params.streamId,
        params.fields.title,
        params.fields.acceptance,
        params.ownerBotId,
        params.actorId,
        now,
        now,
        params.fields.deliverable,
        params.fields.visibleOutcome,
        serializeDeliverableSpec(params.spec),
        params.actorId,
        now,
        due.value,
      );
    return this.getKeyResult(krId);
  }

  updateKrDefinition(params: KrUpdateDefinitionStoreInput): ProjectKeyResultView | null {
    return inImmediateTx(this.db, () => {
      const kr = this.getKeyResult(params.krId);
      if (!kr) return null;
      if (kr.lifecycle === "retired") {
        throw krErr("KR_STATE_CONFLICT", "已退役的关键成果不可编辑（请先由 Owner 重新开启）");
      }
      if (kr.lifecycle === "achieved") {
        throw krErr(
          KR_ACHIEVED_REOPEN_REQUIRED,
          "已达成 KR 需先重新开启再修改（请先由 Owner 执行 reopenKeyResult）",
        );
      }
      if (kr.version !== params.expectedVersion) {
        throw krErr("KR_VERSION_CONFLICT", `关键成果已被修改（当前 v${kr.version}，提交基于 v${params.expectedVersion}）`);
      }
      this.assertStreamInProject(params.streamId, kr.projectId);
      this.assertOwnerBot(params.ownerBotId);
      const due = normalizeDueAt(params.dueAt);
      if (!due.ok) throw krErr(due.code, due.message);
      const now = nowIso();
      // Definition-only update: lifecycle/status/progress_pct/achieved_* are NEVER touched here.
      this.db
        .prepare(
          `UPDATE sf_project_key_results
           SET stream_id = ?, title = ?, acceptance = ?, owner_bot_id = ?, version = version + 1,
               deliverable = ?, visible_outcome = ?, deliverable_spec_json = ?, due_at = ?, updated_by = ?, updated_at = ?
           WHERE kr_id = ? AND version = ?`,
        )
        .run(
          params.streamId,
          params.fields.title,
          params.fields.acceptance,
          params.ownerBotId,
          params.fields.deliverable,
          params.fields.visibleOutcome,
          serializeDeliverableSpec(params.spec),
          due.value,
          params.actorId,
          now,
          params.krId,
          params.expectedVersion,
        );
      // F3: a direct Owner edit bumps the version, so every pending proposal based on an older
      // version can never be applied. Supersede them in the same transaction; proposal content
      // stays intact for audit/history.
      this.db
        .prepare(
          "UPDATE sf_kr_proposals SET status = 'superseded', updated_at = ? WHERE kr_id = ? AND status = 'proposed'",
        )
        .run(now, kr.krId);
      return this.getKeyResult(params.krId);
    });
  }

  /** Owner directly adopts a legacy_unreviewed KR; writes an approved `adopt_legacy` proposal row for audit. */
  adoptLegacyKr(params: KrAdoptLegacyStoreInput): { readonly proposal: KrProposalView; readonly keyResult: ProjectKeyResultView } | null {
    return inImmediateTx(this.db, () => {
      const kr = this.getKeyResult(params.krId);
      if (!kr) return null;
      if (kr.lifecycle !== "legacy_unreviewed") {
        throw krErr("KR_STATE_CONFLICT", "仅 legacy_unreviewed 的旧关键成果可补审采纳（当前已是正式生命周期）");
      }
      const fields = validateKrDefinitionFields({
        title: params.title !== undefined ? params.title : kr.title,
        deliverable: params.deliverable,
        visibleOutcome: params.visibleOutcome,
        acceptance: params.acceptance,
      });
      if (!fields.ok) throw krErr(fields.code, fields.message);
      const streamId = params.streamId !== undefined ? params.streamId : kr.streamId;
      const ownerBotId = params.ownerBotId !== undefined ? params.ownerBotId : kr.ownerBotId;
      const due = normalizeDueAt(params.dueAt !== undefined ? params.dueAt : kr.dueAt);
      if (!due.ok) throw krErr(due.code, due.message);
      this.assertStreamInProject(streamId, kr.projectId);
      this.assertOwnerBot(ownerBotId);

      const now = nowIso();
      const proposalId = nextId("krProposal");
      const newVersion = kr.version + 1;
      const snapshot = {
        krId: kr.krId,
        version: newVersion,
        lifecycle: "active",
        title: fields.value.title,
        deliverable: fields.value.deliverable,
        visibleOutcome: fields.value.visibleOutcome,
        acceptance: fields.value.acceptance,
        requiredKinds: [...params.spec.requiredKinds],
        minValidDeliveries: params.spec.minValidDeliveries,
        streamId,
        ownerBotId,
        dueAt: due.value,
        approvedBy: params.actorId,
        approvedAt: now,
      };
      this.db
        .prepare(
          `INSERT INTO sf_kr_proposals
           (proposal_id, project_id, kr_id, base_version, kind, title, deliverable, visible_outcome, acceptance,
            deliverable_spec_json, stream_id, owner_bot_id, due_at, rationale, open_questions_json,
            proposed_by_kind, proposed_by_id, status, applied_kr_id, applied_version, edited_by_owner,
            adopted_snapshot_json, decided_by, decided_at, decision_note, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'adopt_legacy', ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'human', ?, 'approved', ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          proposalId,
          kr.projectId,
          kr.krId,
          kr.version,
          fields.value.title,
          fields.value.deliverable,
          fields.value.visibleOutcome,
          fields.value.acceptance,
          serializeDeliverableSpec(params.spec),
          streamId,
          ownerBotId,
          due.value,
          params.note.trim(),
          params.actorId,
          kr.krId,
          newVersion,
          JSON.stringify(snapshot),
          params.actorId,
          now,
          params.note.trim(),
          now,
          now,
        );
      this.db
        .prepare(
          `UPDATE sf_project_key_results
           SET stream_id = ?, title = ?, acceptance = ?, owner_bot_id = ?, version = ?, lifecycle = 'active',
               deliverable = ?, visible_outcome = ?, deliverable_spec_json = ?, due_at = ?,
               approved_by = ?, approved_at = ?, source_proposal_id = ?, updated_by = ?, updated_at = ?
           WHERE kr_id = ?`,
        )
        .run(
          streamId,
          fields.value.title,
          fields.value.acceptance,
          ownerBotId,
          newVersion,
          fields.value.deliverable,
          fields.value.visibleOutcome,
          serializeDeliverableSpec(params.spec),
          due.value,
          params.actorId,
          now,
          proposalId,
          params.actorId,
          now,
          kr.krId,
        );
      // F3: direct adoption bumps the KR version; pending proposals on the old base (never the
      // approved adopt_legacy row written above) are superseded in the same transaction.
      this.db
        .prepare(
          "UPDATE sf_kr_proposals SET status = 'superseded', updated_at = ? WHERE kr_id = ? AND status = 'proposed' AND proposal_id <> ?",
        )
        .run(now, kr.krId, proposalId);
      return { proposal: this.getKrProposal(proposalId)!, keyResult: this.getKeyResult(kr.krId)! };
    });
  }

  getKrDelivery(deliveryId: string): KrDeliveryView | null {
    const row = this.db.prepare("SELECT * FROM sf_kr_deliveries WHERE delivery_id = ?").get(deliveryId);
    return row ? mapDeliveryRow(row) : null;
  }

  listKrDeliveries(krId: string): readonly KrDeliveryView[] {
    const rows = this.db
      .prepare("SELECT * FROM sf_kr_deliveries WHERE kr_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(krId);
    return rows.map(mapDeliveryRow);
  }

  listKrDeliveriesByProject(projectId: string): readonly KrDeliveryView[] {
    const rows = this.db
      .prepare("SELECT * FROM sf_kr_deliveries WHERE project_id = ? ORDER BY created_at DESC, rowid DESC")
      .all(projectId);
    return rows.map(mapDeliveryRow);
  }

  submitKrDeliveryRow(params: KrDeliverySubmitStoreInput): { readonly delivery: KrDeliveryView; readonly keyResult: ProjectKeyResultView } {
    const kr = this.getKeyResult(params.krId);
    if (!kr || (params.projectId !== undefined && kr.projectId !== params.projectId)) {
      throw krErr("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
    }
    if (!krLifecycleAllowsSubmission(kr.lifecycle)) {
      throw krErr("KR_STATE_CONFLICT", `关键成果当前生命周期为 ${kr.lifecycle}，不接收新的交付证据`);
    }
    const now = nowIso();
    let supersedesId: string | null = null;
    if (params.supersedesDeliveryId) {
      const target = this.getKrDelivery(params.supersedesDeliveryId);
      if (!target || target.krId !== kr.krId) {
        throw krErr("DELIVERY_NOT_FOUND", `被替代的交付证据不存在或不属于该关键成果：${params.supersedesDeliveryId}`);
      }
      if (target.lifecycle !== "submitted" && target.lifecycle !== "accepted") {
        throw krErr("DELIVERY_NOT_PENDING", `被替代的交付证据当前状态为 ${target.lifecycle}，不可被替代`);
      }
      this.db
        .prepare("UPDATE sf_kr_deliveries SET lifecycle = 'superseded', updated_at = ? WHERE delivery_id = ?")
        .run(now, target.deliveryId);
      supersedesId = target.deliveryId;
    }
    const deliveryId = nextId("krDelivery");
    const v = params.verified;
    const validationJson = {
      code: "OK",
      kind: v.kind,
      verifiedAt: now,
      ...(v.kind === "path" ? { sha256: v.sha256, sizeBytes: v.sizeBytes, relPath: v.relPath } : { host: safeHostOf(v.targetUrl) }),
    };
    if (v.kind === "link") {
      this.db
        .prepare(
          `INSERT INTO sf_kr_deliveries
           (delivery_id, kr_id, project_id, kind, target_text, target_url, validation_status, validation_json,
            last_checked_at, lifecycle, supersedes_delivery_id, submitted_by_kind, submitted_by_id, note, created_at, updated_at)
           VALUES (?, ?, ?, 'link', ?, ?, 'valid', ?, ?, 'submitted', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          deliveryId,
          kr.krId,
          kr.projectId,
          params.targetText.trim(),
          v.targetUrl,
          JSON.stringify(validationJson),
          now,
          supersedesId,
          params.submittedByKind,
          params.submittedById,
          params.note.trim(),
          now,
          now,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO sf_kr_deliveries
           (delivery_id, kr_id, project_id, kind, target_text, root_id, rel_path, abs_path, sha256, size_bytes, mtime_ms,
            validation_status, validation_json, last_checked_at, lifecycle, supersedes_delivery_id,
            submitted_by_kind, submitted_by_id, note, created_at, updated_at)
           VALUES (?, ?, ?, 'path', ?, ?, ?, ?, ?, ?, ?, 'valid', ?, ?, 'submitted', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          deliveryId,
          kr.krId,
          kr.projectId,
          params.targetText.trim(),
          v.rootId,
          v.relPath,
          v.absPath,
          v.sha256,
          v.sizeBytes,
          v.mtimeMs,
          JSON.stringify(validationJson),
          now,
          supersedesId,
          params.submittedByKind,
          params.submittedById,
          params.note.trim(),
          now,
          now,
        );
    }
    this.db
      .prepare("UPDATE sf_project_key_results SET lifecycle = 'pending_acceptance', updated_at = ? WHERE kr_id = ?")
      .run(now, kr.krId);
    return { delivery: this.getKrDelivery(deliveryId)!, keyResult: this.getKeyResult(kr.krId)! };
  }

  acceptKrDeliveryRow(params: {
    readonly krId: string;
    readonly deliveryId: string;
    readonly actorId: string;
    readonly note: string;
  }): KrAcceptDeliveryStoreResult {
    const kr = this.getKeyResult(params.krId);
    if (!kr) throw krErr("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
    if (kr.lifecycle !== "pending_acceptance") {
      throw krErr("KR_STATE_CONFLICT", `关键成果当前生命周期为 ${kr.lifecycle}，不在待验收状态`);
    }
    const delivery = this.getKrDelivery(params.deliveryId);
    if (!delivery || delivery.krId !== kr.krId) {
      throw krErr("DELIVERY_NOT_FOUND", `未找到该关键成果下的交付证据：${params.deliveryId}`);
    }
    if (delivery.lifecycle !== "submitted") {
      throw krErr("DELIVERY_NOT_PENDING", `该交付证据当前状态为 ${delivery.lifecycle}，不可验收`);
    }
    if (delivery.validationStatus !== "valid") {
      throw krErr("DELIVERY_INVALID", "该交付证据校验未通过（invalid），请提交者重新交付");
    }
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE sf_kr_deliveries SET lifecycle = 'accepted', decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
         WHERE delivery_id = ?`,
      )
      .run(params.actorId, now, params.note.trim(), now, delivery.deliveryId);
    // Only one accepted delivery per kind: older accepted deliveries of the same kind are superseded.
    this.db
      .prepare(
        `UPDATE sf_kr_deliveries SET lifecycle = 'superseded', updated_at = ?
         WHERE kr_id = ? AND kind = ? AND lifecycle = 'accepted' AND delivery_id <> ?`,
      )
      .run(now, kr.krId, delivery.kind, delivery.deliveryId);
    const allDeliveries = this.listKrDeliveries(kr.krId);
    const evaluation = evaluateKrEvidenceAcceptance(kr.deliverableSpec, allDeliveries);
    if (evaluation.satisfied) {
      this.db
        .prepare(
          `UPDATE sf_project_key_results
           SET lifecycle = 'achieved', achieved_by = ?, achieved_at = ?, updated_at = ?
           WHERE kr_id = ? AND lifecycle = 'pending_acceptance'`,
        )
        .run(params.actorId, now, now, kr.krId);
      this.db
        .prepare(
          `UPDATE sf_kr_deliveries SET lifecycle = 'superseded', updated_at = ?
           WHERE kr_id = ? AND lifecycle = 'submitted'`,
        )
        .run(now, kr.krId);
    } else {
      this.db.prepare("UPDATE sf_project_key_results SET updated_at = ? WHERE kr_id = ?").run(now, kr.krId);
    }
    return {
      delivery: this.getKrDelivery(delivery.deliveryId)!,
      keyResult: this.getKeyResult(kr.krId)!,
      achieved: evaluation.satisfied,
      missingKinds: evaluation.missingKinds,
      acceptedCount: evaluation.acceptedCount,
    };
  }

  rejectKrDeliveryRow(params: {
    readonly krId: string;
    readonly deliveryId: string;
    readonly actorId: string;
    readonly note: string;
  }): { readonly delivery: KrDeliveryView; readonly keyResult: ProjectKeyResultView } {
    return inImmediateTx(this.db, () => {
      const kr = this.getKeyResult(params.krId);
      if (!kr) throw krErr("KR_NOT_FOUND", `未找到关键成果：${params.krId}`);
      if (kr.lifecycle !== "pending_acceptance") {
        throw krErr("KR_STATE_CONFLICT", `关键成果当前生命周期为 ${kr.lifecycle}，不在待验收状态`);
      }
      const delivery = this.getKrDelivery(params.deliveryId);
      if (!delivery || delivery.krId !== kr.krId) {
        throw krErr("DELIVERY_NOT_FOUND", `未找到该关键成果下的交付证据：${params.deliveryId}`);
      }
      if (delivery.lifecycle !== "submitted") {
        throw krErr("DELIVERY_NOT_PENDING", `该交付证据当前状态为 ${delivery.lifecycle}，不可退回`);
      }
      const now = nowIso();
      this.db
        .prepare(
          `UPDATE sf_kr_deliveries SET lifecycle = 'rejected', decided_by = ?, decided_at = ?, decision_note = ?, updated_at = ?
           WHERE delivery_id = ?`,
        )
        .run(params.actorId, now, params.note.trim(), now, delivery.deliveryId);
      // Rejecting one delivery must not strand the KR's other still-pending deliveries:
      // only when no sibling `submitted` delivery remains does the KR fall back to `rework`.
      // While a sibling remains, the KR stays `pending_acceptance` so it can still be accepted
      // (or rejected in turn).
      const remaining = this.db
        .prepare("SELECT count(*) AS n FROM sf_kr_deliveries WHERE kr_id = ? AND lifecycle = 'submitted'")
        .get(kr.krId);
      if (Number(remaining?.n ?? 0) === 0) {
        this.db
          .prepare("UPDATE sf_project_key_results SET lifecycle = 'rework', updated_at = ? WHERE kr_id = ?")
          .run(now, kr.krId);
      } else {
        this.db.prepare("UPDATE sf_project_key_results SET updated_at = ? WHERE kr_id = ?").run(now, kr.krId);
      }
      return { delivery: this.getKrDelivery(delivery.deliveryId)!, keyResult: this.getKeyResult(kr.krId)! };
    });
  }

  withdrawKrDeliveryRow(params: {
    readonly deliveryId: string;
    readonly actorId: string;
  }): { readonly delivery: KrDeliveryView; readonly keyResult: ProjectKeyResultView } {
    const delivery = this.getKrDelivery(params.deliveryId);
    if (!delivery) throw krErr("DELIVERY_NOT_FOUND", `未找到交付证据：${params.deliveryId}`);
    if (delivery.lifecycle !== "submitted") {
      throw krErr("DELIVERY_NOT_PENDING", `该交付证据当前状态为 ${delivery.lifecycle}，仅待审交付可撤回`);
    }
    const now = nowIso();
    this.db
      .prepare("UPDATE sf_kr_deliveries SET lifecycle = 'withdrawn', updated_at = ? WHERE delivery_id = ?")
      .run(now, delivery.deliveryId);
    const remaining = this.db
      .prepare("SELECT count(*) AS n FROM sf_kr_deliveries WHERE kr_id = ? AND lifecycle = 'submitted'")
      .get(delivery.krId);
    if (Number(remaining?.n ?? 0) === 0) {
      this.db
        .prepare(
          "UPDATE sf_project_key_results SET lifecycle = 'active', updated_at = ? WHERE kr_id = ? AND lifecycle = 'pending_acceptance'",
        )
        .run(now, delivery.krId);
    }
    return { delivery: this.getKrDelivery(delivery.deliveryId)!, keyResult: this.getKeyResult(delivery.krId)! };
  }

  updateKrDeliveryCheck(
    deliveryId: string,
    patch: { readonly validationStatus: KrValidationStatus; readonly validation: Record<string, unknown>; readonly checkedAt: string },
  ): KrDeliveryView | null {
    const res = this.db
      .prepare(
        "UPDATE sf_kr_deliveries SET validation_status = ?, validation_json = ?, last_checked_at = ?, updated_at = ? WHERE delivery_id = ?",
      )
      .run(patch.validationStatus, JSON.stringify(patch.validation), patch.checkedAt, patch.checkedAt, deliveryId);
    if (Number(res.changes) === 0) return null;
    return this.getKrDelivery(deliveryId);
  }

  retireKrRow(params: { readonly krId: string; readonly actorId: string }): ProjectKeyResultView | null {
    const kr = this.getKeyResult(params.krId);
    if (!kr) return null;
    if (kr.lifecycle === "retired") throw krErr("KR_STATE_CONFLICT", "关键成果已退役");
    const now = nowIso();
    this.db
      .prepare(
        "UPDATE sf_project_key_results SET lifecycle = 'retired', retired_by = ?, retired_at = ?, updated_at = ? WHERE kr_id = ?",
      )
      .run(params.actorId, now, now, kr.krId);
    return this.getKeyResult(kr.krId);
  }

  reopenKrRow(params: { readonly krId: string; readonly actorId: string }): ProjectKeyResultView | null {
    const kr = this.getKeyResult(params.krId);
    if (!kr) return null;
    if (!["achieved", "rework", "retired", "pending_acceptance"].includes(kr.lifecycle)) {
      throw krErr("KR_STATE_CONFLICT", `当前生命周期 ${kr.lifecycle} 无需重新开启`);
    }
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE sf_project_key_results
         SET lifecycle = 'active', achieved_by = NULL, achieved_at = NULL, retired_by = NULL, retired_at = NULL, updated_at = ?
         WHERE kr_id = ?`,
      )
      .run(now, kr.krId);
    this.db
      .prepare(
        "UPDATE sf_kr_deliveries SET lifecycle = 'superseded', updated_at = ? WHERE kr_id = ? AND lifecycle = 'accepted'",
      )
      .run(now, kr.krId);
    this.db
      .prepare(
        "UPDATE sf_kr_deliveries SET lifecycle = 'withdrawn', updated_at = ? WHERE kr_id = ? AND lifecycle = 'submitted'",
      )
      .run(now, kr.krId);
    return this.getKeyResult(kr.krId);
  }

  listNudgeCandidates(
    projectKeyOrId: string | null,
    options?: { readonly now?: string; readonly staleAfterHours?: number },
  ): readonly KrNudgeCandidateView[] {
    const nowMs = options?.now ? Date.parse(options.now) : Date.now();
    const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
    const staleAfterHours =
      typeof options?.staleAfterHours === "number" && Number.isFinite(options.staleAfterHours) && options.staleAfterHours >= 0
        ? options.staleAfterHours
        : DEFAULT_KR_STALE_AFTER_HOURS;

    let projectFilterId: string | null = null;
    if (projectKeyOrId) {
      const proj = this.resolveProject(projectKeyOrId);
      if (!proj) return [];
      projectFilterId = proj.projectId;
    }
    const projectRows = this.db.prepare("SELECT project_id, key, name FROM sf_projects").all();
    const projectKeys = new Map<string, string>();
    for (const p of projectRows) projectKeys.set(String(p.project_id), String(p.key));

    const krRows = projectFilterId
      ? this.db.prepare(`${KR_SELECT_SQL} WHERE kr.project_id = ?`).all(projectFilterId)
      : this.db.prepare(`${KR_SELECT_SQL}`).all();
    const krs = krRows.map(mapKeyResultRow);

    const out: KrNudgeCandidateView[] = [];
    for (const kr of krs) {
      const reason = deriveKrNudgeReason({
        lifecycle: kr.lifecycle,
        dueAt: kr.dueAt,
        createdAt: kr.createdAt,
        validDeliveryCount: kr.validDeliveryCount,
        nowMs: safeNow,
        staleAfterHours,
      });
      if (!reason) continue;

      const leader = kr.streamId
        ? this.db
            .prepare(
              `SELECT st.leader_bot_id AS bot_id, b.name AS bot_name
               FROM sf_streams st LEFT JOIN sf_bots b ON b.bot_id = st.leader_bot_id
               WHERE st.stream_id = ? AND st.project_id = ?`,
            )
            .get(kr.streamId, kr.projectId)
        : undefined;
      const pm = this.db
        .prepare(
          `SELECT m.bot_id AS bot_id, b.name AS bot_name
           FROM sf_project_memberships m LEFT JOIN sf_bots b ON b.bot_id = m.bot_id
           WHERE m.project_id = ? AND m.role = 'pm' AND m.status = 'active'
           ORDER BY m.updated_at DESC LIMIT 1`,
        )
        .get(kr.projectId);
      const leaderBotId = leader ? strOrNull(leader.bot_id) : null;
      const leaderBotName = leader ? strOrNull(leader.bot_name) : null;
      const pmBotId = pm ? strOrNull(pm.bot_id) : null;
      const pmBotName = pm ? strOrNull(pm.bot_name) : null;
      const ownerIsActiveMember = kr.ownerBotId
        ? Boolean(
            this.db
              .prepare("SELECT 1 AS x FROM sf_project_memberships WHERE project_id = ? AND bot_id = ? AND status = 'active' LIMIT 1")
              .get(kr.projectId, kr.ownerBotId),
          )
        : false;

      let suggestedTargetKind: "owner" | "bot" = "owner";
      let suggestedBotId: string | null = null;
      if (reason !== "acceptance_waiting") {
        if (kr.ownerBotId && ownerIsActiveMember) {
          suggestedTargetKind = "bot";
          suggestedBotId = kr.ownerBotId;
        } else if (leaderBotId) {
          suggestedTargetKind = "bot";
          suggestedBotId = leaderBotId;
        } else if (pmBotId) {
          suggestedTargetKind = "bot";
          suggestedBotId = pmBotId;
        }
      }

      out.push({
        krId: kr.krId,
        projectId: kr.projectId,
        projectKey: projectKeys.get(kr.projectId) ?? "",
        streamId: kr.streamId,
        streamName: kr.streamName,
        title: kr.title,
        lifecycle: kr.lifecycle,
        ownerBotId: kr.ownerBotId,
        ownerBotName: kr.ownerBotName,
        ownerIsActiveMember,
        streamLeaderBotId: leaderBotId,
        streamLeaderBotName: leaderBotName,
        pmBotId,
        pmBotName,
        dueAt: kr.dueAt,
        latestDeliveryAt: kr.latestDeliveryAt,
        validDeliveryCount: kr.validDeliveryCount,
        pendingAcceptanceCount: kr.pendingDeliveryCount,
        openProposalCount: kr.openProposalCount,
        nudgeReason: reason,
        suggestedTargetKind,
        suggestedBotId,
      });
    }
    return out;
  }
}

function safeHostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}
