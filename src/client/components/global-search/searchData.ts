/**
 * Pure search data shaping for the shell-level global search palette.
 *
 * Every source is a real `/superfish/api` route:
 * - `GET /search?q=&includeCorpus=1&limit=20` → memory / vault / corpus hits
 * - `GET /library/search?q=` → active project library items
 * - `GET /projects`, `GET /bots`, `GET /functions` → locally filtered lists
 *
 * Each shaped entry keeps the real backend object id and carries the exact
 * `SfNavTarget` (or corpus query) used when the user opens it.
 */
import type { FunctionBriefDto, SearchHitDto } from "../../api.ts";
import type { SfNavTarget } from "../../platform/navigator.ts";
import type { Tone } from "../Primitives.tsx";

export interface ProjectSearchRow {
  readonly projectId?: string;
  readonly key?: string;
  readonly name?: string;
  readonly status?: string;
  readonly progress?: { readonly label?: string } | null;
}

export interface BotSearchRow {
  readonly botId?: string;
  readonly name?: string;
  readonly status?: string;
  readonly isFlagship?: boolean;
  readonly kind?: string;
}

export interface ProjectMatch {
  readonly id?: string;
  readonly projectKey?: string;
  readonly title?: string;
  readonly location?: string;
  readonly projectName?: string;
}

export type GlobalSearchKind =
  | "project"
  | "bot"
  | "session"
  | "function"
  | "memory"
  | "vault-doc"
  | "corpus"
  | "library";

export interface SearchEntryBadge {
  readonly label: string;
  readonly tone: Tone;
}

export interface GlobalSearchEntry {
  readonly key: string;
  readonly kind: GlobalSearchKind;
  readonly title: string;
  readonly context: string;
  readonly meta: string;
  readonly badges: readonly SearchEntryBadge[];
  readonly target?: SfNavTarget;
  readonly functionId?: string;
  readonly corpusQuery?: string;
  readonly sessionId?: string;
}

export interface GlobalSearchGroup {
  readonly kind: GlobalSearchKind;
  readonly title: string;
  readonly entries: readonly GlobalSearchEntry[];
}

export interface GlobalSearchData {
  readonly projects: readonly ProjectSearchRow[];
  readonly bots: readonly BotSearchRow[];
  readonly functions: readonly FunctionBriefDto[];
  readonly hits: readonly SearchHitDto[];
  readonly hitsQuery: string | null;
  readonly libraryHits: readonly ProjectMatch[];
  readonly corpusFallback: boolean;
}

export const GLOBAL_SEARCH_GROUP_TITLES: Readonly<Record<GlobalSearchKind, string>> = {
  project: "现场",
  bot: "伙伴",
  session: "会话",
  function: "职能",
  memory: "记忆",
  "vault-doc": "文档",
  corpus: "原话语料",
  library: "项目资料",
};

const GROUP_ORDER: readonly GlobalSearchKind[] = [
  "project",
  "bot",
  "session",
  "function",
  "memory",
  "vault-doc",
  "corpus",
  "library",
];

const MAX_LOCAL_PER_GROUP = 8;
const MAX_FUNCTION_RESULTS = 6;

function trimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function matchesFields(fields: readonly (string | null | undefined)[], loweredQuery: string): boolean {
  return fields.some((field) => typeof field === "string" && field.toLowerCase().includes(loweredQuery));
}

function dedupeEntries(entries: readonly GlobalSearchEntry[]): GlobalSearchEntry[] {
  const seen = new Set<string>();
  const out: GlobalSearchEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    out.push(entry);
  }
  return out;
}

export function matchProjects(
  projects: readonly ProjectSearchRow[],
  query: string,
  limit: number = MAX_LOCAL_PER_GROUP,
): ProjectSearchRow[] {
  const lowered = query.trim().toLowerCase();
  if (!lowered) return [];
  return projects
    .filter((project) => matchesFields([project.name, project.key, project.projectId], lowered))
    .slice(0, limit);
}

export function matchBots(
  bots: readonly BotSearchRow[],
  query: string,
  limit: number = MAX_LOCAL_PER_GROUP,
): BotSearchRow[] {
  const lowered = query.trim().toLowerCase();
  if (!lowered) return [];
  return bots.filter((bot) => matchesFields([bot.name], lowered)).slice(0, limit);
}

export function matchFunctions(
  functions: readonly FunctionBriefDto[],
  query: string,
  limit: number = MAX_FUNCTION_RESULTS,
): FunctionBriefDto[] {
  const lowered = query.trim().toLowerCase();
  if (!lowered) return [];
  return functions
    .filter((fn) => matchesFields([fn.name, fn.summary, fn.slug], lowered))
    .slice(0, limit);
}

function projectEntry(project: ProjectSearchRow): GlobalSearchEntry | null {
  const id = trimmed(project.projectId) || trimmed(project.key);
  if (!id) return null;
  const title = trimmed(project.name) || id;
  const progressLabel = project.progress && typeof project.progress === "object"
    ? trimmed(project.progress.label)
    : "";
  const context = progressLabel || (project.status === "archived" ? "已归档现场" : "现场空间");
  return {
    key: `project:${id}`,
    kind: "project",
    title,
    context,
    meta: trimmed(project.key),
    badges: [{ label: GLOBAL_SEARCH_GROUP_TITLES.project, tone: "accent" }],
    target: { type: "project", key: id, view: "results" },
  };
}

function botEntry(bot: BotSearchRow): GlobalSearchEntry | null {
  const id = trimmed(bot.botId);
  if (!id) return null;
  const badges: SearchEntryBadge[] = [{ label: GLOBAL_SEARCH_GROUP_TITLES.bot, tone: "ok" }];
  if (bot.isFlagship === true) badges.push({ label: "旗舰", tone: "accent" });
  if (bot.kind === "tool_carrier") badges.push({ label: "工具型", tone: "neutral" });
  return {
    key: `bot:${id}`,
    kind: "bot",
    title: trimmed(bot.name) || id,
    context: bot.isFlagship === true ? "旗舰伙伴 · 当前活跃" : "当前活跃伙伴",
    meta: "",
    badges,
    target: { type: "bot", botId: id },
  };
}

const FUNCTION_STATUS_ZH: Readonly<Record<string, string>> = {
  draft: "草稿",
  review: "审阅中",
  published: "已发布",
  blocked: "已阻塞",
  deprecated: "已弃用",
  retired: "已退役",
};

function functionEntry(fn: FunctionBriefDto): GlobalSearchEntry | null {
  const id = trimmed(fn.functionId);
  if (!id) return null;
  const mounted = typeof fn.mountedBotCount === "number" && fn.mountedBotCount > 0
    ? `已挂载 ${fn.mountedBotCount} 位伙伴`
    : "尚未挂载伙伴";
  const status = FUNCTION_STATUS_ZH[fn.status] ?? fn.status;
  return {
    key: `function:${id}`,
    kind: "function",
    title: trimmed(fn.name) || id,
    context: trimmed(fn.summary) || "暂无职能说明",
    meta: `${status} · ${mounted}`,
    badges: [{ label: GLOBAL_SEARCH_GROUP_TITLES.function, tone: "warn" }],
    functionId: id,
  };
}

function libraryEntry(item: ProjectMatch): GlobalSearchEntry | null {
  const title = trimmed(item.title);
  if (!title) return null;
  const projectKey = trimmed(item.projectKey);
  const projectName = trimmed(item.projectName);
  const location = trimmed(item.location);
  const context = [projectName, location].filter(Boolean).join(" · ") || "项目资料";
  const itemId = trimmed(item.id);
  const target: SfNavTarget = projectKey
    ? { type: "project", key: projectKey, view: "materials" }
    : {
        // 无项目 key 时仍走项目资料库定位（标题兜底），而不是错误地落到知识库文档查询。
        type: "project",
        key: "",
        view: "materials",
      };
  // Non-enumerable object-level coordinates: kept off the legacy strict deep-equal shape of
  // `navigate(target)` while `mapSoulNavTarget` explicitly reads and forwards them into `fieldNav`.
  if (itemId) {
    Object.defineProperty(target, "libraryItemId", { value: itemId, enumerable: false, configurable: true });
  }
  if (title) {
    Object.defineProperty(target, "libraryItemTitle", { value: title, enumerable: false, configurable: true });
  }
  return {
    key: `library:${trimmed(item.id) || title}:${projectKey}`,
    kind: "library",
    title,
    context,
    meta: projectName,
    badges: [{ label: GLOBAL_SEARCH_GROUP_TITLES.library, tone: "accent" }],
    target,
  };
}

function hitEntry(hit: SearchHitDto, hitsQuery: string, corpusFallback: boolean): GlobalSearchEntry | null {
  const id = trimmed(String(hit.id ?? ""));
  if (!id) return null;
  const title = trimmed(hit.title) || "未命名条目";
  const context = trimmed(hit.snippet);
  const scope = trimmed(hit.scopeLabel);
  const source: string = hit.source;

  if (source === "memory") {
    const badges: SearchEntryBadge[] = [{ label: GLOBAL_SEARCH_GROUP_TITLES.memory, tone: "accent" }];
    if (hit.aiVisible === false) badges.push({ label: "对 AI 隐藏", tone: "warn" });
    return {
      key: `memory:${id}`,
      kind: "memory",
      title,
      context,
      meta: scope,
      badges,
      target: { type: "memory", entryId: id },
    };
  }

  if (source === "vault") {
    const badges: SearchEntryBadge[] = [{ label: GLOBAL_SEARCH_GROUP_TITLES["vault-doc"], tone: "ok" }];
    if (hit.aiVisible === false) badges.push({ label: "对 AI 隐藏", tone: "warn" });
    return {
      key: `vault-doc:${id}`,
      kind: "vault-doc",
      title,
      context,
      meta: scope,
      badges,
      target: { type: "vault-doc", docId: id },
    };
  }

  if (source === "live_session" || source === "session") {
    return {
      key: `session:${id}`,
      kind: "session",
      title,
      context,
      meta: scope,
      badges: [{ label: GLOBAL_SEARCH_GROUP_TITLES.session, tone: "accent" }],
      sessionId: id,
    };
  }

  if (source === "corpus") {
    const meta = [scope, corpusFallback ? "点击后在书房检索" : ""].filter(Boolean).join(" · ");
    return {
      key: `corpus:${source}:${id}`,
      kind: "corpus",
      title,
      context,
      meta,
      badges: [{ label: GLOBAL_SEARCH_GROUP_TITLES.corpus, tone: "warn" }],
      corpusQuery: hitsQuery,
    };
  }

  return null;
}

export function buildGlobalSearchGroups(query: string, data: GlobalSearchData): GlobalSearchGroup[] {
  const q = query.trim();
  if (!q) return [];
  const lowered = q.toLowerCase();
  const byKind: Record<GlobalSearchKind, GlobalSearchEntry[]> = {
    project: [],
    bot: [],
    session: [],
    function: [],
    memory: [],
    "vault-doc": [],
    corpus: [],
    library: [],
  };

  for (const project of data.projects) {
    if (!matchesFields([project.name, project.key, project.projectId], lowered)) continue;
    const entry = projectEntry(project);
    if (entry) byKind.project.push(entry);
    if (byKind.project.length >= MAX_LOCAL_PER_GROUP) break;
  }

  for (const bot of data.bots) {
    if (!matchesFields([bot.name], lowered)) continue;
    const entry = botEntry(bot);
    if (entry) byKind.bot.push(entry);
    if (byKind.bot.length >= MAX_LOCAL_PER_GROUP) break;
  }

  for (const fn of data.functions) {
    if (!matchesFields([fn.name, fn.summary, fn.slug], lowered)) continue;
    const entry = functionEntry(fn);
    if (entry) byKind.function.push(entry);
    if (byKind.function.length >= MAX_FUNCTION_RESULTS) break;
  }

  const hitsQuery = data.hitsQuery ?? q;
  for (const hit of data.hits) {
    const entry = hitEntry(hit, hitsQuery, data.corpusFallback);
    if (entry) byKind[entry.kind].push(entry);
  }

  for (const item of data.libraryHits) {
    const entry = libraryEntry(item);
    if (entry) byKind.library.push(entry);
  }

  const groups: GlobalSearchGroup[] = [];
  for (const kind of GROUP_ORDER) {
    const entries = dedupeEntries(byKind[kind]);
    if (entries.length > 0) groups.push({ kind, title: GLOBAL_SEARCH_GROUP_TITLES[kind], entries });
  }
  return groups;
}

export function flattenGlobalSearchGroups(groups: readonly GlobalSearchGroup[]): GlobalSearchEntry[] {
  return groups.flatMap((group) => [...group.entries]);
}
