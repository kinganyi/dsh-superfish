/**
 * M3 Storage Delegate — Memory CRUD, Federated Bigram Search, 2-Hop Provenance,
 * Personal Knowledge Base (Vault) AI Batch Ingestion & Rollback, InjectAssembler, & PushEngine.
 */
import { bodyHash, contentHash, sha256Hex } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import type { InjectContextMode, MemoryScopeKind } from "../domain/memory-scope.ts";
import { detectScopeOverlaps } from "../domain/presence-scope.ts";
import {
  buildMatchPlan,
  ftsTerms,
  passesCoverageFilter,
  splitBodyIntoChunks,
  tokenize,
  tokensColumn,
  type FederatedSearchHit,
  type FederatedSearchResponse,
  type ProvenanceEdge,
  type ProvenanceGraph,
  type ProvenanceNodeKind,
  type ProvenanceRef,
} from "../domain/search-provenance.ts";
import {
  buildKvCacheSafePrompt,
  parseVaultMarkdown,
  resolveInjectMemoryScopeLabel,
  type InjectContextBundle,
  type MemoryEntryView,
  type PushCandidate,
  type VaultBrokenLinkView,
  type VaultDocDetailView,
  type VaultDocSummaryView,
  type VaultImportBatchView,
} from "../domain/vault-push.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { PathSecurityError, type VersionedFileStore } from "./versioned-file-store.ts";

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function makeSnippet(text: string, maxLen: number = 180): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen)}…`;
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

interface ScopeNameCache {
  readonly projectsByKeyOrId: Map<string, string>;
  readonly botsByIdOrName: Map<string, string>;
  readonly botsByRoleKey: Map<string, string>;
  readonly functionsByKey: Map<string, string>;
  readonly sessionsById: Map<string, string>;
}

interface OverwrittenVaultDocRecord {
  readonly docId: string;
  readonly relPath: string;
  readonly storageRel: string;
  readonly prevVersion: number;
  readonly prevTitle: string;
  readonly prevAiVisible: number;
  readonly prevSha256: string | null;
  readonly prevSize: number | null;
  readonly prevContent: string;
}

export interface WriteMemoryInput {
  readonly scopeKind: MemoryScopeKind;
  readonly scopeId: string;
  readonly kind: MemoryEntryView["kind"];
  readonly title: string;
  readonly body: string;
  readonly tags?: readonly string[];
  readonly sourceRefs?: readonly unknown[];
  readonly aiVisible?: boolean;
  readonly createdByKind: "human" | "bot" | "worker" | "system";
  readonly createdById: string;
  readonly origin?: "human" | "bot" | "import";
  readonly traceId?: string;
}

export interface VaultIngestFileInput {
  readonly relPath: string;
  readonly content: string;
  readonly aiVisible?: boolean;
}

export class M3MemoryVaultStore {
  private readonly controlDb: SqlDatabase;
  private readonly memoryDb: SqlDatabase;
  private readonly corpusDb: SqlDatabase;
  private readonly files: VersionedFileStore;

  constructor(deps: {
    readonly controlDb: SqlDatabase;
    readonly memoryDb: SqlDatabase;
    readonly corpusDb: SqlDatabase;
    readonly files: VersionedFileStore;
  }) {
    this.controlDb = deps.controlDb;
    this.memoryDb = deps.memoryDb;
    this.corpusDb = deps.corpusDb;
    this.files = deps.files;
  }

  // ── Memory CRUD & Privacy Toggle ──────────────────────────────────────────

  /**
   * Builds a single-batch lookup cache from `controlDb` to eliminate N+1 scope display queries
   * inside `listMemories()` and `searchFederated()`.
   */
  private buildScopeNameCache(sessionIds?: ReadonlySet<string>): ScopeNameCache {
    const projectsByKeyOrId = new Map<string, string>();
    for (const r of this.controlDb.prepare("SELECT project_id, key, name FROM sf_projects").all()) {
      const name = String(r.name ?? "").trim();
      if (!name) continue;
      projectsByKeyOrId.set(String(r.project_id), name);
      projectsByKeyOrId.set(String(r.key), name);
    }

    const botsByIdOrName = new Map<string, string>();
    const botsByRoleKey = new Map<string, string>();
    for (const r of this.controlDb.prepare("SELECT bot_id, name, role_key FROM sf_bots").all()) {
      const name = String(r.name ?? "").trim();
      if (!name) continue;
      botsByIdOrName.set(String(r.bot_id), name);
      botsByIdOrName.set(name, name);
      if (r.role_key !== null && r.role_key !== undefined && String(r.role_key).trim()) {
        botsByRoleKey.set(String(r.role_key), name);
      }
      botsByRoleKey.set(String(r.bot_id), name);
    }

    const functionsByKey = new Map<string, string>();
    for (const r of this.controlDb.prepare("SELECT function_id, slug, origin_role_key, name FROM sf_functions").all()) {
      const name = String(r.name ?? "").trim();
      if (!name) continue;
      functionsByKey.set(String(r.function_id), name);
      functionsByKey.set(String(r.slug), name);
      if (r.origin_role_key !== null && r.origin_role_key !== undefined && String(r.origin_role_key).trim()) {
        functionsByKey.set(String(r.origin_role_key), name);
      }
    }

    const sessionsById = new Map<string, string>();
    if (sessionIds && sessionIds.size > 0) {
      const ids = [...sessionIds].filter((id) => id.trim().length > 0);
      if (ids.length > 0) {
        const placeholders = ids.map(() => "?").join(", ");
        const rows = this.controlDb
          .prepare(
            `SELECT session_uid, session_id, title FROM sf_sessions
             WHERE session_uid IN (${placeholders}) OR session_id IN (${placeholders})`,
          )
          .all(...ids, ...ids);
        for (const r of rows) {
          const title = r.title !== null && r.title !== undefined ? String(r.title).trim() : "";
          if (!title) continue;
          sessionsById.set(String(r.session_uid), title);
          sessionsById.set(String(r.session_id), title);
        }
      }
    }

    return { projectsByKeyOrId, botsByIdOrName, botsByRoleKey, functionsByKey, sessionsById };
  }

  /**
   * Dynamically resolves any scope reference (`project`, `bot`, `role`, `session`)
   * into a human-readable Chinese display label directly from live database tables.
   * ZERO hardcoded ID mappings!
   */
  private resolveScopeDisplayName(scopeKind: string, scopeId: string, cache?: ScopeNameCache): string {
    const cleanId = scopeId.trim();
    if (!cleanId || cleanId === "default" || cleanId === "general" || cleanId === "global") {
      return "全局通用";
    }
    if (scopeKind === "project") {
      if (cache) {
        const hit = cache.projectsByKeyOrId.get(cleanId);
        return hit ? `项目 · ${hit}` : "项目 · 未归档项目";
      }
      const r = this.controlDb
        .prepare("SELECT name FROM sf_projects WHERE project_id = ? OR key = ? LIMIT 1")
        .get(cleanId, cleanId);
      if (r && String(r.name).trim()) return `项目 · ${String(r.name)}`;
      return "项目 · 未归档项目";
    }
    if (scopeKind === "bot") {
      if (cache) {
        const hit = cache.botsByIdOrName.get(cleanId);
        return hit ? `BOT · ${hit}` : "BOT · 未命名成员";
      }
      const r = this.controlDb
        .prepare("SELECT name FROM sf_bots WHERE bot_id = ? OR name = ? LIMIT 1")
        .get(cleanId, cleanId);
      if (r && String(r.name).trim()) return `BOT · ${String(r.name)}`;
      return "BOT · 未命名成员";
    }
    if (scopeKind === "role") {
      if (cache) {
        const fnHit = cache.functionsByKey.get(cleanId);
        if (fnHit) return `职能 · ${fnHit}`;
        const botHit = cache.botsByRoleKey.get(cleanId);
        if (botHit) return `职能 · ${botHit}`;
        return `领域 · ${cleanId}`;
      }
      const fn = this.controlDb
        .prepare("SELECT name FROM sf_functions WHERE slug = ? OR origin_role_key = ? OR function_id = ? LIMIT 1")
        .get(cleanId, cleanId, cleanId);
      if (fn && String(fn.name).trim()) return `职能 · ${String(fn.name)}`;
      const bot = this.controlDb
        .prepare("SELECT name FROM sf_bots WHERE role_key = ? OR bot_id = ? LIMIT 1")
        .get(cleanId, cleanId);
      if (bot && String(bot.name).trim()) return `职能 · ${String(bot.name)}`;
      return `领域 · ${cleanId}`;
    }
    if (scopeKind === "session") {
      if (cache) {
        const hit = cache.sessionsById.get(cleanId);
        return hit ? `会话 · ${hit}` : "历史会话";
      }
      const s = this.controlDb
        .prepare("SELECT title FROM sf_sessions WHERE session_uid = ? OR session_id = ? LIMIT 1")
        .get(cleanId, cleanId);
      if (s && s.title && String(s.title).trim()) return `会话 · ${String(s.title)}`;
      return "历史会话";
    }
    return cleanId;
  }

  private mapMemoryRow(r: Record<string, unknown>, cache?: ScopeNameCache): MemoryEntryView {
    const scopeKind = String(r.scope_kind) as MemoryEntryView["scopeKind"];
    const scopeId = String(r.scope_id);
    return {
      entryId: String(r.entry_id),
      scopeKind,
      scopeId,
      scopeDisplayName: this.resolveScopeDisplayName(scopeKind, scopeId, cache),
      kind: String(r.kind) as MemoryEntryView["kind"],
      title: String(r.title),
      body: String(r.body),
      tags: parseJsonSafe<string[]>(r.tags_json, []),
      sourceRefs: parseJsonSafe<unknown[]>(r.source_refs_json, []),
      trust: String(r.trust),
      visibility: String(r.visibility),
      aiVisible: Number(r.ai_visible ?? 1) === 1,
      status: String(r.status),
      contentHash: String(r.content_hash),
      confidence: Number(r.confidence ?? 0.5),
      decayClass: String(r.decay_class ?? "slow"),
      createdByKind: String(r.created_by_kind),
      createdById: String(r.created_by_id),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      accessCount: Number(r.access_count ?? 0),
      utility: {
        uses: Number(r.uses ?? 0),
        successes: Number(r.successes ?? 0),
        failures: Number(r.failures ?? 0),
        failureStreak: Number(r.failure_streak ?? 0),
      },
    };
  }

  writeMemory(input: WriteMemoryInput): {
    readonly ok: true;
    readonly entry: MemoryEntryView;
    readonly deduplicated: boolean;
  } | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
  } {
    const hash = contentHash(input.title, input.body);
    const entryId = nextId("memory");
    const now = nowIso();
    const traceId = input.traceId ?? nextId("trace");
    const aiVisible = input.aiVisible === false ? 0 : 1;

    const txOutcome = inImmediateTx(
      this.memoryDb,
      ():
        | { readonly status: "tombstoned"; readonly tombEntryId: string }
        | { readonly status: "dedup"; readonly existingEntryId: string }
        | { readonly status: "inserted"; readonly entryId: string } => {
        // Tombstone protection: never silently re-write forgotten memory
        const tomb = this.memoryDb
          .prepare("SELECT entry_id, reason FROM mem_tombstones WHERE content_hash = ? AND scope_kind = ? AND scope_id = ? LIMIT 1")
          .get(hash, input.scopeKind, input.scopeId);
        if (tomb) {
          return { status: "tombstoned", tombEntryId: String(tomb.entry_id) };
        }

        // Atomic content-hash dedup inside the same IMMEDIATE transaction
        const dup = this.memoryDb
          .prepare("SELECT entry_id FROM mem_entries WHERE content_hash = ? AND scope_kind = ? AND scope_id = ? AND status = 'active' LIMIT 1")
          .get(hash, input.scopeKind, input.scopeId);
        if (dup) {
          return { status: "dedup", existingEntryId: String(dup.entry_id) };
        }

        try {
          this.memoryDb
            .prepare(
              `INSERT INTO mem_entries
               (entry_id, scope_kind, scope_id, kind, title, body, body_format, tags_json, source_refs_json,
                trust, visibility, ai_visible, status, content_hash, confidence, decay_class,
                created_by_kind, created_by_id, created_at, updated_at, origin, trace_id)
               VALUES (?, ?, ?, ?, ?, ?, 'md', ?, ?, 'trusted', 'scope', ?, 'active', ?, 0.7, 'slow', ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              entryId,
              input.scopeKind,
              input.scopeId,
              input.kind,
              input.title.trim(),
              input.body,
              JSON.stringify(input.tags ?? []),
              JSON.stringify(input.sourceRefs ?? []),
              aiVisible,
              hash,
              input.createdByKind,
              input.createdById,
              now,
              now,
              input.origin ?? (input.createdByKind === "human" ? "human" : "bot"),
              traceId,
            );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // Only handle active-row UNIQUE race; NEVER swallow CHECK constraint violations!
          if (/UNIQUE constraint failed/i.test(msg)) {
            const raced = this.memoryDb
              .prepare("SELECT entry_id FROM mem_entries WHERE content_hash = ? AND scope_kind = ? AND scope_id = ? AND status = 'active' LIMIT 1")
              .get(hash, input.scopeKind, input.scopeId);
            if (raced) {
              return { status: "dedup", existingEntryId: String(raced.entry_id) };
            }
          }
          throw err;
        }

        this.memoryDb.prepare("INSERT INTO mem_utility (entry_id) VALUES (?)").run(entryId);
        this.indexMemoryEntry(entryId, input.title, input.body);
        return { status: "inserted", entryId };
      },
    );

    if (txOutcome.status === "tombstoned") {
      return {
        ok: false,
        code: "MEM_TOMBSTONED",
        message: `该记忆已被用户明确遗忘（${txOutcome.tombEntryId}），拒绝原样写回`,
      };
    }
    if (txOutcome.status === "dedup") {
      const existing = this.getMemoryDetail(txOutcome.existingEntryId)!;
      return { ok: true, entry: existing, deduplicated: true };
    }

    // Mirror lightweight ref in control.sqlite
    this.controlDb
      .prepare(
        `INSERT OR REPLACE INTO sf_memory_refs (memory_id, scope_kind, scope_id, kind, content_hash, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?)`,
      )
      .run(entryId, input.scopeKind, input.scopeId, input.kind, hash, now);

    return { ok: true, entry: this.getMemoryDetail(entryId)!, deduplicated: false };
  }

  private indexMemoryEntry(entryId: string, title: string, body: string): void {
    this.memoryDb.prepare("DELETE FROM mem_fts WHERE entry_id = ?").run(entryId);
    this.memoryDb.prepare("DELETE FROM mem_chunk_fts WHERE entry_id = ?").run(entryId);

    this.memoryDb
      .prepare("INSERT INTO mem_fts (entry_id, tokens) VALUES (?, ?)")
      .run(entryId, tokensColumn(title, body));

    const titleTokens = ftsTerms(tokenize(title)).join(" ");
    const chunks = splitBodyIntoChunks(body);
    const insChunk = this.memoryDb.prepare(
      "INSERT INTO mem_chunk_fts (entry_id, chunk_no, token_count, tokens_title, tokens_body) VALUES (?, ?, ?, ?, ?)",
    );
    for (let i = 0; i < chunks.length; i += 1) {
      const ch = chunks[i]!;
      insChunk.run(entryId, i, tokenize(ch).length, titleTokens, ftsTerms(tokenize(ch)).join(" "));
    }
  }

  getMemoryDetail(entryId: string): MemoryEntryView | null {
    const r = this.memoryDb
      .prepare(
        `SELECT e.*, u.uses, u.successes, u.failures, u.failure_streak
         FROM mem_entries e
         LEFT JOIN mem_utility u ON u.entry_id = e.entry_id
         WHERE e.entry_id = ?`,
      )
      .get(entryId);
    return r ? this.mapMemoryRow(r) : null;
  }

  listMemories(filter?: {
    readonly scopeKind?: string;
    readonly kind?: string;
    readonly aiVisibleOnly?: boolean;
    readonly limit?: number;
  }): readonly MemoryEntryView[] {
    const conds = ["e.status = 'active'"];
    const params: unknown[] = [];
    if (filter?.scopeKind) {
      conds.push("e.scope_kind = ?");
      params.push(filter.scopeKind);
    }
    if (filter?.kind) {
      conds.push("e.kind = ?");
      params.push(filter.kind);
    }
    if (filter?.aiVisibleOnly) {
      conds.push("e.ai_visible = 1");
    }
    const limit = Math.max(1, Math.min(200, Math.floor(filter?.limit ?? 80)));
    params.push(limit);
    const rows = this.memoryDb
      .prepare(
        `SELECT e.*, u.uses, u.successes, u.failures, u.failure_streak
         FROM mem_entries e
         LEFT JOIN mem_utility u ON u.entry_id = e.entry_id
         WHERE ${conds.join(" AND ")}
         ORDER BY e.updated_at DESC LIMIT ?`,
      )
      .all(...params);
    const sessionIds = new Set<string>();
    for (const r of rows) {
      if (String(r.scope_kind) === "session") sessionIds.add(String(r.scope_id));
    }
    const cache = this.buildScopeNameCache(sessionIds);
    return rows.map((r) => this.mapMemoryRow(r, cache));
  }

  listBotSharedMemories(botId: string, limit: number = 50): readonly MemoryEntryView[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.memoryDb
      .prepare(
        `SELECT e.*, u.uses, u.successes, u.failures, u.failure_streak
         FROM mem_entries e
         LEFT JOIN mem_utility u ON u.entry_id = e.entry_id
         WHERE e.scope_kind = 'bot' AND e.scope_id = ? AND e.status = 'active'
         ORDER BY e.updated_at DESC LIMIT ?`,
      )
      .all(botId, clamped);
    const cache = this.buildScopeNameCache();
    return rows.map((r) => this.mapMemoryRow(r, cache));
  }

  setMemoryAiVisible(entryId: string, aiVisible: boolean): MemoryEntryView | null {
    const res = this.memoryDb
      .prepare("UPDATE mem_entries SET ai_visible = ?, updated_at = ? WHERE entry_id = ?")
      .run(aiVisible ? 1 : 0, nowIso(), entryId);
    return Number(res.changes) > 0 ? this.getMemoryDetail(entryId) : null;
  }

  // ── Federated Bigram Search (Memory + Vault + Corpus, KB-10 Isolated) ─────

  searchFederated(params: {
    readonly query: string;
    readonly caller: "human" | "ai";
    readonly includeCorpus?: boolean;
    readonly scopeKind?: string;
    readonly scopeId?: string;
    readonly limit?: number;
    readonly liveSessionHits?: readonly FederatedSearchHit[];
  }): { readonly ok: true; readonly data: FederatedSearchResponse } | { readonly ok: false; readonly code: string; readonly message: string } {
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
    const memFilterConds = ["e.status = 'active'"];
    const memFilterParams: unknown[] = [];
    if (aiOnly) memFilterConds.push("e.ai_visible = 1");
    if (params.scopeKind) {
      memFilterConds.push("e.scope_kind = ?");
      memFilterParams.push(params.scopeKind);
    }
    if (params.scopeId) {
      memFilterConds.push("e.scope_id = ?");
      memFilterParams.push(params.scopeId);
    }
    const memFilterSql = memFilterConds.join(" AND ");

    const memRows = this.memoryDb
      .prepare(
        `SELECT e.entry_id, e.title, e.body, e.kind, e.scope_kind, e.scope_id, e.ai_visible,
                mem_fts.tokens AS indexed_tokens, mem_fts.rank AS rank
         FROM mem_fts
         JOIN mem_entries e ON e.entry_id = mem_fts.entry_id
         WHERE mem_fts MATCH ? AND ${memFilterSql}
         ORDER BY mem_fts.rank LIMIT ?`,
      )
      .all(plan.matchExpr, ...memFilterParams, limit * 4);

    let chunkRows: Array<Record<string, unknown>> = [];
    try {
      chunkRows = this.memoryDb
        .prepare(
          `SELECT e.entry_id, e.title, e.body, e.kind, e.scope_kind, e.scope_id, e.ai_visible,
                  mem_chunk_fts.tokens_title, mem_chunk_fts.tokens_body,
                  bm25(mem_chunk_fts, 0.0, 0.0, 0.0, 2.0, 1.0) AS rank
           FROM mem_chunk_fts
           JOIN mem_entries e ON e.entry_id = mem_chunk_fts.entry_id
           WHERE mem_chunk_fts MATCH ? AND ${memFilterSql}
           ORDER BY rank LIMIT ?`,
        )
        .all(plan.matchExpr, ...memFilterParams, limit * 4);
    } catch (err) {
      warnings.push(`mem_chunk_fts_unavailable: ${err instanceof Error ? err.message : String(err)}`);
    }

    const sessionScopeIds = new Set<string>();
    for (const r of [...memRows, ...chunkRows]) {
      if (String(r.scope_kind) === "session") sessionScopeIds.add(String(r.scope_id));
    }
    const scopeCache = this.buildScopeNameCache(sessionScopeIds);

    const bestMemByEntryId = new Map<string, FederatedSearchHit>();
    for (const r of memRows) {
      if (!passesCoverageFilter(String(r.indexed_tokens ?? ""), plan.coverageTerms, plan.minMatches)) continue;
      const entryId = String(r.entry_id);
      const k = String(r.kind);
      const score = Math.abs(Number(r.rank ?? 0));
      const existing = bestMemByEntryId.get(entryId);
      if (!existing || score > existing.score) {
        bestMemByEntryId.set(entryId, {
          source: "memory",
          authoritative: true,
          id: entryId,
          title: String(r.title),
          snippet: makeSnippet(String(r.body)),
          scopeLabel: `${this.resolveScopeDisplayName(String(r.scope_kind), String(r.scope_id), scopeCache)} · ${kindZh[k] ?? k}`,
          aiVisible: Number(r.ai_visible ?? 1) === 1,
          score,
          provenanceKind: "memory",
        });
      }
    }
    for (const r of chunkRows) {
      const combinedTokens = `${String(r.tokens_title ?? "")} ${String(r.tokens_body ?? "")}`;
      if (!passesCoverageFilter(combinedTokens, plan.coverageTerms, plan.minMatches)) continue;
      const entryId = String(r.entry_id);
      const k = String(r.kind);
      const score = Math.abs(Number(r.rank ?? 0));
      const existing = bestMemByEntryId.get(entryId);
      if (!existing || score > existing.score) {
        bestMemByEntryId.set(entryId, {
          source: "memory",
          authoritative: true,
          id: entryId,
          title: String(r.title),
          snippet: makeSnippet(String(r.body)),
          scopeLabel: `${this.resolveScopeDisplayName(String(r.scope_kind), String(r.scope_id), scopeCache)} · ${kindZh[k] ?? k}`,
          aiVisible: Number(r.ai_visible ?? 1) === 1,
          score,
          provenanceKind: "memory",
        });
      }
    }
    memHits.push(
      ...[...bestMemByEntryId.values()].sort((a, b) => b.score - a.score).slice(0, limit),
    );

    // 2. VaultDB search (Personal Knowledge Base)
    const vaultConds = ["vault_fts MATCH ?"];
    const vaultParams: unknown[] = [plan.matchExpr];
    if (aiOnly) vaultConds.push("d.ai_visible = 1");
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
        const corpusRows = this.corpusDb
          .prepare(
            `SELECT c.id, c.host, c.session_id, c.role, c.occurred_at, c.text, c.fts_tokens,
                    s.title AS session_title, corpus_segment_fts.rank AS rank
             FROM corpus_segment_fts
             JOIN corpus_segment c ON c.id = corpus_segment_fts.rowid
             LEFT JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
             WHERE corpus_segment_fts MATCH ? AND c.shadowed = 0
             ORDER BY corpus_segment_fts.rank LIMIT ?`,
          )
          .all(plan.matchExpr, limit * 3);

        for (const r of corpusRows) {
          if (!passesCoverageFilter(String(r.fts_tokens ?? ""), plan.coverageTerms, plan.minMatches)) continue;
          corpusHits.push({
            source: "corpus",
            authoritative: false, // KB-10 hard isolation!
            id: String(r.id),
            title: String(r.session_title || `历史会话 ${String(r.session_id).slice(0, 8)}`),
            snippet: makeSnippet(String(r.text ?? "")),
            scopeLabel: `历史语料（参考）· ${String(r.host)} · ${String(r.role)}`,
            aiVisible: true,
            score: Math.abs(Number(r.rank ?? 0)),
            provenanceKind: "corpus_segment",
            meta: { host: String(r.host), sessionId: String(r.session_id), occurredAt: String(r.occurred_at) },
          });
          if (corpusHits.length >= Math.min(10, limit)) break;
        }
      } catch (err) {
        // Corpus FTS optional if empty/rebuilding; never fail primary memory+vault search,
        // but surface a structured warning instead of swallowing silently.
        warnings.push(`corpus_search_unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const liveHits = [...(params.liveSessionHits ?? [])];
    const combined = [...memHits, ...vaultHits, ...liveHits, ...corpusHits].slice(0, limit * 2);

    return {
      ok: true,
      data: {
        query: params.query,
        total: combined.length,
        hits: combined,
        countsBySource: {
          memory: memHits.length,
          vault: vaultHits.length,
          corpus: corpusHits.length,
          liveSession: liveHits.length,
        },
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    };
  }

  // ── Unified 2-Hop Provenance Graph Resolver ───────────────────────────────

  private loadProvenanceNode(kind: ProvenanceNodeKind, id: string): ProvenanceRef | null {
    if (kind === "memory") {
      const m = this.getMemoryDetail(id);
      if (!m) return null;
      return {
        kind: "memory",
        id: m.entryId,
        title: m.title,
        excerpt: makeSnippet(m.body, 220),
        timestamp: m.updatedAt,
        meta: { scope: `${m.scopeKind}:${m.scopeId}`, kind: m.kind, aiVisible: m.aiVisible },
      };
    }
    if (kind === "vault_doc") {
      const d = this.getVaultDocDetail(id);
      if (!d) return null;
      return {
        kind: "vault_doc",
        id: d.docId,
        title: d.title || d.relPath,
        excerpt: makeSnippet(d.body, 220),
        timestamp: d.updatedAt,
        meta: { relPath: d.relPath, version: d.currentVersion, aiVisible: d.aiVisible },
      };
    }
    if (kind === "corpus_segment") {
      const r = this.corpusDb
        .prepare("SELECT id, host, session_id, role, occurred_at, text FROM corpus_segment WHERE id = ?")
        .get(Number(id));
      if (!r) return null;
      return {
        kind: "corpus_segment",
        id: String(r.id),
        title: `历史语料 #${String(r.id)} (${String(r.role)})`,
        excerpt: makeSnippet(String(r.text), 220),
        timestamp: String(r.occurred_at),
        meta: { host: String(r.host), sessionId: String(r.session_id), authoritative: false },
      };
    }
    if (kind === "doc") {
      const r = this.controlDb.prepare("SELECT * FROM sf_docs WHERE doc_id = ?").get(id);
      if (!r) return null;
      const body = this.files.readText(String(r.path)) ?? "";
      return {
        kind: "doc",
        id: String(r.doc_id),
        title: String(r.title),
        excerpt: makeSnippet(body, 220),
        timestamp: String(r.updated_at),
        meta: { path: String(r.path), version: Number(r.version) },
      };
    }
    if (kind === "function") {
      const r = this.controlDb.prepare("SELECT * FROM sf_functions WHERE function_id = ? OR slug = ?").get(id, id);
      if (!r) return null;
      return {
        kind: "function",
        id: String(r.function_id),
        title: String(r.name),
        excerpt: String(r.summary),
        timestamp: String(r.updated_at),
        meta: { slug: String(r.slug), status: String(r.status) },
      };
    }
    if (kind === "event") {
      const r = this.controlDb.prepare("SELECT * FROM sf_events WHERE event_id = ?").get(id);
      if (!r) return null;
      return {
        kind: "event",
        id: String(r.event_id),
        title: `事件 ${String(r.type)} (#${String(r.seq)})`,
        excerpt: makeSnippet(String(r.payload), 200),
        timestamp: String(r.ts),
        meta: { seq: Number(r.seq), hash: String(r.hash).slice(0, 19) },
      };
    }
    if (kind === "session") {
      const r = this.controlDb.prepare("SELECT * FROM sf_sessions WHERE session_uid = ? OR session_id = ?").get(id, id);
      if (!r) return null;
      return {
        kind: "session",
        id: String(r.session_uid),
        title: String(r.title || r.session_id),
        excerpt: `状态: ${String(r.status)} · cwd: ${String(r.cwd ?? "—")}`,
        timestamp: strOrNull(r.last_seen_at) ?? String(r.opened_at),
        meta: { hostSessionId: String(r.session_id), botId: String(r.bot_id) },
      };
    }
    if (kind === "project") {
      const r = this.controlDb.prepare("SELECT * FROM sf_projects WHERE project_id = ? OR key = ?").get(id, id);
      if (!r) return null;
      return {
        kind: "project",
        id: String(r.project_id),
        title: String(r.name),
        excerpt: `项目标识: ${String(r.key)} · 类型: ${String(r.type)}`,
        timestamp: String(r.updated_at),
      };
    }
    if (kind === "bot") {
      const r = this.controlDb.prepare("SELECT * FROM sf_bots WHERE bot_id = ?").get(id);
      if (!r) return null;
      return {
        kind: "bot",
        id: String(r.bot_id),
        title: String(r.name),
        excerpt: `状态: ${String(r.status)} · 版本 v${String(r.active_version)}`,
        timestamp: String(r.created_at),
      };
    }
    if (kind === "admission") {
      const r = this.memoryDb.prepare("SELECT * FROM mem_admissions WHERE proposal_id = ?").get(id);
      if (!r) return null;
      return {
        kind: "admission",
        id: String(r.proposal_id),
        title: String(r.title),
        excerpt: makeSnippet(String(r.body), 220),
        timestamp: strOrNull(r.decided_at) ?? String(r.proposed_at),
        meta: {
          scopeId: String(r.scope_id),
          kind: String(r.kind),
          status: String(r.status),
          readyState: String(r.ready_state ?? "brewing"),
          proposedBy: String(r.proposed_by),
          decidedBy: strOrNull(r.decided_by),
          publishedEntryId: strOrNull(r.published_entry_id),
        },
      };
    }
    return null;
  }

  private getDirectEdges(node: ProvenanceRef): ProvenanceEdge[] {
    const edges: ProvenanceEdge[] = [];

    if (node.kind === "memory") {
      const linksOut = this.memoryDb
        .prepare("SELECT to_entry_id, rel FROM mem_links WHERE from_entry_id = ? LIMIT 12")
        .all(node.id);
      for (const l of linksOut) {
        const target = this.loadProvenanceNode("memory", String(l.to_entry_id));
        if (target) edges.push({ rel: String(l.rel), direction: "downstream", node: target });
      }
      const linksIn = this.memoryDb
        .prepare("SELECT from_entry_id, rel FROM mem_links WHERE to_entry_id = ? LIMIT 12")
        .all(node.id);
      for (const l of linksIn) {
        const src = this.loadProvenanceNode("memory", String(l.from_entry_id));
        if (src) edges.push({ rel: String(l.rel), direction: "upstream", node: src });
      }
      const mem = this.getMemoryDetail(node.id);
      if (mem) {
        if (mem.scopeKind === "project") {
          const p = this.loadProvenanceNode("project", mem.scopeId);
          if (p) edges.push({ rel: "belongs_to_project", direction: "upstream", node: p });
        } else if (mem.scopeKind === "bot") {
          const b = this.loadProvenanceNode("bot", mem.scopeId);
          if (b) edges.push({ rel: "belongs_to_bot", direction: "upstream", node: b });
        }
        for (const sr of mem.sourceRefs.slice(0, 6)) {
          if (sr && typeof sr === "object") {
            const ref = sr as Record<string, unknown>;
            const rKind = String(ref.kind ?? "") as ProvenanceNodeKind;
            const rId = String(ref.id ?? ref.doc_id ?? ref.entry_id ?? ref.proposal_id ?? "");
            if (rId && ["vault_doc", "doc", "memory", "session", "event", "corpus_segment", "admission", "function"].includes(rKind)) {
              const target = this.loadProvenanceNode(rKind, rId);
              if (target) edges.push({ rel: "source_ref", direction: "upstream", node: target });
            }
          }
        }
      }
    } else if (node.kind === "vault_doc") {
      const doc = this.getVaultDocDetail(node.id);
      if (doc) {
        for (const out of doc.outgoingLinks.slice(0, 10)) {
          if (out.resolvedDocId) {
            const t = this.loadProvenanceNode("vault_doc", out.resolvedDocId);
            if (t) edges.push({ rel: "wikilink", direction: "downstream", node: t });
          }
        }
        for (const back of doc.backlinks.slice(0, 10)) {
          const s = this.loadProvenanceNode("vault_doc", back.fromDocId);
          if (s) edges.push({ rel: "backlink", direction: "upstream", node: s });
        }
      }
    } else if (node.kind === "admission") {
      const adm = this.memoryDb.prepare("SELECT * FROM mem_admissions WHERE proposal_id = ?").get(node.id);
      if (adm) {
        const publishedEntryId = strOrNull(adm.published_entry_id);
        if (publishedEntryId) {
          const memNode = this.loadProvenanceNode("memory", publishedEntryId);
          if (memNode) edges.push({ rel: "published_memory", direction: "downstream", node: memNode });
        }
        const scopeId = String(adm.scope_id ?? "").trim();
        if (scopeId) {
          const fnRow = this.controlDb
            .prepare("SELECT function_id FROM sf_functions WHERE slug = ? OR origin_role_key = ? OR function_id = ? LIMIT 1")
            .get(scopeId, scopeId, scopeId);
          if (fnRow) {
            const fnNode = this.loadProvenanceNode("function", String(fnRow.function_id));
            if (fnNode) edges.push({ rel: "linked_function", direction: "related", node: fnNode });
          }
          const projNode = this.loadProvenanceNode("project", scopeId);
          if (projNode) edges.push({ rel: "belongs_to_project", direction: "upstream", node: projNode });
          const botNode = this.loadProvenanceNode("bot", scopeId);
          if (botNode) edges.push({ rel: "belongs_to_bot", direction: "upstream", node: botNode });
        }
        // Check story_card_json for explicit linkedFunctionId if different from scope lookup
        const card = parseJsonSafe<Record<string, unknown>>(adm.story_card_json, {});
        const cardFnId = typeof card.linkedFunctionId === "string" ? card.linkedFunctionId.trim() : "";
        if (cardFnId) {
          const fnNode = this.loadProvenanceNode("function", cardFnId);
          if (fnNode) edges.push({ rel: "linked_function", direction: "related", node: fnNode });
        }
      }
    }

    // Cross-cutting event ledger refs (links any node to up to 6 audit/history events)
    const seenEventIds = new Set<string>();
    const evRefs = this.controlDb
      .prepare(
        `SELECT e.event_id, e.type, e.ts, e.seq, e.payload, e.hash
         FROM sf_event_refs r
         JOIN sf_events e ON e.seq = r.event_seq
         WHERE r.ref_id = ?
         ORDER BY e.seq DESC LIMIT 6`,
      )
      .all(node.id);
    for (const ev of evRefs) {
      const evId = String(ev.event_id);
      seenEventIds.add(evId);
      edges.push({
        rel: `event:${String(ev.type)}`,
        direction: "related",
        node: {
          kind: "event",
          id: evId,
          title: `账本事件 ${String(ev.type)} (#${String(ev.seq)})`,
          excerpt: makeSnippet(String(ev.payload), 160),
          timestamp: String(ev.ts),
        },
      });
    }
    if (seenEventIds.size < 6) {
      const subjEvents = this.controlDb
        .prepare(
          `SELECT event_id, type, ts, seq, payload, hash
           FROM sf_events
           WHERE subject_id = ?
           ORDER BY seq DESC LIMIT 6`,
        )
        .all(node.id);
      for (const ev of subjEvents) {
        const evId = String(ev.event_id);
        if (seenEventIds.has(evId)) continue;
        seenEventIds.add(evId);
        edges.push({
          rel: `event:${String(ev.type)}`,
          direction: "related",
          node: {
            kind: "event",
            id: evId,
            title: `账本事件 ${String(ev.type)} (#${String(ev.seq)})`,
            excerpt: makeSnippet(String(ev.payload), 160),
            timestamp: String(ev.ts),
          },
        });
        if (seenEventIds.size >= 6) break;
      }
    }

    return edges;
  }

  resolveProvenance2Hop(kind: ProvenanceNodeKind, id: string): ProvenanceGraph | null {
    const root = this.loadProvenanceNode(kind, id);
    if (!root) return null;
    const seen = new Set<string>([`${root.kind}:${root.id}`]);
    const hop1 = this.getDirectEdges(root).filter((e) => {
      const k = `${e.node.kind}:${e.node.id}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });

    const hop2: ProvenanceEdge[] = [];
    for (const h1 of hop1.slice(0, 8)) {
      if (h1.node.kind === "event") continue;
      for (const e of this.getDirectEdges(h1.node).slice(0, 4)) {
        const k = `${e.node.kind}:${e.node.id}`;
        if (seen.has(k)) continue;
        seen.add(k);
        hop2.push(e);
      }
    }
    return { root, hop1, hop2 };
  }

  // ── Personal Knowledge Base (Vault) + AI Batch Ingestion & Rollback ──────

  private ensureDefaultVaultRoot(): string {
    const existing = this.memoryDb.prepare("SELECT root_fingerprint FROM vault_root ORDER BY created_at ASC LIMIT 1").get();
    if (existing) return String(existing.root_fingerprint);
    const fp = sha256Hex("superfish-personal-vault").slice(0, 16);
    const now = nowIso();
    this.memoryDb
      .prepare(
        `INSERT INTO vault_root (root_fingerprint, display_name, kind, materialize_policy, status, created_at, updated_at)
         VALUES (?, '个人知识库', 'folder', 'mirror_on_write', 'active', ?, ?)`,
      )
      .run(fp, now, now);
    return fp;
  }

  listVaultDocs(filter?: {
    readonly query?: string;
    readonly aiVisibleOnly?: boolean;
    readonly limit?: number;
  }): readonly VaultDocSummaryView[] {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (filter?.aiVisibleOnly) conds.push("d.ai_visible = 1");
    if (filter?.query && filter.query.trim().length > 0) {
      conds.push("(d.title LIKE ? ESCAPE '\\' OR d.rel_path LIKE ? ESCAPE '\\')");
      const like = `%${escapeLikePattern(filter.query.trim())}%`;
      params.push(like, like);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(2000, Math.floor(filter?.limit ?? 500)));
    params.push(limit);

    const rows = this.memoryDb
      .prepare(
        `SELECT d.doc_id, d.root_fingerprint, d.rel_path, d.title, d.current_version,
                d.presence, d.ai_visible, d.updated_at,
                (SELECT count(*) FROM vault_link l
                 JOIN vault_version v ON v.version_id = l.version_id
                 WHERE l.doc_id = d.doc_id AND v.version = d.current_version
                   AND l.resolution IN ('missing', 'ambiguous')) AS broken_links
         FROM vault_doc d
         ${where}
         ORDER BY d.updated_at DESC LIMIT ?`,
      )
      .all(...params);

    const metaRows = this.controlDb
      .prepare("SELECT doc_id, category, summary FROM sf_vault_doc_meta")
      .all();
    const metaMap = new Map<string, { readonly category: string; readonly summary: string }>();
    for (const m of metaRows) {
      metaMap.set(String(m.doc_id), {
        category: String(m.category ?? ""),
        summary: String(m.summary ?? ""),
      });
    }

    return rows.map((r) => {
      const docId = String(r.doc_id);
      const meta = metaMap.get(docId);
      return {
        docId,
        rootFingerprint: String(r.root_fingerprint),
        relPath: String(r.rel_path),
        title: String(r.title || r.rel_path),
        currentVersion: Number(r.current_version),
        presence: String(r.presence),
        aiVisible: Number(r.ai_visible ?? 1) === 1,
        brokenLinkCount: Number(r.broken_links ?? 0),
        ...(meta && meta.category ? { category: meta.category } : {}),
        ...(meta && meta.summary ? { analysisSummary: meta.summary } : {}),
        updatedAt: String(r.updated_at),
      };
    });
  }

  getVaultDocDetail(docId: string): VaultDocDetailView | null {
    const r = this.memoryDb
      .prepare(
        `SELECT doc_id, root_fingerprint, rel_path, title, current_version,
                presence, ai_visible, updated_at
         FROM vault_doc WHERE doc_id = ?`,
      )
      .get(docId);
    if (!r) return null;
    const ver = this.memoryDb
      .prepare("SELECT version_id, body, frontmatter_json FROM vault_version WHERE doc_id = ? AND version = ?")
      .get(docId, Number(r.current_version));

    const outgoingLinks = ver
      ? this.memoryDb
          .prepare("SELECT link_id, line_no, target_raw, resolution, resolved_doc_id FROM vault_link WHERE version_id = ? ORDER BY line_no ASC")
          .all(ver.version_id)
          .map((l) => ({
            linkId: String(l.link_id),
            lineNo: Number(l.line_no),
            targetRaw: String(l.target_raw),
            resolution: String(l.resolution),
            resolvedDocId: strOrNull(l.resolved_doc_id),
          }))
      : [];

    const backlinks = this.memoryDb
      .prepare(
        `SELECT l.doc_id AS from_doc_id, d.title AS from_title, d.rel_path AS from_rel_path, l.line_no
         FROM vault_link l
         JOIN vault_doc d ON d.doc_id = l.doc_id
         WHERE l.resolved_doc_id = ?
         ORDER BY d.title ASC LIMIT 40`,
      )
      .all(docId)
      .map((b) => ({
        fromDocId: String(b.from_doc_id),
        fromTitle: String(b.from_title || b.from_rel_path),
        fromRelPath: String(b.from_rel_path),
        lineNo: Number(b.line_no),
      }));

    const meta = this.controlDb
      .prepare("SELECT category, summary FROM sf_vault_doc_meta WHERE doc_id = ?")
      .get(docId);

    return {
      docId: String(r.doc_id),
      rootFingerprint: String(r.root_fingerprint),
      relPath: String(r.rel_path),
      title: String(r.title || r.rel_path),
      currentVersion: Number(r.current_version),
      presence: String(r.presence),
      aiVisible: Number(r.ai_visible ?? 1) === 1,
      brokenLinkCount: outgoingLinks.filter((l) => l.resolution === "missing" || l.resolution === "ambiguous").length,
      ...(meta && String(meta.category ?? "") ? { category: String(meta.category) } : {}),
      ...(meta && String(meta.summary ?? "") ? { analysisSummary: String(meta.summary) } : {}),
      updatedAt: String(r.updated_at),
      body: ver ? String(ver.body) : "",
      frontmatter: ver ? parseJsonSafe<Record<string, unknown>>(ver.frontmatter_json, {}) : {},
      outgoingLinks,
      backlinks,
    };
  }

  setVaultDocAiVisible(docId: string, aiVisible: boolean): VaultDocDetailView | null {
    const res = this.memoryDb
      .prepare("UPDATE vault_doc SET ai_visible = ?, updated_at = ? WHERE doc_id = ?")
      .run(aiVisible ? 1 : 0, nowIso(), docId);
    return Number(res.changes) > 0 ? this.getVaultDocDetail(docId) : null;
  }

  listVaultBrokenLinks(): readonly VaultBrokenLinkView[] {
    const rows = this.memoryDb
      .prepare(
        `SELECT l.link_id, l.doc_id, d.title AS doc_title, d.rel_path AS doc_rel_path,
                l.line_no, l.target_raw, l.resolution, l.candidates_json
         FROM vault_link l
         JOIN vault_doc d ON d.doc_id = l.doc_id
         JOIN vault_version v ON v.version_id = l.version_id AND v.version = d.current_version
         WHERE l.resolution IN ('missing', 'ambiguous')
         ORDER BY d.rel_path ASC, l.line_no ASC`,
      )
      .all();
    return rows.map((r) => ({
      linkId: String(r.link_id),
      docId: String(r.doc_id),
      docTitle: String(r.doc_title || r.doc_rel_path),
      docRelPath: String(r.doc_rel_path),
      lineNo: Number(r.line_no),
      targetRaw: String(r.target_raw),
      resolution: String(r.resolution) as "missing" | "ambiguous",
      candidates: parseJsonSafe<string[]>(r.candidates_json, []),
    }));
  }

  /**
   * Controlled AI Batch Ingestion into Personal Knowledge Base (File-over-App).
   * Writes standard Markdown files atomically under `vault/<relPath>` via `VersionedFileStore`
   * and logs a rollback-capable `vault_import_batches` record.
   *
   * Pre-existing documents overwritten by this batch are snapshotted BEFORE writing to disk
   * into `overwritten_docs_json`, so `rollbackVaultImportBatch()` restores them cleanly instead
   * of deleting pre-existing user files.
   */
  ingestVaultBatch(params: {
    readonly sourceKind: VaultImportBatchView["sourceKind"];
    readonly sourceLabel: string;
    readonly files: readonly VaultIngestFileInput[];
    readonly actorId: string;
  }): VaultImportBatchView {
    // Phase 0: Full pre-validation (ZERO disk writes or DB mutations before every path passes!)
    const validatedFiles: Array<{
      readonly cleanRel: string;
      readonly storageRel: string;
      readonly content: string;
      readonly aiVisible: number;
    }> = [];
    const seenCleanRel = new Set<string>();
    for (const item of params.files) {
      const rawRel = typeof item.relPath === "string" ? item.relPath : "";
      if (rawRel.trim().length === 0) {
        throw new PathSecurityError("EMPTY_PATH", "Vault file relative path cannot be empty");
      }
      if (rawRel.includes("\0") || /^[A-Za-z]:/.test(rawRel) || rawRel.startsWith("\\\\") || rawRel.startsWith("//")) {
        // Trigger canonical path security error before stripping leading slashes
        this.files.resolvePath(rawRel);
      }
      const cleanRel = rawRel.replace(/\\/g, "/").replace(/^\/+/, "");
      if (cleanRel.length === 0) {
        throw new PathSecurityError("EMPTY_PATH", "Vault file relative path cannot be empty");
      }
      if (seenCleanRel.has(cleanRel)) {
        throw new Error(`DUPLICATE_VAULT_REL_PATH: 同一批次存在重复文件路径 ${cleanRel}`);
      }
      seenCleanRel.add(cleanRel);
      const storageRel = `vault/${cleanRel}`;
      // Pre-validate against `..`, `.`, drive letters, UNC, root escape, and symlink/junction escapes
      this.files.resolvePath(storageRel);
      validatedFiles.push({
        cleanRel,
        storageRel,
        content: item.content,
        aiVisible: item.aiVisible === false ? 0 : 1,
      });
    }

    const rootFp = this.ensureDefaultVaultRoot();
    const batchId = nextId("vaultBatch");
    const now = nowIso();
    const createdFiles: string[] = [];
    const createdDocIds: string[] = [];
    const overwrittenDocs: OverwrittenVaultDocRecord[] = [];
    const overwrittenByRel = new Map<string, OverwrittenVaultDocRecord>();

    // Snapshot any pre-existing vault_doc / disk content BEFORE mutating disk files!
    const preWriteSnapshots = new Map<
      string,
      {
        readonly docId: string;
        readonly prevVersion: number;
        readonly prevTitle: string;
        readonly prevAiVisible: number;
        readonly prevSha256: string | null;
        readonly prevSize: number | null;
        readonly prevContent: string;
      }
    >();

    for (const item of validatedFiles) {
      const { cleanRel, storageRel } = item;
      if (preWriteSnapshots.has(cleanRel)) continue;
      const existingDoc = this.memoryDb
        .prepare(
          `SELECT doc_id, current_version, title, ai_visible, observed_sha256, observed_size
           FROM vault_doc
           WHERE root_fingerprint = ? AND rel_path = ?`,
        )
        .get(rootFp, cleanRel);
      if (existingDoc) {
        const docId = String(existingDoc.doc_id);
        const prevVersion = Number(existingDoc.current_version ?? 0);
        const diskContent = this.files.readText(storageRel);
        let prevContent = diskContent;
        if (prevContent === null && prevVersion > 0) {
          const prevVerRow = this.memoryDb
            .prepare("SELECT body FROM vault_version WHERE doc_id = ? AND version = ?")
            .get(docId, prevVersion);
          prevContent = prevVerRow ? String(prevVerRow.body ?? "") : "";
        }
        preWriteSnapshots.set(cleanRel, {
          docId,
          prevVersion,
          prevTitle: String(existingDoc.title ?? ""),
          prevAiVisible: Number(existingDoc.ai_visible ?? 1),
          prevSha256: strOrNull(existingDoc.observed_sha256),
          prevSize:
            existingDoc.observed_size === null || existingDoc.observed_size === undefined
              ? null
              : Number(existingDoc.observed_size),
          prevContent: prevContent ?? "",
        });
      }
    }

    // Phase 1 & 2: Reversible disk writes + atomic SQLite commit with full compensating rollback on any error
    const writtenThisBatch: Array<{
      readonly storageRel: string;
      readonly existedBefore: boolean;
      readonly prevBuffer: Buffer | null;
    }> = [];

    try {
      const prepared = validatedFiles.map((item) => {
        const prevBuffer = this.files.readBuffer(item.storageRel);
        const existedBefore = prevBuffer !== null;
        const writeRes = this.files.write(item.storageRel, item.content);
        writtenThisBatch.push({
          storageRel: item.storageRel,
          existedBefore,
          prevBuffer,
        });
        const parsed = parseVaultMarkdown(item.cleanRel, item.content);
        return {
          cleanRel: item.cleanRel,
          storageRel: item.storageRel,
          content: item.content,
          aiVisible: item.aiVisible,
          writeRes,
          parsed,
        };
      });

      inImmediateTx(this.memoryDb, () => {
        // Build stem lookup for resolving wikilinks inside vault
        const existingDocs = this.memoryDb
          .prepare("SELECT doc_id, rel_path, title FROM vault_doc WHERE root_fingerprint = ?")
          .all(rootFp);
        const stemToDocIds = new Map<string, string[]>();
        const addStem = (relPath: string, docId: string): void => {
          const stem = relPath.split("/").pop()!.replace(/\.md$/i, "").toLowerCase();
          const arr = stemToDocIds.get(stem) ?? [];
          if (!arr.includes(docId)) arr.push(docId);
          stemToDocIds.set(stem, arr);
        };
        for (const ed of existingDocs) addStem(String(ed.rel_path), String(ed.doc_id));

        const docRecords: Array<{ docId: string; versionId: string; parsed: ReturnType<typeof parseVaultMarkdown> }> = [];

        for (const item of prepared) {
          const prev = this.memoryDb
            .prepare("SELECT doc_id, current_version FROM vault_doc WHERE root_fingerprint = ? AND rel_path = ?")
            .get(rootFp, item.cleanRel);
          const docId = prev ? String(prev.doc_id) : nextId("vaultDoc");
          const nextVer = prev ? Number(prev.current_version) + 1 : 1;
          const versionId = nextId("vaultVersion");

          if (prev) {
            const snap = preWriteSnapshots.get(item.cleanRel);
            if (snap && !overwrittenByRel.has(item.cleanRel)) {
              const ovRec: OverwrittenVaultDocRecord = {
                docId: snap.docId,
                relPath: item.cleanRel,
                storageRel: item.storageRel,
                prevVersion: snap.prevVersion,
                prevTitle: snap.prevTitle,
                prevAiVisible: snap.prevAiVisible,
                prevSha256: snap.prevSha256,
                prevSize: snap.prevSize,
                prevContent: snap.prevContent,
              };
              overwrittenByRel.set(item.cleanRel, ovRec);
              overwrittenDocs.push(ovRec);
            }
            this.memoryDb
              .prepare(
                `UPDATE vault_doc
                 SET title = ?, current_version = ?, presence = 'present', ai_visible = ?,
                     observed_sha256 = ?, observed_size = ?, updated_at = ?
                 WHERE doc_id = ?`,
              )
              .run(item.parsed.title, nextVer, item.aiVisible, item.writeRes.rawSha256, item.writeRes.sizeBytes, now, docId);
          } else {
            this.memoryDb
              .prepare(
                `INSERT INTO vault_doc
                 (doc_id, root_fingerprint, rel_path, title, current_version, presence, ai_visible,
                  observed_sha256, observed_size, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 1, 'present', ?, ?, ?, ?, ?)`,
              )
              .run(docId, rootFp, item.cleanRel, item.parsed.title, item.aiVisible, item.writeRes.rawSha256, item.writeRes.sizeBytes, now, now);
            createdDocIds.push(docId);
            createdFiles.push(item.storageRel);
          }

          this.memoryDb
            .prepare(
              `INSERT INTO vault_version
               (version_id, doc_id, version, body, source_sha256, body_sha256, size_bytes, frontmatter_json, captured_at, captured_by)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              versionId,
              docId,
              nextVer,
              item.content,
              item.writeRes.rawSha256,
              bodyHash(item.content),
              item.writeRes.sizeBytes,
              JSON.stringify(item.parsed.frontmatter),
              now,
              params.actorId,
            );

          // Update vault_fts
          this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(docId);
          this.memoryDb
            .prepare("INSERT INTO vault_fts (doc_id, version, tokens_title, tokens_body) VALUES (?, ?, ?, ?)")
            .run(docId, nextVer, ftsTerms(tokenize(item.parsed.title)).join(" "), ftsTerms(tokenize(item.content)).join(" "));

          addStem(item.cleanRel, docId);
          docRecords.push({ docId, versionId, parsed: item.parsed });
        }

        // Resolve wikilinks
        const insLink = this.memoryDb.prepare(
          `INSERT OR IGNORE INTO vault_link
           (link_id, version_id, doc_id, line_no, target_raw, target_norm, resolution, resolved_doc_id, candidates_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const rec of docRecords) {
          for (const wl of rec.parsed.wikilinks) {
            const hits = stemToDocIds.get(wl.targetNorm) ?? [];
            if (hits.length === 1) {
              insLink.run(nextId("link"), rec.versionId, rec.docId, wl.lineNo, wl.targetRaw, wl.targetNorm, "resolved", hits[0]!, "[]");
            } else if (hits.length >= 2) {
              insLink.run(nextId("link"), rec.versionId, rec.docId, wl.lineNo, wl.targetRaw, wl.targetNorm, "ambiguous", null, JSON.stringify(hits));
            } else {
              insLink.run(nextId("link"), rec.versionId, rec.docId, wl.lineNo, wl.targetRaw, wl.targetNorm, "missing", null, "[]");
            }
          }
        }

        this.memoryDb
          .prepare(
            `INSERT INTO vault_import_batches
             (batch_id, root_fingerprint, source_kind, source_label, files_json, doc_ids_json, overwritten_docs_json, status, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'committed', ?, ?)`,
          )
          .run(
            batchId,
            rootFp,
            params.sourceKind,
            params.sourceLabel.trim(),
            JSON.stringify(createdFiles),
            JSON.stringify(createdDocIds),
            JSON.stringify(overwrittenDocs),
            params.actorId,
            now,
          );
      });
    } catch (err) {
      // Compensating rollback in reverse write order: guarantee zero orphan files & byte-exact restoration
      for (let i = writtenThisBatch.length - 1; i >= 0; i -= 1) {
        const entry = writtenThisBatch[i]!;
        try {
          if (entry.existedBefore && entry.prevBuffer !== null) {
            this.files.write(entry.storageRel, entry.prevBuffer);
          } else {
            this.files.remove(entry.storageRel);
          }
        } catch {
          // Best-effort rollback so every remaining file is still restored
        }
      }
      throw err;
    }

    return {
      batchId,
      rootFingerprint: rootFp,
      sourceKind: params.sourceKind,
      sourceLabel: params.sourceLabel.trim(),
      files: createdFiles,
      docIds: createdDocIds,
      status: "committed",
      createdBy: params.actorId,
      createdAt: now,
      rolledBackAt: null,
      rollbackReason: null,
    };
  }

  listVaultImportBatches(): readonly VaultImportBatchView[] {
    return this.memoryDb
      .prepare("SELECT * FROM vault_import_batches ORDER BY created_at DESC LIMIT 50")
      .all()
      .map((r) => ({
        batchId: String(r.batch_id),
        rootFingerprint: String(r.root_fingerprint),
        sourceKind: String(r.source_kind) as VaultImportBatchView["sourceKind"],
        sourceLabel: String(r.source_label),
        files: parseJsonSafe<string[]>(r.files_json, []),
        docIds: parseJsonSafe<string[]>(r.doc_ids_json, []),
        status: String(r.status) as "committed" | "rolled_back",
        createdBy: String(r.created_by),
        createdAt: String(r.created_at),
        rolledBackAt: strOrNull(r.rolled_back_at),
        rollbackReason: strOrNull(r.rollback_reason),
      }));
  }

  rollbackVaultImportBatch(batchId: string, reason: string): VaultImportBatchView | null {
    const row = this.memoryDb.prepare("SELECT * FROM vault_import_batches WHERE batch_id = ?").get(batchId);
    if (!row || String(row.status) === "rolled_back") return null;

    const createdFiles = parseJsonSafe<string[]>(row.files_json, []);
    const createdDocIds = parseJsonSafe<string[]>(row.doc_ids_json, []);
    const overwrittenDocs = parseJsonSafe<OverwrittenVaultDocRecord[]>(row.overwritten_docs_json, []);
    const overwrittenPaths = new Set(overwrittenDocs.map((ov) => ov.storageRel));
    const now = nowIso();

    inImmediateTx(this.memoryDb, () => {
      // 1. Delete ONLY newly created docs belonging to this batch
      for (const docId of createdDocIds) {
        this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(docId);
        this.memoryDb.prepare("DELETE FROM vault_version WHERE doc_id = ?").run(docId);
        this.memoryDb.prepare("DELETE FROM vault_doc WHERE doc_id = ?").run(docId);
      }

      // 2. Restore every pre-existing overwritten doc back to its pre-batch version & FTS index
      for (const ov of overwrittenDocs) {
        this.memoryDb
          .prepare("DELETE FROM vault_version WHERE doc_id = ? AND version > ?")
          .run(ov.docId, ov.prevVersion);

        this.memoryDb
          .prepare(
            `UPDATE vault_doc
             SET title = ?, current_version = ?, presence = 'present', ai_visible = ?,
                 observed_sha256 = ?, observed_size = ?, updated_at = ?
             WHERE doc_id = ?`,
          )
          .run(
            ov.prevTitle,
            ov.prevVersion,
            ov.prevAiVisible,
            ov.prevSha256,
            ov.prevSize,
            now,
            ov.docId,
          );

        this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(ov.docId);
        if (ov.prevVersion > 0) {
          this.memoryDb
            .prepare("INSERT INTO vault_fts (doc_id, version, tokens_title, tokens_body) VALUES (?, ?, ?, ?)")
            .run(
              ov.docId,
              ov.prevVersion,
              ftsTerms(tokenize(ov.prevTitle)).join(" "),
              ftsTerms(tokenize(ov.prevContent)).join(" "),
            );
        }
      }

      this.memoryDb
        .prepare("UPDATE vault_import_batches SET status = 'rolled_back', rolled_back_at = ?, rollback_reason = ? WHERE batch_id = ?")
        .run(now, reason || "owner_rollback", batchId);
    });

    // 3. Restore overwritten disk files atomically (NEVER delete them!)
    for (const ov of overwrittenDocs) {
      try {
        this.files.write(ov.storageRel, ov.prevContent);
      } catch {
        // best-effort disk restore after DB rollback
      }
    }

    // 4. Remove ONLY newly created disk files (guard against any overlap with overwritten files)
    for (const rel of createdFiles) {
      if (overwrittenPaths.has(rel)) continue;
      try {
        this.files.remove(rel);
      } catch {
        // best-effort file removal after DB rollback
      }
    }

    return this.listVaultImportBatches().find((b) => b.batchId === batchId) ?? null;
  }

  // ── InjectAssembler (KV-Cache Safe) + mem_access Logging ─────────────────

  assembleInjectContext(params: {
    readonly botId: string;
    readonly projectId?: string | null;
    readonly sessionUid?: string | null;
    readonly query?: string;
    readonly maxMemories?: number;
    readonly mode?: InjectContextMode;
  }): InjectContextBundle | null {
    const mode: InjectContextMode = params.mode ?? "full";
    const bot = this.controlDb.prepare("SELECT * FROM sf_bots WHERE bot_id = ?").get(params.botId);
    if (!bot) return null;
    const ver = this.controlDb
      .prepare("SELECT * FROM sf_bot_versions WHERE bot_id = ? AND version = ?")
      .get(params.botId, Number(bot.active_version ?? 1));
    const fns = this.controlDb
      .prepare(
        `SELECT f.name, f.slug, f.summary
         FROM sf_functions f
         JOIN sf_bot_functions bf ON bf.function_id = f.function_id
         WHERE bf.bot_id = ? AND bf.unmounted_at IS NULL AND f.status = 'published'
         ORDER BY f.slug ASC`,
      )
      .all(params.botId)
      .map((f) => ({ name: String(f.name), slug: String(f.slug), summary: String(f.summary) }));

    let projectName: string | null = null;
    let projectGoalExcerpt: string | null = null;
    const projectScopeIds = new Set<string>();
    if (mode !== "bot-only" && params.projectId && params.projectId.trim().length > 0) {
      const cleanProj = params.projectId.trim();
      projectScopeIds.add(cleanProj);
      const p = this.controlDb
        .prepare("SELECT project_id, name, key FROM sf_projects WHERE project_id = ? OR key = ? LIMIT 1")
        .get(cleanProj, cleanProj);
      if (p) {
        projectName = String(p.name);
        projectScopeIds.add(String(p.project_id));
        if (p.key) projectScopeIds.add(String(p.key));
        const g = this.controlDb
          .prepare("SELECT path FROM sf_docs WHERE project_id = ? AND status = 'active' AND path LIKE '%goal.v%.md' ORDER BY version DESC LIMIT 1")
          .get(String(p.project_id));
        if (g) projectGoalExcerpt = this.files.readText(String(g.path));
      }
    }

    const cleanSessionUid = typeof params.sessionUid === "string" ? params.sessionUid.trim() : "";

    const excludedPrivateCount = Number(
      this.memoryDb.prepare("SELECT count(*) AS n FROM mem_entries WHERE status = 'active' AND ai_visible = 0").get()?.n ?? 0,
    );

    const maxMem = Math.max(1, Math.min(12, params.maxMemories ?? 5));
    type SelectedInjectMemory = {
      readonly entryId: string;
      readonly kind: string;
      readonly title: string;
      readonly body: string;
      readonly scopeKind: string;
      readonly scopeLabel: string;
    };
    let selectedMemories: SelectedInjectMemory[] = [];
    const trimmedQuery = typeof params.query === "string" ? params.query.trim() : "";

    // Unified SQL scope pushdown for both `bot-only` and `full` modes (empty & non-empty query)
    const scopeClauses: string[] = ["(e.scope_kind = 'bot' AND e.scope_id = ?)"];
    const scopeSqlParams: unknown[] = [params.botId];
    if (mode !== "bot-only") {
      if (cleanSessionUid.length > 0) {
        scopeClauses.push("(e.scope_kind = 'session' AND e.scope_id = ?)");
        scopeSqlParams.push(cleanSessionUid);
      }
      if (projectScopeIds.size > 0) {
        const ids = [...projectScopeIds];
        const placeholders = ids.map(() => "?").join(", ");
        scopeClauses.push(`(e.scope_kind = 'project' AND e.scope_id IN (${placeholders}))`);
        scopeSqlParams.push(...ids);
      }
    }
    const scopeWhereSql = `(${scopeClauses.join(" OR ")})`;

    // Defense-in-depth fail-closed scope guard (project empty-set strictly rejected!)
    const isAllowedInScope = (scopeKind: string, scopeId: string): boolean => {
      if (mode === "bot-only") {
        return scopeKind === "bot" && scopeId === params.botId;
      }
      if (scopeKind === "bot") return scopeId === params.botId;
      if (scopeKind === "session") return cleanSessionUid.length > 0 && scopeId === cleanSessionUid;
      if (scopeKind === "project") return projectScopeIds.size > 0 && projectScopeIds.has(scopeId);
      return false;
    };

    const toSelectedMemory = (r: Record<string, unknown>): SelectedInjectMemory => {
      const scopeKind = String(r.scope_kind);
      return {
        entryId: String(r.entry_id),
        kind: String(r.kind),
        title: String(r.title),
        body: String(r.body),
        scopeKind,
        scopeLabel: resolveInjectMemoryScopeLabel(scopeKind) ?? scopeKind,
      };
    };

    if (trimmedQuery.length > 0) {
      const plan = buildMatchPlan(trimmedQuery);
      if (plan.ok && !plan.empty && plan.matchExpr) {
        const ftsLimit = Math.max(maxMem * 4, 20);
        const memRows = this.memoryDb
          .prepare(
            `SELECT e.entry_id, e.kind, e.title, e.body, e.scope_kind, e.scope_id, e.updated_at,
                    mem_fts.tokens AS indexed_tokens, mem_fts.rank AS rank
             FROM mem_fts
             JOIN mem_entries e ON e.entry_id = mem_fts.entry_id
             WHERE mem_fts MATCH ?
               AND e.status = 'active' AND e.ai_visible = 1
               AND ${scopeWhereSql}
             ORDER BY mem_fts.rank
             LIMIT ?`,
          )
          .all(plan.matchExpr, ...scopeSqlParams, ftsLimit);

        let chunkRows: Array<Record<string, unknown>> = [];
        try {
          chunkRows = this.memoryDb
            .prepare(
              `SELECT e.entry_id, e.kind, e.title, e.body, e.scope_kind, e.scope_id, e.updated_at,
                      mem_chunk_fts.tokens_title, mem_chunk_fts.tokens_body,
                      bm25(mem_chunk_fts, 0.0, 0.0, 0.0, 2.0, 1.0) AS rank
               FROM mem_chunk_fts
               JOIN mem_entries e ON e.entry_id = mem_chunk_fts.entry_id
               WHERE mem_chunk_fts MATCH ?
                 AND e.status = 'active' AND e.ai_visible = 1
                 AND ${scopeWhereSql}
               ORDER BY rank
               LIMIT ?`,
            )
            .all(plan.matchExpr, ...scopeSqlParams, ftsLimit);
        } catch {
          // mem_chunk_fts fallback best-effort; mem_fts + LIKE fallback still cover recall
        }

        const rankedByEntryId = new Map<
          string,
          { readonly item: SelectedInjectMemory; readonly score: number; readonly updatedAt: string }
        >();
        const considerRow = (r: Record<string, unknown>, indexedTokens: string): void => {
          const scopeKind = String(r.scope_kind);
          const scopeId = String(r.scope_id);
          if (!isAllowedInScope(scopeKind, scopeId)) return;
          if (!passesCoverageFilter(indexedTokens, plan.coverageTerms, plan.minMatches)) return;
          const entryId = String(r.entry_id);
          const score = Math.abs(Number(r.rank ?? 0));
          const updatedAt = String(r.updated_at ?? "");
          const existing = rankedByEntryId.get(entryId);
          if (!existing || score > existing.score) {
            rankedByEntryId.set(entryId, { item: toSelectedMemory(r), score, updatedAt });
          }
        };

        for (const r of memRows) {
          considerRow(r, String(r.indexed_tokens ?? ""));
        }
        for (const r of chunkRows) {
          considerRow(r, `${String(r.tokens_title ?? "")} ${String(r.tokens_body ?? "")}`);
        }

        selectedMemories = [...rankedByEntryId.values()]
          .sort(
            (a, b) =>
              b.score - a.score
              || b.updatedAt.localeCompare(a.updatedAt)
              || a.item.entryId.localeCompare(b.item.entryId),
          )
          .slice(0, maxMem)
          .map((entry) => entry.item);
      }

      // Scoped SQL LIKE fallback when FTS yields 0 hits (strictly bounded & scope-pushed-down)
      if (selectedMemories.length === 0 && Buffer.byteLength(trimmedQuery, "utf8") <= 256) {
        const likeTerms = trimmedQuery
          .split(/\s+/)
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
          .slice(0, 4);
        if (likeTerms.length > 0) {
          const likeConds = likeTerms.map(() => "(e.title LIKE ? ESCAPE '\\' OR e.body LIKE ? ESCAPE '\\')");
          const likeParams: unknown[] = [];
          for (const term of likeTerms) {
            const pat = `%${escapeLikePattern(term)}%`;
            likeParams.push(pat, pat);
          }
          const likeRows = this.memoryDb
            .prepare(
              `SELECT e.entry_id, e.kind, e.title, e.body, e.scope_kind, e.scope_id
               FROM mem_entries e
               WHERE e.status = 'active' AND e.ai_visible = 1
                 AND ${scopeWhereSql}
                 AND (${likeConds.join(" AND ")})
               ORDER BY CASE e.scope_kind WHEN 'bot' THEN 0 WHEN 'session' THEN 1 WHEN 'project' THEN 2 ELSE 3 END,
                        e.updated_at DESC, e.entry_id ASC
               LIMIT ?`,
            )
            .all(...scopeSqlParams, ...likeParams, maxMem);
          for (const r of likeRows) {
            if (!isAllowedInScope(String(r.scope_kind), String(r.scope_id))) continue;
            selectedMemories.push(toSelectedMemory(r));
            if (selectedMemories.length >= maxMem) break;
          }
        }
      }
    } else {
      // Never degrade to global recent-5 dump! Strictly scope to (botId | sessionUid | projectId/key)
      const rows = this.memoryDb
        .prepare(
          `SELECT e.entry_id, e.kind, e.title, e.body, e.scope_kind, e.scope_id
           FROM mem_entries e
           WHERE e.status = 'active' AND e.ai_visible = 1
             AND ${scopeWhereSql}
           ORDER BY CASE e.scope_kind WHEN 'bot' THEN 0 WHEN 'session' THEN 1 WHEN 'project' THEN 2 ELSE 3 END,
                    e.updated_at DESC, e.entry_id ASC
           LIMIT ?`,
        )
        .all(...scopeSqlParams, maxMem);
      selectedMemories = rows
        .filter((r) => isAllowedInScope(String(r.scope_kind), String(r.scope_id)))
        .slice(0, maxMem)
        .map(toSelectedMemory);
    }

    // Log mem_access ('inject') & increment access_count inside one atomic transaction
    const now = nowIso();
    const traceId = nextId("trace");
    if (selectedMemories.length > 0) {
      inImmediateTx(this.memoryDb, () => {
        const insAccess = this.memoryDb.prepare(
          `INSERT INTO mem_access (access_id, entry_id, actor_kind, actor_id, session_uid, action, ts, trace_id, context_json)
           VALUES (?, ?, 'bot', ?, ?, 'inject', ?, ?, ?)`,
        );
        const incCount = this.memoryDb.prepare(
          "UPDATE mem_entries SET access_count = access_count + 1, last_accessed_at = ? WHERE entry_id = ?",
        );
        const ctxJson = JSON.stringify({ projectId: params.projectId ?? null });
        for (const m of selectedMemories) {
          insAccess.run(nextId("access"), m.entryId, params.botId, params.sessionUid ?? null, now, traceId, ctxJson);
          incCount.run(now, m.entryId);
        }
      });
    }

    return buildKvCacheSafePrompt({
      botName: String(bot.name),
      whenText: ver ? String(ver.when_text ?? "") : "",
      expectedText: ver ? String(ver.expected_text ?? "") : "",
      avoidText: ver ? String(ver.avoid_text ?? "") : "",
      avoidFrozen: Number(bot.avoid_frozen ?? 0) === 1,
      functions: fns,
      projectName,
      projectGoalExcerpt,
      memories: selectedMemories,
      excludedPrivateCount,
    });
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

    // Category 1: Write-scope overlap warning on board
    const presRows = this.controlDb
      .prepare(
        `SELECT pr.*, s.session_id AS host_session_id, b.name AS bot_name
         FROM sf_session_presence pr
         JOIN sf_sessions s ON s.session_uid = pr.session_uid
         LEFT JOIN sf_bots b ON b.bot_id = pr.bot_id
         WHERE pr.status = 'active'`,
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
      .prepare("SELECT function_id, name, blocked_reason FROM sf_functions WHERE status = 'blocked' LIMIT 3")
      .all();
    for (const f of brokenFns) {
      const dk = `fn_blocked:${String(f.function_id)}`;
      const factor = decayFactorFor("function_circuit_break");
      if (factor > 0 && !isDeduped24h(dk)) {
        raw.push({
          pushId: nextId("push"),
          dedupKey: dk,
          category: "function_circuit_break",
          title: `职能「${String(f.name)}」已触发自动熔断`,
          body: String(f.blocked_reason ?? "连续失败达到阈值，已自动从 DSH Skills 下架"),
          score: 88 * factor,
          provenanceKind: "function",
          provenanceId: String(f.function_id),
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
          const factor = decayFactorFor(`mem:${h.id}`);
          if (factor > 0 && !isDeduped24h(dk)) {
            raw.push({
              pushId: nextId("push"),
              dedupKey: dk,
              category: "relevant_memory",
              title: `相关经验：${h.title}`,
              body: h.snippet,
              score: 70 * factor,
              provenanceKind: "memory",
              provenanceId: h.id,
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
