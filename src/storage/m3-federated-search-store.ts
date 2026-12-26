/**
 * M3 Federated Search Store — Federated Bigram Search (Memory + Vault + Corpus, KB-10 Isolated).
 *
 * Wave-3 ADR-1 single-responsibility slice cut out of `M3MemoryVaultStore`:
 *  - `queryMemoryFtsUnion`: shared `mem_fts` + `mem_chunk_fts` union query with TS coverage
 *    filtering and best-score-per-entry deduplication (also used by `ContextInjectionStore`);
 *  - `searchFederated`: KB-10 isolated federated search across Memory / Vault / Corpus with
 *    balanced bucket quotas, optional cold-volume corpus cascade and `mem_access` /
 *    `sf_corpus_access_log` audit transactions.
 *
 * The facade (`M3MemoryVaultStore`) keeps the original exported method signatures and delegates
 * here; scope-label cache/display and the memory utility bump stay in the facade and are injected
 * as callbacks (no circular import back into the facade).
 */
import { formatCorpusPointer, type CorpusPrivacyTier } from "../domain/corpus-v3.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import { readCorpusTextSafe } from "../domain/redact.ts";
import {
  buildMatchPlan,
  passesCoverageFilter,
  type FederatedSearchHit,
  type MatchPlan,
} from "../domain/search-provenance.ts";
import type { StoragePort } from "../domain/storage-port.ts";
import type { MemoryFtsUnionResult } from "./m3-context-injection-store.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { loadAnalystSessionIds, makeSnippet, strOrNull } from "./store-helpers.ts";

export interface ScopeNameCache {
  readonly projectsByKeyOrId: Map<string, string>;
  readonly botsByIdOrName: Map<string, string>;
  readonly botsByRoleKey: Map<string, string>;
  readonly functionsByKey: Map<string, string>;
  readonly sessionsById: Map<string, string>;
}

export interface FederatedSearchStoreDeps {
  readonly controlDb: SqlDatabase;
  readonly memoryDb: SqlDatabase;
  readonly corpusDb: SqlDatabase;
  /** Batch scope-name cache builder owned by the facade (shared with MemoryCrud listing). */
  readonly buildScopeNameCache: (sessionIds?: ReadonlySet<string>) => ScopeNameCache;
  /** Live scope display-name resolver owned by the facade. */
  readonly resolveScopeDisplayName: (scopeKind: string, scopeId: string, cache?: ScopeNameCache) => string;
  /** Counts one real memory use inside the caller's immediate transaction. */
  readonly bumpMemoryUtilityInTx: (entryId: string, now: string) => void;
}

export class FederatedSearchStore {
  private readonly controlDb: SqlDatabase;
  private readonly memoryDb: SqlDatabase;
  private readonly corpusDb: SqlDatabase;
  private readonly buildScopeNameCache: FederatedSearchStoreDeps["buildScopeNameCache"];
  private readonly resolveScopeDisplayName: FederatedSearchStoreDeps["resolveScopeDisplayName"];
  private readonly bumpMemoryUtilityInTx: FederatedSearchStoreDeps["bumpMemoryUtilityInTx"];

  constructor(deps: FederatedSearchStoreDeps) {
    this.controlDb = deps.controlDb;
    this.memoryDb = deps.memoryDb;
    this.corpusDb = deps.corpusDb;
    this.buildScopeNameCache = deps.buildScopeNameCache;
    this.resolveScopeDisplayName = deps.resolveScopeDisplayName;
    this.bumpMemoryUtilityInTx = deps.bumpMemoryUtilityInTx;
  }

  // ── Federated Bigram Search (Memory + Vault + Corpus, KB-10 Isolated) ─────

  /**
   * Shared `mem_fts` + `mem_chunk_fts` union query with TS `Set` coverage filtering
   * and best-score-per-entry deduplication. Used by both `searchFederated` and `assembleInjectContext`.
   */
  queryMemoryFtsUnion(
    plan: MatchPlan,
    whereSql: string,
    whereParams: readonly unknown[],
    fetchLimit: number,
    options?: {
      readonly filterRow?: (row: Record<string, unknown>) => boolean;
      readonly warnings?: string[];
    },
  ): {
    readonly entries: ReadonlyArray<{
      readonly row: Record<string, unknown>;
      readonly score: number;
      readonly updatedAt: string;
    }>;
    readonly rawRows: readonly Record<string, unknown>[];
  } {
    if (!plan.matchExpr) return { entries: [], rawRows: [] };
    const memRows = this.memoryDb
      .prepare(
        `SELECT e.entry_id, e.title, e.body, e.kind, e.scope_kind, e.scope_id, e.ai_visible, e.updated_at,
                mem_fts.tokens AS indexed_tokens, mem_fts.rank AS rank
         FROM mem_fts
         JOIN mem_entries e ON e.entry_id = mem_fts.entry_id
         WHERE mem_fts MATCH ? AND e.status = 'active' AND (${whereSql})
           AND NOT EXISTS (SELECT 1 FROM mem_tombstones t WHERE t.entry_id = e.entry_id)
         ORDER BY mem_fts.rank LIMIT ?`,
      )
      .all(plan.matchExpr, ...whereParams, fetchLimit);

    let chunkRows: Array<Record<string, unknown>> = [];
    try {
      chunkRows = this.memoryDb
        .prepare(
          `SELECT e.entry_id, e.title, e.body, e.kind, e.scope_kind, e.scope_id, e.ai_visible, e.updated_at,
                  mem_chunk_fts.tokens_title, mem_chunk_fts.tokens_body,
                  bm25(mem_chunk_fts, 0.0, 0.0, 0.0, 2.0, 1.0) AS rank
           FROM mem_chunk_fts
           JOIN mem_entries e ON e.entry_id = mem_chunk_fts.entry_id
           WHERE mem_chunk_fts MATCH ? AND e.status = 'active' AND (${whereSql})
             AND NOT EXISTS (SELECT 1 FROM mem_tombstones t WHERE t.entry_id = e.entry_id)
           ORDER BY rank LIMIT ?`,
        )
        .all(plan.matchExpr, ...whereParams, fetchLimit);
    } catch (err) {
      options?.warnings?.push(`mem_chunk_fts_unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }

    const bestByEntryId = new Map<
      string,
      { readonly row: Record<string, unknown>; readonly score: number; readonly updatedAt: string }
    >();
    const consider = (r: Record<string, unknown>, indexedTokens: string): void => {
      if (options?.filterRow && !options.filterRow(r)) return;
      if (!passesCoverageFilter(indexedTokens, plan.coverageTerms, plan.minMatches)) return;
      const entryId = String(r.entry_id);
      const score = Math.abs(Number(r.rank ?? 0));
      const updatedAt = String(r.updated_at ?? "");
      const existing = bestByEntryId.get(entryId);
      if (!existing || score > existing.score) {
        bestByEntryId.set(entryId, { row: r, score, updatedAt });
      }
    };

    for (const r of memRows) {
      consider(r, String(r.indexed_tokens ?? ""));
    }
    for (const r of chunkRows) {
      consider(r, `${String(r.tokens_title ?? "")} ${String(r.tokens_body ?? "")}`);
    }

    return {
      entries: [...bestByEntryId.values()],
      rawRows: [...memRows, ...chunkRows],
    };
  }

  searchFederated(params: Parameters<StoragePort["searchFederated"]>[0]): ReturnType<StoragePort["searchFederated"]> {
    // Recalling possible context must not count as successful memory use or copy a private
    // question into access logs. This path cannot bypass the ordinary corpus/bot audit.
    if (params.sharedPreview && (params.caller !== "ai" || params.includeCorpus !== false ||
        params.liveSessionHits || params.extraCorpusHits || params.botId || params.sessionUid)) {
      return { ok: false, code: "INVALID_PREVIEW", message: "共享知识预览只允许查询 AI 可见知识和公共记忆" };
    }
    const plan = buildMatchPlan(params.query);
    if (!plan.ok) return plan;
    const limit = Math.max(1, Math.min(60, Math.floor(params.limit ?? 20)));
    if (plan.empty || !plan.matchExpr) {
      return {
        ok: true,
        data: {
          query: params.query,
          total: 0,
          hits: [],
          countsBySource: { memory: 0, vault: 0, corpus: 0, liveSession: 0 },
        },
      };
    }

    const aiOnly = params.caller === "ai";
    const memHits: FederatedSearchHit[] = [];
    const vaultHits: FederatedSearchHit[] = [];
    const corpusHits: FederatedSearchHit[] = [];
    const warnings: string[] = [];

    const kindZh: Record<string, string> = {
      fact: "事实",
      rule: "规则",
      lesson: "教训",
      procedure: "流程",
      episode: "片段",
      identity: "身份",
      artifact: "产物",
      preference: "偏好",
    };

    // 1. MemoryDB search (`mem_fts` + `mem_chunk_fts` union for long-memory recall + TS Set coverage filter)
    const memFilterConds: string[] = [];
    const memFilterParams: unknown[] = [];
    if (aiOnly) memFilterConds.push("e.ai_visible = 1");
    if (params.sharedPreview) memFilterConds.push("e.visibility = 'shared'");
    if (params.scopeKind) {
      memFilterConds.push("e.scope_kind = ?");
      memFilterParams.push(params.scopeKind);
    }
    if (params.scopeId) {
      memFilterConds.push("e.scope_id = ?");
      memFilterParams.push(params.scopeId);
    }
    const memFilterSql = memFilterConds.join(" AND ") || "1";

    const memUnion = this.queryMemoryFtsUnion(plan, memFilterSql, memFilterParams, limit * 4, {
      warnings,
    });
    const sessionScopeIds = new Set<string>();
    for (const r of memUnion.rawRows) {
      if (String(r.scope_kind) === "session") sessionScopeIds.add(String(r.scope_id));
    }
    const scopeCache = this.buildScopeNameCache(sessionScopeIds);

    memHits.push(
      ...memUnion.entries
        .slice()
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({ row: r, score }): FederatedSearchHit => {
          const k = String(r.kind);
          return {
          source: "memory",
          authoritative: true,
          id: String(r.entry_id),
          title: String(r.title),
          snippet: makeSnippet(String(r.body)),
          scopeLabel: `${this.resolveScopeDisplayName(String(r.scope_kind), String(r.scope_id), scopeCache)} · ${kindZh[k] ?? k}`,
          aiVisible: Number(r.ai_visible ?? 1) === 1,
          score,
          provenanceKind: "memory",
          };
        }),
    );

    // 2. VaultDB search (Personal Knowledge Base)
    const vaultConds = ["vault_fts MATCH ?"];
    const vaultParams: unknown[] = [plan.matchExpr];
    if (aiOnly) vaultConds.push("d.ai_visible = 1");
    if (params.sharedPreview) vaultConds.push("d.presence = 'present'");
    vaultParams.push(limit * 4);

    const vaultRows = this.memoryDb
      .prepare(
        `SELECT d.doc_id, d.title, d.rel_path, d.ai_visible, d.current_version,
                v.body, vault_fts.tokens_title, vault_fts.tokens_body,
                bm25(vault_fts, 0.0, 0.0, 2.0, 1.0) AS rank
         FROM vault_fts
         JOIN vault_doc d ON d.doc_id = vault_fts.doc_id AND d.current_version = vault_fts.version
         LEFT JOIN vault_version v ON v.doc_id = d.doc_id AND v.version = d.current_version
         WHERE ${vaultConds.join(" AND ")}
         ORDER BY rank LIMIT ?`,
      )
      .all(...vaultParams);

    for (const r of vaultRows) {
      const combinedTokens = `${String(r.tokens_title ?? "")} ${String(r.tokens_body ?? "")}`;
      if (!passesCoverageFilter(combinedTokens, plan.coverageTerms, plan.minMatches)) continue;
      vaultHits.push({
        source: "vault",
        authoritative: true,
        id: String(r.doc_id),
        title: String(r.title || r.rel_path),
        snippet: makeSnippet(String(r.body ?? "")),
        scopeLabel: `知识库 · ${String(r.rel_path)}`,
        aiVisible: Number(r.ai_visible ?? 1) === 1,
        score: Math.abs(Number(r.rank ?? 0)),
        provenanceKind: "vault_doc",
        meta: { relPath: String(r.rel_path), version: Number(r.current_version) },
      });
      if (vaultHits.length >= limit) break;
    }

    // 3. CorpusDB search (strictly KB-10 isolated: authoritative = false!)
    if (params.includeCorpus !== false) {
      try {
        const analystSessionIds = loadAnalystSessionIds(this.controlDb);
        const corpusConds: string[] = [
          "corpus_segment_fts MATCH ?",
          "c.shadowed = 0",
          "c.record_kind = 'dialogue'",
          "COALESCE(s.is_analyst, 0) = 0",
        ];
        const corpusSqlParams: unknown[] = [plan.matchExpr];
        // v2.8: 默认排除子代理会话段（`s` 是 corpus_session 别名）；显式 opt-in 才包含。
        if (params.includeSubagentCorpus !== true) {
          corpusConds.push("COALESCE(s.delegation_depth, 0) = 0 AND COALESCE(s.origin, 'main') <> 'subagent'");
        }
        if (aiOnly && params.allowOwnerPrivateCorpus !== true) {
          corpusConds.push("COALESCE(s.privacy_tier, 'owner_private') <> 'owner_private'");
        }
        const cleanScopeId = typeof params.scopeId === "string" ? params.scopeId.trim() : "";
        if (params.scopeKind === "project" && cleanScopeId.length > 0) {
          corpusConds.push("s.project_id = ?");
          corpusSqlParams.push(cleanScopeId);
        }
        corpusSqlParams.push(limit * 4);

        const corpusRows = this.corpusDb
          .prepare(
            `SELECT c.id, c.host, c.session_id, c.loc, c.part, c.role, c.occurred_at, c.text, c.fts_tokens,
                    s.title AS session_title, s.privacy_tier, s.project_id, corpus_segment_fts.rank AS rank
             FROM corpus_segment_fts
             JOIN corpus_segment c ON c.id = corpus_segment_fts.rowid
             JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
             WHERE ${corpusConds.join(" AND ")}
             ORDER BY corpus_segment_fts.rank LIMIT ?`,
          )
          .all(...corpusSqlParams);

        const seenCorpusKeys = new Set<string>();
        for (const r of corpusRows) {
          const hostSid = String(r.session_id);
          if (analystSessionIds.has(hostSid)) continue;
          if (!passesCoverageFilter(String(r.fts_tokens ?? ""), plan.coverageTerms, plan.minMatches)) continue;
          const segIdStr = String(r.id);
          const loc = String(r.loc ?? "");
          const part = Number(r.part ?? 0);
          const pointer = formatCorpusPointer(String(r.host), hostSid, loc, part, "corpus");
          seenCorpusKeys.add(segIdStr);
          seenCorpusKeys.add(pointer);
          corpusHits.push({
            source: "corpus",
            authoritative: false, // KB-10 hard isolation!
            id: segIdStr,
            title: r.session_title ? readCorpusTextSafe(String(r.session_title)) : `历史会话 ${hostSid.slice(0, 8)}`,
            // Redact before truncation so the cut cannot hide part of a credential from the matcher.
            snippet: makeSnippet(readCorpusTextSafe(String(r.text ?? "")), 180),
            scopeLabel: `历史语料（参考）· ${String(r.host)} · ${String(r.role)}`,
            aiVisible: true,
            score: Math.abs(Number(r.rank ?? 0)),
            provenanceKind: "corpus_segment",
            meta: {
              host: String(r.host),
              sessionId: hostSid,
              loc,
              part,
              role: String(r.role),
              occurredAt: String(r.occurred_at),
              privacyTier: String(r.privacy_tier ?? "owner_private"),
              projectId: strOrNull(r.project_id),
              pointer,
            },
          });
          if (corpusHits.length >= Math.min(10, limit)) break;
        }

        // Transparently cascade optional L2 read-only cold volume hits (strictly KB-10 isolated!)
        if (params.extraCorpusHits && params.extraCorpusHits.length > 0) {
          for (const extra of params.extraCorpusHits) {
            const extraMeta = (extra.meta ?? {}) as Record<string, unknown>;
            const extraSid = typeof extraMeta.sessionId === "string" ? extraMeta.sessionId : "";
            if (extraSid && analystSessionIds.has(extraSid)) continue;
            const extraPrivacy = typeof extraMeta.privacyTier === "string" ? extraMeta.privacyTier : "owner_private";
            if (aiOnly && params.allowOwnerPrivateCorpus !== true && extraPrivacy === "owner_private") continue;
            if (params.scopeKind === "project" && cleanScopeId.length > 0) {
              const extraProj = typeof extraMeta.projectId === "string" ? extraMeta.projectId.trim() : "";
              if (extraProj !== cleanScopeId) continue;
            }
            const extraPtr = typeof extraMeta.pointer === "string" ? extraMeta.pointer : "";
            if (seenCorpusKeys.has(extra.id) || (extraPtr && seenCorpusKeys.has(extraPtr))) continue;
            seenCorpusKeys.add(extra.id);
            if (extraPtr) seenCorpusKeys.add(extraPtr);
            corpusHits.push({
              ...extra,
              source: "corpus",
              authoritative: false, // KB-10 hard isolation!
              provenanceKind: "corpus_segment",
              title: readCorpusTextSafe(String(extra.title ?? "")),
              snippet: makeSnippet(readCorpusTextSafe(String(extra.snippet ?? "")), 180),
            });
          }
          corpusHits.sort((a, b) => b.score - a.score);
          if (corpusHits.length > Math.min(10, limit)) {
            corpusHits.length = Math.min(10, limit);
          }
        }
      } catch (err) {
        // Corpus FTS optional if empty/rebuilding; never fail primary memory+vault search,
        // but surface a structured warning instead of swallowing silently.
        warnings.push(`corpus_search_unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const liveHits = [...(params.liveSessionHits ?? [])];
    const maxTotal = limit * 2;
    const buckets: Array<{ readonly key: "memory" | "vault" | "live" | "corpus"; readonly items: FederatedSearchHit[]; taken: FederatedSearchHit[] }> = [
      { key: "memory", items: memHits, taken: [] },
      { key: "vault", items: vaultHits, taken: [] },
      { key: "live", items: liveHits, taken: [] },
      { key: "corpus", items: corpusHits, taken: [] },
    ];
    const nonEmptyBuckets = buckets.filter((b) => b.items.length > 0);
    let remaining = maxTotal;
    if (nonEmptyBuckets.length > 0) {
      const baseQuota = Math.max(1, Math.floor(maxTotal / nonEmptyBuckets.length));
      for (const b of nonEmptyBuckets) {
        if (remaining <= 0) break;
        const takeN = Math.min(b.items.length, baseQuota, remaining);
        b.taken = b.items.slice(0, takeN);
        remaining -= takeN;
      }
      for (const b of nonEmptyBuckets) {
        if (remaining <= 0) break;
        const extraAvail = b.items.length - b.taken.length;
        if (extraAvail <= 0) continue;
        const takeMore = Math.min(extraAvail, remaining);
        b.taken.push(...b.items.slice(b.taken.length, b.taken.length + takeMore));
        remaining -= takeMore;
      }
    }
    const combined: FederatedSearchHit[] = [
      ...buckets[0]!.taken,
      ...buckets[1]!.taken,
      ...buckets[2]!.taken,
      ...buckets[3]!.taken,
    ];

    let memoryCount = 0;
    let vaultCount = 0;
    let corpusCount = 0;
    let liveSessionCount = 0;
    for (const h of combined) {
      if (h.source === "memory") memoryCount += 1;
      else if (h.source === "vault") vaultCount += 1;
      else if (h.source === "corpus") corpusCount += 1;
      else if (h.source === "live_session") liveSessionCount += 1;
    }

    // Access Audit Trail: record `mem_access` ('search_hit') & `sf_corpus_access_log` ('search')
    const explicitActor = typeof params.actorId === "string" && params.actorId.trim().length > 0 ? params.actorId.trim() : null;
    const explicitBot = typeof params.botId === "string" && params.botId.trim().length > 0 ? params.botId.trim() : null;
    const shouldAudit = !params.sharedPreview && (params.caller === "ai" || explicitActor !== null || explicitBot !== null);
    if (shouldAudit) {
      const now = nowIso();
      const traceId = nextId("trace");
      const actorKind = params.caller === "ai" ? (explicitBot ? "bot" : "ai") : "human";
      const actorId = explicitActor ?? explicitBot ?? (params.caller === "ai" ? "ai:search" : "owner");
      const sessionUid = typeof params.sessionUid === "string" && params.sessionUid.trim().length > 0 ? params.sessionUid.trim() : null;
      const finalMemHits = combined.filter((h) => h.source === "memory");
      if (finalMemHits.length > 0) {
        try {
          inImmediateTx(this.memoryDb, () => {
            const insMemAccess = this.memoryDb.prepare(
              `INSERT INTO mem_access (access_id, entry_id, actor_kind, actor_id, session_uid, action, ts, trace_id, context_json)
               VALUES (?, ?, ?, ?, ?, 'search_hit', ?, ?, ?)`,
            );
            const ctxJson = JSON.stringify({
              query: params.query.slice(0, 160),
              caller: params.caller,
              scopeKind: params.scopeKind ?? null,
              scopeId: params.scopeId ?? null,
            });
            for (const h of finalMemHits) {
              insMemAccess.run(nextId("access"), h.id, actorKind, actorId, sessionUid, now, traceId, ctxJson);
              this.bumpMemoryUtilityInTx(h.id, now);
            }
          });
        } catch (err) {
          warnings.push(`mem_access_audit_failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (params.includeCorpus !== false) {
        const finalCorpusHits = combined.filter((h) => h.source === "corpus");
        try {
          inImmediateTx(this.controlDb, () => {
            const insCorpusAccess = this.controlDb.prepare(
              `INSERT INTO sf_corpus_access_log
               (access_id, actor_kind, actor_id, bot_id, session_uid, action, target_kind, target_ref, privacy_tier, decision, reason, created_at)
               VALUES (?, ?, ?, ?, ?, 'search', ?, ?, ?, 'allow', ?, ?)`,
            );
            if (finalCorpusHits.length > 0) {
              for (const h of finalCorpusHits) {
                const meta = (h.meta ?? {}) as Record<string, unknown>;
                const targetRef = typeof meta.pointer === "string" && meta.pointer.length > 0
                  ? meta.pointer
                  : `corpus_segment:${h.id}`;
                const rawTier = typeof meta.privacyTier === "string" ? meta.privacyTier : "owner_private";
                const privacyTier: CorpusPrivacyTier =
                  rawTier === "project_shared" || rawTier === "external_shared" ? rawTier : "owner_private";
                insCorpusAccess.run(
                  nextId("corpusAccess"),
                  actorKind,
                  actorId,
                  explicitBot,
                  sessionUid,
                  "corpus_segment",
                  targetRef,
                  privacyTier,
                  `search_hit:${params.query.slice(0, 80)}`,
                  now,
                );
              }
            } else {
              insCorpusAccess.run(
                nextId("corpusAccess"),
                actorKind,
                actorId,
                explicitBot,
                sessionUid,
                "corpus_query",
                params.query.slice(0, 160),
                params.allowOwnerPrivateCorpus === true || !aiOnly ? "owner_private" : "project_shared",
                "search_hits=0",
                now,
              );
            }
          });
        } catch (err) {
          warnings.push(`corpus_access_audit_failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    return {
      ok: true,
      data: {
        query: params.query,
        total: combined.length,
        hits: combined,
        countsBySource: {
          memory: memoryCount,
          vault: vaultCount,
          corpus: corpusCount,
          liveSession: liveSessionCount,
        },
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    };
  }
}
