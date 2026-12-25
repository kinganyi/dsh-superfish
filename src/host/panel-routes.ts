/**
 * Host HTTP API router for `/superfish/api/*` on DSH `ctx.webServer` (`src/host/panel-routes.ts`).
 *
 * Thin modular dispatcher delegating to `governance-routes.ts` and the 9 domain modules under
 * `src/host/routes/*.ts` while enforcing unified security & contract invariants:
 *  - Strictly rejects `.` / `..` / `%2e` / `%2f` / `%5c` / `\` / null bytes BEFORE route dispatch.
 *  - Default-deny owner gate on ALL non-GET write endpoints, with an explicit minimal whitelist:
 *      * Token / HMAC-authenticated ingest: `POST /corpus/ingest`, `POST /corpus/im-webhook/:ch`
 *      * Strictly zero-DB-write read-only POST computations: `POST /delegation/plan`
 *  - When DSH supplies an authenticated `peer`, non-owner principals are also denied on all GETs except `/health`.
 *  - Unified JSON envelope `{ ok, data, error, meta: { ts, durationMs } }` + `cache-control: no-store`.
 *  - Accepts ONLY `EngineForPanel` (compile-time narrowed port).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { EngineForPanel } from "../domain/engine.ts";
import { tryHandleGovernanceRoute } from "./governance-routes.ts";
import { readPluginBuildInfo } from "./build-info.ts";
import { safeService, serviceSnapshot } from "./host-ctx.ts";
import {
  createRouteContext,
  DEFAULT_PANEL_API_PREFIX,
  envelope as buildEnvelope,
  isVerifiedHumanOwner,
  parseSafeSubpath,
  sendJson as sendJsonEnvelope,
  type ApiEnvelope,
  type PanelRequestHandler,
  type PanelRouteDeps,
  type RouteContext,
  type WebServerLike,
  type WebServerPeerLike,
} from "./route-helpers.ts";
import { tryHandleLibraryRoutes } from "./routes/library-routes.ts";
import { tryHandleHomeRoutes } from "./routes/home-routes.ts";
import { tryHandleCompanionSelfRoutes } from "./routes/companion-self-routes.ts";
import { tryHandleCompanionCoreMemoryRoutes } from "./routes/companion-core-memory-routes.ts";
import { tryHandleCompanionThreadSummaryRoutes } from "./routes/companion-thread-summary-routes.ts";
import { tryHandleCompanionSummaryCandidateRoutes } from "./routes/companion-summary-candidate-routes.ts";
import { tryHandleCompanionSelfSuggestionRoutes } from "./routes/companion-self-suggestion-routes.ts";
import { tryHandleCompanionToolCapabilitiesRoutes } from "./routes/companion-tool-capabilities-routes.ts";
import { tryHandleCompanionToolCarrierRoutes } from "./routes/companion-tool-carrier-routes.ts";
import { tryHandleCompanionSessionAlertsRoutes } from "./routes/companion-session-alerts-routes.ts";
import { tryHandleCompanionSessionOpenRoutes } from "./routes/companion-session-open-routes.ts";
import { tryHandleCompanionChangesRoutes } from "./routes/companion-changes-routes.ts";
import { tryHandleCompanionAutonomyRoutes } from "./routes/companion-autonomy-routes.ts";
import { tryHandleAttentionRoutes } from "./routes/attention-routes.ts";
import { tryHandleBotsFunctionsRoutes } from "./routes/bots-functions-routes.ts";
import { tryHandleCorpusIngestRoutes } from "./routes/corpus-ingest-routes.ts";
import { tryHandleCorpusStorageRoutes } from "./routes/corpus-storage-routes.ts";
import { tryHandleEvolutionAnalysisRoutes } from "./routes/evolution-analysis-routes.ts";
import { tryHandleMemoryVaultRoutes } from "./routes/memory-vault-routes.ts";
import { tryHandleProjectsKrRoutes } from "./routes/projects-kr-routes.ts";
import { tryHandleProjectsPatrolRoutes } from "./routes/projects-patrol-routes.ts";
import { tryHandleProjectsRoutes } from "./routes/projects-routes.ts";
import { tryHandleSessionsRoomsRoutes } from "./routes/sessions-rooms-routes.ts";
import { tryHandleSettingsExecutorsRoutes } from "./routes/settings-executors-routes.ts";
import { tryHandleStationsRoutes } from "./routes/stations-routes.ts";
import { tryHandleAvatarsRoutes } from "./routes/avatars-routes.ts";
import { listToolsSafe, type DshToolsServiceLike } from "./tool-presence.ts";
import { getOrCreateSampleV3Runtime, handleSampleV3Request } from "./routes/sample-v3-dispatch.ts";
import { handleN1ProjectRoutes, createN1TurnObserver } from "./routes/n1-project-routes.ts";
import { handleN1KnowledgeBotRoutes } from "./routes/n1-knowledge-bot-routes.ts";
import { handleN1FileStream } from "./routes/n1-file-stream.ts";

export {
  DEFAULT_PANEL_API_PREFIX,
  isVerifiedHumanOwner,
  parseSafeSubpath,
  type ApiEnvelope,
  type PanelRequestHandler,
  type PanelRouteDeps,
  type WebServerLike,
  type WebServerPeerLike,
};

// Strictly zero-side-effect read-only POST routes only.
// `/policies/evaluate` (may write `sf_audit`), `/inject/preview`, and `/push/evaluate`
// (writes `mem_push_log`) are deliberately EXCLUDED and enforced by the owner gate.
const READONLY_POST_PATHS: ReadonlySet<string> = new Set([
  "/delegation/plan",
]);

type DomainRouteHandler = (rctx: RouteContext) => Promise<boolean>;

const DOMAIN_ROUTES: readonly DomainRouteHandler[] = [
  handleN1FileStream,
  handleN1ProjectRoutes,
  handleN1KnowledgeBotRoutes,
  tryHandleLibraryRoutes,
  tryHandleCompanionSelfSuggestionRoutes,
  tryHandleCompanionSelfRoutes,
  tryHandleCompanionCoreMemoryRoutes,
  tryHandleCompanionSummaryCandidateRoutes,
  tryHandleCompanionThreadSummaryRoutes,
  tryHandleCompanionToolCapabilitiesRoutes,
  tryHandleCompanionToolCarrierRoutes,
  tryHandleCompanionSessionAlertsRoutes,
  tryHandleCompanionSessionOpenRoutes,
  tryHandleCompanionChangesRoutes,
  tryHandleCompanionAutonomyRoutes,
  tryHandleHomeRoutes,
  tryHandleGovernanceRoute,
  tryHandleProjectsKrRoutes,
  tryHandleProjectsPatrolRoutes,
  tryHandleProjectsRoutes,
  tryHandleSessionsRoomsRoutes,
  tryHandleBotsFunctionsRoutes,
  tryHandleStationsRoutes,
  tryHandleAvatarsRoutes,
  tryHandleMemoryVaultRoutes,
  tryHandleEvolutionAnalysisRoutes,
  tryHandleSettingsExecutorsRoutes,
  tryHandleAttentionRoutes,
  tryHandleCorpusStorageRoutes,
];

const FAST_DOCTOR_CACHE_TTL_MS = 15_000;
/**
 * v2.6: `/health` re-enumerated every host tool (`tools.getAll()`) on each poll. A 30 s TTL keyed by
 * the live `ToolsService` instance keeps the reading honest (a re-mounted service is a new object ⇒
 * new key ⇒ immediate re-probe) while removing the repeated enumeration from the hot path.
 */
const TOOLS_PROBE_CACHE_TTL_MS = 30_000;

const n1TurnObserverBoundDeps = new WeakSet<object>();

export function createPanelRequestHandler(deps: PanelRouteDeps): PanelRequestHandler {
  // Stage N1: bind outcome follow turn-end observer once per route dependency container (auto-disposed with ctx).
  if (deps !== null && typeof deps === "object" && !n1TurnObserverBoundDeps.has(deps)) {
    n1TurnObserverBoundDeps.add(deps);
    try {
      const ctx = deps.ctx as unknown as { on?: (ev: string, fn: (...args: unknown[]) => unknown, opts?: { global?: boolean }) => unknown };
      ctx.on?.("session/event", createN1TurnObserver(deps) as (...args: unknown[]) => unknown, { global: true });
    } catch {
      // Observer registration must never break panel HTTP server boot (e.g. minimal test doubles).
    }
  }
  const allowLocalOwner = deps.allowUnauthenticatedLocalOwner === true;
  type DoctorRunResult = ReturnType<EngineForPanel["runDoctor"]>;
  let inFlightVerifyChainDoctor: Promise<DoctorRunResult> | null = null;
  let inFlightFastDoctor: Promise<DoctorRunResult> | null = null;
  let fastDoctorCache: { readonly expiresAt: number; readonly result: DoctorRunResult } | null = null;
  type ToolsProbeSummary = {
    readonly state: string;
    readonly count: number;
    readonly reason: string | null;
  };
  /** Per-`ToolsService` micro-cache (`WeakMap` ⇒ zero cross-test contamination, zero leaks). */
  const toolsProbeCache = new WeakMap<
    object,
    { readonly expiresAt: number; readonly probe: ToolsProbeSummary }
  >();

  /**
   * v2.6 `/health` tools probe: a 30 s TTL micro-cache per `ToolsService` instance. Only healthy
   * readings are cached — an `unavailable`/`error` state is re-probed every time so a late-registered
   * or recovering tool registry is reported the instant it comes back.
   */
  const readToolsProbe = (toolsSvc: DshToolsServiceLike | null): ToolsProbeSummary => {
    const cacheable = toolsSvc !== null && typeof toolsSvc === "object";
    if (cacheable) {
      const cached = toolsProbeCache.get(toolsSvc as object);
      if (cached && cached.expiresAt > Date.now()) return cached.probe;
    }
    const probe = listToolsSafe(toolsSvc);
    const summary: ToolsProbeSummary = {
      state: probe.state,
      count: probe.tools.length,
      reason: probe.reason ?? null,
    };
    if (cacheable && summary.state === "ok") {
      toolsProbeCache.set(toolsSvc as object, {
        expiresAt: Date.now() + TOOLS_PROBE_CACHE_TTL_MS,
        probe: summary,
      });
    }
    return summary;
  };

  return async (req: IncomingMessage, res: ServerResponse, peer?: WebServerPeerLike): Promise<void> => {
    const startedMs = Date.now();
    // v2.6 UI-priority: tell the backfill scheduler a human is interacting with the panel.
    if (typeof deps.onPanelActivity === "function") {
      try {
        deps.onPanelActivity();
      } catch {
        // A UI-priority hint must never break request handling.
      }
    }
    const method = (req.method ?? "GET").toUpperCase();
    const parsed = parseSafeSubpath(req.url ?? "", deps.prefix);
    const isOwner = isVerifiedHumanOwner(peer, allowLocalOwner);

    if (!parsed.ok) {
      sendJsonEnvelope(
        res,
        400,
        buildEnvelope(startedMs, false, null, { code: parsed.code, message: parsed.message }),
      );
      return;
    }

    const rctx = createRouteContext({
      req,
      res,
      peer,
      method,
      subpath: parsed.subpath,
      seg: parsed.segments,
      sp: parsed.searchParams,
      isOwner,
      startedMs,
      deps,
    });

    try {
      // ── M0 Core Diagnostics (/health — exempt from peer gate) ─────────────
      if (method === "GET" && parsed.subpath === "/health") {
        const result = deps.engine.getHealth();
        if (!result.ok) {
          rctx.sendJson(500, false, null, { code: result.code, message: result.message });
          return;
        }
        const toolsSvc = safeService<DshToolsServiceLike>(deps.ctx, "tools");
        const toolsProbe = readToolsProbe(toolsSvc);
        // Plugin/build identity is read from lib/build-stamp.json; `edition` above remains the
        // storage schema edition and is never presented as the plugin version.
        const build = readPluginBuildInfo();
        rctx.sendJson(200, true, {
          ...result.data,
          pluginVersion: build.packageVersion,
          build,
          hostServices: serviceSnapshot(deps.ctx),
          toolsProbe,
        }, null);
        return;
      }

      // ── External Token / Webhook Ingest (Bearer / HMAC auth; mounted before owner gate) ──
      if (await tryHandleCorpusIngestRoutes(rctx)) {
        return;
      }

      // ── Defense-in-depth peer gate: whenever DSH supplies `peer`, non-owners are denied on all routes ──
      if (peer !== undefined && !isOwner) {
        rctx.denyOwnerRequired();
        return;
      }

      // ── Gate-Sample 3.0 unified /v3 dispatch (sample 3 -> sample 2 -> sample 1) ─────────
      // All three sample backends share the one `/superfish/api/v3` prefix which can only be
      // registered once; this branch is their only entry. The dispatcher never writes seeds.
      if (parsed.subpath === "/v3" || parsed.subpath.startsWith("/v3/")) {
        const v3db = deps.controlDb;
        const v3dataDir = deps.dataDir;
        if (!v3db || !v3dataDir) {
          rctx.sendJson(503, false, null, { code: "V3_UNAVAILABLE", message: "3.0 样板路由暂不可用" });
          return;
        }
        const v3runtime = getOrCreateSampleV3Runtime({
          db: v3db,
          dataDir: v3dataDir,
          allowLocalUnauthenticatedOwner: allowLocalOwner,
        });
        await handleSampleV3Request(v3runtime, rctx);
        return;
      }

      // ── Default-deny non-GET write gate (closes all write routes even when `peer === undefined`) ──
      if (method !== "GET" && !isOwner && !(method === "POST" && READONLY_POST_PATHS.has(parsed.subpath))) {
        rctx.denyOwnerRequired();
        return;
      }

      // ── M0 Core Read Routes ──────────────────────────────────────────────
      if (method === "GET" && parsed.subpath === "/overview") {
        await rctx.respondDomain(deps.engine.getOverview());
        return;
      }

      if (method === "GET" && parsed.subpath === "/doctor") {
        const verifyChain = rctx.sp.get("verifyChain") === "1";
        const fast = !verifyChain && rctx.sp.get("fast") === "1";
        if (verifyChain) {
          if (!inFlightVerifyChainDoctor) {
            inFlightVerifyChainDoctor = new Promise<DoctorRunResult>((resolve) => {
              setImmediate(() => {
                const res = deps.engine.runDoctor({ verifyEventChain: true });
                fastDoctorCache = null;
                resolve(res);
              });
            }).finally(() => {
              inFlightVerifyChainDoctor = null;
            });
          }
          await rctx.respondDomain(await inFlightVerifyChainDoctor);
          return;
        }
        if (fast) {
          if (fastDoctorCache && fastDoctorCache.expiresAt > Date.now()) {
            await rctx.respondDomain(fastDoctorCache.result);
            return;
          }
          if (!inFlightFastDoctor) {
            inFlightFastDoctor = new Promise<DoctorRunResult>((resolve) => {
              setImmediate(() => {
                const res = deps.engine.runDoctor({ verifyEventChain: false, fast: true });
                if (res.ok) {
                  fastDoctorCache = { expiresAt: Date.now() + FAST_DOCTOR_CACHE_TTL_MS, result: res };
                }
                resolve(res);
              });
            }).finally(() => {
              inFlightFastDoctor = null;
            });
          }
          await rctx.respondDomain(await inFlightFastDoctor);
          return;
        }
        fastDoctorCache = null;
        await rctx.respondDomain(deps.engine.runDoctor({ verifyEventChain: false }));
        return;
      }

      if (method === "GET" && parsed.subpath === "/bots/brief") {
        await rctx.respondDomain(deps.engine.listBotsBrief());
        return;
      }

      // ── Domain Route Dispatch ────────────────────────────────────────────
      for (const handle of DOMAIN_ROUTES) {
        if (await handle(rctx)) {
          return;
        }
      }

      rctx.sendJson(404, false, null, {
        code: "NOT_FOUND",
        message: `Unknown SuperFish route: ${method} ${parsed.subpath}`,
      });
    } catch (err) {
      rctx.sendJson(500, false, null, {
        code: "INTERNAL_ERROR",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };
}

export function installPanelRoutes(
  deps: PanelRouteDeps & { readonly handler?: PanelRequestHandler },
): () => void {
  const webServer = safeService<WebServerLike>(deps.ctx, "webServer");
  if (!webServer || typeof webServer.register !== "function") {
    return () => {};
  }
  const handler = deps.handler ?? createPanelRequestHandler(deps);
  return webServer.register({
    kind: "prefix",
    path: deps.prefix.replace(/\/+$/, ""),
    handler,
  });
}
