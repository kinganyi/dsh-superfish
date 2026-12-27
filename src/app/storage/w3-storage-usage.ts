/**
 * W3 设置与备份中心 · 存储占用清单（只读统计）。
 *
 * 对三库文件、文档/附件目录与备份目录做有界的目录遍历统计：深度与条目数都有上限，
 * 超过上限即截断并如实标注 truncated，绝不对大目录做无界扫描。纯读取，不写盘。
 */
import { existsSync, lstatSync, readdirSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";

export const W3_USAGE_MAX_DEPTH = 4;
export const W3_USAGE_MAX_ENTRIES = 20_000;

export interface W3UsageEntry {
  readonly key: string;
  readonly label: string;
  readonly path: string;
  readonly kind: "file" | "dir";
  readonly exists: boolean;
  readonly bytes: number;
  readonly files: number;
  readonly truncated: boolean;
}

export interface W3UsageDisk {
  readonly availableBytes: number;
  readonly totalBytes: number;
  readonly probed: boolean;
}

export interface W3UsageReport {
  readonly generatedAt: string;
  readonly dataDir: string;
  readonly entries: readonly W3UsageEntry[];
  readonly totalBytes: number;
  readonly dataDirBytes: number;
  readonly dataDirTruncated: boolean;
  readonly scannedEntries: number;
  readonly truncated: boolean;
  readonly scanMs: number;
  readonly disk: W3UsageDisk | null;
  readonly limits: { readonly maxDepth: number; readonly maxEntries: number };
}

interface Budget {
  remaining: number;
  scanned: number;
  truncated: boolean;
}

function kindOf(entry: string): "file" | "dir" | null {
  try {
    const st = lstatSync(entry);
    if (st.isSymbolicLink()) return null;
    if (st.isFile()) return "file";
    if (st.isDirectory()) return "dir";
    return null;
  } catch {
    return null;
  }
}

/** Bounded synchronous walk. Symlinks are never followed; errors count as empty. */
export function measureDirectory(
  root: string,
  budget: Budget,
  maxDepth: number = W3_USAGE_MAX_DEPTH,
): { bytes: number; files: number; truncated: boolean } {
  let bytes = 0;
  let files = 0;
  let truncated = false;
  if (budget.remaining <= 0) return { bytes: 0, files: 0, truncated: true };
  const stack: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let dirents;
    try {
      dirents = readdirSync(current.path, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      if (budget.remaining <= 0) {
        budget.truncated = true;
        return { bytes, files, truncated: true };
      }
      budget.remaining -= 1;
      budget.scanned += 1;
      const full = join(current.path, dirent.name);
      if (dirent.isSymbolicLink()) continue;
      if (dirent.isFile()) {
        try {
          bytes += statSync(full).size;
          files += 1;
        } catch {
          /* unreadable file is simply not counted */
        }
      } else if (dirent.isDirectory()) {
        if (current.depth + 1 > maxDepth) {
          truncated = true;
          budget.truncated = true;
          continue;
        }
        stack.push({ path: full, depth: current.depth + 1 });
      }
    }
  }
  return { bytes, files, truncated };
}

function measureFile(file: string): { exists: boolean; bytes: number } {
  try {
    const st = statSync(file);
    return st.isFile() ? { exists: true, bytes: st.size } : { exists: false, bytes: 0 };
  } catch {
    return { exists: false, bytes: 0 };
  }
}

function diskInfo(path: string): W3UsageDisk | null {
  try {
    const stats = statfsSync(path);
    const bsize = Number(stats.bsize);
    const bavail = Number(stats.bavail);
    const total = Number(stats.blocks) * bsize;
    if (!Number.isFinite(bsize) || bsize <= 0 || !Number.isFinite(bavail) || bavail < 0) return null;
    return {
      availableBytes: Math.floor(bavail * bsize),
      totalBytes: Number.isFinite(total) ? Math.floor(total) : -1,
      probed: true,
    };
  } catch {
    return null;
  }
}

/**
 * Build the storage usage list. `corpusPath` may point elsewhere (storage-locations.json);
 * the caller passes the discovered path. Never throws.
 */
export function measureStorageUsage(
  dataDir: string,
  options: { readonly corpusPath?: string; readonly now?: () => Date } = {},
): W3UsageReport {
  const started = Date.now();
  const budget: Budget = { remaining: W3_USAGE_MAX_ENTRIES, scanned: 0, truncated: false };
  const corpusPath = options.corpusPath ?? join(dataDir, "corpus.sqlite");
  const entries: W3UsageEntry[] = [];

  const fileSpecs: Array<{ key: string; label: string; path: string }> = [
    { key: "control", label: "控制库 control.sqlite", path: join(dataDir, "control.sqlite") },
    { key: "memory", label: "记忆库 memory.sqlite", path: join(dataDir, "memory.sqlite") },
    { key: "corpus", label: "语料库 corpus.sqlite", path: corpusPath },
  ];
  for (const spec of fileSpecs) {
    const measured = measureFile(spec.path);
    entries.push({
      key: spec.key,
      label: spec.label,
      path: spec.path,
      kind: "file",
      exists: measured.exists,
      bytes: measured.bytes,
      files: measured.exists ? 1 : 0,
      truncated: false,
    });
  }

  const dirSpecs: Array<{ key: string; label: string; path: string }> = [
    { key: "docs", label: "文档目录 docs", path: join(dataDir, "docs") },
    { key: "attachments", label: "附件目录 attachments", path: join(dataDir, "attachments") },
    { key: "blobs", label: "记忆附件 blobs", path: join(dataDir, "blobs") },
    { key: "avatars", label: "形象资源 avatars", path: join(dataDir, "avatars") },
    { key: "backups", label: "备份目录 backups", path: join(dataDir, "backups") },
    { key: "backup-sandboxes", label: "隔离演练沙箱 backup-sandboxes", path: join(dataDir, "backup-sandboxes") },
  ];
  for (const spec of dirSpecs) {
    const exists = existsSync(spec.path);
    let result = { bytes: 0, files: 0, truncated: false };
    if (exists && kindOf(spec.path) === "dir") result = measureDirectory(spec.path, budget);
    entries.push({
      key: spec.key,
      label: spec.label,
      path: spec.path,
      kind: "dir",
      exists,
      bytes: result.bytes,
      files: result.files,
      truncated: result.truncated,
    });
  }

  const totalBytes = entries.reduce((sum, item) => sum + item.bytes, 0);
  const dataDirMeasure = existsSync(dataDir) ? measureDirectory(dataDir, budget) : { bytes: 0, files: 0, truncated: false };

  return {
    generatedAt: (options.now ?? (() => new Date()))().toISOString(),
    dataDir,
    entries,
    totalBytes,
    dataDirBytes: dataDirMeasure.bytes,
    dataDirTruncated: dataDirMeasure.truncated,
    scannedEntries: budget.scanned,
    truncated: budget.truncated || dataDirMeasure.truncated,
    scanMs: Date.now() - started,
    disk: diskInfo(dataDir),
    limits: { maxDepth: W3_USAGE_MAX_DEPTH, maxEntries: W3_USAGE_MAX_ENTRIES },
  };
}
