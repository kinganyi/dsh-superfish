/**
 * DSH 0.3.0-alpha.1 Corpus Protocol Native Tools (`src/host/corpus-tools.ts`).
 *
 * Encapsulates:
 *  - `superfish_ingest_corpus_turn`
 *  - `superfish_search_corpus`
 *  - Shared `normalizeProtocolCorpusSegments` helper reused by HTTP `POST /corpus/ingest`
 */
import type { CorpusIngestClient } from "../app/corpus-ingest-client.ts";
import type {
  CorpusPrivacyTier,
  CorpusRecordKind,
  CorpusRole,
  CorpusSegmentInput,
} from "../domain/corpus-v3.ts";
import type { EngineForTools } from "../domain/engine.ts";
import { nowIso } from "../domain/ids.ts";
import { readCorpusTextSafe } from "../domain/redact.ts";
import { normalizeCorpusTimestamp } from "../storage/corpus-v3-store.ts";
import {
  DEFAULT_TOOL_OUTPUT,
  resolveTrustedToolActor,
  toLosslessJsonObject,
  toolErrorResponse,
  type DshToolDefinitionLike,
  type DshToolExecContextLike,
} from "./tool-primitives.ts";

export interface CorpusToolsDeps {
  readonly engine: EngineForTools;
  readonly corpusIngestClient?: CorpusIngestClient;
  readonly canReadOwnerPrivateCorpus?: (actorId: string) => boolean;
}

export interface NormalizeProtocolSegmentsOptions {
  readonly host: string;
  readonly sessionId: string;
  readonly defaultSpeakerId: string;
  readonly defaultSourceKind: string;
  readonly maxItems?: number;
  readonly allowReasoning?: boolean;
  readonly preservePart?: boolean;
  readonly onInvalidOccurredAt?: (info: { readonly index: number; readonly field: "occurredAt"; readonly reasonCode: "INVALID_OCCURRED_AT" }) => void;
}

export function normalizeProtocolCorpusSegments(
  rawSegments: unknown,
  opts: NormalizeProtocolSegmentsOptions,
): CorpusSegmentInput[] {
  const list = Array.isArray(rawSegments) ? rawSegments : [];
  const limit = opts.maxItems ?? 100;
  const now = nowIso();
  const segments: CorpusSegmentInput[] = [];

  const limited = list.slice(0, limit);
  for (let index = 0; index < limited.length; index += 1) {
    const item = limited[index];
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
        : opts.allowReasoning && rec.recordKind === "reasoning"
          ? "reasoning"
          : "dialogue";

    const part =
      opts.preservePart && typeof rec.part === "number" && Number.isInteger(rec.part) && rec.part >= 0
        ? rec.part
        : 0;

    let occurredAt = now;
    if (typeof rec.occurredAt === "string" && rec.occurredAt.trim().length > 0) {
      const normalized = normalizeCorpusTimestamp(rec.occurredAt);
      if (normalized === null) {
        opts.onInvalidOccurredAt?.({ index, field: "occurredAt", reasonCode: "INVALID_OCCURRED_AT" });
        console.warn(`[corpus] invalid occurredAt ignored at segment #${String(index)}`);
        continue;
      }
      occurredAt = normalized;
    }

    segments.push({
      host: opts.host,
      sessionId: opts.sessionId,
      loc,
      part,
      role,
      occurredAt,
      text,
      recordKind,
      sourceKind:
        typeof rec.sourceKind === "string" && rec.sourceKind.trim().length > 0
          ? rec.sourceKind
          : opts.defaultSourceKind,
      speakerId: typeof rec.speakerId === "string" ? rec.speakerId : opts.defaultSpeakerId,
      speakerName: typeof rec.speakerName === "string" ? rec.speakerName : null,
      toolName: typeof rec.toolName === "string" ? rec.toolName : null,
      toolStatus: typeof rec.toolStatus === "string" ? rec.toolStatus : null,
      ingestMode: "protocol",
    });
  }

  return segments;
}

export function buildCorpusToolDefinitions(
  deps: CorpusToolsDeps,
): readonly DshToolDefinitionLike[] {
  return [
    {
      name: "superfish_ingest_corpus_turn",
      description:
        "由已接入的外部 Agent 或 BOT 主动上报一段标准化对话或工具摘要上下文至 SuperFish 实时语料库（强绑定可信 BOT 身份并自动脱敏）。",
      parameters: {
        type: "object",
        properties: {
          host: { type: "string", description: "来源标识（默认 protocol_bot）" },
          sessionId: { type: "string", description: "会话或线程唯一标识" },
          title: { type: "string", description: "可选：会话标题" },
          cwd: { type: "string", description: "可选：工作目录路径（用于自动归属项目）" },
          projectId: { type: "string", description: "可选：显式指定项目 ID" },
          privacyTier: {
            type: "string",
            enum: ["owner_private", "project_shared", "external_shared"],
            description: "隐私分级（默认 project_shared）",
          },
          botId: { type: "string", description: "可选：发起上报的 BOT ID（须与当前宿主会话一致）" },
          segments: {
            type: "array",
            description: "标准化片段列表 [{ loc, role, text, occurredAt?, recordKind?, toolName?, toolStatus? }]",
            items: {
              type: "object",
              properties: {
                loc: { type: "string", description: "会话内定位键（如 turn=1）" },
                role: { type: "string", enum: ["user", "assistant", "system", "tool"] },
                text: { type: "string", description: "正文内容（入库前自动执行凭证脱敏）" },
                occurredAt: { type: "string", description: "可选：ISO8601 UTC 时间戳" },
                recordKind: { type: "string", enum: ["dialogue", "tool_summary"] },
                toolName: { type: "string" },
                toolStatus: { type: "string" },
                speakerId: { type: "string" },
                speakerName: { type: "string" },
              },
              required: ["loc", "role", "text"],
            },
          },
        },
        required: ["sessionId", "segments"],
      },
      output: DEFAULT_TOOL_OUTPUT,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_ingest_corpus_turn",
          { defaultFallback: "protocol_bot" },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_ingest_corpus_turn", actor.error, actor.message);
        }
        if (!deps.corpusIngestClient) {
          return toolErrorResponse(
            "superfish_ingest_corpus_turn",
            "CORPUS_INGEST_UNAVAILABLE",
            "实时语料写入管线当前未挂载",
          );
        }
        const host =
          typeof args.host === "string" && args.host.trim().length > 0
            ? args.host.trim().slice(0, 64)
            : "protocol_bot";
        const sessionId = typeof args.sessionId === "string" ? args.sessionId.trim().slice(0, 160) : "";
        if (!sessionId) {
          return toolErrorResponse("superfish_ingest_corpus_turn", "INVALID_SESSION_ID", "sessionId 不能为空");
        }
        if (
          deps.engine.isAnalystSessionId(sessionId)
          || (actor.hostSessionId && deps.engine.isAnalystSessionId(actor.hostSessionId))
        ) {
          return toLosslessJsonObject({
            ok: true,
            skipped: "analyst_recursion_guard",
            accepted: 0,
            inserted: 0,
            recordedBy: "tool:superfish_ingest_corpus_turn",
          });
        }

        const invalidOccurredAt: string[] = [];
        const rawSegmentCount = Math.min(Array.isArray(args.segments) ? args.segments.length : 0, 100);
        const segments = normalizeProtocolCorpusSegments(args.segments, {
          host,
          sessionId,
          defaultSpeakerId: actor.actorId,
          defaultSourceKind: "protocol_tool",
          maxItems: 100,
          allowReasoning: false,
          preservePart: false,
          onInvalidOccurredAt: (info) => { invalidOccurredAt.push(`segment #${String(info.index)}: ${info.reasonCode}`); },
        });
        const normalizedRejected = Math.max(0, rawSegmentCount - segments.length);

        if (segments.length === 0) {
          return toolErrorResponse(
            "superfish_ingest_corpus_turn",
            rawSegmentCount > 0 ? "ALL_SEGMENTS_REJECTED" : "EMPTY_SEGMENTS",
            rawSegmentCount > 0 ? "全部片段因校验失败被拒绝，未写入语料" : "segments 至少需包含 1 条有效片段（loc/role/text）",
            { received: rawSegmentCount, accepted: 0, rejectedCount: rawSegmentCount, errors: invalidOccurredAt },
          );
        }

        const cwd = typeof args.cwd === "string" && args.cwd.trim().length > 0 ? args.cwd.trim() : null;
        const projectId =
          typeof args.projectId === "string" && args.projectId.trim().length > 0
            ? args.projectId.trim()
            : deps.engine.resolveProjectIdByCwd(cwd);
        const privacyTier: CorpusPrivacyTier =
          args.privacyTier === "owner_private" || args.privacyTier === "external_shared"
            ? args.privacyTier
            : "project_shared";

        const ingestPromise = deps.corpusIngestClient.enqueueLive({
          session: {
            host,
            sessionId,
            title: typeof args.title === "string" ? args.title : null,
            cwd,
            projectId,
            botId: actor.actorId,
            sessionUid: actor.sessionUid,
            channelKind: "protocol_bot",
            privacyTier,
            isAnalyst: false,
            startedAt: segments[0]!.occurredAt,
            lastEventAt: segments[segments.length - 1]!.occurredAt,
          },
          segments,
          ingestMode: "protocol",
        });
        await deps.corpusIngestClient.flushNow();
        const result = await ingestPromise;
        const totalRejected = normalizedRejected + Number(result.rejectedCount ?? 0);
        return toLosslessJsonObject({
          ok: true,
          ...result,
          received: rawSegmentCount,
          accepted: result.accepted,
          rejectedCount: totalRejected,
          errors: [...result.errors, ...invalidOccurredAt],
          ...(totalRejected > 0 ? { partial: result.accepted > 0 } : {}),
          ...(invalidOccurredAt.length > 0 ? { invalidOccurredAt } : {}),
          recordedBy: "tool:superfish_ingest_corpus_turn",
          delegationRef: actor.delegationRef,
        });
      },
    },
    {
      name: "superfish_search_corpus",
      description:
        "在隐私分级与逐笔审计留痕保护下检索历史语料（默认禁止 AI 读取 owner_private 私有语料，除非策略明确放行）。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索关键词" },
          projectId: { type: "string", description: "可选：限定项目 ID" },
          host: { type: "string", description: "可选：限定来源宿主（如 dsh / workbuddy / im:feishu）" },
          limit: { type: "integer", description: "返回条数上限（默认 10，最多 30）" },
          includeOwnerPrivate: {
            type: "boolean",
            description: "可选：请求检索 owner_private 私有语料（默认 false，须经安全策略明确授权）",
          },
          botId: { type: "string", description: "可选：调用方 BOT ID" },
        },
        required: ["query"],
      },
      output: DEFAULT_TOOL_OUTPUT,
      async execute(args: Record<string, unknown>, exec?: DshToolExecContextLike) {
        const actor = resolveTrustedToolActor(
          deps.engine,
          exec,
          args.botId,
          "superfish_search_corpus",
          { defaultFallback: "bot" },
        );
        if (!actor.ok) {
          return toolErrorResponse("superfish_search_corpus", actor.error, actor.message);
        }
        const query = typeof args.query === "string" ? args.query.trim() : "";
        if (!query) {
          return toolErrorResponse("superfish_search_corpus", "EMPTY_QUERY", "检索关键词不能为空");
        }
        const wantsOwnerPrivate = args.includeOwnerPrivate === true;
        const allowedOwnerPrivate = wantsOwnerPrivate && deps.canReadOwnerPrivateCorpus?.(actor.actorId) === true;
        if (wantsOwnerPrivate && !allowedOwnerPrivate) {
          deps.engine.recordCorpusAccess({
            actorKind: "bot",
            actorId: actor.actorId,
            botId: actor.actorId,
            sessionUid: actor.sessionUid,
            action: "search",
            targetKind: "corpus_query",
            targetRef: query.slice(0, 160),
            privacyTier: "owner_private",
            decision: "deny",
            reason: "policy_denied_owner_private_corpus",
          });
          return toolErrorResponse(
            "superfish_search_corpus",
            "POLICY_DENIED",
            "当前 BOT 未获授权检索 owner_private 私有语料，已按默认拒绝拦截并写入访问留痕",
          );
        }

        const limit =
          typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0
            ? Math.min(30, Math.trunc(args.limit))
            : 10;
        const projectId =
          typeof args.projectId === "string" && args.projectId.trim().length > 0
            ? args.projectId.trim()
            : undefined;
        const hostFilter =
          typeof args.host === "string" && args.host.trim().length > 0 ? args.host.trim() : null;

        const searchRes = deps.engine.searchFederated({
          query,
          caller: "ai",
          includeCorpus: true,
          allowOwnerPrivateCorpus: allowedOwnerPrivate,
          scopeKind: projectId ? "project" : undefined,
          scopeId: projectId,
          limit: Math.max(limit * 2, 20),
          actorId: actor.actorId,
          botId: actor.actorId,
          sessionUid: actor.sessionUid,
        });
        if (!searchRes.ok) {
          return toolErrorResponse("superfish_search_corpus", searchRes.code, searchRes.message);
        }
        const corpusHits = searchRes.data.hits
          .filter((h) => {
            if (h.source !== "corpus") return false;
            if (!hostFilter) return true;
            const m = (h.meta ?? {}) as Record<string, unknown>;
            return String(m.host ?? "") === hostFilter;
          })
          .slice(0, limit);
        // P0-08 O4: every corpus hit returned to the model goes through the read-side second
        // gate (credential redaction + PII mask); historical corpus rows stay untouched.
        const safeCorpusHits = corpusHits.map((h) => {
          const rec = h as unknown as Record<string, unknown>;
          const out: Record<string, unknown> = { ...rec };
          if (typeof rec.snippet === "string") out.snippet = readCorpusTextSafe(rec.snippet);
          if (typeof rec.text === "string") out.text = readCorpusTextSafe(rec.text);
          if (typeof rec.title === "string") out.title = readCorpusTextSafe(rec.title);
          return out as unknown as typeof h;
        });
        // 隐私供数留痕：成功检索也必须逐笔落账。
        // 此前仅在「拒绝 owner_private」路径写 sf_corpus_access_log，成功路径完全不写，
        // 导致真实使用中该表恒为 0 行——「语料全量采但喂给谁逐笔留痕」的红线在正向路径上失守。
        // 一次检索只写一行（不逐段写），避免高命中场景把日志表撑爆。
        try {
          const hitTiers = new Set<CorpusPrivacyTier>();
          for (const h of corpusHits) {
            const m = (h.meta ?? {}) as Record<string, unknown>;
            const raw = typeof m.privacyTier === "string" ? m.privacyTier : null;
            hitTiers.add(
              raw === "project_shared" || raw === "external_shared" ? raw : "owner_private",
            );
          }
          const effectiveTier: CorpusPrivacyTier =
            hitTiers.size === 1
              ? ([...hitTiers][0] as CorpusPrivacyTier)
              : hitTiers.size === 0
                ? "owner_private"
                : "project_shared";
          deps.engine.recordCorpusAccess({
            actorKind: "bot",
            actorId: actor.actorId,
            botId: actor.actorId,
            sessionUid: actor.sessionUid,
            action: "search",
            // 有命中记具体段指针；零命中也要留痕（「查过但没查到」同样是供数行为）
            targetKind: corpusHits.length > 0 ? "corpus_segment" : "corpus_query",
            targetRef:
              corpusHits.length > 0
                ? corpusHits
                    .slice(0, 20)
                    .map((h) => `corpus_segment:${String(h.id)}`)
                    .join(",")
                : query.slice(0, 160),
            privacyTier: effectiveTier,
            decision: "allow",
            reason: `search_hit:${corpusHits.length}/${query.slice(0, 80)}`,
          });
        } catch {
          // 留痕失败绝不能反噬检索结果本身：命中仍须如实返回给调用方。
        }
        return toLosslessJsonObject({
          ok: true,
          query,
          total: corpusHits.length,
          hits: safeCorpusHits,
          ...(searchRes.data.warnings && searchRes.data.warnings.length > 0
            ? { warnings: searchRes.data.warnings }
            : {}),
          recordedBy: "tool:superfish_search_corpus",
          delegationRef: actor.delegationRef,
        });
      },
    },
  ];
}
