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
