/**
 * Sample 3 unified route export (SAMPLE-3 API contract v1, prefix /superfish/api/v3).
 *
 * PM integration (one line):
 *   import { registerSample3AllRoutes } from "./routes/one-self-routes.ts";
 *   const offSample3 = registerSample3AllRoutes(ctx, { db: controlDb, dataDir: dataDir });
 *   ctx.effect?.(() => offSample3);
 *
 * Also exported: `handleSample3Api(req, res, rctx)` for a panel-dispatch style host:
 * attach the runtime to the RouteContext (`(rctx as any).sample3Runtime = runtime`) or
 * simply call `handleSample3Api(rctx)` after building the shared RouteContext.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { ensureSelfAndOnboardingSchema } from "../../storage/onboarding-store.ts";
import { createSample3Runtime, type Sample3Runtime, type Sample3RuntimeOptions } from "../../app/one-self/runtime.ts";
import { seedOneSelfPreview } from "../../app/one-self/seed.ts";
import { seedSyntheticOnboardingFiles } from "../../app/onboarding/seed-preview.ts";
import { OneSelfError } from "../../app/one-self/service.ts";
import {
  createRouteContext,
  isVerifiedHumanOwner,
  readVerifiedOwnerContext,
  type PanelRouteDeps,
  type RouteContext,
  type WebServerLike,
  type WebServerPeerLike,
} from "../route-helpers.ts";
import { tryHandleOnboardingRoute } from "./onboarding-routes.ts";
import { tryHandleKbIngestRoute } from "./kb-ingest-routes.ts";

export { ensureSelfAndOnboardingSchema } from "../../storage/onboarding-store.ts";

export const SAMPLE3_API_PREFIX = "/superfish/api/v3";
const seededPreview = new WeakMap<SqlDatabase, string>();
const issuedOwners = new WeakSet<Sample3Attribution>();

export interface Sample3RouteOptions extends Partial<Sample3RuntimeOptions> {
  readonly allowLocalUnauthenticatedOwner?: boolean;
}

export interface Sample3SeedResult {
  readonly inboxSeeded: number;
  readonly pinnedSeeded: number;
  readonly rootDir: string;
  readonly workspaceDirCount: number;
  readonly sessionFileCount: number;
  readonly subagentSessionCount: number;
  readonly loopSessionCount: number;
  readonly mainSessionCount: number;
}

/** Seed both One Self inbox/pinned data and the isolated synthetic onboarding tree. */
export function seedSample3Preview(db: SqlDatabase, dataDir: string): Sample3SeedResult {
  ensureSelfAndOnboardingSchema(db);
  const one = seedOneSelfPreview(db);
  const files = seedSyntheticOnboardingFiles(dataDir);
  seededPreview.set(db, dataDir);
  return { ...one, ...files };
}

export interface Sample3Attribution {
  readonly actor: string;
  readonly onBehalfOf: string;
  readonly recordedBy: string;
  readonly delegationRef: string;
}

/** Build the four-slot attribution from the requireOwner()-verified RouteContext. */
export function sample3Attribution(rctx: RouteContext, delegationSuffix: string): Sample3Attribution {
  const verified = readVerifiedOwnerContext(rctx);
  const principal = verified?.principalId && verified.principalId.trim().length > 0 ? verified.principalId : "owner";
  return {
    actor: principal,
    onBehalfOf: "human:owner",
    recordedBy: "panel:http",
    delegationRef: `owner_panel:${delegationSuffix}`,
  };
}

function parseBool(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function str(value: unknown): string { return typeof value === "string" ? value : ""; }

function homeOwner(runtime: Sample3Runtime, rctx: RouteContext, purpose: string) {
  if (!runtime.preview && !readVerifiedOwnerContext(rctx)) throw new OneSelfError("OWNER_REQUIRED", "请本人确认。", 403);
  const owner = Object.freeze(sample3Attribution(rctx, purpose));
  issuedOwners.add(owner);
  return owner;
}

async function readBody(rctx: RouteContext): Promise<Record<string, unknown> | null> {
  const parsed = await rctx.readJsonBodyOrReply();
  return parsed ? parsed.body : null;
}

/** One Self /home/* routes. Always owner-only. */
export async function tryHandleOneSelfRoute(runtime: Sample3Runtime, rctx: RouteContext): Promise<boolean> {
  const path = rctx.subpath.replace(/\/+$/, "") || "/";
  const isHome = path === "/home" || path.startsWith("/home/");
  if (!isHome) return false;
  if (!rctx.requireOwner()) return true;
  try {
    if (rctx.method === "GET") {
      const sp = rctx.sp;
      switch (path) {
        case "/home/overview": return sendOk(rctx, runtime.oneSelf.getOverview());
        case "/home/inbox": return sendOk(rctx, runtime.oneSelf.getInbox(sp.get("kind")));
        case "/home/chat": return sendOk(rctx, runtime.oneSelf.getChat(sp.get("turnId")));
        case "/home/chat/stream": {
          const afterN = Number(sp.get("after") ?? 0);
          return sendOk(rctx, runtime.oneSelf.readStream(str(sp.get("turnId")), Number.isFinite(afterN) && afterN >= 0 ? Math.floor(afterN) : 0));
        }
        case "/home/companion-bubble": return sendOk(rctx, runtime.oneSelf.getCompanionBubbleView());
        case "/home/portable-history": return sendOk(rctx, runtime.oneSelf.getPortableHistory(sp.get("q")));
        case "/home/portrait-manifest": return sendOk(rctx, runtime.oneSelf.getPortraitManifest());
        case "/home/producers": return sendOk(rctx, runtime.oneSelf.listProposals());
        default: return false;
      }
    }
    if (rctx.method !== "POST") return false;
    const body = await readBody(rctx);
    if (!body) return true;
    switch (path) {
      case "/home/inbox/decide": {
        const attribution = homeOwner(runtime, rctx, "home_inbox");
        return sendOk(rctx, runtime.oneSelf.decideInbox(str(body.itemId), str(body.action), attribution));
      }
      case "/home/chat": {
        const view = await runtime.oneSelf.postChat({
          message: str(body.message), attachments: body.attachments,
          stream: body.stream === true,
        });
        if (view.state === "failed" || view.state === "interrupted") {
          rctx.sendJson(502, false, view, { code: "MODEL_TURN_INCOMPLETE", message: "回复已中断，已保留收到的文字。" });
          return true;
        }
        return sendOk(rctx, view);
      }
      case "/home/chat/inline-decide": {
        const attribution = homeOwner(runtime, rctx, "home_inline");
        const result = await runtime.oneSelf.decideInlineCard(str(body.cardId ?? body.id), str(body.action), attribution);
        // Preview keeps the historical one-click sample behavior. Formal mode only records
        // approval; the separate execute endpoint must be called after a real host executor is bound.
        if (runtime.preview && result.status === "approved") {
          const executed = await runtime.oneSelf.executeInlineCard(result.cardId, attribution);
          if (!executed.ok) throw new OneSelfError("TOOL_EXECUTION_FAILED", executed.statusLabel, 502);
          return sendOk(rctx, { ...executed, status: "allowed_executed", messages: runtime.oneSelf.getChat(result.turnId).messages });
        }
        return sendOk(rctx, result);
      }
      case "/home/chat/inline-execute": {
        const attribution = homeOwner(runtime, rctx, "home_inline_execute");
        const result = await runtime.oneSelf.executeInlineCard(str(body.cardId ?? body.id), attribution);
        if (!result.ok) {
          rctx.sendJson(502, false, result, { code: "TOOL_EXECUTION_FAILED", message: result.statusLabel });
          return true;
        }
        return sendOk(rctx, result);
      }
      case "/home/companion-bubble/send":
        return sendOk(rctx, await runtime.oneSelf.sendCompanionBubble(str(body.text)));
      case "/home/companion-bubble/settings":
        return sendOk(rctx, runtime.oneSelf.setBubbleSettings({ keepMainChatClean: body.keepMainChatClean, recordToMemory: body.recordToMemory }));
      case "/home/portable-history/merge-to-main": {
        if (body.messageIds !== undefined && !Array.isArray(body.messageIds)) {
          throw new OneSelfError("PORTABLE_MERGE_IDS_INVALID", "messageIds 必须是数组。", 400);
        }
        const messageIds = Array.isArray(body.messageIds)
          ? body.messageIds.filter((id): id is string => typeof id === "string") : undefined;
        return sendOk(rctx, runtime.oneSelf.mergePortableToMain(messageIds !== undefined ? { messageIds } : undefined));
      }
      case "/home/producers/reflect":
        return sendOk(rctx, runtime.oneSelf.reflect({ quote: body.quote, message: body.message, messageId: body.messageId }));
      case "/home/producers/decide": {
        const attribution = homeOwner(runtime, rctx, "home_producer");
        return sendOk(rctx, runtime.oneSelf.decideProposal(str(body.proposalId), str(body.action), body.editedText, attribution));
      }
      case "/home/producers/generate": {
        homeOwner(runtime, rctx, "home_growth");
        const source = str(body.source);
        const growth = runtime.oneSelf;
        if (source === "corpus_reflection") return sendOk(rctx, growth.generateFromCorpusReflection());
        if (source === "knowledge_distillation") return sendOk(rctx, growth.generateFromKnowledgeDistillation());
        if (source === "project_review") return sendOk(rctx, growth.generateFromProjectReview());
        if (source === "all") return sendOk(rctx, growth.generateAllSources());
        throw new OneSelfError("GROWTH_SOURCE_INVALID", "成长来源无效。");
      }
      default: return false;
    }
  } catch (err) {
    if (err instanceof OneSelfError) { rctx.sendJson(err.status, false, null, { code: err.code, message: err.message }); return true; }
    rctx.sendJson(500, false, null, { code: "ONE_SELF_INTERNAL", message: "主页服务暂时没有完成这次操作。" });
    return true;
  }
}

function sendOk(rctx: RouteContext, data: unknown): true {
  rctx.sendJson(200, true, data, null);
  return true;
}

/** Dispatcher for one RouteContext covering all sample-3 prefixes. */
export async function routeSample3Request(runtime: Sample3Runtime, rctx: RouteContext): Promise<boolean> {
  if (await tryHandleOneSelfRoute(runtime, rctx)) return true;
  if (await tryHandleOnboardingRoute(runtime, rctx)) return true;
  if (await tryHandleKbIngestRoute(runtime, rctx)) return true;
  return false;
}

let lastRuntime: Sample3Runtime | null = null;

export interface CreateSample3RuntimeArgs extends Sample3RouteOptions { readonly db: SqlDatabase; readonly dataDir: string; }

export function createSample3RuntimeForRoutes(options: CreateSample3RuntimeArgs): Sample3Runtime {
  const preview = (options.preview === undefined || options.preview === true) && seededPreview.get(options.db) === options.dataDir;
  const runtime = createSample3Runtime({ ...options, preview, verifyOwner: owner => issuedOwners.has(owner) });
  lastRuntime = runtime;
  return runtime;
}

function resolveWebServer(ctx: unknown): WebServerLike | null {
  if (!ctx || typeof ctx !== "object") return null;
  const anyCtx = ctx as Record<string, unknown>;
  try {
    if (typeof anyCtx.get === "function") {
      const viaGet = (anyCtx.get as (name: string) => unknown)("webServer");
      if (viaGet) return viaGet as WebServerLike;
    }
  } catch { /* ignore */ }
  const direct = anyCtx.webServer ?? (anyCtx.deps as Record<string, unknown> | undefined)?.webServer;
  return (direct as WebServerLike | undefined) ?? null;
}

/**
 * Unified registration entry. Returns an unsubscribe/dispose function.
 * Options precedence: explicit options -> ctx fields (db/dataDir) when present.
 */
export function registerSample3AllRoutes(ctx: unknown, options: Sample3RouteOptions = {}): () => void {
  const anyCtx = (ctx ?? {}) as Record<string, unknown>;
  const db = options.db ?? (anyCtx.db as SqlDatabase | undefined) ?? ((anyCtx.deps as Record<string, unknown> | undefined)?.db as SqlDatabase | undefined);
  const dataDir = options.dataDir ?? (anyCtx.dataDir as string | undefined) ?? ((anyCtx.deps as Record<string, unknown> | undefined)?.dataDir as string | undefined);
  if (!db || !dataDir) {
    throw new TypeError("registerSample3AllRoutes requires options.db and options.dataDir");
  }
  const runtime = createSample3RuntimeForRoutes({
    ...options, db, dataDir, autoStart: options.autoStart !== false,
  });
  const webServer = resolveWebServer(ctx);
  if (!webServer || typeof webServer.register !== "function") {
    return () => { runtime.dispose(); };
  }
  const allowLocal = options.allowLocalUnauthenticatedOwner === true;
  const handler = async (req: IncomingMessage, res: ServerResponse, peer?: WebServerPeerLike): Promise<void> => {
    try {
      const url = new URL(String((req as unknown as { url?: string }).url ?? "/"), "http://127.0.0.1");
      const pathname = decodeURIComponent(url.pathname);
      const prefix = SAMPLE3_API_PREFIX;
      const subpath = pathname.startsWith(prefix) ? (pathname.slice(prefix.length) || "/") : pathname;
      const seg = subpath.split("/").filter((x) => x.length > 0);
      const rctx = createRouteContext({
        req, res, peer, method: String((req as { method?: string }).method ?? "GET"),
        subpath, seg, sp: url.searchParams,
        isOwner: isVerifiedHumanOwner(peer, allowLocal),
        startedMs: Date.now(),
        deps: { engine: {}, outbox: {} } as unknown as PanelRouteDeps,
      });
      const handled = await routeSample3Request(runtime, rctx);
      if (!handled) rctx.sendJson(404, false, null, { code: "NOT_FOUND", message: "Unknown sample-3 route" });
    } catch {
      try {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, data: null, error: { code: "SAMPLE3_INTERNAL", message: "sample-3 route failed" } }));
      } catch { /* connection already gone */ }
    }
  };
  const off = webServer.register({ kind: "prefix", path: SAMPLE3_API_PREFIX, handler });
  return () => { try { off(); } catch { /* ignore */ } runtime.dispose(); };
}

/** Contract aliases for a per-area registration style. */
export function registerOneSelfSampleRoutes(ctx: unknown, options: Sample3RouteOptions = {}): () => void {
  return registerSample3AllRoutes(ctx, options);
}

export function registerOnboardingSampleRoutes(ctx: unknown, options: Sample3RouteOptions = {}): () => void {
  return registerSample3AllRoutes(ctx, options);
}

/**
 * panel-dispatch compatibility: call with a built RouteContext after attaching the runtime.
 * Accepts either (rctx) or (req, res, rctx).
 */
export async function handleSample3Api(req: unknown, res?: unknown, rctx?: RouteContext): Promise<boolean> {
  let rc: RouteContext | undefined = rctx;
  if (!rc && req && typeof req === "object" && typeof (req as { subpath?: unknown }).subpath === "string") {
    rc = req as RouteContext;
  }
  if (!rc) return false;
  const runtime = (rc as unknown as { sample3Runtime?: Sample3Runtime }).sample3Runtime ?? lastRuntime;
  if (!runtime) return false;
  try { return await routeSample3Request(runtime, rc); }
  catch { return false; }
}
