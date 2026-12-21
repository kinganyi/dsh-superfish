/**
 * Remote Avatar production station assets.
 *
 * At runtime the bundle lives in `lib/index.js`; the build copies the four standalone station
 * assets next to it, so the default asset root is the directory of `import.meta.url` (never the
 * source tree, which is absent after packaging). Tests may inject an explicit `assetRoot` or
 * individual `sources` without touching the filesystem.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Tag } from "../domain/avatar.ts";

export const AVATAR_STATION_ASSET_FILENAMES = Object.freeze({
  workerV2Source: "avatar-worker-v2.mjs",
  bridgeMcpSource: "avatar-bridge-mcp.mjs",
  canaryAdapterSource: "avatar-canary-adapter.mjs",
  aclProbeSource: "avatar-acl-probe.ps1",
});

export type AvatarStationAssetKey = keyof typeof AVATAR_STATION_ASSET_FILENAMES;

export interface AvatarStationAssetSources {
  readonly workerV2Source: string;
  readonly bridgeMcpSource: string;
  readonly canaryAdapterSource: string;
  readonly aclProbeSource: string;
}

export interface AvatarStationAssetHashes {
  readonly workerV2Source: string;
  readonly bridgeMcpSource: string;
  readonly canaryAdapterSource: string;
  readonly aclProbeSource: string;
}

export interface AvatarStationAssets extends AvatarStationAssetSources {
  readonly assetRoot: string;
  /** sha256Tag over the exact UTF-8 bytes handed to the provisioner/upload. */
  readonly sha256: AvatarStationAssetHashes;
}

export type AvatarStationAssetProvider = () => AvatarStationAssets;

export interface ResolveAvatarStationAssetsOptions {
  /** Directory holding the four build assets; defaults to the directory beside the bundle. */
  readonly assetRoot?: string;
  /** Per-asset overrides (tests / advanced callers); supplied values skip disk reads. */
  readonly sources?: Partial<AvatarStationAssetSources>;
}

/** Directory of the current module; in the built plugin this is `lib/`. */
export function defaultAvatarStationAssetRoot(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/**
 * Resolve and hash the four standalone station assets. Missing/empty assets fail loudly with the
 * offending path so a stale build cannot silently provision a station with partial components.
 */
export function resolveAvatarStationAssets(options: ResolveAvatarStationAssetsOptions = {}): AvatarStationAssets {
  const assetRoot = resolve(options.assetRoot ?? defaultAvatarStationAssetRoot());
  const sources: Record<AvatarStationAssetKey, string> = {
    workerV2Source: "",
    bridgeMcpSource: "",
    canaryAdapterSource: "",
    aclProbeSource: "",
  };
  const keys = Object.keys(AVATAR_STATION_ASSET_FILENAMES) as AvatarStationAssetKey[];
  for (const key of keys) {
    const supplied = options.sources?.[key];
    if (supplied !== undefined) {
      if (typeof supplied !== "string" || supplied.length === 0) {
        throw new Error(`Avatar 驻点资产为空：${AVATAR_STATION_ASSET_FILENAMES[key]}`);
      }
      sources[key] = supplied;
      continue;
    }
    const file = join(assetRoot, AVATAR_STATION_ASSET_FILENAMES[key]);
    let content: string;
    try {
      content = readFileSync(file, "utf8");
    } catch {
      throw new Error(`Avatar 驻点资产缺失：${file}（请先执行构建）`);
    }
    if (content.length === 0) {
      throw new Error(`Avatar 驻点资产为空：${file}`);
    }
    sources[key] = content;
  }
  const sha256 = {
    workerV2Source: sha256Tag(Buffer.from(sources.workerV2Source, "utf8")),
    bridgeMcpSource: sha256Tag(Buffer.from(sources.bridgeMcpSource, "utf8")),
    canaryAdapterSource: sha256Tag(Buffer.from(sources.canaryAdapterSource, "utf8")),
    aclProbeSource: sha256Tag(Buffer.from(sources.aclProbeSource, "utf8")),
  };
  return { assetRoot, ...sources, sha256 };
}
