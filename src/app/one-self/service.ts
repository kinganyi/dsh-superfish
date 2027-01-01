/**
 * One Self home-page backend service.
 *
 * Every accepted write goes through the authenticated owner route (the route layer calls
 * `rctx.requireOwner()` first and passes the verified principal down here). All state is
 * stored in the durable `sf_os_*` sqlite tables created by `ensureSelfAndOnboardingSchema`.
 *
 * Inline tool execution in production runs through the bound `toolExecutePort` built on the
 * host `tools.execute` batch API (single call, without `agent` or `log`), so executing an
 * approved card creates no temporary Agent and no host Session record or JSONL session log.
 * The legacy `temp_session_created` column remains initialised to 0 for schema/test
 * compatibility and is never incremented; it is a stored column, not a host-session counter.
 */
import { randomUUID } from "node:crypto";
import { redactCorpusText } from "../../domain/redact.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { inImmediateTx } from "../../storage/sqlite-engine.ts";
import { escapeLikePattern } from "../../storage/store-helpers.ts";
import type {
  BubbleSettings,
  HomeBody,
  HomeOverview,
  InboxCounts,
  InboxGrantDetail,
  InboxItem,
  InboxKind,
  InboxView,
  OwnerAttribution,
  PortableMessageView,
  PortableSourceLink,
  PinnedProject,
} from "./types.ts";

import { HomeTurns, type HomePorts } from "./turns.ts";
import { OneSelfError } from "./errors.ts";
export { OneSelfError } from "./errors.ts";
export type { HomePorts, ModelPort, ModelInput, ModelChunk } from "./turns.ts";
export type { ToolExecutePort, ToolRequest } from "./inline-tools.ts";
export { createEvolutionPort, createGrowthSourcePorts, type EvolutionPort, type GrowthSourcePorts, type GrowthSelection } from "./growth.ts";
export const ONE_SELF_GREETING = "我是超级肥鱼。今天想先看成果，还是跟我聊聊？";
export { ONE_SELF_DEMO_MODE_LABEL } from "./turns.ts";
export const ONE_SELF_PERSONA_VERSION = "v3";
export const ONE_SELF_ONLINE_LABEL = "在线";

const INBOX_KINDS: readonly InboxKind[] = ["artifact", "grant", "memory", "question"];
const HOME_BODIES: readonly HomeBody[] = [
  { key: "main", label: "主页长驻会话", statusText: "在线", online: true },
  { key: "bubble", label: "随身球 / 浮窗", statusText: "待命", online: true },
  { key: "sidebar", label: "右栏「她」Tab", statusText: "已连接", online: true },
  { key: "desktop-pet", label: "外部桌宠桥", statusText: "未开启", online: false },
];

export interface OneSelfServiceOptions extends HomePorts {
  readonly db: SqlDatabase;
  readonly now?: () => string;
  readonly preview?: boolean;
}

function toCount(value: unknown): number { return Number(value ?? 0); }

export class OneSelfService {
  private readonly db: SqlDatabase;
  private readonly clock: () => string;

  private readonly turns: HomeTurns;
  private readonly preview: boolean;
  constructor(options: OneSelfServiceOptions) {
    this.db = options.db;
    this.clock = options.now ?? (() => new Date().toISOString());
    this.preview = options.preview === true;
    this.turns = new HomeTurns(this.db, this.clock, options, this.preview);
  }

  private now(): string { return this.clock(); }

  // ── Overview ─────────────────────────────────────────────────────────────
  getOverview(): HomeOverview {
    const pinned: PinnedProject[] = this.db.prepare(
      "SELECT project_key, title, pending_count, latest_artifact_name FROM sf_os_pinned_projects ORDER BY sort_order, project_key",
    ).all().map((row) => ({
      projectKey: String(row.project_key),
      title: String(row.title),
      pendingCount: toCount(row.pending_count),
      latestArtifactName: String(row.latest_artifact_name),
    }));
    return {
      personaVersion: ONE_SELF_PERSONA_VERSION,
      onlineLabel: this.turns.connected ? ONE_SELF_ONLINE_LABEL : "模型未连接",
      capabilitySummary: this.preview ? { mounted: 13, needConfirm: 2 } : { mounted: Number(this.turns.connected), needConfirm: 0 },
      bodies: this.preview ? HOME_BODIES : HOME_BODIES.map(b => ({ ...b, online: (b.key === "main" || b.key === "bubble") && this.turns.connected,
        statusText: b.key === "main" || b.key === "bubble" ? this.turns.connected ? "在线" : "模型未连接" : "未核实" })),
      greeting: ONE_SELF_GREETING,
      inboxCounts: this.getInboxCounts(),
      pinnedProjects: pinned,
      portraitAssetMap: {},
    };
  }

  // ── Four-in-one inbox ────────────────────────────────────────────────────
  getInboxCounts(): InboxCounts {
    const counts: Record<InboxKind, number> = { artifact: 0, grant: 0, memory: 0, question: 0 };
    const rows = this.db.prepare(
      "SELECT kind, COUNT(*) AS n FROM sf_os_home_inbox WHERE status = 'pending' GROUP BY kind",
    ).all();
    for (const row of rows) {
      const kind = String(row.kind);
      if (kind === "artifact" || kind === "grant" || kind === "memory" || kind === "question") counts[kind] = toCount(row.n);
    }
    return counts;
  }

  private readInboxItem(row: Record<string, unknown>): InboxItem {
    const base: InboxItem = {
      id: String(row.id),
      kind: String(row.kind) as InboxKind,
      title: String(row.title),
      summaryText: String(row.summary_text),
      sourceLabel: String(row.source_label),
    };
    if (row.grant_detail_json !== null && row.grant_detail_json !== undefined) {
      const detail = JSON.parse(String(row.grant_detail_json)) as InboxGrantDetail;
      return { ...base, grantDetail: detail };
    }
    return base;
  }

  getInbox(kind?: string | null): InboxView {
    if (kind !== undefined && kind !== null && kind !== "" && kind !== "all" && !INBOX_KINDS.includes(kind as InboxKind)) {
      throw new OneSelfError("INBOX_KIND_INVALID", "收件箱分类无效。");
    }
    const rows = kind && kind !== "all"
      ? this.db.prepare("SELECT * FROM sf_os_home_inbox WHERE status = 'pending' AND kind = ? ORDER BY sort_order, id").all(kind)
      : this.db.prepare("SELECT * FROM sf_os_home_inbox WHERE status = 'pending' ORDER BY sort_order, id").all();
    return { items: rows.map((row) => this.readInboxItem(row)), counts: this.getInboxCounts() };
  }

  decideInbox(itemId: string, action: string, attribution: OwnerAttribution): {
    decided: true; removedId: string; counts: InboxCounts; feedbackText: string; auditId: string;
  } {
    if (action !== "allow_once" && action !== "allow_session" && action !== "deny") {
      throw new OneSelfError("INBOX_INVALID_ACTION", "收件箱决定动作无效。");
    }
    const row = this.db.prepare("SELECT * FROM sf_os_home_inbox WHERE id = ?").get(itemId);
    if (!row) throw new OneSelfError("INBOX_ITEM_NOT_FOUND", "这条收件箱消息不存在。", 404);
    if (String(row.status) !== "pending") throw new OneSelfError("INBOX_ITEM_ALREADY_DECIDED", "这条收件箱消息已经处理过了。", 409);
    const allowed = action === "allow_once" || action === "allow_session";
    const feedbackText = allowed ? (this.preview ? "已允许，她正在继续" : "已批准，尚未执行") : "已拒绝";
    const ts = this.now();
    const auditId = `osaud_${randomUUID()}`;
    const kind = String(row.kind);
    inImmediateTx(this.db, () => {
      this.db.prepare("DELETE FROM sf_os_home_inbox WHERE id = ?").run(itemId);
      this.db.prepare(
        "INSERT INTO sf_os_audit_log (audit_id, ts, category, action, target_id, actor, on_behalf_of, recorded_by, delegation_ref, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(auditId, ts, "home_inbox_decide", action, itemId, attribution.actor, attribution.onBehalfOf, attribution.recordedBy, attribution.delegationRef, JSON.stringify({ kind, allowed, decidedAt: ts }));
    });
    return { decided: true, removedId: itemId, counts: this.getInboxCounts(), feedbackText, auditId };
  }

  // ── Inline main chat (no temporary host session) ───────────────────────
  getChat(turnId?: string | null) { return this.turns.get(turnId); }
  readStream(turnId: string, after = 0) { return this.turns.delta(turnId, after); }
  postChat(input: Parameters<HomeTurns["post"]>[0]) { return this.turns.post(input); }
  getInlineCard(id: string) { return this.turns.tools.card(id); }
  decideInlineCard(id: string, action: string, actor: OwnerAttribution) { return this.turns.decide(id, action, actor); }
  async executeInlineCard(id: string, actor: OwnerAttribution) {
    const execResult = await this.turns.tools.run(id, actor);
    const outcome = await this.turns.appendToolOutcomeReply(execResult.turnId, {
      ok: execResult.status === "executed",
      ...(execResult.outputText !== undefined ? { outputText: execResult.outputText } : {}),
      statusLabel: execResult.statusLabel,
      unconfirmed: execResult.status === "interrupted",
    });
    const view = this.getChat(execResult.turnId);
    return {
      ...execResult,
      ...(outcome.replyText ? { replyText: outcome.replyText } : {}),
      messages: view.messages,
      turns: view.turns,
    };
  }
  getProposal(id: string) { return this.turns.growth.get(id); }
  listProposals() { return this.turns.growth.list(); }
  reflect(input: Parameters<HomeTurns["growth"]["reflect"]>[0]) { return this.turns.growth.reflect(input); }
  decideProposal(id: string, action: string, edit?: unknown, actor?: OwnerAttribution) {
    return this.turns.growth.decide(id, action, edit, actor);
  }
  periodicReview(messageId: string) { return this.turns.growth.fromMessage(messageId, "periodic"); }
  generateFromCorpusReflection() { return this.turns.growth.generateFromCorpusReflection(); }
  generateFromKnowledgeDistillation() { return this.turns.growth.generateFromKnowledgeDistillation(); }
  generateFromProjectReview() { return this.turns.growth.generateFromProjectReview(); }
  generateAllSources() { return this.turns.growth.generateAllSources(); }
  dispose() { this.turns.dispose(); }

  // ── Bubble settings + portable short chat ────────────────────────────────
  getBubbleSettings(): BubbleSettings {
    const row = this.db.prepare("SELECT keep_main_chat_clean, record_to_memory FROM sf_os_self_settings WHERE id = 1").get();
    return {
      keepMainChatClean: toCount(row?.keep_main_chat_clean ?? 1) === 1,
      recordToMemory: toCount(row?.record_to_memory ?? 1) === 1,
    };
  }

  setBubbleSettings(input: { keepMainChatClean?: unknown; recordToMemory?: unknown }): BubbleSettings {
    const current = this.getBubbleSettings();
    const keep = typeof input.keepMainChatClean === "boolean" ? input.keepMainChatClean : current.keepMainChatClean;
    const record = typeof input.recordToMemory === "boolean" ? input.recordToMemory : current.recordToMemory;
    this.db.prepare(`INSERT INTO sf_os_self_settings(id,keep_main_chat_clean,record_to_memory,updated_at) VALUES(1,?,?,?)
      ON CONFLICT(id) DO UPDATE SET keep_main_chat_clean=excluded.keep_main_chat_clean,
      record_to_memory=excluded.record_to_memory, updated_at=excluded.updated_at`)
      .run(keep ? 1 : 0, record ? 1 : 0, this.now());
    return this.getBubbleSettings();
  }

  private portableFromRow(row: Record<string, unknown>): PortableMessageView {
    let sourceLink: PortableSourceLink | undefined;
    if (row.source_json !== null && row.source_json !== undefined) {
      try { sourceLink = JSON.parse(String(row.source_json)) as PortableSourceLink; } catch { sourceLink = undefined; }
    }
    return {
      messageId: String(row.message_id),
      role: String(row.role),
      text: String(row.text),
      createdAt: String(row.created_at),
      mergedToMain: toCount(row.merged_to_main) === 1,
      ...(sourceLink ? { sourceLink } : {}),
    };
  }

  getCompanionBubbleView(): { settings: BubbleSettings; messages: PortableMessageView[] } {
    const rows = this.db.prepare("SELECT * FROM sf_os_portable_messages ORDER BY seq ASC").all();
    return { settings: this.getBubbleSettings(), messages: rows.map((row) => this.portableFromRow(row)) };
  }

  private previewBubbleReply(text: string): { reply: string; sourceLink?: PortableSourceLink } {
    if (/海报/u.test(text) && /(谁|谁在做|在做)/u.test(text)) {
      return {
        reply: "第 3 集那张海报由海报设计师阿蓝在做，她在「宣传海报」工作线负责。",
        sourceLink: { label: "言纹 · 第 3 集 / 宣传海报工作线", jumpUrl: "/superfish/v3/projects/yanwen-ep3?workline=poster" },
      };
    }
    return { reply: "我在。这条回答来自样板本地演示流，没有调用外部模型。" };
  }

  async sendCompanionBubble(text: string): Promise<{
    reply: string; message: PortableMessageView | null; sourceLink?: PortableSourceLink;
    recorded: boolean; ephemeral: boolean; settings: BubbleSettings; autoMergedToMain: boolean;
  }> {
    const cleaned = typeof text === "string" ? redactCorpusText(text.trim(), 0).storedText : "";
    if (cleaned.length === 0) throw new OneSelfError("BUBBLE_TEXT_EMPTY", "消息不能为空。");
    if (cleaned.length > 32000) throw new OneSelfError("CHAT_MESSAGE_TOO_LONG", "请缩短消息再发送。");
    const settings = this.getBubbleSettings();
    const ts = this.now();
    const { reply, sourceLink } = this.preview ? this.previewBubbleReply(cleaned) : { reply: await this.turns.bubble(cleaned), sourceLink: undefined };
    let message: PortableMessageView | null = null;
    let autoMergedToMain = false;
    inImmediateTx(this.db, () => {
      if (settings.recordToMemory) {
        const userMessageId = `pmsg_${randomUUID()}`;
        const assistantMessageId = `pmsg_${randomUUID()}`;
        this.db.prepare("INSERT INTO sf_os_portable_messages (message_id, role, text, created_at, source_json, merged_to_main, merged_at) VALUES (?, 'user', ?, ?, NULL, 0, NULL)")
          .run(userMessageId, cleaned, ts);
        this.db.prepare("INSERT INTO sf_os_portable_messages (message_id, role, text, created_at, source_json, merged_to_main, merged_at) VALUES (?, 'assistant', ?, ?, ?, 0, NULL)")
          .run(assistantMessageId, reply, ts, sourceLink ? JSON.stringify(sourceLink) : null);
        if (!settings.keepMainChatClean) {
          this.db.prepare("INSERT INTO sf_os_main_messages (message_id, turn_id, role, text, kind, card_id, created_at, meta_json) VALUES (?, NULL, 'assistant', ?, 'portable_auto_merge', NULL, ?, NULL)")
            .run(`msg_${randomUUID()}`, `随身摘要：${cleaned} — ${reply}`, ts);
          // Source rows were just auto-merged: mark them merged so manual merge cannot duplicate them.
          this.db.prepare("UPDATE sf_os_portable_messages SET merged_to_main = 1, merged_at = ? WHERE message_id IN (?, ?)")
            .run(ts, userMessageId, assistantMessageId);
          autoMergedToMain = true;
          message = { messageId: assistantMessageId, role: "assistant", text: reply, createdAt: ts, mergedToMain: true, ...(sourceLink ? { sourceLink } : {}) };
        } else {
          message = { messageId: assistantMessageId, role: "assistant", text: reply, createdAt: ts, mergedToMain: false, ...(sourceLink ? { sourceLink } : {}) };
        }
      }
    });
    return { reply, message, ...(sourceLink ? { sourceLink } : {}), recorded: settings.recordToMemory, ephemeral: !settings.recordToMemory, settings, autoMergedToMain };
  }

  getPortableHistory(q?: string | null): { items: PortableMessageView[]; total: number } {
    const needle = typeof q === "string" ? q.trim() : "";
    const rows = needle.length > 0
      ? this.db.prepare("SELECT * FROM sf_os_portable_messages WHERE text LIKE ? ESCAPE '\\' ORDER BY seq ASC").all(`%${escapeLikePattern(needle)}%`)
      : this.db.prepare("SELECT * FROM sf_os_portable_messages ORDER BY seq ASC").all();
    const items = rows.map((row) => this.portableFromRow(row));
    return { items, total: items.length };
  }

  mergePortableToMain(input?: { messageIds?: string[] }): { merged: true; mainMessageId: string; summary: string; mergedCount: number; mainMessageIds: string[]; remainingCount: number; truncated: boolean } {
    const ids = Array.isArray(input?.messageIds) ? input!.messageIds!.filter((id): id is string => typeof id === "string") : null;
    let rows = this.db.prepare("SELECT * FROM sf_os_portable_messages WHERE merged_to_main = 0 ORDER BY seq ASC").all();
    // Explicit selection (including []) only merges the requested ids; only omitted messageIds merges all unmerged.
    if (ids !== null) rows = rows.filter((row) => ids.includes(String(row.message_id)));
    if (rows.length === 0) throw new OneSelfError("PORTABLE_MERGE_EMPTY", "没有可并入主页的随身记录。");
    const pieces = rows.map((row) => `${String(row.role) === "user" ? "你" : "她"}：${String(row.text)}`);
    // Segmented merge: never cut the tail away and still call every selected row merged. Every
    // record is fully carried by one or more <=1000-unit summary messages; only covered rows are marked.
    const budget = 1000 - "随身摘要：".length;
    const segments: Array<{ text: string; messageIds: string[] }> = [];
    let cur = "", curIds: string[] = [];
    for (let i = 0; i < pieces.length; i++) {
      let rest = pieces[i]!;
      while (rest.length) {
        const sep = cur ? "；" : "";
        const room = budget - cur.length - sep.length;
        if (room <= 0) { segments.push({ text: cur, messageIds: curIds }); cur = ""; curIds = []; continue; }
        if (rest.length <= room) { cur += sep + rest; curIds.push(String(rows[i]!.message_id)); rest = ""; }
        else {
          let cut = room; const code = rest.charCodeAt(cut - 1);
          if (code >= 0xD800 && code <= 0xDBFF) cut--;
          cur += sep + rest.slice(0, cut); rest = rest.slice(cut);
          if (cut > 0) curIds.push(String(rows[i]!.message_id));
          segments.push({ text: cur, messageIds: curIds }); cur = ""; curIds = [];
        }
      }
    }
    if (cur) segments.push({ text: cur, messageIds: curIds });
    const covered = new Set(segments.flatMap((s) => s.messageIds));
    const ts = this.now();
    const mainMessageIds = segments.map(() => `msg_merge_${randomUUID()}`);
    inImmediateTx(this.db, () => {
      for (let i = 0; i < segments.length; i++) {
        const seg = segments[i]!, text = `随身摘要：${seg.text}`;
        this.db.prepare("INSERT INTO sf_os_main_messages (message_id, turn_id, role, text, kind, card_id, created_at, meta_json) VALUES (?, NULL, 'assistant', ?, 'portable_summary', NULL, ?, ?)")
          .run(mainMessageIds[i], text, ts, JSON.stringify({ source: "portable", messageIds: seg.messageIds }));
        this.db.prepare("INSERT INTO sf_os_portable_merge_log (merge_id, summary, message_ids_json, main_message_id, created_at) VALUES (?, ?, ?, ?, ?)")
          .run(`pmerge_${randomUUID()}`, text, JSON.stringify(seg.messageIds), mainMessageIds[i], ts);
      }
      for (const row of rows) {
        if (!covered.has(String(row.message_id))) continue;
        this.db.prepare("UPDATE sf_os_portable_messages SET merged_to_main = 1, merged_at = ? WHERE message_id = ?").run(ts, String(row.message_id));
      }
    });
    const remainingCount = Number((this.db.prepare("SELECT count(*) AS n FROM sf_os_portable_messages WHERE merged_to_main = 0").get() as { n?: number } | undefined)?.n ?? 0);
    return { merged: true, mainMessageId: mainMessageIds[0]!, summary: segments.map((s) => `随身摘要：${s.text}`).join("\n"),
      mergedCount: covered.size, mainMessageIds, remainingCount, truncated: false };
  }

  // ── Portrait manifest (owner-created art is optional; placeholder otherwise) ──
  getPortraitManifest(): { assets: Array<{ key: string; url: string; sourceType: string; alt: string }> } {
    return { assets: [] };
  }
}

export function createOneSelfService(options: OneSelfServiceOptions): OneSelfService {
  return new OneSelfService(options);
}
