#!/usr/bin/env node
/**
 * One-time verified ETL CLI runner:
 *   node scripts/run-etl.mjs --from <frozenRepoDir> --to <targetDataDir>
 * Uses the built `lib/index.js` or runs directly against TypeScript (Node 24+ native TS stripping).
 */
import { runEtlFromFrozen } from "../lib/index.js";

const args = process.argv.slice(2);
function flag(name) {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
}

const from = flag("--from");
const to = flag("--to");
if (!from || !to) {
  console.error("Usage: node scripts/run-etl.mjs --from <frozenSuperfishRepo> --to <targetDataDir>");
  process.exit(1);
}

const receipt = await runEtlFromFrozen({ frozenRepoDir: from, targetDataDir: to });
console.log(JSON.stringify(receipt, null, 2));
