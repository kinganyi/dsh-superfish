import { join } from "node:path";
import { verifyEventChain, type StoredEventRow } from "../../domain/events-hashchain.ts";
import type { RestoreVerificationReportDto } from "../../domain/api-contract/contract-storage.ts";
import type { BackupKind, BackupManifest, RestoreCheck, RestoreToSandboxOptions } from "../../storage/backup-restore-service.ts";
import { ensureMigrations, verifyMigrations } from "../../storage/migrator.ts";
import { openSqlite, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import { DB_KINDS, digestFile } from "./backup-orchestrator.ts";

const ledgers = { control: "sf_migrations", memory: "mem_migrations", corpus: "corpus_migrations" } as const;
const businessTables = { control: "sf_events", memory: "mem_entries", corpus: "corpus_segment" } as const;

export interface DatabaseSummary {
  readonly userVersion: number;
  readonly migrationsCount: number;
  readonly rowCounts: Record<string, number>;
  readonly tables: string[];
  readonly eventsMaxSeq: number;
  readonly eventsTailHash: string | null;
}

export function summarizeSnapshot(file: string, kind: BackupKind, userVersion: number,
  rowCounts: Record<string, number>): DatabaseSummary {
  let tail;
  if (kind === "control" && Object.hasOwn(rowCounts, "sf_events")) {
    const db = openSqlite(file, { readOnly: true });
    try { tail = db.prepare("SELECT seq, hash FROM sf_events ORDER BY seq DESC LIMIT 1").get(); }
    finally { db.close(); }
  }
  return { userVersion, rowCounts, tables: Object.keys(rowCounts).sort(), migrationsCount: rowCounts[ledgers[kind]] ?? 0,
    eventsMaxSeq: Number(tail?.seq ?? 0), eventsTailHash: tail ? String(tail.hash) : null };
}

export function isBusinessBackup(manifest: BackupManifest): boolean {
  return DB_KINDS.some(kind => {
    const counts = manifest.databases[kind].rowCounts;
    return Object.hasOwn(counts, ledgers[kind]) || Object.hasOwn(counts, businessTables[kind]);
  });
}

/** Reject partial stores before replay can turn an accidentally empty file into a new valid DB. */
export function hasCompleteBusinessSchema(manifest: BackupManifest): boolean {
  return DB_KINDS.every(kind => {
    const db = manifest.databases[kind];
    return db.migrationsCount > 0 && db.userVersion > 0 && Object.hasOwn(db.rowCounts, businessTables[kind]);
  });
}

/** No live storage initialization: opening SqliteStorage on an unmodified copy of the
 * locations config could follow an absolute corpusRoot back to the running store. */
export function replayMigrations(file: string, kind: string): void {
  if (kind !== "control" && kind !== "memory" && kind !== "corpus") throw new Error("INVALID_DATABASE_KIND");
  const db = openSqlite(file);
  try {
    ensureMigrations(db, kind);
    if (!verifyMigrations(db, kind).ok) throw new Error("MIGRATION_VERIFICATION_FAILED");
  } finally { db.close(); }
}

function withReadOnly<T>(root: string, kind: BackupKind, read: (db: SqlDatabase) => T): T {
  const db = openSqlite(join(root, `${kind}.sqlite`), { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON");
    return read(db);
  } finally { db.close(); }
}

function checkChain(db: SqlDatabase, expected: DatabaseSummary, failures: string[]): void {
  const rows = db.prepare(`SELECT seq,event_id,ts,type,payload,cause_event_id,refs,schema,trace,prev_hash,hash,actor,subject
    FROM sf_events ORDER BY seq`).iterate();
  const chain = verifyEventChain(rows as unknown as Iterable<StoredEventRow>);
  if (!chain.ok) failures.push(`event_chain:firstBrokenSeq=${chain.firstBrokenSeq}`);
  if (chain.headSeq !== expected.eventsMaxSeq || (chain.total ? chain.headHash : null) !== expected.eventsTailHash ||
      chain.total !== (expected.rowCounts.sf_events ?? 0)) failures.push("event_chain:head_or_count_mismatch");
}

/** Only inspect identifiers and hashes from the snapshot; never follow paths from database rows. */
function checkReferences(control: SqlDatabase, memory: SqlDatabase, corpus: SqlDatabase,
  manifest: BackupManifest, failures: string[]): void {
  const counts = manifest.databases.control.rowCounts;
  const files = new Map(manifest.files.map(f => [f.relPath, f.sha256]));
  if (counts.sf_docs) {
    for (const doc of control.prepare("SELECT path,sha256 FROM sf_docs WHERE status='active' AND path LIKE 'docs/%'").iterate()) {
      if (files.get(String(doc.path)) !== doc.sha256) { failures.push("document_ref_mismatch"); break; }
    }
  }
  if (counts.sf_avatar_artifacts) {
    const hashes = new Set(manifest.files.filter(f => /^avatars?\//.test(f.relPath)).map(f => f.sha256));
    for (const r of control.prepare("SELECT sha256 FROM sf_avatar_artifacts WHERE state='staged'").iterate()) {
      if (!hashes.has(String(r.sha256).replace(/^sha256:/,""))) { failures.push("avatar_ref_mismatch"); break; }
    }
  }
  if (manifest.databases.memory.rowCounts.vault_asset) {
    const blobs = new Set(manifest.files.filter(f => f.relPath.startsWith("blobs/")).map(f => f.sha256));
    for (const r of memory.prepare("SELECT baseline_sha256 FROM vault_asset WHERE blob_state='materialized'").iterate()) {
      if (!blobs.has(String(r.baseline_sha256))) { failures.push("blob_ref_mismatch"); break; }
    }
  }
  // A cold segment may legitimately be absent from the hot database.
  if (!manifest.databases.corpus.rowCounts.corpus_volumes) {
    const segment = corpus.prepare("SELECT 1 FROM corpus_segment WHERE id=?");
    for (const table of ["sf_corpus_triage", "sf_analysis_batch_items"]) {
      if (!counts[table]) continue;
      for (const r of control.prepare(`SELECT segment_id FROM ${table} WHERE segment_id IS NOT NULL ORDER BY segment_id DESC LIMIT 100`).iterate()) {
        if (!segment.get(r.segment_id)) { failures.push(`segment_ref_mismatch:${table}`); break; }
      }
    }
  }
}

export function logicalMismatches(root: string, manifest: BackupManifest): string[] {
  const errors: string[] = [];
  if (!isBusinessBackup(manifest)) return errors;
  if (!hasCompleteBusinessSchema(manifest)) return ["incomplete_business_schema"];
  try {
    withReadOnly(root, "control", control => {
      checkChain(control, manifest.databases.control, errors);
      withReadOnly(root, "memory", memory => withReadOnly(root, "corpus", corpus =>
        checkReferences(control, memory, corpus, manifest, errors)));
    });
  } catch { errors.push("logical_read_failed"); }
  return errors;
}

const smokeSql = {
  control: ["SELECT project_id,key,name,status FROM sf_projects ORDER BY project_id LIMIT 8",
    "SELECT doc_id,path,sha256 FROM sf_docs WHERE status='active' ORDER BY doc_id LIMIT 8",
    "SELECT seq,hash FROM sf_events ORDER BY seq DESC LIMIT 1"],
  memory: ["SELECT entry_id,title,body,content_hash FROM mem_entries WHERE status='active' AND ai_visible=1 ORDER BY entry_id LIMIT 8",
    "SELECT entry_id FROM mem_fts WHERE mem_fts MATCH 'superfish' ORDER BY rowid LIMIT 8"],
  corpus: ["SELECT id,session_id,loc,text FROM corpus_segment ORDER BY id DESC LIMIT 8"],
};

function smoke(root: string, kind: BackupKind, business: boolean, manifest: BackupManifest): string {
  return withReadOnly(root, kind, db => {
    if (!business) {
      // Explicit generic SQLite snapshots have no project tables or migration history.
      const name = manifest.databases[kind].tables[0];
      if (!name) throw new Error("EMPTY_DATABASE");
      return String(db.prepare(`SELECT 1 FROM "${name.replaceAll('"','""')}" LIMIT 1`).get() != null);
    }
    if (!verifyMigrations(db, kind, { readOnly: true }).ok) throw new Error("REOPEN_MIGRATIONS_FAILED");
    const rows = smokeSql[kind].map(sql => db.prepare(sql).all());
    return JSON.stringify(rows);
  });
}

export function verificationReport(backupId: string, physical: string[], logical: string[],
  smokeErrors: string[] = ["前置校验未通过，未执行回读"]): RestoreVerificationReportDto {
  const criteria = ([1, 2, 3] as const).map(criterion => {
    const errors = [physical, logical, smokeErrors][criterion - 1]!;
    return { criterion, ok: errors.length === 0, detailZh: errors.length ? errors.join("; ") :
      ["文件、数据库完整性与外键一致", "事件链、行数与引用一致", "隔离回读及重开一致"][criterion - 1]! };
  });
  return { backupId, verifiedAt: new Date().toISOString(), ok: criteria.every(c => c.ok), criteria };
}

/** Adapter operating only on the just-verified staging copy. `replayMigrations` supplied by an
 * application is additive for real SuperFish stores: it cannot turn the built-in replay off. */
export class RestoreVerification {
  async verifySandbox(root: string, manifest: BackupManifest, checks: RestoreCheck[], options: RestoreToSandboxOptions) {
    const business = isBusinessBackup(manifest);
    const physical = checks.filter(c => !c.integrityOk || c.fkViolations !== 0).map(c => `integrity:${c.kind}`);
    const logical = checks.filter(c => !c.rowCountsMatch).map(c => `table_counts_mismatch:${c.kind}`);
    // The service already walked the entire event chain on the sealed backup, then
    // compared the staging bytes to that exact manifest. Recheck after *all* migrations.
    if (physical.length || logical.length) return { ...verificationReport(manifest.backupId, physical, logical), replayed: false };
    const replay = options.replayMigrations ?? (business ? replayMigrations : undefined);
    const errors: string[] = [];
    let replayed = !!replay;
    for (const kind of DB_KINDS) {
      const check = checks.find(c => c.kind === kind)!;
      const file = join(root, `${kind}.sqlite`);
      try {
        if (replay) await replay(file, kind);
        if (business && replay !== replayMigrations) replayMigrations(file, kind);
      } catch {
        replayed = false;
        check.integrityOk = false;
        check.detail = "迁移重放失败";
        errors.push(`migration_replay_failed:${kind}`);
        continue;
      }
    }
    for (const kind of DB_KINDS) {
      const check = checks.find(c => c.kind === kind)!;
      if (!check.integrityOk) continue;
      try {
        withReadOnly(root, kind, db => {
          const result = db.prepare("PRAGMA integrity_check").all();
          check.integrityOk = result.length === 1 && result[0]?.integrity_check === "ok";
          check.fkViolations = db.prepare("PRAGMA foreign_key_check").all().length;
          if (!check.integrityOk || check.fkViolations) physical.push(`post_replay_integrity:${kind}`);
          const core = businessTables[kind];
          if (business && db.prepare(`SELECT count(*) n FROM ${core}`).get()?.n !== manifest.databases[kind].rowCounts[core]) {
            check.rowCountsMatch = false;
            logical.push(`post_replay_count:${kind}`);
          }
        });
        const first = smoke(root, kind, business || replay === replayMigrations, manifest);
        const second = smoke(root, kind, business || replay === replayMigrations, manifest);
        if (first !== second) errors.push(`reopen_mismatch:${kind}`);
      } catch { errors.push(`smoke_failed:${kind}`); }
    }
    if (business) logical.push(...logicalMismatches(root, manifest));
    for (const file of manifest.files) {
      if (file.kind !== "asset") continue;
      try {
        if (digestFile(join(root, file.relPath)) !== file.sha256) errors.push("asset_reopen_mismatch");
      } catch { errors.push("asset_reopen_failed"); }
    }
    return { ...verificationReport(manifest.backupId, physical, logical, errors), replayed };
  }
}
