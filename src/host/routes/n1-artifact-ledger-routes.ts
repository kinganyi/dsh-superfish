import { ArtifactLedgerService, type ArtifactAnchor } from "../../app/artifacts/artifact-ledger-service.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { RouteContext } from "../route-helpers.ts";

const MAX_ID = 256;
const MAX_BODY = 4000;
const VERDICTS = ["confirmed", "rejected", "iterate", "adopted"] as const;

function refuse(rctx: RouteContext, status: number, code: string, message: string): true {
  rctx.sendJson(status, false, null, { code, message });
  return true;
}

function invalidInput(rctx: RouteContext, message: string): true {
  return refuse(rctx, 400, "INVALID_ANNOTATION_INPUT", message);
}

function invalidId(value: unknown): boolean {
  return typeof value !== "string" || !value.trim() || value.length > MAX_ID;
}

function ledgerReady(db: SqlDatabase | undefined): boolean {
  if (!db) return false;
  try {
    const rows = db.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
      AND name IN ('sf_artifact_snapshots','sf_artifact_annotations')`).all();
    const names = new Set(rows.map((row) => String(row.name)));
    return names.has("sf_artifact_snapshots") && names.has("sf_artifact_annotations");
  } catch {
    return false;
  }
}

function ledgerFor(rctx: RouteContext): ArtifactLedgerService | null {
  const { controlDb, dataDir } = rctx.deps;
  if (!controlDb || !dataDir || !ledgerReady(controlDb)) {
    rctx.sendJson(503, false, null, { code: "ARTIFACT_LEDGER_NOT_READY", message: "快照账本尚未初始化" });
    return null;
  }
  return new ArtifactLedgerService({ controlDb, dataRoot: dataDir });
}

function isBindingError(error: unknown): boolean {
  return error instanceof Error && (error.message === "Invalid artifact binding" || error.message === "Invalid anchor");
}

function failFromError(rctx: RouteContext, error: unknown): true {
  if (isBindingError(error)) return invalidInput(rctx, "批注或快照绑定无效");
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number" && Number.isInteger(status) && status >= 400 && status <= 599) {
    const code = (error as { code?: unknown }).code;
    const message = error instanceof Error && error.message ? error.message : "请求无法完成";
    return refuse(rctx, status, typeof code === "string" && code ? code : "ARTIFACT_LEDGER_ERROR", message);
  }
  return refuse(rctx, 500, "ARTIFACT_LEDGER_ERROR", "快照账本服务暂时不可用，请稍后重试");
}

function isAnchor(value: unknown): value is ArtifactAnchor {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const a = value as Record<string, unknown>;
  if (a.kind === "point") return typeof a.x === "number" && typeof a.y === "number";
  if (a.kind === "time") return typeof a.seconds === "number";
  if (a.kind === "range" || a.kind === "text") return typeof a.start === "number" && typeof a.end === "number";
  if (a.kind === "table_cell") return typeof a.sheet === "string" && typeof a.cell === "string";
  return false;
}

export async function handleN1ArtifactLedgerRoutes(rctx: RouteContext): Promise<boolean> {
  const seg = rctx.seg?.length ? rctx.seg : rctx.subpath.split("/").filter(Boolean);
  if (seg[0] !== "n1") return false;
  const method = rctx.method;

  const isSnapshotCapture = method === "POST" && seg.length === 3 && seg[1] === "artifacts" && seg[2] === "snapshots";
  const isSnapshotGet = method === "GET" && seg.length === 4 && seg[1] === "artifacts" && seg[2] === "snapshots";
  const isAnnotationsGet = method === "GET" && seg.length === 4 && seg[1] === "deliveries" && seg[3] === "annotations";
  const isAnnotationsPost = method === "POST" && seg.length === 4 && seg[1] === "deliveries" && seg[3] === "annotations";
  const isReviewPost = method === "POST" && seg.length === 5 && seg[1] === "artifacts" && seg[2] === "annotations" && seg[4] === "review";
  const isAdoptionContextGet = method === "GET" && seg.length === 4 && seg[1] === "deliveries" && seg[3] === "adoption-context";
  if (!isSnapshotCapture && !isSnapshotGet && !isAnnotationsGet && !isAnnotationsPost && !isReviewPost && !isAdoptionContextGet) return false;
  if (!rctx.requireOwner()) return true;

  try {
    const ledger = ledgerFor(rctx);
    if (!ledger) return true;

    if (isSnapshotCapture) {
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const deliveryId = parsed.body.deliveryId;
      if (invalidId(deliveryId)) return invalidInput(rctx, "deliveryId 必填且不超过 256 字");
      try {
        const snapshot = await ledger.captureDelivery(deliveryId as string);
        rctx.sendJson(200, true, { snapshot }, null);
      } catch (error) {
        if (isBindingError(error) || (error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
          return refuse(rctx, 404, "SNAPSHOT_SOURCE_UNAVAILABLE", "交付原件不存在，无法生成快照");
        }
        throw error;
      }
      return true;
    }

    if (isSnapshotGet) {
      const deliveryId = seg[3]!;
      if (invalidId(deliveryId)) return invalidInput(rctx, "deliveryId 格式无效");
      const snapshot = ledger.getSnapshot(deliveryId);
      if (!snapshot) return refuse(rctx, 404, "SNAPSHOT_NOT_FOUND", "快照不存在");
      const drift = await ledger.checkDrift(deliveryId);
      const annotations = ledger.listAnnotations(deliveryId);
      rctx.sendJson(200, true, { snapshot, drift, annotations }, null);
      return true;
    }

    if (isAnnotationsGet) {
      const deliveryId = seg[2]!;
      if (invalidId(deliveryId)) return invalidInput(rctx, "deliveryId 格式无效");
      rctx.sendJson(200, true, { items: ledger.listAnnotations(deliveryId) }, null);
      return true;
    }

    if (isAnnotationsPost) {
      const deliveryId = seg[2]!;
      if (invalidId(deliveryId)) return invalidInput(rctx, "deliveryId 格式无效");
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const { snapshotSha256, anchor, body } = parsed.body;
      if (typeof snapshotSha256 !== "string" || !/^[a-f0-9]{64}$/.test(snapshotSha256)) {
        return invalidInput(rctx, "snapshotSha256 必须是 64 位小写十六进制");
      }
      if (!isAnchor(anchor)) return invalidInput(rctx, "anchor 格式无效");
      if (typeof body !== "string" || !body.trim() || body.length > MAX_BODY) {
        return invalidInput(rctx, "body 必填且不超过 4000 字");
      }
      const annotationId = ledger.addAnnotation({ deliveryId, snapshotSha256, anchor, body, actor: "owner" });
      const item = ledger.listAnnotations(deliveryId).find((a) => a.annotationId === annotationId) ?? null;
      rctx.sendJson(201, true, { annotationId, item }, null);
      return true;
    }

    if (isReviewPost) {
      const annotationId = seg[3]!;
      if (invalidId(annotationId)) return invalidInput(rctx, "annotationId 格式无效");
      const parsed = await rctx.readJsonBodyOrReply();
      if (!parsed) return true;
      const { verdict, note, adoptedInDeliveryId } = parsed.body;
      if (typeof verdict !== "string" || !(VERDICTS as readonly string[]).includes(verdict)) {
        return invalidInput(rctx, "verdict 必须是 confirmed/rejected/iterate/adopted");
      }
      if (note !== undefined && (typeof note !== "string" || note.length > MAX_BODY)) {
        return invalidInput(rctx, "note 必须是不超过 4000 字的字符串");
      }
      if (adoptedInDeliveryId !== undefined && invalidId(adoptedInDeliveryId)) {
        return invalidInput(rctx, "adoptedInDeliveryId 格式无效");
      }
      const item = ledger.reviewAnnotation({
        annotationId, verdict: verdict as (typeof VERDICTS)[number], note: note as string | undefined,
        adoptedInDeliveryId: adoptedInDeliveryId as string | undefined, isOwner: true, actor: "owner",
        onBehalfOf: "owner", delegationRef: "panel:n1-artifact-review",
      });
      rctx.sendJson(200, true, item, null);
      return true;
    }

    if (isAdoptionContextGet) {
      const deliveryId = seg[2]!;
      if (invalidId(deliveryId)) return invalidInput(rctx, "deliveryId 格式无效");
      rctx.sendJson(200, true, { items: ledger.buildAdoptionContext(deliveryId) }, null);
      return true;
    }
  } catch (error) {
    return failFromError(rctx, error);
  }
  return false;
}
