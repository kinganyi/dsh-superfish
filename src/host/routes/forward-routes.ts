/**
 * Sample 2 Backend — three-level forward routes + the unified sample-2 backend registration.
 *
 * Unified exports (PM integration window picks either wiring):
 *   - `registerSample2BackendRoutes(ctx, options?): () => void`
 *       creates the backend handle, calls `ensureSample2Schema(db)` (+ `seedSample2Preview(db)`
 *       when autoSeed !== false), installs a `/superfish/api/v3` prefix route on `ctx.webServer`
 *       (when `mountPrefix !== false`) and makes the same backend reachable through the
 *       `handleSample2Api` compatibility dispatcher.
 *   - `handleSample2Api(req, res, rctx): Promise<boolean>` / `tryHandleSample2Routes(rctx)`
 *       for PM's one-line `DOMAIN_ROUTES` dispatch in `src/host/panel-routes.ts` (no edit here).
 *
 * Routes under `/superfish/api/v3` (contract `SAMPLE-2-API-CONTRACT.md`):
 *   GET  /context-card | GET /runtime-options | POST /context-card/assign-stream
 *   POST /runtime/preview-batch | POST /runtime/apply-batch
 *   POST /bots/quick-create | GET /bots/quick-create-status
 *   POST /forward | GET /forward-records
 *   GET  /steering-panel | POST /steering-panel/simulate-hop-block | POST /steering-panel/owner-resume
 *
 * Module ownership: only this file contains the aggregator; the route logic lives in the
 * sibling sample-2 route modules (runtime-options-routes.ts / orchestration-routes.ts /
 * bot-provisioning-routes.ts) and is imported here.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { QuickCreateStepKey } from "../../domain/bot-provisioning.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { ensureSample2Schema, seedSample2Preview } from "../../storage/placement-store.ts";
import { Sample2BotProvisioningService } from "../../storage/bot-provisioning-store.ts";
import { ForwardService, type ForwardOutcome } from "../../app/forward-service.ts";
import { envelope, isVerifiedHumanOwner, readJsonBody, sendJson, type RouteContext, type WebServerPeerLike } from "../route-helpers.ts";
import {
  sample2Error,
  sample2Ok,
  sample2OwnerRequired,
  sample2StatusForCode,
  type Sample2ApiRequest,
  type Sample2ApiResult,
} from "./runtime-options-routes.ts";
import { handleRuntimeOptionsRoutes } from "./runtime-options-routes.ts";
import { handleOrchestrationRoutes } from "./orchestration-routes.ts";
import { handleBotProvisioningRoutes } from "./bot-provisioning-routes.ts";

export const SAMPLE2_API_PREFIX = "/superfish/api/v3" as const;

export interface Sample2BackendOptions {
  /** The control SqlDatabase (usually `storage.controlDb`). Required for registration. */
  readonly db?: SqlDatabase;
  /** Prefix for direct webServer registration; defaults to `/superfish/api/v3`. */
  readonly prefix?: string;
  /** Preview-server local owner mode: when true, absent peer is treated as the local owner. */
  readonly allowUnauthenticatedLocalOwner?: boolean;
  /** Injectable clock (tests use a fixed one). */
  readonly now?: () => string;
  /** Sandbox delivery spy for explicit immediate `to_session` sends (never called for drafts). */
  readonly promptSession?: (input: { readonly sessionUid: string; readonly text: string; readonly requestId: string }) => void;
  /** Sandbox delivery spy for `to_peer` sends. */
  readonly deliverPeer?: (input: { readonly botId: string; readonly text: string; readonly requestId: string; readonly forwardId: string }) => void;
  /** Sandbox/test ONLY: force this quick-create step to fail (never read from HTTP body). */
  readonly failAtStep?: QuickCreateStepKey | null;
  /** Default true: call ensureSample2Schema + seedSample2Preview on creation. */
  readonly autoInit?: boolean;
  /** Default true: call `ctx.webServer.register` when registering via context. */
  readonly mountPrefix?: boolean;
}

export interface Sample2BackendHandle {
  readonly db: SqlDatabase;
  handleRequest(req: IncomingMessage, res: ServerResponse, peer?: WebServerPeerLike): Promise<void>;
  handleSample2Api(req: IncomingMessage, res: ServerResponse, rctx?: Partial<RouteContext>): Promise<boolean>;
  tryHandle(rctx: RouteContext): Promise<boolean>;
  dispose(): void;
}

/** Normalize any of the accepted prefixes to the route-relative form (`/context-card`). */
export function normalizeSample2Path(rawPath: string): string {
  let path = String(rawPath ?? "");
  const q = path.indexOf("?");
  if (q >= 0) path = path.slice(0, q);
  const h = path.indexOf("#");
  if (h >= 0) path = path.slice(0, h);
  for (const prefix of ["/superfish/api/v3", "/superfish/api", "/v3"]) {
    if (path === prefix) {
      path = "/";
      break;
    }
    if (path.startsWith(`${prefix}/`)) {
      path = path.slice(prefix.length);
      break;
    }
  }
  if (!path.startsWith("/")) path = `/${path}`;
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return path;
}

const SAMPLE2_KNOWN_PATHS: ReadonlySet<string> = new Set([
  "/context-card",
  "/context-card/assign-stream",
  "/runtime-options",
  "/runtime/preview-batch",
  "/runtime/apply-batch",
  "/bots/quick-create",
  "/bots/quick-create-status",
  "/forward",
  "/forward-records",
  "/steering-panel",
  "/steering-panel/simulate-hop-block",
  "/steering-panel/owner-resume",
]);

function fromForwardOutcome(outcome: ForwardOutcome): Sample2ApiResult {
  if (outcome.ok) return sample2Ok(outcome.data);
  return sample2Error(sample2StatusForCode(outcome.code), outcome.code, outcome.message);
}

function handleForwardRoutes(req: Sample2ApiRequest, service: ForwardService): Sample2ApiResult | null {
  if (req.method === "POST" && req.path === "/forward") {
    if (!req.isOwner) return sample2OwnerRequired();
    return fromForwardOutcome(service.submit(req.body ?? {}));
  }
  if (req.method === "GET" && req.path === "/forward-records") {
    const rawLimit = Number(req.search.get("limit") ?? "20");
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 20;
    const items = service.listRecords(limit);
    return sample2Ok({ items, total: items.length });
  }
  return null;
}

interface Sample2Core {
  readonly db: SqlDatabase;
  readonly now: () => string;
  readonly provisioning: Sample2BotProvisioningService;
  readonly forwarding: ForwardService;
}

function executeSample2Request(core: Sample2Core, req: Sample2ApiRequest): Sample2ApiResult | null {
  const runtimeOptions = handleRuntimeOptionsRoutes(req, core.db);
  if (runtimeOptions) return runtimeOptions;
  const orchestration = handleOrchestrationRoutes(req, core.db);
  if (orchestration) return orchestration;
  const provisioning = handleBotProvisioningRoutes(req, core.provisioning);
  if (provisioning) return provisioning;
  return handleForwardRoutes(req, core.forwarding);
}

function parseUrlParts(rawUrl: string): { readonly pathname: string; readonly search: URLSearchParams } {
  const q = rawUrl.indexOf("?");
  const pathname = q >= 0 ? rawUrl.slice(0, q) : rawUrl;
  const search = new URLSearchParams(q >= 0 ? rawUrl.slice(q + 1) : "");
  return { pathname, search };
}

function replyWithResult(
  res: ServerResponse,
  startedMs: number,
  result: Sample2ApiResult,
): void {
  sendJson(res, result.status, envelope(startedMs, result.ok, result.data, result.error));
}

/**
 * Create a self-contained sample-2 backend handle (no global state).
 * Always calls `ensureSample2Schema(db)`; seeds demo data unless `autoInit === false`.
 */
export function createSample2Backend(options: Sample2BackendOptions): Sample2BackendHandle {
  const db = options.db;
  if (!db) throw new Error("SAMPLE2_BACKEND_DB_REQUIRED: createSample2Backend requires options.db");
  if (options.autoInit !== false) {
    ensureSample2Schema(db);
    seedSample2Preview(db);
  }
  const now = options.now ?? (() => new Date().toISOString());
  const core: Sample2Core = {
    db,
    now,
    provisioning: new Sample2BotProvisioningService(db, { now, failAtStep: options.failAtStep ?? null }),
    forwarding: new ForwardService({
      db,
      now,
      promptSession: options.promptSession,
      deliverPeer: options.deliverPeer,
    }),
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse, peer?: WebServerPeerLike): Promise<void> => {
    const startedMs = Date.now();
    try {
      const rawUrl = String(req.url ?? "/");
      const { pathname, search } = parseUrlParts(rawUrl);
      const path = normalizeSample2Path(pathname);
      const method = String(req.method ?? "GET").toUpperCase();
      let body: Record<string, unknown> = {};
      if (method !== "GET" && method !== "HEAD") {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendJson(res, parsed.status, envelope(startedMs, false, null, { code: parsed.code, message: parsed.message }));
          return;
        }
        body = parsed.body;
      }
      const isOwner = isVerifiedHumanOwner(peer, options.allowUnauthenticatedLocalOwner === true);
      const result = executeSample2Request(core, { method, path, search, body, isOwner, now });
      if (!result) {
        sendJson(res, 404, envelope(startedMs, false, null, { code: "NOT_FOUND", message: `未知的样板2接口：${method} ${path}` }));
        return;
      }
      replyWithResult(res, startedMs, result);
    } catch (err) {
      sendJson(res, 500, envelope(startedMs, false, null, {
        code: "INTERNAL_ERROR",
        message: err instanceof Error ? err.message : String(err),
      }));
    }
  };

  const handleSample2Api = async (
    req: IncomingMessage,
    res: ServerResponse,
    rctx?: Partial<RouteContext>,
  ): Promise<boolean> => {
    const startedMs = Date.now();
    const rc = rctx as Record<string, unknown> | undefined;
    const method = String((rc && typeof rc.method === "string" ? rc.method : req.method) ?? "GET").toUpperCase();
    const rawPath = rc && typeof rc.subpath === "string"
      ? String(rc.subpath)
      : parseUrlParts(String(req.url ?? "/")).pathname;
    const path = normalizeSample2Path(rawPath);
    if (!SAMPLE2_KNOWN_PATHS.has(path)) return false;
    const search = rc && rc.sp instanceof URLSearchParams
      ? (rc.sp as URLSearchParams)
      : parseUrlParts(String(req.url ?? "/")).search;
    let body: Record<string, unknown> = {};
    if (method !== "GET" && method !== "HEAD") {
      const readOrReply = rc && typeof rc.readJsonBodyOrReply === "function"
        ? (rc.readJsonBodyOrReply as (maxBytes?: number) => Promise<{ readonly body: Record<string, unknown> } | null>)
        : null;
      if (readOrReply) {
        const parsed = await readOrReply();
        if (parsed === null) return true;
        body = parsed.body ?? {};
      } else {
        const parsed = await readJsonBody(req);
        if (!parsed.ok) {
          sendJson(res, parsed.status, envelope(startedMs, false, null, { code: parsed.code, message: parsed.message }));
          return true;
        }
        body = parsed.body;
      }
    }
    const isOwner =
      rc && typeof rc.isOwner === "boolean"
        ? (rc.isOwner as boolean)
        : isVerifiedHumanOwner((rc?.peer as WebServerPeerLike | undefined) ?? undefined, options.allowUnauthenticatedLocalOwner === true);
    const result = executeSample2Request(core, { method, path, search, body, isOwner, now });
    if (!result) return false;
    if (rc && typeof rc.sendJson === "function") {
      (rc.sendJson as (statusCode: number, ok: boolean, data: unknown, error: unknown) => void)(result.status, result.ok, result.data, result.error);
    } else {
      replyWithResult(res, startedMs, result);
    }
    return true;
  };

  const handle: Sample2BackendHandle = {
    db,
    handleRequest,
    handleSample2Api,
    tryHandle: (rctx: RouteContext) => handleSample2Api(rctx.req, rctx.res, rctx),
    dispose: () => {
      /* stateless besides sqlite handle owned by caller; nothing to dispose */
    },
  };
  return handle;
}

// ---------------------------------------------------------------------------
// Global wiring convenience (used when PM adds one line in host/index.ts)
// ---------------------------------------------------------------------------

let activeSample2Backend: Sample2BackendHandle | null = null;

function resolveDbFromContext(ctx: unknown): SqlDatabase | null {
  const c = ctx as Record<string, unknown> | null;
  if (!c) return null;
  const storage = c.storage as { controlDb?: SqlDatabase } | undefined;
  if (storage && storage.controlDb) return storage.controlDb;
  if (c.controlDb) return c.controlDb as SqlDatabase;
  if (c.db) return c.db as SqlDatabase;
  if (typeof c.get === "function") {
    try {
      const got = (c.get as (name: string) => unknown)("storage") as { controlDb?: SqlDatabase } | undefined;
      if (got && got.controlDb) return got.controlDb;
    } catch {
      /* ignore */
    }
  }
  return null;
}

function resolveWebServerFromContext(ctx: unknown): { register(route: Record<string, unknown>): () => void } | null {
  const c = ctx as Record<string, unknown> | null;
  if (!c) return null;
  try {
    if (typeof c.get === "function") {
      const got = (c.get as (name: string) => unknown)("webServer");
      if (got && typeof (got as { register?: unknown }).register === "function") {
        return got as { register(route: Record<string, unknown>): () => void };
      }
    }
  } catch {
    /* ignore */
  }
  if (c.webServer && typeof (c.webServer as { register?: unknown }).register === "function") {
    return c.webServer as { register(route: Record<string, unknown>): () => void };
  }
  return null;
}

/**
 * Unified registration entry (per SAMPLE-2 API contract).
 * `options.db` is required (or `ctx.storage.controlDb` when using a host context with storage).
 * Returns a disposer; calling it unregisters the prefix route and clears the global dispatcher.
 */
export function registerSample2BackendRoutes(ctx: unknown, options?: Sample2BackendOptions): () => void {
  const opts = options ?? {};
  const db = opts.db ?? resolveDbFromContext(ctx);
  if (!db) throw new Error("SAMPLE2_BACKEND_DB_REQUIRED: registerSample2BackendRoutes requires options.db");
  const backend = createSample2Backend({ ...opts, db });
  activeSample2Backend = backend;
  let unregister: (() => void) | null = null;
  if (opts.mountPrefix !== false) {
    const webServer = resolveWebServerFromContext(ctx);
    if (webServer && typeof webServer.register === "function") {
      unregister = webServer.register({
        kind: "prefix",
        path: opts.prefix ?? SAMPLE2_API_PREFIX,
        handler: backend.handleRequest,
      });
    }
  }
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    try {
      if (unregister) unregister();
    } catch {
      /* ignore disposer errors */
    }
    if (activeSample2Backend === backend) activeSample2Backend = null;
    backend.dispose();
  };
}

/** Compatibility dispatcher for `src/host/panel-routes.ts` DOMAIN_ROUTES one-line mounting. */
export async function handleSample2Api(
  req: IncomingMessage,
  res: ServerResponse,
  rctx?: Partial<RouteContext>,
): Promise<boolean> {
  if (!activeSample2Backend) return false;
  return activeSample2Backend.handleSample2Api(req, res, rctx);
}

/** Adapter whose signature matches `DomainRouteHandler` in panel-routes (rctx) => Promise<boolean>. */
export async function tryHandleSample2Routes(rctx: RouteContext): Promise<boolean> {
  if (!activeSample2Backend) return false;
  return activeSample2Backend.tryHandle(rctx);
}

export function getActiveSample2Backend(): Sample2BackendHandle | null {
  return activeSample2Backend;
}

export { ensureSample2Schema, seedSample2Preview };
