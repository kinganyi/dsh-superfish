#!/usr/bin/env node
/**
 * Strict TypeScript type-check gate (`tsc --noEmit`, ZERO errors tolerated).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PLUGIN_DIR,
  resolveCompilerOverlay,
  resolveReactTypePaths,
  resolveTsc,
  resolveTypeRoots,
} from "./toolchain.mjs";

const tsc = resolveTsc();
const overlay = resolveCompilerOverlay({
  typeRoots: resolveTypeRoots(),
  reactTypes: resolveReactTypePaths(),
});
if (!tsc || !overlay.ok) {
  const issue = overlay.issues[0];
  console.error(
    JSON.stringify({
      status: "FAIL",
      reason: !tsc ? "typescript_not_found" : issue.code,
      note: "Cannot verify types without tsc and @types (unknown is NOT pass).",
      ...(issue ? { detail: issue.message } : {}),
    }),
  );
  process.exit(1);
}

const tmpDir = join(PLUGIN_DIR, ".tmp");
mkdirSync(tmpDir, { recursive: true });
const checkTsconfig = join(tmpDir, "tsconfig.typecheck.json");
writeFileSync(
  checkTsconfig,
  `${JSON.stringify(overlay.config, null, 2)}\n`,
  "utf8",
);

try {
  execFileSync(process.execPath, [tsc.entry, "--noEmit", "-p", checkTsconfig], {
    cwd: PLUGIN_DIR,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  console.log(
    JSON.stringify({
      status: "PASS",
      tscVersion: tsc.version,
      errors: 0,
    }),
  );
  process.exit(0);
} catch (error) {
  const stdout = String(error.stdout ?? "");
  const stderr = String(error.stderr ?? "");
  const lines = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .filter((line) => /error TS\d+/.test(line));
  console.error(
    JSON.stringify(
      {
        status: "FAIL",
        tscVersion: tsc.version,
        errors: lines.length,
        diagnostics: lines.slice(0, 30),
      },
      null,
      2,
    ),
  );
  process.exit(1);
}
