/**
 * W3 伙伴 BOT 页深化 · 「本轮实际注入回执」。
 *
 * 调查结论（不造假）：
 *  - 全库没有「逐轮调用快照」表（无 prompt_assembly / injection_snapshot 之类）。
 *  - 唯一真实落库的注入记录是 memory.sqlite 的 `mem_access` 表 action='inject' 行：
 *    assembleInjectContext() 每次装配上下文时为每条被选中的记忆写一行（同一 trace_id 为同一次
 *    装配），字段有 ts / session_uid / actor_id(botId) / entry_id / context_json{projectId}。
 *    它只覆盖「记忆条目」，不含人设、职能、共享便签，也没有轮次号。
 *  - 所以本服务把两块并排、各自如实标注，绝不把「当前配置」冒充「上一轮实际注入」：
 *      ① ledger：真实注入流水（mem_access action='inject'，逐条记忆级）
 *      ② configured：当前生效注入配置（实时读取，非上一轮实测快照）
 */
import type { EngineForPanel } from "../../domain/engine.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { SessionNotesService } from "../sidebar-rail/session-notes-service.ts";
import { N1BotOverviewService } from "./n1-bot-overview-service.ts";
import { W3PartnerError } from "./w3-project-personal-memory-service.ts";

export interface W3InjectionReceiptEntry {
  readonly entryId: string;
  readonly title: string;
  readonly kind: string;
  readonly kindLabel: string;
  readonly excerpt: string;
}

export interface W3InjectionReceiptBatch {
  readonly traceId: string;
  readonly ts: string;
  readonly sessionUid: string | null;
  readonly projectId: string | null;
  readonly entries: readonly W3InjectionReceiptEntry[];
}

export interface W3InjectionReceiptSession {
  readonly sessionUid: string;
  readonly title: string;
  readonly projectId: string | null;
  readonly projectName: string | null;
  readonly status: string;
}

export interface W3InjectionConfiguredSource {
  readonly key: string;
  readonly label: string;
  readonly detail: string;
  readonly count: number | null;
  readonly items: readonly string[];
}

export interface W3InjectionReceipt {
  readonly botId: string;
  readonly generatedAt: string;
  readonly ledger: {
    readonly basis: "mem_access_action_inject";
    readonly label: string;
    readonly note: string;
    readonly totalRows: number;
    readonly totalBatches: number;
    readonly batches: readonly W3InjectionReceiptBatch[];
    readonly truncated: boolean;
    readonly nextCursor: string | null;
  };
  readonly configured: {
    readonly basis: "current_configured_sources";
    readonly label: string;
    readonly note: string;
    readonly sources: readonly W3InjectionConfiguredSource[];
    readonly notes: readonly string[];
  };
  readonly sessions: readonly W3InjectionReceiptSession[];
}

const KIND_LABELS: Record<string, string> = {
  fact: "事实", rule: "规则", lesson: "教训", procedure: "流程",
  episode: "经历", identity: "身份", artifact: "产物", preference: "偏好",
};

function clean(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function flat(text: unknown, max = 160): string {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

type ReceiptCursor =
  | { readonly kind: "keyset"; readonly ts: string; readonly accessId: string }
  | { readonly kind: "legacy"; readonly ts: string };

function encodeReceiptCursor(ts: string, accessId: string): string {
  return Buffer.from(JSON.stringify({ v: 1, ts, accessId }), "utf8").toString("base64url");
}

function decodeReceiptCursor(raw: string): ReceiptCursor | null {
  const text = raw.trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8")) as Record<string, unknown>;
    if (parsed && parsed.v === 1 && typeof parsed.ts === "string" && typeof parsed.accessId === "string"
      && parsed.ts.length > 0 && parsed.accessId.length > 0) {
      return { kind: "keyset", ts: parsed.ts, accessId: parsed.accessId };
    }
    return null;
  } catch { /* not a v1 cursor: fall through to the legacy ISO timestamp form */ }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(text)) return { kind: "legacy", ts: text };
  return null;
}

export class W3InjectionReceiptService {
  constructor(
    private readonly engine: EngineForPanel,
    private readonly memoryDb: SqlDatabase,
    private readonly controlDb?: SqlDatabase,
  ) {}

  private sessionsOf(botId: string): W3InjectionReceiptSession[] {
    try {
      const res = this.engine.listSessionsByBot(botId);
      if (!res.ok) return [];
      return res.data
        .filter((s) => s.status !== "lost")
        .map((s) => ({
          sessionUid: s.sessionUid,
          title: String(s.title ?? s.sessionUid),
          projectId: s.projectId ?? null,
          projectName: s.projectId ? this.projectName(s.projectId) : null,
          status: String(s.status),
        }));
    } catch {
      return [];
    }
  }

  /** 会话是否真的绑定这位 BOT（sf_sessions.bot_id / 活跃岗位成员关系，不依赖可见根过滤）。 */
  private isSessionBoundToBot(botId: string, sessionUid: string): boolean {
    if (this.controlDb) {
      try {
        const row = this.controlDb
          .prepare("SELECT bot_id FROM sf_sessions WHERE session_uid = ? LIMIT 1")
          .get(sessionUid) as Record<string, unknown> | undefined;
        if (row) return String(row.bot_id) === botId;
        const membership = this.controlDb
          .prepare("SELECT 1 AS hit FROM sf_project_memberships WHERE session_uid = ? AND bot_id = ? AND status = 'active' LIMIT 1")
          .get(sessionUid, botId);
        return !!membership;
      } catch { /* fall back to the engine session list below */ }
    }
    try {
      const res = this.engine.listSessionsByBot(botId);
      return res.ok && res.data.some((session) => session.sessionUid === sessionUid);
    } catch {
      return false;
    }
  }

  private projectName(projectId: string): string | null {
    try {
      const detail = this.engine.getProjectDetail(projectId);
      return detail.ok ? detail.data.project.name : projectId;
    } catch {
      return projectId;
    }
  }

  private ledger(botId: string, sessionUid: string | null, cursor: string | null, limit: number): W3InjectionReceipt["ledger"] {
    const conds = ["action = 'inject'", "actor_kind = 'bot'", "actor_id = ?"];
    const params: unknown[] = [botId];
    if (sessionUid) { conds.push("session_uid = ?"); params.push(sessionUid); }
    const baseWhere = conds.join(" AND ");
    const totalRows = Number(this.memoryDb.prepare(`SELECT COUNT(*) AS n FROM mem_access WHERE ${baseWhere}`).get(...params)?.n ?? 0);
    const totalBatches = Number(
      this.memoryDb.prepare(`SELECT COUNT(DISTINCT trace_id) AS n FROM mem_access WHERE ${baseWhere}`).get(...params)?.n ?? 0,
    );

    let cursorInfo: ReceiptCursor | null = null;
    if (cursor) {
      cursorInfo = decodeReceiptCursor(cursor);
      if (!cursorInfo) throw new W3PartnerError("INVALID_RECEIPT_CURSOR", "分页游标格式无效，请从第一页重新获取", 400);
    }

    // Two-stage pagination over complete trace batches: first pick the ordered trace_id page
    // with a (ts, access_id) keyset over each batch's head row (MAX(ts || '|' || access_id)),
    // then load every row of the chosen batches in full — a batch is never torn across pages.
    const batchPageLimit = limit + 1;
    let traceRows: Array<Record<string, unknown>>;
    if (cursorInfo?.kind === "keyset") {
      traceRows = this.memoryDb
        .prepare(
          `SELECT trace_id, MAX(ts || '|' || access_id) AS sort_key
             FROM mem_access
            WHERE ${baseWhere}
            GROUP BY trace_id
           HAVING MAX(ts || '|' || access_id) < ?
            ORDER BY sort_key DESC
            LIMIT ?`,
        )
        .all(...params, `${cursorInfo.ts}|${cursorInfo.accessId}`, batchPageLimit) as Array<Record<string, unknown>>;
    } else if (cursorInfo?.kind === "legacy") {
      traceRows = this.memoryDb
        .prepare(
          `SELECT trace_id, MAX(ts || '|' || access_id) AS sort_key
             FROM mem_access
            WHERE ${baseWhere} AND ts < ?
            GROUP BY trace_id
            ORDER BY sort_key DESC
            LIMIT ?`,
        )
        .all(...params, cursorInfo.ts, batchPageLimit) as Array<Record<string, unknown>>;
    } else {
      traceRows = this.memoryDb
        .prepare(
          `SELECT trace_id, MAX(ts || '|' || access_id) AS sort_key
             FROM mem_access
            WHERE ${baseWhere}
            GROUP BY trace_id
            ORDER BY sort_key DESC
            LIMIT ?`,
        )
        .all(...params, batchPageLimit) as Array<Record<string, unknown>>;
    }
    const hasMore = traceRows.length > limit;
    const pageTraceIds = traceRows.slice(0, limit).map((row) => String(row.trace_id));
    let rows: Array<Record<string, unknown>> = [];
    if (pageTraceIds.length > 0) {
      const traceMarks = pageTraceIds.map(() => "?").join(",");
      rows = this.memoryDb
        .prepare(
          `SELECT access_id, entry_id, session_uid, ts, trace_id, context_json
             FROM mem_access WHERE ${baseWhere} AND trace_id IN (${traceMarks})
            ORDER BY ts DESC, access_id DESC`,
        )
        .all(...params, ...pageTraceIds) as Array<Record<string, unknown>>;
    }

    const ids = [...new Set(rows.map((row) => String(row.entry_id)))];
    const details = new Map<string, { title: string; kind: string; excerpt: string }>();
    if (ids.length > 0) {
      const marks = ids.map(() => "?").join(",");
      const memoryRows = this.memoryDb
        .prepare(
          `SELECT e.entry_id, e.kind, e.title, substr(e.body, 1, 200) AS excerpt
             FROM mem_entries e
            WHERE e.entry_id IN (${marks})
              AND e.status = 'active'
              AND NOT EXISTS (SELECT 1 FROM mem_tombstones t WHERE t.entry_id = e.entry_id)`,
        )
        .all(...ids) as Array<Record<string, unknown>>;
      for (const row of memoryRows) {
        details.set(String(row.entry_id), { title: String(row.title), kind: String(row.kind), excerpt: flat(row.excerpt) });
      }
    }

    type BatchAcc = { traceId: string; ts: string; sessionUid: string | null; projectId: string | null; entries: W3InjectionReceiptEntry[] };
    const grouped = new Map<string, BatchAcc>();
    for (const row of rows) {
      const traceId = String(row.trace_id ?? "");
      let batch = grouped.get(traceId);
      if (!batch) {
        let projectId: string | null = null;
        try {
          const ctx = JSON.parse(String(row.context_json ?? "{}")) as { projectId?: unknown };
          projectId = typeof ctx.projectId === "string" && ctx.projectId.trim() ? ctx.projectId : null;
        } catch { /* ignore bad context json */ }
        batch = { traceId, ts: String(row.ts ?? ""), sessionUid: row.session_uid == null ? null : String(row.session_uid), projectId, entries: [] };
        grouped.set(traceId, batch);
      }
      const entryId = String(row.entry_id);
      const detail = details.get(entryId);
      const kind = detail?.kind ?? "";
      batch.entries.push({
        entryId,
        title: detail?.title ?? "（记忆已遗忘或不可用）",
        kind,
        kindLabel: KIND_LABELS[kind] ?? (kind || "记忆"),
        excerpt: detail?.excerpt ?? "",
      });
    }
    const batches = pageTraceIds
      .map((traceId) => grouped.get(traceId))
      .filter((batch): batch is BatchAcc => !!batch);
    let nextCursor: string | null = null;
    if (hasMore && pageTraceIds.length > 0) {
      const lastKey = String(traceRows[limit - 1]!.sort_key ?? "");
      const sep = lastKey.indexOf("|");
      if (sep > 0) nextCursor = encodeReceiptCursor(lastKey.slice(0, sep), lastKey.slice(sep + 1));
    }
    return {
      basis: "mem_access_action_inject",
      label: "真实注入记录（mem_access 记忆注入流水）",
      note: "来自 memory.sqlite 的 mem_access 表 action='inject'：assembleInjectContext() 每次装配上下文时为每条被选中的记忆写一行，同一 trace_id 为同一次装配。只覆盖「记忆条目」，不含人设、职能、共享便签，也没有轮次号；无记录只说明没有这段流水，不等于当前没有配置来源。",
      totalRows,
      totalBatches,
      batches,
      truncated: hasMore,
      nextCursor,
    };
  }

  private configuredSources(
    botId: string,
    sessionUid: string | null,
    n1detail: { bio?: string; tagline?: string } | null,
  ): W3InjectionConfiguredSource[] {
    const sources: W3InjectionConfiguredSource[] = [];
    try {
      const total = Number(
        this.memoryDb
          .prepare("SELECT COUNT(*) AS n FROM mem_entries e WHERE e.scope_kind = 'bot' AND e.scope_id = ? AND e.status = 'active' AND e.ai_visible = 1 AND NOT EXISTS (SELECT 1 FROM sf_bot_project_personal_memory p WHERE p.memory_id = e.entry_id)")
          .get(botId)?.n ?? 0,
      );
      const hidden = Number(
        this.memoryDb
          .prepare("SELECT COUNT(*) AS n FROM mem_entries e WHERE e.scope_kind = 'bot' AND e.scope_id = ? AND e.status = 'active' AND e.ai_visible = 0 AND NOT EXISTS (SELECT 1 FROM sf_bot_project_personal_memory p WHERE p.memory_id = e.entry_id)")
          .get(botId)?.n ?? 0,
      );
      const titles = (this.memoryDb
        .prepare("SELECT e.title FROM mem_entries e WHERE e.scope_kind = 'bot' AND e.scope_id = ? AND e.status = 'active' AND e.ai_visible = 1 AND NOT EXISTS (SELECT 1 FROM sf_bot_project_personal_memory p WHERE p.memory_id = e.entry_id) ORDER BY e.updated_at DESC LIMIT 5")
        .all(botId) as Array<Record<string, unknown>>).map((row) => String(row.title));
      sources.push({
        key: "self_memory",
        label: "自身长期记忆",
        detail: `${total} 条可注入（ai_visible=1）；另有 ${hidden} 条对 AI 隐藏（不注入）`,
        count: total,
        items: titles,
      });
    } catch { /* leave source out on read failure */ }

    try {
      const bucketRows = this.memoryDb
        .prepare(
          `SELECT p.project_id AS project_id, COUNT(*) AS n
             FROM sf_bot_project_personal_memory p
             JOIN mem_entries e ON e.entry_id = p.memory_id
            WHERE p.bot_id = ? AND e.status = 'active' AND e.ai_visible = 1
              AND e.scope_kind = 'bot' AND e.scope_id = p.bot_id
            GROUP BY p.project_id
            ORDER BY p.project_id ASC`,
        )
        .all(botId) as Array<Record<string, unknown>>;
      const total = bucketRows.reduce((sum, row) => sum + Number(row.n ?? 0), 0);
      sources.push({
        key: "project_personal_memory",
        label: "项目个人记忆",
        detail: `${total} 条可注入，分属 ${bucketRows.length} 个项目的个人项目记忆桶（仅在对应项目上下文注入）`,
        count: total,
        items: bucketRows.slice(0, 10).map((row) => `${this.projectName(String(row.project_id))}：${Number(row.n ?? 0)} 条`),
      });
    } catch { /* leave source out on read failure */ }

    try {
      const detail = this.engine.getBotDetail(botId);
      const bot = detail.ok ? detail.data : null;
      const version = bot?.currentVersion;
      const pieces = [
        n1detail?.bio ? `简介（bio）：${flat(n1detail.bio, 120)}` : "",
        version?.whenText ? `何时用：${flat(version.whenText, 80)}` : "",
        version?.expectedText ? `期望：${flat(version.expectedText, 80)}` : "",
        version?.avoidText ? `避免：${flat(version.avoidText, 80)}` : "",
      ].filter((piece) => piece.length > 0);
      sources.push({
        key: "persona",
        label: "人设 / 简介（bio）来源",
        detail: pieces.length > 0 ? "来自伙伴当前版本的资料文本" : "伙伴资料未填写人设文本",
        count: null,
        items: pieces,
      });
      const mounted = bot?.mountedFunctions ?? [];
      sources.push({
        key: "functions",
        label: "挂载职能",
        detail: `${mounted.length} 个已挂载职能（含等级 / 修订）`,
        count: mounted.length,
        items: mounted.map((fn) => `${fn.name} · ${String(fn.level)} · 修订 ${String(fn.revision)} · ${String(fn.status)}`),
      });
    } catch { /* leave persona/functions out on read failure */ }

    try {
      const notes = sessionUid && this.controlDb
        ? new SessionNotesService({ db: this.controlDb }).listSharedNotesForBot(sessionUid)
        : [];
      sources.push({
        key: "shared_notes",
        label: "该会话的共享便签",
        detail: sessionUid ? `${notes.length} 条该会话的共享便签（按会话读取，非只发给该伙伴）` : "共享便签按会话生效：选择会话后列出",
        count: notes.length,
        items: notes.slice(0, 5).map((note) => `${note.title}：${flat(note.body, 100)}`),
      });
    } catch { /* leave notes out on read failure */ }

    if (sessionUid) {
      try {
        const count = Number(
          this.memoryDb
            .prepare("SELECT COUNT(*) AS n FROM mem_entries WHERE scope_kind = 'session' AND scope_id = ? AND status = 'active' AND ai_visible = 1")
            .get(sessionUid)?.n ?? 0,
        );
        sources.push({ key: "session_memory", label: "本会话记忆", detail: `${count} 条会话级记忆（scope_kind='session'）`, count, items: [] });
      } catch { /* optional */ }
    }
    return sources;
  }

  async getReceipt(
    botId: string,
    options: { readonly sessionUid?: string | null; readonly cursor?: string | null; readonly limit?: number } = {},
  ): Promise<W3InjectionReceipt> {
    const id = clean(botId);
    if (!id) throw new W3PartnerError("INVALID_BOT_ID", "BOT 标识不能为空", 400);
    const detail = this.engine.getBotDetail(id);
    if (!detail.ok) throw new W3PartnerError(detail.code || "BOT_NOT_FOUND", detail.message || "没有找到这位伙伴", 404);
    const sessionUid = clean(options.sessionUid) || null;
    const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)));
    let n1detail: { bio?: string; tagline?: string } | null = null;
    try {
      n1detail = await new N1BotOverviewService(this.engine, this.controlDb).getBotDetail(id);
    } catch { /* the engine detail still carries the persona text */ }
    const sessions = this.sessionsOf(id);
    const normalizedSession = sessionUid ?? null;
    if (normalizedSession && !this.isSessionBoundToBot(id, normalizedSession)) {
      throw new W3PartnerError("SESSION_NOT_BOUND_TO_BOT", "该会话未绑定到这位伙伴，不能查看其会话注入来源", 403);
    }
    return {
      botId: id,
      generatedAt: new Date().toISOString(),
      ledger: this.ledger(id, normalizedSession, clean(options.cursor) || null, limit),
      configured: {
        basis: "current_configured_sources",
        label: "当前生效注入配置（实时读取，非上一轮实测快照）",
        note: "以下来源是按当前配置实时读出的「将注入」清单，不是上一轮实际注入的证据，也不是逐轮快照。与上方「真实注入记录」分块阅读。",
        sources: this.configuredSources(id, normalizedSession, n1detail),
        notes: [
          "共享记忆注入是否启用、单次上限，由宿主配置 sharedMemoryInjection / sharedMemoryMaxItems 决定（未在库内落盘，此处不臆测其开关）。",
          "「真实注入记录」只覆盖 mem_access action='inject' 的记忆条目流水（有保留期，可能被滚动清理）；人设、职能、共享便签没有逐轮记录。",
          "「该会话的共享便签」按所选会话的 session_uid 读取该会话的共享便签（share_with_bot=1），不是只发给该伙伴的专属便签。",
        ],
      },
      sessions,
    };
  }
}
