/**
 * Host HTTP API router for `/superfish/api/*` on DSH `ctx.webServer`.
 *
 * Security & contract invariants:
 *  - Strictly rejects `.` / `..` / `%2e` / `%2f` / `%5c` / `\` / null bytes BEFORE route dispatch.
 *  - Owner authentication via DSH `peer?.principal?.kind === "owner"` (non-owner gets `403 OWNER_REQUIRED`
 *    on high-risk write endpoints; offline local preview only allowed via explicit `allowUnauthenticatedLocalOwner`).
 *  - Strict 1 MiB body size cap on JSON write endpoints: immediately pauses stream and replies `413`.
 *  - Full 4-slot attribution (`recordedBy: "panel:http"`, `onBehalfOf: "human:owner"`) on write endpoints.
 *  - Unified JSON envelope: `{ ok, data, error, meta: { ts, durationMs } }` + `cache-control: no-store`.
 *  - Accepts ONLY `EngineForPanel` (compile-time narrowed port).
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  BackfillProgressView,
  CorpusAccessAction,
  CorpusAdapterId,
  CorpusAdapterStatusView,
  CorpusChannelKind,
  CorpusIngestTokenChannelKind,
  CorpusPrivacyTier,
  CorpusRecordKind,
  CorpusRole,
  CorpusSegmentInput,
  CorpusStorageOverview,
} from "../domain/corpus-v3.ts";
import type { CallAttributionOptions, EngineForPanel } from "../domain/engine.ts";
import type { ActorKind } from "../domain/executors-policy.ts";
import { nowIso } from "../domain/ids.ts";
import type { ProvenanceNodeKind } from "../domain/search-provenance.ts";
import type { AttentionKind, AttentionStatus } from "../domain/storage-port.ts";
import type { ManagedStorageKind } from "../domain/storage-location.ts";
import type { DomainResult, Effect } from "../domain/types.ts";
import type { DshAgentDefaultModelLike, DshLlmRuntimeLike } from "../app/ai-task-worker.ts";
import type { AnalysisRunner } from "../app/analysis-runner.ts";
import type { CorpusBackfillScheduler } from "../app/corpus-backfill-scheduler.ts";
import type { CorpusIngestClient } from "../app/corpus-ingest-client.ts";
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import type { DshWorkspaceRegistryFullLike, SteeringDispatcher } from "../app/steering-dispatcher.ts";
import type { ChannelNotifier, NotificationStyle } from "./channel-notifier.ts";
import type { ExternalExecutorRunner } from "./external-executor-runner.ts";
import { tryHandleGovernanceRoute } from "./governance-routes.ts";
import type { QuestionRouterController } from "./question-waterfall.ts";
import { safeService, serviceSnapshot, type HostContextLike } from "./host-ctx.ts";
import { listToolsSafe, type DshToolsServiceLike } from "./tool-presence.ts";

export const DEFAULT_PANEL_API_PREFIX = "/superfish/api";
const MAX_JSON_BODY_BYTES = 1024 * 1024;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const VALID_IM_CHANNELS = new Set(["feishu", "wecom", "weixin", "qq"]);
const VALID_ADAPTER_IDS = new Set<CorpusAdapterId>([
  "dsh",
  "workbuddy",
  "antigravity",
  "zcode",
  "codex",
  "claude",
  "cli_executor",
  "protocol_bot",
  "im_channel",
]);
const VALID_CORPUS_ACTIONS = new Set<CorpusAccessAction>([
  "search",
  "read",
  "triage_pull",
  "distill_pull",
  "inject",
  "provenance",
  "export",
]);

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

export interface ApiEnvelope<T = unknown> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly meta: { readonly ts: string; readonly durationMs: number };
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

async function readJsonBody(req: IncomingMessage): Promise<
  | { readonly ok: true; readonly body: Record<string, unknown>; readonly rawText: string }
  | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string }
> {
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

    const finish = (
      val:
        | { readonly ok: true; readonly body: Record<string, unknown>; readonly rawText: string }
        | { readonly ok: false; readonly status: number; readonly code: string; readonly message: string },
    ): void => {
      if (settled) return;
      settled = true;
      detach();
      resolve(val);
    };

    const onData = (chunk: Buffer | string): void => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > MAX_JSON_BODY_BYTES) {
        if (typeof req.pause === "function") req.pause();
        finish({ ok: false, status: 413, code: "BODY_TOO_LARGE", message: "JSON body exceeds 1 MiB limit" });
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

function readHeaderString(req: IncomingMessage, name: string): string {
  const headers = (req as { headers?: Record<string, string | string[] | undefined> }).headers;
  if (!headers) return "";
  const raw = headers[name.toLowerCase()] ?? headers[name];
  if (typeof raw === "string") return raw.trim();
  if (Array.isArray(raw) && raw.length > 0 && typeof raw[0] === "string") return raw[0].trim();
  return "";
}

function extractBearerToken(req: IncomingMessage): string | null {
  const auth = readHeaderString(req, "authorization");
  if (!auth) return null;
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  return m ? m[1]!.trim() : null;
}

function verifyHmacSha256Signature(rawText: string, secret: string, providedSig: string): boolean {
  const cleanSig = providedSig.trim().replace(/^sha256=/i, "");
  if (!/^[0-9a-f]{64}$/i.test(cleanSig)) return false;
  const expected = createHmac("sha256", secret).update(rawText, "utf8").digest("hex");
  const a = Buffer.from(expected.toLowerCase(), "utf8");
  const b = Buffer.from(cleanSig.toLowerCase(), "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, statusCode: number, body: ApiEnvelope): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

function actorFromBody(body: Record<string, unknown>, isOwner: boolean): string {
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

function panelAttribution(
  isOwner: boolean,
  actorId: string,
  delegationRef: string | null = null,
): CallAttributionOptions {
  const actorKind: ActorKind = isOwner ? "human" : "panel";
  return {
    actorKind,
    humanApprovalVerified: isOwner,
    attribution: {
      actorKind,
      actorId,
      onBehalfOf: isOwner ? "human:owner" : null,
      recordedBy: "panel:http",
      delegationRef,
    },
  };
}

export interface PanelRouteDeps {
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
  readonly channelNotifier?: ChannelNotifier;
  readonly questionRouter?: QuestionRouterController;
  readonly steeringDispatcher?: SteeringDispatcher;
  readonly getWorkspaceRegistry?: () => DshWorkspaceRegistryFullLike | null;
  readonly corpusIngestClient?: CorpusIngestClient;
  readonly backfillScheduler?: CorpusBackfillScheduler;
  readonly onAnalystSessionMarked?: (info: {
    readonly host: string;
    readonly sessionId: string;
    readonly sessionUid: string | null;
  }) => void;
  readonly allowUnauthenticatedLocalOwner?: boolean;
}

export function createPanelRequestHandler(deps: PanelRouteDeps): PanelRequestHandler {
  const allowLocalOwner = deps.allowUnauthenticatedLocalOwner === true;
  let inFlightVerifyChainDoctor: Promise<ReturnType<EngineForPanel["runDoctor"]>> | null = null;

  return async (req: IncomingMessage, res: ServerResponse, peer?: WebServerPeerLike): Promise<void> => {
    const started = Date.now();
    const method = (req.method ?? "GET").toUpperCase();
    const parsed = parseSafeSubpath(req.url ?? "", deps.prefix);
    const isOwner = isVerifiedHumanOwner(peer, allowLocalOwner);

    const envelope = <T>(
      ok: boolean,
      data: T | null,
      error: { readonly code: string; readonly message: string } | null,
    ): ApiEnvelope<T> => ({
      ok,
      data,
      error,
      meta: { ts: nowIso(), durationMs: Math.max(0, Date.now() - started) },
    });

    const denyOwnerRequired = (): void => {
      sendJson(
        res,
        403,
        envelope(false, null, {
          code: "OWNER_REQUIRED",
          message: "该接口仅限宿主所有者（owner）访问与操作",
        }),
      );
    };

    const respondDomain = async <T>(result: DomainResult<T>, okStatus = 200): Promise<void> => {
      if (!result.ok) {
        const codeStatus =
          result.code.endsWith("NOT_FOUND")
            ? 404
            : result.code === "POLICY_DENIED" || result.code === "HUMAN_GATE_REQUIRED" || result.code === "HUMAN_GATE_VIOLATION"
              ? 403
              : 400;
        sendJson(res, codeStatus, envelope(false, null, { code: result.code, message: result.message }));
        return;
      }
      if (result.effects.length > 0) {
        await deps.outbox.flush(result.effects);
      }
      sendJson(res, okStatus, envelope(true, result.data, null));
    };

    if (!parsed.ok) {
      sendJson(res, 400, envelope(false, null, { code: parsed.code, message: parsed.message }));
      return;
    }

    const seg = parsed.segments;
    const sp = parsed.searchParams;

    try {
      // ── M0 Core Diagnostics ───────────────────────────────────────────────
      if (method === "GET" && parsed.subpath === "/health") {
        const result = deps.engine.getHealth();
        if (!result.ok) {
          sendJson(res, 500, envelope(false, null, { code: result.code, message: result.message }));
          return;
        }
        const toolsSvc = safeService<DshToolsServiceLike>(deps.ctx, "tools");
        const toolsProbe = listToolsSafe(toolsSvc);
        sendJson(
          res,
          200,
          envelope(
            true,
            {
              ...result.data,
              hostServices: serviceSnapshot(deps.ctx),
              toolsProbe: {
                state: toolsProbe.state,
                count: toolsProbe.tools.length,
                reason: toolsProbe.reason ?? null,
              },
            },
            null,
          ),
        );
        return;
      }

      // ── External Token / Webhook Ingest Endpoints (exempt from owner-only peer gate; use own token/HMAC auth) ──
      if (method === "POST" && parsed.subpath === "/corpus/ingest") {
        if (!deps.corpusIngestClient) {
          sendJson(res, 503, envelope(false, null, { code: "CORPUS_INGEST_UNAVAILABLE", message: "实时语料写入管线未挂载" }));
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const sessionObj = (b.session && typeof b.session === "object" ? b.session : {}) as Record<string, unknown>;
        const rawHost =
          (typeof b.host === "string" && b.host.trim())
          || (typeof sessionObj.host === "string" && sessionObj.host.trim())
          || "protocol_bot";
        const host = rawHost.slice(0, 64);
        const sessionId = (
          (typeof b.sessionId === "string" && b.sessionId.trim())
          || (typeof sessionObj.sessionId === "string" && sessionObj.sessionId.trim())
          || ""
        ).slice(0, 160);

        const bearer = extractBearerToken(req);
        let actorKind = "human";
        let actorId = "owner";
        let boundBotId: string | null = null;
        let channelKind: CorpusChannelKind = "protocol_bot";

        if (bearer) {
          const verified = deps.engine.verifyIngestToken(bearer, { host, requiredScope: "corpus.ingest" });
          if (!verified.ok) {
            const status = verified.code === "TOKEN_HOST_FORBIDDEN" || verified.code === "TOKEN_SCOPE_FORBIDDEN" ? 403 : 401;
            sendJson(res, status, envelope(false, null, { code: verified.code, message: verified.message }));
            return;
          }
          actorKind = "bot";
          boundBotId = verified.data.botId;
          actorId = verified.data.botId ?? `token:${verified.data.tokenId}`;
          channelKind = verified.data.channelKind;
        } else if (isOwner) {
          actorKind = "human";
          actorId = actorFromBody(b, true);
          boundBotId = typeof b.botId === "string" && b.botId.trim() ? b.botId.trim() : null;
          const reqChannel = String(b.channelKind ?? sessionObj.channelKind ?? "protocol_bot");
          channelKind = (["host_native", "cli_executor", "protocol_bot", "im_channel"].includes(reqChannel)
            ? reqChannel
            : "protocol_bot") as CorpusChannelKind;
        } else {
          sendJson(
            res,
            401,
            envelope(false, null, {
              code: "UNAUTHORIZED",
              message: "需要有效的 Bearer 收录令牌（sfct_...）或本地所有者身份方可上报语料",
            }),
          );
          return;
        }

        if (!sessionId) {
          sendJson(res, 400, envelope(false, null, { code: "INVALID_SESSION_ID", message: "sessionId 不能为空" }));
          return;
        }
        const rawSegments = Array.isArray(b.segments) ? b.segments : [];
        const now = nowIso();
        const segments: CorpusSegmentInput[] = [];
        for (const item of rawSegments.slice(0, 200)) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const loc = typeof rec.loc === "string" ? rec.loc.trim() : "";
          const role = ["user", "assistant", "system", "tool"].includes(String(rec.role))
            ? (String(rec.role) as CorpusRole)
            : null;
          const text = typeof rec.text === "string" ? rec.text : "";
          if (!loc || !role || !text.trim()) continue;
          const recordKind: CorpusRecordKind =
            rec.recordKind === "tool_summary"
              ? "tool_summary"
              : rec.recordKind === "reasoning"
                ? "reasoning"
                : "dialogue";
          segments.push({
            host,
            sessionId,
            loc,
            part: typeof rec.part === "number" && Number.isInteger(rec.part) && rec.part >= 0 ? rec.part : 0,
            role,
            occurredAt:
              typeof rec.occurredAt === "string" && rec.occurredAt.trim().length > 0
                ? rec.occurredAt.trim()
                : now,
            text,
            recordKind,
            sourceKind: typeof rec.sourceKind === "string" ? rec.sourceKind : "http_protocol",
            speakerId: typeof rec.speakerId === "string" ? rec.speakerId : actorId,
            speakerName: typeof rec.speakerName === "string" ? rec.speakerName : null,
            toolName: typeof rec.toolName === "string" ? rec.toolName : null,
            toolStatus: typeof rec.toolStatus === "string" ? rec.toolStatus : null,
            ingestMode: "protocol",
          });
        }
        if (segments.length === 0) {
          sendJson(
            res,
            400,
            envelope(false, null, { code: "EMPTY_SEGMENTS", message: "segments 至少需包含 1 条有效片段（loc/role/text）" }),
          );
          return;
        }

        const cwd =
          (typeof b.cwd === "string" && b.cwd.trim())
          || (typeof sessionObj.cwd === "string" && sessionObj.cwd.trim())
          || null;
        const projectId =
          (typeof b.projectId === "string" && b.projectId.trim())
          || (typeof sessionObj.projectId === "string" && sessionObj.projectId.trim())
          || deps.engine.resolveProjectIdByCwd(cwd);
        const rawTier = String(b.privacyTier ?? sessionObj.privacyTier ?? "project_shared");
        const privacyTier: CorpusPrivacyTier =
          rawTier === "owner_private" || rawTier === "external_shared" ? rawTier : "project_shared";

        const ingestPromise = deps.corpusIngestClient.enqueueLive({
          session: {
            host,
            sessionId,
            title:
              typeof b.title === "string"
                ? b.title
                : typeof sessionObj.title === "string"
                  ? sessionObj.title
                  : null,
            cwd,
            projectId,
            botId: boundBotId,
            channelKind,
            externalThreadId:
              typeof b.externalThreadId === "string"
                ? b.externalThreadId
                : typeof sessionObj.externalThreadId === "string"
                  ? sessionObj.externalThreadId
                  : null,
            privacyTier,
            isAnalyst: false,
            startedAt: segments[0]!.occurredAt,
            lastEventAt: segments[segments.length - 1]!.occurredAt,
          },
          segments,
          ingestMode: "protocol",
        });
        await deps.corpusIngestClient.flushNow();
        const ingestRes = await ingestPromise;
        deps.engine.recordCorpusAccess({
          actorKind,
          actorId,
          botId: boundBotId,
          action: "inject",
          targetKind: "corpus_ingest",
          targetRef: `${host}:${sessionId}`,
          privacyTier,
          decision: "allow",
          reason: `http_ingest(accepted=${String(ingestRes.accepted)},inserted=${String(ingestRes.inserted)})`,
        });
        sendJson(res, 201, envelope(true, ingestRes, null));
        return;
      }

      if (
        method === "POST"
        && seg.length === 3
        && seg[0] === "corpus"
        && seg[1] === "im-webhook"
        && SAFE_ID_RE.test(seg[2]!)
      ) {
        const channel = seg[2]!.toLowerCase();
        if (!VALID_IM_CHANNELS.has(channel)) {
          sendJson(
            res,
            400,
            envelope(false, null, {
              code: "INVALID_IM_CHANNEL",
              message: `不支持的 IM 渠道「${seg[2]!}」，仅支持 feishu / wecom / weixin / qq`,
            }),
          );
          return;
        }
        if (!deps.corpusIngestClient) {
          sendJson(res, 503, envelope(false, null, { code: "CORPUS_INGEST_UNAVAILABLE", message: "实时语料写入管线未挂载" }));
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const host = `im:${channel}`;
        const bearer = extractBearerToken(req);
        const sigHeader =
          readHeaderString(req, "x-superfish-signature") || readHeaderString(req, "x-hub-signature-256");
        let actorKind = "bot";
        let actorId = `im:${channel}`;
        let boundBotId: string | null = null;

        if (bearer) {
          const verified = deps.engine.verifyIngestToken(bearer, { host, requiredScope: "corpus.ingest" });
          if (!verified.ok) {
            const status = verified.code === "TOKEN_HOST_FORBIDDEN" || verified.code === "TOKEN_SCOPE_FORBIDDEN" ? 403 : 401;
            sendJson(res, status, envelope(false, null, { code: verified.code, message: verified.message }));
            return;
          }
          boundBotId = verified.data.botId;
          actorId = verified.data.botId ?? `token:${verified.data.tokenId}`;
        } else if (sigHeader) {
          const secretsSetting = deps.engine.getSetting("im_webhook_secrets");
          const channelSecret =
            secretsSetting.ok && secretsSetting.data && typeof secretsSetting.data[channel] === "string"
              ? String(secretsSetting.data[channel]).trim()
              : (process.env.SUPERFISH_IM_WEBHOOK_SECRET ?? "").trim();
          if (!channelSecret || !verifyHmacSha256Signature(bodyRes.rawText, channelSecret, sigHeader)) {
            sendJson(
              res,
              401,
              envelope(false, null, { code: "INVALID_SIGNATURE", message: "IM Webhook HMAC-SHA256 签名校验失败" }),
            );
            return;
          }
          actorId = `im-webhook:${channel}`;
        } else if (isOwner) {
          actorKind = "human";
          actorId = actorFromBody(b, true);
          boundBotId = typeof b.botId === "string" && b.botId.trim() ? b.botId.trim() : null;
        } else {
          sendJson(
            res,
            401,
            envelope(false, null, {
              code: "UNAUTHORIZED",
              message: "IM Webhook 需提供有效 Bearer 收录令牌（sfct_...）或 HMAC-SHA256 签名",
            }),
          );
          return;
        }

        const externalThreadId = (
          (typeof b.externalThreadId === "string" && b.externalThreadId.trim())
          || (typeof b.threadId === "string" && b.threadId.trim())
          || ""
        ).slice(0, 160);
        const text = typeof b.text === "string" ? b.text.trim() : "";
        if (!externalThreadId || !text) {
          sendJson(
            res,
            400,
            envelope(false, null, {
              code: "INVALID_IM_PAYLOAD",
              message: "externalThreadId（或 threadId）与 text 不能为空",
            }),
          );
          return;
        }
        const occurredAt =
          typeof b.occurredAt === "string" && b.occurredAt.trim().length > 0 ? b.occurredAt.trim() : nowIso();
        const messageId =
          typeof b.messageId === "string" && b.messageId.trim().length > 0
            ? b.messageId.trim()
            : `msg_${String(Date.now())}`;
        const speakerId =
          (typeof b.speakerId === "string" && b.speakerId.trim())
          || (typeof b.senderId === "string" && b.senderId.trim())
          || null;
        const speakerName =
          (typeof b.speakerName === "string" && b.speakerName.trim())
          || (typeof b.senderName === "string" && b.senderName.trim())
          || null;
        const role: CorpusRole =
          b.role === "assistant" || b.role === "system" ? b.role : "user";
        const rawTier = String(b.privacyTier ?? "external_shared");
        const privacyTier: CorpusPrivacyTier =
          rawTier === "owner_private" || rawTier === "project_shared" ? rawTier : "external_shared";
        const projectId = typeof b.projectId === "string" && b.projectId.trim() ? b.projectId.trim() : null;

        const ingestPromise = deps.corpusIngestClient.enqueueLive({
          session: {
            host,
            sessionId: externalThreadId,
            title: typeof b.title === "string" && b.title.trim() ? b.title.trim() : `${channel} 会话 ${externalThreadId.slice(0, 12)}`,
            projectId,
            botId: boundBotId,
            channelKind: "im_channel",
            externalThreadId,
            privacyTier,
            isAnalyst: false,
            startedAt: occurredAt,
            lastEventAt: occurredAt,
          },
          segments: [
            {
              host,
              sessionId: externalThreadId,
              loc: `msg=${messageId}`,
              part: 0,
              role,
              msgId: messageId,
              occurredAt,
              text,
              recordKind: "dialogue",
              sourceKind: `im_${channel}`,
              speakerId,
              speakerName,
              ingestMode: "protocol",
            },
          ],
          ingestMode: "protocol",
        });
        await deps.corpusIngestClient.flushNow();
        const ingestRes = await ingestPromise;
        deps.engine.recordCorpusAccess({
          actorKind,
          actorId,
          botId: boundBotId,
          action: "inject",
          targetKind: "im_webhook",
          targetRef: `${host}:${externalThreadId}`,
          privacyTier,
          decision: "allow",
          reason: `im_webhook(${channel},inserted=${String(ingestRes.inserted)})`,
        });
        sendJson(res, 201, envelope(true, { channel, host, externalThreadId, ...ingestRes }, null));
        return;
      }

      // Defense-in-depth: whenever DSH provides an authenticated `peer`, non-owner principals
      // are denied on ALL read (GET) and write endpoints except `/health`.
      if (peer !== undefined && !isOwner) {
        denyOwnerRequired();
        return;
      }

      if (method === "GET" && parsed.subpath === "/overview") {
        await respondDomain(deps.engine.getOverview());
        return;
      }

      if (method === "GET" && parsed.subpath === "/doctor") {
        const verifyChain = sp.get("verifyChain") === "1";
        if (verifyChain) {
          // Yield to event loop before full event hash-chain scan and coalesce concurrent scans
          if (!inFlightVerifyChainDoctor) {
            inFlightVerifyChainDoctor = new Promise<ReturnType<EngineForPanel["runDoctor"]>>((resolve) => {
              setImmediate(() => {
                resolve(deps.engine.runDoctor({ verifyEventChain: true }));
              });
            }).finally(() => {
              inFlightVerifyChainDoctor = null;
            });
          }
          await respondDomain(await inFlightVerifyChainDoctor);
          return;
        }
        await respondDomain(deps.engine.runDoctor({ verifyEventChain: false }));
        return;
      }

      if (method === "GET" && parsed.subpath === "/bots/brief") {
        await respondDomain(deps.engine.listBotsBrief());
        return;
      }

      // ── M1 Projects & Goals & Streams ─────────────────────────────────────
      if (
        await tryHandleGovernanceRoute({
          req,
          res,
          method,
          seg,
          sp,
          isOwner,
          engine: deps.engine,
          outbox: deps.outbox,
          steeringDispatcher: deps.steeringDispatcher,
          getWorkspaceRegistry: deps.getWorkspaceRegistry,
          readJsonBody,
          sendJson: (statusCode, ok, data, error) => sendJson(res, statusCode, envelope(ok, data, error)),
          denyOwnerRequired,
          respondDomain,
          actorFromBody,
          panelAttribution,
        })
      ) {
        return;
      }

      if (method === "GET" && parsed.subpath === "/projects") {
        await respondDomain(deps.engine.listProjects());
        return;
      }

      if (method === "POST" && parsed.subpath === "/projects") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const typeVal = String(b.type ?? "mixed");
        if (!["code", "content", "ops", "mixed"].includes(typeVal)) {
          sendJson(res, 400, envelope(false, null, { code: "INVALID_TYPE", message: "Invalid project type" }));
          return;
        }
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.createProject(
            {
              key: typeof b.key === "string" && b.key.trim().length > 0 ? b.key.trim() : undefined,
              name: String(b.name ?? ""),
              type: typeVal as "code" | "content" | "ops" | "mixed",
              contentKind: b.contentKind === "video" || b.contentKind === "article" ? b.contentKind : null,
              rootPath: typeof b.rootPath === "string" ? b.rootPath : null,
              defaultBotId: typeof b.defaultBotId === "string" && b.defaultBotId.trim() ? b.defaultBotId.trim() : null,
            },
            actor,
            panelAttribution(isOwner, actor),
          ),
          201,
        );
        return;
      }

      if (method === "GET" && seg.length === 2 && seg[0] === "projects" && SAFE_ID_RE.test(seg[1]!)) {
        await respondDomain(deps.engine.getProjectDetail(seg[1]!));
        return;
      }

      if (method === "PATCH" && seg.length === 2 && seg[0] === "projects" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        if (b.type !== undefined && !["code", "content", "ops", "mixed"].includes(String(b.type))) {
          sendJson(res, 400, envelope(false, null, { code: "INVALID_PROJECT_TYPE", message: `不支持的项目类型：${String(b.type)}` }));
          return;
        }
        if (
          b.contentKind !== undefined
          && b.contentKind !== null
          && b.contentKind !== "video"
          && b.contentKind !== "article"
        ) {
          sendJson(res, 400, envelope(false, null, { code: "INVALID_CONTENT_KIND", message: `不支持的内容子类型：${String(b.contentKind)}` }));
          return;
        }
        if (b.status !== undefined && !["active", "paused", "archived"].includes(String(b.status))) {
          sendJson(res, 400, envelope(false, null, { code: "INVALID_PROJECT_STATUS", message: `不支持的项目状态：${String(b.status)}` }));
          return;
        }
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.updateProject(
            seg[1]!,
            {
              ...(typeof b.name === "string" ? { name: b.name } : {}),
              ...(b.type !== undefined ? { type: String(b.type) as "code" | "content" | "ops" | "mixed" } : {}),
              ...(b.contentKind !== undefined
                ? { contentKind: b.contentKind === "video" || b.contentKind === "article" ? b.contentKind : null }
                : {}),
              ...(b.status !== undefined ? { status: String(b.status) as "active" | "paused" | "archived" } : {}),
            },
            actor,
            panelAttribution(isOwner, actor),
          ),
        );
        return;
      }

      if (method === "DELETE" && seg.length === 2 && seg[0] === "projects" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const confirmed = b.confirmed === true || sp.get("confirm") === "1";
        const actor = actorFromBody(b, isOwner);
        const attr = panelAttribution(isOwner, actor, "human_gate:project.delete");
        await respondDomain(
          deps.engine.deleteProject(seg[1]!, {
            confirmed,
            actorId: actor,
            actorKind: attr.actorKind,
            humanApprovalVerified: attr.humanApprovalVerified,
            attribution: attr.attribution,
          }),
        );
        return;
      }

      if (method === "PATCH" && seg.length === 3 && seg[0] === "projects" && seg[2] === "root" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const actor = actorFromBody(bodyRes.body, isOwner);
        const rootPath = bodyRes.body.rootPath === null ? null : String(bodyRes.body.rootPath ?? "");
        await respondDomain(
          deps.engine.bindProjectRoot(seg[1]!, rootPath, actor, panelAttribution(isOwner, actor)),
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "projects" && seg[2] === "roots" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const requestedKind = ["human", "bot", "worker", "panel"].includes(String(b.actorKind))
          ? (String(b.actorKind) as "human" | "bot" | "worker" | "panel")
          : (isOwner ? "human" : "panel");
        if (requestedKind === "human" && !isOwner) {
          denyOwnerRequired();
          return;
        }
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.addProjectRoot({
            projectKey: seg[1]!,
            path: String(b.path ?? ""),
            label: typeof b.label === "string" ? b.label : undefined,
            streamId: typeof b.streamId === "string" && b.streamId.trim() ? b.streamId.trim() : null,
            actorKind: requestedKind,
            actorId: actor,
            attribution: {
              actorKind: requestedKind,
              actorId: actor,
              onBehalfOf: requestedKind === "human" ? "human:owner" : null,
              recordedBy: "panel:http",
              delegationRef: null,
            },
          }),
          201,
        );
        return;
      }

      if (
        method === "DELETE"
        && seg.length === 4
        && seg[0] === "projects"
        && seg[2] === "roots"
        && SAFE_ID_RE.test(seg[1]!)
        && SAFE_ID_RE.test(seg[3]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        await respondDomain(
          deps.engine.removeProjectRoot(seg[1]!, seg[3]!, "owner", panelAttribution(isOwner, "owner")),
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "projects" && seg[2] === "streams" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const attr = panelAttribution(isOwner, actor);
        await respondDomain(
          deps.engine.createStream({
            projectKey: seg[1]!,
            name: String(b.name ?? ""),
            description: typeof b.description === "string" ? b.description : undefined,
            leaderBotId: typeof b.leaderBotId === "string" && b.leaderBotId.trim() ? b.leaderBotId.trim() : null,
            weight: typeof b.weight === "number" ? b.weight : undefined,
            actorKind: attr.actorKind,
            actorId: actor,
            attribution: attr.attribution,
          }),
          201,
        );
        return;
      }

      if (
        method === "PATCH"
        && seg.length === 5
        && seg[0] === "projects"
        && seg[2] === "streams"
        && seg[4] === "leader"
        && SAFE_ID_RE.test(seg[1]!)
        && SAFE_ID_RE.test(seg[3]!)
      ) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const leaderBotId = typeof b.leaderBotId === "string" && b.leaderBotId.trim() ? b.leaderBotId.trim() : null;
        const leaderSessionUid = typeof b.leaderSessionUid === "string" && b.leaderSessionUid.trim() ? b.leaderSessionUid.trim() : undefined;
        await respondDomain(
          deps.engine.updateStreamLeader(
            seg[1]!,
            seg[3]!,
            leaderBotId,
            actor,
            leaderSessionUid,
            panelAttribution(isOwner, actor),
          ),
        );
        return;
      }

      if (method === "PATCH" && seg.length === 3 && seg[0] === "projects" && seg[2] === "governance" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.setProjectGovernance(
            seg[1]!,
            {
              ...(b.defaultBotId !== undefined
                ? { defaultBotId: typeof b.defaultBotId === "string" && b.defaultBotId.trim() ? b.defaultBotId.trim() : null }
                : {}),
              ...(typeof b.leaderQuestionIntercept === "boolean"
                ? { leaderQuestionIntercept: b.leaderQuestionIntercept }
                : {}),
            },
            actor,
            panelAttribution(isOwner, actor),
          ),
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "projects" && seg[2] === "key-results" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const attr = panelAttribution(isOwner, actor);
        const st = ["pending", "in_progress", "at_risk", "achieved"].includes(String(b.status))
          ? (String(b.status) as "pending" | "in_progress" | "at_risk" | "achieved")
          : "pending";
        await respondDomain(
          deps.engine.upsertKeyResult({
            projectKey: seg[1]!,
            krId: typeof b.krId === "string" ? b.krId : undefined,
            streamId: typeof b.streamId === "string" && b.streamId.trim() ? b.streamId.trim() : null,
            title: String(b.title ?? ""),
            acceptance: typeof b.acceptance === "string" ? b.acceptance : undefined,
            status: st,
            ownerBotId: typeof b.ownerBotId === "string" && b.ownerBotId.trim() ? b.ownerBotId.trim() : null,
            progressPct: typeof b.progressPct === "number" ? b.progressPct : undefined,
            actorKind: attr.actorKind,
            actorId: actor,
            attribution: attr.attribution,
          }),
          201,
        );
        return;
      }

      if (method === "DELETE" && seg.length === 2 && seg[0] === "key-results" && SAFE_ID_RE.test(seg[1]!)) {
        await respondDomain(deps.engine.deleteKeyResult(seg[1]!));
        return;
      }

      if (method === "GET" && seg.length === 3 && seg[0] === "projects" && seg[2] === "patrol" && SAFE_ID_RE.test(seg[1]!)) {
        await respondDomain(deps.engine.patrolProject(seg[1]!));
        return;
      }

      if (method === "GET" && parsed.subpath === "/questions") {
        const st = sp.get("status");
        const validStatus =
          st && ["routed_to_leader", "escalated_to_pm", "awaiting_human", "answered", "aborted", "timed_out"].includes(st)
            ? (st as "routed_to_leader" | "escalated_to_pm" | "awaiting_human" | "answered" | "aborted" | "timed_out")
            : undefined;
        await respondDomain(
          deps.engine.listQuestionTickets({
            projectId: sp.get("projectId") ?? undefined,
            status: validStatus,
            limit: Number(sp.get("limit") ?? 50),
          }),
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "questions" && seg[2] === "answer" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const rawAnswers = Array.isArray(b.answers) ? b.answers : [];
        const answers = rawAnswers
          .filter((a): a is Record<string, unknown> => Boolean(a && typeof a === "object"))
          .map((a) => ({
            id: typeof a.id === "string" ? a.id : "",
            selected: Array.isArray(a.selected) ? a.selected.map(String) : [],
            ...(typeof a.custom === "string" ? { custom: a.custom } : {}),
          }));
        const requestedKind = ["human", "bot", "worker", "panel"].includes(String(b.actorKind))
          ? (String(b.actorKind) as "human" | "bot" | "worker" | "panel")
          : (isOwner ? "human" : "panel");
        if (requestedKind === "human" && !isOwner) {
          denyOwnerRequired();
          return;
        }
        const actor = actorFromBody(b, isOwner);
        const attribution = {
          actorKind: requestedKind,
          actorId: actor,
          onBehalfOf: requestedKind === "human" ? "human:owner" : null,
          recordedBy: "panel:http",
          delegationRef: null,
        };
        if (deps.questionRouter) {
          const out = deps.questionRouter.answerTicket({
            ticketId: seg[1]!,
            answers,
            actorKind: requestedKind,
            actorId: actor,
            recordedBy: "panel:http",
            onBehalfOf: requestedKind === "human" ? "human:owner" : null,
            attribution,
          });
          if (!out.ok) {
            const st = out.code === "HUMAN_GATE_REQUIRED" || out.code === "HUMAN_GATE_VIOLATION" ? 403 : 400;
            sendJson(res, st, envelope(false, null, { code: out.code, message: out.message }));
            return;
          }
          sendJson(res, 200, envelope(true, out, null));
          return;
        }
        await respondDomain(
          deps.engine.resolveQuestionTicket({
            ticketId: seg[1]!,
            status: "answered",
            answers,
            handledByKind: requestedKind,
            handledById: actor,
            attribution,
          }),
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "questions" && seg[2] === "escalate" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const target = b.target === "pm" ? "pm" : "human";
        const actorKind = typeof b.actorKind === "string" ? b.actorKind : "bot";
        const actorId = actorFromBody(b, isOwner);
        if (deps.questionRouter && typeof deps.questionRouter.escalateTicket === "function") {
          const esc = await deps.questionRouter.escalateTicket({
            ticketId: seg[1]!,
            target,
            leaderContext: String(b.leaderContext ?? ""),
            recommendation: typeof b.recommendation === "string" ? b.recommendation : undefined,
            actorKind,
            actorId,
          });
          if (!esc.ok) {
            sendJson(res, 400, envelope(false, null, { code: esc.code, message: esc.message }));
            return;
          }
          sendJson(
            res,
            200,
            envelope(
              true,
              {
                ...esc.ticket,
                notifiedPm: esc.notifiedPm,
                ...(esc.alreadyEscalated ? { alreadyEscalated: true } : {}),
                ...(esc.notifyReason ? { notifyReason: esc.notifyReason } : {}),
              },
              null,
            ),
          );
          return;
        }
        await respondDomain(
          deps.engine.escalateQuestionTicket({
            ticketId: seg[1]!,
            target,
            leaderContext: String(b.leaderContext ?? ""),
            recommendation: typeof b.recommendation === "string" ? b.recommendation : undefined,
            actorKind,
            actorId,
          }),
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "projects" && seg[2] === "goal" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.saveProjectGoal(
            seg[1]!,
            String(b.title ?? ""),
            String(b.content ?? ""),
            actor,
            panelAttribution(isOwner, actor),
          ),
          201,
        );
        return;
      }

      if (
        method === "PATCH"
        && seg.length === 5
        && seg[0] === "projects"
        && seg[2] === "streams"
        && seg[4] === "weight"
        && SAFE_ID_RE.test(seg[1]!)
        && SAFE_ID_RE.test(seg[3]!)
      ) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const weight = Number(bodyRes.body.weight);
        const actor = actorFromBody(bodyRes.body, isOwner);
        await respondDomain(
          deps.engine.updateStreamWeight(seg[1]!, seg[3]!, weight, actor, panelAttribution(isOwner, actor)),
        );
        return;
      }

      if (method === "GET" && seg.length === 3 && seg[0] === "docs" && seg[2] === "content" && SAFE_ID_RE.test(seg[1]!)) {
        const compareTo = sp.get("compareTo");
        await respondDomain(deps.engine.readDocContent(seg[1]!, compareTo));
        return;
      }

      // ── M1 Sessions & Presence ────────────────────────────────────────────
      if (method === "GET" && parsed.subpath === "/sessions") {
        const unassignedOnly = sp.get("unassigned") === "1";
        const projectId = sp.get("projectId");
        await respondDomain(deps.engine.listSessions({ projectId, unassignedOnly }));
        return;
      }

      if (method === "POST" && parsed.subpath === "/sessions/sync") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const stats = deps.syncHostSessions
          ? await deps.syncHostSessions()
          : { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0 };
        sendJson(res, 200, envelope(true, stats, null));
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "sessions" && seg[2] === "claim" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.claimSessionToProject(
            seg[1]!,
            String(b.projectId ?? ""),
            typeof b.streamId === "string" ? b.streamId : null,
            actor,
            panelAttribution(isOwner, actor),
          ),
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "sessions" && seg[2] === "unclaim" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const actor = actorFromBody(bodyRes.body, isOwner);
        await respondDomain(
          deps.engine.unclaimSessionFromProject(seg[1]!, actor, panelAttribution(isOwner, actor)),
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "sessions" && seg[2] === "bot" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.switchSessionBot(seg[1]!, String(b.botId ?? ""), actor, panelAttribution(isOwner, actor)),
        );
        return;
      }

      if (method === "GET" && parsed.subpath === "/presence") {
        await respondDomain(deps.engine.listPresence(sp.get("projectId")));
        return;
      }

      // ── M1 Persistent Broadcast Rooms ─────────────────────────────────────
      if (method === "GET" && parsed.subpath === "/rooms") {
        await respondDomain(deps.engine.listRooms(sp.get("projectId")));
        return;
      }

      if (method === "POST" && parsed.subpath === "/rooms") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.createRoom(
            typeof b.projectId === "string" && b.projectId.length > 0 ? b.projectId : null,
            String(b.name ?? ""),
            String(b.topic ?? ""),
            actor,
            panelAttribution(isOwner, actor),
          ),
          201,
        );
        return;
      }

      if (method === "GET" && seg.length === 3 && seg[0] === "rooms" && seg[2] === "messages" && SAFE_ID_RE.test(seg[1]!)) {
        const limit = Number(sp.get("limit") ?? 60);
        await respondDomain(deps.engine.listRoomMessages(seg[1]!, Number.isFinite(limit) ? limit : 60));
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "rooms" && seg[2] === "messages" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const kindVal = String(b.kind ?? "broadcast");
        const validKind = (["broadcast", "handoff", "status", "decision"].includes(kindVal)
          ? kindVal
          : "broadcast") as "broadcast" | "handoff" | "status" | "decision";
        const mentions = Array.isArray(b.mentions)
          ? b.mentions.map((m) => String(m).trim()).filter((m) => m.length > 0)
          : undefined;
        const threadId =
          typeof b.threadId === "string" && b.threadId.trim().length > 0 ? b.threadId.trim() : null;
        const hopCount =
          typeof b.hopCount === "number" && Number.isFinite(b.hopCount) && b.hopCount >= 0
            ? Math.min(16, Math.floor(b.hopCount))
            : 0;
        const recordOnly = b.dispatch === false || mentions?.includes("none") === true;
        const sessionUid = typeof b.sessionUid === "string" ? b.sessionUid : null;
        const botId = typeof b.botId === "string" ? b.botId : null;
        const senderOrigin =
          isOwner && sessionUid === null && botId === null && hopCount === 0
            ? "human_owner"
            : sessionUid !== null || botId !== null || hopCount > 0
              ? "bot"
              : "system";
        await respondDomain(
          deps.engine.postRoomMessage({
            roomId: seg[1]!,
            sessionUid,
            botId,
            actor: actorFromBody(b, isOwner),
            kind: validKind,
            body: String(b.body ?? ""),
            refs: Array.isArray(b.refs) ? b.refs.map(String) : [],
            threadId,
            hopCount,
            mentions,
            deliveryStatus: recordOnly ? "recorded" : "pending",
            deliveryDetail: { senderOrigin },
            dispatch: !recordOnly,
          }),
          201,
        );
        return;
      }

      // ── M2 BOTs & Functions & Writers & Dynamic Delegation ───────────────
      if (method === "GET" && parsed.subpath === "/bots") {
        await respondDomain(deps.engine.listBots());
        return;
      }

      if (method === "POST" && parsed.subpath === "/bots") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.createBot(
            {
              name: String(b.name ?? ""),
              scopeKind: b.scopeKind === "project" ? "project" : "org",
              scopeId: typeof b.scopeId === "string" && b.scopeId.trim() ? b.scopeId.trim() : "org:default",
              personaRef: typeof b.personaRef === "string" ? b.personaRef : null,
              whenText: typeof b.whenText === "string" ? b.whenText : "",
              expectedText: typeof b.expectedText === "string" ? b.expectedText : "",
              avoidText: typeof b.avoidText === "string" ? b.avoidText : "",
              promptContent: typeof b.promptContent === "string" ? b.promptContent : undefined,
            },
            actor,
            panelAttribution(isOwner, actor),
          ),
          201,
        );
        return;
      }

      if (method === "GET" && seg.length === 2 && seg[0] === "bots" && SAFE_ID_RE.test(seg[1]!)) {
        await respondDomain(deps.engine.getBotDetail(seg[1]!));
        return;
      }

      if (method === "GET" && seg.length === 3 && seg[0] === "bots" && seg[2] === "sessions" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        await respondDomain(deps.engine.listSessionsByBot(seg[1]!));
        return;
      }

      if (method === "GET" && seg.length === 3 && seg[0] === "bots" && seg[2] === "memories" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const rawLimit = sp.get("limit");
        const parsedLimit = rawLimit !== null ? Number(rawLimit) : 50;
        await respondDomain(
          deps.engine.listBotSharedMemories(seg[1]!, Number.isFinite(parsedLimit) ? parsedLimit : 50),
        );
        return;
      }

      if (method === "PATCH" && seg.length === 3 && seg[0] === "bots" && seg[2] === "version" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.updateBotVersion(
            seg[1]!,
            {
              whenText: typeof b.whenText === "string" ? b.whenText : undefined,
              expectedText: typeof b.expectedText === "string" ? b.expectedText : undefined,
              avoidText: typeof b.avoidText === "string" ? b.avoidText : undefined,
              promptContent: typeof b.promptContent === "string" ? b.promptContent : undefined,
              personaRef: typeof b.personaRef === "string" ? b.personaRef : undefined,
            },
            actor,
            panelAttribution(isOwner, actor),
          ),
        );
        return;
      }

      // Support both `/bots/:id/freeze-avoid` (client route) and `/bots/:id/avoid/freeze` (canonical REST)
      if (
        method === "POST"
        && seg[0] === "bots"
        && SAFE_ID_RE.test(seg[1] ?? "")
        && ((seg.length === 3 && seg[2] === "freeze-avoid")
          || (seg.length === 4 && seg[2] === "avoid" && seg[3] === "freeze"))
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const actor = actorFromBody(bodyRes.body, isOwner);
        await respondDomain(
          deps.engine.freezeAvoid(
            seg[1]!,
            actor,
            panelAttribution(isOwner, actor, "human_gate:bot.avoid.freeze"),
          ),
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "bots" && seg[2] === "flagship" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const actor = actorFromBody(bodyRes.body, isOwner);
        await respondDomain(
          deps.engine.setFlagshipBot(seg[1]!, actor, panelAttribution(isOwner, actor)),
        );
        return;
      }

      if (
        (method === "POST" || method === "DELETE")
        && seg.length === 5
        && seg[0] === "bots"
        && seg[2] === "functions"
        && seg[4] === "mount"
        && SAFE_ID_RE.test(seg[1]!)
        && SAFE_ID_RE.test(seg[3]!)
      ) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const actor = actorFromBody(bodyRes.body, isOwner);
        const attr = panelAttribution(isOwner, actor);
        if (method === "POST") {
          await respondDomain(
            deps.engine.mountBotFunction(seg[1]!, seg[3]!, String(bodyRes.body.note ?? ""), actor, attr),
          );
        } else {
          await respondDomain(deps.engine.unmountBotFunction(seg[1]!, seg[3]!, actor, attr));
        }
        return;
      }

      if (method === "POST" && seg.length === 4 && seg[0] === "bots" && seg[2] === "writer" && SAFE_ID_RE.test(seg[1]!)) {
        if ((seg[3] === "takeover" || seg[3] === "transfer") && !isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        if (seg[3] === "acquire") {
          await respondDomain(
            deps.engine.acquireBotWriter(seg[1]!, String(b.sessionUid ?? ""), typeof b.ttlMs === "number" ? b.ttlMs : undefined),
          );
          return;
        }
        if (seg[3] === "transfer") {
          await respondDomain(
            deps.engine.transferWriter(
              seg[1]!,
              String(b.fromSessionUid ?? ""),
              String(b.toSessionUid ?? ""),
              String(b.reason ?? ""),
              actor,
              panelAttribution(isOwner, actor),
            ),
          );
          return;
        }
        if (seg[3] === "takeover") {
          await respondDomain(
            deps.engine.takeoverWriter(
              seg[1]!,
              String(b.toSessionUid ?? ""),
              String(b.reason ?? ""),
              actor,
              b.force === true,
              panelAttribution(isOwner, actor, "human_gate:bot.writer.takeover"),
            ),
          );
          return;
        }
      }

      if (method === "GET" && parsed.subpath === "/functions") {
        const st = sp.get("status");
        const validStatus =
          st && ["draft", "review", "published", "blocked", "deprecated", "retired"].includes(st)
            ? (st as "draft" | "review" | "published" | "blocked" | "deprecated" | "retired")
            : undefined;
        await respondDomain(deps.engine.listFunctions(validStatus ? { status: validStatus } : undefined));
        return;
      }

      if (method === "POST" && parsed.subpath === "/functions") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const lvl = b.level === "L1" || b.level === "L2" || b.level === "L3" ? b.level : "L2";
        const st =
          b.status === "draft" || b.status === "review" || b.status === "published" ? b.status : "draft";
        if (st === "published" && !isOwner) {
          denyOwnerRequired();
          return;
        }
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.createFunction(
            {
              slug: String(b.slug ?? b.name ?? ""),
              name: String(b.name ?? ""),
              summary: String(b.summary ?? ""),
              level: lvl,
              status: st,
              covers: Array.isArray(b.covers) ? b.covers.map(String) : [],
              doesNotCover: Array.isArray(b.doesNotCover) ? b.doesNotCover.map(String) : [],
              body: typeof b.body === "string" ? b.body : undefined,
            },
            actor,
            panelAttribution(isOwner, actor, st === "published" ? "human_gate:function.publish" : null),
          ),
          201,
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/functions/import") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const publish = b.publish === true;
        if (publish && !isOwner) {
          denyOwnerRequired();
          return;
        }
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.importFunctionPackage(
            String(b.raw ?? ""),
            actor,
            publish,
            panelAttribution(isOwner, actor, publish ? "human_gate:function.publish" : null),
          ),
          201,
        );
        return;
      }

      if (method === "GET" && seg.length === 2 && seg[0] === "functions" && SAFE_ID_RE.test(seg[1]!)) {
        await respondDomain(deps.engine.getFunctionDetail(seg[1]!));
        return;
      }

      if (method === "GET" && seg.length === 3 && seg[0] === "functions" && seg[2] === "export" && SAFE_ID_RE.test(seg[1]!)) {
        await respondDomain(deps.engine.exportFunctionPackage(seg[1]!));
        return;
      }

      // Support both `PATCH` and `POST` on `/functions/:id/status` (owner-gated!)
      if (
        (method === "PATCH" || method === "POST")
        && seg.length === 3
        && seg[0] === "functions"
        && seg[2] === "status"
        && SAFE_ID_RE.test(seg[1]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const st = String(b.status ?? "");
        if (!["draft", "review", "published", "blocked", "deprecated", "retired"].includes(st)) {
          sendJson(res, 400, envelope(false, null, { code: "INVALID_STATUS", message: `Invalid function status: ${st}` }));
          return;
        }
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.setFunctionStatus(
            seg[1]!,
            st as "draft" | "review" | "published" | "blocked" | "deprecated" | "retired",
            actor,
            typeof b.reason === "string" ? b.reason : undefined,
            panelAttribution(isOwner, actor, st === "published" ? "human_gate:function.publish" : null),
          ),
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "functions" && seg[2] === "cases" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const kind = ["golden", "negative", "calibration", "regression"].includes(String(b.kind))
          ? (String(b.kind) as "golden" | "negative" | "calibration" | "regression")
          : "golden";
        const src = ["manual", "human_tag", "edit_diff", "reject_reason", "replay"].includes(String(b.sourceKind))
          ? (String(b.sourceKind) as "manual" | "human_tag" | "edit_diff" | "reject_reason" | "replay")
          : "manual";
        await respondDomain(
          deps.engine.addFunctionCase(
            seg[1]!,
            {
              kind,
              sourceKind: src,
              sourceRef: typeof b.sourceRef === "string" ? b.sourceRef : "",
              title: String(b.title ?? ""),
              expectedBehavior: String(b.expectedBehavior ?? ""),
              avoidBehavior: typeof b.avoidBehavior === "string" ? b.avoidBehavior : "",
            },
            actor,
            panelAttribution(isOwner, actor),
          ),
          201,
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/delegation/plan") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        await respondDomain(
          deps.engine.planDelegation({
            taskSummary: String(b.taskSummary ?? ""),
            requiredFunctionSlugs: Array.isArray(b.requiredFunctionSlugs) ? b.requiredFunctionSlugs.map(String) : undefined,
            preferredBotId: typeof b.preferredBotId === "string" ? b.preferredBotId : null,
            excludeBotIds: Array.isArray(b.excludeBotIds) ? b.excludeBotIds.map(String) : undefined,
          }),
        );
        return;
      }

      // ── M3 Search, Provenance, Memories, Vault, Inject & Push ────────────
      if (method === "GET" && parsed.subpath === "/search") {
        const q = sp.get("q") ?? "";
        const caller = sp.get("caller") === "ai" ? "ai" : "human";
        const includeCorpus = sp.get("includeCorpus") !== "0";
        const limit = Number(sp.get("limit") ?? 20);
        await respondDomain(
          deps.engine.searchFederated({
            query: q,
            caller,
            includeCorpus,
            scopeKind: sp.get("scopeKind") ?? undefined,
            scopeId: sp.get("scopeId") ?? undefined,
            limit: Number.isFinite(limit) ? limit : 20,
          }),
        );
        return;
      }

      if (method === "GET" && seg.length === 3 && seg[0] === "provenance" && SAFE_ID_RE.test(seg[2]!)) {
        const validKinds: readonly ProvenanceNodeKind[] = [
          "memory",
          "vault_doc",
          "corpus_segment",
          "event",
          "doc",
          "function",
          "session",
          "project",
          "bot",
          "admission",
        ];
        if (!validKinds.includes(seg[1]! as ProvenanceNodeKind)) {
          sendJson(res, 400, envelope(false, null, { code: "INVALID_PROVENANCE_KIND", message: `Unsupported kind: ${seg[1]}` }));
          return;
        }
        await respondDomain(deps.engine.resolveProvenance2Hop(seg[1]! as ProvenanceNodeKind, seg[2]!));
        return;
      }

      if (method === "GET" && parsed.subpath === "/memories") {
        const limit = Number(sp.get("limit") ?? 80);
        await respondDomain(
          deps.engine.listMemories({
            scopeKind: sp.get("scopeKind") ?? undefined,
            kind: sp.get("kind") ?? undefined,
            aiVisibleOnly: sp.get("aiVisibleOnly") === "1",
            limit: Number.isFinite(limit) ? limit : 80,
          }),
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/memories") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const scopeKind = ["project", "role", "bot", "session"].includes(String(b.scopeKind))
          ? (String(b.scopeKind) as "project" | "role" | "bot" | "session")
          : "project";
        const kind = ["fact", "rule", "lesson", "procedure", "episode", "identity", "artifact", "preference"].includes(String(b.kind))
          ? (String(b.kind) as "fact" | "rule" | "lesson" | "procedure" | "episode" | "identity" | "artifact" | "preference")
          : "fact";
        await respondDomain(
          deps.engine.writeMemory({
            scopeKind,
            scopeId: String(b.scopeId ?? "default"),
            kind,
            title: String(b.title ?? ""),
            body: String(b.body ?? ""),
            tags: Array.isArray(b.tags) ? b.tags.map(String) : [],
            aiVisible: b.aiVisible !== false,
            createdByKind: isOwner ? "human" : "worker",
            createdById: actor,
            origin: isOwner ? "human" : "import",
          }),
          201,
        );
        return;
      }

      if (method === "PATCH" && seg.length === 3 && seg[0] === "memories" && seg[2] === "visibility" && SAFE_ID_RE.test(seg[1]!)) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const actor = actorFromBody(bodyRes.body, isOwner);
        await respondDomain(
          deps.engine.setMemoryAiVisible(seg[1]!, bodyRes.body.aiVisible === true, actor, panelAttribution(isOwner, actor)),
        );
        return;
      }

      if (method === "GET" && parsed.subpath === "/vault/docs") {
        const limit = Number(sp.get("limit") ?? 150);
        await respondDomain(
          deps.engine.listVaultDocs({
            query: sp.get("q") ?? undefined,
            aiVisibleOnly: sp.get("aiVisibleOnly") === "1",
            limit: Number.isFinite(limit) ? limit : 150,
          }),
        );
        return;
      }

      if (method === "GET" && seg.length === 3 && seg[0] === "vault" && seg[1] === "docs" && SAFE_ID_RE.test(seg[2]!)) {
        await respondDomain(deps.engine.getVaultDocDetail(seg[2]!));
        return;
      }

      if (
        method === "PATCH"
        && seg.length === 4
        && seg[0] === "vault"
        && seg[1] === "docs"
        && seg[3] === "visibility"
        && SAFE_ID_RE.test(seg[2]!)
      ) {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const actor = actorFromBody(bodyRes.body, isOwner);
        await respondDomain(
          deps.engine.setVaultDocAiVisible(seg[2]!, bodyRes.body.aiVisible === true, actor, panelAttribution(isOwner, actor)),
        );
        return;
      }

      if (method === "GET" && parsed.subpath === "/vault/broken-links") {
        await respondDomain(deps.engine.listVaultBrokenLinks());
        return;
      }

      if (method === "GET" && parsed.subpath === "/vault/batches") {
        await respondDomain(deps.engine.listVaultImportBatches());
        return;
      }

      if (method === "POST" && parsed.subpath === "/vault/ingest") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const attr = panelAttribution(isOwner, actor);
        const sourceKind = ["feishu", "markdown", "folder", "ai_ingest"].includes(String(b.sourceKind))
          ? (String(b.sourceKind) as "feishu" | "markdown" | "folder" | "ai_ingest")
          : "feishu";
        const files = Array.isArray(b.files)
          ? b.files
              .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === "object"))
              .map((f) => ({
                relPath: String(f.relPath ?? ""),
                content: String(f.content ?? ""),
                aiVisible: f.aiVisible !== false,
              }))
          : [];
        await respondDomain(
          deps.engine.ingestVaultBatch({
            sourceKind,
            sourceLabel: String(b.sourceLabel ?? "批量录入"),
            files,
            actorKind: attr.actorKind,
            actorId: actor,
            attribution: attr.attribution,
          }),
          201,
        );
        return;
      }

      if (
        method === "POST"
        && seg.length === 4
        && seg[0] === "vault"
        && seg[1] === "batches"
        && seg[3] === "rollback"
        && SAFE_ID_RE.test(seg[2]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const actor = actorFromBody(bodyRes.body, isOwner);
        await respondDomain(
          deps.engine.rollbackImportBatch(
            seg[2]!,
            String(bodyRes.body.reason ?? "owner_rollback"),
            actor,
            panelAttribution(isOwner, actor),
          ),
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/inject/preview") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        await respondDomain(
          deps.engine.assembleInjectContext({
            botId: String(b.botId ?? ""),
            projectId: typeof b.projectId === "string" ? b.projectId : null,
            sessionUid: typeof b.sessionUid === "string" ? b.sessionUid : null,
            query: typeof b.query === "string" ? b.query : undefined,
            maxMemories: typeof b.maxMemories === "number" ? b.maxMemories : 5,
          }),
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/push/evaluate") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        await respondDomain(
          deps.engine.evaluatePushCandidates({
            sessionUid: typeof b.sessionUid === "string" ? b.sessionUid : undefined,
            projectId: typeof b.projectId === "string" ? b.projectId : null,
            query: typeof b.query === "string" ? b.query : undefined,
          }),
        );
        return;
      }

      // ── M4 DecisionHub (Ready-Only), HumanSignalBus & AiTaskWorker ───────
      if (method === "GET" && parsed.subpath === "/evolution/inbox") {
        deps.analysisRunner?.reapStaleRunningBatches();
        await respondDomain(deps.engine.getEvolutionInbox());
        return;
      }

      if (method === "POST" && parsed.subpath === "/evolution/proposals") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const kind = ["rule", "lesson", "procedure", "preference"].includes(String(b.kind))
          ? (String(b.kind) as "rule" | "lesson" | "procedure" | "preference")
          : "lesson";
        const actor = actorFromBody(b, isOwner);
        const rawProposedBy = typeof b.proposedBy === "string" && b.proposedBy.trim().length > 0 ? b.proposedBy.trim() : "";
        // NEVER trust client-supplied `"human:..."` prefix to escalate proposerKind!
        const safeProposedBy = isOwner
          ? (rawProposedBy || `human:${actor}`)
          : (rawProposedBy && !/^human:/i.test(rawProposedBy)
              ? rawProposedBy
              : `panel:${actor.replace(/^human:/i, "")}`);
        await respondDomain(
          deps.engine.proposeEvolutionItem({
            scopeId: String(b.scopeId ?? "general"),
            kind,
            title: String(b.title ?? ""),
            body: String(b.body ?? ""),
            proposedBy: safeProposedBy,
            proposerKind: isOwner ? "human" : "panel",
            attribution: panelAttribution(isOwner, actor).attribution,
            autoPreflight: b.autoPreflight !== false,
          }),
          201,
        );
        return;
      }

      if (
        method === "POST"
        && seg.length === 4
        && seg[0] === "evolution"
        && seg[1] === "proposals"
        && SAFE_ID_RE.test(seg[2]!)
      ) {
        if ((seg[3] === "adopt" || seg[3] === "reject" || seg[3] === "snooze") && !isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const proposalId = seg[2]!;
        const actor = actorFromBody(b, isOwner);
        const attr = panelAttribution(isOwner, actor);
        if (seg[3] === "preflight") {
          await respondDomain(deps.engine.preflightEvolutionProposal(proposalId));
          return;
        }
        if (seg[3] === "adopt") {
          await respondDomain(
            deps.engine.adoptEvolutionProposal({
              proposalId,
              editedTitle: typeof b.title === "string" ? b.title : undefined,
              editedBody: typeof b.body === "string" ? b.body : undefined,
              note: typeof b.note === "string" ? b.note : undefined,
              actorKind: attr.actorKind,
              actorId: actor,
              attribution: attr.attribution,
            }),
          );
          return;
        }
        if (seg[3] === "reject") {
          await respondDomain(
            deps.engine.rejectEvolutionProposal({
              proposalId,
              reason: String(b.reason ?? ""),
              actorKind: attr.actorKind,
              actorId: actor,
              attribution: attr.attribution,
            }),
          );
          return;
        }
        if (seg[3] === "snooze") {
          await respondDomain(
            deps.engine.snoozeEvolutionProposal({
              proposalId,
              reason: typeof b.reason === "string" ? b.reason : undefined,
              actorId: actor,
            }),
          );
          return;
        }
      }

      if (method === "POST" && parsed.subpath === "/evolution/signals/case-tag") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const attr = panelAttribution(isOwner, actor);
        await respondDomain(
          deps.engine.recordConversationCaseTag({
            scopeId: String(b.scopeId ?? "general"),
            kind: b.kind === "negative" ? "negative" : "golden",
            title: String(b.title ?? ""),
            excerpt: String(b.excerpt ?? ""),
            note: typeof b.note === "string" ? b.note : undefined,
            sessionId: typeof b.sessionId === "string" ? b.sessionId : undefined,
            actorKind: attr.actorKind,
            actorId: actor,
            attribution: attr.attribution,
          }),
          201,
        );
        return;
      }

      if (method === "GET" && parsed.subpath === "/evolution/tasks") {
        await respondDomain(deps.engine.listAiTasks(40));
        return;
      }

      if (method === "POST" && parsed.subpath === "/evolution/tasks/enqueue") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        await respondDomain(
          deps.engine.enqueueAiTask({
            kind: String(b.kind ?? "judge"),
            scope: typeof b.scope === "string" ? b.scope : "global",
            payload: (b.payload && typeof b.payload === "object" ? b.payload : {}) as Record<string, unknown>,
            estimateUnits: typeof b.estimateUnits === "number" ? b.estimateUnits : 1,
          }),
          201,
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/evolution/tasks/tick") {
        const outcome = deps.triggerWorkerTick ? await deps.triggerWorkerTick() : { status: "idle" };
        sendJson(res, 200, envelope(true, outcome, null));
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "approvals" && seg[2] === "decide" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const attr = panelAttribution(isOwner, actor, `approval:${seg[1]!}`);
        await respondDomain(
          deps.engine.decideHighRiskApproval({
            approvalId: seg[1]!,
            decision: b.decision === "approved" ? "approved" : "rejected",
            actorKind: attr.actorKind,
            actorId: actor,
            note: typeof b.note === "string" ? b.note : undefined,
            attribution: attr.attribution,
          }),
        );
        return;
      }

      if (method === "GET" && parsed.subpath === "/analysis/overview") {
        deps.analysisRunner?.reapStaleRunningBatches();
        await respondDomain(deps.engine.getAnalysisOverview());
        return;
      }

      if (method === "POST" && parsed.subpath === "/analysis/batches/pull") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const gk = ["vault_analysis", "corpus_triage", "corpus_distill"].includes(String(b.groupKind))
          ? (String(b.groupKind) as "vault_analysis" | "corpus_triage" | "corpus_distill")
          : "vault_analysis";
        const order = b.order === "oldest" ? "oldest" : "newest";
        const includeSubagents = b.includeSubagents === true;
        const analystSessionUid = typeof b.analystSessionUid === "string" ? b.analystSessionUid : null;
        const pulled = deps.engine.pullNextAnalysisBatch({
          groupKind: gk,
          batchSize: typeof b.batchSize === "number" ? b.batchSize : undefined,
          analystSessionUid,
          order,
          includeSubagents,
        });
        if (!pulled.ok) {
          await respondDomain(pulled);
          return;
        }
        if (analystSessionUid && analystSessionUid.trim().length > 0) {
          deps.onAnalystSessionMarked?.({
            host: "dsh",
            sessionId: analystSessionUid.trim(),
            sessionUid: analystSessionUid.trim(),
          });
        }
        const shouldAutoRun = b.autoRun === true && pulled.data.items.length > 0 && Boolean(deps.analysisRunner);
        if (shouldAutoRun && deps.analysisRunner) {
          deps.analysisRunner.startBatch(pulled.data.batch, pulled.data.items);
        }
        if (pulled.effects.length > 0) {
          await deps.outbox.flush(pulled.effects);
        }
        sendJson(
          res,
          201,
          envelope(
            true,
            {
              batch: pulled.data.batch,
              items: pulled.data.items,
              running: shouldAutoRun,
            },
            null,
          ),
        );
        return;
      }

      if (
        method === "POST"
        && seg.length === 4
        && seg[0] === "analysis"
        && seg[1] === "batches"
        && seg[3] === "abort"
        && SAFE_ID_RE.test(seg[2]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const batchId = seg[2]!;
        if (deps.analysisRunner) {
          const aborted = deps.analysisRunner.abortBatch(batchId);
          if (!aborted.ok) {
            sendJson(res, 404, envelope(false, null, { code: "BATCH_NOT_FOUND", message: aborted.message ?? `未找到分析批次：${batchId}` }));
            return;
          }
          sendJson(res, 200, envelope(true, aborted, null));
          return;
        }
        await respondDomain(
          deps.engine.failAnalysisBatch(batchId, "已由用户手动中止", undefined, "aborted"),
        );
        return;
      }

      if (
        method === "POST"
        && seg.length === 4
        && seg[0] === "analysis"
        && seg[1] === "batches"
        && seg[3] === "report"
        && SAFE_ID_RE.test(seg[2]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const classifications = Array.isArray(b.classifications)
          ? b.classifications
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
              .map((x) => ({
                docId: String(x.docId ?? ""),
                category: String(x.category ?? ""),
                summary: typeof x.summary === "string" ? x.summary : "",
              }))
          : undefined;
        const triageVerdicts = Array.isArray(b.triageVerdicts)
          ? b.triageVerdicts
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
              .map((x) => ({
                segmentId: Number(x.segmentId),
                verdict: (x.verdict === "high_value" || x.verdict === "junk" ? x.verdict : "skip") as "high_value" | "junk" | "skip",
                reason: typeof x.reason === "string" ? x.reason : "",
                botId: typeof x.botId === "string" ? x.botId : null,
              }))
          : undefined;
        const proposals = Array.isArray(b.proposals)
          ? b.proposals
              .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
              .map((x) => ({
                scopeId: String(x.scopeId ?? "general"),
                kind: (["rule", "lesson", "procedure", "preference"].includes(String(x.kind))
                  ? String(x.kind)
                  : "lesson") as "rule" | "lesson" | "procedure" | "preference",
                title: String(x.title ?? ""),
                body: String(x.body ?? ""),
              }))
          : undefined;
        await respondDomain(
          deps.engine.reportAnalysisBatch({
            batchId: seg[2]!,
            classifications,
            triageVerdicts,
            proposals,
            actorId: actorFromBody(b, isOwner),
          }),
        );
        return;
      }

      // ── M5 Settings, Executors, 6-Layer Policies, Budgets, Backups & Flagship Preset
      if (method === "GET" && parsed.subpath === "/llm/models") {
        const llmSvc = deps.llm ?? safeService<DshLlmRuntimeLike>(deps.ctx, "llm");
        const defaultModelSvc =
          deps.agentDefaultModel ?? safeService<DshAgentDefaultModelLike>(deps.ctx, "agentDefaultModel");

        let defaultSelection: { readonly provider: string; readonly model: string } | null = null;
        try {
          const sel = defaultModelSvc?.currentSelection?.();
          if (
            sel
            && typeof sel.provider === "string"
            && sel.provider.trim().length > 0
            && typeof sel.model === "string"
            && sel.model.trim().length > 0
          ) {
            defaultSelection = { provider: sel.provider.trim(), model: sel.model.trim() };
          }
        } catch {
          defaultSelection = null;
        }

        const providers: Array<{
          readonly id: string;
          readonly name: string;
          readonly models: ReadonlyArray<{
            readonly id: string;
            readonly name: string;
            readonly description?: string;
            readonly ref: string;
          }>;
        }> = [];

        if (llmSvc && typeof llmSvc.listProviders === "function") {
          try {
            const rawProviders = await llmSvc.listProviders();
            for (const p of rawProviders) {
              const pId = typeof p === "string" ? p.trim() : String(p?.id ?? "").trim();
              if (!pId) continue;
              const pName = typeof p === "string" ? pId : (String(p?.name ?? "").trim() || pId);
              const models: Array<{
                readonly id: string;
                readonly name: string;
                readonly description?: string;
                readonly ref: string;
              }> = [];
              if (typeof llmSvc.listModels === "function") {
                try {
                  const rawModels = await llmSvc.listModels(pId);
                  for (const m of rawModels) {
                    if (typeof m === "string" && m.trim()) {
                      const mId = m.trim();
                      models.push({ id: mId, name: mId, ref: `model:${pId}/${mId}` });
                    } else if (m && typeof m === "object") {
                      const mId = String(m.id ?? m.model ?? "").trim();
                      if (!mId) continue;
                      const mName = typeof m.name === "string" && m.name.trim() ? m.name.trim() : mId;
                      const desc =
                        typeof m.description === "string" && m.description.trim()
                          ? m.description.trim()
                          : undefined;
                      models.push({
                        id: mId,
                        name: mName,
                        ...(desc ? { description: desc } : {}),
                        ref: `model:${pId}/${mId}`,
                      });
                    }
                  }
                } catch {
                  // Single provider catalog error must not block other providers
                }
              }
              providers.push({ id: pId, name: pName, models });
            }
          } catch {
            // Graceful fallback when llm service throws
          }
        }

        sendJson(res, 200, envelope(true, { defaultSelection, providers }, null));
        return;
      }

      if (method === "GET" && parsed.subpath === "/settings/overview") {
        const quietSetting = deps.engine.getSetting("quiet_mode");
        const autoAnswerSetting = deps.engine.getSetting("auto_answer_questions");
        const themeSetting = deps.engine.getSetting("theme_mode");
        const budgets = deps.engine.listBudgets();
        const deciders = deps.engine.listDeciders();
        const executors = deps.engine.listExecutors();
        const policies = deps.engine.listPolicies();
        const audits = deps.engine.listAudits(50);
        const backups = deps.engine.listBackups();
        sendJson(
          res,
          200,
          envelope(true, {
            prefs: {
              quietMode: Boolean(quietSetting.ok && quietSetting.data?.enabled === true),
              autoAnswerQuestions: Boolean(autoAnswerSetting.ok && autoAnswerSetting.data?.enabled === true),
              themeMode:
                themeSetting.ok && typeof themeSetting.data?.mode === "string"
                  ? themeSetting.data.mode
                  : "auto",
            },
            budgets: budgets.ok ? budgets.data : [],
            deciders: deciders.ok ? deciders.data : [],
            executors: executors.ok ? executors.data : [],
            policies: policies.ok ? policies.data : [],
            audits: audits.ok ? audits.data : [],
            backups: backups.ok ? backups.data : [],
          }, null),
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/settings/prefs") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const attr = panelAttribution(isOwner, actor);
        const collectedEffects: Effect[] = [];

        if (typeof b.quietMode === "boolean") {
          const r = deps.engine.updateSettings("quiet_mode", { enabled: b.quietMode }, actor, attr);
          if (!r.ok) {
            await respondDomain(r);
            return;
          }
          collectedEffects.push(...r.effects);
        }
        if (typeof b.autoAnswerQuestions === "boolean") {
          const r = deps.engine.updateSettings("auto_answer_questions", { enabled: b.autoAnswerQuestions }, actor, attr);
          if (!r.ok) {
            await respondDomain(r);
            return;
          }
          collectedEffects.push(...r.effects);
        }
        if (b.themeMode === "auto" || b.themeMode === "light" || b.themeMode === "dark") {
          const r = deps.engine.updateSettings("theme_mode", { mode: b.themeMode }, actor, attr);
          if (!r.ok) {
            await respondDomain(r);
            return;
          }
          collectedEffects.push(...r.effects);
        }

        if (collectedEffects.length > 0) {
          await deps.outbox.flush(collectedEffects);
        }
        sendJson(res, 200, envelope(true, { saved: true }, null));
        return;
      }

      if (method === "POST" && parsed.subpath === "/settings/budget") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.setBudgetLimit(
            String(b.scope ?? "global"),
            Number(b.limitUnits ?? 8),
            actor,
            panelAttribution(isOwner, actor),
          ),
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/settings/deciders") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.upsertDecider(
            {
              deciderId: typeof b.deciderId === "string" ? b.deciderId : undefined,
              kind: String(b.kind ?? "review"),
              tierTag: String(b.tierTag ?? "standard"),
              targetKind: b.targetKind === "impl" ? "impl" : "model",
              targetRef: String(b.targetRef ?? ""),
              enabled: b.enabled !== false,
            },
            actor,
            panelAttribution(isOwner, actor),
          ),
          201,
        );
        return;
      }

      if (method === "GET" && parsed.subpath === "/executors") {
        await respondDomain(deps.engine.listExecutors());
        return;
      }

      if (method === "POST" && parsed.subpath === "/executors") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const kind = ["cli_codex", "cli_kimi", "cli_claude", "cli_custom", "channel_webhook"].includes(String(b.kind))
          ? (String(b.kind) as "cli_codex" | "cli_kimi" | "cli_claude" | "cli_custom" | "channel_webhook")
          : "cli_custom";
        const cwdPolicy = ["project_root", "explicit", "readonly"].includes(String(b.cwdPolicy))
          ? (String(b.cwdPolicy) as "project_root" | "explicit" | "readonly")
          : "project_root";
        const capabilityTier = ["local", "remote", "restricted"].includes(String(b.capabilityTier))
          ? (String(b.capabilityTier) as "local" | "remote" | "restricted")
          : "local";
        await respondDomain(
          deps.engine.upsertExecutor(
            {
              executorId: typeof b.executorId === "string" ? b.executorId : undefined,
              kind,
              name: String(b.name ?? ""),
              command: String(b.command ?? ""),
              args: Array.isArray(b.args) ? b.args.map(String) : [],
              cwdPolicy,
              capabilityTier,
              enabled: b.enabled !== false,
              config: (b.config && typeof b.config === "object" ? b.config : {}) as Record<string, unknown>,
            },
            actor,
            panelAttribution(isOwner, actor),
          ),
          201,
        );
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "executors" && seg[2] === "probe" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        if (!deps.executorRunner) {
          sendJson(res, 503, envelope(false, null, { code: "RUNNER_UNAVAILABLE", message: "Executor runner not attached" }));
          return;
        }
        const probe = await deps.executorRunner.probe(seg[1]!);
        sendJson(res, 200, envelope(true, probe, null));
        return;
      }

      if (method === "POST" && seg.length === 3 && seg[0] === "executors" && seg[2] === "dispatch" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        if (!deps.executorRunner) {
          sendJson(res, 503, envelope(false, null, { code: "RUNNER_UNAVAILABLE", message: "Executor runner not attached" }));
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actorKind = ["human", "principal", "citizen", "bot", "worker", "plugin", "panel"].includes(String(b.actorKind))
          ? (String(b.actorKind) as ActorKind)
          : "human";
        const actor = actorFromBody(b, isOwner);
        const out = await deps.executorRunner.dispatch({
          executorId: seg[1]!,
          actorKind,
          actorId: actor,
          cwd: typeof b.cwd === "string" ? b.cwd : undefined,
          extraArgs: Array.isArray(b.extraArgs) ? b.extraArgs.map(String) : undefined,
          dryRun: b.dryRun !== false,
          humanApprovalId: typeof b.humanApprovalId === "string" ? b.humanApprovalId : undefined,
          humanConfirmed: b.humanConfirmed === true,
          verifiedHumanOwner: isOwner,
          summary: typeof b.summary === "string" ? b.summary : undefined,
          attribution: {
            actorKind,
            actorId: actor,
            onBehalfOf: isOwner ? "human:owner" : null,
            recordedBy: "panel:http",
            delegationRef: typeof b.humanApprovalId === "string" ? b.humanApprovalId : null,
          },
        });
        sendJson(res, out.ok ? 200 : 403, envelope(out.ok, out, out.ok ? null : { code: out.code, message: out.message }));
        return;
      }

      if (method === "DELETE" && seg.length === 2 && seg[0] === "executors" && SAFE_ID_RE.test(seg[1]!)) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        await respondDomain(
          deps.engine.deleteExecutor(seg[1]!, "owner", panelAttribution(isOwner, "owner")),
        );
        return;
      }

      if (method === "GET" && parsed.subpath === "/policies") {
        await respondDomain(deps.engine.listPolicies());
        return;
      }

      if (method === "POST" && parsed.subpath === "/policies") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const attr = panelAttribution(isOwner, actor);
        const subjectKind = ["principal", "citizen", "bot", "worker", "plugin", "panel"].includes(String(b.subjectKind))
          ? (String(b.subjectKind) as "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel")
          : "bot";
        const scopeKind = ["project", "stream", "repo", "worktree", "doc", "session", "memory_scope", "channel", "host", "global"].includes(String(b.scopeKind))
          ? (String(b.scopeKind) as "project" | "stream" | "repo" | "worktree" | "doc" | "session" | "memory_scope" | "channel" | "host" | "global")
          : "global";
        await respondDomain(
          deps.engine.createPolicy({
            subjectKind,
            subjectId: String(b.subjectId ?? ""),
            capability: String(b.capability ?? ""),
            scopeKind,
            scopeId: typeof b.scopeId === "string" ? b.scopeId : "*",
            effect: b.effect === "deny" ? "deny" : "allow",
            grantedBy: actor,
            reason: typeof b.reason === "string" ? b.reason : "",
            actorKind: attr.actorKind,
            attribution: attr.attribution,
          }),
          201,
        );
        return;
      }

      // Support both `DELETE /policies/:id` and `POST /policies/:id/revoke` (owner-gated!)
      if (
        ((method === "DELETE" && seg.length === 2 && seg[0] === "policies" && SAFE_ID_RE.test(seg[1]!))
          || (method === "POST" && seg.length === 3 && seg[0] === "policies" && seg[2] === "revoke" && SAFE_ID_RE.test(seg[1]!)))
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const actor = actorFromBody(bodyRes.body, isOwner);
        await respondDomain(
          deps.engine.revokePolicy(
            seg[1]!,
            actor,
            typeof bodyRes.body.reason === "string" ? bodyRes.body.reason : undefined,
            panelAttribution(isOwner, actor),
          ),
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/policies/evaluate") {
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actorKind = ["human", "principal", "citizen", "bot", "worker", "plugin", "panel"].includes(String(b.actorKind))
          ? (String(b.actorKind) as ActorKind)
          : "bot";
        const scopeKind = ["project", "stream", "repo", "worktree", "doc", "session", "memory_scope", "channel", "host", "global"].includes(String(b.scopeKind))
          ? (String(b.scopeKind) as "project" | "stream" | "repo" | "worktree" | "doc" | "session" | "memory_scope" | "channel" | "host" | "global")
          : "global";
        await respondDomain(
          deps.engine.evaluatePolicy({
            actorKind,
            actorId: String(b.actorId ?? ""),
            capability: String(b.capability ?? ""),
            scopeKind,
            scopeId: String(b.scopeId ?? "*"),
            humanApprovalVerified: isOwner && b.humanApprovalVerified === true,
            writeAudit: b.writeAudit !== false,
            attribution: {
              actorKind,
              actorId: String(b.actorId ?? "unknown"),
              onBehalfOf: isOwner ? "human:owner" : null,
              recordedBy: "panel:http",
              delegationRef: null,
            },
          }),
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/backup/run") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        const actor = bodyRes.ok ? actorFromBody(bodyRes.body, isOwner) : "owner";
        const includeCorpus =
          bodyRes.ok && typeof bodyRes.body.includeCorpus === "boolean"
            ? bodyRes.body.includeCorpus
            : undefined;
        const backupRes = await deps.engine.runBackup(actor, {
          ...panelAttribution(isOwner, actor),
          ...(includeCorpus !== undefined ? { includeCorpus } : {}),
        });
        await respondDomain(backupRes, 201);
        return;
      }

      if (method === "POST" && parsed.subpath === "/flagship/apply-preset") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        const actor = bodyRes.ok ? actorFromBody(bodyRes.body, isOwner) : "owner";
        await respondDomain(
          deps.engine.applyFlagshipPreset(actor, panelAttribution(isOwner, actor)),
        );
        return;
      }

      // ── M5 Attention Queue & Unified Channel Notification (`sf_attention`) ─
      if (method === "GET" && parsed.subpath === "/attention") {
        const rawStatus = sp.get("status")?.trim() ?? "";
        const validStatuses: ReadonlySet<string> = new Set([
          "open",
          "delivered",
          "acked",
          "snoozed",
          "dismissed",
          "escalated",
          "expired",
          "suppressed",
        ]);
        const status = validStatuses.has(rawStatus) ? (rawStatus as AttentionStatus) : undefined;
        const projectId = sp.get("projectId")?.trim() || undefined;
        const topicKey = sp.get("topicKey")?.trim() || undefined;
        const rawLimit = Number(sp.get("limit"));
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : undefined;
        await respondDomain(
          deps.engine.listAttentionItems({
            status,
            projectId,
            topicKey,
            limit,
          }),
        );
        return;
      }

      if (
        method === "POST"
        && seg.length === 3
        && seg[0] === "attention"
        && (seg[2] === "ack" || seg[2] === "dismiss")
        && SAFE_ID_RE.test(seg[1]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const actor = actorFromBody(bodyRes.body, isOwner);
        const attr = panelAttribution(isOwner, actor);
        const resDomain =
          seg[2] === "ack"
            ? deps.engine.ackAttentionItem(seg[1]!, actor, attr)
            : deps.engine.dismissAttentionItem(seg[1]!, actor, attr);
        await respondDomain(resDomain);
        return;
      }

      if (method === "POST" && parsed.subpath === "/notify") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        if (!deps.channelNotifier) {
          sendJson(
            res,
            503,
            envelope(false, null, {
              code: "NOTIFIER_UNAVAILABLE",
              message: "ChannelNotifier not attached",
            }),
          );
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actorKind = ["human", "principal", "citizen", "bot", "worker", "plugin", "panel"].includes(
          String(b.actorKind),
        )
          ? (String(b.actorKind) as ActorKind)
          : "human";
        const actor = actorFromBody(b, isOwner);
        const style: NotificationStyle = b.style === "direct" ? "direct" : "notify";
        const validKinds: ReadonlySet<string> = new Set([
          "stuck",
          "ready",
          "done",
          "review",
          "approval",
          "alert",
          "digest",
        ]);
        const kind = validKinds.has(String(b.kind)) ? (String(b.kind) as AttentionKind) : "alert";
        const out = await deps.channelNotifier.dispatch({
          channel: String(b.channel ?? "web"),
          style,
          title: String(b.title ?? ""),
          content: String(b.content ?? ""),
          topicKey: typeof b.topicKey === "string" ? b.topicKey : undefined,
          projectKey: typeof b.projectKey === "string" ? b.projectKey : undefined,
          projectId: typeof b.projectId === "string" ? b.projectId : undefined,
          kind,
          actorKind,
          actorId: actor,
          humanApprovalId: typeof b.humanApprovalId === "string" ? b.humanApprovalId : undefined,
          humanConfirmed: b.humanConfirmed === true,
          verifiedHumanOwner: isOwner,
          dryRun: b.dryRun === true,
          attribution: {
            actorKind,
            actorId: actor,
            onBehalfOf: isOwner ? "human:owner" : null,
            recordedBy: "panel:http",
            delegationRef: typeof b.humanApprovalId === "string" ? b.humanApprovalId : null,
          },
        });
        const statusCode = out.ok
          ? 200
          : out.code === "POLICY_DENIED" || out.code === "HUMAN_APPROVAL_REQUIRED" || out.code === "OWNER_REQUIRED"
            ? 403
            : 400;
        sendJson(
          res,
          statusCode,
          envelope(out.ok, out, out.ok ? null : { code: out.code, message: out.message }),
        );
        return;
      }

      // ── v2.5 Corpus v3 Governance, Tiering, Backfill, Tokens & Audit API ──
      if (method === "GET" && parsed.subpath === "/corpus/overview") {
        const statsRes = deps.engine.getCorpusStorageStats();
        if (!statsRes.ok) {
          await respondDomain(statsRes);
          return;
        }
        const liveAdapters: readonly CorpusAdapterStatusView[] =
          deps.backfillScheduler?.getAdapterStatuses() ?? [];
        const persistedRes = deps.engine.listAdapterStates();
        const persistedById = new Map(
          (persistedRes.ok ? persistedRes.data : []).map((row) => [row.adapterId, row]),
        );
        const adapters: CorpusAdapterStatusView[] = liveAdapters.map((a) => {
          const saved = persistedById.get(a.adapterId);
          return {
            ...a,
            sessionsTracked: Math.max(a.sessionsTracked, saved?.sessionsTracked ?? 0),
            segmentsIngested: Math.max(a.segmentsIngested, saved?.segmentsIngested ?? 0),
            lastSyncAt: a.lastSyncAt ?? saved?.lastSyncAt ?? null,
          };
        });
        const emptyProgress: BackfillProgressView = {
          running: false,
          totalFiles: 0,
          processedFiles: 0,
          totalSegmentsAdded: 0,
          currentAdapter: null,
          currentFile: null,
          startedAt: null,
          updatedAt: null,
          lastCompletedAt: null,
          lastError: null,
        };
        const overview: CorpusStorageOverview = {
          corpusRoot: statsRes.data.corpusRoot,
          hotDbPath: statsRes.data.hotDbPath,
          hotDbBytes: statsRes.data.hotDbBytes,
          hotMaxBytes: statsRes.data.hotMaxBytes,
          hotUsageRatio: statsRes.data.hotUsageRatio,
          dialogueSegments: statsRes.data.dialogueSegments,
          toolSummarySegments: statsRes.data.toolSummarySegments,
          totalSessions: statsRes.data.totalSessions,
          coldVolumes: statsRes.data.coldVolumes,
          missingVolumesCount: statsRes.data.missingVolumesCount,
          degradedCount: statsRes.data.degradedCount,
          tombstonesCount: statsRes.data.tombstonesCount,
          tieringConfig: statsRes.data.tieringConfig,
          adapters,
          backfill: deps.backfillScheduler?.getProgress() ?? emptyProgress,
        };
        sendJson(res, 200, envelope(true, overview, null));
        return;
      }

      if (method === "POST" && parsed.subpath === "/corpus/backfill/trigger") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        if (!deps.backfillScheduler) {
          sendJson(
            res,
            503,
            envelope(false, null, { code: "BACKFILL_UNAVAILABLE", message: "后台语料补采调度器未挂载" }),
          );
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const adapterIds = Array.isArray(b.adapterIds)
          ? b.adapterIds
              .map((v) => String(v).trim() as CorpusAdapterId)
              .filter((id) => VALID_ADAPTER_IDS.has(id))
          : undefined;
        const maxAgeDays =
          b.maxAgeDays === null
            ? null
            : typeof b.maxAgeDays === "number" && Number.isFinite(b.maxAgeDays)
              ? b.maxAgeDays
              : undefined;

        if (b.wait === true) {
          const summary = await deps.backfillScheduler.triggerBackfillNow(adapterIds, { maxAgeDays });
          sendJson(
            res,
            200,
            envelope(true, { triggered: summary.skippedReason === null, summary, progress: deps.backfillScheduler.getProgress() }, null),
          );
          return;
        }
        if (deps.backfillScheduler.isRunning()) {
          sendJson(
            res,
            200,
            envelope(true, { triggered: false, skippedReason: "already_running", progress: deps.backfillScheduler.getProgress() }, null),
          );
          return;
        }
        void deps.backfillScheduler.triggerBackfillNow(adapterIds, { maxAgeDays }).catch(() => {});
        sendJson(res, 202, envelope(true, { triggered: true, progress: deps.backfillScheduler.getProgress() }, null));
        return;
      }

      if (
        method === "POST"
        && seg.length === 3
        && seg[0] === "corpus"
        && seg[1] === "adapters"
        && SAFE_ID_RE.test(seg[2]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const adapterId = seg[2]! as CorpusAdapterId;
        if (!VALID_ADAPTER_IDS.has(adapterId)) {
          sendJson(res, 400, envelope(false, null, { code: "INVALID_ADAPTER_ID", message: `未知适配器标识：${seg[2]!}` }));
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        if (typeof b.enabled === "boolean") {
          deps.backfillScheduler?.setAdapterEnabled(adapterId, b.enabled);
        }
        const customPaths = Array.isArray(b.customPaths)
          ? b.customPaths.map((p) => String(p).trim()).filter(Boolean)
          : undefined;
        if (customPaths && deps.backfillScheduler) {
          deps.backfillScheduler.updateConfig({
            customPaths: { [adapterId]: customPaths },
          });
        }
        const live = deps.backfillScheduler?.getAdapterStatuses().find((a) => a.adapterId === adapterId);
        const saved = deps.engine.upsertAdapterState({
          adapterId,
          displayName: typeof b.displayName === "string" && b.displayName.trim() ? b.displayName.trim() : (live?.displayName ?? adapterId),
          channelKind: typeof b.channelKind === "string" && b.channelKind.trim() ? b.channelKind.trim() : (live?.channelKind ?? "host_native"),
          enabled: typeof b.enabled === "boolean" ? b.enabled : live?.enabled,
          config: {
            ...(b.config && typeof b.config === "object" && !Array.isArray(b.config)
              ? (b.config as Record<string, unknown>)
              : {}),
            ...(customPaths ? { customPaths } : {}),
          },
          status: live?.status,
          lastSyncAt: live?.lastSyncAt,
          lastError: live?.lastError ?? undefined,
          sessionsTracked: live?.sessionsTracked,
          segmentsIngested: live?.segmentsIngested,
        });
        await respondDomain(saved);
        return;
      }

      if (method === "POST" && parsed.subpath === "/corpus/tiering") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const action = typeof b.action === "string" ? b.action.trim() : "save";
        const actor = actorFromBody(b, isOwner);

        if (action === "fold_tools") {
          if (!deps.corpusIngestClient) {
            sendJson(res, 503, envelope(false, null, { code: "CORPUS_INGEST_UNAVAILABLE", message: "实时语料写入管线未挂载" }));
            return;
          }
          const curCfg = deps.engine.getCorpusTieringConfig();
          const retentionDays =
            typeof b.toolSummaryRetentionDays === "number" && Number.isFinite(b.toolSummaryRetentionDays)
              ? b.toolSummaryRetentionDays
              : (curCfg.ok ? curCfg.data.toolSummaryRetentionDays : 90);
          const result = await deps.corpusIngestClient.foldExpiredToolSummaries(retentionDays);
          sendJson(res, 200, envelope(true, { action: "fold_tools", result }, null));
          return;
        }

        if (action === "roll_volume") {
          if (!deps.corpusIngestClient) {
            sendJson(res, 503, envelope(false, null, { code: "CORPUS_INGEST_UNAVAILABLE", message: "实时语料写入管线未挂载" }));
            return;
          }
          const curCfg = deps.engine.getCorpusTieringConfig();
          const result = await deps.corpusIngestClient.rollColdVolume(
            curCfg.ok ? curCfg.data : undefined,
            { force: b.force === true },
          );
          sendJson(res, 200, envelope(true, { action: "roll_volume", result }, null));
          return;
        }

        const saved = deps.engine.updateCorpusTieringConfig(
          {
            ...(typeof b.hotRetentionDays === "number" ? { hotRetentionDays: b.hotRetentionDays } : {}),
            ...(typeof b.hotMaxBytes === "number" ? { hotMaxBytes: b.hotMaxBytes } : {}),
            ...(typeof b.toolSummaryRetentionDays === "number"
              ? { toolSummaryRetentionDays: b.toolSummaryRetentionDays }
              : {}),
            ...(typeof b.includeReasoning === "boolean" ? { includeReasoning: b.includeReasoning } : {}),
          },
          actor,
          panelAttribution(isOwner, actor),
        );
        if (saved.ok) {
          deps.backfillScheduler?.updateConfig({ includeReasoning: saved.data.includeReasoning });
        }
        await respondDomain(saved);
        return;
      }

      if (method === "GET" && parsed.subpath === "/corpus/tokens") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        await respondDomain(deps.engine.listIngestTokens());
        return;
      }

      if (method === "POST" && parsed.subpath === "/corpus/tokens") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        const channelKind = (["protocol_bot", "im_channel", "cli_executor"].includes(String(b.channelKind))
          ? String(b.channelKind)
          : "protocol_bot") as CorpusIngestTokenChannelKind;
        await respondDomain(
          deps.engine.createIngestToken(
            {
              name: String(b.name ?? ""),
              botId: typeof b.botId === "string" && b.botId.trim() ? b.botId.trim() : null,
              channelKind,
              allowedHosts: Array.isArray(b.allowedHosts) ? b.allowedHosts.map(String) : undefined,
              scopes: Array.isArray(b.scopes) ? b.scopes.map(String) : undefined,
            },
            actor,
            panelAttribution(isOwner, actor),
          ),
          201,
        );
        return;
      }

      if (
        method === "DELETE"
        && seg.length === 3
        && seg[0] === "corpus"
        && seg[1] === "tokens"
        && SAFE_ID_RE.test(seg[2]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        await respondDomain(
          deps.engine.revokeIngestToken(seg[2]!, "owner", panelAttribution(isOwner, "owner")),
        );
        return;
      }

      if (method === "GET" && parsed.subpath === "/corpus/access-logs") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const limit = Number(sp.get("limit") ?? 100);
        const rawAction = sp.get("action") ?? "";
        const action = VALID_CORPUS_ACTIONS.has(rawAction as CorpusAccessAction)
          ? (rawAction as CorpusAccessAction)
          : undefined;
        await respondDomain(
          deps.engine.listCorpusAccessLogs(Number.isFinite(limit) ? limit : 100, {
            actorId: sp.get("actorId") ?? undefined,
            botId: sp.get("botId") ?? undefined,
            action,
          }),
        );
        return;
      }

      if (
        method === "DELETE"
        && seg.length === 4
        && seg[0] === "corpus"
        && seg[1] === "sessions"
        && SAFE_ID_RE.test(seg[2]!)
        && SAFE_ID_RE.test(seg[3]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        if (!deps.corpusIngestClient) {
          sendJson(res, 503, envelope(false, null, { code: "CORPUS_INGEST_UNAVAILABLE", message: "实时语料写入管线未挂载" }));
          return;
        }
        const bodyRes = await readJsonBody(req);
        const actor = bodyRes.ok ? actorFromBody(bodyRes.body, isOwner) : "owner";
        const reason =
          bodyRes.ok && typeof bodyRes.body.reason === "string" && bodyRes.body.reason.trim()
            ? bodyRes.body.reason.trim()
            : "owner_deleted";
        const deleted = await deps.corpusIngestClient.deleteSessionWithTombstone(
          seg[2]!,
          seg[3]!,
          reason,
          actor,
        );
        sendJson(res, 200, envelope(true, { host: seg[2]!, sessionId: seg[3]!, ...deleted }, null));
        return;
      }

      // ── v2.5 Managed Storage Locations, Relocation & Disk Self-Healing API ─
      if (method === "GET" && parsed.subpath === "/storage/locations") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const locRes = deps.engine.getStorageLocations();
        if (!locRes.ok) {
          await respondDomain(locRes);
          return;
        }
        const activeRes = deps.engine.getActiveStorageRelocationJob();
        const historyRes = deps.engine.listStorageRelocationJobs(20);
        sendJson(
          res,
          200,
          envelope(
            true,
            {
              locations: locRes.data,
              activeJob: activeRes.ok ? activeRes.data : null,
              history: historyRes.ok ? historyRes.data : [],
            },
            null,
          ),
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/storage/relocate/preflight") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        if (b.kind !== "corpus" && b.kind !== "vault") {
          sendJson(res, 400, envelope(false, null, { code: "INVALID_STORAGE_KIND", message: "kind 必须为 corpus 或 vault" }));
          return;
        }
        await respondDomain(
          deps.engine.preflightStorageRelocation(b.kind as ManagedStorageKind, String(b.targetPath ?? "")),
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/storage/relocate/start") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        if (b.kind !== "corpus" && b.kind !== "vault") {
          sendJson(res, 400, envelope(false, null, { code: "INVALID_STORAGE_KIND", message: "kind 必须为 corpus 或 vault" }));
          return;
        }
        const actor = actorFromBody(b, isOwner);
        const startedRes = deps.engine.startStorageRelocation(
          {
            kind: b.kind as ManagedStorageKind,
            targetPath: String(b.targetPath ?? ""),
            cleanupSource: b.cleanupSource === true,
            actorId: actor,
          },
          panelAttribution(isOwner, actor),
        );
        if (!startedRes.ok) {
          const status = startedRes.code === "RELOCATION_IN_PROGRESS" ? 409 : 400;
          sendJson(res, status, envelope(false, null, { code: startedRes.code, message: startedRes.message }));
          return;
        }
        if (startedRes.effects.length > 0) {
          await deps.outbox.flush(startedRes.effects);
        }
        sendJson(res, 202, envelope(true, { jobId: startedRes.data.jobId, job: startedRes.data }, null));
        return;
      }

      if (
        method === "GET"
        && seg.length === 4
        && seg[0] === "storage"
        && seg[1] === "relocate"
        && seg[2] === "jobs"
        && SAFE_ID_RE.test(seg[3]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        await respondDomain(deps.engine.getStorageRelocationJob(seg[3]!));
        return;
      }

      if (method === "GET" && parsed.subpath === "/storage/reconcile") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const reportRes = deps.engine.reconcileManagedStorage();
        if (!reportRes.ok) {
          await respondDomain(reportRes);
          return;
        }
        const missingRes = deps.engine.listMissingVaultDocs();
        sendJson(
          res,
          200,
          envelope(
            true,
            {
              report: reportRes.data,
              missingVaultDocs: missingRes.ok ? missingRes.data : [],
            },
            null,
          ),
        );
        return;
      }

      if (
        method === "POST"
        && seg.length === 5
        && seg[0] === "storage"
        && seg[1] === "vault"
        && seg[2] === "missing"
        && seg[4] === "restore"
        && SAFE_ID_RE.test(seg[3]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        const actor = bodyRes.ok ? actorFromBody(bodyRes.body, isOwner) : "owner";
        await respondDomain(
          deps.engine.restoreMissingVaultDoc(seg[3]!, actor, panelAttribution(isOwner, actor)),
        );
        return;
      }

      if (
        method === "POST"
        && seg.length === 5
        && seg[0] === "storage"
        && seg[1] === "vault"
        && seg[2] === "missing"
        && seg[4] === "confirm-delete"
        && SAFE_ID_RE.test(seg[3]!)
      ) {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        const actor = bodyRes.ok ? actorFromBody(bodyRes.body, isOwner) : "owner";
        const reason =
          bodyRes.ok && typeof bodyRes.body.reason === "string" && bodyRes.body.reason.trim()
            ? bodyRes.body.reason.trim()
            : "user_confirmed_delete";
        await respondDomain(
          deps.engine.confirmDeleteMissingVaultDoc(seg[3]!, reason, actor, panelAttribution(isOwner, actor)),
        );
        return;
      }

      if (method === "POST" && parsed.subpath === "/storage/vault/rebind-root") {
        if (!isOwner) {
          denyOwnerRequired();
          return;
        }
        const bodyRes = await readJsonBody(req);
        if (!bodyRes.ok) {
          sendJson(res, bodyRes.status, envelope(false, null, { code: bodyRes.code, message: bodyRes.message }));
          return;
        }
        const b = bodyRes.body;
        const actor = actorFromBody(b, isOwner);
        await respondDomain(
          deps.engine.rebindMissingVaultRoot(
            String(b.rootFingerprint ?? ""),
            String(b.newRootPath ?? ""),
            actor,
            panelAttribution(isOwner, actor),
          ),
        );
        return;
      }

      sendJson(
        res,
        404,
        envelope(false, null, {
          code: "NOT_FOUND",
          message: `Unknown SuperFish route: ${method} ${parsed.subpath}`,
        }),
      );
    } catch (err) {
      sendJson(
        res,
        500,
        envelope(false, null, {
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        }),
      );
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
