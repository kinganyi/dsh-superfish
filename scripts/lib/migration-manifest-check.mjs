/** Read the reviewed literal, never execute the artifact gate or derive expectations from a DB. */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_DIR } from "../toolchain.mjs";

export const databases = ["control", "memory", "corpus"];
export function parseManifest(text) {
  const list = text.match(/^const requiredMigrations = \[([\s\S]*?)^\];/m);
  const total = Number(text.match(/\brequiredMigrations\.length === (\d+)\b/)?.[1]);
  assert(list && total > 0, "missing reviewed migration manifest or count");
  const entries = JSON.parse(`[${list[1].replace(/,\s*$/, "")}]`);
  assert.equal(entries.length, total, "reviewed migration manifest length");
  const names = { control: [], memory: [], corpus: [] };
  const versions = { control: 0, memory: 0, corpus: 0 };
  for (const entry of entries) {
    const match = /^migrations\/(control|memory|corpus)\/((\d{4})_[\w.-]+\.sql)$/.exec(entry);
    assert(match, `invalid migration entry ${entry}`);
    const [, kind, name, number] = match;
    // Corpus intentionally skips legacy v2. Do not conflate counts, versions and applied deltas.
    const next = kind === "corpus" && versions[kind] === 1 ? 3 : versions[kind] + 1;
    assert.equal(Number(number), next, `duplicate, gap or unordered migration: ${entry}`);
    names[kind].push(name);
    versions[kind] = next;
  }
  const counts = Object.fromEntries(databases.map(kind => [kind, names[kind].length]));
  for (const kind of databases) assert(counts[kind] > 0, `empty ${kind} manifest`);
  return { names, versions, counts, total };
}

export const { names, versions, counts: expectedCounts, total: sqlTotal } = parseManifest(
  readFileSync(join(PLUGIN_DIR, "scripts", "build-artifact-check.mjs"), "utf8"),
);
export const versionTuple = databases.map(kind => versions[kind]);

export function checkMigrationFiles(root) {
  for (const kind of databases) {
    const files = readdirSync(join(root, kind)).filter(name => name.endsWith(".sql")).sort();
    assert.deepEqual(files, names[kind], `${kind} SQL files differ from the reviewed manifest`);
  }
}
