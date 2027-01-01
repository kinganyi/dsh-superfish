#!/usr/bin/env node
/**
 * DSH 0.3.0-rc.4 Host Upgrade Contract Checker (`scripts/host-upgrade-check.mjs`).
 *
 * Three-state logic: `ok` | `missing` | `unknown`.
 * Rule: `unknown` is NEVER a pass — any P0 entry that is not `ok` exits 1.
 * Includes `--self-test` proving every single entry fails red when mutated and recovers green.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, parseCliArgs } from "./lib/cli.mjs";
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

function bracedBlockAfter(text, headerRe) {
  const m = headerRe.exec(text);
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

export function classBodyOf(text, container) {
  return bracedBlockAfter(
    text,
    new RegExp(`(?:^|\\n)(?:export\\s+)?(?:abstract\\s+)?class\\s+${container}\\b`),
  );
}

export function interfaceBodyOf(text, container) {
  return bracedBlockAfter(
    text,
    new RegExp(`(?:^|\\n)(?:export\\s+)?interface\\s+${container}\\b`),
  );
}

export function functionBlockOf(text, fnName) {
  return bracedBlockAfter(
    text,
    new RegExp(`(?:^|\\n)(?:export\\s+)?(?:async\\s+)?function\\s+${fnName}\\s*(?:<[^>]*>)?\\s*\\([^)]*\\)`),
  );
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
  if (entry.kind === "class-member") {
    const scoped = classBodyOf(text, entry.container);
    if (!scoped) return false;
    const hasMember = names.some((n) => memberPattern(n).test(scoped.body));
    if (!hasMember) return false;
    if (typeof entry.signaturePattern === "string" && entry.signaturePattern.length > 0) {
      return new RegExp(entry.signaturePattern, "m").test(scoped.body);
    }
    return true;
  }
  if (entry.kind === "function-contract") {
    const fn = functionBlockOf(text, entry.member);
    if (!fn) return false;
    const patterns = Array.isArray(entry.bodyPatterns) ? entry.bodyPatterns : [];
    return patterns.every((p) => new RegExp(p, "m").test(fn.body));
  }
  if (entry.kind === "interface-member") {
    const scoped = interfaceBodyOf(text, entry.container);
    if (!scoped) return false;
    return new RegExp(entry.pattern, "m").test(scoped.body);
  }
  if (entry.kind === "source-pattern") {
    return new RegExp(entry.pattern, "m").test(text);
  }
  return false;
}

export function mutateCases(entry, text) {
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
    return [{ label: `${entry.id}#service`, text: out, replaced }];
  }
  if (entry.kind === "class-member") {
    const scoped = classBodyOf(text, entry.container);
    if (!scoped) return [{ label: `${entry.id}#member`, text, replaced: 0 }];
    const cases = [];
    let body = scoped.body;
    let replaced = 0;
    for (const n of names) {
      body = body.replace(new RegExp(`(^|[^A-Za-z0-9_$])${n}(\\s*[<(])`, "g"), (_all, head, tail) => {
        replaced += 1;
        return `${head}${SENTINEL}${tail}`;
      });
    }
    cases.push({
      label: `${entry.id}#member`,
      text: text.slice(0, scoped.start) + body + text.slice(scoped.end),
      replaced,
    });
    if (typeof entry.signaturePattern === "string" && entry.signaturePattern.length > 0) {
      let sigReplaced = 0;
      const sigBody = scoped.body.replace(new RegExp(entry.signaturePattern, "gm"), () => {
        sigReplaced += 1;
        return `${entry.member}(/* ${SENTINEL} */)`;
      });
      cases.push({
        label: `${entry.id}#signature`,
        text: text.slice(0, scoped.start) + sigBody + text.slice(scoped.end),
        replaced: sigReplaced,
      });
    }
    return cases;
  }
  if (entry.kind === "function-contract") {
    const fn = functionBlockOf(text, entry.member);
    if (!fn) return [{ label: `${entry.id}#fn`, text, replaced: 0 }];
    const cases = [];
    let fnNameReplaced = 0;
    const renamedText = text.replace(
      new RegExp(`((?:export\\s+)?(?:async\\s+)?function\\s+)${entry.member}(\\s*[<(])`, "g"),
      (_all, head, tail) => {
        fnNameReplaced += 1;
        return `${head}${SENTINEL}${tail}`;
      },
    );
    cases.push({ label: `${entry.id}#fnName`, text: renamedText, replaced: fnNameReplaced });
    const patterns = Array.isArray(entry.bodyPatterns) ? entry.bodyPatterns : [];
    for (let idx = 0; idx < patterns.length; idx += 1) {
      let pReplaced = 0;
      const bodyMutated = fn.body.replace(new RegExp(patterns[idx], "gm"), () => {
        pReplaced += 1;
        return SENTINEL;
      });
      cases.push({
        label: `${entry.id}#bodyPattern[${idx}]`,
        text: text.slice(0, fn.start) + bodyMutated + text.slice(fn.end),
        replaced: pReplaced,
      });
    }
    return cases;
  }
  if (entry.kind === "interface-member") {
    const scoped = interfaceBodyOf(text, entry.container);
    if (!scoped) return [{ label: `${entry.id}#field`, text, replaced: 0 }];
    let replaced = 0;
    const body = scoped.body.replace(new RegExp(entry.pattern, "gm"), () => {
      replaced += 1;
      return `readonly ${SENTINEL}: unknown`;
    });
    return [{
      label: `${entry.id}#field`,
      text: text.slice(0, scoped.start) + body + text.slice(scoped.end),
      replaced,
    }];
  }
  if (entry.kind === "source-pattern") {
    let replaced = 0;
    const out = text.replace(new RegExp(entry.pattern, "gm"), () => {
      replaced += 1;
      return SENTINEL;
    });
    return [{ label: `${entry.id}#pattern`, text: out, replaced }];
  }
  return [{ label: `${entry.id}#unknown`, text, replaced: 0 }];
}

export function mutate(entry, text) {
  return mutateCases(entry, text)[0];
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
  if (entry.kind === "interface-member" && interfaceBodyOf(text, entry.container) === null) {
    return { ...base, state: "unknown", detail: `Container interface ${entry.container} not found` };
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

  // 3. Every single entry (and every signature/bodyPattern sub-mutation) must turn missing
  let totalMutationsCaught = 0;
  for (const entry of contract.entries) {
    const raw = read(entry.evidenceFile);
    if (!raw) {
      failures.push(`cannot read ${entry.evidenceFile} for mutation`);
      continue;
    }
    const cases = mutateCases(entry, raw);
    for (const mutated of cases) {
      if (mutated.replaced < 1) {
        failures.push(`mutation replaced 0 sites for ${mutated.label}`);
        continue;
      }
      const res = evaluate(entry, (f) => (f === entry.evidenceFile ? mutated.text : read(f)));
      if (res.state !== "missing") {
        failures.push(`mutation did not fail ${mutated.label}: got ${res.state}`);
      } else {
        totalMutationsCaught += 1;
      }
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
      mutationsCaught: totalMutationsCaught,
      unknownFailClosed: true,
    }),
  );
  process.exit(0);
}

// CLI entry
const CLI_SPEC = {
  root: { type: "string" },
  "self-test": { type: "boolean" },
  json: { type: "boolean" },
};

if (isMainModule(import.meta.url)) {
  const parsed = parseCliArgs(process.argv.slice(2), CLI_SPEC);
  if (!parsed.ok) {
    console.error(`host-upgrade-check: ${parsed.error.message}`);
    process.exit(1);
  }
  const explicitRoot = parsed.values.root;
  const resolved = resolveDshSourceRoot(explicitRoot);
  const contract = loadContract();

  if (typeof explicitRoot === "string" && !resolved) {
    console.error(`host-upgrade-check: --root path not found: ${explicitRoot}`);
    process.exit(1);
  }

  if (parsed.values["self-test"]) {
    if (!resolved) {
      console.error("host-upgrade-check --self-test: DSH source root not found");
      process.exit(1);
    }
    runSelfTest(contract, resolved.root);
  }

  const read = readerOf(resolved?.root ?? null);
  const results = contract.entries.map((e) => evaluate(e, read));
  const decision = decide(results);

  if (parsed.values.json) {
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
