import { dirname, join, basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { statSync } from 'node:fs';
import type { EngineForPanel } from '../../domain/engine.ts';
import { readCorpusTextSafe } from '../../domain/redact.ts';
import type { CorpusVolumeView } from '../../domain/corpus-v3.ts';
import type { N1CorpusQuery, N1CorpusSession } from '../../shared/stage-n1-contracts.ts';
import {
  CorpusV3Store, corpusVolumeProbeStats, normalizeCorpusTimestamp, peekVolumeAvailability, rememberVolumeAvailability,
  type CorpusHitKey, type CorpusSessionKey, type CorpusVolumeWithAvailability,
} from '../../storage/corpus-v3-store.ts';
import { openSqlite, type SqlDatabase } from '../../storage/sqlite-engine.ts';
import { N1KnowledgeError, type KnowledgeExtras, required, unwrap } from './knowledge-common.ts';
import { databaseFile } from './knowledge-tree.ts';

export type Row = Record<string, unknown>;
export const bad = (message: string): never => { throw new N1KnowledgeError('INVALID_CORPUS_QUERY', message); };
export function positive(n: number) {
  if (!Number.isSafeInteger(n) || n < 1) bad('请使用有效的正整数');
  return n;
}
export const pageSize = (n: number | undefined, fallback = 40) => Math.min(100, positive(n ?? fallback));
export function session(row: Row, volumeId: string): N1CorpusSession {
  return { volumeId, host: String(row.host), sessionId: String(row.session_id), sessionUid: row.session_uid ? String(row.session_uid) : null,
    title: readCorpusTextSafe(String(row.title || '未命名会话')), workspace: readCorpusTextSafe(String(row.workspace ?? '')),
    projectId: row.project_id ? String(row.project_id) : null, botId: row.bot_id ? String(row.bot_id) : null,
    botName: row.bot_name ? readCorpusTextSafe(String(row.bot_name)) : null,
    lastEventAt: row.last_event_at == null ? null : (normalizeCorpusTimestamp(row.last_event_at) ?? String(row.last_event_at)), segmentCount: Number(row.segments) };
}

export function normalizeFilters(input: N1CorpusQuery) {
  const { timeBucket, verdict, host, projectId, botId } = input;
  if (verdict !== undefined && !['all', 'high_value', 'distilled', 'undistilled'].includes(verdict)) bad('请选择有效的提炼状态');
  const stamp = (raw?: string) => {
    if (raw === undefined) return;
    if (!Number.isFinite(Date.parse(raw))) return bad('请输入有效日期');
    return new Date(raw).toISOString();
  };
  let from = stamp(input.from), to = stamp(input.to);
  if (timeBucket) {
    if (from || to) bad('时间范围和快捷日期只能选择一种');
    const month = /^month:(\d{4})-(0[1-9]|1[0-2])$/.exec(timeBucket);
    if (month) {
      from = new Date(+month[1]!, +month[2]! - 1, 1).toISOString();
      to = new Date(+month[1]!, +month[2]!, 1).toISOString();
    } else {
      if (!['today', '7d', '30d'].includes(timeBucket)) bad('请选择有效的日期范围');
      const day = new Date(); day.setHours(0, 0, 0, 0);
      to = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).toISOString();
      day.setDate(day.getDate() - (timeBucket === 'today' ? 0 : timeBucket === '7d' ? 6 : 29));
      from = day.toISOString();
    }
  }
  if (from && to && from >= to) bad('结束日期应晚于开始日期');
  return { host, projectId, botId, from, to, verdict, includeCold: input.includeCold === true,
    includeSubagents: input.includeSubagents === true, includeAnalyst: input.includeAnalyst === true };
}

export function cursor(raw: string | null | undefined, kind: 'search'): CorpusHitKey | null;
export function cursor(raw: string | null | undefined, kind: 'list'): CorpusSessionKey | null;
export function cursor(raw: string | null | undefined, kind: 'search' | 'list') {
  if (raw == null) return null;
  if (raw.length <= 4096 && /^[\w-]+$/.test(raw)) {
    try {
      const key: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString());
      if (Array.isArray(key) && key.slice(1).every(x => typeof x === 'string' && x)) {
        if (kind === 'search' && key.length === 2 && Number.isSafeInteger(key[0]) && key[0] > 0) return key as CorpusHitKey;
        if (kind === 'list' && key.length === 4 && (key[0] === null || typeof key[0] === 'string')) return key as CorpusSessionKey;
      }
    } catch { /* 统一返回可读提示 */ }
  }
  return bad('翻页位置无效，请重新加载');
}
export const encode = (values: CorpusSessionKey | CorpusHitKey) => Buffer.from(JSON.stringify(values)).toString('base64url');
export const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** W4 O4: read-only schema state of a cold volume (never persists a migration on it). */
export interface CorpusReadSchema {
  readonly legacySchema: boolean;
}

function attach(db: SqlDatabase, path: string, name: 'control' | 'hot') {
  db.prepare(`ATTACH DATABASE ? AS ${name}`).run(`${pathToFileURL(path).href}?mode=ro`);
}

/** 每次查询独占只读连接，关闭时释放附库与读快照。按真实存储位置解析热卷，切库后不复用旧句柄。 */
export class CorpusReads {
  readonly controlPath: string;
  readonly hotPath: string;
  readonly root: string;
  private legacySeen = false;
  constructor(engine: EngineForPanel, control: SqlDatabase | undefined, extra: KnowledgeExtras) {
    const controlPath = databaseFile(control);
    if (!controlPath) throw new N1KnowledgeError('CONTROL_UNAVAILABLE', '暂时无法读取项目归属', 503);
    this.controlPath = controlPath;
    const injected = databaseFile(extra.corpusDb);
    this.hotPath = injected ?? join(unwrap(engine.getStorageLocations()).corpusRoot, 'corpus.sqlite');
    this.root = dirname(this.hotPath);
  }

  private open(path: string) {
    const db = openSqlite(path, { readOnly: true, profile: 'corpus_ro', busyTimeoutMs: 250 });
    try {
      db.exec('PRAGMA query_only=ON');
      attach(db, this.controlPath, 'control');
      if (path !== this.hotPath) attach(db, this.hotPath, 'hot');
      return db;
    } catch (error) { db.close(); throw error; }
  }

  private store(db: SqlDatabase) {
    return new CorpusV3Store({ corpusRoot: this.root, db, readOnly: true });
  }

  /**
   * W4 O4: probe a cold volume's schema STRICTLY READ-ONLY (PRAGMA table_info / user_version).
   * A sealed volume is byte-addressed by its ledger sha256; we must never open it RW or run
   * migrations in place. A pre-0006 volume is read through the read-only compatibility path
   * (normalized time expressions) and flagged `degradedLegacySchema: true` in the DTO.
   * No stale path-only cache: probed on each opened connection (a replaced file is re-probed).
   */
  private schemaOf(db: SqlDatabase): CorpusReadSchema {
    try {
      const uv = db.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined;
      const columns = db.prepare("PRAGMA table_info('corpus_segment')").all().map((row) => String(row.name ?? ''));
      const hasSourceColumns = columns.includes('source_truncated') && columns.includes('source_original_chars');
      const legacySchema = Number(uv?.user_version ?? 0) < 6 || !hasSourceColumns;
      if (legacySchema) this.legacySeen = true;
      return { legacySchema };
    } catch {
      this.legacySeen = true;
      return { legacySchema: true };
    }
  }

  /** True when any read in this instance touched an unmigrated legacy cold volume. */
  get sawLegacySchema(): boolean {
    return this.legacySeen;
  }

  async one<T>(id: string | undefined, run: (db: SqlDatabase, volume: string, schema?: CorpusReadSchema) => T | Promise<T>): Promise<T> {
    const volume = required(id ?? 'hot', '语料卷');
    const hot = this.open(this.hotPath);
    try {
      if (volume === 'hot') return await run(hot, volume);
      const v = this.store(hot).getVolumeMetadata(volume);
      if (!v || basename(v.fileName) !== v.fileName) throw new N1KnowledgeError('VOLUME_MISSING', '归档卷不可用，请检查存储位置', 404);
      if (!this.volumeUsable(v)) throw new N1KnowledgeError('VOLUME_MISSING', '归档卷不可用，请检查存储位置', 404);
      const db = this.open(v.absPath);
      try { return await run(db, volume, this.schemaOf(db)); } finally { db.close(); }
    } finally { hot.close(); }
  }

  /**
   * G3-Y1: single-volume existence/size probe through the short-lived shared cache.
   * A cold miss stats only the one target file (one statSync call); a fresh cache hit does none.
   * The actual open below still runs and propagates any ENOENT — a cached "available" is never
   * allowed to swallow a real open failure.
   */
  private volumeUsable(v: CorpusVolumeView): boolean {
    if (v.status !== 'sealed' && v.status !== 'missing') return false;
    let state = peekVolumeAvailability(this.root, v.volumeId);
    if (state === 'unknown') {
      let usable = false;
      corpusVolumeProbeStats.syncProbeCalls += 1;
      try { usable = statSync(v.absPath).isFile(); } catch { usable = false; }
      state = usable ? 'available' : 'unavailable';
      rememberVolumeAvailability(this.root, v.volumeId, state);
    }
    return state === 'available';
  }

  async each(includeCold: boolean, warnings: string[], run: (db: SqlDatabase, id: string, schema?: CorpusReadSchema) => void | Promise<void>,
    describe?: (volumes: CorpusVolumeWithAvailability[]) => void) {
    const hot = this.open(this.hotPath);
    try {
      await run(hot, 'hot');
      if (!includeCold && !describe) return;
      const volumes = await this.store(hot).listVolumesWithAvailability();
      describe?.(volumes);
      if (!includeCold) return;
      for (const v of volumes) {
        if (v.availability !== 'available' || basename(v.fileName) !== v.fileName
          || (v.status !== 'sealed' && v.status !== 'missing')) { warnings.push('有归档卷尚不可用，已跳过'); continue; }
        await new Promise<void>(done => setImmediate(done));
        try {
          const db = this.open(v.absPath);
          try { await run(db, v.volumeId, this.schemaOf(db)); } finally { db.close(); }
        } catch (e) {
          if (e instanceof N1KnowledgeError) throw e;
          warnings.push('有归档卷读取失败，结果可能不完整');
        }
      }
    } finally { hot.close(); }
  }
}
