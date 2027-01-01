/**
 * M3 Domain Core — Personal Knowledge Base (Vault), AI Batch Ingestion,
 * KV-Cache-Safe `InjectAssembler`, and `PushEngine`.
 */
import { extractFrontmatterTags, parseYamlFrontmatter } from "./frontmatter.ts";

export interface MemoryEntryView {
  readonly entryId: string;
  readonly scopeKind: "project" | "role" | "bot" | "session";
  readonly scopeId: string;
  readonly scopeDisplayName: string;
  readonly kind: "fact" | "rule" | "lesson" | "procedure" | "episode" | "identity" | "artifact" | "preference";
  readonly title: string;
  readonly body: string;
  readonly tags: readonly string[];
  readonly sourceRefs: readonly unknown[];
  readonly trust: string;
  readonly visibility: string;
  readonly aiVisible: boolean;
  readonly status: string;
  readonly supersedesEntryId?: string | null;
  readonly contentHash: string;
  readonly confidence: number;
  readonly decayClass: string;
  readonly createdByKind: string;
  readonly createdById: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly accessCount: number;
  readonly utility: {
    readonly uses: number;
    readonly successes: number;
    readonly failures: number;
    readonly failureStreak: number;
  };
}

export interface VaultDocSummaryView {
  readonly docId: string;
  readonly rootFingerprint: string;
  readonly relPath: string;
  readonly title: string;
  readonly currentVersion: number;
  readonly presence: string;
  readonly aiVisible: boolean;
  readonly brokenLinkCount: number;
  readonly category?: string;
  readonly analysisSummary?: string;
  readonly tags?: readonly string[];
  readonly updatedAt: string;
}

export interface VaultDocDetailView extends VaultDocSummaryView {
  readonly body: string;
  readonly frontmatter: Record<string, unknown>;
  /**
   * Raw SHA-256 of the real file bytes on disk (falls back to the DB observed hash when the file
   * is missing). Editing uses this as the optimistic-lock base.
   */
  readonly contentSha256: string;
  /** The DB `observed_sha256` at the time the detail was read (after any read-time external sync). */
  readonly observedSha256?: string | null;
  /** True when the disk bytes could not be reconciled with the DB (missing / undecodable / changed). */
  readonly diskChanged?: boolean;
  /** Raw decoded Markdown from disk (BOM stripped, original EOL) for the source editor. */
  readonly sourceContent?: string;
  /** Non-persisted transient hint: set when this read triggered an out-of-band external sync to a new version. */
  readonly newlyCapturedVersion?: number;
  readonly hasBom?: boolean;
  readonly eol?: "lf" | "crlf";
  readonly outgoingLinks: ReadonlyArray<{
    readonly linkId: string;
    readonly lineNo: number;
    readonly targetRaw: string;
    readonly resolution: string;
    readonly resolvedDocId: string | null;
  }>;
  readonly backlinks: ReadonlyArray<{
    readonly fromDocId: string;
    readonly fromTitle: string;
    readonly fromRelPath: string;
    readonly lineNo: number;
  }>;
}

export type VaultEditMode = "source" | "body";

export interface VaultTrashEntryView {
  readonly trashId: string;
  readonly docId: string;
  readonly rootFingerprint: string;
  readonly originalRelPath: string;
  readonly trashRelPath: string;
  readonly title: string;
  readonly priorAiVisible: boolean;
  readonly originalVersion: number;
  readonly sourceSha256: string;
  readonly sizeBytes: number;
  readonly deletedBy: string;
  readonly deletedAt: string;
  readonly reason: string;
  readonly versionCount: number;
}

export interface VaultFailure {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  readonly detail?: Readonly<Record<string, unknown>>;
}

export type VaultDocCreateResult =
  | { readonly ok: true; readonly doc: VaultDocDetailView }
  | VaultFailure;

export type VaultDocEditResult =
  | {
      readonly ok: true;
      readonly doc: VaultDocDetailView;
      readonly unchanged: boolean;
      readonly previousSha256: string | null;
      readonly version: number;
      readonly mode: VaultEditMode;
    }
  | VaultFailure;

export type VaultTrashResult =
  | { readonly ok: true; readonly trash: VaultTrashEntryView }
  | VaultFailure;

export type VaultTrashRestoreResult =
  | {
      readonly ok: true;
      readonly doc: VaultDocDetailView;
      readonly trashId: string;
      readonly restoredVersion: number;
    }
  | VaultFailure;

export type VaultTrashPurgeResult =
  | {
      readonly ok: true;
      readonly trashId: string;
      readonly docId: string;
      readonly originalRelPath: string;
      readonly purgedAt: string;
      readonly versionCount: number;
    }
  | VaultFailure;

export interface VaultBrokenLinkView {
  readonly linkId: string;
  readonly docId: string;
  readonly docTitle: string;
  readonly docRelPath: string;
  readonly lineNo: number;
  readonly targetRaw: string;
  readonly resolution: "missing" | "ambiguous";
  readonly candidates: readonly string[];
}

export interface VaultImportBatchView {
  readonly batchId: string;
  readonly rootFingerprint: string;
  readonly sourceKind: "feishu" | "markdown" | "folder" | "ai_ingest";
  readonly sourceLabel: string;
  readonly files: readonly string[];
  readonly docIds: readonly string[];
  readonly status: "committed" | "rolled_back";
  readonly createdBy: string;
  readonly createdAt: string;
  readonly rolledBackAt: string | null;
  readonly rollbackReason: string | null;
  /** Present on fresh ingest commits: every affected doc (created AND overwritten) with exact post-tx version & aiVisible. */
  readonly affectedDocs?: ReadonlyArray<{ readonly docId: string; readonly version: number; readonly aiVisible: boolean }>;
}

export interface InjectContextBundle {
  /** Stable static prefix (BOT persona + mounted functions) — maximizes LLM KV-cache hits! */
  readonly staticPrefix: string;
  /** Dynamic turn suffix (project goal excerpt + top-K ai_visible memories). */
  readonly dynamicContext: string;
  readonly injectedMemoryIds: readonly string[];
  readonly excludedPrivateCount: number;
}

export interface PushCandidate {
  readonly pushId: string;
  readonly dedupKey: string;
  readonly category: "write_scope_overlap" | "function_circuit_break" | "vault_broken_links" | "relevant_memory";
  readonly title: string;
  readonly body: string;
  readonly score: number;
  readonly provenanceKind?: "memory" | "vault_doc" | "function" | "project";
  readonly provenanceId?: string;
  /**
   * v2.7 B2 — why this candidate was down-weighted, when the effective decay came from the shared
   * `scope:<scopeId>` attention key (a rejected/snoozed proposal in that scope). Omitted when the
   * candidate was not decayed at all or only its own local topic key applied.
   */
  readonly decayReason?: string;
}

export interface ExtractedVaultTag {
  readonly tag: string;
  readonly source: "frontmatter" | "inline";
}

export interface ParsedMarkdownDoc {
  readonly title: string;
  readonly frontmatter: Record<string, unknown>;
  readonly wikilinks: ReadonlyArray<{ readonly lineNo: number; readonly targetRaw: string; readonly targetNorm: string }>;
  readonly extractedTags: readonly ExtractedVaultTag[];
}

const PURE_NUMBER_RE = /^\d+$/;
const HEX_COLOR_RE = /^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const INLINE_TAG_RE = /(?:^|[\s,，;；(（[【「『])#([A-Za-z0-9\u4e00-\u9fff][A-Za-z0-9_\-/\u4e00-\u9fff]{0,63})/g;

function normalizeVaultTag(raw: string): string {
  return raw.trim().replace(/^#+/, "").replace(/\/+$/, "").trim();
}

/**
 * Extracts title, YAML frontmatter (including multiline lists/blocks), `[[wikilink]]` references
 * with line numbers, and deduplicated `frontmatter` + inline `#tag` entries
 * (skipping fenced code blocks, inline code spans, Markdown headings, URL anchors, pure digits & hex colors).
 */
export function parseVaultMarkdown(relPath: string, body: string): ParsedMarkdownDoc {
  const parsedFm = parseYamlFrontmatter(body, {
    lowercaseKeys: false,
    acceptDotClose: true,
  });
  const frontmatter = parsedFm.data;
  const contentStartLine = parsedFm.contentStartLine;
  const lines = body.replace(/\r\n/g, "\n").split("\n");

  const extractedTags: ExtractedVaultTag[] = [];
  const seenTagKeys = new Set<string>();
  const recordTag = (raw: string, source: "frontmatter" | "inline"): void => {
    const cleaned = normalizeVaultTag(raw);
    if (!cleaned || cleaned.length > 64) return;
    if (PURE_NUMBER_RE.test(cleaned) || HEX_COLOR_RE.test(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (seenTagKeys.has(key)) return;
    seenTagKeys.add(key);
    extractedTags.push({ tag: cleaned, source });
  };

  for (const fmTag of extractFrontmatterTags(frontmatter)) {
    recordTag(fmTag, "frontmatter");
  }

  let headingTitle = "";
  const wikilinks: Array<{ readonly lineNo: number; readonly targetRaw: string; readonly targetNorm: string }> = [];
  let inFence = false;
  let fenceMarker = "";

  for (let i = contentStartLine - 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = "";
      }
      continue;
    }
    if (inFence) continue;

    // Skip CommonMark 4-space or Tab indented code block lines while preserving nested list items.
    if (/^(?: {4}|\t)/.test(line) && !/^(?: {4}|\t)+\s*(?:[-*+]\s|\d+[.)]\s)/.test(line)) {
      continue;
    }

    if (!headingTitle) {
      const h = line.match(/^#\s+(.+)$/);
      if (h) headingTitle = h[1]!.trim();
    }
    // Strip inline code spans before scanning for wikilinks and inline tags
    const strippedLine = line.replace(/`+[^`]*`+/g, "");
    const re = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(strippedLine)) !== null) {
      const raw = match[1]!.trim();
      if (raw && !/^https?:\/\//i.test(raw)) {
        wikilinks.push({
          lineNo: i + 1,
          targetRaw: raw,
          targetNorm: raw.toLowerCase().replace(/\.md$/i, "").trim(),
        });
      }
    }

    // Inline Obsidian #tag extraction:
    // Exclude ATX headings (`# Heading`), URL anchors, Markdown links `](...)`, and `[[wikilink#heading]]`.
    if (!/^\s*#{1,6}\s/.test(strippedLine)) {
      const tagScanLine = strippedLine
        .replace(/\[\[[^\]]+\]\]/g, " ")
        .replace(/\]\([^)]*\)/g, " ")
        .replace(/https?:\/\/\S+/gi, " ");
      INLINE_TAG_RE.lastIndex = 0;
      let tagMatch: RegExpExecArray | null;
      while ((tagMatch = INLINE_TAG_RE.exec(tagScanLine)) !== null) {
        recordTag(tagMatch[1]!, "inline");
      }
    }
  }

  const fileStem = relPath.split(/[/\\]/).pop()?.replace(/\.md$/i, "") ?? relPath;
  const title =
    (typeof frontmatter.title === "string" && frontmatter.title.trim())
    || headingTitle
    || fileStem;

  return { title, frontmatter, wikilinks, extractedTags };
}

/**
 * Maps a memory scopeKind to a deterministic human-readable Chinese badge label
 * for prompt injection (KV-Cache safe, zero dynamic values).
 */
export function resolveInjectMemoryScopeLabel(scopeKind?: string | null): string | null {
  const clean = typeof scopeKind === "string" ? scopeKind.trim().toLowerCase() : "";
  if (!clean) return null;
  if (clean === "bot") return "BOT共享";
  if (clean === "project") return "项目记忆";
  if (clean === "session") return "当前会话";
  if (clean === "general" || clean === "global") return "通用记忆";
  if (clean === "role") return "职能记忆";
  return scopeKind!.trim();
}

/** Hard cap (Unicode code points) for the persona excerpt embedded in the KV-cache static prefix. */
export const PERSONA_EXCERPT_MAX_CHARS = 400;

/**
 * Normalizes a BOT persona text into one deterministic single-line excerpt bounded to
 * `maxChars` code points (default {@link PERSONA_EXCERPT_MAX_CHARS}).
 *
 * The excerpt sits in the KV-cache stable prefix next to the BOT name, so it must be:
 *  - plain single-line text (markdown heading markers stripped, whitespace collapsed);
 *  - bounded (an oversized persona doc can never bloat or destabilize the prefix);
 *  - deterministic for identical input (truncation appends a single ellipsis).
 * Returns null for non-string or blank input.
 */
export function normalizePersonaExcerpt(
  raw: unknown,
  maxChars: number = PERSONA_EXCERPT_MAX_CHARS,
): string | null {
  if (typeof raw !== "string") return null;
  const cap = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : PERSONA_EXCERPT_MAX_CHARS;
  const collapsed = raw
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim().replace(/^#{1,6}\s+/, "").replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join(" ")
    .trim();
  if (collapsed.length === 0) return null;
  const points = Array.from(collapsed);
  if (points.length <= cap) return collapsed;
  if (cap <= 1) return points.slice(0, cap).join("");
  return `${points.slice(0, cap - 1).join("")}…`;
}

/**
 * Assembles KV-Cache-friendly prompt prefix + dynamic context suffix.
 * Static prefix is strictly invariant across turns for the same BOT + mounted functions!
 */
export function buildKvCacheSafePrompt(params: {
  readonly botName: string;
  /** Bounded persona excerpt placed in the stable prefix next to the BOT name (optional, backward compatible). */
  readonly personaExcerpt?: string | null;
  readonly whenText: string;
  readonly expectedText: string;
  readonly avoidText: string;
  readonly avoidFrozen: boolean;
  readonly functions: ReadonlyArray<{ readonly name: string; readonly slug: string; readonly summary: string }>;
  readonly projectName?: string | null;
  readonly projectGoalExcerpt?: string | null;
  readonly memories: ReadonlyArray<{
    readonly entryId: string;
    readonly kind: string;
    readonly title: string;
    readonly body: string;
    readonly scopeKind?: string;
    readonly scopeLabel?: string;
  }>;
  readonly excludedPrivateCount: number;
}): InjectContextBundle {
  const personaExcerpt = normalizePersonaExcerpt(params.personaExcerpt);
  const staticLines = [
    `# SuperFish BOT 身份：${params.botName}`,
    personaExcerpt ? `- 人设与口吻：${personaExcerpt}` : "",
    params.whenText ? `- 适用场景：${params.whenText}` : "",
    params.expectedText ? `- 期望产出：${params.expectedText}` : "",
    params.avoidText ? `- 红线禁忌${params.avoidFrozen ? "（已冻结）" : ""}：${params.avoidText}` : "",
    "伙伴定位提供专业视角。按当前授权、岗位与任务选用职能，不因身份扩大权限。",
  ].filter(Boolean);

  if (params.functions.length > 0) {
    const sortedFunctions = [...params.functions].sort((a, b) => a.slug.localeCompare(b.slug));
    staticLines.push(
      "",
      "## 已挂载上线职能",
      ...sortedFunctions.map((f) => `- **${f.name}** (\`skill:${f.slug}\`): ${f.summary}`),
    );
  }

  const dynLines: string[] = [];
  if (params.projectName) {
    dynLines.push(`## 当前项目：${params.projectName}`);
    if (params.projectGoalExcerpt) {
      dynLines.push(`目标摘录（不改变当前授权）：${params.projectGoalExcerpt.slice(0, 600)}`);
    }
  }
  if (params.memories.length > 0) {
    dynLines.push("", "## 相关历史记忆（仅 AI 可见条目）",
      "仅供参考。区分用户决定、历史建议和他人转述；影响结论时查原件与最新状态，冲突或截断处不补猜。");
    for (const m of params.memories) {
      const explicitLabel = typeof m.scopeLabel === "string" ? m.scopeLabel.trim() : "";
      const scopeTag = explicitLabel || resolveInjectMemoryScopeLabel(m.scopeKind) || "";
      const badge = scopeTag ? `${scopeTag} · ${m.kind}` : m.kind;
      dynLines.push(`- [${badge}] **${m.title}** (\`${m.entryId}\`)：${m.body.slice(0, 260)}`);
    }
  }

  return {
    staticPrefix: staticLines.join("\n"),
    dynamicContext: dynLines.join("\n").trim(),
    injectedMemoryIds: params.memories.map((m) => m.entryId),
    excludedPrivateCount: params.excludedPrivateCount,
  };
}
