/**
 * SAMPLE-1 artifact-review sample service.
 *
 * Pure synchronous SQLite operations (all writes inside `inImmediateTx`, no await inside).
 * Every method returns contract DTOs from `src/domain/artifacts/sample1-contract.ts`.
 * Throws `ArtifactApiError` for expected 4xx cases; the HTTP router maps them to envelopes.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { inImmediateTx } from "../../storage/sqlite-engine.ts";
import { buildCompareSummary, nextVersionLabel } from "../../domain/artifacts/compare.ts";
import { seedMediaContentType, isValidSeedMediaName } from "../../domain/artifacts/media-whitelist.ts";
import type {
  AddAnnotationInput,
  Annotation,
  AnnotationKind,
  AssetDirEntry,
  CompareSummary,
  CompareSummaryItem,
  DeliveryDetail,
  DeliveryReceipt,
  EditAssetResult,
  KrCard,
  KrDecisionChoice,
  KrKind,
  KrStatus,
  KrVersion,
  OwnerVerdict,
  ProjectOverview,
  RegionRect,
  SaveToLibraryResult,
  SessionRef,
  SheetView,
  WorkStream,
  ZipTreeEntry,
} from "../../domain/artifacts/sample1-contract.ts";

type Row = Record<string, unknown>;

export class ArtifactApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ArtifactApiError";
    this.status = status;
    this.code = code;
  }
}

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseJsonObject<T>(value: unknown): T | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

function isRegionRect(value: unknown): value is RegionRect {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.x === "number" && Number.isFinite(v.x) &&
    typeof v.y === "number" && Number.isFinite(v.y) &&
    typeof v.w === "number" && Number.isFinite(v.w) && v.w > 0 &&
    typeof v.h === "number" && Number.isFinite(v.h) && v.h > 0
  );
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export interface ArtifactSampleServiceOptions {
  readonly now?: () => string;
  readonly mediaDir?: string;
}

export class ArtifactSampleService {
  private readonly db: SqlDatabase;
  private readonly nowFn: () => string;
  readonly mediaDir: string | undefined;

  constructor(db: SqlDatabase, options: ArtifactSampleServiceOptions = {}) {
    this.db = db;
    this.nowFn = options.now ?? (() => new Date().toISOString());
    this.mediaDir = options.mediaDir;
  }

  private now(): string {
    return this.nowFn();
  }

  // ------------------------------------------------------------------ row → DTO

  private toVersion(row: Row): KrVersion {
    return {
      versionId: str(row.version_id),
      label: str(row.label),
      snapshotUrl: str(row.snapshot_url),
      ...(row.poster_url !== null && row.poster_url !== undefined && str(row.poster_url).length > 0
        ? { posterUrl: str(row.poster_url) }
        : {}),
      createdAt: str(row.created_at),
      changeNote: str(row.change_note),
      ...(numOrNull(row.author_claim_resolved) !== null
        ? { authorClaimResolved: Number(row.author_claim_resolved) }
        : {}),
      ...(numOrNull(row.author_claim_total) !== null
        ? { authorClaimTotal: Number(row.author_claim_total) }
        : {}),
    };
  }

  private toAnnotation(row: Row): Annotation {
    let region: RegionRect | undefined;
    const parsedRegion = parseJsonObject<RegionRect>(row.region_json);
    if (parsedRegion && isRegionRect(parsedRegion)) region = parsedRegion;
    const mentions = parseJsonObject<unknown>(row.mentions_json);
    const mentionList = Array.isArray(mentions) ? mentions.filter((m): m is string => typeof m === "string") : [];
    return {
      annotationId: str(row.annotation_id),
      krId: str(row.kr_id),
      versionId: str(row.version_id),
      kind: str(row.kind) as AnnotationKind,
      ...(numOrNull(row.start_sec) !== null ? { startSec: Number(row.start_sec) } : {}),
      ...(numOrNull(row.end_sec) !== null ? { endSec: Number(row.end_sec) } : {}),
      ...(region ? { region } : {}),
      ...(row.sheet !== null && row.sheet !== undefined && str(row.sheet).length > 0 ? { sheet: str(row.sheet) } : {}),
      ...(row.cell !== null && row.cell !== undefined && str(row.cell).length > 0 ? { cell: str(row.cell) } : {}),
      author: str(row.author),
      body: str(row.body),
      mentions: mentionList,
      createdAt: str(row.created_at),
      verifiedByOwner: Number(row.verified_by_owner) === 1,
      ...(row.owner_verdict === "confirmed" || row.owner_verdict === "rejected"
        ? { ownerVerdict: row.owner_verdict as OwnerVerdict }
        : {}),
      ...(row.verdict_note !== null && row.verdict_note !== undefined ? { verdictNote: str(row.verdict_note) } : {}),
    };
  }

  private toAsset(row: Row): AssetDirEntry {
    const edited = Number(row.edited_by_user) === 1;
    return {
      entryId: str(row.entry_id),
      fileName: str(row.file_name),
      relativeDir: str(row.relative_dir),
      workspaceLabel: str(row.workspace_label),
      sizeText: str(row.size_text),
      editedByUser: edited,
      ...(row.content_text !== null && row.content_text !== undefined ? { contentText: str(row.content_text) } : {}),
      ...(row.kr_id !== null && row.kr_id !== undefined && str(row.kr_id).length > 0 ? { krId: str(row.kr_id) } : {}),
      ...(row.content_sha256 !== null && row.content_sha256 !== undefined ? { contentSha256: str(row.content_sha256) } : {}),
      ...(edited ? { sourceLabel: "由你手动编辑" } : {}),
    };
  }

  private countAnnotations(krId: string, versionId?: string): { total: number; verified: number } {
    const row = versionId
      ? (this.db
          .prepare(
            "SELECT COUNT(*) AS c, COALESCE(SUM(verified_by_owner), 0) AS v FROM sf_art_v3_annotations WHERE kr_id = ? AND version_id = ?",
          )
          .get(krId, versionId) as Row | undefined)
      : (this.db
          .prepare("SELECT COUNT(*) AS c, COALESCE(SUM(verified_by_owner), 0) AS v FROM sf_art_v3_annotations WHERE kr_id = ?")
          .get(krId) as Row | undefined);
    return { total: Number(row?.c ?? 0), verified: Number(row?.v ?? 0) };
  }

  private toKrCard(row: Row): KrCard {
    const krId = str(row.kr_id);
    const versions = this.listVersionRows(krId).map((v) => this.toVersion(v));
    const currentVersionId = str(row.current_version_id);
    const currentCounts = this.countAnnotations(krId, currentVersionId);
    const allCounts = this.countAnnotations(krId);
    const removedAt = row.removed_at;
    const removed = removedAt !== null && removedAt !== undefined && str(removedAt).length > 0;
    return {
      krId,
      title: str(row.title),
      kind: str(row.kind) as KrKind,
      status: (removed ? "removed" : str(row.status)) as KrStatus,
      streamId: str(row.stream_id),
      streamName: this.streamName(str(row.stream_id)),
      ownerAgentName: str(row.owner_agent_name),
      versions,
      currentVersionId,
      ...(row.thumbnail_url !== null && row.thumbnail_url !== undefined && str(row.thumbnail_url).length > 0
        ? { thumbnailUrl: str(row.thumbnail_url) }
        : {}),
      summaryText: str(row.summary_text),
      ...(row.reject_reason !== null && row.reject_reason !== undefined && str(row.reject_reason).length > 0
        ? { rejectReason: str(row.reject_reason) }
        : {}),
      ...(row.accepted_at !== null && row.accepted_at !== undefined && str(row.accepted_at).length > 0
        ? {
            acceptedMeta: {
              actor: str(row.accepted_actor) || "owner",
              at: str(row.accepted_at),
              comment: str(row.accepted_comment),
            },
          }
        : {}),
      annotationCount: currentCounts.total,
      verifiedCount: currentCounts.verified,
      totalCommentCount: allCounts.total,
    };
  }

  private streamName(streamId: string): string {
    const row = this.db.prepare("SELECT name FROM sf_art_v3_streams WHERE stream_id = ?").get(streamId) as Row | undefined;
    return row ? str(row.name) : "";
  }

  private listVersionRows(krId: string): Row[] {
    return this.db
      .prepare("SELECT * FROM sf_art_v3_versions WHERE kr_id = ? ORDER BY sort_order ASC, rowid ASC")
      .all(krId) as Row[];
  }

  private listAnnotationRows(krId: string, versionId: string): Row[] {
    return this.db
      .prepare(
        "SELECT * FROM sf_art_v3_annotations WHERE kr_id = ? AND version_id = ? ORDER BY sort_order ASC, created_at ASC, annotation_id ASC",
      )
      .all(krId, versionId) as Row[];
  }

  private requireKr(krId: string): Row {
    const row = this.db.prepare("SELECT * FROM sf_art_v3_krs WHERE kr_id = ?").get(krId) as Row | undefined;
    if (!row) throw new ArtifactApiError(404, "KR_NOT_FOUND", "没有找到这个关键成果");
    return row;
  }

  private requireVisibleKr(krId: string): Row {
    const row = this.requireKr(krId);
    if (row.removed_at !== null && row.removed_at !== undefined && str(row.removed_at).length > 0) {
      throw new ArtifactApiError(404, "KR_REMOVED", "该关键成果已移除，可在最近移除里恢复");
    }
    return row;
  }

  private requireVersion(krId: string, versionId: string): Row {
    const row = this.db
      .prepare("SELECT * FROM sf_art_v3_versions WHERE version_id = ? AND kr_id = ?")
      .get(versionId, krId) as Row | undefined;
    if (!row) throw new ArtifactApiError(404, "KR_VERSION_NOT_FOUND", "没有找到这个版本");
    return row;
  }

  // ------------------------------------------------------------------ 1. overview

  getOverview(projectKey: string): ProjectOverview {
    const project = this.db.prepare("SELECT * FROM sf_art_v3_projects WHERE project_key = ?").get(projectKey) as Row | undefined;
    if (!project) throw new ArtifactApiError(404, "PROJECT_NOT_FOUND", "没有找到这个项目");
    const streamRows = this.db
      .prepare("SELECT * FROM sf_art_v3_streams WHERE project_key = ? ORDER BY sort_order ASC")
      .all(projectKey) as Row[];
    const streams: WorkStream[] = streamRows.map((s) => {
      const sid = str(s.stream_id);
      const sessionRows = this.db
        .prepare("SELECT * FROM sf_art_v3_sessions WHERE stream_id = ? ORDER BY sort_order ASC, session_uid ASC")
        .all(sid) as Row[];
      const sessions: SessionRef[] = sessionRows.map((x) => ({
        sessionUid: str(x.session_uid),
        title: str(x.title),
        roleLabel: str(x.role_label),
        deviceAgentLabel: str(x.device_agent_label),
        lastActiveText: str(x.last_active_text),
        doingText: str(x.doing_text),
        streamId: str(x.stream_id),
      }));
      return {
        streamId: sid,
        name: str(s.name),
        leadName: str(s.lead_name),
        progressText: str(s.progress_text),
        sessionCount: sessions.length,
        sessions,
      };
    });
    const allKrRows = this.db
      .prepare("SELECT * FROM sf_art_v3_krs WHERE project_key = ? ORDER BY sort_order ASC, kr_id ASC")
      .all(projectKey) as Row[];
    const activeRows = allKrRows.filter((r) => r.removed_at === null || r.removed_at === undefined || str(r.removed_at).length === 0);
    const removedCount = allKrRows.length - activeRows.length;
    const shelfItems = activeRows.map((r) => this.toKrCard(r));
    const pendingItems = shelfItems.filter((k) => k.status === "pending_acceptance");
    const metaRow = this.db.prepare("SELECT value FROM sf_art_v3_meta WHERE key = 'media_mode'").get() as Row | undefined;
    const mediaMode = metaRow ? str(metaRow.value) : "";
    return {
      projectKey,
      title: str(project.title),
      goalText: str(project.goal_text),
      progressText: str(project.progress_text),
      progressHint: str(project.progress_hint),
      pendingCount: pendingItems.length,
      streams,
      pendingItems,
      removedCount,
      shelfItems,
      ...(mediaMode.length > 0 ? { mediaMode } : {}),
      ...(mediaMode === "placeholder" ? { mediaNote: "合成样本占位媒体（环境无 ffmpeg）" } : {}),
    };
  }

  // ------------------------------------------------------------------ 2. assign stream

  assignStream(sessionUid: string, targetStreamId: string): { sessionUid: string; streamId: string; titleUnchanged: true; roleUnchanged: true } {
    return inImmediateTx(this.db, () => {
      const session = this.db.prepare("SELECT * FROM sf_art_v3_sessions WHERE session_uid = ?").get(sessionUid) as Row | undefined;
      if (!session) throw new ArtifactApiError(404, "SESSION_NOT_FOUND", "没有找到这个会话");
      const target = this.db.prepare("SELECT * FROM sf_art_v3_streams WHERE stream_id = ?").get(targetStreamId) as Row | undefined;
      if (!target) throw new ArtifactApiError(404, "STREAM_NOT_FOUND", "没有找到这个工作线");
      const before = { title: str(session.title), role: str(session.role_label) };
      this.db.prepare("UPDATE sf_art_v3_sessions SET stream_id = ? WHERE session_uid = ?").run(targetStreamId, sessionUid);
      const after = this.db.prepare("SELECT * FROM sf_art_v3_sessions WHERE session_uid = ?").get(sessionUid) as Row;
      if (str(after.title) !== before.title || str(after.role_label) !== before.role) {
        throw new Error("assign-stream invariant violated: session title or role changed");
      }
      return {
        sessionUid,
        streamId: targetStreamId,
        titleUnchanged: true as const,
        roleUnchanged: true as const,
      };
    });
  }

  // ------------------------------------------------------------------ 3/4. detail + annotations

  getKrDetail(krId: string, versionId?: string): DeliveryDetail {
    const krRow = this.requireVisibleKr(krId);
    const allVersions = this.listVersionRows(krId);
    const requested = versionId && versionId.length > 0 ? versionId : str(krRow.current_version_id);
    const versionRow = allVersions.find((v) => str(v.version_id) === requested);
    if (!versionRow) throw new ArtifactApiError(404, "KR_VERSION_NOT_FOUND", "没有找到这个版本");
    const annotations = this.listAnnotationRows(krId, requested).map((r) => this.toAnnotation(r));
    const detail: DeliveryDetail = {
      kr: this.toKrCard(krRow),
      activeVersion: this.toVersion(versionRow),
      annotations,
      compareSummary: this.buildCompareForVersion(krId, requested),
    };
    const sheets = parseJsonObject<SheetView[]>(versionRow.sheets_json);
    const zipTree = parseJsonObject<ZipTreeEntry[]>(versionRow.zip_tree_json);
    const extra = parseJsonObject<Record<string, unknown>>(versionRow.extra_json);
    return {
      ...detail,
      ...(sheets ? { sheets } : {}),
      ...(versionRow.markdown_text !== null && versionRow.markdown_text !== undefined
        ? { markdownText: str(versionRow.markdown_text) }
        : {}),
      ...(zipTree ? { zipTree } : {}),
      ...(extra && Array.isArray(extra.imageUrls)
        ? { imageUrls: extra.imageUrls.filter((u): u is string => typeof u === "string") }
        : {}),
      ...(extra && typeof extra.pdfUrl === "string" ? { pdfUrl: extra.pdfUrl } : {}),
    };
  }

  getKrAnnotations(krId: string, versionId?: string): { items: Annotation[] } {
    const krRow = this.requireVisibleKr(krId);
    const requested = versionId && versionId.length > 0 ? versionId : str(krRow.current_version_id);
    this.requireVersion(krId, requested);
    return { items: this.listAnnotationRows(krId, requested).map((r) => this.toAnnotation(r)) };
  }

  private buildCompareForVersion(krId: string, toVersionId: string): CompareSummary | null {
    const cmp = this.db
      .prepare("SELECT * FROM sf_art_v3_compares WHERE kr_id = ? AND to_version_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(krId, toVersionId) as Row | undefined;
    if (!cmp) return null;
    const fromVersion = this.db
      .prepare("SELECT * FROM sf_art_v3_versions WHERE version_id = ?")
      .get(str(cmp.from_version_id)) as Row | undefined;
    const toVersion = this.db
      .prepare("SELECT * FROM sf_art_v3_versions WHERE version_id = ?")
      .get(str(cmp.to_version_id)) as Row | undefined;
    const rows = this.db
      .prepare(
        "SELECT * FROM sf_art_v3_annotations WHERE kr_id = ? AND version_id = ? AND author_claim IS NOT NULL ORDER BY sort_order ASC, created_at ASC, annotation_id ASC",
      )
      .all(krId, str(cmp.from_version_id)) as Row[];
    const items: CompareSummaryItem[] = rows.map((r) => ({
      annotationId: str(r.annotation_id),
      body: str(r.body),
      authorClaim: str(r.author_claim) === "declared_done" ? "declared_done" : "open",
      verifiedByOwner: Number(r.verified_by_owner) === 1,
      ...(r.owner_verdict === "confirmed" || r.owner_verdict === "rejected"
        ? { ownerVerdict: r.owner_verdict as OwnerVerdict }
        : {}),
    }));
    return buildCompareSummary(str(fromVersion?.label ?? ""), str(toVersion?.label ?? ""), items);
  }

  // ------------------------------------------------------------------ 5. add annotation

  addAnnotation(input: AddAnnotationInput): { annotation: Annotation; annotationCount: number } {
    return inImmediateTx(this.db, () => {
      this.requireVisibleKr(input.krId);
      this.requireVersion(input.krId, input.versionId);
      const kind = input.kind;
      if (kind !== "time" && kind !== "range" && kind !== "point" && kind !== "text") {
        throw new ArtifactApiError(400, "ANNOTATION_KIND_INVALID", "批注类型不支持");
      }
      const body = typeof input.body === "string" ? input.body.trim() : "";
      if (body.length === 0) throw new ArtifactApiError(400, "ANNOTATION_BODY_REQUIRED", "批注内容不能为空");
      if (kind === "time" && !(typeof input.startSec === "number" && Number.isFinite(input.startSec))) {
        throw new ArtifactApiError(400, "ANNOTATION_TIME_INVALID", "时间点批注需要有效的秒数");
      }
      if (input.region !== undefined && !isRegionRect(input.region)) {
        throw new ArtifactApiError(400, "ANNOTATION_REGION_INVALID", "区域批注需要有效的框选范围");
      }
      if (kind === "range" && input.region === undefined && input.startSec === undefined) {
        throw new ArtifactApiError(400, "ANNOTATION_REGION_INVALID", "区域批注需要有效的框选范围");
      }
      const mentions = Array.isArray(input.mentions)
        ? input.mentions.filter((m): m is string => typeof m === "string")
        : [];
      const annotationId = newId("ann");
      const maxRow = this.db
        .prepare("SELECT COALESCE(MAX(sort_order), 0) AS m FROM sf_art_v3_annotations WHERE kr_id = ? AND version_id = ?")
        .get(input.krId, input.versionId) as Row | undefined;
      const sortOrder = Number(maxRow?.m ?? 0) + 1;
      this.db
        .prepare(
          `INSERT INTO sf_art_v3_annotations
            (annotation_id, kr_id, version_id, kind, start_sec, end_sec, region_json, sheet, cell, author, body, mentions_json,
             created_at, verified_by_owner, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'owner', ?, ?, ?, 0, ?)`,
        )
        .run(
          annotationId,
          input.krId,
          input.versionId,
          kind,
          input.startSec ?? null,
          input.endSec ?? null,
          input.region !== undefined ? JSON.stringify(input.region) : null,
          input.sheet ?? null,
          input.cell ?? null,
          body,
          JSON.stringify(mentions),
          this.now(),
          sortOrder,
        );
      this.db.prepare("UPDATE sf_art_v3_krs SET updated_at = ? WHERE kr_id = ?").run(this.now(), input.krId);
      const row = this.db.prepare("SELECT * FROM sf_art_v3_annotations WHERE annotation_id = ?").get(annotationId) as Row;
      const count = this.countAnnotations(input.krId, input.versionId).total;
      return { annotation: this.toAnnotation(row), annotationCount: count };
    });
  }

  // ------------------------------------------------------------------ 6. simulate V4 compare

  simulateVersion(krId: string, versionLabel?: string): { version: KrVersion; compare: CompareSummary } {
    return inImmediateTx(this.db, () => {
      const krRow = this.requireVisibleKr(krId);
      const existingCmp = this.db
        .prepare("SELECT * FROM sf_art_v3_compares WHERE kr_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
        .get(krId) as Row | undefined;
      if (existingCmp) {
        const vRow = this.db
          .prepare("SELECT * FROM sf_art_v3_versions WHERE version_id = ?")
          .get(str(existingCmp.to_version_id)) as Row | undefined;
        if (vRow) {
          return { version: this.toVersion(vRow), compare: this.buildCompareForVersion(krId, str(vRow.version_id))! };
        }
      }
      const versions = this.listVersionRows(krId);
      const fromVersionId = str(krRow.current_version_id);
      const fromVersion = versions.find((v) => str(v.version_id) === fromVersionId);
      if (!fromVersion) throw new ArtifactApiError(404, "KR_VERSION_NOT_FOUND", "没有找到这个版本");
      const label = versionLabel && versionLabel.trim().length > 0
        ? versionLabel.trim()
        : nextVersionLabel(versions.map((v) => str(v.label)));
      const newVersionId = makeNextVersionId(this.db, fromVersionId, label);
      const unresolved = this.db
        .prepare("SELECT * FROM sf_art_v3_annotations WHERE kr_id = ? AND version_id = ? AND verified_by_owner = 0 ORDER BY sort_order ASC, created_at ASC, annotation_id ASC")
        .all(krId, fromVersionId) as Row[];
      let declaredDone = 0;
      for (const a of unresolved) {
        const claim = str(a.body).includes("BGM") ? "open" : "declared_done";
        if (claim === "declared_done") declaredDone += 1;
        this.db.prepare("UPDATE sf_art_v3_annotations SET author_claim = ? WHERE annotation_id = ?").run(claim, str(a.annotation_id));
      }
      const maxSort = Math.max(0, ...versions.map((v) => Number(v.sort_order ?? 0)));
      const changedSnapshot = swapVersionToken(str(fromVersion.snapshot_url), label);
      this.db
        .prepare(
          `INSERT INTO sf_art_v3_versions
            (version_id, kr_id, label, snapshot_url, poster_url, created_at, change_note, author_claim_resolved, author_claim_total, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          newVersionId,
          krId,
          label,
          changedSnapshot,
          fromVersion.poster_url ?? null,
          this.now(),
          "作者声明：已按上一轮意见改开场与牌匾，BGM 那条还没处理",
          declaredDone,
          unresolved.length,
          maxSort + 1,
        );
      const compareId = newId("cmp");
      this.db
        .prepare("INSERT INTO sf_art_v3_compares (compare_id, kr_id, from_version_id, to_version_id, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(compareId, krId, fromVersionId, newVersionId, this.now());
      this.db.prepare("UPDATE sf_art_v3_krs SET current_version_id = ?, updated_at = ? WHERE kr_id = ?").run(newVersionId, this.now(), krId);
      const newVersionRow = this.db.prepare("SELECT * FROM sf_art_v3_versions WHERE version_id = ?").get(newVersionId) as Row;
      return { version: this.toVersion(newVersionRow), compare: this.buildCompareForVersion(krId, newVersionId)! };
    });
  }

  // ------------------------------------------------------------------ 7. verdict

  setVerdict(annotationId: string, verdict: OwnerVerdict, note?: string): { annotation: Annotation } {
    return inImmediateTx(this.db, () => {
      if (verdict !== "confirmed" && verdict !== "rejected") {
        throw new ArtifactApiError(400, "VERDICT_INVALID", "批注裁决只能是 confirmed 或 rejected");
      }
      const row = this.db.prepare("SELECT * FROM sf_art_v3_annotations WHERE annotation_id = ?").get(annotationId) as Row | undefined;
      if (!row) throw new ArtifactApiError(404, "ANNOTATION_NOT_FOUND", "没有找到这条批注");
      this.db
        .prepare("UPDATE sf_art_v3_annotations SET verified_by_owner = ?, owner_verdict = ?, verdict_note = ? WHERE annotation_id = ?")
        .run(verdict === "confirmed" ? 1 : 0, verdict, note ?? null, annotationId);
      const fresh = this.db.prepare("SELECT * FROM sf_art_v3_annotations WHERE annotation_id = ?").get(annotationId) as Row;
      return { annotation: this.toAnnotation(fresh) };
    });
  }

  // ------------------------------------------------------------------ 8. kr decision

  decide(krId: string, decision: KrDecisionChoice, reason?: string): { kr: KrCard; deliveryReceipt?: DeliveryReceipt; newVersion?: KrVersion } {
    return inImmediateTx(this.db, () => {
      const row = this.requireVisibleKr(krId);
      if (decision === "accept") {
        const at = this.now();
        this.db
          .prepare(
            "UPDATE sf_art_v3_krs SET status = 'accepted', accepted_actor = 'owner', accepted_at = ?, accepted_comment = ?, reject_reason = NULL, updated_at = ? WHERE kr_id = ?",
          )
          .run(at, (reason ?? "").trim(), at, krId);
      } else if (decision === "reject") {
        const trimmed = typeof reason === "string" ? reason.trim() : "";
        if (trimmed.length === 0) throw new ArtifactApiError(400, "DECISION_REASON_REQUIRED", "退回必须写一句具体理由");
        const at = this.now();
        this.db
          .prepare(
            "UPDATE sf_art_v3_krs SET status = 'rejected', reject_reason = ?, accepted_actor = NULL, accepted_at = NULL, accepted_comment = NULL, updated_at = ? WHERE kr_id = ?",
          )
          .run(trimmed, at, krId);
        const message = "已通过统一投递队列通知负责伙伴";
        const receiptId = newId("rcpt");
        this.db
          .prepare(
            "INSERT INTO sf_art_v3_delivery_receipts (receipt_id, kr_id, project_key, decision, delivery_state, message, reason, created_at) VALUES (?, ?, ?, 'reject', 'host_queued', ?, ?, ?)",
          )
          .run(receiptId, krId, str(row.project_key), message, trimmed, at);
        const fresh = this.db.prepare("SELECT * FROM sf_art_v3_krs WHERE kr_id = ?").get(krId) as Row;
        return {
          kr: this.toKrCard(fresh),
          deliveryReceipt: { queued: true, deliveryState: "host_queued", message },
        };
      } else if (decision === "iterate") {
        const versions = this.listVersionRows(krId);
        const label = nextVersionLabel(versions.map((v) => str(v.label)));
        const from = versions.find((v) => str(v.version_id) === str(row.current_version_id));
        const newVersionId = makeNextVersionId(this.db, str(row.current_version_id), label);
        const maxSort = Math.max(0, ...versions.map((v) => Number(v.sort_order ?? 0)));
        this.db
          .prepare(
            "INSERT INTO sf_art_v3_versions (version_id, kr_id, label, snapshot_url, poster_url, created_at, change_note, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            newVersionId,
            krId,
            label,
            from ? str(from.snapshot_url) : "",
            from?.poster_url ?? null,
            this.now(),
            "按你的意见发起新一轮迭代",
            maxSort + 1,
          );
        this.db
          .prepare(
            "UPDATE sf_art_v3_krs SET status = 'pending_acceptance', current_version_id = ?, reject_reason = NULL, accepted_actor = NULL, accepted_at = NULL, accepted_comment = NULL, updated_at = ? WHERE kr_id = ?",
          )
          .run(newVersionId, this.now(), krId);
        const newRow = this.db.prepare("SELECT * FROM sf_art_v3_versions WHERE version_id = ?").get(newVersionId) as Row;
        const fresh = this.db.prepare("SELECT * FROM sf_art_v3_krs WHERE kr_id = ?").get(krId) as Row;
        return { kr: this.toKrCard(fresh), newVersion: this.toVersion(newRow) };
      } else {
        throw new ArtifactApiError(400, "DECISION_INVALID", "验收动作只能是 accept、reject 或 iterate");
      }
      const fresh = this.db.prepare("SELECT * FROM sf_art_v3_krs WHERE kr_id = ?").get(krId) as Row;
      return { kr: this.toKrCard(fresh) };
    });
  }

  // ------------------------------------------------------------------ 9. asset directory / edit

  listAssetDirectory(projectKey: string): { items: AssetDirEntry[] } {
    const rows = this.db
      .prepare("SELECT * FROM sf_art_v3_assets WHERE project_key = ? ORDER BY sort_order ASC, entry_id ASC")
      .all(projectKey) as Row[];
    return { items: rows.map((r) => this.toAsset(r)) };
  }

  editAsset(entryId: string, content: unknown): EditAssetResult {
    return inImmediateTx(this.db, () => {
      if (typeof content !== "string") throw new ArtifactApiError(400, "ASSET_CONTENT_INVALID", "编辑内容必须是文本");
      const row = this.db.prepare("SELECT * FROM sf_art_v3_assets WHERE entry_id = ?").get(entryId) as Row | undefined;
      if (!row) throw new ArtifactApiError(404, "ASSET_ENTRY_NOT_FOUND", "没有找到这个成果文件");
      const previous = str(row.content_sha256);
      const newHash = createHash("sha256").update(content, "utf8").digest("hex");
      const at = this.now();
      this.db
        .prepare("UPDATE sf_art_v3_assets SET content_text = ?, content_sha256 = ?, edited_by_user = 1, updated_at = ? WHERE entry_id = ?")
        .run(content, newHash, at, entryId);
      this.db
        .prepare(
          "INSERT INTO sf_art_v3_edits (edit_id, entry_id, kr_id, previous_sha256, new_sha256, content, actor, source_label, created_at) VALUES (?, ?, ?, ?, ?, ?, 'owner', '由你手动编辑', ?)",
        )
        .run(newId("edit"), entryId, row.kr_id ?? null, previous, newHash, content, at);
      const fresh = this.db.prepare("SELECT * FROM sf_art_v3_assets WHERE entry_id = ?").get(entryId) as Row;
      return { entry: this.toAsset(fresh), newContentHash: newHash, editedByUser: true, sourceLabel: "由你手动编辑" };
    });
  }

  // ------------------------------------------------------------------ 10. save to library

  saveToLibrary(krId: string, folder: string, tags: string[]): SaveToLibraryResult {
    return inImmediateTx(this.db, () => {
      this.requireVisibleKr(krId);
      const draftId = newId("libdraft");
      const message = "已收进书房草稿（pending 待你确认）";
      const openLibraryUrl = `/superfish/ui/library?draft=${draftId}`;
      this.db
        .prepare(
          "INSERT INTO sf_art_v3_library_drafts (draft_id, kr_id, folder, tags_json, status, message, open_library_url, created_at) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)",
        )
        .run(draftId, krId, folder, JSON.stringify(tags), message, openLibraryUrl, this.now());
      return { saved: true, draftId, message, openLibraryUrl, draftStatus: "pending" };
    });
  }

  // ------------------------------------------------------------------ 11. remove / restore

  removeKr(krId: string): { removed: true; krId: string } {
    return inImmediateTx(this.db, () => {
      const row = this.requireKr(krId);
      const at = this.now();
      this.db.prepare("UPDATE sf_art_v3_krs SET removed_at = ?, updated_at = ? WHERE kr_id = ?").run(at, at, krId);
      this.db
        .prepare("INSERT INTO sf_art_v3_removed (kr_id, project_key, removed_at, actor) VALUES (?, ?, ?, 'owner')")
        .run(krId, str(row.project_key), at);
      return { removed: true as const, krId };
    });
  }

  listRecentlyRemoved(projectKey: string): { items: KrCard[] } {
    const rows = this.db
      .prepare("SELECT * FROM sf_art_v3_krs WHERE project_key = ? AND removed_at IS NOT NULL ORDER BY removed_at DESC, sort_order ASC")
      .all(projectKey) as Row[];
    return { items: rows.map((r) => this.toKrCard(r)) };
  }

  restoreKr(krId: string): { restored: true; kr: KrCard } {
    return inImmediateTx(this.db, () => {
      this.requireKr(krId);
      const at = this.now();
      this.db.prepare("UPDATE sf_art_v3_krs SET removed_at = NULL, updated_at = ? WHERE kr_id = ?").run(at, krId);
      this.db
        .prepare("UPDATE sf_art_v3_removed SET restored_at = ? WHERE removal_id = (SELECT MAX(removal_id) FROM sf_art_v3_removed WHERE kr_id = ? AND restored_at IS NULL)")
        .run(at, krId);
      const fresh = this.db.prepare("SELECT * FROM sf_art_v3_krs WHERE kr_id = ?").get(krId) as Row;
      return { restored: true as const, kr: this.toKrCard(fresh) };
    });
  }

  // ------------------------------------------------------------------ 12. seed media

  resolveSeedMedia(name: string): { filePath: string; contentType: string; size: number } {
    if (!isValidSeedMediaName(name)) {
      throw new ArtifactApiError(400, "SEED_MEDIA_NAME_INVALID", "媒体文件名不合法");
    }
    const mediaDir = this.mediaDir;
    if (!mediaDir) throw new ArtifactApiError(404, "SEED_MEDIA_NOT_FOUND", "没有这个种子媒体文件");
    const base = resolve(mediaDir);
    const target = resolve(join(base, name));
    if (!(target === base || target.startsWith(base + sep))) {
      throw new ArtifactApiError(400, "SEED_MEDIA_NAME_INVALID", "媒体文件名不合法");
    }
    if (!existsSync(target)) throw new ArtifactApiError(404, "SEED_MEDIA_NOT_FOUND", "没有这个种子媒体文件");
    const st = statSync(target);
    if (!st.isFile()) throw new ArtifactApiError(404, "SEED_MEDIA_NOT_FOUND", "没有这个种子媒体文件");
    return { filePath: target, contentType: seedMediaContentType(name), size: st.size };
  }

}

function swapVersionToken(url: string, label: string): string {
  const lower = label.toLowerCase();
  if (/v\d+\.mp4$/i.test(url)) return url.replace(/v\d+\.mp4$/i, `${lower}.mp4`);
  return url;
}

// Both callers hold an immediate transaction. The primary key spans all KRs, not just this list.
function makeNextVersionId(db: SqlDatabase, fromVersionId: string, label: string): string {
  const lower = label.toLowerCase();
  const m = /^(.*)v\d+(?:-\d+)?$/.exec(fromVersionId);
  const base = m ? `${m[1]}${lower}` : `${fromVersionId}_${lower}`;
  const exists = db.prepare("SELECT 1 FROM sf_art_v3_versions WHERE version_id = ?");
  let candidate = base;
  for (let suffix = 2; exists.get(candidate); suffix++) candidate = `${base}-${suffix}`;
  return candidate;
}
