/**
 * Sample 2 Backend — three-level forward service (WP8 / SAMPLE-2 API contract).
 *
 * `POST /forward` kind semantics (frozen contract):
 *  - `to_peer`      -> `sent_to_peer` only when the `deliverPeer` port is injected and succeeds
 *                      (one delivery record; requestId is idempotency anchor); without the port it is
 *                      an honest `placed_in_draft` (see Delivery honesty below);
 *  - `to_session`   -> default `placed_in_draft`: format a readable quote block, persist it in
 *                      `sf_forward_drafts` for the target session, and NEVER call `promptSession`;
 *                      only explicit `immediateSend === true` becomes `sent_to_session` (one call),
 *                      and only when the `promptSession` port is injected and succeeds;
 *  - `cross_tool`   -> `copy_card`: clean readable Markdown forwarding card (`copyMarkdown`).
 *
 * Delivery honesty (never fake a sent receipt):
 *  - `sent_to_peer` / `sent_to_session` and `delivery_count = 1` are written ONLY when the injected
 *    port (`deliverPeer` / `promptSession`) exists and returns without throwing.
 *  - No port injected, or the port throws: the record is saved honestly as `placed_in_draft` with
 *    `delivery_count = 0`, the draft text is persisted, and the receipt never says 已发送/已发给
 *    (it says 尚未接入真实会话投递…未发送给伙伴/会话, or 投递未完成，已保留草稿).
 *  - The final mode / draft / receipt / delivery_count are decided BEFORE the single INSERT, so the
 *    stored row is correct on the first write (no post-INSERT success patch-up).
 *
 * Idempotency is enforced by `sf_forward_records.request_id UNIQUE`: the whole check-and-write
 * runs in one synchronous `inImmediateTx` (no await inside), so a repeated requestId returns the
 * first `forwardId` with `deduplicated:true` and never re-writes a record or re-runs delivery.
 */
import { stableSampleKey, SAMPLE2_PROJECT_NAME } from "../domain/bot-provisioning.ts";
import { inImmediateTx, type SqlDatabase } from "../storage/sqlite-engine.ts";

export const FORWARD_KINDS = ["to_peer", "to_session", "cross_tool"] as const;
export type ForwardKind = (typeof FORWARD_KINDS)[number];

export const FORWARD_MODES = ["sent_to_peer", "placed_in_draft", "sent_to_session", "copy_card"] as const;
export type ForwardMode = (typeof FORWARD_MODES)[number];

export interface ForwardRequestInput {
  readonly kind: ForwardKind;
  readonly targetBotId?: string;
  readonly targetSessionUid?: string;
  readonly text: string;
  readonly note?: string;
  readonly sourceLabel: string;
  readonly sourceSessionUid?: string;
  readonly immediateSend?: boolean;
  readonly requestId?: string;
}

export interface ForwardResult {
  readonly forwardId: string;
  readonly requestId: string;
  readonly mode: ForwardMode;
  readonly draftText?: string;
  readonly targetSessionUid?: string;
  readonly openSessionUrl?: string;
  readonly copyMarkdown?: string;
  readonly deduplicated: boolean;
  readonly receiptMessage: string;
}

export interface ForwardRecordItem {
  readonly forwardId: string;
  readonly requestId: string;
  readonly kind: ForwardKind;
  readonly sourceLabel: string;
  readonly sourceSessionUid: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly targetBotId: string | null;
  readonly targetSessionUid: string | null;
  readonly immediateSend: boolean;
  readonly mode: ForwardMode;
  readonly draftText: string | null;
  readonly copyMarkdown: string | null;
  readonly openSessionUrl: string | null;
  readonly deliveryCount: number;
  readonly receiptMessage: string;
  readonly createdAt: string;
}

export type ForwardOutcome =
  | { readonly ok: true; readonly data: ForwardResult }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** W2-B K7 — async real delivery receipt. `queued`/`delivered` are never "read/offered". */
export type ForwardReceiptStatus = "queued" | "delivered" | "failed";

export interface ForwardReceipt {
  readonly status: ForwardReceiptStatus;
  readonly targetSessionUid: string;
  readonly targetBotId?: string;
  readonly requestId: string;
  readonly queuedCount?: number;
  readonly error?: string;
  readonly attemptedAt: string;
  /** True only on a repeat submission that returned the first receipt without re-sending. */
  readonly deduplicated?: boolean;
  /** Safe wording: "已进入投递队列" / "已交由宿主投递" (never a read receipt). */
  readonly message?: string;
}

export interface ForwardDeliveryPortInput {
  readonly kind: "to_peer" | "to_session";
  readonly requestId: string;
  readonly text: string;
  readonly targetBotId?: string;
  readonly targetSessionUid?: string;
}

export type ForwardDeliveryPortResult =
  | void
  | {
    readonly ok?: boolean;
    readonly status?: "queued" | "delivered";
    readonly queuedCount?: number;
    readonly error?: string;
    /** The real session the port actually delivered to (needed for to_peer receipt honesty). */
    readonly targetSessionUid?: string;
  };

/** Injected async delivery port: may return a Promise or a real result. */
export type ForwardDeliveryPort = (
  input: ForwardDeliveryPortInput,
) => ForwardDeliveryPortResult | Promise<ForwardDeliveryPortResult>;

export interface ForwardServiceOptions {
  readonly db: SqlDatabase;
  readonly now?: () => string;
  /** Only ever called for explicit `to_session` + `immediateSend === true` (never for drafts). */
  readonly promptSession?: (input: { readonly sessionUid: string; readonly text: string; readonly requestId: string }) => void;
  /** Sandbox delivery spy for `to_peer` (record-only in the isolated preview environment). */
  readonly deliverPeer?: (input: { readonly botId: string; readonly text: string; readonly requestId: string; readonly forwardId: string }) => void;
  /** W2-B K7: async real delivery port returning a real result/Promise (optional). */
  readonly deliverPort?: ForwardDeliveryPort;
  /** Bounded async-receipt cache: max retained entries (default 1000, oldest evicted first). */
  readonly asyncReceiptMaxEntries?: number;
  /** Bounded async-receipt cache: TTL in ms (default 24h). */
  readonly asyncReceiptTtlMs?: number;
}

function isForwardKind(value: unknown): value is ForwardKind {
  return typeof value === "string" && (FORWARD_KINDS as readonly string[]).includes(value);
}

export function forwardSessionUrl(sessionUid: string): string {
  return `superfish://session/${encodeURIComponent(sessionUid)}`;
}

function displayTime(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}T/.test(iso)) return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
  return iso;
}

function quoteBlock(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

interface SourceFacts {
  readonly projectName: string;
  readonly sessionTitle: string;
  readonly timeText: string;
  readonly sourceUrl: string;
}

function readSourceFacts(db: SqlDatabase, request: ForwardRequestInput, createdAt: string): SourceFacts {
  let projectName: string = SAMPLE2_PROJECT_NAME;
  let sessionTitle = request.sourceLabel.trim();
  if (request.sourceSessionUid) {
    const row = db
      .prepare(`SELECT project_name, session_title FROM sf_s2_session_streams WHERE session_uid = ?`)
      .get(request.sourceSessionUid) as { project_name?: string; session_title?: string } | undefined;
    if (row) {
      if (row.project_name) projectName = String(row.project_name);
      if (row.session_title) sessionTitle = String(row.session_title);
    }
  }
  if (sessionTitle.length === 0) sessionTitle = "当前会话";
  return {
    projectName,
    sessionTitle,
    timeText: displayTime(createdAt),
    sourceUrl: request.sourceSessionUid ? forwardSessionUrl(request.sourceSessionUid) : "superfish://session/current",
  };
}

export function buildForwardDraftText(
  request: ForwardRequestInput,
  facts: SourceFacts,
): string {
  const lines: string[] = [];
  lines.push(`> 转发自「${facts.projectName}」/ 会话「${facts.sessionTitle}」（${facts.timeText}）：`);
  lines.push(quoteBlock(request.text));
  if (typeof request.note === "string" && request.note.trim().length > 0) {
    lines.push(`> 附言：${request.note.trim()}`);
  }
  lines.push(`查看来源：${facts.sourceUrl}`);
  return lines.join("\n");
}

export function buildForwardCopyMarkdown(
  request: ForwardRequestInput,
  facts: SourceFacts,
): string {
  const note = typeof request.note === "string" && request.note.trim().length > 0 ? request.note.trim() : "（无）";
  return [
    "【跨工具转达卡】",
    "",
    `转发来源：项目《${facts.projectName}》 · 会话《${facts.sessionTitle}》 · 时间 ${facts.timeText}`,
    "",
    `转发背景/附言：${note}`,
    "",
    "核心内容：",
    quoteBlock(request.text),
    "",
    `相关上下文/来源跳转：[打开来源会话](${facts.sourceUrl})`,
  ].join("\n");
}

interface ForwardRecordRow extends Record<string, unknown> {
  readonly forward_id: string;
  readonly request_id: string;
  readonly kind: string;
  readonly source_label: string;
  readonly source_session_uid: string | null;
  readonly text: string;
  readonly note: string | null;
  readonly target_bot_id: string | null;
  readonly target_session_uid: string | null;
  readonly immediate_send: number | bigint;
  readonly mode: string;
  readonly draft_text: string | null;
  readonly copy_markdown: string | null;
  readonly open_session_url: string | null;
  readonly delivery_count: number | bigint;
  readonly receipt_message: string;
  readonly created_at: string;
}

function rowToResult(row: ForwardRecordRow, deduplicated: boolean): ForwardResult {
  return {
    forwardId: row.forward_id,
    requestId: row.request_id,
    mode: row.mode as ForwardMode,
    ...(row.draft_text !== null && row.draft_text !== undefined ? { draftText: String(row.draft_text) } : {}),
    ...(row.target_session_uid !== null && row.target_session_uid !== undefined
      ? { targetSessionUid: String(row.target_session_uid) }
      : {}),
    ...(row.open_session_url !== null && row.open_session_url !== undefined
      ? { openSessionUrl: String(row.open_session_url) }
      : {}),
    ...(row.copy_markdown !== null && row.copy_markdown !== undefined ? { copyMarkdown: String(row.copy_markdown) } : {}),
    deduplicated,
    receiptMessage: String(row.receipt_message ?? ""),
  };
}

function rowToRecordItem(row: ForwardRecordRow): ForwardRecordItem {
  return {
    forwardId: row.forward_id,
    requestId: row.request_id,
    kind: row.kind as ForwardKind,
    sourceLabel: row.source_label,
    sourceSessionUid: row.source_session_uid ?? null,
    text: row.text,
    note: row.note ?? null,
    targetBotId: row.target_bot_id ?? null,
    targetSessionUid: row.target_session_uid ?? null,
    immediateSend: Number(row.immediate_send) === 1,
    mode: row.mode as ForwardMode,
    draftText: row.draft_text ?? null,
    copyMarkdown: row.copy_markdown ?? null,
    openSessionUrl: row.open_session_url ?? null,
    deliveryCount: Number(row.delivery_count ?? 0),
    receiptMessage: String(row.receipt_message ?? ""),
    createdAt: row.created_at,
  };
}

export class ForwardService {
  private readonly db: SqlDatabase;
  private readonly now: () => string;
  private readonly promptSession?: ForwardServiceOptions["promptSession"];
  private readonly deliverPeer?: ForwardServiceOptions["deliverPeer"];
  private readonly deliverPort?: ForwardDeliveryPort;
  /** In-process idempotent receipts keyed by requestId (first receipt wins). */
  private readonly asyncReceipts = new Map<string, ForwardReceipt>();
  private readonly asyncReceiptTimes = new Map<string, number>();
  private readonly asyncReceiptMaxEntries: number;
  private readonly asyncReceiptTtlMs: number;
  private readonly inflightDeliveries = new Map<string, Promise<ForwardReceipt>>();

  constructor(options: ForwardServiceOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date().toISOString());
    this.promptSession = options.promptSession;
    this.deliverPeer = options.deliverPeer;
    this.deliverPort = options.deliverPort;
    const maxEntries = Math.floor(Number(options.asyncReceiptMaxEntries ?? 1000));
    this.asyncReceiptMaxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? maxEntries : 1000;
    const ttlMs = Math.floor(Number(options.asyncReceiptTtlMs ?? 24 * 60 * 60 * 1000));
    this.asyncReceiptTtlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 24 * 60 * 60 * 1000;
  }

  private asyncReceiptNowMs(): number {
    const parsed = Date.parse(this.now());
    return Number.isFinite(parsed) ? parsed : Date.now();
  }

  private asyncReceiptStoreKey(requestId: string): string {
    return `w24.forward.receipt.${requestId}`;
  }

  /**
   * Persist the latest receipt beside the in-memory cache when the shared key-value table is
   * available: a fresh ForwardService instance (or a restarted process) can still answer a
   * GET /w24-forward/receipts/:requestId that this instance delivered. Best-effort only —
   * the in-memory cache remains the fast path and the receipt's source of truth for this call.
   */
  private persistAsyncReceipt(receipt: ForwardReceipt): void {
    try {
      this.db.prepare(`INSERT INTO sf_meta (key, value, updated_at) VALUES (?,?,?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(this.asyncReceiptStoreKey(receipt.requestId), JSON.stringify(receipt), this.now());
    } catch { /* optional persistence must never break delivery */ }
  }

  private readPersistedAsyncReceipt(requestId: string): ForwardReceipt | null {
    try {
      const row = this.db.prepare(`SELECT value FROM sf_meta WHERE key = ?`)
        .get(this.asyncReceiptStoreKey(requestId)) as { value?: string } | undefined;
      if (!row?.value) return null;
      const parsed = JSON.parse(String(row.value)) as ForwardReceipt | null;
      if (!parsed || typeof parsed !== "object" || typeof parsed.requestId !== "string") return null;
      const atMs = Date.parse(String(parsed.attemptedAt ?? ""));
      if (Number.isFinite(atMs) && this.asyncReceiptNowMs() - atMs > this.asyncReceiptTtlMs) return null;
      return parsed;
    } catch { return null; }
  }

  /** Bound the receipt cache: evict expired entries then the oldest entries over capacity. */
  private rememberAsyncReceipt(receipt: ForwardReceipt): void {
    const nowMs = this.asyncReceiptNowMs();
    this.asyncReceipts.delete(receipt.requestId);
    this.asyncReceipts.set(receipt.requestId, receipt);
    this.asyncReceiptTimes.set(receipt.requestId, nowMs);
    for (const [key, at] of this.asyncReceiptTimes) {
      if (nowMs - at > this.asyncReceiptTtlMs) {
        this.asyncReceiptTimes.delete(key);
        this.asyncReceipts.delete(key);
      } else break;
    }
    while (this.asyncReceipts.size > this.asyncReceiptMaxEntries) {
      const oldest = this.asyncReceipts.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.asyncReceipts.delete(oldest);
      this.asyncReceiptTimes.delete(oldest);
    }
    this.persistAsyncReceipt(receipt);
  }

  private lookupAsyncReceipt(requestId: string): ForwardReceipt | null {
    const cached = this.asyncReceipts.get(requestId);
    if (cached) {
      const at = this.asyncReceiptTimes.get(requestId) ?? 0;
      if (this.asyncReceiptNowMs() - at <= this.asyncReceiptTtlMs) return cached;
      this.asyncReceipts.delete(requestId);
      this.asyncReceiptTimes.delete(requestId);
    }
    const persisted = this.readPersistedAsyncReceipt(requestId);
    if (persisted) {
      this.asyncReceipts.set(requestId, persisted);
      this.asyncReceiptTimes.set(requestId, this.asyncReceiptNowMs());
      while (this.asyncReceipts.size > this.asyncReceiptMaxEntries) {
        const oldest = this.asyncReceipts.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.asyncReceipts.delete(oldest);
        this.asyncReceiptTimes.delete(oldest);
      }
    }
    return persisted;
  }

  private deriveRequestId(body: Record<string, unknown>): string {
    const fingerprint = JSON.stringify([
      body.kind,
      body.targetBotId ?? "",
      body.targetSessionUid ?? "",
      body.text ?? "",
      body.note ?? "",
      body.sourceLabel ?? "",
      body.sourceSessionUid ?? "",
      ...(body.immediateSend === true ? [true] : []),
    ]);
    return `auto_${stableSampleKey(`forward:${fingerprint}`)}`;
  }

  private validate(raw: unknown): { ok: true; value: ForwardRequestInput & { requestId: string } } | { ok: false; code: string; message: string } {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { ok: false, code: "FORWARD_INVALID_INPUT", message: "请求内容格式不对" };
    }
    const body = raw as Record<string, unknown>;
    if (!isForwardKind(body.kind)) {
      return { ok: false, code: "FORWARD_INVALID_KIND", message: "请选择转发方式" };
    }
    const text = typeof body.text === "string" ? body.text : "";
    if (text.trim().length === 0) {
      return { ok: false, code: "FORWARD_TEXT_REQUIRED", message: "请先选择要转发的内容" };
    }
    const kind = body.kind;
    const targetBotId = typeof body.targetBotId === "string" ? body.targetBotId.trim() : "";
    const targetSessionUid = typeof body.targetSessionUid === "string" ? body.targetSessionUid.trim() : "";
    if (kind === "to_peer" && targetBotId.length === 0) {
      return { ok: false, code: "FORWARD_TARGET_REQUIRED", message: "请选择要发给的伙伴" };
    }
    if (kind === "to_session" && targetSessionUid.length === 0) {
      return { ok: false, code: "FORWARD_TARGET_REQUIRED", message: "请选择目标会话" };
    }
    const requestIdRaw = typeof body.requestId === "string" ? body.requestId.trim() : "";
    const requestId = requestIdRaw.length > 0 ? requestIdRaw : this.deriveRequestId(body);
    if (requestId.length > 200) {
      return { ok: false, code: "FORWARD_INVALID_REQUEST_ID", message: "请求编号过长" };
    }
    const sourceLabel = typeof body.sourceLabel === "string" && body.sourceLabel.trim().length > 0
      ? body.sourceLabel.trim()
      : "来源会话";
    return {
      ok: true,
      value: {
        kind,
        targetBotId: targetBotId || undefined,
        targetSessionUid: targetSessionUid || undefined,
        text,
        note: typeof body.note === "string" && body.note.length > 0 ? body.note : undefined,
        sourceLabel,
        sourceSessionUid: typeof body.sourceSessionUid === "string" && body.sourceSessionUid.trim().length > 0 ? body.sourceSessionUid.trim() : undefined,
        immediateSend: body.immediateSend === true,
        requestId,
      },
    };
  }

  /** POST /forward — validate, dedupe by requestId, write record, run the one allowed delivery. */
  submit(raw: unknown): ForwardOutcome {
    const validated = this.validate(raw);
    if (!validated.ok) return validated;
    const request = validated.value;

    return inImmediateTx(this.db, () => {
      const existing = this.db
        .prepare(`SELECT * FROM sf_forward_records WHERE request_id = ?`)
        .get(request.requestId) as ForwardRecordRow | undefined;
      if (existing) {
        if (existing.kind !== request.kind
          || (Number(existing.immediate_send) === 1) !== (request.immediateSend === true)
          || existing.target_bot_id !== (request.targetBotId ?? null)
          || existing.target_session_uid !== (request.targetSessionUid ?? null)
          || existing.source_label !== (request.sourceLabel ?? null)
          || existing.source_session_uid !== (request.sourceSessionUid ?? null)
          || existing.text.replace(/\r\n?/g, "\n") !== request.text.replace(/\r\n?/g, "\n")
          || (existing.note?.trim() ?? "") !== (request.note?.trim() ?? "")) {
          return { ok: false as const, code: "FORWARD_REQUEST_CONFLICT", message: "转发内容或目标已变化，请重新发起转发" };
        }
        return { ok: true as const, data: rowToResult(existing, true) };
      }

      const createdAt = this.now();
      const facts = readSourceFacts(this.db, request, createdAt);
      const forwardId = `fw_${stableSampleKey(`forward-id:${request.requestId}`)}`;

      let mode: ForwardMode;
      let draftText: string | null = null;
      let copyMarkdown: string | null = null;
      let openSessionUrl: string | null = null;
      let deliveryCount = 0;
      let receiptMessage = "";
      let targetName = "";

      if (request.kind === "to_peer") {
        const botRow = this.db.prepare(`SELECT name FROM sf_s2_bot_runtime WHERE bot_id = ?`).get(request.targetBotId) as { name?: string } | undefined;
        targetName = botRow?.name ? String(botRow.name) : String(request.targetBotId);
        if (!this.deliverPeer) {
          // No peer delivery port injected: never claim sent — keep the content as a draft, count 0.
          mode = "placed_in_draft";
          draftText = buildForwardDraftText(request, facts);
          receiptMessage = `尚未接入真实会话投递，已先保存为草稿，未发送给伙伴「${targetName}」`;
        } else {
          let delivered = false;
          try {
            this.deliverPeer({ botId: request.targetBotId!, text: request.text, requestId: request.requestId, forwardId });
            delivered = true;
          } catch {
            delivered = false;
          }
          if (delivered) {
            mode = "sent_to_peer";
            receiptMessage = `已发给伙伴「${targetName}」`;
            deliveryCount = 1;
          } else {
            // Delivery port threw: keep the draft, record an honest failure receipt, never claim sent.
            mode = "placed_in_draft";
            draftText = buildForwardDraftText(request, facts);
            receiptMessage = "投递未完成，已保留草稿";
          }
        }
      } else if (request.kind === "to_session") {
        targetName = this.sessionDisplayName(request.targetSessionUid!);
        openSessionUrl = forwardSessionUrl(request.targetSessionUid!);
        if (request.immediateSend === true) {
          if (!this.promptSession) {
            // No session delivery port injected: honest draft fallback, count stays 0.
            mode = "placed_in_draft";
            draftText = buildForwardDraftText(request, facts);
            receiptMessage = `尚未接入真实会话投递，已先保存为草稿，未发送给会话「${targetName}」`;
          } else {
            let delivered = false;
            try {
              this.promptSession({ sessionUid: request.targetSessionUid!, text: request.text, requestId: request.requestId });
              delivered = true;
            } catch {
              delivered = false;
            }
            if (delivered) {
              mode = "sent_to_session";
              receiptMessage = `已立即发送给「${targetName}」`;
              deliveryCount = 1;
            } else {
              // Delivery port threw: keep the draft for a later manual send, never claim sent.
              mode = "placed_in_draft";
              draftText = buildForwardDraftText(request, facts);
              receiptMessage = "投递未完成，已保留草稿";
            }
          }
        } else {
          mode = "placed_in_draft";
          draftText = buildForwardDraftText(request, facts);
          receiptMessage = `已放入「${targetName}」的输入框草稿，由你确认后再发送`;
        }
      } else {
        mode = "copy_card";
        copyMarkdown = buildForwardCopyMarkdown(request, facts);
        receiptMessage = "跨工具转达卡已生成，可一键复制";
      }

      this.db
        .prepare(
          `INSERT INTO sf_forward_records
             (forward_id, request_id, kind, source_label, source_session_uid, text, note, target_bot_id, target_session_uid,
              immediate_send, mode, draft_text, copy_markdown, open_session_url, delivery_count, receipt_message, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          forwardId,
          request.requestId,
          request.kind,
          request.sourceLabel,
          request.sourceSessionUid ?? null,
          request.text,
          request.note ?? null,
          request.targetBotId ?? null,
          request.targetSessionUid ?? null,
          request.immediateSend === true ? 1 : 0,
          mode,
          draftText,
          copyMarkdown,
          openSessionUrl,
          deliveryCount,
          receiptMessage,
          createdAt,
        );

      // The delivery attempt already happened above, before this single INSERT (mode / draft /
      // receipt / delivery_count were decided there, so the stored row is honest on first write).
      // Only a real session target gets a per-session draft-box entry; a to_peer fallback draft
      // (no deliverPeer port / port threw) lives on the record's own draft_text column.
      if (mode === "placed_in_draft" && request.kind === "to_session" && request.targetSessionUid) {
        this.mergeDraft(request.targetSessionUid, draftText ?? "", request.requestId, request.sourceLabel, createdAt);
      }

      const row = this.db.prepare(`SELECT * FROM sf_forward_records WHERE forward_id = ?`).get(forwardId) as ForwardRecordRow;
      return { ok: true as const, data: rowToResult(row, false) };
    });
  }

  private sessionDisplayName(sessionUid: string): string {
    const row = this.db.prepare(`SELECT session_title FROM sf_s2_session_streams WHERE session_uid = ?`).get(sessionUid) as { session_title?: string } | undefined;
    if (row?.session_title) return String(row.session_title);
    const botRow = this.db.prepare(`SELECT name FROM sf_s2_bot_runtime WHERE session_uid = ?`).get(sessionUid) as { name?: string } | undefined;
    if (botRow?.name) return String(botRow.name);
    return sessionUid;
  }

  /**
   * Draft merge rule (documented in the report): one pending draft per target session.
   * A second, different draft is appended after a blank line (never overwrites an unsent draft);
   * an identical draft is kept as is (no duplicate).
   */
  private mergeDraft(targetSessionUid: string, draftText: string, requestId: string, sourceLabel: string, now: string): void {
    const existing = this.db
      .prepare(`SELECT draft_text FROM sf_forward_drafts WHERE target_session_uid = ?`)
      .get(targetSessionUid) as { draft_text?: string } | undefined;
    if (!existing) {
      this.db
        .prepare(`INSERT INTO sf_forward_drafts (target_session_uid, draft_text, request_id, source_label, updated_at) VALUES (?, ?, ?, ?, ?)`)
        .run(targetSessionUid, draftText, requestId, sourceLabel, now);
      return;
    }
    const prev = String(existing.draft_text ?? "");
    const merged = prev.includes(draftText) ? prev : `${prev}\n\n${draftText}`;
    this.db
      .prepare(`UPDATE sf_forward_drafts SET draft_text = ?, request_id = ?, source_label = ?, updated_at = ? WHERE target_session_uid = ?`)
      .run(merged, requestId, sourceLabel, now, targetSessionUid);
  }

  // ── W2-B K7: async real delivery confirmation ─────────────────────────────────────────
  // The legacy `submit()` stays a synchronous draft path for old callers. `deliverAsync()`
  // validates the real target, awaits the injected delivery port (which can return a Promise or
  // a real result), and returns an honest receipt. Same `requestId` reports the first receipt
  // again without calling the port a second time. Failure is always `status:"failed"`, never a
  // fake success; wording says only "已进入投递队列"/"已交由宿主投递" — never claimed read.

  async deliverAsync(raw: unknown): Promise<ForwardReceipt> {
    const validated = this.validate(raw);
    if (!validated.ok) {
      const rawObj = typeof raw === "object" && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, unknown>) : {};
      const requestIdGuess = typeof rawObj.requestId === "string" ? rawObj.requestId.trim() : "";
      const sessionGuess = typeof rawObj.targetSessionUid === "string" ? rawObj.targetSessionUid.trim() : "";
      const botGuess = typeof rawObj.targetBotId === "string" ? rawObj.targetBotId.trim() : "";
      return {
        status: "failed",
        targetSessionUid: sessionGuess,
        ...(botGuess ? { targetBotId: botGuess } : {}),
        requestId: requestIdGuess,
        error: validated.code,
        attemptedAt: this.now(),
      };
    }
    const request = validated.value;
    const cached = this.lookupAsyncReceipt(request.requestId);
    if (cached) return { ...cached, deduplicated: true };
    const pending = this.inflightDeliveries.get(request.requestId);
    if (pending) return pending;
    const promise = this.deliverOnce(request);
    this.inflightDeliveries.set(request.requestId, promise);
    try {
      const receipt = await promise;
      this.rememberAsyncReceipt(receipt);
      return receipt;
    } finally {
      this.inflightDeliveries.delete(request.requestId);
    }
  }

  getAsyncReceipt(requestId: string): ForwardReceipt | null {
    const receipt = this.lookupAsyncReceipt(requestId);
    return receipt ? { ...receipt } : null;
  }

  private async deliverOnce(request: ForwardRequestInput & { requestId: string }): Promise<ForwardReceipt> {
    const attemptedAt = this.now();
    let resolvedSessionUid = request.targetSessionUid ?? "";
    const failed = (error: string, targetSessionUid = resolvedSessionUid): ForwardReceipt => ({
      status: "failed",
      targetSessionUid,
      ...(request.targetBotId ? { targetBotId: request.targetBotId } : {}),
      requestId: request.requestId,
      error,
      attemptedAt,
      message: "投递未完成",
    });
    if (request.kind === "cross_tool") return failed("FORWARD_KIND_NOT_DELIVERABLE");

    if (request.kind === "to_session") {
      const sessionUid = request.targetSessionUid ?? "";
      let exists = false;
      try {
        exists = Boolean(this.db.prepare(`SELECT session_uid FROM sf_s2_session_streams WHERE session_uid = ?`).get(sessionUid));
      } catch { /* schema missing is just absent */ }
      if (!exists) {
        try {
          exists = Boolean(this.db.prepare(`SELECT session_uid FROM sf_sessions WHERE session_uid = ?`).get(sessionUid));
        } catch { /* absent */ }
      }
      if (!exists) return failed("FORWARD_TARGET_SESSION_NOT_FOUND", sessionUid);
    } else {
      const botId = request.targetBotId ?? "";
      let row: { session_uid?: string } | undefined;
      try {
        row = this.db.prepare(`SELECT session_uid FROM sf_s2_bot_runtime WHERE bot_id = ?`).get(botId) as
          { session_uid?: string } | undefined;
      } catch { row = undefined; }
      if (row) {
        if (row.session_uid) resolvedSessionUid = row.session_uid;
      } else {
        // Ordinary real BOTs live in sf_bots (created via engine.createBot), not in the
        // sample-2 preview seeding table sf_s2_bot_runtime. Resolve against the real tables.
        let botRow: { bot_id?: string; status?: string; kind?: string } | undefined;
        try {
          botRow = this.db.prepare(`SELECT bot_id, status, kind FROM sf_bots WHERE bot_id = ?`).get(botId) as
            { bot_id?: string; status?: string; kind?: string } | undefined;
        } catch { botRow = undefined; }
        if (!botRow || String(botRow.status ?? "") === "retired" || String(botRow.kind ?? "agent") === "tool_carrier") {
          return failed("FORWARD_TARGET_BOT_NOT_FOUND", request.targetSessionUid ?? "");
        }
        let sessionRow: { session_uid?: string } | undefined;
        try {
          sessionRow = this.db.prepare(`SELECT session_uid FROM sf_sessions
            WHERE bot_id = ? AND status IN ('active','idle')
            ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, COALESCE(last_seen_at, '') DESC, rowid ASC
            LIMIT 1`).get(botId) as { session_uid?: string } | undefined;
        } catch { sessionRow = undefined; }
        if (!sessionRow?.session_uid) return failed("FORWARD_TARGET_SESSION_NOT_FOUND", request.targetSessionUid ?? "");
        resolvedSessionUid = String(sessionRow.session_uid);
      }
    }

    let result: ForwardDeliveryPortResult | undefined;
    try {
      if (this.deliverPort) {
        result = await this.deliverPort({
          kind: request.kind as "to_peer" | "to_session",
          requestId: request.requestId,
          text: request.text,
          ...(request.targetBotId ? { targetBotId: request.targetBotId } : {}),
          ...(request.targetSessionUid ? { targetSessionUid: request.targetSessionUid } : {}),
        });
      } else if (request.kind === "to_session" && this.promptSession) {
        await this.promptSession({
          sessionUid: request.targetSessionUid!,
          text: request.text,
          requestId: request.requestId,
        });
      } else if (request.kind === "to_peer" && this.deliverPeer) {
        await this.deliverPeer({
          botId: request.targetBotId!,
          text: request.text,
          requestId: request.requestId,
          forwardId: `fw_${stableSampleKey(`forward-id:${request.requestId}`)}`,
        });
      } else {
        return failed("FORWARD_DELIVERY_PORT_NOT_CONFIGURED");
      }
    } catch (error) {
      return failed(`FORWARD_DELIVERY_FAILED: ${error instanceof Error ? error.message : "投递端口异常"}`.slice(0, 240));
    }

    if (result && typeof result === "object" && typeof result.targetSessionUid === "string" && result.targetSessionUid.trim()) {
      resolvedSessionUid = result.targetSessionUid.trim();
    }

    if (result && typeof result === "object") {
      if (result.ok === false) return failed(String(result.error ?? "FORWARD_DELIVERY_REJECTED").slice(0, 240));
      if (result.status === "queued") {
        const queuedCount = typeof result.queuedCount === "number" && Number.isFinite(result.queuedCount)
          ? Math.max(0, Math.floor(result.queuedCount)) : undefined;
        return {
          status: "queued",
          targetSessionUid: resolvedSessionUid,
          ...(request.targetBotId ? { targetBotId: request.targetBotId } : {}),
          requestId: request.requestId,
          ...(queuedCount === undefined ? {} : { queuedCount }),
          attemptedAt,
          message: "已进入投递队列",
        };
      }
      if (result.status === "delivered") {
        return {
          status: "delivered",
          targetSessionUid: resolvedSessionUid,
          ...(request.targetBotId ? { targetBotId: request.targetBotId } : {}),
          requestId: request.requestId,
          attemptedAt,
          message: "已交由宿主投递",
        };
      }
    }
    return {
      status: "delivered",
      targetSessionUid: resolvedSessionUid,
      ...(request.targetBotId ? { targetBotId: request.targetBotId } : {}),
      requestId: request.requestId,
      attemptedAt,
      message: "已交由宿主投递",
    };
  }

  listRecords(limit: number = 20): ForwardRecordItem[] {
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 20;
    const rows = this.db
      .prepare(`SELECT * FROM sf_forward_records ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(safeLimit) as ForwardRecordRow[];
    return rows.map(rowToRecordItem);
  }

  getRecord(forwardId: string): ForwardRecordItem | null {
    const row = this.db.prepare(`SELECT * FROM sf_forward_records WHERE forward_id = ?`).get(forwardId) as ForwardRecordRow | undefined;
    return row ? rowToRecordItem(row) : null;
  }
}
