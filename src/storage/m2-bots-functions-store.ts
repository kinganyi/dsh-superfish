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
  type CreateFunctionRevisionDraftInput,
  type FunctionBriefView,
  type FunctionCaseKind,
  type FunctionCaseSource,
  type FunctionCaseView,
  type FunctionDetailView,
  type FunctionLevel,
  type FunctionPackage,
  type FunctionRevisionStatus,
  type FunctionRevisionView,
  type FunctionStatus,
  type FunctionStepDraft,
  type FunctionStepView,
  type MergeFunctionsInput,
  type MergeFunctionsResult,
  type UpdateFunctionRevisionDraftPatch,
} from "../domain/bots-functions.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import { appendOutcome, computeUtility, parseObservedSummary } from "../domain/function-scorecard.ts";
import { GATE_ORDER, describeGates, evaluateGates, evaluateSizeGate, evaluateStructureGate } from "../domain/admission-gates.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { escapeLikePattern, parseJsonSafe, strOrNull } from "./store-helpers.ts";
import type { VersionedFileStore } from "./versioned-file-store.ts";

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

  private loadRevisionSteps(revisionId: string): FunctionStepView[] {
    return this.db
      .prepare("SELECT * FROM sf_function_steps WHERE revision_id = ? ORDER BY ordinal ASC")
      .all(revisionId)
      .map((s) => ({
        stepId: String(s.step_id),
        revisionId: String(s.revision_id),
        ordinal: Number(s.ordinal),
        title: String(s.title),
        instruction: String(s.instruction),
        acceptance: String(s.acceptance),
        evidenceRequired: Number(s.evidence_required) === 1,
      }));
  }

  private mapRevisionRow(
    r: Record<string, unknown>,
    steps?: readonly FunctionStepView[],
  ): FunctionRevisionView {
    const revisionId = String(r.revision_id);
    return {
      revisionId,
      functionId: String(r.function_id),
      revision: Number(r.revision),
      status: String(r.status) as FunctionRevisionStatus,
      body: String(r.body ?? ""),
      whyChange: String(r.why_change ?? ""),
      rootCause: String(r.root_cause ?? ""),
      gatesJson: parseJsonSafe<Record<string, unknown>>(r.gates_json, {}),
      predictionJson: parseJsonSafe<Record<string, unknown>>(r.prediction_json, {}),
      observedJson: parseJsonSafe<Record<string, unknown>>(r.observed_json, {}),
      contextJson: parseJsonSafe<Record<string, unknown>>(r.context_json, {}),
      utilityJson: parseJsonSafe<Record<string, unknown>>(r.utility_json, {}),
      memEntryId: strOrNull(r.mem_entry_id),
      admissionId: strOrNull(r.admission_id),
      approvalId: strOrNull(r.approval_id),
      proposedBy: String(r.proposed_by ?? "system"),
      createdAt: String(r.proposed_at),
      decidedBy: strOrNull(r.decided_by),
      decidedAt: strOrNull(r.decided_at),
      publishedAt: strOrNull(r.published_at),
      steps: steps ?? this.loadRevisionSteps(revisionId),
    };
  }

  private insertStepsForRevision(revisionId: string, steps: readonly FunctionStepDraft[]): void {
    const insStep = this.db.prepare(
      `INSERT INTO sf_function_steps (step_id, revision_id, ordinal, title, instruction, acceptance, evidence_required)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const usedOrdinals = new Set<number>();
    let nextAutoOrdinal = 1;
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i]!;
      let ord = typeof s.ordinal === "number" && Number.isFinite(s.ordinal) && s.ordinal >= 1
        ? Math.floor(s.ordinal)
        : nextAutoOrdinal;
      while (usedOrdinals.has(ord)) ord += 1;
      usedOrdinals.add(ord);
      nextAutoOrdinal = Math.max(nextAutoOrdinal, ord + 1);
      const title = s.title.trim().slice(0, 200) || `Step ${ord}`;
      const instruction = s.instruction.trim() || title;
      const acceptance = s.acceptance.trim() || "步骤已完成且有可核查产物";
      insStep.run(
        nextId("funcStep"),
        revisionId,
        ord,
        title,
        instruction,
        acceptance,
        s.evidenceRequired !== false ? 1 : 0,
      );
    }
  }

  /**
   * Shared transactional helper inserting a `sf_function_revisions` row and all its `sf_function_steps`.
   * Caller must hold an active transaction on `this.db`.
   */
  private insertRevisionWithSteps(params: {
    readonly revisionId?: string;
    readonly functionId: string;
    readonly revision: number;
    readonly body: string;
    readonly steps: readonly FunctionStepDraft[];
    readonly status: FunctionRevisionStatus;
    readonly actorId: string;
    readonly now: string;
    readonly whyChange?: string;
    readonly rootCause?: string;
    readonly predictionJson?: Record<string, unknown>;
    readonly gatesJson?: Record<string, unknown>;
    readonly contextJson?: Record<string, unknown>;
    readonly memEntryId?: string | null;
    readonly approvalId?: string | null;
    readonly publishedAt?: string | null;
    readonly decidedBy?: string | null;
    readonly decidedAt?: string | null;
  }): string {
    const revId = params.revisionId ?? nextId("funcRevision");
    this.db
      .prepare(
        `INSERT INTO sf_function_revisions
         (revision_id, function_id, revision, body, body_hash, steps_hash, status,
          gates_json, root_cause, why_change, prediction_json, observed_json, context_json, utility_json,
          approval_id, mem_entry_id, proposed_by, proposed_at, decided_by, decided_at, published_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, '{}', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        revId,
        params.functionId,
        params.revision,
        params.body,
        computeRevisionBodyHash(params.body),
        computeStepsHash(params.steps),
        params.status,
        JSON.stringify(params.gatesJson ?? {}),
        (params.rootCause ?? "").trim(),
        (params.whyChange ?? "").trim(),
        JSON.stringify(params.predictionJson ?? {}),
        JSON.stringify(params.contextJson ?? {}),
        params.approvalId ?? null,
        params.memEntryId ?? null,
        params.actorId,
        params.now,
        params.decidedBy ?? null,
        params.decidedAt ?? null,
        params.publishedAt ?? null,
      );

    this.insertStepsForRevision(revId, params.steps);
    return revId;
  }

  getFunctionRevision(revisionId: string): FunctionRevisionView | null {
    const row = this.db
      .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?")
      .get(revisionId);
    return row ? this.mapRevisionRow(row) : null;
  }

  /**
   * Returns active/review/published function IDs whose revisions reference `entryId`
   * via `mem_entry_id` or `context_json.memEntryIds`.
   */
  findFunctionsReferencingMemory(entryId: string): readonly string[] {
    const clean = entryId.trim();
    if (!clean) return [];
    const likePattern = `%${escapeLikePattern(clean)}%`;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT f.function_id, r.mem_entry_id, r.context_json
         FROM sf_functions f
         JOIN sf_function_revisions r ON r.function_id = f.function_id
         WHERE f.status IN ('published', 'review', 'draft')
           AND (r.mem_entry_id = ? OR r.context_json LIKE ? ESCAPE '\\')`,
      )
      .all(clean, likePattern);

    const matched = new Set<string>();
    for (const r of rows) {
      if (strOrNull(r.mem_entry_id) === clean) {
        matched.add(String(r.function_id));
        continue;
      }
      const ctx = parseJsonSafe<Record<string, unknown>>(r.context_json, {});
      const list = Array.isArray(ctx.memEntryIds) ? ctx.memEntryIds : [];
      if (list.some((id) => String(id).trim() === clean)) {
        matched.add(String(r.function_id));
      }
    }
    return [...matched];
  }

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
    const revRows = this.db
      .prepare("SELECT * FROM sf_function_revisions WHERE function_id = ? ORDER BY revision DESC")
      .all(fnId);
    const revStepsByRevId = new Map<string, FunctionStepView[]>();
    if (revRows.length > 0) {
      const revIds = revRows.map((rr) => String(rr.revision_id));
      const ph = revIds.map(() => "?").join(", ");
      for (const s of this.db
        .prepare(`SELECT * FROM sf_function_steps WHERE revision_id IN (${ph}) ORDER BY revision_id ASC, ordinal ASC`)
        .all(...revIds)) {
        const rid = String(s.revision_id);
        const arr = revStepsByRevId.get(rid) ?? [];
        arr.push({
          stepId: String(s.step_id),
          revisionId: rid,
          ordinal: Number(s.ordinal),
          title: String(s.title),
          instruction: String(s.instruction),
          acceptance: String(s.acceptance),
          evidenceRequired: Number(s.evidence_required) === 1,
        });
        revStepsByRevId.set(rid, arr);
      }
    }
    const revisions: FunctionRevisionView[] = revRows.map((rr) =>
      this.mapRevisionRow(rr, revStepsByRevId.get(String(rr.revision_id)) ?? []),
    );

    const revRow = revId
      ? revRows.find((rr) => String(rr.revision_id) === revId)
      : revRows[0];

    const effectiveRevId = revRow ? String(revRow.revision_id) : revId;
    const steps: FunctionStepView[] = effectiveRevId
      ? (revStepsByRevId.get(effectiveRevId) ?? this.loadRevisionSteps(effectiveRevId))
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
      revisions,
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

      this.insertRevisionWithSteps({
        revisionId: revId,
        functionId: fnId,
        revision: 1,
        body,
        steps,
        status: status === "published" ? "published" : "draft",
        actorId,
        now,
        publishedAt: status === "published" ? now : null,
        decidedBy: status === "published" ? actorId : null,
        decidedAt: status === "published" ? now : null,
      });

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
    const maxRevRow = this.db
      .prepare("SELECT MAX(revision) AS mv FROM sf_function_revisions WHERE function_id = ?")
      .get(fnId);
    const nextRev = Math.max(Number(existing.revision ?? 0), Number(maxRevRow?.mv ?? 0)) + 1;
    const revId = nextId("funcRevision");
    const now = nowIso();
    const nextStatus: FunctionStatus = publishImmediately ? "published" : (String(existing.status) as FunctionStatus);

    inImmediateTx(this.db, () => {
      if (nextStatus === "published") {
        this.db
          .prepare("UPDATE sf_function_revisions SET status = 'superseded' WHERE function_id = ? AND status = 'published'")
          .run(fnId);
      }

      this.insertRevisionWithSteps({
        revisionId: revId,
        functionId: fnId,
        revision: nextRev,
        body: pkg.body,
        steps: pkg.steps,
        status: nextStatus === "published" ? "published" : "draft",
        actorId,
        now,
        publishedAt: nextStatus === "published" ? now : null,
        decidedBy: nextStatus === "published" ? actorId : null,
        decidedAt: nextStatus === "published" ? now : null,
      });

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

  /**
   * Creates a new `draft` revision (`MAX(revision) + 1`) on an existing function
   * WITHOUT altering the currently live `current_revision_id` or `sf_functions.status`.
   */
  createFunctionRevisionDraft(
    functionId: string,
    input: CreateFunctionRevisionDraftInput,
    actorId: string,
  ): FunctionRevisionView | null {
    const fn = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!fn) return null;
    const now = nowIso();
    const maxRevRow = this.db
      .prepare("SELECT MAX(revision) AS mv FROM sf_function_revisions WHERE function_id = ?")
      .get(functionId);
    const nextRev = Math.max(Number(fn.revision ?? 0), Number(maxRevRow?.mv ?? 0)) + 1;

    const cleanMemEntryIds = (input.memEntryIds ?? [])
      .map((id) => String(id).trim())
      .filter(Boolean);
    const memEntryId =
      typeof input.memEntryId === "string" && input.memEntryId.trim().length > 0
        ? input.memEntryId.trim()
        : (cleanMemEntryIds[0] ?? null);
    const mergedContext: Record<string, unknown> = {
      ...(input.contextJson ?? {}),
      ...(input.proposalKind ? { proposalKind: input.proposalKind } : {}),
      ...(input.mergeSourceIds && input.mergeSourceIds.length > 0 ? { mergeSourceIds: [...input.mergeSourceIds] } : {}),
      ...(input.mergeStrategy ? { mergeStrategy: input.mergeStrategy } : {}),
      ...(cleanMemEntryIds.length > 0 ? { memEntryIds: cleanMemEntryIds } : {}),
      ...(input.covers !== undefined ? { covers: [...input.covers] } : {}),
      ...(input.doesNotCover !== undefined ? { doesNotCover: [...input.doesNotCover] } : {}),
    };

    const revId = inImmediateTx(this.db, () => {
      const createdRevId = this.insertRevisionWithSteps({
        functionId,
        revision: nextRev,
        body: input.body,
        steps: input.steps ?? [],
        status: "draft",
        actorId,
        now,
        whyChange: input.whyChange,
        rootCause: input.rootCause,
        predictionJson: input.predictionJson,
        gatesJson: input.gatesJson,
        contextJson: mergedContext,
        memEntryId,
      });

      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'update', ?, ?, ?, ?)`,
        )
        .run(
          nextId("funcOp"),
          functionId,
          actorId,
          nextRev,
          JSON.stringify({
            action: "revision_draft_created",
            revisionId: createdRevId,
            revision: nextRev,
            proposalKind: input.proposalKind ?? "improve",
            memEntryId,
          }),
          now,
        );
      return createdRevId;
    });

    return this.getFunctionRevision(revId);
  }

  /**
   * Full-field human edit of a `draft` or `proposed` revision (`body`, `steps`, `covers`,
   * `doesNotCover`, `whyChange`, `rootCause`, `predictionJson`, `gatesJson`, `contextJson`).
   * Hard-rejects editing `published` (or any non-editable) revisions with `PUBLISHED_REVISION_IMMUTABLE`.
   */
  updateFunctionRevisionDraft(
    revisionId: string,
    patch: UpdateFunctionRevisionDraftPatch,
    actorId: string,
  ):
    | { readonly ok: true; readonly revision: FunctionRevisionView }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const revRow = this.db
      .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?")
      .get(revisionId);
    if (!revRow) {
      return { ok: false, code: "REVISION_NOT_FOUND", message: `未找到职能修订版本：${revisionId}` };
    }
    const status = String(revRow.status);
    if (status !== "draft" && status !== "proposed") {
      return {
        ok: false,
        code: "PUBLISHED_REVISION_IMMUTABLE",
        message: `职能修订版本 ${revisionId} 当前状态为 ${status}（不可直接原地编辑，请先新建草案修订）`,
      };
    }

    const now = nowIso();
    const fnId = String(revRow.function_id);
    const revNum = Number(revRow.revision);
    const nextBody = patch.body !== undefined ? patch.body : String(revRow.body ?? "");
    const nextWhy = patch.whyChange !== undefined ? patch.whyChange.trim() : String(revRow.why_change ?? "");
    const nextRootCause = patch.rootCause !== undefined ? patch.rootCause.trim() : String(revRow.root_cause ?? "");
    const nextPrediction = patch.predictionJson !== undefined
      ? patch.predictionJson
      : parseJsonSafe<Record<string, unknown>>(revRow.prediction_json, {});
    const nextGates = patch.gatesJson !== undefined
      ? patch.gatesJson
      : parseJsonSafe<Record<string, unknown>>(revRow.gates_json, {});
    const prevContext = parseJsonSafe<Record<string, unknown>>(revRow.context_json, {});
    const nextContext: Record<string, unknown> = {
      ...prevContext,
      ...(patch.contextJson ?? {}),
      ...(patch.covers !== undefined ? { covers: [...patch.covers] } : {}),
      ...(patch.doesNotCover !== undefined ? { doesNotCover: [...patch.doesNotCover] } : {}),
      lastEditedBy: actorId,
      lastEditedAt: now,
    };

    const existingSteps = this.loadRevisionSteps(revisionId);
    const nextStepsForHash: readonly FunctionStepDraft[] =
      patch.steps !== undefined
        ? patch.steps
        : existingSteps.map((s) => ({
            ordinal: s.ordinal,
            title: s.title,
            instruction: s.instruction,
            acceptance: s.acceptance,
            evidenceRequired: s.evidenceRequired,
          }));

    inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE sf_function_revisions
           SET body = ?, body_hash = ?, steps_hash = ?, why_change = ?, root_cause = ?,
               prediction_json = ?, gates_json = ?, context_json = ?
           WHERE revision_id = ?`,
        )
        .run(
          nextBody,
          computeRevisionBodyHash(nextBody),
          computeStepsHash(nextStepsForHash),
          nextWhy,
          nextRootCause,
          JSON.stringify(nextPrediction),
          JSON.stringify(nextGates),
          JSON.stringify(nextContext),
          revisionId,
        );

      if (patch.steps !== undefined) {
        this.db.prepare("DELETE FROM sf_function_steps WHERE revision_id = ?").run(revisionId);
        this.insertStepsForRevision(revisionId, patch.steps);
      }

      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'update', ?, ?, ?, ?)`,
        )
        .run(
          nextId("funcOp"),
          fnId,
          actorId,
          revNum,
          JSON.stringify({
            action: "revision_draft_updated",
            revisionId,
            editedSteps: patch.steps !== undefined,
            editedBody: patch.body !== undefined,
            editedCovers: patch.covers !== undefined,
            editedDoesNotCover: patch.doesNotCover !== undefined,
          }),
          now,
        );
    });

    return { ok: true, revision: this.getFunctionRevision(revisionId)! };
  }

  /**
   * Promotes a `draft` revision to `proposed` after enforcing non-empty `prediction_json`
   * (and merge strategy declaration when `proposalKind === "merge"`).
   */
  submitFunctionRevisionProposal(
    revisionId: string,
    actorId: string,
  ):
    | { readonly ok: true; readonly revision: FunctionRevisionView }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const revRow = this.db
      .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?")
      .get(revisionId);
    if (!revRow) {
      return { ok: false, code: "REVISION_NOT_FOUND", message: `未找到职能修订版本：${revisionId}` };
    }
    const status = String(revRow.status);
    if (status !== "draft") {
      return {
        ok: false,
        code: "REVISION_NOT_DRAFT",
        message: `仅 draft 状态的修订可提交审核（当前状态：${status}）`,
      };
    }

    const prediction = parseJsonSafe<Record<string, unknown>>(revRow.prediction_json, {});
    const hasNonEmptyPrediction = Object.values(prediction).some((v) => {
      if (v === null || v === undefined) return false;
      if (typeof v === "string") return v.trim().length > 0;
      if (Array.isArray(v)) return v.length > 0;
      if (typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
      return true;
    });
    if (!hasNonEmptyPrediction) {
      return {
        ok: false,
        code: "PREDICTION_REQUIRED",
        message: "提交职能修订提案前必须填写非空的 predictionJson（预测收益/观测指标），拒绝空预测上线",
      };
    }

    // v2.7 A7 — structure + size are decidable with ZERO external evidence (unlike replay /
    // no_regression, which need a replay digest and a live baseline). A structurally broken or
    // oversized revision should never reach a human reviewer's queue at all, so these two are
    // enforced at submit time.
    //
    // On `kind = "procedure"`: the four gates were authored for MEMORY admission, where a proposal
    // carries (kind, title, body). A Function revision has no memory `kind` and takes its title from
    // `sf_functions.name`. A Function is inherently a procedure, so it gets the 32 KiB ceiling rather
    // than the 16 KiB rule/lesson ceiling — mapping it to `procedure` is the honest fit, not a hack.
    const submitFnName = String(
      this.db.prepare("SELECT name FROM sf_functions WHERE function_id = ?").get(String(revRow.function_id))?.name ?? "",
    );
    const submitBody = String(revRow.body ?? "");
    const submitStructure = evaluateStructureGate({ kind: "procedure", title: submitFnName, body: submitBody });
    if (submitStructure.status !== "pass") {
      return {
        ok: false,
        code: "ADMISSION_STRUCTURE_FAILED",
        message: `提交前结构门未通过：${submitStructure.detail ?? "未知原因"}`,
      };
    }
    const submitSize = evaluateSizeGate({ kind: "procedure", body: submitBody });
    if (submitSize.status !== "pass") {
      return {
        ok: false,
        code: "ADMISSION_SIZE_FAILED",
        message: `提交前体量门未通过：${submitSize.detail ?? "未知原因"}`,
      };
    }

    const ctx = parseJsonSafe<Record<string, unknown>>(revRow.context_json, {});
    if (ctx.proposalKind === "merge") {
      const mergeStrategy = typeof ctx.mergeStrategy === "string" ? ctx.mergeStrategy.trim() : "";
      const mergeSources = Array.isArray(ctx.mergeSourceIds) ? ctx.mergeSourceIds.filter(Boolean) : [];
      if (mergeStrategy !== "deep_copy" || mergeSources.length === 0) {
        return {
          ok: false,
          code: "MERGE_STRATEGY_REQUIRED",
          message:
            "合并提案必须显式声明 mergeStrategy='deep_copy' 及非空 mergeSourceIds；"
            + "来源职能须从既有职能中选择（不允许自合并），且案例与步骤一律深拷贝而非共享引用",
        };
      }
    }

    const now = nowIso();
    const fnId = String(revRow.function_id);
    const revNum = Number(revRow.revision);
    inImmediateTx(this.db, () => {
      this.db
        .prepare("UPDATE sf_function_revisions SET status = 'proposed' WHERE revision_id = ? AND status = 'draft'")
        .run(revisionId);
      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'update', ?, ?, ?, ?)`,
        )
        .run(
          nextId("funcOp"),
          fnId,
          actorId,
          revNum,
          JSON.stringify({ action: "revision_proposed", revisionId }),
          now,
        );
    });

    return { ok: true, revision: this.getFunctionRevision(revisionId)! };
  }

  /**
   * Human-Gate ONLY publish transition: promotes a revision to `published`, supersedes any prior
   * `published` revision, and syncs `sf_functions` (`current_revision_id`, `revision`, `covers_json`,
   * `does_not_cover_json`, `status = 'published'`).
   */
  publishFunctionRevision(
    revisionId: string,
    actorId: string,
    approvalId?: string | null,
  ):
    | { readonly ok: true; readonly detail: FunctionDetailView; readonly revision: FunctionRevisionView }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const revRow = this.db
      .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?")
      .get(revisionId);
    if (!revRow) {
      return { ok: false, code: "REVISION_NOT_FOUND", message: `未找到职能修订版本：${revisionId}` };
    }
    const status = String(revRow.status);
    if (status !== "draft" && status !== "proposed" && status !== "admitted" && status !== "published") {
      return {
        ok: false,
        code: "REVISION_NOT_PUBLISHABLE",
        message: `修订版本 ${revisionId} 当前状态为 ${status}，不可直接发布`,
      };
    }

    const fnId = String(revRow.function_id);
    const fnRow = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(fnId);
    if (!fnRow) {
      return { ok: false, code: "FUNCTION_NOT_FOUND", message: `未找到所属职能：${fnId}` };
    }

    const revNum = Number(revRow.revision);
    const now = nowIso();

    // v2.7 A5/A7 — four-gate evaluation at publish time.
    //
    // `structure` / `size` are RE-CHECKED here because a draft can be edited after it was submitted.
    // `replay` / `no_regression` are EVIDENCE-BASED: they read whatever the revision's `gates_json`
    // already carries. When that evidence is absent they resolve to `not_run` — and the result is
    // still written back below, so the scorecard holds a truthful snapshot instead of the `{}` that
    // the old code shipped.
    //
    // Default policy: `not_run` on replay / no_regression does NOT block publishing. The replay
    // harness and the live-baseline sampler are not wired into this build yet; blocking on them today
    // would silently freeze every Function revision without telling anyone why. Set
    // `SUPERFISH_STRICT_ADMISSION_GATES=1` to make all four mandatory — that is the intended end
    // state once evidence collection lands.
    const storedGates = parseJsonSafe<Record<string, unknown>>(revRow.gates_json, {});
    const publishGates = evaluateGates(
      {
        kind: "procedure",
        title: String(fnRow.name ?? ""),
        body: String(revRow.body ?? ""),
        replayEvidence: storedGates.replay,
        noRegressionEvidence: storedGates.no_regression,
      },
      { requireEvidence: process.env.SUPERFISH_STRICT_ADMISSION_GATES === "1" },
    );
    if (publishGates.overall !== "pass") {
      return {
        ok: false,
        code: "ADMISSION_GATE_FAILED",
        message: `${describeGates(publishGates)}｜发布前四门未全部通过：`
          + GATE_ORDER.map((name) => `${name}=${publishGates[name].status}`).join(" / ")
          + (publishGates.structure.detail !== undefined ? `｜structure：${publishGates.structure.detail}` : "")
          + (publishGates.size.detail !== undefined ? `｜size：${publishGates.size.detail}` : ""),
      };
    }
    const ctx = parseJsonSafe<Record<string, unknown>>(revRow.context_json, {});
    const nextCovers = Array.isArray(ctx.covers)
      ? ctx.covers.map(String)
      : parseJsonSafe<string[]>(fnRow.covers_json, []);
    const nextDoesNotCover = Array.isArray(ctx.doesNotCover)
      ? ctx.doesNotCover.map(String)
      : parseJsonSafe<string[]>(fnRow.does_not_cover_json, []);

    // Phase v2.7 (W4.3): a `deprecate` proposal must actually RETIRE the function on publish.
    // Before this, approving a deprecate proposal only published a revision whose body said
    // "建议废弃该职能" while `sf_functions.status` stayed `published` — a dead-end closure.
    // Strictly Human-Gate: this transition only happens via the owner-gated publish path.
    const isDeprecateProposal = String(ctx.proposalKind ?? "").trim().toLowerCase() === "deprecate";
    const nextFunctionStatus = isDeprecateProposal ? "deprecated" : "published";

    inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE sf_function_revisions
           SET status = 'superseded'
           WHERE function_id = ? AND status = 'published' AND revision_id <> ?`,
        )
        .run(fnId, revisionId);

      // v2.7 A5/A7 — persist the truthful four-gate snapshot for this revision.
      this.db
        .prepare("UPDATE sf_function_revisions SET gates_json = ? WHERE revision_id = ?")
        .run(JSON.stringify(publishGates), revisionId);

      this.db
        .prepare(
          `UPDATE sf_function_revisions
           SET status = 'published',
               approval_id = COALESCE(?, approval_id),
               decided_by = ?,
               decided_at = ?,
               published_at = ?
           WHERE revision_id = ?`,
        )
        .run(approvalId ?? null, actorId, now, now, revisionId);

      this.db
        .prepare(
          `UPDATE sf_functions
           SET status = ?,
               revision = ?,
               current_revision_id = ?,
               covers_json = ?,
               does_not_cover_json = ?,
               failure_streak = 0,
               blocked_reason = NULL,
               updated_at = ?
           WHERE function_id = ?`,
        )
        .run(
          nextFunctionStatus,
          revNum,
          revisionId,
          JSON.stringify(nextCovers),
          JSON.stringify(nextDoesNotCover),
          now,
          fnId,
        );

      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'status', ?, ?, ?, ?)`,
        )
        .run(
          nextId("funcOp"),
          fnId,
          actorId,
          revNum,
          JSON.stringify({
            action: isDeprecateProposal ? "revision_published_and_deprecated" : "revision_published",
            revisionId,
            revision: revNum,
            ...(isDeprecateProposal ? { deprecated_via_proposal: true } : {}),
            approvalId: approvalId ?? null,
          }),
          now,
        );
    });

    return {
      ok: true,
      detail: this.getFunctionDetail(fnId)!,
      revision: this.getFunctionRevision(revisionId)!,
    };
  }

  /**
   * Human-Gate ONLY deep-copy function merge (Decision A):
   * Deep-copies `sf_function_steps` and active `sf_function_cases` from all `sourceFunctionIds`
   * into a new revision of `targetFunctionId`, records `mergedFrom` provenance, and marks every
   * source function `deprecated` (read-only archived) with a `superseded_by` relation.
   */
  mergeFunctions(
    input: MergeFunctionsInput,
  ):
    | { readonly ok: true; readonly result: MergeFunctionsResult }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const targetId = input.targetFunctionId.trim();
    const uniqueSourceIds = [
      ...new Set(input.sourceFunctionIds.map((id) => id.trim()).filter(Boolean)),
    ];
    if (!targetId) {
      return { ok: false, code: "INVALID_TARGET_FUNCTION", message: "目标职能 ID 不能为空" };
    }
    if (uniqueSourceIds.length === 0) {
      return { ok: false, code: "EMPTY_SOURCE_FUNCTIONS", message: "至少需要指定一个待合并来源职能" };
    }
    if (uniqueSourceIds.includes(targetId)) {
      return { ok: false, code: "MERGE_SELF_FORBIDDEN", message: "来源职能列表不得包含目标职能自身" };
    }

    const targetDetail = this.getFunctionDetail(targetId);
    if (!targetDetail) {
      return { ok: false, code: "FUNCTION_NOT_FOUND", message: `未找到目标职能：${targetId}` };
    }

    const sourceDetails: FunctionDetailView[] = [];
    for (const srcId of uniqueSourceIds) {
      const sd = this.getFunctionDetail(srcId);
      if (!sd) {
        return { ok: false, code: "SOURCE_FUNCTION_NOT_FOUND", message: `未找到来源职能：${srcId}` };
      }
      sourceDetails.push(sd);
    }

    const now = nowIso();
    const targetStatus: "published" | "proposed" = input.targetStatus === "proposed" ? "proposed" : "published";

    // Build merged steps: custom override OR ordered deep-copy deduplicated from target + sources
    let finalSteps: FunctionStepDraft[];
    let copiedStepCount = 0;
    if (input.steps !== undefined) {
      finalSteps = input.steps.map((s, idx) => ({
        ordinal: idx + 1,
        title: s.title,
        instruction: s.instruction,
        acceptance: s.acceptance,
        evidenceRequired: s.evidenceRequired,
      }));
      copiedStepCount = finalSteps.length;
    } else {
      finalSteps = [];
      const seenStepKey = new Set<string>();
      const pushStep = (st: FunctionStepView, fromSource: boolean): void => {
        const key = `${st.title.trim().toLowerCase()}\n${st.instruction.trim().toLowerCase()}`;
        if (seenStepKey.has(key)) return;
        seenStepKey.add(key);
        finalSteps.push({
          ordinal: finalSteps.length + 1,
          title: st.title,
          instruction: st.instruction,
          acceptance: st.acceptance,
          evidenceRequired: st.evidenceRequired,
        });
        if (fromSource) copiedStepCount += 1;
      };
      for (const st of targetDetail.steps) pushStep(st, false);
      for (const sd of sourceDetails) {
        for (const st of sd.steps) pushStep(st, true);
      }
    }

    // Merge covers / doesNotCover deduplicated
    const mergeStrings = (lists: ReadonlyArray<readonly string[]>): string[] => {
      const out: string[] = [];
      const seen = new Set<string>();
      for (const list of lists) {
        for (const item of list) {
          const clean = item.trim();
          if (!clean) continue;
          const k = clean.toLowerCase();
          if (seen.has(k)) continue;
          seen.add(k);
          out.push(clean);
        }
      }
      return out;
    };
    const mergedCovers = input.covers !== undefined
      ? [...input.covers]
      : mergeStrings([targetDetail.covers, ...sourceDetails.map((s) => s.covers)]);
    const mergedDoesNotCover = input.doesNotCover !== undefined
      ? [...input.doesNotCover]
      : mergeStrings([targetDetail.doesNotCover, ...sourceDetails.map((s) => s.doesNotCover)]);

    const mergedBody =
      typeof input.body === "string" && input.body.trim().length > 0
        ? input.body
        : [
            targetDetail.body.trim(),
            ...sourceDetails
              .filter((s) => s.body.trim().length > 0)
              .map((s) => `## 合并自职能：${s.name} (${s.slug})\n\n${s.body.trim()}`),
          ]
            .filter(Boolean)
            .join("\n\n");

    const nextTitle =
      typeof input.title === "string" && input.title.trim().length > 0
        ? input.title.trim().slice(0, 64)
        : targetDetail.name;
    const nextSummary =
      typeof input.summary === "string" && input.summary.trim().length > 0
        ? input.summary.trim()
        : targetDetail.summary;

    const { newRevId, copiedCaseCount } = inImmediateTx(this.db, () => {
      // Deep-copy active cases from every source function into targetFunctionId
      const existingCaseKeys = new Set<string>(
        targetDetail.cases.map((c) => `${c.kind}:${c.title.trim().toLowerCase()}`),
      );
      const insCase = this.db.prepare(
        `INSERT INTO sf_function_cases
         (case_id, function_id, kind, source_kind, source_ref, title, input_json,
          expected_behavior, avoid_behavior, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      );
      let casesCopied = 0;
      for (const sd of sourceDetails) {
        const srcCases = this.db
          .prepare("SELECT * FROM sf_function_cases WHERE function_id = ? AND status = 'active' ORDER BY created_at ASC")
          .all(sd.functionId);
        for (const sc of srcCases) {
          const title = String(sc.title ?? "").trim();
          const kind = String(sc.kind ?? "calibration");
          const key = `${kind}:${title.toLowerCase()}`;
          if (existingCaseKeys.has(key)) continue;
          existingCaseKeys.add(key);
          const origRef = String(sc.source_ref ?? "").trim();
          const nextRef = origRef || `merged_from:${sd.functionId}:${String(sc.case_id)}`;
          insCase.run(
            nextId("funcCase"),
            targetId,
            kind,
            String(sc.source_kind ?? "manual"),
            nextRef,
            title,
            String(sc.input_json ?? "{}"),
            String(sc.expected_behavior ?? ""),
            String(sc.avoid_behavior ?? ""),
            input.actorId,
            now,
            now,
          );
          casesCopied += 1;
        }
      }

      const maxRevRow = this.db
        .prepare("SELECT MAX(revision) AS mv FROM sf_function_revisions WHERE function_id = ?")
        .get(targetId);
      const nextRev = Math.max(targetDetail.revision, Number(maxRevRow?.mv ?? 0)) + 1;

      if (targetStatus === "published") {
        this.db
          .prepare("UPDATE sf_function_revisions SET status = 'superseded' WHERE function_id = ? AND status = 'published'")
          .run(targetId);
      }

      const revContext: Record<string, unknown> = {
        proposalKind: "merge",
        mergeStrategy: "deep_copy",
        mergedFrom: uniqueSourceIds,
        mergedFromSlugs: sourceDetails.map((s) => s.slug),
        copiedStepCount,
        copiedCaseCount: casesCopied,
        covers: mergedCovers,
        doesNotCover: mergedDoesNotCover,
      };

      const createdRevId = this.insertRevisionWithSteps({
        functionId: targetId,
        revision: nextRev,
        body: mergedBody,
        steps: finalSteps,
        status: targetStatus,
        actorId: input.actorId,
        now,
        whyChange: input.whyChange ?? `深拷贝合并职能：${sourceDetails.map((s) => s.name).join("、")}`,
        predictionJson: input.predictionJson ?? { expectedImpact: "收敛重叠职能并保留全部历史案例与步骤" },
        contextJson: revContext,
        publishedAt: targetStatus === "published" ? now : null,
        decidedBy: targetStatus === "published" ? input.actorId : null,
        decidedAt: targetStatus === "published" ? now : null,
      });

      if (targetStatus === "published") {
        this.db
          .prepare(
            `UPDATE sf_functions
             SET name = ?, summary = ?, status = 'published', revision = ?, current_revision_id = ?,
                 covers_json = ?, does_not_cover_json = ?, failure_streak = 0, blocked_reason = NULL, updated_at = ?
             WHERE function_id = ?`,
          )
          .run(
            nextTitle,
            nextSummary,
            nextRev,
            createdRevId,
            JSON.stringify(mergedCovers),
            JSON.stringify(mergedDoesNotCover),
            now,
            targetId,
          );
      } else {
        this.db
          .prepare("UPDATE sf_functions SET updated_at = ? WHERE function_id = ?")
          .run(now, targetId);
      }

      // Deprecate every source function as read-only archive + write `superseded_by` relation + op log
      const depStmt = this.db.prepare(
        "UPDATE sf_functions SET status = 'deprecated', updated_at = ? WHERE function_id = ?",
      );
      const relStmt = this.db.prepare(
        `INSERT OR IGNORE INTO sf_function_relations (from_id, rel, to_id, created_at, created_by)
         VALUES (?, 'superseded_by', ?, ?, ?)`,
      );
      const opStmt = this.db.prepare(
        `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const sd of sourceDetails) {
        depStmt.run(now, sd.functionId);
        relStmt.run(sd.functionId, targetId, now, input.actorId);
        opStmt.run(
          nextId("funcOp"),
          sd.functionId,
          "status",
          input.actorId,
          sd.revision,
          JSON.stringify({
            from: sd.status,
            to: "deprecated",
            reason: `merged_into:${targetId}`,
            mergedInto: targetId,
            targetRevisionId: createdRevId,
            mergeStrategy: "deep_copy",
          }),
          now,
        );
      }

      opStmt.run(
        nextId("funcOp"),
        targetId,
        "update",
        input.actorId,
        nextRev,
        JSON.stringify({
          action: "functions_merged",
          mergedFrom: uniqueSourceIds,
          mergeStrategy: "deep_copy",
          revisionId: createdRevId,
          revision: nextRev,
          copiedStepCount,
          copiedCaseCount: casesCopied,
          targetStatus,
        }),
        now,
      );

      return { newRevId: createdRevId, copiedCaseCount: casesCopied };
    });

    return {
      ok: true,
      result: {
        target: this.getFunctionDetail(targetId)!,
        revision: this.getFunctionRevision(newRevId)!,
        deprecatedSourceIds: uniqueSourceIds,
        copiedStepCount,
        copiedCaseCount,
      },
    };
  }

  setFunctionStatus(functionId: string, status: FunctionStatus, actorId: string, reason?: string): FunctionDetailView | null {
    const existing = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!existing) return null;
    const now = nowIso();
    const curRevId = strOrNull(existing.current_revision_id);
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

      if (status === "published" && curRevId) {
        this.db
          .prepare(
            `UPDATE sf_function_revisions
             SET status = 'superseded'
             WHERE function_id = ? AND status = 'published' AND revision_id <> ?`,
          )
          .run(functionId, curRevId);
        this.db
          .prepare(
            `UPDATE sf_function_revisions
             SET status = 'published',
                 decided_by = COALESCE(decided_by, ?),
                 decided_at = COALESCE(decided_at, ?),
                 published_at = COALESCE(published_at, ?)
             WHERE revision_id = ?`,
          )
          .run(actorId, now, now, curRevId);
      }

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
      // v2.7 A3/A4 — fold this outcome into the CURRENT revision's observed summary and recompute
      // utility. Before v2.7 nothing in the repo ever wrote `observed_json` (zero `UPDATE … observed_json`)
      // and `utility_json` was a literal `'{}'`, so the「变强可对账」promise had no technical carrier.
      //
      // This deliberately runs BEFORE the circuit-breaker branch: a Function that just tripped the
      // breaker must still record the failing outcome, otherwise the scorecard would drop exactly the
      // evidence that matters most. No live revision (fresh draft) simply has no scorecard yet.
      const observedRevId = strOrNull(existing.current_revision_id);
      if (observedRevId !== null) {
        const observedRow = this.db
          .prepare("SELECT observed_json FROM sf_function_revisions WHERE revision_id = ?")
          .get(observedRevId);
        if (observedRow) {
          const previousObserved = parseObservedSummary(parseJsonSafe<unknown>(observedRow.observed_json, null));
          const nextObserved = appendOutcome(previousObserved, { at: now, success, note });
          const nextUtility = computeUtility(nextObserved, { computedAt: now });
          this.db
            .prepare("UPDATE sf_function_revisions SET observed_json = ?, utility_json = ? WHERE revision_id = ?")
            .run(JSON.stringify(nextObserved), JSON.stringify(nextUtility), observedRevId);
        }
      }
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
