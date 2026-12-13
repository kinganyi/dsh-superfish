/**
 * Pure YAML Frontmatter parser (`src/domain/frontmatter.ts`).
 *
 * Single Source of Truth shared by `bots-functions.ts` (`sffunction@1` / `SKILL.md`)
 * and `vault-push.ts` (Personal Knowledge Base Markdown & Phase C `vault_tag` extraction).
 *
 * Layer 2 pure domain module: zero external dependencies.
 */

export interface ParseFrontmatterOptions {
  /** Normalize all parsed frontmatter keys to lowercase (default: `false`). */
  readonly lowercaseKeys?: boolean;
  /** Allow `...` in addition to `---` as closing frontmatter fence (default: `true`). */
  readonly acceptDotClose?: boolean;
}

export interface ParsedFrontmatter {
  readonly hasFrontmatter: boolean;
  /** Raw typed values (`string | string[]`), keyed by original or lowercased key. */
  readonly data: Record<string, unknown>;
  /** Scalar string fields only (convenience projection). */
  readonly scalars: Record<string, string>;
  /** List fields only (block `- item` lists and inline `[...]` lists). */
  readonly lists: Record<string, string[]>;
  /** Markdown body after the closing frontmatter fence (untrimmed lines joined by `\n`). */
  readonly body: string;
  /** 1-based line number where `body` begins in the normalized LF input. */
  readonly contentStartLine: number;
}

/**
 * Unquotes a single- or double-quoted YAML scalar value while preserving escaped quotes.
 */
export function unquoteYamlScalar(raw: string): string {
  const val = raw.trim();
  if (val.startsWith("\"") && val.endsWith("\"") && val.length >= 2) {
    try {
      const parsed = JSON.parse(val);
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall back to simple strip
    }
    return val.slice(1, -1);
  }
  if (val.startsWith("'") && val.endsWith("'") && val.length >= 2) {
    return val.slice(1, -1).replace(/''/g, "'");
  }
  return val;
}

/**
 * Parses leading YAML frontmatter (`--- ... ---`) supporting scalars, inline JSON/bracket lists,
 * multiline block lists (`- item`), and folded/literal blocks (`|`, `>`, `|-`, `>-`).
 */
export function parseYamlFrontmatter(
  markdown: string,
  options?: ParseFrontmatterOptions,
): ParsedFrontmatter {
  const lowercaseKeys = options?.lowercaseKeys === true;
  const acceptDotClose = options?.acceptDotClose !== false;
  const normalized = markdown.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");

  const data: Record<string, unknown> = {};
  const scalars: Record<string, string> = {};
  const lists: Record<string, string[]> = {};

  if (lines[0]?.trim() !== "---") {
    return {
      hasFrontmatter: false,
      data,
      scalars,
      lists,
      body: normalized,
      contentStartLine: 1,
    };
  }

  let closingIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const t = lines[i]?.trim();
    if (t === "---" || (acceptDotClose && t === "...")) {
      closingIdx = i;
      break;
    }
  }

  if (closingIdx <= 0) {
    return {
      hasFrontmatter: false,
      data,
      scalars,
      lists,
      body: normalized,
      contentStartLine: 1,
    };
  }

  let activeKey: string | null = null;
  let activeMode: "list" | "block" | null = null;
  let blockBuf: string[] = [];

  const flushBlock = (): void => {
    if (activeKey && activeMode === "block") {
      const val = blockBuf.join("\n").trim();
      data[activeKey] = val;
      scalars[activeKey] = val;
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
        const cleaned = unquoteYamlScalar(itemMatch[1]!);
        const arr = lists[activeKey] ?? [];
        if (cleaned.length > 0 || !lowercaseKeys) {
          arr.push(cleaned);
        }
        lists[activeKey] = arr;
        data[activeKey] = arr;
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
    const key = lowercaseKeys ? m[1]!.toLowerCase() : m[1]!;
    const rest = m[2]!.trim();

    if (rest === "") {
      activeKey = key;
      activeMode = "list";
      if (!lists[key]) lists[key] = [];
      data[key] = lists[key];
      continue;
    }
    if (rest === "|" || rest === ">" || rest === "|-" || rest === ">-") {
      activeKey = key;
      activeMode = "block";
      blockBuf = [];
      continue;
    }
    if (rest.startsWith("[") && rest.endsWith("]")) {
      let parsedList: string[] | null = null;
      try {
        const parsed = JSON.parse(rest) as unknown;
        if (Array.isArray(parsed)) {
          parsedList = parsed.map((v) => String(v));
        }
      } catch {
        parsedList = rest
          .slice(1, -1)
          .split(/[,，]/)
          .map((s) => unquoteYamlScalar(s))
          .filter(Boolean);
      }
      if (parsedList) {
        data[key] = parsedList;
        lists[key] = parsedList;
        scalars[key] = rest;
      } else {
        const scalar = unquoteYamlScalar(rest);
        data[key] = scalar;
        scalars[key] = scalar;
      }
      continue;
    }
    const scalar = unquoteYamlScalar(rest);
    data[key] = scalar;
    scalars[key] = scalar;
  }
  flushBlock();

  return {
    hasFrontmatter: true,
    data,
    scalars,
    lists,
    body: lines.slice(closingIdx + 1).join("\n"),
    contentStartLine: closingIdx + 2,
  };
}

/**
 * Extracts normalized, deduplicated tags from a parsed frontmatter map (`tags` / `tag` keys).
 * Ready for Phase C `vault_tag` ingestion without extra frontmatter re-parsing.
 */
export function extractFrontmatterTags(frontmatter: Readonly<Record<string, unknown>>): string[] {
  const raw = frontmatter.tags ?? frontmatter.tag;
  const out: string[] = [];
  const seen = new Set<string>();
  const pushTag = (candidate: string): void => {
    const cleaned = candidate.trim().replace(/^#+/, "").trim();
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cleaned);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") pushTag(item);
    }
  } else if (typeof raw === "string") {
    for (const part of raw.split(/[,，\s]+/)) {
      pushTag(part);
    }
  }
  return out;
}
