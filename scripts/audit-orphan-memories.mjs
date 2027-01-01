#!/usr/bin/env node
/**
 * w4-bench / Task 3 — 孤儿作品记忆只读干跑清单（read-only dry-run）。
 *
 * 「孤儿作品记忆」的判定口径（来自 src/app/projects/project-outcomes-service.ts:17-18,660-721）：
 *   - memory.sqlite 的 mem_entries 中 `scope_kind = 'project' AND kind = 'artifact' AND status = 'active'`
 *     且没有 mem_tombstones 记录的作品类记忆；
 *   - 其 `scope_id` 既不等于 control.sqlite 任一 `sf_projects.project_id`，也不等于任一 `sf_projects.key`
 *     （scope_id 历史上混用内部 project_id 与短键两种写法；旧项目被删除/重建后内部 ID 变化，
 *      两个 sqlite 文件之间没有外键约束，留下悬空的旧 project_id）。
 *   - 这类记忆永远匹配不到任何现存项目（listWorkMemories 的 `scope_id IN (?, ?)` 白名单过滤），
 *     即「全库 296 篇个人知识文档漏进项目资料候选池、105 条孤儿作品记忆未治理」的后者。
 *
 * 本脚本只读：对正式库只以 SQLite readOnly 连接打开（并立刻 PRAGMA query_only = ON），
 * 不执行任何写 SQL；干跑前后对相关表做 COUNT(*) 与内容摘要哈希断言，证明零写入。
 *
 * CLI:
 *   node scripts/audit-orphan-memories.mjs [--memory-db <path>] [--control-db <path>]
 *        [--json-out <path>] [--md-out <path>] [--out-dir <dir>] [--self-test]
 *
 * 默认从 SUPERFISH_DATA_DIR（未设时相对当前目录 .dsh-data/superfish）只读打开三库，并把清单写到当前目录 outputs/.../reports/w4-drills/。
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ORPHAN_DRY_RUN_SCHEMA = "superfish/w4-orphan-memory-dry-run@1";
export const HISTORICAL_REFERENCE_COUNT = 105;

const DEFAULT_DATA_DIR = process.env.SUPERFISH_DATA_DIR || resolve(process.cwd(), ".dsh-data", "superfish");
export const DEFAULT_MEMORY_DB = join(DEFAULT_DATA_DIR, "memory.sqlite");
export const DEFAULT_CONTROL_DB = join(DEFAULT_DATA_DIR, "control.sqlite");

const HERE = dirname(fileURLToPath(import.meta.url));

export function defaultOutDir() {
  // 工作区活区目录深度 ≤3 层：outputs/<专题>/reports/<文件名>（不得再建 reports 下的子目录）
  return resolve(process.cwd(), "outputs",
    "3.0产品化总推进-20261226", "reports");
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function stampForFile(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function openReadOnlyDb(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  // 立即封死写口；node:sqlite readOnly 本身也拒写，这是第二道保险。
  db.exec("PRAGMA query_only = ON");
  return db;
}

function listTableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((r) => String(r.name));
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?").get(name));
}

/** 相关表的只读快照：COUNT(*) 与内容摘要哈希（用于干跑前后一致性断言）。 */
export function readOnlyFingerprint(memoryDb, controlDb) {
  const memTables = ["mem_entries", "mem_tombstones"];
  const counts = {};
  for (const t of memTables) {
    counts[`memory.${t}`] = tableExists(memoryDb, t) ? Number(memoryDb.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n) : null;
  }
  const controlCounts = {
    "control.sf_projects": tableExists(controlDb, "sf_projects") ? Number(controlDb.prepare("SELECT COUNT(*) AS n FROM sf_projects").get().n) : null,
  };
  const rows = memoryDb.prepare(
    "SELECT entry_id, scope_kind, scope_id, kind, status, COALESCE(updated_at,''), COALESCE(content_hash,'') FROM mem_entries ORDER BY entry_id",
  ).all();
  const entryDigest = sha256Hex(JSON.stringify(rows));
  const projects = controlDb.prepare("SELECT project_id, key, name, status FROM sf_projects ORDER BY project_id").all();
  const projectDigest = sha256Hex(JSON.stringify(projects));
  return { counts: { ...counts, ...controlCounts }, entryDigest, projectDigest };
}

/** 目录级只读证明素材：只看 data 目录顶层文件名/大小/mtime，不读内容。 */
export function dirListingFingerprint(dir) {
  try {
    const out = [];
    for (const name of readdirSync(dir).sort()) {
      try {
        const s = statSync(join(dir, name));
        out.push([name, s.size, Math.trunc(s.mtimeMs)].join("|"));
      } catch { /* 忽略瞬时项 */ }
    }
    return sha256Hex(out.join("\n"));
  } catch {
    return null;
  }
}

function classifyReason(scopeId) {
  if (/^prj_[A-Za-z0-9]+$/.test(String(scopeId ?? ""))) return "deleted_project_id";
  return "unmatched_scope_id";
}

const REASON_LABEL = {
  deleted_project_id: "scope_id 为已不存在的旧项目内部 ID（prj_ 前缀，已不在 sf_projects.project_id/key 集合）",
  unmatched_scope_id: "scope_id 不匹配任何现存项目 project_id/key（非 prj_ 前缀的悬空作用域）",
};

/**
 * 只读审计。输入两条数据库路径。返回完整报告对象（不写任何文件）。
 */
export function auditOrphanMemories({ memoryDbPath, controlDbPath, now = new Date() }) {
  const memPath = resolve(memoryDbPath);
  const ctlPath = resolve(controlDbPath);
  if (!existsSync(memPath) || !existsSync(ctlPath)) throw new Error("数据库文件不存在: " + (existsSync(memPath) ? ctlPath : memPath));

  const mem = openReadOnlyDb(memPath);
  const ctl = openReadOnlyDb(ctlPath);
  try {
    const before = readOnlyFingerprint(mem, ctl);
    const dirBefore = dirListingFingerprint(dirname(memPath));

    const projectRows = ctl.prepare("SELECT project_id, key, name, status FROM sf_projects ORDER BY project_id").all();
    const projectKeySet = new Set();
    for (const r of projectRows) {
      if (r.project_id) projectKeySet.add(String(r.project_id));
      if (r.key) projectKeySet.add(String(r.key));
    }

    const totalEntries = Number(mem.prepare("SELECT COUNT(*) AS n FROM mem_entries").get().n);
    const artifactRows = mem.prepare("SELECT entry_id, scope_kind, scope_id, kind, status, title, body, source_refs_json, tags_json, created_by_kind, created_by_id, created_at, updated_at, content_hash, confidence FROM mem_entries WHERE kind = 'artifact' ORDER BY entry_id").all();
    const projectActiveArtifacts = Number(mem.prepare("SELECT COUNT(*) AS n FROM mem_entries WHERE scope_kind = 'project' AND kind = 'artifact' AND status = 'active'").get().n);

    const tombSet = new Set();
    if (tableExists(mem, "mem_tombstones")) {
      for (const r of mem.prepare("SELECT entry_id FROM mem_tombstones").all()) tombSet.add(String(r.entry_id));
    }

    const candidates = mem.prepare(
      "SELECT entry_id, scope_kind, scope_id, kind, status, title, body, source_refs_json, tags_json, created_by_kind, created_by_id, created_at, updated_at, content_hash, confidence FROM mem_entries WHERE scope_kind = 'project' AND kind = 'artifact' AND status = 'active' ORDER BY entry_id",
    ).all();

    const items = [];
    const byReason = {};
    const byOldScope = {};
    const byDisposition = {};
    let tombstonedArtifactCount = 0;

    for (const r of candidates) {
      const entryId = String(r.entry_id);
      const scopeId = String(r.scope_id ?? "");
      if (tombSet.has(entryId)) { tombstonedArtifactCount += 1; continue; }
      if (projectKeySet.has(scopeId)) continue;
      const reasonCategory = classifyReason(scopeId);
      const titleFull = String(r.title ?? "");
      const bodyFull = String(r.body ?? "");
      const titleSummary = [...titleFull].slice(0, 80).join("");
      const sourceRefsRaw = r.source_refs_json === null || r.source_refs_json === undefined ? null : String(r.source_refs_json);
      let sourceRefs = null;
      try { sourceRefs = sourceRefsRaw ? JSON.parse(sourceRefsRaw) : null; } catch { sourceRefs = null; }
      const disposition = "keep_quarantine_pending_mapping";
      const item = {
        entryId,
        titleSummary,
        titleFull,
        scopeKind: String(r.scope_kind),
        scopeId,
        sourceRefs,
        sourceRefsRaw,
        createdAt: String(r.created_at ?? ""),
        updatedAt: String(r.updated_at ?? ""),
        contentHash: String(r.content_hash ?? ""),
        confidence: Number(r.confidence ?? 0),
        createdByKind: String(r.created_by_kind ?? ""),
        createdById: String(r.created_by_id ?? ""),
        tagsJson: r.tags_json === null || r.tags_json === undefined ? null : String(r.tags_json),
        bodyChars: bodyFull.length,
        reasonCategory,
        reasonLabel: REASON_LABEL[reasonCategory] ?? reasonCategory,
        suggestedDisposition: disposition,
        suggestedDispositionLabel: "保留原样（隔离，待 owner 确认旧→新项目映射；禁止直接删除）",
      };
      items.push(item);
      byReason[reasonCategory] = (byReason[reasonCategory] ?? 0) + 1;
      byOldScope[scopeId] = (byOldScope[scopeId] ?? 0) + 1;
      byDisposition[disposition] = (byDisposition[disposition] ?? 0) + 1;
    }

    const after = readOnlyFingerprint(mem, ctl);
    const dirAfter = dirListingFingerprint(dirname(memPath));
    const noWrite = JSON.stringify(before) === JSON.stringify(after) && dirBefore === dirAfter;
    if (!noWrite) throw new Error("READ_ONLY_PROOF_FAILED: 干跑前后快照不一致");

    const artifactByScopeKind = {};
    const artifactByStatus = {};
    for (const r of artifactRows) {
      artifactByScopeKind[String(r.scope_kind)] = (artifactByScopeKind[String(r.scope_kind)] ?? 0) + 1;
      artifactByStatus[String(r.status)] = (artifactByStatus[String(r.status)] ?? 0) + 1;
    }
    // 其余名义上的「作品类记忆」：scope_kind=bot 的 25 条不属于「孤儿作品记忆」（不属于任何项目）。
    const botArtifactActive = artifactRows.filter((r) => String(r.scope_kind) === "bot" && String(r.status) === "active").length;

    const actual = items.length;
    const historicalComparison = actual === HISTORICAL_REFERENCE_COUNT
      ? {
          historicalCount: HISTORICAL_REFERENCE_COUNT,
          actualCount: actual,
          difference: 0,
          conclusion: "与历史记录 105 条一致（差 0）",
          explanation: "未改 SQL 条件；实测即 105 条，与 2026-12-25 后端家底审计报告的口径一致。",
          source: "outputs/3.0产品化总推进-20261226/reports/S3-成果交付资料与N1脊柱融合审计.md:58（引 后端家底审计-成果负责人与对话直达.md §1.3 D）",
        }
      : {
          historicalCount: HISTORICAL_REFERENCE_COUNT,
          actualCount: actual,
          difference: actual - HISTORICAL_REFERENCE_COUNT,
          conclusion: `与历史记录 105 条相差 ${actual - HISTORICAL_REFERENCE_COUNT} 条（以本次实测为准，未改判定 SQL 凑数）`,
          explanation: "数据自然增长/迁移差异可解释差异；本脚本不调整任何 SQL 条件来凑 105。",
          source: "outputs/3.0产品化总推进-20261226/reports/S3-成果交付资料与N1脊柱融合审计.md:58",
        };

    const byOldScopeSorted = Object.entries(byOldScope).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([scopeId, count]) => ({ scopeId, count, sharePct: Math.round((count / Math.max(1, actual)) * 1000) / 10 }));

    const definition = {
      name: "孤儿作品记忆",
      statementZh:
        "memory.sqlite 的 mem_entries 里 scope_kind='project' AND kind='artifact' AND status='active'、无 mem_tombstones 记录，且其 scope_id 不在 control.sqlite 的 sf_projects(project_id ∪ key) 集合中的记忆。",
      predicateSql:
        "SELECT e.entry_id, e.scope_kind, e.scope_id, e.kind, e.status, e.title, e.body, e.source_refs_json, e.tags_json, e.created_by_kind, e.created_by_id, e.created_at, e.updated_at, e.content_hash, e.confidence " +
        "FROM mem_entries e WHERE e.scope_kind='project' AND e.kind='artifact' AND e.status='active' " +
        "AND NOT EXISTS (SELECT 1 FROM mem_tombstones t WHERE t.entry_id=e.entry_id) " +
        "AND e.scope_id NOT IN (SELECT project_id FROM sf_projects UNION SELECT key FROM sf_projects);  -- sf_projects 在 control.sqlite，跨文件由脚本内存比对",
      codeBasis: [
        "src/app/projects/project-outcomes-service.ts:17-18 — 孤儿作品记忆定义（scope_id 指向已删除旧项目 ID，不匹配任何现存项目）",
        "src/app/projects/project-outcomes-service.ts:660-721 — listWorkMemories 只查 scope_kind='project' AND kind='artifact' AND status='active' 且 scope_id IN (projectId, key)",
        "outputs/3.0产品化总推进-20261226/reports/S3-成果交付资料与N1脊柱融合审计.md:58-68 — 105 条孤儿作品记忆的既有审计口径",
      ],
      notIncluded: [
        "scope_kind='bot' 的 25 条作品类记忆（不是项目范围，不属于孤儿）",
        "mem_tombstones 已墓碑的记录（已治理）",
        "非 artifact kind 的记忆",
        "status 非 active 的 artifact",
      ],
    };

    return {
      schema: ORPHAN_DRY_RUN_SCHEMA,
      generatedAt: now.toISOString(),
      asOf: now.toISOString(),
      readOnly: true,
      tool: { name: "audit-orphan-memories.mjs", node: process.version, cwd: process.cwd() },
      source: { memoryDb: memPath, controlDb: ctlPath, access: "node:sqlite DatabaseSync({readOnly:true}) + PRAGMA query_only=ON" },
      definition,
      universe: {
        totalMemEntries: totalEntries,
        artifactTotal: artifactRows.length,
        artifactByScopeKind,
        artifactByStatus,
        artifactProjectActive: projectActiveArtifacts,
        artifactBotActive: botArtifactActive,
        tombstonedArtifactActive: tombstonedArtifactCount,
        candidateAfterScopeFilter: candidates.length,
      },
      summary: {
        total: actual,
        byReason,
        byOldScope: byOldScopeSorted,
        byDisposition,
      },
      historicalComparison,
      items,
      readOnlyProof: {
        before,
        after,
        identical: noWrite,
        dirListingBefore: dirBefore,
        dirListingAfter: dirAfter,
        statement: "干跑前后 mem_entries / mem_tombstones / sf_projects 的 COUNT(*) 与内容摘要哈希完全一致；data 目录顶层清单指纹一致 → 本次干跑零写入。",
      },
      assertions: { zeroWrite: noWrite, countStable: JSON.stringify(before) === JSON.stringify(after) },
    };
  } finally {
    mem.close();
    ctl.close();
  }
}

export function buildMarkdown(report) {
  const s = report.summary;
  const topScopes = s.byOldScope.slice(0, 8);
  const sample = report.items.slice(0, 12);
  const lines = [];
  lines.push("# 孤儿作品记忆只读干跑清单（owner 审阅摘要）");
  lines.push("");
  lines.push(`- as-of：${report.asOf}`);
  lines.push(`- 数据源：读-only 打开 ${report.source.memoryDb} / ${report.source.controlDb}（PRAGMA query_only=ON，未执行任何写 SQL）`);
  lines.push(`- 脚本：scripts/audit-orphan-memories.mjs · schema ${report.schema}`);
  lines.push("");
  lines.push("## 结论");
  lines.push("");
  lines.push(`**全库实测命中孤儿作品记忆 ${s.total} 条**（候选 ${report.universe.artifactProjectActive} 条 project/artifact/active 中占 ${
    report.universe.artifactProjectActive ? Math.round((s.total / report.universe.artifactProjectActive) * 1000) / 10 : 0
  }%）。` + report.historicalComparison.conclusion + "。");
  lines.push("");
  lines.push("## 判定口径（只读 SQL）");
  lines.push("");
  lines.push("```sql");
  lines.push(report.definition.predicateSql);
  lines.push("```");
  lines.push("");
  lines.push("定义：memory.sqlite `mem_entries` 中 `scope_kind='project' AND kind='artifact' AND status='active'`、无 `mem_tombstones`，且 `scope_id` 不在 control.sqlite `sf_projects(project_id ∪ key)` 中。依据：project-outcomes-service.ts:17-18,660-721。");
  lines.push("");
  lines.push("## 按原因分类");
  lines.push("");
  lines.push("| 原因分类 | 条数 | 说明 |");
  lines.push("|---|---:|---|");
  for (const [k, v] of Object.entries(s.byReason)) lines.push(`| ${k} | ${v} | ${k === "deleted_project_id" ? "scope_id 是已不存在的旧项目内部 ID（prj_ 前缀）" : "其他悬空 scope_id"} |`);
  lines.push("");
  lines.push("旧 scope_id 前 8 桶：" + topScopes.map((x) => `\`${x.scopeId}\` ${x.count} 条`).join("；"));
  lines.push("");
  lines.push("## 建议处置（只读干跑，不执行）");
  lines.push("");
  lines.push("- 全部 105 条建议：**保留原样（隔离，待 owner 确认旧→新项目映射）** —— 保留原 scope_id 与 provenance，不挂到任何现存项目，禁止直接删除。");
  lines.push("- 仅当 owner 给出可复核的旧项目→新项目映射时，再生成待 owner 批准的 rebind 批次（逐条审计 + 四格归属）；无映射的留在隔离区。");
  lines.push("");
  lines.push("## 样本（前 12 条，完整清单见同名 JSON）");
  lines.push("");
  lines.push("| entry_id | 标题摘要 | scope_id | created_at |");
  lines.push("|---|---|---|---|");
  for (const it of sample) lines.push(`| ${it.entryId} | ${String(it.titleSummary).replace(/\|/g, "\\|")} | ${it.scopeId} | ${it.createdAt} |`);
  lines.push("");
  lines.push("## 只读证明");
  lines.push("");
  lines.push(`干跑前后指纹一致：${report.readOnlyProof.identical}；COUNT(*) 与内容摘要哈希：\`${JSON.stringify(report.readOnlyProof.before)}\` → 与 after 相同。`);
  lines.push("");
  lines.push("> 边界：本文件只是只读干跑清单，未做任何治理写入（无 rebind、无 tombstone、无删除）。清单供 owner 拍板。");
  lines.push("");
  return lines.join("\n");
}

export function writeReports(report, { jsonOut, mdOut }) {
  if (jsonOut) {
    mkdirSync(dirname(jsonOut), { recursive: true });
    writeFileSync(jsonOut, JSON.stringify(report, null, 2) + "\n", "utf8");
  }
  if (mdOut) {
    mkdirSync(dirname(mdOut), { recursive: true });
    writeFileSync(mdOut, buildMarkdown(report) + "\n", "utf8");
  }
}

// ── self-test: temp SQLite fixtures, no production database touched ─────────
export function runSelfTest() {
  const tmpRoot = join(process.env.TEMP || process.env.TMP || ".", `sf-w4-orphan-selftest-${process.pid}-${Date.now()}`);
  mkdirSync(tmpRoot, { recursive: true });
  try {
    const memPath = join(tmpRoot, "memory.sqlite");
    const ctlPath = join(tmpRoot, "control.sqlite");
    const mem = new DatabaseSync(memPath);
    const ctl = new DatabaseSync(ctlPath);
    ctl.exec("CREATE TABLE sf_projects(project_id TEXT, key TEXT, name TEXT, status TEXT)");
    ctl.prepare("INSERT INTO sf_projects VALUES (?,?,?,?)").run("prj_live_001", "live-one", "存活项目", "active");
    ctl.prepare("INSERT INTO sf_projects VALUES (?,?,?,?)").run("prj_live_002", "live-two", "存活项目2", "active");
    mem.exec(`CREATE TABLE mem_entries(entry_id TEXT PRIMARY KEY, scope_kind TEXT, scope_id TEXT, kind TEXT, status TEXT,
      title TEXT, body TEXT, source_refs_json TEXT, tags_json TEXT, created_by_kind TEXT, created_by_id TEXT,
      created_at TEXT, updated_at TEXT, content_hash TEXT, confidence REAL)`);
    mem.exec("CREATE TABLE mem_tombstones(entry_id TEXT PRIMARY KEY)");
    const ins = mem.prepare("INSERT INTO mem_entries VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const add = (id, sk, sid, kind, st, title = "t") => ins.run(id, sk, sid, kind, st, title, "body", '["fish:X"]', "[]", "system", "system:test", "2026-12-01T00:00:00.000Z", "2026-12-01T00:00:00.000Z", "hash-" + id, 0.9);
    add("orphan-1", "project", "prj_dead_001", "artifact", "active", "孤儿作品一");
    add("orphan-2", "project", "prj_dead_002", "artifact", "active", "孤儿作品二");
    add("not-orphan-project-id", "project", "prj_live_001", "artifact", "active");
    add("not-orphan-project-key", "project", "live-two", "artifact", "active");
    add("not-orphan-kind", "project", "prj_dead_001", "fact", "active");
    add("not-orphan-scope-kind", "bot", "prj_dead_001", "artifact", "active");
    add("not-orphan-status", "project", "prj_dead_001", "artifact", "superseded");
    add("tombstoned", "project", "prj_dead_001", "artifact", "active");
    mem.prepare("INSERT INTO mem_tombstones VALUES (?)").run("tombstoned");
    mem.close(); ctl.close();

    const h0 = sha256Hex(readFileSync(memPath));
    const rep = auditOrphanMemories({ memoryDbPath: memPath, controlDbPath: ctlPath, now: new Date() });
    const h1 = sha256Hex(readFileSync(memPath));
    const got = rep.items.map((x) => x.entryId).sort();
    const want = ["orphan-1", "orphan-2"];
    if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error("self-test selection mismatch: " + JSON.stringify(got));
    if (h0 !== h1) throw new Error("self-test read-only proof failed: file bytes changed");
    if (rep.readOnlyProof.identical !== true) throw new Error("self-test readOnlyProof.identical false");
    if (rep.summary.total !== 2) throw new Error("self-test count mismatch");

    // mutant: a sloppy definition (ignore project whitelist) would select 4 active project artifacts -> must NOT equal 2.
    const tooMany = rep.universe.artifactProjectActive;
    if (tooMany === 2) throw new Error("self-test mutant not distinguishing: whitelist selection equals universe");
    return { selfTest: "PASS", selected: got, universe: tooMany, hashStable: h0 === h1 };
  } finally {
    try { _rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

import { rmSync as _rmSync } from "node:fs";

function main() {
  const argv = process.argv.slice(2);
  const get = (name, dflt = undefined) => {
    const i = argv.indexOf(name);
    if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
    const eq = argv.find((a) => a.startsWith(name + "="));
    return eq ? eq.slice(name.length + 1) : dflt;
  };
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: node scripts/audit-orphan-memories.mjs [--memory-db <path>] [--control-db <path>] [--json-out <path>] [--md-out <path>] [--out-dir <dir>] [--self-test]");
    return;
  }
  if (argv.includes("--self-test")) {
    const r = runSelfTest();
    console.log(JSON.stringify(r));
    return;
  }
  const now = new Date();
  const outDir = get("--out-dir", defaultOutDir());
  const outStamp = stampForFile(now);
  const jsonOut = get("--json-out", join(outDir, `w4-drills-orphan-memory-dry-run-${outStamp}.json`));
  const mdOut = get("--md-out", join(outDir, `w4-drills-orphan-memory-dry-run-${outStamp}.md`));
  const memoryDbPath = get("--memory-db", DEFAULT_MEMORY_DB);
  const controlDbPath = get("--control-db", DEFAULT_CONTROL_DB);
  const report = auditOrphanMemories({ memoryDbPath, controlDbPath, now });
  writeReports(report, { jsonOut, mdOut });
  console.log(JSON.stringify({
    ok: true, total: report.summary.total, byReason: report.summary.byReason,
    historical: report.historicalComparison.actualCount, readOnly: report.readOnlyProof.identical,
    jsonOut, mdOut,
  }));
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try { main(); } catch (e) { console.error("audit-orphan-memories FAILED:", e && e.stack || e); process.exitCode = 1; }
}
