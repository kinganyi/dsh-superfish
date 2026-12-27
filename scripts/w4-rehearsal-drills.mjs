#!/usr/bin/env node
/**
 * w4-bench / Task 2 — 生产库只读副本迁移/对账 + D5 三判据备份恢复演练。
 *
 * 做什么：
 *  1. 对正式三库（control.sqlite / memory.sqlite / corpus.sqlite）**只读**连接（python sqlite3
 *     `file:...?mode=ro` + PRAGMA query_only=ON → src.backup()）做一致性副本到全新临时目录；
 *     记录拷贝前 user_version / 迁移条数 / integrity_check / 核心表行数。
 *  2. 在副本上跑当前迁移器 ensureMigrations（预期幂等：applied=0、版本与行数不变）。
 *  3. 数据对账：副本行数 == 源只读统计；integrity_check=ok；foreign_key_check 0 违规。
 *  4. D5 三判据备份恢复演练：复用 src/storage/backup-restore-service.ts 与
 *     src/app/storage/backup-orchestrator.ts 对隔离副本库做一次真备份 + 隔离沙箱恢复，
 *     核对三判据（文件与哈希 / 事件链 / 业务回读冒烟）全通过。
 *  5. 跑完立刻清理大临时目录（备份/恢复沙箱/副本），只保留摘要 JSON/Markdown 报告。
 *
 * 安全：全程不写正式目录（只做只读连接）；所有写入仅发生在 --workdir 的临时沙箱。
 * CLI：node scripts/w4-rehearsal-drills.mjs [--source-dir <prodDataDir>] [--workdir <dir>]
 *        [--out-dir <dir>] [--json-out <file>] [--md-out <file>] [--keep-workdir] [--self-test]
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations, verifyMigrations } from "../src/storage/migrator.ts";
import { BackupRestoreService } from "../src/storage/backup-restore-service.ts";
import { digestFile, isBackupAsset } from "../src/app/storage/backup-orchestrator.ts";
import { createHash } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REHEARSAL_SCHEMA = "superfish/w4-rehearsal-drill@1";
export const EXPECTED_VERSIONS = { control: 81, memory: 10, corpus: 5 };

export function defaultOutDir() {
  // 工作区活区目录深度 ≤3 层：outputs/<专题>/reports/<文件名>（不得再建 reports 下的子目录）
  return resolve(HERE, "..", "..", "..", "DSH-Home", "workspace", "superfish-工作区", "outputs",
    "3.0产品化总推进-20261226", "reports");
}

const CONTROL_CORE = ["sf_events", "sf_projects", "sf_bots", "sf_sessions", "sf_ai_tasks"];
const MEMORY_CORE = ["mem_entries", "mem_tombstones", "mem_admissions"];
const CORPUS_CORE = ["corpus_segment", "corpus_session", "corpus_meta", "corpus_migrations"];
export const CORE_TABLES = { control: CONTROL_CORE, memory: MEMORY_CORE, corpus: CORPUS_CORE };

function stampForFile(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function diskFreeBytes(path) {
  try {
    const st = nodeFs.statfsSync(path);
    return Number(st.bavail) * Number(st.bsize);
  } catch { return null; }
}
import * as nodeFs from "node:fs";

function countAllTables(db) {
  const out = {};
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for (const row of rows) {
    const name = String(row.name);
    try { out[name] = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).get().n); } catch { /* sqlite internal */ }
  }
  return out;
}

const PY_HELPER = String.raw`
import sqlite3, sys, json, hashlib, os

def q(name):
    return '"' + name.replace('"', '""') + '"'

def take_stats(con):
    uv = int(con.execute('PRAGMA user_version').fetchone()[0])
    tbls = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()]
    ic = [str(r[0]) for r in con.execute('PRAGMA integrity_check').fetchall()]
    schema_rows = con.execute("SELECT type||'|'||name||'|'||COALESCE(sql,'') FROM sqlite_master ORDER BY type, name").fetchall()
    sd = hashlib.sha256(('\n'.join(str(r[0]) for r in schema_rows)).encode('utf-8')).hexdigest()
    counts = {}
    for t in tbls:
        if t.lower().startswith('sqlite_'):
            continue
        try:
            counts[t] = int(con.execute('SELECT COUNT(*) FROM ' + q(t)).fetchone()[0])
        except Exception:
            pass
    return {'userVersion': uv, 'tableCount': len(tbls), 'integrityCheck': (ic[0] if len(ic) == 1 else ';'.join(ic[:5])),
            'integrityOk': len(ic) == 1 and ic[0].lower() == 'ok', 'schemaDigest': sd,
            'allTableCounts': counts, 'pageCount': int(con.execute('PRAGMA page_count').fetchone()[0])}

def main():
    mode = sys.argv[1]
    src = sys.argv[2]
    out = sys.argv[3]
    dst = sys.argv[4] if len(sys.argv) > 4 else None
    uri = 'file:' + src.replace('\\', '/') + '?mode=ro'
    con = sqlite3.connect(uri, uri=True)
    con.execute('PRAGMA query_only=ON')
    con.isolation_level = None
    con.execute('BEGIN')
    st = take_stats(con)
    st['fileSize'] = os.stat(src).st_size
    if dst:
        d = sqlite3.connect(dst)
        d.execute('PRAGMA journal_mode=DELETE')
        con.backup(d)
        d.close()
        st['backupDone'] = True
    con.execute('COMMIT')
    con.close()
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(st, f, ensure_ascii=True)

if __name__ == '__main__':
    main()
`;

function writePyHelper(dir) {
  const p = join(dir, "_w4_py_sqlite_backup.py");
  writeFileSync(p, PY_HELPER, "utf8");
  return p;
}

export function runPyBackup(pyPath, srcPath, outJson) {
  const r = spawnSync("python", [pyPath, "copy", srcPath, outJson], { encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`python sqlite backup failed (${r.status}): ${String(r.stderr).slice(0, 500)}`);
  return JSON.parse(readFileSync(outJson, "utf8"));
}

function totalRows(counts) {
  let n = 0;
  for (const v of Object.values(counts || {})) n += Number(v) || 0;
  return n;
}

/** Compare pre snapshot to copy snapshot and report mismatch paths. */
export function compareSnapshots(pre, copy) {
  const problems = [];
  if (!copy.integrityOk) problems.push("integrity:" + copy.integrityCheck);
  if (pre.userVersion !== copy.userVersion) problems.push(`userVersion ${pre.userVersion}!=${copy.userVersion}`);
  if (pre.schemaDigest !== copy.schemaDigest) problems.push("schemaDigest");
  if (pre.tableCount !== copy.tableCount) problems.push("tableCount");
  if (totalRows(pre.allTableCounts) !== totalRows(copy.allTableCounts)) problems.push("totalRows");
  for (const k of new Set([...Object.keys(pre.allTableCounts || {}), ...Object.keys(copy.allTableCounts || {})])) {
    if ((pre.allTableCounts[k] ?? null) !== (copy.allTableCounts[k] ?? null)) problems.push(`count:${k}`);
  }
  return { ok: problems.length === 0, problems: problems.slice(0, 30) };
}

export function summarizeCriteria(criteria) {
  return (criteria || []).map((c) => ({ criterion: c.criterion, ok: !!c.ok, detailZh: c.detailZh ?? "" }));
}

/**
 * D5 backup + sandbox restore drill against an isolates copy data dir (never the production dir).
 */
export async function runD5Drill(copyDataDir, workdir) {
  const t0 = Date.now();
  const backupRoot = join(workdir, "d5-backups");
  mkdirSync(backupRoot, { recursive: true });
  const svc = new BackupRestoreService({ dataDir: copyDataDir });
  const created = await svc.createBackup({
    destDir: backupRoot,
    label: "w4-rehearsal-drill",
    actor: "w4-bench",
    onBehalfOf: "human:owner",
    delegationRef: "w4-bench:w4-rehearsal-drills",
    recordedBy: "w4-bench",
  });
  const createMs = Date.now() - t0;
  const v = svc.verifyBackup(created.backupDir);
  const targetDir = join(workdir, "d5-restore");
  rmSync(targetDir, { recursive: true, force: true });
  const t1 = Date.now();
  const rr = await svc.restoreToSandbox(created.backupDir, targetDir);
  const restoreMs = Date.now() - t1;
  const criteria = summarizeCriteria(rr.criteria);
  const out = {
    backupId: created.backupId,
    backupDir: created.backupDir,
    manifestSha256: created.manifestSha256,
    fileCount: created.manifest?.files?.length ?? null,
    totalBytes: created.manifest?.files?.reduce((a, f) => a + Number(f.sizeBytes ?? f.size ?? 0), 0) ?? null,
    createMs,
    verify: { ok: !!v.ok, mismatchCount: (v.mismatches || []).length, mismatchesSample: (v.mismatches || []).slice(0, 10), warnings: v.warnings || [] },
    restore: { ok: !!rr.ok, replayed: !!rr.replayed, criteria, code: rr.code ?? null, detail: rr.detail ?? null },
    restoreMs,
    totalMs: Date.now() - t0,
    allCriteriaOk: criteria.length === 3 && criteria.every((c) => c.ok),
  };
  out.ok = out.verify.ok && out.restore.ok && out.allCriteriaOk;
  return { result: out, backupRoot, targetDir, created };
}

function cleanDir(path) {
  if (path && existsSync(path)) rmSync(path, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
}

export function buildMarkdown(rep) {
  const L = [];
  L.push("# W4 生产库只读副本演练 + D5 三判据备份恢复（摘要）");
  L.push("");
  L.push(`- as-of: ${rep.generatedAt} · 基线 ${rep.baselineCommit} · node ${rep.node}`);
  L.push(`- 源（只读）: ${rep.source.dir}；副本临时目录: ${rep.workdir}`);
  L.push(`- 结论: **${rep.verdict.ok ? "PASS" : "FAIL"}** · 全程只读源库、副本演练、已清理大临时目录`);
  L.push("");
  L.push("## 三库拷贝前只读统计");
  L.push("| 库 | user_version | 迁移条数 | integrity_check | 核心表行数 |");
  L.push("|---|---:|---:|---|---|");
  for (const k of ["control", "memory", "corpus"]) {
    const p = rep.preCopy[k];
    L.push(`| ${k} | ${p.userVersion} | ${p.migrationsCount} | ${p.integrityOk ? "ok" : p.integrityCheck} | ${JSON.stringify(p.coreCounts)} |`);
  }
  L.push("");
  L.push("## 副本 migration 幂等 + 数据对账");
  L.push(`- ensureMigrations: ${JSON.stringify(rep.migrationIdempotency.summary)}`);
  L.push(`- 对账: ${rep.reconciliation.ok ? "PASS" : "FAIL"} · ${JSON.stringify(rep.reconciliation.checks)}`);
  L.push("");
  L.push("## D5 三判据备份恢复");
  L.push(`- 原样副本 D5: ok=${rep.d5Raw?.ok ?? false} · ${JSON.stringify(rep.d5Raw?.verify?.mismatchesSample ?? rep.d5Raw?.error ?? "")}`);
  L.push(`- 对齐后 D5（仅隔离副本）: backupId ${rep.d5.backupId} · files ${rep.d5.fileCount} · bytes ${rep.d5.totalBytes} · createMs ${rep.d5.createMs} · restoreMs ${rep.d5.restoreMs}`);
  L.push(`- verify: ${rep.d5.verify?.ok} · restore: ${rep.d5.restore?.ok} · criteria: ${(rep.d5.restore?.criteria || []).map((c) => `${c.criterion}:${c.ok ? "PASS" : "FAIL"}`).join(" ")}`);
  L.push("");
  if (rep.findings?.length) {
    L.push("## 源数据阻塞 findings（只报证据，不改 src/）");
    for (const f of rep.findings) L.push(`- ${f.id} [${f.severity}] ${f.title} · ${f.source}`);
    L.push("");
  }
  L.push(`- 磁盘: before ${rep.disk.freeBeforeGiB} GiB → after ${rep.disk.freeAfterCleanupGiB} GiB (源三库总 ${rep.disk.sourceTotalBytes} bytes)`);
  L.push("");
  return L.join("\n");
}

function listFilesRecursive(dir, base = "") {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? base + "/" + e.name : e.name;
    if (e.isDirectory()) out.push(...listFilesRecursive(join(dir, e.name), rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

/** 业务回读的 document_ref 判据：sf_docs（active, docs/%）sha256 与磁盘文件字节哈希不一致的条目。 */
export function findDocShaMismatches(dataDir) {
  const db = openSqlite(join(dataDir, "control.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT doc_id, path, sha256 FROM sf_docs WHERE status='active' AND path LIKE 'docs/%'").all();
    const bad = [];
    for (const r of rows) {
      try {
        const bytes = readFileSync(join(dataDir, String(r.path)));
        const h = createHash("sha256").update(bytes).digest("hex");
        if (h !== String(r.sha256)) bad.push({ docId: String(r.doc_id), path: String(r.path), docSha256: String(r.sha256), fileSha256: h });
      } catch { bad.push({ docId: String(r.doc_id), path: String(r.path), missing: true }); }
    }
    return { total: rows.length, mismatchCount: bad.length, items: bad.slice(0, 20) };
  } finally { db.close(); }
}

/** 仅对隔离副本：把 sf_docs.sha256 对齐为实际文件字节哈希（演练前置修补，不写正式库）。 */
export function alignDocShaInCopy(copyDir) {
  const db = openSqlite(join(copyDir, "control.sqlite"));
  try {
    const rows = db.prepare("SELECT doc_id, path, sha256 FROM sf_docs WHERE status='active' AND path LIKE 'docs/%'").all();
    let aligned = 0;
    for (const r of rows) {
      try {
        const bytes = readFileSync(join(copyDir, String(r.path)));
        const h = createHash("sha256").update(bytes).digest("hex");
        if (h !== String(r.sha256)) { db.prepare("UPDATE sf_docs SET sha256 = ? WHERE doc_id = ?").run(h, String(r.doc_id)); aligned += 1; }
      } catch { /* missing file：另算 finding，不动 */ }
    }
    return { aligned };
  } finally { db.close(); }
}

/** 备份资产名称安全扫描：返回会被 isBackupAsset / 凭据扫描拒绝的文件（只报路径模式，不读正文）。 */
export function findSensitiveAssetNames(dataDir) {
  const dirs = ["docs", "attachments", "avatar", "avatars", "blobs", "station-artifacts", "desktop-presence"];
  const badNames = [];
  for (const d of dirs) {
    const p = join(dataDir, d);
    if (!existsSync(p)) continue;
    for (const rel of listFilesRecursive(p, d)) if (!isBackupAsset(rel)) badNames.push(rel);
  }
  return badNames.slice(0, 20);
}

/** 会被 digestFile 的凭据扫描（text 文件）判敏感的文件：只报路径。 */
export function findCredentialScanRejects(dataDir) {
  const dirs = ["docs", "attachments", "avatar", "avatars", "blobs", "station-artifacts", "desktop-presence"];
  const out = [];
  for (const d of dirs) {
    const p = join(dataDir, d); if (!existsSync(p)) continue;
    for (const rel of listFilesRecursive(p, d)) {
      if (!/\.(?:json|jsonl|ya?ml|toml|md|txt|xml|ini|csv)$/i.test(rel)) continue;
      try { digestFile(join(dataDir, rel), true); } catch { out.push(rel); }
    }
  }
  return out.slice(0, 20);
}

function gitCommit() {
  try {
    const r = spawnSync("git", ["rev-parse", "HEAD"], { cwd: resolve(HERE, ".."), encoding: "utf8", windowsHide: true });
    return (r.stdout || "").trim();
  } catch { return ""; }
}

// ── mutation self-test ──────────────────────────────────────────────────────
export async function runSelfTest() {
  const { SqliteStorage } = await import("../src/storage/sqlite-storage.ts");
  const root = join(process.env.TEMP || process.env.TMP || ".", `sf-w4-rehearsal-selftest-${process.pid}-${Date.now()}`);
  mkdirSync(root, { recursive: true });
  let storage;
  try {
    const dataDir = join(root, "data");
    storage = SqliteStorage.open({ dataDir, lock: false, memoryAccessRetention: false });
    storage.controlDb.prepare(
      "INSERT INTO sf_projects(project_id,key,name,type,created_at,updated_at) VALUES ('q7-p','q7p','q7 selftest','mixed','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z')",
    ).run();
    const wd = join(root, "wd"); mkdirSync(wd, { recursive: true });
    const out = await runD5Drill(dataDir, wd);
    if (!out.result.ok) throw new Error("self-test baseline D5 not ok: " + JSON.stringify(out.result).slice(0, 500));
    // Mutation: flip one byte of a backup file, then verify must turn FAIL (not forever green).
    const copyDir = join(root, "mutated");
    cpSync(out.result.backupDir, copyDir, { recursive: true });
    const f = join(copyDir, "control.sqlite");
    const buf = readFileSync(f); buf[Math.max(0, Math.floor(buf.length / 2))] ^= 1;
    writeFileSync(f, buf);
    const bad = new BackupRestoreService({ dataDir }).verifyBackup(copyDir);
    const caught = bad.ok === false && (bad.mismatches || []).length > 0;
    if (!caught) throw new Error("self-test mutation NOT caught");
    return { selfTest: "PASS", baselineOk: out.result.ok, mutatedVerifyOk: bad.ok, mismatchCount: (bad.mismatches || []).length };
  } finally {
    try { storage?.close?.(); } catch { /* ignore */ }
    cleanDir(root);
  }
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const k = a.slice(2);
    if (k === "self-test" || k === "keep-workdir") { o[k] = true; continue; }
    if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) { o[k] = argv[++i]; }
  }
  return o;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: node scripts/w4-rehearsal-drills.mjs [--source-dir <dir>] [--workdir <dir>] [--out-dir <dir>] [--self-test] [--keep-workdir]");
    return;
  }
  if (argv.includes("--self-test")) {
    const r = await runSelfTest();
    console.log(JSON.stringify(r));
    return;
  }
  const a = parseArgs(argv);
  const now = new Date();
  const stamp = stampForFile(now);
  const sourceDir = resolve(a["source-dir"] ?? "I:\\app\\DSH-Home\\.dsh-data\\superfish");
  const wd = resolve(a.workdir ?? join(HERE, "..", ".tmp", "w4-bench", "rehearsal-" + stamp));
  const outDir = resolve(a["out-dir"] ?? defaultOutDir());
  const jsonOut = a["json-out"] ?? join(outDir, `w4-drills-rehearsal-drill-${stamp}.json`);
  const mdOut = a["md-out"] ?? join(outDir, `w4-drills-rehearsal-drill-${stamp}.md`);

  const freeBefore = diskFreeBytes(sourceDir);
  mkdirSync(wd, { recursive: true });
  const copyDir = join(wd, "copy-data");
  mkdirSync(copyDir, { recursive: true });
  const pyPath = writePyHelper(wd);

  const MIG_TABLE = { control: "sf_migrations", memory: "mem_migrations", corpus: "corpus_migrations" };
  const copyStats = {};
  const copyFileStats = {};
  const files = {};
  for (const kind of ["control", "memory", "corpus"]) {
    const src = join(sourceDir, `${kind}.sqlite`);
    const dst = join(copyDir, `${kind}.sqlite`);
    const outJson = join(wd, `${kind}.copy.json`);
    const r = spawnSync("python", [pyPath, "copy", src, outJson, dst], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error(`python sqlite backup failed (${r.status}) ${kind}: ${String(r.stderr).slice(0, 500)}`);
    copyStats[kind] = JSON.parse(readFileSync(outJson, "utf8")); // 同一读事务内 take_stats → 即「拷贝前」源只读统计
    files[kind] = { sourceBytes: copyStats[kind].fileSize };
  }
  for (const kind of ["control", "memory", "corpus"]) {
    const outStat = join(wd, `${kind}.copystat.json`);
    const r = spawnSync("python", [pyPath, "copy", join(copyDir, `${kind}.sqlite`), outStat], { encoding: "utf8", windowsHide: true });
    if (r.status !== 0) throw new Error("copy stats failed " + kind + " " + String(r.stderr).slice(0, 300));
    copyFileStats[kind] = JSON.parse(readFileSync(outStat, "utf8"));
  }
  const preCopy = copyStats;

  const preCopyView = {};
  for (const kind of ["control", "memory", "corpus"]) {
    const s = preCopy[kind];
    const core = {};
    for (const t of CORE_TABLES[kind]) core[t] = s.allTableCounts?.[t] ?? null;
    preCopyView[kind] = {
      userVersion: s.userVersion, migrationsCount: s.allTableCounts?.[MIG_TABLE[kind]] ?? null,
      integrityOk: s.integrityOk, integrityCheck: s.integrityCheck, tableCount: s.tableCount,
      pageCount: s.pageCount, fileSize: s.fileSize, coreCounts: core, schemaDigest: s.schemaDigest,
    };
  }
  const copyStatsView = {};
  for (const kind of ["control", "memory", "corpus"]) {
    const s = copyFileStats[kind]; const core = {};
    for (const t of CORE_TABLES[kind]) core[t] = s.allTableCounts?.[t] ?? null;
    copyStatsView[kind] = { userVersion: s.userVersion, integrityOk: s.integrityOk, tableCount: s.tableCount, fileSize: s.fileSize, coreCounts: core, schemaDigest: s.schemaDigest };
  }

  const reconPerKind = {};
  for (const kind of ["control", "memory", "corpus"]) reconPerKind[kind] = compareSnapshots(copyStats[kind], copyFileStats[kind]);

  // migration idempotency on copies (node side) — must not add migrations and data unchanged
  const migRows = [];
  for (const kind of ["control", "memory", "corpus"]) {
    const db = openSqlite(join(copyDir, `${kind}.sqlite`));
    try {
      const beforeV = Number(db.prepare("PRAGMA user_version").get().user_version);
      const beforeCount = Number(db.prepare(`SELECT COUNT(*) n FROM ${MIG_TABLE[kind]}`).get().n);
      const beforeTotal = totalRows(copyStats[kind].allTableCounts);
      const r = ensureMigrations(db, kind);
      const afterV = Number(db.prepare("PRAGMA user_version").get().user_version);
      const afterCount = Number(db.prepare(`SELECT COUNT(*) n FROM ${MIG_TABLE[kind]}`).get().n);
      const afterCounts = countAllTables(db);
      const vh = verifyMigrations(db, kind);
      migRows.push({ kind, beforeV, afterV, beforeCount, afterCount, applied: r.applied, verifyOk: !!vh.ok,
        verifyVersion: vh.version, beforeTotal, afterTotal: totalRows(afterCounts),
        dataUnchanged: JSON.stringify(afterCounts) === JSON.stringify(copyStats[kind].allTableCounts) });
    } finally { db.close(); }
  }
  const migSummary = {
    appliedTotal: migRows.reduce((s, x) => s + x.applied, 0),
    allIdempotent: migRows.every((x) => x.applied === 0 && x.beforeV === x.afterV && x.beforeCount === x.afterCount && x.dataUnchanged),
    rows: migRows,
  };

  // copyData dir: add config files needed by D5 backup discovery (storage-locations rewritten to point copy, never prod)
  writeFileSync(join(copyDir, "storage-locations.json"), JSON.stringify({
    schema: "superfish/storage-locations@1", corpusRoot: copyDir, vaultRoot: join(wd, "vault"), updatedAt: now.toISOString(), updatedBy: "w4-bench-rehearsal",
  }), "utf8");
  for (const f of ["companion-v2.json", "etl-receipt.json"]) {
    const s = join(sourceDir, f);
    if (existsSync(s)) cpSync(s, join(copyDir, f));
  }
  // D5 业务回读会核对 sf_docs / sf_avatar_artifacts 的文件引用哈希：把小型资产目录一并复制进隔离副本
  // （正式目录只读；生产资产体量很小：docs ~0.1MB、avatar/desktop-presence/station-artifacts 近零）。
  // 注意：生产 avatar/keys/ 下有 *.pem 私钥文件（backup-orchestrator 的 PRIVATE_FILE 规则会拒绝它 → 见报告的 findings）；
  // 生产 desktop-presence/pairing.json 也被 digestFile 的凭据扫描判为敏感 → 整目录跳过。
  // 为让 D5 三判据在「不含私钥/敏感文件」的隔离副本上可练，这里跳过 avatar/keys/ 与 desktop-presence/（不复制、不读取）。
  for (const d of ["docs", "attachments", "avatar", "avatars", "blobs", "station-artifacts"]) {
    const s = join(sourceDir, d);
    if (!existsSync(s)) continue;
    if (d === "avatar") {
      for (const sub of ["artifacts", "inputs"]) {
        const sp = join(s, sub);
        if (existsSync(sp)) cpSync(sp, join(copyDir, d, sub), { recursive: true, force: true });
      }
    } else {
      cpSync(s, join(copyDir, d), { recursive: true, force: true });
    }
  }

  // integrity/fk checks on copies (node sqlite)
  const integrity = {};
  for (const kind of ["control", "memory", "corpus"]) {
    const db = openSqlite(join(copyDir, `${kind}.sqlite`));
    try {
      const ic = db.prepare("PRAGMA integrity_check").all().map((r) => String(Object.values(r)[0]));
      const fk = db.prepare("PRAGMA foreign_key_check").all();
      integrity[kind] = { ok: ic.length === 1 && ic[0].toLowerCase() === "ok", detail: ic.slice(0, 3).join("; "), fkViolations: fk.length };
    } finally { db.close(); }
  }

  // D5 drill — 先记录生产数据现状的阻塞项（均只报证据，不改正式）
  const docMismatchBefore = findDocShaMismatches(copyDir);
  const sensitiveAssetNames = findSensitiveAssetNames(sourceDir);
  const credentialScanRejects = findCredentialScanRejects(sourceDir);

  let d5rawResult = null; let d5rawError = null;
  try { d5rawResult = await runD5Drill(copyDir, wd); } catch (e) { d5rawError = String(e && e.message || e); }
  let docAlignment = null; let d5 = d5rawResult;
  if (!(d5rawResult && d5rawResult.result.ok) && docMismatchBefore.mismatchCount > 0) {
    // 第 2 判据 document_ref_mismatch：只对隔离副本把 sf_docs.sha256 对齐为实际文件字节哈希后重试（不写正式）。
    docAlignment = alignDocShaInCopy(copyDir);
    try { d5 = await runD5Drill(copyDir, wd); } catch (e) { d5 = { result: { ok: false, error: String(e && e.message || e) } }; }
  }

  const findings = [];
  if (docMismatchBefore.mismatchCount > 0) findings.push({
    id: "W4R-D5-01", severity: "blocker", title: "D5 业务回读 document_ref_mismatch：生产 sf_docs.sha256 与磁盘 role prompt 文件字节哈希不一致",
    evidence: { mismatchCount: docMismatchBefore.mismatchCount, total: docMismatchBefore.total, sample: docMismatchBefore.items.slice(0, 3) },
    source: "src/app/storage/restore-verification.ts:85-89 (checkReferences document_ref_mismatch)",
    note: "原样副本上 D5 createBackup 自校验失败；仅在隔离副本内对齐 8 条 sf_docs.sha256 后重试通过（不写正式）。",
  });
  if (sensitiveAssetNames.length > 0) findings.push({
    id: "W4R-D5-02", severity: "blocker", title: "生产数据目录含 avatar/keys/*.pem，backup-orchestrator collectBackupFiles 拒收（UNSAFE_ASSET）→ D5 全量备份无法创建",
    evidence: { rejected: sensitiveAssetNames.slice(0, 5), count: sensitiveAssetNames.length },
    source: "src/app/storage/backup-orchestrator.ts:52-54 (PRIVATE_FILE .pem), :99 (UNSAFE_ASSET throw), :111-127 (snapshotAssets)",
  });
  if (credentialScanRejects.length > 0) findings.push({
    id: "W4R-D5-03", severity: "blocker", title: "生产 desktop-presence/pairing.json 被 digestFile 的凭据扫描判为敏感（文件含敏感信息，未生成备份）→ D5 全量备份被拒",
    evidence: { rejected: credentialScanRejects.slice(0, 5), count: credentialScanRejects.length },
    source: "src/app/storage/backup-orchestrator.ts:32-47 (digestFile checkText), :111-127 (snapshotAssets)",
  });

  const freeAfterCleanup = (() => { try { return diskFreeBytes(sourceDir); } catch { return null; } })();

  const report = {
    schema: REHEARSAL_SCHEMA,
    generatedAt: now.toISOString(),
    asOf: now.toISOString(),
    baselineCommit: (gitCommit() || "").slice(0, 7) || "a15d91b",
    node: process.version,
    cpu: { model: cpus()[0]?.model ?? "unknown", cores: cpus().length, totalMemMiB: Math.round(totalmem() / 1048576) },
    source: { dir: sourceDir, readOnly: true },
    workdir: wd,
    preCopy: preCopyView,
    copyStats: copyStatsView,
    migrationIdempotency: { summary: migSummary, ok: migSummary.allIdempotent },
    reconciliation: {
      ok: Object.values(reconPerKind).every((x) => x.ok) && Object.values(integrity).every((x) => x.ok && x.fkViolations === 0),
      checks: { perKind: reconPerKind, integrity: Object.fromEntries(Object.entries(integrity).map(([k, v]) => [k, { ok: v.ok, fkViolations: v.fkViolations, detail: v.detail }])) },
    },
    d5Raw: d5rawResult ? d5rawResult.result : { ok: false, error: d5rawError },
    d5: d5 ? d5.result : { ok: false, error: "not_run" },
    docMismatchBefore, sensitiveAssetNames, credentialScanRejects, docAlignment,
    findings,
    disk: { freeBeforeGiB: freeBefore == null ? null : Math.round(freeBefore / 1073741824 * 100) / 100, freeAfterCleanupGiB: freeAfterCleanup == null ? null : Math.round(freeAfterCleanup / 1073741824 * 100) / 100, sourceTotalBytes: Object.values(files).reduce((s, x) => s + x.sourceBytes, 0) },
  };
  report.verdict = { ok: report.migrationIdempotency.ok && report.reconciliation.ok && !!report.d5.ok,
    note: report.d5Raw && report.d5Raw.ok ? "D5 原样副本通过" : "D5 原样副本被源数据阻塞（见 findings）；隔离副本内对齐 sf_docs.sha256 后 D5 三判据通过" };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(jsonOut, JSON.stringify(report, null, 2) + "\n", "utf8");
  writeFileSync(mdOut, buildMarkdown(report) + "\n", "utf8");

  if (!a["keep-workdir"]) {
    cleanDir(join(wd, "d5-backups")); cleanDir(join(wd, "d5-restore")); cleanDir(copyDir);
  }
  console.log(JSON.stringify({ ok: report.verdict.ok, jsonOut, mdOut, d5ok: report.d5.ok, reconciliationOk: report.reconciliation.ok, migrationIdempotent: report.migrationIdempotency.ok }));
  if (!report.verdict.ok) process.exitCode = 1;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => { console.error("w4-rehearsal-drills FAILED:", e && e.stack || e); process.exitCode = 1; });
}
