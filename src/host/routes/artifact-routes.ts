/**
 * SAMPLE-1「成果到手：审片与验收台」V3 artifact review routes.
 *
 * All paths sit under `/superfish/api/v3` (SAMPLE-1-API-CONTRACT.md):
 *   GET  /project-overview
 *   GET  /artifacts/resolve-presented-ref
 *   POST /sessions/assign-stream
 *   GET  /kr-detail
 *   GET  /kr-annotations
 *   POST /kr-annotations
 *   POST /kr-versions/simulate
 *   POST /kr-annotations/verdict
 *   POST /kr-decision
 *   GET  /asset-directory
 *   POST /asset-edit
 *   POST /kr-save-to-library
 *   POST /kr-remove
 *   GET  /kr-recently-removed
 *   POST /kr-restore
 *   GET  /seed-media/<fileName>
 *
 * Every write route runs the owner gate first. `registerArtifactRoutes(ctx, options)` mounts a
 * single `webServer` prefix route and returns its disposer; `createArtifactRouter(options)` is
 * the pure request→result factory used by sandbox tests.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { parseRangeHeader, streamArtifactSnapshot } from "./n1-file-stream.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { ArtifactApiError, ArtifactSampleService } from "../../app/artifacts/artifact-service.ts";
import { ArtifactLedgerService } from "../../app/artifacts/artifact-ledger-service.ts";
import { N1OutcomeStore } from "../../storage/n1-outcome-store.ts";
import {
  SAMPLE1_API_PREFIX,
  SAMPLE1_PROJECT_KEY,
  type AddAnnotationInput,
  type AnnotationKind,
  type KrDecisionChoice,
  type OwnerVerdict,
  type RegionRect,
} from "../../domain/artifacts/sample1-contract.ts";
import { safeService, type HostContextLike } from "../host-ctx.ts";
import { isVerifiedHumanOwner, readJsonBody, type WebServerLike, type WebServerPeerLike } from "../route-helpers.ts";
import { parsePresentedRefUrl, resolvePresentedRef } from "../../app/presented-ref-resolver.ts";

export { ensureArtifactSampleSchema } from "../../storage/artifact-store.ts";
export { seedSample1Preview, SAMPLE1_SEED_IDS } from "../../app/artifacts/seed-sample1.ts";
export { ArtifactApiError, ArtifactSampleService } from "../../app/artifacts/artifact-service.ts";
export type * from "../../domain/artifacts/sample1-contract.ts";

export interface ArtifactRouterOptions {
  readonly db: SqlDatabase;
  readonly mediaDir?: string;
  readonly now?: () => string;
  /** Data root for the artifact blob store (defaults to the parent of a seed-media dir). */
  readonly dataRoot?: string;
  /** Host context for the authoritative presented-ref re-read (sessionQuery). */
  readonly hostContext?: HostContextLike;
}

export interface ArtifactRouteRequest {
  readonly method: string;
  /** Full request path incl. query, e.g. `/superfish/api/v3/project-overview?projectKey=proj_yanwen_ep3`. */
  readonly path: string;
  readonly body?: Record<string, unknown>;
  readonly isOwner?: boolean;
}

export interface ArtifactEnvelope<T = unknown> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly meta: { readonly ts: string; readonly durationMs: number };
}

export interface ArtifactFileRange {
  readonly start: number;
  readonly end: number;
}

export type ArtifactRouteResult =
  | { readonly kind: "json"; readonly status: number; readonly body: ArtifactEnvelope }
  | {
      readonly kind: "file";
      readonly status: number;
      readonly filePath: string;
      readonly contentType: string;
      readonly size: number;
      readonly range?: ArtifactFileRange;
    };

export type ArtifactRouter = (request: ArtifactRouteRequest) => ArtifactRouteResult | Promise<ArtifactRouteResult>;

/** Host context registered by `createPanelRequestHandler` for the authoritative event re-read. */
const artifactHostContextByDb = new WeakMap<object, HostContextLike>();

export function setArtifactHostContext(db: object, ctx: HostContextLike | null | undefined): void {
  if (ctx && typeof ctx === "object") artifactHostContextByDb.set(db, ctx);
}

const OWNER_REQUIRED_MESSAGE = "需要宿主所有者授权后才能操作";

function makeEnvelope<T>(ok: boolean, data: T | null, error: { code: string; message: string } | null, startedAt: number): ArtifactEnvelope<T> {
  return { ok, data, error, meta: { ts: new Date().toISOString(), durationMs: Math.max(0, Date.now() - startedAt) } };
}

export function artifactFailure(err: unknown, simulate: boolean, startedAt: number): Extract<ArtifactRouteResult, { kind: "json" }> {
  const fail = (status: number, code: string, message: string) => ({
    kind: "json" as const, status, body: makeEnvelope(false, null, { code, message }, startedAt),
  });
  if (err instanceof ArtifactApiError) return fail(err.status, err.code, err.message);
  const dbError = asRecord(err);
  // SQLite extended result codes: PRIMARYKEY and UNIQUE. Never echo driver text.
  if (dbError.errcode === 1555 || dbError.errcode === 2067
    || dbError.code === "SQLITE_CONSTRAINT_PRIMARYKEY" || dbError.code === "SQLITE_CONSTRAINT_UNIQUE"
    || (typeof dbError.message === "string" && /^UNIQUE constraint failed(:|$)/i.test(dbError.message))) {
    return simulate
      ? fail(409, "ARTIFACT_VERSION_EXISTS", "版本已存在，请刷新后重试")
      : fail(409, "ARTIFACT_CONFLICT", "记录已存在，请刷新后重试");
  }
  return fail(500, "INTERNAL_ERROR", simulate ? "模拟生成未成功，请稍后重试" : "操作未成功，请稍后重试");
}

function splitPath(pathWithQuery: string): { pathname: string; query: URLSearchParams } {
  const q = pathWithQuery.indexOf("?");
  const pathname = q >= 0 ? pathWithQuery.slice(0, q) : pathWithQuery;
  const query = new URLSearchParams(q >= 0 ? pathWithQuery.slice(q + 1) : "");
  return { pathname, query };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function reqString(body: Record<string, unknown>, key: string): string {
  const v = body[key];
  return typeof v === "string" ? v.trim() : "";
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function toAnnotationInput(body: Record<string, unknown>): AddAnnotationInput {
  const kindRaw = typeof body.kind === "string" ? body.kind : "";
  const kinds: readonly string[] = ["time", "range", "point", "text"];
  if (!kinds.includes(kindRaw)) {
    throw new ArtifactApiError(400, "ANNOTATION_KIND_INVALID", "批注类型不支持");
  }
  const region = body.region;
  return {
    krId: reqString(body, "krId"),
    versionId: reqString(body, "versionId"),
    kind: kindRaw as AnnotationKind,
    startSec: optionalNumber(body.startSec),
    endSec: optionalNumber(body.endSec),
    ...(region !== undefined ? { region: region as RegionRect } : {}),
    sheet: optionalString(body.sheet),
    cell: optionalString(body.cell),
    body: typeof body.body === "string" ? body.body : "",
    mentions: Array.isArray(body.mentions)
      ? body.mentions.filter((m): m is string => typeof m === "string")
      : undefined,
  };
}

// ── O-1: `/artifacts/from-presented-ref` — real presented-file → artifact ledger write ────────

type PresentedRefSaveResult =
  | { readonly ok: true; readonly status: 200; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

function isInsideRootPath(root: string, target: string): boolean {
  try {
    const rel = relative(resolve(root), resolve(target));
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  } catch { return false; }
}

function presentedFileKind(pathText: string): "image" | "video" | "audio" | "file" {
  if (/\.(png|jpe?g|webp|gif|avif)$/i.test(pathText)) return "image";
  if (/\.(mp4|mov|webm|m4v)$/i.test(pathText)) return "video";
  if (/\.(aac|mp3|wav|m4a|ogg|flac)$/i.test(pathText)) return "audio";
  return "file";
}

/**
 * Re-read the addressed session event through the host sessionQuery service (never trust the
 * client-supplied coordinates alone) and return its `deliverables/presented.files` array.
 */
async function readPresentedEventFiles(
  hostContext: HostContextLike | undefined,
  sessionId: string,
  seq: number,
): Promise<readonly Record<string, unknown>[] | null> {
  if (!hostContext) return null;
  const sessionQuery = safeService<Record<string, unknown>>(hostContext, "sessionQuery");
  if (!sessionQuery) return null;
  try {
    const readEvent = sessionQuery.readEvent;
    if (typeof readEvent === "function") {
      const read = await (readEvent as (...args: unknown[]) => unknown).call(sessionQuery, {
        sessionId, seq, before: 0, after: 0,
      }, new AbortController().signal) as { target?: { type?: string; data?: unknown } } | null | undefined;
      const target = read?.target;
      const data = target?.data as { files?: unknown } | undefined;
      if (target?.type === "deliverables/presented" && data && Array.isArray(data.files)) {
        return data.files as Record<string, unknown>[];
      }
      return null;
    }
    const observeSession = sessionQuery.observeSession;
    if (typeof observeSession === "function") {
      const observed = await (observeSession as (...args: unknown[]) => unknown).call(sessionQuery, sessionId) as
        { events?: readonly Record<string, unknown>[] } | null | undefined;
      const ev = observed?.events?.find((e) => Number(e.seq) === seq);
      const data = ev?.data as { files?: unknown } | undefined;
      if (ev?.type === "deliverables/presented" && data && Array.isArray(data.files)) {
        return data.files as Record<string, unknown>[];
      }
    }
  } catch { return null; }
  return null;
}

async function savePresentedRefAsArtifact(
  options: ArtifactRouterOptions,
  actionUrl: string,
  projectHint: string,
  now: () => string,
): Promise<PresentedRefSaveResult> {
  const db = options.db;
  const parsed = parsePresentedRefUrl(actionUrl);
  if (!parsed.ok) return { ok: false, status: 400, code: parsed.code, message: parsed.message };
  const coords = parsed.value;
  if (coords.kind !== "presented") {
    return { ok: false, status: 400, code: "PRESENTED_REF_KIND_UNSUPPORTED", message: "只支持已呈报文件的来源地址" };
  }
  let sessionRow: { session_uid?: string; session_id?: string; project_id?: string | null; cwd?: string | null } | undefined;
  try {
    sessionRow = db.prepare(`SELECT session_uid, session_id, project_id, cwd FROM sf_sessions
      WHERE session_id = ? OR session_uid = ? LIMIT 1`).get(coords.sessionId, coords.sessionId) as typeof sessionRow;
  } catch { sessionRow = undefined; }
  if (!sessionRow?.session_uid) {
    return { ok: false, status: 404, code: "PRESENTED_REF_NOT_FOUND", message: "没有找到这条来源记录的会话" };
  }
  let project: { project_id?: string; root_path?: string | null } | undefined;
  try {
    if (projectHint) {
      project = db.prepare(`SELECT project_id, root_path FROM sf_projects WHERE project_id = ? OR key = ?`)
        .get(projectHint, projectHint) as typeof project;
    }
    if (!project && sessionRow.project_id) {
      project = db.prepare(`SELECT project_id, root_path FROM sf_projects WHERE project_id = ?`)
        .get(sessionRow.project_id) as typeof project;
    }
  } catch { project = undefined; }
  if (!project?.project_id) {
    return projectHint
      ? { ok: false, status: 404, code: "ARTIFACT_PROJECT_NOT_FOUND", message: "没有找到这个项目" }
      : { ok: false, status: 400, code: "ARTIFACT_PROJECT_REQUIRED", message: "提交为项目成果需要项目归属（projectId），当前来源无法确定所属项目" };
  }
  const hostContext = options.hostContext ?? artifactHostContextByDb.get(db as unknown as object);
  const files = await readPresentedEventFiles(hostContext, coords.sessionId, coords.seq);
  if (!files) {
    return { ok: false, status: 404, code: "PRESENTED_REF_NOT_FOUND", message: "这条来源记录里没有找到对应的文件" };
  }
  const resolved = resolvePresentedRef(actionUrl, () => files as never);
  if (!resolved.ok) {
    return {
      ok: false, status: resolved.code === "PRESENTED_REF_NOT_FOUND" ? 404 : 400,
      code: resolved.code, message: resolved.message,
    };
  }
  const pathText = String(resolved.value.path ?? "");
  const absPath = isAbsolute(pathText)
    ? pathText
    : resolve(sessionRow.cwd ?? project.root_path ?? process.cwd(), pathText);
  try {
    if (!statSync(absPath).isFile()) throw new Error("not a file");
  } catch {
    return { ok: false, status: 404, code: "PRESENTED_REF_FILE_NOT_FOUND", message: "来源文件不存在或不是普通文件" };
  }
  let extraRoots: string[] = [];
  try {
    extraRoots = (db.prepare(`SELECT path FROM sf_project_roots WHERE project_id = ?`).all(project.project_id) as
      Array<{ path?: string }>).map((r) => String(r.path ?? "")).filter(Boolean);
  } catch { extraRoots = []; }
  const allowedRoots = [project.root_path, sessionRow.cwd, ...extraRoots].filter((v): v is string => Boolean(v));
  if (!allowedRoots.some((root) => isInsideRootPath(root, absPath))) {
    return { ok: false, status: 409, code: "PRESENTED_REF_OUTSIDE_PROJECT", message: "来源文件不在项目可访问的目录内" };
  }
  const prior = (() => {
    try {
      return db.prepare(`SELECT d.delivery_id AS deliveryId, d.outcome_id AS outcomeId, s.snapshot_sha256 AS snapshotSha256
        FROM sf_outcome_deliveries d LEFT JOIN sf_artifact_snapshots s ON s.delivery_id = d.delivery_id
        WHERE d.source_kind = 'presented_ref' AND d.source_seq = ? AND d.by_session_uid = ? LIMIT 1`)
        .get(coords.seq, sessionRow.session_uid) as { deliveryId?: string; outcomeId?: string; snapshotSha256?: string } | undefined;
    } catch { return undefined; }
  })();
  if (prior?.deliveryId) {
    return {
      ok: true, status: 200, data: {
        saved: true, deliveryId: prior.deliveryId, outcomeId: prior.outcomeId,
        artifactId: prior.deliveryId, versionId: prior.deliveryId,
        snapshotSha256: prior.snapshotSha256 ?? null, kind: coords.kind,
        sessionId: coords.sessionId, seq: coords.seq, index: coords.index, path: pathText,
        projectId: project.project_id,
      },
    };
  }
  const deliveryId = `od_${randomUUID()}`;
  const outcomeId = (() => {
    try {
      return new N1OutcomeStore(db).insert(project.project_id!, {
        name: `提交成果：${basename(absPath).slice(0, 120)}`,
        spec: `来自来源文件 ${pathText}`.slice(0, 2000),
        teamSessionUids: [],
      });
    } catch { return ""; }
  })();
  if (!outcomeId) {
    return { ok: false, status: 500, code: "PRESENTED_REF_SAVE_FAILED", message: "成果记录没有写入成功，请稍后重试" };
  }
  try {
    const store = new N1OutcomeStore(db);
    const title = String(resolved.value.description ?? "").trim().slice(0, 300) || basename(absPath).slice(0, 300);
    store.addVersion(outcomeId, {
      id: deliveryId, groupId: `og_${randomUUID()}`, versionLabel: "第 1 版",
      kind: presentedFileKind(pathText), title, uri: absPath, summary: "",
      bySessionUid: sessionRow.session_uid ?? null, byHostSessionId: sessionRow.session_id ?? coords.sessionId,
      byBotName: null, createdAt: now(),
    }, "presented_ref", coords.seq);
    store.state(outcomeId, "review", 0);
    store.addEvent(outcomeId, {
      kind: "delivery", text: `收到第 1 版：${title}`, deliveryId,
      source: { uid: sessionRow.session_uid, seq: coords.seq },
    });
    const dataRoot = options.dataRoot
      ?? (options.mediaDir && basename(options.mediaDir) === "seed-media" ? dirname(options.mediaDir) : undefined)
      ?? sessionRow.cwd ?? project.root_path ?? dirname(absPath);
    const ledger = new ArtifactLedgerService({ controlDb: db, dataRoot });
    const snapshot = await ledger.captureDelivery(deliveryId);
    return {
      ok: true, status: 200, data: {
        saved: true, deliveryId, outcomeId, artifactId: deliveryId, versionId: deliveryId,
        snapshotSha256: snapshot.snapshotSha256, sizeBytes: snapshot.sizeBytes,
        kind: coords.kind, sessionId: coords.sessionId, seq: coords.seq, index: coords.index,
        path: pathText, projectId: project.project_id,
      },
    };
  } catch {
    try { db.prepare(`DELETE FROM sf_artifact_snapshots WHERE delivery_id = ?`).run(deliveryId); } catch { /* ignore */ }
    try { db.prepare(`DELETE FROM sf_outcome_events WHERE delivery_id = ?`).run(deliveryId); } catch { /* ignore */ }
    try { db.prepare(`DELETE FROM sf_outcome_deliveries WHERE delivery_id = ?`).run(deliveryId); } catch { /* ignore */ }
    try { db.prepare(`DELETE FROM sf_outcome_requests WHERE outcome_id = ?`).run(outcomeId); } catch { /* ignore */ }
    return { ok: false, status: 409, code: "PRESENTED_REF_SAVE_FAILED", message: "来源文件没有通过成果核验，未保存" };
  }
}

/**
 * Read-only resolve of a deliverable `actionUrl` into real file coordinates and local absolute path for
 *「转发」(IN-2026-12-28-019, cross-family review Orange-1/Orange-2 fixes).
 *
 * Security model: the client only supplies sessionId/seq/index coordinates (strictly validated by
 * parsePresentedRefUrl). The path string comes exclusively from the host's own session event record
 * (tool-present canonical path) or host `workspaceChanges.summary` (trusted host service), never from
 * the HTTP body. We never read/write the file on disk — only format a path string for the composer draft.
 * For write-to-artifact routes (savePresentedRefAsArtifact) the stricter project-root gate is unchanged.
 */
type PresentedForwardResolveResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

/** Sanitize a host-recorded file path for forward reference text (allow canonical absolute paths, reject URLs/control/traversal). */
function cleanForwardPathCandidate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const p = raw.trim();
  if (!p || p.length > 4096) return null;
  if (/[\u0000-\u001f\u007f]/.test(p)) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(p)) return null;
  const segs = p.split(/[\\/]+/);
  if (segs.some((s) => s === "..")) return null;
  return p;
}

function cleanForwardDescription(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200);
}

function computeForwardPaths(clean: string, cwdHint: string): { absolutePath?: string; relativePath?: string } {
  const cwd = cwdHint.trim();
  let abs: string | undefined;
  if (isAbsolute(clean)) abs = resolve(clean);
  else if (cwd) abs = resolve(cwd, clean);
  if (!abs) return {};
  let relOut: string | undefined;
  if (!isAbsolute(clean)) relOut = clean;
  else if (cwd) {
    const r = relative(resolve(cwd), abs);
    if (r && !r.startsWith("..") && !isAbsolute(r)) relOut = r;
  }
  return {
    absolutePath: abs,
    ...(relOut ? { relativePath: relOut.replace(/\\/g, "/") } : {}),
  };
}

async function resolvePresentedRefForForward(
  options: ArtifactRouterOptions,
  actionUrl: string,
): Promise<PresentedForwardResolveResult> {
  const parsed = parsePresentedRefUrl(actionUrl);
  if (!parsed.ok) return { ok: false, status: 400, code: parsed.code, message: parsed.message };
  const coords = parsed.value;
  const db = options.db;
  let sessionRow: { session_id?: string; session_uid?: string; cwd?: string | null } | undefined;
  try {
    sessionRow = db.prepare(`SELECT session_id, session_uid, cwd FROM sf_sessions
      WHERE session_id = ? OR session_uid = ? LIMIT 1`).get(coords.sessionId, coords.sessionId) as typeof sessionRow;
  } catch { sessionRow = undefined; }
  const hostContext = options.hostContext ?? artifactHostContextByDb.get(db as unknown as object);
  const rowCwd = typeof sessionRow?.cwd === "string" ? sessionRow.cwd : "";

  if (coords.kind === "presented") {
    const files = await readPresentedEventFiles(hostContext, coords.sessionId, coords.seq);
    if (files && coords.index < files.length) {
      const cand = files[coords.index] as { path?: unknown; description?: unknown } | undefined;
      const clean = cleanForwardPathCandidate(cand?.path);
      if (clean) {
        const paths = computeForwardPaths(clean, rowCwd);
        if (paths.absolutePath) {
          const desc = cleanForwardDescription(cand?.description);
          return {
            ok: true,
            data: {
              resolved: true,
              kind: coords.kind,
              sessionId: coords.sessionId,
              seq: coords.seq,
              index: coords.index,
              fileName: basename(paths.absolutePath),
              absolutePath: paths.absolutePath,
              ...(paths.relativePath ? { relativePath: paths.relativePath } : {}),
              ...(desc ? { description: desc } : {}),
            },
          };
        }
      }
    }
  } else if (coords.kind === "changed" && hostContext) {
    try {
      const wsChanges = safeService<Record<string, unknown>>(hostContext, "workspaceChanges");
      const summaryFn = wsChanges?.summary;
      const summary = typeof summaryFn === "function"
        ? (summaryFn as (...args: unknown[]) => unknown).call(wsChanges, coords.sessionId, coords.seq) as
          { cwd?: unknown; files?: unknown } | undefined
        : undefined;
      if (summary && Array.isArray(summary.files) && coords.index < summary.files.length) {
        const file = summary.files[coords.index] as { path?: unknown } | undefined;
        const clean = cleanForwardPathCandidate(file?.path);
        if (clean) {
          const sumCwd = typeof summary.cwd === "string" && summary.cwd.trim() ? summary.cwd.trim() : rowCwd;
          const paths = computeForwardPaths(clean, sumCwd);
          if (paths.absolutePath) {
            return {
              ok: true,
              data: {
                resolved: true,
                kind: coords.kind,
                sessionId: coords.sessionId,
                seq: coords.seq,
                index: coords.index,
                fileName: basename(paths.absolutePath),
                absolutePath: paths.absolutePath,
                ...(paths.relativePath ? { relativePath: paths.relativePath } : {}),
              },
            };
          }
        }
      }
    } catch { /* fall through to honest resolved:false */ }
  }

  // Only claim resolved:true when we have a concrete absolute path (Yellow-6).
  return {
    ok: true,
    data: {
      resolved: false,
      kind: coords.kind,
      sessionId: coords.sessionId,
      seq: coords.seq,
      index: coords.index,
    },
  };
}

export function createArtifactRouter(options: ArtifactRouterOptions): ArtifactRouter {
  const service = new ArtifactSampleService(options.db, { now: options.now, mediaDir: options.mediaDir });

  return (request: ArtifactRouteRequest): ArtifactRouteResult | Promise<ArtifactRouteResult> => {
    const startedAt = Date.now();
    const method = (request.method || "GET").toUpperCase();
    const { pathname, query } = splitPath(request.path || "");
    const body = asRecord(request.body);
    const isOwner = request.isOwner === true;

    const json = (status: number, data: unknown): ArtifactRouteResult => ({
      kind: "json",
      status,
      body: makeEnvelope(true, data, null, startedAt),
    });
    const fail = (status: number, code: string, message: string): ArtifactRouteResult => ({
      kind: "json",
      status,
      body: makeEnvelope(false, null, { code, message }, startedAt),
    });
    const requireOwnerGate = (): ArtifactRouteResult | null => {
      if (isOwner) return null;
      return fail(403, "OWNER_REQUIRED", OWNER_REQUIRED_MESSAGE);
    };

    // Path prefix check: every route is under /superfish/api/v3.
    if (pathname !== SAMPLE1_API_PREFIX && !pathname.startsWith(`${SAMPLE1_API_PREFIX}/`)) {
      return fail(404, "NOT_FOUND", "未知的接口路径");
    }
    const subpath = pathname === SAMPLE1_API_PREFIX ? "/" : pathname.slice(SAMPLE1_API_PREFIX.length);

    try {
      // 12. static seed media (whitelist name only; never resolves a caller path).
      if (subpath.startsWith("/seed-media/") || subpath === "/seed-media") {
        if (method !== "GET") return fail(405, "METHOD_NOT_ALLOWED", "该接口只支持读取");
        const rawName = subpath.startsWith("/seed-media/") ? subpath.slice("/seed-media/".length) : "";
        let name = rawName;
        try {
          name = decodeURIComponent(rawName);
        } catch {
          return fail(400, "SEED_MEDIA_NAME_INVALID", "媒体文件名不合法");
        }
        const file = service.resolveSeedMedia(name);
        return { kind: "file", status: 200, filePath: file.filePath, contentType: file.contentType, size: file.size };
      }

      if (method === "GET" && subpath === "/project-overview") {
        const projectKey = query.get("projectKey")?.trim() || SAMPLE1_PROJECT_KEY;
        return json(200, service.getOverview(projectKey));
      }

      if (method === "GET" && subpath === "/kr-detail") {
        const krId = query.get("krId")?.trim() ?? "";
        if (!krId) return fail(400, "KR_ID_REQUIRED", "缺少 krId");
        return json(200, service.getKrDetail(krId, query.get("versionId") ?? undefined));
      }

      if (method === "GET" && subpath === "/kr-annotations") {
        const krId = query.get("krId")?.trim() ?? "";
        if (!krId) return fail(400, "KR_ID_REQUIRED", "缺少 krId");
        return json(200, service.getKrAnnotations(krId, query.get("versionId") ?? undefined));
      }

      if (method === "GET" && subpath === "/asset-directory") {
        const projectKey = query.get("projectKey")?.trim() || SAMPLE1_PROJECT_KEY;
        return json(200, service.listAssetDirectory(projectKey));
      }

      if (method === "GET" && subpath === "/kr-recently-removed") {
        const projectKey = query.get("projectKey")?.trim() || SAMPLE1_PROJECT_KEY;
        return json(200, service.listRecentlyRemoved(projectKey));
      }

      if (method === "GET" && subpath === "/artifacts/resolve-presented-ref") {
        const denied = requireOwnerGate();
        if (denied) return denied;
        const rawUrl = query.get("actionUrl") ?? "";
        if (!rawUrl) return fail(400, "PRESENTED_REF_INVALID", "缺少 actionUrl 参数");
        const pendingResolve = resolvePresentedRefForForward(options, rawUrl).then((r) => (r.ok
          ? json(200, r.data)
          : fail(r.status, r.code, r.message)));
        return pendingResolve;
      }

      if (method !== "POST") {
        return fail(404, "NOT_FOUND", "未知的接口路径");
      }

      // Every POST is an owner-gated write.
      const denied = requireOwnerGate();
      if (denied) return denied;

      // W2-D deliverable file action: `提交为成果` posts the official document-relative actionUrl.
      // Caller shape (src/client/forward/registerDeliverableActions.ts): { action: "submit_artifact",
      // projectId?, input: { actionUrl } }. The actionUrl is never trusted as a path: only the
      // presented/changed reference resolver accepts it (same-origin relative form only).
      if (subpath === "/artifacts/from-presented-ref") {
        const input = asRecord(body.input);
        const actionUrl = typeof input.actionUrl === "string"
          ? input.actionUrl
          : typeof body.actionUrl === "string" ? body.actionUrl : "";
        const action = reqString(body, "action");
        if (action !== "" && action !== "submit_artifact") {
          return fail(400, "ARTIFACT_ACTION_UNSUPPORTED", "不支持的成果提交操作");
        }
        const projectHint = typeof body.projectId === "string" ? body.projectId.trim() : "";
        const pendingSave: Promise<ArtifactRouteResult> = savePresentedRefAsArtifact(
          options, actionUrl, projectHint, options.now ?? (() => new Date().toISOString()),
        ).then((outcome) => (outcome.ok
          ? json(outcome.status, outcome.data)
          : fail(outcome.status, outcome.code, outcome.message)));
        return pendingSave;
      }

      if (subpath === "/sessions/assign-stream") {
        const sessionUid = reqString(body, "sessionUid");
        const targetStreamId = reqString(body, "targetStreamId");
        return json(200, service.assignStream(sessionUid, targetStreamId));
      }

      if (subpath === "/kr-annotations") {
        return json(200, service.addAnnotation(toAnnotationInput(body)));
      }

      if (subpath === "/kr-versions/simulate") {
        const krId = reqString(body, "krId");
        const versionLabel = optionalString(body.versionLabel);
        return json(200, service.simulateVersion(krId, versionLabel));
      }

      if (subpath === "/kr-annotations/verdict") {
        const annotationId = reqString(body, "annotationId");
        const verdict = reqString(body, "verdict") as OwnerVerdict;
        return json(200, service.setVerdict(annotationId, verdict, optionalString(body.note)));
      }

      if (subpath === "/kr-decision") {
        const krId = reqString(body, "krId");
        const decision = reqString(body, "decision") as KrDecisionChoice;
        return json(200, service.decide(krId, decision, optionalString(body.reason)));
      }

      if (subpath === "/asset-edit") {
        const entryId = reqString(body, "entryId");
        return json(200, service.editAsset(entryId, body.content));
      }

      if (subpath === "/kr-save-to-library") {
        const krId = reqString(body, "krId");
        const folder = reqString(body, "folder") || "设定资料";
        const tags = Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === "string") : [];
        return json(200, service.saveToLibrary(krId, folder, tags));
      }

      if (subpath === "/kr-remove") {
        return json(200, service.removeKr(reqString(body, "krId")));
      }

      if (subpath === "/kr-restore") {
        return json(200, service.restoreKr(reqString(body, "krId")));
      }

      return fail(404, "NOT_FOUND", "未知的接口路径");
    } catch (err) {
      return artifactFailure(err, subpath === "/kr-versions/simulate", startedAt);
    }
  };
}

export interface ArtifactHttpHandlerOptions extends ArtifactRouterOptions {
  /** Sandbox seam: replace the real peer-owner check (default: verified host owner peer only). */
  readonly authorizeWrite?: (req: IncomingMessage, peer?: WebServerPeerLike) => boolean;
  readonly allowLocalUnauthenticatedOwner?: boolean;
  /** Trusted data directory. The existing unified dispatcher supplies <dataRoot>/seed-media. */
  readonly dataRoot?: string;
}

export function createArtifactHttpHandler(
  options: ArtifactHttpHandlerOptions,
): (req: IncomingMessage, res: ServerResponse, peer?: WebServerPeerLike) => Promise<void> {
  const router = createArtifactRouter(options);
  const jsonHeaders = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  return async (req, res, peer) => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = typeof req.url === "string" && req.url.length > 0 ? req.url : "/";
    const startedAt = Date.now();
    let result: ArtifactRouteResult;
    try {
      let body: Record<string, unknown> | undefined;
      if (method === "POST") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          const message = parsed.status === 413 ? "请求内容过大，请缩短后重试" : "无法读取请求内容，请检查后重试";
          res.writeHead(parsed.status, jsonHeaders);
          res.end(JSON.stringify(makeEnvelope(false, null, { code: parsed.code, message }, startedAt)));
          return;
        }
        body = parsed.body;
      }
      const isOwner = options.authorizeWrite
        ? options.authorizeWrite(req, peer)
        : isVerifiedHumanOwner(peer, options.allowLocalUnauthenticatedOwner === true);
      const { pathname, query } = splitPath(url);
      if (pathname === `${SAMPLE1_API_PREFIX}/artifacts/blob`) {
        if (!isOwner || method !== "GET") {
          res.writeHead(isOwner ? 405 : 403, jsonHeaders);
          res.end(JSON.stringify(makeEnvelope(false, null, isOwner
            ? { code: "METHOD_NOT_ALLOWED", message: "该接口只支持读取" }
            : { code: "OWNER_REQUIRED", message: OWNER_REQUIRED_MESSAGE }, startedAt)));
          return;
        }
        const root = options.dataRoot ?? (options.mediaDir && basename(options.mediaDir) === "seed-media"
          ? dirname(options.mediaDir) : undefined);
        return await streamArtifactSnapshot(req, res, query, options.db, root);
      }
      const routed = router({ method, path: url, body, isOwner });
      result = routed instanceof Promise ? await routed : routed;
      if (result.kind === "json" && result.body.ok && pathname === `${SAMPLE1_API_PREFIX}/artifacts/from-presented-ref`) {
        const savedData = result.body.data as { deliveryId?: unknown } | null;
        if (savedData && typeof savedData.deliveryId === "string") {
          (res as unknown as { __w24ResourceKey?: string }).__w24ResourceKey = `delivery:${savedData.deliveryId}`;
        }
      }
    } catch (err) {
      result = artifactFailure(err, splitPath(url).pathname === `${SAMPLE1_API_PREFIX}/kr-versions/simulate`, startedAt);
    }
    if (result.kind === "json") {
      res.writeHead(result.status, jsonHeaders);
      res.end(JSON.stringify(result.body));
      return;
    }
    const rangeHeader = typeof req.headers?.range === "string" ? req.headers.range : undefined;
    const parsedRange = parseRangeHeader(rangeHeader, result.size);
    if (parsedRange === "invalid") {
      res.writeHead(416, { ...jsonHeaders, "content-range": `bytes */${result.size}` });
      res.end(JSON.stringify(makeEnvelope(false, null, { code: "RANGE_INVALID", message: "请求的字节范围无效" }, Date.now())));
      return;
    }
    const start = parsedRange ? parsedRange.start : 0;
    const end = parsedRange ? parsedRange.end : result.size - 1;
    const headers: Record<string, string | number> = {
      "content-type": result.contentType,
      "content-length": Math.max(0, end - start + 1),
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    if (parsedRange) headers["content-range"] = `bytes ${start}-${end}/${result.size}`;
    res.writeHead(parsedRange ? 206 : 200, headers);
    await new Promise<void>((resolveStream) => {
      const stream = createReadStream(result.filePath, { start, end });
      stream.on("error", () => resolveStream());
      stream.on("end", () => resolveStream());
      stream.pipe(res);
    });
  };
}

export interface RegisterArtifactRoutesOptions extends Partial<ArtifactRouterOptions> {
  readonly dataRoot?: string;
  readonly authorizeWrite?: (req: IncomingMessage, peer?: WebServerPeerLike) => boolean;
  readonly allowLocalUnauthenticatedOwner?: boolean;
}

/**
 * Mount all SAMPLE-1 V3 artifact routes on the host webServer (one prefix route).
 * Returns a disposer (noop when webServer/db is unavailable).
 */
export function registerArtifactRoutes(
  ctx: HostContextLike | Record<string, unknown>,
  options: RegisterArtifactRoutesOptions = {},
): () => void {
  const db = options.db;
  if (!db) return () => {};
  const webServer = safeService<WebServerLike>(ctx as HostContextLike, "webServer");
  if (!webServer || typeof webServer.register !== "function") return () => {};
  const handler = createArtifactHttpHandler({
    db,
    hostContext: options.hostContext ?? (ctx as HostContextLike),
    ...(options.mediaDir !== undefined ? { mediaDir: options.mediaDir } : {}),
    ...(options.dataRoot !== undefined ? { dataRoot: options.dataRoot } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.authorizeWrite !== undefined ? { authorizeWrite: options.authorizeWrite } : {}),
    ...(options.allowLocalUnauthenticatedOwner !== undefined
      ? { allowLocalUnauthenticatedOwner: options.allowLocalUnauthenticatedOwner }
      : {}),
  });
  const dispose = webServer.register({ kind: "prefix", path: SAMPLE1_API_PREFIX, handler });
  return () => {
    try {
      dispose();
    } catch {
      /* ignore */
    }
  };
}
