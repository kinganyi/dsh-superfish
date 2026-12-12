#!/usr/bin/env node
/**
 * DSH 0.3.0-alpha.1 Host Upgrade Contract Checker (`scripts/host-upgrade-check.mjs`).
 *
 * Three-state logic: `ok` | `missing` | `unknown`.
 * Rule: `unknown` is NEVER a pass — any P0 entry that is not `ok` exits 1.
 * Includes `--self-test` proving every single entry fails red when mutated and recovers green.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDshSourceRoot } from "./toolchain.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const CONTRACT_PATH = join(HERE, "host-upgrade-contract.json");
const SENTINEL = "__mutated_nonexistent_symbol__";

export function loadContract() {
  return JSON.parse(readFileSync(CONTRACT_PATH, "utf8"));
}

export function readerOf(root) {
  return (file) => {
    if (!root) return null;
    const p = join(root, file);
    if (!existsSync(p)) return null;
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  };
}

export function classBodyOf(text, container) {
  const decl = new RegExp(`(?:^|\\n)(?:export\\s+)?(?:abstract\\s+)?class\\s+${container}\\b`);
  const m = decl.exec(text);
  if (!m) return null;
  const start = text.indexOf("{", m.index + m[0].length);
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { body: text.slice(start, i + 1), start, end: i + 1 };
    }
  }
  return null;
}

export function serviceSiteOf(text, name) {
  return new RegExp(`super\\(\\s*[A-Za-z_$][\\w$]*\\s*,\\s*['"]${name}['"]\\s*[,)]`).test(text);
}

export function memberPattern(member) {
  return new RegExp(`(^|[^A-Za-z0-9_$])${member}(\\s*[<(])`, "m");
}

export function preciseMatch(entry, text) {
  const names = Array.isArray(entry.aliases) && entry.aliases.length > 0 ? entry.aliases : [entry.member];
  if (entry.kind === "service") return names.some((n) => serviceSiteOf(text, n));
  const scoped = classBodyOf(text, entry.container);
  if (!scoped) return false;
  return names.some((n) => memberPattern(n).test(scoped.body));
}

export function mutate(entry, text) {
  const names = Array.isArray(entry.aliases) && entry.aliases.length > 0 ? entry.aliases : [entry.member];
  if (entry.kind === "service") {
    let replaced = 0;
    let out = text;
    for (const n of names) {
      out = out.replace(
        new RegExp(`(super\\(\\s*[A-Za-z_$][\\w$]*\\s*,\\s*)['"]${n}['"](\\s*[,)])`, "g"),
        (_all, head, tail) => {
          replaced += 1;
          return `${head}'${SENTINEL}'${tail}`;
        },
      );
    }
    return { text: out, replaced };
  }
  const scoped = classBodyOf(text, entry.container);
  if (!scoped) return { text, replaced: 0 };
  let body = scoped.body;
  let replaced = 0;
  for (const n of names) {
    body = body.replace(new RegExp(`(^|[^A-Za-z0-9_$])${n}(\\s*[<(])`, "g"), (_all, head, tail) => {
      replaced += 1;
      return `${head}${SENTINEL}${tail}`;
    });
  }
  return { text: text.slice(0, scoped.start) + body + text.slice(scoped.end), replaced };
}

export function evaluate(entry, read) {
  const base = { id: entry.id, level: entry.level, evidenceFile: entry.evidenceFile };
  const text = read(entry.evidenceFile);
  if (text === null) {
    return { ...base, state: "unknown", detail: `Missing evidence file: ${entry.evidenceFile}` };
  }
  if (entry.kind === "class-member" && classBodyOf(text, entry.container) === null) {
    return { ...base, state: "unknown", detail: `Container class ${entry.container} not found` };
  }
  if (preciseMatch(entry, text)) {
    return { ...base, state: "ok", detail: `${entry.id} verified` };
  }
  return { ...base, state: "missing", detail: `Symbol not found for ${entry.id}` };
}

export function decide(results) {
  const p0 = results.filter((r) => r.level === "P0" && r.state !== "ok").map((r) => r.id);
  const p1 = results.filter((r) => r.level === "P1" && r.state !== "ok").map((r) => r.id);
  const unknowns = results.filter((r) => r.state === "unknown").map((r) => r.id);
  return { exitCode: p0.length > 0 ? 1 : 0, p0, p1, unknowns };
}

function runSelfTest(contract, root) {
  const read = readerOf(root);
  const failures = [];

  // 1. Control group: all entries must be ok
  const baseResults = contract.entries.map((e) => evaluate(e, read));
  const baseDec = decide(baseResults);
  if (baseDec.exitCode !== 0 || baseResults.some((r) => r.state !== "ok")) {
    failures.push(`control group failed: ${JSON.stringify(baseResults.filter((r) => r.state !== "ok"))}`);
  }

  // 2. Unknown must produce exitCode === 1
  const emptyResults = contract.entries.map((e) => evaluate(e, () => null));
  const emptyDec = decide(emptyResults);
  if (emptyDec.exitCode !== 1 || emptyDec.unknowns.length !== contract.entries.length) {
    failures.push("unknown-must-fail check did not return exitCode=1");
  }

  // 3. Every single entry mutated must turn missing
  for (const entry of contract.entries) {
    const raw = read(entry.evidenceFile);
    if (!raw) {
      failures.push(`cannot read ${entry.evidenceFile} for mutation`);
      continue;
    }
    const mutated = mutate(entry, raw);
    if (mutated.replaced < 1) {
      failures.push(`mutation replaced 0 sites for ${entry.id}`);
      continue;
    }
    const res = evaluate(entry, (f) => (f === entry.evidenceFile ? mutated.text : read(f)));
    if (res.state !== "missing") {
      failures.push(`mutation did not fail ${entry.id}: got ${res.state}`);
    }
  }

  if (failures.length > 0) {
    console.error(JSON.stringify({ selfTest: "FAIL", failures }, null, 2));
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      selfTest: "PASS",
      entriesVerified: contract.entries.length,
      mutationsCaught: contract.entries.length,
      unknownFailClosed: true,
    }),
  );
  process.exit(0);
}

// CLI entry
const isMain = process.argv[1] && fileURLToPath(import.meta.url).toLowerCase() === process.argv[1].toLowerCase();
if (isMain) {
  const args = process.argv.slice(2);
  const rootFlagIdx = args.indexOf("--root");
  const explicitRoot = rootFlagIdx >= 0 ? args[rootFlagIdx + 1] : undefined;
  const resolved = resolveDshSourceRoot(explicitRoot);
  const contract = loadContract();

  if (args.includes("--self-test")) {
    if (!resolved) {
      console.error("host-upgrade-check --self-test: DSH source root not found");
      process.exit(1);
    }
    runSelfTest(contract, resolved.root);
  }

  const read = readerOf(resolved?.root ?? null);
  const results = contract.entries.map((e) => evaluate(e, read));
  const decision = decide(results);

  if (args.includes("--json")) {
    console.log(JSON.stringify({ root: resolved, hostChecked: contract.hostChecked, results, decision }, null, 2));
  } else {
    console.log(`[host-upgrade-check] target=${contract.hostChecked} root=${resolved ? `${resolved.root} (${resolved.how})` : "NOT FOUND"}`);
    for (const r of results) {
      const icon = r.state === "ok" ? "✓" : r.state === "missing" ? "✗" : "?";
      console.log(`  ${icon} [${r.level}] ${r.id}: ${r.detail}`);
    }
    console.log(`Summary: ok=${results.filter((r) => r.state === "ok").length}/${results.length}, P0_fail=${decision.p0.length}, P1_warn=${decision.p1.length}`);
  }
  process.exit(decision.exitCode);
}
