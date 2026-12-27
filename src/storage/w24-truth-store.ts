/**
 * W24-W2C · Q11 统一真相 Phase 1 — memory.sqlite 存储层。
 *
 * 三张真值投影表（truth_objects / truth_versions / truth_source_refs）与 truth_fts 的
 * 幂等建表 + 读写原语。SQL 与交接件 migration-handoff/w24-w2c/memory/0010_w24_truth_projection.sql
 * 保持一致；ensureTruthSchema(db) 供测试与 PM 初始化直接调用。
 *
 * 所有写入走 inImmediateTx 同步短事务（不做任何 await）；搜索的 MATCH 表达式只来自
 * domain/search-provenance.ts 的 buildMatchPlan（预切词 bigram + 引号安全字面量），
 * 绝不把用户字符串直接展开进 FTS5 MATCH。
 */
import { createHash } from "node:crypto";
import {
  buildMatchPlan,
  makeSnippet,
  passesCoverageFilter,
  tokensColumn,
} from "../domain/search-provenance.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export const W24_TRUTH_LIFECYCLE_STATES = ["active", "superseded", "forgotten", "archived"] as const;
export type W24TruthLifecycleState = (typeof W24_TRUTH_LIFECYCLE_STATES)[number];

export const W24_TRUTH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS truth_objects (
  id              TEXT PRIMARY KEY,
  object_kind     TEXT NOT NULL CHECK (length(object_kind) > 0),
  canonical_key   TEXT NOT NULL UNIQUE CHECK (length(canonical_key) > 0),
  lifecycle_state TEXT NOT NULL DEFAULT 'active'
                  CHECK (lifecycle_state IN ('active', 'superseded', 'forgotten', 'archived')),
  current_version INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_truth_objects_lifecycle
  ON truth_objects (lifecycle_state, object_kind, updated_at);
CREATE INDEX IF NOT EXISTS idx_truth_objects_kind
  ON truth_objects (object_kind, lifecycle_state);

CREATE TABLE IF NOT EXISTS truth_versions (
  object_id       TEXT NOT NULL REFERENCES truth_objects (id) ON DELETE CASCADE,
  version         INTEGER NOT NULL CHECK (version >= 1),
  content_hash    TEXT NOT NULL CHECK (length(content_hash) = 64),
  title           TEXT NOT NULL,
  body_text       TEXT NOT NULL,
  source_ref_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_ref_json)),
  tokens          TEXT NOT NULL DEFAULT '',
  created_at      TEXT NOT NULL,
  PRIMARY KEY (object_id, version)
);

CREATE INDEX IF NOT EXISTS idx_truth_versions_hash ON truth_versions (content_hash);

CREATE TABLE IF NOT EXISTS truth_source_refs (
  id          TEXT PRIMARY KEY,
  object_id   TEXT NOT NULL REFERENCES truth_objects (id) ON DELETE CASCADE,
  source_kind TEXT NOT NULL,
  source_id   TEXT NOT NULL,
  locator     TEXT NOT NULL DEFAULT '',
  sha256      TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL,
  UNIQUE (object_id, source_kind, source_id)
);

CREATE INDEX IF NOT EXISTS idx_truth_source_refs_source
  ON truth_source_refs (source_kind, source_id);

CREATE VIRTUAL TABLE IF NOT EXISTS truth_fts USING fts5 (
  object_id UNINDEXED,
  version UNINDEXED,
  tokens,
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER IF NOT EXISTS trg_truth_versions_after_insert
AFTER INSERT ON truth_versions
BEGIN
  INSERT INTO truth_fts (object_id, version, tokens)
  VALUES (new.object_id, new.version, new.tokens);
END;

CREATE TRIGGER IF NOT EXISTS trg_truth_versions_after_update
AFTER UPDATE OF tokens ON truth_versions
BEGIN
  DELETE FROM truth_fts WHERE object_id = old.object_id AND version = old.version;
  INSERT INTO truth_fts (object_id, version, tokens)
  VALUES (new.object_id, new.version, new.tokens);
END;

CREATE TRIGGER IF NOT EXISTS trg_truth_versions_after_delete
AFTER DELETE ON truth_versions
BEGIN
  DELETE FROM truth_fts WHERE object_id = old.object_id AND version = old.version;
END;
`;

/** 幂等执行同一份 truth schema DDL（测试 / PM 初始化用）。 */
export function ensureTruthSchema(db: SqlDatabase): void {
  db.exec(W24_TRUTH_SCHEMA_SQL);
}

/** 统一内容哈希口径：NFKC 归一后的 title + LF + body 的 sha256 hex。 */
export function truthContentHash(title: string, bodyText: string): string {
  return createHash("sha256")
    .update(`${title.normalize("NFKC").trim()}\n${bodyText.normalize("NFKC").trim()}`, "utf8")
    .digest("hex");
}

export interface TruthObjectRecord {
  readonly id: string;
  readonly objectKind: string;
  readonly canonicalKey: string;
  readonly lifecycleState: W24TruthLifecycleState;
  readonly currentVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TruthVersionRecord {
  readonly objectId: string;
  readonly version: number;
  readonly contentHash: string;
  readonly title: string;
  readonly bodyText: string;
  readonly sourceRefJson: string;
  readonly createdAt: string;
}

export interface TruthSourceRefRecord {
  readonly id: string;
  readonly objectId: string;
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly locator: string;
  readonly sha256: string;
  readonly createdAt: string;
}

export interface TruthSourceRefInput {
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly locator?: string;
  readonly sha256?: string;
}

export interface TruthProjectionWrite {
  readonly canonicalKey: string;
  readonly objectKind: string;
  readonly title: string;
  readonly bodyText: string;
  readonly sourceRefs?: readonly TruthSourceRefInput[];
  readonly now?: string;
}

export interface TruthProjectionWriteResult {
  readonly action: "added" | "updated" | "unchanged";
  readonly id: string;
  readonly version: number;
  readonly contentHash: string;
}

export interface TruthLifecycleChange {
  readonly changed: boolean;
  readonly id: string | null;
  readonly lifecycleState: W24TruthLifecycleState | null;
}

export interface TruthSearchHit {
  readonly id: string;
  readonly objectKind: string;
  readonly canonicalKey: string;
  readonly lifecycleState: W24TruthLifecycleState;
  readonly title: string;
  readonly snippet: string;
  readonly version: number;
  readonly contentHash: string;
  readonly updatedAt: string;
  readonly score: number;
}

export interface TruthDetail extends TruthObjectRecord {
  readonly title: string;
  readonly bodyText: string;
  readonly contentHash: string;
  readonly sourceRefJson: string;
  readonly versions: readonly TruthVersionRecord[];
  readonly sourceRefs: readonly TruthSourceRefRecord[];
}

export interface TruthListItem {
  readonly id: string;
  readonly objectKind: string;
  readonly canonicalKey: string;
  readonly lifecycleState: W24TruthLifecycleState;
  readonly currentVersion: number;
  readonly title: string;
  readonly contentHash: string;
  readonly updatedAt: string;
}

type Row = Record<string, unknown>;

function str(v: unknown): string {
  return typeof v === "string" ? v : v === null || v === undefined ? "" : String(v);
}

function objectFromRow(row: Row): TruthObjectRecord {
  return {
    id: str(row.id),
    objectKind: str(row.object_kind),
    canonicalKey: str(row.canonical_key),
    lifecycleState: str(row.lifecycle_state) as W24TruthLifecycleState,
    currentVersion: Number(row.current_version),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function versionFromRow(row: Row): TruthVersionRecord {
  return {
    objectId: str(row.object_id),
    version: Number(row.version),
    contentHash: str(row.content_hash),
    title: str(row.title),
    bodyText: str(row.body_text),
    sourceRefJson: str(row.source_ref_json),
    createdAt: str(row.created_at),
  };
}

function sourceRefFromRow(row: Row): TruthSourceRefRecord {
  return {
    id: str(row.id),
    objectId: str(row.object_id),
    sourceKind: str(row.source_kind),
    sourceId: str(row.source_id),
    locator: str(row.locator),
    sha256: str(row.sha256),
    createdAt: str(row.created_at),
  };
}

function sourceRefId(objectId: string, sourceKind: string, sourceId: string): string {
  return "tsr-" + createHash("sha256").update(`${objectId}\u0000${sourceKind}\u0000${sourceId}`).digest("hex").slice(0, 32);
}

function sourceRefJsonOf(refs: readonly TruthSourceRefInput[], contentHash: string): string {
  return JSON.stringify(
    refs.map((r) => ({
      source_kind: r.sourceKind,
      source_id: r.sourceId,
      locator: r.locator ?? "",
      sha256: r.sha256 ?? contentHash,
    })),
  );
}

/**
 * memory.sqlite 上的 truth 投影 store。一个实例只包一层 `SqlDatabase`，无全局单例。
 * 调用方必须先 ensureTruthSchema(db)（或在迁移中已建表）。
 */
export class W24TruthStore {
  private readonly db: SqlDatabase;
  private readonly now: () => number;

  constructor(db: SqlDatabase, options: { readonly now?: () => number } = {}) {
    this.db = db;
    this.now = options.now ?? (() => Date.now());
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  findByKeyOrId(keyOrId: string): TruthObjectRecord | null {
    if (typeof keyOrId !== "string" || keyOrId.length === 0) return null;
    const row = this.db
      .prepare("SELECT id, object_kind, canonical_key, lifecycle_state, current_version, created_at, updated_at FROM truth_objects WHERE id = ? OR canonical_key = ? LIMIT 1")
      .get(keyOrId, keyOrId) as Row | undefined;
    return row ? objectFromRow(row) : null;
  }

  getCurrentVersion(objectId: string): TruthVersionRecord | null {
    const row = this.db
      .prepare(
        `SELECT v.object_id, v.version, v.content_hash, v.title, v.body_text, v.source_ref_json, v.created_at
         FROM truth_versions v JOIN truth_objects o ON o.id = v.object_id AND o.current_version = v.version
         WHERE v.object_id = ? LIMIT 1`,
      )
      .get(objectId) as Row | undefined;
    return row ? versionFromRow(row) : null;
  }

  listVersions(objectId: string): TruthVersionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT object_id, version, content_hash, title, body_text, source_ref_json, created_at
         FROM truth_versions WHERE object_id = ? ORDER BY version ASC`,
      )
      .all(objectId) as Row[];
    return rows.map(versionFromRow);
  }

  listSourceRefs(objectId: string): TruthSourceRefRecord[] {
    const rows = this.db
      .prepare(
        `SELECT id, object_id, source_kind, source_id, locator, sha256, created_at
         FROM truth_source_refs WHERE object_id = ? ORDER BY source_kind, source_id`,
      )
      .all(objectId) as Row[];
    return rows.map(sourceRefFromRow);
  }

  /**
   * 幂等投影一次内容：
   *  - 无对象 → 新建 truth_objects(version=1) + truth_versions(v1) + truth_source_refs；
   *  - 内容哈希相同 → unchanged，不新增版本；
   *  - 内容哈希变化 → current_version + 1 插新 truth_versions 并重投 FTS（状态回 active，遗忘态不复活）。
   * 全程同一 BEGIN IMMEDIATE 同步短事务，无 await。
   */
  applyProjection(write: TruthProjectionWrite): TruthProjectionWriteResult {
    const objectKind = write.objectKind.trim();
    const canonicalKey = write.canonicalKey.trim();
    if (!objectKind) throw new Error("truth object_kind 不能为空");
    if (!canonicalKey) throw new Error("truth canonical_key 不能为空");
    const title = write.title;
    const bodyText = write.bodyText;
    const contentHash = truthContentHash(title, bodyText);
    const tokens = tokensColumn(title, bodyText);
    const now = write.now ?? this.isoNow();
    const refs = write.sourceRefs ?? [];

    return inImmediateTx(this.db, () => {
      const existingRow = this.db
        .prepare("SELECT id, object_kind, canonical_key, lifecycle_state, current_version, created_at, updated_at FROM truth_objects WHERE canonical_key = ?")
        .get(canonicalKey) as Row | undefined;

      if (!existingRow) {
        const id = "tr-" + createHash("sha256").update(canonicalKey).digest("hex").slice(0, 24) + "-" + Math.random().toString(36).slice(2, 10);
        this.db
          .prepare(
            `INSERT INTO truth_objects (id, object_kind, canonical_key, lifecycle_state, current_version, created_at, updated_at)
             VALUES (?, ?, ?, 'active', 1, ?, ?)`,
          )
          .run(id, objectKind, canonicalKey, now, now);
        this.db
          .prepare(
            `INSERT INTO truth_versions (object_id, version, content_hash, title, body_text, source_ref_json, tokens, created_at)
             VALUES (?, 1, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, contentHash, title, bodyText, sourceRefJsonOf(refs, contentHash), tokens, now);
        this.upsertSourceRefs(id, refs, contentHash, now);
        return { action: "added", id, version: 1, contentHash };
      }

      const existing = objectFromRow(existingRow);
      const current = this.getCurrentVersion(existing.id);
      if (current && current.contentHash === contentHash) {
        return { action: "unchanged", id: existing.id, version: existing.currentVersion, contentHash };
      }

      const nextVersion = existing.currentVersion + 1;
      this.db
        .prepare(
          `INSERT INTO truth_versions (object_id, version, content_hash, title, body_text, source_ref_json, tokens, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(existing.id, nextVersion, contentHash, title, bodyText, sourceRefJsonOf(refs, contentHash), tokens, now);
      // 遗忘态不可被重新投影复活（隐私硬规则）；其他状态的新版本回到 active。
      const nextState = existing.lifecycleState === "forgotten" ? "forgotten" : "active";
      this.db
        .prepare("UPDATE truth_objects SET current_version = ?, lifecycle_state = ?, updated_at = ? WHERE id = ?")
        .run(nextVersion, nextState, now, existing.id);
      this.upsertSourceRefs(existing.id, refs, contentHash, now);
      return { action: "updated", id: existing.id, version: nextVersion, contentHash };
    });
  }

  private upsertSourceRefs(objectId: string, refs: readonly TruthSourceRefInput[], contentHash: string, now: string): void {
    if (refs.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO truth_source_refs (id, object_id, source_kind, source_id, locator, sha256, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(object_id, source_kind, source_id) DO UPDATE SET
         locator = excluded.locator, sha256 = excluded.sha256`,
    );
    for (const ref of refs) {
      const kind = ref.sourceKind.trim();
      const id = ref.sourceId.trim();
      if (!kind || !id) continue;
      stmt.run(sourceRefId(objectId, kind, id), objectId, kind, id, ref.locator ?? "", ref.sha256 ?? contentHash, now);
    }
  }

  setLifecycleState(keyOrId: string, state: W24TruthLifecycleState): TruthLifecycleChange {
    if (!W24_TRUTH_LIFECYCLE_STATES.includes(state)) throw new Error(`invalid truth lifecycle_state: ${String(state)}`);
    return inImmediateTx(this.db, () => {
      const obj = this.findByKeyOrId(keyOrId);
      if (!obj) return { changed: false, id: null, lifecycleState: null };
      const changed = obj.lifecycleState !== state;
      if (changed) {
        this.db
          .prepare("UPDATE truth_objects SET lifecycle_state = ?, updated_at = ? WHERE id = ?")
          .run(state, this.isoNow(), obj.id);
      }
      return { changed, id: obj.id, lifecycleState: state };
    });
  }

  /** 默认搜索：排除 forgotten 与 superseded；includeSuperseded 可把 superseded 纳入可追溯结果。 */
  search(query: string, options: { readonly limit?: number; readonly includeSuperseded?: boolean } = {}): TruthSearchHit[] {
    const limit = Math.max(1, Math.min(100, Math.trunc(options.limit ?? 20)));
    const plan = buildMatchPlan(query);
    if (!plan.ok || plan.empty || !plan.matchExpr) return [];
    const states = options.includeSuperseded
      ? "('active', 'archived', 'superseded')"
      : "('active', 'archived')";
    const fetchLimit = Math.max(limit * 4, 50);
    let rows: Row[] = [];
    try {
      rows = this.db
        .prepare(
          `SELECT f.object_id AS id, f.version AS version, f.tokens AS tokens,
                  o.object_kind AS object_kind, o.canonical_key AS canonical_key,
                  o.lifecycle_state AS lifecycle_state, o.updated_at AS updated_at,
                  v.title AS title, v.body_text AS body_text, v.content_hash AS content_hash,
                  bm25(truth_fts) AS rank
           FROM truth_fts f
           JOIN truth_objects o ON o.id = f.object_id AND o.current_version = f.version
           JOIN truth_versions v ON v.object_id = f.object_id AND v.version = f.version
           WHERE truth_fts MATCH ? AND o.lifecycle_state IN ${states}
           ORDER BY rank ASC LIMIT ?`,
        )
        .all(plan.matchExpr, fetchLimit) as Row[];
    } catch {
      return [];
    }
    const hits: TruthSearchHit[] = [];
    for (const row of rows) {
      if (!passesCoverageFilter(String(row.tokens ?? ""), plan.coverageTerms, plan.minMatches)) continue;
      hits.push({
        id: str(row.id),
        objectKind: str(row.object_kind),
        canonicalKey: str(row.canonical_key),
        lifecycleState: str(row.lifecycle_state) as W24TruthLifecycleState,
        title: str(row.title),
        snippet: makeSnippet(str(row.body_text), 160),
        version: Number(row.version),
        contentHash: str(row.content_hash),
        updatedAt: str(row.updated_at),
        score: Number(row.rank ?? 0),
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  /** 详情：未遗忘对象可读（含 superseded，便于追溯）；可显式 includeSuperseded=false 排除。 */
  getDetail(idOrKey: string, options: { readonly includeSuperseded?: boolean } = {}): TruthDetail | null {
    const obj = this.findByKeyOrId(idOrKey);
    if (!obj || obj.lifecycleState === "forgotten") return null;
    if (options.includeSuperseded === false && obj.lifecycleState === "superseded") return null;
    const versions = this.listVersions(obj.id);
    const cur = versions.find((v) => v.version === obj.currentVersion) ?? versions.at(-1);
    if (!cur) return null;
    return {
      ...obj,
      title: cur.title,
      bodyText: cur.bodyText,
      contentHash: cur.contentHash,
      sourceRefJson: cur.sourceRefJson,
      versions,
      sourceRefs: this.listSourceRefs(obj.id),
    };
  }

  /** 列表：默认同搜索口径（active + archived，不含 superseded / forgotten）。 */
  list(options: { readonly limit?: number; readonly includeSuperseded?: boolean } = {}): TruthListItem[] {
    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? 50)));
    const states = options.includeSuperseded
      ? "('active', 'archived', 'superseded')"
      : "('active', 'archived')";
    const rows = this.db
      .prepare(
        `SELECT o.id AS id, o.object_kind AS object_kind, o.canonical_key AS canonical_key,
                o.lifecycle_state AS lifecycle_state, o.current_version AS current_version,
                o.updated_at AS updated_at, v.title AS title, v.content_hash AS content_hash
         FROM truth_objects o JOIN truth_versions v ON v.object_id = o.id AND v.version = o.current_version
         WHERE o.lifecycle_state IN ${states}
         ORDER BY o.updated_at DESC, o.id ASC LIMIT ?`,
      )
      .all(limit) as Row[];
    return rows.map((row) => ({
      id: str(row.id),
      objectKind: str(row.object_kind),
      canonicalKey: str(row.canonical_key),
      lifecycleState: str(row.lifecycle_state) as W24TruthLifecycleState,
      currentVersion: Number(row.current_version),
      title: str(row.title),
      contentHash: str(row.content_hash),
      updatedAt: str(row.updated_at),
    }));
  }

  /** 只读：按 object_kind 与（可选）lifecycle_state 列出对象记录（对账用，无 LIMIT）。 */
  listObjectsByKinds(kinds: readonly string[], states?: readonly W24TruthLifecycleState[]): TruthObjectRecord[] {
    if (kinds.length === 0) return [];
    const kindMarks = kinds.map(() => "?").join(", ");
    const stateClause = states && states.length > 0 ? ` AND lifecycle_state IN (${states.map(() => "?").join(", ")})` : "";
    const rows = this.db
      .prepare(
        `SELECT id, object_kind, canonical_key, lifecycle_state, current_version, created_at, updated_at
         FROM truth_objects WHERE object_kind IN (${kindMarks})${stateClause}
         ORDER BY created_at ASC, id ASC`,
      )
      .all(...kinds, ...(states ?? [])) as Row[];
    return rows.map(objectFromRow);
  }

  /** 统计（供路由/诊断只读）。 */
  countByLifecycle(): Record<string, number> {
    const rows = this.db.prepare("SELECT lifecycle_state AS s, COUNT(*) AS n FROM truth_objects GROUP BY lifecycle_state").all() as Row[];
    const out: Record<string, number> = {};
    for (const r of rows) out[str(r.s)] = Number(r.n);
    return out;
  }
}
