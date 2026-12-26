import { createHash, randomUUID } from "node:crypto";
import { extname } from "node:path";
import { assertHumanGate, type AttributionEnvelope } from "../../domain/governance-kernel.ts";
import { nextId, nowIso } from "../../domain/ids.ts";
import { appendAnnotationAudit } from "../../storage/artifact-store.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import { blobPath, captureBlob, fileHash, openBlobFile, safeAbsolute, within } from "./blob-files.ts";
import { parseArtifact, type ArtifactSummary } from "./parsers/index.ts";

export { ensureArtifactLedgerSchema } from "../../storage/artifact-store.ts";

export interface ArtifactSnapshot {
  readonly deliveryId: string;
  readonly blobPath: string;
  readonly originalSha256: string;
  readonly snapshotSha256: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly summary: ArtifactSummary;
}
export type ArtifactDrift = "current" | "changed" | "missing";
export type ArtifactAnchor =
  | { kind: "time"; seconds: number }
  | { kind: "point"; x: number; y: number }
  | { kind: "range" | "text"; start: number; end: number }
  | { kind: "table_cell"; sheet: string; cell: string };

const reviewVerdicts = ["confirmed", "rejected", "iterate", "adopted"] as const;
export interface ReviewAnnotationInput {
  annotationId: string;
  verdict: typeof reviewVerdicts[number];
  note?: string;
  adoptedInDeliveryId?: string;
  actor: string;
  onBehalfOf?: string;
  /** Supplied by the trusted owner gate, never taken from a request body. */
  isOwner: boolean;
  delegationRef?: string;
}

function annotationFromRow(row: Record<string, unknown>) {
  return {
    annotationId: String(row.annotation_id), deliveryId: String(row.delivery_id),
    snapshotSha256: String(row.snapshot_sha256), anchor: JSON.parse(String(row.anchor_json)) as ArtifactAnchor,
    body: String(row.body), actor: String(row.actor), createdAt: String(row.created_at),
    verdict: row.verdict as "pending" | ReviewAnnotationInput["verdict"],
    verdictNote: row.verdict_note === null ? null : String(row.verdict_note),
    reviewedBy: row.reviewed_by === null ? null : String(row.reviewed_by),
    reviewedAt: row.reviewed_at === null ? null : String(row.reviewed_at),
    adoptedInDeliveryId: row.adopted_in_delivery_id === null ? null : String(row.adopted_in_delivery_id),
    attribution: row.attribution_json === null ? null : JSON.parse(String(row.attribution_json)) as AttributionEnvelope,
  };
}

function validate(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid artifact binding");
}

function sheetHash(name: string) {
  return createHash("sha256").update(name).digest("hex");
}

function anchorFor(a: ArtifactAnchor, saved: ArtifactSnapshot): ArtifactAnchor {
  const metadata = saved.summary.status === "ok" ? saved.summary.metadata : {};
  switch (a.kind) {
    case "point":
      validate([a.x, a.y].every(v => Number.isFinite(v) && v >= 0 && v <= 1));
      return { kind: a.kind, x: a.x, y: a.y };
    case "time": {
      const duration = metadata.durationSeconds ?? metadata.duration;
      validate(typeof duration === "number" && Number.isFinite(duration)
        && Number.isFinite(a.seconds) && a.seconds >= 0 && a.seconds <= duration);
      return { kind: a.kind, seconds: a.seconds };
    }
    case "range": case "text":
      validate(Number.isSafeInteger(a.start) && Number.isSafeInteger(a.end)
        && a.start >= 0 && a.end >= a.start && a.end <= saved.sizeBytes);
      return { kind: a.kind, start: a.start, end: a.end };
    case "table_cell": {
      validate(typeof a.sheet === "string" && a.sheet.trim() && a.sheet.length <= 128
        && typeof a.cell === "string" && /^[A-Z]{1,3}[1-9]\d{0,6}$/.test(a.cell));
      const hash = sheetHash(a.sheet);
      // Previously captured versions registered the literal name. Snapshots are immutable.
      validate(Array.isArray(metadata.sheets) && metadata.sheets.some(s => s?.nameHash === hash || s?.name === a.sheet));
      return { kind: a.kind, sheet: a.sheet, cell: a.cell };
    }
    default: throw Error("Invalid anchor");
  }
}

// Keep content in the blob only. Full previews are regenerated from verified bytes;
// no text excerpts, individual cell values or archive members in the control DB.
function summaryFor(name: string, bytes: Buffer, size: number): ArtifactSummary {
  const result = parseArtifact(name, bytes, size);
  if (result.status !== "ok") return result;
  const metadata: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(result.metadata)) {
    if (typeof v === "number" || typeof v === "boolean") metadata[key] = v;
  }
  if (Array.isArray(result.metadata.headings)) metadata.headingCount = result.metadata.headings.length;
  if (Array.isArray(result.metadata.sheets)) {
    metadata.sheets = result.metadata.sheets.map(s => ({ nameHash: sheetHash(s.name), cellCount: s.cells.length }));
  }
  return { ...result, metadata };
}

/** One immutable file per N1 delivery (the version key). No shadow acceptance or
 * sample writes. The integration layer installs the schema after migration 0076.
 * Capture runs after N1 commits, not inside its short synchronous transaction. */
export class ArtifactLedgerService {
  private readonly db: SqlDatabase;
  private readonly root: string;

  constructor(options: { controlDb: SqlDatabase; dataRoot: string }) {
    this.db = options.controlDb;
    this.root = options.dataRoot;
    validate(safeAbsolute(this.root));
  }

  private source(deliveryId: string) {
    const row = this.db.prepare(`SELECT d.uri,d.kind,d.outcome_id,r.project_id,p.root_path,s.cwd
      FROM sf_outcome_deliveries d JOIN sf_outcome_requests r ON r.outcome_id=d.outcome_id
      JOIN sf_projects p ON p.project_id=r.project_id
      LEFT JOIN sf_sessions s ON s.session_uid=d.by_session_uid AND s.project_id=r.project_id
      WHERE d.delivery_id=?`).get(deliveryId);
    validate(row && typeof row.uri === "string" && safeAbsolute(row.uri)
      && ["file", "image", "audio", "video"].includes(String(row.kind)));
    const path = row.uri;
    const roots = this.db.prepare("SELECT path FROM sf_project_roots WHERE project_id=?").all(row.project_id);
    validate([row.root_path, row.cwd, ...roots.map(r => r.path)]
      .some(root => typeof root === "string" && within(root, path)));
    return { path, projectId: row.project_id, outcomeId: row.outcome_id };
  }

  getSnapshot(deliveryId: string): ArtifactSnapshot | null {
    const row = this.db.prepare(`SELECT s.* FROM sf_artifact_snapshots s
      JOIN sf_outcome_deliveries d ON d.delivery_id=s.delivery_id WHERE s.delivery_id=?`).get(deliveryId);
    if (!row) return null;
    const sha = String(row.snapshot_sha256);
    validate(row.blob_path === blobPath(sha) && row.original_sha256 === sha);
    return { deliveryId, blobPath: row.blob_path, originalSha256: sha, snapshotSha256: sha,
      sizeBytes: Number(row.size_bytes), mtimeMs: Number(row.mtime_ms), summary: JSON.parse(String(row.summary_json)) };
  }

  async captureDelivery(deliveryId: string): Promise<ArtifactSnapshot> {
    validate(deliveryId && !this.db.isTransaction);
    const prior = this.getSnapshot(deliveryId);
    if (prior) return prior;
    const source = this.source(deliveryId);
    const { sha, preview, size, mtimeMs } = await captureBlob(this.root, source.path);
    const summary = summaryFor(source.path, preview, size);
    const current = this.source(deliveryId);
    validate(current.path === source.path && current.projectId === source.projectId && current.outcomeId === source.outcomeId);
    // An interleaved capture always returns the committed winner; never rebind a version.
    this.db.prepare(`INSERT INTO sf_artifact_snapshots
      (delivery_id,blob_path,original_sha256,snapshot_sha256,size_bytes,mtime_ms,summary_json)
      SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM sf_artifact_snapshots WHERE delivery_id=?)`)
      .run(deliveryId, blobPath(sha), sha, sha, size, mtimeMs, JSON.stringify(summary), deliveryId);
    const saved = this.getSnapshot(deliveryId);
    validate(saved);
    return saved;
  }

  async checkDrift(deliveryId: string): Promise<ArtifactDrift> {
    const saved = this.getSnapshot(deliveryId);
    validate(saved);
    const sourcePath = this.source(deliveryId).path;
    try {
      // Hash even if size and mtime look identical (e.g. a restored timestamp).
      return await fileHash(sourcePath) === saved.originalSha256 ? "current" : "changed";
    } catch (error) {
      // Only genuine filesystem absence is "missing"; permission/IO/binding failures must not be misreported as data loss.
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return "missing";
      throw error;
    }
  }

  async openBlob(ref: { deliveryId?: string; sha256?: string }) {
    validate(ref.deliveryId || ref.sha256);
    if (ref.sha256 !== undefined) blobPath(ref.sha256);
    const id = ref.deliveryId ?? this.db.prepare(`SELECT delivery_id FROM sf_artifact_snapshots
      WHERE snapshot_sha256=? ORDER BY delivery_id LIMIT 1`).get(ref.sha256)?.delivery_id;
    validate(typeof id === "string" && id && id.length <= 256);
    const saved = this.getSnapshot(id);
    validate(saved && (ref.sha256 === undefined || ref.sha256 === saved.snapshotSha256));
    const uri = this.db.prepare("SELECT uri FROM sf_outcome_deliveries WHERE delivery_id=?").get(id)?.uri;
    const handle = await openBlobFile(this.root, saved.snapshotSha256, saved.sizeBytes);
    return { handle, size: saved.sizeBytes, ext: extname(String(uri)).toLowerCase() };
  }

  addAnnotation(input: { deliveryId: string; snapshotSha256: string; anchor: ArtifactAnchor; body: string; actor: string }) {
    const saved = this.getSnapshot(input.deliveryId);
    validate(saved && saved.snapshotSha256 === input.snapshotSha256 && input.body?.trim() && input.body.length <= 4000
      && input.actor?.trim() && input.actor.length <= 256);
    const anchor = anchorFor(input.anchor, saved);
    const annotationId = randomUUID();
    this.db.prepare(`INSERT INTO sf_artifact_annotations
      (annotation_id,delivery_id,snapshot_sha256,anchor_json,body,actor,created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(annotationId, saved.deliveryId, saved.snapshotSha256, JSON.stringify(anchor), input.body, input.actor, new Date().toISOString());
    return annotationId;
  }

  /** Owner-facing read; transports must apply the same owner gate as for snapshot bytes. */
  listAnnotations(deliveryId: string) {
    return this.db.prepare(`SELECT * FROM sf_artifact_annotations WHERE delivery_id=? ORDER BY created_at,rowid`)
      .all(deliveryId).map(annotationFromRow);
  }

  reviewAnnotation(input: ReviewAnnotationInput) {
    const action = "artifact.annotation.review", targetKind = "artifact_annotation", targetId = input.annotationId;
    const gate = assertHumanGate({ appendAudit: entry => appendAnnotationAudit(this.db, entry) }, {
      actorKind: input.isOwner === true ? "human" : "panel", actorId: input.actor,
      humanApprovalVerified: input.isOwner === true,
      attribution: { onBehalfOf: input.onBehalfOf, delegationRef: input.delegationRef },
    }, {
      action, targetKind, targetId, recordedBy: "panel:artifact_annotations", forbidLegacyKindOnly: true,
      denyCode: "OWNER_REQUIRED", denyMessage: "只有你可以裁决成果批注",
    });
    if (!gate.ok) {
      throw Object.assign(new Error("只有你可以裁决成果批注"), { status: 403, code: "OWNER_REQUIRED" });
    }
    const { verdict, note, adoptedInDeliveryId } = input;
    validate(reviewVerdicts.includes(verdict) && gate.attr.actorId.length <= 256
      && (note === undefined || (typeof note === "string" && note.length <= 4000)));
    validate(verdict === "adopted"
      ? typeof adoptedInDeliveryId === "string" && adoptedInDeliveryId.trim() && adoptedInDeliveryId.length <= 256
      : adoptedInDeliveryId === undefined);
    return inImmediateTx(this.db, () => {
      if (adoptedInDeliveryId) {
        // Group IDs identify parallel drafts, not an outcome's version chain. A revision
        // must be a later delivery of the same outcome, even if both landed in one ms.
        validate(this.db.prepare(`SELECT 1 FROM sf_artifact_annotations a
          JOIN sf_outcome_deliveries src ON src.delivery_id=a.delivery_id
          JOIN sf_outcome_deliveries dst ON dst.outcome_id=src.outcome_id
          WHERE a.annotation_id=? AND dst.delivery_id=? AND (dst.created_at>src.created_at
            OR (dst.created_at=src.created_at AND dst.rowid>src.rowid))`).get(targetId, adoptedInDeliveryId));
      }
      const row = this.db.prepare(`UPDATE sf_artifact_annotations SET verdict=?,verdict_note=?,reviewed_by=?,
        reviewed_at=?,adopted_in_delivery_id=?,attribution_json=? WHERE annotation_id=? RETURNING *`)
        .get(verdict, note ?? null, gate.attr.actorId, nowIso(), adoptedInDeliveryId ?? null, JSON.stringify(gate.attr), targetId);
      validate(row);
      appendAnnotationAudit(this.db, { ...gate.attr, action, targetKind, targetId, decision: "allow",
        reason: adoptedInDeliveryId ? `${verdict}:${adoptedInDeliveryId}` : verdict, traceId: nextId("trace") });
      return annotationFromRow(row);
    });
  }

  buildAdoptionContext(deliveryId: string) {
    return this.listAnnotations(deliveryId).flatMap(({ anchor, body, verdict }) =>
      verdict === "confirmed" || verdict === "adopted" ? [{ anchor, body, verdict }] : []);
  }
}
