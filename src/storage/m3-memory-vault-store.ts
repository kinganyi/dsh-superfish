/**
 * M3 Storage Delegate — Memory CRUD, Federated Bigram Search, 2-Hop Provenance,
 * Personal Knowledge Base (Vault) AI Batch Ingestion & Rollback, InjectAssembler, & PushEngine.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { StoragePort } from "../domain/storage-port.ts";
import {
  isValidMemoryLinkRel,
  normalizeBrainGraphDepth,
  type BrainGraphEdge,
  type BrainGraphNode,
  type BuildMemoryLinksBatchInput,
  type BuildMemoryLinksBatchResult,
  type DualBrainGraphParams,
  type DualBrainGraphView,
  type LinkMemoriesInput,
  type LinkMemoriesResult,
  type MemoryLinkRel,
  type MemoryLinkView,
  type VaultTagBackfillResult,
  type VaultTagStatView,
} from "../domain/cognitive-graph.ts";
import {
  formatCorpusPointer,
  matchesCorpusSourceRef,
  parseCorpusPointer,
  type CorpusPrivacyTier,
} from "../domain/corpus-v3.ts";
import { extractFrontmatterTags } from "../domain/frontmatter.ts";
import { bodyHash, contentHash, sha256Hex } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import {
  defaultDecayClassForMemoryKind,
  type InjectContextMode,
  type MemoryDecayClass,
  type MemoryScopeKind,
} from "../domain/memory-scope.ts";
import { detectScopeOverlaps } from "../domain/presence-scope.ts";
import {
  buildMatchPlan,
  ftsTerms,
  passesCoverageFilter,
  splitBodyIntoChunks,
  tokenize,
  tokensColumn,
  type FederatedSearchHit,
  type MatchPlan,
  type ProvenanceEdge,
  type ProvenanceGraph,
  type ProvenanceNodeKind,
  type ProvenanceRef,
} from "../domain/search-provenance.ts";
import {
  buildKvCacheSafePrompt,
  parseVaultMarkdown,
  resolveInjectMemoryScopeLabel,
  type ExtractedVaultTag,
  type InjectContextBundle,
  type MemoryEntryView,
  type PushCandidate,
  type VaultBrokenLinkView,
  type VaultDocCreateResult,
  type VaultDocDetailView,
  type VaultDocEditResult,
  type VaultDocSummaryView,
  type VaultEditMode,
  type VaultFailure,
  type VaultImportBatchView,
  type VaultTrashEntryView,
  type VaultTrashPurgeResult,
  type VaultTrashRestoreResult,
  type VaultTrashResult,
} from "../domain/vault-push.ts";
import {
  decodeVaultBytes,
  encodeVaultText,
  isValidUtf8String,
  joinFrontmatterPrefixWithBody,
  splitFrontmatterRaw,
  toLfText,
  validateVaultRelPath,
  vaultRelPathKey,
  type VaultDecodedText,
} from "../domain/vault-edit.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import {
  escapeLikePattern,
  loadAnalystSessionIds,
  makeSnippet,
  parseJsonSafe,
  strOrNull,
} from "./store-helpers.ts";
import {
  atomicWriteFile,
  OptimisticLockError,
  PathSecurityError,
  VersionedFileStore,
} from "./versioned-file-store.ts";

function toVaultRelativePath(storageRel: string): string {
  const norm = storageRel.replace(/\\/g, "/").replace(/^\/+/, "");
  return norm.startsWith("vault/") ? norm.slice("vault/".length) : norm;
}

type InjectScopeBucket = "bot" | "session" | "project";

/**
 * Splits the single inject memory budget across the scopes that are actually in play.
 *
 * BUG-R10 root cause: `ORDER BY CASE scope_kind WHEN 'bot' THEN 0 ... END LIMIT maxMem`
 * lets a BOT with >= maxMem own memories occupy every seat, so project/session memories are
 * never injected in `full` mode. Instead:
 *  1. every non-empty active bucket gets one guaranteed seat while the budget allows
 *     (tiny budgets prioritize project → session → bot);
 *  2. remaining seats are handed out round-robin in project → bot → session order, so the
 *     default five-seat budget yields project 2 / session 1 / bot 2 when all three have
 *     eligible memories (the quota suggested by the audit);
 *  3. a bucket with fewer candidates than its allowance spills unused seats to the others,
 *     and the total allocated never exceeds `maxMem`.
 */
function allocateInjectQuota(
  maxMem: number,
  activeScopes: readonly InjectScopeBucket[],
  availability: Readonly<Record<InjectScopeBucket, number>>,
): Record<InjectScopeBucket, number> {
  const quota: Record<InjectScopeBucket, number> = { bot: 0, session: 0, project: 0 };
  let remaining = Math.max(0, Math.floor(maxMem));
  if (remaining <= 0) return quota;

  for (const scope of ["project", "session", "bot"] as const) {
    if (remaining <= 0) break;
    if (!activeScopes.includes(scope)) continue;
    if (availability[scope] <= quota[scope]) continue;
    quota[scope] += 1;
    remaining -= 1;
  }

  const rotation: readonly InjectScopeBucket[] = ["project", "bot", "session"];
  while (remaining > 0) {
    let progressed = false;
    for (const scope of rotation) {
      if (remaining <= 0) break;
      if (!activeScopes.includes(scope)) continue;
      if (quota[scope] >= availability[scope]) continue;
      quota[scope] += 1;
      remaining -= 1;
      progressed = true;
    }
    if (!progressed) break;
  }
  return quota;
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
  readonly supersedesEntryId?: string | null;
  readonly decayClass?: MemoryDecayClass;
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
  private vaultFiles: VersionedFileStore;
  private vaultRootPath: string;

  constructor(deps: {
    readonly controlDb: SqlDatabase;
    readonly memoryDb: SqlDatabase;
    readonly corpusDb: SqlDatabase;
    readonly files: VersionedFileStore;
    readonly vaultFiles?: VersionedFileStore;
    readonly vaultRootPath?: string;
  }) {
    this.controlDb = deps.controlDb;
    this.memoryDb = deps.memoryDb;
    this.corpusDb = deps.corpusDb;
    this.files = deps.files;
    const defaultVaultRoot = deps.vaultRootPath ?? deps.vaultFiles?.rootDir ?? join(deps.files.rootDir, "vault");
    this.vaultRootPath = defaultVaultRoot;
    this.vaultFiles = deps.vaultFiles ?? new VersionedFileStore(defaultVaultRoot);
  }

  /**
   * Hot-rebinds the Personal Knowledge Base (Vault) file store to a relocated `vaultRoot`
   * without restarting the DSH host.
   */
  rebindVaultFiles(newVaultFileStore: VersionedFileStore, newVaultRootPath: string): void {
    const cleanRoot = newVaultRootPath.trim() || newVaultFileStore.rootDir;
    this.vaultFiles = newVaultFileStore;
    this.vaultRootPath = cleanRoot;
    try {
      this.memoryDb
        .prepare("UPDATE vault_root SET root_path = ?, updated_at = ? WHERE status = 'active'")
        .run(cleanRoot, nowIso());
    } catch {
      // Ignore on legacy memory DBs without `root_path` column
    }
  }

  getVaultRootPath(): string {
    return this.vaultRootPath;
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
      supersedesEntryId: strOrNull(r.supersedes_entry_id),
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

  private mapMemoryLinkRow(r: Record<string, unknown>): MemoryLinkView {
    return {
      linkId: String(r.link_id),
      fromEntryId: String(r.from_entry_id),
      toEntryId: String(r.to_entry_id),
      rel: String(r.rel) as MemoryLinkRel,
      weight: Number(r.weight ?? 1.0),
      createdBy: String(r.created_by ?? ""),
      createdAt: String(r.created_at),
    };
  }

  /**
   * Internal transactional edge writer for `mem_links`.
   * Caller must hold an active transaction on `this.memoryDb`.
   */
  private linkMemoriesInTx(
    fromEntryId: string,
    toEntryId: string,
    rel: MemoryLinkRel,
    weight: number,
    createdBy: string,
    now: string,
  ): { readonly created: boolean; readonly link: MemoryLinkView } {
    const safeWeight = Number.isFinite(weight) ? Math.max(0.01, Math.min(1.0, weight)) : 1.0;
    const linkId = nextId("link");
    const info = this.memoryDb
      .prepare(
        `INSERT OR IGNORE INTO mem_links (link_id, from_entry_id, to_entry_id, rel, weight, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(linkId, fromEntryId, toEntryId, rel, safeWeight, createdBy, now);
    const created = Number(info.changes ?? 0) > 0;
    const row = this.memoryDb
      .prepare("SELECT * FROM mem_links WHERE from_entry_id = ? AND to_entry_id = ? AND rel = ? LIMIT 1")
      .get(fromEntryId, toEntryId, rel)!;
    return { created, link: this.mapMemoryLinkRow(row) };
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
    const decayClass: MemoryDecayClass = input.decayClass ?? defaultDecayClassForMemoryKind(input.kind);
    const cleanSupersedesId =
      typeof input.supersedesEntryId === "string" && input.supersedesEntryId.trim().length > 0
        ? input.supersedesEntryId.trim()
        : null;

    const txOutcome = inImmediateTx(
      this.memoryDb,
      ():
        | { readonly status: "tombstoned"; readonly tombEntryId: string }
        | { readonly status: "supersede_not_found"; readonly targetId: string }
        | { readonly status: "supersede_scope_mismatch"; readonly targetId: string; readonly expectedScope: string }
        | { readonly status: "dedup"; readonly existingEntryId: string }
        | { readonly status: "inserted"; readonly entryId: string; readonly supersededId: string | null } => {
        // Tombstone protection: never silently re-write forgotten memory
        const tomb = this.memoryDb
          .prepare("SELECT entry_id, reason FROM mem_tombstones WHERE content_hash = ? AND scope_kind = ? AND scope_id = ? LIMIT 1")
          .get(hash, input.scopeKind, input.scopeId);
        if (tomb) {
          return { status: "tombstoned", tombEntryId: String(tomb.entry_id) };
        }

        // Validate supersedes target (must exist AND belong to the exact same scopeKind + scopeId)
        let inheritedTagsJson: string | null = null;
        if (cleanSupersedesId) {
          const oldEntry = this.memoryDb
            .prepare("SELECT entry_id, scope_kind, scope_id, status, tags_json FROM mem_entries WHERE entry_id = ? LIMIT 1")
            .get(cleanSupersedesId);
          if (!oldEntry) {
            return { status: "supersede_not_found", targetId: cleanSupersedesId };
          }
          const oldScopeKind = String(oldEntry.scope_kind);
          const oldScopeId = String(oldEntry.scope_id);
          if (oldScopeKind !== input.scopeKind || oldScopeId !== input.scopeId) {
            return {
              status: "supersede_scope_mismatch",
              targetId: cleanSupersedesId,
              expectedScope: `${oldScopeKind}:${oldScopeId}`,
            };
          }
          // Phase v2.7 (W3.2): tag inheritance — when superseding without explicit tags, carry
          // over the predecessor's tags so that refinement never silently drops graph coloring.
          const explicitTags = input.tags ?? [];
          if (explicitTags.length === 0) {
            const oldTagsJson = typeof oldEntry.tags_json === "string" ? oldEntry.tags_json.trim() : "";
            if (oldTagsJson.length > 2) inheritedTagsJson = oldTagsJson;
          }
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
                trust, visibility, ai_visible, status, supersedes_entry_id, content_hash, confidence, decay_class,
                created_by_kind, created_by_id, created_at, updated_at, origin, trace_id)
               VALUES (?, ?, ?, ?, ?, ?, 'md', ?, ?, 'trusted', 'scope', ?, 'active', ?, ?, 0.7, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              entryId,
              input.scopeKind,
              input.scopeId,
              input.kind,
              input.title.trim(),
              input.body,
              inheritedTagsJson ?? JSON.stringify(input.tags ?? []),
              JSON.stringify(input.sourceRefs ?? []),
              aiVisible,
              cleanSupersedesId,
              hash,
              decayClass,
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

        if (cleanSupersedesId) {
          this.memoryDb
            .prepare("UPDATE mem_entries SET status = 'superseded', updated_at = ? WHERE entry_id = ? AND status = 'active'")
            .run(now, cleanSupersedesId);
          this.linkMemoriesInTx(entryId, cleanSupersedesId, "supersedes", 1.0, input.createdById, now);
        }

        // Phase v2.7 (W3.1): single-write `same_scope` edges. Without this, the AI right-brain graph
        // only gains edges when a human clicks "构建记忆关联边", so incremental writes stay isolated.
        // Bounded to <=8 most-recent peers with weight 0.25 (matches `buildMemoryLinksBatch` caliber).
        const sameScopePeers = this.memoryDb
          .prepare(
            `SELECT entry_id
             FROM mem_entries
             WHERE status = 'active' AND entry_id <> ?
               AND scope_kind = ? AND scope_id = ? AND kind = ?
             ORDER BY updated_at DESC, entry_id ASC
             LIMIT 8`,
          )
          .all(entryId, input.scopeKind, input.scopeId, input.kind);
        for (const peer of sameScopePeers) {
          this.linkMemoriesInTx(
            entryId,
            String(peer.entry_id),
            "same_scope",
            0.25,
            "batch:inline_same_scope",
            now,
          );
        }

        this.memoryDb.prepare("INSERT INTO mem_utility (entry_id) VALUES (?)").run(entryId);
        this.indexMemoryEntry(entryId, input.title, input.body);
        return { status: "inserted", entryId, supersededId: cleanSupersedesId };
      },
    );

    if (txOutcome.status === "tombstoned") {
      return {
        ok: false,
        code: "MEM_TOMBSTONED",
        message: `该记忆已被用户明确遗忘（${txOutcome.tombEntryId}），拒绝原样写回`,
      };
    }
    if (txOutcome.status === "supersede_not_found") {
      return {
        ok: false,
        code: "SUPERSEDE_TARGET_NOT_FOUND",
        message: `待取代的旧记忆不存在：${txOutcome.targetId}`,
      };
    }
    if (txOutcome.status === "supersede_scope_mismatch") {
      return {
        ok: false,
        code: "SUPERSEDE_SCOPE_MISMATCH",
        message: `禁止跨归属域取代记忆：目标 ${txOutcome.targetId} 属于 ${txOutcome.expectedScope}，与当前写入域 ${input.scopeKind}:${input.scopeId} 不一致`,
      };
    }
    if (txOutcome.status === "dedup") {
      const existing = this.getMemoryDetail(txOutcome.existingEntryId)!;
      return { ok: true, entry: existing, deduplicated: true };
    }

    // Mirror lightweight ref in control.sqlite & sync superseded ref status
    inImmediateTx(this.controlDb, () => {
      this.controlDb
        .prepare(
          `INSERT OR REPLACE INTO sf_memory_refs (memory_id, scope_kind, scope_id, kind, content_hash, status, created_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?)`,
        )
        .run(entryId, input.scopeKind, input.scopeId, input.kind, hash, now);
      if (txOutcome.supersededId) {
        this.controlDb
          .prepare("UPDATE sf_memory_refs SET status = 'superseded' WHERE memory_id = ?")
          .run(txOutcome.supersededId);
      }
    });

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

  /**
   * v2.9 memory read utility: count one real use inside the same transaction as the
   * `mem_access` row (`inject` / `search_hit`). Missing mem_utility rows are created; existing
   * successes/failures/failure_streak are preserved (only `uses` and `last_used_at` move).
   */
  private bumpMemoryUtilityInTx(entryId: string, now: string): void {
    this.memoryDb
      .prepare(
        `INSERT INTO mem_utility (entry_id, uses, successes, failures, failure_streak, last_used_at)
         VALUES (?, 1, 0, 0, 0, ?)
         ON CONFLICT(entry_id) DO UPDATE SET
           uses = uses + 1,
           last_used_at = excluded.last_used_at`,
      )
      .run(entryId, now);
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

  /**
   * v2.7 C2 (#5) — permanent forgetting of a project/shared-scope memory.
   *
   * This is the storage half of the human-gated `memory.forget` path; the engine layer MUST have
   * already passed both `evaluatePolicy("memory.forget")` and the verified human-owner check before
   * calling in. Everything that could resurrect or leak the content is removed in ONE transaction:
   *   - `mem_entries.status = 'forgotten'` (the CHECK enum in `memory/0001` explicitly allows it)
   *   - `mem_fts` / `mem_chunk_fts` rows deleted, so full-text search can never re-surface it
   *   - graph edges dropped (a stale edge would leak the title through the knowledge graph)
   *   - an immutable `mem_tombstones` row written, so the same content cannot be silently re-written
   * The control-DB mirror row is then marked `deleted` best-effort (separate database, no cross-DB
   * transaction exists in `node:sqlite`).
   */
  forgetMemory(params: {
    readonly entryId: string;
    readonly reason: string;
    readonly actorId: string;
  }):
    | {
        readonly ok: true;
        readonly entry: MemoryEntryView;
        readonly tombstoneEntryId: string;
        readonly forgottenAt: string;
        readonly ftsRowsDeleted: number;
        readonly linksRemoved: number;
        readonly contentHash: string;
      }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const entryId = typeof params.entryId === "string" ? params.entryId.trim() : "";
    if (!entryId) {
      return { ok: false, code: "INVALID_MEMORY_ID", message: "记忆 entryId 不能为空" };
    }
    const reason = typeof params.reason === "string" ? params.reason.trim() : "";
    if (!reason) {
      return { ok: false, code: "INVALID_FORGET_REASON", message: "永久遗忘必须写明原因（写入不可变审计）" };
    }
    const row = this.memoryDb.prepare("SELECT * FROM mem_entries WHERE entry_id = ?").get(entryId);
    if (!row) {
      return { ok: false, code: "MEMORY_NOT_FOUND", message: `未找到记忆：${entryId}` };
    }
    const currentStatus = String(row.status);
    if (currentStatus === "forgotten") {
      return { ok: false, code: "MEMORY_ALREADY_FORGOTTEN", message: `记忆 ${entryId} 已被永久遗忘，无需重复操作` };
    }
    if (currentStatus !== "active") {
      return {
        ok: false,
        code: "MEMORY_NOT_ACTIVE",
        message: `只有 active 记忆可以永久遗忘（当前 status=${currentStatus}）`,
      };
    }

    const now = nowIso();
    const forgotten = inImmediateTx(this.memoryDb, () => {
      this.memoryDb
        .prepare("UPDATE mem_entries SET status = 'forgotten', ai_visible = 0, updated_at = ? WHERE entry_id = ? AND status = 'active'")
        .run(now, entryId);
      const ftsMain = this.memoryDb.prepare("DELETE FROM mem_fts WHERE entry_id = ?").run(entryId);
      const ftsChunk = this.memoryDb.prepare("DELETE FROM mem_chunk_fts WHERE entry_id = ?").run(entryId);
      const links = this.memoryDb
        .prepare("DELETE FROM mem_links WHERE from_entry_id = ? OR to_entry_id = ?")
        .run(entryId, entryId);
      // Immutable tombstone: also blocks a byte-identical re-write from resurrecting the content.
      this.memoryDb
        .prepare(
          `INSERT INTO mem_tombstones
           (entry_id, content_hash, scope_kind, scope_id, forgotten_at, reason, approved_by)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(entry_id) DO UPDATE SET
             content_hash = excluded.content_hash,
             scope_kind = excluded.scope_kind,
             scope_id = excluded.scope_id,
             forgotten_at = excluded.forgotten_at,
             reason = excluded.reason,
             approved_by = excluded.approved_by`,
        )
        .run(
          entryId,
          String(row.content_hash),
          String(row.scope_kind),
          String(row.scope_id),
          now,
          reason,
          params.actorId,
        );
      return {
        ftsRowsDeleted: Number(ftsMain.changes ?? 0) + Number(ftsChunk.changes ?? 0),
        linksRemoved: Number(links.changes ?? 0),
      };
    });

    try {
      this.controlDb
        .prepare("UPDATE sf_memory_refs SET status = 'deleted' WHERE memory_id = ?")
        .run(entryId);
    } catch {
      // Mirror only; never fail a completed forgetting when the control mirror is unavailable.
    }

    return {
      ok: true,
      entry: this.getMemoryDetail(entryId)!,
      tombstoneEntryId: entryId,
      forgottenAt: now,
      ftsRowsDeleted: forgotten.ftsRowsDeleted,
      linksRemoved: forgotten.linksRemoved,
      contentHash: String(row.content_hash),
    };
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

  /**
   * Shared `mem_fts` + `mem_chunk_fts` union query with TS `Set` coverage filtering
   * and best-score-per-entry deduplication. Used by both `searchFederated` and `assembleInjectContext`.
   */
  private queryMemoryFtsUnion(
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
         WHERE mem_fts MATCH ? AND ${whereSql}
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
           WHERE mem_chunk_fts MATCH ? AND ${whereSql}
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
    const memFilterConds = ["e.status = 'active'"];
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
    const memFilterSql = memFilterConds.join(" AND ");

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
            title: String(r.session_title || `历史会话 ${hostSid.slice(0, 8)}`),
            snippet: makeSnippet(String(r.text ?? "")),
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

  // ── Unified 2-Hop Provenance Graph Resolver ───────────────────────────────

  private resolveSourceRefNode(sr: unknown): ProvenanceRef | null {
    if (typeof sr === "string") {
      const parsedPtr = parseCorpusPointer(sr);
      if (parsedPtr) {
        const row = parsedPtr.part !== null
          ? this.corpusDb
              .prepare("SELECT id FROM corpus_segment WHERE host = ? AND session_id = ? AND loc = ? AND part = ? LIMIT 1")
              .get(parsedPtr.host, parsedPtr.sessionId, parsedPtr.loc, parsedPtr.part)
          : this.corpusDb
              .prepare("SELECT id FROM corpus_segment WHERE host = ? AND session_id = ? AND loc = ? ORDER BY part ASC LIMIT 1")
              .get(parsedPtr.host, parsedPtr.sessionId, parsedPtr.loc);
        if (row) return this.loadProvenanceNode("corpus_segment", String(row.id));
      }
      const segPrefix = /^corpus_segment:(\d+)$/.exec(sr.trim());
      if (segPrefix) {
        return this.loadProvenanceNode("corpus_segment", segPrefix[1]!);
      }
      return null;
    }
    if (!sr || typeof sr !== "object") return null;
    const ref = sr as Record<string, unknown>;
    const rKind = String(ref.kind ?? "") as ProvenanceNodeKind;
    const rawId = ref.id ?? ref.segmentId ?? ref.segment_id ?? ref.docId ?? ref.doc_id ?? ref.entry_id ?? ref.proposal_id;
    const rId = rawId !== undefined && rawId !== null ? String(rawId).trim() : "";
    if (rId && ["vault_doc", "doc", "memory", "session", "event", "corpus_segment", "admission", "function"].includes(rKind)) {
      const node = this.loadProvenanceNode(rKind, rId);
      if (node) return node;
    }
    const ptr = typeof ref.pointer === "string" ? ref.pointer : typeof ref.ref === "string" ? ref.ref : "";
    if (ptr) {
      return this.resolveSourceRefNode(ptr);
    }
    return null;
  }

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
        .prepare(
          `SELECT c.id, c.host, c.session_id, c.loc, c.part, c.role, c.occurred_at, c.text, c.record_kind, c.shadowed,
                  s.title AS session_title, s.session_uid, s.project_id, s.bot_id, s.privacy_tier
           FROM corpus_segment c
           LEFT JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
           WHERE c.id = ?`,
        )
        .get(Number(id));
      if (!r) return null;
      const segId = Number(r.id);
      const host = String(r.host);
      const sessionId = String(r.session_id);
      const loc = String(r.loc ?? "");
      const part = Number(r.part ?? 0);
      const fullText = String(r.text ?? "");
      const summary = makeSnippet(fullText, 220);
      const pointer = formatCorpusPointer(host, sessionId, loc, part, "corpus");
      const contextBefore = this.corpusDb
        .prepare(
          `SELECT id, role, loc, occurred_at, text
           FROM corpus_segment
           WHERE host = ? AND session_id = ? AND shadowed = 0 AND record_kind = 'dialogue' AND id < ?
           ORDER BY id DESC LIMIT 2`,
        )
        .all(host, sessionId, segId)
        .reverse()
        .map((n) => ({
          id: Number(n.id),
          role: String(n.role),
          loc: String(n.loc),
          occurredAt: String(n.occurred_at),
          text: String(n.text ?? ""),
        }));
      const contextAfter = this.corpusDb
        .prepare(
          `SELECT id, role, loc, occurred_at, text
           FROM corpus_segment
           WHERE host = ? AND session_id = ? AND shadowed = 0 AND record_kind = 'dialogue' AND id > ?
           ORDER BY id ASC LIMIT 2`,
        )
        .all(host, sessionId, segId)
        .map((n) => ({
          id: Number(n.id),
          role: String(n.role),
          loc: String(n.loc),
          occurredAt: String(n.occurred_at),
          text: String(n.text ?? ""),
        }));
      return {
        kind: "corpus_segment",
        id: String(segId),
        title: r.session_title
          ? `${String(r.session_title)} · 语料 #${String(segId)} (${String(r.role)})`
          : `历史语料 #${String(segId)} (${String(r.role)})`,
        excerpt: summary,
        timestamp: String(r.occurred_at),
        meta: {
          host,
          sessionId,
          sessionUid: strOrNull(r.session_uid),
          title: strOrNull(r.session_title),
          loc,
          part,
          occurredAt: String(r.occurred_at),
          role: String(r.role),
          pointer,
          fullText,
          summary,
          contextBefore,
          contextAfter,
          projectId: strOrNull(r.project_id),
          botId: strOrNull(r.bot_id),
          privacyTier: String(r.privacy_tier ?? "owner_private"),
          authoritative: false,
        },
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
      if (r) {
        return {
          kind: "session",
          id: String(r.session_uid),
          title: String(r.title || r.session_id),
          excerpt: `状态: ${String(r.status)} · cwd: ${String(r.cwd ?? "—")}`,
          timestamp: strOrNull(r.last_seen_at) ?? String(r.opened_at),
          meta: {
            host: String(r.host),
            hostSessionId: String(r.session_id),
            botId: String(r.bot_id),
            projectId: strOrNull(r.project_id),
          },
        };
      }
      const cs = this.corpusDb
        .prepare(
          `SELECT host, session_id, sid8, title, cwd, project_id, bot_id, session_uid, started_at, last_event_at
           FROM corpus_session
           WHERE session_uid = ? OR session_id = ? OR (host || ':' || session_id) = ?
           LIMIT 1`,
        )
        .get(id, id, id);
      if (!cs) return null;
      return {
        kind: "session",
        id: strOrNull(cs.session_uid) ?? `${String(cs.host)}:${String(cs.session_id)}`,
        title: String(cs.title || cs.session_id),
        excerpt: `历史语料会话 · ${String(cs.host)} · cwd: ${String(cs.cwd ?? "—")}`,
        timestamp: strOrNull(cs.last_event_at) ?? strOrNull(cs.started_at),
        meta: {
          host: String(cs.host),
          hostSessionId: String(cs.session_id),
          botId: strOrNull(cs.bot_id),
          projectId: strOrNull(cs.project_id),
          fromCorpus: true,
        },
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
          sourceRefs: parseJsonSafe<unknown[]>(r.source_refs_json, []),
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
          const target = this.resolveSourceRefNode(sr);
          if (target) edges.push({ rel: "source_ref", direction: "upstream", node: target });
        }
      }
    } else if (node.kind === "corpus_segment") {
      const segId = Number(node.id);
      const meta = (node.meta ?? {}) as Record<string, unknown>;
      const host = typeof meta.host === "string" ? meta.host : "";
      const sessionId = typeof meta.sessionId === "string" ? meta.sessionId : "";
      const loc = typeof meta.loc === "string" ? meta.loc : "";
      const sessionUid = typeof meta.sessionUid === "string" ? meta.sessionUid : "";

      // 1. Upstream session (`sf_sessions` first, fallback to `corpus_session`)
      let sessNode: ProvenanceRef | null = null;
      if (sessionUid) {
        sessNode = this.loadProvenanceNode("session", sessionUid);
      }
      if (!sessNode && sessionId) {
        sessNode = this.loadProvenanceNode("session", sessionId);
      }
      if (!sessNode && host && sessionId) {
        sessNode = this.loadProvenanceNode("session", `${host}:${sessionId}`);
      }
      if (sessNode) {
        edges.push({ rel: "belongs_to_session", direction: "upstream", node: sessNode });
      }

      // 2. Archive-beside triage verdict & distillation state (`sf_corpus_triage`)
      if (Number.isFinite(segId)) {
        const triage = this.controlDb
          .prepare(
            `SELECT segment_id, batch_id, verdict, reason, bot_id, triaged_at, distilled_at, distilled_batch_id
             FROM sf_corpus_triage WHERE segment_id = ?`,
          )
          .get(segId);
        if (triage) {
          edges.push({
            rel: `corpus_triage:${String(triage.verdict)}`,
            direction: "downstream",
            node: {
              kind: "event",
              id: `triage:${String(triage.batch_id)}:${String(segId)}`,
              title: `语料粗筛：${String(triage.verdict)}（来源：历史语料片段）`,
              excerpt: String(triage.reason || `粗筛结论 ${String(triage.verdict)}`),
              timestamp: String(triage.triaged_at),
              meta: {
                segmentId: segId,
                batchId: String(triage.batch_id),
                verdict: String(triage.verdict),
                reason: String(triage.reason ?? ""),
                botId: strOrNull(triage.bot_id),
                distilledAt: strOrNull(triage.distilled_at),
                distilledBatchId: strOrNull(triage.distilled_batch_id),
              },
            },
          });
        }

        // 3. Downstream derived `mem_admissions` referencing this segment or its `corpus:` pointer
        const segPattern = `%${escapeLikePattern(String(segId))}%`;
        const ptrPattern = host && sessionId && loc
          ? `%${escapeLikePattern(`${host}:${sessionId}#${loc}`)}%`
          : segPattern;
        const admRows = this.memoryDb
          .prepare(
            `SELECT proposal_id, source_refs_json FROM mem_admissions
             WHERE source_refs_json LIKE ? ESCAPE '\\' OR source_refs_json LIKE ? ESCAPE '\\'
             ORDER BY proposed_at DESC LIMIT 24`,
          )
          .all(segPattern, ptrPattern);
        let admAdded = 0;
        for (const adm of admRows) {
          const refs = parseJsonSafe<unknown[]>(adm.source_refs_json, []);
          if (!refs.some((sr) => matchesCorpusSourceRef(sr, segId, host, sessionId, loc))) continue;
          const admNode = this.loadProvenanceNode("admission", String(adm.proposal_id));
          if (admNode) {
            edges.push({ rel: "derived_admission", direction: "downstream", node: admNode });
            admAdded += 1;
            if (admAdded >= 10) break;
          }
        }

        // 4. Downstream derived `mem_entries` referencing this segment or its `corpus:` pointer
        const memRows = this.memoryDb
          .prepare(
            `SELECT entry_id, source_refs_json FROM mem_entries
             WHERE status = 'active'
               AND (source_refs_json LIKE ? ESCAPE '\\' OR source_refs_json LIKE ? ESCAPE '\\')
             ORDER BY updated_at DESC LIMIT 24`,
          )
          .all(segPattern, ptrPattern);
        let memAdded = 0;
        for (const mem of memRows) {
          const refs = parseJsonSafe<unknown[]>(mem.source_refs_json, []);
          if (!refs.some((sr) => matchesCorpusSourceRef(sr, segId, host, sessionId, loc))) continue;
          const memNode = this.loadProvenanceNode("memory", String(mem.entry_id));
          if (memNode) {
            edges.push({ rel: "derived_memory", direction: "downstream", node: memNode });
            memAdded += 1;
            if (memAdded >= 10) break;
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
        // Expand persisted `mem_admissions.source_refs_json` -> original `corpus_segment` / `vault_doc` provenance!
        const admRefs = parseJsonSafe<unknown[]>(adm.source_refs_json, []);
        for (const sr of admRefs.slice(0, 12)) {
          const target = this.resolveSourceRefNode(sr);
          if (target) edges.push({ rel: "source_ref", direction: "upstream", node: target });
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
    const existing = this.memoryDb.prepare("SELECT root_fingerprint, root_path FROM vault_root ORDER BY created_at ASC LIMIT 1").get();
    if (existing) {
      const fp = String(existing.root_fingerprint);
      const curPath = typeof existing.root_path === "string" ? existing.root_path.trim() : "";
      if (!curPath && this.vaultRootPath) {
        try {
          this.memoryDb
            .prepare("UPDATE vault_root SET root_path = ?, updated_at = ? WHERE root_fingerprint = ?")
            .run(this.vaultRootPath, nowIso(), fp);
        } catch {
          // ignore if legacy schema
        }
      }
      return fp;
    }
    const fp = sha256Hex("superfish-personal-vault").slice(0, 16);
    const now = nowIso();
    try {
      this.memoryDb
        .prepare(
          `INSERT INTO vault_root (root_fingerprint, display_name, kind, materialize_policy, status, root_path, created_at, updated_at)
           VALUES (?, '个人知识库', 'folder', 'mirror_on_write', 'active', ?, ?, ?)`,
        )
        .run(fp, this.vaultRootPath, now, now);
    } catch {
      this.memoryDb
        .prepare(
          `INSERT INTO vault_root (root_fingerprint, display_name, kind, materialize_policy, status, created_at, updated_at)
           VALUES (?, '个人知识库', 'folder', 'mirror_on_write', 'active', ?, ?)`,
        )
        .run(fp, now, now);
    }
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

    const tagsByDocId = new Map<string, string[]>();
    try {
      const tagRows = this.memoryDb
        .prepare("SELECT doc_id, tag FROM vault_tag ORDER BY CASE source WHEN 'frontmatter' THEN 0 ELSE 1 END, tag ASC")
        .all();
      for (const tr of tagRows) {
        const did = String(tr.doc_id);
        const arr = tagsByDocId.get(did) ?? [];
        arr.push(String(tr.tag));
        tagsByDocId.set(did, arr);
      }
    } catch {
      // Ignore if running against a pre-v5 memory DB without `vault_tag`
    }

    return rows.map((r) => {
      const docId = String(r.doc_id);
      const meta = metaMap.get(docId);
      const tags = tagsByDocId.get(docId);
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
        ...(tags && tags.length > 0 ? { tags } : {}),
        updatedAt: String(r.updated_at),
      };
    });
  }

  /** Rebuilds all current-version wikilinks of one vault root against the live stem map. */
  private rebuildVaultLinksInTx(rootFingerprint: string): void {
    this.memoryDb
      .prepare("DELETE FROM vault_link WHERE doc_id IN (SELECT doc_id FROM vault_doc WHERE root_fingerprint = ?)")
      .run(rootFingerprint);
    const docs = this.memoryDb
      .prepare(
        `SELECT d.doc_id, d.rel_path, d.current_version, v.version_id, v.body
         FROM vault_doc d
         JOIN vault_version v ON v.doc_id = d.doc_id AND v.version = d.current_version
         WHERE d.root_fingerprint = ? AND d.presence <> 'missing'
         ORDER BY d.rel_path ASC`,
      )
      .all(rootFingerprint);
    const stemToDocIds = new Map<string, string[]>();
    for (const d of docs) {
      const rel = String(d.rel_path);
      const stem = rel.split("/").pop()!.replace(/\.md$/i, "").toLowerCase();
      const arr = stemToDocIds.get(stem) ?? [];
      const id = String(d.doc_id);
      if (!arr.includes(id)) arr.push(id);
      stemToDocIds.set(stem, arr);
    }
    const ins = this.memoryDb.prepare(
      `INSERT OR IGNORE INTO vault_link
       (link_id, version_id, doc_id, line_no, target_raw, target_norm, resolution, resolved_doc_id, candidates_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const d of docs) {
      const relPath = String(d.rel_path);
      const parsed = parseVaultMarkdown(relPath, String(d.body ?? ""));
      for (const wl of parsed.wikilinks) {
        const hits = stemToDocIds.get(wl.targetNorm) ?? [];
        if (hits.length === 1) {
          ins.run(nextId("link"), String(d.version_id), String(d.doc_id), wl.lineNo, wl.targetRaw, wl.targetNorm, "resolved", hits[0]!, "[]");
        } else if (hits.length >= 2) {
          ins.run(nextId("link"), String(d.version_id), String(d.doc_id), wl.lineNo, wl.targetRaw, wl.targetNorm, "ambiguous", null, JSON.stringify(hits));
        } else {
          ins.run(nextId("link"), String(d.version_id), String(d.doc_id), wl.lineNo, wl.targetRaw, wl.targetNorm, "missing", null, "[]");
        }
      }
    }
  }

  private writeVaultFtsInTx(docId: string, version: number, title: string, content: string): void {
    this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(docId);
    this.memoryDb
      .prepare("INSERT INTO vault_fts (doc_id, version, tokens_title, tokens_body) VALUES (?, ?, ?, ?)")
      .run(docId, version, ftsTerms(tokenize(title)).join(" "), ftsTerms(tokenize(content)).join(" "));
  }

  /** Tags from current Markdown plus stored frontmatter_json (covers ETL docs whose body omits YAML). */
  private extractVaultTagsForVersion(
    relPath: string,
    content: string,
    frontmatterJson?: string | null,
  ): ExtractedVaultTag[] {
    const parsed = parseVaultMarkdown(relPath, content);
    const merged: ExtractedVaultTag[] = [...parsed.extractedTags];
    const seen = new Set<string>(merged.map((t) => t.tag.toLowerCase()));
    const storedFm = frontmatterJson
      ? parseJsonSafe<Record<string, unknown>>(frontmatterJson, {})
      : parsed.frontmatter;
    for (const fmTag of extractFrontmatterTags(storedFm)) {
      const clean = fmTag.trim().replace(/^#+/, "").replace(/\/+$/, "").trim();
      if (!clean || clean.length > 64) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ tag: clean, source: "frontmatter" });
    }
    return merged;
  }

  private invalidateVaultDocMeta(docId: string): void {
    try {
      this.controlDb.prepare("DELETE FROM sf_vault_doc_meta WHERE doc_id = ?").run(docId);
    } catch {
      // Ignore on legacy control schemas without `sf_vault_doc_meta`
    }
  }

  /**
   * Records an external (out-of-app) disk modification as a new `vault_version` authored by
   * `external`. The disk bytes are the source of truth and are never overwritten here.
   */
  private syncVaultDocFromDiskBuffer(
    docId: string,
    buf: Buffer,
    decoded: VaultDecodedText,
    rawSha256: string,
  ): boolean {
    const now = nowIso();
    let changed = false;
    inImmediateTx(this.memoryDb, () => {
      const fresh = this.memoryDb
        .prepare(
          `SELECT doc_id, root_fingerprint, rel_path, current_version, presence, observed_sha256
           FROM vault_doc WHERE doc_id = ?`,
        )
        .get(docId);
      if (!fresh) return;
      if (rawSha256 === (fresh.observed_sha256 ?? null) && String(fresh.presence) === "present") return;
      const relPath = String(fresh.rel_path);
      const rootFp = String(fresh.root_fingerprint);
      const parsed = parseVaultMarkdown(relPath, decoded.text);
      const nextVersion = Number(fresh.current_version ?? 0) + 1;
      const versionId = nextId("vaultVersion");
      this.memoryDb
        .prepare(
          `UPDATE vault_doc
           SET title = ?, current_version = ?, presence = 'present', missing_since = NULL,
               observed_sha256 = ?, observed_size = ?, updated_at = ?, last_checked_at = ?
           WHERE doc_id = ?`,
        )
        .run(parsed.title, nextVersion, rawSha256, buf.length, now, now, docId);
      this.memoryDb
        .prepare(
          `INSERT INTO vault_version
           (version_id, doc_id, version, body, source_sha256, body_sha256, size_bytes, frontmatter_json, captured_at, captured_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'external')`,
        )
        .run(
          versionId,
          docId,
          nextVersion,
          decoded.text,
          rawSha256,
          bodyHash(decoded.text),
          buf.length,
          JSON.stringify(parsed.frontmatter),
          now,
        );
      this.writeVaultFtsInTx(docId, nextVersion, parsed.title, decoded.text);
      this.replaceVaultDocTagsInTx(docId, this.extractVaultTagsForVersion(relPath, decoded.text, JSON.stringify(parsed.frontmatter)), now);
      this.invalidateVaultDocMeta(docId);
      this.rebuildVaultLinksInTx(rootFp);
      changed = true;
    });
    return changed;
  }

  getVaultDocDetail(docId: string): VaultDocDetailView | null {
    const docSelect = `SELECT doc_id, root_fingerprint, rel_path, title, current_version,
                presence, ai_visible, updated_at, observed_sha256
         FROM vault_doc WHERE doc_id = ?`;
    let r = this.memoryDb.prepare(docSelect).get(docId);
    if (!r) return null;

    // v3.1: the real Markdown file is the source of truth. On read, an out-of-band disk change is
    // recorded as a new `external` version (never overwritten); undecodable/missing disks are only
    // reported via `diskChanged`.
    let diskBuf: Buffer | null = null;
    try {
      diskBuf = this.vaultFiles.readBuffer(String(r.rel_path));
    } catch {
      diskBuf = null;
    }
    let decoded: ReturnType<typeof decodeVaultBytes> | null = null;
    let diskHash: string | null = null;
    if (diskBuf !== null) {
      diskHash = sha256Hex(diskBuf);
      decoded = decodeVaultBytes(diskBuf);
      if (decoded.ok) {
        const same = diskHash === (r.observed_sha256 ?? null) && String(r.presence) === "present";
        if (!same) {
          try {
            this.syncVaultDocFromDiskBuffer(docId, diskBuf, decoded, diskHash);
            r = this.memoryDb.prepare(docSelect).get(docId) ?? r;
          } catch {
            // keep serving the DB snapshot; diskChanged stays true
          }
        }
      }
    }
    const observedSha256 = r.observed_sha256 === null || r.observed_sha256 === undefined
      ? null
      : String(r.observed_sha256);
    const contentSha256 = diskHash ?? observedSha256 ?? "";
    const diskChanged = diskBuf === null || diskHash !== observedSha256;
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
         JOIN vault_version v ON v.version_id = l.version_id AND v.version = d.current_version
         WHERE l.resolved_doc_id = ? AND d.presence <> 'missing' AND d.current_version = v.version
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

    let docTags: string[] = [];
    try {
      docTags = this.memoryDb
        .prepare("SELECT tag FROM vault_tag WHERE doc_id = ? ORDER BY CASE source WHEN 'frontmatter' THEN 0 ELSE 1 END, tag ASC")
        .all(docId)
        .map((tr) => String(tr.tag));
    } catch {
      // Ignore if running against a pre-v5 memory DB without `vault_tag`
    }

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
      ...(docTags.length > 0 ? { tags: docTags } : {}),
      updatedAt: String(r.updated_at),
      body: ver ? String(ver.body) : "",
      frontmatter: ver ? parseJsonSafe<Record<string, unknown>>(ver.frontmatter_json, {}) : {},
      contentSha256,
      observedSha256,
      diskChanged,
      ...(decoded && decoded.ok
        ? { sourceContent: decoded.text, hasBom: decoded.hasBom, eol: decoded.eol }
        : {}),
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

  private replaceVaultDocTagsInTx(
    docId: string,
    tags: readonly ExtractedVaultTag[],
    now: string,
  ): number {
    this.memoryDb.prepare("DELETE FROM vault_tag WHERE doc_id = ?").run(docId);
    if (tags.length === 0) return 0;
    const ins = this.memoryDb.prepare(
      "INSERT OR IGNORE INTO vault_tag (doc_id, tag, source, created_at) VALUES (?, ?, ?, ?)",
    );
    let inserted = 0;
    for (const t of tags) {
      const clean = t.tag.trim();
      if (!clean) continue;
      const info = ins.run(docId, clean, t.source, now);
      if (Number(info.changes ?? 0) > 0) inserted += 1;
    }
    return inserted;
  }

  // ── v3.1 Vault document create / edit / trash / restore / purge ──────────

  private vaultFailure(
    code: string,
    message: string,
    detail?: Readonly<Record<string, unknown>>,
  ): VaultFailure {
    return detail ? { ok: false, code, message, detail } : { ok: false, code, message };
  }

  /** Same-volume rename; on EXDEV copies atomically (tmp + fsync + rename), verifies and unlinks. */
  private moveVaultFile(fromAbs: string, toAbs: string): void {
    mkdirSync(dirname(toAbs), { recursive: true });
    try {
      renameSync(fromAbs, toAbs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EXDEV") throw err;
      const buf = readFileSync(fromAbs);
      atomicWriteFile(toAbs, buf);
      if (sha256Hex(readFileSync(toAbs)) !== sha256Hex(buf)) {
        throw new Error("CROSS_VOLUME_COPY_VERIFY_FAILED");
      }
      unlinkSync(fromAbs);
    }
  }

  private readVaultDocRowForEdit(docId: string): Record<string, unknown> | undefined {
    return this.memoryDb
      .prepare(
        `SELECT doc_id, root_fingerprint, rel_path, title, current_version, presence, ai_visible,
                observed_sha256, observed_size, health_reason, last_scan_id, last_checked_at,
                created_at, updated_at, missing_since
         FROM vault_doc WHERE doc_id = ?`,
      )
      .get(docId);
  }

  /**
   * Owner creates a brand-new real Markdown file (`UTF-8`, no BOM, LF) plus `vault_doc`,
   * `vault_version` #1, FTS, tags and rebuilt current-version links. Refuses duplicates
   * (case-insensitive) and unsafe relative paths.
   */
  createVaultDoc(params: {
    readonly relPath: string;
    readonly content: string;
    readonly aiVisible?: boolean;
    readonly actorId: string;
  }): VaultDocCreateResult {
    const pathCheck = validateVaultRelPath(params.relPath);
    if (!pathCheck.ok) return this.vaultFailure(pathCheck.code, pathCheck.message);
    const relPath = pathCheck.relPath;
    if (!isValidUtf8String(params.content)) {
      return this.vaultFailure("INVALID_UTF8", "文档内容必须是有效的 UTF-8 文本");
    }
    let absPath: string;
    try {
      absPath = this.vaultFiles.resolvePath(relPath);
    } catch (err) {
      if (err instanceof PathSecurityError) return this.vaultFailure(err.code || "INVALID_VAULT_PATH", err.message);
      return this.vaultFailure("INVALID_VAULT_PATH", err instanceof Error ? err.message : String(err));
    }
    if (existsSync(absPath)) {
      return this.vaultFailure("VAULT_DOC_EXISTS", `同名文件已存在：${relPath}`, { relPath });
    }
    const rootFp = this.ensureDefaultVaultRoot();
    const dup = this.memoryDb
      .prepare("SELECT doc_id FROM vault_doc WHERE root_fingerprint = ? AND lower(rel_path) = lower(?) LIMIT 1")
      .get(rootFp, relPath);
    if (dup) {
      return this.vaultFailure("VAULT_DOC_EXISTS", `同名文档已存在（大小写不敏感）：${relPath}`, {
        existingDocId: String(dup.doc_id),
        relPath,
      });
    }
    const lfText = toLfText(params.content);
    const rawBuf = Buffer.from(lfText, "utf8");
    let writeRes;
    try {
      writeRes = this.vaultFiles.write(relPath, rawBuf, { expectedRawSha256: null });
    } catch (err) {
      if (err instanceof OptimisticLockError) {
        return this.vaultFailure("VAULT_DOC_EXISTS", `同名文件已存在：${relPath}`, { relPath });
      }
      if (err instanceof PathSecurityError) return this.vaultFailure(err.code || "INVALID_VAULT_PATH", err.message);
      return this.vaultFailure("VAULT_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
    const parsed = parseVaultMarkdown(relPath, lfText);
    const now = nowIso();
    const docId = nextId("vaultDoc");
    const versionId = nextId("vaultVersion");
    const actorId = params.actorId.trim() || "owner";
    try {
      inImmediateTx(this.memoryDb, () => {
        const dupInTx = this.memoryDb
          .prepare("SELECT doc_id FROM vault_doc WHERE root_fingerprint = ? AND lower(rel_path) = lower(?) LIMIT 1")
          .get(rootFp, relPath);
        if (dupInTx) throw new Error("VAULT_DOC_EXISTS");
        this.memoryDb
          .prepare(
            `INSERT INTO vault_doc
             (doc_id, root_fingerprint, rel_path, title, current_version, presence, ai_visible,
              observed_sha256, observed_size, created_at, updated_at)
             VALUES (?, ?, ?, ?, 1, 'present', ?, ?, ?, ?, ?)`,
          )
          .run(
            docId,
            rootFp,
            relPath,
            parsed.title,
            params.aiVisible === false ? 0 : 1,
            writeRes.rawSha256,
            writeRes.sizeBytes,
            now,
            now,
          );
        this.memoryDb
          .prepare(
            `INSERT INTO vault_version
             (version_id, doc_id, version, body, source_sha256, body_sha256, size_bytes, frontmatter_json, captured_at, captured_by)
             VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            versionId,
            docId,
            lfText,
            writeRes.rawSha256,
            bodyHash(lfText),
            writeRes.sizeBytes,
            JSON.stringify(parsed.frontmatter),
            now,
            actorId,
          );
        this.writeVaultFtsInTx(docId, 1, parsed.title, lfText);
        this.replaceVaultDocTagsInTx(docId, parsed.extractedTags, now);
        // An explicit owner creation supersedes any old purge tombstone for the same path.
        this.memoryDb
          .prepare("DELETE FROM vault_tombstones WHERE root_fingerprint = ? AND lower(rel_path) = lower(?)")
          .run(rootFp, relPath);
        this.rebuildVaultLinksInTx(rootFp);
        this.memoryDb
          .prepare("UPDATE vault_root SET status = 'active', last_seen_at = ?, updated_at = ? WHERE root_fingerprint = ?")
          .run(now, now, rootFp);
      });
    } catch (err) {
      // Compensate only when the disk still holds the bytes we wrote.
      try {
        const cur = this.vaultFiles.readBuffer(relPath);
        if (cur !== null && sha256Hex(cur) === writeRes.rawSha256) {
          this.vaultFiles.remove(relPath);
        }
      } catch {
        // best-effort compensation
      }
      if (err instanceof Error && err.message === "VAULT_DOC_EXISTS") {
        return this.vaultFailure("VAULT_DOC_EXISTS", `同名文档已存在（大小写不敏感）：${relPath}`, { relPath });
      }
      return this.vaultFailure("VAULT_CREATE_FAILED", err instanceof Error ? err.message : String(err));
    }
    const doc = this.getVaultDocDetail(docId);
    if (!doc) return this.vaultFailure("VAULT_CREATE_FAILED", "文档已创建但无法读取详情");
    return { ok: true, doc };
  }

  /**
   * Edits a real Markdown file with raw-byte optimistic locking (`baseSha256`).
   *  - `mode:"source"`: whole Markdown document (frontmatter included when present)
   *  - `mode:"body"`: only the Markdown body; the original frontmatter prefix is preserved verbatim
   * Original BOM + EOL style are re-applied; the incoming textarea text is treated as LF.
   */
  updateVaultDocContent(params: {
    readonly docId: string;
    readonly baseSha256: string;
    readonly content: string;
    readonly mode: VaultEditMode;
    readonly actorId: string;
  }): VaultDocEditResult {
    const base = typeof params.baseSha256 === "string" ? params.baseSha256.trim().toLowerCase() : "";
    if (!/^[0-9a-f]{64}$/.test(base)) {
      return this.vaultFailure("INVALID_BASE_SHA256", "缺少或非法的 baseSha256（需为 64 位 SHA-256）");
    }
    if (params.mode !== "source" && params.mode !== "body") {
      return this.vaultFailure("INVALID_EDIT_MODE", 'mode 必须是 "source" 或 "body"');
    }
    if (!isValidUtf8String(params.content)) {
      return this.vaultFailure("INVALID_UTF8", "文档内容必须是有效的 UTF-8 文本");
    }
    const row = this.readVaultDocRowForEdit(params.docId);
    if (!row) return this.vaultFailure("VAULT_DOC_NOT_FOUND", `未找到知识库文档：${params.docId}`);
    if (String(row.presence) !== "present") {
      return this.vaultFailure("VAULT_DOC_NOT_PRESENT", "该文档当前不在磁盘上，无法编辑", {
        actualSha256: null,
        currentVersion: Number(row.current_version ?? 0),
      });
    }
    const relPath = String(row.rel_path);
    let buf: Buffer | null;
    try {
      buf = this.vaultFiles.readBuffer(relPath);
    } catch (err) {
      return this.vaultFailure("INVALID_VAULT_PATH", err instanceof Error ? err.message : String(err));
    }
    const observed = row.observed_sha256 === null || row.observed_sha256 === undefined
      ? null
      : String(row.observed_sha256);
    const currentVersion = Number(row.current_version ?? 0);
    if (buf === null) {
      return this.vaultFailure("VAULT_CONFLICT", "文件已被外部修改，请重新加载或保留当前文本", {
        actualSha256: null,
        observedSha256: observed,
        currentVersion,
        baseSha256: base,
      });
    }
    const diskSha = sha256Hex(buf);
    if (diskSha !== base || (observed !== null && observed !== diskSha)) {
      return this.vaultFailure("VAULT_CONFLICT", "文件已被外部修改，请重新加载或保留当前文本", {
        actualSha256: diskSha,
        observedSha256: observed,
        currentVersion,
        baseSha256: base,
      });
    }
    const decoded = decodeVaultBytes(buf);
    if (!decoded.ok) {
      return this.vaultFailure(decoded.code, decoded.message, { actualSha256: diskSha, currentVersion });
    }
    const inputLf = toLfText(params.content);
    let newText: string;
    if (params.mode === "source") {
      newText = decoded.eol === "crlf" ? inputLf.replace(/\n/g, "\r\n") : inputLf;
    } else {
      const split = splitFrontmatterRaw(decoded.text);
      // BUG-R9: never concatenate the body directly onto the closing fence. The helper inserts a
      // missing EOL (in the prefix's own LF/CRLF style) before `encodeVaultText` re-applies EOL.
      newText = joinFrontmatterPrefixWithBody(split.prefix, inputLf);
    }
    const newBuf = encodeVaultText(newText, decoded.hasBom, decoded.eol);
    const newSha = sha256Hex(newBuf);
    if (newSha === diskSha) {
      const doc = this.getVaultDocDetail(params.docId);
      if (!doc) return this.vaultFailure("VAULT_DOC_NOT_FOUND", `未找到知识库文档：${params.docId}`);
      return { ok: true, doc, unchanged: true, previousSha256: diskSha, version: currentVersion, mode: params.mode };
    }
    let writeRes;
    try {
      writeRes = this.vaultFiles.write(relPath, newBuf, { expectedRawSha256: diskSha });
    } catch (err) {
      if (err instanceof OptimisticLockError) {
        return this.vaultFailure("VAULT_CONFLICT", "文件已被外部修改，请重新加载或保留当前文本", {
          actualSha256: err.actualRawSha256,
          observedSha256: observed,
          currentVersion,
        });
      }
      if (err instanceof PathSecurityError) return this.vaultFailure(err.code || "INVALID_VAULT_PATH", err.message);
      return this.vaultFailure("VAULT_EDIT_FAILED", err instanceof Error ? err.message : String(err));
    }
    const parsed = parseVaultMarkdown(relPath, newText);
    const now = nowIso();
    const nextVersion = currentVersion + 1;
    const versionId = nextId("vaultVersion");
    const actorId = params.actorId.trim() || "owner";
    try {
      inImmediateTx(this.memoryDb, () => {
        this.memoryDb
          .prepare(
            `UPDATE vault_doc
             SET title = ?, current_version = ?, presence = 'present', missing_since = NULL,
                 observed_sha256 = ?, observed_size = ?, updated_at = ?, last_checked_at = ?
             WHERE doc_id = ?`,
          )
          .run(parsed.title, nextVersion, writeRes.rawSha256, writeRes.sizeBytes, now, now, params.docId);
        this.memoryDb
          .prepare(
            `INSERT INTO vault_version
             (version_id, doc_id, version, body, source_sha256, body_sha256, size_bytes, frontmatter_json, captured_at, captured_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            versionId,
            params.docId,
            nextVersion,
            newText,
            writeRes.rawSha256,
            bodyHash(newText),
            writeRes.sizeBytes,
            JSON.stringify(parsed.frontmatter),
            now,
            actorId,
          );
        this.writeVaultFtsInTx(params.docId, nextVersion, parsed.title, newText);
        this.replaceVaultDocTagsInTx(
          params.docId,
          this.extractVaultTagsForVersion(relPath, newText, JSON.stringify(parsed.frontmatter)),
          now,
        );
        this.rebuildVaultLinksInTx(String(row.root_fingerprint));
        this.invalidateVaultDocMeta(params.docId);
        this.memoryDb
          .prepare("UPDATE vault_root SET status = 'active', last_seen_at = ?, updated_at = ? WHERE root_fingerprint = ?")
          .run(now, now, String(row.root_fingerprint));
      });
    } catch (err) {
      // Compensate ONLY when the disk still holds our new bytes — never overwrite an external change.
      try {
        const cur = this.vaultFiles.readBuffer(relPath);
        if (cur !== null && sha256Hex(cur) === writeRes.rawSha256) {
          atomicWriteFile(this.vaultFiles.resolvePath(relPath), buf);
        }
      } catch {
        // best-effort compensation
      }
      return this.vaultFailure("VAULT_EDIT_FAILED", err instanceof Error ? err.message : String(err), {
        actualSha256: writeRes.rawSha256,
        currentVersion,
      });
    }
    const doc = this.getVaultDocDetail(params.docId);
    if (!doc) return this.vaultFailure("VAULT_DOC_NOT_FOUND", `未找到知识库文档：${params.docId}`);
    return { ok: true, doc, unchanged: false, previousSha256: diskSha, version: nextVersion, mode: params.mode };
  }

  private mapVaultTrashRow(r: Record<string, unknown>): VaultTrashEntryView {
    return {
      trashId: String(r.trash_id),
      docId: String(r.doc_id),
      rootFingerprint: String(r.root_fingerprint),
      originalRelPath: String(r.original_rel_path),
      trashRelPath: String(r.trash_rel_path),
      title: String(r.title || r.original_rel_path),
      priorAiVisible: Number(r.prior_ai_visible ?? 1) === 1,
      originalVersion: Number(r.original_version ?? 0),
      sourceSha256: String(r.source_sha256),
      sizeBytes: Number(r.size_bytes ?? 0),
      deletedBy: String(r.deleted_by),
      deletedAt: String(r.deleted_at),
      reason: String(r.reason ?? ""),
      versionCount: Number(r.version_count ?? 0),
    };
  }

  private getVaultTrashEntry(trashId: string): VaultTrashEntryView | null {
    const row = this.memoryDb
      .prepare(
        `SELECT t.*, (SELECT count(*) FROM vault_trash_versions tv WHERE tv.trash_id = t.trash_id) AS version_count
         FROM vault_trash t WHERE t.trash_id = ?`,
      )
      .get(trashId);
    return row ? this.mapVaultTrashRow(row) : null;
  }

  listVaultTrash(): readonly VaultTrashEntryView[] {
    return this.memoryDb
      .prepare(
        `SELECT t.*, (SELECT count(*) FROM vault_trash_versions tv WHERE tv.trash_id = t.trash_id) AS version_count
         FROM vault_trash t ORDER BY t.deleted_at DESC LIMIT 500`,
      )
      .all()
      .map((r) => this.mapVaultTrashRow(r));
  }

  /**
   * Moves the real Markdown file to `<vaultRoot>/.superfish/trash/<trashId>/<originalRelPath>`,
   * archives the doc row + every historical version, removes the active rows and rebuilds links.
   * A DB failure moves the file back (only when it still holds the original bytes).
   */
  trashVaultDoc(params: {
    readonly docId: string;
    readonly baseSha256?: string;
    readonly reason?: string;
    readonly actorId: string;
  }): VaultTrashResult {
    const row = this.readVaultDocRowForEdit(params.docId);
    if (!row) return this.vaultFailure("VAULT_DOC_NOT_FOUND", `未找到知识库文档：${params.docId}`);
    if (String(row.presence) !== "present") {
      return this.vaultFailure("VAULT_DOC_NOT_PRESENT", "仅磁盘上存在的文档可移入回收站；缺失文档请使用缺失文档处理", {
        currentVersion: Number(row.current_version ?? 0),
      });
    }
    const relPath = String(row.rel_path);
    let sourceAbs: string;
    try {
      sourceAbs = this.vaultFiles.resolvePath(relPath);
    } catch (err) {
      return this.vaultFailure("INVALID_VAULT_PATH", err instanceof Error ? err.message : String(err));
    }
    let st;
    try {
      st = lstatSync(sourceAbs);
    } catch {
      return this.vaultFailure("VAULT_FILE_MISSING", "磁盘文件不存在，无法移入回收站", {
        actualSha256: null,
        currentVersion: Number(row.current_version ?? 0),
      });
    }
    if (!st.isFile()) {
      return this.vaultFailure("VAULT_FILE_UNSAFE", "目标不是普通文件，拒绝移入回收站");
    }
    let buf: Buffer;
    try {
      buf = readFileSync(sourceAbs);
    } catch (err) {
      return this.vaultFailure("VAULT_FILE_MISSING", err instanceof Error ? err.message : String(err));
    }
    const diskSha = sha256Hex(buf);
    const observed = row.observed_sha256 === null || row.observed_sha256 === undefined
      ? null
      : String(row.observed_sha256);
    const currentVersion = Number(row.current_version ?? 0);
    const base = typeof params.baseSha256 === "string" ? params.baseSha256.trim().toLowerCase() : "";
    if ((base && base !== diskSha) || (observed !== null && observed !== diskSha)) {
      return this.vaultFailure("VAULT_CONFLICT", "文件已被外部修改，请重新加载后再移入回收站", {
        actualSha256: diskSha,
        observedSha256: observed,
        currentVersion,
      });
    }
    const trashId = nextId("vaultTrash");
    const trashRelPath = `.superfish/trash/${trashId}/${relPath}`;
    let destAbs: string;
    try {
      destAbs = this.vaultFiles.resolvePath(trashRelPath);
    } catch (err) {
      return this.vaultFailure("INVALID_VAULT_PATH", err instanceof Error ? err.message : String(err));
    }
    if (existsSync(destAbs)) {
      return this.vaultFailure("VAULT_TRASH_FAILED", "回收站目标路径已存在，拒绝覆盖");
    }
    const now = nowIso();
    const actorId = params.actorId.trim() || "owner";
    const reason = (params.reason ?? "").trim();
    try {
      this.moveVaultFile(sourceAbs, destAbs);
    } catch (err) {
      return this.vaultFailure("VAULT_TRASH_FAILED", err instanceof Error ? err.message : String(err));
    }
    const meta = {
      presence: String(row.presence),
      health_reason: String(row.health_reason ?? ""),
      last_scan_id: row.last_scan_id ?? null,
      last_checked_at: row.last_checked_at ?? null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      missing_since: row.missing_since ?? null,
    };
    try {
      inImmediateTx(this.memoryDb, () => {
        const fresh = this.memoryDb
          .prepare("SELECT doc_id FROM vault_doc WHERE doc_id = ?")
          .get(params.docId);
        if (!fresh) throw new Error("VAULT_DOC_VANISHED");
        this.memoryDb
          .prepare(
            `INSERT INTO vault_trash
             (trash_id, doc_id, root_fingerprint, original_rel_path, trash_rel_path, title,
              prior_ai_visible, original_version, source_sha256, size_bytes, deleted_by, deleted_at,
              reason, doc_meta_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            trashId,
            params.docId,
            String(row.root_fingerprint),
            relPath,
            trashRelPath,
            String(row.title || relPath),
            Number(row.ai_visible ?? 1) === 1 ? 1 : 0,
            currentVersion,
            diskSha,
            buf.length,
            actorId,
            now,
            reason,
            JSON.stringify(meta),
          );
        this.memoryDb
          .prepare(
            `INSERT INTO vault_trash_versions
             (trash_id, version_id, doc_id, version, body, source_sha256, body_sha256, size_bytes,
              mtime_ns, frontmatter_json, captured_at, captured_by)
             SELECT ?, version_id, doc_id, version, body, source_sha256, body_sha256, size_bytes,
                    0, frontmatter_json, captured_at, captured_by
             FROM vault_version WHERE doc_id = ?`,
          )
          .run(trashId, params.docId);
        this.memoryDb.prepare("DELETE FROM vault_link WHERE doc_id = ?").run(params.docId);
        this.memoryDb.prepare("DELETE FROM vault_tag WHERE doc_id = ?").run(params.docId);
        this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(params.docId);
        this.memoryDb.prepare("DELETE FROM vault_version WHERE doc_id = ?").run(params.docId);
        this.memoryDb.prepare("DELETE FROM vault_doc WHERE doc_id = ?").run(params.docId);
        this.rebuildVaultLinksInTx(String(row.root_fingerprint));
      });
    } catch (err) {
      try {
        if (
          existsSync(destAbs)
          && lstatSync(destAbs).isFile()
          && sha256Hex(readFileSync(destAbs)) === diskSha
          && !existsSync(sourceAbs)
        ) {
          this.moveVaultFile(destAbs, sourceAbs);
        }
      } catch {
        // best-effort compensation
      }
      return this.vaultFailure("VAULT_TRASH_FAILED", err instanceof Error ? err.message : String(err), {
        trashId,
      });
    }
    const trash = this.getVaultTrashEntry(trashId);
    if (!trash) return this.vaultFailure("VAULT_TRASH_FAILED", "移入回收站后无法读取回收站记录");
    return { ok: true, trash };
  }

  /**
   * Restores a trashed document to its original relative path: refuses occupied paths (no
   * overwrite), verifies the trash file hash, preserves original doc_id / version history /
   * ai_visible and does NOT create a new version. A DB failure moves the file back into trash.
   */
  restoreVaultTrash(trashId: string, actorId: string): VaultTrashRestoreResult {
    const row = this.memoryDb.prepare("SELECT * FROM vault_trash WHERE trash_id = ?").get(trashId);
    if (!row) return this.vaultFailure("VAULT_TRASH_NOT_FOUND", `未找到回收站记录：${trashId}`);
    const relPath = String(row.original_rel_path);
    const rootFp = String(row.root_fingerprint);
    const sourceSha = String(row.source_sha256);
    const occupied = this.memoryDb
      .prepare("SELECT doc_id FROM vault_doc WHERE root_fingerprint = ? AND lower(rel_path) = lower(?) LIMIT 1")
      .get(rootFp, relPath);
    if (occupied) {
      return this.vaultFailure("VAULT_TRASH_OCCUPIED", `原路径已被其他文档占用，无法恢复：${relPath}`, {
        occupiedBy: "doc",
        existingDocId: String(occupied.doc_id),
        relPath,
      });
    }
    let trashAbs: string;
    let targetAbs: string;
    try {
      trashAbs = this.vaultFiles.resolvePath(String(row.trash_rel_path));
      targetAbs = this.vaultFiles.resolvePath(relPath);
    } catch (err) {
      return this.vaultFailure("INVALID_VAULT_PATH", err instanceof Error ? err.message : String(err));
    }
    if (existsSync(targetAbs)) {
      return this.vaultFailure("VAULT_TRASH_OCCUPIED", `原路径在磁盘上已被占用，无法恢复：${relPath}`, {
        occupiedBy: "file",
        relPath,
      });
    }
    if (!existsSync(trashAbs)) {
      return this.vaultFailure("VAULT_TRASH_FILE_CORRUPT", "回收站文件不存在，无法恢复");
    }
    let buf: Buffer;
    try {
      if (!lstatSync(trashAbs).isFile()) {
        return this.vaultFailure("VAULT_TRASH_FILE_CORRUPT", "回收站目标不是普通文件，无法恢复");
      }
      buf = readFileSync(trashAbs);
    } catch (err) {
      return this.vaultFailure("VAULT_TRASH_FILE_CORRUPT", err instanceof Error ? err.message : String(err));
    }
    if (sha256Hex(buf) !== sourceSha) {
      return this.vaultFailure("VAULT_TRASH_FILE_CORRUPT", "回收站文件校验失败（SHA-256 不匹配），无法恢复");
    }
    try {
      this.moveVaultFile(trashAbs, targetAbs);
    } catch (err) {
      return this.vaultFailure("VAULT_RESTORE_FAILED", err instanceof Error ? err.message : String(err));
    }
    const now = nowIso();
    const actor = actorId.trim() || "owner";
    let restoredVersion = 0;
    try {
      inImmediateTx(this.memoryDb, () => {
        const occupiedInTx = this.memoryDb
          .prepare("SELECT doc_id FROM vault_doc WHERE root_fingerprint = ? AND lower(rel_path) = lower(?) LIMIT 1")
          .get(rootFp, relPath);
        if (occupiedInTx) throw new Error("VAULT_TRASH_OCCUPIED");
        const versions = this.memoryDb
          .prepare("SELECT * FROM vault_trash_versions WHERE trash_id = ? ORDER BY version ASC")
          .all(trashId);
        if (versions.length === 0) throw new Error("VAULT_TRASH_VERSIONS_MISSING");
        const meta = parseJsonSafe<Record<string, unknown>>(row.doc_meta_json, {});
        const originalVersion = Number(row.original_version ?? 0);
        const hasOriginal = versions.some((v) => Number(v.version) === originalVersion);
        restoredVersion = hasOriginal ? originalVersion : Number(versions[versions.length - 1]!.version);
        const createdAt = typeof meta.created_at === "string" && meta.created_at ? meta.created_at : now;
        this.memoryDb
          .prepare(
            `INSERT INTO vault_doc
             (doc_id, root_fingerprint, rel_path, title, current_version, presence, ai_visible,
              observed_sha256, observed_size, health_reason, last_checked_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'present', ?, ?, ?, '', ?, ?, ?)`,
          )
          .run(
            String(row.doc_id),
            rootFp,
            relPath,
            String(row.title || relPath),
            restoredVersion,
            Number(row.prior_ai_visible ?? 1) === 1 ? 1 : 0,
            sourceSha,
            buf.length,
            now,
            createdAt,
            now,
          );
        const insVer = this.memoryDb.prepare(
          `INSERT INTO vault_version
           (version_id, doc_id, version, body, source_sha256, body_sha256, size_bytes, mtime_ns,
            frontmatter_json, captured_at, captured_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        );
        for (const v of versions) {
          insVer.run(
            String(v.version_id),
            String(row.doc_id),
            Number(v.version),
            String(v.body),
            String(v.source_sha256),
            String(v.body_sha256),
            Number(v.size_bytes),
            String(v.frontmatter_json ?? "{}"),
            String(v.captured_at),
            String(v.captured_by),
          );
        }
        const curVer = versions.find((v) => Number(v.version) === restoredVersion);
        const body = curVer ? String(curVer.body) : "";
        const fmJson = curVer ? String(curVer.frontmatter_json ?? "{}") : "{}";
        this.writeVaultFtsInTx(String(row.doc_id), restoredVersion, String(row.title || relPath), body);
        this.replaceVaultDocTagsInTx(
          String(row.doc_id),
          this.extractVaultTagsForVersion(relPath, body, fmJson),
          now,
        );
        this.memoryDb.prepare("DELETE FROM vault_trash_versions WHERE trash_id = ?").run(trashId);
        this.memoryDb.prepare("DELETE FROM vault_trash WHERE trash_id = ?").run(trashId);
        this.rebuildVaultLinksInTx(rootFp);
        this.memoryDb
          .prepare("UPDATE vault_root SET status = 'active', last_seen_at = ?, updated_at = ? WHERE root_fingerprint = ?")
          .run(now, now, rootFp);
      });
    } catch (err) {
      try {
        if (
          existsSync(targetAbs)
          && lstatSync(targetAbs).isFile()
          && sha256Hex(readFileSync(targetAbs)) === sourceSha
          && !existsSync(trashAbs)
        ) {
          this.moveVaultFile(targetAbs, trashAbs);
        }
      } catch {
        // best-effort compensation
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === "VAULT_TRASH_OCCUPIED") {
        return this.vaultFailure("VAULT_TRASH_OCCUPIED", `原路径已被其他文档占用，无法恢复：${relPath}`, {
          occupiedBy: "doc",
          relPath,
        });
      }
      return this.vaultFailure("VAULT_RESTORE_FAILED", msg);
    }
    const doc = this.getVaultDocDetail(String(row.doc_id));
    if (!doc) return this.vaultFailure("VAULT_RESTORE_FAILED", "文档已恢复但无法读取详情");
    return { ok: true, doc, trashId, restoredVersion };
  }

  /**
   * Permanently deletes ONLY the controlled trash directory of this trashId, removes its trash
   * rows and writes a `vault_tombstones` row. Requires explicit `confirm: true`; never expires
   * automatically and never touches paths outside `<vaultRoot>/.superfish/trash/<trashId>/`.
   */
  purgeVaultTrash(params: {
    readonly trashId: string;
    readonly confirm: boolean;
    readonly reason?: string;
    readonly actorId: string;
  }): VaultTrashPurgeResult {
    if (params.confirm !== true) {
      return this.vaultFailure("VAULT_PURGE_CONFIRM_REQUIRED", "彻底删除需要二次确认（confirm: true）");
    }
    const row = this.memoryDb.prepare("SELECT * FROM vault_trash WHERE trash_id = ?").get(params.trashId);
    if (!row) return this.vaultFailure("VAULT_TRASH_NOT_FOUND", `未找到回收站记录：${params.trashId}`);
    const trashId = String(row.trash_id);
    const trashRel = String(row.trash_rel_path);
    const prefix = `.superfish/trash/${trashId}/`;
    if (!trashRel.startsWith(prefix)) {
      return this.vaultFailure("VAULT_TRASH_PATH_UNSAFE", "回收站记录路径不在受控目录内，拒绝删除");
    }
    let trashDirAbs: string;
    let trashFileAbs: string;
    try {
      trashDirAbs = this.vaultFiles.resolvePath(`.superfish/trash/${trashId}`);
      trashFileAbs = this.vaultFiles.resolvePath(trashRel);
    } catch (err) {
      return this.vaultFailure("VAULT_TRASH_PATH_UNSAFE", err instanceof Error ? err.message : String(err));
    }
    const relFromDir = relative(trashDirAbs, trashFileAbs);
    if (!relFromDir || relFromDir.startsWith("..") || isAbsolute(relFromDir)) {
      return this.vaultFailure("VAULT_TRASH_PATH_UNSAFE", "回收站记录路径越出受控回收站目录，拒绝删除");
    }
    const countRow = this.memoryDb
      .prepare("SELECT count(*) AS n FROM vault_trash_versions WHERE trash_id = ?")
      .get(trashId);
    const versionCount = Number(countRow?.n ?? 0);
    let backup: Buffer | null = null;
    if (existsSync(trashFileAbs)) {
      try {
        if (!lstatSync(trashFileAbs).isFile()) {
          return this.vaultFailure("VAULT_TRASH_FILE_UNSAFE", "回收站目标不是普通文件，拒绝删除");
        }
        backup = readFileSync(trashFileAbs);
      } catch (err) {
        return this.vaultFailure("VAULT_PURGE_FAILED", err instanceof Error ? err.message : String(err));
      }
    }
    try {
      if (existsSync(trashDirAbs)) {
        const dst = lstatSync(trashDirAbs);
        if (!dst.isDirectory() || dst.isSymbolicLink()) {
          return this.vaultFailure("VAULT_TRASH_PATH_UNSAFE", "回收站目录不是受控普通目录，拒绝删除");
        }
        rmSync(trashDirAbs, { recursive: true, force: true });
      } else if (existsSync(trashFileAbs)) {
        unlinkSync(trashFileAbs);
      }
    } catch (err) {
      return this.vaultFailure("VAULT_PURGE_FAILED", err instanceof Error ? err.message : String(err));
    }
    const now = nowIso();
    const actor = params.actorId.trim() || "owner";
    const reason = (params.reason ?? "").trim() || "trash_purged";
    try {
      inImmediateTx(this.memoryDb, () => {
        this.memoryDb
          .prepare(
            `INSERT INTO vault_tombstones (root_fingerprint, rel_path, doc_id, reason, deleted_by, deleted_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(root_fingerprint, rel_path) DO UPDATE SET
               doc_id = excluded.doc_id,
               reason = excluded.reason,
               deleted_by = excluded.deleted_by,
               deleted_at = excluded.deleted_at`,
          )
          .run(
            String(row.root_fingerprint),
            String(row.original_rel_path),
            String(row.doc_id),
            reason,
            actor,
            now,
          );
        this.memoryDb.prepare("DELETE FROM vault_trash_versions WHERE trash_id = ?").run(trashId);
        this.memoryDb.prepare("DELETE FROM vault_trash WHERE trash_id = ?").run(trashId);
      });
    } catch (err) {
      if (backup !== null) {
        try {
          mkdirSync(dirname(trashFileAbs), { recursive: true });
          atomicWriteFile(trashFileAbs, backup);
        } catch {
          // best-effort compensation
        }
      }
      return this.vaultFailure("VAULT_PURGE_FAILED", err instanceof Error ? err.message : String(err));
    }
    return {
      ok: true,
      trashId,
      docId: String(row.doc_id),
      originalRelPath: String(row.original_rel_path),
      purgedAt: now,
      versionCount,
    };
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
      // v3.1: the same strict `.md` path rules as owner create (traversal / absolute / UNC /
      // reserved names / internal directories are rejected before ANY write).
      const pathCheck = validateVaultRelPath(rawRel);
      if (!pathCheck.ok) {
        throw new PathSecurityError(pathCheck.code, pathCheck.message);
      }
      const cleanRel = pathCheck.relPath;
      const pathKey = vaultRelPathKey(cleanRel);
      if (seenCleanRel.has(pathKey)) {
        throw new Error(`DUPLICATE_VAULT_REL_PATH: 同一批次存在重复文件路径 ${cleanRel}`);
      }
      seenCleanRel.add(pathKey);
      const storageRel = `vault/${cleanRel}`;
      // Pre-validate against `..`, `.`, drive letters, UNC, root escape, and symlink/junction escapes
      this.vaultFiles.resolvePath(cleanRel);
      validatedFiles.push({
        cleanRel,
        storageRel,
        content: item.content,
        aiVisible: item.aiVisible === false ? 0 : 1,
      });
    }

    const rootFp = this.ensureDefaultVaultRoot();
    // BUG-R9 (Windows casing): vault identity is case-insensitive, exactly like createVaultDoc.
    // Resolve every incoming path against the canonical `vault_doc.rel_path` BEFORE snapshotting
    // or writing. Otherwise `note.md` misses an existing indexed `Note.md`, overwrites the same
    // NTFS file and is recorded as "new" — rollback would then delete the user's original file.
    const canonicalFiles = validatedFiles.map((item) => {
      const existing = this.memoryDb
        .prepare("SELECT rel_path FROM vault_doc WHERE root_fingerprint = ? AND lower(rel_path) = lower(?) LIMIT 1")
        .get(rootFp, item.cleanRel);
      if (!existing) return item;
      const canonicalRel = String(existing.rel_path);
      return { ...item, cleanRel: canonicalRel, storageRel: `vault/${canonicalRel}` };
    });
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

    for (const item of canonicalFiles) {
      const { cleanRel } = item;
      if (preWriteSnapshots.has(cleanRel)) continue;
      const existingDoc = this.memoryDb
        .prepare(
          `SELECT doc_id, current_version, title, ai_visible, observed_sha256, observed_size
           FROM vault_doc
           WHERE root_fingerprint = ? AND lower(rel_path) = lower(?)`,
        )
        .get(rootFp, cleanRel);
      if (existingDoc) {
        const docId = String(existingDoc.doc_id);
        const prevVersion = Number(existingDoc.current_version ?? 0);
        const diskContent = this.vaultFiles.readText(cleanRel);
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

    // Expected raw hashes for overwrite protection: a DB-indexed document is overwritten only when
    // the disk still matches its DB-observed hash (external edits make ingest fail, never clobber).
    // Brand-new paths keep legacy overwrite semantics via the current on-disk hash (or null = absent).
    const expectedByRel = new Map<string, string | null>();
    for (const item of canonicalFiles) {
      const prevBuffer = this.vaultFiles.readBuffer(item.cleanRel);
      const snap = preWriteSnapshots.get(item.cleanRel);
      if (prevBuffer !== null) {
        expectedByRel.set(item.cleanRel, snap?.prevSha256 ?? sha256Hex(prevBuffer));
      } else {
        expectedByRel.set(item.cleanRel, null);
      }
    }

    // Phase 1 & 2: Reversible disk writes + atomic SQLite commit with full compensating rollback on any error
    const writtenThisBatch: Array<{
      readonly cleanRel: string;
      readonly storageRel: string;
      readonly existedBefore: boolean;
      readonly prevBuffer: Buffer | null;
    }> = [];

    try {
      const prepared = canonicalFiles.map((item) => {
        const prevBuffer = this.vaultFiles.readBuffer(item.cleanRel);
        const existedBefore = prevBuffer !== null;
        const writeRes = this.vaultFiles.write(item.cleanRel, item.content, {
          expectedRawSha256: expectedByRel.get(item.cleanRel) ?? null,
        });
        writtenThisBatch.push({
          cleanRel: item.cleanRel,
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
        for (const item of prepared) {
          const prev = this.memoryDb
            .prepare(
              "SELECT doc_id, current_version FROM vault_doc WHERE root_fingerprint = ? AND lower(rel_path) = lower(?) LIMIT 1",
            )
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

          // Update vault_fts & vault_tag synchronously inside the same transaction
          this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(docId);
          this.memoryDb
            .prepare("INSERT INTO vault_fts (doc_id, version, tokens_title, tokens_body) VALUES (?, ?, ?, ?)")
            .run(docId, nextVer, ftsTerms(tokenize(item.parsed.title)).join(" "), ftsTerms(tokenize(item.content)).join(" "));
          this.replaceVaultDocTagsInTx(docId, item.parsed.extractedTags, now);
        }

        // v3.1: rebuild every current-version link across the root so old docs pointing at a
        // newly ingested doc flip from missing → resolved (and backlinks stay current-only).
        this.rebuildVaultLinksInTx(rootFp);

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
            this.vaultFiles.write(entry.cleanRel, entry.prevBuffer);
          } else {
            this.vaultFiles.remove(entry.cleanRel);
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

    const rootFp = String(row.root_fingerprint);
    const createdDocIds = parseJsonSafe<string[]>(row.doc_ids_json, []);
    const overwrittenDocs = parseJsonSafe<OverwrittenVaultDocRecord[]>(row.overwritten_docs_json, []);
    const now = nowIso();

    // v3.1 rollback protection: never swallow later manual edits, trashed docs or external disk
    // changes. Only documents still exactly at the batch's version (and matching disk bytes) roll back.
    const createdToDelete: Array<{ readonly docId: string; readonly relPath: string; readonly batchSha256: string }> = [];
    for (const docId of createdDocIds) {
      const cur = this.memoryDb
        .prepare("SELECT rel_path, current_version, presence FROM vault_doc WHERE doc_id = ?")
        .get(docId);
      if (!cur || String(cur.presence) === "missing") continue;
      if (Number(cur.current_version ?? 0) !== 1) continue;
      const batchVer = this.memoryDb
        .prepare("SELECT source_sha256 FROM vault_version WHERE doc_id = ? AND version = 1")
        .get(docId);
      if (!batchVer) continue;
      const batchSha = String(batchVer.source_sha256);
      // BUG-R9: never unlink a batch-created file whose on-disk bytes no longer match the bytes
      // this batch wrote (e.g. the owner edited it externally before DB read-time sync ran).
      // A missing file is safe to clean from the DB; a read error is treated as unknown -> keep.
      let diskHash: string | null = null;
      try {
        const buf = this.vaultFiles.readBuffer(String(cur.rel_path));
        diskHash = buf ? sha256Hex(buf) : null;
      } catch {
        continue;
      }
      if (diskHash !== null && diskHash !== batchSha) continue;
      createdToDelete.push({ docId, relPath: String(cur.rel_path), batchSha256: batchSha });
    }
    const overwrittenToRestore: Array<{ readonly ov: OverwrittenVaultDocRecord; readonly batchSha256: string }> = [];
    for (const ov of overwrittenDocs) {
      const cur = this.memoryDb
        .prepare("SELECT current_version, presence FROM vault_doc WHERE doc_id = ?")
        .get(ov.docId);
      if (!cur || String(cur.presence) === "missing") continue;
      if (Number(cur.current_version ?? 0) !== ov.prevVersion + 1) continue;
      const batchVer = this.memoryDb
        .prepare("SELECT source_sha256 FROM vault_version WHERE doc_id = ? AND version = ?")
        .get(ov.docId, ov.prevVersion + 1);
      if (!batchVer) continue;
      const batchSha = String(batchVer.source_sha256);
      let diskHash: string | null = null;
      try {
        const buf = this.vaultFiles.readBuffer(ov.relPath);
        diskHash = buf ? sha256Hex(buf) : null;
      } catch {
        diskHash = null;
      }
      if (diskHash !== batchSha) continue;
      overwrittenToRestore.push({ ov, batchSha256: batchSha });
    }
    const deletedCreatedPaths = new Map<string, string>();

    inImmediateTx(this.memoryDb, () => {
      // 1. Delete ONLY newly created docs belonging to this batch (`vault_tag` cascades too)
      for (const item of createdToDelete) {
        const { docId, relPath, batchSha256 } = item;
        this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(docId);
        this.memoryDb.prepare("DELETE FROM vault_tag WHERE doc_id = ?").run(docId);
        this.memoryDb.prepare("DELETE FROM vault_link WHERE doc_id = ?").run(docId);
        this.memoryDb.prepare("DELETE FROM vault_version WHERE doc_id = ?").run(docId);
        this.memoryDb.prepare("DELETE FROM vault_doc WHERE doc_id = ?").run(docId);
        deletedCreatedPaths.set(toVaultRelativePath(relPath), batchSha256);
      }

      // 2. Restore every pre-existing overwritten doc back to its pre-batch version, FTS & tags
      for (const { ov } of overwrittenToRestore) {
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
          const parsedPrev = parseVaultMarkdown(ov.relPath, ov.prevContent);
          this.replaceVaultDocTagsInTx(ov.docId, parsedPrev.extractedTags, now);
        } else {
          this.memoryDb.prepare("DELETE FROM vault_tag WHERE doc_id = ?").run(ov.docId);
        }
      }

      // v3.1: rebuild every current-version link against the restored stem set.
      this.rebuildVaultLinksInTx(rootFp);

      this.memoryDb
        .prepare("UPDATE vault_import_batches SET status = 'rolled_back', rolled_back_at = ?, rollback_reason = ? WHERE batch_id = ?")
        .run(now, reason || "owner_rollback", batchId);
    });

    // 3. Restore overwritten disk files atomically (NEVER delete them!)
    for (const { ov, batchSha256 } of overwrittenToRestore) {
      try {
        this.vaultFiles.write(toVaultRelativePath(ov.relPath), ov.prevContent, {
          expectedRawSha256: batchSha256,
        });
      } catch {
        // best-effort disk restore after DB rollback
      }
    }

    // 4. Remove ONLY newly created disk files (guard against any overlap with overwritten files)
    const overwrittenPaths = new Set(overwrittenToRestore.map(({ ov }) => toVaultRelativePath(ov.relPath)));
    for (const [rel, batchSha256] of deletedCreatedPaths) {
      if (overwrittenPaths.has(rel)) continue;
      try {
        // Re-check right before unlink: a disk edit between the DB transaction and here must win.
        const curBuf = this.vaultFiles.readBuffer(rel);
        if (curBuf !== null && sha256Hex(curBuf) !== batchSha256) continue;
        this.vaultFiles.remove(rel);
      } catch {
        // best-effort file removal after DB rollback
      }
    }

    return this.listVaultImportBatches().find((b) => b.batchId === batchId) ?? null;
  }

  // ── Phase C2: Vault Tag Queries/Backfill, Memory Links & Dual-Brain Graph ──

  listVaultTags(limit: number = 100): readonly VaultTagStatView[] {
    const clamped = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.memoryDb
      .prepare(
        `SELECT tag, count(*) AS cnt, group_concat(DISTINCT source) AS sources
         FROM vault_tag
         GROUP BY tag
         ORDER BY cnt DESC, tag ASC
         LIMIT ?`,
      )
      .all(clamped);
    return rows.map((r) => {
      const rawSources = String(r.sources ?? "")
        .split(",")
        .filter((s): s is "frontmatter" | "inline" => s === "frontmatter" || s === "inline");
      return {
        tag: String(r.tag),
        count: Number(r.cnt ?? 0),
        sources: rawSources,
      };
    });
  }

  /**
   * Idempotently backfills `vault_tag` across all active (`presence <> 'missing'`) `vault_doc` rows
   * using their latest `vault_version` (body + frontmatter_json) or read-only disk fallback.
   */
  backfillVaultTags(): VaultTagBackfillResult {
    const docs = this.memoryDb
      .prepare(
        `SELECT d.doc_id, d.rel_path, d.current_version, v.body, v.frontmatter_json
         FROM vault_doc d
         LEFT JOIN vault_version v ON v.doc_id = d.doc_id AND v.version = d.current_version
         WHERE d.presence <> 'missing'
         ORDER BY d.rel_path ASC`,
      )
      .all();

    const now = nowIso();
    let docsScanned = 0;
    let tagsInserted = 0;

    inImmediateTx(this.memoryDb, () => {
      for (const row of docs) {
        const docId = String(row.doc_id);
        const relPath = String(row.rel_path);
        let body = typeof row.body === "string" ? row.body : "";
        if (!body) {
          try {
            body = this.vaultFiles.readText(relPath) ?? "";
          } catch {
            body = "";
          }
        }
        docsScanned += 1;

        const parsed = parseVaultMarkdown(relPath, body);
        const merged: ExtractedVaultTag[] = [...parsed.extractedTags];
        const seen = new Set<string>(merged.map((t) => t.tag.toLowerCase()));

        // Also harvest tags stored inside `vault_version.frontmatter_json` (covers ETL docs whose body omits YAML header)
        const storedFm = parseJsonSafe<Record<string, unknown>>(row.frontmatter_json, {});
        for (const fmTag of extractFrontmatterTags(storedFm)) {
          const clean = fmTag.trim().replace(/^#+/, "").replace(/\/+$/, "").trim();
          if (!clean || clean.length > 64) continue;
          const k = clean.toLowerCase();
          if (seen.has(k)) continue;
          seen.add(k);
          merged.push({ tag: clean, source: "frontmatter" });
        }

        tagsInserted += this.replaceVaultDocTagsInTx(docId, merged, now);
      }
    });

    return { docsScanned, tagsInserted };
  }

  /**
   * Creates a typed directed edge in `mem_links`. Rejects self-loops and invalid relations;
   * respects `UNIQUE(from_entry_id, to_entry_id, rel)` and reports `{ created: false, duplicate: true }`
   * cleanly when the exact edge already exists.
   */
  linkMemories(input: LinkMemoriesInput): LinkMemoriesResult {
    const fromId = input.fromEntryId.trim();
    const toId = input.toEntryId.trim();
    if (!fromId || !toId) {
      return { ok: false, code: "INVALID_LINK_ENDPOINT", message: "记忆连边的起点与终点 ID 均不能为空" };
    }
    if (fromId === toId) {
      return { ok: false, code: "SELF_LINK_FORBIDDEN", message: "禁止对同一条记忆建立自环连边" };
    }
    if (!isValidMemoryLinkRel(input.rel)) {
      return { ok: false, code: "INVALID_LINK_REL", message: `不支持的记忆连边关系类型：${String(input.rel)}` };
    }

    const fromRow = this.memoryDb.prepare("SELECT entry_id FROM mem_entries WHERE entry_id = ? LIMIT 1").get(fromId);
    if (!fromRow) {
      return { ok: false, code: "MEMORY_NOT_FOUND", message: `起点记忆不存在：${fromId}` };
    }
    const toRow = this.memoryDb.prepare("SELECT entry_id FROM mem_entries WHERE entry_id = ? LIMIT 1").get(toId);
    if (!toRow) {
      return { ok: false, code: "MEMORY_NOT_FOUND", message: `终点记忆不存在：${toId}` };
    }

    const now = nowIso();
    const weight = typeof input.weight === "number" && Number.isFinite(input.weight) ? input.weight : 1.0;
    const createdBy = (input.createdBy ?? "system").trim() || "system";

    const res = inImmediateTx(this.memoryDb, () =>
      this.linkMemoriesInTx(fromId, toId, input.rel, weight, createdBy, now),
    );
    return {
      ok: true,
      created: res.created,
      duplicate: !res.created,
      link: res.link,
    };
  }

  /**
   * Scans active `mem_entries` and builds all 4 algorithmic edge families idempotently:
   *  1. `supersedes` (`supersedes_entry_id` -> target, weight 1.0)
   *  2. `provenance` (shared `corpus_segment:` / `vault_doc:` in `source_refs_json`, weight 0.85)
   *  3. `semantic` (top-K `mem_chunk_fts` BM25 neighbors via `buildMatchPlan`, weight 0.40–0.90)
   *  4. `same_scope` (bounded local clustering within `(scope_kind, scope_id, kind)`, weight 0.25)
   */
  buildMemoryLinksBatch(input?: BuildMemoryLinksBatchInput): BuildMemoryLinksBatchResult {
    const conds = ["status = 'active'"];
    const params: unknown[] = [];
    if (input?.scopeKind && input.scopeKind.trim().length > 0) {
      conds.push("scope_kind = ?");
      params.push(input.scopeKind.trim());
    }
    if (input?.scopeId && input.scopeId.trim().length > 0) {
      conds.push("scope_id = ?");
      params.push(input.scopeId.trim());
    }
    const maxSemanticK = Math.max(1, Math.min(8, Math.floor(input?.maxSemanticPerEntry ?? 3)));

    const entries = this.memoryDb
      .prepare(
        `SELECT entry_id, scope_kind, scope_id, kind, title, body, source_refs_json, supersedes_entry_id, updated_at
         FROM mem_entries
         WHERE ${conds.join(" AND ")}
         ORDER BY updated_at DESC, entry_id ASC`,
      )
      .all(...params)
      .map((r) => ({
        entryId: String(r.entry_id),
        scopeKind: String(r.scope_kind),
        scopeId: String(r.scope_id),
        kind: String(r.kind),
        title: String(r.title ?? ""),
        body: String(r.body ?? ""),
        sourceRefs: parseJsonSafe<unknown[]>(r.source_refs_json, []),
        supersedesEntryId: strOrNull(r.supersedes_entry_id),
        updatedAt: String(r.updated_at ?? ""),
      }));

    if (entries.length === 0) {
      return {
        entriesScanned: 0,
        createdTotal: 0,
        byRel: { supersedes: 0, provenance: 0, semantic: 0, same_scope: 0 },
        legacyFishRefCount: 0,
      };
    }

    const allExistingIds = new Set<string>(
      this.memoryDb
        .prepare("SELECT entry_id FROM mem_entries")
        .all()
        .map((r) => String(r.entry_id)),
    );

    const plannedEdges: Array<{
      readonly fromEntryId: string;
      readonly toEntryId: string;
      readonly rel: "supersedes" | "provenance" | "semantic" | "same_scope";
      readonly weight: number;
    }> = [];

    // 1. `supersedes` edges (also scan superseded entries if they carry `supersedes_entry_id`)
    const supRows = this.memoryDb
      .prepare("SELECT entry_id, supersedes_entry_id FROM mem_entries WHERE supersedes_entry_id IS NOT NULL AND length(trim(supersedes_entry_id)) > 0")
      .all();
    for (const sr of supRows) {
      const fromId = String(sr.entry_id);
      const toId = String(sr.supersedes_entry_id).trim();
      if (fromId && toId && fromId !== toId && allExistingIds.has(toId)) {
        plannedEdges.push({ fromEntryId: fromId, toEntryId: toId, rel: "supersedes", weight: 1.0 });
      }
    }

    // 2. `provenance` edges (shared corpus_segment / vault_doc references)
    // Phase v2.7 (W3.3): legacy `admission:<id>` refs are expanded ONE level through
    // `mem_admissions.source_refs_json`, so pre-v2.5 memories can still form provenance edges.
    // Legacy `fish:<code>` refs are acknowledged but never linked (their source is unreachable).
    let legacyFishRefCount = 0;
    const extractProvenanceKeys = (refs: readonly unknown[], depth = 0): string[] => {
      const keys = new Set<string>();
      for (const sr of refs) {
        if (typeof sr === "string") {
          const clean = sr.trim();
          if (
            clean.startsWith("corpus_segment:")
            || clean.startsWith("vault_doc:")
            || clean.startsWith("corpus:")
          ) {
            keys.add(clean);
          } else if (clean.startsWith("admission:") && depth < 2) {
            const admId = clean.slice("admission:".length).trim();
            if (admId) {
              const adm = this.memoryDb
                .prepare("SELECT source_refs_json FROM mem_admissions WHERE proposal_id = ? LIMIT 1")
                .get(admId);
              if (adm) {
                const nested = parseJsonSafe<unknown[]>(adm.source_refs_json, []);
                for (const nk of extractProvenanceKeys(nested, depth + 1)) keys.add(nk);
              }
            }
          } else if (clean.startsWith("fish:")) {
            legacyFishRefCount += 1;
          }
          continue;
        }
        if (sr && typeof sr === "object") {
          const obj = sr as Record<string, unknown>;
          const k = typeof obj.kind === "string" ? obj.kind.trim() : "";
          const rawId = obj.id ?? obj.segmentId ?? obj.segment_id ?? obj.docId ?? obj.doc_id;
          if ((k === "corpus_segment" || k === "vault_doc") && rawId !== undefined && rawId !== null) {
            const idStr = String(rawId).trim();
            if (idStr) keys.add(`${k}:${idStr}`);
          } else if (typeof obj.pointer === "string" && obj.pointer.trim().length > 0) {
            keys.add(obj.pointer.trim());
          }
        }
      }
      return [...keys];
    };

    const entriesByProvKey = new Map<string, string[]>();
    for (const e of entries) {
      for (const pk of extractProvenanceKeys(e.sourceRefs)) {
        const list = entriesByProvKey.get(pk) ?? [];
        if (list.length < 20 && !list.includes(e.entryId)) {
          list.push(e.entryId);
          entriesByProvKey.set(pk, list);
        }
      }
    }
    for (const group of entriesByProvKey.values()) {
      if (group.length < 2) continue;
      // Bounded pair linking within shared provenance group (chain + hub to keep O(N) density clean)
      for (let i = 0; i < group.length; i += 1) {
        for (let j = i + 1; j < Math.min(group.length, i + 4); j += 1) {
          plannedEdges.push({
            fromEntryId: group[i]!,
            toEntryId: group[j]!,
            rel: "provenance",
            weight: 0.85,
          });
        }
      }
    }

    // 3. `semantic` edges via `mem_chunk_fts` BM25 + `buildMatchPlan` (MAX_EXPR_DEPTH safe!)
    const chunkSearchStmt = this.memoryDb.prepare(
      `SELECT e.entry_id, mem_chunk_fts.tokens_title, mem_chunk_fts.tokens_body,
              bm25(mem_chunk_fts, 0.0, 0.0, 0.0, 2.0, 1.0) AS rank
       FROM mem_chunk_fts
       JOIN mem_entries e ON e.entry_id = mem_chunk_fts.entry_id
       WHERE mem_chunk_fts MATCH ? AND e.status = 'active' AND e.entry_id <> ?
       ORDER BY rank LIMIT ?`,
    );

    for (const e of entries) {
      const seedText = `${e.title} ${e.body.slice(0, 220)}`.trim();
      if (seedText.length < 4) continue;
      const plan = buildMatchPlan(seedText);
      if (!plan.ok || plan.empty || !plan.matchExpr) continue;
      try {
        const rows = chunkSearchStmt.all(plan.matchExpr, e.entryId, maxSemanticK * 5);
        const bestByNeighbor = new Map<string, number>();
        for (const r of rows) {
          const nid = String(r.entry_id);
          if (nid === e.entryId) continue;
          const indexed = `${String(r.tokens_title ?? "")} ${String(r.tokens_body ?? "")}`;
          if (!passesCoverageFilter(indexed, plan.coverageTerms, plan.minMatches)) continue;
          const rawScore = Math.abs(Number(r.rank ?? 0));
          const prev = bestByNeighbor.get(nid);
          if (prev === undefined || rawScore > prev) {
            bestByNeighbor.set(nid, rawScore);
          }
        }
        const ranked = [...bestByNeighbor.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, maxSemanticK);
        const maxScore = ranked[0]?.[1] ?? 1;
        for (const [nid, rawScore] of ranked) {
          const ratio = maxScore > 0 ? Math.min(1, rawScore / maxScore) : 0.5;
          const weight = Number((0.4 + 0.5 * ratio).toFixed(3));
          plannedEdges.push({
            fromEntryId: e.entryId,
            toEntryId: nid,
            rel: "semantic",
            weight,
          });
        }
      } catch {
        // Ignore FTS hiccups on malformed/empty chunk rows
      }
    }

    // 4. `same_scope` edges: bounded local clustering per `(scope_kind, scope_id, kind)` (O(N), no quadratic blowup!)
    const scopeGroups = new Map<string, string[]>();
    for (const e of entries) {
      const gk = `${e.scopeKind}\0${e.scopeId}\0${e.kind}`;
      const list = scopeGroups.get(gk) ?? [];
      list.push(e.entryId);
      scopeGroups.set(gk, list);
    }
    for (const group of scopeGroups.values()) {
      if (group.length < 2) continue;
      for (let i = 0; i < group.length; i += 1) {
        const next1 = group[i + 1];
        if (next1) {
          plannedEdges.push({
            fromEntryId: group[i]!,
            toEntryId: next1,
            rel: "same_scope",
            weight: 0.25,
          });
        }
        const next2 = group[i + 2];
        if (next2 && group.length <= 24) {
          plannedEdges.push({
            fromEntryId: group[i]!,
            toEntryId: next2,
            rel: "same_scope",
            weight: 0.25,
          });
        }
      }
    }

    const now = nowIso();
    const byRel = { supersedes: 0, provenance: 0, semantic: 0, same_scope: 0 };
    inImmediateTx(this.memoryDb, () => {
      for (const edge of plannedEdges) {
        const res = this.linkMemoriesInTx(
          edge.fromEntryId,
          edge.toEntryId,
          edge.rel,
          edge.weight,
          "batch:cognitive_graph",
          now,
        );
        if (res.created) {
          byRel[edge.rel] += 1;
        }
      }
    });

    const createdTotal = byRel.supersedes + byRel.provenance + byRel.semantic + byRel.same_scope;
    return {
      entriesScanned: entries.length,
      createdTotal,
      byRel,
      legacyFishRefCount,
    };
  }

  /**
   * Dual-Brain Cognitive Graph Query (`human` left brain = Vault Docs + Wikilinks + Tags;
   * `ai` right brain = Functions + Linked/Matched Memories + `mem_links` + dashed function weak edges).
   * Supports independent depth (`1 | 2 | 3 | "all"`) and focus node per side.
   */
  getDualBrainGraph(params?: DualBrainGraphParams): DualBrainGraphView {
    const humanDepth = normalizeBrainGraphDepth(params?.humanDepth, 1);
    const aiDepth = normalizeBrainGraphDepth(params?.aiDepth, 1);
    const maxNodes = Math.max(12, Math.min(500, Math.floor(params?.maxNodesPerSide ?? 160)));
    const humanFocusId = typeof params?.humanFocusId === "string" && params.humanFocusId.trim().length > 0
      ? params.humanFocusId.trim()
      : null;
    const aiFocusId = typeof params?.aiFocusId === "string" && params.aiFocusId.trim().length > 0
      ? params.aiFocusId.trim()
      : null;

    // ── Left Brain: Human Personal Knowledge Base (Vault) ───────────────────
    const vaultDocsRaw = this.memoryDb
      .prepare(
        `SELECT doc_id, rel_path, title, current_version, presence, ai_visible, updated_at
         FROM vault_doc
         WHERE presence <> 'missing'
         ORDER BY updated_at DESC`,
      )
      .all();

    const docInfoById = new Map<
      string,
      {
        readonly docId: string;
        readonly relPath: string;
        readonly title: string;
        readonly aiVisible: boolean;
        readonly updatedAt: string;
      }
    >();
    for (const d of vaultDocsRaw) {
      const docId = String(d.doc_id);
      docInfoById.set(docId, {
        docId,
        relPath: String(d.rel_path),
        title: String(d.title || d.rel_path),
        aiVisible: Number(d.ai_visible ?? 1) === 1,
        updatedAt: String(d.updated_at ?? ""),
      });
    }

    const vaultMetaById = new Map<string, { readonly category: string; readonly summary: string }>();
    for (const m of this.controlDb.prepare("SELECT doc_id, category, summary FROM sf_vault_doc_meta").all()) {
      vaultMetaById.set(String(m.doc_id), {
        category: String(m.category ?? "").trim(),
        summary: String(m.summary ?? "").trim(),
      });
    }

    const vaultTagsByDocId = new Map<string, string[]>();
    const humanTagFreq = new Map<string, number>();
    let humanTotalTags = 0;
    try {
      const tagRows = this.memoryDb
        .prepare("SELECT doc_id, tag FROM vault_tag ORDER BY CASE source WHEN 'frontmatter' THEN 0 ELSE 1 END, tag ASC")
        .all();
      humanTotalTags = tagRows.length;
      for (const tr of tagRows) {
        const docId = String(tr.doc_id);
        const tag = String(tr.tag);
        const list = vaultTagsByDocId.get(docId) ?? [];
        list.push(tag);
        vaultTagsByDocId.set(docId, list);
        humanTagFreq.set(tag, (humanTagFreq.get(tag) ?? 0) + 1);
      }
    } catch {
      // Ignore if pre-v5 memory DB
    }

    const vaultLinksRaw = this.memoryDb
      .prepare(
        `SELECT l.link_id, l.doc_id, l.resolved_doc_id
         FROM vault_link l
         JOIN vault_doc d ON d.doc_id = l.doc_id
         JOIN vault_version v ON v.version_id = l.version_id AND v.version = d.current_version
         WHERE l.resolution = 'resolved' AND l.resolved_doc_id IS NOT NULL`,
      )
      .all();

    const humanAdj = new Map<string, Set<string>>();
    const humanEdgesAll: Array<{ readonly id: string; readonly from: string; readonly to: string }> = [];
    const seenHumanEdgePair = new Set<string>();
    for (const l of vaultLinksRaw) {
      const from = String(l.doc_id);
      const to = String(l.resolved_doc_id);
      if (from === to || !docInfoById.has(from) || !docInfoById.has(to)) continue;
      const pairKey = `${from}\0${to}`;
      if (seenHumanEdgePair.has(pairKey)) continue;
      seenHumanEdgePair.add(pairKey);
      humanEdgesAll.push({ id: String(l.link_id), from, to });
      if (!humanAdj.has(from)) humanAdj.set(from, new Set());
      if (!humanAdj.has(to)) humanAdj.set(to, new Set());
      humanAdj.get(from)!.add(to);
      humanAdj.get(to)!.add(from);
    }

    const humanDegreeOf = (id: string): number => humanAdj.get(id)?.size ?? 0;
    const allHumanDocIdsSorted = [...docInfoById.keys()].sort(
      (a, b) => humanDegreeOf(b) - humanDegreeOf(a) || a.localeCompare(b),
    );

    const humanHopById = new Map<string, number>();
    let humanTruncated = false;
    if (allHumanDocIdsSorted.length > 0) {
      if (humanDepth === "all" && !humanFocusId) {
        const picked = allHumanDocIdsSorted.slice(0, maxNodes);
        humanTruncated = allHumanDocIdsSorted.length > maxNodes;
        for (const id of picked) humanHopById.set(id, 0);
      } else {
        const maxHops = humanDepth === "all" ? 16 : humanDepth;
        const seeds = humanFocusId && docInfoById.has(humanFocusId)
          ? [humanFocusId]
          : allHumanDocIdsSorted.slice(0, Math.min(allHumanDocIdsSorted.length, Math.max(5, Math.min(12, Math.floor(maxNodes / 8)))));
        const queue: Array<{ readonly id: string; readonly hop: number }> = [];
        for (const s of seeds) {
          if (humanHopById.size >= maxNodes) {
            humanTruncated = true;
            break;
          }
          if (!humanHopById.has(s)) {
            humanHopById.set(s, 0);
            queue.push({ id: s, hop: 0 });
          }
        }
        let qHead = 0;
        while (qHead < queue.length) {
          const cur = queue[qHead++]!;
          if (cur.hop >= maxHops) continue;
          const neighbors = [...(humanAdj.get(cur.id) ?? [])].sort(
            (a, b) => humanDegreeOf(b) - humanDegreeOf(a) || a.localeCompare(b),
          );
          for (const nb of neighbors) {
            if (humanHopById.has(nb)) continue;
            if (humanHopById.size >= maxNodes) {
              humanTruncated = true;
              break;
            }
            humanHopById.set(nb, cur.hop + 1);
            queue.push({ id: nb, hop: cur.hop + 1 });
          }
          if (humanTruncated) break;
        }
      }
    }

    const humanNodes: BrainGraphNode[] = [...humanHopById.entries()]
      .map(([id, hop]) => {
        const info = docInfoById.get(id)!;
        const tags = vaultTagsByDocId.get(id) ?? [];
        const meta = vaultMetaById.get(id);
        const colorTag = tags[0] || meta?.category || "未分类";
        return {
          id,
          label: info.title,
          kind: "vault_doc" as const,
          groupKey: colorTag,
          colorTag,
          degree: humanDegreeOf(id),
          hop,
          meta: {
            relPath: info.relPath,
            category: meta?.category || "未分类",
            tags,
            aiVisible: info.aiVisible,
          },
        };
      })
      .sort((a, b) => a.hop - b.hop || b.degree - a.degree || a.id.localeCompare(b.id));

    const humanEdges: BrainGraphEdge[] = humanEdgesAll
      .filter((e) => humanHopById.has(e.from) && humanHopById.has(e.to))
      .map((e) => ({
        id: e.id,
        from: e.from,
        to: e.to,
        rel: "wikilink",
        weight: 1,
        dashed: false,
      }));

    const humanAvailableTags = [...humanTagFreq.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 40)
      .map(([tag]) => tag);

    // ── Right Brain: AI Functions + Memories + mem_links + Dashed Weak Edges ─
    const fnRows = this.controlDb
      .prepare(
        `SELECT function_id, slug, name, summary, level, status, covers_json, origin_role_key, current_revision_id
         FROM sf_functions
         WHERE status <> 'retired'
         ORDER BY CASE status WHEN 'published' THEN 0 WHEN 'review' THEN 1 WHEN 'draft' THEN 2 WHEN 'blocked' THEN 3 ELSE 4 END,
                  updated_at DESC`,
      )
      .all();

    const fnInfoById = new Map<
      string,
      {
        readonly functionId: string;
        readonly slug: string;
        readonly name: string;
        readonly summary: string;
        readonly level: string;
        readonly status: string;
        readonly covers: readonly string[];
        readonly originRoleKey: string | null;
      }
    >();
    let aiPublishedFunctions = 0;
    for (const f of fnRows) {
      const fnId = String(f.function_id);
      const status = String(f.status);
      if (status === "published") aiPublishedFunctions += 1;
      fnInfoById.set(fnId, {
        functionId: fnId,
        slug: String(f.slug),
        name: String(f.name),
        summary: String(f.summary ?? ""),
        level: String(f.level ?? "L2"),
        status,
        covers: parseJsonSafe<string[]>(f.covers_json, []),
        originRoleKey: strOrNull(f.origin_role_key),
      });
    }

    const mountedBotsByFnId = new Map<string, Set<string>>();
    for (const bf of this.controlDb
      .prepare("SELECT bot_id, function_id FROM sf_bot_functions WHERE unmounted_at IS NULL")
      .all()) {
      const fnId = String(bf.function_id);
      if (!fnInfoById.has(fnId)) continue;
      if (!mountedBotsByFnId.has(fnId)) mountedBotsByFnId.set(fnId, new Set());
      mountedBotsByFnId.get(fnId)!.add(String(bf.bot_id));
    }

    const explicitMemIdsByFnId = new Map<string, Set<string>>();
    for (const rev of this.controlDb
      .prepare("SELECT function_id, mem_entry_id, context_json FROM sf_function_revisions")
      .all()) {
      const fnId = String(rev.function_id);
      if (!fnInfoById.has(fnId)) continue;
      const set = explicitMemIdsByFnId.get(fnId) ?? new Set<string>();
      const mid = strOrNull(rev.mem_entry_id);
      if (mid) set.add(mid);
      const ctx = parseJsonSafe<Record<string, unknown>>(rev.context_json, {});
      if (Array.isArray(ctx.memEntryIds)) {
        for (const item of ctx.memEntryIds) {
          const clean = String(item ?? "").trim();
          if (clean) set.add(clean);
        }
      }
      if (set.size > 0) explicitMemIdsByFnId.set(fnId, set);
    }

    // v2.6: never pull the full `body` column here. Only the first 160 chars ever feed the token
    // index, and the remaining 85%+ of the JSON payload was pure SQLite->JS string copying
    // (34.6 ms of the 520 ms cold request).
    // v2.7 (W3.3b): `source_refs_json` is sliced to 200 bytes — just enough to spot a legacy
    // `fish:` prefix, without reintroducing the full-payload copy this pass removed.
    const memRows = this.memoryDb
      .prepare(
        `SELECT entry_id, scope_kind, scope_id, kind, title, SUBSTR(body, 1, 160) AS body_head,
                tags_json, ai_visible, decay_class, status, updated_at,
                SUBSTR(source_refs_json, 1, 200) AS source_refs_head
         FROM mem_entries
         WHERE status = 'active'
         ORDER BY updated_at DESC`,
      )
      .all();

    const memInfoById = new Map<
      string,
      {
        readonly entryId: string;
        readonly scopeKind: string;
        readonly scopeId: string;
        readonly kind: string;
        readonly title: string;
        readonly bodyHead: string;
        readonly tags: readonly string[];
        readonly aiVisible: boolean;
        readonly decayClass: string;
        readonly tokenSet: Set<string>;
        readonly legacyFishSource: boolean;
      }
    >();
    const aiTagFreq = new Map<string, number>();
    // v2.6 inverted indexes replacing the old `O(functions × memories)` nested scans:
    //  - `memTokenIndex`      : token -> entry ids (replaces 273,760 set intersections, 36.7 ms)
    //  - `roleScopedEntryIds` : lower-cased role scope id -> entry ids (exact-match lookup)
    //  - `memOrderById`       : insertion order, so accelerated paths keep the original edge order
    const memTokenIndex = new Map<string, string[]>();
    const roleScopedEntryIds = new Map<string, string[]>();
    const memOrderById = new Map<string, number>();
    let memOrder = 0;
    for (const m of memRows) {
      const entryId = String(m.entry_id);
      const tags = parseJsonSafe<string[]>(m.tags_json, []);
      for (const t of tags) {
        const clean = t.trim();
        if (clean) aiTagFreq.set(clean, (aiTagFreq.get(clean) ?? 0) + 1);
      }
      const title = String(m.title ?? "");
      const bodyHead = String(m.body_head ?? "");
      const scopeKind = String(m.scope_kind);
      const scopeId = String(m.scope_id);
      const legacyFishSource = /fish:/.test(String(m.source_refs_head ?? ""));
      const tokenSet = new Set(tokenize(`${title} ${tags.join(" ")} ${bodyHead}`));
      memOrderById.set(entryId, memOrder);
      memOrder += 1;
      if (scopeKind === "role") {
        const roleKey = scopeId.trim().toLowerCase();
        if (roleKey.length > 0) {
          const bucket = roleScopedEntryIds.get(roleKey);
          if (bucket) bucket.push(entryId);
          else roleScopedEntryIds.set(roleKey, [entryId]);
        }
      }
      for (const token of tokenSet) {
        const bucket = memTokenIndex.get(token);
        if (bucket) bucket.push(entryId);
        else memTokenIndex.set(token, [entryId]);
      }
      memInfoById.set(entryId, {
        entryId,
        scopeKind,
        scopeId,
        kind: String(m.kind),
        title,
        bodyHead,
        tags,
        aiVisible: Number(m.ai_visible ?? 1) === 1,
        decayClass: String(m.decay_class ?? "slow"),
        tokenSet,
        legacyFishSource,
      });
    }

    const memLinksRaw = this.memoryDb
      .prepare("SELECT link_id, from_entry_id, to_entry_id, rel, weight FROM mem_links")
      .all();

    const aiEdgesAll: BrainGraphEdge[] = [];
    const aiAdj = new Map<string, Set<string>>();
    const aiEdgeKeySet = new Set<string>();
    const addAiEdge = (edge: BrainGraphEdge): void => {
      const key = `${edge.from}\0${edge.to}\0${edge.rel}`;
      if (aiEdgeKeySet.has(key)) return;
      aiEdgeKeySet.add(key);
      aiEdgesAll.push(edge);
      if (!aiAdj.has(edge.from)) aiAdj.set(edge.from, new Set());
      if (!aiAdj.has(edge.to)) aiAdj.set(edge.to, new Set());
      aiAdj.get(edge.from)!.add(edge.to);
      aiAdj.get(edge.to)!.add(edge.from);
    };

    // 1) Memory <-> Memory edges from `mem_links`
    for (const ml of memLinksRaw) {
      const from = String(ml.from_entry_id);
      const to = String(ml.to_entry_id);
      if (from === to || !memInfoById.has(from) || !memInfoById.has(to)) continue;
      addAiEdge({
        id: String(ml.link_id),
        from,
        to,
        rel: String(ml.rel),
        weight: Number(ml.weight ?? 1.0),
        dashed: false,
      });
    }

    // 2) Function <-> Memory edges (explicit revision refs > role scope match > covers keyword fallback)
    const fnCoverTokensById = new Map<string, Set<string>>();
    for (const fn of fnInfoById.values()) {
      const fnToks = new Set(tokenize(`${fn.name} ${fn.slug} ${fn.covers.join(" ")}`));
      fnCoverTokensById.set(fn.functionId, fnToks);

      const linkedMemIds = new Set<string>();
      for (const mid of explicitMemIdsByFnId.get(fn.functionId) ?? []) {
        if (memInfoById.has(mid)) {
          linkedMemIds.add(mid);
          addAiEdge({
            id: `fn_mem_ref:${fn.functionId}:${mid}`,
            from: fn.functionId,
            to: mid,
            rel: "derived_from",
            weight: 1.0,
            dashed: false,
          });
        }
      }

      // Role scope matches (`scope_kind = 'role'` matching slug / functionId / originRoleKey)
      const roleAliases = new Set(
        [fn.slug, fn.functionId, fn.originRoleKey ?? ""].map((s) => s.trim().toLowerCase()).filter(Boolean),
      );
      // v2.6: exact-match role lookup instead of scanning every memory per function.
      const roleCandidates: string[] = [];
      const seenRoleCandidate = new Set<string>();
      for (const alias of roleAliases) {
        for (const candidateId of roleScopedEntryIds.get(alias) ?? []) {
          if (seenRoleCandidate.has(candidateId)) continue;
          seenRoleCandidate.add(candidateId);
          roleCandidates.push(candidateId);
        }
      }
      roleCandidates.sort(
        (a, b) => (memOrderById.get(a) ?? 0) - (memOrderById.get(b) ?? 0),
      );
      for (const candidateId of roleCandidates) {
        if (linkedMemIds.has(candidateId)) continue;
        linkedMemIds.add(candidateId);
        addAiEdge({
          id: `fn_mem_scope:${fn.functionId}:${candidateId}`,
          from: fn.functionId,
          to: candidateId,
          rel: "function_memory",
          weight: 0.85,
          dashed: false,
        });
      }

      // Keyword fallback on `covers_json` when explicit/role links are sparse (< 6)
      if (linkedMemIds.size < 6 && fnToks.size > 0) {
        // v2.6: accumulate per-entry hit counts from the inverted token index — the previous
        // implementation intersected every function's token set with every memory's token set
        // (O(F × M), 273,760 comparisons).
        const hitsByEntryId = new Map<string, number>();
        for (const token of fnToks) {
          for (const candidateId of memTokenIndex.get(token) ?? []) {
            if (linkedMemIds.has(candidateId)) continue;
            hitsByEntryId.set(candidateId, (hitsByEntryId.get(candidateId) ?? 0) + 1);
          }
        }
        const candidates: Array<{ readonly entryId: string; readonly score: number }> = [];
        for (const [candidateId, hits] of hitsByEntryId) {
          if (hits >= 2) {
            const score = hits / Math.max(2, Math.min(fnToks.size, 8));
            candidates.push({ entryId: candidateId, score });
          }
        }
        candidates.sort((a, b) => b.score - a.score || a.entryId.localeCompare(b.entryId));
        for (const c of candidates.slice(0, 6 - linkedMemIds.size)) {
          linkedMemIds.add(c.entryId);
          addAiEdge({
            id: `fn_mem_cov:${fn.functionId}:${c.entryId}`,
            from: fn.functionId,
            to: c.entryId,
            rel: "covers_match",
            weight: Number(Math.min(0.8, 0.35 + c.score * 0.45).toFixed(3)),
            dashed: false,
          });
        }
      }
    }

    // 3) Function <-> Function dashed weak structural edges (shared mounted `bot_id` + `covers_json` overlap)
    const fnList = [...fnInfoById.values()];
    for (let i = 0; i < fnList.length; i += 1) {
      const a = fnList[i]!;
      const botsA = mountedBotsByFnId.get(a.functionId) ?? new Set<string>();
      const toksA = fnCoverTokensById.get(a.functionId) ?? new Set<string>();
      for (let j = i + 1; j < fnList.length; j += 1) {
        const b = fnList[j]!;
        const botsB = mountedBotsByFnId.get(b.functionId) ?? new Set<string>();
        const toksB = fnCoverTokensById.get(b.functionId) ?? new Set<string>();
        let sharedBots = 0;
        for (const bid of botsA) {
          if (botsB.has(bid)) sharedBots += 1;
        }
        let sharedToks = 0;
        for (const t of toksA) {
          if (toksB.has(t)) sharedToks += 1;
        }
        const denom = Math.max(1, Math.min(toksA.size, toksB.size));
        const coverRatio = sharedToks / denom;
        if (sharedBots > 0 || (sharedToks >= 2 && coverRatio >= 0.15)) {
          const weight = Number(Math.min(0.75, sharedBots * 0.25 + coverRatio * 0.4).toFixed(3));
          addAiEdge({
            id: `fn_weak:${a.functionId}:${b.functionId}`,
            from: a.functionId,
            to: b.functionId,
            rel: "shared_structure",
            weight: Math.max(0.15, weight),
            dashed: true,
          });
        }
      }
    }

    const aiDegreeOf = (id: string): number => aiAdj.get(id)?.size ?? 0;
    const aiHopById = new Map<string, number>();
    let aiTruncated = false;

    const aiSeedIds: string[] = [];
    if (aiFocusId && (fnInfoById.has(aiFocusId) || memInfoById.has(aiFocusId))) {
      aiSeedIds.push(aiFocusId);
    } else if (fnList.length > 0) {
      // Anchor on active functions (published prioritized)
      for (const fn of fnList) aiSeedIds.push(fn.functionId);
    } else {
      // Fallback when 0 functions exist: anchor on top-degree memories
      const topMems = [...memInfoById.keys()]
        .sort((a, b) => aiDegreeOf(b) - aiDegreeOf(a) || a.localeCompare(b))
        .slice(0, Math.min(12, maxNodes));
      aiSeedIds.push(...topMems);
    }

    const aiMaxHops = aiDepth === "all" ? 16 : aiDepth;
    const aiQueue: Array<{ readonly id: string; readonly hop: number }> = [];
    for (const s of aiSeedIds) {
      if (aiHopById.size >= maxNodes) {
        aiTruncated = true;
        break;
      }
      if (!aiHopById.has(s)) {
        aiHopById.set(s, 0);
        aiQueue.push({ id: s, hop: 0 });
      }
    }
    let aiQHead = 0;
    while (aiQHead < aiQueue.length) {
      const cur = aiQueue[aiQHead++]!;
      if (cur.hop >= aiMaxHops) continue;
      const neighbors = [...(aiAdj.get(cur.id) ?? [])].sort(
        (a, b) => aiDegreeOf(b) - aiDegreeOf(a) || a.localeCompare(b),
      );
      for (const nb of neighbors) {
        if (aiHopById.has(nb)) continue;
        if (aiHopById.size >= maxNodes) {
          aiTruncated = true;
          break;
        }
        aiHopById.set(nb, cur.hop + 1);
        aiQueue.push({ id: nb, hop: cur.hop + 1 });
      }
      if (aiTruncated) break;
    }

    // In `aiDepth === "all"` mode without focus, include unlinked high-degree memories up to `maxNodes`
    if (aiDepth === "all" && !aiFocusId && aiHopById.size < maxNodes) {
      const remainingMems = [...memInfoById.keys()]
        .filter((id) => !aiHopById.has(id))
        .sort((a, b) => aiDegreeOf(b) - aiDegreeOf(a) || a.localeCompare(b));
      for (const mid of remainingMems) {
        if (aiHopById.size >= maxNodes) {
          aiTruncated = true;
          break;
        }
        aiHopById.set(mid, 3);
      }
    }

    const aiTotalNodesInDb = fnInfoById.size + memInfoById.size;
    if (aiHopById.size < aiTotalNodesInDb && aiDepth === "all" && !aiFocusId) {
      aiTruncated = true;
    }

    const aiNodes: BrainGraphNode[] = [...aiHopById.entries()]
      .map(([id, hop]) => {
        const fn = fnInfoById.get(id);
        if (fn) {
          const colorTag = fn.status === "published" ? "已发布职能" : `职能:${fn.status}`;
          return {
            id,
            label: fn.name,
            kind: "function" as const,
            groupKey: fn.slug,
            colorTag,
            degree: aiDegreeOf(id),
            hop,
            meta: {
              slug: fn.slug,
              status: fn.status,
              level: fn.level,
              covers: fn.covers,
              mountedBots: [...(mountedBotsByFnId.get(id) ?? [])],
            },
          };
        }
        const m = memInfoById.get(id)!;
        const colorTag = m.tags[0] || m.kind;
        return {
          id,
          label: m.title,
          kind: "memory" as const,
          groupKey: `${m.scopeKind}:${m.scopeId}`,
          colorTag,
          degree: aiDegreeOf(id),
          hop,
          meta: {
            kind: m.kind,
            scopeKind: m.scopeKind,
            scopeId: m.scopeId,
            tags: m.tags,
            decayClass: m.decayClass,
            aiVisible: m.aiVisible,
            // Phase v2.7 (W3.3b): the fish life-system is retired, so an `fish:<code>` source ref
            // can never be resolved to a real upstream node. Surface it instead of silently
            // rendering the node as "no provenance".
            ...(m.legacyFishSource ? { provenanceUnavailable: "legacy_fish_source" } : {}),
          },
        };
      })
      .sort((a, b) => a.hop - b.hop || b.degree - a.degree || a.id.localeCompare(b.id));

    const aiEdges: BrainGraphEdge[] = aiEdgesAll.filter(
      (e) => aiHopById.has(e.from) && aiHopById.has(e.to),
    );

    const aiAvailableTags = [
      ...[...aiTagFreq.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 32)
        .map(([tag]) => tag),
      ...["rule", "lesson", "procedure", "preference", "identity", "artifact", "fact", "episode"].filter(
        (k) => !aiTagFreq.has(k),
      ),
    ];

    return {
      human: {
        nodes: humanNodes,
        edges: humanEdges,
        availableTags: humanAvailableTags,
        depth: humanDepth,
        totalNodesInDb: docInfoById.size,
        truncated: humanTruncated,
      },
      ai: {
        nodes: aiNodes,
        edges: aiEdges,
        availableTags: aiAvailableTags,
        depth: aiDepth,
        totalNodesInDb: aiTotalNodesInDb,
        truncated: aiTruncated,
      },
      stats: {
        humanTotalDocs: docInfoById.size,
        humanTotalLinks: humanEdgesAll.length,
        humanTotalTags,
        aiTotalFunctions: fnInfoById.size,
        aiPublishedFunctions,
        aiTotalMemories: memInfoById.size,
        aiTotalLinks: memLinksRaw.length,
      },
    };
  }

  // ── InjectAssembler (KV-Cache Safe) + mem_access Logging ─────────────────

  assembleInjectContext(params: {
    readonly botId: string;
    readonly projectId?: string | null;
    readonly sessionUid?: string | null;
    readonly query?: string;
    readonly maxMemories?: number;
    readonly mode?: InjectContextMode;
    /** Set to `false` for pure read-only preview (skips `mem_access` insert & `access_count` increment). Default `true`. */
    readonly recordAccess?: boolean;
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

    type RankedInjectCandidate = {
      readonly item: SelectedInjectMemory;
      readonly score: number;
      readonly updatedAt: string;
      readonly bucket: InjectScopeBucket;
    };
    type ScopeBucketFilter = { readonly whereSql: string; readonly params: readonly unknown[] };

    // Unified SQL scope pushdown for both `bot-only` and `full` modes (empty & non-empty query).
    // BUG-R10: a single `ORDER BY scope ... LIMIT maxMem` let a BOT with >= maxMem own memories
    // starve project/session scopes completely. Query each allowed scope bucket separately with
    // the same active/ai_visible pushdown, then split the one bounded budget fairly in JS.
    const bucketFilters: Partial<Record<InjectScopeBucket, ScopeBucketFilter>> = {
      bot: {
        whereSql: "e.status = 'active' AND e.ai_visible = 1 AND e.scope_kind = 'bot' AND e.scope_id = ?",
        params: [params.botId],
      },
    };
    const activeScopes: InjectScopeBucket[] = ["bot"];
    if (mode !== "bot-only") {
      if (cleanSessionUid.length > 0) {
        activeScopes.push("session");
        bucketFilters.session = {
          whereSql: "e.status = 'active' AND e.ai_visible = 1 AND e.scope_kind = 'session' AND e.scope_id = ?",
          params: [cleanSessionUid],
        };
      }
      if (projectScopeIds.size > 0) {
        const ids = [...projectScopeIds];
        const placeholders = ids.map(() => "?").join(", ");
        activeScopes.push("project");
        bucketFilters.project = {
          whereSql: `e.status = 'active' AND e.ai_visible = 1 AND e.scope_kind = 'project' AND e.scope_id IN (${placeholders})`,
          params: ids,
        };
      }
    }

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

    const emptyCandidateBuckets = (): Record<InjectScopeBucket, RankedInjectCandidate[]> => ({
      bot: [],
      session: [],
      project: [],
    });

    const orderSelected = (
      candidates: Readonly<Record<InjectScopeBucket, readonly RankedInjectCandidate[]>>,
      scoreRanked: boolean,
    ): SelectedInjectMemory[] => {
      const availability: Record<InjectScopeBucket, number> = {
        bot: candidates.bot.length,
        session: candidates.session.length,
        project: candidates.project.length,
      };
      const quota = allocateInjectQuota(maxMem, activeScopes, availability);
      const chosen: RankedInjectCandidate[] = [];
      for (const bucket of ["bot", "session", "project"] as const) {
        if (!activeScopes.includes(bucket)) continue;
        chosen.push(...candidates[bucket].slice(0, quota[bucket]));
      }
      const bucketOrder: Record<InjectScopeBucket, number> = { bot: 0, session: 1, project: 2 };
      chosen.sort((a, b) =>
        scoreRanked
          ? b.score - a.score
            || b.updatedAt.localeCompare(a.updatedAt)
            || a.item.entryId.localeCompare(b.item.entryId)
          : bucketOrder[a.bucket] - bucketOrder[b.bucket]
            || b.updatedAt.localeCompare(a.updatedAt)
            || a.item.entryId.localeCompare(b.item.entryId),
      );
      return chosen.slice(0, maxMem).map((candidate) => candidate.item);
    };

    if (trimmedQuery.length > 0) {
      const plan = buildMatchPlan(trimmedQuery);
      if (plan.ok && !plan.empty && plan.matchExpr) {
        const ftsLimit = Math.max(maxMem * 4, 20);
        const ftsCandidates = emptyCandidateBuckets();
        for (const bucket of activeScopes) {
          const filter = bucketFilters[bucket];
          if (!filter) continue;
          const memUnion = this.queryMemoryFtsUnion(
            plan,
            filter.whereSql,
            [...filter.params],
            ftsLimit,
            {
              filterRow: (r) =>
                String(r.scope_kind) === bucket && isAllowedInScope(String(r.scope_kind), String(r.scope_id)),
            },
          );
          ftsCandidates[bucket] = memUnion.entries
            .map((e) => ({ item: toSelectedMemory(e.row), score: e.score, updatedAt: e.updatedAt, bucket }))
            .sort(
              (a, b) =>
                b.score - a.score
                || b.updatedAt.localeCompare(a.updatedAt)
                || a.item.entryId.localeCompare(b.item.entryId),
            )
            .slice(0, maxMem);
        }
        selectedMemories = orderSelected(ftsCandidates, true);
      }

      // Scoped SQL LIKE fallback when FTS yields 0 hits across eligible scopes
      // (strictly bounded & scope-pushed-down).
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
          const likeCandidates = emptyCandidateBuckets();
          for (const bucket of activeScopes) {
            const filter = bucketFilters[bucket];
            if (!filter) continue;
            const likeRows = this.memoryDb
              .prepare(
                `SELECT e.entry_id, e.kind, e.title, e.body, e.scope_kind, e.scope_id, e.updated_at
                 FROM mem_entries e
                 WHERE ${filter.whereSql}
                   AND (${likeConds.join(" AND ")})
                 ORDER BY e.updated_at DESC, e.entry_id ASC
                 LIMIT ?`,
              )
              .all(...filter.params, ...likeParams, maxMem);
            likeCandidates[bucket] = likeRows
              .filter(
                (r) => String(r.scope_kind) === bucket && isAllowedInScope(String(r.scope_kind), String(r.scope_id)),
              )
              .slice(0, maxMem)
              .map((r) => ({
                item: toSelectedMemory(r),
                score: 0,
                updatedAt: String(r.updated_at ?? ""),
                bucket,
              }));
          }
          selectedMemories = orderSelected(likeCandidates, false);
        }
      }
    } else {
      // Never degrade to global recent-5 dump! Strictly scope to (botId | sessionUid | projectId/key)
      const recentCandidates = emptyCandidateBuckets();
      for (const bucket of activeScopes) {
        const filter = bucketFilters[bucket];
        if (!filter) continue;
        const rows = this.memoryDb
          .prepare(
            `SELECT e.entry_id, e.kind, e.title, e.body, e.scope_kind, e.scope_id, e.updated_at
             FROM mem_entries e
             WHERE ${filter.whereSql}
             ORDER BY e.updated_at DESC, e.entry_id ASC
             LIMIT ?`,
          )
          .all(...filter.params, maxMem);
        recentCandidates[bucket] = rows
          .filter(
            (r) => String(r.scope_kind) === bucket && isAllowedInScope(String(r.scope_kind), String(r.scope_id)),
          )
          .slice(0, maxMem)
          .map((r) => ({
            item: toSelectedMemory(r),
            score: 0,
            updatedAt: String(r.updated_at ?? ""),
            bucket,
          }));
      }
      selectedMemories = orderSelected(recentCandidates, false);
    }

    // Log mem_access ('inject') & increment access_count inside one atomic transaction (unless pure preview)
    const now = nowIso();
    const traceId = nextId("trace");
    if (params.recordAccess !== false && selectedMemories.length > 0) {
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
          this.bumpMemoryUtilityInTx(m.entryId, now);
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
