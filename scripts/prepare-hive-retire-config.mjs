#!/usr/bin/env node
/**
 * SuperFish dsh-hive Retirement — Prerequisite P0/P1 Config Switch, Backup & Rollback Tool.
 *
 * Implements SP-RETIRE-HIVE-20261213 §4 (Prereqs A & C), §5 (P0 & P1), §6 (Rollback):
 *  - `--check`: Read-only health check across profile `cordis.patch.yml`, `package.json`,
 *    `dsh-superfish/cordis.patch.yml`, and `home/.agent-presets/` (6 expected directories).
 *    Verifies UTF-8 no-BOM, zero bare `- id: superfish` without `name: dsh-superfish`,
 *    valid JSON, and reports `selectedDefault`, `dsh-hive` flags, `sharedMemoryInjection`,
 *    and dual-injection collision risk.
 *  - `--apply-p0 --backup-dir <dir>`: Backs up profile `cordis.patch.yml` & `package.json`
 *    with a UTF-8 no-BOM `MANIFEST.sha256.json`, then precisely replaces
 *    `selectedDefault: dafish-team` -> `selectedDefault: super-agent-pm` inside the
 *    `agent-preset-registry` block while preserving comments, formatting, and `!!js` tags.
 *  - `--set-injection <off|bot-only|full> [--backup-dir <dir>]`: Safely updates
 *    `sharedMemoryInjection` in `dsh-superfish/cordis.patch.yml` while asserting the
 *    `- id: superfish` + `name: dsh-superfish` structure remains intact and BOM-free.
 *  - `--rollback --backup-dir <dir>`: Verifies backup SHA256 integrity & no-BOM, then
 *    atomically restores every backed-up file and re-verifies SHA256.
 *  - `--self-test`: Runs full isolated sandbox tests + mutation proofs in `os.tmpdir()`.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dshHomeDir, PLUGIN_DIR } from "./toolchain.mjs";

export const EXPECTED_PRESET_DIRS = Object.freeze([
  "cordis",
  "dafish-team",
  "minimal",
  "ptc",
  "standard",
  "super-agent-pm",
]);
export const VALID_INJECTION_MODES = Object.freeze(["off", "bot-only", "full"]);
export const MANIFEST_FILENAME = "MANIFEST.sha256.json";

// ---------------------------------------------------------------------------
// Low-level Encoding, Atomic Write & SHA256 Helpers
// ---------------------------------------------------------------------------

export function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function sha256File(filePath) {
  return sha256Buffer(readFileSync(filePath));
}

export function hasUtf8Bom(buf) {
  return buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
}

export function assertNoUtf8Bom(buf, label = "file") {
  if (hasUtf8Bom(buf)) {
    throw new Error(`utf8_bom_detected: UTF-8 BOM (EF BB BF) is forbidden in ${label}`);
  }
}

export function writeUtf8NoBomAtomic(filePath, text) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const buf = Buffer.from(text, "utf8");
  assertNoUtf8Bom(buf, filePath);
  const tmpPath = join(dir, `.${randomBytes(6).toString("hex")}.cfg.tmp`);
  let fd = -1;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    writeSync(fd, buf, 0, buf.length, 0);
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (fd !== -1) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
    }
    throw err;
  }
  const verifyBuf = readFileSync(filePath);
  assertNoUtf8Bom(verifyBuf, filePath);
  return sha256Buffer(verifyBuf);
}

export function writeJsonNoBomAtomic(filePath, obj) {
  return writeUtf8NoBomAtomic(filePath, `${JSON.stringify(obj, null, 2)}\n`);
}

function detectEol(text) {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function stripYamlScalarQuotes(val) {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length >= 2)
    || (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function stripInlineComment(rawVal) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < rawVal.length; i += 1) {
    const ch = rawVal[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === "\"" && !inSingle) inDouble = !inDouble;
    else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(rawVal[i - 1]))) {
      return rawVal.slice(0, i).trim();
    }
  }
  return rawVal.trim();
}

// ---------------------------------------------------------------------------
// Block-Aware YAML Scanners (comment-safe, preserves !!js tags & formatting)
// ---------------------------------------------------------------------------

/**
 * Split YAML lines into top-level sequence entries (`- ...` at column 0).
 * Ignores blank lines and `#` comments when identifying block boundaries.
 *
 * @param {string[]} lines
 * @returns {Array<{ startLine: number, endLine: number, id: string | null, isInsert: boolean }>}
 */
function parseTopLevelBlocks(lines) {
  const starts = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^-\s+/.test(line)) {
      const idMatch = line.match(/^-\s+id:\s*(.+)$/);
      const isInsert = /^-\s+insert:\s*(?:#.*)?$/.test(line);
      starts.push({
        startLine: i,
        id: idMatch ? stripYamlScalarQuotes(stripInlineComment(idMatch[1])) : null,
        isInsert,
      });
    }
  }
  return starts.map((b, idx) => ({
    ...b,
    endLine: idx + 1 < starts.length ? starts[idx + 1].startLine : lines.length,
  }));
}

/**
 * Detect any active (non-commented) `- id: superfish` entries in YAML text and
 * check whether each entry block carries `name: dsh-superfish`.
 *
 * @param {string} text
 * @returns {Array<{ line: number, indent: number, hasName: boolean, nameValue: string | null }>}
 */
export function inspectSuperfishYamlEntries(text) {
  const lines = text.split(/\r?\n/);
  const found = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/^(\s*)-\s+id:\s*(.+)$/);
    if (!m) continue;
    const idVal = stripYamlScalarQuotes(stripInlineComment(m[2]));
    if (idVal !== "superfish") continue;

    const baseIndent = m[1].length;
    let hasName = false;
    let nameValue = null;

    for (let j = i + 1; j < lines.length; j += 1) {
      const sub = lines[j];
      if (/^\s*$/.test(sub) || /^\s*#/.test(sub)) continue;
      const indentMatch = sub.match(/^(\s*)/);
      const subIndent = indentMatch ? indentMatch[1].length : 0;
      if (subIndent <= baseIndent) break;

      // Direct sibling property of `- id: superfish` sits at baseIndent + 2 (or > baseIndent, not nested deeper)
      const nameMatch = sub.match(/^(\s*)name:\s*(.+)$/);
      if (nameMatch && nameMatch[1].length === baseIndent + 2) {
        nameValue = stripYamlScalarQuotes(stripInlineComment(nameMatch[2]));
        hasName = nameValue.length > 0;
      }
    }

    found.push({ line: i + 1, indent: baseIndent, hasName, nameValue });
  }
  return found;
}

/**
 * Inspect profile `cordis.patch.yml` fields relevant to hive retirement.
 */
function inspectProfilePatch(text) {
  const lines = text.split(/\r?\n/);
  const blocks = parseTopLevelBlocks(lines);

  // Locate selectedDefault occurrences across active (non-comment) lines
  const selectedDefaultMatches = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/^(\s*selectedDefault:\s*)(.+)$/);
    if (m) {
      const val = stripYamlScalarQuotes(stripInlineComment(m[2]));
      selectedDefaultMatches.push({ lineIndex: i, lineNumber: i + 1, value: val });
    }
  }

  // Locate agent-preset-registry block
  const registryBlock = blocks.find((b) => b.id === "agent-preset-registry") ?? null;
  const registrySelectedDefaults = registryBlock
    ? selectedDefaultMatches.filter(
        (m) => m.lineIndex >= registryBlock.startLine && m.lineIndex < registryBlock.endLine,
      )
    : [];

  // Locate dsh-hive block
  const hiveBlock = blocks.find((b) => b.id === "dsh-hive") ?? null;
  let hiveDisabled = null;
  let hiveRoleToolTakeover = null;
  if (hiveBlock) {
    for (let i = hiveBlock.startLine + 1; i < hiveBlock.endLine; i += 1) {
      const line = lines[i];
      if (/^\s*#/.test(line)) continue;
      const disM = line.match(/^\s{2}disabled:\s*(.+)$/);
      if (disM) {
        const v = stripInlineComment(disM[1]);
        hiveDisabled = v === "true" ? true : v === "false" ? false : v;
      }
      const rttM = line.match(/^\s{4}roleToolTakeover:\s*(.+)$/);
      if (rttM) {
        const v = stripInlineComment(rttM[1]);
        hiveRoleToolTakeover = v === "true" ? true : v === "false" ? false : v;
      }
    }
  }

  const superfishEntries = inspectSuperfishYamlEntries(text);
  const bareSuperfishEntries = superfishEntries.filter((e) => !e.hasName);

  return {
    selectedDefaultCount: selectedDefaultMatches.length,
    selectedDefault: registrySelectedDefaults[0]?.value ?? selectedDefaultMatches[0]?.value ?? null,
    selectedDefaultLine: registrySelectedDefaults[0]?.lineNumber ?? selectedDefaultMatches[0]?.lineNumber ?? null,
    hasAgentPresetRegistryBlock: registryBlock !== null,
    registrySelectedDefaultCount: registrySelectedDefaults.length,
    hasHiveBlock: hiveBlock !== null,
    hiveDisabled,
    hiveRoleToolTakeover,
    superfishEntriesInProfile: superfishEntries,
    bareSuperfishEntries,
  };
}

/**
 * Inspect `dsh-superfish/cordis.patch.yml` for `id: superfish`, `name: dsh-superfish`,
 * and `sharedMemoryInjection`.
 */
function inspectPluginPatch(text) {
  const lines = text.split(/\r?\n/);
  const superfishEntries = inspectSuperfishYamlEntries(text);
  const validSuperfishEntry = superfishEntries.find(
    (e) => e.hasName && e.nameValue === "dsh-superfish",
  ) ?? null;
  const bareSuperfishEntries = superfishEntries.filter((e) => !e.hasName || e.nameValue !== "dsh-superfish");

  const injectionMatches = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*#/.test(line)) continue;
    const m = line.match(/^(\s*sharedMemoryInjection:\s*)(.+)$/);
    if (m) {
      const val = stripYamlScalarQuotes(stripInlineComment(m[2]));
      injectionMatches.push({ lineIndex: i, lineNumber: i + 1, value: val });
    }
  }

  return {
    hasValidSuperfishEntry: validSuperfishEntry !== null,
    superfishEntries,
    bareSuperfishEntries,
    sharedMemoryInjectionCount: injectionMatches.length,
    sharedMemoryInjection: injectionMatches[0]?.value ?? null,
    sharedMemoryInjectionLine: injectionMatches[0]?.lineNumber ?? null,
  };
}

// ---------------------------------------------------------------------------
// Path Resolution
// ---------------------------------------------------------------------------

export function resolveTargets({ profileDir = null, pluginDir = null, presetsDir = null } = {}) {
  const home = dshHomeDir();
  const resolvedProfileDir = profileDir ? resolve(profileDir) : join(home, "profiles", "desktop");
  const resolvedPluginDir = pluginDir ? resolve(pluginDir) : PLUGIN_DIR;

  let resolvedPresetsDir;
  if (presetsDir) {
    resolvedPresetsDir = resolve(presetsDir);
  } else if (profileDir) {
    // Allow sandboxed layouts (<sandbox>/profiles/desktop + <sandbox>/.agent-presets)
    const sandboxSibling = resolve(resolvedProfileDir, "..", "..", ".agent-presets");
    resolvedPresetsDir = existsSync(sandboxSibling) ? sandboxSibling : join(home, ".agent-presets");
  } else {
    resolvedPresetsDir = join(home, ".agent-presets");
  }

  return {
    profileDir: resolvedProfileDir,
    profilePatchPath: join(resolvedProfileDir, "cordis.patch.yml"),
    profilePackagePath: join(resolvedProfileDir, "package.json"),
    pluginDir: resolvedPluginDir,
    pluginPatchPath: join(resolvedPluginDir, "cordis.patch.yml"),
    presetsDir: resolvedPresetsDir,
  };
}

// ---------------------------------------------------------------------------
// Subcommands: check / apply-p0 / set-injection / rollback
// ---------------------------------------------------------------------------

/**
 * Pure read-only health check.
 */
export function checkConfig(opts = {}) {
  const paths = resolveTargets(opts);
  const errors = [];
  const warnings = [];

  // 1. Profile cordis.patch.yml
  let profilePatchReport = { exists: false };
  if (!existsSync(paths.profilePatchPath)) {
    errors.push(`missing_profile_patch: ${paths.profilePatchPath}`);
  } else {
    const buf = readFileSync(paths.profilePatchPath);
    const bom = hasUtf8Bom(buf);
    if (bom) errors.push(`utf8_bom_detected: ${paths.profilePatchPath}`);
    const text = buf.toString("utf8");
    const parsed = inspectProfilePatch(text);
    if (parsed.bareSuperfishEntries.length > 0) {
      errors.push(
        `bare_superfish_id_in_profile: found bare '- id: superfish' without 'name:' at line(s) ${parsed.bareSuperfishEntries.map((e) => e.line).join(",")}`,
      );
    }
    if (parsed.superfishEntriesInProfile.length > 0 && parsed.bareSuperfishEntries.length === 0) {
      warnings.push(
        `profile_contains_superfish_entry: profile cordis.patch.yml mentions '- id: superfish' at line(s) ${parsed.superfishEntriesInProfile.map((e) => e.line).join(",")}; verify no duplicate redefinition`,
      );
    }
    if (parsed.selectedDefaultCount !== 1) {
      errors.push(`selected_default_not_unique: expected 1 active selectedDefault line, found ${parsed.selectedDefaultCount}`);
    }
    if (!parsed.hasAgentPresetRegistryBlock) {
      errors.push("missing_agent_preset_registry_block");
    }
    if (parsed.selectedDefault === "dafish-team") {
      warnings.push("prereq_a_pending: selectedDefault is still 'dafish-team' (must switch to 'super-agent-pm' before disabling dsh-hive)");
    }
    profilePatchReport = {
      exists: true,
      path: paths.profilePatchPath,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      hasUtf8Bom: bom,
      ...parsed,
    };
  }

  // 2. Profile package.json
  let profilePkgReport = { exists: false };
  if (!existsSync(paths.profilePackagePath)) {
    errors.push(`missing_profile_package_json: ${paths.profilePackagePath}`);
  } else {
    const buf = readFileSync(paths.profilePackagePath);
    const bom = hasUtf8Bom(buf);
    if (bom) errors.push(`utf8_bom_detected: ${paths.profilePackagePath}`);
    let pkg = null;
    try {
      pkg = JSON.parse(buf.toString("utf8"));
    } catch (err) {
      errors.push(`invalid_profile_package_json: ${err instanceof Error ? err.message : String(err)}`);
    }
    const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [];
    profilePkgReport = {
      exists: true,
      path: paths.profilePackagePath,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      hasUtf8Bom: bom,
      validJson: pkg !== null,
      bundlesCount: bundles.length,
      hasHiveInBundles: bundles.includes("dsh-hive"),
      hasSuperfishInBundles: bundles.includes("dsh-superfish"),
    };
  }

  // 3. Plugin dsh-superfish/cordis.patch.yml
  let pluginPatchReport = { exists: false };
  if (!existsSync(paths.pluginPatchPath)) {
    errors.push(`missing_plugin_patch: ${paths.pluginPatchPath}`);
  } else {
    const buf = readFileSync(paths.pluginPatchPath);
    const bom = hasUtf8Bom(buf);
    if (bom) errors.push(`utf8_bom_detected: ${paths.pluginPatchPath}`);
    const parsed = inspectPluginPatch(buf.toString("utf8"));
    if (!parsed.hasValidSuperfishEntry || parsed.bareSuperfishEntries.length > 0) {
      errors.push(
        `missing_superfish_name: ${paths.pluginPatchPath} must declare '- id: superfish' with 'name: dsh-superfish'`,
      );
    }
    if (parsed.sharedMemoryInjectionCount !== 1) {
      errors.push(
        `shared_memory_injection_not_unique: expected 1 sharedMemoryInjection line in plugin patch, found ${parsed.sharedMemoryInjectionCount}`,
      );
    } else if (!VALID_INJECTION_MODES.includes(parsed.sharedMemoryInjection)) {
      errors.push(
        `invalid_shared_memory_injection_value: got ${JSON.stringify(parsed.sharedMemoryInjection)}`,
      );
    }
    pluginPatchReport = {
      exists: true,
      path: paths.pluginPatchPath,
      sha256: sha256Buffer(buf),
      bytes: buf.length,
      hasUtf8Bom: bom,
      ...parsed,
    };
  }

  // 4. home/.agent-presets/
  let presetsReport = { exists: false, path: paths.presetsDir, dirs: [], missingExpected: [...EXPECTED_PRESET_DIRS] };
  if (!existsSync(paths.presetsDir)) {
    errors.push(`missing_agent_presets_dir: ${paths.presetsDir}`);
  } else {
    const dirs = readdirSync(paths.presetsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    const missingExpected = EXPECTED_PRESET_DIRS.filter((name) => !dirs.includes(name));
    if (!dirs.includes("super-agent-pm")) {
      errors.push("missing_super_agent_pm_preset_dir: home/.agent-presets/super-agent-pm does not exist");
    } else if (missingExpected.length > 0) {
      warnings.push(`missing_expected_preset_dirs: ${missingExpected.join(", ")}`);
    }
    presetsReport = {
      exists: true,
      path: paths.presetsDir,
      dirs,
      missingExpected,
      superAgentPmReady: dirs.includes("super-agent-pm"),
    };
  }

  // 5. Prerequisite C: Dual-injection collision risk warning
  const hiveActive = profilePatchReport.exists && profilePatchReport.hiveDisabled === false;
  const sfInjectionActive = pluginPatchReport.exists
    && typeof pluginPatchReport.sharedMemoryInjection === "string"
    && pluginPatchReport.sharedMemoryInjection !== "off";
  if (hiveActive && sfInjectionActive) {
    warnings.push(
      `prereq_c_dual_injection_active: dsh-hive (disabled=false) AND dsh-superfish (sharedMemoryInjection=${pluginPatchReport.sharedMemoryInjection}) are both enabled; avoid prolonged dual injection near 40 KiB cap`,
    );
  }

  const status = errors.length > 0 ? "FAIL" : warnings.length > 0 ? "WARN" : "PASS";
  return {
    asOf: new Date().toISOString(),
    status,
    errors,
    warnings,
    profilePatch: profilePatchReport,
    profilePackage: profilePkgReport,
    pluginPatch: pluginPatchReport,
    agentPresets: presetsReport,
  };
}

/**
 * Backup one or more config files into `<backupDir>/files/<key>` and update `MANIFEST.sha256.json`.
 * Idempotent: if a file key was already backed up in this backupDir, preserves the original snapshot
 * and verifies its SHA256.
 */
function backupFilesIntoLedger(backupDir, fileSpecs) {
  const absBackupDir = resolve(backupDir);
  mkdirSync(absBackupDir, { recursive: true });
  const manifestPath = join(absBackupDir, MANIFEST_FILENAME);

  let manifest;
  if (existsSync(manifestPath)) {
    const raw = readFileSync(manifestPath);
    assertNoUtf8Bom(raw, manifestPath);
    manifest = JSON.parse(raw.toString("utf8"));
  } else {
    manifest = {
      schemaVersion: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      entries: {},
    };
  }

  for (const spec of fileSpecs) {
    const srcPath = resolve(spec.srcPath);
    if (!existsSync(srcPath)) {
      throw new Error(`Cannot backup missing file: ${srcPath}`);
    }
    const buf = readFileSync(srcPath);
    assertNoUtf8Bom(buf, srcPath);
    const originalSha256 = sha256Buffer(buf);

    const backupRelPath = `files/${spec.key}`;
    const backupFilePath = join(absBackupDir, backupRelPath);

    if (manifest.entries[spec.key]) {
      const existing = manifest.entries[spec.key];
      if (resolve(existing.srcPath) !== srcPath) {
        throw new Error(`Backup ledger conflict for key ${spec.key}: ${existing.srcPath} !== ${srcPath}`);
      }
      const existingBakSha = sha256File(backupFilePath);
      if (existingBakSha !== existing.originalSha256) {
        throw new Error(`Existing backup tampered for ${spec.key}`);
      }
      continue;
    }

    writeUtf8NoBomAtomic(backupFilePath, buf.toString("utf8"));
    const verifySha = sha256File(backupFilePath);
    if (verifySha !== originalSha256) {
      throw new Error(`Backup SHA256 mismatch for ${spec.key}: ${verifySha} !== ${originalSha256}`);
    }

    manifest.entries[spec.key] = {
      key: spec.key,
      srcPath,
      backupRelPath,
      originalSha256,
      originalBytes: buf.length,
      backedUpAt: new Date().toISOString(),
    };
  }

  manifest.updatedAt = new Date().toISOString();
  writeJsonNoBomAtomic(manifestPath, manifest);
  return { manifestPath, manifest };
}

/**
 * Apply Prerequisite A (P0): backup `cordis.patch.yml` & `package.json`,
 * replace `selectedDefault: dafish-team` -> `selectedDefault: super-agent-pm`.
 */
export function applyP0({
  profileDir = null,
  pluginDir = null,
  presetsDir = null,
  backupDir,
  targetDefault = "super-agent-pm",
}) {
  if (!backupDir) {
    throw new Error("--apply-p0 requires --backup-dir <dir>");
  }
  const paths = resolveTargets({ profileDir, pluginDir, presetsDir });

  // Pre-flight checks
  const preCheck = checkConfig({ profileDir, pluginDir, presetsDir });
  if (preCheck.status === "FAIL") {
    throw new Error(`Pre-flight check failed before --apply-p0: ${preCheck.errors.join("; ")}`);
  }
  if (!preCheck.agentPresets.superAgentPmReady && targetDefault === "super-agent-pm") {
    throw new Error(`Target preset directory not ready: ${join(paths.presetsDir, targetDefault)}`);
  }

  // Backup profile cordis.patch.yml + package.json
  const { manifestPath } = backupFilesIntoLedger(backupDir, [
    { key: "profile-cordis.patch.yml", srcPath: paths.profilePatchPath },
    { key: "profile-package.json", srcPath: paths.profilePackagePath },
  ]);

  const origBuf = readFileSync(paths.profilePatchPath);
  assertNoUtf8Bom(origBuf, paths.profilePatchPath);
  const origText = origBuf.toString("utf8");
  const eol = detectEol(origText);
  const lines = origText.split(/\r?\n/);
  const blocks = parseTopLevelBlocks(lines);
  const registryBlock = blocks.find((b) => b.id === "agent-preset-registry");
  if (!registryBlock) {
    throw new Error("Could not find top-level '- id: agent-preset-registry' block");
  }

  let matchIdx = -1;
  let matchCount = 0;
  for (let i = registryBlock.startLine + 1; i < registryBlock.endLine; i += 1) {
    if (/^\s*#/.test(lines[i])) continue;
    if (/^\s*selectedDefault:\s*/.test(lines[i])) {
      matchIdx = i;
      matchCount += 1;
    }
  }
  if (matchCount !== 1 || matchIdx === -1) {
    throw new Error(`Expected exactly 1 selectedDefault inside agent-preset-registry block, found ${matchCount}`);
  }

  const oldLine = lines[matchIdx];
  const newLine = oldLine.replace(/^(\s*selectedDefault:\s*)([^#]*?)(\s*(?:#.*)?)$/, `$1${targetDefault}$3`);
  lines[matchIdx] = newLine;
  const newText = lines.join(eol);

  // Post-edit validation BEFORE writing
  const postInspect = inspectProfilePatch(newText);
  if (postInspect.selectedDefaultCount !== 1 || postInspect.selectedDefault !== targetDefault) {
    throw new Error(
      `Post-edit validation failed: selectedDefaultCount=${postInspect.selectedDefaultCount}, value=${postInspect.selectedDefault}`,
    );
  }
  if (postInspect.bareSuperfishEntries.length > 0) {
    throw new Error("Post-edit validation failed: bare '- id: superfish' detected");
  }

  const newSha256 = writeUtf8NoBomAtomic(paths.profilePatchPath, newText);

  // Re-verify on disk
  const postCheck = checkConfig({ profileDir, pluginDir, presetsDir });
  if (postCheck.status === "FAIL") {
    throw new Error(`Post-write check failed: ${postCheck.errors.join("; ")}`);
  }
  if (postCheck.profilePatch.selectedDefault !== targetDefault) {
    throw new Error(`Post-write verification mismatch: expected ${targetDefault}, got ${postCheck.profilePatch.selectedDefault}`);
  }

  return {
    asOf: new Date().toISOString(),
    status: "PASS",
    profilePatchPath: paths.profilePatchPath,
    backupDir: resolve(backupDir),
    manifestPath,
    previousLine: oldLine.trim(),
    updatedLine: newLine.trim(),
    selectedDefault: postCheck.profilePatch.selectedDefault,
    newSha256,
  };
}

/**
 * Safely update `sharedMemoryInjection` in `dsh-superfish/cordis.patch.yml` (K0 / P1 switch).
 */
export function setInjectionMode({
  mode,
  pluginDir = null,
  profileDir = null,
  presetsDir = null,
  backupDir = null,
}) {
  if (!VALID_INJECTION_MODES.includes(mode)) {
    throw new Error(`Invalid injection mode ${JSON.stringify(mode)} (expected: ${VALID_INJECTION_MODES.join(" | ")})`);
  }
  const paths = resolveTargets({ profileDir, pluginDir, presetsDir });
  if (!existsSync(paths.pluginPatchPath)) {
    throw new Error(`Plugin cordis.patch.yml not found: ${paths.pluginPatchPath}`);
  }

  const origBuf = readFileSync(paths.pluginPatchPath);
  assertNoUtf8Bom(origBuf, paths.pluginPatchPath);
  const origText = origBuf.toString("utf8");
  const preInspect = inspectPluginPatch(origText);
  if (!preInspect.hasValidSuperfishEntry || preInspect.bareSuperfishEntries.length > 0) {
    throw new Error(
      `missing_superfish_name: refusing to modify ${paths.pluginPatchPath} without intact '- id: superfish' + 'name: dsh-superfish'`,
    );
  }
  if (preInspect.sharedMemoryInjectionCount !== 1) {
    throw new Error(
      `Expected exactly 1 sharedMemoryInjection line in ${paths.pluginPatchPath}, found ${preInspect.sharedMemoryInjectionCount}`,
    );
  }

  let manifestPath = null;
  if (backupDir) {
    const backed = backupFilesIntoLedger(backupDir, [
      { key: "plugin-cordis.patch.yml", srcPath: paths.pluginPatchPath },
    ]);
    manifestPath = backed.manifestPath;
  }

  const eol = detectEol(origText);
  const lines = origText.split(/\r?\n/);
  const idx = preInspect.sharedMemoryInjectionLine - 1;
  const oldLine = lines[idx];
  const newLine = oldLine.replace(
    /^(\s*sharedMemoryInjection:\s*)([^#]*?)(\s*(?:#.*)?)$/,
    `$1"${mode}"$3`,
  );
  lines[idx] = newLine;
  const newText = lines.join(eol);

  // Validate before writing
  const postInspect = inspectPluginPatch(newText);
  if (!postInspect.hasValidSuperfishEntry || postInspect.bareSuperfishEntries.length > 0) {
    throw new Error("Post-edit validation failed: lost '- id: superfish' + 'name: dsh-superfish' structure");
  }
  if (postInspect.sharedMemoryInjectionCount !== 1 || postInspect.sharedMemoryInjection !== mode) {
    throw new Error(
      `Post-edit validation failed: sharedMemoryInjection=${postInspect.sharedMemoryInjection} (expected ${mode})`,
    );
  }

  const newSha256 = writeUtf8NoBomAtomic(paths.pluginPatchPath, newText);
  return {
    asOf: new Date().toISOString(),
    status: "PASS",
    pluginPatchPath: paths.pluginPatchPath,
    backupDir: backupDir ? resolve(backupDir) : null,
    manifestPath,
    previousLine: oldLine.trim(),
    updatedLine: newLine.trim(),
    sharedMemoryInjection: mode,
    newSha256,
  };
}

/**
 * Roll back backed-up config files using `MANIFEST.sha256.json`.
 */
export function rollbackConfig({ backupDir }) {
  if (!backupDir) {
    throw new Error("--rollback requires --backup-dir <dir>");
  }
  const absBackupDir = resolve(backupDir);
  const manifestPath = join(absBackupDir, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    throw new Error(`Backup manifest not found: ${manifestPath}`);
  }

  const manifestBuf = readFileSync(manifestPath);
  assertNoUtf8Bom(manifestBuf, manifestPath);
  const manifest = JSON.parse(manifestBuf.toString("utf8"));
  const entries = Object.values(manifest.entries ?? {});
  if (entries.length === 0) {
    throw new Error(`Backup manifest contains 0 entries: ${manifestPath}`);
  }

  // Pre-verify ALL backup files before mutating any target
  for (const entry of entries) {
    const backupFilePath = join(absBackupDir, entry.backupRelPath);
    if (!existsSync(backupFilePath)) {
      throw new Error(`Rollback aborted: missing backup file ${backupFilePath}`);
    }
    const buf = readFileSync(backupFilePath);
    assertNoUtf8Bom(buf, backupFilePath);
    const sha = sha256Buffer(buf);
    if (sha !== entry.originalSha256) {
      throw new Error(
        `Rollback aborted: backup tampered for ${entry.key} (expected ${entry.originalSha256}, got ${sha})`,
      );
    }
  }

  const restored = [];
  for (const entry of entries) {
    const backupFilePath = join(absBackupDir, entry.backupRelPath);
    const buf = readFileSync(backupFilePath);
    const postSha = writeUtf8NoBomAtomic(entry.srcPath, buf.toString("utf8"));
    if (postSha !== entry.originalSha256) {
      throw new Error(`Rollback post-check SHA256 mismatch for ${entry.key}`);
    }
    restored.push({
      key: entry.key,
      srcPath: entry.srcPath,
      restoredSha256: postSha,
      bytes: buf.length,
    });
  }

  return {
    asOf: new Date().toISOString(),
    status: "PASS",
    backupDir: absBackupDir,
    restoredCount: restored.length,
    restored,
  };
}

// ---------------------------------------------------------------------------
// Built-in Self-Test & Mutation Proofs (in os.tmpdir())
// ---------------------------------------------------------------------------

export function runSelfTest() {
  const sandbox = mkdtempSync(join(tmpdir(), "sf-config-selftest-"));
  const profileDir = join(sandbox, "profiles", "desktop");
  const pluginDir = join(sandbox, "dsh-superfish");
  const presetsDir = join(sandbox, ".agent-presets");
  const backupDir = join(sandbox, "backup-p0");
  const checks = [];

  const assert = (cond, name, detail = "") => {
    if (!cond) throw new Error(`SELF-TEST FAILED [${name}]: ${detail}`);
    checks.push({ test: name, pass: true });
  };

  try {
    mkdirSync(profileDir, { recursive: true });
    mkdirSync(pluginDir, { recursive: true });
    for (const d of EXPECTED_PRESET_DIRS) {
      mkdirSync(join(presetsDir, d), { recursive: true });
    }

    const sampleProfilePatch = [
      "# Profile patch fixture with comments and !!js expression",
      "- id: agent-preset-registry",
      "  name: \"@deepseek-ai/dsh-agent-preset-registry\"",
      "  config:",
      "    default: standard",
      "    selectedDefault: dafish-team",
      "- id: dsh-hive",
      "  disabled: false",
      "  config:",
      "    roleToolTakeover: true",
      "- insert:",
      "    - id: mcp-sample",
      "      name: '@deepseek-ai/dsh-mcp-client'",
      "      config:",
      "        Authorization: !!js \"`Bearer ${process.env.TOKEN || ''}`\"",
      "# Comment mentioning `- id: superfish` must NOT trigger false positive",
      "",
    ].join("\n");

    const samplePkg = JSON.stringify({
      name: "dsh-profile-desktop",
      private: true,
      dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "dsh-superfish", "dsh-hive"] } },
    }, null, 2) + "\n";

    const samplePluginPatch = [
      "# SuperFish plugin patch",
      "- insert:",
      "    - id: superfish",
      "      name: dsh-superfish",
      "      config:",
      "        mode: unified",
      "        sharedMemoryInjection: \"off\"",
      "",
    ].join("\n");

    const profilePatchPath = join(profileDir, "cordis.patch.yml");
    const profilePkgPath = join(profileDir, "package.json");
    const pluginPatchPath = join(pluginDir, "cordis.patch.yml");

    writeUtf8NoBomAtomic(profilePatchPath, sampleProfilePatch);
    writeUtf8NoBomAtomic(profilePkgPath, samplePkg);
    writeUtf8NoBomAtomic(pluginPatchPath, samplePluginPatch);

    const origHashes = {
      profilePatch: sha256File(profilePatchPath),
      profilePkg: sha256File(profilePkgPath),
      pluginPatch: sha256File(pluginPatchPath),
    };

    // 1. --check on initial state (WARN due to selectedDefault=dafish-team, 0 errors)
    const c1 = checkConfig({ profileDir, pluginDir, presetsDir });
    assert(c1.errors.length === 0, "check_initial_zero_errors", c1.errors.join("; "));
    assert(c1.profilePatch.selectedDefault === "dafish-team", "check_reads_selected_default");
    assert(c1.profilePatch.hiveDisabled === false, "check_reads_hive_disabled");
    assert(c1.profilePatch.hiveRoleToolTakeover === true, "check_reads_hive_takeover");
    assert(c1.pluginPatch.sharedMemoryInjection === "off", "check_reads_injection_off");
    assert(c1.profilePatch.bareSuperfishEntries.length === 0, "check_ignores_commented_superfish");

    // 2. --apply-p0
    const p0Res = applyP0({ profileDir, pluginDir, presetsDir, backupDir });
    assert(p0Res.selectedDefault === "super-agent-pm", "apply_p0_sets_super_agent_pm");
    const updatedProfileText = readFileSync(profilePatchPath, "utf8");
    assert(updatedProfileText.includes("Authorization: !!js"), "apply_p0_preserves_js_tag");
    assert(!hasUtf8Bom(readFileSync(profilePatchPath)), "apply_p0_no_bom");
    assert(!hasUtf8Bom(readFileSync(join(backupDir, MANIFEST_FILENAME))), "apply_p0_manifest_no_bom");

    const c2 = checkConfig({ profileDir, pluginDir, presetsDir });
    assert(c2.status === "PASS", "check_after_p0_pass", JSON.stringify({ errors: c2.errors, warnings: c2.warnings }));

    // 3. --set-injection bot-only -> full -> off
    const inj1 = setInjectionMode({ mode: "bot-only", pluginDir, profileDir, presetsDir, backupDir });
    assert(inj1.sharedMemoryInjection === "bot-only", "set_injection_bot_only");
    const cDual = checkConfig({ profileDir, pluginDir, presetsDir });
    assert(
      cDual.warnings.some((w) => w.startsWith("prereq_c_dual_injection_active")),
      "check_warns_dual_injection",
    );

    setInjectionMode({ mode: "full", pluginDir, profileDir, presetsDir, backupDir });
    assert(checkConfig({ profileDir, pluginDir, presetsDir }).pluginPatch.sharedMemoryInjection === "full", "set_injection_full");
    setInjectionMode({ mode: "off", pluginDir, profileDir, presetsDir, backupDir });
    assert(checkConfig({ profileDir, pluginDir, presetsDir }).pluginPatch.sharedMemoryInjection === "off", "set_injection_off");

    // 4. MUTATION PROOF 1: UTF-8 BOM in profile cordis.patch.yml -> MUST FAIL
    const bomBuf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), readFileSync(profilePatchPath)]);
    writeFileSync(profilePatchPath, bomBuf);
    const mBom = checkConfig({ profileDir, pluginDir, presetsDir });
    assert(
      mBom.status === "FAIL" && mBom.errors.some((e) => e.includes("utf8_bom_detected")),
      "mutation_bom_in_profile_patch_fails",
    );

    // 5. MUTATION PROOF 2: Bare `- id: superfish` without `name:` in profile -> MUST FAIL
    writeUtf8NoBomAtomic(profilePatchPath, `${updatedProfileText}- id: superfish\n  disabled: false\n`);
    const mBareProfile = checkConfig({ profileDir, pluginDir, presetsDir });
    assert(
      mBareProfile.status === "FAIL" && mBareProfile.errors.some((e) => e.includes("bare_superfish_id_in_profile")),
      "mutation_bare_superfish_in_profile_fails",
    );

    // 6. MUTATION PROOF 3: Missing `name: dsh-superfish` in plugin cordis.patch.yml -> MUST FAIL
    const brokenPluginPatch = samplePluginPatch.replace(/^\s*name:\s*dsh-superfish\s*\n/m, "");
    writeUtf8NoBomAtomic(pluginPatchPath, brokenPluginPatch);
    const mBrokenPlugin = checkConfig({ profileDir, pluginDir, presetsDir });
    assert(
      mBrokenPlugin.status === "FAIL" && mBrokenPlugin.errors.some((e) => e.includes("missing_superfish_name")),
      "mutation_missing_superfish_name_in_plugin_fails",
    );
    let setInjBlocked = false;
    try {
      setInjectionMode({ mode: "bot-only", pluginDir, profileDir, presetsDir });
    } catch (err) {
      setInjBlocked = String(err).includes("missing_superfish_name");
    }
    assert(setInjBlocked, "mutation_set_injection_rejects_bare_superfish");

    // 7. MUTATION PROOF 4: UTF-8 BOM in package.json -> MUST FAIL
    writeFileSync(profilePkgPath, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(samplePkg, "utf8")]));
    const mBomPkg = checkConfig({ profileDir, pluginDir, presetsDir });
    assert(
      mBomPkg.status === "FAIL" && mBomPkg.errors.some((e) => e.includes("utf8_bom_detected")),
      "mutation_bom_in_package_json_fails",
    );

    // 8. MUTATION PROOF 5: Tampered backup file -> rollback MUST REFUSE
    const bakPatch = join(backupDir, "files", "profile-cordis.patch.yml");
    const savedBak = readFileSync(bakPatch);
    writeFileSync(bakPatch, Buffer.concat([savedBak, Buffer.from("#tamper\n", "utf8")]));
    let rbBlocked = false;
    try {
      rollbackConfig({ backupDir });
    } catch (err) {
      rbBlocked = String(err).includes("tampered");
    }
    writeFileSync(bakPatch, savedBak);
    assert(rbBlocked, "mutation_tampered_backup_blocks_rollback");

    // 9. Clean --rollback restores ALL 3 files byte-for-byte
    const rb = rollbackConfig({ backupDir });
    assert(rb.restoredCount === 3, "rollback_restores_all_3_files", `got ${rb.restoredCount}`);
    assert(sha256File(profilePatchPath) === origHashes.profilePatch, "rollback_profile_patch_exact");
    assert(sha256File(profilePkgPath) === origHashes.profilePkg, "rollback_profile_pkg_exact");
    assert(sha256File(pluginPatchPath) === origHashes.pluginPatch, "rollback_plugin_patch_exact");

    const cFinal = checkConfig({ profileDir, pluginDir, presetsDir });
    assert(cFinal.errors.length === 0 && cFinal.profilePatch.selectedDefault === "dafish-team", "rollback_state_verified");

    return {
      status: "PASS",
      runtime: process.version,
      checksPassed: checks.length,
      checks,
    };
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// CLI Entrypoint
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    mode: null,
    profileDir: null,
    pluginDir: null,
    presetsDir: null,
    backupDir: null,
    injectionMode: null,
    targetDefault: "super-agent-pm",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") opts.mode = "check";
    else if (arg === "--apply-p0") opts.mode = "apply-p0";
    else if (arg === "--set-injection") {
      opts.mode = "set-injection";
      opts.injectionMode = argv[++i];
    } else if (arg === "--rollback") opts.mode = "rollback";
    else if (arg === "--self-test") opts.mode = "self-test";
    else if (arg === "--profile-dir") opts.profileDir = argv[++i];
    else if (arg === "--plugin-dir") opts.pluginDir = argv[++i];
    else if (arg === "--presets-dir") opts.presetsDir = argv[++i];
    else if (arg === "--backup-dir") opts.backupDir = argv[++i];
    else if (arg === "--target-default") opts.targetDefault = argv[++i];
    else if (arg === "--help" || arg === "-h") opts.mode = "help";
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
}

if (isMainModule()) {
  try {
    const opts = parseArgs(process.argv.slice(2));

    if (!opts.mode || opts.mode === "help") {
      console.log(
        "Usage:\n"
        + "  node scripts/prepare-hive-retire-config.mjs --check [--profile-dir <dir>] [--plugin-dir <dir>] [--presets-dir <dir>]\n"
        + "  node scripts/prepare-hive-retire-config.mjs --apply-p0 --backup-dir <dir> [--profile-dir <dir>] [--plugin-dir <dir>]\n"
        + "  node scripts/prepare-hive-retire-config.mjs --set-injection <off|bot-only|full> [--plugin-dir <dir>] [--backup-dir <dir>]\n"
        + "  node scripts/prepare-hive-retire-config.mjs --rollback --backup-dir <dir>\n"
        + "  node scripts/prepare-hive-retire-config.mjs --self-test",
      );
      process.exit(opts.mode === "help" ? 0 : 2);
    }

    if (opts.mode === "self-test") {
      const res = runSelfTest();
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    }

    if (opts.mode === "check") {
      const res = checkConfig({
        profileDir: opts.profileDir,
        pluginDir: opts.pluginDir,
        presetsDir: opts.presetsDir,
      });
      console.log(JSON.stringify(res, null, 2));
      process.exit(res.status === "FAIL" ? 1 : 0);
    }

    if (opts.mode === "apply-p0") {
      const res = applyP0({
        profileDir: opts.profileDir,
        pluginDir: opts.pluginDir,
        presetsDir: opts.presetsDir,
        backupDir: opts.backupDir,
        targetDefault: opts.targetDefault,
      });
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    }

    if (opts.mode === "set-injection") {
      const res = setInjectionMode({
        mode: opts.injectionMode,
        pluginDir: opts.pluginDir,
        profileDir: opts.profileDir,
        presetsDir: opts.presetsDir,
        backupDir: opts.backupDir,
      });
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    }

    if (opts.mode === "rollback") {
      const res = rollbackConfig({ backupDir: opts.backupDir });
      console.log(JSON.stringify(res, null, 2));
      process.exit(0);
    }
  } catch (err) {
    console.error(JSON.stringify({
      status: "FAIL",
      error: err instanceof Error ? err.message : String(err),
    }, null, 2));
    process.exit(1);
  }
}
