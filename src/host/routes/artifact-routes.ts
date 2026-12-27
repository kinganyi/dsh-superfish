/**
 * SAMPLE-1「成果到手：审片与验收台」V3 artifact review routes.
 *
 * All paths sit under `/superfish/api/v3` (SAMPLE-1-API-CONTRACT.md):
 *   GET  /project-overview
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
import { createReadStream } from "node:fs";
import { basename, dirname } from "node:path";
import { parseRangeHeader, streamArtifactSnapshot } from "./n1-file-stream.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { ArtifactApiError, ArtifactSampleService } from "../../app/artifacts/artifact-service.ts";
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

export type ArtifactRouter = (request: ArtifactRouteRequest) => ArtifactRouteResult;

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

export function createArtifactRouter(options: ArtifactRouterOptions): ArtifactRouter {
  const service = new ArtifactSampleService(options.db, { now: options.now, mediaDir: options.mediaDir });

  return (request: ArtifactRouteRequest): ArtifactRouteResult => {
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
        const parsedRef = parsePresentedRefUrl(actionUrl);
        if (!parsedRef.ok) return fail(400, parsedRef.code, parsedRef.message);
        const resolved = resolvePresentedRef(actionUrl);
        if (!resolved.ok) return fail(400, resolved.code, resolved.message);
        return json(200, {
          saved: true,
          kind: resolved.value.kind,
          sessionId: resolved.value.sessionId,
          seq: resolved.value.seq,
          index: resolved.value.index,
        });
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
      result = router({ method, path: url, body, isOwner });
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
