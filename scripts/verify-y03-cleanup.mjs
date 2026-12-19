#!/usr/bin/env node
/**
 * Wave 2 Y-03 anti-regression gate (`scripts/verify-y03-cleanup.mjs`).
 *
 * Guards the cleanup that removed dead code and collapsed the mechanical StoragePort
 * delegate wall in `src/storage/sqlite-storage.ts` into typed forward tables:
 *
 *  Y03-1. Runtime surface: every method/property declared by `StoragePort` exists on a
 *         fresh `SqliteStorage`; forwarded methods are non-enumerable prototype functions
 *         (like class methods) and are never shadowed by instance fields.
 *  Y03-2. Binding/targets: sampled same-name and renamed forwards return byte-for-byte the
 *         same result as calling their target store directly (proves `this` binding).
 *  Y03-3. Dead client surface stays gone: the unreferenced ProgressBars component and the
 *         15 unreferenced `src/client/api.ts` wrappers are absent.
 *  Y03-4. Retired scripts stay retired: removed v29/hive one-time scripts are absent from
 *         active paths, the archived copies exist and still have the baseline git blobs,
 *         and no active script/package entry references them.
 *  Y03-5. Mutation probes: the surface checker flags a hidden port method and the api
 *         checker flags a reintroduced dead wrapper, so a drifted tree cannot pass green.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PLUGIN_DIR, resolveTsc } from "./toolchain.mjs";

const hostBundle = await import(new URL("../lib/index.js", import.meta.url).href);
const { SqliteStorage } = hostBundle;

const ARCHIVE_REL = "archive/2026-12-19-y03-historical-scripts";
const REMOVED_FILES = [
  "src/client/pages/projects/ProgressBars.tsx",
  "scripts/migrate-session-presets.mjs",
  "scripts/prepare-hive-retire-config.mjs",
  "scripts/archive-audit-noise-v29.mjs",
  "scripts/remediate-case-attribution-v29.mjs",
];
const ARCHIVED_BLOBS = {
  "migrate-session-presets.mjs": "3457f4e0251e40728f3971d715e675e0069801f9",
  "prepare-hive-retire-config.mjs": "05fe98f134e1163831592147bd9a2d32994dde02",
};
const RETIRED_SCRIPT_REF = /migrate-session-presets|prepare-hive-retire-config|archive-audit-noise-v29|remediate-case-attribution-v29/;

const REMOVED_API_MEMBERS = [
  "listAttentionItems",
  "ackAttentionItem",
  "dismissAttentionItem",
  "dispatchNotification",
  "deleteCorpusSession",
  "getAnalysisAutoRuns",
  "listVaultTags",
];
const REMOVED_API_FUNCTIONS = [
  "listKrProposals",
  "createKrProposal",
  "createKr",
  "listKrDeliveries",
  "submitKrDelivery",
  "withdrawKrDelivery",
  "reverifyKrDelivery",
  "nudgeKr",
];

function loadTypeScript() {
  const tsc = resolveTsc();
  if (!tsc) return null;
  const modulePath = join(dirname(dirname(tsc.entry)), "lib", "typescript.js");
  if (!existsSync(modulePath)) return null;
  return createRequire(import.meta.url)(modulePath);
}
const ts = loadTypeScript();

function parseSource(rel) {
  const text = readFileSync(join(PLUGIN_DIR, rel), "utf8");
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
}

/** Reads `interface StoragePort` method + data-property names from the real source. */
function readStoragePortSurface() {
  const sf = parseSource("src/domain/storage-port.ts");
  let iface;
  for (const statement of sf.statements) {
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === "StoragePort") iface = statement;
  }
  assert.ok(iface, "StoragePort interface not found");
  const methods = new Set();
  const fields = new Set();
  for (const member of iface.members) {
    if (ts.isMethodSignature(member)) methods.add(member.name.getText(sf));
    else if (ts.isPropertySignature(member)) fields.add(member.name.getText(sf));
  }
  return { methods: [...methods], fields: [...fields] };
}

function unwrapExpression(node) {
  let current = node;
  while (
    current
    && (ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isParenthesizedExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

/** Reads the SAME_NAME_FORWARDS / RENAMED_FORWARDS tables from the real storage class. */
function readForwardTables() {
  const sf = parseSource("src/storage/sqlite-storage.ts");
  const entries = [];
  const seenTables = new Set();
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) continue;
      const tableName = declaration.name.text;
      if (tableName !== "SAME_NAME_FORWARDS" && tableName !== "RENAMED_FORWARDS") continue;
      seenTables.add(tableName);
      const table = unwrapExpression(declaration.initializer);
      assert.ok(table && ts.isObjectLiteralExpression(table), `${tableName} must be an object literal`);
      for (const storeProp of table.properties) {
        assert.ok(ts.isPropertyAssignment(storeProp), `${tableName} must use plain store entries`);
        const storeKey = ts.isIdentifier(storeProp.name) || ts.isStringLiteral(storeProp.name)
          ? storeProp.name.text
          : storeProp.name.getText(sf);
        const value = unwrapExpression(storeProp.initializer);
        if (tableName === "SAME_NAME_FORWARDS") {
          assert.ok(ts.isArrayLiteralExpression(value), `${tableName}.${storeKey} must be an array`);
          for (const element of value.elements) {
            assert.ok(ts.isStringLiteralLike(element), `${tableName}.${storeKey} entries must be strings`);
            entries.push({ publicName: element.text, storeKey, sourceName: element.text });
          }
        } else {
          assert.ok(ts.isObjectLiteralExpression(value), `${tableName}.${storeKey} must be an object`);
          for (const rename of value.properties) {
            assert.ok(ts.isPropertyAssignment(rename), `${tableName}.${storeKey} must use plain rename entries`);
            const source = unwrapExpression(rename.initializer);
            assert.ok(ts.isStringLiteralLike(source), `${tableName}.${storeKey} rename targets must be strings`);
            const publicName = ts.isIdentifier(rename.name) || ts.isStringLiteral(rename.name)
              ? rename.name.text
              : rename.name.getText(sf);
            entries.push({ publicName, storeKey, sourceName: source.text });
          }
        }
      }
    }
  }
  assert.equal(seenTables.size, 2, "both forward tables must be declared in sqlite-storage.ts");
  return entries;
}

function auditStorageSurface(storage, proto, methodNames, fieldNames) {
  const missing = [];
  const shadowed = [];
  const enumerable = [];
  for (const name of methodNames) {
    if (typeof storage[name] !== "function") {
      missing.push(name);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(storage, name)) shadowed.push(name);
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (!descriptor || typeof descriptor.value !== "function") missing.push(name);
    else if (descriptor.enumerable) enumerable.push(name);
  }
  const missingFields = fieldNames.filter(
    (name) => !Object.prototype.hasOwnProperty.call(storage, name) || storage[name] === undefined,
  );
  return { missing, shadowed, enumerable, missingFields };
}

/** Collects SuperfishApiClient methods and top-level exported function names from api.ts text. */
function readClientApiSurface(text) {
  const sf = ts.createSourceFile("api.ts", text, ts.ScriptTarget.Latest, true);
  const members = new Set();
  const functions = new Set();
  for (const statement of sf.statements) {
    if (ts.isInterfaceDeclaration(statement) && statement.name.text === "SuperfishApiClient") {
      for (const member of statement.members) {
        if (member.name) members.add(member.name.getText(sf));
      }
    }
    if (ts.isFunctionDeclaration(statement) && statement.name) functions.add(statement.name.text);
  }
  return { members, functions };
}

function findApiRegressions(text) {
  const { members, functions } = readClientApiSurface(text);
  return [
    ...REMOVED_API_MEMBERS.filter((name) => members.has(name)),
    ...REMOVED_API_FUNCTIONS.filter((name) => functions.has(name)),
  ];
}

/** Git blob id of LF-normalized text (stable across core.autocrlf checkouts). */
function normalizedGitBlobId(path) {
  const normalized = readFileSync(path).toString("utf8").replace(/\r\n/g, "\n");
  const bytes = Buffer.from(normalized, "utf8");
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, status: "PASS" });
    console.log(`  ✓ ${name}`);
  } catch (error) {
    results.push({ name, status: "FAIL" });
    console.error(`  ✗ ${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  }
}

const port = ts ? readStoragePortSurface() : { methods: [], fields: [] };
const forwardTable = ts ? readForwardTables() : [];
const tempDir = mkdtempSync(join(tmpdir(), "sf-y03-"));
let storage;
try {
  storage = SqliteStorage.open({ dataDir: tempDir });

  await test("Y03-1. StoragePort surface is fully wired on SqliteStorage.prototype", async () => {
    assert.ok(ts, "TypeScript compiler API unavailable; cannot enumerate StoragePort (fail closed)");
    assert.ok(port.methods.length > 200, `unexpectedly small StoragePort surface (${port.methods.length})`);
    const audit = auditStorageSurface(storage, SqliteStorage.prototype, port.methods, port.fields);
    assert.deepEqual(audit.missing, [], `StoragePort members missing on SqliteStorage: ${audit.missing.join(", ")}`);
    assert.deepEqual(audit.shadowed, [], `instance fields shadow forwarded methods: ${audit.shadowed.join(", ")}`);
    assert.deepEqual(audit.enumerable, [], `forwarded prototype methods must be non-enumerable: ${audit.enumerable.join(", ")}`);
    assert.deepEqual(audit.missingFields, [], `StoragePort data properties missing: ${audit.missingFields.join(", ")}`);
    console.log(`    ↳ ${port.methods.length} methods + ${port.fields.length} data properties present (${Object.getOwnPropertyNames(SqliteStorage.prototype).length} prototype keys)`);
  });

  await test("Y03-2. Every forward binds to its target store and preserves arguments/results", async () => {
    assert.ok(ts, "TypeScript compiler API unavailable; cannot enumerate forward tables (fail closed)");
    assert.ok(forwardTable.length > 200, `unexpectedly small forward table (${forwardTable.length})`);
    const names = new Set();
    for (const { publicName, storeKey, sourceName } of forwardTable) {
      assert.ok(!names.has(publicName), `duplicate forward registered for ${publicName}`);
      names.add(publicName);
      // Spy target: proves `this` is the child store, arguments pass through untouched and the
      // target's return value (including an object identity) is returned unchanged.
      const sentinel = { publicName };
      const calls = [];
      const store = {
        [sourceName]: function spyForwardTarget(...args) {
          calls.push({ args, self: this });
          return sentinel;
        },
      };
      const fake = Object.create(SqliteStorage.prototype);
      Object.defineProperty(fake, storeKey, { value: store, enumerable: true, configurable: true, writable: true });
      const args = [publicName, 42, null, undefined, { deep: [1, 2] }];
      assert.equal(fake[publicName](...args), sentinel, `${publicName} must return the target result unchanged`);
      assert.equal(calls.length, 1, `${publicName} must call ${storeKey}.${sourceName} exactly once`);
      assert.equal(calls[0].self, store, `${publicName} must bind this to ${storeKey}`);
      assert.deepEqual(calls[0].args, args, `${publicName} must forward arguments unchanged`);
    }
    // Real-store smoke over every forwarded child store (same-name and renamed targets).
    assert.deepEqual(storage.listProjects(), storage.m1.listProjects());
    assert.deepEqual(storage.listBots(), storage.m2.listBots());
    assert.deepEqual(storage.listVaultDocs(), storage.m3.listVaultDocs());
    assert.deepEqual(storage.listMemories(), storage.m3.listMemories());
    assert.deepEqual(storage.getEvolutionInbox(), storage.m4.getEvolutionInbox());
    assert.deepEqual(storage.listAttentionItems(), storage.m5Attention.listAttentionItems());
    assert.deepEqual(storage.listRuntimeNodes(), storage.m5Stations.listRuntimeNodes());
    assert.deepEqual(storage.listExecutors(), storage.m5.listExecutors());
    assert.deepEqual(storage.getStorageLocations(), storage.locationManager.getLocations());
    assert.deepEqual(storage.listKrNudgeCandidates(null), storage.m1Kr.listNudgeCandidates(null));
    assert.deepEqual(storage.listPatrolFollowups("missing-y03"), storage.m1Patrol.listPatrolFollowups("missing-y03"));
    assert.deepEqual(storage.listCorpusAccessLogs(), storage.m5Corpus.listCorpusAccessLogs());
    assert.deepEqual(storage.getCorpusStorageStats(), storage._corpusV3.getStorageStats());
    assert.equal(storage.getRoomMessage("missing-y03"), storage.m1Gov.getRoomMessage("missing-y03"));
    // A missing optional argument reaches the target as `undefined` (default parameter semantics).
    assert.deepEqual(storage.listSessions(), storage.m1.listSessions(undefined));
  });

  await test("Y03-3. Dead ProgressBars component and 15 client api wrappers stay removed", async () => {
    assert.equal(existsSync(join(PLUGIN_DIR, "src/client/pages/projects/ProgressBars.tsx")), false);
    const apiText = readFileSync(join(PLUGIN_DIR, "src/client/api.ts"), "utf8");
    assert.deepEqual(findApiRegressions(apiText), []);
    const surface = readClientApiSurface(apiText);
    // Live surface remains (guards against deleting the whole declaration block to pass).
    for (const live of ["runBackup", "getStorageLocations", "listPatrolFollowups", "closePatrolFollowup"]) {
      assert.ok(surface.members.has(live) || surface.functions.has(live), `live client api surface missing: ${live}`);
    }
  });

  await test("Y03-4. Historical scripts archived with baseline bytes; active tree has no references", async () => {
    const present = REMOVED_FILES.filter((rel) => existsSync(join(PLUGIN_DIR, rel)));
    assert.deepEqual(present, [], `removed/archived paths still exist: ${present.join(", ")}`);
    for (const [file, expectedBlob] of Object.entries(ARCHIVED_BLOBS)) {
      const archived = join(PLUGIN_DIR, ARCHIVE_REL, file);
      assert.ok(existsSync(archived), `archived copy missing: ${ARCHIVE_REL}/${file}`);
      assert.equal(normalizedGitBlobId(archived), expectedBlob, `archived ${file} differs from cddcd19 blob`);
    }
    const readme = readFileSync(join(PLUGIN_DIR, ARCHIVE_REL, "README.md"), "utf8");
    for (const needle of [
      "migrate-session-presets.mjs",
      "prepare-hive-retire-config.mjs",
      "remediate-case-attribution-v29.mjs",
      "archive-audit-noise-v29.mjs",
      ...Object.values(ARCHIVED_BLOBS),
      "8346cb9636c0da59b548d949d33b34c411b84e52",
      "77ef248a3526107737d392da62e1e0c71df33084",
    ]) {
      assert.ok(readme.includes(needle), `archive README missing provenance for ${needle}`);
    }
    const activeFiles = [
      "package.json",
      "scripts/verify-all.mjs",
      ...readdirSync(join(PLUGIN_DIR, "scripts"))
        .filter((name) => /\.(mjs|js|cjs)$/.test(name) && name !== "verify-y03-cleanup.mjs")
        .map((name) => `scripts/${name}`),
    ];
    for (const rel of activeFiles) {
      const text = readFileSync(join(PLUGIN_DIR, rel), "utf8");
      const hit = RETIRED_SCRIPT_REF.exec(text);
      assert.equal(hit, null, `${rel} still references retired script ${hit?.[0]}`);
    }
    const hive = readFileSync(join(PLUGIN_DIR, "scripts/verify-hive-retire.mjs"), "utf8");
    assert.ok(!hive.includes("spawnSync"), "verify-hive-retire must not depend on the retired --self-test scripts");
    assert.ok(!hive.includes("--self-test"), "verify-hive-retire T9 subprocess regression must stay removed");
    assert.ok(hive.includes("T8."), "verify-hive-retire retained T1–T8 coverage must stay present");
  });

  await test("Y03-5. Mutation probes prove the guards can fail", async () => {
    // Probe A: hide one port method from the runtime view -> audit must name exactly it.
    const hidden = new Proxy(storage, {
      get(target, prop, receiver) {
        if (prop === "listProjects") return undefined;
        return Reflect.get(target, prop, receiver);
      },
    });
    const mutantAudit = auditStorageSurface(hidden, SqliteStorage.prototype, port.methods, port.fields);
    assert.deepEqual(mutantAudit.missing, ["listProjects"]);

    // Probe A2: an own instance field shadowing a forward must be reported.
    const shadowed = Object.create(SqliteStorage.prototype);
    Object.defineProperty(shadowed, "listProjects", { value: () => null, enumerable: true });
    const shadowAudit = auditStorageSurface(shadowed, SqliteStorage.prototype, port.methods, port.fields);
    assert.deepEqual(shadowAudit.shadowed, ["listProjects"]);

    // Probe A3: an enumerable prototype method (breaks class-method semantics) must be reported.
    const looseProto = Object.create(SqliteStorage.prototype);
    Object.defineProperty(looseProto, "listProjects", { value: () => null, enumerable: true, configurable: true });
    const enumerableAudit = auditStorageSurface(storage, looseProto, port.methods, port.fields);
    assert.deepEqual(enumerableAudit.enumerable, ["listProjects"]);

    // Probe B: synthetic api source reintroducing dead wrappers -> checker must flag them.
    const mutantApi = [
      "export interface SuperfishApiClient {",
      "  listAttentionItems(filters?: unknown): Promise<unknown>;",
      "  runBackup(): Promise<unknown>;",
      "}",
      "export function nudgeKr(projectKey: string): Promise<unknown> { return Promise.resolve(); }",
    ].join("\n");
    assert.deepEqual(findApiRegressions(mutantApi), ["listAttentionItems", "nudgeKr"]);

    // Probe C: one appended byte in an archived copy must change the normalized blob id.
    const drifted = join(tempDir, "drifted-archive.mjs");
    const original = readFileSync(join(PLUGIN_DIR, ARCHIVE_REL, "migrate-session-presets.mjs"), "utf8");
    writeFileSync(drifted, `${original}\n// mutation-probe\n`, "utf8");
    assert.notEqual(normalizedGitBlobId(drifted), ARCHIVED_BLOBS["migrate-session-presets.mjs"]);

    // Probe D: the retired-script reference scanner must catch a re-introduced active reference.
    assert.equal(RETIRED_SCRIPT_REF.exec("node scripts/migrate-session-presets.mjs --apply")?.[0], "migrate-session-presets");
  });
} finally {
  try { storage?.close(); } catch { /* ignore */ }
  rmSync(tempDir, { recursive: true, force: true });
}

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-y03-cleanup] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
