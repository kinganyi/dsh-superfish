/**
 * Gate-Sample unified `/superfish/api/v3` dispatcher.
 *
 * The host `webServer.register` rejects duplicate (kind, path) registrations, so the three
 * sample backends must never register their own prefix. This module is called from
 * `createPanelRequestHandler` (after the owner gate) for any `/v3` subpath and owns the one
 * shared dispatch path:
 *   1. preview whitelist assets + local preview feedback (Gate-Sample only)
 *   2. sample 3 (One Self / onboarding / ingest) — `routeSample3Request` boolean miss -> next
 *   3. sample 2 (forward / steering / runtime options / quick-create) — boolean miss -> next
 *   4. sample 1 (artifact review) — full HTTP handler; by construction it owns the rest of
 *      the `/superfish/api/v3` namespace and returns its own JSON 404 for unknown paths.
 *
 * The unified handler only runs idempotent `ensure...Schema` (CREATE TABLE IF NOT EXISTS)
 * work. It NEVER writes any demo seed: seeds live exclusively in `scripts/seed-3.0-preview.mjs`
 * and only ever target an isolated `project-library-*` directory.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FINAL_PORTRAIT_ASSET_MAP,
  findAllowedFinalAsset,
} from "../../client/agent/home/portrait/assets/manifest.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { ensureArtifactSampleSchema } from "../../storage/artifact-store.ts";
import { ensureSample2Schema } from "../../storage/placement-store.ts";
import { ensureSelfAndOnboardingSchema } from "../../storage/onboarding-store.ts";
import { createArtifactHttpHandler } from "./artifact-routes.ts";
import type { HostContextLike } from "../host-ctx.ts";
import { createSample2Backend, type Sample2BackendHandle } from "./forward-routes.ts";
import { handleWaveBKernelsRequest } from "./waveb-kernel-dispatch.ts";
import { createSample3RuntimeForRoutes, routeSample3Request } from "./one-self-routes.ts";
import type { Sample3Runtime } from "../../app/one-self/runtime.ts";
import type { EvolutionPort, GrowthSourcePorts, ModelPort, ToolExecutePort } from "../../app/one-self/service.ts";
import type { OnboardingProjectPort } from "../../app/onboarding/project-port.ts";
import type { IngestServiceOptions } from "../../app/onboarding/ingest-runner.ts";
import type { RouteContext, WebServerPeerLike } from "../route-helpers.ts";

export const SAMPLE_V3_PREFIX = "/superfish/api/v3" as const;
export const SAMPLE_V3_SUBPATH = "/v3" as const;

/** Fixed preview-asset whitelist: an exact name -> content-type map. Never accept anything else. */
export const PREVIEW_ASSET_TYPES: Readonly<Record<string, string>> = Object.freeze({
  "m1-full.png": "image/png",
  "m1-chibi.png": "image/png",
  "m3-home-bg.png": "image/png",
  "m4-onboarding.png": "image/png",
  "m4-onboarding-fade.png": "image/png",
  "logo-golden-whale.svg": "image/svg+xml",
  "logo-golden-whale.png": "image/png",
});

/** The only feedback choice keys the local preview workbench may persist. */
export const PREVIEW_FEEDBACK_KEYS = Object.freeze([
  "portraitMainRole",
  "m4IllustrationVariant",
  "sample1VisualPreset",
  "sample1FeedbackNote",
] as const);

export interface SampleV3RuntimeOptions {
  readonly db: SqlDatabase;
  readonly dataDir: string;
  readonly previewAssetsDir?: string;
  readonly allowLocalUnauthenticatedOwner?: boolean;
  readonly hostContext?: HostContextLike;
  readonly now?: () => string;
  readonly realSessionsRoot?: string;
  /** Wave 2 W1-D production ports (host-wired only; never sourced from an HTTP request body). */
  readonly modelPort?: ModelPort;
  readonly toolExecutePort?: ToolExecutePort;
  readonly evolutionPort?: EvolutionPort;
  readonly growthSources?: GrowthSourcePorts;
  readonly projectPort?: OnboardingProjectPort;
  readonly directoryHandles?: IngestServiceOptions["directoryHandles"];
  readonly ingestPorts?: IngestServiceOptions["ingestPorts"];
}

export interface SampleV3Runtime {
  readonly db: SqlDatabase;
  readonly dataDir: string;
  readonly previewAssetsDir: string;
  readonly sample1Handler: (req: IncomingMessage, res: ServerResponse, peer?: WebServerPeerLike) => Promise<void>;
  readonly sample2: Sample2BackendHandle;
  readonly sample3: Sample3Runtime;
  dispose(): void;
}

const runtimeByDb = new WeakMap<SqlDatabase, SampleV3Runtime>();
/** Whether the runtime was built with a model port (O2 cache-refresh evidence). */
const runtimeHasModelPort = new WeakMap<SampleV3Runtime, boolean>();

/**
 * One shared sample-v3 runtime per control DB instance: idempotent schema bootstrap +
 * the three sample runtimes/handlers. No seed data is ever written here.
 */
export function getOrCreateSampleV3Runtime(options: SampleV3RuntimeOptions): SampleV3Runtime {
  let cached = runtimeByDb.get(options.db);
  if (cached) {
    // O2: the first /v3 request can arrive before the lazy `llm` service is mounted. A runtime
    // built without a modelPort must not pin the home chat to MODEL_NOT_CONFIGURED forever;
    // when a later request can supply one, dispose the old instance and rebuild synchronously
    // (this factory is fully sync, so concurrent first creation cannot interleave).
    if (options.modelPort !== undefined && runtimeHasModelPort.get(cached) !== true) {
      try { cached.dispose(); } catch { /* ignore */ }
      runtimeByDb.delete(options.db);
      cached = undefined;
    } else {
      return cached;
    }
  }

  ensureArtifactSampleSchema(options.db);
  ensureSample2Schema(options.db);
  ensureSelfAndOnboardingSchema(options.db);

  const previewAssetsDir = options.previewAssetsDir ?? join(options.dataDir, "preview-assets");
  const now = options.now;
  const sample1Handler = createArtifactHttpHandler({
    db: options.db,
    mediaDir: join(options.dataDir, "seed-media"),
    allowLocalUnauthenticatedOwner: options.allowLocalUnauthenticatedOwner === true,
    ...(options.hostContext !== undefined ? { hostContext: options.hostContext } : {}),
    ...(now !== undefined ? { now } : {}),
  });
  const sample2 = createSample2Backend({
    db: options.db,
    autoInit: false,
    allowUnauthenticatedLocalOwner: options.allowLocalUnauthenticatedOwner === true,
    ...(now !== undefined ? { now } : {}),
  });
  const sample3 = createSample3RuntimeForRoutes({
    db: options.db,
    dataDir: options.dataDir,
    autoStart: true,
    ...(now !== undefined ? { now } : {}),
    ...(options.realSessionsRoot !== undefined ? { realSessionsRoot: options.realSessionsRoot } : {}),
    ...(options.modelPort !== undefined ? { modelPort: options.modelPort } : {}),
    ...(options.toolExecutePort !== undefined ? { toolExecutePort: options.toolExecutePort } : {}),
    ...(options.evolutionPort !== undefined ? { evolutionPort: options.evolutionPort } : {}),
    ...(options.growthSources !== undefined ? { growthSources: options.growthSources } : {}),
    ...(options.projectPort !== undefined ? { projectPort: options.projectPort } : {}),
    ...(options.directoryHandles !== undefined ? { directoryHandles: options.directoryHandles } : {}),
    ...(options.ingestPorts !== undefined ? { ingestPorts: options.ingestPorts } : {}),
  });

  const runtime: SampleV3Runtime = {
    db: options.db,
    dataDir: options.dataDir,
    previewAssetsDir,
    sample1Handler,
    sample2,
    sample3,
    dispose(): void {
      try {
        sample2.dispose();
      } catch {
        /* ignore close errors */
      }
      try {
        sample3.dispose();
      } catch {
        /* ignore close errors */
      }
      if (runtimeByDb.get(options.db)?.sample3 === sample3) runtimeByDb.delete(options.db);
    },
  };
  runtimeByDb.set(options.db, runtime);
  runtimeHasModelPort.set(runtime, options.modelPort !== undefined);
  return runtime;
}

export function getCachedSampleV3Runtime(db: SqlDatabase): SampleV3Runtime | undefined {
  return runtimeByDb.get(db);
}

export function disposeSampleV3Runtime(db: SqlDatabase): void {
  const runtime = runtimeByDb.get(db);
  if (runtime) runtime.dispose();
}

function sendPreviewError(rctx: RouteContext, status: number, code: string, message: string): true {
  rctx.sendJson(status, false, null, { code, message });
  return true;
}

function previewFeedbackPath(runtime: SampleV3Runtime): string {
  return join(runtime.previewAssetsDir, "preview-feedback.json");
}

function readPreviewFeedback(runtime: SampleV3Runtime): Record<string, string> {
  try {
    const raw = readFileSync(previewFeedbackPath(runtime), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    }
  } catch {
    /* missing / unreadable file reads as an empty feedback map */
  }
  return {};
}

async function streamPreviewAsset(runtime: SampleV3Runtime, rctx: RouteContext, name: string): Promise<true> {
  const contentType = PREVIEW_ASSET_TYPES[name];
  if (contentType === undefined) return sendPreviewError(rctx, 404, "PREVIEW_ASSET_NOT_FOUND", "预览资产不存在");
  if (rctx.method !== "GET" && rctx.method !== "HEAD") {
    return sendPreviewError(rctx, 405, "METHOD_NOT_ALLOWED", "该接口只支持读取");
  }
  const filePath = join(runtime.previewAssetsDir, name);
  let size = -1;
  try {
    const st = statSync(filePath);
    if (st.isFile()) size = st.size;
  } catch {
    size = -1;
  }
  if (size < 0) return sendPreviewError(rctx, 404, "PREVIEW_ASSET_NOT_FOUND", "预览资产不存在");
  rctx.res.writeHead(200, {
    "content-type": contentType,
    "content-length": size,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  if (rctx.method === "HEAD") {
    rctx.res.end();
    return true;
  }
  await new Promise<void>((resolveStream) => {
    const stream = createReadStream(filePath);
    stream.on("error", () => resolveStream());
    stream.on("end", () => resolveStream());
    stream.pipe(rctx.res);
  });
  return true;
}

/**
 * Serve an owner-approved final art asset from the plugin bundle directory.
 * Strictly whitelist-only (`findAllowedFinalAsset`), plus explicit traversal/separator rejection.
 * Physical path resolution covers both built `lib/index.js` (`./portrait-assets/<file>`) and
 * vitest / TS source execution (`src/host/routes/` -> `src/client/agent/home/portrait/assets/`).
 */
async function streamFinalAsset(rctx: RouteContext, name: string): Promise<true> {
  if (!name || name.includes("..") || name.includes("/") || name.includes("\\") || name.includes("\0")) {
    return sendPreviewError(rctx, 404, "FINAL_ASSET_NOT_FOUND", "定稿资产不存在");
  }
  const entry = findAllowedFinalAsset(name);
  if (entry === undefined) {
    return sendPreviewError(rctx, 404, "FINAL_ASSET_NOT_FOUND", "定稿资产不存在");
  }
  if (rctx.method !== "GET" && rctx.method !== "HEAD") {
    return sendPreviewError(rctx, 405, "METHOD_NOT_ALLOWED", "该接口只支持读取");
  }
  // Resolve from `import.meta.url` filesystem directory via node:path (never global `new URL`,
  // which jsdom rewrites against its http base URL). Works in both built lib/index.js and src tests.
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const candidatePaths = [
    resolve(moduleDir, "portrait-assets", entry.file),
    resolve(moduleDir, "..", "..", "client", "agent", "home", "portrait", "assets", entry.file),
  ];
  let filePath = "";
  let size = -1;
  for (const p of candidatePaths) {
    try {
      const st = statSync(p);
      if (st.isFile() && st.size > 0) {
        filePath = p;
        size = st.size;
        break;
      }
    } catch {
      /* try next candidate location */
    }
  }
  if (!filePath || size <= 0) {
    return sendPreviewError(rctx, 404, "FINAL_ASSET_NOT_FOUND", "定稿资产不存在");
  }
  const contentType = entry.file.endsWith(".svg")
    ? "image/svg+xml"
    : entry.file.endsWith(".mp4")
      ? "video/mp4"
      : "image/webp";
  const baseHeaders: Record<string, string | number> = {
    "content-type": contentType,
    "cache-control": "public, max-age=300",
    "x-content-type-options": "nosniff",
    "accept-ranges": "bytes",
  };

  /** 解析单段 `Range: bytes=start-end` / `bytes=start-`（以及后缀式 `bytes=-N`）；非法或越界返回 null。 */
  const parseSingleByteRange = (header: string): { readonly start: number; readonly end: number } | null => {
    const match = /^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$/i.exec(header);
    if (!match) return null;
    const rawStart = match[1] ?? "";
    const rawEnd = match[2] ?? "";
    if (rawStart === "" && rawEnd === "") return null;
    if (rawStart === "") {
      const suffix = Number(rawEnd);
      if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
      return { start: Math.max(0, size - suffix), end: size - 1 };
    }
    const start = Number(rawStart);
    if (!Number.isSafeInteger(start) || start < 0 || start >= size) return null;
    if (rawEnd === "") return { start, end: size - 1 };
    const endRaw = Number(rawEnd);
    if (!Number.isSafeInteger(endRaw) || endRaw < start) return null;
    return { start, end: Math.min(endRaw, size - 1) };
  };

  /** 416：保留统一信封结构，并带 `content-range: bytes *\\/<size>`。 */
  const sendRangeNotSatisfiable = (): true => {
    const body = JSON.stringify({
      ok: false,
      data: null,
      error: { code: "RANGE_NOT_SATISFIABLE", message: "请求的字节范围无效" },
    });
    rctx.res.writeHead(416, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
      "content-range": `bytes */${size}`,
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    rctx.res.end(body);
    return true;
  };

  const rangeHeader = rctx.req.headers.range;
  const rawRange = Array.isArray(rangeHeader) ? rangeHeader.join(", ") : rangeHeader;
  if (rawRange === undefined || rawRange.trim() === "") {
    rctx.res.writeHead(200, {
      ...baseHeaders,
      "content-length": size,
    });
    if (rctx.method === "HEAD") {
      rctx.res.end();
      return true;
    }
    await new Promise<void>((resolveStream) => {
      const stream = createReadStream(filePath);
      stream.on("error", () => resolveStream());
      stream.on("end", () => resolveStream());
      stream.pipe(rctx.res);
    });
    return true;
  }

  const parsedRange = parseSingleByteRange(rawRange);
  if (parsedRange === null) return sendRangeNotSatisfiable();
  const { start, end } = parsedRange;
  const length = end - start + 1;
  rctx.res.writeHead(206, {
    ...baseHeaders,
    "content-length": length,
    "content-range": `bytes ${start}-${end}/${size}`,
  });
  if (rctx.method === "HEAD") {
    rctx.res.end();
    return true;
  }
  await new Promise<void>((resolveStream) => {
    const stream = createReadStream(filePath, { start, end });
    stream.on("error", () => resolveStream());
    stream.on("end", () => resolveStream());
    stream.pipe(rctx.res);
  });
  return true;
}

async function handlePreviewRoutes(runtime: SampleV3Runtime, rctx: RouteContext): Promise<boolean> {
  const subpath = rctx.subpath;
  if (subpath === "/v3/preview-assets" || subpath.startsWith("/v3/preview-assets/")) {
    const name = subpath === "/v3/preview-assets" ? "" : subpath.slice("/v3/preview-assets/".length);
    await streamPreviewAsset(runtime, rctx, name);
    return true;
  }
  if (subpath === "/v3/final-assets" || subpath.startsWith("/v3/final-assets/")) {
    const name = subpath === "/v3/final-assets" ? "" : subpath.slice("/v3/final-assets/".length);
    await streamFinalAsset(rctx, name);
    return true;
  }
  if (subpath === "/v3/preview-feedback") {
    if (rctx.method === "GET") {
      rctx.sendJson(200, true, readPreviewFeedback(runtime), null);
      return true;
    }
    if (rctx.method !== "POST") return sendPreviewError(rctx, 405, "METHOD_NOT_ALLOWED", "该接口只支持读取");
    if (rctx.isOwner !== true) return sendPreviewError(rctx, 403, "OWNER_REQUIRED", "需要宿主所有者授权后才能操作");
    const parsed = await rctx.readJsonBodyOrReply();
    if (parsed === null) return true;
    const body = parsed.body;
    const choiceKey = typeof body.choiceKey === "string" ? body.choiceKey : "";
    const optionValue = typeof body.optionValue === "string" ? body.optionValue : null;
    if (!(PREVIEW_FEEDBACK_KEYS as readonly string[]).includes(choiceKey)) {
      return sendPreviewError(rctx, 400, "PREVIEW_FEEDBACK_KEY_INVALID", "拍板选项标识不在允许范围内");
    }
    if (optionValue === null || optionValue.length > 500) {
      return sendPreviewError(rctx, 400, "PREVIEW_FEEDBACK_VALUE_INVALID", "拍板选项值必须是不超过 500 字的文本");
    }
    const feedback = readPreviewFeedback(runtime);
    feedback[choiceKey] = optionValue;
    try {
      if (!existsSync(runtime.previewAssetsDir)) mkdirSync(runtime.previewAssetsDir, { recursive: true });
      writeFileSync(previewFeedbackPath(runtime), `${JSON.stringify(feedback, null, 2)}\n`, "utf8");
    } catch {
      return sendPreviewError(rctx, 500, "PREVIEW_FEEDBACK_SAVE_FAILED", "本地拍板记录未能写入");
    }
    rctx.sendJson(200, true, { saved: true, feedback }, null);
    return true;
  }
  // Serve the two owner-approved final calm portrait assets (full:calm + chibi:calm).
  // Other moods intentionally omit their keys so <SelfPortrait> falls back to `${pose}:calm`.
  if (subpath === "/v3/home/portrait-manifest" && rctx.method === "GET") {
    rctx.sendJson(200, true, {
      assets: [
        { key: "full:calm", url: FINAL_PORTRAIT_ASSET_MAP["full:calm"], sourceType: "owner-created", alt: "超级肥鱼正比立绘（定稿）" },
        { key: "chibi:calm", url: FINAL_PORTRAIT_ASSET_MAP["chibi:calm"], sourceType: "owner-created", alt: "超级肥鱼Q版立绘（定稿）" },
      ],
    }, null);
    return true;
  }
  return false;
}

/**
 * Dispatch a `/superfish/api/v3/...` request from `createPanelRequestHandler` (whose subpath
 * includes the `/v3` segment). Order: preview whitelist -> sample 3 -> sample 2 -> sample 1.
 */
export async function handleSampleV3Request(runtime: SampleV3Runtime, rctx: RouteContext): Promise<boolean> {
  if (await handlePreviewRoutes(runtime, rctx)) return true;

  const strippedSubpath = rctx.subpath === "/v3" ? "/" : rctx.subpath.slice("/v3".length) || "/";
  const strippedSeg = rctx.seg.slice(1);

  // Sample 3 routes read rctx.subpath directly; use the same context object (so the
  // verified-owner WeakMap identity stays intact) with a temporarily stripped subpath view.
  const mutable = rctx as unknown as { subpath: string; seg: readonly string[] };
  const originalSubpath = mutable.subpath;
  const originalSeg = mutable.seg;
  let handled3 = false;
  try {
    mutable.subpath = strippedSubpath;
    mutable.seg = strippedSeg;
    handled3 = await routeSample3Request(runtime.sample3, rctx);
  } finally {
    mutable.subpath = originalSubpath;
    mutable.seg = originalSeg;
  }
  if (handled3) return true;

  // Sample 2 reads rctx.subpath/sp/isOwner/sendJson only: a shallow copy is enough and does
  // not depend on the owner-verification WeakMap.
  const rctxFor2 = { ...rctx, subpath: strippedSubpath, seg: strippedSeg } as RouteContext;
  if (await runtime.sample2.handleSample2Api(rctx.req, rctx.res, rctxFor2)) return true;

  // Sample 1 owns the remaining `/superfish/api/v3` namespace and always writes a response
  // (JSON envelope, a Range-capable media stream, or its own JSON 404).
  if (await handleWaveBKernelsRequest(runtime, rctx)) return true;

  await runtime.sample1Handler(rctx.req, rctx.res, rctx.peer);
  return true;
}
