#!/usr/bin/env node
/**
 * 3.0 UI capability retention gate (`scripts/verify-3.0-ui-capabilities.mjs`).
 *
 * Modes:
 *   (default)   manifest integrity (56 entries: M01–M36 + C01–C20) + no unregistered
 *               `data-sf-cap` attribute in src/client. Prints honest coverage.
 *   --strict    additionally requires every ALL_DATA_SF_CAP_IDS value to be present as a
 *               static data-sf-cap attribute in src/client. (Wave 5 target; red till filled)
 *   --self-test mutation proof in a fs.mkdtempSync sandbox: delete one M id from the
 *               manifest → integrity must fail naming it; corrupt one source data-sf-cap
 *               to an unregistered spelling → must fail; --strict with 3 attributes
 *               removed → must fail naming the exact 3 ids; clean baseline → green.
 *   退役豁免   条目显式声明 `retiredByOwner: true` 时 capIds 可为空（owner 拍板下线前端入口，
 *               56 条编号仍保留），且不计入 --strict 的在用能力白名单；未声明退役的空
 *               capIds 或 retiredByOwner 非布尔 true 时仍然报错（self-test 变异自证）。
 *
 * Exit code 0 = pass, 1 = gate fail (or self-test failure).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const REPO_ROOT = resolve(dirname(SCRIPT_PATH), "..");
export const MANIFEST_PATH_REL = "src/client/platform/ui-capability-manifest.ts";
export const CLIENT_SCAN_DIR_REL = "src/client";

const M_IDS = Array.from({ length: 36 }, (_, index) => `M${String(index + 1).padStart(2, "0")}`);
const C_IDS = Array.from({ length: 20 }, (_, index) => `C${String(index + 1).padStart(2, "0")}`);
export const EXPECTED_IDS = [...M_IDS, ...C_IDS];

const CAP_ATTR_RE = /data-sf-cap\s*=\s*(?:"([^"\n]+)"|'([^'\n]+)'|\{\s*(?:"([^"\n]+)"|'([^'\n]+)'|`([^`$\n]+)`)\s*\})/g;

function listFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listFiles(full, out);
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

/** Validate the manifest array shape without touching source files. */
export function validateCapabilityManifest(entries) {
  const errors = [];
  if (!Array.isArray(entries)) {
    return { ok: false, errors: ["UI_CAPABILITY_MANIFEST 不是数组"], missingIds: [], extraIds: [], duplicateIds: [], entryCount: 0 };
  }
  if (entries.length !== 56) errors.push(`清单条数应为 56，实际 ${entries.length}`);

  const seen = new Map();
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const label = entry && typeof entry === "object" && typeof entry.id === "string" ? entry.id : `#${index}`;
    if (!entry || typeof entry !== "object") {
      errors.push(`${label} 不是对象`);
      continue;
    }
    for (const field of ["id", "domain", "titleZh", "targetNote"]) {
      if (typeof entry[field] !== "string" || entry[field].trim().length === 0) errors.push(`${label} 缺少必填字段 ${field}`);
    }
    if (!Array.isArray(entry.capIds)) {
      errors.push(`${label} capIds 为空`);
    } else if (entry.capIds.length === 0) {
      // Owner-retired entries keep their id in the 56-entry manifest but carry no live capability id.
      if (entry.retiredByOwner !== true) errors.push(`${label} capIds 为空`);
    } else {
      if (entry.capIds.some((capId) => typeof capId !== "string" || capId.trim().length === 0)) errors.push(`${label} capIds 有空白项`);
      if (new Set(entry.capIds).size !== entry.capIds.length) errors.push(`${label} capIds 内有重复`);
    }
    if (!Array.isArray(entry.containers) || entry.containers.length === 0 || entry.containers.some((item) => typeof item !== "string" || item.trim().length === 0)) {
      errors.push(`${label} containers 缺失`);
    }
    if (typeof entry.id === "string") seen.set(entry.id, (seen.get(entry.id) ?? 0) + 1);
  }

  const missingIds = EXPECTED_IDS.filter((id) => !seen.has(id));
  const extraIds = [...seen.keys()].filter((id) => !EXPECTED_IDS.includes(id));
  const duplicateIds = [...seen.entries()].filter(([, count]) => count > 1).map(([id]) => id);
  if (missingIds.length > 0) errors.push(`缺失编号：${missingIds.join(", ")}`);
  if (extraIds.length > 0) errors.push(`未知编号：${extraIds.join(", ")}`);
  if (duplicateIds.length > 0) errors.push(`重复编号：${duplicateIds.join(", ")}`);
  for (const id of M_IDS) if (!seen.has(id)) errors.push(`M 编号不连续缺失：${id}`);
  for (const id of C_IDS) if (!seen.has(id)) errors.push(`C 编号缺失：${id}`);

  return { ok: errors.length === 0, errors, missingIds, extraIds, duplicateIds, entryCount: entries.length };
}

/** Drop JS comments before the attribute scan (a comment is not a real capability mark). */
function stripCommentsForScan(text) {
  let out = "";
  let i = 0;
  let quote = "";
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\") {
        out += next ?? "";
        i += 2;
        continue;
      }
      if (ch === quote) quote = "";
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Scan src/client .ts/.tsx text for static data-sf-cap attribute values. */
export function scanClientSources(clientDir) {
  const found = new Set();
  const issues = [];
  for (const file of listFiles(clientDir)) {
    const text = stripCommentsForScan(readFileSync(file, "utf8"));
    let parsed = 0;
    CAP_ATTR_RE.lastIndex = 0;
    let match;
    while ((match = CAP_ATTR_RE.exec(text)) !== null) {
      const value = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "").trim();
      if (value) {
        found.add(value);
        parsed += 1;
      }
    }
    const occurrences = (text.match(/data-sf-cap\b/g) ?? []).length;
    if (occurrences > parsed) issues.push(`${relative(clientDir, file)} 有 ${occurrences - parsed} 处无法解析的 data-sf-cap 写法`);
  }
  return { found: [...found].sort(), issues };
}

export function evaluateCapabilityGate(entries, clientDir, strict = false) {
  const validation = validateCapabilityManifest(entries);
  const scan = scanClientSources(clientDir);
  const allowed = new Set(Array.isArray(entries) ? entries.flatMap((entry) => (Array.isArray(entry?.capIds) ? entry.capIds : [])) : []);
  const unregistered = scan.found.filter((id) => !allowed.has(id));
  const missing = [...allowed].filter((id) => !scan.found.includes(id)).sort();
  const covered = [...allowed].filter((id) => scan.found.includes(id)).length;
  const total = allowed.size;
  const ok = validation.ok && scan.issues.length === 0 && unregistered.length === 0 && (!strict || missing.length === 0);
  return { ok, validation, scan, allowed, unregistered, missing, covered, total };
}

async function importManifest(manifestPath) {
  try {
    const mod = await import(`${pathToFileURL(manifestPath).href}?t=${Date.now()}`);
    if (!Array.isArray(mod.UI_CAPABILITY_MANIFEST)) throw new Error("UI_CAPABILITY_MANIFEST 未导出数组");
    return mod;
  } catch (error) {
    console.error(`[manifest] 加载失败 ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function printValidation(validation) {
  if (validation.ok) {
    console.log(`[manifest] PASS：56 条（M01–M36 全 36 条 + C01–C20 全 20 条）`);
    return;
  }
  console.error(`[manifest] FAIL：${validation.errors.length} 个问题`);
  for (const line of validation.errors) console.error(`  - ${line}`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    const ok = await runSelfTest();
    process.exit(ok ? 0 : 1);
  }

  const strict = args.includes("--strict");
  const rootArg = args.indexOf("--root");
  const root = rootArg >= 0 && args[rootArg + 1] ? resolve(args[rootArg + 1]) : REPO_ROOT;
  const manifestPath = join(root, MANIFEST_PATH_REL);
  const mod = await importManifest(manifestPath);
  if (!mod) process.exit(1);

  const entries = mod.UI_CAPABILITY_MANIFEST;
  const validation = validateCapabilityManifest(entries);
  printValidation(validation);

  const clientDir = join(root, CLIENT_SCAN_DIR_REL);
  const gate = evaluateCapabilityGate(entries, clientDir, strict);
  if (gate.scan.issues.length > 0) {
    for (const issue of gate.scan.issues) console.error(`[scan] ${issue}`);
  }
  console.log(`[coverage] 已挂 ${gate.covered} / 应挂 ${gate.total} 个（${gate.total === 0 ? 0 : ((gate.covered / gate.total) * 100).toFixed(1)}%）`);

  if (!validation.ok) process.exit(1);
  if (gate.unregistered.length > 0) {
    console.error(`[gate] FAIL 未登记的 data-sf-cap：${gate.unregistered.join(", ")}`);
    process.exit(1);
  }
  if (gate.scan.issues.length > 0) process.exit(1);
  if (strict && gate.missing.length > 0) {
    console.error(`[strict] FAIL 缺失 ${gate.missing.length} 个 data-sf-cap：${gate.missing.join(", ")}`);
    process.exit(1);
  }
  if (strict) console.log(`[strict] PASS：${gate.total}/${gate.total} 已挂`);
  console.log(`[gate] PASS（${strict ? "严格" : "默认"}模式）`);
  process.exit(0);
}

function makeAllCapsSource(ids) {
  return ids.map((id) => `<button type="button" data-sf-cap="${id}">${id}</button>`).join("\n") + "\n";
}

async function runSelfTest() {
  const failures = [];
  let tmp = "";
  try {
    const mod = await importManifest(join(REPO_ROOT, MANIFEST_PATH_REL));
    if (!mod) throw new Error("无法加载真实 manifest");
    const entries = mod.UI_CAPABILITY_MANIFEST;
    const allIds = Array.isArray(mod.ALL_DATA_SF_CAP_IDS) ? mod.ALL_DATA_SF_CAP_IDS : [...new Set(entries.flatMap((entry) => entry.capIds))];

    // 1) Remove one M id from the manifest → integrity must fail and name the exact missing id.
    const removed = entries.filter((entry) => entry.id !== "M07");
    const v1 = validateCapabilityManifest(removed);
    if (v1.ok || !v1.missingIds.includes("M07") || !v1.errors.some((line) => line.includes("M07"))) {
      failures.push("self-test 1：删掉 M07 后清单完整性未报出缺失 M07");
    } else {
      console.log("[self-test] 1. manifest 删 M07 → 完整性失败并报出 M07：PASS");
    }

    // 1b) Empty capIds without an explicit owner-retirement flag must still fail loudly.
    const emptied = entries.map((entry) => entry.id === "M07" ? { ...entry, capIds: [] } : entry);
    const vEmpty = validateCapabilityManifest(emptied);
    if (vEmpty.ok || !vEmpty.errors.some((line) => line.includes("M07") && line.includes("capIds 为空"))) {
      failures.push("self-test 1b：未声明 owner 退役的空 capIds 未报错");
    } else {
      console.log("[self-test] 1b. 未声明 owner 退役的空 capIds → 完整性失败并报出 M07：PASS");
    }

    // 1c) A non-boolean truthy retiredByOwner value must not unlock the exemption.
    const fakeRetired = entries.map((entry) => entry.id === "M07" ? { ...entry, capIds: [], retiredByOwner: "yes" } : entry);
    const vFake = validateCapabilityManifest(fakeRetired);
    if (vFake.ok || !vFake.errors.some((line) => line.includes("M07") && line.includes("capIds 为空"))) {
      failures.push("self-test 1c：retiredByOwner 非布尔 true 仍被放行");
    } else {
      console.log("[self-test] 1c. retiredByOwner 非布尔 true 仍拒绝空 capIds：PASS");
    }

    // Build a clean baseline sandbox source tree that carries every allowed data-sf-cap.
    tmp = mkdtempSync(join(tmpdir(), "sf3-ui-cap-selftest-"));
    const clientDir = join(tmp, "src", "client");
    mkdirSync(clientDir, { recursive: true });
    const sourceFile = join(clientDir, "all-caps.tsx");
    writeFileSync(sourceFile, makeAllCapsSource(allIds), "utf8");

    const baseGate = evaluateCapabilityGate(entries, clientDir, true);
    if (!baseGate.ok || baseGate.covered !== baseGate.total || baseGate.missing.length !== 0) {
      failures.push("self-test 0：干净基线未通过");
    } else {
      console.log("[self-test] 0. 干净基线（默认+严格）通过：PASS");
    }

    // 2) Change one data-sf-cap value to an unregistered spelling → must fail as unregistered.
    const firstId = allIds[0];
    const corruptedText = makeAllCapsSource(allIds).replace(`data-sf-cap="${firstId}"`, `data-sf-cap="${firstId}-typo"`);
    writeFileSync(sourceFile, corruptedText, "utf8");
    const typoGate = evaluateCapabilityGate(entries, clientDir, false);
    if (typoGate.ok || !typoGate.unregistered.includes(`${firstId}-typo`)) {
      failures.push("self-test 2：未登记拼写未被门禁抓到");
    } else {
      console.log(`[self-test] 2. 未登记拼写 ${firstId}-typo → 门禁失败并报出：PASS`);
    }

    // 3) --strict with 3 present data-sf-cap attributes removed → must fail and name all three.
    const removedIds = [allIds[0], allIds[30], allIds[allIds.length - 1]];
    const missingText = makeAllCapsSource(allIds)
      .split("\n")
      .filter((line) => !removedIds.some((id) => line.includes(`data-sf-cap="${id}"`)))
      .join("\n");
    writeFileSync(sourceFile, missingText, "utf8");
    const strictGate = evaluateCapabilityGate(entries, clientDir, true);
    const named = removedIds.every((id) => strictGate.missing.includes(id)) && strictGate.missing.length === 3;
    if (strictGate.ok || !named) {
      failures.push(`self-test 3：严格模式未准确列出被删的 3 个 ID（实际 missing=${strictGate.missing.join(",")}）`);
    } else {
      console.log(`[self-test] 3. 严格模式删 3 个已挂属性 → 失败并准确列出 ${removedIds.join(", ")}：PASS`);
    }

    // Restore clean baseline → strict must be green again.
    writeFileSync(sourceFile, makeAllCapsSource(allIds), "utf8");
    const restored = evaluateCapabilityGate(entries, clientDir, true);
    if (!restored.ok) failures.push("self-test 4：恢复干净基线后未回到通过");
    else console.log("[self-test] 4. 恢复干净基线 → 通过：PASS");
  } catch (error) {
    failures.push(`self-test 异常：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (tmp) {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        // Temp cleanup is best-effort.
      }
    }
  }

  if (failures.length > 0) {
    for (const line of failures) console.error(`[self-test] FAIL ${line}`);
    console.error("[self-test] FAIL");
    return false;
  }
  console.log("[self-test] PASS");
  return true;
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === resolve(SCRIPT_PATH).toLowerCase()) {
  await main();
}
