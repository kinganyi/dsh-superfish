/**
 * External Token / Webhook Corpus Ingest HTTP Routes (`src/host/routes/corpus-ingest-routes.ts`).
 *
 * Mounted BEFORE the owner-only peer gate; enforces its own Bearer token / HMAC-SHA256 / owner auth:
 *  - POST /corpus/ingest
 *  - POST /corpus/im-webhook/:ch
 */
import type {
  CorpusChannelKind,
  CorpusPrivacyTier,
  CorpusRole,
} from "../../domain/corpus-v3.ts";
import { nowIso } from "../../domain/ids.ts";
import { normalizeProtocolCorpusSegments } from "../corpus-tools.ts";
import {
  extractBearerToken,
  readHeaderString,
  SAFE_ID_RE,
  verifyHmacSha256Signature,
  type RouteContext,
} from "../route-helpers.ts";

const VALID_IM_CHANNELS = new Set(["feishu", "wecom", "weixin", "qq"]);

export async function tryHandleCorpusIngestRoutes(rctx: RouteContext): Promise<boolean> {
  const { req, method, subpath, seg, isOwner, deps } = rctx;

  if (method === "POST" && subpath === "/corpus/ingest") {
    if (!deps.corpusIngestClient) {
      rctx.sendJson(503, false, null, { code: "CORPUS_INGEST_UNAVAILABLE", message: "实时语料写入管线未挂载" });
      return true;
    }
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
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
        rctx.sendJson(status, false, null, { code: verified.code, message: verified.message });
        return true;
      }
      actorKind = "bot";
      boundBotId = verified.data.botId;
      actorId = verified.data.botId ?? `token:${verified.data.tokenId}`;
      channelKind = verified.data.channelKind;
    } else if (isOwner) {
      actorKind = "human";
      actorId = rctx.actorFromBody(b, true);
      boundBotId = typeof b.botId === "string" && b.botId.trim() ? b.botId.trim() : null;
      const reqChannel = String(b.channelKind ?? sessionObj.channelKind ?? "protocol_bot");
      channelKind = (["host_native", "cli_executor", "protocol_bot", "im_channel"].includes(reqChannel)
        ? reqChannel
        : "protocol_bot") as CorpusChannelKind;
    } else {
      rctx.sendJson(401, false, null, {
        code: "UNAUTHORIZED",
        message: "需要有效的 Bearer 收录令牌（sfct_...）或本地所有者身份方可上报语料",
      });
      return true;
    }

    if (!sessionId) {
      rctx.sendJson(400, false, null, { code: "INVALID_SESSION_ID", message: "sessionId 不能为空" });
      return true;
    }

    const segments = normalizeProtocolCorpusSegments(b.segments, {
      host,
      sessionId,
      defaultSpeakerId: actorId,
      defaultSourceKind: "http_protocol",
      maxItems: 200,
      allowReasoning: true,
      preservePart: true,
    });
    if (segments.length === 0) {
      rctx.sendJson(400, false, null, {
        code: "EMPTY_SEGMENTS",
        message: "segments 至少需包含 1 条有效片段（loc/role/text）",
      });
      return true;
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
    rctx.sendJson(201, true, ingestRes, null);
    return true;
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
      rctx.sendJson(400, false, null, {
        code: "INVALID_IM_CHANNEL",
        message: `不支持的 IM 渠道「${seg[2]!}」，仅支持 feishu / wecom / weixin / qq`,
      });
      return true;
    }
    if (!deps.corpusIngestClient) {
      rctx.sendJson(503, false, null, { code: "CORPUS_INGEST_UNAVAILABLE", message: "实时语料写入管线未挂载" });
      return true;
    }
    const parsedBody = await rctx.readJsonBodyOrReply();
    if (!parsedBody) return true;
    const b = parsedBody.body;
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
        rctx.sendJson(status, false, null, { code: verified.code, message: verified.message });
        return true;
      }
      boundBotId = verified.data.botId;
      actorId = verified.data.botId ?? `token:${verified.data.tokenId}`;
    } else if (sigHeader) {
      const secretsSetting = deps.engine.getSetting("im_webhook_secrets");
      const channelSecret =
        secretsSetting.ok && secretsSetting.data && typeof secretsSetting.data[channel] === "string"
          ? String(secretsSetting.data[channel]).trim()
          : (process.env.SUPERFISH_IM_WEBHOOK_SECRET ?? "").trim();
      if (!channelSecret || !verifyHmacSha256Signature(parsedBody.rawText, channelSecret, sigHeader)) {
        rctx.sendJson(401, false, null, { code: "INVALID_SIGNATURE", message: "IM Webhook HMAC-SHA256 签名校验失败" });
        return true;
      }
      actorId = `im-webhook:${channel}`;
    } else if (isOwner) {
      actorKind = "human";
      actorId = rctx.actorFromBody(b, true);
      boundBotId = typeof b.botId === "string" && b.botId.trim() ? b.botId.trim() : null;
    } else {
      rctx.sendJson(401, false, null, {
        code: "UNAUTHORIZED",
        message: "IM Webhook 需提供有效 Bearer 收录令牌（sfct_...）或 HMAC-SHA256 签名",
      });
      return true;
    }

    const externalThreadId = (
      (typeof b.externalThreadId === "string" && b.externalThreadId.trim())
      || (typeof b.threadId === "string" && b.threadId.trim())
      || ""
    ).slice(0, 160);
    const text = typeof b.text === "string" ? b.text.trim() : "";
    if (!externalThreadId || !text) {
      rctx.sendJson(400, false, null, {
        code: "INVALID_IM_PAYLOAD",
        message: "externalThreadId（或 threadId）与 text 不能为空",
      });
      return true;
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
    rctx.sendJson(201, true, { channel, host, externalThreadId, ...ingestRes }, null);
    return true;
  }

  return false;
}
