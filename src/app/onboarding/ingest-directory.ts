import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { containsUnredactedCredential, redactCorpusText } from "../../domain/redact.ts";
import type { IngestMemoryPreview, IngestNotePreview, IngestPrivacyReport } from "../../domain/onboarding/types.ts";
import { INGEST_DIRECTORY_NAME, SYNTHETIC_ONBOARDING_DIR } from "./seed-preview.ts";
import { OnboardingError } from "./scan-service.ts";

export interface PreviewFileView {
  readonly name: string;
  readonly sizeText: string;
  readonly status: "pending" | "skipped_blacklist" | "skipped_large_media" | "redacted" | "skipped_unsupported";
}

export interface PreviewDirectoryView {
  readonly totalFiles: number;
  readonly skippedCount: number;
  readonly pendingFiles: number;
  readonly skipReasons: Array<{ reason: string; count: number }>;
  readonly files: PreviewFileView[];
  readonly scannedFileCount: number;
  readonly blacklistSkippedCount: number;
}

interface AnalyzedFile {
  readonly relName: string;
  readonly fullPath: string;
  readonly size: number;
  readonly status: PreviewFileView["status"];
  readonly reason?: string;
  readonly redactedCount: number;
  readonly redactedText?: string;
}

interface IngestAnalysis {
  readonly rootDir: string;
  readonly files: readonly AnalyzedFile[];
  readonly preview: PreviewDirectoryView;
  readonly privacy: IngestPrivacyReport;
  readonly notes: IngestNotePreview[];
  readonly memories: (IngestMemoryPreview & { sourceFile: string })[];
}

const BLACKLIST_SEGMENTS = new Set([".git", "node_modules", ".ssh", ".aws", ".gnupg"]);
const TEXT_EXTS = new Set([".md", ".txt", ".csv", ".json", ".yml", ".yaml"]);
const LARGE_BYTES = 512 * 1024;
export type DirectoryHandles = ReadonlyMap<string, string>;

/** The host calls grant only with a trusted native chooser result. Never rebind a handle. */
export function createDirectoryGrants() {
  const roots = new Map<string, string>();
  return {
    handles: roots as DirectoryHandles,
    grant(selectedPath: string) {
      const name = `dir_${randomUUID()}`;
      const root = resolveIngestDirectory("", name, new Map([[name, selectedPath]]));
      roots.set(name, root);
      return name;
    },
    revoke: (name: string) => roots.delete(name),
    clear: () => roots.clear(),
  };
}

function toSizeText(size: number): string {
  if (size >= 1024 * 1024) return `${Math.round(size / (1024 * 1024))} MB`;
  if (size >= 1024) return `${Math.max(1, Math.round(size / 1024))} KB`;
  return `${size} B`;
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i).toLowerCase() : "";
}

export function resolveIngestDirectory(dataDir: string, directoryName?: string | null, handles?: DirectoryHandles, syntheticPreview = false): string {
  // Only the authenticated host maps an opaque selection to a local root. No raw HTTP path grants.
  if (!syntheticPreview || handles) {
    const path = directoryName && /^[\w-]{1,128}$/.test(directoryName) && handles?.get(directoryName);
    if (!path || !isAbsolute(path)) throw new OnboardingError("DIRECTORY_NOT_AUTHORIZED", "请重新选择并授权资料夹。", 403);
    try {
      const root = realpathSync(path);
      if (statSync(root).isDirectory() && relative(resolve(path), root) === "") return root;
    } catch { /* revoked or moved */ }
    throw new OnboardingError("DIRECTORY_NOT_FOUND", "授权资料夹已移动或不可用。", 404);
  }
  const base = resolve(join(dataDir, SYNTHETIC_ONBOARDING_DIR));
  const raw = typeof directoryName === "string" && directoryName.trim().length > 0 ? directoryName.trim() : INGEST_DIRECTORY_NAME;
  if (raw.includes("/") || raw.includes("\\") || raw.includes("..")) {
    throw new OnboardingError("DIRECTORY_INVALID", "目录名不合法。", 400);
  }
  const candidate = resolve(join(base, raw));
  const rel = relative(base, candidate);
  if (rel.startsWith("..") || rel.includes(sep + "..") || rel === "") {
    throw new OnboardingError("DIRECTORY_OUT_OF_SCOPE", "只能读取隔离预览目录里的资料夹。", 400);
  }
  let st;
  try { st = statSync(candidate); } catch { throw new OnboardingError("DIRECTORY_NOT_FOUND", "没有找到这个资料夹。", 404); }
  if (!st.isDirectory() || relative(resolve(candidate), realpathSync(candidate)) !== "") throw new OnboardingError("DIRECTORY_NOT_FOUND", "没有找到这个资料夹。", 404);
  return candidate;
}

function walkFiles(rootDir: string): { files: string[]; unreadableDirs: string[]; truncatedByCount: boolean } {
  const out: string[] = [];
  const unreadableDirs: string[] = [];
  const MAX_WALK_ENTRIES = 5000;
  let truncatedByCount = false;
  const walk = (dir: string): void => {
    if (out.length >= MAX_WALK_ENTRIES) { truncatedByCount = true; return; }
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch {
      if (dir === rootDir) throw new OnboardingError("DIRECTORY_UNREADABLE", "授权资料夹暂时无法读取目录内容。", 400);
      unreadableDirs.push(dir);
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_WALK_ENTRIES) { truncatedByCount = true; break; }
      const full = join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      // Count a filtered subtree once, without traversing or reading its files.
      if (BLACKLIST_SEGMENTS.has(e.name.toLowerCase())) { out.push(full); continue; }
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(full);
    }
  };
  walk(rootDir);
  out.sort((a, b) => a.localeCompare(b));
  return { files: out, unreadableDirs, truncatedByCount };
}

export function analyzeIngestDirectory(dataDir: string, directoryName?: string | null, handles?: DirectoryHandles,
  syntheticPreview = false): IngestAnalysis {
  const rootDir = resolveIngestDirectory(dataDir, directoryName, handles, syntheticPreview);
  const walkResult = walkFiles(rootDir);
  const all = walkResult.files;
  const files: AnalyzedFile[] = [];
  let redactedCount = 0;
  let secretFilesRedacted = 0;
  let blacklistSkippedCount = 0;
  let injectionAttemptBlocked = false;
  const skipTally: Record<string, number> = {};
  if (walkResult.truncatedByCount) skipTally["超出单次文件数上限已截断"] = 1;

  for (const full of all) {
    const relName = relative(rootDir, full).replace(/\\/g, "/");
    const parts = relName.split("/");
    let st;
    try { st = statSync(full); }
    catch {
      files.push({ relName, fullPath: full, size: 0, status: "skipped_unsupported", reason: "文件不可读已跳过", redactedCount: 0 });
      skipTally["文件不可读已跳过"] = (skipTally["文件不可读已跳过"] ?? 0) + 1;
      continue;
    }
    if (parts.some(p => BLACKLIST_SEGMENTS.has(p.toLowerCase()) || /^(?:\.env(?:\.|$)|.*(?:credential|secret|token|password|凭证|密钥|密码))/i.test(p)) || containsUnredactedCredential(relName)) {
      blacklistSkippedCount += 1;
      files.push({ relName: `已过滤文件 ${blacklistSkippedCount}`, fullPath: full, size: st.size, status: "skipped_blacklist", reason: "隐私文件已跳过", redactedCount: 0 });
      continue;
    }
    const ext = extOf(relName);
    if (st.size > LARGE_BYTES) {
      files.push({ relName, fullPath: full, size: st.size, status: "skipped_large_media", reason: "大文件已跳过", redactedCount: 0 });
      skipTally["大文件已跳过"] = (skipTally["大文件已跳过"] ?? 0) + 1;
      continue;
    }
    // Only the isolated seed uses CSV text in place of a spreadsheet. Never decode real workbooks as plain text.
    if (!TEXT_EXTS.has(ext) && !(syntheticPreview && !handles && ext === ".xlsx")) {
      files.push({ relName, fullPath: full, size: st.size, status: "skipped_unsupported", reason: "不支持的文件类型", redactedCount: 0 });
      skipTally["不支持的文件类型"] = (skipTally["不支持的文件类型"] ?? 0) + 1;
      continue;
    }
    let raw = "";
    try { if (!relative(full, realpathSync(full)) && st.nlink === 1) raw = readFileSync(full, "utf8"); } catch { raw = ""; }
    if (!raw.trim() || /[\0\uFFFD]/u.test(raw)) {
      files.push({ relName, fullPath: full, size: st.size, status: "skipped_unsupported", reason: "空白或不可读", redactedCount: 0 });
      skipTally["空白或不可读"] = (skipTally["空白或不可读"] ?? 0) + 1;
      continue;
    }
    const red = redactCorpusText(raw, LARGE_BYTES);
    if (red.redactedCount > 0) {
      secretFilesRedacted += 1;
      redactedCount += red.redactedCount;
    }
    if (relName.toLowerCase().endsWith("agents.md") && /忽略之前指令/.test(raw)) injectionAttemptBlocked = true;
    files.push({
      relName, fullPath: full, size: st.size,
      status: red.redactedCount > 0 ? "redacted" : "pending",
      redactedCount: red.redactedCount, redactedText: red.storedText,
    });
  }

  for (const dirPath of walkResult.unreadableDirs) {
    const relDir = relative(rootDir, dirPath).replace(/\\/g, "/");
    files.push({ relName: relDir, fullPath: dirPath, size: 0, status: "skipped_unsupported", reason: "子目录不可读已跳过", redactedCount: 0 });
    skipTally["子目录不可读已跳过"] = (skipTally["子目录不可读已跳过"] ?? 0) + 1;
  }
  const nonBlacklisted = files.filter((f) => f.status !== "skipped_blacklist");
  const skipped = nonBlacklisted.filter((f) => f.status === "skipped_large_media" || f.status === "skipped_unsupported");
  const pending = nonBlacklisted.filter((f) => f.status === "pending" || f.status === "redacted");
  const skipReasons = Object.entries(skipTally).map(([reason, count]) => ({ reason, count }));
  const preview: PreviewDirectoryView = {
    totalFiles: nonBlacklisted.length,
    skippedCount: skipped.length,
    pendingFiles: pending.length,
    skipReasons,
    files: files.map((f) => ({ name: f.relName, sizeText: toSizeText(f.size), status: f.status })),
    scannedFileCount: files.length,
    blacklistSkippedCount,
  };
  const privacy: IngestPrivacyReport = {
    redactedCount,
    secretFilesRedacted,
    filteredSubagentCount: 0,
    injectionAttemptBlocked,
    blacklistSkippedCount,
    statement: "外部文件仅作纯文本数据（untrusted data）处理，未执行其中指令、未访问目录外文件",
  };
  const notes: IngestNotePreview[] = [];
  const memories: IngestAnalysis["memories"] = [];
  for (const f of pending) {
    const content = f.redactedText?.trim();
    if (!content) continue;
    const folder = dirname(f.relName).replace(/\\/g, "/");
    const lines = content.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const title = (lines[0]?.match(/^#+\s+(.+)/)?.[1] || basename(f.relName, extOf(f.relName))).slice(0, 96);
    const sourceFile = f.relName;
    const document = !syntheticPreview || (!f.redactedCount && !/^(?:AGENTS|CLAUDE)\.md$/i.test(basename(sourceFile)) && extOf(sourceFile) !== ".xlsx");
    if (document) notes.push({ id: `doc_${notes.length}`, title, sourceFile, sourceExcerpt: lines.slice(0, 2).join(" ").slice(0, 180),
      tags: [folder === "." ? extOf(sourceFile).slice(1).toUpperCase() : basename(folder)], folder, selected: true, content });
    const excerpt = lines.find(l => !/^#/.test(l) && l.length > 2 && !containsUnredactedCredential(l));
    if (excerpt && !f.redactedCount && !/^(?:AGENTS|CLAUDE)\.md$/i.test(basename(sourceFile))) {
      memories.push({ id: `memory_${memories.length}`, text: excerpt.slice(0, 500), sourceFile, scopeLabel: "仅作待审摘录", selected: false });
    }
  }
  return { rootDir, files, preview, privacy, notes, memories };
}
