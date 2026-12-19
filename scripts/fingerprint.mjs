/**
 * Deterministic source-tree and build-artifact fingerprinting.
 * Proves that `lib/*` was built from the exact current `src/**` (including SQL migrations).
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

// `src/**` ships hand-authored runtime assets as well as TS/SQL (notably
// `src/host/station/worker.mjs`, copied verbatim to `lib/station-worker.mjs`).
// Every runtime source extension under `src/` must participate in the source
// fingerprint, otherwise changing the worker would leave `src.sha256` stale.
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".sql", ".mjs"];
const SKIP_DIRS = new Set(["node_modules", "lib", "dist", ".git", ".selftest-tmp", ".tmp"]);

function listSourceFiles(dir) {
  const found = [];
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(join(current, entry.name));
        continue;
      }
      if (SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
        found.push(join(current, entry.name));
      }
    }
  };
  walk(dir);
  return found.sort();
}

export function sourceTreeFingerprint(pluginDir) {
  const root = join(pluginDir, "src");
  const files = listSourceFiles(root);
  const hash = createHash("sha256");
  let bytes = 0;
  for (const file of files) {
    const content = readFileSync(file);
    bytes += content.length;
    hash.update(relative(root, file).split("\\").join("/"));
    hash.update("\n");
    hash.update(content);
    hash.update("\n");
  }
  return { sha256: hash.digest("hex"), files: files.length, bytes };
}

export function fileSha256(path) {
  try {
    if (!statSync(path).isFile()) return null;
  } catch {
    return null;
  }
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function artifactFingerprints(libDir, relPaths) {
  const result = {};
  for (const rel of relPaths) {
    result[rel] = fileSha256(join(libDir, rel));
  }
  return result;
}
