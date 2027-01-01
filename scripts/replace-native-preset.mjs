#!/usr/bin/env node
/**
 * SuperFish owner-confirmed native preset replacement CLI (`scripts/replace-native-preset.mjs`).
 *
 * Replaces ALL old partners / persona preset / role functions of an EXISTING data directory with
 * the shipped native 10 partners + 10 role functions (7 published + 3 unpublished), inside ONE
 * atomic control-DB transaction performed by `SuperfishEngine.replaceNativePreset({ confirmed:true })`.
 * Never touches `memory.sqlite` / `corpus.sqlite`, historical sessions (`sf_sessions`) or steering
 * messages (`sf_room_messages`); business functions stay in the library (unmounted, state/body kept).
 * With the explicit opt-in `--remove-non-target-functions`, every non-target function not listed
 * in `--preserve-function-ids` is physically removed inside the same transaction (default off:
 * legacy behavior keeps every business function in the library).
 *
 * Usage (PowerShell):
 *   node scripts/replace-native-preset.mjs \
 *     --data-dir <target data directory> \
 *     --backup-dir <fresh backup output directory> \
 *     --yes [--allow-live-data-dir] [--reason "<text>"] \
 *     [--remove-non-target-functions [--preserve-function-ids <id1,id2,...>]]
 *
 * Safety:
 *  - `--yes` is mandatory; without it the CLI exits non-zero BEFORE any backup/engine write.
 *  - If the resolved `--data-dir` realpath matches ANY protected live directory (a UNION that
 *    always includes the sibling DSH-Home convention, DSH_HOME, the realpath-resolved `~/.dsh`
 *    sibling data dir, and any SUPERFISH_DATA_DIR / SUPERFISH_LIVE_DATA_DIR override — overrides
 *    can only ADD protected directories, never remove built-ins), `--allow-live-data-dir` is
 *    additionally required and the desktop process check stays in force.
 *  - It refuses when the target `.superfish.lock` looks actively held, or (for the live dir) when
 *    the DeepSeek Harness desktop process is running. Close the desktop first; this tool never
 *    kills or restarts it.
 *  - `--backup-dir` must be OUTSIDE the target data directory. Backups are written BEFORE anything
 *    opens the data dir for writing:
 *      before-export-bots.json       full bot rows + versions + prompt texts + mount rows
 *      before-export-functions.json  full function rows + revisions + steps + cases + relations
 *      removed-functions-export.json (remove mode) full recoverable export of every function about
 *                                    to be deleted: row + all revisions + all steps + cases/ops/
 *                                    relations/scope aliases/outcome samples; read back + verified
 *                                    against the expected removal list BEFORE the engine runs
 *      db-snapshot/{control,memory,corpus}.sqlite  SQLite online `backup()` API snapshots
 *      backup-manifest.json          sizes + sha256 + post-write quick_check/user_version
 *  - `--preserve-function-ids` without `--remove-non-target-functions`, or any preserve id that
 *    does not exist in the source `sf_functions`, exits 2 BEFORE the backup directory is created
 *    (zero backup dirs, zero target-dir writes).
 *  - Every SQLite snapshot is re-opened read-only and verified (`PRAGMA quick_check` = ok and
 *    `PRAGMA user_version` equal to the source) before the engine ever opens the target data dir.
 *  - The engine is opened through the production bootstrap (`applyForTest`) with
 *    `aiWorkerEnabled:false`, `factoryPresetOnBoot:false`, no HTTP listener, then disposed cleanly.
 *  - Structured JSON result is printed to stdout and written to `--backup-dir/replacement-result.json`.
 *    Exit code 0 = replacement ok + PRAGMA foreign_key_check empty + quick_check ok; non-zero otherwise.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync, backup } from "node:sqlite";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PLUGIN_DIR = resolve(dirname(SCRIPT_PATH), "..");
const OPERATOR_ACTOR_ID = "native-preset-replace-script";
const SNAPSHOT_DB_NAMES = ["control.sqlite", "memory.sqlite", "corpus.sqlite"];

/**
 * Resolve the UNION of every directory that must be treated as a protected "live" data directory.
 *
 * Every source is additive: environment variables (SUPERFISH_DATA_DIR / SUPERFISH_LIVE_DATA_DIR)
 * can only ADD protected directories — they can never replace or shrink the built-in set
 * (sibling DSH-Home convention, DSH_HOME-derived dir, realpath-resolved `~/.dsh` sibling). All
 * entries are resolved through realpath where they exist, and the caller compares the target's
 * realpath key against the normalized Set, so junction/symlink aliases are still recognized.
 */
function resolveProtectedLiveDirs() {
  const out = new Map();
  const add = (candidate) => {
    if (typeof candidate !== "string" || !candidate.trim()) return;
    const resolved = resolve(candidate.trim());
    let real = resolved;
    try {
      real = existsSync(resolved) ? realpathSync.native(resolved) : resolveRealish(resolved);
    } catch {
      /* keep resolved path */
    }
    out.set(normPathKey(real), real);
  };
  // 1. Repo/worktree sibling conventions next to the plugin (parent or grandparent).
  add(join(dirname(PLUGIN_DIR), "DSH-Home", ".dsh-data", "superfish"));
  add(join(dirname(dirname(PLUGIN_DIR)), "DSH-Home", ".dsh-data", "superfish"));
  // 2. DSH_HOME-derived dir (same authority as plugin resolveDefaultDataDir:
  //    dirname(resolveDshHomeDir()) + .dsh-data/superfish), trim + realpath aware.
  const envHome = typeof process.env.DSH_HOME === "string" ? process.env.DSH_HOME.trim() : "";
  if (envHome) {
    add(join(dirname(resolve(envHome)), ".dsh-data", "superfish"));
    add(join(resolve(envHome), ".dsh-data", "superfish"));
    try {
      add(join(dirname(realpathSync.native(resolve(envHome))), ".dsh-data", "superfish"));
    } catch {
      /* DSH_HOME may not exist yet */
    }
  }
  // 3. ~/.dsh (literal fallback + realpath-resolved junction target sibling).
  const literalHome = join(homedir(), ".dsh");
  add(join(dirname(literalHome), ".dsh-data", "superfish"));
  try {
    const realHome = realpathSync.native(literalHome);
    add(join(dirname(realHome), ".dsh-data", "superfish"));
    add(join(realHome, ".dsh-data", "superfish"));
  } catch {
    /* ~/.dsh absent */
  }
  // 4. Official overrides — UNION ONLY (never replace the built-ins above).
  const dataEnv = typeof process.env.SUPERFISH_DATA_DIR === "string" ? process.env.SUPERFISH_DATA_DIR.trim() : "";
  if (dataEnv) add(dataEnv);
  const liveEnv = typeof process.env.SUPERFISH_LIVE_DATA_DIR === "string" ? process.env.SUPERFISH_LIVE_DATA_DIR.trim() : "";
  if (liveEnv) add(liveEnv);
  return out;
}

function usage() {
  return [
    "Usage: node scripts/replace-native-preset.mjs --data-dir <dir> --backup-dir <dir> --yes [--allow-live-data-dir] [--reason <text>] [--remove-non-target-functions] [--preserve-function-ids <id1,id2,...>]",
    "  --data-dir <dir>          target SuperFish data directory (required; contains control.sqlite)",
    "  --backup-dir <dir>        fresh backup output directory OUTSIDE data-dir (required)",
    "  --yes                     explicit owner confirmation (required; missing => non-zero exit, zero writes)",
    "  --allow-live-data-dir     additionally required when --data-dir resolves to the live default directory",
    "  --reason <text>           optional audit reason recorded with the replacement",
    "  --remove-non-target-functions  explicit opt-in: physically delete every non-target function not in --preserve-function-ids (default off: keep the library)",
    "  --preserve-function-ids <ids>  comma-separated function_id whitelist kept in the library with 0 active mounts; requires --remove-non-target-functions",
  ].join("\n");
}

function emitFatal(code, message, exitCode = 2) {
  const payload = {
    ok: false,
    tool: "replace-native-preset",
    generatedAt: new Date().toISOString(),
    error: { code, message },
  };
  process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
  process.stderr.write(`[replace-native-preset] ${code}: ${message}\n${usage()}\n`);
  process.exit(exitCode);
}

function parseArgs(argv) {
  const out = {
    dataDir: null,
    backupDir: null,
    yes: false,
    allowLiveDataDir: false,
    reason: null,
    removeNonTargetFunctions: false,
    preserveFunctionIdsRaw: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--data-dir") out.dataDir = argv[++i] ?? null;
    else if (a === "--backup-dir") out.backupDir = argv[++i] ?? null;
    else if (a === "--reason") out.reason = argv[++i] ?? null;
    else if (a === "--yes") out.yes = true;
    else if (a === "--allow-live-data-dir") out.allowLiveDataDir = true;
    else if (a === "--remove-non-target-functions") out.removeNonTargetFunctions = true;
    else if (a === "--preserve-function-ids") {
      const raw = argv[++i];
      if (typeof raw !== "string" || raw.startsWith("--")) {
        emitFatal("PRESERVE_FUNCTION_IDS_REQUIRED", "--preserve-function-ids 需要一个逗号分隔的职能 ID 列表", 2);
      }
      out.preserveFunctionIdsRaw.push(raw);
    }
    else if (a === "--help" || a === "-h") {
      process.stdout.write(usage() + "\n");
      process.exit(0);
    } else emitFatal("UNKNOWN_ARGUMENT", `未知参数：${a}`, 2);
  }
  return out;
}

/** Normalize `--preserve-function-ids` occurrences: comma-separated, trimmed, deduped in order. */
function parsePreserveIds(rawList) {
  const out = [];
  const seen = new Set();
  for (const raw of rawList ?? []) {
    for (const piece of String(raw).split(",")) {
      const id = piece.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Load the built host bundle (the same one the replacement transaction uses). */
async function loadHostBundle() {
  const hostBundle = await import(new URL("../lib/index.js", import.meta.url).href);
  if (!hostBundle || typeof hostBundle.applyForTest !== "function") {
    throw new Error("lib/index.js 未导出 applyForTest（请先执行 node scripts/build.mjs）");
  }
  return hostBundle;
}

/** Exact ten target function slugs, derived from the shipped constants (never a hand-kept list). */
function resolveTargetFunctionSlugs(hostBundle) {
  if (typeof hostBundle.parseFunctionPackage !== "function" || typeof hostBundle.FLAGSHIP_PM_FUNCTION_PACKAGE !== "string") {
    throw new Error("lib/index.js 缺少旗舰职能包常量");
  }
  const pm = hostBundle.parseFunctionPackage(hostBundle.FLAGSHIP_PM_FUNCTION_PACKAGE);
  if (!pm || pm.ok !== true || !pm.pkg || typeof pm.pkg.slug !== "string") {
    throw new Error("无法解析旗舰职能包 slug");
  }
  const roleFns = Array.isArray(hostBundle.FACTORY_ROLE_FUNCTIONS) ? hostBundle.FACTORY_ROLE_FUNCTIONS : [];
  const slugs = [pm.pkg.slug, ...roleFns.map((f) => String(f.slug))];
  const unique = new Set(slugs);
  if (slugs.length !== 10 || unique.size !== 10 || slugs[0] !== "super-agent-pm") {
    throw new Error(`出厂目标职能 slug 不完整或重复：${slugs.join(",")}`);
  }
  return unique;
}

const sha256File = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const normPathKey = (p) => (process.platform === "win32" ? p.toLowerCase() : p);

/** Resolve symlinks/junctions for the longest existing ancestor and re-attach the missing tail. */
function resolveRealish(target) {
  let cur = resolve(target);
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  const realBase = existsSync(cur) ? realpathSync.native(cur) : cur;
  return tail.length > 0 ? join(realBase, ...tail) : realBase;
}

/** Strict "is target inside/equal to base" check on resolved real paths. */
function isSameOrInside(base, target) {
  const rel = relative(normPathKey(base), normPathKey(target));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function lockLooksActive(dataDir) {
  const lockPath = join(dataDir, ".superfish.lock");
  if (!existsSync(lockPath)) return { active: false, reason: "no_lock" };
  try {
    const st = statSync(lockPath);
    let rec = null;
    try {
      rec = JSON.parse(readFileSync(lockPath, "utf8"));
    } catch {
      rec = null;
    }
    const fresh = Date.now() - st.mtimeMs < 15_000;
    if (!rec || typeof rec !== "object") return { active: fresh, reason: fresh ? "corrupt_fresh_lock" : "corrupt_stale_lock" };
    const ttl = Number(rec.leaseTtlMs ?? 60_000);
    const leaseFresh = Date.now() - st.mtimeMs < Math.max(ttl, 15_000);
    let pidState = "unknown";
    if (Number.isInteger(rec.pid) && rec.pid > 0) {
      try {
        process.kill(rec.pid, 0);
        pidState = "alive";
      } catch (err) {
        if (err && err.code === "EPERM") pidState = "alive";
        else if (err && err.code === "ESRCH") pidState = "dead";
      }
    }
    // P2-6: an explicitly DEAD pid is a stale lock even if the mtime lease is still fresh (removes
    // the ~60s conservative false-refusal window after a hard-killed desktop). Only when the pid is
    // alive or unresolvable do we fall back to the heartbeat lease freshness.
    if (pidState === "dead") {
      return { active: false, reason: "pid_dead", pid: rec.pid ?? null, acquiredAt: rec.acquiredAt ?? null, protocol: rec.protocol ?? null };
    }
    // Protocol 2 records carry processStartTime + heartbeat lease: trust the fresh heartbeat. Legacy
    // records without a protocol use live-pid + fresh mtime.
    const active = rec.protocol === 2 ? leaseFresh : leaseFresh || pidState === "alive";
    return {
      active,
      reason: active ? (pidState === "alive" ? "pid_alive_lease_active" : "lease_active") : "lease_stale",
      pid: rec.pid ?? null,
      acquiredAt: rec.acquiredAt ?? null,
      protocol: rec.protocol ?? null,
      pidState,
    };
  } catch {
    return { active: true, reason: "lock_unreadable" };
  }
}

function desktopRunning() {
  if (process.platform !== "win32") return { running: false, detail: "non-windows" };
  try {
    const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq DeepSeek Harness.exe", "/NH", "/FO", "CSV"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 10_000,
    });
    const running = /DeepSeek Harness\.exe/i.test(out);
    return { running, detail: running ? "tasklist: DeepSeek Harness.exe present" : "tasklist: absent" };
  } catch (err) {
    // P2-6: query failure is NOT "not running" — the caller fails closed for live data dirs.
    return { running: null, detail: "tasklist query failed", error: err instanceof Error ? err.message : String(err) };
  }
}

function safeAll(db, sql) {
  try {
    return db.prepare(sql).all();
  } catch {
    return [];
  }
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (!flags.dataDir || !String(flags.dataDir).trim()) emitFatal("DATA_DIR_REQUIRED", "必须提供 --data-dir <目标数据目录>", 2);
  if (!flags.backupDir || !String(flags.backupDir).trim()) emitFatal("BACKUP_DIR_REQUIRED", "必须提供 --backup-dir <备份输出目录>", 2);
  if (flags.yes !== true) {
    emitFatal("CONFIRMATION_REQUIRED", "完全替换原生 10 伙伴/10 职能必须显式传入 --yes；本次调用未产生任何写入", 2);
  }
  const preserveIds = parsePreserveIds(flags.preserveFunctionIdsRaw);
  const removeMode = flags.removeNonTargetFunctions === true;
  if (preserveIds.length > 0 && !removeMode) {
    emitFatal(
      "PRESERVE_FUNCTION_IDS_REQUIRES_REMOVE_FLAG",
      "--preserve-function-ids 只能与 --remove-non-target-functions 一起使用；本次调用未产生任何写入",
      2,
    );
  }

  const dataDirResolved = resolve(process.cwd(), flags.dataDir);
  if (!existsSync(dataDirResolved) || !statSync(dataDirResolved).isDirectory()) {
    emitFatal("DATA_DIR_NOT_FOUND", `目标数据目录不存在：${dataDirResolved}`, 2);
  }
  if (!existsSync(join(dataDirResolved, "control.sqlite"))) {
    emitFatal("CONTROL_DB_NOT_FOUND", `目标目录缺少 control.sqlite：${dataDirResolved}`, 2);
  }
  const dataDir = realpathSync.native(dataDirResolved);

  // P1-1/P2-1: compare the target realpath against the UNION of all protected live dirs. Env
  // overrides are additive only, so they can never move the real live dir out of the set.
  const protectedLiveDirs = resolveProtectedLiveDirs();
  const isLiveDir = protectedLiveDirs.has(normPathKey(dataDir));
  if (isLiveDir && flags.allowLiveDataDir !== true) {
    emitFatal(
      "LIVE_DATA_DIR_REQUIRES_ALLOW_FLAG",
      "目标解析为正式运行数据目录：必须额外显式传入 --allow-live-data-dir，且必须先完全退出 DeepSeek Harness 桌面",
      2,
    );
  }

  const lockState = lockLooksActive(dataDir);
  if (lockState.active) {
    emitFatal(
      "DATA_DIR_LOCKED",
      `检测到目标数据目录正被活跃进程占用（.superfish.lock：${lockState.reason}，pid=${String(lockState.pid)}）；请先完全退出占用进程（如 DeepSeek Harness 桌面）再运行，本工具不会杀进程`,
      2,
    );
  }
  const desktop = isLiveDir ? desktopRunning() : { running: false, detail: "not live dir" };
  if (isLiveDir) {
    if (desktop.error) {
      emitFatal(
        "LIVE_DESKTOP_CHECK_FAILED",
        `无法确认 DeepSeek Harness 桌面进程是否已退出（tasklist 查询失败：${desktop.error}）；为防并发写库，安全拒绝。请人工确认桌面已完全退出后在正常终端重试`,
        2,
      );
    }
    if (desktop.running) {
      emitFatal(
        "LIVE_DESKTOP_RUNNING",
        "检测到 DeepSeek Harness 桌面进程仍在运行：请先由 owner 正常退出桌面（本工具绝不重启/杀桌面），关闭后再运行本脚本",
        2,
      );
    }
  }

  const backupDirResolved = resolve(process.cwd(), flags.backupDir);
  // Refuse BEFORE creating anything: never mkdir/write inside the target data directory.
  if (isSameOrInside(dataDir, resolveRealish(backupDirResolved))) {
    emitFatal("BACKUP_DIR_INSIDE_DATA_DIR", `--backup-dir 不得位于 --data-dir 内部（或等于它）：${backupDirResolved}`, 2);
  }
  // P2-2: the backup directory must be truly fresh (must not exist yet, or be an empty directory).
  // Any pre-existing entry — including leftover JSON exports / replacement-result.json — refuses.
  if (existsSync(backupDirResolved)) {
    if (!statSync(backupDirResolved).isDirectory()) {
      emitFatal("BACKUP_DIR_NOT_DIRECTORY", `--backup-dir 已存在但不是目录：${backupDirResolved}`, 2);
    }
    const existingEntries = readdirSync(backupDirResolved);
    if (existingEntries.length > 0) {
      emitFatal(
        "BACKUP_DIR_NOT_FRESH",
        `--backup-dir 非空（含 ${existingEntries.slice(0, 4).join(", ")}${existingEntries.length > 4 ? " 等" : ""}）；请换一个全新目录，本工具不会覆盖任何既有备份/导出文件`,
        2,
      );
    }
  }
  // Remove mode: load the built host bundle to derive the exact ten shipped target slugs, then
  // validate the preserve whitelist against the source control DB (every id exists AND is not a
  // target function) BEFORE creating the backup directory / writing anything. Any refusal exits 2
  // with zero backup dirs and zero target-dir writes.
  let hostBundle = null;
  let targetFunctionSlugs = null;
  if (removeMode) {
    try {
      hostBundle = await loadHostBundle();
      targetFunctionSlugs = resolveTargetFunctionSlugs(hostBundle);
    } catch (err) {
      emitFatal(
        "NATIVE_PRESET_HOST_BUNDLE_UNAVAILABLE",
        `无法加载出厂目标职能常量（请先执行 node scripts/build.mjs）：${err instanceof Error ? err.message : String(err)}。已中止，目标数据目录未被写入`,
        1,
      );
    }
    if (preserveIds.length > 0) {
      const sourceDb = new DatabaseSync(join(dataDir, "control.sqlite"), { readOnly: true });
      let rows = [];
      try {
        sourceDb.exec("PRAGMA query_only = ON");
        rows = sourceDb.prepare("SELECT function_id, slug FROM sf_functions").all();
      } finally {
        sourceDb.close();
      }
      const slugById = new Map(rows.map((r) => [String(r.function_id), String(r.slug)]));
      const missing = preserveIds.filter((id) => !slugById.has(id));
      if (missing.length > 0) {
        emitFatal(
          "PRESERVE_FUNCTION_ID_NOT_FOUND",
          `--preserve-function-ids 中的职能 ID 不存在：${missing.join(", ")}；已拒绝执行，目标数据目录未被写入`,
          2,
        );
      }
      const overlapping = preserveIds.filter((id) => targetFunctionSlugs.has(slugById.get(id)));
      if (overlapping.length > 0) {
        emitFatal(
          "PRESERVE_FUNCTION_ID_OVERLAPS_TARGET",
          `--preserve-function-ids 不得包含目标职能：${overlapping.join(", ")}；已拒绝执行，目标数据目录未被写入`,
          2,
        );
      }
    }
  }
  mkdirSync(backupDirResolved, { recursive: true });
  const backupDir = realpathSync.native(backupDirResolved);
  if (isSameOrInside(dataDir, backupDir)) {
    emitFatal("BACKUP_DIR_INSIDE_DATA_DIR", `--backup-dir 不得位于 --data-dir 内部（或等于它）：${backupDir}`, 2);
  }

  let packageVersion = "unknown";
  try {
    packageVersion = JSON.parse(readFileSync(join(PLUGIN_DIR, "package.json"), "utf8")).version ?? "unknown";
  } catch {
    /* keep unknown */
  }
  const generatedAt = new Date().toISOString();

  // ── 1. Read-only JSON exports of every bot / function BEFORE the engine opens the data dir ──
  const exportPaths = {
    bots: join(backupDir, "before-export-bots.json"),
    functions: join(backupDir, "before-export-functions.json"),
    removed: join(backupDir, "removed-functions-export.json"),
  };
  let expectedRemovedFunctionIds = [];
  let expectedRemovedSlugs = [];
  let removedExportInfo = null;
  {
    const ro = new DatabaseSync(join(dataDir, "control.sqlite"), { readOnly: true });
    try {
      const botRows = safeAll(ro, "SELECT * FROM sf_bots ORDER BY created_at ASC, bot_id ASC");
      const versionRows = safeAll(ro, "SELECT * FROM sf_bot_versions ORDER BY bot_id ASC, version ASC");
      const mountRows = safeAll(ro, "SELECT * FROM sf_bot_functions ORDER BY bot_id ASC, mounted_at ASC");
      const docRows = safeAll(ro, "SELECT doc_id, scope_kind, scope_id, path, title, kind, version, sha256, status FROM sf_docs ORDER BY doc_id ASC");
      const docById = new Map(docRows.map((d) => [String(d.doc_id), d]));
      const botsExport = botRows.map((b) => ({
        ...b,
        versions: versionRows
          .filter((v) => String(v.bot_id) === String(b.bot_id))
          .map((v) => {
            const doc = v.prompt_doc_id ? docById.get(String(v.prompt_doc_id)) ?? null : null;
            let promptText = null;
            if (doc && typeof doc.path === "string") {
              try {
                promptText = readFileSync(join(dataDir, doc.path), "utf8");
              } catch {
                promptText = null;
              }
            }
            return { ...v, promptDoc: doc, promptText };
          }),
      }));
      writeFileSync(
        exportPaths.bots,
        JSON.stringify(
          {
            schema: "superfish-bots-export@1",
            exportedAt: generatedAt,
            sourceDataDir: dataDir,
            bots: botsExport,
            botFunctions: mountRows,
          },
          null,
          2,
        ),
        "utf8",
      );

      const functionRows = safeAll(ro, "SELECT * FROM sf_functions ORDER BY slug ASC");
      const revisionRows = safeAll(ro, "SELECT * FROM sf_function_revisions ORDER BY function_id ASC, revision ASC");
      const stepRows = safeAll(ro, "SELECT * FROM sf_function_steps ORDER BY revision_id ASC, ordinal ASC");
      const caseRows = safeAll(ro, "SELECT * FROM sf_function_cases ORDER BY function_id ASC, case_id ASC");
      const relationRows = safeAll(ro, "SELECT * FROM sf_function_relations ORDER BY from_id ASC, rel ASC, to_id ASC");
      const opRows = safeAll(ro, "SELECT * FROM sf_function_ops ORDER BY function_id ASC, at ASC, op_id ASC");
      writeFileSync(
        exportPaths.functions,
        JSON.stringify(
          {
            schema: "superfish-functions-export@1",
            exportedAt: generatedAt,
            sourceDataDir: dataDir,
            functions: functionRows,
            revisions: revisionRows,
            steps: stepRows,
            cases: caseRows,
            relations: relationRows,
            ops: opRows,
          },
          null,
          2,
        ),
        "utf8",
      );

      if (removeMode) {
        // Complete recoverable export of every non-target function about to be physically
        // deleted: full row + all revisions (each with its own steps) + flat steps + cases / ops /
        // relations / scope aliases / outcome samples. Written + verified BEFORE the engine runs.
        const aliasRows = safeAll(ro, "SELECT * FROM sf_function_scope_aliases ORDER BY function_id ASC, alias ASC");
        const sampleRows = safeAll(
          ro,
          "SELECT * FROM sf_function_outcome_samples ORDER BY function_id ASC, revision_id ASC, observed_at ASC",
        );
        const preserveIdSet = new Set(preserveIds);
        const removedFunctionRows = functionRows.filter(
          (row) => !targetFunctionSlugs.has(String(row.slug)) && !preserveIdSet.has(String(row.function_id)),
        );
        const revToFn = new Map();
        for (const r of revisionRows) revToFn.set(String(r.revision_id), String(r.function_id));
        const removedFunctions = [...removedFunctionRows]
          .sort((a, b) => String(a.slug).localeCompare(String(b.slug)))
          .map((row) => {
            const fnId = String(row.function_id);
            const revisions = revisionRows.filter((r) => String(r.function_id) === fnId);
            const steps = stepRows.filter((s) => String(revToFn.get(String(s.revision_id)) ?? "") === fnId);
            return {
              functionId: fnId,
              slug: String(row.slug),
              name: String(row.name),
              status: String(row.status),
              function: row,
              revisions: revisions.map((rev) => ({
                ...rev,
                steps: steps.filter((s) => String(s.revision_id) === String(rev.revision_id)),
              })),
              steps,
              cases: caseRows.filter((c) => String(c.function_id) === fnId),
              ops: opRows.filter((o) => String(o.function_id) === fnId),
              relations: relationRows.filter((rel) => String(rel.from_id) === fnId || String(rel.to_id) === fnId),
              scopeAliases: aliasRows.filter((a) => String(a.function_id) === fnId),
              outcomeSamples: sampleRows.filter((s) => String(s.function_id) === fnId),
            };
          });
        expectedRemovedFunctionIds = removedFunctions.map((f) => f.functionId).sort();
        expectedRemovedSlugs = removedFunctions.map((f) => f.slug).sort();
        writeFileSync(
          exportPaths.removed,
          JSON.stringify(
            {
              schema: "superfish-removed-functions-export@1",
              exportedAt: generatedAt,
              sourceDataDir: dataDir,
              tool: "scripts/replace-native-preset.mjs",
              removeNonTargetFunctions: true,
              preserveUnmountedFunctionIds: [...preserveIds],
              targetFunctionSlugs: [...targetFunctionSlugs].sort(),
              expectedRemovedFunctionIds,
              removedCount: removedFunctions.length,
              removedSlugs: removedFunctions.map((f) => f.slug).sort(),
              functions: removedFunctions,
            },
            null,
            2,
          ),
          "utf8",
        );
      }
    } finally {
      ro.close();
    }
  }

  // ── 2. SQLite online backup() snapshots (control + memory + corpus when present) ───────────
  const snapshotDir = join(backupDir, "db-snapshot");
  mkdirSync(snapshotDir, { recursive: true });
  const snapshots = [];
  for (const name of SNAPSHOT_DB_NAMES) {
    const sourcePath = join(dataDir, name);
    if (!existsSync(sourcePath)) continue;
    const destPath = join(snapshotDir, name);
    // Source-file hash BEFORE anything opens the data dir for writing (the backup snapshot below is
    // a fresh SQLite file and legitimately has a different byte layout than the source).
    const sourceSha256Before = sha256File(sourcePath);
    const srcDb = new DatabaseSync(sourcePath, { readOnly: true });
    let sourceUserVersion = null;
    try {
      srcDb.exec("PRAGMA query_only = ON");
      const uvRow = srcDb.prepare("PRAGMA user_version").get();
      sourceUserVersion = uvRow ? Number(Object.values(uvRow)[0]) : null;
      await backup(srcDb, destPath);
    } finally {
      srcDb.close();
    }
    // P2-2: verify the freshly written snapshot BEFORE the engine ever opens the target data dir.
    // Any failure here aborts with exit 1 while the target data directory is still untouched.
    let snapshotQuickCheck = [];
    let snapshotUserVersion = null;
    try {
      const snapDb = new DatabaseSync(destPath, { readOnly: true });
      try {
        snapDb.exec("PRAGMA query_only = ON");
        const qc = snapDb.prepare("PRAGMA quick_check").all();
        snapshotQuickCheck = qc.map((r) => String(Object.values(r)[0]));
        const uvRow = snapDb.prepare("PRAGMA user_version").get();
        snapshotUserVersion = uvRow ? Number(Object.values(uvRow)[0]) : null;
      } finally {
        snapDb.close();
      }
    } catch (err) {
      emitFatal(
        "BACKUP_SNAPSHOT_INVALID",
        `冷备快照只读校验无法完成：${name}（${err instanceof Error ? err.message : String(err)}）。已中止替换，目标数据目录未被写入`,
        1,
      );
    }
    if (
      snapshotQuickCheck.length !== 1
      || snapshotQuickCheck[0] !== "ok"
      || sourceUserVersion === null
      || snapshotUserVersion !== sourceUserVersion
    ) {
      emitFatal(
        "BACKUP_SNAPSHOT_INVALID",
        `冷备快照校验失败：${name}（quick_check=${snapshotQuickCheck.join(",") || "empty"}, user_version=${String(snapshotUserVersion)}, 源 user_version=${String(sourceUserVersion)}）。已中止替换，目标数据目录未被写入`,
        1,
      );
    }
    snapshots.push({
      name,
      sourcePath,
      snapshotPath: destPath,
      bytes: statSync(destPath).size,
      sha256: sha256File(destPath),
      sourceSha256Before,
      sourceBytes: statSync(sourcePath).size,
      quickCheck: snapshotQuickCheck[0],
      userVersion: snapshotUserVersion,
    });
  }
  // P2-2: validate both JSON exports were written and parse back cleanly before touching the DB.
  for (const [label, path, schema] of [
    ["bots", exportPaths.bots, "superfish-bots-export@1"],
    ["functions", exportPaths.functions, "superfish-functions-export@1"],
  ]) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      if (!parsed || typeof parsed !== "object" || parsed.schema !== schema) throw new Error("schema mismatch");
    } catch (err) {
      emitFatal(
        "BACKUP_EXPORT_INVALID",
        `JSON 导出校验失败：${label}（${err instanceof Error ? err.message : String(err)}）。已中止替换，目标数据目录未被写入`,
        1,
      );
    }
  }
  // Remove mode: re-read + verify the recoverable export BEFORE touching the target data dir.
  // Expected removal list (ids + slugs + count) must match exactly; when functions are about to be
  // deleted the slug list must be non-empty; when nothing is left to delete (idempotent re-run) the
  // export is valid only with an empty function list.
  if (removeMode) {
    let parsed = null;
    try {
      parsed = JSON.parse(readFileSync(exportPaths.removed, "utf8"));
    } catch (err) {
      emitFatal(
        "REMOVED_FUNCTIONS_EXPORT_INVALID",
        `待移除职能完整导出回读失败（${err instanceof Error ? err.message : String(err)}）。已中止替换，目标数据目录未被写入`,
        1,
      );
    }
    const fns = parsed && Array.isArray(parsed.functions) ? parsed.functions : null;
    const ids = fns ? fns.map((f) => String(f?.functionId ?? "")).sort() : [];
    const slugs = fns ? fns.map((f) => String(f?.slug ?? "")).sort() : [];
    const idsMatch =
      fns !== null
      && ids.length === expectedRemovedFunctionIds.length
      && ids.every((id, i) => id === expectedRemovedFunctionIds[i]);
    const slugsMatch =
      fns !== null
      && slugs.length === expectedRemovedSlugs.length
      && slugs.every((slug, i) => slug === expectedRemovedSlugs[i])
      && (expectedRemovedSlugs.length === 0 || slugs.every((slug) => slug.trim().length > 0));
    const exportDocSlugs = parsed && Array.isArray(parsed.removedSlugs) ? [...parsed.removedSlugs].map(String).sort() : [];
    const docSlugsMatch = exportDocSlugs.length === slugs.length && exportDocSlugs.every((slug, i) => slug === slugs[i]);
    const countMatch =
      parsed !== null
      && parsed.removedCount === expectedRemovedFunctionIds.length
      && fns !== null
      && fns.length === expectedRemovedFunctionIds.length;
    const shapeOk =
      fns !== null
      && fns.every(
        (f) =>
          f
          && f.function
          && typeof f.function === "object"
          && Array.isArray(f.revisions)
          && Array.isArray(f.steps),
      );
    if (
      !parsed
      || parsed.schema !== "superfish-removed-functions-export@1"
      || !countMatch
      || !idsMatch
      || !slugsMatch
      || !docSlugsMatch
      || !shapeOk
    ) {
      emitFatal(
        "REMOVED_FUNCTIONS_EXPORT_INVALID",
        `待移除职能完整导出回读校验失败（期望 ${expectedRemovedFunctionIds.length} 项；条数/slug 列表/修订步骤与预期待删清单不一致）。已中止替换，目标数据目录未被写入`,
        1,
      );
    }
    removedExportInfo = {
      path: exportPaths.removed,
      bytes: statSync(exportPaths.removed).size,
      sha256: sha256File(exportPaths.removed),
      removedCount: fns.length,
      removedSlugs: [...slugs],
      expectedRemovedFunctionIds: [...expectedRemovedFunctionIds],
    };
  }
  const exportsInfo = {
    bots: { path: exportPaths.bots, bytes: statSync(exportPaths.bots).size, sha256: sha256File(exportPaths.bots) },
    functions: { path: exportPaths.functions, bytes: statSync(exportPaths.functions).size, sha256: sha256File(exportPaths.functions) },
  };
  const manifestPath = join(backupDir, "backup-manifest.json");
  writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        schema: "superfish-native-preset-backup@1",
        tool: "scripts/replace-native-preset.mjs",
        createdAt: generatedAt,
        node: process.version,
        packageVersion,
        targetDataDir: dataDir,
        backupDir,
        liveDataDir: isLiveDir,
        liveDataDirAllowed: flags.allowLiveDataDir === true,
        lockState,
        desktop,
        exports: exportsInfo,
        ...(removedExportInfo ? { removedFunctionsExport: removedExportInfo } : {}),
        snapshots,
      },
      null,
      2,
    ),
    "utf8",
  );

  // ── 3. Open the engine through the formal bootstrap (no HTTP, no AI worker, no factory seeding) ──
  let handle = null;
  let replacement = null;
  let failure = null;
  let checks = null;
  try {
    const bundle = hostBundle ?? (await loadHostBundle());
    const applyForTest = bundle.applyForTest;
    if (typeof applyForTest !== "function") throw new Error("lib/index.js 未导出 applyForTest（请先执行 node scripts/build.mjs）");
    const stubCtx = {
      webServer: { register: () => () => {} },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    };
    handle = applyForTest(stubCtx, {
      dataDir,
      aiWorkerEnabled: false,
      factoryPresetOnBoot: false,
      mainBrainGuidance: false,
      // Housekeeping that would rewrite memory.sqlite on boot MUST be off: the replacement only
      // ever writes control.sqlite; memory.sqlite / corpus.sqlite are never touched.
      memoryAccessRetention: false,
      memoryAccessRetentionIntervalMs: 0,
      corpusBackfillOnBoot: false,
      stationRelayOnBoot: false,
      avatarRunnerOnBoot: false,
      delegationCoordinatorOnBoot: false,
      n1ExecutionOnBoot: false,
    });
    const reason = flags.reason && String(flags.reason).trim()
      ? String(flags.reason).trim().slice(0, 500)
      : "CLI owner-confirmed native 10 partner/function replacement";
    const res = handle.engine.replaceNativePreset(
      {
        confirmed: true,
        reason,
        ...(removeMode
          ? { removeNonTargetFunctions: true, preserveUnmountedFunctionIds: [...preserveIds] }
          : {}),
      },
      OPERATOR_ACTOR_ID,
      {
        actorKind: "plugin",
        attribution: {
          recordedBy: "script:replace-native-preset",
          onBehalfOf: "owner",
          delegationRef: "cli:replace-native-preset:--yes",
        },
      },
    );
    if (!res || res.ok !== true) {
      failure = { code: res?.code ?? "NATIVE_PRESET_REPLACE_FAILED", message: res?.message ?? "replaceNativePreset returned no result" };
    } else {
      replacement = res.data;
    }
    if (replacement) {
      const storage = handle.engine.storage;
      const cdb = storage.controlDb;
      const fk = cdb.prepare("PRAGMA foreign_key_check").all();
      const qc = cdb.prepare("PRAGMA quick_check").all();
      const activeBots = Number(cdb.prepare("SELECT count(*) AS n FROM sf_bots WHERE status = 'active' AND retired_at IS NULL").get().n);
      const activeAgentBots = Number(cdb.prepare("SELECT count(*) AS n FROM sf_bots WHERE status = 'active' AND retired_at IS NULL AND kind = 'agent'").get().n);
      const activeMounts = Number(cdb.prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE unmounted_at IS NULL").get().n);
      const fnRows = cdb.prepare("SELECT function_id, slug FROM sf_functions").all();
      const presentIds = new Set(fnRows.map((r) => String(r.function_id)));
      const targetPresent = fnRows.filter((r) => targetFunctionSlugs && targetFunctionSlugs.has(String(r.slug))).length;
      const preservedPresent = preserveIds.filter((id) => presentIds.has(id)).length;
      const preservedActiveMounts = preserveIds.reduce(
        (n, id) =>
          n
          + Number(
            cdb.prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL").get(id).n,
          ),
        0,
      );
      const removedStillPresent = (replacement.removedNonTargetFunctionIds ?? []).filter((id) => presentIds.has(String(id))).length;
      const removalChecks = removeMode
        ? {
            enabled: true,
            totalFunctions: fnRows.length,
            targetPresent,
            preservedPresent,
            preservedActiveMounts,
            removedStillPresent,
            expectedPreservedCount: preserveIds.length,
            expectedTotalFunctions: 10 + preserveIds.length,
            ok:
              fnRows.length === 10 + preserveIds.length
              && targetPresent === 10
              && preservedPresent === preserveIds.length
              && preservedActiveMounts === 0
              && removedStillPresent === 0,
          }
        : { enabled: false, ok: true };
      checks = {
        connection: "engine",
        foreign_key_check: fk.length,
        foreign_key_violations: fk.map((r) => ({ ...r })),
        quick_check: qc.map((r) => Object.values(r)[0]),
        quick_check_ok: qc.length === 1 && Object.values(qc[0])[0] === "ok",
        activeBots,
        activeAgentBots,
        activeMounts,
        removal: removalChecks,
      };
    }
  } catch (err) {
    failure = failure ?? {
      code: (err && typeof err === "object" && typeof err.code === "string" && err.code) || "CLI_REPLACE_EXCEPTION",
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    try {
      if (handle) {
        if (typeof handle.disposeAsync === "function") await handle.disposeAsync();
        else handle.dispose();
      }
    } catch (err) {
      failure = failure ?? { code: "DISPOSE_FAILED", message: err instanceof Error ? err.message : String(err) };
    }
  }

  // ── 4. Post-dispose read-only verification (proves the closed files are healthy) ───────────
  let postDispose = null;
  try {
    const cdb = new DatabaseSync(join(dataDir, "control.sqlite"), { readOnly: true });
    try {
      const fk = cdb.prepare("PRAGMA foreign_key_check").all();
      const qc = cdb.prepare("PRAGMA quick_check").all();
      const activeAgentBots = Number(cdb.prepare("SELECT count(*) AS n FROM sf_bots WHERE status = 'active' AND retired_at IS NULL AND kind = 'agent'").get().n);
      const activeMounts = Number(cdb.prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE unmounted_at IS NULL").get().n);
      let removalPost = { enabled: false, ok: true };
      if (removeMode) {
        const fnRows = cdb.prepare("SELECT function_id, slug FROM sf_functions").all();
        const presentIds = new Set(fnRows.map((r) => String(r.function_id)));
        const targetPresent = fnRows.filter((r) => targetFunctionSlugs && targetFunctionSlugs.has(String(r.slug))).length;
        const preservedPresent = preserveIds.filter((id) => presentIds.has(id)).length;
        const preservedActiveMounts = preserveIds.reduce(
          (n, id) =>
            n
            + Number(
              cdb.prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL").get(id).n,
            ),
          0,
        );
        const removedIdsAfter = replacement?.removedNonTargetFunctionIds ?? [];
        const removedStillPresent = removedIdsAfter.filter((id) => presentIds.has(String(id))).length;
        removalPost = {
          enabled: true,
          totalFunctions: fnRows.length,
          targetPresent,
          preservedPresent,
          preservedActiveMounts,
          removedStillPresent,
          expectedPreservedCount: preserveIds.length,
          expectedTotalFunctions: 10 + preserveIds.length,
          ok:
            fnRows.length === 10 + preserveIds.length
            && targetPresent === 10
            && preservedPresent === preserveIds.length
            && preservedActiveMounts === 0
            && removedStillPresent === 0,
        };
      }
      postDispose = {
        foreign_key_check: fk.length,
        foreign_key_violations: fk.map((r) => ({ ...r })),
        quick_check: qc.map((r) => Object.values(r)[0]),
        quick_check_ok: qc.length === 1 && Object.values(qc[0])[0] === "ok",
        activeAgentBots,
        activeMounts,
        lockFileRemaining: existsSync(join(dataDir, ".superfish.lock")),
        ...(removeMode ? { removal: removalPost } : {}),
      };
    } finally {
      cdb.close();
    }
  } catch (err) {
    failure = failure ?? { code: "POST_DISPOSE_CHECK_FAILED", message: err instanceof Error ? err.message : String(err) };
  }

  const memoryShaBefore = snapshots.find((s) => s.name === "memory.sqlite")?.sourceSha256Before ?? null;
  const memoryShaAfter = existsSync(join(dataDir, "memory.sqlite")) ? sha256File(join(dataDir, "memory.sqlite")) : null;
  const corpusShaBefore = snapshots.find((s) => s.name === "corpus.sqlite")?.sourceSha256Before ?? null;
  const corpusShaAfter = existsSync(join(dataDir, "corpus.sqlite")) ? sha256File(join(dataDir, "corpus.sqlite")) : null;
  const removalOk =
    !removeMode
    || Boolean(checks && checks.removal && checks.removal.ok === true && postDispose && postDispose.removal && postDispose.removal.ok === true);
  const checksOk = Boolean(
    checks
    && checks.foreign_key_violations.length === 0
    && checks.quick_check_ok === true
    && checks.activeAgentBots === 10
    && checks.activeMounts === 10
    && postDispose
    && postDispose.foreign_key_violations.length === 0
    && postDispose.quick_check_ok === true
    && postDispose.activeAgentBots === 10
    && postDispose.activeMounts === 10
    && memoryShaBefore === memoryShaAfter
    && corpusShaBefore === corpusShaAfter
    && removalOk,
  );

  const preservedUnmountedFunctionIdsOut =
    replacement?.preservedUnmountedFunctionIds ?? (removeMode ? [...preserveIds] : []);
  const removedNonTargetFunctionIdsOut = replacement?.removedNonTargetFunctionIds ?? [];
  const removalSummary = {
    removeNonTargetFunctions: removeMode,
    preservedUnmountedCount: preservedUnmountedFunctionIdsOut.length,
    removedNonTargetCount: removedNonTargetFunctionIdsOut.length,
    preservedUnmountedFunctionIds: preservedUnmountedFunctionIdsOut,
    removedNonTargetFunctionIds: removedNonTargetFunctionIdsOut,
    removedFunctionsExportPath: removedExportInfo ? removedExportInfo.path : null,
  };
  const result = {
    ok: failure === null && checksOk,
    tool: "scripts/replace-native-preset.mjs",
    mode: "native-replacement",
    generatedAt,
    node: process.version,
    packageVersion,
    targetDataDir: dataDir,
    backupDir,
    confirmation: { yes: flags.yes === true, allowLiveDataDir: flags.allowLiveDataDir === true, liveDataDir: isLiveDir },
    backup: {
      manifestPath,
      exports: exportsInfo,
      snapshots,
      ...(removedExportInfo ? { removedFunctionsExport: removedExportInfo } : {}),
    },
    replacement,
    checks,
    postDispose,
    ...removalSummary,
    removal: { ...removalSummary, export: removedExportInfo },
    untouchedVolumes: {
      memory: { before: memoryShaBefore, after: memoryShaAfter, unchanged: memoryShaBefore === memoryShaAfter },
      corpus: { before: corpusShaBefore, after: corpusShaAfter, unchanged: corpusShaBefore === corpusShaAfter },
    },
    ...(failure ? { error: failure } : {}),
  };
  const resultPath = join(backupDir, "replacement-result.json");
  writeFileSync(resultPath, JSON.stringify(result, null, 2), "utf8");
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exit(result.ok ? 0 : 1);
}

main().catch((err) => {
  emitFatal("UNEXPECTED_CLI_ERROR", err instanceof Error ? err.stack ?? err.message : String(err), 1);
});
