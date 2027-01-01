/**
 * Pure local classification / markdown builders for the memory intake flow.
 *
 * Everything here is deterministic and evidence based: no model calls, no clock,
 * no random values. Same input -> same Vault markdown bytes, which is what makes
 * confirm retries idempotent by content hash.
 */
import { sha256Hex } from "../../../domain/hashing.ts";
import { containsUnredactedCredential } from "../../../domain/redact.ts";
import { parseVaultMarkdown } from "../../../domain/vault-push.ts";
import type {
  MemoryIntakeKind,
  MemoryIntakeSkipCategory,
  MemoryIntakeSummaryStatus,
} from "./types.ts";

const ALLOWED_EXTS = new Set([".md", ".txt", ".csv", ".json", ".yml", ".yaml"]);

export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i).toLowerCase() : "";
}

export function isAllowedTextExt(name: string): boolean {
  return ALLOWED_EXTS.has(extOf(name));
}

const RESERVED_SEGMENTS = new Set([".superfish", ".git", ".tmp"]);
const DEVICE_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Make one path segment safe for the Vault (Windows-safe, no wikilink syntax, bounded). */
export function sanitizeVaultSegment(raw: string, maxLen = 60): string {
  let s = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  s = s.replace(/[<>:"/\\|?*\[\]#]/g, "_").replace(/\s+/g, " ").trim();
  s = s.replace(/^\.+/, "").replace(/[. ]+$/g, "");
  if (DEVICE_NAME_RE.test(s.split(".")[0] ?? "")) s = `_${s}`;
  if (RESERVED_SEGMENTS.has(s.toLowerCase())) s = `_${s}`;
  if (s.length > maxLen) s = s.slice(0, maxLen).replace(/[. ]+$/g, "");
  return s || "未命名";
}

/** Stable folder namespace that never reveals the absolute source path. */
export function folderSlugFor(rootDir: string, folderLabel: string): string {
  const label = sanitizeVaultSegment(folderLabel, 24);
  return `${label}-${sha256Hex(rootDir).slice(0, 8)}`;
}

/** Deterministic Vault path + unique stem for one source file. */
export function vaultRelPathFor(folderSlug: string, sourceRelPath: string): { readonly vaultRelPath: string; readonly vaultStem: string } {
  const parts = sourceRelPath.replace(/\\/g, "/").split("/").filter(Boolean);
  const file = parts.pop() ?? "note";
  const ext = extOf(file);
  const rawStem = ext ? file.slice(0, -ext.length) : file;
  const hash6 = sha256Hex(`${folderSlug}/${sourceRelPath}`).slice(0, 6);
  const stem = `${sanitizeVaultSegment(rawStem, 40)}-${hash6}`;
  const dirs = parts.map((p) => sanitizeVaultSegment(p, 32));
  const vaultRelPath = ["导入记忆", folderSlug, ...dirs, `${stem}.md`].join("/");
  return { vaultRelPath, vaultStem: stem };
}

/** True when a `.json` / `.yaml` file is clearly malformed and must be listed as unparseable. */
export function unparseableReason(relPath: string, content: string): string | null {
  const ext = extOf(relPath);
  if (ext === ".json") {
    try {
      JSON.parse(content);
    } catch {
      return "JSON 格式无法解析，已跳过";
    }
    return null;
  }
  if (ext === ".yml" || ext === ".yaml") {
    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      if (/^[ \t]*\t/.test(line) && line.trim().length > 0) {
        return "YAML 缩进包含制表符，无法解析，已跳过";
      }
    }
    const meaningful = lines.filter((l) => l.trim().length > 0 && !/^\s*#/.test(l));
    if (meaningful.length > 0) {
      const hasMapping = meaningful.some((l) => /^\s*(?:-\s+)?[^:#\s][^:]*:/.test(l));
      const hasSequence = meaningful.some((l) => /^\s*-\s+/.test(l));
      if (!hasMapping && !hasSequence && meaningful.length > 1) {
        return "YAML 结构无法解析，已跳过";
      }
    }
    return null;
  }
  return null;
}

export interface LocalClassification {
  readonly kind: MemoryIntakeKind;
  readonly title: string;
  readonly tags: readonly string[];
  readonly wikilinks: readonly string[];
}

/** Local (deterministic) article vs messy-fragment classification. */
export function classifyContentKind(relPath: string, content: string): MemoryIntakeKind {
  const ext = extOf(relPath);
  if (ext === ".json" || ext === ".yml" || ext === ".yaml" || ext === ".csv") return "structured";
  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return "messy";
  const chatLines = lines.filter((l) =>
    /^(?:user|assistant|human|ai|system|me|you|bot|我|用户|助手|机器人|提问|回复)\s*[:：]/i.test(l)).length;
  if (chatLines >= 2 && chatLines / lines.length >= 0.3) return "messy";
  const heading = lines.some((l) => /^#{1,3}\s+\S/.test(l));
  if (heading && lines.length >= 3) return "article";
  const avg = lines.reduce((n, l) => n + l.length, 0) / lines.length;
  const sentenceLines = lines.filter((l) => /[。.!?！？；;]\s*$/.test(l) && l.length >= 20).length;
  if (avg >= 24 && sentenceLines >= 2) return "article";
  if (content.length >= 500 && avg >= 18) return "article";
  return "messy";
}

export function sanitizeTitle(raw: string, fallback: string): string {
  let t = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  t = t.replace(/^#+\s*/, "").replace(/\[\[|\]\]/g, "");
  if (!t) t = fallback;
  return t.slice(0, 80) || "未命名资料";
}

export function sanitizeTag(raw: unknown): string {
  if (typeof raw !== "string") return "";
  let t = raw.trim().replace(/^#+/, "").replace(/^\[\[|\]\]$/g, "");
  t = t.replace(/[^A-Za-z0-9\u4e00-\u9fff_\-/]/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  if (!t || t.length > 24) t = t.slice(0, 24);
  if (!t || /^\d+$/.test(t) || /^(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(t)) return "";
  return t;
}

export function mergeTags(local: readonly string[], extra: readonly unknown[] = []): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [...local, ...extra]) {
    const tag = sanitizeTag(raw);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 8) break;
  }
  return out;
}

export function localClassify(folderLabel: string, relPath: string, content: string): LocalClassification {
  const ext = extOf(relPath);
  const file = relPath.replace(/\\/g, "/").split("/").pop() ?? relPath;
  const rawStem = ext ? file.slice(0, -ext.length) : file;
  const kind = classifyContentKind(relPath, content);
  const parsedMd = ext === ".md" || ext === ".txt" || ext === ".markdown"
    ? parseVaultMarkdown(`${rawStem}.md`, content)
    : null;
  const title = sanitizeTitle(parsedMd?.title || "", rawStem);
  const rawTags: string[] = [];
  if (parsedMd) {
    for (const t of parsedMd.extractedTags) rawTags.push(t.tag);
  }
  // Folder context: a real path segment is evidence for a topic tag.
  const dirs = relPath.replace(/\\/g, "/").split("/").slice(0, -1).filter(Boolean);
  const lastDir = dirs[dirs.length - 1];
  if (lastDir) rawTags.push(lastDir);
  rawTags.push(folderLabel);
  const tags = mergeTags(rawTags).slice(0, 4);
  const wikilinks: string[] = [];
  const seenLink = new Set<string>();
  for (const wl of parsedMd?.wikilinks ?? []) {
    const norm = wl.targetNorm.trim().toLowerCase();
    if (!norm || seenLink.has(norm)) continue;
    seenLink.add(norm);
    wikilinks.push(norm);
  }
  return { kind, title, tags, wikilinks };
}

/** True only when the original text literally mentions the target (local evidence). */
export function contentMentionsTarget(content: string, candidates: readonly string[]): boolean {
  const hay = content.toLowerCase();
  return candidates.some((c) => {
    const needle = c.trim().toLowerCase().replace(/\.md$/, "");
    return needle.length >= 2 && hay.includes(needle);
  });
}

export interface VaultMarkdownInput {
  readonly title: string;
  readonly tags: readonly string[];
  readonly relPath: string;
  readonly contentSha256: string;
  readonly folderSlug: string;
  readonly kind: MemoryIntakeKind;
  readonly summary: string;
  readonly summaryStatus: MemoryIntakeSummaryStatus;
  readonly summaryModel?: string;
  readonly summaryError?: string;
  readonly linkedStems: readonly string[];
  readonly sourceText: string;
}

export function kindLabel(kind: MemoryIntakeKind): string {
  switch (kind) {
    case "article": return "完整文档";
    case "structured": return "结构化资料";
    default: return "片段/对话";
  }
}

export function skipCategoryLabel(category: MemoryIntakeSkipCategory): string {
  switch (category) {
    case "blacklist": return "黑名单/密钥文件";
    case "large": return "超过 512KB";
    case "unsupported": return "不支持的类型";
    case "unreadable": return "空白或不可读";
    case "sensitive": return "含敏感信息";
    case "unparseable": return "无法解析";
    case "duplicate": return "重复内容";
    default: return "其他";
  }
}

function oneLine(text: string): string {
  return String(text ?? "").replace(/\r?\n/g, " ").trim();
}

/**
 * Build the Vault Markdown for one source file. The original text is kept verbatim
 * under `## 原文`; AI summaries live in a clearly labelled section above it.
 */
export function buildVaultMarkdown(input: VaultMarkdownInput): string {
  const title = sanitizeTitle(input.title, "未命名资料");
  const tags = input.tags.map(sanitizeTag).filter(Boolean);
  const lines: string[] = [
    "---",
    `title: ${JSON.stringify(title)}`,
    `tags: ${JSON.stringify(tags)}`,
    `intake: "memory-intake"`,
    `source_path: ${JSON.stringify(oneLine(input.relPath))}`,
    `source_sha256: ${JSON.stringify(input.contentSha256)}`,
    `source_folder: ${JSON.stringify(input.folderSlug)}`,
    `source_kind: ${JSON.stringify(input.kind)}`,
    `summary_status: ${JSON.stringify(input.summaryStatus)}`,
  ];
  if (input.summaryModel) lines.push(`summary_model: ${JSON.stringify(oneLine(input.summaryModel))}`);
  lines.push(
    "---",
    "",
    `# ${title}`,
    "",
    `> 来源文件：${oneLine(input.relPath)} · 内容哈希：sha256:${input.contentSha256}`,
    `> 整理方式：${kindLabel(input.kind)}；原文完整保留在文末，原文为事实依据。`,
    "",
  );
  if (input.summaryStatus === "ai" && input.summary.trim()) {
    lines.push(
      "## AI 摘要（AI 生成，原文为事实依据）",
      "",
      oneLine(input.summary),
      "",
      `> 本摘要由 ${oneLine(input.summaryModel || "DSH 默认模型")} 生成；原文为事实依据。`,
      "",
    );
  } else if (input.summaryStatus === "failed") {
    lines.push(
      "## AI 摘要（未生成）",
      "",
      `摘要生成失败：${oneLine(input.summaryError || "模型不可用")}。未生成任何替代摘要，原文完整保留。`,
      "",
    );
  } else {
    lines.push(
      "## AI 摘要（未生成）",
      "",
      "本次未开启 AI 分析，未生成摘要，原文完整保留。",
      "",
    );
  }
  if (input.linkedStems.length > 0) {
    lines.push("## 相关文档（原文提及）", "");
    for (const stem of input.linkedStems) lines.push(`- [[${stem}]]`);
    lines.push("");
  }
  lines.push("## 原文", "", input.sourceText.replace(/\r\n/g, "\n"), "");
  const out = lines.join("\n");
  if (containsUnredactedCredential(out)) {
    throw new Error("SENSITIVE_CONTENT_BLOCKED");
  }
  return out;
}

export interface MemoryDraftInput {
  readonly title: string;
  readonly summary: string;
  readonly relPath: string;
  readonly contentSha256: string;
  readonly docId: string;
  readonly kind: MemoryIntakeKind;
  readonly tags: readonly string[];
  readonly modelLabel: string;
}

/** Build the memory entry draft for an AI-generated summary (never called without a real summary). */
export function buildMemoryDraft(input: MemoryDraftInput): {
  readonly title: string;
  readonly body: string;
  readonly kind: "lesson" | "fact";
  readonly tags: string[];
} {
  const title = `资料摘要：${sanitizeTitle(input.title, "未命名资料")}`.slice(0, 80);
  const body = [
    input.summary.trim(),
    "",
    `来源文件：${oneLine(input.relPath)}`,
    `内容哈希：sha256:${input.contentSha256}`,
    `说明：本条摘要由 AI 生成（${oneLine(input.modelLabel || "DSH 默认模型")}），原文为事实依据；原文已存入知识库文档 ${input.docId}。`,
  ].join("\n").slice(0, 2000);
  return {
    title,
    body,
    kind: input.kind === "messy" ? "lesson" : "fact",
    tags: input.tags.slice(0, 8),
  };
}
