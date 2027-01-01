#!/usr/bin/env node
/**
 * Native `<select>` whitelist gate (contract 05 §3.2 + owner IN-2026-12-31-002).
 *
 * Usage:
 *   node scripts/check-native-select-whitelist.mjs [--root <dir>] [--prune]
 *
 * Rules:
 *  - Every .tsx file under src containing a JSX `<select ...>` tag must be registered in
 *    `scripts/native-select-whitelist.json` with a non-empty reason (>= 8 chars).
 *  - Every whitelist entry must correspond to a real file under `src/client/` that still
 *    contains at least one native `<select`.
 *  - Missing entries, stale entries, malformed JSON or bad reasons exit non-zero loudly.
 *  - `--prune` removes stale/duplicate entries, sorts by file path and rewrites the JSON with
 *    2-space indentation (deterministic merge-friendly output); unlisted selects still fail.
 *  - Pure Node built-ins only (fs/path/url) so the gate has no project dependencies.
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(HERE, "..");

function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  let prune = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--prune") prune = true;
    else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) {
        console.error("check-native-select-whitelist: --root requires a directory argument");
        process.exit(2);
      }
      root = resolve(next);
      i += 1;
    } else if (arg.startsWith("--root=")) {
      root = resolve(arg.slice("--root=".length));
    } else {
      console.error(`check-native-select-whitelist: unknown argument ${arg}`);
      process.exit(2);
    }
  }
  return { root, prune };
}

const STRING_START_PUNCT = new Set(["", "(", "[", "{", "=", ",", ":", ";", "?", "!", "&", "|", "+", "-", "*", "%", "^", "~"]);
const STRING_START_WORDS = new Set([
  "return", "typeof", "case", "delete", "void", "new", "in", "of", "await", "yield", "throw",
  "else", "do", "instanceof", "const", "let", "var", "export", "import", "from", "as", "default",
]);

function isStringStart(prevChar, prevWord) {
  if (prevWord && STRING_START_WORDS.has(prevWord)) return true;
  return prevChar === "" || STRING_START_PUNCT.has(prevChar);
}

function isRegexStart(prevChar, prevWord) {
  if (prevWord && STRING_START_WORDS.has(prevWord)) return true;
  if (prevChar === "") return true;
  // Never start a regex right after `<` — in JSX that is `</tag>` (a closing tag), not division/regex.
  return new Set(["(", "[", "{", "=", ",", ":", ";", "?", "!", "&", "|", "+", "-", "*", "%", "^", "~"]).has(prevChar);
}

/**
 * Strip comments, string literals and template-literal raw text while keeping executable code
 * (including `${ ... }` interpolations at any nesting depth).
 *
 * Unlike a naive "any quote starts a string" state machine, single/double quotes only open a
 * string in a lexical position where a string expression can begin — so JSX text apostrophes
 * (`don't stop<select>`) never swallow real JSX. Regex literals are likewise only treated as
 * regex in expression-start positions, so `/['"]/g` cannot hide a following `<select>`.
 */
function stripComments(source) {
  const codeFrames = () => frames[frames.length - 1];
  const frames = [{ kind: "code", braceDepth: 0 }];
  let out = "";
  let i = 0;
  let prevChar = "";
  let word = "";
  let prevWord = "";
  const writeSpace = (n) => { out += n === "\n" ? "\n" : " "; };

  while (i < source.length) {
    const frame = codeFrames();
    const ch = source[i];
    const next = i + 1 < source.length ? source[i + 1] : "";

    if (frame.kind === "string") {
      if (ch === "\\" && i + 1 < source.length) {
        out += "  ";
        i += 2;
      } else if (ch === frame.quote) {
        frames.pop();
        out += " ";
        i += 1;
      } else {
        writeSpace(ch);
        i += 1;
      }
      continue;
    }

    if (frame.kind === "template") {
      if (ch === "\\" && i + 1 < source.length) {
        out += "  ";
        i += 2;
      } else if (ch === "`") {
        frames.pop();
        out += " ";
        i += 1;
      } else if (ch === "$" && next === "{") {
        frames.push({ kind: "code", braceDepth: 0 });
        out += "  ";
        i += 2;
      } else {
        writeSpace(ch);
        i += 1;
      }
      continue;
    }

    if (frame.kind === "regex") {
      if (ch === "\\" && i + 1 < source.length) {
        out += "  ";
        i += 2;
      } else if (ch === "[") {
        frame.inClass = true;
        out += " ";
        i += 1;
      } else if (ch === "]") {
        frame.inClass = false;
        out += " ";
        i += 1;
      } else if (ch === "/" && !frame.inClass) {
        frames.pop();
        out += " ";
        i += 1;
      } else {
        writeSpace(ch);
        i += 1;
      }
      continue;
    }

    // Code frame (top-level, JSX expression container, or template interpolation).
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += Math.min(2, source.length - i);
      continue;
    }
    if (ch === "/" && isRegexStart(prevChar, prevWord)) {
      frames.push({ kind: "regex", inClass: false });
      out += " ";
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (isStringStart(prevChar, prevWord)) {
        frames.push({ kind: "string", quote: ch });
        out += " ";
      } else {
        // Apostrophe in JSX text such as "don't": literal character, never opens a string.
        out += ch;
        prevChar = ch;
        prevWord = word;
        word = "";
      }
      i += 1;
      continue;
    }
    if (ch === "`") {
      frames.push({ kind: "template" });
      out += " ";
      i += 1;
      continue;
    }
    if (ch === "{") {
      frame.braceDepth += 1;
    } else if (ch === "}") {
      if (frame.braceDepth === 0 && frames.length > 1) {
        // Close a `${ ... }` interpolation frame back to its parent template.
        frames.pop();
        out += " ";
        i += 1;
        continue;
      }
      if (frame.braceDepth > 0) frame.braceDepth -= 1;
    }

    out += ch;
    i += 1;
    if (!/\s/.test(ch)) {
      prevChar = ch;
      if (/[A-Za-z0-9_$]/.test(ch)) {
        word += ch;
        prevWord = word;
      } else {
        prevWord = word;
        word = "";
      }
    }
  }
  return out;
}

function listTsxFiles(dir, acc = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) listTsxFiles(full, acc);
    else if (st.isFile() && entry.endsWith(".tsx")) acc.push(full);
  }
  return acc;
}

function scanActual(root) {
  const srcDir = join(root, "src");
  if (!existsSync(srcDir)) return { actual: new Map(), unreadable: [] };
  const actual = new Map();
  for (const file of listTsxFiles(srcDir)) {
    const source = readFileSync(file, "utf8");
    const count = (stripComments(source).match(/<select(?=[\s>])/g) ?? []).length;
    if (count > 0) {
      const rel = relative(root, file).split(sep).join("/");
      actual.set(rel, count);
    }
  }
  return { actual, unreadable: [] };
}

function fail(lines) {
  for (const line of lines) console.error(line);
  process.exit(1);
}

function main() {
  const { root, prune } = parseArgs(process.argv.slice(2));
  const whitelistPath = join(root, "scripts", "native-select-whitelist.json");
  if (!existsSync(whitelistPath)) {
    fail([`check-native-select-whitelist: missing whitelist file: ${whitelistPath}`]);
  }
  let data;
  try {
    data = JSON.parse(readFileSync(whitelistPath, "utf8"));
  } catch (error) {
    fail([`check-native-select-whitelist: invalid JSON in ${whitelistPath}: ${error instanceof Error ? error.message : String(error)}`]);
  }
  if (!data || typeof data !== "object" || Array.isArray(data) || data.version !== 1 || !Array.isArray(data.entries)) {
    fail([`check-native-select-whitelist: expected { version: 1, entries: [...] } in ${whitelistPath}`]);
  }

  const { actual } = scanActual(root);
  const errors = [];
  const seen = new Set();
  const kept = [];
  const removed = [];
  for (let index = 0; index < data.entries.length; index += 1) {
    const raw = data.entries[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`entry #${index}: must be an object with file + reason`);
      continue;
    }
    const file = typeof raw.file === "string" ? raw.file.trim() : "";
    const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";
    let valid = true;
    if (!file.startsWith("src/client/")) {
      errors.push(`entry #${index}: file must be under src/client/ (got ${JSON.stringify(raw.file)})`);
      valid = false;
    } else if (!existsSync(join(root, file))) {
      if (prune) {
        removed.push(`${file} (file missing)`);
        valid = false;
      } else {
        errors.push(`stale entry (file missing): ${file}`);
        valid = false;
      }
    } else if (reason.length < 8) {
      errors.push(`entry #${index} (${file}): reason must be a real explanation of at least 8 characters`);
      valid = false;
    } else if (seen.has(file)) {
      if (prune) {
        removed.push(`${file} (duplicate)`);
        valid = false;
      } else {
        errors.push(`duplicate whitelist entry: ${file}`);
        valid = false;
      }
    }
    if (!valid) continue;
    seen.add(file);
    if (!actual.has(file)) {
      if (prune) {
        removed.push(`${file} (no native <select> remains)`);
        continue;
      }
      errors.push(`stale whitelist entry (no native <select> in file): ${file}`);
    }
    kept.push({ file, reason });
  }

  if (prune && (removed.length > 0 || kept.length !== data.entries.length)) {
    const sorted = [...kept].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
    writeFileSync(whitelistPath, `${JSON.stringify({ version: 1, entries: sorted }, null, 2)}\n`, "utf8");
    console.log(`check-native-select-whitelist: pruned ${removed.length} stale entr${removed.length === 1 ? "y" : "ies"}`);
    for (const item of removed) console.log(`  - ${item}`);
  }

  const listed = new Set(kept.map((entry) => entry.file));
  const missing = [...actual.keys()].filter((file) => !listed.has(file)).sort();
  for (const file of missing) {
    errors.push(`unregistered native <select>: ${file} (${actual.get(file)} tag${actual.get(file) === 1 ? "" : "s"}) — replace with SfSelect or register with a real reason`);
  }

  if (errors.length > 0) {
    fail(["check-native-select-whitelist: FAIL", ...errors.map((line) => `  - ${line}`)]);
  }
  console.log(
    `check-native-select-whitelist: PASS (${actual.size} whitelisted file${actual.size === 1 ? "" : "s"}, ${[...actual.values()].reduce((a, b) => a + b, 0)} native <select> tag${[...actual.values()].reduce((a, b) => a + b, 0) === 1 ? "" : "s"}, 0 unregistered)`,
  );
}

main();
