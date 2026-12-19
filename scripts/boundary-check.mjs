#!/usr/bin/env node
/**
 * 5-Layer Architecture & Security Boundary Gate (`scripts/boundary-check.mjs`).
 *
 * Enforces hard invariants across `src/**`:
 *  1. `src/domain/**`: zero imports from `@deepseek-ai/*`, `node:sqlite`, `node:http`,
 *     `react`, `../host/*`, `../client/*`, `../app/*`.
 *  2. `src/storage/**`: zero imports from `@deepseek-ai/*`, `react`, `../host/*`, `../client/*`.
 *  3. Single `node:sqlite` entry: ONLY `src/storage/sqlite-engine.ts` may import `node:sqlite`.
 *  4. `src/client/**`: zero imports from `node:*`, `../storage/*`, `../host/*`,
 *     `@deepseek-ai/dsh-client-ui-primitives`, `color-mix(`.
 *  5. Zero detached `tools.getAll` / `tools.get` destructuring in `src/host/**` and `src/app/**`.
 *  6. `progress_weight` never referenced in scheduler/worker modules.
 *  7. `EngineForTools` port MUST NOT expose Human Gate or Program-Exclusive methods:
 *     the real `ENGINE_FOR_TOOLS_METHODS` array literal is parsed and every entry is checked.
 *  8. `cordis.patch.yml` MUST NOT contain bare `- id: superfish` without `name: dsh-superfish`.
 *  9. No hardcoded `I:\` or `C:\` machine paths in `src/**`.
 *
 * Usage:
 *   node scripts/boundary-check.mjs             # scan the real worktree
 *   node scripts/boundary-check.mjs --self-test # mutant self-test (no worktree writes)
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const SRC = join(PLUGIN_DIR, "src");

export const FORBIDDEN_ENGINE_FOR_TOOLS_TOKENS = [
  "approve",
  "reject",
  "freezeAvoid",
  "transferWriter",
  "takeoverWriter",
  "updatePolicy",
  "updateSettings",
  "runBackup",
  "rollbackImportBatch",
];

function listTsFiles(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function extractImports(text) {
  const specs = [];
  const re = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const spec = m[1] ?? m[2];
    if (spec) specs.push(spec);
  }
  return specs;
}

function fail(violations, file, rule, detail) {
  violations.push({ file, rule, detail });
}

function skipTrivia(text, index) {
  let i = index;
  while (i < text.length) {
    if (/\s/.test(text[i])) {
      i += 1;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      return end < 0 ? text.length : skipTrivia(text, end + 2);
    }
    break;
  }
  return i;
}

function readStringLiteral(text, start) {
  const quote = text[start];
  if (quote !== '"' && quote !== "'") return null;
  let value = "";
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === quote) return { value, next: i + 1 };
    if (ch === "\n" || ch === "\r") return null;
    if (ch !== "\\") {
      value += ch;
      i += 1;
      continue;
    }
    const esc = text[i + 1];
    if (esc === undefined) return null;
    if (esc === "n") value += "\n";
    else if (esc === "r") value += "\r";
    else if (esc === "t") value += "\t";
    else if (esc === "b") value += "\b";
    else if (esc === "f") value += "\f";
    else if (esc === "v") value += "\v";
    else if (esc === "0") value += "\0";
    else if (esc === "x") {
      const hex = text.slice(i + 2, i + 4);
      if (!/^[0-9a-fA-F]{2}$/.test(hex)) return null;
      value += String.fromCharCode(Number.parseInt(hex, 16));
      i += 4;
      continue;
    } else if (esc === "u") {
      const hex = text.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      value += String.fromCharCode(Number.parseInt(hex, 16));
      i += 6;
      continue;
    } else value += esc;
    i += 2;
  }
  return null;
}

function findClosingBracket(text, openIndex) {
  let depth = 0;
  let i = openIndex;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return -1;
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < text.length) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "[") depth += 1;
    if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Extracts and strictly validates the real `ENGINE_FOR_TOOLS_METHODS` allowlist.
 * Fails closed when the declaration is absent/duplicated, an element is not a plain
 * string literal (e.g. spread/reference), or the array is empty.
 */
export function parseEngineForToolsMethods(engineText) {
  const declRe = /\bexport\s+const\s+ENGINE_FOR_TOOLS_METHODS\b/g;
  const matches = [...engineText.matchAll(declRe)];
  if (matches.length !== 1) {
    return { ok: false, reason: `expected exactly one export const ENGINE_FOR_TOOLS_METHODS declaration, found ${String(matches.length)}` };
  }
  const declAt = matches[0].index ?? 0;
  const declText = engineText.slice(declAt);
  const assignMatch = declText.match(/^export\s+const\s+ENGINE_FOR_TOOLS_METHODS\s*(?::[^=]+)?=\s*\[/);
  if (!assignMatch) {
    return { ok: false, reason: "ENGINE_FOR_TOOLS_METHODS must be initialized with an inline array literal" };
  }
  const eqIndex = declText.indexOf("=");
  const openIndex = declText.indexOf("[", eqIndex);
  const closeIndex = findClosingBracket(declText, openIndex);
  if (closeIndex < 0) return { ok: false, reason: "unterminated ENGINE_FOR_TOOLS_METHODS array literal" };
  const body = declText.slice(openIndex + 1, closeIndex);
  const tail = declText.slice(closeIndex + 1);
  if (!/^\s*as\s+const(?:\s+satisfies\s+ReadonlyArray<keyof\s+SuperfishEngine>)?\s*;/.test(tail)) {
    return { ok: false, reason: "unexpected text after ENGINE_FOR_TOOLS_METHODS array literal" };
  }

  const methods = [];
  let i = 0;
  while (i < body.length) {
    i = skipTrivia(body, i);
    if (i >= body.length) break;
    if (body[i] === ",") {
      i += 1;
      continue;
    }
    const literal = readStringLiteral(body, i);
    if (!literal) {
      return {
        ok: false,
        reason: `array element is not a plain string literal near: ${JSON.stringify(body.slice(i, i + 40))}`,
      };
    }
    methods.push(literal.value);
    i = skipTrivia(body, literal.next);
    if (i < body.length && body[i] !== ",") {
      return {
        ok: false,
        reason: `missing comma after string literal near: ${JSON.stringify(body.slice(i, i + 40))}`,
      };
    }
    if (i < body.length) i += 1;
  }
  if (methods.length === 0) return { ok: false, reason: "ENGINE_FOR_TOOLS_METHODS allowlist parsed as empty" };
  return { ok: true, methods };
}

/** Rule 7: validates `EngineForTools` derivation and every parsed allowlist method name. */
export function checkEngineForToolsSource(engineText) {
  const violations = [];
  const portRe =
    /export\s+type\s+EngineForTools\s*=\s*Pick<\s*SuperfishEngine\s*,\s*\(\s*typeof\s+ENGINE_FOR_TOOLS_METHODS\s*\)\s*\[number\]\s*>\s*;/;
  if (!portRe.test(engineText)) {
    fail(
      violations,
      "domain/engine.ts",
      "engine-for-tools-pick",
      "EngineForTools must be declared as Pick<SuperfishEngine, (typeof ENGINE_FOR_TOOLS_METHODS)[number]>",
    );
  }
  const parsed = parseEngineForToolsMethods(engineText);
  if (!parsed.ok) {
    fail(violations, "domain/engine.ts", "engine-for-tools-parse", parsed.reason);
    return { methods: [], violations };
  }
  const seen = new Set();
  for (const method of parsed.methods) {
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(method)) {
      fail(violations, "domain/engine.ts", "engine-for-tools-parse", `Invalid method name in allowlist: ${method}`);
    }
    if (seen.has(method)) {
      fail(violations, "domain/engine.ts", "engine-for-tools-duplicate", `Duplicate method in allowlist: ${method}`);
    }
    seen.add(method);
    const lower = method.toLowerCase();
    for (const token of FORBIDDEN_ENGINE_FOR_TOOLS_TOKENS) {
      if (lower.includes(token.toLowerCase())) {
        fail(
          violations,
          "domain/engine.ts",
          "engine-for-tools-privilege",
          `Forbidden Human-Gate/Admin method in EngineForTools: ${method} (matched "${token}")`,
        );
      }
    }
  }
  return { methods: parsed.methods, violations };
}

export function runBoundaryCheck() {
  const violations = [];
  const files = listTsFiles(SRC);
  for (const file of files) {
    const rel = relative(SRC, file).split("\\").join("/");
    const text = readFileSync(file, "utf8");
    const imports = extractImports(text);
    const layer = rel.split("/")[0];

    // Rule 3: Single node:sqlite entry
    if (imports.includes("node:sqlite") && rel !== "storage/sqlite-engine.ts") {
      fail(violations, rel, "single-sqlite-entry", "Only src/storage/sqlite-engine.ts may import node:sqlite");
    }

    // Rule 1: Layer 2 domain purity
    if (layer === "domain") {
      for (const spec of imports) {
        if (
          spec.startsWith("@deepseek-ai/")
          || spec === "node:sqlite"
          || spec === "node:http"
          || spec === "node:https"
          || spec === "react"
          || spec.startsWith("react/")
          || /(^|\/)(host|client|app)\//.test(spec)
        ) {
          fail(violations, rel, "domain-purity", `Forbidden import in domain layer: ${spec}`);
        }
      }
    }

    // Rule 2: Layer 1 storage purity
    if (layer === "storage") {
      for (const spec of imports) {
        if (
          spec.startsWith("@deepseek-ai/")
          || spec === "react"
          || spec.startsWith("react/")
          || /(^|\/)(host|client)\//.test(spec)
        ) {
          fail(violations, rel, "storage-purity", `Forbidden import in storage layer: ${spec}`);
        }
      }
    }

    // Rule 4: Layer 5 client purity
    if (layer === "client") {
      for (const spec of imports) {
        if (
          spec.startsWith("node:")
          || spec.includes("dsh-client-ui-primitives")
          || /(^|\/)(storage|host)\//.test(spec)
        ) {
          fail(violations, rel, "client-purity", `Forbidden import in client layer: ${spec}`);
        }
      }
      const withoutComments = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      if (/color-mix\s*\(/i.test(withoutComments)) {
        fail(violations, rel, "client-no-color-mix", "Do not use CSS color-mix(); compute colors deterministically in TS");
      }
    }

    // Rule 5: No detached ToolsService methods (`const { getAll } = tools`)
    if (layer === "host" || layer === "app") {
      if (/\{\s*[^}]*\b(?:getAll|get)\b[^}]*\}\s*=\s*(?:ctx\.)?tools\b/.test(text)) {
        fail(violations, rel, "no-detached-tools-this", "Do not destructure tools.getAll / tools.get (breaks `this` binding)");
      }
    }

    // Rule 6: progress_weight forbidden in scheduler/worker
    if (/worker|scheduler/i.test(rel) && /\bprogress_weight\b/.test(text)) {
      fail(violations, rel, "weight-not-in-scheduler", "progress_weight is strictly display-only and must never enter scheduler/worker");
    }

    // Rule 9: No hardcoded Windows drive paths in src/**
    if (/\b[A-Za-z]:\\(?:app|Users)\\/.test(text)) {
      fail(violations, rel, "no-hardcoded-drive-path", "Machine-specific Windows path found in src/**");
    }
  }

  // Rule 7: EngineForTools compile-time narrowing verification on the real allowlist literal
  const enginePath = join(SRC, "domain", "engine.ts");
  let engineMethodsChecked = 0;
  if (!existsSync(enginePath)) {
    fail(violations, "domain/engine.ts", "engine-for-tools-missing", "src/domain/engine.ts not found");
  } else {
    const rule7 = checkEngineForToolsSource(readFileSync(enginePath, "utf8"));
    engineMethodsChecked = rule7.methods.length;
    violations.push(...rule7.violations);
  }

  // Rule 8: cordis.patch.yml must include `name: dsh-superfish` whenever `id: superfish` appears
  const patchPath = join(PLUGIN_DIR, "cordis.patch.yml");
  if (existsSync(patchPath)) {
    const patchText = readFileSync(patchPath, "utf8");
    if (/-\s*id:\s*superfish\b/.test(patchText) && !/name:\s*["']?dsh-superfish["']?/.test(patchText)) {
      fail(violations, "cordis.patch.yml", "patch-explicit-name", "cordis.patch.yml has `id: superfish` without `name: dsh-superfish`");
    }
  }

  return { filesChecked: files.length, engineMethodsChecked, violations };
}

function runSelfTest() {
  const failures = [];
  const enginePath = join(SRC, "domain", "engine.ts");
  if (!existsSync(enginePath)) {
    console.error(JSON.stringify({ selfTest: "FAIL", failures: ["src/domain/engine.ts not found"] }, null, 2));
    process.exit(1);
  }
  const baselineSource = readFileSync(enginePath, "utf8");
  const baseline = checkEngineForToolsSource(baselineSource);
  if (baseline.violations.length > 0 || baseline.methods.length === 0) {
    failures.push(`baseline source did not pass Rule 7: ${JSON.stringify(baseline.violations)}`);
  }

  const arrayAnchor = /(export\s+const\s+ENGINE_FOR_TOOLS_METHODS\s*=\s*\[)/;
  const mutations = [
    { label: "add approveGoalProposal to allowlist", method: "approveGoalProposal", expectedToken: "approve" },
    { label: "add updatePolicy to allowlist", method: "updatePolicy", expectedToken: "updatePolicy" },
    { label: "add runBackup to allowlist", method: "runBackup", expectedToken: "runBackup" },
  ];
  let mutationsCaught = 0;
  for (const mut of mutations) {
    if (!arrayAnchor.test(baselineSource)) {
      failures.push(`cannot locate ENGINE_FOR_TOOLS_METHODS array for mutation: ${mut.label}`);
      continue;
    }
    const mutated = baselineSource.replace(arrayAnchor, `$1\n  "${mut.method}",`);
    const res = checkEngineForToolsSource(mutated);
    const hit = res.violations.some(
      (v) => v.rule === "engine-for-tools-privilege" && v.detail.includes(mut.method) && v.detail.includes(mut.expectedToken),
    );
    if (!hit) failures.push(`mutation remained green: ${mut.label}`);
    else mutationsCaught += 1;
  }

  // Fail-closed parser mutations: spread reference, missing declaration, inline Pick widening.
  const spreadMutated = baselineSource.replace(arrayAnchor, '$1\n  ...["getOverview"],');
  if (checkEngineForToolsSource(spreadMutated).violations.some((v) => v.rule === "engine-for-tools-parse")) {
    mutationsCaught += 1;
  } else {
    failures.push("mutation remained green: non-literal spread element");
  }
  const missingMutated = baselineSource.replace("export const ENGINE_FOR_TOOLS_METHODS", "const ENGINE_FOR_TOOLS_METHODS");
  if (checkEngineForToolsSource(missingMutated).violations.some((v) => v.rule === "engine-for-tools-parse")) {
    mutationsCaught += 1;
  } else {
    failures.push("mutation remained green: removed exported allowlist");
  }
  const typeWidened = baselineSource.replace(
    /(export\s+type\s+EngineForTools\s*=\s*Pick<\s*SuperfishEngine\s*,\s*\(\s*typeof\s+ENGINE_FOR_TOOLS_METHODS\s*\)\s*\[number\])\s*>/,
    '$1 | "runBackup">',
  );
  if (checkEngineForToolsSource(typeWidened).violations.some((v) => v.rule === "engine-for-tools-pick")) {
    mutationsCaught += 1;
  } else {
    failures.push("mutation remained green: inline union widened EngineForTools type");
  }

  if (failures.length > 0) {
    console.error(JSON.stringify({ selfTest: "FAIL", failures }, null, 2));
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      selfTest: "PASS",
      baselineMethodsParsed: baseline.methods.length,
      mutationsCaught,
    }),
  );
}

const isMain =
  process.argv[1] !== undefined
  && fileURLToPath(import.meta.url).toLowerCase() === resolve(process.argv[1]).toLowerCase();

if (isMain) {
  if (process.argv.includes("--self-test")) {
    runSelfTest();
  } else {
    const result = runBoundaryCheck();
    if (result.violations.length > 0) {
      console.error(
        JSON.stringify(
          {
            status: "FAIL",
            count: result.violations.length,
            violations: result.violations,
            engineForToolsMethods: result.engineMethodsChecked,
          },
          null,
          2,
        ),
      );
      process.exit(1);
    }
    console.log(
      JSON.stringify({
        status: "PASS",
        filesChecked: result.filesChecked,
        engineForToolsMethods: result.engineMethodsChecked,
        violations: 0,
      }),
    );
  }
}
