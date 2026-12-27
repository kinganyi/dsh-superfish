import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, readdirSync, realpathSync, rmSync, rmdirSync, statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { containsUnredactedCredential } from "../../domain/redact.ts";
import { STORAGE_LOCATIONS_SCHEMA } from "../../domain/storage-location.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type {
  BackupFileEntry, BackupManifest, BackupRestoreService, BackupSource, CreateBackupOptions,
} from "../../storage/backup-restore-service.ts";

export const DB_KINDS = ["control", "memory", "corpus"] as const;
const ASSET_DIRS = ["docs", "attachments", "avatar", "avatars", "blobs", "station-artifacts", "desktop-presence"];
const CONFIG_FILES = ["storage-locations.json", "companion-v2.json", "etl-receipt.json", "settings.json", "config.json"];
const TEMPORARY = /^(?:staging|\.tmp|\.superfish\.lock|\.building-.*)$|(?:-wal|-shm|-journal|\.tmp)$/i;
const PRIVATE_FILE = /^(?:\.env(?:\..*)?|\.credentials.*|id_rsa|id_ed25519)$|\.(?:pem|key|p12|pfx)$/i;
export const BACKUP_ID = /^bk-\d{8}-\d{6}-[a-f0-9]{10}$/;

export class BackupRestoreError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BackupRestoreError";
    this.code = code;
  }
}

export function excludedPrivateAssetsWarning(count: number): string {
  return `为安全起见，本次备份已排除 ${count} 个私钥/配对凭据文件（不会写入备份包）；从备份恢复后相关密钥或远端配对需重新配置。`;
}

export function digestFile(file: string, checkText = false): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(file, "r");
  try {
    let carry = "";
    for (;;) {
      const length = readSync(fd, buffer, 0, buffer.length, null);
      if (!length) return hash.digest("hex");
      hash.update(buffer.subarray(0, length));
      if (!checkText) continue;
      const chunk = carry + buffer.toString("utf8", 0, length);
      if (containsUnredactedCredential(chunk)) throw new BackupRestoreError("UNSAFE_ASSET", "文件含敏感信息，未生成备份");
      carry = chunk.slice(-4096);
    }
  } finally { closeSync(fd); }
}

export function isBackupAsset(name: string): boolean {
  const parts = name.split("/");
  return (CONFIG_FILES.includes(name) || (parts.length > 1 && ASSET_DIRS.includes(parts[0]!))) &&
    parts.every(part => !!part && !/[\\:\0]|[. ]$/.test(part) && !TEMPORARY.test(part) && !PRIVATE_FILE.test(part));
}

function regular(file: string, directory: boolean): void {
  const stat = lstatSync(file);
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile())) {
    throw new BackupRestoreError("INVALID_SOURCE_PATH", "备份文件不允许链接或特殊文件");
  }
}

/** Derive the root only from a trusted constructor argument or the registered control handle. */
export function controlRoot(db?: SqlDatabase): string | undefined {
  const main = db?.prepare("PRAGMA database_list").all().find(row => row.name === "main");
  const file = String(main?.file ?? "");
  return file && basename(file).toLowerCase() === "control.sqlite" ? dirname(file) : undefined;
}

export function discoverBackupSources(dataDir: string): BackupSource[] {
  let corpusRoot = dataDir;
  const file = join(dataDir, "storage-locations.json");
  if (existsSync(file)) {
    regular(file, false);
    const cfg = JSON.parse(readFileSync(file, "utf8"));
    // Never run loadStorageLocations here: it can perform write-side recovery.
    if (cfg?.corpusRoot != null) {
      if (cfg.schema !== STORAGE_LOCATIONS_SCHEMA || typeof cfg.corpusRoot !== "string" || !isAbsolute(cfg.corpusRoot)) {
        throw new BackupRestoreError("INVALID_SOURCE_PATH", "语料库位置配置无效");
      }
      corpusRoot = resolve(cfg.corpusRoot);
    }
  }
  return DB_KINDS.map(kind => ({ kind, path: join(kind === "corpus" ? corpusRoot : dataDir, `${kind}.sqlite`) }));
}

export function collectBackupFiles(
  dataDir: string,
  destDir: string,
  onExcluded?: (relPath: string, reason: string) => void,
): string[] {
  const files: string[] = [];
  function walk(name: string): void {
    const dir = join(dataDir, name);
    regular(dir, true);
    const rel = relative(realpathSync(dir), realpathSync(destDir));
    if (!rel || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))) {
      throw new BackupRestoreError("INVALID_DEST_DIR", "备份目标不能位于附件或文档目录内");
    }
    for (const child of readdirSync(dir, { withFileTypes: true })) {
      if (TEMPORARY.test(child.name)) continue;
      const nested = `${name}/${child.name}`;
      // A private key / credential filename is never packed into a backup. Skip it and let
      // the caller record it in the manifest exclusion list; the rest of the backup goes on.
      if (PRIVATE_FILE.test(child.name)) { onExcluded?.(nested, "private_key_excluded"); continue; }
      if (!isBackupAsset(nested)) throw new BackupRestoreError("UNSAFE_ASSET", "请先移走敏感文件或检查文件名");
      if (child.isDirectory()) walk(nested);
      else { regular(join(dataDir, nested), false); files.push(nested); }
    }
  }
  for (const dir of ASSET_DIRS) if (existsSync(join(dataDir, dir))) walk(dir);
  for (const file of CONFIG_FILES) {
    if (existsSync(join(dataDir, file))) { regular(join(dataDir, file), false); files.push(file); }
  }
  return files.sort();
}

function removeEmptyParents(building: string, dir: string): void {
  let current = dir;
  while (current.length > building.length) {
    try {
      if (readdirSync(current).length > 0) return;
      rmdirSync(current);
    } catch { return; }
    current = dirname(current);
  }
}

export function snapshotAssets(
  dataDir: string,
  destDir: string,
  building: string,
  onExcluded?: (relPath: string, reason: string) => void,
): BackupFileEntry[] {
  const entries: BackupFileEntry[] = [];
  for (const relPath of collectBackupFiles(dataDir, destDir, onExcluded)) {
    const src = join(dataDir, relPath);
    const dst = join(building, relPath);
    regular(src, false);
    const before = statSync(src);
    mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
    copyFileSync(src, dst, constants.COPYFILE_EXCL);
    const after = statSync(src);
    const size = statSync(dst).size;
    if (before.mtimeMs !== after.mtimeMs || before.size !== size || after.size !== size) {
      throw new BackupRestoreError("SNAPSHOT_FAILED", "备份期间文件发生变化");
    }
    const checkText = /\.(?:json|jsonl|ya?ml|toml|md|txt|xml|ini|csv)$/i.test(relPath);
    let sha256: string;
    try {
      sha256 = digestFile(dst, checkText);
    } catch (err) {
      if (err instanceof BackupRestoreError && err.code === "UNSAFE_ASSET") {
        // Never leave the copied credential-bearing file behind: remove the copy before
        // recording the exclusion and continuing with the remaining assets.
        try { rmSync(dst, { force: true }); } catch { /* best effort */ }
        removeEmptyParents(building, dirname(dst));
        onExcluded?.(relPath, "credential_content_excluded");
        continue;
      }
      throw err;
    }
    entries.push({ kind: "asset", relPath, relativeName: relPath, size, sizeBytes: size, sha256 });
  }
  return entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

export interface BackupIdentity { pluginVersion?: string; gitCommit?: string; hostDshVersion?: string }
export function backupIdentity(options: BackupIdentity) {
  const here = dirname(fileURLToPath(import.meta.url));
  const bundled = basename(here) === "lib";
  const root = resolve(here, bundled ? ".." : "../../..");
  let pluginVersion = "unknown", gitCommit = "unknown";
  try {
    if (bundled) {
      const stamp = JSON.parse(readFileSync(join(here, "build-stamp.json"), "utf8"));
      pluginVersion = stamp.packageVersion ?? pluginVersion;
      gitCommit = stamp.gitCommit ?? gitCommit;
    } else {
      pluginVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
      if (!options.gitCommit && existsSync(join(root, ".git"))) {
        gitCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, timeout: 2000, windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
      }
    }
  } catch { /* A source export may have no Git metadata. Never invent a build id. */ }
  return { pluginVersion: options.pluginVersion ?? pluginVersion, gitCommit: options.gitCommit ?? gitCommit,
    hostDshVersion: options.hostDshVersion ?? "unknown" };
}

/** Engine adapter. The same service performs publication, verification and retention for the route and engine. */
export class BackupOrchestrator {
  readonly service: BackupRestoreService;
  readonly dataDir: string;
  constructor(service: BackupRestoreService, dataDir: string) {
    this.service = service;
    this.dataDir = resolve(dataDir);
  }
  runBackup(options: Omit<CreateBackupOptions, "sources">) {
    return this.service.createBackup({ ...options, sources: undefined,
      destDir: options.destDir ?? join(this.dataDir, "backups") });
  }
  listBackups(root = join(this.dataDir, "backups")): BackupManifest[] {
    if (!existsSync(root)) return [];
    const list: BackupManifest[] = [];
    for (const item of readdirSync(root, { withFileTypes: true })) {
      if (!item.isDirectory() || !BACKUP_ID.test(item.name)) continue;
      const file = join(root, item.name, "manifest.json");
      try {
        regular(file, false);
        const m = JSON.parse(readFileSync(file, "utf8"));
        if (m?.formatTag === "sf-backup-v1" && m.backupId === item.name && typeof m.createdAt === "string" &&
            Array.isArray(m.files) && m.files.length >= 3) list.push(m);
      } catch { /* Partial/corrupt entries aren't successful runs. */ }
    }
    return list.sort((a,b) => b.createdAt.localeCompare(a.createdAt));
  }
  pruneBackups(root: string, keepLast: number) { return this.service.pruneBackups(root, keepLast); }
}
