#!/usr/bin/env node
/**
 * remediate-case-attribution-v29.mjs — 按证据回绑职能案例的一次性运维脚本
 * ---------------------------------------------------------------------------------------------
 * 用途：
 *   - 把一批来源有争议的职能案例按证据回绑到正确职能：一部分转到新建的 draft 职能，
 *     其余转到既有目标职能；不迁移清单以外的案例，不发布任何职能，不改 memory.sqlite。
 *   - 仓库只内置一套合成自测夹具（SELFTEST_SCENARIO），不含任何真实生产标识、会话或业务标题。
 *     对真实库执行 dry-run / apply / rollback 时，必须由操作者通过外部 `--plan <path>` 传入
 *     私有案例清单与职能映射（JSON，不随仓库提交）；缺参或结构不符直接拒绝，不做任何写入。
 *
 * 外部计划（--plan，version = 1）：
 *   {
 *     "version": 1,
 *     "sourceFunction": { "id", "slug", "name", "alias" },
 *     "contentFunction": { "id", "slug", "name" },
 *     "generalFunction": { "id", "slug", "name", "summary", "level", "revisionId", "proposedBy",
 *                          "body", "stepsJson", "aliases": [string, ...] },
 *     "evidenceScopes": [string, ...],
 *     "cases": [{ "caseId", "title", "kind", "sourceKind", "sourceRef", "scope", "target" }]
 *   }
 *   - target 取 "general" 或 "content"；所有案例的 from 为 sourceFunction.id，to 按 target 推导。
 *   - scope 为 null 表示由 source_kind='human_tag' 提供证据（与既有证据校验口径一致）。
 *   - 可选：case.admissionStatus / case.admissionTitle 只用于 --selftest 夹具种子，可省略。
 *
 * 安全契约：
 *   - 默认 DRY-RUN：只以 `readOnly: true` 打开 control.sqlite / memory.sqlite，不停机、不写文件、退出 0。
 *   - 只有显式 `--apply` 才写；写前用 node:sqlite `backup()` 做在线一致备份到时间戳目录并打印路径；
 *     写入全部在一个 `BEGIN IMMEDIATE ... COMMIT` 事务里完成，失败即 ROLLBACK。
 *   - 清单（case_id + 标题 + 当前/目标 function_id）与目标职能对象只来自 `--plan` 或内置自测夹具；
 *     dry-run / apply 按 source_ref 动态查 `memory.sqlite.mem_admissions.scope_id` 复核清单，
 *     并把「规则推导集合」与清单集合做双向比对；不一致即报错不写。
 *     若 dataDir 下没有 memory.sqlite（仅临时自测夹具），回退为显式 case_id 清单 + 标题/source_kind 断言，
 *     并在输出与 receipt 的 evidence.mode 里如实记录 fallback。
 *   - 幂等：清单内案例全部已在目标职能 -> `alreadyApplied`，不写；若混杂/异常 -> 报错且不写。
 *   - `--rollback --receipt <path>`：读取本脚本 apply 写出的 receipt，先备份当前库，再在单个事务内
 *     恢复清单内案例的 function_id/updated_at，删除本次创建的 aliases/revision/function（删除前验证无其它引用）；
 *     已回滚则 `alreadyRolledBack` 幂等退出 0。
 *   - 不触碰任何其它文件，不触碰 memory.sqlite 的数据，不发布任何职能，不写密钥。
 *
 * 生产执行建议（本脚本不会自动执行 apply）：
 *   1) 操作者从私有渠道准备 --plan 文件（放在仓库外或 .tmp/ 等未跟踪位置），先 dry-run 看名单与计数；
 *   2) 暂停 autopilot / 宿主写入并等待在途批次结束，避免脚本执行期间新写入与备份窗口交错；
 *   3) `node scripts/remediate-case-attribution-v29.mjs --apply --plan <path>`（默认备份目录
 *      <backup-root>/<timestamp>/），记录输出的 backupPath 与 receipt；
 *   4) 需要撤销：`node scripts/remediate-case-attribution-v29.mjs --rollback --receipt <path> --plan <path>`；
 *   5) 恢复 autopilot。
 *
 * 用法：node scripts/remediate-case-attribution-v29.mjs --help
 *       node scripts/remediate-case-attribution-v29.mjs --plan <path> [--dry-run] [--data-dir <dir>] [--backup-dir <dir>]
 *       node scripts/remediate-case-attribution-v29.mjs --apply --plan <path> [--data-dir <dir>] [--backup-dir <dir>]
 *       node scripts/remediate-case-attribution-v29.mjs --rollback --receipt <path> --plan <path> [--data-dir <dir>] [--backup-dir <dir>]
 *       node scripts/remediate-case-attribution-v29.mjs --selftest
 *
 * 退出码：0 成功/幂等/DRY-RUN 计划有效；1 校验或执行失败；2 用法错误。
 * 运行时：系统 node v26 的 node:sqlite（DatabaseSync / backup）；UTF-8 无 BOM、LF。
 */
import { DatabaseSync, backup } from "node:sqlite";
import { createHash, randomBytes } from "node:crypto";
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

const TOOL = "remediate-case-attribution-v29";
const VERSION = 1;
const DEFAULT_DATA_DIR = process.env.SUPERFISH_DATA_DIR || join(homedir(), ".dsh-data", "superfish");
const DEFAULT_BACKUP_ROOT = process.env.SUPERFISH_BACKUP_DIR || join(homedir(), ".dsh-backups", "superfish");
const BUSY_TIMEOUT_MS = 10000;

// ── 内置合成自测夹具（仅 --selftest 使用；全部标识与文案都是虚构占位）──────────────
const SELFTEST_SCENARIO = Object.freeze({
  version: 1,
  sourceFunction: {
    id: "fn_selftest_source",
    slug: "selftest-source",
    name: "自测原职能",
    alias: "自测原别名",
  },
  contentFunction: {
    id: "fn_selftest_content",
    slug: "selftest-content",
    name: "自测目标职能",
  },
  generalFunction: {
    id: "fn_selftest_general",
    slug: "selftest-general",
    name: "自测通用职能",
    summary: "自测占位摘要：跨领域协作偏好与反例",
    level: "L1",
    revisionId: "fvr_selftest_general_001",
    proposedBy: "script:remediate-case-attribution-v29",
    body: "# 自测通用职能\n\n自测占位正文：用于验证草稿创建、迁移与回滚；尚未发布。",
    stepsJson: "[]",
    aliases: ["selftest-alias-a", "合成别名乙"],
  },
  evidenceScopes: ["合成范围甲", "合成范围乙", "合成范围丙"],
  cases: [
    {
      caseId: "fca_selftest_attr_01",
      title: "合成样例 01：流程说明定稿对照",
      kind: "calibration",
      sourceKind: "edit_diff",
      sourceRef: "adm_selftest_attr_01",
      scope: "合成范围甲",
      target: "general",
    },
    {
      caseId: "fca_selftest_attr_02",
      title: "合成样例 02：约束说明定稿对照",
      kind: "calibration",
      sourceKind: "edit_diff",
      sourceRef: "adm_selftest_attr_02",
      scope: "合成范围甲",
      target: "general",
    },
    {
      caseId: "fca_selftest_attr_03",
      title: "合成样例 03：拒绝反例记录",
      kind: "negative",
      sourceKind: "reject_reason",
      sourceRef: "adm_selftest_attr_03",
      scope: "合成范围甲",
      target: "general",
      admissionStatus: "rejected",
    },
    {
      caseId: "fca_selftest_attr_04",
      title: "合成样例 04：流程说明定稿对照",
      kind: "calibration",
      sourceKind: "edit_diff",
      sourceRef: "adm_selftest_attr_04",
      scope: "合成范围乙",
      target: "general",
    },
    {
      caseId: "fca_selftest_attr_05",
      title: "合成样例 05：对话反例",
      kind: "negative",
      sourceKind: "human_tag",
      sourceRef: "session-selftest-tag-01",
      scope: null,
      target: "general",
    },
    {
      caseId: "fca_selftest_attr_06",
      title: "合成样例 06：对话好例",
      kind: "golden",
      sourceKind: "human_tag",
      sourceRef: "session-selftest-tag-02",
      scope: null,
      target: "general",
    },
    {
      caseId: "fca_selftest_attr_07",
      title: "合成样例 07：领域样例定稿对照",
      kind: "calibration",
      sourceKind: "edit_diff",
      sourceRef: "adm_selftest_attr_07",
      scope: "合成范围丙",
      target: "content",
    },
  ],
});

// ── 当前生效的清单（由 --plan 外部输入或内置合成夹具装载）─────────────────────────
let SOURCE_FUNCTION_ID = "";
let SOURCE_SLUG = "";
let SOURCE_NAME = "";
let SOURCE_ALIAS = "";
let CONTENT_FUNCTION_ID = "";
let CONTENT_SLUG = "";
let CONTENT_NAME = "";
let GENERAL_FUNCTION_ID = "";
let GENERAL_SLUG = "";
let GENERAL_NAME = "";
let GENERAL_SUMMARY = "";
let GENERAL_LEVEL = "";
let GENERAL_REVISION_ID = "";
let PROPOSED_BY = "";
let GENERAL_BODY = "";
let STEPS_JSON = "";
let NEW_ALIASES = [];
let EVIDENCE_SCOPES = [];
let GENERAL_BODY_HASH = "";
let STEPS_HASH = "";
let CASES = [];
let SAFE_CASE_IDS = [];
let CASE_BY_ID = new Map();

// ── 哈希口径（与引擎 v1 caliber 对齐）─────────────────────────────────────────
// 引擎 `computeRevisionBodyHash` = sha256Hex(normalizeText(body))，normalizeText = NFKC + trim；
// `computeStepsHash([])` = sha256Hex(JSON.stringify([])) = sha256Hex("[]")。
function sha256Hex(material) {
  return createHash("sha256").update(material, "utf8").digest("hex");
}
function normalizeText(text) {
  return String(text).normalize("NFKC").trim();
}

function scenarioString(obj, key, label) {
  const value = obj && obj[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`plan.${label} 必须是非空字符串`);
  }
  return value;
}

function applyScenario(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("plan 必须是 JSON 对象");
  if (raw.version !== 1) throw new Error(`plan.version 必须是 1（收到 ${JSON.stringify(raw.version)}）`);
  const src = raw.sourceFunction;
  const content = raw.contentFunction;
  const general = raw.generalFunction;
  if (!src || typeof src !== "object") throw new Error("plan.sourceFunction 缺失");
  if (!content || typeof content !== "object") throw new Error("plan.contentFunction 缺失");
  if (!general || typeof general !== "object") throw new Error("plan.generalFunction 缺失");

  const sourceId = scenarioString(src, "id", "sourceFunction.id");
  const sourceSlug = scenarioString(src, "slug", "sourceFunction.slug");
  const sourceName = scenarioString(src, "name", "sourceFunction.name");
  const sourceAlias = scenarioString(src, "alias", "sourceFunction.alias");
  const contentId = scenarioString(content, "id", "contentFunction.id");
  const contentSlug = scenarioString(content, "slug", "contentFunction.slug");
  const contentName = scenarioString(content, "name", "contentFunction.name");
  const generalId = scenarioString(general, "id", "generalFunction.id");
  const generalSlug = scenarioString(general, "slug", "generalFunction.slug");
  const generalName = scenarioString(general, "name", "generalFunction.name");
  const generalSummary = scenarioString(general, "summary", "generalFunction.summary");
  const generalLevel = scenarioString(general, "level", "generalFunction.level");
  const generalRevisionId = scenarioString(general, "revisionId", "generalFunction.revisionId");
  const proposedBy = scenarioString(general, "proposedBy", "generalFunction.proposedBy");
  const generalBody = scenarioString(general, "body", "generalFunction.body");
  const stepsJson = scenarioString(general, "stepsJson", "generalFunction.stepsJson");
  if (sourceId === generalId || sourceId === contentId || generalId === contentId) {
    throw new Error("plan 中 sourceFunction / contentFunction / generalFunction 的 id 必须互不相同");
  }
  if (!Array.isArray(general.aliases) || general.aliases.length === 0) {
    throw new Error("plan.generalFunction.aliases 必须是非空字符串数组");
  }
  const aliases = general.aliases.map((x, i) => scenarioString({ x }, "x", `generalFunction.aliases[${i}]`));
  if (new Set(aliases).size !== aliases.length) throw new Error("plan.generalFunction.aliases 存在重复项");
  if (!Array.isArray(raw.evidenceScopes) || raw.evidenceScopes.length === 0) {
    throw new Error("plan.evidenceScopes 必须是非空字符串数组");
  }
  const evidenceScopes = raw.evidenceScopes.map((x, i) => scenarioString({ x }, "x", `evidenceScopes[${i}]`));
  if (!Array.isArray(raw.cases) || raw.cases.length === 0) throw new Error("plan.cases 必须是非空数组");
  const seen = new Set();
  const cases = raw.cases.map((c, i) => {
    const at = `cases[${i}]`;
    if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error(`plan.${at} 必须是对象`);
    for (const key of ["caseId", "title", "kind", "sourceKind", "sourceRef"]) {
      scenarioString(c, key, `${at}.${key}`);
    }
    if (c.target !== "general" && c.target !== "content") {
      throw new Error(`plan.${at}.target 必须是 "general" 或 "content"`);
    }
    if (c.scope !== null && c.scope !== undefined && typeof c.scope !== "string") {
      throw new Error(`plan.${at}.scope 必须是字符串或 null`);
    }
    if (seen.has(c.caseId)) throw new Error(`plan.${at}.caseId 重复: ${c.caseId}`);
    seen.add(c.caseId);
    return Object.freeze({
      caseId: c.caseId,
      title: c.title,
      kind: c.kind,
      sourceKind: c.sourceKind,
      sourceRef: c.sourceRef,
      scope: c.scope ?? null,
      target: c.target,
      from: sourceId,
      to: c.target === "content" ? contentId : generalId,
      admissionStatus: typeof c.admissionStatus === "string" && c.admissionStatus ? c.admissionStatus : "published",
      admissionTitle: typeof c.admissionTitle === "string" && c.admissionTitle ? c.admissionTitle : null,
    });
  });

  SOURCE_FUNCTION_ID = sourceId;
  SOURCE_SLUG = sourceSlug;
  SOURCE_NAME = sourceName;
  SOURCE_ALIAS = sourceAlias;
  CONTENT_FUNCTION_ID = contentId;
  CONTENT_SLUG = contentSlug;
  CONTENT_NAME = contentName;
  GENERAL_FUNCTION_ID = generalId;
  GENERAL_SLUG = generalSlug;
  GENERAL_NAME = generalName;
  GENERAL_SUMMARY = generalSummary;
  GENERAL_LEVEL = generalLevel;
  GENERAL_REVISION_ID = generalRevisionId;
  PROPOSED_BY = proposedBy;
  GENERAL_BODY = generalBody;
  STEPS_JSON = stepsJson;
  NEW_ALIASES = Object.freeze(aliases);
  EVIDENCE_SCOPES = Object.freeze(evidenceScopes);
  GENERAL_BODY_HASH = sha256Hex(normalizeText(GENERAL_BODY));
  STEPS_HASH = sha256Hex(STEPS_JSON);
  CASES = Object.freeze(cases);
  SAFE_CASE_IDS = CASES.map((c) => c.caseId).slice().sort();
  CASE_BY_ID = new Map(CASES.map((c) => [c.caseId, c]));
}

applyScenario(SELFTEST_SCENARIO);

const USAGE = `
${TOOL} — 按证据把清单内案例回绑职能（默认 DRY-RUN，只读；清单需 --plan 外部输入）

用法：
  node scripts/${TOOL}.mjs --help
  node scripts/${TOOL}.mjs --plan <path> [--dry-run] [--data-dir <dir>] [--backup-dir <dir>]
  node scripts/${TOOL}.mjs --apply --plan <path> [--data-dir <dir>] [--backup-dir <dir>]
  node scripts/${TOOL}.mjs --rollback --receipt <path> --plan <path> [--data-dir <dir>] [--backup-dir <dir>]
  node scripts/${TOOL}.mjs --selftest

选项：
  --plan <path>        必填（--selftest / --help 除外）：外部私有 JSON 计划，描述职能映射与
                       案例清单（caseId / title / kind / sourceKind / sourceRef / scope / target）。
                       仓库只带合成自测夹具，不内置任何真实生产标识；生产清单请放仓库外或不入库。
  --dry-run            只读打印清单/计数/证据校验；不写任何文件（未给 --apply / --rollback 时的默认行为）。
  --apply              写操作：先 backup() 备份 control.sqlite，再在单个 BEGIN IMMEDIATE 事务内：
                         1) 新建 draft 职能 + draft revision + aliases；
                         2) 按清单把案例从 sourceFunction 迁到 generalFunction / contentFunction；
                         并写 receipt-case-attribution.json；幂等（已迁移 -> alreadyApplied，不写）。
  --rollback           读 --receipt（并需同一 --plan），先备份当前 control.sqlite，再在单个事务内还原
                       清单内案例并删除本次创建的 alias / revision / function（校验无其它引用）；
                       已回滚 -> alreadyRolledBack。
  --receipt <path>     --rollback 必填：apply 写出的 receipt-case-attribution.json 路径。
  --data-dir <dir>     数据目录，默认 ${DEFAULT_DATA_DIR}
  --backup-dir <dir>   本次备份/receipt 写入的目录；默认
                       ${DEFAULT_BACKUP_ROOT}\\<UTC 时间戳>\\
                       （显式给出时按给定目录原样使用，不再追加时间戳）。
  --selftest           在系统临时目录用真实迁移 schema 建合成夹具，验证 dry-run 不写 / apply / 幂等 /
                       部分异常拒绝 / rollback 完全还原 / 回滚幂等 / 无 memory.sqlite 回退；不触碰生产目录。
  -h, --help           显示本帮助。

退出码：0 成功 / 幂等 / DRY-RUN 有效；1 校验或执行失败；2 用法错误。
约束：只写 control.sqlite（经 node:sqlite backup() 备份）；不改 memory.sqlite 任何数据；不发布职能。
建议执行期间暂停 autopilot / 宿主对 control.sqlite 的写入（脚本不会自动执行 apply，也不会主动停/启 autopilot）。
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
function sameList(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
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
function getCounts(db) {
  const total = Number(db.prepare("SELECT COUNT(*) AS n FROM sf_function_cases").get().n);
  const byFunction = {};
  for (const r of db.prepare("SELECT function_id, COUNT(*) AS n FROM sf_function_cases GROUP BY function_id ORDER BY function_id").all()) {
    byFunction[r.function_id] = Number(r.n);
  }
  return { casesTotal: total, casesByFunction: byFunction };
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
    if (!q || q.quick_check !== "ok") {
      throw new Error(`备份 quick_check 失败：${JSON.stringify(q)}`);
    }
  } finally {
    bk.close();
  }
}

// ── 证据校验（memory.sqlite.mem_admissions.scope_id + source_kind='human_tag'）──
function evaluateEvidence(dataDir, allCases) {
  const memoryPath = join(dataDir, "memory.sqlite");
  const caseById = new Map(allCases.map((c) => [c.case_id, c]));
  const expectedHumanTagIds = CASES.filter((c) => c.sourceKind === "human_tag")
    .map((c) => c.caseId)
    .sort();
  const base = {
    memoryPath,
    memoryAvailable: false,
    mode: "explicit-case-id-fallback",
    ruleDerivedIds: null,
    ruleSetMatched: null,
    checks: [],
    errors: [],
    warnings: [],
  };

  if (!existsSync(memoryPath)) {
    base.warnings.push(
      `未找到 ${memoryPath}：回退为显式 case_id 清单 + 标题/source_kind 断言（未做 scope_id 动态校验）；receipt 会记录 fallback。`,
    );
    const humanTagIds = allCases
      .filter((c) => c.source_kind === "human_tag")
      .map((c) => c.case_id)
      .sort();
    base.ruleDerivedIds = humanTagIds;
    if (!sameList(humanTagIds, expectedHumanTagIds)) {
      base.errors.push(
        `source_kind='human_tag' 的案例集合与常量不一致（实际 ${JSON.stringify(humanTagIds)}，期望 ${JSON.stringify(expectedHumanTagIds)}）`,
      );
    }
    for (const c of CASES) {
      const row = caseById.get(c.caseId);
      if (c.sourceKind === "human_tag") {
        const ok = !!row && row.source_kind === "human_tag";
        base.checks.push({ case_id: c.caseId, evidence: "human_tag", ok });
        if (!ok) base.errors.push(`案例 ${c.caseId} 的 source_kind 不是 human_tag`);
      } else if (!row || !String(row.source_ref || "").trim()) {
        base.checks.push({ case_id: c.caseId, evidence: "admission(not-verified-fallback)", ok: null });
        base.errors.push(`案例 ${c.caseId} 缺少 source_ref，无法在无 memory.sqlite 时确认来源`);
      } else {
        base.checks.push({
          case_id: c.caseId,
          evidence: "admission(not-verified-fallback)",
          ok: null,
          source_ref: row.source_ref,
          expected_scope: c.scope,
        });
      }
    }
    return base;
  }

  base.memoryAvailable = true;
  base.mode = "memory.sqlite:mem_admissions";
  const mem = openReadOnly(memoryPath);
  let admissions;
  try {
    if (!tableExists(mem, "mem_admissions")) {
      throw new Error(`memory.sqlite 缺少 mem_admissions 表：${memoryPath}`);
    }
    admissions = plainRows(
      mem.prepare("SELECT proposal_id, scope_id, title, status FROM mem_admissions").all(),
    );
  } finally {
    mem.close();
  }
  const admByPid = new Map(admissions.map((a) => [a.proposal_id, a]));

  // 规则推导：案例的来源 admission 属于 plan.evidenceScopes，或 source_kind='human_tag'。
  const ruleIds = [];
  for (const row of allCases) {
    const adm = admByPid.get(row.source_ref);
    const scopeHit = !!adm && EVIDENCE_SCOPES.includes(adm.scope_id);
    if (scopeHit || row.source_kind === "human_tag") ruleIds.push(row.case_id);
  }
  ruleIds.sort();
  base.ruleDerivedIds = ruleIds;
  base.ruleSetMatched = sameList(ruleIds, SAFE_CASE_IDS);
  if (!base.ruleSetMatched) {
    const onlyRule = ruleIds.filter((id) => !SAFE_CASE_IDS.includes(id));
    const onlyConst = SAFE_CASE_IDS.filter((id) => !ruleIds.includes(id));
    base.errors.push(
      `证据规则推导的案例集合（${ruleIds.length} 条）与脚本常量 SAFE（${SAFE_CASE_IDS.length} 条）不一致；仅规则有=${JSON.stringify(onlyRule)}，仅常量有=${JSON.stringify(onlyConst)}。拒绝执行，请人工复核。`,
    );
  }
  for (const c of CASES) {
    const row = caseById.get(c.caseId);
    if (!row) {
      base.errors.push(`案例 ${c.caseId} 不存在于 sf_function_cases`);
      continue;
    }
    if (c.sourceKind === "human_tag") {
      const ok = row.source_kind === "human_tag";
      base.checks.push({ case_id: c.caseId, evidence: "human_tag", ok });
      if (!ok) base.errors.push(`案例 ${c.caseId} 的 source_kind='${row.source_kind}'，期望 human_tag`);
      continue;
    }
    if (row.source_ref !== c.sourceRef) {
      base.errors.push(`案例 ${c.caseId} 的 source_ref='${row.source_ref}'，与常量断言 '${c.sourceRef}' 不一致`);
    }
    const adm = admByPid.get(row.source_ref);
    const actualScope = adm ? adm.scope_id : null;
    const ok = !!adm && actualScope === c.scope;
    base.checks.push({
      case_id: c.caseId,
      evidence: "mem_admissions.scope_id",
      source_ref: row.source_ref,
      expected_scope: c.scope,
      actual_scope: actualScope,
      ok,
    });
    if (!adm) {
      base.errors.push(`案例 ${c.caseId} 的 source_ref='${row.source_ref}' 在 mem_admissions 中不存在`);
    } else if (actualScope !== c.scope) {
      base.errors.push(`案例 ${c.caseId} 的 admission scope_id='${actualScope}'，期望 '${c.scope}'`);
    }
  }
  return base;
}

// ── 状态评估（dry-run / apply 预检 / apply 事务内复验共用）────────────────────
function evaluateState(db, paths) {
  const errors = [];
  const warnings = [];
  if (!tableExists(db, "sf_function_cases") || !tableExists(db, "sf_functions")) {
    return {
      state: "invalid",
      errors: ["control.sqlite 缺少 sf_function_cases / sf_functions 表，不是有效的 SuperFish control 库"],
      warnings,
      schemaVersion: null,
      paths,
      counts: null,
      cases: [],
      evidence: null,
      errorsOnly: true,
    };
  }
  let schemaVersion = null;
  try {
    schemaVersion = tableExists(db, "sf_migrations")
      ? Number(db.prepare("SELECT MAX(version) AS v FROM sf_migrations").get().v)
      : null;
  } catch {
    schemaVersion = null;
  }
  const allCases = plainRows(db.prepare("SELECT * FROM sf_function_cases ORDER BY created_at, case_id").all());
  const caseById = new Map(allCases.map((c) => [c.case_id, c]));
  const targets = {
    source: plain(db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(SOURCE_FUNCTION_ID)),
    content: plain(db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(CONTENT_FUNCTION_ID)),
    generalById: plain(db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(GENERAL_FUNCTION_ID)),
    generalBySlug: plain(db.prepare("SELECT * FROM sf_functions WHERE slug = ?").get(GENERAL_SLUG)),
  };
  const generalRevision = plain(
    db.prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?").get(GENERAL_REVISION_ID),
  );
  const aliasRows = plainRows(
    db.prepare(
      `SELECT * FROM sf_function_scope_aliases WHERE alias IN (${NEW_ALIASES.map(() => "?").join(", ")}) ORDER BY alias`,
    ).all(...NEW_ALIASES),
  );

  const casePlans = [];
  let atOriginal = 0;
  let atTarget = 0;
  let bad = 0;
  for (const c of CASES) {
    const row = caseById.get(c.caseId);
    let current = null;
    let kindOfState = "missing";
    if (row) {
      current = row.function_id;
      if (row.function_id === c.from) {
        kindOfState = "original";
        atOriginal += 1;
      } else if (row.function_id === c.to) {
        kindOfState = "target";
        atTarget += 1;
      } else {
        kindOfState = "other";
        bad += 1;
      }
    } else {
      bad += 1;
    }
    casePlans.push({
      case_id: c.caseId,
      title: c.title,
      from: c.from,
      to: c.to,
      kind: c.kind,
      source_kind: row ? row.source_kind : null,
      source_ref: row ? row.source_ref : null,
      currentFunctionId: current,
      exists: !!row,
      state: kindOfState,
      updatedAt: row ? row.updated_at : null,
      row,
    });
  }

  let state;
  if (bad > 0) state = "invalid";
  else if (atTarget === CASES.length) state = "applied";
  else if (atOriginal === CASES.length) state = "pending";
  else state = "partial";

  const out = {
    state,
    errors,
    warnings,
    schemaVersion,
    paths,
    counts: getCounts(db),
    cases: casePlans,
    evidence: null,
    targets: {
      sourceExists: !!targets.source && targets.source.slug === SOURCE_SLUG,
      contentExists: !!targets.content && targets.content.slug === CONTENT_SLUG,
      generalExists: !!targets.generalById || !!targets.generalBySlug,
      generalRevisionExists: !!generalRevision,
      aliasRows,
    },
    snapshot: {
      functions: plainRows(db.prepare("SELECT * FROM sf_functions ORDER BY function_id").all()),
      revisions: plainRows(db.prepare("SELECT * FROM sf_function_revisions ORDER BY revision_id").all()),
      aliases: plainRows(
        db.prepare("SELECT * FROM sf_function_scope_aliases ORDER BY alias, function_id").all(),
      ),
    },
  };

  if (state === "invalid") {
    for (const p of casePlans) {
      if (!p.exists) errors.push(`案例 ${p.case_id} 不存在于 sf_function_cases（期望 ${p.from}）`);
      else if (p.state === "other") {
        errors.push(`案例 ${p.case_id} 当前 function_id='${p.currentFunctionId}'，既不是 ${p.from} 也不是目标 ${p.to}（异常，拒绝执行）`);
      }
    }
    return out;
  }
  if (state === "partial") {
    const migrated = casePlans.filter((p) => p.state === "target").map((p) => p.case_id);
    const remaining = casePlans.filter((p) => p.state === "original").map((p) => p.case_id);
    errors.push(
      `部分案例已迁移（${migrated.length}/${CASES.length}）：已在目标=${JSON.stringify(migrated)}，仍在原职能=${JSON.stringify(remaining)}；疑似上次执行不完整，拒绝继续写入，请人工核对或 --rollback。`,
    );
    return out;
  }
  if (state === "applied") {
    // 幂等：7 条均已在目标职能 -> alreadyApplied（不再要求其它对象状态；仅做信息性提示）。
    if (!out.targets.generalExists) warnings.push(`${CASES.length} 条已在目标职能，但未找到 ${GENERAL_FUNCTION_ID}（仅信息提示，不写入）`);
    if (!out.targets.generalRevisionExists) warnings.push(`未找到 ${GENERAL_REVISION_ID}（仅信息提示，不写入）`);
    return out;
  }

  // ── state === 'pending'：严格预检（全部通过才会写）─────────────────────────
  for (const p of casePlans) {
    if (p.row.title !== p.title) {
      errors.push(`案例 ${p.case_id} 标题与常量断言不一致：实际「${p.row.title}」，期望「${p.title}」`);
    }
  }
  if (!out.targets.sourceExists) errors.push(`原职能 ${SOURCE_FUNCTION_ID} (slug=${SOURCE_SLUG}) 不存在或 slug 不符，拒绝执行`);
  if (!out.targets.contentExists) {
    errors.push(`目标职能 ${CONTENT_FUNCTION_ID} (slug=${CONTENT_SLUG}) 不存在或 slug 不符，拒绝执行`);
  }
  if (out.targets.generalExists) {
    errors.push(`职能 ${GENERAL_FUNCTION_ID} / slug ${GENERAL_SLUG} 已存在（待迁移状态下不应存在），拒绝覆盖；请人工核对是否已执行过或其它操作已创建。`);
  }
  if (out.targets.generalRevisionExists) {
    errors.push(`revision ${GENERAL_REVISION_ID} 已存在（待迁移状态下不应存在），拒绝覆盖。`);
  }
  if (out.targets.aliasRows.length > 0) {
    errors.push(
      `别名 ${NEW_ALIASES.join(" / ")} 已存在（${JSON.stringify(out.targets.aliasRows.map((a) => ({ alias: a.alias, function_id: a.function_id })))}），存在冲突，拒绝继续。`,
    );
  }

  const evidence = evaluateEvidence(paths.dataDir, allCases);
  out.evidence = evidence;
  errors.push(...evidence.errors);
  warnings.push(...evidence.warnings);
  return out;
}

// ── 输出 ─────────────────────────────────────────────────────────────────────
function printPlan(plan, { mode }) {
  const p = plan.paths;
  console.log(`=== ${TOOL} · ${mode} ===`);
  if (!plan.counts) {
    for (const e of plan.errors) console.error(`[错误] ${e}`);
    return;
  }
  const byFn = Object.entries(plan.counts.casesByFunction)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  console.log(`control.sqlite : ${p.controlPath}（schema v${plan.schemaVersion ?? "?"}）`);
  console.log(`dataDir        : ${p.dataDir}`);
  console.log(`当前案例总数   : ${plan.counts.casesTotal} | 按职能: ${byFn}`);
  if (mode === "DRY-RUN" || plan.evidence) {
    const ev = plan.evidence;
    if (ev) {
      console.log(
        ev.memoryAvailable
          ? `证据模式       : memory.sqlite → mem_admissions.scope_id（规则推导 ${ev.ruleDerivedIds.length} 条，与脚本清单 ${CASES.length} 条比对：${ev.ruleSetMatched ? "一致" : "不一致"}）`
          : `证据模式       : 显式 case_id 清单回退（未找到 memory.sqlite；仅做标题/source_kind 断言，scope_id 未动态校验）`,
      );
    } else if (plan.state === "applied") {
      console.log("证据模式       : （已迁移状态不重复校验来源）");
    }
  }
  console.log(`状态           : ${plan.state}`);
  console.log("案例处置清单：");
  for (const c of plan.cases) {
    const mark = c.state === "target" ? "[已是目标]" : c.state === "original" ? "[待迁移]" : `[异常:${c.state}]`;
    console.log(`  ${mark} ${c.case_id} | ${c.title}`);
    console.log(`           ${c.currentFunctionId ?? "(缺失)"} → ${c.to}  (kind=${c.kind}, source_kind=${c.source_kind})`);
  }
  if (plan.state === "pending") {
    console.log(`拟新建 draft 职能: ${GENERAL_FUNCTION_ID} (slug=${GENERAL_SLUG}, name=${GENERAL_NAME}, level=${GENERAL_LEVEL}, status=draft, revision=1, current_revision_id=${GENERAL_REVISION_ID})`);
    console.log(`拟新建 revision  : body_hash=${GENERAL_BODY_HASH} steps_hash=${STEPS_HASH} (sha256("[]")) proposed_by=${PROPOSED_BY}`);
    console.log(`拟新建别名       : ${NEW_ALIASES.map((a) => `${a} → ${GENERAL_FUNCTION_ID}`).join("；")}（origin=manual）`);
    const expectedGeneral = CASES.filter((c) => c.to === GENERAL_FUNCTION_ID).length;
    const expectedContent = CASES.filter((c) => c.to === CONTENT_FUNCTION_ID).length;
    console.log(
      `预期迁移后       : ${Object.entries(plan.counts.casesByFunction)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")} → ${GENERAL_FUNCTION_ID}=${expectedGeneral}, ${CONTENT_FUNCTION_ID}=${expectedContent}, ${SOURCE_FUNCTION_ID}=${(plan.counts.casesByFunction[SOURCE_FUNCTION_ID] ?? 0) - CASES.length}`,
    );
    console.log(`其余案例保持不变 : ${plan.counts.casesTotal - CASES.length} 条（含 ${SOURCE_FUNCTION_ID} 上其余案例）`);
  } else if (plan.state === "applied") {
    console.log(`alreadyApplied：${CASES.length} 条案例均已处于目标职能，无需写入（幂等）。`);
  }
  for (const w of plan.warnings) console.log(`[提示] ${w}`);
  for (const e of plan.errors) console.error(`[错误] ${e}`);
  if (mode === "DRY-RUN") {
    if (plan.state === "pending" && plan.errors.length === 0) {
      console.log("DRY-RUN 计划有效：未执行任何写入（未建目录、未备份、未改库）。加 --apply 才会备份并执行。");
    } else {
      console.log("DRY-RUN 未执行任何写入。");
    }
  }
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
    plan = evaluateState(db, { dataDir, controlPath });
  } finally {
    db.close();
  }
  printPlan(plan, { mode: "DRY-RUN（只读；默认行为）" });
  if (plan.state === "applied") return 0;
  return plan.errors.length > 0 ? 1 : 0;
}

// ── 命令行：apply ─────────────────────────────────────────────────────────────
async function cmdApply({ dataDir, backupDirOpt }) {
  const controlPath = join(dataDir, "control.sqlite");
  if (!existsSync(controlPath)) {
    console.error(`[错误] 找不到 ${controlPath}`);
    return 1;
  }

  // 1) 只读预检：状态无效/已迁移/部分异常都在建备份目录前处理掉。
  let pre;
  {
    const db = openReadOnly(controlPath);
    try {
      pre = evaluateState(db, { dataDir, controlPath });
    } finally {
      db.close();
    }
  }
  if (pre.state === "applied") {
    printPlan(pre, { mode: "APPLY（只读预检）" });
    console.log("alreadyApplied：未写任何内容，未创建备份目录。");
    return 0;
  }
  if (pre.state !== "pending" || pre.errors.length > 0) {
    printPlan(pre, { mode: "APPLY 预检失败（未写任何内容）" });
    return 1;
  }

  // 2) 备份（backup() 在线一致备份；先备份再开写事务）
  const backupDir = backupDirOpt ?? join(DEFAULT_BACKUP_ROOT, stampForDir(new Date()));
  const backupPath = join(backupDir, "control.sqlite");
  await backupToFile(controlPath, backupPath);
  console.log(`[backup] 已建立写前一致备份: ${backupPath}`);

  // 3) 写事务：BEGIN IMMEDIATE -> 复验 -> 写 -> 事务内校验 -> COMMIT
  const db = openReadWrite(controlPath);
  let txResult = null;
  const timestamp = nowIso();
  try {
    db.exec("BEGIN IMMEDIATE");
    const plan = evaluateState(db, { dataDir, controlPath });
    if (plan.state === "applied") {
      db.exec("COMMIT");
      console.log(`alreadyApplied：备份后、写前复验发现 ${CASES.length} 条已在目标职能，未写入。备份保留于: ` + backupPath);
      return 0;
    }
    if (plan.state !== "pending" || plan.errors.length > 0) {
      throw new Error(
        "事务内复验失败（备份后状态发生变化），未写入：\n" +
          plan.errors.map((e) => "  - " + e).join("\n"),
      );
    }
    if (JSON.stringify(plan.counts) !== JSON.stringify(pre.counts)) {
      // 备份后若仅新增/变化非目标案例，plan 仍 pending；以事务内实际快照为准继续，但记录提示。
      console.log("[提示] 备份后案例计数发生变化（可能有并发写入）；事务内复验已通过，将按当前状态执行。");
    }

    const now = timestamp;
    const beforeFunctions = plan.snapshot.functions;
    const beforeRevisions = plan.snapshot.revisions;
    const beforeAliases = plan.snapshot.aliases;
    const beforeCases = plainRows(db.prepare("SELECT * FROM sf_function_cases ORDER BY case_id").all());

    // 3.1 新建 draft 职能
    const insFn = db.prepare(
      `INSERT INTO sf_functions
         (function_id, slug, name, summary, level, status, revision, current_revision_id,
          covers_json, does_not_cover_json, failure_streak, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'draft', 1, ?, '[]', '[]', 0, ?, ?)`,
    );
    const rFn = insFn.run(
      GENERAL_FUNCTION_ID,
      GENERAL_SLUG,
      GENERAL_NAME,
      GENERAL_SUMMARY,
      GENERAL_LEVEL,
      GENERAL_REVISION_ID,
      now,
      now,
    );
    if (Number(rFn.changes) !== 1) throw new Error("插入 sf_functions 未生效（changes != 1）");

    // 3.2 新建 draft revision（step 为空，steps_hash=sha256("[]")）
    const insRev = db.prepare(
      `INSERT INTO sf_function_revisions
         (revision_id, function_id, revision, body, body_hash, steps_hash, status,
          gates_json, root_cause, why_change, prediction_json, observed_json, context_json, utility_json,
          proposed_by, proposed_at, decided_by, decided_at, published_at)
       VALUES (?, ?, 1, ?, ?, ?, 'draft', '{}', '', '', '{}', '{}', '{}', '{}', ?, ?, NULL, NULL, NULL)`,
    );
    const rRev = insRev.run(
      GENERAL_REVISION_ID,
      GENERAL_FUNCTION_ID,
      GENERAL_BODY,
      GENERAL_BODY_HASH,
      STEPS_HASH,
      PROPOSED_BY,
      now,
    );
    if (Number(rRev.changes) !== 1) throw new Error("插入 sf_function_revisions 未生效（changes != 1）");

    // 3.3 新建别名（仅 manual / 新职能；预检已保证无同名冲突）
    const createdAliases = [];
    const insAlias = db.prepare(
      `INSERT OR IGNORE INTO sf_function_scope_aliases (alias, function_id, origin, created_at)
       VALUES (?, ?, 'manual', ?)`,
    );
    for (const alias of NEW_ALIASES) {
      const rA = insAlias.run(alias, GENERAL_FUNCTION_ID, now);
      if (Number(rA.changes) !== 1) throw new Error(`插入别名 ${alias} 未生效（changes != 1）`);
      createdAliases.push({ alias, function_id: GENERAL_FUNCTION_ID, origin: "manual", created_at: now });
    }

    // 3.4 迁移清单内案例（仅 function_id 与 updated_at 变化）
    const migratedCases = [];
    const updCase = db.prepare(
      `UPDATE sf_function_cases SET function_id = ?, updated_at = ? WHERE case_id = ? AND function_id = ?`,
    );
    for (const c of CASES) {
      const rU = updCase.run(c.to, now, c.caseId, c.from);
      if (Number(rU.changes) !== 1) {
        throw new Error(`案例 ${c.caseId} 更新未按预期命中 1 行（changes=${rU.changes}），已回滚`);
      }
      migratedCases.push({
        case_id: c.caseId,
        title: c.title,
        from: c.from,
        to: c.to,
        kind: c.kind,
        source_kind: c.sourceKind,
        source_ref: c.sourceRef,
        updated_atBefore: beforeCases.find((r) => r.case_id === c.caseId).updated_at,
        updated_atAfter: now,
      });
    }

    // 3.5 事务内校验：条数/字段/其它行未动
    const afterCasesRows = plainRows(db.prepare("SELECT * FROM sf_function_cases ORDER BY case_id").all());
    if (afterCasesRows.length !== beforeCases.length) throw new Error("事务内校验失败：案例总数发生变化");
    const afterById = new Map(afterCasesRows.map((r) => [r.case_id, r]));
    for (const b of beforeCases) {
      const a = afterById.get(b.case_id);
      if (!a) throw new Error(`事务内校验失败：案例 ${b.case_id} 丢失`);
      const target = CASE_BY_ID.get(b.case_id);
      if (target) {
        if (a.function_id !== target.to || a.updated_at !== now) {
          throw new Error(`事务内校验失败：案例 ${b.case_id} 未按规定更新`);
        }
        for (const key of Object.keys(b)) {
          if (key === "function_id" || key === "updated_at") continue;
          if (b[key] !== a[key]) throw new Error(`事务内校验失败：案例 ${b.case_id} 的 ${key} 被意外修改`);
        }
      } else if (!sameJson(a, b)) {
        throw new Error(`事务内校验失败：非目标案例 ${b.case_id} 被意外改动`);
      }
    }
    const cntSource = afterCasesRows.filter((r) => r.function_id === SOURCE_FUNCTION_ID).length;
    const cntGeneral = afterCasesRows.filter((r) => r.function_id === GENERAL_FUNCTION_ID).length;
    const cntContent = afterCasesRows.filter((r) => r.function_id === CONTENT_FUNCTION_ID).length;
    const expectedGeneralCount = CASES.filter((c) => c.to === GENERAL_FUNCTION_ID).length;
    const expectedContentCount = CASES.filter((c) => c.to === CONTENT_FUNCTION_ID).length;
    if (
      cntGeneral !== expectedGeneralCount ||
      cntContent !== beforeCases.filter((r) => r.function_id === CONTENT_FUNCTION_ID).length + expectedContentCount
    ) {
      throw new Error(`事务内校验失败：迁移后条数异常（general=${cntGeneral}, content=${cntContent}）`);
    }
    const afterAliases = plainRows(
      db.prepare("SELECT * FROM sf_function_scope_aliases ORDER BY alias, function_id").all(),
    );
    for (const a of beforeAliases) {
      if (!afterAliases.some((x) => sameJson(x, a))) throw new Error("事务内校验失败：既有别名被改动");
    }
    const afterFns = plainRows(db.prepare("SELECT * FROM sf_functions ORDER BY function_id").all());
    for (const f of beforeFunctions) {
      if (!afterFns.some((x) => sameJson(x, f))) throw new Error("事务内校验失败：既有职能被改动");
    }
    const afterRevs = plainRows(db.prepare("SELECT * FROM sf_function_revisions ORDER BY revision_id").all());
    for (const r of beforeRevisions) {
      if (!afterRevs.some((x) => sameJson(x, r))) throw new Error("事务内校验失败：既有 revision 被改动");
    }
    const newRev = afterRevs.find((r) => r.revision_id === GENERAL_REVISION_ID);
    if (!newRev || newRev.body_hash !== GENERAL_BODY_HASH || newRev.steps_hash !== STEPS_HASH) {
      throw new Error("事务内校验失败：新 revision 哈希不符");
    }
    if (Number(db.prepare("SELECT COUNT(*) AS n FROM sf_function_steps WHERE revision_id = ?").get(GENERAL_REVISION_ID).n) !== 0) {
      throw new Error("事务内校验失败：新 revision 不应有步骤行");
    }

    db.exec("COMMIT");
    txResult = { plan, migratedCases, createdAliases, cntSource, cntGeneral, cntContent, beforeCases };
  } catch (err) {
    rollbackQuietly(db);
    throw err;
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }

  // 4) 提交后只读复核 + receipt
  let afterPlan;
  {
    const ro = openReadOnly(controlPath);
    try {
      afterPlan = evaluateState(ro, { dataDir, controlPath });
    } finally {
      ro.close();
    }
  }
  const afterCases = afterPlan.cases;
  const receipt = {
    tool: TOOL,
    version: VERSION,
    timestamp,
    dataDir,
    dbPath: controlPath,
    backupPath,
    receiptPath: join(backupDir, "receipt-case-attribution.json"),
    evidence: pre.evidence
      ? {
          mode: pre.evidence.mode,
          memoryPath: pre.evidence.memoryPath,
          memoryAvailable: pre.evidence.memoryAvailable,
          ruleDerivedIds: pre.evidence.ruleDerivedIds,
          ruleSetMatched: pre.evidence.ruleSetMatched,
          checks: pre.evidence.checks,
        }
      : null,
    hashing: {
      bodyHash: GENERAL_BODY_HASH,
      stepsHash: STEPS_HASH,
      bodyHashAlgo: "sha256(NFKC-trim(body)) — engine v1 caliber",
      stepsHashAlgo: 'sha256("[]")',
    },
    before: {
      casesTotal: pre.counts.casesTotal,
      casesByFunction: pre.counts.casesByFunction,
    },
    after: {
      casesTotal: afterPlan.counts.casesTotal,
      casesByFunction: afterPlan.counts.casesByFunction,
      state: afterPlan.state,
      aliases: afterPlan.targets.aliasRows,
    },
    cases: txResult.migratedCases,
    migratedCount: txResult.migratedCases.length,
    preservedCount: pre.counts.casesTotal - CASES.length,
    created: {
      function: {
        function_id: GENERAL_FUNCTION_ID,
        slug: GENERAL_SLUG,
        name: GENERAL_NAME,
        summary: GENERAL_SUMMARY,
        level: GENERAL_LEVEL,
        status: "draft",
        revision: 1,
        current_revision_id: GENERAL_REVISION_ID,
        covers_json: "[]",
        does_not_cover_json: "[]",
        failure_streak: 0,
        created_at: timestamp,
        updated_at: timestamp,
      },
      revision: {
        revision_id: GENERAL_REVISION_ID,
        function_id: GENERAL_FUNCTION_ID,
        revision: 1,
        body: GENERAL_BODY,
        body_hash: GENERAL_BODY_HASH,
        steps_hash: STEPS_HASH,
        status: "draft",
        gates_json: "{}",
        root_cause: "",
        why_change: "",
        prediction_json: "{}",
        observed_json: "{}",
        context_json: "{}",
        utility_json: "{}",
        proposed_by: PROPOSED_BY,
        proposed_at: timestamp,
        decided_by: null,
        decided_at: null,
        published_at: null,
      },
      aliases: txResult.createdAliases,
    },
  };
  const receiptPath = receipt.receiptPath;
  writeJsonAtomic(receiptPath, receipt);

  if (afterPlan.state !== "applied") {
    console.error(`[错误] 写入后状态不是 applied（实际 ${afterPlan.state}），请立即检查；备份: ${backupPath}`);
    return 1;
  }
  const byFn = Object.entries(afterPlan.counts.casesByFunction)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  console.log("=== APPLY 成功 ===");
  console.log(`已迁移 ${CASES.length} 条案例；${SOURCE_FUNCTION_ID} 剩余 ${txResult.cntSource} 条；${GENERAL_FUNCTION_ID}=${txResult.cntGeneral}；${CONTENT_FUNCTION_ID}=${txResult.cntContent}`);
  console.log(`写入后案例计数: 总数=${afterPlan.counts.casesTotal} | 按职能: ${byFn}`);
  console.log(`新建 draft 职能: ${GENERAL_FUNCTION_ID}（${GENERAL_NAME}）; revision=${GENERAL_REVISION_ID}; 别名=${NEW_ALIASES.join(", ")}`);
  console.log(`backupPath : ${backupPath}`);
  console.log(`receiptPath: ${receiptPath}`);
  return 0;
}

// ── 命令行：rollback ──────────────────────────────────────────────────────────
class RollbackClosedError extends Error {}

function validateReceipt(receipt) {
  const errors = [];
  if (!receipt || typeof receipt !== "object") return ["receipt 不是 JSON 对象"];
  if (receipt.tool !== TOOL) errors.push(`receipt.tool='${receipt.tool}' 不是 ${TOOL}`);
  if (!Array.isArray(receipt.cases) || receipt.cases.length !== CASES.length) {
    errors.push(`receipt.cases 必须是 ${CASES.length} 条`);
    return errors;
  }
  const seen = new Set();
  for (const rc of receipt.cases) {
    if (!rc || typeof rc.case_id !== "string" || !CASE_BY_ID.has(rc.case_id)) {
      errors.push(`receipt 含未知 case_id: ${rc && rc.case_id}`);
      continue;
    }
    seen.add(rc.case_id);
    const def = CASE_BY_ID.get(rc.case_id);
    if (rc.from !== def.from || rc.to !== def.to) {
      errors.push(`receipt 中 ${rc.case_id} 的 from/to 与脚本常量不一致`);
    }
    if (rc.title !== undefined && rc.title !== def.title) {
      errors.push(`receipt 中 ${rc.case_id} 的 title 与脚本常量不一致`);
    }
  }
  if (seen.size !== CASES.length) errors.push(`receipt.cases 与脚本 ${CASES.length} 条清单不相等`);
  const created = receipt.created;
  if (!created || !created.function || created.function.function_id !== GENERAL_FUNCTION_ID) {
    errors.push(`receipt.created.function.function_id 必须是 ${GENERAL_FUNCTION_ID}`);
  }
  if (!created || !created.revision || created.revision.revision_id !== GENERAL_REVISION_ID) {
    errors.push(`receipt.created.revision.revision_id 必须是 ${GENERAL_REVISION_ID}`);
  }
  if (!created || !Array.isArray(created.aliases)) {
    errors.push("receipt.created.aliases 缺失");
  } else {
    for (const a of created.aliases) {
      if (!a || !NEW_ALIASES.includes(a.alias) || a.function_id !== GENERAL_FUNCTION_ID) {
        errors.push(`receipt.created.aliases 含非法项: ${JSON.stringify(a)}`);
      }
    }
  }
  return errors;
}

function listFunctionReferences(db, functionId) {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all()
    .map((r) => r.name);
  const refs = [];
  for (const t of tables) {
    if (t === "sf_functions") continue;
    let fks;
    try {
      fks = db.prepare(`PRAGMA foreign_key_list(${quoteIdent(t)})`).all();
    } catch {
      continue;
    }
    for (const fk of fks) {
      if (fk.table !== "sf_functions") continue;
      const col = fk.from;
      const n = Number(
        db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdent(t)} WHERE ${quoteIdent(col)} = ?`).get(functionId).n,
      );
      if (n > 0) refs.push({ table: t, column: col, count: n });
    }
  }
  return refs;
}

function evaluateRollback(db, receipt) {
  const errors = [];
  const cases = [];
  let atOriginal = 0;
  let atTarget = 0;
  let bad = 0;
  const byId = new Map();
  for (const rc of receipt.cases) {
    const row = plain(db.prepare("SELECT * FROM sf_function_cases WHERE case_id = ?").get(rc.case_id));
    byId.set(rc.case_id, row);
    let state;
    if (!row) {
      state = "missing";
      bad += 1;
    } else if (row.function_id === rc.from) {
      state = "original";
      atOriginal += 1;
    } else if (row.function_id === rc.to) {
      state = "target";
      atTarget += 1;
    } else {
      state = "other";
      bad += 1;
    }
    if (row && rc.title !== undefined && row.title !== rc.title) {
      errors.push(`案例 ${rc.case_id} 当前标题与 receipt 不一致`);
      bad += 1;
    }
    cases.push({ ...rc, row, state, updatedAt: row ? row.updated_at : null });
  }
  const generalFn = plain(db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(GENERAL_FUNCTION_ID));
  const generalBySlug = plain(db.prepare("SELECT * FROM sf_functions WHERE slug = ?").get(GENERAL_SLUG));
  const generalRev = plain(db.prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?").get(GENERAL_REVISION_ID));
  const allGeneralAliases = plainRows(
    db.prepare("SELECT * FROM sf_function_scope_aliases WHERE function_id = ? ORDER BY alias").all(GENERAL_FUNCTION_ID),
  );
  const info = { generalFn, generalBySlug, generalRev, allGeneralAliases };

  let state;
  if (bad > 0 || errors.length > 0) state = "invalid";
  else if (atOriginal === CASES.length) {
    if (!generalFn && !generalBySlug && !generalRev && allGeneralAliases.length === 0) state = "alreadyRolledBack";
    else {
      state = "invalid";
      errors.push(
        `${CASES.length} 条案例已回到原职能，但本次新建的对象仍存在（职能/revision/别名），无法判定为已回滚，拒绝自动删除；请人工核对。`,
      );
    }
  } else if (atTarget === CASES.length) {
    state = "pending";
    if (!generalFn) errors.push(`找不到本次创建的职能 ${GENERAL_FUNCTION_ID}，无法回滚（拒绝在缺对象状态下改案例）`);
    if (generalFn && generalFn.function_id !== GENERAL_FUNCTION_ID) errors.push("内部错误：职能不匹配");
    if (!generalRev) errors.push(`找不到本次创建的 revision ${GENERAL_REVISION_ID}，无法回滚`);
    if (allGeneralAliases.length !== (receipt.created.aliases?.length ?? 0)) {
      errors.push(
        `职能 ${GENERAL_FUNCTION_ID} 的别名与 receipt.created.aliases 数量不一致（当前 ${allGeneralAliases.length} 条），拒绝删除`,
      );
    }
    for (const a of receipt.created.aliases || []) {
      if (!allGeneralAliases.some((x) => x.alias === a.alias)) {
        errors.push(`receipt.created.aliases 中的别名 ${a.alias} 当前不存在于 ${GENERAL_FUNCTION_ID}`);
      }
    }
    // 其它引用检查：除了本次待还原的案例、revision 与 receipt 中的别名外，不应有其它引用。
    const extraCases = plainRows(
      db.prepare("SELECT case_id FROM sf_function_cases WHERE function_id = ? ORDER BY case_id").all(GENERAL_FUNCTION_ID),
    ).filter((r) => !receipt.cases.some((rc) => rc.case_id === r.case_id && rc.to === GENERAL_FUNCTION_ID));
    if (extraCases.length > 0) {
      errors.push(`职能 ${GENERAL_FUNCTION_ID} 上存在非本次迁移的案例: ${JSON.stringify(extraCases.map((r) => r.case_id))}，拒绝删除`);
    }
    const extraRevs = plainRows(
      db.prepare("SELECT revision_id FROM sf_function_revisions WHERE function_id = ? AND revision_id <> ?").all(
        GENERAL_FUNCTION_ID,
        GENERAL_REVISION_ID,
      ),
    );
    if (extraRevs.length > 0) {
      errors.push(`职能 ${GENERAL_FUNCTION_ID} 上存在其它 revision: ${JSON.stringify(extraRevs.map((r) => r.revision_id))}，拒绝删除`);
    }
    const steps = Number(db.prepare("SELECT COUNT(*) AS n FROM sf_function_steps WHERE revision_id = ?").get(GENERAL_REVISION_ID).n);
    if (steps > 0) errors.push(`revision ${GENERAL_REVISION_ID} 上存在 ${steps} 条步骤行，拒绝删除`);
    for (const [tbl, col, label] of [
      ["sf_function_ops", "function_id", "sf_function_ops"],
      ["sf_function_relations", "from_id", "sf_function_relations.from_id"],
      ["sf_function_relations", "to_id", "sf_function_relations.to_id"],
      ["sf_bot_functions", "function_id", "sf_bot_functions"],
    ]) {
      if (!tableExists(db, tbl)) continue;
      let n = 0;
      try {
        n = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${tbl} WHERE ${col} = ?`).get(GENERAL_FUNCTION_ID).n);
      } catch {
        continue;
      }
      if (n > 0) errors.push(`${label} 仍引用职能 ${GENERAL_FUNCTION_ID}（${n} 行），拒绝删除`);
    }
    for (const ref of listFunctionReferences(db, GENERAL_FUNCTION_ID)) {
      const known = ["sf_function_cases", "sf_function_revisions", "sf_function_scope_aliases"];
      if (!known.includes(ref.table)) {
        errors.push(`表 ${ref.table}.${ref.column} 仍引用职能 ${GENERAL_FUNCTION_ID}（${ref.count} 行），拒绝删除`);
      }
    }
  } else {
    state = "partial";
    const migrated = cases.filter((c) => c.state === "target").map((c) => c.case_id);
    const restored = cases.filter((c) => c.state === "original").map((c) => c.case_id);
    errors.push(
      `回滚状态不完整：仍在目标=${JSON.stringify(migrated)}，已回原职能=${JSON.stringify(restored)}；拒绝部分写入。`,
    );
  }
  return { state, errors, cases, info, counts: getCounts(db) };
}

function printRollbackPlan(plan, { mode }) {
  console.log(`=== ${TOOL} · ${mode} ===`);
  console.log(`状态: ${plan.state}`);
  for (const c of plan.cases) {
    console.log(`  [${c.state}] ${c.case_id} | ${c.title ?? ""} | ${c.row ? c.row.function_id : "(缺失)"} → ${c.from}`);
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
  const receiptErrors = validateReceipt(receipt);
  if (receiptErrors.length > 0) {
    for (const e of receiptErrors) console.error(`[错误] ${e}`);
    return 1;
  }

  // 1) 只读预检
  let pre;
  {
    const ro = openReadOnly(controlPath);
    try {
      pre = evaluateRollback(ro, receipt);
    } finally {
      ro.close();
    }
  }
  if (pre.state === "alreadyRolledBack") {
    printRollbackPlan(pre, { mode: "ROLLBACK（只读预检）" });
    console.log(`alreadyRolledBack：${CASES.length} 条已回原职能且本次创建对象已不存在，幂等无操作（未写任何内容，未创建备份）。`);
    return 0;
  }
  if (pre.state !== "pending" || pre.errors.length > 0) {
    printRollbackPlan(pre, { mode: "ROLLBACK 预检失败（未写任何内容）" });
    return 1;
  }

  // 2) 备份当前 control.sqlite（回滚前快照）
  const backupDir = backupDirOpt ?? join(DEFAULT_BACKUP_ROOT, stampForDir(new Date()));
  const backupPath = join(backupDir, "control-pre-rollback.sqlite");
  await backupToFile(controlPath, backupPath);
  console.log(`[backup] 已建立回滚前一致备份: ${backupPath}`);

  // 3) 回滚事务
  const db = openReadWrite(controlPath);
  const timestamp = nowIso();
  let summary = null;
  try {
    db.exec("BEGIN IMMEDIATE");
    const plan = evaluateRollback(db, receipt);
    if (plan.state === "alreadyRolledBack") {
      db.exec("COMMIT");
      console.log("alreadyRolledBack：写前复验发现已回滚，未写入。");
      return 0;
    }
    if (plan.state !== "pending" || plan.errors.length > 0) {
      throw new Error("事务内复验失败（备份后状态变化）:\n" + plan.errors.map((e) => "  - " + e).join("\n"));
    }
    const beforeCases = plainRows(db.prepare("SELECT * FROM sf_function_cases ORDER BY case_id").all());
    const beforeFns = plainRows(db.prepare("SELECT * FROM sf_functions ORDER BY function_id").all());
    const beforeRevs = plainRows(db.prepare("SELECT * FROM sf_function_revisions ORDER BY revision_id").all());
    const beforeAliases = plainRows(
      db.prepare("SELECT * FROM sf_function_scope_aliases ORDER BY alias, function_id").all(),
    );

    // 3.1 还原案例（function_id + updated_at 精确回到 receipt 记录的前值）
    const upd = db.prepare(
      "UPDATE sf_function_cases SET function_id = ?, updated_at = ? WHERE case_id = ? AND function_id = ?",
    );
    const restoredCases = [];
    for (const rc of receipt.cases) {
      const prevUpdatedAt = typeof rc.updated_atBefore === "string" && rc.updated_atBefore.length > 0 ? rc.updated_atBefore : timestamp;
      const r = upd.run(rc.from, prevUpdatedAt, rc.case_id, rc.to);
      if (Number(r.changes) !== 1) throw new Error(`案例 ${rc.case_id} 还原未命中 1 行（changes=${r.changes}），已回滚`);
      restoredCases.push({ case_id: rc.case_id, previous_function_id: rc.to, restored_function_id: rc.from, title: rc.title });
    }

    // 3.2 删除本次创建的别名
    const delAlias = db.prepare("DELETE FROM sf_function_scope_aliases WHERE alias = ? AND function_id = ?");
    const deletedAliases = [];
    for (const a of receipt.created.aliases || []) {
      const r = delAlias.run(a.alias, GENERAL_FUNCTION_ID);
      deletedAliases.push({ alias: a.alias, deleted: Number(r.changes) });
    }
    const remainingAliases = Number(
      db.prepare("SELECT COUNT(*) AS n FROM sf_function_scope_aliases WHERE function_id = ?").get(GENERAL_FUNCTION_ID).n,
    );
    if (remainingAliases !== 0) {
      throw new Error(`删除后仍有 ${remainingAliases} 条别名指向 ${GENERAL_FUNCTION_ID}（非本次创建？），已回滚`);
    }

    // 3.3 删除本次创建的 revision（先确认没有步骤行）
    const steps = Number(db.prepare("SELECT COUNT(*) AS n FROM sf_function_steps WHERE revision_id = ?").get(GENERAL_REVISION_ID).n);
    if (steps > 0) throw new Error(`revision ${GENERAL_REVISION_ID} 存在 ${steps} 条步骤行，拒绝删除（已回滚）`);
    const rRev = db.prepare("DELETE FROM sf_function_revisions WHERE revision_id = ? AND function_id = ?").run(
      GENERAL_REVISION_ID,
      GENERAL_FUNCTION_ID,
    );
    if (Number(rRev.changes) !== 1) throw new Error(`删除 revision ${GENERAL_REVISION_ID} 未命中 1 行（changes=${rRev.changes}），已回滚`);

    // 3.4 删除本次创建的职能（删除前验证再无任何引用）
    const refs = listFunctionReferences(db, GENERAL_FUNCTION_ID);
    if (refs.length > 0) {
      throw new Error(`删除前仍有引用职能 ${GENERAL_FUNCTION_ID}: ${JSON.stringify(refs)}，已回滚`);
    }
    const rFn = db.prepare("DELETE FROM sf_functions WHERE function_id = ?").run(GENERAL_FUNCTION_ID);
    if (Number(rFn.changes) !== 1) throw new Error(`删除职能 ${GENERAL_FUNCTION_ID} 未命中 1 行（changes=${rFn.changes}），已回滚`);

    // 3.5 事务内校验
    const afterCases = plainRows(db.prepare("SELECT * FROM sf_function_cases ORDER BY case_id").all());
    if (afterCases.length !== beforeCases.length) throw new Error("回滚校验失败：案例总数变化");
    for (const b of beforeCases) {
      const a = afterCases.find((r) => r.case_id === b.case_id);
      if (!a) throw new Error(`回滚校验失败：案例 ${b.case_id} 丢失`);
      const rc = receipt.cases.find((x) => x.case_id === b.case_id);
      if (rc) {
        const expUpdated = typeof rc.updated_atBefore === "string" && rc.updated_atBefore.length > 0 ? rc.updated_atBefore : timestamp;
        if (a.function_id !== rc.from || a.updated_at !== expUpdated) throw new Error(`回滚校验失败：案例 ${b.case_id} 未还原`);
        for (const key of Object.keys(b)) {
          if (key === "function_id" || key === "updated_at") continue;
          if (b[key] !== a[key]) throw new Error(`回滚校验失败：案例 ${b.case_id} 的 ${key} 被意外修改`);
        }
      } else if (!sameJson(a, b)) {
        throw new Error(`回滚校验失败：非目标案例 ${b.case_id} 被意外改动`);
      }
    }
    const afterFns = plainRows(db.prepare("SELECT * FROM sf_functions ORDER BY function_id").all());
    if (afterFns.length !== beforeFns.length - 1 || afterFns.some((f) => f.function_id === GENERAL_FUNCTION_ID)) {
      throw new Error("回滚校验失败：职能表状态异常");
    }
    for (const f of afterFns) {
      if (!beforeFns.some((x) => sameJson(x, f))) throw new Error("回滚校验失败：既有职能被改动");
    }
    const afterRevs = plainRows(db.prepare("SELECT * FROM sf_function_revisions ORDER BY revision_id").all());
    if (afterRevs.length !== beforeRevs.length - 1 || afterRevs.some((r) => r.revision_id === GENERAL_REVISION_ID)) {
      throw new Error("回滚校验失败：revision 表状态异常");
    }
    for (const r of afterRevs) {
      if (!beforeRevs.some((x) => sameJson(x, r))) throw new Error("回滚校验失败：既有 revision 被改动");
    }
    const afterAliases = plainRows(
      db.prepare("SELECT * FROM sf_function_scope_aliases ORDER BY alias, function_id").all(),
    );
    if (afterAliases.some((a) => a.function_id === GENERAL_FUNCTION_ID)) throw new Error("回滚校验失败：仍有别名指向已删职能");
    for (const a of afterAliases) {
      if (!beforeAliases.some((x) => sameJson(x, a))) throw new Error("回滚校验失败：既有别名被改动");
    }
    if (listFunctionReferences(db, GENERAL_FUNCTION_ID).length > 0) throw new Error("回滚校验失败：仍有引用职能的行");

    db.exec("COMMIT");
    summary = { restoredCases, deletedAliases, beforeCases, afterCases };
  } catch (err) {
    rollbackQuietly(db);
    throw err;
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }

  // 4) 提交后只读复核 + 回滚 receipt
  let post;
  {
    const ro = openReadOnly(controlPath);
    try {
      post = evaluateRollback(ro, receipt);
    } finally {
      ro.close();
    }
  }
  const rollbackReceiptPath = join(backupDir, "receipt-case-attribution-rollback.json");
  const rollbackReceipt = {
    tool: TOOL,
    version: VERSION,
    kind: "rollback",
    timestamp,
    dataDir,
    dbPath: controlPath,
    backupPath,
    originalReceiptPath: receiptPath,
    originalAppliedAt: receipt.timestamp ?? null,
    before: {
      casesTotal: pre.counts.casesTotal,
      casesByFunction: pre.counts.casesByFunction,
    },
    after: {
      casesTotal: post.counts.casesTotal,
      casesByFunction: post.counts.casesByFunction,
      state: post.state,
    },
    restoredCount: summary.restoredCases.length,
    restoredCases: summary.restoredCases,
    deleted: {
      aliases: summary.deletedAliases,
      revision: GENERAL_REVISION_ID,
      function: GENERAL_FUNCTION_ID,
    },
  };
  writeJsonAtomic(rollbackReceiptPath, rollbackReceipt);

  if (post.state !== "alreadyRolledBack") {
    console.error(`[错误] 回滚后状态不是 alreadyRolledBack（实际 ${post.state}），请立即检查；回滚前备份: ${backupPath}`);
    return 1;
  }
  console.log("=== ROLLBACK 成功 ===");
  console.log(`已还原 ${CASES.length} 条案例；删除别名 ${summary.deletedAliases.length} 条、revision ${GENERAL_REVISION_ID}、职能 ${GENERAL_FUNCTION_ID}`);
  console.log(`回滚前备份 : ${backupPath}`);
  console.log(`回滚 receipt: ${rollbackReceiptPath}`);
  return 0;
}

// ── 自测（仅系统临时目录；用已构建 lib 的真实 SqliteStorage.open 生成 v10 schema）──
function runCli(scriptPath, args, planPath) {
  const argv = planPath ? ["--plan", planPath, ...args] : args;
  const r = spawnSync(process.execPath, [scriptPath, ...argv], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error ?? null };
}

function snapshotControl(controlPath) {
  const db = openReadOnly(controlPath);
  try {
    return {
      cases: plainRows(db.prepare("SELECT * FROM sf_function_cases ORDER BY case_id").all()),
      functions: plainRows(db.prepare("SELECT * FROM sf_functions ORDER BY function_id").all()),
      revisions: plainRows(db.prepare("SELECT * FROM sf_function_revisions ORDER BY revision_id").all()),
      aliases: plainRows(db.prepare("SELECT * FROM sf_function_scope_aliases ORDER BY alias, function_id").all()),
      steps: plainRows(db.prepare("SELECT * FROM sf_function_steps ORDER BY step_id").all()),
    };
  } finally {
    db.close();
  }
}

function readReceipt(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function seedCaseAttributionFixture(fixtureDir) {
  const controlPath = join(fixtureDir, "control.sqlite");
  const memoryPath = join(fixtureDir, "memory.sqlite");
  const T0 = "2026-12-01T00:00:00.000Z";
  const T1 = "2026-12-02T00:00:00.000Z";
  {
    const db = openReadWrite(controlPath);
    try {
      db.exec("BEGIN IMMEDIATE");
      const insFn = db.prepare(
        `INSERT INTO sf_functions
           (function_id, slug, name, summary, level, status, revision, current_revision_id,
            covers_json, does_not_cover_json, failure_streak, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'L1', 'published', 1, NULL, '[]', '[]', 0, ?, ?)`,
      );
      insFn.run(SOURCE_FUNCTION_ID, SOURCE_SLUG, SOURCE_NAME, `自测占位：${SOURCE_NAME}`, T0, T0);
      insFn.run(CONTENT_FUNCTION_ID, CONTENT_SLUG, CONTENT_NAME, `自测占位：${CONTENT_NAME}`, T0, T0);
      db.prepare(
        "INSERT INTO sf_function_scope_aliases (alias, function_id, origin, created_at) VALUES (?, ?, 'seed', ?)",
      ).run(SOURCE_ALIAS, SOURCE_FUNCTION_ID, T0);

      const insCase = db.prepare(
        `INSERT INTO sf_function_cases
           (case_id, function_id, kind, source_kind, source_ref, title, input_json,
            expected_behavior, avoid_behavior, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, '{}', '', '', 'active', 'selftest', ?, ?)`,
      );
      for (const c of CASES) {
        insCase.run(c.caseId, SOURCE_FUNCTION_ID, c.kind, c.sourceKind, c.sourceRef, c.title, T0, T1);
      }
      for (let i = 1; i <= 28; i += 1) {
        const id = `fca_selftest_ai_${String(i).padStart(2, "0")}`;
        const kind = i % 2 === 1 ? "calibration" : "negative";
        const sourceKind = i % 2 === 1 ? "edit_diff" : "reject_reason";
        insCase.run(
          id,
          SOURCE_FUNCTION_ID,
          kind,
          sourceKind,
          `adm_selftest_ai_${String(i).padStart(2, "0")}`,
          `自测占位：源职能历史案例 ${String(i).padStart(2, "0")}`,
          T0,
          T1,
        );
      }
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  }
  {
    const db = openReadWrite(memoryPath);
    try {
      db.exec("BEGIN IMMEDIATE");
      const insAdm = db.prepare(
        `INSERT INTO mem_admissions
           (proposal_id, scope_id, kind, title, body, content_hash, status, proposed_by, proposed_at)
         VALUES (?, ?, 'lesson', ?, ?, ?, ?, 'selftest', ?)`,
      );
      for (const c of CASES) {
        if (c.sourceKind === "human_tag") continue;
        insAdm.run(
          c.sourceRef,
          c.scope,
          c.admissionTitle ?? `自测占位准入 ${c.sourceRef}`,
          `自测占位正文 ${c.sourceRef}`,
          sha256Hex("selftest-admission:" + c.sourceRef),
          c.admissionStatus,
          T0,
        );
      }
      for (let i = 1; i <= 28; i += 1) {
        const pid = `adm_selftest_ai_${String(i).padStart(2, "0")}`;
        insAdm.run(pid, "自测原范围", `自测原职能准入 ${String(i).padStart(2, "0")}`, `自测占位正文 ${pid}`, sha256Hex("selftest-filler:" + pid), "published", T0);
      }
      db.exec("COMMIT");
    } finally {
      db.close();
    }
  }
  // checkpoint 后关闭连接，确保复制出的 fixture-original-control.sqlite 是完整快照
  for (const p of [controlPath, memoryPath]) {
    const db = openReadWrite(p);
    try {
      db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    } finally {
      db.close();
    }
  }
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
  const root = mkdtempSync(join(tmpdir(), "sf-v29-case-attr-selftest-"));
  const planPath = join(root, "selftest-plan.json");
  writeFileSync(planPath, `${JSON.stringify(SELFTEST_SCENARIO, null, 2)}\n`, "utf8");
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
    seedCaseAttributionFixture(fixtureDir);
    const controlPath = join(fixtureDir, "control.sqlite");
    const memoryPath = join(fixtureDir, "memory.sqlite");
    expect(existsSync(memoryPath), "夹具 memory.sqlite 存在");
    const original = snapshotControl(controlPath);
    expect(original.cases.length === 35, "夹具 35 条案例（7 目标 + 28 占位）", String(original.cases.length));
    expect(original.cases.filter((c) => c.function_id === SOURCE_FUNCTION_ID).length === 35, `夹具初始 35 条都在 ${SOURCE_FUNCTION_ID}`);
    copyFileSync(controlPath, join(root, "fixture-original-control.sqlite"));

    // 1) dry-run 只读
    const dryBackup = join(root, "dry-run-backup-should-not-exist");
    let r = runCli(scriptPath, ["--data-dir", fixtureDir, "--backup-dir", dryBackup], planPath);
    expect(r.status === 0, "dry-run exit 0", `status=${r.status} stderr=${r.stderr}`);
    expect(r.stdout.includes("DRY-RUN"), "dry-run 输出含 DRY-RUN 标识");
    for (const c of CASES) {
      expect(r.stdout.includes(c.caseId) && r.stdout.includes(c.title), `dry-run 打印 ${c.caseId} 与标题`);
    }
    expect(r.stdout.includes("规则推导 7 条") && r.stdout.includes("一致"), "dry-run 展示 memory 证据校验一致");
    expect(sameJson(snapshotControl(controlPath), original), "dry-run 后 control 库完全不变");
    expect(!existsSync(dryBackup), "dry-run 不创建备份目录");

    // 2) 反例：标题断言不符 -> 报错不写
    {
      const db = openReadWrite(controlPath);
      try {
        db.prepare("UPDATE sf_function_cases SET title = ? WHERE case_id = ?").run("被篡改的标题", CASES[0].caseId);
      } finally {
        db.close();
      }
    }
    let negBackup = join(root, "neg-title-backup");
    r = runCli(scriptPath, ["--data-dir", fixtureDir, "--apply", "--backup-dir", negBackup], planPath);
    expect(r.status !== 0, "apply 拒绝标题断言不符（非 0 退出）", `status=${r.status}`);
    expect((r.stdout + r.stderr).includes("标题"), "标题断言失败信息可读");
    expect(!existsSync(negBackup), "预检失败时不创建备份目录");
    {
      const db = openReadWrite(controlPath);
      try {
        db.prepare("UPDATE sf_function_cases SET title = ? WHERE case_id = ?").run(CASES[0].title, CASES[0].caseId);
      } finally {
        db.close();
      }
    }
    expect(sameJson(snapshotControl(controlPath), original), "标题反例后夹具已恢复原样");

    // 3) apply
    const backupDir = join(root, "backup-apply");
    r = runCli(scriptPath, ["--data-dir", fixtureDir, "--apply", "--backup-dir", backupDir], planPath);
    expect(r.status === 0, "apply exit 0", `status=${r.status}\n${r.stderr}\n${r.stdout.slice(-800)}`);
    const backupPath = join(backupDir, "control.sqlite");
    const receiptPath = join(backupDir, "receipt-case-attribution.json");
    expect(existsSync(backupPath), "apply 生成 control.sqlite 备份");
    expect(existsSync(receiptPath), "apply 生成 receipt-case-attribution.json");
    expect(sameJson(snapshotControl(backupPath), original), "备份是写前原始快照（35 条案例 / 无新职能）");
    const receipt = readReceipt(receiptPath);
    const afterApply = snapshotControl(controlPath);
    expect(afterApply.cases.length === original.cases.length, "apply 后案例总数不变（35）");
    expect(afterApply.cases.filter((c) => c.function_id === GENERAL_FUNCTION_ID).length === 6, `apply 后 ${GENERAL_FUNCTION_ID} 下 6 条`);
    expect(afterApply.cases.filter((c) => c.function_id === CONTENT_FUNCTION_ID).length === 1, `apply 后 ${CONTENT_FUNCTION_ID} 下 1 条`);
    expect(afterApply.cases.filter((c) => c.function_id === SOURCE_FUNCTION_ID).length === 28, `apply 后 ${SOURCE_FUNCTION_ID} 保留 28 条占位案例`);
    const afterById = new Map(afterApply.cases.map((c) => [c.case_id, c]));
    for (const b of original.cases) {
      const a = afterById.get(b.case_id);
      const def = CASE_BY_ID.get(b.case_id);
      if (def) {
        const { function_id: _f1, updated_at: _u1, ...bRest } = b;
        const { function_id: _f2, updated_at: _u2, ...aRest } = a;
        expect(a.function_id === def.to && a.updated_at === receipt.timestamp && sameJson(aRest, bRest), `目标 ${b.case_id} 仅改 function_id/updated_at 到 ${def.to}`);
      } else {
        expect(sameJson(a, b), `非目标 ${b.case_id} 完全未被触碰`);
      }
    }
    // 新职能
    const newFn = afterApply.functions.find((f) => f.function_id === GENERAL_FUNCTION_ID);
    expect(!!newFn, "新建职能行存在");
    expect(
      newFn.slug === GENERAL_SLUG && newFn.name === GENERAL_NAME && newFn.summary === GENERAL_SUMMARY &&
        newFn.level === GENERAL_LEVEL && newFn.status === "draft" && newFn.revision === 1 &&
        newFn.current_revision_id === GENERAL_REVISION_ID && newFn.covers_json === "[]" &&
        newFn.does_not_cover_json === "[]" && newFn.failure_streak === 0 &&
        newFn.created_at === receipt.timestamp && newFn.updated_at === receipt.timestamp &&
        newFn.owner_bot_id === null && newFn.blocked_reason === null,
      "新职能字段与契约一致（draft / L1 / revision 1 / covers [] / streak 0 / 时间戳）",
    );
    expect(afterApply.functions.length === original.functions.length + 1, "apply 只新增 1 个职能");
    for (const f of original.functions) {
      expect(afterApply.functions.some((x) => sameJson(x, f)), `既有职能未改: ${f.function_id}`);
    }
    const newRev = afterApply.revisions.find((x) => x.revision_id === GENERAL_REVISION_ID);
    expect(!!newRev, "新建 revision 行存在");
    expect(
      newRev.function_id === GENERAL_FUNCTION_ID && newRev.revision === 1 && newRev.body === GENERAL_BODY &&
        newRev.body_hash === sha256Hex(normalizeText(GENERAL_BODY)) && newRev.steps_hash === sha256Hex("[]") &&
        newRev.status === "draft" && newRev.gates_json === "{}" && newRev.root_cause === "" && newRev.why_change === "" &&
        newRev.prediction_json === "{}" && newRev.observed_json === "{}" && newRev.context_json === "{}" &&
        newRev.utility_json === "{}" && newRev.proposed_by === PROPOSED_BY && newRev.proposed_at === receipt.timestamp &&
        newRev.decided_by === null && newRev.decided_at === null && newRev.published_at === null,
      "新 revision 字段/哈希/空默认值/proposed_by 与契约一致",
    );
    expect(newRev.body_hash.length === 64 && newRev.steps_hash === sha256Hex("[]") && newRev.steps_hash.length === 64, "body_hash/steps_hash 为 64 位 hex，steps_hash=sha256('[]')");
    expect(afterApply.revisions.length === original.revisions.length + 1, "apply 只新增 1 条 revision");
    expect(afterApply.steps.length === 0, "新 revision 无步骤行");
    // 别名
    expect(afterApply.aliases.length === original.aliases.length + 2, "apply 只新增 2 条别名");
    for (const alias of NEW_ALIASES) {
      const row = afterApply.aliases.find((a) => a.alias === alias && a.function_id === GENERAL_FUNCTION_ID);
      expect(!!row && row.origin === "manual" && row.created_at === receipt.timestamp, `新别名 ${alias} → ${GENERAL_FUNCTION_ID}（manual）`);
    }
    expect(afterApply.aliases.some((a) => a.alias === SOURCE_ALIAS && a.function_id === SOURCE_FUNCTION_ID), `既有别名 ${SOURCE_ALIAS} → ${SOURCE_FUNCTION_ID} 保留`);
    // receipt 断言
    expect(receipt.tool === TOOL && receipt.migratedCount === 7 && receipt.preservedCount === 28, "receipt: tool/migratedCount=7/preservedCount=28");
    expect(receipt.before.casesTotal === 35 && receipt.after.casesTotal === 35 && receipt.after.casesByFunction[GENERAL_FUNCTION_ID] === 6 && receipt.after.casesByFunction[SOURCE_FUNCTION_ID] === 28, "receipt: before/after 计数正确");
    expect(receipt.backupPath === backupPath && receipt.evidence.mode === "memory.sqlite:mem_admissions" && receipt.evidence.ruleSetMatched === true, "receipt: backupPath 与 evidence(memory) 记录正确");
    expect(Array.isArray(receipt.cases) && receipt.cases.length === 7 && receipt.cases.every((c) => c.from && c.to && c.updated_atBefore && c.updated_atAfter === receipt.timestamp), "receipt: 7 条 cases 明细完整");
    expect(receipt.created.aliases.length === 2 && receipt.created.revision.body_hash === sha256Hex(normalizeText(GENERAL_BODY)), "receipt: created 明细完整");

    // 4) 幂等二次 apply
    const backupDir2 = join(root, "backup-second");
    r = runCli(scriptPath, ["--data-dir", fixtureDir, "--apply", "--backup-dir", backupDir2], planPath);
    expect(r.status === 0, "第二次 apply exit 0");
    expect(r.stdout.includes("alreadyApplied"), "第二次 apply 报告 alreadyApplied");
    expect(sameJson(snapshotControl(controlPath), afterApply), "第二次 apply 不改库");
    expect(!existsSync(backupDir2), "第二次 apply 不新建备份目录");

    // 5) 反例：部分已迁移 -> 报错不写
    {
      const db = openReadWrite(controlPath);
      try {
        db.prepare("UPDATE sf_function_cases SET function_id = ? WHERE case_id = ?").run(SOURCE_FUNCTION_ID, CASES[0].caseId);
      } finally {
        db.close();
      }
    }
    const partialSnap = snapshotControl(controlPath);
    const backupDir3 = join(root, "backup-partial");
    r = runCli(scriptPath, ["--data-dir", fixtureDir, "--apply", "--backup-dir", backupDir3], planPath);
    expect(r.status !== 0, "部分已迁移状态 apply 被拒绝（非 0）");
    expect(sameJson(snapshotControl(controlPath), partialSnap), "部分已迁移状态 apply 不写库");
    expect(!existsSync(backupDir3), "部分已迁移状态不建备份目录");
    {
      const db = openReadWrite(controlPath);
      try {
        const a = afterApply.cases.find((c) => c.case_id === CASES[0].caseId);
        db.prepare("UPDATE sf_function_cases SET function_id = ?, updated_at = ? WHERE case_id = ?").run(a.function_id, a.updated_at, CASES[0].caseId);
      } finally {
        db.close();
      }
    }
    expect(sameJson(snapshotControl(controlPath), afterApply), "部分状态反例后夹具已恢复为 apply 后状态");

    // 6) rollback
    const rollbackDir = join(root, "backup-rollback");
    r = runCli(scriptPath, ["--rollback", "--receipt", receiptPath, "--data-dir", fixtureDir, "--backup-dir", rollbackDir], planPath);
    expect(r.status === 0, "rollback exit 0", `status=${r.status}\n${r.stderr}\n${r.stdout.slice(-800)}`);
    const afterRollback = snapshotControl(controlPath);
    expect(sameJson(afterRollback, original), "rollback 完全还原：案例/职能/revision/别名/步骤 与原始快照逐字段一致");
    expect(existsSync(join(rollbackDir, "control-pre-rollback.sqlite")), "rollback 生成回滚前备份 control-pre-rollback.sqlite");
    expect(sameJson(snapshotControl(join(rollbackDir, "control-pre-rollback.sqlite")), afterApply), "回滚前备份 == apply 后快照");
    const rollbackReceiptPath = join(rollbackDir, "receipt-case-attribution-rollback.json");
    expect(existsSync(rollbackReceiptPath), "rollback 生成 receipt-case-attribution-rollback.json");
    const rbReceipt = readReceipt(rollbackReceiptPath);
    expect(rbReceipt.kind === "rollback" && rbReceipt.restoredCount === 7 && rbReceipt.after.state === "alreadyRolledBack", "rollback receipt: restoredCount=7 / 状态 alreadyRolledBack");

    // 7) 幂等二次 rollback
    const rollbackDir2 = join(root, "backup-rollback-again");
    r = runCli(scriptPath, ["--rollback", "--receipt", receiptPath, "--data-dir", fixtureDir, "--backup-dir", rollbackDir2], planPath);
    expect(r.status === 0, "第二次 rollback exit 0");
    expect(r.stdout.includes("alreadyRolledBack"), "第二次 rollback 报告 alreadyRolledBack");
    expect(sameJson(snapshotControl(controlPath), original), "第二次 rollback 不改库");
    expect(!existsSync(rollbackDir2), "第二次 rollback 不新建备份目录");

    // 8) 回滚后可再次 apply 并回滚（可重复执行）
    const backupDir4 = join(root, "backup-reapply");
    r = runCli(scriptPath, ["--data-dir", fixtureDir, "--apply", "--backup-dir", backupDir4], planPath);
    expect(r.status === 0, "rollback 后再次 apply exit 0", `status=${r.status}\n${r.stderr}`);
    const receipt2Path = join(backupDir4, "receipt-case-attribution.json");
    expect(existsSync(receipt2Path), "再次 apply 生成新 receipt");
    expect(snapshotControl(controlPath).cases.filter((c) => c.function_id === GENERAL_FUNCTION_ID).length === 6, "再次 apply 迁移 6 条到 general");
    const rollbackDir3 = join(root, "backup-rollback-reapply");
    r = runCli(scriptPath, ["--rollback", "--receipt", receipt2Path, "--data-dir", fixtureDir, "--backup-dir", rollbackDir3], planPath);
    expect(r.status === 0, "再次 apply 后 rollback exit 0", `status=${r.status}\n${r.stderr}`);
    expect(sameJson(snapshotControl(controlPath), original), "再次 apply→rollback 后仍与原始快照一致");

    // 9) 无 memory.sqlite 的回退路径（显式 case_id 清单；receipt 记录 fallback）
    const fallbackDir = join(root, "fixture-no-memory");
    mkdirSync(fallbackDir, { recursive: true });
    copyFileSync(join(root, "fixture-original-control.sqlite"), join(fallbackDir, "control.sqlite"));
    expect(!existsSync(join(fallbackDir, "memory.sqlite")), "回退夹具没有 memory.sqlite");
    const backupDir5 = join(root, "backup-fallback");
    r = runCli(scriptPath, ["--data-dir", fallbackDir, "--apply", "--backup-dir", backupDir5], planPath);
    expect(r.status === 0, "无 memory.sqlite 回退 apply exit 0", `status=${r.status}\n${r.stderr}\n${r.stdout.slice(-600)}`);
    const fbReceipt = readReceipt(join(backupDir5, "receipt-case-attribution.json"));
    expect(fbReceipt.evidence.mode === "explicit-case-id-fallback" && fbReceipt.evidence.memoryAvailable === false, "fallback receipt 记录 explicit-case-id-fallback");
    expect(snapshotControl(join(fallbackDir, "control.sqlite")).cases.filter((c) => c.function_id === GENERAL_FUNCTION_ID).length === 6, "fallback apply 迁移 6 条到 general");
    r = runCli(scriptPath, ["--rollback", "--receipt", join(backupDir5, "receipt-case-attribution.json"), "--data-dir", fallbackDir, "--backup-dir", join(root, "backup-fallback-rollback")], planPath);
    expect(r.status === 0, "fallback rollback exit 0", `status=${r.status}\n${r.stderr}`);
    expect(sameJson(snapshotControl(join(fallbackDir, "control.sqlite")), original), "fallback rollback 还原原始快照");

    // 10) 异常路径：事务内 UPDATE 被额外触发器阻断 -> 整个事务 ROLLBACK（新职能/revision/别名一并撤销）
    const failDir = join(root, "fixture-fail-tx");
    mkdirSync(failDir, { recursive: true });
    copyFileSync(join(root, "fixture-original-control.sqlite"), join(failDir, "control.sqlite"));
    {
      const db = openReadWrite(join(failDir, "control.sqlite"));
      try {
        db.exec(
          "CREATE TRIGGER trg_selftest_block_update BEFORE UPDATE ON sf_function_cases BEGIN SELECT RAISE(ABORT, 'SELFTEST_BLOCK_UPDATE'); END",
        );
      } finally {
        db.close();
      }
    }
    const failBackupDir = join(root, "backup-fail-tx");
    r = runCli(scriptPath, ["--data-dir", failDir, "--apply", "--backup-dir", failBackupDir], planPath);
    expect(r.status !== 0, "事务内 UPDATE 失败时 apply 非 0 退出");
    expect((r.stdout + r.stderr).includes("SELFTEST_BLOCK_UPDATE"), "失败输出包含底层错误（SELFTEST_BLOCK_UPDATE）");
    expect(sameJson(snapshotControl(join(failDir, "control.sqlite")), original), "事务失败 ROLLBACK 后完全回到原始快照（新建职能/revision/别名均未留下）");
    expect(existsSync(join(failBackupDir, "control.sqlite")), "失败 apply 仍保留写前备份");
    expect(!existsSync(join(failBackupDir, "receipt-case-attribution.json")), "失败 apply 不写 receipt");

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
    plan: null,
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
    } else if (a === "--plan" || a.startsWith("--plan=")) {
      const { value, next } = valueOf(a, i);
      if (!value) throw new UsageError("--plan 不能为空");
      opts.plan = value;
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
    if (opts.apply || opts.rollback || opts.dataDir || opts.backupDir || opts.receipt || opts.dryRun || opts.plan) {
      console.error("[用法错误] --selftest 不能与 --apply / --rollback / --data-dir / --backup-dir / --receipt / --dry-run / --plan 混用。");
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
  if (!opts.plan) {
    console.error("[用法错误] 非 --selftest 操作必须通过 --plan <path> 显式提供私有案例清单；仓库只带合成自测夹具。");
    return 2;
  }
  try {
    applyScenario(JSON.parse(readFileSync(resolve(opts.plan), "utf8")));
  } catch (err) {
    console.error(`[错误] 无法加载 --plan: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const dataDir = resolve(opts.dataDir ?? DEFAULT_DATA_DIR);
  const backupDirOpt = opts.backupDir ? resolve(opts.backupDir) : null;
  if (opts.rollback) {
    const receiptPath = resolve(opts.receipt);
    return await cmdRollback({ dataDir, receiptPath, backupDirOpt });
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

export { CASES, GENERAL_BODY, GENERAL_BODY_HASH, STEPS_HASH, TOOL };
