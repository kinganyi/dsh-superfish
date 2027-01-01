import { libraryKinds, type LibraryInput, type LibraryItem, type LibraryKind, type LibrarySnapshot } from "../../../domain/library.ts";

export type LibrarySource = LibrarySnapshot["sources"][number];
export type LibraryDraft = Omit<LibraryInput, "secret">;
export type LibraryState = LibraryItem["state"];

export const categories = {
  workspace: { label: "工作区与路径", icon: "folder", hint: "本地目录或远程文件路径" },
  machine: { label: "设备与连接", icon: "executors", hint: "主机名、IP 或 SSH 别名" },
  service: { label: "服务与网站", icon: "link", hint: "服务地址或控制台网址" },
  dependency: { label: "开发依赖", icon: "storage", hint: "依赖目录或软件包地址" },
  document: { label: "文档与记忆", icon: "book", hint: "文档路径或链接" },
  artifact: { label: "项目产出", icon: "target", hint: "交付物、构建目录或文件地址" },
  credential: { label: "账号与密钥", icon: "security", hint: "登录地址、主机或服务名" },
  note: { label: "其他资料", icon: "prefs", hint: "相关位置（选填）" },
} as const;

export const kindOptions = libraryKinds.map(value => ({ value, label: categories[value].label }));
export const sourceLabels = { vault: "知识库", memory: "AI 记忆库", project: "项目文档", workspace: "工作区", artifact: "项目产出" };
export const stateLabels = { active: "在用", pending: "待确认", archived: "已归档", ignored: "已忽略" };
export const originLabels = { owner: "本人", session: "会话", agent: "BOT" };

/** 会话便签 = a note item synced from a session note (rail-note-library writes this environment). */
export function isSessionNote(item: Pick<LibraryItem, "kind" | "environment">): boolean {
  return item.kind === "note" && item.environment === "会话便签";
}
export const notePartition = isSessionNote;

export function referenceDraft(source: LibrarySource): LibraryDraft {
  const kind = source.kind === "vault" || source.kind === "memory" || source.kind === "project" ? "document" : source.kind;
  return {
    kind, title: source.title, location: source.location, ref: { kind: source.kind, id: source.id },
  };
}

/** Build drafts by allow-list. Never round-trip project links, versions or revealed values. */
export function editDraft({ kind, title, location, account, environment, note, ref }: LibraryItem): LibraryDraft {
  return { kind, title, location, account, environment, note, ref };
}

export function matchesLibraryItem(item: LibraryItem, query: string, kind?: LibraryKind | ""): boolean {
  if (kind && item.kind !== kind) return false;
  if (!query.trim()) return true;
  const haystack = [
    item.title, item.account, item.location, item.environment, item.note, item.currentLocation,
    item.ref && sourceLabels[item.ref.kind], categories[item.kind].label, ...item.links.map(link => link.name),
  ].join(" ").toLowerCase();
  return query.toLowerCase().trim().split(/\s+/).every(term => haystack.includes(term));
}

const TITLE_EXTENSION = /\.(?:md|markdown|txt|pdf|json|ya?ml|toml|ini|cfg|conf|log|csv|tsv|xlsx?|docx?|pptx?|psd|ai|sketch|fig|png|jpe?g|gif|webp|svg|bmp|ico|mp4|mov|webm|mp3|wav|flac|zip|rar|7z|tar|gz|exe|msi|dmg|apk|sh|bat|cmd|ps1)$/i;

function decodeLocationPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

function titleFromSegment(segment: string): string {
  const decoded = decodeLocationPart(segment).trim();
  if (!decoded) return "";
  // Hidden files keep their leading dot and full name.
  if (decoded.startsWith(".")) return decoded;
  const stripped = decoded.replace(TITLE_EXTENSION, "").trim();
  return stripped || decoded;
}

/**
 * S10: derive a friendly default name from the location/path the user typed (or pasted).
 * Never touches stored data — the editor only calls this while the title has not been edited by hand.
 */
export function suggestTitleFromLocation(raw: string): string {
  const value = (raw ?? "").trim();
  if (!value) return "";
  const truncate = (text: string): string => Array.from(text).slice(0, 80).join("");
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      const parts = url.pathname.split("/").filter(Boolean);
      const last = parts.length ? titleFromSegment(parts[parts.length - 1]!) : "";
      const host = url.hostname.replace(/^www\./i, "");
      return truncate(last || host || value);
    } catch {
      // Malformed URL: fall back to plain path parsing below.
    }
  }
  // Y5: local paths strip a trailing query/hash too ("D:/a/b?x=1" → "b"). "?" is not a legal Windows name char.
  const withoutQuery = value.split(/[?#]/, 1)[0] ?? "";
  const trimmed = withoutQuery.trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const driveRoot = /^([A-Za-z]):$/.exec(trimmed);
  if (driveRoot) return truncate(`${driveRoot[1]}盘`);
  // Ignore "." / ".." path segments: "D:/.." must never become a suggested name.
  const segments = trimmed.split(/[\\/]+/).filter(segment => segment && segment !== "." && segment !== "..");
  if (!segments.length) return "";
  const last = segments[segments.length - 1]!;
  const driveOnly = /^([A-Za-z]):$/.exec(last);
  if (driveOnly) return truncate(`${driveOnly[1]}盘`);
  return truncate(titleFromSegment(last) || last);
}

const noteSpace = (text: string): string => text.replace(/\s+/g, " ").trim();
const notePunctuation = /[\s，。、；：,.;:!！?？—…·（）()【】\[\]《》<>#"'_-]/g;

/**
 * S15: display-layer dedupe between a material title and the first line of its note.
 * The stored note/title are never modified; only the rendered paragraph is shortened when the
 * title and note really say the same thing. A truncated title (first 24 chars) followed by
 * substantive text keeps the full note — never drops content.
 */
export function dedupeNoteForDisplay(title: string, note: string): string {
  const t = (title ?? "").trim();
  const n = (note ?? "").trim();
  if (!t || !n) return n;
  const tNorm = noteSpace(t);
  const nNorm = noteSpace(n);
  const tCore = tNorm.replace(notePunctuation, "");
  const nCore = nNorm.replace(notePunctuation, "");
  if (nNorm === tNorm || (tCore.length > 0 && nCore === tCore)) return "";
  const firstLineEnd = n.search(/\r?\n/);
  const firstLine = (firstLineEnd === -1 ? n : n.slice(0, firstLineEnd)).trim();
  if (!firstLine.startsWith(t)) return n;
  const afterTitle = firstLine.slice(t.length);
  if (afterTitle.replace(notePunctuation, "").length > 0) return n;
  if (firstLineEnd === -1) return "";
  return n.slice(firstLineEnd).replace(/^\r?\n/, "").trim();
}
