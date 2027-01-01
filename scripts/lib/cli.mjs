/**
 * Shared CLI helpers for maintenance scripts under `scripts/`.
 *
 * Zero dependencies (Node builtins only) so isolated self-proof copies only need to ship
 * this file alongside the scripts that import it.
 */
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Parse argv against a declarative option spec.
 *
 * Spec example:
 *   {
 *     root: { type: "string" },
 *     "self-test": { type: "boolean" },
 *     help: { type: "boolean", alias: "-h", default: false },
 *   }
 *
 * Accepted syntax: `--name value`, `--name=value` (string options), `--flag` (boolean).
 * Rejected: unknown options, positional arguments, duplicate options (the same option or its
 * alias given more than once), missing/empty values, a value that looks like another option,
 * and `=value` on boolean flags.
 *
 * Returns `{ ok: true, values, provided }` or `{ ok: false, error: { code, message } }`.
 * `values` carries every option (defaults included); `provided` lists canonical names that
 * appeared on the command line.
 */
export function parseCliArgs(argv, spec = {}) {
  const tokens = Array.isArray(argv) ? argv.map((value) => String(value)) : [];
  const byToken = new Map();
  const definitions = [];
  for (const [name, rawDef] of Object.entries(spec ?? {})) {
    const def = rawDef && typeof rawDef === "object" ? rawDef : {};
    const type = def.type === "boolean" ? "boolean" : "string";
    const aliases = Array.isArray(def.alias) ? def.alias : def.alias ? [def.alias] : [];
    const entry = { name, type, default: def.default };
    definitions.push(entry);
    for (const token of [`--${name}`, ...aliases]) byToken.set(token, entry);
  }

  const values = {};
  for (const def of definitions) {
    if (def.default !== undefined) values[def.name] = def.default;
    else if (def.type === "boolean") values[def.name] = false;
  }
  const provided = [];
  const seen = new Set();

  const fail = (code, message) => ({ ok: false, error: { code, message } });

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    let nameToken = token;
    let hasInline = false;
    let inlineValue;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      if (eq >= 0) {
        nameToken = token.slice(0, eq);
        inlineValue = token.slice(eq + 1);
        hasInline = true;
      }
    }
    const def = byToken.get(nameToken);
    if (!def) {
      if (token.startsWith("-")) return fail("unknown-option", `unknown option: ${nameToken}`);
      return fail("unexpected-argument", `unexpected positional argument: ${token}`);
    }
    if (seen.has(def.name)) return fail("duplicate-option", `duplicate option: ${nameToken}`);
    seen.add(def.name);
    provided.push(def.name);

    if (def.type === "boolean") {
      if (hasInline) return fail("unexpected-value", `option ${nameToken} does not take a value`);
      values[def.name] = true;
      continue;
    }

    let value;
    if (hasInline) {
      value = inlineValue;
    } else {
      const next = tokens[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return fail("missing-value", `option ${nameToken} requires a value`);
      }
      value = next;
      i += 1;
    }
    if (value === undefined || value.length === 0) {
      return fail("missing-value", `option ${nameToken} requires a non-empty value`);
    }
    values[def.name] = value;
  }

  return { ok: true, values, provided };
}

/**
 * True when the module identified by `metaUrl` (e.g. `import.meta.url`) is the process entry
 * (`argv1`, typically `process.argv[1]`). Symlinks/short paths are resolved when possible and
 * Windows path comparison is case-insensitive. Returns false when argv1 is missing or the URL
 * is not a file URL.
 */
export function isMainModule(metaUrl, argv1 = process.argv[1], platform = process.platform) {
  if (typeof metaUrl !== "string" || typeof argv1 !== "string" || argv1.length === 0) return false;
  let modulePath;
  try {
    modulePath = fileURLToPath(metaUrl);
  } catch {
    return false;
  }
  const normalize = (value) => {
    let resolved = resolve(value);
    try {
      resolved = realpathSync.native(resolved);
    } catch {
      /* keep the lexical path when the entry cannot be resolved (e.g. test fixtures) */
    }
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(modulePath) === normalize(argv1);
}
