/**
 * SuperFish desktop presence exporter (MIT).
 *
 * A loopback-only, bearer-authenticated bridge for the owner's desktop pet:
 * - read-only projection of already-decided owner attention and due commitments, whose display
 *   receipts never mutate SuperFish's authoritative attention state;
 * - the owner's own companion conversation through SuperFish's HomeService;
 * - an explicit save/dismiss choice for a pending companion suggestion already stored by SuperFish.
 * It never exposes corpus/project-memory bodies, accepts arbitrary memory text, or grants approvals.
 * The wire protocol is intentionally reimplemented here without importing AGPL desktop-shell code.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { CompanionError, type CompanionDelivery, type CompanionRecord } from "../domain/companion.ts";
import { redactPresenceText } from "../domain/presence-redact.ts";
import type { AttentionItemView } from "../domain/storage-port.ts";
import { join } from "node:path";
import {
  CARRIER_ADMIN_BODY_LIMITS,
  CarrierAdminError,
  parseCarrierAdminGrantRequest,
  parseCarrierAdminInvokeRequest,
  parseCarrierAdminRevokeRequest,
  type CarrierAdminBridge,
} from "./carrier-admin.ts";
import { parseDesktopProposalRequest, type DesktopProposalRequest } from "./desktop-proposal.ts";
import type { SessionAlert, SessionAlertKind } from "./dsh-session-alerts.ts";

export type PresenceKind = "question" | "approval" | "reminder" | "commitment" | "attention";
export type ReceiptAction = "shown" | "dismissed";

export interface PresenceExportItem {
  readonly id: string;
  readonly kind: PresenceKind;
  readonly title: string;
  readonly summary: string;
  readonly sourceRevision: string;
  readonly priority: number;
  readonly createdAt: string;
  readonly dueAt: string | null;
  readonly expiresAt: string | null;
  readonly openTarget: string | null;
}

export interface PresenceSnapshot {
  readonly protocolVersion: 1;
  readonly serverInstanceId: string;
  readonly sequence: number;
  readonly generatedAt: string;
  readonly items: readonly PresenceExportItem[];
}

type Delta =
  | { readonly type: "upsert"; readonly sequence: number; readonly item: PresenceExportItem }
  | { readonly type: "remove"; readonly sequence: number; readonly id: string };

export interface PresenceFeed {
  readonly attention?: readonly AttentionItemView[];
  readonly commitments?: readonly CompanionRecord[];
  /** DSH 会话内存提醒的只读快照；只投影 status=active 的条目。 */
  readonly sessionAlerts?: readonly SessionAlert[];
}

export interface PresenceExportReceipt {
  readonly receiptId: string;
  readonly clientId: string;
  readonly itemId: string;
  readonly itemRevision: string;
  readonly action: ReceiptAction;
  readonly receivedAt: string;
}

export interface DesktopPresenceExportOptions {
  readonly stateDirectory: string;
  readonly feed: () => PresenceFeed;
  readonly host?: "127.0.0.1" | "::1";
  readonly port?: number;
  /** Optional explicit token (>=32 chars); normally reused/generated from the private state directory. */
  readonly token?: string;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly log?: (level: "info" | "warn", event: string, fields?: Record<string, unknown>) => void;
  /** SuperFish's own conversation service. Present only when the host attaches it. */
  readonly chat?: (input: DesktopChatRequest, signal: AbortSignal) => Promise<unknown>;
  /** Owner decision for a pending proposal; accepts only its message id and save/dismiss, never free-form memory text. */
  readonly decideProposal?: (input: DesktopProposalRequest, signal: AbortSignal) => Promise<unknown>;
  /**
   * Trusted carrier management service. When absent every `/v1/carrier/*` path stays 404;
   * when present it shares this exporter's loopback listener and Bearer token check.
   */
  readonly carrierAdmin?: CarrierAdminBridge;
}

export interface DesktopChatRequest {
  readonly requestId: string;
  readonly text: string;
  readonly threadId?: string;
  readonly previousId?: string;
  readonly includeLocalHistory?: boolean;
  /**
   * Fixed by this loopback desktop bridge; never copied from the HTTP request body.
   * It asks HomeService for the desktop-pet brief delivery channel only.
   */
  readonly delivery: CompanionDelivery;
}

export class DesktopChatError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "DesktopChatError";
    this.status = status;
    this.code = code;
  }
}

/** Only opaque ids and bounded plain conversation text cross the local bridge. */
export function parseDesktopChatRequest(value: unknown): DesktopChatRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new DesktopChatError(400, "INVALID_CHAT", "对话请求格式无效");
  const body = value as Record<string, unknown>;
  if (typeof body.requestId !== "string" || !ITEM_ID.test(body.requestId)) throw new DesktopChatError(400, "INVALID_CHAT", "requestId 无效");
  if (typeof body.text !== "string") throw new DesktopChatError(400, "INVALID_CHAT", "text 必须是字符串");
  const text = body.text.replace(/\u0000/g, "").trim();
  const length = Array.from(text).length;
  if (length === 0 || length > 4000) throw new DesktopChatError(400, "INVALID_CHAT", "text 长度需在 1–4000 字符之间");
  for (const key of ["threadId", "previousId"] as const) {
    const id = body[key];
    if (id !== undefined && (typeof id !== "string" || !ITEM_ID.test(id))) throw new DesktopChatError(400, "INVALID_CHAT", `${key} 无效`);
  }
  if (body.includeLocalHistory !== undefined && typeof body.includeLocalHistory !== "boolean") throw new DesktopChatError(400, "INVALID_CHAT", "includeLocalHistory 必须是布尔值");
  return {
    requestId: body.requestId, text, delivery: "desktop-pet",
    ...(typeof body.threadId === "string" ? { threadId: body.threadId } : {}),
    ...(typeof body.previousId === "string" ? { previousId: body.previousId } : {}),
    ...(typeof body.includeLocalHistory === "boolean" ? { includeLocalHistory: body.includeLocalHistory } : {}),
  };
}

const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const REVISION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const RECEIPT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/;
const PENDING_STATUSES = new Set(["open", "delivered", "escalated"]);
const ATTENTION_TITLES: Readonly<Record<string, string>> = {
  approval: "有一项事情等你确认",
  review: "有一项内容等你评审",
  ready: "有一项已经准备好，等你看一眼",
  stuck: "有事项受阻，需要你留意",
  alert: "SuperFish 有一件事想提醒你",
};
const SESSION_ALERT_TITLES: Readonly<Record<SessionAlertKind, string>> = {
  waiting_answer: "有一个问题等你回答",
  waiting_approval: "有一项操作等你确认",
  error: "有一轮任务出错了",
  interrupted: "有一轮任务已中断",
  completed: "有一轮任务已完成",
};

/**
 * Authoritative `mem_admissions` facts relevant to a desktop reminder's freshness.
 * Kept as loose strings so an unexpected persisted value is treated as unknown (keep), not terminal.
 */
export interface AdmissionAttentionState {
  readonly status?: string | null;
  readonly readyState?: string | null;
}

/** Looks up one admission's decision state by `source_id`; null/undefined means unknown or unreadable. */
export type AdmissionAttentionStateLookup = (
  proposalId: string,
) => AdmissionAttentionState | null | undefined;

/** Structural result subset of `SuperfishEngine.getAdmissionDecisionState` (no host/domain import needed). */
export type AdmissionAttentionStateReadResult =
  | { readonly ok: true; readonly data: AdmissionAttentionState | null }
  | { readonly ok: false };

export interface AdmissionAttentionStateReader {
  getAdmissionDecisionState(proposalId: string): AdmissionAttentionStateReadResult;
}

/** Real `mem_admissions.status` terminal values; `decided` is a `ready_state`, not a status. */
const TERMINAL_ADMISSION_STATUSES: ReadonlySet<string> = new Set([
  "rejected", "published", "admitted", "withdrawn",
]);
/** Real `mem_admissions.ready_state` terminal values (schema allows brewing/ready/decided/archived). */
const TERMINAL_ADMISSION_READY_STATES: ReadonlySet<string> = new Set(["decided", "archived"]);

/**
 * True only for a reminder sourced from an admission AND when the authoritative `mem_admissions`
 * row can be read and is demonstrably terminal.
 *
 * Deliberately conservative so a normal reminder is never swallowed:
 * - only `sourceKind === "admission"` is checked; every other source is left to the existing projector;
 * - terminal = `status` in rejected/published/admitted/withdrawn OR `readyState` in decided/archived;
 * - `proposed` + `brewing`/`ready` (and any unknown value) stays visible;
 * - a missing row, unknown/unreadable state, thrown lookup, or unavailable lookup keeps the reminder.
 *
 * Pure: never mutates the attention view or any authoritative row, and never writes sf_attention.
 */
export function isStaleAdmissionAttention(
  view: Pick<AttentionItemView, "sourceKind" | "sourceId">,
  statusLookup: AdmissionAttentionStateLookup,
): boolean {
  if (view.sourceKind !== "admission") return false;
  if (typeof view.sourceId !== "string" || view.sourceId.length === 0) return false;
  let state: AdmissionAttentionState | null | undefined;
  try {
    state = statusLookup(view.sourceId);
  } catch {
    return false;
  }
  if (!state) return false;
  const status = typeof state.status === "string" ? state.status : "";
  const readyState = typeof state.readyState === "string" ? state.readyState : "";
  return TERMINAL_ADMISSION_STATUSES.has(status) || TERMINAL_ADMISSION_READY_STATES.has(readyState);
}

/** Returns a new array without stale admission reminders; input rows are neither mutated nor frozen. */
export function filterStaleAdmissionAttention<T extends Pick<AttentionItemView, "sourceKind" | "sourceId">>(
  rows: readonly T[],
  statusLookup: AdmissionAttentionStateLookup,
): T[] {
  return rows.filter((row) => !isStaleAdmissionAttention(row, statusLookup));
}

/**
 * Host adapter: reads admission state through the engine's existing single-writer SQLite facade
 * (`StoragePort.getAdmissionDecisionState`), never a second DB connection and never a write.
 * Error results and thrown readers become `undefined` (unknown) so the reminder is kept.
 */
export function admissionStateLookupFromEngine(
  engine: AdmissionAttentionStateReader,
): AdmissionAttentionStateLookup {
  return (proposalId) => {
    try {
      const result = engine.getAdmissionDecisionState(proposalId);
      return result.ok ? result.data : undefined;
    } catch {
      return undefined;
    }
  };
}

function nowIso(clock: () => number): string {
  return new Date(clock()).toISOString();
}

function chars(text: string, max: number): string {
  return Array.from(text).slice(0, max).join("");
}

function plain(text: unknown, max: number): string {
  if (typeof text !== "string") return "";
  return chars(text.replace(/[\u0000-\u001F\u007F-\u009F]/g, " ").replace(/\s+/g, " ").trim(), max).trim();
}

/** 所有进入 PresenceExportItem.summary 的自由文本统一走同一套凭据+路径脱敏。 */
function summaryText(raw: unknown, max: number): string {
  return typeof raw === "string" ? plain(redactPresenceText(raw), max) : "";
}

/** 日志与错误响应同样不能回显原始 error.message 中的令牌或路径。 */
function logErrorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return plain(redactPresenceText(raw), 500);
}

function sessionAlertSummary(raw: string, sessionTitle?: string): string {
  const summary = summaryText(raw, 180) || "有一条会话提醒";
  const title = sessionTitle ? summaryText(sessionTitle, 60) : "";
  return summaryText(title ? `会话「${title}」：${summary}` : summary, 240);
}

/** 会话提醒 → 既有 PresenceExportItem：复用旧 kind，不回跳、不带 cwd/原始请求正文；带已脱敏的会话标题帮助主人识别事项。 */
function mapSessionAlert(alert: SessionAlert, now: number): PresenceExportItem | null {
  if (alert.status !== "active") return null;
  const readableId = safeId("session:", alert.id);
  const id = readableId ?? `session:${revision(["session-alert-id", alert.id]).slice(0, 32)}`;
  const kind: PresenceKind = alert.kind === "waiting_approval"
    ? "approval"
    : alert.kind === "waiting_answer"
      ? "question"
      : "attention";
  const title = SESSION_ALERT_TITLES[alert.kind];
  let rawSummary = "";
  switch (alert.kind) {
    case "waiting_approval":
      rawSummary = alert.reason
        ? `工具「${alert.toolName}」：${alert.reason}`
        : `工具「${alert.toolName}」等待你确认`;
      break;
    case "waiting_answer": {
      const first = alert.questions[0];
      const question = first?.question ?? "有一项问题需要你回答";
      const options = first && first.options.length > 0 ? `（选项：${first.options.join(" / ")}）` : "";
      const more = alert.questionCount > 1 ? ` 等 ${alert.questionCount} 个问题` : "";
      rawSummary = `${question}${options}${more}`;
      break;
    }
    case "error":
      rawSummary = `[${alert.error.code}] ${alert.error.message}`;
      break;
    case "interrupted":
      rawSummary = "本轮任务已中断";
      break;
    case "completed":
      rawSummary = "本轮任务已完成";
      break;
  }
  const summary = sessionAlertSummary(rawSummary, alert.title);
  const createdAt = new Date(Number.isFinite(alert.createdAt) ? alert.createdAt : now).toISOString();
  const dueAt = null;
  const expiresAt = null;
  // 核心 priority 越小越急；导出沿用旧的“大者优先”数值口径，故取 100 - priority。
  const priority = Math.max(0, Math.min(100, 100 - alert.priority));
  const sourceRevision = revision([
    kind, title, summary, priority, createdAt, dueAt, expiresAt, alert.id, alert.kind, alert.revision,
  ]);
  return Object.freeze({ id, kind, title, summary, sourceRevision, priority, createdAt, dueAt, expiresAt, openTarget: null });
}

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function revision(fields: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, 32);
}

function safeId(prefix: string, raw: string): string | null {
  if (typeof raw !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(raw) || raw.length > 150) return null;
  const id = `${prefix}${raw}`;
  return ITEM_ID.test(id) ? id : null;
}

/**
 * Projects only human-owner, immediately deliverable attention in a still-pending state and due,
 * unfinished commitments. Silent/digest delivery and non-actionable kinds never become pet reminders.
 */
export function projectPresenceFeed(feed: PresenceFeed, now = Date.now()): PresenceExportItem[] {
  const out = new Map<string, PresenceExportItem>();
  for (const row of feed.attention ?? []) {
    if (row.targetKind !== "human" || row.targetId !== "owner" || row.deliveryMode !== "immediate") continue;
    if (!PENDING_STATUSES.has(row.status)) continue;
    const title = ATTENTION_TITLES[row.kind];
    if (!title) continue;
    const id = safeId("attention:", row.attentionId);
    if (!id) continue;
    const expiresAt = isoOrNull(row.expiresAt);
    if (expiresAt !== null && Date.parse(expiresAt) <= now) continue;
    const summary = summaryText(row.reason, 240);
    const createdAt = isoOrNull(row.createdAt) ?? new Date(now).toISOString();
    const dueAt = isoOrNull(row.dueAt);
    const priority = Math.max(0, Math.min(100, Number.isFinite(row.priority) ? Math.trunc(row.priority) : 0));
    const kind: PresenceKind = row.kind === "approval" || row.kind === "review" ? "approval" : "attention";
    const sourceRevision = revision([kind, title, summary, priority, createdAt, dueAt, expiresAt]);
    out.set(id, Object.freeze({ id, kind, title, summary, sourceRevision, priority, createdAt, dueAt, expiresAt, openTarget: null }));
  }
  for (const record of feed.commitments ?? []) {
    if (record.kind !== "commitment" || record.done || record.dueAt === null || record.dueAt === undefined) continue;
    const dueAt = isoOrNull(record.dueAt);
    if (dueAt === null || Date.parse(dueAt) > now) continue;
    const id = safeId("commitment:", record.id);
    if (!id) continue;
    const kind: PresenceKind = "commitment";
    const title = "有一个约定到时间了";
    const summary = summaryText(record.text, 240);
    const createdAt = isoOrNull(record.createdAt) ?? new Date(now).toISOString();
    const priority = 80;
    const expiresAt = null;
    const sourceRevision = revision([kind, title, summary, priority, createdAt, dueAt, expiresAt]);
    out.set(id, Object.freeze({ id, kind, title, summary, sourceRevision, priority, createdAt, dueAt, expiresAt, openTarget: null }));
  }
  for (const alert of feed.sessionAlerts ?? []) {
    if (alert.status !== "active") continue;
    const item = mapSessionAlert(alert, now);
    if (item) out.set(item.id, item);
  }
  return [...out.values()];
}

interface StoredReceipts {
  readonly version: 1;
  readonly receipts: PresenceExportReceipt[];
}

/**
 * Loopback HTTP/SSE exporter consumed by the local desktop shell. Tokens, pairing details and
 * receipts are owner-private files under the instance's data directory, never in logs.
 */
export class DesktopPresenceExporter {
  private readonly opts: DesktopPresenceExportOptions;
  private readonly clock: () => number;
  private readonly log: (level: "info" | "warn", event: string, fields?: Record<string, unknown>) => void;
  private readonly host: "127.0.0.1" | "::1";
  private readonly requestedPort: number;
  private readonly maxEvents = 512;
  private readonly receipts = new Map<string, PresenceExportReceipt>();
  private readonly items = new Map<string, PresenceExportItem>();
  private readonly deltas: Delta[] = [];
  private readonly clients = new Map<ServerResponse, NodeJS.Timeout>();
  private readonly instance = randomUUID();
  private readonly receiptFile: string;
  readonly tokenFile: string;
  readonly pairingFile: string;
  private http: Server | null = null;
  private timer: NodeJS.Timeout | null = null;
  private token = "";
  private sequence = 0;
  private baseUrl = "";
  private listening = false;

  constructor(opts: DesktopPresenceExportOptions) {
    this.opts = opts;
    this.clock = opts.now ?? Date.now;
    this.host = opts.host ?? "127.0.0.1";
    if (this.host !== "127.0.0.1" && this.host !== "::1") throw new Error("desktop presence exporter only binds loopback");
    this.requestedPort = opts.port ?? 0;
    if (!Number.isInteger(this.requestedPort) || this.requestedPort < 0 || this.requestedPort > 65535) throw new Error("invalid desktop presence port");
    const poll = opts.pollIntervalMs ?? 1000;
    if (!Number.isFinite(poll) || poll < 20) throw new Error("desktop presence poll interval must be at least 20 ms");
    this.log = opts.log ?? (() => {});
    mkdirSync(opts.stateDirectory, { recursive: true });
    this.tokenFile = join(opts.stateDirectory, "presence-token");
    this.pairingFile = join(opts.stateDirectory, "pairing.json");
    this.receiptFile = join(opts.stateDirectory, "receipts.json");
    this.loadReceipts();
  }

  get address(): { readonly baseUrl: string; readonly host: string; readonly port: number } | null {
    if (!this.listening || !this.http) return null;
    const info = this.http.address() as AddressInfo;
    return { baseUrl: this.baseUrl, host: this.host, port: info.port };
  }

  async start(): Promise<{ readonly baseUrl: string; readonly host: string; readonly port: number }> {
    if (this.listening) throw new Error("desktop presence exporter is already listening");
    this.token = this.resolveToken();
    this.refresh();
    const server = createServer((req, res) => { void this.handle(req, res).catch((error) => {
      this.log("warn", "desktop-presence-request-failed", { error: logErrorText(error) });
      if (!res.headersSent) this.reply(res, 500, { ok: false, error: { code: "INTERNAL", message: "exporter failure" } });
      else res.end();
    }); });
    server.on("clientError", (_error, socket: Socket) => socket.destroy());
    this.http = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => { server.off("error", reject); resolve(); });
    });
    this.listening = true;
    const port = (server.address() as AddressInfo).port;
    this.baseUrl = `http://${this.host === "::1" ? "[::1]" : this.host}:${port}`;
    this.timer = setInterval(() => this.refresh(), this.opts.pollIntervalMs ?? 1000);
    this.timer.unref();
    this.writePrivate(this.pairingFile, `${JSON.stringify({
      version: 1, protocolVersion: 1, baseUrl: this.baseUrl, token: this.token, clientId: "desktop-pet",
    }, null, 2)}\n`);
    return this.address!;
  }

  async stop(): Promise<void> {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    for (const [res, heartbeat] of this.clients) { clearInterval(heartbeat); res.end(); }
    this.clients.clear();
    const server = this.http;
    this.http = null;
    this.listening = false;
    if (!server) return;
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); });
  }

  /** Re-reads the authoritative source and emits only genuine display changes. */
  refresh(): void {
    let next: Map<string, PresenceExportItem>;
    try {
      next = new Map(projectPresenceFeed(this.opts.feed(), this.clock()).map((item) => [item.id, item]));
    } catch (error) {
      this.log("warn", "desktop-presence-source-failed", { error: logErrorText(error) });
      return;
    }
    for (const id of [...this.items.keys()]) {
      if (next.has(id)) continue;
      this.items.delete(id);
      this.emit({ type: "remove", sequence: ++this.sequence, id });
    }
    for (const [id, item] of next) {
      if (this.items.has(id) && JSON.stringify(this.items.get(id)) === JSON.stringify(item)) continue;
      this.items.set(id, item);
      this.emit({ type: "upsert", sequence: ++this.sequence, item });
    }
  }

  private emit(delta: Delta): void {
    this.deltas.push(delta);
    while (this.deltas.length > this.maxEvents) this.deltas.shift();
    for (const res of this.clients.keys()) {
      if (!res.writableEnded) this.sse(res, delta.type, delta.sequence, delta);
    }
  }

  private snapshot(): PresenceSnapshot {
    return { protocolVersion: 1, serverInstanceId: this.instance, sequence: this.sequence, generatedAt: nowIso(this.clock), items: [...this.items.values()] };
  }

  private resolveToken(): string {
    if (typeof this.opts.token === "string" && this.opts.token.length >= 32) return this.opts.token;
    if (existsSync(this.tokenFile)) {
      const persisted = readFileSync(this.tokenFile, "utf8").trim();
      if (persisted.length >= 32) return persisted;
    }
    const token = randomBytes(32).toString("base64url");
    this.writePrivate(this.tokenFile, `${token}\n`);
    return token;
  }

  private writePrivate(path: string, content: string): void {
    const temp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(temp, content, { encoding: "utf8", mode: 0o600 });
    renameSync(temp, path);
  }

  private loadReceipts(): void {
    if (!existsSync(this.receiptFile)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.receiptFile, "utf8")) as Partial<StoredReceipts>;
      if (parsed.version !== 1 || !Array.isArray(parsed.receipts)) throw new Error("unsupported receipt store");
      for (const receipt of parsed.receipts) {
        if (typeof receipt?.receiptId !== "string" || this.receipts.has(receipt.receiptId)) throw new Error("duplicate or invalid receipt");
        this.receipts.set(receipt.receiptId, Object.freeze({ ...receipt }));
      }
    } catch (error) {
      this.log("warn", "desktop-presence-receipts-ignored", { error: logErrorText(error) });
      this.receipts.clear();
    }
  }

  private saveReceipts(): void {
    const data: StoredReceipts = { version: 1, receipts: [...this.receipts.values()] };
    this.writePrivate(this.receiptFile, `${JSON.stringify(data, null, 2)}\n`);
  }

  private authorized(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
    const got = Buffer.from(header.slice(7), "utf8");
    const want = Buffer.from(this.token, "utf8");
    return got.length === want.length && timingSafeEqual(got, want);
  }

  private reply(res: ServerResponse, status: number, value: unknown): void {
    const body = JSON.stringify(value);
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Length", Buffer.byteLength(body));
    res.end(body);
  }

  private failure(res: ServerResponse, status: number, code: string, message: string): void {
    const safeMessage = plain(redactPresenceText(message), 500) || "request failed";
    this.reply(res, status, { ok: false, error: { code, message: safeMessage } });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (!this.authorized(req)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      return this.failure(res, 401, "UNAUTHORIZED", "missing or invalid token");
    }
    const url = new URL(req.url ?? "/", "http://loopback.invalid");
    if (req.method === "GET" && url.pathname === "/v1/snapshot") return this.reply(res, 200, this.snapshot());
    if (req.method === "GET" && url.pathname === "/v1/events") return this.events(req, res, url);
    if (req.method === "POST" && url.pathname === "/v1/chat") return await this.receiveChat(req, res);
    if (req.method === "POST" && url.pathname === "/v1/chat/proposal") return await this.receiveProposal(req, res);
    if (req.method === "GET" && url.pathname === "/v1/receipts") {
      const clientId = url.searchParams.get("clientId") ?? "";
      if (!ITEM_ID.test(clientId)) return this.failure(res, 400, "INVALID_ID", "invalid clientId");
      return this.reply(res, 200, { ok: true, receipts: [...this.receipts.values()].filter((r) => r.clientId === clientId) });
    }
    if (req.method === "POST" && url.pathname === "/v1/receipts") return await this.receiveReceipt(req, res);
    if (url.pathname.startsWith("/v1/carrier/") && this.carrierAdmin !== undefined) {
      const handled = await this.handleCarrierAdmin(req, res, url);
      if (handled) return;
    }
    return this.failure(res, 404, "NOT_FOUND", "unknown route");
  }

  private get carrierAdmin(): CarrierAdminBridge | undefined {
    return this.opts.carrierAdmin;
  }

  /** Reads a body under a hard byte budget; oversized bodies fail 413 before any parsing. */
  private async readLimitedBody(req: IncomingMessage, maxBytes: number): Promise<string> {
    let raw = "";
    for await (const chunk of req) {
      raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (Buffer.byteLength(raw) > maxBytes) {
        throw new CarrierAdminError(413, "BODY_TOO_LARGE", "request body too large");
      }
    }
    return raw;
  }

  private async readLimitedJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
    const raw = await this.readLimitedBody(req, maxBytes);
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new CarrierAdminError(400, "INVALID_JSON", "request body must be JSON");
    }
  }

  /**
   * Optional host-injected carrier admin channel. Only the five fixed routes exist:
   *   GET  /v1/carrier/status
   *   POST /v1/carrier/provision
   *   POST /v1/carrier/grant
   *   POST /v1/carrier/revoke
   *   POST /v1/carrier/invoke
   * Any other path/method falls through to the normal 404. Without an injected service the
   * caller never reaches this method at all. Bodies are size-limited, parsed strictly and
   * shape-validated before the trusted callback sees them.
   */
  private async handleCarrierAdmin(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const admin = this.carrierAdmin;
    if (!admin) return false;
    const route = `${req.method ?? ""} ${url.pathname}`;
    try {
      let output: unknown;
      switch (route) {
        case "GET /v1/carrier/status":
          output = await admin.status();
          break;
        case "POST /v1/carrier/provision": {
          const raw = await this.readLimitedBody(req, CARRIER_ADMIN_BODY_LIMITS.provision);
          if (raw.trim() !== "") {
            let body: unknown;
            try {
              body = JSON.parse(raw) as unknown;
            } catch {
              throw new CarrierAdminError(400, "INVALID_JSON", "request body must be JSON");
            }
            if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body as Record<string, unknown>).length !== 0) {
              throw new CarrierAdminError(400, "INVALID_REQUEST", "provision accepts no fields");
            }
          }
          output = await admin.provision();
          break;
        }
        case "POST /v1/carrier/grant": {
          const body = await this.readLimitedJson(req, CARRIER_ADMIN_BODY_LIMITS.grant);
          output = await admin.grant(parseCarrierAdminGrantRequest(body));
          break;
        }
        case "POST /v1/carrier/revoke": {
          const body = await this.readLimitedJson(req, CARRIER_ADMIN_BODY_LIMITS.revoke);
          output = await admin.revoke(parseCarrierAdminRevokeRequest(body));
          break;
        }
        case "POST /v1/carrier/invoke": {
          const body = await this.readLimitedJson(req, CARRIER_ADMIN_BODY_LIMITS.invoke);
          output = await admin.invoke(parseCarrierAdminInvokeRequest(body));
          break;
        }
        default:
          return false;
      }
      this.reply(res, 200, output);
      return true;
    } catch (error) {
      if (res.headersSent) { res.end(); return true; }
      if (error instanceof CarrierAdminError) {
        this.failure(res, error.status, error.code, error.message);
        return true;
      }
      this.log("warn", "desktop-presence-carrier-failed", { error: logErrorText(error) });
      this.failure(res, 500, "CARRIER_ADMIN_FAILED", "工具载体管理请求失败");
      return true;
    }
  }

  private events(req: IncomingMessage, res: ServerResponse, url: URL): void {
    this.refresh();
    const rawSince = req.headers["last-event-id"] ?? url.searchParams.get("since");
    let since: number | null = null;
    if (rawSince !== undefined && rawSince !== null && rawSince !== "") {
      if (typeof rawSince !== "string" || !/^\d+$/.test(rawSince) || !Number.isSafeInteger(Number(rawSince))) {
        return this.failure(res, 400, "INVALID_SEQUENCE", "since must be a non-negative integer");
      }
      since = Number(rawSince);
    }
    const instance = url.searchParams.get("instance");
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8", "Connection": "keep-alive", "Cache-Control": "no-store", "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    const oldest = this.deltas.length > 0 ? this.deltas[0]!.sequence - 1 : this.sequence;
    const foreign = instance !== null && instance !== this.instance;
    if (foreign || since === null || since > this.sequence || since < oldest) {
      this.sse(res, "snapshot", this.sequence, this.snapshot());
    } else {
      for (const delta of this.deltas) if (delta.sequence > since) this.sse(res, delta.type, delta.sequence, delta);
    }
    const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(`: heartbeat ${this.clock()}\n\n`); }, 15_000);
    heartbeat.unref();
    this.clients.set(res, heartbeat);
    const cleanup = () => {
      const held = this.clients.get(res);
      if (held) clearInterval(held);
      this.clients.delete(res);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  private sse(res: ServerResponse, event: string, id: number, value: unknown): void {
    res.write(`event: ${event}\nid: ${id}\ndata: ${JSON.stringify(value)}\n\n`);
  }

  private async receiveReceipt(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let raw = "";
    for await (const chunk of req) {
      raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (Buffer.byteLength(raw) > 16 * 1024) return this.failure(res, 413, "BODY_TOO_LARGE", "request body too large");
    }
    let body: Record<string, unknown>;
    try { body = JSON.parse(raw) as Record<string, unknown>; } catch { return this.failure(res, 400, "INVALID_JSON", "body must be JSON"); }
    if (typeof body !== "object" || body === null || Array.isArray(body)) return this.failure(res, 400, "INVALID_RECEIPT", "body must be an object");
    const receiptId = body.receiptId;
    const clientId = body.clientId;
    const itemId = body.itemId;
    const itemRevision = body.itemRevision;
    const action = body.action;
    if (typeof receiptId !== "string" || !RECEIPT_ID.test(receiptId) || typeof clientId !== "string" || !ITEM_ID.test(clientId)
      || typeof itemId !== "string" || !ITEM_ID.test(itemId) || typeof itemRevision !== "string" || !REVISION.test(itemRevision)
      || (action !== "shown" && action !== "dismissed")) return this.failure(res, 400, "INVALID_RECEIPT", "receipt fields are invalid");
    this.refresh();
    const existing = this.receipts.get(receiptId);
    if (existing) {
      if (existing.clientId === clientId && existing.itemId === itemId && existing.itemRevision === itemRevision && existing.action === action) {
        return this.reply(res, 200, { ok: true, duplicate: true, receipt: existing });
      }
      return this.failure(res, 400, "RECEIPT_ID_REUSED", "receiptId belongs to another receipt");
    }
    const current = this.items.get(itemId);
    if (!current) return this.failure(res, 400, "ITEM_NOT_FOUND", "item is not in the current projection");
    if (current.sourceRevision !== itemRevision) return this.failure(res, 400, "STALE_REVISION", "item revision does not match display");
    const receipt: PresenceExportReceipt = Object.freeze({ receiptId, clientId, itemId, itemRevision, action, receivedAt: nowIso(this.clock) });
    this.receipts.set(receiptId, receipt);
    this.saveReceipts();
    return this.reply(res, 200, { ok: true, duplicate: false, receipt });
  }

  /**
   * Runs one turn in SuperFish's owner-only conversation service. The host owns model selection,
   * memory and persistence; this transport never falls back to a Coopanion/Cortico model endpoint.
   */
  private async receiveChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.on("close", onClose);
    try {
      let raw = "";
      for await (const chunk of req) {
        raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        if (Buffer.byteLength(raw) > 64 * 1024) return this.failure(res, 413, "BODY_TOO_LARGE", "对话请求过大");
      }
      let body: unknown;
      try { body = JSON.parse(raw); } catch { throw new DesktopChatError(400, "INVALID_JSON", "请求正文必须是 JSON"); }
      const input = parseDesktopChatRequest(body);
      if (!this.opts.chat) throw new DesktopChatError(503, "CHAT_UNAVAILABLE", "SuperFish 对话服务尚未连接");
      let turn: unknown;
      try {
        turn = await this.opts.chat(input, abort.signal);
      } catch (error) {
        if (error instanceof DesktopChatError) throw error;
        if (abort.signal.aborted) throw new DesktopChatError(499, "ABORTED", "对话请求已取消");
        this.log("warn", "desktop-presence-chat-failed", { error: logErrorText(error) });
        throw new DesktopChatError(502, "CHAT_UNAVAILABLE", "SuperFish 暂时无法回答，请稍后再试");
      }
      if (abort.signal.aborted || res.writableEnded) return;
      return this.reply(res, 200, { ok: true, turn });
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      if (error instanceof DesktopChatError) {
        if (error.status === 499) { return this.failure(res, 499, error.code, error.message); }
        return this.failure(res, error.status, error.code, error.message);
      }
      throw error;
    } finally {
      res.off("close", onClose);
    }
  }

  /** Confirms or dismisses a pending proposal already stored in SuperFish; no arbitrary record write is exposed. */
  private async receiveProposal(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.on("close", onClose);
    try {
      let raw = "";
      for await (const chunk of req) {
        raw += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        if (Buffer.byteLength(raw) > 8 * 1024) return this.failure(res, 413, "BODY_TOO_LARGE", "确认请求过大");
      }
      let body: unknown;
      try { body = JSON.parse(raw); } catch { throw new DesktopChatError(400, "INVALID_JSON", "请求正文必须是 JSON"); }
      const input = parseDesktopProposalRequest(body);
      if (!this.opts.decideProposal) throw new DesktopChatError(503, "CHAT_UNAVAILABLE", "SuperFish 提案确认服务尚未连接");
      let result: unknown;
      try {
        result = await this.opts.decideProposal(input, abort.signal);
      } catch (error) {
        if (error instanceof DesktopChatError) throw error;
        if (abort.signal.aborted) throw new DesktopChatError(499, "ABORTED", "确认请求已取消");
        if (error instanceof CompanionError) {
          const status = error.code === "NOT_FOUND" ? 404 : error.code === "CONFLICT" ? 409 : 400;
          throw new DesktopChatError(status, error.code, error.message);
        }
        this.log("warn", "desktop-proposal-failed", { error: logErrorText(error) });
        throw new DesktopChatError(502, "PROPOSAL_UNAVAILABLE", "SuperFish 暂时无法处理这条建议，请稍后再试");
      }
      if (abort.signal.aborted || res.writableEnded) return;
      return this.reply(res, 200, { ok: true, result });
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      if (error instanceof DesktopChatError) return this.failure(res, error.status, error.code, error.message);
      if (error instanceof CompanionError) {
        const status = error.code === "NOT_FOUND" ? 404 : error.code === "CONFLICT" ? 409 : 400;
        return this.failure(res, status, error.code, error.message);
      }
      throw error;
    } finally {
      res.off("close", onClose);
    }
  }
}
