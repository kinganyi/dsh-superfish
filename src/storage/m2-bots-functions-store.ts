/**
 * M2 Storage Delegate — BOT Registry, Versions, Single-Writer, avoid_frozen,
 * Function Registry, Revisions, Steps, Cases, Circuit-Breaker & Mounts.
 *
 * Single-Writer (`sf_bot_writers`) Scope Boundary (v2.4):
 * `sf_bot_writers` ONLY protects whole-package overwrite mutations on a BOT:
 *   - BOT persona / red-line (`avoid`) edits & BOT version switches;
 *   - Function mount / unmount mutations;
 *   - Flagship main-brain BOT switches.
 * Memory writes (`mem_entries`) are append-only + content-hash deduplicated and
 * MUST NOT acquire or check `sf_bot_writers`.
 */
import {
  CIRCUIT_BREAKER_THRESHOLD,
  computeRevisionBodyHash,
  computeStepsHash,
  normalizeSkillSlug,
  type BotDetailView,
  type BotVersionView,
  type BotWriterView,
  type FunctionBriefView,
  type FunctionCaseKind,
  type FunctionCaseSource,
  type FunctionCaseView,
  type FunctionDetailView,
  type FunctionLevel,
  type FunctionPackage,
  type FunctionStatus,
  type FunctionStepDraft,
  type FunctionStepView,
} from "../domain/bots-functions.ts";
import { nextId, nowIso } from "../domain/ids.ts";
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

export interface CreateBotInput {
  readonly name: string;
  readonly scopeKind?: "project" | "org";
  readonly scopeId?: string;
  readonly roleKey?: string | null;
  readonly personaRef?: string | null;
  readonly whenText?: string;
  readonly expectedText?: string;
  readonly avoidText?: string;
  readonly promptContent?: string;
  readonly owner?: string | null;
}

export interface UpdateBotVersionInput {
  readonly whenText?: string;
  readonly expectedText?: string;
  readonly avoidText?: string;
  readonly promptContent?: string;
  readonly personaRef?: string | null;
}

export interface CreateFunctionInput {
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level?: FunctionLevel;
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
  readonly body?: string;
  readonly steps?: readonly FunctionStepDraft[];
  readonly status?: FunctionStatus;
  readonly ownerBotId?: string | null;
}

export interface AddFunctionCaseInput {
  readonly kind: FunctionCaseKind;
  readonly sourceKind: FunctionCaseSource;
  readonly sourceRef?: string;
  readonly title: string;
  readonly input?: Record<string, unknown>;
  readonly expectedBehavior: string;
  readonly avoidBehavior?: string;
}

interface FunctionBriefStatsBatch {
  readonly stepCountByRevId: Map<string, number>;
  readonly caseCountByFnId: Map<string, number>;
  readonly mountedBotCountByFnId: Map<string, number>;
  readonly totalMountedEverByFnId: Map<string, number>;
  readonly unmountCountByFnId: Map<string, number>;
  readonly execStatsByFnId: Map<string, { readonly executionCount: number; readonly successCount: number }>;
}

interface BotListBatchContext {
  readonly versionsByBotId: Map<string, Record<string, unknown>[]>;
  readonly docPathById: Map<string, string>;
  readonly activeWriterByBotId: Map<string, BotWriterView>;
  readonly mountedFunctionsByBotId: Map<string, Record<string, unknown>[]>;
  readonly fnStats: FunctionBriefStatsBatch;
}

export class M2BotsFunctionsStore {
  private readonly db: SqlDatabase;
  private readonly files: VersionedFileStore;

  constructor(db: SqlDatabase, files: VersionedFileStore) {
    this.db = db;
    this.files = files;
  }

  // ── BOT Queries & Mutations ────────────────────────────────────────────────

  private loadFunctionBriefStatsBatch(): FunctionBriefStatsBatch {
    const stepCountByRevId = new Map<string, number>();
    for (const r of this.db.prepare("SELECT revision_id, count(*) AS n FROM sf_function_steps GROUP BY revision_id").all()) {
      stepCountByRevId.set(String(r.revision_id), Number(r.n ?? 0));
    }

    const caseCountByFnId = new Map<string, number>();
    for (const r of this.db.prepare("SELECT function_id, count(*) AS n FROM sf_function_cases WHERE status = 'active' GROUP BY function_id").all()) {
      caseCountByFnId.set(String(r.function_id), Number(r.n ?? 0));
    }

    const mountedBotCountByFnId = new Map<string, number>();
    const totalMountedEverByFnId = new Map<string, number>();
    const unmountCountByFnId = new Map<string, number>();
    for (const r of this.db
      .prepare(
        `SELECT function_id,
                count(DISTINCT CASE WHEN unmounted_at IS NULL THEN bot_id END) AS active_bots,
                count(DISTINCT bot_id) AS total_bots,
                sum(CASE WHEN unmounted_at IS NOT NULL THEN 1 ELSE 0 END) AS unmounts
         FROM sf_bot_functions
         GROUP BY function_id`,
      )
      .all()) {
      const fnId = String(r.function_id);
      mountedBotCountByFnId.set(fnId, Number(r.active_bots ?? 0));
      totalMountedEverByFnId.set(fnId, Number(r.total_bots ?? 0));
      unmountCountByFnId.set(fnId, Number(r.unmounts ?? 0));
    }

    const execStatsByFnId = new Map<string, { readonly executionCount: number; readonly successCount: number }>();
    for (const r of this.db
      .prepare(
        `SELECT function_id,
                count(*) AS exec_cnt,
                sum(CASE WHEN payload_json LIKE '%"outcome":"success"%' THEN 1 ELSE 0 END) AS ok_cnt
         FROM sf_function_ops
         WHERE op = 'circuit_break' OR (op = 'update' AND payload_json LIKE '%"outcome"%')
         GROUP BY function_id`,
      )
      .all()) {
      execStatsByFnId.set(String(r.function_id), {
        executionCount: Number(r.exec_cnt ?? 0),
        successCount: Number(r.ok_cnt ?? 0),
      });
    }

    return {
      stepCountByRevId,
      caseCountByFnId,
      mountedBotCountByFnId,
      totalMountedEverByFnId,
      unmountCountByFnId,
      execStatsByFnId,
    };
  }

  private loadBotListBatchContext(): BotListBatchContext {
    const versionsByBotId = new Map<string, Record<string, unknown>[]>();
    const promptDocIds = new Set<string>();
    for (const v of this.db.prepare("SELECT * FROM sf_bot_versions ORDER BY version DESC").all()) {
      const bid = String(v.bot_id);
      const arr = versionsByBotId.get(bid) ?? [];
      arr.push(v);
      versionsByBotId.set(bid, arr);
      const pid = strOrNull(v.prompt_doc_id);
      if (pid) promptDocIds.add(pid);
    }

    const docPathById = new Map<string, string>();
    if (promptDocIds.size > 0) {
      const ids = [...promptDocIds];
      const placeholders = ids.map(() => "?").join(", ");
      for (const d of this.db.prepare(`SELECT doc_id, path FROM sf_docs WHERE doc_id IN (${placeholders})`).all(...ids)) {
        docPathById.set(String(d.doc_id), String(d.path));
      }
    }

    const activeWriterByBotId = new Map<string, BotWriterView>();
    for (const r of this.db
      .prepare(
        `SELECT w.*, s.session_id AS host_session_id
         FROM sf_bot_writers w
         LEFT JOIN sf_sessions s ON s.session_uid = w.session_uid
         WHERE w.status = 'active'`,
      )
      .all()) {
      const botId = String(r.bot_id);
      if (!activeWriterByBotId.has(botId)) {
        activeWriterByBotId.set(botId, {
          writerId: String(r.writer_id),
          botId,
          sessionUid: String(r.session_uid),
          hostSessionId: strOrNull(r.host_session_id),
          status: String(r.status) as "active" | "transferred_out",
          acquiredAt: String(r.acquired_at),
          heartbeatAt: strOrNull(r.heartbeat_at),
          expiresAt: strOrNull(r.expires_at),
          releasedAt: strOrNull(r.released_at),
          releaseReason: strOrNull(r.release_reason),
        });
      }
    }

    const mountedFunctionsByBotId = new Map<string, Record<string, unknown>[]>();
    for (const f of this.db
      .prepare(
        `SELECT bf.bot_id AS mount_bot_id, f.*
         FROM sf_functions f
         JOIN sf_bot_functions bf ON bf.function_id = f.function_id
         WHERE bf.unmounted_at IS NULL
         ORDER BY f.name ASC`,
      )
      .all()) {
      const bid = String(f.mount_bot_id);
      const arr = mountedFunctionsByBotId.get(bid) ?? [];
      arr.push(f);
      mountedFunctionsByBotId.set(bid, arr);
    }

    return {
      versionsByBotId,
      docPathById,
      activeWriterByBotId,
      mountedFunctionsByBotId,
      fnStats: this.loadFunctionBriefStatsBatch(),
    };
  }

  private mapBotVersion(r: Record<string, unknown>, docPathById?: Map<string, string>): BotVersionView {
    const promptDocId = strOrNull(r.prompt_doc_id);
    let promptText = "";
    if (promptDocId) {
      const path = docPathById
        ? docPathById.get(promptDocId)
        : (() => {
            const docRow = this.db.prepare("SELECT path FROM sf_docs WHERE doc_id = ?").get(promptDocId);
            return docRow ? String(docRow.path) : undefined;
          })();
      if (path) promptText = this.files.readText(path) ?? "";
    }
    return {
      versionId: String(r.version_id),
      botId: String(r.bot_id),
      version: Number(r.version),
      promptDocId,
      promptText,
      whenText: String(r.when_text ?? ""),
      expectedText: String(r.expected_text ?? ""),
      avoidText: String(r.avoid_text ?? ""),
      avoidFrozen: Number(r.avoid_frozen) === 1,
      createdBy: String(r.created_by ?? "system"),
      createdAt: String(r.created_at),
    };
  }

  private getActiveWriter(botId: string): BotWriterView | null {
    const r = this.db
      .prepare(
        `SELECT w.*, s.session_id AS host_session_id
         FROM sf_bot_writers w
         LEFT JOIN sf_sessions s ON s.session_uid = w.session_uid
         WHERE w.bot_id = ? AND w.status = 'active' LIMIT 1`,
      )
      .get(botId);
    if (!r) return null;
    return {
      writerId: String(r.writer_id),
      botId: String(r.bot_id),
      sessionUid: String(r.session_uid),
      hostSessionId: strOrNull(r.host_session_id),
      status: String(r.status) as "active" | "transferred_out",
      acquiredAt: String(r.acquired_at),
      heartbeatAt: strOrNull(r.heartbeat_at),
      expiresAt: strOrNull(r.expires_at),
      releasedAt: strOrNull(r.released_at),
      releaseReason: strOrNull(r.release_reason),
    };
  }

  private mapFunctionBrief(r: Record<string, unknown>, stats?: FunctionBriefStatsBatch): FunctionBriefView {
    const fnId = String(r.function_id);
    const revId = strOrNull(r.current_revision_id);
    let stepCount: number;
    let caseCount: number;
    let mountedBotCount: number;
    let totalMountedEver: number;
    let unmountCount: number;
    let executionCount: number;
    let successCount: number;

    if (stats) {
      stepCount = revId ? (stats.stepCountByRevId.get(revId) ?? 0) : 0;
      caseCount = stats.caseCountByFnId.get(fnId) ?? 0;
      mountedBotCount = stats.mountedBotCountByFnId.get(fnId) ?? 0;
      totalMountedEver = stats.totalMountedEverByFnId.get(fnId) ?? 0;
      unmountCount = stats.unmountCountByFnId.get(fnId) ?? 0;
      const ex = stats.execStatsByFnId.get(fnId);
      executionCount = ex?.executionCount ?? 0;
      successCount = ex?.successCount ?? 0;
    } else {
      stepCount = revId
        ? Number(this.db.prepare("SELECT count(*) AS n FROM sf_function_steps WHERE revision_id = ?").get(revId)?.n ?? 0)
        : 0;
      caseCount = Number(
        this.db.prepare("SELECT count(*) AS n FROM sf_function_cases WHERE function_id = ? AND status = 'active'").get(fnId)?.n ?? 0,
      );
      mountedBotCount = Number(
        this.db.prepare("SELECT count(DISTINCT bot_id) AS n FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL").get(fnId)?.n ?? 0,
      );
      totalMountedEver = Number(
        this.db
          .prepare("SELECT count(DISTINCT bot_id) AS n FROM sf_bot_functions WHERE function_id = ?")
          .get(fnId)?.n ?? 0,
      );
      unmountCount = Number(
        this.db
          .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NOT NULL")
          .get(fnId)?.n ?? 0,
      );
      const execRows = this.db
        .prepare("SELECT op, payload_json FROM sf_function_ops WHERE function_id = ? AND (op = 'circuit_break' OR (op = 'update' AND payload_json LIKE '%\"outcome\"%'))")
        .all(fnId);
      executionCount = execRows.length;
      successCount = execRows.filter((er) => String(er.payload_json).includes('"outcome":"success"')).length;
    }

    return {
      functionId: fnId,
      slug: String(r.slug),
      name: String(r.name),
      summary: String(r.summary),
      level: String(r.level) as FunctionLevel,
      status: String(r.status) as FunctionStatus,
      revision: Number(r.revision),
      failureStreak: Number(r.failure_streak ?? 0),
      stepCount,
      caseCount,
      mountedBotCount,
      totalMountedEver,
      unmountCount,
      executionCount,
      successCount,
      updatedAt: String(r.updated_at),
    };
  }

  private buildBotDetail(r: Record<string, unknown>, batch?: BotListBatchContext): BotDetailView {
    const botId = String(r.bot_id);
    const activeVersion = Number(r.active_version ?? 1);
    let verRow: Record<string, unknown> | undefined;
    let mountedRows: Record<string, unknown>[];
    let activeWriter: BotWriterView | null;

    if (batch) {
      const botVersions = batch.versionsByBotId.get(botId) ?? [];
      verRow = botVersions.find((v) => Number(v.version) === activeVersion) ?? botVersions[0];
      mountedRows = batch.mountedFunctionsByBotId.get(botId) ?? [];
      activeWriter = batch.activeWriterByBotId.get(botId) ?? null;
    } else {
      verRow =
        this.db
          .prepare("SELECT * FROM sf_bot_versions WHERE bot_id = ? AND version = ?")
          .get(botId, activeVersion)
        ?? this.db
          .prepare("SELECT * FROM sf_bot_versions WHERE bot_id = ? ORDER BY version DESC LIMIT 1")
          .get(botId);

      mountedRows = this.db
        .prepare(
          `SELECT f.*
           FROM sf_functions f
           JOIN sf_bot_functions bf ON bf.function_id = f.function_id
           WHERE bf.bot_id = ? AND bf.unmounted_at IS NULL
           ORDER BY f.name ASC`,
        )
        .all(botId);
      activeWriter = this.getActiveWriter(botId);
    }

    return {
      botId,
      name: String(r.name),
      roleKey: strOrNull(r.role_key),
      scopeKind: String(r.scope_kind) as "project" | "org",
      scopeId: String(r.scope_id),
      personaRef: strOrNull(r.persona_ref),
      memoryScope: strOrNull(r.memory_scope),
      status: String(r.status) as "active" | "paused" | "retired",
      isFlagship: Number(r.is_flagship) === 1,
      activeVersion,
      avoidFrozen: Number(r.avoid_frozen) === 1,
      avoidFrozenAt: strOrNull(r.avoid_frozen_at),
      avoidFrozenBy: strOrNull(r.avoid_frozen_by),
      owner: strOrNull(r.owner),
      createdAt: String(r.created_at),
      lastSeenAt: strOrNull(r.last_seen_at),
      currentVersion: verRow ? this.mapBotVersion(verRow, batch?.docPathById) : null,
      activeWriter,
      mountedFunctions: mountedRows.map((f) => this.mapFunctionBrief(f, batch?.fnStats)),
    };
  }

  listBots(): readonly BotDetailView[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sf_bots
         ORDER BY is_flagship DESC, CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, created_at ASC`,
      )
      .all();
    if (rows.length === 0) return [];
    const batch = this.loadBotListBatchContext();
    return rows.map((r) => this.buildBotDetail(r, batch));
  }

  getBotDetail(botId: string): BotDetailView | null {
    const r = this.db.prepare("SELECT * FROM sf_bots WHERE bot_id = ?").get(botId);
    return r ? this.buildBotDetail(r) : null;
  }

  createBot(input: CreateBotInput, actorId: string): BotDetailView {
    const botId = nextId("bot");
    const now = nowIso();
    const scopeKind = input.scopeKind ?? "org";
    const scopeId = input.scopeId ?? "org:default";
    let promptDocId: string | null = null;

    inImmediateTx(this.db, () => {
      if (input.promptContent && input.promptContent.trim().length > 0) {
        const relPath = `docs/bots/${botId}/prompt.v1.md`;
        const written = this.files.write(relPath, input.promptContent);
        promptDocId = nextId("doc");
        this.db
          .prepare(
            `INSERT INTO sf_docs (doc_id, project_id, scope_kind, scope_id, path, title, kind, version, sha256, status, created_at, updated_at)
             VALUES (?, NULL, 'bot', ?, ?, ?, 'skill', 1, ?, 'active', ?, ?)`,
          )
          .run(promptDocId, botId, relPath, `${input.name.trim()} 人格提示词`, written.rawSha256, now, now);
      }

      this.db
        .prepare(
          `INSERT INTO sf_bots
           (bot_id, name, role_key, scope_kind, scope_id, persona_ref, memory_scope, status,
            is_flagship, active_version, avoid_frozen, created_by, created_at, owner)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 0, 1, 0, ?, ?, ?)`,
        )
        .run(
          botId,
          input.name.trim(),
          input.roleKey ?? null,
          scopeKind,
          scopeId,
          input.personaRef ?? null,
          `bot:${botId}`,
          actorId,
          now,
          input.owner ?? actorId,
        );

      this.db
        .prepare(
          `INSERT INTO sf_bot_versions
           (version_id, bot_id, version, prompt_doc_id, spec_json, when_text, expected_text, avoid_text, avoid_frozen, created_by, created_at)
           VALUES (?, ?, 1, ?, '{}', ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          nextId("botVersion"),
          botId,
          promptDocId,
          input.whenText ?? "",
          input.expectedText ?? "",
          input.avoidText ?? "",
          actorId,
          now,
        );
    });

    return this.getBotDetail(botId)!;
  }

  updateBotVersion(botId: string, input: UpdateBotVersionInput, actorId: string): BotDetailView | null {
    const existing = this.getBotDetail(botId);
    if (!existing) return null;
    const now = nowIso();
    const cur = existing.currentVersion;
    const nextVersion = existing.activeVersion + 1;
    const nextWhen = input.whenText !== undefined ? input.whenText : (cur?.whenText ?? "");
    const nextExpected = input.expectedText !== undefined ? input.expectedText : (cur?.expectedText ?? "");
    const nextAvoid = input.avoidText !== undefined ? input.avoidText : (cur?.avoidText ?? "");

    // Note: if bot is avoid_frozen=1 and nextAvoid differs from cur.avoidText,
    // SQLite trigger `trg_sf_bot_versions_inherit_frozen_avoid` will ALSO hard-abort!
    let promptDocId = cur?.promptDocId ?? null;
    inImmediateTx(this.db, () => {
      if (input.promptContent !== undefined) {
        const relPath = `docs/bots/${botId}/prompt.v${nextVersion}.md`;
        const written = this.files.write(relPath, input.promptContent);
        promptDocId = nextId("doc");
        this.db
          .prepare(
            `INSERT INTO sf_docs (doc_id, project_id, scope_kind, scope_id, path, title, kind, version, sha256, status, created_at, updated_at)
             VALUES (?, NULL, 'bot', ?, ?, ?, 'skill', ?, ?, 'active', ?, ?)`,
          )
          .run(promptDocId, botId, relPath, `${existing.name} 人格提示词 v${nextVersion}`, nextVersion, written.rawSha256, now, now);
      }

      this.db
        .prepare(
          `INSERT INTO sf_bot_versions
           (version_id, bot_id, version, prompt_doc_id, spec_json, when_text, expected_text, avoid_text, avoid_frozen, created_by, created_at)
           VALUES (?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          nextId("botVersion"),
          botId,
          nextVersion,
          promptDocId,
          nextWhen,
          nextExpected,
          nextAvoid,
          existing.avoidFrozen ? 1 : 0,
          actorId,
          now,
        );

      this.db
        .prepare(
          `UPDATE sf_bots SET active_version = ?, persona_ref = COALESCE(?, persona_ref), last_seen_at = ?
           WHERE bot_id = ?`,
        )
        .run(nextVersion, input.personaRef ?? null, now, botId);
    });

    return this.getBotDetail(botId);
  }

  freezeBotAvoid(botId: string, actorId: string): BotDetailView | null {
    const existing = this.getBotDetail(botId);
    if (!existing) return null;
    if (existing.avoidFrozen) return existing;
    const now = nowIso();
    inImmediateTx(this.db, () => {
      this.db
        .prepare("UPDATE sf_bots SET avoid_frozen = 1, avoid_frozen_at = ?, avoid_frozen_by = ? WHERE bot_id = ?")
        .run(now, actorId, botId);
      this.db
        .prepare("UPDATE sf_bot_versions SET avoid_frozen = 1 WHERE bot_id = ? AND version = ?")
        .run(botId, existing.activeVersion);
    });
    return this.getBotDetail(botId);
  }

  setFlagshipBot(botId: string): BotDetailView | null {
    const target = this.db.prepare("SELECT bot_id, status FROM sf_bots WHERE bot_id = ?").get(botId);
    if (!target || String(target.status) !== "active") return null;
    inImmediateTx(this.db, () => {
      this.db.prepare("UPDATE sf_bots SET is_flagship = 0 WHERE is_flagship = 1").run();
      this.db.prepare("UPDATE sf_bots SET is_flagship = 1 WHERE bot_id = ?").run(botId);
    });
    return this.getBotDetail(botId);
  }

  // ── Single-Writer Operations ───────────────────────────────────────────────

  /**
   * Acquires or renews the single-writer lease for whole-package BOT configuration mutations
   * (persona/red-line edits, function mount/unmount, BOT version switch, flagship switch).
   * Memory writes are append-only and intentionally bypass `sf_bot_writers`.
   */
  acquireBotWriter(botId: string, sessionUid: string, ttlMs: number = 30 * 60 * 1000): {
    readonly ok: true;
    readonly writer: BotWriterView;
  } | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
  } {
    const now = nowIso();
    const expiresAt = new Date(Date.now() + Math.max(1000, ttlMs)).toISOString();
    const current = this.getActiveWriter(botId);
    if (current) {
      if (current.sessionUid === sessionUid) {
        this.db
          .prepare("UPDATE sf_bot_writers SET heartbeat_at = ?, expires_at = ? WHERE writer_id = ?")
          .run(now, expiresAt, current.writerId);
        return { ok: true, writer: this.getActiveWriter(botId)! };
      }
      return {
        ok: false,
        code: "BOT_WRITER_BUSY",
        message: `BOT ${botId} 当前单写者被会话 ${current.sessionUid} 持有，需显式交接或等待过期接管`,
      };
    }

    const writerId = nextId("botWriter");
    this.db
      .prepare(
        `INSERT INTO sf_bot_writers (writer_id, bot_id, session_uid, status, acquired_at, heartbeat_at, expires_at)
         VALUES (?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(writerId, botId, sessionUid, now, now, expiresAt);
    return { ok: true, writer: this.getActiveWriter(botId)! };
  }

  transferBotWriter(
    botId: string,
    fromSessionUid: string,
    toSessionUid: string,
    reason: string,
    ttlMs: number = 30 * 60 * 1000,
  ): { readonly ok: true; readonly writer: BotWriterView } | { readonly ok: false; readonly code: string; readonly message: string } {
    const current = this.getActiveWriter(botId);
    if (!current || current.sessionUid !== fromSessionUid) {
      return {
        ok: false,
        code: "BOT_WRITER_NOT_HOLDER",
        message: `会话 ${fromSessionUid} 并非 BOT ${botId} 的当前活跃单写者`,
      };
    }
    const now = nowIso();
    const expiresAt = new Date(Date.now() + Math.max(1000, ttlMs)).toISOString();
    inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE sf_bot_writers
           SET status = 'transferred_out', released_at = ?, release_reason = ?
           WHERE writer_id = ?`,
        )
        .run(now, reason || `transferred_to:${toSessionUid}`, current.writerId);

      this.db
        .prepare(
          `INSERT INTO sf_bot_writers (writer_id, bot_id, session_uid, status, acquired_at, heartbeat_at, expires_at)
           VALUES (?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(nextId("botWriter"), botId, toSessionUid, now, now, expiresAt);
    });
    return { ok: true, writer: this.getActiveWriter(botId)! };
  }

  takeoverBotWriter(
    botId: string,
    toSessionUid: string,
    reason: string,
    force: boolean = false,
    ttlMs: number = 30 * 60 * 1000,
  ): { readonly ok: true; readonly writer: BotWriterView } | { readonly ok: false; readonly code: string; readonly message: string } {
    const current = this.getActiveWriter(botId);
    const now = nowIso();
    if (current && !force) {
      const isExpired = current.expiresAt !== null && current.expiresAt <= now;
      if (!isExpired) {
        return {
          ok: false,
          code: "BOT_WRITER_NOT_EXPIRED",
          message: `当前单写者尚未过期（expiresAt=${String(current.expiresAt)}），拒绝未授权抢占`,
        };
      }
    }
    const expiresAt = new Date(Date.now() + Math.max(1000, ttlMs)).toISOString();
    inImmediateTx(this.db, () => {
      if (current) {
        this.db
          .prepare(
            `UPDATE sf_bot_writers
             SET status = 'transferred_out', released_at = ?, release_reason = ?
             WHERE writer_id = ?`,
          )
          .run(now, reason || (force ? "owner_forced_takeover" : "expired_takeover"), current.writerId);
      }
      this.db
        .prepare(
          `INSERT INTO sf_bot_writers (writer_id, bot_id, session_uid, status, acquired_at, heartbeat_at, expires_at)
           VALUES (?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(nextId("botWriter"), botId, toSessionUid, now, now, expiresAt);
    });
    return { ok: true, writer: this.getActiveWriter(botId)! };
  }

  // ── Mount / Unmount BOT x Function ────────────────────────────────────────

  mountBotFunction(botId: string, functionId: string, note: string, actorId: string): boolean {
    const bot = this.db.prepare("SELECT bot_id FROM sf_bots WHERE bot_id = ?").get(botId);
    const fn = this.db.prepare("SELECT function_id FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!bot || !fn) return false;
    const already = this.db
      .prepare("SELECT bot_id FROM sf_bot_functions WHERE bot_id = ? AND function_id = ? AND unmounted_at IS NULL")
      .get(botId, functionId);
    if (already) return true;
    this.db
      .prepare(
        `INSERT INTO sf_bot_functions (bot_id, function_id, mounted_at, mounted_by, note)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(botId, functionId, nowIso(), actorId, note);
    return true;
  }

  unmountBotFunction(botId: string, functionId: string, actorId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE sf_bot_functions
         SET unmounted_at = ?, unmounted_by = ?
         WHERE bot_id = ? AND function_id = ? AND unmounted_at IS NULL`,
      )
      .run(nowIso(), actorId, botId, functionId);
    return Number(res.changes) > 0;
  }

  // ── Function Queries & Mutations ──────────────────────────────────────────

  listFunctions(filter?: { readonly status?: FunctionStatus }): readonly FunctionBriefView[] {
    const sql = filter?.status
      ? "SELECT * FROM sf_functions WHERE status = ? ORDER BY updated_at DESC"
      : `SELECT * FROM sf_functions
         ORDER BY CASE status WHEN 'published' THEN 0 WHEN 'review' THEN 1 WHEN 'draft' THEN 2 WHEN 'blocked' THEN 3 ELSE 4 END, updated_at DESC`;
    const rows = filter?.status ? this.db.prepare(sql).all(filter.status) : this.db.prepare(sql).all();
    if (rows.length === 0) return [];
    const stats = this.loadFunctionBriefStatsBatch();
    return rows.map((r) => this.mapFunctionBrief(r, stats));
  }

  getFunctionDetail(functionIdOrSlug: string): FunctionDetailView | null {
    const r =
      this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionIdOrSlug)
      ?? this.db.prepare("SELECT * FROM sf_functions WHERE slug = ?").get(functionIdOrSlug);
    if (!r) return null;

    const fnId = String(r.function_id);
    const revId = strOrNull(r.current_revision_id);
    const revRow = revId
      ? this.db.prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?").get(revId)
      : this.db.prepare("SELECT * FROM sf_function_revisions WHERE function_id = ? ORDER BY revision DESC LIMIT 1").get(fnId);

    const effectiveRevId = revRow ? String(revRow.revision_id) : revId;
    const steps: FunctionStepView[] = effectiveRevId
      ? this.db
          .prepare("SELECT * FROM sf_function_steps WHERE revision_id = ? ORDER BY ordinal ASC")
          .all(effectiveRevId)
          .map((s) => ({
            stepId: String(s.step_id),
            revisionId: String(s.revision_id),
            ordinal: Number(s.ordinal),
            title: String(s.title),
            instruction: String(s.instruction),
            acceptance: String(s.acceptance),
            evidenceRequired: Number(s.evidence_required) === 1,
          }))
      : [];

    const cases: FunctionCaseView[] = this.db
      .prepare("SELECT * FROM sf_function_cases WHERE function_id = ? ORDER BY created_at DESC")
      .all(fnId)
      .map((c) => ({
        caseId: String(c.case_id),
        functionId: String(c.function_id),
        kind: String(c.kind) as FunctionCaseKind,
        sourceKind: String(c.source_kind) as FunctionCaseSource,
        sourceRef: String(c.source_ref ?? ""),
        title: String(c.title),
        input: parseJsonSafe<Record<string, unknown>>(c.input_json, {}),
        expectedBehavior: String(c.expected_behavior ?? ""),
        avoidBehavior: String(c.avoid_behavior ?? ""),
        status: String(c.status) as "active" | "archived",
        createdBy: String(c.created_by ?? "system"),
        createdAt: String(c.created_at),
      }));

    const mountedBots = this.db
      .prepare(
        `SELECT DISTINCT b.bot_id, b.name, b.is_flagship
         FROM sf_bots b
         JOIN sf_bot_functions bf ON bf.bot_id = b.bot_id
         WHERE bf.function_id = ? AND bf.unmounted_at IS NULL
         ORDER BY b.is_flagship DESC, b.name ASC`,
      )
      .all(fnId)
      .map((b) => ({
        botId: String(b.bot_id),
        name: String(b.name),
        isFlagship: Number(b.is_flagship) === 1,
      }));

    return {
      functionId: fnId,
      slug: String(r.slug),
      name: String(r.name),
      summary: String(r.summary),
      level: String(r.level) as FunctionLevel,
      status: String(r.status) as FunctionStatus,
      revision: Number(r.revision),
      currentRevisionId: effectiveRevId,
      covers: parseJsonSafe<string[]>(r.covers_json, []),
      doesNotCover: parseJsonSafe<string[]>(r.does_not_cover_json, []),
      skillRef: strOrNull(r.skill_ref),
      originRoleKey: strOrNull(r.origin_role_key),
      ownerBotId: strOrNull(r.owner_bot_id),
      failureStreak: Number(r.failure_streak ?? 0),
      blockedReason: strOrNull(r.blocked_reason),
      body: revRow ? String(revRow.body ?? "") : "",
      steps,
      cases,
      mountedBots,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listPublishedFunctionsDetailed(): readonly FunctionDetailView[] {
    const rows = this.db
      .prepare("SELECT function_id FROM sf_functions WHERE status = 'published' ORDER BY slug ASC")
      .all();
    const out: FunctionDetailView[] = [];
    for (const r of rows) {
      const detail = this.getFunctionDetail(String(r.function_id));
      if (detail) out.push(detail);
    }
    return out;
  }

  createFunction(input: CreateFunctionInput, actorId: string): FunctionDetailView {
    const slug = normalizeSkillSlug(input.slug || input.name);
    if (!slug) throw new Error("INVALID_FUNCTION_SLUG");
    const fnId = nextId("func");
    const revId = nextId("funcRevision");
    const now = nowIso();
    const status = input.status ?? "draft";
    const body = input.body?.trim() || `# ${input.name.trim()}\n\n${input.summary.trim()}`;
    const steps = input.steps ?? [];

    inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO sf_functions
           (function_id, slug, name, summary, level, status, revision, current_revision_id,
            covers_json, does_not_cover_json, skill_ref, owner_bot_id, failure_streak, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          fnId,
          slug,
          input.name.trim().slice(0, 64),
          input.summary.trim(),
          input.level ?? "L2",
          status,
          revId,
          JSON.stringify(input.covers ?? []),
          JSON.stringify(input.doesNotCover ?? []),
          `skill:${slug}`,
          input.ownerBotId ?? null,
          now,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO sf_function_revisions
           (revision_id, function_id, revision, body, body_hash, steps_hash, status, proposed_by, proposed_at, published_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          revId,
          fnId,
          body,
          computeRevisionBodyHash(body),
          computeStepsHash(steps),
          status === "published" ? "published" : "draft",
          actorId,
          now,
          status === "published" ? now : null,
        );

      const insStep = this.db.prepare(
        `INSERT INTO sf_function_steps (step_id, revision_id, ordinal, title, instruction, acceptance, evidence_required)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < steps.length; i += 1) {
        const s = steps[i]!;
        insStep.run(
          nextId("funcStep"),
          revId,
          s.ordinal ?? i + 1,
          s.title.trim().slice(0, 200),
          s.instruction.trim(),
          s.acceptance.trim(),
          s.evidenceRequired !== false ? 1 : 0,
        );
      }

      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'create', ?, 1, ?, ?)`,
        )
        .run(nextId("funcOp"), fnId, actorId, JSON.stringify({ slug, status }), now);
    });

    return this.getFunctionDetail(fnId)!;
  }

  importFunctionPackage(pkg: FunctionPackage, actorId: string, publishImmediately: boolean = false): FunctionDetailView {
    const existing = this.db.prepare("SELECT * FROM sf_functions WHERE slug = ?").get(pkg.slug);
    if (!existing) {
      return this.createFunction(
        {
          slug: pkg.slug,
          name: pkg.name,
          summary: pkg.summary,
          level: pkg.level,
          covers: pkg.covers,
          doesNotCover: pkg.doesNotCover,
          body: pkg.body,
          steps: pkg.steps,
          status: publishImmediately ? "published" : "review",
        },
        actorId,
      );
    }

    const fnId = String(existing.function_id);
    const nextRev = Number(existing.revision) + 1;
    const revId = nextId("funcRevision");
    const now = nowIso();
    const nextStatus: FunctionStatus = publishImmediately ? "published" : (String(existing.status) as FunctionStatus);

    inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO sf_function_revisions
           (revision_id, function_id, revision, body, body_hash, steps_hash, status, proposed_by, proposed_at, published_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          revId,
          fnId,
          nextRev,
          pkg.body,
          computeRevisionBodyHash(pkg.body),
          computeStepsHash(pkg.steps),
          nextStatus === "published" ? "published" : "draft",
          actorId,
          now,
          nextStatus === "published" ? now : null,
        );

      const insStep = this.db.prepare(
        `INSERT INTO sf_function_steps (step_id, revision_id, ordinal, title, instruction, acceptance, evidence_required)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (let i = 0; i < pkg.steps.length; i += 1) {
        const s = pkg.steps[i]!;
        insStep.run(
          nextId("funcStep"),
          revId,
          s.ordinal ?? i + 1,
          s.title.trim().slice(0, 200),
          s.instruction.trim(),
          s.acceptance.trim(),
          s.evidenceRequired !== false ? 1 : 0,
        );
      }

      this.db
        .prepare(
          `UPDATE sf_functions
           SET name = ?, summary = ?, level = ?, status = ?, revision = ?, current_revision_id = ?,
               covers_json = ?, does_not_cover_json = ?, updated_at = ?
           WHERE function_id = ?`,
        )
        .run(
          pkg.name.slice(0, 64),
          pkg.summary,
          pkg.level,
          nextStatus,
          nextRev,
          revId,
          JSON.stringify(pkg.covers),
          JSON.stringify(pkg.doesNotCover),
          now,
          fnId,
        );

      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'import', ?, ?, ?, ?)`,
        )
        .run(nextId("funcOp"), fnId, actorId, nextRev, JSON.stringify({ slug: pkg.slug, stepCount: pkg.steps.length }), now);
    });

    return this.getFunctionDetail(fnId)!;
  }

  setFunctionStatus(functionId: string, status: FunctionStatus, actorId: string, reason?: string): FunctionDetailView | null {
    const existing = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!existing) return null;
    const now = nowIso();
    inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE sf_functions
           SET status = ?,
               failure_streak = CASE WHEN ? = 'published' THEN 0 ELSE failure_streak END,
               blocked_reason = CASE WHEN ? = 'blocked' THEN COALESCE(?, blocked_reason) ELSE NULL END,
               updated_at = ?
           WHERE function_id = ?`,
        )
        .run(status, status, status, reason ?? null, now, functionId);

      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'status', ?, ?, ?, ?)`,
        )
        .run(nextId("funcOp"), functionId, actorId, Number(existing.revision), JSON.stringify({ from: existing.status, to: status, reason }), now);
    });
    return this.getFunctionDetail(functionId);
  }

  recordFunctionOutcome(
    functionId: string,
    success: boolean,
    note: string,
    actor: string,
  ): { readonly detail: FunctionDetailView; readonly circuitBroken: boolean } | null {
    const existing = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!existing) return null;
    const now = nowIso();
    const prevStreak = Number(existing.failure_streak ?? 0);
    const nextStreak = success ? 0 : prevStreak + 1;
    const circuitBroken = !success && nextStreak >= CIRCUIT_BREAKER_THRESHOLD;

    inImmediateTx(this.db, () => {
      if (circuitBroken) {
        const reason = `连续失败 ${nextStreak} 次自动熔断：${note || "未提供细节"}`;
        this.db
          .prepare(
            `UPDATE sf_functions
             SET failure_streak = ?, status = 'blocked', blocked_reason = ?, updated_at = ?
             WHERE function_id = ?`,
          )
          .run(nextStreak, reason, now, functionId);
        this.db
          .prepare(
            `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
             VALUES (?, ?, 'circuit_break', ?, ?, ?, ?)`,
          )
          .run(nextId("funcOp"), functionId, actor, Number(existing.revision), JSON.stringify({ outcome: "failure", streak: nextStreak, note }), now);
      } else {
        this.db
          .prepare("UPDATE sf_functions SET failure_streak = ?, updated_at = ? WHERE function_id = ?")
          .run(nextStreak, now, functionId);
        this.db
          .prepare(
            `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
             VALUES (?, ?, 'update', ?, ?, ?, ?)`,
          )
          .run(
            nextId("funcOp"),
            functionId,
            actor,
            Number(existing.revision),
            JSON.stringify({ outcome: success ? "success" : "failure", streak: nextStreak, note }),
            now,
          );
      }
    });

    return {
      detail: this.getFunctionDetail(functionId)!,
      circuitBroken,
    };
  }

  addFunctionCase(functionId: string, input: AddFunctionCaseInput, actorId: string): FunctionCaseView | null {
    const existing = this.db.prepare("SELECT function_id FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!existing) return null;
    const caseId = nextId("funcCase");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO sf_function_cases
         (case_id, function_id, kind, source_kind, source_ref, title, input_json, expected_behavior, avoid_behavior, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(
        caseId,
        functionId,
        input.kind,
        input.sourceKind,
        input.sourceRef ?? "",
        input.title.trim(),
        JSON.stringify(input.input ?? {}),
        input.expectedBehavior.trim(),
        (input.avoidBehavior ?? "").trim(),
        actorId,
        now,
        now,
      );
    return {
      caseId,
      functionId,
      kind: input.kind,
      sourceKind: input.sourceKind,
      sourceRef: input.sourceRef ?? "",
      title: input.title.trim(),
      input: input.input ?? {},
      expectedBehavior: input.expectedBehavior.trim(),
      avoidBehavior: (input.avoidBehavior ?? "").trim(),
      status: "active",
      createdBy: actorId,
      createdAt: now,
    };
  }
}
