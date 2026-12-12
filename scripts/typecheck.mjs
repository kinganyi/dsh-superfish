#!/usr/bin/env node
/**
 * Strict TypeScript type-check gate (`tsc --noEmit`, ZERO errors tolerated).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  PLUGIN_DIR,
  resolveReactTypePaths,
  resolveTsc,
  resolveTypeRoots,
} from "./toolchain.mjs";

const tsc = resolveTsc();
const typeRoots = resolveTypeRoots();
if (!tsc || typeRoots.length === 0) {
  console.error(
    JSON.stringify({
      status: "FAIL",
      reason: !tsc ? "typescript_not_found" : "type_roots_not_found",
      note: "Cannot verify types without tsc and @types (unknown is NOT pass).",
    }),
  );
  process.exit(1);
}

const reactTypes = resolveReactTypePaths();
const tmpDir = join(PLUGIN_DIR, ".tmp");
mkdirSync(tmpDir, { recursive: true });
const checkTsconfig = join(tmpDir, "tsconfig.typecheck.json");
const compilerOptions = {
  typeRoots,
  types: ["node"],
};
if (reactTypes) {
  compilerOptions.paths = {
    react: [reactTypes.react],
    "react/jsx-runtime": [reactTypes.jsxRuntime],
  };
}
writeFileSync(
  checkTsconfig,
  `${JSON.stringify(
    {
      extends: "../tsconfig.json",
      compilerOptions,
      include: ["../src/**/*.ts", "../src/**/*.tsx"],
    },
    null,
    2,
  )}\n`,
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
