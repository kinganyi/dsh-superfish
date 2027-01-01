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
  /** Defaults to true on the main surface; false disables new tool declarations for this call. */
  allowTools?: boolean;
  /** Extra system instruction for tool-outcome summarization turns. */
  systemNote?: string;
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
  private readonly followUpTurns = new Set<string>();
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
    const rows = this.db.prepare(`SELECT u.turn_id turnId,u.text question FROM sf_os_main_messages u
      JOIN sf_os_chat_turns t ON t.turn_id=u.turn_id AND t.demo_mode_label=?
      WHERE u.role='user' AND u.meta_json IS NULL ORDER BY u.seq DESC LIMIT 12`).all(this.label);
    const stmt = this.db.prepare(`SELECT text,kind,meta_json FROM sf_os_main_messages
      WHERE turn_id=? AND role='assistant' AND kind IN ('text','inline_grant') ORDER BY seq ASC`);
    const items: ModelInput["history"] = [];
    for (const r of rows.reverse()) {
      const question = String(r.question);
      if (isPreferenceMessage(question)) continue;
      const parts: string[] = [];
      let hasGrant = false;
      for (const a of stmt.all(r.turnId)) {
        const t = String(a.text ?? "").trim();
        if (t) parts.push(t.slice(0, 3000));
        if (String(a.kind) === "inline_grant") hasGrant = true;
        try {
          const meta = a.meta_json ? JSON.parse(String(a.meta_json)) as Record<string, unknown> : null;
          if (meta && typeof meta.toolOutcome === "string" && meta.toolOutcome.trim()) {
            parts.push(`[工具执行记录] ${meta.toolOutcome.slice(0, 2000)}`);
          }
        } catch { /* ignore unreadable meta */ }
      }
      let response = parts.join("\n\n").slice(0, 8000);
      if (!response && hasGrant) response = "[已提交工具授权请求]";
      if (!response) continue;
      items.push({ role: "user", text: question.slice(0, 4000) }, { role: "assistant", text: response });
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
      if (tool) {
        const toolToCreate: ToolRequest = tool;
        try {
          inImmediateTx(this.db, () => {
            this.tools.create(turnId, toolToCreate);
            this.db.prepare("UPDATE sf_os_main_messages SET kind='inline_grant' WHERE message_id=? AND kind='streaming'").run(reply);
          });
        } catch (error) {
          const code = error instanceof OneSelfError ? error.code : "INVALID_TOOL_REQUEST";
          const note = code === "PAYLOAD_TOO_LARGE"
            ? "这次工具参数过长，无法发起授权。请让她换更小粒度或手动处理。"
            : code === "INVALID_TOOL_REQUEST"
              ? "这次工具参数格式不符或含敏感凭据，无法发起授权。请让她调整后再试。"
              : "这次工具授权卡未能创建，未执行任何工具。";
          const fallbackText = redactCorpusText(`${finalSafe.trim() ? `${finalSafe}\n\n` : ""}${note}`, 0).storedText;
          this.db.prepare("UPDATE sf_os_main_messages SET text=?, kind='text' WHERE message_id=? AND kind='streaming'").run(fallbackText, reply);
        }
      } else {
        this.db.prepare("UPDATE sf_os_main_messages SET kind='text' WHERE message_id=? AND kind='streaming'").run(reply);
      }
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
  /**
   * After inline-execute settles (success, failure, or unconfirmed timeout), ask the model
   * once without tools to summarize the real outcome for the owner, and persist it as a
   * `kind='text'` assistant message on the same turn. Falls back to a truthful status line
   * when the model is unavailable or returns nothing; never invents tool output.
   * Budget: default tool hard ceiling is 135s; summary drain is capped at 50s hard, keeping
   * server-side execute+summary worst case <= 185s (well below the 240s client execute timeout).
   */
  async appendToolOutcomeReply(
    turnId: string,
    outcome: { ok: boolean; outputText?: string; statusLabel?: string; unconfirmed?: boolean },
  ): Promise<{ replyText: string }> {
    if (this.disposed || this.followUpTurns.has(turnId)) return { replyText: "" };
    const turnRow = this.db.prepare("SELECT user_text FROM sf_os_chat_turns WHERE turn_id=?").get(turnId);
    if (!turnRow) return { replyText: "" };
    this.followUpTurns.add(turnId);
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, 45_000);
    (timer as { unref?: () => void }).unref?.();
    try {
      const grantRow = this.db.prepare(`SELECT meta_json FROM sf_os_main_messages
        WHERE turn_id=? AND role='assistant' AND kind='inline_grant' ORDER BY seq ASC LIMIT 1`).get(turnId);
      let toolName = "工具";
      let target = "";
      try {
        const meta = grantRow?.meta_json ? JSON.parse(String(grantRow.meta_json)) as Record<string, unknown> : null;
        if (meta && typeof meta.tool === "string" && meta.tool.trim()) toolName = meta.tool;
        if (meta && typeof meta.target === "string") target = meta.target.slice(0, 200);
      } catch { /* keep fallback labels */ }
      const statusLabel = typeof outcome.statusLabel === "string" && outcome.statusLabel.trim()
        ? outcome.statusLabel.trim()
        : outcome.ok ? "已执行" : "未成功";
      const rawOut = typeof outcome.outputText === "string" ? outcome.outputText.trim() : "";
      const safeOut = rawOut ? redactCorpusText(rawOut, 6000).storedText : "";
      const historyNote = `${toolName}${target ? ` → ${target}` : ""}：${statusLabel}${safeOut ? `；结果：${safeOut.slice(0, 1500)}` : ""}`;

      let replyText = "";
      if (this.ports.modelPort && !this.disposed) {
        const promptMessage = [
          "【工具执行回执】请用简洁自然的中文汇报结果。",
          "只能依据下面的真实输出说明，不要编造未出现的细节。",
          `主人的原话：${String(turnRow.user_text).slice(0, 800)}`,
          `本次工具：${toolName}${target ? `，目标：${target}` : ""}`,
          `执行状态：${outcome.unconfirmed ? "结果未确认或超时中断，不能断言已完成" : outcome.ok ? "成功" : "未成功"}，${statusLabel}`,
          ...(outcome.unconfirmed ? ["结果未确认，请提醒主人先核实实际状态，不要盲目重试。"] : []),
          safeOut ? `工具输出：\n${safeOut}` : "工具没有返回文字输出。",
        ].join("\n");
        try {
          const stream = await this.ports.modelPort({
            turnId,
            surface: "main",
            allowTools: false,
            systemNote: outcome.unconfirmed
              ? "工具结果未确认，请如实提醒核实，不要编造已完成。"
              : "工具已执行，请依据真实结果用简洁自然的中文汇报。",
            message: promptMessage,
            preferences: this.growth.effective(),
            signal: controller.signal,
            history: this.history(),
          });
          if (stream && typeof stream[Symbol.asyncIterator] === "function") {
            const text = await consumeSummaryWithHardCap(stream, controller.signal, 50_000);
            replyText = redactCorpusText(text, 6000).storedText.trim();
          }
        } catch {
          replyText = "";
        }
      }
      if (!replyText) {
        if (outcome.unconfirmed) {
          replyText = `${toolName} 的执行结果未确认，请先核实实际状态，不要盲目重试。${safeOut ? `\n回执说明：${safeOut.slice(0, 1200)}` : `（状态：${statusLabel}）`}`;
        } else if (outcome.ok && safeOut) replyText = `${toolName} 已执行完成。结果摘要：\n${safeOut.slice(0, 2000)}`;
        else if (outcome.ok) replyText = `${toolName} 已执行完成，没有返回文字摘要。`;
        else replyText = `${toolName} 这次未能成功执行。${safeOut ? `\n原因摘要：${safeOut.slice(0, 1200)}` : `，状态：${statusLabel}`}`;
      }
      const cleanReply = replyText.slice(0, 8000);
      this.db.prepare(`INSERT INTO sf_os_main_messages(message_id,turn_id,role,text,kind,card_id,created_at,meta_json)
        VALUES(?,?,'assistant',?,'text',NULL,?,?)`)
        .run(`msg_${randomUUID()}`, turnId, cleanReply, this.now(), JSON.stringify({ toolOutcome: historyNote }));
      return { replyText: cleanReply };
    } finally {
      clearTimeout(timer);
      this.followUpTurns.delete(turnId);
    }
  }
}

/** Drain a model summary stream with a hard wall-clock ceiling even if abort is ignored. */
async function consumeSummaryWithHardCap(
  stream: AsyncIterable<ModelChunk>,
  signal: AbortSignal,
  capMs: number,
): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const drain = (async () => {
    let text = "";
    for await (const chunk of stream) {
      if (signal.aborted) break;
      const part = typeof chunk === "string" ? chunk : chunk.type === "text" ? chunk.text : "";
      if (part && text.length + part.length <= 20000) text += part;
    }
    return text;
  })();
  // Never surface an unhandled rejection if the hard cap wins first.
  const safeDrain = drain.then((value) => value, () => "");
  const timeout = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(""), capMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([safeDrain, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
