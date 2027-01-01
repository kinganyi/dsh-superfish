/**
 * Shared HTTP Route Helpers & Context Primitives (`src/host/route-helpers.ts`).
 *
 * Single canonical HTTP infrastructure for `/superfish/api/*` routes (`panel-routes.ts`,
 * `governance-routes.ts`, and `src/host/routes/*.ts`):
 *  - Path traversal guard (`parseSafeSubpath`) & identifier regex (`SAFE_ID_RE`)
 *  - JSON body reader (`readJsonBody`, `readJsonBodyOrReply`): 1 MiB default cap; the two
 *    steering-room message routes may opt into a larger cap to carry image data URLs
 *  - Owner authentication (`isVerifiedHumanOwner`, `requireOwner`) & 4-slot attribution (`panelAttribution`)
 *  - Bearer token & HMAC-SHA256 verification (`extractBearerToken`, `verifyHmacSha256Signature`)
 *  - Unified envelope & domain response helper (`sendJson`, `createEnvelope`, `respondDomain`)
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import * as nodeHttp from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as nodeNet from "node:net";
import { NON_HUMAN_ACTOR_ID_RE } from "../domain/governance-kernel.ts";
import type { AnalysisRunner } from "../app/analysis-runner.ts";
import type { CorpusBackfillScheduler } from "../app/corpus-backfill-scheduler.ts";
import type { CorpusIngestClient } from "../app/corpus-ingest-client.ts";
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import type { StationProvisioner } from "../app/station-provisioner.ts";
import type { StationRelay } from "../app/station-relay.ts";
import type {
  DshAgentDefaultModelLike,
  DshLlmRuntimeLike,
} from "../app/llm-runtime-helper.ts";
import type {
  DshWorkspaceRegistryFullLike,
  SteeringDispatcher,
} from "../app/steering-dispatcher.ts";
import type {
  AgentLinkForwardPort,
  AgentLinkForwardSendInput,
  AgentLinkForwardSummary,
} from "../app/forward-service.ts";
import type { CallAttributionOptions, EngineForPanel } from "../domain/engine.ts";
import type { ActorKind } from "../domain/executors-policy.ts";
import { nowIso } from "../domain/ids.ts";
import type { DomainResult } from "../domain/types.ts";
import type { ChannelNotifier } from "./channel-notifier.ts";
import type { SessionAlert } from "./dsh-session-alerts.ts";
import type { ExternalExecutorRunner } from "./external-executor-runner.ts";
import type { HostContextLike } from "./host-ctx.ts";
import type { QuestionRouterController } from "./question-waterfall.ts";
import type { SqlDatabase } from "../storage/sqlite-engine.ts";

export const DEFAULT_PANEL_API_PREFIX = "/superfish/api";
export const MAX_JSON_BODY_BYTES = 1024 * 1024;
export const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

/** Re-exported strong types for the host assembly (resolve/send ports live in the app service). */
export type { AgentLinkForwardPort, AgentLinkForwardSendInput, AgentLinkForwardSummary };

export interface WebServerPeerLike {
  readonly id?: string;
  readonly principal?: {
    readonly kind?: string;
    readonly id?: string;
  };
}

export type PanelRequestHandler = (
  req: IncomingMessage,
  res: ServerResponse,
  peer?: WebServerPeerLike,
) => Promise<void>;

export interface WebServerLike {
  register(route: {
    kind: "exact" | "prefix";
    path: string;
    handler: (req: IncomingMessage, res: ServerResponse, peer?: WebServerPeerLike) => void | Promise<void>;
    auth?: "anonymous" | "required" | "deny";
  }): () => void;
}

/**
 * Phase II P4: read-only view of the host's single in-memory DSH session-alert tracker.
 * Routes may only take `activeItems()` snapshots; they never resolve, clear or ack alerts.
 */
export interface SessionAlertsReadSource {
  activeItems(): readonly SessionAlert[];
}

export interface ApiEnvelope<T = unknown> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly meta: { readonly ts: string; readonly durationMs: number };
}

export type JsonBodyResult =
  | { readonly ok: true; readonly body: Record<string, unknown>; readonly rawText: string }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string };

export interface PanelRouteDeps {
  readonly library?: import("../app/library-service.ts").LibraryService;
  readonly home?: import("../app/home-service.ts").HomeService;
  readonly prefix: string;
  readonly engine: EngineForPanel;
  readonly ctx: HostContextLike;
  readonly outbox: EffectsOutbox;
  readonly triggerWorkerTick?: () => Promise<unknown>;
  readonly analysisRunner?: AnalysisRunner;
  readonly llm?: DshLlmRuntimeLike | null;
  readonly agentDefaultModel?: DshAgentDefaultModelLike | null;
  readonly syncHostSessions?: () => Promise<{
    readonly synced: number;
    readonly skippedArchived: number;
    readonly skippedSubagentOrBlank: number;
  }>;
  readonly executorRunner?: ExternalExecutorRunner;
  /** v3.2 remote stations: optional so old unit-test route deps keep compiling (routes answer 503). */
  readonly stationProvisioner?: StationProvisioner;
  readonly stationRelay?: StationRelay;
  /** Remote Avatar Phase1A runtime: optional so old unit-test route deps keep compiling. */
  readonly avatarService?: import("../app/avatar-service.ts").AvatarService;
  readonly avatarRelay?: import("../app/avatar-relay.ts").AvatarRelay;
  /** Gate1 P1-1 owner-only self-revision UI service; present only with enabled Companion V2 runtime. */
  readonly companionSelf?: import("../app/companion-self-service.ts").CompanionSelfService;
  /** Phase2 P2 owner-only core-memory UI service; present only with enabled Companion V2 runtime. */
  readonly companionCoreMemoryService?: import("../app/companion-core-memory-service.ts").CompanionCoreMemoryService;
  /** Phase2 P2 owner-only manual thread-summary service; present only with enabled Companion V2 runtime. */
  readonly companionThreadSummaryService?: import("../app/companion-thread-summary-service.ts").CompanionThreadSummaryService;
  /** Phase2 P2 owner-manual summary-candidate service; present only with enabled Companion V2 runtime. */
  readonly companionSummaryCandidateService?: import("../app/companion-summary-candidate-service.ts").CompanionSummaryCandidateService;
  /** Phase II P2 owner-manual self-revision suggestion service; present only with enabled Companion V2 runtime. */
  readonly companionSelfSuggestionService?: import("../app/companion-self-suggestion-service.ts").CompanionSelfSuggestionService;
  /** Phase II P2 opt-in auto-summary owner policy store; present only with enabled Companion V2 runtime. */
  readonly companionSummaryAutoPolicy?: import("../storage/companion-summary-auto-policy-store.ts").CompanionSummaryAutoPolicyStore;
  /** Host timer lifecycle hook invoked only after a successful owner auto-policy POST (never calls a model synchronously). */
  readonly onCompanionSummaryAutoPolicyChanged?: () => void;
  /** Phase II P2 owner-only forget propagation service; present only with enabled Companion V2 runtime. */
  readonly companionForgetService?: import("../app/companion-forget-service.ts").CompanionForgetService;
  /** Phase II P2 owner-only read access to the append-only forget audit (ids/counts/codes only). */
  readonly companionForgetAuditStore?: import("../storage/companion-forget-audit-store.ts").CompanionForgetAuditStore;
  /** Phase II P2 owner-only read access to the append-only model-call audit (ids/enums/counts/times only). */
  readonly companionModelCallAuditStore?: import("../storage/companion-model-call-audit-store.ts").CompanionModelCallAuditStore;
  /** Phase II P2 S2 owner-only read-only provenance view; present only with enabled Companion V2 runtime. */
  readonly companionProvenanceView?: import("../app/companion-provenance-view.ts").CompanionProvenanceView;
  /** Phase II P3 owner-only tool-capability configuration service; present only with enabled Companion V2 runtime. */
  readonly companionToolCapabilitiesService?: import("../app/companion-tool-capabilities-service.ts").CompanionToolCapabilitiesService;
  /**
   * Owner-editable companion-v2.json `toolLoop.enabled` switch (default off; file-backed).
   * Always mounted when dataDir is known so the page can show the setting even when Companion V2
   * itself is not enabled; only the owner-authenticated tool-capabilities route may read/write it.
   */
  readonly companionToolLoopConfigService?: import("./companion-tool-loop-config.ts").CompanionToolLoopConfigService;
  /**
   * Owner-editable complete companion-v2.json runtime configuration (enabled/attempt/context),
   * default off; always mounted so the page can show/edit it while Companion V2 is disabled.
   * Only the owner-authenticated tool-capabilities route may read/write it.
   */
  readonly companionRuntimeConfigService?: import("./companion-runtime-config.ts").CompanionRuntimeConfigService;
  /**
   * Phase II P3 read-only tool carrier: the only formal owner-only provisioning entry.
   * Always constructed by the host runtime; only the owner-authenticated
   * `/companion/tool-carrier/provision` route reads it.
   */
  readonly toolCarrierProvisionService?: import("./tool-carrier-provision.ts").ToolCarrierProvisionService;
  /**
   * Phase II P2 owner-only change ledger: pure derived read model over the existing pending
   * proposals, active session alerts and non-terminal attention items. Read-only, no storage of
   * its own; reads happen only when `GET /companion/changes` is called by the owner.
   */
  readonly companionChangeLedger?: import("../app/companion-change-ledger-service.ts").CompanionChangeLedgerService;
  /** P5-A-0 owner-only shadow-proposal inbox service; present only when autonomy.enabled. */
  readonly companionAutonomyInbox?: import("../app/companion-autonomy-proposal-inbox.ts").CompanionAutonomyProposalInboxService;
  /** P5-A-0 shadow-proposal store (owner-only contract read/create routes); present only when autonomy.enabled. */
  readonly companionAutonomyStore?: import("../storage/companion-autonomy-store.ts").CompanionAutonomyStore;
  /**
   * Phase II P3 host-internal read-only capability Gateway; present only with enabled Companion V2
   * runtime. The owner-authenticated tool-capabilities route is its only HTTP caller, and only for
   * the explicit single owner-confirmed read-only invocation (`owner/invoke-readonly`).
   */
  readonly companionCapabilityGateway?: import("../app/companion-capability-gateway.ts").CompanionCapabilityGateway;
  /** Phase II P3 owner-approval request service; present only with enabled Companion V2 runtime. */
  readonly companionCapabilityGrantRequestService?: import("../app/companion-capability-grant-request-service.ts").CompanionCapabilityGrantRequestService;
  /**
   * Phase II P4 owner-only main-panel session alerts: the host's existing in-memory
   * `DshSessionAlerts` instance (read-only accessor), injected unconditionally. Collection
   * still only attaches when the existing desktop-presence collector is enabled.
   */
  readonly sessionAlerts?: SessionAlertsReadSource;
  /**
   * Phase II P4 owner-only session-open renderer bridge: the same in-memory ticket store the
   * desktop-presence exporter uses. Present only when the desktop presence switch is on.
   */
  readonly sessionOpenTickets?: import("./session-open-tickets.ts").SessionOpenTicketStore;
  /** Production enable: station provisioner + current-build asset provider (injectable for tests). */
  readonly avatarProvisioner?: import("../app/avatar-provisioner.ts").AvatarStationProvisioner;
  readonly avatarAssets?: import("../app/avatar-assets.ts").AvatarStationAssetProvider;
  readonly channelNotifier?: ChannelNotifier;
  readonly questionRouter?: QuestionRouterController;
  readonly steeringDispatcher?: SteeringDispatcher;
  /**
   * 会话绑定直传端口（框选转发与新绑定联动）。由宿主总装配注入；路由/服务绝不从请求体读取
   * 可信身份或能力证据。未注入时保持旧未绑定/指挥模式语义不变。
   */
  readonly agentLinkForward?: AgentLinkForwardPort;
  /** 智能体接入 owner-only 路由端口（`/agent-links/*`）；由宿主总装注入。 */
  readonly agentLinkRoutes?: import("./routes/agent-link-routes.ts").AgentLinkRoutePorts;
  readonly getWorkspaceRegistry?: () => DshWorkspaceRegistryFullLike | null;
  readonly corpusIngestClient?: CorpusIngestClient;
  readonly backfillScheduler?: CorpusBackfillScheduler;
  readonly onAnalystSessionMarked?: (info: {
    readonly host: string;
    readonly sessionId: string;
    readonly sessionUid: string | null;
  }) => void;
  /**
   * First-run privacy gate ports wired by the host runtime. `readPending` reads the live
   * settings KV on every call (never a boot snapshot); `allowExplicit` accepts only explicit
   * user-action triggers, releases the gate, and resumes background services skipped at boot.
   */
  readonly firstRunGate?: {
    readonly readPending: () => boolean;
    readonly allowExplicit: (
      trigger: string,
    ) =>
      | Promise<{ readonly changed: boolean; readonly pending: false }>
      | { readonly changed: boolean; readonly pending: false };
  };
  /**
   * Host-owned native directory grants (opaque handle → resolved local root). Injected so
   * onboarding/memory/project routes reuse the single existing host grant table.
   */
  readonly directoryGrants?: {
    readonly handles: ReadonlyMap<string, string>;
    readonly grant: (selectedPath: string) => string;
    readonly revoke?: (name: string) => void;
    readonly clear?: () => void;
  };
  /**
   * v2.6 UI-priority signal: called on every panel HTTP request so the background corpus backfill
   * scheduler can step aside (`backfillScheduler.markPanelActivity()`).
   */
  readonly onPanelActivity?: () => void;
  readonly allowUnauthenticatedLocalOwner?: boolean;
  /** Gate-Sample unified `/superfish/api/v3` dispatcher: control DB handle and preview data dir. */
  readonly controlDb?: SqlDatabase;
  readonly dataDir?: string;
  /** W24-W2C: memory DB handle for the unified truth projection service (truth_objects lives in memory.sqlite). */
  readonly memoryDb?: SqlDatabase;
  /** W24-W2-B: one shared budget reservation ledger (capability gateway + capability governance route). */
  readonly w24BudgetReservations?: import("../app/capabilities/budget-reservation.ts").BudgetReservationLedger;
  /** Wave 2 W1-C: host-wired N1 execution bridge ports (ACP adapter). Never sourced from an HTTP body. */
  readonly n1Execution?: import("../app/orchestration/n1-execution-bridge.ts").N1ExecutionBridgePorts;
  /** Wave 2 W1-D: host-wired sample-3 production ports (evaluated per /v3 request; never an HTTP body). */
  readonly sample3Ports?:
    | import("./adapters/wave2-production-ports.ts").Wave2Sample3Ports
    | (() => import("./adapters/wave2-production-ports.ts").Wave2Sample3Ports);
}

export interface RouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly peer: WebServerPeerLike | undefined;
  readonly method: string;
  readonly subpath: string;
  readonly seg: readonly string[];
  readonly sp: URLSearchParams;
  readonly isOwner: boolean;
  readonly deps: PanelRouteDeps;
  readonly engine: EngineForPanel;
  readonly outbox: EffectsOutbox;
  readonly steeringDispatcher?: SteeringDispatcher;
  readonly getWorkspaceRegistry?: () => DshWorkspaceRegistryFullLike | null;
  readonly readJsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<JsonBodyResult>;
  readonly readJsonBodyOrReply: (maxBytes?: number) => Promise<
    { readonly body: Record<string, unknown>; readonly rawText: string } | null
  >;
  readonly envelope: <T>(
    ok: boolean,
    data: T | null,
    error: { readonly code: string; readonly message: string } | null,
  ) => ApiEnvelope<T>;
  readonly sendJson: (
    statusCode: number,
    ok: boolean,
    data: unknown,
    error: { readonly code: string; readonly message: string } | null,
  ) => void;
  readonly denyOwnerRequired: () => void;
  readonly requireOwner: () => boolean;
  readonly respondDomain: <T>(result: DomainResult<T>, okStatus?: number) => Promise<void>;
  readonly actorFromBody: (body: Record<string, unknown>, isOwner: boolean) => string;
  readonly panelAttribution: (
    isOwner: boolean,
    actorId: string,
    delegationRef?: string | null,
  ) => CallAttributionOptions;
}

/**
 * Verifies whether the HTTP request comes from a verified human owner.
 * When DSH supplies `peer`, ONLY `peer.principal?.kind === "owner"` is accepted.
 * When `peer` is absent (e.g., offline `preview-server`), access requires explicit
 * `allowLocalUnauthenticatedOwner === true`.
 */
export function isVerifiedHumanOwner(
  peer: WebServerPeerLike | undefined,
  allowLocalUnauthenticatedOwner: boolean = false,
): boolean {
  if (peer !== undefined) {
    return peer.principal?.kind === "owner";
  }
  return allowLocalUnauthenticatedOwner === true;
}

export function parseSafeSubpath(rawUrl: string, prefix: string): {
  readonly ok: true;
  readonly subpath: string;
  readonly segments: readonly string[];
  readonly searchParams: URLSearchParams;
} | {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
} {
  if (!rawUrl || rawUrl.includes("\0")) {
    return { ok: false, code: "INVALID_PATH", message: "Empty or null-byte URL rejected" };
  }
  const qIdx = rawUrl.indexOf("?");
  const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const rawQuery = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : "";

  if (/(%2e|%2f|%5c|\\)/i.test(rawPathname)) {
    return { ok: false, code: "PATH_TRAVERSAL_REJECTED", message: "Encoded dot/slash or backslash rejected" };
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return { ok: false, code: "INVALID_URL_ENCODING", message: "Malformed percent encoding" };
  }

  const normalizedPrefix = prefix.replace(/\/+$/, "");
  if (decoded !== normalizedPrefix && !decoded.startsWith(`${normalizedPrefix}/`)) {
    return { ok: false, code: "PREFIX_MISMATCH", message: `Path does not match prefix ${normalizedPrefix}` };
  }

  const tail = decoded.slice(normalizedPrefix.length) || "/";
  const segments = tail.split("/").filter((s) => s.length > 0);
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg.includes("\\") || seg.includes("\0")) {
      return { ok: false, code: "PATH_TRAVERSAL_REJECTED", message: `Illegal path segment: ${seg}` };
    }
  }

  return {
    ok: true,
    subpath: segments.length === 0 ? "/" : `/${segments.join("/")}`,
    segments,
    searchParams: new URLSearchParams(rawQuery),
  };
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<JsonBodyResult> {
  // Support mock test requests passing pre-parsed body directly
  const pre = (req as unknown as { body?: unknown }).body;
  if (pre !== undefined) {
    if (typeof pre === "object" && pre !== null && !Array.isArray(pre)) {
      return { ok: true, body: pre as Record<string, unknown>, rawText: JSON.stringify(pre) };
    }
    return { ok: false, status: 400, code: "INVALID_JSON", message: "Request body must be a JSON object" };
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const detach = (): void => {
      if (typeof req.removeListener === "function") {
        req.removeListener("data", onData);
        req.removeListener("error", onError);
        req.removeListener("end", onEnd);
      }
    };

    const finish = (val: JsonBodyResult): void => {
      if (settled) return;
      settled = true;
      detach();
      resolve(val);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        if (typeof req.pause === "function") req.pause();
        const limitText = maxBytes === MAX_JSON_BODY_BYTES
          ? "1 MiB"
          : maxBytes >= 1024 * 1024 && maxBytes % (1024 * 1024) === 0
            ? `${maxBytes / (1024 * 1024)} MiB`
            : `${Math.ceil(maxBytes / 1024)} KiB`;
        finish({
          ok: false,
          status: 413,
          code: "BODY_TOO_LARGE",
          message: `JSON body exceeds ${limitText} limit`,
        });
        return;
      }
      chunks.push(buf);
    };

    const onError = (err: Error): void => {
      finish({ ok: false, status: 400, code: "BODY_READ_ERROR", message: err.message });
    };

    const onEnd = (): void => {
      if (settled) return;
      if (total === 0) {
        finish({ ok: true, body: {}, rawText: "" });
        return;
      }
      try {
        const rawText = Buffer.concat(chunks).toString("utf8");
        const parsed = JSON.parse(rawText) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          finish({ ok: false, status: 400, code: "INVALID_JSON", message: "JSON body must be an object" });
          return;
        }
        finish({ ok: true, body: parsed as Record<string, unknown>, rawText });
      } catch {
        finish({ ok: false, status: 400, code: "INVALID_JSON", message: "Malformed JSON payload" });
      }
    };

    if (typeof req.on !== "function") {
      finish({ ok: true, body: {}, rawText: "" });
      return;
    }

    req.on("data", onData);
    req.on("error", onError);
    req.on("end", onEnd);
  });
}

export function readHeaderString(req: IncomingMessage, name: string): string {
  const headers = (req as { headers?: Record<string, string | string[] | undefined> }).headers;
  if (!headers) return "";
  const raw = headers[name.toLowerCase()] ?? headers[name];
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === "string") return raw[0].trim();
  return "";
}

export function extractBearerToken(req: IncomingMessage): string | null {
  const auth = readHeaderString(req, "authorization");
  if (!auth) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  return m ? m[1]!.trim() : null;
}

export function verifyHmacSha256Signature(rawText: string, secret: string, providedSig: string): boolean {
  const cleanSig = providedSig.trim().replace(/^sha256=/i, "");
  if (!/^[0-9a-f]{64}$/i.test(cleanSig)) return false;
  const expected = createHmac("sha256", secret).update(rawText, "utf8").digest("hex");
  const a = Buffer.from(expected.toLowerCase(), "utf8");
  const b = Buffer.from(cleanSig.toLowerCase(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function sendJson(res: ServerResponse, statusCode: number, body: ApiEnvelope): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

export function envelope<T>(
  startedMs: number,
  ok: boolean,
  data: T | null,
  error: { readonly code: string; readonly message: string } | null,
): ApiEnvelope<T> {
  return {
    ok,
    data,
    error,
    meta: { ts: nowIso(), durationMs: Math.max(0, Date.now() - startedMs) },
  };
}

export function actorFromBody(body: Record<string, unknown>, isOwner: boolean): string {
  const raw = typeof body.actor === "string" && body.actor.trim().length > 0 ? body.actor.trim() : "";
  if (raw.length > 0) {
    const clean = raw.slice(0, 64);
    if (!isOwner && /^human:/i.test(clean)) {
      return `viewer:${clean.replace(/^human:/i, "") || "guest"}`;
    }
    return clean;
  }
  return isOwner ? "owner" : "viewer";
}

export function panelAttribution(
  isOwner: boolean,
  actorId: string,
  delegationRef?: string | null,
): CallAttributionOptions {
  const actorKind: ActorKind = isOwner ? "human" : "panel";
  const resolvedDelegationRef =
    typeof delegationRef === "string" && delegationRef.trim().length > 0
      ? delegationRef
      : (isOwner ? "human_gate:owner_panel" : null);
  return {
    actorKind,
    humanApprovalVerified: isOwner,
    attribution: {
      actorKind,
      actorId,
      onBehalfOf: isOwner ? "human:owner" : null,
      recordedBy: "panel:http",
      delegationRef: resolvedDelegationRef,
    },
  };
}

export async function readJsonBodyOrReply(
  req: IncomingMessage,
  res: ServerResponse,
  startedMs: number,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<{ readonly body: Record<string, unknown>; readonly rawText: string } | null> {
  const bodyRes = await readJsonBody(req, maxBytes);
  if (!bodyRes.ok) {
    sendJson(
      res,
      bodyRes.status,
      envelope(startedMs, false, null, { code: bodyRes.code, message: bodyRes.message }),
    );
    return null;
  }
  return { body: bodyRes.body, rawText: bodyRes.rawText };
}

export function requireOwner(
  isOwner: boolean,
  denyOwnerRequired: () => void,
): boolean {
  if (!isOwner) {
    denyOwnerRequired();
    return false;
  }
  return true;
}

export interface VerifiedOwnerContextRecord {
  readonly principalId: string;
  readonly authSource: string;
}

/**
 * Module-private brand registry of HTTP requests that passed `rctx.requireOwner()` with a real
 * non-empty, non-bot `peer.principal.id`. The WeakMap and its writer are never exported.
 * Keyed by the exact per-request `RouteContext` object reference created once by `createRouteContext`.
 */
const VERIFIED_OWNER_CTX = new WeakMap<object, Readonly<VerifiedOwnerContextRecord>>();

/**
 * R1: true only for a genuine Node HTTP request/response pair. `createRouteContext` is a module
 * export any in-process caller can invoke; without this check a pure-JS caller could pass literal
 * `isOwner: true` / `peer` objects and mint itself into `VERIFIED_OWNER_CTX`.
 *
 * REV-FIX-A1: `instanceof` alone is only a prototype-label check — `Object.create(IncomingMessage
 * .prototype)` / `Object.create(ServerResponse.prototype)` (or a Proxy getPrototypeOf trap) passes
 * it without any real transport. A genuine Node server exchange always carries the same live
 * net.Socket on both the request and response side, in an open, connected state with a numeric
 * remote port. Verify those real transport characteristics too.
 */
function isRealHttpExchange(req: unknown, res: unknown): boolean {
  if (!(req instanceof nodeHttp.IncomingMessage) || !(res instanceof nodeHttp.ServerResponse)) return false;
  const reqSocket = (req as { readonly socket?: unknown }).socket;
  const resSocket = (res as { readonly socket?: unknown }).socket;
  if (!(reqSocket instanceof nodeNet.Socket) || resSocket !== reqSocket) return false;
  if (reqSocket.connecting !== false || reqSocket.readyState !== "open") return false;
  if (typeof reqSocket.remotePort !== "number") return false;
  return true;
}

/**
 * Read-only check that a RouteContext carries a human-gate brand AND is backed by a real Node
 * HTTP exchange. Human-gate protected services call this after `rctx.requireOwner()` returns true.
 */
export function isVerifiedOwnerHttpContext(rctx: unknown): boolean {
  if ((typeof rctx !== "object" && typeof rctx !== "function") || rctx === null) return false;
  const rec = rctx as { readonly req?: unknown; readonly res?: unknown };
  return isRealHttpExchange(rec.req, rec.res) && VERIFIED_OWNER_CTX.has(rctx as object);
}

/**
 * Read-only lookup for proof issuance. Cannot register or mutate entries; returns undefined when
 * `rctx` is not an object reference registered by a successful `requireOwner()`.
 */
export function readVerifiedOwnerContext(rctx: unknown): Readonly<VerifiedOwnerContextRecord> | undefined {
  if ((typeof rctx !== "object" && typeof rctx !== "function") || rctx === null) return undefined;
  return VERIFIED_OWNER_CTX.get(rctx as object);
}

/**
 * Resolve the authenticated human principal id from a peer that passed the isOwner gate.
 *
 * DSH 0.4.0-alpha.1's built-in owner principal has NO `id` field: `PrincipalMap.owner`
 * in packages/typert/protocol/src/types.ts:455-458 is exactly `{ readonly kind: 'owner' }`
 * and the real browser owner peer is created as
 * `new Peer(ctx, { principal: { kind: 'owner' } })` in
 * packages/client/connection/src/rpc-host.ts:81. For that standard owner principal the
 * canonical human principal id is the protocol-conventional literal "owner".
 *
 * If a caller-supplied string `principal.id` does exist, trim/non-empty/NON_HUMAN_ACTOR_ID_RE
 * still apply; empty, non-string or bot-like ids fail closed.
 */
function verifiedPrincipalIdFromPeer(peer: WebServerPeerLike | undefined, isOwner: boolean): string | null {
  if (!isOwner || peer === undefined) return null;
  if (peer.principal?.kind !== "owner") return null;
  const raw = peer.principal.id;
  if (raw === undefined) return "owner";
  if (typeof raw !== "string") return null;
  const principalId = raw.trim();
  if (principalId.length === 0 || NON_HUMAN_ACTOR_ID_RE.test(principalId)) return null;
  return principalId;
}

const DOMAIN_FORBIDDEN = new Set([
  "POLICY_DENIED", "HUMAN_GATE_REQUIRED", "HUMAN_GATE_VIOLATION", "ROLE_PERMISSION_DENIED",
  "OWNER_REQUIRED", "FOLLOWUP_ASSIGNEE_MISMATCH",
]);
const DOMAIN_CONFLICT = new Set([
  "PUBLISHED_REVISION_IMMUTABLE", "DECIDER_IN_USE", "BOT_NAME_CONFLICT", "SESSION_ALREADY_BOUND",
  "ROLE_SLOT_CONFLICT", "VAULT_DOC_NOT_MISSING", "VAULT_DOC_EXISTS", "VAULT_CONFLICT",
  "KR_VERSION_CONFLICT", "PROPOSAL_NOT_PENDING", "GOAL_PROPOSAL_STALE", "KR_STATE_CONFLICT",
  "KR_ACHIEVED_REOPEN_REQUIRED", "KR_DELIVERY_NOT_PENDING", "DELIVERY_NOT_PENDING", "DELIVERY_INVALID",
  "REMINDER_STALE", "FOLLOWUP_CLOSED", "FOLLOWUP_STATE_CONFLICT", "KR_NOT_NUDGEABLE",
  "NUDGE_RECIPIENT_UNAVAILABLE", "NO_ASSIGNEE",
]);
const PATROL_RATE_LIMITED = new Set(["URGE_COOLDOWN", "URGE_LIMIT"]);
const KR_UNPROCESSABLE = new Set([
  "ARTIFACT_AREA_NOT_BOUND", "OUTSIDE_ARTIFACT_AREA", "NOT_A_FILE", "EMPTY_FILE", "TOO_LARGE",
  "HASH_FAILED", "INVALID_LINK_TARGET", "INVALID_ARTIFACT_PATH", "KR_EVIDENCE_CHANGED",
  "ARTIFACT_ROOT_NOT_FOUND", "ARTIFACT_ROOT_NOT_DIRECTORY",
]);

function domainErrorStatus(code: string): number {
  // The suffix takes precedence even for ARTIFACT_ROOT_NOT_FOUND.
  if (code.endsWith("NOT_FOUND")) return 404;
  if (DOMAIN_FORBIDDEN.has(code)) return 403;
  if (DOMAIN_CONFLICT.has(code)) return 409;
  if (PATROL_RATE_LIMITED.has(code)) return 429;
  if (KR_UNPROCESSABLE.has(code)) return 422;
  return 400;
}

export async function respondDomain<T>(
  res: ServerResponse,
  outbox: EffectsOutbox,
  startedMs: number,
  result: DomainResult<T>,
  okStatus: number = 200,
): Promise<void> {
  if (!result.ok) {
    const codeStatus = domainErrorStatus(result.code);
    sendJson(res, codeStatus, envelope(startedMs, false, null, { code: result.code, message: result.message }));
    return;
  }
  if (result.effects.length > 0) {
    await outbox.flush(result.effects);
  }
  sendJson(res, okStatus, envelope(startedMs, true, result.data, null));
}

export function createRouteContext(params: {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly peer: WebServerPeerLike | undefined;
  readonly method: string;
  readonly subpath: string;
  readonly seg: readonly string[];
  readonly sp: URLSearchParams;
  readonly isOwner: boolean;
  readonly startedMs: number;
  readonly deps: PanelRouteDeps;
}): RouteContext {
  const { req, res, peer, method, subpath, seg, sp, isOwner, startedMs, deps } = params;
  const makeEnvelope = <T>(
    ok: boolean,
    data: T | null,
    error: { readonly code: string; readonly message: string } | null,
  ): ApiEnvelope<T> => envelope(startedMs, ok, data, error);

  const sendReply = (
    statusCode: number,
    ok: boolean,
    data: unknown,
    error: { readonly code: string; readonly message: string } | null,
  ): void => {
    sendJson(res, statusCode, makeEnvelope(ok, data, error));
  };

  const denyOwnerRequired = (): void => {
    sendReply(403, false, null, {
      code: "OWNER_REQUIRED",
      message: "该接口仅限宿主所有者（owner）访问与操作",
    });
  };

  const rctx: RouteContext = {
    req,
    res,
    peer,
    method,
    subpath,
    seg,
    sp,
    isOwner,
    deps,
    engine: deps.engine,
    outbox: deps.outbox,
    steeringDispatcher: deps.steeringDispatcher,
    getWorkspaceRegistry: deps.getWorkspaceRegistry,
    readJsonBody,
    readJsonBodyOrReply: (maxBytes?: number) => readJsonBodyOrReply(req, res, startedMs, maxBytes),
    envelope: makeEnvelope,
    sendJson: sendReply,
    denyOwnerRequired,
    requireOwner: () => {
      const principalId = verifiedPrincipalIdFromPeer(peer, isOwner);
      // Fail closed when a supplied peer claims owner without a valid human principal id.
      if (isOwner && peer !== undefined && principalId === null) {
        denyOwnerRequired();
        return false;
      }
      const ok = requireOwner(isOwner, denyOwnerRequired);
      if (!ok) return false;
      // R1: the human-gate brand is written ONLY for a genuine Node HTTP exchange. A pure-JS
      // caller building literal objects can still get plain RouteContext semantics but never
      // the WeakMap brand human-gate services require.
      if (principalId !== null && isRealHttpExchange(req, res)) {
        VERIFIED_OWNER_CTX.set(rctx, Object.freeze({
          principalId,
          authSource: "http.requireOwner",
        }));
      }
      return true;
    },
    respondDomain: <T>(result: DomainResult<T>, okStatus = 200) =>
      respondDomain(res, deps.outbox, startedMs, result, okStatus),
    actorFromBody,
    panelAttribution,
  };
  return rctx;
}
