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
 *  7. `EngineForTools` port MUST NOT expose Human Gate or Program-Exclusive methods.
 *  8. `cordis.patch.yml` MUST NOT contain bare `- id: superfish` without `name: dsh-superfish`.
 *  9. No hardcoded `I:\` or `C:\` machine paths in `src/**`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { PLUGIN_DIR } from "./toolchain.mjs";

const SRC = join(PLUGIN_DIR, "src");
const violations = [];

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

function fail(file, rule, detail) {
  violations.push({ file, rule, detail });
}

const files = listTsFiles(SRC);
for (const file of files) {
  const rel = relative(SRC, file).split("\\").join("/");
  const text = readFileSync(file, "utf8");
  const imports = extractImports(text);
  const layer = rel.split("/")[0];

  // Rule 3: Single node:sqlite entry
  if (imports.includes("node:sqlite") && rel !== "storage/sqlite-engine.ts") {
    fail(rel, "single-sqlite-entry", "Only src/storage/sqlite-engine.ts may import node:sqlite");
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
        fail(rel, "domain-purity", `Forbidden import in domain layer: ${spec}`);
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
        fail(rel, "storage-purity", `Forbidden import in storage layer: ${spec}`);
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
        fail(rel, "client-purity", `Forbidden import in client layer: ${spec}`);
      }
    }
    const withoutComments = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    if (/color-mix\s*\(/i.test(withoutComments)) {
      fail(rel, "client-no-color-mix", "Do not use CSS color-mix(); compute colors deterministically in TS");
    }
  }

  // Rule 5: No detached ToolsService methods (`const { getAll } = tools`)
  if (layer === "host" || layer === "app") {
    if (/\{\s*[^}]*\b(?:getAll|get)\b[^}]*\}\s*=\s*(?:ctx\.)?tools\b/.test(text)) {
      fail(rel, "no-detached-tools-this", "Do not destructure tools.getAll / tools.get (breaks `this` binding)");
    }
  }

  // Rule 6: progress_weight forbidden in scheduler/worker
  if (/worker|scheduler/i.test(rel) && /\bprogress_weight\b/.test(text)) {
    fail(rel, "weight-not-in-scheduler", "progress_weight is strictly display-only and must never enter scheduler/worker");
  }

  // Rule 9: No hardcoded Windows drive paths in src/**
  if (/\b[A-Za-z]:\\(?:app|Users)\\/.test(text)) {
    fail(rel, "no-hardcoded-drive-path", "Machine-specific Windows path found in src/**");
  }
}

// Rule 7: EngineForTools compile-time narrowing verification
const enginePath = join(SRC, "domain", "engine.ts");
if (existsSync(enginePath)) {
  const engineText = readFileSync(enginePath, "utf8");
  const portMatch = engineText.match(/export\s+type\s+EngineForTools\s*=\s*Pick<\s*SuperfishEngine\s*,\s*([\s\S]*?)>/);
  if (!portMatch) {
    fail("domain/engine.ts", "engine-for-tools-pick", "EngineForTools must be declared as Pick<SuperfishEngine, ...>");
  } else {
    const body = portMatch[1];
    const forbidden = [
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
    for (const token of forbidden) {
      if (new RegExp(`["'][^"']*${token}[^"']*["']`, "i").test(body)) {
        fail("domain/engine.ts", "engine-for-tools-privilege", `Forbidden Human-Gate/Admin method in EngineForTools: ${token}`);
      }
    }
  }
}

// Rule 8: cordis.patch.yml must include `name: dsh-superfish` whenever `id: superfish` appears
const patchPath = join(PLUGIN_DIR, "cordis.patch.yml");
if (existsSync(patchPath)) {
  const patchText = readFileSync(patchPath, "utf8");
  if (/-\s*id:\s*superfish\b/.test(patchText) && !/name:\s*["']?dsh-superfish["']?/.test(patchText)) {
    fail("cordis.patch.yml", "patch-explicit-name", "cordis.patch.yml has `id: superfish` without `name: dsh-superfish`");
  }
}

if (violations.length > 0) {
  console.error(JSON.stringify({ status: "FAIL", count: violations.length, violations }, null, 2));
  process.exit(1);
}
console.log(JSON.stringify({ status: "PASS", filesChecked: files.length, violations: 0 }));
