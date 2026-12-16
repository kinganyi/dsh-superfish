#!/usr/bin/env node
/**
 * archive-audit-noise-v29.mjs — v29「旧 outcome.read deny 审计噪声归档」一次性运维脚本
 * ---------------------------------------------------------------------------------------------
 * 背景（用户 2026-12-15 拍板，见工作区 .tmp/v29-loop-fix/DESIGN.md 第三节）：
 *   sf_audit 里堆积了大量旧的 `action='outcome.read' AND decision='deny'` 行（生产只读实测约 32,035 条）。
 *   按拍板：不直接 DELETE 了事，而是带备份/条数对账/可一键回滚地「移入 sf_audit_archive」，
 *   sf_audit 继续保留 append-only 的 no_update / no_delete 触发器与不可变语义。
 *
 * 安全契约：
 *   - 默认 DRY-RUN：仅以 `readOnly: true` 打开 control.sqlite，只读打印待归档数 / archive 表是否存在 /
 *     触发器状态 / 时间范围；不写文件、不建目录、退出 0。
 *   - 只有显式 `--apply` 才写：
 *       1) 用 node:sqlite `backup()` 把 control.sqlite 在线一致备份到备份目录（默认
 *          <backup-root>/<timestamp>/control.sqlite），打印路径；
 *       2) 单个 `BEGIN IMMEDIATE` 事务内：
 *            - 若 sf_audit_archive 不存在则创建（与 sf_audit 全部列同构 + `archive_batch TEXT NOT NULL`
 *              + `archived_at TEXT NOT NULL`）；若已存在则校验列并补齐缺失的两列；
 *            - `INSERT OR IGNORE INTO sf_audit_archive (全部审计列, archive_batch, archived_at)
 *              SELECT 全部审计列, batch, now FROM sf_audit WHERE action='outcome.read' AND decision='deny'`；
 *            - 校验插入条数 == 待归档条数，且 archive 新行与 sf_audit 原行逐列一致；
 *            - DROP TRIGGER IF EXISTS trg_sf_audit_no_delete → DELETE 上述条件的行（校验 changes 相等）；
 *            - 重建 `trg_sf_audit_no_delete`（保留 trg_sf_audit_no_update 不动）；
 *            - 校验剩余待归档=0、批次条数、触发器存在、PRAGMA integrity_check=ok → COMMIT。
 *          任一步失败 ROLLBACK，并在异常路径确认/恢复 no_delete 触发器（DDL 在 SQLite 中可事务回滚）。
 *       3) 提交后只读复核 + 写 receipt（含 batch、before/after counts、archivedCount、backupPath 等）。
 *     幂等：待归档 0 条 → alreadyApplied，不写文件、不建备份目录。
 *   - `--rollback --receipt <path>`：读取 apply 写出的 receipt；先备份当前 control.sqlite
 *     （`control-pre-rollback.sqlite`），再在一个 `BEGIN IMMEDIATE` 事务内把该 batch 的 archive 行
 *     `INSERT OR IGNORE` 回 sf_audit → 逐列对账 → 删除该 batch 的 archive 行 → 校验触发器仍在/条数一致 → COMMIT；
 *     写回滚 receipt（receipt-audit-noise-rollback.json）。已回滚（archive 无该 batch 行）→ alreadyRolledBack 幂等退出 0。
 *   - 只归档 `action='outcome.read' AND decision='deny'`，不动其它任何审计行。
 *   - busy_timeout=10000ms；不触碰 memory.sqlite / corpus.sqlite / 其它文件；不写密钥。
 *
 * 生产执行建议（本脚本不会自动执行 apply，也不会自行停/启 autopilot）：
 *   1) 先 `node scripts/archive-audit-noise-v29.mjs` 只读确认待归档数；
 *   2) 建议暂停 autopilot 与宿主写入（如 `node tools/analysis-autopilot.mjs stop`，等待在途批次结束），
 *      避免归档删除期间有并发写入与备份快照交错；busy_timeout 只是最后一道等待保护；
 *   3) `node scripts/archive-audit-noise-v29.mjs --apply`，记录输出 batch / backupPath / receipt；
 *   4) 需要撤销：`node scripts/archive-audit-noise-v29.mjs --rollback --receipt <path>`；
 *   5) 恢复 autopilot。
 *
 * 用法：node scripts/archive-audit-noise-v29.mjs [--help]
 *       node scripts/archive-audit-noise-v29.mjs [--dry-run] [--data-dir <dir>] [--backup-dir <dir>]
 *       node scripts/archive-audit-noise-v29.mjs --apply [--data-dir <dir>] [--backup-dir <dir>]
 *       node scripts/archive-audit-noise-v29.mjs --rollback --receipt <path> [--data-dir <dir>] [--backup-dir <dir>]
 *       node scripts/archive-audit-noise-v29.mjs --selftest
 *
 * 退出码：0 成功 / 幂等 / DRY-RUN 有效；1 校验或执行失败；2 用法错误。
 * 运行时：系统 node v26 的 node:sqlite（DatabaseSync / backup）；UTF-8 无 BOM、LF。
 */
import { DatabaseSync, backup } from "node:sqlite";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";

const TOOL = "archive-audit-noise-v29";
const VERSION = 1;
const DEFAULT_DATA_DIR = process.env.SUPERFISH_DATA_DIR || join(homedir(), ".dsh-data", "superfish");
const DEFAULT_BACKUP_ROOT = process.env.SUPERFISH_BACKUP_DIR || join(homedir(), ".dsh-backups", "superfish");
const BUSY_TIMEOUT_MS = 10000;

const AUDIT_TABLE = "sf_audit";
const ARCHIVE_TABLE = "sf_audit_archive";
const PREDICATE_SQL = "action = 'outcome.read' AND decision = 'deny'";
const TRIGGER_NO_DELETE = "trg_sf_audit_no_delete";
const TRIGGER_NO_UPDATE = "trg_sf_audit_no_update";
const CREATE_NO_DELETE_TRIGGER_SQL =
  "CREATE TRIGGER " + TRIGGER_NO_DELETE + "\nBEFORE DELETE ON sf_audit\nBEGIN\n  SELECT RAISE(ABORT, 'SF_AUDIT_IMMUTABLE: sf_audit cannot be deleted');\nEND";
// 0001 建表（11 列）+ 0003 四格列（on_behalf_of / recorded_by / delegation_ref，共 14 列）。
const EXPECTED_AUDIT_COLUMNS = [
  "audit_id",
  "ts",
  "actor_kind",
  "actor_id",
  "action",
  "target_kind",
  "target_id",
  "decision",
  "reason",
  "trace_id",
  "event_id",
  "on_behalf_of",
  "recorded_by",
  "delegation_ref",
];
const ARCHIVE_EXTRA_COLUMNS = ["archive_batch", "archived_at"];

const USAGE = `
${TOOL} — 归档旧 sf_audit(action='outcome.read' AND decision='deny') 到 sf_audit_archive（默认 DRY-RUN，只读）

用法：
  node scripts/${TOOL}.mjs [--dry-run] [--data-dir <dir>] [--backup-dir <dir>]
  node scripts/${TOOL}.mjs --apply [--data-dir <dir>] [--backup-dir <dir>]
  node scripts/${TOOL}.mjs --rollback --receipt <path> [--data-dir <dir>] [--backup-dir <dir>]
  node scripts/${TOOL}.mjs --selftest
  node scripts/${TOOL}.mjs --help

选项：
  --dry-run            只读打印待归档数 / archive 表是否存在 / 触发器 / 时间范围；不写任何文件（默认行为）。
  --apply              写操作：backup() 备份 -> 单事务 INSERT 到 archive（保留全部字段 + archive_batch/archived_at）
                       -> 逐列对账 -> 临时摘除 no_delete 触发器后按条件 DELETE sf_audit -> 重建 no_delete 触发器
                       -> integrity_check -> COMMIT -> 写 receipt-audit-noise.json。待归档 0 条时幂等 alreadyApplied。
  --rollback           读 --receipt，先备份当前库，再在单事务内把该 batch 的 archive 行 INSERT OR IGNORE 回 sf_audit
                       -> 逐列对账 -> DELETE 该 batch 的 archive 行 -> 校验条数 -> 写 receipt-audit-noise-rollback.json。
  --receipt <path>     --rollback 必填：apply 写出的 receipt-audit-noise.json 路径。
  --data-dir <dir>     数据目录，默认 ${DEFAULT_DATA_DIR}
  --backup-dir <dir>   本次备份/receipt 的目录；默认 ${DEFAULT_BACKUP_ROOT}\\<UTC 时间戳>\\
                       （显式给出时按给定目录原样使用，不再追加时间戳）。
  --selftest           在系统临时目录用真实迁移 schema 建夹具（100 条 outcome.read deny + 5 条其它 allow），
                       验证 dry-run 不写 / apply / 全部字段一致 / no_delete 触发器阻止 DELETE / 幂等 /
                       receipt 篡改拒绝 / rollback 还原 / 回滚幂等；不触碰生产目录。
  -h, --help           显示本帮助。

退出码：0 成功 / 幂等 / DRY-RUN 有效；1 校验或执行失败；2 用法错误。
建议执行期间暂停 autopilot / 宿主写入（脚本不会自动执行 apply，也不会主动停/启 autopilot）；busy_timeout=10000。
`.trim();

// ── 基础工具 ─────────────────────────────────────────────────────────────────
class UsageError extends Error {}
function nowIso() {
  return new Date().toISOString();
}
function stampForDir(d = new Date()) {
  return d.toISOString().replace(/[:.]/g, "-");
}
function plain(row) {
  return row ? Object.assign({}, row) : null;
}
function plainRows(rows) {
  return rows.map(plain);
}
function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function quoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}
function openReadOnly(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return db;
}
function openReadWrite(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  return db;
}
function tableExists(db, name) {
  return !!db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}
function triggerSql(db, name) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ? AND tbl_name = 'sf_audit'").get(name);
  return row ? row.sql : null;
}
function rollbackQuietly(db) {
  if (!db) return;
  try {
    if (db.isTransaction) db.exec("ROLLBACK");
  } catch {
    /* ignore */
  }
}
function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
  renameSync(tmp, filePath);
}
async function backupToFile(controlPath, backupPath) {
  if (existsSync(backupPath)) {
    throw new Error(`备份目标已存在，拒绝覆盖：${backupPath}`);
  }
  mkdirSync(dirname(backupPath), { recursive: true });
  const src = new DatabaseSync(controlPath, { readOnly: true });
  try {
    src.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    await backup(src, backupPath);
  } finally {
    src.close();
  }
  if (!existsSync(backupPath) || statSync(backupPath).size === 0) {
    throw new Error(`备份未生成或为空：${backupPath}`);
  }
  const bk = openReadOnly(backupPath);
  try {
    const q = bk.prepare("PRAGMA quick_check").get();
    if (!q || q.quick_check !== "ok") throw new Error(`备份 quick_check 失败：${JSON.stringify(q)}`);
  } finally {
    bk.close();
  }
}

// ── sf_audit / sf_audit_archive 结构检查 ─────────────────────────────────────
function auditColumns(db) {
  try {
    return plainRows(db.prepare(`PRAGMA table_info(${quoteIdent(AUDIT_TABLE)})`).all());
  } catch {
    return [];
  }
}
function validateAuditSchema(db) {
  const errors = [];
  if (!tableExists(db, AUDIT_TABLE)) {
    return { errors: [`缺少 ${AUDIT_TABLE} 表，不是有效的 SuperFish control 库`], cols: [], colNames: [] };
  }
  const cols = auditColumns(db);
  const colNames = cols.map((c) => c.name);
  for (const c of EXPECTED_AUDIT_COLUMNS) {
    if (!colNames.includes(c)) errors.push(`${AUDIT_TABLE} 缺少列 ${c}（0001/0003 迁移 schema 不符？）`);
  }
  if (!colNames.includes("audit_id")) errors.push(`${AUDIT_TABLE} 缺少 audit_id 主键列`);
  return { errors, cols, colNames };
}
function describeArchive(db, auditColNames) {
  if (!tableExists(db, ARCHIVE_TABLE)) {
    return {
      exists: false,
      columns: [],
      missingAuditColumns: [],
      missingArchiveColumns: ARCHIVE_EXTRA_COLUMNS.slice(),
      compatible: true,
    };
  }
  const cols = plainRows(db.prepare(`PRAGMA table_info(${quoteIdent(ARCHIVE_TABLE)})`).all());
  const names = cols.map((c) => c.name);
  const missingAuditColumns = auditColNames.filter((c) => !names.includes(c));
  const missingArchiveColumns = ARCHIVE_EXTRA_COLUMNS.filter((c) => !names.includes(c));
  return {
    exists: true,
    columns: names,
    missingAuditColumns,
    missingArchiveColumns,
    compatible: missingAuditColumns.length === 0,
  };
}
function archiveSchemaProblems(desc) {
  const errs = [];
  if (!desc.exists) return errs;
  if (desc.missingAuditColumns.length > 0) {
    errs.push(`既有 ${ARCHIVE_TABLE} 缺少 sf_audit 列: ${desc.missingAuditColumns.join(", ")}（结构不兼容，拒绝自动继续）`);
  }
  return errs;
}

/**
 * apply 事务内调用：确保 sf_audit_archive 存在且可容纳 sf_audit 全部列 + 两个归档列。
 * 返回归档表最终列名数组。DDL 位于调用方的事务内，失败随事务回滚。
 */
function ensureArchiveSchema(db, auditColDefs) {
  const auditColNames = auditColDefs.map((c) => c.name);
  if (!tableExists(db, ARCHIVE_TABLE)) {
    const defs = auditColDefs.map((c) => {
      let d = `${quoteIdent(c.name)} ${c.type || "TEXT"}`;
      if (Number(c.pk) > 0) d += " PRIMARY KEY";
      else if (Number(c.notnull) === 1) d += " NOT NULL";
      if (c.dflt_value !== null && c.dflt_value !== undefined && Number(c.pk) === 0) d += ` DEFAULT ${c.dflt_value}`;
      return d;
    });
    defs.push(`"archive_batch" TEXT NOT NULL`, `"archived_at" TEXT NOT NULL`);
    db.exec(`CREATE TABLE ${quoteIdent(ARCHIVE_TABLE)} (${defs.join(", ")})`);
  } else {
    const desc = describeArchive(db, auditColNames);
    if (desc.missingAuditColumns.length > 0) {
      throw new Error(`既有 ${ARCHIVE_TABLE} 缺少 sf_audit 列: ${desc.missingAuditColumns.join(", ")}，拒绝自动继续`);
    }
    for (const c of desc.missingArchiveColumns) {
      db.exec(`ALTER TABLE ${quoteIdent(ARCHIVE_TABLE)} ADD COLUMN ${quoteIdent(c)} TEXT NOT NULL DEFAULT ''`);
    }
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sf_audit_archive_batch ON ${quoteIdent(ARCHIVE_TABLE)} ("archive_batch")`);
  const cols = plainRows(db.prepare(`PRAGMA table_info(${quoteIdent(ARCHIVE_TABLE)})`).all()).map((c) => c.name);
  for (const c of [...auditColNames, ...ARCHIVE_EXTRA_COLUMNS]) {
    if (!cols.includes(c)) throw new Error(`归档表结构校验失败：缺少列 ${c}`);
  }
  return { columns: cols, existed: undefined };
}

// ── 统计 & 对账 ───────────────────────────────────────────────────────────────
function archiveCounts(db) {
  const totalAudit = Number(db.prepare("SELECT COUNT(*) AS n FROM sf_audit").get().n);
  const outcomeReadDeny = Number(db.prepare(`SELECT COUNT(*) AS n FROM sf_audit WHERE ${PREDICATE_SQL}`).get().n);
  const range = plain(
    db.prepare(`SELECT MIN(ts) AS minTs, MAX(ts) AS maxTs FROM sf_audit WHERE ${PREDICATE_SQL}`).get(),
  );
  const archiveExists = tableExists(db, ARCHIVE_TABLE);
  const archiveRows = archiveExists ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(ARCHIVE_TABLE)}`).get().n) : null;
  return { totalAudit, outcomeReadDeny, otherAudit: totalAudit - outcomeReadDeny, archiveExists, archiveRows, range };
}

function evaluateArchive(db) {
  const errors = [];
  const warnings = [];
  const schema = validateAuditSchema(db);
  errors.push(...schema.errors);
  if (schema.errors.length > 0) {
    return {
      errors,
      warnings,
      schemaVersion: null,
      cols: [],
      colNames: [],
      auditColumns: [],
      archive: { exists: false, columns: [], missingAuditColumns: [], missingArchiveColumns: [], compatible: true },
      counts: null,
      triggers: { noDelete: false, noUpdate: false },
    };
  }
  let schemaVersion = null;
  try {
    schemaVersion = tableExists(db, "sf_migrations") ? Number(db.prepare("SELECT MAX(version) AS v FROM sf_migrations").get().v) : null;
  } catch {
    schemaVersion = null;
  }
  const archive = describeArchive(db, schema.colNames);
  errors.push(...archiveSchemaProblems(archive));
  const counts = archiveCounts(db);
  if (archive.exists) {
    const overlap = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM sf_audit a JOIN ${quoteIdent(ARCHIVE_TABLE)} b ON b.audit_id = a.audit_id WHERE a.action = 'outcome.read' AND a.decision = 'deny'`,
        )
        .get().n,
    );
    counts.overlapWithArchive = overlap;
    if (overlap > 0) {
      warnings.push(`有 ${overlap} 条待归档行已存在于 archive（audit_id 冲突）；apply 将因 INSERT OR IGNORE 条数不相等而拒绝（保护性失败）。`);
    }
  }
  const triggers = {
    noDelete: !!triggerSql(db, TRIGGER_NO_DELETE),
    noUpdate: !!triggerSql(db, TRIGGER_NO_UPDATE),
  };
  if (!triggers.noDelete) warnings.push(`未找到 ${TRIGGER_NO_DELETE}（apply 结束时会重建它）`);
  if (!triggers.noUpdate) warnings.push(`未找到 ${TRIGGER_NO_UPDATE}（本脚本不会改动/重建它，请人工检查）`);
  return { errors, warnings, schemaVersion, cols: schema.cols, colNames: schema.colNames, auditColumns: schema.colNames, archive, counts, triggers };
}

function printArchivePlan(plan, { dataDir, controlPath, mode }) {
  console.log(`=== ${TOOL} · ${mode} ===`);
  console.log(`control.sqlite : ${controlPath}（schema v${plan.schemaVersion ?? "?"}）`);
  console.log(`dataDir        : ${dataDir}`);
  if (!plan.counts) {
    for (const e of plan.errors) console.error(`[错误] ${e}`);
    return;
  }
  const c = plan.counts;
  console.log(`归档条件       : action='outcome.read' AND decision='deny'（仅此条件；其它审计一律不动）`);
  console.log(`当前审计总数   : ${c.totalAudit} | outcome.read deny=${c.outcomeReadDeny} | 其它=${c.otherAudit}`);
  console.log(
    `待归档时间范围 : ${c.range && c.range.minTs ? `${c.range.minTs} … ${c.range.maxTs}` : "（无待归档行）"}`,
  );
  if (plan.archive.exists) {
    console.log(
      `sf_audit_archive: 已存在（${c.archiveRows} 行；列 ${plan.archive.columns.length} 个；缺失归档列=${plan.archive.missingArchiveColumns.length ? plan.archive.missingArchiveColumns.join(",") : "无"}）`,
    );
  } else {
    console.log("sf_audit_archive: 不存在（apply 时将创建：与 sf_audit 同构 + archive_batch TEXT NOT NULL + archived_at TEXT NOT NULL）");
  }
  console.log(
    `触发器         : ${TRIGGER_NO_DELETE}=${plan.triggers.noDelete ? "存在" : "缺失"}，${TRIGGER_NO_UPDATE}=${plan.triggers.noUpdate ? "存在" : "缺失"}`,
  );
  if (mode.startsWith("DRY-RUN")) {
    console.log(
      c.outcomeReadDeny > 0
        ? `待归档数       : ${c.outcomeReadDeny}（archive ${c.archiveRows === null ? "新建" : c.archiveRows} → ${(c.archiveRows ?? 0) + c.outcomeReadDeny}；sf_audit ${c.totalAudit} → ${c.otherAudit}）`
        : "待归档数       : 0（没有 outcome.read deny 行；无需归档）",
    );
  }
  for (const w of plan.warnings) console.log(`[提示] ${w}`);
  for (const e of plan.errors) console.error(`[错误] ${e}`);
  if (mode.startsWith("DRY-RUN")) {
    console.log("DRY-RUN：未执行任何写入（未建目录、未备份、未改库）。加 --apply 才会备份并执行。");
  }
}

function makeBatchId(timestamp) {
  const compact = timestamp.replace(/[-:.]/g, "");
  return `auditnoise-v29-${compact}-${randomBytes(4).toString("hex")}`;
}

/** 逐列对账：archive 中该 batch 的每一行在 sf_audit 中都有 audit_id 相同且全部列 IS 相等的镜像行。返回不一致行数。 */
function countMirrorMismatches(db, cols, batchId) {
  const cond = cols.map((c) => `s.${quoteIdent(c)} IS NOT a.${quoteIdent(c)}`).join(" OR ");
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM ${quoteIdent(ARCHIVE_TABLE)} a LEFT JOIN sf_audit s ON s.audit_id = a.audit_id
       WHERE a.archive_batch = ? AND (s.audit_id IS NULL OR ${cond})`,
    )
    .get(batchId);
  return Number(row.n);
}

function ensureNoDeleteTrigger(db) {
  if (!triggerSql(db, TRIGGER_NO_DELETE)) {
    db.exec(CREATE_NO_DELETE_TRIGGER_SQL);
  }
  return !!triggerSql(db, TRIGGER_NO_DELETE);
}

/** 异常路径：确认 no_delete 触发器存在（事务 ROLLBACK 已恢复它；如仍缺失则用独立语句补建）。 */
function recoverNoDeleteTrigger(controlPath, db, log) {
  let ok = false;
  try {
    if (triggerSql(db, TRIGGER_NO_DELETE)) ok = true;
    else ok = ensureNoDeleteTrigger(db);
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      const d2 = openReadWrite(controlPath);
      try {
        ok = ensureNoDeleteTrigger(d2);
      } finally {
        d2.close();
      }
    } catch {
      ok = false;
    }
  }
  if (ok) log("[trigger] 已确认 trg_sf_audit_no_delete 存在（保护 sf_audit 不可删除）");
  else log("[trigger][警告] 无法确认 trg_sf_audit_no_delete 存在，请立即人工检查！");
  return ok;
}

// ── 命令行：dry-run ───────────────────────────────────────────────────────────
function cmdDryRun({ dataDir }) {
  const controlPath = join(dataDir, "control.sqlite");
  if (!existsSync(controlPath)) {
    console.error(`[错误] 找不到 ${controlPath}`);
    return 1;
  }
  const db = openReadOnly(controlPath);
  let plan;
  try {
    plan = evaluateArchive(db);
  } finally {
    db.close();
  }
  printArchivePlan(plan, { dataDir, controlPath, mode: "DRY-RUN（只读；默认行为）" });
  return plan.errors.length > 0 ? 1 : 0;
}

// ── 命令行：apply ─────────────────────────────────────────────────────────────
async function cmdApply({ dataDir, backupDirOpt }) {
  const controlPath = join(dataDir, "control.sqlite");
  if (!existsSync(controlPath)) {
    console.error(`[错误] 找不到 ${controlPath}`);
    return 1;
  }

  // 1) 只读预检
  let pre;
  {
    const ro = openReadOnly(controlPath);
    try {
      pre = evaluateArchive(ro);
    } finally {
      ro.close();
    }
  }
  if (pre.errors.length > 0) {
    printArchivePlan(pre, { dataDir, controlPath, mode: "APPLY 预检失败（未写任何内容）" });
    return 1;
  }
  if (!pre.counts || pre.counts.outcomeReadDeny === 0) {
    console.log(`=== ${TOOL} · APPLY ===`);
    console.log("alreadyApplied：待归档 outcome.read deny = 0 条，无需归档；未写任何内容，未创建备份。");
    return 0;
  }

  // 2) 备份
  const backupDir = backupDirOpt ?? join(DEFAULT_BACKUP_ROOT, stampForDir(new Date()));
  const backupPath = join(backupDir, "control.sqlite");
  await backupToFile(controlPath, backupPath);
  console.log(`[backup] 已建立写前一致备份: ${backupPath}`);

  // 3) 写事务
  const db = openReadWrite(controlPath);
  const timestamp = nowIso();
  let result = null;
  try {
    db.exec("BEGIN IMMEDIATE");
    const plan = evaluateArchive(db);
    if (plan.errors.length > 0) {
      throw new Error("事务内复验失败（备份后状态变化），未写入：\n" + plan.errors.map((e) => "  - " + e).join("\n"));
    }
    const toArchive = plan.counts.outcomeReadDeny;
    if (toArchive === 0) {
      db.exec("COMMIT");
      console.log("alreadyApplied：备份后、写前复验发现待归档 0 条，未写入。备份保留于: " + backupPath);
      return 0;
    }
    const cols = plan.auditColumns;
    const colList = cols.map(quoteIdent).join(", ");

    // 3.1 archive 表（不存在则创建；存在则校验并补两列）
    const archiveExistedBefore = plan.archive.exists;
    const archiveRowsBefore = plan.counts.archiveRows ?? 0;
    ensureArchiveSchema(db, plan.cols);

    // 3.2 batch id 保证唯一
    let batch = makeBatchId(timestamp);
    while (Number(db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(ARCHIVE_TABLE)} WHERE archive_batch = ?`).get(batch).n) > 0) {
      batch = makeBatchId(timestamp);
    }

    // 3.3 INSERT OR IGNORE 到 archive（保留全部字段 + batch + archived_at）
    const ins = db.prepare(
      `INSERT OR IGNORE INTO ${quoteIdent(ARCHIVE_TABLE)} (${colList}, "archive_batch", "archived_at")
       SELECT ${colList}, ?, ? FROM sf_audit WHERE ${PREDICATE_SQL}`,
    );
    const rIns = ins.run(batch, timestamp);
    const archivedCount = Number(rIns.changes);
    if (archivedCount !== toArchive) {
      throw new Error(`archive 插入 ${archivedCount} 条 != 待归档 ${toArchive} 条（可能存在 audit_id 冲突或约束失败），已回滚`);
    }

    // 3.4 逐列对账（archive 新行 vs sf_audit 原行）
    const mismatches = countMirrorMismatches(db, cols, batch);
    if (mismatches !== 0) throw new Error(`archive 与 sf_audit 逐列对账不一致（${mismatches} 行），已回滚`);
    const batchRows = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(ARCHIVE_TABLE)} WHERE archive_batch = ?`).get(batch).n);
    if (batchRows !== toArchive) throw new Error(`archive 批次条数 ${batchRows} != ${toArchive}，已回滚`);

    // 3.5 临时摘除 no_delete 触发器 -> DELETE -> 重建触发器（在同一事务内）
    const hadNoDelete = !!triggerSql(db, TRIGGER_NO_DELETE);
    db.exec(`DROP TRIGGER IF EXISTS ${TRIGGER_NO_DELETE}`);
    const rDel = db.prepare(`DELETE FROM sf_audit WHERE ${PREDICATE_SQL}`).run();
    const removedCount = Number(rDel.changes);
    if (removedCount !== toArchive) {
      throw new Error(`DELETE sf_audit 删除 ${removedCount} 条 != 待归档 ${toArchive} 条，已回滚`);
    }
    db.exec(CREATE_NO_DELETE_TRIGGER_SQL);
    if (!triggerSql(db, TRIGGER_NO_DELETE)) throw new Error(`重建 ${TRIGGER_NO_DELETE} 失败，已回滚`);
    if (!triggerSql(db, TRIGGER_NO_UPDATE)) throw new Error(`${TRIGGER_NO_UPDATE} 丢失，已回滚`);

    // 3.6 提交前校验
    const remainTarget = Number(db.prepare(`SELECT COUNT(*) AS n FROM sf_audit WHERE ${PREDICATE_SQL}`).get().n);
    if (remainTarget !== 0) throw new Error(`删除后 sf_audit 仍有 ${remainTarget} 条 outcome.read deny，已回滚`);
    const remainTotal = Number(db.prepare("SELECT COUNT(*) AS n FROM sf_audit").get().n);
    if (remainTotal !== plan.counts.totalAudit - toArchive) {
      throw new Error(`删除后 sf_audit 总数 ${remainTotal} != ${plan.counts.totalAudit - toArchive}，已回滚`);
    }
    const archiveBatchAfter = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(ARCHIVE_TABLE)} WHERE archive_batch = ?`).get(batch).n);
    const archiveTotalAfter = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(ARCHIVE_TABLE)}`).get().n);
    if (archiveBatchAfter !== toArchive) throw new Error(`archive 批次校验失败（${archiveBatchAfter} != ${toArchive}），已回滚`);
    if (archiveTotalAfter !== archiveRowsBefore + toArchive) {
      throw new Error(`archive 总数 ${archiveTotalAfter} != ${archiveRowsBefore + toArchive}，已回滚`);
    }
    const icRow = db.prepare("PRAGMA integrity_check").get();
    const integrity = icRow ? String(icRow.integrity_check) : "unknown";
    if (integrity !== "ok") throw new Error(`事务内 PRAGMA integrity_check=${integrity}，已回滚`);

    db.exec("COMMIT");
    result = {
      plan,
      batch,
      toArchive,
      archivedCount,
      removedCount,
      remainTotal,
      archiveTotalAfter,
      archiveRowsBefore,
      archiveExistedBefore,
      hadNoDelete,
      integrity,
    };
  } catch (err) {
    rollbackQuietly(db);
    recoverNoDeleteTrigger(controlPath, db, (s) => console.error(s));
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw err;
  }
  try {
    db.close();
  } catch {
    /* ignore */
  }

  // 4) 提交后只读复核
  let post;
  {
    const ro = openReadOnly(controlPath);
    try {
      post = evaluateArchive(ro);
      if (post.counts) {
        const batchAfter = Number(ro.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(ARCHIVE_TABLE)} WHERE archive_batch = ?`).get(result.batch).n);
        post.batchRows = batchAfter;
      }
    } finally {
      ro.close();
    }
  }
  const okPost =
    post.errors.length === 0 &&
    post.counts &&
    post.counts.outcomeReadDeny === 0 &&
    post.counts.totalAudit === result.remainTotal &&
    post.batchRows === result.toArchive &&
    post.triggers.noDelete &&
    post.triggers.noUpdate;
  if (!okPost) {
    console.error(`[错误] 提交后复核失败：${JSON.stringify({ errors: post.errors, counts: post.counts, batchRows: post.batchRows, triggers: post.triggers })}`);
    console.error(`请立即检查；写前备份：${backupPath}`);
    return 1;
  }

  const receipt = {
    tool: TOOL,
    version: VERSION,
    kind: "apply",
    timestamp,
    archivedAt: timestamp,
    dataDir,
    dbPath: controlPath,
    backupPath,
    receiptPath: join(backupDir, "receipt-audit-noise.json"),
    batch: result.batch,
    predicate: { action: "outcome.read", decision: "deny" },
    archivedCount: result.archivedCount,
    removedCount: result.removedCount,
    before: {
      totalAudit: result.plan.counts.totalAudit,
      outcomeReadDeny: result.plan.counts.outcomeReadDeny,
      otherAudit: result.plan.counts.otherAudit,
      archiveTableExisted: result.archiveExistedBefore,
      archiveRows: result.archiveRowsBefore,
    },
    after: {
      totalAudit: result.remainTotal,
      outcomeReadDeny: 0,
      otherAudit: result.remainTotal,
      archiveRows: result.archiveTotalAfter,
      archiveBatchRows: result.toArchive,
    },
    triggers: {
      noDeletePresentBefore: result.hadNoDelete,
      noDeleteRecreated: true,
      noDeletePresentAfter: post.triggers.noDelete,
      noUpdatePresentAfter: post.triggers.noUpdate,
    },
    integrityCheck: "ok",
  };
  writeJsonAtomic(receipt.receiptPath, receipt);

  console.log("=== APPLY 成功 ===");
  console.log(`batch             : ${result.batch}`);
  console.log(`已归档（移出 sf_audit）: ${result.archivedCount} 条 outcome.read deny（sf_audit ${result.plan.counts.totalAudit} → ${result.remainTotal}；archive ${result.archiveRowsBefore} → ${result.archiveTotalAfter}）`);
  console.log(`触发器            : ${TRIGGER_NO_DELETE}=${post.triggers.noDelete ? "存在" : "缺失"}，${TRIGGER_NO_UPDATE}=${post.triggers.noUpdate ? "存在" : "缺失"}；integrity_check=ok`);
  console.log(`backupPath        : ${backupPath}`);
  console.log(`receiptPath       : ${receipt.receiptPath}`);
  return 0;
}

// ── 命令行：rollback ──────────────────────────────────────────────────────────
function validateArchiveReceipt(receipt) {
  const errors = [];
  if (!receipt || typeof receipt !== "object") return ["receipt 不是 JSON 对象"];
  if (receipt.tool !== TOOL) errors.push(`receipt.tool='${receipt.tool}' 不是 ${TOOL}`);
  if (typeof receipt.batch !== "string" || receipt.batch.trim().length === 0) errors.push("receipt.batch 缺失或为空");
  if (!Number.isInteger(receipt.archivedCount) || receipt.archivedCount <= 0) {
    errors.push("receipt.archivedCount 必须是正整数");
  }
  if (receipt.batch && !/^[A-Za-z0-9._:-]+$/.test(receipt.batch)) errors.push("receipt.batch 含非法字符");
  return errors;
}

function evaluateArchiveRollback(db, receipt) {
  const errors = [];
  const schema = validateAuditSchema(db);
  errors.push(...schema.errors);
  const out = {
    state: "invalid",
    errors,
    archiveExists: false,
    batchRows: 0,
    counts: null,
    triggers: { noDelete: false, noUpdate: false },
    cols: schema.colNames,
  };
  if (schema.errors.length > 0) return out;
  out.triggers = {
    noDelete: !!triggerSql(db, TRIGGER_NO_DELETE),
    noUpdate: !!triggerSql(db, TRIGGER_NO_UPDATE),
  };
  out.counts = archiveCounts(db);
  out.archiveExists = tableExists(db, ARCHIVE_TABLE);
  if (!out.archiveExists) {
    errors.push(`缺少 ${ARCHIVE_TABLE} 表，无法回滚（不能确认该 batch 是否存在）`);
    return out;
  }
  const desc = describeArchive(db, schema.colNames);
  if (desc.missingAuditColumns.length > 0 || desc.missingArchiveColumns.length > 0) {
    errors.push(
      `${ARCHIVE_TABLE} 结构不兼容（缺审计列=${desc.missingAuditColumns.join(",") || "无"}；缺归档列=${desc.missingArchiveColumns.join(",") || "无"}），无法回滚`,
    );
    return out;
  }
  out.batchRows = Number(
    db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(ARCHIVE_TABLE)} WHERE archive_batch = ?`).get(receipt.batch).n,
  );
  if (out.batchRows === 0) {
    out.state = "alreadyRolledBack";
    return out;
  }
  if (out.batchRows !== receipt.archivedCount) {
    errors.push(
      `archive 中 batch=${receipt.batch} 有 ${out.batchRows} 行，与 receipt.archivedCount=${receipt.archivedCount} 不一致；拒绝部分回滚`,
    );
    return out;
  }
  // 该批次主键是否已部分/全部存在于 sf_audit（用于 INSERT OR IGNORE 后条数对账）
  out.alreadyPresent = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM sf_audit s WHERE s.audit_id IN (SELECT audit_id FROM ${quoteIdent(ARCHIVE_TABLE)} WHERE archive_batch = ?)`,
      )
      .get(receipt.batch).n,
  );
  out.state = "pending";
  return out;
}

function printArchiveRollbackPlan(plan, { mode }) {
  console.log(`=== ${TOOL} · ${mode} ===`);
  console.log(`状态           : ${plan.state}`);
  if (plan.counts) {
    console.log(`当前审计总数   : ${plan.counts.totalAudit} | outcome.read deny=${plan.counts.outcomeReadDeny} | 其它=${plan.counts.otherAudit}`);
    console.log(
      `archive        : ${plan.archiveExists ? `已存在（${plan.counts.archiveRows} 行，其中本 batch ${plan.batchRows} 行）` : "不存在"}`,
    );
    console.log(`触发器         : ${TRIGGER_NO_DELETE}=${plan.triggers.noDelete ? "存在" : "缺失"}，${TRIGGER_NO_UPDATE}=${plan.triggers.noUpdate ? "存在" : "缺失"}`);
  }
  for (const e of plan.errors) console.error(`[错误] ${e}`);
}

async function cmdRollback({ dataDir, receiptPath, backupDirOpt }) {
  const controlPath = join(dataDir, "control.sqlite");
  if (!existsSync(controlPath)) {
    console.error(`[错误] 找不到 ${controlPath}`);
    return 1;
  }
  if (!existsSync(receiptPath)) {
    console.error(`[错误] 找不到 receipt: ${receiptPath}`);
    return 1;
  }
  let receipt;
  try {
    receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  } catch (err) {
    console.error(`[错误] receipt 不是合法 JSON: ${err.message}`);
    return 1;
  }
  const receiptErrors = validateArchiveReceipt(receipt);
  if (receiptErrors.length > 0) {
    for (const e of receiptErrors) console.error(`[错误] ${e}`);
    return 1;
  }

  // 1) 只读预检
  let pre;
  {
    const ro = openReadOnly(controlPath);
    try {
      pre = evaluateArchiveRollback(ro, receipt);
    } finally {
      ro.close();
    }
  }
  if (pre.state === "alreadyRolledBack") {
    printArchiveRollbackPlan(pre, { mode: "ROLLBACK（只读预检）" });
    console.log(`alreadyRolledBack：archive 中 batch=${receipt.batch} 已无行（可能已回滚，或 receipt 不属于本库）；幂等无操作，未写任何内容。`);
    return 0;
  }
  if (pre.state !== "pending" || pre.errors.length > 0) {
    printArchiveRollbackPlan(pre, { mode: "ROLLBACK 预检失败（未写任何内容）" });
    return 1;
  }

  // 2) 回滚前备份
  const backupDir = backupDirOpt ?? join(DEFAULT_BACKUP_ROOT, stampForDir(new Date()));
  const backupPath = join(backupDir, "control-pre-rollback.sqlite");
  await backupToFile(controlPath, backupPath);
  console.log(`[backup] 已建立回滚前一致备份: ${backupPath}`);

  // 3) 回滚事务
  const db = openReadWrite(controlPath);
  const timestamp = nowIso();
  let result = null;
  try {
    db.exec("BEGIN IMMEDIATE");
    const plan = evaluateArchiveRollback(db, receipt);
    if (plan.state === "alreadyRolledBack") {
      db.exec("COMMIT");
      console.log("alreadyRolledBack：写前复验发现该 batch 已回滚，未写入。");
      return 0;
    }
    if (plan.state !== "pending" || plan.errors.length > 0) {
      throw new Error("事务内复验失败（备份后状态变化）:\n" + plan.errors.map((e) => "  - " + e).join("\n"));
    }
    const cols = plan.cols;
    const colList = cols.map(quoteIdent).join(", ");
    const batch = receipt.batch;
    const batchCount = plan.batchRows;
    const before = plan.counts;

    // 3.1 INSERT OR IGNORE 回 sf_audit
    const insSql = `INSERT OR IGNORE INTO sf_audit (${colList}) SELECT ${colList} FROM ${quoteIdent(ARCHIVE_TABLE)} WHERE archive_batch = ?`;
    const rIns = db.prepare(insSql).run(batch);
    const insertedCount = Number(rIns.changes);
    const presentBefore = Number(
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM sf_audit s WHERE s.audit_id IN (SELECT audit_id FROM ${quoteIdent(ARCHIVE_TABLE)} WHERE archive_batch = ?)`,
        )
        .get(batch).n,
    );
    if (insertedCount + plan.alreadyPresent !== batchCount || presentBefore !== batchCount) {
      throw new Error(
        `回滚插入条数对账失败：inserted=${insertedCount}, alreadyPresentBefore=${plan.alreadyPresent}, sf_audit中现有=${presentBefore}, batch=${batchCount}，已回滚`,
      );
    }

    // 3.2 逐列对账：archive 该 batch 每一行必须与 sf_audit 现有行完全一致
    const mismatches = countMirrorMismatches(db, cols, batch);
    if (mismatches !== 0) throw new Error(`回滚后 archive 与 sf_audit 逐列对账不一致（${mismatches} 行），已回滚`);

    // 3.3 删除该 batch 的 archive 行
    const rDel = db.prepare(`DELETE FROM ${quoteIdent(ARCHIVE_TABLE)} WHERE archive_batch = ?`).run(batch);
    const deletedArchiveCount = Number(rDel.changes);
    if (deletedArchiveCount !== batchCount) {
      throw new Error(`删除 archive 批次行 ${deletedArchiveCount} != ${batchCount}，已回滚`);
    }
    const archiveLeft = Number(
      db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(ARCHIVE_TABLE)} WHERE archive_batch = ?`).get(batch).n,
    );
    if (archiveLeft !== 0) throw new Error(`删除后 archive 仍有 ${archiveLeft} 行属于该 batch，已回滚`);
    const archiveTotalAfter = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(ARCHIVE_TABLE)}`).get().n);
    if (archiveTotalAfter !== before.archiveRows - batchCount) {
      throw new Error(`删除后 archive 总数 ${archiveTotalAfter} != ${before.archiveRows - batchCount}，已回滚`);
    }
    const totalAuditAfter = Number(db.prepare("SELECT COUNT(*) AS n FROM sf_audit").get().n);
    if (totalAuditAfter !== before.totalAudit + insertedCount) {
      throw new Error(`回滚后 sf_audit 总数 ${totalAuditAfter} != ${before.totalAudit + insertedCount}，已回滚`);
    }
    const denyAfter = Number(db.prepare(`SELECT COUNT(*) AS n FROM sf_audit WHERE ${PREDICATE_SQL}`).get().n);
    if (denyAfter !== before.outcomeReadDeny + batchCount) {
      throw new Error(`回滚后 outcome.read deny 数 ${denyAfter} != ${before.outcomeReadDeny + batchCount}，已回滚`);
    }
    if (!!triggerSql(db, TRIGGER_NO_DELETE) !== plan.triggers.noDelete || !!triggerSql(db, TRIGGER_NO_UPDATE) !== plan.triggers.noUpdate) {
      throw new Error("回滚事务内触发器状态发生变化，已回滚");
    }
    const icRow = db.prepare("PRAGMA integrity_check").get();
    const integrity = icRow ? String(icRow.integrity_check) : "unknown";
    if (integrity !== "ok") throw new Error(`事务内 PRAGMA integrity_check=${integrity}，已回滚`);

    db.exec("COMMIT");
    result = { batchCount, insertedCount, presentBefore, deletedArchiveCount, before, archiveTotalAfter, totalAuditAfter, integrity, triggers: plan.triggers };
  } catch (err) {
    rollbackQuietly(db);
    try {
      db.close();
    } catch {
      /* ignore */
    }
    throw err;
  }
  try {
    db.close();
  } catch {
    /* ignore */
  }

  // 4) 提交后只读复核
  let post;
  {
    const ro = openReadOnly(controlPath);
    try {
      post = evaluateArchiveRollback(ro, receipt);
    } finally {
      ro.close();
    }
  }
  if (post.state !== "alreadyRolledBack" || !post.triggers.noDelete || !post.triggers.noUpdate) {
    console.error(`[错误] 回滚后复核失败：state=${post.state}, triggers=${JSON.stringify(post.triggers)}；回滚前备份: ${backupPath}`);
    return 1;
  }

  const rollbackReceiptPath = join(backupDir, "receipt-audit-noise-rollback.json");
  const rollbackReceipt = {
    tool: TOOL,
    version: VERSION,
    kind: "rollback",
    timestamp,
    dataDir,
    dbPath: controlPath,
    backupPath,
    originalReceiptPath: receiptPath,
    batch: receipt.batch,
    restoredCount: result.insertedCount,
    insertedCount: result.insertedCount,
    alreadyPresentBefore: result.presentBefore,
    deletedArchiveCount: result.deletedArchiveCount,
    before: {
      totalAudit: result.before.totalAudit,
      outcomeReadDeny: result.before.outcomeReadDeny,
      otherAudit: result.before.otherAudit,
      archiveRows: result.before.archiveRows,
      archiveBatchRows: result.batchCount,
    },
    after: {
      totalAudit: result.totalAuditAfter,
      outcomeReadDeny: result.before.outcomeReadDeny + result.batchCount,
      otherAudit: result.before.otherAudit,
      archiveRows: result.archiveTotalAfter,
      archiveBatchRows: 0,
      archiveTableExists: post.archiveExists,
    },
    triggers: {
      noDeletePresentAfter: post.triggers.noDelete,
      noUpdatePresentAfter: post.triggers.noUpdate,
    },
    integrityCheck: "ok",
  };
  writeJsonAtomic(rollbackReceiptPath, rollbackReceipt);

  console.log("=== ROLLBACK 成功 ===");
  console.log(`batch             : ${receipt.batch}`);
  console.log(`已把 ${result.insertedCount} 行归档审计插回 sf_audit 并删除对应 archive 行（sf_audit ${result.before.totalAudit} → ${result.totalAuditAfter}；archive ${result.before.archiveRows} → ${result.archiveTotalAfter}）`);
  console.log(`触发器            : ${TRIGGER_NO_DELETE}=${post.triggers.noDelete ? "存在" : "缺失"}，${TRIGGER_NO_UPDATE}=${post.triggers.noUpdate ? "存在" : "缺失"}；integrity_check=ok`);
  console.log(`回滚前备份        : ${backupPath}`);
  console.log(`回滚 receipt      : ${rollbackReceiptPath}`);
  return 0;
}

// ── 自测（仅系统临时目录；用已构建 lib 的真实 SqliteStorage.open 生成 schema）────
function runCli(scriptPath, args) {
  const r = spawnSync(process.execPath, [scriptPath, ...args], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error ?? null };
}

function snapshotAudit(controlPath) {
  const db = openReadOnly(controlPath);
  try {
    const archiveExists = tableExists(db, ARCHIVE_TABLE);
    return {
      audit: plainRows(db.prepare("SELECT * FROM sf_audit ORDER BY audit_id").all()),
      archiveExists,
      archive: archiveExists ? plainRows(db.prepare(`SELECT * FROM ${quoteIdent(ARCHIVE_TABLE)} ORDER BY audit_id`).all()) : [],
      archiveTableSql: archiveExists
        ? String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(ARCHIVE_TABLE).sql || "")
        : null,
      noDeleteSql: triggerSql(db, TRIGGER_NO_DELETE),
      noUpdateSql: triggerSql(db, TRIGGER_NO_UPDATE),
      integrity: String(db.prepare("PRAGMA integrity_check").get().integrity_check),
    };
  } finally {
    db.close();
  }
}

function readReceipt(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function seedArchiveFixture(controlPath) {
  const db = openReadWrite(controlPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    const ins = db.prepare(
      `INSERT INTO sf_audit
         (audit_id, ts, actor_kind, actor_id, action, target_kind, target_id, decision, reason, trace_id,
          event_id, on_behalf_of, recorded_by, delegation_ref)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const targets = [];
    for (let i = 0; i < 100; i += 1) {
      const row = {
        audit_id: `aud_selftest_noise_${String(i).padStart(3, "0")}`,
        ts: new Date(Date.UTC(2026, 11, 7, 5, 0, 0) + i * 1000).toISOString(),
        actor_kind: i % 3 === 0 ? "panel" : i % 3 === 1 ? "bot" : "human",
        actor_id: `selftest-actor-${i % 3}`,
        action: "outcome.read",
        target_kind: i % 2 === 0 ? "project" : "function",
        target_id: i % 2 === 0 ? `proj_${i % 5}` : `fn_${i % 7}`,
        decision: "deny",
        reason: i % 4 === 0 ? "默认拒绝（无匹配 allow 策略）" : "自测拒绝理由",
        trace_id: `trc_selftest_${i}`,
        event_id: i % 5 === 0 ? `evt_selftest_${i}` : null,
        on_behalf_of: i % 7 === 0 ? "human:owner" : null,
        recorded_by: i % 2 === 0 ? "dsh-superfish" : "panel:http",
        delegation_ref: i % 6 === 0 ? "human_gate:owner_panel" : null,
      };
      ins.run(
        row.audit_id,
        row.ts,
        row.actor_kind,
        row.actor_id,
        row.action,
        row.target_kind,
        row.target_id,
        row.decision,
        row.reason,
        row.trace_id,
        row.event_id,
        row.on_behalf_of,
        row.recorded_by,
        row.delegation_ref,
      );
      targets.push(row);
    }
    const others = [
      ["aud_selftest_other_01", "evolution.adopt"],
      ["aud_selftest_other_02", "memory.written"],
      ["aud_selftest_other_03", "project.delete"],
      ["aud_selftest_other_04", "outcome.read"],
      ["aud_selftest_other_05", "host.events.write"],
    ].map(([audit_id, action], i) => ({
      audit_id,
      ts: new Date(Date.UTC(2026, 11, 7, 6, 0, 0) + i * 1000).toISOString(),
      actor_kind: "human",
      actor_id: "selftest-owner",
      action,
      target_kind: "project",
      target_id: "superfish",
      decision: "allow", // 其余 5 行全部 allow；其中 1 行 action 也是 outcome.read（allow 不得被归档）
      reason: "自测：其它审计必须保留",
      trace_id: `trc_selftest_other_${i}`,
      event_id: null,
      on_behalf_of: "human:owner",
      recorded_by: "panel:http",
      delegation_ref: "human_gate:owner_panel",
    }));
    for (const row of others) {
      ins.run(
        row.audit_id,
        row.ts,
        row.actor_kind,
        row.actor_id,
        row.action,
        row.target_kind,
        row.target_id,
        row.decision,
        row.reason,
        row.trace_id,
        row.event_id,
        row.on_behalf_of,
        row.recorded_by,
        row.delegation_ref,
      );
    }
    db.exec("COMMIT");
    db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    return { targets, others };
  } finally {
    db.close();
  }
}

function expectAuditRowSets(label, actualRows, expectedRows) {
  return {
    label,
    ok:
      actualRows.length === expectedRows.length &&
      actualRows.every((r, i) => sameJson(r, expectedRows[i])),
    actualLen: actualRows.length,
    expectedLen: expectedRows.length,
  };
}

async function runSelftest() {
  const scriptPath = fileURLToPath(import.meta.url);
  const repoRoot = resolve(dirname(scriptPath), "..");
  const libEntry = join(repoRoot, "lib", "index.js");
  if (!existsSync(libEntry)) {
    console.log("BLOCKED：缺少已构建的 lib/index.js（--selftest 不执行 build，按契约报 BLOCKED）");
    return 1;
  }
  let SqliteStorage;
  try {
    ({ SqliteStorage } = await import(pathToFileURL(libEntry).href));
  } catch (err) {
    console.log(`BLOCKED：无法加载 ${libEntry}: ${err.message}`);
    return 1;
  }
  if (!SqliteStorage || typeof SqliteStorage.open !== "function") {
    console.log("BLOCKED：lib/index.js 未导出 SqliteStorage.open");
    return 1;
  }
  const root = mkdtempSync(join(tmpdir(), "sf-v29-audit-archive-selftest-"));
  const tmpRoot = resolve(tmpdir());
  let pass = 0;
  let failed = 0;
  const expect = (cond, name, detail = "") => {
    if (cond) {
      pass += 1;
      console.log(`PASS  ${name}`);
    } else {
      failed += 1;
      console.log(`FAIL  ${name}${detail ? " :: " + detail : ""}`);
      throw new Error(`selftest assertion failed: ${name}${detail ? " :: " + detail : ""}`);
    }
  };
  console.log(`[selftest] 临时目录: ${root}`);
  try {
    if (!resolve(root).toLowerCase().startsWith(tmpRoot.toLowerCase()) || resolve(root) === resolve(DEFAULT_DATA_DIR)) {
      throw new Error("自测临时目录不在系统 tmpdir 下，拒绝继续");
    }
    const fixtureDir = join(root, "fixture");
    mkdirSync(fixtureDir, { recursive: true });
    const st = SqliteStorage.open({ dataDir: fixtureDir });
    st.close();
    const controlPath = join(fixtureDir, "control.sqlite");
    const seeded = seedArchiveFixture(controlPath);
    const targetsSorted = seeded.targets.slice().sort((a, b) => a.audit_id.localeCompare(b.audit_id));
    const othersSorted = seeded.others.slice().sort((a, b) => a.audit_id.localeCompare(b.audit_id));

    const original = snapshotAudit(controlPath);
    expect(original.audit.length === 105, "夹具初始 sf_audit=105 行（100 噪声 + 5 其它 allow）", String(original.audit.length));
    expect(original.archiveExists === false, "夹具初始 sf_audit_archive 不存在");
    expect(!!original.noDeleteSql && !!original.noUpdateSql, "夹具初始两个审计触发器存在（真实迁移 schema）");
    expect(
      original.audit.filter((r) => r.action === "outcome.read" && r.decision === "deny").length === 100,
      "夹具初始 outcome.read deny = 100 行",
    );
    expect(
      expectAuditRowSets("targets", original.audit.filter((r) => r.audit_id.startsWith("aud_selftest_noise_")), targetsSorted).ok,
      "夹具 100 条噪声行字段齐全（含四格列变化）",
    );
    copyFileSync(controlPath, join(root, "fixture-original-audit.sqlite"));

    // 1) dry-run 只读
    const dryDir = join(root, "dry-run-backup-should-not-exist");
    let r = runCli(scriptPath, ["--data-dir", fixtureDir, "--backup-dir", dryDir]);
    expect(r.status === 0, "dry-run exit 0", `status=${r.status} stderr=${r.stderr}`);
    expect(r.stdout.includes("DRY-RUN") && r.stdout.includes("100") && r.stdout.includes("不存在"), "dry-run 输出含 DRY-RUN / 待归档 100 / archive 不存在");
    expect(sameJson(snapshotAudit(controlPath), original), "dry-run 后 control 库完全不变");
    expect(!existsSync(dryDir), "dry-run 不创建备份目录");

    // 2) apply
    const backupDir = join(root, "backup-apply");
    r = runCli(scriptPath, ["--data-dir", fixtureDir, "--apply", "--backup-dir", backupDir]);
    expect(r.status === 0, "apply exit 0", `status=${r.status}\n${r.stderr}\n${r.stdout.slice(-800)}`);
    const backupPath = join(backupDir, "control.sqlite");
    const receiptPath = join(backupDir, "receipt-audit-noise.json");
    expect(existsSync(backupPath), "apply 生成 control.sqlite 备份");
    expect(existsSync(receiptPath), "apply 生成 receipt-audit-noise.json");
    const backupSnap = snapshotAudit(backupPath);
    expect(backupSnap.audit.length === 105 && backupSnap.archiveExists === false, "备份是写前原始快照（105 行、archive 不存在）");
    expect(sameJson(backupSnap.audit, original.audit), "备份审计行与写前完全一致");

    const receipt = readReceipt(receiptPath);
    const afterApply = snapshotAudit(controlPath);
    expect(afterApply.audit.length === 5, "apply 后 sf_audit 只剩 5 行", String(afterApply.audit.length));
    expect(expectAuditRowSets("others", afterApply.audit, othersSorted).ok, "5 条其它 allow 行（含 outcome.read allow）逐字段原样保留");
    expect(afterApply.audit.every((x) => x.action !== "outcome.read" || x.decision !== "deny"), "apply 后 sf_audit 不再有 outcome.read deny");
    expect(afterApply.archiveExists === true, "apply 后 sf_audit_archive 存在");
    expect(afterApply.archive.length === 100, "archive 有 100 行", String(afterApply.archive.length));
    expect(afterApply.archive.every((x) => x.archive_batch === receipt.batch), "archive 100 行同一 archive_batch=receipt.batch");
    expect(afterApply.archive.every((x) => x.archived_at === receipt.timestamp && typeof x.archived_at === "string"), "archive.archived_at=receipt.timestamp（NOT NULL）");
    const strippedArchive = afterApply.archive.map((x) => {
      const { archive_batch: _b, archived_at: _a, ...rest } = x;
      return rest;
    });
    expect(expectAuditRowSets("archived", strippedArchive, targetsSorted).ok, "archive 100 行与原始 100 噪声行 14 个字段逐一全等");
    expect(afterApply.archiveTableSql.includes("archive_batch") && afterApply.archiveTableSql.includes("archived_at"), "archive 表 DDL 含 archive_batch/archived_at");
    // receipt
    expect(receipt.tool === TOOL && receipt.kind === "apply" && typeof receipt.batch === "string" && receipt.batch.length > 0, "receipt: tool/kind/batch 正确");
    expect(receipt.archivedCount === 100 && receipt.removedCount === 100, "receipt: archivedCount=100, removedCount=100");
    expect(receipt.before.totalAudit === 105 && receipt.before.outcomeReadDeny === 100 && receipt.before.otherAudit === 5 && receipt.before.archiveRows === 0 && receipt.before.archiveTableExisted === false, "receipt.before 计数正确");
    expect(receipt.after.totalAudit === 5 && receipt.after.outcomeReadDeny === 0 && receipt.after.archiveRows === 100 && receipt.after.archiveBatchRows === 100, "receipt.after 计数正确");
    expect(receipt.backupPath === backupPath && receipt.integrityCheck === "ok" && receipt.triggers.noDeleteRecreated === true, "receipt: backupPath/integrityCheck/trigger 记录正确");

    // 3) 触发器仍在且真正阻止 DELETE / UPDATE
    expect(!!afterApply.noDeleteSql && afterApply.noDeleteSql.includes("SF_AUDIT_IMMUTABLE") && /BEFORE DELETE ON sf_audit/i.test(afterApply.noDeleteSql), "apply 后 trg_sf_audit_no_delete 已重建且 RAISE SF_AUDIT_IMMUTABLE");
    expect(!!afterApply.noUpdateSql, "apply 后 trg_sf_audit_no_update 仍在");
    {
      const db = openReadWrite(controlPath);
      let delErr = null;
      let updErr = null;
      try {
        try {
          db.prepare("DELETE FROM sf_audit WHERE audit_id = ?").run(afterApply.audit[0].audit_id);
        } catch (e) {
          delErr = e;
        }
        try {
          db.prepare("UPDATE sf_audit SET reason = reason WHERE audit_id = ?").run(afterApply.audit[0].audit_id);
        } catch (e) {
          updErr = e;
        }
      } finally {
        db.close();
      }
      expect(delErr !== null && /SF_AUDIT_IMMUTABLE/.test(String(delErr.message)), "尝试 DELETE sf_audit 被触发器拒绝（SF_AUDIT_IMMUTABLE）");
      expect(updErr !== null && /SF_AUDIT_IMMUTABLE/.test(String(updErr.message)), "尝试 UPDATE sf_audit 被 no_update 触发器拒绝");
      expect(snapshotAudit(controlPath).audit.length === 5, "被拒绝的 DELETE/UPDATE 未改变行数（仍 5 行）");
    }

    // 4) 幂等二次 apply
    const backupDir2 = join(root, "backup-second");
    r = runCli(scriptPath, ["--data-dir", fixtureDir, "--apply", "--backup-dir", backupDir2]);
    expect(r.status === 0, "第二次 apply exit 0");
    expect(r.stdout.includes("alreadyApplied"), "第二次 apply 报告 alreadyApplied");
    expect(sameJson(snapshotAudit(controlPath), afterApply), "第二次 apply 不改库");
    expect(!existsSync(backupDir2), "第二次 apply 不新建备份目录");

    // 5) 反例：篡改 receipt.archivedCount -> 回滚拒绝且不写
    const tamperedPath = join(root, "receipt-tampered.json");
    writeFileSync(tamperedPath, JSON.stringify({ ...receipt, archivedCount: receipt.archivedCount + 1 }, null, 2), "utf8");
    const tamperDir = join(root, "backup-tamper-should-not-exist");
    r = runCli(scriptPath, ["--rollback", "--receipt", tamperedPath, "--data-dir", fixtureDir, "--backup-dir", tamperDir]);
    expect(r.status !== 0, "篡改 archivedCount 的 receipt 回滚被拒绝（非 0）");
    expect(sameJson(snapshotAudit(controlPath), afterApply), "receipt 反例不改库");
    expect(!existsSync(tamperDir), "receipt 反例不创建备份目录");

    // 6) rollback
    const rollbackDir = join(root, "backup-rollback");
    r = runCli(scriptPath, ["--rollback", "--receipt", receiptPath, "--data-dir", fixtureDir, "--backup-dir", rollbackDir]);
    expect(r.status === 0, "rollback exit 0", `status=${r.status}\n${r.stderr}\n${r.stdout.slice(-800)}`);
    const afterRollback = snapshotAudit(controlPath);
    expect(afterRollback.audit.length === 105, "rollback 后 sf_audit 恢复 105 行", String(afterRollback.audit.length));
    expect(expectAuditRowSets("audit-restored", afterRollback.audit, original.audit).ok, "rollback 后 105 行审计与原始逐字段全等（顺序/字段）");
    expect(afterRollback.archiveExists === true && afterRollback.archive.length === 0, "rollback 后 archive 表仍在但 0 行");
    expect(!!afterRollback.noDeleteSql && !!afterRollback.noUpdateSql, "rollback 后两个触发器仍在");
    {
      const db = openReadWrite(controlPath);
      let err = null;
      try {
        db.prepare("DELETE FROM sf_audit WHERE audit_id = ?").run(original.audit[0].audit_id);
      } catch (e) {
        err = e;
      } finally {
        db.close();
      }
      expect(err !== null && /SF_AUDIT_IMMUTABLE/.test(String(err.message)), "rollback 后 DELETE sf_audit 仍被触发器拒绝");
    }
    const rollbackBackup = join(rollbackDir, "control-pre-rollback.sqlite");
    expect(existsSync(rollbackBackup), "rollback 生成 control-pre-rollback.sqlite");
    expect(sameJson(snapshotAudit(rollbackBackup), afterApply), "回滚前备份 == apply 后快照（5 行 audit + 100 行 archive）");
    const rollbackReceiptPath = join(rollbackDir, "receipt-audit-noise-rollback.json");
    expect(existsSync(rollbackReceiptPath), "rollback 生成 receipt-audit-noise-rollback.json");
    const rbReceipt = readReceipt(rollbackReceiptPath);
    expect(
      rbReceipt.kind === "rollback" && rbReceipt.batch === receipt.batch && rbReceipt.restoredCount === 100 &&
        rbReceipt.deletedArchiveCount === 100 && rbReceipt.after.totalAudit === 105 && rbReceipt.after.archiveRows === 0,
      "rollback receipt: batch/restoredCount=100/deleted=100/after 计数正确",
    );

    // 7) 幂等二次 rollback
    const rollbackDir2 = join(root, "backup-rollback-again");
    r = runCli(scriptPath, ["--rollback", "--receipt", receiptPath, "--data-dir", fixtureDir, "--backup-dir", rollbackDir2]);
    expect(r.status === 0, "第二次 rollback exit 0");
    expect(r.stdout.includes("alreadyRolledBack"), "第二次 rollback 报告 alreadyRolledBack");
    expect(sameJson(snapshotAudit(controlPath), afterRollback), "第二次 rollback 不改库");
    expect(!existsSync(rollbackDir2), "第二次 rollback 不新建备份目录");

    // 8) 回滚后可再次 apply（新 batch）并再次 rollback
    const backupDir3 = join(root, "backup-reapply");
    r = runCli(scriptPath, ["--data-dir", fixtureDir, "--apply", "--backup-dir", backupDir3]);
    expect(r.status === 0, "rollback 后再次 apply exit 0", `status=${r.status}\n${r.stderr}`);
    const receipt2 = readReceipt(join(backupDir3, "receipt-audit-noise.json"));
    expect(receipt2.batch !== receipt.batch && receipt2.archivedCount === 100, "再次 apply 使用新 batch 并归档 100 行");
    const reApplied = snapshotAudit(controlPath);
    expect(reApplied.archive.length === 100 && reApplied.audit.length === 5, "再次 apply 后 archive 100 行 / audit 5 行");
    expect(reApplied.archive.every((x) => x.archive_batch === receipt2.batch), "再次 apply 的 archive 行均带新 batch");
    r = runCli(scriptPath, ["--rollback", "--receipt", join(backupDir3, "receipt-audit-noise.json"), "--data-dir", fixtureDir, "--backup-dir", join(root, "backup-rollback-reapply")]);
    expect(r.status === 0, "再次 apply 后 rollback exit 0", `status=${r.status}\n${r.stderr}`);
    expect(sameJson(snapshotAudit(controlPath), afterRollback), "再次 apply→rollback 后仍与原始终态一致");

    // 9) 异常路径：DROP no_delete 之后的 DELETE 被额外触发器阻断 -> 事务 ROLLBACK，no_delete 触发器必须仍在
    const failDir = join(root, "fixture-fail-delete");
    mkdirSync(failDir, { recursive: true });
    copyFileSync(join(root, "fixture-original-audit.sqlite"), join(failDir, "control.sqlite"));
    {
      const db = openReadWrite(join(failDir, "control.sqlite"));
      try {
        db.exec(
          "CREATE TRIGGER trg_selftest_block_delete BEFORE DELETE ON sf_audit BEGIN SELECT RAISE(ABORT, 'SELFTEST_BLOCK_DELETE'); END",
        );
      } finally {
        db.close();
      }
    }
    const failBackup = join(root, "backup-fail-delete");
    r = runCli(scriptPath, ["--data-dir", failDir, "--apply", "--backup-dir", failBackup]);
    expect(r.status !== 0, "DELETE 被额外触发器阻断时 apply 非 0（事务回滚）");
    expect((r.stdout + r.stderr).includes("SELFTEST_BLOCK_DELETE"), "失败输出包含底层 DELETE 错误（SELFTEST_BLOCK_DELETE）");
    const failedSnap = snapshotAudit(join(failDir, "control.sqlite"));
    expect(failedSnap.audit.length === 105 && sameJson(failedSnap.audit, original.audit), "异常回滚后 sf_audit 仍是原始 105 行（逐字段）");
    expect(failedSnap.archiveExists === false, "异常回滚后 archive 建表 DDL 一并回滚（表不存在）");
    expect(
      !!failedSnap.noDeleteSql && /SF_AUDIT_IMMUTABLE/.test(failedSnap.noDeleteSql) && /BEFORE DELETE ON sf_audit/i.test(failedSnap.noDeleteSql),
      "异常回滚后 trg_sf_audit_no_delete 已恢复且仍 RAISE SF_AUDIT_IMMUTABLE",
    );
    expect(!!failedSnap.noUpdateSql, "异常回滚后 trg_sf_audit_no_update 仍在");
    expect(existsSync(join(failBackup, "control.sqlite")), "失败 apply 仍保留写前备份");
    expect(!existsSync(join(failBackup, "receipt-audit-noise.json")), "失败 apply 不写 receipt");
    {
      const db = openReadWrite(join(failDir, "control.sqlite"));
      let err = null;
      try {
        db.prepare("DELETE FROM sf_audit WHERE audit_id = ?").run(failedSnap.audit[0].audit_id);
      } catch (e) {
        err = e;
      } finally {
        db.close();
      }
      // 额外阻塞触发器仍在，因此这里必然失败；关键是 no_delete 的回归已由上面的 sqlite_master 断言覆盖。
      expect(err !== null, "异常回滚后 DELETE sf_audit 仍被拒绝（阻塞触发器/不变量仍在）");
    }

    console.log(`\nSELFTEST PASS (${pass} checks, ${failed} failed)`);
    return 0;
  } catch (err) {
    console.log(`\nSELFTEST FAIL：${err && err.message ? err.message : err}`);
    if (err && err.stack) console.log(err.stack.split("\n").slice(1, 5).join("\n"));
    return 1;
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
    } catch {
      /* Windows 临时目录偶发句柄占用，交给系统清理 */
    }
  }
}

// ── CLI 解析 / 入口 ───────────────────────────────────────────────────────────
function parseCli(argv) {
  const opts = {
    help: false,
    selftest: false,
    apply: false,
    rollback: false,
    dryRun: false,
    dataDir: null,
    backupDir: null,
    receipt: null,
  };
  const valueOf = (arg, i) => {
    const eq = arg.indexOf("=");
    if (eq >= 0) return { value: arg.slice(eq + 1), next: i };
    if (i + 1 >= argv.length) throw new UsageError(`参数 ${arg} 缺少取值`);
    return { value: argv[i + 1], next: i + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--selftest") opts.selftest = true;
    else if (a === "--apply") opts.apply = true;
    else if (a === "--rollback") opts.rollback = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--data-dir" || a.startsWith("--data-dir=")) {
      const { value, next } = valueOf(a, i);
      if (!value) throw new UsageError("--data-dir 不能为空");
      opts.dataDir = value;
      i = next;
    } else if (a === "--backup-dir" || a.startsWith("--backup-dir=")) {
      const { value, next } = valueOf(a, i);
      if (!value) throw new UsageError("--backup-dir 不能为空");
      opts.backupDir = value;
      i = next;
    } else if (a === "--receipt" || a.startsWith("--receipt=")) {
      const { value, next } = valueOf(a, i);
      if (!value) throw new UsageError("--receipt 不能为空");
      opts.receipt = value;
      i = next;
    } else {
      throw new UsageError(`未知参数: ${a}`);
    }
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseCli(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`[用法错误] ${err.message}`);
      console.error("使用 --help 查看完整用法。");
      return 2;
    }
    throw err;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (opts.selftest) {
    if (opts.apply || opts.rollback || opts.dataDir || opts.backupDir || opts.receipt || opts.dryRun) {
      console.error("[用法错误] --selftest 不能与 --apply / --rollback / --data-dir / --backup-dir / --receipt / --dry-run 混用。");
      return 2;
    }
    return await runSelftest();
  }
  if (opts.apply && opts.rollback) {
    console.error("[用法错误] --apply 与 --rollback 互斥。");
    return 2;
  }
  if (opts.dryRun && (opts.apply || opts.rollback)) {
    console.error("[用法错误] --dry-run 不能与 --apply / --rollback 混用（dry-run 是默认行为）。");
    return 2;
  }
  if (opts.rollback && !opts.receipt) {
    console.error("[用法错误] --rollback 必须配合 --receipt <path> 使用。");
    return 2;
  }
  if (opts.receipt && !opts.rollback) {
    console.error("[用法错误] --receipt 仅用于 --rollback。");
    return 2;
  }
  const dataDir = resolve(opts.dataDir ?? DEFAULT_DATA_DIR);
  const backupDirOpt = opts.backupDir ? resolve(opts.backupDir) : null;
  if (opts.rollback) {
    return await cmdRollback({ dataDir, receiptPath: resolve(opts.receipt), backupDirOpt });
  }
  if (opts.apply) {
    return await cmdApply({ dataDir, backupDirOpt });
  }
  return cmdDryRun({ dataDir });
}

const isDirectRun = (() => {
  try {
    return resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1] ?? "").toLowerCase();
  } catch {
    return true;
  }
})();

if (isDirectRun) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[失败] ${err && err.message ? err.message : err}`);
      if (err && err.stack) console.error(err.stack.split("\n").slice(1, 6).join("\n"));
      process.exitCode = 1;
    });
}

export { TOOL, PREDICATE_SQL, EXPECTED_AUDIT_COLUMNS };
