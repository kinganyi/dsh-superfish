/**
 * M3 Storage Delegate — Memory CRUD, Federated Bigram Search, 2-Hop Provenance,
 * Personal Knowledge Base (Vault) AI Batch Ingestion & Rollback, InjectAssembler, & PushEngine.
 */
import { bodyHash, contentHash, sha256Hex } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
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
  type InjectContextBundle,
  type MemoryEntryView,
  type PushCandidate,
  type VaultBrokenLinkView,
  type VaultDocDetailView,
  type VaultDocSummaryView,
  type VaultImportBatchView,
} from "../domain/vault-push.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import type { VersionedFileStore } from "./versioned-file-store.ts";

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

export interface WriteMemoryInput {
  readonly scopeKind: "project" | "role" | "bot" | "session";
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
   * Dynamically resolves any scope reference (`project`, `bot`, `role`, `session`)
   * into a human-readable Chinese display label directly from live database tables.
   * ZERO hardcoded ID mappings!
   */
  private resolveScopeDisplayName(scopeKind: string, scopeId: string): string {
    const cleanId = scopeId.trim();
    if (!cleanId || cleanId === "default" || cleanId === "general" || cleanId === "global") {
      return "全局通用";
    }
    if (scopeKind === "project") {
      const r = this.controlDb
        .prepare("SELECT name FROM sf_projects WHERE project_id = ? OR key = ? LIMIT 1")
        .get(cleanId, cleanId);
      if (r && String(r.name).trim()) return `项目 · ${String(r.name)}`;
      return "项目 · 未归档项目";
    }
    if (scopeKind === "bot") {
      const r = this.controlDb
        .prepare("SELECT name FROM sf_bots WHERE bot_id = ? OR name = ? LIMIT 1")
        .get(cleanId, cleanId);
      if (r && String(r.name).trim()) return `BOT · ${String(r.name)}`;
      return "BOT · 未命名成员";
    }
    if (scopeKind === "role") {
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
      const s = this.controlDb
        .prepare("SELECT title FROM sf_sessions WHERE session_uid = ? OR session_id = ? LIMIT 1")
        .get(cleanId, cleanId);
      if (s && s.title && String(s.title).trim()) return `会话 · ${String(s.title)}`;
      return "历史会话";
    }
    return cleanId;
  }

  private mapMemoryRow(r: Record<string, unknown>): MemoryEntryView {
    const scopeKind = String(r.scope_kind) as MemoryEntryView["scopeKind"];
    const scopeId = String(r.scope_id);
    return {
      entryId: String(r.entry_id),
      scopeKind,
      scopeId,
      scopeDisplayName: this.resolveScopeDisplayName(scopeKind, scopeId),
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

    // Tombstone protection: never silently re-write forgotten memory
    const tomb = this.memoryDb
      .prepare("SELECT entry_id, reason FROM mem_tombstones WHERE content_hash = ? AND scope_kind = ? AND scope_id = ? LIMIT 1")
      .get(hash, input.scopeKind, input.scopeId);
    if (tomb) {
      return {
        ok: false,
        code: "MEM_TOMBSTONED",
        message: `该记忆已被用户明确遗忘（${String(tomb.entry_id)}），拒绝原样写回`,
      };
    }

    // Content-hash dedup inside same scope
    const dup = this.memoryDb
      .prepare("SELECT entry_id FROM mem_entries WHERE content_hash = ? AND scope_kind = ? AND scope_id = ? AND status = 'active' LIMIT 1")
      .get(hash, input.scopeKind, input.scopeId);
    if (dup) {
      const existing = this.getMemoryDetail(String(dup.entry_id))!;
      return { ok: true, entry: existing, deduplicated: true };
    }

    const entryId = nextId("memory");
    const now = nowIso();
    const traceId = input.traceId ?? nextId("trace");
    const aiVisible = input.aiVisible === false ? 0 : 1;

    inImmediateTx(this.memoryDb, () => {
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

      this.memoryDb.prepare("INSERT INTO mem_utility (entry_id) VALUES (?)").run(entryId);
      this.indexMemoryEntry(entryId, input.title, input.body);
    });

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
    return rows.map((r) => this.mapMemoryRow(r));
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

    // 1. MemoryDB search (FTS5 + TS Set coverage filter — immune to MAX_EXPR_DEPTH)
    const memConds = ["mem_fts MATCH ?", "e.status = 'active'"];
    const memParams: unknown[] = [plan.matchExpr];
    if (aiOnly) memConds.push("e.ai_visible = 1");
    if (params.scopeKind) {
      memConds.push("e.scope_kind = ?");
      memParams.push(params.scopeKind);
    }
    if (params.scopeId) {
      memConds.push("e.scope_id = ?");
      memParams.push(params.scopeId);
    }
    memParams.push(limit * 4);

    const memRows = this.memoryDb
      .prepare(
        `SELECT e.entry_id, e.title, e.body, e.kind, e.scope_kind, e.scope_id, e.ai_visible,
                mem_fts.tokens AS indexed_tokens, mem_fts.rank AS rank
         FROM mem_fts
         JOIN mem_entries e ON e.entry_id = mem_fts.entry_id
         WHERE ${memConds.join(" AND ")}
         ORDER BY mem_fts.rank LIMIT ?`,
      )
      .all(...memParams);

    for (const r of memRows) {
      if (!passesCoverageFilter(String(r.indexed_tokens), plan.coverageTerms, plan.minMatches)) continue;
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
      const k = String(r.kind);
      memHits.push({
        source: "memory",
        authoritative: true,
        id: String(r.entry_id),
        title: String(r.title),
        snippet: makeSnippet(String(r.body)),
        scopeLabel: `${this.resolveScopeDisplayName(String(r.scope_kind), String(r.scope_id))} · ${kindZh[k] ?? k}`,
        aiVisible: Number(r.ai_visible ?? 1) === 1,
        score: Math.abs(Number(r.rank ?? 0)),
        provenanceKind: "memory",
      });
      if (memHits.length >= limit) break;
    }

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
      } catch {
        // Corpus FTS optional if empty/rebuilding; never fail primary memory+vault search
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
            const rId = String(ref.id ?? ref.doc_id ?? ref.entry_id ?? "");
            if (rId && ["vault_doc", "doc", "memory", "session", "event", "corpus_segment"].includes(rKind)) {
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
    }

    // Cross-cutting event ledger refs (links any node to up to 6 audit/history events)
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
      edges.push({
        rel: `event:${String(ev.type)}`,
        direction: "related",
        node: {
          kind: "event",
          id: String(ev.event_id),
          title: `账本事件 ${String(ev.type)} (#${String(ev.seq)})`,
          excerpt: makeSnippet(String(ev.payload), 160),
          timestamp: String(ev.ts),
        },
      });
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
      conds.push("(d.title LIKE ? OR d.rel_path LIKE ?)");
      const like = `%${filter.query.trim()}%`;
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
   */
  ingestVaultBatch(params: {
    readonly sourceKind: VaultImportBatchView["sourceKind"];
    readonly sourceLabel: string;
    readonly files: readonly VaultIngestFileInput[];
    readonly actorId: string;
  }): VaultImportBatchView {
    const rootFp = this.ensureDefaultVaultRoot();
    const batchId = nextId("vaultBatch");
    const now = nowIso();
    const writtenRelPaths: string[] = [];
    const createdDocIds: string[] = [];

    // Pre-write all Markdown files atomically to disk (`vault/<relPath>`)
    const prepared = params.files.map((item) => {
      const cleanRel = item.relPath.replace(/\\/g, "/").replace(/^\/+/, "");
      const storageRel = `vault/${cleanRel}`;
      const writeRes = this.files.write(storageRel, item.content);
      const parsed = parseVaultMarkdown(cleanRel, item.content);
      writtenRelPaths.push(storageRel);
      return {
        cleanRel,
        storageRel,
        content: item.content,
        aiVisible: item.aiVisible === false ? 0 : 1,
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
           (batch_id, root_fingerprint, source_kind, source_label, files_json, doc_ids_json, status, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'committed', ?, ?)`,
        )
        .run(
          batchId,
          rootFp,
          params.sourceKind,
          params.sourceLabel.trim(),
          JSON.stringify(writtenRelPaths),
          JSON.stringify(createdDocIds),
          params.actorId,
          now,
        );
    });

    return {
      batchId,
      rootFingerprint: rootFp,
      sourceKind: params.sourceKind,
      sourceLabel: params.sourceLabel.trim(),
      files: writtenRelPaths,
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

    const files = parseJsonSafe<string[]>(row.files_json, []);
    const docIds = parseJsonSafe<string[]>(row.doc_ids_json, []);
    const now = nowIso();

    inImmediateTx(this.memoryDb, () => {
      for (const docId of docIds) {
        this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(docId);
        this.memoryDb.prepare("DELETE FROM vault_version WHERE doc_id = ?").run(docId);
        this.memoryDb.prepare("DELETE FROM vault_doc WHERE doc_id = ?").run(docId);
      }
      this.memoryDb
        .prepare("UPDATE vault_import_batches SET status = 'rolled_back', rolled_back_at = ?, rollback_reason = ? WHERE batch_id = ?")
        .run(now, reason || "owner_rollback", batchId);
    });

    for (const rel of files) {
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
  }): InjectContextBundle | null {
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
    if (params.projectId) {
      const p = this.controlDb.prepare("SELECT name, key FROM sf_projects WHERE project_id = ?").get(params.projectId);
      if (p) {
        projectName = String(p.name);
        const g = this.controlDb
          .prepare("SELECT path FROM sf_docs WHERE project_id = ? AND status = 'active' AND path LIKE '%goal.v%.md' ORDER BY version DESC LIMIT 1")
          .get(params.projectId);
        if (g) projectGoalExcerpt = this.files.readText(String(g.path));
      }
    }

    const excludedPrivateCount = Number(
      this.memoryDb.prepare("SELECT count(*) AS n FROM mem_entries WHERE status = 'active' AND ai_visible = 0").get()?.n ?? 0,
    );

    const maxMem = Math.max(1, Math.min(12, params.maxMemories ?? 5));
    let selectedMemories: Array<{ readonly entryId: string; readonly kind: string; readonly title: string; readonly body: string }> = [];

    if (params.query && params.query.trim().length > 0) {
      const search = this.searchFederated({
        query: params.query,
        caller: "ai", // STRICTLY enforces ai_visible = 1!
        includeCorpus: false,
        limit: maxMem,
      });
      if (search.ok) {
        for (const h of search.data.hits) {
          if (h.source !== "memory") continue;
          const m = this.getMemoryDetail(h.id);
          if (m && m.aiVisible) {
            selectedMemories.push({ entryId: m.entryId, kind: m.kind, title: m.title, body: m.body });
          }
        }
      }
    } else {
      selectedMemories = this.listMemories({ aiVisibleOnly: true, limit: maxMem }).map((m) => ({
        entryId: m.entryId,
        kind: m.kind,
        title: m.title,
        body: m.body,
      }));
    }

    // Log mem_access ('inject') & increment access_count
    const now = nowIso();
    const traceId = nextId("trace");
    const insAccess = this.memoryDb.prepare(
      `INSERT INTO mem_access (access_id, entry_id, actor_kind, actor_id, session_uid, action, ts, trace_id, context_json)
       VALUES (?, ?, 'bot', ?, ?, 'inject', ?, ?, ?)`,
    );
    const incCount = this.memoryDb.prepare(
      "UPDATE mem_entries SET access_count = access_count + 1, last_accessed_at = ? WHERE entry_id = ?",
    );
    for (const m of selectedMemories) {
      insAccess.run(nextId("access"), m.entryId, params.botId, params.sessionUid ?? null, now, traceId, JSON.stringify({ projectId: params.projectId ?? null }));
      incCount.run(now, m.entryId);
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
    const insLog = this.memoryDb.prepare(
      `INSERT INTO mem_push_log (push_id, dedup_key, session_uid, category, entry_id, score, status, delivered_at)
       VALUES (?, ?, ?, ?, ?, ?, 'delivered', ?)`,
    );
    for (const item of sorted) {
      insLog.run(item.pushId, item.dedupKey, params.sessionUid ?? "", item.category, item.provenanceId ?? item.dedupKey, item.score, now);
    }
    return sorted;
  }
}
