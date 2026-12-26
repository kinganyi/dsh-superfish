/**
 * 项目成果聚合与负责人只读服务（`src/app/projects/project-outcomes-service.ts`）。
 *
 * 设计口径（只读、诚实、不造权威）：
 *  - 只读主链路权威表，零新表、零 SQL 迁移、零写入、零 HTTP 路由：
 *      · 负责人/成员：`sf_projects`（含 `owner_principal_id`）、`sf_principals`、`sf_project_memberships`、
 *        `sf_bots`、`sf_streams`、`sf_sessions`、`sf_runtime_nodes`（control 库）；
 *      · KR 交付证据：`sf_kr_deliveries` JOIN `sf_project_key_results`（owner_bot_id 在 KR 表上，
 *        交付表本身没有 owner 列）LEFT JOIN `sf_bots`（control 库）；
 *      · 作品类记忆：memory 库 `mem_entries`（`kind = 'artifact'`），排除 `mem_tombstones`；
 *      · 项目资料产物书签：`sf_library_items`（`kind = 'artifact'`）+ `sf_library_projects`（control 库）；
 *      · 绑定文件夹：`sf_project_roots`（及旧单根 `sf_projects.root_path`），仅在显式开启时浅扫。
 *  - 不新建统一成果台账，不把样板 `sf_art_v3_*`、`sf_session_ledger`、`sf_os_*` 等旁路/样板表当数据源。
 *  - 每条成果都带 `sourceKind` / `title` / `location` / `ownerBotId` / `status` / `projectMatchBy`；
 *    `ownerBotId` 只取该来源真实存在的归属字段，缺失即 `null`（绝不拿记忆作者、收录人冒充负责人）；
 *    `status` 原样返回来源状态字段（交付 lifecycle / 记忆 status / 资料 state），绝不编造「定稿」。
 *  - 孤儿作品记忆（`scope_id` 指向已删除旧项目 ID）不会匹配任何现存项目的 `project_id`/`key`，
 *    因此不会串进任何项目的成果列表；本服务不做「按标题/路径猜测归属」。
 *  - 所有面向展示的文本摘要（记忆标题/正文摘要/标签、交付说明、资料标题/备注）统一经过
 *    `readCorpusTextSafe`（项目现成的凭据脱敏 + PII 掩码出口闸门）；URL 形态的 location 同样过闸，
 *    文件路径形态的 location 保持原始值（结构字段，便于打开/核对）。
 */
import { existsSync, lstatSync, readdirSync, type Dirent, type Stats } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readCorpusTextSafe } from "../../domain/redact.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";

// ─────────────────────────────────────────────────────────────────────────────
// 公共类型
// ─────────────────────────────────────────────────────────────────────────────

/** 项目不存在时抛出的明确错误（code 固定为 `PROJECT_NOT_FOUND`），绝不静默返回空数组冒充存在。 */
export class ProjectNotFoundError extends Error {
  readonly code = "PROJECT_NOT_FOUND" as const;
  readonly projectRef: string;
  constructor(projectRef: string) {
    super(`PROJECT_NOT_FOUND: 项目不存在（${projectRef}）`);
    this.name = "ProjectNotFoundError";
    this.projectRef = projectRef;
  }
}

export type ResponsibleRole = "pm" | "leader" | "worker";

/** 项目所有者（人类/组织委托人）信息；`owner_principal_id` 为 NULL 时三字段全为 null，绝不编造名字。 */
export interface ProjectOwnerInfo {
  readonly principalId: string | null;
  readonly displayName: string | null;
  readonly kind: string | null;
}

/** 项目岗位成员/负责人一项（花名册 `sf_project_memberships` 为唯一权威）。 */
export interface ProjectResponsibleItem {
  readonly membershipId: string;
  /** 花名册角色原样返回：`pm` / `leader` / `worker`。 */
  readonly role: ResponsibleRole;
  /**
   * 是否一级负责人：依据 `sf_project_memberships` 的部分唯一索引 `uq_sf_pm_active`
   * （`ON (project_id) WHERE role = 'pm' AND status = 'active'`，一个项目最多 1 个活跃 PM）
   * 以及 `m1-governance-store.ts` 的 PM → leader → worker 排序约定：
   * 仅 `status === 'active' && role === 'pm'` 的成员是一级负责人。leader 是工作线负责人、worker 是成员。
   */
  readonly isPrimary: boolean;
  readonly botId: string;
  /** `sf_bots.name`；BOT 行缺失时为 null（不拿 botId 冒充名字）。 */
  readonly botName: string | null;
  readonly presetId: string;
  readonly title: string;
  readonly status: "active" | "inactive";
  /** 内部会话主键 `sf_sessions.session_uid`（原样，可空）。 */
  readonly sessionUid: string | null;
  /**
   * 宿主原生会话 ID `sf_sessions.session_id`；仅当关联会话的 `host === 'dsh'` 时才返回值，
   * 其它 host（如样板 2 写入的 `superfish-managed` 假会话行）一律为 null，绝不把内部 uid 冒充原生 ID。
   */
  readonly hostSessionId: string | null;
  /** 关联会话的 `host` 原样值（可空）；用于识别非 dsh 行。 */
  readonly sessionHost: string | null;
  readonly sessionTitle: string | null;
  /** 关联会话的 `status` 原样值（opening/active/idle/closed/lost，可空）。 */
  readonly sessionStatus: string | null;
  /** 宿主侧是否已归档（`sf_sessions.host_archived`）；无会话行时为 null。 */
  readonly hostArchived: boolean | null;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly runtimeNodeId: string | null;
  readonly runtimeNodeName: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProjectResponsiblesOptions {
  /** 默认 false：只列 `status = 'active'` 的在岗成员（与 M1GovernanceStore.listProjectMemberships 默认一致）。 */
  readonly includeInactive?: boolean;
}

export interface ProjectResponsiblesResult {
  readonly projectId: string;
  readonly projectKey: string;
  readonly projectName: string;
  readonly projectStatus: string;
  readonly ownerPrincipalId: string | null;
  readonly owner: ProjectOwnerInfo;
  readonly responsibles: ProjectResponsibleItem[];
  /** 一级负责人（活跃 PM）；无 PM 时为 null（合法，不报错）。 */
  readonly primaryResponsible: ProjectResponsibleItem | null;
  readonly counts: { readonly total: number; readonly pm: number; readonly leader: number; readonly worker: number };
}

export type OutcomeSourceKind = "kr_delivery" | "work_memory" | "project_resource";
/** 成果如何绑定到项目：内部 project_id / 短键 projectKey（记忆 scope_id 混用两种写法）/ 直接外键。 */
export type OutcomeProjectMatchBy = "project_id" | "project_key" | "foreign_key";
export type OutcomeSourceStatus = "ok" | "unavailable";
export type ResourceItemKind = "file" | "directory" | "bookmark_link" | "unmounted";
export type ResourceItemKindBasis =
  | "no_location"
  | "url_scheme"
  | "drive_root_missing"
  | "trailing_separator"
  | "file_extension"
  | "no_extension";

export interface ProjectOutcomeBase {
  readonly sourceKind: OutcomeSourceKind;
  readonly id: string;
  readonly title: string;
  /** 已过 `readCorpusTextSafe` 的摘要（可空）。 */
  readonly summary: string | null;
  /** 原始路径或链接（可空）；URL 形态过脱敏闸门，文件路径保持原样。 */
  readonly location: string | null;
  /** 该来源真实存在的归属 BOT 字段原样返回；缺失即 null（不拿作者/收录人冒充负责人）。 */
  readonly ownerBotId: string | null;
  readonly ownerBotName: string | null;
  /** 来源状态字段原样返回（不翻译、不编造「定稿」）。 */
  readonly status: string;
  readonly projectMatchBy: OutcomeProjectMatchBy;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

/** a) 正规交付证据：`sf_kr_deliveries`（挂在 `sf_project_key_results` 下）。 */
export interface KrDeliveryOutcome extends ProjectOutcomeBase {
  readonly sourceKind: "kr_delivery";
  readonly deliveryId: string;
  readonly krId: string;
  readonly krTitle: string | null;
  /** KR 生命周期原样（active/retired/...）。 */
  readonly krLifecycle: string | null;
  readonly deliveryKind: "link" | "path";
  readonly targetText: string;
  readonly targetUrl: string | null;
  readonly relPath: string | null;
  readonly absPath: string | null;
  readonly sha256: string | null;
  readonly sizeBytes: number | null;
  readonly mtimeMs: number | null;
  readonly validationStatus: string;
  readonly submittedByKind: string;
  readonly submittedById: string;
  readonly note: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionNote: string;
  readonly supersedesDeliveryId: string | null;
}

/** b) 作品类记忆：memory 库 `mem_entries`（`kind = 'artifact'`、`scope_kind = 'project'`、`status = 'active'`）。 */
export interface WorkMemoryOutcome extends ProjectOutcomeBase {
  readonly sourceKind: "work_memory";
  readonly entryId: string;
  readonly scopeKind: "project";
  /** 原始 `scope_id`（可能是项目内部 ID，也可能是项目短键）。 */
  readonly scopeId: string;
  readonly memoryKind: "artifact";
  /** 已脱敏正文前 200 字（与 `summary` 同值，便于来源专用读取）。 */
  readonly bodyPreview: string;
  /** 原始正文字符数（不暴露未脱敏正文）。 */
  readonly bodyChars: number;
  readonly tags: string[];
  readonly trust: string;
  readonly visibility: string;
  /** 原样返回 `ai_visible`，本服务不做隐藏过滤。 */
  readonly aiVisible: boolean;
  readonly createdByKind: string;
  readonly createdById: string;
  readonly contentHash: string;
  readonly confidence: number;
}

/** c) 项目资料簿里的产物记录：`sf_library_items`（`kind = 'artifact'`）经 `sf_library_projects` 关联项目。 */
export interface ProjectResourceOutcome extends ProjectOutcomeBase {
  readonly sourceKind: "project_resource";
  readonly itemId: string;
  /** 按位置形态如实标注：文件 / 目录 / 书签链接 / 未挂载（判定依据见 `itemKindBasis` 与 classifyResourceLocation）。 */
  readonly itemKind: ResourceItemKind;
  readonly itemKindBasis: ResourceItemKindBasis;
  readonly libraryKind: "artifact";
  readonly note: string;
  /** 资料收录来源（owner/session/agent 原样，可空）。 */
  readonly source: string | null;
  /** 收录时记录的原生会话 ID（`metadata.sessionId`，可空）。 */
  readonly sessionId: string | null;
  readonly refKind: string | null;
  readonly refId: string | null;
}

export type ProjectOutcomeItem = KrDeliveryOutcome | WorkMemoryOutcome | ProjectResourceOutcome;

export interface FolderFileEntry {
  readonly name: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

/**
 * 文件夹浅扫状态：
 *  - `not_requested`：未传 `includeFolderFiles: true`（默认），绝不访问磁盘；
 *  - `scanned`：至少一个绑定根目录真实存在、可读且已列第一层普通文件；
 *  - `unbound`：项目在 `sf_project_roots` / `sf_projects.root_path` 均未绑定可用绝对目录；
 *  - `unavailable`：已绑定，但目录不存在/不可读/不是普通目录（或为符号链接）。
 */
export type FolderScanStatus = "not_requested" | "scanned" | "unbound" | "unavailable";

export interface ProjectOutcomesResult {
  readonly projectId: string;
  readonly projectKey: string;
  readonly projectName: string;
  readonly projectStatus: string;
  readonly ownerPrincipalId: string | null;
  readonly owner: ProjectOwnerInfo;
  readonly items: ProjectOutcomeItem[];
  readonly counts: {
    readonly kr_delivery: number;
    readonly work_memory: number;
    readonly project_resource: number;
    readonly total: number;
  };
  readonly sourceStatus: {
    readonly kr_delivery: OutcomeSourceStatus;
    readonly work_memory: OutcomeSourceStatus;
    readonly project_resource: OutcomeSourceStatus;
  };
  readonly folderScanStatus: FolderScanStatus;
  readonly folderFiles: FolderFileEntry[];
  readonly generatedAt: string;
}

export interface ProjectOutcomesOptions {
  readonly includeFolderFiles?: boolean;
}

export interface ProjectOutcomesServiceOptions {
  /** 主 control 库连接（只读查询花名册/会话/交付/项目/资料表）。 */
  readonly controlDb: SqlDatabase;
  /** memory 库连接（作品类记忆 `mem_entries` 真实所在库；缺省时 work_memory 来源返回空数组）。 */
  readonly memoryDb?: SqlDatabase;
  /**
   * 预留的可选注入位：当前三类权威来源（KR 交付 / 作品记忆 / 项目资料）都不在 corpus 库，
   * 本服务绝不拿 `corpus_segment` 充当成果台账；保留字段只为未来接线签名稳定。
   */
  readonly corpusDb?: SqlDatabase;
  readonly now?: () => string;
}

// ─────────────────────────────────────────────────────────────────────────────
// 内部工具
// ─────────────────────────────────────────────────────────────────────────────

interface ProjectRow {
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly status: string;
  readonly ownerPrincipalId: string | null;
  readonly rootPath: string | null;
}

interface MembershipRow extends Record<string, unknown> {
  readonly membership_id: string;
  readonly role: string;
  readonly status: string;
  readonly bot_id: string;
  readonly bot_name: string | null;
  readonly preset_id: string | null;
  readonly title: string | null;
  readonly session_uid: string | null;
  readonly host_session_id: string | null;
  readonly session_host: string | null;
  readonly session_title: string | null;
  readonly session_status: string | null;
  readonly session_host_archived: number | bigint | null;
  readonly stream_id: string | null;
  readonly stream_name: string | null;
  readonly runtime_node_id: string | null;
  readonly runtime_node_name: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

function strOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function numOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function tableExists(db: SqlDatabase, table: string): boolean {
  try {
    const row = db.prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(table);
    return row !== undefined;
  } catch {
    return false;
  }
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? ""));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function parseStringArray(raw: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? "[]"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string").map((x) => readCorpusTextSafe(x));
  } catch {
    return [];
  }
}

function sanitizeText(value: unknown): string {
  return readCorpusTextSafe(String(value ?? ""));
}

const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]+:/;
const WINDOWS_DRIVE_RE = /^([A-Za-z]):[\\/]/;
const FILE_EXTENSION_RE = /\.[A-Za-z0-9]{1,12}$/;

/** URL 形态的 location 过脱敏闸门；文件路径形态保持原样（原始路径供打开/核对）。 */
function sanitizeLocation(location: string | null): string | null {
  if (location === null) return null;
  return URL_SCHEME_RE.test(location.trim()) ? readCorpusTextSafe(location) : location;
}

/**
 * 按源码真实字段与路径形态给资料簿 `artifact` 条目如实归类（纯形态判定 + 盘符根存在性，不读内容）：
 *  1. 无 location → `unmounted`（没有可打开的位置，不谎报成作品文件）；
 *  2. 带 URL scheme（http/https/ssh/...）→ `bookmark_link`（位置书签链接）；
 *  3. Windows 盘符绝对路径且该盘符根不存在（如未挂载的 F:/G: 盘）→ `unmounted`；
 *  4. 以 `/` 或 `\` 结尾 → `directory`；
 *  5. 末段带扩展名（`.pdf`/`.md`/`.mp4` 等）→ `file`，否则 → `directory`
 *     （生产实测 `...\artifacts`、`...\live-ops` 这类目录书签占绝大多数）。
 */
function classifyResourceLocation(location: string | null): { itemKind: ResourceItemKind; itemKindBasis: ResourceItemKindBasis } {
  if (location === null || location.trim().length === 0) {
    return { itemKind: "unmounted", itemKindBasis: "no_location" };
  }
  const value = location.trim();
  if (URL_SCHEME_RE.test(value)) return { itemKind: "bookmark_link", itemKindBasis: "url_scheme" };
  const drive = WINDOWS_DRIVE_RE.exec(value);
  if (drive) {
    const root = `${drive[1]!.toUpperCase()}:\\`;
    let driveReady = false;
    try {
      driveReady = existsSync(root);
    } catch {
      driveReady = false;
    }
    if (!driveReady) return { itemKind: "unmounted", itemKindBasis: "drive_root_missing" };
  }
  if (/[\\/]$/.test(value)) return { itemKind: "directory", itemKindBasis: "trailing_separator" };
  const base = value.split(/[\\/]/).filter((part) => part.length > 0).pop() ?? "";
  if (FILE_EXTENSION_RE.test(base)) return { itemKind: "file", itemKindBasis: "file_extension" };
  return { itemKind: "directory", itemKindBasis: "no_extension" };
}

const FOLDER_SCAN_LIMIT = 200;
/** 第一层浅扫时直接跳过的目录/文件名称（即使它们以文件形式出现，如 worktree 的 `.git` 指针文件）。 */
const FOLDER_SKIP_NAMES: ReadonlySet<string> = new Set([".git", "node_modules"]);

// ─────────────────────────────────────────────────────────────────────────────
// 服务
// ─────────────────────────────────────────────────────────────────────────────

export class ProjectOutcomesService {
  private readonly controlDb: SqlDatabase;
  private readonly memoryDb?: SqlDatabase;
  private readonly now: () => string;

  constructor(options: ProjectOutcomesServiceOptions) {
    if (!options || !options.controlDb) throw new Error("PROJECT_OUTCOMES_CONTROL_DB_REQUIRED: 缺少主 control 库连接");
    this.controlDb = options.controlDb;
    this.memoryDb = options.memoryDb;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /** 解析项目内部 ID 与短键；项目不存在时抛 `ProjectNotFoundError`（不静默返回空）。 */
  private resolveProject(projectIdOrKey: string): ProjectRow {
    const ref = typeof projectIdOrKey === "string" ? projectIdOrKey.trim() : "";
    if (ref.length === 0) throw new ProjectNotFoundError(String(projectIdOrKey ?? ""));
    const row = this.controlDb
      .prepare(
        `SELECT project_id, key, name, status, owner_principal_id, root_path
           FROM sf_projects
          WHERE project_id = ? OR key = ?
          ORDER BY CASE WHEN project_id = ? THEN 0 ELSE 1 END
          LIMIT 1`,
      )
      .get(ref, ref, ref);
    if (!row) throw new ProjectNotFoundError(ref);
    return {
      projectId: String(row.project_id),
      key: String(row.key),
      name: String(row.name),
      status: String(row.status),
      ownerPrincipalId: strOrNull(row.owner_principal_id),
      rootPath: strOrNull(row.root_path),
    };
  }

  /** 读项目所有者（人类/组织委托人）；`owner_principal_id` 为 NULL 时返回全 null，绝不编造名字。 */
  private readOwner(project: ProjectRow): ProjectOwnerInfo {
    if (!project.ownerPrincipalId) return { principalId: null, displayName: null, kind: null };
    try {
      const row = this.controlDb
        .prepare(`SELECT principal_id, kind, display_name FROM sf_principals WHERE principal_id = ? LIMIT 1`)
        .get(project.ownerPrincipalId);
      if (!row) return { principalId: project.ownerPrincipalId, displayName: null, kind: null };
      return {
        principalId: String(row.principal_id),
        displayName: row.display_name === null || row.display_name === undefined ? null : String(row.display_name),
        kind: strOrNull(row.kind),
      };
    } catch {
      // sf_principals 缺失/不可读时仍如实返回原始 owner id，不编造展示名。
      return { principalId: project.ownerPrincipalId, displayName: null, kind: null };
    }
  }

  /**
   * 查项目负责人/岗位成员列表（`sf_project_memberships` 花名册为唯一权威）。
   * 项目不存在抛 `ProjectNotFoundError`；项目存在但无岗位时返回空数组（合法，不崩）。
   */
  getProjectResponsibles(projectIdOrKey: string, options?: ProjectResponsiblesOptions): ProjectResponsiblesResult {
    const project = this.resolveProject(projectIdOrKey);
    const owner = this.readOwner(project);
    const includeInactive = options?.includeInactive === true;
    const rows = this.controlDb
      .prepare(
        `SELECT m.membership_id, m.role, m.status, m.bot_id, m.preset_id, m.title,
                m.session_uid, m.stream_id, m.runtime_node_id, m.created_at, m.updated_at,
                b.name AS bot_name,
                st.name AS stream_name,
                rn.name AS runtime_node_name,
                s.session_id AS host_session_id,
                s.host AS session_host,
                s.title AS session_title,
                s.status AS session_status,
                s.host_archived AS session_host_archived
           FROM sf_project_memberships m
           LEFT JOIN sf_bots b ON b.bot_id = m.bot_id
           LEFT JOIN sf_streams st ON st.stream_id = m.stream_id
           LEFT JOIN sf_sessions s ON s.session_uid = m.session_uid
           LEFT JOIN sf_runtime_nodes rn ON rn.node_id = m.runtime_node_id
          WHERE m.project_id = ? ${includeInactive ? "" : "AND m.status = 'active'"}
          ORDER BY CASE m.status WHEN 'active' THEN 0 ELSE 1 END,
                   CASE m.role WHEN 'pm' THEN 0 WHEN 'leader' THEN 1 ELSE 2 END,
                   m.created_at ASC, m.membership_id ASC`,
      )
      .all(project.projectId) as unknown as MembershipRow[];

    const responsibles: ProjectResponsibleItem[] = rows.map((r) => {
      const status = String(r.status) === "active" ? "active" : "inactive";
      const role = String(r.role) === "pm" || String(r.role) === "leader" ? (String(r.role) as ResponsibleRole) : "worker";
      const sessionHost = strOrNull(r.session_host);
      // 只有 host === 'dsh' 的会话行才提供原生 hostSessionId；样板假会话行（如 superfish-managed）一律 null。
      const rawHostSessionId = strOrNull(r.host_session_id);
      const hostSessionId = sessionHost === "dsh" && rawHostSessionId && rawHostSessionId.length > 0 ? rawHostSessionId : null;
      return {
        membershipId: String(r.membership_id),
        role,
        isPrimary: status === "active" && role === "pm",
        botId: String(r.bot_id),
        botName: strOrNull(r.bot_name),
        presetId: String(r.preset_id ?? "standard"),
        title: String(r.title ?? ""),
        status,
        sessionUid: strOrNull(r.session_uid),
        hostSessionId,
        sessionHost,
        sessionTitle: strOrNull(r.session_title),
        sessionStatus: strOrNull(r.session_status),
        hostArchived: r.session_host_archived === null || r.session_host_archived === undefined ? null : Number(r.session_host_archived) === 1,
        streamId: strOrNull(r.stream_id),
        streamName: strOrNull(r.stream_name),
        runtimeNodeId: strOrNull(r.runtime_node_id),
        runtimeNodeName: strOrNull(r.runtime_node_name),
        createdAt: String(r.created_at ?? ""),
        updatedAt: String(r.updated_at ?? ""),
      };
    });

    const counts = {
      total: responsibles.length,
      pm: responsibles.filter((r) => r.role === "pm").length,
      leader: responsibles.filter((r) => r.role === "leader").length,
      worker: responsibles.filter((r) => r.role === "worker").length,
    };
    return {
      projectId: project.projectId,
      projectKey: project.key,
      projectName: project.name,
      projectStatus: project.status,
      ownerPrincipalId: project.ownerPrincipalId,
      owner,
      responsibles,
      primaryResponsible: responsibles.find((r) => r.isPrimary) ?? null,
      counts,
    };
  }

  /**
   * 只读聚合项目成果：KR 交付证据 + 作品类记忆 + 项目资料产物书签（+ 显式开启时的绑定文件夹第一层文件）。
   * 项目不存在抛 `ProjectNotFoundError`；可选来源表/库缺失时该来源返回空数组与 `sourceStatus.unavailable`，不抛错。
   */
  listProjectOutcomes(projectIdOrKey: string, options?: ProjectOutcomesOptions): ProjectOutcomesResult {
    const project = this.resolveProject(projectIdOrKey);
    const owner = this.readOwner(project);

    const kr = this.listKrDeliveries(project);
    const memories = this.listWorkMemories(project);
    const resources = this.listProjectResources(project);

    const items: ProjectOutcomeItem[] = [...kr.items, ...memories.items, ...resources.items];
    const sourceRank: Record<OutcomeSourceKind, number> = { kr_delivery: 0, work_memory: 1, project_resource: 2 };
    items.sort((a, b) => {
      const ta = a.updatedAt ?? a.createdAt ?? "";
      const tb = b.updatedAt ?? b.createdAt ?? "";
      if (ta !== tb) return ta < tb ? 1 : -1;
      if (a.sourceKind !== b.sourceKind) return sourceRank[a.sourceKind] - sourceRank[b.sourceKind];
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

    const folder = options?.includeFolderFiles === true
      ? this.scanFolderFiles(project)
      : { status: "not_requested" as FolderScanStatus, files: [] as FolderFileEntry[] };

    return {
      projectId: project.projectId,
      projectKey: project.key,
      projectName: project.name,
      projectStatus: project.status,
      ownerPrincipalId: project.ownerPrincipalId,
      owner,
      items,
      counts: {
        kr_delivery: kr.items.length,
        work_memory: memories.items.length,
        project_resource: resources.items.length,
        total: items.length,
      },
      sourceStatus: {
        kr_delivery: kr.status,
        work_memory: memories.status,
        project_resource: resources.status,
      },
      folderScanStatus: folder.status,
      folderFiles: folder.files,
      generatedAt: this.now(),
    };
  }

  // ── a) KR 交付证据 ────────────────────────────────────────────────────────
  private listKrDeliveries(project: ProjectRow): { status: OutcomeSourceStatus; items: KrDeliveryOutcome[] } {
    if (!tableExists(this.controlDb, "sf_kr_deliveries")) return { status: "unavailable", items: [] };
    let rows: Array<Record<string, unknown>>;
    try {
      rows = this.controlDb
        .prepare(
          `SELECT d.delivery_id, d.kr_id, d.kind, d.target_text, d.target_url, d.rel_path, d.abs_path, d.sha256,
                  d.size_bytes, d.mtime_ms, d.validation_status, d.lifecycle, d.supersedes_delivery_id,
                  d.submitted_by_kind, d.submitted_by_id, d.note, d.decided_by, d.decided_at, d.decision_note,
                  d.created_at, d.updated_at,
                  k.title AS kr_title, k.lifecycle AS kr_lifecycle,
                  k.owner_bot_id AS kr_owner_bot_id, b.name AS kr_owner_bot_name
             FROM sf_kr_deliveries d
             LEFT JOIN sf_project_key_results k ON k.kr_id = d.kr_id AND k.project_id = d.project_id
             LEFT JOIN sf_bots b ON b.bot_id = k.owner_bot_id
            WHERE d.project_id = ?
            ORDER BY d.created_at DESC, d.delivery_id DESC`,
        )
        .all(project.projectId);
    } catch {
      return { status: "unavailable", items: [] };
    }

    const items = rows.filter(r => (r.kind === "path" || r.kind === "link")
      && ![r.target_text, r.target_url, r.abs_path, r.rel_path, r.note].some(v => /sfcred:\/\//i.test(String(v))))
      .map((r): KrDeliveryOutcome => {
      const deliveryId = String(r.delivery_id);
      const krTitle = strOrNull(r.kr_title);
      const targetText = sanitizeText(r.target_text);
      const note = sanitizeText(r.note);
      const summarySource = note.trim().length > 0 ? note : targetText;
      const kind = String(r.kind) === "link" ? "link" : "path";
      // URL 形态过脱敏闸门（防链接里夹带凭据）；路径字段保持原样。
      const targetUrl = sanitizeLocation(strOrNull(r.target_url));
      const absPath = strOrNull(r.abs_path);
      const relPath = strOrNull(r.rel_path);
      const location = targetUrl ?? absPath ?? relPath ?? null;
      const titleSource = krTitle && krTitle.trim().length > 0 ? krTitle : targetText.trim().length > 0 ? targetText : deliveryId;
      return {
        sourceKind: "kr_delivery",
        id: deliveryId,
        title: sanitizeText(titleSource),
        summary: summarySource.length > 0 ? sanitizeText(summarySource) : null,
        location,
        ownerBotId: strOrNull(r.kr_owner_bot_id),
        ownerBotName: strOrNull(r.kr_owner_bot_name),
        status: String(r.lifecycle ?? ""),
        projectMatchBy: "foreign_key",
        createdAt: strOrNull(r.created_at),
        updatedAt: strOrNull(r.updated_at),
        deliveryId,
        krId: String(r.kr_id),
        krTitle: krTitle === null ? null : sanitizeText(krTitle),
        krLifecycle: strOrNull(r.kr_lifecycle),
        deliveryKind: kind,
        targetText,
        targetUrl,
        relPath,
        absPath,
        sha256: strOrNull(r.sha256),
        sizeBytes: numOrNull(r.size_bytes),
        mtimeMs: numOrNull(r.mtime_ms),
        validationStatus: String(r.validation_status ?? ""),
        submittedByKind: String(r.submitted_by_kind ?? ""),
        submittedById: String(r.submitted_by_id ?? ""),
        note,
        decidedBy: strOrNull(r.decided_by),
        decidedAt: strOrNull(r.decided_at),
        decisionNote: sanitizeText(r.decision_note),
        supersedesDeliveryId: strOrNull(r.supersedes_delivery_id),
      };
    });
    return { status: "ok", items };
  }

  // ── b) 作品类记忆（memory 库） ────────────────────────────────────────────
  private listWorkMemories(project: ProjectRow): { status: OutcomeSourceStatus; items: WorkMemoryOutcome[] } {
    const db = this.memoryDb;
    if (!db || !tableExists(db, "mem_entries")) return { status: "unavailable", items: [] };
    const hasTombstones = tableExists(db, "mem_tombstones");
    let rows: Array<Record<string, unknown>>;
    try {
      rows = db
        .prepare(
          `SELECT e.entry_id, e.scope_kind, e.scope_id, e.kind, e.title, e.body, e.tags_json, e.trust, e.visibility,
                  e.ai_visible, e.status, e.content_hash, e.confidence, e.created_by_kind, e.created_by_id,
                  e.created_at, e.updated_at
             FROM mem_entries e
            WHERE e.scope_kind = 'project' AND e.kind = 'artifact' AND e.status = 'active'
              AND e.scope_id IN (?, ?)
              ${hasTombstones ? "AND NOT EXISTS (SELECT 1 FROM mem_tombstones t WHERE t.entry_id = e.entry_id)" : ""}
            ORDER BY e.updated_at DESC, e.entry_id DESC`,
        )
        .all(project.projectId, project.key);
    } catch {
      return { status: "unavailable", items: [] };
    }

    const items = rows.filter(r => ![r.title, r.body, r.tags_json].some(v => /sfcred:\/\//i.test(String(v))))
      .map((r): WorkMemoryOutcome => {
      const scopeId = String(r.scope_id);
      // scope_id 混用项目内部 ID 与短键两种写法；只认精确相等，孤儿旧 ID 不匹配任何现存项目。
      const projectMatchBy: OutcomeProjectMatchBy = scopeId === project.projectId ? "project_id" : scopeId === project.key ? "project_key" : "foreign_key";
      const rawBody = String(r.body ?? "");
      const safeBody = readCorpusTextSafe(rawBody);
      const preview = safeBody.slice(0, 200);
      return {
        sourceKind: "work_memory",
        id: String(r.entry_id),
        title: sanitizeText(r.title),
        summary: preview,
        // 记忆是自由文本笔记，没有结构化文件位置列（路径可能埋在正文里）——location 如实为 null。
        location: null,
        // 记忆没有 owner_bot_id 归属列；created_by_* 只是写记忆的 actor（常为汇总主脑），不冒充负责人。
        ownerBotId: null,
        ownerBotName: null,
        status: String(r.status ?? ""),
        projectMatchBy,
        createdAt: strOrNull(r.created_at),
        updatedAt: strOrNull(r.updated_at),
        entryId: String(r.entry_id),
        scopeKind: "project",
        scopeId,
        memoryKind: "artifact",
        bodyPreview: preview,
        bodyChars: rawBody.length,
        tags: parseStringArray(r.tags_json),
        trust: String(r.trust ?? ""),
        visibility: String(r.visibility ?? ""),
        aiVisible: Number(r.ai_visible) === 1,
        createdByKind: String(r.created_by_kind ?? ""),
        createdById: String(r.created_by_id ?? ""),
        contentHash: String(r.content_hash ?? ""),
        confidence: Number(r.confidence ?? 0),
      };
    });
    return { status: "ok", items };
  }

  // ── c) 项目资料簿产物书签（control 库） ──────────────────────────────────
  private listProjectResources(project: ProjectRow): { status: OutcomeSourceStatus; items: ProjectResourceOutcome[] } {
    if (!tableExists(this.controlDb, "sf_library_items") || !tableExists(this.controlDb, "sf_library_projects")) {
      return { status: "unavailable", items: [] };
    }
    let rows: Array<Record<string, unknown>>;
    try {
      // 只取 kind = 'artifact' 的产物位置书签；credential 等其它资料类型绝不进入成果列表（也不读 sealed 列）。
      rows = this.controlDb
        .prepare(
          `SELECT i.id AS item_id, i.kind AS library_kind, i.metadata AS metadata, p.project_id AS project_id
             FROM sf_library_items i
             JOIN sf_library_projects p ON p.item_id = i.id
            WHERE p.project_id = ? AND i.kind = 'artifact'
            ORDER BY i.id ASC`,
        )
        .all(project.projectId);
    } catch {
      return { status: "unavailable", items: [] };
    }

    const botNames = new Map<string, string | null>();
    const lookupBotName = (botId: string | null): string | null => {
      if (!botId) return null;
      if (botNames.has(botId)) return botNames.get(botId) ?? null;
      let name: string | null = null;
      try {
        const row = this.controlDb.prepare(`SELECT name FROM sf_bots WHERE bot_id = ? LIMIT 1`).get(botId);
        name = row ? strOrNull(row.name) : null;
      } catch {
        name = null;
      }
      botNames.set(botId, name);
      return name;
    };

    const items: ProjectResourceOutcome[] = [];
    for (const r of rows) {
      const meta = parseJsonObject(r.metadata);
      if (!meta) continue; // 单条元数据损坏不拖垮整页
      if (r.library_kind !== "artifact" || meta.kind !== undefined && meta.kind !== "artifact") continue;
      // An old or inconsistent metadata row must not reclassify a credential or a
      // workspace/vault reference as a delivered file. Never select sealed values.
      if (meta.account || meta.secret || meta.sealed || meta.credentialId || meta.source === "credential"
        || (meta.ref != null && (typeof meta.ref !== "object" || (meta.ref as { kind?: string }).kind !== "artifact"))
        || /sfcred:\/\//i.test(String(r.metadata))) continue;
      const itemId = String(r.item_id);
      const rawTitle = typeof meta.title === "string" && meta.title.trim().length > 0 ? meta.title : itemId;
      const rawLocation = typeof meta.location === "string" && meta.location.trim().length > 0 ? meta.location.trim() : null;
      const { itemKind, itemKindBasis } = classifyResourceLocation(rawLocation);
      const note = typeof meta.note === "string" ? sanitizeText(meta.note) : "";
      const ownerBotId = typeof meta.botId === "string" && meta.botId.length > 0 ? meta.botId : null;
      const ref = meta.ref !== null && typeof meta.ref === "object" && !Array.isArray(meta.ref) ? (meta.ref as Record<string, unknown>) : null;
      const state = typeof meta.state === "string" && meta.state.length > 0 ? meta.state : "unknown";
      items.push({
        sourceKind: "project_resource",
        id: itemId,
        title: sanitizeText(rawTitle),
        summary: note.length > 0 ? note : null,
        location: sanitizeLocation(rawLocation),
        // 资料 metadata.botId 是「提议/收录这个位置的 BOT」（审计实证），原样返回，不等于文件作者。
        ownerBotId,
        ownerBotName: lookupBotName(ownerBotId),
        status: state,
        projectMatchBy: "foreign_key",
        createdAt: null,
        updatedAt: typeof meta.updatedAt === "string" ? meta.updatedAt : null,
        itemId,
        itemKind,
        itemKindBasis,
        libraryKind: "artifact",
        note,
        source: typeof meta.source === "string" ? meta.source : null,
        // 资料收录时记录的是原生会话 ID（审计实证），不是内部 session_uid。
        sessionId: typeof meta.sessionId === "string" && meta.sessionId.length > 0 ? meta.sessionId : null,
        refKind: ref && typeof ref.kind === "string" ? ref.kind : null,
        refId: ref && typeof ref.id === "string" ? ref.id : null,
      });
    }
    return { status: "ok", items };
  }

  // ── 绑定文件夹第一层浅扫（仅在显式 includeFolderFiles: true 时调用） ──────
  private scanFolderFiles(project: ProjectRow): { status: FolderScanStatus; files: FolderFileEntry[] } {
    const roots = this.readFolderRoots(project);
    if (roots.length === 0) return { status: "unbound", files: [] };
    const files: FolderFileEntry[] = [];
    let readableRoots = 0;
    for (const root of roots) {
      if (files.length >= FOLDER_SCAN_LIMIT) break;
      const listed = this.scanOneRoot(root, FOLDER_SCAN_LIMIT - files.length);
      if (listed === null) continue;
      readableRoots += 1;
      files.push(...listed);
    }
    return { status: readableRoots > 0 ? "scanned" : "unavailable", files };
  }

  private readFolderRoots(project: ProjectRow): string[] {
    const roots: string[] = [];
    const seen = new Set<string>();
    const add = (raw: unknown): void => {
      const p = typeof raw === "string" ? raw.trim() : "";
      if (p.length === 0 || p.includes("\0") || !isAbsolute(p)) return;
      const slashed = p.replace(/\\/g, "/").replace(/\/+$/, "");
      const dedupe = /^[A-Za-z]:\//.test(slashed) || slashed.startsWith("//") ? slashed.toLowerCase() : slashed;
      if (seen.has(dedupe)) return;
      seen.add(dedupe);
      roots.push(p);
    };
    if (tableExists(this.controlDb, "sf_project_roots")) {
      try {
        const rows = this.controlDb
          .prepare(`SELECT path FROM sf_project_roots WHERE project_id = ? ORDER BY created_at ASC, root_id ASC`)
          .all(project.projectId);
        for (const row of rows) add(row.path);
      } catch {
        /* 根表不可读时退回旧单根 root_path */
      }
    }
    add(project.rootPath);
    return roots;
  }

  /**
   * 浅扫一个根目录的第一层普通文件。返回 null 表示该根不可用（不存在/不可读/非普通目录/符号链接根）。
   * 安全约束：不递归、不读文件内容、不写任何文件、不跟随符号链接（根与条目都拒绝符号链接）、
   * 只取文件名/字节数/mtime 毫秒时间戳；跳过 `.git`、`node_modules` 与所有子目录/特殊文件。
   */
  private scanOneRoot(rootPath: string, budget: number): FolderFileEntry[] | null {
    let rootStat: Stats;
    try {
      rootStat = lstatSync(rootPath);
    } catch {
      return null;
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    let entries: Dirent[];
    try {
      entries = readdirSync(rootPath, { withFileTypes: true });
    } catch {
      return null;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const out: FolderFileEntry[] = [];
    for (const entry of entries) {
      if (out.length >= budget) break;
      if (FOLDER_SKIP_NAMES.has(entry.name)) continue;
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const fullPath = join(rootPath, entry.name);
      try {
        const st = lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        out.push({ name: entry.name, sizeBytes: st.size, mtimeMs: st.mtimeMs });
      } catch {
        continue; // 条目在扫描期间消失/不可读：跳过，不影响其余文件
      }
    }
    return out;
  }
}
