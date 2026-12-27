import { randomUUID } from "node:crypto";
import { redactCorpusText } from "../../domain/redact.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import { OneSelfError } from "./errors.ts";
import { HomeGrowth, isPreferenceMessage, type EvolutionPort, type GrowthSourcePorts } from "./growth.ts";
import { InlineTools, type ToolExecutePort, type ToolRequest } from "./inline-tools.ts";
import type { HomeChatView, HomeOwnerGuard, OwnerAttribution } from "./types.ts";

export type ModelChunk = string | { type: "text"; text: string } | { type: "tool"; request: ToolRequest };
export interface ModelInput {
  turnId: string; message: string; preferences: string[]; signal: AbortSignal;
  surface: "main" | "bubble";
  history: { role: "user" | "assistant"; text: string }[];
}
/** A direct stream, not a session/agent factory. The provider maps its own events to these two output kinds. */
export type ModelPort = (input: ModelInput) => AsyncIterable<ModelChunk> | Promise<AsyncIterable<ModelChunk>>;
export interface HomePorts {
  modelPort?: ModelPort; toolExecutePort?: ToolExecutePort; evolutionPort?: EvolutionPort;
  growthSources?: GrowthSourcePorts; verifyOwner?: HomeOwnerGuard;
}
const live = new Set<string>();
const stateOf = (kind: string) => ["streaming", "interrupted", "failed"].includes(kind) ? kind : "completed";
export const ONE_SELF_DEMO_MODE_LABEL = "样板本地演示流（非外部模型调用）";
/** Keep a possible credential tail private until the next chunk proves it cannot grow a match. */
const TOKEN_TAIL = /[A-Za-z0-9_\-+/=.@:~]+$/;
function stableStreamCut(text: string): number {
  const privateKey = text.lastIndexOf("-----BEGIN");
  if (privateKey >= 0 && text.indexOf("-----END", privateKey) < 0) {
    const tokenStart = TOKEN_TAIL.exec(text)?.index ?? text.length;
    return Math.min(privateKey, tokenStart);
  }
  const token = TOKEN_TAIL.exec(text);
  if (token) return token.index;
  const label = /[A-Za-z][A-Za-z0-9_-]*(?:[ \t]*[:=：][ \t]*|[ \t]+)$/.exec(text);
  if (label) return label.index;
  return text.length;
}
export class HomeTurns {
  private readonly controllers = new Map<string, AbortController>();
  readonly tools: InlineTools;
  readonly growth: HomeGrowth;
  private disposed = false;
  constructor(private readonly db: SqlDatabase, private readonly now: () => string, private readonly ports: HomePorts,
    private readonly preview = false) {
    this.tools = new InlineTools(db, now, ports.toolExecutePort, preview, ports.verifyOwner);
    this.growth = new HomeGrowth(db, now, ports.evolutionPort, ports.growthSources, ports.verifyOwner);
    // The same process may mount another view while a turn is streaming. Only orphaned rows are interrupted.
    for (const row of db.prepare("SELECT turn_id FROM sf_os_main_messages WHERE kind='streaming'").all()) {
      if (!live.has(String(row.turn_id))) this.interrupt(String(row.turn_id));
    }
  }
  private get label() { return this.preview ? ONE_SELF_DEMO_MODE_LABEL : "主页对话"; }
  get connected() { return !!this.ports.modelPort && !this.disposed; }
  private interrupt(id: string) {
    this.db.prepare("UPDATE sf_os_main_messages SET kind='interrupted' WHERE turn_id=? AND kind='streaming'").run(id);
  }
  dispose() {
    this.disposed = true;
    for (const [id, controller] of this.controllers) {
      this.interrupt(id);
      controller.abort();
      live.delete(id);
    }
    this.controllers.clear();
  }
  get(turnId?: string | null): HomeChatView {
    const key = turnId || null;
    const rows = this.db.prepare("SELECT * FROM sf_os_chat_turns WHERE (? IS NULL OR turn_id=?) ORDER BY rowid").all(key, key);
    if (key && !rows.length) throw new OneSelfError("CHAT_TURN_NOT_FOUND", "这轮对话不存在。", 404);
    const messages = this.db.prepare("SELECT * FROM sf_os_main_messages WHERE (? IS NULL OR turn_id=?) ORDER BY seq").all(key, key).map(r => {
      const card = r.card_id ? this.tools.card(String(r.card_id)) : null;
      return { messageId: String(r.message_id), turnId: r.turn_id ? String(r.turn_id) : null, role: String(r.role),
        text: String(r.text), kind: String(r.kind), createdAt: String(r.created_at), ...(card ? { inlineGrantCard: card } : {}) };
    });
    const states = new Map(messages.filter(m => m.role === "assistant" && m.kind !== "inline_decision").map(m => [m.turnId, stateOf(m.kind)]));
    const turns = rows.map(r => ({ turnId: String(r.turn_id), userText: String(r.user_text), createdAt: String(r.created_at),
      cardId: r.card_id ? String(r.card_id) : null, proposalId: r.proposal_id ? String(r.proposal_id) : null,
      demoModeLabel: String(r.demo_mode_label), state: states.get(String(r.turn_id)) ?? "interrupted" }));
    const turn = key ? turns[0] : null;
    const card = turn?.cardId ? this.tools.card(turn.cardId) : null;
    const proposal = turn?.proposalId ? this.growth.get(turn.proposalId) : null;
    const note = key ? this.db.prepare("SELECT json_extract(meta_json,'$.growthError') error FROM sf_os_main_messages WHERE turn_id=? AND role='user'").get(key) : null;
    return { turnId: key, messages, turns, demoModeLabel: this.label, state: turn?.state, ...(card ? { inlineGrantCard: card } : {}),
      ...(proposal ? { proposal, proposalId: proposal.proposalId } : {}), ...(note?.error ? { growthError: String(note.error) } : {}) };
  }
  /** Cursor is the count of already received UTF-16 units for this turn, independent of HTTP connection lifetime. */
  delta(turnId: string, after = 0) {
    const row = this.db.prepare(`SELECT message_id,text,kind,card_id,meta_json FROM sf_os_main_messages
      WHERE turn_id=? AND role='assistant' AND kind<>'inline_decision' ORDER BY seq LIMIT 1`).get(turnId);
    if (!row) throw new OneSelfError("CHAT_TURN_NOT_FOUND", "这轮对话不存在。", 404);
    const text = String(row.text);
    let meta: Record<string, unknown> = {};
    try { meta = JSON.parse(String(row.meta_json ?? "{}")) as Record<string, unknown>; } catch { /* no revision */ }
    const revision = Number.isSafeInteger(meta.streamRevision) ? Number(meta.streamRevision) : 1;
    if (!Number.isSafeInteger(after) || after < 0) throw new OneSelfError("BAD_CURSOR", "对话位置不正确。");
    if (after > text.length) {
      // A shrinking text (stream redaction, defensive) must never strand the client: return the
      // latest safe full text with an explicit reset flag instead of a 400 cursor error.
      return { turnId, messageId: String(row.message_id), after: 0, cursor: text.length,
        delta: text, state: stateOf(String(row.kind)), cardId: row.card_id ?? null, reset: true, revision, textLength: text.length };
    }
    return { turnId, messageId: String(row.message_id), after, cursor: text.length, delta: text.slice(after),
      state: stateOf(String(row.kind)), cardId: row.card_id ?? null, revision, textLength: text.length };
  }
  private history(): ModelInput["history"] {
    const rows = this.db.prepare(`SELECT u.text question,a.text response FROM sf_os_main_messages u
      JOIN sf_os_main_messages a ON a.turn_id=u.turn_id AND a.role='assistant' AND a.kind IN ('text','inline_grant')
      JOIN sf_os_chat_turns t ON t.turn_id=u.turn_id AND t.demo_mode_label=?
      WHERE u.role='user' AND u.meta_json IS NULL ORDER BY u.seq DESC LIMIT 12`).all(this.label);
    const items: ModelInput["history"] = [];
    for (const r of rows.reverse()) {
      if (!isPreferenceMessage(String(r.question))) items.push({ role: "user", text: String(r.question).slice(0, 4000) },
        { role: "assistant", text: String(r.response).slice(0, 4000) });
    }
    return items;
  }
  async post(input: { message: string; stream?: boolean; attachments?: unknown }) {
    const message = typeof input.message === "string" ? input.message.trim() : "";
    if (!message) throw new OneSelfError("CHAT_MESSAGE_EMPTY", "消息不能为空。");
    if (message.length > 32000) throw new OneSelfError("CHAT_MESSAGE_TOO_LONG", "请缩短消息再发送。");
    if (!this.ports.modelPort || this.disposed) throw new OneSelfError("MODEL_NOT_CONFIGURED", "主页模型未连接，未发送这条消息。", 503);
    if (input.attachments != null && (!Array.isArray(input.attachments) || input.attachments.length)) {
      throw new OneSelfError("ATTACHMENTS_UNAVAILABLE", "目前仅接收文字，附件未发送。");
    }
    const turnId = `turn_${randomUUID()}`, userId = `msg_${randomUUID()}`, replyId = `msg_${randomUUID()}`;
    const controller = new AbortController();
    const request: ModelInput = { turnId, surface: "main", message: redactCorpusText(message, 0).storedText, preferences: this.growth.effective(),
      signal: controller.signal, history: this.history() };
    const ts = this.now();
    inImmediateTx(this.db, () => {
      const insert = this.db.prepare("INSERT INTO sf_os_main_messages(message_id,turn_id,role,text,kind,created_at) VALUES(?,?,?,?,?,?)");
      insert.run(userId, turnId, "user", request.message, "text", ts);
      insert.run(replyId, turnId, "assistant", "", "streaming", ts);
      this.db.prepare("INSERT INTO sf_os_chat_turns(turn_id,user_text,created_at,demo_mode_label) VALUES(?,?,?,?)").run(turnId, request.message, ts, this.label);
    });
    live.add(turnId);
    this.controllers.set(turnId, controller);
    const task = this.consume(this.ports.modelPort, request, replyId, userId);
    if (!input.stream) await task;
    else void task.catch(() => { /* disposal may close the DB after marking the turn interrupted */ });
    const result = this.get(turnId);
    const { messages, turns } = this.get();
    return { ...result, messages, turns };
  }
  async bubble(message: string) {
    if (!this.ports.modelPort || this.disposed) throw new OneSelfError("MODEL_NOT_CONFIGURED", "主页模型未连接，未发送这条消息。", 503);
    const id = `bubble_${randomUUID()}`;
    const controller = new AbortController();
    this.controllers.set(id, controller);
    try {
      const stream = await this.ports.modelPort({ turnId: id, surface: "bubble", signal: controller.signal,
        preferences: this.growth.effective(), history: [], message });
      if (!stream || typeof stream[Symbol.asyncIterator] !== "function") throw new Error("NO_MODEL_STREAM");
      let text = "";
      for await (const chunk of stream) {
        const part = typeof chunk === "string" ? chunk : chunk.type === "text" ? chunk.text : undefined;
        if (typeof part !== "string" || controller.signal.aborted || text.length + part.length > 200000) throw new Error("INVALID_OUTPUT");
        text += part;
      }
      if (!text.trim() || controller.signal.aborted) throw new Error("EMPTY_MODEL_OUTPUT");
      return redactCorpusText(text, 0).storedText;
    } catch {
      throw new OneSelfError("MODEL_TURN_INCOMPLETE", "随身对话未完成，请重试。", 502);
    } finally { this.controllers.delete(id); }
  }
  private async consume(model: ModelPort, request: ModelInput, reply: string, user: string) {
    const { turnId, signal } = request;
    let text = "", tool: ToolRequest | undefined;
    let published = "", revision = 1;
    try {
      const stream = await model(request);
      if (signal.aborted) return;
      if (!stream || typeof stream[Symbol.asyncIterator] !== "function") throw new Error("NO_MODEL_STREAM");
      for await (const chunk of stream) {
        if (signal.aborted) return;
        if (typeof chunk !== "string" && chunk.type === "tool") {
          if (tool || !chunk.request) throw new Error("INVALID_TOOL_REQUEST");
          tool = structuredClone(chunk.request);
          continue;
        }
        const part = typeof chunk === "string" ? chunk : chunk.type === "text" ? chunk.text : undefined;
        if (typeof part !== "string" || text.length + part.length > 200000) throw new Error("INVALID_OUTPUT");
        text += part;
        // Publish only a prefix that cannot become part of a credential with a later chunk.
        const safe = redactCorpusText(text.slice(0, stableStreamCut(text)), 0).storedText;
        if (safe.startsWith(published)) {
          if (safe !== published) {
            published = safe;
            this.db.prepare("UPDATE sf_os_main_messages SET text=? WHERE message_id=? AND kind='streaming'").run(safe, reply);
          }
        } else {
          // Explicit revision + reset: the client sees the final state instead of a stale cursor error.
          revision += 1;
          published = redactCorpusText(text, 0).storedText;
          this.db.prepare("UPDATE sf_os_main_messages SET text=?, meta_json=? WHERE message_id=? AND kind='streaming'")
            .run(published, JSON.stringify({ streamRevision: revision, streamReset: true }), reply);
        }
      }
      if (signal.aborted) return;
      if (!text.trim() && !tool) throw new Error("EMPTY_MODEL_OUTPUT");
      const finalSafe = redactCorpusText(text, 0).storedText;
      if (finalSafe !== published) {
        if (!finalSafe.startsWith(published)) {
          revision += 1;
          this.db.prepare("UPDATE sf_os_main_messages SET meta_json=? WHERE message_id=? AND kind='streaming'")
            .run(JSON.stringify({ streamRevision: revision, streamReset: true }), reply);
        }
        this.db.prepare("UPDATE sf_os_main_messages SET text=? WHERE message_id=? AND kind='streaming'").run(finalSafe, reply);
      }
      inImmediateTx(this.db, () => {
        if (tool) this.tools.create(turnId, tool);
        this.db.prepare("UPDATE sf_os_main_messages SET kind=? WHERE message_id=? AND kind='streaming'").run(tool ? "inline_grant" : "text", reply);
      });
      // 明确教导句式走显式教导钩子；其余回合交给 turn 分支（不按聊天关键词自动落提案）。
      try { this.growth.fromMessage(user, isPreferenceMessage(request.message) ? "explicit" : "turn"); }
      catch (error) {
        const growthError = error instanceof OneSelfError ? error.code : "PROPOSAL_FAILED";
        this.db.prepare("UPDATE sf_os_main_messages SET meta_json=? WHERE message_id=?").run(JSON.stringify({ growthError }), user);
      }
    } catch {
      if (!signal.aborted) this.db.prepare("UPDATE sf_os_main_messages SET kind='failed' WHERE message_id=? AND kind='streaming'").run(reply);
    } finally {
      live.delete(turnId);
      this.controllers.delete(turnId);
    }
  }
  async decide(cardId: string, action: string, actor: OwnerAttribution) {
    const result = await this.tools.decide(cardId, action, actor);
    return { ...result, messages: this.get(result.turnId).messages };
  }
}
