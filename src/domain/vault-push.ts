/**
 * M3 Domain Core — Personal Knowledge Base (Vault), AI Batch Ingestion,
 * KV-Cache-Safe `InjectAssembler`, and `PushEngine`.
 */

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
  readonly updatedAt: string;
}

export interface VaultDocDetailView extends VaultDocSummaryView {
  readonly body: string;
  readonly frontmatter: Record<string, unknown>;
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
}

export interface ParsedMarkdownDoc {
  readonly title: string;
  readonly frontmatter: Record<string, unknown>;
  readonly wikilinks: ReadonlyArray<{ readonly lineNo: number; readonly targetRaw: string; readonly targetNorm: string }>;
}

function unquoteYamlScalar(raw: string): string {
  const val = raw.trim();
  if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
    try {
      const parsed = JSON.parse(val);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through
    }
    return val.slice(1, -1);
  }
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    return val.slice(1, -1).replace(/''/g, "'");
  }
  return val;
}

/**
 * Extracts title, YAML frontmatter (including multiline lists/blocks), and `[[wikilink]]` references
 * with line numbers (skipping fenced code blocks and inline code spans).
 */
export function parseVaultMarkdown(relPath: string, body: string): ParsedMarkdownDoc {
  const frontmatter: Record<string, unknown> = {};
  let contentStartLine = 1;
  const lines = body.replace(/\r\n/g, "\n").split("\n");

  if (lines[0]?.trim() === "---") {
    let closingIdx = -1;
    for (let i = 1; i < lines.length; i += 1) {
      const t = lines[i]?.trim();
      if (t === "---" || t === "...") {
        closingIdx = i;
        break;
      }
    }
    if (closingIdx > 0) {
      contentStartLine = closingIdx + 2;
      let activeKey: string | null = null;
      let activeMode: "list" | "block" | null = null;
      let blockBuf: string[] = [];

      const flushBlock = (): void => {
        if (activeKey && activeMode === "block") {
          frontmatter[activeKey] = blockBuf.join("\n").trim();
        }
        activeKey = null;
        activeMode = null;
        blockBuf = [];
      };

      for (let i = 1; i < closingIdx; i += 1) {
        const rawLine = lines[i] ?? "";
        if (activeKey && activeMode === "list") {
          const itemMatch = rawLine.match(/^\s+-\s+(.*)$/);
          if (itemMatch) {
            const arr = Array.isArray(frontmatter[activeKey]) ? (frontmatter[activeKey] as string[]) : [];
            arr.push(unquoteYamlScalar(itemMatch[1]!));
            frontmatter[activeKey] = arr;
            continue;
          }
          if (rawLine.trim().length === 0) continue;
          flushBlock();
        } else if (activeKey && activeMode === "block") {
          if (/^\s+/.test(rawLine) || rawLine.trim().length === 0) {
            blockBuf.push(rawLine.replace(/^\s{2}/, ""));
            continue;
          }
          flushBlock();
        }

        const m = rawLine.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
        if (!m) continue;
        const key = m[1]!;
        const rest = m[2]!.trim();
        if (rest === "" || rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
          activeKey = key;
          if (rest === "") {
            activeMode = "list";
            frontmatter[key] = [];
          } else {
            activeMode = "block";
            blockBuf = [];
          }
        } else if (rest.startsWith("[") && rest.endsWith("]")) {
          try {
            const parsed = JSON.parse(rest);
            frontmatter[key] = Array.isArray(parsed) ? parsed.map(String) : unquoteYamlScalar(rest);
          } catch {
            frontmatter[key] = rest
              .slice(1, -1)
              .split(",")
              .map((s) => unquoteYamlScalar(s))
              .filter(Boolean);
          }
        } else {
          frontmatter[key] = unquoteYamlScalar(rest);
        }
      }
      flushBlock();
    }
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

    if (!headingTitle) {
      const h = line.match(/^#\s+(.+)$/);
      if (h) headingTitle = h[1]!.trim();
    }
    // Strip inline code spans before scanning for wikilinks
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
  }

  const fileStem = relPath.split(/[/\\]/).pop()?.replace(/\.md$/i, "") ?? relPath;
  const title =
    (typeof frontmatter.title === "string" && frontmatter.title.trim())
    || headingTitle
    || fileStem;

  return { title, frontmatter, wikilinks };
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

/**
 * Assembles KV-Cache-friendly prompt prefix + dynamic context suffix.
 * Static prefix is strictly invariant across turns for the same BOT + mounted functions!
 */
export function buildKvCacheSafePrompt(params: {
  readonly botName: string;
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
  const staticLines = [
    `# SuperFish BOT 身份：${params.botName}`,
    params.whenText ? `- 适用场景：${params.whenText}` : "",
    params.expectedText ? `- 期望产出：${params.expectedText}` : "",
    params.avoidText ? `- 红线禁忌${params.avoidFrozen ? "（已冻结）" : ""}：${params.avoidText}` : "",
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
      dynLines.push(params.projectGoalExcerpt.slice(0, 600));
    }
  }
  if (params.memories.length > 0) {
    dynLines.push("", "## 相关历史记忆（仅 AI 可见条目）");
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
