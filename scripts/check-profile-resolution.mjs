#!/usr/bin/env node
/**
 * Read-only deployment preflight. Mirror DSH app-boot/profile.ts packageDirFromAnchor
 * and resolveBundleDir. Never load plugin code, start the host, or open a database.
 */
import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options:{
  profile:{type:"string"}, expected:{type:"string"}, "install-anchor":{type:"string"},
}});
if (!values.profile || !values.expected || !values["install-anchor"]) {
  console.error("Usage: node scripts/check-profile-resolution.mjs --profile <desktop directory> --install-anchor <app package.json> --expected <release directory>");
  process.exit(2);
}
const pkg = "dsh-superfish";
const profile = join(resolve(values.profile),"package.json");
const install = resolve(values["install-anchor"]);
const expected = realpathSync(resolve(values.expected));
const read = file => JSON.parse(readFileSync(file,"utf8").replace(/^\uFEFF/,""));
if (!existsSync(install)) throw Error("Installation anchor missing. Use the matching Electron Node for ASAR paths.");
const manifest = read(profile);
const expectedPackage = read(join(expected,"package.json"));
if (expectedPackage.name !== pkg) throw Error("Expected directory must be the dsh-superfish release root.");
const enabled = manifest.dsh?.profile?.bundles?.includes(pkg) === true;
const candidates = [];
for (const anchor of [install, profile]) {
  const path = (createRequire(anchor).resolve.paths(pkg) ?? []).map(root=>join(root,pkg))
    .find(root=>existsSync(join(root,"package.json")));
  if (path) candidates.push({anchor, path, real:realpathSync(path), version:read(join(path,"package.json")).version});
}
const first = candidates[0];
const matches = !!first && relative(expected, first.real) === "";
const missing = ["lib/index.js","lib/client.js","lib/corpus-worker.js","cordis.patch.yml"]
  .filter(path=>!existsSync(join(expected,path)));
const ok = enabled && matches && !missing.length;
console.log(JSON.stringify({ok, enabled, expected, expectedVersion:expectedPackage.version, missing, candidates},null,2));
if (!ok) {
  console.error("Release preflight failed. Verify the active profile, install anchor, bundle target and artifacts before restarting DSH.");
  process.exitCode=1;
}
