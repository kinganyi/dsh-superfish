/**
 * One Self home-page backend service.
 *
 * Every accepted write goes through the authenticated owner route (the route layer calls
 * `rctx.requireOwner()` first and passes the verified principal down here). All state is
 * stored in the durable `sf_os_*` sqlite tables created by `ensureSelfAndOnboardingSchema`.
 *
 * No code path in this module creates a host session record: there is no session dependency
 * at all, which is exactly why the left sidebar never shows a temporary "home assistant"
 * conversation. The `temp_session_created` counter is initialised to 0 at schema time and
 * is never incremented; tests assert it stays 0 after three inline chat rounds.
 */
import { randomUUID } from "node:crypto";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { inImmediateTx } from "../../storage/sqlite-engine.ts";
import type {
  BubbleSettings,
  ChatMessageView,
  ChatTurnView,
  HomeBody,
  HomeChatView,
  HomeOverview,
  InboxCounts,
  InboxGrantDetail,
  InboxItem,
  InboxKind,
  InboxView,
  InlineGrantCardView,
  OwnerAttribution,
  PortableMessageView,
  PortableSourceLink,
  PinnedProject,
  ProposalView,
} from "./types.ts";

export const ONE_SELF_GREETING = "我是超级肥鱼。今天想先看成果，还是跟我聊聊？";
export const ONE_SELF_DEMO_MODE_LABEL = "样板本地演示流（非外部模型调用）";
export const ONE_SELF_PERSONA_VERSION = "v3";
export const ONE_SELF_ONLINE_LABEL = "在线";

const INBOX_KINDS: readonly InboxKind[] = ["artifact", "grant", "memory", "question"];
const GRANT_OPTIONS = [
  { action: "allow_once", label: "允许这一次" },
  { action: "allow_session", label: "本会话内同类都允许" },
  { action: "deny", label: "拒绝" },
] as const;

const HOME_BODIES: readonly HomeBody[] = [
  { key: "main", label: "主页长驻会话", statusText: "在线", online: true },
  { key: "bubble", label: "随身球 / 浮窗", statusText: "待命", online: true },
  { key: "sidebar", label: "右栏「她」Tab", statusText: "已连接", online: true },
  { key: "desktop-pet", label: "外部桌宠桥", statusText: "未开启", online: false },
];

export class OneSelfError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "OneSelfError";
    this.code = code;
    this.status = status;
  }
}

export interface OneSelfServiceOptions {
  readonly db: SqlDatabase;
  readonly now?: () => string;
}

function asRecord(value: unknown): Record<string, unknown> { return value as Record<string, unknown>; }

function toCount(value: unknown): number { return Number(value ?? 0); }

export class OneSelfService {
  private readonly db: SqlDatabase;
  private readonly clock: () => string;

  constructor(options: OneSelfServiceOptions) {
    this.db = options.db;
    this.clock = options.now ?? (() => new Date().toISOString());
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
      onlineLabel: ONE_SELF_ONLINE_LABEL,
      capabilitySummary: { mounted: 13, needConfirm: 2 },
      bodies: HOME_BODIES,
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
    const feedbackText = allowed ? "已允许，她正在继续" : "已拒绝，她不会再提这件事";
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
  private cardFromRow(row: Record<string, unknown>): InlineGrantCardView {
    const status = String(row.status);
    const statusLabel = status === "allowed_executed"
      ? "已允许 · 已执行"
      : status === "denied"
        ? "已拒绝"
        : status === "allowed_session"
          ? "本会话内同类都允许 · 已执行"
          : "待你确认";
    return {
      cardId: String(row.card_id),
      turnId: String(row.turn_id),
      status,
      statusLabel,
      title: String(row.title),
      actionHumanText: String(row.action_human_text),
      reasonText: String(row.reason_text),
      impactText: String(row.impact_text),
      targetName: String(row.target_name),
      targetDesc: String(row.target_desc),
      options: JSON.parse(String(row.options_json)) as InboxGrantDetail["options"],
      createdAt: String(row.created_at),
      decidedAt: row.decided_at === null || row.decided_at === undefined ? null : String(row.decided_at),
    };
  }

  getInlineCard(cardId: string): InlineGrantCardView | null {
    const row = this.db.prepare("SELECT * FROM sf_os_inline_cards WHERE card_id = ?").get(cardId);
    return row ? this.cardFromRow(row) : null;
  }

  private messageFromRow(row: Record<string, unknown>, cards: Map<string, InlineGrantCardView>): ChatMessageView {
    const cardId = row.card_id === null || row.card_id === undefined ? null : String(row.card_id);
    const card = cardId ? cards.get(cardId) : undefined;
    return {
      messageId: String(row.message_id),
      turnId: row.turn_id === null || row.turn_id === undefined ? null : String(row.turn_id),
      role: String(row.role),
      text: String(row.text),
      kind: String(row.kind),
      createdAt: String(row.created_at),
      ...(card ? { inlineGrantCard: card } : {}),
    };
  }

  getChat(turnId?: string | null): HomeChatView {
    const cardRows = this.db.prepare("SELECT * FROM sf_os_inline_cards").all();
    const cards = new Map<string, InlineGrantCardView>();
    for (const row of cardRows) cards.set(String(row.card_id), this.cardFromRow(row));
    const messageRows = this.db.prepare("SELECT * FROM sf_os_main_messages ORDER BY seq ASC").all();
    const messages = messageRows.map((row) => this.messageFromRow(row, cards));
    const turnRows = this.db.prepare("SELECT * FROM sf_os_chat_turns ORDER BY created_at ASC, turn_id ASC").all();
    const turns: ChatTurnView[] = turnRows.map((row) => ({
      turnId: String(row.turn_id),
      userText: String(row.user_text),
      createdAt: String(row.created_at),
      cardId: row.card_id === null || row.card_id === undefined ? null : String(row.card_id),
      proposalId: row.proposal_id === null || row.proposal_id === undefined ? null : String(row.proposal_id),
      demoModeLabel: String(row.demo_mode_label),
    }));
    if (turnId !== undefined && turnId !== null && turnId !== "") {
      const turn = turns.find((t) => t.turnId === turnId);
      if (!turn) throw new OneSelfError("CHAT_TURN_NOT_FOUND", "这轮对话不存在。", 404);
      const card = turn.cardId ? cards.get(turn.cardId) : undefined;
      return { turnId, messages, turns, ...(card ? { inlineGrantCard: card } : {}), demoModeLabel: ONE_SELF_DEMO_MODE_LABEL, ...(turn.proposalId ? { proposalId: turn.proposalId } : {}) };
    }
    return { turnId: null, messages, turns, demoModeLabel: ONE_SELF_DEMO_MODE_LABEL };
  }

  private makeInlineCard(turnId: string): InlineGrantCardView {
    const cardId = `card_${randomUUID()}`;
    const ts = this.now();
    this.db.prepare(
      "INSERT INTO sf_os_inline_cards (card_id, turn_id, status, title, action_human_text, reason_text, impact_text, target_name, target_desc, options_json, created_at, decided_at) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
    ).run(
      cardId,
      turnId,
      "授权请求：新建 海报文案.md",
      "她想在项目『言纹』目录里新建文件 海报文案.md，大小约 2KB",
      "给第 3 集写宣传文案",
      "只新建这一个文件，不会改动其他内容",
      "海报文案.md",
      "言纹 · 第 3 集 / 剧本与台词",
      JSON.stringify(GRANT_OPTIONS),
      ts,
    );
    return this.getInlineCard(cardId)!;
  }

  private isGrantIntent(text: string): boolean {
    return /新建文件|写宣传文案|新建.{0,4}文件|生成.{0,4}海报/u.test(text);
  }

  private localReply(text: string): string {
    if (/海报/.test(text) && /(谁|谁在做|在做)/u.test(text)) {
      return "第 3 集那张海报由海报设计师阿蓝在做，她在「宣传海报」工作线负责。";
    }
    if (/成果|验收/u.test(text)) return "今天最值得看的是《言纹》第 3 集 V3 初剪，等你验收。";
    if (/你好|在吗/u.test(text)) return "我在。今天想先看成果，还是跟我聊聊？";
    return "我在。这是样板本地演示流里按已有项目事实整理的回答。";
  }

  postChat(input: { message: string; attachments?: unknown; simulateToolGrant?: boolean }): HomeChatView {
    const message = typeof input.message === "string" ? input.message.trim() : "";
    if (message.length === 0) throw new OneSelfError("CHAT_MESSAGE_EMPTY", "消息不能为空。");
    const turnId = `turn_${randomUUID()}`;
    const ts = this.now();
    const userMessageId = `msg_${randomUUID()}`;
    this.db.prepare(
      "INSERT INTO sf_os_main_messages (message_id, turn_id, role, text, kind, card_id, created_at, meta_json) VALUES (?, ?, 'user', ?, 'text', NULL, ?, NULL)",
    ).run(userMessageId, turnId, message, ts);

    let proposalId: string | null = null;
    if (message.includes("3 行摘要")) {
      try {
        const proposal = this.createProposal(message, message);
        proposalId = proposal.proposalId;
      } catch (err) {
        if (!(err instanceof OneSelfError)) throw err;
      }
    }

    let card: InlineGrantCardView | undefined;
    if (input.simulateToolGrant === true || this.isGrantIntent(message)) card = this.makeInlineCard(turnId);
    const reply = card
      ? "我可以帮你办这件事。这一步需要你点头，授权卡就在这条对话里。"
      : proposalId
        ? "我看到你在教我做事的方式，已经生成一条等你拍板的习惯提案。"
        : this.localReply(message);
    const assistantMessageId = `msg_${randomUUID()}`;
    this.db.prepare(
      "INSERT INTO sf_os_main_messages (message_id, turn_id, role, text, kind, card_id, created_at, meta_json) VALUES (?, ?, 'assistant', ?, ?, ?, ?, NULL)",
    ).run(assistantMessageId, turnId, reply, card ? "inline_grant" : "text", card ? card.cardId : null, ts);
    this.db.prepare(
      "INSERT INTO sf_os_chat_turns (turn_id, user_text, created_at, card_id, proposal_id, demo_mode_label) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(turnId, message, ts, card ? card.cardId : null, proposalId, ONE_SELF_DEMO_MODE_LABEL);
    const view = this.getChat(turnId);
    return { ...view, ...(proposalId ? { proposalId } : {}) };
  }

  decideInlineCard(cardId: string, action: string, attribution: OwnerAttribution): {
    cardId: string; status: string; statusLabel: string; messages: ChatMessageView[];
  } {
    if (action !== "allow" && action !== "allow_once" && action !== "allow_session" && action !== "deny") {
      throw new OneSelfError("INLINE_CARD_INVALID_ACTION", "内联授权动作无效。");
    }
    const row = this.db.prepare("SELECT * FROM sf_os_inline_cards WHERE card_id = ?").get(cardId);
    if (!row) throw new OneSelfError("INLINE_CARD_NOT_FOUND", "这张授权卡不存在。", 404);
    if (String(row.status) !== "pending") throw new OneSelfError("INLINE_CARD_ALREADY_DECIDED", "这张授权卡已经处理过了。", 409);
    const isDeny = action === "deny";
    const newStatus = isDeny ? "denied" : action === "allow_session" ? "allowed_session" : "allowed_executed";
    const statusLabel = isDeny ? "已拒绝" : action === "allow_session" ? "本会话内同类都允许 · 已执行" : "已允许 · 已执行";
    const ts = this.now();
    const auditId = `osaud_${randomUUID()}`;
    inImmediateTx(this.db, () => {
      this.db.prepare("UPDATE sf_os_inline_cards SET status = ?, decided_at = ? WHERE card_id = ?").run(newStatus, ts, cardId);
      this.db.prepare(
        "INSERT INTO sf_os_main_messages (message_id, turn_id, role, text, kind, card_id, created_at, meta_json) VALUES (?, ?, 'assistant', ?, 'inline_decision', ?, ?, NULL)",
      ).run(`msg_${randomUUID()}`, String(row.turn_id), statusLabel, cardId, ts);
      this.db.prepare(
        "INSERT INTO sf_os_audit_log (audit_id, ts, category, action, target_id, actor, on_behalf_of, recorded_by, delegation_ref, detail_json) VALUES (?, ?, 'home_inline_decide', ?, ?, ?, ?, ?, ?, NULL)",
      ).run(auditId, ts, action, cardId, attribution.actor, attribution.onBehalfOf, attribution.recordedBy, attribution.delegationRef);
    });
    const view = this.getChat(String(row.turn_id));
    return { cardId, status: newStatus, statusLabel, messages: view.messages };
  }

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
    this.db.prepare("UPDATE sf_os_self_settings SET keep_main_chat_clean = ?, record_to_memory = ?, updated_at = ? WHERE id = 1")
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

  private bubbleReply(text: string): { reply: string; sourceLink?: PortableSourceLink } {
    if (/海报/u.test(text) && /(谁|谁在做|在做)/u.test(text)) {
      return {
        reply: "第 3 集那张海报由海报设计师阿蓝在做，她在「宣传海报」工作线负责。",
        sourceLink: { label: "言纹 · 第 3 集 / 宣传海报工作线", jumpUrl: "/superfish/v3/projects/yanwen-ep3?workline=poster" },
      };
    }
    return { reply: "我在。这条回答来自样板本地演示流，没有调用外部模型。" };
  }

  sendCompanionBubble(text: string): {
    reply: string; message: PortableMessageView | null; sourceLink?: PortableSourceLink;
    recorded: boolean; ephemeral: boolean; settings: BubbleSettings; autoMergedToMain: boolean;
  } {
    const cleaned = typeof text === "string" ? text.trim() : "";
    if (cleaned.length === 0) throw new OneSelfError("BUBBLE_TEXT_EMPTY", "消息不能为空。");
    const settings = this.getBubbleSettings();
    const ts = this.now();
    const { reply, sourceLink } = this.bubbleReply(cleaned);
    let message: PortableMessageView | null = null;
    if (settings.recordToMemory) {
      const userMessageId = `pmsg_${randomUUID()}`;
      const assistantMessageId = `pmsg_${randomUUID()}`;
      this.db.prepare("INSERT INTO sf_os_portable_messages (message_id, role, text, created_at, source_json, merged_to_main, merged_at) VALUES (?, 'user', ?, ?, NULL, 0, NULL)")
        .run(userMessageId, cleaned, ts);
      this.db.prepare("INSERT INTO sf_os_portable_messages (message_id, role, text, created_at, source_json, merged_to_main, merged_at) VALUES (?, 'assistant', ?, ?, ?, 0, NULL)")
        .run(assistantMessageId, reply, ts, sourceLink ? JSON.stringify(sourceLink) : null);
      message = { messageId: assistantMessageId, role: "assistant", text: reply, createdAt: ts, mergedToMain: false, ...(sourceLink ? { sourceLink } : {}) };
    }
    let autoMergedToMain = false;
    if (!settings.keepMainChatClean) {
      this.db.prepare("INSERT INTO sf_os_main_messages (message_id, turn_id, role, text, kind, card_id, created_at, meta_json) VALUES (?, NULL, 'assistant', ?, 'portable_auto_merge', NULL, ?, NULL)")
        .run(`msg_${randomUUID()}`, `随身摘要：${cleaned} — ${reply}`, ts);
      autoMergedToMain = true;
    }
    return { reply, message, ...(sourceLink ? { sourceLink } : {}), recorded: settings.recordToMemory, ephemeral: !settings.recordToMemory, settings, autoMergedToMain };
  }

  getPortableHistory(q?: string | null): { items: PortableMessageView[]; total: number } {
    const needle = typeof q === "string" ? q.trim() : "";
    const rows = needle.length > 0
      ? this.db.prepare("SELECT * FROM sf_os_portable_messages WHERE text LIKE ? ESCAPE '\\' ORDER BY seq ASC").all(`%${needle.replace(/%/g, "\\%").replace(/_/g, "\\_")}%`)
      : this.db.prepare("SELECT * FROM sf_os_portable_messages ORDER BY seq ASC").all();
    const items = rows.map((row) => this.portableFromRow(row));
    return { items, total: items.length };
  }

  mergePortableToMain(input?: { messageIds?: string[] }): { merged: true; mainMessageId: string; summary: string; mergedCount: number } {
    const ids = Array.isArray(input?.messageIds) ? input!.messageIds!.filter((id): id is string => typeof id === "string") : null;
    let rows = this.db.prepare("SELECT * FROM sf_os_portable_messages WHERE merged_to_main = 0 ORDER BY seq ASC").all();
    if (ids && ids.length > 0) rows = rows.filter((row) => ids.includes(String(row.message_id)));
    if (rows.length === 0) throw new OneSelfError("PORTABLE_MERGE_EMPTY", "没有可并入主页的随身记录。");
    const pieces = rows.map((row) => `${String(row.role) === "user" ? "你" : "她"}：${String(row.text)}`);
    const summary = `随身摘要：${pieces.join("；")}`.slice(0, 1000);
    const mainMessageId = `msg_merge_${randomUUID()}`;
    const ts = this.now();
    inImmediateTx(this.db, () => {
      this.db.prepare("INSERT INTO sf_os_main_messages (message_id, turn_id, role, text, kind, card_id, created_at, meta_json) VALUES (?, NULL, 'assistant', ?, 'portable_summary', NULL, ?, ?)")
        .run(mainMessageId, summary, ts, JSON.stringify({ source: "portable", messageIds: rows.map((r) => String(r.message_id)) }));
      for (const row of rows) {
        this.db.prepare("UPDATE sf_os_portable_messages SET merged_to_main = 1, merged_at = ? WHERE message_id = ?").run(ts, String(row.message_id));
      }
      this.db.prepare("INSERT INTO sf_os_portable_merge_log (merge_id, summary, message_ids_json, main_message_id, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(`pmerge_${randomUUID()}`, summary, JSON.stringify(rows.map((r) => String(r.message_id))), mainMessageId, ts);
    });
    return { merged: true, mainMessageId, summary, mergedCount: rows.length };
  }

  // ── Producers: proposed, never auto-adopted ──────────────────────────────
  private proposalFromRow(row: Record<string, unknown>): ProposalView {
    return {
      proposalId: String(row.proposal_id),
      kind: String(row.kind),
      habitText: String(row.habit_text),
      evidenceQuote: String(row.evidence_quote),
      status: String(row.status),
      createdAt: String(row.created_at),
      decidedAt: row.decided_at === null || row.decided_at === undefined ? null : String(row.decided_at),
      editedText: row.edited_text === null || row.edited_text === undefined ? null : String(row.edited_text),
    };
  }

  private createProposal(quote: string, messageText: string, habitText = "派活前先给 3 行摘要"): ProposalView {
    if (typeof quote !== "string" || quote.trim().length === 0) {
      throw new OneSelfError("EVIDENCE_QUOTE_EMPTY", "请给出你原话里的引用。");
    }
    if (!messageText.includes(quote)) {
      throw new OneSelfError("EVIDENCE_QUOTE_MISMATCH", "引用的原话不在用户输入里，未生成提案。");
    }
    const proposalId = `prop_${randomUUID()}`;
    const ts = this.now();
    this.db.prepare("INSERT INTO sf_os_proposals (proposal_id, kind, habit_text, evidence_quote, status, created_at, decided_at, edited_text, decision_action) VALUES (?, 'proposed', ?, ?, 'proposed', ?, NULL, NULL, NULL)")
      .run(proposalId, habitText, quote, ts);
    return this.getProposal(proposalId)!;
  }

  getProposal(proposalId: string): ProposalView | null {
    const row = this.db.prepare("SELECT * FROM sf_os_proposals WHERE proposal_id = ?").get(proposalId);
    return row ? this.proposalFromRow(row) : null;
  }

  listProposals(): { items: ProposalView[] } {
    return { items: this.db.prepare("SELECT * FROM sf_os_proposals ORDER BY created_at ASC, proposal_id ASC").all().map((row) => this.proposalFromRow(row)) };
  }

  reflect(input: { quote?: unknown; message?: unknown }): ProposalView {
    const quote = typeof input.quote === "string" ? input.quote : "";
    let messageText = typeof input.message === "string" ? input.message : "";
    if (messageText.length === 0) {
      const last = this.db.prepare("SELECT text FROM sf_os_main_messages WHERE role = 'user' ORDER BY seq DESC LIMIT 1").get();
      messageText = last ? String(last.text) : "";
    }
    if (typeof input.quote !== "string" || input.quote.trim().length === 0) {
      throw new OneSelfError("EVIDENCE_QUOTE_EMPTY", "请给出你原话里的引用。");
    }
    return this.createProposal(quote, messageText);
  }

  decideProposal(proposalId: string, action: string, editedText?: unknown, attribution?: OwnerAttribution): ProposalView {
    if (action !== "adopt" && action !== "edit_adopt" && action !== "reject") {
      throw new OneSelfError("PROPOSAL_INVALID_ACTION", "提案决定动作无效。");
    }
    const row = this.db.prepare("SELECT * FROM sf_os_proposals WHERE proposal_id = ?").get(proposalId);
    if (!row) throw new OneSelfError("PROPOSAL_NOT_FOUND", "这条提案不存在。", 404);
    if (String(row.status) !== "proposed") throw new OneSelfError("PROPOSAL_ALREADY_DECIDED", "这条提案已经拍过板了。", 409);
    const ts = this.now();
    const newStatus = action === "reject" ? "rejected" : "adopted";
    const text = typeof editedText === "string" && editedText.trim().length > 0 ? editedText.trim() : null;
    inImmediateTx(this.db, () => {
      this.db.prepare("UPDATE sf_os_proposals SET status = ?, decided_at = ?, edited_text = ?, decision_action = ?, habit_text = COALESCE(?, habit_text) WHERE proposal_id = ?")
        .run(newStatus, ts, text, action, action === "edit_adopt" && text ? text : null, proposalId);
      if (attribution) {
        this.db.prepare("INSERT INTO sf_os_audit_log (audit_id, ts, category, action, target_id, actor, on_behalf_of, recorded_by, delegation_ref, detail_json) VALUES (?, ?, 'home_producer_decide', ?, ?, ?, ?, ?, ?, NULL)")
          .run(`osaud_${randomUUID()}`, ts, action, proposalId, attribution.actor, attribution.onBehalfOf, attribution.recordedBy, attribution.delegationRef);
      }
    });
    return this.getProposal(proposalId)!;
  }

  // ── Portrait manifest (owner-created art is optional; placeholder otherwise) ──
  getPortraitManifest(): { assets: Array<{ key: string; url: string; sourceType: string; alt: string }> } {
    return { assets: [] };
  }
}

export function createOneSelfService(options: OneSelfServiceOptions): OneSelfService {
  return new OneSelfService(options);
}
