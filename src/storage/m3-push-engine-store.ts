/**
 * M3 Push Engine Store — Multi-Category Push Scoring, 24h Dedup & Silent Decay.
 *
 * Wave-3 ADR-1 single-responsibility slice cut out of `M3MemoryVaultStore`:
 *  - `evaluatePushCandidates`: write-scope overlap warnings, circuit-broken function alerts,
 *    query-relevant AI-visible memory suggestions, per-topic/scope attention decay,
 *    top-5 score capping and the `mem_push_log` 24h delivered-dedup transaction.
 *
 * The facade (`M3MemoryVaultStore`) keeps the original exported method signature and delegates
 * here; federated memory lookup stays on the facade and is injected as a callback
 * (`searchFederated`), so there is no circular import back into the facade.
 */
import { nextId, nowIso } from "../domain/ids.ts";
import { detectScopeOverlaps } from "../domain/presence-scope.ts";
import type { StoragePort } from "../domain/storage-port.ts";
import type { PushCandidate } from "../domain/vault-push.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { parseJsonSafe, strOrNull } from "./store-helpers.ts";

export interface PushEngineStoreDeps {
  readonly controlDb: SqlDatabase;
  readonly memoryDb: SqlDatabase;
  /** Facade-owned federated search callback (keeps visibility / KB-10 / audit guards). */
  readonly searchFederated: StoragePort["searchFederated"];
}

export class PushEngineStore {
  private readonly controlDb: SqlDatabase;
  private readonly memoryDb: SqlDatabase;
  private readonly searchFederated: StoragePort["searchFederated"];

  constructor(deps: PushEngineStoreDeps) {
    this.controlDb = deps.controlDb;
    this.memoryDb = deps.memoryDb;
    this.searchFederated = deps.searchFederated;
  }

  // ── PushEngine (Multi-Category Scoring + 24h Dedup + Silent Decay) ────────

  evaluatePushCandidates(params: {
    readonly sessionUid?: string;
    readonly projectId?: string | null;
    readonly query?: string;
  }): readonly PushCandidate[] {
    const raw: PushCandidate[] = [];
    const now = nowIso();
    const cutoff24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    const isDeduped24h = (dedupKey: string): boolean => {
      const hit = this.memoryDb
        .prepare("SELECT push_id FROM mem_push_log WHERE dedup_key = ? AND delivered_at >= ? LIMIT 1")
        .get(dedupKey, cutoff24h);
      return hit !== undefined;
    };

    const decayFactorFor = (topicKey: string): number => {
      const st = this.controlDb
        .prepare("SELECT consecutive_dismissals, downgrade_level FROM sf_attention_states WHERE topic_key = ? LIMIT 1")
        .get(topicKey);
      if (!st) return 1.0;
      const lvl = Number(st.downgrade_level ?? 0);
      if (lvl >= 2) return 0; // silent suppression
      if (lvl === 1) return 0.5;
      return Math.max(0.25, 1 - Number(st.consecutive_dismissals ?? 0) * 0.2);
    };

    /**
     * v2.7 B2 — the DecisionHub bumps `bumpAttentionDecay("scope:" + scopeId)` whenever the owner
     * rejects or repeatedly snoozes a proposal in that scope, while Push used to read only its own
     * private topic keys (`write_scope_overlap` / `function_circuit_break` / `mem:<id>`). The
     * downgrade was therefore written but never read: a silenced scope kept pushing at full volume.
     * Both sides now share `scope:<scopeId>`; the effective factor is the MINIMUM of the local topic
     * key and the scope key, and the reason names the scope that caused the down-weighting.
     */
    const combineDecay = (
      localTopicKey: string,
      scopeId?: string | null,
    ): { readonly factor: number; readonly decayReason?: string } => {
      const localFactor = decayFactorFor(localTopicKey);
      const cleanScope = typeof scopeId === "string" ? scopeId.trim() : "";
      if (!cleanScope) return { factor: localFactor };
      const scopeTopicKey = `scope:${cleanScope}`;
      const scopeFactor = decayFactorFor(scopeTopicKey);
      const factor = Math.min(localFactor, scopeFactor);
      return scopeFactor < localFactor
        ? { factor, decayReason: `scope_decay:${scopeTopicKey}` }
        : { factor };
    };

    const memoryScopeId = (entryId: string): string | null => {
      const row = this.memoryDb
        .prepare("SELECT scope_id FROM mem_entries WHERE entry_id = ? LIMIT 1")
        .get(entryId);
      return row ? String(row.scope_id) : null;
    };

    // Category 1: Write-scope overlap warning on board
    const presRows = this.controlDb
      .prepare(
        `SELECT pr.*, s.session_id AS host_session_id, b.name AS bot_name
         FROM sf_session_presence pr
         JOIN sf_sessions s ON s.session_uid = pr.session_uid
         LEFT JOIN sf_bots b ON b.bot_id = pr.bot_id
         WHERE pr.status = 'active'
           AND s.host <> 'subagent'
           AND COALESCE(s.host_archived, 0) = 0
           AND COALESCE(s.host_blank, 0) = 0`,
      )
      .all()
      .map((r) => ({
        sessionUid: String(r.session_uid),
        hostSessionId: String(r.host_session_id),
        projectId: strOrNull(r.project_id),
        botId: String(r.bot_id),
        botName: String(r.bot_name ?? r.bot_id),
        writeScopes: parseJsonSafe<string[]>(r.write_scopes_json, []),
        activeFiles: parseJsonSafe<string[]>(r.active_files_json, []),
        status: "active" as const,
        lastActivityAt: String(r.last_activity_at),
        updatedAt: String(r.updated_at),
      }));
    const overlaps = detectScopeOverlaps(presRows);
    for (const ov of overlaps) {
      const dk = `overlap:${[ov.sessionA, ov.sessionB].sort().join(":")}`;
      const factor = decayFactorFor("write_scope_overlap");
      if (factor > 0 && !isDeduped24h(dk)) {
        raw.push({
          pushId: nextId("push"),
          dedupKey: dk,
          category: "write_scope_overlap",
          title: "多会话物理写域重叠提醒",
          body: ov.reason,
          score: 95 * factor,
        });
      }
    }

    // Category 2: Circuit-broken functions
    const brokenFns = this.controlDb
      .prepare("SELECT function_id, name, slug, blocked_reason FROM sf_functions WHERE status = 'blocked' LIMIT 3")
      .all();
    for (const f of brokenFns) {
      const dk = `fn_blocked:${String(f.function_id)}`;
      // Function circuits and scope-level proposal decay share the function's slug as the scope id
      // (`findLinkedFunction` resolves admission scopes through `slug` / `origin_role_key`).
      const decay = combineDecay("function_circuit_break", strOrNull(f.slug));
      if (decay.factor > 0 && !isDeduped24h(dk)) {
        raw.push({
          pushId: nextId("push"),
          dedupKey: dk,
          category: "function_circuit_break",
          title: `职能「${String(f.name)}」已触发自动熔断`,
          body: String(f.blocked_reason ?? "连续失败达到阈值，已自动从 DSH Skills 下架"),
          score: 88 * decay.factor,
          provenanceKind: "function",
          provenanceId: String(f.function_id),
          ...(decay.decayReason ? { decayReason: decay.decayReason } : {}),
        });
      }
    }

    // Category 3: Relevant AI-visible memories matching query
    if (params.query && params.query.trim().length > 0) {
      const search = this.searchFederated({
        query: params.query,
        caller: "ai",
        includeCorpus: false,
        limit: 3,
      });
      if (search.ok) {
        for (const h of search.data.hits) {
          if (h.source !== "memory") continue;
          const dk = `mem:${h.id}:${params.sessionUid ?? "global"}`;
          const decay = combineDecay(`mem:${h.id}`, memoryScopeId(h.id));
          if (decay.factor > 0 && !isDeduped24h(dk)) {
            raw.push({
              pushId: nextId("push"),
              dedupKey: dk,
              category: "relevant_memory",
              title: `相关经验：${h.title}`,
              body: h.snippet,
              score: 70 * decay.factor,
              provenanceKind: "memory",
              provenanceId: h.id,
              ...(decay.decayReason ? { decayReason: decay.decayReason } : {}),
            });
          }
        }
      }
    }

    const sorted = raw.sort((a, b) => b.score - a.score).slice(0, 5);
    if (sorted.length > 0) {
      inImmediateTx(this.memoryDb, () => {
        const insLog = this.memoryDb.prepare(
          `INSERT INTO mem_push_log (push_id, dedup_key, session_uid, category, entry_id, score, status, delivered_at)
           VALUES (?, ?, ?, ?, ?, ?, 'delivered', ?)`,
        );
        for (const item of sorted) {
          insLog.run(item.pushId, item.dedupKey, params.sessionUid ?? "", item.category, item.provenanceId ?? item.dedupKey, item.score, now);
        }
      });
    }
    return sorted;
  }
}
