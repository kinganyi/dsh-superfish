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
import { tryHandleSelfDailySessionRoutes } from "./routes/self-daily-session-routes.ts";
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
import { tryHandleLoadingTipsRoutes } from "./routes/loading-tips-routes.ts";
import { tryHandleThemeColorsRoutes } from "./routes/theme-colors-routes.ts";
import { tryHandleStationsRoutes } from "./routes/stations-routes.ts";
import { tryHandleAgentLinkRoutes } from "./routes/agent-link-routes.ts";
import { tryHandleOnboardingPhase1GateRoutes } from "./routes/onboarding-phase1-gate.ts";
import { tryHandleOnboardingPhase1PreferencesRoutes } from "./routes/onboarding-phase1-preferences.ts";
import { handleOnboardingPhase1ProjectRoutes } from "./routes/onboarding-phase1-project.ts";
import { tryHandleOnboardingPhase1MemoryRoute } from "./routes/onboarding-phase1-memory.ts";
import { tryHandleAvatarsRoutes } from "./routes/avatars-routes.ts";
import { listToolsSafe, type DshToolsServiceLike } from "./tool-presence.ts";
import { getOrCreateSampleV3Runtime, handleSampleV3Request } from "./routes/sample-v3-dispatch.ts";
import { handleN1ProjectRoutes } from "./routes/n1-project-routes.ts";
import { handleN1KnowledgeBotRoutes } from "./routes/n1-knowledge-bot-routes.ts";
import { handleW3KnowledgeRoutes } from "./routes/w3-knowledge-routes.ts";
import { handleN1BotFunctionsRoutes } from "./routes/n1-bot-functions-routes.ts";
import { handleW3PartnerRoutes } from "./routes/w3-partner-routes.ts";
import { tryHandleW3StorageRoutes } from "./routes/w3-storage-routes.ts";
import { handleN1FileStream } from "./routes/n1-file-stream.ts";
import { handleN1ArtifactLedgerRoutes } from "./routes/n1-artifact-ledger-routes.ts";
import { handleSidebarRailRoutes } from "./routes/sidebar-rail-routes.ts";
import { CapabilityDescriber, type HostToolSchemaLike } from "../app/capabilities/capability-describer.ts";
import { BudgetReservationLedger } from "../app/capabilities/budget-reservation.ts";
import { TruthProjectionService } from "../app/truth/truth-projection-service.ts";
import { SfPathRegistry } from "../app/storage/sf-path-registry.ts";
import { MaterialPatrolService } from "../app/library/material-patrol-service.ts";
import { ForwardService, type ForwardDeliveryPort } from "../app/forward-service.ts";
import { createW24CapabilityRouteHandler } from "./routes/w24-capability-routes.ts";
import { createW24ForwardRouteHandler } from "./routes/w24-forward-routes.ts";
import { tryHandleW24TruthRoutes } from "./routes/w24-truth-routes.ts";
import { tryHandleW24PathRoutes } from "./routes/w24-path-routes.ts";
import { tryHandleW24LibraryPatrolRoutes } from "./routes/w24-library-patrol-routes.ts";
import { isW24SyncEventsRequest, tryHandleW24SyncRoutes } from "./routes/w24-sync-routes.ts";
import { getW24SyncHub, topicForWritePath } from "../app/sync/w24-sync-hub.ts";
import { setWaveBProvisioningPorts, type WaveBProvisioningPorts } from "./routes/waveb-kernel-dispatch.ts";
import { setArtifactHostContext } from "./routes/artifact-routes.ts";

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

/** W24 governance runtime (W2-B/W2-C): lazily built per PanelRouteDeps object (WeakMap, test isolation). */
interface W24GovRuntime {
  readonly capabilityHandler: (rctx: RouteContext) => Promise<boolean>;
  readonly forwardHandler: ((rctx: RouteContext) => Promise<boolean>) | null;
  readonly truth: TruthProjectionService | null;
  readonly registry: SfPathRegistry | null;
  readonly patrol: MaterialPatrolService | null;
}

function w24SubpathIs(subpath: string, prefix: string): boolean {
  return subpath === prefix || subpath.startsWith(`${prefix}/`);
}

/** W24 W2-A: the non-GET methods whose successful response is broadcast on the sync hub. */
const W24_SYNC_WRITE_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * W24 W2-A post-write broadcast: probe one write response by wrapping its writeHead/end.
 * On a 2xx response whose JSON envelope is not `ok:false`, publish the mapped sync topic once
 * through the process-wide hub (an in-memory append + waiter wake; synchronous, never awaits).
 */
export function installW24WriteBroadcast(res: ServerResponse, topic: string, resourceKey: string): void {
  const target = res as unknown as {
    writeHead?: (...args: unknown[]) => unknown;
    write?: (...args: unknown[]) => unknown;
    end?: (...args: unknown[]) => unknown;
    statusCode?: number;
  };
  const originalWriteHead = target.writeHead;
  const originalWrite = target.write;
  const originalEnd = target.end;
  if (typeof originalWriteHead !== "function" || typeof originalEnd !== "function") return;

  let status = 0;
  let businessOk: boolean | null = null;
  let fired = false;
  // Bounded probe buffer: enough for ordinary JSON envelopes split across res.write chunks,
  // never enough to buffer a streamed download (existing no-OOM property is preserved).
  const CAPTURE_LIMIT_BYTES = 128 * 1024;
  let captured = "";
  let capturedBytes = 0;
  let captureOverflow = false;
  const appendChunk = (chunk: unknown): void => {
    if (captureOverflow) return;
    let text: string;
    if (typeof chunk === "string") text = chunk;
    else if (Buffer.isBuffer(chunk)) text = chunk.toString("utf8");
    else if (chunk instanceof Uint8Array) text = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString("utf8");
    else return;
    capturedBytes += Buffer.byteLength(text);
    if (capturedBytes > CAPTURE_LIMIT_BYTES) {
      captureOverflow = true;
      captured = "";
      return;
    }
    captured += text;
  };

  target.writeHead = function (this: unknown, ...args: unknown[]): unknown {
    if (typeof args[0] === "number") status = args[0];
    return originalWriteHead.apply(this, args);
  };

  if (typeof originalWrite === "function") {
    target.write = function (this: unknown, ...args: unknown[]): unknown {
      try {
        appendChunk(args[0]);
      } catch {
        /* observation only: never disturb the response bytes or return value */
      }
      return originalWrite.apply(this, args);
    };
  }

  target.end = function (this: unknown, ...args: unknown[]): unknown {
    if (!fired) {
      if (businessOk === null) {
        try {
          appendChunk(args[0]);
          if (!captureOverflow && captured.length > 0) {
            const parsed = JSON.parse(captured) as { ok?: unknown } | null;
            if (parsed !== null && typeof parsed === "object" && parsed.ok === false) businessOk = false;
          }
        } catch {
          // A non-JSON response body has no business envelope: the HTTP status alone decides.
        }
      }
      const code = status || Number(target.statusCode) || 0;
      if (code >= 200 && code < 300 && businessOk !== false) {
        fired = true;
        try {
          const dynamicKey = (res as unknown as { __w24ResourceKey?: unknown }).__w24ResourceKey;
          getW24SyncHub().publish(topic, typeof dynamicKey === "string" && dynamicKey ? dynamicKey : resourceKey);
        } catch {
          // A broadcast must never break the response path.
        }
      }
    }
    return originalEnd.apply(this, args);
  };
}

async function tryHandleW24TruthDomainRoute(rctx: RouteContext): Promise<boolean> {
  if (!w24SubpathIs(rctx.subpath, "/n1/w24/truth")) return false;
  if (!rctx.requireOwner()) return true;
  const runtime = getW24GovRuntime(rctx.deps);
  if (!runtime.truth) {
    rctx.sendJson(503, false, null, { code: "W24_TRUTH_UNAVAILABLE", message: "统一真相服务暂不可用。" });
    return true;
  }
  return tryHandleW24TruthRoutes(rctx, { truth: runtime.truth });
}

async function tryHandleW24PathDomainRoute(rctx: RouteContext): Promise<boolean> {
  if (!w24SubpathIs(rctx.subpath, "/n1/w24/paths")) return false;
  if (!rctx.requireOwner()) return true;
  const runtime = getW24GovRuntime(rctx.deps);
  if (!runtime.registry) {
    rctx.sendJson(503, false, null, { code: "W24_PATH_UNAVAILABLE", message: "路径注册服务暂不可用。" });
    return true;
  }
  return tryHandleW24PathRoutes(rctx, { registry: runtime.registry });
}

async function tryHandleW24LibraryPatrolDomainRoute(rctx: RouteContext): Promise<boolean> {
  if (!w24SubpathIs(rctx.subpath, "/n1/w24/library-patrol")) return false;
  if (!rctx.requireOwner()) return true;
  const runtime = getW24GovRuntime(rctx.deps);
  if (!runtime.patrol) {
    rctx.sendJson(503, false, null, { code: "W24_PATROL_UNAVAILABLE", message: "资料巡检服务暂不可用。" });
    return true;
  }
  return tryHandleW24LibraryPatrolRoutes(rctx, { patrol: runtime.patrol });
}

const DOMAIN_ROUTES: readonly DomainRouteHandler[] = [
  tryHandleOnboardingPhase1GateRoutes,
  tryHandleOnboardingPhase1PreferencesRoutes,
  handleOnboardingPhase1ProjectRoutes,
  tryHandleOnboardingPhase1MemoryRoute,
  tryHandleW24TruthDomainRoute,
  tryHandleW24PathDomainRoute,
  tryHandleW24LibraryPatrolDomainRoute,
  handleN1FileStream,
  handleN1ArtifactLedgerRoutes,
  handleSidebarRailRoutes,
  handleN1ProjectRoutes,
  handleN1KnowledgeBotRoutes,
  handleW3KnowledgeRoutes,
  handleN1BotFunctionsRoutes,
  handleW3PartnerRoutes,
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
  tryHandleSelfDailySessionRoutes,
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
  tryHandleLoadingTipsRoutes,
  tryHandleSettingsExecutorsRoutes,
  tryHandleAttentionRoutes,
  tryHandleCorpusStorageRoutes,
  tryHandleW3StorageRoutes,
  tryHandleThemeColorsRoutes,
];

const FAST_DOCTOR_CACHE_TTL_MS = 15_000;
/**
 * v2.6: `/health` re-enumerated every host tool (`tools.getAll()`) on each poll. A 30 s TTL keyed by
 * the live `ToolsService` instance keeps the reading honest (a re-mounted service is a new object ⇒
 * new key ⇒ immediate re-probe) while removing the repeated enumeration from the hot path.
 */
const TOOLS_PROBE_CACHE_TTL_MS = 30_000;

export function createPanelRequestHandler(deps: PanelRouteDeps): PanelRequestHandler {
  const allowLocalOwner = deps.allowUnauthenticatedLocalOwner === true;
  try {
    if (deps.controlDb) setArtifactHostContext(deps.controlDb, deps.ctx);
  } catch { /* optional artifact host context */ }
  // W2-B partner provisioning: register the host's real three-stage provisioning ports for this
  // control DB. Absent a usable host, the saga keeps its explicit PROVISIONING_PORT_NOT_CONFIGURED
  // safe port (step fails → no fake success) instead of fabricating ids.
  try {
    const provisioningPorts = buildWaveBProvisioningPorts(deps);
    if (provisioningPorts && deps.controlDb) setWaveBProvisioningPorts(deps.controlDb, provisioningPorts);
  } catch {
    /* optional wiring: keep the safe unconfigured fallback */
  }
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

    // W24 W2-A: every successful non-GET write publishes its mapped sync topic (no polling).
    if (W24_SYNC_WRITE_METHODS.has(method)) {
      const w24Topic = topicForWritePath(method, parsed.subpath);
      if (w24Topic !== null) {
        try {
          installW24WriteBroadcast(res, w24Topic, parsed.subpath);
        } catch {
          // Broadcast installation is best-effort and must never block the request.
        }
      }
    }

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

      // ── W24 W2-A incremental sync long-poll (GET; before the /v3 sample dispatch) ──
      if (isW24SyncEventsRequest(rctx)) {
        await tryHandleW24SyncRoutes(rctx);
        return;
      }

      // ── Agent Link owner-only routes (`/agent-links/*`) ──
      // Non-`/agent-links` paths return false here and continue to the existing branches.
      if (await tryHandleAgentLinkRoutes(rctx, deps.agentLinkRoutes)) {
        return;
      }

      // ── Gate-Sample 3.0 unified /v3 dispatch (sample 3 -> sample 2 -> sample 1) ─────────
      // All three sample backends share the one `/superfish/api/v3` prefix which can only be
      // registered once; this branch is their only entry. The dispatcher never writes seeds.
      if (parsed.subpath === "/v3" || parsed.subpath.startsWith("/v3/")) {
        // W2-B owner-only governance routes also live under /v3 but are not sample backends.
        if (w24SubpathIs(parsed.subpath, "/v3/w24-capabilities")) {
          if (!rctx.requireOwner()) return;
          await getW24GovRuntime(deps).capabilityHandler(rctx);
          return;
        }
        if (w24SubpathIs(parsed.subpath, "/v3/w24-forward")) {
          if (!rctx.requireOwner()) return;
          const forwardHandler = getW24GovRuntime(deps).forwardHandler;
          if (!forwardHandler) {
            rctx.sendJson(503, false, null, { code: "W24_FORWARD_UNAVAILABLE", message: "异步转发服务暂不可用。" });
            return;
          }
          await forwardHandler(rctx);
          return;
        }
        const v3db = deps.controlDb;
        const v3dataDir = deps.dataDir;
        if (!v3db || !v3dataDir) {
          rctx.sendJson(503, false, null, { code: "V3_UNAVAILABLE", message: "3.0 样板路由暂不可用" });
          return;
        }
        const sample3Ports = typeof deps.sample3Ports === "function" ? deps.sample3Ports() : deps.sample3Ports;
        const v3runtime = getOrCreateSampleV3Runtime({
          db: v3db,
          dataDir: v3dataDir,
          allowLocalUnauthenticatedOwner: allowLocalOwner,
          hostContext: deps.ctx,
          ...(sample3Ports ?? {}),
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

// ── W24 governance runtime (W2-B capabilities/forward + W2-C truth/paths/library-patrol) ──
const w24GovRuntimeByDeps = new WeakMap<PanelRouteDeps, W24GovRuntime>();

/**
 * ForwardService's W2-B K7 `deliverPort`: hands the text to the existing host steering
 * `promptSession` path. Never reports a read receipt: only the host's own status is mapped.
 */
function buildW24ForwardDeliveryPort(deps: PanelRouteDeps): ForwardDeliveryPort {
  return async (input) => {
    const dispatcher = deps.steeringDispatcher;
    if (!dispatcher || typeof dispatcher.promptSession !== "function") {
      return { ok: false, error: "FORWARD_DELIVERY_PORT_NOT_CONFIGURED" };
    }
    try {
      let hostSessionId: string | null = null;
      let targetSessionUid: string | undefined;
      if (input.kind === "to_session") {
        const found = deps.engine.getSessionByUid(input.targetSessionUid ?? "");
        if (found.ok && found.data) hostSessionId = found.data.sessionId;
      } else if (input.kind === "to_peer") {
        const found = deps.engine.listSessionsByBot(input.targetBotId ?? "");
        const candidates = found.ok ? found.data.filter((s) => s.status === "active" || s.status === "idle") : [];
        // High-risk misdelivery guard: more than one live session for the same partner must be
        // resolved by an explicit human choice (to_session with the chosen uid), never guessed here.
        if (candidates.length > 1) return { ok: false, error: "FORWARD_TARGET_AMBIGUOUS" };
        const session = candidates[0];
        hostSessionId = session?.sessionId ?? null;
        targetSessionUid = session?.sessionUid ?? undefined;
      }
      if (!hostSessionId) return { ok: false, error: "FORWARD_TARGET_SESSION_NOT_FOUND" };
      // Last-instant re-check right before promptSession (command/self/old callers): a concurrent
      // rebind or switch to direct must fail here instead of delivering through the trimming path.
      if (typeof input.guard === "function") {
        const guardError = input.guard();
        if (guardError) return { ok: false, error: guardError };
      }
      const result = await dispatcher.promptSession({
        hostSessionId,
        text: input.text,
        mode: "queue",
        requestId: input.requestId,
      });
      if (!result.ok) return { ok: false, error: result.code || "FORWARD_DELIVERY_FAILED" };
      return {
        ok: true,
        status: result.status === "delivered" ? "delivered" : "queued",
        ...(targetSessionUid !== undefined ? { targetSessionUid } : {}),
      };
    } catch {
      return { ok: false, error: "FORWARD_DELIVERY_FAILED" };
    }
  };
}

function getW24GovRuntime(deps: PanelRouteDeps): W24GovRuntime {
  const cached = w24GovRuntimeByDeps.get(deps);
  if (cached) return cached;

  const describer = new CapabilityDescriber({
    listToolSchemas: () => {
      const toolsSvc = safeService<DshToolsServiceLike>(deps.ctx, "tools");
      if (!toolsSvc || typeof toolsSvc.getAll !== "function") return [];
      try {
        const raw = toolsSvc.getAll();
        return Array.isArray(raw) ? (raw as unknown as readonly HostToolSchemaLike[]) : [];
      } catch {
        return [];
      }
    },
  });
  const budgetReservations = deps.w24BudgetReservations ?? new BudgetReservationLedger();
  const capabilityHandler = createW24CapabilityRouteHandler({ describer, budgetReservations });

  let forwardHandler: W24GovRuntime["forwardHandler"] = null;
  if (deps.controlDb) {
    const forwardService = new ForwardService({
      db: deps.controlDb,
      deliverPort: buildW24ForwardDeliveryPort(deps),
      ...(deps.agentLinkForward ? { agentLinkForward: deps.agentLinkForward } : {}),
    });
    forwardHandler = createW24ForwardRouteHandler({ forwardService });
  }

  let truth: TruthProjectionService | null = null;
  if (deps.memoryDb) {
    try {
      truth = new TruthProjectionService({ db: deps.memoryDb, ensureSchema: false });
    } catch {
      truth = null;
    }
  }

  let registry: SfPathRegistry | null = null;
  if (deps.controlDb) {
    let vaultRoot: string | null = null;
    try {
      if (typeof deps.engine?.getStorageLocations === "function") {
        const loc = deps.engine.getStorageLocations();
        if (loc.ok) vaultRoot = loc.data.vaultRoot ?? null;
      }
    } catch {
      vaultRoot = null;
    }
    try {
      registry = new SfPathRegistry({
        db: deps.controlDb,
        dataRoot: deps.dataDir ?? null,
        vaultRoot,
        ensureSchema: false,
      });
    } catch {
      registry = null;
    }
  }

  let patrol: MaterialPatrolService | null = null;
  if (deps.library) {
    try {
      patrol = new MaterialPatrolService({ libraryService: deps.library });
    } catch {
      patrol = null;
    }
  }

  const runtime: W24GovRuntime = { capabilityHandler, forwardHandler, truth, registry, patrol };
  w24GovRuntimeByDeps.set(deps, runtime);
  return runtime;
}

/**
 * W2-B K6 partner-onboarding saga ports built from the host's existing primitives:
 *  - profile.createProfile → engine.createBot (real bot id)
 *  - session.ensureSession → steeringDispatcher.spawnRoleSession(... bindToRole:false)
 *  - membership.ensureMembership → steeringDispatcher.provisionProjectRole (existing-session bind branch)
 * Every branch throws on a host refusal → the saga records STEP_PORT_FAILED and never fakes an id.
 */
export function buildWaveBProvisioningPorts(deps: PanelRouteDeps): WaveBProvisioningPorts | null {
  const engine = deps.engine;
  const dispatcher = deps.steeringDispatcher;
  if (!engine || typeof engine.createBot !== "function") return null;
  if (!dispatcher || typeof dispatcher.spawnRoleSession !== "function"
    || typeof dispatcher.provisionProjectRole !== "function") return null;

  type SagaRow = {
    project_key?: string; stream_id?: string | null; role?: string | null;
    actor?: string | null; on_behalf_of?: string | null; recorded_by?: string | null;
    delegation_ref?: string | null; bot_id?: string | null; session_uid?: string | null;
    membership_id?: string | null;
  };
  const readSagaRow = (sagaId: string): SagaRow | undefined => {
    try {
      return deps.controlDb?.prepare(`SELECT project_key, stream_id, role, actor, on_behalf_of, recorded_by,
        delegation_ref, bot_id, session_uid, membership_id FROM sf_partner_onboarding_sagas WHERE saga_id = ?`)
        .get(sagaId) as SagaRow | undefined;
    } catch { return undefined; }
  };
  const normalizeRole = (raw: unknown): "pm" | "leader" | "worker" => {
    if (raw === null || raw === undefined || raw === "") return "worker";
    if (raw === "pm" || raw === "leader" || raw === "worker") return raw;
    throw new Error("SAGA_ROLE_INVALID");
  };
  /** Four-slot attribution for a saga step: never a fake human actor. */
  const sagaAttribution = (sagaId: string, row: SagaRow | undefined) => {
    const onBehalfOf = typeof row?.on_behalf_of === "string" ? row.on_behalf_of.trim() : "";
    const delegationRef = typeof row?.delegation_ref === "string" ? row.delegation_ref.trim() : "";
    const recordedBy = typeof row?.recorded_by === "string" && row.recorded_by.trim()
      ? row.recorded_by.trim() : "runtime:partner-saga";
    if (!onBehalfOf || !delegationRef) throw new Error("SAGA_ATTRIBUTION_INCOMPLETE");
    const actorId = `saga:${sagaId}`;
    return {
      actorKind: "plugin" as const,
      attribution: { actorKind: "plugin" as const, actorId, onBehalfOf, recordedBy, delegationRef },
    };
  };
  /** R-1: an occupied PM / leader slot is never silently replaced by the partner saga. */
  const roleSlotConflict = (row: SagaRow, role: "pm" | "leader" | "worker", excludeSessionUid?: string | null): boolean => {
    if (role === "worker") return false;
    const projectKey = String(row.project_key ?? "");
    if (!projectKey) return false;
    const listed = engine.listProjectMemberships(projectKey);
    if (!listed.ok) return false;
    return listed.data.some((m) =>
      m.role === role
      && (role !== "leader" || (m.streamId ?? null) === (row.stream_id ?? null))
      && (!excludeSessionUid || m.sessionUid !== excludeSessionUid));
  };
  const assertRoleSlotFree = (row: SagaRow, role: "pm" | "leader" | "worker"): void => {
    if (roleSlotConflict(row, role)) throw new Error("ROLE_SLOT_OCCUPIED");
  };

  return {
    profile: {
      createProfile: async (input) => {
        const row = readSagaRow(input.sagaId);
        if (!row) throw new Error("PARTNER_SAGA_ROW_MISSING");
        // Idempotent recovery only by THIS saga's own anchor (created_by), never by display name.
        try {
          const own = deps.controlDb?.prepare(`SELECT bot_id FROM sf_bots
            WHERE created_by = ? AND kind = 'agent' AND status <> 'retired'
            ORDER BY created_at ASC, rowid ASC LIMIT 1`).get(`saga:${input.sagaId}`) as { bot_id?: string } | undefined;
          if (own?.bot_id) return { botId: String(own.bot_id), createdNew: false };
        } catch { /* fall through to create */ }
        const role = normalizeRole(row.role);
        assertRoleSlotFree(row, role);
        // A same-name BOT from another saga/project must not be absorbed; pick a unique name instead.
        let botName = input.name;
        try {
          const taken = (name: string): boolean => Boolean(deps.controlDb?.prepare(
            `SELECT 1 AS x FROM sf_bots WHERE name = ? AND scope_kind = 'org' AND scope_id = 'org:default'`,
          ).get(name));
          if (taken(botName)) {
            const suffix = input.sagaId.replace(/^ps_/, "").slice(0, 8);
            botName = `${input.name}·${suffix}`;
            for (let i = 2; i < 1000 && taken(botName); i += 1) botName = `${input.name}·${suffix}-${i}`;
          }
        } catch { /* keep original name and let createBot report a real name conflict */ }
        const attr = sagaAttribution(input.sagaId, row);
        const created = engine.createBot(
          { name: botName, kind: "agent", scopeKind: "org", scopeId: "org:default", whenText: input.responsibility },
          attr.attribution.actorId,
          { actorKind: attr.actorKind, attribution: attr.attribution },
        );
        if (!created.ok) throw new Error(`${created.code}: ${created.message}`);
        return { botId: created.data.botId, createdNew: true };
      },
    },
    session: {
      ensureSession: async (input) => {
        const row = readSagaRow(input.sagaId);
        if (!row) throw new Error("PARTNER_SAGA_ROW_MISSING");
        try {
          if (row.session_uid) return { sessionUid: String(row.session_uid), createdNew: false };
          const keyRow = deps.controlDb?.prepare(`SELECT session_uid FROM sf_sessions WHERE session_key = ?`)
            .get(`partner-saga:${input.sagaId}`) as { session_uid?: string } | undefined;
          if (keyRow?.session_uid) return { sessionUid: String(keyRow.session_uid), createdNew: false };
          const listed = engine.listSessionsByBot(input.botId);
          if (listed.ok) {
            const reused = listed.data.find((s) => s.title === input.name && s.status !== "closed" && s.status !== "lost");
            if (reused) return { sessionUid: reused.sessionUid, createdNew: false };
          }
        } catch { /* fall through to spawn */ }
        const projectKey = String(row.project_key ?? "");
        const streamId = row.stream_id ? String(row.stream_id) : null;
        const role = normalizeRole(row.role);
        assertRoleSlotFree(row, role);
        if (!projectKey) throw new Error("PARTNER_PROVISIONING_PROJECT_MISSING");
        const attr = sagaAttribution(input.sagaId, row);
        const spawned = await dispatcher.spawnRoleSession({
          projectKey,
          botId: input.botId,
          role,
          ...(streamId ? { streamId } : {}),
          title: input.name,
          actorId: attr.attribution.actorId,
          bindToRole: false,
        });
        if (!spawned.ok) throw new Error(`${spawned.code}: ${spawned.message}`);
        try {
          deps.controlDb?.prepare(`UPDATE sf_sessions SET session_key = ? WHERE session_uid = ?`)
            .run(`partner-saga:${input.sagaId}`, spawned.sessionUid);
        } catch { /* anchor is best-effort; the saga row still records session_uid on success */ }
        return { sessionUid: spawned.sessionUid, createdNew: true };
      },
    },
    membership: {
      ensureMembership: async (input) => {
        const row = readSagaRow(input.sagaId);
        if (!row) throw new Error("PARTNER_SAGA_ROW_MISSING");
        const role = normalizeRole(input.role ?? row.role);
        const streamId = role === "leader" ? (input.streamId ?? row.stream_id ?? null) : null;
        const listed = engine.listProjectMemberships(input.projectKey);
        const members = listed.ok ? listed.data : [];
        const existing = members.find((m) =>
          m.sessionUid === input.sessionUid && m.botId === input.botId
          && m.role === role && (m.streamId ?? null) === (streamId ?? null));
        if (existing) return { membershipId: existing.membershipId, createdNew: false };
        const occupant = members.find((m) =>
          m.role === role && (role !== "leader" || (m.streamId ?? null) === (streamId ?? null))
          && m.sessionUid !== input.sessionUid);
        if (occupant) throw new Error("ROLE_SLOT_OCCUPIED");
        const sess = engine.getSessionByUid(input.sessionUid);
        const sessionTitle = sess.ok && sess.data ? sess.data.title ?? undefined : undefined;
        const attr = sagaAttribution(input.sagaId, row);
        const provisioned = await dispatcher.provisionProjectRole({
          projectKey: input.projectKey,
          botId: input.botId,
          role,
          ...(streamId ? { streamId } : {}),
          sessionUid: input.sessionUid,
          ...(sessionTitle ? { sessionTitle } : {}),
          actorId: attr.attribution.actorId,
          actorKind: attr.actorKind,
          attribution: attr.attribution,
        });
        if (!provisioned.ok) throw new Error(`${provisioned.code}: ${provisioned.message}`);
        return { membershipId: provisioned.membershipId, createdNew: true };
      },
    },
  };
}
