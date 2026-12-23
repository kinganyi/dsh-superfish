/**
 * Runtime view of `lib/build-stamp.json` (`src/host/build-info.ts`).
 *
 * Build identity is read once per host process and is deliberately separate from the storage
 * schema edition (`edition` / `user_version`). Reading never throws: a missing, legacy or
 * malformed stamp degrades to "unknown" values so `/health` and boot stay available.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface PluginBuildInfo {
  readonly packageVersion: string;
  readonly gitCommit: string;
  readonly gitDirty: boolean | null;
  readonly buildId: string;
  readonly builtAt: string;
}

export const UNKNOWN_PLUGIN_BUILD_INFO: PluginBuildInfo = Object.freeze({
  packageVersion: "unknown",
  gitCommit: "unknown",
  gitDirty: null,
  buildId: "unknown",
  builtAt: "unknown",
});

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 200) : null;
}

/** Pure parser for a build-stamp JSON document; never throws. */
export function parsePluginBuildInfo(raw: string): PluginBuildInfo {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return UNKNOWN_PLUGIN_BUILD_INFO;
    const rec = parsed as Record<string, unknown>;
    return {
      packageVersion: text(rec.packageVersion) ?? "unknown",
      gitCommit: text(rec.gitCommit) ?? "unknown",
      gitDirty: typeof rec.gitDirty === "boolean" ? rec.gitDirty : null,
      buildId: text(rec.buildId) ?? "unknown",
      builtAt: text(rec.builtAt) ?? "unknown",
    };
  } catch {
    return UNKNOWN_PLUGIN_BUILD_INFO;
  }
}

function candidateStampPaths(): string[] {
  const here = dirname(fileURLToPath(import.meta.url));
  return [
    // Bundled host: lib/index.js + lib/build-stamp.json
    join(here, "build-stamp.json"),
    // TypeScript source (Vitest dev): src/host/build-info.ts -> <repo>/lib/build-stamp.json
    join(here, "..", "..", "lib", "build-stamp.json"),
  ];
}

let cached: PluginBuildInfo | null = null;

/**
 * Read build identity from `lib/build-stamp.json`.
 * Pass an explicit path in tests; the default lookup is cached for the process lifetime.
 */
export function readPluginBuildInfo(stampPath?: string): PluginBuildInfo {
  if (stampPath === undefined && cached !== null) return cached;
  let result: PluginBuildInfo = UNKNOWN_PLUGIN_BUILD_INFO;
  const paths = stampPath === undefined ? candidateStampPaths() : [stampPath];
  for (const path of paths) {
    try {
      if (!existsSync(path)) continue;
      result = parsePluginBuildInfo(readFileSync(path, "utf8"));
      break;
    } catch {
      result = UNKNOWN_PLUGIN_BUILD_INFO;
    }
  }
  if (stampPath === undefined) cached = result;
  return result;
}
